// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// A held item the person releases while its device is not trusted is spooled `quiet`, so it never
// starts a turn (releasedFrame). Its history entry says so too, released by the live session or on
// disk while no process runs the session, so a UI that follows history (a `wim events` message
// event) never wakes the session for it either (issue #387).

import { afterEach, describe, expect, it } from "vitest";
import type { MeshSession } from "../src/client.ts";
import { History, type HistoryEntry } from "../src/history.ts";
import { MeshFiles } from "../src/mesh.ts";
import { decideHeld } from "../src/offline.ts";
import { FS, makeMesh, openSession, RelayHarness, until } from "./helpers.ts";

const open: MeshSession[] = [];
afterEach(async () => {
  for (const s of open.splice(0)) await s.stop().catch(() => undefined);
});

async function session(...args: Parameters<typeof openSession>): Promise<MeshSession> {
  const s = await openSession(...args);
  open.push(s);
  return s;
}

const received = async (s: MeshSession, id: string): Promise<HistoryEntry | undefined> => (await new History(s.files.historyPath, Date.now).query({})).find((e) => e.dir === "in" && e.id === id);

describe("a released item's quiet flag", () => {
  it("is in the history entry when the live session releases it, and only for an untrusted device's item", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"], { trust: false });
    const a = await session(devices[0]!, mesh, relay, { name: "a" });
    const b = await session(devices[1]!, mesh, relay, { name: "b" });
    const held = await a.send("b@two", "held, then approved");
    await until(async () => (await b.held.list()).length === 1);
    await b.decide(held.id, "approve");
    await until(async () => (await received(b, held.id)) !== undefined);
    expect(await received(b, held.id)).toMatchObject({ id: held.id, quiet: true });
    expect((await b.spool.unread()).find((i) => i.id === held.id)).toMatchObject({ quiet: true });
    // Once the device is trusted, what it sends is delivered as it comes, and is not quiet.
    await new MeshFiles(devices[1]!.home.meshDir(mesh), FS).updateConfig((c) => ({ ...c, policy: { ...c.policy, [devices[0]!.device.id]: "deliver" } }));
    b.config = await new MeshFiles(devices[1]!.home.meshDir(mesh), FS).loadConfig();
    const trusted = await a.send("b@two", "trusted now");
    await until(async () => (await received(b, trusted.id)) !== undefined);
    expect((await received(b, trusted.id))!.quiet).toBeUndefined();
  });

  it("is in the history entry when the item is approved on disk while no process runs the session", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"], { trust: false });
    const a = await session(devices[0]!, mesh, relay, { name: "a" });
    const b = await session(devices[1]!, mesh, relay, { name: "b" });
    const held = await a.send("b@two", "held, approved at the command line");
    await until(async () => (await b.held.list()).length === 1);
    await b.stop();
    expect(await decideHeld(new MeshFiles(devices[1]!.home.meshDir(mesh), FS), held.id, "approve", FS, Date.now)).toBe(1);
    expect(await received(b, held.id)).toMatchObject({ id: held.id, quiet: true });
  });
});
