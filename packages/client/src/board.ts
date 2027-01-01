// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// `wim board` (docs/board.md): what the agent sessions on this computer do, read from their files
// alone, and the person's setting that has agents write a line about it.

import { sanitizeForDisplay } from "@worldinmotion/protocol";
import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { cardFor } from "./cards.ts";
import { SetupError } from "./errors.ts";
import { ForgottenList } from "./forgotten.ts";
import { readJson, writeJson, type FsEnv } from "./fsx.ts";
import type { MeshFiles } from "./mesh.ts";
import { listSessions, SessionFiles } from "./session.ts";
import { byNeed, readSaid, readWork, shown, stateText, TASK_WAIT_MS, wordsText, type Shown } from "./work.ts";

export const BOARD_USAGE = "wim board [--watch] [--json] | wim board on [--language <language>] | wim board off";

/** The person's setting, in the state directory. */
export const BOARD_FILE = "board.json";
/** An offline session is listed this long, as long as a relay keeps its queue by default. */
export const OFFLINE_SHOWN_MS = 24 * 3_600_000;
/** How often `--watch` looks again. */
export const WATCH_MS = 2000;

/** `lines`: agents are asked for a line; `language`: the one to write it in, the session's own without it. */
export type BoardSettings = { lines: boolean; language?: string };

/** A language's name goes into the tool's description, which an agent reads: letters, spaces, brackets and hyphens. */
export function isLanguage(x: unknown): x is string {
  return typeof x === "string" && /^\p{L}[\p{L}\p{M} ()-]{0,39}$/u.test(x);
}

/** The setting as saved; one that is missing or cannot be read is off. */
export async function readBoardSettings(root: string): Promise<BoardSettings> {
  const raw = (await readJson(join(root, BOARD_FILE)).catch(() => undefined)) as { v?: unknown; lines?: unknown; language?: unknown } | null | undefined;
  if (raw?.v !== 1 || raw.lines !== true) return { lines: false };
  return { lines: true, ...(isLanguage(raw.language) ? { language: raw.language } : {}) };
}

/** One session of this computer on the board. */
export type BoardRow = { address: string; sid: string; kind: string; folder?: string; branch?: string; work: Shown };

/** The oldest task the session sent in the last 2 hours that has no result yet (client.ts `recordSentTask`). */
async function pendingTask(files: SessionFiles, now: number): Promise<{ to: string; at: number } | undefined> {
  const raw = (await readJson(files.sentTasksPath).catch(() => undefined)) as Record<string, { at?: unknown; to?: unknown; answered?: unknown } | null> | null | undefined;
  return Object.values(raw ?? {})
    .flatMap((t) => (typeof t?.at === "number" && typeof t.to === "string" && t.answered === undefined && now - t.at <= TASK_WAIT_MS ? [{ to: t.to, at: t.at }] : []))
    .sort((a, b) => a.at - b.at)[0];
}

/** What the board shows of the session `sid`, or undefined when no agent runs or ran in it, or it ended for good. */
async function localRow(mesh: MeshFiles, sid: string, device: string, env: FsEnv, now: number): Promise<(BoardRow & { live: boolean; cwd?: string }) | undefined> {
  const files = new SessionFiles(mesh, sid, env);
  // The state first: most directories are of sessions that ended, and nothing else of those is read.
  const state = await files.load();
  if (state === undefined || state.ended === true) return undefined;
  const [work, said] = await Promise.all([readWork(files), readSaid(files)]);
  if (work === undefined) return undefined;
  const live = await files.isLiveElsewhere();
  // Its files say when it was last there: every item it took and every state it wrote touches one.
  const saved = await fs.stat(files.statePath).then((s) => s.mtimeMs, () => 0);
  const gone = Math.min(now, Math.max(work.seen, said?.at ?? 0, Math.floor(saved)));
  const pending = await pendingTask(files, now);
  return { address: state.address ?? `${state.name}@${device}`, sid, kind: state.kind, live, work: shown({ work, said, live, gone, pending }, now), ...(state.cwd === undefined ? {} : { cwd: state.cwd }) };
}

/** localRow; a session whose files cannot be read has no row, and hides no other. */
const readRow = (...of: Parameters<typeof localRow>): ReturnType<typeof localRow> => localRow(...of).catch(() => undefined);

/** What the sessions `sids` of this computer do, by session id: for the `work` object of `wim events`. */
export async function localWork(mesh: MeshFiles, sids: readonly string[], device: string, env: FsEnv, now: number): Promise<Map<string, Shown>> {
  const out = new Map<string, Shown>();
  for (const sid of sids) {
    const row = await readRow(mesh, sid, device, env, now);
    if (row !== undefined) out.set(sid, row.work);
  }
  return out;
}

/** The board's rows, in the order they are shown, and how many long-offline sessions were left out. */
export async function localBoard(mesh: MeshFiles, device: string, env: FsEnv, now: number, home = homedir()): Promise<{ rows: BoardRow[]; hidden: number }> {
  const forgotten = new Set((await new ForgottenList(mesh.forgottenPath, env, Date.now).read()).map((f) => f.sid));
  const rows: BoardRow[] = [];
  let hidden = 0;
  for (const sid of await listSessions(mesh)) {
    const found = await readRow(mesh, sid, device, env, now);
    if (found === undefined) continue;
    const { live, cwd, ...row } = found;
    if (!live && forgotten.has(sid)) continue;
    if (!live && now - row.work.since! > OFFLINE_SHOWN_MS) {
      hidden++;
      continue;
    }
    // As a peer card says it: the folder's name and the branch, nothing for the home directory.
    const card = cwd === undefined ? {} : await cardFor(cwd, false, home);
    rows.push({ ...row, ...(card.cwd === undefined ? {} : { folder: card.cwd }), ...(card.branch === undefined ? {} : { branch: card.branch }) });
  }
  return { rows: byNeed(rows), hidden };
}

/** How many of the rows need the person, in words; empty for none. */
export function needText(n: number): string {
  return n === 0 ? "" : `${n} ${n === 1 ? "needs" : "need"} you`;
}

/** The table a person reads. A `!` marks what needs them, beside the words that say so. `columns`: the terminal's width. */
export function boardLines(rows: readonly BoardRow[], hidden: number, now: number, settings: BoardSettings, columns = Infinity): string[] {
  const cells = rows.map((r) => ({ mark: r.work.needs_person ? "!" : " ", address: sanitizeForDisplay(r.address), state: stateText(r.work, now), work: r.work }));
  const wide = (key: "address" | "state"): number => Math.max(0, ...cells.map((c) => c[key].length));
  const [a, s] = [wide("address"), wide("state")];
  const need = needText(rows.filter((r) => r.work.needs_person).length);
  return [
    `SESSIONS${need === "" ? "" : `  ${need}`}`,
    ...(rows.length === 0 ? ["  No agent session on this computer."] : cells.map((c) => `${c.mark} ${c.address.padEnd(a)}  ${c.state.padEnd(s)}  ${wordsText(c.work, now, columns - a - s - 6)}`.trimEnd())),
    ...(hidden === 0 ? [] : [`(${hidden} offline for over a day not shown)`]),
    "",
    "This computer only.",
    settings.lines ? `Agents are asked to write a line about their work${settings.language === undefined ? "" : `, in ${settings.language}`}: wim board off stops that.` : "Agents are not asked to write a line about their work: wim board on, in your own terminal, turns that on.",
  ];
}

/** What `wim board` needs from the command line's context (cli.ts). */
export type BoardDeps = {
  root: string;
  positional: readonly string[];
  flags: ReadonlyMap<string, string | true>;
  mesh: () => Promise<{ files: MeshFiles; device: string }>;
  fsEnv: FsEnv;
  homedir: string;
  now: () => number;
  out: (line: string) => void;
  /** How wide the terminal is now; undefined when stdout is none. */
  columns: () => number | undefined;
  /** Clears the screen before a `--watch` table; absent when stdout is no terminal. */
  clear?: () => void;
  signal: AbortSignal;
  /** Resolves after `ms`, or as soon as the command is stopped. */
  pause: (ms: number) => Promise<void>;
  /** Throws unless a person runs this at their own terminal. */
  person: (command: string) => void;
  /** Checks that the state directory may be written. */
  usable: () => Promise<unknown>;
};

export async function boardCommand(d: BoardDeps): Promise<number> {
  const [action, extra] = d.positional;
  const look = d.flags.has("watch") || d.flags.has("json");
  const language = d.flags.get("language");
  if (extra !== undefined || (action !== undefined && look) || (action !== "on" && language !== undefined)) throw usage();
  if (action === "on" || action === "off") return setLines(d, action, language);
  if (action !== undefined) throw usage();
  const { files, device } = await d.mesh();
  let last = "";
  for (;;) {
    const now = d.now();
    const { rows, hidden } = await localBoard(files, device, d.fsEnv, now, d.homedir);
    if (d.flags.has("json")) {
      const sessions = rows.map((r) => ({ ...r }));
      const line = (list: readonly BoardRow[]): string => JSON.stringify({ v: 1, at: now, scope: "computer", sessions: list });
      // The last sign of life moves all the time: with `--watch` it alone is no change to print.
      const key = JSON.stringify(rows.map((r) => ({ ...r, work: { ...r.work, seen: undefined } })));
      if (key !== last) d.out(line(sessions));
      last = key;
    } else {
      const text = boardLines(rows, hidden, now, await readBoardSettings(d.root), d.columns()).join("\n");
      if (text !== last) {
        if (d.flags.has("watch")) d.clear?.();
        d.out(text);
      }
      last = text;
    }
    if (!d.flags.has("watch")) return 0;
    await d.pause(WATCH_MS);
    if (d.signal.aborted) return 0;
  }
}

const usage = (): SetupError => new SetupError(`usage: ${BOARD_USAGE}`);

/** `wim board on` and `off`: whether new sessions offer their agent the `board` tool. */
async function setLines(d: BoardDeps, action: "on" | "off", language: string | true | undefined): Promise<number> {
  d.person(`wim board ${action}`);
  if (language !== undefined && !isLanguage(language)) throw new SetupError("--language takes a language's name, such as German: letters and spaces, at most 40");
  await d.usable();
  await writeJson(join(d.root, BOARD_FILE), { v: 1, lines: action === "on", ...(language === undefined ? {} : { language }) }, d.fsEnv);
  if (action === "off") {
    d.out("Agents are no longer asked to write a line about their work. Sessions that run now keep the tool until they are started again. The states show either way.");
    return 0;
  }
  d.out(`Agents of new sessions are asked to write one short line about their work${language === undefined ? "" : `, in ${language}`}. Sessions that run now are not: start them again.`);
  d.out("The line stays on this computer. One that looks like it holds a password or key is refused, but a filter cannot recognise every private detail, such as a customer's name.");
  return 0;
}
