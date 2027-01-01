// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { deliverDrop, disable, enable, watchDir, type WatchDraft } from "@worldinmotion/nightwatch";
import { existsSync, mkdirSync, promises as fs, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { plaintextSchema, ulid } from "@worldinmotion/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MeshSession } from "../src/client.ts";
import { setDevicePolicy, type MeshConfig } from "../src/mesh.ts";
import { fsOps, type FsEnv } from "../src/fsx.ts";
import { busyRetries } from "../src/platform.ts";
import { itemName, mayStartTurn, type SpoolItem } from "../src/spool.ts";
import { wakeKind } from "../src/wake.ts";
import { BY_HAND, FS, makeMesh, openSession, pass, RelayHarness, until } from "./helpers.ts";

// The session side of night watch's local turn-start (SPEC section 6a): a drop the grant verifies
// is spooled as a `watch` item that may start a turn; one that fails a check is spooled quiet.

const open: MeshSession[] = [];
const later: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of later.splice(0)) await fn();
  for (const s of open.splice(0)) await s.stop();
});

const DRAFT: WatchDraft = {
  event: "alert",
  entries: [{ id: "0123456789", class: "agent-confirm", severity: "critical", source: "prom", alertname: "Api", labels: {}, deadline: 600_000, summary: "5xx" }],
  more: 0,
  config: "/c/nw.json",
};

describe("the watch kind", () => {
  const base = { from: "night-watch", device: "", id: "01JZZZZZZZZZZZZZZZZZZZZZZZ", at: 1, rendered: "r", cursor: 1 };

  it("may start a turn unless it is quiet, from no device", () => {
    expect(mayStartTurn({ ...base, kind: "watch" })).toBe(true);
    expect(mayStartTurn({ ...base, kind: "watch", quiet: true })).toBe(false);
    const config = { policy: {} } as unknown as MeshConfig;
    expect(wakeKind({ ...base, kind: "watch" }, config, new Set())).toBe("message");
    expect(wakeKind({ ...base, kind: "watch", quiet: true }, config, new Set())).toBeUndefined();
  });

  it("is never a wire kind: a plaintext claiming it is malformed, from any device", () => {
    expect(plaintextSchema.options.map((o) => o.shape.kind.value)).not.toContain("watch");
    expect(plaintextSchema.safeParse({ v: 1, kind: "watch", id: base.id, from: "a@b", to: ["c"], at: 1, roster: 1, text: "x" }).success).toBe(false);
  });
});

describe("a session takes night watch drops", () => {
  async function setup() {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one"]);
    const d = devices[0]!;
    const s = await openSession(d, mesh, relay, { name: "oncall", ...BY_HAND });
    open.push(s);
    return { s, dir: watchDir(d.home.meshDir(mesh), "oncall") };
  }

  /** Drops DRAFT, running one housekeeping pass of `s` (after `before`) while the deliverer waits. */
  async function dropAndPass(s: MeshSession, dir: string, before: () => Promise<void> = () => Promise.resolve(), draft = DRAFT) {
    let t = Date.now();
    let ran = false;
    return await deliverDrop(dir, draft, 5000, {
      now: () => t,
      steady: () => t,
      sleep: async (ms) => {
        t += ms;
        if (ran) return;
        ran = true;
        await before();
        await pass(s);
      },
    });
  }

  it("takes no drop from a grant directory that is not a private directory, and says so once", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one"]);
    const d = devices[0]!;
    const logs: string[] = [];
    const s = await openSession(d, mesh, relay, { name: "oncall", ...BY_HAND, log: (l) => logs.push(l) });
    open.push(s);
    const dir = watchDir(d.home.meshDir(mesh), "oncall");
    // A plain file where the directory goes: refused on every platform (owner and mode are checked where they govern access).
    mkdirSync(dirname(dir), { recursive: true, mode: 0o700 });
    writeFileSync(dir, "x");
    await pass(s);
    await pass(s);
    expect(logs.filter((l) => l === `wim: night watch: the grant directory ${dir} is refused: it is not a directory (a link is refused too); its drops are not taken`)).toHaveLength(1);
    rmSync(dir);
    await enable(dir, "oncall", Date.now());
    expect(await dropAndPass(s, dir)).toBe("turn");
  });

  it("spools a verified drop as a watch item that may start a turn, and answers turn", async () => {
    const { s, dir } = await setup();
    await enable(dir, "oncall", Date.now());
    expect(await dropAndPass(s, dir)).toBe("turn");
    const items: SpoolItem[] = await s.spool.unread();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "watch", from: "night-watch", device: "", informs: true });
    expect(items[0]!.quiet).toBeUndefined();
    expect(items[0]!.rendered).toContain('[0123456789] class=agent-confirm severity="critical" source=prom alertname=Api');
  });

  it("spools a verified drop that fails another check quiet, and answers quiet", async () => {
    const { s, dir } = await setup();
    await enable(dir, "oncall", Date.now());
    // Written eleven minutes ago: past the age a drop may have when it is taken.
    let t = Date.now() - 11 * 60_000;
    let ran = false;
    const receipt = await deliverDrop(dir, DRAFT, 5000, {
      now: () => t,
      steady: () => t,
      sleep: async (ms) => {
        t += ms;
        if (ran) return;
        ran = true;
        await pass(s);
      },
    });
    expect(receipt).toBe("quiet");
    const [item] = await s.spool.unread();
    expect(item).toMatchObject({ kind: "watch", quiet: true, informs: true });
    expect(item!.rendered).toContain("(Held quiet: ");
  });

  /** Fails the first save of the state that follows an item's write to the spool, as a full disk would. */
  function failSave(s: MeshSession): void {
    const inner = s as unknown as { save: (x: object) => Promise<void> };
    const save = inner.save.bind(s);
    let failed = false;
    inner.save = async (x) => {
      if (failed || (await s.spool.unread()).length === 0) return save(x);
      failed = true;
      throw new Error("disk full");
    };
  }

  it("leaves an alert to the call when its delivery fails after the write", async () => {
    const { s, dir } = await setup();
    await enable(dir, "oncall", Date.now());
    const pushed: string[] = [];
    s.push = async (item) => void pushed.push(item.id);
    failSave(s);
    expect(await dropAndPass(s, dir)).toBe("none");
    expect(await s.spool.unread()).toHaveLength(1);
    expect(pushed).toEqual([]);
  });

  it("pushes a check-in whose push never came before the next message, which would take it unseen", async () => {
    const policy = "[every 15]";
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const s = await openSession(devices[0]!, mesh, relay, { name: "oncall", ...BY_HAND });
    const peer = await openSession(devices[1]!, mesh, relay, { name: "peer", ...BY_HAND });
    open.push(s, peer);
    await setDevicePolicy(s.mesh, devices[1]!.device.id, "deliver");
    s.config = await s.mesh.loadConfig();
    const dir = watchDir(devices[0]!.home.meshDir(mesh), "oncall");
    await enable(dir, "oncall", Date.now(), undefined, { policy, perHour: 5, perDay: 5 });
    const pushed: string[] = [];
    s.push = async (item) => void pushed.push(item.kind);
    const counts = { policy, sid: s.files.sid, ci: 1, failed: 0, alerts: 0, other: 0, held: 0 };
    expect(await dropAndPass(s, dir, undefined, { event: "checkin", entries: [], more: 0, config: "/c/nw.json", checkin: counts })).toBe("turn");
    expect(pushed).toEqual(["watch"]);
    // Taken while nothing takes pushes yet.
    const push = s.push;
    s.push = undefined;
    expect(await dropAndPass(s, dir, undefined, { event: "checkin", entries: [], more: 0, config: "/c/nw.json", checkin: counts })).toBe("turn");
    s.push = push;
    expect(pushed).toEqual(["watch"]);
    await peer.send("oncall@one", "first");
    await until(() => pushed.length > 1);
    await s.settled();
    expect(pushed).toEqual(["watch", "watch", "msg"]);
    await peer.send("oncall@one", "second");
    await until(() => pushed.length > 3);
    expect(pushed).toEqual(["watch", "watch", "msg", "msg"]);
    expect(await s.spool.unread()).toEqual([]);
  });

  /**
   * A session with a check-in at 41 whose push never came, and 41's file held by another program, as
   * on Windows. `push` pushes an item once only, as `wim mcp` does.
   */
  async function held41() {
    const policy = "[every 15]";
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const logs: string[] = [];
    const s = await openSession(devices[0]!, mesh, relay, { name: "oncall", ...BY_HAND, log: (l) => logs.push(l) });
    const peer = await openSession(devices[1]!, mesh, relay, { name: "peer", ...BY_HAND });
    open.push(s, peer);
    await setDevicePolicy(s.mesh, devices[1]!.device.id, "deliver");
    s.config = await s.mesh.loadConfig();
    (s.spool as unknown as { env: FsEnv; last: number }).env = { ...FS, platform: "win32" };
    (s.spool as unknown as { last: number }).last = 40;
    const dir = watchDir(devices[0]!.home.meshDir(mesh), "oncall");
    await enable(dir, "oncall", Date.now(), undefined, { policy, perHour: 5, perDay: 5 });
    const pushed: string[] = [];
    expect(await dropAndPass(s, dir, undefined, { event: "checkin", entries: [], more: 0, config: "/c/nw.json", checkin: { policy, sid: s.files.sid, ci: 1, failed: 0, alerts: 0, other: 0, held: 0 } })).toBe("turn");
    // Nothing took pushes when it came.
    s.push = async (item) => {
      if (await s.pushedBefore(item.id)) return;
      pushed.push(item.kind === "msg" ? /hello no\. \d/.exec(item.rendered)![0] : item.kind);
      await s.markPushed(item.id);
    };
    expect((await s.spool.unread()).map((i) => i.cursor)).toEqual([41]);
    const file = join(s.spool.dir, itemName(41));
    const real = fsOps.readFile;
    /** How often the file is still found busy. */
    let busy = Infinity;
    const read = vi.spyOn(fsOps, "readFile").mockImplementation((path) => (path === file && busy > 0 ? (busy--, Promise.reject(Object.assign(new Error("in use"), { code: "EBUSY" }))) : real(path)));
    later.push(async () => read.mockRestore());
    /** Every message the session says came in, and every one its history holds, by text. */
    const events: string[] = [];
    s.on("message", (m: { text: string }) => events.push(m.text));
    const history = async (): Promise<string[]> => (await s.history.query({ limit: 50 })).map((e) => e.text);
    const unread = s.spool.unread.bind(s.spool);
    let looked = 0;
    s.spool.unread = () => (looked++, unread());
    return { s, peer, pushed, logs, events, history, looks: () => looked, release: (after = 0) => void (busy = after) };
  }

  it("takes no message past a check-in whose file is busy for a moment, pushes both in order, and keeps the message once", async () => {
    const t = await held41();
    // Longer than one read waits for it (busyRetries), so the first list ends before it.
    t.release(busyRetries("win32") + 10);
    await t.peer.send("oncall@one", "hello no. 1");
    await until(() => t.pushed.length === 2, 10_000);
    await t.s.settled();
    expect(t.pushed).toEqual(["watch", "hello no. 1"]);
    expect(t.events).toEqual(["hello no. 1"]);
    expect(await t.history()).toEqual(["hello no. 1"]);
    expect(t.logs.filter((l) => l.startsWith("wim: inbound"))).toEqual([]);
    expect(await t.s.spool.unread()).toEqual([]);
  }, 30_000);

  it("holds no message for long when the file stays busy, and pushes the check-in once it can be read, with no other message", async () => {
    const t = await held41();
    for (const text of ["hello no. 1", "hello no. 2"]) await t.peer.send("oncall@one", text);
    await until(() => t.pushed.length === 2, 15_000);
    await t.s.settled();
    // Nothing is taken past the file, and nothing is written twice.
    expect(await t.s.spool.cursor()).toBeLessThan(41);
    expect((await t.s.spool.onDisk()).map((i) => i.cursor)).toEqual([42, 43]);
    expect(t.events).toEqual(["hello no. 1", "hello no. 2"]);
    expect((await t.history()).sort()).toEqual(["hello no. 1", "hello no. 2"]);
    expect(t.logs.filter((l) => l.includes("cannot be read for now"))).toHaveLength(1);
    // The first one waited for the file; the one after it did not.
    expect(t.looks()).toBe(3);
    // Housekeeping looks again, and waits for the file without holding a delivery.
    const inner = t.s as unknown as { delivering: Promise<void> };
    const before = inner.delivering;
    await pass(t.s);
    expect(inner.delivering).toBe(before);
    expect(t.pushed).toEqual(["hello no. 1", "hello no. 2"]);
    // A quiet item starts no turn, so it stays for the inbox.
    const deliver = (t.s as unknown as { deliver: (item: object, entry: undefined) => Promise<unknown> }).deliver.bind(t.s);
    await deliver({ kind: "notice", from: "peer@two", device: "", id: ulid(), at: 1, rendered: "quiet", quiet: true }, undefined);
    t.release();
    await pass(t.s);
    expect(t.pushed).toEqual(["hello no. 1", "hello no. 2", "watch"]);
    expect((await t.s.spool.unread()).map((i) => i.rendered)).toEqual(["quiet"]);
    // It is over: the next pass looks no more.
    const look = vi.spyOn(t.s.spool, "unreadNow");
    await pass(t.s);
    expect(look).not.toHaveBeenCalled();
  }, 40_000);

  it("leaves what it kept back to the next message when the file is busy again, or the push fails", async () => {
    const t = await held41();
    await t.peer.send("oncall@one", "hello no. 1");
    await until(() => t.pushed.length === 1, 15_000);
    await t.s.settled();
    t.release();
    // Busy again between the look and the turn of the queue.
    const unread = t.s.spool.unreadNow.bind(t.s.spool);
    let looks = 0;
    const look = vi.spyOn(t.s.spool, "unreadNow").mockImplementation(async () => (++looks === 2 ? { items: [], whole: false } : unread()));
    await pass(t.s);
    expect(t.pushed).toEqual(["hello no. 1"]);
    look.mockRestore();
    const push = t.s.push!;
    t.s.push = () => Promise.reject(new Error("the host is gone"));
    await pass(t.s);
    await pass(t.s);
    expect(t.logs.filter((l) => l === "wim: housekeeping: the host is gone")).toHaveLength(1);
    t.s.push = push;
    await t.peer.send("oncall@one", "hello no. 2");
    await until(() => t.pushed.length === 3, 10_000);
    expect(t.pushed).toEqual(["hello no. 1", "watch", "hello no. 2"]);
  }, 40_000);

  it("pushes any other item whose push failed before it is taken: a notice comes only once", async () => {
    const t = await held41();
    t.release();
    const deliver = (t.s as unknown as { deliver: (item: object, entry: undefined) => Promise<unknown> }).deliver.bind(t.s);
    const push = t.s.push!;
    t.s.push = () => Promise.reject(new Error("the host is gone"));
    await expect(deliver({ kind: "notice", from: "peer@two", device: "", id: ulid(), at: 1, rendered: "idle", watched: "d" }, undefined)).rejects.toThrow("the host is gone");
    t.s.push = push;
    await t.peer.send("oncall@one", "hello no. 1");
    await until(() => t.pushed.length === 3, 10_000);
    expect(t.pushed).toEqual(["watch", "notice", "hello no. 1"]);
  }, 30_000);

  it("counts a check-in as delivered once it is in the spool, whatever fails after that, and not before", async () => {
    const policy = "[every 15]";
    const checkin = (s: MeshSession): WatchDraft => ({ event: "checkin", entries: [], more: 0, config: "/c/nw.json", checkin: { policy, sid: s.files.sid, ci: 1, failed: 0, alerts: 0, other: 0, held: 0 } });
    const outcome = (dir: string): string | undefined => (existsSync(join(dir, "checkin.json")) ? (JSON.parse(readFileSync(join(dir, "checkin.json"), "utf8")) as { outcome: string }).outcome : undefined);
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one"]);
    const logs: string[] = [];
    const s = await openSession(devices[0]!, mesh, relay, { name: "oncall", ...BY_HAND, log: (l) => logs.push(l) });
    open.push(s);
    const dir = watchDir(devices[0]!.home.meshDir(mesh), "oncall");
    await enable(dir, "oncall", Date.now(), undefined, { policy, perHour: 5, perDay: 5 });
    // Not in the spool: nothing was delivered, so it may come again.
    const write = vi.spyOn(s.spool, "write").mockRejectedValueOnce(new Error("no space"));
    expect(await dropAndPass(s, dir, undefined, checkin(s))).toBe("none");
    expect(outcome(dir)).toBeUndefined();
    write.mockRestore();
    // In the spool, and then the session's state cannot be saved.
    failSave(s);
    expect(await dropAndPass(s, dir, undefined, checkin(s))).toBe("turn");
    expect(outcome(dir)).toBe("turn");
    expect(await s.spool.unread()).toHaveLength(1);
    expect(logs).toContain("wim: night watch: a check-in is in the inbox, but what follows failed: disk full");
  });

  it.each([
    ["saving the session's state failed", false],
    ["it was pushed, and marking it read failed", true],
  ])("wakes the session once for a check-in in the spool when %s", async (_what, atTake) => {
    const policy = "[every 15]";
    const { s, dir } = await setup();
    const pushed: string[] = [];
    s.push = async (item) => void pushed.push(item.kind);
    await enable(dir, "oncall", Date.now(), undefined, { policy, perHour: 5, perDay: 5 });
    if (atTake) vi.spyOn(s as unknown as { take: (c: number) => Promise<void> }, "take").mockRejectedValueOnce(new Error("disk full"));
    else failSave(s);
    const draft: WatchDraft = { event: "checkin", entries: [], more: 0, config: "/c/nw.json", checkin: { policy, sid: s.files.sid, ci: 1, failed: 0, alerts: 0, other: 0, held: 0 } };
    expect(await dropAndPass(s, dir, undefined, draft)).toBe("turn");
    // No other message comes.
    await pass(s);
    await pass(s);
    expect(pushed).toEqual(["watch"]);
    expect(await s.spool.unread()).toHaveLength(atTake ? 1 : 0);
  });

  it("tries again in each pass while the push of a check-in fails as well, until it is pushed or the agent read it", async () => {
    const policy = "[every 15]";
    const { s, dir } = await setup();
    const pushed: string[] = [];
    let full = true;
    let tries = 0;
    // As `wim mcp`, which writes a file before it pushes.
    s.push = async (item) => {
      tries++;
      if (full) throw new Error("disk full");
      pushed.push(item.kind);
    };
    await enable(dir, "oncall", Date.now(), undefined, { policy, perHour: 5, perDay: 5 });
    const draft: WatchDraft = { event: "checkin", entries: [], more: 0, config: "/c/nw.json", checkin: { policy, sid: s.files.sid, ci: 1, failed: 0, alerts: 0, other: 0, held: 0 } };
    failSave(s);
    expect(await dropAndPass(s, dir, undefined, draft)).toBe("turn");
    await pass(s);
    expect(tries).toBe(2);
    full = false;
    await pass(s);
    await pass(s);
    expect([tries, pushed]).toEqual([3, ["watch"]]);
    expect(await s.spool.unread()).toEqual([]);
    full = true;
    expect(await dropAndPass(s, dir, undefined, draft)).toBe("turn");
    const [item] = await s.spool.unread();
    await s.take(item!.cursor);
    full = false;
    const look = vi.spyOn(s.spool, "unreadNow");
    await pass(s);
    expect(look).toHaveBeenCalled();
    look.mockClear();
    await pass(s);
    expect(look).not.toHaveBeenCalled();
    expect(pushed).toEqual(["watch"]);
  });

  it.each(["could not be written", "is damaged"])("pushes a check-in once when the push and the disk work again, though a later item %s and no other comes", async (what) => {
    const policy = "[every 15]";
    const { s, dir } = await setup();
    const pushed: string[] = [];
    let full = true;
    s.push = async (item) => {
      if (full) throw new Error("disk full");
      pushed.push(item.kind);
    };
    await enable(dir, "oncall", Date.now(), undefined, { policy, perHour: 5, perDay: 5 });
    expect(await dropAndPass(s, dir, undefined, { event: "checkin", entries: [], more: 0, config: "/c/nw.json", checkin: { policy, sid: s.files.sid, ci: 1, failed: 0, alerts: 0, other: 0, held: 0 } })).toBe("turn");
    const before = s.spool.highest;
    const deliver = (s as unknown as { deliver: (item: object, entry: undefined) => Promise<unknown> }).deliver.bind(s);
    const notice = { kind: "notice", from: "peer@two", device: "", id: ulid(), at: 1, rendered: "x", quiet: true };
    if (what === "is damaged") {
      await deliver(notice, undefined);
      writeFileSync(join(s.spool.dir, itemName(before + 1)), "{");
    } else {
      const real = fs.writeFile;
      const write = vi.spyOn(fs, "writeFile").mockImplementation(((path: string, ...rest: [string]) => (String(path).startsWith(join(s.spool.dir, itemName(before + 1))) ? Promise.reject(Object.assign(new Error("no space left"), { code: "ENOSPC" })) : real(path, ...rest))) as typeof fs.writeFile);
      await expect(deliver(notice, undefined)).rejects.toThrow("no space left");
      write.mockRestore();
    }
    // The number is used up, and no item can be read under it.
    expect(s.spool.highest).toBe(before + 1);
    full = false;
    await pass(s);
    await pass(s);
    expect(pushed).toEqual(["watch"]);
    expect(await s.spool.unread()).toEqual([]);
  });

  it("never shows a drop whose grant was withdrawn: it is removed, and no receipt leaves it to the call", async () => {
    const { s, dir } = await setup();
    await enable(dir, "oncall", Date.now());
    expect(await dropAndPass(s, dir, async () => void (await disable(dir)))).toBe("none");
    expect(await s.spool.unread()).toEqual([]);
  });
});
