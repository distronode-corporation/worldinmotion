// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// A held item goes to the spool before it leaves held/ (#76): a process that stops in between, on
// any path that releases a held item (the person's approve, a resume, a cool-down's release, an
// approve at the command line while no process runs the session), loses nothing, and the next
// process never delivers it to the agent a second time.

import { promises as fs } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MeshSession } from "../src/client.ts";
import { fsOps } from "../src/fsx.ts";
import { HeldBox } from "../src/held.ts";
import { MeshFiles, type BreakerLimits } from "../src/mesh.ts";
import { decideHeld, resumeEverywhere } from "../src/offline.ts";
import { readBreakerFile } from "../src/pauses.ts";
import { SessionFiles } from "../src/session.ts";
import type { SpoolItem } from "../src/spool.ts";
import { BY_HAND, FS, LIVE_PID, makeMesh, openSession, RelayHarness, until, type TestDevice } from "./helpers.ts";

const open: MeshSession[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const s of open.splice(0)) await s.stop().catch(() => undefined);
});

async function session(...args: Parameters<typeof openSession>): Promise<MeshSession> {
  const s = await openSession(...args);
  open.push(s);
  return s;
}

const unread = (s: MeshSession): Promise<SpoolItem[]> => s.spool.unread();
const msgs = async (s: MeshSession): Promise<string[]> => (await unread(s)).filter((i) => i.kind === "msg").map((i) => /\n(\d+)\n/.exec(i.rendered)?.[1] ?? "?");
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const crash = (): Error => Object.assign(new Error("the process stopped here"), { code: "ECRASH" });

async function setBreaker(d: TestDevice, mesh: string, breaker: BreakerLimits): Promise<void> {
  await new MeshFiles(d.home.meshDir(mesh), FS).updateConfig((c) => ({ ...c, breaker }));
}

/** a@one sends "1" and "2" to b@two, whose breaker holds "2" (an hour-long cool-down unless `minutes`). */
async function heldTwo(minutes = 60, more: Record<string, unknown> = {}) {
  const relay = new RelayHarness();
  const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
  await setBreaker(devices[1]!, mesh, { perPeerPerHour: 1, totalPerHour: 50, pingPong: false, pingPongExchanges: 8, cooldownMinutes: minutes });
  const a = await session(devices[0]!, mesh, relay, { name: "a" });
  let offset = 0;
  const holder = { name: "b", sessionKey: "key:b", now: () => Date.now() + offset, ...more };
  const b = await session(devices[1]!, mesh, relay, holder);
  for (const t of ["1", "2"]) await a.send("b@two", t);
  await until(async () => (await b.held.list()).length === 1);
  const id = (await b.held.list())[0]!.id;
  return { relay, mesh, devices, a, b, id, holder, move: (ms: number) => void (offset += ms) };
}

/** Stops `b` (as the crash left it) and opens the same session again. */
async function restart(b: MeshSession, d: TestDevice, mesh: string, relay: RelayHarness, holder: Record<string, unknown>): Promise<MeshSession> {
  await b.stop().catch(() => undefined);
  return session(d, mesh, relay, holder);
}

describe("a stop between the spool and held/", () => {
  it("after the item is marked delivered: the next process takes it out of held/, and the agent gets it once", async () => {
    const { relay, mesh, devices, b, id, holder } = await heldTwo();
    // The person approves "2"; the process stops once it is in the spool and marked, before held/.
    const box = b.held as unknown as { settle: (id: string) => Promise<void> };
    box.settle = () => Promise.reject(crash());
    await expect(b.decide(id, "approve")).rejects.toThrow(/stopped here/);
    expect(await msgs(b)).toEqual(["1", "2"]);
    expect(await new HeldBox(b.files.heldDir, FS).wasDelivered(id)).toBe(true);
    const again = await restart(b, devices[1]!, mesh, relay, holder);
    expect(await again.held.list()).toEqual([]);
    expect(await new HeldBox(again.files.heldDir, FS).deliveredMarks()).toEqual([]);
    await sleep(200);
    expect(await msgs(again)).toEqual(["1", "2"]);
  }, 30_000);

  it("before the mark: the item is in the spool, which the next process reads, and it is not delivered again", async () => {
    const { relay, mesh, devices, b, id, holder } = await heldTwo();
    // The process does nothing more.
    b.tick = () => Promise.resolve();
    const box = b.held as unknown as { markDelivered: (id: string) => Promise<void> };
    box.markDelivered = () => Promise.reject(crash());
    await expect(b.decide(id, "approve")).rejects.toThrow(/stopped here/);
    expect((await b.held.list()).map((h) => h.id)).toEqual([id]);
    const again = await restart(b, devices[1]!, mesh, relay, holder);
    expect(await again.held.list()).toEqual([]);
    // A resume of the device now finds nothing held, so nothing goes to the agent twice.
    expect(await again.resumePeer("a@one")).toBe(0);
    expect(await msgs(again)).toEqual(["1", "2"]);
  }, 30_000);

  it("in a cool-down's release: the release that stopped is not delivered again by the next process", async () => {
    const { relay, mesh, devices, b, id, holder, move } = await heldTwo(1);
    const box = b.held as unknown as { settle: (id: string) => Promise<void> };
    box.settle = () => Promise.reject(crash());
    move(61_000);
    await until(async () => (await msgs(b)).includes("2"));
    const again = await restart(b, devices[1]!, mesh, relay, { ...holder, now: () => Date.now() + 61_000 });
    expect(await again.held.list()).toEqual([]);
    await sleep(200);
    expect(await msgs(again)).toEqual(["1", "2"]);
    expect(await new HeldBox(again.files.heldDir, FS).wasDelivered(id)).toBe(false);
  }, 30_000);

  it("when the item is marked delivered and still held, an approve only takes it out of held/", async () => {
    const { b, id } = await heldTwo();
    await new HeldBox(b.files.heldDir, FS).markDelivered(id);
    await b.decide(id, "approve");
    expect(await b.held.list()).toEqual([]);
    expect(await msgs(b)).toEqual(["1"]);
  }, 30_000);

  it("a delivered mark whose entry is gone is cleared when the session opens", async () => {
    const { relay, mesh, devices, b, id, holder } = await heldTwo();
    await b.stop();
    const box = new HeldBox(b.files.heldDir, FS);
    await box.remove(id);
    await box.markDelivered(id);
    const again = await session(devices[1]!, mesh, relay, holder);
    expect(await new HeldBox(again.files.heldDir, FS).deliveredMarks()).toEqual([]);
    expect(await msgs(again)).toEqual(["1"]);
  }, 30_000);

  it("at the command line, while no process runs the session: written before it leaves held/, and settled by the next process", async () => {
    const { relay, mesh, devices, b, id, holder } = await heldTwo();
    await b.stop();
    // `wim held approve` stops right after writing the spool: it is still in held/ and marked.
    const files = new MeshFiles(devices[1]!.home.meshDir(mesh), FS);
    const box = HeldBox.prototype as unknown as { settle: (id: string) => Promise<void> };
    const settle = box.settle;
    box.settle = () => Promise.reject(crash());
    try {
      await expect(decideHeld(files, id, "approve", FS, Date.now)).rejects.toThrow(/stopped here/);
    } finally {
      box.settle = settle;
    }
    expect((await new HeldBox(b.files.heldDir, FS).list()).map((h) => h.id)).toEqual([id]);
    const again = await session(devices[1]!, mesh, relay, holder);
    expect(await again.held.list()).toEqual([]);
    expect(await msgs(again)).toEqual(["1", "2"]);
  }, 30_000);

  it.each(["the next pass", "an approve"] as const)("with the item in the spool unreadable as the next process starts: not delivered again, and settled by %s once it can be read", async (by) => {
    const { relay, mesh, devices, b, id, holder } = await heldTwo();
    await b.stop();
    const files = new MeshFiles(devices[1]!.home.meshDir(mesh), FS);
    const mark = vi.spyOn(HeldBox.prototype, "markDelivered").mockRejectedValueOnce(crash());
    await expect(decideHeld(files, id, "approve", FS, Date.now)).rejects.toThrow(/stopped here/);
    mark.mockRestore();
    const read = fsOps.readFile;
    let broken = true;
    vi.spyOn(fsOps, "readFile").mockImplementation(async (path) => {
      const text = await read(path);
      if (broken && path.startsWith(b.files.spoolDir) && text.includes(id)) throw Object.assign(new Error("EIO"), { code: "EIO" });
      return text;
    });
    // No pass runs by itself in the second case.
    const again = await session(devices[1]!, mesh, relay, { ...holder, ...(by === "an approve" ? { tickMs: 60_000 } : {}) });
    await expect(again.decide(id, "approve")).rejects.toThrow(`${id} stays held`);
    expect((await again.held.list()).map((h) => h.id)).toEqual([id]);
    broken = false;
    if (by === "an approve") await again.decide(id, "approve");
    await until(async () => (await again.held.list()).length === 0, 5000, "the item out of held/");
    expect(await msgs(again)).toEqual(["1", "2"]);
  }, 30_000);

  /** `wim held approve` while nothing runs the session: stopped once the item is in the spool, before the mark. */
  async function halfApproved(more: Record<string, unknown> = {}) {
    const w = await heldTwo();
    await w.b.stop();
    const files = new MeshFiles(w.devices[1]!.home.meshDir(w.mesh), FS);
    const mark = vi.spyOn(HeldBox.prototype, "markDelivered").mockRejectedValueOnce(crash());
    await expect(decideHeld(files, w.id, "approve", FS, Date.now)).rejects.toThrow(/stopped here/);
    mark.mockRestore();
    return { ...w, files, again: () => session(w.devices[1]!, w.mesh, w.relay, { ...w.holder, tickMs: 3_600_000, ...more }) };
  }
  /** Reads of what `which` accepts fail as on a bad disk, until the function returned is called. */
  function unreadable(which: (path: string, text: string) => boolean): () => void {
    const read = fsOps.readFile;
    const spy = vi.spyOn(fsOps, "readFile").mockImplementation(async (path) => {
      const text = await read(path);
      if (which(path, text)) throw Object.assign(new Error("EIO"), { code: "EIO" });
      return text;
    });
    return () => void spy.mockRestore();
  }
  const pass = async (s: MeshSession): Promise<void> => {
    await s.tick();
    await (s as unknown as { onQueue(fn: () => Promise<void>): Promise<void> }).onQueue(() => Promise.resolve());
  };

  it("`wim held resume` while nothing runs the session, with the spool unreadable just then: the pause stays as it was, and its end releases the item", async () => {
    const { relay, mesh, devices, b, id, holder, move } = await heldTwo(1);
    await b.stop();
    const before = await readBreakerFile(b.files.breakerPath);
    expect(before.pauses.map((p) => p.auto)).toEqual([true]);
    const readable = unreadable((path) => path.startsWith(b.files.spoolDir) && path.endsWith(".json"));
    await expect(resumeEverywhere(b.mesh, "a@one", FS, Date.now)).rejects.toThrow(`${id} stays held`);
    readable();
    expect(await readBreakerFile(b.files.breakerPath)).toEqual(before);
    expect((await b.held.list()).map((h) => h.id)).toEqual([id]);
    move(61_000);
    const next = await session(devices[1]!, mesh, relay, holder);
    await until(async () => (await next.held.count()) === 0);
    expect(await msgs(next)).toEqual(["1", "2"]);
  }, 30_000);

  it.each(["the same command again", "the next process, as the pause ends"] as const)("`wim held resume` stopped once it released the item and before it lifted the pause: %s releases nothing twice", async (by) => {
    const { relay, mesh, devices, b, id, holder, move } = await heldTwo(1);
    await b.stop();
    const rename = fsOps.rename;
    const stop = vi.spyOn(fsOps, "rename").mockImplementation((from, to) => (to === b.files.breakerPath ? Promise.reject(crash()) : rename(from, to)));
    await expect(resumeEverywhere(b.mesh, "a@one", FS, Date.now)).rejects.toThrow(/stopped here/);
    stop.mockRestore();
    expect(await b.held.list()).toEqual([]);
    expect((await readBreakerFile(b.files.breakerPath)).pauses).toHaveLength(1);
    if (by === "the same command again") expect(await resumeEverywhere(b.mesh, "a@one", FS, Date.now)).toBe(0);
    else move(61_000);
    const next = await session(devices[1]!, mesh, relay, holder);
    await until(async () => (await readBreakerFile(b.files.breakerPath)).pauses.length === 0, 5000, "the pause over");
    await pass(next);
    expect((await unread(next)).filter((i) => i.id === id)).toHaveLength(1);
    expect(await msgs(next)).toEqual(["1", "2"]);
  }, 30_000);

  it("with its copy in held/ unreadable as the next process starts: the spool proves it was delivered, and it is taken out and not taken again", async () => {
    const { b, id, again } = await halfApproved();
    // The relay may bring it again when the process stopped before it was noted as seen.
    await fs.rm(b.mesh.seenPath);
    const readable = unreadable((path) => path === join(b.files.heldDir, `${id}.json`));
    const next = await again();
    readable();
    expect(await next.held.count()).toBe(0);
    expect(await next.resumePeer("a@one")).toBe(0);
    expect(await msgs(next)).toEqual(["1", "2"]);
    expect(await fs.readFile(b.mesh.seenPath, "utf8")).toContain(id);
  }, 30_000);

  it("with its copy in held/ that cannot be removed as the next process starts: the session opens, never delivers it again, and takes it out later", async () => {
    const logs: string[] = [];
    const { b, id, again } = await halfApproved({ log: (l: string) => void logs.push(l) });
    const rm = fsOps.rm;
    const stuck = vi.spyOn(fsOps, "rm").mockImplementation((path) => (path === join(b.files.heldDir, `${id}.json`) ? Promise.reject(Object.assign(new Error("in use"), { code: "EBUSY" })) : rm(path)));
    const next = await again();
    // The agent reads it, and it leaves the spool.
    await next.inbox(false);
    await expect(next.decide(id, "approve")).rejects.toThrow("in use");
    await pass(next);
    expect(await msgs(next)).toEqual([]);
    expect(logs.filter((l) => l.includes(id))).toEqual([`wim: held message ${id} was delivered and could not be taken out of the held ones: in use; tried again later`]);
    stuck.mockRestore();
    await pass(next);
    expect(await next.held.count()).toBe(0);
    expect(await msgs(next)).toEqual([]);
  }, 30_000);

  it("with the item in the spool unreadable as the next process starts, and read by the agent before the next look: not delivered again", async () => {
    const { b, id, again } = await halfApproved();
    await fs.writeFile(join(b.files.spoolDir, "cursor"), (await fs.readdir(b.files.spoolDir)).filter((n) => n.endsWith(".json")).sort().at(-1)!);
    const readable = unreadable((path, text) => path.startsWith(b.files.spoolDir) && text.includes(id));
    const next = await again();
    expect(await next.held.count()).toBe(1);
    readable();
    // The pass sweeps it first: the only proof goes.
    await pass(next);
    expect(await next.held.count()).toBe(0);
    expect(await msgs(next)).toEqual([]);
  }, 30_000);

  it("with the item set aside from the spool, as it could not be read for 10 minutes: what can be read there later proves it too", async () => {
    const { b, id, again } = await halfApproved();
    for (const name of (await fs.readdir(b.files.spoolDir)).filter((n) => n.endsWith(".json"))) {
      if (!(await fs.readFile(join(b.files.spoolDir, name), "utf8")).includes(id)) continue;
      await fs.mkdir(join(b.files.dir, "relayed"), { recursive: true });
      await fs.rename(join(b.files.spoolDir, name), join(b.files.dir, "relayed", name));
    }
    const next = await again();
    expect(await next.held.count()).toBe(0);
  }, 30_000);

  it("when only the mark fails, in a process that lives on: the next pass takes the item out, though the agent read it meanwhile", async () => {
    const { b, id } = await heldTwo();
    const tick = b.tick.bind(b);
    b.tick = () => Promise.resolve();
    vi.spyOn(b.held, "markDelivered").mockRejectedValueOnce(Object.assign(new Error("full"), { code: "ENOSPC" }));
    await expect(b.decide(id, "approve")).rejects.toThrow("full");
    expect(await msgs(b)).toEqual(["1", "2"]);
    await b.inbox(false);
    b.tick = tick;
    await pass(b);
    expect(await b.held.count()).toBe(0);
    expect(await msgs(b)).toEqual([]);
  }, 30_000);

  it.each(["once", "until it stopped"] as const)("when the mark fails %s and the agent reads the item, then a normal stop with no pass between: the next process does not deliver it again", async (how) => {
    // By hand: a pass that was under way already would settle the item before the looks below.
    const { relay, mesh, devices, b, id, holder } = await heldTwo(60, BY_HAND);
    const full = vi.spyOn(HeldBox.prototype, "markDelivered");
    const error = Object.assign(new Error("full"), { code: "ENOSPC" });
    if (how === "once") full.mockRejectedValueOnce(error);
    else full.mockRejectedValue(error);
    await expect(b.decide(id, "approve")).rejects.toThrow("full");
    expect((await b.inbox(false)).map((i) => i.id)).toContain(id);
    // What says that it was delivered is on disk: the mark, or the item still in the spool.
    const spooled = (await b.spool.onDisk()).map((i) => i.id).includes(id);
    expect([spooled, await b.held.wasDelivered(id)]).toEqual(how === "once" ? [false, true] : [true, false]);
    await b.stop();
    full.mockRestore();
    const next = await session(devices[1]!, mesh, relay, holder);
    expect(await next.held.count()).toBe(0);
    expect(await next.resumePeer("a@one")).toBe(0);
    expect(await msgs(next)).toEqual([]);
  }, 30_000);

  it("when the spool file is there and only its temporary file cannot be removed: it was delivered, once", async () => {
    const { b, id } = await heldTwo();
    const rm = fs.rm.bind(fs);
    vi.spyOn(fs, "rm").mockImplementation((path, o) => (String(path).startsWith(b.files.spoolDir) && String(path).endsWith(".tmp") ? Promise.reject(Object.assign(new Error("in use"), { code: "EBUSY" })) : rm(path, o)));
    await b.decide(id, "approve");
    expect(await b.held.count()).toBe(0);
    expect(await msgs(b)).toEqual(["1", "2"]);
  }, 30_000);

  it("at the command line, of a message whose frame was not acknowledged yet: it is noted as seen, so the relay's copy is dropped", async () => {
    const { mesh, devices, b, id } = await heldTwo();
    await b.stop();
    // The process stopped after it held the message, before it noted it.
    await fs.rm(b.mesh.seenPath);
    await decideHeld(new MeshFiles(devices[1]!.home.meshDir(mesh), FS), id, "approve", FS, Date.now);
    expect(await fs.readFile(b.mesh.seenPath, "utf8")).toContain(`${id} session ${b.sid}`);
  }, 30_000);

  it.each(["markDelivered", "settle"] as const)("at the command line, when an approve that stopped before %s is given again: delivered once", async (step) => {
    const { relay, mesh, devices, b, id, holder } = await heldTwo();
    await b.stop();
    const files = new MeshFiles(devices[1]!.home.meshDir(mesh), FS);
    const box = HeldBox.prototype as unknown as Record<string, (id: string) => Promise<void>>;
    const real = box[step]!;
    box[step] = () => Promise.reject(crash());
    try {
      await expect(decideHeld(files, id, "approve", FS, Date.now)).rejects.toThrow(/stopped here/);
    } finally {
      box[step] = real;
    }
    const held = new HeldBox(b.files.heldDir, FS);
    // While the held item cannot be read, nothing is decided, and it is still there.
    const read = fsOps.readFile;
    fsOps.readFile = async (path) => (path.endsWith(`${id}.json`) ? Promise.reject(Object.assign(new Error("EIO"), { code: "EIO" })) : read(path));
    try {
      expect(await decideHeld(files, id, "approve", FS, Date.now)).toBe(0);
      await expect(held.get(id)).rejects.toThrow("EIO");
    } finally {
      fsOps.readFile = read;
    }
    if (step === "markDelivered") {
      // It is in the spool and nothing else says so: while that cannot be read, nothing is delivered either.
      fsOps.readFile = async (path) => (path.startsWith(b.files.spoolDir) && path.endsWith(".json") ? Promise.reject(Object.assign(new Error("EIO"), { code: "EIO" })) : read(path));
      try {
        await expect(decideHeld(files, id, "approve", FS, Date.now)).rejects.toThrow(`${id} stays held`);
      } finally {
        fsOps.readFile = read;
      }
      expect((await held.list()).map((h) => h.id)).toEqual([id]);
    }
    expect(await decideHeld(files, id, "approve", FS, Date.now)).toBe(1);
    expect([await held.list(), await held.deliveredMarks()]).toEqual([[], []]);
    expect(await msgs(await session(devices[1]!, mesh, relay, holder))).toEqual(["1", "2"]);
  }, 30_000);
});

describe("a decision at the command line while no process runs the session", () => {
  /** Another terminal, as the lock files show it. */
  const OTHER = { ...FS, pid: LIVE_PID };

  it("is made by one of two terminals at once: delivered once, and the other finds nothing held", async () => {
    const { relay, mesh, devices, b, id, holder } = await heldTwo();
    await b.stop();
    const files = new MeshFiles(devices[1]!.home.meshDir(mesh), FS);
    // Both have seen the item held before either goes on.
    const list = HeldBox.prototype.list;
    let seen = 0;
    vi.spyOn(HeldBox.prototype, "list").mockImplementation(async function (this: HeldBox) {
      const items = await list.call(this);
      if (items.length > 0 && ++seen <= 2) await until(async () => seen >= 2);
      return items;
    });
    const done = await Promise.all([decideHeld(files, id, "approve", FS, Date.now), decideHeld(files, id, "approve", OTHER, Date.now)]);
    vi.restoreAllMocks();
    expect(done.sort()).toEqual([0, 1]);
    expect((await fs.readdir(b.files.heldDir)).filter((name) => name.startsWith(id))).toEqual([]);
    expect(await msgs(await session(devices[1]!, mesh, relay, holder))).toEqual(["1", "2"]);
  }, 30_000);

  it("keeps the session's lock while it writes, and one that opens just then waits for it", async () => {
    const { relay, mesh, devices, b, id, holder } = await heldTwo();
    await b.stop();
    const files = new MeshFiles(devices[1]!.home.meshDir(mesh), FS);
    const box = HeldBox.prototype;
    const settle = box.settle;
    let arrived!: () => void;
    let go!: () => void;
    const there = new Promise<void>((resolve) => (arrived = resolve));
    const gate = new Promise<void>((resolve) => (go = resolve));
    vi.spyOn(box, "settle").mockImplementationOnce(async function (this: HeldBox, item: string) {
      arrived();
      await gate;
      await settle.call(this, item);
    });
    const deciding = decideHeld(files, id, "approve", OTHER, Date.now);
    await there;
    expect(await b.files.isLiveElsewhere()).toBe(true);
    const opening = session(devices[1]!, mesh, relay, holder);
    await sleep(100);
    go();
    expect(await deciding).toBe(1);
    const again = await opening;
    expect(again.sid).toBe(b.sid);
    expect(await msgs(again)).toEqual(["1", "2"]);
  }, 30_000);

  it("is left to the process that runs the session, unless that decided it meanwhile", async () => {
    const { mesh, devices, b, id } = await heldTwo();
    await b.stop();
    const files = new MeshFiles(devices[1]!.home.meshDir(mesh), FS);
    expect(await new SessionFiles(files, b.sid, OTHER).claim()).toBe(true);
    const marks = async () => (await fs.readdir(b.files.heldDir)).sort();
    expect(await decideHeld(files, id, "approve", FS, Date.now)).toBe(1);
    expect(await marks()).toEqual([`${id}.approve`, `${id}.json`]);
    await fs.rm(join(b.files.heldDir, `${id}.approve`));
    const list = HeldBox.prototype.list;
    vi.spyOn(HeldBox.prototype, "list").mockImplementation(async function (this: HeldBox) {
      const items = await list.call(this);
      if (items.length > 0) await this.remove(id);
      return items;
    });
    expect(await decideHeld(files, id, "approve", FS, Date.now)).toBe(0);
    vi.restoreAllMocks();
    expect(await marks()).toEqual([]);
    await new SessionFiles(files, b.sid, OTHER).release();
  }, 30_000);
});
