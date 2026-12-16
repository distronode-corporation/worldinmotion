// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// `wim ping` (SPEC section 12): the receiving client answers a ping itself with a pong, never an
// agent; nothing is spooled, kept in history or receipted; refused devices get no answer and the
// budget bounds how many pongs a device can draw.

import { promises as fs } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { ClientError, MeshSession } from "../src/client.ts";
import { MeshFiles, setDevicePolicy } from "../src/mesh.ts";
import { PING, pingReport, PongBudget, PROBE, probeReport, probeRows, probeTargets } from "../src/ping.ts";
import { FS, makeMesh, openSession, RelayHarness, run, said, sleep, term, until, windowOpen } from "./helpers.ts";

const open: MeshSession[] = [];
afterEach(async () => {
  for (const s of open.splice(0)) await s.stop().catch(() => undefined);
});

async function session(...args: Parameters<typeof openSession>): Promise<MeshSession> {
  const s = await openSession(...args);
  open.push(s);
  return s;
}

/** What the relay saw a device's sessions take: the cursor of each message delivered, and the acks. */
type Acks = { handled(id: string): Promise<void> };

/**
 * Watches the frames between the relay and `device`'s sessions. `handled(id)` resolves once one of
 * them has acked the frame that delivered message `id`: acks follow handling, so it was handled.
 * Wraps whatever toClient and toRelay hooks are set later in the test.
 */
function watchAcks(relay: RelayHarness, device: string): Acks {
  const conns = new Set<string>();
  const cursors = new Map<string, number>();
  let acked = -1;
  const toRelay = relay.toRelay;
  const toClient = relay.toClient;
  relay.toRelay = (text, conn) => {
    const f = JSON.parse(text) as { t: string; device?: string; cursor?: number };
    if (f.t === "auth" && f.device === device) conns.add(conn);
    if (f.t === "ack" && conns.has(conn)) acked = Math.max(acked, f.cursor!);
    return toRelay === undefined ? text : toRelay(text, conn);
  };
  relay.toClient = (text, conn) => {
    if (conns.has(conn) && text.startsWith('{"t":"deliver"')) {
      const f = JSON.parse(text) as { cursor: number; msg: { id: string } };
      cursors.set(f.msg.id, f.cursor);
    }
    return toClient === undefined ? text : toClient(text, conn);
  };
  return { handled: (id) => until(() => cursors.has(id) && acked >= cursors.get(id)!, undefined, `the ack of ${id}`) };
}

/** The send frames clients gave the relay (cards, in `card.set`, are not among them). */
function sendsOf(relay: RelayHarness): string[] {
  return relay.sentByClients.filter((t) => t.startsWith('{"t":"send"'));
}

describe("the pong budget", () => {
  it("answers a fresh ping, and refuses stale ones and floods per device and in total", () => {
    const b = new PongBudget();
    const t = 1_000_000;
    expect(b.allow("d1", t - PING.freshMs - 1, t)).toBe(false);
    for (let i = 0; i < PING.perDevicePerMinute; i++) expect(b.allow("d1", t, t)).toBe(true);
    expect(b.allow("d1", t, t)).toBe(false);
    // A minute later the device has its budget back.
    expect(b.allow("d1", t + 60_000, t + 60_000)).toBe(true);
    // The total over every device.
    const total = new PongBudget();
    for (let i = 0; i < PING.perSessionPerMinute; i++) expect(total.allow(`d${i % 20}`, t, t)).toBe(true);
    expect(total.allow("fresh", t, t)).toBe(false);
  });
});

describe("the roll call rows and reports", () => {
  const T = Date.UTC(2026, 11, 14, 8, 10);
  const targets = [
    { address: "cli@desk", kind: "claude-code", connected: true },
    { address: "agent@desk", connected: true },
    { address: "bot@server", connected: true },
    { address: "docs@server", kind: "cli", connected: false, since: T },
    { address: "x@server", connected: false },
    { address: "ghost@nowhere", connected: true },
    { address: "full@desk", connected: true },
    { address: "me@laptop", connected: true },
  ];
  const asked = [
    { to: "cli@desk", status: "routed", ms: 42 },
    { to: "agent@desk", status: "routed" },
    { to: "bot@server", status: "queued" },
    { to: "ghost@nowhere", status: "unknown" },
    { to: "full@desk", status: "full" },
  ];

  it("classes each session answered, silent or unknown, and says why", () => {
    const rows = probeRows(targets, asked, "me@laptop", 2000);
    expect(rows).toEqual([
      { address: "cli@desk", kind: "claude-code", connected: true, state: "answered", rtt_ms: 42 },
      { address: "agent@desk", connected: true, state: "silent", why: "did not answer within 2 s" },
      { address: "bot@server", connected: true, state: "unknown", why: "the relay holds it for later, so it is not connected now" },
      { address: "docs@server", kind: "cli", connected: false, since: T, state: "unknown", why: "not connected to the relay since 2026-12-14 08:10 UTC (not asked)" },
      { address: "x@server", connected: false, state: "unknown", why: "not connected to the relay (not asked)" },
      { address: "ghost@nowhere", connected: true, state: "unknown", why: "no device in the mesh answers to this address" },
      { address: "full@desk", connected: true, state: "unknown", why: "the relay did not pass the ping on: the session's queue is full (50 messages, or 10 from this device)" },
      { address: "me@laptop", connected: true, state: "unknown", why: "this session" },
    ]);
    // Each refusal the relay can give says the ping was not passed on, and why.
    const refusals = ["ended", "limited", "invalid", "later"];
    expect(probeRows(refusals.map((status) => ({ address: `${status}@desk`, connected: true })), refusals.map((status) => ({ to: `${status}@desk`, status })), "me@laptop", 2000).map((r) => r.why)).toEqual([
      "the session said goodbye, so the relay did not pass the ping on",
      "the relay did not pass the ping on: this device is sending too fast for now",
      "the relay refused the ping as invalid, so it was not passed on",
      "the relay answered later, so the ping was not passed on",
    ]);
    // A relay time no date can show is left out of the reason, and the row still comes.
    expect(probeRows([{ address: "far@desk", connected: false, since: 8_640_000_000_000_001 }], [], "me@laptop", 2000)[0]!.why).toBe("not connected to the relay (not asked)");
    // A session whose device has no prekey, on a device that refuses v0.1 boxes, is not asked.
    expect(probeRows([{ address: "old@v01", connected: true }], [], "me@laptop", 2000, new Set(["old@v01"]))).toEqual([
      { address: "old@v01", connected: true, state: "unknown", why: "its device has no current prekey and this device refuses v0.1 boxes (not asked)" },
    ]);
    // With the relay lost before an answer came, a connected session is unknown, never silent.
    expect(probeRows(targets.slice(0, 1), [{ to: "cli@desk", status: "lost" }], "me@laptop", 2000).map((r) => [r.state, r.why])).toEqual([
      ["unknown", "the connection to the relay was lost before its answer came"],
    ]);
  });

  it("prints a table, a count of each state, and the possible causes of silence; never the word offline", () => {
    const rows = probeRows(targets, asked, "me@laptop", 5000);
    const lines = probeReport(rows, "me@laptop", 5000);
    expect(lines[0]).toBe("Probed from me@laptop, waited 5 s:");
    expect(lines).toContain("  cli@desk       answered  42 ms");
    expect(lines).toContain("  agent@desk     silent    did not answer within 5 s");
    expect(lines).toContain("  docs@server    unknown   not connected to the relay since 2026-12-14 08:10 UTC (not asked)");
    expect(lines.at(-2)).toBe("8 session(s): 1 answered, 1 silent, 6 unknown");
    expect(lines.at(-1)).toBe("A silent session may be busy past its answer budget, refusing this device, or on a client older than ping.");
    expect(probeReport(rows.slice(0, 1), "me@laptop", 5000).at(-1)).toBe("1 session(s): 1 answered, 0 silent, 0 unknown");
    const ping = pingReport(rows, "me@laptop", 5000);
    expect(ping[0]).toBe("Pinged from me@laptop, waited 5 s:");
    expect(ping).toContain("  desk     both directions ok (1 of 3 answered)");
    expect(ping).toContain("  server   no answer");
    for (const text of [...lines, ...ping, JSON.stringify(rows)]) expect(text).not.toMatch(/offline/i);
  });

  it("makes targets from peer rows: connected unless the relay lists the session as not", () => {
    expect(probeTargets([
      { address: "a@one", kind: "cli", status: "idle", since: 1 },
      { address: "b@one", kind: "cli", status: "offline", since: T },
    ])).toEqual([
      { address: "a@one", kind: "cli", connected: true },
      { address: "b@one", kind: "cli", connected: false, since: T },
    ]);
  });
});

describe("ping and pong", () => {
  it("is answered by the client itself: a round trip both ways, nothing spooled, kept or receipted", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"], { trust: false });
    const a = await session(devices[0]!, mesh, relay, { name: "a" });
    const b = await session(devices[1]!, mesh, relay, { name: "b" });
    const b2 = await session(devices[1]!, mesh, relay, { name: "b2" });
    const sibling = await session(devices[0]!, mesh, relay, { name: "a2" });
    const rows = await a.ping(["b@two", "b2@two", "a2@one"], 3000);
    expect(rows.map((r) => [r.to, r.status, typeof r.ms])).toEqual([
      ["b@two", "routed", "number"],
      ["b2@two", "routed", "number"],
      ["a2@one", "routed", "number"],
    ]);
    await sleep(50);
    // Held devices answer too (a ping shows only that a session is online), and nothing reached the agents.
    for (const s of [b, b2, sibling]) {
      expect(await s.spool.unread()).toEqual([]);
      expect(await s.held.list()).toEqual([]);
      expect(await s.history.query({ limit: 10 })).toEqual([]);
    }
    expect(await a.history.query({ limit: 10 })).toEqual([]);
    expect(relay.sentByClients.some((t) => t.includes('"t":"receipt"'))).toBe(false);
    // A ping names sessions only.
    await expect(a.ping("*", 100)).rejects.toThrow(ClientError);
    await expect(a.ping("#room", 100)).rejects.toThrow(/never \* or a room/);
    // An address no roster device answers to is not sent at all.
    const before = sendsOf(relay).length;
    expect(await a.ping("x@nowhere", 100)).toEqual([{ to: "x@nowhere", status: "unknown" }]);
    expect(sendsOf(relay).length).toBe(before);
  }, 20_000);

  /**
   * Proves a session sent no pong to a ping, by events rather than by waiting: once the
   * receiver has acked the ping's frame it has handled it, and a pong it chose to send was then
   * already queued (post() queues before its first await). Its sends go out one at a time, so once
   * a message it sends afterwards has reached the relay, a pong would have reached it first.
   */
  async function noPong(relay: RelayHarness, acks: Acks, receiver: MeshSession, pingId: string): Promise<void> {
    await acks.handled(pingId);
    // Handled, and nothing reached the agent (checked before the message below draws a receipt).
    expect(await receiver.spool.unread()).toEqual([]);
    await receiver.send("a@one", "after the ping");
    expect(sendsOf(relay).filter((t) => t.includes(`"session":"${receiver.address.split("@")[0]}"`))).toHaveLength(1);
  }

  /** Pings with no wait (the call ends once the relay has routed it), and returns the ping's id. */
  async function pingNow(relay: RelayHarness, a: MeshSession, to: string): Promise<string> {
    expect(await a.ping(to, 0)).toEqual([{ to, status: "routed" }]);
    return (JSON.parse(sendsOf(relay).at(-1)!) as { id: string }).id;
  }

  it("gets no pong from a device the person refuses", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"], { trust: false });
    const acks = watchAcks(relay, devices[1]!.device.id);
    const a = await session(devices[0]!, mesh, relay, { name: "a" });
    const b = await session(devices[1]!, mesh, relay, { name: "b" });
    await setDevicePolicy(b.mesh, devices[0]!.device.id, "refuse");
    await noPong(relay, acks, b, await pingNow(relay, a, "b@two"));
  }, 20_000);

  it("gets no pong from an older client, which drops the unknown kind", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "three"], { trust: false });
    const a = await session(devices[0]!, mesh, relay, { name: "a" });
    const c = await session(devices[1]!, mesh, relay, { name: "c" });
    // Here its deliveries never arrive, so nothing it sends can answer the ping.
    relay.toClient = (text) => (text.includes('"t":"deliver"') && text.includes('"to":["c@three"]') ? undefined : text);
    await pingNow(relay, a, "c@three");
    relay.toClient = undefined;
    await c.send("a@one", "after the ping");
    expect(sendsOf(relay).filter((t) => t.includes('"session":"c"'))).toHaveLength(1);
  }, 20_000);

  it("gets no pong for a stale ping: the receiver's clock runs a minute and more ahead", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "three"], { trust: false });
    const acks = watchAcks(relay, devices[1]!.device.id);
    const a = await session(devices[0]!, mesh, relay, { name: "a" });
    const late = await session(devices[1]!, mesh, relay, { name: "late", now: () => Date.now() + PING.freshMs + 1000 });
    await noPong(relay, acks, late, await pingNow(relay, a, "late@three"));
  }, 20_000);

  it("takes only pongs from the sessions it pinged, once each, and logs a pong it could not send", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const a = await session(devices[0]!, mesh, relay, { name: "a" });
    const lines: string[] = [];
    await session(devices[1]!, mesh, relay, { name: "b", answerMs: 100, log: (l) => void lines.push(l) });
    const other = await session(devices[1]!, mesh, relay, { name: "other" });
    const postAs = (s: MeshSession) => (s as unknown as { post: (to: string, text: undefined, o: object) => Promise<unknown> }).post.bind(s);
    // b's pong never reaches the relay.
    relay.toRelay = (text) => (text.startsWith('{"t":"send"') && text.includes('"session":"b"') ? undefined : text);
    // No time budget: the wait ends as soon as the relay has answered. The ping's pong waiter is in
    // place before ping() first awaits, so the pongs are fed to it by hand before the ping is even
    // sent: other's, then other's again and one from third (a session never pinged), both dropped.
    const pinging = a.ping(["b@two", "other@two"], 0);
    const waiters = (a as unknown as { pongWaiters: Map<string, (device: string, session: string) => void> }).pongWaiters;
    const [id, pong] = [...waiters][0]!;
    const two = devices[1]!.device.id;
    pong(two, "other");
    pong(two, "other");
    pong(two, "third");
    const rows = await pinging;
    expect(rows[0]).toEqual({ to: "b@two", status: "routed" });
    expect(rows[1]).toMatchObject({ to: "other@two", status: "routed", ms: expect.any(Number) });
    expect(waiters.has(id)).toBe(false);
    // A pong for no ping at all is dropped too. a handles what arrives in order, so once the
    // message other sends after it is in a's spool, the pong has been handled.
    await postAs(other)("a@one", undefined, { kind: "pong", reply_to: "01K70000000000000000000B02" });
    await other.send("a@one", "after the stray pong");
    await until(async () => (await a.spool.unread()).some((i) => i.rendered.includes("after the stray pong")));
    await until(() => lines.some((l) => l.startsWith("wim: no pong sent to a@one")));
    relay.toRelay = undefined;
  }, 20_000);
});

describe("wim ping", () => {
  it("pings every live session, or the ones named, and prints the report", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const b = await session(devices[1]!, mesh, relay, { name: "b" });
    const t = term(devices[0]!.root, relay);
    expect(await run(t, "ping")).toBe(1);
    expect(said(t)).toMatch(/usage: wim ping/);
    expect(await run(t, "ping", "b@two", "--all")).toBe(1);
    expect(await run(t, "ping", "--all", "--timeout", "3s")).toBe(0);
    expect(said(t)).toMatch(/b@two +answered +\d+ ms/);
    expect(said(t)).toMatch(/two +both directions ok \(1 of 1 answered\)/);
    t.out.length = 0;
    // An offline session is listed, not pinged.
    await b.stop();
    open.splice(open.indexOf(b), 1);
    expect(await run(t, "ping", "b@two", "--timeout", "1s")).toBe(1);
    expect(said(t)).toMatch(/b@two +unknown +not connected to the relay since .* UTC \(not asked\)/);
    expect(said(t)).not.toMatch(/offline/);
    t.out.length = 0;
    expect(await run(t, "ping", "--all")).toBe(0);
    expect(said(t)).toMatch(/No other connected sessions to ping/);
    // The wait is 1 to 30 s.
    for (const bad of ["200", "31s"]) {
      expect(await run(t, "ping", "--all", "--timeout", bad)).toBe(1);
      expect(said(t)).toMatch(/--timeout takes 1s to 30s/);
    }
    t.out.length = 0;
    expect(await run(t, "ping", "x@two,*")).toBe(1);
    expect(said(t)).toMatch(/never \* or a room/);
    expect(await run(t, "help", "ping")).toBe(0);
    expect(said(t)).toMatch(/wim ping <address,...> \| --all/);
  }, 30_000);
});

describe("the roll call (wim peers --probe)", () => {
  it("pings the connected sessions in one send, never one that is not connected, and classes each", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two", "three"], { trust: false });
    let now = Date.now();
    // Device three's connections, so its deliveries can be dropped below.
    const three = new Set<string>();
    relay.toRelay = (text, conn) => {
      if (text.startsWith('{"t":"auth"') && text.includes(`"device":"${devices[2]!.device.id}"`)) three.add(conn);
      return text;
    };
    const a = await session(devices[0]!, mesh, relay, { name: "a", now: () => now });
    await session(devices[1]!, mesh, relay, { name: "b" });
    await session(devices[2]!, mesh, relay, { name: "c" });
    relay.toRelay = undefined;
    const gone = await session(devices[1]!, mesh, relay, { name: "gone" });
    await gone.stop();
    open.splice(open.indexOf(gone), 1);
    // c's deliveries never arrive, so it cannot answer: silent.
    relay.toClient = (text, conn) => (three.has(conn) && text.startsWith('{"t":"deliver"') ? undefined : text);
    const peers = (await a.listPeers()).filter((p) => p.address !== a.address);
    const before = sendsOf(relay).length;
    const rows = await a.rollCall(probeTargets(peers), 1000);
    relay.toClient = undefined;
    const sends = sendsOf(relay).slice(before).filter((t) => t.includes('"session":"a"'));
    expect(sends).toHaveLength(1);
    expect(sends[0]).not.toContain("gone@two");
    const by = new Map(rows.map((r) => [r.address, r]));
    expect(by.get("b@two")).toMatchObject({ state: "answered", rtt_ms: expect.any(Number), connected: true });
    expect(by.get("c@three")).toMatchObject({ state: "silent", why: "did not answer within 1 s" });
    expect(by.get("gone@two")).toMatchObject({ state: "unknown", connected: false, why: expect.stringMatching(/^not connected to the relay since .* UTC \(not asked\)$/) });
    // One probe per session every 10 s: refused before anything is sent.
    await expect(a.rollCall(probeTargets(peers), 1000)).rejects.toThrow(`one probe per session every ${PROBE.everyMs / 1000} s: try again in 10 s`);
    expect(sendsOf(relay).slice(before).filter((t) => t.includes('"session":"a"'))).toHaveLength(1);
    now += PROBE.everyMs;
    // Nothing connected to ask: no send at all.
    expect(await a.rollCall(probeTargets(peers.filter((p) => p.address === "gone@two")), 1000)).toMatchObject([{ state: "unknown" }]);
    expect(sendsOf(relay).slice(before).filter((t) => t.includes('"session":"a"'))).toHaveLength(1);
  }, 30_000);

  it("counts a pong shaped as a 1.2.1 client sends it as answered", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const a = await session(devices[0]!, mesh, relay, { name: "a" });
    const old = await session(devices[1]!, mesh, relay, { name: "old" });
    const postAs = (s: MeshSession) => (s as unknown as { post: (to: string, text: undefined, o: object) => Promise<unknown> }).post.bind(s);
    // The answer 1.2.1 gives a ping, and nothing else: a pong naming the ping it answers. The
    // ping and pong kinds and their fields are unchanged since 1.2.1 (packages/protocol).
    let pinged = 0;
    (old as unknown as { probe: (p: { kind: string; id: string }) => Promise<void> }).probe = async (p) => {
      if (p.kind !== "ping") return;
      pinged++;
      await postAs(old)("a@one", undefined, { kind: "pong", reply_to: p.id });
    };
    const rows = await a.rollCall([{ address: "old@two", connected: true }], 3000);
    expect(pinged).toBe(1);
    expect(rows).toEqual([{ address: "old@two", connected: true, state: "answered", rtt_ms: expect.any(Number) }]);
  }, 20_000);

  it("leaves out of the send a session whose device has no prekey, on a device that refuses v0.1 boxes, and asks the rest", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two", "old"]);
    for (const d of devices) await fs.rm(new MeshFiles(d.home.meshDir(mesh), FS).peerPrekeysPath, { force: true });
    // Old publishes no prekey and learns none, as a v0.1 client.
    const oldConns = new Set<string>();
    relay.toRelay = (text, conn) => {
      const f = JSON.parse(text) as { t: string; device?: string };
      if (f.t === "auth" && f.device === devices[2]!.device.id) oldConns.add(conn);
      return oldConns.has(conn) && f.t === "card.set" ? undefined : text;
    };
    relay.toClient = (text, conn) => (oldConns.has(conn) && text.startsWith('{"t":"card') ? undefined : text);
    await session(devices[2]!, mesh, relay, { name: "o", ...(await windowOpen(devices[2]!)) });
    await session(devices[1]!, mesh, relay, { name: "b" });
    // No setting file on one: it refuses v0.1 boxes, as from 1.0.
    const a = await session(devices[0]!, mesh, relay, { name: "a", answerMs: 500 });
    const before = sendsOf(relay).length;
    const rows = await a.rollCall([{ address: "b@two", connected: true }, { address: "o@old", connected: true }], 3000);
    expect(rows).toEqual([
      { address: "b@two", connected: true, state: "answered", rtt_ms: expect.any(Number) },
      { address: "o@old", connected: true, state: "unknown", why: "its device has no current prekey and this device refuses v0.1 boxes (not asked)" },
    ]);
    const sends = sendsOf(relay).slice(before).filter((t) => t.includes('"session":"a"'));
    expect(sends).toHaveLength(1);
    expect(sends[0]).not.toContain("o@old");
    // Pinged directly, such a session's refusal is not a lost relay: it fails the ping.
    await expect(a.ping(["o@old"], 1000)).rejects.toThrow(/prekey/);
    // With the window open on one, old is asked like any other session.
    const opened = await session(devices[0]!, mesh, relay, { name: "a2", answerMs: 500, ...(await windowOpen(devices[0]!)) });
    const again = await opened.rollCall([{ address: "o@old", connected: true }], 1000);
    expect(again[0]!.why ?? "").not.toMatch(/prekey/);
  }, 30_000);

  it("makes every connected session unknown when the relay goes away during the probe", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const a = await session(devices[0]!, mesh, relay, { name: "a", answerMs: 300 });
    await session(devices[1]!, mesh, relay, { name: "b" });
    // The relay never answers the ping's send, so the request times out.
    relay.toRelay = (text) => (text.startsWith('{"t":"send"') && text.includes('"session":"a"') ? undefined : text);
    const rows = await a.rollCall([{ address: "b@two", connected: true }], 1000);
    relay.toRelay = undefined;
    expect(rows).toEqual([{ address: "b@two", connected: true, state: "unknown", why: "the connection to the relay was lost before its answer came" }]);
    // Anything else still fails the probe.
    await expect((await session(devices[0]!, mesh, relay, { name: "a2" })).rollCall([{ address: "*", connected: true }], 1000)).rejects.toThrow(/never \* or a room/);
  }, 20_000);

  it("keeps a pong that came back although the relay's answer to the send never did", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const mine = new Set<string>();
    relay.toRelay = (text, conn) => {
      if (text.startsWith('{"t":"auth"') && text.includes(`"device":"${devices[0]!.device.id}"`)) mine.add(conn);
      return text;
    };
    const a = await session(devices[0]!, mesh, relay, { name: "a", answerMs: 1500 });
    await session(devices[1]!, mesh, relay, { name: "b" });
    relay.toRelay = undefined;
    // The ping is passed on and answered; only the relay's `sent` for it is lost on the way back.
    relay.toClient = (text, conn) => (mine.has(conn) && text.startsWith('{"t":"sent"') ? undefined : text);
    const rows = await a.rollCall([{ address: "b@two", connected: true }], 5000);
    relay.toClient = undefined;
    expect(rows).toEqual([{ address: "b@two", connected: true, state: "answered", rtt_ms: expect.any(Number) }]);
  }, 20_000);

  it("ends the wait when the connection drops after the ping was passed on: no answer then is unknown, not silent", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const mine = new Set<string>();
    const theirs = new Set<string>();
    relay.toRelay = (text, conn) => {
      if (text.startsWith('{"t":"auth"')) (text.includes(`"device":"${devices[0]!.device.id}"`) ? mine : theirs).add(conn);
      return text;
    };
    const a = await session(devices[0]!, mesh, relay, { name: "a" });
    await session(devices[1]!, mesh, relay, { name: "b" });
    relay.toRelay = undefined;
    // b never gets the ping; once the relay says it routed it, a's connection drops.
    relay.toClient = (text, conn) => {
      if (theirs.has(conn) && text.startsWith('{"t":"deliver"')) return undefined;
      if (mine.has(conn) && text.startsWith('{"t":"sent"')) setTimeout(() => a.link!.close(), 20);
      return text;
    };
    const started = Date.now();
    const rows = await a.rollCall([{ address: "b@two", connected: true }], 20_000);
    relay.toClient = undefined;
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(rows).toEqual([{ address: "b@two", connected: true, state: "unknown", why: "the connection to the relay was lost before its answer came" }]);
  }, 30_000);

  it("prints a table or JSON, refuses a wait outside 1 to 30 s, and exits 0 only when every session answered", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    await session(devices[1]!, mesh, relay, { name: "b" });
    const t = term(devices[0]!.root, relay);
    expect(await run(t, "peers", "--probe", "--timeout", "2s")).toBe(0);
    expect(said(t)).toMatch(/^Probed from cli@one, waited 2 s:$/m);
    expect(said(t)).toMatch(/^ {2}b@two {2}answered {2}\d+ ms$/m);
    expect(said(t)).toMatch(/^1 session\(s\): 1 answered, 0 silent, 0 unknown$/m);
    t.out.length = 0;
    // A fresh CLI process is a fresh session, so its throttle starts again.
    const j = term(devices[0]!.root, relay);
    expect(await run(j, "peers", "--probe", "--json")).toBe(0);
    const doc = JSON.parse(j.out.at(-1)!) as { v: number; from: string; timeout_ms: number; rows: Array<Record<string, unknown>> };
    expect(doc).toEqual({ v: 1, from: "cli@one", timeout_ms: PING.waitMs, rows: [{ address: "b@two", kind: expect.any(String), connected: true, state: "answered", rtt_ms: expect.any(Number) }] });
    expect(j.out.join("\n")).not.toMatch(/offline/);
    for (const [args, line] of [
      [["--probe", "--timeout", "500ms"], /--timeout takes 1s to 30s/],
      [["--probe", "--timeout", "31s"], /--timeout takes 1s to 30s/],
      [["--json"], /--timeout and --json go with --probe/],
      [["--timeout", "2s"], /--timeout and --json go with --probe/],
      [["forget", "b@two", "--probe"], /usage: wim peers/],
      [["unforget", "b@two", "--probe"], /usage: wim peers/],
      [["unforget", "b@two", "--json"], /--timeout and --json go with --probe/],
      [["unforget", "b@two", "--timeout", "2s"], /--timeout and --json go with --probe/],
    ] as const) {
      const e = term(devices[0]!.root, relay);
      expect(await run(e, "peers", ...args)).toBe(1);
      expect(said(e)).toMatch(line);
    }
    // --probe is a switch: a value is refused, never read as off.
    const f = term(devices[0]!.root, relay);
    expect(await run(f, "peers", "--probe=false")).toBe(2);
    expect(said(f)).toMatch(/--probe takes no value/);
    // A session that is not connected is unknown, not asked: exit 1.
    const b = open.find((x) => x.address === "b@two")!;
    await b.stop();
    open.splice(open.indexOf(b), 1);
    const u = term(devices[0]!.root, relay);
    expect(await run(u, "peers", "--probe")).toBe(1);
    expect(said(u)).toMatch(/^ {2}b@two {2}unknown {3}not connected to the relay since .* UTC \(not asked\)$/m);
    // Nobody else in the mesh: nothing to probe.
    const soloRelay = new RelayHarness();
    const solo = await makeMesh(soloRelay, ["solo"]);
    const v = term(solo.devices[0]!.root, soloRelay);
    expect(await run(v, "peers", "--probe")).toBe(0);
    expect(said(v)).toMatch(/No other sessions to probe\./);
    expect(await run(t, "help", "peers")).toBe(0);
    expect(said(t)).toMatch(/wim peers \[--all\] \[--probe \[--timeout 5s\] \[--json\]\]/);
  }, 30_000);
});
