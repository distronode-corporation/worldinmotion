// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// A client with no session key (a Codex or Antigravity panel) asks for the folder's default name
// again after a reload. The same-project rule takes back the one offline session of its kind that
// was renamed from that name in that directory, with its renamed address and queue, and tells the
// agent; with more than one it takes none and says which are stranded (issue #381).

import { promises as fs } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MeshSession, resumedLine, strandedLine } from "../src/client.ts";
import { parseSessionState } from "../src/session.ts";
import { FS, LIVE_PID, makeMesh, openSession, RelayHarness, scratch, sessionOpts, spooled, until, type TestDevice } from "./helpers.ts";

const open: Array<{ stop(): Promise<unknown> }> = [];
afterEach(async () => {
  for (const s of open.splice(0).reverse()) await s.stop().catch(() => undefined);
});

/** Opens, starts and connects a session, stopped after the test. */
async function live(d: TestDevice, mesh: string, relay: RelayHarness, extra: Parameters<typeof sessionOpts>[3] = {}): Promise<MeshSession> {
  const s = await openSession(d, mesh, relay, extra);
  open.push(s);
  return s;
}

/** A session opened under the folder default `proj` in `cwd`, renamed to `to`, and stopped. */
async function renamedAway(d: TestDevice, mesh: string, relay: RelayHarness, kind: string, cwd: string, to: string): Promise<MeshSession> {
  const s = await openSession(d, mesh, relay, { name: "proj", kind, cwd });
  await s.rename(to);
  await s.stop();
  return s;
}

/** Edits a stopped session's saved state, as an older client or a damaged file would have left it. */
async function edit(s: MeshSession, change: (state: Record<string, unknown>) => void): Promise<void> {
  const state = JSON.parse(await fs.readFile(s.files.statePath, "utf8")) as Record<string, unknown>;
  change(state);
  await fs.writeFile(s.files.statePath, JSON.stringify(state));
}

describe("a reloaded panel takes back the session it renamed", () => {
  it("a Codex session: its renamed address, queue, rooms and lease, and one notice that counts them", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const work = await scratch("proj");
    const old = await openSession(devices[0]!, mesh, relay, { name: "proj", kind: "codex", cwd: work });
    expect(await old.rename("codex-review")).toBe("codex-review@one");
    expect(old.state).toMatchObject({ name: "codex-review", asked: "codex-review", origin: "proj" });
    await old.joinRoom("#review");
    const lease = await old.acquireLease("role:review", 600_000, false);
    await old.stop();
    const peer = await live(devices[1]!, mesh, relay, { name: "peer" });
    await until(async () => (await peer.listPeers()).some((p) => p.address === "codex-review@one" && p.status === "offline"));
    expect((await peer.send("codex-review@one", "queued while reloading")).results).toEqual([{ to: "codex-review@one", status: "queued" }]);

    const back = await live(devices[0]!, mesh, relay, { name: "proj", kind: "codex", cwd: work });
    expect(back.sid).toBe(old.sid);
    expect(back.address).toBe("codex-review@one");
    expect(back.resumedFrom).toBe("proj");
    expect(back.takenOver).toBe(false);
    expect(back.state).toMatchObject({ name: "codex-review", asked: "codex-review", origin: "proj" });
    expect(Object.values(back.state.leases)).toEqual([lease.token]);
    await spooled(back, (i) => i.rendered.includes("queued while reloading"));
    const notice = await spooled(back, (i) => i.kind === "notice" && i.rendered.includes("resumed"));
    expect(notice.rendered).toContain(resumedLine("codex-review@one", "proj", { unread: 1, held: 0, leases: 1 }));
    // Only that notice: no inherited-leases line, and no name-N line.
    expect((await back.spool.unread()).filter((i) => i.kind === "notice")).toHaveLength(1);
    expect((await peer.listPeers()).find((p) => p.address === "codex-review@one")).toMatchObject({ sid: old.sid, rooms: ["#review"] });
    expect((await back.renewLease("role:review", 600_000)).status).toBe("renewed");
    // A second rename keeps the first name the session had.
    await back.rename("codex-review-2");
    expect(back.state.origin).toBe("proj");
  });

  it("an Antigravity session, while a live Codex session in that directory holds the default name", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const work = await scratch("proj");
    const old = await renamedAway(devices[0]!, mesh, relay, "antigravity", work, "agy-qa");
    // A Codex panel of this folder holds `proj` now, from a live process.
    const holder = await live(devices[0]!, mesh, relay, { name: "proj", kind: "codex", cwd: work, env: { ...FS, pid: LIVE_PID } });
    expect(holder.address).toBe("proj@one");
    const peer = await live(devices[1]!, mesh, relay, { name: "peer" });
    await until(async () => (await peer.listPeers()).some((p) => p.address === "agy-qa@one" && p.status === "offline"));
    await peer.send("agy-qa@one", "for the qa panel");

    const back = await live(devices[0]!, mesh, relay, { name: "proj", kind: "antigravity", cwd: work });
    expect(back.sid).toBe(old.sid);
    expect(back.address).toBe("agy-qa@one");
    await spooled(back, (i) => i.rendered.includes("for the qa panel"));
    const notice = await spooled(back, (i) => i.kind === "notice" && i.rendered.includes("resumed"));
    expect(notice.rendered).toContain(resumedLine("agy-qa@one", "proj", { unread: 1, held: 0, leases: 0 }));
  });

  it("takes none of two that match, gives their locks back, and names both with their unread messages", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const work = await scratch("proj");
    const peer = await live(devices[1]!, mesh, relay, { name: "peer" });
    const a = await openSession(devices[0]!, mesh, relay, { name: "proj", kind: "codex", cwd: work });
    // Another panel at once, in another process: `proj-2`, which asked for `proj`, so `proj` is
    // its first name too.
    const b = await openSession(devices[0]!, mesh, relay, { name: "proj", kind: "codex", cwd: work, env: { ...FS, pid: LIVE_PID } });
    expect(b.address).toBe("proj-2@one");
    await a.rename("rev-a");
    await b.rename("rev-b");
    expect(b.state.origin).toBe("proj");
    await peer.send("rev-a@one", "one for a");
    await peer.send("rev-a@one", "two for a");
    await until(async () => (await a.spool.unread()).filter((i) => i.kind !== "notice").length === 2);
    await a.stop();
    await b.stop();
    // A state file without the address the relay gave (one hand-edited, say) is named by its name.
    await edit(b, (s) => delete s["address"]);

    const fresh = await live(devices[0]!, mesh, relay, { name: "proj", kind: "codex", cwd: work });
    expect([a.sid, b.sid]).not.toContain(fresh.sid);
    expect(fresh.address).toBe("proj@one");
    expect(fresh.resumedFrom).toBeUndefined();
    const notice = await spooled(fresh, (i) => i.kind === "notice" && i.rendered.includes("resumed none"));
    // Newest first, as the sessions are listed.
    expect(notice.rendered).toContain(strandedLine("proj@one", "proj", [{ address: "rev-b@one", unread: 0 }, { address: "rev-a@one", unread: 2 }]));
    expect(notice.rendered).toContain("rev-a@one (2 unread messages here)");
    expect(notice.rendered).toContain("call rename with that name and take: true");
    // Told once, even after a reconnect.
    relay.dropAll();
    await until(() => fresh.link?.isOpen === true);
    expect((await fresh.spool.unread()).filter((i) => i.rendered.includes("resumed none"))).toHaveLength(1);
    // Their locks were given back: either can still be taken.
    expect(await a.files.isLiveElsewhere()).toBe(false);
    expect(await b.files.isLiveElsewhere()).toBe(false);
    const taken = await live(devices[0]!, mesh, relay, { name: "rev-a", kind: "codex", take: true });
    expect(taken.sid).toBe(a.sid);
    // A claim keeps the first name.
    expect(taken.state.origin).toBe("proj");
  });

  it("counts in the singular", () => {
    expect(strandedLine("p@d", "p", [{ address: "x@d", unread: 1 }])).toContain("x@d (1 unread message here)");
  });

  it("never takes a renamed session a live process holds, here or in another process", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one"]);
    const work = await scratch("proj");
    // Live in another process.
    const there = await live(devices[0]!, mesh, relay, { name: "proj", kind: "codex", cwd: work, env: { ...FS, pid: LIVE_PID } });
    await there.rename("codex-there");
    // Live in this one.
    const here = await live(devices[0]!, mesh, relay, { name: "proj", kind: "codex", cwd: work });
    await here.rename("codex-here");
    const fresh = await live(devices[0]!, mesh, relay, { name: "proj", kind: "codex", cwd: work });
    expect([there.sid, here.sid]).not.toContain(fresh.sid);
    expect(fresh.address).toBe("proj@one");
    expect(fresh.resumedFrom).toBeUndefined();
    // Neither lock moved, and nothing is named as stranded: both are live.
    expect(await here.files.holds()).toBe(true);
    expect(await there.files.holds()).toBe(true);
    await fresh.notice(fresh.address, "marker");
    expect((await fresh.spool.unread()).some((i) => i.rendered.includes("resumed none"))).toBe(false);
  });

  it("does not take one of another kind, from another directory, ended, or renamed before origin was kept", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one"]);
    const work = await scratch("proj");
    const other = await scratch("other");
    const codex = await renamedAway(devices[0]!, mesh, relay, "codex", work, "codex-review");
    // A session directory whose state cannot be read is passed over.
    const junk = join(codex.mesh.sessionsDir, "01J00000000000000000000000");
    await fs.mkdir(junk, { recursive: true });
    await fs.writeFile(join(junk, "session.json"), "{}");
    const agy = await live(devices[0]!, mesh, relay, { name: "proj", kind: "antigravity", cwd: work });
    expect(agy.sid).not.toBe(codex.sid);
    expect(agy.address).toBe("proj@one");
    await agy.stop({ ended: true });
    const elsewhere = await live(devices[0]!, mesh, relay, { name: "proj", kind: "codex", cwd: other });
    expect(elsewhere.sid).not.toBe(codex.sid);
    await elsewhere.stop({ ended: true });
    // Ended: a tombstone, never taken back.
    const ended = await openSession(devices[0]!, mesh, relay, { name: "proj", kind: "cli", cwd: work });
    await ended.rename("cli-done");
    await ended.stop({ ended: true });
    const cli = await live(devices[0]!, mesh, relay, { name: "proj", kind: "cli", cwd: work });
    expect(cli.sid).not.toBe(ended.sid);
    await cli.stop({ ended: true });
    // Legacy: renamed by a client that kept no `origin`, so a new session, as before.
    await edit(codex, (s) => delete s["origin"]);
    const legacy = await live(devices[0]!, mesh, relay, { name: "proj", kind: "codex", cwd: work });
    expect(legacy.sid).not.toBe(codex.sid);
    expect(legacy.address).toBe("proj@one");
    expect(legacy.resumedFrom).toBeUndefined();
  });

  it("parses `origin` only when it is a name", () => {
    const base = { v: 1, sid: "01J0000000000000000000000A", name: "a", kind: "codex", resume: "x" };
    expect(parseSessionState({ ...base, origin: "proj" })?.origin).toBe("proj");
    expect(parseSessionState({ ...base, origin: "Not A Name" })?.origin).toBeUndefined();
    expect(parseSessionState({ ...base, origin: 7 })).not.toHaveProperty("origin");
  });
});
