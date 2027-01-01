// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// Runs `wim events --json` as a child process: splits its stdout into lines, parses them, matches
// responses to requests by id, and restarts it with backoff when it exits. No `vscode` import.

import { spawn as nodeSpawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, posix, win32 } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { NAME_RE } from "./display.ts";
import { windowsHoldOpen } from "./nightwatch/winhold.ts";
import { parseLine, type WimEvent } from "./protocol.ts";

/** The parts of a ChildProcess this module uses. */
export interface Child {
  stdin: { write(chunk: string): boolean; end(): void; on(ev: "error", fn: (err: Error) => void): unknown } | null;
  stdout: { on(ev: "data", fn: (chunk: Buffer) => void): unknown } | null;
  stderr: { on(ev: "data", fn: (chunk: Buffer) => void): unknown } | null;
  /** After the process exited, once stdout and stderr are closed too: all output has been read. */
  on(ev: "close", fn: (code: number | null, signal: string | null) => void): unknown;
  on(ev: "error", fn: (err: Error) => void): unknown;
  kill(signal?: NodeJS.Signals): boolean;
  /** Undefined until it started (and when it could not). */
  pid?: number | undefined;
}

/** `detached` starts it in a process group of its own (POSIX), so its whole tree can be signalled. */
export type SpawnFn = (cmd: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv; stdio: ["pipe", "pipe", "pipe"]; windowsHide: true; detached?: boolean }) => Child;

/** `cwd` matters: the client publishes its working directory (and that folder's git branch) on its card. */
export type Command = { cmd: string; args: string[]; env: NodeJS.ProcessEnv; cwd: string };

export type Timers = {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
};

export type ProcessOptions = {
  /** Called at every (re)start, so a settings change applies to the next process. */
  command(): Command;
  onEvent(ev: WimEvent): void;
  /** `starting` before each spawn; `exited` when the process ends, with why. */
  onState(state: "starting" | "exited", detail?: string): void;
  log(line: string): void;
  spawn?: SpawnFn;
  timers?: Timers;
  now?: () => number;
  /** The longest stdout or stderr line kept; MAX_LINE unless a test sets it. */
  maxLine?: number;
};

export class RequestError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** Waits between restarts; back to the start once a process has stayed up for STABLE_MS. */
export const BACKOFF_MS = [1000, 2000, 5000, 10_000, 30_000];
export const STABLE_MS = 60_000;
export const REQUEST_TIMEOUT_MS = 15_000;
/** A longer line than this is dropped: a `history` answer of 500 messages stays well under it. */
export const MAX_LINE = 64 * 1024 * 1024;

/** Splits a byte stream into lines, holding a partial line between chunks. */
export class LineSplitter {
  private readonly decoder = new StringDecoder("utf8");
  private buffer = "";
  private dropping = false;

  private readonly onLine: (line: string) => void;
  private readonly onDrop: () => void;
  private readonly max: number;

  constructor(onLine: (line: string) => void, onDrop: () => void, max = MAX_LINE) {
    this.onLine = onLine;
    this.onDrop = onDrop;
    this.max = max;
  }

  push(chunk: Buffer): void {
    const parts = (this.buffer + this.decoder.write(chunk)).split("\n");
    this.buffer = parts.pop()!;
    for (const part of parts) {
      if (this.dropping) this.dropping = false;
      else this.emit(part);
    }
    if (this.buffer.length > this.max) {
      if (!this.dropping) this.onDrop();
      this.dropping = true;
      this.buffer = "";
    }
  }

  private emit(part: string): void {
    const line = part.endsWith("\r") ? part.slice(0, -1) : part;
    if (line.trim() !== "") this.onLine(line);
  }
}

type Pending = { resolve(result: unknown): void; reject(err: RequestError): void; timer: unknown };

const realTimers: Timers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

export class EventsProcess {
  private child: Child | undefined;
  private stopped = true;
  private attempt = 0;
  private startedAt = 0;
  private restartTimer: unknown;
  private nextId = 1;
  private readonly pending = new Map<string, Pending>();
  private readonly spawnFn: SpawnFn;
  private readonly timers: Timers;
  private readonly now: () => number;
  private readonly maxLine: number;

  private readonly opts: ProcessOptions;

  constructor(opts: ProcessOptions) {
    this.opts = opts;
    this.spawnFn = opts.spawn ?? (nodeSpawn as unknown as SpawnFn);
    this.timers = opts.timers ?? realTimers;
    this.now = opts.now ?? Date.now;
    this.maxLine = opts.maxLine ?? MAX_LINE;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.attempt = 0;
    this.spawn();
  }

  /** Stops the process and does not restart it. */
  stop(): void {
    this.stopped = true;
    this.timers.clearTimeout(this.restartTimer);
    this.restartTimer = undefined;
    this.kill();
  }

  /** Stops and starts again now, as after a settings change. */
  restart(): void {
    this.stop();
    this.start();
  }

  private kill(): void {
    const child = this.child;
    this.child = undefined;
    this.failPending("closed", "the wim events process stopped");
    if (child === undefined) return;
    child.stdin?.end();
    child.kill();
  }

  private spawn(): void {
    this.opts.onState("starting");
    let cmd: Command;
    let child: Child;
    try {
      cmd = this.opts.command();
      this.opts.log(`starting ${cmd.cmd} ${cmd.args.join(" ")}`);
      // Node reports most spawn failures as an `error` event, but a few (bad arguments) throw.
      child = this.spawnFn(cmd.cmd, cmd.args, { cwd: cmd.cwd, env: cmd.env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    } catch (e) {
      this.exited(undefined, (e as Error).message);
      return;
    }
    this.child = child;
    this.startedAt = this.now();
    const out = new LineSplitter(
      (line) => this.line(line),
      () => this.opts.log(`dropped a stdout line longer than ${this.maxLine} bytes`),
      this.maxLine,
    );
    // The client's last stderr line is usually why it exited ("run `wim init` first").
    let lastErr = "";
    const err = new LineSplitter(
      (line) => {
        lastErr = line;
        this.opts.log(line);
      },
      () => this.opts.log("dropped a long stderr line"),
      this.maxLine,
    );
    child.stdout!.on("data", (chunk) => {
      if (this.child === child) out.push(chunk);
    });
    child.stderr!.on("data", (chunk) => {
      if (this.child === child) err.push(chunk);
    });
    child.stdin!.on("error", (e) => this.opts.log(`stdin: ${e.message}`));
    child.on("error", (e) => {
      this.opts.log(`could not run ${cmd.cmd}: ${e.message}`);
      this.exited(child, e.message);
    });
    // `close`, not `exit`: the last lines (a `created`, say) may still be in the pipe at `exit`,
    // and nothing is read from a child once it is finished with.
    child.on("close", (code, signal) => {
      const why = signal === null ? `exited with code ${code}` : `stopped by ${signal}`;
      this.exited(child, lastErr === "" ? why : `${why}: ${lastErr}`);
    });
  }

  /** The child ended (or never started); `child` undefined means the command could not be built. */
  private exited(child: Child | undefined, detail: string): void {
    if (child !== undefined && this.child !== child) return;
    this.child = undefined;
    this.failPending("closed", `the wim events process ${detail}`);
    this.opts.log(`wim events ${detail}`);
    this.opts.onState("exited", detail);
    // No `stopped` check is needed: stop() detaches the child first, so its exit returns above.
    if (child !== undefined && this.now() - this.startedAt >= STABLE_MS) this.attempt = 0;
    const wait = BACKOFF_MS[Math.min(this.attempt, BACKOFF_MS.length - 1)]!;
    this.attempt += 1;
    this.opts.log(`restarting in ${wait / 1000} s`);
    this.restartTimer = this.timers.setTimeout(() => {
      this.restartTimer = undefined;
      this.spawn();
    }, wait);
  }

  private line(line: string): void {
    const parsed = parseLine(line);
    switch (parsed.kind) {
      case "event":
        this.opts.onEvent(parsed.event);
        return;
      case "response": {
        const r = parsed.response;
        const p = this.pending.get(r.id);
        if (p === undefined) {
          this.opts.log(`a response to no pending request (${JSON.stringify(r.id)})`);
          return;
        }
        this.pending.delete(r.id);
        this.timers.clearTimeout(p.timer);
        if (r.ok) p.resolve(r.result);
        else p.reject(new RequestError(r.error.code, r.error.message));
        return;
      }
      case "ignored":
        return;
      case "invalid":
        this.opts.log(`ignored a line from wim events: ${parsed.reason}`);
    }
  }

  private failPending(code: string, message: string): void {
    for (const [id, p] of this.pending) {
      this.pending.delete(id);
      this.timers.clearTimeout(p.timer);
      p.reject(new RequestError(code, message));
    }
  }

  /** Sends one request; resolves with its `result`, or rejects with a RequestError. */
  request(op: string, args: Record<string, unknown> = {}, timeoutMs = REQUEST_TIMEOUT_MS): Promise<unknown> {
    const child = this.child;
    if (child === undefined) return Promise.reject(new RequestError("closed", "the wim events process is not running"));
    const id = `r${this.nextId++}`;
    return new Promise((resolve, reject) => {
      const timer = this.timers.setTimeout(() => {
        this.pending.delete(id);
        reject(new RequestError("timeout", `no answer to ${op} within ${timeoutMs / 1000} s`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      child.stdin!.write(`${JSON.stringify({ v: 1, id, op, args })}\n`);
    });
  }
}

/**
 * What runs the client: the bundled one, or `wimPath` (see clientCommand). `telemetry` is VS Code's
 * own switch (`vscode.env.isTelemetryEnabled`): while it is off, the client is told to send no
 * crash report (WIM_NO_CRASH_REPORTS) whatever `wim crash-reports` says.
 */
/**
 * `platform` is this machine's (`process.platform`): only on Windows is a `wim.cmd` wimPath npm's
 * shim. `exists` (fs.existsSync unless a test gives its own) is how that shim, and the script it
 * wraps, are found. `home` (os.homedir() unless a test gives its own) is where a relative wimPath
 * is resolved from.
 */
type ClientOptions = { extensionPath: string; wimPath: string; execPath: string; env: NodeJS.ProcessEnv; telemetry: boolean; platform: NodeJS.Platform; exists?: (path: string) => boolean; home?: string };

/** Where npm's global install puts the script its `wim.cmd` shim runs, beside the shim. */
export const NPM_SHIM_SCRIPT = ["node_modules", "worldinmotion", "wim.mjs"] as const;

/** The folders of Windows' Path (its variable names are case-insensitive), without the relative ones. */
function pathFolders(env: NodeJS.ProcessEnv): string[] {
  const value = Object.entries(env).find(([k]) => k.toUpperCase() === "PATH")?.[1] ?? "";
  return value
    .split(";")
    .map((d) => d.trim().replace(/^"(.*)"$/, "$1"))
    .filter((d) => win32.isAbsolute(d));
}

/**
 * The wimPath setting as a path that means the same in every folder. A relative path, or a script's bare name, is
 * read from the home directory. A bare program name is left to PATH, except on Windows:
 * there it is the first match in an absolute Path folder,
 * or, without one, a file of the home directory.
 */
function wimPathOf(o: ClientOptions): string {
  const set = o.wimPath.trim();
  if (set === "") return "";
  const windows = o.platform === "win32";
  const bare = !(windows ? /[\\/:]/ : /\//).test(set) && !/\.[cm]?js$/i.test(set);
  if ((bare && !windows) || (windows ? win32 : posix).isAbsolute(set)) return set;
  const exists = o.exists ?? existsSync;
  const names = /\.[^.]+$/.test(set) ? [set] : [`${set}.com`, `${set}.exe`];
  const found = bare ? pathFolders(o.env).flatMap((d) => names.map((n) => win32.join(d, n))).find((p) => readable(exists, p)) : undefined;
  return found ?? (windows ? win32 : posix).resolve(o.home ?? homedir(), set);
}

/**
 * On Windows, the script npm's `wim.cmd` shim at `path` wraps, when it is there; anything else
 * (another platform, another batch file name, no script beside it) is `path` unchanged.
 */
function npmShimScript(o: ClientOptions, path: string): string {
  if (o.platform !== "win32" || win32.basename(path).toLowerCase() !== "wim.cmd") return path;
  const wrapped = win32.join(win32.dirname(path), ...NPM_SHIM_SCRIPT);
  return (o.exists ?? existsSync)(wrapped) ? wrapped : path;
}

/** The variable that keeps the client's crash reports off, set while VS Code's telemetry is off. */
const NO_CRASH_REPORTS = { WIM_NO_CRASH_REPORTS: "1" } as const;

/**
 * A command line of the client: the bundled client on VS Code's own Node (Electron run as Node),
 * or `wimPath` instead. A `.mjs`, `.cjs` or `.js` path also runs on VS Code's Node; anything else
 * runs as an executable, without a shell. On Windows, npm's `wim.cmd` shim (which Node cannot
 * start without a shell) runs the script it wraps, found beside it, on VS Code's Node like any
 * other script (npmShimScript); any other batch file, or a shim without that script, is kept,
 * and whatever starts it says why it cannot.
 */
function wimInvocation(o: ClientOptions, rest: string[]): { cmd: string; args: string[]; env: NodeJS.ProcessEnv; script: boolean } {
  const env: NodeJS.ProcessEnv = { ...o.env, ...(o.telemetry ? {} : NO_CRASH_REPORTS) };
  delete env.ELECTRON_RUN_AS_NODE;
  const path = npmShimScript(o, wimPathOf(o));
  if (path !== "" && !/\.[cm]?js$/i.test(path)) return { cmd: path, args: rest, env, script: false };
  const script = path === "" ? join(o.extensionPath, "dist", "wim.mjs") : path;
  return { cmd: o.execPath, args: [script, ...rest], env: { ...env, ELECTRON_RUN_AS_NODE: "1" }, script: true };
}

/** The command for `wim events`. */
export function clientCommand(o: ClientOptions & { sessionName: string; cwd: string }): Command {
  if (!NAME_RE.test(o.sessionName)) {
    throw new Error(`worldinmotion.sessionName must be lowercase letters, digits and hyphens (up to 32), not ${JSON.stringify(o.sessionName)}`);
  }
  const { cmd, args, env } = wimInvocation(o, ["events", "--json", "--as", o.sessionName]);
  return { cmd, args, env, cwd: o.cwd };
}

/** The command for the self-test: `wim test --json` (the sandbox), with the same client as `wim events`. */
export function selfTestCommand(o: ClientOptions & { cwd: string }): Command {
  const { cmd, args, env } = wimInvocation(o, ["test", "--json"]);
  return { cmd, args, env, cwd: o.cwd };
}

/**
 * The integrated terminal that starts the signer (`wim signer start`, or `unlock` when it is
 * locked) with the same client as `wim events`. The person types the passphrase there, in a
 * terminal they opened by running the command, not in one an agent drives. The terminal adds its
 * `env` to VS Code's own, so only Electron's run-as-Node switch is set (or cleared).
 */
export function signerTerminal(o: TerminalOptions & { locked: boolean }): TerminalSpec {
  return clientTerminal(o, "worldinmotion signer", ["signer", o.locked ? "unlock" : "start"]);
}

/** What `vscode.window.createTerminal` is given. */
export type TerminalSpec = { name: string; shellPath: string; shellArgs: string[]; env: Record<string, string | null>; cwd: string };

/**
 * The integrated terminal for `wim crash-reports on` or `off`, with the same client as `wim
 * events`. Turning them on is the person's answer, typed in a terminal they opened by running the
 * command; the client shows what a report holds and asks first.
 */
export function crashReportsTerminal(o: TerminalOptions & { on: boolean }): TerminalSpec {
  return clientTerminal(o, "worldinmotion crash reports", ["crash-reports", o.on ? "on" : "off"]);
}

/** The integrated terminal for a person's `wim board` command (share, slots), which asks there before it changes anything it shares. */
export function boardTerminal(o: TerminalOptions & { args: string[] }): TerminalSpec {
  return clientTerminal(o, "worldinmotion board", ["board", ...o.args]);
}

/**
 * The integrated terminal for `wim recovery show --wait`, with the same client as `wim events`: a
 * new mesh's recovery code appears there, and only there, in a terminal the person opened by
 * clicking, never in a view, notification or output channel. `--wait` keeps it on screen until
 * the person presses Enter, since VS Code closes the terminal when its command ends.
 */
export function recoveryTerminal(o: TerminalOptions): TerminalSpec {
  return clientTerminal(o, "worldinmotion recovery code", ["recovery", "show", "--wait"]);
}

/** The command for `wim night-watch <rest>` (status, check, preflight), with the same client as `wim events`. */
export function nightWatchCommand(o: ClientOptions & { cwd: string }, rest: string[]): Command {
  const { cmd, args, env } = wimInvocation(o, ["night-watch", ...rest]);
  return { cmd, args, env, cwd: o.cwd };
}

/**
 * The integrated terminal for a person-only `wim night-watch` action (enable, disable, a test
 * call or SMS, a decision), with the same client as `wim events`. The client decides there, at
 * the person's own terminal, whether the action is the person's. VS Code closes a terminal as
 * soon as its process exits, so it runs under a wrapper that prints the exit code and waits for
 * Enter: `/bin/sh` with HOLD_OPEN, or on Windows PowerShell with a fixed script that gets the
 * command only through an environment variable (nightwatch/winhold.ts; it throws
 * WindowsArgRefused for an argument Windows cannot carry exactly). On Windows a script runs on
 * node.exe, as in every terminal a person types into (clientTerminal; NodeNotFound without one).
 */
export function nightWatchTerminal(o: TerminalOptions, name: string, rest: string[]): TerminalSpec {
  const t = clientTerminal(o, name, ["night-watch", ...rest]);
  if (o.platform === "win32") {
    const w = windowsHoldOpen(t.shellPath, t.shellArgs, o.env["SystemRoot"]);
    return { ...t, shellPath: w.shellPath, shellArgs: w.shellArgs, env: { ...t.env, ...w.env } };
  }
  return { ...t, shellPath: "/bin/sh", shellArgs: ["-c", HOLD_OPEN, "wim", t.shellPath, ...t.shellArgs] };
}

/** Runs its arguments, then keeps the terminal open until Enter, exiting with their code. */
export const HOLD_OPEN = '"$@"; s=$?; printf "\\n[exit code %s] Press Enter to close this terminal." "$s"; read -r _; exit "$s"';

/**
 * What a terminal also needs: `platform` is this machine's (`process.platform`), `nodePath` the
 * worldinmotion.nodePath setting, and `exists` (isFile unless a test gives its own) how a node.exe
 * is found.
 */
type TerminalOptions = ClientOptions & { cwd: string; platform: NodeJS.Platform; nodePath: string; exists?: (path: string) => boolean };

/** Whether `path` is a file: a folder named node.exe is not one to run. */
const isFile = (path: string): boolean => statSync(path, { throwIfNoEntry: false })?.isFile() === true;

/** No node.exe to run a person's terminal on, on Windows; its message says what to do. */
export class NodeNotFound extends Error {}

/**
 * The node.exe a person's terminal runs the client on, on Windows: worldinmotion.nodePath when it
 * is set, else the first node.exe in an absolute Path folder (Windows spells it Path, and its
 * variable names are case-insensitive). Code.exe as Node is no stand-in: Windows starts it, a GUI
 * program, with no standard input, so the client's person check refuses every answer typed there
 * (#328). With no node.exe this throws NodeNotFound rather than open a terminal that cannot work.
 * A Path folder this account may not read (EACCES, EPERM) is passed over, as Windows itself
 * passes it over; any other error looking there, or any error on a set nodePath, is thrown as is.
 */
function windowsNode(o: TerminalOptions): string {
  const exists = o.exists ?? isFile;
  const why = "Windows gives VS Code's own runtime (Code.exe) no keyboard input, so this step runs wim on Node.js instead.";
  const set = o.nodePath.trim();
  if (set !== "") {
    if (exists(set)) return set;
    throw new NodeNotFound(`${why} worldinmotion.nodePath is "${set}", which is not a file: point it at node.exe, or clear it to use the node.exe on Path.`);
  }
  const found = pathFolders(o.env)
    .map((d) => win32.join(d, "node.exe"))
    .find((p) => readable(exists, p));
  if (found !== undefined) return found;
  throw new NodeNotFound(`${why} No node.exe was found on Path: install Node.js 22.18 or later, or set worldinmotion.nodePath to its node.exe, then try again.`);
}

/** Whether `path` exists, false when this account may not look (EACCES, EPERM). */
function readable(exists: (path: string) => boolean, path: string): boolean {
  try {
    return exists(path);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "EACCES" || code === "EPERM") return false;
    throw e;
  }
}

/**
 * A terminal running the client with `rest`, where a person types; its `env` is added to VS
 * Code's own. A script runs on VS Code's Node, except on Windows, where it runs on node.exe
 * (windowsNode) with Electron's switch cleared.
 */
function clientTerminal(o: TerminalOptions, name: string, rest: string[]): TerminalSpec {
  const run = wimInvocation(o, rest);
  const onNode = run.script && o.platform === "win32";
  return {
    name,
    shellPath: onNode ? windowsNode(o) : run.cmd,
    shellArgs: run.args,
    env: { ELECTRON_RUN_AS_NODE: run.script && !onNode ? "1" : null, ...(o.telemetry ? {} : NO_CRASH_REPORTS) },
    cwd: o.cwd,
  };
}

/**
 * The client's working directory: the window's first workspace folder when it is on this
 * machine, else the home directory. A remote folder (a non-file URI) is not a path here, and
 * the process VS Code itself was started from says nothing about this window.
 */
export function clientCwd(folders: readonly { scheme: string; fsPath: string }[] | undefined, home: string): string {
  const first = folders?.[0];
  return first?.scheme === "file" ? first.fsPath : home;
}
