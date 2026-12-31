// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// The client a session runs, from its peer card (SPEC section 17, `client`): read and shown, sent by
// no command of this release, and used for nothing but a listing.

import type { Peer } from "@worldinmotion/protocol";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import type { MeshSession, PeerRow } from "../src/client.ts";
import { sameCard } from "../src/cards.ts";
import { runEvents } from "../src/events.ts";
import { WimMcp } from "../src/mcp.ts";
import { probeReport, probeRows, probeTargets } from "../src/ping.ts";
import { isStalePeer, peerLine } from "../src/render.ts";
import { MeshFiles } from "../src/mesh.ts";
import { cardsSent, FS, makeMesh, openSession, RelayHarness, run, said, sessionOpts, term, until } from "./helpers.ts";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f().catch(() => undefined);
});

const CLIENT = { name: "cli", version: "2.4.0" };
const row = (over: Partial<Peer> = {}): Peer => ({ address: "a@one", sid: "01K700000000000000000005F1", kind: "cli", status: "idle", since: 1, rooms: [], ...over }) as Peer;

describe("a peer's client", () => {
  it("is a column of the listing, escaped, and absent for an older client", () => {
    expect(peerLine(row())).toBe("a@one  cli  idle  -");
    expect(peerLine({ ...row(), client: CLIENT })).toBe("a@one  cli  idle  -  client=cli/2.4.0");
    expect(peerLine({ ...row(), card: { branch: "main" }, client: { name: "my cli", version: "1\u202e\n2" } })).toBe("a@one  cli  idle  -  branch=main  client=my_cli/1<U+202E>_2");
  });

  it("is no label: a long-offline session with nothing else in its card is still hidden", () => {
    expect(isStalePeer({ ...row({ status: "offline", since: 0 }), client: CLIENT } as Peer, 2 * 60 * 60_000)).toBe(true);
  });

  it("goes beside each row of a roll call, whatever its state", () => {
    const targets = probeTargets([{ ...row(), client: CLIENT }, row({ address: "b@two" }), { ...row({ address: "c@three", status: "offline" }), client: { name: "vs\u202ecode", version: "2.5.0" } }]);
    const rows = probeRows(targets, [{ to: "a@one", status: "routed", ms: 12 }, { to: "b@two", status: "routed" }], "me@x", 1000);
    expect(rows.map((r) => r.client)).toEqual([CLIENT, undefined, { name: "vs\u202ecode", version: "2.5.0" }]);
    const lines = probeReport(rows, "me@x", 1000);
    expect(lines[1]).toBe("  a@one    answered  12 ms  client=cli/2.4.0");
    expect(lines[2]).toBe("  b@two    silent    did not answer within 1 s");
    expect(lines[3]).toMatch(/\(not asked\) {2}client=vs<U\+202E>code\/2\.5\.0$/);
  });

  it("makes a card another card", () => {
    expect(sameCard({ client: CLIENT }, { client: { ...CLIENT } })).toBe(true);
    expect(sameCard({ client: CLIENT }, {})).toBe(false);
    expect(sameCard({ client: CLIENT }, { client: { ...CLIENT, version: "2.4.1" } })).toBe(false);
    expect(sameCard({ client: CLIENT }, { client: { ...CLIENT, name: "vscode" } })).toBe(false);
  });

  it("reaches listings from a session told to send it, agents only from trusted devices, and none from one that shares nothing", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two", "three"]);
    const [one, two, three] = devices as [(typeof devices)[0], (typeof devices)[0], (typeof devices)[0]];
    await new MeshFiles(one.home.meshDir(mesh), FS).updateConfig((c) => ({ ...c, policy: { ...c.policy, [three.device.id]: "hold" } }));
    const me = await openSession(one, mesh, relay, { name: "me" });
    await cardsSent(me);
    const plain = await openSession(two, mesh, relay, { name: "plain" });
    const told = await openSession(two, mesh, relay, { name: "told", client: CLIENT });
    const held = await openSession(three, mesh, relay, { name: "held", client: CLIENT });
    await cardsSent(plain, told, held);
    const clients = async (forPane: boolean) => Object.fromEntries((await me.listPeers({ forPane })).map((p) => [p.address, p.client]));
    await until(async () => (await clients(true))["held@three"] !== undefined && (await clients(true))["told@two"] !== undefined, 5000, "both cards read");
    expect(await clients(true)).toEqual({ "plain@two": undefined, "told@two": CLIENT, "held@three": CLIENT });
    expect(await clients(false)).toEqual({ "plain@two": undefined, "told@two": CLIENT, "held@three": undefined });
    expect(me.knownPeers().find((p) => p.address === "told@two")).toMatchObject({ client: CLIENT });
    expect(me.knownPeers().find((p) => p.address === "told@two")!.card).toBeUndefined();

    const t = term(one.root, relay);
    expect(await run(t, "peers", "--as", "looker")).toBe(0);
    expect(said(t)).toContain("told@two  mcp  idle  -  client=cli/2.4.0");
    expect(said(t)).toMatch(/plain@two {2}\S+ {2}idle {2}-$/m);

    await new MeshFiles(two.home.meshDir(mesh), FS).updateConfig((c) => ({ ...c, share_cards: false }));
    const quiet = await openSession(two, mesh, relay, { name: "quiet", client: CLIENT });
    await cardsSent(quiet);
    await me.settled();
    expect((await clients(true))["quiet@two"]).toBeUndefined();
  });

  it("is in the events row and in what the plugin reads, escaped there", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const lines: string[] = [];
    const s = await openSession(devices[0]!, mesh, relay, { name: "viewer" });
    await cardsSent(s);
    const told = await openSession(devices[1]!, mesh, relay, { name: "told", client: { name: "vs code", version: "2.4\u202e" } });
    await cardsSent(told);
    await until(() => s.knownPeers().some((p) => p.client !== undefined), 5000, "the card read");
    const input = new PassThrough();
    const stop = new AbortController();
    const done = runEvents({ session: s, mesh: s.mesh, env: FS, device: devices[0]!.device, version: "test", write: (l) => void lines.push(l), input, now: Date.now, signal: stop.signal, pollMs: 20, leasePollMs: 40, fetch: (async () => Promise.reject(new Error("no network in tests"))) as typeof fetch });
    const rows = () => lines.map((l) => JSON.parse(l) as { type: string; sessions?: Array<Record<string, unknown>> }).find((e) => e.type === "snapshot")?.sessions;
    await until(() => rows() !== undefined, 5000, "a snapshot");
    expect(rows()!.find((p) => p["address"] === "told@two")).toMatchObject({ client: { name: "vs code", version: "2.4\u202e" } });
    expect(rows()!.find((p) => p["address"] === "told@two")).not.toHaveProperty("card");
    input.end();
    await done;

    stop.abort();
    await done;

    const server = new WimMcp({ channel: false, internalTools: true, version: "test", session: sessionOpts(devices[0]!, mesh, relay, { name: "agent" }) });
    const call = (args: Record<string, unknown>) => server.call("_internal", args, undefined, async () => undefined);
    const token = (await call({ op: "hello", args: { claudeSessionId: "cc-1" } })).structuredContent!["token"] as string;
    const peers = async () => (await call({ op: "peers", args: {}, token })).structuredContent!["peers"] as Array<Record<string, unknown>>;
    await until(async () => (await peers()).some((p) => p["client"] !== undefined), 5000, "the plugin's list");
    expect((await peers()).find((p) => p["address"] === "told@two")!["client"]).toEqual({ name: "vs code", version: "2.4<U+202E>" });
    await server.close();
  });

  /** What the session keeps of peers' cards, by device id and sid. */
  const kept = (s: MeshSession) => (["cards", "polls", "clients"] as const).map((m) => [...(s as unknown as Record<string, Map<string, unknown>>)[m]!.keys()]);

  it("keeps nothing of a session that ended, and keeps a session at the same address apart by its sid", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const me = await openSession(devices[0]!, mesh, relay, { name: "me" });
    cleanup.push(() => me.stop());
    await cardsSent(me);
    const full = { name: "short", cwd: devices[1]!.root, poll: { every: 15_000 }, client: CLIENT };
    const first = await openSession(devices[1]!, mesh, relay, full);
    const key = (s: MeshSession): string => `${devices[1]!.device.id}/${s.sid}`;
    await until(() => kept(me).every((k) => k.includes(key(first))), 5000, "all three of the first");
    const old = key(first);
    await first.stop({ ended: true });
    await until(() => kept(me).every((k) => !k.includes(old)), 5000, "nothing of the ended session");

    const second = await openSession(devices[1]!, mesh, relay, { ...full, client: { name: "cli", version: "2.5.0" } });
    cleanup.push(() => second.stop());
    expect(second.address).toBe("short@two");
    expect(key(second)).not.toBe(old);
    await until(() => kept(me).every((k) => k.includes(key(second))), 5000, "all three of the second");
    // A list with other sessions in it takes nothing from those it names.
    const third = await openSession(devices[1]!, mesh, relay, { name: "third" });
    cleanup.push(() => third.stop());
    await me.listPeers();
    expect(kept(me).every((k) => k.includes(key(second)) && !k.includes(old))).toBe(true);
    expect(me.knownPeers().find((p) => p.address === "short@two")?.client).toEqual({ name: "cli", version: "2.5.0" });
  });

  it("drops what a card says that is still being opened when its session ends", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const me = await openSession(devices[0]!, mesh, relay, { name: "me" });
    cleanup.push(() => me.stop());
    await cardsSent(me);
    const proto = me as unknown as { openFresh: (...a: unknown[]) => Promise<unknown> };
    const open = proto.openFresh.bind(me);
    let go!: () => void;
    const gate = new Promise<void>((resolve) => (go = resolve));
    let opening = 0;
    let opened = 0;
    proto.openFresh = async (...a) => {
      opening++;
      await gate;
      return open(...a).finally(() => opened++);
    };
    const short = await openSession(devices[1]!, mesh, relay, { name: "short", client: CLIENT });
    await until(() => opening === 1, 5000, "its card on the way");
    await short.stop({ ended: true });
    await until(() => !me.knownPeers().some((p) => p.address === "short@two"), 5000, "its row gone");
    go();
    await me.listPeers();
    expect(opened).toBe(1);
    expect(kept(me).flat().filter((k) => k.startsWith(devices[1]!.device.id))).toEqual([]);
  });

  it("is in the first listing although its page of cards comes after the list, and a page that never comes only delays it", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const early = await openSession(devices[0]!, mesh, relay, { name: "early" });
    await cardsSent(early);
    const told = [await openSession(devices[1]!, mesh, relay, { name: "a", client: CLIENT }), await openSession(devices[1]!, mesh, relay, { name: "b", client: CLIENT })];
    await cardsSent(...told);
    cleanup.push(() => early.stop(), ...told.map((s) => () => s.stop()));
    for (const comes of [true, false]) {
      let rest: string | undefined;
      let listed = 0;
      let pages = 0;
      relay.toClient = (text) => {
        if (text.startsWith('{"t":"peers"')) listed++;
        if (!text.startsWith('{"t":"cards"')) return text;
        // The first page holds one card; the relay's answer to the ask for the next is held back.
        if (++pages === 1) return JSON.stringify({ t: "cards", cards: (JSON.parse(text) as { cards: unknown[] }).cards.slice(0, 1), more: true });
        rest = text;
        return undefined;
      };
      const me = await openSession(devices[0]!, mesh, relay, { name: "me", answerMs: comes ? 4000 : 30 });
      cleanup.push(() => me.stop());
      const before = listed;
      const listing = me.listPeers();
      await until(() => listed > before && rest !== undefined, 5000, "the list");
      for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
      relay.toClient = undefined;
      if (comes) relay.inject(mesh, rest!);
      const clients = (await listing).filter((p) => p.address === "a@two" || p.address === "b@two").map((p) => p.client);
      expect(clients.filter((c) => c !== undefined).length === 2).toBe(comes);
    }
  });

  it("does not hold up a listing when a card is still being opened after the time an answer may take", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const me = await openSession(devices[0]!, mesh, relay, { name: "me", answerMs: 50 });
    cleanup.push(() => me.stop());
    await cardsSent(me);
    const inner = me as unknown as { openFresh: (...a: unknown[]) => Promise<unknown> };
    const open = inner.openFresh.bind(me);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let opening = 0;
    inner.openFresh = async (...a) => {
      opening++;
      await held;
      return open(...a);
    };
    const told = await openSession(devices[1]!, mesh, relay, { name: "told", client: CLIENT });
    cleanup.push(() => told.stop());
    await until(() => opening > 0, 5000, "its card on the way");
    let listed: PeerRow[] | undefined;
    const listing = me.listPeers().then((rows) => (listed = rows));
    try {
      await until(() => listed !== undefined, 2000, "the listing, with the card still held");
      expect(listed!.map((p) => [p.address, p.client])).toEqual([["told@two", undefined]]);
    } finally {
      release();
      await listing;
    }
    await until(() => me.knownPeers().some((p) => p.client !== undefined), 5000, "the card, once opened");
  });
});
