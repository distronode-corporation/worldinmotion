// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { FORK_SWEEP_BATCH } from "./store.ts";
import type {
  BucketRow,
  ChunkRow,
  ExpiryRow,
  ForkRow,
  HistoryRow,
  IdleRow,
  InviteRow,
  JoinRow,
  LeaseRow,
  MeshStore,
  MessageRow,
  QueueItem,
  RoomRow,
  RosterRow,
  SessionRow,
  WaiterRow,
  WatchRow,
} from "./store.ts";

export type SqlValue = string | number | null;
type SqlRow = Record<string, SqlValue>;

/**
 * The smallest synchronous SQL surface both hosts offer: Node's `DatabaseSync` (through
 * `prepare(sql).run/all/get`) and a Durable Object's `ctx.storage.sql.exec(sql, ...params)`.
 * Each call runs exactly one statement, and its parameters are plain `?`s bound in order.
 */
export interface SqlDb {
  exec(sql: string, ...params: SqlValue[]): void;
  /**
   * Runs `fn` as one transaction: every statement in it takes effect, or none does (it rolls back
   * and rethrows when `fn` throws). Node runs BEGIN and COMMIT; a Durable Object, which refuses
   * those statements, uses `transactionSync`.
   */
  transaction(fn: () => void): void;
  all(sql: string, ...params: SqlValue[]): SqlRow[];
  one(sql: string, ...params: SqlValue[]): SqlRow | undefined;
}

/**
 * Rewrites a statement's numbered parameters (`?1`, `?2`) as plain `?`s, with the values listed
 * in the order the `?`s appear. Statements here use `?1` to repeat the mesh id, but Node 22's
 * node:sqlite binds a numbered parameter only by name, so it refuses them with "column index out
 * of range". A plain `?` takes the number after the largest one so far, as in SQLite. Returns the
 * statement and then its values, ready to spread into a `SqlDb` call.
 */
export function positional(sql: string, params: readonly SqlValue[]): [string, ...SqlValue[]] {
  const values: SqlValue[] = [];
  let largest = 0;
  const text = sql.replace(/\?(\d*)/g, (_match, digits: string) => {
    const index = digits === "" ? largest + 1 : Number(digits);
    largest = Math.max(largest, index);
    values.push(params[index - 1]!);
    return "?";
  });
  return [text, ...values];
}

/*
 * Schema. One database holds many meshes, so every table leads with the mesh id. Migrations are
 * append-only: entry i takes the schema from version i to i + 1 with its statements, and
 * `wim_meta.schema` records how many have run.
 *
 * Each entry also names `reader`: the oldest schema version whose relay still runs correctly on a
 * database at this version. An additive migration (a new table, or a column with a default the
 * older code never reads) keeps the reader where it was, so a relay rolled back to an older
 * release keeps serving a database a newer one migrated; `wim_meta.reader` records it.
 */
const MIGRATIONS: { reader: number; sql: string[] }[] = [
  {
    reader: 1,
    sql: [
    `CREATE TABLE rosters (mesh TEXT NOT NULL, seq INTEGER NOT NULL, hash TEXT NOT NULL, json TEXT NOT NULL,
      PRIMARY KEY (mesh, seq))`,
    `CREATE TABLE forks (mesh TEXT NOT NULL, at INTEGER NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL,
      signer TEXT NOT NULL, a TEXT NOT NULL, b TEXT NOT NULL)`,
    `CREATE TABLE invites (mesh TEXT NOT NULL, id TEXT NOT NULL, device TEXT NOT NULL, exp INTEGER NOT NULL,
      pinSeq INTEGER NOT NULL, joiner TEXT, PRIMARY KEY (mesh, id))`,
    `CREATE TABLE joins (mesh TEXT NOT NULL, invite TEXT NOT NULL, device TEXT NOT NULL, body TEXT NOT NULL,
      exp INTEGER NOT NULL, PRIMARY KEY (mesh, invite))`,
    `CREATE TABLE sessions (mesh TEXT NOT NULL, sid TEXT NOT NULL, device TEXT NOT NULL, name TEXT NOT NULL,
      kind TEXT NOT NULL, status TEXT NOT NULL, since INTEGER NOT NULL, conn TEXT, ended INTEGER,
      resume TEXT NOT NULL, acked INTEGER NOT NULL, delivered INTEGER NOT NULL, nextCursor INTEGER NOT NULL,
      PRIMARY KEY (mesh, sid))`,
    `CREATE INDEX sessions_device ON sessions (mesh, device)`,
    `CREATE TABLE queue (mesh TEXT NOT NULL, sid TEXT NOT NULL, cur INTEGER NOT NULL, id TEXT NOT NULL,
      fromDevice TEXT NOT NULL, queuedAt INTEGER NOT NULL, bytes INTEGER NOT NULL, msg TEXT NOT NULL,
      PRIMARY KEY (mesh, sid, cur))`,
    `CREATE INDEX queue_age ON queue (mesh, queuedAt)`,
    `CREATE TABLE messages (mesh TEXT NOT NULL, id TEXT NOT NULL, sender TEXT NOT NULL, at INTEGER NOT NULL,
      PRIMARY KEY (mesh, id))`,
    `CREATE TABLE message_rcpts (mesh TEXT NOT NULL, id TEXT NOT NULL, sid TEXT NOT NULL, PRIMARY KEY (mesh, id, sid))`,
    `CREATE TABLE idle (mesh TEXT NOT NULL, sub TEXT NOT NULL, target TEXT NOT NULL, exp INTEGER NOT NULL,
      PRIMARY KEY (mesh, sub, target))`,
    `CREATE TABLE buckets (mesh TEXT NOT NULL, bkey TEXT NOT NULL, tokens REAL NOT NULL, at INTEGER NOT NULL,
      PRIMARY KEY (mesh, bkey))`,
    `CREATE TABLE rooms (mesh TEXT NOT NULL, room TEXT NOT NULL, created INTEGER NOT NULL, nextCursor INTEGER NOT NULL,
      PRIMARY KEY (mesh, room))`,
    `CREATE TABLE room_members (mesh TEXT NOT NULL, room TEXT NOT NULL, sid TEXT NOT NULL, PRIMARY KEY (mesh, room, sid))`,
    `CREATE TABLE room_history (mesh TEXT NOT NULL, room TEXT NOT NULL, cur INTEGER NOT NULL, at INTEGER NOT NULL,
      msg TEXT NOT NULL, PRIMARY KEY (mesh, room, cur))`,
    `CREATE TABLE leases (mesh TEXT NOT NULL, lkey TEXT NOT NULL, holder TEXT NOT NULL, token INTEGER NOT NULL,
      until INTEGER NOT NULL, granted INTEGER NOT NULL, PRIMARY KEY (mesh, lkey))`,
    `CREATE TABLE lease_waiters (mesh TEXT NOT NULL, lkey TEXT NOT NULL, sid TEXT NOT NULL, ttl INTEGER NOT NULL,
      exp INTEGER NOT NULL, PRIMARY KEY (mesh, lkey, sid))`,
    `CREATE TABLE lease_watches (mesh TEXT NOT NULL, lkey TEXT NOT NULL, sid TEXT NOT NULL, exp INTEGER NOT NULL,
      PRIMARY KEY (mesh, lkey, sid))`,
    `CREATE TABLE counters (mesh TEXT NOT NULL, name TEXT NOT NULL, v INTEGER NOT NULL, PRIMARY KEY (mesh, name))`,
    `CREATE TABLE chunks (mesh TEXT NOT NULL, blob TEXT NOT NULL, idx INTEGER NOT NULL, last INTEGER NOT NULL,
      n TEXT NOT NULL, data TEXT NOT NULL, bytes INTEGER NOT NULL, device TEXT NOT NULL, at INTEGER NOT NULL,
      PRIMARY KEY (mesh, blob, idx))`,
    `CREATE INDEX chunks_age ON chunks (mesh, at)`,
    `CREATE TABLE cards (mesh TEXT NOT NULL, sid TEXT NOT NULL, msg TEXT NOT NULL, PRIMARY KEY (mesh, sid))`,
    ],
  },
  // CI senders (SPEC section 18). Additive, so its reader stays 1: a version 1 relay never reads
  // the new tables or columns, and their defaults are what it would write. It delivers a queued
  // notice as a `deliver` that clients drop, and finds no sender to tell when one expires.
  {
    reader: 1,
    sql: [
      `ALTER TABLE sessions ADD COLUMN ci INTEGER NOT NULL DEFAULT 0`,
      `ALTER TABLE queue ADD COLUMN kind TEXT NOT NULL DEFAULT 'msg'`,
      `CREATE TABLE ci_rules (mesh TEXT NOT NULL, device TEXT NOT NULL, tags TEXT NOT NULL, gitlab INTEGER NOT NULL,
        PRIMARY KEY (mesh, device))`,
      `CREATE TABLE ci_jtis (mesh TEXT NOT NULL, jti TEXT NOT NULL, exp INTEGER NOT NULL, PRIMARY KEY (mesh, jti))`,
    ],
  },
  // Dependable idle notices (SPEC section 8): why a row fired while its subscriber was offline,
  // kept until the subscriber's next `ready`. Additive, so its reader stays 1: an older relay never
  // reads the column and its new rows leave it NULL (armed). A row it finds fired but not yet sent
  // it treats as armed, so that notice comes on the target's next idle report instead; one it
  // re-arms keeps its mark, so after a roll forward it is sent at the subscriber's next `ready`.
  {
    reader: 1,
    sql: [`ALTER TABLE idle ADD COLUMN fired TEXT`],
  },
  // Forgotten sids stay bound to their device (SPEC section 8, the session cap and section 7).
  // Additive, so its reader stays 1: an older relay never reads the table, and runs as it did,
  // without the binding. A sid forgotten before this step has no row, so it is bound to nothing.
  {
    reader: 1,
    sql: [
      `CREATE TABLE retired_sids (mesh TEXT NOT NULL, sid TEXT NOT NULL, device TEXT NOT NULL, at INTEGER NOT NULL,
        PRIMARY KEY (mesh, sid))`,
      `CREATE INDEX retired_sids_age ON retired_sids (mesh, at)`,
    ],
  },
  // Notices of queued items that expired unread (SPEC section 7). Additive, so its reader stays 1:
  // an older relay never reads the table, and tells only an online sender, by receipt, as it did.
  // The age index served a lapse by age; nothing reads it now, and dropping it is not worth a step.
  {
    reader: 1,
    sql: [
      `CREATE TABLE expiry_notices (mesh TEXT NOT NULL, device TEXT NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL,
        peer TEXT NOT NULL, ids TEXT NOT NULL, count INTEGER NOT NULL, bytes INTEGER NOT NULL, first INTEGER NOT NULL,
        last INTEGER NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (mesh, device, name, role, peer))`,
      `CREATE INDEX expiry_notices_age ON expiry_notices (mesh, at)`,
    ],
  },
  // Finds one mesh's fork rows, which every sweep counts (SPEC section 4). Only an index, so its
  // reader stays 1: an older relay reads and writes the table as it did.
  {
    reader: 1,
    sql: [`CREATE INDEX forks_mesh_kind ON forks (mesh, kind)`],
  },
];

/**
 * The oldest fork rows of one kind (`?2`), as many as one sweep looks at (`?3`), and the first of
 * each alike row among them (`MeshStore.addFork`): `MIN(a, b), MAX(a, b)` is a pair in either order.
 */
const OLD_FORKS = {
  evidence: `WITH old AS (SELECT rowid AS r, seq, a, b FROM forks WHERE mesh = ?1 AND kind = ?2 ORDER BY rowid LIMIT ?3),
    firsts AS (SELECT MIN(r) AS r FROM old WHERE seq > 1 GROUP BY seq, MIN(a, b), MAX(a, b))`,
  pin: `WITH old AS (SELECT rowid AS r, signer FROM forks WHERE mesh = ?1 AND kind = ?2 ORDER BY rowid LIMIT ?3),
    firsts AS (SELECT MIN(r) AS r FROM old GROUP BY signer)`,
} as const;

/** The schema version this code writes. */
export const SCHEMA_VERSION = MIGRATIONS.length;

/**
 * Brings a database up to the current schema. Idempotent; call it once per database before
 * constructing stores on it. A database a newer relay migrated is left as it is when its
 * `reader` says this relay still runs correctly on it (an additive change), and refused
 * otherwise, as is a newer one that records no reader (written before readers were recorded).
 */
export function migrate(db: SqlDb): void {
  const meta = "INSERT INTO wim_meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v";
  db.exec("CREATE TABLE IF NOT EXISTS wim_meta (k TEXT PRIMARY KEY, v INTEGER NOT NULL)");
  const row = db.one("SELECT v FROM wim_meta WHERE k = 'schema'");
  const current = row === undefined ? 0 : Number(row["v"]);
  if (current > SCHEMA_VERSION) {
    const reader = db.one("SELECT v FROM wim_meta WHERE k = 'reader'");
    if (reader === undefined || Number(reader["v"]) > SCHEMA_VERSION) {
      throw new Error(`relay database schema ${current} is newer than this relay (${SCHEMA_VERSION}) and needs a newer relay`);
    }
    return;
  }
  // Each step and its version record commit together, so a process that stops in the middle
  // (a crash, a deploy) leaves the previous version, and the next start runs the step again from
  // its first statement rather than failing on one that already ran.
  for (let v = current; v < SCHEMA_VERSION; v++) {
    db.transaction(() => {
      for (const sql of MIGRATIONS[v]!.sql) db.exec(sql);
      db.exec(meta, "schema", v + 1);
    });
  }
  // Recorded on every start, so a database migrated before readers existed gets its row too.
  db.exec(meta, "reader", MIGRATIONS[SCHEMA_VERSION - 1]!.reader);
}

/** How many meshes the database holds: one genesis roster each. */
export function meshCount(db: SqlDb): number {
  return Number(db.one("SELECT COUNT(*) AS n FROM rosters WHERE seq = 1")!["n"]);
}

/** Every table that has a `mesh` column: relay-core's, and a host's own tables keyed the same way. A Durable Object keeps a `_cf_` table there that nobody may read. */
function meshTables(db: SqlDb): string[] {
  return db
    .all("SELECT m.name AS name FROM sqlite_master m WHERE m.type = 'table' AND m.name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND EXISTS (SELECT 1 FROM pragma_table_info(m.name) p WHERE p.name = 'mesh')")
    .map((t) => `"${String(t["name"])}"`);
}

/** Deletes every row of one mesh, from every table that has a `mesh` column. The schema stays. */
export function dropMesh(db: SqlDb, mesh: string): void {
  for (const t of meshTables(db)) db.exec(`DELETE FROM ${t} WHERE mesh = ?`, mesh);
}

/** The devices each mesh's newest roster revokes, for a statement that reads `gone (mesh, device)`. */
const GONE = `WITH head AS (SELECT mesh, json, MAX(seq) FROM rosters GROUP BY mesh),
  gone AS (SELECT head.mesh AS mesh, r.value AS device FROM head, json_each(head.json, '$.revoked') r)`;
/** The columns that name a session, by table. */
const SID_COLUMNS = [["queue", "sid"], ["idle", "sub"], ["idle", "target"], ["room_members", "sid"], ["leases", "holder"], ["lease_waiters", "sid"], ["lease_watches", "sid"], ["cards", "sid"]] as const;

/**
 * Puts right what a relay up to 2.3 left in its database when it stopped in the middle of an event:
 * it committed each statement on its own. A host that commits each event as a whole needs this once
 * per start, for such a database; it changes nothing in one that is whole. Returns how many rows it
 * changed. In order:
 *
 * - a mesh being deleted: what is left of it goes;
 * - a device being revoked: its sessions, and what it stored, go;
 * - a session being forgotten, or moved to another sid: rows that name a session that is not there
 *   go (queued mail among them: whose it was is not recorded);
 * - a CI notice queued without its message row: it gets one, as the sweep expects;
 * - a cursor given out but not counted: a session's or room's next one is past every one in use, and
 *   a queue with mail at a cursor its session had acknowledged before gets new ones, in the same order,
 *   so all of it is delivered.
 *
 * The first time on a database, a cursor is taken for used when it was delivered, not only when it was
 * acknowledged: a relay that stopped twice could give out a cursor its client had acknowledged, with no
 * record of that, and a client that comes back with it would delete the new mail there unread. Once every
 * event is one commit, mail delivered and not yet acknowledged is what every restart finds, and moving it
 * would only send it to its client twice. `wim_meta.repaired` records the first time.
 */
export function repair(db: SqlDb, now: number): number {
  let changed = 0;
  const run = (sql: string, ...params: SqlValue[]): void => {
    db.exec(sql, ...params);
    changed += num(db.one("SELECT changes() AS n")!["n"]);
  };
  db.transaction(() => {
    const first = db.one("SELECT v FROM wim_meta WHERE k = 'repaired'") === undefined;
    if (first) db.exec("INSERT INTO wim_meta (k, v) VALUES ('repaired', 1)");
    for (const t of meshTables(db)) run(`DELETE FROM ${t} WHERE mesh NOT IN (SELECT mesh FROM rosters WHERE seq = 1)`);

    run(`${GONE} INSERT OR IGNORE INTO retired_sids (mesh, sid, device, at) SELECT mesh, sid, device, ? FROM sessions WHERE (mesh, device) IN gone`, now);
    run(`${GONE} DELETE FROM joins WHERE (mesh, invite) IN (SELECT mesh, id FROM invites WHERE (mesh, device) IN gone)`);
    for (const t of ["sessions", "expiry_notices", "chunks", "ci_rules", "invites"]) run(`${GONE} DELETE FROM ${t} WHERE (mesh, device) IN gone`);
    run(`${GONE} DELETE FROM queue WHERE (mesh, fromDevice) IN gone`);

    for (const [t, sid] of SID_COLUMNS) run(`DELETE FROM ${t} WHERE NOT EXISTS (SELECT 1 FROM sessions s WHERE s.mesh = ${t}.mesh AND s.sid = ${t}.${sid})`);

    run("INSERT OR IGNORE INTO messages (mesh, id, sender, at) SELECT mesh, id, '', queuedAt FROM queue WHERE kind = 'ci'");

    run(`UPDATE sessions SET nextCursor = 1 + MAX(acked, delivered, (SELECT COALESCE(MAX(cur), 0) FROM queue q WHERE q.mesh = sessions.mesh AND q.sid = sessions.sid))
      WHERE nextCursor <= MAX(acked, delivered, (SELECT COALESCE(MAX(cur), 0) FROM queue q WHERE q.mesh = sessions.mesh AND q.sid = sessions.sid))`);
    // All of such a queue moves, not only what lies below: `cur` is the order the relay took the mail
    // in (its clock can be set back), and a client drops mail older than what it has from that sender.
    // Every new cursor is past all that were given out, so none is one the client already holds.
    const missed = db.all(`SELECT s.mesh AS mesh, s.sid AS sid, s.nextCursor - MIN(q.cur) AS up FROM sessions s JOIN queue q ON q.mesh = s.mesh AND q.sid = s.sid
      GROUP BY s.mesh, s.sid HAVING MIN(q.cur) <= ${first ? "MAX(s.acked, s.delivered)" : "s.acked"}`);
    for (const m of missed) {
      const at = [m["mesh"]!, m["sid"]!] as const;
      run("UPDATE queue SET cur = cur + ? WHERE mesh = ? AND sid = ?", m["up"]!, ...at);
      run("UPDATE sessions SET nextCursor = (SELECT MAX(cur) + 1 FROM queue WHERE mesh = ? AND sid = ?) WHERE mesh = ? AND sid = ?", ...at, ...at);
    }
    run(`UPDATE rooms SET nextCursor = (SELECT MAX(cur) + 1 FROM room_history h WHERE h.mesh = rooms.mesh AND h.room = rooms.room)
      WHERE EXISTS (SELECT 1 FROM room_history h WHERE h.mesh = rooms.mesh AND h.room = rooms.room AND h.cur >= rooms.nextCursor)`);
  });
  return changed;
}

const str = (v: SqlValue | undefined): string => v as string;
const num = (v: SqlValue | undefined): number => Number(v);
const strOrNull = (v: SqlValue | undefined): string | null => (v === null ? null : (v as string));
const numOrNull = (v: SqlValue | undefined): number | null => (v === null ? null : Number(v));

const toSession = (r: SqlRow): SessionRow => ({
  sid: str(r["sid"]),
  device: str(r["device"]),
  name: str(r["name"]),
  kind: str(r["kind"]),
  status: str(r["status"]) as SessionRow["status"],
  since: num(r["since"]),
  conn: strOrNull(r["conn"]),
  ended: numOrNull(r["ended"]),
  resume: str(r["resume"]),
  acked: num(r["acked"]),
  delivered: num(r["delivered"]),
  nextCursor: num(r["nextCursor"]),
  ci: num(r["ci"]) === 1,
});
const toItem = (r: SqlRow): QueueItem => ({
  sid: str(r["sid"]),
  cur: num(r["cur"]),
  id: str(r["id"]),
  kind: str(r["kind"]) as QueueItem["kind"],
  fromDevice: str(r["fromDevice"]),
  queuedAt: num(r["queuedAt"]),
  bytes: num(r["bytes"]),
  msg: str(r["msg"]),
});
const toInvite = (r: SqlRow): InviteRow => ({
  id: str(r["id"]),
  device: str(r["device"]),
  exp: num(r["exp"]),
  pinSeq: num(r["pinSeq"]),
  joiner: strOrNull(r["joiner"]),
});
const toRoster = (r: SqlRow): RosterRow => ({ seq: num(r["seq"]), hash: str(r["hash"]), json: str(r["json"]) });
const toJoin = (r: SqlRow): JoinRow => ({ invite: str(r["invite"]), device: str(r["device"]), body: str(r["body"]), exp: num(r["exp"]) });
const toIdle = (r: SqlRow): IdleRow => ({
  sub: str(r["sub"]),
  target: str(r["target"]),
  exp: num(r["exp"]),
  fired: strOrNull(r["fired"]) as IdleRow["fired"],
});
const IDLE_COLS = "sub, target, exp, fired";
const toExpiry = (r: SqlRow): ExpiryRow => ({
  device: str(r["device"]),
  name: str(r["name"]),
  role: str(r["role"]) as ExpiryRow["role"],
  peer: str(r["peer"]),
  ids: JSON.parse(str(r["ids"])) as string[],
  count: num(r["count"]),
  bytes: num(r["bytes"]),
  first: num(r["first"]),
  last: num(r["last"]),
  at: num(r["at"]),
});
const EXPIRY_COLS = "device, name, role, peer, ids, count, bytes, first, last, at";
const toHistory = (r: SqlRow): HistoryRow => ({ room: str(r["room"]), cur: num(r["cur"]), at: num(r["at"]), msg: str(r["msg"]) });
const toLease = (r: SqlRow): LeaseRow => ({
  key: str(r["lkey"]),
  holder: str(r["holder"]),
  token: num(r["token"]),
  until: num(r["until"]),
  granted: num(r["granted"]),
});
const LEASE_COLS = "lkey, holder, token, until, granted";
const toWaiter = (r: SqlRow): WaiterRow => ({
  key: str(r["lkey"]),
  sid: str(r["sid"]),
  ttl: num(r["ttl"]),
  exp: num(r["exp"]),
  seq: num(r["seq"]),
});
const toWatch = (r: SqlRow): WatchRow => ({ key: str(r["lkey"]), sid: str(r["sid"]), exp: num(r["exp"]) });
const toChunk = (r: SqlRow): ChunkRow => ({
  blob: str(r["blob"]),
  idx: num(r["idx"]),
  last: num(r["last"]) === 1,
  n: str(r["n"]),
  data: str(r["data"]),
  bytes: num(r["bytes"]),
  device: str(r["device"]),
  at: num(r["at"]),
});

const SESSION_COLS = "sid, device, name, kind, status, since, conn, ended, resume, acked, delivered, nextCursor, ci";
const ITEM_COLS = "sid, cur, id, kind, fromDevice, queuedAt, bytes, msg";
const INVITE_COLS = "id, device, exp, pinSeq, joiner";
const WAITER_COLS = "lkey, sid, ttl, exp, rowid AS seq";

/**
 * A `MeshStore` for one mesh on a SQL database shared by many meshes. Call `migrate(db)` once
 * before constructing any.
 */
export class SqlStore implements MeshStore {
  private readonly db: SqlDb;
  private readonly mesh: string;

  constructor(db: SqlDb, mesh: string) {
    this.db = db;
    this.mesh = mesh;
  }

  // Every statement is scoped to this mesh, which is always its first parameter.
  private run(sql: string, ...params: SqlValue[]): void {
    this.db.exec(...positional(sql, [this.mesh, ...params]));
  }

  private all(sql: string, ...params: SqlValue[]): SqlRow[] {
    return this.db.all(...positional(sql, [this.mesh, ...params]));
  }

  private one(sql: string, ...params: SqlValue[]): SqlRow | undefined {
    return this.db.one(...positional(sql, [this.mesh, ...params]));
  }

  private count(sql: string, ...params: SqlValue[]): number {
    return num(this.one(sql, ...params)!["n"]);
  }

  rosterHead(): number {
    return this.count("SELECT COALESCE(MAX(seq), 0) AS n FROM rosters WHERE mesh = ?");
  }

  getRoster(seq: number): RosterRow | undefined {
    const r = this.one("SELECT seq, hash, json FROM rosters WHERE mesh = ? AND seq = ?", seq);
    return r && toRoster(r);
  }

  rosterRange(from: number, limit: number): RosterRow[] {
    return this.all("SELECT seq, hash, json FROM rosters WHERE mesh = ? AND seq >= ? ORDER BY seq LIMIT ?", from, limit).map(toRoster);
  }

  insertRoster(row: RosterRow): boolean {
    const before = this.rosterCountAt(row.seq);
    this.run("INSERT OR IGNORE INTO rosters (mesh, seq, hash, json) VALUES (?, ?, ?, ?)", row.seq, row.hash, row.json);
    return this.rosterCountAt(row.seq) > before;
  }

  private rosterCountAt(seq: number): number {
    return this.count("SELECT COUNT(*) AS n FROM rosters WHERE mesh = ? AND seq = ?", seq);
  }

  /** How many fork rows of a kind are kept, counted up to `most`: a look at the index alone. */
  private heldForks(kind: ForkRow["kind"], most: number): number {
    return this.count("SELECT COUNT(*) AS n FROM (SELECT 1 FROM forks WHERE mesh = ? AND kind = ? LIMIT ?)", kind, most);
  }

  addFork(row: ForkRow, limit: number): boolean | undefined {
    const window = limit + FORK_SWEEP_BATCH;
    if (this.heldForks(row.kind, window + 1) > window) return undefined;
    const alike =
      row.kind === "evidence"
        ? this.one("SELECT 1 FROM forks WHERE mesh = ?1 AND kind = ?2 AND seq = ?3 AND ((a = ?4 AND b = ?5) OR (a = ?5 AND b = ?4)) LIMIT 1", row.kind, row.seq, row.a, row.b)
        : this.one("SELECT 1 FROM forks WHERE mesh = ? AND kind = ? AND signer = ? LIMIT 1", row.kind, row.signer);
    if (alike !== undefined || this.count(`${OLD_FORKS[row.kind]} SELECT COUNT(*) AS n FROM firsts`, row.kind, window) >= limit) return false;
    this.run("INSERT INTO forks (mesh, at, seq, kind, signer, a, b) VALUES (?, ?, ?, ?, ?, ?, ?)", row.at, row.seq, row.kind, row.signer, row.a, row.b);
    return true;
  }

  trimForks(limit: number): void {
    for (const kind of ["evidence", "pin"] as const) {
      if (this.heldForks(kind, limit + 1) <= limit) continue;
      return this.run(
        `${OLD_FORKS[kind]} DELETE FROM forks WHERE rowid IN (SELECT r FROM old WHERE r NOT IN (SELECT r FROM firsts ORDER BY r LIMIT ?4) ORDER BY r LIMIT ?5)`,
        kind,
        limit + FORK_SWEEP_BATCH,
        limit,
        FORK_SWEEP_BATCH,
      );
    }
  }

  forks(): ForkRow[] {
    return this.all("SELECT at, seq, kind, signer, a, b FROM forks WHERE mesh = ? ORDER BY rowid").map((r) => ({
      at: num(r["at"]),
      seq: num(r["seq"]),
      kind: str(r["kind"]) as ForkRow["kind"],
      signer: str(r["signer"]),
      a: str(r["a"]),
      b: str(r["b"]),
    }));
  }

  getInvite(id: string): InviteRow | undefined {
    const r = this.one(`SELECT ${INVITE_COLS} FROM invites WHERE mesh = ? AND id = ?`, id);
    return r && toInvite(r);
  }

  putInvite(row: InviteRow): void {
    this.run(
      `INSERT INTO invites (mesh, ${INVITE_COLS}) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (mesh, id) DO UPDATE SET
       device = excluded.device, exp = excluded.exp, pinSeq = excluded.pinSeq, joiner = excluded.joiner`,
      row.id,
      row.device,
      row.exp,
      row.pinSeq,
      row.joiner,
    );
  }

  deleteInvite(id: string): void {
    this.run("DELETE FROM invites WHERE mesh = ? AND id = ?", id);
  }

  liveInviteCount(device: string, now: number): number {
    return this.count("SELECT COUNT(*) AS n FROM invites WHERE mesh = ? AND device = ? AND joiner IS NULL AND exp > ?", device, now);
  }

  expiredInvites(now: number): InviteRow[] {
    return this.all(`SELECT ${INVITE_COLS} FROM invites WHERE mesh = ? AND exp <= ? ORDER BY exp`, now).map(toInvite);
  }

  invitesBy(device: string): InviteRow[] {
    return this.all(`SELECT ${INVITE_COLS} FROM invites WHERE mesh = ? AND device = ?`, device).map(toInvite);
  }

  getJoin(invite: string): JoinRow | undefined {
    const r = this.one("SELECT invite, device, body, exp FROM joins WHERE mesh = ? AND invite = ?", invite);
    return r && toJoin(r);
  }

  putJoin(row: JoinRow): void {
    // REPLACE, not an upsert: the row gets a new rowid, which is the order `joins` reads.
    this.run(
      "INSERT OR REPLACE INTO joins (mesh, invite, device, body, exp) VALUES (?, ?, ?, ?, ?)",
      row.invite,
      row.device,
      row.body,
      row.exp,
    );
  }

  deleteJoin(invite: string): void {
    this.run("DELETE FROM joins WHERE mesh = ? AND invite = ?", invite);
  }

  joins(): JoinRow[] {
    return this.all("SELECT invite, device, body, exp FROM joins WHERE mesh = ? ORDER BY rowid").map(toJoin);
  }

  getSession(sid: string): SessionRow | undefined {
    const r = this.one(`SELECT ${SESSION_COLS} FROM sessions WHERE mesh = ? AND sid = ?`, sid);
    return r && toSession(r);
  }

  putSession(s: SessionRow): void {
    this.run(
      `INSERT INTO sessions (mesh, ${SESSION_COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (mesh, sid) DO UPDATE SET
       device = excluded.device, name = excluded.name, kind = excluded.kind, status = excluded.status,
       since = excluded.since, conn = excluded.conn, ended = excluded.ended, resume = excluded.resume,
       acked = excluded.acked, delivered = excluded.delivered, nextCursor = excluded.nextCursor, ci = excluded.ci`,
      s.sid,
      s.device,
      s.name,
      s.kind,
      s.status,
      s.since,
      s.conn,
      s.ended,
      s.resume,
      s.acked,
      s.delivered,
      s.nextCursor,
      s.ci ? 1 : 0,
    );
  }

  deleteSession(sid: string): void {
    this.run("DELETE FROM sessions WHERE mesh = ? AND sid = ?", sid);
    this.run("DELETE FROM queue WHERE mesh = ? AND sid = ?", sid);
    this.run("DELETE FROM idle WHERE mesh = ? AND (sub = ? OR target = ?)", sid, sid);
    this.run("DELETE FROM room_members WHERE mesh = ? AND sid = ?", sid);
    this.run("DELETE FROM leases WHERE mesh = ? AND holder = ?", sid);
    this.run("DELETE FROM lease_waiters WHERE mesh = ? AND sid = ?", sid);
    this.run("DELETE FROM lease_watches WHERE mesh = ? AND sid = ?", sid);
    this.deleteCard(sid);
  }

  sessions(): SessionRow[] {
    return this.all(`SELECT ${SESSION_COLS} FROM sessions WHERE mesh = ? ORDER BY sid`).map(toSession);
  }

  sessionsOf(device: string): SessionRow[] {
    return this.all(`SELECT ${SESSION_COLS} FROM sessions WHERE mesh = ? AND device = ? ORDER BY sid`, device).map(toSession);
  }

  retireSid(sid: string, device: string, at: number): void {
    this.run(
      "INSERT INTO retired_sids (mesh, sid, device, at) VALUES (?, ?, ?, ?) ON CONFLICT (mesh, sid) DO UPDATE SET device = excluded.device, at = excluded.at",
      sid,
      device,
      at,
    );
  }

  retiredDevice(sid: string): string | undefined {
    const r = this.one("SELECT device FROM retired_sids WHERE mesh = ? AND sid = ?", sid);
    return r === undefined ? undefined : String(r["device"]);
  }

  pruneRetired(before: number): void {
    this.run("DELETE FROM retired_sids WHERE mesh = ? AND at <= ?", before);
  }

  rekeySession(from: string, to: string): void {
    // Parameters after the mesh: the new sid, then the old one.
    const moves = [
      "UPDATE sessions SET sid = ?2 WHERE mesh = ?1 AND sid = ?3",
      "UPDATE queue SET sid = ?2 WHERE mesh = ?1 AND sid = ?3",
      "UPDATE messages SET sender = ?2 WHERE mesh = ?1 AND sender = ?3",
      "UPDATE message_rcpts SET sid = ?2 WHERE mesh = ?1 AND sid = ?3",
      "UPDATE idle SET sub = ?2 WHERE mesh = ?1 AND sub = ?3",
      "UPDATE idle SET target = ?2 WHERE mesh = ?1 AND target = ?3",
      "UPDATE room_members SET sid = ?2 WHERE mesh = ?1 AND sid = ?3",
      "UPDATE leases SET holder = ?2 WHERE mesh = ?1 AND holder = ?3",
      "UPDATE lease_waiters SET sid = ?2 WHERE mesh = ?1 AND sid = ?3",
      "UPDATE lease_watches SET sid = ?2 WHERE mesh = ?1 AND sid = ?3",
      "UPDATE cards SET sid = ?2 WHERE mesh = ?1 AND sid = ?3",
    ];
    for (const sql of moves) this.run(sql, to, from);
  }

  enqueue(item: QueueItem): void {
    this.run(
      `INSERT INTO queue (mesh, ${ITEM_COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      item.sid,
      item.cur,
      item.id,
      item.kind,
      item.fromDevice,
      item.queuedAt,
      item.bytes,
      item.msg,
    );
  }

  queue(sid: string, after: number): QueueItem[] {
    return this.all(`SELECT ${ITEM_COLS} FROM queue WHERE mesh = ? AND sid = ? AND cur > ? ORDER BY cur`, sid, after).map(toItem);
  }

  queueCount(sid: string, kind: QueueItem["kind"] = "msg"): number {
    return this.count("SELECT COUNT(*) AS n FROM queue WHERE mesh = ? AND sid = ? AND kind = ?", sid, kind);
  }

  queueCountFrom(sid: string, fromDevice: string): number {
    return this.count("SELECT COUNT(*) AS n FROM queue WHERE mesh = ? AND sid = ? AND fromDevice = ?", sid, fromDevice);
  }

  dequeueThrough(sid: string, cur: number): void {
    this.run("DELETE FROM queue WHERE mesh = ? AND sid = ? AND cur <= ?", sid, cur);
  }

  expiredQueue(before: number): QueueItem[] {
    return this.all(`SELECT ${ITEM_COLS} FROM queue WHERE mesh = ? AND queuedAt <= ? ORDER BY queuedAt, rowid`, before).map(toItem);
  }

  dropQueueItem(sid: string, cur: number): void {
    this.run("DELETE FROM queue WHERE mesh = ? AND sid = ? AND cur = ?", sid, cur);
  }

  dropQueueFrom(device: string): void {
    this.run("DELETE FROM queue WHERE mesh = ? AND fromDevice = ?", device);
  }

  putMessage(row: MessageRow): void {
    this.run(
      "INSERT INTO messages (mesh, id, sender, at) VALUES (?, ?, ?, ?) ON CONFLICT (mesh, id) DO UPDATE SET sender = excluded.sender, at = excluded.at",
      row.id,
      row.sender,
      row.at,
    );
    this.run("DELETE FROM message_rcpts WHERE mesh = ? AND id = ?", row.id);
    for (const sid of row.rcpts) this.run("INSERT OR IGNORE INTO message_rcpts (mesh, id, sid) VALUES (?, ?, ?)", row.id, sid);
  }

  getMessage(id: string): MessageRow | undefined {
    const r = this.one("SELECT id, sender, at FROM messages WHERE mesh = ? AND id = ?", id);
    if (r === undefined) return undefined;
    const rcpts = this.all("SELECT sid FROM message_rcpts WHERE mesh = ? AND id = ? ORDER BY rowid", id).map((x) => str(x["sid"]));
    return { id: str(r["id"]), sender: str(r["sender"]), at: num(r["at"]), rcpts };
  }

  pruneMessages(before: number): void {
    this.run("DELETE FROM message_rcpts WHERE mesh = ?1 AND id IN (SELECT id FROM messages WHERE mesh = ?1 AND at <= ?2)", before);
    this.run("DELETE FROM messages WHERE mesh = ? AND at <= ?", before);
  }

  putIdle(row: IdleRow): void {
    this.run(
      "INSERT INTO idle (mesh, sub, target, exp, fired) VALUES (?, ?, ?, ?, ?) ON CONFLICT (mesh, sub, target) DO UPDATE SET exp = excluded.exp, fired = excluded.fired",
      row.sub,
      row.target,
      row.exp,
      row.fired,
    );
  }

  idleFor(target: string): IdleRow[] {
    return this.all(`SELECT ${IDLE_COLS} FROM idle WHERE mesh = ? AND target = ? ORDER BY sub`, target).map(toIdle);
  }

  idleBy(sub: string): IdleRow[] {
    return this.all(`SELECT ${IDLE_COLS} FROM idle WHERE mesh = ? AND sub = ? ORDER BY target`, sub).map(toIdle);
  }

  idleArmed(): IdleRow[] {
    return this.all(`SELECT ${IDLE_COLS} FROM idle WHERE mesh = ? AND fired IS NULL ORDER BY target, sub`).map(toIdle);
  }

  idleCount(sub: string): number {
    return this.count("SELECT COUNT(*) AS n FROM idle WHERE mesh = ? AND sub = ?", sub);
  }

  deleteIdle(sub: string, target: string): void {
    this.run("DELETE FROM idle WHERE mesh = ? AND sub = ? AND target = ?", sub, target);
  }

  pruneIdle(now: number): void {
    this.run("DELETE FROM idle WHERE mesh = ? AND exp <= ?", now);
  }

  getExpiry(device: string, name: string, role: ExpiryRow["role"], peer: string): ExpiryRow | undefined {
    const r = this.one(`SELECT ${EXPIRY_COLS} FROM expiry_notices WHERE mesh = ? AND device = ? AND name = ? AND role = ? AND peer = ?`, device, name, role, peer);
    return r && toExpiry(r);
  }

  putExpiry(row: ExpiryRow): void {
    this.run(
      `INSERT INTO expiry_notices (mesh, ${EXPIRY_COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (mesh, device, name, role, peer) DO UPDATE SET ids = excluded.ids, count = excluded.count,
        bytes = excluded.bytes, first = excluded.first, last = excluded.last, at = excluded.at`,
      row.device,
      row.name,
      row.role,
      row.peer,
      JSON.stringify(row.ids),
      row.count,
      row.bytes,
      row.first,
      row.last,
      row.at,
    );
  }

  expiriesFor(device: string, name: string): ExpiryRow[] {
    // `recipient` sorts after `sender` backwards, so senders come first by descending role.
    return this.all(`SELECT ${EXPIRY_COLS} FROM expiry_notices WHERE mesh = ? AND device = ? AND name = ? ORDER BY role DESC, peer`, device, name).map(toExpiry);
  }

  deleteExpiry(device: string, name: string, role: ExpiryRow["role"], peer: string): void {
    this.run("DELETE FROM expiry_notices WHERE mesh = ? AND device = ? AND name = ? AND role = ? AND peer = ?", device, name, role, peer);
  }

  dropExpiriesOf(device: string): void {
    this.run("DELETE FROM expiry_notices WHERE mesh = ? AND device = ?", device);
  }

  trimExpiries(device: string, keep: number): void {
    this.run(
      `DELETE FROM expiry_notices WHERE mesh = ?1 AND rowid IN (SELECT rowid FROM expiry_notices
         WHERE mesh = ?1 AND device = ?2 ORDER BY at DESC, rowid DESC LIMIT -1 OFFSET ?3)`,
      device,
      keep,
    );
  }

  getBucket(bkey: string): BucketRow | undefined {
    const r = this.one("SELECT bkey, tokens, at FROM buckets WHERE mesh = ? AND bkey = ?", bkey);
    return r && { bkey: str(r["bkey"]), tokens: num(r["tokens"]), at: num(r["at"]) };
  }

  putBucket(row: BucketRow): void {
    this.run(
      "INSERT INTO buckets (mesh, bkey, tokens, at) VALUES (?, ?, ?, ?) ON CONFLICT (mesh, bkey) DO UPDATE SET tokens = excluded.tokens, at = excluded.at",
      row.bkey,
      row.tokens,
      row.at,
    );
  }

  pruneBuckets(before: number): void {
    this.run("DELETE FROM buckets WHERE mesh = ? AND at <= ?", before);
  }

  getRoom(room: string): RoomRow | undefined {
    const r = this.one("SELECT room, created, nextCursor FROM rooms WHERE mesh = ? AND room = ?", room);
    return r && { room: str(r["room"]), created: num(r["created"]), nextCursor: num(r["nextCursor"]) };
  }

  putRoom(row: RoomRow): void {
    this.run(
      "INSERT INTO rooms (mesh, room, created, nextCursor) VALUES (?, ?, ?, ?) ON CONFLICT (mesh, room) DO UPDATE SET created = excluded.created, nextCursor = excluded.nextCursor",
      row.room,
      row.created,
      row.nextCursor,
    );
  }

  roomCount(): number {
    return this.count("SELECT COUNT(*) AS n FROM rooms WHERE mesh = ?");
  }

  pruneRooms(): void {
    this.run(
      `DELETE FROM rooms WHERE mesh = ?1
       AND NOT EXISTS (SELECT 1 FROM room_members m WHERE m.mesh = ?1 AND m.room = rooms.room)
       AND NOT EXISTS (SELECT 1 FROM room_history h WHERE h.mesh = ?1 AND h.room = rooms.room)`,
    );
  }

  members(room: string): string[] {
    return this.all("SELECT sid FROM room_members WHERE mesh = ? AND room = ? ORDER BY rowid", room).map((r) => str(r["sid"]));
  }

  roomsOf(sid: string): string[] {
    return this.all("SELECT room FROM room_members WHERE mesh = ? AND sid = ? ORDER BY room", sid).map((r) => str(r["room"]));
  }

  addMember(room: string, sid: string): void {
    this.run("INSERT OR IGNORE INTO room_members (mesh, room, sid) VALUES (?, ?, ?)", room, sid);
  }

  removeMember(room: string, sid: string): void {
    this.run("DELETE FROM room_members WHERE mesh = ? AND room = ? AND sid = ?", room, sid);
  }

  addHistory(row: HistoryRow, keep: number): void {
    this.run("INSERT INTO room_history (mesh, room, cur, at, msg) VALUES (?, ?, ?, ?, ?)", row.room, row.cur, row.at, row.msg);
    this.run(
      `DELETE FROM room_history WHERE mesh = ?1 AND room = ?2 AND cur NOT IN
       (SELECT cur FROM room_history WHERE mesh = ?1 AND room = ?2 ORDER BY cur DESC LIMIT ?3)`,
      row.room,
      keep,
    );
  }

  history(room: string, before: number, limit: number, since: number): HistoryRow[] {
    return this.all(
      "SELECT room, cur, at, msg FROM room_history WHERE mesh = ? AND room = ? AND cur < ? AND at > ? ORDER BY cur DESC LIMIT ?",
      room,
      before,
      since,
      limit,
    ).map(toHistory);
  }

  pruneHistory(before: number, limit: number): number {
    const n = this.count("SELECT COUNT(*) AS n FROM (SELECT 1 FROM room_history WHERE mesh = ? AND at <= ? LIMIT ?)", before, limit);
    // The oldest go first, so a sweep that stops at the bound leaves the newest of what expired.
    this.run(
      "DELETE FROM room_history WHERE mesh = ?1 AND rowid IN (SELECT rowid FROM room_history WHERE mesh = ?1 AND at <= ?2 ORDER BY at, rowid LIMIT ?3)",
      before,
      limit,
    );
    return n;
  }

  historyBytes(): number {
    return this.count("SELECT COALESCE(SUM(LENGTH(msg)), 0) AS n FROM room_history WHERE mesh = ?");
  }

  trimHistory(maxBytes: number): void {
    // An entry goes when what is kept from it onwards, oldest first, is still over the cap.
    this.run(
      `DELETE FROM room_history WHERE mesh = ?1 AND rowid IN (SELECT rowid FROM (
         SELECT rowid, SUM(LENGTH(msg)) OVER (ORDER BY at, rowid) - LENGTH(msg) AS before, SUM(LENGTH(msg)) OVER () AS total
         FROM room_history WHERE mesh = ?1) WHERE total - before > ?2)`,
      maxBytes,
    );
  }

  getLease(key: string): LeaseRow | undefined {
    const r = this.one(`SELECT ${LEASE_COLS} FROM leases WHERE mesh = ? AND lkey = ?`, key);
    return r && toLease(r);
  }

  putLease(row: LeaseRow): void {
    this.run(
      `INSERT INTO leases (mesh, ${LEASE_COLS}) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (mesh, lkey) DO UPDATE SET
       holder = excluded.holder, token = excluded.token, until = excluded.until, granted = excluded.granted`,
      row.key,
      row.holder,
      row.token,
      row.until,
      row.granted,
    );
  }

  deleteLease(key: string): void {
    this.run("DELETE FROM leases WHERE mesh = ? AND lkey = ?", key);
  }

  leases(): LeaseRow[] {
    return this.all(`SELECT ${LEASE_COLS} FROM leases WHERE mesh = ? ORDER BY lkey`).map(toLease);
  }

  leasesHeldBy(sid: string): number {
    return this.count("SELECT COUNT(*) AS n FROM leases WHERE mesh = ? AND holder = ?", sid);
  }

  expiredLeases(now: number): LeaseRow[] {
    return this.all(`SELECT ${LEASE_COLS} FROM leases WHERE mesh = ? AND until <= ? ORDER BY until`, now).map(toLease);
  }

  nextToken(): number {
    this.run("INSERT INTO counters (mesh, name, v) VALUES (?, 'lease', 1) ON CONFLICT (mesh, name) DO UPDATE SET v = v + 1");
    return this.count("SELECT v AS n FROM counters WHERE mesh = ? AND name = 'lease'");
  }

  addWaiter(row: Omit<WaiterRow, "seq">): void {
    this.run("INSERT OR IGNORE INTO lease_waiters (mesh, lkey, sid, ttl, exp) VALUES (?, ?, ?, ?, ?)", row.key, row.sid, row.ttl, row.exp);
  }

  waiters(key: string): WaiterRow[] {
    return this.all(`SELECT ${WAITER_COLS} FROM lease_waiters WHERE mesh = ? AND lkey = ? ORDER BY rowid`, key).map(toWaiter);
  }

  deleteWaiter(key: string, sid: string): void {
    this.run("DELETE FROM lease_waiters WHERE mesh = ? AND lkey = ? AND sid = ?", key, sid);
  }

  waitsBy(sid: string): number {
    return this.count("SELECT COUNT(*) AS n FROM lease_waiters WHERE mesh = ? AND sid = ?", sid);
  }

  expiredWaiters(now: number): WaiterRow[] {
    return this.all(`SELECT ${WAITER_COLS} FROM lease_waiters WHERE mesh = ? AND exp <= ? ORDER BY rowid`, now).map(toWaiter);
  }

  putWatch(row: WatchRow): void {
    this.run(
      "INSERT INTO lease_watches (mesh, lkey, sid, exp) VALUES (?, ?, ?, ?) ON CONFLICT (mesh, lkey, sid) DO UPDATE SET exp = excluded.exp",
      row.key,
      row.sid,
      row.exp,
    );
  }

  watchesFor(key: string): WatchRow[] {
    return this.all("SELECT lkey, sid, exp FROM lease_watches WHERE mesh = ? AND lkey = ? ORDER BY rowid", key).map(toWatch);
  }

  watchesBy(sid: string): number {
    return this.count("SELECT COUNT(*) AS n FROM lease_watches WHERE mesh = ? AND sid = ?", sid);
  }

  deleteWatch(key: string, sid: string): void {
    this.run("DELETE FROM lease_watches WHERE mesh = ? AND lkey = ? AND sid = ?", key, sid);
  }

  pruneWatches(now: number): void {
    this.run("DELETE FROM lease_watches WHERE mesh = ? AND exp <= ?", now);
  }

  getChunk(blob: string, idx: number): ChunkRow | undefined {
    const r = this.one("SELECT blob, idx, last, n, data, bytes, device, at FROM chunks WHERE mesh = ? AND blob = ? AND idx = ?", blob, idx);
    return r && toChunk(r);
  }

  putChunk(row: ChunkRow): void {
    this.run(
      `INSERT INTO chunks (mesh, blob, idx, last, n, data, bytes, device, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (mesh, blob, idx) DO UPDATE SET last = excluded.last, n = excluded.n, data = excluded.data,
       bytes = excluded.bytes, device = excluded.device, at = excluded.at`,
      row.blob,
      row.idx,
      row.last ? 1 : 0,
      row.n,
      row.data,
      row.bytes,
      row.device,
      row.at,
    );
  }

  blobBytes(blob?: string): number {
    const sum = "SELECT COALESCE(SUM(bytes), 0) AS n FROM chunks WHERE mesh = ?";
    return blob === undefined ? this.count(sum) : this.count(`${sum} AND blob = ?`, blob);
  }

  pruneChunks(before: number): number {
    // Read by the age index, so a sweep with nothing expired reads no chunk.
    const freed = this.count("SELECT COALESCE(SUM(bytes), 0) AS n FROM chunks WHERE mesh = ? AND at <= ?", before);
    this.run("DELETE FROM chunks WHERE mesh = ? AND at <= ?", before);
    return freed;
  }

  dropPartialBlob(blob: string, device: string): number {
    if (this.count("SELECT COUNT(*) AS n FROM chunks WHERE mesh = ? AND blob = ? AND last = 1", blob) > 0) return 0;
    const freed = this.count("SELECT COALESCE(SUM(bytes), 0) AS n FROM chunks WHERE mesh = ? AND blob = ? AND device = ?", blob, device);
    this.run("DELETE FROM chunks WHERE mesh = ? AND blob = ? AND device = ?", blob, device);
    return freed;
  }

  dropChunksFrom(device: string): void {
    this.run("DELETE FROM chunks WHERE mesh = ? AND device = ?", device);
  }

  putCard(sid: string, msg: string): void {
    this.run("INSERT INTO cards (mesh, sid, msg) VALUES (?, ?, ?) ON CONFLICT (mesh, sid) DO UPDATE SET msg = excluded.msg", sid, msg);
  }

  deleteCard(sid: string): void {
    this.run("DELETE FROM cards WHERE mesh = ? AND sid = ?", sid);
  }

  cards(): { sid: string; msg: string }[] {
    return this.all("SELECT sid, msg FROM cards WHERE mesh = ? ORDER BY sid").map((r) => ({ sid: str(r["sid"]), msg: str(r["msg"]) }));
  }

  putCiRules(device: string, tags: string[], gitlab: boolean): void {
    this.run(
      "INSERT INTO ci_rules (mesh, device, tags, gitlab) VALUES (?, ?, ?, ?) ON CONFLICT (mesh, device) DO UPDATE SET tags = excluded.tags, gitlab = excluded.gitlab",
      device,
      JSON.stringify(tags),
      gitlab ? 1 : 0,
    );
  }

  ciRules(device: string): { tags: string[]; gitlab: boolean } | undefined {
    const r = this.one("SELECT tags, gitlab FROM ci_rules WHERE mesh = ? AND device = ?", device);
    return r && { tags: JSON.parse(str(r["tags"])) as string[], gitlab: num(r["gitlab"]) === 1 };
  }

  deleteCiRules(device: string): void {
    this.run("DELETE FROM ci_rules WHERE mesh = ? AND device = ?", device);
  }

  hasJti(jti: string, now: number): boolean {
    return this.count("SELECT COUNT(*) AS n FROM ci_jtis WHERE mesh = ? AND jti = ? AND exp > ?", jti, now) > 0;
  }

  putJti(jti: string, exp: number): void {
    this.run("INSERT INTO ci_jtis (mesh, jti, exp) VALUES (?, ?, ?) ON CONFLICT (mesh, jti) DO UPDATE SET exp = excluded.exp", jti, exp);
  }

  pruneJtis(now: number): number {
    this.run("DELETE FROM ci_jtis WHERE mesh = ? AND exp <= ?", now);
    return this.count("SELECT COUNT(*) AS n FROM ci_jtis WHERE mesh = ?");
  }
}
