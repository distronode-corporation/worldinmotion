// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { loadConfig, runWorker, type RunnerOutcome, type Worker } from "@worldinmotion/agent";
import { start } from "@worldinmotion/relay-node";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { z } from "zod";
import type { Check, ReadOnlyMesh } from "@worldinmotion/nightwatch/voice/board";
import type { Peer } from "@worldinmotion/nightwatch/voice/dialogue";
import { workerIO } from "./adapters.ts";
import { createMesh, decideJoin, issueInvite, joinMesh } from "./admin.ts";
import { accepted, MeshSession, type Inbound } from "./client.ts";
import { Home } from "./home.ts";
import { MeshFiles } from "./mesh.ts";
import { isTrusted } from "./render.ts";
import { wsDialer, type Dialer } from "./wire.ts";

export function demoDialer(origin: string): Dialer {
  return async (target, opts) => {
    if (!target.startsWith(origin + "/")) throw new Error("Outside the isolated relay");
    return wsDialer(target, opts);
  };
}

const Request = z.strictObject({
  incident: z.string().regex(/^[a-f0-9]{10}$/),
  receipt: z.uuid(),
  question: z.enum(["impact", "change", "investigate"]),
});

// Synthetic observations are the only data available to this runner. No shell,
// arbitrary instructions, files, production credentials or network access.
const example = [
  { route: "home", code: 200, release: 41 },
  { route: "checkout", code: 200, release: 41 },
  { route: "checkout", code: 503, release: 42 },
  { route: "checkout", code: 504, release: 42 },
];

export function sampleCheck(text: string, now: number, samples = example): RunnerOutcome {
  const parsed = Request.safeParse(JSON.parse(text));
  if (!parsed.success) return { kind: "refused" };
  const { incident, receipt, question } = parsed.data;
  const failed = samples.filter((r) => r.route === "checkout" && r.code >= 500);
  const changed = new Set(samples.map((r) => r.release)).size > 1;
  const impact = failed.length ? "checkout" : "healthy";
  const fact = question === "impact" ? impact : changed ? "release" : impact;
  return { kind: "answered", truncated: false, answer: JSON.stringify({ receipt, incident, observed: now, fact }) };
}

type Target = Peer & { address: string };
export function askWorker(sender: MeshSession, target: Target, request: Check, signal: AbortSignal): Promise<unknown> {
  signal.throwIfAborted();
  const answers = new Map<string, Inbound>();
  return new Promise((resolve, reject) => {
    let id: string | undefined;
    const detach = (): void => {
      sender.off("message", listen);
      signal.removeEventListener("abort", fail);
    };
    function fail(): void {
      detach();
      reject(new Error("No verified worker result"));
    }
    function finish(): void {
      const result = id && answers.get(id);
      if (!result) return;
      if (result.status !== "done") return fail();
      detach();
      try {
        resolve(JSON.parse(result.text));
      } catch {
        fail();
      }
    }
    function listen(m: Inbound): void {
      if (m.device !== target.id || m.peer !== target.address || m.kind !== "result" || !m.reply_to) return;
      answers.set(m.reply_to, m);
      finish();
    }
    sender.on("message", listen);
    signal.addEventListener("abort", fail, { once: true });
    void sender.send(target.address, JSON.stringify(request), { kind: "task", deadline: Date.now() + 15000 })
      .then((sent) => {
        if (!sent.results.some((r) => accepted(r.status))) return fail();
        id = sent.id;
        finish();
      }, fail);
  });
}

export type DemoMesh = ReadOnlyMesh & { close: () => Promise<void> };

/** Create a new ephemeral loopback relay and three new device homes. This API
 * intentionally takes no relay URL, working tree, worker command or mesh identity. */
export async function demoMesh(signal?: AbortSignal): Promise<DemoMesh> {
  const root = await mkdtemp(join(tmpdir(), "wim-voice-"));
  const sessions: MeshSession[] = [];
  const workers: Worker[] = [];
  const targets: Target[] = [];
  const env = { platform: process.platform, pid: process.pid, uid: process.getuid?.() };
  const now = Date.now;
  const relay = await start({ db: ":memory:", port: 0, host: "127.0.0.1", log: () => undefined });
  const url = relay.relayUrls[0]!;
  const dialer = demoDialer(url);
  async function close(): Promise<void> {
    await Promise.allSettled(workers.map((w) => w.stop()));
    await Promise.allSettled(sessions.map((s) => s.stop({ ended: true })));
    await relay.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
  async function create(name: string) {
    const home = new Home(join(root, name), env);
    return { home, device: await home.createDevice(name) };
  }
  try {
    signal?.throwIfAborted();
    const desk = await create("desk");
    const { mesh } = await createMesh({ ...desk, relay: url, dialer, now, recovery: false });
    async function connect(d: typeof desk, policy: Record<string, "deliver" | "deliver-relayed">) {
      const files = new MeshFiles(d.home.meshDir(mesh), env);
      await files.updateConfig((c) => ({ ...c, policy }));
      const s = await MeshSession.open({
        device: d.device, mesh: files, name: "voice", kind: "cli", dialer, env,
        userHome: join(root, d.device.name), asks: () => true, tickMs: 50,
      });
      sessions.push(s);
      s.start();
      await s.ready(10000);
      return { s, files };
    }
    const admin = await connect(desk, {});
    const policy: Record<string, "deliver-relayed"> = {};
    for (const name of ["north", "south"] as const) {
      const peer = await create(name);
      const { code } = await issueInvite(admin.s, { ttlMs: 60000, auto: false, now });
      const admission = new Promise<void>((resolve, reject) => {
        admin.s.once("join", (body) => {
          void decideJoin(admin.s, body, async (p) => p.id === peer.device.id, now).then(() => resolve(), reject);
        });
      });
      await Promise.all([admission, joinMesh({ ...peer, code, dialer, now, waitMs: 10000, showSas: () => undefined })]);
      policy[peer.device.id] = "deliver-relayed";
      const { s, files } = await connect(peer, { [desk.device.id]: "deliver" });
      targets.push({ id: peer.device.id, name, address: s.address });
      const config = loadConfig({
        senders: { devices: [desk.device.id], acceptDerivedFrom: [admin.s.address] },
        wake: { mode: "none" }, runner: { command: process.execPath },
        limits: { ledgerPath: join(root, name, "usage.json"), dailyJobs: 100, perSenderPerHour: 60 },
      });
      const io = workerIO(s, async (id) => isTrusted(await files.loadConfig(), id));
      workers.push(await runWorker(config, io, {
        env: {}, log: () => undefined, run: async (_, job) => sampleCheck(job.text, now()),
      }));
    }
    await admin.s.stop({ ended: true });
    sessions.shift();
    const { s } = await connect(desk, policy);
    s.on("message", (m: Inbound) => { void s.take(m.cursor); });
    return {
      close,
      eligible: () => targets.map(({ id, name }) => ({ id, name })),
      check: async (peer, request, signal) => {
        const target = targets.find((t) => t.id === peer.id);
        if (!target) throw new Error("Unknown demo worker");
        return askWorker(s, target, request, signal);
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
