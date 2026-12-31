// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// What a night watch check-in counts in a session (checkins.ts), from real relayed messages and
// from the texts `wim alerts` writes.

import { frameCiForAgent, frameForAgent, ulid } from "@worldinmotion/protocol";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { arrivalOf, arrivalsFor } from "../src/checkins.ts";
import type { MeshSession } from "../src/client.ts";
import { setDevicePolicy } from "../src/mesh.ts";
import { itemName, type SpoolItem } from "../src/spool.ts";
import { FS, LIVE_PID, makeMesh, openSession, RelayHarness, spooled } from "./helpers.ts";

const open: MeshSession[] = [];
afterEach(async () => {
  for (const s of open.splice(0)) await s.stop({ ended: true }).catch(() => undefined);
});

const base = { cursor: 7, kind: "msg" as const, id: ulid(), at: 1, relayed: true as const };
const from = (name: string, text: string): SpoolItem => ({ ...base, from: `${name}@box`, device: "d", rendered: frameForAgent({ from: `${name}@box`, deviceId: "A".repeat(22), id: base.id, at: 1, kind: "msg", text, relayed: true } as Parameters<typeof frameForAgent>[0]) });

describe("what a relayed item is", () => {
  it("groups by who relayed it, and reads the severity wim alerts wrote, of what still fires", () => {
    const level = (text: string) => arrivalOf(from("alerts", text));
    expect(level("- FIRING Disk (critical) job=x")).toEqual({ cursor: 7, group: "alert", level: "critical" });
    expect(level("- FIRING A (warning)\n  summary: (critical)\n- FIRING B (page)")).toMatchObject({ level: "critical" });
    expect(level("- FIRING Disk (a) (warn)")).toMatchObject({ level: "warning" });
    expect(level("- RESOLVED Disk (critical)")).toEqual({ cursor: 7, group: "alert" });
    expect(level("- FIRING Disk (odd)")).toEqual({ cursor: 7, group: "alert" });
    expect(level("[TRIGGERED] Sentry issue alert, rule r\n- T\n  level fatal, environment prod")).toMatchObject({ level: "critical" });
    expect(level("[WARNING] Sentry metric alert, rule r")).toMatchObject({ level: "warning" });
    expect(level("[RESOLVED] Sentry metric alert, rule r")).toEqual({ cursor: 7, group: "alert" });
    expect(arrivalOf(from("a-bot", "hello"))).toEqual({ cursor: 7, group: "other" });
  });

  it("takes a CI notice's own word that it failed, not a word in the frame around it", () => {
    const label = { via: "github" as const, repo: "o/failed", ref: "refs/heads/main" };
    const ci = (text: string): SpoolItem => ({ ...base, from: "ci", device: "", rendered: frameCiForAgent({ id: base.id, at: 1, text, label }) });
    expect(arrivalOf(ci("main PIPELINE FAILED"))).toEqual({ cursor: 7, group: "ci", level: "critical" });
    expect(arrivalOf(ci("deployed"))).toEqual({ cursor: 7, group: "ci" });
    expect(arrivalOf(from("ci", "pipeline 5 failed"))).toMatchObject({ group: "ci", level: "critical" });
    expect(arrivalOf({ ...ci("x"), rendered: "failed" })).toEqual({ cursor: 7, group: "ci" });
  });
});

describe("what waits in a session", () => {
  it("is the unread relayed items the person's trust covers, in the running session of the name", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const s = await openSession(devices[0]!, mesh, relay, { name: "oncall" });
    open.push(s);
    const alerts = await openSession(devices[1]!, mesh, relay, { name: "alerts" });
    open.push(alerts);
    const look = () => arrivalsFor(s.mesh, "oncall", FS, Date.now);
    expect(await look()).toEqual({ session: s.sid, items: [], held: 0 });
    expect(await arrivalsFor(s.mesh, "nobody", FS, Date.now)).toBeUndefined();
    // Relayed text from a device trusted for its own words only is held.
    await alerts.send("oncall@one", "- FIRING Held (critical)", { relayed: true });
    await expect.poll(async () => (await look())!.held).toBe(1);
    await setDevicePolicy(s.mesh, devices[1]!.device.id, "deliver-relayed");
    await expect.poll(async () => (await look())!.items.length, { timeout: 5000 }).toBe(1);
    await alerts.send("oncall@one", "- FIRING Disk (critical)", { relayed: true });
    await alerts.send("oncall@one", "a plain message");
    await spooled(s, (i) => i.rendered.includes("a plain message"));
    const got = (await look())!;
    // The held one was released with the trust; the plain message is no relayed item.
    expect(got).toMatchObject({ held: 0, items: [{ group: "alert", level: "critical" }, { group: "alert", level: "critical" }] });
    // One the cursor passed waits in the relayed box, and still counts; a signed CI notice too.
    const item = (await s.spool.unread()).find((i) => i.relayed === true)!;
    await fs.mkdir(s.spool.relayedDir, { recursive: true });
    await fs.writeFile(join(s.spool.relayedDir, itemName(900)), JSON.stringify({ ...item, cursor: 900, device: "" }));
    expect((await look())!.items.map((i) => i.group)).toEqual(["ci", "alert", "alert"]);
    // Not once the person withdrew the trust, or the breaker paused the device.
    await setDevicePolicy(s.mesh, devices[1]!.device.id, "hold");
    expect((await look())!.items.map((i) => i.group)).toEqual(["ci"]);
    await setDevicePolicy(s.mesh, devices[1]!.device.id, "deliver-relayed");
    await fs.writeFile(s.files.breakerPath, JSON.stringify({ pauses: [{ from: "alerts@two", peer: devices[1]!.device.id, rule: "peer", count: 1, limit: 1, minutes: 1, at: Date.now(), until: Date.now() + 60_000, auto: true, told: [] }], released: {}, lifts: [], counts: {}, wakes: {} }));
    expect((await look())!.items.map((i) => i.group)).toEqual(["ci"]);
    // A session that stopped gets none; one another process runs does.
    await s.stop();
    expect(await look()).toBeUndefined();
    await fs.writeFile(s.files.liveLock, String(LIVE_PID));
    expect(await look()).toMatchObject({ session: s.sid });
    await fs.rm(s.files.liveLock);
  }, 20_000);
});
