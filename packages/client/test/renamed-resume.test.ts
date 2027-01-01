// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// A client with no session key (a Codex or Antigravity panel) asks for the folder's default name
// again after a reload. The same-project rule takes back the one offline session of its kind that
// was renamed from that name in that directory, with its renamed address and queue, and tells the
// agent; with more than one it takes none and says which are stranded (issue #381).

import { promises as fs } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MeshSession, resumedLine, strandedLine } from "../src/client.ts";
import { WimMcp } from "../src/mcp.ts";
import { parseSessionState, SessionFiles } from "../src/session.ts";
import { FS, knowsPrekey, LIVE_PID, makeMesh, openSession, RelayHarness, scratch, sessionOpts, sleep, spooled, until, type TestDevice } from "./helpers.ts";

const open: Array<{ stop(): Promise<unknown> }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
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

/** Two offline Codex sessions from `cwd`, both renamed from `proj` (`rev-a`, then `rev-b`). */
async function twoRenamed(d: TestDevice, mesh: string, relay: RelayHarness, cwd: string): Promise<[MeshSession, MeshSession]> {
  // Both open at once (`b` from another process, as `proj-2`), or the second would take back the first.
  const a = await openSession(d, mesh, relay, { name: "proj", kind: "codex", cwd });
  const b = await openSession(d, mesh, relay, { name: "proj", kind: "codex", cwd, env: { ...FS, pid: LIVE_PID } });
  await a.rename("rev-a");
  await b.rename("rev-b");
  await a.stop();
  await b.stop();
  expect([a.state.origin, b.state.origin]).toEqual(["proj", "proj"]);
  return [a, b];
}

/** Whether a process (this one included) holds the session's liveness lock. */
async function locked(s: MeshSession): Promise<boolean> {
  const files = new SessionFiles(s.mesh, s.sid, FS);
  return (await files.holds()) || (await files.isLiveElsewhere());
}

/** Edits a stopped session's saved state, as an older client or a damaged file would have left it. */
async function edit(s: MeshSession, change: (state: Record<string, unknown>) => void): Promise<void> {
  const state = JSON.parse(await fs.readFile(s.files.statePath, "utf8")) as Record<string, unknown>;
  change(state);
  await fs.writeFile(s.files.statePath, JSON.stringify(state));
}

describe("a rename right after the connect", () => {
  it.each(["goes out first", "does not get done"] as const)("with its card still being made: the card %s, and the rename is asked for once", async (how) => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    let made!: () => void;
    const making = new Promise<boolean>((resolve) => (made = () => resolve(false)));
    const s = await live(devices[0]!, mesh, relay, { name: "proj", sharesWork: () => making, ...(how === "goes out first" ? {} : { answerMs: 200 }) });
    const from = relay.sentByClients.length;
    const sent = (): string[] => relay.sentByClients.slice(from).map((t) => (JSON.parse(t) as { t: string }).t).filter((t) => t === "card.set" || t === "rename");
    const renamed = s.rename("other");
    if (how === "goes out first") {
      await sleep(100);
      expect(sent()).toEqual([]);
      made();
    }
    expect(await renamed).toBe("other@one");
    // One that takes longer than an answer may holds up no rename.
    expect(sent()).toEqual(how === "goes out first" ? ["card.set", "rename"] : ["rename"]);
    made();
    if (how !== "goes out first") return;
    // The relay took it, so another device can send to this one at once, also when it stopped right away.
    await s.stop();
    const peer = await live(devices[1]!, mesh, relay, { name: "peer" });
    await until(() => knowsPrekey(peer, devices[0]!.device.id));
    expect((await peer.send("other@one", "waits for it")).results).toEqual([{ to: "other@one", status: "queued" }]);
  });
});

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

  it("an Antigravity session that opens first after a reload, with the default name's own session offline too", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const work = await scratch("proj");
    // A window reload stops every panel of the folder, the one that holds the default name too.
    const agy = await renamedAway(devices[0]!, mesh, relay, "antigravity", work, "agy-qa");
    const tab = await openSession(devices[0]!, mesh, relay, { name: "proj", kind: "claude-code", cwd: work });
    await tab.stop();
    const peer = await live(devices[1]!, mesh, relay, { name: "peer" });
    await until(async () => (await peer.listPeers()).filter((p) => ["agy-qa@one", "proj@one"].includes(p.address) && p.status === "offline").length === 2);
    await peer.send("agy-qa@one", "for the qa panel");
    await peer.send("proj@one", "for the tab");

    const back = await live(devices[0]!, mesh, relay, { name: "proj", kind: "antigravity", cwd: work });
    expect(back.sid).toBe(agy.sid);
    expect(back.address).toBe("agy-qa@one");
    await spooled(back, (i) => i.rendered.includes("for the qa panel"));
    // The tab comes back later, in its own process, to its own address and mail.
    const tabBack = await live(devices[0]!, mesh, relay, { name: "proj", kind: "claude-code", cwd: work, env: { ...FS, pid: LIVE_PID } });
    expect(tabBack.sid).toBe(tab.sid);
    expect(tabBack.address).toBe("proj@one");
    await spooled(tabBack, (i) => i.rendered.includes("for the tab"));
    expect((await back.spool.unread()).some((i) => i.rendered.includes("for the tab"))).toBe(false);
    expect((await tabBack.spool.unread()).some((i) => i.rendered.includes("for the qa panel"))).toBe(false);
  });

  it("a session never renamed, at the address it had, with the default name's own session offline too", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const work = await scratch("proj");
    const tab = await openSession(devices[0]!, mesh, relay, { name: "proj", kind: "claude-code", cwd: work, env: { ...FS, pid: LIVE_PID } });
    const old = await openSession(devices[0]!, mesh, relay, { name: "proj", kind: "codex", cwd: work });
    expect(old.address).toBe("proj-2@one");
    await old.stop();
    await tab.stop();
    const peer = await live(devices[1]!, mesh, relay, { name: "peer" });
    await until(async () => (await peer.listPeers()).filter((p) => p.status === "offline").length === 2);
    await peer.send("proj-2@one", "for the panel");
    await peer.send("proj@one", "for the tab");

    const back = await live(devices[0]!, mesh, relay, { name: "proj", kind: "codex", cwd: work });
    expect(back.sid).toBe(old.sid);
    expect(back.address).toBe("proj-2@one");
    await spooled(back, (i) => i.rendered.includes("for the panel"));
    expect((await back.spool.unread()).some((i) => i.rendered.includes("for the tab"))).toBe(false);
    expect(await locked(tab)).toBe(false);
  });

  it("a new address when only another kind has an offline session there", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const work = await scratch("proj");
    const tab = await openSession(devices[0]!, mesh, relay, { name: "proj", kind: "claude-code", cwd: work });
    await tab.stop();
    const peer = await live(devices[1]!, mesh, relay, { name: "peer" });
    await until(async () => (await peer.listPeers()).some((p) => p.address === "proj@one" && p.status === "offline"));
    await peer.send("proj@one", "for the tab");

    const fresh = await live(devices[0]!, mesh, relay, { name: "proj", kind: "codex", cwd: work });
    expect(fresh.sid).not.toBe(tab.sid);
    expect(fresh.address).toBe("proj-2@one");
    await spooled(fresh, (i) => i.kind === "notice" && i.rendered.includes("not proj@one"));
    expect((await fresh.spool.unread()).some((i) => i.rendered.includes("for the tab"))).toBe(false);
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

  describe("names a renamed session it did not take, in its first notice", () => {
    /** The notices of `s` that name sessions left behind. */
    const left = async (s: MeshSession): Promise<string[]> => (await s.spool.unread()).filter((i) => i.kind === "notice" && i.rendered.includes("take: true")).map((i) => i.rendered);

    it("when the default name's own session of its kind was offline too, and was taken back", async () => {
      const relay = new RelayHarness();
      const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
      const work = await scratch("proj");
      const peer = await live(devices[1]!, mesh, relay, { name: "peer" });
      const renamed = await openSession(devices[0]!, mesh, relay, { name: "proj", kind: "codex", cwd: work });
      await renamed.rename("review");
      await peer.send("review@one", "for the review panel");
      await until(async () => (await renamed.spool.unread()).some((i) => i.rendered.includes("for the review panel")));
      const plain = await openSession(devices[0]!, mesh, relay, { name: "proj", kind: "codex", cwd: work, env: { ...FS, pid: LIVE_PID } });
      expect(plain.address).toBe("proj@one");
      // The reload takes both offline.
      await renamed.stop();
      await plain.stop();

      const back = await live(devices[0]!, mesh, relay, { name: "proj", kind: "codex", cwd: work });
      expect(back.sid).toBe(plain.sid);
      await spooled(back, (i) => i.rendered.includes("take: true"));
      const [notice, ...more] = await left(back);
      expect(more).toEqual([]);
      expect(notice).toContain(strandedLine("proj@one", "proj", [{ address: "review@one", unread: 1 }], true));
      expect(notice).toContain("review@one (1 unread message here)");
      // Once for a process, also when it connects again.
      relay.dropAll();
      await until(() => back.link?.isOpen === true);
      await back.stop();
      expect(await left(back)).toHaveLength(1);
    });

    it("when the old process still held it as this one started, and let go of it before the relay answered", async () => {
      const relay = new RelayHarness();
      const { mesh, devices } = await makeMesh(relay, ["one"]);
      const work = await scratch("proj");
      const old = await openSession(devices[0]!, mesh, relay, { name: "proj", kind: "antigravity", cwd: work, env: { ...FS, pid: LIVE_PID } });
      await old.rename("agy-qa");
      const fresh = await MeshSession.open(sessionOpts(devices[0]!, mesh, relay, { name: "proj", kind: "antigravity", cwd: work }));
      open.push(fresh);
      expect(fresh.sid).not.toBe(old.sid);
      await old.stop();
      fresh.start();
      const told = await spooled(fresh, (i) => i.rendered.includes("take: true"));
      // Nothing is unread here, but the relay keeps mail for it.
      expect(told.rendered).toContain(strandedLine("proj@one", "proj", [{ address: "agy-qa@one", unread: 0 }]));
      expect(told.rendered).toContain("this session's address is proj@one, a new session");
    });

    it("none of two that the relay forgot, with nothing unread", async () => {
      const relay = new RelayHarness();
      const { mesh, devices } = await makeMesh(relay, ["one"]);
      const work = await scratch("proj");
      for (const s of await twoRenamed(devices[0]!, mesh, relay, work)) {
        // As for a session the relay forgot after a day: it lists it no more.
        const again = await openSession(devices[0]!, mesh, relay, { name: s.state.name, kind: "codex", take: true });
        await again.stop({ ended: true });
        await edit(s, (state) => delete state["ended"]);
      }
      const fresh = await live(devices[0]!, mesh, relay, { name: "proj", kind: "codex", cwd: work });
      await fresh.stop();
      expect(await left(fresh)).toEqual([]);
    });

    it.each(["ended", "came back"])("not one that %s while it was looked at", async (how) => {
      const relay = new RelayHarness();
      const { mesh, devices } = await makeMesh(relay, ["one"]);
      const work = await scratch("proj");
      const old = await openSession(devices[0]!, mesh, relay, { name: "proj", kind: "codex", cwd: work, env: { ...FS, pid: LIVE_PID } });
      open.push(old);
      await old.rename("review");
      const fresh = await MeshSession.open(sessionOpts(devices[0]!, mesh, relay, { name: "proj", kind: "codex", cwd: work }));
      open.push(fresh);
      if (how === "came back") await old.stop();
      const elsewhere = SessionFiles.prototype.isLiveElsewhere;
      let looks = 0;
      vi.spyOn(SessionFiles.prototype, "isLiveElsewhere").mockImplementation(async function (this: SessionFiles) {
        if (this.sid !== old.sid) return elsewhere.call(this);
        looks++;
        // Its process writes its last state, then lets go of the lock.
        if (how === "ended" && looks === 1) await old.stop({ ended: true });
        const now = await elsewhere.call(this);
        // Another panel takes it once it was seen to be free.
        if (how === "came back" && looks === 1) await fs.writeFile(this.liveLock, String(LIVE_PID));
        return now;
      });
      fresh.start();
      await fresh.ready(5000);
      await fresh.stop();
      expect(looks).toBeGreaterThan(0);
      expect(await left(fresh)).toEqual([]);
    });

    it("and connects and stops though a read of them never ends", async () => {
      const relay = new RelayHarness();
      const { mesh, devices } = await makeMesh(relay, ["one"]);
      const work = await scratch("proj");
      const old = await openSession(devices[0]!, mesh, relay, { name: "proj", kind: "codex", cwd: work, env: { ...FS, pid: LIVE_PID } });
      await old.rename("review");
      const logs: string[] = [];
      const fresh = await MeshSession.open(sessionOpts(devices[0]!, mesh, relay, { name: "proj", kind: "codex", cwd: work, log: (l) => void logs.push(l) }));
      open.push(fresh);
      await old.stop();
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      const load = SessionFiles.prototype.load;
      vi.spyOn(SessionFiles.prototype, "load").mockImplementation(async function (this: SessionFiles) {
        if (this.sid === old.sid) await held;
        return load.call(this);
      });
      try {
        fresh.start();
        await fresh.ready(10_000);
        expect(logs.filter((l) => l.startsWith("wim: renamed sessions"))).toEqual(["wim: renamed sessions not looked for: it took too long"]);
        await fresh.stop();
      } finally {
        release();
      }
      // What the read gives in the end is not used any more, and says nothing.
      await new Promise((resolve) => setImmediate(resolve));
      expect(await left(fresh)).toEqual([]);
      expect(logs.filter((l) => l.startsWith("wim: renamed sessions"))).toHaveLength(1);
    }, 20_000);

    it("but not one that is live, or that nobody can write to any more and that holds nothing", async () => {
      const relay = new RelayHarness();
      const { mesh, devices } = await makeMesh(relay, ["one"]);
      const work = await scratch("proj");
      const gone = await openSession(devices[0]!, mesh, relay, { name: "proj", kind: "codex", cwd: work });
      await gone.rename("long-ago");
      const busy = await live(devices[0]!, mesh, relay, { name: "proj", kind: "codex", cwd: work, env: { ...FS, pid: LIVE_PID } });
      await busy.rename("in-use");
      const plain = await openSession(devices[0]!, mesh, relay, { name: "proj", kind: "codex", cwd: work, env: { ...FS, pid: LIVE_PID } });
      // As for a session the relay forgot after a day: it lists it no more.
      await gone.stop({ ended: true });
      await edit(gone, (s) => delete s["ended"]);
      await plain.stop();
      const back = await live(devices[0]!, mesh, relay, { name: "proj", kind: "codex", cwd: work });
      expect(back.sid).toBe(plain.sid);
      await back.stop();
      expect(await left(back)).toEqual([]);
    });

    it("and goes on when the sessions cannot be read", async () => {
      const relay = new RelayHarness();
      const { mesh, devices } = await makeMesh(relay, ["one"]);
      const work = await scratch("proj");
      const renamed = await renamedAway(devices[0]!, mesh, relay, "codex", work, "review");
      const plain = await openSession(devices[0]!, mesh, relay, { name: "other", kind: "codex", cwd: work });
      await plain.stop();
      await edit(plain, (s) => Object.assign(s, { name: "proj", asked: "proj" }));
      const logs: string[] = [];
      const back = await MeshSession.open(sessionOpts(devices[0]!, mesh, relay, { name: "proj", kind: "codex", cwd: work, log: (l) => void logs.push(l) }));
      open.push(back);
      expect(back.sid).toBe(plain.sid);
      const load = SessionFiles.prototype.load;
      vi.spyOn(SessionFiles.prototype, "load").mockImplementation(async function (this: SessionFiles) {
        if (this.sid === renamed.sid) throw new Error("too many open files");
        return load.call(this);
      });
      back.start();
      await back.ready(5000);
      expect(logs).toContain("wim: renamed sessions not looked for: too many open files");
      expect(await left(back)).toEqual([]);
    });
  });

  it("counts in the singular", () => {
    expect(strandedLine("p@d", "p", [{ address: "x@d", unread: 1 }, { address: "y@d", unread: 0 }], true)).toContain("2 offline sessions from this working directory were renamed from p: x@d (1 unread message here), y@d (0 unread messages here).");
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
    const base = { v: 1, sid: "01J0000000000000000000000A", name: "a", kind: "codex", resume: "x", rooms: [], seq: 0 };
    expect(parseSessionState({ ...base, origin: "proj" })?.origin).toBe("proj");
    expect(parseSessionState({ ...base, origin: "Not A Name" })?.origin).toBeUndefined();
    expect(parseSessionState({ ...base, origin: 7 })).not.toHaveProperty("origin");
  });

  it("is not used by a keyed open: its key proves which session it had", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one"]);
    const work = await scratch("proj");
    const old = await renamedAway(devices[0]!, mesh, relay, "codex", work, "codex-review");
    const keyed = await live(devices[0]!, mesh, relay, { name: "proj", kind: "codex", cwd: work, sessionKey: "key:new" });
    expect(keyed.sid).not.toBe(old.sid);
    expect(keyed.resumedFrom).toBeUndefined();
    expect(await locked(old)).toBe(false);
  });

  it("two panels reloading at once take neither of a pair", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one"]);
    const work = await scratch("proj");
    const [a, b] = await twoRenamed(devices[0]!, mesh, relay, work);
    // The first scan waits, holding `b` (the newest), for the other to reach a claim: without the
    // lock it does, finds `b` held, takes `a`, and each scan sees one candidate. With it, the wait
    // runs out.
    const claim = SessionFiles.prototype.claim;
    let paused = false;
    let other = 0;
    vi.spyOn(SessionFiles.prototype, "claim").mockImplementation(async function (this: SessionFiles) {
      if (this.sid === a.sid) other++;
      const got = await claim.call(this);
      if (this.sid === b.sid && !paused) {
        paused = true;
        await until(() => other > 0, 300).catch(() => undefined);
      }
      return got;
    });
    // Two processes: within one, a liveness lock this process holds is its own to claim again.
    const both = await Promise.all([FS, { ...FS, pid: LIVE_PID }].map((env) => MeshSession.open(sessionOpts(devices[0]!, mesh, relay, { name: "proj", kind: "codex", cwd: work, env }))));
    open.push(...both);
    for (const s of both) {
      expect([a.sid, b.sid]).not.toContain(s.sid);
      expect(s.resumedFrom).toBeUndefined();
    }
    expect(await locked(a)).toBe(false);
    expect(await locked(b)).toBe(false);
  });

  it("reads a candidate again once its lock is taken, and passes over one that ended meanwhile", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one"]);
    const work = await scratch("proj");
    const [a, b] = await twoRenamed(devices[0]!, mesh, relay, work);
    // `b`'s holder stops for good just before the claim: its last write lands after the first read.
    const claim = SessionFiles.prototype.claim;
    vi.spyOn(SessionFiles.prototype, "claim").mockImplementation(async function (this: SessionFiles) {
      if (this.sid === b.sid) await edit(b, (st) => (st["ended"] = true));
      return claim.call(this);
    });
    const back = await live(devices[0]!, mesh, relay, { name: "proj", kind: "codex", cwd: work });
    expect(back.sid).toBe(a.sid);
    expect(back.address).toBe("rev-a@one");
    expect(await locked(b)).toBe(false);
  });

  it("gives back the locks it took when the scan fails part way", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one"]);
    const work = await scratch("proj");
    const [a, b] = await twoRenamed(devices[0]!, mesh, relay, work);
    // Newest first: `b` is claimed, then the lock of `a` cannot be made.
    const claim = SessionFiles.prototype.claim;
    vi.spyOn(SessionFiles.prototype, "claim").mockImplementation(async function (this: SessionFiles) {
      if (this.sid === a.sid) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
      return claim.call(this);
    });
    await expect(MeshSession.open(sessionOpts(devices[0]!, mesh, relay, { name: "proj", kind: "codex", cwd: work }))).rejects.toThrow(/EACCES/);
    expect(await locked(b)).toBe(false);
  });

  it("gives back the lock of a candidate whose second read fails", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one"]);
    const work = await scratch("proj");
    const [, b] = await twoRenamed(devices[0]!, mesh, relay, work);
    // Newest first: `b` is claimed, then the read under its lock fails.
    const claim = SessionFiles.prototype.claim;
    const look = SessionFiles.prototype.look;
    let claimed = false;
    vi.spyOn(SessionFiles.prototype, "claim").mockImplementation(async function (this: SessionFiles) {
      const got = await claim.call(this);
      if (this.sid === b.sid) claimed = got;
      return got;
    });
    vi.spyOn(SessionFiles.prototype, "look").mockImplementation(async function (this: SessionFiles) {
      if (this.sid === b.sid && claimed) throw Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" });
      return look.call(this);
    });
    await expect(MeshSession.open(sessionOpts(devices[0]!, mesh, relay, { name: "proj", kind: "codex", cwd: work }))).rejects.toThrow(/EIO/);
    expect(claimed).toBe(true);
    expect(await locked(b)).toBe(false);
  });

  it("does not write the stranded notice again when it failed after the spool took it", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one"]);
    const work = await scratch("proj");
    await twoRenamed(devices[0]!, mesh, relay, work);
    const notice = MeshSession.prototype.notice;
    let failed = false;
    vi.spyOn(MeshSession.prototype, "notice").mockImplementation(async function (this: MeshSession, ...args: Parameters<MeshSession["notice"]>) {
      await notice.apply(this, args);
      if (!failed && args[1].includes("resumed none")) {
        failed = true;
        throw new Error("EIO: i/o error, write");
      }
    });
    const logs: string[] = [];
    const fresh = await live(devices[0]!, mesh, relay, { name: "proj", kind: "codex", cwd: work, log: (l) => void logs.push(l) });
    await until(() => logs.includes("wim: notice: EIO: i/o error, write"));
    const again = new Promise((resolve) => fresh.once("ready", resolve));
    relay.dropAll();
    await again;
    // After any notice the reconnect began: the spool takes notices in order.
    await fresh.notice(fresh.address, "marker");
    expect((await fresh.spool.unread()).filter((i) => i.rendered.includes("resumed none"))).toHaveLength(1);
  });

  it("a stop waits for the stranded notice under way", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one"]);
    const work = await scratch("proj");
    await twoRenamed(devices[0]!, mesh, relay, work);
    const notice = MeshSession.prototype.notice;
    let begun = false;
    let go!: () => void;
    const gate = new Promise<void>((resolve) => (go = resolve));
    vi.spyOn(MeshSession.prototype, "notice").mockImplementation(async function (this: MeshSession, ...args: Parameters<MeshSession["notice"]>) {
      if (args[1].includes("resumed none")) {
        begun = true;
        await gate;
      }
      return notice.apply(this, args);
    });
    const fresh = await openSession(devices[0]!, mesh, relay, { name: "proj", kind: "codex", cwd: work });
    await until(() => begun);
    let stopped = false;
    const stop = fresh.stop().then(() => void (stopped = true));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(stopped).toBe(false);
    go();
    await stop;
    expect((await fresh.spool.unread()).filter((i) => i.rendered.includes("resumed none"))).toHaveLength(1);
  });

  it("names the stranded sessions before a name-N line, and writes that notice again when it failed", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one"]);
    const work = await scratch("proj");
    await twoRenamed(devices[0]!, mesh, relay, work);
    await live(devices[0]!, mesh, relay, { name: "proj", kind: "cli", cwd: work, env: { ...FS, pid: LIVE_PID } });
    const notice = MeshSession.prototype.notice;
    let failed = false;
    vi.spyOn(MeshSession.prototype, "notice").mockImplementation(async function (this: MeshSession, ...args: Parameters<MeshSession["notice"]>) {
      if (!failed && args[1].includes("resumed none")) {
        failed = true;
        throw new Error("ENOSPC: no space left on device");
      }
      return notice.apply(this, args);
    });
    const logs: string[] = [];
    const fresh = await live(devices[0]!, mesh, relay, { name: "proj", kind: "codex", cwd: work, log: (l) => void logs.push(l) });
    expect(fresh.address).toBe("proj-2@one");
    await until(() => logs.includes("wim: notice: ENOSPC: no space left on device"));
    await spooled(fresh, (i) => i.rendered.includes("not proj@one"));
    expect((await fresh.spool.unread()).some((i) => i.rendered.includes("resumed none"))).toBe(false);
    relay.dropAll();
    const told = await spooled(fresh, (i) => i.rendered.includes("resumed none"));
    expect(told.rendered).toContain("this session's address is proj-2@one, a new session");

    // A notice written the first time comes before the name-N line.
    vi.restoreAllMocks();
    await fresh.stop({ ended: true });
    const next = await live(devices[0]!, mesh, relay, { name: "proj", kind: "codex", cwd: work });
    expect(next.address).toBe("proj-2@one");
    await spooled(next, (i) => i.rendered.includes("not proj@one"));
    const notices = (await next.spool.unread()).filter((i) => i.kind === "notice").map((i) => i.rendered);
    expect(notices.findIndex((r) => r.includes("resumed none"))).toBeLessThan(notices.findIndex((r) => r.includes("not proj@one")));
    expect(notices.findIndex((r) => r.includes("resumed none"))).toBeGreaterThanOrEqual(0);
  });

  it("the inbox tool names the address, and says when the relay has not confirmed it yet", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one"]);
    relay.down = true;
    const server = new WimMcp({ session: sessionOpts(devices[0]!, mesh, relay, { name: "proj", kind: "codex" }), channel: false, internalTools: false, version: "t" });
    open.push({ stop: () => server.close() });
    await server.start();
    const answer = await server.call("inbox", {}, undefined, async () => undefined);
    expect(answer.content[0]).toMatchObject({ text: "No unread items for proj@one (not confirmed: this session has not reached the relay yet, which may give it another name)." });
  });

  it("the inbox tool names an address the relay gave as confirmed while the session is offline", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one"]);
    const work = await scratch("proj");
    const old = await openSession(devices[0]!, mesh, relay, { name: "proj", kind: "codex", cwd: work });
    await old.stop();
    relay.down = true;
    // The same-project rule gives it back, with the address the relay gave it.
    const server = new WimMcp({ session: sessionOpts(devices[0]!, mesh, relay, { name: "proj", kind: "codex", cwd: work }), channel: false, internalTools: false, version: "t" });
    open.push({ stop: () => server.close() });
    await server.start();
    const answer = await server.call("inbox", {}, undefined, async () => undefined);
    expect(answer.content[0]).toMatchObject({ text: "No unread items for proj@one." });
  });
});
