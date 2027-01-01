// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// A read that failed is not "nothing there": what a file holds is then unknown, so it is neither
// deleted nor written over, and a decision or a request in it is not used up. (Messages in the spool
// and parked ones: client-edges.test.ts.)

import { ulid } from "@worldinmotion/protocol";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { decryptDevice, encryptDevice } from "../src/agentcli.ts";
import type { MeshSession } from "../src/client.ts";
import { fsOps } from "../src/fsx.ts";
import { HeldBox } from "../src/held.ts";
import { resumeEverywhere } from "../src/offline.ts";
import { savePauses, type BreakerFile, type PauseRow } from "../src/pauses.ts";
import { SessionKeys } from "../src/session.ts";
import { FS, makeMesh, openSession, RelayHarness, scratch, until } from "./helpers.ts";

const realRead = fsOps.readFile;
const open: MeshSession[] = [];
afterEach(async () => {
  fsOps.readFile = realRead;
  for (const s of open.splice(0)) await s.stop().catch(() => undefined);
});

/** How often a read was made to fail. */
let failed = 0;
/** Every read of a file whose path ends so fails as a bad disk does, until the function returned is called. */
function unreadable(end: string): () => void {
  failed = 0;
  fsOps.readFile = (p) => {
    if (!p.replaceAll("\\", "/").endsWith(end)) return realRead(p);
    failed++;
    return Promise.reject(Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" }));
  };
  return () => void (fsOps.readFile = realRead);
}

async function pair(trust = true) {
  const relay = new RelayHarness();
  const { mesh, devices } = await makeMesh(relay, ["one", "two"], { trust });
  const session = async (i: number, name: string): Promise<MeshSession> => {
    const s = await openSession(devices[i]!, mesh, relay, { name, sessionKey: `key:${name}` });
    open.push(s);
    return s;
  };
  return { relay, mesh, devices, session, a: await session(0, "a"), b: await session(1, "b") };
}

describe("a file that cannot be read for now", () => {
  it("with the tasks received: a new one is not taken over the others, which can still be answered", async () => {
    const { a, b } = await pair();
    const first = await a.send("b@two", "first", { kind: "task" });
    await until(async () => (await b.spool.unread()).length === 1);
    const readable = unreadable("/tasks.json");
    const second = await a.send("b@two", "second", { kind: "task" });
    await until(() => failed > 0);
    expect(await b.spool.unread()).toHaveLength(1);
    readable();
    // Not acknowledged, so the relay brings it again.
    await until(async () => (await b.spool.unread()).length === 2, 10_000, "the second task");
    for (const t of [first, second]) await b.reply(t.id, "done", "yes");
  }, 20_000);

  it("with the leases' names: the lease is taken, and the names of the others stay", async () => {
    const { a } = await pair();
    await a.acquireLease("deploy", 60_000, false);
    const readable = unreadable("leases.json");
    await a.acquireLease("release", 60_000, false);
    // A list shows their keys meanwhile.
    expect((await a.listLeases()).map((l) => l.name)).not.toContain("deploy");
    readable();
    expect((await a.listLeases()).map((l) => l.name)).toContain("deploy");
  });

  it("with a send handed over: it waits, and is sent later", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const a = await openSession(devices[0]!, mesh, relay, { name: "a", handover: true });
    const b = await openSession(devices[1]!, mesh, relay, { name: "b" });
    open.push(a, b);
    const name = `send-${ulid()}.json`;
    const readable = unreadable(name);
    await fs.mkdir(a.files.controlDir, { recursive: true });
    await fs.writeFile(join(a.files.controlDir, name), JSON.stringify({ to: "b@two", text: "handed over" }));
    // Two passes: the first may be one that already ran.
    await until(async () => (await a.tick(), failed > 1));
    expect(await fs.readdir(a.files.controlDir)).toEqual([name]);
    readable();
    await until(async () => (await b.spool.unread()).some((i) => i.rendered.includes("handed over")));
  });

  it("with a held message: the person's decision on it waits too", async () => {
    const { a, b } = await pair(false);
    const { id } = await a.send("b@two", "please approve");
    await until(async () => (await b.held.count()) === 1);
    const readable = unreadable(`${id}.json`);
    await b.held.mark(id, "approve");
    // Taken, and left again by the session.
    const again = vi.spyOn(b.held, "mark");
    await until(async () => (await b.tick(), again.mock.calls.length > 0), undefined, "the mark again");
    expect(again).toHaveBeenCalledWith(id, "approve");
    expect(await b.held.list()).toEqual([]);
    readable();
    await until(async () => (await b.spool.unread()).some((i) => i.id === id));
  });

  it("with a signed decision: it is not used up", async () => {
    const box = new HeldBox(await scratch("decision"), FS);
    const name = `${ulid()}.decision`;
    await fs.writeFile(join(box.dir, name), "{}");
    const readable = unreadable(name);
    expect(await box.takeDecisions()).toEqual([]);
    readable();
    expect(await box.takeDecisions()).toEqual([{}]);
    // A damaged one is taken, and refused by the session.
    await fs.writeFile(join(box.dir, name), "{");
    expect(await box.takeDecisions()).toEqual([undefined]);
    expect(await fs.readdir(box.dir)).toEqual([]);
  });

  const pauseOf = (peer: string, from: string): PauseRow => ({ peer, from, told: [], rule: "peer", count: 3, limit: 2, minutes: 60, at: Date.now() - 1000, until: Date.now() + 3_600_000, auto: false });
  const breakerFile = (...pauses: PauseRow[]): BreakerFile => ({ pauses, released: {}, lifts: [], counts: {}, wakes: {} });

  it("with the pauses: a resume of one device does not end the others'", async () => {
    const { a, b, devices } = await pair();
    await b.stop();
    await savePauses(b.files.breakerPath, breakerFile(pauseOf(devices[0]!.device.id, "a@one"), pauseOf("other", "c@three")), FS);
    const before = await fs.readFile(b.files.breakerPath, "utf8");
    unreadable("breaker.json");
    await expect(resumeEverywhere(b.mesh, "a@one", FS, Date.now)).rejects.toThrow("EIO");
    expect(await fs.readFile(b.files.breakerPath, "utf8")).toBe(before);
    void a;
  });

  it("with a message held under a pause: the pause stands", async () => {
    const { b, devices, session } = await pair();
    await b.stop();
    const pause = pauseOf(devices[0]!.device.id, "a@one");
    await savePauses(b.files.breakerPath, breakerFile(pause), FS);
    const id = ulid();
    await fs.mkdir(b.files.heldDir, { recursive: true });
    await fs.writeFile(join(b.files.heldDir, `${id}.json`), JSON.stringify({ id, from: "a@one", device: pause.peer, reason: "breaker", pause, at: 1 }));
    unreadable(`${id}.json`);
    const again = await session(1, "b");
    expect(again.sid).toBe(b.sid);
    expect(again.pausedRows().map((p) => p.from)).toEqual(["a@one"]);
  });

  it("with what takes a session back: it is not deleted", async () => {
    const { a } = await pair();
    const keys = new SessionKeys(a.mesh, FS, Date.now);
    const others = await fs.readdir(a.mesh.keysDir);
    await keys.remember("one", a.sid, "resume");
    const name = (await fs.readdir(a.mesh.keysDir)).find((n) => !others.includes(n));
    const readable = unreadable(name!);
    expect(await keys.lookup("two")).toBeUndefined();
    readable();
    expect(await keys.lookup("one")).toEqual({ sid: a.sid, resume: "resume" });
    // A damaged one is.
    await fs.writeFile(join(a.mesh.keysDir, name!), "{");
    expect(await keys.lookup("one")).toBeUndefined();
  });

  it("with sealed prekeys: wim signer decrypt stops before it throws away the key that opens them", async () => {
    const { a, b, devices } = await pair();
    await a.stop();
    await b.stop();
    const { home } = devices[0]!;
    await encryptDevice(home, "a pass phrase", { N: 1024, r: 8, p: 1 });
    const readable = unreadable("prekeys.json");
    await expect(decryptDevice(home, "a pass phrase")).rejects.toThrow("EIO");
    readable();
    await decryptDevice(home, "a pass phrase");
    expect(await fs.readFile(a.mesh.prekeysPath, "utf8")).toContain('"secret"');
  });
});
