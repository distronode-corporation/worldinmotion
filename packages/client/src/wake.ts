// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// The wake predicate (docs/peers.md, waking at turn end): what in a session's spool may give an
// agent another turn, the fixed line it is given, the record of what was announced, and the turn
// mark a turn end writes. Shared by `wim hook` and `wim run` (hosted sessions), so both wake for
// exactly the same items. Nothing a peer or the relay wrote or chose (text, names, addresses, file
// names) ever reaches the line (SECURITY-MODEL section 7.1).

import { b64u, sha256, ulid, utf8 } from "@worldinmotion/protocol";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { fsOps, overwrite, readJson, readText, withLock, writeAtomic, writeId, writeJson, type FsEnv } from "./fsx.ts";
import type { MeshConfig, MeshFiles } from "./mesh.ts";
import { readPauses } from "./pauses.ts";
import { isTrusted } from "./render.ts";
import { IDLE_MARK, type SessionFiles } from "./session.ts";
import { Spool, type SpoolItem } from "./spool.ts";

/** The file only a wake writes, in the session directory: the newest item announced, per agent session. */
export const ANNOUNCED_FILE = "hook-announced.json";
/** How long an announced entry is kept without use, and how many are kept at most. */
export const ANNOUNCED_TTL_MS = 7 * 24 * 3600 * 1000;
const ANNOUNCED_MAX = 64;
/** The largest turn mark the client reads (`IDLE_MARK`: at most 15 digits). */
const MARK_MAX = 999_999_999_999_999;

/** What one unread item counts as for a wake: a message, a notice this session asked for, or nothing. */
export type WakeKind = "message" | "notice" | undefined;

/**
 * What counts: an unread message, task, result or file from a device the person trusts now, sent
 * by that peer itself, whose device the loop breaker does not hold; and an idle notice this
 * session armed (`watched` set) about a device the person still trusts and the
 * breaker does not hold; and a night watch item. Other notices (held counts, CI notices, pauses,
 * lapses), relayed items notices for the person and quiet items never count.
 */
export function wakeKind(i: SpoolItem, config: MeshConfig, paused: ReadonlySet<string>): WakeKind {
  // A quiet item never starts a turn, whatever its kind: a held item the person released while its
  // device was not trusted stays quiet after that device is trusted (mayStartTurn, spool.ts).
  if (!Number.isSafeInteger(i.cursor) || i.relayed === true || i.forPerson === true || i.quiet === true) return undefined;
  // A night watch item comes from no device: this session's client verified it against the grant the person made.
  if (i.kind === "watch") return "message";
  const device = i.kind === "notice" ? i.watched : ["msg", "task", "result", "file"].includes(i.kind) ? i.device : undefined;
  if (typeof device !== "string" || device === "" || !isTrusted(config, device) || paused.has(device)) return undefined;
  return i.kind === "notice" ? "notice" : "message";
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** The counts, as the sentence every wake line opens with. */
export function waitingLine(messages: number, notices = 0): string {
  const m = plural(messages, "message from another AI session", "messages from other AI sessions");
  const n = plural(notices, "notice this session asked for", "notices this session asked for");
  const what = notices === 0 ? m : messages === 0 ? n : `${m} and ${n}`;
  return `${what} ${messages + notices === 1 ? "is" : "are"} waiting in worldinmotion.`;
}

/** The line the agent is given: the counts and the instruction, nothing else. */
export function wakeText(messages: number, notices = 0): string {
  return `${waitingLine(messages, notices)} Call the worldinmotion inbox tool to read ${messages + notices === 1 ? "it" : "them"}.`;
}

/** What waits in a session that may wake: how many messages and notices, and the newest item's number. */
export type Waiting = { messages: number; notices: number; newest: number };

/** The unread items in `files`' spool that may wake (wakeKind). With `all`, one that is busy now is an error, not the end of the list. */
export async function waitingItems(mesh: MeshFiles, files: SessionFiles, env: FsEnv, now: number, all = false): Promise<SpoolItem[]> {
  const config = await mesh.loadConfig();
  const paused = new Set((await readPauses(files.breakerPath, now)).map((p) => p.peer));
  const { items, whole } = await new Spool(files.spoolDir, env, 0).unreadNow();
  if (all && !whole) throw new Error("an unread message cannot be read just now");
  return items.filter((i) => wakeKind(i, config, paused) !== undefined);
}

/** Those items, counted; undefined when there are none. */
export async function waitingIn(mesh: MeshFiles, files: SessionFiles, env: FsEnv, now: number): Promise<Waiting | undefined> {
  const items = await waitingItems(mesh, files, env, now);
  if (items.length === 0) return undefined;
  const notices = items.filter((i) => i.kind === "notice").length;
  return { messages: items.length - notices, notices, newest: Math.max(...items.map((i) => i.cursor)) };
}

type Announced = Record<string, { cursor: number; at: number }>;

/** Why `announce` did not record a wake when every item it would count was announced already. */
export const NOTHING_NEW = "nothing new since the last announcement";

/** The key one agent session's entry has in the announce record. */
const entryId = (sessionKey: string): string => b64u.encode(sha256(utf8(sessionKey))).slice(0, 22);

/** The announce record's entries as the file holds them, or undefined when it holds none wim can read. */
async function announcedEntries(path: string): Promise<Record<string, unknown> | undefined> {
  const raw = (await readJson(path).catch(() => undefined)) as { v?: number; sessions?: unknown } | undefined;
  return raw?.v === 1 && typeof raw.sessions === "object" && raw.sessions !== null ? (raw.sessions as Record<string, unknown>) : undefined;
}

/**
 * Records `newest` as announced for one agent session (`sessionKey`), under a lock, written
 * atomically, and undefined then: a wake may go ahead. An announced item the agent did not read is
 * not announced again. Before the record, the session's presence is written `busy-mesh`
 * (SECURITY-MODEL section 7.1): the turn the wake asks for is a mesh turn, so what the agent sends
 * in it is derived. When that write fails, nothing is recorded and the reason comes back: no wake.
 * When the record cannot be written, the session is marked idle again and the reason comes back: with
 * a new turn mark at a turn end (`turnEnded`), else with the presence it had. `keepMark` leaves it
 * marked instead: an earlier mesh turn may still run. Success returns the mark, for a caller whose
 * turn may not start (`releaseMark`).
 */
export async function announce(files: SessionFiles, sessionKey: string, newest: number, now: number, env: FsEnv, turnEnded: boolean, keepMark = false): Promise<string | MeshMark> {
  const path = join(files.dir, ANNOUNCED_FILE);
  const id = entryId(sessionKey);
  return withLock(`${path}.lock`, async () => {
    const kept: Announced = {};
    const rows = Object.entries((await announcedEntries(path)) ?? {}) as [string, Partial<{ cursor: number; at: number }>][];
    for (const [k, e] of rows) if (Number.isSafeInteger(e?.cursor) && Number.isSafeInteger(e?.at) && now - e.at! < ANNOUNCED_TTL_MS) kept[k] = { cursor: e.cursor!, at: e.at! };
    if (newest <= (kept[id]?.cursor ?? 0)) return NOTHING_NEW;
    const mark = await markMeshTurn(files, env).catch((error: unknown) => `cannot mark the turn a mesh turn: ${(error as Error).message}`);
    if (typeof mark === "string") return mark;
    kept[id] = { cursor: newest, at: now };
    const newestFirst = Object.entries(kept).sort((a, b) => b[1].at - a[1].at).slice(0, ANNOUNCED_MAX);
    // With no record there is no wake, so the mesh turn marked above never starts: the mark ends it.
    return writeJson(path, { v: 1, sessions: Object.fromEntries(newestFirst) }, env).then(
      () => mark,
      async (error: unknown) => {
        if (!keepMark) await (turnEnded ? markIdle(files, now, env) : releaseMark(files, mark, now, env));
        return `cannot record the wake: ${(error as Error).message}`;
      },
    );
  }, env, 2000);
}

/** What the announce record holds for one agent session (`sessionKey`), or undefined: what `withdraw` puts back. */
export async function announced(files: SessionFiles, sessionKey: string): Promise<{ cursor: number; at: number } | undefined> {
  const e = (await announcedEntries(join(files.dir, ANNOUNCED_FILE)))?.[entryId(sessionKey)] as Partial<{ cursor: number; at: number }> | undefined;
  return Number.isSafeInteger(e?.cursor) && Number.isSafeInteger(e?.at) ? { cursor: e!.cursor!, at: e!.at! } : undefined;
}

/**
 * Takes back the announcement of `newest` for a wake that never started, under announce's lock:
 * the session's entry becomes `before` again (none when undefined), so the same items may wake
 * once more. An entry that no longer records `newest` (a later announcement) is left as it is.
 * Rejects when the record cannot be written.
 */
export async function withdraw(files: SessionFiles, sessionKey: string, newest: number, before: { cursor: number; at: number } | undefined, env: FsEnv): Promise<void> {
  const path = join(files.dir, ANNOUNCED_FILE);
  const id = entryId(sessionKey);
  await withLock(`${path}.lock`, async () => {
    const sessions = await announcedEntries(path);
    if ((sessions?.[id] as { cursor?: unknown } | undefined)?.cursor !== newest) return;
    const { [id]: _taken, ...rest } = sessions!;
    await writeJson(path, { v: 1, sessions: before === undefined ? rest : { ...rest, [id]: before } }, env);
  }, env, 2000);
}

/**
 * A turn end that lets the agent stop: the session's presence reads a new turn mark, `idle <n>`,
 * which ends a mesh turn, and which the client reports as idle even when the session was idle
 * already. `n` is the time, or one above the mark it replaces when the clock has not passed it,
 * and never longer than the client reads. Rejects when the mark cannot be written.
 */
export async function markIdle(files: SessionFiles, now: number, env: FsEnv): Promise<void> {
  const before = IDLE_MARK.exec((await readText(files.presencePath).catch(() => undefined))?.trim() ?? "");
  const prev = before === null ? -1 : Number(before[1]);
  const mark = prev >= now && prev < MARK_MAX ? prev + 1 : now;
  await writeAtomic(files.presencePath, `idle ${mark}`, env);
}

/** A mesh-turn mark: which write it was (writeId), and the idle presence it replaced; none over a busy one. */
export type MeshMark = { id: string; before: string | undefined };

/**
 * Marks a session's next turn a mesh turn, and returns that mark, for `releaseMark`. The file's
 * content is what every client since 1.0 reads; the write's identity is only this caller's. A
 * session with no presence yet, or one no client reads, was idle.
 */
export async function markMeshTurn(files: SessionFiles, env: FsEnv): Promise<MeshMark> {
  const mark: MeshMark = { id: "", before: "idle" };
  await writeAtomic(files.presencePath, "busy-mesh", env, 0o600, async (tmp) => {
    mark.id = (await writeId(tmp))!;
    // Read last, right before the rename, so a turn end written just before is what a release gives
    // back. One written between the two is lost to the rename, as to any other.
    const now = (await readText(files.presencePath).catch(() => undefined))?.trim() ?? "";
    if (IDLE_MARK.test(now)) mark.before = now;
    else if (now.startsWith("busy")) mark.before = undefined;
  });
  return mark;
}

/**
 * Makes the mesh-turn mark that stands a running turn's own, so no `releaseMark` takes it back. One
 * that cannot be written again (a full disk) is stamped instead, and stands either way.
 */
export async function keepMeshTurn(files: SessionFiles, env: FsEnv): Promise<void> {
  await markMeshTurn(files, env)
    .catch(() => fsOps.utimes(files.presencePath, new Date()))
    .catch(() => undefined);
}

/**
 * Takes back a mark of `markMeshTurn` whose turn never started: the session reads idle as it did before.
 * The same turn mark, not a new one, since no turn ended: a client that did not look in between
 * reports nothing. (One that did has told the relay `busy`, so it reports idle again, and the relay
 * takes any idle for a turn end: a notice armed on the session fires.) Over a busy presence it is
 * a new turn mark: that turn may be long over, so it is never given back. Only that very write: a turn
 * that started since, or any other writer's mark, whatever its client's version, is left, and reads
 * the same throughout (#391). Whether the mark was still there.
 */
export async function releaseMark(files: SessionFiles, mark: MeshMark, now: number, env: FsEnv): Promise<boolean> {
  // Padded to cover `busy-mesh`: readers trim it.
  return overwrite(files.presencePath, mark.id, (mark.before ?? `idle ${now}`).padEnd("busy-mesh".length), env);
}
