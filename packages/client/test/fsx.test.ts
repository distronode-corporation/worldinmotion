// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { promises as fs } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { claimLock, durability, ensureDir, fsOps, listDir, lockHeld, readJson, readText, releaseLock, removeFile, tryRemove, tryTake, whileBusy, withLock, writeAtomic, writeEmpty, writeJson, writeNew } from "../src/fsx.ts";
import { FS, POSIX, POSIX_VIEW, scratch } from "./helpers.ts";

const realRename = fsOps.rename;
const realKill = fsOps.kill;
const realSleep = fsOps.sleep;
const realReadFile = fsOps.readFile;
const realRm = fsOps.rm;
afterEach(() => {
  durability.flush = false;
  vi.restoreAllMocks();
  fsOps.readFile = realReadFile;
  fsOps.rm = realRm;
  fsOps.rename = realRename;
  fsOps.kill = realKill;
  fsOps.sleep = realSleep;
});

describe("flushes", () => {
  it("every write flushes what it wrote before it names the file, unless the tests turned flushes off", async () => {
    const dir = await scratch();
    // Every FileHandle shares one prototype: take it from a handle, and count its syncs.
    const probe = await fs.open(join(dir, "probe"), "w");
    const proto = Object.getPrototypeOf(probe) as { sync(): Promise<void> };
    await probe.close();
    const syncs = vi.spyOn(proto, "sync");
    const writes = vi.spyOn(fs, "writeFile");
    const writeAll = async (tag: string) => {
      await writeAtomic(join(dir, `a${tag}`), "atomic");
      await writeEmpty(join(dir, `e${tag}`));
      await writeNew(join(dir, `n${tag}`), "new");
      // Where the file system has no hard links, writeNew writes the file in place, flushed too.
      const realLink = fsOps.link;
      fsOps.link = async () => {
        throw Object.assign(new Error("no links"), { code: "EPERM" });
      };
      try {
        await writeNew(join(dir, `m${tag}`), "in place");
      } finally {
        fsOps.link = realLink;
      }
    };
    const flushed = () => writes.mock.calls.map((c) => (c[2] as { flush?: boolean }).flush);
    durability.flush = true;
    await writeAll("1");
    // writeAtomic and writeEmpty sync their handle; writeFile flushes through one too, three times.
    expect(syncs).toHaveBeenCalledTimes(5);
    expect(flushed()).toEqual([true, true, true]);
    syncs.mockClear();
    writes.mockClear();
    durability.flush = false;
    await writeAll("2");
    expect(syncs).not.toHaveBeenCalled();
    expect(flushed()).toEqual([false, false, false]);
    expect(await readText(join(dir, "m2"))).toBe("in place");
  });
});

describe("writeAtomic", () => {
  it("writes a private file and replaces it whole", async () => {
    const dir = await scratch();
    const p = join(dir, "a", "b.json");
    await writeAtomic(p, "one");
    await writeAtomic(p, new TextEncoder().encode("two"));
    expect(await readText(p)).toBe("two");
    // Windows has no POSIX mode bits to check.
    if (POSIX) {
      expect((await fs.stat(p)).mode & 0o777).toBe(0o600);
      expect((await fs.stat(join(dir, "a"))).mode & 0o777).toBe(0o700);
    }
    expect((await listDir(join(dir, "a"))).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });

  it("retries a busy rename on Windows and gives up after the retries", async () => {
    const dir = await scratch();
    let calls = 0;
    fsOps.sleep = async () => undefined;
    fsOps.rename = async (a, b) => {
      calls++;
      if (calls < 3) throw Object.assign(new Error("busy"), { code: "EBUSY" });
      await realRename(a, b);
    };
    await writeAtomic(join(dir, "w"), "x", { platform: "win32", pid: 1 });
    expect(calls).toBe(3);
    fsOps.rename = async () => {
      throw Object.assign(new Error("perm"), { code: "EPERM" });
    };
    await expect(writeAtomic(join(dir, "w2"), "x", { platform: "win32", pid: 1 })).rejects.toThrow("perm");
    await expect(writeAtomic(join(dir, "w3"), "x", FS)).rejects.toThrow("perm");
    fsOps.rename = async () => {
      throw Object.assign(new Error("other"), { code: "EIO" });
    };
    await expect(writeAtomic(join(dir, "w4"), "x", { platform: "win32", pid: 1 })).rejects.toThrow("other");
    // What `placing` says counts for each try: one that ends the write between two of them keeps the old file.
    fsOps.rename = realRename;
    await writeAtomic(join(dir, "w5"), "old");
    let tries = 0;
    fsOps.rename = async () => {
      tries++;
      throw Object.assign(new Error("perm"), { code: "EPERM" });
    };
    const placing = async (): Promise<void> => (tries > 0 ? Promise.reject(new Error("stopped")) : undefined);
    await expect(writeAtomic(join(dir, "w5"), "new", { platform: "win32", pid: 1 }, 0o600, placing)).rejects.toThrow("stopped");
    expect(tries).toBe(1);
    expect(await fs.readFile(join(dir, "w5"), "utf8")).toBe("old");
    expect((await listDir(dir)).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });

  it("closes the temp file when the write fails", async () => {
    const dir = await scratch();
    await expect(writeAtomic(join(dir, "x"), 5 as unknown as string)).rejects.toThrow();
  });
});

describe("writeEmpty", () => {
  it("creates a private empty file, its directory too, and replaces whatever is at the path as writeAtomic does", async () => {
    const dir = await scratch();
    const p = join(dir, "a", "b.delivered");
    await writeEmpty(p);
    expect(await readText(p)).toBe("");
    if (POSIX) {
      expect((await fs.stat(p)).mode & 0o777).toBe(0o600);
      expect((await fs.stat(join(dir, "a"))).mode & 0o777).toBe(0o700);
    }
    // A file there already is replaced, never appended to or kept.
    await fs.writeFile(p, "left over");
    await writeEmpty(p);
    expect(await readText(p)).toBe("");
    // Never written through a link: the link is replaced and its target left alone.
    if (POSIX) {
      const target = join(dir, "target");
      await fs.writeFile(target, "keep");
      const link = join(dir, "a", "c.delivered");
      await fs.symlink(target, link);
      await writeEmpty(link);
      expect((await fs.lstat(link)).isFile()).toBe(true);
      expect(await readText(target)).toBe("keep");
    }
  });
});

describe("reads", () => {
  it("returns undefined for missing files and rethrows other errors", async () => {
    const dir = await scratch();
    expect(await readText(join(dir, "none"))).toBeUndefined();
    expect(await readJson(join(dir, "none"))).toBeUndefined();
    expect(await listDir(join(dir, "none"))).toEqual([]);
    await expect(readText(dir)).rejects.toThrow();
    await fs.writeFile(join(dir, "f"), "x");
    await expect(listDir(join(dir, "f"))).rejects.toThrow();
  });

  it("waits out a busy moment for one named file, on Windows only, and nowhere else", async () => {
    const dir = await scratch();
    const p = join(dir, "f");
    await fs.writeFile(p, "12");
    fsOps.sleep = async () => undefined;
    // A file another handle is deleting answers EPERM until that handle closes.
    let fails = 0;
    fsOps.readFile = async (path) => {
      if (fails-- > 0) throw Object.assign(new Error("delete pending"), { code: "EPERM" });
      return realReadFile(path);
    };
    const win = { platform: "win32", pid: 1 } as const;
    const posix = { platform: "linux", pid: 1 } as const;
    fails = 2;
    expect(await whileBusy(() => readText(p), win.platform)).toBe("12");
    fails = 1;
    await expect(whileBusy(() => readText(p), posix.platform)).rejects.toThrow("delete pending");
    // A plain read never waits: a pass over many entries skips a busy one at once.
    fails = 1;
    await expect(readText(p)).rejects.toThrow("delete pending");
    // A lock being removed by its holder is looked at again, not an error. ("left over" names
    // no holder, so it is taken over.)
    const lock = join(dir, "l.lock");
    await fs.writeFile(lock, "left over");
    fails = 2;
    expect(await withLock(lock, async () => "in", win)).toBe("in");
    await fs.writeFile(lock, "left over");
    fails = 1;
    await expect(withLock(lock, async () => "in", posix)).rejects.toThrow("delete pending");
    // Whether a live process holds a lock is read through a busy moment too.
    await fs.writeFile(lock, String(process.pid));
    fails = 2;
    expect(await lockHeld(lock, { ...win, pid: process.pid + 1 })).toBe(true);
    fsOps.readFile = realReadFile;
    // Releasing a lock waits out a busy moment; removing a directory entry does not.
    let rmFails = 0;
    fsOps.rm = async (path) => {
      if (rmFails-- > 0) throw Object.assign(new Error("in use"), { code: "EBUSY" });
      return realRm(path);
    };
    rmFails = 2;
    await releaseLock(lock, { ...win, pid: process.pid });
    expect(await readText(lock)).toBeUndefined();
    await fs.writeFile(p, "x");
    rmFails = 1;
    expect(await tryRemove(p, win)).toBe(false);
    expect(await readText(p)).toBe("x");
    expect(await tryRemove(p, win)).toBe(true);
    expect(await readText(p)).toBeUndefined();
    await fs.writeFile(p, "x");
    rmFails = 1;
    await expect(tryRemove(p, posix)).rejects.toThrow("in use");
  });

  it("gives a file that two would take to the one whose removal found it, and says what else went wrong", async () => {
    const p = join(await scratch(), "f");
    await fs.writeFile(p, "x");
    expect([await tryTake(p), await tryTake(p)]).toEqual([true, false]);
    await fs.mkdir(p);
    // Windows says of a directory what it says of a file in use, and that is no error there (tryRemove).
    await expect(tryTake(p, { platform: POSIX_VIEW, pid: 1 })).rejects.toThrow();
  });

  it("parses JSON strictly", async () => {
    const dir = await scratch();
    await writeJson(join(dir, "ok.json"), { a: 1 });
    expect(await readJson(join(dir, "ok.json"))).toEqual({ a: 1 });
    await fs.writeFile(join(dir, "dup.json"), '{"a":1,"a":2}');
    await expect(readJson(join(dir, "dup.json"))).rejects.toThrow(/duplicate key/);
    await fs.writeFile(join(dir, "bad.json"), "{");
    await expect(readJson(join(dir, "bad.json"))).rejects.toThrow(/not valid JSON/);
    await removeFile(join(dir, "bad.json"));
    await ensureDir(join(dir, "d"));
  });
});

describe("withLock", () => {
  it("serialises holders and removes the lock", async () => {
    const dir = await scratch();
    const lock = join(dir, "l.lock");
    const order: string[] = [];
    await Promise.all([
      withLock(lock, async () => {
        order.push("a1");
        await new Promise((r) => setTimeout(r, 30));
        order.push("a2");
      }),
      withLock(lock, async () => {
        order.push("b");
      }),
    ]);
    expect(order.join(",")).toMatch(/^(a1,a2,b|b,a1,a2)$/);
    expect(await readText(lock)).toBeUndefined();
  });

  it("takes over a lock left by a dead process and times out on a live one", async () => {
    const dir = await scratch();
    const lock = join(dir, "l.lock");
    await fs.writeFile(lock, "999999");
    fsOps.kill = () => {
      throw Object.assign(new Error("gone"), { code: "ESRCH" });
    };
    expect(await withLock(lock, async () => 7)).toBe(7);
    await fs.writeFile(lock, "999999");
    fsOps.kill = () => undefined;
    await expect(withLock(lock, async () => 1, FS, 30)).rejects.toThrow(/held by another process/);
    await fs.writeFile(lock, "");
    await expect(withLock(lock, async () => 1, FS, 30)).rejects.toThrow(/held/);
  });

  it("rethrows unexpected errors", async () => {
    const dir = await scratch();
    await fs.writeFile(join(dir, "file"), "x");
    await expect(withLock(join(dir, "file", "sub.lock"), async () => 1)).rejects.toThrow();
  });
});

describe("claimLock", () => {
  it("claims, re-claims for the same pid, refuses a live holder, takes over a dead one", async () => {
    const dir = await scratch();
    const lock = join(dir, "live.lock");
    expect(await claimLock(lock, { platform: "linux", pid: 11 })).toBe(true);
    expect(await claimLock(lock, { platform: "linux", pid: 11 })).toBe(true);
    fsOps.kill = () => undefined;
    expect(await claimLock(lock, { platform: "linux", pid: 12 })).toBe(false);
    expect(await lockHeld(lock, { platform: "linux", pid: 12 })).toBe(true);
    expect(await lockHeld(lock, { platform: "linux", pid: 11 })).toBe(false);
    fsOps.kill = () => {
      throw Object.assign(new Error("gone"), { code: "ESRCH" });
    };
    expect(await lockHeld(lock, { platform: "linux", pid: 12 })).toBe(false);
    expect(await claimLock(lock, { platform: "linux", pid: 12 })).toBe(true);
    await fs.writeFile(lock, "garbage");
    expect(await claimLock(lock, { platform: "linux", pid: 13 })).toBe(true);
    expect(await lockHeld(join(dir, "none"), FS)).toBe(false);
    await fs.writeFile(join(dir, "file"), "x");
    await expect(claimLock(join(dir, "file", "x.lock"))).rejects.toThrow();
  });
});
