// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// Everything that differs between Linux, macOS and Windows, behind functions that take the
// platform as a parameter. Tests pass each platform in turn, so every branch runs on any machine.

import { b64u, sha256, utf8 } from "@worldinmotion/protocol";
import { posix, win32 } from "node:path";

export type Platform = "linux" | "darwin" | "win32" | (string & {});

/** The path module for a platform: Windows paths use `\` and drive letters. */
export function pathFor(platform: Platform): typeof posix {
  return platform === "win32" ? win32 : posix;
}

/**
 * Where state lives (design.md, state on disk), and why. `WIM_HOME` wins. Otherwise the XDG config
 * dir (or `%APPDATA%` on Windows), and under it a profile per `CLAUDE_CONFIG_DIR`, so two Claude
 * accounts for one OS user are two devices. `base` is that config directory's `worldinmotion`.
 */
export function homeChoice(env: Record<string, string | undefined>, platform: Platform, homedir: string): { root: string; why: string; base: string } {
  const path = pathFor(platform);
  const config =
    platform === "win32"
      ? (env["APPDATA"] ?? path.join(homedir, "AppData", "Roaming"))
      : (env["XDG_CONFIG_HOME"] ?? path.join(homedir, ".config"));
  const base = path.join(config, "worldinmotion");
  const explicit = env["WIM_HOME"];
  if (explicit !== undefined && explicit !== "") return { root: explicit, why: "WIM_HOME is set", base };
  const claude = env["CLAUDE_CONFIG_DIR"];
  if (claude === undefined || claude === "") return { root: base, why: "the default (neither WIM_HOME nor CLAUDE_CONFIG_DIR is set)", base };
  return {
    root: path.join(base, "profiles", b64u.encode(sha256(utf8(claude))).slice(0, 12)),
    why: `CLAUDE_CONFIG_DIR is set (${claude}), so this is that Claude profile's own device, not the one a shell without it uses`,
    base,
  };
}

export function defaultHome(env: Record<string, string | undefined>, platform: Platform, homedir: string): string {
  return homeChoice(env, platform, homedir).root;
}

/** The fields of an `fs.Stats` the permission checks read. */
export type FileFacts = { mode: number; uid: number; isFile: boolean; isSymlink: boolean; windowsAclSafe?: boolean };

/**
 * Why a key file must not be used, or undefined when it is fine. On POSIX the file must be a
 * regular file owned by this user with no group or other permission bits. Windows has no mode
 * bits (permissions are ACLs), so there it must also have passed the state tree's DACL check.
 */
export function keyFileProblem(facts: FileFacts, platform: Platform, myUid: number | undefined): string | undefined {
  if (facts.isSymlink) return "it is a symbolic link";
  if (!facts.isFile) return "it is not a regular file";
  if (platform === "win32") return facts.windowsAclSafe === true ? undefined : "its Windows access list was not verified";
  if (myUid !== undefined && facts.uid !== myUid) return "it is owned by another user";
  if ((facts.mode & 0o077) !== 0) return `it is readable by group or others (mode ${(facts.mode & 0o777).toString(8)}); run chmod 600 on it`;
  return undefined;
}

/** Same rule for a state directory: no group or other bits on POSIX. */
export function dirProblem(mode: number, platform: Platform, windowsAclSafe = false): string | undefined {
  if (platform === "win32") return windowsAclSafe ? undefined : "its Windows access list was not verified";
  return (mode & 0o077) === 0 ? undefined : `mode ${(mode & 0o777).toString(8)} lets group or others in; run chmod 700 on it`;
}

/**
 * Whether a lock holder is gone. A lock file names its holder's pid; signal 0 checks that the
 * process exists without touching it, on every platform Node supports. EPERM means it exists
 * but belongs to someone else, so it is still alive.
 */
export function pidAlive(pid: number, kill: (pid: number, signal: 0) => void): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Whether an exclusive create (`open` with `wx`) goes through a symbolic link at the path and
 * creates the link's target. POSIX `O_EXCL` refuses any name that exists, a dangling link
 * included. Windows `CREATE_NEW` follows the link, so there a link at a lock path would make the
 * lock a file wherever the link points.
 */
export function createFollowsLinks(platform: Platform): boolean {
  return platform === "win32";
}

/**
 * How many times a file call that fails with EPERM or EBUSY is tried again, 20 ms apart. POSIX
 * reports neither for a file that is merely in use. Windows does, for a moment: a rename onto a
 * file another handle has open (an antivirus scan included), and an open of a file that another
 * handle is deleting, which keeps its name ("delete pending") until the last handle closes.
 */
export function busyRetries(platform: Platform): number {
  return platform === "win32" ? 50 : 0;
}

/**
 * Whether an error code means "in use for a moment" rather than a real failure: EPERM or EBUSY,
 * on Windows only (see busyRetries). On POSIX those codes are real permission errors.
 */
export function momentarilyBusy(code: string | undefined, platform: Platform): boolean {
  return platform === "win32" && (code === "EPERM" || code === "EBUSY");
}

/** The fields of an `fs.Stats` the signer's directory check reads. */
export type DirFacts = { mode: number; uid: number; isDirectory: boolean; isSymlink: boolean; windowsAclSafe?: boolean };

/**
 * Why the signer's directory (`agent/` under the state directory) must not be used, or undefined.
 * Node cannot ask a Unix socket who connected (no SO_PEERCRED or getpeereid), so the directory is
 * the check: on POSIX a real directory owned by this user with no group or other bits, which the
 * kernel enforces on every connect. On Windows, the pipe token's state tree must pass its DACL check.
 */
export function agentDirProblem(facts: DirFacts, platform: Platform, myUid: number | undefined): string | undefined {
  if (facts.isSymlink) return "it is a symbolic link";
  if (!facts.isDirectory) return "it is not a directory";
  if (platform === "win32") return facts.windowsAclSafe === true ? undefined : "its Windows access list was not verified";
  if (myUid !== undefined && facts.uid !== myUid) return "it is owned by another user";
  return dirProblem(facts.mode, platform);
}

/**
 * The signer's address. POSIX: the Unix socket `sock` in its directory. Windows: a named pipe,
 * whose names are global, so it carries a random token kept in the directory: another user cannot
 * read it, so cannot open the pipe first and pose as the signer.
 */
export function agentEndpointFor(dir: string, platform: Platform, token: string): string {
  return platform === "win32" ? `\\\\.\\pipe\\wim-agent-${token}` : pathFor(platform).join(dir, "sock");
}

/** macOS refuses a Unix socket path over 103 bytes (104 with the terminator); Linux allows 107. */
export const SOCKET_PATH_MAX = 103;

/** Why a signer endpoint cannot be used, or undefined. Only Unix socket paths have a length limit. */
export function endpointProblem(endpoint: string, platform: Platform): string | undefined {
  if (platform === "win32" || Buffer.byteLength(endpoint) <= SOCKET_PATH_MAX) return undefined;
  return `the socket path ${endpoint} is over ${SOCKET_PATH_MAX} bytes: set WIM_HOME to a shorter directory`;
}
