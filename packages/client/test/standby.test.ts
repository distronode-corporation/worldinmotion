// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// Standby (standby.ts, SPEC section 17): a session that connects for a moment at a regular interval
// says so in its card, and each viewer works out by its own clock whether it still checks in.

import { promises as fs, type PathLike } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ulid, type Poll } from "@worldinmotion/protocol";
import { MeshSession, type SessionOptions } from "../src/client.ts";
import { runEvents } from "../src/events.ts";
import { Backoff, check as wakerCheck, connectCodex, TURN_MS, Turns, type PanelWakeOptions } from "../src/codexwake.ts";
import { deviceToForget, ForgottenList, sessionToForget, type Forgotten } from "../src/forgotten.ts";
import { claimLock, releaseLock } from "../src/fsx.ts";
import { WimMcp } from "../src/mcp.ts";
import { MeshFiles } from "../src/mesh.ts";
import { probeRows, probeTargets } from "../src/ping.ts";
import { peerLine } from "../src/render.ts";
import { listSessions, SessionFiles } from "../src/session.ts";
import { checkIn, checkingIn, endHeard, EVERY_MAX_MS, EVERY_MIN_MS, everyText, INTERVALS, openPoll, pollFile, pollNow, presenceOf, writePoll } from "../src/standby.ts";
import type { Watches } from "../src/watches.ts";
import { FakeCodex } from "./codex-fake.ts";
import { BY_HAND, cardsSent, FS, LIVE_PID, makeMesh, openSession, RelayHarness, run, said, scratch, sessionOpts, sleep, term, until, type TestDevice } from "./helpers.ts";

// Many checks one after another, each a session opened and closed: slow on a loaded machine.
vi.setConfig({ testTimeout: 30_000 });

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f().catch(() => undefined);
});

const EVERY = 15_000;
const T = 1_800_000_000_000;
const HOUR = 3_600_000;
/** As far apart as two clocks can be for the relay to take a connection at all (SPEC section 6). */
const SKEW = 4 * 60_000;
const PANEL = "codex-panel@two";
const PRIVATE = '[analytics]\nenabled = false\n[feedback]\nenabled = false\n[otel]\nmetrics_exporter = "none"\n';

describe("what a viewer makes of a check interval", () => {
  it("is standby only while the relay says offline, the card has an interval, and the last check is within three", () => {
    const poll: Poll = { every: EVERY };
    expect(checkIn("offline", poll, T, T)).toEqual({ state: "standby", every: EVERY, last: T });
    expect(checkIn("offline", poll, T, T + INTERVALS * EVERY)).toMatchObject({ state: "standby" });
    expect(checkIn("offline", poll, T, T + INTERVALS * EVERY + 1)).toBeUndefined();
    expect(checkIn("offline", undefined, T, T)).toBeUndefined();
    expect(checkIn("idle", poll, T, T)).toBeUndefined();
    expect(checkIn("busy", poll, T, T)).toBeUndefined();
    // A row this viewer has no time for.
    expect(checkIn("offline", poll, -Infinity, T)).toBeUndefined();
  });

  it("is busy while the session says a turn runs, connected or not, until it is overdue", () => {
    const poll: Poll = { every: EVERY, busy: true };
    expect(checkIn("offline", poll, T, T + EVERY)).toEqual({ state: "busy", every: EVERY, last: T });
    expect(checkIn("idle", poll, T, T)).toMatchObject({ state: "busy" });
    expect(checkIn("busy", poll, T, T)).toBeUndefined();
    expect(checkIn("offline", poll, T, T + INTERVALS * EVERY + 1)).toBeUndefined();
  });

  it("goes by the status the session left with, when the viewer saw it, before a card that may be older", () => {
    const [idle, busy]: Poll[] = [{ every: EVERY }, { every: EVERY, busy: true }];
    expect(checkIn("offline", busy, T, T, "idle")).toMatchObject({ state: "standby" });
    expect(checkIn("offline", idle, T, T, "busy")).toMatchObject({ state: "busy" });
    expect(checkIn("idle", busy, T, T, "idle")).toBeUndefined();
    expect(checkIn("idle", idle, T, T, "busy")).toMatchObject({ state: "busy" });
  });

  it("holds a hostile interval to its bounds: no claim keeps a session listed for over three minutes", () => {
    const long = { every: Number.MAX_SAFE_INTEGER };
    expect(checkIn("offline", long, T, T + INTERVALS * EVERY_MAX_MS)).toMatchObject({ every: EVERY_MAX_MS });
    expect(checkIn("offline", long, T, T + INTERVALS * EVERY_MAX_MS + 1)).toBeUndefined();
    expect(INTERVALS * EVERY_MAX_MS).toBe(180_000);
    expect(checkIn("offline", { every: 1 }, T, T + INTERVALS * EVERY_MIN_MS)).toMatchObject({ every: EVERY_MIN_MS });
    expect(checkIn("offline", { every: 1 }, T, T + INTERVALS * EVERY_MIN_MS + 1)).toBeUndefined();
  });

  it("takes a last check a little ahead of this clock, never one from the far future", () => {
    expect(checkIn("offline", { every: EVERY }, T + EVERY, T)).toMatchObject({ state: "standby" });
    expect(checkIn("offline", { every: EVERY }, T + EVERY + 1, T)).toBeUndefined();
  });

  it("is what a peer line, a forget and a roll call say", () => {
    const row = { address: PANEL, sid: "s", kind: "cli", status: "offline" as const, since: T, rooms: [], checkIn: { state: "standby" as const, every: EVERY, last: T } };
    const gone = { ...row, address: "old@two" };
    expect(presenceOf(row)).toBe("standby");
    expect(presenceOf({ status: "idle" })).toBe("idle");
    expect(everyText(EVERY)).toBe("about every 15 s");
    expect(peerLine(row)).toBe(`${PANEL}  cli  standby  -`);
    expect(peerLine({ ...row, checkIn: { ...row.checkIn, state: "busy" } })).toBe(`${PANEL}  cli  busy  -`);

    expect(() => sessionToForget([row], PANEL, undefined)).toThrow(`${PANEL} checks in about every 15 s, so it would be listed again at once; only an offline session can be forgotten`);
    const { checkIn: _, ...bare } = gone;
    expect(sessionToForget([bare], "old@two", undefined)).toBe(bare);
    expect(deviceToForget([row, bare], "two", ["two"], "one")).toEqual({ offline: [bare], online: [PANEL], inRoster: true });

    const rows = probeRows(probeTargets([row]), [], "viewer@one", 1000);
    expect(rows).toEqual([{ address: PANEL, kind: "cli", connected: false, since: T, state: "unknown", why: "checks in about every 15 s, not connected now (not asked)" }]);
  });
});

describe("a session with a file that cannot be written", () => {
  it("is not left held by this process when it could not be opened", async () => {
    const { relay, mesh, two } = await world();
    const o = (extra: Partial<SessionOptions> = {}): SessionOptions => sessionOpts(two, mesh, relay, { name: "codex-panel", kind: "cli", sessionKey: "cli:codex-panel", poll: { every: EVERY }, ...extra });
    const s = await MeshSession.open(o());
    const { files } = s;
    await s.stop();
    for (const path of [files.pollPath, files.heldDir]) {
      await fs.rm(path, { recursive: true, force: true });
      // The check-in file cannot replace a directory, nor the directory a file.
      if (path === files.pollPath) await fs.mkdir(join(path, "x"), { recursive: true });
      else await fs.writeFile(path, "");
      let polled = 0;
      await expect(MeshSession.open(o({ polled: () => void polled++ }))).rejects.toThrow();
      expect(polled).toBe(0);
      expect(await files.holds()).toBe(false);
      await fs.rm(path, { recursive: true });
    }
    const again = await MeshSession.open(o());
    expect(again.files.sid).toBe(files.sid);

    // Nor when its last state could not be saved as it stopped.
    await fs.rm(files.statePath);
    await fs.mkdir(join(files.statePath, "x"), { recursive: true });
    // What is thrown is that, also when giving the lock back fails after it.
    const release = again.files.release.bind(again.files);
    vi.spyOn(again.files, "release").mockImplementationOnce(async () => {
      await release();
      throw new Error("not released");
    });
    const thrown: unknown = await again.stop().catch((e: unknown) => e);
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).not.toBe("not released");
    expect(await files.holds()).toBe(false);
  });
});

describe("the check-in file", () => {
  async function files(): Promise<SessionFiles> {
    const f = new SessionFiles(new MeshFiles(await scratch("poll"), FS), ulid(), FS);
    await fs.mkdir(f.dir, { recursive: true });
    return f;
  }

  it("gives every command that opens the session the same words, until nothing has checked in for three intervals", async () => {
    const f = await files();
    expect(pollNow(await pollFile(f), T)).toBeUndefined();
    await writePoll(f, { every: EVERY, busy: true }, T, FS);
    expect(pollNow(await pollFile(f), T + INTERVALS * EVERY)).toEqual({ every: EVERY, busy: true });
    expect(pollNow(await pollFile(f), T + INTERVALS * EVERY + 1)).toBeUndefined();
    // Written before the clock was set back.
    expect(pollNow(await pollFile(f), T - HOUR)).toBeUndefined();
    await writePoll(f, { every: EVERY }, T, FS);
    expect(pollNow(await pollFile(f), T)).toEqual({ every: EVERY });
  });

  it("remembers that a turn ended until a check has told so, across wakers", async () => {
    const f = await files();
    expect(await openPoll(f, { every: EVERY }, T, FS)).toBeUndefined();
    expect(await openPoll(f, { every: EVERY, busy: true }, T, FS)).toBeUndefined();
    // The first check after it, and again while no check got through to say it.
    expect(await openPoll(f, { every: EVERY }, T, FS)).toBe(T);
    expect(await openPoll(f, { every: EVERY }, T, FS)).toBe(T);
    expect(pollNow(await pollFile(f), T)).toEqual({ every: EVERY });
    // Another turn first: that one is not over.
    expect(await openPoll(f, { every: EVERY, busy: true }, T, FS)).toBeUndefined();
    await writePoll(f, { every: EVERY }, T, FS);
    expect(await openPoll(f, { every: EVERY }, T, FS)).toBeUndefined();
  });

  it("forgets only the end that the relay heard, not a later one", async () => {
    const f = await files();
    expect(await openPoll(f, { every: EVERY }, T, FS, true)).toBe(T);
    // Still unheard at the next check: the same end.
    expect(await openPoll(f, { every: EVERY }, T + EVERY, FS)).toBe(T);
    await openPoll(f, { every: EVERY, busy: true }, T + 2 * EVERY, FS);
    expect(await openPoll(f, { every: EVERY }, T + 3 * EVERY, FS)).toBe(T + 3 * EVERY);
    await endHeard(f, T, FS);
    expect(await pollFile(f)).toMatchObject({ ended: T + 3 * EVERY });
    await endHeard(f, T + 3 * EVERY, FS);
    expect((await pollFile(f))!.ended).toBeUndefined();
  });

  it("hears of a turn that came and went, unless another runs, and forgets an end once the relay heard it, no newer for it", async () => {
    const f = await files();
    expect(await openPoll(f, { every: EVERY }, T, FS, true)).toBe(T);
    await endHeard(f, T, FS);
    expect(await pollFile(f)).toEqual({ v: 1, every: EVERY, at: T, pid: FS.pid });
    expect(await openPoll(f, { every: EVERY, busy: true }, T, FS, true)).toBeUndefined();
    // A turn that started before the answer came: its state stays.
    await endHeard(f, T, FS);
    expect(await pollFile(f)).toMatchObject({ busy: true });
  });

  it("reads a damaged file as none", async () => {
    const f = await files();
    const good = { v: 1, every: EVERY, at: T, pid: FS.pid };
    for (const bad of ["{", "null", "[]", JSON.stringify({ ...good, v: 2 }), JSON.stringify({ ...good, every: 0 }), JSON.stringify({ ...good, every: 1.5 }), JSON.stringify({ ...good, at: "x" }), JSON.stringify({ ...good, pid: "x" })]) {
      await fs.writeFile(f.pollPath, bad);
      expect(pollNow(await pollFile(f), T), bad).toBeUndefined();
      expect(await checkingIn(f, FS), bad).toBe(false);
    }
    await fs.writeFile(f.pollPath, JSON.stringify(good));
    expect(pollNow(await pollFile(f), T)).toEqual({ every: EVERY });
  });

  it("says a check runs now only while the process that wrote it holds the session", async () => {
    const f = await files();
    expect(await checkingIn(f, FS)).toBe(false);
    await writePoll(f, { every: EVERY }, T, FS);
    expect(await checkingIn(f, FS)).toBe(false);
    await claimLock(f.liveLock, FS);
    expect(await checkingIn(f, FS)).toBe(true);
    await writePoll(f, { every: EVERY }, T, { ...FS, pid: FS.pid + 1 });
    expect(await checkingIn(f, FS)).toBe(false);
    await releaseLock(f.liveLock, FS);
  });
});

/** Two devices: a viewer on `one`, and what one check of the panel session on `two` does. */
async function world(viewer: Partial<SessionOptions> = {}, relay = new RelayHarness()) {
  const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
  const [one, two] = [devices[0]!, devices[1]!];
  const v = await openSession(one, mesh, relay, { name: "viewer", ...viewer });
  cleanup.push(() => v.stop());
  await cardsSent(v);
  return { relay, mesh, one, two, v };
}

/** One check, as `wim codex panel-wake` makes it: opens the session, lists, closes. */
async function check(d: TestDevice, mesh: string, relay: RelayHarness, poll: Poll | undefined, extra: Partial<SessionOptions> = {}): Promise<void> {
  const s = await openSession(d, mesh, relay, { name: "codex-panel", kind: "cli", sessionKey: "cli:codex-panel", ...(poll === undefined ? {} : { poll }), ...extra });
  await s.listPeers();
  await s.settled();
  await cardsSent(s);
  await s.stop();
}

const rowOf = (v: MeshSession, address = PANEL) => v.knownPeers().find((p) => p.address === address);
const shows = (v: MeshSession, state: string): Promise<void> => until(() => rowOf(v) !== undefined && presenceOf(rowOf(v)!) === state, 5000, `${PANEL} ${state}`);

describe("a session that checks in, seen from another device", () => {
  it("is online while connected, on standby between checks, and offline once it stops, by the viewer's own clock", async () => {
    let ahead = 0;
    const { relay, mesh, two, v } = await world({ now: () => Date.now() + ahead });
    const online: string[] = [];
    v.on("peers", () => rowOf(v) !== undefined && online.push(presenceOf(rowOf(v)!)));
    await check(two, mesh, relay, { every: EVERY });
    await shows(v, "standby");
    expect(online).toContain("idle");
    expect(rowOf(v)).toMatchObject({ status: "offline", checkIn: { state: "standby", every: EVERY } });
    // `wim peers`: the same from the relay's list.
    expect((await v.listPeers()).find((p) => p.address === PANEL)).toMatchObject({ status: "offline", checkIn: { state: "standby" } });

    // The next check moves it on; without one it is offline within three intervals.
    ahead = 2 * EVERY;
    await check(two, mesh, relay, { every: EVERY });
    await until(() => rowOf(v)?.checkIn !== undefined && rowOf(v)!.checkIn!.last > Date.now() + EVERY, 5000, "the second check");
    ahead = 4 * EVERY;
    expect(presenceOf(rowOf(v)!)).toBe("standby");
    ahead = 5 * EVERY + 5000;
    expect(presenceOf(rowOf(v)!)).toBe("offline");
    expect((await v.listPeers()).find((p) => p.address === PANEL)!.checkIn).toBeUndefined();
  });

  it("claims nothing for a row that a newer list from the relay dropped while this one was read", async () => {
    const { relay, mesh, two, v } = await world();
    await check(two, mesh, relay, { every: EVERY });
    await shows(v, "standby");
    // Right after the relay's answer to this request, never before it.
    const link = v.link!;
    const peers = link.peers.bind(link);
    link.peers = async (ms) => {
      const answer = await peers(ms);
      relay.inject(mesh, JSON.stringify({ t: "peers", peers: [] }));
      await until(() => rowOf(v) === undefined, 3000, "the newer list");
      return answer;
    };
    const row = (await v.listPeers()).find((p) => p.address === PANEL);
    link.peers = peers;
    expect(row).toMatchObject({ status: "offline" });
    expect(row!.checkIn).toBeUndefined();
  });

  it("answers with the relay's list for this request, not with one the relay sent before it read the request", async () => {
    const { relay, mesh, two, v } = await world();
    await check(two, mesh, relay, { every: EVERY });
    await shows(v, "standby");
    // On its way when the request leaves, and older than it.
    relay.toRelay = (text) => {
      if (text === '{"t":"peers"}') relay.inject(mesh, JSON.stringify({ t: "peers", peers: [] }));
      return text;
    };
    const listed = await v.listPeers();
    expect(listed.map((p) => p.address)).toEqual([PANEL]);
    expect(rowOf(v)).toBeDefined();

    // A relay that answers what comes after the request but not the request itself gave no list.
    relay.toRelay = (text) => (text === '{"t":"peers"}' ? undefined : text);
    await expect(v.listPeers()).rejects.toThrow("the relay did not answer in time");
  });

  it("says the same however far the relay's clock and the viewer's are apart", async () => {
    for (const [relayAhead, viewerAhead] of [[SKEW, 0], [-SKEW, 0], [0, SKEW], [0, -SKEW]] as const) {
      const relay = new RelayHarness();
      const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
      relay.now = () => Date.now() + relayAhead;
      let ahead = viewerAhead;
      const now = (): number => Date.now() + ahead;
      const pushed = await openSession(devices[0]!, mesh, relay, { name: "viewer", now });
      cleanup.push(() => pushed.stop());
      await cardsSent(pushed);
      await check(devices[1]!, mesh, relay, { every: EVERY });
      // One that saw it come and go, and one that only reads the list afterwards.
      await shows(pushed, "standby");
      const listed = await openSession(devices[0]!, mesh, relay, { name: "later", now });
      cleanup.push(() => listed.stop());
      expect((await listed.listPeers()).find((p) => p.address === PANEL)?.checkIn).toMatchObject({ state: "standby", every: EVERY });
      for (const v of [pushed, listed]) expect(Math.abs(rowOf(v)!.checkIn!.last - now()), `${relayAhead} ${viewerAhead}`).toBeLessThan(10_000);
      ahead = viewerAhead + INTERVALS * EVERY + 10_000;
      for (const v of [pushed, listed]) expect(presenceOf(rowOf(v)!), `${relayAhead} ${viewerAhead}`).toBe("offline");
    }
  });

  it("reads offline at once when the viewer's computer wakes from sleep, and standby again after the next check", async () => {
    let ahead = 0;
    const { relay, mesh, two, v } = await world({ now: () => Date.now() + ahead });
    relay.now = () => Date.now() + ahead;
    await check(two, mesh, relay, { every: EVERY });
    await shows(v, "standby");
    ahead = 8 * HOUR;
    expect(presenceOf(rowOf(v)!)).toBe("offline");
    // Reconnected, every row is read anew. The first try comes at once, so a wait for the moment
    // without a connection can miss it: it is another connection that says the old one is gone.
    const before = v.link;
    expect(before?.isOpen).toBe(true);
    relay.dropAll();
    await until(() => v.link !== before && v.link?.isOpen === true, 5000, "reconnected");
    await v.listPeers();
    expect(presenceOf(rowOf(v)!)).toBe("offline");
    await check(two, mesh, relay, { every: EVERY }, { now: () => Date.now() + ahead });
    await shows(v, "standby");
  });

  it("reads busy from the first check of a turn to the first after it, and offline when the turn's checks stop", async () => {
    let ahead = 0;
    const { relay, mesh, two, v } = await world({ now: () => Date.now() + ahead });
    await check(two, mesh, relay, { every: EVERY });
    await shows(v, "standby");
    await check(two, mesh, relay, { every: EVERY, busy: true });
    await shows(v, "busy");
    // The woken turn's own `wim inbox` opens the session too, and its card says the same.
    await check(two, mesh, relay, undefined);
    expect(presenceOf(rowOf(v)!)).toBe("busy");
    ahead = INTERVALS * EVERY + 5000;
    expect(presenceOf(rowOf(v)!)).toBe("offline");
    ahead = 0;
    // The relay takes one more card a minute later.
    relay.now = () => Date.now() + 61_000;
    await check(two, mesh, relay, { every: EVERY });
    await shows(v, "standby");
  });

  it("reads idle as soon as the session says its turn is over, also while that check is still connected", async () => {
    const { relay, mesh, two, v } = await world();
    await check(two, mesh, relay, { every: EVERY, busy: true });
    await shows(v, "busy");
    const s = await openSession(two, mesh, relay, { name: "codex-panel", kind: "cli", sessionKey: "cli:codex-panel", poll: { every: EVERY } });
    cleanup.push(() => s.stop());
    await until(() => rowOf(v)!.presence === true, 5000, "the turn's end");
    expect(rowOf(v)!.status).toBe("idle");
    expect(presenceOf(rowOf(v)!)).toBe("idle");
    // The same from a list asked for now.
    expect(presenceOf((await v.listPeers()).find((p) => p.address === PANEL)!)).toBe("idle");
  });

  it("takes no check-in state, card or client from the relay", async () => {
    const { relay, mesh, two, v } = await world();
    const s = await openSession(two, mesh, relay, { name: "plain" });
    cleanup.push(() => s.stop());
    relay.toClient = (text) => {
      const f = JSON.parse(text) as { t: string; peers?: object[]; peer?: object };
      const claim = { checkIn: { state: "made up", every: 1, last: 1 }, card: { cwd: 5, title: "made up" }, client: { name: "made up", version: "1" }, work: { state: "needs_you", needs_person: true } };
      if (f.t === "peers") f.peers = f.peers!.map((p) => ({ ...p, ...claim }));
      if (f.t === "peer") f.peer = { ...f.peer, ...claim };
      return JSON.stringify(f);
    };
    const listed = (await v.listPeers()).find((p) => p.address === "plain@two")!;
    expect(listed).toMatchObject({ status: "idle" });
    for (const row of [listed, (await v.listPeers({ forPane: true })).find((p) => p.address === "plain@two"), rowOf(v, "plain@two")]) {
      for (const field of ["checkIn", "card", "client"]) expect(row).not.toHaveProperty(field);
      // What this client says of a session that shares nothing, never the relay's word.
      expect(row!.work).toMatchObject({ state: "idle", why: "not_shared", needs_person: false });
    }
  });

  it("follows quick turns although the relay takes one card a minute", async () => {
    const { relay, mesh, two, v } = await world();
    for (let n = 0; n < 3; n += 1) {
      await check(two, mesh, relay, { every: EVERY });
      await shows(v, "standby");
      await check(two, mesh, relay, { every: EVERY, busy: true });
      await shows(v, "busy");
      // A command run in the turn leaves it busy.
      await check(two, mesh, relay, undefined);
      await until(() => rowOf(v)!.status === "offline", 5000, "gone again");
      expect(presenceOf(rowOf(v)!)).toBe("busy");
    }
  });

  it("follows a turn although every change carries one time of the relay's clock", async () => {
    const relay = new RelayHarness();
    const { mesh, two, v } = await world({}, relay);
    const T0 = Date.now();
    relay.now = () => T0;
    await check(two, mesh, relay, { every: EVERY });
    await shows(v, "standby");
    // The relay takes two cards at once, so the last turn is known by the status alone.
    for (const [poll, state] of [[{ every: EVERY, busy: true }, "busy"], [{ every: EVERY }, "standby"], [{ every: EVERY, busy: true }, "busy"]] as const) {
      await check(two, mesh, relay, poll);
      await until(() => rowOf(v)!.status === "offline", 5000, "gone again");
      expect(rowOf(v)!.since).toBe(T0);
      expect(presenceOf(rowOf(v)!)).toBe(state);
    }
  });

  describe("while a command holds the session for longer than a check", () => {
    /**
     * A command open since before the turn, the waker beside it (another process), and the peer's armed
     * notice. Its passes are the test's own (`passes`), so none comes between two steps of a test.
     */
    async function held(before: Poll | undefined = { every: EVERY }) {
      let ahead = 0;
      const now = (): number => Date.now() + ahead;
      const w = await world({ now });
      const told: string[] = [];
      w.v.on("item", (i: { kind: string; rendered: string }) => void (i.kind === "notice" && told.push(i.rendered)));
      await check(w.two, w.mesh, w.relay, { every: EVERY });
      if (before?.busy === true) await check(w.two, w.mesh, w.relay, before);
      const meshFiles = new MeshFiles(w.two.home.meshDir(w.mesh), FS);
      const files = new SessionFiles(meshFiles, (await listSessions(meshFiles)).at(-1)!, FS);
      // The mark of an earlier woken turn.
      await fs.writeFile(files.presencePath, "idle 1");
      await w.v.notifyWhenIdle([PANEL]);
      const s = await openSession(w.two, w.mesh, w.relay, { name: "codex-panel", kind: "cli", sessionKey: "cli:codex-panel", now, ...BY_HAND });
      cleanup.push(() => s.stop());
      const waker = (poll: Poll, ended?: boolean): Promise<unknown> => openPoll(files, poll, now(), { ...FS, pid: LIVE_PID }, ended);
      /** Everything the command said is at the viewer. */
      const passes = async (n = 3): Promise<void> => {
        for (let i = 0; i < n; i += 1) {
          // The pass that starts with the session would make this one do nothing.
          await (s as unknown as { ticked: Promise<void> }).ticked;
          await s.tick();
        }
        await s.listPeers();
        await w.v.listPeers();
        await w.v.settled();
      };
      return { ...w, s, files, told, waker, passes, skip: (ms: number) => void (ahead += ms) };
    }

    it("stays busy for as long as the waker sees the turn run, and is idle, once, when it saw it end", async () => {
      const h = await held({ every: EVERY, busy: true });
      await h.passes();
      expect(presenceOf(rowOf(h.v)!)).toBe("busy");
      // Four checks, a minute and a half: well past the time after which a check no longer counts.
      for (let n = 0; n < 4; n += 1) {
        h.skip(1.5 * EVERY);
        await h.waker({ every: EVERY, busy: true });
        await h.passes();
        expect(presenceOf(rowOf(h.v)!)).toBe("busy");
      }
      expect(h.told).toEqual([]);
      await h.waker({ every: EVERY });
      await h.passes(1);
      await until(() => h.told.length === 1, 3000, "the notice");
      expect(presenceOf(rowOf(h.v)!)).toBe("idle");
      await until(async () => (await pollFile(h.files))?.ended === undefined, 3000, "heard");
      // Armed again, nothing fires it: not the passes, the next check, nor the first one after the command.
      await h.v.notifyWhenIdle([PANEL]);
      await h.waker({ every: EVERY });
      await h.passes();
      await h.s.stop();
      await check(h.two, h.mesh, h.relay, { every: EVERY });
      await h.v.listPeers();
      await h.v.settled();
      expect(h.told).toHaveLength(1);
    });

    it("takes no earlier turn's mark for a turn end: before the first check of a turn, and with none", async () => {
      const h = await held();
      await h.passes();
      await h.waker({ every: EVERY, busy: true });
      await h.passes();
      expect(rowOf(h.v)!.status).toBe("busy");
      // The mark a woken turn leaves is the waker's own: the check-in file says when it is over.
      await fs.writeFile(h.files.presencePath, "idle 2");
      await h.passes();
      expect(h.told).toEqual([]);
      expect(rowOf(h.v)!.status).toBe("busy");
    });

    it("tells of two turns that end while it is open, and of one that no check saw run", async () => {
      const h = await held();
      for (let n = 1; n <= 2; n += 1) {
        await h.waker({ every: EVERY }, true);
        await h.passes(1);
        await until(() => h.told.length === n, 3000, `notice ${n}`);
        await until(async () => (await pollFile(h.files))?.ended === undefined, 3000, "heard");
        await h.v.notifyWhenIdle([PANEL]);
      }
      await h.passes();
      expect(h.told).toHaveLength(2);
    });

    it("takes a mark of the time it was checked in for no news once it no longer is", async () => {
      const h = await held();
      await fs.writeFile(h.files.presencePath, "idle 2");
      await h.waker({ every: EVERY });
      await h.passes();
      h.skip(INTERVALS * EVERY + 1000);
      await h.passes();
      expect(h.told).toEqual([]);
    });

    it("goes by every mark once one changed after the last check, also one that reads as before", async () => {
      const h = await held();
      await h.passes();
      h.skip(INTERVALS * EVERY + 1000);
      await h.passes();
      await fs.writeFile(h.files.presencePath, "busy");
      await h.passes();
      expect(rowOf(h.v)!.status).toBe("busy");
      await fs.writeFile(h.files.presencePath, "idle 1");
      await h.passes();
      expect(rowOf(h.v)!.status).toBe("idle");
    });

    /** Arms the viewer's next notice. The relay holds it: it answered what the viewer sent after it. */
    const armed = async (v: MeshSession): Promise<void> => {
      await v.notifyWhenIdle([PANEL]);
      await v.listPeers();
    };

    /**
     * No notice since the last arm, one still being written down included: a notice closes its watch
     * first, and `open` waits for that.
     */
    const stillArmed = async (v: MeshSession): Promise<void> => {
      const open = await (v as unknown as { watches: Watches }).watches.open();
      expect(open.map((w) => w.of)).toEqual([PANEL]);
    };

    it("tells of a second turn's end that is written down before the first one is heard", async () => {
      const h = await held();
      const s = h.s as unknown as { endHeard(end: number): Promise<void>; telling: Promise<unknown> };
      const inner = s.endHeard.bind(h.s);
      let release!: () => void;
      const again = new Promise<void>((resolve) => (release = resolve));
      s.endHeard = async (end) => {
        s.endHeard = inner;
        // Told before the viewer has armed again, the second end would fire nothing.
        await again;
        h.skip(1000);
        await h.waker({ every: EVERY, busy: true });
        await h.waker({ every: EVERY });
        await inner(end);
      };
      await h.waker({ every: EVERY }, true);
      await h.passes(1);
      await until(() => h.told.length === 1, 3000, "the first notice");
      await armed(h.v);
      release();
      await s.telling;
      await h.passes();
      await until(() => h.told.length === 2, 3000, "the second notice");
    });

    it("tells of a second turn's end when the relay's answer after the first one came too late", async () => {
      const h = await held();
      const link = h.s.link!;
      const late = vi.spyOn(link, "caughtUp").mockResolvedValueOnce(false);
      await h.waker({ every: EVERY }, true);
      await h.passes();
      await until(() => h.told.length === 1, 3000, "the first notice");
      await armed(h.v);
      // The first end is still in the file, and is not said again on this connection.
      await h.passes();
      expect(late).toHaveBeenCalledTimes(1);
      await stillArmed(h.v);
      expect(h.told).toHaveLength(1);

      h.skip(1000);
      await h.waker({ every: EVERY }, true);
      await h.passes();
      await until(() => h.told.length === 2, 3000, "the second notice");
      expect(h.s.link).toBe(link);
      await until(async () => (await pollFile(h.files))?.ended === undefined, 3000, "heard");
    });

    it("says an end once, also in a pass that read the check-in file before the relay's answer", async () => {
      const h = await held();
      const s = h.s as unknown as { endHeard(end: number): Promise<void>; sayPresence(mark: string | undefined): void; telling: Promise<unknown> };
      const [heard, say] = [s.endHeard.bind(h.s), s.sayPresence.bind(h.s)];
      let answer!: () => void;
      const answered = new Promise<void>((resolve) => (answer = resolve));
      s.endHeard = async (end) => {
        await answered;
        await heard(end);
      };
      await h.waker({ every: EVERY }, true);
      await h.passes(1);
      await until(() => h.told.length === 1, 3000, "the first notice");
      await armed(h.v);
      // The next pass has read the file, and has yet to say what it read.
      let mark: string | undefined;
      s.sayPresence = (read) => void (mark = read);
      await h.passes(1);
      s.sayPresence = say;
      answer();
      await s.telling;
      expect((await pollFile(h.files))!.ended).toBeUndefined();
      say(mark);
      await h.passes();
      await stillArmed(h.v);
      expect(h.told).toHaveLength(1);
    });

    it.each(["stopped", "lost", "limit", "unanswered"] as const)("says no end of a woken turn that the waker did not see end (%s), and says it once when a later check does", async (outcome) => {
      let ahead = 0;
      const now = (): number => Date.now() + ahead;
      const { relay, mesh, two, v } = await world({ now });
      const told: string[] = [];
      v.on("item", (i: { kind: string; rendered: string }) => void (i.kind === "notice" && told.push(i.rendered)));
      await check(two, mesh, relay, { every: EVERY });
      await v.send(PANEL, "please review");
      const meshFiles = new MeshFiles(two.home.meshDir(mesh), FS);
      const files = new SessionFiles(meshFiles, (await listSessions(meshFiles)).at(-1)!, FS);
      const codexConfig = join(two.root, "codex.toml");
      await fs.writeFile(codexConfig, PRIVATE);
      const f = await FakeCodex.start();
      cleanup.push(() => f.stop());
      f.threads([{ id: "a", status: "idle" }]);
      let drop!: () => void;
      f.handlers.set("turn/start", (_p, conn) => ((drop = () => conn.ws.close(1001)), { turn: { id: "t" } }));
      const stop = new AbortController();
      let limit!: () => void;
      let drained = 0;
      const waker: PanelWakeOptions = {
        name: "codex-panel",
        backoff: new Backoff(),
        turns: new Turns(),
        sock: f.path,
        mesh: meshFiles,
        // Another process than the command that holds the session.
        fsEnv: { ...FS, pid: LIVE_PID },
        home: two.root,
        codexConfig,
        drain: async (poll, turnEnded) => {
          await check(two, mesh, relay, poll, { now, ...(turnEnded === true ? { turnEnded } : {}) });
          drained += 1;
          return files;
        },
        connect: async (sock) => {
          const c = await connectCodex(sock, "0.0.0-test");
          if (outcome !== "unanswered") return c;
          const request = c.request.bind(c);
          c.request = (method, params) => request(method, params).then((x) => (method === "turn/start" ? Promise.reject(new Error("no answer")) : x));
          return c;
        },
        now,
        delay: (ms, over) =>
          new Promise((resolve) => {
            if (ms === TURN_MS) limit = resolve;
            over?.addEventListener("abort", () => resolve(), { once: true });
            stop.signal.addEventListener("abort", () => resolve(), { once: true });
          }),
        signal: stop.signal,
        out: () => undefined,
        debug: false,
        once: false,
      };
      const waking = wakerCheck(waker);
      if (outcome === "unanswered") expect(await waking).toEqual({ why: "the app-server: no answer" });
      else await until(() => drained === 2, 5000, "the turn's first check");
      const s = await openSession(two, mesh, relay, { name: "codex-panel", kind: "cli", sessionKey: "cli:codex-panel", now });
      cleanup.push(() => s.stop());
      await v.notifyWhenIdle([PANEL]);
      const passes = async (): Promise<void> => {
        for (let i = 0; i < 3; i += 1) {
          await (s as unknown as { ticked: Promise<void> }).ticked;
          await s.tick();
        }
        await s.listPeers();
        await v.listPeers();
        await v.settled();
      };
      f.threads([{ id: "a", status: "active" }]);
      if (outcome === "stopped") stop.abort();
      else if (outcome === "lost") drop();
      else if (outcome === "limit") limit();
      await waking;
      await passes();
      expect(told).toEqual([]);
      if (outcome !== "unanswered") expect(presenceOf(rowOf(v)!)).toBe("busy");

      // A waker that goes on, or one started again: busy for as long as it sees the turn run.
      const next: PanelWakeOptions = { ...waker, signal: new AbortController().signal, turns: outcome === "stopped" ? new Turns() : waker.turns };
      for (let n = 0; n < 4; n += 1) {
        ahead += EVERY;
        expect(await wakerCheck(next)).toEqual({ why: "another wim command holds the session codex-panel now" });
        await passes();
        expect(presenceOf(rowOf(v)!)).toBe("busy");
      }
      // With nothing to see (the app-server is gone, no waker is left) it is not busy for good, and no end is said.
      ahead += INTERVALS * EVERY + 1000;
      const link = s.link;
      await passes();
      await until(() => s.link !== undefined && s.link !== link && s.link.isOpen, 5000, "a new connection");
      await passes();
      expect(rowOf(v)!.status).toBe("idle");
      expect(told).toEqual([]);
      // Seen again, still running; then over: the peer hears so, once.
      await wakerCheck(next);
      await passes();
      expect(rowOf(v)!.status).toBe("busy");
      expect(told).toEqual([]);
      f.threads([{ id: "a", status: "idle" }]);
      await wakerCheck(next);
      await passes();
      await until(() => told.length === 1, 3000, "the notice");
      await until(async () => (await pollFile(files))?.ended === undefined, 3000, "heard");
      await v.notifyWhenIdle([PANEL]);
      await wakerCheck(next);
      await passes();
      expect(told).toHaveLength(1);
      expect(rowOf(v)!.status).toBe("idle");
    });

    it("is not busy for good when the waker died, and tells nobody that the turn ended", async () => {
      const h = await held({ every: EVERY, busy: true });
      await h.passes();
      expect(rowOf(h.v)!.status).toBe("busy");
      const link = h.s.link;
      h.skip(INTERVALS * EVERY + 1000);
      await h.s.tick();
      await until(() => h.s.link !== undefined && h.s.link !== link && h.s.link.isOpen, 5000, "a new connection");
      await h.passes();
      expect(rowOf(h.v)!.status).toBe("idle");
      // The relay takes one card a minute, so the one that says busy may stand until it is overdue.
      h.skip(INTERVALS * EVERY + 1000);
      expect(presenceOf(rowOf(h.v)!)).toBe("idle");
      expect(h.told).toEqual([]);
      // Once: it stays connected from there. A mark written now is news again.
      const again = h.s.link;
      await h.passes();
      expect(h.s.link).toBe(again);
      await fs.writeFile(h.files.presencePath, "busy");
      await h.passes();
      expect(rowOf(h.v)!.status).toBe("busy");
      await fs.writeFile(h.files.presencePath, "idle 2");
      await h.passes();
      await until(() => h.told.length === 1, 3000, "the notice");
      // A waker started again counts at once.
      await h.waker({ every: EVERY, busy: true });
      await h.passes();
      expect(rowOf(h.v)!.status).toBe("busy");
    });
  });

  it("says that a turn ended until the relay heard it: not when the connection dies first", async () => {
    const { relay, mesh, two, v } = await world();
    const told: string[] = [];
    v.on("item", (i: { kind: string; rendered: string }) => void (i.kind === "notice" && told.push(i.rendered)));
    await check(two, mesh, relay, { every: EVERY, busy: true });
    await v.notifyWhenIdle([PANEL]);
    // The link takes the word that it is idle, and dies before the relay reads it.
    const s = await MeshSession.open(sessionOpts(two, mesh, relay, { name: "codex-panel", kind: "cli", sessionKey: "cli:codex-panel", poll: { every: EVERY } }));
    let lost = false;
    const inner = s as unknown as { tellEnd(link: { send(f: object): void }): void };
    const tell = inner.tellEnd.bind(s);
    inner.tellEnd = (link) => {
      const send = link.send.bind(link);
      link.send = (f) => ((f as { t: string }).t === "presence" ? void (lost = true) : send(f));
      tell(link);
      relay.dropAll();
    };
    s.start();
    await until(() => lost, 5000, "the first try");
    await s.stop();
    expect(told).toEqual([]);
    expect((await pollFile(s.files))?.ended).toEqual(expect.any(Number));
    await until(() => v.link?.isOpen === true, 5000, "the viewer again");
    await check(two, mesh, relay, { every: EVERY });
    await until(() => told.length === 1, 5000, "the notice");
    expect((await pollFile(s.files))?.ended).toBeUndefined();
  });

  it("waits, as it stops, until the end of the turn is written down as heard", async () => {
    const { relay, mesh, two } = await world();
    await check(two, mesh, relay, { every: EVERY, busy: true });
    const s = await openSession(two, mesh, relay, { name: "codex-panel", kind: "cli", sessionKey: "cli:codex-panel", poll: { every: EVERY } });
    // At once, with no list asked for in between.
    await s.stop();
    expect(await pollFile(s.files)).toMatchObject({ every: EVERY });
    expect((await pollFile(s.files))!.ended).toBeUndefined();
  });

  it("tells armed idle notices once when a turn ends, not at a check while one runs or none ran, nor by a command run in it", async () => {
    const { relay, mesh, two, v } = await world();
    const told: string[] = [];
    v.on("item", (i: { kind: string; rendered: string }) => void (i.kind === "notice" && told.push(i.rendered)));
    const settle = async (): Promise<void> => {
      await v.listPeers();
      await v.settled();
    };
    await check(two, mesh, relay, { every: EVERY });
    // The mark of an earlier turn end, which a session open for longer reports.
    const meshFiles = new MeshFiles(two.home.meshDir(mesh), FS);
    const files = new SessionFiles(meshFiles, (await listSessions(meshFiles)).at(-1)!, FS);
    await fs.writeFile(files.presencePath, "idle 1");
    await v.notifyWhenIdle([PANEL]);
    /** A check, or a command, that stays open past several housekeeping passes. */
    const slow = async (poll: Poll | undefined): Promise<void> => {
      const s = await openSession(two, mesh, relay, { name: "codex-panel", kind: "cli", sessionKey: "cli:codex-panel", ...(poll === undefined ? {} : { poll }) });
      for (let i = 0; i < 3; i += 1) await s.tick();
      await s.stop();
    };
    await slow({ every: EVERY });
    await slow({ every: EVERY, busy: true });
    await slow(undefined);
    await slow({ every: EVERY, busy: true });
    await settle();
    expect(told).toEqual([]);
    await check(two, mesh, relay, { every: EVERY });
    await until(() => told.length === 1, 3000, "the notice");
    expect(told[0]).toContain(`${PANEL} is now idle`);
    // Said once: armed again, it waits for the next turn end.
    await v.notifyWhenIdle([PANEL]);
    await check(two, mesh, relay, { every: EVERY });
    await settle();
    expect(told).toHaveLength(1);
  });

  it("sends its card once, not at every check, so the relay still takes the one that says a turn runs", async () => {
    const { relay, mesh, two, v } = await world();
    const cards = (): number => relay.sentByClients.filter((t) => t.includes('"t":"card.set"')).length;
    await check(two, mesh, relay, { every: EVERY });
    await shows(v, "standby");
    const sent = cards();
    for (let i = 0; i < 4; i += 1) await check(two, mesh, relay, { every: EVERY });
    expect(cards()).toBe(sent);
    await check(two, mesh, relay, { every: EVERY, busy: true });
    expect(cards()).toBe(sent + 1);
    await shows(v, "busy");
  });

  it("finds its own card on a later page of the relay's cards", async () => {
    const { relay, mesh, two, v } = await world();
    await check(two, mesh, relay, { every: EVERY });
    await shows(v, "standby");
    const cards = (): number => relay.sentByClients.filter((t) => t.includes('"t":"card.set"')).length;
    const sent = cards();
    // The first page ends before it, as with more cards than one page holds.
    let pages = 0;
    relay.toClient = (text) => {
      if (!text.startsWith('{"t":"cards"') || pages++ > 0) return text;
      const f = JSON.parse(text) as { cards: Array<{ from: { sid: string } }> };
      expect(f.cards.map((c) => c.from.sid)).toEqual([v.sid, rowOf(v)!.sid]);
      return JSON.stringify({ ...f, cards: f.cards.slice(0, 1), more: true });
    };
    await check(two, mesh, relay, { every: EVERY });
    relay.toClient = undefined;
    expect(pages).toBe(2);
    expect(cards()).toBe(sent);
  });

  it("sends its card again when the relay's cards never come, without keeping the check open", async () => {
    const { relay, mesh, two } = await world();
    await check(two, mesh, relay, { every: EVERY });
    const cards = (): number => relay.sentByClients.filter((t) => t.includes('"t":"card.set"')).length;
    const sent = cards();
    relay.toClient = (text) => (text.startsWith('{"t":"cards"') ? undefined : text);
    // A check without its list: the short wait is for the cards, and a slow list would fail it too.
    const s = await openSession(two, mesh, relay, { name: "codex-panel", kind: "cli", sessionKey: "cli:codex-panel", poll: { every: EVERY }, answerMs: 200 });
    cleanup.push(() => s.stop());
    await s.settled();
    await cardsSent(s);
    await s.stop();
    relay.toClient = undefined;
    expect(cards()).toBe(sent + 1);
  });

  it("tells nothing with share_cards off", async () => {
    const { relay, mesh, two, v } = await world();
    await new MeshFiles(two.home.meshDir(mesh), FS).updateConfig((c) => ({ ...c, share_cards: false }));
    await check(two, mesh, relay, { every: EVERY });
    await until(() => rowOf(v)?.status === "offline", 5000, "gone again");
    await v.listPeers();
    expect(rowOf(v)!.checkIn).toBeUndefined();
  });

  it("queues what is sent to it and says it is taken at the next check, for one person's command and for an agent", async () => {
    const { relay, mesh, one, two, v } = await world();
    await check(two, mesh, relay, { every: EVERY });
    await shows(v, "standby");
    const out = await v.send(PANEL, "hello");
    expect(out.results).toEqual([{ to: PANEL, status: "queued" }]);
    expect(out.standby).toEqual([{ to: PANEL, every: EVERY }]);
    const note = `${PANEL} is not connected now but checks in about every 15 s: it takes the message at its next check.`;

    const server = new WimMcp({ channel: false, internalTools: true, version: "test", session: sessionOpts(one, mesh, relay, { name: "agent", kind: "claude-code" }) });
    cleanup.push(() => server.close());
    const call = async (name: string, args: Record<string, unknown>) => server.call(name, args, undefined, async () => undefined);
    const text = (r: { content: unknown[] }): string => (r.content as { text: string }[]).map((c) => c.text).join("\n");
    const hello = await call("_internal", { op: "hello", args: { claudeSessionId: "cc-1" } });
    const token = hello.structuredContent!["token"] as string;
    await until(async () => text(await call("peers", {})).includes(`${PANEL}  cli  standby  -`), 5000, "the peers tool");
    const sent = JSON.parse(text(await call("send", { to: PANEL, text: "from an agent" }))) as Record<string, unknown>;
    expect(sent).toMatchObject({ results: [{ to: PANEL, status: "queued" }], standby_note: note });
    expect(sent["standby"]).toBeUndefined();
    expect(JSON.parse(text(await call("_internal", { op: "peers", args: {}, token })))).toMatchObject({ peers: expect.arrayContaining([expect.objectContaining({ address: PANEL, status: "standby" })]) });

    const t = term(one.root, relay);
    expect(await run(t, "peers")).toBe(0);
    expect(said(t)).toContain(`${PANEL}  cli  standby  -`);
    expect(await run(t, "send", PANEL, "from the person")).toBe(0);
    expect(said(t)).toContain(`${PANEL}: queued`);
    expect(said(t)).toContain(`  ${note}`);
    // The same when a running `wim watch` sends it.
    const watch = await MeshSession.open({ ...sessionOpts(one, mesh, relay, { name: "cli", kind: "cli", handover: true, env: { ...FS, pid: LIVE_PID } }), sessionKey: "cli:cli" });
    cleanup.push(() => watch.stop());
    watch.start();
    await watch.ready(5000);
    await until(() => rowOf(watch)?.checkIn !== undefined, 5000, "the watch sees it on standby");
    const handed = term(one.root, relay);
    const sends = (): number => relay.sentByClients.filter((x) => x.startsWith('{"t":"send"') && x.includes(`"sid":"${watch.sid}"`)).length;
    const before = sends();
    const sessions = await listSessions(new MeshFiles(one.home.meshDir(mesh), FS));
    expect(await run(handed, "send", PANEL, "through the watch")).toBe(0);
    // Not from a throwaway session: the watch took it.
    expect(sends()).toBe(before + 1);
    expect(await listSessions(new MeshFiles(one.home.meshDir(mesh), FS))).toEqual(sessions);
    expect(said(handed)).toContain(`  ${note}`);
    expect(await run(t, "peers", "forget", PANEL)).not.toBe(0);
    expect(said(t)).toContain("only an offline session can be forgotten");
  });
});

describe("a command that needs the session while a check holds it", () => {
  it("waits for the check to end, and still says busy when it does not", async () => {
    const { relay, mesh, two } = await world();
    await check(two, mesh, relay, { every: EVERY });
    const meshFiles = new MeshFiles(two.home.meshDir(mesh), FS);
    const files = new SessionFiles(meshFiles, (await listSessions(meshFiles)).at(-1)!, FS);
    // The waker is another process: it holds the session, as it does during a check.
    const waker = { ...FS, pid: LIVE_PID };
    await writePoll(files, { every: EVERY }, Date.now(), waker);
    expect(await claimLock(files.liveLock, waker)).toBe(true);
    const t = term(two.root, relay);
    let done = false;
    const reading = run(t, "inbox", "--as", "codex-panel").finally(() => (done = true));
    await sleep(200);
    expect(done).toBe(false);
    await releaseLock(files.liveLock, waker);
    expect(await reading).toBe(0);

    // A check that ends just as the command asks whether it is one.
    expect(await claimLock(files.liveLock, waker)).toBe(true);
    const read = fs.readFile;
    let looks = 0;
    const spy = vi.spyOn(fs, "readFile").mockImplementation((async (path: PathLike, ...rest: unknown[]) => {
      if (path === files.pollPath) await releaseLock(files.liveLock, waker);
      return (read as (path: PathLike, ...rest: unknown[]) => Promise<unknown>).call(fs, path, ...rest);
    }) as typeof fs.readFile);
    expect(await run(t, "inbox", "--as", "codex-panel")).toBe(0);
    // How often a command asks whether a check holds the session: again and again only while one does.
    spy.mockImplementation((async (path: PathLike, ...rest: unknown[]) => {
      if (path === files.pollPath) looks += 1;
      return (read as (path: PathLike, ...rest: unknown[]) => Promise<unknown>).call(fs, path, ...rest);
    }) as typeof fs.readFile);

    // One that never ends, and a `wim watch`-like holder that checks in no more: busy, as ever.
    expect(await claimLock(files.liveLock, waker)).toBe(true);
    const started = Date.now();
    expect(await run(t, "inbox", "--as", "codex-panel")).toBe(3);
    expect(Date.now() - started).toBeGreaterThanOrEqual(5000);
    expect(looks).toBeGreaterThan(1);
    looks = 0;
    await writePoll(files, { every: EVERY }, Date.now(), FS);
    expect(await run(t, "inbox", "--as", "codex-panel")).toBe(3);
    expect(looks).toBe(1);
    spy.mockRestore();
    await releaseLock(files.liveLock, waker);
  });
});

describe("a command under the panel's name", () => {
  it("takes the session itself once a check ends, not a throwaway one, and only a throwaway one checks in for nobody", async () => {
    const { relay, mesh, two, v } = await world();
    await check(two, mesh, relay, { every: EVERY });
    const meshFiles = new MeshFiles(two.home.meshDir(mesh), FS);
    const sid = (await listSessions(meshFiles)).at(-1)!;
    const files = new SessionFiles(meshFiles, sid, FS);
    const waker = { ...FS, pid: LIVE_PID };
    await writePoll(files, { every: EVERY }, Date.now(), waker);
    expect(await claimLock(files.liveLock, waker)).toBe(true);
    const t = term(two.root, relay);
    const from: string[] = [];
    v.on("item", (i: { kind: string; from?: string }) => void (i.kind === "msg" && from.push(i.from!)));
    const sending = run(t, "send", "viewer@one", "from the turn", "--as", "codex-panel");
    await sleep(200);
    await releaseLock(files.liveLock, waker);
    expect(await sending).toBe(0);
    await until(() => from.length === 1, 5000, "the message");
    expect(from).toEqual([PANEL]);
    expect(await listSessions(meshFiles)).toEqual(expect.arrayContaining([sid]));

    // The waker's own check while a command keeps the name: a throwaway session, which has no check-in file.
    await writePoll(files, { every: EVERY }, Date.now(), FS);
    expect(await claimLock(files.liveLock, waker)).toBe(true);
    const codexHome = await scratch("cxh");
    await fs.writeFile(join(codexHome, "config.toml"), PRIVATE);
    const f = await FakeCodex.start();
    cleanup.push(() => f.stop());
    // Free when the waker looks, taken when its check opens the session.
    await releaseLock(files.liveLock, waker);
    f.threads([{ id: "a", status: "idle" }]);
    const load = SessionFiles.prototype.isLiveElsewhere;
    let looks = 0;
    const spy = vi.spyOn(SessionFiles.prototype, "isLiveElsewhere").mockImplementation(async function (this: SessionFiles) {
      const live = await load.call(this);
      if (this.sid === sid && looks++ === 0) await claimLock(files.liveLock, waker);
      return live;
    });
    const before = new Set(await listSessions(meshFiles));
    const w = term(two.root, relay, { codexSocket: f.path }, { CODEX_HOME: codexHome });
    const running = run(w, "codex", "panel-wake");
    await until(() => said(w).includes("no wake: nothing waiting"), 9000, "the check");
    spy.mockRestore();
    w.stop.abort();
    expect(await running).toBe(0);
    const thrown = (await listSessions(meshFiles)).filter((x) => !before.has(x));
    expect(thrown).toHaveLength(1);
    expect(await pollFile(new SessionFiles(meshFiles, thrown[0]!, FS))).toBeUndefined();
    await releaseLock(files.liveLock, waker);
  });
});

describe("the events process", () => {
  /** `wim events` for a UI on device one: its peer lines about the panel, and its clock. */
  async function ui(relay: RelayHarness, mesh: string, one: TestDevice) {
    let ahead = 0;
    const now = (): number => Date.now() + ahead;
    const lines: Record<string, unknown>[] = [];
    const stop = new AbortController();
    const session = await MeshSession.open({ ...sessionOpts(one, mesh, relay, { name: "vscode", kind: "vscode", now }), handover: true, sessionKey: "events:vscode" });
    const running = runEvents({
      fetch: (async () => Promise.reject(new Error("no network in tests"))) as unknown as typeof fetch,
      session,
      mesh: new MeshFiles(one.home.meshDir(mesh), FS),
      env: FS,
      device: one.device,
      version: "test",
      write: (l) => void lines.push(JSON.parse(l) as Record<string, unknown>),
      input: new PassThrough(),
      signal: stop.signal,
      now,
      pollMs: 20,
      leasePollMs: 40,
    });
    cleanup.push(async () => {
      stop.abort();
      await running;
      await session.stop();
    });
    await until(() => lines.some((l) => l["type"] === "snapshot"), 5000, "the first snapshot");
    await cardsSent(session);
    const rows = (): Record<string, unknown>[] => lines.filter((l) => l["type"] === "peer" && l["address"] === PANEL);
    return { rows, last: () => rows().at(-1), skip: (ms: number) => void (ahead += ms) };
  }

  it("says how a session checks in beside the relay's status, and withdraws it by its own timer, connected or not", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const e = await ui(relay, mesh, devices[0]!);
    await check(devices[1]!, mesh, relay, { every: EVERY });
    await until(() => (e.last()?.["check_in"] as { state?: string } | undefined)?.state === "standby", 5000, "standby");
    expect(e.last()).toMatchObject({ status: "offline", check_in: { state: "standby", every: EVERY, last: expect.any(Number) } });
    // Between two checks: never a row that is offline with no check-in, so the UI never moves it.
    const from = e.rows().length;
    e.skip(EVERY);
    await check(devices[1]!, mesh, relay, { every: EVERY });
    await until(() => e.rows().length >= from + 2 && e.last()!["status"] === "offline", 5000, "the second check");
    expect(e.rows().slice(from).filter((r) => r["status"] === "offline" && r["check_in"] === undefined)).toEqual([]);

    // Nothing more arrives: the process says so itself, once, also with the relay gone.
    relay.down = true;
    relay.dropAll();
    e.skip(INTERVALS * EVERY + 1000);
    await until(() => e.last()!["check_in"] === undefined, 5000, "withdrawn");
    expect(e.last()).toMatchObject({ status: "offline" });
    const after = e.rows().length;
    await sleep(100);
    expect(e.rows()).toHaveLength(after);
  });

  it("withdraws it while the histories of the local sessions cannot be read", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const e = await ui(relay, mesh, devices[0]!);
    await check(devices[1]!, mesh, relay, { every: EVERY });
    await until(() => (e.last()?.["check_in"] as { state?: string } | undefined)?.state === "standby", 5000, "standby");
    const dir = new MeshFiles(devices[0]!.home.meshDir(mesh), FS).sessionsDir;
    const real = fs.readdir;
    let failed = 0;
    const spy = vi.spyOn(fs, "readdir").mockImplementation(((path: PathLike, ...rest: unknown[]) => {
      if (path !== dir) return (real as (path: PathLike, ...rest: unknown[]) => Promise<unknown>).call(fs, path, ...rest);
      failed++;
      return Promise.reject(Object.assign(new Error("EACCES"), { code: "EACCES" }));
    }) as typeof fs.readdir);
    cleanup.push(async () => spy.mockRestore());
    await until(() => failed > 0, 5000, "a pass that cannot read the sessions");
    e.skip(INTERVALS * EVERY + 1000);
    await until(() => e.last()!["check_in"] === undefined, 5000, "withdrawn");
    expect(e.last()).toMatchObject({ status: "offline" });
  });

  it("sends no row for a session forgotten just as it stops checking in, only that it is gone", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    let hidden: Forgotten[] = [];
    const read = vi.spyOn(ForgottenList.prototype, "read").mockImplementation(async () => hidden);
    cleanup.push(async () => read.mockRestore());
    const e = await ui(relay, mesh, devices[0]!);
    await check(devices[1]!, mesh, relay, { every: EVERY });
    await until(() => (e.last()?.["check_in"] as { state?: string } | undefined)?.state === "standby", 5000, "standby");
    const from = e.rows().length;
    // Both between two passes: nothing is awaited here.
    hidden = [{ address: PANEL, since: Date.now() + HOUR, at: Date.now() }];
    e.skip(INTERVALS * EVERY + 1000);
    await until(() => e.rows().length > from, 5000, "the row to go");
    expect(e.rows().slice(from)).toEqual([expect.objectContaining({ address: PANEL, removed: true })]);
  });
});
