// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// The dialog scripts as their own interpreters read them. A made-up answer (signed-decisions.test.ts)
// says nothing of whether a script gives that answer, so here the real program runs the real script,
// with the one statement that opens a window replaced by what a click would have given.

import { describe, expect, it } from "vitest";
import { askGui, chooseGui, choosePrompts, confirmGui, confirmPrompts, dialogProgram, guiPrompts, passphraseGui, psEncoded, runProgram, type Run } from "../src/autostart.ts";

const TEXT = 'a "call" \\ $x\n| \u00e9 line';
const OK = async () => "ok" as const;

/** Runs a prompt for real, its dialog replaced. Fails when there is not exactly one dialog to replace. */
const clicked = (replace: (args: readonly string[]) => string[]): Run => (cmd, args, input, options) => runProgram(cmd, replace(args), input, options);
function once(text: string, what: RegExp, by: string): string {
  expect(text.match(new RegExp(what, "g")) ?? [], `one dialog in: ${text}`).toHaveLength(1);
  return text.replace(what, () => by);
}

/** `record`: what `display dialog` returns, or a statement that fails as a cancel does. */
const mac = (record: string): Run =>
  clicked((args) => {
    const at = args.flatMap((a, i) => (a.startsWith("set r to display dialog ") ? [i] : []));
    expect(at, args.join("\n")).toHaveLength(1);
    return args.map((a, i) => (i === at[0] ? record : a));
  });

const windows = (what: RegExp, by: string): Run => clicked((args) => [...args.slice(0, -1), psEncoded(once(Buffer.from(args.at(-1)!, "base64").toString("utf16le"), what, by))]);

describe("the dialog scripts", () => {
  it("no argument on Linux or macOS holds the text of a message or a call", async () => {
    const calls: Array<{ cmd: string; args: readonly string[]; input: string | undefined; env: unknown }> = [];
    // Each program says it cannot, so the next is tried; kdialog's first window is closed with OK.
    const run: Run = async (cmd, args, input, o) => {
      calls.push({ cmd, args, input, env: o?.env });
      return { code: args.includes("--textbox") ? 0 : 254, stdout: "", stderr: "" };
    };
    for (const platform of ["linux", "darwin"] as const) {
      await expect(confirmGui(platform, run, ["PRIVATE", "WORDS"], OK)).rejects.toThrow("could not show its dialog");
      await expect(chooseGui(platform, run, ["PRIVATE", "WORDS"], 1_000, OK)).rejects.toThrow("could not show its dialog");
    }
    expect(calls.map((c) => c.cmd.split("/").at(-1))).toEqual(["zenity", "kdialog", "kdialog", "zenity", "kdialog", "kdialog", "osascript", "osascript"]);
    for (const c of calls) expect(c.args.join("\n")).not.toMatch(/PRIVATE|WORDS/);
    // It is shown all the same: over stdin, or in a variable.
    const carried = calls.filter((c) => c.input !== "" || c.env !== undefined);
    expect(carried.map((c) => (c.env === undefined ? c.input : c.env))).toEqual(["PRIVATE\nWORDS", "<qt>PRIVATE<br>WORDS</qt>", "PRIVATE\nWORDS", "<qt>PRIVATE<br>WORDS</qt>", { WIM_DIALOG_TEXT: "PRIVATE\nWORDS" }, { WIM_DIALOG_TEXT: "PRIVATE\nWORDS" }]);
  });

  it.runIf(process.platform !== "win32")("a program gets a dialog's variable beside this process's own", async () => {
    expect((await runProgram("/bin/sh", ["-c", 'printf %s "$WIM_DIALOG_TEXT$PATH"'], "", { env: { WIM_DIALOG_TEXT: TEXT } })).stdout).toBe(`${TEXT}${process.env["PATH"]!}`);
  });

  it("zenity's window hides nothing without a word: a run too wide for it is cut into lines, and a long text says how long it is", () => {
    const [zenity] = confirmPrompts("linux", `from a: ${"W".repeat(60)} end`);
    expect(zenity!.input).toBe(`from a: ${"W".repeat(25)}\n${"W".repeat(25)}\n${"W".repeat(10)} end`);
    const call = Array.from({ length: 13 }, (_, i) => `line ${i}`).join("\n");
    expect(choosePrompts("linux", call, 60)[0]!.input).toBe(`(13 lines: scroll to the last one before you answer.)\n\n${call}`);
    expect(choosePrompts("linux", "one\ntwo", 60)[0]!.input).toBe("one\ntwo");
  });

  it("every macOS script keeps its dialog's answer in a variable and never reads `result`", () => {
    for (const p of [...guiPrompts("darwin", TEXT), ...confirmPrompts("darwin", TEXT), ...choosePrompts("darwin", TEXT, 60)]) {
      expect(p.cmd).toBe("/usr/bin/osascript");
      const lines = p.args.filter((a) => a !== "-e");
      expect(lines.filter((l) => l.includes("display dialog"))).toEqual([expect.stringMatching(/^set r to display dialog t /)]);
      expect(lines.join("\n")).not.toMatch(/\bresult\b/);
      expect(p.env).toEqual({ WIM_DIALOG_TEXT: TEXT });
    }
  });

  it.runIf(process.platform === "darwin")("macOS only (skipped elsewhere): the real osascript reads each button, and a dialog that gave up", { timeout: 60_000 }, async () => {
    const choose = (button: string, gaveUp = false) => chooseGui("darwin", mac(`set r to {button returned:"${button}", gave up:${gaveUp}}`), [TEXT], 30_000, OK);
    expect(await choose("Approve once")).toBe("allow");
    expect(await choose("Reject")).toBe("deny");
    expect(await choose("Not now")).toBe("later");
    expect(await choose("", true)).toBe("later");
    // Gave up over a button: still no answer.
    expect(await choose("Approve once", true)).toBe("later");

    const confirm = (line: string) => confirmGui("darwin", mac(line), [TEXT], OK);
    expect(await confirm('set r to {button returned:"Sign", gave up:false}')).toBe(true);
    expect(await confirm('set r to {button returned:"", gave up:true}')).toBe(false);
    expect(await confirm("error number -128")).toBe(false);
    // Only that button's own name is a yes.
    for (const other of ["OK", "", "Sign it"]) await expect(confirm(`set r to {button returned:"${other}", gave up:false}`)).rejects.toThrow("exit 0, with no answer that can be read");

    const typed = (line: string) => passphraseGui("darwin", mac(line), [TEXT], 30_000, OK);
    expect(await typed('set r to {button returned:"OK", text returned:" a b\u00e9 "}')).toBe(" a b\u00e9 ");
    expect(await typed('set r to {button returned:"OK", text returned:""}')).toBe("");
    expect(await typed("error number -128")).toBeUndefined();

    // Any other error of a script is said, and is no answer.
    await expect(choose("Approve")).rejects.toThrow("exit 0, with no answer that can be read");
    await expect(chooseGui("darwin", mac('error "x" number -2753'), [TEXT], 30_000, OK)).rejects.toThrow("exit 1, error -2753");
    await expect(confirm('error "x" number -2753')).rejects.toThrow("exit 1, error -2753");
    await expect(typed('error "x" number -2753')).rejects.toThrow("exit 1, error -2753");

    // osascript says a record it cannot read whole, what is in it too: none of that comes back.
    const record = 'set r to {other:"made-up-value"}';
    for (const failing of [() => askGui("darwin", mac(record), TEXT, OK), () => typed(record), () => confirm(record), () => chooseGui("darwin", mac(record), [TEXT], 30_000, OK)]) {
      const error = (await failing().catch((e: unknown) => e)) as Error;
      expect(error.message).toMatch(/\/usr\/bin\/osascript: exit 1, error -\d+/);
      expect(error.message).not.toContain("made-up-value");
    }
    expect(await askGui("darwin", mac('set r to {button returned:"OK", text returned:"p q"}'), TEXT, OK)).toBe("p q");
  });

  it.runIf(process.platform === "darwin")("macOS only (skipped elsewhere): the real osascript hands each script its text unchanged", { timeout: 60_000 }, async () => {
    for (const text of [TEXT, "-e", '-x "q"', "--", "plain"]) {
      for (const p of [guiPrompts("darwin", text)[0]!, confirmPrompts("darwin", text)[0]!, choosePrompts("darwin", text, 60)[0]!]) {
        // The dialog gives back what it was to show; the script then prints that as its answer.
        const r = await mac("set r to {button returned:t, text returned:t, gave up:false}")(p.cmd, p.args, "", { timeoutMs: 30_000, env: p.env! });
        expect([r.code, r.stdout, r.stderr], text).toEqual([0, `${text}\n`, ""]);
      }
    }
  });

  it.runIf(process.platform === "win32")("Windows only (skipped elsewhere): the real Windows PowerShell reads each button", { timeout: 120_000 }, async () => {
    const shown = /\[System\.Windows\.Forms\.MessageBox\]::Show\([\s\S]*?'Button[23]'\)/;
    const choose = (button: string) => chooseGui("win32", windows(shown, `[System.Windows.Forms.DialogResult]::${button}`), [TEXT], 60_000, OK);
    expect(await choose("Yes")).toBe("allow");
    expect(await choose("No")).toBe("deny");
    expect(await choose("Cancel")).toBe("later");

    const confirm = (button: string) => confirmGui("win32", windows(shown, `[System.Windows.Forms.DialogResult]::${button}`), [TEXT], OK);
    expect(await confirm("Yes")).toBe(true);
    expect(await confirm("No")).toBe(false);
    expect(await confirm("None")).toBe(false);

    const typed = (by: string) => passphraseGui("win32", windows(/Get-Credential -UserName '[^']*' -Message '(?:[^']|'')*'/, by), [TEXT], 60_000, OK);
    expect(await typed("New-Object System.Net.NetworkCredential('x', ' a b\u00e9 ') | Add-Member ScriptMethod GetNetworkCredential { $this } -PassThru")).toBe(" a b\u00e9 ");
    expect(await typed("$null")).toBeUndefined();

    // A dialog that fails is no answer, and no No.
    await expect(chooseGui("win32", windows(shown, "$(throw 'x')"), [TEXT], 60_000, OK)).rejects.toThrow("exit 1");
    await expect(confirmGui("win32", windows(shown, "$(throw 'x')"), [TEXT], OK)).rejects.toThrow("could not show its dialog");
  });

  it("finds the one dialog to replace in each Windows script", () => {
    for (const p of [...confirmPrompts("win32", TEXT), ...choosePrompts("win32", TEXT, 60)]) {
      expect(p.cmd).toBe(dialogProgram("powershell"));
      expect(once(Buffer.from(p.args.at(-1)!, "base64").toString("utf16le"), /\[System\.Windows\.Forms\.MessageBox\]::Show\([\s\S]*?'Button[23]'\)/, "X")).toMatch(/\$r = X; if \(\$r -eq 'Yes'\)/);
    }
    expect(once(Buffer.from(guiPrompts("win32", TEXT)[0]!.args.at(-1)!, "base64").toString("utf16le"), /Get-Credential -UserName '[^']*' -Message '(?:[^']|'')*'/, "X")).toContain("$c = X; if ($null -eq $c)");
  });
});
