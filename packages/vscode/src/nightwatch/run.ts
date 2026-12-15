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

export type RunResult = { code: number | null; stdout: string; stderr: string };

/**
 * Runs `command` with no input and returns its exit code and output. One that has not ended after
 * `timeoutMs` is killed and reads as exit code null; one that cannot start says why on stderr.
 */
export function runCapture(command: Command, spawn: SpawnFn, timeoutMs = RUN_TIMEOUT_MS): Promise<RunResult> {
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
    const timer = setTimeout(() => void child.kill(), timeoutMs);
    child.on("error", (e: Error) => {
      clearTimeout(timer);
      resolve({ code: null, stdout: "", stderr: `the client could not start: ${e.message}` });
    });
    child.on("close", (code: number | null) => {
      clearTimeout(timer);
      resolve({ code, stdout: streams.out.text + streams.out.dec.end(), stderr: streams.err.text + streams.err.dec.end() });
    });
  });
}

/** The last line a command wrote on stderr, or a stand-in naming its exit code. */
export function lastLine(r: RunResult): string {
  const line = r.stderr.trim().split("\n").at(-1)!;
  return line !== "" ? line : `the client exited ${String(r.code)} with nothing on stderr`;
}
