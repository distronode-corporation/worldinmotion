// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// `wim codex panel-wake|panel-bridge|desktop-wake` (experimental; codexwake.ts, codexdesktop.ts):
// the words, the refusals and the real sockets, files and processes the commands use.

import { spawn as nodeSpawn } from "node:child_process";
import { promises as fs } from "node:fs";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import type { Readable, Writable } from "node:stream";
import type { Poll } from "@worldinmotion/protocol";
import { runProgram, type Run } from "./autostart.ts";
import { DEFAULT_CODEX, DESKTOP_NAME, desktopApp, desktopService, isThreadId, runDesktopWake } from "./codexdesktop.ts";
import { headlessChat, SANDBOXES, type HeadlessSettings, type Sandbox } from "./codexheadless.ts";
import { Backoff, Turns, connectCodex, controlSocket, DEFAULT_NAME, newestCodex, openSocket, panelBridge, panelUnits, runPanelWake, type Child, type CodexConnection, type WakerOptions } from "./codexwake.ts";
import { SetupError } from "./errors.ts";
import type { FsEnv } from "./fsx.ts";
import type { MeshFiles } from "./mesh.ts";
import { agentEnv } from "./secretout.ts";
import type { SessionFiles } from "./session.ts";

export const CODEX_USAGE = `wim codex panel-wake [--as <name>] [--once] | wim codex panel-wake units --launchd [server|wake] [--as <name>] (experimental)
  wim codex panel-wake [units --launchd [server|wake]] --mode headless|auto --cwd <dir> [--sandbox read-only|workspace-write] [--model <name>] [--effort <level>] [--as <name>] (experimental: answers with no panel open)
  wim codex panel-bridge [--codex <path>] -- <codex arguments> (experimental: the Codex panel's chatgpt.cliExecutable runs it)
  wim codex desktop-wake --thread <chat id> [--as <name>] [--codex <path>] [--once] | wim codex desktop-wake unit --launchd|--systemd --thread <chat id> [--as <name>] [--codex <path>] (experimental)`;

/** The session a `wim codex` command reads as, unless `--as` or WIM_NAME says otherwise. */
export const codexName = (action: string | undefined): string => (action === "desktop-wake" ? DESKTOP_NAME : DEFAULT_NAME);

export type CodexDeps = {
  env: Record<string, string | undefined>;
  homedir: string;
  /** The wim home (state directory). */
  wimHome: string;
  version: string;
  /** The words after `wim codex`. */
  positional: readonly string[];
  flags: ReadonlyMap<string, string | true>;
  /** The session name (`--as`, else WIM_NAME, else codexName), checked by the CLI. */
  name: () => string;
  mesh: () => Promise<MeshFiles>;
  /** Opens the CLI session `name`, lets the relay hand over its queue, and closes it. */
  drain: (name: string, poll?: Poll, turnEnded?: boolean, polled?: () => void) => Promise<SessionFiles>;
  /** Answers the messages and tasks with these ids as the CLI session `name`. */
  tell: (name: string, ids: readonly string[], text: string) => Promise<void>;
  fsEnv: FsEnv;
  /** What runs this wim: the launchd agents run it. */
  wim: readonly string[];
  stdin: Readable;
  stdout: Writable;
  out: (line: string) => void;
  err: (line: string) => void;
  now: () => number;
  signal: AbortSignal;
  /** The control socket, instead of the one under `$CODEX_HOME` (tests: a fake server's). */
  sock?: string;
  /** The app-server connection. */
  connect?: (sock: string) => Promise<CodexConnection>;
  /** Runs the real codex for the bridge. */
  spawn?: (file: string, args: readonly string[]) => Child;
  /** Runs the programs desktop-wake uses. */
  run?: Run;
};

const usage = (): never => {
  throw new SetupError(`usage: ${CODEX_USAGE.split("\n").map((l) => l.trim()).join(" | ")}`);
};

/** `$CODEX_HOME`, else `~/.codex`. */
const codexHome = (d: CodexDeps): string => d.env["CODEX_HOME"] || join(d.homedir, ".codex");

/** The flags of a headless chat, in the order the printed agent carries them. */
const HEADLESS_FLAGS = ["mode", "cwd", "sandbox", "model", "effort"] as const;

/** Whether `path` is `dir` or lies under it. */
const within = (path: string, dir: string): boolean => {
  const r = relative(dir, path);
  return r !== ".." && !/^\.\.[\\/]/.test(r) && !isAbsolute(r);
};

/** The headless chat's settings from the flags, checked; undefined in the default mode, which takes none of them. */
async function headlessSettings(d: CodexDeps): Promise<HeadlessSettings | undefined> {
  const [mode = "panel", dir, sandbox = "read-only", model, effort] = HEADLESS_FLAGS.map((f) => d.flags.get(f));
  if (mode !== "panel" && mode !== "headless" && mode !== "auto") throw new SetupError("--mode is panel, headless or auto");
  if (mode === "panel") {
    if (HEADLESS_FLAGS.some((f) => f !== "mode" && d.flags.has(f))) throw new SetupError("--cwd, --sandbox, --model and --effort are for --mode headless or auto: in the panel each chat keeps its own");
    return undefined;
  }
  if (typeof dir !== "string" || !isAbsolute(dir)) throw new SetupError(`--mode ${mode} needs --cwd <dir>, the full path of the directory Codex works in when nobody is there`);
  const cwd = await fs.realpath(dir).catch(() => undefined);
  if (cwd === undefined || !(await fs.stat(cwd)).isDirectory()) throw new SetupError(`--cwd ${dir} is not a directory`);
  if (typeof sandbox !== "string" || !Object.hasOwn(SANDBOXES, sandbox)) throw new SetupError("--sandbox is read-only or workspace-write: a chat with nobody at it never gets full access");
  if (sandbox === "workspace-write") {
    for (const kept of [d.homedir, d.wimHome, codexHome(d)]) {
      const real = await fs.realpath(kept).catch(() => kept);
      if (within(real, cwd)) throw new SetupError(`--sandbox workspace-write would let Codex change ${kept}, which is in ${dir}: choose a directory that does not hold it`);
    }
  }
  if (model !== undefined && (typeof model !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,63}$/.test(model))) throw new SetupError("--model takes a model's name");
  if (effort !== undefined && (typeof effort !== "string" || !/^[a-z]{1,16}$/.test(effort))) throw new SetupError("--effort takes a reasoning effort, as low, medium or high");
  return { auto: mode === "auto", cwd, sandbox: sandbox as Sandbox, ...(model === undefined ? {} : { model }), ...(effort === undefined ? {} : { effort }) };
}

/** Runs `wim codex ...`. */
export async function codexCommand(d: CodexDeps): Promise<number> {
  const [action, ...rest] = d.positional;
  if (action !== "panel-wake" && HEADLESS_FLAGS.some((f) => d.flags.has(f))) return usage();
  if (action === "desktop-wake") return desktopWake(d, rest);
  if ((action !== "panel-wake" && action !== "panel-bridge") || d.flags.has("thread") || d.flags.has("systemd")) return usage();
  if (action === "panel-bridge") return bridge(d, rest);
  notAnAgent(d, "the panel wake", "a launchd agent (wim codex panel-wake units --launchd)");
  if (rest[0] === "units") return units(d, rest.slice(1));
  if (rest.length > 0 || d.flags.has("launchd") || d.flags.has("codex")) return usage();
  const sock = d.sock ?? controlSocket(codexHome(d));
  const settings = await headlessSettings(d);
  const w = await waker(d);
  const place = { home: d.wimHome, sock, session: `${basename(w.mesh.dir)}/${w.name}`, env: d.fsEnv, now: d.now };
  const headless = settings === undefined ? {} : { headless: headlessChat(settings, place, (ids, text) => d.tell(w.name, ids, text)) };
  return runPanelWake({ ...w, ...headless, turns: new Turns(), sock, connect: d.connect ?? ((s) => connectCodex(s, d.version)) });
}

/** Refuses to start or print a waker in an agent's shell: which chat a message may wake is the person's choice. */
function notAnAgent(d: CodexDeps, what: string, service: string): void {
  // CODEX_HOME says where Codex keeps its state, not that Codex runs this shell.
  const { CODEX_HOME: _home, ...shell } = d.env;
  const agent = agentEnv(shell);
  if (agent !== undefined) throw new SetupError(`${agent} is set: an agent's shell does not start ${what}. Run it from your own terminal or ${service}`);
}

/** What both wakers are given. */
async function waker(d: CodexDeps): Promise<WakerOptions> {
  const name = d.name();
  return {
    name,
    backoff: new Backoff(),
    mesh: await d.mesh(),
    fsEnv: d.fsEnv,
    home: d.wimHome,
    codexConfig: join(codexHome(d), "config.toml"),
    drain: (poll, turnEnded, polled) => d.drain(name, poll, turnEnded, polled),
    now: d.now,
    delay: (ms, until) => wait(ms, until === undefined ? d.signal : AbortSignal.any([d.signal, until])),
    signal: d.signal,
    out: d.out,
    debug: d.env["WIM_DEBUG"] === "1",
    once: d.flags.get("once") === true,
  };
}

/** `wim codex desktop-wake`: runs the waker for the chat `--thread` names, or prints the service that does (`unit`). */
async function desktopWake(d: CodexDeps, rest: readonly string[]): Promise<number> {
  notAnAgent(d, "the desktop wake", "the service `wim codex desktop-wake unit` prints");
  const on = (f: string): boolean => d.flags.get(f) === true;
  const kind = on("launchd") ? "launchd" : "systemd";
  const unit = rest.length === 1 && rest[0] === "unit" && on("launchd") !== on("systemd") && !d.flags.has("once");
  if (!unit && (rest.length > 0 || d.flags.has("launchd") || d.flags.has("systemd"))) return usage();
  const thread = d.flags.get("thread");
  if (thread === undefined || thread === true) return usage();
  if (!isThreadId(thread)) throw new SetupError("--thread takes a chat's id, the 36 characters after `codex://threads/` in the link that Copy deeplink gives");
  // A service can be printed for the other system; the waker runs on this one.
  const platform = unit ? (kind === "launchd" ? "darwin" : "linux") : d.fsEnv.platform;
  const codex = d.flags.get("codex") ?? DEFAULT_CODEX[platform];
  if (codex === undefined) throw new SetupError("desktop-wake runs on macOS and Linux only");
  if (codex === true) return usage();
  const app = desktopApp(platform, codex, d.run ?? runProgram);
  if (!unit) return runDesktopWake({ ...(await waker(d)), thread, app });
  const home = d.env["CODEX_HOME"];
  const mesh = d.flags.get("mesh") ?? d.env["WIM_MESH"];
  d.out(desktopService({ kind, wim: d.wim, thread, codex, name: d.name(), wimHome: d.wimHome, userHome: d.homedir, ...(home ? { codexHome: home } : {}), ...(typeof mesh === "string" && mesh !== "" ? { mesh } : {}) }));
  return 0;
}

async function units(d: CodexDeps, rest: readonly string[]): Promise<number> {
  const only = rest[0];
  if (d.flags.get("launchd") !== true || rest.length > 1 || (only !== undefined && only !== "server" && only !== "wake") || d.flags.has("once") || d.flags.has("codex")) return usage();
  const settings = await headlessSettings(d);
  const args = settings === undefined ? [] : HEADLESS_FLAGS.flatMap((f) => (d.flags.has(f) ? [`--${f}`, f === "cwd" ? settings.cwd : String(d.flags.get(f))] : []));
  const path = [...new Set([dirname(d.wim[0]!), "/usr/local/bin", "/opt/homebrew/bin", "/usr/bin", "/bin"])].join(":");
  const home = d.env["CODEX_HOME"];
  const mesh = d.flags.get("mesh");
  const meshId = typeof mesh === "string" ? mesh : d.env["WIM_MESH"];
  d.out(
    panelUnits({
      wim: d.wim,
      wimHome: d.wimHome,
      userHome: d.homedir,
      name: d.name(),
      path,
      args,
      ...(home ? { codexHome: home } : {}),
      ...(meshId ? { mesh: meshId } : {}),
      ...(only === undefined ? {} : { only }),
    }),
  );
  return 0;
}

function bridge(d: CodexDeps, args: readonly string[]): Promise<number> {
  if (d.flags.has("once") || d.flags.has("launchd") || d.flags.has("as")) return usage();
  const named = d.flags.get("codex");
  if (named === true) return usage();
  return panelBridge({
    args,
    sock: d.sock ?? controlSocket(codexHome(d)),
    codex: async () => named ?? (await newestCodex(join(d.homedir, ".vscode", "extensions"))),
    spawn: d.spawn ?? ((file, args) => runChild(file, args, d.err)),
    open: openSocket,
    stdin: d.stdin,
    stdout: d.stdout,
    err: d.err,
    signal: d.signal,
  });
}

/**
 * The real codex with this process's stdio; its exit code (1 when it could not start, which `err`
 * says, or when a signal ended it).
 */
export function runChild(file: string, args: readonly string[], err: (line: string) => void, spawn: typeof nodeSpawn = nodeSpawn): Child {
  const child = spawn(file, [...args], { stdio: "inherit" });
  const exited = new Promise<number>((resolve) => {
    child.once("error", (error) => {
      err(`wim codex panel-bridge: cannot run ${file}: ${error.message}`);
      resolve(1);
    });
    child.once("exit", (code) => resolve(code ?? 1));
  });
  return { exited, kill: () => void child.kill("SIGTERM") };
}

/** A timer the signal ends early. */
export function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    if (signal.aborted) return done();
    signal.addEventListener("abort", done, { once: true });
  });
}
