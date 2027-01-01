// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

/*
 * The relay's durable state for one mesh, behind a synchronous interface. Both backends a relay
 * runs on (Node's `node:sqlite` and Durable Object SQLite) are synchronous, so the relay never
 * awaits its own state and every frame is handled to completion before the next.
 *
 * Everything that must survive a restart or a Durable Object hibernation lives here. The only
 * other state is the small per-connection object in `ConnState` (see relay.ts).
 */

import type { IdleWhy } from "@worldinmotion/protocol";

/** One stored roster version: its seq, `hash(roster)`, and the roster as JSON text. */
export type RosterRow = { seq: number; hash: string; json: string };

/**
 * Evidence that the mesh forked. `kind` `evidence` holds two full rosters sent with `roster.fork`;
 * `pin` holds the relay's hash and a client's pinned hash for the same seq (an `auth` pin that
 * did not match).
 */
export type ForkRow = { at: number; seq: number; kind: "evidence" | "pin"; signer: string; a: string; b: string };

/** The most fork rows one sweep of a mesh removes (`MeshStore.trimForks`). */
export const FORK_SWEEP_BATCH = 1000;

/** How many of one device's ended sessions beyond the cap (`endedPerDevice`) are forgotten at once: few, since each takes several statements and holds up every mesh of the relay. */
export const ENDED_TRIM_BATCH = 100;

/**
 * A registered invite. The relay knows only its id and expiry. `pinSeq` is the relay's newest
 * roster seq when the invite was registered, where the `joined` chain starts. `joiner` is the
 * device id that used it, or null while unused.
 */
export type InviteRow = { id: string; device: string; exp: number; pinSeq: number; joiner: string | null };

/** A join waiting for an admin's decision: the joining device id and the body forwarded to admins. */
export type JoinRow = { invite: string; device: string; body: string; exp: number };

/**
 * A session. `conn` is the id of the connection holding it, or null while it is offline. `ended`
 * is when it said `bye { ended: true }` (a tombstone, so later sends get `ended`), or null.
 * `resume` is `hash(session.resume)`. Cursors: `acked` is the last acknowledged, `delivered` the
 * highest sent on any connection, `nextCursor` the one the next queued message gets. `ci` is
 * whether the session sent `ci.rules` (SPEC section 18), so it takes CI notices.
 */
export type SessionRow = {
  sid: string;
  device: string;
  name: string;
  kind: string;
  status: "idle" | "busy";
  since: number;
  conn: string | null;
  ended: number | null;
  resume: string;
  acked: number;
  delivered: number;
  nextCursor: number;
  ci: boolean;
};

/**
 * A message waiting in a recipient session's queue, kept as the send frame's JSON text. `kind`
 * `ci` is a CI notice (SPEC section 18), delivered as `ci.deliver`, whose `fromDevice` holds its
 * counting key (`gh~...` or `gl~...`, never a device id).
 */
export type QueueItem = {
  sid: string;
  cur: number;
  id: string;
  kind: "msg" | "ci";
  fromDevice: string;
  queuedAt: number;
  bytes: number;
  msg: string;
};

/** Which session sent a message, and which sessions it was addressed to, for routing receipts. */
export type MessageRow = { id: string; sender: string; at: number; rcpts: string[] };

/**
 * An armed `notify_idle`: `sub` wants one notice when `target` next reports idle, ends or has been
 * offline for the grace period. `fired` is null while armed; once the notice fired while `sub` was
 * offline, it says why, and the row is kept until `exp` to be sent after `sub`'s next `ready`.
 */
export type IdleRow = { sub: string; target: string; exp: number; fired: IdleWhy | null };

/**
 * Queued items that expired unread, waiting to be told (SPEC section 7): one row per target
 * session, role and peer, merged as more expire. The target is a device and session name, not a
 * sid, since the relay forgets an abandoned session once its queue is empty: a later session under
 * that name on that device is told. `role` `sender` names the recipient address as `peer` and keeps
 * the first EXPIRED_IDS_MAX message ids; `recipient` names the sender (an address, or `ci`) and
 * keeps none. `first` and `last` are queue times, `at` when the row last changed.
 */
export type ExpiryRow = {
  device: string;
  name: string;
  role: "sender" | "recipient";
  peer: string;
  ids: string[];
  count: number;
  bytes: number;
  first: number;
  last: number;
  at: number;
};

/** A token bucket: `tokens` left as of time `at`. */
export type BucketRow = { bkey: string; tokens: number; at: number };

/** A room (`#name`). `nextCursor` numbers its history and never goes back, even after pruning. */
export type RoomRow = { room: string; created: number; nextCursor: number };

/** One message kept for `room.history`. */
export type HistoryRow = { room: string; cur: number; at: number; msg: string };

/**
 * A held lease: `holder` is a session id, `token` its fencing token, `until` when it ends, and
 * `granted` when this holder got it (renewals keep it, so a continuous hold can be capped).
 */
export type LeaseRow = { key: string; holder: string; token: number; until: number; granted: number };

/** A session waiting for a lease, first come first served (`seq`), giving up at `exp`. */
export type WaiterRow = { key: string; sid: string; ttl: number; exp: number; seq: number };

/** A `lease.watch`: one notice when `key` next frees, until `exp`. */
export type WatchRow = { key: string; sid: string; exp: number };

/** One stored blob chunk, its size in ciphertext bytes, the device that stored it, and when. */
export type ChunkRow = { blob: string; idx: number; last: boolean; n: string; data: string; bytes: number; device: string; at: number };

export interface MeshStore {
  /** The newest roster seq, or 0 when the mesh does not exist. */
  rosterHead(): number;
  getRoster(seq: number): RosterRow | undefined;
  /** Rosters with seq >= `from`, oldest first, at most `limit`. */
  rosterRange(from: number, limit: number): RosterRow[];
  /** Stores a roster only if none exists at its seq yet (the compare-and-swap). */
  insertRoster(row: RosterRow): boolean;
  /**
   * Stores a row unless one like it, or `limit` different ones of its kind, are kept already; false
   * then. Evidence is alike when it holds the same two rosters, in either order and whoever reports
   * them; a roster is always stored as the same text (its schema's field order). A pin mismatch is
   * only the device's own word, so a device has one row, its first. Rows an older relay stored more
   * than once count once. Undefined, and nothing stored, while more rows of the kind than one sweep
   * looks at (`limit` and FORK_SWEEP_BATCH) are left from one: which of them differ is not known yet.
   */
  addFork(row: ForkRow, limit: number): boolean | undefined;
  /**
   * One step of trimming what a relay from before the limit kept, for a kind with more than `limit`
   * rows; nothing to do costs a look at an index. From the oldest row on it keeps the first of each
   * alike row, up to `limit`, and removes the others, at most FORK_SWEEP_BATCH a call. So a row goes
   * only when an older one is alike, or `limit` older ones are different, however many calls it
   * takes. Evidence at seq 1 is never kept then (the relay takes none, see `forkEvidence`).
   */
  trimForks(limit: number): void;
  forks(): ForkRow[];

  getInvite(id: string): InviteRow | undefined;
  putInvite(row: InviteRow): void;
  deleteInvite(id: string): void;
  /** Unused invites registered by `device` that expire after `now`. */
  liveInviteCount(device: string, now: number): number;
  /** Invites with `exp <= now`. */
  expiredInvites(now: number): InviteRow[];
  invitesBy(device: string): InviteRow[];

  getJoin(invite: string): JoinRow | undefined;
  /** Inserts or replaces the join on an invite; either way it is then the newest. */
  putJoin(row: JoinRow): void;
  deleteJoin(invite: string): void;
  /** Every stored join, oldest first. */
  joins(): JoinRow[];

  getSession(sid: string): SessionRow | undefined;
  /** Inserts or replaces a session by sid. */
  putSession(row: SessionRow): void;
  /**
   * Deletes a session with everything keyed by it: its queue, idle subscriptions (both ways),
   * room memberships, leases it holds, lease waits and watches, and its card.
   */
  deleteSession(sid: string): void;
  sessions(): SessionRow[];
  sessionsOf(device: string): SessionRow[];
  /**
   * Moves a session to a new sid: its row, queue, receipt routes, idle subscriptions, rooms,
   * leases, lease waits and watches, and its card.
   */
  rekeySession(from: string, to: string): void;
  /**
   * Binds the sid of a session the relay forgot at `at` to its device (SPEC section 8): while the
   * binding lasts, a new session on another device may not take that sid, since message rows can
   * still route receipts by it. A later binding of the same sid replaces this one.
   */
  retireSid(sid: string, device: string, at: number): void;
  /** The device a forgotten sid is bound to, or undefined when it is bound to none. */
  retiredDevice(sid: string): string | undefined;
  /**
   * Deletes the bindings of sids forgotten at or before `before`. The sweep passes the cutoff it
   * gives `pruneMessages`, after it, so a binding outlasts every message row sent while its
   * session existed, whatever the queue lifetime was when it was forgotten.
   */
  pruneRetired(before: number): void;

  enqueue(item: QueueItem): void;
  /** Queued items for `sid` with cursor > `after`, oldest first, of both kinds. */
  queue(sid: string, after: number): QueueItem[];
  /** Queued items of one kind for `sid`: messages and CI notices have separate limits. */
  queueCount(sid: string, kind?: QueueItem["kind"]): number;
  queueCountFrom(sid: string, fromDevice: string): number;
  /** Deletes the items of `sid` with cursor <= `cur`. */
  dequeueThrough(sid: string, cur: number): void;
  /** Items queued at or before `before`, oldest first. */
  expiredQueue(before: number): QueueItem[];
  dropQueueItem(sid: string, cur: number): void;
  /** Deletes every queued item sent by `device`, in every queue. */
  dropQueueFrom(device: string): void;

  putMessage(row: MessageRow): void;
  getMessage(id: string): MessageRow | undefined;
  /** Forgets messages recorded at or before `before`. */
  pruneMessages(before: number): void;

  /** Inserts or replaces a subscription (one per subscriber and target). */
  putIdle(row: IdleRow): void;
  idleFor(target: string): IdleRow[];
  /** The subscriptions `sub` holds, armed or fired. */
  idleBy(sub: string): IdleRow[];
  /** Every subscription not fired yet, of every subscriber and target. */
  idleArmed(): IdleRow[];
  idleCount(sub: string): number;
  deleteIdle(sub: string, target: string): void;
  /** Deletes subscriptions with `exp <= now`. */
  pruneIdle(now: number): void;

  getExpiry(device: string, name: string, role: ExpiryRow["role"], peer: string): ExpiryRow | undefined;
  /** Inserts or replaces a row by device, name, role and peer. */
  putExpiry(row: ExpiryRow): void;
  /** The rows for one target session, senders first, then by peer. */
  expiriesFor(device: string, name: string): ExpiryRow[];
  deleteExpiry(device: string, name: string, role: ExpiryRow["role"], peer: string): void;
  /** Deletes every row whose target is on `device` (a revocation). */
  dropExpiriesOf(device: string): void;
  /** Keeps the `keep` rows for `device` that changed last (of one time, the newer rows), and deletes the rest. */
  trimExpiries(device: string, keep: number): void;

  getBucket(bkey: string): BucketRow | undefined;
  putBucket(row: BucketRow): void;
  /** Deletes buckets last touched at or before `before`. */
  pruneBuckets(before: number): void;

  getRoom(room: string): RoomRow | undefined;
  putRoom(row: RoomRow): void;
  roomCount(): number;
  /** Deletes rooms that have no members and no history left. */
  pruneRooms(): void;
  /** Member session ids, in join order. */
  members(room: string): string[];
  /** The rooms a session is in, sorted. */
  roomsOf(sid: string): string[];
  addMember(room: string, sid: string): void;
  removeMember(room: string, sid: string): void;
  /** Appends to a room's history and keeps only its newest `keep` entries. */
  addHistory(row: HistoryRow, keep: number): void;
  /**
   * Up to `limit` entries with cursor < `before` recorded after `since`, newest first. Rows at or
   * before `since` are past the retention and only wait for a sweep, so they are never read.
   */
  history(room: string, before: number, limit: number, since: number): HistoryRow[];
  /**
   * Deletes at most `limit` history entries recorded at or before `before`, and returns how many
   * it deleted. The bound keeps one sweep short however much has expired (the first sweep after
   * the retention shrinks); the next sweep takes the rest.
   */
  pruneHistory(before: number, limit: number): number;
  /** Bytes of history kept for the whole mesh. */
  historyBytes(): number;
  /**
   * Deletes the mesh's oldest history entries (any room) until at most `maxBytes` are kept, in one
   * pass: the same entries as dropping the oldest one at a time while over the cap.
   */
  trimHistory(maxBytes: number): void;

  getLease(key: string): LeaseRow | undefined;
  putLease(row: LeaseRow): void;
  deleteLease(key: string): void;
  leases(): LeaseRow[];
  leasesHeldBy(sid: string): number;
  /** Leases with `until <= now`. */
  expiredLeases(now: number): LeaseRow[];
  /** The next fencing token. One counter for the whole mesh, so tokens rise for every key. */
  nextToken(): number;
  /** Queues a wait, unless this session already waits for this key. */
  addWaiter(row: Omit<WaiterRow, "seq">): void;
  /** Waiters for `key`, first come first served. */
  waiters(key: string): WaiterRow[];
  deleteWaiter(key: string, sid: string): void;
  waitsBy(sid: string): number;
  /** Waiters with `exp <= now`. */
  expiredWaiters(now: number): WaiterRow[];
  putWatch(row: WatchRow): void;
  watchesFor(key: string): WatchRow[];
  watchesBy(sid: string): number;
  deleteWatch(key: string, sid: string): void;
  /** Deletes watches with `exp <= now`. */
  pruneWatches(now: number): void;

  getChunk(blob: string, idx: number): ChunkRow | undefined;
  /** Inserts or replaces a chunk by blob and index. */
  putChunk(row: ChunkRow): void;
  /** Bytes of every chunk stored for the mesh, or of one blob's. */
  blobBytes(blob?: string): number;
  /** Deletes chunks stored at or before `before`, and returns how many bytes they held. */
  pruneChunks(before: number): number;
  /**
   * Deletes the chunks `device` stored of a blob that has no `last` chunk yet, and returns how many
   * bytes they held. A blob with its `last` chunk may be announced already, so it stays.
   */
  dropPartialBlob(blob: string, device: string): number;
  dropChunksFrom(device: string): void;

  /** The newest peer card (a sealed send frame as JSON) per session, replacing any older one. */
  putCard(sid: string, msg: string): void;
  deleteCard(sid: string): void;
  /** Every stored card, by session id. */
  cards(): { sid: string; msg: string }[];

  /** A device's CI rule tags and GitLab setting (SPEC section 18), replacing any it had. */
  putCiRules(device: string, tags: string[], gitlab: boolean): void;
  ciRules(device: string): { tags: string[]; gitlab: boolean } | undefined;
  deleteCiRules(device: string): void;
  /** Whether a GitHub token's `jti` hash is held and not past its `exp`. */
  hasJti(jti: string, now: number): boolean;
  putJti(jti: string, exp: number): void;
  /** Deletes `jti`s past their `exp`, and returns how many are left. */
  pruneJtis(now: number): number;
}
