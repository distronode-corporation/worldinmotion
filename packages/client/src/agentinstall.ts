// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// `wim agent install|uninstall|status --cli codex|agy`: a headless Codex CLI or Antigravity CLI
// worker as a service of the person who runs it, never of the system. Linux: a systemd user unit;
// macOS: a launchd agent in the person's GUI domain. Everything it writes is under the wim home
// (`agents/<name>/`): the worker config, the runner config, a HOME of the worker's own for the CLI
// (so the person's own MCP servers, wim's among them, and hooks are not loaded) and the state
// files. The files, the programs and the platform are parameters, so both platforms' branches run
// in the tests anywhere, and nothing here starts or loads a real service by itself.

import { posix } from "node:path";
import { loadConfig } from "@worldinmotion/agent";
import { guards, loadCliConfig, DEFAULT_CLI_ENV, type CliName, type CliRunnerConfig } from "@worldinmotion/agent/cli-runner";
import { LAUNCHCTL, systemdWord, type ServicePlan, type ServiceSystem, type Step } from "@worldinmotion/nightwatch";
import { sanitizeForDisplay } from "@worldinmotion/protocol";

/** The session name each worker answers as unless `--as` says otherwise. */
export const WORKER_NAMES: Readonly<Record<CliName, string>> = { codex: "codex-worker", agy: "agy-worker" };

/** Jobs per UTC day, across all senders: conservative, agy's quota most of all. */
export const WORKER_DAILY_JOBS: Readonly<Record<CliName, number>> = { codex: 20, agy: 10 };
/** Attempts per sender device in any rolling hour. */
export const WORKER_PER_SENDER_PER_HOUR = 6;
/** The runner's own timeout and kill grace (the CLI runner's defaults), and the worker's, which outlasts them. */
export const RUNNER_TIMEOUT_S = 600;
export const RUNNER_GRACE_S = 10;
export const WORKER_TIMEOUT_S = RUNNER_TIMEOUT_S + RUNNER_GRACE_S + 50;

/** What every service file the install writes carries, so uninstall removes only its own. */
export const WORKER_SERVICE_MARK = "wim-agent-worker-service v1";

export type WorkerPlatform = "linux" | "darwin";

/** Where one worker's files are, under the wim home. */
export type WorkerLayout = { dir: string; worker: string; runner: string; cliHome: string; readme: string; ledger: string; cooldown: string };

export function workerLayout(wimHome: string, name: string): WorkerLayout {
  const dir = posix.join(wimHome, "agents", name);
  const cliHome = posix.join(dir, "cli-home");
  return {
    dir,
    worker: posix.join(dir, "worker.json"),
    runner: posix.join(dir, "runner.json"),
    cliHome,
    readme: posix.join(cliHome, "README.txt"),
    ledger: posix.join(dir, "state", "ledger.json"),
    cooldown: posix.join(dir, "state", "cooldown.json"),
  };
}

/** The service's unit name (Linux) and launchd label (macOS). */
export function serviceNames(name: string): { unit: string; label: string } {
  return { unit: `wim-agent-${name}.service`, label: `dev.worldinmotion.agent.${name}` };
}

/** Everything an install is made from, checked by the command before it gets here. */
export type InstallSpec = {
  cli: CliName;
  name: string;
  /** Device ids allowed to wake the worker. */
  senders: readonly string[];
  /** Coordinator addresses whose derived text may start a job. */
  acceptDerivedFrom: readonly string[];
  /** The directory the model may read and search (absolute). */
  cwd: string;
  /** The CLI's executable, absolute. */
  cliPath: string;
  /** The Node.js binary and wim.mjs the service runs (serviceWim). */
  launch: { node: string; script: string };
  /** The wim home the worker uses: this one, named in the service so it never depends on the manager's environment. */
  wimHome: string;
  /** The mesh the worker serves: the one install checked the senders in, named in the service (`--mesh`) so a device that is in, or later joins, more than one mesh still serves this one. */
  mesh: string;
  platform: WorkerPlatform;
  /** The person's home directory (for ~/.config/systemd/user and ~/Library). */
  userHome: string;
  /** The person's user id (launchd's GUI domain). */
  uid: number | undefined;
  /** systemctl's path (Linux). */
  systemctl: string;
};

/** The worker config the service runs (`wim agent serve`), as a plain object for loadConfig. */
export function workerConfigFor(spec: InstallSpec, at: WorkerLayout): Record<string, unknown> {
  return {
    senders: { devices: [...spec.senders], requireTrusted: true, acceptDerivedFrom: [...spec.acceptDerivedFrom] },
    wake: { mode: "none" },
    runner: {
      command: spec.launch.node,
      args: [spec.launch.script, "agent", "runner", "--cli", spec.cli, "--config", at.runner],
      timeoutSeconds: WORKER_TIMEOUT_S,
      killGraceSeconds: 15,
      // What the CLI needs reaches the runner through the worker; the runner then passes on only these.
      passEnv: [...DEFAULT_CLI_ENV[spec.cli]],
      logStderr: true,
    },
    limits: { ledgerPath: at.ledger, dailyJobs: WORKER_DAILY_JOBS[spec.cli], perSenderPerHour: WORKER_PER_SENDER_PER_HOUR },
    replies: { refused: "generic" },
  };
}

/** The CLI runner's config: read-only under `cwd`, the CLI in its own HOME. */
export function runnerConfigFor(spec: InstallSpec, at: WorkerLayout): Record<string, unknown> {
  return { command: spec.cliPath, cwd: spec.cwd, home: at.cliHome, cooldown: { path: at.cooldown }, timeoutSeconds: RUNNER_TIMEOUT_S, killGraceSeconds: RUNNER_GRACE_S };
}

/** What the service runs. */
export function serviceArgv(spec: InstallSpec, at: WorkerLayout): string[] {
  return [spec.launch.node, spec.launch.script, "agent", "serve", at.worker, "--as", spec.name, "--mesh", spec.mesh];
}

/**
 * The service's environment: the wim home, and a PATH that finds the CLI and Node.js (a launchd
 * agent's own PATH is /usr/bin:/bin:/usr/sbin:/sbin, and an npm-installed CLI is a Node.js script).
 */
export function serviceEnv(spec: InstallSpec): Record<string, string> {
  const dirs = [posix.dirname(spec.cliPath), posix.dirname(spec.launch.node), "/usr/local/bin", "/usr/bin", "/bin"];
  return { WIM_HOME: spec.wimHome, PATH: [...new Set(dirs)].join(":") };
}

const xml = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** One `Environment=` assignment as systemd reads it: quoted, with `\`, `"` and the specifier `%` escaped (`$` is not expanded there). */
export const systemdAssignment = (name: string, value: string): string => `"${`${name}=${value}`.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%")}"`;

/**
 * A systemd user service. `Restart=on-failure` with a growing delay: 10 s, then up to 10 minutes
 * (RestartSteps and RestartMaxDelaySec, systemd 254 or newer; an older one restarts every 10 s).
 * `StartLimitIntervalSec=0`, so a long outage never leaves it stopped for good.
 */
export function workerUnit(spec: InstallSpec, argv: readonly string[], env: Record<string, string>): string {
  return [
    `# ${WORKER_SERVICE_MARK} ${spec.name}`,
    "[Unit]",
    `Description=wim agent ${spec.name} (${spec.cli === "codex" ? "Codex CLI" : "Antigravity CLI"}, read-only)`,
    "After=network-online.target",
    "Wants=network-online.target",
    "StartLimitIntervalSec=0",
    "",
    "[Service]",
    `ExecStart=${argv.map(systemdWord).join(" ")}`,
    `Environment=${Object.entries(env)
      .map(([k, v]) => systemdAssignment(k, v))
      .join(" ")}`,
    "Restart=on-failure",
    "RestartSec=10",
    "RestartSteps=6",
    "RestartMaxDelaySec=600",
    "NoNewPrivileges=yes",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

/**
 * A launchd agent: started at login, started again when it exits with a failure, at most every
 * 60 s (ThrottleInterval; launchd has no growing delay).
 */
export function workerPlist(spec: InstallSpec, argv: readonly string[], env: Record<string, string>, log: string): string {
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">`,
    `<plist version="1.0">`,
    `<!-- ${WORKER_SERVICE_MARK} ${spec.name} -->`,
    `<dict>`,
    `  <key>Label</key><string>${serviceNames(spec.name).label}</string>`,
    `  <key>ProgramArguments</key>`,
    `  <array>`,
    ...argv.map((a) => `    <string>${xml(a)}</string>`),
    `  </array>`,
    `  <key>EnvironmentVariables</key>`,
    `  <dict>`,
    ...Object.entries(env).map(([k, v]) => `    <key>${xml(k)}</key><string>${xml(v)}</string>`),
    `  </dict>`,
    `  <key>RunAtLoad</key><true/>`,
    `  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>`,
    `  <key>ThrottleInterval</key><integer>60</integer>`,
    `  <key>ProcessType</key><string>Background</string>`,
    `  <key>StandardOutPath</key><string>${xml(log)}</string>`,
    `  <key>StandardErrorPath</key><string>${xml(log)}</string>`,
    `</dict>`,
    `</plist>`,
    "",
  ].join("\n");
}

/** Where the service file is, and its output. */
export function serviceWhere(platform: WorkerPlatform, userHome: string, name: string): { where: string; log: string } {
  const n = serviceNames(name);
  if (platform === "darwin") return { where: posix.join(userHome, "Library", "LaunchAgents", `${n.label}.plist`), log: posix.join(userHome, "Library", "Logs", `wim-agent-${name}.log`) };
  return { where: posix.join(userHome, ".config", "systemd", "user", n.unit), log: `journalctl --user -u ${n.unit}` };
}

/** How to sign the CLI in inside the worker's own HOME, without copying a credential. */
/** A word for a POSIX shell: as it is when it is plain, else in single quotes. */
export const shellWord = (s: string): string => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

export function signInLines(cli: CliName, home: string): string[] {
  // Quoted for pasting: a wim home may hold a space or a quote.
  const cliHome = shellWord(home);
  if (cli === "codex") {
    const codexHome = shellWord(posix.join(home, ".codex"));
    return [
      `Sign Codex in for this worker, in your own terminal (the worker runs codex with CODEX_HOME=${codexHome}):`,
      `  env CODEX_HOME=${codexHome} codex login --device-auth      (ChatGPT sign-in by device code; turn it on first in the ChatGPT security settings, or have the workspace admin do it)`,
      `  printenv OPENAI_API_KEY | env CODEX_HOME=${codexHome} codex login --with-api-key      (an API key)`,
      "Either makes a sign-in of the worker's own there. Do not copy auth.json from your own ~/.codex.",
    ];
  }
  return [
    `Sign Antigravity CLI in for this worker, in your own terminal (the worker runs agy with HOME=${cliHome}):`,
    `  env HOME=${cliHome} agy      (sign in when it asks, then quit)`,
    `or use Application Default Credentials made for it: env HOME=${cliHome} gcloud auth application-default login,`,
    "then give the service AGY_ADC_AUTH=true and GOOGLE_CLOUD_PROJECT (Linux: systemctl --user edit, Environment= lines).",
    "Do not copy credential files from your own ~/.gemini or ~/.config/gcloud.",
  ];
}

/** The note in the worker's CLI home, so a person who finds it knows what it is. */
export function readmeText(spec: InstallSpec): string {
  return [`This is the HOME that ${spec.cli} runs with for the wim agent worker ${spec.name}.`, "Its sign-in lives here. Keep MCP servers and hooks out of it: the runner will not start the CLI while any is configured.", "", ...signInLines(spec.cli, workerLayout(spec.wimHome, spec.name).cliHome), ""].join("\n");
}

/** The install: files first, then the service manager. */
export function installPlan(spec: InstallSpec): ServicePlan {
  const at = workerLayout(spec.wimHome, spec.name);
  const argv = serviceArgv(spec, at);
  const env = serviceEnv(spec);
  const { where, log } = serviceWhere(spec.platform, spec.userHome, spec.name);
  const files: Step[] = [
    { write: at.runner, text: `${JSON.stringify(runnerConfigFor(spec, at), null, 2)}\n` },
    { write: at.worker, text: `${JSON.stringify(workerConfigFor(spec, at), null, 2)}\n` },
    { write: at.readme, text: readmeText(spec) },
    // Codex refuses a CODEX_HOME that does not exist, even to sign in: this note makes the directory.
    ...(spec.cli === "codex" ? [{ write: posix.join(at.cliHome, ".codex", "README.txt"), text: `This is CODEX_HOME for the wim agent worker ${spec.name}: its Codex sign-in goes here.\n` }] : []),
  ];
  const n = serviceNames(spec.name);
  if (spec.platform === "darwin") {
    const domain = `gui/${spec.uid}`;
    return {
      kind: "launchd",
      where,
      log,
      argv,
      steps: [
        ...files,
        { write: where, text: workerPlist(spec, argv, env, log) },
        { run: { cmd: LAUNCHCTL, args: ["bootout", `${domain}/${n.label}`], tolerate: "it fails when no earlier copy is loaded" } },
        { run: { cmd: LAUNCHCTL, args: ["bootstrap", domain, where] } },
      ],
    };
  }
  return {
    kind: "systemd",
    where,
    log,
    argv,
    steps: [
      ...files,
      { write: where, text: workerUnit(spec, argv, env) },
      { run: { cmd: spec.systemctl, args: ["--user", "daemon-reload"] } },
      { run: { cmd: spec.systemctl, args: ["--user", "enable", n.unit] } },
      // Restart, not start: an earlier copy that is running takes up the new files.
      { run: { cmd: spec.systemctl, args: ["--user", "restart", n.unit] } },
    ],
  };
}

/** The uninstall: the service stopped and its file removed. The worker's files (and the CLI's sign-in) are kept. */
export function uninstallPlan(platform: WorkerPlatform, userHome: string, name: string, uid: number | undefined, systemctl: string, loaded: boolean): ServicePlan {
  const { where, log } = serviceWhere(platform, userHome, name);
  const n = serviceNames(name);
  if (platform === "darwin") {
    return { kind: "launchd", where, log, argv: [], steps: [...(loaded ? [{ run: { cmd: LAUNCHCTL, args: ["bootout", `gui/${uid}/${n.label}`] } }] : []), { remove: where }] };
  }
  return {
    kind: "systemd",
    where,
    log,
    argv: [],
    steps: [{ run: { cmd: systemctl, args: ["--user", "disable", "--now", n.unit] } }, { remove: where }, { run: { cmd: systemctl, args: ["--user", "daemon-reload"] } }],
  };
}

/** What is installed now: the service file's text (undefined: none), and whether its manager has it loaded, and how. */
/**
 * What is installed under a worker's name. `known`: the service manager answered. When it did not,
 * `loaded` is false only for want of an answer, so install and uninstall refuse rather than act on it.
 */
export type WorkerFound = { text: string | undefined; ours: boolean; loaded: boolean; known: boolean; state: string };

const said = (r: { code: number | null; stdout: string; stderr: string }): string => sanitizeForDisplay((r.stderr.trim() || r.stdout.trim() || `exit code ${String(r.code)}`).slice(0, 300));

/** Reads what is installed, changing nothing. A manager that cannot answer reads as not loaded, with why. */
/** launchctl's exit code for "could not find service" (as nightwatch's inspect reads it). */
const LAUNCHCTL_NOT_FOUND = 113;

export async function inspectWorker(platform: WorkerPlatform, userHome: string, name: string, uid: number | undefined, systemctl: string, sys: ServiceSystem): Promise<WorkerFound> {
  const { where } = serviceWhere(platform, userHome, name);
  const text = await sys.read(where);
  const ours = text !== undefined && text.includes(`${WORKER_SERVICE_MARK} ${name}`);
  const ran = (cmd: string, args: string[]) => sys.run(cmd, args).catch((error: unknown) => ({ code: null, stdout: "", stderr: (error as Error).message }));
  const n = serviceNames(name);
  if (platform === "darwin") {
    const r = await ran(LAUNCHCTL, ["print", `gui/${uid}/${n.label}`]);
    if (r.code === LAUNCHCTL_NOT_FOUND) return { text, ours, loaded: false, known: true, state: "not loaded" };
    if (r.code !== 0) return { text, ours, loaded: false, known: false, state: `launchctl did not say: ${said(r)}` };
    const state = /^\s*state = (.+)$/m.exec(r.stdout)?.[1]?.trim() ?? "loaded";
    return { text, ours, loaded: true, known: true, state };
  }
  const r = await ran(systemctl, ["--user", "show", n.unit, "--property=LoadState,ActiveState,SubState"]);
  const p = Object.fromEntries(r.stdout.split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
  if (r.code !== 0 || p["LoadState"] === undefined) return { text, ours, loaded: false, known: false, state: `the user manager did not answer: ${said(r)}` };
  const loaded = p["LoadState"] === "loaded";
  return { text, ours, loaded, known: true, state: loaded ? `${p["ActiveState"]} (${p["SubState"]})` : p["LoadState"] };
}

/** One check's outcome, as `wim agent doctor --cli` prints it. */
export type WorkerCheck = { ok: boolean; line: string };

export type CheckDeps = {
  sys: ServiceSystem;
  /** Whether an executable file is at an absolute path. */
  executable: (path: string) => Promise<boolean>;
};

/**
 * What the worker needs, read without changing anything: its config files, the CLI and its version,
 * the CLI's home free of MCP servers and hooks, and the service loaded and running.
 */
export async function workerChecks(cli: CliName, name: string, wimHome: string, platform: WorkerPlatform, userHome: string, uid: number | undefined, systemctl: string, deps: CheckDeps): Promise<WorkerCheck[]> {
  const at = workerLayout(wimHome, name);
  const out: WorkerCheck[] = [];
  const workerText = await deps.sys.read(at.worker);
  if (workerText === undefined) out.push({ ok: false, line: `MISSING ${at.worker}: run wim agent install --cli ${cli}${name === WORKER_NAMES[cli] ? "" : ` --as ${name}`}` });
  else {
    try {
      loadConfig(JSON.parse(workerText));
      out.push({ ok: true, line: `ok      ${at.worker}` });
    } catch (error) {
      out.push({ ok: false, line: `PROBLEM ${at.worker}: ${(error as Error).message.split("\n").join("; ")}` });
    }
  }
  let runner: CliRunnerConfig | undefined;
  const runnerText = await deps.sys.read(at.runner);
  if (runnerText === undefined) out.push({ ok: false, line: `MISSING ${at.runner}` });
  else {
    try {
      runner = loadCliConfig(cli, JSON.parse(runnerText));
      out.push({ ok: true, line: `ok      ${at.runner}` });
    } catch (error) {
      out.push({ ok: false, line: `PROBLEM ${at.runner}: ${(error as Error).message}` });
    }
  }
  if (runner !== undefined) {
    if (!(await deps.executable(runner.command))) out.push({ ok: false, line: `MISSING the ${cli} CLI at ${runner.command}: install it, or run wim agent install again` });
    else {
      const v = await deps.sys.run(runner.command, ["--version"]).catch((error: unknown) => ({ code: null, stdout: "", stderr: (error as Error).message }));
      const version = sanitizeForDisplay(v.stdout.trim().split("\n")[0]!).slice(0, 120);
      out.push(v.code === 0 && version !== "" ? { ok: true, line: `ok      ${cli} ${version} (${runner.command})` } : { ok: false, line: `PROBLEM ${runner.command} --version: ${said(v)}` });
    }
    const home = runner.home ?? userHome;
    const env: Record<string, string> = cli === "codex" ? { HOME: home, CODEX_HOME: posix.join(home, ".codex") } : { HOME: home };
    let clean = true;
    for (const g of guards(cli, runner, env)) {
      const text = await deps.sys.read(g.path).catch((error: unknown) => `\u0000${(error as NodeJS.ErrnoException).code ?? "error"}`);
      if (text === undefined || text.trim() === "") continue;
      let problem: string | undefined;
      try {
        problem = text.startsWith("\u0000") ? `not read (${text.slice(1)})` : g.check(JSON.parse(text));
      } catch {
        problem = "not valid JSON";
      }
      if (problem !== undefined) {
        clean = false;
        out.push({ ok: false, line: `PROBLEM ${g.path}: ${problem}; the runner will not start ${cli} until it is gone` });
      }
    }
    if (clean) out.push({ ok: true, line: `ok      no MCP server or hook for ${cli} in ${home}${cli === "agy" ? ` or ${posix.join(runner.cwd, ".agents")}` : ""}` });
  }
  const found = await inspectWorker(platform, userHome, name, uid, systemctl, deps.sys);
  const { where } = serviceWhere(platform, userHome, name);
  if (found.text === undefined) out.push({ ok: false, line: `MISSING the service ${where}` });
  else if (!found.ours) out.push({ ok: false, line: `PROBLEM ${where} was not written by wim agent install` });
  else if (!found.loaded || !found.state.startsWith(platform === "darwin" ? "running" : "active")) out.push({ ok: false, line: `PROBLEM the service is not running: ${found.state}` });
  else out.push({ ok: true, line: `ok      the service is ${found.state}` });
  return out;
}
