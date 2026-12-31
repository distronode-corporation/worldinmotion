// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { execFileSync, execSync } from "node:child_process";
import { existsSync, promises as fs, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Run, RunResult } from "../src/autostart.ts";
import { Home } from "../src/home.ts";
import { secureStateRoot, secureWindowsStateTree, windowsAclScript } from "../src/windows-acl.ts";
import { FS, scratch } from "./helpers.ts";

const WIN = { platform: "win32", pid: process.pid };
const USER = "S-1-5-21-1-2-3-1001";

/** A run that answers with `r` and keeps what it was asked. */
function answering(r: Partial<RunResult>) {
  const calls: Array<{ cmd: string; script: string; timeoutMs: number | undefined }> = [];
  const run: Run = async (cmd, args, _input, options) => {
    calls.push({ cmd, script: Buffer.from(args.at(-1)!, "base64").toString("utf16le"), timeoutMs: options?.timeoutMs });
    return { code: 0, stdout: "", stderr: "", ...r };
  };
  return { run, calls };
}

afterEach(() => void vi.unstubAllEnvs());

describe("secureWindowsStateTree", () => {
  it("runs the system's PowerShell by its absolute path, with the directory as data", async () => {
    vi.stubEnv("SystemRoot", "D:\\Win");
    const root = "D:\\it's $(shared) & \u2019public\u2019\\wim";
    const { run, calls } = answering({ stdout: "private\r\n" });
    expect(await secureWindowsStateTree(root, true, run)).toBe(true);
    expect(calls).toEqual([{ cmd: "D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", script: windowsAclScript(root, true), timeoutMs: 30_000 }]);
    expect(calls[0]!.script).not.toContain("shared");
    expect(calls[0]!.script).toContain(Buffer.from(root, "utf16le").toString("base64"));
    expect(calls[0]!.script).toContain("if (-not $true) { Answer 'absent' }");
    expect(windowsAclScript(root, false)).toContain("if (-not $false) { Answer 'absent' }");
  });

  it("says a missing directory is absent, unless it was to be made", async () => {
    const { run } = answering({ stdout: "absent\r\n" });
    expect(await secureWindowsStateTree("D:\\wim", false, run)).toBe(false);
    await expect(secureWindowsStateTree("D:\\wim", true, run)).rejects.toThrow(/could not check who can open it/);
  });

  it("says who can open it and the commands that keep them out", async () => {
    const { run } = answering({ stdout: `open\r\n${USER}\r\nD:\\wim\\device.json\r\n` });
    await expect(secureWindowsStateTree("D:\\wim\\", false, run)).rejects.toThrow(
      [
        "other accounts on this computer can open D:\\wim\\device.json, and this directory holds the device's keys. To keep them out, run these two commands, then try again:",
        'icacls "D:\\wim" /reset /t /q',
        `icacls "D:\\wim" /inheritance:r /grant:r "*${USER}:(OI)(CI)F" "*S-1-5-18:(OI)(CI)F" "*S-1-5-32-544:(OI)(CI)F" /q`,
      ].join("\n"),
    );
  });

  it.each<[string, Partial<RunResult>, string]>([
    ["what cannot be used as it is", { stdout: "refused\r\nD:\\wim is not a folder\r\n" }, "D:\\wim is not a folder"],
    ["an error", { code: 1, stderr: " Access is\r\n denied. " }, "could not check who can open it (Access is denied.)"],
    ["an exit with nothing said", { code: 5 }, "could not check who can open it (PowerShell exit 5)"],
    ["an answer before a failure", { code: 1, stdout: "private\r\n" }, "could not check who can open it (PowerShell exit 1)"],
    ["a check that ran out of time", { code: null, stopped: true }, "could not check who can open it (it took longer than 30 seconds)"],
    ["an answer it does not know", { stdout: "secured\r\n" }, "could not check who can open it (PowerShell exit 0)"],
  ])("refuses on %s", async (_, r, message) => {
    await expect(secureWindowsStateTree("D:\\wim", false, answering(r).run)).rejects.toThrow(new Error(message));
  });

  it("refuses when PowerShell cannot be started", async () => {
    const run: Run = () => Promise.reject(new Error("spawn EPERM"));
    await expect(secureWindowsStateTree("D:\\wim", false, run)).rejects.toThrow(new Error("could not check who can open it (spawn EPERM)"));
  });
});

describe("secureStateRoot", () => {
  it("asks PowerShell about a directory on another drive, and refuses it where there is none", async () => {
    const answer = await secureStateRoot("D:\\no such\\wim", WIN, false).catch((e: Error) => e.message);
    if (process.platform === "win32") expect(answer).toBe(false);
    else expect(answer).toMatch(/^could not check who can open it \(spawn .*powershell\.exe ENOENT\)$/);
  });

  /** An env whose check answers from `answers`, one after another, and keeps what it was asked. */
  function checking(...answers: Array<boolean | Error>) {
    const asked: boolean[] = [];
    const secureWindowsState = async (_root: string, create: boolean): Promise<boolean> => {
      asked.push(create);
      const next = answers.shift()!;
      if (next instanceof Error) throw next;
      return next;
    };
    return { env: { ...WIN, secureWindowsState }, asked };
  }

  it("checks nothing on POSIX, which has file modes", async () => {
    const { env, asked } = checking();
    expect(await secureStateRoot(await scratch("acl"), { ...env, platform: "linux" }, false)).toBe(true);
    expect(asked).toEqual([]);
  });

  it("does not check the default directory, or a Claude profile's under it", async () => {
    const appData = await scratch("acl-appdata");
    vi.stubEnv("APPDATA", appData);
    const { env, asked } = checking();
    for (const root of [join(appData, "worldinmotion"), join(appData, "worldinmotion", "profiles", "abc")]) expect(await secureStateRoot(root, env, true)).toBe(true);
    vi.stubEnv("APPDATA", undefined);
    expect(await secureStateRoot(join(homedir(), "AppData", "Roaming", "worldinmotion"), env, false)).toBe(true);
    expect(asked).toEqual([]);
  });

  it("knows the default directory before it exists, when the way to it has a link or a short name", async () => {
    const appData = join(await scratch("acl-way"), "link");
    await fs.symlink(await scratch("acl-way-real"), appData, "junction");
    vi.stubEnv("APPDATA", appData);
    const { env, asked } = checking();
    for (const root of [join(appData, "worldinmotion"), join(appData, "worldinmotion", "profiles", "abc")]) expect(await secureStateRoot(root, env, true)).toBe(true);
    expect(asked).toEqual([]);
  });

  it("checks a directory beside the default one, and one the default path only links to", async () => {
    const appData = await scratch("acl-linked");
    vi.stubEnv("APPDATA", appData);
    const { env, asked } = checking(true, true);
    expect(await secureStateRoot(join(appData, "worldinmotion-2"), env, false)).toBe(true);
    const elsewhere = await scratch("acl-elsewhere");
    await fs.symlink(elsewhere, join(appData, "worldinmotion"), "junction");
    expect(await secureStateRoot(join(appData, "worldinmotion"), env, false)).toBe(true);
    expect(asked).toEqual([false, false]);
  });

  it("checks once per process when it passes, and again after an absent directory or a failure", async () => {
    const root = await scratch("acl-once");
    const { env, asked } = checking(false, new Error("no"), true);
    expect(await secureStateRoot(root, env, false)).toBe(false);
    await expect(secureStateRoot(root, env, false)).rejects.toThrow("no");
    expect(await secureStateRoot(root, env, false)).toBe(true);
    expect(await secureStateRoot(root.toUpperCase(), env, true)).toBe(true);
    expect(asked).toEqual([false, false, false]);
  });
});

// The script itself, on a real Windows disk.
describe.runIf(process.platform === "win32")("the access lists of a real directory", { timeout: 60_000 }, () => {
  const icacls = (...args: string[]): string => execFileSync("icacls", args, { encoding: "utf8" });
  const EVERYONE = "*S-1-1-0";
  /** A scratch directory by its long name: the runner's temp path has a short one (RUNNER~1), which .NET spells out. */
  const long = async (prefix: string): Promise<string> => realpathSync.native(await scratch(prefix));
  const refusal = async (root: string): Promise<string> => secureWindowsStateTree(root, false).then(() => "", (e: Error) => e.message);
  /** Runs the commands a refusal prints, in cmd. */
  const follow = (message: string): void => void message.split("\n").slice(1).forEach((line) => execSync(line, { stdio: "pipe" }));

  it("makes a missing directory, and its parents, private", async () => {
    // The folder above it is shared with everyone.
    const open = await long("acl-real");
    icacls(open, "/grant", `${EVERYONE}:(OI)(CI)F`);
    const root = join(open, "new \u00e9", "wim");
    expect(await secureWindowsStateTree(root, false)).toBe(false);
    expect(existsSync(root)).toBe(false);
    expect(await secureWindowsStateTree(root, true)).toBe(true);
    await fs.mkdir(join(root, "meshes"));
    await fs.writeFile(join(root, "device.json"), "{}");
    expect(await secureWindowsStateTree(root, false)).toBe(true);
    expect(icacls(root)).not.toMatch(/Everyone/);
    expect(icacls(join(root, "device.json"))).not.toMatch(/Everyone/);
  });

  it("refuses a directory others can open, and takes it once its commands were run", async () => {
    const root = await long("acl-open");
    await fs.mkdir(join(root, "meshes"));
    await fs.writeFile(join(root, "meshes", "a.json"), "{}");
    icacls(root, "/grant", `${EVERYONE}:(OI)(CI)RX`);
    const said = await refusal(root);
    expect(said).toContain(`other accounts on this computer can open ${root}, `);
    follow(said);
    expect(await secureWindowsStateTree(root, false)).toBe(true);
    expect(await fs.readFile(join(root, "meshes", "a.json"), "utf8")).toBe("{}");
  });

  it("refuses one open file in a private directory, and a link", async () => {
    const root = join(await long("acl-child"), "wim");
    await secureWindowsStateTree(root, true);
    const file = join(root, "device.json");
    await fs.writeFile(file, "{}");
    icacls(file, "/grant", `${EVERYONE}:R`);
    const said = await refusal(root);
    expect(said).toContain(`can open ${file}, `);
    follow(said);
    expect(await secureWindowsStateTree(root, false)).toBe(true);
    await fs.symlink(await scratch("acl-target"), join(root, "linked"), "junction");
    expect(await refusal(root)).toBe(`${join(root, "linked")} is a link`);
    expect(await refusal(join(root, "linked"))).toMatch(/is a link; set WIM_HOME to the folder it leads to$/);
    expect(await refusal(file)).toBe(`${file} is not a folder`);
  });

  it("keeps a new device's keys to this user, whatever the parent folder allows", async () => {
    const open = await long("acl-home");
    icacls(open, "/grant", `${EVERYONE}:(OI)(CI)F`);
    const home = new Home(join(open, "wim"), { ...FS, uid: undefined });
    await home.createDevice("laptop");
    expect(icacls(home.devicePath)).not.toMatch(/Everyone/);
    expect((await home.requireDevice()).name).toBe("laptop");
    expect(await home.rootProblem()).toBeUndefined();
  });
});
