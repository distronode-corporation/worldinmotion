// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// Taking back a mesh-turn mark (#391): the session's presence goes back to idle only while the file
// is the very write that marked it, whatever another writer does before, during or after the look.

import { promises as fs } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fsOps, writeId } from "../src/fsx.ts";
import type { SessionFiles } from "../src/session.ts";
import { markMeshTurn, releaseMark } from "../src/wake.ts";
import { FS, scratch } from "./helpers.ts";

const real = { ...fsOps };
afterEach(() => void Object.assign(fsOps, real));

async function session(): Promise<{ files: SessionFiles; path: string; presence: () => Promise<string> }> {
  const dir = join(await scratch("wake-mark"), "s");
  const path = join(dir, "presence");
  return { files: { dir, presencePath: path } as SessionFiles, path, presence: () => fs.readFile(path, "utf8") };
}

describe("releaseMark", () => {
  it("writes a turn mark over its own write, and leaves nothing else behind", async () => {
    const s = await session();
    const id = await markMeshTurn(s.files, FS);
    expect(await s.presence()).toBe("busy-mesh");
    expect(await releaseMark(s.files, id, 7, FS)).toBe(true);
    expect(await s.presence()).toBe("idle 7");
    expect(await fs.readdir(dirname(s.path))).toEqual(["presence"]);
  });

  it("puts back a mark another writer made between the look and the move", async () => {
    const s = await session();
    const id = await markMeshTurn(s.files, FS);
    fsOps.rename = async (from, to) => {
      fsOps.rename = real.rename;
      await markMeshTurn(s.files, FS);
      return real.rename(from, to);
    };
    expect(await releaseMark(s.files, id, 7, FS)).toBe(false);
    expect(await s.presence()).toBe("busy-mesh");
    expect(await fs.readdir(dirname(s.path))).toEqual(["presence"]);
  });

  it("leaves what another writer wrote after the move", async () => {
    const s = await session();
    const id = await markMeshTurn(s.files, FS);
    fsOps.rename = async (from, to) => {
      fsOps.rename = real.rename;
      await real.rename(from, to);
      await fs.writeFile(s.path, "busy");
    };
    expect(await releaseMark(s.files, id, 7, FS)).toBe(true);
    expect(await s.presence()).toBe("busy");
  });

  it("fails when the session's directory went away meanwhile, or cannot be looked at", async () => {
    const s = await session();
    const id = await markMeshTurn(s.files, FS);
    fsOps.link = async () => {
      await fs.rm(dirname(s.path), { recursive: true });
      throw new Error("no links");
    };
    await expect(releaseMark(s.files, id, 7, FS)).rejects.toMatchObject({ code: "ENOENT" });
    const file = join(await scratch("wake-mark"), "file");
    await fs.writeFile(file, "");
    await expect(writeId(join(file, "presence"))).rejects.toMatchObject({ code: process.platform === "win32" ? expect.any(String) : "ENOTDIR" });
  });
});
