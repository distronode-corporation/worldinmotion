// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// The Windows counterpart of HOLD_OPEN (process.ts): a person-only `wim night-watch` action runs
// in a terminal that, once the client ends, says its exit code and waits for Enter, keeping that
// code. No user string is ever part of script text or of a shell command line: the terminal runs
// Windows PowerShell with one fixed, encoded script, and the client and its arguments reach that
// script only through two environment variables. The script uses no cmdlet, only the language
// and .NET: under -NoProfile the first cmdlet makes Windows PowerShell 5.1 auto-load its module,
// searching every module on PSModulePath, which can take many seconds. It starts the client with
// .NET's Process (no shell, the console inherited, so the client still sees the person's
// terminal), with a command line built here by the quoting rules Windows programs parse their
// arguments by, so each argument arrives byte for byte. An argument that cannot is refused here,
// before any terminal opens. No `vscode` import.

/** The environment variables that carry the client's program and its command line to the script. */
export const RUN_FILE_VAR = "WIM_NIGHT_WATCH_FILE";
export const RUN_ARGS_VAR = "WIM_NIGHT_WATCH_ARGS";

/**
 * The script, fixed: it reads the two variables, starts the client, prints the exit code and
 * waits for Enter, then exits with that code. A client that cannot start reads as exit code 1,
 * with why.
 */
export const WIN_HOLD_OPEN_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "try {",
  "  $info = [System.Diagnostics.ProcessStartInfo]::new()",
  `  $info.FileName = [string]$env:${RUN_FILE_VAR}`,
  `  $info.Arguments = [string]$env:${RUN_ARGS_VAR}`,
  "  $info.UseShellExecute = $false",
  `  [void]$info.EnvironmentVariables.Remove('${RUN_FILE_VAR}')`,
  `  [void]$info.EnvironmentVariables.Remove('${RUN_ARGS_VAR}')`,
  "  $p = [System.Diagnostics.Process]::Start($info)",
  "  $p.WaitForExit()",
  "  $s = $p.ExitCode",
  "} catch {",
  "  [Console]::WriteLine($_.Exception.Message)",
  "  $s = 1",
  "}",
  "[Console]::WriteLine()",
  "[Console]::Write(\"[exit code $s] Press Enter to close this terminal.\")",
  "[void][Console]::ReadLine()",
  "exit $s",
].join("\n");

/** `-EncodedCommand` takes the script as base64 of its UTF-16LE text. */
export const WIN_HOLD_OPEN_ENCODED = Buffer.from(WIN_HOLD_OPEN_SCRIPT, "utf16le").toString("base64");

/**
 * The longest command line CreateProcess takes. An environment variable holds as much, and neither
 * variable is longer than the command line, so that one check covers both.
 */
export const WIN_MAX_COMMAND_LINE = 32_766;

/** An action the wrapper cannot carry exactly; its message says why. */
export class WindowsArgRefused extends Error {}

/**
 * One argument as the Windows C runtime (and CommandLineToArgvW) reads it back: quoted when empty
 * or holding whitespace or a quote; inside quotes, backslashes are literal except before a quote
 * or the closing quote, where they are doubled, and a quote is escaped with a backslash.
 */
export function quoteWindowsArg(arg: string): string {
  if (arg !== "" && !/[ \t\n\v"]/.test(arg)) return arg;
  let out = '"';
  let slashes = 0;
  for (const ch of arg) {
    if (ch === "\\") {
      slashes += 1;
      continue;
    }
    out += ch === '"' ? `${"\\".repeat(slashes * 2 + 1)}"` : `${"\\".repeat(slashes)}${ch}`;
    slashes = 0;
  }
  return `${out}${"\\".repeat(slashes * 2)}"`;
}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/**
 * The terminal for `file args` on Windows: Windows PowerShell by its absolute path under
 * `systemRoot`, the fixed encoded script, and the two variables. Throws WindowsArgRefused for what Windows
 * cannot carry exactly: a NUL or a lone surrogate (not text a command line can hold), a quote in
 * the program's path (no Windows path has one), a batch file (cmd.exe would read the arguments
 * with its own rules), or a command line or variable past Windows' limits.
 */
export function windowsHoldOpen(file: string, args: readonly string[], systemRoot: string | undefined): { shellPath: string; shellArgs: string[]; env: Record<string, string> } {
  for (const s of [file, ...args]) {
    if (s.includes("\0")) throw new WindowsArgRefused("an argument holds a NUL character, which a Windows command line cannot carry");
    if (LONE_SURROGATE.test(s)) throw new WindowsArgRefused("an argument holds a lone UTF-16 surrogate, which would not arrive unchanged");
  }
  if (file.includes('"')) throw new WindowsArgRefused(`the client path ${JSON.stringify(file)} holds a quote`);
  if (/\.(bat|cmd)$/i.test(file)) throw new WindowsArgRefused(`worldinmotion.wimPath ${JSON.stringify(file)} is a batch file, whose arguments cmd.exe would reinterpret, and not npm's wim.cmd shim with the script it wraps beside it: point worldinmotion.wimPath at the wim .js or .mjs file, or leave it unset`);
  const commandLine = args.map(quoteWindowsArg).join(" ");
  // .NET starts it as `"file" commandLine`.
  if (file.length + 3 + commandLine.length > WIN_MAX_COMMAND_LINE) throw new WindowsArgRefused("the command line is longer than Windows allows");
  return {
    shellPath: `${systemRoot ?? "C:\\Windows"}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`,
    shellArgs: ["-NoLogo", "-NoProfile", "-EncodedCommand", WIN_HOLD_OPEN_ENCODED],
    env: { [RUN_FILE_VAR]: file, [RUN_ARGS_VAR]: commandLine },
  };
}
