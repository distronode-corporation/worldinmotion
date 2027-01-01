// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// What one event changes is one commit, and nothing goes out on a socket before it (server.ts).

import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { nextRoster } from "@worldinmotion/protocol";
import { MeshRelay, SqlStore } from "@worldinmotion/relay-core";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { WebSocket } from "ws";
import { sqlDb } from "../src/index.ts";
import { device, Dial, failCommitAfter, mesh, relay, scratchDir, seal, session, stop } from "./helpers.ts";

/** The relay stops in the middle of an event: right after the store's next `method` wrote its rows. */
function stopAfter(method: "enqueue" | "addHistory" | "insertRoster" | "trimExpiries"): void {
  const write = SqlStore.prototype[method] as (this: SqlStore, ...args: unknown[]) => unknown;
  const spy = vi.spyOn(SqlStore.prototype, method).mockImplementationOnce(function (this: SqlStore, ...args: unknown[]) {
    write.apply(this, args);
    throw new Error("stopped here");
  } as never);
  onTestFinished(() => void spy.mockRestore());
}

describe("one event, one commit", () => {
  it("a stop after a message was queued leaves no trace of it, and the recipient gets the ones after it", async () => {
    const db = join(await scratchDir(), "relay.db");
    const r = await relay({ db });
    const url = r.relayUrls[0]!;
    const { admin, member, roster, root } = await mesh(url);
    const writer = await session(url, member, roster, "writer");
    writer.c.ws.close();
    await root.c.nextOf("peer");
    stopAfter("enqueue");
    root.c.send(seal(roster, admin, root, ["writer@laptop"], 1, member.id));
    // The sender is not left waiting: its connection ends, and it may ask again on the next.
    expect(await root.c.closed).toEqual({ code: 1011, reason: "relay error" });
    expect(r.lines.filter((l) => l.includes('"event":"failed"'))).toEqual([JSON.stringify({ event: "failed", mesh: roster.mesh, error: "stopped here" })]);
    await stop(r);

    const again = (await relay({ db, relayUrls: [url] })).port;
    const to = `ws://127.0.0.1:${again}`;
    const root2 = await session(url, admin, roster, "root", { sid: root.sid, resume: root.resume }, to);
    root2.c.send(seal(roster, admin, root, ["writer@laptop"], 2, member.id));
    expect((await root2.c.nextOf("sent"))["results"]).toEqual([{ to: "writer@laptop", status: "queued" }]);
    const back = await session(url, member, roster, "writer", { sid: writer.sid, resume: writer.resume }, to);
    expect(await back.c.nextOf("deliver")).toMatchObject({ cursor: 1, msg: { seq: 2 } });
    back.c.send({ t: "ack", cursor: 1 });
    root2.c.send(seal(roster, admin, root, ["writer@laptop"], 3, member.id));
    expect(await back.c.nextOf("deliver")).toMatchObject({ cursor: 2, msg: { seq: 3 } });
  });

  it("a stop after a room's history entry was written leaves the room usable", async () => {
    const r = await relay();
    const url = r.relayUrls[0]!;
    const { admin, member, roster, root } = await mesh(url);
    const writer = await session(url, member, roster, "writer");
    writer.c.send({ t: "room.join", room: "#ops" });
    await writer.c.nextOf("room.joined");
    stopAfter("addHistory");
    root.c.send(seal(roster, admin, root, ["#ops"], 1, [admin.id, member.id]));
    await root.c.closed;
    const root2 = await session(url, admin, roster, "root", { sid: root.sid, resume: root.resume });
    root2.c.send(seal(roster, admin, root, ["#ops"], 2, [admin.id, member.id]));
    expect((await root2.c.nextOf("sent"))["results"]).toEqual([{ to: "writer@laptop", status: "routed" }]);
  });

  it("a stop after a roster was stored does not leave the mesh with sessions of a device it revoked", async () => {
    const r = await relay();
    const url = r.relayUrls[0]!;
    const { admin, member, roster, root } = await mesh(url);
    await session(url, member, roster, "writer");
    const next = nextRoster(roster, { revoke: [member.id] }, admin, Date.now());
    stopAfter("insertRoster");
    root.c.send({ t: "roster.publish", roster: next });
    await root.c.closed;
    const root2 = await session(url, admin, roster, "root", { sid: root.sid, resume: root.resume });
    expect(root2.ready["roster"]).toEqual(roster);
    root2.c.send({ t: "roster.publish", roster: next });
    expect((await root2.c.nextOf("roster"))["chain"]).toEqual([next]);
  });

  it("handles no frame after one that failed, so a message sent again is not older than one that got through", async () => {
    const r = await relay();
    const url = r.relayUrls[0]!;
    const { admin, member, roster, root } = await mesh(url);
    const writer = await session(url, member, roster, "writer");
    stopAfter("enqueue");
    for (const seq of [1, 2]) root.c.send(seal(roster, admin, root, ["writer@laptop"], seq, member.id));
    await root.c.closed;
    const root2 = await session(url, admin, roster, "root", { sid: root.sid, resume: root.resume });
    root2.c.send(seal(roster, admin, root, ["writer@laptop"], 1, member.id));
    expect(await writer.c.nextOf("deliver")).toMatchObject({ msg: { seq: 1 } });
  });

  it("sends nothing before the commit: another connection to the database sees what a frame tells", async () => {
    const db = join(await scratchDir(), "relay.db");
    const r = await relay({ db });
    const url = r.relayUrls[0]!;
    const { admin, member, roster, root } = await mesh(url);
    await session(url, member, roster, "writer");
    const other = new DatabaseSync(db, { readOnly: true });
    onTestFinished(() => other.close());
    const seen: [string, unknown][] = [];
    const send = WebSocket.prototype.send as (this: WebSocket, ...args: unknown[]) => void;
    const spy = vi.spyOn(WebSocket.prototype, "send").mockImplementation(function (this: WebSocket, ...args: unknown[]) {
      const t = (JSON.parse(String(args[0])) as { t: string }).t;
      if ((this as unknown as { _isServer: boolean })._isServer) seen.push([t, other.prepare("SELECT delivered FROM sessions WHERE name = 'writer'").get()!["delivered"]]);
      send.apply(this, args);
    } as never);
    onTestFinished(() => void spy.mockRestore());
    root.c.send(seal(roster, admin, root, ["writer@laptop"], 1, member.id));
    await root.c.nextOf("sent");
    expect(seen).toEqual([["deliver", 1], ["sent", 1]]);
  });

  it("a sign-in that fails takes nothing from the connection that has the session", async () => {
    const r = await relay();
    const url = r.relayUrls[0]!;
    const { admin, member, roster, root } = await mesh(url);
    const writer = await session(url, member, roster, "writer");
    // The last thing a sign-in does, after it took the session over.
    stopAfter("trimExpiries");
    const late = await session(url, member, roster, "writer", { sid: writer.sid, resume: writer.resume }).catch((e: Error) => e.message);
    expect(late).toBe("closed 1011");
    root.c.send(seal(roster, admin, root, ["writer@laptop"], 1, member.id));
    expect(await writer.c.nextOf("deliver")).toMatchObject({ cursor: 1 });
  });

  it("forgets what it worked out in memory when the commit fails, and tells nobody of it", async () => {
    const r = await relay();
    const url = r.relayUrls[0]!;
    const { admin, member, roster, root } = await mesh(url);
    const writer = await session(url, member, roster, "writer");
    const next = nextRoster(roster, { revoke: [member.id] }, admin, Date.now());
    failCommitAfter("onMessage");
    root.c.send({ t: "roster.publish", roster: next });
    expect(await root.c.closed).toEqual({ code: 1011, reason: "relay error" });
    const root2 = await session(url, admin, roster, "root", { sid: root.sid, resume: root.resume });
    expect(root2.ready["roster"]).toEqual(roster);
    failCommitAfter("onMessage");
    root2.c.send(seal(roster, admin, root, ["writer@laptop"], 1, member.id));
    await root2.c.closed;
    const root3 = await session(url, admin, roster, "root", { sid: root.sid, resume: root.resume });
    root3.c.send(seal(roster, admin, root, ["writer@laptop"], 2, member.id));
    expect(await writer.c.nextOf("deliver")).toMatchObject({ cursor: 1, msg: { seq: 2 } });
  });

  /** The next call of a relay's `method` fails. */
  const failOnce = (method: "onOpen" | "onClose" | "tick") => {
    const spy = vi.spyOn(MeshRelay.prototype, method).mockImplementationOnce(() => {
      throw new Error(`no ${method}`);
    });
    onTestFinished(() => void spy.mockRestore());
  };

  it("closes a socket it could not open, and gives its place before auth back", async () => {
    const r = await relay({ limits: { preAuthSocketsPerSource: 2 } });
    const { roster } = await mesh(r.relayUrls[0]!);
    const path = `${r.relayUrls[0]}/v1/${roster.mesh}`;
    for (let i = 0; i < 2; i++) {
      failOnce("onOpen");
      expect((await new Dial(path).closed).code).toBe(1011);
    }
    await vi.waitFor(async () => {
      const c = new Dial(path);
      c.ws.on("error", () => undefined);
      const first = await Promise.race([c.next().then((f) => f["t"]), c.closed.then(() => "closed")]);
      c.ws.close();
      expect(first).toBe("hello");
    });
  });

  it("marks a session offline with the next event when its close could not be handled", async () => {
    const r = await relay();
    const url = r.relayUrls[0]!;
    const { member, roster, root } = await mesh(url);
    const writer = await session(url, member, roster, "writer");
    failOnce("onClose");
    writer.c.ws.close();
    await vi.waitFor(() => expect(r.lines.join()).toContain("no onClose"));
    root.c.send({ t: "peers" });
    await vi.waitFor(async () => expect((await root.c.nextOf("peers"))["peers"]).toMatchObject([{ address: "writer@laptop", status: "offline" }]));
  });

  it("a sweep that fails is logged, and the next one runs", async () => {
    const r = await relay({ tickMs: 20 });
    await mesh(r.relayUrls[0]!);
    const tick = vi.spyOn(MeshRelay.prototype, "tick");
    onTestFinished(() => void tick.mockRestore());
    tick.mockImplementationOnce(() => {
      throw new Error("no tick");
    });
    await vi.waitFor(() => expect(r.lines.join()).toContain('"error":"no tick"'));
    const calls = tick.mock.calls.length;
    await vi.waitFor(() => expect(tick.mock.calls.length).toBeGreaterThan(calls));
  });

  it("reports the error itself when the database ended the transaction on its own", () => {
    const raw = new DatabaseSync(":memory:");
    const db = sqlDb(raw);
    const full = () =>
      db.transaction(() => {
        raw.exec("ROLLBACK");
        throw new Error("database or disk is full");
      });
    expect(full).toThrow("database or disk is full");
    db.transaction(() => undefined);
  });
});

describe("a database a relay of before stopped on in the middle of an event", () => {
  /** A mesh with sessions `root` and `writer`, its relay stopped, `sql` run on its database, and a relay started on it again. */
  async function after(sql: (mesh: string, writer: string) => [string, ...(string | number)[]][], before: (w: Awaited<ReturnType<typeof mesh>> & { writer: Awaited<ReturnType<typeof session>>; send: (to: string, seq: number) => void }) => Promise<unknown>) {
    const db = join(await scratchDir(), "relay.db");
    const r = await relay({ db });
    const url = r.relayUrls[0]!;
    const w = await mesh(url);
    const writer = await session(url, w.member, w.roster, "writer");
    const from = w.root;
    const frame = (to: string, seq: number) => seal(w.roster, w.admin, from, [to], seq, [w.admin.id, w.member.id]);
    await before({ ...w, writer, send: (to, seq) => w.root.c.send(frame(to, seq)) });
    await stop(r);
    const raw = new DatabaseSync(db);
    for (const [text, ...params] of sql(w.roster.mesh, writer.sid)) raw.prepare(text).run(...params);
    raw.close();
    const again = await relay({ db, relayUrls: [url] });
    const at = `ws://127.0.0.1:${again.port}`;
    const root = await session(url, w.admin, w.roster, "root", { sid: w.root.sid, resume: w.root.resume }, at);
    const back = (cursor?: number) => session(url, w.member, w.roster, "writer", { sid: writer.sid, resume: writer.resume, ...(cursor === undefined ? {} : { cursor }) }, at);
    return { lines: again.lines, root, back, send: (to: string, seq: number) => root.c.send(frame(to, seq)) };
  }

  it("delivers the message whose cursor was not counted, and every one after it", async () => {
    const w = await after(
      (mesh, sid) => [["UPDATE sessions SET nextCursor = 1 WHERE mesh = ? AND sid = ?", mesh, sid]],
      async ({ writer, send, root }) => {
        writer.c.ws.close();
        await root.c.nextOf("peer");
        send("writer@laptop", 1);
        await root.c.nextOf("sent");
      },
    );
    expect(w.lines).toContain(JSON.stringify({ event: "repaired", rows: 1 }));
    const writer = await w.back();
    expect(await writer.c.nextOf("deliver")).toMatchObject({ cursor: 1, msg: { seq: 1 } });
    writer.c.send({ t: "ack", cursor: 1 });
    w.send("writer@laptop", 2);
    expect(await writer.c.nextOf("deliver")).toMatchObject({ cursor: 2, msg: { seq: 2 } });
  });

  /** `writer` got a message at cursor 1, which it holds, and the relay has no record that it was acknowledged. */
  const unacknowledged = async (mark: string) =>
    after(
      (mesh, sid) => [["UPDATE sessions SET acked = 0, delivered = 1 WHERE mesh = ? AND sid = ?", mesh, sid], [mark]],
      async ({ writer, send, root }) => {
        writer.c.ws.close();
        await root.c.nextOf("peer");
        send("writer@laptop", 1);
        await root.c.nextOf("sent");
      },
    );

  it("delivers new mail at a cursor the client holds and the relay did not know of, on the first start with this version", async () => {
    const w = await unacknowledged("DELETE FROM wim_meta WHERE k = 'repaired'");
    const writer = await w.back(1);
    expect(await writer.c.nextOf("deliver")).toMatchObject({ cursor: 2, msg: { seq: 1 } });
  });

  it("does not send mail a client holds again after any later start", async () => {
    const w = await unacknowledged("SELECT 1");
    expect(w.lines.join()).not.toContain("repaired");
    const writer = await w.back(1);
    w.send("writer@laptop", 2);
    expect(await writer.c.nextOf("deliver")).toMatchObject({ cursor: 2, msg: { seq: 2 } });
  });

  it("delivers a message that lies at a cursor its session had acknowledged before", async () => {
    const w = await after(
      // The next message took cursor 1 again, after the one before it was acknowledged there.
      (mesh, sid) => [["UPDATE sessions SET acked = 1, delivered = 1, nextCursor = 2 WHERE mesh = ? AND sid = ?", mesh, sid]],
      async ({ writer, send, root }) => {
        writer.c.ws.close();
        await root.c.nextOf("peer");
        send("writer@laptop", 1);
        await root.c.nextOf("sent");
      },
    );
    const writer = await w.back(1);
    expect(await writer.c.nextOf("deliver")).toMatchObject({ cursor: 2, msg: { seq: 1 } });
    writer.c.send({ t: "ack", cursor: 2 });
    w.send("writer@laptop", 2);
    expect(await writer.c.nextOf("deliver")).toMatchObject({ cursor: 3, msg: { seq: 2 } });
  });

  it("takes messages to a room again whose history was ahead of its cursor", async () => {
    const w = await after(
      (mesh) => [["UPDATE rooms SET nextCursor = 1 WHERE mesh = ?", mesh]],
      async ({ writer, send, root }) => {
        writer.c.send({ t: "room.join", room: "#ops" });
        await writer.c.nextOf("room.joined");
        send("#ops", 1);
        await root.c.nextOf("sent");
      },
    );
    w.send("#ops", 2);
    expect((await w.root.c.nextOf("sent"))["results"]).toEqual([{ to: "writer@laptop", status: "queued" }]);
    w.root.c.send({ t: "room.history", room: "#ops" });
    expect((await w.root.c.nextOf("room.history"))["msgs"]).toMatchObject([{ cursor: 1 }, { cursor: 2 }]);
  });
});
