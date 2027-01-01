// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// File helpers for state on disk: atomic writes, private directories, strict JSON reads and a
// lock file shared by every process of one device. No native addons: locks are `O_EXCL` files.

import { parseJson, randomBytes, b64u } from "@worldinmotion/protocol";
import { constants, promises as fs, type BigIntStats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { dirname } from "node:path";
import { busyRetries, createFollowsLinks, momentarilyBusy, pidAlive, type Platform } from "./platform.ts";

/** The `open` flag that refuses a symbolic link, where the platform has one (not on Windows). */
export function noFollow(c: { O_NOFOLLOW?: number }): number {
  return c.O_NOFOLLOW ?? 0;
}

/**
 * Opens a file, never through a link; undefined when it is missing, a link, or cannot be opened.
 * `flags` with O_NOFOLLOW refuse a link at the open, where the platform has it. Windows has none,
 * so on every platform the path must also still name the very file that was opened.
 */
export async function openNoFollow(path: string, flags: number): Promise<FileHandle | undefined> {
  const handle = await fs.open(path, flags).catch(() => undefined);
  if (handle === undefined) return undefined;
  let keep = false;
  try {
    const opened = await handle.stat({ bigint: true });
    const named = await fs.lstat(path, { bigint: true });
    keep = !named.isSymbolicLink() && named.ino === opened.ino;
    return keep ? handle : undefined;
  } finally {
    if (!keep) await handle.close();
  }
}

/**
 * Whether writes flush to disk before they name a file: always in production. The client tests
 * turn it off (test/fast-flush.ts), as a flush only matters when the machine loses power.
 */
export const durability = { flush: true };

/** The calls that can fail in ways tests need to provoke; swapped in tests, never in production. */
export const fsOps = {
  rename: (from: string, to: string): Promise<void> => fs.rename(from, to),
  openWritten: (path: string): Promise<FileHandle> => fs.open(path, "r+"),
  link: (existing: string, path: string): Promise<void> => fs.link(existing, path),
  copyNew: (from: string, to: string): Promise<void> => fs.copyFile(from, to, constants.COPYFILE_EXCL),
  lstat: (path: string): Promise<BigIntStats> => fs.lstat(path, { bigint: true }),
  readFile: (path: string): Promise<string> => fs.readFile(path, "utf8"),
  rm: (path: string): Promise<void> => fs.rm(path, { force: true }),
  unlink: (path: string): Promise<void> => fs.unlink(path),
  kill: (pid: number, signal: 0): void => void process.kill(pid, signal),
  readlink: (path: string): Promise<string> => fs.readlink(path),
  utimes: (path: string, at: Date): Promise<void> => fs.utimes(path, at, at),
  sleep: (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms)),
};

export type FsEnv = {
  platform: Platform;
  pid: number;
  /** Tests put another check of the state directory here; wim uses `secureWindowsStateTree` (windows-acl.ts). */
  secureWindowsState?: (root: string, create: boolean) => Promise<boolean>;
};

export const realFsEnv: FsEnv = { platform: process.platform, pid: process.pid };

function code(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

/**
 * Runs `op`, and again while the platform reports the file busy for a moment (see busyRetries).
 * Only for one named file that must be read or written now: a lock, the spool cursor, a rename
 * into place. A pass over a directory's entries skips a busy entry instead (see tryRemove).
 */
export async function whileBusy<T>(op: () => Promise<T>, platform: Platform): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await op();
    } catch (error) {
      if (!momentarilyBusy(code(error), platform) || attempt >= busyRetries(platform)) throw error;
      await fsOps.sleep(20);
    }
  }
}

/** Creates a directory (and parents) readable only by this user. */
export async function ensureDir(path: string): Promise<void> {
  await fs.mkdir(path, { recursive: true, mode: 0o700 });
}

/**
 * Runs `create`, which makes a file in the directory of `path`, and when that directory is
 * missing makes it (ensureDir) and runs `create` again. The directory is there on every write
 * after a state directory's first, so checking for it first would cost a call each time, and
 * file calls are slow on Windows (#195).
 */
export async function inDir<T>(path: string, create: () => Promise<T>): Promise<T> {
  try {
    return await create();
  } catch (error) {
    if (code(error) !== "ENOENT") throw error;
  }
  await ensureDir(dirname(path));
  return create();
}

/**
 * Writes a file atomically: a temp file in the same directory, flushed to disk, then renamed
 * over the target, so a reader sees the old or the new content and never half of it. `placing`
 * is given the temp file just before the rename (writeId), each time that is tried; when it throws,
 * nothing is renamed.
 */
export async function writeAtomic(path: string, data: string | Uint8Array, env: FsEnv = realFsEnv, mode = 0o600, placing?: (tmp: string) => Promise<void>): Promise<void> {
  const tmp = `${path}.${env.pid}.${b64u.encode(randomBytes(6))}.tmp`;
  const handle = await inDir(path, () => fs.open(tmp, "wx", mode));
  try {
    await handle.writeFile(data);
    if (durability.flush) await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await whileBusy(async () => {
      await placing?.(tmp);
      await fsOps.rename(tmp, path);
    }, env.platform);
  } catch (error) {
    await fs.rm(tmp, { force: true });
    throw error;
  }
}

const idOf = (st: BigIntStats): string => `${st.ino}-${st.mtimeNs}`;

/**
 * Which write a file holds: an identity that a rename keeps and that every later writeAtomic, or
 * write in place, changes. Undefined when there is no such file.
 */
export async function writeId(path: string): Promise<string | undefined> {
  try {
    return idOf(await fs.stat(path, { bigint: true }));
  } catch (error) {
    if (code(error) === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * Writes `data` over the write `id` (writeId) names, and only over that one: into that very file, so
 * one another writer renamed into place before or meanwhile stays, whole and with its own identity.
 * (One written in place at that very moment is not told apart.) Whether the path still held that
 * write. `data` is no shorter than what it replaces.
 */
export async function overwrite(path: string, id: string, data: string, env: FsEnv): Promise<boolean> {
  const handle = await whileBusy(() => fsOps.openWritten(path), env.platform).catch((error: unknown) => {
    if (code(error) !== "ENOENT") throw error;
  });
  if (handle === undefined) return false;
  try {
    const st = await handle.stat({ bigint: true });
    if (idOf(st) !== id) return false;
    await handle.writeFile(data);
    if (durability.flush) await handle.sync();
    return (await fs.stat(path, { bigint: true }).catch(() => undefined))?.ino === st.ino;
  } finally {
    await handle.close();
  }
}

/**
 * Writes a file that must not exist yet, whole or not at all: a flushed temp file hard-linked to
 * the target, which fails with EEXIST when the target is there. Where the file system has no hard
 * links, the target is created exclusively and written in place.
 */
export async function writeNew(path: string, data: string, env: FsEnv = realFsEnv, mode = 0o600): Promise<void> {
  const tmp = `${path}.${env.pid}.${b64u.encode(randomBytes(6))}.tmp`;
  await inDir(path, () => fs.writeFile(tmp, data, { mode, flag: "wx", flush: durability.flush }));
  try {
    await fsOps.link(tmp, path);
  } catch (error) {
    if (code(error) === "EEXIST") throw error;
    await fs.writeFile(path, data, { mode, flag: "wx", flush: durability.flush });
  } finally {
    // The file is there, or the error says why not: a temp file that is busy now changes neither.
    await fs.rm(tmp, { force: true }).catch(() => undefined);
  }
}

/**
 * Creates an empty file and flushes it to disk: what writeAtomic does for "", in fewer calls.
 * An empty file has no content a reader could see half of, so the temp file and the rename buy
 * nothing. The create is exclusive, so it never writes through a link; when anything is at the
 * path already (or the create fails for another reason), this is writeAtomic, which replaces it.
 */
export async function writeEmpty(path: string, env: FsEnv = realFsEnv, mode = 0o600): Promise<void> {
  const handle = await inDir(path, () => fs.open(path, "wx", mode)).catch(() => undefined);
  if (handle === undefined) return writeAtomic(path, "", env, mode);
  try {
    if (durability.flush) await handle.sync();
  } finally {
    await handle.close();
  }
}

/** A file's text, or undefined when it does not exist. */
export async function readText(path: string): Promise<string | undefined> {
  try {
    return await fsOps.readFile(path);
  } catch (error) {
    if (code(error) === "ENOENT") return undefined;
    throw error;
  }
}

/** A JSON file, parsed strictly (duplicate keys refused), or undefined when it does not exist. */
export async function readJson(path: string): Promise<unknown> {
  const text = await readText(path);
  if (text === undefined) return undefined;
  const parsed = parseJson(text);
  if (!parsed.ok) throw new Error(`${path}: ${parsed.reason === "duplicate_key" ? "duplicate key" : "not valid JSON"}`);
  return parsed.value;
}

/**
 * readJson where a damaged file counts as none. A read that failed rejects all the same (the system's
 * error has a code): the file may be whole, so nothing is concluded from it, deleted or written over it.
 */
export async function readUndamaged(path: string): Promise<unknown> {
  return readJson(path).catch((error: unknown) => {
    if (code(error) !== undefined) throw error;
    return undefined;
  });
}

/** How long a file whose reads keep failing holds back what came after it. */
const GIVE_UP_MS = 10 * 60_000;
/** Failures further apart than this are not one fault: nobody looked in between. */
const ONE_FAULT_MS = 60_000;

/**
 * The files whose reads fail now, by path, each since its first failed read (`performance.now()`,
 * which setting the clock does not move). Kept in the process: a restart starts the time again.
 */
export class FailedReads {
  private readonly since = new Map<string, { first: number; last: number; over: boolean }>();

  /**
   * Notes that a read of `path` failed: `waits` while what came after it is to wait for it, `gives_up`
   * once, when its reads have failed for GIVE_UP_MS, and `given_up` from then on.
   */
  failed(path: string): "waits" | "gives_up" | "given_up" {
    const now = performance.now();
    const was = this.since.get(path);
    if (was?.over === true) return "given_up";
    const first = was !== undefined && now - was.last <= ONE_FAULT_MS ? was.first : now;
    const over = now - first >= GIVE_UP_MS;
    this.since.set(path, { first, last: now, over });
    return over ? "gives_up" : "waits";
  }

  /** Notes that `path` was read, or is not there. */
  worked(path: string): void {
    this.since.delete(path);
  }
}

export async function writeJson(path: string, value: unknown, env: FsEnv = realFsEnv): Promise<void> {
  await writeAtomic(path, `${JSON.stringify(value, null, 1)}\n`, env);
}

/** Names in a directory, or none when it does not exist. */
export async function listDir(path: string): Promise<string[]> {
  try {
    return await fs.readdir(path);
  } catch (error) {
    if (code(error) === "ENOENT") return [];
    throw error;
  }
}

/** Names of the regular files in a directory (links and directories left out), or none when it does not exist. */
export async function listFiles(path: string): Promise<string[]> {
  try {
    return (await fs.readdir(path, { withFileTypes: true })).filter((e) => e.isFile()).map((e) => e.name);
  } catch (error) {
    if (code(error) === "ENOENT") return [];
    throw error;
  }
}

export async function removeFile(path: string): Promise<void> {
  await fsOps.rm(path);
}

/**
 * Removes a directory entry that a pass has dealt with, or that it claims by removing it. True
 * when it is gone. False when Windows reports it busy: another handle has it open, or it is
 * already being deleted and keeps its name until that handle closes. The pass then leaves the
 * entry alone, and a later pass that still finds it tries again, so one busy file never stalls or
 * fails the pass over the others.
 */
export async function tryRemove(path: string, env: FsEnv = realFsEnv): Promise<boolean> {
  try {
    await fsOps.rm(path);
    return true;
  } catch (error) {
    if (momentarilyBusy(code(error), env.platform)) return false;
    throw error;
  }
}

/**
 * Removes a file that two processes may each remove to claim what it asks for: true for the one that
 * did. False when it was gone already, or is busy (tryRemove): then another has it, or may have.
 */
export async function tryTake(path: string, env: FsEnv = realFsEnv): Promise<boolean> {
  try {
    await fsOps.unlink(path);
    return true;
  } catch (error) {
    if (code(error) === "ENOENT" || momentarilyBusy(code(error), env.platform)) return false;
    throw error;
  }
}

/**
 * Removes a lock this process holds, and only while it still does: a lock that names another
 * process (one that took it over, or a holder in another pid namespace with the same pid) is left
 * alone. It must go now, so a busy moment is waited out.
 */
export async function releaseLock(path: string, env: FsEnv = realFsEnv): Promise<void> {
  if (await lockMine(path, env)) await whileBusy(() => fsOps.rm(path), env.platform);
}

/** How long an empty lock file counts as one being written; after that its writer is taken to be dead. */
export const EMPTY_LOCK_MS = 5_000;

/**
 * A lock file's holder, its inode, and an identity that changes whenever the file is replaced;
 * undefined when it is gone. A lock that its holder is removing just then may be busy for a moment
 * on Windows.
 */
async function lookAt(path: string, env: FsEnv): Promise<{ holder: number | undefined; text: string; ino: string; id: string; age: number } | undefined> {
  try {
    const st = await whileBusy(() => fsOps.lstat(path), env.platform);
    // A link (or anything else) at a lock path is not a lock: it is taken over at once.
    const text = st.isFile() ? await whileBusy(() => fsOps.readFile(path), env.platform) : "(not a file)";
    const holder = /^[1-9]\d{0,15}$/.test(text) ? Number(text) : undefined;
    return { holder, text, ino: String(st.ino), id: `${st.ino}:${st.mtimeNs}:${text}`, age: Date.now() - Number(st.mtimeMs) };
  } catch (error) {
    if (code(error) === "ENOENT") return undefined;
    throw error;
  }
}

/** The pid namespace this process runs in, as Linux names it (`pid:[4026531836]`); undefined where it cannot be read. */
export async function ownPidNamespace(): Promise<string | undefined> {
  return fsOps.readlink("/proc/self/ns/pid").catch(() => undefined);
}

/**
 * Where a lock's holder records its pid namespace on Linux: beside the lock, so the lock file
 * itself stays the bare pid that every earlier client reads. The record names the holder's pid
 * and the lock file's inode, so it counts only for the very lock file it was written for. Its
 * modification time is the holder's heartbeat (refreshLock). It is left behind when the lock goes,
 * and the next holder writes over it.
 */
export function namespacePath(lockPath: string): string {
  return `${lockPath}.ns`;
}

const NS_RECORD = /^([1-9]\d{0,15}) (\d{1,20}) (\S{1,200})$/;

/**
 * How often a live holder refreshes its namespace record's modification time: on each pass of a
 * session's ticker that finds the last refresh this old (MeshSession), so a reader in another pid
 * namespace can tell a holder that runs from one that died there.
 */
export const LOCK_HEARTBEAT_MS = 40_000;

/**
 * How long a record from another pid namespace vouches for its holder after its last refresh: three
 * heartbeats, so two missed ones (a busy event loop, a pass that ran long) never cost a live holder
 * its lock, and a lock left by a holder that died there is free about two minutes later. A lock
 * taken with withLock never refreshes: it is held for a few file operations or one relay request
 * (15 s at most), or for one notice of `wim codex desktop-wake` (its programs are killed in time to
 * add up to 96 s at most), all inside this.
 */
export const FOREIGN_LOCK_STALE_MS = 3 * LOCK_HEARTBEAT_MS;

/**
 * The pid namespace recorded for this lock file and holder, and how long ago it was last refreshed;
 * undefined when there is none (another platform, an older client) or it is one for an earlier lock.
 */
async function recordedNamespace(path: string, holder: number, ino: string): Promise<{ ns: string; age: number } | undefined> {
  const m = NS_RECORD.exec(((await readText(namespacePath(path)).catch(() => undefined)) ?? "").trim());
  if (m === null || Number(m[1]) !== holder || m[2] !== ino) return undefined;
  // A record removed between the read and the stat is none.
  const st = await fsOps.lstat(namespacePath(path)).catch(() => undefined);
  return st === undefined ? undefined : { ns: m[3]!, age: Date.now() - Number(st.mtimeMs) };
}

/**
 * On Linux, records this process's pid namespace for the lock file it just created. It is written
 * while the lock is still empty, before the pid goes in, so no reader (an older one included) judges
 * the holder in between: an empty lock is one being written (see contend). Best effort: without a
 * record, readers judge the holder by its pid alone, as earlier clients do.
 */
async function recordNamespace(path: string, handle: FileHandle, env: FsEnv): Promise<void> {
  if (env.platform !== "linux") return;
  const ns = await ownPidNamespace();
  if (ns === undefined) return;
  const { ino } = await handle.stat({ bigint: true });
  // Renamed into place whole, but not flushed: a record lost in a crash only leaves a stale lock
  // judged by its pid, and a flush here would slow every lock this device takes.
  const tmp = `${namespacePath(path)}.${env.pid}.${b64u.encode(randomBytes(6))}.tmp`;
  await fs
    .writeFile(tmp, `${env.pid} ${ino} ${ns}\n`, { mode: 0o600, flag: "wx" })
    .then(() => fsOps.rename(tmp, namespacePath(path)))
    .catch(() => fsOps.rm(tmp).catch(() => undefined));
}

/**
 * Who holds a lock that names `holder`: this process (`mine`), another live process (`alive`), or
 * nobody (`gone`). On Linux a holder that recorded another pid namespace than this process's (a
 * Flatpak app, a container sharing the home folder, a sandboxed shell) is alive while it keeps its
 * record fresh (FOREIGN_LOCK_STALE_MS): its pid names another process here, or none, so `kill`
 * cannot tell. Once the record goes stale its holder is judged by its pid here, as one with no
 * record is: a pid no process here has is gone, and its lock is taken over; a pid another process
 * here has keeps the lock until that process exits. This process's own pid is never that holder.
 * Where this process's own namespace cannot be read, a recorded one cannot be shown to be the same,
 * so it counts as another.
 */
async function judge(path: string, holder: number, ino: string, env: FsEnv): Promise<"mine" | "alive" | "gone"> {
  if (env.platform === "linux") {
    const recorded = await recordedNamespace(path, holder, ino);
    if (recorded !== undefined && recorded.ns !== (await ownPidNamespace())) {
      if (recorded.age <= FOREIGN_LOCK_STALE_MS) return "alive";
      if (holder === env.pid) return "gone";
    }
  }
  if (holder === env.pid) return "mine";
  return pidAlive(holder, fsOps.kill) ? "alive" : "gone";
}

/**
 * A lock whose holder recorded another pid namespace than this process's: its pid and namespace,
 * how long ago its record was last refreshed, and whether a claim from here would take it over
 * now. Undefined for any other lock (none, one judged by its pid alone, this namespace's). For
 * `wim doctor`.
 */
export async function foreignLock(lockPath: string, env: FsEnv = realFsEnv): Promise<{ pid: number; ns: string; age: number; takeover: boolean } | undefined> {
  if (env.platform !== "linux") return undefined;
  const seen = await lookAt(lockPath, env);
  if (seen?.holder === undefined) return undefined;
  const recorded = await recordedNamespace(lockPath, seen.holder, seen.ino);
  if (recorded === undefined || recorded.ns === (await ownPidNamespace())) return undefined;
  return { pid: seen.holder, ns: recorded.ns, age: recorded.age, takeover: (await judge(lockPath, seen.holder, seen.ino, env)) === "gone" };
}

/**
 * Refreshes the namespace record of a lock this process holds (its modification time, to now), so
 * readers in other pid namespaces keep counting the holder alive. Best effort, and nothing when the
 * lock is not this process's: a record that cannot be touched only lets the lock go stale there,
 * where its holder is then judged by its pid.
 */
export async function refreshLock(lockPath: string, env: FsEnv = realFsEnv): Promise<void> {
  if (env.platform !== "linux" || !(await lockMine(lockPath, env))) return;
  await fsOps.utimes(namespacePath(lockPath), new Date()).catch(() => undefined);
}

/**
 * Puts back a fresh lock that a takeover moved aside: as a hard link to the same file, so the
 * inode its namespace record names is kept, or as a copy where the file system has no links.
 * Never over a newer one: a third process that took the free name holds the lock either way.
 */
async function restore(aside: string, path: string): Promise<void> {
  try {
    await fsOps.link(aside, path);
  } catch (error) {
    if (code(error) === "EEXIST") return;
    await fsOps.copyNew(aside, path).catch((error: unknown) => {
      if (code(error) !== "EEXIST") throw error;
    });
  }
}

/**
 * Removes a stale lock without ever removing a fresh one: the file is renamed aside first (only
 * one contender can move a given file), and removed only if it is still the stale file that was
 * looked at. A fresh lock that a contender put in place meanwhile is put back, never over a newer
 * one.
 */
async function takeOver(path: string, seen: string, env: FsEnv): Promise<void> {
  const aside = `${path}.${env.pid}.${b64u.encode(randomBytes(6))}.stale`;
  try {
    await fsOps.rename(path, aside);
  } catch (error) {
    // Another contender moved it first.
    if (code(error) === "ENOENT") return;
    throw error;
  }
  try {
    // Nothing else knows the aside name, so the file is there.
    if ((await lookAt(aside, env))!.id !== seen) await restore(aside, path);
  } finally {
    // A stale copy that cannot go yet is harmless: nothing reads the aside name.
    await tryRemove(aside, env);
  }
}

/**
 * One look at a lock that exists: held by a live process (`held`), being written (`busy`), gone
 * or taken over just now (`retry`). An empty file is a lock being written, until it is older than
 * EMPTY_LOCK_MS.
 */
async function contend(path: string, env: FsEnv, mine: boolean): Promise<"mine" | "held" | "busy" | "retry"> {
  const seen = await lookAt(path, env);
  if (seen === undefined) return "retry";
  const holder = seen.holder === undefined ? "gone" : await judge(path, seen.holder, seen.ino, env);
  // Another holder in this same process waits like any other (withLock): the lock is not reentrant.
  if (holder === "mine") return mine ? "mine" : "held";
  if (holder === "alive") return "held";
  if (seen.text === "" && seen.age < EMPTY_LOCK_MS) return "busy";
  await takeOver(path, seen.id, env);
  return "retry";
}

/** Creates the lock file with this process's pid; false when it already exists. */
async function create(path: string, env: FsEnv): Promise<boolean> {
  // Where the create would follow a link, anything at the path (a dangling link too) counts as
  // an existing lock, so a link is taken over like any other stale lock and never written through.
  if (createFollowsLinks(env.platform) && (await lookAt(path, env)) !== undefined) return false;
  try {
    // A lock its last holder is still removing is busy for a moment on Windows, not there or gone.
    const handle = await whileBusy(() => fs.open(path, "wx", 0o600), env.platform);
    await recordNamespace(path, handle, env);
    await handle.writeFile(String(env.pid));
    await handle.close();
    return true;
  } catch (error) {
    if (code(error) !== "EEXIST") throw error;
    return false;
  }
}

/** `withLock` waited as long as it may for the lock at `path`: another holder kept it. */
export class LockTimeout extends Error {
  readonly path: string;

  constructor(path: string) {
    super(`${path} is held by another process`);
    this.path = path;
  }
}

/**
 * Runs `fn` while holding `lockPath`. The lock file holds the holder's pid, so a lock left by a
 * process that died is taken over instead of blocking forever. Waits up to `timeoutMs`.
 */
export async function withLock<T>(lockPath: string, fn: () => Promise<T>, env: FsEnv = realFsEnv, timeoutMs = 10_000): Promise<T> {
  await ensureDir(dirname(lockPath));
  const started = performance.now();
  while (!(await create(lockPath, env))) {
    // Another holder in this same process waits like any other: the lock is not reentrant.
    if ((await contend(lockPath, env, false)) === "retry") continue;
    if (performance.now() - started > timeoutMs) throw new LockTimeout(lockPath);
    await fsOps.sleep(15);
  }
  try {
    return await fn();
  } finally {
    await releaseLock(lockPath, env);
  }
}

/**
 * `withLock` for an `fn` that takes something its caller is to give back later (a session, its lock). When
 * the lock cannot be let go of, the caller gets nothing, so `undo` gives that back. Its own failure is not
 * told: the lock's is.
 */
export async function takeUnder<T>(lockPath: string, fn: () => Promise<T>, undo: (taken: T) => Promise<unknown>, env: FsEnv = realFsEnv, timeoutMs?: number): Promise<T> {
  let taken: { it: T } | undefined;
  try {
    return await withLock(lockPath, async () => (taken = { it: await fn() }).it, env, timeoutMs);
  } catch (error) {
    if (taken !== undefined) await Promise.allSettled([undo(taken.it)]);
    throw error;
  }
}

/**
 * Claims a long-lived lock for this process (a session's liveness marker). Returns false when a
 * live process holds it. The caller removes it on exit; a crash leaves it stale, and the next
 * claim takes it over.
 */
export async function claimLock(lockPath: string, env: FsEnv = realFsEnv): Promise<boolean> {
  await ensureDir(dirname(lockPath));
  while (!(await create(lockPath, env))) {
    const state = await contend(lockPath, env, true);
    if (state === "mine") return true;
    if (state === "held") return false;
    if (state === "busy") await fsOps.sleep(15);
  }
  return true;
}

/** True when a live process other than this one holds `lockPath` (one in another pid namespace included). */
export async function lockHeld(lockPath: string, env: FsEnv = realFsEnv): Promise<boolean> {
  const seen = await lookAt(lockPath, env);
  return seen?.holder !== undefined && (await judge(lockPath, seen.holder, seen.ino, env)) === "alive";
}

/** True when the lock names `pid` and that process still holds it (this one included). */
export async function lockHeldBy(lockPath: string, pid: number, env: FsEnv = realFsEnv): Promise<boolean> {
  const seen = await lookAt(lockPath, env);
  return seen?.holder === pid && (await judge(lockPath, pid, seen.ino, env)) !== "gone";
}

/** True when this process holds `lockPath`: it names this pid, recorded (if at all) in this process's pid namespace. */
export async function lockMine(lockPath: string, env: FsEnv = realFsEnv): Promise<boolean> {
  const seen = await lookAt(lockPath, env);
  return seen?.holder === env.pid && (await judge(lockPath, env.pid, seen.ino, env)) === "mine";
}
