// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// The Windows hold-open wrapper (#324): the exact argv and environment it builds, that no user
// string ever reaches the script text, the quoting checked against the rules Windows programs
// parse their command line by, the refusals, and on Windows the real Windows PowerShell running
// the real script against a fake client.

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { RUN_ARGS_VAR, RUN_FILE_VAR, quoteWindowsArg, WIN_HOLD_OPEN_ENCODED, WIN_HOLD_OPEN_SCRIPT, WIN_MAX_COMMAND_LINE, windowsHoldOpen, WindowsArgRefused } from "../src/nightwatch/winhold.ts";
import { nightWatchTerminal } from "../src/process.ts";

/**
 * How the Windows C runtime splits a command line into argv after the program name (the rules
 * CommandLineToArgvW documents): whitespace separates; a quote toggles quoting; 2n backslashes
 * before a quote are n backslashes and the quote toggles; 2n+1 are n and a literal quote;
 * backslashes not before a quote are literal.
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

/** The arguments the brief names, and then some: each must arrive exactly. */
const HOSTILE = [
  "",
  "trailing\\",
  "with space",
  "space and trailing\\",
  "\\\\server\\share\\",
  "%PATH%",
  "%",
  "$env:USERNAME",
  "$(Get-Date)",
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
  "-EncodedCommand",
];

describe("the Windows hold-open wrapper (#324)", () => {
  it("runs Windows PowerShell by its absolute path with a fixed argv; the command goes only in two variables", () => {
    const w = windowsHoldOpen("C:\\Program Files\\Code\\Code.exe", ["C:\\ext\\dist\\wim.mjs", "night-watch", "enable", "C:\\Users\\Me Too\\nw.json"], "D:\\Win");
    expect(w).toEqual({
      shellPath: "D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      shellArgs: ["-NoLogo", "-NoProfile", "-EncodedCommand", WIN_HOLD_OPEN_ENCODED],
      env: { [RUN_FILE_VAR]: "C:\\Program Files\\Code\\Code.exe", [RUN_ARGS_VAR]: 'C:\\ext\\dist\\wim.mjs night-watch enable "C:\\Users\\Me Too\\nw.json"' },
    });
    expect(windowsHoldOpen("C:\\wim.exe", [], undefined).shellPath).toBe("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
  });

  it("keeps every user string out of the script: its argv is the same whatever the command", () => {
    const a = windowsHoldOpen("C:\\a.exe", ["x"], "C:\\Windows");
    const b = windowsHoldOpen("C:\\b c.exe", HOSTILE, "C:\\Windows");
    expect(a.shellArgs).toEqual(b.shellArgs);
    expect(Buffer.from(WIN_HOLD_OPEN_ENCODED, "base64").toString("utf16le")).toBe(WIN_HOLD_OPEN_SCRIPT);
    // The script reads the command from the variable and nowhere else, and starts it without a shell.
    expect(WIN_HOLD_OPEN_SCRIPT).toContain(`$info.FileName = [string]$env:${RUN_FILE_VAR}`);
    expect(WIN_HOLD_OPEN_SCRIPT).toContain(`$info.Arguments = [string]$env:${RUN_ARGS_VAR}`);
    expect(WIN_HOLD_OPEN_SCRIPT).toContain("$info.UseShellExecute = $false");
    expect(WIN_HOLD_OPEN_SCRIPT).not.toMatch(/Invoke-Expression|iex |cmd(\.exe)?\b|Start-Process/i);
    // No cmdlet at all, only the language and .NET: under -NoProfile the first cmdlet a script uses
    // makes Windows PowerShell 5.1 auto-load its module, searching every module on PSModulePath,
    // which took 10 to 20 s on a CI runner before the client even started.
    expect(WIN_HOLD_OPEN_SCRIPT).not.toMatch(/\b[A-Z][a-z]+-[A-Z][A-Za-z]+\b/);
  });

  it("quotes each argument so the Windows C runtime reads it back exactly", () => {
    expect(HOSTILE.map(quoteWindowsArg).slice(0, 5)).toEqual(['""', "trailing\\", '"with space"', '"space and trailing\\\\"', "\\\\server\\share\\"]);
    expect(quoteWindowsArg('say "hi"')).toBe('"say \\"hi\\""');
    expect(quoteWindowsArg('q\\"')).toBe('"q\\\\\\""');
    const line = HOSTILE.map(quoteWindowsArg).join(" ");
    expect(parseWindowsArgs(line)).toEqual(HOSTILE);
    for (const arg of HOSTILE) expect(parseWindowsArgs(quoteWindowsArg(arg)), JSON.stringify(arg)).toEqual([arg]);
  });

  it("refuses what Windows cannot carry exactly, rather than mangle it", () => {
    const refused = (file: string, args: string[]): string => {
      try {
        windowsHoldOpen(file, args, undefined);
      } catch (e) {
        expect(e).toBeInstanceOf(WindowsArgRefused);
        return (e as Error).message;
      }
      return "accepted";
    };
    expect(refused("C:\\wim.exe", ["a\0b"])).toContain("NUL");
    expect(refused("C:\\w\0.exe", [])).toContain("NUL");
    expect(refused("C:\\wim.exe", ["\uD800x"])).toContain("lone UTF-16 surrogate");
    expect(refused("C:\\wim.exe", ["x\uDC00"])).toContain("lone UTF-16 surrogate");
    expect(refused('C:\\w"m.exe', [])).toContain("holds a quote");
    expect(refused("C:\\npm\\wim.cmd", [])).toContain("batch file");
    expect(refused("C:\\npm\\wim.BAT", [])).toContain("batch file");
    expect(refused("C:\\wim.exe", ["x".repeat(WIN_MAX_COMMAND_LINE)])).toBe("the command line is longer than Windows allows");
    // A command line within the limit fits its variable too: nothing is escaped again on the way.
    expect(refused("C:\\wim.exe", ["\\".repeat(20_000)])).toBe("accepted");
    // A surrogate pair is whole text, and accepted.
    expect(refused("C:\\wim.exe", ["\u{1F514}"])).toBe("accepted");
  });

  it("is what nightWatchTerminal opens on Windows, with the client's own variables kept", () => {
    const node = "C:\\nodejs\\node.exe";
    const base = { extensionPath: "C:\\ext", wimPath: "", nodePath: "", execPath: "C:\\Code\\Code.exe", env: { SystemRoot: "C:\\Windows", Path: "C:\\nodejs" }, telemetry: false, cwd: "C:\\Users\\me" };
    // The bundled script runs on node.exe, found on Path, as in every terminal a person types into.
    const t = nightWatchTerminal({ ...base, exists: (p) => p === node, platform: "win32" }, "nw", ["enable", "C:\\nw.json"]);
    expect(t).toEqual({
      name: "nw",
      shellPath: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      shellArgs: ["-NoLogo", "-NoProfile", "-EncodedCommand", WIN_HOLD_OPEN_ENCODED],
      env: {
        ELECTRON_RUN_AS_NODE: null,
        WIM_NO_CRASH_REPORTS: "1",
        [RUN_FILE_VAR]: node,
        [RUN_ARGS_VAR]: `${join("C:\\ext", "dist", "wim.mjs")} night-watch enable C:\\nw.json`,
      },
      cwd: "C:\\Users\\me",
    });
    expect(() => nightWatchTerminal({ ...base, wimPath: "C:\\npm\\wim.cmd", exists: () => false, platform: "win32" }, "nw", ["enable", "C:\\nw.json"])).toThrow(
      /point worldinmotion\.wimPath at the wim \.js or \.mjs file, or leave it unset/,
    );
  });

  it("never goes through a batch file by default: no wimPath runs the bundled script on node.exe", () => {
    const node = "D:\\node22\\node.exe";
    const base = { extensionPath: "C:\\ext", wimPath: "", nodePath: node, execPath: "C:\\Code\\Code.exe", env: {}, telemetry: true, cwd: "C:\\" };
    const env = nightWatchTerminal({ ...base, exists: (p) => p === node, platform: "win32" }, "nw", ["enable", "C:\\nw.json"]).env;
    const run = { file: env[RUN_FILE_VAR]!, commandLine: env[RUN_ARGS_VAR]! };
    expect(run.file).toBe(node);
    expect(run.file).not.toMatch(/\.(cmd|bat)$/i);
    expect(parseWindowsArgs(run.commandLine)).toEqual([join("C:\\ext", "dist", "wim.mjs"), "night-watch", "enable", "C:\\nw.json"]);
  });

  it("runs the script npm's wim.cmd wraps, on node.exe, when wimPath is that shim", () => {
    const npm = "C:\\Users\\me\\AppData\\Roaming\\npm";
    const node = "D:\\node22\\node.exe";
    const o = { extensionPath: "C:\\ext", nodePath: node, execPath: "C:\\Code\\Code.exe", env: {}, telemetry: true, cwd: "C:\\", platform: "win32" as const };
    // Beside the shim, by Windows' path rules on every platform the tests run on.
    const script = `${npm}\\node_modules\\worldinmotion\\wim.mjs`;
    for (const name of ["wim.cmd", "WIM.CMD"]) {
      const shim = `${npm}\\${name}`;
      const seen: string[] = [];
      const t = nightWatchTerminal({ ...o, wimPath: ` ${shim} `, exists: (p) => (seen.push(p), p === script || p === node) }, "nw", ["enable", "C:\\nw.json"]);
      const run = { file: t.env[RUN_FILE_VAR]!, commandLine: t.env[RUN_ARGS_VAR]! };
      expect(run.file).toBe(node);
      expect(parseWindowsArgs(run.commandLine)).toEqual([script, "night-watch", "enable", "C:\\nw.json"]);
      expect([t.env["ELECTRON_RUN_AS_NODE"], seen]).toEqual([null, [script, node]]);
    }
    // Any other batch file is not npm's shim, even with that script beside it: refused.
    for (const name of ["wim.bat", "other.cmd"]) {
      expect(() => nightWatchTerminal({ ...o, wimPath: `${npm}\\${name}`, exists: () => true }, "nw", ["enable", "C:\\nw.json"])).toThrow(/is a batch file/);
    }
  });

  // What the script does, in order, read from its fixed text (the real run below is opt-in): the
  // client's program and command line come only from the two variables, which the client does not
  // inherit; the client starts without a shell and is waited for; its exit code, or 1 when it cannot
  // start, is said with the prompt, Enter is read, and the script exits with that same code.
  it("starts the client from the variables, waits for it, says its exit code, waits for Enter and exits with that code", () => {
    const lines = WIN_HOLD_OPEN_SCRIPT.split("\n").map((l) => l.trim());
    const at = (line: string): number => {
      const i = lines.indexOf(line);
      expect(i, line).toBeGreaterThanOrEqual(0);
      return i;
    };
    const order = [
      at("$ErrorActionPreference = 'Stop'"),
      at("try {"),
      at("$info = [System.Diagnostics.ProcessStartInfo]::new()"),
      at(`$info.FileName = [string]$env:${RUN_FILE_VAR}`),
      at(`$info.Arguments = [string]$env:${RUN_ARGS_VAR}`),
      at("$info.UseShellExecute = $false"),
      at(`[void]$info.EnvironmentVariables.Remove('${RUN_FILE_VAR}')`),
      at(`[void]$info.EnvironmentVariables.Remove('${RUN_ARGS_VAR}')`),
      at("$p = [System.Diagnostics.Process]::Start($info)"),
      at("$p.WaitForExit()"),
      at("$s = $p.ExitCode"),
      at("} catch {"),
      at("[Console]::WriteLine($_.Exception.Message)"),
      at("$s = 1"),
      at("}"),
      at("[Console]::WriteLine()"),
      at('[Console]::Write("[exit code $s] Press Enter to close this terminal.")'),
      at("[void][Console]::ReadLine()"),
      at("exit $s"),
    ];
    // Every line is one of these, each once, in this order, and nothing else runs.
    expect(order).toEqual(lines.map((_, i) => i));
    // Nothing redirects the client's streams: it keeps the person's terminal.
    expect(WIN_HOLD_OPEN_SCRIPT).not.toMatch(/Redirect/);
  });

  // The real Windows PowerShell 5.1 running the real encoded script against a fake client, on a
  // Windows machine with WIM_WINHOLD_REAL=1. It is not part of CI: it is one process round trip whose
  // time belongs to the runner, not to this code. It took 53.8 s once while every file running beside
  // it slowed 5 to 20 times (#334), and no event inside the test bounds that. What it proves beside the
  // runner (the quoting, the script's steps) is covered above on every platform.
  it.runIf(process.platform === "win32" && process.env["WIM_WINHOLD_REAL"] === "1")("on Windows, carries every argument exactly, keeps the exit code, and waits for Enter", () => {
    const dir = mkdtempSync(join(tmpdir(), "wim-winhold-"));
    mkdirSync(join(dir, "dist"));
    const out = join(dir, "argv.json");
    // The fake client: writes the argv it got (after the script path) and exits 3.
    writeFileSync(join(dir, "dist", "wim.mjs"), `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(out)}, JSON.stringify(process.argv.slice(2)));\nprocess.stdout.write("said\\n");\nprocess.exit(3);\n`);
    const t = nightWatchTerminal({ extensionPath: dir, wimPath: "", nodePath: process.execPath, execPath: process.execPath, env: process.env, telemetry: true, cwd: dir, platform: "win32" }, "nw", HOSTILE);
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const [k, v] of Object.entries(t.env)) {
      if (v === null) delete env[k];
      else env[k] = v;
    }
    const r = spawnSync(t.shellPath, t.shellArgs, { env, input: "\n", encoding: "utf8", windowsHide: true });
    // The exit code is the client's; stderr is shown when it is not.
    expect(r.status, r.stderr).toBe(3);
    expect(r.stdout).toContain("said");
    expect(r.stdout).toContain("[exit code 3] Press Enter to close this terminal.");
    expect(JSON.parse(readFileSync(out, "utf8"))).toEqual(["night-watch", ...HOSTILE]);
  });
});
