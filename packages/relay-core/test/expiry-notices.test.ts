// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// Notices of queued items that expired unread (SPEC section 7): the sender is told which of its
// messages went unread by whom, the recipient on its return how many items from whom it missed.
// Rows are keyed by device and session name, since the relay forgets an abandoned session's sid
// once its queue is empty, and kept until told, up to a cap per device. The harness clock is wound by hand.

import { EXPIRED_IDS_MAX, LIMITS, utf8 } from "@worldinmotion/protocol";
import { describe, expect, it } from "vitest";
import { Client, KINDS, publish, world } from "./helpers.ts";

const DAY = LIMITS.queueLifetimeMs;

function pair(kind: (typeof KINDS)[number], limits: Record<string, number> = {}) {
  const w = world(kind, ["laptop", "server"], { limits });
  const a = new Client(w.h, w.members[0]!, "writer");
  const b = new Client(w.h, w.members[1]!, "reviewer");
  a.connect();
  b.connect();
  w.root.conn.take();
  a.conn.take();
  return { ...w, a, b };
}

/** The ciphertext size the relay counts for a queued message: its send frame as JSON. */
const sizeOf = (c: Client, to: string[], id: string, at: number): number => utf8(JSON.stringify(c.seal(to, { id, at }))).length;

describe.each(KINDS)("expiry notices (%s store)", (kind) => {
  it("tells a connected sender at once, in one notice per recipient, beside the per-id receipts", () => {
    const { h, a, b } = pair(kind);
    h.drop(b.conn);
    const first = h.now;
    const ids = [a.send([b.address])["id"] as string];
    h.now += 1000;
    ids.push(a.send([b.address])["id"] as string);
    const bytes = h.store.queue(b.sid, 0).reduce((n, q) => n + q.bytes, 0);
    a.conn.take();
    h.advance(DAY);
    expect(a.conn.of("receipt").map((f) => f["id"])).toEqual(ids);
    expect(a.conn.of("notice")).toEqual([{ t: "notice", kind: "expired", role: "sender", to: b.address, ids, bytes, count: 2, first, last: first + 1000 }]);
    // Sent, so deleted: the next ready of that session gets nothing more.
    expect(h.store.expiriesFor(a.d.id, "writer")).toEqual([]);
    // The recipient row waits for the reviewer, who is offline.
    expect(h.store.expiriesFor(b.d.id, "reviewer")).toMatchObject([{ role: "recipient", peer: a.address, count: 2, ids: [] }]);
    expect(bytes).toBeGreaterThan(0);
  });

  it("keeps the notice for a sender the relay forgot and sends it after the next ready under that name on that device", () => {
    const { h, a, b } = pair(kind);
    h.drop(b.conn);
    const id = a.send([b.address])["id"] as string;
    h.drop(a.conn);
    h.advance(DAY);
    // The writer was offline a day with an empty queue: forgotten in the sweep that expired its message.
    expect(h.store.getSession(a.sid)).toBeUndefined();
    expect(h.store.expiriesFor(a.d.id, "writer")).toMatchObject([{ role: "sender", peer: b.address, ids: [id], count: 1 }]);
    // Another name on that device is not told.
    expect(new Client(h, a.d, "other").connect().filter((f) => f["t"] === "notice")).toEqual([]);
    // A new session under the name is: after ready and the queued messages, once.
    const back = new Client(h, a.d, "writer");
    const frames = back.connect();
    expect(frames.map((f) => f["t"])).toEqual(["ready", "cards", "notice"]);
    expect(frames[2]).toMatchObject({ t: "notice", kind: "expired", role: "sender", to: b.address, ids: [id], count: 1 });
    h.drop(back.conn);
    expect(new Client(h, a.d, "writer").connect().filter((f) => f["t"] === "notice")).toEqual([]);
  });

  it("tells the recipient on its return, after the relay forgot its session, in one merged notice", () => {
    const { h, a, b, root } = pair(kind);
    h.drop(b.conn);
    const first = h.now;
    a.send([b.address]);
    a.send([b.address]);
    h.now += 5000;
    root.send([b.address]);
    h.advance(DAY);
    h.advance(1000);
    // Its queue emptied by expiry, the reviewer is forgotten on the next sweep; the notice is not.
    expect(h.store.getSession(b.sid)).toBeUndefined();
    const back = new Client(h, b.d, "reviewer");
    const notices = back.connect().filter((f) => f["t"] === "notice");
    expect(notices).toEqual([
      { t: "notice", kind: "expired", role: "recipient", from: root.address, count: 1, first: first + 5000, last: first + 5000 },
      { t: "notice", kind: "expired", role: "recipient", from: a.address, count: 2, first, last: first },
    ]);
  });

  it("merges expiries from several sweeps into one row, and names a retried message once", () => {
    const { h, a, b } = pair(kind);
    h.drop(b.conn);
    const first = h.now;
    const id = a.send([b.address])["id"] as string;
    // A retry with the same id queues it again for the same recipient.
    a.send([b.address], { id });
    h.drop(a.conn);
    h.advance(1000);
    const later = a.seal([b.address]);
    const again = new Client(h, a.d, "writer", { sid: a.sid, resume: a.resume });
    again.connect();
    h.sendFrame(again.conn, later);
    h.drop(again.conn);
    h.advance(DAY - 1000);
    h.advance(1000);
    const row = h.store.expiriesFor(a.d.id, "writer");
    expect(row).toMatchObject([{ role: "sender", peer: b.address, ids: [id, later.id], count: 3, first, last: first + 1000 }]);
    expect(row[0]!.bytes).toBe(2 * sizeOf(a, [b.address], id, first) + utf8(JSON.stringify(later)).length);
  });

  it(`names at most ${EXPIRED_IDS_MAX} ids, the first to expire, and counts every item`, () => {
    const { h, a, b } = pair(kind, { queuePerSenderDevice: 100, queuePerSession: 100, sendBurst: 100 });
    h.drop(b.conn);
    const ids: string[] = [];
    for (let i = 0; i < 60; i++) {
      ids.push(a.send([b.address])["id"] as string);
      h.now += 1;
    }
    a.conn.take();
    h.advance(DAY);
    const [notice] = a.conn.of("notice");
    expect(notice!["ids"]).toEqual(ids.slice(0, EXPIRED_IDS_MAX));
    expect(notice!["count"]).toBe(60);
  });

  it("keeps an untold row until its session is back, however long that takes", () => {
    const { h, a, b } = pair(kind);
    h.drop(b.conn);
    const first = h.now;
    a.send([b.address]);
    h.advance(DAY);
    h.advance(60 * DAY);
    const back = new Client(h, b.d, "reviewer");
    expect(back.connect().filter((f) => f["t"] === "notice")).toEqual([{ t: "notice", kind: "expired", role: "recipient", from: a.address, count: 1, first, last: first }]);
    // Told once, and gone.
    h.drop(back.conn);
    expect(h.store.expiriesFor(b.d.id, "reviewer")).toEqual([]);
  });

  it("merges a later expiry into a row that has waited for weeks", () => {
    const { h, a, b } = pair(kind);
    h.drop(b.conn);
    const first = h.now;
    a.send([b.address]);
    h.now += 30 * DAY;
    const second = h.now;
    a.send([b.address]);
    h.relay.tick(h.now);
    h.advance(DAY);
    expect(h.store.expiriesFor(b.d.id, "reviewer")).toMatchObject([{ role: "recipient", count: 2, first, last: second }]);
  });

  it("keeps at most the capped number of rows per device, the ones that changed last", () => {
    const { h, a, b, root } = pair(kind, { expiryNoticesPerDevice: 2 });
    h.drop(b.conn);
    const third = new Client(h, a.d, "third");
    third.connect();
    for (const from of [a, root, third]) {
      from.send([b.address]);
      h.now += 1000;
    }
    h.advance(DAY - 3000);
    for (let i = 0; i < 3; i++) h.advance(1000);
    expect(h.store.expiriesFor(b.d.id, "reviewer").map((r) => r.peer).sort()).toEqual([root.address, third.address].sort());
    // Rows a relay from before the cap left: the session is sent the newest, and the rest go.
    for (let i = 0; i < 4; i++) h.store.putExpiry({ device: b.d.id, name: "reviewer", role: "recipient", peer: `old${i}@x`, ids: [], count: 1, bytes: 0, first: i, last: i, at: h.now + i });
    const back = new Client(h, b.d, "reviewer");
    expect(back.connect().filter((f) => f["t"] === "notice").map((f) => f["from"])).toEqual(["old2@x", "old3@x"]);
    expect(h.store.expiriesFor(b.d.id, "reviewer")).toEqual([]);
  });

  it("holds a notice for a sender that ended until a new session takes its name", () => {
    const { h, a, b } = pair(kind);
    h.drop(b.conn);
    a.send([b.address]);
    a.frame({ t: "bye", ended: true });
    h.advance(DAY);
    expect(h.store.expiriesFor(a.d.id, "writer")).toHaveLength(1);
    const next = new Client(h, a.d, "writer");
    expect(next.connect().filter((f) => f["t"] === "notice")).toMatchObject([{ kind: "expired", role: "sender", to: b.address }]);
  });

  it("purges the rows of a revoked device", () => {
    const w = pair(kind);
    w.h.drop(w.b.conn);
    w.a.send([w.b.address]);
    w.h.advance(DAY);
    expect(w.h.store.expiriesFor(w.b.d.id, "reviewer")).toHaveLength(1);
    publish(w, { revoke: [w.b.d.id] });
    expect(w.h.store.expiriesFor(w.b.d.id, "reviewer")).toEqual([]);
  });

  it("takes no notice from a client: a peer cannot forge one", () => {
    const { h, a, b } = pair(kind);
    b.conn.take();
    const forged = { t: "notice", kind: "expired", role: "recipient", from: a.address, count: 1, first: h.now, last: h.now };
    expect(a.frame(forged)).toEqual([{ t: "error", code: "unknown_type", message: "unknown_type", ref: "notice" }]);
    expect(b.conn.take()).toEqual([]);
    expect(h.store.expiriesFor(b.d.id, "reviewer")).toEqual([]);
  });
});
