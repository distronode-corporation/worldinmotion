// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// `wim codex desktop-wake` (experimental; docs/peers.md, waking a chat in the ChatGPT app;
// SECURITY-MODEL section 7.8b), on macOS and Linux. The desktop app keeps its connection to Codex
// to itself, but takes messages for a chat in two steps, both its own:
//
// - `codex queue --thread <id> --message <text>` stores a message for a saved chat. Codex refuses
//   an archived or missing chat, and a chat that is busy takes the message once it is idle.
// - The link `codex://threads/wake/<id>` has the running app load that chat, which then takes what
//   is queued. The app ignores it for a chat with nothing queued, so opening it again is harmless.
//   It would start an app that is closed, so wim looks that the app runs right before.
//
// The waker is panel-wake's (codexwake.ts): the same check for what may wake, hourly limit, backoff
// and kill switch, and the same fixed line, with counts and the `wim inbox` command, never a peer's
// text, name or address. The chat is the one id the person chose. The app does not say when a turn
// ends, so DESKTOP_FILE keeps the last notice: one that was queued but whose link was not opened (a
// crash, a closed app) gets its link at the next check, never a second notice, and while what it
// announced is unread, new mail waits for up to TURN_MS rather than pile up notices in a busy chat.
// One waker runs for a session name (runDesktopWake); one started later for another chat follows up
// no notice of the last one's.

import { promises as fs } from "node:fs";
import { basename, dirname, join, posix } from "node:path";
import { systemdWord } from "@worldinmotion/nightwatch";
import { systemdAssignment } from "./agentinstall.ts";
import type { Run, RunResult } from "./autostart.ts";
import { atLeast, backingOff, guarded, halted, heldNow, ignore, panelWakeText, plist, POLL, refused, release, reserveWake, resetBackoff, runWaker, say, TURN_MS, type Outcome, type WakerOptions } from "./codexwake.ts";
import { SetupError } from "./errors.ts";
import { claimLock, fsOps, LOCK_HEARTBEAT_MS, readJson, readText, refreshLock, releaseLock, tryRemove, withLock, writeJson } from "./fsx.ts";
import type { Platform } from "./platform.ts";
import type { SessionFiles } from "./session.ts";
import { Spool } from "./spool.ts";
import { openPoll } from "./standby.ts";
import { markIdle, waitingIn } from "./wake.ts";

/** The session name the chat reads as, unless `--as` says otherwise. */
export const DESKTOP_NAME = "codex-desktop";
/** The oldest app this was built against: the first two numbers of its version (26.1218.102019). */
export const MIN_APP: readonly [number, number] = [26, 1218];
/** In the session directory: the last notice (LastNotice). */
export const DESKTOP_FILE = "codex-desktop-wake.json";
/** The launchd agent's label. */
export const DESKTOP_LABEL = "dev.worldinmotion.codex-desktop-wake";
/** How long `codex queue`, and any other program the waker runs, may take. */
export const QUEUE_MS = 60_000;
export const SYSTEM_MS = 15_000;
/** How long after that one of them may take to go, before it is killed. */
export const KILL_MS = 2_000;

/** The codex inside the ChatGPT app, where its installer puts it. */
export const DEFAULT_CODEX: Readonly<Record<string, string>> = {
  darwin: "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
  linux: "/usr/lib/chatgpt/resources/codex",
};

const THREAD_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** A chat's id as Codex writes it (a lower-case UUID): the only thing that goes into the link and to `--thread`. */
export const isThreadId = (id: unknown): id is string => typeof id === "string" && THREAD_ID.test(id);

/** What became of a notice: queued; `unknown` when Codex gave no answer in time, so it may be; or why not. */
export type Queued = "queued" | "unknown" | { why: string };

/** The ChatGPT app on this computer. */
export type DesktopApp = {
  /** Why it cannot take a wake now (closed, too old), or undefined. */
  problem: () => Promise<string | undefined>;
  queue: (thread: string, text: string) => Promise<Queued>;
  /** Opens the chat's wake link; false when that failed. */
  wake: (thread: string) => Promise<boolean>;
};

export const NOT_RUNNING = "the ChatGPT app is not running: the mail waits until it is";
export const REPLACED = "the ChatGPT app was updated or removed while it runs: the mail waits until you restart it";

/** The app whose bundled codex is `codex` (a path inside it), on macOS or Linux. `proc` is Linux's process directory. */
export function desktopApp(platform: Platform, codex: string, run: Run, proc = "/proc"): DesktopApp {
  const mac = platform === "darwin";
  const root = mac ? /^(\/.*?\.app)\/Contents\/./.exec(codex)?.[1] : /^(\/.+)\/resources\/[^/]+$/.exec(codex)?.[1];
  if (root === undefined) throw new SetupError(`--codex must be the codex inside the ChatGPT app, as in ${DEFAULT_CODEX[mac ? "darwin" : "linux"]!}`);
  /** A system program's output, or undefined when it could not say. */
  const ask = async (cmd: string, args: readonly string[]): Promise<string | undefined> => {
    const r = await run(cmd, args, "", { timeoutMs: SYSTEM_MS, killMs: KILL_MS }).catch(() => undefined);
    return r?.code === 0 ? r.stdout : undefined;
  };
  /** Why no app here can take a link, or undefined while it runs. */
  const away = async (): Promise<string | undefined> => {
    // The app's own process, not its helpers or the codex inside it, which can outlive it.
    if (mac) return ((await ask("/bin/ps", ["-xo", "comm="])) ?? "").split("\n").some((line) => line.startsWith(`${root}/Contents/MacOS/`)) ? undefined : NOT_RUNNING;
    let why = NOT_RUNNING;
    for (const pid of await fs.readdir(proc)) {
      // Another user's process cannot be read.
      const exe = /^\d+$/.test(pid) ? await fsOps.readlink(join(proc, pid, "exe")).catch(() => undefined) : undefined;
      if (exe === `${root}/ChatGPT`) return undefined;
      // Its program was replaced while it runs, so the version file is not about it.
      if (exe === `${root}/ChatGPT (deleted)`) why = REPLACED;
    }
    return why;
  };
  const version = async (): Promise<unknown> => {
    if (mac) return (await ask("/usr/bin/plutil", ["-extract", "CFBundleShortVersionString", "raw", "-o", "-", `${root}/Contents/Info.plist`]))?.trim();
    return ((await readJson(`${root}/resources/linux-package-metadata.json`).catch(() => undefined)) as { version?: unknown } | undefined)?.version;
  };
  return {
    problem: async () => {
      const why = await away();
      if (why !== undefined) return why;
      const said = await version();
      const v = typeof said === "string" ? /^(\d{1,6})\.(\d{1,6})(?:\.\d{1,9})*$/.exec(said) : null;
      if (v !== null && atLeast([Number(v[1]), Number(v[2])], MIN_APP)) return undefined;
      return `the ChatGPT app ${v === null ? `in ${root} does not say its version` : `is ${v[0]}`}; desktop-wake needs ${MIN_APP.join(".")} or newer`;
    },
    queue: async (thread, text) => {
      const r = await run(codex, ["queue", "--thread", thread, "--message", text], "", { timeoutMs: QUEUE_MS, killMs: KILL_MS }).catch((error: Error): Error => error);
      return r instanceof Error ? { why: `cannot run ${codex}: ${r.message}` } : queueAnswer(r);
    },
    wake: async (thread) => {
      const link = `codex://threads/wake/${thread}`;
      if ((await away()) !== undefined) return false;
      // -g leaves the app behind the window the person works in; -a gives the link to this copy of it.
      return (await (mac ? ask("/usr/bin/open", ["-g", "-a", root, link]) : ask("/usr/bin/xdg-open", [link]))) !== undefined;
    },
  };
}

/** What `codex queue` said. Its own words are never repeated: they are for the terminal it was made for. */
function queueAnswer(r: RunResult): Queued {
  if (r.code === 0) return "queued";
  // A codex that was stopped can still have stored the notice, whatever its exit says.
  if (r.stopped === true || r.code === null) return "unknown";
  if (/\bis archived\b/.test(r.stderr)) return { why: "that chat is archived: unarchive it in the app, or give desktop-wake another chat" };
  if (/no rollout found|thread not found/.test(r.stderr)) return { why: "Codex has no saved chat with that id: check --thread, and send the chat one message first" };
  return { why: `codex queue failed (exit ${r.code})` };
}

/**
 * The last notice: the chat it went to, the newest item it announced, when, whether the wake link
 * was opened after it, and when what it announced was first seen to be read.
 */
type LastNotice = { v: 1; thread: string; newest: number; at: number; opened: boolean; read?: number };

const noticePath = (files: SessionFiles): string => join(files.dir, DESKTOP_FILE);

/** The last notice, or undefined when there is none, or none wim can read. */
async function lastNotice(files: SessionFiles): Promise<LastNotice | undefined> {
  const n = (await readJson(noticePath(files)).catch(() => undefined)) as Partial<LastNotice> | null | undefined;
  return n?.v === 1 && isThreadId(n.thread) && Number.isSafeInteger(n.newest) && Number.isSafeInteger(n.at) && typeof n.opened === "boolean" && (n.read === undefined || Number.isSafeInteger(n.read)) ? (n as LastNotice) : undefined;
}

export type DesktopWakeOptions = WakerOptions & {
  /** The chat the person chose. */
  thread: string;
  app: DesktopApp;
};

/**
 * Runs the waker, the only one for its session name in this mesh for as long as it runs: another one
 * could wake another chat with the same mail. The lock is a session's liveness lock in all but name:
 * a crash leaves it, and the next start takes it over.
 */
export async function runDesktopWake(o: DesktopWakeOptions): Promise<number> {
  const lock = join(o.mesh.dir, `codex-desktop-wake-${o.name}.lock`);
  if (!(await claimLock(lock, o.fsEnv))) {
    throw new SetupError(`a desktop wake already runs for the session ${o.name} (process ${(await readText(lock)) ?? "unknown"}, ${lock}): stop it before you start another`);
  }
  const beat = setInterval(() => void refreshLock(lock, o.fsEnv).catch(ignore), LOCK_HEARTBEAT_MS);
  try {
    return await runWaker(o, `desktop-wake (experimental): wakes the chat ${o.thread} in the ChatGPT app`, checkDesktop);
  } finally {
    clearInterval(beat);
    await releaseLock(lock, o.fsEnv);
  }
}

/** One check: the guards, then the app, then the session, then at most one notice. Never rejects. */
export async function checkDesktop(o: DesktopWakeOptions): Promise<Outcome> {
  try {
    // While the app cannot take a wake the session is not checked, so peers see it offline, not `standby`.
    const why = (await guarded(o)) ?? (await o.app.problem());
    return why !== undefined ? { why } : await noticeFor(o);
  } catch (error) {
    return { why: `the check failed: ${(error as Error).message}` };
  }
}

async function noticeFor(o: DesktopWakeOptions): Promise<Outcome> {
  // One check alone promises no other, so its card says nothing.
  const poll = o.once ? undefined : POLL;
  const held = await heldNow(o.mesh, o.name, o.fsEnv, o.now);
  if (held !== undefined) {
    await openPoll(held, poll, o.now(), o.fsEnv);
    return { why: `another wim command holds the session ${o.name} now` };
  }
  const files = await o.drain(poll);
  // One waker at a time from here on, so none acts on a notice another is still queueing. This lock
  // is taken first, and the ledger's and the announce record's inside it, never the other way.
  let taken = false;
  const act = (): Promise<Outcome> => {
    taken = true;
    return nextNotice(o, files);
  };
  return withLock(`${noticePath(files)}.lock`, act, o.fsEnv, 2000).catch((error: unknown) => {
    if (taken) throw error;
    return { why: `another desktop wake may be at work for the session ${o.name}: ${(error as Error).message}` };
  });
}

/** What the last notice still needs, else a notice for what waits. Under the notice's lock. */
async function nextNotice(o: DesktopWakeOptions, files: SessionFiles): Promise<Outcome> {
  // The drain takes a while: a stop or the kill switch meanwhile takes no wake.
  const halt = await halted(o);
  if (halt !== undefined) return { why: halt };
  let last = await lastNotice(files);
  if (last !== undefined && last.thread !== o.thread) {
    const before = last.thread;
    // Its link is not opened and nothing waits for it (`at`). The rest stays, so the mark of a turn
    // that may run in that chat ends when it would have.
    last = { ...last, thread: o.thread, at: 0, opened: true };
    await writeJson(noticePath(files), last, o.fsEnv);
    say(o, `the last notice was for the chat ${before}: it is not followed up, as --thread now names ${o.thread}`);
  }
  if (last?.opened === false) return openLink(o, files, last, "opened the wake link that an earlier check did not get to");
  if (last !== undefined) {
    // The cursor says what was read. What may wake (waitingIn) changes when a device is paused.
    const unread = (await new Spool(files.spoolDir, o.fsEnv, 0).cursor()) < last.newest;
    // Nothing waits for a time ahead of the clock, which was set back since, nor once it gets there.
    const elapsed = o.now() - last.at;
    if (unread && elapsed >= 0 && elapsed < TURN_MS) return { why: UNREAD };
    if (unread && elapsed < 0) await writeJson(noticePath(files), { ...last, at: 0 } satisfies LastNotice, o.fsEnv);
    if (!unread) await afterReading(o, files, last);
  }
  const waiting = await waitingIn(o.mesh, files, o.fsEnv, o.now());
  if (waiting === undefined) return { why: "nothing waiting that may wake" };
  const backoff = backingOff(o, waiting.newest);
  if (backoff !== undefined) return { why: backoff };
  // For each chat on its own, so a chat chosen since gets what is still unread once.
  const key = `codex-desktop\0${o.name}\0${o.thread}`;
  // The turn of an earlier notice may still run, and stays a mesh turn throughout.
  const earlier = await lastNotice(files);
  const reserved = await reserveWake(files, key, waiting.newest, o.now, o.fsEnv, earlier !== undefined);
  if (typeof reserved === "string") return { why: reserved };
  // Nothing was queued: the same items may wake again.
  const giveBack = async (): Promise<void> => {
    await release(files, key, waiting.newest, reserved, o.now, o.fsEnv, earlier !== undefined);
    await (earlier === undefined ? tryRemove(noticePath(files), o.fsEnv) : writeJson(noticePath(files), earlier, o.fsEnv));
  };
  // Written before the notice is queued, so a crash from here on opens the link and queues no second one.
  const notice: LastNotice = { v: 1, thread: o.thread, newest: waiting.newest, at: o.now(), opened: false };
  const unwritten = await writeJson(noticePath(files), notice, o.fsEnv).then(() => undefined, (error: Error) => `cannot record the wake: ${error.message}`);
  const stopped = unwritten ?? (await halted(o));
  if (stopped !== undefined) {
    await giveBack();
    return { why: stopped };
  }
  const queued = await o.app.queue(o.thread, panelWakeText(o.name, basename(o.mesh.dir), waiting.messages, waiting.notices, "This chat"));
  if (typeof queued === "object") {
    await giveBack();
    refused(o, waiting.newest);
    return queued;
  }
  if (o.backoff.refusals > 0) resetBackoff(o, "a notice was queued");
  const counts = `(${waiting.messages} messages, ${waiting.notices} notices waiting)`;
  return openLink(o, files, notice, queued === "queued" ? `queued a notice ${counts} and opened the wake link` : `codex queue gave no answer in time, so the notice ${counts} may not be queued; opened the wake link`);
}

/**
 * The chat has read what the last notice announced, so its turn runs, or ran: TURN_MS after that was
 * first seen the turn counts as over, and what the session sends is no longer marked as following
 * peer mail. A notice that still waits in a busy chat keeps the mark. A time ahead of the clock (one
 * that was set back) starts over.
 */
async function afterReading(o: DesktopWakeOptions, files: SessionFiles, last: LastNotice): Promise<void> {
  if (last.read === undefined || last.read > o.now()) return writeJson(noticePath(files), { ...last, read: o.now() } satisfies LastNotice, o.fsEnv);
  if (o.now() - last.read < TURN_MS) return;
  await markIdle(files, o.now(), o.fsEnv);
  await tryRemove(noticePath(files), o.fsEnv);
}

/** Why new mail takes no wake while what the last notice announced is unread. */
export const UNREAD = "the chat has not read what the last notice announced yet";

/** Opens the wake link of a notice, and records that. One that cannot be opened, or recorded, is opened at the next check. */
async function openLink(o: DesktopWakeOptions, files: SessionFiles, notice: LastNotice, done: string): Promise<Outcome> {
  if (!(await o.app.wake(notice.thread))) return { why: "the wake link could not be opened: the next check tries it again" };
  await writeJson(noticePath(files), { ...notice, at: o.now(), opened: true } satisfies LastNotice, o.fsEnv);
  return { woke: `${done} for chat ${notice.thread}` };
}

export type ServiceOptions = { kind: "launchd" | "systemd"; wim: readonly string[]; thread: string; codex: string; name: string; wimHome: string; userHome: string; codexHome?: string; mesh?: string };

/** The service that runs the waker at each log in, printed for the person to install: a launchd agent or a systemd user unit. */
export function desktopService(o: ServiceOptions): string {
  const argv = [...o.wim, "codex", "desktop-wake", "--thread", o.thread, "--as", o.name, "--codex", o.codex];
  const env: Record<string, string> = { WIM_HOME: o.wimHome };
  if (o.codexHome !== undefined) env["CODEX_HOME"] = o.codexHome;
  if (o.mesh !== undefined) env["WIM_MESH"] = o.mesh;
  if (!posix.isAbsolute(argv[0]!) || [...argv, ...Object.values(env)].some((s) => /[\x00-\x1f\x7f]/.test(s))) {
    throw new SetupError("a service needs the absolute path of the program it runs, and no control characters in its settings");
  }
  if (o.kind === "launchd") {
    env["PATH"] = [...new Set([dirname(argv[0]!), "/usr/bin", "/bin"])].join(":");
    return plist(DESKTOP_LABEL, argv, env, join(o.userHome, "Library", "Logs", "wim-codex-desktop-wake.log"));
  }
  return [
    "[Unit]",
    "Description=worldinmotion: wake a chat in the ChatGPT app",
    // With the desktop session, which the wake link needs.
    "PartOf=graphical-session.target",
    "After=graphical-session.target",
    "",
    "[Service]",
    "UMask=0077",
    ...Object.entries(env).map(([k, v]) => `Environment=${systemdAssignment(k, v)}`),
    `ExecStart=${argv.map(systemdWord).join(" ")}`,
    "Restart=always",
    "RestartSec=30",
    "",
    "[Install]",
    "WantedBy=graphical-session.target",
  ].join("\n");
}
