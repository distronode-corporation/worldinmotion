// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { constants, mkdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { names, readIfThere, readRegular, remove, safeReadFlags, writeAtomic } from "../src/files.ts";
import { scratch } from "./helpers.ts";

describe("files", () => {
  it("writes atomically into private directories, reads back, lists sorted, removes", async () => {
    const dir = join(scratch(), "a", "b");
    await writeAtomic(join(dir, "z.json"), "1");
    await writeAtomic(join(dir, "y.json"), "2");
    if (process.platform !== "win32") expect(statSync(dir).mode & 0o777).toBe(0o700);
    if (process.platform !== "win32") expect(statSync(join(dir, "z.json")).mode & 0o777).toBe(0o600);
    expect(await readIfThere(join(dir, "z.json"))).toBe("1");
    expect(await names(dir)).toEqual(["y.json", "z.json"]);
    await remove(join(dir, "z.json"));
    await remove(join(dir, "z.json"));
    expect(await readIfThere(join(dir, "z.json"))).toBeUndefined();
    expect(await names(join(dir, "none"))).toEqual([]);
  });

  it("throws any failure other than a missing file", async () => {
    const dir = scratch();
    writeFileSync(join(dir, "f"), "x");
    await expect(readIfThere(dir)).rejects.toThrow();
    await expect(names(join(dir, "f"))).rejects.toThrow();
  });
});

describe("readRegular", () => {
  it("reads a plain file up to its limit; a missing one is undefined; a directory or a bigger file is false", async () => {
    const dir = scratch();
    writeFileSync(join(dir, "f"), "four");
    expect(await readRegular(join(dir, "f"), 4)).toBe("four");
    expect(await readRegular(join(dir, "f"), 3)).toBe(false);
    expect(await readRegular(join(dir, "none"), 4)).toBeUndefined();
    mkdirSync(join(dir, "d"));
    expect(await readRegular(join(dir, "d"), 4)).toBe(false);
    writeFileSync(join(dir, "empty"), "");
    expect(await readRegular(join(dir, "empty"), 4)).toBe("");
  });

  it("is false for what opens but is no plain file, and for a file that grows past the limit while read", async () => {
    let closed = 0;
    const handle = (isFile: boolean, chunks: number[]) => () =>
      Promise.resolve({
        stat: () => Promise.resolve({ isFile: () => isFile }),
        read: (buf: Buffer, offset: number) => {
          const n = chunks.shift() ?? 0;
          buf.fill("x", offset, offset + n);
          return Promise.resolve({ bytesRead: n, buffer: buf });
        },
        close: () => Promise.resolve(void closed++),
      }) as never;
    expect(await readRegular("p", 4, handle(false, []))).toBe(false);
    expect(await readRegular("p", 4, handle(true, [3, 2]))).toBe(false);
    expect(await readRegular("p", 4, handle(true, [2, 2, 0]))).toBe("xxxx");
    expect(closed).toBe(3);
    // One that cannot be opened as a plain file (a link where links are refused, no permission).
    expect(await readRegular("p", 4, () => Promise.reject(Object.assign(new Error("loop"), { code: "ELOOP" })))).toBe(false);
  });

  it.skipIf(process.platform === "win32")("never follows a link", async () => {
    const dir = scratch();
    writeFileSync(join(dir, "f"), "x");
    symlinkSync(join(dir, "f"), join(dir, "l"));
    expect(await readRegular(join(dir, "l"), 4)).toBe(false);
  });

  it("asks not to follow links or wait on a FIFO where the platform can", () => {
    expect(safeReadFlags({ O_RDONLY: 0, O_NOFOLLOW: 2, O_NONBLOCK: 4 })).toBe(6);
    expect(safeReadFlags({ O_RDONLY: 0 })).toBe(0);
    expect(safeReadFlags()).toBe(constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  });
});
