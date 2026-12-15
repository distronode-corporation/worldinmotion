// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// The Windows counterpart of HOLD_OPEN (process.ts): a person-only `wim night-watch` action runs
// in a terminal that, once the client ends, says its exit code and waits for Enter, keeping that
// code. No user string is ever part of script text or of a shell command line: the terminal runs
// Windows PowerShell with one fixed, encoded script, and the client and its arguments reach that
// script only through one environment variable holding JSON. The script starts the client with
// .NET's Process (no shell, the console inherited, so the client still sees the person's
// terminal), with a command line built here by the quoting rules Windows programs parse their
// arguments by, so each argument arrives byte for byte. An argument that cannot is refused here,
// before any terminal opens. No `vscode` import.

/** The environment variable that carries `{ file, commandLine }` to the script. */
export const RUN_VAR = "WIM_NIGHT_WATCH_RUN";

/**
 * The script, fixed: it reads RUN_VAR, starts the client, prints the exit code and waits for
 * Enter, then exits with that code. A client that cannot start reads as exit code 1, with why.
 */
export const WIN_HOLD_OPEN_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "try {",
  `  $run = ConvertFrom-Json $env:${RUN_VAR}`,
  "  $info = New-Object System.Diagnostics.ProcessStartInfo",
  "  $info.FileName = [string]$run.file",
  "  $info.Arguments = [string]$run.commandLine",
  "  $info.UseShellExecute = $false",
  `  [void]$info.EnvironmentVariables.Remove('${RUN_VAR}')`,
  "  $p = [System.Diagnostics.Process]::Start($info)",
  "  $p.WaitForExit()",
  "  $s = $p.ExitCode",
  "} catch {",
  "  Write-Host $_.Exception.Message",
  "  $s = 1",
  "}",
  "Write-Host ''",
  "Write-Host -NoNewline \"[exit code $s] Press Enter to close this terminal.\"",
  "[void][Console]::ReadLine()",
  "exit $s",
].join("\n");

/** `-EncodedCommand` takes the script as base64 of its UTF-16LE text. */
export const WIN_HOLD_OPEN_ENCODED = Buffer.from(WIN_HOLD_OPEN_SCRIPT, "utf16le").toString("base64");

/** The longest command line CreateProcess takes, and the longest environment variable value. */
export const WIN_MAX_COMMAND_LINE = 32_766;
export const WIN_MAX_ENV_VALUE = 32_766;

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
 * `systemRoot`, the fixed encoded script, and RUN_VAR. Throws WindowsArgRefused for what Windows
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
  const run = JSON.stringify({ file, commandLine });
  if (run.length > WIN_MAX_ENV_VALUE) throw new WindowsArgRefused("the command is longer than a Windows environment variable holds");
  return {
    shellPath: `${systemRoot ?? "C:\\Windows"}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`,
    shellArgs: ["-NoLogo", "-NoProfile", "-EncodedCommand", WIN_HOLD_OPEN_ENCODED],
    env: { [RUN_VAR]: run },
  };
}
