// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// The signer's passphrase from somewhere other than a terminal, and its start at log in
// (`wim signer autostart`, docs/design.md, the signer): a login item per platform that runs
// `wim signer start --foreground --ask-gui`, the native prompt `--ask-gui` shows, and the opt-in OS
// keyring `--keyring` reads (SECURITY-MODEL 5.8 says what each one exposes). Every function takes
// the platform as a parameter, so each platform's branch runs in the tests on any machine.

import { sha256, utf8 } from "@worldinmotion/protocol";
import { spawn as nodeSpawn } from "node:child_process";
import { promises as fs } from "node:fs";
import type { PermitChoice } from "./agent.ts";
import { SetupError } from "./errors.ts";
import { ensureDir, readText, removeFile, writeAtomic, type FsEnv } from "./fsx.ts";
import { pathFor, type Platform } from "./platform.ts";
import { dirname } from "node:path";

/** `stopped`: the program was ended (its time ran out, or it was aborted), not answered. */
export type RunResult = { code: number | null; stdout: string; stderr: string; stopped?: boolean };

/**
 * How long a program may run, and what ends it early; either ends it (`stopped` in the result).
 * `killMs`: how long after that it may take to go. Then it is killed, and the call returns with no
 * exit code, also when something it started still holds its output open. `env`: variables it gets
 * beside this process's own.
 */
export type RunOptions = { timeoutMs?: number; signal?: AbortSignal; killMs?: number; env?: Record<string, string> };

/** Runs a program without a shell, `input` on its stdin; rejects when it cannot start (ENOENT: not installed). */
export type Run = (cmd: string, args: readonly string[], input?: string, options?: RunOptions) => Promise<RunResult>;

/**
 * Whether a dialog program may ask the person: `ok`, `missing` (not installed: the next one is
 * tried), or why not. A program the user (so any agent of theirs) could replace would answer for
 * the person, so it is refused, not passed over.
 */
export type ToolTrust = (path: string) => Promise<string>;

/**
 * What `wim signer` runs: other programs, the platform whose programs, paths and keyring those are,
 * wim itself (for the login item's command line), and the check every dialog program passes first.
 */
export type Programs = { platform: Platform; run: Run; wim: readonly string[]; trust: ToolTrust };

/**
 * The real check for a dialog program: on POSIX the file and its directory must be owned by root
 * and writable by nobody else (a system package's binary in /usr/bin), so neither the user nor an
 * agent of theirs can put a program of their own in its place. Windows: the program is in
 * System32, whose access lists Node cannot read; it is not checked.
 */
export function realToolTrust(platform: Platform, stat: (path: string) => Promise<{ uid: number; mode: number }> = fs.stat): ToolTrust {
  return async (path) => {
    if (platform === "win32") return "ok";
    for (const p of [path, dirname(path)]) {
      let st: { uid: number; mode: number };
      try {
        st = await stat(p);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (p === path && code === "ENOENT") return "missing";
        return `${p} cannot be checked (${String(code)}), so it is not trusted to ask you`;
      }
      if (st.uid !== 0 || (st.mode & 0o022) !== 0) return `${p} is not root's alone, so it is not trusted to ask you (a program put in its place would answer for you)`;
    }
    return "ok";
  };
}

/** The Windows directory from SystemRoot when it looks like one (`C:\Windows`), else `C:\Windows`. */
export function windowsRoot(systemRoot: string | undefined): string {
  return systemRoot !== undefined && /^[A-Za-z]:\\[^\\/:*?"<>|]+$/.test(systemRoot) ? systemRoot : "C:\\Windows";
}

/** Each dialog program by its absolute path, never looked up on PATH (a program earlier on PATH would answer for the person). */
export function dialogProgram(name: "zenity" | "kdialog" | "osascript" | "powershell", root = windowsRoot(process.env["SystemRoot"])): string {
  return name === "powershell" ? `${root}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe` : `/usr/bin/${name}`;
}

/**
 * The other system programs wim runs, each by its absolute path and never looked up on PATH, for
 * the same reason as the dialogs: the keyring's (`security` on macOS, `secret-tool` on Linux),
 * which are handed the stored passphrase or hand it back, and on Windows `schtasks` (the login
 * item), `where` and `taskkill`, in System32.
 */
export function systemProgram(name: "security" | "secret-tool" | "schtasks" | "where" | "taskkill", root = windowsRoot(process.env["SystemRoot"])): string {
  return name === "schtasks" || name === "where" || name === "taskkill" ? `${root}\\System32\\${name}.exe` : `/usr/bin/${name}`;
}

export function runProgram(cmd: string, args: readonly string[], input = "", options: RunOptions = {}, spawn: typeof nodeSpawn = nodeSpawn): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, [...args], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, ...(options.env === undefined ? {} : { env: { ...process.env, ...options.env } }) });
    let stdout = "";
    let stderr = "";
    let stopped = false;
    let force: NodeJS.Timeout | undefined;
    const stop = (): void => {
      stopped = true;
      child.kill();
      if (options.killMs === undefined) return;
      force ??= setTimeout(() => {
        child.kill("SIGKILL");
        for (const pipe of [child.stdin!, child.stdout!, child.stderr!]) pipe.destroy();
        done();
        resolve({ code: null, stdout, stderr, stopped });
      }, options.killMs);
    };
    const timer = options.timeoutMs === undefined ? undefined : setTimeout(stop, options.timeoutMs);
    options.signal?.addEventListener("abort", stop, { once: true });
    if (options.signal?.aborted === true) stop();
    const done = (): void => {
      clearTimeout(timer);
      clearTimeout(force);
      options.signal?.removeEventListener("abort", stop);
    };
    child.once("error", (error) => {
      done();
      reject(error);
    });
    child.stdout!.setEncoding("utf8");
    child.stderr!.setEncoding("utf8");
    child.stdout!.on("data", (d: string) => (stdout += d));
    child.stderr!.on("data", (d: string) => (stderr += d));
    child.once("close", (code) => {
      done();
      resolve({ code, stdout, stderr, ...(stopped ? { stopped } : {}) });
    });
    // A program that exits without reading its stdin makes the write fail (EPIPE): its exit says how it went.
    child.stdin!.on("error", () => undefined);
    child.stdin!.end(input);
  });
}

const NO_DISPLAY = /(cannot|failed to) open display|could not connect to display/i;

/** Whether a dialog that gave no answer was cancelled. osascript ends any error of the script's own with 1 too, but names a cancel by its number. */
function cancelled(platform: Platform, r: RunResult): boolean {
  return platform === "darwin" ? r.code === 1 && r.stderr.includes("(-128)") : r.code === 1 && !NO_DISPLAY.test(r.stderr);
}

/** Why a dialog could not be shown or read, for a log: never what it printed, which can hold the text it was to show or what was typed. */
function howItEnded(cmd: string, r: RunResult): string {
  const error = /\((-\d{1,6})\)\s*$/.exec(r.stderr)?.[1];
  return `${cmd}: ${NO_DISPLAY.test(r.stderr) ? "it reached no display" : `exit ${String(r.code)}${error === undefined ? "" : `, error ${error}`}${r.code === 0 ? ", with no answer that can be read" : ""}`}`;
}

/** A program that is not installed gives undefined; any other failure to start is thrown. */
function unlessMissing(error: unknown): undefined {
  if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
  throw error;
}

// ---- the native passphrase prompt (`--ask-gui`) ----

export const GUI_TITLE = "worldinmotion";
export const GUI_ASK = "Passphrase for this device's worldinmotion keys (it starts the signer):";
export const GUI_AGAIN = "That passphrase did not open the keys. Passphrase for this device's worldinmotion keys:";

/**
 * A string in PowerShell's single quotes. PowerShell takes the typographic single quotes
 * (U+2018 to U+201B) as quote characters too, so each of those is doubled as well (O’Brien).
 */
export function psQuote(s: string): string {
  return `'${s.replace(/['\u2018\u2019\u201A\u201B]/g, "$&$&")}'`;
}

/** A PowerShell script as `-EncodedCommand` takes it (UTF-16LE, base64): no command-line quoting to get wrong. */
export function psEncoded(script: string): string {
  return Buffer.from(script, "utf16le").toString("base64");
}

/**
 * The first statement of every PowerShell script here that uses a cmdlet. It
 * leaves only Windows PowerShell's own modules.
 */
export const PS_MODULES = "$env:PSModulePath = [IO.Path]::Combine($PSHOME, 'Modules')";

/**
 * One dialog of a program. On Linux and macOS none of its arguments holds the text of a message or a tool call: it goes over stdin (`input`)
 * or in a variable (`env`), which only this user can read. `first`: the arguments of a window that
 * comes before and shows `input`, for a program that cannot show it and ask in one.
 */
type Dialog = { cmd: string; args: string[]; input?: string; env?: Record<string, string>; first?: string[] };

/** Shows one dialog within `ms`, in both its windows when it has two; undefined when the program is not installed. */
async function show(run: Run, d: Dialog, ms: number, signal: AbortSignal | undefined): Promise<RunResult | undefined> {
  const until = Date.now() + ms;
  const more = { ...(signal === undefined ? {} : { signal }), ...(d.env === undefined ? {} : { env: d.env }) };
  const r = await run(d.cmd, d.first ?? d.args, d.input ?? "", { timeoutMs: ms, ...more }).catch(unlessMissing);
  if (d.first === undefined || r === undefined || r.stopped === true || r.code !== 0) return r;
  return run(d.cmd, d.args, "", { timeoutMs: Math.max(1, until - Date.now()), ...more });
}

/** The variable a macOS dialog's text is in. */
const TEXT_VAR = "WIM_DIALOG_TEXT";

/**
 * A macOS dialog: `dialog` (a `display dialog ...`) is kept in `r`, and `after` reads it there.
 * Never `result`: AppleScript sets that anew with each statement, and an `if` whose branch does not
 * run leaves it undefined, an error of its own. The text is in a variable, never part of the script
 * (`t` holds it), and read through a shell, since AppleScript's own way to read one is not UTF-8.
 */
function appleDialog(before: readonly string[], dialog: string, after: readonly string[], text: string): Dialog {
  const read = `set t to do shell script "printf %s \\"$${TEXT_VAR}\\"" without altering line endings`;
  return { cmd: dialogProgram("osascript"), args: ["on run", ...before, read, `set r to ${dialog}`, ...after, "end run"].flatMap((line) => ["-e", line]), env: { [TEXT_VAR]: text } };
}

/**
 * zenity's window for a text that comes over stdin, shown as it is. Its two buttons of its own are
 * what Return and Escape press, so neither may mean yes: `safe` names them, and every real answer
 * is a button more, which prints its name. It breaks a line only at a space and draws no scroll
 * bar, so a longer run is cut (`cutRuns`), and a long text says how long it is.
 */
function zenityText(title: string, text: string, seconds: number, safe: readonly [ok: string, cancel: string], answers: readonly string[]): Dialog {
  const n = text.split("\n").length;
  return {
    cmd: dialogProgram("zenity"),
    args: ["--text-info", "--width=660", `--height=${170 + 18 * Math.min(40, n + Math.ceil(text.length / 80))}`, `--timeout=${seconds}`, `--title=${title}`, `--ok-label=${safe[0]}`, `--cancel-label=${safe[1]}`, ...answers.map((a) => `--extra-button=${a}`)],
    input: n > 12 ? `(${n} lines: scroll to the last one before you answer.)\n\n${text}` : text,
  };
}

/** kdialog's window for a text that comes over stdin, before the one that asks. */
const kdialogText = (title: string, html: string): Pick<Dialog, "first" | "input"> => ({ first: ["--title", title, "--textbox", "-", "660", "640"], input: html });

/**
 * The prompts to try, in order. macOS: an AppleScript dialog with a hidden answer. Windows: the
 * credential dialog of Windows PowerShell (5.1 shows a window; PowerShell 7 would ask in a console).
 * Elsewhere: zenity, then kdialog, which take this text as an argument: it is this client's own line,
 * never a message or a call. Each prints the passphrase on stdout and exits non-zero on Cancel.
 */
export function guiPrompts(platform: Platform, text: string, title = GUI_TITLE): Dialog[] {
  if (platform === "darwin") {
    const dialog = `display dialog t default answer "" with hidden answer with title "${title}" buttons {"Cancel", "OK"} default button "OK"`;
    // Brought to the front: osascript started from the background would open it behind other windows.
    return [appleDialog(["activate"], dialog, ["return text returned of r"], text)];
  }
  if (platform === "win32") {
    // This dialog has no title to set: one of its own stands above the text.
    const message = title === GUI_TITLE ? text : `${title}\n\n${text}`;
    const script = [
      PS_MODULES,
      "[Console]::OutputEncoding = [Text.Encoding]::UTF8",
      `$c = Get-Credential -UserName ${psQuote(GUI_TITLE)} -Message ${psQuote(message)}`,
      "if ($null -eq $c) { exit 1 }",
      "[Console]::Out.Write($c.GetNetworkCredential().Password)",
    ].join("; ");
    return [{ cmd: dialogProgram("powershell"), args: ["-NoProfile", "-EncodedCommand", psEncoded(script)] }];
  }
  return [
    { cmd: dialogProgram("zenity"), args: ["--entry", "--hide-text", `--title=${title}`, `--text=${text}`] },
    { cmd: dialogProgram("kdialog"), args: ["--title", title, "--password", text] },
  ];
}

/**
 * Asks the person for the passphrase in a native dialog: the first prompt program that is
 * installed and reaches a display. zenity exits 1 both on Cancel and when it cannot open a
 * display, and GTK prints warnings on stderr even in a dialog that works, so only GTK's own
 * (untranslated) "cannot open display" or "Failed to open display" passes over to the next tool;
 * any other failure is a cancel.
 */
export async function askGui(platform: Platform, run: Run, text: string, trust: ToolTrust): Promise<string> {
  const prompts = guiPrompts(platform, text);
  let failure: string | undefined;
  for (const [i, p] of prompts.entries()) {
    if (!(await trusted(trust, p.cmd))) continue;
    const got = answered(platform, await run(p.cmd, p.args, "", p.env === undefined ? {} : { env: p.env }).catch(unlessMissing), p.cmd, i === prompts.length - 1);
    if (typeof got === "string") return got;
    failure = got?.failed ?? failure;
  }
  throw new SetupError(
    failure === undefined
      ? "no passphrase prompt is available here (on Linux it needs zenity or kdialog in a desktop session): start the signer with `wim signer start` in your own terminal"
      : `no passphrase prompt could be shown (${failure}): start the signer with \`wim signer start\` in your own terminal`,
  );
}

/** What one prompt gave: the passphrase, why it could not start ({ failed }), or undefined when it is not installed. */
function answered(platform: Platform, r: RunResult | undefined, cmd: string, last: boolean): string | { failed: string } | undefined {
  if (r === undefined) return undefined;
  if (r.code === 0) return r.stdout.replace(/\r?\n$/, "");
  if (platform === "darwin" ? cancelled(platform, r) : last || !NO_DISPLAY.test(r.stderr)) throw new SetupError("the passphrase prompt was cancelled");
  return { failed: howItEnded(cmd, r) };
}

// ---- the signer's confirmation of a decision on held messages ----

/** How long the signer's dialog waits for an answer before it counts as declined. */
export const CONFIRM_SECONDS = 300;

/**
 * kdialog's text as rich text on purpose, every character of `text` escaped: a command must read
 * exactly as it is. The backslash too: kdialog itself turns `\n` and `\\` in a text into a new line
 * and one backslash before it shows it. `wraps`: a line may be longer than the dialog is wide, so it
 * may break at a single space.
 */
export function kdialogRich(text: string, wraps = false): string {
  const html = text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\\/g, "&#92;").replace(/\t/g, "        ").replace(wraps ? / (?= )|^ /gm : / /g, "&nbsp;");
  return `<qt>${html.replace(/\n/g, "<br>")}</qt>`;
}

const SIGN = "Sign";

/** Breaks every run without a space that could be wider than zenity's window. */
const cutRuns = (text: string): string => text.replace(/\S{25}(?=\S)/gu, "$&\n");

/**
 * The confirmation dialogs to try, in order, and how each one's end is read: `undefined` when it
 * could not be shown. A yes is the word Sign, which every tool but kdialog prints, never an exit of 0
 * alone, since a script can also end so for a reason of its own. The text is never part of a script's
 * code: osascript takes it from a variable, zenity and kdialog over stdin (kdialog with every
 * character of it escaped), PowerShell as a quoted literal (psQuote) in an encoded command. Return
 * presses Cancel where the tool lets it.
 */
export function confirmPrompts(platform: Platform, text: string, title = GUI_TITLE): Array<Dialog & { read: (r: RunResult) => boolean | undefined }> {
  const signed = (r: RunResult): true | undefined => (r.code === 0 && r.stdout.trim() === SIGN ? true : undefined);
  if (platform === "darwin") {
    const dialog = `display dialog t with title "${title}" buttons {"Cancel", "${SIGN}"} default button "Cancel" cancel button "Cancel" giving up after ${CONFIRM_SECONDS}`;
    return [{ ...appleDialog([], dialog, ["if gave up of r then error number -128", "return button returned of r"], text), read: (r) => (cancelled(platform, r) ? false : signed(r)) }];
  }
  if (platform === "win32") {
    // A script that fails ends with 1 (Stop), a No with 2: the one is not taken for the other.
    const script = [
      PS_MODULES,
      "$ErrorActionPreference = 'Stop'",
      "Add-Type -AssemblyName System.Windows.Forms",
      `$r = [System.Windows.Forms.MessageBox]::Show(${psQuote(text)}, ${psQuote(title)}, 'YesNo', 'Warning', 'Button2')`,
      `if ($r -eq 'Yes') { '${SIGN}' } else { exit 2 }`,
    ].join("; ");
    return [{ cmd: dialogProgram("powershell"), args: ["-NoProfile", "-EncodedCommand", psEncoded(script)], read: (r) => (r.code === 2 ? false : signed(r)) }];
  }
  return [
    {
      ...zenityText(title, cutRuns(text), CONFIRM_SECONDS, ["Cancel", "Close"], [SIGN]),
      // A button more exits 1 as Escape does, with its name on stdout; 5 is the time running out.
      read: (r) => (r.code === 1 && r.stdout.trim() === SIGN ? true : r.code === 0 || r.code === 5 || cancelled(platform, r) ? false : undefined),
    },
    { cmd: dialogProgram("kdialog"), ...kdialogText(title, kdialogRich(text, true)), args: ["--title", title, "--yesno", "Sign what you just read?"], read: (r) => (r.code === 0 ? true : r.code === 2 || cancelled(platform, r) ? false : undefined) },
  ];
}

/**
 * Shows the signer's confirmation in a native dialog and resolves true only on Sign. A tool that
 * is not installed, cannot reach a display or fails passes over to the next; when none can show
 * it, the decision is refused with why.
 */
export async function confirmGui(platform: Platform, run: Run, lines: readonly string[], trust: ToolTrust, signal?: AbortSignal, title?: string): Promise<boolean> {
  const prompts = confirmPrompts(platform, lines.join("\n"), title);
  let failure: string | undefined;
  for (const p of prompts) {
    if (!(await trusted(trust, p.cmd))) continue;
    // Every dialog ends after CONFIRM_SECONDS (kdialog and the Windows box have no timer of their
    // own), or when the asker goes away: either is a no.
    const r = await show(run, p, CONFIRM_SECONDS * 1000, signal);
    if (r === undefined) continue;
    // Anything that is no answer (no display, a script that failed, a refused argument: zenity in a
    // locale that is not UTF-8) passes to the next tool.
    const answer = r.stopped === true ? false : p.read(r);
    if (answer !== undefined) return answer;
    failure = howItEnded(p.cmd, r);
  }
  throw new SetupError(
    failure === undefined
      ? "the signer has no dialog to ask you in (on Linux it needs zenity or kdialog in a desktop session): run it with `wim signer start --foreground` in your own terminal, which asks there"
      : `the signer could not show its dialog (${failure}): run it with \`wim signer start --foreground\` in your own terminal, which asks there`,
  );
}

// ---- the signer's question about another device's tool call ----

export const PERMIT_TITLE = "worldinmotion: approve a tool call?";

/** The titles of the dialogs that are not one of those two kinds: the passphrase after a yes to a call, and a change to who or what approves. */
export const PERMIT_PASSPHRASE_TITLE = "worldinmotion: passphrase for the tool call you approved";
export const SETTING_TITLE = "worldinmotion: CHANGE A SETTING, this is not a tool call";
const APPROVE = "Approve once";
const REJECT = "Reject";
const NOT_NOW = "Not now";

/**
 * The dialogs to try for one tool call, in order, and how each one's end is read: `undefined` when
 * it could not be shown. It opens by itself, perhaps under the person's typing, so the button a
 * stray Return presses is always Not now, which signs nothing. A yes is only the exact answer the
 * tool gives for that button, never a mere exit code another failure shares. The text is passed as
 * confirmPrompts passes it.
 */
export function choosePrompts(platform: Platform, text: string, seconds: number): Array<Dialog & { read: (r: RunResult) => PermitChoice | undefined }> {
  const buttons = new Map<string, PermitChoice>([[APPROVE, "allow"], [REJECT, "deny"], [NOT_NOW, "later"]]);
  const named = (r: RunResult): PermitChoice | undefined => (r.code === 0 ? buttons.get(r.stdout.trim()) : undefined);
  if (platform === "darwin") {
    const dialog = `display dialog t with title "${PERMIT_TITLE}" buttons {"${REJECT}", "${NOT_NOW}", "${APPROVE}"} default button "${NOT_NOW}" with icon caution giving up after ${seconds}`;
    // Brought to the front: osascript started from the background would open it behind other windows.
    return [{ ...appleDialog(["activate"], dialog, [`if gave up of r then return "${NOT_NOW}"`, "return button returned of r"], text), read: named }];
  }
  if (platform === "win32") {
    const script = [
      PS_MODULES,
      "$ErrorActionPreference = 'Stop'",
      "Add-Type -AssemblyName System.Windows.Forms",
      "$o = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true }",
      `$r = [System.Windows.Forms.MessageBox]::Show($o, ${psQuote(`${text}\n\nYes: approve once. No: reject. Cancel: not now.`)}, ${psQuote(PERMIT_TITLE)}, 'YesNoCancel', 'Warning', 'Button3')`,
      `if ($r -eq 'Yes') { '${APPROVE}' } elseif ($r -eq 'No') { '${REJECT}' } else { '${NOT_NOW}' }`,
    ].join("; ");
    return [{ cmd: dialogProgram("powershell"), args: ["-NoProfile", "-EncodedCommand", psEncoded(script)], read: named }];
  }
  return [
    {
      // The call's lines are already no wider than the window (permitView).
      ...zenityText(PERMIT_TITLE, text, seconds, [NOT_NOW, "Close"], [REJECT, APPROVE]),
      // A button more exits 1 as Escape does, with its name on stdout; 5 is the time running out.
      read: (r) => (r.code === 1 ? buttons.get(r.stdout.trim()) : undefined) ?? (r.code === 0 || r.code === 5 || cancelled(platform, r) ? "later" : undefined),
    },
    {
      // A list, since kdialog's Yes is always what Return presses: here it is Not now.
      cmd: dialogProgram("kdialog"),
      ...kdialogText(PERMIT_TITLE, kdialogRich(text)),
      args: ["--title", PERMIT_TITLE, "--menu", "The tool call you just read:", NOT_NOW, NOT_NOW, REJECT, REJECT, APPROVE, APPROVE, "--default", NOT_NOW],
      read: (r) => (cancelled(platform, r) ? "later" : named(r)),
    },
  ];
}

/** Puts one tool call to the person in a native dialog for at most `ms`. Every end but a clear yes or no is `later`; when no dialog can be shown, why is thrown. */
export async function chooseGui(platform: Platform, run: Run, lines: readonly string[], ms: number, trust: ToolTrust, signal?: AbortSignal): Promise<PermitChoice> {
  let failure = "it has none (on Linux it needs zenity or kdialog in a desktop session)";
  for (const p of choosePrompts(platform, lines.join("\n"), Math.ceil(ms / 1000))) {
    if (!(await trusted(trust, p.cmd))) continue;
    const r = await show(run, p, ms, signal);
    if (r === undefined) continue;
    const choice = r.stopped === true ? "later" : p.read(r);
    if (choice !== undefined) return choice;
    failure = howItEnded(p.cmd, r);
  }
  throw new SetupError(`the signer could not show its dialog or read its answer: ${failure}`);
}

/**
 * Asks for the passphrase of the signer that runs, after a yes or for the setting, for at most
 * `ms`: what was typed, or undefined when it was cancelled, timed out or closed. The same prompts
 * as at the signer's start: each hides what is typed and hands it back over its stdout, a pipe only
 * the signer reads. When none can be shown, why is thrown, and nothing is approved.
 */
export async function passphraseGui(platform: Platform, run: Run, lines: readonly string[], ms: number, trust: ToolTrust, signal?: AbortSignal, title?: string): Promise<string | undefined> {
  let failure = "it has none (on Linux it needs zenity or kdialog in a desktop session)";
  for (const p of guiPrompts(platform, lines.join("\n"), title)) {
    if (!(await trusted(trust, p.cmd))) continue;
    const r = await show(run, p, ms, signal);
    if (r === undefined) continue;
    if (r.stopped === true) return undefined;
    if (r.code === 0) return r.stdout.replace(/\r?\n$/, "");
    if (cancelled(platform, r)) return undefined;
    failure = howItEnded(p.cmd, r);
  }
  throw new SetupError(`the signer could not ask for the passphrase: ${failure}`);
}

/** Whether a dialog program may be run: false when it is not installed; a refusal is thrown. */
async function trusted(trust: ToolTrust, path: string): Promise<boolean> {
  const t = await trust(path);
  if (t === "missing") return false;
  if (t !== "ok") throw new SetupError(t);
  return true;
}

// ---- the OS keyring (`--keyring`, opt-in) ----

export type KeyringKind = "keychain" | "libsecret";

/**
 * Where the passphrase can be kept: the macOS login keychain, in an item that trusts no
 * application, so every read asks the person; libsecret elsewhere, which hands it to any process
 * of the user while the keyring is unlocked. Windows has none here: Credential Manager gives a
 * stored secret to any process of the user without asking, at any time.
 */
export function keyringKind(platform: Platform): KeyringKind | undefined {
  if (platform === "darwin") return "keychain";
  return platform === "win32" ? undefined : "libsecret";
}

export const NO_KEYRING =
  "--keyring is not offered on Windows: Credential Manager gives a stored passphrase to any program you run, agents included, without asking. Use the passphrase dialog instead (`wim signer autostart enable`)";

/** What the person is told before the passphrase is stored, per keyring. */
export const KEYRING_WARNING: Record<KeyringKind, string[]> = {
  keychain: [
    "The passphrase goes into your login keychain in an item that trusts no program, so macOS asks you each time something reads it, the signer included.",
    "Choose Allow when the signer starts at log in. Never choose Always Allow: that lets any program read it silently from then on, agents included. A prompt you did not expect means something else asked: choose Deny.",
  ],
  libsecret: [
    "WARNING: your keyring (libsecret) gives this passphrase to any program you run while the keyring is unlocked, which is all the time you are logged in. That includes agents and the tools they run.",
    "An agent that reads it can decrypt device.json offline and act as this device: this undoes the protection the signer gives against agents. The passphrase dialog (`wim signer autostart enable` without --keyring) does not.",
  ],
};

const SERVICE = "worldinmotion-signer";

/** The keyring account for a state directory: one stored passphrase per device. Hex, so no tool reads it as a flag. */
export function keyringAccount(root: string): string {
  return Buffer.from(sha256(utf8(root))).toString("hex").slice(0, 16);
}

function keyringOf(platform: Platform): KeyringKind {
  const kind = keyringKind(platform);
  if (kind === undefined) throw new SetupError(NO_KEYRING);
  return kind;
}

/** What a keyring program that is not installed is told as. */
function notInstalled(name: "security" | "secret-tool"): SetupError {
  return new SetupError(`${name} is not installed${name === "secret-tool" ? " (the libsecret-tools package)" : ""}`);
}

/** The program a keyring needs, refused with a hint when it is not installed. */
function tool(name: "security" | "secret-tool"): (error: unknown) => never {
  return (error) => {
    unlessMissing(error);
    throw notInstalled(name);
  };
}

/**
 * A keyring's program by its absolute path, once it passes the dialogs' check (realToolTrust): on
 * Linux and macOS the program and its directory are root's alone, so no program of the user's (or
 * an agent's) stands in for it to be handed the passphrase. Undefined when it is not installed;
 * any other answer refuses the keyring.
 */
async function keyringTool(name: "security" | "secret-tool", trust: ToolTrust): Promise<string | undefined> {
  const path = systemProgram(name);
  const t = await trust(path);
  if (t === "missing") return undefined;
  if (t !== "ok") throw new SetupError(`the keyring is not used: ${t}`);
  return path;
}

/** As keyringTool, for a call that needs the program: one that is not installed is refused with the hint. */
async function needTool(name: "security" | "secret-tool", trust: ToolTrust): Promise<string> {
  const path = await keyringTool(name, trust);
  if (path === undefined) throw notInstalled(name);
  return path;
}

/**
 * Stores the passphrase, hex-encoded so every tool hands it back unchanged. In the keychain the
 * item is added in `security`'s interactive mode, so the passphrase goes over stdin and never
 * appears in a command line another process can list, with `-T ""`: no trusted application.
 */
export async function keyringStore(platform: Platform, run: Run, trust: ToolTrust, account: string, passphrase: string): Promise<void> {
  const kind = keyringOf(platform);
  const hex = Buffer.from(passphrase, "utf8").toString("hex");
  if (kind === "keychain") {
    const security = await needTool("security", trust);
    await run(security, ["delete-generic-password", "-a", account, "-s", SERVICE]).catch(tool("security"));
    await run(security, ["-i"], `add-generic-password -a ${account} -s ${SERVICE} -l ${SERVICE} -T "" -w ${hex}\n`).catch(tool("security"));
    // Its attributes only: no secret is read, so nothing asks.
    stored(await run(security, ["find-generic-password", "-a", account, "-s", SERVICE]).catch(tool("security")));
    return;
  }
  stored(await run(await needTool("secret-tool", trust), ["store", `--label=${SERVICE}`, "service", SERVICE, "account", account], hex).catch(tool("secret-tool")));
}

function stored(r: RunResult): void {
  if (r.code !== 0) throw new SetupError(`the keyring did not store the passphrase: ${(r.stderr.trim() || `exit code ${r.code}`).slice(0, 300)}`);
}

/** Reads the stored passphrase. In the keychain macOS asks the person first. */
export async function keyringRead(platform: Platform, run: Run, trust: ToolTrust, account: string): Promise<string> {
  const r =
    keyringOf(platform) === "keychain"
      ? await run(await needTool("security", trust), ["find-generic-password", "-a", account, "-s", SERVICE, "-w"]).catch(tool("security"))
      : await run(await needTool("secret-tool", trust), ["lookup", "service", SERVICE, "account", account]).catch(tool("secret-tool"));
  return decodeStored(r);
}

function decodeStored(r: RunResult): string {
  const hex = r.stdout.trim();
  if (r.code !== 0 || !/^(?:[0-9a-f]{2})+$/.test(hex)) {
    throw new SetupError("no passphrase could be read from the keyring (not stored, or the read was denied): `wim signer autostart enable --keyring` stores it");
  }
  return Buffer.from(hex, "hex").toString("utf8");
}

/** Removes a stored passphrase, if any. A keyring that is not there (or whose program is not installed) has nothing stored. */
export async function keyringClear(platform: Platform, run: Run, trust: ToolTrust, account: string): Promise<void> {
  const kind = keyringKind(platform);
  if (kind === undefined) return;
  const cmd = await keyringTool(kind === "keychain" ? "security" : "secret-tool", trust);
  if (cmd === undefined) return;
  if (kind === "keychain") await run(cmd, ["delete-generic-password", "-a", account, "-s", SERVICE]).catch(unlessMissing);
  else await run(cmd, ["clear", "service", SERVICE, "account", account]).catch(unlessMissing);
}

// ---- the login item ----

/** Where the login item gets the passphrase. */
export type LoginSource = "ask-gui" | "keyring";

export type AutostartOptions = {
  /** The platform the login item is for (its kind and where it goes). */
  platform: Platform;
  homedir: string;
  env: Record<string, string | undefined>;
  /** The state directory, pinned in the login item as WIM_HOME. */
  root: string;
  programs: Programs;
  /** The machine this runs on, for the files written here. */
  fsEnv: FsEnv;
  /** What starts at log in: the signer (the default), or `wim approvals serve`, which reads no passphrase. */
  job?: "signer" | "approvals";
  /** The mesh whose requests `wim approvals serve` shows, pinned in the login item: one started at log in is given no WIM_MESH. */
  mesh?: string;
};

/** What a login item runs after `wim`, and how it is named and described. */
function jobOf(o: AutostartOptions, source: LoginSource): { name: string; args: string[]; log: string; does: string } {
  if (o.job === "approvals") return { name: "approvals", args: ["approvals", "serve", ...(o.mesh === undefined ? [] : [`--mesh=${o.mesh}`])], log: "approvals.log", does: "Shows other devices' approval requests" };
  return { name: "signer", args: ["signer", "start", "--foreground", `--${source}`], log: "autostart.log", does: "Starts the worldinmotion signer, which asks for the passphrase of this device's keys" };
}

/**
 * A login item: a launchd agent (macOS), an XDG autostart entry (Linux and the rest) or a logon
 * task (Windows); `log` is the file its output and errors are appended to, so a start that fails
 * before the signer runs (a cancelled dialog, a missing prompt tool) says why somewhere.
 */
export type LoginItem = { kind: "launchd" | "xdg" | "task"; where: string; text: string; log: string };

function xml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/**
 * One argument of a desktop entry's Exec key: quoted when it holds anything but plain characters,
 * with `"`, `` ` ``, `$` and `\` escaped inside the quotes; then the string escape the whole value
 * gets (a backslash doubled) and `%`, which is a field code there, doubled.
 */
export function execArg(a: string): string {
  if (/[\n\r]/.test(a)) throw new SetupError(`a login item cannot run a path with a line break in it: ${JSON.stringify(a)}`);
  const quoted = /^[A-Za-z0-9_\-./=:@+,]+$/.test(a) ? a : `"${a.replace(/["`$\\]/g, "\\$&")}"`;
  return quoted.replace(/\\/g, "\\\\").replace(/%/g, "%%");
}

/** The Windows account the logon task is for: DOMAIN\user. */
function windowsUser(env: Record<string, string | undefined>): string {
  const user = env["USERNAME"];
  if (user === undefined || user === "") throw new SetupError("USERNAME is not set, so the logon task cannot name its user");
  const domain = env["USERDOMAIN"];
  return domain === undefined || domain === "" ? user : `${domain}\\${user}`;
}

/** The login item for this state directory, and what it runs. Nothing is written. */
export function loginItem(o: AutostartOptions, source: LoginSource): LoginItem {
  const path = pathFor(o.platform);
  const id = keyringAccount(o.root);
  const job = jobOf(o, source);
  const command = [...o.programs.wim, ...job.args];
  const log = path.join(o.root, "agent", job.log);
  if (o.platform === "darwin") {
    const label = `worldinmotion.${job.name}.${id}`;
    const strings = (items: readonly string[]): string => items.map((s) => `    <string>${xml(s)}</string>`).join("\n");
    const text = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0">',
      "<dict>",
      `  <key>Label</key><string>${label}</string>`,
      "  <key>ProgramArguments</key>",
      "  <array>",
      strings(command),
      "  </array>",
      `  <key>EnvironmentVariables</key><dict><key>WIM_HOME</key><string>${xml(o.root)}</string></dict>`,
      `  <key>StandardOutPath</key><string>${xml(log)}</string>`,
      `  <key>StandardErrorPath</key><string>${xml(log)}</string>`,
      "  <key>RunAtLoad</key><true/>",
      "  <key>ProcessType</key><string>Interactive</string>",
      "</dict>",
      "</plist>",
      "",
    ].join("\n");
    return { kind: "launchd", where: path.join(o.homedir, "Library", "LaunchAgents", `${label}.plist`), text, log };
  }
  if (o.platform === "win32") {
    const user = xml(windowsUser(o.env));
    const script = `$env:WIM_HOME = ${psQuote(o.root)}; & ${command.map(psQuote).join(" ")} *>> ${psQuote(log)}; exit $LASTEXITCODE`;
    const text = [
      '<?xml version="1.0" encoding="UTF-16"?>',
      '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
      `  <RegistrationInfo><Description>Starts the worldinmotion ${job.name} at log on: wim ${xml(job.args.join(" "))}</Description></RegistrationInfo>`,
      `  <Triggers><LogonTrigger><Enabled>true</Enabled><UserId>${user}</UserId></LogonTrigger></Triggers>`,
      `  <Principals><Principal id="Author"><UserId>${user}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>`,
      "  <Settings>",
      "    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>",
      "    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>",
      "    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>",
      // The signer runs for the whole session: no time limit, which would otherwise end it after 72 hours.
      "    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>",
      "    <Enabled>true</Enabled>",
      "  </Settings>",
      `  <Actions Context="Author"><Exec><Command>${xml(dialogProgram("powershell", windowsRoot(o.env["SystemRoot"])))}</Command><Arguments>-NoProfile -WindowStyle Hidden -EncodedCommand ${psEncoded(script)}</Arguments></Exec></Actions>`,
      "</Task>",
      "",
    ].join("\r\n");
    return { kind: "task", where: `worldinmotion ${job.name} ${id}`, text, log };
  }
  const config = o.env["XDG_CONFIG_HOME"] || path.join(o.homedir, ".config");
  const text = [
    "[Desktop Entry]",
    "Type=Application",
    `Name=worldinmotion ${job.name}`,
    `Comment=${job.does}`,
    // Its programs by absolute path, as the dialogs'.
    // sh appends the command's output to the log; the paths reach it as arguments, never as script text.
    `Exec=${["/usr/bin/env", `WIM_HOME=${o.root}`, "/bin/sh", "-c", 'log="$1"; shift; exec "$@" >>"$log" 2>&1', "sh", log, ...command].map(execArg).join(" ")}`,
    "Terminal=false",
    "NoDisplay=true",
    "X-GNOME-Autostart-enabled=true",
    "",
  ].join("\n");
  return { kind: "xdg", where: path.join(config, "autostart", `worldinmotion-${job.name}-${id}.desktop`), text, log };
}

/** Installs the login item, replacing any earlier one for this state directory. */
export async function enableAutostart(o: AutostartOptions, source: LoginSource): Promise<LoginItem> {
  const item = loginItem(o, source);
  const here = pathFor(o.fsEnv.platform);
  // The log's directory is the signer's own (0700); launchd does not create it.
  await ensureDir(here.join(o.root, "agent"));
  if (item.kind !== "task") {
    await ensureDir(here.dirname(item.where));
    await writeAtomic(item.where, item.text, o.fsEnv);
    return item;
  }
  // schtasks reads a task definition only from a file, in UTF-16 with its byte order mark.
  const file = here.join(o.root, "agent", `${o.job === "approvals" ? "approvals" : "autostart"}-task.xml`);
  await ensureDir(here.dirname(file));
  await fs.writeFile(file, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(item.text, "utf16le")]), { mode: 0o600 });
  try {
    created(await o.programs.run(systemProgram("schtasks", windowsRoot(o.env["SystemRoot"])), ["/Create", "/TN", item.where, "/XML", file, "/F"]));
  } finally {
    await removeFile(file);
  }
  return item;
}

function created(r: RunResult): void {
  if (r.code !== 0) throw new SetupError(`schtasks could not create the logon task: ${detail(r)}`);
}

/** What schtasks said about a failure. */
function detail(r: RunResult): string {
  return (r.stderr.trim() || r.stdout.trim() || `exit code ${r.code}`).slice(0, 300);
}

/**
 * Whether the logon task exists, from the list of every task: a failed `/Query /TN` or `/Delete`
 * does not say why in a form to rely on (Windows translates its messages), so the list decides
 * between "no such task" and a real failure, which is reported.
 */
async function taskExists(o: AutostartOptions, name: string): Promise<boolean> {
  return listed(await o.programs.run(systemProgram("schtasks", windowsRoot(o.env["SystemRoot"])), ["/Query", "/FO", "CSV", "/NH"]), name);
}

function listed(r: RunResult, name: string): boolean {
  if (r.code !== 0) throw new SetupError(`schtasks could not list the scheduled tasks: ${detail(r)}`);
  return r.stdout.includes(`"\\${name}"`);
}

/** A failed schtasks call on a task that is there is an error; on one that is not, there is nothing. */
function unlessThere(exists: boolean, what: string, r: RunResult): undefined {
  if (exists) throw new SetupError(`schtasks could not ${what} the logon task: ${detail(r)}`);
  return undefined;
}

/** Removes the login item; true when there was one. */
export async function disableAutostart(o: AutostartOptions): Promise<boolean> {
  const item = loginItem(o, "ask-gui");
  if (item.kind === "task") {
    const r = await o.programs.run(systemProgram("schtasks", windowsRoot(o.env["SystemRoot"])), ["/Delete", "/TN", item.where, "/F"]);
    if (r.code === 0) return true;
    unlessThere(await taskExists(o, item.where), "delete", r);
    return false;
  }
  const existed = (await readText(item.where)) !== undefined;
  await removeFile(item.where);
  return existed;
}

/** The login item installed for this state directory, if any, and where it gets the passphrase. */
export async function autostartStatus(o: AutostartOptions): Promise<{ where: string; source: LoginSource; log: string; stale: boolean } | undefined> {
  const item = loginItem(o, "ask-gui");
  const text = item.kind === "task" ? await taskText(o, item.where) : await readText(item.where);
  if (text === undefined) return undefined;
  const source: LoginSource = text.includes("--keyring") ? "keyring" : "ask-gui";
  // Stale: written for another command line, such as `wim agent start` before the signer became
  // `wim signer`, or a wim that has moved. schtasks gives back its own XML, so a task is judged by
  // the command its description names, and by a PowerShell named without its folder, as before.
  const stale = item.kind === "task" ? !text.includes(`wim ${xml(jobOf(o, source).args.join(" "))}`) || text.includes("<Command>powershell.exe<") : text !== loginItem(o, source).text;
  return { where: item.where, source, log: item.log, stale };
}

async function taskText(o: AutostartOptions, name: string): Promise<string | undefined> {
  const r = await o.programs.run(systemProgram("schtasks", windowsRoot(o.env["SystemRoot"])), ["/Query", "/TN", name, "/XML"]);
  return r.code === 0 ? r.stdout : unlessThere(await taskExists(o, name), "read", r);
}
