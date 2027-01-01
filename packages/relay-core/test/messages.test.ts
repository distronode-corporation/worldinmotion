// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { CLOSE, b64u, leaseKey, randomBytes, ulid } from "@worldinmotion/protocol";
import { describe, expect, it, vi } from "vitest";
import { ENDED_TRIM_BATCH } from "../src/store.ts";
import { Client, Harness, KINDS, MESH, publish, world } from "./helpers.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** A mesh with the admin's root session plus `a` on laptop and `b` on server. */
function pair(kind: (typeof KINDS)[number], config = {}) {
  const w = world(kind, ["laptop", "server"], config);
  const a = new Client(w.h, w.members[0]!, "writer");
  const b = new Client(w.h, w.members[1]!, "reviewer");
  a.connect();
  b.connect();
  w.root.conn.take();
  a.conn.take();
  return { ...w, a, b };
}

describe.each(KINDS)("send and deliver (%s store)", (kind) => {
  it("routes to an online session and queues for an offline one, then replays in order", () => {
    const { h, a, b } = pair(kind);
    b.conn.take();
    expect(a.send([b.address])["results"]).toEqual([{ to: "reviewer@server", status: "routed" }]);
    expect(b.conn.take()).toMatchObject([{ t: "deliver", cursor: 1, msg: { from: { sid: a.sid } } }]);
    h.drop(b.conn);
    expect(a.conn.last("peer")["peer"]).toMatchObject({ address: "reviewer@server", status: "offline" });
    const ids = [a.send([b.address]), a.send([b.address])].map((s) => {
      expect(s["results"]).toEqual([{ to: "reviewer@server", status: "queued" }]);
      return s["id"];
    });
    // Reconnect holding cursor 1: only the two queued messages arrive, oldest first, no duplicate.
    const frames = b.connect({ cursor: 1 });
    expect(frames[0]).toMatchObject({ t: "ready", cursor: 1, name: "reviewer" });
    expect(frames.filter((f) => f["t"] === "deliver").map((f) => [f["cursor"], f["msg"]["id"]])).toEqual([
      [2, ids[0]],
      [3, ids[1]],
    ]);
    b.frame({ t: "ack", cursor: 3 });
    expect(h.store.queueCount(b.sid)).toBe(0);
  });

  it("replays everything unacknowledged without a resume cursor, and never acks past what was delivered", () => {
    const { h, a, b } = pair(kind);
    a.send([b.address]);
    a.send([b.address]);
    h.drop(b.conn);
    const frames = b.connect({ cursor: 99 });
    expect(frames[0]!["cursor"]).toBe(2);
    h.drop(b.conn);
    a.send([b.address]);
    expect(b.connect().filter((f) => f["t"] === "deliver").map((f) => f["cursor"])).toEqual([3]);
  });

  it("refuses an ack beyond the highest delivered cursor and ignores an old one", () => {
    const { a, b } = pair(kind);
    b.conn.take();
    expect(b.frame({ t: "ack", cursor: 1 })).toEqual([{ t: "error", code: "malformed", message: "ack beyond the highest delivered cursor", ref: "ack" }]);
    a.send([b.address]);
    b.frame({ t: "ack", cursor: 1 });
    expect(b.frame({ t: "ack", cursor: 0 })).toEqual([]);
  });

  it("checks from against the connection and the mesh", () => {
    const { a, b } = pair(kind);
    const f = a.seal([b.address]);
    const forged = { ...f, from: { ...f.from, session: "someone" } };
    expect(a.frame(forged)).toEqual([{ t: "error", code: "unauthorized", message: "from does not match this connection", ref: f.id }]);
    expect(a.frame({ ...f, from: { ...f.from, sid: ulid() } })[0]!["code"]).toBe("unauthorized");
    expect(a.frame({ ...f, from: { ...f.from, device: b.d.id } })[0]!["code"]).toBe("unauthorized");
    expect(a.frame({ ...f, mesh: b64u.encode(new Uint8Array(16)) })[0]).toMatchObject({ code: "malformed", message: "wrong mesh" });
  });

  it("answers unknown, ended and invalid per address, once per session however often it is named", () => {
    const { a, b } = pair(kind);
    const results = a.send([b.address, b.address, "nobody@server", "x@nowhere"])["results"];
    expect(results).toEqual([
      { to: "nobody@server", status: "unknown" },
      { to: "x@nowhere", status: "unknown" },
      { to: "reviewer@server", status: "routed" },
    ]);
    // A box only for the laptop: the server session cannot read it.
    expect(a.send([b.address], { recipients: [a.d.id] })["results"]).toEqual([{ to: "reviewer@server", status: "invalid" }]);
    b.frame({ t: "bye", ended: true });
    expect(a.send([b.address])["results"]).toEqual([{ to: "reviewer@server", status: "ended" }]);
  });

  it("lets a session address itself explicitly", () => {
    const { a } = pair(kind);
    expect(a.send([a.address])["results"]).toEqual([{ to: "writer@laptop", status: "routed" }]);
    expect(a.conn.of("deliver")).toHaveLength(1);
  });

  it("broadcasts to every other live session, siblings and offline ones included", () => {
    const { h, w, a, b, root } = { ...pair(kind), w: undefined };
    void w;
    const sibling = new Client(h, a.d, "tester");
    sibling.connect();
    h.drop(b.conn);
    const results = a.send(["*"])["results"] as { to: string; status: string }[];
    expect(results.sort((x, y) => x.to.localeCompare(y.to))).toEqual([
      { to: "reviewer@server", status: "queued" },
      { to: "root@admin", status: "routed" },
      { to: "tester@laptop", status: "routed" },
    ]);
    expect(a.conn.of("deliver")).toHaveLength(0);
    expect(root.conn.of("deliver")).toHaveLength(1);
  });

  it("skips ended sessions in a broadcast", () => {
    const { a, b } = pair(kind);
    b.frame({ t: "bye", ended: true });
    expect(a.send(["*"])["results"]).toEqual([{ to: "root@admin", status: "routed" }]);
  });

  it("answers unknown for a broadcast that reaches nobody", () => {
    const w = world(kind);
    expect(w.root.send(["*"])["results"]).toEqual([{ to: "*", status: "unknown" }]);
  });

  it("refuses a message id another session already used, and merges a sender's own retry", () => {
    const { h, a, b, root } = pair(kind);
    const f = a.seal([b.address]);
    a.frame(f);
    a.frame(a.seal([root.address], { id: f.id }));
    expect(h.store.getMessage(f.id)!.rcpts.sort()).toEqual([b.sid, root.sid].sort());
    const stolen = b.seal([a.address], { id: f.id });
    b.conn.take();
    expect(b.frame(stolen)).toEqual([{ t: "error", code: "malformed", message: "message id already used", ref: f.id }]);
  });

  it("holds 50 messages per queue and 10 from any one sender device", () => {
    const w = world(kind, ["laptop", "server", "box2", "box3", "box4", "box5"]);
    const target = new Client(w.h, w.members[1]!, "inbox");
    target.connect();
    w.h.drop(target.conn);
    const senders = [0, 2, 3, 4, 5].map((i) => {
      const c = new Client(w.h, w.members[i]!, "s");
      c.connect();
      return c;
    });
    for (const s of senders) {
      for (let i = 0; i < 10; i++) expect(s.send([target.address])["results"][0]["status"]).toBe("queued");
    }
    // Each device used its share; the queue is now full for anyone.
    expect(senders[0]!.send([target.address])["results"][0]["status"]).toBe("full");
    expect(w.root.send([target.address])["results"][0]["status"]).toBe("full");
  });

  it("rate limits sends at a burst of 20, refilling at 60 a minute", () => {
    const { h, a, b } = pair(kind, { limits: { queuePerSenderDevice: 50 } });
    for (let i = 0; i < 20; i++) a.send([b.address]);
    expect(a.send([b.address, "x@y"])["results"]).toEqual([
      { to: "reviewer@server", status: "limited" },
      { to: "x@y", status: "limited" },
    ]);
    h.now += 1000;
    expect(a.send([b.address])["results"][0]["status"]).toBe("routed");
  });

  it("rate limits broadcasts at 6 a minute without spending a send", () => {
    const { a, b } = pair(kind);
    for (let i = 0; i < 6; i++) a.send(["*"]);
    expect(a.send(["*"])["results"]).toEqual([{ to: "*", status: "limited" }]);
    expect(a.send([b.address])["results"][0]["status"]).toBe("routed");
  });

  it("limits fanned-out bytes per sender device", () => {
    const { a, b } = pair(kind, { limits: { fanoutBytesPerMinute: 6000 } });
    const first = a.send([b.address, "root@admin"]);
    expect(first["results"].map((r: { status: string }) => r.status)).toEqual(["routed", "routed"]);
    expect(a.send(["*"])["results"].map((r: { status: string }) => r.status)).toEqual(["limited", "limited"]);
  });

  it("checks the frame limit after auth without closing", () => {
    const { a } = pair(kind, { limits: { frameBytes: 2000 } });
    expect(a.frame(JSON.stringify({ t: "ping", pad: "x".repeat(2000) }))).toEqual([{ t: "error", code: "too_large", message: "frame is too large" }]);
    expect(a.frame("[1]")).toEqual([{ t: "error", code: "malformed", message: "malformed" }]);
    expect(a.frame('{"t":"ping","t":"ping"}')[0]!["code"]).toBe("duplicate_key");
    expect(a.frame({ t: "teleport" })).toEqual([{ t: "error", code: "unknown_type", message: "unknown_type", ref: "teleport" }]);
    expect(a.frame({ t: "ping" })).toEqual([{ t: "pong" }]);
    expect(a.conn.closed).toBeUndefined();
  });
});

describe.each(KINDS)("receipts and expiry (%s store)", (kind) => {
  it("forwards a receipt from an addressee with its own address, and drops the rest", () => {
    const { a, b, root } = pair(kind);
    const id = a.send([b.address])["id"] as string;
    b.frame({ t: "receipt", id, to: "spoof@admin", status: "delivered" });
    expect(a.conn.last()).toEqual({ t: "receipt", id, to: "reviewer@server", status: "delivered" });
    a.conn.take();
    root.conn.take();
    root.frame({ t: "receipt", id, to: root.address, status: "held" });
    b.frame({ t: "receipt", id: ulid(), to: b.address, status: "held" });
    expect(a.conn.take()).toEqual([]);
    expect(b.frame({ t: "receipt", id, to: b.address, status: "expired" })[0]).toMatchObject({ code: "malformed", ref: "receipt" });
    a.frame({ t: "bye", ended: false });
    b.conn.take();
    expect(b.frame({ t: "receipt", id, to: b.address, status: "refused" })).toEqual([]);
  });

  it("lists read receipts in ready, and forwards a read receipt only from an addressee, as any receipt", () => {
    const w = world(kind, ["laptop", "server"]);
    const a = new Client(w.h, w.members[0]!, "writer");
    const b = new Client(w.h, w.members[1]!, "reviewer");
    const root = w.root;
    expect(a.connect().find((f) => f["t"] === "ready")).toMatchObject({ t: "ready", features: ["read", "blobSize"] });
    b.connect();
    const id = a.send([b.address])["id"] as string;
    for (const c of [root, a, b]) c.conn.take();
    b.frame({ t: "receipt", id, to: b.address, status: "delivered" });
    b.frame({ t: "receipt", id, to: "spoof@admin", status: "read" });
    expect(a.conn.take()).toEqual([
      { t: "receipt", id, to: "reviewer@server", status: "delivered" },
      { t: "receipt", id, to: "reviewer@server", status: "read" },
    ]);
    // Not an addressee, or no message the relay remembers: dropped without an answer.
    root.conn.take();
    expect(root.frame({ t: "receipt", id, to: root.address, status: "read" })).toEqual([]);
    expect(b.frame({ t: "receipt", id: ulid(), to: b.address, status: "read" })).toEqual([]);
    expect(a.conn.take()).toEqual([]);
  });

  it("expires queued messages after 24 hours with an expired receipt to an online sender", () => {
    const { h, a, b } = pair(kind);
    h.drop(b.conn);
    const id = a.send([b.address])["id"];
    h.advance(DAY - 1);
    expect(h.store.queueCount(b.sid)).toBe(1);
    h.advance(1);
    expect(h.store.queueCount(b.sid)).toBe(0);
    expect(a.conn.last("receipt")).toEqual({ t: "receipt", id, to: "reviewer@server", status: "expired" });
  });

  it("never holds a box for an offline device past the 72-hour retention, even when a host raises the queue lifetime", () => {
    // The queue lifetime (24 hours by default) is a box's whole life on the relay: an undelivered
    // direct box goes with its expired receipt and never outlives the recipient's prekey secret.
    const { h, a, b } = pair(kind, { limits: { queueLifetimeMs: 7 * DAY } });
    h.drop(b.conn);
    const id = a.send([b.address])["id"];
    h.advance(72 * HOUR - 1);
    expect(h.store.queueCount(b.sid)).toBe(1);
    h.advance(1);
    expect(h.store.queueCount(b.sid)).toBe(0);
    expect(a.conn.last("receipt")).toEqual({ t: "receipt", id, to: "reviewer@server", status: "expired" });
  });

  it("counts the queue in a sweep only for a session that could be deleted", () => {
    const { h, a, b } = pair(kind);
    // Ten sessions of one device that each said bye { ended: true }: tombstones a sweep keeps.
    for (let i = 0; i < 10; i++) {
      const s = new Client(h, a.d, `t${i}`);
      s.connect();
      s.frame({ t: "bye", ended: true });
    }
    h.drop(b.conn);
    const counted: string[] = [];
    const queueCount = h.store.queueCount.bind(h.store);
    h.store.queueCount = (sid, k) => {
      counted.push(sid);
      return queueCount(sid, k);
    };
    // Live sessions, tombstones and a session offline for less than a day: no query.
    h.advance(DAY - 1);
    expect(counted).toEqual([]);
    // Offline for a day: its queue is counted (twice, messages and CI notices), and it goes.
    h.advance(1);
    expect(counted).toEqual([b.sid, b.sid]);
    expect(h.store.getSession(b.sid)).toBeUndefined();
  });

  it("drops the expired receipt when the sender is offline or gone", () => {
    const { h, a, b, root } = pair(kind);
    h.drop(b.conn);
    a.send([b.address]);
    root.send([b.address]);
    a.frame({ t: "bye", ended: false });
    h.drop(root.conn);
    h.advance(DAY);
    // Both senders' sessions were offline for a day with empty queues, so they are gone too.
    expect(h.store.getSession(a.sid)).toBeUndefined();
    expect(h.store.queueCount(b.sid)).toBe(0);
  });
});

describe.each(KINDS)("sessions and names (%s store)", (kind) => {
  it("takes over an offline name and queue by resume proof, with a new sid", () => {
    const { h, a, b } = pair(kind);
    h.drop(b.conn);
    a.send([b.address]);
    const restarted = new Client(h, b.d, "reviewer", { resume: b.resume });
    const frames = restarted.connect();
    expect(frames[0]).toMatchObject({ name: "reviewer", sid: restarted.sid });
    expect(frames.filter((f) => f["t"] === "deliver")).toHaveLength(1);
    expect(h.store.getSession(b.sid)).toBeUndefined();
    // Receipts now route to the new sid as well.
    const id = restarted.send([a.address])["id"];
    a.frame({ t: "receipt", id, to: a.address, status: "delivered" });
    expect(restarted.conn.last()).toMatchObject({ t: "receipt", id });
  });

  it("gives name-N without proof, and while the holder is online", () => {
    const { h, b } = pair(kind);
    const intruder = new Client(h, b.d, "reviewer");
    intruder.connect();
    expect(intruder.name).toBe("reviewer-2");
    h.drop(b.conn);
    const third = new Client(h, b.d, "reviewer");
    third.connect();
    expect(third.name).toBe("reviewer-3");
  });

  it("keeps a long name within 32 characters when numbering it", () => {
    const { h, b } = pair(kind);
    const long = "a".repeat(32);
    new Client(h, b.d, long).connect();
    const second = new Client(h, b.d, long);
    second.connect();
    expect(second.name).toBe(`${"a".repeat(30)}-2`);
  });

  it("reclaims its own offline row by sid, renaming if its name was taken meanwhile", () => {
    const { h, b } = pair(kind);
    h.drop(b.conn);
    const taker = new Client(h, b.d, "reviewer");
    taker.connect();
    expect(taker.name).toBe("reviewer-2");
    const again = new Client(h, b.d, "reviewer", { sid: b.sid, resume: b.resume });
    again.connect();
    expect(again.ready).toMatchObject({ sid: b.sid, name: "reviewer" });
    // A sid alone does not reclaim an offline row: it appears in peer rows.
    h.drop(taker.conn);
    const bySid = new Client(h, b.d, "reviewer-2", { sid: taker.sid });
    expect(bySid.connect()[0]).toMatchObject({ code: "unauthorized", message: "the session id is not available without its resume secret" });
  });

  it("keeps a numbered name while mail for it waits under that name, and gives the other back after", () => {
    const { h, a, b } = pair(kind);
    const panel = new Client(h, b.d, "reviewer");
    panel.connect();
    h.drop(panel.conn);
    a.send(["reviewer-2@server"]);
    b.frame({ t: "bye", ended: true });
    const back = () => new Client(h, b.d, "reviewer", { sid: panel.sid, resume: panel.resume });
    const first = back();
    const frames = first.connect();
    expect(frames[0]).toMatchObject({ t: "ready", name: "reviewer-2" });
    expect(frames).toContainEqual(expect.objectContaining({ t: "deliver", cursor: 1 }));
    // Still unread: the next connection does not take the name from under it either.
    h.drop(first.conn);
    const second = back();
    expect(second.connect()[0]).toMatchObject({ t: "ready", name: "reviewer-2" });
    h.drop(second.conn);
    // A client that says it holds the message has nothing waiting any more.
    expect(back().connect({ cursor: 1 })[0]).toMatchObject({ t: "ready", name: "reviewer", cursor: 1 });
  });

  it("lets a name go though other mail waits: a broadcast and a room reach the session under any", () => {
    const { h, a, b } = pair(kind);
    const panel = new Client(h, b.d, "reviewer");
    panel.connect();
    panel.frame({ t: "room.join", room: "#r" });
    h.drop(panel.conn);
    a.send(["*"]);
    a.send(["#r"]);
    b.frame({ t: "bye", ended: true });
    const back = new Client(h, b.d, "reviewer", { sid: panel.sid, resume: panel.resume });
    const frames = back.connect();
    expect(frames[0]).toMatchObject({ t: "ready", name: "reviewer" });
    expect(frames.filter((f) => f["t"] === "deliver")).toHaveLength(2);
  });

  it("replaces a live connection for the same sid only with the resume secret", () => {
    const { h, b } = pair(kind);
    const wrong = new Client(h, b.d, "reviewer", { sid: b.sid });
    wrong.connect();
    expect(wrong.conn.closed?.code).toBe(CLOSE.unauthorized);
    const right = new Client(h, b.d, "reviewer", { sid: b.sid, resume: b.resume });
    expect(right.connect()[0]).toMatchObject({ t: "ready", name: "reviewer" });
    expect(b.conn.closed).toEqual({ code: CLOSE.replaced, reason: "replaced by a new connection" });
    // The replaced socket's late close does not take the session offline.
    h.relay.onClose(b.conn);
    expect(h.store.getSession(b.sid)!.conn).toBe(right.conn.id);
  });

  it("refuses a sid held by another device or a session that ended", () => {
    const { h, a, b } = pair(kind);
    const thief = new Client(h, b.d, "x", { sid: a.sid });
    expect(thief.connect()[0]).toMatchObject({ code: "unauthorized", message: "the session id is not available" });
    a.frame({ t: "bye", ended: true });
    const back = new Client(h, a.d, "writer", { sid: a.sid, resume: a.resume });
    back.connect();
    expect(back.conn.closed?.code).toBe(CLOSE.unauthorized);
  });

  it("caps sessions per device and per mesh", () => {
    const w = world(kind, ["laptop"], { limits: { sessionsPerDevice: 2, sessionsPerMesh: 3 } });
    const d = w.members[0]!;
    new Client(w.h, d, "one").connect();
    new Client(w.h, d, "two").connect();
    const three = new Client(w.h, d, "three");
    expect(three.connect()[0]).toMatchObject({ code: "limited", ref: "auth" });
    expect(three.conn.closed?.code).toBe(CLOSE.limited);
    const extra = new Client(w.h, w.admin, "extra");
    extra.connect();
    expect(extra.conn.closed?.code).toBe(CLOSE.limited);
  });

  describe("a connection the host no longer lists, whose close it has not told yet", () => {
    const deploy = leaseKey(MESH, "deploy");
    /** Two sessions online, and the connection of `b` gone like that. */
    const gone = () => {
      const w = world(kind, ["laptop"], { ci: true });
      const b = new Client(w.h, w.members[0]!, "b");
      b.connect();
      const old = b.conn;
      w.h.conns.delete(old.id);
      return { w, b, old };
    };
    const arrives = (w: ReturnType<typeof world>, b: Client): void => {
      expect(w.root.send([b.address])).toMatchObject({ t: "sent", results: [{ status: "routed" }] });
      expect(b.conn.of("deliver")).toHaveLength(1);
      expect(w.root.frame({ t: "peers" })[0]!["peers"]).toEqual([expect.objectContaining({ address: "b@laptop", status: "idle" })]);
    };

    it("gives its session to the connection that signs in again, and its late close takes nothing back", () => {
      const { w, b, old } = gone();
      expect(b.connect()[0]).toMatchObject({ t: "ready", sid: b.sid, name: "b" });
      expect(old.closed).toBeUndefined();
      w.h.relay.onClose(old);
      arrives(w, b);
      // The one that has the session still takes it offline.
      w.h.drop(b.conn);
      expect(w.root.frame({ t: "peers" })[0]!["peers"]).toEqual([expect.objectContaining({ address: "b@laptop", status: "offline" })]);
    });

    it.each([false, true])("has no say over that session any more: a late bye (ended: %s) is not taken", (ended) => {
      const { w, b, old } = gone();
      b.connect();
      old.take();
      w.h.sendFrame(old, { t: "bye", ended });
      w.h.sendFrame(old, { t: "peers" });
      expect(old.take()).toEqual([]);
      w.h.relay.onClose(old);
      arrives(w, b);
    });

    /** That, after another connection had the session and left it offline in order, holding mail, a lease, a room and a card. */
    const passedOn = (rebuilt: boolean) => {
      const { w, b, old } = gone();
      w.h.store.putCard(b.sid, "{}");
      b.connect();
      b.frame({ t: "room.join", room: "#ops" });
      const lease = b.frame({ t: "lease.acquire", key: deploy, ttl: 60_000 }).find((f) => f["t"] === "lease")!;
      w.h.drop(b.conn);
      if (rebuilt) w.h.hibernate();
      expect(w.root.send([b.address], { text: "kept" })).toMatchObject({ results: [{ status: "queued" }] });
      return { w, b, old, token: lease["token"] as number };
    };
    /** Every change that `fn` makes to the store, by the method's name. */
    const changes = (w: ReturnType<typeof world>, fn: () => void): string[] => {
      const made: string[] = [];
      const store = w.h.store as unknown as Record<string, (...a: unknown[]) => unknown>;
      const names = Object.getOwnPropertyNames(Object.getPrototypeOf(store)).filter((n) => /^(put|delete|drop|dequeue|enqueue|add|remove|insert|retire|next|trim|prune)/.test(n));
      const spies = names.map((n) => {
        const real = store[n]!;
        return vi.spyOn(store, n).mockImplementation((...a: unknown[]) => (made.push(n), real.apply(store, a)));
      });
      fn();
      for (const s of spies) s.mockRestore();
      return made;
    };

    it.each([false, true])("takes nothing from a session that another connection had since and left offline (rebuilt: %s)", (rebuilt) => {
      const { w, b, old } = passedOn(rebuilt);
      const before = { row: w.h.store.getSession(b.sid), lease: w.h.store.getLease(deploy), rooms: w.h.store.roomsOf(b.sid) };
      expect(changes(w, () => {
        w.h.sendFrame(old, { t: "bye", ended: true });
        w.h.relay.onClose(old);
      })).toEqual([]);
      expect({ row: w.h.store.getSession(b.sid), lease: w.h.store.getLease(deploy), rooms: w.h.store.roomsOf(b.sid) }).toEqual(before);
      expect(before).toMatchObject({ row: { conn: null, ended: null }, lease: { holder: b.sid }, rooms: ["#ops"] });
      expect(b.connect().filter((f) => f["t"] === "deliver")).toHaveLength(1);
    });

    it.each<[string, (x: ReturnType<typeof passedOn>) => Record<string, unknown>]>([
      ["ack", () => ({ t: "ack", cursor: 1 })],
      ["presence", () => ({ t: "presence", status: "busy" })],
      ["rename", () => ({ t: "rename", name: "other" })],
      ["notify_idle", ({ w }) => ({ t: "notify_idle", of: w.root.address })],
      ["room.join", () => ({ t: "room.join", room: "#more" })],
      ["room.leave", () => ({ t: "room.leave", room: "#ops" })],
      ["lease.acquire", () => ({ t: "lease.acquire", key: leaseKey(MESH, "other"), ttl: 60_000 })],
      ["lease.renew", ({ token }) => ({ t: "lease.renew", key: deploy, token, ttl: 60_000 })],
      ["lease.release", ({ token }) => ({ t: "lease.release", key: deploy, token })],
      ["lease.watch", () => ({ t: "lease.watch", key: deploy })],
      ["card.set", ({ b }) => ({ t: "card.set", msg: b.seal(["*"]) })],
      ["ci.rules", () => ({ t: "ci.rules", tags: [], gitlab: false })],
    ])("has its late %s not taken either", (_, frame) => {
      const x = passedOn(false);
      // Delivered once already, so that an ack could take it.
      x.b.connect();
      x.w.h.drop(x.b.conn);
      x.old.take();
      expect(changes(x.w, () => x.w.h.sendFrame(x.old, frame(x)))).toEqual([]);
      expect(x.old.take()).toEqual([]);
    });

    it.each([1, 2])("still sends what it sent just before it closed, %i rebuild(s) later, and its close tells the others", (rebuilds) => {
      const { w, b, old } = gone();
      for (let i = 0; i < rebuilds; i++) w.h.hibernate();
      w.root.conn.take();
      w.h.sendFrame(old, b.seal([w.root.address]));
      expect(w.root.conn.of("deliver")).toHaveLength(1);
      w.h.relay.onClose(old);
      expect(w.root.conn.last("peer")["peer"]).toMatchObject({ address: "b@laptop", status: "offline" });
    });

    it("still ends its session when the relay was rebuilt before that was handled, and nobody had it since", () => {
      const { w, b, old } = gone();
      w.h.hibernate();
      w.h.sendFrame(old, { t: "bye", ended: true });
      expect(w.h.store.getSession(b.sid)!.ended).toBe(w.h.now);
      expect(w.root.frame({ t: "peers" })[0]!["peers"]).toEqual([]);
    });

    it("leaves it offline when the relay was rebuilt twice: it goes from the list after a day, as any other", () => {
      const { w, b, old } = gone();
      w.h.hibernate();
      w.h.hibernate();
      w.h.sendFrame(old, { t: "bye", ended: true });
      w.h.relay.onClose(old);
      expect(w.h.store.getSession(b.sid)).toMatchObject({ conn: null, ended: null });
      const listed = () => w.root.frame({ t: "peers" })[0]!["peers"];
      w.h.advance(24 * 3_600_000 - 1);
      expect(listed()).toEqual([expect.objectContaining({ address: "b@laptop", status: "offline" })]);
      w.h.advance(1);
      expect(listed()).toEqual([]);
    });

    it("leaves the session ended when the connection that took it over ended it", () => {
      const { w, b, old } = gone();
      b.connect();
      b.frame({ t: "bye", ended: true });
      const row = w.h.store.getSession(b.sid);
      w.h.advance(1000);
      w.root.conn.take();
      w.h.relay.onClose(old);
      expect(w.h.store.getSession(b.sid)).toEqual(row);
      expect(w.root.conn.take()).toEqual([]);
    });

    it("may close after its device was revoked and its session forgotten", () => {
      const { w, b, old } = gone();
      publish(w, { revoke: [w.members[0]!.id] });
      expect(w.h.store.getSession(b.sid)).toBeUndefined();
      w.h.sendFrame(old, { t: "peers" });
      w.h.relay.onClose(old);
      expect(w.root.frame({ t: "peers" })[0]!["peers"]).toEqual([]);
    });
  });

  describe("a device at its session cap forgets a dead session (#225)", () => {
    const CAP = { limits: { sessionsPerDevice: 3, sessionsPerMesh: 6 } };

    /** A device at its cap of 3: sessions that went offline at T, T+1 min and T+2 min. */
    function full() {
      const w = world(kind, ["laptop"], CAP);
      const d = w.members[0]!;
      const gone = ["one", "two", "three"].map((name) => {
        const c = new Client(w.h, d, name);
        c.connect();
        w.h.drop(c.conn);
        w.h.now += MIN;
        return c;
      });
      return { ...w, d, gone };
    }

    it("forgets the session offline longest, frees its name, and tells the peers", () => {
      const { h, d, gone, root } = full();
      const [one, two, three] = gone as [Client, Client, Client];
      // `one` comes back and drops again, so it is now the newest offline, though created first.
      const again = new Client(h, d, "one", { sid: one.sid, resume: one.resume });
      again.connect();
      h.drop(again.conn);
      h.now += MIN;
      root.conn.take();
      const four = new Client(h, d, "four");
      expect(four.connect()[0]).toMatchObject({ t: "ready", name: "four" });
      expect(h.store.getSession(two.sid)).toBeUndefined();
      expect(h.store.getSession(one.sid)).toBeDefined();
      expect(h.store.getSession(three.sid)).toBeDefined();
      expect(h.logs).toContainEqual({ event: "evicted", fields: { device: d.id, offlineMs: 3 * MIN } });
      const peers = root.conn.last("peers")["peers"].map((p: { address: string }) => p.address);
      // The list goes out as `two` is forgotten, before `four` is admitted: the others stay in it.
      expect(peers).toEqual(expect.arrayContaining(["one@laptop", "three@laptop"]));
      expect(peers).not.toContain("two@laptop");
      // Then `three`, offline longest now; the forgotten `two` comes back as a new session, under
      // its own sid and name, and `one` makes room for it.
      h.now += MIN;
      expect(new Client(h, d, "five").connect()[0]).toMatchObject({ t: "ready", name: "five" });
      expect(h.store.getSession(three.sid)).toBeUndefined();
      const back = new Client(h, d, "two", { sid: two.sid, resume: two.resume });
      expect(back.connect()[0]).toMatchObject({ t: "ready", sid: two.sid, name: "two" });
      expect(h.store.getSession(one.sid)).toBeUndefined();
    });

    it("keeps a forgotten session's sid its device's: another device cannot take it, or its receipts", () => {
      const w = pairOf(1);
      const gone = new Client(w.h, w.d, "gone");
      gone.connect();
      const peer = new Client(w.h, w.s, "peer");
      peer.connect();
      // A message from `gone` whose receipt would route by its sid.
      const sent = gone.send(["peer@server"])["id"] as string;
      expect(sent).toEqual(expect.any(String));
      w.h.drop(gone.conn);
      w.h.now += MIN;
      expect(new Client(w.h, w.d, "next").connect()[0]).toMatchObject({ t: "ready" });
      expect(w.h.store.getSession(gone.sid)).toBeUndefined();
      // Another device presenting the forgotten sid is refused, so no receipt routed by it can
      // reach that device.
      const thief = new Client(w.h, w.s, "thief", { sid: gone.sid });
      expect(thief.connect()[0]).toMatchObject({ code: "unauthorized", message: "the session id is not available" });
      expect(w.h.store.getMessage(sent)!.sender).toBe(gone.sid);
    });

    it("drops a forgotten recipient from a message a retry merges into", () => {
      const w = pairOf(1);
      const gone = new Client(w.h, w.d, "gone");
      gone.connect();
      const peer = new Client(w.h, w.s, "peer");
      peer.connect();
      const f = peer.seal([gone.address]);
      peer.frame(f);
      gone.frame({ t: "ack", cursor: 1 });
      w.h.drop(gone.conn);
      w.h.now += MIN;
      expect(new Client(w.h, w.d, "next").connect()[0]).toMatchObject({ t: "ready" });
      expect(w.h.store.getSession(gone.sid)).toBeUndefined();
      expect(w.h.store.getMessage(f.id)!.rcpts).toEqual([gone.sid]);
      // The retry's row lives a queue lifetime from now, past the forgotten sid's binding: it must
      // not name that sid, or whoever took it later could answer for the message.
      peer.frame(peer.seal([w.root.address], { id: f.id }));
      expect(w.h.store.getMessage(f.id)!.rcpts).toEqual([w.root.sid]);
    });

    /** A device of cap `cap` on `laptop`, beside a `server` device for peers. */
    function pairOf(cap: number) {
      const w = world(kind, ["laptop", "server"], { limits: { sessionsPerDevice: cap, sessionsPerMesh: 12 } });
      return { ...w, d: w.members[0]!, s: w.members[1]! };
    }

    it("keeps a session that holds a lease still running, and forgets another or refuses", () => {
      const w = pairOf(2);
      const holder = new Client(w.h, w.d, "holder");
      const waiter = new Client(w.h, w.s, "waiter");
      holder.connect();
      waiter.connect();
      const key = leaseKey(MESH, "deploy");
      expect(holder.frame({ t: "lease.acquire", key, ttl: 10 * MIN })[0]).toMatchObject({ t: "lease", status: "granted" });
      expect(waiter.frame({ t: "lease.acquire", key, ttl: 10 * MIN, wait: true })).toEqual([]);
      w.h.drop(holder.conn);
      w.h.now += MIN;
      // A lease survives a disconnect until its `until` (SPEC section 14): the holder is kept, so
      // the other dead session goes, though the holder has been offline longer.
      const other = new Client(w.h, w.d, "other");
      other.connect();
      w.h.drop(other.conn);
      w.h.now += MIN;
      expect(new Client(w.h, w.d, "third").connect()[0]).toMatchObject({ t: "ready", name: "third" });
      expect(w.h.store.getSession(holder.sid)).toBeDefined();
      expect(w.h.store.getSession(other.sid)).toBeUndefined();
      expect(waiter.conn.of("lease")).toEqual([]);
      // With only the holder left dead, there is no room.
      w.h.drop(w.h.conns.get(w.h.store.sessionsOf(w.d.id).find((x) => x.name === "third")!.conn!)!);
      w.h.now += MIN;
      const cap1 = pairOf(1);
      const solo = new Client(cap1.h, cap1.d, "solo");
      solo.connect();
      expect(solo.frame({ t: "lease.acquire", key: leaseKey(MESH, "x"), ttl: 10 * MIN })[0]).toMatchObject({ status: "granted" });
      cap1.h.drop(solo.conn);
      cap1.h.now += MIN;
      expect(new Client(cap1.h, cap1.d, "next").connect()[0]).toMatchObject({ code: "limited", ref: "auth" });
      expect(cap1.h.store.getSession(solo.sid)).toBeDefined();
    });

    it("forgets dead sessions in no room before those in rooms, longest offline first in each, and a returning one has no rooms", () => {
      const w = pairOf(3);
      const at = (name: string, room?: string) => {
        const c = new Client(w.h, w.d, name);
        c.connect();
        if (room !== undefined) c.frame({ t: "room.join", room });
        w.h.drop(c.conn);
        w.h.now += MIN;
        return c;
      };
      const roomy = at("roomy", "#ops");
      const plain = at("plain");
      const later = at("later");
      // `roomy` has been offline longest, but it is in a room: `plain` goes first, then `later`.
      expect(new Client(w.h, w.d, "n1").connect()[0]).toMatchObject({ t: "ready" });
      expect(w.h.store.getSession(plain.sid)).toBeUndefined();
      w.h.drop(w.h.conns.get(w.h.store.sessionsOf(w.d.id).find((x) => x.name === "n1")!.conn!)!);
      w.h.now += MIN;
      expect(new Client(w.h, w.d, "n2").connect()[0]).toMatchObject({ t: "ready" });
      expect(w.h.store.getSession(later.sid)).toBeUndefined();
      expect(w.h.store.getSession(roomy.sid)).toBeDefined();
      // Only sessions in rooms dead: the one offline longest goes, and leaves its room; it comes
      // back as a new session, in no room.
      const r = pairOf(2);
      const inRoom = (name: string) => {
        const c = new Client(r.h, r.d, name);
        c.connect();
        c.frame({ t: "room.join", room: "#ops" });
        r.h.drop(c.conn);
        r.h.now += MIN;
        return c;
      };
      const first = inRoom("first");
      const second = inRoom("second");
      expect(new Client(r.h, r.d, "n3").connect()[0]).toMatchObject({ t: "ready" });
      expect(r.h.store.getSession(first.sid)).toBeUndefined();
      expect(r.h.store.members("#ops")).toEqual([second.sid]);
      r.h.drop(r.h.conns.get(r.h.store.sessionsOf(r.d.id).find((x) => x.name === "n3")!.conn!)!);
      r.h.now += MIN;
      const back = new Client(r.h, r.d, "first", { sid: first.sid, resume: first.resume });
      expect(back.connect()[0]).toMatchObject({ t: "ready", sid: first.sid });
      expect(r.h.store.roomsOf(first.sid)).toEqual([]);
    });

    it("breaks a tie in `since` by the lowest sid, on every store", () => {
      const w = pairOf(2);
      const [low, high] = [ulid(), ulid()].sort() as [string, string];
      // The higher sid first, so a store that lists by insertion would meet it first.
      const a = new Client(w.h, w.d, "a", { sid: high });
      const b = new Client(w.h, w.d, "b", { sid: low });
      a.connect();
      b.connect();
      // The host restarts without either connection: reconcile stamps both offline at one `since`.
      w.h.conns.delete(a.conn.id);
      w.h.conns.delete(b.conn.id);
      w.h.hibernate();
      expect(w.h.store.getSession(low)!.since).toBe(w.h.store.getSession(high)!.since);
      w.h.now += MIN;
      expect(new Client(w.h, w.d, "c").connect()[0]).toMatchObject({ t: "ready" });
      expect(w.h.store.getSession(low)).toBeUndefined();
      expect(w.h.store.getSession(high)).toBeDefined();
    });

    it("keeps a session an idle notice is held about, for a subscriber that is offline", () => {
      const w = pairOf(1);
      const old = new Client(w.h, w.d, "old");
      const sub = new Client(w.h, w.s, "sub");
      old.connect();
      sub.connect();
      w.h.drop(old.conn);
      w.h.drop(sub.conn);
      w.h.store.putIdle({ sub: sub.sid, target: old.sid, exp: w.h.now + HOUR, fired: "offline" });
      w.h.now += MIN;
      expect(new Client(w.h, w.d, "new").connect()[0]).toMatchObject({ code: "limited" });
      expect(w.h.store.getSession(old.sid)).toBeDefined();
      // Once the held notice has lapsed, it holds nothing back.
      w.h.now += HOUR;
      expect(new Client(w.h, w.d, "new").connect()[0]).toMatchObject({ t: "ready" });
    });

    it("keeps a session an idle notice is held for", () => {
      const w = pairOf(1);
      const old = new Client(w.h, w.d, "old");
      const peer = new Client(w.h, w.s, "peer");
      old.connect();
      peer.connect();
      w.h.drop(old.conn);
      w.h.store.putIdle({ sub: old.sid, target: peer.sid, exp: w.h.now + HOUR, fired: "idle" });
      w.h.now += MIN;
      expect(new Client(w.h, w.d, "new").connect()[0]).toMatchObject({ code: "limited" });
      w.h.now += HOUR;
      expect(new Client(w.h, w.d, "new").connect()[0]).toMatchObject({ t: "ready" });
    });

    it("fires a notice armed on a forgotten session at once, at exactly the grace period, before the sweep", () => {
      const w = pairOf(1);
      const old = new Client(w.h, w.d, "old");
      const sub = new Client(w.h, w.s, "sub");
      old.connect();
      sub.connect();
      sub.frame({ t: "notify_idle", of: old.address });
      w.h.drop(old.conn);
      sub.conn.take();
      w.h.now += MIN;
      expect(new Client(w.h, w.d, "new").connect()[0]).toMatchObject({ t: "ready" });
      expect(w.h.store.getSession(old.sid)).toBeUndefined();
      expect(sub.conn.of("notice")).toEqual([{ t: "notice", kind: "idle", of: "old@laptop", why: "offline" }]);
    });

    it("keeps a session with a notice armed on it by a subscriber that is offline", () => {
      const w = pairOf(1);
      const old = new Client(w.h, w.d, "old");
      const sub = new Client(w.h, w.s, "sub");
      old.connect();
      sub.connect();
      sub.frame({ t: "notify_idle", of: old.address });
      w.h.drop(sub.conn);
      w.h.drop(old.conn);
      w.h.now += MIN;
      expect(new Client(w.h, w.d, "new").connect()[0]).toMatchObject({ code: "limited" });
      expect(w.h.store.idleFor(old.sid)).toHaveLength(1);
    });

    it("never hands a forgotten session's own name to the newcomer", () => {
      const w = pairOf(2);
      const worker = new Client(w.h, w.d, "worker");
      worker.connect();
      const second = new Client(w.h, w.d, "worker");
      expect(second.connect()[0]).toMatchObject({ t: "ready", name: "worker-2" });
      w.h.drop(second.conn);
      w.h.now += MIN;
      // `worker-2` is forgotten to make room; the newcomer asking for `worker` gets `worker-3`.
      expect(new Client(w.h, w.d, "worker").connect()[0]).toMatchObject({ t: "ready", name: "worker-3" });
      expect(w.h.store.getSession(second.sid)).toBeUndefined();
    });

    it("does not keep a session for an idle notice whose subscriber has ended", () => {
      const w = pairOf(1);
      const old = new Client(w.h, w.d, "old");
      const sub = new Client(w.h, w.s, "sub");
      old.connect();
      sub.connect();
      sub.frame({ t: "notify_idle", of: old.address });
      sub.frame({ t: "bye", ended: true });
      w.h.drop(old.conn);
      w.h.store.putIdle({ sub: sub.sid, target: old.sid, exp: w.h.now + HOUR, fired: null });
      w.h.now += MIN;
      expect(new Client(w.h, w.d, "new").connect()[0]).toMatchObject({ t: "ready" });
      expect(w.h.store.getSession(old.sid)).toBeUndefined();
    });

    it("skips a waiter on a device being revoked, and hands the lease to the next", () => {
      const w = world(kind, ["laptop", "server"]);
      const [laptop, server] = w.members as [(typeof w.members)[0], (typeof w.members)[0]];
      const holder = new Client(w.h, laptop, "holder");
      const same = new Client(w.h, laptop, "same");
      const other = new Client(w.h, server, "other");
      holder.connect();
      same.connect();
      other.connect();
      const key = leaseKey(MESH, "deploy");
      expect(holder.frame({ t: "lease.acquire", key, ttl: MIN })[0]).toMatchObject({ status: "granted" });
      same.frame({ t: "lease.acquire", key, ttl: MIN, wait: true, timeout: MIN });
      other.frame({ t: "lease.acquire", key, ttl: MIN, wait: true, timeout: 10 * MIN });
      // The lease and `same`'s wait both end at its `until`; the revocation lands before the sweep.
      w.h.now += MIN + 1;
      publish(w, { revoke: [laptop.id] });
      expect(w.h.store.getSession(holder.sid)).toBeUndefined();
      expect(w.h.store.getSession(same.sid)).toBeUndefined();
      expect(other.conn.of("lease").at(-1)).toMatchObject({ key, status: "granted", holder: "other@server" });
    });

    it("forgets none that is connected, ended, offline under the grace period, or has messages or CI notices queued", () => {
      const w = world(kind, ["laptop", "server"], { limits: { sessionsPerDevice: 5, sessionsPerMesh: 12 } });
      const d = w.members[0]!;
      const sender = new Client(w.h, w.members[1]!, "sender");
      sender.connect();
      const at = (name: string) => {
        const c = new Client(w.h, d, name);
        c.connect();
        return c;
      };
      at("online");
      const ended = at("ended");
      ended.frame({ t: "bye", ended: true });
      const mail = at("mail");
      w.h.drop(mail.conn);
      sender.send([mail.address]);
      const ci = at("ci");
      w.h.drop(ci.conn);
      w.h.store.enqueue({ sid: ci.sid, cur: 1, id: ulid(), kind: "ci", fromDevice: "gh~1", queuedAt: w.h.now, bytes: 2, msg: "{}" });
      w.h.now += MIN;
      const recent = at("recent");
      w.h.now += MIN - 1;
      w.h.drop(recent.conn);
      w.h.now += MIN - 1;
      // Five not ended: online, mail, ci, recent, and this one, online too.
      at("fifth");
      const refused = new Client(w.h, d, "sixth");
      expect(refused.connect()[0]).toMatchObject({ code: "limited", ref: "auth" });
      for (const c of [ended, mail, ci, recent]) expect(w.h.store.getSession(c.sid)).toBeDefined();
      // A minute after it dropped, the recent session has settled and is the one forgotten.
      w.h.now += 1;
      expect(new Client(w.h, d, "sixth").connect()[0]).toMatchObject({ t: "ready", name: "sixth" });
      expect(w.h.store.getSession(recent.sid)).toBeUndefined();
      for (const c of [ended, mail, ci]) expect(w.h.store.getSession(c.sid)).toBeDefined();
    });

    it("never forgets the offline holder of the name asked for: the newcomer gets name-N, or is refused", () => {
      const { h, d, gone } = full();
      const [one, two] = gone as [Client, Client, Client];
      // A new process asks for `one`, the session offline longest, without its resume secret:
      // `two` is forgotten instead, and the newcomer is `one-2`.
      const stranger = new Client(h, d, "one");
      expect(stranger.connect()[0]).toMatchObject({ t: "ready", name: "one-2" });
      expect(h.store.getSession(one.sid)).toBeDefined();
      expect(h.store.getSession(two.sid)).toBeUndefined();
      // With the holder the only dead session left, there is no room.
      const w = world(kind, ["laptop"], { limits: { sessionsPerDevice: 1, sessionsPerMesh: 6 } });
      const only = new Client(w.h, w.members[0]!, "solo");
      only.connect();
      w.h.drop(only.conn);
      w.h.now += MIN;
      expect(new Client(w.h, w.members[0]!, "solo").connect()[0]).toMatchObject({ code: "limited", ref: "auth" });
      expect(w.h.store.getSession(only.sid)).toBeDefined();
    });

    it("starts a returning forgotten sid's cursors after the one its client holds", () => {
      const w = world(kind, ["laptop", "server"], { limits: { sessionsPerDevice: 1, sessionsPerMesh: 6 } });
      const sender = new Client(w.h, w.members[1]!, "sender");
      sender.connect();
      const old = new Client(w.h, w.members[0]!, "old");
      old.connect();
      w.h.drop(old.conn);
      w.h.now += MIN;
      const other = new Client(w.h, w.members[0]!, "other");
      other.connect();
      w.h.drop(other.conn);
      w.h.now += MIN;
      // `old` comes back after being forgotten, still holding cursor 100 from before.
      const back = new Client(w.h, w.members[0]!, "old", { sid: old.sid, resume: old.resume });
      expect(back.connect({ cursor: 100 })[0]).toMatchObject({ t: "ready", sid: old.sid, cursor: 100 });
      sender.send([back.address]);
      expect(back.conn.of("deliver").at(-1)).toMatchObject({ cursor: 101 });
      // It drops before storing 101 and resumes with its old cursor: 101 is delivered again.
      w.h.drop(back.conn);
      const again = new Client(w.h, w.members[0]!, "old", { sid: old.sid, resume: old.resume });
      const frames = again.connect({ cursor: 100 });
      expect(frames[0]).toMatchObject({ t: "ready", cursor: 100 });
      expect(frames.filter((f) => f["t"] === "deliver").map((f) => f["cursor"])).toEqual([101]);
    });

    it("refuses a new session whose resume cursor is past 2^52, and seeds one at 2^52 with distinct cursors", () => {
      const w = world(kind, ["laptop", "server"]);
      const sender = new Client(w.h, w.members[1]!, "sender");
      sender.connect();
      const over = new Client(w.h, w.members[0]!, "over");
      expect(over.connect({ cursor: Number.MAX_SAFE_INTEGER })[0]).toMatchObject({ code: "unauthorized", ref: "auth" });
      expect(w.h.store.getSession(over.sid)).toBeUndefined();
      // Refused before the cap forgets anyone: a full device keeps its dead session.
      const { h, d, gone } = full();
      expect(new Client(h, d, "four").connect({ cursor: Number.MAX_SAFE_INTEGER })[0]).toMatchObject({ code: "unauthorized" });
      for (const c of gone) expect(h.store.getSession(c.sid)).toBeDefined();
      const edge = new Client(w.h, w.members[0]!, "edge");
      expect(edge.connect({ cursor: 2 ** 52 })[0]).toMatchObject({ t: "ready", cursor: 2 ** 52 });
      sender.send([edge.address]);
      sender.send([edge.address]);
      expect(edge.conn.of("deliver").map((f) => f["cursor"])).toEqual([2 ** 52 + 1, 2 ** 52 + 2]);
    });

    it("frees a forgotten session's lease that had already ended as expired, so a waiter still waiting at its end gets it", () => {
      const w = world(kind, ["laptop", "server"], { limits: { sessionsPerDevice: 1, sessionsPerMesh: 6 } });
      const old = new Client(w.h, w.members[0]!, "old");
      const waiter = new Client(w.h, w.members[1]!, "waiter");
      old.connect();
      waiter.connect();
      const key = leaseKey(MESH, "deploy");
      expect(old.frame({ t: "lease.acquire", key, ttl: MIN - 1 })[0]).toMatchObject({ t: "lease", status: "granted" });
      // The wait ends with the lease, at T + 1 min - 1 ms, before the sweep sees either.
      expect(waiter.frame({ t: "lease.acquire", key, ttl: 10 * MIN, wait: true, timeout: MIN - 1 })).toEqual([]);
      w.h.drop(old.conn);
      w.h.now += MIN;
      new Client(w.h, w.members[0]!, "new").connect();
      expect(waiter.conn.of("lease").at(-1)).toMatchObject({ key, status: "granted", holder: "waiter@server" });
    });

    it("ends a session whose lease ran out but was not swept yet without a notice on its closing socket", () => {
      const w = world(kind, ["laptop", "server"]);
      const holder = new Client(w.h, w.members[0]!, "holder");
      const waiter = new Client(w.h, w.members[1]!, "waiter");
      holder.connect();
      waiter.connect();
      const key = leaseKey(MESH, "deploy");
      expect(holder.frame({ t: "lease.acquire", key, ttl: MIN })[0]).toMatchObject({ t: "lease", status: "granted" });
      waiter.frame({ t: "lease.acquire", key, ttl: 10 * MIN, wait: true });
      w.h.now += MIN;
      // As on Cloudflare: a socket the relay closed is still listed by the host, and a send on it throws.
      const sock = holder.conn;
      sock.close = (code, reason) => void (sock.closed = { code, reason });
      sock.send = (text) => {
        if (sock.closed !== undefined) throw new TypeError("send after close");
        sock.sent.push(text);
      };
      sock.take();
      holder.frame({ t: "bye", ended: true });
      expect(sock.of("lease")).toEqual([]);
      expect(w.h.store.getSession(holder.sid)).toMatchObject({ ended: w.h.now });
      expect(waiter.conn.of("lease").at(-1)).toMatchObject({ key, status: "granted", holder: "waiter@server" });
    });

    it("refuses when forgetting one would not make room: over the device cap, or the mesh over its own", () => {
      const lowered = (limits: Record<string, number>) => {
        const { h, d } = full();
        const relay = new Harness(h.store, { limits: { ...CAP.limits, ...limits } });
        relay.now = h.now;
        return { h: relay, d };
      };
      const over = lowered({ sessionsPerDevice: 2 });
      expect(new Client(over.h, over.d, "four").connect()[0]).toMatchObject({ code: "limited" });
      const crowded = lowered({ sessionsPerMesh: 3 });
      expect(new Client(crowded.h, crowded.d, "four").connect()[0]).toMatchObject({ code: "limited" });
      // At exactly both caps, one dead session makes room on both counts.
      const both = lowered({ sessionsPerMesh: 4 });
      expect(new Client(both.h, both.d, "four").connect()[0]).toMatchObject({ t: "ready" });
    });
  });

  it("renames, refuses a name another session holds, and accepts its own name", () => {
    const { h, a, b } = pair(kind);
    const sib = new Client(h, a.d, "tester");
    sib.connect();
    h.drop(sib.conn);
    a.conn.take();
    expect(a.frame({ t: "rename", name: "tester" })).toEqual([{ t: "error", code: "name_taken", message: "a session on this device holds that name", ref: "rename" }]);
    const frames = a.frame({ t: "rename", name: "author" });
    expect(frames[0]).toMatchObject({ t: "peer", peer: { address: "author@laptop" } });
    expect(b.conn.last("peers")["peers"].map((p: { address: string }) => p.address)).toContain("author@laptop");
    a.name = "author";
    expect(a.send([b.address])["results"][0]["status"]).toBe("routed");
    a.conn.take();
    expect(a.frame({ t: "rename", name: "author" })[0]!["t"]).toBe("peer");
  });

  it("reports presence, lists peers, and ends a session with bye", () => {
    const { h, a, b } = pair(kind);
    b.conn.take();
    h.now += 5;
    a.frame({ t: "presence", status: "busy" });
    // The first report on a connection also marks the row as one whose session reports turns.
    expect(b.conn.take()).toEqual([{ t: "peer", peer: { address: "writer@laptop", sid: a.sid, kind: "cli", status: "busy", since: h.now, rooms: [], presence: true } }]);
    a.frame({ t: "presence", status: "busy" });
    expect(b.conn.take()).toEqual([]);
    expect(a.frame({ t: "peers" })[0]!["peers"].map((p: { address: string }) => p.address).sort()).toEqual(["reviewer@server", "root@admin"]);
    a.frame({ t: "bye", ended: true });
    expect(a.conn.closed).toEqual({ code: CLOSE.bye, reason: "bye" });
    expect(b.conn.last("peers")["peers"].map((p: { address: string }) => p.address)).toEqual(["root@admin"]);
    // The name is free again for a new session.
    const next = new Client(h, a.d, "writer");
    next.connect();
    expect(next.name).toBe("writer");
  });

  it("forgets tombstones and abandoned offline sessions after a day", () => {
    const { h, a, b } = pair(kind);
    a.frame({ t: "bye", ended: true });
    h.drop(b.conn);
    h.advance(DAY - 1);
    expect(h.store.getSession(a.sid)).toBeDefined();
    h.advance(1);
    expect(h.store.getSession(a.sid)).toBeUndefined();
    expect(h.store.getSession(b.sid)).toBeUndefined();
  });

  it("keeps a device's newest ended sessions only, so a sweep never reads more", () => {
    const w = world(kind, ["laptop", "server"], { limits: { endedPerDevice: 3 } });
    const [laptop, server] = w.members;
    const other = new Client(w.h, server!, "other");
    other.connect();
    other.frame({ t: "bye", ended: true });
    const gone = [1, 2, 3, 4, 5].map((i) => {
      const s = new Client(w.h, laptop!, `s${i}`);
      s.connect();
      w.h.advance(1);
      s.frame({ t: "bye", ended: true });
      return s;
    });
    expect(w.h.store.sessionsOf(laptop!.id).filter((s) => s.ended !== null)).toHaveLength(3);
    expect(w.h.store.getSession(gone[0]!.sid)).toBeUndefined();
    expect(w.h.store.getSession(gone[4]!.sid)).toBeDefined();
    // Another device's are its own, and a sid forgotten early stays its device's.
    expect(w.h.store.getSession(other.sid)).toBeDefined();
    expect(w.h.store.retiredDevice(gone[0]!.sid)).toBe(laptop!.id);
  });

  it("trims what a relay from before the cap left, from the first sweep on, a few of a device at a time", () => {
    const w = world(kind, ["laptop", "server"]);
    const [laptop, server] = w.members;
    const row = { name: "old", kind: "cli", status: "idle" as const, conn: null, resume: "", acked: 0, delivered: 0, nextCursor: 1, ci: false };
    const fill = (device: string, n: number, letter: string) => {
      for (let i = 0; i < n; i++) {
        // Newest first, so the order they lie in does not help.
        const at = w.h.now - i;
        w.h.store.putSession({ ...row, sid: `${letter}${String(i).padStart(25, "0")}`, device, since: at, ended: at });
      }
    };
    fill(laptop!.id, ENDED_TRIM_BATCH + 5, "A");
    fill(server!.id, 4, "B");
    const updated = new Harness(w.h.store, { limits: { endedPerDevice: 3 } });
    const left = (device: string) => updated.store.sessionsOf(device).filter((s) => s.ended !== null).length;
    updated.now = w.h.now;
    updated.relay.tick(updated.now);
    expect([left(laptop!.id), left(server!.id)]).toEqual([5, 3]);
    updated.relay.tick(updated.now);
    expect(updated.store.sessionsOf(laptop!.id).map((s) => Number(s.sid.slice(1))).sort()).toEqual([0, 1, 2]);
    updated.relay.tick(updated.now);
    expect([left(laptop!.id), left(server!.id)]).toEqual([3, 3]);
  });

  it("keeps a sid the day's sweep forgot its device's until its messages are gone", () => {
    const { h, a, b } = pair(kind);
    h.drop(b.conn);
    h.advance(DAY);
    expect(h.store.getSession(b.sid)).toBeUndefined();
    // Another device is refused the sid; its own device may come back under it.
    expect(new Client(h, a.d, "thief", { sid: b.sid }).connect()[0]).toMatchObject({ code: "unauthorized", message: "the session id is not available" });
    expect(new Client(h, b.d, "reviewer", { sid: b.sid }).connect()[0]).toMatchObject({ t: "ready", sid: b.sid });
    // A tombstone the sweep forgets is bound too, and a binding ends a queue lifetime later.
    const ended = new Client(h, a.d, "ended");
    ended.connect();
    ended.frame({ t: "bye", ended: true });
    h.advance(DAY);
    expect(h.store.getSession(ended.sid)).toBeUndefined();
    expect(new Client(h, b.d, "thief", { sid: ended.sid }).connect()[0]).toMatchObject({ code: "unauthorized" });
    h.advance(DAY);
    expect(h.store.retiredDevice(ended.sid)).toBeUndefined();
    expect(new Client(h, b.d, "late", { sid: ended.sid }).connect()[0]).toMatchObject({ t: "ready", sid: ended.sid });
  });

  it("pushes peers without a forgotten session when the sweep drops it", () => {
    const { h, a, b } = pair(kind);
    h.drop(b.conn);
    a.conn.take();
    h.advance(DAY - 1);
    expect(h.store.getSession(b.sid)).toBeDefined();
    expect(a.conn.of("peers")).toEqual([]);
    h.advance(1);
    expect(h.store.getSession(b.sid)).toBeUndefined();
    expect(a.conn.last("peers")["peers"].map((p: { address: string }) => p.address)).toEqual(["root@admin"]);
  });

  it("keeps an offline session while its queue still holds messages", () => {
    const { h, a, b } = pair(kind);
    h.drop(b.conn);
    h.advance(HOUR);
    a.send([b.address]);
    h.advance(DAY - HOUR);
    expect(h.store.getSession(b.sid)).toBeDefined();
    h.advance(HOUR);
    h.advance(1);
    expect(h.store.getSession(b.sid)).toBeUndefined();
  });
});

describe.each(KINDS)("idle notices (%s store)", (kind) => {
  it("sends one notice when the target next reports idle", () => {
    const { h, a, b } = pair(kind);
    expect(a.frame({ t: "notify_idle", of: b.address })).toEqual([{ t: "idle.armed", of: b.address, exp: h.now + 12 * HOUR }]);
    a.frame({ t: "notify_idle", of: b.address });
    b.frame({ t: "presence", status: "busy" });
    expect(a.conn.of("notice")).toEqual([]);
    b.frame({ t: "presence", status: "idle" });
    b.frame({ t: "presence", status: "idle" });
    expect(a.conn.of("notice")).toEqual([{ t: "notice", kind: "idle", of: "reviewer@server", why: "idle" }]);
  });

  it("notifies when the target ends, not when the subscriber is offline, and not after 12 hours", () => {
    const { h, a, b, root } = pair(kind);
    a.frame({ t: "notify_idle", of: b.address });
    root.frame({ t: "notify_idle", of: b.address });
    h.drop(root.conn);
    b.frame({ t: "bye", ended: true });
    expect(a.conn.of("notice")).toHaveLength(1);
    expect(root.conn.of("notice")).toHaveLength(0);
    const c = new Client(h, b.d, "c");
    c.connect();
    h.sendFrame(a.conn, { t: "notify_idle", of: c.address });
    // Lapsed but not yet swept: still not delivered.
    h.now += 12 * HOUR;
    c.frame({ t: "presence", status: "idle" });
    expect(a.conn.of("notice")).toHaveLength(1);
    h.sendFrame(a.conn, { t: "notify_idle", of: c.address });
    h.advance(12 * HOUR);
    c.frame({ t: "presence", status: "idle" });
    expect(a.conn.of("notice")).toHaveLength(1);
  });

  it("refuses an unknown target and more than 16 armed notices", () => {
    const w = world(kind, ["laptop"], { limits: { notifyIdlePerSession: 1 } });
    const a = new Client(w.h, w.members[0]!, "a");
    a.connect();
    w.root.conn.take();
    expect(w.root.frame({ t: "notify_idle", of: "x@laptop" })).toEqual([{ t: "error", code: "not_found", message: "no such session", ref: "notify_idle", of: "x@laptop" }]);
    w.root.frame({ t: "notify_idle", of: a.address });
    expect(w.root.frame({ t: "notify_idle", of: "root@admin" })).toEqual([
      { t: "error", code: "limited", message: "too many idle notices armed", ref: "notify_idle", of: "root@admin" },
    ]);
    // Re-arming the same target refreshes it rather than counting twice.
    expect(w.root.frame({ t: "notify_idle", of: a.address })).toEqual([{ t: "idle.armed", of: a.address, exp: w.h.now + 12 * HOUR }]);
  });
});

describe.each(KINDS)("restarts (%s store)", (kind) => {
  it("queues for a session whose socket vanished before its close event arrived", () => {
    const { h, a, b } = pair(kind);
    h.conns.delete(b.conn.id);
    expect(a.send([b.address])["results"]).toEqual([{ to: "reviewer@server", status: "queued" }]);
  });

  it("survives a hibernation: a new relay instance continues every session from the store and saved states", () => {
    const { h, a, b } = pair(kind);
    a.send([b.address]);
    h.hibernate();
    b.frame({ t: "ack", cursor: 1 });
    expect(h.store.queueCount(b.sid)).toBe(0);
    expect(a.send([b.address])["results"]).toEqual([{ to: "reviewer@server", status: "routed" }]);
    expect(b.conn.last("deliver")["cursor"]).toBe(2);
    b.frame({ t: "ack", cursor: 2 });
    expect(b.frame({ t: "ack", cursor: 3 })[0]!["code"]).toBe("malformed");
  });

  it("marks sessions offline after a process restart that lost every connection", () => {
    const { h, a, b } = pair(kind);
    a.send([b.address]);
    const restarted = new Harness(h.store);
    restarted.now = h.now;
    expect(restarted.store.getSession(b.sid)!.conn).toBeNull();
    const again = new Client(restarted, b.d, "reviewer", { sid: b.sid, resume: b.resume });
    const frames = again.connect();
    expect(frames.filter((f) => f["t"] === "deliver").map((f) => f["cursor"])).toEqual([1]);
    void randomBytes;
  });
});
