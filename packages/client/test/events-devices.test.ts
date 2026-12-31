// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// `wim events --json` adding a device (docs/events.md): `invite` and `admit` on an admin device,
// `join` events for waiting requests, and setup mode, where a device in no mesh yet joins one.

import { parseInvite } from "@worldinmotion/protocol";
import { promises as fs, rmSync, writeFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { issueInvite, joinMesh } from "../src/admin.ts";
import { MeshSession } from "../src/client.ts";
import { runEvents, runSetupEvents } from "../src/events.ts";
import { Home } from "../src/home.ts";
import { Invites } from "../src/joins.ts";
import { MeshFiles } from "../src/mesh.ts";
import { FS, makeMesh, newDevice, RelayHarness, run, said, scratch, sessionOpts, term, unreadable, until, type TestDevice, OFFLINE } from "./helpers.ts";

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f().catch(() => undefined);
});

type Line = Record<string, unknown> & { type: string };

function harness() {
  const lines: Line[] = [];
  const input = new PassThrough();
  const stop = new AbortController();
  let n = 0;
  const request = async (op: string, args?: Record<string, unknown>): Promise<Line> => {
    const id = `r${++n}`;
    input.write(`${JSON.stringify({ v: 1, id, op, ...(args === undefined ? {} : { args }) })}\n`);
    await until(() => lines.some((l) => l.type === "response" && l["id"] === id), 5000, `response ${id}`);
    return lines.find((l) => l.type === "response" && l["id"] === id)!;
  };
  const of = (type: string): Line[] => lines.filter((l) => l.type === type);
  return { lines, input, stop, request, of, write: (l: string) => void lines.push(JSON.parse(l) as Line) };
}

async function start(d: TestDevice, mesh: string, relay: RelayHarness, agent?: string, now: () => number = Date.now) {
  const h = harness();
  const session = await MeshSession.open({ ...sessionOpts(d, mesh, relay, { name: "vscode", kind: "vscode" }), sessionKey: "events:vscode" });
  const running = runEvents({ fetch: OFFLINE,
    session,
    mesh: new MeshFiles(d.home.meshDir(mesh), FS),
    env: FS,
    device: d.device,
    version: "test",
    write: h.write,
    input: h.input,
    signal: h.stop.signal,
    now,
    pollMs: 20,
    leasePollMs: 1000,
    ...(agent === undefined ? {} : { agent }),
  });
  cleanup.push(async () => {
    h.stop.abort();
    await running;
    await session.stop();
  });
  await until(() => h.of("snapshot").length > 0, 5000, "first snapshot");
  return h;
}

function setup(home: Home, relay: RelayHarness, agent?: string) {
  const h = harness();
  const running = runSetupEvents({
    home,
    defaultName: "fresh",
    dialer: relay.dialer,
    version: "test",
    write: h.write,
    input: h.input,
    signal: h.stop.signal,
    now: Date.now,
    fetch: relay.fetch,
    platform: process.platform,
    ...(agent === undefined ? {} : { agent }),
  });
  cleanup.push(async () => {
    h.stop.abort();
    await running;
  });
  return { ...h, running };
}

describe("adding a device through wim events", () => {
  it("invites, shows a waiting request without its code, and admits it by the code typed", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["admin"]);
    const e = await start(devices[0]!, mesh, relay);
    expect(e.of("snapshot")[0]!["joins"]).toEqual([]);
    expect(await e.request("invite", { exp: 10 })).toMatchObject({ ok: false, error: { code: "input" } });
    expect(await e.request("invite")).toMatchObject({ ok: true, result: { exp: expect.any(Number) } });
    const made = await e.request("invite", { exp: 600_000 });
    expect(made).toMatchObject({ ok: true, result: { code: expect.stringMatching(/^wim1_/), invite: expect.any(String), exp: expect.any(Number) } });
    const joiner = await newDevice("newbox");
    let sas = "";
    const joined = joinMesh({ home: joiner.home, device: joiner.device, code: (made["result"] as { code: string }).code, dialer: relay.dialer, now: Date.now, showSas: (s) => (sas = s) });
    await until(() => e.of("join").length > 0);
    const [added] = e.of("join");
    expect(added).toMatchObject({ op: "add", request: { name: "newbox", id: joiner.device.id, invite: (made["result"] as { invite: string }).invite } });
    expect(JSON.stringify(e.lines)).not.toContain(sas);
    const snap = await e.request("snapshot");
    expect(snap["ok"]).toBe(true);
    expect(e.of("snapshot").at(-1)!["joins"]).toEqual([expect.objectContaining({ name: "newbox" })]);
    expect(await e.request("admit", { device: "newbox", code: "AAAAA-AAAAA" })).toMatchObject({ ok: false, error: { code: "mismatch" } });
    expect(await e.request("admit", { device: "newbox", code: sas })).toMatchObject({ ok: true, result: { device: "newbox" } });
    await joined;
    expect(e.of("join").at(-1)).toMatchObject({ op: "remove", request: { name: "newbox" } });
    await until(() => e.of("device").some((d) => d["name"] === "newbox"));
  }, 20_000);

  it("starts, gives a snapshot and goes on with a saved request that cannot be read, and answers an admit", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["admin"]);
    const s = await MeshSession.open({ ...sessionOpts(devices[0]!, mesh, relay, { name: "a" }) });
    s.start();
    await s.ready(3000);
    cleanup.push(() => s.stop({ ended: true }));
    const ask = async (code: string, name: string) => {
      const d = await newDevice(name);
      let sas = "";
      const came = new Promise((resolve) => s.once("join", resolve));
      const done = joinMesh({ home: d.home, device: d.device, code, dialer: relay.dialer, now: Date.now, showSas: (x) => (sas = x) });
      done.catch(() => undefined);
      await came;
      await s.joinsKept();
      return { d, sas, done };
    };
    const [one, two, three] = [await issueInvite(s, { ttlMs: 600_000, auto: false, now: Date.now }), await issueInvite(s, { ttlMs: 600_000, auto: false, own: true, now: Date.now }), await issueInvite(s, { ttlMs: 600_000, auto: false, now: Date.now })];
    const stuck = await ask(one.code, "stuck");
    let busy = unreadable(s.mesh, stuck.d.device.id);
    try {
      const e = await start(devices[0]!, mesh, relay);
      expect(e.of("snapshot")[0]!["joins"]).toEqual([]);
      const mine = await ask(two.code, "mine");
      // A poll goes on past it.
      await until(() => e.of("join").some((j) => (j["request"] as { name: string }).name === "mine"));
      expect((await e.request("snapshot"))["ok"]).toBe(true);
      expect(e.of("snapshot").at(-1)!["joins"]).toEqual([expect.objectContaining({ name: "mine" })]);
      // Readable again, it is announced; busy once more as the roster is published, it is not taken back.
      busy.over();
      await until(() => e.of("join").some((j) => (j["request"] as { name: string }).name === "stuck"));
      relay.toRelay = (text) => {
        if (text.includes('"t":"roster.publish"')) busy = unreadable(s.mesh, stuck.d.device.id);
        return text;
      };
      expect(await e.request("admit", { device: "mine", code: mine.sas })).toMatchObject({ ok: true, result: { device: "mine", trusted: true } });
      await mine.done;
      relay.toRelay = undefined;
      const after = await ask(three.code, "after");
      after.done.catch(() => undefined);
      await until(() => e.of("join").some((j) => (j["request"] as { name: string }).name === "after"));
      expect(e.of("join").filter((j) => j["op"] === "remove").map((j) => (j["request"] as { name: string }).name)).toEqual(["mine"]);
    } finally {
      busy.over();
    }
  }, 30_000);

  it("answers an admit though the folder of the saved requests cannot be read once the roster is published", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["admin"]);
    const e = await start(devices[0]!, mesh, relay);
    const made = (await e.request("invite", { own: true }))["result"] as { code: string };
    const d = await newDevice("newbox");
    let sas = "";
    const joined = joinMesh({ home: d.home, device: d.device, code: made.code, dialer: relay.dialer, now: Date.now, showSas: (s) => (sas = s) });
    await until(() => e.of("join").length > 0);
    const { joinsDir } = new MeshFiles(devices[0]!.home.meshDir(mesh), FS);
    relay.toRelay = (text) => {
      if (text.includes('"t":"roster.publish"')) {
        rmSync(joinsDir, { recursive: true, force: true });
        writeFileSync(joinsDir, "not a folder");
      }
      return text;
    };
    expect(await e.request("admit", { device: "newbox", code: sas })).toMatchObject({ ok: true, result: { device: "newbox", trusted: true } });
    await joined;
    rmSync(joinsDir, { force: true });
    // The next poll says that the request is dealt with.
    await until(() => e.of("join").some((j) => j["op"] === "remove"));
  }, 20_000);

  it("says in the answer to an admit that another request of the device could not be read", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["admin"]);
    const e = await start(devices[0]!, mesh, relay);
    const made = async (own: boolean) => (await e.request("invite", { own }))["result"] as { code: string; invite: string };
    const [ordinary, mine] = [await made(false), await made(true)];
    const get = Invites.prototype.get;
    const read = vi.spyOn(Invites.prototype, "get").mockImplementation(async function (this: Invites, id) {
      if (id === ordinary.invite) throw new Error("too many open files");
      return get.call(this, id);
    });
    try {
      const d = await newDevice("newbox");
      let sas = "";
      const ask = (code: string) => void joinMesh({ home: d.home, device: d.device, code, dialer: relay.dialer, now: Date.now, showSas: (s) => (sas = s) }).catch(() => undefined);
      ask(ordinary.code);
      await until(() => read.mock.calls.some(([id]) => id === ordinary.invite));
      ask(mine.code);
      await until(() => e.of("join").some((j) => j["op"] === "add"));
      expect(await e.request("admit", { device: "newbox", code: sas, invite: mine.invite })).toMatchObject({ ok: true, result: { device: "newbox", trusted: false, unread: true } });
    } finally {
      read.mockRestore();
    }
  }, 20_000);

  it("refuses an admit the client refuses, and keeps going when the join requests do not read", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["admin"]);
    const e = await start(devices[0]!, mesh, relay);
    const twin = async (code: string) => {
      const d = await newDevice("twin");
      let sas = "";
      const done = joinMesh({ home: d.home, device: d.device, code, dialer: relay.dialer, now: Date.now, showSas: (s) => (sas = s) });
      done.catch(() => undefined);
      await until(() => sas !== "");
      return { sas, done };
    };
    const one = await twin(((await e.request("invite", { own: true }))["result"] as { code: string }).code);
    const two = await twin(((await e.request("invite"))["result"] as { code: string }).code);
    await until(() => e.of("join").filter((j) => j["op"] === "add").length === 2);
    expect(await e.request("admit", { device: "twin", code: one.sas })).toMatchObject({ ok: true, result: { device: "twin", trusted: false, namesake: true } });
    await one.done;
    expect(await e.request("admit", { device: "twin", code: two.sas })).toMatchObject({ ok: false, error: { code: "refused", message: "could not admit twin: the name twin is taken" } });
    // The requests' folder becomes a file: each poll's join pass fails, and the next one still runs.
    // A message shows at the start of a pass; once a second one shows, the pass after the first ended.
    const files = new MeshFiles(devices[0]!.home.meshDir(mesh), FS);
    await fs.rm(files.joinsDir, { recursive: true, force: true });
    await fs.writeFile(files.joinsDir, "not a folder");
    const peer = await MeshSession.open({ ...sessionOpts(devices[0]!, mesh, relay, { name: "peer" }) });
    peer.start();
    await peer.ready(3000);
    cleanup.push(() => peer.stop({ ended: true }));
    for (const text of ["one", "two"]) {
      await peer.send("vscode@admin", text);
      await until(() => e.of("message").some((m) => m["text"] === text && m["dir"] === "in"));
    }
    await fs.rm(files.joinsDir, { force: true });
  }, 20_000);

  it("refuses invite, admit and join to an events process an agent started", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["admin"]);
    const e = await start(devices[0]!, mesh, relay, "CLAUDECODE");
    expect(await e.request("invite")).toMatchObject({ ok: false, error: { code: "refused", message: expect.stringMatching(/inviting a device is the person's/) } });
    expect(await e.request("admit", { device: "x", code: "AAAAA-AAAAA" })).toMatchObject({ ok: false, error: { code: "refused" } });
    const s = setup(new Home(await scratch("agent-setup"), { ...FS, uid: process.getuid?.() }), relay, "CLAUDECODE");
    expect(await s.request("join", { code: "wim1_x" })).toMatchObject({ ok: false, error: { code: "refused", message: expect.stringMatching(/joining a mesh is the person's/) } });
  });
});

describe("own-device trust through wim events", () => {
  it("records own in the invite only, trusts on admit, and reads added_by from the roster chain alone", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["admin"]);
    const e = await start(devices[0]!, mesh, relay);
    const files = new MeshFiles(devices[0]!.home.meshDir(mesh), FS);
    const { Invites } = await import("../src/joins.ts");
    const invites = new Invites(files, FS, Date.now);
    const join = async (name: string, own: boolean | undefined, extra: Record<string, unknown> = {}) => {
      const made = (await e.request("invite", own === undefined ? {} : { own }))["result"] as { code: string; invite: string };
      expect((await invites.get(made.invite))!.own).toBe(own === true ? true : undefined);
      // The answer is never in the code: an invite code is a strict schema.
      expect(Object.keys(parseInvite(made.code))).not.toContain("own");
      const d = await newDevice(name);
      let sas = "";
      const joined = joinMesh({ home: d.home, device: d.device, code: made.code, dialer: relay.dialer, now: Date.now, showSas: (x) => (sas = x) });
      await until(() => e.of("join").some((j) => (j["request"] as { name: string }).name === name));
      // The join row says whether admitting it will trust it, so the UI can say so where the code is typed.
      expect(e.of("join").find((j) => (j["request"] as { name: string }).name === name)!["request"]).toMatchObject({ own: own === true });
      const answer = await e.request("admit", { device: name, code: sas, ...extra });
      await joined;
      return { d, answer };
    };
    const mine = await join("mine", true);
    expect(mine.answer).toMatchObject({ ok: true, result: { device: "mine", trusted: true } });
    expect((await files.loadConfig()).policy[mine.d.device.id]).toBe("deliver");
    await until(() => e.of("device").some((r) => r["name"] === "mine" && r["policy"] === "deliver" && r["added_by"] === "admin" && r["added_by_id"] === devices[0]!.device.id));
    // Not own, or own: false: held. An `own` a UI adds to `admit` is not an argument of it.
    const theirs = await join("theirs", false, { own: true, trusted: true });
    expect(theirs.answer).toMatchObject({ ok: true, result: { device: "theirs", trusted: false } });
    const plain = await join("plain", undefined);
    expect(plain.answer).toMatchObject({ ok: true, result: { trusted: false } });
    const policy = (await files.loadConfig()).policy;
    expect([policy[theirs.d.device.id], policy[plain.d.device.id]]).toEqual([undefined, undefined]);
    // A peer's text that names an adder or an own flag changes no device row.
    const peer = await MeshSession.open({ ...sessionOpts(theirs.d, mesh, relay, { name: "peer" }) });
    peer.start();
    await peer.ready(3000);
    cleanup.push(() => peer.stop({ ended: true }));
    const rows = () => JSON.stringify(e.of("snapshot").at(-1)!["devices"]);
    await e.request("snapshot");
    const before = rows();
    await peer.send("vscode@admin", JSON.stringify({ added_by: "theirs", own: true, device: { name: "plain", added_by: "theirs", policy: "deliver" } }));
    await until(() => e.of("held").length > 0 || e.of("message").some((m) => m["dir"] === "in"));
    await e.request("snapshot");
    expect(rows()).toBe(before);
    expect(JSON.parse(before)).toEqual(expect.arrayContaining([expect.objectContaining({ name: "theirs", added_by: "admin", policy: "hold" })]));
  }, 30_000);

  it("answers admit with the trust given, not with what the chosen row said, when a device asked with two invites", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["admin"]);
    const e = await start(devices[0]!, mesh, relay);
    const d = await newDevice("newbox");
    let sas = "";
    const joins: Promise<unknown>[] = [];
    const ask = async (own: boolean): Promise<string> => {
      const made = (await e.request("invite", { own }))["result"] as { code: string; invite: string };
      joins.push(joinMesh({ home: d.home, device: d.device, code: made.code, dialer: relay.dialer, now: Date.now, showSas: (x) => (sas = x) }));
      await until(() => e.of("join").some((j) => (j["request"] as { invite: string }).invite === made.invite));
      return made.invite;
    };
    await ask(false);
    const own = await ask(true);
    // The person picks the own-device row.
    expect(e.of("join").find((j) => (j["request"] as { invite: string }).invite === own)!["request"]).toMatchObject({ own: true });
    expect(await e.request("admit", { device: "newbox", code: sas, invite: own })).toMatchObject({ ok: true, result: { device: "newbox", trusted: false } });
    expect((await new MeshFiles(devices[0]!.home.meshDir(mesh), FS).loadConfig()).policy[d.device.id]).toBeUndefined();
    // Both waits end; the second to save finds the mesh there already.
    expect((await Promise.allSettled(joins)).some((r) => r.status === "fulfilled")).toBe(true);
  }, 20_000);

  it("admits nobody when the invite the person chose expired while they read the code, though another waits", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["admin"]);
    let ahead = 0;
    const e = await start(devices[0]!, mesh, relay, undefined, () => Date.now() + ahead);
    const d = await newDevice("newbox");
    let sas = "";
    const ask = async (args: { exp: number; own: boolean }): Promise<string> => {
      const made = (await e.request("invite", args))["result"] as { code: string; invite: string };
      void joinMesh({ home: d.home, device: d.device, code: made.code, dialer: relay.dialer, now: Date.now, showSas: (x) => (sas = x) }).catch(() => undefined);
      await until(() => e.of("join").some((j) => (j["request"] as { invite: string }).invite === made.invite));
      return made.invite;
    };
    const chosen = await ask({ exp: 600_000, own: false });
    const own = await ask({ exp: 3_600_000, own: true });
    const policy = async () => (await new MeshFiles(devices[0]!.home.meshDir(mesh), FS).loadConfig()).policy[d.device.id];
    // The dialog about the ordinary invite is open; it said nothing of trust.
    ahead = 700_000;
    expect(await e.request("admit", { device: "newbox", code: sas, invite: chosen })).toMatchObject({ ok: false, error: { code: "not_found", message: expect.stringContaining("is not waiting any more") } });
    expect(await policy()).toBeUndefined();
    expect(await e.request("admit", { device: "newbox", code: sas, invite: "short" })).toMatchObject({ ok: false, error: { code: "input" } });
    expect(await e.request("admit", { device: "newbox", code: "AAAAA-AAAAA", invite: own })).toMatchObject({ ok: false, error: { code: "mismatch" } });
    // The other one, chosen for itself, is admitted as its own dialog says.
    expect(await e.request("admit", { device: "newbox", code: sas, invite: own })).toMatchObject({ ok: true, result: { trusted: true } });
    expect(await policy()).toBe("deliver");
  }, 20_000);

  it("refuses invite { own } to an events process an agent started, and makes no invite", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["admin"]);
    const e = await start(devices[0]!, mesh, relay, "CODEX_SANDBOX");
    expect(await e.request("invite", { own: true })).toMatchObject({ ok: false, error: { code: "refused" } });
    expect(await e.request("invite", { own: "yes" })).toMatchObject({ ok: false, error: { code: "input" } });
    expect(await fs.readdir(new MeshFiles(devices[0]!.home.meshDir(mesh), FS).invitesDir).catch(() => [])).toEqual([]);
  });
});

describe("device rows and the roster they come from", () => {
  it("never sends a device's row without its adder when the roster moves while the adders are read", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["admin"]);
    const d = devices[0]!;
    /** Runs `hook` once, inside the next roster read: the read the adders of a new roster need. */
    class Paused extends MeshFiles {
      hook: (() => Promise<void>) | undefined;
      override async loadRoster(seq: number) {
        const h = this.hook;
        this.hook = undefined;
        if (h !== undefined) await h();
        return super.loadRoster(seq);
      }
    }
    const files = new Paused(d.home.meshDir(mesh), FS);
    const h = harness();
    const session = await MeshSession.open({ ...sessionOpts(d, mesh, relay, { name: "vscode", kind: "vscode" }), sessionKey: "events:vscode", mesh: files });
    const running = runEvents({ fetch: OFFLINE, session, mesh: files, env: FS, device: d.device, version: "test", write: h.write, input: h.input, signal: h.stop.signal, now: Date.now, pollMs: 20, leasePollMs: 1000 });
    cleanup.push(async () => {
      h.stop.abort();
      await running;
      await session.stop();
    });
    await until(() => h.of("snapshot").length > 0, 5000, "first snapshot");
    const admin = await MeshSession.open({ ...sessionOpts(d, mesh, relay, { name: "a", kind: "cli" }) });
    admin.start();
    await admin.ready(3000);
    cleanup.push(() => admin.stop({ ended: true }));
    const { issueInvite, decideJoin } = await import("../src/admin.ts");
    const add = async (name: string) => {
      const inv = await issueInvite(admin, { ttlMs: 600_000, auto: true, now: Date.now });
      const n = await newDevice(name);
      const decided = new Promise<void>((resolve) => admin.once("join", (body) => void decideJoin(admin, body, async () => true, Date.now).then(() => resolve())));
      await Promise.all([joinMesh({ home: n.home, device: n.device, code: inv.code, dialer: relay.dialer, now: Date.now, showSas: () => undefined }), decided]);
      return n;
    };
    // While the events process reads the adders of the roster that adds `first`, the roster moves
    // on again and adds `second`.
    let second: TestDevice | undefined;
    files.hook = async () => {
      second = await add("second");
      await until(() => session.roster.devices.some((x) => x.id === second!.device.id));
    };
    await add("first");
    await until(() => e2(h).some((r) => r["name"] === "second"), 10_000, "second's row");
    const firstRowOfSecond = e2(h).find((r) => r["name"] === "second")!;
    expect(firstRowOfSecond).toMatchObject({ added_by: "admin", added_by_id: d.device.id });
  }, 30_000);
});

/** The device rows a harness was sent, in order. */
const e2 = (h: ReturnType<typeof harness>): Line[] => h.of("device");

describe("setup mode", () => {
  it("joins a mesh from a device with no keys yet, then ends", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["admin", "member"]);
    const admin = await MeshSession.open({ ...sessionOpts(devices[0]!, mesh, relay, { name: "a" }) });
    admin.start();
    await admin.ready(3000);
    cleanup.push(() => admin.stop({ ended: true }));
    const { issueInvite, admitPending, decideJoin } = await import("../src/admin.ts");
    const inv = await issueInvite(admin, { ttlMs: 600_000, auto: false, now: Date.now });
    // A device admitted after this invite's pin: the joiner's chain shows who added it.
    const late = await newDevice("late");
    const auto = await issueInvite(admin, { ttlMs: 600_000, auto: true, now: Date.now });
    const decided = new Promise<void>((resolve) => admin.once("join", (body) => void decideJoin(admin, body, async () => true, Date.now).then(() => resolve())));
    await Promise.all([joinMesh({ home: late.home, device: late.device, code: auto.code, dialer: relay.dialer, now: Date.now, showSas: () => undefined }), decided]);
    const home = new Home(await scratch("setup"), { ...FS, uid: process.getuid?.() });
    const s = setup(home, relay);
    await until(() => s.of("setup").length > 0);
    expect(s.of("setup")[0]).toMatchObject({ v: 1, version: "test", device: null });
    expect(await s.request("snapshot")).toMatchObject({ ok: false, error: { code: "setup" } });
    s.input.write("not json\n");
    s.input.write(`${JSON.stringify({ v: 2, id: "x", op: "join" })}\n`);
    expect(await s.request("join")).toMatchObject({ ok: false, error: { code: "input" } });
    s.input.write("   \n");
    expect(await s.request("join", { code: "wim1_nonsense" })).toMatchObject({ ok: false, error: { code: "input" } });
    expect(await home.loadDevice()).toBeUndefined();
    expect(s.of("response").filter((r) => r["id"] === undefined).length).toBe(2);
    // No name: the device takes the default one.
    const answer = await s.request("join", { code: inv.code });
    expect(answer).toMatchObject({ ok: true, result: { device: { name: "fresh" }, code: expect.stringMatching(/^[0-9A-Z]{5}-[0-9A-Z]{5}$/) } });
    expect(await s.request("join", { code: inv.code })).toMatchObject({ ok: false, error: { code: "busy" } });
    await admin.listPeers();
    await admin.settled();
    await admitPending(admin, "fresh", (answer["result"] as { code: string }).code, Date.now);
    await s.running;
    // Who admitted it, then every other device: member joined before the invite's pin (no adder
    // known here), late after it (added by admin).
    expect(s.of("joined")[0]).toMatchObject({
      mesh: `${mesh.slice(0, 4)}…`,
      admitted_by: { name: "admin", id: devices[0]!.device.id },
      devices: [{ name: "admin", id: devices[0]!.device.id }, { name: "member", id: devices[1]!.device.id }, { name: "late", id: late.device.id, added_by: "admin", added_by_id: devices[0]!.device.id }],
    });
    expect((s.of("joined")[0]!["devices"] as Array<Record<string, unknown>>)[1]).not.toHaveProperty("added_by");
  }, 20_000);

  it("reports a join that fails after its code was shown, and can try again", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["admin"]);
    const admin = await MeshSession.open({ ...sessionOpts(devices[0]!, mesh, relay, { name: "a" }) });
    admin.start();
    await admin.ready(3000);
    cleanup.push(() => admin.stop({ ended: true }));
    const { issueInvite } = await import("../src/admin.ts");
    const inv = await issueInvite(admin, { ttlMs: 600_000, auto: false, now: Date.now });
    const d = await newDevice("known");
    const s = setup(d.home, relay);
    await until(() => s.of("setup").length > 0);
    expect(s.of("setup")[0]).toMatchObject({ device: { name: "known", id: d.device.id } });
    expect(await s.request("join", { code: inv.code })).toMatchObject({ ok: true, result: { device: { name: "known" } } });
    // The relay goes away while the device waits for an admin.
    relay.dropAll(1006);
    await until(() => s.of("join_failed").length > 0);
    expect(s.of("join_failed")[0]).toMatchObject({ message: expect.any(String) });
    expect(await s.request("join", { code: inv.code })).toMatchObject({ ok: true });
    s.input.end();
    await s.running;
  }, 20_000);

  it("says a join that fails before its code is shown, or one for a mesh this device is in, and ends on an aborted signal", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["admin"]);
    const admin = await MeshSession.open({ ...sessionOpts(devices[0]!, mesh, relay, { name: "a" }) });
    admin.start();
    await admin.ready(3000);
    cleanup.push(() => admin.stop({ ended: true }));
    const { issueInvite } = await import("../src/admin.ts");
    const inv = await issueInvite(admin, { ttlMs: 600_000, auto: false, now: Date.now });
    // The relay cannot be reached: refused before any code, and the next try still runs.
    const home = new Home(await scratch("setup-down"), { ...FS, uid: process.getuid?.() });
    const s = setup(home, relay);
    relay.down = true;
    expect(await s.request("join", { code: inv.code, name: "named" })).toMatchObject({ ok: false, error: { code: "error" } });
    expect((await home.loadDevice())?.name).toBe("named");
    relay.down = false;
    // A device already in the mesh the code is for.
    const mine = setup(devices[0]!.home, relay);
    expect(await mine.request("join", { code: inv.code })).toMatchObject({ ok: false, error: { code: "error", message: expect.stringMatching(/already in that mesh/) } });
    // An aborted signal ends it at once.
    const stop = new AbortController();
    stop.abort();
    await runSetupEvents({ home, defaultName: "x", dialer: relay.dialer, version: "t", write: () => undefined, input: new PassThrough(), signal: stop.signal, now: Date.now, fetch: relay.fetch, platform: process.platform });
  }, 20_000);

  it("is what `wim events --json` runs on a device in no mesh, and refuses an agent's invite in a mesh", async () => {
    const relay = new RelayHarness();
    const t = term(await scratch("events-setup"), relay);
    const stdin = new PassThrough();
    t.io.stdin = stdin;
    const running = run(t, "events", "--json");
    await until(() => t.out.some((l) => l.includes('"type":"setup"')));
    stdin.end();
    expect(await running).toBe(0);
    const agent = term(await scratch("events-agent"), relay, {}, { CLAUDECODE: "1" });
    const agentIn = new PassThrough();
    agent.io.stdin = agentIn;
    const agentRun = run(agent, "events", "--json");
    agentIn.write(`${JSON.stringify({ v: 1, id: "j", op: "join", args: { code: "wim1_x" } })}\n`);
    await until(() => agent.out.some((l) => l.includes('"refused"')));
    agentIn.end();
    expect(await agentRun).toBe(0);
    // In a mesh, an events process an agent started refuses `invite`.
    const { devices } = await makeMesh(relay, ["admin"]);
    const inMesh = term(devices[0]!.root, relay, {}, { CLAUDECODE: "1" });
    const meshIn = new PassThrough();
    inMesh.io.stdin = meshIn;
    const meshRun = run(inMesh, "events", "--json");
    await until(() => inMesh.out.some((l) => l.includes('"type":"snapshot"')));
    meshIn.write(`${JSON.stringify({ v: 1, id: "i", op: "invite" })}\n`);
    await until(() => inMesh.out.some((l) => l.includes('"refused"')));
    meshIn.end();
    expect(await meshRun).toBe(0);
    void said;
  });
});
