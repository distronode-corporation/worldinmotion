// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// `wim board` (docs/board.md): what the agent sessions on this computer do, read from their files
// alone, what those on the person's other devices share in their cards, and the person's settings.

import { sanitizeForDisplay } from "@worldinmotion/protocol";
import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { cardFor } from "./cards.ts";
import { SetupError } from "./errors.ts";
import type { PeerRow } from "./client.ts";
import { ForgottenList, isForgotten, type Forgotten } from "./forgotten.ts";
import { readJson, withLock, writeJson, type FsEnv } from "./fsx.ts";
import type { MeshFiles } from "./mesh.ts";
import { isStalePeer, policyLevel } from "./render.ts";
import { listSessions, SessionFiles } from "./session.ts";
import { byNeed, pendingTask, readSaid, readWork, shown, stateText, unsaid, wordsText, type Shown } from "./work.ts";

export const BOARD_USAGE = "wim board [--watch] [--json] | wim board on [--language <language>] | wim board off | wim board share on|off | wim board slots <device> <n>";

/** The person's settings, in the state directory. */
export const BOARD_FILE = "board.json";
/** Whether this device's sessions of one mesh share what they do, in that mesh's directory: who is told depends on the mesh. */
export const SHARE_FILE = "board-share.json";
/** An offline session is listed this long, as long as a relay keeps its queue by default. */
export const OFFLINE_SHOWN_MS = 24 * 3_600_000;
/** How often `--watch` looks again. */
export const WATCH_MS = 2000;
/** How often `--watch` reads the mesh's devices again, and tries again to reach the relay when it could not. */
export const RELAY_AGAIN_MS = 60_000;

/**
 * `lines`: agents are asked for a line; `language`: the one to write it in, the session's own without it.
 * `slots`: how many sessions the person means a device to run, by device id: it changes a heading here,
 * and nothing else.
 */
export type BoardSettings = { lines: boolean; language?: string; slots: Record<string, number> };

/** The most slots a device can be said to have. */
export const SLOTS_MAX = 99;

/** A language's name goes into the tool's description, which an agent reads: letters, spaces, brackets and hyphens. */
export function isLanguage(x: unknown): x is string {
  return typeof x === "string" && /^\p{L}[\p{L}\p{M} ()-]{0,39}$/u.test(x);
}

const isSlots = (n: unknown): boolean => Number.isInteger(n) && (n as number) >= 1 && (n as number) <= SLOTS_MAX;

/**
 * The settings as saved; one that is missing or cannot be read is off. For a change (`changing`) a
 * file that is there and cannot be read is an error: written over, its settings would be gone.
 */
export async function readBoardSettings(root: string, changing = false): Promise<BoardSettings> {
  const path = join(root, BOARD_FILE);
  const raw = (await readJson(path).catch((error: unknown) => {
    if (changing) throw new SetupError(`the board's settings cannot be read, so nothing was changed: ${(error as Error).message} (${path})`);
  })) as { v?: unknown; lines?: unknown; language?: unknown; slots?: unknown } | null | undefined;
  if (changing && raw !== undefined && raw?.v !== 1) throw new SetupError(`the board's settings are not in a form this version knows, so nothing was changed: ${path}. Delete the file to start over.`);
  if (raw?.v !== 1) return { lines: false, slots: {} };
  const slots = Object.fromEntries(Object.entries(raw.slots ?? {}).filter(([, n]) => isSlots(n))) as Record<string, number>;
  return { lines: raw.lines === true, ...(raw.lines === true && isLanguage(raw.language) ? { language: raw.language } : {}), slots };
}

/**
 * Whether this device's sessions of this mesh put what they do in their cards, for trusted devices. A
 * missing file is off. One that cannot be read is off for a view; for a session about to publish it is an
 * error, since the card without sharing goes to every device, with the folder and branch.
 */
export async function sharesWork(mesh: MeshFiles, publishing = false): Promise<boolean> {
  const path = join(mesh.dir, SHARE_FILE);
  try {
    const raw = (await readJson(path)) as { v?: unknown; share?: unknown } | null | undefined;
    if (raw === undefined) return false;
    if (raw?.v !== 1 || typeof raw.share !== "boolean") throw new Error("not a sharing setting");
    return raw.share;
  } catch (error) {
    if (publishing) throw new SetupError(`the file that says whether this session shares what it does cannot be read: ${path}. Until it can, other devices get no news of this session's work. To write it again, run wim board share on or wim board share off in your own terminal.`, { cause: error });
    return false;
  }
}

/** One session of this computer on the board. */
export type BoardRow = { address: string; sid: string; kind: string; folder?: string; branch?: string; work: Shown };

/** What the board shows of the session `sid`, or undefined when no agent runs or ran in it, or it ended for good. */
async function localRow(mesh: MeshFiles, sid: string, device: string, env: FsEnv, now: number): Promise<(BoardRow & { live: boolean; cwd?: string }) | undefined> {
  const files = new SessionFiles(mesh, sid, env);
  // The state first: most directories are of sessions that ended, and nothing else of those is read.
  const state = await files.load();
  if (state === undefined || state.ended === true) return undefined;
  const [work, said] = await Promise.all([readWork(files), readSaid(files)]);
  if (work === undefined) return undefined;
  // Another process runs it, or this one (`wim mcp`, which the pane asks).
  const live = (await files.isLiveElsewhere()) || (await files.holds());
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

/** One session of another device, from its peer row. Undefined for one no agent runs in. */
function theirRow(p: PeerRow): BoardRow | undefined {
  if (p.work === undefined) return undefined;
  const { cwd, branch } = p.card ?? {};
  return { address: p.address, sid: p.sid!, kind: p.kind, work: p.work, ...(cwd === undefined ? {} : { folder: cwd }), ...(branch === undefined ? {} : { branch }) };
}

/** The rows of the person's other devices: those a peer listing shows by default. */
export function otherRows(peers: readonly PeerRow[], forgotten: readonly Forgotten[], now: number): BoardRow[] {
  return peers.filter((p) => !isStalePeer(p, now) && !isForgotten(p, forgotten)).flatMap((p) => theirRow(p) ?? []);
}

export const deviceOf = (address: string): string => address.slice(address.indexOf("@") + 1);

/** One device's rows, under a heading that says how many are busy, of its slots or its running sessions. */
export type BoardGroup = { device: string; rows: BoardRow[]; busy: number; of: number };

/** The rows by device: this one first, then the others by name. `slots`: by device name. */
export function groups(rows: readonly BoardRow[], here: string, slots: Readonly<Record<string, number>>): BoardGroup[] {
  const names = [...new Set(rows.map((r) => deviceOf(r.address)))].sort((a, b) => Number(b === here) - Number(a === here) || (a < b ? -1 : 1));
  return names.map((device) => {
    const own = byNeed(rows.filter((r) => deviceOf(r.address) === device));
    const busy = own.filter((r) => r.work.state === "working" || r.work.state === "no_news").length;
    return { device, rows: own, busy, of: (Object.hasOwn(slots, device) ? slots[device] : undefined) ?? own.filter((r) => r.work.state !== "offline").length };
  });
}

/** What every view starts from: all rows by device, how many long-offline ones of this computer were left out, and the person's settings. */
export type Board = { all: BoardGroup[]; hidden: number; settings: BoardSettings; slots: Record<string, number> };

/** What the board is read from. `peers`: the other devices' rows; none while nobody can say them. */
export type BoardSource = { root: string; files: MeshFiles; device: string; devices: ReadonlyArray<{ id: string; name: string }>; peers: readonly PeerRow[] | undefined; env: FsEnv; now: number; home?: string };

/** The board now. */
export async function readBoard(o: BoardSource): Promise<Board> {
  const settings = await readBoardSettings(o.root);
  const { rows: own, hidden } = await localBoard(o.files, o.device, o.env, o.now, o.home);
  const forgotten = await new ForgottenList(o.files.forgottenPath, o.env, Date.now).read();
  const slots = Object.fromEntries(o.devices.flatMap((x) => (settings.slots[x.id] === undefined ? [] : [[x.name, settings.slots[x.id]!]])));
  return { all: groups([...own, ...otherRows(o.peers ?? [], forgotten, o.now)], o.device, slots), hidden, settings, slots };
}

/** Said of a board without the other devices' rows while their connection is down. */
export const RELAY_DOWN = "This computer only: the connection to the relay is down. It is tried again.";

/**
 * The board in finished words, for a view that only draws it (the plugin's /wim pane). `rows` are in
 * the order of every view; `devices` says under which headings they stand. `room`: how many columns the words get.
 */
export async function boardWords(o: BoardSource, room?: number): Promise<Record<string, unknown>> {
  const { all } = await readBoard(o);
  const rows = byNeed(all.flatMap((g) => g.rows));
  const text = (x: string | undefined): string | undefined => (x === undefined ? undefined : sanitizeForDisplay(x));
  return {
    need: needText(rows.filter((r) => r.work.needs_person).length),
    rows: rows.map((r) => ({ address: sanitizeForDisplay(r.address), device: sanitizeForDisplay(deviceOf(r.address)), kind: sanitizeForDisplay(r.kind), state: r.work.state, says: stateText(r.work, o.now), words: wordsText(r.work, o.now, room), needs_person: r.work.needs_person, folder: text(r.folder), branch: text(r.branch) })),
    devices: all.map((g) => ({ device: sanitizeForDisplay(g.device), busy: busyText(g) })),
    scope: o.devices.length > 1 && o.peers === undefined ? RELAY_DOWN : "",
  };
}

/** `2 of 3 busy`; empty for a device where nothing runs and that has no slots. */
export const busyText = (g: Pick<BoardGroup, "busy" | "of">): string => (g.of === 0 ? "" : `${g.busy} of ${g.of} busy`);

/** The table a person reads. A `!` marks what needs them, beside the words that say so. `columns`: the terminal's width. */
export function boardLines(all: readonly BoardGroup[], hidden: number, now: number, settings: BoardSettings, scope: string, columns = Infinity): string[] {
  const rows = all.flatMap((g) => g.rows);
  const cells = rows.map((r) => ({ mark: r.work.needs_person ? "!" : " ", address: sanitizeForDisplay(r.address), state: stateText(r.work, now), work: r.work }));
  const wide = (key: "address" | "state"): number => Math.max(0, ...cells.map((c) => c[key].length));
  const [a, s] = [wide("address"), wide("state")];
  const need = needText(rows.filter((r) => r.work.needs_person).length);
  return [
    `SESSIONS${need === "" ? "" : `  ${need}`}`,
    ...(rows.length === 0 ? ["  No agent session."] : []),
    ...all.flatMap((g) => {
      const lines = cells.splice(0, g.rows.length).map((c) => `${c.mark} ${c.address.padEnd(a)}  ${c.state.padEnd(s)}  ${wordsText(c.work, now, columns - a - s - 6)}`.trimEnd());
      return all.length === 1 ? lines : [`${sanitizeForDisplay(g.device)}  ${busyText(g)}`.trimEnd(), ...lines];
    }),
    ...(hidden === 0 ? [] : [`(${hidden} offline for over a day not shown)`]),
    "",
    scope,
    settings.lines ? `Agents are asked to write a line about their work${settings.language === undefined ? "" : `, in ${settings.language}`}: wim board off stops that.` : "Agents are not asked to write a line about their work: wim board on, in your own terminal, turns that on.",
  ];
}

/** What `wim board` needs from the command line's context (cli.ts). */
export type BoardDeps = {
  root: string;
  positional: readonly string[];
  flags: ReadonlyMap<string, string | true>;
  mesh: () => Promise<{ files: MeshFiles; device: string; id: string }>;
  /** The mesh's devices, by id. */
  devices: (files: MeshFiles) => Promise<Array<{ id: string; name: string }>>;
  /** A connection to ask about the mesh's other devices; rejects, with nothing left open, when the relay cannot be reached. */
  others: () => Promise<Others>;
  /** Shows the lines and asks; only a typed yes is one. */
  confirm: (lines: readonly string[], question: string) => Promise<boolean>;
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
  /** An agent runs this: the other agents' lines are left out, as `wim held list` leaves out text. */
  agent: boolean;
  /** Throws unless a person runs this at their own terminal. */
  person: (command: string) => void;
  /** Checks that the state directory may be written. */
  usable: () => Promise<unknown>;
};

/** The other devices' peer rows, now and at each later look, and whether the connection they come by is open. */
export type Others = { rows: () => PeerRow[]; isOpen: () => boolean; stop: () => Promise<void> };

export async function boardCommand(d: BoardDeps): Promise<number> {
  const [action, extra, more] = d.positional;
  const look = d.flags.has("watch") || d.flags.has("json");
  const language = d.flags.get("language");
  if ((action !== undefined && look) || (action !== "on" && language !== undefined)) throw usage();
  if (action === "share" && (extra === "on" || extra === "off") && more === undefined) return setShare(d, extra === "on");
  if (action === "slots" && extra !== undefined && more !== undefined && d.positional.length === 3) return setSlots(d, extra, more);
  if (extra !== undefined) throw usage();
  if (action === "on" || action === "off") return setLines(d, action, language);
  if (action !== undefined) throw usage();
  const { files, device } = await d.mesh();
  return show(d, files, device, await d.devices(files));
}

/** Prints the board once, or with `--watch` whenever it changed until the command is stopped. */
async function show(d: BoardDeps, files: MeshFiles, device: string, devices: ReadonlyArray<{ id: string; name: string }>): Promise<number> {
  // Alone in the mesh, there is no one to ask the relay about.
  let alone = devices.length < 2;
  let rosterAt = d.now();
  let others: Others | undefined;
  let why = alone ? "no other device is in the mesh." : "";
  let asked = -Infinity;
  let last = "";
  try {
    for (;;) {
      if (d.now() - rosterAt >= RELAY_AGAIN_MS) {
        const known = devices;
        // A list that cannot be read now does not end the watch.
        devices = await d.devices(files).catch(() => known);
        rosterAt = d.now();
        alone = devices.length < 2;
        if (alone) {
          await others?.stop();
          others = undefined;
          why = "no other device is in the mesh.";
        }
      }
      if (!alone && others === undefined && d.now() - asked >= RELAY_AGAIN_MS) {
        others = await d.others().catch((error: unknown) => void (why = sanitizeForDisplay((error as Error).message)));
        asked = d.now();
      }
      last = await look(d, files, device, devices, others, why, last);
      if (!d.flags.has("watch")) return 0;
      await d.pause(WATCH_MS);
      if (d.signal.aborted) return 0;
    }
  } finally {
    await others?.stop();
  }
}

/** Prints the board if it is not what was printed last, and answers what it compares with next time. */
async function look(d: BoardDeps, files: MeshFiles, device: string, devices: ReadonlyArray<{ id: string; name: string }>, others: Others | undefined, why: string, last: string): Promise<string> {
  // While the connection is down its rows are of the past: they are left out, as when it never came up. It comes back by itself.
  const peers = others?.isOpen() === true ? others.rows() : undefined;
  const scope = peers !== undefined ? "This computer, and what your other devices share with it." : others === undefined ? `This computer only: ${why}` : RELAY_DOWN;
  const now = d.now();
  const { all: groups, hidden, settings, slots } = await readBoard({ root: d.root, files, device, devices, peers, env: d.fsEnv, now, home: d.homedir });
  const all = d.agent ? groups.map((g) => ({ ...g, rows: g.rows.map((r) => ({ ...r, work: unsaid(r.work) })) })) : groups;
  if (d.flags.has("json")) {
    const sessions = byNeed(all.flatMap((g) => g.rows));
    // The last sign of life moves all the time: with `--watch` it alone is no change to print.
    const from = peers === undefined ? "computer" : "devices";
    const key = JSON.stringify([from, sessions.map((r) => ({ ...r, work: { ...r.work, seen: undefined } })), slots]);
    if (key !== last) d.out(JSON.stringify({ v: 1, at: now, scope: from, devices: all.map(({ device: name, busy, of }) => ({ name, busy, of })), sessions }));
    return key;
  }
  const text = boardLines(all, hidden, now, settings, scope, d.columns()).join("\n");
  if (text !== last) {
    if (d.flags.has("watch")) d.clear?.();
    d.out(text);
  }
  return text;
}

const usage = (): SetupError => new SetupError(`usage: ${BOARD_USAGE}`);

/** Changes the settings under a lock, so that two commands at once lose nothing. */
async function change(d: BoardDeps, to: (s: BoardSettings) => BoardSettings): Promise<void> {
  await d.usable();
  const path = join(d.root, BOARD_FILE);
  await withLock(`${path}.lock`, async () => writeJson(path, { v: 1, ...to(await readBoardSettings(d.root, true)) }, d.fsEnv), d.fsEnv);
}

/** What a person turning sharing on is told before saying yes. */
export function shareTerms(trusted: readonly string[]): string[] {
  return [
    "This is for one mesh. Another mesh this device is in has its own setting.",
    `Your sessions on this device then tell what they do to the devices you trust from here: ${trusted.length === 0 ? "none yet" : trusted.map(sanitizeForDisplay).join(", ")}.`,
    "That is the state, the kind of activity, and the line the agent wrote if you asked for lines (wim board on).",
    "The other devices of the mesh no longer see the folder and branch of these sessions.",
    "It is encrypted for those devices: the relay cannot read it. The relay does see how often it changes, which hints",
    "at when you work, and which devices it is for.",
    "A line that looks like it holds a password or key is not sent. That check cannot recognise every private",
    "detail, for example a customer's name.",
  ];
}

/** `wim board share on` and `off`: whether this device's sessions of the mesh say in their cards what they do. */
async function setShare(d: BoardDeps, on: boolean): Promise<number> {
  d.person(`wim board share ${on ? "on" : "off"}`);
  const { files, id } = await d.mesh();
  if (on) {
    const config = await files.loadConfig();
    if (config.share_cards === false) throw new SetupError(`share_cards is false in ${files.configPath}: this device shares nothing about its sessions, so sharing stays off. Set it to true first if you want this`);
    const trusted = (await d.devices(files)).filter((x) => x.id !== id && policyLevel(config, x.id) === "deliver").map((x) => x.name);
    if (!(await d.confirm(shareTerms(trusted), "Share what your sessions do?"))) return 1;
  }
  await d.usable();
  const path = join(files.dir, SHARE_FILE);
  await withLock(`${path}.lock`, async () => writeJson(path, { v: 1, share: on }, d.fsEnv), d.fsEnv);
  d.out(on ? "Sharing is on. Your other devices see it within about a minute. Do the same on each device whose sessions you want to see." : "Sharing is off. What was shared is replaced within about a minute, for each session that is connected.");
  return 0;
}

/** `wim board slots <device> <n>`: how many sessions the person means a device to run; 0 forgets it. */
async function setSlots(d: BoardDeps, name: string, count: string): Promise<number> {
  d.person(`wim board slots ${name} ${count}`);
  const n = /^\d{1,3}$/.test(count) ? Number(count) : -1;
  if (n < 0 || n > SLOTS_MAX) throw new SetupError(`slots takes a whole number from 0 to ${SLOTS_MAX}`);
  const { files } = await d.mesh();
  const device = (await d.devices(files)).find((x) => x.name === name);
  if (device === undefined) throw new SetupError(`no device named ${name} in this mesh (wim devices list)`);
  await change(d, (s) => {
    const { [device.id]: _was, ...rest } = s.slots;
    return { ...s, slots: n === 0 ? rest : { ...rest, [device.id]: n } };
  });
  d.out(n === 0 ? `The heading of ${name} counts its running sessions again.` : `The heading of ${name} counts of ${n}. It limits nothing, and only this device knows it.`);
  return 0;
}

/** `wim board on` and `off`: whether new sessions offer their agent the `board` tool. */
async function setLines(d: BoardDeps, action: "on" | "off", language: string | true | undefined): Promise<number> {
  d.person(`wim board ${action}`);
  if (language !== undefined && !isLanguage(language)) throw new SetupError("--language takes a language's name, such as German: letters and spaces, at most 40");
  await change(d, ({ language: _language, ...s }) => ({ ...s, lines: action === "on", ...(language === undefined ? {} : { language }) }));
  if (action === "off") {
    d.out("Agents are no longer asked to write a line about their work. Sessions that run now keep the tool until they are started again. The states show either way.");
    return 0;
  }
  d.out(`Agents of new sessions are asked to write one short line about their work${language === undefined ? "" : `, in ${language}`}. Sessions that run now are not: start them again.`);
  d.out("The line stays on this computer unless you share it (wim board share on). One that looks like it holds a password or key is refused, but a filter cannot recognise every private detail, such as a customer's name.");
  return 0;
}
