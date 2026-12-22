// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// Taking back a mesh-turn mark (#391): the session's presence goes back to idle only while the file
// is the very write that marked it, whatever another writer does before, during or after the look.

import { promises as fs } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { durability, fsOps, writeId } from "../src/fsx.ts";
import type { SessionFiles } from "../src/session.ts";
import { markMeshTurn, releaseMark, type MeshMark } from "../src/wake.ts";
import { FS, scratch } from "./helpers.ts";

const real = { ...fsOps };
afterEach(() => void Object.assign(fsOps, real));

async function session(): Promise<{ files: SessionFiles; path: string; presence: () => Promise<string> }> {
  const dir = join(await scratch("wake-mark"), "s");
  const path = join(dir, "presence");
  return { files: { dir, presencePath: path } as SessionFiles, path, presence: () => fs.readFile(path, "utf8") };
}

describe("releaseMark", () => {
  it("gives back the turn mark it replaced, once, and leaves nothing else behind", async () => {
    const s = await session();
    await fs.mkdir(dirname(s.path));
    await fs.writeFile(s.path, "idle 1700000000000\n");
    const id = await markMeshTurn(s.files, FS);
    expect(await s.presence()).toBe("busy-mesh");
    expect(await releaseMark(s.files, id, 5, FS)).toBe(true);
    expect(await s.presence()).toBe("idle 1700000000000");
    expect(await releaseMark(s.files, id, 5, FS)).toBe(false);
    expect(await s.presence()).toBe("idle 1700000000000");
    expect(await fs.readdir(dirname(s.path))).toEqual(["presence"]);
  });

  it("covers the whole mark with a short one, flushed as every write is", async () => {
    const s = await session();
    await fs.mkdir(dirname(s.path));
    await fs.writeFile(s.path, "idle 7");
    const flush = durability.flush;
    durability.flush = true;
    await releaseMark(s.files, await markMeshTurn(s.files, FS), 5, FS).finally(() => (durability.flush = flush));
    expect((await s.presence()).trim()).toBe("idle 7");
  });

  it("writes a new turn mark over a busy presence, and idle over none or one no client reads", async () => {
    const s = await session();
    for (const [before, after] of [[undefined, "idle"], ["busy", "idle 5"], ["busy-mesh", "idle 5"], ["away", "idle"]] as const) {
      if (before !== undefined) await fs.writeFile(s.path, before);
      expect(await releaseMark(s.files, await markMeshTurn(s.files, FS), 5, FS)).toBe(true);
      expect((await s.presence()).trim(), before).toBe(after);
    }
  });

  it("leaves another writer's mark, which stays that writer's to take back", async () => {
    const s = await session();
    const id = await markMeshTurn(s.files, FS);
    let other!: MeshMark;
    fsOps.openWritten = async (path) => {
      fsOps.openWritten = real.openWritten;
      other = await markMeshTurn(s.files, FS);
      return real.openWritten(path);
    };
    expect(await releaseMark(s.files, id, 5, FS)).toBe(false);
    expect(await s.presence()).toBe("busy-mesh");
    expect(await releaseMark(s.files, other, 5, FS)).toBe(true);
  });

  // Windows may refuse to replace a file that is open: there the other writer waits.
  it.skipIf(process.platform === "win32")("leaves one written after the look, readable throughout", async () => {
    const s = await session();
    const id = await markMeshTurn(s.files, FS);
    let other!: MeshMark;
    fsOps.openWritten = async (path) => {
      const handle = await real.openWritten(path);
      const write = handle.writeFile.bind(handle) as (data: string) => Promise<unknown>;
      handle.writeFile = (async (data: string) => {
        other = await markMeshTurn(s.files, FS);
        const done = await write(data);
        expect(await s.presence()).toBe("busy-mesh");
        return done;
      }) as never;
      return handle;
    };
    expect(await releaseMark(s.files, id, 5, FS)).toBe(false);
    expect(await s.presence()).toBe("busy-mesh");
    expect(await writeId(s.path)).toBe(other.id);
  });

  it("finds nothing once the session's directory went away, and fails when it cannot look", async () => {
    const s = await session();
    const id = await markMeshTurn(s.files, FS);
    fsOps.openWritten = async (path) => {
      const handle = await real.openWritten(path);
      const stat = handle.stat.bind(handle) as (o: object) => Promise<unknown>;
      handle.stat = (async (o: object) => {
        const st = await stat(o);
        await fs.rename(s.path, `${s.path}.gone`);
        return st;
      }) as never;
      return handle;
    };
    expect(await releaseMark(s.files, id, 5, FS)).toBe(false);
    fsOps.openWritten = real.openWritten;
    expect(await releaseMark(s.files, id, 5, FS)).toBe(false);
    // A name no system takes.
    const bad = { presencePath: join(dirname(s.path), "a\0b") } as SessionFiles;
    await expect(releaseMark(bad, id, 5, FS)).rejects.toMatchObject({ code: "ERR_INVALID_ARG_VALUE" });
    expect(await writeId(s.path)).toBeUndefined();
    await expect(writeId(bad.presencePath)).rejects.toMatchObject({ code: "ERR_INVALID_ARG_VALUE" });
  });
});
