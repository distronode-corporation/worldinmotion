// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// Standby (SPEC section 17): a session that connects for a moment at a regular interval (`wim codex
// panel-wake`) says so in its card's `poll`, and each viewer works out, by its own clock, whether
// it is still checking in. The relay knows nothing of it: such a session is `offline` to it between
// checks. The interval is a peer's claim, so it is clamped, and a session that stops reads offline
// within INTERVALS of it, whatever ended it.

import type { Peer, Poll } from "@worldinmotion/protocol";
import { lockHeldBy, readJson, writeJson, type FsEnv } from "./fsx.ts";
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
 */
export function checkIn(status: Peer["status"], poll: Poll | undefined, last: number, now: number): CheckIn | undefined {
  if (poll === undefined || status === "busy" || (status === "idle" && poll.busy !== true)) return undefined;
  const every = clampEvery(poll.every);
  if (now - last > INTERVALS * every || last - now > every) return undefined;
  return { state: poll.busy === true ? "busy" : "standby", every, last };
}

/** What a session's row shows: its check-in state, else the relay's status. */
export const presenceOf = (p: { status: Peer["status"]; checkIn?: CheckIn }): Peer["status"] | "standby" => p.checkIn?.state ?? p.status;

/** An interval as a person reads it. */
export const everyText = (every: number): string => `about every ${Math.round(every / 1000)} s`;

/** The note on a `queued` send to a session that checks in. */
export const standbyNote = (to: string, every: number): string => `${to} is not connected now but checks in ${everyText(every)}: it takes the message at its next check.`;

/** What the check-in file holds: the card's `poll`, when it was written, and the process that checks in. */
export type PollFile = { v: 1; every: number; busy?: true; at: number; pid: number };

/**
 * Records that this process checks in for the session: every command that opens the session
 * meanwhile (a `wim inbox` the woken turn runs) sends the same `poll` in its card, which replaces
 * the last one at the relay.
 */
export async function writePoll(files: SessionFiles, poll: Poll, now: number, env: FsEnv): Promise<void> {
  await writeJson(files.pollPath, { v: 1, ...poll, at: now, pid: env.pid } satisfies PollFile, env);
}

/** The check-in file, or undefined when there is none or it is damaged. */
export async function pollFile(files: SessionFiles): Promise<PollFile | undefined> {
  const f = (await readJson(files.pollPath).catch(() => undefined)) as Partial<PollFile> | null | undefined;
  return f?.v === 1 && Number.isSafeInteger(f.every) && f.every! > 0 && Number.isSafeInteger(f.at) && Number.isSafeInteger(f.pid) ? (f as PollFile) : undefined;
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
