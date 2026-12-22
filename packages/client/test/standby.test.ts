// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// Standby (standby.ts, SPEC section 17): a session that connects for a moment at a regular interval
// says so in its card, and each viewer works out by its own clock whether it still checks in.

import { promises as fs, type PathLike } from "node:fs";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ulid, type Poll } from "@worldinmotion/protocol";
import { MeshSession, type SessionOptions } from "../src/client.ts";
import { runEvents } from "../src/events.ts";
import { deviceToForget, sessionToForget } from "../src/forgotten.ts";
import { claimLock, releaseLock } from "../src/fsx.ts";
import { WimMcp } from "../src/mcp.ts";
import { MeshFiles } from "../src/mesh.ts";
import { probeRows, probeTargets } from "../src/ping.ts";
import { peerLine } from "../src/render.ts";
import { listSessions, SessionFiles } from "../src/session.ts";
import { checkIn, checkingIn, EVERY_MAX_MS, EVERY_MIN_MS, everyText, INTERVALS, openPoll, pollFile, pollNow, presenceOf, writePoll } from "../src/standby.ts";
import { cardsSent, FS, LIVE_PID, makeMesh, openSession, RelayHarness, run, said, scratch, sessionOpts, sleep, term, until, type TestDevice } from "./helpers.ts";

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
    expect(await openPoll(f, { every: EVERY }, T, FS)).toBe(false);
    expect(await openPoll(f, { every: EVERY, busy: true }, T, FS)).toBe(false);
    // The first check after it, and again while no check got through to say it.
    expect(await openPoll(f, { every: EVERY }, T, FS)).toBe(true);
    expect(await openPoll(f, { every: EVERY }, T, FS)).toBe(true);
    expect(pollNow(await pollFile(f), T)).toEqual({ every: EVERY });
    // Another turn first: that one is not over.
    expect(await openPoll(f, { every: EVERY, busy: true }, T, FS)).toBe(false);
    await writePoll(f, { every: EVERY }, T, FS);
    expect(await openPoll(f, { every: EVERY }, T, FS)).toBe(false);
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
    const o = (v as unknown as { o: SessionOptions }).o;
    const load = o.mesh.loadConfig.bind(o.mesh);
    o.mesh.loadConfig = async () => {
      relay.inject(mesh, JSON.stringify({ t: "peers", peers: [] }));
      await until(() => rowOf(v) === undefined, 3000, "the newer list");
      return load();
    };
    const row = (await v.listPeers()).find((p) => p.address === PANEL);
    o.mesh.loadConfig = load;
    expect(row).toMatchObject({ status: "offline" });
    expect(row!.checkIn).toBeUndefined();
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
    // Reconnected, every row is read anew.
    relay.dropAll();
    await until(() => v.link?.isOpen !== true, 5000, "disconnected");
    await until(() => v.link?.isOpen === true, 5000, "reconnected");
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

  it("is idle once the turn is over, for a command that stays open past it, with no turn mark to read", async () => {
    let ahead = 0;
    const { relay, mesh, two, v } = await world();
    await check(two, mesh, relay, { every: EVERY, busy: true });
    const s = await openSession(two, mesh, relay, { name: "codex-panel", kind: "cli", sessionKey: "cli:codex-panel", now: () => Date.now() + ahead });
    cleanup.push(() => s.stop());
    await until(() => rowOf(v)?.status === "busy", 5000, "busy");
    ahead = INTERVALS * EVERY + 1000;
    await until(() => rowOf(v)?.status === "idle", 5000, "idle");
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

  it("sends its card again when the relay's cards never come, without keeping the check open", async () => {
    const { relay, mesh, two } = await world();
    await check(two, mesh, relay, { every: EVERY });
    const cards = (): number => relay.sentByClients.filter((t) => t.includes('"t":"card.set"')).length;
    const sent = cards();
    relay.toClient = (text) => (text.startsWith('{"t":"cards"') ? undefined : text);
    await check(two, mesh, relay, { every: EVERY }, { answerMs: 200 });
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
    const spy = vi.spyOn(fs, "readFile").mockImplementation((async (path: PathLike, ...rest: unknown[]) => {
      if (path === files.pollPath) await releaseLock(files.liveLock, waker);
      return (read as (path: PathLike, ...rest: unknown[]) => Promise<unknown>).call(fs, path, ...rest);
    }) as typeof fs.readFile);
    expect(await run(t, "inbox", "--as", "codex-panel")).toBe(0);
    spy.mockRestore();

    // One that never ends, and a `wim watch`-like holder that checks in no more: busy, as ever.
    expect(await claimLock(files.liveLock, waker)).toBe(true);
    const started = Date.now();
    expect(await run(t, "inbox", "--as", "codex-panel")).toBe(3);
    expect(Date.now() - started).toBeGreaterThanOrEqual(5000);
    await writePoll(files, { every: EVERY }, Date.now(), FS);
    expect(await run(t, "inbox", "--as", "codex-panel")).toBe(3);
    expect(Date.now() - started).toBeLessThan(9000);
    await releaseLock(files.liveLock, waker);
  }, 20_000);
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
});
