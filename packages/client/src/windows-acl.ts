// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// Windows access-list protection for the state tree. Node's POSIX mode arguments do not set a
// Windows DACL, so built-in Windows PowerShell creates or validates one before state is used.

import { execFile as nodeExecFile } from "node:child_process";
import { windowsRoot } from "./autostart.ts";
import type { FsEnv } from "./fsx.ts";

type AclResult = { code: number | null; stdout: string; stderr: string };

export type WindowsAclRunner = (file: string, args: readonly string[], env: NodeJS.ProcessEnv) => Promise<AclResult>;

/**
 * Creates a private root for this user, SYSTEM and Administrators, or validates every existing
 * descendant without changing it. Reparse points and allow rules for any other principal are
 * refused. New root rules protect future children, and every inspected DACL is read from disk.
 */
export const WINDOWS_ACL_SCRIPT = String.raw`
Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

$target = [IO.Path]::GetFullPath($env:WIM_ACL_ROOT)
$currentSid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$systemSid = New-Object System.Security.Principal.SecurityIdentifier('S-1-5-18')
$administratorsSid = New-Object System.Security.Principal.SecurityIdentifier('S-1-5-32-544')
$creatorOwnerSid = New-Object System.Security.Principal.SecurityIdentifier('S-1-3-0')
$trustedSids = @($currentSid, $systemSid, $administratorsSid)
$trustedValues = @($trustedSids | ForEach-Object { $_.Value })
$acceptedAllowValues = @($trustedValues + $creatorOwnerSid.Value)
$fullControl = [Security.AccessControl.FileSystemRights]::FullControl
$containerAndObject = [Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [Security.AccessControl.InheritanceFlags]::ObjectInherit

function New-PrivateAcl([bool] $directory) {
  if ($directory) {
    $acl = New-Object System.Security.AccessControl.DirectorySecurity
    $inheritance = $containerAndObject
  } else {
    $acl = New-Object System.Security.AccessControl.FileSecurity
    $inheritance = [Security.AccessControl.InheritanceFlags]::None
  }
  $acl.SetAccessRuleProtection($true, $false)
  $acl.SetOwner($currentSid)
  foreach ($sid in $trustedSids) {
    $rule = New-Object System.Security.AccessControl.FileSystemAccessRule(
      $sid,
      $fullControl,
      $inheritance,
      [Security.AccessControl.PropagationFlags]::None,
      [Security.AccessControl.AccessControlType]::Allow
    )
    [void] $acl.AddAccessRule($rule)
  }
  return $acl
}

function Get-PathAcl([string] $path, [bool] $directory) {
  if ($directory) {
    return [IO.Directory]::GetAccessControl($path, [Security.AccessControl.AccessControlSections]::Access -bor [Security.AccessControl.AccessControlSections]::Owner)
  }
  return [IO.File]::GetAccessControl($path, [Security.AccessControl.AccessControlSections]::Access -bor [Security.AccessControl.AccessControlSections]::Owner)
}

function Assert-PrivateAcl([string] $path, [bool] $directory, [bool] $mustBeProtected) {
  $acl = Get-PathAcl $path $directory
  if ($mustBeProtected -and -not $acl.AreAccessRulesProtected) {
    throw "the DACL still inherits permissions: $path"
  }
  if ($trustedValues -notcontains $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value) {
    throw "an untrusted principal owns: $path"
  }
  $currentRights = [Security.AccessControl.FileSystemRights] 0
  $futureCurrentRights = [Security.AccessControl.FileSystemRights] 0
  $rules = $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
  foreach ($rule in $rules) {
    $sid = $rule.IdentityReference.Value
    if ($rule.AccessControlType -eq [Security.AccessControl.AccessControlType]::Allow -and $acceptedAllowValues -notcontains $sid) {
      throw "an untrusted principal remains on the DACL: $path"
    }
    if ($rule.AccessControlType -eq [Security.AccessControl.AccessControlType]::Allow -and $sid -eq $currentSid.Value) {
      $currentRights = $currentRights -bor $rule.FileSystemRights
      if (($rule.InheritanceFlags -band $containerAndObject) -eq $containerAndObject) {
        $futureCurrentRights = $futureCurrentRights -bor $rule.FileSystemRights
      }
    }
  }
  if (($currentRights -band $fullControl) -ne $fullControl) {
    throw "the current user lacks full control: $path"
  }
  if ($directory -and ($futureCurrentRights -band $fullControl) -ne $fullControl) {
    throw "the current user's rule does not protect future children: $path"
  }
}

$item = Get-Item -LiteralPath $target -Force -ErrorAction SilentlyContinue
$created = $false
if ($null -eq $item) {
  if ($env:WIM_ACL_CREATE -ne '1') {
    Write-Output 'absent'
    exit 0
  }
  [void] [IO.Directory]::CreateDirectory($target, (New-PrivateAcl $true))
  $created = $true
  $item = Get-Item -LiteralPath $target -Force
}
if (-not $item.PSIsContainer) {
  throw "the state root is not a directory: $target"
}
if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
  throw "the state root is a reparse point: $target"
}

Assert-PrivateAcl $target $true $created
$pending = New-Object 'System.Collections.Generic.Stack[string]'
$pending.Push($target)
while ($pending.Count -ne 0) {
  $directory = $pending.Pop()
  foreach ($entry in [IO.Directory]::EnumerateFileSystemEntries($directory)) {
    $attributes = [IO.File]::GetAttributes($entry)
    if (($attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
      throw "the state tree contains a reparse point: $entry"
    }
    $isDirectory = ($attributes -band [IO.FileAttributes]::Directory) -ne 0
    Assert-PrivateAcl $entry $isDirectory $false
    if ($isDirectory) {
      $pending.Push($entry)
    }
  }
}

Write-Output 'secured'
`.trim();

const realAclRunner: WindowsAclRunner = (file, args, env) =>
  new Promise((resolve, reject) => {
    nodeExecFile(file, [...args], { encoding: "utf8", env, windowsHide: true, timeout: 30_000, maxBuffer: 64 * 1024 }, (error, stdout, stderr) => {
      if (error !== null && typeof error.code !== "number") reject(error);
      else resolve({ code: error === null ? 0 : (error.code as number), stdout, stderr });
    });
  });

function encodedPowerShell(script: string): string {
  return Buffer.from(script, "utf16le").toString("base64");
}

/** Creates or verifies the private Windows DACL, or reports that a non-created root is absent. */
export async function secureWindowsStateTree(
  root: string,
  create: boolean,
  run: WindowsAclRunner = realAclRunner,
  systemRoot = process.env["SystemRoot"],
): Promise<boolean> {
  const program = `${windowsRoot(systemRoot)}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
  const args = ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encodedPowerShell(WINDOWS_ACL_SCRIPT)];
  const result = await run(program, args, { ...process.env, WIM_ACL_ROOT: root, WIM_ACL_CREATE: create ? "1" : "0" });
  if (result.code !== 0) {
    const detail = (result.stderr.trim() || result.stdout.trim()).replace(/\s+/g, " ");
    throw new Error(`Windows access-list protection failed${detail === "" ? "" : `: ${detail}`}`);
  }
  const answer = result.stdout.trim();
  if (answer === "secured") return true;
  if (answer === "absent" && !create) return false;
  throw new Error("Windows access-list protection returned an invalid result");
}

const securedRoots = new Map<string, Promise<boolean>>();

/** Runs the Windows boundary once per state root in this process, retrying after absence or error. */
export async function secureStateRoot(root: string, env: FsEnv, create: boolean): Promise<boolean> {
  if (env.platform !== "win32") return true;
  const key = root.toLowerCase();
  for (;;) {
    let pending = securedRoots.get(key);
    if (pending === undefined) {
      pending = (env.secureWindowsState ?? secureWindowsStateTree)(root, create);
      securedRoots.set(key, pending);
    }
    try {
      const exists = await pending;
      if (!exists && securedRoots.get(key) === pending) securedRoots.delete(key);
      if (exists || !create) return exists;
    } catch (error) {
      if (securedRoots.get(key) === pending) securedRoots.delete(key);
      throw error;
    }
  }
}
