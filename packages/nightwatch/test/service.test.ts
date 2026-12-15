// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { argvProblem, installPlan, markOf, preview, realServiceSystem, recorded, SERVICE_MARK, shownWord, taskXml, uninstallPlan, windowsArg, windowsRoot, windowsUser, type ServiceWhere } from "../src/service.ts";
import { scratch } from "./helpers.ts";

/**
 * How the Windows C runtime splits a command line into argv (the rules CommandLineToArgvW
 * documents): whitespace separates; a quote toggles quoting; 2n backslashes before a quote are n
 * backslashes and the quote toggles; 2n+1 are n and a literal quote; other backslashes are literal.
 * The same reference as the VS Code extension's (#316) test, kept here until the two are unified.
 */
function parseWindowsArgs(line: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < line.length) {
    while (line[i] === " " || line[i] === "\t") i += 1;
    if (i >= line.length) break;
    let arg = "";
    let quoted = false;
    for (; i < line.length; i += 1) {
      const c = line[i]!;
      if (!quoted && (c === " " || c === "\t")) break;
      if (c === "\\") {
        let n = 0;
        while (line[i] === "\\") (n += 1), (i += 1);
        if (line[i] === '"') {
          arg += "\\".repeat(Math.floor(n / 2));
          if (n % 2 === 1) arg += '"';
          else quoted = !quoted;
        } else {
          arg += "\\".repeat(n);
          i -= 1;
        }
      } else if (c === '"') quoted = !quoted;
      else arg += c;
    }
    out.push(arg);
  }
  return out;
}

/** Hostile arguments: each must arrive exactly, or be refused before anything is written. */
const HOSTILE = [
  "",
  "trailing\\",
  "with space",
  "space and trailing\\",
  "\\\\server\\share\\",
  "%PATH%",
  "%",
  "$HOME",
  "$$",
  "$(id)",
  "it's",
  "a;b",
  "a&b|c^d<e>f",
  '"',
  'say "hi"',
  'q\\"',
  '\\\\"\\\\',
  "line\nbreak",
  "tab\there",
  "\u00fcn\u00efc\u00f8d\u00e9 \u{1F514}",
  "`backtick`",
  "<&\">",
  "]]>",
  "--",
  "%h %n %%",
];

const LINUX: ServiceWhere = { platform: "linux", home: "/home/me", uid: 1000, env: {}, systemctl: "/usr/bin/systemctl" };
const MAC: ServiceWhere = { platform: "darwin", home: "/Users/me", uid: 501, env: {}, systemctl: "" };
const WIN: ServiceWhere = { platform: "win32", home: "C:\\Users\\me", uid: undefined, env: { USERNAME: "me", USERDOMAIN: "PC" }, systemctl: "" };
const ARGV = ["/usr/bin/node", "/opt/wim/wim.mjs", "night-watch", "run", "/home/me/nw.json"];

const written = (where: ServiceWhere, argv: readonly string[]): string => {
  const step = installPlan(where, argv, "C:\\state\\service-task.xml").steps[0]!;
  return "write" in step ? step.text : "";
};

/** The words of an ExecStart= value as systemd reads them (quoted words, its escapes, then %% and $$). */
function systemdWords(line: string): string[] {
  const out: string[] = [];
  const re = /"((?:[^"\\]|\\.)*)"/g;
  for (let m = re.exec(line); m !== null; m = re.exec(line)) {
    out.push(m[1]!.replace(/\\(.)/g, "$1").replace(/%%/g, "%").replace(/\$\$/g, "$"));
  }
  return out;
}

describe("the service's files", () => {
  it("marks each file with the command it runs, and reads the mark back", () => {
    const mark = markOf(ARGV);
    expect(mark.startsWith(`${SERVICE_MARK} `)).toBe(true);
    // Base64 has no "--", which would end an XML comment.
    expect(mark).not.toContain("--");
    expect(recorded(`x ${mark} y`)).toEqual(ARGV);
    expect(recorded("no mark")).toBeUndefined();
    expect(recorded(`${SERVICE_MARK} ${Buffer.from("{").toString("base64")}`)).toBeNull();
    expect(recorded(`${SERVICE_MARK} ${Buffer.from('["one"]').toString("base64")}`)).toBeNull();
    expect(recorded(`${SERVICE_MARK} ${Buffer.from("[1, 2]").toString("base64")}`)).toBeNull();
    expect(recorded(`${SERVICE_MARK} ${Buffer.from('{"a": 1}').toString("base64")}`)).toBeNull();
  });

  it("writes every hostile argument into a systemd unit as one word that reads back exactly", () => {
    const argv = [...ARGV, ...HOSTILE.filter((a) => !/\n/.test(a))];
    const unit = written(LINUX, argv);
    expect(unit.startsWith(`# ${markOf(argv)}\n[Unit]`)).toBe(true);
    const exec = unit.split("\n").find((l) => l.startsWith("ExecStart="))!;
    expect(systemdWords(exec)).toEqual(argv);
    // Each % and $ is doubled, so no specifier or variable is expanded.
    expect(exec).toContain('"%%h %%n %%%%"');
    expect(exec).toContain('"$$HOME"');
  });

  it("writes every hostile argument into the plist escaped, with the mark in a comment", () => {
    const argv = [...ARGV, ...HOSTILE];
    const plist = written(MAC, argv);
    expect(plist).toContain(`<!-- ${markOf(argv)} -->`);
    expect(plist).toContain("<string>&lt;&amp;&quot;&gt;</string>");
    expect(plist).toContain("<string>]]&gt;</string>");
    expect(plist).toContain("<key>StandardOutPath</key><string>/Users/me/Library/Logs/wim-night-watch.log</string>");
  });

  it("quotes each argument for Windows so the C runtime reads it back exactly", () => {
    expect(HOSTILE.map(windowsArg).slice(0, 5)).toEqual(['""', "trailing\\", '"with space"', '"space and trailing\\\\"', "\\\\server\\share\\"]);
    expect(windowsArg('say "hi"')).toBe('"say \\"hi\\""');
    expect(windowsArg('q\\"')).toBe('"q\\\\\\""');
    expect(parseWindowsArgs(HOSTILE.map(windowsArg).join(" "))).toEqual(HOSTILE);
    for (const a of HOSTILE) expect(parseWindowsArgs(windowsArg(a)), JSON.stringify(a)).toEqual([a]);
  });

  it("writes a task that runs node.exe itself, its arguments quoted and then XML-escaped, as least privilege at log on", () => {
    const argv = ["C:\\Program Files\\nodejs\\node.exe", "C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\worldinmotion\\wim.mjs", "night-watch", "run", 'C:\\a & b\\<n> "w".json'];
    const xml = taskXml(argv, "PC\\me & co");
    expect(xml.split("\r\n")[0]).toBe('<?xml version="1.0" encoding="UTF-16"?>');
    expect(xml).toContain("<Command>C:\\Program Files\\nodejs\\node.exe</Command>");
    const args = /<Arguments>(.*)<\/Arguments>/.exec(xml)![1]!.replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
    expect(parseWindowsArgs(args)).toEqual(argv.slice(1));
    expect(xml).toContain("<UserId>PC\\me &amp; co</UserId>");
    expect(xml).toContain("<LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel>");
    expect(recorded(xml)).toEqual(argv);
  });

  it("refuses what no format can carry, and relative paths", () => {
    const control = "a service argument (the config path, the wim command or the home directory) has a control or invisible character; use a path without one";
    for (const bad of ["a\nb", "a\rb", "a\u2028b", "a\u200Db", "a\u202Eb", "a\u0000b"]) expect(argvProblem([...ARGV, bad], [], "linux")).toBe(control);
    expect(argvProblem(ARGV, ["wim.mjs"], "linux")).toBe('the service needs absolute paths, not "wim.mjs"');
    expect(argvProblem(ARGV, ["C:\\x"], "linux")).toBe('the service needs absolute paths, not "C:\\\\x"');
    expect(argvProblem(ARGV, ["C:\\x", "\\\\server\\x"], "win32")).toBeUndefined();
    expect(argvProblem([...ARGV, "100%"], ARGV.slice(0, 2), "linux")).toBeUndefined();
    expect(argvProblem([...ARGV, "100%"], [], "win32")).toBe("a scheduled task expands %NAME% in its command and arguments, with no way to escape it: use paths without a % sign");
  });

  it("names the Windows user and directory", () => {
    expect(windowsUser({ USERNAME: "me" })).toBe("me");
    expect(windowsUser({ USERNAME: "me", USERDOMAIN: "" })).toBe("me");
    expect(windowsUser({ USERNAME: "me", USERDOMAIN: "PC" })).toBe("PC\\me");
    expect(windowsUser({ USERNAME: "" })).toBeUndefined();
    expect(windowsUser({})).toBeUndefined();
    expect(windowsRoot("D:\\Win")).toBe("D:\\Win");
    expect(windowsRoot("D:\\Win\\..\\x")).toBe("C:\\Windows");
    expect(windowsRoot(undefined)).toBe("C:\\Windows");
  });
});

describe("the plans and their preview", () => {
  it("installs and uninstalls a launch agent in the person's GUI domain", () => {
    const i = installPlan(MAC, ARGV, "unused");
    expect(i.kind).toBe("launchd");
    expect(i.where).toBe("/Users/me/Library/LaunchAgents/dev.worldinmotion.night-watch.plist");
    expect(i.steps.slice(1)).toEqual([
      { run: { cmd: "/bin/launchctl", args: ["bootout", "gui/501/dev.worldinmotion.night-watch"], tolerate: "it fails when no earlier copy is loaded" } },
      { run: { cmd: "/bin/launchctl", args: ["bootstrap", "gui/501", i.where] } },
    ]);
    // Uninstall boots out only an agent launchd has loaded, and a failure to is not ignored.
    expect(uninstallPlan(MAC, true).steps).toEqual([{ run: { cmd: "/bin/launchctl", args: ["bootout", "gui/501/dev.worldinmotion.night-watch"] } }, { remove: i.where }]);
    expect(uninstallPlan(MAC, false).steps).toEqual([{ remove: i.where }]);
  });

  it("installs and uninstalls a systemd user unit", () => {
    const i = installPlan(LINUX, ARGV, "unused");
    expect(i.where).toBe("/home/me/.config/systemd/user/wim-night-watch.service");
    expect(i.log).toBe("journalctl --user -u wim-night-watch.service");
    expect(i.steps.slice(1).map((s) => ("run" in s ? s.run.args.join(" ") : ""))).toEqual(["--user daemon-reload", "--user enable wim-night-watch.service", "--user restart wim-night-watch.service"]);
    expect(uninstallPlan(LINUX, true).steps).toEqual([{ run: { cmd: "/usr/bin/systemctl", args: ["--user", "disable", "--now", "wim-night-watch.service"] } }, { remove: i.where }, { run: { cmd: "/usr/bin/systemctl", args: ["--user", "daemon-reload"] } }]);
  });

  it("installs and uninstalls a logon task through schtasks in System32, its XML in a file removed afterwards", () => {
    const exe = "C:\\Windows\\System32\\schtasks.exe";
    const i = installPlan(WIN, ARGV, "C:\\state\\service-task.xml");
    expect(i.where).toBe("worldinmotion night watch (me@PC)");
    expect(i.steps[0]).toMatchObject({ write: "C:\\state\\service-task.xml", transient: true });
    expect(i.steps.slice(1)).toEqual([
      { run: { cmd: exe, args: ["/End", "/TN", "worldinmotion night watch (me@PC)"], tolerate: "it fails when no earlier copy is running" } },
      { run: { cmd: exe, args: ["/Create", "/TN", "worldinmotion night watch (me@PC)", "/XML", "C:\\state\\service-task.xml", "/F"] } },
      { run: { cmd: exe, args: ["/Run", "/TN", "worldinmotion night watch (me@PC)"] } },
    ]);
    expect(uninstallPlan({ ...WIN, env: { SystemRoot: "D:\\Win" } }, true).steps.map((s) => ("run" in s ? s.run.cmd : ""))).toEqual(["D:\\Win\\System32\\schtasks.exe", "D:\\Win\\System32\\schtasks.exe"]);
  });

  it("previews every file in full and every command, words quoted where they are not plain", () => {
    const lines = preview(installPlan(WIN, [...ARGV.slice(0, 4), "C:\\a b\\nw.json"], "C:\\s\\t.xml"), "install");
    expect(lines[0]).toBe('The service runs: /usr/bin/node /opt/wim/wim.mjs night-watch run "C:\\\\a b\\\\nw.json"');
    expect(lines[1]).toBe("Its output: the console window the task opens");
    expect(lines).toContain("1. write C:\\s\\t.xml (removed again once schtasks has read it):");
    expect(lines).toContain('3. run C:\\Windows\\System32\\schtasks.exe /Create /TN "worldinmotion night watch (me@PC)" /XML C:\\s\\t.xml /F');
    expect(lines).toContain('2. run C:\\Windows\\System32\\schtasks.exe /End /TN "worldinmotion night watch (me@PC)" (a failure is ignored: it fails when no earlier copy is running)');
    expect(lines.filter((l) => l === "-----")).toHaveLength(2);
    expect(lines).toContain("</Task>");
    const u = preview(uninstallPlan(LINUX, true), "uninstall");
    expect(u).toEqual(["Steps, in order (no shell; each program by its path):", "1. run /usr/bin/systemctl --user disable --now wim-night-watch.service", "2. remove /home/me/.config/systemd/user/wim-night-watch.service", "3. run /usr/bin/systemctl --user daemon-reload"]);
    expect(preview(installPlan(LINUX, ARGV, ""), "install")).toContain("1. write /home/me/.config/systemd/user/wim-night-watch.service:");
    expect(shownWord("")).toBe('""');
    expect(shownWord("a\tb")).toBe('"a\\tb"');
  });
});

describe("the real files", () => {
  it("writes, reads, checks, removes, and writes a task definition as UTF-16 with its byte order mark", async () => {
    const dir = scratch();
    const runs: string[][] = [];
    const sys = realServiceSystem("linux", 7, (cmd, args) => (runs.push([cmd, ...args]), Promise.resolve({ code: 0, stdout: "", stderr: "" })));
    expect(sys.platform).toBe("linux");
    expect(sys.uid).toBe(7);
    const f = join(dir, "a", "unit");
    expect(await sys.exists(f)).toBe(false);
    expect(await sys.read(f)).toBeUndefined();
    await sys.write(f, "x y");
    expect(await sys.read(f)).toBe("x y");
    expect(await sys.exists(f)).toBe(true);
    await sys.remove(f);
    await sys.remove(f);
    expect(existsSync(f)).toBe(false);
    const t = join(dir, "b", "task.xml");
    await sys.writeTask(t, "<Task>\u00e9</Task>");
    const bytes = readFileSync(t);
    expect([...bytes.subarray(0, 2)]).toEqual([0xff, 0xfe]);
    expect(bytes.subarray(2).toString("utf16le")).toBe("<Task>\u00e9</Task>");
    await sys.run("/x", ["y"]);
    expect(runs).toEqual([["/x", "y"]]);
  });
});

// The real formats on the system that reads each one. None of these installs anything.
describe("on the real system", () => {
  const plain = HOSTILE.filter((a) => !/[\n%]/.test(a) && a !== "");

  it.runIf(process.platform === "linux" && existsSync("/usr/bin/systemd-analyze"))("systemd-analyze verifies the unit, hostile arguments and all", () => {
    const dir = scratch();
    const argv = [process.execPath, join(dir, "w i$m%.mjs"), "night-watch", "run", ...HOSTILE.filter((a) => !/\n/.test(a))];
    const file = join(dir, "wim-night-watch.service");
    writeFileSync(file, written({ ...LINUX, home: dir }, argv));
    const r = spawnSync("/usr/bin/systemd-analyze", ["verify", file], { encoding: "utf8" });
    // Its warnings about other units on the machine are not ours; only this file's are.
    expect(r.stderr.split("\n").filter((l) => l.includes("wim-night-watch"))).toEqual([]);
    expect(r.status).toBe(0);
  });

  it.runIf(process.platform === "darwin")("plutil lints the plist and reads every argument back exactly", () => {
    const dir = scratch();
    const argv = [process.execPath, join(dir, "w i$m.mjs"), "night-watch", "run", ...plain];
    const file = join(dir, "a.plist");
    writeFileSync(file, written({ ...MAC, home: dir }, argv));
    execFileSync("/usr/bin/plutil", ["-lint", file]);
    expect(JSON.parse(execFileSync("/usr/bin/plutil", ["-extract", "ProgramArguments", "json", "-o", "-", file], { encoding: "utf8" }))).toEqual(argv);
  });

  it.runIf(process.platform === "win32")("Node on Windows reads the task's argument line back exactly", () => {
    const dir = scratch();
    const script = join(dir, "argv.cjs");
    writeFileSync(script, "process.stdout.write(JSON.stringify(process.argv.slice(2)))");
    const args = HOSTILE.filter((a) => !/\n/.test(a));
    const r = spawnSync(process.execPath, [script, ...args].map(windowsArg), { windowsVerbatimArguments: true, encoding: "utf8" });
    expect(JSON.parse(r.stdout)).toEqual(args);
  });

  it.runIf(process.platform === "win32")("schtasks takes the task XML, and gives the same command back; the test task is deleted", async () => {
    const dir = scratch();
    const name = `wim-test-${process.pid}-${Date.now()}`;
    const user = windowsUser(process.env)!;
    const argv = [process.execPath, join(dir, "w i m.mjs"), "night-watch", "run", ...plain];
    const file = join(dir, "task.xml");
    await realServiceSystem("win32", undefined, () => Promise.reject(new Error("unused"))).writeTask(file, taskXml(argv, user));
    const schtasks = `${windowsRoot(process.env["SystemRoot"])}\\System32\\schtasks.exe`;
    try {
      execFileSync(schtasks, ["/Create", "/TN", name, "/XML", file, "/F"]);
      const back = execFileSync(schtasks, ["/Query", "/TN", name, "/XML"], { encoding: "utf8" });
      expect(recorded(back)).toEqual(argv);
      const args = /<Arguments>(.*)<\/Arguments>/.exec(back)![1]!.replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&apos;/g, "'").replace(/&amp;/g, "&");
      expect(parseWindowsArgs(args)).toEqual(argv.slice(1));
    } finally {
      spawnSync(schtasks, ["/Delete", "/TN", name, "/F"]);
    }
  });
});
