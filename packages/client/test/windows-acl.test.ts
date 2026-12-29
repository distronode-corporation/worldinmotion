// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";
import { secureWindowsStateTree, WINDOWS_ACL_SCRIPT, type WindowsAclRunner } from "../src/windows-acl.ts";

describe("Windows state ACL", () => {
  it("passes the untrusted path in the environment to an absolute system PowerShell", async () => {
    let called: { file: string; args: readonly string[]; env: NodeJS.ProcessEnv } | undefined;
    const run: WindowsAclRunner = async (file, args, env) => {
      called = { file, args, env };
      return { code: 0, stdout: "secured\r\n", stderr: "" };
    };
    await expect(secureWindowsStateTree("D:\\shared & public\\wim", true, run, "C:\\Windows")).resolves.toBe(true);
    expect(called?.file).toBe("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
    expect(called?.args.slice(0, 4)).toEqual(["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand"]);
    expect(Buffer.from(called!.args[4]!, "base64").toString("utf16le")).toBe(WINDOWS_ACL_SCRIPT);
    expect(called?.env["WIM_ACL_ROOT"]).toBe("D:\\shared & public\\wim");
    expect(called?.env["WIM_ACL_CREATE"]).toBe("1");
  });

  it("distinguishes an absent read root and fails closed on an ACL error", async () => {
    const absent: WindowsAclRunner = async () => ({ code: 0, stdout: "absent\n", stderr: "" });
    await expect(secureWindowsStateTree("D:\\private", false, absent)).resolves.toBe(false);
    const denied: WindowsAclRunner = async () => ({ code: 1, stdout: "", stderr: "untrusted principal remains" });
    await expect(secureWindowsStateTree("D:\\shared", true, denied)).rejects.toThrow(/untrusted principal remains/);
  });

  it("creates a protected DACL and validates every existing descendant without following links", () => {
    expect(WINDOWS_ACL_SCRIPT).toContain("SetAccessRuleProtection($true, $false)");
    expect(WINDOWS_ACL_SCRIPT).toContain("S-1-5-18");
    expect(WINDOWS_ACL_SCRIPT).toContain("S-1-5-32-544");
    expect(WINDOWS_ACL_SCRIPT).toContain("EnumerateFileSystemEntries");
    expect(WINDOWS_ACL_SCRIPT).toContain("acceptedAllowValues -notcontains $sid");
    expect(WINDOWS_ACL_SCRIPT).toContain("Assert-PrivateAcl $entry $isDirectory $false");
    expect(WINDOWS_ACL_SCRIPT).toContain("FileAttributes]::ReparsePoint");
  });
});
