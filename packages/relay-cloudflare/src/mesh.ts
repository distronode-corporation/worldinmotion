// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { DurableObject } from "cloudflare:workers";
import { CLOSE, fitsUtf8, LIMITS, parseCiRequest, parseClientFrame, parseRecoverAuthFrame, type CiRequest, type GithubSeen } from "@worldinmotion/protocol";
import { dropMesh, MemoryStore, MeshRelay, migrate, repair, SqlStore, type CiAnswer, type Conn, type ConnState, type RdvOutcome, type SqlDb } from "@worldinmotion/relay-core";
import { relayConfig, type CfRelayConfig, type Env } from "./config.ts";
import { RDV_NAME } from "./rdv.ts";
import { REGISTRY_NAME, UNPLACED } from "./registry.ts";
import { json } from "./route.ts";
import { doSqlDb, nextStoreDue } from "./sql.ts";

/** Headers only the Worker sets on its request to this object (it strips any client copy). */
export const SOURCE_HEADER = "x-wim-source";
export const MESH_HEADER = "x-wim-mesh";
/** On a CI request: what the relay keeps of a GitHub token the Worker verified, as JSON, or `null`. */
export const CI_HEADER = "x-wim-ci";

/** How often the alarm runs while any socket is open, on top of the due expiries. */
export const HEARTBEAT_MS = 60_000;
/** The soonest an alarm is set after now, so a row a sweep cannot clear never spins the alarm. */
export const MIN_ALARM_MS = 1_000;
/**
 * The client's keepalive, byte for byte as packages/client/src/wire.ts sends it
 * (`JSON.stringify({ t: "ping" })`), and the relay's answer, byte for byte as relay-core sends it.
 * The runtime answers it without waking the object (WebSocket auto-response).
 */
export const PING = '{"t":"ping"}';
export const PONG = '{"t":"pong"}';
/**
 * An authenticated socket that sent nothing, not even a ping, for this long is closed as dead (a
 * client that vanished without closing). Clients ping after 30 seconds of quiet.
 */
export const STALE_MS = 5 * 60_000;

const DAY = 86_400_000;

/**
 * What a socket carries through hibernation: the relay connection id (stable for the socket's
 * life), the mesh id it dialled, relay-core's `ConnState`, and when it last sent a frame the object
 * saw (absent on one from before it was kept here). All are small JSON, well under the 2 KiB
 * attachment limit.
 */
export type Attachment = { id: string; mesh: string; state: ConnState; seen?: number };

type SocketConn = Conn & { ws: WebSocket };

/**
 * One mesh. The relay itself is relay-core's `MeshRelay`, a state machine with no I/O; this object
 * gives it Durable Object SQLite as its store, hibernatable WebSockets as its connections, the
 * sockets' attachments as its per-connection state, and an alarm as its clock.
 *
 * Nothing the relay needs lives only in memory. When the runtime evicts the object while sockets
 * stay open (hibernation), the next event constructs a fresh instance, which rebuilds `MeshRelay`
 * from SQLite and from `ctx.getWebSockets()` with each socket's attachment, and carries on.
 *
 * Anyone can dial any well-formed mesh id, so an object writes nothing to SQLite until its mesh
 * exists, but for the id of its place in the mesh count while a `create` is handled. Until then the
 * relay runs over an in-memory store, which stays empty because relay-core stores nothing for a mesh that does not exist; the mesh id the object serves rides in each
 * socket's attachment. A `create` that succeeds moves the genesis roster into SQLite with the
 * `cf_host` row, and from then on the object is an ordinary persisted mesh. Once no socket is
 * left on an object that never held a mesh, it deletes all of its storage, so a dial-only id
 * leaves nothing behind.
 */
export class MeshDurableObject extends DurableObject<Env> {
  private readonly db: SqlDb;
  private relayInstance: MeshRelay | undefined;
  /** The store behind the relay while the mesh does not exist (see the class comment). */
  private memory: MemoryStore | undefined;
  /** The mesh id this object serves: from SQLite once the mesh exists, else from the dial. */
  private meshId = "";
  /** The mesh id held in SQLite, once found (a mesh, once it exists, never stops existing). */
  private saved: string | undefined;
  private readonly conns = new WeakMap<WebSocket, SocketConn>();
  /** The configuration the relay was built with. */
  private settings: CfRelayConfig | undefined;
  /** What the event under way does once it is committed, and how to undo what it changed outside SQLite. */
  private after: (() => void)[] = [];
  private undo: (() => void)[] = [];
  /** Sockets with a frame that failed: no later frame is taken from them (see `webSocketMessage`). */
  private readonly failed = new WeakSet<WebSocket>();
  /** Since when no session has been online (idle expiry only): undefined until read, null for in use. */
  private idleSince: number | null | undefined;
  // Events run one at a time, in arrival order. A pre-auth `create`, `join` or recovery `auth`
  // awaits the source limiter (another object), and the runtime delivers further events during
  // that await.
  private queue: Promise<void> = Promise.resolve();
  /**
   * The answer to the frame's `rdv.put`, if it made one: the relay-wide store is another object,
   * so the event awaits it before it ends, and the answer goes out in the event's turn.
   */
  private rdvPending: Promise<void> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.db = doSqlDb(ctx.storage);
    // Keepalives cost nothing: the runtime answers them while the object sleeps.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG));
  }

  override async fetch(request: Request): Promise<Response> {
    const mesh = request.headers.get(MESH_HEADER);
    const source = request.headers.get(SOURCE_HEADER);
    const ci = request.headers.get(CI_HEADER);
    if (request.method === "POST" && ci !== null && mesh !== null && source !== null) return this.ciRequest(mesh, source, ci, await request.text());
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket" || mesh === null || source === null) {
      return json(400, { error: "expected a WebSocket upgrade from the relay Worker" });
    }
    // The object's name is the mesh id, so the dial names the mesh this object serves.
    this.meshId ||= mesh;
    try {
      this.config();
    } catch (err) {
      console.error(JSON.stringify({ event: "config", mesh, error: (err as Error).message }));
      return json(500, { error: "relay not configured" });
    }
    const { 0: client, 1: server } = new WebSocketPair();
    server.serializeAttachment({ id: crypto.randomUUID(), mesh, state: null, seen: Date.now() });
    // Accepted once it has its state, so no other event ever sees the socket without it.
    const opened = this.event((relay) => {
      this.after.push(() => this.ctx.acceptWebSocket(server));
      relay.onOpen(this.conn(server), { source });
    });
    if (!opened) return json(503, { error: "the relay could not take the connection; try again later" });
    await this.serial(() => this.settle());
    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    await this.serial(async () => {
      if (this.failed.has(ws)) return;
      this.meshId ||= attachment(ws).mesh;
      const conn = this.conn(ws);
      // Frames are JSON text (SPEC section 8); binary frames are refused as relay-node does.
      if (typeof message !== "string") {
        ws.close(CLOSE.textOnly, "text frames only");
        this.event((relay) => relay.onClose(conn));
      } else {
        ws.serializeAttachment({ ...attachment(ws), seen: Date.now() } satisfies Attachment);
        await this.precheck(ws, message);
        if (!this.event((relay) => relay.onMessage(conn, message))) {
          // The client is not left waiting for an answer: it reconnects and may send the frame
          // again. A later frame of its on this socket would then be out of order.
          this.failed.add(ws);
          quietly(() => ws.close(CLOSE.failed, "relay error"));
          this.event((relay) => relay.onClose(conn));
        }
        await this.rdvPending;
      }
      await this.settle();
    });
  }

  override async webSocketClose(ws: WebSocket): Promise<void> {
    await this.serial(async () => {
      this.meshId ||= attachment(ws).mesh;
      // When this fails, the next event's relay finds the socket gone and marks its session offline.
      this.event((relay) => relay.onClose(this.conn(ws)));
      await this.settle();
    });
  }

  override async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
    await this.webSocketClose(ws);
  }

  override async alarm(): Promise<void> {
    await this.serial(async () => {
      const [ws] = this.ctx.getWebSockets();
      if (ws !== undefined) this.meshId ||= attachment(ws).mesh;
      // An object that never held a mesh and has no socket left has nothing to sweep.
      if (this.savedMesh() !== undefined || ws !== undefined) {
        const now = Date.now();
        if (this.savedMesh() !== undefined) this.trackIdle();
        const expired = typeof this.idleSince === "number" && this.idleSince + this.config().idleMeshDays! * DAY <= now;
        const swept = this.event((relay) => {
          if (expired) return this.expire(relay);
          this.sweepStale(relay, now);
          relay.tick(now);
        });
        // What is due stays due after a sweep that failed, so the next one waits a while.
        if (!swept) return this.ctx.storage.setAlarm(now + HEARTBEAT_MS);
      }
      await this.settle(true);
    });
  }

  /**
   * A CI sender's request the Worker has checked (SPEC section 18): the body parsed again (cheap,
   * and the object takes nothing on trust but the Worker's own header), then the relay, in turn
   * with every other event.
   */
  private async ciRequest(mesh: string, source: string, header: string, text: string): Promise<Response> {
    let a!: CiAnswer;
    await this.serial(async () => {
      this.meshId ||= mesh;
      // The Worker parsed this same body before it asked the object.
      const req = (parseCiRequest(text) as { value: CiRequest }).value;
      const github = JSON.parse(header) as GithubSeen | null;
      const taken = this.event((relay) => void (a = relay.ci(req, { source, ...(github === null ? {} : { github }) })));
      if (!taken) a = { status: 503, body: { t: "error", code: "unavailable", message: "the relay could not take the notice; try again later" } };
      await this.settle();
    });
    return json(a.status, a.body, { "content-type": "application/json", ...(a.retryAfter === undefined ? {} : { "retry-after": String(a.retryAfter) }) });
  }

  /**
   * Runs one event of the mesh (a frame, a close, a sweep, a CI request), which must not await. The
   * runtime makes one commit of writes with no await between them, but a thrown error takes back none
   * of those already made, and what was sent before it still leaves. So the event is a transaction,
   * and its sends, closes and logs wait until it is through. One that fails is logged, changes nothing
   * and sends nothing; the relay is then built anew, since its memory may be ahead of SQLite. Returns
   * whether it was committed.
   */
  private event(run: (relay: MeshRelay) => void): boolean {
    this.config();
    this.after = [];
    this.undo = [];
    try {
      // Built before the transaction: what that writes (a repair, sessions whose socket is gone) is whole by itself.
      const relay = this.relay();
      this.db.transaction(() => {
        run(relay);
        this.persistIfCreated();
      });
    } catch (err) {
      for (const back of this.undo.reverse()) back();
      this.relayInstance = undefined;
      this.saved = undefined;
      console.error(JSON.stringify({ event: "failed", mesh: this.meshId, error: (err as Error).message }));
      return false;
    }
    for (const act of this.after) act();
    return true;
  }

  // ---- the relay ----

  /** The answer `allowSource` gives for the frame being handled, decided before the relay runs. */
  private allowed = false;
  /** The answer `admitMesh` gives: whether the registry counted this create (decided before it runs). */
  private admitted = false;

  /**
   * The configuration, read once per wake. Throws when the Worker environment has no valid
   * `WIM_RELAY_URLS`: the relay refuses to run without it.
   */
  private config(): CfRelayConfig {
    if (this.settings === undefined) {
      this.settings = relayConfig(this.env);
      if (this.settings.problem !== undefined) console.error(JSON.stringify({ event: "config", error: this.settings.problem, create: "refused" }));
    }
    return this.settings;
  }

  /**
   * The relay, built on first use after construction (so once per wake), again after a `create`
   * moved the mesh into SQLite, and after an event that failed.
   */
  private relay(): MeshRelay {
    if (this.relayInstance === undefined) {
      const config = this.config();
      const saved = this.savedMesh();
      // A persisted mesh brings its schema up to date on every wake, as relay-node does at start.
      if (saved !== undefined) {
        migrate(this.db);
        this.repairOnce();
      }
      // Without a saved mesh, the event's dial or socket attachment named the mesh.
      this.meshId = saved ?? this.meshId;
      this.memory = saved === undefined ? new MemoryStore() : undefined;
      const meshId = this.meshId;
      this.relayInstance = new MeshRelay(
        { meshId, relayUrls: config.relayUrls, createKey: config.createKey, createRefused: config.createRefused, limits: config.limits, ci: config.ci === true },
        {
          store: this.memory ?? new SqlStore(this.db, meshId),
          now: () => Date.now(),
          // Every live socket with its attachment, so the new instance's reconcile keeps their
          // sessions online.
          connections: () => this.ctx.getWebSockets().map((ws) => this.conn(ws)),
          getState: (c) => attachment((c as SocketConn).ws).state,
          setState: (c, state) => {
            const ws = (c as SocketConn).ws;
            const was = attachment(ws);
            this.undo.push(() => ws.serializeAttachment(was));
            ws.serializeAttachment({ ...was, state } satisfies Attachment);
          },
          log: (event, fields) => void this.after.push(() => console.log(JSON.stringify({ event, mesh: meshId, ...fields }))),
          allowSource: () => this.allowed,
          admitMesh: () => this.admitted,
          deleteMesh: () => this.deleteRows(),
          rdvPut: (put, answer) => {
            const stub = this.env.RDV.get(this.env.RDV.idFromName(RDV_NAME));
            const done = (outcome: RdvOutcome): void => void this.event(() => answer(outcome));
            // A store that cannot be reached is answered too, so the client falls back at once.
            this.after.push(() => void (this.rdvPending = stub.put(put).then(done, () => done("unavailable"))));
          },
        },
      );
    }
    return this.relayInstance;
  }

  /**
   * The mesh this object holds in SQLite, or undefined when it holds none: no tables yet, or the
   * tables and `cf_host` row an earlier version wrote on every dial, with no roster behind them.
   */
  private savedMesh(): string | undefined {
    if (this.saved !== undefined) return this.saved;
    const tables = this.db.one("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('cf_host', 'rosters')")!;
    if (tables["n"] !== 2) return undefined;
    const row = this.db.one("SELECT h.v AS mesh FROM cf_host h JOIN rosters r ON r.mesh = h.v AND r.seq = 1 WHERE h.k = 'mesh'");
    this.saved = row === undefined ? undefined : String(row["mesh"]);
    return this.saved;
  }

  /**
   * Puts right, once per mesh, what an event that failed halfway left behind before each was a
   * transaction. A row in `cf_host` says it is done, so a wake reads one row for it.
   */
  private repairOnce(): void {
    if (this.db.one("SELECT 1 AS done FROM cf_host WHERE k = 'repaired'") !== undefined) return;
    let rows = 0;
    this.db.transaction(() => {
      rows = repair(this.db, Date.now());
      this.db.exec("INSERT INTO cf_host (k, v) VALUES ('repaired', '1')");
    });
    if (rows > 0) console.log(JSON.stringify({ event: "repaired", mesh: this.meshId, rows }));
  }

  /**
   * After a frame: if it created the mesh, writes relay-core's schema, the `cf_host` row (so a
   * later wake with no request knows the mesh id) and the genesis roster to SQLite, and drops the
   * in-memory relay so the next event builds one over SQLite. The in-memory store holds nothing
   * else: relay-core writes nothing for a mesh before it exists.
   */
  private persistIfCreated(): void {
    if (this.memory === undefined || this.memory.rosterHead() === 0) return;
    migrate(this.db);
    this.db.exec("CREATE TABLE IF NOT EXISTS cf_host (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
    this.db.exec("INSERT INTO cf_host (k, v) VALUES ('mesh', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v", this.meshId);
    new SqlStore(this.db, this.meshId).insertRoster(this.memory.getRoster(1)!);
    this.saved = this.meshId;
    this.memory = undefined;
    this.relayInstance = undefined;
  }

  /**
   * Before the relay handles a frame, decides what it will ask the host. For a pre-auth frame the
   * relay counts against the source limit (a well-formed `create`, `join` or recovery `auth`), it
   * spends a token in the source's limiter object (`allowed`). For an allowed `create` that may
   * make a mesh here, it then reserves a place in the registry's mesh count (`admitted`), the one
   * registry call a create makes. The place has an id, kept here in `cf_host` before the registry
   * knows it, so that `finish` gives it back whenever no mesh came of it.
   */
  private async precheck(ws: WebSocket, text: string): Promise<void> {
    this.allowed = false;
    this.admitted = false;
    const st = attachment(ws).state;
    if (st.phase !== "pre" || !fitsUtf8(text, LIMITS.preAuthFrameBytes)) return;
    const parsed = parseClientFrame(text, { preAuth: true });
    // A recovery `auth` has its own shape, so the frame parse fails on it (as in relay-core).
    const counted = parsed.ok ? parsed.value.t !== "auth" : parseRecoverAuthFrame(text).ok;
    if (!counted) return;
    const limiter = this.env.SOURCES.get(this.env.SOURCES.idFromName(st.source));
    this.allowed = await limiter.take();
    if (!this.allowed || !parsed.ok || parsed.value.t !== "create" || this.savedMesh() !== undefined || this.config().createRefused !== undefined) return;
    await this.ctx.storage.setAlarm(Date.now() + HEARTBEAT_MS);
    const id = crypto.randomUUID();
    this.db.exec("CREATE TABLE IF NOT EXISTS cf_host (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
    this.db.exec("INSERT INTO cf_host (k, v) VALUES ('place', ?)", id);
    this.admitted = await this.registry().reserve(this.config().maxMeshes ?? null, id);
  }

  private registry() {
    return this.env.REGISTRY.get(this.env.REGISTRY.idFromName(REGISTRY_NAME));
  }

  // ---- idle meshes and dead sockets ----

  /**
   * Records, for idle expiry, when the mesh lost its last session (a `cf_host` row `idle`), or
   * that it is in use again. Writes only when that changes.
   */
  private trackIdle(): void {
    const relay = this.relay();
    if (this.config().idleMeshDays === undefined) return;
    if (this.idleSince === undefined) {
      const row = this.db.one("SELECT v FROM cf_host WHERE k = 'idle'");
      this.idleSince = row === undefined ? null : Number(row["v"]);
    }
    const active = relay.active();
    if (active && this.idleSince !== null) {
      this.db.exec("DELETE FROM cf_host WHERE k = 'idle'");
      this.idleSince = null;
    } else if (!active && this.idleSince === null) {
      const now = Date.now();
      this.db.exec("INSERT INTO cf_host (k, v) VALUES ('idle', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v", String(now));
      this.idleSince = now;
    }
  }

  /**
   * Deletes a mesh no session has used for `WIM_IDLE_MESH_DAYS`: closes any socket still before
   * auth on it, and deletes its rows.
   */
  private expire(relay: MeshRelay): void {
    for (const ws of this.ctx.getWebSockets()) {
      relay.onClose(this.conn(ws));
      this.conn(ws).close(CLOSE.goingAway, "mesh expired");
    }
    this.deleteRows();
    this.after.push(() => console.log(JSON.stringify({ event: "expired", mesh: this.meshId, idleMeshDays: this.config().idleMeshDays })));
  }

  /**
   * In the event of an idle expiry or an admin's `mesh.delete`: deletes every row of the mesh, so it is
   * gone with the commit, before anyone is told. The id of its place stays in `cf_host`, for `finish`.
   */
  private deleteRows(): void {
    dropMesh(this.db, this.meshId);
    this.db.exec("DELETE FROM cf_host WHERE k <> 'place'");
    this.db.exec("INSERT INTO cf_host (k, v) VALUES ('place', ?) ON CONFLICT (k) DO NOTHING", UNPLACED + crypto.randomUUID());
    this.after.push(() => {
      this.relayInstance = undefined;
      this.saved = undefined;
      this.idleSince = undefined;
    });
  }

  /**
   * After a deletion, or a create that made no mesh: gives the place in the mesh count back and clears
   * the storage, and with it, last, the row that says it is still to do. When it fails or the object
   * stops, the alarm or the next event does it again; the registry counts each place once, by its id.
   */
  private async finish(): Promise<void> {
    if (this.savedMesh() !== undefined || this.db.one("SELECT 1 AS n FROM sqlite_master WHERE type = 'table' AND name = 'cf_host'") === undefined) return;
    const row = this.db.one("SELECT v FROM cf_host WHERE k = 'place'");
    if (row === undefined) return;
    await this.ctx.storage.setAlarm(Date.now() + HEARTBEAT_MS);
    await this.registry().release(String(row["v"]));
    await this.ctx.storage.deleteAll();
  }

  /**
   * Closes authenticated sockets that sent nothing for `STALE_MS`: no frame the object saw,
   * before its last wake or since, and no ping the runtime answered for it.
   */
  private sweepStale(relay: MeshRelay, now: number): void {
    for (const ws of this.ctx.getWebSockets()) {
      const at = attachment(ws);
      if (at.state.phase === "pre" || at.state.phase === "closed") continue;
      if (at.seen === undefined) ws.serializeAttachment({ ...at, seen: now } satisfies Attachment);
      const pinged = this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? 0;
      if (now - Math.max(at.seen ?? now, pinged) <= STALE_MS) continue;
      this.conn(ws).close(CLOSE.goingAway, "no keepalive");
      relay.onClose(this.conn(ws));
    }
  }

  private conn(ws: WebSocket): SocketConn {
    let conn = this.conns.get(ws);
    if (conn === undefined) {
      conn = {
        id: attachment(ws).id,
        ws,
        send: (text) => void this.after.push(() => quietly(() => ws.send(text))),
        close: (code, reason) => void this.after.push(() => quietly(() => ws.close(code, reason))),
      };
      this.conns.set(ws, conn);
    }
    return conn;
  }

  private serial(fn: () => Promise<void>): Promise<void> {
    const run = this.queue.then(async () => {
      await this.finish();
      await fn();
    });
    // A failed event must not block the ones after it; the failure still reaches its caller.
    this.queue = run.catch(() => undefined);
    return run;
  }

  // ---- storage and the alarm ----

  /**
   * After every event: a mesh it deleted is cleared away; an object that never held a mesh and has no live socket left deletes all
   * of its storage (any alarm, and the tables an earlier version wrote on every dial); otherwise
   * the alarm is armed.
   */
  private async settle(exact = false): Promise<void> {
    await this.finish();
    if (this.savedMesh() === undefined) {
      if (this.ctx.getWebSockets().every((ws) => attachment(ws).state.phase === "closed")) return this.ctx.storage.deleteAll();
    } else this.trackIdle();
    await this.arm(exact);
  }

  /**
   * Arms the alarm for the next thing due: a pre-auth deadline on an open socket, a store expiry,
   * or the heartbeat while any socket is open. After an event it only ever moves the alarm
   * earlier (cheap, and an early alarm just finds less to do); after the alarm itself (`exact`)
   * it sets the precise next time. Nothing pending leaves no alarm: a running alarm is cleared by
   * the runtime once it returns.
   */
  private async arm(exact: boolean): Promise<void> {
    const now = Date.now();
    const relay = this.relay();
    // Only a persisted mesh has store expiries; the in-memory store of one that does not exist is empty.
    let due = (this.savedMesh() === undefined ? undefined : nextStoreDue(this.db, this.meshId, relay.limits)) ?? Infinity;
    if (typeof this.idleSince === "number") due = Math.min(due, this.idleSince + this.config().idleMeshDays! * DAY);
    const sockets = this.ctx.getWebSockets();
    if (sockets.length > 0) due = Math.min(due, now + HEARTBEAT_MS);
    for (const ws of sockets) {
      const st = attachment(ws).state;
      if (st.phase === "pre") due = Math.min(due, st.deadline);
    }
    // Nothing pending: the alarm that just ran is already cleared, and an older one is harmless.
    if (due === Infinity) return;
    due = Math.max(due, now + MIN_ALARM_MS);
    const current = await this.ctx.storage.getAlarm();
    if (exact || current === null || due < current) await this.ctx.storage.setAlarm(due);
  }
}

/** A socket that ended meanwhile takes nothing more; the runtime reports its close as an event. */
function quietly(act: () => void): void {
  try {
    act();
  } catch {
    // Not the other sockets' concern.
  }
}

function attachment(ws: WebSocket): Attachment {
  return ws.deserializeAttachment() as Attachment;
}
