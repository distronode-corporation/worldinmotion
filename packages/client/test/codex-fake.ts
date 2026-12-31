// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// A fake Codex app-server control socket: WebSocket over a Unix socket (a named pipe on Windows),
// one JSON-RPC message per text frame and no `jsonrpc` field, as codex-rs app-server-transport
// speaks it. Each method is answered by a handler the test sets; every request is recorded.

import { createServer, type Server } from "node:http";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { WebSocketServer, type WebSocket } from "ws";

/** What a handler returns: a result, or `{ error }` for an error answer, or `NO_ANSWER`. */
export const NO_ANSWER = Symbol("no answer");
export type Answer = unknown;
export type Handler = (params: Record<string, unknown>, conn: FakeConn) => Answer | Promise<Answer>;

export type FakeConn = { ws: WebSocket; raw: Socket; send(msg: unknown): void };

export const UA_179 = "codex_vscode/0.179.0 (Mac OS 15.6.0; x86_64) vscode/1.107.0";

/** A socket path that fits the Unix limit (about 104 bytes on macOS). */
export function socketPath(): string {
  const tag = randomBytes(6).toString("hex");
  return process.platform === "win32" ? `\\\\.\\pipe\\wim-codex-test-${tag}` : join(tmpdir(), `wcx-${tag}.sock`);
}

export class FakeCodex {
  readonly path: string;
  readonly calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  readonly conns: FakeConn[] = [];
  /** Lines (text frames) received, for the bridge tests. */
  readonly frames: string[] = [];
  readonly handlers = new Map<string, Handler>();
  private readonly server: Server;
  private readonly wss: WebSocketServer;

  private constructor(path: string) {
    this.path = path;
    this.server = createServer();
    this.wss = new WebSocketServer({ server: this.server });
    this.wss.on("connection", (ws, req) => {
      const conn: FakeConn = { ws, raw: req.socket, send: (msg) => ws.send(typeof msg === "string" ? msg : JSON.stringify(msg)) };
      this.conns.push(conn);
      ws.on("message", (data) => void this.onText(conn, String(data)));
    });
    this.handlers.set("initialize", () => ({ userAgent: UA_179, codexHome: "/home/u/.codex", platformFamily: "unix", platformOs: "macos" }));
    this.handlers.set("thread/loaded/list", () => ({ data: [], nextCursor: null }));
    this.handlers.set("thread/resume", () => ({ thread: { id: "t" } }));
  }

  static async start(path = socketPath()): Promise<FakeCodex> {
    const f = new FakeCodex(path);
    await new Promise<void>((resolve) => f.server.listen(path, resolve));
    return f;
  }

  /** Loaded threads, as `thread/loaded/list` and `thread/list` describe them. */
  threads(rows: Array<{ id: string; status: string; updatedAt?: number; recencyAt?: number; createdAt?: number; turns?: unknown }>): void {
    this.handlers.set("thread/read", (p) => {
      const r = rows.find((x) => x.id === p["threadId"]);
      return r === undefined ? { error: { code: -32600, message: "no such thread" } } : { thread: { id: r.id, status: { type: r.status }, updatedAt: 1, ...(p["includeTurns"] === true ? { turns: r.turns } : {}) } };
    });
    this.handlers.set("thread/loaded/list", () => ({ data: rows.map((r) => r.id), nextCursor: null }));
    this.handlers.set("thread/list", () => ({ data: rows.map((r) => ({ id: r.id, status: { type: r.status }, updatedAt: r.updatedAt ?? 1, recencyAt: r.recencyAt ?? null, createdAt: r.createdAt ?? null, preview: "ignored", cwd: "/x" })), nextCursor: null }));
  }

  /** `turn/start` answers with turn `id`, then (unless `complete` is false) completes it on the thread. */
  turns(id: string | undefined, complete = true): void {
    this.handlers.set("turn/start", (params, conn) => {
      if (complete) setTimeout(() => conn.send({ method: "turn/completed", params: { threadId: params["threadId"], turn: { id: id ?? "unnamed", status: "completed" } } }), 5);
      return id === undefined ? {} : { turn: { id, status: "inProgress" } };
    });
  }

  /**
   * `thread/start` makes chats with these ids, and `thread/resume` takes only those: both answer
   * with the permissions they were asked for, as Codex does.
   */
  chats(...ids: string[]): void {
    const made = new Set<string>();
    const answer = (id: string, p: Record<string, unknown>) => ({ thread: { id }, cwd: p["cwd"], approvalPolicy: p["approvalPolicy"], sandbox: { type: p["sandbox"] === "read-only" ? "readOnly" : "dangerFullAccess", networkAccess: false } });
    this.handlers.set("thread/start", (p) => {
      const id = ids.shift()!;
      made.add(id);
      return answer(id, p);
    });
    this.handlers.set("thread/resume", (p) => (made.has(p["threadId"] as string) ? answer(p["threadId"] as string, p) : { error: { code: -32600, message: `no rollout found for thread id ${String(p["threadId"])}` } }));
  }

  methods(): string[] {
    return this.calls.map((c) => c.method);
  }

  private async onText(conn: FakeConn, text: string): Promise<void> {
    this.frames.push(text);
    let msg: { id?: number; method?: string; params?: Record<string, unknown> };
    try {
      msg = JSON.parse(text) as typeof msg;
    } catch {
      return;
    }
    if (typeof msg.method !== "string") return;
    this.calls.push({ method: msg.method, params: msg.params ?? {} });
    if (msg.id === undefined) return;
    const handler = this.handlers.get(msg.method);
    const answer = handler === undefined ? { error: { code: -32601, message: `no ${msg.method}` } } : await handler(msg.params ?? {}, conn);
    if (answer === NO_ANSWER) return;
    const isError = typeof answer === "object" && answer !== null && "error" in answer;
    conn.send(isError ? { id: msg.id, ...(answer as object) } : { id: msg.id, result: answer });
  }

  async stop(): Promise<void> {
    for (const c of this.conns) c.ws.terminate();
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}
