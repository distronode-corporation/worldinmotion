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
import type { MeshSession, SessionOptions } from "../src/client.ts";
import { heldDigest, type Decision } from "../src/decisions.ts";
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
  vi.restoreAllMocks();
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
  const session = async (i: number, name: string, more: Partial<SessionOptions> = {}): Promise<MeshSession> => {
    const s = await openSession(devices[i]!, mesh, relay, { name, sessionKey: `key:${name}`, ...more });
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

  it("with a held message: a signed decision on it waits, and after 10 minutes is given up with a line", async () => {
    const logs: string[] = [];
    const { a, session, b: first } = await pair(false);
    await first.stop();
    const b = await session(1, "b", { log: (l) => void logs.push(l) });
    const ids = [(await a.send("b@two", "one")).id, (await a.send("b@two", "two")).id];
    await until(async () => (await b.held.count()) === 2);
    const items = (await b.held.list()).map((i) => ({ id: i.id, digest: heldDigest(i) }));
    const decision = { n: ulid(), at: Date.now(), verdict: "approve", items } as unknown as Decision;
    const inner = b as unknown as { checked(raw: unknown): unknown; applyDecision(raw: unknown): Promise<void> };
    vi.spyOn(inner, "checked").mockImplementation((raw) => raw);
    const real = performance.now.bind(performance);
    let ahead = 0;
    vi.spyOn(performance, "now").mockImplementation(() => real() + ahead);
    const delivered = async (): Promise<string[]> => (await b.spool.unread()).filter((i) => i.kind !== "notice").map((i) => i.id);
    let readable = unreadable(`${ids[0]!}.json`);
    await b.held.leaveDecision(decision);
    await until(async () => (await b.tick(), failed > 3));
    expect(await delivered()).toEqual([]);
    readable();
    await until(async () => (await b.tick(), (await delivered()).length === 2));
    // One that stays so: the rest of the decision is carried out without it.
    const more = [(await a.send("b@two", "three")).id, (await a.send("b@two", "four")).id];
    await until(async () => (await b.held.count()) === 2);
    const next = { ...decision, n: ulid(), items: (await b.held.list()).map((i) => ({ id: i.id, digest: heldDigest(i) })) } as unknown as Decision;
    readable = unreadable(`${more[0]!}.json`);
    for (let m = 0; m <= 21; m++) {
      if (m > 0) ahead += 30_000;
      if (m === 19) expect(await delivered()).toHaveLength(2);
      await inner.applyDecision(next);
    }
    expect(await delivered()).toEqual([...ids, more[1]!]);
    expect(logs.filter((l) => l.includes("gave up"))).toEqual([expect.stringContaining(more[0]!)]);
    readable();
    expect((await b.held.list()).map((i) => i.id)).toEqual([more[0]!]);
  }, 20_000);

  /** `b` with what `a` sent held, and a decision on it that counts as the signer's. */
  async function decided(texts: string[], verdict: "approve" | "resume", more: Partial<SessionOptions> = {}) {
    const { a, b: first, session } = await pair(false);
    await first.stop();
    // Passes run when a test asks for one.
    const b = await session(1, "b", { tickMs: 3_600_000, ...more });
    for (const t of texts) await a.send("b@two", t);
    await until(async () => (await b.held.count()) === texts.length);
    if (verdict === "resume") for (const i of await b.held.list()) await b.held.add({ ...i, reason: "breaker" });
    const ids = (await b.held.list()).map((i) => i.id);
    const d = { n: ulid(), at: Date.now(), verdict, ...(verdict === "resume" ? { peer: "a@one" } : {}), items: (await b.held.list()).map((i) => ({ id: i.id, digest: heldDigest(i) })) } as unknown as Decision;
    const inner = b as unknown as { checked(raw: unknown): unknown; firstUse(d: Decision): Promise<boolean>; applyDecision(raw: unknown): Promise<void>; signed: boolean };
    vi.spyOn(inner, "checked").mockReturnValue(d);
    const delivered = async (): Promise<string[]> => (await b.spool.unread()).filter((i) => i.kind !== "notice").map((i) => i.id);
    return { b, ids, d, inner, delivered };
  }

  it("with two held messages: the 10 minutes of a signed decision on them run together", async () => {
    const { b, ids, d, inner, delivered } = await decided(["one", "two", "three"], "approve");
    vi.spyOn(b.held, "leaveDecision").mockResolvedValue(undefined);
    let at = 0;
    vi.spyOn(performance, "now").mockImplementation(() => at);
    fsOps.readFile = (p) => (ids.slice(0, 2).some((id) => p.endsWith(`${id}.json`)) ? Promise.reject(Object.assign(new Error("EIO"), { code: "EIO" })) : realRead(p));
    for (; at < 600_000; at += 30_000) await inner.applyDecision(d);
    expect(await delivered()).toEqual([]);
    await inner.applyDecision(d);
    expect(await delivered()).toEqual([ids[2]!]);
    expect(await b.held.count()).toBe(2);
  }, 20_000);

  it("with a held message: a signed resume given to the session is not used up, waits like one in a file, and is carried out by itself", async () => {
    const { b, ids, d, inner, delivered } = await decided(["one"], "resume");
    Object.defineProperty(b, "signed", { value: true });
    const use = vi.spyOn(inner, "firstUse");
    const readable = unreadable(`${ids[0]!}.json`);
    expect(await b.resumePeer("a@one", d)).toBe(0);
    expect(use).not.toHaveBeenCalled();
    readable();
    await until(async () => (await b.tick(), (await b.held.count()) === 0));
    expect(await delivered()).toEqual(ids);
  });

  it("with a held message for 10 minutes: a signed resume given to the session goes on without it", async () => {
    const { b, ids, d, delivered } = await decided(["one", "two"], "resume");
    Object.defineProperty(b, "signed", { value: true });
    vi.spyOn(b.held, "leaveDecision").mockResolvedValue(undefined);
    let at = 0;
    vi.spyOn(performance, "now").mockImplementation(() => at);
    unreadable(`${ids[0]!}.json`);
    for (; at < 600_000; at += 30_000) expect(await b.resumePeer("a@one", d)).toBe(0);
    expect(await b.resumePeer("a@one", d)).toBe(1);
    expect(await delivered()).toEqual([ids[1]!]);
    expect(await b.held.count()).toBe(1);
  });

  it.each(["left in a file", "given to the session"])("with a held message, once a signed resume of it is used up (%s): it was read before", async (how) => {
    const { b, ids, d, inner, delivered } = await decided(["one"], "resume");
    const use = inner.firstUse.bind(b);
    vi.spyOn(inner, "firstUse").mockImplementation(async (x) => {
      const first = await use(x);
      unreadable(`${ids[0]!}.json`);
      return first;
    });
    if (how === "left in a file") await inner.applyDecision(d);
    else {
      Object.defineProperty(b, "signed", { value: true });
      expect(await b.resumePeer("a@one", d)).toBe(1);
    }
    expect(await delivered()).toEqual(ids);
    expect(await b.held.count()).toBe(0);
  });

  /** `b` with something in its spool that cannot be read, so whether the held ones were delivered is not known. */
  async function unsure(w: Awaited<ReturnType<typeof decided>>) {
    const { b, inner } = w;
    await b.spool.write({ kind: "notice", from: "x", device: "", id: ulid(), at: Date.now(), rendered: "earlier" });
    const readable = unreadable("/spool/000000000001.json");
    const look = b as unknown as { settleDelivered(): Promise<void>; onQueue(fn: () => Promise<void>): Promise<void> };
    await look.onQueue(() => look.settleDelivered());
    const pass = async (): Promise<void> => {
      await b.tick();
      await look.onQueue(() => Promise.resolve());
    };
    return { readable, pass, used: vi.spyOn(inner, "firstUse") };
  }

  it.each(["approve", "resume"] as const)("in the spool: a signed %s is not used up while it is not known what was delivered, and is carried out then", async (verdict) => {
    const w = await decided(["one"], verdict);
    const { b, ids, d, inner } = w;
    const { readable, pass, used } = await unsure(w);
    await inner.applyDecision(d);
    await pass();
    expect(used).not.toHaveBeenCalled();
    expect(await b.held.count()).toBe(1);
    readable();
    await pass();
    expect(used).toHaveBeenCalledTimes(1);
    expect(await b.held.count()).toBe(0);
    expect(await w.delivered()).toEqual(ids);
  });

  it("in the spool: a signed refusal needs no such look", async () => {
    const w = await decided(["one"], "approve");
    const { used } = await unsure(w);
    vi.spyOn(w.inner, "checked").mockReturnValue({ ...w.d, verdict: "refuse" });
    await w.inner.applyDecision(w.d);
    expect(used).toHaveBeenCalledTimes(1);
    expect(await w.b.held.count()).toBe(0);
  });

  it("in the spool: a signed resume given to the session says why it waits", async () => {
    const logs: string[] = [];
    const w = await decided(["one"], "resume", { log: (l) => void logs.push(l) });
    Object.defineProperty(w.b, "signed", { value: true });
    const { used } = await unsure(w);
    expect(await w.b.resumePeer("a@one", w.d)).toBe(0);
    expect(used).not.toHaveBeenCalled();
    expect(logs.filter((l) => l.includes("its resume waits"))).toEqual([expect.stringMatching(/^wim: whether the held messages from a@one were delivered already is not known, as .*000000000001\.json cannot be read now: its resume waits for that$/)]);
  });

  it.each(["approve", "resume"] as const)("in the spool: the mark %s that the person left waits too", async (mark) => {
    const w = await decided(["one"], "resume");
    const { readable, pass } = await unsure(w);
    await w.b.held.mark(w.ids[0]!, mark);
    await pass();
    expect(await fs.readdir(w.b.files.heldDir)).toContain(`${w.ids[0]!}.${mark}`);
    readable();
    await pass();
    expect(await w.delivered()).toEqual(w.ids);
    expect(await fs.readdir(w.b.files.heldDir)).toEqual([]);
  });

  it("in the spool: a resume that another command left waits too, and the pause stands", async () => {
    const w = await decided(["one"], "resume");
    const { readable, pass } = await unsure(w);
    await fs.mkdir(w.b.files.controlDir, { recursive: true });
    await fs.writeFile(join(w.b.files.controlDir, "resume-a@one"), "");
    await pass();
    expect(await fs.readdir(w.b.files.controlDir)).toEqual(["resume-a@one"]);
    readable();
    await pass();
    expect(await w.delivered()).toEqual(w.ids);
    expect(await fs.readdir(w.b.files.controlDir)).toEqual([]);
  });

  it("in the spool: a cool-down that ended releases what it held once it is known what was delivered", async () => {
    const w = await decided(["one"], "resume");
    const { b, ids } = w;
    const pause = { ...pauseOf((await b.held.get(ids[0]!))!.device, "a@one"), auto: true, until: Date.now() - 1 };
    const inner = b as unknown as { breaker: { restore(p: PauseRow): void; kept(): unknown[] }; pauseFrom: Map<string, unknown> };
    await b.mesh.updateConfig((c) => ({ ...c, policy: { ...c.policy, [pause.peer]: "deliver" } }));
    await b.held.add({ ...(await b.held.get(ids[0]!))!, pause });
    const { readable, pass } = await unsure(w);
    inner.breaker.restore(pause);
    inner.pauseFrom.set(pause.peer, { from: "a@one", told: new Set(), announced: true });
    await pass();
    expect(inner.breaker.kept()).toHaveLength(1);
    readable();
    await pass();
    expect(inner.breaker.kept()).toEqual([]);
    expect(await w.delivered()).toEqual(ids);
  });

  it("with the record of the decisions used: a signed one is kept for a later pass", async () => {
    const w = await decided(["one"], "approve");
    await fs.writeFile(join(w.b.mesh.dir, "decisions.used"), "{}");
    const readable = unreadable("decisions.used");
    await w.inner.applyDecision(w.d);
    expect(failed).toBe(1);
    expect(await w.b.held.count()).toBe(1);
    readable();
    await until(async () => (await w.b.tick(), (await w.b.held.count()) === 0));
    expect(await w.delivered()).toEqual(w.ids);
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
