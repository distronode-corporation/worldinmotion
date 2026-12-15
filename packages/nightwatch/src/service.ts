// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// `wim night-watch service install|uninstall|status`: the watcher as a service of this user, never
// of the system, so nothing here needs root or an administrator. macOS: a launchd agent in
// ~/Library/LaunchAgents, loaded into the person's GUI domain. Linux: a systemd user unit in
// ~/.config/systemd/user, run by the person's own manager. Windows: a scheduled task that runs at
// the person's log on, as them, with least privilege (a Windows service needs an administrator).
// Every program is run by its absolute path with a list of arguments, never through a shell, and
// every file is made by a writer that escapes for its reader: the plist's XML, systemd's quoting,
// and on Windows the task's XML around the quoting Node reads its arguments with. The platform,
// the files and the programs are parameters, so each platform's branch runs in the tests anywhere.

import { dirname, posix, win32 } from "node:path";
import { sanitizeForDisplay } from "@worldinmotion/protocol";
import { privateDir, readIfThere, remove, writeAtomic } from "./files.ts";
import { LAUNCHD_LABEL, launchdPlist, systemdUnit } from "./units.ts";
import { stat, writeFile } from "node:fs/promises";

export type ServicePlatform = "darwin" | "linux" | "win32";
export const SERVICE_PLATFORMS: readonly string[] = ["darwin", "linux", "win32"];
export const SYSTEMD_UNIT = "wim-night-watch.service";
/** The start of the task's name; the rest names its user (taskName), since task names are machine-wide. */
export const TASK_NAME = "worldinmotion night watch";

/**
 * What every file or task the install makes carries, with the command it runs (base64 JSON, which
 * has no `--` to end an XML comment): uninstall removes only what has it, and status reads it back.
 */
export const SERVICE_MARK = "wim-night-watch-service v1";

/** How the service starts wim: a Node.js binary and the wim.mjs it runs, both absolute. */
export type Launch = { node: string; script: string };

/** A program run: by absolute path, with its arguments as a list. `tolerate`: a failure means there was nothing to act on. */
export type Command = { cmd: string; args: string[]; tolerate?: string };

/** One step of an install or an uninstall, in order. A `transient` file is removed once the steps end, however they end. */
export type Step = { write: string; text: string; transient?: true } | { remove: string } | { run: Command };

export type ServicePlan = { kind: "launchd" | "systemd" | "task"; where: string; argv: string[]; steps: Step[]; log: string };

/** The files and programs the service steps use; the real ones are realServiceSystem's. */
export type ServiceSystem = {
  platform: string;
  /** This user's id, for launchd's GUI domain; undefined on Windows. */
  uid: number | undefined;
  run: (cmd: string, args: readonly string[]) => Promise<{ code: number | null; stdout: string; stderr: string }>;
  exists: (path: string) => Promise<boolean>;
  read: (path: string) => Promise<string | undefined>;
  write: (path: string, text: string) => Promise<void>;
  /** Writes a task definition as schtasks reads one: UTF-16 with its byte order mark. */
  writeTask: (path: string, text: string) => Promise<void>;
  remove: (path: string) => Promise<void>;
};

/** This machine's files, and `run` (a program runner with no shell). */
export function realServiceSystem(platform: string, uid: number | undefined, run: ServiceSystem["run"]): ServiceSystem {
  return {
    platform,
    uid,
    run,
    exists: (path) => stat(path).then(() => true, () => false),
    read: readIfThere,
    write: writeAtomic,
    writeTask: async (path, text) => {
      await privateDir(dirname(path));
      await writeFile(path, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]), { mode: 0o600 });
    },
    remove,
  };
}

/** The mark with the command it runs. */
export function markOf(argv: readonly string[]): string {
  return `${SERVICE_MARK} ${Buffer.from(JSON.stringify(argv), "utf8").toString("base64")}`;
}

/** The command a marked file or task records; undefined when it has no mark, null when its mark does not read. */
export function recorded(text: string): string[] | undefined | null {
  const m = new RegExp(`${SERVICE_MARK} ([A-Za-z0-9+/=]+)`).exec(text);
  if (m === null) return undefined;
  try {
    const argv: unknown = JSON.parse(Buffer.from(m[1]!, "base64").toString("utf8"));
    return Array.isArray(argv) && argv.length >= 2 && argv.every((a) => typeof a === "string") ? (argv as string[]) : null;
  } catch {
    return null;
  }
}

/**
 * One argument as Node on Windows reads its command line back (the C runtime's rules): bare when it
 * has no space, tab or quote; otherwise in quotes, with each quote escaped and the backslashes
 * before a quote, or before the closing quote, doubled.
 */
export function windowsArg(a: string): string {
  if (a !== "" && !/[\s"]/.test(a)) return a;
  let out = '"';
  let slashes = 0;
  for (const c of a) {
    if (c === "\\") {
      slashes++;
      continue;
    }
    out += c === '"' ? `${"\\".repeat(slashes * 2 + 1)}"` : `${"\\".repeat(slashes)}${c}`;
    slashes = 0;
  }
  return `${out}${"\\".repeat(slashes * 2)}"`;
}

const xml = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** A scheduled task that starts `argv` at this user's log on, as them, with least privilege. */
export function taskXml(argv: readonly string[], user: string): string {
  const u = xml(user);
  return [
    '<?xml version="1.0" encoding="UTF-16"?>',
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    `  <RegistrationInfo><Description>Runs wim night watch at log on. ${markOf(argv)}</Description></RegistrationInfo>`,
    `  <Triggers><LogonTrigger><Enabled>true</Enabled><UserId>${u}</UserId></LogonTrigger></Triggers>`,
    `  <Principals><Principal id="Author"><UserId>${u}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>`,
    "  <Settings>",
    "    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>",
    "    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>",
    "    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>",
    // The watcher runs for the whole session: no time limit, which would otherwise end it after 72 hours.
    "    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>",
    "    <RestartOnFailure><Interval>PT1M</Interval><Count>999</Count></RestartOnFailure>",
    "    <Enabled>true</Enabled>",
    "  </Settings>",
    `  <Actions Context="Author"><Exec><Command>${xml(argv[0]!)}</Command><Arguments>${xml(argv.slice(1).map(windowsArg).join(" "))}</Arguments></Exec></Actions>`,
    "</Task>",
    "",
  ].join("\r\n");
}

/**
 * Why these words cannot go into a service on `platform`, or undefined when they can: `words` are
 * every argument and path the service files hold, `paths` the ones that must be absolute.
 */
export function argvProblem(words: readonly string[], paths: readonly string[], platform: ServicePlatform): string | undefined {
  // No format here escapes a line break, and the preview shows invisible characters escaped, so the
  // file written would name another path than the one the person approved.
  if (words.some((a) => /[\p{Cc}\p{Zl}\p{Zp}]/u.test(a) || sanitizeForDisplay(a) !== a)) {
    return "a service argument (the config path, the wim command or the home directory) has a control or invisible character; use a path without one";
  }
  const abs = platform === "win32" ? win32.isAbsolute : posix.isAbsolute;
  const relative = paths.find((p) => !abs(p));
  if (relative !== undefined) return `the service needs absolute paths, not ${JSON.stringify(relative)}`;
  // Task Scheduler expands %NAME% in an action's command and arguments, and has no escape for it.
  if (platform === "win32" && words.some((a) => a.includes("%"))) return "a scheduled task expands %NAME% in its command and arguments, with no way to escape it: use paths without a % sign";
  return undefined;
}

/** The Windows directory from SystemRoot when it looks like one (`C:\Windows`), else `C:\Windows` (as autostart.ts in the client). */
export function windowsRoot(systemRoot: string | undefined): string {
  return systemRoot !== undefined && /^[A-Za-z]:\\[^\\/:*?"<>|]+$/.test(systemRoot) ? systemRoot : "C:\\Windows";
}

export const LAUNCHCTL = "/bin/launchctl";
/** Where systemctl is: /usr/bin on a merged /usr, /bin before that. */
export const SYSTEMCTL = ["/usr/bin/systemctl", "/bin/systemctl"] as const;

/** Where things are for this user on `platform`, and the programs that act on them. */
export type ServiceWhere = {
  platform: ServicePlatform;
  home: string;
  uid: number | undefined;
  env: Record<string, string | undefined>;
  /** systemctl's path (Linux). */
  systemctl: string;
};

const schtasks = (w: ServiceWhere): string => `${windowsRoot(w.env["SystemRoot"])}\\System32\\schtasks.exe`;

/**
 * The task's name for this user: task names are one namespace for the whole machine, so another
 * person's task of the same name would refuse this one, or be replaced by it where rights allow.
 * A Windows user or domain name has no character a task name refuses (\\ / : * ? " < > |).
 */
export function taskName(env: Record<string, string | undefined>): string {
  const dom = env["USERDOMAIN"];
  return `${TASK_NAME} (${env["USERNAME"]}${dom === undefined || dom === "" ? "" : `@${dom}`})`;
}
const domain = (w: ServiceWhere): string => `gui/${w.uid}`;

/** The file (or task name) the service is, and its log, for `w`. */
export function serviceLocation(w: ServiceWhere): { kind: ServicePlan["kind"]; where: string; log: string } {
  if (w.platform === "darwin") return { kind: "launchd", where: posix.join(w.home, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`), log: posix.join(w.home, "Library", "Logs", "wim-night-watch.log") };
  if (w.platform === "linux") return { kind: "systemd", where: posix.join(w.home, ".config", "systemd", "user", SYSTEMD_UNIT), log: `journalctl --user -u ${SYSTEMD_UNIT}` };
  return { kind: "task", where: taskName(w.env), log: "the console window the task opens" };
}

/** The Windows account the task is for: DOMAIN\user. */
export function windowsUser(env: Record<string, string | undefined>): string | undefined {
  const user = env["USERNAME"];
  if (user === undefined || user === "") return undefined;
  const dom = env["USERDOMAIN"];
  return dom === undefined || dom === "" ? user : `${dom}\\${user}`;
}

/** The install: `argv` must have passed argvProblem; `taskFile` is where the task's XML is put for schtasks to read (Windows). */
export function installPlan(w: ServiceWhere, argv: readonly string[], taskFile: string): ServicePlan {
  const at = serviceLocation(w);
  const base = { ...at, argv: [...argv] };
  if (at.kind === "launchd") {
    return {
      ...base,
      steps: [
        { write: at.where, text: `${launchdPlist(argv, at.log, markOf(argv))}\n` },
        { run: { cmd: LAUNCHCTL, args: ["bootout", `${domain(w)}/${LAUNCHD_LABEL}`], tolerate: "it fails when no earlier copy is loaded" } },
        { run: { cmd: LAUNCHCTL, args: ["bootstrap", domain(w), at.where] } },
      ],
    };
  }
  if (at.kind === "systemd") {
    return {
      ...base,
      steps: [
        { write: at.where, text: `${systemdUnit(argv, markOf(argv))}\n` },
        { run: { cmd: w.systemctl, args: ["--user", "daemon-reload"] } },
        { run: { cmd: w.systemctl, args: ["--user", "enable", SYSTEMD_UNIT] } },
        // Restart, not start: an earlier copy that is running takes up the new unit.
        { run: { cmd: w.systemctl, args: ["--user", "restart", SYSTEMD_UNIT] } },
      ],
    };
  }
  const exe = schtasks(w);
  return {
    ...base,
    steps: [
      { write: taskFile, text: taskXml(argv, windowsUser(w.env)!), transient: true },
      { run: { cmd: exe, args: ["/End", "/TN", at.where], tolerate: "it fails when no earlier copy is running" } },
      { run: { cmd: exe, args: ["/Create", "/TN", at.where, "/XML", taskFile, "/F"] } },
      { run: { cmd: exe, args: ["/Run", "/TN", at.where] } },
    ],
  };
}

/**
 * The uninstall of what installPlan made: the service stopped and unregistered, then its file
 * removed. `loaded`: launchd has the agent loaded (inspect). Only then is it booted out, and a
 * failure stops the uninstall before the file goes, so the agent is never left running without it.
 */
export function uninstallPlan(w: ServiceWhere, loaded: boolean): ServicePlan {
  const at = serviceLocation(w);
  const base = { ...at, argv: [] };
  if (at.kind === "launchd") {
    return { ...base, steps: [...(loaded ? [{ run: { cmd: LAUNCHCTL, args: ["bootout", `${domain(w)}/${LAUNCHD_LABEL}`] } }] : []), { remove: at.where }] };
  }
  if (at.kind === "systemd") {
    return {
      ...base,
      steps: [{ run: { cmd: w.systemctl, args: ["--user", "disable", "--now", SYSTEMD_UNIT] } }, { remove: at.where }, { run: { cmd: w.systemctl, args: ["--user", "daemon-reload"] } }],
    };
  }
  const exe = schtasks(w);
  return { ...base, steps: [{ run: { cmd: exe, args: ["/End", "/TN", at.where], tolerate: "it fails when the task is not running" } }, { run: { cmd: exe, args: ["/Delete", "/TN", at.where, "/F"] } }] };
}

/** One word of a command as a person reads it: bare when plain, else JSON-quoted (unambiguous, every escape visible). */
export function shownWord(a: string): string {
  return /^[A-Za-z0-9_\-./=:@+,\\]+$/.test(a) ? a : JSON.stringify(a);
}

export const shownCommand = (c: Command): string => [c.cmd, ...c.args].map(shownWord).join(" ");

/** The preview: every file with its exact text, and every command, in the order they happen. */
export function preview(plan: ServicePlan, action: "install" | "uninstall"): string[] {
  const lines: string[] = [];
  if (action === "install") lines.push(`The service runs: ${plan.argv.map(shownWord).join(" ")}`, `Its output: ${plan.log}`);
  lines.push(`Steps, in order (no shell; each program by its path):`);
  for (const [i, s] of plan.steps.entries()) {
    if ("write" in s) {
      lines.push(`${i + 1}. write ${shownWord(s.write)}${s.transient === true ? " (removed again once schtasks has read it)" : ""}:`, "-----", ...s.text.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n"), "-----");
    } else if ("remove" in s) {
      lines.push(`${i + 1}. remove ${shownWord(s.remove)}`);
    } else {
      lines.push(`${i + 1}. run ${shownCommand(s.run)}${s.run.tolerate === undefined ? "" : ` (a failure is ignored: ${s.run.tolerate})`}`);
    }
  }
  return lines;
}

/** A step that failed: what it was and what the program said. */
export class StepFailed extends Error {}

const said = (r: { code: number | null; stdout: string; stderr: string }): string => (r.stderr.trim() || r.stdout.trim() || `exit code ${String(r.code)}`).slice(0, 300);

/** Carries out the steps in order; stops at the first that fails (StepFailed). A transient file is removed whatever happens. */
export async function perform(plan: ServicePlan, sys: ServiceSystem): Promise<void> {
  const transient: string[] = [];
  try {
    for (const s of plan.steps) {
      if ("write" in s) {
        if (s.transient === true) {
          transient.push(s.write);
          await sys.writeTask(s.write, s.text);
        } else {
          await sys.write(s.write, s.text);
        }
      } else if ("remove" in s) {
        await sys.remove(s.remove);
      } else {
        const r = await sys.run(s.run.cmd, s.run.args).catch((error: unknown) => ({ code: null, stdout: "", stderr: (error as Error).message }));
        if (r.code !== 0 && s.run.tolerate === undefined) throw new StepFailed(`${shownCommand(s.run)} failed: ${sanitizeForDisplay(said(r))}`);
      }
    }
  } finally {
    for (const f of transient) await sys.remove(f);
  }
}

/**
 * What is there now: the service's file or task text (undefined: none), and what its manager says
 * of it; `origin` is the file the manager loaded it from, when it says (launchd, systemd).
 */
export type Found = { text: string | undefined; loaded: boolean; state: string; origin?: string };

/** Reads what is installed, without changing anything. */
export async function inspect(w: ServiceWhere, sys: ServiceSystem): Promise<Found> {
  const at = serviceLocation(w);
  const ran = (cmd: string, args: string[]) => sys.run(cmd, args).catch((error: unknown) => ({ code: null, stdout: "", stderr: (error as Error).message }));
  if (at.kind === "launchd") {
    const text = await sys.read(at.where);
    const r = await ran(LAUNCHCTL, ["print", `${domain(w)}/${LAUNCHD_LABEL}`]);
    // 113 is launchctl's "could not find service"; any other failure leaves it unknown, and an
    // uninstall that took it for "not loaded" would remove the file of a running agent.
    if (r.code === 113) return { text, loaded: false, state: "not loaded" };
    if (r.code !== 0) throw new StepFailed(`launchctl could not say whether ${LAUNCHD_LABEL} is loaded: ${sanitizeForDisplay(said(r))}`);
    const state = /^\s*state = (.+)$/m.exec(r.stdout)?.[1]?.trim() ?? "loaded";
    const pid = /^\s*pid = (\d+)$/m.exec(r.stdout)?.[1];
    const origin = /^\s*path = (.+)$/m.exec(r.stdout)?.[1]?.trim();
    return { text, loaded: true, state: pid === undefined ? state : `${state}, pid ${pid}`, ...(origin === undefined ? {} : { origin }) };
  }
  if (at.kind === "systemd") {
    const text = await sys.read(at.where);
    const r = await ran(w.systemctl, ["--user", "show", SYSTEMD_UNIT, "--property=LoadState,ActiveState,SubState,UnitFileState,MainPID,FragmentPath"]);
    const p = Object.fromEntries(r.stdout.split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
    if (r.code !== 0 || p["LoadState"] === undefined) return { text, loaded: false, state: "the user manager did not answer" };
    const loaded = p["LoadState"] === "loaded";
    const origin = p["FragmentPath"];
    return { text, loaded, ...(origin === undefined || origin === "" ? {} : { origin }), state: loaded ? `${p["ActiveState"]} (${p["SubState"]}), ${p["UnitFileState"]}${p["MainPID"] !== undefined && p["MainPID"] !== "0" ? `, pid ${p["MainPID"]}` : ""}` : p["LoadState"] };
  }
  // A failed query does not say why in a form to rely on (Windows translates it), so the list of
  // every task decides between "no such task" and a real failure, which is reported.
  const r = await ran(schtasks(w), ["/Query", "/TN", at.where, "/XML"]);
  const list = await ran(schtasks(w), ["/Query", "/FO", "CSV", "/NH"]);
  const row = list.stdout.split(/\r?\n/).find((l) => l.startsWith(`"\\${at.where}"`));
  if (r.code !== 0) {
    if (list.code === 0 && row === undefined) return { text: undefined, loaded: false, state: "no such task" };
    throw new StepFailed(`schtasks could not read the task ${JSON.stringify(at.where)}: ${sanitizeForDisplay(said(r))}`);
  }
  // The status column is in the system's language; it is shown as Windows gives it.
  return { text: r.stdout, loaded: true, state: /"([^"]*)"\s*$/.exec(row ?? "")?.[1] ?? "registered" };
}
