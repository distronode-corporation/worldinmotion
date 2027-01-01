// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { nightWatch, NIGHT_WATCH_USAGE, type NightWatchDeps, type NightWatchFlags } from "../src/command.ts";
import type { RunProgram } from "../src/secrets.ts";
import { markOf, recorded, type ServiceSystem } from "../src/service.ts";
import { baseConfig, Clock, scratch } from "./helpers.ts";

const F: NightWatchFlags = { dryRun: false };
const DRY: NightWatchFlags = { dryRun: true };
const NONE: RunProgram = () => Promise.reject(new Error("unused"));
const MESH = Buffer.alloc(16, 7).toString("base64url");
const NODE = "/usr/bin/node";
const WIM = "/usr/lib/node_modules/worldinmotion/wim.mjs";
const WIN_NODE = "C:\\Program Files\\nodejs\\node.exe";
const WIN_WIM = "C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\worldinmotion\\wim.mjs";
const TASK = "worldinmotion night watch (me@PC)";
const PLIST = "/Users/me/Library/LaunchAgents/dev.worldinmotion.night-watch.plist";
const UNIT = "/home/me/.config/systemd/user/wim-night-watch.service";

type Result = { code: number | null; stdout: string; stderr: string };

/**
 * A machine with a service manager that keeps what it is told: launchd's loaded jobs, systemd's
 * enabled and active units, Windows' tasks. `fail` makes the command whose words contain it fail.
 */
class Machine {
  readonly files = new Map<string, string>();
  readonly ran: string[] = [];
  readonly removed: string[] = [];
  readonly present = new Set<string>([NODE, WIM, WIN_NODE, WIN_WIM, "/usr/bin/systemctl"]);
  loaded = false;
  enabled = false;
  active = false;
  task: string | undefined;
  fail: string | undefined;
  throwOn: string | undefined;
  listFails = false;
  printOut = `\tpath = ${PLIST}\n\tstate = running\n\tstdout path = /Users/me/Library/Logs/wim-night-watch.log\n\tpid = 4321\n`;
  showOut: string | undefined;
  readonly sys: ServiceSystem;

  constructor(platform: string, uid: number | undefined = platform === "win32" ? undefined : 501) {
    this.sys = {
      platform,
      uid,
      run: (cmd, args) => this.run(cmd, [...args]),
      exists: (p) => Promise.resolve(this.files.has(p) || this.present.has(p)),
      read: (p) => Promise.resolve(this.files.get(p)),
      write: (p, t) => (this.files.set(p, t), Promise.resolve()),
      writeTask: (p, t) => (this.files.set(p, t), Promise.resolve()),
      remove: (p) => (this.files.delete(p), this.removed.push(p), Promise.resolve()),
    };
  }

  private run(cmd: string, args: string[]): Promise<Result> {
    const line = [cmd, ...args].join(" ");
    this.ran.push(line);
    if (this.throwOn !== undefined && line.includes(this.throwOn)) return Promise.reject(new Error("spawn EACCES"));
    if (this.fail !== undefined && line.includes(this.fail)) return Promise.resolve({ code: 5, stdout: "", stderr: "it went wrong\u001b[31m" });
    const ok = (stdout = ""): Promise<Result> => Promise.resolve({ code: 0, stdout, stderr: "" });
    const no = (): Promise<Result> => Promise.resolve({ code: 1, stdout: "", stderr: "" });
    const verb = args[0] === "--user" ? args[1] : args[0];
    switch (verb) {
      case "print":
        return this.loaded ? ok(this.printOut) : Promise.resolve({ code: 113, stdout: "", stderr: "not found" });
      case "bootout":
        return this.loaded ? ((this.loaded = false), ok()) : Promise.resolve({ code: 3, stdout: "", stderr: "No such process" });
      case "bootstrap":
        this.loaded = true;
        return ok();
      case "daemon-reload":
        return ok();
      case "enable":
        this.enabled = true;
        return ok();
      case "restart":
        this.active = true;
        return ok();
      case "disable":
        this.enabled = this.active = false;
        return ok();
      case "show": {
        if (this.showOut !== undefined) return ok(this.showOut);
        const unit = this.files.has(UNIT);
        return ok(`LoadState=${unit ? "loaded" : "not-found"}\nActiveState=${this.active ? "active" : "inactive"}\nSubState=${this.active ? "running" : "dead"}\nUnitFileState=${this.enabled ? "enabled" : "disabled"}\nMainPID=${this.active ? 77 : 0}\nFragmentPath=${unit ? UNIT : ""}\n`);
      }
      case "/End":
        return this.task === undefined ? no() : ok();
      case "/Create":
        this.task = this.files.get(args[4]!);
        return ok();
      case "/Run":
        return ok();
      case "/Delete":
        this.task = undefined;
        return ok();
      default:
        // /Query: one task as XML, or the list of every task as CSV.
        if (args.includes("/XML")) return this.task === undefined ? no() : ok(this.task);
        if (this.listFails) return no();
        return ok(`"\\Other","N/A","Ready"\r\n${this.task === undefined ? "" : `"\\${TASK}","N/A","Running"\r\n`}`);
    }
  }
}

function setup(platform: string, o: { person?: boolean | null; answer?: string | null; launch?: NightWatchDeps["launch"] | null; env?: Record<string, string>; uid?: number; config?: Record<string, unknown> } = {}) {
  const dir = scratch();
  const win = platform === "win32";
  // A Windows path needs its drive (or is UNC); a POSIX host's /tmp/... is //tmp/... to win32 then,
  // the same directory to POSIX.
  const state = win && join(dir, "state").startsWith("/") ? `/${join(dir, "state")}` : join(dir, "state");
  const text = JSON.stringify({ ...baseConfig(), stateDir: state, ...o.config });
  writeFileSync(join(dir, "nw.json"), text, { mode: 0o600 });
  const m = new Machine(platform, o.uid);
  const out: string[] = [];
  const err: string[] = [];
  const asked: string[] = [];
  const clock = new Clock();
  const home = win ? "C:\\Users\\me" : platform === "darwin" ? "/Users/me" : "/home/me";
  // The config path the service names must be absolute on the platform it is made for. A host path
  // is not on every host (the Windows runner's D:\\... is no POSIX path), so for macOS and Linux the
  // config is a POSIX path read through readFile; Windows takes a host path, read from disk.
  const arg = win ? "nw.json" : `${home}/nw.json`;
  const deps: NightWatchDeps = {
    env: o.env ?? (win ? { USERNAME: "me", USERDOMAIN: "PC" } : {}),
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    fetch: (() => Promise.reject(new Error("no network"))) as typeof fetch,
    now: clock.now,
    steady: clock.steady,
    sleep: clock.sleep,
    run: NONE,
    readFile: (p) => (p === arg ? Promise.resolve(text) : Promise.reject(new Error("unused"))),
    ...(win ? { absolute: (p: string) => join(dir, p) } : {}),
    home,
    service: m.sys,
    ...(o.person === null ? {} : { notPerson: () => (o.person === false ? "an agent's variables are set" : undefined) }),
    ...(o.answer === null ? {} : { prompt: (q: string) => (asked.push(q), Promise.resolve(o.answer ?? "y")) }),
    ...(o.launch === null ? {} : { launch: o.launch ?? ((w) => Promise.resolve(w === "bad" ? "--wim bad cannot be found" : win ? { node: WIN_NODE, script: WIN_WIM } : { node: NODE, script: WIM })) }),
  };
  const cfg = win ? join(dir, "nw.json") : arg;
  return { dir, cfg, arg, m, out, err, asked, deps };
}

const mutating = (ran: readonly string[]): string[] => ran.filter((l) => !/ (print|show) |\/Query/.test(l));

describe("service usage", () => {
  it("refuses a bad usage, and flags its actions do not take", async () => {
    for (const argv of [["service"], ["service", "install"], ["service", "bogus", "nw.json"], ["service", "status", "nw.json"], ["service", "uninstall", "nw.json"], ["service", "constructor"]]) {
      const s = setup("linux");
      expect(await nightWatch(argv, F, s.deps)).toBe(2);
      expect(s.err).toEqual(`wim night-watch: usage: ${NIGHT_WATCH_USAGE}`.split("\n"));
    }
    for (const [argv, flags, line] of [
      [["service", "install", "nw.json"], { ...F, json: true }, "--json is not an option of service install"],
      [["service", "uninstall"], { ...F, wim: "/x" }, "--wim is not an option of service uninstall"],
      [["service", "status"], DRY, "--dry-run is not an option of service status"],
    ] as const) {
      const s = setup("linux");
      expect(await nightWatch(argv, flags, s.deps)).toBe(2);
      expect(s.err).toEqual([`wim night-watch: ${line}`]);
    }
    expect(NIGHT_WATCH_USAGE).toContain("wim night-watch service install <config.json> [--dry-run] [--wim <path>]");
  });

  it("lets only the person install or uninstall; anyone may preview or read the status", async () => {
    for (const [person, why] of [[false, "an agent's variables are set"], [null, "this wim cannot tell"]] as const) {
      for (const [argv, action] of [[["service", "install", "/home/me/nw.json"], "install"], [["service", "uninstall"], "uninstall"]] as const) {
        const s = setup("linux", { person });
        expect(await nightWatch(argv, F, s.deps)).toBe(2);
        expect(s.err).toEqual([`wim night-watch: only the person can ${action} the night watch service, at a terminal: ${why}. --dry-run shows what it would do.`]);
        expect(s.m.ran).toEqual([]);
        expect(s.m.files.size).toBe(0);
        const d = setup("linux", { person });
        expect(await nightWatch(argv, DRY, d.deps)).toBe(0);
      }
      const t = setup("linux", { person });
      expect(await nightWatch(["service", "status"], F, t.deps)).toBe(0);
    }
  });

  it("refuses without a service system, on another platform, without a uid on macOS, and without systemctl", async () => {
    const s = setup("linux");
    const { service: _, ...rest } = s.deps;
    expect(await nightWatch(["service", "status"], F, rest)).toBe(2);
    expect(s.err).toEqual(["wim night-watch: this wim cannot install a service"]);
    const b = setup("freebsd");
    expect(await nightWatch(["service", "status"], F, b.deps)).toBe(2);
    expect(b.err).toEqual(["wim night-watch: a night watch service is made on macOS, Linux and Windows only; on freebsd, run wim night-watch run under your own service manager"]);
    const m = new Machine("darwin");
    const d = setup("darwin");
    expect(await nightWatch(["service", "status"], F, { ...d.deps, service: { ...m.sys, uid: undefined } })).toBe(2);
    expect(d.err).toEqual(["wim night-watch: this wim cannot tell your user id, which launchd needs"]);
    const l = setup("linux");
    l.m.present.delete("/usr/bin/systemctl");
    expect(await nightWatch(["service", "status"], F, l.deps)).toBe(2);
    expect(l.err).toEqual(["wim night-watch: systemctl is not in /usr/bin/systemctl or /bin/systemctl, so this Linux has no systemd user manager to run the service; run wim night-watch run under your own service manager"]);
    // Before a merged /usr, systemctl is in /bin.
    l.m.present.add("/bin/systemctl");
    expect(await nightWatch(["service", "status"], F, l.deps)).toBe(0);
    expect(l.m.ran).toEqual(["/bin/systemctl --user show wim-night-watch.service --property=LoadState,ActiveState,SubState,UnitFileState,MainPID,FragmentPath"]);
  });
});

describe("service install", () => {
  it("previews a systemd unit on a dry run, writing and changing nothing", async () => {
    const s = setup("linux");
    expect(await nightWatch(["service", "install", s.arg], DRY, { ...s.deps, mesh: MESH })).toBe(0);
    expect(s.out[0]).toBe("wim night-watch service install (dry run: nothing is written or changed)");
    expect(s.out[1]).toBe(`The service runs: ${NODE} ${WIM} night-watch run ${s.cfg} --mesh ${MESH}`);
    expect(s.out).toContain(`ExecStart="${NODE}" "${WIM}" "night-watch" "run" "${s.cfg}" "--mesh" "${MESH}"`);
    expect(s.out).toContain("3. run /usr/bin/systemctl --user enable wim-night-watch.service");
    expect(s.m.files.size).toBe(0);
    expect(mutating(s.m.ran)).toEqual([]);
    expect(s.asked).toEqual([]);
  });

  it("installs on Linux after a typed yes, replaces its own unit, and uninstalls it exactly, twice", async () => {
    const s = setup("linux");
    expect(await nightWatch(["service", "install", s.arg], F, s.deps)).toBe(0);
    expect(s.asked).toEqual(["Install this service? [y/N] "]);
    const unit = "/home/me/.config/systemd/user/wim-night-watch.service";
    expect(recorded(s.m.files.get(unit)!)).toEqual([NODE, WIM, "night-watch", "run", s.cfg]);
    expect(mutating(s.m.ran)).toEqual(["/usr/bin/systemctl --user daemon-reload", "/usr/bin/systemctl --user enable wim-night-watch.service", "/usr/bin/systemctl --user restart wim-night-watch.service"]);
    expect(s.out.at(-1)).toBe(`installed: ${unit}. It runs now and at each log in. Check it with wim night-watch service status, then wim night-watch status <config> until a recent pass shows.`);
    expect(await nightWatch(["service", "status"], F, s.deps)).toBe(0);
    expect(s.out.slice(-3)).toEqual([`service: ${unit}, active (running), enabled, pid 77`, `runs: ${NODE} ${WIM} night-watch run ${s.cfg}`, "output: journalctl --user -u wim-night-watch.service"]);
    // Again: the one installed is replaced.
    expect(await nightWatch(["service", "install", s.arg], F, s.deps)).toBe(0);
    expect(s.out).toContain("It replaces the one installed now (active (running), enabled, pid 77).");
    s.m.ran.length = 0;
    expect(await nightWatch(["service", "uninstall"], F, s.deps)).toBe(0);
    expect(s.asked.at(-1)).toBe("Stop and remove this service? Nothing watches your alerts after that. [y/N] ");
    expect(mutating(s.m.ran)).toEqual(["/usr/bin/systemctl --user disable --now wim-night-watch.service", "/usr/bin/systemctl --user daemon-reload"]);
    expect(s.m.removed).toEqual([unit]);
    expect(s.m.files.size).toBe(0);
    expect(s.out.at(-1)).toBe(`removed: ${unit}`);
    expect(await nightWatch(["service", "uninstall"], F, s.deps)).toBe(0);
    expect(s.out.at(-1)).toBe(`no night watch service is installed at ${unit} (not-found); nothing to remove`);
    expect(await nightWatch(["service", "status"], { ...F, json: true }, s.deps)).toBe(0);
    expect(JSON.parse(s.out.at(-1)!)).toEqual({ installed: false, ours: false, kind: "systemd", where: unit, log: "journalctl --user -u wim-night-watch.service", state: "not-found", argv: null, missing: [] });
  });

  it("installs on macOS into the GUI domain, and uninstalls, keeping the log", async () => {
    const s = setup("darwin");
    const plist = "/Users/me/Library/LaunchAgents/dev.worldinmotion.night-watch.plist";
    expect(await nightWatch(["service", "install", s.arg], F, s.deps)).toBe(0);
    expect(mutating(s.m.ran)).toEqual(["/bin/launchctl bootout gui/501/dev.worldinmotion.night-watch", `/bin/launchctl bootstrap gui/501 ${plist}`]);
    expect(s.m.files.get(plist)).toContain(`<string>${s.cfg}</string>`);
    expect(await nightWatch(["service", "status"], F, s.deps)).toBe(0);
    expect(s.out.at(-3)).toBe(`service: ${plist}, running, pid 4321`);
    s.m.printOut = "no such lines";
    expect(await nightWatch(["service", "status"], F, s.deps)).toBe(0);
    expect(s.out.at(-3)).toBe(`service: ${plist}, loaded`);
    s.m.printOut = "\tstate = waiting\n";
    expect(await nightWatch(["service", "status"], F, s.deps)).toBe(0);
    expect(s.out.at(-3)).toBe(`service: ${plist}, waiting`);
    expect(await nightWatch(["service", "uninstall"], F, s.deps)).toBe(0);
    expect(s.m.loaded).toBe(false);
    expect(s.out.at(-1)).toBe(`removed: ${plist} (its log /Users/me/Library/Logs/wim-night-watch.log is kept)`);
    expect(await nightWatch(["service", "uninstall"], DRY, s.deps)).toBe(0);
    expect(s.out.at(-1)).toBe(`no night watch service is installed at ${plist} (not loaded); nothing to remove`);
  });

  it("installs on Windows as a logon task, its XML file removed once schtasks has read it", async () => {
    const s = setup("win32");
    expect(await nightWatch(["service", "install", s.arg], F, s.deps)).toBe(0);
    const xmlFile = mutating(s.m.ran).find((l) => l.includes("/Create"))!.split(" /XML ")[1]!.replace(/ \/F$/, "");
    // Each install its own file, so two at once never register each other's task.
    expect(xmlFile).toMatch(/[\\/]service-task-[0-9a-f]{12}\.xml$/);
    expect(s.m.files.has(xmlFile)).toBe(false);
    expect(s.m.removed).toEqual([xmlFile]);
    expect(recorded(s.m.task!)).toEqual([WIN_NODE, WIN_WIM, "night-watch", "run", s.cfg]);
    expect(s.m.task).toContain(`<Command>${WIN_NODE}</Command>`);
    expect(mutating(s.m.ran).map((l) => l.split(" ")[1])).toEqual(["/End", "/Create", "/Run"]);
    expect(await nightWatch(["service", "status"], F, s.deps)).toBe(0);
    expect(s.out.at(-3)).toBe(`service: ${TASK}, Running`);
    s.m.listFails = true;
    expect(await nightWatch(["service", "status"], F, s.deps)).toBe(0);
    expect(s.out.at(-3)).toBe(`service: ${TASK}, registered`);
    s.m.listFails = false;
    expect(await nightWatch(["service", "uninstall"], F, s.deps)).toBe(0);
    expect(s.m.task).toBeUndefined();
    expect(s.out.at(-1)).toBe(`removed: ${TASK}`);
    expect(await nightWatch(["service", "uninstall"], F, s.deps)).toBe(0);
    expect(s.out.at(-1)).toBe(`no night watch service is installed at ${TASK} (no such task); nothing to remove`);
  });

  it("refuses a Windows task when it cannot tell whether one is there, or cannot name the user", async () => {
    const s = setup("win32");
    s.m.listFails = true;
    expect(await nightWatch(["service", "status"], F, s.deps)).toBe(1);
    expect(s.err).toEqual([`wim night-watch: schtasks could not read the task "${TASK}": exit code 1`]);
    // The task's name carries its user, so status and uninstall need USERNAME too.
    for (const argv of [["service", "install", "nw.json"], ["service", "status"], ["service", "uninstall"]]) {
      const u = setup("win32", { env: {} });
      expect(await nightWatch(argv, argv[1] === "status" ? F : DRY, u.deps)).toBe(2);
      expect(u.err).toEqual(["wim night-watch: USERNAME is not set, so the scheduled task cannot name its user"]);
    }
    // Without a domain the name is the user's alone.
    const n = setup("win32", { env: { USERNAME: "me" } });
    expect(await nightWatch(["service", "install", n.arg], DRY, n.deps)).toBe(0);
    expect(n.out).toContain('4. run C:\\Windows\\System32\\schtasks.exe /Run /TN "worldinmotion night watch (me)"');
    const p = setup("win32", { launch: () => Promise.resolve({ node: WIN_NODE, script: "C:\\100%\\wim.mjs" }) });
    expect(await nightWatch(["service", "install", p.arg], DRY, p.deps)).toBe(2);
    expect(p.err).toEqual(["wim night-watch: a scheduled task expands %NAME% in its command and arguments, with no way to escape it: use paths without a % sign"]);
  });

  it("changes nothing unless the answer is a typed yes", async () => {
    for (const answer of ["", "n", "yes please", null] as const) {
      const s = setup("linux", { answer });
      expect(await nightWatch(["service", "install", s.arg], F, s.deps)).toBe(1);
      expect(s.err).toEqual(["wim night-watch: nothing changed."]);
      expect(s.m.files.size).toBe(0);
      expect(mutating(s.m.ran)).toEqual([]);
    }
    const y = setup("linux", { answer: " YES " });
    expect(await nightWatch(["service", "install", y.arg], F, y.deps)).toBe(0);
    const n = setup("linux", { answer: "n" });
    n.m.files.set("/home/me/.config/systemd/user/wim-night-watch.service", `# ${markOf([NODE, WIM])}\n`);
    expect(await nightWatch(["service", "uninstall"], F, n.deps)).toBe(1);
    expect(n.m.files.size).toBe(1);
  });

  it("never touches a unit it did not write", async () => {
    const s = setup("linux");
    const unit = "/home/me/.config/systemd/user/wim-night-watch.service";
    s.m.files.set(unit, "[Service]\nExecStart=/my/own\n");
    const line = `wim night-watch: ${unit} is there but was not written by wim night-watch service install (a unit saved from wim night-watch units, perhaps): stop and remove it yourself, then run this again`;
    expect(await nightWatch(["service", "install", s.arg], F, s.deps)).toBe(2);
    expect(s.err).toEqual([line]);
    expect(await nightWatch(["service", "uninstall"], F, s.deps)).toBe(2);
    expect(s.err.at(-1)).toBe(line);
    expect(s.m.files.get(unit)).toBe("[Service]\nExecStart=/my/own\n");
    expect(mutating(s.m.ran)).toEqual([]);
    expect(await nightWatch(["service", "status"], F, s.deps)).toBe(0);
    expect(s.out).toContain("it was not written by wim night-watch service install");
    // A mark that does not read is still this install's: it can be removed.
    s.m.files.set(unit, "# wim-night-watch-service v1 e30=\n");
    expect(await nightWatch(["service", "status"], { ...F, json: true }, s.deps)).toBe(0);
    expect(JSON.parse(s.out.at(-1)!)).toMatchObject({ installed: true, ours: true, argv: null });
    expect(await nightWatch(["service", "status"], F, s.deps)).toBe(0);
    expect(s.out).toContain("its record of the command it runs does not read");
    expect(await nightWatch(["service", "uninstall"], F, s.deps)).toBe(0);
    expect(s.m.files.size).toBe(0);
  });

  it("refuses a relative state directory, which the service, started elsewhere, would not find", async () => {
    const s = setup("linux", { config: { stateDir: "state" } });
    expect(await nightWatch(["service", "install", s.arg], DRY, s.deps)).toBe(2);
    expect(s.err).toEqual([`wim night-watch: the config's stateDir "state" is relative, and the service does not start in this directory: make it absolute, or start it with ~/`]);
    expect(mutating(s.m.ran)).toEqual([]);
  });

  it("checks the state directory on macOS and Linux too, after the yes and before writing anything", async () => {
    for (const platform of ["darwin", "linux"]) {
      // The watcher would refuse it at every start: owned by another uid than this one.
      const s = setup(platform);
      expect(await nightWatch(["service", "install", s.arg], F, { ...s.deps, uid: 12345 })).toBe(2);
      expect(s.asked).toEqual(["Install this service? [y/N] "]);
      expect(s.err).toHaveLength(1);
      expect(s.err[0]).toMatch(/^wim night-watch: the state directory .* is refused: it is owned by uid \d+, not by you \(12345\)$/);
      expect(s.m.files.size).toBe(0);
      expect(mutating(s.m.ran)).toEqual([]);
    }
  });

  it("refuses to replace or remove a service its manager has loaded with no file where install puts it", async () => {
    const plist = "/Users/me/Library/LaunchAgents/dev.worldinmotion.night-watch.plist";
    const unit = "/home/me/.config/systemd/user/wim-night-watch.service";
    const line = (where: string, state: string) => `wim night-watch: a night watch service is loaded (${state}) but ${where} is not there, so it is not one wim night-watch service install can vouch for: stop and remove it yourself, then run this again`;
    const d = setup("darwin");
    d.m.loaded = true;
    const l = setup("linux");
    l.m.showOut = "LoadState=loaded\nActiveState=active\nSubState=running\nUnitFileState=enabled\nMainPID=9\n";
    for (const [s, where, state] of [[d, plist, "running, pid 4321"], [l, unit, "active (running), enabled, pid 9"]] as const) {
      expect(await nightWatch(["service", "install", s.arg], F, s.deps)).toBe(2);
      expect(await nightWatch(["service", "uninstall"], F, s.deps)).toBe(2);
      expect(await nightWatch(["service", "uninstall"], DRY, s.deps)).toBe(2);
      expect(s.err).toEqual([line(where, state), line(where, state), line(where, state)]);
      expect(s.asked).toEqual([]);
      expect(s.m.files.size).toBe(0);
      expect(mutating(s.m.ran)).toEqual([]);
    }
    expect(d.m.loaded).toBe(true);
  });

  it("refuses to replace or remove a service its manager loaded from another file than install's", async () => {
    const line = (from: string, where: string, state: string) => `wim night-watch: a night watch service is loaded (${state}) from ${from}, not from ${where}, so it is not one wim night-watch service install can vouch for: stop and remove it yourself, then run this again`;
    const d = setup("darwin");
    expect(await nightWatch(["service", "install", d.arg], F, d.deps)).toBe(0);
    d.m.printOut = "\tpath = /Users/me/elsewhere.plist\n\tstate = running\n";
    const l = setup("linux");
    expect(await nightWatch(["service", "install", l.arg], F, l.deps)).toBe(0);
    l.m.showOut = "LoadState=loaded\nActiveState=active\nSubState=running\nUnitFileState=enabled\nFragmentPath=/etc/systemd/user/wim-night-watch.service\n";
    for (const [s, from, where, state] of [[d, "/Users/me/elsewhere.plist", PLIST, "running"], [l, "/etc/systemd/user/wim-night-watch.service", UNIT, "active (running), enabled"]] as const) {
      s.m.ran.length = 0;
      expect(await nightWatch(["service", "install", s.arg], F, s.deps)).toBe(2);
      expect(await nightWatch(["service", "uninstall"], F, s.deps)).toBe(2);
      expect(s.err).toEqual([line(from, where, state), line(from, where, state)]);
      expect(mutating(s.m.ran)).toEqual([]);
      expect(s.m.files.size).toBe(1);
    }
  });

  it("refuses a relative TLS file of a webhook source, which the service would not find", async () => {
    const hook = { type: "alertmanager-webhook", name: "am", listen: "127.0.0.1:9096", tokenSecret: "AM_TOKEN" };
    const prom = { type: "prometheus", name: "prom", url: "https://prom.example.com/api/v1/alerts" };
    for (const [tls, bad] of [[{ certPath: "cert.pem", keyPath: "/etc/k.pem" }, "cert.pem"], [{ certPath: "/etc/c.pem", keyPath: "./key.pem" }, "./key.pem"]] as const) {
      const s = setup("linux", { config: { sources: [prom, { ...hook, tls }] } });
      expect(await nightWatch(["service", "install", s.arg], DRY, s.deps)).toBe(2);
      expect(s.err).toEqual([`wim night-watch: source am: its TLS file ${JSON.stringify(bad)} is relative, and the service does not start in this directory: make it absolute`]);
    }
    const ok = setup("linux", { config: { sources: [prom, hook, { ...hook, name: "am2", tls: { certPath: "/etc/c.pem", keyPath: "/etc/k.pem" } }] } });
    expect(await nightWatch(["service", "install", ok.arg], DRY, ok.deps)).toBe(0);
  });

  it("refuses a Windows path with no drive, which the task, started on another drive, would read elsewhere", async () => {
    const hook = { type: "alertmanager-webhook", name: "am", listen: "127.0.0.1:9096", tokenSecret: "AM_TOKEN" };
    for (const bad of ["\\certs\\c.pem", "/certs/c.pem"]) {
      const s = setup("win32", { config: { sources: [{ ...hook, tls: { certPath: bad, keyPath: "C:\\certs\\k.pem" } }] } });
      expect(await nightWatch(["service", "install", s.arg], DRY, s.deps)).toBe(2);
      expect(s.err).toEqual([`wim night-watch: source am: its TLS file ${JSON.stringify(bad)} is relative, and the service does not start in this directory: make it absolute`]);
      const d = setup("win32", { config: { stateDir: bad.replace("certs", "wim").replace(/[\\/]c\.pem$/, "") } });
      expect(await nightWatch(["service", "install", d.arg], DRY, d.deps)).toBe(2);
      expect(d.err).toHaveLength(1);
      expect(d.err[0]).toMatch(/^wim night-watch: the config's stateDir ".+" is relative/);
    }
    // A drive or a UNC share is fine; on macOS and Linux a rooted path is.
    const ok = setup("win32", { config: { sources: [{ ...hook, tls: { certPath: "D:/certs/c.pem", keyPath: "\\\\files\\certs\\k.pem" } }] } });
    expect(await nightWatch(["service", "install", ok.arg], DRY, ok.deps)).toBe(0);
    const l = setup("linux", { config: { sources: [{ ...hook, tls: { certPath: "/certs/c.pem", keyPath: "/certs/k.pem" } }] } });
    expect(await nightWatch(["service", "install", l.arg], DRY, l.deps)).toBe(0);
  });

  it("refuses a config with a session when the service would use another wim home than this one", async () => {
    const homes = { now: "/srv/wim-b", service: "/home/me/.config/worldinmotion" };
    const s = setup("linux", { config: { session: { to: "oncall@laptop" } } });
    expect(await nightWatch(["service", "install", s.arg], DRY, { ...s.deps, wimHomes: homes })).toBe(2);
    expect(s.err).toEqual([
      "wim night-watch: the config names a session, whose grant is in /srv/wim-b, and the service would use /home/me/.config/worldinmotion: it starts without this shell's WIM_HOME, CLAUDE_CONFIG_DIR and XDG_CONFIG_HOME. Run wim night-watch run under your own service manager with them set",
    ]);
    // The same home, or no session, is fine.
    expect(await nightWatch(["service", "install", s.arg], DRY, { ...s.deps, wimHomes: { ...homes, now: homes.service } })).toBe(0);
    const n = setup("linux");
    expect(await nightWatch(["service", "install", n.arg], DRY, { ...n.deps, wimHomes: homes })).toBe(0);
  });

  it("takes another spelling of the service's wim home as the same home", async () => {
    const l = setup("linux", { config: { session: { to: "oncall@laptop" } } });
    for (const now of ["/home/me/.config/worldinmotion/", "/home/me//.config/./worldinmotion", "/home/me/x/../.config/worldinmotion"]) {
      expect(await nightWatch(["service", "install", l.arg], DRY, { ...l.deps, wimHomes: { now, service: "/home/me/.config/worldinmotion" } })).toBe(0);
    }
    // Windows paths are case-blind and take either slash; POSIX ones are case-sensitive.
    const w = setup("win32", { config: { session: { to: "oncall@laptop" } } });
    expect(await nightWatch(["service", "install", w.arg], DRY, { ...w.deps, wimHomes: { now: "c:/users/me/appdata/roaming/worldinmotion\\", service: "C:\\Users\\me\\AppData\\Roaming\\worldinmotion" } })).toBe(0);
    expect(await nightWatch(["service", "install", l.arg], DRY, { ...l.deps, wimHomes: { now: "/home/me/.config/WorldInMotion", service: "/home/me/.config/worldinmotion" } })).toBe(2);
    expect(l.err).toHaveLength(1);
  });

  it("removes a launch agent's file only once launchd has let the agent go, and boots out only a loaded one", async () => {
    const s = setup("darwin");
    const plist = "/Users/me/Library/LaunchAgents/dev.worldinmotion.night-watch.plist";
    expect(await nightWatch(["service", "install", s.arg], F, s.deps)).toBe(0);
    s.m.ran.length = 0;
    s.m.fail = "bootout";
    expect(await nightWatch(["service", "uninstall"], F, s.deps)).toBe(1);
    expect(s.err).toEqual(["wim night-watch: /bin/launchctl bootout gui/501/dev.worldinmotion.night-watch failed: it went wrong<U+001B>[31m", "wim night-watch: the steps after it were not done"]);
    expect(s.m.files.has(plist)).toBe(true);
    expect(s.m.removed).toEqual([]);
    // Not loaded (booted out by hand, say): there is nothing to boot out, and the file goes.
    s.m.fail = undefined;
    s.m.loaded = false;
    s.m.ran.length = 0;
    expect(await nightWatch(["service", "uninstall"], F, s.deps)).toBe(0);
    expect(mutating(s.m.ran)).toEqual([]);
    expect(s.m.removed).toEqual([plist]);
  });

  it("refuses to install, uninstall or report on macOS when launchctl cannot say whether the agent is loaded", async () => {
    const s = setup("darwin");
    const plist = "/Users/me/Library/LaunchAgents/dev.worldinmotion.night-watch.plist";
    expect(await nightWatch(["service", "install", s.arg], F, s.deps)).toBe(0);
    s.m.removed.length = 0;
    for (const [how, said] of [["throwOn", "spawn EACCES"], ["fail", "it went wrong<U+001B>[31m"]] as const) {
      s.m[how] = "print";
      s.m.ran.length = 0;
      s.err.length = 0;
      for (const argv of [["service", "uninstall"], ["service", "status"], ["service", "install", s.arg]]) expect(await nightWatch(argv, F, s.deps)).toBe(1);
      expect(s.err).toEqual(Array(3).fill(`wim night-watch: launchctl could not say whether dev.worldinmotion.night-watch is loaded: ${said}`));
      expect(mutating(s.m.ran)).toEqual([]);
      expect(s.m.files.has(plist)).toBe(true);
      expect(s.m.removed).toEqual([]);
      s.m[how] = undefined;
    }
  });

  it("says when the Node.js or wim the service names is gone", async () => {
    const s = setup("linux");
    expect(await nightWatch(["service", "install", s.arg], F, s.deps)).toBe(0);
    s.m.present.delete(WIM);
    expect(await nightWatch(["service", "status"], F, s.deps)).toBe(0);
    expect(s.out).toContain(`MISSING: ${WIM}; run wim night-watch service install again from the wim you use now`);
    expect(await nightWatch(["service", "status"], { ...F, json: true }, s.deps)).toBe(0);
    expect(JSON.parse(s.out.at(-1)!)).toMatchObject({ installed: true, ours: true, missing: [WIM], state: "active (running), enabled, pid 77" });
  });

  it("reads systemd's answer when the manager cannot be reached or leaves fields out", async () => {
    const s = setup("linux");
    s.m.showOut = "";
    expect(await nightWatch(["service", "status"], F, s.deps)).toBe(0);
    expect(s.out.at(-1)).toBe("service: not installed (/home/me/.config/systemd/user/wim-night-watch.service: the user manager did not answer)");
    s.m.showOut = "LoadState=loaded\nActiveState=active\nSubState=running\nUnitFileState=enabled\n";
    s.m.files.set("/home/me/.config/systemd/user/wim-night-watch.service", `# ${markOf([NODE, WIM])}`);
    expect(await nightWatch(["service", "status"], F, s.deps)).toBe(0);
    expect(s.out).toContain("service: /home/me/.config/systemd/user/wim-night-watch.service, active (running), enabled");
    s.m.throwOn = "show";
    expect(await nightWatch(["service", "status"], F, s.deps)).toBe(0);
    expect(s.out.at(-3)).toBe("service: /home/me/.config/systemd/user/wim-night-watch.service, the user manager did not answer");
  });

  it("stops at a step that fails, says which and what it said, and removes the task file anyway", async () => {
    const s = setup("linux");
    s.m.fail = "enable";
    expect(await nightWatch(["service", "install", s.arg], F, s.deps)).toBe(1);
    expect(s.err).toEqual([
      "wim night-watch: /usr/bin/systemctl --user enable wim-night-watch.service failed: it went wrong<U+001B>[31m",
      "wim night-watch: the steps after it were not done; wim night-watch service uninstall removes what was",
    ]);
    expect(mutating(s.m.ran).some((l) => l.includes("restart"))).toBe(false);
    s.m.fail = "disable";
    expect(await nightWatch(["service", "uninstall"], F, s.deps)).toBe(1);
    expect(s.err.slice(-1)).toEqual(["wim night-watch: the steps after it were not done"]);
    const w = setup("win32");
    w.m.throwOn = "/Create";
    expect(await nightWatch(["service", "install", w.arg], F, w.deps)).toBe(1);
    expect(w.err[0]).toMatch(/schtasks\.exe \/Create .* failed: spawn EACCES$/);
    expect(w.m.removed).toHaveLength(1);
    expect(w.m.files.size).toBe(0);
  });

  it("previews an uninstall without changing anything, and finds the home directory itself", async () => {
    const s = setup("linux");
    expect(await nightWatch(["service", "install", s.arg], F, s.deps)).toBe(0);
    s.m.ran.length = 0;
    expect(await nightWatch(["service", "uninstall"], DRY, { ...s.deps, notPerson: () => "an agent's variables are set" })).toBe(0);
    expect(s.out.slice(-5)).toEqual([
      "wim night-watch service uninstall (dry run: nothing is removed or changed): the service is active (running), enabled, pid 77",
      "Steps, in order (no shell; each program by its path):",
      "1. run /usr/bin/systemctl --user disable --now wim-night-watch.service",
      "2. remove /home/me/.config/systemd/user/wim-night-watch.service",
      "3. run /usr/bin/systemctl --user daemon-reload",
    ]);
    expect(mutating(s.m.ran)).toEqual([]);
    expect(s.m.files.size).toBe(1);
    const { home: _, ...rest } = s.deps;
    expect(await nightWatch(["service", "status"], { ...F, json: true }, rest)).toBe(0);
    expect(JSON.parse(s.out.at(-1)!).where).toMatch(/\/\.config\/systemd\/user\/wim-night-watch\.service$/);
  });

  it("passes on an error that is not a step's", async () => {
    const s = setup("linux");
    s.m.sys.write = () => Promise.reject(new Error("disk full"));
    await expect(nightWatch(["service", "install", s.arg], F, s.deps)).rejects.toThrow("disk full");
  });

  it("refuses without a standalone wim, with a bad mesh, a bad config, or a path a unit cannot carry", async () => {
    const a = setup("linux", { launch: null });
    expect(await nightWatch(["service", "install", a.arg], DRY, a.deps)).toBe(2);
    expect(a.err).toEqual(["wim night-watch: the service needs a standalone wim: this wim cannot look for one"]);
    const b = setup("linux");
    expect(await nightWatch(["service", "install", b.arg], { ...DRY, wim: "bad" }, b.deps)).toBe(2);
    expect(b.err).toEqual(["wim night-watch: the service needs a standalone wim: --wim bad cannot be found"]);
    const c = setup("linux");
    expect(await nightWatch(["service", "install", c.arg], DRY, { ...c.deps, mesh: "m1" })).toBe(2);
    expect(c.err).toEqual(["wim night-watch: --mesh or WIM_MESH is not a mesh id"]);
    const d = setup("linux", { config: { v: 2 } });
    expect(await nightWatch(["service", "install", d.arg], DRY, d.deps)).toBe(2);
    expect(d.err[0]).toBe(`wim night-watch: the config ${d.arg} is refused:`);
    const e = setup("linux", { launch: () => Promise.resolve({ node: NODE, script: "/opt/w\nExecStartPre=/bin/sh/wim.mjs" }) });
    expect(await nightWatch(["service", "install", e.arg], DRY, e.deps)).toBe(2);
    expect(e.err).toEqual(["wim night-watch: a service argument (the config path, the wim command or the home directory) has a control or invisible character; use a path without one"]);
    // Without `absolute`, the config path stays as given, and a relative one is refused.
    const f = setup("linux");
    expect(await nightWatch(["service", "install", "nw.json"], DRY, { ...f.deps, readFile: () => Promise.resolve(JSON.stringify(baseConfig())) })).toBe(2);
    expect(f.err).toEqual(['wim night-watch: the service needs absolute paths, not "nw.json"']);
    // On macOS the log path under the home directory is checked too.
    const g = setup("darwin");
    expect(await nightWatch(["service", "install", g.arg], DRY, { ...g.deps, home: "/Users/a\u200Db" })).toBe(2);
    expect(g.m.files.size).toBe(0);
  });
});
