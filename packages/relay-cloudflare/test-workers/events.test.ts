// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// What one event changes is one commit here too, and nothing goes out on a socket before it.

import { evictDurableObject, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { CLOSE, createGenesisRoster, nextRoster, type Roster } from "@worldinmotion/protocol";
import { MeshRelay, SqlStore } from "@worldinmotion/relay-core";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { Attachment } from "../src/index.ts";
import { HEARTBEAT_MS } from "../src/mesh.ts";
import { createMesh, dev, meshId, meshStub, ORIGIN, registered, Session, Socket } from "./helpers.ts";

/** An event throws in the middle: right after the store's `nth` call of `method` wrote its rows. */
function stopAfter(method: "enqueue" | "addHistory" | "insertRoster" | "trimExpiries", nth = 1): void {
  const write = SqlStore.prototype[method] as (this: SqlStore, ...args: unknown[]) => unknown;
  let n = 0;
  const spy = vi.spyOn(SqlStore.prototype, method).mockImplementation(function (this: SqlStore, ...args: unknown[]) {
    const out = write.apply(this, args);
    if (++n === nth) throw new Error("stopped here");
    return out;
  } as never);
  onTestFinished(() => void spy.mockRestore());
}

/** The next call of a relay's `method` fails. */
function failOnce(method: "onOpen" | "onClose" | "tick" | "ci"): void {
  const spy = vi.spyOn(MeshRelay.prototype, method).mockImplementationOnce(() => {
    throw new Error(`no ${method}`);
  });
  onTestFinished(() => void spy.mockRestore());
}

/** What the object logged as an error, held back from the output. */
function errors() {
  const spy = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => void spy.mockRestore());
  return spy;
}

/** A mesh with the sessions `root@admin` and `writer@laptop`, both connected. */
async function two() {
  const m = await createMesh();
  const laptop = dev("laptop");
  const root = new Session(m.mesh, m.admin, "root");
  await root.connect(m.genesis);
  const roster = nextRoster(m.genesis, { add: [laptop.record] }, m.admin, Date.now());
  root.sock.send({ t: "roster.publish", roster });
  await root.sock.next("roster");
  const writer = new Session(m.mesh, laptop, "writer");
  await writer.connect(roster);
  const rows = (sql: string) => runInDurableObject(meshStub(m.mesh), (_o, state) => state.storage.sql.exec(sql).toArray());
  return { ...m, laptop, root, writer, roster, rows };
}

/** The same session on a new connection. */
async function again(s: Session, roster: Roster, cursor?: number): Promise<void> {
  await s.connect(roster, cursor === undefined ? {} : { cursor });
}

describe("one event, one commit", () => {
  it("an error after a message was queued leaves no trace of it, and the recipient gets the ones after it", async () => {
    const w = await two();
    const log = errors();
    stopAfter("enqueue");
    w.root.sock.send(w.root.seal(w.roster, [w.writer.address], [w.laptop.id]));
    expect(await w.root.sock.closedWith()).toEqual({ code: 1011, reason: "relay error" });
    expect(log).toHaveBeenCalledWith(JSON.stringify({ event: "failed", mesh: w.mesh, error: "stopped here" }));
    expect(await w.rows("SELECT * FROM queue")).toEqual([]);
    expect(await w.rows("SELECT id FROM messages")).toEqual([]);
    await again(w.root, w.roster);
    w.root.sock.send(w.root.seal(w.roster, [w.writer.address], [w.laptop.id]));
    expect(await w.writer.sock.next("deliver")).toMatchObject({ cursor: 1, msg: { seq: 2 } });
    w.writer.sock.send({ t: "ack", cursor: 1 });
    w.root.sock.send(w.root.seal(w.roster, [w.writer.address], [w.laptop.id]));
    expect(await w.writer.sock.next("deliver")).toMatchObject({ cursor: 2, msg: { seq: 3 } });
  });

  it("sends nothing of an event that fails: the first of two recipients is not told of a message the relay did not keep", async () => {
    const w = await two();
    errors();
    const third = new Session(w.mesh, w.laptop, "third");
    await third.connect(w.roster);
    stopAfter("enqueue", 2);
    w.root.sock.send(w.root.seal(w.roster, [w.writer.address, third.address], [w.laptop.id]));
    await w.root.sock.closedWith();
    await w.writer.sock.ask({ t: "peers" }, "peers");
    expect(w.writer.sock.frames.filter((f) => f["t"] === "deliver")).toEqual([]);
  });

  it("an error after a room's history entry was written leaves the room usable", async () => {
    const w = await two();
    errors();
    await w.writer.sock.ask({ t: "room.join", room: "#ops" }, "room.joined");
    stopAfter("addHistory");
    w.root.sock.send(w.root.seal(w.roster, ["#ops"], [w.admin.id, w.laptop.id]));
    await w.root.sock.closedWith();
    await again(w.root, w.roster);
    expect((await w.root.sock.ask(w.root.seal(w.roster, ["#ops"], [w.admin.id, w.laptop.id]), "sent"))["results"]).toEqual([{ to: "writer@laptop", status: "routed" }]);
  });

  it("an error after a roster was stored does not leave the mesh with sessions of a device it revoked", async () => {
    const w = await two();
    errors();
    const next = nextRoster(w.roster, { revoke: [w.laptop.id] }, w.admin, Date.now());
    stopAfter("insertRoster");
    w.root.sock.send({ t: "roster.publish", roster: next });
    await w.root.sock.closedWith();
    await again(w.root, w.roster);
    expect(w.root.ready!["roster"]).toEqual(w.roster);
    expect((await w.root.sock.ask({ t: "roster.publish", roster: next }, "roster"))["chain"]).toEqual([next]);
    expect((await w.writer.sock.closedWith()).code).toBe(CLOSE.revoked);
  });

  it("takes no frame after one that failed, so a message sent again is not older than one that got through", async () => {
    const w = await two();
    errors();
    stopAfter("enqueue");
    const [first, second] = [1, 2].map(() => w.root.seal(w.roster, [w.writer.address], [w.laptop.id]));
    w.root.sock.send(first);
    w.root.sock.send(second);
    await w.root.sock.closedWith();
    await again(w.root, w.roster);
    w.root.sock.send(first);
    expect(await w.writer.sock.next("deliver")).toMatchObject({ msg: { seq: 1 } });
  });

  it("a sign-in that fails takes nothing from the connection that has the session", async () => {
    const w = await two();
    errors();
    // The last thing a sign-in does, after it took the session over.
    stopAfter("trimExpiries");
    const late = await Socket.open(w.mesh);
    late.send(w.writer.authFrame((await late.next("hello"))["nonce"] as string, w.roster));
    expect((await late.closedWith()).code).toBe(1011);
    w.root.sock.send(w.root.seal(w.roster, [w.writer.address], [w.laptop.id]));
    expect(await w.writer.sock.next("deliver")).toMatchObject({ cursor: 1 });
  });

  it("a create that fails leaves no mesh and gives its place in the mesh count back", async () => {
    errors();
    const before = await registered();
    const mesh = meshId();
    const admin = dev("admin", "admin");
    const create = { t: "create", roster: createGenesisRoster({ name: "admin", keys: admin.keys, now: Date.now(), meshId: mesh }) };
    const sock = await Socket.open(mesh);
    await sock.next("hello");
    stopAfter("insertRoster");
    sock.send(create);
    expect((await sock.closedWith()).code).toBe(1011);
    await vi.waitFor(async () => expect(await registered()).toBe(before));
    const second = await Socket.open(mesh);
    await second.next("hello");
    expect((await second.ask(create, "roster"))["chain"]).toEqual([create.roster]);
    expect(await registered()).toBe(before + 1);
  });

  it("answers a CI request it could not store with 503", async () => {
    const w = await two();
    errors();
    failOnce("ci");
    const res = await SELF.fetch(`${ORIGIN}/v1/${w.mesh}/ci`, { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.77" }, body: JSON.stringify({ t: "ci.prekey", device: w.laptop.id, via: "github" }) });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ t: "error", code: "unavailable" });
  });

  it("refuses a connection it could not open with 503, and takes the next", async () => {
    const mesh = meshId();
    errors();
    failOnce("onOpen");
    await expect(Socket.open(mesh)).rejects.toThrow("no upgrade: 503");
    expect(await (await Socket.open(mesh)).next()).toMatchObject({ t: "hello" });
  });

  it("marks a session offline with the next event when its close could not be handled", async () => {
    const w = await two();
    const log = errors();
    failOnce("onClose");
    w.writer.sock.close();
    await vi.waitFor(() => expect(log).toHaveBeenCalledWith(expect.stringContaining("no onClose")));
    await vi.waitFor(async () => expect((await w.root.sock.ask({ t: "peers" }, "peers"))["peers"]).toMatchObject([{ address: "writer@laptop", status: "offline" }]));
  });

  it("a sweep that fails is logged, and the next one comes a heartbeat later", async () => {
    const w = await two();
    const log = errors();
    failOnce("tick");
    await runDurableObjectAlarm(meshStub(w.mesh));
    expect(log).toHaveBeenCalledWith(expect.stringContaining("no tick"));
    const at = await runInDurableObject(meshStub(w.mesh), (_o, state) => state.storage.getAlarm());
    expect(at! - Date.now()).toBeGreaterThan(HEARTBEAT_MS - 5_000);
  });

  it("a socket that ended meanwhile does not keep a frame from the others", async () => {
    const w = await two();
    const third = new Session(w.mesh, w.laptop, "third");
    await third.connect(w.roster);
    // Closed, with its close not handled yet: a send on it throws.
    await runInDurableObject(meshStub(w.mesh), (_o, state) => {
      const ws = state.getWebSockets().find((s) => (s.deserializeAttachment() as Attachment).state.name === "writer")!;
      ws.close(1000, "gone");
      expect(() => ws.send("x")).toThrow();
    });
    const sent = await w.root.sock.ask(w.root.seal(w.roster, [w.writer.address, third.address], [w.laptop.id]), "sent");
    expect(sent["results"]).toHaveLength(2);
    expect(await third.sock.next("deliver")).toMatchObject({ cursor: 1 });
  });
});

describe("a mesh an event of before failed in halfway", () => {
  it("delivers the message whose cursor was not counted and every one after it, and is looked at once", async () => {
    const w = await two();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    onTestFinished(() => void log.mockRestore());
    w.root.sock.send(w.root.seal(w.roster, [w.writer.address], [w.laptop.id]));
    await w.writer.sock.next("deliver");
    const stub = meshStub(w.mesh);
    const halfway = (repaired: string) =>
      runInDurableObject(stub, (_o, state) => {
        state.storage.sql.exec("UPDATE sessions SET nextCursor = 1, delivered = 0 WHERE name = 'writer'");
        state.storage.sql.exec(repaired);
      });
    await halfway("DELETE FROM cf_host WHERE k = 'repaired'");
    await evictDurableObject(stub);
    w.root.sock.send(w.root.seal(w.roster, [w.writer.address], [w.laptop.id]));
    expect(await w.writer.sock.next("deliver")).toMatchObject({ cursor: 2, msg: { seq: 2 } });
    const told = () => log.mock.calls.filter(([l]) => String(l).includes('"event":"repaired"')).length;
    expect(told()).toBe(1);
    await halfway("SELECT 1");
    await evictDurableObject(stub);
    await w.root.sock.ask({ t: "peers" }, "peers");
    expect(told()).toBe(1);
  });
});
