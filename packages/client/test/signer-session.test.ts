// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// End to end through the signer: a device whose key file is encrypted runs sessions whose every
// secret-key operation is a call to `wim signer`, against the in-process relay. Lock, unlock,
// fallback to a plaintext key file, require_signer, and the way back (decrypt).

import { b64u, createPrekey, encodeKeys, generateDeviceKeys, randomBytes, sealMessage, type PrekeyBox, type SendFrame } from "@worldinmotion/protocol";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentServer, Signer, type LogEntry } from "../src/agent.ts";
import { agentDir, agentEndpoint, endpointFiles, startLockPath, writeAgentSettings } from "../src/agentpath.ts";
import { decryptDevice, encryptDevice } from "../src/agentcli.ts";
import { promoteDevice } from "../src/admin.ts";
import type { MeshSession } from "../src/client.ts";
import { fsOps, whileBusy, withLock } from "../src/fsx.ts";
import { Home, type Device } from "../src/home.ts";
import { localDeviceKeyring, NeedsSigner } from "../src/keyring.ts";
import { MeshFiles } from "../src/mesh.ts";
import { SignerError } from "../src/signer.ts";
import { openKeyFile, sealKeyFile } from "../src/vault.ts";
import { framedText, FS, keysOf, makeMesh, newDevice, openSession, prekeysOf, RelayHarness, run, said, term, until as untilEvent, type TestDevice } from "./helpers.ts";

// Every wait here is for an event (a delivery, a reconnect) polled every 5 ms, never a fixed sleep.
// These tests run real meshes, signers and key files, so a loaded machine (seen on the iMac) can
// take seconds for one: they get a budget that only a real hang exhausts.
vi.setConfig({ testTimeout: 60_000 });
const until = (check: () => boolean | Promise<boolean>, ms?: number, what?: string): Promise<void> => untilEvent(check, ms ?? 30_000, what);

const KDF = { N: 1024, r: 8, p: 1 };
const PASS = "pass phrase";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c();
});

async function session(...args: Parameters<typeof openSession>): Promise<MeshSession> {
  const s = await openSession(...args);
  cleanup.push(() => s.stop());
  return s;
}

/** Runs a signer in this process for a test device whose key file is encrypted. */
async function serve(d: TestDevice, log: LogEntry[] = []): Promise<{ signer: Signer; server: AgentServer }> {
  const file = await d.home.readKeyFile();
  if (file === undefined || !("sealed" in file)) throw new Error("not encrypted");
  const signer = new Signer({ file: file.sealed, unlocked: await openKeyFile(file.sealed, PASS), now: Date.now, pid: process.pid, log: (e) => log.push(e) });
  const at = (await agentEndpoint(d.home.root, d.home.env, true))!;
  const server = new AgentServer({ signer, endpoint: at, files: endpointFiles(process.platform) });
  await server.listen();
  cleanup.push(() => server.close());
  return { signer, server };
}

/** Encrypts a test device's key file and runs a signer for it in this process. */
async function underSigner(d: TestDevice): Promise<{ device: Device; signer: Signer; log: LogEntry[]; server: AgentServer }> {
  await encryptDevice(d.home, PASS, KDF);
  const log: LogEntry[] = [];
  const { signer, server } = await serve(d, log);
  const device = (await d.home.loadDevice())!;
  return { device, signer, log, server };
}

const sentFrames = (relay: RelayHarness): SendFrame[] => relay.sentByClients.map((t) => JSON.parse(t) as { t: string }).filter((f): f is SendFrame => f.t === "send");

describe("sessions through the signer", () => {
  it("send and receive with forward secrecy, and no secret of the device on disk", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const one = devices[0]!;
    const files = new MeshFiles(one.home.meshDir(mesh), FS);
    const { device, log } = await underSigner(one);
    expect(device.keyring.kind).toBe("signer");
    expect(device.id).toBe(one.device.id);
    // A prekey a process with the plaintext keys left in the clear, written after the encryption.
    const clear = createPrekey({ mesh, deviceId: one.device.id, signSec: keysOf(one.device).signSec, at: Date.now() - 1000 });
    const before = JSON.parse(await fs.readFile(files.prekeysPath, "utf8")) as { v: 1; keys: unknown[] };
    await fs.writeFile(files.prekeysPath, JSON.stringify({ v: 1, keys: [...before.keys, { prekey: clear.prekey, secret: b64u.encode(clear.secret) }] }));

    const b = await session(devices[1]!, mesh, relay, { name: "b" });
    const a = await session(one, mesh, relay, { name: "a", device });
    // The signer sealed the clear one when the session ran the prekey schedule.
    const kept = await fs.readFile(files.prekeysPath, "utf8");
    expect(kept).not.toContain('"secret"');
    expect(kept).toContain(clear.prekey.id);

    const out = await a.send("b@two", "through the signer");
    expect(out.unprotected).toBeUndefined();
    await until(async () => (await b.spool.unread()).length === 1);
    await b.send("a@one", "and back");
    await until(async () => (await a.spool.unread()).length === 1);
    expect((await a.spool.unread())[0]!.rendered).toContain("and back");
    const back = sentFrames(relay).at(-1)!;
    expect((back.boxes[one.device.id] as PrekeyBox).s).toBe(2);

    const text = await fs.readFile(one.home.devicePath, "utf8");
    expect(text).not.toMatch(/signSec|boxSec/);
    expect(log.map((e) => e.op)).toEqual(expect.arrayContaining(["hello", "sign", "seal", "open2", "adopt"]));
    expect(log.every((e) => e.ok || e.code !== undefined)).toBe(true);
  });

  it("the board is read with the signer locked, stopped or never started, and what needs a key still says why it cannot", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one"]);
    const one = devices[0]!;
    const s = await openSession(one, mesh, relay, { name: "web", kind: "claude-code" });
    await fs.writeFile(join(s.files.dir, "work.json"), JSON.stringify({ v: 1, state: "idle", since: Date.now(), seen: Date.now(), beats: true }));
    await s.stop();
    const { signer, server } = await underSigner(one);
    // As a session's files hold it when the relay never gave it an address: the device's name makes it one.
    const state = JSON.parse(await fs.readFile(s.files.statePath, "utf8")) as Record<string, unknown>;
    delete state["address"];
    await fs.writeFile(s.files.statePath, JSON.stringify(state));
    for (const [when, why] of [["locked", /the signer is locked/], ["stopped", /no signer is running/]] as const) {
      if (when === "locked") signer.lock();
      else await server.close();
      const table = term(one.root, relay);
      expect(await run(table, "board"), when).toBe(0);
      expect(said(table)).toMatch(/web@one +Offline/);
      const json = term(one.root, relay);
      expect(await run(json, "board", "--json", "--mesh", mesh)).toBe(0);
      expect(JSON.parse(json.out[0]!)).toMatchObject({ sessions: [{ address: "web@one", work: { state: "offline" } }] });
      for (const argv of [["peers"], ["send", "web@one", "hello"]]) {
        const t = term(one.root, relay);
        expect(await run(t, ...argv)).toBe(1);
        expect(said(t)).toMatch(why);
      }
    }
    // Which device and mesh it is still has to be known.
    const other = term(one.root, relay);
    expect(await run(other, "board", "--mesh", "nowhere")).toBe(1);
    expect(said(other)).toContain("this device is not in mesh nowhere");
    const none = term((await newDevice("new")).root, relay);
    expect(await run(none, "board")).toBe(1);
    expect(said(none)).toContain("this device is in no mesh");
    await fs.rm(one.home.devicePath);
    const bare = term(one.root, relay);
    expect(await run(bare, "board")).toBe(1);
    expect(said(bare)).toContain("this device is not set up");
  });

  it("locked: sends are refused, and every message that arrives meanwhile is delivered once it is unlocked", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const { device, signer, server } = await underSigner(devices[0]!);
    const b = await session(devices[1]!, mesh, relay, { name: "b" });
    const logs: string[] = [];
    const a = await session(devices[0]!, mesh, relay, { name: "a", device, log: (l) => logs.push(l) });
    await a.send("b@two", "warm up");
    signer.lock();
    await expect(a.send("b@two", "while locked")).rejects.toThrow(/locked/);
    // Its card cannot be sealed either: said in the log, and sent again once it can be.
    const inner = a as unknown as { sendCard(link: Awaited<ReturnType<typeof a.ready>>, force: boolean): Promise<void> };
    await inner.sendCard(await a.ready(3000), true);
    expect(logs.some((l) => /peer card not sent: .*locked/.test(l))).toBe(true);
    // A card that arrives meanwhile is not read either.
    const card = sealMessage({ roster: b.roster, sender: { deviceId: devices[1]!.device.id, keys: keysOf(devices[1]!.device) }, session: "b", sid: b.sid, to: ["*"], seq: 0, at: Date.now(), kind: "card", card: {}, recipients: b.roster.devices.map((d) => d.id), ...prekeysOf(a) });
    relay.inject(mesh, JSON.stringify({ t: "card", msg: card }));
    await until(() => logs.some((l) => /peer card not read: .*locked/.test(l)), undefined, "the unread card");
    // Two messages arrive while it is locked: neither opens, neither is acknowledged.
    await b.send("a@one", "first while locked");
    await b.send("a@one", "second while locked");
    await until(() => logs.some((l) => /inbound: .*locked/.test(l)), undefined, "the refused open");
    expect(await a.spool.unread()).toHaveLength(0);
    // Unlocking is a new signer at the same endpoint. Nothing here drops a's relay connection.
    await server.close();
    await serve(devices[0]!);
    await b.send("a@one", "after the unlock");
    const texts = async () => (await a.spool.unread()).map((i) => i.rendered);
    await until(async () => (await texts()).length === 3, undefined, "all three messages");
    const got = (await texts()).join("\n");
    for (const t of ["first while locked", "second while locked", "after the unlock"]) expect(got).toContain(t);
  });

  it("a card the locked signer could not seal is not recorded as sent, and goes on the next pass", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one"]);
    const { device, signer, server } = await underSigner(devices[0]!);
    const a = await session(devices[0]!, mesh, relay, { name: "a", device, tickMs: 3_600_000 });
    type CardState = { cardAt: number; cardPk: string | undefined; sendCard(link: Awaited<ReturnType<typeof a.ready>>, force: boolean): Promise<void> };
    const inner = a as unknown as CardState;
    const cards = (): number => relay.sentByClients.filter((t) => t.startsWith('{"t":"card.set"') && t.includes('"session":"a"')).length;
    await until(() => cards() === 1, undefined, "the first card");
    const sentAt = inner.cardAt;
    const pk = inner.cardPk;
    // As if the prekey had just rotated: the card must go out.
    inner.cardPk = "an older prekey";
    signer.lock();
    await inner.sendCard(await a.ready(3000), false);
    expect(cards()).toBe(1);
    expect(inner.cardAt).toBe(sentAt);
    expect(inner.cardPk).toBe("an older prekey");
    await server.close();
    await serve(devices[0]!);
    await inner.sendCard(await a.ready(3000), false);
    expect(cards()).toBe(2);
    expect(inner.cardPk).toBe(pk);
    expect(inner.cardAt).toBeGreaterThanOrEqual(sentAt);
  });

  it("any failure holds acks on its connection; one about the signer also drops it", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one"]);
    const logs: string[] = [];
    const a = await openSession(devices[0]!, mesh, relay, { name: "a", log: (l) => logs.push(l) });
    const inner = a as unknown as { inboundFailed(error: unknown): void; ack(cursor: number, via: unknown): void; state: { cursor: number }; heldLink: unknown };
    const acks = (): number => relay.sentByClients.filter((t) => t.startsWith('{"t":"ack"')).length;
    const before = { acks: acks(), cursor: inner.state.cursor };
    const newLink = async (old: unknown): Promise<void> => until(() => a.link !== undefined && a.link.isOpen && a.link !== old, undefined, "a new connection");
    // Not about the signer (a full disk): nothing more is acked on this connection, which stays.
    const first = a.link!;
    inner.inboundFailed(new Error("disk full"));
    inner.ack(before.cursor + 5, first);
    expect(acks()).toBe(before.acks);
    expect(a.link).toBe(first);
    expect(first.isOpen).toBe(true);
    // What answers is not the signer: held, and dropped, so the next connection authenticates afresh.
    inner.inboundFailed(new SignerError("mismatch", "what answers is not the signer"));
    await newLink(first);
    inner.ack(before.cursor + 5, first);
    expect(acks()).toBe(before.acks);
    // The signer could not answer: the same.
    const second = a.link!;
    inner.inboundFailed(new SignerError("timeout", "the signer did not answer"));
    inner.ack(before.cursor + 5, second);
    expect(acks()).toBe(before.acks);
    expect(inner.state.cursor).toBe(before.cursor);
    // The next connection acknowledges again, but only what came on it.
    await newLink(second);
    inner.ack(before.cursor + 5, second);
    expect(acks()).toBe(before.acks);
    inner.ack(before.cursor + 5, a.link);
    expect(acks()).toBe(before.acks + 1);
    // A connection that closed and is not yet cleared: the ack goes nowhere and counts for nothing.
    const closing = a.link!;
    Object.defineProperty(closing, "isOpen", { get: () => false });
    inner.ack(before.cursor + 9, closing);
    expect(acks()).toBe(before.acks + 1);
    expect(inner.state.cursor).toBe(before.cursor + 5);
    await a.stop();
    inner.inboundFailed(new SignerError("locked", "the signer is locked"));
    expect(logs.filter((l) => l.startsWith("wim: inbound: "))).toEqual(["wim: inbound: disk full", "wim: inbound: what answers is not the signer", "wim: inbound: the signer did not answer", "wim: inbound: the signer is locked"]);
  });

  it("a held frame comes again after a backoff; one that fails for its own reason is let go on its third attempt, a local fault never (N5, round 3)", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one"]);
    const logs: string[] = [];
    const a = await openSession(devices[0]!, mesh, relay, { name: "a", log: (l) => logs.push(l) });
    const inner = a as unknown as { inboundFailed(error: unknown, id?: string): void; ack(cursor: number, via: unknown): void; failedAgain(id: string): number; state: { cursor: number }; retryDelay: number };
    const acks = (): number => relay.sentByClients.filter((t) => t.startsWith('{"t":"ack"')).length;
    const turns = async (done: () => boolean): Promise<void> => {
      for (let n = 0; n < 2000 && !done(); n++) await new Promise((r) => setImmediate(r));
      expect(done()).toBe(true);
    };
    const bad = Object.assign(new Error("the frame's file name is not usable here"), { code: "EINVAL" });
    const full = Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
    const before = acks();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      // Attempt 1: held, and the connection is dropped after 1 s (no earlier), so the frame comes again.
      const first = a.link!;
      inner.inboundFailed(bad, "01FRAME");
      inner.ack(inner.state.cursor + 1, first);
      expect(acks()).toBe(before);
      vi.advanceTimersByTime(999);
      expect(first.isOpen).toBe(true);
      vi.advanceTimersByTime(1);
      await turns(() => !first.isOpen && a.link === undefined);
      // Attempt 2: held again, the next drop due after 2 s; attempt 3: let go.
      inner.inboundFailed(bad, "01FRAME");
      expect(inner.retryDelay).toBe(4000);
      inner.inboundFailed(bad, "01FRAME");
      expect(logs.at(-1)).toMatch(/giving up on message 01FRAME after 3 attempts/);
      // A full disk is the machine's fault: held and tried again later and later, never given up on.
      for (let n = 0; n < 4; n++) {
        vi.advanceTimersByTime(inner.retryDelay);
        inner.inboundFailed(full, "02DISK");
      }
      expect(inner.retryDelay).toBe(64_000);
      expect(logs.some((l) => l.includes("giving up on message 02DISK"))).toBe(false);
      // A drop due while there is no connection has nothing to drop.
      vi.advanceTimersByTime(inner.retryDelay);
      expect(a.link).toBeUndefined();
      // A signer's refusal of this very frame counts like any other failure of its own.
      for (let n = 0; n < 3; n++) inner.inboundFailed(new SignerError("refused", "not this one"), "03REFUSED");
      expect(logs.some((l) => l.includes("giving up on message 03REFUSED after 3 attempts"))).toBe(true);
      // Let the reconnect that was waiting run, then go back to real time.
      vi.runOnlyPendingTimers();
    } finally {
      vi.useRealTimers();
    }
    await until(() => a.link !== undefined && a.link.isOpen, undefined, "a new connection");
    // The new connection acks again, and an ack resets the backoff.
    inner.ack(inner.state.cursor + 1, a.link);
    expect(acks()).toBe(before + 1);
    expect(inner.retryDelay).toBe(1000);
    // A drop still pending when the session stops is cancelled with it.
    inner.inboundFailed(full, "05STOP");
    await a.stop();
    // Only the last 64 frames are remembered.
    expect(inner.failedAgain("06OTHER")).toBe(1);
    for (let n = 0; n < 64; n++) inner.failedAgain(`f${n}`);
    expect(inner.failedAgain("06OTHER")).toBe(1);
  });

  it("a frame that came on an earlier connection is not acked on the next one; the relay delivers it again", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const b = await session(devices[1]!, mesh, relay, { name: "b" });
    const a = await session(devices[0]!, mesh, relay, { name: "a" });
    const inner = a as unknown as { inbound: Promise<void> };
    // The inbound queue waits at a gate: frames pile up behind it, as behind a slow signer.
    let release!: () => void;
    inner.inbound = new Promise<void>((r) => (release = r));
    const delivered: string[] = [];
    relay.toClient = (text, conn) => {
      if (text.startsWith('{"t":"deliver"')) delivered.push(conn);
      return text;
    };
    await b.send("a@one", "once");
    await until(() => delivered.length === 1, undefined, "the first delivery");
    const first = a.link;
    relay.dropAll();
    // The relay delivers it again on the new connection, since it was never acked.
    await until(() => delivered.length === 2 && a.link !== undefined && a.link !== first, undefined, "the delivery on the new connection");
    expect(delivered[1]).not.toBe(delivered[0]);
    const acks = (): string[] => relay.sentByClients.filter((t) => t.startsWith('{"t":"ack"'));
    const before = acks().length;
    release();
    for (let seen: Promise<void> | undefined; seen !== inner.inbound; ) {
      seen = inner.inbound;
      await seen;
      await new Promise((r) => setImmediate(r));
    }
    // Two copies were handled: the old connection's acks nothing, the new one's (a repeat, dropped) acks once.
    expect(acks().length - before).toBe(1);
    expect((await a.spool.unread()).filter((i) => framedText(i.rendered) === "once")).toHaveLength(1);
  });

  it("a parked retry the locked signer refuses is neither lost nor left unhandled", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const one = devices[0]!;
    const { device, server, signer } = await underSigner(one);
    const b = await session(devices[1]!, mesh, relay, { name: "b" });
    const logs: string[] = [];
    const a = await session(one, mesh, relay, { name: "a", device, log: (l) => logs.push(l) });
    // A frame parked earlier (behind a roster this session had not seen then).
    const frame = sealMessage({ roster: b.roster, sender: { deviceId: devices[1]!.device.id, keys: keysOf(devices[1]!.device) }, session: "b", sid: b.sid, to: ["a@one"], seq: 900, at: Date.now(), text: "parked", recipients: [one.device.id], ...prekeysOf(a) });
    const parked = join(a.files.behindDir, `${frame.id}.json`);
    await fs.mkdir(a.files.behindDir, { recursive: true });
    await fs.writeFile(parked, JSON.stringify(frame));
    signer.lock();
    const inner = a as unknown as { retryParkedLater(): void; retryParked(): Promise<void>; inbound: Promise<void> };
    inner.retryParkedLater();
    await inner.inbound;
    // Refused for want of the signer: logged as the parked message's own, and the file kept.
    expect(logs.some((l) => new RegExp(`parked message ${frame.id}\\.json kept for the next retry: .*locked`).test(l))).toBe(true);
    expect(await fs.readFile(parked, "utf8")).toContain(frame.id);
    // A retry started inside another frame's check does not hand that frame the parked one's failure.
    await expect(inner.retryParked()).resolves.toBeUndefined();
    // A listing that fails is logged, not left unhandled.
    await whileBusy(() => fs.rename(a.files.behindDir, `${a.files.behindDir}.aside`), process.platform);
    await fs.writeFile(a.files.behindDir, "not a directory");
    inner.retryParkedLater();
    await inner.inbound;
    expect(logs.some((l) => l.startsWith("wim: parked messages kept for the next retry: ENOTDIR"))).toBe(true);
    await fs.rm(a.files.behindDir);
    await whileBusy(() => fs.rename(`${a.files.behindDir}.aside`, a.files.behindDir), process.platform);
    // Unlocked (a new signer): the next connection's ready retries it.
    await server.close();
    await serve(one);
    relay.dropAll();
    await until(async () => (await a.spool.unread()).some((i) => i.rendered.includes("parked")), undefined, "the parked message");
    await until(async () => !(await fs.stat(parked).then(() => true, () => false)), undefined, "the parked file to go");
  });

  it("a session running when the key file is encrypted acks nothing it cannot open, and a restart through the signer delivers it", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const one = devices[0]!;
    const b = await session(devices[1]!, mesh, relay, { name: "b" });
    const logs: string[] = [];
    // A session on the plaintext key file, taken back after its restart by the same key.
    const before = await openSession(one, mesh, relay, { name: "a", sessionKey: "agent-a", log: (l) => logs.push(l) });
    await b.send("a@one", "before");
    await until(async () => (await before.spool.unread()).length === 1);
    // Every frame handed over is on the session's inbound queue; wait for the queue to drain (the
    // ack of "before" follows its spooling, and on a slow machine comes later than it).
    const inner = before as unknown as { inbound: Promise<void> };
    const drained = async (): Promise<void> => {
      for (let seen: Promise<void> | undefined; seen !== inner.inbound; ) {
        seen = inner.inbound;
        await seen;
        await new Promise((r) => setImmediate(r));
      }
    };
    await drained();
    await encryptDevice(one.home, PASS, KDF);
    // It reads the prekey file again (a sibling's rotation, its own schedule): now sealed.
    await (before as unknown as { prekeys: { reload(): Promise<void> } }).prekeys.reload();
    const acks = (): number => relay.sentByClients.filter((t) => t.startsWith('{"t":"ack"')).length;
    const acked = acks();
    let delivered = 0;
    relay.toClient = (text) => {
      if (text.startsWith('{"t":"deliver"')) delivered++;
      return text;
    };
    await b.send("a@one", "sealed after the encrypt");
    await b.send("a@one", "and another");
    await until(() => delivered === 2, undefined, "both delivered to the session");
    await drained();
    // And again on the next connection, where the peers' cards come again too, sealed the same way.
    const cards = before as unknown as { allCardsRead(link: unknown): Promise<void> };
    const first = before.link;
    first!.close();
    await until(() => delivered === 4, 10_000, "both delivered again");
    await until(() => before.link !== undefined && before.link !== first, 10_000, "the next connection");
    await cards.allCardsRead(before.link);
    // A message parked behind a roster is tried again at each connection: this one, by hand.
    const sealed = relay.sentByClients.findLast((t) => t.startsWith('{"t":"send"'))!;
    await fs.mkdir(before.files.behindDir, { recursive: true });
    await fs.writeFile(join(before.files.behindDir, "01PARKED.json"), JSON.stringify((JSON.parse(sealed) as { msg?: unknown }).msg ?? JSON.parse(sealed)));
    await (before as unknown as { retryParked(): Promise<void> }).retryParked();
    expect(await fs.readdir(before.files.behindDir)).toEqual(["01PARKED.json"]);
    await fs.rm(join(before.files.behindDir, "01PARKED.json"));
    await drained();
    relay.toClient = undefined;
    // Refused each time, said once whatever could not be opened, and neither is acknowledged or dropped.
    expect(logs.filter((l) => l.includes("while this session was running"))).toEqual([expect.stringMatching(/^wim: this device's keys were encrypted /)]);
    expect(acks()).toBe(acked);
    // The person is told too, once: a notice for them in the spool, beside the one message.
    await until(async () => (await before.spool.unread()).length === 2, undefined, "the restart notice");
    const notice = (await before.spool.unread())[1]!;
    expect(notice).toMatchObject({ kind: "notice", forPerson: true, from: "a@one" });
    expect(notice.rendered).toContain("restart it so it uses the signer");
    await before.stop();
    await serve(one);
    const device = (await one.home.loadDevice())!;
    const after = await session(one, mesh, relay, { name: "a", sessionKey: "agent-a", device });
    expect(after.sid).toBe(before.sid);
    await until(async () => (await after.spool.unread()).length === 4, undefined, "both messages, delivered again");
    const texts = (await after.spool.unread()).map((i) => i.rendered).join("\n");
    expect(texts).toContain("sealed after the encrypt");
    expect(texts).toContain("and another");
  });

  it("a session that read its prekeys before a decrypt and a new encrypt reads them again, and opens what arrives", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const one = devices[0]!;
    const { device, server } = await underSigner(one);
    const b = await session(devices[1]!, mesh, relay, { name: "b" });
    const a = await session(one, mesh, relay, { name: "a", device });
    await b.send("a@one", "before");
    await until(async () => (await a.spool.unread()).length === 1);
    // The key file goes back to plaintext and is encrypted again: a new data key seals the prekeys.
    await server.close();
    await decryptDevice(one.home, PASS);
    await encryptDevice(one.home, PASS, KDF);
    await serve(one);
    // The session still holds the entries sealed under the old data key: the first open fails,
    // the second, after reading the file again, opens.
    await b.send("a@one", "after the new encrypt");
    await until(async () => (await a.spool.unread()).length === 2, undefined, "the message after the new encrypt");
  });

  it("signs roster changes for an admin device", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const { device } = await underSigner(devices[0]!);
    const a = await session(devices[0]!, mesh, relay, { name: "a", device });
    const next = await promoteDevice(a, "two", Date.now);
    expect(next.by).toBe(device.id);
    expect(next.devices.find((d) => d.name === "two")!.role).toBe("admin");
  });

  it("decrypt brings the plaintext key file back with the same identity and opens the sealed prekeys", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const one = devices[0]!;
    const { server } = await underSigner(one);
    await expect(decryptDevice(one.home, PASS)).rejects.toThrow(/wim signer stop/);
    await server.close();
    const files = new MeshFiles(one.home.meshDir(mesh), FS);
    // A sealed entry that no longer opens, and one that is not a prekey, are dropped on the way.
    const raw = JSON.parse(await fs.readFile(files.prekeysPath, "utf8")) as { v: 1; keys: Array<{ prekey: unknown; sealed: string }> };
    const sealedCount = raw.keys.length;
    await fs.writeFile(files.prekeysPath, JSON.stringify({ v: 1, keys: [...raw.keys, { ...raw.keys[0]!, sealed: "AAAA" }, { nonsense: true }] }));
    await expect(decryptDevice(one.home, "wrong")).rejects.toThrow(/does not open/);
    await decryptDevice(one.home, PASS);
    const back = await one.home.loadDevice();
    expect(back).toMatchObject({ id: one.device.id, name: "one" });
    expect(back!.keyring.kind).toBe("local");
    const kept = JSON.parse(await fs.readFile(files.prekeysPath, "utf8")) as { keys: Array<Record<string, unknown>> };
    expect(kept.keys).toHaveLength(sealedCount);
    expect(kept.keys.every((k) => typeof k["secret"] === "string")).toBe(true);
    const a = await session(one, mesh, relay, { name: "a", device: back! });
    const b = await session(devices[1]!, mesh, relay, { name: "b" });
    await b.send("a@one", "plaintext again");
    await until(async () => (await a.spool.unread()).length === 1);
  });
});

describe("loading the device: fallback and require_signer", () => {
  it("a plaintext key file is used as before, unless the signer is required", async () => {
    const d = await newDevice("plain");
    expect((await d.home.loadDevice())!.keyring.kind).toBe("local");
    await expect(new Home(d.home.root, { ...d.home.env, requireSigner: true }).loadDevice()).rejects.toThrow(/requires the signer.*wim signer encrypt/);
    await writeAgentSettings(d.home.root, { require_signer: true }, FS);
    await expect(d.home.loadDevice()).rejects.toThrow(/requires the signer/);
  });

  it("an encrypted key file needs a running, unlocked signer holding this very device's keys", async () => {
    const d = await newDevice("sealed");
    await encryptDevice(d.home, PASS, KDF);
    await expect(d.home.createDevice("again")).rejects.toThrow(/already exists/);
    await expect(encryptDevice(d.home, PASS, KDF)).rejects.toThrow(/already encrypted/);
    // The endpoint is known (on Windows: the pipe token exists) and nothing listens there.
    await agentEndpoint(d.home.root, d.home.env, true);
    await expect(d.home.loadDevice()).rejects.toThrow(/no signer is running: run `wim signer start`/);
    await fs.rm(agentDir(d.home.root), { recursive: true });
    await expect(d.home.loadDevice()).rejects.toThrow(/no signer is running/);
    // A signer for another device answers at this device's endpoint.
    const other = generateDeviceKeys();
    const file = await sealKeyFile({ name: "other", keys: other, passphrase: PASS, kdf: KDF });
    const signer = new Signer({ file, unlocked: { keys: other, data: randomBytes(32) }, now: Date.now, pid: 1, log: () => undefined });
    const at = (await agentEndpoint(d.home.root, d.home.env, true))!;
    const server = new AgentServer({ signer, endpoint: at, files: endpointFiles(process.platform) });
    await server.listen();
    cleanup.push(() => server.close());
    await expect(d.home.loadDevice()).rejects.toThrow(/holds another device's keys/);
    await server.close();
    // This device's own signer, locked: refused as locked before anything is asked of it.
    const own = await d.home.readKeyFile();
    if (own === undefined || !("sealed" in own)) throw new Error("not encrypted");
    const mine = new Signer({ file: own.sealed, unlocked: await openKeyFile(own.sealed, PASS), now: Date.now, pid: 1, log: () => undefined });
    mine.lock();
    const locked = new AgentServer({ signer: mine, endpoint: at, files: endpointFiles(process.platform) });
    await locked.listen();
    cleanup.push(() => locked.close());
    await expect(d.home.loadDevice()).rejects.toThrow(/the signer is locked: run `wim signer unlock`/);
  });

  it("refuses a malformed encrypted key file and one with no device", async () => {
    const d = await newDevice("bad");
    const encrypted = await encryptDevice(d.home, PASS, KDF);
    await fs.writeFile(d.home.devicePath, JSON.stringify({ ...encrypted, sealed: "" }), { mode: 0o600 });
    await expect(d.home.loadDevice()).rejects.toThrow(/malformed/);
    await fs.rm(d.home.devicePath);
    await expect(encryptDevice(d.home, PASS, KDF)).rejects.toThrow(/wim init/);
    await expect(decryptDevice(d.home, PASS)).rejects.toThrow(/wim init/);
    const plain = await newDevice("plain2");
    await expect(decryptDevice(plain.home, PASS)).rejects.toThrow(/is not encrypted/);
  });

  it("encrypt and decrypt take each mesh's prekey file as it is: missing, unreadable, another version, mixed", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    // Device two never ran a session: no prekey file. Others are added by hand.
    const two = devices[1]!;
    const dir = (m: string): string => two.home.meshDir(m);
    for (const [m, text] of [
      ["AAAAAAAAAAAAAAAAAAAAAA", "not json"],
      ["BBBBBBBBBBBBBBBBBBBBBA", JSON.stringify({ v: 2, keys: [] })],
    ] as const) {
      await fs.mkdir(dir(m), { recursive: true });
      await fs.writeFile(join(dir(m), "mesh.json"), JSON.stringify({ v: 1 }));
      await fs.writeFile(join(dir(m), "prekeys.json"), text);
    }
    const own = createPrekey({ mesh, deviceId: two.device.id, signSec: keysOf(two.device).signSec, at: Date.now() });
    const prekeys = join(dir(mesh), "prekeys.json");
    expect(await two.home.meshIds()).toContain(mesh);
    await encryptDevice(two.home, PASS, KDF);
    // A sealed entry passes through decrypt's opposite, and a clear one through encrypt's.
    await fs.writeFile(prekeys, JSON.stringify({ v: 1, keys: [{ prekey: own.prekey, sealed: "kept as it is" }] }));
    await fs.writeFile(join(dir("AAAAAAAAAAAAAAAAAAAAAA"), "prekeys.json"), JSON.stringify({ v: 1, keys: [{ prekey: own.prekey, secret: b64u.encode(own.secret) }] }));
    // One that does not open may still be needed by a message on its way: nothing changes without a yes.
    const all = [two.home.devicePath, prekeys, join(dir("AAAAAAAAAAAAAAAAAAAAAA"), "prekeys.json")];
    const before = await Promise.all(all.map((p) => fs.readFile(p, "utf8")));
    await expect(decryptDevice(two.home, PASS)).rejects.toThrow(/1 prekey secret .*nothing was changed/s);
    const asked: number[] = [];
    await expect(decryptDevice(two.home, PASS, { drop: async (n) => (asked.push(n), false) })).rejects.toThrow(/nothing was changed/);
    expect(asked).toEqual([1]);
    expect(await Promise.all(all.map((p) => fs.readFile(p, "utf8")))).toEqual(before);
    await decryptDevice(two.home, PASS, { drop: async () => true });
    expect(await fs.readFile(join(dir("AAAAAAAAAAAAAAAAAAAAAA"), "prekeys.json"), "utf8")).toContain('"secret"');
    expect(await fs.readFile(prekeys, "utf8")).not.toContain("kept as it is");
    await fs.writeFile(prekeys, JSON.stringify({ v: 1, keys: [{ prekey: own.prekey, sealed: "already sealed" }] }));
    await encryptDevice(two.home, PASS, KDF);
    expect(await fs.readFile(prekeys, "utf8")).toContain("already sealed");
    expect(await fs.readFile(join(dir("BBBBBBBBBBBBBBBBBBBBBA"), "prekeys.json"), "utf8")).toContain('"v":2');
  });

  /** A device in two meshes, each with a prekey: its files, and what each holds now. */
  async function twoMeshes() {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one"]);
    const d = devices[0]!;
    const other = b64u.encode(randomBytes(16));
    await fs.mkdir(d.home.meshDir(other), { recursive: true });
    await fs.writeFile(join(d.home.meshDir(other), "mesh.json"), JSON.stringify({ v: 1 }));
    const paths = [d.home.devicePath];
    for (const m of [mesh, other].sort()) {
      const { prekey, secret } = createPrekey({ mesh: m, deviceId: d.device.id, signSec: keysOf(d.device).signSec, at: Date.now() });
      paths.push(join(d.home.meshDir(m), "prekeys.json"));
      await fs.writeFile(paths.at(-1)!, JSON.stringify({ v: 1, keys: [{ prekey, secret: b64u.encode(secret) }] }));
    }
    const now = (): Promise<string[]> => Promise.all(paths.map((p) => fs.readFile(p, "utf8")));
    return { d, paths, now };
  }

  it("encrypt and decrypt change nothing when one mesh's prekeys cannot be read", async () => {
    const { d, paths, now } = await twoMeshes();
    const real = fsOps.readFile;
    const fails = async (run: () => Promise<unknown>): Promise<void> => {
      const before = await now();
      fsOps.readFile = (p) => (p === paths[2] ? Promise.reject(Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" })) : real(p));
      try {
        await expect(run()).rejects.toThrow("EIO");
      } finally {
        fsOps.readFile = real;
      }
      expect(await now()).toEqual(before);
    };
    const clear = await now();
    await fails(() => encryptDevice(d.home, PASS, KDF));
    await encryptDevice(d.home, PASS, KDF);
    await fails(() => decryptDevice(d.home, PASS));
    await decryptDevice(d.home, PASS);
    expect((await now()).slice(1).map((t) => JSON.parse(t) as unknown)).toEqual(clear.slice(1).map((t) => JSON.parse(t) as unknown));
  });

  it("two at the same time never leave a prekey sealed with a key that is gone", async () => {
    const { d, now } = await twoMeshes();
    const clear = (await now()).slice(1).map((t) => JSON.parse(t) as unknown);
    const both = async (...runs: Promise<unknown>[]): Promise<string[]> => (await Promise.allSettled(runs)).map((r) => (r.status === "fulfilled" ? "done" : (r.reason as Error).message.replace(/^.* is /, "is ")));
    // The second waits, and then reads what the first left.
    expect((await both(encryptDevice(d.home, PASS, KDF), encryptDevice(d.home, "another phrase", KDF))).sort()).toEqual(["done", "is already encrypted"]);
    const pass = (await openKeyFile(((await d.home.readKeyFile()) as { sealed: Parameters<typeof openKeyFile>[0] }).sealed, PASS).then(() => true, () => false)) ? PASS : "another phrase";
    expect((await both(decryptDevice(d.home, pass), decryptDevice(d.home, pass))).sort()).toEqual(["done", "is not encrypted"]);
    expect((await now()).slice(1).map((t) => JSON.parse(t) as unknown)).toEqual(clear);
    await encryptDevice(d.home, PASS, KDF);
    // A decrypt and an encrypt, in either order: one of them may be refused, and every secret still opens.
    await both(decryptDevice(d.home, PASS), encryptDevice(d.home, PASS, KDF));
    if ("sealed" in (await d.home.readKeyFile())!) await decryptDevice(d.home, PASS);
    expect((await now()).slice(1).map((t) => JSON.parse(t) as unknown)).toEqual(clear);
  });

  it("says so when another command still holds the keys, and holds them for no question", async () => {
    const { d, paths } = await twoMeshes();
    await withLock(startLockPath(d.root), async () => {
      const real = Date.now;
      let ahead = 0;
      const clock = vi.spyOn(Date, "now").mockImplementation(() => real() + (ahead += 6000));
      await expect(encryptDevice(d.home, PASS, KDF)).rejects.toThrow("another `wim signer` command is using this device's keys");
      clock.mockRestore();
    });
    await encryptDevice(d.home, PASS, KDF);
    await fs.writeFile(paths[1]!, (await fs.readFile(paths[1]!, "utf8")).replace(/"sealed": "[^"]*"/, '"sealed": "damaged"'));
    const drop = async (): Promise<boolean> => {
      // A session can rotate its prekey and a signer can start while the person thinks.
      for (const lock of [startLockPath(d.root), `${paths[1]!}.lock`]) expect(await fs.stat(lock).catch(() => undefined)).toBeUndefined();
      return true;
    };
    await decryptDevice(d.home, PASS, { drop });
    expect((await d.home.readKeyFile())!).toHaveProperty("plain");
  });

  it("a signer that starts meanwhile does not go on with the key file it read before", async () => {
    const { d } = await twoMeshes();
    await encryptDevice(d.home, PASS, KDF);
    const old = await fs.readFile(d.home.devicePath, "utf8");
    const start = async (change: () => Promise<void>): Promise<string> => {
      const t = term(d.root, new RelayHarness());
      t.answers.push(PASS);
      let done!: Promise<number>;
      await withLock(startLockPath(d.root), async () => {
        const waits = vi.spyOn(fsOps, "sleep");
        done = run(t, "signer", "start", "--foreground", "--passphrase-stdin");
        await until(() => waits.mock.calls.length > 0, undefined, "the signer to wait for the lock");
        waits.mockRestore();
        await change();
      });
      const code = await Promise.race([done, new Promise((r) => setTimeout(() => r("running"), 1500))]);
      t.stop.abort();
      await done;
      expect(code).toBe(1);
      return said(t);
    };
    const keys = keysOf(d.device);
    expect(await start(async () => fs.writeFile(d.home.devicePath, JSON.stringify(await sealKeyFile({ name: "one", keys, passphrase: PASS, kdf: KDF }))))).toContain("the key file changed while the signer was starting");
    await fs.writeFile(d.home.devicePath, old);
    expect(await start(() => fs.writeFile(d.home.devicePath, `${encodeKeys(keys).slice(0, -1)},"name":"one"}`))).toContain("is not encrypted");
  }, 20_000);

  it("a second encrypt or decrypt finishes one that ended at any of its writes, and no secret is lost", async () => {
    const { d, now } = await twoMeshes();
    const secrets = (await now()).slice(1).map((t) => JSON.parse(t) as unknown);
    const real = fsOps.rename;
    /** Runs `step` with its `n`th write failing; whether it came that far. */
    const cut = async (n: number, step: () => Promise<unknown>): Promise<boolean> => {
      let writes = 0;
      // Locks write files of their own.
      fsOps.rename = async (from, to) => (to.endsWith(".json") && ++writes === n ? Promise.reject(new Error("power cut")) : real(from, to));
      try {
        await step();
        return false;
      } catch (error) {
        expect((error as Error).message).toBe("power cut");
        return true;
      } finally {
        fsOps.rename = real;
      }
    };
    let cuts = 0;
    for (let n = 1; n <= 5; n++) {
      if (await cut(n, () => encryptDevice(d.home, PASS, KDF))) {
        cuts++;
        await encryptDevice(d.home, PASS, KDF);
      }
      expect((await now()).join("")).not.toContain('"secret"');
      await expect(encryptDevice(d.home, PASS, KDF)).rejects.toThrow(/already encrypted/);
      if (await cut(n, () => decryptDevice(d.home, PASS))) {
        cuts++;
        await decryptDevice(d.home, PASS);
      }
      expect((await now()).slice(1).map((t) => JSON.parse(t) as unknown)).toEqual(secrets);
      await expect(decryptDevice(d.home, PASS)).rejects.toThrow(/is not encrypted/);
    }
    // Four writes each: the device file, the settings and two prekey files.
    expect(cuts).toBe(8);
  });

  it("the command finishes an encrypt that was cut short with the passphrase it had, and asks before it drops a secret", async () => {
    const { d, paths, now } = await twoMeshes();
    const clear = await fs.readFile(paths[2]!, "utf8");
    await encryptDevice(d.home, PASS, KDF);
    await fs.writeFile(paths[2]!, clear);
    const at = (...answers: string[]) => {
      const t = term(d.root, new RelayHarness());
      t.answers.push(...answers);
      return t;
    };
    const wrong = at("not that one");
    expect(await run(wrong, "signer", "encrypt", "--passphrase-stdin")).toBe(1);
    expect(said(wrong)).toMatch(/does not open/);
    const t = at(PASS);
    expect(await run(t, "signer", "encrypt", "--passphrase-stdin")).toBe(0);
    expect(said(t)).toContain("Finished");
    expect(await fs.readFile(paths[2]!, "utf8")).not.toContain('"secret"');
    const file = JSON.parse(await fs.readFile(paths[2]!, "utf8")) as { keys: { sealed: string }[] };
    await fs.writeFile(paths[2]!, JSON.stringify({ ...file, keys: [{ ...file.keys[0]!, sealed: "damaged" }] }));
    const before = await now();
    const no = at(PASS, "no");
    expect(await run(no, "signer", "decrypt", "--passphrase-stdin")).toBe(1);
    expect(said(no)).toMatch(/1 prekey secret/);
    expect(await now()).toEqual(before);
    expect(await run(at(PASS, "yes"), "signer", "decrypt", "--passphrase-stdin")).toBe(0);
    expect(JSON.parse(await fs.readFile(paths[2]!, "utf8"))).toEqual({ v: 1, keys: [] });
  });

  it("decrypt drops a secret that does not open without a word once its prekey's time is over", async () => {
    const { d, paths } = await twoMeshes();
    await encryptDevice(d.home, PASS, KDF);
    for (const p of paths.slice(1)) await fs.writeFile(p, (await fs.readFile(p, "utf8")).replace(/"sealed": "[^"]*"/, '"sealed": "damaged"'));
    await expect(decryptDevice(d.home, PASS)).rejects.toThrow(/2 prekey secrets of this device do not open .* still need them/);
    await decryptDevice(d.home, PASS, { now: Date.now() + 30 * 24 * 3_600_000 });
    expect((await d.home.readKeyFile())!).toHaveProperty("plain");
  });

  it("decrypt passes on a key file that opens but does not match itself", async () => {
    const d = await newDevice("odd");
    const other = generateDeviceKeys();
    const mixed = await sealKeyFile({ name: "odd", keys: { ...keysOf(d.device), boxPub: other.boxPub }, passphrase: PASS, kdf: KDF });
    await fs.writeFile(d.home.devicePath, JSON.stringify(mixed), { mode: 0o600 });
    await expect(decryptDevice(d.home, PASS)).rejects.toThrow(/public keys do not match/);
  });

  it("a local keyring cannot open a prekey the signer sealed", async () => {
    const keys = generateDeviceKeys();
    const ring = localDeviceKeyring(keys);
    const pk = await ring.newPrekey(b64u.encode(randomBytes(16)), Date.now());
    const box = { s: 2 as const, p: pk.prekey.id, e: b64u.encode(randomBytes(32)), c: b64u.encode(randomBytes(40)) };
    const req = { mesh: pk.prekey.mesh, sender: "s".repeat(22), recipient: pk.prekey.device, aad: randomBytes(32), senderBox: keys.boxPub, box };
    // Not "key_expired" (the message would be dropped): this process needs a restart.
    await expect(ring.openPrekey({ prekey: pk.prekey, sealed: "x" }, req)).rejects.toBeInstanceOf(NeedsSigner);
    expect(await ring.adopt(pk)).toBe(pk);
  });

  it("encrypting keeps the identity even if sealing the prekeys is interrupted", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one"]);
    const one = devices[0]!;
    const realRename = fsOps.rename;
    let renames = 0;
    // The key file goes first; the next rename (the settings file) fails.
    fsOps.rename = async (from, to) => {
      if (to.endsWith(".json") && ++renames === 2) throw new Error("disk full");
      return realRename(from, to);
    };
    try {
      await expect(encryptDevice(one.home, PASS, KDF)).rejects.toThrow(/disk full/);
    } finally {
      fsOps.rename = realRename;
    }
    const file = await one.home.readKeyFile();
    expect(file !== undefined && "sealed" in file && file.sealed.id).toBe(one.device.id);
    // The prekeys stayed in the clear; a signer seals them on the next schedule.
    expect(await fs.readFile(join(one.home.meshDir(mesh), "prekeys.json"), "utf8")).toContain('"secret"');
  });
});
