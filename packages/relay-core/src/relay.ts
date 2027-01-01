// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import {
  b64u,
  bytesEqual,
  ciAtFresh,
  ciNoticeOf,
  gitlabCountingKey,
  clientFrameSchema,
  CLOSE,
  detectFork,
  EXPIRED_IDS_MAX,
  fitsUtf8,
  hash,
  isRecoveryName,
  isRoom,
  LIMITS,
  parseClientFrame,
  parseJson,
  parseRecoverAuthFrame,
  randomBytes,
  relayDialUrl,
  RELAY_FEATURES,
  utf8,
  verifyAuth,
  verifyGenesisRoster,
  verifyJoin,
  verifyNextRoster,
  verifyRecoverAuth,
  WIRE_VERSION,
  type AuthFrame,
  type BlobPutFrame,
  type CiRequest,
  type GithubSeen,
  type ClientFrame,
  type IdleWhy,
  type CreateFrame,
  type JoinFrame,
  type Peer,
  type RdvPutFrame,
  type ReceiptFrame,
  type RecoverAuthFrame,
  type Roster,
  type SendFrame,
  type SendResult,
} from "@worldinmotion/protocol";
import type { RdvOutcome, RdvPut } from "./rdv.ts";
import { ENDED_TRIM_BATCH, type ExpiryRow, type ForkRow, type IdleRow, type JoinRow, type LeaseRow, type MeshStore, type QueueItem, type RoomRow, type SessionRow } from "./store.ts";

/** One client connection, as the host's transport presents it. */
export type Conn = {
  /** Unique among the host's open connections, and stable across a hibernation. */
  id: string;
  send(text: string): void;
  close(code: number, reason: string): void;
};

/**
 * Everything the relay knows about a connection, kept by the host beside the socket (a Durable
 * Object stores it as the WebSocket attachment). It is small and JSON-serialisable, so a relay
 * instance can be dropped at any moment and rebuilt from the store plus these objects.
 */
export type ConnState = {
  /** `recover`: a recovery record's connection (SPEC 4a), which may only read and publish rosters. */
  phase: "pre" | "authed" | "recover" | "closed";
  /** The `hello` nonce this connection's `auth` must sign. */
  nonce: string;
  /** When a connection that has not authenticated is closed (ms), or 0 once authenticated. */
  deadline: number;
  /** The host's key for the client's source address (`sourceKey`, a keyed hash), for rate limits. */
  source: string;
  /** The invite id a joining connection waits on, or null. */
  join: string | null;
  sid: string | null;
  device: string | null;
  name: string | null;
  /**
   * Set once the session has sent `presence` on this connection, so its peer row says it reports
   * turns (SPEC section 8). Absent until then, and in states an older relay saved.
   */
  presence?: true;
};

export type Limits = { -readonly [K in keyof typeof LIMITS]: number };

export type RelayConfig = {
  meshId: string;
  /** The relay's exact public base URLs; an `auth` must name one of them byte for byte. */
  relayUrls: readonly string[];
  /** When set, `create` must carry this operator key. */
  createKey?: string;
  /**
   * When set, every `create` is refused with this message, whatever key it carries: a relay
   * whose operator did not open creation, or whose creation settings are wrong (see
   * `createRule`). Without it or `createKey`, anyone may create a mesh.
   */
  createRefused?: string;
  /** Lower relay-side limits than the protocol defaults. */
  limits?: Partial<Limits>;
  /**
   * Whether the relay takes CI senders (SPEC section 18, `WIM_CI=1`). Off unless set: the relay
   * then answers `ci.rules` as an older relay does (`unknown_type`) and stores nothing.
   */
  ci?: boolean;
};

/**
 * A host commits what one call of the relay (`onOpen`, `onMessage`, `onClose`, `tick`, `ci`) changes
 * in the store as a whole or not at all, and lets what it sends out only after that commit:
 * one event writes more than once (a message and its cursor, a roster and the sessions it revokes).
 */
export type RelayHost = {
  store: MeshStore;
  now(): number;
  /** Every open connection on this mesh, including ones restored after a hibernation. */
  connections(): Iterable<Conn>;
  getState(conn: Conn): ConnState | undefined;
  setState(conn: Conn, state: ConnState): void;
  /** Operational events worth an operator's attention (forks, revocation purges). */
  log(event: string, fields: Record<string, unknown>): void;
  /**
   * The pre-auth limit per source address, spent by every `create`, `join` and recovery `auth`
   * (an ordinary `auth` is not counted). A new mesh id means a new relay instance, so a limit
   * kept in one mesh's store cannot stop one address creating many meshes: a host that serves
   * several meshes passes a limiter shared by all of them. Without one, the relay keeps the
   * limit in this mesh's store.
   */
  allowSource?(source: string, now: number): boolean;
  /**
   * Whether the relay may hold one more mesh (a cap across every mesh the host serves), asked
   * only for a valid `create` of a mesh that does not exist yet. Without it, there is no cap.
   */
  admitMesh?(): boolean;
  /**
   * The relay-wide store for short invite codes (SPEC section 5, `Rendezvous`), handed an
   * `rdv.put` the relay has checked and the function that answers it. A host whose store is in
   * another object answers once that object has, which may be after this call returns. Without
   * it, `rdv.put` is answered `unsupported`.
   */
  rdvPut?(put: RdvPut, answer: (outcome: RdvOutcome) => void): void;
  /**
   * Deletes everything the host keeps for this mesh, as idle expiry does: its stored state, its
   * place in any mesh count, and this relay instance (the mesh no longer exists, so the next dial
   * builds a fresh one). Called after an admin's `mesh.delete` (SPEC section 11), once the relay
   * has answered it and closed every connection. Without it, `mesh.delete` is answered
   * `unsupported` and nothing is deleted.
   */
  deleteMesh?(): void;
};

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/**
 * The longest any relay keeps a room history entry, a queued message or a blob chunk. It is the
 * protocol's room history lifetime (72 hours, the prekey retention that forward secrecy
 * promises). Relay-side limits may lower each of those lifetimes but never raise one past this.
 * Peer cards are not covered: the relay keeps a session's newest card while the session exists,
 * and clients re-seal cards themselves.
 */
export const RETENTION_MS: number = LIMITS.roomHistoryLifetimeMs;

/**
 * The most room history rows one sweep (`tick`) deletes per mesh. History is bounded (100 per
 * room, 64 MiB per mesh), so this only matters when much expires at once, as on the first sweep
 * after the retention shrank from 7 days: the backlog then goes over a few sweeps, each short
 * enough for a Durable Object alarm, and expired rows are never served in the meantime.
 */
export const HISTORY_SWEEP_BATCH = 256;

/** The lifetimes of relay-held ciphertext, which `RETENTION_MS` caps. */
const RETAINED = ["roomHistoryLifetimeMs", "queueLifetimeMs", "blobLifetimeMs"] as const;

// Every client frame type the protocol defines, so a pre-auth `send` can be told apart from a
// type that does not exist at all (the first is `unauthorized`, the second `unknown_type`).
const CLIENT_TYPES: ReadonlySet<string> = new Set(clientFrameSchema.options.map((o) => o.shape.t.value));

// Parse failures that have an error code of their own; everything else is `malformed`.
const PARSE_CODES: Record<string, string> = {
  duplicate_key: "duplicate_key",
  unknown_type: "unknown_type",
  too_large: "too_large",
};

type Target = { to: string; session: SessionRow };

/**
 * A relay's answer to a CI sender's HTTP request (SPEC section 18): the status, the JSON body,
 * and for 429 the seconds to wait. 503 is the host's, when the event could not be committed.
 */
export type CiAnswer = { status: 200 | 400 | 403 | 404 | 413 | 429 | 503; body: Record<string, unknown>; retryAfter?: number };

/** What a relay that takes no CI senders answers (an older relay answers 404 too). */
export const CI_NOT_FOUND: CiAnswer = { status: 404, body: { t: "error", code: "not_found", message: "this relay takes no CI senders" } };

/** The one answer to every refusal SPEC section 18 groups under 403, so a caller learns nothing about which check failed. */
export const CI_UNAUTHORIZED: CiAnswer = { status: 403, body: { t: "error", code: "unauthorized", message: "not accepted" } };

/** The `error` code and message for each way the relay-wide store refuses an `rdv.put`. */
const RDV_REFUSALS: Record<Exclude<RdvOutcome, "stored">, [string, string]> = {
  exists: ["rdv_exists", "a short invite code with that id is already stored"],
  limited: ["limited", "too many short invite codes from this address for now; try again later"],
  full: ["full", "this relay holds as many short invite codes as it can; try again later"],
  unavailable: ["unavailable", "the relay could not store the short invite code"],
};
type LeaseStatus = "granted" | "held" | "released" | "expired" | "renewed" | "refused";

/**
 * What a connection may still do for a session that is offline and may have been another's since (`owns`):
 * send what it sent, say what it received, read, and use its device's own rights. Nothing in here
 * changes the session, its queue, rooms, leases, card or notices, and a frame that is not in here is not taken.
 */
const LATE_FRAMES: ReadonlySet<string> = new Set<ClientFrame["t"]>([
  "send", "receipt", "blob.put", "blob.get", "peers", "cards.get", "room.history", "lease.list",
  "roster.get", "roster.publish", "roster.fork", "invite.create", "rdv.put", "mesh.delete", "ping", "auth", "create", "join",
]);

/**
 * The relay for one mesh: a state machine with no I/O. The host feeds it connection events and a
 * clock and gives it a store; it answers by calling `send` and `close` on connections.
 */
export class MeshRelay {
  readonly limits: Limits;
  private readonly config: RelayConfig;
  private readonly host: RelayHost;
  private readonly store: MeshStore;
  private cached: Roster | undefined;
  /**
   * Set by `tick` once it found the store without this mesh. Only this instance's `create` makes
   * the mesh exist, so later ticks need not ask the store again until it does.
   */
  private absent = false;
  /**
   * The mesh's stored blob bytes, read from the store at the first upload and kept from then on:
   * an upload adds its chunk, the sweep subtracts what it deleted, and a revocation or a deleted
   * mesh makes the next upload read the store again. No upload sums every chunk.
   */
  private blobUsed: number | undefined;
  /**
   * The connections that were missing when this instance was built, by the session they had (reconcile).
   * A host that rebuilds the relay for a closing connection's last frame finds that connection's socket
   * gone already: it still has its session, until another connection signs in for it.
   */
  private readonly missing = new Map<string, string>();

  constructor(config: RelayConfig, host: RelayHost) {
    if (config.relayUrls.length === 0) throw new TypeError("MeshRelay: at least one relay URL");
    // relayDialUrl validates both the URL spelling and the mesh id, and throws on either.
    for (const url of config.relayUrls) relayDialUrl(url, config.meshId);
    this.config = config;
    this.host = host;
    this.limits = { ...LIMITS, ...config.limits };
    for (const k of RETAINED) this.limits[k] = Math.min(this.limits[k], RETENTION_MS);
    this.store = host.store;
    this.reconcile();
  }

  /**
   * Whether this mesh exists: it has a genesis roster. Until it does, the relay writes nothing to
   * the store except the `create` that makes it, so a host can drop (or never persist) the state
   * of a mesh id that was only dialled.
   */
  exists(): boolean {
    return this.store.rosterHead() > 0;
  }

  /**
   * Whether an authenticated (or recovery) connection is open on this mesh. A host measures how
   * long a mesh has been idle from the moment this turns false.
   */
  active(): boolean {
    for (const c of this.host.connections()) {
      const phase = this.host.getState(c)!.phase;
      if (phase === "authed" || phase === "recover") return true;
    }
    return false;
  }

  // ---- connection events ----

  /** A new connection. `source` is the host's rate-limit key for the client's address. */
  onOpen(conn: Conn, opts: { source: string }): void {
    const now = this.host.now();
    const nonce = b64u.encode(randomBytes(32));
    this.host.setState(conn, {
      phase: "pre",
      nonce,
      deadline: now + this.limits.authDeadlineMs,
      source: opts.source,
      join: null,
      sid: null,
      device: null,
      name: null,
    });
    this.emit(conn, { t: "hello", v: WIRE_VERSION, nonce, at: now });
  }

  onMessage(conn: Conn, text: string): void {
    const st = this.host.getState(conn);
    if (st === undefined || st.phase === "closed") return;
    if (st.phase === "pre") this.preAuth(conn, st, text);
    else if (st.phase === "recover") this.recovering(conn, st, text);
    else this.authed(conn, st, text);
  }

  onClose(conn: Conn): void {
    const st = this.host.getState(conn);
    if (st === undefined || st.phase === "closed") return;
    this.host.setState(conn, { ...st, phase: "closed" });
    // A disconnect is not an end: the session keeps its name, queue, rooms and leases.
    if (st.phase !== "authed") return;
    const s = this.speaksFor(conn, st);
    if (s !== undefined) this.goOffline(s);
  }

  /**
   * The session an authenticated connection may still speak for, or undefined once it has none:
   * another connection has it, or it ended or was forgotten, before the host told of this one's close
   * (see `claim`). With no connection in the row, whether it still has it is for `owns` to say.
   */
  private speaksFor(conn: Conn, st: ConnState): SessionRow | undefined {
    const s = this.store.getSession(st.sid!);
    return s !== undefined && s.ended === null && (s.conn === null || s.conn === conn.id) ? s : undefined;
  }

  /**
   * Whether `s` is still this connection's, so that it may change it. Else another one may have had it
   * since and left it offline, and what it holds (queued mail, leases, rooms) is for the next.
   */
  private owns(conn: Conn, s: SessionRow): boolean {
    return (s.conn ?? this.missing.get(s.sid)) === conn.id;
  }

  /**
   * Expiry sweeps. Call about once a second. Connections past their pre-auth deadline are closed
   * first; the store sweeps run only for a mesh that exists.
   */
  tick(now: number): void {
    const L = this.limits;
    for (const conn of this.host.connections()) {
      const st = this.host.getState(conn)!;
      if (st.phase !== "pre" || st.deadline > now) continue;
      if (st.join !== null) this.error(conn, "invite_expired", "the invite expired before an admin answered", "join");
      this.shut(conn, st, CLOSE.authTimeout, "auth timeout");
    }
    // A mesh that does not exist has nothing stored to sweep, so a dialled id costs no store work.
    if (this.absent || (this.cached === undefined && !this.exists())) {
      this.absent = true;
      return;
    }

    // Sessions first, so a sender gone for a day no longer receives receipts below.
    const sessions = this.store.sessions();
    let forgotAbandoned = false;
    const ended = new Map<string, SessionRow[]>();
    for (const s of sessions) {
      const tombstoneDone = s.ended !== null && s.ended <= now - L.queueLifetimeMs;
      const abandoned = s.ended === null && s.conn === null && s.since <= now - L.queueLifetimeMs;
      // The queue is counted only for a session that could go now: a live one, or a tombstone
      // still within its lifetime, costs the sweep no query.
      if (tombstoneDone || (abandoned && this.store.queueCount(s.sid, "msg") + this.store.queueCount(s.sid, "ci") === 0)) {
        this.forget(s, now);
        if (abandoned) forgotAbandoned = true;
      } else if (s.ended !== null) {
        const of = ended.get(s.device);
        if (of === undefined) ended.set(s.device, [s]);
        else of.push(s);
      }
    }
    // A relay from before the cap may have left more than it allows.
    for (const rows of ended.values()) this.trimEnded(rows, now);
    // A forgotten session stays in every connected session's peer list until the next push,
    // so the sweep pushes once when it forgot at least one abandoned session. Tombstones
    // need no push: ended sessions are not in peer lists.
    if (forgotAbandoned) this.pushPeers();
    this.fireOffline(sessions, now);

    // Each expiry is merged into its notices first, so a sweep that expires many items tells each
    // target one notice per peer, not one per item.
    const told = new Map<string, { device: string; name: string }>();
    for (const item of this.store.expiredQueue(now - L.queueLifetimeMs)) {
      this.store.dropQueueItem(item.sid, item.cur);
      const m = this.store.getMessage(item.id)!;
      const senderRow = this.store.getSession(m.sender);
      const sender = this.connFor(senderRow);
      const rcpt = this.store.getSession(item.sid)!;
      const to = this.address(rcpt);
      // The per-id receipt stays for an online sender: a client that predates the notice reads it.
      if (sender) this.emit(sender, { t: "receipt", id: item.id, to, status: "expired" });
      this.noteExpired(item, rcpt, to, senderRow, now, told);
    }
    for (const t of told.values()) {
      const c = this.connFor(this.liveSession(t.device, t.name));
      if (c) this.sendExpired(c, t.device, t.name);
    }
    this.store.pruneMessages(now - L.queueLifetimeMs);
    this.store.pruneRetired(now - L.queueLifetimeMs);
    this.store.pruneJtis(now);
    this.store.pruneIdle(now);
    for (const inv of this.store.expiredInvites(now)) {
      // The join first: a relay that stops between the two leaves no join without its invite.
      this.store.deleteJoin(inv.id);
      this.store.deleteInvite(inv.id);
    }

    // Leases first: one that ended within this sweep goes to a waiter whose wait was still running
    // at its `until` (free), even when that wait has ended by now. Waiters of leases still held
    // whose own wait passed give up after.
    for (const l of this.store.expiredLeases(now)) this.free(l, "expired", now);
    for (const w of this.store.expiredWaiters(now)) {
      this.store.deleteWaiter(w.key, w.sid);
      this.leaseTo(this.store.getSession(w.sid), w.key, "expired");
    }
    this.store.pruneWatches(now);

    this.store.pruneHistory(now - L.roomHistoryLifetimeMs, HISTORY_SWEEP_BATCH);
    this.store.pruneRooms();
    this.store.trimForks(L.forksPerMesh);
    const freed = this.store.pruneChunks(now - L.blobLifetimeMs);
    if (this.blobUsed !== undefined) this.blobUsed -= freed;
    // The slowest bucket (blob bytes per device) refills completely within a day.
    this.store.pruneBuckets(now - DAY);
  }

  // ---- before auth ----

  private preAuth(conn: Conn, st: ConnState, text: string): void {
    if (!fitsUtf8(text, this.limits.preAuthFrameBytes)) {
      this.error(conn, "too_large", "frames before auth are limited in size");
      return this.shut(conn, st, CLOSE.protocol, "too large");
    }
    const parsed = parseClientFrame(text, { preAuth: true });
    // A recovery `auth` has its own shape (no session, a genesis pin), so a session `auth` parse fails on it.
    const recover = parsed.ok ? undefined : parseRecoverAuthFrame(text);
    if (recover?.ok) return this.recoverAuth(conn, st, recover.value);
    if (!parsed.ok) {
      if (parsed.reason === "unknown_type") {
        const t = peekType(text);
        if (CLIENT_TYPES.has(t)) return this.error(conn, "unauthorized", "authenticate first", t);
        return this.error(conn, "unknown_type", "unknown frame type", t);
      }
      this.error(conn, PARSE_CODES[parsed.reason] ?? "malformed", parsed.reason);
      return this.shut(conn, st, CLOSE.protocol, "malformed");
    }
    const f = parsed.value;
    if (f.t === "auth") return this.auth(conn, st, f);
    if (!this.allowSource(st)) {
      this.error(conn, "limited", "too many create or join requests from this address", f.t);
      return this.shut(conn, st, CLOSE.limited, "limited");
    }
    if (f.t === "create") return this.create(conn, f);
    this.join(conn, st, f as JoinFrame);
  }

  /**
   * A recovery record's `auth` (SPEC 4a): relay, nonce and clock checks, a genesis pin, and a
   * current recovery record as the device. It opens no session; the connection may then only read
   * the chain and publish one roster.
   *
   * Every attempt is charged to its source's pre-auth budget (the one `create` and `join` spend)
   * before anything else is checked. The mesh's own recovery budget (`recoveryPerMeshPerHour`)
   * is spent only by an attempt whose signature verified, so attempts that fail verification
   * never use it up. A mesh that does not exist is refused before that budget is touched.
   */
  private recoverAuth(conn: Conn, st: ConnState, f: RecoverAuthFrame): void {
    const refuse = (code: string, message: string, close: number) => {
      this.error(conn, code, message, "auth");
      this.shut(conn, st, close, code);
    };
    if (!this.allowSource(st)) return refuse("limited", "too many recovery attempts from this address", CLOSE.limited);
    if (!this.exists()) return refuse("unauthorized", "unknown mesh", CLOSE.unauthorized);
    const L = this.limits;
    const now = this.host.now();
    const genesis = JSON.parse(this.store.getRoster(1)!.json) as Roster;
    const v = verifyRecoverAuth(f, { roster: this.roster(), genesis }, { relay: this.config.relayUrls, nonce: st.nonce, now, skewMs: L.authSkewMs });
    if (!v.ok) return refuse("unauthorized", v.reason, CLOSE.unauthorized);
    const level = this.level("recover", L.recoveryPerMeshPerHour, L.recoveryPerMeshPerHour / HOUR, now);
    if (level < 1) return refuse("limited", "too many recovery attempts for this mesh", CLOSE.limited);
    this.spend("recover", level, 1, now);
    this.host.setState(conn, { ...st, phase: "recover", deadline: 0, device: f.device });
    this.emit(conn, { t: "recover.ready", roster: this.roster() });
  }

  private recovering(conn: Conn, st: ConnState, text: string): void {
    if (!fitsUtf8(text, this.limits.frameBytes)) return this.error(conn, "too_large", "frame is too large");
    const parsed = parseClientFrame(text);
    if (!parsed.ok) return this.error(conn, PARSE_CODES[parsed.reason] ?? "malformed", parsed.reason);
    const f = parsed.value;
    if (f.t === "roster.get") return this.rosterGet(conn, f.from);
    if (f.t !== "roster.publish") return this.error(conn, "unauthorized", "a recovery connection only reads and publishes rosters", f.t);
    this.publish(conn, st.device!, f.roster, this.host.now());
    this.shut(conn, this.host.getState(conn)!, CLOSE.recovered, "recovered");
  }

  private create(conn: Conn, f: CreateFrame): void {
    if (this.config.createRefused !== undefined) return this.error(conn, "unauthorized", this.config.createRefused, "create");
    const key = this.config.createKey;
    if (key !== undefined && !bytesEqual(utf8(f.key ?? ""), utf8(key))) {
      return this.error(conn, "unauthorized", "this relay needs an operator key to create a mesh", "create");
    }
    if (f.roster.mesh !== this.config.meshId) return this.error(conn, "malformed", "the roster is for another mesh", "create");
    const v = verifyGenesisRoster(f.roster);
    if (!v.ok) return this.error(conn, "roster_invalid", v.reason, "create");
    if (this.exists()) return this.error(conn, "mesh_exists", "a mesh with this id already exists", "create");
    if (this.host.admitMesh?.() === false) {
      return this.error(conn, "full", "this relay holds as many meshes as it accepts; try again later", "create");
    }
    // The relay handles one frame at a time, so nothing can insert a genesis between the
    // `exists()` check above and this insert.
    this.store.insertRoster({ seq: 1, hash: hash(v.value), json: JSON.stringify(v.value) });
    this.cached = v.value;
    this.absent = false;
    this.emit(conn, { t: "roster", chain: [v.value], more: false });
  }

  private join(conn: Conn, st: ConnState, f: JoinFrame): void {
    const now = this.host.now();
    if (f.mesh !== this.config.meshId || !this.exists()) return this.error(conn, "unauthorized", "unknown mesh", "join");
    // The join is signed over this connection's hello nonce, so a captured join cannot be replayed elsewhere.
    const v = verifyJoin(f, undefined, st.nonce);
    if (!v.ok) return this.error(conn, "malformed", v.reason, "join");
    const body = v.value;
    const inv = this.store.getInvite(body.invite);
    if (inv === undefined) return this.error(conn, "invite_unknown", "no such invite", "join");
    if (inv.exp <= now) return this.error(conn, "invite_expired", "the invite has expired", "join");
    if (this.roster().revoked.includes(body.device.id)) return this.error(conn, "unauthorized", "this device was revoked", "join");
    // An invite belongs to the first device that joined with it; only that device may ask again.
    if (inv.joiner !== null && inv.joiner !== body.device.id) return this.error(conn, "invite_used", "the invite was already used", "join");
    const pending = this.store.getJoin(inv.id);
    if (pending !== undefined && pending.device !== body.device.id) {
      return this.error(conn, "invite_used", "another device is already joining with this invite", "join");
    }
    // Waiting connections are capped per invite and per mesh. A fresh join signed by the same
    // device replaces its older waiting connections rather than piling up beside them.
    const waiting = [...this.host.connections()].filter((c) => {
      const s = this.host.getState(c)!;
      return c.id !== conn.id && s.phase === "pre" && s.join !== null;
    });
    const same = waiting.filter((c) => this.host.getState(c)!.join === inv.id);
    if (waiting.length - same.length >= this.limits.pendingJoinsPerMesh) {
      return this.error(conn, "limited", "too many joins are waiting in this mesh", "join");
    }
    for (const c of same.slice(0, Math.max(0, same.length - this.limits.pendingJoinsPerInvite + 1))) {
      this.shut(c, this.host.getState(c)!, CLOSE.replaced, "replaced by a newer join");
    }
    if (inv.joiner !== null || this.roster().devices.some((d) => d.id === body.device.id)) {
      // Admitted already, on this invite or another: no admin can add it again. It gets the answer (once
      // more, when it missed `joined`), then authenticates. Its invite is used, and waits for nobody.
      this.store.putInvite({ ...inv, joiner: body.device.id });
      this.store.deleteJoin(inv.id);
      this.host.setState(conn, { ...st, join: inv.id, deadline: now + this.limits.authDeadlineMs });
      return this.emit(conn, { t: "joined", ...this.page(inv.pinSeq) });
    }
    this.store.putJoin({ invite: inv.id, device: body.device.id, body: JSON.stringify(body), exp: inv.exp });
    // A joiner waits for a person's decision, so its deadline is the invite's expiry.
    this.host.setState(conn, { ...st, join: inv.id, deadline: inv.exp });
    const request = JSON.stringify({ t: "join.request", join: body });
    for (const c of this.adminConns()) c.send(request);
  }

  private auth(conn: Conn, st: ConnState, f: AuthFrame): void {
    const now = this.host.now();
    const refuse = (code: string, message: string) => {
      this.error(conn, code, message, "auth");
      this.shut(conn, st, code === "limited" ? CLOSE.limited : CLOSE.unauthorized, code);
    };
    if (f.mesh !== this.config.meshId || !this.exists()) return refuse("unauthorized", "unknown mesh");
    const roster = this.roster();
    // By id only: the roster lists current devices, so a revoked device is not found.
    const device = roster.devices.find((d) => d.id === f.device);
    if (device === undefined) return refuse("unauthorized", "the device is not in the roster");
    // A recovery record only signs a roster from its offline code; it never connects (SPEC 4a).
    if (isRecoveryName(device.name)) return refuse("unauthorized", "recovery records do not connect");
    const v = verifyAuth(f, b64u.decode(device.sign), { relay: this.config.relayUrls, nonce: st.nonce, now, skewMs: this.limits.authSkewMs });
    if (!v.ok) return refuse("unauthorized", v.reason);
    if (f.pin.seq > roster.seq) return refuse("unauthorized", "the pinned roster is newer than any this relay holds");
    const pinned = this.store.getRoster(f.pin.seq)!;
    if (pinned.hash !== f.pin.hash) {
      const fork = { at: now, seq: f.pin.seq, kind: "pin" as const, signer: f.device, a: pinned.hash, b: f.pin.hash };
      this.recordFork(fork, fork, now);
    }

    const claim = this.claim(f, now);
    if (typeof claim === "string") return refuse(claim === "limited" ? "limited" : "unauthorized", claim);
    const row = claim;
    row.kind = f.session.kind;
    row.resume = hash(f.session.resume);
    row.conn = conn.id;
    this.missing.delete(row.sid);
    row.status = "idle";
    row.since = now;
    // A resume cursor acknowledges what the client already holds, never more than was delivered.
    const through = Math.min(f.resume?.cursor ?? 0, row.delivered);
    if (through > row.acked) {
      this.store.dequeueThrough(row.sid, through);
      row.acked = through;
    }
    const queued = this.store.queue(row.sid, row.acked);
    for (const item of queued) row.delivered = Math.max(row.delivered, item.cur);
    this.store.putSession(row);
    this.host.setState(conn, { ...st, phase: "authed", deadline: 0, join: null, sid: row.sid, device: row.device, name: row.name });

    this.emit(conn, {
      t: "ready",
      sid: row.sid,
      name: row.name,
      cursor: row.acked,
      roster,
      more: roster.seq > f.pin.seq + 1,
      peers: this.peerRows(row.sid),
      features: [...RELAY_FEATURES],
    });
    this.sendCards(conn);
    // CI notices go out in cursor order with the messages; a client that does not know them ignores them.
    for (const item of queued) conn.send(item.kind === "ci" ? ciDeliverText(item.cur, item.msg) : deliverText(item.cur, item.msg));
    if (device.role === "admin") {
      // Not for a device the roster lists or revoked: what it asked for is decided.
      const known = new Set([...roster.devices.map((d) => d.id), ...roster.revoked]);
      for (const j of this.openJoins(now)) if (!known.has(j.device)) conn.send(`{"t":"join.request","join":${j.body}}`);
    }
    this.pushPeer(row);
    this.sendHeld(conn, row.sid, now);
    this.sendExpired(conn, row.device, row.name);
  }

  /**
   * Finds or creates the session an `auth` claims (SPEC section 8, names). Returns the row to
   * bring online, or the reason for refusing.
   */
  private claim(f: AuthFrame, now: number): SessionRow | string {
    const { sid, name } = f.session;
    const own = this.store.getSession(sid);
    if (own !== undefined) {
      if (own.device !== f.device || own.ended !== null) return "the session id is not available";
      // A sid is visible to every recipient and in peer rows, so it never proves a claim alone:
      // reclaiming a session, online or offline, needs its resume secret.
      if (own.resume !== hash(f.session.resume)) return "the session id is not available without its resume secret";
      if (own.conn !== null) {
        // The same process reconnecting before its old socket was noticed as gone.
        // A host may have dropped that socket from its list and not told of the close yet: then nothing is
        // left to shut, and what still comes from it finds the session in other hands (holds).
        const old = this.connFor(own);
        if (old !== undefined) this.shut(old, this.host.getState(old)!, CLOSE.replaced, "replaced by a new connection");
      }
      // Mail queued for its present name keeps that name for now: under another the client drops it.
      const held = Math.max(own.acked, Math.min(f.resume?.cursor ?? 0, own.delivered));
      const next = this.freeName(f.device, name, sid);
      return { ...own, name: next !== own.name && this.mailToName(own, held) ? own.name : next };
    }
    // A sid the relay forgot stays its device's while message rows can still name it: on another
    // device it would take over the old session's receipts.
    const bound = this.store.retiredDevice(sid);
    if (bound !== undefined && bound !== f.device) return "the session id is not available";
    const live = this.store.sessionsOf(f.device).filter((s) => s.ended === null);
    const holder = live.find((s) => s.name === name);
    if (holder !== undefined && holder.conn === null && holder.resume === hash(f.session.resume)) {
      // An agent restarting with its resume secret keeps its name, queue, rooms and leases.
      this.store.rekeySession(holder.sid, sid);
      return { ...holder, sid };
    }
    // A new session from here on. A resume cursor above 2^52, far past any a real client reaches,
    // is refused rather than capped (a capped seed would put new cursors below the client's, which
    // its old cursor could then acknowledge), and before the cap can forget anyone for it.
    if ((f.resume?.cursor ?? 0) > 2 ** 52) return "the resume cursor is out of range";
    // The name is chosen before anyone is forgotten, so a session forgotten to make room never
    // hands its own name to the newcomer: sends to its address get `unknown`, not a new process.
    const assigned = this.freeName(f.device, name, sid);
    const meshLive = this.store.sessions().filter((s) => s.ended === null).length;
    if (live.length >= this.limits.sessionsPerDevice || meshLive >= this.limits.sessionsPerMesh) {
      // A device at its cap makes room by forgetting one of its dead sessions, which counts on
      // both caps; without one the device would stay locked out until the sweep's day (#225).
      // An offline holder of the name asked for is never the one forgotten: the new session is
      // not its process (the resume secret did not match), so it gets `name-N`, and sends to the
      // holder's address never reach it.
      const others = holder === undefined ? live : live.filter((s) => s !== holder);
      const dead = live.length === this.limits.sessionsPerDevice && meshLive <= this.limits.sessionsPerMesh ? this.evictable(others, now) : undefined;
      if (dead === undefined) return "limited";
      this.evict(dead, now);
    }
    // A new session's cursors start after the one the client already holds, so a process that
    // comes back to a forgotten sid with an old resume cursor can never acknowledge, and so drop,
    // a message it has not received (cursors stay monotonic per sid). A new client sends none.
    const held = f.resume?.cursor ?? 0;
    return {
      sid,
      device: f.device,
      name: assigned,
      kind: f.session.kind,
      status: "idle",
      since: now,
      conn: null,
      ended: null,
      resume: "",
      acked: held,
      delivered: held,
      nextCursor: held + 1,
      ci: false,
    };
  }

  /**
   * The session a full device gives up for a new one (SPEC section 8, the session cap). Eligible:
   * offline for at least the idle grace period, and holding nothing back (`holdsBack`). Among
   * those, sessions in no room go first, then the rest; in each tier the one offline longest,
   * and on a tie (a restart stamps every dropped session with the same `since`) the lowest sid,
   * so every store picks the same one. `live` holds the device's sessions not ended.
   */
  private evictable(live: SessionRow[], now: number): SessionRow | undefined {
    const settled = now - this.limits.idleOfflineGraceMs;
    const rank = (s: SessionRow): [number, number, string] => [this.store.roomsOf(s.sid).length > 0 ? 1 : 0, s.since, s.sid];
    let best: SessionRow | undefined;
    let bestRank: [number, number, string] | undefined;
    for (const s of live) {
      if (s.conn !== null || s.since > settled || this.holdsBack(s, now)) continue;
      const r = rank(s);
      if (bestRank === undefined || r[0] < bestRank[0] || (r[0] === bestRank[0] && (r[1] < bestRank[1] || (r[1] === bestRank[1] && r[2] < bestRank[2])))) {
        best = s;
        bestRank = r;
      }
    }
    return best;
  }

  /**
   * What keeps an offline session from being forgotten: a message or CI notice queued for it; a
   * lease it holds that has not reached its `until` (a lease survives a disconnect until then,
   * SPEC section 14; one already run out is freed as expired with the session); an idle notice
   * that fired while its subscriber was offline and is held for that subscriber's next `ready`,
   * whether this session is the subscriber or the session the notice is about; or a notice armed
   * on it whose subscriber is offline, which forgetting it would fire into a held notice and lose.
   */
  private holdsBack(s: SessionRow, now: number): boolean {
    if (this.store.queueCount(s.sid, "msg") + this.store.queueCount(s.sid, "ci") > 0) return true;
    if (this.store.leases().some((l) => l.holder === s.sid && l.until > now)) return true;
    const live = (r: IdleRow) => r.exp > now;
    if (this.store.idleBy(s.sid).filter(live).some((r) => r.fired !== null)) return true;
    return this.store
      .idleFor(s.sid)
      .filter(live)
      .some((r) => {
        // A subscriber that ended never comes back for its notice, so it holds nothing back.
        const sub = this.store.getSession(r.sub)!;
        return sub.ended === null && (r.fired !== null || this.connFor(sub) === undefined);
      });
  }

  /**
   * Forgets an evictable session: the notices armed on it fire (it has been offline for the grace
   * period, and only subscribers online now can be armed on it, see `holdsBack`), its leases go to
   * their waiters, then the row goes with its rooms, card, notices and resume hash, and every
   * connected session gets the new peer list. A process that later returns with its sid is a new
   * session (its name if free, else `name-N`), in no room.
   */
  private evict(s: SessionRow, now: number): void {
    this.fireIdle(s, "offline", now);
    this.releaseAll(s.sid, now);
    this.forget(s, now);
    this.host.log("evicted", { device: s.device, offlineMs: now - s.since });
    this.pushPeers();
  }

  /**
   * Deletes a session (`deleteSession`) and binds its sid to its device for as long as message
   * rows can still name it: the sweep drops the binding with the same cutoff, after
   * `pruneMessages`, so another device cannot take the sid and with it the old session's receipts
   * (SPEC section 8).
   */
  private forget(s: SessionRow, now: number): void {
    this.store.retireSid(s.sid, s.device, now);
    this.store.deleteSession(s.sid);
  }

  /**
   * Whether a message or CI notice queued after cursor `after` is addressed to the session by its
   * present name. Receivers check the address themselves (SPEC section 6), so one that got another
   * name first would refuse it, and acknowledge it. `*` and rooms reach it under any name.
   */
  private mailToName(s: SessionRow, after: number): boolean {
    const address = this.address(s);
    return this.store.queue(s.sid, after).some((item) => {
      const { to } = JSON.parse(item.msg) as { to: string | string[] };
      return item.kind === "ci" ? to === s.name : to.includes(address);
    });
  }

  /** `name`, or the first free `name-2`, `name-3`, ... on the device (ignoring session `self`). */
  private freeName(device: string, name: string, self: string): string {
    const taken = new Set(
      this.store
        .sessionsOf(device)
        .filter((s) => s.ended === null && s.sid !== self)
        .map((s) => s.name),
    );
    let candidate = name;
    for (let k = 2; taken.has(candidate); k++) {
      const suffix = `-${k}`;
      candidate = name.slice(0, 32 - suffix.length) + suffix;
    }
    return candidate;
  }

  // ---- after auth ----

  private authed(conn: Conn, st: ConnState, text: string): void {
    if (!fitsUtf8(text, this.limits.frameBytes)) return this.error(conn, "too_large", "frame is too large");
    const parsed = parseClientFrame(text);
    if (!parsed.ok) {
      const ref = parsed.reason === "unknown_type" ? peekType(text) : undefined;
      return this.error(conn, PARSE_CODES[parsed.reason] ?? "malformed", parsed.reason, ref);
    }
    const f: ClientFrame = parsed.value;
    if (f.t === "card.set" && !fitsUtf8(text, this.limits.cardFrameBytes)) return this.error(conn, "too_large", "card is too large", f.t);
    const s = this.speaksFor(conn, st);
    if (s === undefined) return;
    const now = this.host.now();
    if (!this.owns(conn, s) && !LATE_FRAMES.has(f.t)) {
      // Its `bye`, whatever it says, is only the end of that connection.
      if (f.t !== "bye") return;
      this.shut(conn, st, CLOSE.bye, "bye");
      return this.goOffline(s);
    }
    switch (f.t) {
      case "auth":
      case "create":
      case "join":
        return this.error(conn, "unauthorized", "this connection is already authenticated", f.t);
      case "send":
        return this.send(conn, s, f, now);
      case "ack":
        return this.ack(conn, s, f.cursor);
      case "receipt":
        return this.receipt(conn, s, f.id, f.status);
      case "presence":
        return this.presence(conn, st, s, f.status, now);
      case "peers":
        return this.emit(conn, { t: "peers", peers: this.peerRows(s.sid) });
      case "rename":
        return this.rename(conn, st, s, f.name);
      case "notify_idle":
        return this.notifyIdle(conn, s, f.of, now);
      case "invite.create":
        return this.inviteCreate(conn, s, f.invite, f.exp, f.pin, now);
      case "roster.publish":
        return this.publish(conn, s.device, f.roster, now);
      case "roster.get":
        return this.rosterGet(conn, f.from);
      case "roster.fork":
        return this.forkEvidence(conn, s, f.a, f.b, now);
      case "room.join":
        return this.roomJoin(conn, s, f.room, now);
      case "room.leave":
        return this.roomLeave(conn, s, f.room);
      case "room.history":
        return this.roomHistory(conn, f.room, f.before, f.limit);
      case "lease.acquire":
        return this.leaseAcquire(conn, s, f.key, f.ttl, f.wait === true ? (f.timeout ?? f.ttl) : undefined, now);
      case "lease.renew":
        return this.leaseRenew(conn, s, f.key, f.token, f.ttl, now);
      case "lease.release":
        return this.leaseRelease(conn, s, f.key, f.token, now);
      case "lease.list":
        return this.leaseList(conn, now);
      case "lease.watch":
        return this.leaseWatch(conn, s, f.key, now);
      case "blob.put":
        return this.blobPut(conn, s, f, now);
      case "blob.get":
        return this.blobGet(conn, f.blob, f.index);
      case "card.set":
        return this.cardSet(conn, s, f.msg, now);
      case "cards.get":
        return this.sendCards(conn, f.after);
      case "rdv.put":
        return this.rdvPut(conn, st, s, f, now);
      case "ci.rules":
        // Off, the relay answers as one that never heard of CI senders, and keeps no tags.
        if (this.config.ci !== true) return this.error(conn, "unknown_type", "unknown_type", f.t);
        return this.ciRules(conn, s, f.tags, f.gitlab);
      case "mesh.delete":
        return this.meshDelete(conn, s, f.mesh);
      case "ping":
        return this.emit(conn, { t: "pong" });
      case "bye":
        return this.bye(conn, st, s, f.ended, now);
    }
  }

  // ---- messages ----

  private send(conn: Conn, s: SessionRow, f: SendFrame, now: number): void {
    const L = this.limits;
    if (f.from.device !== s.device || f.from.sid !== s.sid || f.from.session !== s.name) {
      return this.error(conn, "unauthorized", "from does not match this connection", f.id);
    }
    if (f.mesh !== this.config.meshId) return this.error(conn, "malformed", "wrong mesh", f.id);
    const prior = this.store.getMessage(f.id);
    if (prior !== undefined && prior.sender !== s.sid) return this.error(conn, "malformed", "message id already used", f.id);

    // A room send fans out like a broadcast, so it shares the broadcast rate (SPEC section 13).
    const everyone = f.to.includes("*");
    const broadcast = everyone || f.to.some(isRoom);
    const sends = this.level(`send:${s.sid}`, L.sendBurst, L.sendsPerMinute / MINUTE, now);
    const casts = broadcast ? this.level(`bcast:${s.sid}`, L.broadcastsPerMinute, L.broadcastsPerMinute / MINUTE, now) : 1;
    if (sends < 1 || casts < 1) {
      return this.emit(conn, { t: "sent", id: f.id, results: f.to.map((to) => ({ to, status: "limited" })) });
    }
    this.spend(`send:${s.sid}`, sends, 1, now);
    if (broadcast) this.spend(`bcast:${s.sid}`, casts, 1, now);

    // Resolve addresses; each session receives a message once however often `to` reaches it.
    const results: SendResult[] = [];
    const targets: Target[] = [];
    const rooms = new Map<string, RoomRow>();
    const seen = new Set<string>([s.sid]);
    const reach = (r: SessionRow, to: string) => {
      if (seen.has(r.sid)) return;
      seen.add(r.sid);
      targets.push({ to, session: r });
    };
    for (const to of f.to) {
      if (to === "*") continue;
      if (isRoom(to)) {
        const room = this.store.getRoom(to);
        if (room === undefined) results.push({ to, status: "unknown" });
        else {
          rooms.set(to, room);
          for (const sid of this.store.members(to)) {
            const m = this.store.getSession(sid)!;
            reach(m, this.address(m));
          }
        }
        continue;
      }
      const r = this.resolve(to);
      if (typeof r === "string") results.push({ to, status: r });
      // An explicit address may name the sender itself; only `*` and rooms skip it.
      else if (r.sid === s.sid) targets.push({ to, session: r });
      else reach(r, to);
    }
    if (everyone) {
      const before = targets.length;
      for (const other of this.store.sessions()) if (other.ended === null) reach(other, this.address(other));
      if (targets.length === before) results.push({ to: "*", status: "unknown" });
    }

    let accepted: Target[] = [];
    for (const t of targets) {
      const r = t.session;
      if (!Object.hasOwn(f.boxes, r.device)) results.push({ to: t.to, status: "invalid" });
      else if (this.store.queueCount(r.sid) >= L.queuePerSession || this.store.queueCountFrom(r.sid, s.device) >= L.queuePerSenderDevice) {
        results.push({ to: t.to, status: "full" });
      } else accepted.push(t);
    }

    const msg = JSON.stringify(f);
    const bytes = utf8(msg).length;
    let stored = true;
    if (accepted.length > 0) {
      // The byte budget is counted after fan-out: a broadcast costs its size once per recipient.
      const fanKey = `fan:${s.device}`;
      const budget = this.level(fanKey, L.fanoutBytesPerMinute, L.fanoutBytesPerMinute / MINUTE, now);
      const cost = bytes * accepted.length;
      if (budget < cost) {
        for (const t of accepted) results.push({ to: t.to, status: "limited" });
        accepted = [];
        stored = false;
      } else this.spend(fanKey, budget, cost, now);
    }

    if (stored) {
      for (const room of rooms.values()) {
        this.store.addHistory({ room: room.room, cur: room.nextCursor, at: now, msg }, L.roomHistoryMessages);
        this.store.putRoom({ ...room, nextCursor: room.nextCursor + 1 });
      }
      // The mesh's history is capped in bytes too; the oldest entries go first, whatever the room.
      if (rooms.size > 0) this.store.trimHistory(L.roomHistoryBytesPerMesh);
    }
    if (accepted.length > 0) {
      // A resend keeps the recipients it had only while they exist: a forgotten one's sid would
      // otherwise stay named here past its binding, and its receipts accepted from whoever takes it.
      const rcpts = new Set<string>();
      if (prior !== undefined) {
        // One read of the sessions, not one per recipient: a broadcast's retry can name hundreds.
        const live = new Set(this.store.sessions().map((r) => r.sid));
        for (const sid of prior.rcpts) if (live.has(sid)) rcpts.add(sid);
      }
      for (const t of accepted) rcpts.add(t.session.sid);
      this.store.putMessage({ id: f.id, sender: s.sid, at: now, rcpts: [...rcpts] });
    }
    for (const t of accepted) {
      const r = this.store.getSession(t.session.sid)!;
      const cur = r.nextCursor++;
      this.store.enqueue({ sid: r.sid, cur, id: f.id, kind: "msg", fromDevice: s.device, queuedAt: now, bytes, msg });
      const c = this.connFor(r);
      if (c) {
        c.send(deliverText(cur, msg));
        r.delivered = cur;
      }
      this.store.putSession(r);
      results.push({ to: t.to, status: c ? "routed" : "queued" });
    }
    this.emit(conn, { t: "sent", id: f.id, results });
  }

  private ack(conn: Conn, s: SessionRow, cursor: number): void {
    if (cursor > s.delivered) return this.error(conn, "malformed", "ack beyond the highest delivered cursor", "ack");
    if (cursor <= s.acked) return;
    this.store.dequeueThrough(s.sid, cursor);
    this.store.putSession({ ...s, acked: cursor });
  }

  private receipt(conn: Conn, s: SessionRow, id: string, status: ReceiptFrame["status"]): void {
    if (status === "expired") return this.error(conn, "malformed", "only the relay sends expired receipts", "receipt");
    const m = this.store.getMessage(id);
    // Receipts are advisory, so one the relay cannot route is dropped without an answer. A `read`
    // is routed as any other: only from an addressee, and only while the message row is kept.
    if (m === undefined || !m.rcpts.includes(s.sid)) return;
    const sender = this.connFor(this.store.getSession(m.sender));
    if (sender) this.emit(sender, { t: "receipt", id, to: this.address(s), status });
  }

  // ---- sessions ----

  private presence(conn: Conn, st: ConnState, s: SessionRow, status: "busy" | "idle", now: number): void {
    // The first report on a connection changes the row too: it now says the session reports turns.
    const first = st.presence !== true;
    if (first) this.host.setState(conn, { ...st, presence: true });
    if (s.status !== status) {
      const row = { ...s, status, since: now };
      this.store.putSession(row);
      this.pushPeer(row);
    } else if (first) this.pushPeer(s);
    if (status === "idle") this.fireIdle(s, "idle", now);
  }

  private rename(conn: Conn, st: ConnState, s: SessionRow, name: string): void {
    // An offline holder keeps its name too: only its own resume secret may claim it, at auth.
    const holder = this.store.sessionsOf(s.device).find((o) => o.ended === null && o.name === name && o.sid !== s.sid);
    if (holder !== undefined) return this.error(conn, "name_taken", "a session on this device holds that name", "rename");
    const row = { ...s, name };
    this.store.putSession(row);
    this.host.setState(conn, { ...st, name });
    this.emit(conn, { t: "peer", peer: this.peerRow(row, this.reporting()) });
    this.pushPeers();
  }

  /**
   * Arms one idle notice, answered with `idle.armed { of, exp }`; a refusal's `error` carries `of`
   * too, so a client with several arms outstanding knows which one failed. Older clients ignore
   * both (SPEC section 8).
   */
  private notifyIdle(conn: Conn, s: SessionRow, of: string, now: number): void {
    const refuse = (code: string, message: string) => this.emit(conn, { t: "error", code, message, ref: "notify_idle", of });
    const target = this.resolve(of);
    if (typeof target === "string") return refuse("not_found", "no such session");
    const armed = this.store.idleFor(target.sid).some((r) => r.sub === s.sid);
    if (!armed && this.store.idleCount(s.sid) >= this.limits.notifyIdlePerSession) return refuse("limited", "too many idle notices armed");
    const exp = now + this.limits.idleNoticeLifetimeMs;
    this.store.putIdle({ sub: s.sid, target: target.sid, exp, fired: null });
    this.emit(conn, { t: "idle.armed", of, exp });
  }

  /**
   * Fires the notices armed on `target`: each goes to its subscriber now, or, when the subscriber
   * is offline, is kept (marked with `why`) until its next `ready` within the arm's lifetime. A
   * lapsed arm the sweep has not reached yet is dropped. A notice already fired and kept is left
   * for that `ready`.
   */
  private fireIdle(target: SessionRow, why: IdleWhy, now: number): void {
    for (const row of this.store.idleFor(target.sid)) {
      if (row.fired !== null) continue;
      const c = this.connFor(this.store.getSession(row.sub));
      if (row.exp <= now) this.store.deleteIdle(row.sub, row.target);
      else if (c === undefined) this.store.putIdle({ ...row, fired: why });
      else {
        this.store.deleteIdle(row.sub, row.target);
        this.emit(c, { t: "notice", kind: "idle", of: this.address(target), why });
      }
    }
  }

  /**
   * Fires the notices armed on sessions offline for the grace period with no new connection
   * (`sessions` is the sweep's list; the rows of any it deleted went with them). An ended session
   * has no armed rows: its notices fired at its `bye`, and a new arm on it is refused.
   */
  private fireOffline(sessions: SessionRow[], now: number): void {
    const byId = new Map(sessions.map((s) => [s.sid, s]));
    const due = new Set<SessionRow>();
    for (const row of this.store.idleArmed()) {
      const t = byId.get(row.target)!;
      if (t.conn === null && t.since <= now - this.limits.idleOfflineGraceMs) due.add(t);
    }
    for (const t of due) this.fireIdle(t, "offline", now);
  }

  /** After a session's `ready`: the notices that fired while it was offline and have not lapsed. */
  private sendHeld(conn: Conn, sid: string, now: number): void {
    for (const row of this.store.idleBy(sid)) {
      if (row.fired === null) continue;
      this.store.deleteIdle(row.sub, row.target);
      if (row.exp > now) this.emit(conn, { t: "notice", kind: "idle", of: this.address(this.store.getSession(row.target)!), why: row.fired });
    }
  }

  /**
   * Merges one expired queue item into the notices it owes (SPEC section 7): the sender's, naming
   * the recipient, and the recipient's, naming the sender. A CI notice owes only the recipient's
   * (`from` `ci`): its sender is not a session. The sender is the session that holds the sender's
   * sid now, under its current name: the one that sent it, renamed or not, or a later process of
   * that session that came back under its sid (only its own device may, SPEC section 8), whose
   * history the ids are in. Once the relay has forgotten the sid, it is the send frame's `from`,
   * which the relay checked against the session when it took the message.
   */
  private noteExpired(item: QueueItem, rcpt: SessionRow, to: string, sender: SessionRow | undefined, now: number, told: Map<string, { device: string; name: string }>): void {
    let from = "ci";
    if (item.kind === "msg") {
      const f = sender === undefined ? (JSON.parse(item.msg) as SendFrame).from : { device: sender.device, session: sender.name };
      from = this.addressAt(f.device, f.session);
      this.mergeExpiry(f.device, f.session, "sender", to, item, now, told);
    }
    this.mergeExpiry(rcpt.device, rcpt.name, "recipient", from, item, now, told);
  }

  private mergeExpiry(device: string, name: string, role: ExpiryRow["role"], peer: string, item: QueueItem, now: number, told: Map<string, { device: string; name: string }>): void {
    const kept = this.store.getExpiry(device, name, role, peer);
    const row = kept ?? { device, name, role, peer, ids: [], count: 0, bytes: 0, first: item.queuedAt, last: item.queuedAt, at: now };
    // A sender's row keeps the first ids to expire; `count` goes on past them. A retried message
    // queued twice for one recipient is named once.
    if (role === "sender" && row.ids.length < EXPIRED_IDS_MAX && !row.ids.includes(item.id)) row.ids.push(item.id);
    this.store.putExpiry({
      ...row,
      count: row.count + 1,
      bytes: row.bytes + item.bytes,
      first: Math.min(row.first, item.queuedAt),
      last: Math.max(row.last, item.queuedAt),
      at: now,
    });
    // A row waits for its session however long that takes, so a cap per device bounds them.
    this.store.trimExpiries(device, this.limits.expiryNoticesPerDevice);
    told.set(JSON.stringify([device, name]), { device, name });
  }

  /**
   * Sends a session the expiry notices kept for its device and name, and deletes them: from the
   * sweep that made them when it is connected, else after its next `ready`.
   */
  private sendExpired(conn: Conn, device: string, name: string): void {
    // Rows from a relay before the cap are held to it here.
    this.store.trimExpiries(device, this.limits.expiryNoticesPerDevice);
    for (const row of this.store.expiriesFor(device, name)) {
      this.store.deleteExpiry(row.device, row.name, row.role, row.peer);
      const span = { count: row.count, first: row.first, last: row.last };
      if (row.role === "sender") this.emit(conn, { t: "notice", kind: "expired", role: "sender", to: row.peer, ids: row.ids, bytes: row.bytes, ...span });
      else this.emit(conn, { t: "notice", kind: "expired", role: "recipient", from: row.peer, ...span });
    }
  }

  /** The session that holds `name` on `device` now, if any (a tombstone holds no name). */
  private liveSession(device: string, name: string): SessionRow | undefined {
    return this.store.sessionsOf(device).find((s) => s.ended === null && s.name === name);
  }

  private bye(conn: Conn, st: ConnState, s: SessionRow, ended: boolean, now: number): void {
    this.shut(conn, st, CLOSE.bye, "bye");
    if (!ended) return this.goOffline(s);
    // An ended session stays as a tombstone so later sends get `ended`; its name is free, it
    // leaves its rooms and its leases end.
    this.store.dequeueThrough(s.sid, Number.MAX_SAFE_INTEGER);
    this.store.deleteCard(s.sid);
    for (const room of this.store.roomsOf(s.sid)) this.store.removeMember(room, s.sid);
    this.releaseAll(s.sid, now);
    this.store.putSession({ ...s, conn: null, ended: now, since: now });
    this.fireIdle(s, "ended", now);
    this.trimEnded(this.store.sessionsOf(s.device).filter((o) => o.ended !== null), now);
    this.pushPeers();
  }

  /**
   * Keeps the newest of one device's ended sessions (`rows`), since every sweep reads each of them:
   * the others are forgotten early, at most ENDED_TRIM_BATCH at once, and sends to them get `unknown`.
   */
  private trimEnded(rows: SessionRow[], now: number): void {
    const over = Math.min(rows.length - this.limits.endedPerDevice, ENDED_TRIM_BATCH);
    if (over <= 0) return;
    rows.sort((a, b) => a.ended! - b.ended!);
    for (const s of rows.slice(0, over)) this.forget(s, now);
  }

  /** Marks a session offline and tells the others. One marked so already (reconcile) has only to be told. */
  private goOffline(s: SessionRow): void {
    const row = s.conn === null ? s : { ...s, conn: null, since: this.host.now() };
    if (row !== s) this.store.putSession(row);
    this.pushPeer(row);
  }

  // ---- invites and rosters ----

  private inviteCreate(conn: Conn, s: SessionRow, id: string, exp: number, pin: { seq: number; hash: string } | undefined, now: number): void {
    const L = this.limits;
    if (!this.isAdmin(s.device)) return this.error(conn, "unauthorized", "only admin devices create invites", "invite.create");
    if (exp <= now || exp > now + L.inviteMaxTtlMs) return this.error(conn, "malformed", "exp must be in the next 7 days", "invite.create");
    if (this.store.getInvite(id) !== undefined) return this.error(conn, "invite_used", "that invite id is already registered", "invite.create");
    if (this.store.liveInviteCount(s.device, now) >= L.liveInvitesPerDevice) {
      return this.error(conn, "limited", "too many live invites for this device", "invite.create");
    }
    // The pin in the code is where the joiner's chain must start, so `joined` starts there too.
    // Without one (an older client) the newest roster is the best guess.
    const pinned = pin === undefined ? undefined : this.store.getRoster(pin.seq);
    if (pin !== undefined && pinned?.hash !== pin.hash) {
      return this.error(conn, "roster_invalid", "the pin names no roster this relay holds", "invite.create");
    }
    this.store.putInvite({ id, device: s.device, exp, pinSeq: pin?.seq ?? this.store.rosterHead(), joiner: null });
    this.emit(conn, { t: "invite.created", invite: id });
  }

  private rosterGet(conn: Conn, from: number): void {
    if (from > this.store.rosterHead()) return this.error(conn, "malformed", "no roster at that seq", "roster.get");
    this.emit(conn, { t: "roster", ...this.page(from) });
  }

  private publish(conn: Conn, device: string, roster: Roster, now: number): void {
    if (!this.isAdmin(device)) return this.error(conn, "unauthorized", "only admin devices publish rosters", "roster.publish");
    const prevRow = this.store.getRoster(roster.seq - 1);
    if (prevRow === undefined) return this.error(conn, "roster_invalid", "no roster precedes it", "roster.publish");
    const prev = JSON.parse(prevRow.json) as Roster;
    const v = verifyNextRoster(prev, roster);
    if (!v.ok) return this.error(conn, "roster_invalid", v.reason, "roster.publish");
    const next = v.value;
    const h = hash(next);
    // The insert is the compare-and-swap: the first valid roster for a seq wins (SPEC section 4).
    if (!this.store.insertRoster({ seq: next.seq, hash: h, json: JSON.stringify(next) })) {
      const held = this.store.getRoster(next.seq)!;
      if (held.hash === h) return this.emit(conn, { t: "roster", ...this.page(next.seq) });
      // A second valid roster for a held seq is a fork, and the relay is the first to see it.
      this.recordFork(
        { at: now, seq: next.seq, kind: "evidence", signer: next.by, a: held.json, b: JSON.stringify(next) },
        { seq: next.seq, signer: next.by, source: "roster.publish" },
        now,
      );
      return this.error(conn, "roster_conflict", "a different roster holds that seq", "roster.publish");
    }
    this.cached = next;
    this.afterRoster(prev, next, now);
  }

  /**
   * The joins an admin can still answer, oldest first. One that expired and waits for the sweep
   * counts as swept, and one whose invite is gone or used (a relay that stopped between two
   * deletes) counts for nothing.
   */
  private openJoins(now: number): JoinRow[] {
    return this.store.joins().filter((j) => j.exp > now && this.store.getInvite(j.invite)?.joiner === null);
  }

  private afterRoster(prev: Roster, next: Roster, now: number): void {
    const push = JSON.stringify({ t: "roster", chain: [next], more: false });
    for (const c of this.authedConns()) c.send(push);

    const known = new Set(prev.devices.map((d) => d.id));
    for (const d of next.devices) {
      if (known.has(d.id)) continue;
      // A refused join stays stored until its invite expires, so a device that asked again has more
      // than one: it is admitted on all of them, and each connection still waiting gets the answer.
      const asked = this.openJoins(now).filter((j) => j.device === d.id);
      for (const j of asked) {
        this.store.putInvite({ ...this.store.getInvite(j.invite)!, joiner: d.id });
        this.store.deleteJoin(j.invite);
      }
      const invites = new Set(asked.map((j) => j.invite));
      for (const c of this.host.connections()) {
        const st = this.host.getState(c)!;
        if (st.phase !== "pre" || st.join === null || !invites.has(st.join)) continue;
        c.send(JSON.stringify({ t: "joined", ...this.page(this.store.getInvite(st.join)!.pinSeq) }));
        // The joiner now authenticates with the chain it was sent, under the normal deadline.
        this.host.setState(c, { ...st, deadline: now + this.limits.authDeadlineMs });
      }
    }

    const revoked = next.revoked.slice(prev.revoked.length);
    for (const id of revoked) this.purge(id, now);
    if (revoked.length > 0) this.pushPeers();
  }

  /**
   * A revoked device loses its sessions (with their queues, rooms, leases and waits), the
   * messages and blob chunks it stored, and its invites.
   */
  private purge(device: string, now: number): void {
    const sessions = this.store.sessionsOf(device);
    for (const s of sessions) {
      const c = this.connFor(s);
      if (c) this.shut(c, this.host.getState(c)!, CLOSE.revoked, "device revoked");
      this.releaseAll(s.sid, now);
      this.forget(s, now);
    }
    this.store.dropQueueFrom(device);
    this.store.dropExpiriesOf(device);
    this.store.dropChunksFrom(device);
    this.blobUsed = undefined;
    this.store.deleteCiRules(device);
    for (const inv of this.store.invitesBy(device)) {
      // The join first: a relay that stops between the two leaves no join without its invite.
      this.store.deleteJoin(inv.id);
      this.store.deleteInvite(inv.id);
    }
    this.host.log("revoked", { device, sessions: sessions.length });
  }

  private forkEvidence(conn: Conn, s: SessionRow, a: Roster, b: Roster, now: number): void {
    const L = this.limits;
    const sessionKey = `fork:session:${s.sid}`;
    const deviceKey = `fork:device:${s.device}`;
    const sessionRate = this.level(sessionKey, L.forkReportsPerSessionPerHour, L.forkReportsPerSessionPerHour / HOUR, now);
    const deviceRate = this.level(deviceKey, L.forkReportsPerDevicePerHour, L.forkReportsPerDevicePerHour / HOUR, now);
    if (sessionRate < 1 || deviceRate < 1) return this.error(conn, "limited", "too many fork reports", "roster.fork");
    this.spend(sessionKey, sessionRate, 1, now);
    this.spend(deviceKey, deviceRate, 1, now);

    // Two rosters prove a fork only if both are valid where they claim to sit in the chain: each must
    // follow a roster the relay holds. A genesis follows none, so its own signature says nothing about
    // this mesh. A device that pinned another genesis is noted when it authenticates (`auth`).
    const valid = (r: Roster): boolean => {
      if (r.seq === 1) return false;
      const prev = this.store.getRoster(r.seq - 1);
      return prev !== undefined && verifyNextRoster(JSON.parse(prev.json) as Roster, r).ok;
    };
    if (a.mesh !== this.config.meshId || !detectFork(a, b) || !valid(a) || !valid(b)) {
      return this.error(conn, "malformed", "not evidence of a fork in this mesh", "roster.fork");
    }
    this.recordFork(
      { at: now, seq: a.seq, kind: "evidence", signer: s.device, a: JSON.stringify(a), b: JSON.stringify(b) },
      { seq: a.seq, signer: s.device, source: "roster.fork" },
      now,
    );
  }

  /**
   * Keeps a fork and logs it, once each and only while the mesh is under its cap (`MeshStore.addFork`).
   * One that cannot be kept yet, while an older relay's rows are trimmed, is logged as not stored, as
   * often as its device may report forks.
   */
  private recordFork(row: ForkRow, fields: Record<string, unknown>, now: number): void {
    const kept = this.store.addFork(row, this.limits.forksPerMesh);
    if (kept === true) this.host.log("fork", fields);
    if (kept !== undefined) return;
    const cap = this.limits.forkReportsPerDevicePerHour;
    const key = `fork:unstored:${row.signer}`;
    const left = this.level(key, cap, cap / HOUR, now);
    if (left < 1) return;
    this.spend(key, left, 1, now);
    this.host.log("fork", { ...fields, stored: false });
  }

  // ---- rooms ----

  private roomJoin(conn: Conn, s: SessionRow, room: string, now: number): void {
    const L = this.limits;
    const mine = this.store.roomsOf(s.sid);
    if (!mine.includes(room)) {
      const exists = this.store.getRoom(room) !== undefined;
      if (mine.length >= L.roomsPerSession || (!exists && this.store.roomCount() >= L.roomsPerMesh)) {
        return this.error(conn, "room_limit", "too many rooms", "room.join");
      }
      if (!exists) this.store.putRoom({ room, created: now, nextCursor: 1 });
      this.store.addMember(room, s.sid);
      this.pushPeer(s);
    }
    const members = this.store.members(room).map((sid) => this.address(this.store.getSession(sid)!));
    this.emit(conn, { t: "room.joined", room, members });
  }

  private roomLeave(conn: Conn, s: SessionRow, room: string): void {
    if (this.store.roomsOf(s.sid).includes(room)) {
      this.store.removeMember(room, s.sid);
      this.pushPeer(s);
    }
    // There is no room.left frame; the session's own peer row confirms its rooms.
    this.emit(conn, { t: "peer", peer: this.peerRow(s, this.reporting()) });
  }

  private roomHistory(conn: Conn, room: string, before: number | undefined, limit: number | undefined): void {
    const max = Math.min(limit ?? this.limits.roomHistoryPageMax, this.limits.roomHistoryPageMax);
    // Rows past the retention that a sweep has not reached yet are never served.
    const since = this.host.now() - this.limits.roomHistoryLifetimeMs;
    const rows = this.store.history(room, before ?? Number.MAX_SAFE_INTEGER, max, since);
    // A page also has to fit in one relay frame, so it stops early when the messages are large.
    const parts: string[] = [];
    let bytes = 0;
    let oldest = Number.MAX_SAFE_INTEGER;
    for (const h of rows) {
      if (parts.length > 0 && bytes + h.msg.length > this.limits.frameBytes) break;
      bytes += h.msg.length;
      parts.unshift(`{"cursor":${h.cur},"msg":${h.msg}}`);
      oldest = h.cur;
    }
    // An empty page has nothing older than `before` (the store returned no row before it).
    const more = parts.length > 0 && this.store.history(room, oldest, 1, since).length > 0;
    conn.send(`{"t":"room.history","room":${JSON.stringify(room)},"msgs":[${parts.join(",")}],"more":${more}}`);
  }

  // ---- leases ----

  private ttlOk(ttl: number): boolean {
    return ttl >= this.limits.leaseTtlMinMs && ttl <= this.limits.leaseTtlMaxMs;
  }

  /** `wait`: how long a held lease is waited for (the frame's `timeout`, else its `ttl`); undefined for no wait. */
  private leaseAcquire(conn: Conn, s: SessionRow, key: string, ttl: number, wait: number | undefined, now: number): void {
    const L = this.limits;
    if (!this.ttlOk(ttl) || (wait !== undefined && !this.ttlOk(wait))) return this.lease(conn, { key, status: "refused" });
    this.expireDue(key, now);
    const held = this.store.getLease(key);
    const busy = this.store.leasesHeldBy(s.sid) + this.store.waitsBy(s.sid) >= L.leasesPerSession;
    const deviceFull = this.deviceLeases(s.device) >= L.leasesPerDevice;
    if (held !== undefined) {
      // The holder asking again (an agent that took over its own session, say) is told it holds the
      // lease, with its token, rather than `held` under its own name; the lease is not extended.
      if (held.holder === s.sid) return this.lease(conn, { key, status: "granted", holder: this.address(s), until: held.until, token: held.token });
      if (wait === undefined) {
        const holder = this.address(this.store.getSession(held.holder)!);
        return this.lease(conn, { key, status: "held", holder, until: held.until });
      }
      if (busy) return this.lease(conn, { key, status: "refused" });
      // Answered later: `granted` when it frees, or `expired` if this wait passes first.
      return this.store.addWaiter({ key, sid: s.sid, ttl, exp: now + wait });
    }
    if (busy || deviceFull || this.store.leases().length >= L.leasesPerMesh) return this.lease(conn, { key, status: "refused" });
    this.grant(s, key, ttl, now);
  }

  private grant(s: SessionRow, key: string, ttl: number, now: number): void {
    const token = this.store.nextToken();
    const until = now + ttl;
    this.store.putLease({ key, holder: s.sid, token, until, granted: now });
    this.leaseTo(s, key, "granted", { holder: this.address(s), until, token });
  }

  private leaseRenew(conn: Conn, s: SessionRow, key: string, token: number, ttl: number, now: number): void {
    this.expireDue(key, now);
    const l = this.store.getLease(key);
    // The holder's sid is the authorisation (the token is only for fencing), and a continuous hold
    // is capped: past it the holder releases and acquires again, behind anyone waiting.
    const tooLong = l !== undefined && now + ttl > l.granted + this.limits.leaseMaxHoldMs;
    if (l === undefined || l.holder !== s.sid || l.token !== token || !this.ttlOk(ttl) || tooLong) return this.lease(conn, { key, status: "refused" });
    this.store.putLease({ ...l, until: now + ttl });
    this.lease(conn, { key, status: "renewed", until: now + ttl, token });
  }

  private leaseRelease(conn: Conn, s: SessionRow, key: string, token: number, now: number): void {
    this.expireDue(key, now);
    const l = this.store.getLease(key);
    if (l === undefined || l.holder !== s.sid || l.token !== token) return this.lease(conn, { key, status: "refused" });
    this.lease(conn, { key, status: "released", token });
    this.free(l, "released", now);
  }

  private leaseList(conn: Conn, now: number): void {
    const leases = this.store
      .leases()
      .filter((l) => l.until > now)
      .map((l) => ({ key: l.key, holder: this.address(this.store.getSession(l.holder)!), until: l.until, token: l.token }));
    this.emit(conn, { t: "leases", leases });
  }

  private leaseWatch(conn: Conn, s: SessionRow, key: string, now: number): void {
    const armed = this.store.watchesFor(key).some((w) => w.sid === s.sid);
    if (!armed && this.store.watchesBy(s.sid) >= this.limits.leaseWatchesPerSession) return this.lease(conn, { key, status: "refused" });
    this.store.putWatch({ key, sid: s.sid, exp: now + this.limits.leaseWatchLifetimeMs });
  }

  /** Ends a lease whose `until` has passed, so it is free before anyone is answered about it. */
  private expireDue(key: string, now: number): void {
    const l = this.store.getLease(key);
    if (l !== undefined && l.until <= now) this.free(l, "expired", now);
  }

  /**
   * Ends a lease: tells the holder (on expiry) and the watchers, then hands it to the first waiter
   * still waiting when it ended. An expired lease ended at its `until`, which the sweep may see up
   * to a second late: a waiter whose wait reached `until` was still waiting then (SPEC section 14:
   * `expired` only if the waiter's own wait passes first). `tellHolder` is false when the holder
   * is ending or being forgotten: its socket may already be closed, and it needs no notice.
   */
  private free(l: LeaseRow, why: "released" | "expired", now: number, tellHolder = true): void {
    this.store.deleteLease(l.key);
    if (why === "expired" && tellHolder) this.leaseTo(this.store.getSession(l.holder), l.key, "expired", { token: l.token });
    for (const w of this.store.watchesFor(l.key)) {
      this.store.deleteWatch(w.key, w.sid);
      // A holder that is ending or forgotten is not told about its own lease, even through a watch
      // of its own: its socket is closing, and a send on it can throw (a Workers host).
      if (w.exp > now && (tellHolder || w.sid !== l.holder)) this.leaseTo(this.store.getSession(w.sid), l.key, why);
    }
    for (const w of this.store.waiters(l.key)) {
      this.store.deleteWaiter(w.key, w.sid);
      const waiter = this.store.getSession(w.sid);
      if (why === "expired" ? w.exp < l.until : w.exp <= now) {
        this.leaseTo(waiter, l.key, "expired");
        continue;
      }
      // A waiter that went offline loses its place: nobody would learn of the grant. So does one
      // on a device the roster no longer lists, whose sessions a revocation is purging now.
      if (this.connFor(waiter) === undefined || !this.roster().devices.some((d) => d.id === waiter!.device)) continue;
      if (this.deviceLeases(waiter!.device) >= this.limits.leasesPerDevice) {
        this.leaseTo(waiter, l.key, "refused");
        continue;
      }
      this.grant(waiter!, l.key, w.ttl, now);
      break;
    }
  }

  /** Leases held by all sessions of a device. */
  private deviceLeases(device: string): number {
    const sids = new Set(this.store.sessionsOf(device).map((s) => s.sid));
    return this.store.leases().filter((l) => sids.has(l.holder)).length;
  }

  /**
   * Ends every lease a session holds, handing each to its next waiter. A lease already past its
   * `until` ended then, not now, so it is freed as expired: a waiter still waiting at `until`
   * gets it, as it would have from the sweep. The holder is ending or gone, so it is not told.
   */
  private releaseAll(sid: string, now: number): void {
    // Earliest `until` first, whatever order the store lists them in: a lease that ended earlier
    // offers its waiter the device's free lease slot first.
    const held = this.store.leases().filter((l) => l.holder === sid).sort((a, b) => a.until - b.until);
    for (const l of held) this.free(l, l.until <= now ? "expired" : "released", now, false);
  }

  private leaseTo(s: SessionRow | undefined, key: string, status: LeaseStatus, extra: Record<string, unknown> = {}): void {
    const c = this.connFor(s);
    if (c) this.lease(c, { key, status, ...extra });
  }

  private lease(conn: Conn, fields: { key: string; status: LeaseStatus } & Record<string, unknown>): void {
    this.emit(conn, { t: "lease", ...fields });
  }

  // ---- blobs ----

  private blobPut(conn: Conn, s: SessionRow, f: BlobPutFrame, now: number): void {
    const L = this.limits;
    const existing = this.store.getChunk(f.blob, f.index);
    if (existing !== undefined && existing.device !== s.device) {
      return this.error(conn, "unauthorized", "another device stored this chunk", "blob.put");
    }
    // Canonical base64url without padding decodes to exactly floor(length * 3 / 4) bytes.
    const bytes = Math.floor((f.data.length * 3) / 4);
    const replaced = existing === undefined ? 0 : existing.bytes;
    const dayKey = `blob:${s.device}`;
    const day = this.level(dayKey, L.blobBytesPerDevicePerDay, L.blobBytesPerDevicePerDay / DAY, now);
    // The mesh's stored bytes are summed once per relay instance, then kept as chunks come and go.
    const used = (this.blobUsed ??= this.store.blobBytes());
    // The whole mesh's daily allowance, shared by its devices (a hosted relay sets it low).
    const meshDay = this.level("blob:mesh", L.blobBytesPerMeshPerDay, L.blobBytesPerMeshPerDay / DAY, now);
    // The first chunk of a blob that says its size is refused when the whole blob would not fit,
    // before any of it is sent. Nothing is set aside, so a later chunk can still be refused.
    // What is stored of it besides this chunk (an upload put again) is in `used` and counted already.
    const need = f.size === undefined ? bytes : Math.max(bytes, f.size - (this.store.blobBytes(f.blob) - replaced));
    const full = used - replaced + need > L.blobBytesPerMesh || day < need;
    if (full || meshDay < need) {
      this.undoBlob(f.blob, s.device, day, meshDay, now);
      return this.error(conn, "blob_quota", full ? "blob storage limit reached" : "this mesh's daily file allowance is used up; it refills over the day", "blob.put");
    }
    this.spend("blob:mesh", meshDay, bytes, now);
    this.spend(dayKey, day, bytes, now);
    this.store.putChunk({ blob: f.blob, idx: f.index, last: f.last, n: f.n, data: f.data, bytes, device: s.device, at: now });
    this.blobUsed = used - replaced + bytes;
    this.emit(conn, { t: "blob.stored", blob: f.blob, index: f.index });
  }

  /**
   * Takes back what a refused upload stored so far: its chunks go, and the daily allowances get
   * their bytes back. A device gets back at most its own daily allowance a day, so repeating
   * uploads that end refused still has a limit; past that the chunks go and stay counted.
   */
  private undoBlob(blob: string, device: string, day: number, meshDay: number, now: number): void {
    const freed = this.store.dropPartialBlob(blob, device);
    if (freed === 0) return;
    const L = this.limits;
    this.blobUsed! -= freed;
    const key = `blob:back:${device}`;
    const left = this.level(key, L.blobBytesPerDevicePerDay, L.blobBytesPerDevicePerDay / DAY, now);
    const back = Math.min(freed, left);
    this.spend(key, left, back, now);
    this.spend(`blob:${device}`, day, -back, now);
    this.spend("blob:mesh", meshDay, -back, now);
  }

  private blobGet(conn: Conn, blob: string, index: number): void {
    const c = this.store.getChunk(blob, index);
    if (c === undefined) return this.error(conn, "blob_missing", "no such chunk", "blob.get");
    this.emit(conn, { t: "blob.chunk", blob, index, last: c.last, n: c.n, data: c.data });
  }

  // ---- short invite codes ----

  /**
   * Checks an `rdv.put` (SPEC section 5) and hands it to the relay-wide store: only an admin
   * device, an expiry within the next hour, and per-device and per-mesh hourly budgets, spent
   * before the store's own per-source budget and count cap.
   */
  private rdvPut(conn: Conn, st: ConnState, s: SessionRow, f: RdvPutFrame, now: number): void {
    const L = this.limits;
    if (this.host.rdvPut === undefined) return this.error(conn, "unsupported", "this relay keeps no short invite codes", "rdv.put");
    if (!this.isAdmin(s.device)) return this.error(conn, "unauthorized", "only admin devices store short invite codes", "rdv.put");
    // The admin's clock may run ahead by as much as `auth` allows; the box still ends within the
    // hour by this relay's clock.
    if (f.exp <= now || f.exp > now + L.rdvLifetimeMs + L.authSkewMs) return this.error(conn, "malformed", "exp must be in the next hour", "rdv.put");
    const exp = Math.min(f.exp, now + L.rdvLifetimeMs);
    const deviceKey = `rdv:${s.device}`;
    const device = this.level(deviceKey, L.rdvPutsPerDevicePerHour, L.rdvPutsPerDevicePerHour / HOUR, now);
    const mesh = this.level("rdv:mesh", L.rdvPutsPerMeshPerHour, L.rdvPutsPerMeshPerHour / HOUR, now);
    if (device < 1 || mesh < 1) return this.error(conn, "limited", "too many short invite codes for now; try again later", "rdv.put");
    this.spend(deviceKey, device, 1, now);
    this.spend("rdv:mesh", mesh, 1, now);
    this.host.rdvPut({ rdv: f.rdv, exp, n: f.n, c: f.c, source: st.source }, (outcome) => this.rdvAnswer(conn, f.rdv, outcome));
  }

  /**
   * `mesh.delete` (SPEC section 11): an admin device deletes the mesh. The relay answers the
   * requester, closes every connection on the mesh (sessions, joiners waiting, recovery) with
   * 4005, and has the host delete everything it holds for the mesh. From then on the mesh does not
   * exist: its devices' `auth` is refused as for an unknown mesh, and its id could be created
   * again only with a new genesis roster.
   */
  private meshDelete(conn: Conn, s: SessionRow, mesh: string): void {
    if (this.host.deleteMesh === undefined) return this.error(conn, "unsupported", "this relay does not delete meshes", "mesh.delete");
    if (mesh !== this.config.meshId) return this.error(conn, "malformed", "that is not this connection's mesh", "mesh.delete");
    if (!this.isAdmin(s.device)) return this.error(conn, "unauthorized", "only an admin device can delete the mesh", "mesh.delete");
    this.emit(conn, { t: "mesh.deleted", mesh });
    // Every connection is marked closed before any closes, so no close event the host delivers
    // later reaches a session row that is about to be deleted.
    const open = [...this.host.connections()].filter((c) => this.host.getState(c)!.phase !== "closed");
    for (const c of open) this.host.setState(c, { ...this.host.getState(c)!, phase: "closed" });
    for (const c of open) c.close(CLOSE.deleted, "mesh deleted");
    this.host.log("deleted", { by: s.device });
    this.cached = undefined;
    this.blobUsed = undefined;
    this.absent = true;
    this.host.deleteMesh();
  }

  /** Answers an `rdv.put` with the store's outcome, unless the connection has closed meanwhile. */
  private rdvAnswer(conn: Conn, rdv: string, outcome: RdvOutcome): void {
    if (this.host.getState(conn)?.phase !== "authed") return;
    if (outcome === "stored") return this.emit(conn, { t: "rdv.stored", rdv });
    const [code, message] = RDV_REFUSALS[outcome];
    this.error(conn, code, message, "rdv.put");
  }

  // ---- peer cards ----

  /**
   * Stores a session's newest card (SPEC section 17). A card is never a message: it is not
   * queued, delivered, receipted, or counted against message limits; it only annotates peer rows.
   */
  private cardSet(conn: Conn, s: SessionRow, msg: SendFrame, now: number): void {
    if (msg.from.device !== s.device || msg.from.sid !== s.sid || msg.from.session !== s.name) {
      return this.error(conn, "unauthorized", "from does not match this connection", "card.set");
    }
    if (msg.mesh !== this.config.meshId || msg.to.length !== 1 || msg.to[0] !== "*") {
      return this.error(conn, "malformed", "a card is sealed to the whole mesh", "card.set");
    }
    // Clients send a card at most once a minute; a burst of two leaves room for a reconnect.
    const key = `card:${s.sid}`;
    const level = this.level(key, 2, 1 / MINUTE, now);
    if (level < 1) return this.error(conn, "limited", "too many card updates", "card.set");
    const text = JSON.stringify(msg);
    // Cards are small labels; one device cannot fill the mesh's card pages with its sessions.
    const siblings = new Set(this.store.sessionsOf(s.device).map((o) => o.sid));
    siblings.delete(s.sid);
    let deviceBytes = text.length;
    for (const c of this.store.cards()) if (siblings.has(c.sid)) deviceBytes += c.msg.length;
    if (deviceBytes > this.limits.cardBytesPerDevice) return this.error(conn, "limited", "too many card bytes for this device", "card.set");
    this.spend(key, level, 1, now);
    this.store.putCard(s.sid, text);
    const push = `{"t":"card","msg":${text}}`;
    for (const c of this.authedConns()) if (this.host.getState(c)!.sid !== s.sid) c.send(push);
  }

  /**
   * One `cards` page: the stored cards of sessions after sid `after`, in sid order, within the
   * page byte limit (at least one card), with `more` when the client should ask with `cards.get`.
   */
  private sendCards(conn: Conn, after = ""): void {
    const cards = this.store
      .cards()
      .filter((c) => c.sid > after)
      .sort((a, b) => Number(a.sid > b.sid) - Number(a.sid < b.sid));
    const parts: string[] = [];
    let bytes = 0;
    for (const card of cards) {
      if (parts.length > 0 && bytes + card.msg.length > this.limits.cardsPageBytes) break;
      parts.push(card.msg);
      bytes += card.msg.length;
    }
    conn.send(`{"t":"cards","cards":[${parts.join(",")}],"more":${parts.length < cards.length}}`);
  }

  // ---- CI senders ----

  /**
   * `ci.rules` (SPEC section 18), on a relay that takes CI senders: replaces the device's rule tags
   * and GitLab setting, and marks this session as taking CI notices.
   */
  private ciRules(conn: Conn, s: SessionRow, tags: string[], gitlab: boolean): void {
    const unique = [...new Set(tags)];
    this.store.putCiRules(s.device, unique, gitlab);
    if (!s.ci) this.store.putSession({ ...s, ci: true });
    this.emit(conn, { t: "ci.rules", count: unique.length });
  }

  /**
   * A CI sender's request (SPEC section 18), after the host has parsed it and, for a GitHub
   * `ci.send`, verified its token (`github`, which the host passes only for a token that passed
   * every check by the relay's clock). Synchronous like every other event. Checks, in order: the
   * mesh exists, the per-source budget, the device and whether it takes notices by `via`; for a
   * prekey request the device's newest prekey from its sessions' cards; for a send `at`, the
   * verified token's candidate tags (one must be the device's) and unused `jti`, the session, then
   * the counting key's rate and the CI queue, before it routes or queues the notice (for GitLab the
   * rate comes first, and every outcome but `limited`, a used notice id included, reads `queued`).
   * Answers 404 on a relay without CI senders. Never stores a token.
   */
  ci(req: CiRequest, ctx: { source: string; github?: GithubSeen }): CiAnswer {
    const L = this.limits;
    const now = this.host.now();
    // The hosts answer 404 before they get here; a relay built without CI senders does too.
    if (this.config.ci !== true) return CI_NOT_FOUND;
    if (!this.exists()) return CI_UNAUTHORIZED;
    const srcKey = `cisrc:${ctx.source}`;
    const budget = this.level(srcKey, L.ciRequestsPerSourcePerMinute, L.ciRequestsPerSourcePerMinute / MINUTE, now);
    if (budget < 1) {
      return { status: 429, body: { t: "error", code: "limited", message: "too many CI requests from this address; try again later" }, retryAfter: 60 };
    }
    this.spend(srcKey, budget, 1, now);
    const device = this.roster().devices.find((d) => d.id === req.device);
    const rules = device === undefined || isRecoveryName(device.name) ? undefined : this.store.ciRules(device.id);
    const takes = req.via === "github" ? (rules?.tags.length ?? 0) > 0 : rules?.gitlab === true;
    if (!takes) return CI_UNAUTHORIZED;
    if (req.t === "ci.prekey") {
      const prekey = this.newestPrekey(req.device);
      return prekey === undefined ? CI_UNAUTHORIZED : { status: 200, body: { t: "ci.prekey", prekey } };
    }
    if (req.mesh !== this.config.meshId || !ciAtFresh(req.at, now)) {
      return { status: 400, body: { t: "error", code: "malformed", message: "the notice is for another mesh, or its at is more than 5 minutes from the relay's clock" } };
    }
    const seen = ctx.github;
    // The candidate tags hold the exact ref's and every prefix pattern's, so the device's tags never
    // tell the relay which patterns it holds (SPEC section 18).
    if (req.via === "github" && (seen === undefined || !seen.tags.some((t) => rules!.tags.includes(t)) || this.store.hasJti(seen.jti, now))) return CI_UNAUTHORIZED;
    // Anyone with a recipient code can send a GitLab notice (the relay verifies nothing about its
    // sender), so the answer to one never tells a session name or presence: a missing session, a
    // full queue, a used id and a live session all read `queued`, each after the device's GitLab
    // rate is spent. Only `limited`, which is per device, shows. A used id is stored only for a
    // notice a live session took, so refusing it would tell the session exists. A GitHub sender
    // was verified, so it is told what became of its notice.
    const opaque = req.via === "gitlab";
    const used = this.store.getMessage(req.id) !== undefined;
    if (used && !opaque) return { status: 400, body: { t: "error", code: "malformed", message: "notice id already used" } };
    const key = seen?.key ?? gitlabCountingKey(req.device);
    const sent = (status: string): CiAnswer => ({ status: 200, body: { t: "ci.sent", id: req.id, status } });
    const found = this.store.sessionsOf(req.device).find((s) => s.name === req.to && s.ended === null);
    const target = found?.ci === true ? found : undefined;
    if (target === undefined && !opaque) return sent("unknown");
    const rate = this.level(`ci:${key}`, L.ciSendBurst, L.ciSendsPerMinute / MINUTE, now);
    if (rate < 1) return sent("limited");
    // A used id drops the notice like a full queue, so it is never queued twice.
    const full = used || target === undefined || this.store.queueCount(target.sid, "ci") >= L.ciQueuePerSession || this.store.queueCountFrom(target.sid, key) >= L.ciQueuePerKey;
    if (full && opaque) {
      this.spend(`ci:${key}`, rate, 1, now);
      return sent("queued");
    }
    if (full) return sent("full");
    if (seen !== undefined) {
      if (this.store.pruneJtis(now) >= L.ciJtisPerMesh) {
        return { status: 429, body: { t: "error", code: "limited", message: "too many CI tokens in flight for this mesh; try again later" }, retryAfter: 60 };
      }
      this.store.putJti(seen.jti, seen.exp + L.ciSkewMs);
    }
    this.spend(`ci:${key}`, rate, 1, now);
    const msg = JSON.stringify(ciNoticeOf(req));
    const r = target!;
    const cur = r.nextCursor++;
    this.store.enqueue({ sid: r.sid, cur, id: req.id, kind: "ci", fromDevice: key, queuedAt: now, bytes: utf8(msg).length, msg });
    // A message row with no sender session: expiry and receipts then find nobody to tell, on this
    // relay and on an older one rolled back onto the same database.
    this.store.putMessage({ id: req.id, sender: "", at: now, rcpts: [r.sid] });
    const c = this.connFor(r);
    if (c) {
      c.send(ciDeliverText(cur, msg));
      r.delivered = cur;
    }
    this.store.putSession(r);
    return sent(c && !opaque ? "routed" : "queued");
  }

  /** The newest prekey (by `at`) in the stored cards of a device's sessions; the sender verifies it. */
  private newestPrekey(device: string): unknown {
    const sids = new Set(this.store.sessionsOf(device).map((s) => s.sid));
    let best: { at: number } | undefined;
    for (const card of this.store.cards()) {
      if (!sids.has(card.sid)) continue;
      // Stored cards passed the send frame schema, so `pk`, when present, is a prekey object.
      const pk = (JSON.parse(card.msg) as { pk?: { at: number } }).pk;
      if (pk !== undefined && (best === undefined || pk.at > best.at)) best = pk;
    }
    return best;
  }

  // ---- helpers ----

  /** Marks sessions offline whose connection is gone (the host restarted without them). */
  private reconcile(): void {
    const open = new Set<string>();
    for (const c of this.host.connections()) open.add(c.id);
    for (const s of this.store.sessions()) {
      if (s.conn === null || open.has(s.conn)) continue;
      this.missing.set(s.sid, s.conn);
      this.store.putSession({ ...s, conn: null, since: this.host.now() });
    }
  }

  /** The newest roster. Cached; the store is the truth, so a fresh instance reads it back. */
  private roster(): Roster {
    this.cached ??= JSON.parse(this.store.getRoster(this.store.rosterHead())!.json) as Roster;
    return this.cached;
  }

  private isAdmin(device: string): boolean {
    return this.roster().devices.some((d) => d.id === device && d.role === "admin");
  }

  /** One page of the chain from seq `from`: at most 64 rosters or 512 KiB, at least one. */
  private page(from: number): { chain: Roster[]; more: boolean } {
    const rows = this.store.rosterRange(from, this.limits.rosterPageMax);
    const chain: Roster[] = [];
    let bytes = 0;
    for (const row of rows) {
      // Roster JSON is ASCII (names, ids and base64url), so its length is its size in bytes.
      if (chain.length > 0 && bytes + row.json.length > this.limits.rosterPageBytes) break;
      bytes += row.json.length;
      chain.push(JSON.parse(row.json) as Roster);
    }
    return { chain, more: chain.at(-1)!.seq < this.store.rosterHead() };
  }

  /** A session's address, `name@device`, with the device name from the current roster. */
  private address(s: SessionRow): string {
    return this.addressAt(s.device, s.name);
  }

  /** The address of session `name` on the device with id `device`, which the roster lists. */
  private addressAt(device: string, name: string): string {
    return `${name}@${this.roster().devices.find((d) => d.id === device)!.name}`;
  }

  /** The live session at `name@device`, or the `sent` status for an address that has none. */
  private resolve(address: string): SessionRow | "unknown" | "ended" {
    const at = address.indexOf("@");
    const name = address.slice(0, at);
    const device = this.roster().devices.find((d) => d.name === address.slice(at + 1));
    if (device === undefined) return "unknown";
    const named = this.store.sessionsOf(device.id).filter((s) => s.name === name);
    return named.find((s) => s.ended === null) ?? (named.length > 0 ? "ended" : "unknown");
  }

  /** `reporting`: the connections whose session has sent `presence` on them (see `reporting()`). */
  private peerRow(s: SessionRow, reporting: ReadonlySet<string>): Peer {
    return {
      address: this.address(s),
      sid: s.sid,
      kind: s.kind,
      status: s.conn === null ? "offline" : s.status,
      since: s.since,
      rooms: this.store.roomsOf(s.sid),
      ...(s.conn !== null && reporting.has(s.conn) ? { presence: true as const } : {}),
    };
  }

  /** The ids of open connections whose session has sent `presence` on them. */
  private reporting(): Set<string> {
    const ids = new Set<string>();
    for (const c of this.host.connections()) if (this.host.getState(c)!.presence === true) ids.add(c.id);
    return ids;
  }

  /** Every live session except `self`. */
  private peerRows(self: string, reporting = this.reporting()): Peer[] {
    return this.store
      .sessions()
      .filter((s) => s.ended === null && s.sid !== self)
      .map((s) => this.peerRow(s, reporting));
  }

  /** Tells every other online session that one row changed. */
  private pushPeer(s: SessionRow): void {
    const text = JSON.stringify({ t: "peer", peer: this.peerRow(s, this.reporting()) });
    for (const c of this.authedConns()) if (this.host.getState(c)!.sid !== s.sid) c.send(text);
  }

  /** Sends every online session the whole list, for changes a single row cannot express. */
  private pushPeers(): void {
    const reporting = this.reporting();
    for (const c of this.authedConns()) this.emit(c, { t: "peers", peers: this.peerRows(this.host.getState(c)!.sid!, reporting) });
  }

  private *authedConns(): Generator<Conn> {
    for (const c of this.host.connections()) if (this.host.getState(c)!.phase === "authed") yield c;
  }

  private *adminConns(): Generator<Conn> {
    for (const c of this.authedConns()) if (this.isAdmin(this.host.getState(c)!.device!)) yield c;
  }

  /** The open connection holding a session, if any. */
  private connFor(s: SessionRow | undefined): Conn | undefined {
    if (s === undefined || s.conn === null) return undefined;
    for (const c of this.host.connections()) if (c.id === s.conn) return c;
    return undefined;
  }

  private allowSource(st: ConnState): boolean {
    const L = this.limits;
    const key = `src:${st.source}`;
    const now = this.host.now();
    if (this.host.allowSource) return this.host.allowSource(st.source, now);
    const level = this.level(key, L.createJoinPerSourcePerHour, L.createJoinPerSourcePerHour / HOUR, now);
    if (level < 1) return false;
    this.spend(key, level, 1, now);
    return true;
  }

  /** A token bucket's level now: full when never used, refilled at `perMs` up to `cap`. */
  private level(key: string, cap: number, perMs: number, now: number): number {
    const row = this.store.getBucket(key);
    return row === undefined ? cap : Math.min(cap, row.tokens + (now - row.at) * perMs);
  }

  private spend(key: string, level: number, cost: number, now: number): void {
    this.store.putBucket({ bkey: key, tokens: level - cost, at: now });
  }

  private shut(conn: Conn, st: ConnState, code: number, reason: string): void {
    this.host.setState(conn, { ...st, phase: "closed" });
    conn.close(code, reason);
  }

  private emit(conn: Conn, frame: Record<string, unknown>): void {
    conn.send(JSON.stringify(frame));
  }

  private error(conn: Conn, code: string, message: string, ref?: string): void {
    this.emit(conn, { t: "error", code, message, ref });
  }
}

/** The `deliver` envelope around a stored send frame, built without re-encoding the frame. */
function deliverText(cursor: number, msg: string): string {
  return `{"t":"deliver","cursor":${cursor},"msg":${msg}}`;
}

/** The `ci.deliver` envelope around a stored CI notice. */
function ciDeliverText(cursor: number, msg: string): string {
  return `{"t":"ci.deliver","cursor":${cursor},"msg":${msg}}`;
}

/** The `t` of a frame the protocol parsed far enough to call its type unknown (so a string). */
function peekType(text: string): string {
  const parsed = parseJson(text) as { ok: true; value: { t: string } };
  return parsed.value.t.slice(0, 128);
}
