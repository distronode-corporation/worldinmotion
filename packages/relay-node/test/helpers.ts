// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { X509Certificate } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { ClientRequestArgs } from "node:http";
import { connect as tlsConnect, type ConnectionOptions, type TLSSocket } from "node:tls";
import {
  b64u,
  createGenesisRoster,
  deviceIdFromSignPub,
  generateDeviceKeys,
  makeDeviceRecord,
  nextRoster,
  randomBytes,
  rosterRef,
  sealMessage,
  signAuth,
  spkiPin,
  ulid,
  type DeviceKeys,
  type Roster,
} from "@worldinmotion/protocol";
import { MeshRelay } from "@worldinmotion/relay-core";
import { afterEach, expect, onTestFinished, vi } from "vitest";
import { WebSocket } from "ws";
import { start, type RunningRelay } from "../src/index.ts";

/** Where test scratch directories go: `WIM_TEST_TMP` when set, else the system temp directory (honours TMPDIR). */
function scratchRoot(): string {
  return process.env["WIM_TEST_TMP"] || tmpdir();
}

/** A scratch directory under the user's cache (never the shared system temp), removed after the test. */
export async function scratchDir(): Promise<string> {
  const root = scratchRoot();
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, "wim-relay-node-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** A test client socket that buffers relay frames and hands them out in order. */
export class Dial {
  readonly ws: WebSocket;
  private readonly frames: Record<string, any>[] = [];
  private waiters: ((f: Record<string, any>) => void)[] = [];
  readonly closed: Promise<{ code: number; reason: string }>;

  constructor(url: string, opts: ConstructorParameters<typeof WebSocket>[2] = {}) {
    this.ws = new WebSocket(url, opts);
    this.ws.on("message", (data: Buffer) => {
      const f = JSON.parse(data.toString("utf8")) as Record<string, any>;
      const w = this.waiters.shift();
      if (w) w(f);
      else this.frames.push(f);
    });
    this.closed = new Promise((resolve) => this.ws.on("close", (code, reason) => resolve({ code, reason: reason.toString() })));
  }

  opened(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.ws.once("open", () => resolve());
      this.ws.once("error", reject);
    });
  }

  next(): Promise<Record<string, any>> {
    const f = this.frames.shift();
    return f ? Promise.resolve(f) : new Promise((resolve) => this.waiters.push(resolve));
  }

  /** The next frame of type `t`, skipping others. */
  async nextOf(t: string): Promise<Record<string, any>> {
    for (;;) {
      const f = await this.next();
      if (f["t"] === t) return f;
    }
  }

  send(frame: unknown): void {
    this.ws.send(typeof frame === "string" ? frame : JSON.stringify(frame));
  }
}

/**
 * A TLS connection that ignores CA validation and accepts the server only if its certificate's
 * SPKI hash equals `pin` (SPEC revision 3b, section A), as a client with a pinned invite does.
 */
export function pinnedConnection(pin: string) {
  return (options: ClientRequestArgs): TLSSocket => {
    const socket = tlsConnect({ ...(options as ConnectionOptions), rejectUnauthorized: false });
    socket.once("secureConnect", () => {
      const cert = socket.getPeerX509Certificate() as X509Certificate;
      const spki = new Uint8Array(cert.publicKey.export({ type: "spki", format: "der" }));
      if (spkiPin(spki) !== pin) socket.destroy(new Error("certificate pin mismatch"));
    });
    return socket;
  };
}

/** The relays a test started, closed after it. */
export const running: RunningRelay[] = [];
afterEach(async () => {
  for (const r of running.splice(0)) await r.close();
});

/** Stops one of them now. */
export async function stop(r: RunningRelay): Promise<void> {
  running.splice(running.indexOf(r), 1);
  await r.close();
}

export async function relay(config: Partial<Parameters<typeof start>[0]> = {}): Promise<RunningRelay & { lines: string[] }> {
  const lines: string[] = [];
  const r = await start({ db: join(await scratchDir(), "relay.db"), port: 0, log: (l) => void lines.push(l), ...config });
  running.push(r);
  return Object.assign(r, { lines });
}

export type Device = { name: string; keys: DeviceKeys; id: string };
export const device = (name: string): Device => {
  const keys = generateDeviceKeys();
  return { name, keys, id: deviceIdFromSignPub(keys.signPub) };
};

/** Opens a session over a real socket: hello, auth, ready. `at`: where to dial the relay known as `url`. */
export async function session(url: string, d: Device, r: Roster, name: string, opts: { sid?: string; resume?: string; cursor?: number } = {}, at = url) {
  const c = new Dial(`${at}/v1/${r.mesh}`);
  const hello = await c.next();
  const sid = opts.sid ?? ulid();
  const resume = opts.resume ?? b64u.encode(randomBytes(32));
  c.send(
    signAuth(
      {
        relay: url,
        mesh: r.mesh,
        nonce: hello["nonce"],
        at: Date.now(),
        session: { name, kind: "cli", sid, resume },
        resume: opts.cursor === undefined ? undefined : { cursor: opts.cursor },
        pin: rosterRef(r),
      },
      d.keys,
    ),
  );
  const ready = await Promise.race([c.nextOf("ready"), c.closed.then(({ code }) => Promise.reject(new Error(`closed ${code}`)))]);
  return { c, sid, resume, ready, name };
}

/** A mesh of an admin device and one member, created and published over the wire. */
export async function mesh(url: string) {
  const admin = device("admin");
  const member = device("laptop");
  const genesis = createGenesisRoster({ name: "admin", keys: admin.keys, now: Date.now() });
  const creator = new Dial(`${url}/v1/${genesis.mesh}`);
  await creator.next();
  creator.send({ t: "create", roster: genesis });
  expect((await creator.next())["t"]).toBe("roster");
  creator.ws.close();
  const r2 = nextRoster(genesis, { add: [makeDeviceRecord("laptop", member.keys, "member", Date.now())] }, admin, Date.now());
  const root = await session(url, admin, genesis, "root");
  root.c.send({ t: "roster.publish", roster: r2 });
  expect((await root.c.nextOf("roster"))["chain"][0]).toEqual(r2);
  return { admin, member, roster: r2, root };
}

export const seal = (r: Roster, d: Device, s: { sid: string; name: string }, to: string[], seq: number, recipient: string | string[]) =>
  sealMessage({ roster: r, sender: { deviceId: d.id, keys: d.keys }, session: s.name, sid: s.sid, to, seq, at: Date.now(), text: "hi", recipients: [recipient].flat() });

const exec = DatabaseSync.prototype.exec;
/** The next event in which a relay's `method` runs is worked out to its end, and then its COMMIT fails (a full disk). */
export function failCommitAfter(method: "ci" | "onMessage"): void {
  let armed = false;
  const run = MeshRelay.prototype[method] as (this: MeshRelay, ...args: unknown[]) => unknown;
  const calls = vi.spyOn(MeshRelay.prototype, method).mockImplementationOnce(function (this: MeshRelay, ...args: unknown[]) {
    const out = run.apply(this, args);
    armed = true;
    return out;
  } as never);
  const commits = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql: string) {
    if (armed && sql === "COMMIT") {
      armed = false;
      throw new Error("database or disk is full");
    }
    exec.call(this, sql);
  });
  onTestFinished(() => {
    calls.mockRestore();
    commits.mockRestore();
  });
}
