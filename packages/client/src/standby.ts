// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// Standby (SPEC section 17): a session that connects for a moment at a regular interval (`wim codex
// panel-wake`) says so in its card's `poll`, and each viewer works out, by its own clock, whether
// it is still checking in. The relay knows nothing of it: such a session is `offline` to it between
// checks. The interval is a peer's claim, so it is clamped, and a session that stops reads offline
// within INTERVALS of it, whatever ended it.

import type { Peer, Poll } from "@worldinmotion/protocol";
import { lockHeldBy, readJson, withLock, writeJson, type FsEnv } from "./fsx.ts";
import type { SessionFiles } from "./session.ts";

/** How many intervals after its last connection a session still counts as checking in. */
export const INTERVALS = 3;
/** The bounds a claimed interval is held to: no session looks reachable for over 3 minutes after it went. */
export const EVERY_MIN_MS = 5_000;
export const EVERY_MAX_MS = 60_000;

/**
 * What a viewer makes of a session that checks in: `standby` between checks, `busy` while it says
 * an agent turn runs in it. `every` is the clamped interval, `last` its last connection by this
 * device's clock.
 */
export type CheckIn = { state: "standby" | "busy"; every: number; last: number };

const clampEvery = (every: number): number => Math.min(EVERY_MAX_MS, Math.max(EVERY_MIN_MS, every));

/**
 * The check-in state of a session whose card says `poll`, or undefined when its relay status says it
 * all: it is connected, it never said it checks in, or it has been gone for over INTERVALS. `last`
 * is when its row last changed, by this device's clock; one from the future counts as unknown.
 * `said` is the status it had when it last left, for a viewer that saw it: it beats the card, which
 * the relay takes only once a minute, so a card can say `busy` after the turn, or not yet.
 */
export function checkIn(status: Peer["status"], poll: Poll | undefined, last: number, now: number, said?: Peer["status"]): CheckIn | undefined {
  if (poll === undefined || status === "busy") return undefined;
  const busy = said === undefined ? poll.busy === true : said === "busy";
  if (status === "idle" && !busy) return undefined;
  const every = clampEvery(poll.every);
  if (now - last > INTERVALS * every || last - now > every) return undefined;
  return { state: busy ? "busy" : "standby", every, last };
}

/** What a session's row shows: its check-in state, else the relay's status. */
export const presenceOf = (p: { status: Peer["status"]; checkIn?: CheckIn }): Peer["status"] | "standby" => p.checkIn?.state ?? p.status;

/** An interval as a person reads it. */
export const everyText = (every: number): string => `about every ${Math.round(every / 1000)} s`;

/** The note on a `queued` send to a session that checks in. */
export const standbyNote = (to: string, every: number): string => `${to} is not connected now but checks in ${everyText(every)}: it takes the message at its next check.`;

/**
 * What the check-in file holds: the card's `poll`, when it was written, and the process that checks
 * in; `ended`, when a turn was first seen to be over, until the relay heard so.
 */
export type PollFile = { v: 1; every: number; busy?: true; ended?: number; at: number; pid: number };

/**
 * Records that this process checks in for the session: every command that opens the session
 * meanwhile (a `wim inbox` a turn runs) sends the same `poll` in its card, which replaces
 * the last one at the relay.
 */
export async function writePoll(files: SessionFiles, poll: Poll, now: number, env: FsEnv, ended?: number): Promise<void> {
  await writeJson(files.pollPath, { v: 1, ...poll, ...(ended === undefined ? {} : { ended }), at: now, pid: env.pid } satisfies PollFile, env);
}

/** The check-in file is read and written back by the waker and by a command that holds the session. */
const locked = <T>(files: SessionFiles, env: FsEnv, fn: () => Promise<T>): Promise<T> => withLock(`${files.pollPath}.lock`, fn, env);

/**
 * writePoll at each check, whether it opens the session or another command holds it. When no
 * turn runs and the relay has not heard that one ended (the last check saw it, also under an
 * earlier waker, or `ended` says one came and went since), gives when that was first seen. A
 * session opened by no check writes nothing.
 */
export async function openPoll(files: SessionFiles, poll: Poll | undefined, now: number, env: FsEnv, ended = false): Promise<number | undefined> {
  if (poll === undefined) return undefined;
  return locked(files, env, async () => {
    const last = await pollFile(files);
    const over = poll.busy === true ? undefined : ended || last?.busy === true ? now : last?.ended;
    await writePoll(files, poll, now, env, over);
    return over;
  });
}

/** The relay heard of the turn's end first seen at `ended`: no check says it again. A later end stays. The file is no newer for it. */
export function endHeard(files: SessionFiles, ended: number, env: FsEnv): Promise<void> {
  return locked(files, env, async () => {
    const f = await pollFile(files);
    if (f?.ended === ended) await writeJson(files.pollPath, { ...f, ended: undefined }, env);
  });
}

/** The check-in file, or undefined when there is none or it is damaged. */
export async function pollFile(files: SessionFiles): Promise<PollFile | undefined> {
  const f = (await readJson(files.pollPath).catch(() => undefined)) as Partial<PollFile> | null | undefined;
  return f?.v === 1 && Number.isSafeInteger(f.every) && f.every! > 0 && Number.isSafeInteger(f.at) && Number.isSafeInteger(f.pid) && (f.ended === undefined || Number.isSafeInteger(f.ended)) ? (f as PollFile) : undefined;
}

/** The `poll` for the session's card, or undefined once nothing has checked in for INTERVALS. */
export function pollNow(f: PollFile | undefined, now: number): Poll | undefined {
  if (f === undefined || Math.abs(now - f.at) > INTERVALS * clampEvery(f.every)) return undefined;
  return { every: f.every, ...(f.busy === true ? { busy: true } : {}) };
}

/** Whether the live process that holds the session is the one that checks in: it lets go within a moment. */
export async function checkingIn(files: SessionFiles, env: FsEnv): Promise<boolean> {
  const f = await pollFile(files);
  return f !== undefined && (await lockHeldBy(files.liveLock, f.pid, env));
}
