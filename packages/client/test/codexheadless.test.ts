// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// The chat with nobody at it (codexheadless.ts) and the wake that goes to it (codexwake.ts), against
// a fake app-server: which chat takes a message, its permissions, what ends a turn, and who hears.

import { promises as fs } from "node:fs";
import { join } from "node:path";
import { ulid } from "@worldinmotion/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CHAT_FILE, CHAT_MAX_MS, CHAT_MAX_TURNS, headlessChat, type HeadlessSettings } from "../src/codexheadless.ts";
import { Backoff, check, connectCodex, KILL_FILE, REQUEST_MS, runPanelWake, TURN_MS, Turns, type PanelWakeOptions } from "../src/codexwake.ts";
import { MeshFiles } from "../src/mesh.ts";
import { SessionFiles, SessionKeys } from "../src/session.ts";
import { itemName, type SpoolItem } from "../src/spool.ts";
import { FakeCodex, NO_ANSWER } from "./codex-fake.ts";
import { FS, scratch } from "./helpers.ts";

const TRUSTED = "dev-trusted";
const MESH = "AAAAAAAAAAAAAAAAAAAAAA";
const PRIVATE = '[analytics]\nenabled = false\n[feedback]\nenabled = false\n[otel]\nmetrics_exporter = "none"\n';
const T0 = Date.UTC(2026, 11, 1);
const never = new Promise<void>(() => undefined);

vi.setConfig({ testTimeout: 30_000 });

const fakes: FakeCodex[] = [];
afterEach(async () => {
  for (const f of fakes.splice(0)) await f.stop();
});

/** A wim home with the session codex-panel, a fake app-server that makes chats c1, c2, ..., and the waker's options. */
async function world(settings: Partial<HeadlessSettings> = {}, extra: Partial<PanelWakeOptions> = {}) {
  const root = await scratch("cxhl");
  const dir = join(root, "meshes", MESH);
  await fs.mkdir(join(dir, "sessions"), { recursive: true });
  await fs.writeFile(join(dir, "mesh.json"), JSON.stringify({ v: 1, mesh: MESH, relay: "ws://127.0.0.1:4444", device: "dev-self", pin: { seq: 1, hash: "h" }, policy: { [TRUSTED]: "deliver" } }));
  const mesh = new MeshFiles(dir, FS);
  const files = new SessionFiles(mesh, ulid(), FS);
  await fs.mkdir(files.spoolDir, { recursive: true });
  await fs.writeFile(files.statePath, JSON.stringify({ v: 1, sid: files.sid, resume: "r", name: "codex-panel", kind: "cli" }));
  const codexConfig = join(root, "config.toml");
  await fs.writeFile(codexConfig, PRIVATE);
  const f = await FakeCodex.start();
  fakes.push(f);
  f.chats("c1", "c2", "c3");
  const lines: string[] = [];
  const told: Array<{ ids: readonly string[]; text: string; presence: string }> = [];
  const clock = { now: T0 };
  const presence = (): Promise<string> => fs.readFile(files.presencePath, "utf8").then((t) => t.trim(), () => "(none)");
  const now = (): number => clock.now;
  await new SessionKeys(mesh, FS, now).remember("cli:codex-panel", files.sid, "r");
  let cursor = 0;
  const item = async (fields: Partial<SpoolItem> = {}): Promise<string> => {
    const full = { cursor: ++cursor, kind: "msg", from: "peer@laptop", device: TRUSTED, id: ulid(), at: 1, rendered: "PEER TEXT", direct: true, ...fields };
    await fs.writeFile(join(files.spoolDir, itemName(full.cursor)), JSON.stringify(full));
    return full.id;
  };
  const read = (): Promise<void> => fs.writeFile(join(files.spoolDir, "cursor"), itemName(cursor));
  /** `turn/start` answers with turn `id`; the turn reads its mail and completes. */
  const reads = (id?: string): void =>
    void f.handlers.set("turn/start", (p, conn) => {
      void read().then(() => conn.send({ method: "turn/completed", params: { threadId: p["threadId"], turn: { id: id ?? "x", status: "completed" } } }));
      return id === undefined ? {} : { turn: { id } };
    });
  reads("t1");
  const tell = async (ids: readonly string[], text: string): Promise<void> => void told.push({ ids, text, presence: await presence() });
  const o: PanelWakeOptions = {
    name: "codex-panel",
    backoff: new Backoff(),
    turns: new Turns(),
    sock: f.path,
    mesh,
    fsEnv: FS,
    home: root,
    codexConfig,
    drain: async () => files,
    connect: (sock) => connectCodex(sock, "0.0.0-test"),
    now,
    // Only the limits are waited for, and only a test that sets its own `delay` reaches one.
    delay: () => never,
    signal: new AbortController().signal,
    out: (l) => void lines.push(l.replace(/^\S+Z /, "")),
    debug: false,
    once: true,
    headless: headlessChat({ auto: false, cwd: "/work/app", sandbox: "read-only", ...settings }, FS, now, tell),
    ...extra,
  };
  const state = async (): Promise<Record<string, unknown>> => JSON.parse(await fs.readFile(join(files.dir, CHAT_FILE), "utf8")) as Record<string, unknown>;
  const save = (s: unknown): Promise<void> => fs.writeFile(join(files.dir, CHAT_FILE), JSON.stringify(s));
  const calls = (method: string): Record<string, unknown>[] => f.calls.filter((c) => c.method === method).map((c) => c.params);
  return { root, files, f, o, item, read, reads, lines, told, clock, presence, state, save, calls };
}

/** Codex asks for something mid-turn; the turn completes once it is told to stop, unless `deaf`. */
function asks(f: FakeCodex, request: (thread: unknown) => Record<string, unknown>, deaf = false): void {
  f.handlers.set("turn/start", (p, conn) => {
    setImmediate(() => conn.send(request(p["threadId"])));
    return { turn: { id: "t1" } };
  });
  f.handlers.set("turn/interrupt", (p, conn) => {
    if (!deaf) conn.send({ method: "turn/completed", params: { threadId: p["threadId"], turn: { id: p["turnId"], status: "interrupted" } } });
    return {};
  });
}

const PERMISSIONS = { cwd: "/work/app", sandbox: "read-only", approvalPolicy: "never" };
const WOKE = (n: number): string => `(${n} messages, 0 notices waiting); the turn`;

describe("the headless chat", () => {
  it("is made for the first message with no chat open, with its own permissions, and goes on with the next, also after a restart", async () => {
    const w = await world();
    await w.item();
    expect(await check(w.o)).toEqual({ woke: `woke the headless chat c1 ${WOKE(1)} completed` });
    expect(w.calls("thread/start")).toEqual([PERMISSIONS]);
    expect(w.calls("turn/start")).toMatchObject([{ threadId: "c1", cwd: "/work/app", approvalPolicy: "never", sandboxPolicy: { type: "readOnly", networkAccess: false } }]);
    expect(Object.keys(w.calls("turn/start")[0]!).sort()).toEqual(["approvalPolicy", "cwd", "input", "sandboxPolicy", "threadId"]);
    expect(JSON.stringify(w.calls("turn/start"))).toContain("This chat reads worldinmotion as the session codex-panel");
    expect(JSON.stringify(w.f.calls)).not.toContain("PEER TEXT");
    expect(w.lines).toEqual(["started the headless chat c1: the session has none yet"]);
    expect(await w.presence()).toMatch(/^idle \d+$/);
    // The same message starts no second turn; another waker process goes on in the same chat.
    expect(await check(w.o)).toEqual({ why: "nothing waiting that may wake" });
    await w.item();
    expect(await check({ ...w.o, turns: new Turns(), backoff: new Backoff() })).toMatchObject({ woke: expect.stringContaining("chat c1") });
    expect(w.calls("thread/resume")).toEqual([{ threadId: "c1", ...PERMISSIONS }]);
    expect(await w.state()).toEqual({ v: 1, thread: "c1", made: T0, turns: 2 });
    expect(w.told).toEqual([]);
  });

  it("takes workspace-write, a model and an effort when the person chose them", async () => {
    const w = await world({ sandbox: "workspace-write", model: "m", effort: "high" });
    await w.item();
    await check(w.o);
    expect(w.calls("thread/start")).toEqual([{ ...PERMISSIONS, sandbox: "workspace-write" }]);
    expect(w.calls("turn/start")).toMatchObject([{ sandboxPolicy: { type: "workspaceWrite", writableRoots: [], networkAccess: false }, model: "m", effort: "high" }]);
  });

  it("starts no turn unless Codex says that the permissions hold, and gives the wake back", async () => {
    const w = await world();
    await w.item();
    const good = { thread: { id: "c1" }, approvalPolicy: "never", sandbox: { type: "readOnly" } };
    const bad: unknown[] = [{ ...good, approvalPolicy: "on-request" }, { ...good, sandbox: { type: "dangerFullAccess" } }, { ...good, sandbox: { type: "readOnly", networkAccess: true } }, { ...good, sandbox: null }, { thread: { id: "c1" } }];
    for (const answer of bad) {
      w.f.handlers.set("thread/start", () => answer);
      expect(await check({ ...w.o, backoff: new Backoff() })).toEqual({ why: "the app-server: Codex did not confirm that the headless chat has the sandbox read-only without network and asks for no approval, so no turn starts" });
    }
    for (const answer of [null, {}, { ...good, thread: { id: 7 } }]) {
      w.f.handlers.set("thread/start", () => answer);
      expect(await check({ ...w.o, backoff: new Backoff() })).toEqual({ why: "the app-server: Codex made no new chat" });
    }
    expect(w.calls("turn/start")).toEqual([]);
    w.f.handlers.set("thread/start", () => good);
    expect(await check(w.o)).toMatchObject({ woke: expect.any(String) });
  });

  it("is made anew, and the log says why, when it is gone, old, long or has other permissions", async () => {
    const w = await world();
    const wake = async (state: Record<string, unknown>): Promise<string | undefined> => {
      w.f.chats("new");
      w.lines.length = 0;
      await w.save({ v: 1, thread: "was", made: T0, turns: 1, ...state });
      await w.item();
      expect(await check(w.o)).toMatchObject({ woke: expect.stringContaining("chat new") });
      expect(await w.state()).toMatchObject({ thread: "new", turns: 1, left: "was" });
      return w.lines[0];
    };
    expect(await wake({})).toBe("started the headless chat new: Codex could not resume the last one (no such thread)");
    expect(await wake({ made: T0 - CHAT_MAX_MS })).toBe("started the headless chat new: the last one is 7 days old");
    expect(await wake({ turns: CHAT_MAX_TURNS })).toBe(`started the headless chat new: the last one had ${CHAT_MAX_TURNS} turns`);
    w.f.chats("new");
    const start = w.f.handlers.get("thread/start")!;
    w.f.chats = () => {
      w.f.handlers.set("thread/start", start);
      w.f.handlers.set("thread/resume", () => ({ thread: { id: "was" }, approvalPolicy: "on-request", sandbox: { type: "workspaceWrite" } }));
    };
    expect(await wake({})).toBe("started the headless chat new: the last one no longer has the permissions wim gave it");
  });

  it("is not left when Codex gives no answer to the resume", async () => {
    const w = await world();
    await w.save({ v: 1, thread: "c9", made: T0, turns: 1 });
    await w.item();
    w.f.handlers.set("thread/resume", (_p, conn) => (conn.ws.terminate(), NO_ANSWER));
    expect(await check(w.o)).toEqual({ why: "the app-server: the app-server closed the connection" });
    expect(await w.state()).toMatchObject({ thread: "c9" });
    expect(w.calls("thread/start")).toEqual([]);
  });

  it("reads a damaged file as no chat, and takes no turn when it cannot write one down", async () => {
    const w = await world();
    for (const bad of ["{", JSON.stringify({ v: 2, thread: "c9", made: 1, turns: 1 }), JSON.stringify({ v: 1, thread: 7 }), JSON.stringify({ v: 1, thread: "c9", made: "x" }), JSON.stringify({ v: 1, thread: "c9", made: 1 })]) {
      await fs.writeFile(join(w.files.dir, CHAT_FILE), bad);
      w.f.chats("n");
      await w.item();
      expect(await check(w.o)).toMatchObject({ woke: expect.stringContaining("chat n") });
    }
    await fs.rm(join(w.files.dir, CHAT_FILE));
    await fs.mkdir(join(w.files.dir, CHAT_FILE));
    const turns = w.calls("turn/start").length;
    w.f.chats("n");
    await w.item();
    expect(await check(w.o)).toMatchObject({ why: expect.stringMatching(/^the app-server: /) });
    expect(w.calls("turn/start")).toHaveLength(turns);
  });

  it("keeps the guards: the kill switch, and a session with no record yet", async () => {
    const w = await world();
    await w.item();
    await fs.writeFile(join(w.root, KILL_FILE), "");
    expect(await check(w.o)).toMatchObject({ why: expect.stringContaining("the kill switch") });
    await fs.rm(join(w.root, KILL_FILE));
    await fs.rm(w.files.statePath);
    expect(await check(w.o)).toMatchObject({ woke: expect.stringContaining("chat c1") });
  });

  it("says its mode when it starts", async () => {
    const w = await world();
    await runPanelWake(w.o);
    expect(w.lines[0]).toBe(`wim codex panel-wake (experimental): answers in a chat of its own, in /work/app, sandbox read-only on ${w.f.path} for the session codex-panel, one check.`);
    const a = await world({ auto: true });
    await runPanelWake(a.o);
    expect(a.lines[0]).toContain("answers in an open idle chat, else in a chat of its own");
  });
});

describe("which chat takes a message", () => {
  it("headless: never an open chat, and a turn the person runs in one holds nothing", async () => {
    const w = await world();
    w.f.threads([{ id: "open", status: "active" }, { id: "idle", status: "idle" }]);
    await w.item();
    expect(await check(w.o)).toMatchObject({ woke: expect.stringContaining("the headless chat c1") });
    // A turn running in the headless chat itself, the person's say, does.
    w.f.threads([{ id: "c1", status: "active" }]);
    await w.item();
    expect(await check(w.o)).toEqual({ why: "a turn is running in Codex" });
  });

  it("auto: an open idle chat with its own permissions, else the headless one; a running turn waits", async () => {
    const w = await world({ auto: true });
    w.f.threads([{ id: "open", status: "idle" }]);
    w.f.handlers.set("thread/resume", () => ({ thread: { id: "open" } }));
    await w.item();
    expect(await check(w.o)).toEqual({ woke: `woke thread open ${WOKE(1)} completed` });
    expect(Object.keys(w.calls("turn/start")[0]!).sort()).toEqual(["input", "threadId"]);
    expect(w.calls("thread/resume")).toEqual([{ threadId: "open" }]);
    expect(await check(w.o)).toEqual({ why: "nothing waiting that may wake" });
    expect(w.calls("turn/start")).toHaveLength(1);
    await w.item();
    w.f.threads([{ id: "open", status: "active" }]);
    expect(await check(w.o)).toEqual({ why: "a turn is running in Codex" });
    w.f.threads([{ id: "open", status: "systemError" }]);
    expect(await check(w.o)).toMatchObject({ woke: expect.stringContaining("the headless chat c1") });
    // The headless chat, still loaded, is not taken for an open one, nor is the one it replaced.
    w.f.chats("c2");
    w.f.threads([{ id: "c1", status: "idle" }]);
    await w.item();
    expect(await check(w.o)).toMatchObject({ woke: expect.stringContaining("the headless chat c2") });
    w.f.threads([{ id: "c1", status: "active" }, { id: "c2", status: "idle" }]);
    await w.item();
    expect(await check(w.o)).toMatchObject({ woke: expect.stringContaining("the headless chat c2") });
    expect(await w.state()).toMatchObject({ thread: "c2", left: "c1" });
  });
});

describe("a turn that nobody can help", () => {
  it.each([
    ["a command", (threadId: unknown) => ({ id: 1, method: "item/commandExecution/requestApproval", params: { threadId } })],
    ["an older request", (conversationId: unknown) => ({ id: "s", method: "execCommandApproval", params: { conversationId } })],
    ["one that names no chat", () => ({ id: 2, method: "x/new" })],
  ])("is stopped when it asks for %s, the request refused, and the sender told", async (_what, request) => {
    const w = await world();
    const id = await w.item();
    asks(w.f, request);
    const { method } = request("c1") as { method: string };
    expect(await check(w.o)).toEqual({ woke: `woke the headless chat c1 ${WOKE(1)} asked for something only a person can give ("${method}"), and nobody is there: it was stopped` });
    const answer = w.f.frames.map((t) => JSON.parse(t) as Record<string, unknown>).find((m) => m["error"] !== undefined);
    expect(answer).toEqual({ id: request("c1").id, error: { code: -32000, message: expect.stringContaining("nothing is approved") } });
    expect(w.calls("turn/interrupt")).toEqual([{ threadId: "c1", turnId: "t1" }]);
    expect(w.told).toEqual([{ ids: [id], text: expect.stringContaining("needed an approval, which nobody is there to give, and was stopped"), presence: "busy-mesh" }]);
    expect(await w.presence()).toMatch(/^idle \d+$/);
    // It does not block the next message, in the same chat.
    w.reads("t2");
    await w.item();
    expect(await check(w.o)).toMatchObject({ woke: expect.stringContaining("chat c1") });
  });

  it("leaves a request about another chat to the panel", async () => {
    const w = await world();
    await w.item();
    w.f.handlers.set("turn/start", (p, conn) => {
      conn.send({ id: 1, method: "item/fileChange/requestApproval", params: { threadId: "other" } });
      void w.read().then(() => conn.send({ method: "turn/completed", params: { threadId: p["threadId"], turn: { id: "t1" } } }));
      return { turn: { id: "t1" } };
    });
    expect(await check(w.o)).toEqual({ woke: `woke the headless chat c1 ${WOKE(1)} completed` });
    expect(w.f.frames.some((t) => t.includes('"error"'))).toBe(false);
  });

  it("is stopped when it runs too long, also one with no id, and one that does not stop leaves its chat at the next check", async () => {
    // Both limits pass at once: the turn's, then the wait for it to stop.
    const w = await world({ auto: true }, { delay: async () => undefined });
    await w.item();
    w.f.handlers.set("turn/start", () => ({ turn: { id: "t1" } }));
    w.f.handlers.set("turn/interrupt", () => ({ error: { message: "no" } }));
    expect(await check(w.o)).toEqual({ woke: `woke the headless chat c1 ${WOKE(1)} did not complete within 30 minutes: it did not stop when told to, and the session stays marked busy-mesh` });
    expect(w.told).toMatchObject([{ text: expect.stringContaining("ran too long and was stopped") }]);
    expect(await w.presence()).toBe("busy-mesh");
    expect(await w.state()).toMatchObject({ turn: { id: "t1", until: T0 } });
    w.f.threads([{ id: "c1", status: "active" }]);
    w.reads("t2");
    await w.item();
    expect(await check({ ...w.o, delay: () => never })).toMatchObject({ woke: expect.stringContaining("the headless chat c2") });
    expect(w.lines).toContain("left the headless chat c1: its last turn did not end in time");
    expect(w.calls("turn/interrupt")).toHaveLength(2);
    expect(await w.state()).toMatchObject({ thread: "c2", left: "c1" });
    // One that Codex named no id for cannot be told to stop.
    w.f.handlers.set("turn/start", () => ({}));
    await w.item();
    expect(await check(w.o)).toMatchObject({ woke: expect.stringContaining("it did not stop when told to") });
    w.f.threads([{ id: "c2", status: "active" }]);
    expect(await check(w.o)).toMatchObject({ why: "nothing new since the last announcement" });
    expect(w.calls("turn/interrupt")).toHaveLength(2);
    // Left with no new chat made yet: still not an open one.
    expect(await w.state()).toEqual({ v: 1, left: "c2" });
    w.f.threads([{ id: "c2", status: "idle" }]);
    w.reads("t4");
    await w.item();
    expect(await check({ ...w.o, delay: () => never })).toMatchObject({ woke: expect.stringContaining("the headless chat c3") });
  });

  it("lets a turn an earlier waker started run to its limit, then stops it", async () => {
    const w = await world();
    const until = T0 + TURN_MS;
    await w.save({ v: 1, thread: "c9", made: T0, turns: 1, turn: { id: "old", until } });
    w.f.threads([{ id: "c9", status: "active" }]);
    await w.item();
    w.clock.now = until - 1;
    expect(await check(w.o)).toEqual({ why: "a turn is running in Codex" });
    expect(w.calls("turn/interrupt")).toEqual([]);
    w.clock.now = until;
    expect(await check(w.o)).toMatchObject({ woke: expect.stringContaining("chat c1") });
    expect(w.calls("turn/interrupt")).toEqual([{ threadId: "c9", turnId: "old" }]);
    // One seen to be over is forgotten, so a later turn of the person's is not taken for it.
    await w.save({ v: 1, thread: "c1", made: T0, turns: 1, turn: { until: "x" } });
    expect(await check(w.o)).toMatchObject({ why: "nothing waiting that may wake" });
    await w.save({ v: 1, thread: "c1", made: T0, turns: 1, left: "c9", turn: { id: "old", until } });
    w.f.threads([{ id: "c1", status: "idle" }]);
    await check(w.o);
    expect(await w.state()).toEqual({ v: 1, thread: "c1", made: T0, turns: 1, left: "c9" });
  });

  it("is left as it is when the connection drops or the waker stops, and nobody is told", async () => {
    const w = await world();
    await w.item();
    w.f.handlers.set("turn/start", (_p, conn) => (setImmediate(() => conn.ws.terminate()), { turn: { id: "t1" } }));
    expect(await check(w.o)).toEqual({ woke: `woke the headless chat c1 ${WOKE(1)} was lost: the connection closed first, and the session stays marked busy-mesh` });
    expect(await w.state()).toMatchObject({ turn: { id: "t1", until: T0 } });
    const stop = new AbortController();
    w.f.handlers.set("turn/start", () => (setImmediate(() => stop.abort()), { turn: { id: "t1" } }));
    await w.item();
    expect(await check({ ...w.o, signal: stop.signal })).toMatchObject({ woke: expect.stringContaining("was left running: the waker stopped") });
    expect(w.calls("turn/interrupt")).toEqual([]);
    expect(w.told).toEqual([]);
  });

  it("says when the connection drops while it is told to stop", async () => {
    const w = await world();
    await w.item();
    asks(w.f, (threadId) => ({ id: 1, method: "item/tool/requestUserInput", params: { threadId } }));
    w.f.handlers.set("turn/interrupt", (_p, conn) => (conn.ws.terminate(), NO_ANSWER));
    expect(await check(w.o)).toMatchObject({ woke: expect.stringContaining("it did not stop when told to") });
  });

  it("waits no longer than a request may take for a turn to stop", async () => {
    const waits: number[] = [];
    const w = await world({}, { delay: (ms) => (waits.push(ms), ms === REQUEST_MS ? Promise.resolve() : never) });
    await w.item();
    asks(w.f, (threadId) => ({ id: 1, method: "item/permissions/requestApproval", params: { threadId } }), true);
    expect(await check(w.o)).toMatchObject({ woke: expect.stringContaining("it did not stop when told to") });
    expect(waits).toEqual([TURN_MS, REQUEST_MS]);
  });

  it("tells the sender when the turn ends with the message unread, but not for results, derived text, rooms or notices", async () => {
    const w = await world();
    w.f.turns("t1");
    const msg = await w.item();
    const task = await w.item({ kind: "task", informs: true });
    const file = await w.item({ kind: "file" });
    await w.item({ kind: "result" });
    await w.item({ informs: true });
    const { direct: _d, ...room } = { direct: true };
    await w.item({ ...room, direct: undefined as never });
    await w.item({ kind: "notice", watched: TRUSTED });
    expect(await check(w.o)).toEqual({ woke: "woke the headless chat c1 (6 messages, 1 notices waiting); the turn completed, but left 7 of them unread: let Codex run wim inbox (docs/peers.md, answering with no panel open)" });
    expect(w.told).toEqual([{ ids: [msg, task, file], text: expect.stringContaining("ended without reading it"), presence: "busy-mesh" }]);
    // Nobody to tell: a result alone.
    await w.read();
    await w.item({ kind: "result" });
    expect(await check(w.o)).toMatchObject({ woke: expect.stringContaining("left 1 of them unread") });
    expect(w.told).toHaveLength(1);
  });

  it("says in the log when the sender could not be told, or the mail not looked at", async () => {
    const w = await world();
    w.o.headless!.tell = () => Promise.reject(new Error("the relay is down"));
    w.f.turns("t1");
    await w.item();
    await check(w.o);
    expect(w.lines).toContain("the sender was not told: the relay is down");
    await w.item();
    w.f.handlers.set("turn/start", async (p, conn) => {
      await fs.writeFile(join(w.root, "meshes", MESH, "mesh.json"), "{");
      setImmediate(() => conn.send({ method: "turn/completed", params: { threadId: p["threadId"], turn: { id: "t1" } } }));
      return { turn: { id: "t1" } };
    });
    expect(await check(w.o)).toMatchObject({ woke: expect.stringMatching(/the turn completed$/) });
  });

  it("goes on when the chat's file is gone or cannot be written during the turn", async () => {
    const w = await world();
    await w.item();
    const inner = w.f.handlers.get("turn/start")!;
    const file = join(w.files.dir, CHAT_FILE);
    w.f.handlers.set("turn/start", async (p, conn) => {
      await fs.rm(file);
      return inner(p, conn);
    });
    expect(await check(w.o)).toMatchObject({ woke: expect.stringMatching(/completed$/) });
    w.o.headless = { ...w.o.headless!, started: () => Promise.reject(new Error("disk")), over: () => Promise.reject(new Error("disk")) };
    w.f.handlers.set("turn/start", inner);
    await w.item();
    expect(await check(w.o)).toMatchObject({ woke: expect.stringMatching(/completed$/) });
  });

  it("ends its check-ins before the sender is told, in a waker that stays", async () => {
    let draining = 0;
    let most = 0;
    const w = await world({}, { once: false });
    w.o.drain = async () => {
      draining++;
      await new Promise((resolve) => setImmediate(resolve));
      draining--;
      return w.files;
    };
    w.o.delay = (_ms, over) => new Promise((resolve) => (over?.aborted === true ? resolve() : over?.addEventListener("abort", () => resolve(), { once: true })));
    w.o.headless!.tell = async () => void (most = Math.max(most, draining + 1));
    w.f.turns("t1");
    await w.item();
    expect(await check(w.o)).toMatchObject({ woke: expect.stringContaining("unread") });
    expect(most).toBe(1);
  });
});
