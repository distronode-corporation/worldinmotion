// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { names, readIfThere, remove, writeAtomic } from "../src/files.ts";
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
