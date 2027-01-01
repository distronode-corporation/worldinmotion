// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// Every way to take an earlier session back goes by the state read once its lock is held. A process
// that had the session a moment before can have sent one more message, or ended it, since any earlier
// read: a message number used twice makes the receiver drop the second message.

import { LIMITS, ulid } from "@worldinmotion/protocol";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MeshSession, type SessionOptions } from "../src/client.ts";
import { fsOps } from "../src/fsx.ts";
import { HeldBox } from "../src/held.ts";
import { MeshFiles } from "../src/mesh.ts";
import { decideHeld, listAllHeld, resumeEverywhere } from "../src/offline.ts";
import { countAbove, parseSessionState, SessionFiles, SessionKeys, type SessionState } from "../src/session.ts";
import { itemName } from "../src/spool.ts";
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

describe.each(Object.keys(WAYS))("a session taken back by its %s after its session.json was lost", (way) => {
  it.each(["gone", "{"])("goes on from the copy, above its last number (%s)", async (left) => {
    const w = await world(way);
    await until(async () => JSON.stringify(await w.peer.spool.unread()).includes("FIRST"), 5000, "the first message");
    if (left === "gone") await fs.rm(w.old.files.statePath);
    else await fs.writeFile(w.old.files.statePath, left);
    const s = await w.open();
    expect(s.sid).toBe(w.old.sid);
    for (const path of [s.files.statePath, s.files.copyPath]) expect(JSON.parse(await fs.readFile(path, "utf8")).seq).toBe(s.state.seq);
    s.start();
    await s.ready(5000);
    await s.send("peer@two", "SECOND");
    await until(async () => JSON.stringify(await w.peer.spool.unread()).includes("SECOND"), 5000, "the next message");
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
    await before.acquireLease("deploy", 60_000, false);
    await before.stop();
    await comes(w.peer, "FIRST");
    for (const to of ["one-key@one", "#ops"]) await w.peer.send(to, `WAITED FOR ${to}`);
    await lose[why](w.old.files.statePath);
    const s = await w.open();
    // All of it is known before the relay says a word.
    expect([s.sid, s.address, s.isNew, s.state.rooms, s.state.leases]).toEqual([w.old.sid, "one-key@one", false, ["#ops"], before.state.leases]);
    expect(Object.keys(s.state.leases)).toHaveLength(1);
    await ready(s);
    expect((await s.send("peer@two", "SECOND")).results[0]!.status).toBe("routed");
    await comes(w.peer, "SECOND");
    for (const to of ["one-key@one", "#ops"]) await comes(s, `WAITED FOR ${to}`);
    expect(s.state.rooms).toEqual(["#ops"]);
    expect(await named(w)).toBe(w.old.sid);
    const [line, ...more] = await notices(s);
    expect([line, more]).toEqual([expect.stringContaining(`goes on as one-key@one from a second copy of its state: ${w.old.files.statePath} was ${why}`), []]);
    expect(line).toContain(why === "gone" ? `${w.old.files.statePath} was gone.` : `is kept as ${w.old.files.statePath}.damaged`);
    expect(await fs.readFile(`${w.old.files.statePath}.damaged`, "utf8").catch(() => "none")).toBe(why === "gone" ? "none" : '{"v":1,');
    // Said once.
    await s.stop();
    expect(await notices(await ready(await w.open()))).toHaveLength(1);
  }, 30_000);

  it.each(["directory is gone", "two files are damaged"] as const)("is a new session when its %s, and confirms nothing that waits for the earlier one", async (what) => {
    const w = await world("key");
    const before = await ready(await w.open());
    await before.joinRoom("#ops");
    await before.stop();
    for (const to of ["one-key@one", "#ops"]) await w.peer.send(to, `WAITED FOR ${to}`);
    if (what === "directory is gone") await fs.rm(w.old.files.dir, { recursive: true });
    else for (const path of [w.old.files.statePath, w.old.files.copyPath]) await fs.writeFile(path, "{");
    const waits = () => (w.relay.relay(w.mesh) as unknown as { store: { queueCount(sid: string): number } }).store.queueCount(w.old.sid);
    expect(waits()).toBe(2);
    const s = await ready(await w.open());
    await s.listPeers();
    await s.settled();
    expect([s.sid === w.old.sid, s.address, waits()]).toEqual([false, "one-key-2@one", 2]);
    expect(await texts(s)).not.toContain("WAITED");
    // Written beside the answers of the relay, not before them.
    const said = async () => (await notices(s)).filter((n) => n.includes("is a new session"));
    await until(async () => (await said()).length > 0);
    expect(await said()).toEqual([expect.stringContaining(`(${w.old.files.dir}). What waits for that one at the relay, where its address is one-key@one, cannot be had here any more.`)]);
    expect(await named(w)).toBe(s.sid);
    await s.stop();
    expect((await ready(await w.open())).sid).toBe(s.sid);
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

  it("is refused for a wrong clock and loses nothing by that", async () => {
    const w = await world("key");
    await w.peer.send("one-key@one", "WAITED");
    await fs.rm(w.old.files.statePath);
    const s = await w.open();
    w.relay.now = () => Date.now() + 3_600_000;
    s.start();
    await expect(s.ready(5000)).rejects.toThrow(/clock/);
    await s.stop();
    w.relay.now = Date.now;
    const back = await ready(await w.open());
    expect(back.sid).toBe(w.old.sid);
    await comes(back, "WAITED");
  }, 30_000);

  it("takes mail for an address it gave up before its state was lost", async () => {
    const w = await world("key");
    const s = await ready(await w.open());
    // On its way as the session takes another name.
    w.relay.toClient = (frame) => (frame.startsWith('{"t":"deliver"') ? undefined : frame);
    await w.peer.send("one-key@one", "BEFORE THE RENAME");
    await s.rename("writer");
    await s.stop();
    w.relay.toClient = undefined;
    await fs.rm(w.old.files.statePath);
    const back = await ready(await w.open());
    expect(back.address).toBe("writer@one");
    await comes(back, "BEFORE THE RENAME");
  }, 30_000);

  /** The state files as a process leaves them that stops at once: no later write of `s` counts. */
  const frozen = async (s: MeshSession): Promise<() => Promise<void>> => {
    const files = [s.files.statePath, s.files.copyPath];
    const text = await Promise.all(files.map((f) => fs.readFile(f, "utf8")));
    return async () => {
      await s.stop();
      await Promise.all(files.map((f, i) => fs.writeFile(f, text[i]!)));
    };
  };
  const inRoom = (w: Awaited<ReturnType<typeof world>>): string[] => (w.relay.relay(w.mesh) as unknown as { store: { roomsOf(sid: string): string[] } }).store.roomsOf(w.old.sid);

  it.each(["the relay took the join, before the answer", "the relay took the leave, before the answer", "the leave was asked for, before the relay took it"])("gets the mail of a room after a stop when %s", async (when) => {
    const w = await world("key");
    const s = await ready(await w.open());
    const leaves = when.includes("leave");
    if (leaves) await s.joinRoom("#ops");
    let left!: Promise<() => Promise<void>>;
    const at = new Promise<void>((resolve) => {
      const stop = (): undefined => (left ??= frozen(s), void left.then(() => resolve()), undefined);
      if (when.endsWith("before the relay took it")) w.relay.toRelay = (frame) => (frame.startsWith('{"t":"room.leave"') ? stop() : frame);
      else w.relay.toClient = (frame) => (frame.startsWith(leaves ? '{"t":"peer"' : '{"t":"room.joined"') ? stop() : frame);
    });
    const asked = (leaves ? s.leaveRoom("#ops") : s.joinRoom("#ops")).catch((e: unknown) => e);
    await at;
    await (await left)();
    expect(await asked).toBeInstanceOf(Error);
    w.relay.toClient = w.relay.toRelay = undefined;
    const member = inRoom(w).includes("#ops");
    expect(member).toBe(when !== "the relay took the leave, before the answer");
    if (member) await w.peer.send("#ops", "WAITED IN THE ROOM");
    const back = await ready(await w.open());
    if (member) await comes(back, "WAITED IN THE ROOM");
    // What the relay did is what a next join or leave finds.
    await back.leaveRoom("#ops");
    expect([back.state.rooms, inRoom(w)]).toEqual([[], []]);
  }, 30_000);

  it("is in no room that the relay refused, and asks for none that it could not write down", async () => {
    const w = await world("key");
    const s = await ready(await w.open());
    await s.joinRoom("#ops");
    const store = (w.relay.relay(w.mesh) as unknown as { limits: { roomsPerSession: number } }).limits;
    const most = store.roomsPerSession;
    store.roomsPerSession = 1;
    await Promise.all(["#more", "#more"].map((room) => expect(s.joinRoom(room)).rejects.toThrow("could not join #more")));
    // One that it is in already is no new one.
    expect(await s.joinRoom("#ops")).toContain(s.address);
    expect((await s.files.load())!.rooms).toEqual(["#ops"]);
    store.roomsPerSession = most;
    // A refusal for another reason says nothing of a room it was in, and a refused leave leaves it there.
    const refuse = (what: string) => {
      w.relay.toRelay = (frame) => {
        if (!frame.startsWith(`{"t":"${what}"`)) return frame;
        w.relay.inject(w.mesh, JSON.stringify({ t: "error", code: "limited", message: "slow down", ref: what }));
        return undefined;
      };
    };
    refuse("room.join");
    for (const room of ["#ops", "#more"]) await expect(s.joinRoom(room)).rejects.toThrow(`could not join ${room}`);
    refuse("room.leave");
    await expect(s.leaveRoom("#ops")).rejects.toThrow("could not leave #ops");
    w.relay.toRelay = undefined;
    expect([s.state.rooms, inRoom(w)]).toEqual([["#ops"], ["#ops"]]);
    // With no answer it may be in it, until the relay says that it has no room for one more.
    w.relay.toRelay = (frame) => (frame.startsWith('{"t":"room.join"') ? void w.relay.dropAll() : frame);
    await expect(s.joinRoom("#more")).rejects.toThrow();
    expect((await s.files.load())!.rooms).toEqual(["#ops", "#more"]);
    w.relay.toRelay = undefined;
    store.roomsPerSession = 1;
    await expect(s.joinRoom("#more")).rejects.toThrow("could not join #more");
    store.roomsPerSession = most;
    expect([s.state.rooms, inRoom(w)]).toEqual([["#ops"], ["#ops"]]);
    const rename = fsOps.rename;
    vi.spyOn(fsOps, "rename").mockImplementation(async (from, to) => {
      if (to === s.files.statePath) throw new Error("disk full");
      return rename(from, to);
    });
    await expect(s.joinRoom("#more")).rejects.toThrow("disk full");
    vi.restoreAllMocks();
    expect([s.state.rooms, inRoom(w)]).toEqual([["#ops"], ["#ops"]]);
    // Asked for at once, each is done after the one before.
    await Promise.all([s.joinRoom("#more"), s.leaveRoom("#more"), s.joinRoom("#last"), s.leaveRoom("#ops")]);
    expect([s.state.rooms, inRoom(w)]).toEqual([["#last"], ["#last"]]);
  }, 30_000);

  /** The questions for its own row that `s` sent, and the cursors it acknowledged, from now on. */
  const asks = (w: Awaited<ReturnType<typeof world>>, s: MeshSession) => {
    const from = w.relay.sentByClients.length;
    const sent = () => w.relay.sentByClients.slice(from).map((f) => JSON.parse(f) as { t: string; name?: string });
    return { questions: () => sent().filter((f) => f.t === "rename" && f.name === s.state.name).length, acks: () => sent().filter((f) => f.t === "ack").length };
  };
  const waiting = (w: Awaited<ReturnType<typeof world>>): number => (w.relay.relay(w.mesh) as unknown as { store: { queueCount(sid: string): number } }).store.queueCount(w.old.sid);

  /** `s` again, which waits no longer than `answerMs` for an answer. */
  const hasty = async (w: Awaited<ReturnType<typeof world>>, o: Partial<SessionOptions> = {}) => {
    const s = await MeshSession.open({ ...sessionOpts(w.one, w.mesh, w.relay, { name: "one-key" }), sessionKey: "k", answerMs: 300, ...o });
    cleanup.push(() => s.stop());
    return ready(s);
  };
  /** Keeps back the relay's frames that `which` picks; the function given lets them come, late, on the connections they were for. */
  const keepBack = (w: Awaited<ReturnType<typeof world>>, which: (frame: string) => boolean) => {
    const late: Array<() => void> = [];
    w.relay.toClient = (frame, conn) => (which(frame) ? void late.push(() => w.relay.relays.get(w.mesh)!.conns.get(conn)?.socket.deliver(frame)) : frame);
    return () => {
      w.relay.toClient = undefined;
      for (const comes of late.splice(0)) comes();
    };
  };

  it("takes no late refusal for the answer to its next join", async () => {
    const w = await world("key");
    const s = await hasty(w);
    await s.joinRoom("#ops");
    const { limits } = w.relay.relay(w.mesh) as unknown as { limits: { roomsPerSession: number } };
    const most = limits.roomsPerSession;
    limits.roomsPerSession = 1;
    const first = await s.ready();
    const waits = first.wait(() => false, 20_000).catch((e: unknown) => e);
    const late = keepBack(w, (frame) => frame.includes('"room_limit"'));
    await expect(s.joinRoom("#extra")).rejects.toThrow("in time");
    // Over at once, for who waits on it too.
    expect([first.isOpen, ((await waits) as Error).message]).toEqual([false, "this connection was given up: room.join was not answered in time"]);
    w.relay.toRelay = (frame) => (frame.startsWith('{"t":"room.join"') && late(), frame);
    expect(await s.joinRoom("#ops")).toContain(s.address);
    expect(await s.ready()).not.toBe(first);
    await expect(s.joinRoom("#extra")).rejects.toThrow("could not join #extra");
    limits.roomsPerSession = most;
    expect([(await s.files.load())!.rooms, inRoom(w)]).toEqual([["#ops"], ["#ops"]]);
  }, 30_000);

  it("takes no late answer to a leave for the answer to its question, after a second request without one", async () => {
    const w = await world("key");
    const s = await hasty(w);
    for (const room of ["#ops", "#quiet"]) await s.joinRoom(room);
    s.state = { ...s.state, rooms: ["#ops"] };
    const late = keepBack(w, (frame) => frame.startsWith('{"t":"room.joined"') || (frame.startsWith('{"t":"peer"') && frame.includes(s.sid)));
    await expect(s.leaveRoom("#ops")).rejects.toThrow("in time");
    await expect(s.joinRoom("#ops")).rejects.toThrow("in time");
    w.relay.toRelay = (frame) => (frame.startsWith('{"t":"rename"') && late(), frame);
    await w.peer.send("#quiet", "AFTER TWO WITHOUT AN ANSWER");
    await comes(s, "AFTER TWO WITHOUT AN ANSWER");
    expect([[...s.state.rooms].sort(), inRoom(w).sort()]).toEqual([["#ops", "#quiet"], ["#ops", "#quiet"]]);
  }, 30_000);

  // A 2.x relay does not look at what waits: it gives the name that the client comes back with.
  describe.each(["this relay", "a 2.x relay"] as const)("whose rename was done at %s, without an answer", (which) => {
    it.each(["queued", "on its way", "taken", "none"] as const)("gets all mail, and has one true address (mail to the new name: %s)", async (mail) => {
      const w = await world("key");
      // Mail is only "taken" when its ack is at the relay before the connection is given up: time for that on a busy machine.
      const s = await hasty(w, mail === "taken" ? { answerMs: 3000 } : {});
      if (which === "a 2.x relay") (w.relay.relay(w.mesh) as unknown as { mailToName: () => boolean }).mailToName = () => false;
      const late = keepBack(w, (frame) => (frame.startsWith('{"t":"peer"') && frame.includes(s.sid)) || frame.includes('"t":"deliver"') && mail !== "taken");
      w.relay.toRelay = (frame) => (frame.startsWith('{"t":"ack"') && mail === "on its way" ? undefined : frame);
      await w.peer.send("one-key@one", "TO THE OLD NAME");
      const renamed = s.rename("writer").catch((e: unknown) => e);
      const row = () => (w.relay.relay(w.mesh) as unknown as { store: { getSession(sid: string): { name: string } } }).store.getSession(s.sid).name;
      await until(() => row() === "writer");
      await w.peer.listPeers();
      if (mail === "queued") {
        w.relay.down = true;
        w.relay.toClient = undefined;
        expect(((await renamed) as Error).message).toContain("in time");
        await until(() => s.link === undefined);
        await until(async () => (await w.peer.listPeers()).some((p) => p.address === "writer@one" && p.status === "offline"));
      }
      if (mail !== "none") await w.peer.send("writer@one", "TO THE NEW NAME");
      if (mail === "taken") {
        await comes(s, "TO THE NEW NAME");
        await until(() => (w.relay.relay(w.mesh) as unknown as { store: { queueCount(sid: string): number } }).store.queueCount(s.sid) === 0);
        expect(s.link?.isOpen).toBe(true);
      }
      expect(((await renamed) as Error).message).toContain("in time");
      w.relay.toRelay = undefined;
      late();
      w.relay.down = false;
      await s.ready(10_000);
      await comes(s, "TO THE OLD NAME");
      if (mail !== "none") await comes(s, "TO THE NEW NAME");
      const kept = which === "this relay" && (mail === "queued" || mail === "on its way");
      const is = kept ? "writer" : "one-key";
      expect([s.address, row(), s.state.asked, s.state.origin]).toEqual([`${is}@one`, is, is, kept ? "one-key" : undefined]);
      await until(async () => (await notices(s)).length === (kept ? 1 : 0));
      if (kept) expect((await notices(s))[0]).toContain("this session's address is writer@one, no longer one-key@one: the relay did the rename that it had not answered. Give peers writer@one.");
      await w.peer.listPeers();
      await w.peer.send(s.address, "TO THE ONE IT HAS");
      await comes(s, "TO THE ONE IT HAS");
      expect(await s.rename("author")).toBe("author@one");
      await w.peer.listPeers();
      await w.peer.send("author@one", "AFTER THE NEXT RENAME");
      await comes(s, "AFTER THE NEXT RENAME");
      // None is kept for longer than its mail can come.
      expect(s.state.formerly!.every((f) => f.until <= Date.now() + 2 * LIMITS.authSkewMs)).toBe(true);
    }, 30_000);
  });

  it("is not renamed back by the question for its rooms", async () => {
    const w = await world("key");
    const s = await hasty(w);
    await s.joinRoom("#ops");
    s.state = { ...s.state, rooms: [] };
    const late = keepBack(w, (frame) => frame.startsWith('{"t":"peer"') && frame.includes(s.sid));
    const renamed = s.rename("writer").catch((e: unknown) => e);
    await w.peer.send("#ops", "IN THE ROOM");
    await until(async () => (await w.peer.listPeers()).some((p) => p.address === "writer@one"));
    await w.peer.send("writer@one", "TO THE NEW NAME");
    expect(((await renamed) as Error).message).toContain("in time");
    late();
    for (const text of ["IN THE ROOM", "TO THE NEW NAME"]) await comes(s, text);
    expect([s.address, s.state.rooms]).toEqual(["writer@one", ["#ops"]]);
  }, 30_000);

  const sixteen = () => Array.from({ length: 16 }, (_, i) => ({ address: `n${i}@one`, until: Date.now() + i }));
  const deadline = (s: MeshSession, address: string) => Math.max(...s.state.formerly!.filter((f) => f.address === address).map((f) => f.until));

  it("keeps the deadline of an address it gave up when the clock is set back before the next rename", async () => {
    const w = await world("key");
    let offset = 0;
    const s = await hasty(w, { answerMs: 5000, now: () => Date.now() + offset });
    const late = keepBack(w, (frame) => frame.startsWith('{"t":"deliver"'));
    await w.peer.send("one-key@one", "BEFORE BOTH RENAMES");
    await s.rename("writer");
    const first = deadline(s, "one-key@one");
    offset = -6 * 60_000;
    await s.rename("author");
    expect(deadline(s, "one-key@one")).toBe(first);
    late();
    await comes(s, "BEFORE BOTH RENAMES");
  }, 30_000);

  it.each(["refused", "not answered"] as const)("keeps the later deadline that an address has of its own when a rename to it is %s", async (how) => {
    const w = await world("key");
    const s = await hasty(w);
    const own = { address: "writer@one", until: Date.now() + 4 * LIMITS.authSkewMs };
    s.state = { ...s.state, formerly: [own, { address: "n@one", until: Date.now() }] };
    w.relay.toRelay = (frame) => {
      if (!frame.startsWith('{"t":"rename"')) return frame;
      if (how === "refused") w.relay.inject(w.mesh, JSON.stringify({ t: "error", code: "name_taken", message: "taken", ref: "rename" }));
      return undefined;
    };
    await expect(s.rename("writer")).rejects.toThrow(how === "refused" ? "rename refused" : "in time");
    w.relay.toRelay = undefined;
    await s.ready(5000);
    expect([s.address, deadline(s, "writer@one"), s.state.formerly!.length]).toEqual(["one-key@one", own.until, 2]);
  }, 30_000);

  it.each(["done", "refused", "not answered"] as const)("writes nothing for a rename to the name it has, and says nothing of it (%s)", async (how) => {
    const w = await world("key");
    const s = await hasty(w);
    const formerly = sixteen();
    s.state = { ...s.state, formerly };
    w.relay.toRelay = (frame) => {
      if (how === "done" || !frame.startsWith('{"t":"rename"')) return frame;
      if (how === "refused") w.relay.inject(w.mesh, JSON.stringify({ t: "error", code: "limited", message: "slow down", ref: "rename" }));
      return undefined;
    };
    const renamed = s.rename("one-key");
    if (how === "done") expect(await renamed).toBe("one-key@one");
    else await expect(renamed).rejects.toThrow(how === "refused" ? "rename refused" : "in time");
    w.relay.toRelay = undefined;
    await s.ready(5000);
    await s.settled();
    expect([s.state.formerly, await notices(s)]).toEqual([formerly, []]);
  }, 30_000);

  it.each(["refused", "done", "stopped"] as const)("leaves out the oldest of 16 former addresses only once it is known that there is one more (%s)", async (how) => {
    const w = await world("key");
    const s = await hasty(w);
    const formerly = sixteen();
    s.state = { ...s.state, formerly };
    let asked: string[] | undefined;
    w.relay.toRelay = (frame) => {
      if (!frame.startsWith('{"t":"rename"')) return frame;
      asked = s.state.formerly!.map((f) => f.address);
      if (how === "refused") w.relay.inject(w.mesh, JSON.stringify({ t: "error", code: "name_taken", message: "taken", ref: "rename" }));
      return how === "done" ? frame : undefined;
    };
    const renamed = s.rename("writer").catch((e: unknown) => e);
    await until(() => asked !== undefined);
    expect(asked).toEqual([...formerly.map((f) => f.address), "writer@one"]);
    const names = (x: MeshSession) => x.state.formerly!.map((f) => f.address);
    const rest = formerly.slice(1).map((f) => f.address);
    if (how !== "stopped") {
      await renamed;
      expect(names(s)).toEqual(how === "refused" ? formerly.map((f) => f.address) : [...rest, "one-key@one"]);
      return;
    }
    // The next process reads all 17 from the disk, the one asked for with its mark, and settles it at its first `ready`.
    await (await frozen(s))();
    w.relay.toRelay = undefined;
    expect((await w.old.files.load())!.formerly).toEqual([...formerly, { address: "writer@one", until: Number.MAX_SAFE_INTEGER }]);
    const next = await ready(await w.open());
    expect([next.sid, names(next)]).toEqual([s.sid, [...rest, "writer@one"]]);
    expect(deadline(next, "writer@one")).toBeLessThan(Date.now() + 2 * LIMITS.authSkewMs);
  }, 30_000);

  it.each(["session.json", "session.copy.json"] as const)("takes back the name it was to ask for when %s cannot be written", async (file) => {
    const w = await world("key");
    const s = await hasty(w);
    const before = sixteen().slice(0, 2);
    s.state = { ...s.state, formerly: before };
    const rename = fsOps.rename;
    let failed = 0;
    vi.spyOn(fsOps, "rename").mockImplementation(async (from, to) => {
      if (to === join(s.files.dir, file) && failed++ === 0) throw new Error("disk full");
      return rename(from, to);
    });
    const { sentByClients } = w.relay;
    const from = sentByClients.length;
    await expect(s.rename("writer")).rejects.toThrow("disk full");
    vi.restoreAllMocks();
    expect(sentByClients.slice(from).filter((f) => f.startsWith('{"t":"rename"'))).toEqual([]);
    expect(s.state.formerly).toEqual(before);
    for (const path of [s.files.statePath, s.files.copyPath]) expect((JSON.parse(await fs.readFile(path, "utf8")) as SessionState).formerly).toEqual(before);
    expect(await s.rename("writer")).toBe("writer@one");
  }, 30_000);

  it("keeps its name and its former ones when a rename is refused", async () => {
    const w = await world("key");
    const s = await hasty(w);
    const other = await openSession(w.one, w.mesh, w.relay, { name: "taken", sessionKey: "other" });
    cleanup.push(() => other.stop());
    await s.rename("writer");
    const { formerly } = s.state;
    await expect(s.rename("taken")).rejects.toThrow("rename refused");
    expect([s.address, s.state.formerly]).toEqual(["writer@one", formerly]);
  }, 30_000);

  it("dials a relay that greets it and never answers its question ever more slowly, and is back at once when it does", async () => {
    const w = await world("key");
    const log: string[] = [];
    const waits = () => log.flatMap((l) => /reconnecting in (\d+) ms/.exec(l)?.[1] ?? []).map(Number);
    const s = await hasty(w, { answerMs: 50, reconnectMs: 200, random: () => 1, log: (l: string) => void log.push(l) });
    await s.joinRoom("#ops");
    s.state = { ...s.state, rooms: [] };
    w.relay.toRelay = (frame) => (frame.startsWith('{"t":"rename"') ? undefined : frame);
    const from = performance.now();
    await w.peer.send("#ops", "ASKED FOR IN VAIN");
    await until(() => waits().length === 4, 10_000);
    expect(waits()).toEqual([0, 200, 400, 800]);
    expect(performance.now() - from).toBeGreaterThan(600 + 4 * 50);
    w.relay.toRelay = undefined;
    await comes(s, "ASKED FOR IN VAIN");
    // Held on a connection that is gone: that closes no later one.
    const link = await s.ready();
    await new Promise((resolve) => setTimeout(resolve, 1300));
    expect([link.isOpen, s.link === link]).toEqual([true, true]);
    w.relay.dropAll();
    await until(() => waits().length === 5);
    expect(waits().at(-1)).toBe(0);
  }, 30_000);

  it("gets the mail of a room joined by an earlier version, which writes no copy, when session.json is lost", async () => {
    const w = await world("key");
    const s = await ready(await w.open());
    const copy = await fs.readFile(s.files.copyPath, "utf8");
    await s.joinRoom("#ops");
    await s.stop();
    await fs.writeFile(s.files.copyPath, copy);
    await fs.rm(s.files.statePath);
    for (const text of ["IN THE ROOM 1", "IN THE ROOM 2"]) await w.peer.send("#ops", text);
    const next = await w.open();
    const { questions } = asks(w, next);
    await ready(next);
    for (const text of ["IN THE ROOM 1", "IN THE ROOM 2"]) await comes(next, text);
    expect([next.state.rooms, questions()]).toEqual([["#ops"], 1]);
  }, 30_000);

  it("drops what comes from a room after it left, and asks the relay once on each connection", async () => {
    const w = await world("key");
    const s = await ready(await w.open());
    await s.joinRoom("#ops");
    // On its way as the session leaves.
    const held: Array<() => void> = [];
    w.relay.toClient = (frame, conn) => (frame.startsWith('{"t":"deliver"') ? void held.push(() => w.relay.relays.get(w.mesh)!.conns.get(conn)!.socket.deliver(frame)) : frame);
    for (const text of ["LATE 1", "LATE 2"]) await w.peer.send("#ops", text);
    await until(() => held.length === 2);
    await s.leaveRoom("#ops");
    w.relay.toClient = undefined;
    const { questions, acks } = asks(w, s);
    for (const arrives of held) arrives();
    await until(() => acks() === 2 && waiting(w) === 0);
    expect([questions(), waiting(w), s.state.rooms, s.address]).toEqual([1, 0, [], "one-key@one"]);
    expect(await texts(s)).not.toContain("LATE");
    // A join says more than the answer before it did.
    await s.joinRoom("#ops");
    await w.peer.send("#ops", "AFTER IT CAME BACK");
    await comes(s, "AFTER IT CAME BACK");
  }, 30_000);

  it.each(["no answer", "a refusal"] as const)("does not acknowledge a room's mail after %s to its question, and takes it on the next connection", async (how) => {
    const w = await world("key");
    const s = await MeshSession.open({ ...sessionOpts(w.one, w.mesh, w.relay, { name: "one-key" }), sessionKey: "k", answerMs: 300 });
    cleanup.push(() => s.stop());
    await ready(s);
    await s.joinRoom("#ops");
    s.state = { ...s.state, rooms: [] };
    let asked = 0;
    w.relay.toRelay = (frame) => {
      if (!frame.startsWith('{"t":"rename"')) return frame;
      // More often than a frame that fails for a reason of its own is tried.
      if (++asked > 4) return frame;
      if (how === "a refusal") w.relay.inject(w.mesh, JSON.stringify({ t: "error", code: "limited", message: "slow down", ref: "rename" }));
      return undefined;
    };
    const { acks } = asks(w, s);
    await w.peer.send("#ops", "ASKED FOR AGAIN");
    await until(() => asked === 1, 5000);
    await until(async () => (await texts(s)).includes("ASKED FOR AGAIN") || asked > 1, 10_000);
    expect([acks(), waiting(w)]).toEqual([0, 1]);
    await until(async () => (await texts(s)).includes("ASKED FOR AGAIN"), 25_000);
  }, 40_000);

  it("asks nothing when a join that was asked for before has listed the room", async () => {
    const w = await world("key");
    const s = await ready(await w.open());
    await s.joinRoom("#ops");
    s.state = { ...s.state, rooms: [] };
    let answer: (() => void) | undefined;
    w.relay.toClient = (frame, conn) => (frame.startsWith('{"t":"room.joined","room":"#slow"') ? void (answer = () => w.relay.relays.get(w.mesh)!.conns.get(conn)!.socket.deliver(frame)) : frame);
    const joins = [s.joinRoom("#slow"), s.joinRoom("#ops")];
    await until(() => answer !== undefined);
    const { questions } = asks(w, s);
    const turn = vi.spyOn(s as unknown as { roomTurn(change: () => Promise<unknown>): Promise<unknown> }, "roomTurn");
    await w.peer.send("#ops", "BEHIND THE JOINS");
    await until(() => turn.mock.calls.length === 1);
    w.relay.toClient = undefined;
    answer!();
    await Promise.all(joins);
    await comes(s, "BEHIND THE JOINS");
    expect(questions()).toBe(0);
  }, 30_000);

  it("keeps its new name when it asks as it is renamed, and waits for no join for ever", async () => {
    const w = await world("key");
    const s = await ready(await w.open());
    await s.joinRoom("#ops");
    s.state = { ...s.state, rooms: [] };
    await w.peer.send("#ops", "AS IT IS RENAMED");
    await Promise.all([s.rename("writer"), s.joinRoom("#more"), s.rename("author"), s.leaveRoom("#more")]);
    await comes(s, "AS IT IS RENAMED");
    await s.listPeers();
    const row = (w.relay.relay(w.mesh) as unknown as { store: { getSession(sid: string): { name: string } } }).store.getSession(s.sid);
    expect([s.address, row.name, s.state.rooms, inRoom(w)]).toEqual(["author@one", "author", ["#ops"], ["#ops"]]);
  }, 30_000);

  it("goes by session.json while that is whole, also after a stop between its two files or a run of an older version", async () => {
    const w = await world("key");
    const s = await ready(await w.open());
    const rename = fsOps.rename;
    // The copy is written, and the process stops before the other.
    vi.spyOn(fsOps, "rename").mockImplementation(async (from, to) => {
      if (to === w.old.files.statePath) throw new Error("stopped here");
      return rename(from, to);
    });
    await expect(s.joinRoom("#ops")).rejects.toThrow("stopped here");
    vi.restoreAllMocks();
    const read = async (path: string) => JSON.parse(await fs.readFile(path, "utf8")) as { rooms: string[]; seq: number };
    expect([(await read(w.old.files.copyPath)).rooms, (await read(w.old.files.statePath)).rooms]).toEqual([["#ops"], []]);
    expect((await w.old.files.look())).toMatchObject({ state: { rooms: [] } });
    await s.files.release();
    // What only session.json has is what counts: an older version writes no copy.
    await fs.writeFile(w.old.files.statePath, JSON.stringify({ ...(await read(w.old.files.statePath)), seq: 7 }));
    const next = await w.open();
    expect([next.state.seq, next.state.rooms, (await read(w.old.files.copyPath)).seq]).toEqual([7, [], 7]);
  }, 30_000);

  it.each([["rename", "damaged"], ["write", "gone"]] as const)("is free, and goes on, after a %s that failed as its lost state was made good", async (what, why) => {
    const w = await world("key");
    await lose[why](w.old.files.statePath);
    const rename = fsOps.rename;
    vi.spyOn(fsOps, "rename").mockImplementation(async (from, to) => {
      if (what === "rename" ? from === w.old.files.statePath : to === w.old.files.statePath) throw new Error("stopped here");
      return rename(from, to);
    });
    await expect(w.open()).rejects.toThrow("stopped here");
    vi.restoreAllMocks();
    expect(await w.old.files.holds()).toBe(false);
    const s = await ready(await w.open());
    expect(s.sid).toBe(w.old.sid);
    await s.send("peer@two", "SECOND");
    await comes(w.peer, "SECOND");
  }, 30_000);

  it("is read, and not written, by who only looks at it", async () => {
    const w = await world("key");
    const copy = await fs.readFile(w.old.files.copyPath, "utf8");
    await fs.rm(w.old.files.statePath);
    const id = ulid();
    const entry = { dir: "in" as const, peer: "ci:github:o/r", id, kind: "msg" as const, at: 1, text: "HELD", relayed: true as const, ci: { via: "github" as const, repo: "o/r", ref: "refs/heads/main" } };
    await new HeldBox(w.old.files.heldDir, FS).add({ id, from: "ci:github:o/r", device: "", kind: "msg", at: 1, preview: "n", rendered: "HELD", reason: "policy", entry, ci: { rule: "r" } });
    expect((await listAllHeld(w.old.mesh, FS)).map((r) => r.session)).toEqual(["one-key"]);
    expect(await decideHeld(w.old.mesh, id, "approve", FS, Date.now)).toBe(1);
    expect([await fs.readFile(w.old.files.copyPath, "utf8"), await fs.readFile(w.old.files.statePath, "utf8").catch(() => "none")]).toEqual([copy, "none"]);
    await comes(await w.open(), "HELD");
  }, 30_000);

  /** A held message `p`, as one that the breaker holds or as another, in the session's directory. */
  const hold = async (files: SessionFiles, device: string): Promise<string> => {
    const id = ulid();
    const entry = { dir: "in" as const, peer: "peer@two", device, id, kind: "msg" as const, at: 1, text: "HELD" };
    await new HeldBox(files.heldDir, FS).add({ id, from: "peer@two", device, kind: "msg", at: 1, preview: "n", rendered: "HELD", reason: "breaker", entry });
    return id;
  };

  it.each([["session.json", "approve"], ["session.copy.json", "approve"], ["session.json", "resume"], ["session.copy.json", "resume"]] as const)("is left as it is when a newer version wrote its %s: nothing in it is decided at the command line (%s)", async (file, how) => {
    const w = await world("key");
    const id = await hold(w.old.files, w.peer.device.id);
    const path = join(w.old.files.dir, file);
    await fs.writeFile(path, '{"v":2}');
    const all = async () => {
      const names = (await fs.readdir(w.old.files.dir, { recursive: true, withFileTypes: true })).filter((e) => e.isFile() && !e.name.endsWith(".lock.ns")).map((e) => join(e.parentPath, e.name)).sort();
      return Promise.all(names.map(async (n) => [n, await fs.readFile(n, "utf8")]));
    };
    const before = await all();
    // Another session, which comes after this one in the list, is resumed all the same.
    const other = new SessionFiles(w.old.mesh, ulid(Date.now() + 1000), FS);
    await hold(other, w.peer.device.id);
    const run = how === "approve" ? decideHeld(w.old.mesh, id, "approve", FS, Date.now) : resumeEverywhere(w.old.mesh, "peer@two", FS, Date.now);
    await expect(run).rejects.toThrow(`${file} was written by a newer version of wim`);
    expect(await all()).toEqual(before);
    expect(await new HeldBox(other.heldDir, FS).count()).toBe(how === "approve" ? 1 : 0);
  }, 30_000);

  it.each([["a file it holds", "session.json"], ["a file it holds", "session.copy.json"], ["a message, as it runs", "session.copy.json"]] as const)("gets no approval and no resume of %s left for later when a newer version wrote its %s", async (what, file) => {
    const w = await world("key");
    const { files } = w.old;
    const id = await hold(files, w.peer.device.id);
    const box = new HeldBox(files.heldDir, FS);
    if (what === "a file it holds") await box.add({ ...(await box.get(id))!, kind: "file", fileInfo: { blob: ulid(), name: "note.txt", size: 1, mime: "text/plain", chunks: 1, sha256: "A".repeat(43) } } as never);
    else {
      await fs.writeFile(files.liveLock, String(LIVE_PID));
      cleanup.push(() => fs.rm(files.liveLock, { force: true }));
    }
    await fs.writeFile(join(files.dir, file), '{"v":2}');
    const all = async () => [await fs.readdir(files.heldDir), await fs.readdir(files.controlDir).catch(() => [])];
    const before = await all();
    for (const run of [() => decideHeld(w.old.mesh, id, "approve", FS, Date.now), () => resumeEverywhere(w.old.mesh, "peer@two", FS, Date.now)]) {
      await expect(run()).rejects.toThrow(`${file} was written by a newer version of wim`);
      expect(await all()).toEqual(before);
    }
  }, 30_000);

  it("resumes by itself while this same process runs it, and no write of its own is undone", async () => {
    const w = await world("key");
    const s = await ready(await w.open());
    await hold(s.files, w.peer.device.id);
    const look = SessionFiles.prototype.look;
    // The session saves its next number after the resume read its state, and before that writes.
    vi.spyOn(SessionFiles.prototype, "look").mockImplementation(async function (this: SessionFiles) {
      const saved = await look.call(this);
      if (this !== s.files && this.sid === s.sid) await s.send("peer@two", "MEANWHILE");
      return saved;
    });
    const left = vi.fn();
    const released = await resumeEverywhere(w.old.mesh, "peer@two", FS, Date.now, undefined, undefined, left);
    vi.restoreAllMocks();
    expect((await s.files.load())!.seq).toBe(s.state.seq);
    expect([released, left.mock.calls]).toEqual([0, [[1]]]);
    await comes(s, "HELD");
    await until(async () => (await s.held.count()) === 0);
    expect((await s.spool.unread()).filter((i) => i.rendered.includes("HELD"))).toHaveLength(1);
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

  it.each([["spool", "relayed"], ["relayed", "spool"]] as const)("gives an item the number after the highest one in the %s box, though its state names an older one", async (high, low) => {
    const w = await world("key");
    const dirs = { spool: w.old.files.spoolDir, relayed: join(w.old.files.dir, "relayed") };
    const item = (n: number) => JSON.stringify({ cursor: n, id: ulid(), at: 1, from: "peer@two", kind: "msg", rendered: `ITEM ${n}`, relayed: true });
    for (const [dir, n] of [[dirs[high], 7], [dirs[low], 5]] as const) {
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(join(dir, itemName(n)), item(n));
    }
    await fs.rm(w.old.files.statePath);
    const s = await ready(await w.open());
    await w.peer.send(s.address, "THE NEXT ONE");
    await comes(s, "THE NEXT ONE");
    const all = await s.spool.onDisk();
    expect(Math.min(...all.filter((i) => !i.rendered.startsWith("ITEM")).map((i) => i.cursor))).toBe(8);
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

  it("starts its count below the largest safe number whatever the clock says, and is a new session when none is left", async () => {
    expect(countAbove(3, 0)).toBe(2 ** 40);
    expect(countAbove(3, 1.8e12)).toBe(1.8e12);
    expect(countAbove(3, 8.64e15)).toBe(2 ** 52);
    expect(countAbove(2 ** 52, 0)).toBe(2 ** 52 + 2 ** 32);
    // After a million losses, each with the clock as far ahead as it goes.
    expect(countAbove(2 ** 52 + 1_000_000 * 2 ** 32, 8.64e15)).toBe(2 ** 52 + 1_000_001 * 2 ** 32);
    const w = await world("key");
    const state = (await w.old.files.load())!;
    await fs.rm(w.old.files.statePath);
    for (const [seq, last] of [[Number.MAX_SAFE_INTEGER - 2 ** 33, true], [Number.MAX_SAFE_INTEGER - 2 ** 33 + 1, false]] as const) {
      await fs.writeFile(w.old.files.copyPath, JSON.stringify({ ...state, seq }));
      expect(await w.old.files.look()).toEqual(last ? { state: { ...state, seq }, lost: "gone" } : { none: "gone" });
    }
  });

  it("is a new session when it had ended, as the copy says so", async () => {
    const w = await world("key");
    await (await ready(await w.open())).stop({ ended: true });
    await fs.rm(w.old.files.statePath);
    const next = await ready(await w.open());
    expect([next.sid === w.old.sid, next.address, await notices(next)]).toEqual([false, "one-key@one", []]);
  }, 30_000);

  it("is a new session when it had ended and session.json could not be written with that", async () => {
    const w = await world("key");
    const s = await ready(await w.open());
    const rename = fsOps.rename;
    vi.spyOn(fsOps, "rename").mockImplementation(async (from, to) => {
      if (to === s.files.statePath) throw new Error("disk full");
      return rename(from, to);
    });
    await expect(s.stop({ ended: true })).rejects.toThrow("disk full");
    vi.restoreAllMocks();
    // Another session's copy, restored into this directory, ends nothing.
    const copy = await fs.readFile(s.files.copyPath, "utf8");
    await fs.writeFile(s.files.copyPath, JSON.stringify({ ...JSON.parse(copy), resume: "another" }));
    expect((await s.files.load())!.ended).toBeUndefined();
    await fs.writeFile(s.files.copyPath, copy);
    const next = await ready(await w.open());
    expect([next.sid === s.sid, next.address, await notices(next)]).toEqual([false, "one-key@one", []]);
  }, 30_000);

  it("is not touched while another process runs it", async () => {
    const w = await world("key");
    await fs.rm(w.old.files.statePath);
    const holder = new SessionFiles(w.old.mesh, w.old.sid, { ...FS, pid: LIVE_PID });
    expect(await holder.claim()).toBe(true);
    const s = await w.open();
    expect(s.sid).not.toBe(w.old.sid);
    expect(await holder.look()).toMatchObject({ lost: "gone" });
    await holder.release();
  }, 30_000);

  it.each([
    ["session.json is from a newer version", '{"v":2}', undefined, "session.json was written by a newer version of wim"],
    ["its copy is", undefined, '{"v":2}', "session.copy.json was written by a newer version of wim"],
    ["session.json is damaged and its copy is", "{", '{"v":2}', "session.copy.json was written by a newer version of wim"],
    ["both are", '{"v":2}', '{"v":2}', "session.json was written by a newer version of wim"],
    ["session.json cannot be read", "EIO", undefined, "EIO"],
    ["session.json is damaged and its copy cannot be read", "{", "EIO", "EIO"],
  ] as const)("opens nothing, touches nothing and names the file when %s", async (_what, state, copy, says) => {
    const w = await world("key");
    const paths = [[w.old.files.statePath, state], [w.old.files.copyPath, copy]] as const;
    for (const [path, text] of paths) if (text !== undefined && text !== "EIO") await fs.writeFile(path, text);
    const now = () => Promise.all([...paths.map(([path]) => fs.readFile(path, "utf8")), fs.readdir(w.old.files.dir)]);
    const before = await now();
    const read = fsOps.readFile;
    vi.spyOn(fsOps, "readFile").mockImplementation(async (path) => {
      if (paths.some(([p, text]) => p === path && text === "EIO")) throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
      return read(path);
    });
    await expect(w.open()).rejects.toThrow(says);
    vi.restoreAllMocks();
    expect(await w.old.files.holds()).toBe(false);
    expect(await named(w)).toBe(w.old.sid);
    expect(await now()).toEqual(before);
  }, 30_000);

  it("is opened with a copy that cannot be read, or has none yet, and writes it anew for its owner alone", async () => {
    const w = await world("key");
    const read = fsOps.readFile;
    vi.spyOn(fsOps, "readFile").mockImplementation(async (path) => (path === w.old.files.copyPath ? Promise.reject(Object.assign(new Error("EIO"), { code: "EIO" })) : read(path)));
    await (await w.open()).stop();
    vi.restoreAllMocks();
    await fs.rm(w.old.files.copyPath);
    const s = await w.open();
    expect(s.sid).toBe(w.old.sid);
    expect(JSON.parse(await fs.readFile(w.old.files.copyPath, "utf8"))).toEqual(JSON.parse(await fs.readFile(w.old.files.statePath, "utf8")));
    if (process.platform !== "win32") expect((await fs.stat(w.old.files.copyPath)).mode & 0o777).toBe(0o600);
  }, 30_000);

  it.each([{ seq: undefined }, { seq: null }, { seq: -1 }, { seq: "1" }, { seq: 1.5 }, { rooms: undefined }, { rooms: "#ops" }])("counts a state with %j as damaged, and its next message arrives", async (bad) => {
    const w = await world("key");
    const texts = async () => JSON.stringify(await w.peer.spool.unread());
    await until(async () => (await texts()).includes("FIRST"), 5000, "the first message");
    await fs.writeFile(w.old.files.statePath, JSON.stringify({ ...(await w.old.files.load())!, ...bad }));
    expect(await w.old.files.look()).toMatchObject({ lost: "damaged" });
    const s = await w.open();
    s.start();
    await s.ready(5000);
    await s.send("peer@two", "SECOND");
    await until(async () => (await texts()).includes("SECOND"), 5000, "the next message");
  }, 30_000);

  it.each(['null', '"text"', '{"v":"2"}', '{"v":1}', '{"v":1,"v":2}', ""])("counts a state file with %j as damaged", async (text) => {
    const files = new SessionFiles(new MeshFiles(await scratch("look"), FS), ulid(), FS);
    expect(await files.look()).toEqual({ none: "gone" });
    await fs.mkdir(files.dir, { recursive: true });
    await fs.writeFile(files.statePath, text);
    expect([await files.look(), await files.load()]).toEqual([{ none: "damaged" }, undefined]);
  });

  it("reads every state file that a released version wrote as whole", async () => {
    const { made: _made, ...versions } = JSON.parse(await fs.readFile(join(import.meta.dirname, "fixtures", "session-states.json"), "utf8")) as Record<string, SessionState[]>;
    expect(Object.keys(versions)).toEqual(["1.0.0", "1.0.1", "1.2.1", "2.0.0", "2.3.0"]);
    for (const [version, states] of Object.entries(versions)) for (const state of states) expect(parseSessionState(state), version).toEqual(state);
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
