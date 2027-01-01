// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// The Board group of the Mesh view: what each agent session does, those that need the person first.
// The words are the client's own (packages/client/src/work.ts); test/board.test.ts holds the two equal.

import { deviceOf, oneLine, stamp } from "./display.ts";
import type { BoardState, SessionRow, Work } from "./protocol.ts";

/** An offline session of this computer is listed this long, as in `wim board` (OFFLINE_SHOWN_MS in packages/client/src/board.ts; a test holds the two equal). */
export const OFFLINE_SHOWN_MS = 24 * 3_600_000;
/** And one of another device that says nothing about itself (STALE_PEER_MS in packages/client/src/render.ts). */
const STALE_MS = 3_600_000;

export type BoardSession = SessionRow & { work: Work };

/** The name of each state and its icon. The words say it; the icon and its color only repeat it. */
export const STATE: Readonly<Record<BoardState, { label: string; icon: string; color?: string }>> = {
  working: { label: "Working", icon: "sync", color: "charts.yellow" },
  needs_you: { label: "Waiting for you", icon: "bell-dot", color: "list.warningForeground" },
  waiting: { label: "Waiting", icon: "watch" },
  idle: { label: "Idle", icon: "pass", color: "testing.iconPassed" },
  stopped: { label: "Stopped", icon: "error", color: "list.errorForeground" },
  no_news: { label: "No news", icon: "warning", color: "list.warningForeground" },
  offline: { label: "Offline", icon: "circle-outline", color: "disabledForeground" },
  standby: { label: "Standby", icon: "circle-filled", color: "charts.blue" },
  unknown: { label: "Unknown", icon: "question" },
};

const ASKS: Readonly<Record<string, string>> = {
  command: "asks to run a command",
  edit: "asks to edit files",
  read: "asks to read files",
  web: "asks to use the web",
  agents: "asks to start a helper agent",
  tool: "asks to use a tool",
};

const DOES: Readonly<Record<string, string>> = {
  command: "running a command",
  edit: "editing files",
  read: "reading files",
  web: "using the web",
  agents: "running helper agents",
  tool: "using a tool",
  think: "thinking",
};

const WHY: Readonly<Record<string, (w: Work) => string>> = {
  permission: (w) => pick(ASKS, w.doing) ?? "asks for permission",
  question: () => "asks you a question",
  plan: () => "asks you to approve a plan",
  job: () => "for a background job",
  wake: () => "for a scheduled wake",
  session: (w) => `for ${oneLine(w.waits_for ?? "another session", 250)}`,
  error: () => "ended in an error",
  limit: () => "usage limit reached",
  refused: () => "the model refused",
  interrupted: () => "interrupted",
  turn_ended: () => "its last turn ended; this agent does not report when one starts",
  not_shared: () => "not shared",
  silent: () => "a turn started; this agent gives no sign of life during one",
};

/** `table`'s own entry for a word the client sent, if it has one. */
function pick<T>(table: Readonly<Record<string, T>>, word: string | undefined): T | undefined {
  return word !== undefined && Object.hasOwn(table, word) ? table[word] : undefined;
}

export const whyText = (w: Work): string => pick(WHY, w.why)?.(w) ?? "";

/** A span of time as the client's board says it. */
export function span(ms: number): string {
  const min = Math.max(0, Math.floor(ms / 60_000));
  if (min < 1) return "under 1 min";
  if (min < 60) return `${min} min`;
  return min < 48 * 60 ? `${Math.floor(min / 60)} h` : `${Math.floor(min / 1440)} days`;
}

export function stateText(w: Work, now: number): string {
  const { label } = STATE[w.state];
  if (w.state === "working" || w.state === "unknown" || w.since === undefined) return label;
  return w.state === "no_news" ? `${label} for ${span(now - w.since)}` : `${label}, ${span(now - w.since)}`;
}

/** The agent's line, quoted and named as the agent's, with its age. */
export function saidText(w: Work, now: number): string {
  return w.said === undefined ? "" : `Agent says ${JSON.stringify(oneLine(w.said.text, 250))} (${w.said.earlier === true ? "earlier, " : ""}${span(now - w.said.at)} ago)`;
}

export function wordsText(w: Work, now: number): string {
  const why = whyText(w);
  const said = saidText(w, now);
  if ((w.state === "needs_you" || w.state === "stopped" || w.why === "session") && why !== "") return why;
  if (said !== "") return said;
  if (why !== "") return why;
  return w.state === "working" || w.state === "no_news" ? (pick(DOES, w.doing) ?? "") : "";
}

const ORDER: readonly BoardState[] = ["working", "waiting", "idle", "standby", "unknown", "offline"];

/** How many sessions need the person. None of them is offline, so none is one that `boardRows` leaves out. */
export const needing = (sessions: Iterable<SessionRow>): number => [...sessions].filter((s) => s.work?.needs_person === true).length;

/** Whether `wim board` lists the session no more. One of another device keeps its last words for as long as the relay lists it. */
function isOver(s: BoardSession, now: number): boolean {
  const gone = now - (s.work.since ?? now);
  return s.work.state === "offline" && (s.local ? gone > OFFLINE_SHOWN_MS : s.card === undefined && gone > STALE_MS);
}

/** The rows that have a `work`, but for those long offline (isOver), in the client's order: what needs the person first, longest first. */
export function boardRows(sessions: Iterable<SessionRow>, now: number): BoardSession[] {
  const rows = [...sessions].filter((s): s is BoardSession => s.work !== undefined).filter((s) => !isOver(s, now));
  const rank = (r: BoardSession): number => (r.work.needs_person ? -1 : ORDER.indexOf(r.work.state === "stopped" ? "idle" : r.work.state));
  return rows.sort((a, b) => rank(a) - rank(b) || (a.work.needs_person ? (a.work.since ?? 0) - (b.work.since ?? 0) : 0) || (a.address < b.address ? -1 : 1));
}

/** The devices on the board, `here` first, each with how many of its sessions are busy, of its slots or of those that run. */
export function boardDevices(rows: readonly BoardSession[], here: string | undefined, slots: Readonly<Record<string, number>>): { device: string; busy: number; of: number }[] {
  const names = [...new Set(rows.map((r) => deviceOf(r.address)))].sort((a, b) => Number(b === here) - Number(a === here) || (a < b ? -1 : 1));
  return names.map((device) => {
    const own = rows.filter((r) => deviceOf(r.address) === device);
    const busy = own.filter((r) => r.work.state === "working" || r.work.state === "no_news").length;
    return { device, busy, of: pick(slots, device) ?? own.filter((r) => r.work.state !== "offline").length };
  });
}

export const busyText = (d: { busy: number; of: number }): string => (d.of === 0 ? "" : `${d.busy} of ${d.of} busy`);

export function needText(n: number): string {
  return n === 0 ? "" : `${n} ${n === 1 ? "needs" : "need"} you`;
}

/** The hover of a row: what fits no line. */
export function boardDetails(s: BoardSession, now: number): (string | undefined)[] {
  const w = s.work;
  const said = saidText(w, now);
  return [
    oneLine(s.address, 250),
    [stateText(w, now), whyText(w)].filter((x) => x !== "").join(", "),
    said === "" ? undefined : said,
    s.card?.cwd === undefined ? undefined : `Folder: ${oneLine(s.card.cwd, 600)}`,
    s.card?.branch === undefined ? undefined : `Branch: ${oneLine(s.card.branch, 300)}`,
    w.since === undefined ? undefined : `Since: ${stamp(w.since)}`,
    w.seen === undefined ? undefined : `Last sign of life: ${stamp(w.seen)}`,
  ];
}
