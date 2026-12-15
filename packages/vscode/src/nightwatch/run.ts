// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// Runs one `wim night-watch` command that needs no person (status, check, preflight) to its end and
// keeps what it printed. No `vscode` import.

import { StringDecoder } from "node:string_decoder";
import type { Command, SpawnFn } from "../process.ts";

/** The longest output kept of each stream; a status is a few kilobytes. */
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

export type RunResult = { code: number | null; stdout: string; stderr: string };

/**
 * Runs `command` with no input and returns its exit code and output. One that has not ended after
 * `timeoutMs` is killed (SIGTERM) and reads as exit code null; one still not ended `graceMs` later
 * is killed with SIGKILL and given up on, so a hung command never holds the view's next read. One
 * that cannot start says why on stderr.
 */
export function runCapture(command: Command, spawn: SpawnFn, timeoutMs = RUN_TIMEOUT_MS, graceMs = KILL_GRACE_MS): Promise<RunResult> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command.cmd, command.args, { cwd: command.cwd, env: command.env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    } catch (error) {
      resolve({ code: null, stdout: "", stderr: `the client could not start: ${(error as Error).message}` });
      return;
    }
    const streams = { out: { text: "", bytes: 0, dec: new StringDecoder("utf8") }, err: { text: "", bytes: 0, dec: new StringDecoder("utf8") } };
    const keep = (s: (typeof streams)["out"]) => (b: Buffer) => {
      const part = b.subarray(0, MAX_OUTPUT - s.bytes);
      s.bytes += part.length;
      s.text += s.dec.write(part);
    };
    child.stdout!.on("data", keep(streams.out));
    child.stderr!.on("data", keep(streams.err));
    child.stdin!.on("error", () => undefined);
    child.stdin!.end();
    let grace: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => {
      child.kill();
      grace = setTimeout(() => {
        child.kill("SIGKILL");
        // On its own line, so lastLine() reads it, whatever the command left unfinished on stderr.
        const err = streams.err.text === "" || streams.err.text.endsWith("\n") ? streams.err.text : `${streams.err.text}\n`;
        resolve({ code: null, stdout: streams.out.text, stderr: `${err}the command did not end after ${(timeoutMs + graceMs) / 1000} s and was killed` });
      }, graceMs);
    }, timeoutMs);
    child.on("error", (e: Error) => {
      clearTimeout(timer);
      resolve({ code: null, stdout: "", stderr: `the client could not start: ${e.message}` });
    });
    child.on("close", (code: number | null) => {
      clearTimeout(timer);
      clearTimeout(grace);
      resolve({ code, stdout: streams.out.text + streams.out.dec.end(), stderr: streams.err.text + streams.err.dec.end() });
    });
  });
}

/** The last line a command wrote on stderr, or a stand-in naming its exit code. */
export function lastLine(r: RunResult): string {
  const line = r.stderr.trim().split("\n").at(-1)!;
  return line !== "" ? line : `the client exited ${String(r.code)} with nothing on stderr`;
}
