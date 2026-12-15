// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// Runs one `wim night-watch` command that needs no person (status, check, preflight) to its end and
// keeps what it printed. No `vscode` import.

import { execFile } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import type { Child, Command, SpawnFn } from "../process.ts";

/** The longest output kept of each stream (stdout's start, stderr's end, where the reason is); a status is a few kilobytes. */
export const MAX_OUTPUT = 4 * 1024 * 1024;

/** How long status and check may run (preflight's limit is preflightTimeoutMs). */
export const RUN_TIMEOUT_MS = 180_000;

/**
 * The longest one secret source may take to answer, by kind, as the client bounds each read:
 * gcloud's (GSM_TIMEOUT_MS in packages/nightwatch/src/secrets.ts), the keychain's, and an
 * environment variable's (no wait). A kind not named here counts as the slowest.
 */
export const SECRET_READ_MS: Readonly<Record<string, number>> = { gsm: 45_000, keychain: 10_000, env: 0 };

/** The secrets preflight resolves: the number to call and the three Twilio credentials. */
export const PREFLIGHT_SECRETS = 4;

/** The provider requests preflight makes (the caller id, and a separate SMS sender), each bounded by REQUEST_TIMEOUT_MS in packages/nightwatch/src/twilio.ts. */
export const PREFLIGHT_REQUESTS = 2;
export const PROVIDER_REQUEST_MS = 20_000;

/** Time for what preflight does besides those (starting the client, its state directory and log salt). */
export const PREFLIGHT_MARGIN_MS = 60_000;

/** The schema's most secret sources, assumed when the config cannot be read. */
export const MAX_SECRET_SOURCES = 8;

/**
 * Preflight's time limit, from the work it may do: each of its secrets may try every source in
 * order, each to its own limit, before it asks the provider. A slow but working setup ends
 * inside it; it is never under RUN_TIMEOUT_MS. `sources` is the config's secret source kinds in
 * order; undefined (an unreadable config) assumes the most gcloud sources the schema allows.
 */
export function preflightTimeoutMs(sources: readonly string[] | undefined): number {
  const slowest = Math.max(...Object.values(SECRET_READ_MS));
  const kinds = sources ?? Array<string>(MAX_SECRET_SOURCES).fill("gsm");
  const perSecret = kinds.reduce((sum, kind) => sum + (Object.hasOwn(SECRET_READ_MS, kind) ? SECRET_READ_MS[kind]! : slowest), 0);
  return Math.max(RUN_TIMEOUT_MS, PREFLIGHT_SECRETS * perSecret + PREFLIGHT_REQUESTS * PROVIDER_REQUEST_MS + PREFLIGHT_MARGIN_MS);
}

/** How long a command killed at its time limit has to end before it is killed outright and given up on. */
export const KILL_GRACE_MS = 5000;

/** `truncated`: stdout ran past MAX_OUTPUT and only its first MAX_OUTPUT bytes are kept (stderr keeps its last MAX_OUTPUT characters, unmarked). */
export type RunResult = { code: number | null; stdout: string; stderr: string; truncated?: true };

/**
 * How a command that outlived its time limit is stopped, with everything it started (a gcloud
 * secret read, say): `detached` says whether to start it in a process group of its own, `term`
 * runs at the limit and `kill` after the grace.
 */
export type Stopper = { detached: boolean; term(child: Child): void; kill(child: Child): void };

/** What treeStopper uses: signal a process group (process.kill(-pgid)), and run a program with argv, no shell. */
export type StopperDeps = {
  killGroup(pgid: number, signal: NodeJS.Signals): void;
  execFile(file: string, args: string[], done: (error: Error | null) => void): void;
  systemRoot: string | undefined;
};

/** This process's own: process.kill on the negative group id, and child_process.execFile (no shell). */
export function systemStopperDeps(): StopperDeps {
  return {
    killGroup: (pgid, signal) => process.kill(-pgid, signal),
    execFile: (file, args, done) => void execFile(file, args, { windowsHide: true }, (error) => done(error)),
    systemRoot: process.env["SystemRoot"],
  };
}

/**
 * The stopper for this platform. POSIX: the command leads a process group of its own, and the
 * group gets SIGTERM, then SIGKILL. Windows: `taskkill /T /F` ends the tree at the limit (a
 * terminated parent would leave its children unfindable by /T, so there is no gentler first
 * step), run by its absolute path with argv and no shell. Whenever the group or taskkill cannot
 * be reached, the command itself is signalled, as before.
 */
export function treeStopper(platform: NodeJS.Platform, d: StopperDeps): Stopper {
  if (platform === "win32") {
    const taskkill = `${d.systemRoot ?? "C:\\Windows"}\\System32\\taskkill.exe`;
    const tree = (child: Child): void => {
      if (child.pid === undefined) return void child.kill("SIGKILL");
      d.execFile(taskkill, ["/T", "/F", "/PID", String(child.pid)], (error) => error !== null && child.kill("SIGKILL"));
    };
    return { detached: false, term: tree, kill: tree };
  }
  const group = (signal: NodeJS.Signals) => (child: Child): void => {
    if (child.pid === undefined) return void child.kill(signal);
    try {
      d.killGroup(child.pid, signal);
    } catch {
      // The group is gone (ESRCH) or not ours: the command itself, as before.
      child.kill(signal);
    }
  };
  return { detached: true, term: group("SIGTERM"), kill: group("SIGKILL") };
}

/**
 * Runs `command` with no input and returns its exit code and output. One that has not ended after
 * `timeoutMs` is stopped with everything it started (`stop.term`) and reads as exit code null,
 * whatever code it then exits with; one still not ended `graceMs` later is killed outright
 * (`stop.kill`) and given up on, so a hung command never holds the view's next read. A process
 * group's kill runs after the grace even when the command itself ended first, for what it
 * started may not have. One that cannot start says why on stderr.
 */
export function runCapture(command: Command, spawn: SpawnFn, stop: Stopper, timeoutMs = RUN_TIMEOUT_MS, graceMs = KILL_GRACE_MS): Promise<RunResult> {
  return new Promise((resolve) => {
    let child: Child;
    try {
      child = spawn(command.cmd, command.args, { cwd: command.cwd, env: command.env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, ...(stop.detached ? { detached: true } : {}) });
    } catch (error) {
      resolve({ code: null, stdout: "", stderr: `the client could not start: ${(error as Error).message}` });
      return;
    }
    const streams = { out: { text: "", bytes: 0, cut: false, dec: new StringDecoder("utf8") }, err: { text: "", bytes: 0, cut: false, dec: new StringDecoder("utf8") } };
    const keep = (s: (typeof streams)["out"]) => (b: Buffer) => {
      const part = b.subarray(0, MAX_OUTPUT - s.bytes);
      if (part.length < b.length) s.cut = true;
      s.bytes += part.length;
      s.text += s.dec.write(part);
    };
    // Stderr keeps its end: the reason a command gives is its last line. Trimmed in steps, so a
    // long stderr is not copied on every chunk.
    const tail = (s: (typeof streams)["err"]) => (b: Buffer) => {
      s.text += s.dec.write(b);
      if (s.text.length > 2 * MAX_OUTPUT) s.text = s.text.slice(-MAX_OUTPUT);
    };
    const errText = (): string => (streams.err.text + streams.err.dec.end()).slice(-MAX_OUTPUT);
    const cut = (): { truncated?: true } => (streams.out.cut ? { truncated: true } : {});
    // On its own line, so lastLine() reads it, whatever the command left unfinished on stderr.
    const said = (text: string, why: string): string => `${text === "" || text.endsWith("\n") ? text : `${text}\n`}${why}`;
    child.stdout!.on("data", keep(streams.out));
    child.stderr!.on("data", tail(streams.err));
    child.stdin!.on("error", () => undefined);
    child.stdin!.end();
    let stopped = false;
    let grace: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => {
      stopped = true;
      stop.term(child);
      grace = setTimeout(() => {
        stop.kill(child);
        // What the decoders still hold (a character the command left split) is kept, as at a close.
        const stdout = streams.out.text + streams.out.dec.end();
        const stderr = errText();
        resolve({ code: null, stdout, stderr: said(stderr, `the command did not end after ${(timeoutMs + graceMs) / 1000} s and was killed`), ...cut() });
      }, graceMs);
    }, timeoutMs);
    child.on("error", (e: Error) => {
      clearTimeout(timer);
      resolve({ code: null, stdout: "", stderr: `the client could not start: ${e.message}` });
    });
    child.on("close", (code: number | null) => {
      clearTimeout(timer);
      // A process group outlives its leader: after the limit, the kill still reaches what the
      // command started (a helper with output of its own keeps running past the close). A tree
      // kill by pid (Windows) finds nothing once the command is gone, and its pid may be reused.
      if (!(stopped && stop.detached)) clearTimeout(grace);
      const stdout = streams.out.text + streams.out.dec.end();
      const stderr = errText();
      // A command stopped at its limit did not finish, whatever code it exited with on the way out.
      resolve(stopped ? { code: null, stdout, stderr: said(stderr, `the command did not end within ${timeoutMs / 1000} s and was stopped`), ...cut() } : { code, stdout, stderr, ...cut() });
    });
  });
}

/** The last line a command wrote on stderr, or a stand-in naming its exit code. */
export function lastLine(r: RunResult): string {
  const line = r.stderr.trim().split("\n").at(-1)!;
  return line !== "" ? line : `the client exited ${String(r.code)} with nothing on stderr`;
}
