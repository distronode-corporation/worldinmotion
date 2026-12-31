// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// `wim hook <agent>`: an agent's turn-end hook (docs/peers.md, waking at turn end). When messages
// from trusted peers, or idle notices this session asked for about trusted peers, wait in this
// agent session's spool and were not announced yet (wake.ts), it asks the agent for one more turn
// with a fixed line: how many, and to call `inbox`. Nothing a peer or the relay wrote or chose
// (text, names, addresses, file names) ever reaches that line (SECURITY-MODEL section 7.1).
// Anything unclear lets the agent stop, and the command always exits 0. The turn it asks for is a
// mesh turn: the session's presence reads `busy-mesh` before the line is printed, so what the agent
// sends in it is marked derived (SPEC 6a), and a turn end that lets the agent stop writes a turn
// mark, `idle <n>`, so the client reports idle at every turn end (armed idle notices fire). With
// `start`, `wim hook <agent> start` is the turn-start hook: it writes `busy`, never over `busy-mesh`.

import { join } from "node:path";
import type { Readable } from "node:stream";
import { parseChain, sameProcess, type Ancestor } from "./ancestry.ts";
import { lockHeldBy, readJson, readText, tryRemove, writeAtomic, writeJson, type FsEnv } from "./fsx.ts";
import { Home } from "./home.ts";
import { MeshFiles } from "./mesh.ts";
import { homeChoice, type Platform } from "./platform.ts";
import { listSessions, SessionFiles } from "./session.ts";
import { turnBegan, turnGoesOn, turnOver, type WorkWhy } from "./work.ts";
import { announce, keepMeshTurn, markIdle, NOTHING_NEW, waitingIn, wakeText } from "./wake.ts";

export { ANNOUNCED_FILE, wakeText } from "./wake.ts";

/** The file `wim mcp` keeps in its session directory while it runs: its pid and the processes above it. */
export const POINTER_FILE = "ancestry.json";
/** The nearest process the hook shares with `wim mcp` must be at most this many levels above the hook. */
export const HOOK_LEVELS = 3;
/** A payload larger than this is not read: no wake. */
export const HOOK_INPUT_MAX = 1 << 20;
/** How long the hook waits for the agent to finish writing its payload. */
export const HOOK_INPUT_MS = 5000;

/**
 * One turn end, as the hook reads it: the agent's own session key, and whether this stop already
 * follows a continuation. `ends` says why a turn end may not wake (a turn the person aborted or that
 * failed): it still ends a mesh turn. `how` is the same for the board, where the agent says which.
 */
type Stop = { key: string; continued: boolean; ends?: string; how?: WorkWhy };

type Payload = Record<string, unknown>;

type AgentHook = {
  /** The stop, or undefined when the payload is not one this agent sends at turn end. */
  read(p: Payload): Stop | undefined;
  /** Whether the payload is the one this agent sends at a turn's start; absent: no start entry. */
  start?: (p: Payload) => boolean;
  /** What lets a turn start: nothing, or the JSON the agent requires. */
  go?: string;
  /** What asks this agent for one more turn with `text`. */
  wake(text: string): string;
  /** What lets it stop: nothing, or the JSON the agent requires. */
  allow: string;
};

const key = (v: unknown): string | undefined => (typeof v === "string" && v !== "" && v.length <= 256 ? v : undefined);

/** A stop whose session key and continuation flag are both what the agent documents, or undefined. */
function flagged(id: unknown, active: unknown): Stop | undefined {
  const k = key(id);
  return k === undefined || typeof active !== "boolean" ? undefined : { key: k, continued: active };
}

/**
 * Each agent's turn-end hook (docs/spikes.md, the wake spikes): the event, its session key, its
 * per-cycle flag, and its output. Gemini CLI and Antigravity are read from captured payloads, the
 * others from their documentation.
 */
export const HOOK_AGENTS: Readonly<Record<string, AgentHook>> = {
  gemini: {
    read: (p) => (p.hook_event_name === "AfterAgent" ? flagged(p.session_id, p.stop_hook_active) : undefined),
    start: (p) => p.hook_event_name === "BeforeAgent" && key(p.session_id) !== undefined,
    wake: (text) => JSON.stringify({ decision: "deny", reason: text }),
    allow: "",
  },
  // No per-cycle flag: `executionNum` counts the calls in one prompt, and nothing captured shows when
  // it starts again, so only the announced record bounds it. A stop that carries an error is not woken.
  // No start entry: `PreInvocation` runs before every model call, not once per turn. Each stop still
  // writes a new turn mark, so a notice armed on the session fires.
  antigravity: {
    read: (p) => {
      const k = key(p.conversationId);
      if (k === undefined) return undefined;
      return p.error !== undefined && p.error !== "" ? { key: k, continued: false, ends: "the turn ended with an error", how: "error" } : { key: k, continued: false };
    },
    wake: (text) => JSON.stringify({ decision: "continue", reason: text }),
    allow: "",
  },
  // Stop expects JSON on stdout when it exits 0.
  codex: {
    read: (p) => (p.hook_event_name === "Stop" ? flagged(p.session_id, p.stop_hook_active) : undefined),
    // Plain text on a `UserPromptSubmit` hook's stdout becomes context for the model: it prints nothing.
    start: (p) => p.hook_event_name === "UserPromptSubmit" && key(p.session_id) !== undefined,
    wake: (text) => JSON.stringify({ decision: "block", reason: text }),
    allow: "{}",
  },
  // `loop_count` counts follow-ups over the whole conversation, so it is no per-cycle flag. A turn
  // the person aborted, or one that failed, is not woken.
  cursor: {
    read: (p) => {
      const k = key(p.conversation_id);
      if (k === undefined || p.hook_event_name !== "stop") return undefined;
      return p.status === "completed" ? { key: k, continued: false } : { key: k, continued: false, ends: "the turn was aborted or failed", how: p.status === "aborted" ? "interrupted" : "error" };
    },
    // `beforeSubmitPrompt` documents no default for empty output, so the hook says to go on.
    start: (p) => p.hook_event_name === "beforeSubmitPrompt" && key(p.conversation_id) !== undefined,
    go: JSON.stringify({ continue: true }),
    wake: (text) => JSON.stringify({ followup_message: text }),
    allow: "",
  },
  // The `agentStop` event's camelCase payload; its loop flag keeps the snake_case name. That form
  // names no event: `userPromptSubmitted` is the one with a prompt and no loop flag. An entry
  // configured under the VS Code-compatible names (`Stop`, `UserPromptSubmit`) gets snake_case
  // payloads that name their event instead.
  copilot: {
    read: (p) => (p.hook_event_name === undefined ? flagged(p.sessionId, p.stop_hook_active) : p.hook_event_name === "Stop" ? flagged(p.session_id, p.stop_hook_active) : undefined),
    start: (p) =>
      p.hook_event_name === undefined
        ? key(p.sessionId) !== undefined && typeof p.prompt === "string" && !Object.hasOwn(p, "stop_hook_active")
        : p.hook_event_name === "UserPromptSubmit" && key(p.session_id) !== undefined,
    wake: (text) => JSON.stringify({ decision: "block", reason: text }),
    allow: "",
  },
};

/** What the hook reads: its payload and where the device's state lives. */
export type HookOptions = {
  agent: string;
  /** `start`: the turn-start hook; absent: the turn-end hook. */
  event?: "start";
  /** The payload as text; undefined when it was too large or never finished. */
  input: string | undefined;
  env: Record<string, string | undefined>;
  platform: Platform;
  homedir: string;
  uid: number | undefined;
  pid: number;
  now: () => number;
  /** The processes above the hook, nearest first; undefined when they cannot be read here. */
  ancestry?: (levels: number) => Promise<Ancestor[]>;
};

/** What to print, and why, for `WIM_DEBUG=1`. */
export type HookAnswer = { out: string; why: string };

/** Decides one turn end, or with `event: "start"` marks one turn start. Never rejects. */
export async function hookAnswer(o: HookOptions): Promise<HookAnswer> {
  const agent = Object.hasOwn(HOOK_AGENTS, o.agent) ? HOOK_AGENTS[o.agent]! : undefined;
  if (agent === undefined) return { out: "", why: "not an agent the hook knows" };
  if (o.event === "start") return started(agent, o);
  const payload = readPayload(o.input);
  const stop = payload === undefined ? undefined : agent.read(payload);
  if (stop === undefined) return { out: agent.allow, why: "not a turn-end payload this agent sends" };
  if (stop.continued) return { out: agent.allow, why: await ended(o, "this stop already follows a continuation") };
  if (stop.ends !== undefined) return { out: agent.allow, why: await ended(o, stop.ends, stop.how) };
  const found = await waiting(o, `${o.agent}\0${stop.key}`).catch(cannotTell);
  if (typeof found === "string") return { out: agent.allow, why: found };
  return { out: agent.wake(wakeText(found.messages, found.notices)), why: `${found.messages + found.notices} waiting (messages ${found.messages}, notices ${found.notices})` };
}

/** What the board shows is never a reason to fail or hold a turn. */
const ignore = (): undefined => undefined;

const cannotTell = (error: unknown): string => `cannot tell: ${(error as Error).message}`;

/**
 * A turn end that may not wake (it follows a continuation, or the turn was aborted or failed): a
 * mesh turn the hook asked for ends, so the one session reads `idle`.
 */
async function ended(o: HookOptions, why: string, how?: WorkWhy): Promise<string> {
  const found = await locate(o).catch(cannotTell);
  return typeof found === "string" ? `${why}; nothing written: ${found}` : settle(found, why, o.now(), how);
}

/**
 * A turn start: the one session reads `busy`, unless it reads `busy-mesh`. Only a turn end clears
 * that, so a start the agent also fires for a continuation cannot unmark a mesh turn. The mark is
 * written again, as this turn's own: a UI that asked for a turn and could not start it then does not
 * take it back (releaseMark). Nothing is
 * printed but what lets the turn go on.
 */
async function started(agent: AgentHook, o: HookOptions): Promise<HookAnswer> {
  const go = agent.go ?? "";
  if (agent.start === undefined) return { out: go, why: "this agent has no turn-start entry" };
  const payload = readPayload(o.input);
  if (payload === undefined || !agent.start(payload)) return { out: go, why: "not a turn-start payload this agent sends" };
  const found = await locate(o).catch(cannotTell);
  if (typeof found === "string") return { out: go, why: `nothing written: ${found}` };
  if ((await readText(found.files.presencePath).catch(() => undefined))?.trim() === "busy-mesh") {
    await keepMeshTurn(found.files, found.env);
    await turnBegan(found.files, o.now(), found.env, true).catch(ignore);
    return { out: go, why: "a mesh turn runs: busy-mesh kept" };
  }
  await turnBegan(found.files, o.now(), found.env, false).catch(ignore);
  return writeAtomic(found.files.presencePath, "busy", found.env).then(
    () => ({ out: go, why: "busy" }),
    (error: unknown) => ({ out: go, why: `busy not written: ${(error as Error).message}` }),
  );
}

/** The payload as a JSON object, or undefined. */
function readPayload(input: string | undefined): Payload | undefined {
  if (input === undefined) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(input);
  } catch {
    return undefined;
  }
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Payload) : undefined;
}

/** How many messages and notices wait for this agent session and announce something new, or why there is no wake. */
async function waiting(o: HookOptions, sessionKey: string): Promise<{ messages: number; notices: number } | string> {
  const found = await locate(o);
  if (typeof found === "string") return found;
  const { mesh, files, env } = found;
  const now = o.now();
  const items = await waitingIn(mesh, files, env, now);
  if (items === undefined) return settle(found, "nothing waiting", now);
  const why = await announce(files, sessionKey, items.newest, now, env, true);
  if (typeof why === "string") return why === NOTHING_NEW ? settle(found, why, now) : why;
  await turnGoesOn(files, now, env).catch(ignore);
  return { messages: items.messages, notices: items.notices };
}

type Located = { mesh: MeshFiles; files: SessionFiles; env: FsEnv };

/** The device's mesh and the one session the hook runs beside, or why there is none. */
async function locate(o: HookOptions): Promise<Located | string> {
  if (o.ancestry === undefined) return "the processes above the hook cannot be read here";
  const env: FsEnv = { platform: o.platform, pid: o.pid };
  const home = new Home(homeChoice(o.env, o.platform, o.homedir).root, { ...env, uid: o.uid });
  const mesh = new MeshFiles(home.meshDir(await home.pickMesh(o.env["WIM_MESH"])), env);
  const files = await sessionFor(mesh, (await o.ancestry(HOOK_LEVELS)).slice(0, HOOK_LEVELS), env);
  return typeof files === "string" ? files : { mesh, files, env };
}

/**
 * A turn end that lets the agent stop: the session's presence reads a new turn mark (wake.ts
 * `markIdle`), which ends a mesh turn the hook asked for. One that cannot be written is left as it
 * was: a session still marked `busy-mesh` only marks more of what it sends as derived.
 */
async function settle(at: Located, why: string, now: number, how?: WorkWhy): Promise<string> {
  await turnOver(at.files, now, at.env, how).catch(ignore);
  return markIdle(at.files, now, at.env).then(
    () => why,
    (error: unknown) => `${why}; idle not written: ${(error as Error).message}`,
  );
}

type Pointer = { pid: number; chain: Ancestor[] };

/** Records, for the hook, which processes run above this `wim mcp`. */
export async function writePointer(dir: string, pid: number, chain: readonly Ancestor[], env: FsEnv): Promise<void> {
  await writeJson(join(dir, POINTER_FILE), { v: 1, pid, chain }, env);
}

/** Removes the pointer; one that cannot be removed is left (the liveness lock already tells it is stale). */
export async function removePointer(dir: string, env: FsEnv): Promise<void> {
  await tryRemove(join(dir, POINTER_FILE), env).catch(() => undefined);
}

async function readPointer(dir: string): Promise<Pointer | undefined> {
  const raw = (await readJson(join(dir, POINTER_FILE)).catch(() => undefined)) as Partial<{ v: number; pid: number; chain: unknown }> | undefined;
  const chain = parseChain(raw?.chain);
  return raw?.v === 1 && Number.isSafeInteger(raw.pid) && chain !== undefined && chain.length > 0 ? { pid: raw.pid!, chain } : undefined;
}

/** Whether the `wim mcp` that wrote a pointer still runs the session: it holds the liveness lock. */
async function runs(files: SessionFiles, pid: number, env: FsEnv): Promise<boolean> {
  return lockHeldBy(files.liveLock, pid, env);
}

/**
 * The one session that runs inside the same agent session as the hook. For each live session, the
 * nearest process above the hook that it shares; the nearest of those wins, held by exactly one
 * session, and it must be the process that started that `wim mcp`, so a shared terminal or IDE
 * window never counts. Anything else is a reason not to wake.
 */
async function sessionFor(mesh: MeshFiles, mine: readonly Ancestor[], env: FsEnv): Promise<SessionFiles | string> {
  const found: Array<{ files: SessionFiles; level: number; direct: boolean }> = [];
  for (const sid of await listSessions(mesh)) {
    const files = new SessionFiles(mesh, sid, env);
    const pointer = await readPointer(files.dir);
    if (pointer === undefined || !(await runs(files, pointer.pid, env))) continue;
    const level = mine.findIndex((a) => pointer.chain.some((b) => sameProcess(a, b)));
    if (level >= 0) found.push({ files, level, direct: sameProcess(pointer.chain[0]!, mine[level]!) });
  }
  if (found.length === 0) return "no running session shares a process with the hook";
  const nearest = Math.min(...found.map((f) => f.level));
  const at = found.filter((f) => f.level === nearest);
  if (at.length > 1) return `${at.length} sessions share the nearest process: not one session`;
  return at[0]!.direct ? at[0]!.files : "the nearest shared process did not start a session's `wim mcp`";
}

/**
 * The payload on stdin: at most `max` bytes, within `ms`. Undefined when it is larger, never
 * ends, or the stream fails.
 */
export function readInput(stream: Readable, max = HOOK_INPUT_MAX, ms = HOOK_INPUT_MS): Promise<string | undefined> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const done = (value: string | undefined): void => {
      clearTimeout(timer);
      stream.off("data", onData);
      stream.off("end", onEnd);
      stream.off("error", onError);
      stream.pause();
      resolve(value);
    };
    const onData = (chunk: Buffer | string): void => {
      const b = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      size += b.length;
      if (size > max) return done(undefined);
      chunks.push(b);
    };
    const onEnd = (): void => done(Buffer.concat(chunks).toString("utf8"));
    const onError = (): void => done(undefined);
    const timer = setTimeout(() => done(undefined), ms);
    stream.on("data", onData);
    stream.on("end", onEnd);
    stream.on("error", onError);
  });
}
