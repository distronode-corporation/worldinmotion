// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { dropMesh, meshCount, migrate, repair, SCHEMA_VERSION, SqlStore, type ExpiryRow, type IdleRow, type SessionRow } from "../src/index.ts";
import { positional } from "../src/sql-store.ts";
import { FORK_SWEEP_BATCH } from "../src/store.ts";
import { KINDS, makeStore, MESH, sqlDb } from "./helpers.ts";

const session = (sid: string, device = "dev"): SessionRow => ({
  sid,
  device,
  name: sid.toLowerCase(),
  kind: "cli",
  status: "idle",
  since: 0,
  conn: null,
  ended: null,
  resume: "r",
  acked: 0,
  delivered: 0,
  nextCursor: 1,
  ci: false,
});

describe.each(KINDS)("store contract (%s)", (kind) => {
  it("keeps a pair of rosters once, in either order and from any reporter", () => {
    const s = makeStore(kind);
    const evidence = { at: 1, seq: 2, kind: "evidence" as const, signer: "one", a: "a", b: "b" };
    expect(s.addFork(evidence, 9)).toBe(true);
    expect(s.addFork({ ...evidence, at: 2, signer: "two", a: "b", b: "a" }, 9)).toBe(false);
    expect(s.addFork({ ...evidence, seq: 3 }, 9)).toBe(true);
    expect(s.addFork({ ...evidence, a: "0" }, 9)).toBe(true);
    expect(s.addFork({ ...evidence, b: "c" }, 9)).toBe(true);
    expect(s.forks()).toHaveLength(4);
    // At seq 1 too, which counts for nothing.
    expect([s.addFork({ ...evidence, seq: 1 }, 9), s.addFork({ ...evidence, seq: 1 }, 9)]).toEqual([true, false]);
  });

  it("keeps one pin mismatch per device, its first", () => {
    const s = makeStore(kind);
    const pin = { at: 1, seq: 1, kind: "pin" as const, signer: "one", a: "h1", b: "h2" };
    expect(s.addFork(pin, 9)).toBe(true);
    expect(s.addFork({ ...pin, at: 2, seq: 2, a: "h3", b: "h4" }, 9)).toBe(false);
    expect(s.addFork({ ...pin, signer: "two" }, 9)).toBe(true);
    expect(s.forks()).toEqual([pin, { ...pin, signer: "two" }]);
  });

  it("caps each kind of fork row on its own", () => {
    const s = makeStore(kind);
    const pin = { at: 1, seq: 1, kind: "pin" as const, signer: "one", a: "h1", b: "h2" };
    const evidence = { at: 2, seq: 2, kind: "evidence" as const, signer: "one", a: "a", b: "b" };
    expect(s.addFork(pin, 1)).toBe(true);
    expect(s.addFork({ ...pin, signer: "two" }, 1)).toBe(false);
    expect(s.addFork(evidence, 1)).toBe(true);
    expect(s.addFork({ ...evidence, seq: 3 }, 1)).toBe(false);
    expect(s.forks()).toEqual([pin, evidence]);
  });

  it("trims one kind a sweep to its oldest rows, evidence at seq 1 aside, and only past the limit", () => {
    const s = makeStore(kind);
    const pin = { at: 1, seq: 1, kind: "pin" as const, signer: "one", a: "h1", b: "h2" };
    const pin2 = { ...pin, signer: "two" };
    const evidence = { at: 2, seq: 2, kind: "evidence" as const, signer: "one", a: "a", b: "b" };
    for (const row of [{ ...evidence, seq: 1 }, pin, pin2, evidence, { ...evidence, seq: 3 }]) expect(s.addFork(row, 9)).toBe(true);
    s.trimForks(3);
    expect(s.forks()).toHaveLength(5);
    s.trimForks(1);
    expect(s.forks()).toEqual([pin, pin2, evidence]);
    s.trimForks(1);
    expect(s.forks()).toEqual([pin, evidence]);
    s.trimForks(1);
    expect(s.forks()).toEqual([pin, evidence]);
  });

  it("lists joins oldest first, whatever their expiry, and one put again as the newest", () => {
    const s = makeStore(kind);
    const row = (invite: string, exp: number) => ({ invite, device: "dev", body: "{}", exp });
    for (const r of [row("a", 3), row("b", 1), row("c", 2)]) s.putJoin(r);
    expect(s.joins().map((j) => j.invite)).toEqual(["a", "b", "c"]);
    s.putJoin(row("a", 4));
    expect(s.joins()).toEqual([row("b", 1), row("c", 2), row("a", 4)]);
  });

  it("deletes a session with everything keyed by it, and nothing else", () => {
    const s = makeStore(kind);
    s.putSession(session("A"));
    s.putSession(session("B"));
    s.putIdle({ sub: "A", target: "B", exp: 9, fired: null });
    s.putIdle({ sub: "B", target: "A", exp: 9, fired: null });
    s.putIdle({ sub: "B", target: "B", exp: 9, fired: null });
    s.putRoom({ room: "#r", created: 0, nextCursor: 1 });
    s.addMember("#r", "A");
    s.addMember("#r", "B");
    s.putLease({ key: "k1", holder: "A", token: 1, until: 9, granted: 0 });
    s.putLease({ key: "k2", holder: "B", token: 2, until: 9, granted: 0 });
    s.addWaiter({ key: "k2", sid: "A", ttl: 1, exp: 9 });
    s.addWaiter({ key: "k1", sid: "B", ttl: 1, exp: 9 });
    s.putWatch({ key: "k2", sid: "A", exp: 9 });
    s.putWatch({ key: "k1", sid: "B", exp: 9 });
    s.deleteSession("A");
    expect(s.getSession("A")).toBeUndefined();
    expect(s.idleFor("B")).toEqual([{ sub: "B", target: "B", exp: 9, fired: null }]);
    expect(s.members("#r")).toEqual(["B"]);
    expect(s.leases().map((l) => l.key)).toEqual(["k2"]);
    expect(s.waiters("k2")).toEqual([]);
    expect(s.waiters("k1").map((w) => w.sid)).toEqual(["B"]);
    expect(s.watchesFor("k2")).toEqual([]);
    expect(s.watchesBy("B")).toBe(1);
  });

  it("rekeys a session everywhere it appears", () => {
    const s = makeStore(kind);
    s.putSession(session("A"));
    s.putSession(session("B"));
    s.putIdle({ sub: "A", target: "B", exp: 9, fired: null });
    s.putIdle({ sub: "B", target: "A", exp: 9, fired: null });
    s.putMessage({ id: "m", sender: "A", at: 1, rcpts: ["A", "B"] });
    s.putRoom({ room: "#r", created: 0, nextCursor: 1 });
    s.addMember("#r", "A");
    s.putLease({ key: "k", holder: "A", token: 1, until: 9, granted: 0 });
    s.addWaiter({ key: "k", sid: "A", ttl: 1, exp: 9 });
    s.addWaiter({ key: "k", sid: "B", ttl: 1, exp: 9 });
    s.putWatch({ key: "k", sid: "A", exp: 9 });
    s.putWatch({ key: "k", sid: "B", exp: 9 });
    s.enqueue({ sid: "A", cur: 1, id: "m", kind: "msg", fromDevice: "d", queuedAt: 1, bytes: 1, msg: "{}" });
    s.rekeySession("A", "Z");
    expect(s.getSession("Z")!.sid).toBe("Z");
    expect(s.queue("Z", 0)).toHaveLength(1);
    expect(s.getMessage("m")).toEqual({ id: "m", sender: "Z", at: 1, rcpts: ["Z", "B"] });
    expect(s.idleFor("B")).toEqual([{ sub: "Z", target: "B", exp: 9, fired: null }]);
    expect(s.idleFor("Z")).toEqual([{ sub: "B", target: "Z", exp: 9, fired: null }]);
    expect(s.roomsOf("Z")).toEqual(["#r"]);
    expect(s.getLease("k")!.holder).toBe("Z");
    expect(s.waiters("k").map((w) => w.sid)).toEqual(["Z", "B"]);
    expect(s.watchesFor("k").map((w) => w.sid).sort()).toEqual(["B", "Z"]);
  });

  it("keeps one wait per session and key, in arrival order", () => {
    const s = makeStore(kind);
    s.addWaiter({ key: "k", sid: "A", ttl: 1, exp: 5 });
    s.addWaiter({ key: "k", sid: "B", ttl: 1, exp: 9 });
    s.addWaiter({ key: "k", sid: "A", ttl: 2, exp: 9 });
    const ws = s.waiters("k");
    expect(ws.map((w) => [w.sid, w.ttl])).toEqual([
      ["A", 1],
      ["B", 1],
    ]);
    expect(ws[0]!.seq).toBeLessThan(ws[1]!.seq);
    expect(s.waitsBy("A")).toBe(1);
    expect(s.expiredWaiters(5).map((w) => w.sid)).toEqual(["A"]);
  });

  it("prunes rooms only when they have neither members nor history", () => {
    const s = makeStore(kind);
    for (const room of ["#members", "#history", "#empty"]) s.putRoom({ room, created: 0, nextCursor: 1 });
    s.addMember("#members", "A");
    s.addMember("#members", "A");
    s.addHistory({ room: "#history", cur: 1, at: 5, msg: "{}" }, 10);
    s.pruneRooms();
    expect(["#members", "#history", "#empty"].map((r) => s.getRoom(r) !== undefined)).toEqual([true, true, false]);
    expect(s.roomCount()).toBe(2);
    expect(s.members("#members")).toEqual(["A"]);
    expect(s.pruneHistory(5, 10)).toBe(1);
    s.pruneRooms();
    expect(s.getRoom("#history")).toBeUndefined();
  });

  it("prunes history at the boundary, oldest first, at most `limit` rows a call", () => {
    const s = makeStore(kind);
    // Rows at 1..5 in #a and 2..6 in #b, appended in time order as the relay does.
    for (let i = 1; i <= 5; i++) {
      s.addHistory({ room: "#a", cur: i, at: i, msg: `"a${i}"` }, 100);
      s.addHistory({ room: "#b", cur: i, at: i + 1, msg: `"b${i}"` }, 100);
    }
    const left = () => [...s.history("#a", 99, 99, 0), ...s.history("#b", 99, 99, 0)].map((h) => h.at).sort((x, y) => x - y);
    // Seven rows are at or before 4 (a1..a4, b1..b3); a call deletes at most four, the oldest.
    expect(s.pruneHistory(4, 4)).toBe(4);
    expect(left()).toEqual([3, 4, 4, 5, 5, 6]);
    expect(s.pruneHistory(4, 4)).toBe(3);
    expect(left()).toEqual([5, 5, 6]);
    // Nothing left at or before the cutoff: a row exactly one past it stays.
    expect(s.pruneHistory(4, 4)).toBe(0);
    expect(s.pruneHistory(5, 0)).toBe(0);
    expect(left()).toEqual([5, 5, 6]);
  });

  it("reads history only after `since`, so an expired row waiting for a sweep is never served", () => {
    const s = makeStore(kind);
    for (let i = 1; i <= 4; i++) s.addHistory({ room: "#a", cur: i, at: 10 * i, msg: "{}" }, 100);
    expect(s.history("#a", 99, 99, 20).map((h) => h.cur)).toEqual([4, 3]);
    expect(s.history("#a", 4, 99, 20).map((h) => h.cur)).toEqual([3]);
    expect(s.history("#a", 3, 99, 20)).toEqual([]);
    expect(s.history("#a", 99, 1, 0).map((h) => h.cur)).toEqual([4]);
  });

  it("prunes watches, idle subscriptions, buckets and messages by time", () => {
    const s = makeStore(kind);
    s.putWatch({ key: "k", sid: "A", exp: 5 });
    s.putWatch({ key: "k", sid: "B", exp: 6 });
    s.pruneWatches(5);
    s.putIdle({ sub: "A", target: "B", exp: 5, fired: null });
    s.putIdle({ sub: "A", target: "C", exp: 6, fired: null });
    s.pruneIdle(5);
    expect(s.idleCount("A")).toBe(1);
    expect(s.watchesFor("k").map((w) => w.sid)).toEqual(["B"]);
    s.putBucket({ bkey: "x", tokens: 1.5, at: 5 });
    expect(s.getBucket("x")).toEqual({ bkey: "x", tokens: 1.5, at: 5 });
    s.pruneBuckets(5);
    expect(s.getBucket("x")).toBeUndefined();
    s.putMessage({ id: "m", sender: "A", at: 5, rcpts: ["B"] });
    s.pruneMessages(5);
    expect(s.getMessage("m")).toBeUndefined();
  });

  it("keeps why an idle row fired, lists a subscriber's rows and the armed ones, and re-arming clears the mark", () => {
    const s = makeStore(kind);
    s.putIdle({ sub: "A", target: "C", exp: 9, fired: null });
    s.putIdle({ sub: "A", target: "B", exp: 9, fired: "offline" });
    s.putIdle({ sub: "B", target: "C", exp: 9, fired: null });
    const byTarget = (rows: IdleRow[]) => rows.sort((x, y) => x.target.localeCompare(y.target) || x.sub.localeCompare(y.sub));
    expect(byTarget(s.idleBy("A"))).toEqual([
      { sub: "A", target: "B", exp: 9, fired: "offline" },
      { sub: "A", target: "C", exp: 9, fired: null },
    ]);
    expect(byTarget(s.idleArmed())).toEqual([
      { sub: "A", target: "C", exp: 9, fired: null },
      { sub: "B", target: "C", exp: 9, fired: null },
    ]);
    // A fired row still counts against the subscriber's limit until it is sent or lapses.
    expect(s.idleCount("A")).toBe(2);
    s.putIdle({ sub: "A", target: "B", exp: 12, fired: null });
    expect(s.idleFor("B")).toEqual([{ sub: "A", target: "B", exp: 12, fired: null }]);
    s.putIdle({ sub: "A", target: "B", exp: 12, fired: "ended" });
    s.rekeySession("A", "Z");
    expect(byTarget(s.idleBy("Z")).map((r) => r.fired)).toEqual(["ended", null]);
  });

  it("keeps expiry rows per device, name, role and peer: senders first, then by peer, trimmed to the newest and dropped by device", () => {
    const s = makeStore(kind);
    const row = (over: Partial<ExpiryRow>): ExpiryRow => ({ device: "d1", name: "w", role: "sender", peer: "b@x", ids: ["i1"], count: 1, bytes: 5, first: 1, last: 1, at: 10, ...over });
    s.putExpiry(row({ role: "recipient", peer: "a@x", ids: [] }));
    s.putExpiry(row({ peer: "c@x" }));
    s.putExpiry(row({ peer: "b@x" }));
    s.putExpiry(row({ peer: "b@x", ids: ["i1", "i2"], count: 2, last: 2, at: 20 }));
    s.putExpiry(row({ name: "other", at: 5 }));
    s.putExpiry(row({ device: "d2", at: 30 }));
    expect(s.expiriesFor("d1", "w").map((r) => [r.role, r.peer])).toEqual([
      ["sender", "b@x"],
      ["sender", "c@x"],
      ["recipient", "a@x"],
    ]);
    expect(s.getExpiry("d1", "w", "sender", "b@x")).toEqual(row({ peer: "b@x", ids: ["i1", "i2"], count: 2, last: 2, at: 20 }));
    expect(s.getExpiry("d1", "w", "recipient", "b@x")).toBeUndefined();
    // Rows read are copies: changing one changes nothing stored.
    s.getExpiry("d1", "w", "sender", "b@x")!.ids.push("x");
    s.expiriesFor("d1", "w")[0]!.ids.push("x");
    expect(s.getExpiry("d1", "w", "sender", "b@x")!.ids).toEqual(["i1", "i2"]);
    s.deleteExpiry("d1", "w", "sender", "c@x");
    expect(s.expiriesFor("d1", "w")).toHaveLength(2);
    // Of three rows, the two that changed last stay; of two that changed at one time, the newer row.
    s.trimExpiries("d1", 2);
    expect(s.expiriesFor("d1", "w").map((r) => r.peer)).toEqual(["b@x", "a@x"]);
    expect(s.expiriesFor("d1", "other")).toEqual([]);
    s.putExpiry(row({ name: "late", at: 10 }));
    s.trimExpiries("d1", 2);
    expect(s.expiriesFor("d1", "w").map((r) => r.peer)).toEqual(["b@x"]);
    expect(s.expiriesFor("d1", "late")).toHaveLength(1);
    s.dropExpiriesOf("d1");
    expect(s.expiriesFor("d1", "w")).toEqual([]);
    expect(s.expiriesFor("d2", "w")).toHaveLength(1);
  });

  it("drops one device's chunks of a blob that has no last chunk, and nothing of one that has", () => {
    const s = makeStore(kind);
    const chunk = { n: "n", data: "d", at: 1 };
    s.putChunk({ ...chunk, blob: "b", idx: 0, last: false, bytes: 10, device: "x" });
    s.putChunk({ ...chunk, blob: "b", idx: 1, last: false, bytes: 4, device: "y" });
    s.putChunk({ ...chunk, blob: "c", idx: 0, last: false, bytes: 2, device: "x" });
    s.putChunk({ ...chunk, blob: "c", idx: 1, last: true, bytes: 1, device: "x" });
    expect([s.blobBytes("b"), s.blobBytes("c"), s.blobBytes("none")]).toEqual([14, 3, 0]);
    expect(s.dropPartialBlob("b", "x")).toBe(10);
    expect(s.getChunk("b", 0)).toBeUndefined();
    expect(s.getChunk("b", 1)).toBeDefined();
    expect(s.dropPartialBlob("b", "x")).toBe(0);
    expect(s.dropPartialBlob("c", "x")).toBe(0);
    expect(s.blobBytes()).toBe(7);
  });

  it("stores chunks with their last flag, and totals their bytes", () => {
    const s = makeStore(kind);
    s.putChunk({ blob: "b", idx: 0, last: false, n: "n", data: "d", bytes: 10, device: "x", at: 1 });
    s.putChunk({ blob: "b", idx: 1, last: true, n: "n", data: "d", bytes: 5, device: "y", at: 2 });
    expect(s.getChunk("b", 0)!.last).toBe(false);
    expect(s.getChunk("b", 1)!.last).toBe(true);
    expect(s.blobBytes()).toBe(15);
    s.dropChunksFrom("x");
    expect(s.pruneChunks(1)).toBe(0);
    expect(s.blobBytes()).toBe(5);
    // Pruning answers with the bytes it deleted.
    s.putChunk({ blob: "c", idx: 0, last: true, n: "n", data: "d", bytes: 7, device: "y", at: 3 });
    expect(s.pruneChunks(2)).toBe(5);
    expect(s.blobBytes()).toBe(7);
  });

  it("trims history to a byte cap in one pass, oldest first across rooms", () => {
    const s = makeStore(kind);
    // Five entries of 10, 20, 30, 40 and 50 bytes, alternating rooms, oldest first.
    for (let i = 1; i <= 5; i++) s.addHistory({ room: i % 2 === 0 ? "#b" : "#a", cur: i, at: i, msg: "x".repeat(10 * i) }, 100);
    const kept = () => [...s.history("#a", 99, 99, 0), ...s.history("#b", 99, 99, 0)].map((h) => h.cur).sort();
    s.trimHistory(150);
    expect(kept()).toEqual([1, 2, 3, 4, 5]);
    // 149: the oldest (10 bytes) goes, and nothing more: 140 is under the cap.
    s.trimHistory(149);
    expect(kept()).toEqual([2, 3, 4, 5]);
    // Exactly at a boundary: 90 kept (the two newest), as one at a time would leave it.
    s.trimHistory(90);
    expect(kept()).toEqual([4, 5]);
    expect(s.historyBytes()).toBe(90);
    s.trimHistory(0);
    expect(kept()).toEqual([]);
    s.trimHistory(0);
    expect(s.historyBytes()).toBe(0);
  });
});

describe("fork rows an older relay kept", () => {
  /** A database whose fork rows were written straight into the table, as a relay without a limit did. */
  function oldForks() {
    const db = sqlDb(new DatabaseSync(":memory:"));
    migrate(db);
    let at = 0;
    const put = (mesh: string, seq: number, kind: string, signer: string, a: string, b: string) =>
      db.exec("INSERT INTO forks (mesh, at, seq, kind, signer, a, b) VALUES (?, ?, ?, ?, ?, ?, ?)", mesh, ++at, seq, kind, signer, a, b);
    const s = new SqlStore(db, MESH);
    return {
      db,
      s,
      evidence: (a: string, b: string, times = 1, seq = 2) => {
        for (let i = 0; i < times; i++) put(MESH, seq, "evidence", `dev${i % 7}`, a, b);
      },
      pin: (signer: string, b: string, mesh = MESH) => put(mesh, 1, "pin", signer, "h", b),
      pairs: () => s.forks().map((f) => f.a + f.b),
    };
  }
  const report = (a: string, b: string) => ({ at: 9, seq: 2, kind: "evidence" as const, signer: "me", a, b });

  it("removes repeats before the limit applies, a bounded number a sweep", () => {
    const { s, evidence, pairs } = oldForks();
    evidence("a", "b", 800);
    evidence("b", "a", 700);
    evidence("x", "y", 40, 1);
    evidence("c", "d");
    evidence("e", "f", 3);
    s.trimForks(16);
    expect(pairs()).toHaveLength(1544 - FORK_SWEEP_BATCH);
    expect(new Set(pairs())).toEqual(new Set(["ab", "ba", "xy", "cd", "ef"]));
    s.trimForks(16);
    expect(pairs()).toEqual(["ab", "cd", "ef"]);
    expect(s.forks()[0]).toMatchObject({ at: 1 });
    s.trimForks(16);
    expect(pairs()).toEqual(["ab", "cd", "ef"]);
  });

  it("keeps the oldest different pairs up to the limit, wherever the repeats are", () => {
    const { s, evidence, pairs } = oldForks();
    for (let i = 0; i < 20; i++) {
      evidence("a", "b", 60);
      evidence("p", String(i));
    }
    for (let i = 0; i < 3; i++) s.trimForks(16);
    expect(pairs()).toEqual(["ab", ...Array.from({ length: 15 }, (_, i) => `p${i}`)]);
  });

  it.each([16, 16 + FORK_SWEEP_BATCH])("takes a new pair while %i repeats of another fill the places, and no known one", (repeats) => {
    const { s, evidence, pairs } = oldForks();
    evidence("a", "b", repeats);
    expect(s.addFork(report("a", "b"), 16)).toBe(false);
    expect(s.addFork(report("b", "a"), 16)).toBe(false);
    expect(s.addFork(report("c", "d"), 16)).toBe(true);
    for (let i = 0; i < 2; i++) s.trimForks(16);
    expect(pairs()).toEqual(["ab", "cd"]);
  });

  it("stores nothing while more rows are left than one sweep looks at, and does again after the sweeps", () => {
    const { db, s, evidence, pairs } = oldForks();
    evidence("a", "b", 3500);
    for (let sweeps = 0; sweeps < 3; sweeps++) {
      expect(s.addFork(report("c", "d"), 16)).toBeUndefined();
      expect(pairs()).toHaveLength(3500 - sweeps * FORK_SWEEP_BATCH);
      s.trimForks(16);
    }
    // The other kind, and another mesh, are not held up by it.
    evidence("a", "b", 600);
    expect(s.addFork(report("c", "d"), 16)).toBeUndefined();
    expect(s.addFork({ ...report("h", "x"), kind: "pin" }, 16)).toBe(true);
    expect(new SqlStore(db, "other").addFork(report("c", "d"), 16)).toBe(true);
    for (let i = 0; i < 2; i++) s.trimForks(16);
    expect(s.addFork(report("c", "d"), 16)).toBe(true);
    expect(pairs()).toEqual(["ab", "hx", "cd"]);
  });

  it("does not take a pair for a new one before all the different ones were counted", () => {
    const { s, evidence, pairs } = oldForks();
    evidence("a", "b", 16 + FORK_SWEEP_BATCH);
    for (let i = 0; i < 15; i++) evidence("p", String(i));
    expect(s.addFork(report("c", "d"), 16)).toBeUndefined();
    for (let i = 0; i < 2; i++) s.trimForks(16);
    expect(s.addFork(report("c", "d"), 16)).toBe(false);
    expect(pairs()).toEqual(["ab", ...Array.from({ length: 15 }, (_, i) => `p${i}`)]);
  });

  it("takes no new pair once the limit of different ones is there", () => {
    const { s, evidence } = oldForks();
    evidence("a", "b", 5);
    evidence("c", "d", 5);
    expect(s.addFork(report("e", "f"), 2)).toBe(false);
    expect(s.addFork(report("e", "f"), 3)).toBe(true);
  });

  it("trims a device's later pin rows, in that mesh only", () => {
    const { db, s, pin } = oldForks();
    for (const mesh of ["other", MESH]) for (const b of ["x", "y"]) pin("one", b, mesh);
    pin("two", "x");
    pin("three", "x");
    s.trimForks(2);
    expect(s.forks().map((f) => [f.signer, f.b])).toEqual([["one", "x"], ["two", "x"]]);
    expect(new SqlStore(db, "other").forks()).toHaveLength(2);
  });

  it("finds them through an index that a relay from before it can live with", () => {
    const { db } = oldForks();
    const plan = db.all("EXPLAIN QUERY PLAN SELECT 1 FROM forks WHERE mesh = ? AND kind = ? LIMIT ?", MESH, "pin", 17);
    expect(plan.map((r) => r["detail"])).toEqual([expect.stringContaining("COVERING INDEX forks_mesh_kind")]);
    expect(db.one("SELECT v FROM wim_meta WHERE k = 'reader'")!["v"]).toBe(1);
  });
});

describe("sql schema", () => {
  it("migrates once, keeps meshes apart, and refuses a newer schema", () => {
    const raw = new DatabaseSync(":memory:");
    const db = sqlDb(raw);
    migrate(db);
    migrate(db);
    const a = new SqlStore(db, MESH);
    const b = new SqlStore(db, "other");
    a.putSession({ ...session("A") });
    expect(b.sessions()).toEqual([]);
    expect(b.nextToken()).toBe(1);
    expect(a.nextToken()).toBe(1);
    expect(a.nextToken()).toBe(2);
    expect(db.one("SELECT v FROM wim_meta WHERE k = 'reader'")!["v"]).toBe(1);
    raw.prepare("UPDATE wim_meta SET v = ? WHERE k = 'schema'").run(SCHEMA_VERSION + 1);
    // A newer schema that needs a newer relay is refused.
    raw.prepare("UPDATE wim_meta SET v = ? WHERE k = 'reader'").run(SCHEMA_VERSION + 1);
    expect(() => migrate(db)).toThrow(/newer than this relay/);
    // So is a newer one that records no reader at all (written before readers existed).
    raw.prepare("DELETE FROM wim_meta WHERE k = 'reader'").run();
    expect(() => migrate(db)).toThrow(/newer than this relay/);
  });

  it("runs on a newer, additive schema without touching it: a relay rolled back keeps serving", () => {
    const raw = new DatabaseSync(":memory:");
    const db = sqlDb(raw);
    migrate(db);
    // What a newer relay's additive migration leaves: a new table and column, and the old reader.
    db.exec("CREATE TABLE future_rows (mesh TEXT NOT NULL, k TEXT NOT NULL, PRIMARY KEY (mesh, k))");
    db.exec("ALTER TABLE queue ADD COLUMN future TEXT NOT NULL DEFAULT ''");
    raw.prepare("UPDATE wim_meta SET v = ? WHERE k = 'schema'").run(SCHEMA_VERSION + 1);
    expect(() => migrate(db)).not.toThrow();
    expect(db.one("SELECT v FROM wim_meta WHERE k = 'schema'")!["v"]).toBe(SCHEMA_VERSION + 1);
    expect(db.one("SELECT v FROM wim_meta WHERE k = 'reader'")!["v"]).toBe(1);
    const st = new SqlStore(db, MESH);
    st.putSession(session("A"));
    st.enqueue({ sid: "A", cur: 1, id: "m", kind: "msg", fromDevice: "d", queuedAt: 1, bytes: 2, msg: "{}" });
    expect(st.queue("A", 0)).toHaveLength(1);
  });

  it("adds the fork index to a database the last release wrote, keeping its rows", () => {
    const raw = new DatabaseSync(":memory:");
    const db = sqlDb(raw);
    migrate(db);
    db.exec("DROP INDEX forks_mesh_kind");
    raw.prepare("UPDATE wim_meta SET v = 5 WHERE k = 'schema'").run();
    const row = { at: 1, seq: 2, kind: "evidence" as const, signer: "d", a: "a", b: "b" };
    db.exec("INSERT INTO forks (mesh, at, seq, kind, signer, a, b) VALUES (?, 1, 2, 'evidence', 'd', 'a', 'b')", MESH);
    migrate(db);
    expect(db.one("SELECT v FROM wim_meta WHERE k = 'schema'")!["v"]).toBe(SCHEMA_VERSION);
    expect(db.one("SELECT v FROM wim_meta WHERE k = 'reader'")!["v"]).toBe(1);
    expect(db.one("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'forks_mesh_kind'")).toBeDefined();
    expect(new SqlStore(db, MESH).forks()).toEqual([row]);
  });

  it("adds the expiry notices table to a database an older relay wrote, and an older relay runs on it", () => {
    const raw = new DatabaseSync(":memory:");
    const db = sqlDb(raw);
    migrate(db);
    // A database as schema 4 left it.
    db.exec("DROP TABLE expiry_notices");
    db.exec("DROP INDEX forks_mesh_kind");
    raw.prepare("UPDATE wim_meta SET v = 4 WHERE k = 'schema'").run();
    migrate(db);
    expect(db.one("SELECT v FROM wim_meta WHERE k = 'schema'")!["v"]).toBe(SCHEMA_VERSION);
    expect(db.one("SELECT v FROM wim_meta WHERE k = 'reader'")!["v"]).toBe(1);
    const st = new SqlStore(db, MESH);
    expect(st.expiriesFor("d", "n")).toEqual([]);
  });

  it("adds the retired sids table to a database an older relay wrote, binding nothing it forgot before", () => {
    const raw = new DatabaseSync(":memory:");
    const db = sqlDb(raw);
    migrate(db);
    // A database as schema 3 left it: a message from a session that relay already forgot.
    db.exec("DROP TABLE expiry_notices");
    db.exec("DROP TABLE retired_sids");
    db.exec("DROP INDEX forks_mesh_kind");
    raw.prepare("UPDATE wim_meta SET v = 3 WHERE k = 'schema'").run();
    db.exec("INSERT INTO messages (mesh, id, sender, at) VALUES (?, 'm', 'A', 1)", MESH);
    migrate(db);
    expect(db.one("SELECT v FROM wim_meta WHERE k = 'schema'")!["v"]).toBe(SCHEMA_VERSION);
    expect(db.one("SELECT v FROM wim_meta WHERE k = 'reader'")!["v"]).toBe(1);
    const st = new SqlStore(db, MESH);
    expect(st.getMessage("m")).toMatchObject({ sender: "A" });
    expect(st.retiredDevice("A")).toBeUndefined();
    st.retireSid("A", "d1", 10);
    st.retireSid("A", "d2", 20);
    expect(st.retiredDevice("A")).toBe("d2");
    st.pruneRetired(19);
    expect(st.retiredDevice("A")).toBe("d2");
    st.pruneRetired(20);
    expect(db.all("SELECT sid FROM retired_sids WHERE mesh = ?", MESH)).toEqual([]);
  });

  it("adds the idle table's fired column to a database an older relay wrote, keeping its rows armed", () => {
    const raw = new DatabaseSync(":memory:");
    const db = sqlDb(raw);
    migrate(db);
    // The idle table as schema 2 left it, with a row an older relay armed (and no later table).
    db.exec("ALTER TABLE idle DROP COLUMN fired");
    db.exec("DROP TABLE expiry_notices");
    db.exec("DROP TABLE retired_sids");
    db.exec("DROP INDEX forks_mesh_kind");
    raw.prepare("UPDATE wim_meta SET v = 2 WHERE k = 'schema'").run();
    db.exec("INSERT INTO idle (mesh, sub, target, exp) VALUES (?, 'A', 'B', 9)", MESH);
    migrate(db);
    expect(db.one("SELECT v FROM wim_meta WHERE k = 'schema'")!["v"]).toBe(SCHEMA_VERSION);
    expect(db.one("SELECT v FROM wim_meta WHERE k = 'reader'")!["v"]).toBe(1);
    const st = new SqlStore(db, MESH);
    expect(st.idleFor("B")).toEqual([{ sub: "A", target: "B", exp: 9, fired: null }]);
    st.putIdle({ sub: "A", target: "C", exp: 9, fired: "idle" });
    // An older relay rolled back onto it reads and writes the table as it always did: its columns
    // are all still there, and the rows it inserts read as armed.
    expect(db.all("SELECT sub, target, exp FROM idle WHERE mesh = ? ORDER BY target", MESH)).toEqual([
      { sub: "A", target: "B", exp: 9 },
      { sub: "A", target: "C", exp: 9 },
    ]);
    db.exec("INSERT INTO idle (mesh, sub, target, exp) VALUES (?, 'B', 'A', 7) ON CONFLICT (mesh, sub, target) DO UPDATE SET exp = excluded.exp", MESH);
    expect(st.idleFor("A")).toEqual([{ sub: "B", target: "A", exp: 7, fired: null }]);
  });

  it("runs each step as one transaction, so a step that fails part-way leaves nothing behind", () => {
    const raw = new DatabaseSync(":memory:");
    const db = sqlDb(raw);
    // A table the first step creates, made beforehand, so the step fails after its first statements.
    db.exec("CREATE TABLE IF NOT EXISTS wim_meta (k TEXT PRIMARY KEY, v INTEGER NOT NULL)");
    db.exec("CREATE TABLE cards (x INTEGER)");
    expect(() => migrate(db)).toThrow(/already exists/);
    expect(db.one("SELECT name FROM sqlite_master WHERE name = 'rosters'")).toBeUndefined();
    expect(db.one("SELECT v FROM wim_meta WHERE k = 'schema'")).toBeUndefined();
    db.exec("DROP TABLE cards");
    migrate(db);
    expect(db.one("SELECT v FROM wim_meta WHERE k = 'schema'")!["v"]).toBe(SCHEMA_VERSION);
  });

  it("records the reader on a database migrated before readers existed", () => {
    const raw = new DatabaseSync(":memory:");
    const db = sqlDb(raw);
    migrate(db);
    raw.prepare("DELETE FROM wim_meta WHERE k = 'reader'").run();
    migrate(db);
    expect(db.one("SELECT v FROM wim_meta WHERE k = 'reader'")!["v"]).toBe(1);
  });

  it("counts meshes by their genesis roster, and deletes one mesh's rows from every table that has a mesh column", () => {
    const raw = new DatabaseSync(":memory:");
    const db = sqlDb(raw);
    migrate(db);
    // A host's own table keyed by mesh goes too.
    db.exec("CREATE TABLE host_extra (mesh TEXT NOT NULL, v TEXT)");
    expect(meshCount(db)).toBe(0);
    for (const mesh of [MESH, "other"]) {
      const st = new SqlStore(db, mesh);
      st.insertRoster({ seq: 1, hash: "h1", json: "{}" });
      st.insertRoster({ seq: 2, hash: "h2", json: "{}" });
      st.putSession(session("A"));
      st.putBucket({ bkey: "k", tokens: 1, at: 0 });
      st.nextToken();
      db.exec("INSERT INTO host_extra (mesh, v) VALUES (?, 'x')", mesh);
    }
    expect(meshCount(db)).toBe(2);
    dropMesh(db, MESH);
    expect(meshCount(db)).toBe(1);
    const tables = db.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name <> 'wim_meta'").map((r) => String(r["name"]));
    expect(tables.length).toBeGreaterThan(15);
    for (const t of tables) expect(db.one(`SELECT COUNT(*) AS n FROM ${t} WHERE mesh = ?`, MESH)!["n"], t).toBe(0);
    const other = new SqlStore(db, "other");
    expect(other.rosterHead()).toBe(2);
    expect(other.sessions()).toHaveLength(1);
    expect(db.one("SELECT COUNT(*) AS n FROM host_extra WHERE mesh = 'other'")!["n"]).toBe(1);
    // The schema itself is kept.
    expect(db.one("SELECT v FROM wim_meta WHERE k = 'schema'")!["v"]).toBe(SCHEMA_VERSION);
  });
});

describe("repair", () => {
  const item = (sid: string, cur: number, kind: "msg" | "ci" = "msg", fromDevice = "dev") => ({ sid, cur, id: `${sid}${cur}`, kind, fromDevice, queuedAt: 5, bytes: 1, msg: "{}" });
  function place() {
    const db = sqlDb(new DatabaseSync(":memory:"));
    migrate(db);
    const s = new SqlStore(db, MESH);
    s.insertRoster({ seq: 1, hash: "h1", json: '{"revoked":[]}' });
    return { db, s };
  }

  it("changes nothing in a whole database, and nothing the second time", () => {
    const { db, s } = place();
    expect(repair(db, 9)).toBe(0);
    s.putSession({ ...session("A"), acked: 2, delivered: 4, nextCursor: 6 });
    for (const cur of [3, 4, 5]) s.enqueue(item("A", cur));
    s.putRoom({ room: "#r", created: 0, nextCursor: 2 });
    s.addHistory({ room: "#r", cur: 1, at: 0, msg: "{}" }, 10);
    expect(repair(db, 9)).toBe(0);
    db.exec("UPDATE sessions SET nextCursor = 3");
    db.exec("UPDATE rooms SET nextCursor = 1");
    expect(repair(db, 9)).toBe(2);
    expect([s.getSession("A")!.nextCursor, s.getRoom("#r")!.nextCursor]).toEqual([6, 2]);
    expect(repair(db, 9)).toBe(0);
  });

  /** What a relay of 2.3.0 left when it stopped after one statement and then ran on (stopped-2.3/make.ts). */
  type Left = {
    tale: string;
    session: { sid: string; acked: number; delivered: number; nextCursor: number } & Record<string, string | number>;
    queue: ({ cur: number; id: string; queuedAt: number; msg: string } & Record<string, string | number>)[];
    held: { cursor: number; seqs: Record<string, number>; taken: string[] };
  };
  const left = JSON.parse(readFileSync(new URL("stopped-2.3/cases.json", import.meta.url), "utf8")) as Left[];

  it.each(left)("a 2.3 relay's queue reaches its session in the order it was taken: $tale", ({ session: row, queue, held }) => {
    const { db, s } = place();
    const insert = (table: string, r: Record<string, string | number>) =>
      db.exec(`INSERT INTO ${table} (mesh, ${Object.keys(r).join(", ")}) VALUES (?${", ?".repeat(Object.keys(r).length)})`, MESH, ...Object.values(r));
    insert("sessions", { ...row, resume: "" });
    for (const q of queue) insert("queue", q);
    const from = (q: { msg: string }) => JSON.parse(q.msg) as { from: { sid: string }; seq: number };
    // By the client's rules: a message it has is not taken again, and none older than one it took from that sender.
    const fresh = queue.filter((q) => from(q).seq > (held.seqs[from(q).from.sid] ?? 0)).map((q) => q.id);
    repair(db, 9);
    const after = s.getSession(row.sid)!;
    const all = s.queue(row.sid, 0);
    expect(all.map((i) => i.id)).toEqual(queue.map((q) => q.id));
    expect(all[0]!.cur).toBeGreaterThan(after.acked);
    expect(after.nextCursor).toBeGreaterThan(all.at(-1)!.cur);
    // No cursor the writer holds is given to mail it has not had.
    expect(all.filter((i) => i.cur <= held.cursor && !held.taken.includes(i.id))).toEqual([]);
    expect(after.nextCursor).toBeGreaterThan(held.cursor);
    // The writer comes back with its cursor, as in `auth`.
    const seqs = { ...held.seqs };
    const got: string[] = [];
    for (const i of s.queue(row.sid, Math.max(after.acked, Math.min(held.cursor, after.delivered)))) {
      const { from: sender, seq } = from(i);
      if (seq <= (seqs[sender.sid] ?? 0)) continue;
      seqs[sender.sid] = seq;
      got.push(i.id);
    }
    expect(got).toEqual([...new Set(fresh)]);
    expect(repair(db, 9)).toBe(0);
  });

  it("has such queues with mail below the acknowledged cursor, and with a clock that was set back", () => {
    const reused = left.filter((c) => c.queue.length > 1 && c.queue[0]!.cur <= c.session.acked);
    expect(reused.length).toBeGreaterThan(0);
    // After two stops: new mail at a cursor the writer holds, which the relay does not know it holds.
    const unknown = left.filter((c) => c.queue.some((q) => q.cur > c.session.acked && q.cur <= Math.min(c.held.cursor, c.session.delivered) && !c.held.taken.includes(q.id)));
    expect(unknown.length).toBeGreaterThan(0);
    expect(reused.some((c) => c.queue.some((q, i) => i > 0 && q.queuedAt < c.queue[i - 1]!.queuedAt))).toBe(true);
  });

  it("moves mail that was delivered and not acknowledged the first time only: a whole relay leaves such mail at every stop", () => {
    const { db, s } = place();
    s.putSession({ ...session("A"), delivered: 1, nextCursor: 3 });
    for (const cur of [1, 2]) s.enqueue(item("A", cur));
    repair(db, 9);
    expect(s.queue("A", 0).map((i) => [i.id, i.cur])).toEqual([["A1", 3], ["A2", 4]]);
    s.putSession({ ...s.getSession("A")!, delivered: 4 });
    expect(repair(db, 9)).toBe(0);
    // Mail below what was acknowledged is no part of a whole database, and is moved at any start.
    s.putSession({ ...s.getSession("A")!, acked: 3 });
    repair(db, 9);
    expect(s.queue("A", 3).map((i) => [i.id, i.cur])).toEqual([["A1", 5], ["A2", 6]]);
  });

  it("gives a queue with mail below the acknowledged cursor new ones, in the same order", () => {
    const { db, s } = place();
    s.putSession({ ...session("A"), acked: 3, delivered: 3, nextCursor: 2 });
    for (const cur of [2, 1, 4]) s.enqueue(item("A", cur));
    repair(db, 9);
    expect(s.queue("A", 3).map((i) => [i.id, i.cur])).toEqual([["A1", 5], ["A2", 6], ["A4", 8]]);
    expect(s.getSession("A")!.nextCursor).toBe(9);
    expect(repair(db, 9)).toBe(0);
  });

  it("gives a CI notice queued without its message row one that names no sender", () => {
    const { db, s } = place();
    s.putSession({ ...session("A"), nextCursor: 2 });
    s.enqueue(item("A", 1, "ci"));
    expect(repair(db, 9)).toBe(1);
    expect(s.getMessage("A1")).toEqual({ id: "A1", sender: "", at: 5, rcpts: [] });
  });

  it("finishes what a stop cut short: a deleted mesh, a revoked device, a session that is gone", () => {
    const { db, s } = place();
    const other = new SqlStore(db, "deleted");
    other.putSession(session("Z"));
    for (const [sid, device] of [["A", "kept"], ["B", "gone"]] as const) {
      s.putSession({ ...session(sid, device), nextCursor: 3 });
      s.putInvite({ id: `inv-${device}`, device, exp: 99, pinSeq: 1, joiner: null });
      s.putJoin({ invite: `inv-${device}`, device: "new", body: "{}", exp: 99 });
      s.putChunk({ blob: device, idx: 0, last: true, n: "", data: "", bytes: 1, device, at: 1 });
      s.putCiRules(device, [], false);
      s.putExpiry({ device, name: "x", role: "sender", peer: "p", ids: [], count: 1, bytes: 1, first: 1, last: 1, at: 1 });
    }
    s.enqueue(item("A", 1, "msg", "gone"));
    s.enqueue(item("A", 2, "ci", "gone-not-a-device"));
    s.putRoom({ room: "#r", created: 0, nextCursor: 1 });
    for (const sid of ["A", "B", "C"]) {
      s.addMember("#r", sid);
      s.putCard(sid, "{}");
      s.putLease({ key: sid, holder: sid, token: 1, until: 99, granted: 0 });
      s.addWaiter({ key: "k", sid, ttl: 1, exp: 99 });
      s.putWatch({ key: "k", sid, exp: 99 });
      s.putIdle({ sub: "A", target: sid, exp: 99, fired: null });
      s.putIdle({ sub: sid, target: "A", exp: 99, fired: null });
    }
    s.enqueue(item("C", 1));
    s.insertRoster({ seq: 2, hash: "h2", json: '{"revoked":["gone"]}' });
    repair(db, 9);
    expect(other.sessions()).toEqual([]);
    expect(s.sessions().map((x) => x.sid)).toEqual(["A"]);
    expect(s.retiredDevice("B")).toBe("gone");
    expect(s.queue("A", 0).map((i) => i.cur)).toEqual([2]);
    expect(s.queue("C", 0)).toEqual([]);
    expect(s.members("#r")).toEqual(["A"]);
    expect(s.cards().map((c) => c.sid)).toEqual(["A"]);
    expect(s.leases().map((l) => l.holder)).toEqual(["A"]);
    expect([s.waiters("k").map((w) => w.sid), s.watchesFor("k").map((w) => w.sid)]).toEqual([["A"], ["A"]]);
    expect(s.idleArmed().map((r) => [r.sub, r.target])).toEqual([["A", "A"]]);
    expect([s.getInvite("inv-gone"), s.getJoin("inv-gone"), s.getChunk("gone", 0), s.ciRules("gone")]).toEqual([undefined, undefined, undefined, undefined]);
    expect([s.expiriesFor("gone", "x"), s.expiriesFor("kept", "x").length]).toEqual([[], 1]);
    expect([s.getInvite("inv-kept"), s.getJoin("inv-kept"), s.getChunk("kept", 0), s.ciRules("kept")]).not.toContain(undefined);
    expect(repair(db, 9)).toBe(0);
  });
});

describe("positional", () => {
  it("rewrites numbered parameters as plain ones, repeating values where a number repeats", () => {
    expect(positional("DELETE FROM t WHERE mesh = ?1 AND id IN (SELECT id FROM u WHERE mesh = ?1 AND at <= ?2)", ["m", 5])).toEqual([
      "DELETE FROM t WHERE mesh = ? AND id IN (SELECT id FROM u WHERE mesh = ? AND at <= ?)",
      "m",
      "m",
      5,
    ]);
    expect(positional("UPDATE t SET sid = ?2 WHERE mesh = ?1 AND sid = ?3", ["m", "new", "old"])).toEqual(["UPDATE t SET sid = ? WHERE mesh = ? AND sid = ?", "new", "m", "old"]);
    // A plain ? after ?3 is parameter 4, as in SQLite.
    expect(positional("SELECT ?3, ?, ?1", ["a", "b", "c", "d"])).toEqual(["SELECT ?, ?, ?", "c", "d", "a"]);
    expect(positional("SELECT * FROM t WHERE mesh = ? AND seq = ?", ["m", 2])).toEqual(["SELECT * FROM t WHERE mesh = ? AND seq = ?", "m", 2]);
  });
});
