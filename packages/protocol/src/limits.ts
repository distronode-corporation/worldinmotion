// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

/** Protocol identifier, also the prefix of every key-derivation, hashing and signing label. */
export const PROTOCOL = "wim/1";

/** Wire version carried in `hello`, `auth` and message plaintexts. */
export const WIRE_VERSION = 1;

const KiB = 1024;
const MiB = 1024 * KiB;
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Default limits from SPEC sections 5, 6, 8 and 9. A relay may lower the relay-side ones. */
export const LIMITS = {
  /** Largest frame a client sends, in UTF-8 bytes of its JSON text. */
  frameBytes: MiB,
  /** Largest frame a client accepts: a full frame plus room for the `deliver` envelope. */
  receiveFrameBytes: MiB + 4 * KiB,
  /** Largest frame before `auth` succeeds (`auth`, `join`, `create`). */
  preAuthFrameBytes: 16 * KiB,
  /** Largest message `text`, in UTF-8 bytes. The frame limit may allow less (SPEC section 6). */
  textBytes: 256 * KiB,
  /** Sends per session per minute, sustained. */
  sendsPerMinute: 60,
  /** Sends per session allowed in a burst. */
  sendBurst: 20,
  /** Broadcast (`*`) sends per session per minute. */
  broadcastsPerMinute: 6,
  /** Bytes one sender device may fan out to recipient queues per minute. */
  fanoutBytesPerMinute: 32 * MiB,
  /** Messages held in one recipient session's queue. */
  queuePerSession: 50,
  /** Of those, messages from any one sender device. */
  queuePerSenderDevice: 10,
  /** How long a queued message is kept. */
  queueLifetimeMs: DAY,
  /** How long a client has to answer `hello` with `auth`. */
  authDeadlineMs: 10 * 1000,
  /** Largest difference between an `auth` frame's `at` and the relay clock. */
  authSkewMs: 5 * MINUTE,
  /** How long a `notify_idle` request stays armed. */
  idleNoticeLifetimeMs: 12 * HOUR,
  /** Armed `notify_idle` requests per session. */
  notifyIdlePerSession: 16,
  /** How long a watched session stays offline, with no new connection, before its idle notices fire. */
  idleOfflineGraceMs: 60 * 1000,
  /** Sessions in one mesh. */
  sessionsPerMesh: 256,
  /** Sessions on one device. */
  sessionsPerDevice: 32,
  /** Ended sessions a relay remembers for one device, so that sends to them get `ended`. */
  endedPerDevice: 256,
  /** `create`, `join` and recovery `auth` frames per source address per hour, together. */
  createJoinPerSourcePerHour: 10,
  /**
   * WebSocket dials per source address per minute that may reach a mesh. Generous on purpose: an
   * office behind one address reconnects every session at once after a relay restart.
   */
  dialsPerSourcePerMinute: 600,
  /** Open connections per source address that have not authenticated yet. */
  preAuthSocketsPerSource: 256,
  /** Unexpired, unused invites per admin device. */
  liveInvitesPerDevice: 16,
  /** Default invite lifetime. */
  inviteDefaultTtlMs: HOUR,
  /** Longest invite lifetime. */
  inviteMaxTtlMs: 7 * DAY,
  /** Longest a relay keeps a short invite code's box: an hour, and never past the invite (SPEC section 5). */
  rdvLifetimeMs: HOUR,
  /** Largest box ciphertext in bytes; a full invite code is at most about 3 KiB. */
  rdvBoxBytes: 4 * KiB,
  /** Times a relay hands out one box; it deletes the box with the last. */
  rdvGetsPerBox: 3,
  /** Box fetches per source address per hour, found or not. */
  rdvGetsPerSourcePerHour: 30,
  /** Boxes stored per admin device, per mesh and per source address, per hour. */
  rdvPutsPerDevicePerHour: 16,
  rdvPutsPerMeshPerHour: 64,
  rdvPutsPerSourcePerHour: 64,
  /** Boxes a relay holds at once, across every mesh. */
  rdvBoxesPerRelay: 10_000,
  /** Rosters in one `roster` page. */
  rosterPageMax: 64,
  /** Bytes of rosters in one `roster` page. */
  rosterPageBytes: 512 * KiB,
  /** Fork reports accepted from one session and one device per hour. */
  forkReportsPerSessionPerHour: 8,
  forkReportsPerDevicePerHour: 16,
  /**
   * Fork rows a relay keeps for one mesh, counted for each kind on its own: pairs of rosters, and
   * devices whose `auth` pin did not match. The two never take each other's room.
   */
  forksPerMesh: 16,
  /** Rooms in one mesh. */
  roomsPerMesh: 64,
  /** Rooms one session may be in. */
  roomsPerSession: 16,
  /** Messages a relay keeps per room for `room.history`. */
  roomHistoryMessages: 100,
  /**
   * How long a relay keeps room history: 72 hours, the prekey retention forward secrecy promises
   * (SPEC section 9). It is also the longest a relay keeps a queued message or a blob chunk, so the
   * queue and blob lifetimes never exceed it (SPEC section 13).
   */
  roomHistoryLifetimeMs: 72 * HOUR,
  /** Messages in one `room.history` page. */
  roomHistoryPageMax: 50,
  /** Shortest and longest lease time to live. */
  leaseTtlMinMs: 1000,
  leaseTtlMaxMs: HOUR,
  /** Leases in one mesh, held by one session, and watched by one session. */
  leasesPerMesh: 256,
  leasesPerSession: 16,
  leaseWatchesPerSession: 16,
  /** How long a `lease.watch` stays armed. */
  leaseWatchLifetimeMs: HOUR,
  /** Plaintext bytes per blob chunk (the last chunk may be shorter). */
  blobChunkBytes: 256 * KiB,
  /** Largest file, and so at most 100 chunks. */
  blobFileBytes: 25 * MiB,
  blobMaxChunks: 100,
  /** Chunk bytes one device may store per day, and bytes stored per mesh. */
  blobBytesPerDevicePerDay: 200 * MiB,
  blobBytesPerMesh: 1024 * MiB,
  /** Chunk bytes all devices of one mesh may store per day (a hosted relay lowers this). */
  blobBytesPerMeshPerDay: 1024 * MiB,
  /** Expiry notices a relay keeps for one device until its sessions take them; past it the oldest go. */
  expiryNoticesPerDevice: 256,
  /** How long a relay keeps blob chunks. */
  blobLifetimeMs: DAY,
  /** Largest `card.set` or `card` frame (SPEC section 17). */
  cardFrameBytes: 64 * KiB,
  /** Bytes of cards in one `cards` page, and stored card bytes per device. */
  cardsPageBytes: 512 * KiB,
  cardBytesPerDevice: 256 * KiB,
  /** Leases held by all sessions of one device. */
  leasesPerDevice: 32,
  /** Longest a lease may be held continuously (acquire plus renewals). */
  leaseMaxHoldMs: 4 * HOUR,
  /** Room history bytes per mesh; the oldest messages are dropped first. */
  roomHistoryBytesPerMesh: 64 * MiB,
  /** Messages a receiver parks while it fetches a newer roster (`roster_behind`), per mesh. */
  parkedPerMesh: 64,
  /** Longest time a recovery code waits in memory for `wim recovery show`. */
  recoveryShowWindowMs: 10 * MINUTE,
  /** After handing an agent an information-only item, how long its session's sends stay `derived`. */
  derivedWindowMs: 10 * MINUTE,
  /** Pending (unauthenticated, waiting) join connections per invite and per mesh. */
  pendingJoinsPerInvite: 1,
  pendingJoinsPerMesh: 16,
  /** Verified recovery connections per mesh per hour, in their own bucket. */
  recoveryPerMeshPerHour: 5,
  /** Longest time from a task's `at` to its `deadline`. */
  taskDeadlineMaxMs: DAY,
  /** A receiver drops a message whose `at` is older than this. */
  messageMaxAgeMs: 47 * HOUR,
  /** A receiver drops a message whose `at` is further ahead of its clock than this. */
  messageMaxFutureMs: 10 * MINUTE,
  /**
   * A receiver remembers an accepted message id until `at` plus this. It exceeds the accept window
   * (`messageMaxAgeMs` + `messageMaxFutureMs`), so an id is never forgotten while still acceptable.
   */
  dedupeRetentionMs: 48 * HOUR + 10 * MINUTE,
  /** A device publishes a new prekey when its newest is this old (SPEC section 6b). */
  prekeyRotateMs: DAY,
  /** `until - at` of a prekey: senders may seal to it this long. A longer window is refused. */
  prekeyLifetimeMs: 2 * DAY,
  /**
   * A device deletes a prekey's secret this long after the prekey's `until`, so every box sealed
   * to it opens for at least 72 hours (a room history entry's whole life at the relay) and none
   * opens later than `until` plus 72 hours, with any key file.
   */
  prekeyRetentionMs: 72 * HOUR,
  /** Senders stop sealing to a prekey this long before its `until`, for clock skew. */
  prekeySendMarginMs: 10 * MINUTE,
  /**
   * Prekey secrets a device keeps at most. Daily rotation and deletion 120 hours after `at` keep
   * six alive at most; the cap only bounds the file when a clock misbehaves.
   */
  prekeysKept: 8,
  /** Largest body of a CI sender's HTTP request (SPEC section 18). */
  ciRequestBytes: 32 * KiB,
  /** Largest CI notice `text`, in UTF-8 bytes. */
  ciTextBytes: 4 * KiB,
  /** Largest CI ID token. */
  ciTokenBytes: 8 * KiB,
  /** CI requests per source address per minute, per mesh. */
  ciRequestsPerSourcePerMinute: 60,
  /** CI notices per counting key (a GitHub repository, or a device's GitLab share) per minute, sustained. */
  ciSendsPerMinute: 60,
  /** CI notices per counting key allowed in a burst. */
  ciSendBurst: 20,
  /** CI notices held in one recipient session's queue, apart from its messages. */
  ciQueuePerSession: 20,
  /** Of those, notices under any one counting key. */
  ciQueuePerKey: 10,
  /** Rule tags one device registers with the relay. */
  ciRuleTags: 64,
  /** GitHub token ids (`jti`) a relay remembers at once per mesh. */
  ciJtisPerMesh: 4096,
  /** Clock skew a relay allows on a CI request's `at` and on a token's times. */
  ciSkewMs: 5 * MINUTE,
  /** Longest a CI token may claim to live (`exp` - `iat`). */
  ciTokenMaxLifetimeMs: DAY,
  /** How long past a token's window (`nbf` or `iat` before, `exp` after) a notice's `at` may lie. */
  ciTokenWindowSkewMs: 5 * MINUTE,
  /** How long past a token's `exp` a receiver keeps its `jti`. */
  ciJtiRetentionMs: 10 * MINUTE,
  /** Fewest milliseconds between two JWKS fetches for a `kid` not held, per issuer. */
  jwksRefetchMs: MINUTE,
  /** How long a relay keeps an issuer's JWKS. */
  jwksRelayTtlMs: HOUR,
  /** How long a client keeps an issuer's JWKS. */
  jwksClientTtlMs: DAY,
  /** Largest JWKS answer. */
  jwksBytes: 64 * KiB,
} as const;

/** Outcome of a check that must not throw. `reason` is a stable, machine-readable string. */
export type Result<T = true> = { ok: true; value: T } | { ok: false; reason: string };

export function ok<T>(value: T): Result<T> {
  return { ok: true, value };
}

export function fail<T = never>(reason: string): Result<T> {
  return { ok: false, reason };
}
