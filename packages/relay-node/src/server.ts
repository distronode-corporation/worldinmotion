// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { randomUUID } from "node:crypto";
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { Duplex } from "node:stream";
import { networkInterfaces } from "node:os";
import type { DatabaseSync } from "node:sqlite";
import { b64u, CLOSE, isRelayUrl, JwksCache, LIMITS, randomBytes, type JwksFetch } from "@worldinmotion/protocol";
import {
  CI_NOT_FOUND,
  ciPrecheck,
  dropMesh,
  healthz,
  isInfoPath,
  meshCount,
  MeshRelay,
  migrate,
  parseCiPath,
  parseDialPath,
  parseRdvPath,
  RDV_HEADERS,
  relayInfo,
  repair,
  Rendezvous,
  sourceKey,
  SqlStore,
  type CiAnswer,
  type Conn,
  type ConnState,
  type Limits,
  type SqlDb,
} from "@worldinmotion/relay-core";
import { WebSocketServer, type WebSocket } from "ws";
import { lanAddress, lanCert } from "./tls.ts";

export type StartConfig = {
  /** SQLite database path; one database holds every mesh. */
  db: string;
  /** Port to listen on (0 picks a free one). */
  port: number;
  /** Address to bind. Default 127.0.0.1, or the LAN address in LAN mode. */
  host?: string;
  /**
   * The exact public base URLs clients use. Default: `ws://<host>:<port>` for a loopback host, or
   * `wss://<host>:<port>` in LAN mode. A relay behind a TLS proxy must set them.
   */
  relayUrls?: string[];
  /** When set, `create` must carry this operator key. */
  createKey?: string;
  /**
   * When set, every `create` is refused with this message. Without it or `createKey`, anyone may
   * create a mesh: that is the default here, for embedding and tests, but the `wim-relay` command
   * (`configFromEnv`) opens creation only when `WIM_OPEN_CREATE=1` says so.
   */
  createRefused?: string;
  /**
   * A configuration problem (no secret in it). The relay logs it at start and `/healthz` answers
   * 503 with it; the relay still serves the meshes it holds.
   */
  problem?: string;
  /** The most meshes this relay holds; a `create` past it is refused with `full`. Default: no cap. */
  maxMeshes?: number;
  /**
   * Days a mesh may go without an authenticated session before the relay deletes it, with all of
   * its state. Default: never.
   */
  idleMeshDays?: number;
  /** One line about the service for `/v1/info`. */
  offer?: string;
  /** Take CI senders (SPEC section 18, `WIM_CI=1`). Off by default. */
  ci?: boolean;
  /** How GitHub's JWKS is fetched for CI tokens. Default `fetchJwks`; tests pass their own. */
  jwksFetch?: JwksFetch;
  /** Read the client address from the last `X-Forwarded-For` entry (only behind a proxy you run). */
  trustProxy?: boolean;
  /** Serve wss with a self-signed certificate kept next to the database, for peers on a LAN. */
  lan?: boolean;
  limits?: Partial<Limits>;
  /** How often expiry sweeps run. Default 1 second. */
  tickMs?: number;
  /** How often idle sockets are pinged; one that missed the last ping is dropped. Default 30 seconds. */
  heartbeatMs?: number;
  /** Where log lines go. Default console.log. */
  log?: (line: string) => void;
};

export type RunningRelay = {
  port: number;
  relayUrls: string[];
  /** In LAN mode, the certificate's SPKI pin for invites (`tls`). */
  pin: string | undefined;
  /**
   * How many meshes this process holds in memory: each mesh that exists and was used since start,
   * plus each dialled mesh id that still has a socket open. A mesh id that was only dialled is
   * dropped with its last socket.
   */
  loadedMeshes(): number;
  close(): Promise<void>;
};

/** `preAuth`: true until the socket authenticates or recovers, or is gone; it holds one of its source's places till then. */
type Socket = { conn: Conn; ws: WebSocket; state: ConnState | undefined; alive: boolean; source: string; preAuth: boolean };
/**
 * `relay`: built by the mesh's first event, and again after one that failed (see `event`). `idle`:
 * whether the idle table holds a row for this mesh, once known (idle expiry only).
 */
type Mesh = { relay?: MeshRelay | undefined; sockets: Map<string, Socket>; idle?: boolean | undefined };

const MINUTE = 60_000;
const DAY = 86_400_000;
const KiB = 1024;
const MiB = 1024 * KiB;

/**
 * Bytes one socket may leave unread, and frames it may have waiting, before the relay acts. The
 * limits are looked at before each write, so one more frame always fits.
 */
export const BACKLOG = {
  /** Before auth: past this the socket is dropped. Only short answers and one `joined` page go out then. */
  preAuthBytes: 64 * KiB,
  /** After auth: while more than this is unread, the client's next frames wait, so answers do not pile up. */
  answerBytes: MiB,
  /** Frames that wait so, each counted `heldFrameBytes` over its bytes: past this the socket is dropped. */
  heldBytes: 4 * MiB,
  heldFrameBytes: 4 * KiB,
  /**
   * After auth, everything unread: past this the socket is dropped. A client that reads slowly can
   * have a full queue on the way at once, 50 messages of up to 1 MiB. Its other answers wait at
   * `answerBytes`, and one of them, a page of room history included, is about 1 MiB at most. The
   * rest is room for what the relay sends unasked meanwhile.
   */
  maxBytes: 128 * MiB,
} as const;

/** The largest piece Node reads from a socket at once. */
const SOCKET_READ_BYTES = 64 * KiB;
/** A client's ping or pong on the wire: two bytes of header and four of mask before its data. */
const CONTROL_HEADER_BYTES = 6;
/** What `ws` reports for a socket that ended without the client's close frame. */
const ABNORMAL_CLOSURE = 1006;
const ignore = (): void => undefined;

const STATUS_TEXT = { 400: "Bad Request", 404: "Not Found", 429: "Too Many Requests" } as const;

/**
 * Ends a raw socket with an HTTP error and a JSON body, instead of a WebSocket handshake. Once the
 * answer is written the socket is destroyed: `end` closes only this side, and nothing else would
 * end a socket whose client keeps its own side open.
 */
function refuseUpgrade(socket: Duplex, status: keyof typeof STATUS_TEXT, error: string, retryAfter?: number): void {
  const body = JSON.stringify({ error });
  const retry = retryAfter === undefined ? "" : `Retry-After: ${retryAfter}\r\n`;
  socket.once("finish", () => socket.destroy());
  socket.end(`HTTP/1.1 ${status} ${STATUS_TEXT[status]}\r\nContent-Type: application/json\r\nConnection: close\r\n${retry}Content-Length: ${body.length}\r\n\r\n${body}`);
}

/**
 * Fetches a JWKS: no redirects, 5 seconds at most. Only ever called with an issuer's fixed URL
 * (`JWKS_URLS`), never one taken from a request.
 */
export const fetchJwks: JwksFetch = (url) => fetch(url, { redirect: "error", signal: AbortSignal.timeout(5000) });

/** Reads a request body of at most `max` bytes; undefined when it is longer (the rest is not read). */
function readBody(req: IncomingMessage, max: number): Promise<string | undefined> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > max) {
        req.removeAllListeners("data");
        req.resume();
        resolve(undefined);
      } else chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

/** Stored meshes not held in memory that one tick sweeps (see `sweepStored`). */
export const STORED_SWEEP_MESHES = 8;

/** node:sqlite behind the relay's minimal SQL surface. */
export function sqlDb(db: DatabaseSync): SqlDb {
  return {
    exec: (sql, ...params) => void db.prepare(sql).run(...params),
    all: (sql, ...params) => db.prepare(sql).all(...params) as ReturnType<SqlDb["all"]>,
    one: (sql, ...params) => db.prepare(sql).get(...params) as ReturnType<SqlDb["one"]>,
    transaction: (fn) => {
      db.exec("BEGIN");
      try {
        fn();
        db.exec("COMMIT");
      } catch (err) {
        // A full or broken disk can end the transaction by itself.
        if (db.isTransaction) db.exec("ROLLBACK");
        throw err;
      }
    },
  };
}

/**
 * The path of a request target, or "" for one the URL parser refuses (`//` reads as a host-less
 * authority and throws), which every route then answers as not found rather than crashing.
 */
export function pathOf(target: string): string {
  try {
    return new URL(target, "http://relay").pathname;
  } catch {
    return "";
  }
}

/** The parts of `process` that `runUntilSignal` uses, so a test can pass its own. */
export type SignalTarget = {
  once(signal: "SIGINT" | "SIGTERM", listener: () => void): unknown;
  exit(code: number): unknown;
  on?(event: "uncaughtException" | "unhandledRejection", listener: (err: unknown) => void): unknown;
};

/**
 * Closes the relay cleanly (sessions offline, database closed) on SIGINT or SIGTERM, then exits.
 *
 * Also installs a last-resort guard: an unexpected error anywhere in the process must not take the
 * relay down and with it every mesh it serves. Each frame is validated without throwing (the
 * protocol's `safeParse` turns even a hostile value into an ordinary failure), so this guard should
 * never fire; if a future bug throws outside a handler, the relay logs it to stderr and keeps
 * serving rather than exiting, which is Node's behaviour once an `uncaughtException` listener is
 * attached.
 */
export function runUntilSignal(relay: RunningRelay, proc: SignalTarget): void {
  const stop = () => void relay.close().then(() => proc.exit(0));
  proc.once("SIGINT", stop);
  proc.once("SIGTERM", stop);
  const onError = (what: string) => (err: unknown) =>
    console.error(JSON.stringify({ event: what, error: err instanceof Error ? err.message : String(err) }));
  proc.on?.("uncaughtException", onError("uncaught"));
  proc.on?.("unhandledRejection", onError("unhandled_rejection"));
}

/** Starts a relay serving many meshes from one database. Resolves once it is listening. */
export async function start(config: StartConfig): Promise<RunningRelay> {
  const log = config.log ?? console.log;
  const lan = config.lan === true;
  const host = config.host ?? (lan ? lanAddress(networkInterfaces()) : "127.0.0.1");
  for (const url of config.relayUrls ?? []) {
    if (!isRelayUrl(url)) throw new Error(`invalid relay URL: ${url}`);
    if (lan && !url.startsWith("wss://")) throw new Error("LAN mode serves wss only; every relay URL must be wss://");
  }
  if (config.relayUrls === undefined && !lan && !isRelayUrl(`ws://${host}`)) {
    throw new Error("set relayUrls (WIM_RELAY_URLS) for a relay that is not on loopback");
  }
  if (lan && config.db === ":memory:") throw new Error("LAN mode keeps its TLS key next to the database, so it needs a database file");

  // Loaded here rather than imported at the top: the wim client bundles this server for `wim
  // test`, and a top-level import would load node:sqlite (an experimental warning on some Node
  // versions) on every wim command.
  const raw = new (process.getBuiltinModule("node:sqlite").DatabaseSync)(config.db);
  raw.exec("PRAGMA journal_mode = WAL");
  const db = sqlDb(raw);
  migrate(db);
  const repaired = repair(db, Date.now());
  if (repaired > 0) log(JSON.stringify({ event: "repaired", rows: repaired }));
  // The secret source keys are made under: random, made on the first start, kept with the
  // database so the keys (and the limits stored under them) stay the same across restarts.
  db.exec("CREATE TABLE IF NOT EXISTS relay_node_secret (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
  db.exec("INSERT INTO relay_node_secret (k, v) VALUES ('source', ?) ON CONFLICT (k) DO NOTHING", b64u.encode(randomBytes(32)));
  const sourceSecret = b64u.decode(String(db.one("SELECT v FROM relay_node_secret WHERE k = 'source'")!["v"]));

  // LAN mode never falls back to plain ws: without a certificate it does not start.
  const tls = lan ? lanCert(config.db, [host, "localhost"], new Date()) : undefined;
  const server: Server = tls ? createHttpsServer({ key: tls.key, cert: tls.cert }) : createHttpServer();
  const health = healthz(config.problem);
  const info = relayInfo({ ...config, limits: config.limits ?? {} });
  // Short invite codes' boxes (SPEC section 5), for every mesh this process serves.
  const rendezvous = new Rendezvous(db, config.limits ?? {});
  const sourceOf = (req: IncomingMessage): string => {
    const forwarded = config.trustProxy === true ? req.headers["x-forwarded-for"] : undefined;
    // The last entry is the one the trusted proxy appended; earlier ones are the client's word.
    // A connection that was reset already has no address left; those share one budget.
    const addr = typeof forwarded === "string" ? forwarded.split(",").at(-1)!.trim() : (req.socket.remoteAddress ?? "");
    return sourceKey(addr, sourceSecret);
  };
  // CI senders' token keys (SPEC section 18): GitHub's JWKS, from its fixed URL only.
  const ciKeys = new JwksCache({ fetch: config.jwksFetch ?? fetchJwks, now: () => Date.now(), ttlMs: LIMITS.jwksRelayTtlMs });
  const answerCi = (res: ServerResponse, a: CiAnswer): void => {
    res.writeHead(a.status, { "content-type": "application/json", ...(a.retryAfter === undefined ? {} : { "retry-after": String(a.retryAfter) }) });
    res.end(JSON.stringify(a.body));
  };
  /**
   * `POST <prefix>/v1/<mesh>/ci`: the per-source dial budget first (before the body is read), then
   * the size, the parse and a GitHub token's check outside any mesh, then the mesh's relay.
   */
  const ciRequest = async (req: IncomingMessage, res: ServerResponse, meshId: string): Promise<void> => {
    const source = sourceOf(req);
    const wait = spendDial(source, Date.now());
    if (wait > 0) return answerCi(res, { status: 429, body: { t: "error", code: "limited", message: "too many requests from this address; try again later" }, retryAfter: wait });
    if (config.ci !== true) return answerCi(res, CI_NOT_FOUND);
    const text = await readBody(req, LIMITS.ciRequestBytes);
    if (text === undefined) return answerCi(res, { status: 413, body: { t: "error", code: "too_large", message: "the request is over 32 KiB" } });
    const pre = await ciPrecheck(text, { enabled: true, keys: (iss, kid) => ciKeys.key(iss, kid), now: Date.now() });
    if (!pre.ok) return answerCi(res, pre.answer);
    const mesh = meshFor(meshId);
    let answer!: CiAnswer;
    const taken = event(meshId, mesh, (r) => void (answer = r.ci(pre.req, { source, ...(pre.github === undefined ? {} : { github: pre.github }) })));
    // What the relay answered counts only once it is committed.
    answerCi(res, taken ? answer : { status: 503, body: { t: "error", code: "unavailable", message: "the relay could not take the notice; try again later" } });
    dropUnused(meshId, mesh);
  };
  server.on("request", (req, res) => {
    const get = req.method === "GET";
    const path = pathOf(req.url!);
    const ci = req.method === "POST" ? parseCiPath(path) : undefined;
    if (ci !== undefined) {
      if (!ci.ok) return answerCi(res, { status: 400, body: { t: "error", code: "malformed", message: ci.error } });
      void ciRequest(req, res, ci.meshId);
      return;
    }
    const rdv = get ? parseRdvPath(path) : undefined;
    if (rdv !== undefined) {
      const answer = rdv.ok ? rendezvous.get(rdv.rdv, sourceOf(req), Date.now()) : { status: rdv.status, body: { error: rdv.error } };
      res.writeHead(answer.status, RDV_HEADERS);
      res.end(JSON.stringify(answer.body));
      return;
    }
    const answer =
      get && req.url === "/healthz"
        ? health
        : get && isInfoPath(path)
          ? { status: 200, body: info }
          : { status: 404, body: { error: "not found" } };
    res.writeHead(answer.status, { "content-type": "application/json" });
    res.end(JSON.stringify(answer.body));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, host, () => resolve());
  });
  const port = (server.address() as { port: number }).port;
  const relayUrls = config.relayUrls ?? [`${lan ? "wss" : "ws"}://${host}:${port}`];

  const meshes = new Map<string, Mesh>();

  // Idle expiry: a row per existing mesh with no authenticated session, holding since when. The
  // table is keyed by mesh, so `dropMesh` deletes a mesh's row with the rest of its state. Meshes
  // the database already holds start their idle time now.
  const idleDays = config.idleMeshDays;
  if (idleDays !== undefined) {
    db.exec("CREATE TABLE IF NOT EXISTS relay_node_idle (mesh TEXT PRIMARY KEY, since INTEGER NOT NULL)");
    db.exec("INSERT INTO relay_node_idle (mesh, since) SELECT mesh, ? FROM rosters WHERE seq = 1 ON CONFLICT (mesh) DO NOTHING", Date.now());
  }
  /** At the end of an event: records when an existing mesh became idle, or that it is in use again. */
  const track = (id: string, mesh: Mesh, relay: MeshRelay): void => {
    if (idleDays === undefined || !relay.exists()) return;
    const idle = !relay.active();
    if (mesh.idle === idle) return;
    if (idle) db.exec("INSERT INTO relay_node_idle (mesh, since) VALUES (?, ?) ON CONFLICT (mesh) DO NOTHING", id, Date.now());
    else db.exec("DELETE FROM relay_node_idle WHERE mesh = ?", id);
    mesh.idle = idle;
  };
  /**
   * Lets go of every socket of a mesh that is deleted or shut down: they leave the mesh's map, and a
   * frame, a waiting request or a close event of theirs is handed to nothing from here on. Each still
   * gives its place before auth back when it is gone.
   */
  const letGo = (sockets: Map<string, Socket>): void => {
    for (const s of sockets.values()) {
      s.ws.removeAllListeners("message");
      s.ws.removeAllListeners("close");
    }
    sockets.clear();
  };
  /** Deletes every mesh idle for longer than `idleDays`; any socket still on it is before auth. */
  const expireIdle = (days: number, now: number): void => {
    for (const row of db.all("SELECT mesh FROM relay_node_idle WHERE since <= ?", now - days * DAY)) {
      const id = String(row["mesh"]);
      db.transaction(() => dropMesh(db, id));
      const mesh = meshes.get(id);
      if (mesh !== undefined) {
        for (const s of mesh.sockets.values()) s.ws.close(CLOSE.goingAway, "mesh expired");
        letGo(mesh.sockets);
        meshes.delete(id);
      }
      log(JSON.stringify({ event: "expired", mesh: id, idleDays: days }));
    }
  };

  // One create and join budget per address across every mesh this process serves (a new mesh
  // id is a new relay instance, so a per-mesh limit would not stop a flood of creates).
  const HOUR = 3_600_000;
  const perHour = config.limits?.createJoinPerSourcePerHour ?? LIMITS.createJoinPerSourcePerHour;
  const sources = new Map<string, { tokens: number; at: number }>();
  const allowSource = (source: string, now: number): boolean => {
    const b = sources.get(source);
    const tokens = b === undefined ? perHour : Math.min(perHour, b.tokens + ((now - b.at) * perHour) / HOUR);
    if (tokens < 1) return false;
    sources.set(source, { tokens: tokens - 1, at: now });
    return true;
  };

  // Before the WebSocket handshake, and so before any mesh state is built: a dial budget per
  // address (a token bucket that refills over a minute) and a cap on its open connections that
  // have not authenticated. A refused dial is an HTTP 429, which a client retries with backoff.
  const dialsPerMinute = config.limits?.dialsPerSourcePerMinute ?? LIMITS.dialsPerSourcePerMinute;
  const preAuthCap = config.limits?.preAuthSocketsPerSource ?? LIMITS.preAuthSocketsPerSource;
  const authDeadlineMs = config.limits?.authDeadlineMs ?? LIMITS.authDeadlineMs;
  const dials = new Map<string, { tokens: number; at: number }>();
  const preAuth = new Map<string, number>();
  /** Spends one from the source's dial budget (dials and CI requests share it): 0, or the seconds to wait. */
  const spendDial = (source: string, now: number): number => {
    const b = dials.get(source);
    const tokens = b === undefined ? dialsPerMinute : Math.min(dialsPerMinute, b.tokens + ((now - b.at) * dialsPerMinute) / MINUTE);
    if (tokens < 1) return Math.ceil(((1 - tokens) * MINUTE) / dialsPerMinute / 1000);
    dials.set(source, { tokens: tokens - 1, at: now });
    return 0;
  };
  /** Counts a dial and takes a place before auth: 0, or the seconds to wait when refused. */
  const admitDial = (source: string, now: number): number => {
    const open = preAuth.get(source) ?? 0;
    if (open >= preAuthCap) return Math.ceil(authDeadlineMs / 1000);
    const wait = spendDial(source, now);
    if (wait === 0) preAuth.set(source, open + 1);
    return wait;
  };
  /** Gives a place before auth back to its source. */
  const freePlace = (source: string): void => {
    const open = preAuth.get(source)! - 1;
    if (open === 0) preAuth.delete(source);
    else preAuth.set(source, open);
  };
  /**
   * A socket that authenticated or recovered no longer holds a place, nor does one that is gone. One
   * the relay only asked to close still does: it stays open until the client answers or time runs out.
   */
  const endPreAuth = (s: Socket): void => {
    if (!s.preAuth) return;
    s.preAuth = false;
    freePlace(s.source);
  };

  // Before auth a socket may send one frame of `preAuthFrameBytes`. `maxPayload` cannot say so (it is
  // set for the socket's whole life), so its bytes are counted as they arrive: see `count` below.
  const preAuthBytes = (config.limits?.preAuthFrameBytes ?? LIMITS.preAuthFrameBytes) + SOCKET_READ_BYTES;
  // Its own set of clients is not kept: a socket leaves it by a close listener that `letGo` takes off.
  const wss = new WebSocketServer({ noServer: true, maxPayload: LIMITS.frameBytes, clientTracking: false });

  /** What the event under way has to do once it is committed, and how to undo what it changed in memory. */
  let after: (() => void)[] = [];
  let undo: (() => void)[] = [];
  /**
   * Runs one event of a mesh (a frame, a close, a sweep, a CI request). What it changes in the
   * database is one commit, so a relay that stops in the middle leaves none of it, and what it sends
   * goes out only after that commit, so nobody is told of something a restart forgets. An event that
   * fails is logged, changes nothing and sends nothing; the mesh's relay is then built anew, since
   * its memory may be ahead of the database. Returns whether it was committed.
   */
  const event = (id: string, mesh: Mesh, run: (relay: MeshRelay) => void): boolean => {
    after = [];
    undo = [];
    try {
      db.transaction(() => {
        const relay = (mesh.relay ??= relayFor(id, mesh.sockets));
        run(relay);
        track(id, mesh, relay);
      });
    } catch (err) {
      for (const back of undo.reverse()) back();
      mesh.relay = undefined;
      mesh.idle = undefined;
      log(JSON.stringify({ event: "failed", mesh: id, error: (err as Error).message }));
      return false;
    }
    for (const act of after) act();
    return true;
  };

  // The mesh id is valid (parseDialPath checked it) and so are the relay URLs (checked above), so
  // the MeshRelay constructor has nothing left to refuse.
  const relayFor = (id: string, sockets: Map<string, Socket>): MeshRelay =>
    new MeshRelay(
      { meshId: id, relayUrls, createKey: config.createKey, createRefused: config.createRefused, limits: config.limits, ci: config.ci === true },
      {
        store: new SqlStore(db, id),
        now: () => Date.now(),
        connections: () => [...sockets.values()].map((s) => s.conn),
        getState: (c) => sockets.get(c.id)?.state,
        setState: (c, st) => {
          const s = sockets.get(c.id)!;
          const was = s.state;
          undo.push(() => void (s.state = was));
          s.state = st;
          if (st.phase === "authed" || st.phase === "recover") after.push(() => endPreAuth(s));
        },
        log: (name, fields) => void after.push(() => log(JSON.stringify({ event: name, mesh: id, ...fields }))),
        allowSource,
        admitMesh: () => config.maxMeshes === undefined || meshCount(db) < config.maxMeshes,
        rdvPut: (put, answer) => answer(rendezvous.put(put, Date.now())),
        deleteMesh: () => deleteMesh(id, sockets),
      },
    );
  /**
   * An admin deleted the mesh (`mesh.delete`): the relay already answered and closed every socket.
   * Every row keyed by the mesh goes, the idle row and the mesh count with them. Once that is
   * committed, a frame or close event that still arrives on one of the sockets is not handed to
   * anything, they stop counting for this mesh and the mesh leaves memory. The relay logs the
   * deletion itself.
   */
  const deleteMesh = (id: string, sockets: Map<string, Socket>): void => {
    dropMesh(db, id);
    after.push(() => {
      letGo(sockets);
      meshes.delete(id);
    });
  };
  const meshFor = (id: string): Mesh => {
    const known = meshes.get(id);
    if (known) return known;
    const mesh: Mesh = { sockets: new Map() };
    meshes.set(id, mesh);
    return mesh;
  };
  /** A mesh id that was only dialled or asked about (never created) leaves nothing behind with its last socket. */
  const dropUnused = (id: string, mesh: Mesh): void => {
    if (mesh.sockets.size === 0 && mesh.relay?.exists() !== true) meshes.delete(id);
  };

  // A mesh is held in memory only once a socket dials it, so a mesh nobody dialled since start
  // would keep its expired queue, history and files until someone did. Each tick also sweeps a
  // few of those stored meshes in turn (by mesh id, wrapping around), through a relay built for
  // that sweep and dropped after it. With the per-mesh history bound, one tick stays short.
  let sweptThrough = "";
  const sweepStored = (now: number): void => {
    const rows = db.all("SELECT mesh FROM rosters WHERE seq = 1 AND mesh > ? ORDER BY mesh LIMIT ?", sweptThrough, STORED_SWEEP_MESHES);
    for (const row of rows) {
      const id = String(row["mesh"]);
      if (!meshes.has(id)) event(id, { sockets: new Map() }, (r) => r.tick(now));
    }
    sweptThrough = rows.length < STORED_SWEEP_MESHES ? "" : String(rows.at(-1)!["mesh"]);
  };

  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    // Node takes its own error listener off an upgraded socket; a reset must not reach the process.
    socket.on("error", ignore);
    const dial = parseDialPath(pathOf(req.url!));
    if (!dial.ok) return refuseUpgrade(socket, dial.status, dial.error);
    const meshId = dial.meshId;
    const source = sourceOf(req);
    const wait = admitDial(source, Date.now());
    if (wait > 0) return refuseUpgrade(socket, 429, "too many connections from this address; try again later", wait);
    // The place is freed with the raw socket, however it ends, unless auth freed it before. A
    // handshake the WebSocket server refuses never reaches the callback, and no mesh state was
    // built for it.
    let entry: Socket | undefined;
    socket.once("close", () => {
      if (entry === undefined) freePlace(source);
      else endPreAuth(entry);
    });
    wss.handleUpgrade(req, socket, head, (ws) => {
      const mesh = meshFor(meshId);
      // Never used before, by an earlier process either: a session may still have the id of its connection to one that crashed.
      const id = randomUUID();
      // Frames that wait until the client has read what is already on its way to it.
      let held: string[] = [];
      let heldBytes = 0;
      // Set once the relay itself ends the socket: nothing that waits or still arrives counts then.
      let ended = false;
      const end = (how: () => void): void => {
        ended = true;
        held = [];
        how();
      };
      const drop = (): void => end(() => ws.terminate());
      // A client whose frame failed is not left waiting for an answer: it reconnects and may send it
      // again. No later frame of its is taken on this socket, or that one would then be out of order.
      const failed = (): void => end(() => ws.close(CLOSE.failed, "relay error"));
      const heldSize = (text: string): number => Buffer.byteLength(text) + BACKLOG.heldFrameBytes;
      // A socket that is destroyed reports it to `ws` a little later.
      const open = (): boolean => ws.readyState === ws.OPEN && !socket.destroyed;
      const room = (): boolean => open() && ws.bufferedAmount <= BACKLOG.answerBytes;
      const handle = (text: string): void => {
        if (!event(meshId, mesh, (r) => r.onMessage(entry!.conn, text))) failed();
      };
      /**
       * Handles waiting frames in order while `more` says so. The mesh's map is the one record of
       * which sockets the relay still knows: a socket leaves it when the relay is told that it
       * closed, and all of them do before their mesh leaves memory.
       */
      const release = (more: () => boolean): void => {
        while (held.length > 0 && mesh.sockets.has(id) && more()) {
          const text = held.shift()!;
          heldBytes -= heldSize(text);
          handle(text);
        }
      };
      // Called after each write, a failed one too: then the socket is not open, or about to close.
      const drain = (err?: Error | null): void => {
        if (!err) release(room);
      };
      const send = (text: string): void => {
        if (!open()) return;
        if (ws.bufferedAmount > (entry!.preAuth ? BACKLOG.preAuthBytes : BACKLOG.maxBytes)) drop();
        else ws.send(text, drain);
      };
      entry = { ws, state: undefined, alive: true, source, preAuth: true, conn: { id, send: (text) => void after.push(() => send(text)), close: (code, reason) => void after.push(() => end(() => ws.close(code, reason))) } };
      mesh.sockets.set(id, entry);
      // Before auth: bytes that have arrived since the last whole message. Put before the WebSocket
      // server's own listener, so a message in this piece starts the count again.
      let unparsed = 0;
      const count = (piece: Buffer): void => {
        if (!entry!.preAuth) socket.off("data", count);
        else if ((unparsed += piece.length) > preAuthBytes) drop();
      };
      socket.prependListener("data", count);
      const control = (data: Buffer): void => void (unparsed -= CONTROL_HEADER_BYTES + data.length);
      // The WebSocket server closes a socket that breaks the protocol; it only reports it here.
      ws.on("error", ignore);
      ws.on("message", (data: Buffer, isBinary: boolean) => {
        unparsed = 0;
        if (ended) return;
        if (isBinary) return end(() => ws.close(CLOSE.textOnly, "text frames only"));
        const text = data.toString("utf8");
        if (held.length === 0 && room()) return handle(text);
        held.push(text);
        heldBytes += heldSize(text);
        if (heldBytes > BACKLOG.heldBytes) drop();
      });
      ws.on("ping", control);
      ws.on("pong", (data: Buffer) => {
        entry!.alive = true;
        control(data);
      });
      ws.on("close", (code: number) => {
        // A client that closed properly had sent these before, its `bye` among them, so they count,
        // though nothing goes back. What waited on a connection that broke is dropped.
        if (code !== ABNORMAL_CLOSURE) release(() => true);
        // One of them can have deleted the mesh.
        if (!mesh.sockets.has(id)) return;
        // When this fails, the next event's relay finds the socket gone and marks its session offline.
        event(meshId, mesh, (r) => r.onClose(entry!.conn));
        mesh.sockets.delete(id);
        dropUnused(meshId, mesh);
      });
      if (!event(meshId, mesh, (r) => r.onOpen(entry!.conn, { source }))) {
        mesh.sockets.delete(id);
        failed();
      }
    });
  });

  const tick = setInterval(() => {
    const now = Date.now();
    // Expired meshes go first, so their sockets are closed as expired rather than swept.
    if (idleDays !== undefined) expireIdle(idleDays, now);
    for (const [id, m] of meshes) event(id, m, (r) => r.tick(now));
    sweepStored(now);
    rendezvous.sweep(now);
    for (const [k, b] of sources) if (b.at <= now - HOUR) sources.delete(k);
    for (const [k, b] of dials) if (b.at <= now - MINUTE) dials.delete(k);
  }, config.tickMs ?? 1000);
  const heartbeat = setInterval(() => {
    for (const m of meshes.values()) {
      for (const s of m.sockets.values()) {
        if (!s.alive) s.ws.terminate();
        else {
          s.alive = false;
          s.ws.ping();
        }
      }
    }
  }, config.heartbeatMs ?? 30_000);

  log(`wim-relay listening on ${relayUrls.join(", ")}`);
  if (config.problem !== undefined) log(`configuration problem: ${config.problem}; creating meshes is refused until it is fixed`);
  else if (config.createRefused !== undefined) log("creating meshes is closed: set WIM_CREATE_KEY, or WIM_OPEN_CREATE=1 to let anyone create one");
  else if (config.createKey !== undefined) log("creating a mesh needs the operator key (WIM_CREATE_KEY)");
  else log("creating meshes is open to anyone");
  if (tls) log(`LAN relay URL: ${relayUrls[0]}\nTLS pin (SPKI SHA-256, for the invite): ${tls.pin}`);

  return {
    port,
    relayUrls,
    pin: tls?.pin,
    loadedMeshes: () => meshes.size,
    close: async () => {
      clearInterval(tick);
      clearInterval(heartbeat);
      // Sessions go offline now, while the database is still open; nothing that comes later is handled.
      for (const [id, m] of meshes) {
        for (const s of m.sockets.values()) {
          event(id, m, (r) => r.onClose(s.conn));
          s.ws.terminate();
        }
        letGo(m.sockets);
      }
      meshes.clear();
      wss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      raw.close();
    },
  };
}
