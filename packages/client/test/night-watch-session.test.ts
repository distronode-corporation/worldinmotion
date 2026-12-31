// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { deliverDrop, disable, enable, watchDir, type WatchDraft } from "@worldinmotion/nightwatch";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { plaintextSchema } from "@worldinmotion/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MeshSession } from "../src/client.ts";
import { setDevicePolicy, type MeshConfig } from "../src/mesh.ts";
import { mayStartTurn, type SpoolItem } from "../src/spool.ts";
import { wakeKind } from "../src/wake.ts";
import { BY_HAND, makeMesh, openSession, pass, RelayHarness, until } from "./helpers.ts";

// The session side of night watch's local turn-start (SPEC section 6a): a drop the grant verifies
// is spooled as a `watch` item that may start a turn; one that fails a check is spooled quiet.

const open: MeshSession[] = [];
afterEach(async () => {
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
    failSave(s);
    expect(await dropAndPass(s, dir, undefined, { event: "checkin", entries: [], more: 0, config: "/c/nw.json", checkin: counts })).toBe("turn");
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

  it("never shows a drop whose grant was withdrawn: it is removed, and no receipt leaves it to the call", async () => {
    const { s, dir } = await setup();
    await enable(dir, "oncall", Date.now());
    expect(await dropAndPass(s, dir, async () => void (await disable(dir)))).toBe("none");
    expect(await s.spool.unread()).toEqual([]);
  });
});
