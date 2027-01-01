// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// What an agent session does, for the board (docs/design.md, The board): the two small files in the
// session's directory, and the one function that turns them into what every view shows. The files
// hold words of fixed lists, times and the agent's own line: never a command, a path, a prompt or
// anything else of the conversation.

import { findSecrets, sanitizeForDisplay, type Card, type Peer, type WorkInfo } from "@worldinmotion/protocol";
import { join } from "node:path";
import { readJson, writeJson, type FsEnv } from "./fsx.ts";
import { columns } from "./permits.ts";
import type { SessionFiles } from "./session.ts";

/** Written by the agent's hooks: the plugin (plugins/claude-code/hooks/work.ts), `wim hook`, `wim run`. */
export const WORK_FILE = "work.json";
/** Written by `wim mcp` for the `board` tool. */
export const SAID_FILE = "said.json";

export const WORK_STATES = ["working", "needs_you", "waiting", "idle", "stopped", "unknown"] as const;
/** `turn_ended`: a turn ended, and nothing would say that the next one began. `silent`: a turn began, and this agent gives no sign of life. */
export const WORK_WHYS = ["permission", "question", "plan", "job", "wake", "error", "limit", "refused", "interrupted", "turn_ended"] as const;
export const WORK_DOINGS = ["command", "edit", "read", "web", "agents", "tool", "think"] as const;
export type WorkState = (typeof WORK_STATES)[number];
export type WorkWhy = (typeof WORK_WHYS)[number];
export type WorkDoing = (typeof WORK_DOINGS)[number];

/** `work.json`. Times are this device's clock. */
export type Work = {
  v: 1;
  state: WorkState;
  why?: WorkWhy;
  doing?: WorkDoing;
  since: number;
  /** The last sign of life. */
  seen: number;
  /** When the latest turn began, and the latest one the person started. */
  turn?: number;
  person?: number;
  /** The writer reports signs of life during a turn, so silence means something. */
  beats?: true;
};

/** `said.json`: the agent's line. */
export type Said = { v: 1; text: string; at: number; needs_you?: true };

/** The longest line, in characters. */
export const SAY_MAX = 120;
/** How long a turn may be silent before it is `no_news`, and while one command runs. */
export const SILENT_MS = 10 * 60_000;
export const SILENT_COMMAND_MS = 30 * 60_000;
/** How long a sent task without a result counts as waited for. */
export const TASK_WAIT_MS = 2 * 3_600_000;

const isTime = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) >= 0;
const optional = (x: unknown, ok: (x: unknown) => boolean): boolean => x === undefined || ok(x);
const oneOf = (list: readonly string[]) => (x: unknown): boolean => typeof x === "string" && list.includes(x);

/** A `work.json` as read, or undefined when it is not exactly one: only its known fields are kept. */
export function parseWork(raw: unknown): Work | undefined {
  const w = raw as Partial<Work> | null | undefined;
  if (w?.v !== 1 || !oneOf(WORK_STATES)(w.state) || !isTime(w.since) || !isTime(w.seen)) return undefined;
  if (!optional(w.why, oneOf(WORK_WHYS)) || !optional(w.doing, oneOf(WORK_DOINGS)) || !optional(w.turn, isTime) || !optional(w.person, isTime)) return undefined;
  return compact<Work>({ v: 1, state: w.state!, why: w.why, doing: w.doing, since: w.since, seen: w.seen, turn: w.turn, person: w.person, beats: w.beats === true ? true : undefined });
}

/** `o` without its undefined fields. */
function compact<T extends object>(o: { [K in keyof T]: T[K] | undefined }): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
}

/** A `said.json` as read, or undefined when it is not one. */
export function parseSaid(raw: unknown): Said | undefined {
  const s = raw as Partial<Said> | null | undefined;
  if (s?.v !== 1 || typeof s.text !== "string" || s.text === "" || s.text.length > 2 * SAY_MAX || !isTime(s.at)) return undefined;
  return { v: 1, text: s.text, at: s.at, ...(s.needs_you === true ? { needs_you: true as const } : {}) };
}

export const readWork = (files: SessionFiles): Promise<Work | undefined> => readJson(join(files.dir, WORK_FILE)).then(parseWork, () => undefined);
export const readSaid = (files: SessionFiles): Promise<Said | undefined> => readJson(join(files.dir, SAID_FILE)).then(parseSaid, () => undefined);
const writeWork = (files: SessionFiles, work: { [K in keyof Work]: Work[K] | undefined }, env: FsEnv): Promise<void> => writeJson(join(files.dir, WORK_FILE), compact<Work>(work), env);

/**
 * `wim mcp` opened the session: an agent runs in it, and what it did before counts no more. When the
 * person last spoke and the last turn began still do, for a session taken back: a line the person
 * answered stays answered, and an old one is still an earlier one.
 */
export async function sessionOpened(files: SessionFiles, now: number, env: FsEnv): Promise<void> {
  const before = await readWork(files);
  await writeWork(files, { v: 1, state: "unknown", why: undefined, doing: undefined, since: now, seen: now, turn: before?.turn, person: before?.person, beats: undefined }, env);
}

/** A turn began, by a hook that says only that: the person's, or one a peer's message started (`mesh`). */
export async function turnBegan(files: SessionFiles, now: number, env: FsEnv, mesh: boolean): Promise<void> {
  const before = await readWork(files);
  await writeWork(files, { v: 1, state: "working", why: undefined, doing: undefined, since: now, seen: now, turn: now, person: mesh ? before?.person : now, beats: undefined }, env);
}

/** The agent goes on by itself after a turn end (a wake): a mesh turn. Nothing when no turn was known to run (turnOver). */
export async function turnGoesOn(files: SessionFiles, now: number, env: FsEnv): Promise<void> {
  if ((await readWork(files))?.state === "working") await turnBegan(files, now, env, true);
}

/**
 * A turn ended, by a hook that says only that. With no turn known to have begun, the agent's
 * turn-start hook is missing or it has none: the next turn would begin unseen, so `idle` or
 * `stopped` could be shown while one runs. The state is `unknown` then.
 */
export async function turnOver(files: SessionFiles, now: number, env: FsEnv, stopped?: WorkWhy): Promise<void> {
  const before = await readWork(files);
  const seen = before?.state === "working";
  const how = !seen ? { state: "unknown" as const, why: "turn_ended" as const } : stopped === undefined ? { state: "idle" as const, why: undefined } : { state: "stopped" as const, why: stopped };
  await writeWork(files, { v: 1, ...how, doing: undefined, since: now, seen: now, turn: before?.turn, person: before?.person, beats: undefined }, env);
}

/** Why a line is refused, in words for the agent that wrote it; undefined when it is fine. */
export function sayRefusal(text: string): string | undefined {
  if (text.trim() === "") return "text is empty: write one line that says what you work on now";
  if (/[\p{Cc}\u2028\u2029]/u.test(text)) return "text must be one line, with no line breaks or control characters";
  if ([...text].length > SAY_MAX) return `text is ${[...text].length} characters: at most ${SAY_MAX}`;
  const secrets = findSecrets(text);
  return secrets.length === 0 ? undefined : `text appears to contain a secret (${secrets.join(", ")}): nothing was written. Say it without that; this check cannot be skipped`;
}

/** Writes the agent's line. The caller has checked it (sayRefusal). */
export function say(files: SessionFiles, text: string, needsYou: boolean, now: number, env: FsEnv): Promise<void> {
  return writeJson(join(files.dir, SAID_FILE), { v: 1, text: text.trim(), at: now, ...(needsYou ? { needs_you: true as const } : {}) } satisfies Said, env);
}

/** What a view shows of one session. `needs_person`: it goes first and is counted. */
export type Shown = {
  state: WorkState | "no_news" | "offline" | "standby";
  /** As in `work.json`; `said`: the agent said it needs the person; `session`: a task's result is due; `silent`: no sign of life to expect; `not_shared`: its device tells nothing more. */
  why?: WorkWhy | "said" | "session" | "silent" | "not_shared";
  doing?: WorkDoing;
  since?: number;
  seen?: number;
  said?: { text: string; at: number; earlier?: true };
  /** The session whose result is due, with `why` `session`. */
  waits_for?: string;
  needs_person: boolean;
};

/** What a session does, without its agent's line. That it needs the person still shows. */
export function unsaid({ said: _said, ...work }: Shown): Shown {
  return work;
}

/** Everything `shown` needs to know about one session. */
export type Facts = {
  work: Work | undefined;
  said: Said | undefined;
  /** Whether a live process holds the session and, if not, since when. */
  live: boolean;
  gone: number;
  /** The address of the oldest task's recipient this session still waits for (pendingTask). */
  pending: { to: string; at: number } | undefined;
};

/** The state a session is in now, from what its files say. */
function stateNow(f: Facts, now: number): Omit<Shown, "said" | "needs_person" | "seen"> {
  if (!f.live) return { state: "offline", since: f.gone };
  const w = f.work;
  const asks = f.said?.needs_you === true && !((w?.person ?? 0) > f.said.at) ? { state: "needs_you" as const, why: "said" as const, since: f.said.at } : undefined;
  if (w === undefined) return asks ?? { state: "unknown" };
  const base = compact<{ state: WorkState; why?: WorkWhy; doing?: WorkDoing; since: number }>({ state: w.state, why: w.why, doing: w.doing, since: w.since });
  if (w.state === "needs_you" || w.state === "stopped") return base;
  const seen = Math.max(w.seen, f.said?.at ?? 0);
  if (w.state === "working" && w.beats === true && now - seen > (w.doing === "command" ? SILENT_COMMAND_MS : SILENT_MS)) return { ...base, state: "no_news", since: seen };
  if (asks !== undefined) return asks;
  if (w.state === "working" && w.beats !== true && now - seen > SILENT_MS) return { state: "unknown", why: "silent", since: w.since };
  if (w.state === "idle" && f.pending !== undefined) return { state: "waiting", why: "session", since: w.since, waits_for: f.pending.to };
  return base;
}

/** What to show for one session at `now`. */
export function shown(f: Facts, now: number): Shown {
  const s = stateNow(f, now);
  const seen = f.work === undefined ? f.said?.at : Math.max(f.work.seen, f.said?.at ?? 0);
  return compact<Shown>({
    state: s.state,
    why: s.why,
    doing: s.doing,
    since: s.since,
    seen,
    said: f.said === undefined ? undefined : { text: f.said.text, at: f.said.at, ...(f.said.at < (f.work?.turn ?? 0) ? { earlier: true as const } : {}) },
    waits_for: s.waits_for,
    needs_person: s.state === "needs_you" || s.state === "no_news" || (s.state === "stopped" && s.why !== "interrupted"),
  });
}

/** The oldest task the session sent in the last 2 hours that has no result yet (client.ts `recordSentTask`). */
export async function pendingTask(files: SessionFiles, now: number): Promise<{ to: string; at: number } | undefined> {
  const raw = (await readJson(files.sentTasksPath).catch(() => undefined)) as Record<string, { at?: unknown; to?: unknown; answered?: unknown } | null> | null | undefined;
  return Object.values(raw ?? {})
    .flatMap((t) => (typeof t?.at === "number" && typeof t.to === "string" && t.answered === undefined && now - t.at <= TASK_WAIT_MS ? [{ to: t.to, at: t.at }] : []))
    .sort((a, b) => a.at - b.at)[0];
}

/**
 * What this session's card says of its work (SPEC section 17): the agent's line and `work`, with times in
 * the relay's time (`skew`: how far that is ahead of this device's clock). Undefined in a session no
 * agent runs in. The state is the one its files give; whether it fell silent is the reader's to say.
 */
export async function cardWork(files: SessionFiles, skew: number, now: number): Promise<Pick<Card, "title" | "work"> | undefined> {
  const [work, line, pending] = await Promise.all([readWork(files), readSaid(files), pendingTask(files, now)]);
  if (work === undefined) return undefined;
  // Checked again here: any program of the person's can write the file.
  const said = line !== undefined && sayRefusal(line.text) === undefined ? line : undefined;
  const s = stateNow({ work: { ...work, seen: now }, said, live: true, gone: now, pending }, now);
  const there = (t: number): number => Math.max(0, Math.round(t + skew));
  return {
    ...(said === undefined ? {} : { title: said.text }),
    work: compact<WorkInfo>({
      state: s.state,
      why: s.why,
      since: there(s.since!),
      seen: work.beats === true ? there(Math.max(work.seen, said?.at ?? 0)) : undefined,
      doing: s.doing,
      said: said === undefined ? undefined : there(said.at),
      needs_you: s.why === "said" ? true : undefined,
    }),
  };
}

/** A working session's card goes again for a new sign of life at most this often. */
export const CARD_BEAT_MS = 5 * 60_000;

/** Whether two cards say the same of a session's work, but for the last sign of life and the activity. */
export function sameWork(a: WorkInfo | undefined, b: WorkInfo | undefined): boolean {
  return a?.state === b?.state && a?.why === b?.why && a?.since === b?.since && a?.said === b?.said && a?.needs_you === b?.needs_you;
}

/** Whether a card is due for a new sign of life alone: the session works, and the last card is CARD_BEAT_MS old. */
export function beatDue(last: WorkInfo | undefined, next: WorkInfo | undefined, age: number): boolean {
  return next?.state === "working" && (next.seen ?? 0) > (last?.seen ?? 0) && age >= CARD_BEAT_MS;
}

/** Sessions of these kinds are wim's own: a terminal, a VS Code window, the approvals service. No agent runs in one. */
const NO_AGENT: ReadonlySet<string> = new Set(["cli", "vscode", "approvals"]);
const known = <T extends string>(list: readonly T[], x: string | undefined): T | undefined => list.find((w) => w === x);

/** What a card says of its session's work, and when it was made, by its device's clock. */
export type CardWork = WorkInfo & { title?: string; at?: number };

/**
 * Whether the relay knows that no turn runs while the card knows nothing yet: it was made as the session
 * opened, and a turn ended since. The session said so itself on this connection (`presence`: every other one is
 * listed as idle too), and after the card was made. A card that gives a reason is not one that knows nothing.
 * Where the card's device has its clock ahead, the card seems newer and is waited for, a minute at most.
 */
const idleSince = (p: Pick<Peer, "status" | "since" | "presence">, info: CardWork): boolean =>
  p.status === "idle" && p.presence === true && info.state === "unknown" && info.why === undefined && p.since > Math.max(info.since, info.at ?? 0);

/**
 * What to show of a session on another device: the relay's presence, which is newer, and what its card
 * adds (SPEC section 17). `info` is undefined when its device shares nothing with this one. Undefined
 * for a session no agent runs in.
 */
export function theirWork(p: Pick<Peer, "kind" | "status" | "since" | "presence">, standby: boolean, info: CardWork | undefined, skew: number, now: number): Shown | undefined {
  if (info === undefined && NO_AGENT.has(p.kind)) return undefined;
  const here = (t: number): number => t - skew;
  const since = here(p.since);
  const said: Said | undefined = info?.said === undefined || info.title === undefined || info.title === "" ? undefined : { v: 1, text: info.title, at: here(info.said), ...(info.needs_you === true ? { needs_you: true as const } : {}) };
  const line = said === undefined ? {} : { said: { text: said.text, at: said.at } };
  if (standby) return { state: "standby", ...line, needs_person: false };
  if (p.status === "offline") return { state: "offline", since, ...line, needs_person: false };
  if (info === undefined) return { state: p.status === "busy" ? "working" : "idle", why: "not_shared", since, needs_person: false };
  const state = known(WORK_STATES, info.state) ?? "unknown";
  const why = info.why === "session" ? undefined : known(WORK_WHYS, info.why);
  const prompt = state === "needs_you" && info.needs_you !== true;
  // The card is up to a minute behind the relay: its word on whether a turn runs goes first.
  const work: Work =
    p.status === "busy" && state !== "working" && !prompt
      ? { v: 1, state: "working", since, seen: now }
      : (p.status === "idle" && (state === "working" || prompt)) || idleSince(p, info)
        ? { v: 1, state: "idle", since, seen: now }
        : compact<Work>({ v: 1, state: prompt || state !== "needs_you" ? state : "unknown", why, doing: known(WORK_DOINGS, info.doing), since: here(info.since), seen: here(info.seen ?? info.since), turn: state === "working" ? here(info.since) : undefined, person: undefined, beats: info.seen === undefined ? undefined : true });
  const { seen: _seen, ...s } = shown({ work, said, live: true, gone: now, pending: undefined }, now);
  return { ...s, ...(info.why === "session" && s.state === "waiting" ? { why: "session" as const } : {}), ...(info.seen === undefined ? {} : { seen: here(info.seen) }) };
}

/** The words for each state. Every view names the state in words, never by color or icon alone. */
export const STATE_LABEL: Readonly<Record<Shown["state"], string>> = {
  working: "Working",
  needs_you: "Waiting for you",
  waiting: "Waiting",
  idle: "Idle",
  stopped: "Stopped",
  no_news: "No news",
  offline: "Offline",
  standby: "Standby",
  unknown: "Unknown",
};

const ASKS: Readonly<Record<WorkDoing, string>> = {
  command: "asks to run a command",
  edit: "asks to edit files",
  read: "asks to read files",
  web: "asks to use the web",
  agents: "asks to start a helper agent",
  tool: "asks to use a tool",
  think: "asks for permission",
};

const DOES: Readonly<Record<WorkDoing, string>> = {
  command: "running a command",
  edit: "editing files",
  read: "reading files",
  web: "using the web",
  agents: "running helper agents",
  tool: "using a tool",
  think: "thinking",
};

/** Text that is not this client's own on one line, with what could hide or reorder it made visible. */
const line = (text: string): string => sanitizeForDisplay(text).replace(/\s+/g, " ");

/** What a state's `why` means, in words; empty when the state alone says it. */
export function whyText(s: Shown): string {
  switch (s.why) {
    case "permission":
      return ASKS[s.doing ?? "think"];
    case "question":
      return "asks you a question";
    case "plan":
      return "asks you to approve a plan";
    case "job":
      return "for a background job";
    case "wake":
      return "for a scheduled wake";
    case "session":
      return `for ${s.waits_for === undefined ? "another session" : line(s.waits_for)}`;
    case "error":
      return "ended in an error";
    case "limit":
      return "usage limit reached";
    case "refused":
      return "the model refused";
    case "interrupted":
      return "interrupted";
    case "turn_ended":
      return "its last turn ended; this agent does not report when one starts";
    case "not_shared":
      return "not shared";
    case "silent":
      return "a turn started; this agent gives no sign of life during one";
    default:
      return "";
  }
}

/** A span of time as a person reads it: whole minutes, then hours, then days. */
export function span(ms: number): string {
  const min = Math.max(0, Math.floor(ms / 60_000));
  if (min < 1) return "under 1 min";
  if (min < 60) return `${min} min`;
  return min < 48 * 60 ? `${Math.floor(min / 60)} h` : `${Math.floor(min / 1440)} days`;
}

/** The state column: the state and, but for a turn that runs, for how long. */
export function stateText(s: Shown, now: number): string {
  const quiet = s.state === "working" || s.state === "unknown" || s.since === undefined;
  const label = STATE_LABEL[s.state];
  if (quiet) return label;
  return s.state === "no_news" ? `${label} for ${span(now - s.since!)}` : `${label}, ${span(now - s.since!)}`;
}

/** With fewer columns than this left for the agent's words, none of them are shown. */
const SAID_LEAST = 10;

/**
 * The agent's line, quoted and named as the agent's, so that none can pass for the board's own words,
 * with its age; empty without one. With `room`, the quoted part is cut to fit that many columns, and
 * left out where it does not fit beside what says whose it is: a wrapped rest would stand on a line of its own.
 */
export function saidText(s: Shown, now: number, room = Infinity): string {
  if (s.said === undefined) return "";
  const age = `(${s.said.earlier === true ? "earlier, " : ""}${span(now - s.said.at)} ago)`;
  const chars = [...line(s.said.text)];
  const most = room - "Agent says ".length - age.length - 1;
  if (most < SAID_LEAST) return room >= 10 ? "Agent says" : "";
  const quoted = (n: number): string => JSON.stringify(`${chars.slice(0, n).join("")}${n < chars.length ? "…" : ""}`);
  let n = chars.length;
  while (n > 0 && [...quoted(n)].reduce((sum, c) => sum + columns(c), 0) > most) n--;
  return `Agent says ${quoted(n)} ${age}`;
}

/**
 * The words column. What keeps a session from going on comes first where the person has to act on
 * it; then the agent's line, else the coarse activity.
 */
export function wordsText(s: Shown, now: number, room?: number): string {
  const why = whyText(s);
  const said = saidText(s, now, room);
  if ((s.state === "needs_you" || s.state === "stopped" || s.why === "session") && why !== "") return why;
  if (said !== "") return said;
  if (why !== "") return why;
  return (s.state === "working" || s.state === "no_news") && s.doing !== undefined ? DOES[s.doing] : "";
}

const ORDER: readonly Shown["state"][] = ["working", "waiting", "idle", "standby", "unknown", "offline"];

/** Rows in the order every view lists them: those that need the person, longest first, then by state and address. */
export function byNeed<T extends { address: string; work: Shown }>(rows: readonly T[]): T[] {
  const rank = (r: T): number => (r.work.needs_person ? -1 : ORDER.indexOf(r.work.state === "stopped" ? "idle" : r.work.state));
  return [...rows].sort((a, b) => rank(a) - rank(b) || (a.work.needs_person ? a.work.since! - b.work.since! : 0) || (a.address < b.address ? -1 : 1));
}
