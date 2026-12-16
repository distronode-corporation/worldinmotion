// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// The few file operations night watch needs: private directories, atomic writes (a reader sees
// the old file or the new one, never half), and reads that answer undefined for a missing file.

import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, readdir, readFile, rename, rm, type FileHandle } from "node:fs/promises";
import { dirname } from "node:path";

/** Creates `dir` and its parents, private to this user. */
export async function privateDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
}

/** Writes `path` whole: a flushed temp file beside it (mode 0600), then a rename over it. */
export async function writeAtomic(path: string, data: string): Promise<void> {
  await privateDir(dirname(path));
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  const handle = await open(tmp, "wx", 0o600);
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await renameOver(tmp, path);
  } catch (error) {
    // A rename that never went through leaves no temp file behind (as the client's writeAtomic).
    await remove(tmp);
    throw error;
  }
}

/** Waits `ms`: the default wait between renameOver's tries. */
export function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** How many times a rename Windows reports busy is tried, 20 ms apart (about a second in all). */
export const RENAME_TRIES = 50;

/**
 * Renames `from` over `to`. On Windows a file another handle has open (an antivirus scan of the
 * file the last write put there, a reader) refuses the rename with EPERM or EBUSY for a moment, so
 * it is tried again; on other systems those codes are real permission errors and throw at once,
 * as any other error does everywhere. The platform and the calls are parameters, so every branch
 * is tested on every system.
 */
export async function renameOver(
  from: string,
  to: string,
  platform: string = process.platform,
  ops: { rename: (from: string, to: string) => Promise<void>; sleep: (ms: number) => Promise<void> } = { rename, sleep: pause },
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await ops.rename(from, to);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (platform !== "win32" || (code !== "EPERM" && code !== "EBUSY") || attempt >= RENAME_TRIES) throw error;
      await ops.sleep(20);
    }
  }
}

/** The file's text, or undefined when it is not there. Any other failure throws. */
export async function readIfThere(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Open flags that never follow a link and never wait on a FIFO; a flag a platform lacks (Windows) is left out. */
export function safeReadFlags(c: { O_RDONLY: number; O_NOFOLLOW?: number; O_NONBLOCK?: number } = constants): number {
  return c.O_RDONLY | (c.O_NOFOLLOW ?? 0) | (c.O_NONBLOCK ?? 0);
}
const SAFE_READ = safeReadFlags();

/**
 * A file another process may have planted, read safely: its text; undefined when it is not there;
 * false when it is not a regular file of at most `max` bytes (a link, a FIFO, a directory, too big).
 */
export async function readRegular(path: string, max: number, openFile: (path: string, flags: number) => Promise<Pick<FileHandle, "stat" | "read" | "close">> = open): Promise<string | undefined | false> {
  let handle;
  try {
    handle = await openFile(path, SAFE_READ);
  } catch (error) {
    // ELOOP (a link), or anything else that cannot be opened as a plain file.
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? undefined : false;
  }
  try {
    if (!(await handle.stat()).isFile()) return false;
    // Read to at most one byte past the limit, so a file that grows after the check is still caught.
    const buf = Buffer.alloc(max + 1);
    let got = 0;
    while (got <= max) {
      const { bytesRead } = await handle.read(buf, got, max + 1 - got, null);
      if (bytesRead === 0) break;
      got += bytesRead;
    }
    return got > max ? false : buf.toString("utf8", 0, got);
  } finally {
    await handle.close();
  }
}

/** The names in `dir`, sorted; none when it is not there. */
export async function names(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir)).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

/** Removes a file; one already gone is fine. */
export async function remove(path: string): Promise<void> {
  await rm(path, { force: true });
}
