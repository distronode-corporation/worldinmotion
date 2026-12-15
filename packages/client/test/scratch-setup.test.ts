// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, inject, it } from "vitest";
import setup from "./scratch-setup.ts";
import { scratch } from "./helpers.ts";

const made: string[] = [];
afterEach(async () => {
  for (const dir of made.splice(0)) await rm(dir, { recursive: true, force: true });
});

/** Runs the setup under its own WIM_TEST_TMP, so these tests never touch the run's own directory. */
async function run(env: NodeJS.ProcessEnv = {}, remove = (dir: string) => rm(dir, { recursive: true, force: true })) {
  const base = await mkdtemp(join(process.env["WIM_TEST_TMP"] || tmpdir(), "wim-ct-test-"));
  made.push(base);
  const provided: string[] = [];
  const lines: string[] = [];
  const teardown = await setup({ provide: (_key, value) => void provided.push(value) }, { env: { WIM_TEST_TMP: base, ...env }, say: (l) => void lines.push(l), remove });
  return { base, dir: provided[0]!, provided, lines, teardown };
}

describe("the client tests' scratch directory (#315)", () => {
  it("is one directory per run under WIM_TEST_TMP, removed with everything in it when the run ends", async () => {
    const r = await run();
    expect(r.provided).toHaveLength(1);
    expect(dirname(r.dir)).toBe(r.base);
    expect(basename(r.dir)).toMatch(/^wim-ct-/);
    mkdirSync(join(r.dir, "one-abc", "nested"), { recursive: true });
    writeFileSync(join(r.dir, "one-abc", "nested", "f"), "x");
    await r.teardown();
    expect(existsSync(r.dir)).toBe(false);
    expect(r.lines).toEqual([]);
  });

  it("makes WIM_TEST_TMP first when it does not exist yet", async () => {
    const base = await mkdtemp(join(process.env["WIM_TEST_TMP"] || tmpdir(), "wim-ct-test-"));
    made.push(base);
    const missing = join(base, "not", "yet");
    const provided: string[] = [];
    const teardown = await setup({ provide: (_key, value) => void provided.push(value) }, { env: { WIM_TEST_TMP: missing }, say: () => undefined, remove: (dir) => rm(dir, { recursive: true, force: true }) });
    expect(dirname(provided[0]!)).toBe(missing);
    expect(existsSync(provided[0]!)).toBe(true);
    await teardown();
  });

  it("is kept, and said where, with WIM_KEEP_SCRATCH=1", async () => {
    const r = await run({ WIM_KEEP_SCRATCH: "1" });
    await r.teardown();
    expect(existsSync(r.dir)).toBe(true);
    expect(r.lines).toEqual([`the client tests' scratch directories are kept in ${r.dir} (WIM_KEEP_SCRATCH=1)`]);
  });

  it("says so, without failing the run, when it cannot be removed", async () => {
    const r = await run({}, () => Promise.reject(new Error("EBUSY: resource busy or locked")));
    await r.teardown();
    expect(r.lines).toEqual([`could not remove the client tests' scratch directory ${r.dir}: EBUSY: resource busy or locked`]);
    expect(existsSync(r.dir)).toBe(true);
  });

  it("holds every directory scratch() makes", async () => {
    const dir = await scratch("probe");
    expect(dirname(dir)).toBe(inject("wimClientScratch"));
    expect(basename(dir)).toMatch(/^probe-/);
  });
});
