// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// The chat with nobody at it (codexheadless.ts) and the wake that goes to it (codexwake.ts), against
// a fake app-server: which chat takes a message, its permissions, what ends a turn, and who hears.

import { promises as fs } from "node:fs";
import { basename, delimiter, join } from "node:path";
import { ulid } from "@worldinmotion/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CHAT_MAX_MS, CHAT_MAX_TURNS, findWim, HEADLESS_CONFIG, headlessChat, headlessRules, OVERDUE, STATE_FILE, STUCK, type HeadlessPlace } from "../src/codexheadless.ts";
import { Backoff, check, connectCodex, controlSocket, KILL_FILE, REQUEST_MS, runPanelWake, TURN_MS, Turns, WAKES_FILE, WAKES_PER_HOUR, type PanelWakeOptions } from "../src/codexwake.ts";
import { MeshFiles } from "../src/mesh.ts";
import { SessionFiles } from "../src/session.ts";
import { itemName, Spool, type SpoolItem } from "../src/spool.ts";
import { announced, ANNOUNCED_TTL_MS, NOTHING_NEW } from "../src/wake.ts";
import { FakeCodex, NO_ANSWER } from "./codex-fake.ts";
import { fsOps, LOCK_HEARTBEAT_MS } from "../src/fsx.ts";
import { FS, LIVE_PID, scratch, until } from "./helpers.ts";

const TRUSTED = "dev-trusted";
const MESH = "AAAAAAAAAAAAAAAAAAAAAA";
const T0 = Date.UTC(2026, 11, 1);
/** The session of `world`, as the file names it. */
const ME = `${MESH}/codex-headless`;
const RULES = headlessRules("/opt/bin/wim", "codex-headless", MESH);
/** The session's entry in the announce record. */
const KEY = "codex-panel\0codex-headless";
const never = new Promise<void>(() => undefined);

vi.setConfig({ testTimeout: 30_000 });

const fakes: FakeCodex[] = [];
afterEach(async () => {
  for (const f of fakes.splice(0)) await f.stop();
});

/** A wim home with the session codex-headless, a Codex home of its own, a fake app-server that makes chats c1, c2, ..., and the waker's options. */
async function world(place: Partial<HeadlessPlace> = {}, extra: Partial<PanelWakeOptions> = {}) {
  const root = await scratch("cxhl");
  const dir = join(root, "meshes", MESH);
  await fs.mkdir(join(dir, "sessions"), { recursive: true });
  await fs.writeFile(join(dir, "mesh.json"), JSON.stringify({ v: 1, mesh: MESH, relay: "ws://127.0.0.1:4444", device: "dev-self", pin: { seq: 1, hash: "h" }, policy: { [TRUSTED]: "deliver" } }));
  const mesh = new MeshFiles(dir, FS);
  const files = new SessionFiles(mesh, ulid(), FS);
  await fs.mkdir(files.spoolDir, { recursive: true });
  await fs.writeFile(files.statePath, JSON.stringify({ v: 1, sid: files.sid, resume: "r", name: "codex-headless", kind: "cli" }));
  const home = join(root, "codex");
  const owner = join(dir, "codex-headless-codex-headless.json");
  const codexConfig = join(home, "config.toml");
  const rules = join(home, "rules", "default.rules");
  await fs.mkdir(join(home, "rules"), { recursive: true });
  await fs.writeFile(codexConfig, HEADLESS_CONFIG);
  await fs.writeFile(rules, RULES);
  const f = await FakeCodex.start();
  fakes.push(f);
  f.chats("c1", "c2", "c3");
  const lines: string[] = [];
  const told: Array<{ ids: readonly string[]; text: string; presence: string }> = [];
  const clock = { now: T0 };
  const presence = (): Promise<string> => fs.readFile(files.presencePath, "utf8").then((t) => t.trim(), () => "(none)");
  const now = (): number => clock.now;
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
    name: "codex-headless",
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
    headless: headlessChat({ home, session: ME, owner, cwd: "/work/app", rules: RULES, theirs: [], env: FS, now, ...place }, tell),
    ...extra,
  };
  const path = join(home, STATE_FILE);
  const state = async (): Promise<Record<string, unknown>> => JSON.parse(await fs.readFile(path, "utf8")) as Record<string, unknown>;
  /** Writes the chat `thread` there, one made now with a turn behind it unless a field says otherwise. */
  const save = (thread: string, fields: Record<string, unknown> = {}, turn?: Record<string, unknown>): Promise<void> => fs.writeFile(path, JSON.stringify({ v: 1, chat: { thread, session: ME, made: T0, turns: 1, ...fields }, ...(turn === undefined ? {} : { turn: { thread, ...turn } }) }));
  const calls = (method: string): Record<string, unknown>[] => f.calls.filter((c) => c.method === method).map((c) => c.params);
  return { root, home, owner, tell, rules, codexConfig, path, files, f, o, item, read, reads, lines, told, clock, presence, state, save, calls };
}

/** The chat `thread` as the file holds it. */
const chat = (thread: string, turns: number): Record<string, unknown> => ({ thread, session: ME, made: T0, turns });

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
    expect(JSON.stringify(w.calls("turn/start"))).toContain("This chat reads worldinmotion as the session codex-headless");
    expect(JSON.stringify(w.f.calls)).not.toContain("PEER TEXT");
    expect(w.lines).toEqual(["started the headless chat c1: the session has none yet"]);
    expect(await w.presence()).toMatch(/^idle \d+$/);
    // The same message starts no second turn; another waker process goes on in the same chat.
    expect(await check(w.o)).toEqual({ why: "nothing waiting that may wake" });
    await w.item();
    expect(await check({ ...w.o, turns: new Turns(), backoff: new Backoff() })).toMatchObject({ woke: expect.stringContaining("chat c1") });
    expect(w.calls("thread/resume")).toEqual([{ threadId: "c1", ...PERMISSIONS }]);
    expect(await w.state()).toEqual({ v: 1, chat: chat("c1", 2) });
    expect(w.told).toEqual([]);
  });

  it("starts no turn unless Codex says that the permissions hold, and gives the wake back", async () => {
    const w = await world();
    await w.item();
    const good = { thread: { id: "c1" }, approvalPolicy: "never", sandbox: { type: "readOnly", networkAccess: false } };
    const bad: unknown[] = [{ ...good, approvalPolicy: "on-request" }, { ...good, sandbox: { type: "dangerFullAccess", networkAccess: false } }, { ...good, sandbox: { type: "workspaceWrite", networkAccess: false } }, { ...good, sandbox: { type: "readOnly" } }, { ...good, sandbox: { type: "readOnly", networkAccess: true } }, { ...good, sandbox: null }, { thread: { id: "c1" } }];
    for (const answer of bad) {
      w.f.handlers.set("thread/start", () => answer);
      expect(await check({ ...w.o, backoff: new Backoff() })).toEqual({ why: "the app-server: Codex did not confirm that the headless chat is read-only, has no network and asks for no approval, so no turn starts" });
    }
    for (const answer of [null, {}, { ...good, thread: { id: 7 } }]) {
      w.f.handlers.set("thread/start", () => answer);
      expect(await check({ ...w.o, backoff: new Backoff() })).toEqual({ why: "the app-server: Codex made no new chat" });
    }
    expect(w.calls("turn/start")).toEqual([]);
    w.f.handlers.set("thread/start", () => good);
    expect(await check(w.o)).toMatchObject({ woke: expect.any(String) });
  });

  it("is made anew, and the log says why, when it is gone, old, long, another session's or has other permissions", async () => {
    const w = await world();
    const wake = async (fields: Record<string, unknown>): Promise<string | undefined> => {
      w.f.chats("new");
      w.lines.length = 0;
      await w.save("was", fields);
      await w.item();
      expect(await check(w.o)).toMatchObject({ woke: expect.stringContaining("chat new") });
      expect(await w.state()).toEqual({ v: 1, chat: chat("new", 1) });
      return w.lines[0];
    };
    expect(await wake({})).toBe("started the headless chat new: Codex no longer has the last one");
    expect(await wake({ made: T0 - CHAT_MAX_MS })).toBe("started the headless chat new: the last one is 7 days old");
    expect(await wake({ turns: CHAT_MAX_TURNS })).toBe(`started the headless chat new: the last one had ${CHAT_MAX_TURNS} turns`);
    expect(await wake({ session: `${MESH}/other` })).toBe("started the headless chat new: the last one was for another session");
    w.f.chats("new");
    const start = w.f.handlers.get("thread/start")!;
    w.f.chats = () => {
      w.f.handlers.set("thread/start", start);
      // A chat that is loaded need not take the settings the resume asks for.
      w.f.handlers.set("thread/resume", () => ({ thread: { id: "was" }, approvalPolicy: "on-request", sandbox: { type: "workspaceWrite", networkAccess: false } }));
    };
    expect(await wake({})).toBe("started the headless chat new: the last one no longer has the permissions wim gave it");
  });

  it("is kept, and tried again at the next check, after any other error than that Codex has no such chat", async () => {
    const w = await world();
    await w.save("c9");
    await w.item();
    const gone = "no rollout found for thread id c9";
    for (const error of [{ code: -32603, message: "failed to read the rollout" }, { code: -32603, message: gone }, { code: -32600, message: "c9 is closing" }, { code: -32600, message: `${gone}0` }, { message: gone }]) {
      w.f.handlers.set("thread/resume", () => ({ error }));
      expect(await check({ ...w.o, backoff: new Backoff() })).toEqual({ why: `the app-server: ${error.message}` });
      expect(await w.state()).toEqual({ v: 1, chat: chat("c9", 1) });
    }
    expect(w.calls("thread/start")).toEqual([]);
    w.f.handlers.set("thread/resume", () => ({ approvalPolicy: "never", sandbox: { type: "readOnly", networkAccess: false } }));
    expect(await check({ ...w.o, backoff: new Backoff() })).toMatchObject({ woke: expect.stringContaining("chat c9") });
  });

  it("is open before its mail is announced, so a crash before that silences nothing", async () => {
    const w = await world();
    await w.item();
    const seen: Array<[string, boolean, string]> = [];
    for (const method of ["thread/start", "thread/resume", "turn/start"]) {
      const inner = w.f.handlers.get(method)!;
      w.f.handlers.set(method, async (p, conn) => {
        seen.push([method, (await announced(w.files, KEY)) !== undefined, await w.presence()]);
        return inner(p, conn);
      });
    }
    expect(await check(w.o)).toMatchObject({ woke: expect.any(String) });
    expect(seen).toEqual([["thread/start", false, "(none)"], ["turn/start", true, "busy-mesh"]]);
  });

  it("is neither made nor resumed when nothing new waits or the hour is full, and an old announcement lapses", async () => {
    const w = await world();
    w.f.turns("t1");
    await w.item();
    await check(w.o);
    const asked = (): number => w.calls("thread/start").length + w.calls("thread/resume").length;
    expect(asked()).toBe(1);
    expect(await check(w.o)).toEqual({ why: NOTHING_NEW });
    const ledger = (): Promise<void> => fs.writeFile(join(w.files.dir, WAKES_FILE), JSON.stringify({ v: 1, at: Array.from({ length: WAKES_PER_HOUR }, () => w.clock.now) }));
    await ledger();
    await w.item();
    expect(await check(w.o)).toEqual({ why: `${WAKES_PER_HOUR} wakes in the last hour, the most it starts` });
    expect(asked()).toBe(1);
    // Another waker fills the hour while the chat is opened: no turn, and none written down.
    await fs.rm(join(w.files.dir, WAKES_FILE));
    const resume = w.f.handlers.get("thread/resume")!;
    w.f.handlers.set("thread/resume", async (p, conn) => (await ledger(), resume(p, conn)));
    expect(await check(w.o)).toEqual({ why: `${WAKES_PER_HOUR} wakes in the last hour, the most it starts` });
    expect(await w.state()).toEqual({ v: 1, chat: chat("c1", 1) });
    expect(w.calls("turn/start")).toHaveLength(1);
    await w.read();
    await w.item();
    w.f.handlers.set("thread/resume", resume);
    w.clock.now += 3_600_001;
    await check(w.o);
    w.clock.now += ANNOUNCED_TTL_MS;
    expect(await check(w.o)).toMatchObject({ woke: expect.any(String) });
  });

  it("is not left when Codex gives no answer to the resume", async () => {
    const w = await world();
    await w.save("c9");
    await w.item();
    w.f.handlers.set("thread/resume", (_p, conn) => (conn.ws.terminate(), NO_ANSWER));
    expect(await check(w.o)).toEqual({ why: "the app-server: the app-server closed the connection" });
    expect(await w.state()).toMatchObject({ chat: chat("c9", 1) });
    expect(w.calls("thread/start")).toEqual([]);
  });

  it("starts nothing, asks Codex nothing and leaves the file alone when it cannot read it", async () => {
    const w = await world();
    await w.item();
    const good = chat("c9", 1);
    const turn = { thread: "c9", until: 1 };
    const bad = ["{", "", "null", "7", JSON.stringify({ v: 2, chat: good }), ...[null, 7, { ...good, thread: 1 }, { ...good, session: 1 }, { ...good, made: "x" }, { ...good, turns: null }].map((c) => JSON.stringify({ v: 1, chat: c })), ...[null, { ...turn, thread: 1 }, { ...turn, id: 1 }, { ...turn, until: "x" }, { ...turn, items: "x" }, { ...turn, items: [1] }].map((t) => JSON.stringify({ v: 1, chat: good, turn: t }))];
    for (const text of bad) {
      await fs.writeFile(w.path, text);
      expect(await check(w.o), text).toEqual({ why: `${w.path} cannot be read, so wim does not know whether a turn runs: stop the waker, restart the headless app-server, delete the file, and start the waker again (a new chat begins)` });
      expect(await fs.readFile(w.path, "utf8")).toBe(text);
    }
    expect(w.f.calls).toEqual([]);
    // As it says: without the file a new chat begins.
    await fs.rm(w.path);
    expect(await check(w.o)).toMatchObject({ woke: expect.stringContaining("chat c1") });
  });

  it("starts no turn that it cannot write down", async () => {
    const w = await world();
    await w.item();
    const start = w.f.handlers.get("thread/start")!;
    w.f.handlers.set("thread/start", async (p, conn) => {
      await fs.mkdir(w.path);
      return start(p, conn);
    });
    expect(await check(w.o)).toMatchObject({ why: expect.stringMatching(/^the app-server: /) });
    expect(w.calls("turn/start")).toEqual([]);
  });

  it("keeps the kill switch", async () => {
    const w = await world();
    await w.item();
    await fs.writeFile(join(w.root, KILL_FILE), "");
    expect(await check(w.o)).toMatchObject({ why: expect.stringContaining("the kill switch") });
  });

  it("says its mode when it starts", async () => {
    const w = await world();
    await runPanelWake(w.o);
    expect(w.lines[0]).toBe(`wim codex panel-wake (experimental): answers in a chat of its own, in /work/app, read-only, on ${w.f.path} for the session codex-headless, one check.`);
  });
});

describe("the Codex home", () => {
  const none = async (w: Awaited<ReturnType<typeof world>>, why: RegExp): Promise<void> => {
    expect(await check(w.o)).toEqual({ why: expect.stringMatching(why) });
    expect(w.f.calls).toEqual([]);
  };

  it("starts nothing when its settings are not the printed ones, except the model, its effort and where the login is kept", async () => {
    const w = await world();
    await w.item();
    const set = (text: string): Promise<void> => fs.writeFile(w.codexConfig, text);
    for (const [text, keys] of [
      [HEADLESS_CONFIG.replace('web_search = "disabled"', ""), "web_search"],
      [HEADLESS_CONFIG.replace('"disabled"', '"live"'), "web_search"],
      ...["apps", "plugins", "image_generation"].flatMap((f) => [[HEADLESS_CONFIG.replace(`${f} = false\n`, ""), "features"], [HEADLESS_CONFIG.replace(`${f} = false`, `${f} = true`), "features"]] as const),
      // As the first version of this mode printed it.
      [HEADLESS_CONFIG.replace(/^(plugins|image_generation) = false\n/gm, ""), "features"],
      [`${HEADLESS_CONFIG}hooks = true\n`, "features"],
      [`${HEADLESS_CONFIG}[mcp_servers.x]\ncommand = "x"\n`, "mcp_servers"],
      [`notify = ["x"]\n${HEADLESS_CONFIG}[projects."/work/app"]\ntrust_level = "trusted"\n`, "notify, projects"],
    ] as const) {
      await set(text);
      await none(w, new RegExp(`config\\.toml is not as wim printed it \\(${keys}\\): print it again with wim codex panel-wake units --launchd config`));
    }
    // One with no privacy settings, or that is no TOML, is stopped as the panel's is.
    await set("= x");
    await none(w, /does not set analytics\.enabled = false/);
    await fs.rm(w.codexConfig);
    await none(w, /does not set analytics\.enabled = false/);
    await set(`model = "m"\nmodel_reasoning_effort = "high"\ncli_auth_credentials_store = "file"\n${HEADLESS_CONFIG}`);
    expect(await check(w.o)).toMatchObject({ woke: expect.any(String) });
  });

  it("turns off, by the names Codex 0.179.0 has for them, what would work outside the sandbox", () => {
    expect(HEADLESS_CONFIG.split("\n")).toEqual(expect.arrayContaining(['web_search = "disabled"', "[features]", "apps = false", "image_generation = false", "plugins = false"]));
  });

  it("says so itself when the settings change between the two looks at them", async () => {
    for (const text of ["= x", undefined]) {
      const w = await world();
      await (text === undefined ? fs.rm(w.codexConfig) : fs.writeFile(w.codexConfig, text));
      expect(await w.o.headless!.ready()).toContain("is not as wim printed it (web_search, analytics, feedback, otel, features)");
    }
  });

  it("starts nothing when it holds other rules, none, hooks or other places to run commands", async () => {
    const w = await world();
    await w.item();
    await fs.writeFile(w.rules, RULES.replace(/host_executable.*\n/, ""));
    await none(w, /default\.rules is not as wim printed it: print it again with wim codex panel-wake units --launchd rules/);
    await fs.rm(join(w.home, "rules"), { recursive: true });
    await none(w, /default\.rules is not as wim printed it/);
    await fs.mkdir(join(w.home, "rules"));
    await fs.writeFile(w.rules, `${RULES}\n`);
    await fs.writeFile(join(w.home, "rules", "more.rules"), "");
    await none(w, /more\.rules would let Codex run more than wim's two commands/);
    await fs.rename(join(w.home, "rules", "more.rules"), join(w.home, "rules", "notes.txt"));
    for (const name of ["hooks.json", "environments.toml"]) {
      await fs.writeFile(join(w.home, name), "");
      await none(w, new RegExp(`${name.replace(".", "\\.")} would run programs outside the sandbox`));
      await fs.rm(join(w.home, name));
    }
    expect(await check(w.o)).toMatchObject({ woke: expect.any(String) });
  });

  it("starts nothing when it cannot be looked at, whichever look fails", async () => {
    const w = await world({ theirs: ["/elsewhere"] });
    await w.item();
    const denied = (path: string) => Promise.reject(Object.assign(new Error(`EACCES: ${path}`), { code: "EACCES" }));
    for (const [look, path] of [["readdir", join(w.home, "rules")], ["access", join(w.home, "hooks.json")], ["access", join(w.home, "environments.toml")], ["stat", controlSocket("/elsewhere")]] as const) {
      const real = fs[look].bind(fs) as (...a: unknown[]) => Promise<never>;
      const spy = vi.spyOn(fs, look).mockImplementation(((p: string, ...a: unknown[]) => (p === path ? denied(path) : real(p, ...a))) as never);
      try {
        await none(w, /the Codex home .* cannot be checked \(EACCES: .*\), and nothing starts until it can/);
      } finally {
        spy.mockRestore();
      }
    }
    expect(await check(w.o)).toMatchObject({ woke: expect.any(String) });
  });

  it("starts nothing when its socket is the one of the person's own Codex, by another name", async () => {
    const w = await world();
    const mine = join(w.root, "mine");
    // A plain file stands for the socket: only which file it is counts.
    await fs.mkdir(join(mine, "app-server-control"), { recursive: true });
    await fs.writeFile(controlSocket(mine), "");
    const ready = (): Promise<string | undefined> => headlessChat({ home: w.home, session: ME, owner: w.owner, cwd: "/work/app", rules: RULES, theirs: [join(w.root, "gone"), mine], env: FS, now: w.o.now }, w.o.headless!.tell).ready();
    expect(await ready()).toBeUndefined();
    await fs.mkdir(join(w.home, "app-server-control"));
    await fs.link(controlSocket(mine), controlSocket(w.home));
    expect(await ready()).toMatch(/is the socket of your own Codex \(.*mine\): the headless chat needs an app-server of its own/);
  });

  it("has rules for the two commands of one session, and only for the real wim", () => {
    expect(headlessRules("/opt/bin/wim", "codex-headless", "M").split("\n")).toEqual([
      "# Keep the first line: without it, any file named wim that Codex can write runs outside the sandbox.",
      'host_executable(name = "wim", paths = ["/opt/bin/wim"])',
      'prefix_rule(pattern = ["wim", "inbox", "--as", "codex-headless", "--mesh", "M", "--mark-read"], decision = "allow")',
      'prefix_rule(pattern = ["wim", "send", "--as", "codex-headless", "--mesh", "M"], decision = "allow")',
      "",
    ]);
  });

  it("finds the wim a shell would run: the first file of that name in a full path", async () => {
    const root = await scratch("cxwim");
    const [a, b, c] = ["a", "b", "c"].map((d) => join(root, d)) as [string, string, string];
    await fs.mkdir(join(a, "wim"), { recursive: true });
    for (const d of [b, c]) {
      await fs.mkdir(d);
      await fs.writeFile(join(d, "wim"), "", { mode: 0o755 });
    }
    expect(await findWim(["", ".", a, join(root, "gone"), b, c].join(delimiter))).toBe(join(b, "wim"));
    expect(await findWim(a)).toBeUndefined();
    expect(await findWim(undefined)).toBeUndefined();
  });
});

describe("the session", () => {
  it("is answered from one Codex home: a second one is refused, also after a restart of the first", async () => {
    const w = await world();
    await w.item();
    expect(await check(w.o)).toMatchObject({ woke: expect.any(String) });
    // Another home, set up as well, on the same mesh session.
    const home = join(w.root, "codex-2");
    await fs.cp(w.home, home, { recursive: true });
    await fs.rm(join(home, STATE_FILE));
    const place = { session: ME, owner: w.owner, cwd: "/work/app", rules: RULES, theirs: [], env: FS, now: w.o.now };
    const second = { ...w.o, codexConfig: join(home, "config.toml"), turns: new Turns(), backoff: new Backoff(), headless: headlessChat({ home, ...place }, w.tell) };
    const first = { ...w.o, turns: new Turns(), backoff: new Backoff(), headless: headlessChat({ home: w.home, ...place }, w.tell) };
    await w.item();
    const calls = w.f.calls.length;
    expect(await check(second)).toEqual({ why: `${w.owner} says that the Codex home ${w.home} answers for this session, and two would answer the same mail. To move the session here, stop that waker and its app-server, then delete the file` });
    expect(w.f.calls).toHaveLength(calls);
    expect(await check(first)).toMatchObject({ woke: expect.stringContaining("chat c1") });
    // Moved as it says.
    await fs.rm(w.owner);
    await w.item();
    expect(await check(second)).toMatchObject({ woke: expect.stringContaining("chat c2") });
    expect(await check(first)).toEqual({ why: expect.stringContaining(`the Codex home ${home} answers for this session`) });
  });

  it("is answered from none while the file that says which cannot be read", async () => {
    const w = await world();
    await w.item();
    for (const text of ["{", "null", "{}"]) {
      await fs.writeFile(w.owner, text);
      expect(await check(w.o)).toEqual({ why: `${w.owner} cannot be read, so wim does not know which Codex home answers for this session. If another one does, stop that waker and its app-server, then delete the file` });
      expect(await fs.readFile(w.owner, "utf8")).toBe(text);
    }
    expect(w.f.calls).toEqual([]);
  });
});

describe("the look at the app-server", () => {
  it("a turn in any of its chats holds the next, and gets its time when wim has no record of it", async () => {
    const w = await world();
    w.f.threads([{ id: "c1", status: "idle" }, { id: "lost", status: "active", turns: [{ id: "done", status: "completed" }, null, { id: "t7", status: "inProgress" }] }]);
    await w.item();
    expect(await check(w.o)).toEqual({ why: "a turn is running in Codex" });
    expect(await w.state()).toEqual({ v: 1, turn: { thread: "lost", until: T0 + TURN_MS } });
    w.clock.now = T0 + TURN_MS;
    expect(await check(w.o)).toEqual({ why: OVERDUE });
    expect(w.calls("turn/interrupt")).toEqual([{ threadId: "lost", turnId: "t7" }]);
    // A record of a turn in another chat is no record of this one.
    await w.save("c1", {}, { id: "old", until: 1 });
    expect(await check(w.o)).toEqual({ why: "a turn is running in Codex" });
    expect(await w.state()).toMatchObject({ turn: { thread: "lost", until: T0 + 2 * TURN_MS } });
    expect(w.calls("turn/start")).toEqual([]);
  });

  it("starts nothing when Codex does not say what is loaded, or whether a turn runs in one of them", async () => {
    const w = await world();
    await w.item();
    w.f.handlers.set("thread/loaded/list", () => null);
    expect(await check(w.o)).toEqual({ why: "the app-server: Codex did not say which chats it has loaded" });
    w.f.threads([{ id: "c1", status: "idle" }]);
    for (const answer of [null, {}, { thread: { id: "c1" } }, { thread: { id: "c2", status: { type: "idle" } } }]) {
      w.f.handlers.set("thread/read", () => answer);
      expect(await check(w.o)).toEqual({ why: 'the app-server: Codex did not say whether a turn runs in the chat "c1"' });
    }
    w.f.handlers.set("thread/read", () => ({ error: { message: "no" } }));
    expect(await check(w.o)).toEqual({ why: "the app-server: no" });
    expect(w.calls("turn/start")).toEqual([]);
  });

  it("says that the app-server must be restarted when an overdue turn cannot be named", async () => {
    const w = await world();
    await w.save("c9", {}, { until: T0 });
    await w.item();
    const running = { id: "t1", status: "inProgress" };
    for (const turns of [undefined, [], [running, { ...running, id: "t2" }], [{ status: "inProgress" }]]) {
      w.f.threads([{ id: "c9", status: "active", turns }]);
      expect(await check(w.o)).toEqual({ why: STUCK });
    }
    const read = w.f.handlers.get("thread/read")!;
    w.f.handlers.set("thread/read", (p, conn) => (p["includeTurns"] === true ? { error: { message: "no" } } : read(p, conn)));
    expect(await check(w.o)).toEqual({ why: STUCK });
    expect(w.calls("turn/interrupt")).toEqual([]);
    // Restarted, it has no chat loaded: the same chat goes on.
    w.f.threads([]);
    w.f.handlers.set("thread/resume", () => ({ approvalPolicy: "never", sandbox: { type: "readOnly", networkAccess: false } }));
    expect(await check(w.o)).toMatchObject({ woke: expect.stringContaining("chat c9") });
  });

  it("keeps its lock fresh through a long turn, so no other waker takes it for a dead one's", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const beats: string[] = [];
      vi.spyOn(fsOps, "utimes").mockImplementation(async (path) => void beats.push(basename(path)));
      // The heartbeat is for Linux, where another container can share the directory.
      const w = await world({}, { fsEnv: { ...FS, platform: "linux" } });
      await w.item();
      const lock = join(w.home, "wim-headless.lock");
      const inner = w.f.handlers.get("turn/start")!;
      w.f.handlers.set("turn/start", async (p, conn) => {
        vi.advanceTimersByTime(LOCK_HEARTBEAT_MS);
        await until(() => beats.length > 0, 5000, "a heartbeat");
        return inner(p, conn);
      });
      expect(await check(w.o)).toMatchObject({ woke: expect.stringContaining("completed") });
      vi.advanceTimersByTime(3 * LOCK_HEARTBEAT_MS);
      expect(beats).toEqual(["wim-headless.lock.ns"]);
      await expect(fs.stat(lock)).rejects.toThrow("ENOENT");
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });

  it("one check at a time for the home: a second waker with newer mail starts nothing meanwhile", async () => {
    const w = await world();
    await w.item();
    // The first waker is making its chat when newer mail comes and a second one checks.
    const start = w.f.handlers.get("thread/start")!;
    let making!: () => void;
    const asked = new Promise<void>((resolve) => (making = resolve));
    let go!: () => void;
    const gate = new Promise<void>((resolve) => (go = resolve));
    w.f.handlers.set("thread/start", async (p, conn) => {
      making();
      await gate;
      return start(p, conn);
    });
    const first = check(w.o);
    await asked;
    await w.item();
    const other = { ...w.o, fsEnv: { ...FS, pid: LIVE_PID }, turns: new Turns(), backoff: new Backoff() };
    expect(await check(other)).toEqual({ why: expect.stringMatching(/^another waker may use this Codex home: .*wim-headless\.lock is held by another process$/) });
    go();
    expect(await first).toMatchObject({ woke: expect.stringContaining("chat c1") });
    expect([w.calls("thread/start").length, w.calls("turn/start").length]).toEqual([1, 1]);
    // The turn read the newer message too, so nothing is left for the second one.
    expect(await check(other)).toEqual({ why: "nothing waiting that may wake" });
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

  it("keeps its chat while it does not stop: nothing else starts until it is seen to end", async () => {
    // Both limits pass at once: the turn's, then the wait for it to stop.
    const w = await world({}, { delay: async () => undefined });
    await w.item();
    w.f.handlers.set("turn/start", () => ({ turn: { id: "t1" } }));
    w.f.handlers.set("turn/interrupt", () => ({ error: { message: "no" } }));
    expect(await check(w.o)).toEqual({ woke: `woke the headless chat c1 ${WOKE(1)} did not complete within 30 minutes: it did not stop when told to, and the session stays marked busy-mesh` });
    expect(w.told).toMatchObject([{ text: expect.stringContaining("may still be running") }]);
    expect(w.told[0]!.text).not.toContain("was stopped");
    expect(await w.presence()).toBe("busy-mesh");
    expect(await w.state()).toEqual({ v: 1, chat: chat("c1", 1), turn: { thread: "c1", id: "t1", until: T0, items: [] } });
    w.f.threads([{ id: "c1", status: "active" }]);
    w.reads("t2");
    await w.item();
    const o = { ...w.o, delay: () => never };
    for (let i = 0; i < 2; i++) expect(await check(o)).toEqual({ why: OVERDUE });
    expect(w.calls("turn/interrupt")).toHaveLength(3);
    expect([w.calls("thread/start").length, w.calls("turn/start").length]).toEqual([1, 1]);
    expect(await w.presence()).toBe("busy-mesh");
    // It ended: the same chat goes on.
    w.f.threads([{ id: "c1", status: "idle" }]);
    expect(await check(o)).toMatchObject({ woke: expect.stringContaining("the headless chat c1") });
    expect(w.calls("thread/start")).toHaveLength(1);
  });

  it("is stopped when it runs too long, and one that Codex gave no id is waited for", async () => {
    const w = await world({}, { delay: (ms) => (ms === TURN_MS ? Promise.resolve() : never) });
    const id = await w.item();
    asks(w.f, () => ({ method: "item/started", params: {} }));
    expect(await check(w.o)).toMatchObject({ woke: expect.stringContaining("did not complete within 30 minutes: it was stopped") });
    expect(w.told).toMatchObject([{ ids: [id], text: expect.stringContaining("ran too long and was stopped") }]);
    w.f.handlers.set("turn/start", () => ({}));
    await w.item();
    expect(await check({ ...w.o, delay: async () => undefined })).toMatchObject({ woke: expect.stringContaining("it did not stop when told to") });
    w.f.threads([{ id: "c1", status: "active" }]);
    expect(await check(w.o)).toEqual({ why: STUCK });
    expect(w.calls("turn/interrupt")).toHaveLength(1);
    expect(await w.state()).toMatchObject({ chat: chat("c1", 2) });
  });

  it.each(["failed", "interrupted"])("that %s after it read its mail is no success: the sender hears so, without Codex's words", async (status) => {
    const w = await world();
    const id = await w.item();
    w.f.handlers.set("turn/start", (p, conn) => {
      void w.read().then(() => conn.send({ method: "turn/completed", params: { threadId: p["threadId"], turn: { id: "t1", status, error: { message: "CODEX TEXT" } } } }));
      return { turn: { id: "t1" } };
    });
    expect(await check(w.o)).toEqual({ woke: `woke the headless chat c1 ${WOKE(1)} ${status}` });
    expect(w.told).toEqual([{ ids: [id], text: expect.stringContaining(status === "failed" ? "failed before it was finished" : "was interrupted before it was finished"), presence: "busy-mesh" }]);
    expect(w.told[0]!.text).not.toContain("CODEX TEXT");
    // It is over, so the session is idle and the chat goes on.
    expect(await w.presence()).toMatch(/^idle \d+$/);
    expect(await w.state()).toEqual({ v: 1, chat: chat("c1", 1) });
  });

  it("answers a message once, also when a later wake finds it still unread", async () => {
    const w = await world();
    w.f.turns("t1");
    const first = await w.item();
    await check(w.o);
    const second = await w.item();
    expect(await check(w.o)).toMatchObject({ woke: expect.stringContaining("left 1 of them unread") });
    expect(w.told.map((t) => t.ids)).toEqual([[first], [second]]);
  });

  it("counts for the chat's limit only once Codex took it, and leaves no turn behind when it did not", async () => {
    const w = await world();
    await w.item();
    w.f.handlers.set("turn/start", () => ({ error: { message: "busy" } }));
    for (let i = 0; i < 3; i++) expect(await check({ ...w.o, backoff: new Backoff() })).toEqual({ why: "the app-server: busy" });
    expect(await w.state()).toEqual({ v: 1, chat: chat("c1", 0) });
    // Nor does a stop just before the turn is asked for.
    const stop = new AbortController();
    const resume = w.f.handlers.get("thread/resume")!;
    w.f.handlers.set("thread/resume", (p, conn) => (stop.abort(), resume(p, conn)));
    expect(await check({ ...w.o, signal: stop.signal })).toEqual({ why: "the waker stopped before the turn started" });
    expect(await w.state()).toEqual({ v: 1, chat: chat("c1", 0) });
    // No answer at all may have started one: it keeps its time.
    w.f.handlers.set("thread/resume", resume);
    w.f.handlers.set("turn/start", (_p, conn) => (conn.ws.terminate(), NO_ANSWER));
    expect(await check(w.o)).toMatchObject({ why: expect.stringContaining("closed the connection") });
    expect(await w.state()).toEqual({ v: 1, chat: chat("c1", 0), turn: { thread: "c1", until: T0 + TURN_MS, items: [expect.any(String)] } });
    // It has no id to look up, so only the unread mail counts.
    w.f.threads([{ id: "c1", status: "idle", turns: [{ status: "failed" }] }]);
    await check(w.o);
    expect(w.told).toMatchObject([{ text: expect.stringContaining("ended without reading it") }]);
  });

  it("lets a turn an earlier waker started run to its limit, then stops it", async () => {
    const w = await world();
    const until = T0 + TURN_MS;
    await w.save("c9", {}, { id: "old", until });
    w.f.threads([{ id: "c9", status: "active" }]);
    await w.item();
    w.clock.now = until - 1;
    expect(await check(w.o)).toEqual({ why: "a turn is running in Codex" });
    expect(w.calls("turn/interrupt")).toEqual([]);
    w.clock.now = until;
    expect(await check(w.o)).toEqual({ why: OVERDUE });
    expect(w.calls("turn/interrupt")).toEqual([{ threadId: "c9", turnId: "old" }]);
    // Seen to be over, it is forgotten.
    w.f.threads([{ id: "c9", status: "idle" }]);
    await w.read();
    await check(w.o);
    expect(await w.state()).toEqual({ v: 1, chat: chat("c9", 1) });
  });

  it("is left as it is when the connection drops or the waker stops, and nobody is told while it may run", async () => {
    const w = await world();
    await w.item();
    w.f.handlers.set("turn/start", (_p, conn) => (setImmediate(() => conn.ws.terminate()), { turn: { id: "t1" } }));
    expect(await check(w.o)).toEqual({ woke: `woke the headless chat c1 ${WOKE(1)} was lost: the connection closed first, and the session stays marked busy-mesh` });
    // It keeps the time it had: the next checks let it run.
    expect(await w.state()).toMatchObject({ turn: { id: "t1", until: T0 + TURN_MS } });
    w.f.threads([{ id: "c1", status: "active" }]);
    w.clock.now = T0 + 60_000;
    expect(await check(w.o)).toEqual({ why: "a turn is running in Codex" });
    expect(w.told).toEqual([]);
    w.f.threads([{ id: "c1", status: "idle" }]);
    await w.read();
    const stop = new AbortController();
    w.f.handlers.set("turn/start", () => (setImmediate(() => stop.abort()), { turn: { id: "t1" } }));
    await w.item();
    expect(await check({ ...w.o, signal: stop.signal })).toMatchObject({ woke: expect.stringContaining("was left running: the waker stopped") });
    expect(w.calls("turn/interrupt")).toEqual([]);
    expect(w.told).toEqual([]);
  });

  /** A world whose turn t1 a waker lost sight of, by a lost connection or its own stop, and `again`: the options of a waker started since. */
  async function lostTurn(how: "connection" | "stop" = "connection", ...items: Array<Partial<SpoolItem>>) {
    const w = await world();
    const ids: string[] = [];
    for (const i of items.length === 0 ? [{}] : items) ids.push(await w.item(i));
    const stop = new AbortController();
    w.f.handlers.set("turn/start", (_p, conn) => (setImmediate(() => (how === "stop" ? stop.abort() : conn.ws.terminate())), { turn: { id: "t1" } }));
    expect(await check({ ...w.o, signal: stop.signal })).toMatchObject({ woke: expect.stringContaining("stays marked busy-mesh") });
    expect(w.told).toEqual([]);
    const again = (): PanelWakeOptions => ({ ...w.o, turns: new Turns(), backoff: new Backoff(), headless: headlessChat({ home: w.home, session: ME, owner: w.owner, cwd: "/work/app", rules: RULES, theirs: [], env: FS, now: w.o.now }, w.tell) });
    /** The chat, with t1 in it as Codex describes it. */
    const turn = (status: string): void => w.f.threads([{ id: "c1", status: status === "inProgress" ? "active" : "idle", turns: [null, { id: "t0", status: "failed" }, { id: "t1", status }] }]);
    return { ...w, ids, again, turn };
  }

  it.each(["connection", "stop"] as const)("that no waker saw end (%s) and that left its mail unread: the senders hear so once, also from a waker started since", async (how) => {
    const w = await lostTurn(how, {}, { kind: "result" }, { kind: "task" }, { informs: true });
    // While it runs, nobody is told.
    w.turn("inProgress");
    expect(await check(w.again())).toEqual({ why: "a turn is running in Codex" });
    expect(w.told).toEqual([]);
    // No text and no sender in the record.
    expect(await w.state()).toMatchObject({ turn: { id: "t1", items: [w.ids[0], w.ids[2]] } });
    w.turn("completed");
    expect(await check(w.again())).toEqual({ why: NOTHING_NEW });
    expect(w.told).toEqual([{ ids: [w.ids[0], w.ids[2]], text: expect.stringContaining("ended without reading it"), presence: "busy-mesh" }]);
    expect(w.lines).toContain("the last turn in the headless chat ended while no waker saw it: 2 of its messages left unread");
    expect(await w.state()).toEqual({ v: 1, chat: chat("c1", 1) });
    for (const o of [w.o, w.again()]) expect(await check(o)).toEqual({ why: NOTHING_NEW });
    expect(w.told).toHaveLength(1);
  });

  it("that no waker saw end and that read its mail: nobody is told", async () => {
    const w = await lostTurn();
    await w.read();
    w.turn("completed");
    expect(await check(w.again())).toEqual({ why: "nothing waiting that may wake" });
    expect(w.told).toEqual([]);
    expect(await w.state()).toEqual({ v: 1, chat: chat("c1", 1) });
  });

  it("that no waker saw fail, or that a later check stopped: the sender hears so, though it read its mail", async () => {
    const failed = await lostTurn();
    await failed.read();
    failed.turn("failed");
    await check(failed.again());
    expect(failed.told).toEqual([{ ids: failed.ids, text: expect.stringContaining("failed before it was finished"), presence: "busy-mesh" }]);
    // It asked for an approval with nobody there, and hung until its time was over.
    const w = await lostTurn("stop");
    await w.read();
    w.turn("inProgress");
    w.clock.now = T0 + TURN_MS;
    w.f.handlers.set("turn/interrupt", () => (w.turn("interrupted"), {}));
    expect(await check(w.again())).toEqual({ why: OVERDUE });
    expect(w.told).toEqual([]);
    await check(w.again());
    expect(w.told).toEqual([{ ids: w.ids, text: expect.stringContaining("was interrupted before it was finished"), presence: "busy-mesh" }]);
  });

  it("that no waker saw end, whose id only a later check found: the sender hears that it was stopped", async () => {
    const w = await world();
    const id = await w.item();
    // The answer to turn/start never came.
    w.f.handlers.set("turn/start", (_p, conn) => (conn.ws.terminate(), NO_ANSWER));
    await check(w.o);
    await w.read();
    w.f.threads([{ id: "c1", status: "active", turns: [{ id: "t1", status: "inProgress" }] }]);
    w.clock.now = T0 + TURN_MS;
    // Written down before Codex is asked to stop it.
    let known: unknown;
    w.f.handlers.set("turn/interrupt", async () => {
      known = ((await w.state())["turn"] as { id?: unknown }).id;
      w.f.threads([{ id: "c1", status: "idle", turns: [{ id: "t1", status: "interrupted" }] }]);
      return {};
    });
    expect(await check(w.o)).toEqual({ why: OVERDUE });
    expect(known).toBe("t1");
    await check(w.o);
    expect(w.told).toMatchObject([{ ids: [id], text: expect.stringContaining("was interrupted before it was finished") }]);
  });

  it("that no waker saw fail: no answer from Codex about it ends the check and keeps the record, an error does not", async () => {
    const w = await lostTurn();
    await w.read();
    w.turn("failed");
    const read = w.f.handlers.get("thread/read")!;
    w.f.handlers.set("thread/read", (p, conn) => (p["includeTurns"] === true ? (conn.ws.terminate(), NO_ANSWER) : read(p, conn)));
    expect(await check(w.again())).toEqual({ why: "the app-server: the app-server closed the connection" });
    expect(await w.state()).toMatchObject({ turn: { id: "t1", items: w.ids } });
    w.f.handlers.set("thread/read", read);
    await check(w.again());
    expect(w.told).toMatchObject([{ ids: w.ids, text: expect.stringContaining("failed before it was finished") }]);
    // A chat that Codex says it cannot read holds up nothing.
    const gone = await lostTurn();
    gone.turn("failed");
    const inner = gone.f.handlers.get("thread/read")!;
    gone.f.handlers.set("thread/read", (p, conn) => (p["includeTurns"] === true ? { error: { code: -32600, message: "gone" } } : inner(p, conn)));
    expect(await check(gone.again())).toEqual({ why: NOTHING_NEW });
    expect(gone.told).toMatchObject([{ ids: gone.ids, text: expect.stringContaining("ended without reading it") }]);
    expect(await gone.state()).toEqual({ v: 1, chat: chat("c1", 1) });
  });

  it("that ran past its time is not called unknown when the connection drops while its id is looked up", async () => {
    const w = await world();
    await w.save("c9", {}, { until: T0 });
    w.f.threads([{ id: "c9", status: "active", turns: [{ id: "t1", status: "inProgress" }] }]);
    const read = w.f.handlers.get("thread/read")!;
    w.f.handlers.set("thread/read", (p, conn) => (p["includeTurns"] === true ? (conn.ws.terminate(), NO_ANSWER) : read(p, conn)));
    expect(await check(w.o)).toEqual({ why: "the app-server: the app-server closed the connection" });
    w.f.handlers.set("thread/read", read);
    expect(await check(w.o)).toEqual({ why: OVERDUE });
  });

  it("that no waker saw end: its record waits until the senders can be told, also while another turn runs", async () => {
    const w = await lostTurn();
    // The app-server was restarted, and has nothing loaded.
    w.f.threads([]);
    expect(await check({ ...w.again(), drain: () => Promise.reject(new Error("offline")) })).toEqual({ why: "cannot read the session codex-headless: offline" });
    expect(await w.state()).toMatchObject({ turn: { items: w.ids } });
    w.f.threads([{ id: "x", status: "active" }]);
    expect(await check({ ...w.again(), once: false })).toEqual({ why: "a turn is running in Codex" });
    expect(w.told.map((t) => t.ids)).toEqual([w.ids]);
    // The other one gets its record then.
    expect(await check(w.again())).toEqual({ why: "a turn is running in Codex" });
    expect(await w.state()).toMatchObject({ turn: { thread: "x" } });
    expect(w.told).toHaveLength(1);
  });

  it("is told of once when its record could not be changed as it ended", async () => {
    const w = await world();
    w.f.turns("t1");
    const id = await w.item();
    await check({ ...w.o, headless: { ...w.o.headless!, ended: () => Promise.reject(new Error("disk")) } });
    expect(w.told).toEqual([]);
    for (let i = 0; i < 2; i++) await check(w.o);
    expect(w.told.map((t) => t.ids)).toEqual([[id]]);
  });

  it("is closed as before when an older version wrote its record, without the messages", async () => {
    const w = await world();
    await w.save("c9", {}, { id: "old", until: T0 + 1 });
    await w.item();
    w.f.handlers.set("thread/resume", () => ({ approvalPolicy: "never", sandbox: { type: "readOnly", networkAccess: false } }));
    expect(await check(w.o)).toMatchObject({ woke: expect.stringContaining("chat c9") });
    expect(w.told).toEqual([]);
    expect(await w.state()).toEqual({ v: 1, chat: chat("c9", 2) });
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

  it("says in the log when the sender could not be told", async () => {
    const w = await world();
    w.o.headless!.tell = () => Promise.reject(new Error("the relay is down"));
    w.f.turns("t1");
    await w.item();
    await check(w.o);
    expect(w.lines).toContain("the sender was not told: the relay is down");
  });

  it("keeps the turn on record until its mail could be looked at, and tells the sender then, once", async () => {
    // The pauses say whether an item may wake at all, so a failed read of them settles nothing either.
    for (const fault of ["config", "busy", "pauses"]) {
      const w = await world();
      const config = join(w.root, "meshes", MESH, "mesh.json");
      const saved = await fs.readFile(config, "utf8");
      const id = await w.item();
      w.f.handlers.set("turn/start", async (p, conn) => {
        if (fault === "config") await fs.writeFile(config, "{");
        else if (fault === "pauses") await fs.mkdir(w.files.breakerPath);
        else vi.spyOn(Spool.prototype, "unreadNow").mockResolvedValue({ items: [], whole: false });
        setImmediate(() => conn.send({ method: "turn/completed", params: { threadId: p["threadId"], turn: { id: "t1" } } }));
        return { turn: { id: "t1" } };
      });
      expect(await check(w.o)).toMatchObject({ woke: expect.stringContaining("the turn completed, but whether it read its messages is not known yet: ") });
      expect(w.told).toEqual([]);
      expect(await w.state()).toMatchObject({ turn: { items: [id] } });
      // The same fault at the next check changes nothing either.
      expect(await check(w.o)).toMatchObject({ why: expect.stringContaining("the app-server: ") });
      expect(await w.state()).toMatchObject({ turn: { items: [id] } });
      if (fault === "config") await fs.writeFile(config, saved);
      else if (fault === "pauses") await fs.rmdir(w.files.breakerPath);
      else vi.restoreAllMocks();
      await check(w.o);
      await check(w.o);
      expect(w.told.map((t) => t.ids)).toEqual([[id]]);
    }
  });

  it("goes on when the chat's file is gone or cannot be written during the turn", async () => {
    const w = await world();
    await w.item();
    const inner = w.f.handlers.get("turn/start")!;
    w.f.handlers.set("turn/start", async (p, conn) => {
      await fs.rm(w.path);
      return inner(p, conn);
    });
    expect(await check(w.o)).toMatchObject({ woke: expect.stringMatching(/completed$/) });
    w.o.headless = { ...w.o.headless!, started: () => Promise.reject(new Error("disk")), ended: () => Promise.reject(new Error("disk")) };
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
