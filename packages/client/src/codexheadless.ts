// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// The chat `wim codex panel-wake --mode headless` keeps (docs/peers.md, answering with no panel open;
// SECURITY-MODEL section 7.8a), and what its setup prints. The wake itself, with its guards, is
// codexwake.ts's.
//
// It has a Codex home and an app-server of its own, never the person's, so every chat there is the
// waker's: none has to be told from a chat a person opened, and state that is lost can at worst end a
// chat. The home holds wim's two rules and the settings below and nothing else that could run
// something outside the sandbox: each check compares them first. Nobody is at the chat, so its
// permissions are fixed (read-only, no network, no approvals), and Codex's answer must say they hold.

import { promises as fs, type BigIntStats } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse as parseToml } from "smol-toml";
import { CodexRpcError, controlSocket, plist, RUNNING, threadRows, TURN_MS, type CodexConnection, type Headless, type ThreadRow } from "./codexwake.ts";
import { readJson, withLock, writeJson, type FsEnv } from "./fsx.ts";

/** The session name the headless chat reads as, unless `--as` says otherwise. */
export const HEADLESS_NAME = "codex-headless";
/** In the Codex home: the chat and its turn. */
export const STATE_FILE = "wim-headless.json";
/** A chat this old, or with this many turns, is left for a new one, so its context does not grow for ever. */
export const CHAT_MAX_MS = 7 * 24 * 3_600_000;
export const CHAT_MAX_TURNS = 50;

// ---- the Codex home ----

/**
 * Its config.toml: no analytics, web search, apps, image generation (it writes files without the
 * sandbox) or plugins (Codex would fetch the account's own, with their MCP servers and hooks).
 * Anything else in the file but FREE_KEYS stops the waker. The names are Codex's
 * (codex-rs/features/src/lib.rs, rust-v0.179.0), which only warns of one it does not know.
 */
export const HEADLESS_CONFIG = `web_search = "disabled"

[analytics]
enabled = false

[feedback]
enabled = false

[otel]
metrics_exporter = "none"

[features]
apps = false
image_generation = false
plugins = false
`;
/** What the person may add to it: nothing here runs a program or reaches a server. */
const FREE_KEYS = new Set(["model", "model_reasoning_effort", "cli_auth_credentials_store"]);

/** Its one rules file: Codex runs these two commands outside its sandbox, and only the wim at `wim`. */
export const RULES_FILE = "default.rules";
export function headlessRules(wim: string, name: string, mesh: string): string {
  const rule = (...words: string[]): string => `prefix_rule(pattern = ${JSON.stringify(["wim", ...words]).replaceAll(",", ", ")}, decision = "allow")`;
  return [
    "# Keep the first line: without it, any file named wim that Codex can write runs outside the sandbox.",
    `host_executable(name = "wim", paths = [${JSON.stringify(wim)}])`,
    rule("inbox", "--as", name, "--mesh", mesh, "--mark-read"),
    rule("send", "--as", name, "--mesh", mesh),
    "",
  ].join("\n");
}

/** The `wim` a shell with this PATH runs, or undefined. */
export async function findWim(path: string | undefined): Promise<string | undefined> {
  for (const dir of (path ?? "").split(delimiter).filter((p) => isAbsolute(p))) {
    const file = join(dir, "wim");
    if (await fs.access(file, fs.constants.X_OK).then(async () => (await fs.stat(file)).isFile(), () => false)) return file;
  }
  return undefined;
}

/** `look`'s answer, or `none` when nothing is there. Any other error is thrown: a look that failed says nothing. */
async function orNone<T>(look: Promise<T>, none: T): Promise<T> {
  return look.catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return none;
    throw error;
  });
}

/** Whether two paths are one file or directory, by any name; no when one is not there. Rejects when that cannot be told. */
export async function same(a: string, b: string): Promise<boolean> {
  const [x, y] = await Promise.all([a, b].map((p) => orNone<BigIntStats | undefined>(fs.stat(p, { bigint: true }), undefined)));
  return x !== undefined && y !== undefined && x.dev === y.dev && x.ino === y.ino;
}

/** What in the Codex home `home` is not as wim printed it, or undefined. `theirs`: the person's own Codex homes. A home that cannot be looked at is a problem too. */
export const homeProblem = (home: string, rules: string, theirs: readonly string[]): Promise<string | undefined> =>
  differs(home, rules, theirs).catch((error: unknown) => `the Codex home ${home} cannot be checked (${(error as Error).message}), and nothing starts until it can`);

async function differs(home: string, rules: string, theirs: readonly string[]): Promise<string | undefined> {
  for (const other of theirs) if (await same(controlSocket(home), controlSocket(other))) return `${controlSocket(home)} is the socket of your own Codex (${other}): the headless chat needs an app-server of its own`;
  const text = await fs.readFile(join(home, "config.toml"), "utf8").catch(() => "");
  let found: Record<string, unknown> = {};
  try {
    found = Object.fromEntries(Object.entries(parseToml(text)).filter(([k]) => !FREE_KEYS.has(k)));
  } catch {
    // Reported below, as every other difference.
  }
  const wanted = parseToml(HEADLESS_CONFIG) as Record<string, unknown>;
  const odd = [...new Set([...Object.keys(wanted), ...Object.keys(found)])].filter((k) => !isDeepStrictEqual(structuredClone(wanted[k]), structuredClone(found[k])));
  const again = (what: string): string => `print it again with wim codex panel-wake units --launchd ${what} and restart the headless app-server (docs/peers.md, answering with no panel open)`;
  if (odd.length > 0) return `${join(home, "config.toml")} is not as wim printed it (${odd.join(", ")}): ${again("config")}`;
  const dir = join(home, "rules");
  const files = (await orNone(fs.readdir(dir), [])).filter((f) => f.endsWith(".rules"));
  const extra = files.find((f) => f !== RULES_FILE);
  if (extra !== undefined) return `${join(dir, extra)} would let Codex run more than wim's two commands: move it out of there, and restart the headless app-server`;
  if ((await fs.readFile(join(dir, RULES_FILE), "utf8").catch(() => "")).trimEnd() !== rules.trimEnd()) return `${join(dir, RULES_FILE)} is not as wim printed it: ${again("rules")}`;
  for (const file of ["hooks.json", "environments.toml"].map((f) => join(home, f))) if (await orNone(fs.access(file).then(() => true), false)) return `${file} would run programs outside the sandbox: move it out of there, and restart the headless app-server`;
  return undefined;
}

// ---- the chat ----

/** The chat, when made, its turns so far, and which session it is for (the mesh id and the name). */
type Chat = { thread: string; session: string; made: number; turns: number };
/** A turn under way: in which chat, which one when Codex said, until when it may run, and the ids of the messages whose senders hear when it gives no answer. */
type Turn = { thread: string; id?: string; until: number; items?: readonly string[] };
type State = { v: 1; chat?: Chat; turn?: Turn };

const isState = (x: unknown): x is State => {
  const s = x as State | null;
  if (typeof s !== "object" || s?.v !== 1) return false;
  const { chat: c, turn: t } = s;
  return (
    (c === undefined || (typeof c?.thread === "string" && typeof c.session === "string" && Number.isSafeInteger(c.made) && Number.isSafeInteger(c.turns))) &&
    (t === undefined || (typeof t?.thread === "string" && (t.id === undefined || typeof t.id === "string") && Number.isSafeInteger(t.until) && (t.items === undefined || (Array.isArray(t.items) && t.items.every((i) => typeof i === "string")))))
  );
};

/** Whether an answer to `thread/start` or `thread/resume` says the chat has these permissions: anything else, silence included, is no. */
function confirmed(answer: unknown): boolean {
  const a = answer as { approvalPolicy?: unknown; sandbox?: { type?: unknown; networkAccess?: unknown } | null } | null;
  return a?.approvalPolicy === "never" && a.sandbox?.type === "readOnly" && a.sandbox.networkAccess === false;
}

/** Whether `thread/resume` failed because Codex has no such chat (codex-rs, thread_processor.rs, rust-v0.179.0). */
const isGone = (error: unknown, thread: string): boolean => error instanceof CodexRpcError && error.code === -32600 && error.message === `no rollout found for thread id ${thread}`;

/** Why nothing starts while a turn does not end: two at once would read the same mail. */
export const OVERDUE = "the last turn in the headless chat ran past its time and still runs: Codex is asked to stop it at each check, and nothing else starts until it ends (restarting the headless app-server ends it too)";
/** The same when Codex does not say which turn it is, so it cannot be asked to stop it. */
export const STUCK = "a turn in the headless chat ran past its time, and Codex does not say which, so wim cannot stop it: restart the headless app-server. Nothing else starts until then";

export type HeadlessPlace = {
  /** The Codex home. */
  home: string;
  /** The mesh id and the session's name. */
  session: string;
  /** In the mesh's directory: which Codex home answers for the session. */
  owner: string;
  /** Where Codex works. */
  cwd: string;
  /** The rules file, as `units` prints it, and the person's own Codex homes. */
  rules: string;
  theirs: readonly string[];
  env: FsEnv;
  now: () => number;
};

export function headlessChat(at: HeadlessPlace, tell: Headless["tell"]): Headless {
  const path = join(at.home, STATE_FILE);
  const permissions = { cwd: at.cwd, sandbox: "read-only", approvalPolicy: "never" };
  // Read at the start of each check, which holds the home's lock to its end (codexwake.ts).
  let state: State = { v: 1 };
  const save = (): Promise<void> => writeJson(path, state, at.env);
  const endTurn = async (): Promise<void> => {
    if (state.turn === undefined) return;
    delete state.turn;
    await save();
  };

  /** Takes the session for this home, or says which one has it: two would answer the same mail, each with a lock of its own. */
  const claim = (): Promise<string | undefined> =>
    withLock(`${at.owner}.lock`, async () => {
      const read = await readJson(at.owner).catch(() => null);
      if (read === undefined) {
        await writeJson(at.owner, { v: 1, home: at.home }, at.env);
        return undefined;
      }
      const home = (read as { home?: unknown } | null)?.home;
      if (home === at.home) return undefined;
      const move = "stop that waker and its app-server, then delete the file";
      return typeof home === "string"
        ? `${at.owner} says that the Codex home ${home} answers for this session, and two would answer the same mail. To move the session here, ${move}`
        : `${at.owner} cannot be read, so wim does not know which Codex home answers for this session. If another one does, ${move}`;
    }, at.env);

  return {
    what: `answers in a chat of its own, in ${at.cwd}, read-only,`,
    lock: join(at.home, "wim-headless.lock"),
    turn: { cwd: at.cwd, approvalPolicy: "never", sandboxPolicy: { type: "readOnly", networkAccess: false } },
    tell,

    ready: async () => {
      const problem = await homeProblem(at.home, at.rules, at.theirs);
      if (problem !== undefined) return problem;
      const read = await readJson(path).catch(() => null);
      if (read !== undefined && !isState(read)) return `${path} cannot be read, so wim does not know whether a turn runs: stop the waker, restart the headless app-server, delete the file, and start the waker again (a new chat begins)`;
      state = read ?? { v: 1 };
      return claim();
    },

    look: async (c) => {
      const loaded = (await c.request("thread/loaded/list", {})) as { data?: unknown } | null;
      if (!Array.isArray(loaded?.data)) throw new Error("Codex did not say which chats it has loaded");
      const rows: ThreadRow[] = [];
      // One by one: `thread/list` can leave a loaded chat out.
      for (const id of loaded.data as unknown[]) {
        const answer = (await c.request("thread/read", { threadId: id, includeTurns: false })) as { thread?: unknown } | null;
        const row = threadRows({ data: [answer?.thread ?? null] })[0];
        if (row === undefined || row.id !== id) throw new Error(`Codex did not say whether a turn runs in the chat ${JSON.stringify(id)}`);
        rows.push(row);
      }
      const active = rows.filter((r) => r.status === "active").map((r) => r.id);
      const last = state.turn;
      // Over, and no waker saw it end: its record stays until its senders were seen to (settleLost).
      if (last?.items !== undefined && last.items.length > 0 && !active.includes(last.thread)) {
        return { rows, lost: { items: last.items, end: await endOf(c, last) }, ...(active.length > 0 ? { busy: RUNNING } : {}) };
      }
      if (active.length === 0) {
        await endTurn();
        return { rows };
      }
      // One it has no record of gets its time from now.
      if (state.turn === undefined || !active.includes(state.turn.thread)) {
        state.turn = { thread: active[0]!, until: at.now() + TURN_MS };
        await save();
      }
      const turn = state.turn;
      if (at.now() < turn.until) return { rows, busy: RUNNING };
      if (turn.id === undefined) {
        const id = await runningTurn(c, turn.thread);
        if (id === undefined) return { rows, busy: STUCK };
        // Written down before it is stopped: a later check looks up by it how the turn ended (endOf).
        turn.id = id;
        await save();
      }
      await c.request("turn/interrupt", { threadId: turn.thread, turnId: turn.id }).catch(() => undefined);
      return { rows, busy: OVERDUE };
    },

    open: async (c, log) => {
      const chat = state.chat;
      let why = "the session has none yet";
      if (chat !== undefined) {
        if (chat.session !== at.session) why = "the last one was for another session";
        else if (chat.turns >= CHAT_MAX_TURNS) why = `the last one had ${CHAT_MAX_TURNS} turns`;
        else if (at.now() - chat.made >= CHAT_MAX_MS) why = "the last one is 7 days old";
        else {
          // Only a chat Codex says it does not have is left. Any other trouble ends this check and keeps it.
          const answer = await c.request("thread/resume", { threadId: chat.thread, ...permissions }).catch((error: unknown) => {
            if (isGone(error, chat.thread)) return undefined;
            throw error;
          });
          // One that is loaded need not take the permissions asked for: the answer says which it has.
          if (confirmed(answer)) return chat.thread;
          why = answer === undefined ? "Codex no longer has the last one" : "the last one no longer has the permissions wim gave it";
        }
      }
      const answer = (await c.request("thread/start", permissions)) as { thread?: { id?: unknown } } | null;
      const thread = answer?.thread?.id;
      if (typeof thread !== "string") throw new Error("Codex made no new chat");
      if (!confirmed(answer)) throw new Error("Codex did not confirm that the headless chat is read-only, has no network and asks for no approval, so no turn starts");
      state.chat = { thread, session: at.session, made: at.now(), turns: 0 };
      await save();
      log(`started the headless chat ${thread}: ${why}`);
      return thread;
    },

    starting: async (thread, items) => {
      state.turn = { thread, until: at.now() + TURN_MS, items };
      await save();
    },
    started: async (id) => {
      state.chat!.turns++;
      if (id !== undefined) state.turn!.id = id;
      await save();
    },
    ended: endTurn,
    overdue: async () => {
      state.turn = { ...state.turn!, until: at.now(), items: [] };
      await save();
    },
  };
}

/** The turns of `thread`: none when Codex answers with an error, as for a chat that is gone. Rejects when it gives no answer, which says nothing about them. */
async function turnsOf(c: CodexConnection, thread: string): Promise<Array<{ id?: unknown; status?: unknown } | null>> {
  const answer = (await c.request("thread/read", { threadId: thread, includeTurns: true }).catch((error: unknown) => {
    if (error instanceof CodexRpcError) return null;
    throw error;
  })) as { thread?: { turns?: unknown } | null } | null;
  const turns = answer?.thread?.turns;
  return Array.isArray(turns) ? turns : [];
}

/** How a turn that is over did, when Codex says that it did not complete. */
async function endOf(c: CodexConnection, turn: Turn): Promise<"failed" | "interrupted" | undefined> {
  if (turn.id === undefined) return undefined;
  const status = (await turnsOf(c, turn.thread)).find((t) => t?.id === turn.id)?.status;
  return status === "failed" || status === "interrupted" ? status : undefined;
}

/** The id of the one turn that runs in `thread`, or undefined when Codex does not say. */
async function runningTurn(c: CodexConnection, thread: string): Promise<string | undefined> {
  const running = (await turnsOf(c, thread)).filter((t) => t?.status === "inProgress");
  const id = running.length === 1 ? running[0]!.id : undefined;
  return typeof id === "string" ? id : undefined;
}

// ---- launchd ----

/** The launchd labels of the two headless agents. */
export const HEADLESS_LABELS = { server: "dev.worldinmotion.codex-headless-appserver", wake: "dev.worldinmotion.codex-headless-wake" } as const;
export const HEADLESS_UNITS = ["config", "rules", "server", "wake"] as const;
export type HeadlessUnit = (typeof HEADLESS_UNITS)[number];

/** The home's two files and the two agents, printed for the person to install: one alone as the file holds it, else all, each under the path it goes to. */
export function headlessUnits(o: { wim: readonly string[]; wimHome: string; userHome: string; name: string; mesh: string; home: string; cwd: string; path: string; rules: string; codex?: string }, only?: HeadlessUnit): string {
  const env = { WIM_HOME: o.wimHome, PATH: o.path };
  const log = (label: string): string => join(o.userHome, "Library", "Logs", `wim-${label.slice("dev.worldinmotion.".length)}.log`);
  const agent = (label: string): string => join(o.userHome, "Library", "LaunchAgents", `${label}.plist`);
  const { server, wake } = HEADLESS_LABELS;
  const codex = o.codex === undefined ? [] : ["--codex", o.codex];
  const units: Record<HeadlessUnit, [string, string]> = {
    config: [join(o.home, "config.toml"), HEADLESS_CONFIG.trimEnd()],
    rules: [join(o.home, "rules", RULES_FILE), o.rules.trimEnd()],
    server: [agent(server), plist(server, [...o.wim, "codex", "panel-bridge", ...codex, "--", "app-server", "--listen", "unix://"], { ...env, CODEX_HOME: o.home }, log(server))],
    wake: [agent(wake), plist(wake, [...o.wim, "codex", "panel-wake", "--as", o.name, "--mode", "headless", "--codex-home", o.home, "--cwd", o.cwd], { ...env, WIM_MESH: o.mesh }, log(wake))],
  };
  if (only !== undefined) return units[only][1];
  return HEADLESS_UNITS.map((u) => `# ${units[u][0]} (units --launchd ${u})\n${units[u][1]}\n`).join("\n");
}
