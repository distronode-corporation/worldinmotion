// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// Every way to take an earlier session back goes by the state read once its lock is held. A process
// that had the session a moment before can have sent one more message, or ended it, since any earlier
// read: a message number used twice makes the receiver drop the second message.

import { promises as fs } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MeshSession, type SessionOptions } from "../src/client.ts";
import { MeshFiles } from "../src/mesh.ts";
import { SessionFiles, SessionKeys } from "../src/session.ts";
import { FS, LIVE_PID, makeMesh, openSession, RelayHarness, sessionOpts, until } from "./helpers.ts";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

/** How each way finds a session that was made with `made`, renamed when `renamed` is given. */
const WAYS: Record<string, { made: Partial<SessionOptions>; renamed?: string; back: Partial<SessionOptions> }> = {
  key: { made: { name: "one-key", sessionKey: "k" }, back: { name: "one-key", sessionKey: "k" } },
  folder: { made: { name: "proj", cwd: "/work" }, back: { name: "proj", cwd: "/work" } },
  renamed: { made: { name: "proj", kind: "codex", cwd: "/work" }, renamed: "rev", back: { name: "proj", kind: "codex", cwd: "/work" } },
  claim: { made: { name: "role" }, back: { name: "role", take: true } },
};

async function world(way: string) {
  const relay = new RelayHarness();
  const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
  const [one, two] = devices as [(typeof devices)[0], (typeof devices)[0]];
  const peer = await openSession(two, mesh, relay, { name: "peer" });
  cleanup.push(() => peer.stop());
  const { made, renamed, back } = WAYS[way]!;
  const old = await openSession(one, mesh, relay, made);
  if (renamed !== undefined) await old.rename(renamed);
  await old.send("peer@two", "FIRST");
  await old.stop();
  const open = async (): Promise<MeshSession> => {
    const s = await MeshSession.open({ ...sessionOpts(one, mesh, relay, back), ...back });
    cleanup.push(() => s.stop());
    return s;
  };
  /** Runs `act` once, after the session was found and before its lock is taken. */
  const before = (act: () => Promise<unknown>): void => {
    const claim = SessionFiles.prototype.claim;
    let once = false;
    vi.spyOn(SessionFiles.prototype, "claim").mockImplementation(async function (this: SessionFiles) {
      if (this.sid === old.sid && !once) {
        once = true;
        await act();
      }
      return claim.call(this);
    });
  };
  return { relay, mesh, one, peer, old, open, before };
}

describe.each(Object.keys(WAYS))("a session taken back by its %s", (way) => {
  it("goes on from the last message its former holder sent", async () => {
    const w = await world(way);
    w.before(async () => {
      const other = (await MeshSession.reopen({ ...sessionOpts(w.one, w.mesh, w.relay, { kind: w.old.state.kind }), env: { ...FS, pid: LIVE_PID } }, w.old.sid))!;
      other.start();
      await other.ready(5000);
      await other.send("peer@two", "FROM THE OTHER");
      await other.stop();
      // Kept as that process had it: the session still belongs to this way in.
      await other.files.save({ ...(await other.files.load())!, asked: w.old.state.asked });
    });
    const s = await w.open();
    expect(s.sid).toBe(w.old.sid);
    s.start();
    await s.ready(5000);
    expect((await s.send("peer@two", "FROM THIS ONE")).results[0]!.status).toBe("routed");
    const texts = async () => JSON.stringify(await w.peer.spool.unread());
    await until(async () => (await texts()).includes("FROM THIS ONE"), 5000, "the next message");
    expect(await texts()).toContain("FROM THE OTHER");
  }, 30_000);

  it("is left alone when it ended meanwhile, and an unreadable state opens nothing; neither keeps its lock", async () => {
    const w = await world(way);
    const state = (await w.old.files.load())!;
    w.before(() => fs.writeFile(w.old.files.statePath, "{"));
    await expect(w.open()).rejects.toThrow("not valid JSON");
    vi.restoreAllMocks();
    expect(await w.old.files.holds()).toBe(false);
    await w.old.files.save(state);
    w.before(() => w.old.files.save({ ...state, ended: true }));
    if (way === "claim") await expect(w.open()).rejects.toThrow("cannot take role@one");
    else expect((await w.open()).sid).not.toBe(w.old.sid);
    expect(await w.old.files.holds()).toBe(false);
    expect((await w.old.files.load())!.ended).toBe(true);
  }, 30_000);
});

describe("a session whose key is known", () => {
  it("is made again only when its state file is gone, not when that holds something else", async () => {
    const w = await world("key");
    await fs.writeFile(w.old.files.statePath, '{"v":2}');
    await expect(w.open()).rejects.toThrow("not a session state this version can read");
    expect(await w.old.files.holds()).toBe(false);
    expect(await fs.readFile(w.old.files.statePath, "utf8")).toBe('{"v":2}');
    await fs.rm(w.old.files.statePath);
    expect((await w.open()).sid).toBe(w.old.sid);
  }, 30_000);

  it("is asked for again when it ended just after it was found", async () => {
    const w = await world("key");
    w.before(async () => w.old.files.save({ ...(await w.old.files.load())!, ended: true }));
    const o = { ...sessionOpts(w.one, w.mesh, w.relay, { name: "one-key" }), sessionKey: "k", keyOnly: true };
    await expect(MeshSession.open(o)).rejects.toMatchObject({ code: "key_live" });
    const s = await MeshSession.open(o);
    cleanup.push(() => s.stop());
    expect(s.sid).not.toBe(w.old.sid);
    expect((await new SessionKeys(new MeshFiles(w.one.home.meshDir(w.mesh), FS), FS, Date.now).lookup("k"))!.sid).toBe(s.sid);
  }, 30_000);
});

describe("a session this process runs", () => {
  it.each(Object.keys(WAYS))("is not taken a second time by its %s, and keeps its lock", async (way) => {
    const w = await world(way);
    const first = await w.open();
    expect(first.sid).toBe(w.old.sid);
    const o = sessionOpts(w.one, w.mesh, w.relay, { name: first.state.name, kind: first.state.kind });
    expect(await MeshSession.reopen(o, first.sid)).toBeUndefined();
    if (way === "claim") await expect(w.open()).rejects.toThrow("cannot take role@one");
    else {
      const second = await w.open();
      expect(second.sid).not.toBe(first.sid);
      await second.stop();
    }
    expect(await first.files.holds()).toBe(true);
    // Another process sees it held still.
    expect(await new SessionFiles(first.mesh, first.sid, { ...FS, pid: LIVE_PID }).claim()).toBe(false);
    await first.stop();
    expect((await MeshSession.reopen(o, first.sid).then(async (s) => (await s?.stop(), s)))?.sid).toBe(first.sid);
  }, 30_000);

  it("is given up once: a second release takes the lock from nobody", async () => {
    const w = await world("key");
    const [one, other] = [1, 2].map(() => new SessionFiles(w.old.mesh, w.old.sid, FS)) as [SessionFiles, SessionFiles];
    // Two at once: one of them has it.
    expect((await Promise.all([one.claim(), other.claim()])).sort()).toEqual([false, true]);
    await one.release();
    expect(await one.holds()).toBe(false);
    const elsewhere = new SessionFiles(w.old.mesh, w.old.sid, { ...FS, pid: LIVE_PID });
    expect(await elsewhere.claim()).toBe(true);
    await one.release();
    expect(await elsewhere.holds()).toBe(true);
    await elsewhere.release();
  }, 30_000);

  it("is another one than a dead process of the same pid left: that lock is taken over", async () => {
    const w = await world("renamed");
    await fs.writeFile(w.old.files.liveLock, String(FS.pid));
    expect(await w.old.files.holds()).toBe(false);
    expect((await w.open()).sid).toBe(w.old.sid);
  }, 30_000);
});

/** From here on the relay gives a returning session the name it asks for, whatever waits for it, as one before 3.0 does. */
function renamesAtOnce(relay: RelayHarness, mesh: string): void {
  (relay.relays.get(mesh)!.relay as unknown as { mailToName: () => boolean }).mailToName = () => false;
}

describe("mail that waits for a session under the name it got", () => {
  // A reloaded panel asks for the folder's name again. A relay from 3.0 on keeps `proj-2` for it while mail
  // for that waits; an earlier one renames it at once, and then the client knows the address it had.
  it.each([["claude-code", true], ["claude-code", false], ["codex", true], ["codex", false]] as const)("arrives when a %s panel is reloaded (the relay keeps the name: %s)", async (kind, keeps) => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const [one, two] = devices as [(typeof devices)[0], (typeof devices)[0]];
    const peer = await openSession(two, mesh, relay, { name: "peer" });
    cleanup.push(() => peer.stop());
    const first = await openSession(one, mesh, relay, { name: "proj", kind, cwd: "/work" });
    const second = await openSession(one, mesh, relay, { name: "proj", kind, cwd: "/work", env: { ...FS, pid: LIVE_PID } });
    expect(second.address).toBe("proj-2@one");
    await second.stop();
    await first.stop({ ended: true });
    expect((await peer.send("proj-2@one", "FOR PROJ-2")).results[0]!.status).toBe("queued");
    if (!keeps) renamesAtOnce(relay, mesh);
    const log: string[] = [];
    const again = await MeshSession.open({ ...sessionOpts(one, mesh, relay, { name: "proj", kind, cwd: "/work" }), log: (l) => void log.push(l) });
    cleanup.push(() => again.stop());
    again.start();
    await again.ready(5000);
    expect([again.sid, again.address]).toEqual([second.sid, keeps ? "proj-2@one" : "proj@one"]);
    await until(async () => JSON.stringify(await again.spool.unread()).includes("FOR PROJ-2"), 5000, "the mail that waited");
    expect(log.filter((l) => l.includes("dropped"))).toEqual([]);
  }, 30_000);
});
