// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// Test helpers: scratch directories, an in-process relay (relay-core) behind a Dialer, and
// devices and meshes built through the real create, invite and join flows.

import { MemoryStore, MeshRelay, Rendezvous, type Conn, type ConnState, type RdvOutcome, type RdvPut } from "@worldinmotion/relay-core";
import { promises as fs } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { inject } from "vitest";
import { createMesh, decideJoin, issueInvite, joinMesh } from "../src/admin.ts";
import { MeshSession, type SessionOptions } from "../src/client.ts";
import type { SpoolItem } from "../src/spool.ts";
import { fsOps, type FsEnv } from "../src/fsx.ts";
import type { Platform } from "../src/platform.ts";
import { Home, type Device, type LocalDevice } from "../src/home.ts";
import { b64u, deviceIdFromSignPub, type DeviceKeys, type Prekey } from "@worldinmotion/protocol";
import { createPrivateKey, sign as edSign } from "node:crypto";
import { certBytes, channelFor, ephemeral, helloTranscript, runKey, type CertBody, type Channel } from "../src/channel.ts";
import { MeshFiles, type BreakerLimits, type BreakerTier } from "../src/mesh.ts";
import type { Dialer, WireSocket } from "../src/wire.ts";
import { main, type CliIO } from "../src/cli.ts";
import { said, scriptedTerm, type Term } from "../src/selftest.ts";

export const RELAY = "ws://127.0.0.1:4444";
/** The real platform: tests that use real files run the client as it runs on this machine. */
export const FS: FsEnv = { platform: process.platform, pid: process.pid };

/** False on Windows, which has no POSIX mode bits: there a file's mode reads 666 whatever was asked. */
export const POSIX = process.platform !== "win32";

/**
 * A POSIX platform, for tests of the checks on real files' mode bits. On POSIX the test sets the
 * mode itself. Windows reports every file and directory as mode 666, so a client told it runs on
 * Linux reads them all as open to group and others.
 */
export const POSIX_VIEW: Platform = POSIX ? process.platform : "linux";

/**
 * A live process that is not this one, on every platform: this process's parent (the test
 * runner). Tests write it into lock files as "another process holds this".
 */
export const LIVE_PID = process.ppid;

/**
 * A fresh directory in this run's scratch directory, which scratch-setup.ts (the globalSetup in
 * vitest.config.ts) makes under `WIM_TEST_TMP` or the system temp directory, and removes when the
 * run ends unless WIM_KEEP_SCRATCH=1.
 */
export async function scratch(prefix = "t"): Promise<string> {
  return fs.mkdtemp(join(inject("wimClientScratch"), `${prefix}-`));
}

/** A fetch for tests that must reach no network: every call fails as an unreachable host would. */
export const OFFLINE = (async () => {
  throw new Error("no network in tests");
}) as unknown as typeof fetch;

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Polls until `check` is true, or fails after `ms`. */
// Windows CI is slower at file work (antivirus scans each new file), so its default wait is longer.
const UNTIL_DEFAULT_MS = process.platform === "win32" ? 10_000 : 3000;

export async function until(check: () => boolean | Promise<boolean>, ms = UNTIL_DEFAULT_MS, what = "condition"): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

type Socket = WireSocket & { deliver(text: string): void; shut(code: number, reason: string): void };

/** One in-process relay process: a MeshRelay per mesh id, reached through `dialer`. */
export class RelayHarness {
  readonly relays = new Map<string, { relay: MeshRelay; conns: Map<string, { conn: Conn; socket: Socket }>; states: Map<string, ConnState> }>();
  now: () => number = Date.now;
  /** When set, dials fail (the relay is unreachable). */
  down = false;
  /** Rewrites or drops (`undefined`) frames from the relay to the client. */
  toClient: ((text: string, connId: string) => string | undefined) | undefined;
  /** Rewrites or drops frames from the client to the relay. */
  toRelay: ((text: string, connId: string) => string | undefined) | undefined;
  readonly sentByClients: string[] = [];
  private next = 0;
  readonly createKey: string | undefined;
  /** With `rdv`, the relay keeps short invite codes' boxes, as relay-node does. */
  readonly rendezvous: Rendezvous | undefined;
  /** Whether the relay takes CI senders (`WIM_CI=1`); on unless a test turns it off. */
  readonly ci: boolean;
  /** Whether the host deletes a mesh for an admin's `mesh.delete`, as relay-node does; on unless a test turns it off. */
  readonly deletes: boolean;

  constructor(opts: { createKey?: string; rdv?: boolean; ci?: boolean; deletes?: boolean } = {}) {
    this.createKey = opts.createKey;
    this.ci = opts.ci ?? true;
    this.deletes = opts.deletes ?? true;
    if (opts.rdv === true) {
      const db = new DatabaseSync(":memory:");
      this.rendezvous = new Rendezvous({
        exec: (sql, ...p) => void db.prepare(sql).run(...p),
        all: (sql, ...p) => db.prepare(sql).all(...p) as Record<string, string | number | null>[],
        one: (sql, ...p) => db.prepare(sql).get(...p) as Record<string, string | number | null> | undefined,
        // The rendezvous store runs single statements only; it never asks for a transaction.
        transaction: (fn) => fn(),
      });
    }
  }

  /**
   * `fetch` for this relay's `GET /v1/rdv/<id>` (SPEC section 5), answered by its rendezvous store
   * as relay-node answers it. Anything else fails, as the test terminals' fetch does.
   */
  readonly fetch = (async (url: string) => {
    const m = /^http:\/\/127\.0\.0\.1:4444\/v1\/rdv\/([^/]*)$/.exec(url);
    if (m === null || this.rendezvous === undefined) throw new Error("no network in tests");
    const answer = this.rendezvous.get(m[1]!, "test", this.now());
    return new Response(JSON.stringify(answer.body), { status: answer.status });
  }) as unknown as typeof fetch;

  private meshFor(mesh: string) {
    let m = this.relays.get(mesh);
    if (m !== undefined) return m;
    const conns = new Map<string, { conn: Conn; socket: Socket }>();
    const states = new Map<string, ConnState>();
    const store = new MemoryStore();
    const relay = new MeshRelay(
      { meshId: mesh, relayUrls: [RELAY], ci: this.ci, ...(this.createKey === undefined ? {} : { createKey: this.createKey }) },
      {
        store,
        now: () => this.now(),
        connections: () => [...conns.values()].map((c) => c.conn),
        getState: (c) => states.get(c.id),
        setState: (c, s) => void states.set(c.id, s),
        log: () => undefined,
        ...(this.rendezvous === undefined ? {} : { rdvPut: (put: RdvPut, answer: (o: RdvOutcome) => void) => answer(this.rendezvous!.put(put, this.now())) }),
        // The mesh's state goes with its relay; the next dial builds a fresh one that holds nothing.
        ...(this.deletes ? { deleteMesh: () => void this.relays.delete(mesh) } : {}),
      },
    );
    m = { relay, conns, states };
    this.relays.set(mesh, m);
    return m;
  }

  relay(mesh: string): MeshRelay {
    return this.meshFor(mesh).relay;
  }

  readonly dials: Array<{ url: string; tlsPin?: string }> = [];

  readonly dialer: Dialer = async (url, opts) => {
    this.dials.push({ url, ...opts });
    if (this.down) throw new Error("connect ECONNREFUSED");
    const m = /\/v1\/([A-Za-z0-9_-]+)$/.exec(url);
    if (m === null || !url.startsWith(RELAY)) throw new Error(`unexpected url ${url}`);
    const mesh = this.meshFor(m[1]!);
    const id = `c${++this.next}`;
    let onMessage: (t: string) => void = () => undefined;
    let onClose: (c: number, r: string) => void = () => undefined;
    let open = true;
    const shut = (code: number, reason: string): void => {
      if (!open) return;
      open = false;
      // Off the relay's list in the same step as the relay is told, as on relay-node: gone before that,
      // its session would still name a connection that is nowhere, and a reconnect in between reads it.
      setImmediate(() => {
        mesh.relay.onClose(conn);
        mesh.conns.delete(id);
        onClose(code, reason);
      });
    };
    const socket: Socket = {
      send: (text) => {
        if (!open) return;
        this.sentByClients.push(text);
        const t = this.toRelay === undefined ? text : this.toRelay(text, id);
        // Frames sent before a close still arrive first, as on a real socket.
        if (t !== undefined) setImmediate(() => mesh.relay.onMessage(conn, t));
      },
      close: (code = 1000, reason = "") => shut(code, reason),
      onMessage: (cb) => void (onMessage = cb),
      onClose: (cb) => void (onClose = cb),
      deliver: (text) => {
        const t = this.toClient === undefined ? text : this.toClient(text, id);
        if (t !== undefined && open) setImmediate(() => onMessage(t));
      },
      shut,
    };
    const conn: Conn = { id, send: (text) => socket.deliver(text), close: (code, reason) => shut(code, reason) };
    // The relay greets on open; the client registers its handlers in the same tick. The connection
    // joins the relay's list in that same step, as on relay-node: listed before onOpen, it would
    // have no state yet, and a push to every connection in between would read it.
    setImmediate(() => {
      if (!open) return;
      mesh.conns.set(id, { conn, socket });
      mesh.relay.onOpen(conn, { source: "test" });
    });
    return socket;
  };

  /** Drops every connection to every mesh, like a network blip. */
  dropAll(code = 1006): void {
    for (const m of this.relays.values()) for (const { socket } of [...m.conns.values()]) socket.shut(code, "dropped");
  }

  /** Pushes a frame to every client connection of a mesh, as if the relay sent it. */
  inject(mesh: string, text: string): void {
    for (const { socket } of this.meshFor(mesh).conns.values()) socket.deliver(text);
  }

  tick(): void {
    for (const m of this.relays.values()) m.relay.tick(this.now());
  }
}

/** The roster seqs a mesh's files hold, in order. */
export async function rosterSeqs(files: MeshFiles): Promise<number[]> {
  return (await fs.readdir(files.rostersDir).catch(() => [] as string[]))
    .map((n) => /^(\d+)\.json$/.exec(n)?.[1])
    .filter((n): n is string => n !== undefined)
    .map(Number)
    .sort((x, y) => x - y);
}

export type TestDevice = { home: Home; device: LocalDevice; root: string };

/** The secret keys of a device made by `newDevice` (a plaintext key file), for tests that sign or seal by hand. */
export function keysOf(device: Device): DeviceKeys {
  const keys = (device as Partial<LocalDevice>).keys;
  if (keys === undefined) throw new Error("this device's keys are in a signer");
  return keys;
}

export async function newDevice(name: string): Promise<TestDevice> {
  const root = await scratch(name);
  const home = new Home(root, { ...FS, uid: process.getuid?.() });
  const device = await home.createDevice(name);
  return { home, device, root };
}

export function sessionOpts(d: TestDevice, mesh: string, relay: RelayHarness, extra: Partial<SessionOptions> = {}): SessionOptions {
  return {
    device: d.device,
    mesh: new MeshFiles(d.home.meshDir(mesh), FS),
    name: "agent",
    kind: "mcp",
    dialer: relay.dialer,
    env: FS,
    tickMs: 20,
    answerMs: 2000,
    reconnectMs: 20,
    random: () => 0.5,
    // An agent that asks before it acts, as most tests mean; tests of one that does not say so.
    asks: () => true,
    ...extra,
  };
}

/**
 * The current prekeys of these sessions' devices, for a frame a test seals by hand: from 1.0 a
 * session drops a scheme 1 box as `legacy_box` (SPEC section 6b), so a crafted frame carries a
 * scheme 2 box for each, as a current client's does.
 */
export function prekeysOf(...sessions: MeshSession[]): { prekeys: Record<string, Prekey> } {
  return { prekeys: Object.fromEntries(sessions.map((s) => [s.device.id, (s as unknown as { prekeys: { current(): Prekey } }).prekeys.current()])) };
}

/**
 * Resolves once each session's card from its last `ready` is sent (or failed): a test that moves a
 * session's clock to have its card sealed again moves it only after this, so the first card's
 * time is taken on the clock before the move.
 */
export async function cardsSent(...sessions: MeshSession[]): Promise<void> {
  for (const s of sessions) await (s as unknown as { carding: Promise<void> }).carding;
}

/** Whether session `s` holds a prekey of device `device`, learned from its card or a message header. */
export function knowsPrekey(s: MeshSession, device: string): boolean {
  return (s as unknown as { peerKeys: { known: Map<string, unknown> } }).peerKeys.known.has(device);
}

/**
 * Session options that reopen the migration window on device `d` (`wim legacy-boxes accept`), for
 * the tests of what the window does: a 1.0 session refuses v0.1 boxes without them.
 */
export async function windowOpen(d: TestDevice): Promise<{ legacyBoxesPath: string }> {
  const legacyBoxesPath = join(d.root, "legacy-boxes");
  await fs.writeFile(legacyBoxesPath, "accept\n");
  return { legacyBoxesPath };
}

/**
 * Session options with no housekeeping on a timer: a test runs each pass itself (`pass`). Every
 * pass reads and writes files; on a slow disk (Windows CI, with an on-access scanner) passes every
 * 20 ms queue the file work a test waits on behind them, and the test then times out (#147).
 */
export const BY_HAND = { tickMs: 3_600_000 } as const;

/** Makes the saved join request of the device `id` fail to read, as with too many open files, until `over`. */
export function unreadable(files: MeshFiles, id: string): { over: () => void } {
  const real = fsOps.readFile;
  let busy = true;
  fsOps.readFile = (path) => (busy && path.startsWith(join(files.joinsDir, "/")) && path.includes(id) ? Promise.reject(Object.assign(new Error("too many open files"), { code: "EMFILE" })) : real(path));
  return {
    over: () => {
      busy = false;
      fsOps.readFile = real;
    },
  };
}

/** Runs one housekeeping pass of `s`, then waits until everything it queued on the inbound queue ran. */
export async function pass(s: MeshSession): Promise<void> {
  await s.tick();
  const inner = s as unknown as { inbound: Promise<void> };
  for (let seen: Promise<void> | undefined; seen !== inner.inbound; ) {
    seen = inner.inbound;
    await seen;
  }
}

export async function openSession(d: TestDevice, mesh: string, relay: RelayHarness, extra: Partial<SessionOptions> = {}): Promise<MeshSession> {
  const s = await MeshSession.open(sessionOpts(d, mesh, relay, extra));
  s.start();
  await connected(s);
  return s;
}

/**
 * Resolves when the session's first connection is up, or rejects with the reason it never will
 * be. It has no clock of its own. A fixed 3 s budget here raced the connect, which ran past it on
 * a loaded Windows runner, and the test failed with "not connected to the relay" although nothing
 * was wrong. The test's own timeout still bounds a connect that never completes.
 */
export function connected(s: MeshSession): Promise<void> {
  if (s.link?.isOpen === true) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const done = (): void => {
      s.off("connection", onState);
      s.off("fatal", onFatal);
    };
    const onState = (state: string): void => {
      if (state !== "open") return;
      done();
      resolve();
    };
    const onFatal = (reason: string): void => {
      done();
      reject(new Error(`the session will not connect: ${reason}`));
    };
    s.on("connection", onState);
    s.on("fatal", onFatal);
  });
}

/**
 * The first item in `s`'s spool that `match` accepts, already there or still to come. No clock of
 * its own (see `connected`): the listener is in place before the spool is read, so an item
 * written in between is not missed.
 */
export function spooled(s: MeshSession, match: (i: SpoolItem) => boolean): Promise<SpoolItem> {
  return new Promise((resolve, reject) => {
    const onItem = (i: SpoolItem): void => {
      if (!match(i)) return;
      s.off("item", onItem);
      resolve(i);
    };
    s.on("item", onItem);
    s.spool.unread().then((items) => {
      const found = items.find(match);
      if (found === undefined) return;
      s.off("item", onItem);
      resolve(found);
    }, (e: unknown) => {
      s.off("item", onItem);
      reject(e as Error);
    });
  });
}

/**
 * Resolves once `s` holds at least `n` items, or its spool has at least `n` unread items that
 * `match` accepts (`spool`), already or still to come. No clock of its own (see `connected`): the
 * listener is in place before anything is read, and each new held item or spool item reads again,
 * so only the test's own timeout bounds it, however slow the disk (#147).
 */
export function reaches(s: MeshSession, n: number, spool?: (i: SpoolItem) => boolean): Promise<void> {
  return new Promise((resolve, reject) => {
    const event = spool === undefined ? "held" : "item";
    const count = async (): Promise<number> => (spool === undefined ? (await s.held.list()).length : (await s.spool.unread()).filter(spool).length);
    const look = (): void =>
      void count().then(
        (have) => {
          if (have < n) return;
          s.off(event, look);
          resolve();
        },
        (e: unknown) => {
          s.off(event, look);
          reject(e as Error);
        },
      );
    s.on(event, look);
    look();
  });
}

/**
 * The text a framed spool item carries, between its `-text` and `-end` lines, or undefined for an
 * item without one. Tests read this instead of searching `rendered`, whose random boundary and
 * device id can contain any short word.
 */
export function framedText(rendered: string): string | undefined {
  return /^<<<wim-text (\S+)>>>\n([\s\S]*)\n<<<wim-end \1>>>$/m.exec(rendered)?.[2];
}

/** A mesh with an admin device and members, built with the real create, invite and join flows. */
export async function makeMesh(relay: RelayHarness, names: string[], opts: { trust?: boolean } = {}): Promise<{ mesh: string; devices: TestDevice[]; recoveryCode: string | undefined }> {
  const [first, ...rest] = names;
  const admin = await newDevice(first!);
  const made = await createMesh({ home: admin.home, device: admin.device, relay: RELAY, dialer: relay.dialer, now: () => relay.now() });
  const devices = [admin];
  const adminSession = await openSession(admin, made.mesh, relay, { name: "inviter", kind: "cli" });
  try {
    for (const name of rest) {
      const d = await newDevice(name);
      const inv = await issueInvite(adminSession, { ttlMs: 3_600_000, auto: true, now: () => relay.now() });
      const decided = new Promise<void>((resolve, reject) => {
        adminSession.once("join", (body) => {
          decideJoin(adminSession, body, async () => true, () => relay.now()).then((dec) => (dec.outcome === "admitted" ? resolve() : reject(new Error(dec.reason))), reject);
        });
      });
      await Promise.all([joinMesh({ home: d.home, device: d.device, code: inv.code, dialer: relay.dialer, now: () => relay.now(), showSas: () => undefined }), decided]);
      devices.push(d);
    }
  } finally {
    await adminSession.stop({ ended: true });
  }
  if (opts.trust !== false) {
    // Every device trusts every other, so messages are delivered rather than held.
    for (const d of devices) {
      const files = new MeshFiles(d.home.meshDir(made.mesh), FS);
      await files.updateConfig((c) => {
        const policy = { ...c.policy };
        for (const o of devices) if (o.device.id !== d.device.id) policy[o.device.id] = "deliver";
        return { ...c, policy };
      });
    }
  }
  return { mesh: made.mesh, devices, recoveryCode: made.recoveryCode };
}

export type { Answer, Term } from "../src/selftest.ts";

/** A scripted terminal for a device at `home`, on the test relay (`wim test`'s own, with test defaults). */
export function term(home: string, relay: RelayHarness, extra: Partial<CliIO> = {}, env: Record<string, string | undefined> = {}): Term {
  return scriptedTerm({
    home,
    env: { WIM_HOME: home, ...env },
    hostname: "My Host.local",
    platform: process.platform,
    uid: process.getuid?.(),
    pid: process.pid,
    now: Date.now,
    dialer: relay.dialer,
    fetch: (async () => {
      throw new Error("no network in tests");
    }) as typeof fetch,
    extra,
  });
}

export const run = (t: Term, ...argv: string[]): Promise<number> => main(argv, t.env, t.io);

/** The comparison code a `wim join` in `t` printed (SPEC section 5). */
export function sasOf(t: Term): string {
  return /Its comparison code is (\S+)\./.exec(said(t))![1]!;
}

/** The invite code a `wim invite` in `t` printed. */
export function inviteCodeOf(t: Term): string {
  return /wim1_\S+/.exec(said(t))![0];
}
export { said };


/**
 * A signer's `hello` answer made by hand with a device's real keys, as a test stand-in needs it:
 * the run key's certificate (with `cert` overriding its fields), the signed HelloInfo, and the
 * channel the stand-in then speaks on.
 */
export function handHello(
  keys: DeviceKeys,
  ask: { nonce: string; epub: string },
  o: { locked?: boolean; pid?: number; now?: number; cert?: Partial<CertBody> } = {},
): { hello: Record<string, unknown>; channel: Channel } {
  const device = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), keys.signSec]), format: "der", type: "pkcs8" });
  const run = runKey();
  const now = o.now ?? Date.now();
  const locked = o.locked ?? false;
  const pid = o.pid ?? 1;
  const body: CertBody = { pub: b64u.encode(run.pub), locked, issued: now, expires: now + 60_000, pid, ...o.cert };
  const cert = { ...body, sig: b64u.encode(edSign(null, certBytes(body), device)) };
  const info = { id: deviceIdFromSignPub(keys.signPub), name: "stand-in", signPub: b64u.encode(keys.signPub), boxPub: b64u.encode(keys.boxPub), locked, pid };
  const mine = ephemeral();
  const theirs = b64u.decode(ask.epub);
  const transcript = helloTranscript(b64u.decode(ask.nonce), theirs, mine.pub, info);
  const hello = { ...info, epub: b64u.encode(mine.pub), cert, proof: b64u.encode(edSign(null, transcript, run.privateKey)) };
  return { hello, channel: channelFor("signer", mine.privateKey, theirs, transcript) };
}

/**
 * Breaker limits with an hour-long cool-down (so the client releases nothing during a test), for
 * tests that trip the breaker on purpose.
 */
export function breakerOf(tier: BreakerTier): BreakerLimits {
  return { ...tier, cooldownMinutes: 60 };
}

/** A notice's line without its frame, once the frame is checked: one fresh boundary opens and closes it. */
export function unframed(rendered: string): string {
  const m = /^<<<wim-notice ([A-Za-z0-9_-]{16})>>>\n([^]*)\n<<<wim-end \1>>>$/.exec(rendered);
  if (m === null) throw new Error(`not a framed notice: ${rendered}`);
  return m[2]!;
}
