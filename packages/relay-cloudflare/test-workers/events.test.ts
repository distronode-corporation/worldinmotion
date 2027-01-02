// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// What one event changes is one commit here too, and nothing goes out on a socket before it.

import { evictDurableObject, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { CLOSE, createGenesisRoster, nextRoster, type Roster } from "@worldinmotion/protocol";
import { MeshRelay, SqlStore, type SqlDb } from "@worldinmotion/relay-core";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { Attachment } from "../src/index.ts";
import { HEARTBEAT_MS, MeshDurableObject } from "../src/mesh.ts";
import { MeshRegistry, REGISTRY_NAME, UNPLACED } from "../src/registry.ts";
import { bindings, createMesh, dev, meshId, meshStub, ORIGIN, registered, Session, Socket } from "./helpers.ts";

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
function failOnce(method: "onOpen" | "onMessage" | "onClose" | "tick" | "ci"): void {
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

/** The object's next commit fails once its event was worked out to the end (a full database). */
function failCommit(mesh: string): Promise<void> {
  return runInDurableObject(meshStub(mesh), (o) => {
    const db = (o as unknown as { db: SqlDb }).db;
    const { transaction } = db;
    db.transaction = (fn) => {
      db.transaction = transaction;
      transaction(() => {
        fn();
        throw new Error("database or disk is full");
      });
    };
  });
}

describe("a commit that fails", () => {
  it("answers a CI request with 503, whatever the relay had worked out", async () => {
    const w = await two();
    errors();
    const ask = () => SELF.fetch(`${ORIGIN}/v1/${w.mesh}/ci`, { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.78" }, body: JSON.stringify({ t: "ci.prekey", device: w.laptop.id, via: "github" }) });
    const whole = (await ask()).status;
    expect(whole).not.toBe(503);
    await failCommit(w.mesh);
    expect((await ask()).status).toBe(503);
    expect((await ask()).status).toBe(whole);
  });

  it("leaves a mesh that was to be deleted as it was, and tells nobody it is gone", async () => {
    const w = await two();
    errors();
    await failCommit(w.mesh);
    w.root.sock.send({ t: "mesh.delete", mesh: w.mesh });
    expect((await w.root.sock.closedWith()).code).toBe(CLOSE.failed);
    expect(w.root.sock.frames.map((f) => f["t"])).not.toContain("mesh.deleted");
    await again(w.root, w.roster);
    w.root.sock.send(w.root.seal(w.roster, [w.writer.address], [w.laptop.id]));
    expect(await w.writer.sock.next("deliver")).toMatchObject({ cursor: 1 });
  });

  it("reports a repair only once it is kept", async () => {
    const w = await two();
    errors();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    onTestFinished(() => void log.mockRestore());
    await runInDurableObject(meshStub(w.mesh), (_o, state) => {
      state.storage.sql.exec("DELETE FROM cf_host WHERE k = 'repaired'");
      state.storage.sql.exec("UPDATE sessions SET nextCursor = 0 WHERE name = 'writer'");
    });
    await evictDurableObject(meshStub(w.mesh));
    failOnce("onMessage");
    w.root.sock.send({ t: "peers" });
    await w.root.sock.closedWith();
    await w.writer.sock.ask({ t: "peers" }, "peers");
    expect(log.mock.calls.filter(([l]) => String(l).includes('"event":"repaired"'))).toHaveLength(1);
  });

  it("starts the idle time again when it could not be written", async () => {
    const w = await two();
    await runInDurableObject(meshStub(w.mesh), (o) => {
      const at = o as unknown as { db: SqlDb; trackIdle(): void; relayInstance: MeshRelay };
      const active = vi.spyOn(at.relayInstance, "active").mockReturnValue(false);
      const exec = vi.spyOn(at.db, "exec").mockImplementationOnce(() => {
        throw new Error("database or disk is full");
      });
      expect(() => at.trackIdle()).toThrow("full");
      at.trackIdle();
      expect(at.db.one("SELECT COUNT(*) AS n FROM cf_host WHERE k = 'idle'")).toEqual({ n: 1 });
      active.mockRestore();
      exec.mockRestore();
    });
  });
});

describe("a place in the mesh count that never became a mesh", () => {
  const { reserve } = MeshRegistry.prototype;
  const cases: Record<string, () => void> = {
    "the create failed, and so did giving its place back": () => {
      stopAfter("insertRoster");
      const spy = vi.spyOn(MeshRegistry.prototype, "release").mockImplementationOnce(() => {
        throw new Error("stopped here");
      });
      onTestFinished(() => void spy.mockRestore());
    },
    "the object stopped once its place was counted": () => {
      const spy = vi.spyOn(MeshRegistry.prototype, "reserve").mockImplementationOnce(function (this: MeshRegistry, ...args) {
        reserve.apply(this, args);
        throw new Error("stopped here");
      });
      onTestFinished(() => void spy.mockRestore());
    },
    "the object stopped before its place was counted": () => {
      const spy = vi.spyOn(MeshRegistry.prototype, "reserve").mockImplementationOnce(() => {
        throw new Error("stopped here");
      });
      onTestFinished(() => void spy.mockRestore());
    },
  };
  for (const [what, stop] of Object.entries(cases)) {
    it(`is given back when ${what}`, async () => {
      errors();
      await createMesh();
      const before = await registered();
      const mesh = meshId();
      const admin = dev("admin", "admin");
      const sock = await Socket.open(mesh);
      await sock.next("hello");
      stop();
      const asked = vi.spyOn(MeshRegistry.prototype, what.startsWith("the create") ? "release" : "reserve");
      sock.send({ t: "create", roster: createGenesisRoster({ name: "admin", keys: admin.keys, now: Date.now(), meshId: mesh }) });
      await vi.waitFor(() => expect(asked).toHaveBeenCalled());
      await evictDurableObject(meshStub(mesh));
      await runDurableObjectAlarm(meshStub(mesh));
      expect(await registered()).toBe(before);
      // Its id is free for a mesh, which then has a place.
      await createMesh(mesh);
      expect(await registered()).toBe(before + 1);
    });
  }
});

describe("a mesh that goes", () => {
  const DAY = 86_400_000;
  const ways = {
    "an admin deletes": async (w: Awaited<ReturnType<typeof two>>) => {
      w.root.sock.send({ t: "mesh.delete", mesh: w.mesh });
      await w.root.sock.next("mesh.deleted");
      await w.root.sock.closedWith();
    },
    "nobody used for too long": async (w: Awaited<ReturnType<typeof two>>) => {
      for (const s of [w.root.sock, w.writer.sock, w.sock]) s.close();
      await vi.waitFor(async () => expect(await w.rows("SELECT k FROM cf_host WHERE k = 'idle'")).toHaveLength(1));
      await w.rows(`UPDATE cf_host SET v = '${Date.now() - 31 * DAY}' WHERE k = 'idle'`);
      await evictDurableObject(meshStub(w.mesh));
    },
  };
  /** What fails right after the mesh went: the object's own cleanup, or the call to the registry. */
  const stops = {
    "its storage is not cleared": (w: Awaited<ReturnType<typeof two>>) =>
      runInDurableObject(meshStub(w.mesh), (_o, state) => void vi.spyOn(state.storage, "deleteAll").mockRejectedValueOnce(new Error("stopped here"))),
    "the registry is not reached": async () => {
      const spy = vi.spyOn(MeshRegistry.prototype, "release").mockImplementationOnce(() => {
        throw new Error("stopped here");
      });
      onTestFinished(() => void spy.mockRestore());
    },
  };
  for (const [who, go] of Object.entries(ways)) {
    for (const [what, stop] of Object.entries(stops)) {
      it(`stays gone when ${what} at first, and gives its place back once (a mesh ${who})`, async () => {
        const w = await two();
        const before = await registered();
        const sweep = () => runDurableObjectAlarm(meshStub(w.mesh)).catch(() => undefined);
        await go(who === "an admin deletes" ? (await stop(w), w) : w);
        if (who !== "an admin deletes") {
          await stop(w);
          await sweep();
        }
        // Nothing of the mesh is left, though the cleanup has not been through.
        expect(await w.rows("SELECT (SELECT COUNT(*) FROM rosters) + (SELECT COUNT(*) FROM sessions) AS n")).toEqual([{ n: 0 }]);
        await evictDurableObject(meshStub(w.mesh));
        // The alarm finishes it.
        await sweep();
        expect(await w.rows("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'")).toEqual([]);
        expect(await runInDurableObject(meshStub(w.mesh), (_o, state) => state.storage.getAlarm())).toBeNull();
        expect(await registered()).toBe(before - 1);
        const sock = await Socket.open(w.mesh);
        sock.send(w.root.authFrame((await sock.next("hello"))["nonce"] as string, w.roster));
        expect(await sock.next("error")).toMatchObject({ code: "unauthorized", message: "unknown mesh" });
      });
    }
  }

  it("takes no newer mesh's place out of the count when it was never counted itself, and gives its own back when it was", async () => {
    // A registry of this test's own, as each case needs to know every place in it.
    const registry = bindings.REGISTRY.get(bindings.REGISTRY.idFromName(crypto.randomUUID()));
    const count = () => runInDurableObject(registry, (_o, state) => Number(state.storage.sql.exec("SELECT n FROM meshes").one()["n"]));
    const old = () => `${UNPLACED}${crypto.randomUUID()}`;
    const newer = crypto.randomUUID();
    expect(await registry.reserve(1, newer)).toBe(true);
    await registry.release(old());
    expect(await count()).toBe(1);
    expect(await registry.reserve(1, crypto.randomUUID())).toBe(false);
    // One from before places had ids was counted, by the number alone.
    await runInDurableObject(registry, (_o, state) => void state.storage.sql.exec("UPDATE meshes SET n = n + 1"));
    const counted = old();
    await registry.release(counted);
    await registry.release(counted);
    expect(await count()).toBe(1);
    await registry.release(newer);
    expect(await count()).toBe(0);
  });

  it("gives its place back once when its cleanup is through only after months (a mesh from before places had an id)", async () => {
    const w = await two();
    const before = await registered();
    // Counted, and with no id on either side.
    const [place] = await w.rows("DELETE FROM cf_host WHERE k = 'place' RETURNING v");
    await runInDurableObject(bindings.REGISTRY.get(bindings.REGISTRY.idFromName(REGISTRY_NAME)), (_o, state) => void state.storage.sql.exec("DELETE FROM places WHERE id = ?", String(place!["v"])));
    // Until the object is evicted, no try gets through.
    await runInDurableObject(meshStub(w.mesh), (_o, state) => void vi.spyOn(state.storage, "deleteAll").mockRejectedValue(new Error("stopped here")));
    await ways["an admin deletes"](w);
    await vi.waitFor(async () => expect(await registered()).toBe(before - 1));
    await evictDurableObject(meshStub(w.mesh));
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now + 90 * DAY);
    onTestFinished(() => void clock.mockRestore());
    await runDurableObjectAlarm(meshStub(w.mesh));
    expect(await w.rows("SELECT name FROM sqlite_master WHERE name = 'cf_host'")).toEqual([]);
    expect(await registered()).toBe(before - 1);
  });

  it("is cleared before its id is used again, and the new mesh keeps its own place", async () => {
    const w = await two();
    const before = await registered();
    await stops["its storage is not cleared"](w);
    await ways["an admin deletes"](w);
    const made = await createMesh(w.mesh);
    const root = new Session(w.mesh, made.admin, "root");
    await root.connect(made.genesis);
    expect(await registered()).toBe(before);
    expect(await w.rows("SELECT COUNT(*) AS n FROM cf_host WHERE k = 'place'")).toEqual([{ n: 1 }]);
  });

  it("is tried again a heartbeat later when it could not be expired", async () => {
    const w = await two();
    errors();
    await ways["nobody used for too long"](w);
    await failCommit(w.mesh);
    await runDurableObjectAlarm(meshStub(w.mesh));
    expect(await w.rows("SELECT COUNT(*) AS n FROM rosters")).toEqual([{ n: 2 }]);
    const at = await runInDurableObject(meshStub(w.mesh), (_o, state) => state.storage.getAlarm());
    expect(at! - Date.now()).toBeGreaterThan(HEARTBEAT_MS - 5_000);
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

describe("a connection that closes", () => {
  // The runtime takes a closed socket off its list at once, and tells the object in its turn.
  it("has left its session to the one that signed in again before the object was told of the close", async () => {
    const w = await two();
    const old = w.writer.sock;
    const sock = await Socket.open(w.mesh);
    const nonce = (await sock.next("hello"))["nonce"] as string;
    const stub = meshStub(w.mesh);
    const listed = () => runInDurableObject(stub, (_o, state) => state.getWebSockets().length);
    const before = await listed();
    // The object handles nothing until both wait in this order: the sign-in, the close.
    let go!: () => void;
    const queue = (o: MeshDurableObject) => o as unknown as { queue: Promise<void> };
    let last: Promise<void>;
    await runInDurableObject(stub, (o: MeshDurableObject) => void (last = queue(o).queue = new Promise((resolve) => (go = resolve))));
    const queued = () => vi.waitFor(() => runInDurableObject(stub, (o: MeshDurableObject) => {
      expect(queue(o).queue).not.toBe(last);
      last = queue(o).queue;
    }));
    const ready = w.writer.connect(w.roster, { sock, nonce });
    await queued();
    old.close();
    await queued();
    expect(await listed()).toBe(before - 1);
    await runInDurableObject(stub, () => go());
    expect(await ready).toMatchObject({ t: "ready", sid: w.writer.sid, name: "writer" });
    // The close was handled before this, and took nothing from it.
    w.root.sock.send(w.root.seal(w.roster, [w.writer.address], [w.laptop.id]));
    expect((await w.root.sock.next("sent"))["results"]).toEqual([{ to: "writer@laptop", status: "routed" }]);
    expect(await sock.next("deliver")).toMatchObject({ cursor: 1 });
  });
});
