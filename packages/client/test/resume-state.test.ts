// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// Every way to take an earlier session back goes by the state read once its lock is held. A process
// that had the session a moment before can have sent one more message, or ended it, since any earlier
// read: a message number used twice makes the receiver drop the second message.

import { ulid } from "@worldinmotion/protocol";
import { promises as fs } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MeshSession, type SessionOptions } from "../src/client.ts";
import { fsOps } from "../src/fsx.ts";
import { MeshFiles } from "../src/mesh.ts";
import { SessionFiles, SessionKeys } from "../src/session.ts";
import { FS, LIVE_PID, makeMesh, openSession, RelayHarness, scratch, sessionOpts, until } from "./helpers.ts";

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

  it("is left alone when it ended meanwhile, and a state that cannot be read opens nothing; neither keeps its lock", async () => {
    const w = await world(way);
    const state = (await w.old.files.load())!;
    const read = fsOps.readFile;
    w.before(async () => {
      vi.spyOn(fsOps, "readFile").mockImplementation(async (path) => {
        if (path === w.old.files.statePath) throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
        return read(path);
      });
    });
    await expect(w.open()).rejects.toThrow("EIO");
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
  /** What the key `k` names now. */
  const named = async (w: Awaited<ReturnType<typeof world>>) => (await new SessionKeys(w.old.mesh, FS, Date.now).lookup("k"))!.sid;
  const went = { gone: (path: string) => fs.rm(path), damaged: (path: string) => fs.writeFile(path, '{"v":1,') };

  it.each(["gone", "damaged"] as const)("starts anew when its state file is %s: the next messages arrive, and so does what waited at the relay", async (why) => {
    const w = await world("key");
    // The peer has FIRST, sent as number 1 of the earlier session.
    const texts = async (s: MeshSession) => JSON.stringify(await s.spool.unread());
    await until(async () => (await texts(w.peer)).includes("FIRST"), 5000, "the first message");
    expect((await w.peer.send("one-key@one", "WAITED")).results[0]!.status).toBe("queued");
    await went[why](w.old.files.statePath);
    const left = await fs.readdir(w.old.files.dir);
    const s = await w.open();
    s.start();
    await s.ready(5000);
    expect((await s.send("peer@two", "SECOND")).results[0]!.status).toBe("routed");
    await until(async () => (await texts(w.peer)).includes("SECOND"), 5000, "the next message");
    await until(async () => (await texts(s)).includes("WAITED"), 5000, "what waited");
    expect(s.address).toBe("one-key@one");
    expect(s.sid).not.toBe(w.old.sid);
    expect(await named(w)).toBe(s.sid);
    expect(await fs.readdir(w.old.files.dir)).toEqual(left);
    const told = (await s.spool.unread()).filter((i) => i.kind === "notice").map((i) => i.rendered);
    expect(told).toHaveLength(1);
    expect(told[0]).toContain(`the state of the earlier one is ${why}`);
    expect(told[0]).toContain("Messages that waited for it at the relay come here");
    expect(told[0]).toContain(w.old.files.dir);
  }, 30_000);

  it("says which address stays with the earlier one when that did not go by the name asked for", async () => {
    const w = await world("key");
    const o = { ...sessionOpts(w.one, w.mesh, w.relay, { name: "one-key" }), sessionKey: "k" };
    const renamed = await MeshSession.open(o);
    renamed.start();
    await renamed.ready(5000);
    await renamed.rename("rev");
    await renamed.stop();
    await fs.rm(w.old.files.statePath);
    const s = await w.open();
    s.start();
    await s.ready(5000);
    expect([s.address, s.sid === w.old.sid]).toEqual(["one-key@one", false]);
    await until(async () => JSON.stringify(await s.spool.unread()).includes("Messages to rev@one, the address of the earlier one, do not arrive here"), 5000, "the line");
  }, 30_000);

  it.each(["newer", "unreadable"] as const)("opens nothing when its state file is %s, and the key stays", async (why) => {
    const w = await world("key");
    const text = why === "newer" ? '{"v":2}' : await fs.readFile(w.old.files.statePath, "utf8");
    await fs.writeFile(w.old.files.statePath, text);
    const read = fsOps.readFile;
    if (why === "unreadable") {
      vi.spyOn(fsOps, "readFile").mockImplementation(async (path) => {
        if (path === w.old.files.statePath) throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
        return read(path);
      });
    }
    await expect(w.open()).rejects.toThrow(why === "newer" ? "was written by a newer version of wim" : "EIO");
    vi.restoreAllMocks();
    expect(await w.old.files.holds()).toBe(false);
    expect(await named(w)).toBe(w.old.sid);
    expect(await fs.readFile(w.old.files.statePath, "utf8")).toBe(text);
  }, 30_000);

  it.each([{ seq: undefined }, { seq: null }, { seq: -1 }, { seq: "1" }, { seq: 1.5 }, { rooms: undefined }, { rooms: "#ops" }])("counts a state with %j as damaged, and its next message arrives", async (bad) => {
    const w = await world("key");
    const texts = async () => JSON.stringify(await w.peer.spool.unread());
    await until(async () => (await texts()).includes("FIRST"), 5000, "the first message");
    await fs.writeFile(w.old.files.statePath, JSON.stringify({ ...(await w.old.files.load())!, ...bad }));
    expect(await w.old.files.look()).toBe("damaged");
    const s = await w.open();
    s.start();
    await s.ready(5000);
    await s.send("peer@two", "SECOND");
    await until(async () => (await texts()).includes("SECOND"), 5000, "the next message");
  }, 30_000);

  it.each(['null', '"text"', '{"v":"2"}', '{"v":1}', '{"v":1,"v":2}', ""])("counts a state file with %j as damaged", async (text) => {
    const files = new SessionFiles(new MeshFiles(await scratch("look"), FS), ulid(), FS);
    expect(await files.look()).toBe("gone");
    await fs.mkdir(files.dir, { recursive: true });
    await fs.writeFile(files.statePath, text);
    expect([await files.look(), await files.load()]).toEqual(["damaged", undefined]);
  });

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
