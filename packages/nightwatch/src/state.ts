// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// The watcher's state directory: state.json (written only by the one `run` holding run.lock),
// decisions/ (escalate, demote and ack requests the CLI leaves for it), all private to this user.

import { randomBytes } from "node:crypto";
import type { Stats } from "node:fs";
import { link, lstat, open, type FileHandle } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { parseJson } from "@worldinmotion/protocol";
import { z } from "zod";
import { names, privateDir, readIfThere, readRegular, remove, safeReadFlags, writeAtomic } from "./files.ts";

/**
 * Says what is wrong with the state directory, if anything, creating it only when nothing is at the
 * path: whoever can write it can leave decisions in it, so it must be a real directory (not a link,
 * and not a file, which is refused rather than failing to be created), owned by this user, with no
 * group or other access. `uid` is undefined where file modes do not govern access (Windows), and
 * only the kind is checked.
 */
export async function stateDirProblem(dir: string, uid: number | undefined, stat: (path: string) => Promise<DirStats> = lstat): Promise<string | undefined> {
  let st: DirStats;
  try {
    st = await stat(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    await privateDir(dir);
    st = await stat(dir);
  }
  return dirProblem(st, uid);
}

/** What `dirProblem` reads of a directory, from lstat (so a link reads as one). */
export type DirStats = Pick<Stats, "isDirectory" | "uid" | "mode">;

/** What is wrong with a directory only this user may write, by its lstat, if anything (see stateDirProblem). */
export function dirProblem(st: DirStats, uid: number | undefined): string | undefined {
  if (!st.isDirectory()) return "it is not a directory (a link is refused too)";
  if (uid === undefined) return undefined;
  if (st.uid !== uid) return `it is owned by uid ${st.uid}, not by you (${uid})`;
  if ((st.mode & 0o077) !== 0) return `its mode is ${(st.mode & 0o777).toString(8)}: run chmod 700 on it`;
  return undefined;
}

/** What reading the config file found: its text, or why it is refused. */
export type ConfigRead = { text: string } | { problem: string };

const LINK = "it is a symbolic link; name the file itself";

/**
 * The config file at `path`, checked on the open file and read from it, so the file checked is the
 * file read: it decides who is phoned and what may start a turn. Refused: a symbolic link (the file
 * it names could change under the watcher), anything but a regular file, and, where file modes
 * are access control, one another user owns or group or others can write. With no uid (Windows)
 * owner and mode are not checked; the rest is. Throws when it cannot be read.
 */
export async function readConfigFile(path: string, uid: number | undefined, openFile: (path: string, flags: number) => Promise<Pick<FileHandle, "stat" | "readFile" | "close">> = open, statLink: (path: string) => Promise<Pick<Stats, "isSymbolicLink">> = lstat): Promise<ConfigRead> {
  // Where opening cannot refuse a link (no O_NOFOLLOW: Windows), the path's own kind is the check.
  if ((await statLink(path)).isSymbolicLink()) return { problem: LINK };
  let handle;
  try {
    handle = await openFile(path, safeReadFlags());
  } catch (error) {
    // ELOOP: the name became a link after the check above.
    if ((error as NodeJS.ErrnoException).code === "ELOOP") return { problem: LINK };
    throw error;
  }
  try {
    const st = await handle.stat();
    if (!st.isFile()) return { problem: "it is not a regular file" };
    if (uid !== undefined) {
      if (st.uid !== uid) return { problem: `it is owned by uid ${st.uid}, not by you (${uid})` };
      if ((st.mode & 0o022) !== 0) return { problem: `group or others can write it (mode ${(st.mode & 0o777).toString(8)}): run chmod go-w on it` };
    }
    return { text: await handle.readFile("utf8") };
  } finally {
    await handle.close();
  }
}

/**
 * This install's salt for secret fingerprints: 32 random bytes in `log-salt` (mode 0600), made
 * once. A salt that does not read as one is replaced.
 */
export async function logSalt(dir: string, random: (n: number) => Buffer = randomBytes): Promise<Buffer> {
  const path = join(dir, "log-salt");
  const read = async (): Promise<Buffer | undefined> => {
    const have = Buffer.from(((await readIfThere(path)) ?? "").trim(), "base64");
    return have.length === 32 ? have : undefined;
  };
  const have = await read();
  if (have !== undefined) return have;
  const salt = random(32);
  const text = `${salt.toString("base64")}\n`;
  // Published exclusively, so two commands that both find none (a run and a test call) end with
  // one salt: the later reads the one that won.
  if (await publish(path, text)) return salt;
  const won = await read();
  if (won !== undefined) return won;
  // What is there is no salt: replaced.
  await writeAtomic(path, text);
  return salt;
}

/** Creates `path` holding `text` only if it does not exist: false when it does (or cannot be made). */
async function publish(path: string, text: string): Promise<boolean> {
  await privateDir(dirname(path));
  const tmp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    const handle = await open(tmp, "wx", 0o600);
    try {
      await handle.writeFile(text);
    } finally {
      await handle.close();
    }
    await link(tmp, path);
    return true;
  } catch {
    return false;
  } finally {
    await remove(tmp);
  }
}

/** The morning list's length; past it the oldest entries go. */
export const MORNING_MAX = 200;
/** Incidents resolved or closed this long ago are forgotten. */
export const FORGET_MS = 7 * 86_400_000;

export const STATUSES = ["open", "confirming", "waiting", "held", "paging", "paged", "acked", "demoted", "listed", "ignored"] as const;
export type Status = (typeof STATUSES)[number];

const Incident = z.strictObject({
  id: z.string(),
  key: z.string(),
  class: z.enum(["wake", "agent-confirm", "morning"]),
  name: z.string(),
  severity: z.string(),
  source: z.string(),
  summary: z.string(),
  labels: z.record(z.string(), z.string()),
  firstSeen: z.number(),
  lastSeen: z.number(),
  firing: z.boolean(),
  status: z.enum(STATUSES),
  /** When it is phoned unless decided first: an agent-confirm incident handed to the session, or one a restart found unfinished. */
  deadline: z.number().optional(),
  /** Held (status `held`) by a pause or a snooze until then: it pages when that ends, if it still fires. */
  heldUntil: z.number().optional(),
  /** Paging, but waiting for the page in progress to end: its own page has not started, so a restart holds it as any other. */
  queued: z.literal(true).optional(),
  /** Successful reads of its source in a row that did not hold it, and since when; it resolves after RESOLVE_READS and RESOLVE_MS. */
  missing: z.number().optional(),
  missingSince: z.number().optional(),
  /** When it stopped firing; a re-fire within the source's re-arm time is the same incident. */
  clearedAt: z.number().optional(),
  /**
   * It went to the morning list because it cleared before anyone decided (a re-fire asks the
   * session again) or while it was being paged or held (`by` "resolved": a re-fire pages it again).
   */
  autoListed: z.boolean().optional(),
  /** Someone escalated it: from then on it pages on the wake channel, whatever its class. */
  escalated: z.literal(true).optional(),
  /** The name of the decision file that last escalated it: that file read again changes nothing. */
  escalation: z.string().optional(),
  /** Who closed it, and how: "phone", "person", "agent", or "resolved" (it cleared at its source while it was being paged or held). */
  by: z.string().optional(),
  since: z.number().optional(),
  value: z.number().optional(),
});
export type Incident = z.infer<typeof Incident>;

const MorningEntry = z.strictObject({ at: z.number(), id: z.string(), name: z.string(), severity: z.string(), source: z.string(), summary: z.string() });
export type MorningEntry = z.infer<typeof MorningEntry>;

const SourceState = z.strictObject({ failures: z.number(), lastOk: z.number().optional(), lastError: z.string().optional(), firing: z.number() });
export type SourceState = z.infer<typeof SourceState>;

const CheckinRecord = z.strictObject({ mark: z.number(), session: z.string().optional(), announced: z.array(z.string()).optional(), forwardAt: z.number().optional(), last: z.strictObject({ at: z.number(), outcome: z.string() }).optional() });

const StateFile = z.strictObject({
  v: z.literal(1),
  incidents: z.record(z.string(), Incident),
  sources: z.record(z.string(), SourceState),
  morning: z.array(MorningEntry),
  /** Each schedule's last local date sent, YYYY-MM-DD. */
  schedules: z.record(z.string(), z.string()),
  heartbeat: z.number(),
  lastPing: z.number().optional(),
  ignored: z.number(),
  /** The last page: when, how it ended. */
  lastPage: z.strictObject({ at: z.number(), outcome: z.string() }).optional(),
});
/** The check-ins' record (checkin.ts), in a file of its own: a watcher from before it refuses a state with one key more, and starts from an empty one. */
const CheckinFile = CheckinRecord.extend({ pending: z.strictObject({ id: z.string(), turn: CheckinRecord, quiet: CheckinRecord }).optional() });
export type State = z.infer<typeof StateFile> & { checkin?: z.infer<typeof CheckinFile> };

export const emptyState = (): State => ({ v: 1, incidents: {}, sources: {}, morning: [], schedules: {}, heartbeat: 0, ignored: 0 });

export const statePath = (dir: string): string => join(dir, "state.json");

const checkinPath = (dir: string): string => join(dir, "checkin-state.json");

/** What `path` holds: undefined when it is not there, false when it does not parse. */
async function readAs<T>(path: string, schema: z.ZodType<T>): Promise<T | undefined | false> {
  const text = await readIfThere(path);
  if (text === undefined) return undefined;
  const json = parseJson(text);
  const parsed = json.ok ? schema.safeParse(json.value) : undefined;
  return parsed?.success === true ? parsed.data : false;
}

/** The state, or an empty one when there is none. A file that does not parse is reported in `problem` and replaced. */
export async function readState(dir: string): Promise<{ state: State; problem?: string }> {
  const [main, checkin] = [await readAs(statePath(dir), StateFile), await readAs(checkinPath(dir), CheckinFile)];
  const problems = [...(main === false ? [`${statePath(dir)} does not parse; starting from an empty state`] : []), ...(checkin === false ? [`${checkinPath(dir)} does not parse; the check-ins start anew`] : [])];
  return { state: { ...(main || emptyState()), ...(checkin ? { checkin } : {}) }, ...(problems.length === 0 ? {} : { problem: problems.join("; ") }) };
}

export async function writeState(dir: string, state: State): Promise<void> {
  const { checkin, ...rest } = state;
  await writeAtomic(statePath(dir), `${JSON.stringify(rest)}\n`);
  if (checkin !== undefined) await writeAtomic(checkinPath(dir), `${JSON.stringify(checkin)}\n`);
}

/** Expands a leading `~` to the home directory. */
export function expandHome(path: string, home: string): string {
  return path === "~" ? home : path.startsWith("~/") ? join(home, path.slice(2)) : path;
}

/**
 * Takes run.lock: a file holding this process's pid, created exclusively. A lock whose pid is not
 * alive is stale and taken over. Returns the holder's pid when another live run has it.
 */
export async function takeLock(dir: string, pid: number, alive: (pid: number) => boolean): Promise<number | undefined> {
  await privateDir(dir);
  const path = join(dir, "run.lock");
  // The pid is written to a private temp file first and linked into place, so run.lock never
  // exists without its pid: a run that reads it at the wrong instant cannot take it for stale.
  const create = async (): Promise<void> => {
    const tmp = `${path}.${pid}.${randomBytes(6).toString("hex")}.tmp`;
    const handle = await open(tmp, "wx", 0o600);
    try {
      await handle.writeFile(`${pid}\n`);
    } finally {
      await handle.close();
    }
    try {
      await link(tmp, path);
    } finally {
      await remove(tmp);
    }
  };
  try {
    await create();
    return undefined;
  } catch {
    // Most likely a lock already there; any other failure comes back from the second create below.
  }
  // Read without following a link or waiting on a FIFO, and bounded: a lock removed since the
  // create failed, or anything that is not a small plain file, is not a pid, so stale.
  const held = await readRegular(path, 32);
  const holder = typeof held === "string" ? Number(held.trim()) : Number.NaN;
  if (Number.isSafeInteger(holder) && holder > 0 && holder !== pid && alive(holder)) return holder;
  await remove(path);
  // A second run that takes the stale lock in this gap makes this create fail (EEXIST): reported, not retried.
  // Two runs that both judged the same dead pid stale in the same instant can still both get here,
  // the later removing the earlier's new lock; launchd and systemd start one run, and a portable
  // ownership-safe takeover needs an OS lock Node does not offer.
  await create();
  return undefined;
}

/** Whether a process with this pid is alive (EPERM: alive, another user's). */
export function pidAlive(pid: number, kill: (pid: number, signal: number) => unknown = process.kill.bind(process)): boolean {
  try {
    kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export async function releaseLock(dir: string): Promise<void> {
  await remove(join(dir, "run.lock"));
}

export const DECISIONS = ["escalate", "demote", "ack"] as const;
export type DecisionAction = (typeof DECISIONS)[number];
const Decision = z.strictObject({ v: z.literal(1), action: z.enum(DECISIONS), id: z.string().regex(/^[0-9a-f]{10}$/), by: z.enum(["person", "agent"]), at: z.number() });
export type Decision = z.infer<typeof Decision>;

/** Leaves a decision for the running watcher. */
export async function writeDecision(dir: string, d: Decision): Promise<void> {
  await writeAtomic(join(dir, "decisions", `${String(d.at).padStart(15, "0")}-${randomBytes(4).toString("hex")}.json`), `${JSON.stringify(d)}\n`);
}

/** A decision file's size limit: one is a few hundred bytes. */
const DECISION_MAX_BYTES = 4096;

/** What `readDecisions` found: the decisions, oldest first, with the file each came from. */
export type DecisionsRead = { decisions: Array<{ file: string; decision: Decision }>; problems: string[]; stuck: string[]; spent: string[] };

/**
 * Reads every waiting decision, oldest first, and removes none: the caller removes each file
 * (`removeDecisions`) once the state that records its effect is saved, so a run that stops in
 * between reads it again. Each is read as a small plain file, never through a link and never
 * waiting on a FIFO. One that does not parse is reported, and listed in `spent` for removal; one
 * that is not a small plain file, or cannot be read, is reported in `stuck` and left.
 */
export async function readDecisions(dir: string, read: (path: string, max: number) => Promise<string | undefined | false> = readRegular): Promise<DecisionsRead> {
  const got: DecisionsRead = { decisions: [], problems: [], stuck: [], spent: [] };
  for (const n of await names(join(dir, "decisions"))) {
    if (!n.endsWith(".json")) continue;
    const path = join(dir, "decisions", n);
    let text: string | undefined | false;
    try {
      text = await read(path, DECISION_MAX_BYTES);
    } catch (error) {
      // A read that fails part way (an I/O error) costs only this file, never the decisions after it.
      got.stuck.push(`decision ${n} could not be read (${(error as Error).message}); left as it is`);
      continue;
    }
    if (text === false) {
      got.stuck.push(`decision ${n} is not a small plain file; left as it is`);
      continue;
    }
    // One removed since the listing reads as "undefined", which does not parse (removing it again is a no-op).
    const json = parseJson(String(text));
    const parsed = json.ok ? Decision.safeParse(json.value) : undefined;
    if (parsed?.success === true) got.decisions.push({ file: path, decision: parsed.data });
    else {
      got.problems.push(`decision ${n} does not parse; removing it`);
      got.spent.push(path);
    }
  }
  return got;
}

/** Removes decision files already acted on; says which could not be removed. */
export async function removeDecisions(files: readonly string[]): Promise<string[]> {
  const stuck: string[] = [];
  for (const f of files) {
    try {
      await remove(f);
    } catch (error) {
      stuck.push(`decision ${basename(f)} could not be removed (${(error as Error).message}); left as it is`);
    }
  }
  return stuck;
}
