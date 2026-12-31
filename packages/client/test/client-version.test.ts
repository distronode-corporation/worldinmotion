// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// The client a session runs, from its peer card (SPEC section 17, `client`): read and shown, sent by
// no command of this release, and used for nothing but a listing.

import type { Peer } from "@worldinmotion/protocol";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { sameCard } from "../src/cards.ts";
import { runEvents } from "../src/events.ts";
import { WimMcp } from "../src/mcp.ts";
import { probeReport, probeRows, probeTargets } from "../src/ping.ts";
import { isStalePeer, peerLine } from "../src/render.ts";
import { MeshFiles } from "../src/mesh.ts";
import { cardsSent, FS, makeMesh, openSession, RelayHarness, run, said, sessionOpts, term, until } from "./helpers.ts";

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
});
