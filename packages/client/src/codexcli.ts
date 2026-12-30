// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// `wim codex panel-wake|panel-bridge` (experimental; codexwake.ts): the words, the refusals and
// the real sockets, files and processes the two commands use.

import { spawn as nodeSpawn } from "node:child_process";
import { dirname, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import type { Poll } from "@worldinmotion/protocol";
import { Backoff, Turns, connectCodex, controlSocket, DEFAULT_NAME, newestCodex, openSocket, panelBridge, panelUnits, runPanelWake, type Child, type CodexConnection } from "./codexwake.ts";
import { desktopSocket, desktopUnit } from "./codexdesktop.ts";
import { SetupError } from "./errors.ts";
import type { FsEnv } from "./fsx.ts";
import type { MeshFiles } from "./mesh.ts";
import { agentEnv } from "./secretout.ts";
import type { SessionFiles } from "./session.ts";

export const CODEX_USAGE = `wim codex panel-wake [--as <name>] [--once] | wim codex panel-wake units --launchd [server|wake] [--as <name>] (experimental)
  wim codex panel-bridge [--codex <path>] -- <codex arguments> (experimental: the Codex panel's chatgpt.cliExecutable runs it)
  wim codex desktop-wake [--as <name>] [--once] | wim codex desktop-wake units --systemd server|wake [--codex <path>] [--as <name>] (experimental)`;

export { DEFAULT_NAME };

export type CodexDeps = {
  env: Record<string, string | undefined>;
  homedir: string;
  /** The wim home (state directory). */
  wimHome: string;
  version: string;
  /** The words after `wim codex`. */
  positional: readonly string[];
  flags: ReadonlyMap<string, string | true>;
  /** The session name (`--as`, else WIM_NAME, else codex-panel), checked by the CLI. */
  name: () => string;
  mesh: () => Promise<MeshFiles>;
  /** Opens the CLI session `name`, lets the relay hand over its queue, and closes it. */
  drain: (name: string, poll?: Poll, turnEnded?: boolean, polled?: () => void) => Promise<SessionFiles>;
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
};

const usage = (): never => {
  throw new SetupError(`usage: ${CODEX_USAGE.split("\n").map((l) => l.trim()).join(" | ")}`);
};

/** `$CODEX_HOME`, else `~/.codex`. */
const codexHome = (d: CodexDeps): string => d.env["CODEX_HOME"] || join(d.homedir, ".codex");

/** Runs `wim codex ...`. */
export async function codexCommand(d: CodexDeps): Promise<number> {
  const [action, ...rest] = d.positional;
  const desktop = action === "desktop-wake";
  if (!desktop && (d.flags.has("systemd") || (action !== "panel-wake" && action !== "panel-bridge"))) return usage();
  if (action === "panel-bridge") return bridge(d, rest);
  // CODEX_HOME says where Codex keeps its state, not that Codex runs this shell.
  const { CODEX_HOME: _home, ...shell } = d.env;
  const agent = agentEnv(shell);
  if (desktop && agent !== undefined) throw new SetupError(`${agent} is set: run desktop-wake from your own terminal or a systemd user service`);
  if (agent !== undefined) throw new SetupError(`${agent} is set: an agent's shell does not start the panel wake. Run it from your own terminal or a launchd agent (wim codex panel-wake units --launchd)`);
  if (desktop && d.flags.has("launchd")) return usage();
  if (rest[0] === "units") return desktop ? linuxUnit(d, rest.slice(1)) : units(d, rest.slice(1));
  if (d.flags.has("systemd")) return usage();
  if (rest.length > 0 || d.flags.has("launchd") || d.flags.has("codex")) return usage();
  const name = d.name();
  const sock = d.sock ?? (desktop ? desktopSocket(d.env["XDG_RUNTIME_DIR"]) : controlSocket(codexHome(d)));
  const mesh = await d.mesh();
  return runPanelWake({
    desktop,
    name,
    backoff: new Backoff(),
    turns: new Turns(),
    sock,
    mesh,
    fsEnv: d.fsEnv,
    home: d.wimHome,
    codexConfig: join(codexHome(d), "config.toml"),
    drain: (poll, turnEnded, polled) => d.drain(name, poll, turnEnded, polled),
    connect: d.connect ?? ((s) => connectCodex(s, d.version, undefined, desktop)),
    now: d.now,
    delay: (ms, until) => wait(ms, until === undefined ? d.signal : AbortSignal.any([d.signal, until])),
    signal: d.signal,
    out: d.out,
    debug: d.env["WIM_DEBUG"] === "1",
    once: d.flags.get("once") === true,
  });
}

function linuxUnit(d: CodexDeps, rest: readonly string[]): number {
  const role = rest[0];
  const codex = d.flags.get("codex") ?? "/usr/lib/chatgpt/resources/codex";
  if (d.flags.get("systemd") !== true || d.flags.has("once") || rest.length !== 1 || (role !== "server" && role !== "wake") || codex === true) return usage();
  const mesh = d.flags.get("mesh") ?? d.env["WIM_MESH"];
  d.out(desktopUnit({
    role, codex, wim: d.wim, wimHome: d.wimHome, codexHome: codexHome(d), name: d.name(),
    ...(typeof mesh === "string" ? { mesh } : {}),
  }));
  return 0;
}

function units(d: CodexDeps, rest: readonly string[]): number {
  const only = rest[0];
  if (d.flags.get("launchd") !== true || rest.length > 1 || (only !== undefined && only !== "server" && only !== "wake") || d.flags.has("once") || d.flags.has("codex")) return usage();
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
