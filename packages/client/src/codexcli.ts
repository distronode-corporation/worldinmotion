// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// `wim codex panel-wake|panel-bridge|desktop-wake` (experimental; codexwake.ts, codexdesktop.ts):
// the words, the refusals and the real sockets, files and processes the commands use.

import { spawn as nodeSpawn } from "node:child_process";
import { promises as fs } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import type { Poll } from "@worldinmotion/protocol";
import { runProgram, type Run } from "./autostart.ts";
import { DEFAULT_CODEX, DESKTOP_NAME, desktopApp, desktopService, isThreadId, runDesktopWake } from "./codexdesktop.ts";
import { findWim, headlessChat, HEADLESS_NAME, headlessRules, HEADLESS_UNITS, headlessUnits, same, type HeadlessUnit } from "./codexheadless.ts";
import { Backoff, Turns, connectCodex, controlSocket, DEFAULT_NAME, newestCodex, openSocket, panelBridge, panelUnits, runPanelWake, type Child, type CodexConnection, type WakerOptions } from "./codexwake.ts";
import { SetupError } from "./errors.ts";
import type { FsEnv } from "./fsx.ts";
import type { MeshFiles } from "./mesh.ts";
import { agentEnv } from "./secretout.ts";
import type { SessionFiles } from "./session.ts";

export const CODEX_USAGE = `wim codex panel-wake [--as <name>] [--once] | wim codex panel-wake units --launchd [server|wake] [--as <name>] (experimental)
  wim codex panel-wake --mode headless --codex-home <dir> --cwd <dir> [--as <name>] [--once] | wim codex panel-wake units --launchd [config|rules|server|wake] --mode headless --codex-home <dir> --cwd <dir> [--as <name>] [--codex <path>] (experimental: answers with no panel open)
  wim codex panel-bridge [--codex <path>] -- <codex arguments> (experimental: the Codex panel's chatgpt.cliExecutable runs it)
  wim codex desktop-wake --thread <chat id> [--as <name>] [--codex <path>] [--once] | wim codex desktop-wake unit --launchd|--systemd --thread <chat id> [--as <name>] [--codex <path>] (experimental)`;

/** The session a `wim codex` command reads as, unless `--as` or WIM_NAME says otherwise. */
export const codexName = (action: string | undefined, mode?: string | true): string => (action === "desktop-wake" ? DESKTOP_NAME : mode === undefined ? DEFAULT_NAME : HEADLESS_NAME);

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

/** The flags of the headless chat. */
const HEADLESS_FLAGS = ["mode", "codex-home", "cwd"];

/** The directory a flag names, by its real path. */
async function directory(d: CodexDeps, name: string, what: string): Promise<string> {
  const dir = d.flags.get(name);
  if (typeof dir !== "string" || !isAbsolute(dir)) throw new SetupError(`--mode headless needs --${name} <dir>, the full path of ${what}`);
  const real = await fs.realpath(dir).catch(() => undefined);
  if (real === undefined || !(await fs.stat(real)).isDirectory()) throw new SetupError(`--${name} ${dir} is not a directory`);
  return real;
}

type HeadlessSetup = { home: string; cwd: string; theirs: string[]; wim: string; mesh: MeshFiles; rules: string };

/** What the headless chat runs with, from the flags, checked. */
async function headlessSetup(d: CodexDeps): Promise<HeadlessSetup> {
  if (d.flags.get("mode") !== "headless") throw new SetupError("--mode takes headless (leave it out to wake the Codex panel); --codex-home and --cwd go with it");
  const home = await directory(d, "codex-home", "a Codex home made for this chat only");
  // Its rules let commands run with nobody there, and its chats are wim's: neither may touch the person's.
  const theirs = [...new Set([join(d.homedir, ".codex"), codexHome(d)])];
  for (const own of theirs) if (await same(home, own)) throw new SetupError(`--codex-home ${home} is your own Codex home: the headless chat needs another one (docs/peers.md, answering with no panel open)`);
  const cwd = await directory(d, "cwd", "the directory Codex works in");
  const wim = await findWim(d.env["PATH"]);
  if (wim === undefined) throw new SetupError("there is no wim on the PATH: Codex runs it by that name, and its rules name the file");
  const mesh = await d.mesh();
  return { home, cwd, theirs, wim, mesh, rules: headlessRules(wim, d.name(), basename(mesh.dir)) };
}

/** Runs `wim codex ...`. */
export async function codexCommand(d: CodexDeps): Promise<number> {
  const [action, ...rest] = d.positional;
  const headless = HEADLESS_FLAGS.some((f) => d.flags.has(f));
  if (headless && action !== "panel-wake") return usage();
  if (action === "desktop-wake") return desktopWake(d, rest);
  if ((action !== "panel-wake" && action !== "panel-bridge") || d.flags.has("thread") || d.flags.has("systemd")) return usage();
  if (action === "panel-bridge") return bridge(d, rest);
  notAnAgent(d, "the panel wake", "a launchd agent (wim codex panel-wake units --launchd)");
  if (rest[0] === "units") return (headless ? unattendedUnits : units)(d, rest.slice(1));
  if (rest.length > 0 || d.flags.has("launchd") || d.flags.has("codex")) return usage();
  const setup = headless ? await headlessSetup(d) : undefined;
  const home = setup?.home ?? codexHome(d);
  const sock = d.sock ?? controlSocket(home);
  const w = await waker(d, home, setup?.mesh);
  const chat = setup === undefined ? {} : { headless: headlessChat({ ...setup, session: `${basename(w.mesh.dir)}/${w.name}`, owner: join(w.mesh.dir, `codex-headless-${w.name}.json`), env: d.fsEnv, now: d.now }, (ids, text) => d.tell(w.name, ids, text)) };
  return runPanelWake({ ...w, ...chat, turns: new Turns(), sock, connect: d.connect ?? ((s) => connectCodex(s, d.version)) });
}

/** Refuses to start or print a waker in an agent's shell: which chat a message may wake is the person's choice. */
function notAnAgent(d: CodexDeps, what: string, service: string): void {
  // CODEX_HOME says where Codex keeps its state, not that Codex runs this shell.
  const { CODEX_HOME: _home, ...shell } = d.env;
  const agent = agentEnv(shell);
  if (agent !== undefined) throw new SetupError(`${agent} is set: an agent's shell does not start ${what}. Run it from your own terminal or ${service}`);
}

/** What every waker is given: `home` is the Codex home it reads. */
async function waker(d: CodexDeps, home: string, mesh?: MeshFiles): Promise<WakerOptions> {
  const name = d.name();
  return {
    name,
    backoff: new Backoff(),
    mesh: mesh ?? (await d.mesh()),
    fsEnv: d.fsEnv,
    home: d.wimHome,
    codexConfig: join(home, "config.toml"),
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
  if (!unit) return runDesktopWake({ ...(await waker(d, codexHome(d))), thread, app });
  const home = d.env["CODEX_HOME"];
  const mesh = d.flags.get("mesh") ?? d.env["WIM_MESH"];
  d.out(desktopService({ kind, wim: d.wim, thread, codex, name: d.name(), wimHome: d.wimHome, userHome: d.homedir, ...(home ? { codexHome: home } : {}), ...(typeof mesh === "string" && mesh !== "" ? { mesh } : {}) }));
  return 0;
}

/** The PATH of the printed agents, `first` before anything else. */
const servicePath = (d: CodexDeps, ...first: string[]): string => [...new Set([...first, dirname(d.wim[0]!), "/usr/local/bin", "/opt/homebrew/bin", "/usr/bin", "/bin"])].join(":");

/** `units` with `--mode headless`: the Codex home's two files and the two agents. */
async function unattendedUnits(d: CodexDeps, rest: readonly string[]): Promise<number> {
  const only = rest[0] as HeadlessUnit | undefined;
  const codex = d.flags.get("codex");
  if (d.flags.get("launchd") !== true || rest.length > 1 || (only !== undefined && !HEADLESS_UNITS.includes(only)) || d.flags.has("once") || codex === true) return usage();
  const s = await headlessSetup(d);
  // The wim the rules name comes first, so it is also the one Codex's shell and the waker find.
  d.out(headlessUnits({ ...s, wim: d.wim, wimHome: d.wimHome, userHome: d.homedir, name: d.name(), mesh: basename(s.mesh.dir), path: servicePath(d, dirname(s.wim)), ...(codex === undefined ? {} : { codex }) }, only));
  return 0;
}

function units(d: CodexDeps, rest: readonly string[]): number {
  const only = rest[0];
  if (d.flags.get("launchd") !== true || rest.length > 1 || (only !== undefined && only !== "server" && only !== "wake") || d.flags.has("once") || d.flags.has("codex")) return usage();
  const path = servicePath(d);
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
