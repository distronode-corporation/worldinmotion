// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { execFileSync } from "node:child_process";
import { existsSync, promises as fs, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Run, RunResult } from "../src/autostart.ts";
import { Home, NotReadyYet } from "../src/home.ts";
import { secureStateRoot, secureWindowsStateTree, windowsAclScript } from "../src/windows-acl.ts";
import { FS, RelayHarness, run as wim, said, scratch, term } from "./helpers.ts";

const WIN = { platform: "win32", pid: process.pid };
/** A drive this computer does not have. */
const NO_DRIVE = `${[..."ZYXWVUTSRQPONMLKJIHGFED"].find((l) => !existsSync(`${l}:\\`))!}:\\`;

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
    expect(calls).toEqual([{ cmd: "D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", script: windowsAclScript(root, true), timeoutMs: 120_000 }]);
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

  it("says what is wrong first and what to use instead, and that this is a new device then", async () => {
    const { run } = answering({ stdout: "wrong\r\nanother account owns D:\\wim\\device.json\r\n" });
    await expect(secureWindowsStateTree("D:\\wim", false, run)).rejects.toThrow(
      new Error(
        "another account owns D:\\wim\\device.json. wim changed nothing there. Unset WIM_HOME to use the default directory, or set it to a directory that does not exist yet: wim makes that one private. " +
          "This device's keys stay where they are, so without them this computer is a new device. To bring it back into a mesh, another admin revokes the old device (`wim devices revoke <name>`) and makes an invite (`wim invite`), then you run `wim join <code>` here. " +
          "If the old device was the only admin, use `wim recover`. docs/configuration.md has the steps",
      ),
    );
  });

  const unchecked = (why: string): string => `could not check who can open it (${why}). wim uses a directory of your choice only after that check; the default directory needs none (unset WIM_HOME)`;
  it.each<[string, Partial<RunResult>, string]>([
    ["what cannot be used as it is", { stdout: "refused\r\nD:\\wim is not a folder\r\n" }, "D:\\wim is not a folder"],
    ["an error", { code: 1, stderr: " Access is\r\n denied. " }, unchecked("Access is denied.")],
    ["an exit with nothing said", { code: 5 }, unchecked("PowerShell exit 5")],
    ["an answer before a failure", { code: 1, stdout: "private\r\n" }, unchecked("PowerShell exit 1")],
    ["a check that ran out of time", { code: null, stopped: true }, unchecked("it took longer than 120 seconds, as it can in a slow network folder or with very many files")],
    ["a check that ran out of time after it began to answer", { code: null, stopped: true, stdout: "private\r\n" }, unchecked("it took longer than 120 seconds, as it can in a slow network folder or with very many files")],
    ["an answer it does not know", { stdout: "secured\r\n" }, unchecked("PowerShell exit 0")],
  ])("refuses on %s", async (_, r, message) => {
    await expect(secureWindowsStateTree("D:\\wim", false, answering(r).run)).rejects.toThrow(new Error(message));
  });

  it("refuses when PowerShell cannot be started", async () => {
    const run: Run = () => Promise.reject(new Error("spawn EPERM"));
    await expect(secureWindowsStateTree("D:\\wim", false, run)).rejects.toThrow(new Error(unchecked("spawn EPERM")));
  });
});

describe("secureStateRoot", () => {
  it("asks PowerShell about a directory that is there, and refuses it where there is none", async () => {
    const answer = await secureStateRoot(await scratch("acl-ask"), WIN, false).catch((e: Error) => e.message);
    if (process.platform === "win32") expect(answer).toBe(true);
    else expect(answer).toMatch(/^could not check who can open it \(spawn .*powershell\.exe ENOENT\)\. /);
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

  it("says a missing directory is missing without PowerShell, unless it is to be made", async () => {
    const { env, asked } = checking(true);
    const root = join(await scratch("acl-missing"), "a", "wim");
    expect(await secureStateRoot(root, env, false)).toBe(false);
    expect(await secureStateRoot("no-such-wim-directory", env, false)).toBe(false);
    expect(asked).toEqual([]);
    expect(await secureStateRoot(root, env, true)).toBe(true);
    expect(asked).toEqual([true]);
  });

  it("does not take a directory on a drive that is not connected for a missing one", async () => {
    const { env, asked } = checking();
    for (const create of [false, true]) {
      const error = await secureStateRoot(`${NO_DRIVE}home\\wim`, env, create).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(NotReadyYet);
      expect((error as Error).message).toBe(`${NO_DRIVE} cannot be reached: connect that drive or network share, then try again`);
    }
    expect(asked).toEqual([]);
  });

  it("leaves a path that cannot be looked at to the check", async () => {
    const { env, asked } = checking(new Error("no"));
    await expect(secureStateRoot(join(await scratch("acl-bad"), "bad\0name"), env, false)).rejects.toThrow("no");
    expect(asked).toEqual([false]);
  });

  it("checks nothing on POSIX, which has file modes", async () => {
    const { env, asked } = checking();
    expect(await secureStateRoot(await scratch("acl"), { ...env, platform: "linux" }, false)).toBe(true);
    expect(asked).toEqual([]);
  });

  it("does not check the default directory, or one under it whatever its name", async () => {
    const appData = await scratch("acl-appdata");
    vi.stubEnv("APPDATA", appData);
    const { env, asked } = checking();
    for (const under of [[], ["profiles", "abc"], ["..archive"]]) expect(await secureStateRoot(join(appData, "worldinmotion", ...under), env, true)).toBe(true);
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
    const { env, asked } = checking(true, true, true);
    await fs.mkdir(join(appData, "worldinmotion-2"));
    expect(await secureStateRoot(join(appData, "worldinmotion-2"), env, false)).toBe(true);
    expect(await secureStateRoot(appData, env, false)).toBe(true);
    const elsewhere = await scratch("acl-elsewhere");
    await fs.symlink(elsewhere, join(appData, "worldinmotion"), "junction");
    expect(await secureStateRoot(join(appData, "worldinmotion"), env, false)).toBe(true);
    expect(asked).toEqual([false, false, false]);
  });

  it("checks once per process when it passes, and again after an absent directory or a failure", async () => {
    const base = await scratch("acl-once");
    const root = join(base, "wim");
    // One directory on Windows, two where names keep their case.
    for (const name of ["wim", "WIM"]) await fs.mkdir(join(base, name), { recursive: true });
    const { env, asked } = checking(false, new Error("no"), true);
    expect(await secureStateRoot(root, env, false)).toBe(false);
    await expect(secureStateRoot(root, env, false)).rejects.toThrow("no");
    expect(await secureStateRoot(root, env, false)).toBe(true);
    expect(await secureStateRoot(join(base, "WIM"), env, true)).toBe(true);
    expect(asked).toEqual([false, false, false]);
  });

  it("looks each time whether a directory that passed is still there", async () => {
    const root = join(await scratch("acl-gone"), "wim");
    await fs.mkdir(root);
    const { env, asked } = checking(true, true);
    expect(await secureStateRoot(root, env, false)).toBe(true);
    const lstat = vi.spyOn(fs, "lstat").mockRejectedValueOnce(Object.assign(new Error("gone"), { code: "ENOENT" }));
    const stat = vi.spyOn(fs, "stat").mockRejectedValueOnce(Object.assign(new Error("gone"), { code: "ENOENT" }));
    const error = await secureStateRoot(root, env, false).catch((e: unknown) => e);
    lstat.mockRestore();
    stat.mockRestore();
    expect(error).toBeInstanceOf(NotReadyYet);
    expect((error as Error).message).toContain("cannot be reached: connect that drive or network share");
    // Back again: what passed still counts.
    expect(await secureStateRoot(root, env, false)).toBe(true);
    expect(asked).toEqual([false]);
    // Removed: absent, and one that is there later is checked like any other.
    await fs.rmdir(root);
    expect(await secureStateRoot(root, env, false)).toBe(false);
    await fs.mkdir(root);
    expect(await secureStateRoot(root, env, false)).toBe(true);
    expect(asked).toEqual([false, false]);
  });
});

// `CliIO.secureWindowsState` stands in for PowerShell, so these run on every system.
describe("wim commands and a chosen directory on Windows", () => {
  /** A terminal whose directory is not there yet, and what its check was asked. The check fails when something made it before. */
  async function fresh() {
    const root = join(await scratch("acl-first"), "wim");
    const asked: boolean[] = [];
    const secureWindowsState = async (path: string, create: boolean): Promise<boolean> => {
      asked.push(create);
      await fs.mkdir(path);
      return true;
    };
    return { root, asked, t: term(root, new RelayHarness(), { platform: "win32", secureWindowsState }) };
  }
  const SETTINGS = [
    ["crash-reports", "off"],
    ["crash-reports", "on"],
    ["legacy-boxes", "refuse"],
    ["legacy-boxes", "accept"],
  ] as const;

  it.each(SETTINGS)("wim %s %s makes it private before it writes", async (command, value) => {
    const { root, asked, t } = await fresh();
    t.answers.push("y");
    expect(await wim(t, command, value)).toBe(0);
    expect(asked).toEqual([true]);
    // Each setting is a file of the command's name.
    expect(await fs.readdir(root)).toEqual([command]);
  });

  it("what only reads makes no directory", async () => {
    for (const argv of [["crash-reports"], ["legacy-boxes"], ["status"], ["doctor"], ["signer", "status"], ["signer", "stop"], ["recovery", "show"], ["invite", "show"], ["peers"], ["approvals", "status"], ["notify-test"]]) {
      const { root, asked, t } = await fresh();
      await wim(t, ...argv);
      expect([argv, existsSync(root), asked]).toEqual([argv, false, []]);
    }
  });

  it("nothing is read or written in one that is not private", async () => {
    const root = await scratch("acl-not-private");
    await fs.writeFile(join(root, "crash-reports"), "on\n");
    await fs.writeFile(join(root, "legacy-boxes"), "accept\n");
    // Where a signer listens, as its file would name it.
    await fs.mkdir(join(root, "agent"));
    await fs.writeFile(join(root, "agent", "pipe"), "not-this-devices-signer\n");
    const secureWindowsState = (): Promise<boolean> => Promise.reject(new Error("not private"));
    for (const argv of [...SETTINGS, ["crash-reports"], ["legacy-boxes"], ["recovery", "show"], ["notify-test"], ["init"], ["signer", "status"], ["signer", "lock"], ["signer", "stop"], ["signer", "unlock"]]) {
      const t = term(root, new RelayHarness(), { platform: "win32", secureWindowsState });
      t.answers.push("y");
      expect(await wim(t, ...argv)).toBe(1);
      expect([argv, t.err, t.out, t.answers]).toEqual([argv, [`wim: refusing to use ${root}: not private`], [], ["y"]]);
    }
    expect(await fs.readdir(root)).toEqual(["agent", "crash-reports", "legacy-boxes"]);
    expect(await fs.readFile(join(root, "crash-reports"), "utf8")).toBe("on\n");
    expect(await fs.readFile(join(root, "legacy-boxes"), "utf8")).toBe("accept\n");
  });

  it("wim doctor names a drive that is not connected", async () => {
    const root = `${NO_DRIVE}wim`;
    const t = term(root, new RelayHarness(), { platform: "win32" });
    expect(await wim(t, "doctor")).toBe(1);
    expect(said(t)).toContain(`problem  refusing to use ${root}: ${NO_DRIVE} cannot be reached: connect that drive or network share, then try again`);
  });
});

// The script itself, on a real Windows disk. Accounts go in and out by number: their names are in the system's language.
describe.runIf(process.platform === "win32")("the access lists of a real directory", { timeout: 60_000 }, () => {
  const icacls = (...args: string[]): string => execFileSync("icacls", args, { encoding: "utf8" });
  const EVERYONE = "*S-1-1-0";
  const USERS = "*S-1-5-32-545";
  const LETS_IN = "lets in accounts other than yours, SYSTEM and Administrators. ";
  /** A scratch directory by its long name: the runner's temp path has a short one (RUNNER~1), which .NET spells out. */
  const long = async (prefix: string): Promise<string> => realpathSync.native(await scratch(prefix));
  const refusal = async (root: string): Promise<string> => secureWindowsStateTree(root, false).then(() => "", (e: Error) => e.message);
  /** A private directory with a file in a folder of its own. */
  const tree = async (prefix: string): Promise<{ root: string; file: string }> => {
    const root = join(await long(prefix), "wim");
    expect(await secureWindowsStateTree(root, true)).toBe(true);
    const file = join(root, "meshes", "a.json");
    await fs.mkdir(join(root, "meshes"));
    await fs.writeFile(file, "{}");
    expect(await refusal(root)).toBe("");
    return { root, file };
  };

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
    expect(await refusal(open)).toContain(`the access list of ${open} ${LETS_IN}`);
  });

  it.each([EVERYONE, USERS])("refuses a directory that lets in %s, changes nothing in it, and takes it without", async (account) => {
    const { root, file } = await tree("acl-open");
    icacls(root, "/grant", `${account}:(OI)(CI)RX`);
    const before = icacls(root, "/t");
    expect(await refusal(root)).toContain(`the access list of ${root} ${LETS_IN}`);
    expect(icacls(root, "/t")).toBe(before);
    icacls(root, "/remove", account);
    expect(await refusal(root)).toBe("");
    expect(await fs.readFile(file, "utf8")).toBe("{}");
  });

  it("refuses one open file in a private directory, and a link", async () => {
    const { root, file } = await tree("acl-child");
    icacls(file, "/grant", `${USERS}:R`);
    expect(await refusal(root)).toContain(`the access list of ${file} ${LETS_IN}`);
    icacls(file, "/remove", USERS);
    expect(await refusal(root)).toBe("");
    await fs.symlink(await scratch("acl-target"), join(root, "linked"), "junction");
    expect(await refusal(root)).toMatch(/\\linked is a link\. wim changed nothing there\./);
    expect(await refusal(join(root, "linked"))).toMatch(/is a link; set WIM_HOME to the folder it leads to$/);
    expect(await refusal(file)).toBe(`${file} is not a folder`);
  });

  it("refuses what it cannot look at, by a missing drive or share", async () => {
    expect(await refusal(`${NO_DRIVE}wim`)).toContain(`${NO_DRIVE}wim cannot be looked at: `);
    await expect(secureStateRoot("\\\\localhost\\wim-no-such-share\\wim", WIN, false)).rejects.toThrow(/wim-no-such-share\\ cannot be reached: /);
  });

  it("keeps a new device's keys to this user, whatever the parent folder allows", async () => {
    const open = await long("acl-home");
    icacls(open, "/grant", `${EVERYONE}:(OI)(CI)F`);
    const home = new Home(join(open, "wim"), { ...FS, uid: undefined });
    await home.createDevice("laptop");
    expect(await secureWindowsStateTree(home.root, false)).toBe(true);
    expect((await home.requireDevice()).name).toBe("laptop");
    expect(await home.rootProblem()).toBeUndefined();
  });
});
