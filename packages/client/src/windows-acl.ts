// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// Who may read the state directory on Windows. Node's file modes set no access list there, so a
// directory of the person's own choice (`WIM_HOME`) has whatever its parent folder gives. Windows
// PowerShell, which every Windows has, creates such a directory private, or reads the access
// lists of an existing one before anything in it is used. The default directory is in the user's
// profile, which Windows keeps from other users, and is not checked.

import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import { win32 } from "node:path";
import { dialogProgram, runProgram, type Run, type RunResult } from "./autostart.ts";
import type { FsEnv } from "./fsx.ts";
import { homeChoice } from "./platform.ts";

/** Longest one check may run: it reads the access list of every file in the directory. */
const CHECK_MS = 30_000;
const SYSTEM = "S-1-5-18";
const ADMINISTRATORS = "S-1-5-32-544";

/**
 * Creates `root` (with `create`) for this user, SYSTEM and Administrators alone, or reads the
 * access lists of it and everything in it, and changes nothing. Its answer is one word on the first
 * line: `private`, `absent`, `open` (someone else is on an access list; the user's SID and the path
 * follow) or `refused` (it cannot be used as it is; the reason follows). The path goes in as Base64,
 * so no character in it is read as script.
 *
 * CREATOR OWNER and OWNER RIGHTS (S-1-3-0, S-1-3-4) stand for a file's owner, and every owner is
 * checked. .NET reads a missing access list as "Everyone, full control", so that is `open` too.
 */
export function windowsAclScript(root: string, create: boolean): string {
  return String.raw`
Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = New-Object Text.UTF8Encoding $false } catch { }

$target = [IO.Path]::GetFullPath([Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${Buffer.from(root, "utf16le").toString("base64")}')))
$user = [Security.Principal.WindowsIdentity]::GetCurrent().User
$owners = @($user.Value, '${SYSTEM}', '${ADMINISTRATORS}')
$allowed = $owners + @('S-1-3-0', 'S-1-3-4')
$sections = [Security.AccessControl.AccessControlSections]::Access -bor [Security.AccessControl.AccessControlSections]::Owner

function Answer([string[]] $lines) {
  $lines | ForEach-Object { [Console]::Out.WriteLine($_) }
  exit 0
}

function Test-Entry([string] $path, [bool] $directory) {
  if ($directory) { $acl = [IO.Directory]::GetAccessControl($path, $sections) } else { $acl = [IO.File]::GetAccessControl($path, $sections) }
  if ($owners -notcontains $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value) {
    Answer 'refused', "another account owns $path"
  }
  foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
    if ($rule.AccessControlType -eq 'Allow' -and $allowed -notcontains $rule.IdentityReference.Value) {
      Answer 'open', $user.Value, $path
    }
  }
}

$item = Get-Item -LiteralPath $target -Force -ErrorAction SilentlyContinue
if ($null -eq $item) {
  if (-not $${String(create)}) { Answer 'absent' }
  $acl = New-Object Security.AccessControl.DirectorySecurity
  $acl.SetAccessRuleProtection($true, $false)
  $acl.SetOwner($user)
  foreach ($sid in $owners) {
    $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule((New-Object Security.Principal.SecurityIdentifier $sid), 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow')))
  }
  [void] [IO.Directory]::CreateDirectory($target, $acl)
  $item = Get-Item -LiteralPath $target -Force
}
if (-not $item.PSIsContainer) { Answer 'refused', "$target is not a folder" }
if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { Answer 'refused', "$target is a link; set WIM_HOME to the folder it leads to" }

Test-Entry $target $true
$pending = New-Object 'Collections.Generic.Stack[string]'
$pending.Push($target)
# What wim replaced or removed since it was listed has nothing to check.
while ($pending.Count -gt 0) {
  try { $entries = [IO.Directory]::GetFileSystemEntries($pending.Pop()) } catch [IO.DirectoryNotFoundException] { continue }
  foreach ($path in $entries) {
    try { $attributes = [IO.File]::GetAttributes($path) } catch [IO.FileNotFoundException], [IO.DirectoryNotFoundException] { continue }
    if ($attributes -band [IO.FileAttributes]::ReparsePoint) { Answer 'refused', "$path is a link" }
    $directory = [bool] ($attributes -band [IO.FileAttributes]::Directory)
    try { Test-Entry $path $directory } catch [IO.FileNotFoundException], [IO.DirectoryNotFoundException] { continue }
    if ($directory) { $pending.Push($path) }
  }
}
Answer 'private'
`.trim();
}

/** What to run so that only this user, SYSTEM and Administrators can open `root`, in cmd or PowerShell. */
function makePrivate(root: string, user: string): string {
  const dir = `"${win32.resolve(root)}"`;
  const grants = [user, SYSTEM, ADMINISTRATORS].map((sid) => `"*${sid}:(OI)(CI)F"`).join(" ");
  return `icacls ${dir} /reset /t /q\nicacls ${dir} /inheritance:r /grant:r ${grants} /q`;
}

/** Creates or checks a state directory (`windowsAclScript`): true when it is private, false when it is absent. */
export async function secureWindowsStateTree(root: string, create: boolean, run: Run = runProgram): Promise<boolean> {
  const script = Buffer.from(windowsAclScript(root, create), "utf16le").toString("base64");
  const args = ["-NoLogo", "-NoProfile", "-NonInteractive", "-OutputFormat", "Text", "-EncodedCommand", script];
  const r = await run(dialogProgram("powershell"), args, "", { timeoutMs: CHECK_MS }).catch((error: Error): RunResult => ({ code: null, stdout: "", stderr: error.message }));
  const [answer, first = "", second = ""] = r.stdout.split(/\r?\n/);
  if (r.code === 0 && answer === "private") return true;
  if (r.code === 0 && answer === "absent" && !create) return false;
  if (r.code === 0 && answer === "refused") throw new Error(first);
  if (r.code === 0 && answer === "open") {
    throw new Error(`other accounts on this computer can open ${second}, and this directory holds the device's keys. To keep them out, run these two commands, then try again:\n${makePrivate(root, first)}`);
  }
  const why = r.stopped === true ? `it took longer than ${CHECK_MS / 1000} seconds` : r.stderr.trim().replace(/\s+/g, " ") || `PowerShell exit ${String(r.code)}`;
  throw new Error(`could not check who can open it (${why})`);
}

/**
 * `path` with its links followed and its short names (`RUNNER~1`) spelled out, as far as it exists.
 * Windows takes forward slashes too, and a test that plays Windows on another system needs them.
 */
async function real(path: string): Promise<string> {
  const parent = win32.dirname(path);
  return fs.realpath(path.replaceAll("\\", "/")).catch(async () => (parent === path ? path : win32.join(await real(parent), win32.basename(path))));
}

/** Whether `root` really is the default directory or under it, links followed. */
async function inDefaultPlace(root: string): Promise<boolean> {
  const { base } = homeChoice({ APPDATA: process.env["APPDATA"] }, "win32", homedir());
  const from = win32.relative(win32.join(await real(win32.dirname(base)), win32.basename(base)), await real(root));
  return from === "" || (!from.startsWith("..") && !win32.isAbsolute(from));
}

/** The directories that passed in this process. */
const passed = new Set<string>();

/**
 * Whether the state directory may be used: true, or false when it does not exist yet and `create`
 * is not set. Throws when other accounts can open it, or that cannot be told. A directory that
 * passed is not checked again in this process. POSIX has file modes for this (`keyFileProblem`,
 * `dirProblem`).
 */
export async function secureStateRoot(root: string, env: FsEnv, create: boolean): Promise<boolean> {
  if (env.platform !== "win32" || (await inDefaultPlace(root))) return true;
  const key = root.toLowerCase();
  if (passed.has(key)) return true;
  const exists = await (env.secureWindowsState ?? secureWindowsStateTree)(root, create);
  if (exists) passed.add(key);
  return exists;
}
