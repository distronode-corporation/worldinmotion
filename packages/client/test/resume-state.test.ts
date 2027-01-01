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
import { rebuildState, SessionFiles, SessionKeys } from "../src/session.ts";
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
  const lose = { gone: (path: string) => fs.rm(path), damaged: (path: string) => fs.writeFile(path, '{"v":1,') };
  const texts = async (s: MeshSession) => JSON.stringify(await s.spool.unread());
  const comes = (s: MeshSession, text: string) => until(async () => (await texts(s)).includes(text), 5000, text);
  const ready = async (s: MeshSession): Promise<MeshSession> => (s.start(), await s.ready(5000), s);
  const notices = async (s: MeshSession) => (await s.spool.unread()).filter((i) => i.kind === "notice").map((i) => i.rendered);

  it.each(["gone", "damaged"] as const)("goes on when its state file is %s: nothing it sends, had or is sent is lost", async (why) => {
    const w = await world("key");
    const before = await ready(await w.open());
    await before.joinRoom("#ops");
    await before.stop();
    await comes(w.peer, "FIRST");
    for (const to of ["one-key@one", "#ops"]) await w.peer.send(to, `WAITED FOR ${to}`);
    await lose[why](w.old.files.statePath);
    const s = await ready(await w.open());
    expect([s.sid, s.address, s.isNew]).toEqual([w.old.sid, "one-key@one", false]);
    expect((await s.send("peer@two", "SECOND")).results[0]!.status).toBe("routed");
    await comes(w.peer, "SECOND");
    for (const to of ["one-key@one", "#ops"]) await comes(s, `WAITED FOR ${to}`);
    expect(s.state.rooms).toEqual(["#ops"]);
    expect(await named(w)).toBe(w.old.sid);
    const [line, ...more] = await notices(s);
    expect([line, more]).toEqual([expect.stringContaining(`goes on as one-key@one, with its rooms and the messages that wait for it, after its state was lost.`), []]);
    expect(line).toContain(why === "gone" ? `was gone: ${w.old.files.statePath}` : `is kept as ${w.old.files.statePath}.damaged`);
    expect(await fs.readFile(`${w.old.files.statePath}.damaged`, "utf8").catch(() => "none")).toBe(why === "gone" ? "none" : '{"v":1,');
    // Said once.
    await s.stop();
    expect(await notices(await ready(await w.open()))).toHaveLength(1);
  }, 30_000);

  it("goes on also when its whole directory is gone", async () => {
    const w = await world("key");
    await w.peer.send("one-key@one", "WAITED");
    await comes(w.peer, "FIRST");
    await fs.rm(w.old.files.dir, { recursive: true });
    const s = await ready(await w.open());
    await s.send("peer@two", "SECOND");
    await comes(w.peer, "SECOND");
    await comes(s, "WAITED");
    expect(s.sid).toBe(w.old.sid);
  }, 30_000);

  it.each(["a rename", "the relay"] as const)("keeps the name it got from %s, also with a relay that gives the one asked for at once", async (from) => {
    const w = await world("key");
    // The name it asks for is in use when it first connects.
    const other = await openSession(w.one, w.mesh, w.relay, { name: "proj", env: { ...FS, pid: LIVE_PID } });
    const key = { name: from === "a rename" ? "tab" : "proj", sessionKey: "k2" };
    const s = await openSession(w.one, w.mesh, w.relay, key);
    if (from === "a rename") await s.rename("rev");
    await s.stop();
    await other.stop({ ended: true });
    const name = from === "a rename" ? "rev" : "proj-2";
    await fs.rm(s.files.statePath);
    await w.peer.send(`${name}@one`, "WAITED");
    renamesAtOnce(w.relay, w.mesh);
    const back = await MeshSession.open({ ...sessionOpts(w.one, w.mesh, w.relay, key), ...key });
    cleanup.push(() => back.stop());
    await ready(back);
    expect([back.sid, back.address, back.state.asked]).toEqual([s.sid, `${name}@one`, from === "a rename" ? "rev" : "proj"]);
    await comes(back, "WAITED");
  }, 30_000);

  it("judges nothing before the relay told its rooms, and asks again on the next connection, and at the next start", async () => {
    const w = await world("key");
    const before = await ready(await w.open());
    await before.joinRoom("#ops");
    await before.stop();
    await w.peer.send("#ops", "WAITED");
    await fs.rm(w.old.files.statePath);
    const asked: string[] = [];
    let answers = false;
    w.relay.toRelay = (frame) => {
      const f = JSON.parse(frame) as { t: string; room?: string };
      if (f.t === "ack") expect(answers).toBe(true);
      if (f.t !== "room.leave") return frame;
      asked.push(f.room!);
      return answers ? frame : undefined;
    };
    const o = { ...sessionOpts(w.one, w.mesh, w.relay, { name: "one-key" }), sessionKey: "k", answerMs: 100 };
    const first = await MeshSession.open(o);
    first.start();
    await until(async () => asked.length >= 2, 5000, "a second question");
    await expect(first.ready(50)).rejects.toThrow();
    await first.stop();
    const so = asked.length;
    answers = true;
    const s = await MeshSession.open(o);
    cleanup.push(() => s.stop());
    await ready(s);
    await comes(s, "WAITED");
    expect(asked).toHaveLength(so + 1);
    expect(new Set(asked).size).toBe(asked.length);
    expect(asked).not.toContain("#ops");
    // A start with its state asks nothing.
    await s.stop();
    await ready(await w.open());
    expect(asked).toHaveLength(so + 1);
  }, 30_000);

  it("does not take again what it had before, though the relay never heard of that", async () => {
    const w = await world("key");
    const s = await ready(await w.open());
    w.relay.toRelay = (frame) => ((JSON.parse(frame) as { t: string }).t === "ack" ? undefined : frame);
    const { id } = await w.peer.send(s.address, "ONLY ONCE");
    await comes(s, "ONLY ONCE");
    await s.settled();
    expect((await s.inbox(false)).map((i) => i.id)).toContain(id);
    await s.stop();
    w.relay.toRelay = undefined;
    await fs.rm(s.files.statePath);
    const back = await ready(await w.open());
    await back.listPeers();
    await back.settled();
    expect((await back.inbox(true)).map((i) => i.id)).not.toContain(id);
  }, 30_000);

  it("counts on above every number used when the state is lost again with the clock set back", async () => {
    const w = await world("key");
    let clock = Date.now() + 120_000;
    const o = { ...sessionOpts(w.one, w.mesh, w.relay, { name: "one-key" }), sessionKey: "k", now: () => clock };
    let last = w.old.state.seq;
    for (const text of ["SECOND", "THIRD", "FOURTH"]) {
      await fs.rm(w.old.files.statePath);
      const s = await MeshSession.open(o);
      cleanup.push(() => s.stop());
      await ready(s);
      await s.send("peer@two", text);
      await comes(w.peer, text);
      expect(s.state.seq).toBeGreaterThan(last);
      last = s.state.seq;
      await s.stop();
      clock -= 60_000;
    }
  }, 30_000);

  it("starts its count below the largest safe number whatever the clock says, and is a new session when none is left", () => {
    const kept = { sid: ulid(), resume: "r" };
    const o = { name: "n", kind: "k", device: "d", ownName: false };
    const seq = (now: number, used?: number) => rebuildState({ ...kept, ...(used === undefined ? {} : { seq: used }) }, "gone", { ...o, now })?.seq;
    expect(seq(0)).toBe(2 ** 40);
    expect(seq(1.8e12)).toBe(1.8e12);
    expect(seq(8.64e15)).toBe(2 ** 52);
    expect(seq(0, 2 ** 52)).toBe(2 ** 52 + 2 ** 32);
    // After a million losses, each with the clock as far ahead as it goes.
    expect(seq(8.64e15, 2 ** 52 + 1_000_000 * 2 ** 32)).toBe(2 ** 52 + 1_000_001 * 2 ** 32);
    expect(seq(0, Number.MAX_SAFE_INTEGER - 2 ** 33)).toBe(Number.MAX_SAFE_INTEGER - 2 ** 32);
    expect(seq(0, Number.MAX_SAFE_INTEGER - 2 ** 33 + 1)).toBeUndefined();
  });

  it("is a new session at the next start when the relay knows that it ended", async () => {
    const w = await world("key");
    await (await ready(await w.open())).stop({ ended: true });
    await fs.rm(w.old.files.statePath);
    const s = await w.open();
    expect(s.sid).toBe(w.old.sid);
    const why = new Promise<string>((resolve) => s.once("fatal", resolve));
    s.start();
    expect(await why).toContain("refused");
    await s.stop();
    const next = await ready(await w.open());
    expect([next.sid === w.old.sid, next.address]).toEqual([false, "one-key@one"]);
  }, 30_000);

  it("is not touched while another process runs it", async () => {
    const w = await world("key");
    await fs.rm(w.old.files.statePath);
    const holder = new SessionFiles(w.old.mesh, w.old.sid, { ...FS, pid: LIVE_PID });
    expect(await holder.claim()).toBe(true);
    const s = await w.open();
    expect(s.sid).not.toBe(w.old.sid);
    expect(await holder.look()).toBe("gone");
    await holder.release();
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

  it.each(["key", "renamed"] as const)("stays with its holder when the lock around a try to take it cannot be let go (%s)", async (way) => {
    const w = await world(way);
    const around = way === "key" ? w.old.files.offlineLock : w.old.mesh.renamedLock;
    const first = way === "key" ? await w.open() : undefined;
    const holder = first?.files ?? new SessionFiles(w.old.mesh, w.old.sid, { ...FS, pid: LIVE_PID });
    if (first === undefined) expect(await holder.claim()).toBe(true);
    const rm = fsOps.rm;
    vi.spyOn(fsOps, "rm").mockImplementation(async (path) => {
      if (path === around) throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
      return rm(path);
    });
    await expect(w.open()).rejects.toThrow("EIO");
    vi.restoreAllMocks();
    expect(await holder.holds()).toBe(true);
    if (first === undefined) await holder.release();
  }, 30_000);

  it.each(["key", "renamed"] as const)("is free again when the lock around its taking cannot be let go (%s)", async (way) => {
    const w = await world(way);
    const around = way === "key" ? w.old.files.offlineLock : w.old.mesh.renamedLock;
    // The command that had it for a moment is done by the second try, under its own lock.
    if (way === "key") vi.spyOn(SessionFiles.prototype, "claim").mockResolvedValueOnce(false);
    const rm = fsOps.rm;
    vi.spyOn(fsOps, "rm").mockImplementation(async (path) => {
      if (path === around) throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
      return rm(path);
    });
    await expect(w.open()).rejects.toThrow("EIO");
    vi.restoreAllMocks();
    expect(await w.old.files.holds()).toBe(false);
    await fs.rm(around);
    expect((await w.open()).sid).toBe(w.old.sid);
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
