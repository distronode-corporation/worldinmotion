// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { mkdir, symlink } from "node:fs/promises";
import { join, parse } from "node:path";
import { describe, expect, it } from "vitest";
import { workdirProblem } from "../src/workdir.ts";
import { scratchDir } from "./helpers.ts";

/** A home with a wim state directory and a work directory in it, as `wim agent` is deployed. */
async function machine() {
  const root = await scratchDir();
  const home = join(root, "home");
  const stateDir = join(home, "wim");
  const work = join(home, "work");
  await mkdir(join(stateDir, "meshes"), { recursive: true });
  await mkdir(work);
  return { root, home, stateDir, work };
}

describe("workdirProblem", () => {
  it("takes a directory of its own, in the home directory or not, there yet or not", async () => {
    const m = await machine();
    const p = { home: m.home, stateDir: m.stateDir, secrets: [join(m.home, "key")] };
    expect(await workdirProblem(m.work, p)).toBeUndefined();
    expect(await workdirProblem(join(m.work, "a", "b"), p)).toBeUndefined();
    expect(await workdirProblem(join(m.root, "elsewhere"), p)).toBeUndefined();
    // A name that only starts like the state directory's, or with dots, is another directory.
    expect(await workdirProblem(join(m.home, "wim-work"), p)).toBeUndefined();
    expect(await workdirProblem(m.work, { stateDir: join(m.work, "..", "..x") })).toBeUndefined();
    expect(await workdirProblem(m.work, {})).toBeUndefined();
  });

  it("refuses the whole file system, and a path that is not absolute", async () => {
    expect(await workdirProblem(parse(process.cwd()).root, {})).toMatch(/is the whole file system/);
    expect(await workdirProblem("work", {})).toBe("cwd work is not an absolute path");
  });

  it("refuses the home directory and what is above it", async () => {
    const m = await machine();
    for (const cwd of [m.home, m.root, join(m.work, "..")]) expect(await workdirProblem(cwd, { home: m.home }), cwd).toMatch(/holds the home directory/);
  });

  it("refuses wim's state directory, what is above it and what is inside it", async () => {
    const m = await machine();
    for (const cwd of [m.stateDir, m.home, join(m.stateDir, "meshes"), join(m.stateDir, "new", "work")]) expect(await workdirProblem(cwd, { stateDir: m.stateDir }), cwd).toMatch(/and wim's state directory .* are one inside the other/);
  });

  it("refuses a directory that holds a key file", async () => {
    const m = await machine();
    expect(await workdirProblem(m.work, { secrets: [join(m.root, "k1"), join(m.work, "conf", "k2")] })).toMatch(/holds \S+k2, which a job must not read/);
  });

  // Making a link needs a right on Windows that a test user may lack.
  it.skipIf(process.platform === "win32")("sees through a link on either side", async () => {
    const m = await machine();
    await symlink(m.home, join(m.root, "innocent"));
    expect(await workdirProblem(join(m.root, "innocent"), { stateDir: m.stateDir })).toMatch(/one inside the other/);
    await symlink(m.work, join(m.root, "keys"));
    expect(await workdirProblem(m.work, { secrets: [join(m.root, "keys", "k")] })).toMatch(/which a job must not read/);
  });

  it("falls back to the path as written where nothing of it can be looked up", async () => {
    const root = parse(process.cwd()).root;
    for (const code of ["ENOENT", "ENOTDIR"]) {
      const gone = () => Promise.reject(Object.assign(new Error(code), { code }));
      expect(await workdirProblem(join(root, "work"), { stateDir: join(root, "wim") }, gone)).toBeUndefined();
      expect(await workdirProblem(join(root, "wim", "x"), { stateDir: join(root, "wim") }, gone)).toMatch(/one inside the other/);
    }
  });

  it("says that it could not check when a look fails for another reason, whichever path it was", async () => {
    const m = await machine();
    const key = join(m.root, "keys", "k");
    for (const failed of [m.work, m.home, m.stateDir, key]) {
      for (const error of [...["EACCES", "EIO", "EBUSY", "ELOOP"].map((code) => Object.assign(new Error("x"), { code })), new Error("no code")]) {
        const look = async (path: string) => (path === failed ? Promise.reject(error) : path);
        const why = "code" in error ? error.code : "no code";
        expect(await workdirProblem(m.work, { home: m.home, stateDir: m.stateDir, secrets: [key] }, look)).toBe(`cwd ${m.work} cannot be checked: ${failed} cannot be looked up (${why})`);
      }
    }
    // Also when it is a directory above the one that is missing.
    const above = async (path: string) => Promise.reject(Object.assign(new Error("x"), { code: path === m.work ? "EACCES" : "ENOENT" }));
    expect(await workdirProblem(join(m.work, "new"), {}, above)).toContain(`${m.work} cannot be looked up (EACCES)`);
  });
});
