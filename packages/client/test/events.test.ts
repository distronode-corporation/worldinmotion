// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { spawn } from "node:child_process";
import { promises as fs, type PathLike } from "node:fs";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { b64u, ulid } from "@worldinmotion/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MeshSession } from "../src/client.ts";
import { relayHost, runEvents, stableJson, TURN_MARKS_MAX } from "../src/events.ts";
import { fsOps, writeAtomic } from "../src/fsx.ts";
import { History } from "../src/history.ts";
import { MeshFiles } from "../src/mesh.ts";
import { saveCiRules, type CiRule } from "../src/cirules.ts";
import type { HeldItem } from "../src/held.ts";
import { processIo, type Proc } from "../src/io.ts";
import { readPauses } from "../src/pauses.ts";
import { cardsSent, FS, makeMesh, openSession, RelayHarness, run, said, scratch, sessionOpts, sleep, term, until, type TestDevice, breakerOf, framedText, OFFLINE } from "./helpers.ts";

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f().catch(() => undefined);
});

type Line = Record<string, unknown> & { type: string };

/**
 * Watches the reads of `dir`: `next` settles once one has failed and everything that failure
 * continues (all promise callbacks, up to the events process's own catch) has run.
 */
function heldReadFails(dir: string): { next: Promise<void> } {
  let failed!: () => void;
  const next = new Promise<void>((resolve) => (failed = resolve));
  const real = fs.readdir;
  const spy = vi.spyOn(fs, "readdir").mockImplementation(((path: PathLike, ...rest: unknown[]) => {
    const read = (real as (path: PathLike, ...rest: unknown[]) => Promise<unknown>).call(fs, path, ...rest);
    if (path === dir) read.catch(() => setImmediate(failed));
    return read;
  }) as typeof fs.readdir);
  cleanup.push(async () => spy.mockRestore());
  return { next };
}

/** Runs the events process for device `d` in-process and collects its lines. */
async function start(d: TestDevice, mesh: string, relay: RelayHarness, extra: { name?: string; answerMs?: number; pollMs?: number; agent?: string } = {}) {
  const lines: Line[] = [];
  const input = new PassThrough();
  const stop = new AbortController();
  const files = new MeshFiles(d.home.meshDir(mesh), FS);
  const session = await MeshSession.open({ ...sessionOpts(d, mesh, relay, { name: extra.name ?? "vscode", kind: "vscode", cwd: d.root, ...(extra.answerMs === undefined ? {} : { answerMs: extra.answerMs }) }), handover: true, sessionKey: "events:vscode" });
  const running = runEvents({ fetch: OFFLINE,
    session,
    mesh: files,
    env: FS,
    device: d.device,
    version: "test",
    write: (l) => void lines.push(JSON.parse(l) as Line),
    input,
    signal: stop.signal,
    now: Date.now,
    pollMs: extra.pollMs ?? 20,
    leasePollMs: 40,
    ...(extra.agent === undefined ? {} : { agent: extra.agent }),
  });
  cleanup.push(async () => {
    stop.abort();
    await running;
    await session.stop();
  });
  let n = 0;
  const request = async (op: string, args?: Record<string, unknown>, ms = 5000): Promise<Line> => {
    const id = `r${++n}`;
    input.write(`${JSON.stringify({ v: 1, id, op, ...(args === undefined ? {} : { args }) })}\n`);
    await until(() => lines.some((l) => l.type === "response" && l["id"] === id), ms, `response ${id}`);
    return lines.find((l) => l.type === "response" && l["id"] === id)!;
  };
  const raw = (text: string): void => void input.write(`${text}\n`);
  const of = (type: string): Line[] => lines.filter((l) => l.type === type);
  await until(() => of("snapshot").length > 0, 5000, "first snapshot");
  return { lines, request, raw, of, session, input, stop, running, files };
}

describe("wim events --json", () => {
  it("gives an agent that runs it no text another session wrote: held, live, or from history", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two", "three"]);
    const sender = await openSession(devices[1]!, mesh, relay, { name: "peer" });
    const stranger = await openSession(devices[2]!, mesh, relay, { name: "stranger" });
    await new MeshFiles(devices[0]!.home.meshDir(mesh), FS).updateConfig((c) => ({ ...c, policy: { ...c.policy, [devices[2]!.device.id]: "hold" } }));
    const inbox = await openSession(devices[0]!, mesh, relay, { name: "inbox" });
    cleanup.push(() => sender.stop(), () => stranger.stop(), () => inbox.stop());
    for (const agent of ["CLAUDECODE", undefined]) {
      const e = await start(devices[0]!, mesh, relay, agent === undefined ? { name: "person" } : { agent });
      const word = `WORDS-${agent ?? "person"}`;
      const file = join(await scratch(word), `${word}.txt`);
      await fs.writeFile(file, "x");
      await sender.send("inbox@one", `live ${word}`);
      await stranger.send("inbox@one", `held ${word}`);
      await sender.sendFile("inbox@one", file);
      await inbox.send("peer@two", `own ${word}`);
      await until(() => e.of("held").length >= 1 && e.of("message").filter((m) => m["dir"] === "in").length >= 2 && e.of("message").some((m) => m["dir"] === "out"));
      await e.request("history", { session: "inbox@one" });
      await e.request("snapshot");
      const all = JSON.stringify(e.lines);
      // What this device sent itself stays.
      expect(all).toContain(`own ${word}`);
      for (const text of [`live ${word}`, `held ${word}`, `${word}.txt`]) expect(all.includes(text), `${agent} ${text}`).toBe(agent === undefined);
      expect(all.includes("(text not shown to an agent)")).toBe(agent !== undefined);
      e.stop.abort();
      await e.running;
      await e.session.stop();
    }
  });

  it("says hello, reports the connection and a snapshot, and answers snapshot requests", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    let ahead = 0;
    const peer = await openSession(devices[1]!, mesh, relay, { name: "peer", cwd: devices[1]!.root, now: () => Date.now() + ahead });
    cleanup.push(() => peer.stop());
    await peer.joinRoom("#ops");
    await peer.acquireLease("deploy", 60_000, false);
    const e = await start(devices[0]!, mesh, relay);
    const [hello] = e.lines;
    expect(hello).toMatchObject({ v: 1, type: "hello", version: "test", device: { name: "one", id: devices[0]!.device.id }, session: "vscode@one", relay: "127.0.0.1:4444", mesh: `${mesh.slice(0, 4)}…` });
    expect(e.of("connection").map((c) => c["state"])).toEqual(["connecting", "open"]);
    const snap = e.of("snapshot")[0]!;
    expect(snap["devices"]).toEqual([
      { name: "one", id: devices[0]!.device.id, role: "admin", policy: "deliver", self: true },
      // Read from the verified roster chain on this device: one signed the roster that added two.
      { name: "two", id: devices[1]!.device.id, role: "member", policy: "deliver", self: false, added_by: "one", added_by_id: devices[0]!.device.id },
    ]);
    expect(snap["sessions"]).toEqual([expect.objectContaining({ address: "peer@two", kind: "mcp", rooms: ["#ops"], local: false })]);
    expect(snap["rooms"]).toEqual([{ name: "#ops", members: ["peer@two"] }]);
    expect(snap["leases"]).toEqual([expect.objectContaining({ name: expect.any(String), holder: "peer@two" })]);
    expect(snap["held"]).toEqual([]);
    const r = await e.request("snapshot");
    expect(r).toMatchObject({ ok: true, result: {} });
    expect(e.of("snapshot").length).toBe(2);
    expect(JSON.stringify(e.lines)).not.toContain(mesh);
    // Leases come and go.
    await peer.releaseLease("deploy");
    await until(() => e.of("lease").some((l) => l["released"] === true));
    await peer.acquireLease("again", 60_000, false);
    await until(() => e.of("lease").some((l) => l["holder"] === "peer@two"));
    // Polls ran meanwhile, and nothing about the devices changed: no device line (the baseline
    // before the first snapshot already carried who added each).
    expect(e.of("device")).toEqual([]);
    // Presence and cards change peer rows. From 1.0 the peer's card has no box for device one until
    // it has one's prekey: it seals the card again once a minute has passed since its last.
    await cardsSent(peer);
    ahead = 61_000;
    await until(() => e.session.knownPeers().some((p) => p.address === "peer@two" && p.card !== undefined), undefined, "the peer's card");
    await fs.writeFile(peer.files.presencePath, "busy");
    await until(() => e.of("peer").some((p) => p["address"] === "peer@two" && p["status"] === "busy" && p["card"] !== undefined));
    // Connection loss and recovery.
    relay.dropAll(1006);
    await until(() => e.of("connection").some((c) => c["state"] === "closed" && c["detail"] === "connection closed (code 1006, dropped)"));
    await until(() => e.of("connection").filter((c) => c["state"] === "open").length === 2);
    await until(() => e.of("snapshot").length === 3);
  });

  it("follows every local session's history as message events, from now on", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const before = await openSession(devices[0]!, mesh, relay, { name: "older" });
    cleanup.push(() => before.stop());
    const peer = await openSession(devices[1]!, mesh, relay, { name: "peer" });
    cleanup.push(() => peer.stop());
    await before.send("peer@two", "from before the start");
    const e = await start(devices[0]!, mesh, relay);
    await sleep(60);
    expect(e.of("message")).toEqual([]);
    await before.send("peer@two", "after the start");
    await until(() => e.of("message").some((m) => m["text"] === "after the start" && m["session"] === "older@one" && m["dir"] === "out"));
    expect(e.of("message").find((m) => m["text"] === "after the start")!["to"]).toEqual(["peer@two"]);
    // A session created after the start is read from its beginning.
    const later = await openSession(devices[0]!, mesh, relay, { name: "later" });
    cleanup.push(() => later.stop());
    await peer.send("later@one", "to the new session");
    await until(() => e.of("message").some((m) => m["text"] === "to the new session" && m["session"] === "later@one" && m["dir"] === "in"));
    // The events process's own sends, with their receipts.
    expect(await e.request("send", { to: "peer@two", text: "a reply", reply_to: ulid() })).toMatchObject({ ok: true });
    const sent = await e.request("send", { to: "peer@two", text: "from the ui", kind: "task" });
    expect(sent).toMatchObject({ ok: true, result: { results: [{ to: "peer@two", status: "routed" }] } });
    const id = (sent["result"] as { id: string }).id;
    await until(() => e.of("message").some((m) => m["id"] === id && m["session"] === "vscode@one" && m["kind"] === "task"));
    await until(async () => (await peer.spool.unread()).some((i) => i.id === id));
    await peer.take((await peer.spool.unread()).find((i) => i.id === id)!.cursor);
    await until(() => e.of("receipt").some((r) => r["id"] === id && r["status"] === "delivered"));
    // A half-written line waits; a rotated (shorter) file is read from its start.
    const f = later.files.historyPath;
    await fs.appendFile(f, JSON.stringify({ dir: "in", peer: "x@two", id: ulid(), kind: "msg", at: 1, text: "half" }).slice(0, 20));
    await sleep(60);
    expect(e.of("message").some((m) => m["text"] === "half")).toBe(false);
    await fs.writeFile(f, `${JSON.stringify({ dir: "in", peer: "x@two", id: ulid(), kind: "msg", at: 2, text: "rotated" })}\nnot json\n`);
    await until(() => e.of("message").some((m) => m["text"] === "rotated"));
  });

  it("reports the relay's expiry notices to this process's session as expired events, metadata only", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one"]);
    const e = await start(devices[0]!, mesh, relay);
    const id = ulid();
    relay.inject(mesh, JSON.stringify({ t: "notice", kind: "expired", role: "sender", to: "b@two", ids: [id], count: 2, bytes: 40, first: 1, last: 2 }));
    relay.inject(mesh, JSON.stringify({ t: "notice", kind: "expired", role: "recipient", from: "ci", count: 1, first: 3, last: 3, extra: "kept out" }));
    await until(() => e.of("expired").length === 2);
    expect(e.of("expired").map(({ v: _v, at: _at, ...rest }) => rest)).toEqual([
      { type: "expired", role: "sender", to: "b@two", ids: [id], count: 2, bytes: 40, first: 1, last: 2 },
      { type: "expired", role: "recipient", from: "ci", count: 1, first: 3, last: 3 },
    ]);
  });

  it("answers history requests across sessions, filtered and paged", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const a = await openSession(devices[0]!, mesh, relay, { name: "a" });
    cleanup.push(() => a.stop());
    const peer = await openSession(devices[1]!, mesh, relay, { name: "peer" });
    cleanup.push(() => peer.stop());
    const ids: string[] = [];
    for (const t of ["m1", "m2", "m3"]) ids.push((await a.send("peer@two", t)).id);
    const e = await start(devices[0]!, mesh, relay);
    await e.request("send", { to: "peer@two", text: "m4" });
    const all = await e.request("history", {});
    expect(((all["result"] as { messages: Array<{ text: string }> }).messages).map((m) => m.text)).toEqual(["m1", "m2", "m3", "m4"]);
    const mine = await e.request("history", { session: "a@one", before: ids[2], limit: 1 });
    expect(((mine["result"] as { messages: Array<{ text: string; session: string }> }).messages)).toEqual([expect.objectContaining({ text: "m2", session: "a@one" })]);
    const byPeer = await e.request("history", { peer: "nobody@x" });
    expect((byPeer["result"] as { messages: unknown[] }).messages).toEqual([]);
    const unknownBefore = await e.request("history", { before: "nope" });
    expect((unknownBefore["result"] as { messages: unknown[] }).messages.length).toBe(4);
  });

  it("shows held items, and approve, refuse, trust, untrust and resume act for the person", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"], { trust: false });
    await new MeshFiles(devices[0]!.home.meshDir(mesh), FS).updateConfig((c) => ({ ...c, breaker: breakerOf({ perPeerPerHour: 1, totalPerHour: 50, pingPong: false, pingPongExchanges: 32 }) }));
    const other = await openSession(devices[0]!, mesh, relay, { name: "other" });
    cleanup.push(() => other.stop());
    const peer = await openSession(devices[1]!, mesh, relay, { name: "peer" });
    cleanup.push(() => peer.stop());
    const e = await start(devices[0]!, mesh, relay);
    // Held by policy, in this process and in another local session.
    const m1 = await peer.send("vscode@one", "please hold");
    const m2 = await peer.send("other@one", "hold elsewhere");
    await until(() => e.of("held").filter((h) => h["op"] === "add").length === 2);
    const added = e.of("held").map((h) => h["item"] as Record<string, unknown>);
    expect(added).toEqual(expect.arrayContaining([expect.objectContaining({ id: m1.id, session: "vscode@one", from: "peer@two", preview: "please hold", reason: "policy" })]));
    expect(JSON.stringify(added)).not.toContain('"text"');
    expect(await e.request("approve", { held: m1.id })).toMatchObject({ ok: true, result: {} });
    // Released while its device is not trusted: its message event is quiet, so no UI wakes a session for it.
    await until(() => e.of("message").some((m) => m["id"] === m1.id && m["dir"] === "in"));
    expect(e.of("message").find((m) => m["id"] === m1.id && m["dir"] === "in")).toMatchObject({ session: "vscode@one", quiet: true });
    expect(await e.request("refuse", { held: m2.id })).toMatchObject({ ok: true });
    await until(() => e.of("held").filter((h) => h["op"] === "remove").length === 2);
    expect(await e.request("approve", { held: ulid() })).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(await e.request("approve", { held: "x" })).toMatchObject({ ok: false, error: { code: "input" } });
    // Trust: a device event and the new policy.
    expect(await e.request("trust", { device: "two" })).toMatchObject({ ok: true, result: { policy: "deliver" } });
    await until(() => e.of("device").some((d) => d["name"] === "two" && d["policy"] === "deliver"));
    expect(await e.request("trust", { device: "two", relayed: true })).toMatchObject({ result: { policy: "deliver-relayed" } });
    expect(await e.request("untrust", { device: "two" })).toMatchObject({ result: { policy: "hold" } });
    expect(await e.request("trust", { device: "ghost" })).toMatchObject({ ok: false, error: { code: "not_found" } });
    // The breaker: this process's own trips with a reason, another session's from its holds.
    await e.request("trust", { device: "two" });
    await new MeshFiles(devices[0]!.home.meshDir(mesh), FS).updateConfig((c) => ({ ...c, policy: { ...c.policy, [devices[1]!.device.id]: "deliver" } }));
    for (const t of ["1", "2"]) await peer.send("vscode@one", t);
    for (const t of ["1", "2", "3"]) await peer.send("other@one", t);
    await until(() => e.of("breaker").some((b) => b["state"] === "tripped" && b["reason"] === "peer"));
    await until(() => e.of("breaker").filter((b) => b["state"] === "tripped").length === 2);
    // Every breaker hold has landed before the resume, so none arrives after it.
    await until(async () => (await other.held.list()).filter((h) => h.reason === "breaker").length === 2);
    // Each breaker row names the session that paused the peer: the trips here, and a snapshot's
    // rows, once per session.
    expect(e.of("breaker").filter((b) => b["state"] === "tripped").map((b) => b["session"]).sort()).toEqual(["other@one", "vscode@one"]);
    await e.request("snapshot");
    const rows = e.of("snapshot").at(-1)!["breakers"] as Array<Record<string, unknown>>;
    expect([...rows].sort((x, y) => String(x["session"]).localeCompare(String(y["session"])))).toEqual([
      expect.objectContaining({ peer: "peer@two", session: "other@one", reason: "peer", at: expect.any(Number) }),
      expect.objectContaining({ peer: "peer@two", session: "vscode@one", reason: "peer", at: expect.any(Number) }),
    ]);
    // Resuming another peer leaves these rows alone.
    expect(await e.request("resume", { peer: "nobody@nowhere" })).toMatchObject({ ok: true, result: { released: 0 } });
    expect(e.of("breaker").some((b) => b["state"] === "resumed")).toBe(false);
    const resumed = await e.request("resume", { peer: "peer@two" });
    expect(resumed).toMatchObject({ ok: true });
    // The other session runs, in this same process: it releases its two itself.
    expect(resumed["result"]).toMatchObject({ released: expect.any(Number), later: 2 });
    await until(async () => (await other.held.list()).every((h) => h.reason !== "breaker"));
    // The resume lifts the pause in both sessions, so each row goes.
    expect(e.of("breaker").filter((b) => b["state"] === "resumed" && b["peer"] === "peer@two").map((b) => b["session"]).sort()).toEqual(["other@one", "vscode@one"]);
    await e.request("snapshot");
    expect(e.of("snapshot").at(-1)!["breakers"]).toEqual([]);
    // A device or policy change made elsewhere shows up too.
    await new MeshFiles(devices[0]!.home.meshDir(mesh), FS).updateConfig((c) => ({ ...c, policy: { ...c.policy, [devices[1]!.device.id]: "refuse" } }));
    await e.session.tick();
    e.session.config = await e.files.loadConfig();
    await until(() => e.of("device").some((d) => d["name"] === "two" && d["policy"] === "refuse"));
  }, 20_000);

  it("marks a local session's next turn a mesh turn (mesh-turn), so what it sends then is derived", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const panel = await openSession(devices[0]!, mesh, relay, { name: "panel" });
    cleanup.push(() => panel.stop());
    const peer = await openSession(devices[1]!, mesh, relay, { name: "peer" });
    cleanup.push(() => peer.stop());
    const e = await start(devices[0]!, mesh, relay);
    // An older client has no such op: it answers `input`, and a UI then starts no turn.
    expect(await e.request("mesh-turn", {})).toMatchObject({ ok: false, error: { code: "input" } });
    expect(await e.request("mesh-turn", { session: "vscode@one" })).toMatchObject({ ok: false, error: { code: "self" } });
    expect(await e.request("mesh-turn", { session: "peer@two" })).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(await e.request("mesh-turn", { session: "nobody@one" })).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(await fs.readFile(panel.files.presencePath, "utf8").catch(() => undefined)).not.toBe("busy-mesh");
    expect(await e.request("mesh-turn", { session: "panel@one" })).toMatchObject({ ok: true, result: { session: "panel@one", token: expect.any(String) } });
    expect(await fs.readFile(panel.files.presencePath, "utf8")).toBe("busy-mesh");
    // In a turn already, a mesh turn or its own: no other is given until its turn end.
    expect(await e.request("mesh-turn", { session: "panel@one" })).toMatchObject({ ok: false, error: { code: "busy" } });
    await fs.writeFile(panel.files.presencePath, "busy");
    expect(await e.request("mesh-turn", { session: "panel@one" })).toMatchObject({ ok: false, error: { code: "busy" } });
    await fs.writeFile(panel.files.presencePath, "busy-mesh");
    const sent = await panel.send("peer@two", "an answer in the woken turn");
    await until(async () => (await new History(peer.files.historyPath, Date.now).query({})).some((m) => m.id === sent.id));
    expect((await new History(peer.files.historyPath, Date.now).query({})).find((m) => m.id === sent.id)).toMatchObject({ derived: true });
    // Renamed after its history was followed: the address in its state now is the one that counts.
    await until(() => e.of("message").some((m) => m["id"] === sent.id && m["session"] === "panel@one"));
    expect(await panel.rename("panel2")).toBe("panel2@one");
    const after = await panel.send("peer@two", "after the rename");
    await until(() => e.of("message").some((m) => m["id"] === after.id));
    expect(e.of("message").find((m) => m["id"] === after.id)!["session"]).toBe("panel2@one");
    expect(await e.request("history", { session: "panel2@one", limit: 1 })).toMatchObject({ result: { messages: [{ id: after.id }] } });
    await fs.writeFile(panel.files.presencePath, "idle 1");
    expect(await e.request("mesh-turn", { session: "panel@one" })).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(await e.request("mesh-turn", { session: "panel2@one" })).toMatchObject({ ok: true, result: { session: "panel2@one" } });
    // A presence file that cannot be written fails the request: the UI then starts no turn.
    await fs.rm(panel.files.presencePath);
    await fs.mkdir(panel.files.presencePath);
    expect(await e.request("mesh-turn", { session: "panel2@one" })).toMatchObject({ ok: false, error: { code: "error" } });
    // A running session whose state is damaged, its copy too, or cannot be read, is none a UI can name.
    const state = await fs.readFile(panel.files.statePath, "utf8");
    await fs.rm(panel.files.copyPath);
    for (const damaged of ["{}", "not json"]) {
      await fs.writeFile(panel.files.statePath, damaged);
      expect(await e.request("mesh-turn", { session: "panel2@one" })).toMatchObject({ ok: false, error: { code: "not_found" } });
    }
    await fs.rm(panel.files.statePath);
    await fs.mkdir(panel.files.statePath);
    expect(await e.request("mesh-turn", { session: "panel2@one" })).toMatchObject({ ok: false, error: { code: "not_found" } });
    await fs.rmdir(panel.files.statePath);
    await fs.writeFile(panel.files.statePath, state);
    // A session no process runs takes no turn.
    await panel.stop();
    expect(await e.request("mesh-turn", { session: "panel2@one" })).toMatchObject({ ok: false, error: { code: "not_found" } });
  });

  it("takes back only the mark mesh-turn made (mesh-turn-release), never one another writer put there (#391)", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const panel = await openSession(devices[0]!, mesh, relay, { name: "panel" });
    cleanup.push(() => panel.stop());
    const e = await start(devices[0]!, mesh, relay);
    const path = panel.files.presencePath;
    const presence = () => fs.readFile(path, "utf8");
    const mark = async (): Promise<string> => ((await e.request("mesh-turn", { session: "panel@one" }))["result"] as { token: string }).token;
    const release = async (token: string) => (await e.request("mesh-turn-release", { token }))["result"];
    // Its own mark: the session reads idle, once, and may be marked again.
    await fs.writeFile(path, "idle 1");
    const own = await mark();
    expect(await release(own)).toEqual({ released: true });
    expect((await presence()).trim()).toBe("idle 1");
    expect(await release(own)).toEqual({ released: false });
    // Another writer's mark since, in the same bytes an older client or the plugin writes, in place
    // or by a rename: it stays, whichever way it was written.
    for (const write of [() => fs.writeFile(path, "busy-mesh"), () => writeAtomic(path, "busy-mesh", FS)]) {
      const token = await mark();
      await sleep(20);
      await write();
      expect(await release(token)).toEqual({ released: false });
      expect(await presence()).toBe("busy-mesh");
      await fs.writeFile(path, "idle 1");
    }
    // The turn started, or ended, or the file went.
    const started = await mark();
    await fs.writeFile(path, "busy");
    expect(await release(started)).toEqual({ released: false });
    expect(await presence()).toBe("busy");
    await fs.writeFile(path, "idle 1");
    const gone = await mark();
    await fs.rm(path);
    expect(await release(gone)).toEqual({ released: false });
    // A token this process never gave, or gave too long ago to keep.
    expect(await release("nope")).toEqual({ released: false });
    expect(await e.request("mesh-turn-release", {})).toMatchObject({ ok: false, error: { code: "input" } });
    const oldest = await mark();
    for (let i = 0; i < TURN_MARKS_MAX; i++) {
      await fs.writeFile(path, "idle 1");
      await mark();
    }
    expect(await release(oldest)).toEqual({ released: false });
    expect(await presence()).toBe("busy-mesh");
  });

  it("refuses bad requests and secrets, checks file paths, and ends when stdin closes", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one"]);
    const e = await start(devices[0]!, mesh, relay);
    const before = e.of("response").length;
    e.raw("not json");
    e.raw("");
    e.raw(JSON.stringify({ v: 2, id: "vv", op: "snapshot" }));
    e.raw(JSON.stringify({ v: 2, op: "snapshot" }));
    await until(() => e.of("response").length === before + 3);
    const bad = e.of("response").slice(before);
    expect(bad.map((r) => (r["error"] as { code: string }).code)).toEqual(["input", "input", "input"]);
    expect(bad[1]!["id"]).toBe("vv");
    expect(bad[0]!["id"]).toBeUndefined();
    expect(await e.request("dance")).toMatchObject({ ok: false, error: { code: "input", message: "unknown op dance" } });
    expect(await e.request("send", { to: 5 })).toMatchObject({ ok: false, error: { code: "input" } });
    expect(await e.request("send", { to: "vscode@one", text: `sk-ant-${"x".repeat(40)}` })).toMatchObject({ ok: false, error: { code: "refused" } });
    expect(await e.request("send", { to: "Not An Address", text: "x" })).toMatchObject({ ok: false, error: { code: "input" } });
    expect(await e.request("send", { to: "vscode@one", text: "x", allow_secret: true })).toMatchObject({ ok: true });
    expect(await e.request("send_file", { to: "vscode@one", path: "relative.txt" })).toMatchObject({ ok: false, error: { code: "input" } });
    const dir = await scratch("ev-file");
    await fs.writeFile(join(dir, "n.txt"), "note");
    expect(await e.request("send_file", { to: "vscode@one", path: join(dir, "n.txt") })).toMatchObject({ ok: true });
    expect(await e.request("send_file", { to: "vscode@one", path: join(dir, "missing.txt") })).toMatchObject({ ok: false, error: { code: "not_found" } });
    relay.down = true;
    relay.dropAll();
    await until(() => e.of("connection").some((c) => c["state"] === "closed" && String(c["detail"]).startsWith("connection")));
    const offline = await e.request("snapshot");
    expect(offline).toMatchObject({ ok: true });
    const lastSnap = e.of("snapshot").at(-1)!;
    expect(lastSnap["leases"]).toEqual([]);
    const sendOffline = await e.request("send", { to: "vscode@one", text: "x" });
    expect(sendOffline).toMatchObject({ ok: false, error: { code: "error" } });
    e.input.end();
    await e.running;
  });

  it("reports a revoked device, a session that ended, and breaker holds that predate the process", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two", "three"]);
    await new MeshFiles(devices[0]!.home.meshDir(mesh), FS).updateConfig((c) => ({ ...c, breaker: breakerOf({ perPeerPerHour: 1, totalPerHour: 50, pingPong: false, pingPongExchanges: 32 }) }));
    const other = await openSession(devices[0]!, mesh, relay, { name: "other" });
    cleanup.push(() => other.stop());
    const peer = await openSession(devices[1]!, mesh, relay, { name: "peer" });
    for (const t of ["1", "2"]) await peer.send("other@one", t);
    await until(async () => (await other.held.list()).length === 1);
    // The session that holds it was run by a client before 0.1.9 (stopped here, so it writes no more).
    await until(async () => (await readPauses(other.files.breakerPath, Date.now())).some((r) => r.told.length === 1));
    await other.stop();
    // A hold written by a client before 0.1.9 has no pause recorded with it.
    const [old] = await other.held.list();
    const { pause: _pause, ...before } = old!;
    await other.held.add(before);
    // and no breaker.json (an older client wrote none).
    await fs.writeFile(other.files.breakerPath, JSON.stringify({ pauses: [], released: {}, lifts: [] }));
    const e = await start(devices[0]!, mesh, relay);
    expect(e.of("snapshot")[0]!["breakers"]).toEqual([expect.objectContaining({ peer: "peer@two" })]);
    expect((e.of("snapshot")[0]!["breakers"] as Array<Record<string, unknown>>)[0]!["reason"]).toBeUndefined();
    await peer.stop({ ended: true });
    await until(() => e.of("peer").some((p) => p["address"] === "peer@two" && p["removed"] === true));
    const { revokeDevice } = await import("../src/admin.ts");
    const admin = await openSession(devices[0]!, mesh, relay, { name: "admin" });
    cleanup.push(() => admin.stop());
    await revokeDevice(admin, "three", Date.now);
    await until(() => e.of("device").some((d) => d["name"] === "three" && d["removed"] === true));
  });

  it("keeps going when the relay stops answering or local state cannot be read", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"], { trust: false });
    const peer = await openSession(devices[1]!, mesh, relay, { name: "peer" });
    cleanup.push(() => peer.stop());
    const e = await start(devices[0]!, mesh, relay, { answerMs: 150 });
    // A held file shows its file details.
    const dir = await scratch("ev-held");
    await fs.writeFile(join(dir, "h.txt"), "held file");
    await peer.sendFile("vscode@one", join(dir, "h.txt"));
    await until(() => e.of("held").some((h) => (h["item"] as { file?: { name: string } }).file?.name === "h.txt"));
    // A session directory without a state file still has its history followed.
    const stray = join(e.files.sessionsDir, ulid());
    await fs.mkdir(stray, { recursive: true });
    await fs.writeFile(join(stray, "history.jsonl"), `${JSON.stringify({ dir: "in", peer: "x@two", id: ulid(), kind: "msg", at: 1, text: "stray" })}\n`);
    await until(() => e.of("message").some((m) => m["text"] === "stray" && m["session"] === "?@one"));
    // The relay stops answering peers and lease lists: snapshots fall back to what is known.
    relay.toRelay = (text) => (text === '{"t":"peers"}' || text === '{"t":"lease.list"}' ? undefined : text);
    expect(await e.request("snapshot")).toMatchObject({ ok: true });
    // Unreadable state fails a pass, not the process: a file where the held directory should be
    // cannot be listed, on any platform.
    const heldDir = join(stray, "held");
    await fs.writeFile(heldDir, "");
    const failed = heldReadFails(heldDir);
    await failed.next;
    await fs.rm(heldDir);
    relay.toRelay = undefined;
    expect(await e.request("snapshot")).toMatchObject({ ok: true });
  });

  // The snapshot after a reconnect fails on the same unreadable state. It must be the only reader
  // of held/ meanwhile, so this process polls once an hour: then the read that fails is the
  // snapshot's, and the test waits for that failure rather than for a time a slow runner can pass.
  it("survives a snapshot after a reconnect that cannot read local state, and the next one reads it again", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one"]);
    const e = await start(devices[0]!, mesh, relay, { pollMs: 3_600_000 });
    const stray = join(e.files.sessionsDir, ulid());
    await fs.mkdir(stray, { recursive: true });
    const heldDir = join(stray, "held");
    await fs.writeFile(heldDir, "");
    const failed = heldReadFails(heldDir);
    relay.dropAll(1006);
    await until(() => e.of("connection").filter((c) => c["state"] === "open").length === 2);
    await failed.next;
    // The failed snapshot sent nothing, and the process still answers.
    expect(e.of("snapshot").length).toBe(1);
    await fs.rm(heldDir);
    expect(await e.request("snapshot")).toMatchObject({ ok: true });
    expect(e.of("snapshot").length).toBe(2);
  });

  it("returns at once when started with an aborted signal", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one"]);
    const session = await MeshSession.open(sessionOpts(devices[0]!, mesh, relay, { name: "x" }));
    const stop = new AbortController();
    stop.abort();
    await runEvents({ fetch: OFFLINE, session, mesh: new MeshFiles(devices[0]!.home.meshDir(mesh), FS), env: FS, device: devices[0]!.device, version: "t", write: () => undefined, input: new PassThrough(), signal: stop.signal, now: Date.now });
    await session.stop();
  });

  it("runs as a CLI command named vscode, honouring --as and WIM_KIND", async () => {
    const relay = new RelayHarness();
    const { devices } = await makeMesh(relay, ["one"]);
    const t = term(devices[0]!.root, relay);
    expect(await run(t, "events")).toBe(1);
    expect(said(t)).toMatch(/usage: wim events --json/);
    const stdin = new PassThrough();
    const u = term(devices[0]!.root, relay, { stdin }, { WIM_KIND: "editor" });
    const running = run(u, "events", "--json", "--as", "ev-test");
    await until(() => u.out.some((l) => l.includes('"type":"snapshot"')), 5000);
    const hello = JSON.parse(u.out[0]!) as Line;
    expect(hello).toMatchObject({ type: "hello", session: "ev-test@one" });
    stdin.end();
    expect(await running).toBe(0);
    expect(u.err.every((l) => !l.includes("/v1/"))).toBe(true);
    expect(relayHost("wss://relay.example:8443/base")).toBe("relay.example:8443");
    const stdin2 = new PassThrough();
    const v = term(devices[0]!.root, relay, { stdin: stdin2 });
    const plain = run(v, "events", "--json");
    await until(() => v.out.some((l) => l.includes('"type":"snapshot"')), 5000);
    expect(JSON.parse(v.out[0]!)).toMatchObject({ session: "vscode@one" });
    stdin2.end();
    expect(await plain).toBe(0);
  });

  // What a write to a pipe with no reader fails with: EPIPE, or EOF on Windows. Any other failure is
  // not the reader's doing (a file on a full disk), so it is said and the exit code tells.
  it.each([["EPIPE", 0], ["EOF", 0], ["ENOSPC", 1]])("ends once its output refuses a line (%s, exit %i), in a mesh and in none", async (code, exit) => {
    const relay = new RelayHarness();
    const { devices } = await makeMesh(relay, ["one"]);
    for (const root of [devices[0]!.root, join(await scratch(), "wim")]) {
      const lines: string[] = [];
      let gone = false;
      const stdout = new Writable({
        write: (chunk, _enc, done) => {
          if (gone) return done(Object.assign(new Error(`write ${code}`), { code }));
          lines.push(String(chunk));
          done();
        },
      });
      const stdin = new PassThrough();
      const proc: Proc = { stdin, stdout, stderr: new PassThrough(), platform: "linux", pid: 1, ppid: 1, cwd: () => "/", once: () => undefined, on: () => undefined };
      const { out, print, outputError } = processIo(proc, { homedir: () => "/h", hostname: () => "h", kill: () => undefined, wim: () => [] });
      const t = term(root, relay, { stdin, stdout, out, print: print!, outputError: outputError! });
      const running = run(t, "events", "--json");
      await until(() => lines.some((l) => /"type":"(snapshot|setup)"/.test(l)), 5000);
      gone = true;
      const before = lines.length;
      // stdin stays open: only the refused answer says that nobody reads any more.
      stdin.write('{"id":"1","op":"nope"}\n');
      expect(await running).toBe(exit);
      expect(lines.length).toBe(before);
      expect(t.err.filter((l) => l.includes(code))).toEqual(exit === 0 ? [] : [`wim: the output could not be written: write ${code}`]);
    }
  });

  it("tells of a last line that fails after its input closed, in a mesh and in none", async () => {
    const relay = new RelayHarness();
    const { devices } = await makeMesh(relay, ["one"]);
    for (const root of [devices[0]!.root, join(await scratch(), "wim")]) {
      const lines: string[] = [];
      let error: Error | undefined;
      let refuse: (() => void) | undefined;
      const stdin = new PassThrough();
      const t = term(root, relay, {
        stdin,
        outputError: () => error,
        print: (line) => {
          lines.push(line);
          if (!line.includes('"type":"response"')) return Promise.resolve(true);
          return new Promise((resolve) => (refuse = () => ((error = new Error("write ENOSPC")), resolve(false))));
        },
      });
      const running = run(t, "events", "--json");
      await until(() => lines.some((l) => /"type":"(snapshot|setup)"/.test(l)), 5000);
      stdin.end('{"id":"1","op":"nope"}\n');
      await until(() => refuse !== undefined, 5000);
      await sleep(50);
      refuse!();
      expect(await running).toBe(1);
      expect(t.err).toContain("wim: the output could not be written: write ENOSPC");
    }
  });
});

describe("wim watch", () => {
  /**
   * The text of each message among printed lines, from its own place: inside the frame of one that
   * waited, or at the end of the line of one that came live. A line also holds random ids, which
   * can hold any short word.
   */
  const textsOf = (lines: string[]): string[] => lines.flatMap((l) => framedText(l) ?? /^\S+ <- \S+ msg: (.*)$/.exec(l)?.[1] ?? []);

  it.each([["EPIPE", 0], ["ENOSPC", 1]])("ends once its output refuses a line (%s, exit %i), and the message stays unread", async (code, exit) => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const a = await openSession(devices[0]!, mesh, relay, { name: "a" });
    cleanup.push(() => a.stop());
    const lines: string[] = [];
    let gone = false;
    const stdout = new Writable({
      write: (chunk, _enc, done) => {
        if (gone) return done(Object.assign(new Error(`write ${code}`), { code }));
        lines.push(String(chunk));
        done();
      },
    });
    const proc: Proc = { stdin: new PassThrough(), stdout, stderr: new PassThrough(), platform: "linux", pid: 1, ppid: 1, cwd: () => "/", once: () => undefined, on: () => undefined };
    const { out, print, outputError } = processIo(proc, { homedir: () => "/h", hostname: () => "h", kill: () => undefined, wim: () => [] });
    const t = term(devices[1]!.root, relay, { stdout, out, print: print!, outputError: outputError! });
    const watching = run(t, "watch", "--as", "reader");
    await until(() => lines.some((l) => l.startsWith("Watching as reader@two")), 5000);
    await a.send("reader@two", "shown");
    await until(() => lines.some((l) => l.includes("shown")), 5000);
    gone = true;
    await a.send("reader@two", "refused");
    expect(await watching).toBe(exit);
    expect(t.err.filter((l) => l.includes(code))).toEqual(exit === 0 ? [] : [`wim: the output could not be written: write ${code}`]);
    // The next watch starts with it, and not with the one that was shown; one whose reader is gone from the start marks nothing.
    const closed = term(devices[1]!.root, relay, { stdout, out, print: print!, outputError: outputError! });
    expect(await run(closed, "watch", "--as", "reader")).toBe(exit);
    const next = term(devices[1]!.root, relay);
    const again = run(next, "watch", "--as", "reader");
    await until(() => next.out.some((l) => l.startsWith("Watching as reader@two")), 5000);
    expect(next.out.filter((l) => /shown|refused/.test(l))).toEqual([expect.stringContaining("refused")]);
    next.stop.abort();
    expect(await again).toBe(0);
  }, 30_000);

  /** `count` messages that wait for reader@two, and a run whose stdout takes a line only when `take` is called. */
  async function waiting(count = 3) {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const a = await openSession(devices[0]!, mesh, relay, { name: "a" });
    cleanup.push(() => a.stop());
    const first = term(devices[1]!.root, relay);
    const once = run(first, "watch", "--as", "reader");
    await until(() => first.out.some((l) => l.startsWith("Watching as")), 5000);
    first.stop.abort();
    await once;
    for (let i = 1; i <= count; i++) await a.send("reader@two", `m${i}`);
    // Fetched from the relay and left unread, so the next watch starts with them all.
    expect(await run(term(devices[1]!.root, relay), "inbox", "--peek", "--as", "reader")).toBe(0);
    const slow = () => {
      const asked: Array<{ line: string; take: (took: boolean) => void }> = [];
      const t = term(devices[1]!.root, relay, { print: (line) => new Promise((take) => asked.push({ line, take })) });
      return { t, asked, running: run(t, "watch", "--as", "reader") };
    };
    /** The messages a watch with a working output shows. */
    const shown = async (): Promise<string[]> => {
      const t = term(devices[1]!.root, relay);
      const running = run(t, "watch", "--as", "reader");
      await until(() => t.out.some((l) => l.startsWith("Watching as")), 5000);
      t.stop.abort();
      expect(await running).toBe(0);
      return textsOf(t.out);
    };
    return { a, slow, shown, devices, mesh, relay };
  }

  it("shows what waited before what arrives meanwhile, and marks only what was shown", async () => {
    const { a, slow, shown } = await waiting();
    const { asked, running } = slow();
    await until(() => asked.length === 1, 5000);
    expect(framedText(asked[0]!.line)).toBe("m1");
    // Arrives while m1 is still being written: it may not pass m2 and m3.
    await a.send("reader@two", "m4");
    await sleep(100);
    expect(asked).toHaveLength(1);
    asked[0]!.take(true);
    await until(() => asked.length === 2, 5000);
    expect(framedText(asked[1]!.line)).toBe("m2");
    asked[1]!.take(false);
    expect(await running).toBe(0);
    expect(asked).toHaveLength(2);
    expect(await shown()).toEqual(["m2", "m3", "m4"]);
    expect(await shown()).toEqual([]);
  }, 30_000);

  it("stops soon while its output takes nothing, and what was not shown stays unread", async () => {
    const { slow, shown } = await waiting();
    const { t, asked, running } = slow();
    await until(() => asked.length === 1, 5000);
    t.stop.abort();
    expect(await running).toBe(0);
    // Taken too late: the session has closed, so nothing is marked.
    asked[0]!.take(true);
    expect(await shown()).toEqual(["m1", "m2", "m3"]);
  }, 30_000);

  it("marks the line its output was still taking when it was stopped", async () => {
    const { slow, shown } = await waiting();
    const { t, asked, running } = slow();
    await until(() => asked.length === 1, 5000);
    t.stop.abort();
    await sleep(50);
    asked[0]!.take(true);
    expect(await running).toBe(0);
    expect(asked).toHaveLength(1);
    expect(await shown()).toEqual(["m2", "m3"]);
  }, 30_000);

  it("has marked everything it showed by the time it ends", async () => {
    const { shown, devices, relay } = await waiting();
    // A real process exits once the command ends, so a mark still going then would be lost.
    let marked = 0;
    const markRead = MeshSession.prototype.markRead;
    const slow = vi.spyOn(MeshSession.prototype, "markRead").mockImplementation(async function (this: MeshSession, items) {
      await sleep(200);
      await markRead.call(this, items);
      marked += items.length;
    });
    // Stopped the moment all are written, while they are still being marked.
    const lines: string[] = [];
    const t = term(devices[1]!.root, relay, {
      print: (line) => {
        lines.push(line);
        if (line.startsWith("Watching as")) t.stop.abort();
        return Promise.resolve(true);
      },
    });
    expect(await run(t, "watch", "--as", "reader")).toBe(0);
    expect(lines).toHaveLength(4);
    expect(marked).toBe(3);
    slow.mockRestore();
    expect(await shown()).toEqual([]);
  }, 30_000);

  it("shows a message once that arrives while what waited is being read", async () => {
    const { a, shown, devices, relay } = await waiting();
    const inbox = MeshSession.prototype.inbox;
    const reading = vi.spyOn(MeshSession.prototype, "inbox").mockImplementationOnce(async function (this: MeshSession, peek) {
      await a.send("reader@two", "m4");
      await until(async () => (await this.spool.unread()).length === 4, 5000);
      return inbox.call(this, peek);
    });
    const t = term(devices[1]!.root, relay);
    const running = run(t, "watch", "--as", "reader");
    await until(() => t.out.some((l) => l.startsWith("Watching as")), 5000);
    await a.send("reader@two", "m5");
    await until(() => textsOf(t.out).includes("m5"), 5000);
    t.stop.abort();
    expect(await running).toBe(0);
    reading.mockRestore();
    expect(textsOf(t.out)).toEqual(["m1", "m2", "m3", "m4", "m5"]);
    expect(await shown()).toEqual([]);
  }, 30_000);

  it("shows a relayed message once, live or not", async () => {
    const { a, shown, devices, mesh, relay } = await waiting();
    await new MeshFiles(devices[1]!.home.meshDir(mesh), FS).updateConfig((c) => ({ ...c, policy: { ...c.policy, [devices[0]!.device.id]: "deliver-relayed" } }));
    const t = term(devices[1]!.root, relay);
    const running = run(t, "watch", "--as", "reader");
    await until(() => t.out.some((l) => l.startsWith("Watching as")), 5000);
    await a.send("reader@two", "m5", { relayed: true });
    await until(() => textsOf(t.out).includes("m5"), 5000);
    // The pass that keeps a relayed item nobody has read in its box.
    await sleep(300);
    t.stop.abort();
    expect(await running).toBe(0);
    expect(textsOf(t.out).filter((text) => text === "m5")).toHaveLength(1);
    expect(await shown()).toEqual([]);
  }, 30_000);

  it("shows and marks nothing when it was stopped before it started", async () => {
    const { shown, devices, relay } = await waiting();
    const t = term(devices[1]!.root, relay);
    t.stop.abort();
    expect(await run(t, "watch", "--as", "reader")).toBe(0);
    expect(t.out).toEqual([]);
    expect(await shown()).toEqual(["m1", "m2", "m3"]);
  }, 30_000);

  it("tells the messages apart when a random id in each line holds the text of one of them (#471)", async () => {
    // The 12 random bytes of a frame's boundary, which every line carries before its text.
    const boundary = "AAAAA-m2-AAAAAAA";
    const real = crypto.getRandomValues.bind(crypto);
    const random = vi.spyOn(crypto, "getRandomValues").mockImplementation(((into: Uint8Array<ArrayBuffer>) => {
      if (into.length !== 12) return real(into);
      into.set(b64u.decode(boundary));
      return into;
    }) as typeof crypto.getRandomValues);
    cleanup.push(async () => random.mockRestore());
    const { slow, shown } = await waiting();
    const { t, asked, running } = slow();
    await until(() => asked.length === 1, 5000);
    expect(asked[0]!.line).toContain(`<<<wim-message ${boundary}>>>`);
    t.stop.abort();
    expect(await running).toBe(0);
    expect(await shown()).toEqual(["m1", "m2", "m3"]);
  }, 30_000);

  // Node clears `process.stdout.errored` right after the error, which no stand-in stream does.
  it.skipIf(process.platform !== "linux")("says that the disk is full, as a real process", async () => {
    const full = await fs.open("/dev/full", "w");
    const child = spawn(process.execPath, [join(import.meta.dirname, "../src/bin.ts"), "events", "--json"], { env: { ...process.env, WIM_HOME: join(await scratch(), "wim") }, stdio: ["pipe", full.fd, "pipe"] });
    let err = "";
    child.stderr!.on("data", (d: Buffer) => (err += d.toString()));
    const code = await new Promise((resolve) => child.once("exit", resolve));
    await full.close();
    expect(err).toContain("wim: the output could not be written: ENOSPC");
    expect(code).toBe(1);
  }, 30_000);

  it("goes on when its error output is closed", () => {
    const stderr = new Writable({ write: (_chunk, _enc, done) => done(Object.assign(new Error("write EPIPE"), { code: "EPIPE" })) });
    const proc: Proc = { stdin: new PassThrough(), stdout: new PassThrough(), stderr, platform: "linux", pid: 1, ppid: 1, cwd: () => "/", once: () => undefined, on: () => undefined };
    const { err } = processIo(proc, { homedir: () => "/h", hostname: () => "h", kill: () => undefined, wim: () => [] });
    err("first");
    err("second");
    expect(stderr.listenerCount("error")).toBe(1);
  });
});

describe("wim events: deciding a held set", () => {
  it("approves exactly the ids shown from one device, keeps a later one and another device's, and checks the set first", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two", "three"], { trust: false });
    const a = await openSession(devices[0]!, mesh, relay, { name: "a" });
    const c = await openSession(devices[2]!, mesh, relay, { name: "c" });
    cleanup.push(() => a.stop(), () => c.stop());
    const e = await start(devices[1]!, mesh, relay);
    const shown = [await a.send("vscode@two", "1"), await a.send("vscode@two", "2"), await a.send("vscode@two", "3")].map((m) => m.id);
    const theirs = (await c.send("vscode@two", "other device")).id;
    // Each row as the UI has heard it, from a snapshot or a held event.
    const heard = () => e.lines.flatMap((l) => (l.type === "snapshot" ? (l["held"] as Array<Record<string, unknown>>) : l.type === "held" && l["op"] === "add" ? [l["item"] as Record<string, unknown>] : []));
    await until(() => new Set(heard().map((r) => r["id"])).size === 4);
    const rows = [...new Map(heard().map((r) => [r["id"], r])).values()].sort((x, y) => (x["at"] as number) - (y["at"] as number));
    const one = `device:${devices[0]!.device.id}`;
    expect(rows.filter((r) => r["set"] === one).map((r) => r["id"])).toEqual(shown);
    expect(rows.find((r) => r["id"] === theirs)).toMatchObject({ set: `device:${devices[2]!.device.id}`, set_title: `device three (device id ${devices[2]!.device.id})` });
    // One more from device one after the UI drew the set.
    const late = (await a.send("vscode@two", "4")).id;
    await until(async () => (await e.session.held.get(late)) !== undefined);
    // Checked before anything is decided: another device's id, a set without `held`, a non-id.
    expect(await e.request("approve", { held: shown[0], set: [...shown, theirs] })).toMatchObject({ ok: false, error: { code: "input", message: expect.stringContaining(`${theirs} is not held in the same set`) } });
    expect(await e.request("approve", { held: shown[0], set: [shown[1]] })).toMatchObject({ ok: false, error: { code: "input" } });
    expect(await e.request("refuse", { held: shown[0], set: [shown[0], "x"] })).toMatchObject({ ok: false, error: { code: "input" } });
    const nobody = ulid();
    expect(await e.request("approve", { held: nobody, set: [nobody] })).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect((await e.session.held.list()).length).toBe(5);
    // An id no longer held is skipped; the rest are decided.
    const missing = ulid();
    expect(await e.request("approve", { held: shown[0], set: [...shown, missing] })).toMatchObject({ ok: true, result: { decided: shown, kept: [], gone: [missing] } });
    expect((await e.session.held.list()).map((h) => h.id).sort()).toEqual([late, theirs].sort());
    expect(await e.request("refuse", { held: late, set: [late] })).toMatchObject({ ok: true, result: { decided: [late], kept: [] } });
    expect((await e.session.held.list()).map((h) => h.id)).toEqual([theirs]);
  });

  it("refuses a set of 217 from one device in one request: every id is sent to the UI, and every one is decided (#210)", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"], { trust: false });
    const e = await start(devices[1]!, mesh, relay);
    const from = "ci@one";
    const device = devices[0]!.device.id;
    const at = Date.now();
    const items = Array.from({ length: 217 }, (_, i): HeldItem => {
      const id = ulid();
      return { id, from, device, kind: "msg", at: at + i, preview: `notice ${i}`, rendered: "", reason: "policy", entry: { dir: "in", peer: from, device, id, kind: "msg", at: at + i, text: `notice ${i}` } };
    });
    for (const h of items) await e.session.held.add(h);
    const heard = () => new Set(e.lines.flatMap((l) => (l.type === "snapshot" ? (l["held"] as Array<Record<string, unknown>>) : l.type === "held" && l["op"] === "add" ? [l["item"] as Record<string, unknown>] : [])).filter((r) => r["set"] === `device:${device}`).map((r) => r["id"]));
    await until(() => heard().size === 217, 20_000, "all 217 sent to the UI");
    const ids = items.map((h) => h.id);
    // Deciding 217 is file work per item (about 5 seconds here, longer on a slow runner).
    const result = await e.request("refuse", { held: ids[0], set: ids }, 50_000);
    expect(result).toMatchObject({ ok: true, result: { kept: [], gone: [] } });
    expect((result["result"] as { decided: string[] }).decided.sort()).toEqual([...ids].sort());
    expect(await e.session.held.list()).toEqual([]);
  }, 90_000);

  it("never approves a notice that pins ids as part of a set, refuses it with the set, and regroups a notice whose rule is removed", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one"]);
    const e = await start(devices[0]!, mesh, relay);
    const rule = { id: ulid(), via: "github", repo: "octo-org/deploys", ref: "refs/heads/main", workflow: "deploy.yml", hold: true } as CiRule;
    await saveCiRules(e.files.ciRulesPath, [rule], FS);
    const notice = (at: number, pins?: Record<string, string>): HeldItem => {
      const id = ulid();
      return {
        id,
        from: "ci:github:octo-org/deploys",
        device: "",
        kind: "msg",
        at,
        preview: `n${at}`,
        rendered: `framed ${at}`,
        reason: "policy",
        entry: { dir: "in", peer: "ci:github:octo-org/deploys", id, kind: "msg", at, text: `n${at}`, relayed: true, ci: { via: "github", repo: "octo-org/deploys", ref: "refs/heads/main", event: "push" } },
        ci: { rule: rule.id, ...(pins === undefined ? {} : { pins }) },
      };
    };
    const plain = notice(Date.now());
    const pinning = notice(Date.now() + 1, { repositoryId: "74", ownerId: "65" });
    const gone = notice(Date.now() + 2);
    for (const n of [plain, pinning, gone]) await e.session.held.add(n);
    // Each row as the UI has heard it, from a snapshot or a held event, in order.
    const row = (id: string) =>
      e.lines.flatMap((l) => (l.type === "snapshot" ? (l["held"] as Array<Record<string, unknown>>) : l.type === "held" && l["op"] === "add" ? [l["item"] as Record<string, unknown>] : [])).filter((r) => r["id"] === id);
    await until(() => [plain, pinning, gone].every((n) => row(n.id).length > 0));
    expect(row(pinning.id)[0]).toMatchObject({ set: `ci:${rule.id}`, ci: "github, octo-org/deploys, refs/heads/main, event push", pins: "repositoryId=74 ownerId=65" });
    expect(await e.request("approve", { held: plain.id, set: [plain.id, pinning.id] })).toMatchObject({ ok: true, result: { decided: [plain.id], kept: [pinning.id] } });
    // A set that is all pins: approving it decides nothing, and asks no signer.
    expect(await e.request("approve", { held: pinning.id, set: [pinning.id] })).toMatchObject({ ok: true, result: { decided: [], kept: [pinning.id], gone: [] } });
    expect(await e.request("refuse", { held: pinning.id, set: [pinning.id] })).toMatchObject({ ok: true, result: { decided: [pinning.id] } });
    // An unchanged row is not sent again pass after pass; a pin changes the set's title (same set
    // key), and the row is sent again once.
    const adds = (id: string) => e.of("held").filter((h) => h["op"] === "add" && (h["item"] as { id: string }).id === id).length;
    const before = adds(gone.id);
    await sleep(300);
    expect(adds(gone.id)).toBe(before);
    await saveCiRules(e.files.ciRulesPath, [{ ...rule, pins: { repositoryId: "74", ownerId: "65" } } as CiRule], FS);
    await until(() => String(row(gone.id).at(-1)!["set_title"]).includes("ids repositoryId=74 ownerId=65"));
    await sleep(300);
    expect(adds(gone.id)).toBe(before + 1);
    expect(row(gone.id).at(-1)).toMatchObject({ set: `ci:${rule.id}` });
    // The rule goes: its notice is sent again in a set of its own.
    await saveCiRules(e.files.ciRulesPath, [], FS);
    await until(() => row(gone.id).at(-1)!["set"] === `ci-removed:${gone.id}`);
    expect(row(gone.id).at(-1)).toMatchObject({ set_title: "a CI rule removed while this notice was held" });
    await until(() => e.of("held").filter((h) => h["op"] === "remove").length === 2);
    expect(e.of("held").filter((h) => h["op"] === "remove").map((h) => (h["item"] as { id: string }).id).sort()).toEqual([plain.id, pinning.id].sort());
    // A damaged rules file groups every notice on its own; the set of one is still decided.
    await fs.writeFile(e.files.ciRulesPath, "damaged");
    // Answered once the held items and the rules were read again, so with the damaged file.
    expect(await e.request("snapshot")).toMatchObject({ ok: true });
    expect(row(gone.id).at(-1)).toMatchObject({ set: `ci-removed:${gone.id}` });
    expect(await e.request("approve", { held: gone.id, set: [gone.id] })).toMatchObject({ ok: true, result: { decided: [gone.id] } });
  });
});

describe("wim events: a rule saved while a pass is reading", () => {
  it("shows a notice held after its rule was saved in the rule's set, though the pass read the rules file before the save", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one"]);
    const e = await start(devices[0]!, mesh, relay);
    const rule = { id: ulid(), via: "github", repo: "octo-org/deploys", ref: "refs/heads/main", workflow: "deploy.yml", hold: true } as CiRule;
    // The events loop's next read of the rules file (heldNow's, by its stack) happens now, with no
    // file yet, and answers only once the rule is saved and its notice held: a pass in the middle.
    const realRead = fsOps.readFile;
    let gate: (() => void) | undefined;
    const opened = new Promise<void>((resolve) => (gate = resolve));
    let reading!: () => void;
    const caught = new Promise<void>((resolve) => (reading = resolve));
    fsOps.readFile = (path) => {
      const read = realRead(path);
      if (path !== e.files.ciRulesPath || gate === undefined || !String(new Error().stack).includes("heldNow")) return read;
      reading();
      read.catch(() => undefined);
      return opened.then(() => read);
    };
    cleanup.push(async () => (fsOps.readFile = realRead));
    await caught;
    await saveCiRules(e.files.ciRulesPath, [rule], FS);
    const id = ulid();
    const at = Date.now();
    await e.session.held.add({
      id,
      from: "ci:github:octo-org/deploys",
      device: "",
      kind: "msg",
      at,
      preview: "n",
      rendered: "framed",
      reason: "policy",
      entry: { dir: "in", peer: "ci:github:octo-org/deploys", id, kind: "msg", at, text: "n", relayed: true, ci: { via: "github", repo: "octo-org/deploys", ref: "refs/heads/main", event: "push" } },
      ci: { rule: rule.id },
    });
    const release = gate!;
    gate = undefined;
    release();
    const rows = () => e.lines.flatMap((l) => (l.type === "snapshot" ? (l["held"] as Array<Record<string, unknown>>) : l.type === "held" && l["op"] === "add" ? [l["item"] as Record<string, unknown>] : [])).filter((r) => r["id"] === id);
    await until(() => rows().length > 0);
    expect(rows().map((r) => r["set"])).toEqual([`ci:${rule.id}`]);
  });
});

describe("wim events: a held set decided while another decides some of it", () => {
  it("skips what was decided elsewhere mid-loop, decides the rest, counts both, and passes on any other error", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"], { trust: false });
    const a = await openSession(devices[0]!, mesh, relay, { name: "a" });
    cleanup.push(() => a.stop());
    const e = await start(devices[1]!, mesh, relay);
    const heldAll = async (n: number) => until(async () => (await e.session.held.list()).length === n, 10_000, `${n} held`);
    const s = e.session;
    const decide = s.decide.bind(s);
    // Another terminal decides the third while this request decides the first: it is gone, not decided.
    const x = [await a.send("vscode@two", "1"), await a.send("vscode@two", "2"), await a.send("vscode@two", "3")].map((m) => m.id);
    await heldAll(3);
    s.decide = async (id, verdict) => {
      if (id === x[0]) await s.held.remove(x[2]!);
      return decide(id, verdict);
    };
    expect(await e.request("approve", { held: x[0], set: x })).toMatchObject({ ok: true, result: { decided: [x[0], x[1]], kept: [], gone: [x[2]] } });
    // A task held for another session, whose agent does not ask: kept here, whether alone or in its set.
    s.decide = decide;
    const bot = await openSession(devices[1]!, mesh, relay, { name: "bot", asks: () => false });
    cleanup.push(() => bot.stop());
    await bot.mesh.updateConfig((c) => ({ ...c, policy: { [devices[0]!.device.id]: "deliver" } }));
    const { id: task } = await a.send("bot@two", "deploy", { kind: "task" });
    await until(async () => (await bot.held.get(task)) !== undefined);
    await bot.mesh.updateConfig((c) => ({ ...c, policy: {} }));
    const { id: beside } = await a.send("vscode@two", "beside it");
    await heldAll(1);
    expect(await e.request("approve", { held: task, set: [task, beside] })).toMatchObject({ ok: true, result: { decided: [beside], kept: [task], gone: [] } });
    expect(await e.request("approve", { held: task })).toMatchObject({ ok: false, error: { message: expect.stringContaining("approved only where no program can answer for you") } });
    expect(await bot.held.get(task)).toMatchObject({ reason: "assignment" });
    // Held here for another reason too: this session's own copy is not approved before the other is seen.
    await s.held.add({ ...(await bot.held.get(task))!, reason: "policy" });
    expect(await e.request("approve", { held: task })).toMatchObject({ ok: false, error: { message: expect.stringContaining("approved only where no program can answer for you") } });
    expect(await e.request("approve", { held: task, set: [task] })).toMatchObject({ ok: true, result: { decided: [], kept: [task], gone: [] } });
    expect(await s.held.get(task)).toMatchObject({ reason: "policy" });
    expect(await e.request("refuse", { held: task, set: [task] })).toMatchObject({ ok: true, result: { decided: [task] } });
    // Decided elsewhere between this process's look and its decision: not found, so gone.
    const y = [await a.send("vscode@two", "4"), await a.send("vscode@two", "5")].map((m) => m.id);
    await heldAll(2);
    s.decide = async (id, verdict) => {
      if (id === y[0]) await s.held.remove(id);
      return decide(id, verdict);
    };
    expect(await e.request("refuse", { held: y[0], set: y })).toMatchObject({ ok: true, result: { decided: [y[1]], gone: [y[0]] } });
    expect(await s.held.list()).toEqual([]);
    // Any other failure is the request's: it is not counted as gone.
    const z = (await a.send("vscode@two", "6")).id;
    await heldAll(1);
    s.decide = async () => {
      throw new Error("disk full");
    };
    expect(await e.request("approve", { held: z, set: [z] })).toMatchObject({ ok: false, error: { code: "error", message: "disk full" } });
    s.decide = decide;
  });
});

describe("wim events: a snapshot whose lookups at the relay fail", () => {
  it("shows the peers the session last knew and no leases, and the next one has both again", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const peer = await openSession(devices[1]!, mesh, relay, { name: "peer" });
    cleanup.push(() => peer.stop());
    await peer.acquireLease("deploy", 60_000, false);
    const e = await start(devices[0]!, mesh, relay);
    const last = () => e.of("snapshot").at(-1)!;
    const known = [expect.objectContaining({ address: "peer@two" })];
    const peers = vi.spyOn(e.session, "listPeers").mockRejectedValue(new Error("the relay did not answer"));
    const leases = vi.spyOn(e.session, "listLeases").mockRejectedValue(new Error("the relay did not answer"));
    expect(await e.request("snapshot")).toMatchObject({ ok: true });
    expect(peers).toHaveBeenCalled();
    expect(leases).toHaveBeenCalled();
    expect([last()["sessions"], last()["leases"]]).toEqual([known, []]);
    peers.mockRestore();
    leases.mockRestore();
    expect(await e.request("snapshot")).toMatchObject({ ok: true });
    expect([last()["sessions"], last()["leases"]]).toEqual([known, [expect.objectContaining({ holder: "peer@two" })]]);
  });
});

describe("wim events: a lease poll the relay does not answer", () => {
  it("reports nothing, and a later poll reports what changed", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const peer = await openSession(devices[1]!, mesh, relay, { name: "peer" });
    cleanup.push(() => peer.stop());
    const e = await start(devices[0]!, mesh, relay);
    // The first snapshot is out and no other is asked for, so the next look at the leases is the poll's.
    const leases = vi.spyOn(e.session, "listLeases").mockRejectedValueOnce(new Error("the relay did not answer"));
    await until(() => leases.mock.settledResults[0]?.type === "rejected", 5000, "the poll that fails");
    expect(e.of("lease")).toEqual([]);
    // Taken only after that failure, so the poll that reports it is a later one.
    await peer.acquireLease("deploy", 60_000, false);
    await until(() => e.of("lease").some((l) => l["holder"] === "peer@two"), 5000, "the lease");
    leases.mockRestore();
  }, 30_000);
});

describe("wim events: a held set whose first id was decided elsewhere", () => {
  it("decides the rest by the set the ids still held are in, the first in gone; with none held, not found", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"], { trust: false });
    const a = await openSession(devices[0]!, mesh, relay, { name: "a" });
    cleanup.push(() => a.stop());
    const e = await start(devices[1]!, mesh, relay);
    const p = [await a.send("vscode@two", "1"), await a.send("vscode@two", "2"), await a.send("vscode@two", "3")].map((m) => m.id);
    await until(async () => (await e.session.held.list()).length === 3, 10_000, "3 held");
    await e.session.held.remove(p[0]!);
    expect(await e.request("approve", { held: p[0], set: p })).toMatchObject({ ok: true, result: { decided: [p[1], p[2]], kept: [], gone: [p[0]] } });
    expect(await e.session.held.list()).toEqual([]);
    expect(await e.request("refuse", { held: p[0], set: p })).toMatchObject({ ok: false, error: { code: "not_found", message: `no held message ${p[0]}` } });
  });
});

describe("stableJson", () => {
  it("sorts every object's keys and leaves arrays in order", () => {
    expect(stableJson({ b: 1, a: { d: 1, c: 2 }, e: [{ z: 1, y: 2 }, 3], n: null })).toBe('{"a":{"c":2,"d":1},"b":1,"e":[{"y":2,"z":1},3],"n":null}');
    expect(stableJson({ x: 1, y: 2 })).toBe(stableJson({ y: 2, x: 1 }));
  });
});
