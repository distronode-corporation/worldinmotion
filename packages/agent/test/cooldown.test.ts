// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Cooldown } from "../src/cooldown.ts";
import { clock, scratchDir } from "./helpers.ts";

describe("Cooldown", () => {
  it("is not running without a file, and runs for its minutes once started", async () => {
    const dir = await scratchDir();
    const c = clock();
    const path = join(dir, "state", "cooldown.json");
    const cd = new Cooldown(path, 30, c.now);
    expect(await cd.remaining()).toBe(0);
    expect(await cd.start()).toBe(30 * 60_000);
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ until: c.now() + 30 * 60_000 });
    c.advance(10 * 60_000);
    // A new runner process (a new object) sees it too.
    expect(await new Cooldown(path, 30, c.now).remaining()).toBe(20 * 60_000);
    c.advance(20 * 60_000);
    expect(await cd.remaining()).toBe(0);
  });

  it("never runs longer than one cooldown from now", async () => {
    const dir = await scratchDir();
    const c = clock();
    const path = join(dir, "cooldown.json");
    await writeFile(path, JSON.stringify({ until: c.now() + 10 * 3_600_000 }));
    expect(await new Cooldown(path, 15, c.now).remaining()).toBe(15 * 60_000);
    // The shorter end is the one kept: 15 minutes on, the cooldown is over.
    c.advance(15 * 60_000);
    expect(await new Cooldown(path, 15, c.now).remaining()).toBe(0);
  });

  it("treats a file it cannot read as one as a cooldown starting now", async () => {
    const dir = await scratchDir();
    const c = clock();
    const path = join(dir, "cooldown.json");
    for (const bad of ["{", "null", '{"until":"soon"}', '{"until":1e999}']) {
      await writeFile(path, bad);
      expect(await new Cooldown(path, 5, c.now).remaining()).toBe(5 * 60_000);
      expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ until: c.now() + 5 * 60_000 });
    }
  });

  it("passes on an error other than a missing file", async () => {
    const dir = await scratchDir();
    const path = join(dir, "a-directory");
    await mkdir(path);
    await expect(new Cooldown(path, 5, Date.now).remaining()).rejects.toThrow();
  });
});
