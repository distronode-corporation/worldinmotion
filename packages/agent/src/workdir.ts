// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// The one directory a job's model may read (`cwd`), and what it may never be: a place that holds
// the worker's own keys. It holds only what every allowed sender may read.

import { realpath as fsRealpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/**
 * How the worker tells its runner where its wim state (device keys, prekeys, messages) is, beside
 * `runner.passEnv`. A name of its own, never `WIM_HOME`: a wim the runner started would use that.
 */
export const STATE_DIR_ENV = "WIM_AGENT_STATE_DIR";

/** What a job must not reach. */
export interface Private {
  /** The runner's home directory: `cwd` may be inside it, never it or a directory above it. */
  home?: string | undefined;
  /** The worker's wim state directory: `cwd` may not hold it, nor be inside it. */
  stateDir?: string | undefined;
  /** Key files and sign-ins: none may be under `cwd`. */
  secrets?: readonly string[];
}

/** Whether `path` is `dir` or under it. Both are real paths. */
function within(path: string, dir: string): boolean {
  const r = relative(dir, path);
  return r === "" || (r !== ".." && !r.startsWith(`..${sep}`) && !isAbsolute(r));
}

/** Where a path leads, its links followed as far as it exists. Throws when a look fails for another reason: a link could be missed. */
async function real(path: string, realpath: (path: string) => Promise<string>): Promise<string> {
  const full = resolve(path);
  const up = dirname(full);
  return realpath(full).catch(async (error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw new Error(`${full} cannot be looked up (${error.code ?? error.message})`);
    return up === full ? full : join(await real(up, realpath), basename(full));
  });
}

/** Why a job may not have `cwd` as the directory it reads, in one line, or undefined when it may. A check that cannot be made is a reason too. */
export async function workdirProblem(cwd: string, p: Private, realpath: (path: string) => Promise<string> = (path) => fsRealpath(path)): Promise<string | undefined> {
  return reachProblem(cwd, p, realpath).catch((error: unknown) => `cwd ${cwd} cannot be checked: ${(error as Error).message}`);
}

async function reachProblem(cwd: string, p: Private, realpath: (path: string) => Promise<string>): Promise<string | undefined> {
  if (!isAbsolute(cwd)) return `cwd ${cwd} is not an absolute path`;
  const dir = await real(cwd, realpath);
  const advice = "make a directory that holds only what every allowed sender may read";
  if (dirname(dir) === dir) return `cwd ${cwd} is the whole file system: ${advice}`;
  if (p.home !== undefined && within(await real(p.home, realpath), dir)) return `cwd ${cwd} holds the home directory ${p.home}: ${advice}`;
  if (p.stateDir !== undefined) {
    const state = await real(p.stateDir, realpath);
    if (within(state, dir) || within(dir, state)) return `cwd ${cwd} and wim's state directory ${p.stateDir}, which has this device's keys, are one inside the other: ${advice}`;
  }
  for (const s of p.secrets ?? []) if (within(await real(s, realpath), dir)) return `cwd ${cwd} holds ${s}, which a job must not read: ${advice}`;
  return undefined;
}
