// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// Runs one `wim night-watch` command that needs no person (status, check, preflight) to its end and
// keeps what it printed. No `vscode` import.

import { StringDecoder } from "node:string_decoder";
import type { Command, SpawnFn } from "../process.ts";

/** The longest output kept of each stream; a status is a few kilobytes. */
export const MAX_OUTPUT = 4 * 1024 * 1024;

/** How long a command may run: preflight asks the provider and may read secrets through gcloud (45 s each). */
export const RUN_TIMEOUT_MS = 180_000;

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
        resolve({ code: null, stdout: streams.out.text, stderr: `${streams.err.text}the command did not end after ${(timeoutMs + graceMs) / 1000} s and was killed` });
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
