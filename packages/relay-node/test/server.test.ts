// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { join } from "node:path";
import { request } from "node:http";
import { connect, Socket, type AddressInfo } from "node:net";
import { DatabaseSync } from "node:sqlite";
import {
  admitJoin,
  b64u,
  createGenesisRoster,
  createInvite,
  createJoin,
  generateDeviceKeys,
  leaseKey,
  newShortKey,
  nextRoster,
  openBlob,
  openRdv,
  sealRdv,
  randomBytes,
  rosterRef,
  sealBlob,
  signAuth,
  ulid,
} from "@worldinmotion/protocol";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { hash, LIMITS } from "@worldinmotion/protocol";
import { MeshRelay, migrate, RELAY_VERSION, sourceKey, SqlStore } from "@worldinmotion/relay-core";
import { runUntilSignal, sqlDb, start, type RunningRelay } from "../src/index.ts";
import { BACKLOG, pathOf, STORED_SWEEP_MESHES } from "../src/server.ts";
import { WebSocket, WebSocketServer } from "ws";
import { device, Dial, mesh, relay, running, scratchDir, seal, session, stop } from "./helpers.ts";


describe("relay-node", () => {
  it("creates a mesh and lets two devices exchange messages", async () => {
    const r = await relay();
    const url = r.relayUrls[0]!;
    expect(url).toBe(`ws://127.0.0.1:${r.port}`);
    const { admin, member, roster, root } = await mesh(url);
    const writer = await session(url, member, roster, "writer");
    root.c.send(seal(roster, admin, root, ["writer@laptop"], 1, member.id));
    expect((await root.c.nextOf("sent"))["results"]).toEqual([{ to: "writer@laptop", status: "routed" }]);
    const d = await writer.c.nextOf("deliver");
    expect(d["cursor"]).toBe(1);
    writer.c.send({ t: "ack", cursor: 1 });
    writer.c.send(seal(roster, member, writer, ["root@admin"], 1, admin.id));
    expect((await root.c.nextOf("deliver"))["msg"]["from"]["session"]).toBe("writer");
    expect(r.lines[0]).toBe(`wim-relay listening on ${url}`);
  });

  it.each([
    ["before", 1],
    ["with", 2],
    ["after", 3],
  ])("answers a device's second join after a refused one, the first invite expiring %s the second", async (_when, hours) => {
    const url = (await relay()).relayUrls[0]!;
    const { admin, roster, root } = await mesh(url);
    const newbox = device("newbox");
    const at = Date.now();
    const joinWith = async (exp: number) => {
      const inv = createInvite({ relay: url, mesh: roster.mesh, pin: rosterRef(roster), now: at, exp });
      root.c.send({ t: "invite.create", invite: inv.inviteId, exp });
      await root.c.nextOf("invite.created");
      const c = new Dial(`${url}/v1/${roster.mesh}`);
      const nonce = (await c.next())["nonce"] as string;
      const join = createJoin({ relay: url, mesh: roster.mesh, secret: inv.secret, pin: rosterRef(roster), exp, inviteId: inv.inviteId }, "newbox", newbox.keys, nonce);
      c.send(join);
      await root.c.nextOf("join.request");
      return { c, join };
    };
    const refused = await joinWith(at + hours * 3_600_000);
    refused.c.ws.close();
    await refused.c.closed;
    const second = await joinWith(at + 2 * 3_600_000);
    const next = nextRoster(roster, { add: [admitJoin(second.join.device, at)] }, admin, at);
    root.c.send({ t: "roster.publish", roster: next });
    expect(await second.c.next()).toEqual({ t: "joined", chain: [roster, next], more: false });
  });

  it("keeps state across a restart on the same database and resumes the queue", async () => {
    const dir = await scratchDir();
    const db = join(dir, "relay.db");
    const first = await start({ db, port: 0, log: () => {} });
    const url = first.relayUrls[0]!;
    const { admin, member, roster, root } = await mesh(url);
    const writer = await session(url, member, roster, "writer");
    writer.c.ws.close();
    // The client's close can complete before the relay has handled its side of it, so wait for
    // the relay to report the writer offline before sending to it.
    for (;;) {
      const p = (await root.c.nextOf("peer"))["peer"];
      if (p["address"] === "writer@laptop" && p["status"] === "offline") break;
    }
    root.c.send(seal(roster, admin, root, ["writer@laptop"], 1, member.id));
    expect((await root.c.nextOf("sent"))["results"][0]["status"]).toBe("queued");
    await first.close();

    const second = await start({ db, port: first.port, log: () => {} });
    running.push(second);
    const back = await session(url, member, roster, "writer", { resume: writer.resume });
    expect(back.ready["name"]).toBe("writer");
    expect((await back.c.nextOf("deliver"))["cursor"]).toBe(1);
  });

  // A process that stops without `close` leaves each session with the id of the connection it had. Processes up to
  // 2.3.0 counted those from 1, so the first socket of the next one must not pass for one of them.
  describe.each(["this version", "2.3.0"] as const)("after a crash of %s", (version) => {
    /** A relay on what the process before it had on disk, both sessions online there, `root` by its first connection. */
    async function crashed() {
      const dir = await scratchDir();
      const before = await relay({ db: join(dir, "relay.db") });
      const url = before.relayUrls[0]!;
      const m = await mesh(url);
      const writer = await session(url, m.member, m.roster, "writer");
      await stop(before);
      const next = await relay({ db: join(dir, "relay.db"), relayUrls: [url] });
      const at = `ws://127.0.0.1:${next.port}`;
      await session(url, m.admin, m.roster, "root", { sid: m.root.sid, resume: m.root.resume }, at);
      await session(url, m.member, m.roster, "writer", { sid: writer.sid, resume: writer.resume }, at);
      const copy = join(dir, "crashed.db");
      const disk = new DatabaseSync(join(dir, "relay.db"));
      disk.exec(`VACUUM INTO '${copy}'`);
      disk.close();
      const left = new DatabaseSync(copy);
      if (version === "2.3.0") left.prepare("UPDATE sessions SET conn = CASE sid WHEN ? THEN '1' ELSE '2' END").run(m.root.sid);
      expect(left.prepare("SELECT count(*) AS n FROM sessions WHERE conn IS NOT NULL").get()).toEqual({ n: 2 });
      left.close();
      const r = await relay({ db: copy, relayUrls: [url] });
      const here = `ws://127.0.0.1:${r.port}`;
      const open = (d: typeof m.admin, s: { sid: string; resume: string }, name: string) => session(url, d, m.roster, name, { sid: s.sid, resume: s.resume }, here);
      return { ...m, here, root: () => open(m.admin, m.root, "root"), writer: () => open(m.member, writer, "writer") };
    }

    it("the first to dial gets no one's mail before it signs in, and that mail waits", async () => {
      const w = await crashed();
      const stranger = new Dial(`${w.here}/v1/${w.roster.mesh}`);
      expect((await stranger.next())["t"]).toBe("hello");
      const got: string[] = [];
      stranger.ws.on("message", (data: Buffer) => void got.push(data.toString("utf8")));
      const writer = await w.writer();
      expect(writer.ready["peers"].find((p: { address: string }) => p.address === "root@admin")).toMatchObject({ status: "offline" });
      writer.c.send(seal(w.roster, w.member, writer, ["root@admin"], 1, w.admin.id));
      expect((await writer.c.nextOf("sent"))["results"]).toEqual([{ to: "root@admin", status: "queued" }]);
      const root = await w.root();
      expect((await root.c.nextOf("deliver"))["msg"]["from"]["session"]).toBe("writer");
      expect(got).toEqual([]);
      expect(stranger.ws.readyState).toBe(WebSocket.OPEN);
    });

    it("the first to dial stays connected as its own session when the one of that id signs in", async () => {
      const w = await crashed();
      const writer = await w.writer();
      const root = await w.root();
      root.c.send(seal(w.roster, w.admin, root, ["writer@laptop"], 1, w.member.id));
      expect((await root.c.nextOf("sent"))["results"]).toEqual([{ to: "writer@laptop", status: "routed" }]);
      expect((await writer.c.nextOf("deliver"))["msg"]["from"]["session"]).toBe("root");
      expect(writer.c.ws.readyState).toBe(WebSocket.OPEN);
    });
  });

  const get = (port: number, path: string, method = "GET") =>
    new Promise<{ status: number; body: unknown }>((resolve) =>
      request({ host: "127.0.0.1", port, path, method }, (res) => {
        let text = "";
        res.on("data", (d: Buffer) => void (text += d.toString("utf8")));
        res.on("end", () => resolve({ status: res.statusCode!, body: JSON.parse(text) as unknown }));
      }).end(),
    );

  /** The status line and JSON body a refused upgrade gets. */
  const refusedUpgrade = (port: number, path: string) =>
    new Promise<{ status: number; body: unknown }>((resolve) => {
      const req = request({ host: "127.0.0.1", port, path, headers: { connection: "upgrade", upgrade: "websocket" } });
      req.on("response", (res) => {
        let text = "";
        res.on("data", (d: Buffer) => void (text += d.toString("utf8")));
        res.on("end", () => resolve({ status: res.statusCode!, body: JSON.parse(text) as unknown }));
      });
      req.end();
    });

  it("answers healthz, 404 for other paths, and refuses upgrades to anything but a mesh", async () => {
    const r = await relay();
    expect(await get(r.port, "/healthz")).toEqual({ status: 200, body: { ok: true } });
    expect(await get(r.port, "/nope")).toEqual({ status: 404, body: { error: "not found" } });
    expect((await get(r.port, "/healthz", "POST")).status).toBe(404);
    // As the Cloudflare relay answers: 404 for a path that is not a dial path, 400 for a bad mesh id.
    expect(await refusedUpgrade(r.port, "/nope")).toEqual({ status: 404, body: { error: "not found" } });
    expect(await refusedUpgrade(r.port, "/v1/not-a-mesh-id")).toEqual({ status: 400, body: { error: "invalid mesh id" } });
    await expect(new Dial(`${r.relayUrls[0]}/v1/not-a-mesh-id`).opened()).rejects.toThrow(/400/);
  });

  it("keeps short invite codes' boxes for every mesh and hands each out three times by GET", async () => {
    const r = await relay();
    const url = r.relayUrls[0]!;
    const { root } = await mesh(url);
    const k = newShortKey();
    const box = sealRdv(k, "wim1_example");
    root.c.send({ t: "rdv.put", ...box, exp: Date.now() + 60_000 });
    expect(await root.c.nextOf("rdv.stored")).toEqual({ t: "rdv.stored", rdv: box.rdv });
    for (let i = 0; i < LIMITS.rdvGetsPerBox; i++) {
      const res = await fetch(`http://127.0.0.1:${r.port}/relay/v1/rdv/${box.rdv}`);
      expect([res.status, res.headers.get("cache-control"), res.headers.get("content-type")]).toEqual([200, "no-store", "application/json"]);
      expect(openRdv(k, await res.json())).toEqual({ ok: true, value: "wim1_example" });
    }
    expect(await get(r.port, `/v1/rdv/${box.rdv}`)).toEqual({ status: 404, body: { error: "not found" } });
    expect(await get(r.port, "/v1/rdv/nope")).toEqual({ status: 400, body: { error: "invalid id" } });
    expect(await get(r.port, `/v1/rdv/${box.rdv}`, "POST")).toEqual({ status: 404, body: { error: "not found" } });
  });

  it("answers a request target the URL parser refuses with 404 instead of crashing", async () => {
    const r = await relay();
    expect(pathOf("//")).toBe("");
    for (const method of ["GET", "POST"]) expect(await get(r.port, "//", method)).toEqual({ status: 404, body: { error: "not found" } });
    expect(await refusedUpgrade(r.port, "//")).toEqual({ status: 404, body: { error: "not found" } });
    expect(await get(r.port, "/healthz")).toEqual({ status: 200, body: { ok: true } });
  });

  it("keys sources with a random secret kept in its own database, the same after a restart", async () => {
    const db = join(await scratchDir(), "relay.db");
    const read = (file: string, sql: string) => {
      const raw = new DatabaseSync(file);
      try {
        return raw.prepare(sql).all().map((row) => String(Object.values(row)[0]));
      } finally {
        raw.close();
      }
    };
    const first = await start({ db, port: 0, log: () => {} });
    running.push(first);
    const [stored] = read(db, "SELECT v FROM relay_node_secret WHERE k = 'source'");
    const secret = b64u.decode(stored!);
    expect(secret).toHaveLength(32);
    // What the relay keeps for a source is the keyed form of its address.
    expect((await get(first.port, `/v1/rdv/${"A".repeat(22)}`)).status).toBe(404);
    expect(read(db, "SELECT k FROM rdv_buckets")).toEqual([`get:${sourceKey("127.0.0.1", secret)}`]);
    await first.close();
    running.splice(running.indexOf(first), 1);
    running.push(await start({ db, port: 0, log: () => {} }));
    expect(read(db, "SELECT v FROM relay_node_secret WHERE k = 'source'")).toEqual([stored]);
    // Another relay has a secret of its own.
    const otherDb = join(await scratchDir(), "other.db");
    running.push(await start({ db: otherDb, port: 0, log: () => {} }));
    expect(read(otherDb, "SELECT v FROM relay_node_secret WHERE k = 'source'")).not.toEqual([stored]);
  });

  it("limits box fetches per source address", async () => {
    const r = await relay({ limits: { rdvGetsPerSourcePerHour: 1 } });
    expect((await get(r.port, `/v1/rdv/${"A".repeat(22)}`)).status).toBe(404);
    expect(await get(r.port, `/v1/rdv/${"A".repeat(22)}`)).toEqual({ status: 429, body: { error: "too many requests from this address; try again later" } });
  });

  it("reports a configuration problem in healthz with 503, logs it, and refuses creation", async () => {
    const r = await relay({ createRefused: "this relay cannot create meshes", problem: "WIM_CREATE_KEY is set but empty" });
    expect(await get(r.port, "/healthz")).toEqual({ status: 503, body: { ok: false, error: "WIM_CREATE_KEY is set but empty" } });
    expect(r.lines).toContain("configuration problem: WIM_CREATE_KEY is set but empty; creating meshes is refused until it is fixed");
    expect(await createFrom(r.relayUrls[0]!, "x")).toBe("unauthorized");
  });

  it("logs how it answers create", async () => {
    expect((await relay()).lines).toContain("creating meshes is open to anyone");
    expect((await relay({ createKey: "k" })).lines).toContain("creating a mesh needs the operator key (WIM_CREATE_KEY)");
    const closed = await relay({ createRefused: "this relay does not accept new meshes" });
    expect(closed.lines).toContain("creating meshes is closed: set WIM_CREATE_KEY, or WIM_OPEN_CREATE=1 to let anyone create one");
    expect(await get(closed.port, "/healthz")).toEqual({ status: 200, body: { ok: true } });
    expect(await createFrom(closed.relayUrls[0]!, "x")).toBe("unauthorized");
  });

  /** Headers of a WebSocket upgrade the server accepts (101), plus any extra ones. */
  const WS_UPGRADE = { connection: "upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" };

  /** The answer to an upgrade request: the status, headers and body text, or 101 once upgraded. */
  const upgradeAnswer = (port: number, path: string, headers: Record<string, string>) =>
    new Promise<{ status: number; headers: Record<string, unknown>; text: string }>((resolve) => {
      const req = request({ host: "127.0.0.1", port, path, headers });
      req.on("upgrade", (res, socket) => {
        socket.destroy();
        resolve({ status: res.statusCode!, headers: res.headers, text: "" });
      });
      req.on("response", (res) => {
        let text = "";
        res.on("data", (d: Buffer) => void (text += d.toString("utf8")));
        res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, text }));
      });
      req.end();
    });

  const meshPath = () => `/v1/${b64u.encode(randomBytes(16))}`;

  it("builds no mesh state for an upgrade the WebSocket server refuses, and frees its place", async () => {
    const r = await relay({ trustProxy: true, limits: { preAuthSocketsPerSource: 1 } });
    const from = { "x-forwarded-for": "198.51.100.40" };
    // No Sec-WebSocket-Key: the WebSocket server refuses the handshake itself.
    const refused = await upgradeAnswer(r.port, meshPath(), { connection: "upgrade", upgrade: "websocket", ...from });
    expect(refused.status).toBe(400);
    expect(r.loadedMeshes()).toBe(0);
    // The refused handshake does not keep the source's one place before auth.
    await vi.waitFor(async () => expect((await upgradeAnswer(r.port, meshPath(), { ...WS_UPGRADE, ...from })).status).toBe(101));
  });

  it("refuses dials past the per-source budget with 429 and Retry-After, before any mesh state, until it refills", async () => {
    // The relay's tick is faked too, so it runs only when advanced: the idle-address sweep runs
    // exactly once below, however slow the machine.
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    try {
      const r = await relay({ trustProxy: true, tickMs: 10, limits: { dialsPerSourcePerMinute: 2 } });
      const url = r.relayUrls[0]!;
      const from = { "x-forwarded-for": "198.51.100.41" };
      const a = new Dial(`${url}${meshPath()}`, { headers: from });
      const b = new Dial(`${url}${meshPath()}`, { headers: from });
      await a.next();
      await b.next();
      const refused = await upgradeAnswer(r.port, meshPath(), { ...WS_UPGRADE, ...from });
      expect(refused.status).toBe(429);
      expect(refused.headers["retry-after"]).toBe("30");
      expect(JSON.parse(refused.text)).toEqual({ error: "too many connections from this address; try again later" });
      expect(r.loadedMeshes()).toBe(2);
      // Another address has its own budget.
      expect((await upgradeAnswer(r.port, meshPath(), { ...WS_UPGRADE, "x-forwarded-for": "198.51.100.42" })).status).toBe(101);
      // The budget refills within a minute, and an idle address is forgotten.
      vi.setSystemTime(Date.now() + 60_000);
      vi.advanceTimersByTime(10);
      expect((await upgradeAnswer(r.port, meshPath(), { ...WS_UPGRADE, ...from })).status).toBe(101);
    } finally {
      vi.useRealTimers();
    }
  });

  it("caps the connections per source that have not authenticated", async () => {
    const r = await relay({ trustProxy: true, limits: { preAuthSocketsPerSource: 2 } });
    const url = r.relayUrls[0]!;
    const { admin, roster } = await mesh(url);
    const from = { "x-forwarded-for": "198.51.100.43" };
    const a = new Dial(`${url}/v1/${roster.mesh}`, { headers: from });
    const b = new Dial(`${url}${meshPath()}`, { headers: from });
    const hello = await a.next();
    await b.next();
    const refused = await upgradeAnswer(r.port, meshPath(), { ...WS_UPGRADE, ...from });
    expect(refused.status).toBe(429);
    expect(refused.headers["retry-after"]).toBe("10");
    expect(r.loadedMeshes()).toBe(2);
    // Another address is not affected.
    expect((await upgradeAnswer(r.port, meshPath(), { ...WS_UPGRADE, "x-forwarded-for": "198.51.100.44" })).status).toBe(101);
    // A connection that authenticates no longer counts.
    a.send(signAuth({ relay: url, mesh: roster.mesh, nonce: hello["nonce"], at: Date.now(), session: { name: "capped", kind: "cli", sid: ulid(), resume: b64u.encode(randomBytes(32)) }, pin: rosterRef(roster) }, admin.keys));
    expect((await a.nextOf("ready"))["name"]).toBe("capped");
    const c = new Dial(`${url}${meshPath()}`, { headers: from });
    await c.next();
    // Nor does one that closed.
    b.ws.close();
    await vi.waitFor(async () => expect((await upgradeAnswer(r.port, meshPath(), { ...WS_UPGRADE, ...from })).status).toBe(101));
  });

  /** A TCP client that asks for an upgrade by hand, for what a WebSocket client would never do. */
  const raw = async (port: number, path: string, headers: Record<string, string> = {}) => {
    const socket = connect({ port, host: "127.0.0.1", allowHalfOpen: true });
    let text = "";
    let ended = false;
    let gone = false;
    socket.on("data", (d: Buffer) => void (text += d.toString("latin1")));
    socket.on("end", () => void (ended = true));
    socket.on("error", () => undefined);
    socket.on("close", () => void (gone = true));
    onTestFinished(() => void socket.destroy());
    const lines = Object.entries({ host: "relay", ...WS_UPGRADE, ...headers }).map(([k, v]) => `${k}: ${v}\r\n`);
    socket.write(`GET ${path} HTTP/1.1\r\n${lines.join("")}\r\n`);
    await vi.waitFor(() => expect(text).toContain("\r\n\r\n"));
    return { socket, text: () => text, ended: () => ended, gone: () => gone };
  };

  /** Resolves once the relay dropped the socket: one it still held would take these bytes without a word. */
  const dropped = (c: Awaited<ReturnType<typeof raw>>, bytes: string | Buffer = "x") =>
    vi.waitFor(() => {
      c.socket.write(bytes);
      expect(c.gone()).toBe(true);
    });

  /** A client's WebSocket frame, masked with zeros; `length` may promise more than `data` holds, `fin` that more follows. */
  const wsFrame = (opcode: number, data: string | Buffer, length = data.length, fin = true): Buffer => {
    const head = Buffer.alloc(14);
    head[0] = (fin ? 0x80 : 0) | opcode;
    head[1] = 0x80 | 127;
    head.writeBigUInt64BE(BigInt(length), 2);
    if (length < 126) {
      head[1] = 0x80 | length;
      return Buffer.concat([head.subarray(0, 2), Buffer.alloc(4), Buffer.from(data)]);
    }
    return Buffer.concat([head, Buffer.from(data)]);
  };

  /** Errors that no handler took while `run` ran: the relay's process would exit on one. */
  const uncaught = async (run: () => Promise<void>): Promise<string[]> => {
    const errors: string[] = [];
    const note = (e: Error): void => void errors.push(e.message);
    process.on("uncaughtException", note);
    try {
      await run();
      await new Promise((resolve) => setTimeout(resolve, 50));
    } finally {
      process.off("uncaughtException", note);
    }
    return errors;
  };

  /**
   * The relay's side of its sockets: the most it had unsent on any of them so far, its socket for a
   * client's, and the callback of the last write to each.
   */
  const watchRelay = () => {
    const seen = {
      most: 0,
      written: new Map<WebSocket, (err?: Error) => void>(),
      sockets: new Map<number, WebSocket>(),
      of: (c: Dial): WebSocket => seen.sockets.get(((c.ws as unknown as { _socket: Socket })._socket.address() as AddressInfo).port)!,
    };
    const send = WebSocket.prototype.send as (this: WebSocket, ...args: unknown[]) => void;
    const spy = vi.spyOn(WebSocket.prototype, "send").mockImplementation(function (this: WebSocket, ...args: unknown[]) {
      send.apply(this, args);
      const own = this as unknown as { _isServer: boolean; _socket: Socket };
      if (!own._isServer) return;
      seen.most = Math.max(seen.most, this.bufferedAmount);
      seen.written.set(this, args[1] as (err?: Error) => void);
      if (own._socket.remotePort !== undefined) seen.sockets.set(own._socket.remotePort, this);
    });
    onTestFinished(() => void spy.mockRestore());
    return seen;
  };

  /** Gives the amount a socket has unsent, for what would take a test too long or too much luck to do for real. */
  const unread = (ws: WebSocket, bytes: number) => Object.defineProperty(ws, "bufferedAmount", { configurable: true, value: bytes });

  /** What the relay handled, in order: each frame's type, and `closed`. */
  const watchHandled = () => {
    const seen: string[] = [];
    const { onMessage, onClose } = MeshRelay.prototype;
    const spies = [
      vi.spyOn(MeshRelay.prototype, "onMessage").mockImplementation(function (this: MeshRelay, conn, text) {
        seen.push((JSON.parse(text) as { t: string }).t);
        onMessage.call(this, conn, text);
      }),
      vi.spyOn(MeshRelay.prototype, "onClose").mockImplementation(function (this: MeshRelay, conn) {
        seen.push("closed");
        onClose.call(this, conn);
      }),
    ];
    onTestFinished(() => spies.forEach((spy) => spy.mockRestore()));
    return seen;
  };

  /** Resolves once the relay's socket is closed. Listens after the relay does, so it is told last. */
  const closed = (ws: WebSocket) => new Promise((resolve) => ws.once("close", resolve));

  /** Resolves once the relay's socket has received `n` more messages. */
  const received = (ws: WebSocket, n: number) =>
    new Promise<void>((resolve) => {
      let left = n;
      const one = (): void => {
        if (--left > 0) return;
        ws.off("message", one);
        resolve();
      };
      ws.on("message", one);
    });

  it("ends the socket of a refused dial, though the client keeps its own side open", async () => {
    const r = await relay({ limits: { dialsPerSourcePerMinute: 1 } });
    await upgradeAnswer(r.port, meshPath(), WS_UPGRADE);
    for (const [path, status] of [["/v1/bad", 400], ["/nope", 404], [meshPath(), 429]] as const) {
      const c = await raw(r.port, path);
      expect(c.text()).toContain(`HTTP/1.1 ${status} `);
      await vi.waitFor(() => expect(c.ended()).toBe(true));
      expect(c.text()).toMatch(/"error":"[^"]+"\}$/);
      await dropped(c);
    }
  });

  it("lets no error of a socket out of its handlers: a reset dial, a broken frame, a lost address", async () => {
    const r = await relay();
    const errors = await uncaught(async () => {
      for (const path of ["/v1/bad", meshPath()]) {
        for (let i = 0; i < 10; i++) {
          const c = connect(r.port, "127.0.0.1", () => {
            c.write(`GET ${path} HTTP/1.1\r\nhost: relay\r\n${Object.entries(WS_UPGRADE).map(([k, v]) => `${k}: ${v}\r\n`).join("")}\r\n`);
            setImmediate(() => c.resetAndDestroy());
          });
          c.on("error", () => undefined);
          await new Promise((resolve) => c.on("close", resolve));
        }
      }
      // Opcode 3 is reserved: the WebSocket server reports it as an error and closes.
      const broken = await raw(r.port, meshPath());
      broken.socket.write(wsFrame(3, "x"));
      await vi.waitFor(() => expect(broken.ended()).toBe(true));
      // A connection reset before the relay looked at it has no address.
      const address = vi.spyOn(Socket.prototype as unknown as { _getpeername(): object }, "_getpeername").mockReturnValue({});
      try {
        expect((await upgradeAnswer(r.port, meshPath(), WS_UPGRADE)).status).toBe(101);
      } finally {
        address.mockRestore();
      }
    });
    expect(errors).toEqual([]);
  });

  it("keeps a place before auth taken until the socket is gone, not only asked to close", async () => {
    const r = await relay({ trustProxy: true, limits: { preAuthSocketsPerSource: 1 } });
    const from = { "x-forwarded-for": "198.51.100.45" };
    const dial = async () => (await upgradeAnswer(r.port, meshPath(), { ...WS_UPGRADE, ...from })).status;
    const c = await raw(r.port, meshPath(), from);
    c.socket.write(wsFrame(1, "not json"));
    // The relay answered, and closed with 4008 ("malformed"); this client never answers the close.
    await vi.waitFor(() => expect(c.text()).toContain("\x0f\xa8malformed"));
    expect(await dial()).toBe(429);
    c.socket.destroy();
    await vi.waitFor(async () => expect(await dial()).toBe(101));
  });

  it("frees the place of a socket before auth when its mesh is deleted", async () => {
    const r = await relay({ trustProxy: true, limits: { preAuthSocketsPerSource: 2 } });
    const { roster, root } = await mesh(r.relayUrls[0]!);
    const from = { "x-forwarded-for": "198.51.100.46" };
    const waiting = [1, 2].map(() => new Dial(`${r.relayUrls[0]}/v1/${roster.mesh}`, { headers: from }));
    for (const c of waiting) await c.next();
    root.c.send({ t: "mesh.delete", mesh: roster.mesh });
    for (const c of waiting) expect((await c.closed).code).toBe(4005);
    await vi.waitFor(async () => expect((await upgradeAnswer(r.port, meshPath(), { ...WS_UPGRADE, ...from })).status).toBe(101));
  });

  it("reads one small frame at most before auth, whole or not, and does not count pings and pongs", async () => {
    const r = await relay();
    const limit = LIMITS.preAuthFrameBytes + 64 * 1024;
    const big = await raw(r.port, meshPath());
    // A frame that promises 1 MiB, the limit after auth, and stops short of it.
    big.socket.write(wsFrame(1, Buffer.alloc(2 * limit, 0x20), LIMITS.frameBytes));
    await dropped(big);
    // The same in many small pieces.
    const pieces = await raw(r.port, meshPath());
    pieces.socket.write(wsFrame(1, "", LIMITS.frameBytes));
    for (let i = 0; i < 12; i++) await new Promise((resolve) => pieces.socket.write(Buffer.alloc(8 * 1024, 0x20), resolve));
    await dropped(pieces);
    // Far more bytes than that in pings and pongs, and it stays.
    const c = new Dial(`${r.relayUrls[0]}${meshPath()}`);
    await c.next();
    for (let sent = 0; sent < 2 * limit; sent += 40 * 125) {
      const answered = new Promise((resolve) => c.ws.once("pong", resolve));
      for (let i = 0; i < 20; i++) c.ws.pong(Buffer.alloc(125));
      for (let i = 0; i < 20; i++) c.ws.ping(Buffer.alloc(125));
      await answered;
    }
    c.send({ t: "nonsense" });
    expect(await c.nextOf("error")).toMatchObject({ code: "unknown_type" });
    // A frame over 16 KiB that arrives whole is still told why.
    c.send({ t: "nonsense", pad: "x".repeat(LIMITS.preAuthFrameBytes) });
    expect(await c.nextOf("error")).toMatchObject({ code: "too_large" });
  });

  it("drops a client before auth that sends on and never reads the answers", async () => {
    const seen = watchRelay();
    const r = await relay();
    const c = await raw(r.port, meshPath());
    c.socket.pause();
    const frames = Buffer.concat(Array.from({ length: 10_000 }, () => wsFrame(1, '{"t":"x"}')));
    for (let i = 0; i < 40 && !c.gone(); i++) {
      await new Promise<void>((resolve) => c.socket.write(frames, () => resolve()));
    }
    await dropped(c);
    expect(seen.most).toBeLessThan(BACKLOG.preAuthBytes + 1024);
  });

  /** A member's session with a file stored: the largest one the relay takes, 100 chunks, unless `bytes` says less. */
  const withFile = async (r: RunningRelay, bytes: number = LIMITS.blobFileBytes) => {
    const { member, roster } = await mesh(r.relayUrls[0]!);
    const s = await session(r.relayUrls[0]!, member, roster, "reader");
    const file = new Uint8Array(bytes).fill(7);
    const sealed = sealBlob(file);
    for (const c of sealed.chunks) s.c.send({ t: "blob.put", blob: sealed.blob, index: c.index, last: c.last, n: c.n, data: c.data });
    for (const _ of sealed.chunks) await s.c.nextOf("blob.stored");
    return { s, member, roster, file, sealed };
  };

  it("makes a slow reader's next requests wait, and still sends it the whole of a 25 MiB file", { timeout: 60_000 }, async () => {
    const r = await relay();
    const { s, file, sealed } = await withFile(r);
    const seen = watchRelay();
    // Every chunk asked for at once, by a client that reads nothing for a while.
    s.c.ws.pause();
    for (let index = 0; index < sealed.chunks.length; index++) s.c.send({ t: "blob.get", blob: sealed.blob, index });
    await vi.waitFor(() => expect(seen.most).toBeGreaterThan(BACKLOG.answerBytes), { timeout: 30_000 });
    s.c.ws.resume();
    const chunks = [];
    for (const _ of sealed.chunks) chunks.push(await s.c.nextOf("blob.chunk"));
    expect(chunks.map((c) => c["index"])).toEqual(sealed.chunks.map((c) => c.index));
    const opened = openBlob({ blob: sealed.blob, key: sealed.key, sha256: sealed.sha256, size: sealed.size, chunks: chunks.map((c) => ({ index: c["index"], last: c["last"], n: c["n"], data: c["data"] })) });
    expect(opened.ok && Buffer.compare(opened.value, file)).toBe(0);
    // At most the limit and the one answer that went over it.
    expect(seen.most).toBeLessThan(BACKLOG.answerBytes + 400 * 1024);
  });

  it("drops a signed-in client whose waiting requests pile up", { timeout: 60_000 }, async () => {
    const r = await relay();
    // One chunk is enough, as it is asked for again and again: storing 25 MiB takes a slow machine most of the time limit.
    const { s, sealed } = await withFile(r, 200 * 1024);
    const seen = watchRelay();
    s.c.ws.pause();
    for (let i = 0; i < 2000; i++) s.c.send({ t: "blob.get", blob: sealed.blob, index: 0 });
    // Not read again until the relay is done with it, so nothing but the relay can end it.
    await vi.waitFor(() => expect(seen.of(s.c).readyState).toBe(WebSocket.CLOSED), { timeout: 30_000 });
    s.c.ws.resume();
    expect((await s.c.closed).code).toBe(1006);
    expect(seen.most).toBeLessThan(BACKLOG.answerBytes + 400 * 1024);
  });

  it("counts waiting requests by their bytes, whatever the characters", async () => {
    const r = await relay();
    const { member, roster } = await mesh(r.relayUrls[0]!);
    const seen = watchRelay();
    // Four frames of this size are exactly what may wait.
    const size = BACKLOG.heldBytes / 4 - BACKLOG.heldFrameBytes;
    for (const [i, char] of ["a", "\u00e9", "\u{1f600}"].entries()) {
      const { c } = await session(r.relayUrls[0]!, member, roster, `s${i}`);
      const ws = seen.of(c);
      const frame = `{"t":"x","pad":"${"a".repeat((size - 18) % 4)}${char.repeat(Math.floor((size - 18) / 4) * (4 / Buffer.byteLength(char)))}"}`;
      expect(Buffer.byteLength(frame)).toBe(size);
      unread(ws, BACKLOG.answerBytes + 1);
      const four = received(ws, 4);
      for (let n = 0; n < 4; n++) c.send(frame);
      await four;
      expect(ws.readyState, char).toBe(WebSocket.OPEN);
      c.send('{"t":"x"}');
      expect((await c.closed).code, char).toBe(1006);
    }
  });

  it("handles a waiting request once the client has read on, and never after its connection broke", async () => {
    const r = await relay();
    const { member, roster } = await mesh(r.relayUrls[0]!);
    const seen = watchRelay();
    const { c } = await session(r.relayUrls[0]!, member, roster, "writer");
    const ws = seen.of(c);
    const handled = watchHandled();
    const written = seen.written.get(ws)!;
    const wait = async (t: string) => {
      unread(ws, BACKLOG.answerBytes + 1);
      const one = received(ws, 1);
      c.send({ t });
      await one;
      expect(handled).not.toContain(t);
    };
    await wait("first");
    unread(ws, BACKLOG.answerBytes);
    written();
    expect(handled).toEqual(["first"]);
    await wait("second");
    unread(ws, 0);
    // A write that failed says nothing about room for more.
    written(new Error("EPIPE"));
    // Nor does one that went out while the socket is on its way down, before anything reports it.
    (ws as unknown as { _socket: Socket })._socket.destroy();
    written();
    expect(ws.readyState).toBe(WebSocket.OPEN);
    await closed(ws);
    written();
    expect(handled).toEqual(["first", "closed"]);
  });

  it("handles what a client had asked for before it closed: a session that ends behind a full connection has ended", { timeout: 60_000 }, async () => {
    const r = await relay();
    const url = r.relayUrls[0]!;
    const { s, member, roster, sealed } = await withFile(r);
    s.c.send({ t: "room.join", room: "#ops" });
    await s.c.nextOf("room.joined");
    const build = leaseKey(roster.mesh, "build");
    s.c.send({ t: "lease.acquire", key: build, ttl: 60_000 });
    expect(await s.c.nextOf("lease")).toMatchObject({ status: "granted" });
    const seen = watchRelay();
    const handled = watchHandled();
    // It asks for the whole file, reads none of it, says goodbye and closes.
    s.c.ws.pause();
    for (let index = 0; index < sealed.chunks.length; index++) s.c.send({ t: "blob.get", blob: sealed.blob, index });
    s.c.send({ t: "bye", ended: true });
    s.c.send({ t: "blob.get", blob: sealed.blob, index: 0 });
    s.c.ws.close(1000);
    await vi.waitFor(() => expect(seen.of(s.c).readyState).toBe(WebSocket.CLOSING), { timeout: 30_000 });
    const before = handled.length;
    expect(before).toBeLessThan(sealed.chunks.length);
    const relaySent = vi.fn();
    const ws = seen.of(s.c);
    ws.send = relaySent as unknown as WebSocket["send"];
    s.c.ws.resume();
    expect((await s.c.closed).code).toBe(1000);
    await vi.waitFor(() => expect(handled).toContain("closed"), { timeout: 30_000 });
    // In order, the goodbye last: what came after it is not handled. Nothing went back.
    expect(handled).toEqual([...sealed.chunks.map(() => "blob.get"), "bye", "closed"]);
    expect(relaySent).not.toHaveBeenCalled();
    // The name, the room and the lease are free.
    const next = await session(url, member, roster, "reader");
    expect(next.ready["name"]).toBe("reader");
    next.c.send({ t: "room.join", room: "#ops" });
    expect(await next.c.nextOf("room.joined")).toMatchObject({ members: ["reader@laptop"] });
    next.c.send({ t: "lease.acquire", key: build, ttl: 60_000 });
    expect(await next.c.nextOf("lease")).toMatchObject({ status: "granted" });
  });

  it("a waiting mesh.delete of a client that closed deletes the mesh, and nothing of that client is handled after", async () => {
    const r = await relay();
    const seen = watchRelay();
    const { roster, root } = await mesh(r.relayUrls[0]!);
    await vi.waitFor(() => expect(r.loadedMeshes()).toBe(1));
    const handled = watchHandled();
    unread(seen.of(root.c), BACKLOG.answerBytes + 1);
    for (const f of [{ t: "mesh.delete", mesh: roster.mesh }, { t: "late" }]) root.c.send(f);
    root.c.ws.close(1000);
    await root.c.closed;
    await vi.waitFor(() => expect(r.loadedMeshes()).toBe(0));
    expect(handled).toEqual(["mesh.delete"]);
  });

  it("handles nothing of a socket it ended itself", async () => {
    const r = await relay();
    const seen = watchRelay();
    const { member, roster } = await mesh(r.relayUrls[0]!);
    const { c } = await session(r.relayUrls[0]!, member, roster, "writer");
    const ws = seen.of(c);
    const handled = watchHandled();
    unread(ws, BACKLOG.answerBytes + 1);
    // One request waits, one arrives after the close; the client answers the close properly.
    const three = received(ws, 3);
    c.send({ t: "waits" });
    c.ws.send(Buffer.from([1]));
    c.send({ t: "late" });
    await three;
    expect((await c.closed).code).toBe(1003);
    await vi.waitFor(() => expect(handled).toEqual(["closed"]));
  });

  it("lets go of every socket when a mesh expires or is deleted, and when the relay stops", async () => {
    let server: WebSocketServer | undefined;
    const upgrade = WebSocketServer.prototype.handleUpgrade;
    const spy = vi.spyOn(WebSocketServer.prototype, "handleUpgrade").mockImplementation(function (this: WebSocketServer, ...args) {
      server = this;
      upgrade.apply(this, args);
    });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const r = await relay({ idleMeshDays: 1, tickMs: 10 });
      const url = r.relayUrls[0]!;
      const seen = watchRelay();
      const old = await mesh(url);
      old.root.c.ws.close();
      await old.root.c.closed;
      const waiting = await raw(r.port, `/v1/${old.roster.mesh}`);
      const handled = watchHandled();
      vi.setSystemTime(Date.now() + 86_401_000);
      await vi.waitFor(() => expect(waiting.text()).toContain("mesh expired"));
      expect(r.loadedMeshes()).toBe(0);
      // This client does not answer the close, and sends on.
      waiting.socket.write(wsFrame(1, '{"t":"late"}'));
      const gone = closed(seen.sockets.get(waiting.socket.localPort!)!);
      waiting.socket.end(wsFrame(8, Buffer.from([0x03, 0xe8])));
      await gone;
      expect(handled).toEqual([]);

      // A request waits when the relay stops: the session goes offline, and that is all.
      const { roster, root } = await mesh(url);
      expect(roster.mesh).not.toBe(old.roster.mesh);
      const ws = seen.of(root.c);
      const written = seen.written.get(ws)!;
      unread(ws, BACKLOG.answerBytes + 1);
      const one = received(ws, 1);
      root.c.send({ t: "waits" });
      await one;
      handled.length = 0;
      const stopped = running.splice(running.indexOf(r), 1)[0]!.close();
      await Promise.all([stopped, closed(ws)]);
      unread(ws, 0);
      written();
      expect(handled).toEqual(["closed"]);
      expect(r.loadedMeshes()).toBe(0);
      // The WebSocket server keeps no list of its own, which would hold every socket let go of.
      expect(server!.clients?.size ?? 0).toBe(0);
    } finally {
      vi.useRealTimers();
      spy.mockRestore();
    }
  });

  it("takes a message in continuation frames before auth, and counts what each adds on the wire", async () => {
    const r = await relay();
    const text = JSON.stringify({ t: "nonsense", pad: "x".repeat(LIMITS.preAuthFrameBytes - 40) });
    const inPieces = (size: number): Buffer => {
      const frames = [];
      for (let at = 0; at < text.length; at += size) frames.push(wsFrame(at === 0 ? 1 : 0, text.slice(at, at + size), undefined, at + size >= text.length));
      return Buffer.concat(frames);
    };
    const c = await raw(r.port, meshPath());
    // Each piece adds 6 bytes: a message of nearly 16 KiB fits in pieces of 16 bytes, and so does the next.
    for (let n = 1; n <= 2; n++) {
      c.socket.write(inPieces(16));
      await vi.waitFor(() => expect(c.text().split("unknown_type")).toHaveLength(n + 1));
    }
    // In pieces of one byte it is seven times its size, more than a socket may send before auth.
    c.socket.write(inPieces(1));
    await dropped(c);
    expect(c.text().split("unknown_type")).toHaveLength(3);
  });

  it("drops a signed-in client that leaves more unread than a full queue and a page of history", async () => {
    const r = await relay();
    const url = r.relayUrls[0]!;
    const seen = watchRelay();
    const { admin, member, roster, root } = await mesh(url);
    const writer = await session(url, member, roster, "writer");
    const atRelay = seen.of(writer.c);
    // The relay pushes to the writer without being asked, so making its requests wait is no help.
    const push = (seq: number) => root.c.send(seal(roster, admin, root, ["writer@laptop"], seq, member.id));
    push(1);
    await writer.c.nextOf("deliver");
    // 128 MiB for real would take the test's whole time: the amount is given instead.
    unread(atRelay, BACKLOG.maxBytes);
    push(2);
    expect((await writer.c.nextOf("deliver"))["cursor"]).toBe(2);
    unread(atRelay, BACKLOG.maxBytes + 1);
    push(3);
    expect((await writer.c.closed).code).toBe(1006);
    // The message waits for the session's next connection.
    const back = await session(url, member, roster, "writer", { sid: writer.sid, resume: writer.resume, cursor: 2 });
    expect((await back.c.nextOf("deliver"))["cursor"]).toBe(3);
  });

  it("keeps nothing in memory for a mesh id that was only dialled, and keeps a mesh that exists", async () => {
    const r = await relay();
    const url = r.relayUrls[0]!;
    const dialled = b64u.encode(randomBytes(16));
    const a = new Dial(`${url}/v1/${dialled}`);
    const b = new Dial(`${url}/v1/${dialled}`);
    await a.next();
    await b.next();
    expect(r.loadedMeshes()).toBe(1);
    a.ws.close();
    await a.closed;
    // One socket is still open on it, so it stays.
    expect(r.loadedMeshes()).toBe(1);
    b.ws.close();
    await vi.waitFor(() => expect(r.loadedMeshes()).toBe(0));

    const { root } = await mesh(url);
    root.c.ws.close();
    await root.c.closed;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(r.loadedMeshes()).toBe(1);
  });

  it("closes a socket that sends binary frames", async () => {
    const r = await relay();
    const c = new Dial(`${r.relayUrls[0]}/v1/${b64u.encode(new Uint8Array(16))}`);
    await c.next();
    c.ws.send(Buffer.from([1, 2, 3]));
    expect(await c.closed).toEqual({ code: 1003, reason: "text frames only" });
  });

  it("answers a hostile pre-auth frame as malformed and keeps serving other sockets", async () => {
    const r = await relay();
    const evil = new Dial(`${r.relayUrls[0]}/v1/${b64u.encode(randomBytes(16))}`);
    await evil.next();
    // A value whose length cannot convert to a primitive once made the frame parser throw and
    // took the whole relay process down before any authentication. JSON can carry one, as the
    // protocol's own tests send it (packages/protocol/test/hostile-length.test.ts).
    evil.send({ t: "auth", mesh: { length: { valueOf: 1, toString: 1 } } });
    expect(await evil.nextOf("error")).toMatchObject({ code: "malformed" });
    expect((await evil.closed).code).toBe(4008);
    // The relay is still up: a fresh socket on another mesh still gets its hello.
    const ok = new Dial(`${r.relayUrls[0]}/v1/${b64u.encode(randomBytes(16))}`);
    expect(await ok.next()).toMatchObject({ t: "hello" });
    ok.ws.close();
  });

  it("drops a socket that stops answering pings", async () => {
    const r = await relay({ heartbeatMs: 50 });
    const c = new Dial(`${r.relayUrls[0]}/v1/${b64u.encode(new Uint8Array(16))}`, { autoPong: false });
    await c.next();
    expect((await c.closed).code).toBe(1006);
  });

  it("keeps a socket that answers pings", async () => {
    const r = await relay({ heartbeatMs: 20 });
    const c = new Dial(`${r.relayUrls[0]}/v1/${b64u.encode(new Uint8Array(16))}`);
    await c.next();
    let pings = 0;
    c.ws.on("ping", () => void pings++);
    await vi.waitFor(() => expect(pings).toBeGreaterThanOrEqual(3));
    expect(c.ws.readyState).toBe(c.ws.OPEN);
  });

  it("runs expiry sweeps on a timer", async () => {
    const r = await relay({ tickMs: 20, limits: { authDeadlineMs: 30 } });
    const c = new Dial(`${r.relayUrls[0]}/v1/${b64u.encode(new Uint8Array(16))}`);
    await c.next();
    expect(await c.closed).toEqual({ code: 4001, reason: "auth timeout" });
  });

  const createFrom = async (url: string, xff: string) => {
    const g = createGenesisRoster({ name: "admin", keys: generateDeviceKeys(), now: Date.now() });
    const c = new Dial(`${url}/v1/${g.mesh}`, { headers: { "x-forwarded-for": xff } });
    await c.next();
    c.send({ t: "create", roster: g });
    const f = await c.next();
    c.ws.close();
    return f["t"] === "roster" ? "ok" : (f["code"] as string);
  };

  it("sweeps stored meshes nobody dialled since start, a few a tick, so their expired history goes", async () => {
    // A database an older relay wrote under the 7-day history: every mesh holds one row 4 days
    // old and one fresh row. More meshes than one tick sweeps, so the sweep has to wrap around.
    const path = join(await scratchDir(), "relay.db");
    const raw = new DatabaseSync(path);
    // Closed in `finally`: a handle left open makes the scratch cleanup fail with EBUSY on Windows.
    try {
      await sweepsStoredMeshes(path, raw);
    } finally {
      raw.close();
    }
  }, 30_000);

  async function sweepsStoredMeshes(path: string, raw: DatabaseSync) {
    const db = sqlDb(raw);
    migrate(db);
    const now = Date.now();
    const ids: string[] = [];
    for (let i = 0; i < STORED_SWEEP_MESHES * 2 + 1; i++) {
      const g = createGenesisRoster({ name: "admin", keys: generateDeviceKeys(), now });
      const store = new SqlStore(db, g.mesh);
      store.insertRoster({ seq: 1, hash: hash(g), json: JSON.stringify(g) });
      store.addHistory({ room: "#log", cur: 1, at: now - 4 * 86_400_000, msg: "{}" }, 100);
      store.addHistory({ room: "#log", cur: 2, at: now, msg: "{}" }, 100);
      ids.push(g.mesh);
    }
    const rows = (sql: string, ...params: number[]) => Number(db.one(sql, ...params)!["n"]);
    const expired = () => rows("SELECT COUNT(*) AS n FROM room_history WHERE at <= ?", Date.now() - LIMITS.roomHistoryLifetimeMs);
    expect(expired()).toBe(ids.length);
    const r = await relay({ db: path, tickMs: 10 });
    // A dialled mesh is held in memory and swept with the others; the stored sweep skips it.
    const dialled = new Dial(`${r.relayUrls[0]}/v1/${ids[0]}`);
    try {
      await dialled.next();
      await vi.waitFor(() => expect(expired()).toBe(0), { timeout: 20_000 });
      expect(rows("SELECT COUNT(*) AS n FROM room_history")).toBe(ids.length);
      // The stored meshes were swept, not loaded: only the dialled one is in memory.
      expect(r.loadedMeshes()).toBe(1);
    } finally {
      dialled.ws.close();
    }
  }

  it("ignores X-Forwarded-For by default, so the socket address is the rate-limit source", async () => {
    const r = await relay();
    const results: string[] = [];
    for (let i = 0; i < 11; i++) results.push(await createFrom(r.relayUrls[0]!, `10.0.0.${i}`));
    // Each create named a different mesh: the budget is shared across meshes.
    expect(results.at(-1)).toBe("limited");
  });

  it("refills the shared budget over time and forgets idle addresses", async () => {
    // As above: the faked tick runs the idle-address sweep exactly once, when advanced.
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    try {
      const r = await relay({ tickMs: 10, limits: { createJoinPerSourcePerHour: 1 } });
      expect(await createFrom(r.relayUrls[0]!, "x")).toBe("ok");
      expect(await createFrom(r.relayUrls[0]!, "x")).toBe("limited");
      vi.setSystemTime(Date.now() + 3_600_000);
      vi.advanceTimersByTime(10);
      expect(await createFrom(r.relayUrls[0]!, "x")).toBe("ok");
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads the last X-Forwarded-For entry when trustProxy is on", async () => {
    const r = await relay({ trustProxy: true });
    const results: string[] = [];
    for (let i = 0; i < 11; i++) results.push(await createFrom(r.relayUrls[0]!, `1.2.3.4, 10.0.0.${i}`));
    expect(results).toEqual(Array(11).fill("ok"));
    // Without the header it falls back to the socket address.
    const g = createGenesisRoster({ name: "admin", keys: generateDeviceKeys(), now: Date.now() });
    const c = new Dial(`${r.relayUrls[0]}/v1/${g.mesh}`);
    await c.next();
    c.send({ t: "create", roster: g });
    expect((await c.next())["t"]).toBe("roster");
  });

  it("counts an IPv6 client by its /64, so rotating addresses inside it draws no fresh budget", async () => {
    const r = await relay({ trustProxy: true });
    const results: string[] = [];
    for (let i = 0; i < 11; i++) results.push(await createFrom(r.relayUrls[0]!, `2001:db8:5:6::${i + 1}`));
    expect(results.at(-1)).toBe("limited");
    // Another /64 is another budget.
    expect(await createFrom(r.relayUrls[0]!, "2001:db8:5:7::1")).toBe("ok");
  });

  it("serves its public description at /v1/info, with or without a path prefix", async () => {
    const r = await relay({ createKey: "s3cret", maxMeshes: 2000, idleMeshDays: 90, limits: { blobBytesPerMeshPerDay: 25 * 1024 * 1024 }, offer: "Free during the preview" });
    const info = {
      v: 1,
      software: "worldinmotion-relay",
      version: RELAY_VERSION,
      create: "key",
      limits: { max_meshes: 2000, idle_mesh_days: 90, blob_bytes_per_mesh_per_day: 25 * 1024 * 1024 },
      offer: "Free during the preview",
      ci: false,
      ciPatterns: false,
    };
    expect(await get(r.port, "/v1/info")).toEqual({ status: 200, body: info });
    expect(await get(r.port, "/wim/v1/info?x=1")).toEqual({ status: 200, body: info });
    expect(JSON.stringify(await get(r.port, "/v1/info"))).not.toContain("s3cret");
    expect((await get(r.port, "/v1/info", "POST")).status).toBe(404);
    expect((await get((await relay()).port, "/v1/info")).body).toMatchObject({ create: "open", limits: { max_meshes: null, idle_mesh_days: null }, offer: null, ci: false });
    expect((await get((await relay({ ci: true })).port, "/v1/info")).body).toMatchObject({ ci: true, ciPatterns: true });
  });

  it("refuses create with full at the mesh cap, and keeps serving the meshes it holds", async () => {
    const r = await relay({ maxMeshes: 1 });
    const url = r.relayUrls[0]!;
    const { admin, roster } = await mesh(url);
    expect(await createFrom(url, "x")).toBe("full");
    const again = await session(url, admin, roster, "again");
    expect(again.ready["t"]).toBe("ready");
  });

  it("deletes a mesh no session has used for WIM_IDLE_MESH_DAYS, and keeps one in use", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const DAY = 86_400_000;
      const r = await relay({ idleMeshDays: 1, tickMs: 10 });
      const url = r.relayUrls[0]!;
      const idle = await mesh(url);
      idle.root.c.ws.close();
      await idle.root.c.closed;
      const busy = await mesh(url);
      // A socket still before auth on the idle mesh does not keep it alive; it is closed with it.
      const waiting = new Dial(`${url}/v1/${idle.roster.mesh}`);
      await waiting.next();
      vi.setSystemTime(Date.now() + DAY + 1_000);
      expect(await waiting.closed).toEqual({ code: 1001, reason: "mesh expired" });
      await vi.waitFor(() => expect(r.lines.some((l) => l.includes('"event":"expired"') && l.includes(idle.roster.mesh))).toBe(true));
      // The idle mesh is gone: its devices must create a new one.
      const gone = new Dial(`${url}/v1/${idle.roster.mesh}`);
      const hello = await gone.next();
      gone.send(signAuth({ relay: url, mesh: idle.roster.mesh, nonce: hello["nonce"], at: Date.now(), session: { name: "root", kind: "cli", sid: ulid(), resume: b64u.encode(randomBytes(32)) }, pin: rosterRef(idle.roster) }, idle.admin.keys));
      expect(await gone.nextOf("error")).toMatchObject({ code: "unauthorized", message: "unknown mesh" });
      // The mesh with a session online is kept, and its idle time starts when the session leaves.
      expect((await session(url, busy.admin, busy.roster, "still")).ready["t"]).toBe("ready");
      expect(r.lines.some((l) => l.includes('"event":"expired"') && l.includes(busy.roster.mesh))).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("deletes a mesh for an admin's mesh.delete: closes every socket with 4005, drops its rows, frees its place", async () => {
    const db = join(await scratchDir(), "relay.db");
    const lines: string[] = [];
    const r = await start({ db, port: 0, maxMeshes: 1, idleMeshDays: 30, tickMs: 10, log: (l) => void lines.push(l) });
    running.push(r);
    const url = r.relayUrls[0]!;
    const { admin, member, roster, root } = await mesh(url);
    const writer = await session(url, member, roster, "writer");
    const waiting = new Dial(`${url}/v1/${roster.mesh}`);
    await waiting.next();
    expect(await createFrom(url, "x")).toBe("full");
    // A member cannot, and its session keeps working.
    writer.c.send({ t: "mesh.delete", mesh: roster.mesh });
    expect(await writer.c.nextOf("error")).toEqual({ t: "error", code: "unauthorized", message: "only an admin device can delete the mesh", ref: "mesh.delete" });
    root.c.send({ t: "mesh.delete", mesh: roster.mesh });
    // A frame already on its way from the member when the mesh goes is dropped, not handled.
    writer.c.send({ t: "peers" });
    expect(await root.c.nextOf("mesh.deleted")).toEqual({ t: "mesh.deleted", mesh: roster.mesh });
    for (const c of [root.c, writer.c, waiting]) expect(await c.closed).toEqual({ code: 4005, reason: "mesh deleted" });
    expect(lines.some((l) => l.includes('"event":"deleted"') && l.includes(roster.mesh) && l.includes(admin.id))).toBe(true);
    expect(r.loadedMeshes()).toBe(0);
    // Its place in the mesh count is free again, and no row of it is left.
    expect(await createFrom(url, "x")).toBe("ok");
    const raw = new DatabaseSync(db);
    try {
      for (const table of ["rosters", "sessions", "relay_node_idle"]) {
        expect(raw.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE mesh = ?`).get(roster.mesh), table).toEqual({ n: 0 });
      }
    } finally {
      raw.close();
    }
    // The mesh is gone for every device.
    const gone = new Dial(`${url}/v1/${roster.mesh}`);
    const hello = await gone.next();
    gone.send(signAuth({ relay: url, mesh: roster.mesh, nonce: hello["nonce"], at: Date.now(), session: { name: "w", kind: "cli", sid: ulid(), resume: b64u.encode(randomBytes(32)) }, pin: rosterRef(roster) }, member.keys));
    expect(await gone.nextOf("error")).toMatchObject({ code: "unauthorized", message: "unknown mesh" });
  });

  it("starts the idle clock at start for meshes it already holds", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const db = join(await scratchDir(), "relay.db");
      const first = await start({ db, port: 0, log: () => {} });
      const { roster } = await mesh(first.relayUrls[0]!);
      await first.close();
      const lines: string[] = [];
      const second = await start({ db, port: 0, idleMeshDays: 2, tickMs: 10, log: (l) => void lines.push(l) });
      running.push(second);
      vi.setSystemTime(Date.now() + 86_400_000);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(lines.some((l) => l.includes('"event":"expired"'))).toBe(false);
      vi.setSystemTime(Date.now() + 86_400_000 + 1_000);
      await vi.waitFor(() => expect(lines.some((l) => l.includes('"event":"expired"') && l.includes(roster.mesh))).toBe(true));
    } finally {
      vi.useRealTimers();
    }
  });

  it("logs relay events with the mesh id", async () => {
    const r = await relay();
    const url = r.relayUrls[0]!;
    const { admin, roster, root } = await mesh(url);
    root.c.send({ t: "roster.publish", roster: nextRoster(roster, { revoke: [roster.devices[1]!.id] }, admin, Date.now()) });
    await root.c.nextOf("roster");
    await vi.waitFor(() => expect(r.lines.some((l) => l.includes('"event":"revoked"') && l.includes(roster.mesh))).toBe(true));
  });

  it("checks its configuration before listening", async () => {
    const db = join(await scratchDir(), "x.db");
    await expect(start({ db, port: 0, relayUrls: ["https://x"] })).rejects.toThrow(/invalid relay URL/);
    await expect(start({ db, port: 0, host: "10.1.2.3" })).rejects.toThrow(/set relayUrls/);
    await expect(start({ db, port: 0, lan: true, host: "127.0.0.1", relayUrls: ["ws://127.0.0.1:1"] })).rejects.toThrow(/wss only/);
    await expect(start({ db: ":memory:", port: 0, lan: true, host: "127.0.0.1" })).rejects.toThrow(/needs a database file/);
    const r = await relay();
    await expect(start({ db: ":memory:", port: r.port, log: () => {} })).rejects.toThrow(/EADDRINUSE/);
  });

  it("runs a transaction all or nothing, rolling back and rethrowing when it throws", () => {
    const db = sqlDb(new DatabaseSync(":memory:"));
    db.exec("CREATE TABLE t (v INTEGER)");
    db.transaction(() => db.exec("INSERT INTO t (v) VALUES (1)"));
    expect(() =>
      db.transaction(() => {
        db.exec("INSERT INTO t (v) VALUES (2)");
        throw new Error("stopped");
      }),
    ).toThrow("stopped");
    expect(db.all("SELECT v FROM t")).toEqual([{ v: 1 }]);
  });

  it("closes on SIGINT or SIGTERM and then exits", async () => {
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      const r = await start({ db: ":memory:", port: 0, log: () => {} });
      const listeners = new Map<string, () => void>();
      const exited = new Promise<number>((resolve) => {
        runUntilSignal(r, { once: (s, fn) => listeners.set(s, fn), exit: (code) => resolve(code) });
      });
      expect([...listeners.keys()]).toEqual(["SIGINT", "SIGTERM"]);
      listeners.get(signal)!();
      expect(await exited).toBe(0);
      const c = new Dial(`ws://127.0.0.1:${r.port}/v1/${b64u.encode(new Uint8Array(16))}`);
      await expect(c.opened()).rejects.toThrow();
    }
  });

  it("installs a last-resort guard that logs an unexpected error and keeps serving", async () => {
    const r = await start({ db: ":memory:", port: 0, log: () => {} });
    running.push(r);
    const errorHandlers = new Map<string, (err: unknown) => void>();
    let exited = false;
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    runUntilSignal(r, {
      once: () => {},
      exit: () => void (exited = true),
      on: (event, fn) => errorHandlers.set(event, fn),
    });
    expect([...errorHandlers.keys()]).toEqual(["uncaughtException", "unhandledRejection"]);
    errorHandlers.get("uncaughtException")!(new Error("boom"));
    errorHandlers.get("unhandledRejection")!("a bare string");
    // The guard logs and does not exit: the relay stays up, and other sockets keep being served.
    expect(exited).toBe(false);
    expect(spy).toHaveBeenNthCalledWith(1, JSON.stringify({ event: "uncaught", error: "boom" }));
    expect(spy).toHaveBeenNthCalledWith(2, JSON.stringify({ event: "unhandled_rejection", error: "a bare string" }));
    spy.mockRestore();
    const c = new Dial(`ws://127.0.0.1:${r.port}/v1/${b64u.encode(new Uint8Array(16))}`);
    await c.opened();
    c.ws.close();
  });

  it("logs to the console by default and accepts explicit relay URLs", async () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    const r = await start({ db: ":memory:", port: 0, relayUrls: ["wss://relay.example"] });
    running.push(r);
    expect(r.relayUrls).toEqual(["wss://relay.example"]);
    expect(spy).toHaveBeenCalledWith("wim-relay listening on wss://relay.example");
    spy.mockRestore();
  });
});
