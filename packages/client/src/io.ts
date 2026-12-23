// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// The real process as the CLI sees it: output, prompts, Ctrl-C, and the facts about the machine.

import { fstatSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { createInterface, type Interface } from "node:readline";
import { Writable, type Readable } from "node:stream";
import { spawnDetached, wimCommand } from "./agentcli.ts";
import { realToolTrust, runProgram } from "./autostart.ts";
import { execRunner } from "./setup.ts";
import { inheritRelaunch } from "./npxsetup.ts";
import type { CliIO } from "./cli.ts";
import { ancestry, oneShotAbove, realAncestryDeps, realSignerChecks } from "./ancestry.ts";
import { pidAlive } from "./platform.ts";

/**
 * One answer line. Input that ends with a last line and no newline gives that line. Input that
 * ends before any line (stdin closed, or empty) gives "", which a confirmation reads as no and a
 * passphrase prompt as none given: a question alone would never settle then, and the process
 * would end with Node's "unsettled top-level await" instead. A line ended by a newline answers
 * the question; a last line without one comes as readline's `line` event, before its `close`.
 *
 * Ctrl-C at a prompt in a terminal reaches readline, not the process (the terminal is in raw
 * mode), so it is handed to `stop`: the answer is "" and the command's signal aborts, as Ctrl-C
 * anywhere else does. Once stopped, a later prompt answers "" at once.
 */
function ask(input: Readable, open: () => Interface, question: string, stop: AbortController): Promise<string> {
  // A stream that already ended (an earlier prompt read it to the end) never says so again.
  if (input.readableEnded || stop.signal.aborted) return Promise.resolve("");
  const rl = open();
  return new Promise<string>((resolve) => {
    rl.question(question, resolve);
    rl.once("line", resolve);
    rl.once("close", () => resolve(""));
    rl.once("SIGINT", () => {
      stop.abort();
      resolve("");
    });
  }).finally(() => rl.close());
}

/**
 * Writes `text` to `out` and resolves once it took it: false when `out` is closed or the write
 * failed (the reader went away: EPIPE, or EOF on Windows), so a command can stop there.
 */
export function written(out: Writable, text: string, failed: (error: Error) => void): Promise<boolean> {
  if (out.destroyed || out.writableEnded) return Promise.resolve(false);
  return new Promise((resolve) =>
    void out.write(text, (error) => {
      if (error != null) failed(error);
      resolve(error == null);
    }),
  );
}

/** The parts of `process` the CLI uses, so tests can pass a stand-in. */
export type Proc = {
  stdin: Readable & { isTTY?: boolean };
  stdout: Writable & { isTTY?: boolean };
  stderr: Writable;
  platform: string;
  pid: number;
  ppid: number;
  getuid?: () => number;
  cwd(): string;
  once(signal: "SIGINT" | "SIGTERM" | "SIGHUP", cb: () => void): unknown;
  on(event: "unhandledRejection", cb: (reason: unknown) => void): unknown;
};

export function processIo(
  proc: Proc,
  machine: { homedir: () => string; hostname: () => string; kill: (pid: number, signal: 0) => void; wim: () => string[] } = { homedir, hostname, kill: (pid, s) => void process.kill(pid, s), wim: wimCommand },
): CliIO {
  const stop = new AbortController();
  // Ctrl-C, a kill, or the terminal going away (SIGHUP) all end the command cleanly.
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) proc.once(signal, () => stop.abort());
  const parent = proc.ppid;
  // A stray rejection must not take down a long-running server (an MCP server the agent relies
  // on): it is reported on stderr instead, and handed to the listeners (a crash report).
  const unexpected: Array<(reason: unknown) => void> = [];
  proc.on("unhandledRejection", (reason) => {
    proc.stderr.write(`wim: unexpected error: ${reason instanceof Error ? reason.message : String(reason)}\n`);
    for (const listener of unexpected) listener(reason);
  });
  // With stderr closed there is nobody left to tell: the line is lost, the command goes on.
  proc.stderr.on("error", () => undefined);
  // Set once `print` listens for stdout's errors: a reader that went away is then a failed write
  // that `print` reports, never an error thrown at the process.
  let listening = false;
  // Kept from the write itself: Node clears `process.stdout.errored` again right after the error.
  let refusal: Error | undefined;
  return {
    out: (line) => void proc.stdout.write(`${line}\n`),
    print: (line) => {
      if (!listening) proc.stdout.on("error", () => undefined);
      listening = true;
      return written(proc.stdout, `${line}\n`, (error) => (refusal ??= error));
    },
    outputError: () => refusal,
    // `wim mcp` owns stdout for the protocol, so diagnostics always go to stderr.
    err: (line) => void proc.stderr.write(`${line}\n`),
    prompt: (question) => ask(proc.stdin, () => createInterface({ input: proc.stdin, output: proc.stderr }), question, stop),
    // The question goes to stderr; what is typed is echoed nowhere (readline writes it to a sink).
    promptSecret: async (question) => {
      proc.stderr.write(question);
      const answer = await ask(proc.stdin, () => createInterface({ input: proc.stdin, output: new Writable({ write: (_chunk, _enc, done) => done() }), terminal: true }), "", stop);
      proc.stderr.write("\n");
      return answer;
    },
    startAgent: (passphrase) => spawnDetached([...machine.wim(), "signer", "serve"], passphrase),
    startApprovals: (mesh, log) => spawnDetached([...machine.wim(), "approvals", "serve", `--mesh=${mesh}`], "", undefined, log),
    programs: { platform: proc.platform, run: runProgram, wim: machine.wim(), trust: realToolTrust(proc.platform) },
    tools: execRunner(proc.platform),
    relaunch: inheritRelaunch(),
    signal: stop.signal,
    cwd: proc.cwd(),
    homedir: machine.homedir(),
    hostname: machine.hostname(),
    platform: proc.platform,
    uid: proc.getuid?.(),
    pid: proc.pid,
    now: Date.now,
    stdin: proc.stdin,
    stdout: proc.stdout,
    isTTY: proc.stdout.isTTY === true,
    inputIsTTY: proc.stdin.isTTY === true,
    fetch: globalThis.fetch,
    onUnexpected: (listener) => void unexpected.push(listener),
    // Orphaned children are re-parented, so a changed ppid means the parent died.
    parentGone: () => proc.ppid !== parent || !pidAlive(parent, machine.kill),
    ancestry: (levels) => ancestry({ ...realAncestryDeps(proc.platform), pid: proc.pid, ppid: proc.ppid }, levels),
    oneShotAbove: () => oneShotAbove({ ...realAncestryDeps(proc.platform), pid: proc.pid, ppid: proc.ppid }),
    signerChecks: realSignerChecks({ ...realAncestryDeps(proc.platform), pid: proc.pid, ppid: proc.ppid }, () => fstatSync(0).rdev),
  };
}
