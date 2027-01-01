// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// `wim inbox` and another command that open the same CLI session at the same moment (issue #486):
// the inbox reads the mail that waits in that session, or says that it is busy. It never opens a
// second session. Each test forces the order, so nothing here depends on how fast a run is.

import { promises as fs } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MeshSession } from "../src/client.ts";
import { claimLock, fsOps, releaseLock } from "../src/fsx.ts";
import { MeshFiles } from "../src/mesh.ts";
import { listSessions, SessionFiles, SessionKeys } from "../src/session.ts";
import { writePoll } from "../src/standby.ts";
import { FakeCodex } from "./codex-fake.ts";
import { FS, LIVE_PID, makeMesh, openSession, RelayHarness, run, said, scratch, sessionOpts, term, type TestDevice } from "./helpers.ts";

const NAME = "codex-headless";
const BUSY = `${NAME} is busy with another wim command on this device (a \`wim send --wait\`, say): try again when it ends, or use --as <name>.`;
/** Another process of this device, as the lock files show it. */
const OTHER = { ...FS, pid: LIVE_PID };

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const c of cleanup.splice(0)) await c();
});

/** A device with one message waiting in its session NAME, which no process runs now. */
async function waiting() {
  const relay = new RelayHarness();
  const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
  const one = devices[0]!;
  expect(await run(term(one.root, relay), "inbox", "--as", NAME)).toBe(0);
  const peer = await openSession(devices[1]!, mesh, relay, { name: "peer" });
  cleanup.push(() => peer.stop());
  await peer.ready(5000);
  expect((await peer.send(`${NAME}@one`, "PEER TEXT")).results[0]!.status).toBe("queued");
  return { relay, mesh, one };
}

const filesOf = (one: TestDevice, mesh: string): MeshFiles => new MeshFiles(one.home.meshDir(mesh), FS);

/** The sessions this device has under `name`, one a second opener got (`<name>-2`) included. */
async function named(mesh: MeshFiles, name: string): Promise<Array<{ files: SessionFiles; name: string }>> {
  const all = await Promise.all((await listSessions(mesh)).map(async (sid) => ({ files: new SessionFiles(mesh, sid, FS), name: (await new SessionFiles(mesh, sid, FS).load())!.name })));
  return all.filter((s) => s.name.startsWith(name));
}
const names = async (mesh: MeshFiles, name = NAME): Promise<string[]> => (await named(mesh, name)).map((s) => s.name);

/**
 * Holds the command of the other process, about to open the session, until the one of this process
 * has looked for the session too: it is about to open it as well, or it waits for the other. This
 * process's command then goes on only once the other has the session.
 */
function sameMoment(): { firstIsThere: Promise<void> } {
  let arrived!: () => void;
  let looked!: () => void;
  let opened!: () => void;
  const firstIsThere = new Promise<void>((resolve) => (arrived = resolve));
  const bothLooked = new Promise<void>((resolve) => (looked = resolve));
  const firstOpened = new Promise<void>((resolve) => (opened = resolve));
  const lookup = SessionKeys.prototype.lookup;
  vi.spyOn(SessionKeys.prototype, "lookup").mockImplementation(async function (this: SessionKeys, key: string) {
    if ((this as unknown as { env: { pid: number } }).env.pid === LIVE_PID) {
      arrived();
      await bothLooked;
    } else {
      looked();
      await firstOpened;
    }
    return lookup.call(this, key);
  });
  const save = SessionFiles.prototype.save;
  vi.spyOn(SessionFiles.prototype, "save").mockImplementation(async function (this: SessionFiles, state) {
    await save.call(this, state);
    opened();
  });
  const sleep = fsOps.sleep;
  vi.spyOn(fsOps, "sleep").mockImplementation((ms) => {
    looked();
    return sleep(ms);
  });
  return { firstIsThere };
}

describe("wim inbox while another process opens the session", () => {
  it("waits for a check of the Codex waker that starts at the same moment, and prints what waits", async () => {
    const { relay, mesh, one } = await waiting();
    const codexHome = await scratch("cxh");
    await fs.writeFile(join(codexHome, "config.toml"), '[analytics]\nenabled = false\n[feedback]\nenabled = false\n[otel]\nmetrics_exporter = "none"\n');
    const f = await FakeCodex.start();
    cleanup.push(() => f.stop());
    f.threads([{ id: "thread-1", status: "idle" }]);
    f.turns("turn-1");
    const { firstIsThere } = sameMoment();
    const waker = term(one.root, relay, { pid: LIVE_PID, codexSocket: f.path }, { CODEX_HOME: codexHome });
    const waking = run(waker, "codex", "panel-wake", "--as", NAME);
    await firstIsThere;
    const t = term(one.root, relay);
    expect(await run(t, "inbox", "--as", NAME)).toBe(0);
    waker.stop.abort();
    expect(await waking).toBe(0);
    expect(said(t)).toContain("PEER TEXT");
    expect(await names(filesOf(one, mesh))).toEqual([NAME]);
  }, 30_000);

  it("is not run twice at once: the second one says that the session is busy, also when it is new", async () => {
    for (const isNew of [false, true]) {
      const { relay, mesh, one } = await waiting();
      const name = isNew ? "fresh" : NAME;
      const { firstIsThere } = sameMoment();
      const a = term(one.root, relay, { pid: LIVE_PID });
      const first = run(a, "inbox", "--as", name);
      await firstIsThere;
      const b = term(one.root, relay);
      const second = run(b, "inbox", "--as", name);
      expect([await first, await second], name).toEqual([0, 3]);
      expect(said(a)).toContain(isNew ? "Nothing new for fresh@one." : "PEER TEXT");
      expect(b.out).toEqual([BUSY.replace(NAME, name)]);
      expect(await names(filesOf(one, mesh), name)).toEqual([name]);
      vi.restoreAllMocks();
    }
  }, 30_000);

  it("waits for a waker of an earlier version, which takes the session after the inbox saw it free", async () => {
    const { relay, mesh, one } = await waiting();
    const { files } = (await named(filesOf(one, mesh), NAME))[0]!;
    const claim = SessionFiles.prototype.claim;
    let took = false;
    vi.spyOn(SessionFiles.prototype, "claim").mockImplementation(async function (this: SessionFiles) {
      if (!took) {
        took = true;
        expect(await claimLock(files.liveLock, OTHER)).toBe(true);
        await writePoll(files, { every: 15_000 }, Date.now(), OTHER);
      }
      return claim.call(this);
    });
    // Its check is over once the inbox has asked whether it is one.
    const held = SessionFiles.prototype.isLiveElsewhere;
    vi.spyOn(SessionFiles.prototype, "isLiveElsewhere").mockImplementation(async function (this: SessionFiles) {
      const live = await held.call(this);
      if (took && live) await releaseLock(files.liveLock, OTHER);
      return live;
    });
    const t = term(one.root, relay);
    expect(await run(t, "inbox", "--as", NAME)).toBe(0);
    expect(took).toBe(true);
    expect(said(t)).toContain("PEER TEXT");
    expect(await names(filesOf(one, mesh))).toEqual([NAME]);
  }, 30_000);

  it("says at once why a session cannot be opened when nothing holds it", async () => {
    const { relay, mesh, one } = await waiting();
    await (await openSession(one, mesh, relay, { name: "tab", kind: "claude-code" })).stop();
    const t = term(one.root, relay);
    expect(await run(t, "inbox", "--as", "tab", "--take")).toBe(1);
    expect(said(t)).toContain("cannot take tab@one: it belongs to a session of another kind on this device (claude-code)");
  }, 30_000);
});

/** The relay's rows for the sessions of device `one` that did not end, by name. */
function atRelay(relay: RelayHarness, mesh: string, one: TestDevice): string[] {
  const inner = relay.relays.get(mesh)!.relay as unknown as { store: { sessionsOf(device: string): Array<{ name: string; ended: number | null }> } };
  return inner.store.sessionsOf(one.device.id).filter((s) => s.ended === null && s.name.startsWith(NAME)).map((s) => s.name);
}

/** The session id that the key of `name` stands for. */
const keyOf = async (mesh: MeshFiles, name = NAME): Promise<string | undefined> => (await new SessionKeys(mesh, FS, Date.now).lookup(`cli:${name}`))?.sid;

describe("a name that another terminal session of this device has at the relay", () => {
  /** A mesh where no session has NAME yet, and a peer that writes to it. */
  async function unused() {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const peer = await openSession(devices[1]!, mesh, relay, { name: "peer" });
    cleanup.push(() => peer.stop());
    await peer.ready(5000);
    return { relay, mesh, one: devices[0]!, peer, files: filesOf(devices[0]!, mesh) };
  }
  type World = Awaited<ReturnType<typeof unused>>;

  /** A client of an earlier version, in another process: it opens NAME with no lock. */
  const older = (w: World) => openSession(w.one, w.mesh, w.relay, { name: NAME, kind: "cli", env: OTHER, sessionKey: `cli:${NAME}` });

  /** Lets such a client make the session once this process's command has found no key for it, and leave mail in it. */
  function olderFirst(w: World): void {
    const lookup = SessionKeys.prototype.lookup;
    let reads = 0;
    const spy = vi.spyOn(SessionKeys.prototype, "lookup").mockImplementation(async function (this: SessionKeys, key: string) {
      const found = await lookup.call(this, key);
      if (key === `cli:${NAME}` && ++reads === 2) {
        spy.mockRestore();
        expect(found).toBeUndefined();
        await (await older(w)).stop();
        expect((await w.peer.send(`${NAME}@one`, "WAITING MAIL")).results[0]!.status).toBe("queued");
      }
      return found;
    });
  }

  it("is busy when an earlier version made it at the same moment, and never takes the second session for it", async () => {
    for (const command of ["inbox", "watch"]) {
      const w = await unused();
      olderFirst(w);
      const t = term(w.one.root, w.relay);
      // A watch that started all the same would end at once.
      if (command === "watch") t.stop.abort();
      expect(await run(t, command, "--as", NAME), command).toBe(command === "watch" ? 1 : 3);
      expect(said(t)).toBe(command === "watch" ? `wim: ${BUSY.slice(0, -1)}` : BUSY);
      // The second one stays, offline, under the name it got. No key stands for it, so the first one gets it.
      expect(atRelay(w.relay, w.mesh, w.one).sort()).toEqual([NAME, `${NAME}-2`]);
      const first = (await named(w.files, NAME)).find((s) => s.name === NAME)!.files.sid;
      expect(await keyOf(w.files)).toBeUndefined();
      const again = term(w.one.root, w.relay);
      expect(await run(again, "inbox", "--as", NAME)).toBe(0);
      expect(said(again)).toContain("WAITING MAIL");
      expect(await keyOf(w.files)).toBe(first);
      // A key that another process wrote since is not the second session's to take away.
      await new SessionKeys(w.files, FS, Date.now).forget(`cli:${NAME}`, "01J00000000000000000000000");
      expect(await keyOf(w.files)).toBe(first);
    }
  }, 30_000);

  it("keeps what the relay accepted for the second session but had not delivered when it stopped", async () => {
    const w = await unused();
    olderFirst(w);
    const putAside = MeshSession.prototype.putAside;
    let undelivered = 0;
    vi.spyOn(MeshSession.prototype, "putAside").mockImplementation(async function (this: MeshSession) {
      w.relay.toClient = (text) => (text.startsWith('{"t":"deliver"') ? (undelivered++, undefined) : text);
      expect((await w.peer.send(`${NAME}-2@one`, "TO THE SECOND")).results[0]!.status).toBe("routed");
      await putAside.call(this);
      w.relay.toClient = undefined;
    });
    expect(await run(term(w.one.root, w.relay), "inbox", "--as", NAME)).toBe(3);
    expect(undelivered).toBe(1);
    vi.restoreAllMocks();
    for (const [name, text, other] of [[NAME, "WAITING MAIL", "TO THE SECOND"], [`${NAME}-2`, "TO THE SECOND", "WAITING MAIL"]] as const) {
      const t = term(w.one.root, w.relay);
      expect(await run(t, "inbox", "--as", name)).toBe(0);
      expect(said(t)).toContain(text);
      expect(said(t)).not.toContain(other);
    }
  }, 30_000);

  it("says that its files are not here when nobody here can open it, and works again once the relay let it go", async () => {
    const w = await unused();
    const lost = await older(w);
    await fs.rm(lost.files.dir, { recursive: true });
    await new SessionKeys(w.files, FS, Date.now).forget(`cli:${NAME}`, lost.sid);
    // Still connected: another process has it, so it may end.
    const busy = term(w.one.root, w.relay);
    busy.stop.abort();
    expect(await run(busy, "watch", "--as", NAME)).toBe(1);
    expect(said(busy)).toBe(`wim: ${BUSY.slice(0, -1)}`);
    await lost.stop();
    await fs.rm(lost.files.dir, { recursive: true, force: true });
    const t = term(w.one.root, w.relay);
    expect(await run(t, "inbox", "--as", NAME)).toBe(1);
    expect(said(t)).toBe(
      `wim: ${NAME}@one belongs to an offline session of this device whose files are not in this state directory (${w.files.dir}), so what waits for it cannot be read here. The relay frees the name once that session was offline for 24 hours and nothing waits for it. Until then, use another name with --as <name>.`,
    );
    // However often it is tried, by the waker too, one session is put aside and no more.
    expect((await w.peer.send(`${NAME}-2@one`, "TO THE SECOND")).results[0]!.status).toBe("queued");
    const codexHome = await scratch("cxh");
    await fs.writeFile(join(codexHome, "config.toml"), '[analytics]\nenabled = false\n[feedback]\nenabled = false\n[otel]\nmetrics_exporter = "none"\n');
    const f = await FakeCodex.start();
    cleanup.push(() => f.stop());
    f.threads([{ id: "thread-1", status: "idle" }]);
    for (let i = 0; i < 10; i++) {
      const command = [["inbox"], ["watch"], ["codex", "panel-wake", "--once"]][i % 3]!;
      const again = term(w.one.root, w.relay, { codexSocket: f.path }, { CODEX_HOME: codexHome });
      // A watch that started all the same would end at once.
      if (command[0] === "watch") again.stop.abort();
      await run(again, ...command, "--as", NAME);
      expect(said(again)).toContain("whose files are not in this state directory");
    }
    expect(atRelay(w.relay, w.mesh, w.one).sort()).toEqual([NAME, `${NAME}-2`]);
    expect(await names(w.files)).toEqual([`${NAME}-2`]);
    // What came for the one put aside is read under its own name.
    const second = term(w.one.root, w.relay);
    expect(await run(second, "inbox", "--as", `${NAME}-2`)).toBe(0);
    expect(said(second)).toContain("TO THE SECOND");
    // A day later.
    w.relay.now = () => Date.now() + 25 * 3_600_000;
    w.relay.tick();
    // A watch takes back a session of its folder: never the one put aside.
    const watching = term(w.one.root, w.relay, { now: w.relay.now });
    watching.stop.abort();
    expect(await run(watching, "watch", "--as", NAME)).toBe(0);
    const later = term(w.one.root, w.relay, { now: w.relay.now });
    expect(await run(later, "inbox", "--as", NAME)).toBe(0);
    expect(said(later)).toBe(`Nothing new for ${NAME}@one.`);
    expect((await names(w.files)).sort()).toEqual([NAME, `${NAME}-2`]);
  }, 30_000);

  /** NAME's files are lost and its session is offline at the relay; one try put its own session aside. */
  async function aside(w: World) {
    const lost = await older(w);
    await lost.stop();
    await fs.rm(lost.files.dir, { recursive: true });
    const keys = new SessionKeys(w.files, FS, () => w.relay.now());
    await keys.forget(`cli:${NAME}`, lost.sid);
    expect(await run(term(w.one.root, w.relay), "inbox", "--as", NAME)).toBe(1);
    return { keys, second: (await keys.lookup(`aside:${NAME}`))! };
  }

  it("asks with the session put aside or not at all, and ends nothing, while another command reads that one", async () => {
    const w = await unused();
    const { second } = await aside(w);
    const reading = await openSession(w.one, w.mesh, w.relay, { name: `${NAME}-2`, kind: "cli", env: OTHER, sessionKey: `aside:${NAME}` });
    expect(reading.sid).toBe(second.sid);
    const before = w.relay.sentByClients.length;
    const sessions = await listSessions(w.files);
    const t = term(w.one.root, w.relay);
    expect(await run(t, "inbox", "--as", NAME, "--take")).toBe(3);
    expect(said(t)).toBe(BUSY);
    // It did not even connect.
    expect(w.relay.sentByClients.slice(before).filter((x) => x.includes('"t":"auth"'))).toEqual([]);
    expect(await listSessions(w.files)).toEqual(sessions);
    // A send needs no session of that name to itself: it goes on, as beside any terminal session.
    const s = term(w.one.root, w.relay);
    expect(await run(s, "send", "peer@two", "hello", "--as", NAME)).toBe(0);
    await reading.stop();
    // Free again: the next try asks with it, without claiming or ending it, and a send still goes on.
    const again = term(w.one.root, w.relay);
    expect(await run(again, "inbox", "--as", NAME, "--take")).toBe(1);
    expect(await run(s, "send", "peer@two", "hello", "--as", NAME)).toBe(0);
    expect(w.relay.sentByClients.slice(before).filter((x) => x.includes('"ended":true'))).toEqual([]);
    const saved = (await new SessionFiles(w.files, second.sid, FS).load())!;
    expect([saved.name, saved.claims]).toEqual([`${NAME}-2`, undefined]);
  }, 30_000);

  it("says why when it cannot connect to ask, and keeps the session put aside", async () => {
    const w = await unused();
    const { keys, second } = await aside(w);
    w.relay.down = true;
    const t = term(w.one.root, w.relay, { connectMs: 100 });
    expect(await run(t, "inbox", "--as", NAME)).toBe(1);
    expect(said(t)).toMatch(/^wim: .* \(conn/);
    expect((await keys.lookup(`aside:${NAME}`))?.sid).toBe(second.sid);
  }, 30_000);

  it("never answers for the name with the session put aside, also when the command died as it did that", async () => {
    const w = await unused();
    const { keys, second } = await aside(w);
    expect((await w.peer.send(`${NAME}-2@one`, "TO THE SECOND")).results[0]!.status).toBe("queued");
    // Left by a command that died between the two: the key, and the name the session first asked for.
    await keys.remember(`cli:${NAME}`, second.sid, second.resume);
    const files = new SessionFiles(w.files, second.sid, FS);
    await files.save({ ...(await files.load())!, asked: NAME, cwd: "/work" });
    w.relay.now = () => Date.now() + 25 * 3_600_000;
    w.relay.tick();
    const t = term(w.one.root, w.relay, { now: w.relay.now, cwd: "/work" });
    t.stop.abort();
    expect(await run(t, "watch", "--as", NAME)).toBe(0);
    const r = term(w.one.root, w.relay, { now: w.relay.now, cwd: "/work" });
    expect(await run(r, "inbox", "--as", NAME)).toBe(0);
    expect(said(r)).toBe(`Nothing new for ${NAME}@one.`);
    expect(await keyOf(w.files)).not.toBe(second.sid);
    expect((await files.load())!.name).toBe(`${NAME}-2`);
  }, 30_000);

  it("reopens exactly the session it is given", async () => {
    const w = await unused();
    const made = await older(w);
    const o = sessionOpts(w.one, w.mesh, w.relay, { name: "other", kind: "cli" });
    expect(await MeshSession.reopen(o, made.state)).toBeUndefined();
    await made.stop();
    // Its file cannot be read: what was read before stands.
    await fs.writeFile(made.files.statePath, "{");
    const back = (await MeshSession.reopen({ ...o, sessionKey: "k" }, made.state))!;
    expect([back.sid, back.state.name, back.takenOver]).toEqual([made.sid, NAME, false]);
    await back.stop();
  }, 30_000);

  it("goes on with a session this device has had under another name", async () => {
    const w = await unused();
    const lost = await older(w);
    await fs.rm(lost.files.dir, { recursive: true });
    await new SessionKeys(w.files, FS, Date.now).forget(`cli:${NAME}`, lost.sid);
    const second = await older(w);
    expect(second.address).toBe(`${NAME}-2@one`);
    await second.stop();
    expect((await w.peer.send(`${NAME}-2@one`, "FOR THE OLD NAME")).results[0]!.status).toBe("queued");
    const t = term(w.one.root, w.relay);
    expect(await run(t, "inbox", "--as", NAME)).toBe(0);
    expect(said(t)).toContain("FOR THE OLD NAME");
    await lost.stop();
  }, 30_000);
});

describe("the wait for a session's name", () => {
  it("holds up no command under another name, and a name that is kept counts as the one it becomes", async () => {
    const { relay, mesh, one } = await waiting();
    const files = filesOf(one, mesh);
    expect(await claimLock(files.openLock(NAME), OTHER)).toBe(true);
    let slept = 0;
    const sleep = fsOps.sleep;
    vi.spyOn(fsOps, "sleep").mockImplementation((ms) => ((slept += ms), sleep(ms)));
    const t = term(one.root, relay);
    expect(await run(t, "send", "peer@two", "hello", "--as", "writer")).toBe(0);
    // Short waits for the files every session shares, never one for the other name's lock.
    expect(slept).toBeLessThan(1000);
    await releaseLock(files.openLock(NAME), OTHER);
    // `approvals` is kept for `wim approvals serve`: a command gets `approvals-1`.
    expect(await run(t, "inbox", "--as", "approvals")).toBe(0);
    const { files: held } = (await named(files, "approvals-1"))[0]!;
    expect(await claimLock(held.liveLock, OTHER)).toBe(true);
    const b = term(one.root, relay);
    expect(await run(b, "inbox", "--as", "approvals")).toBe(3);
    expect(await names(files, "approvals")).toEqual(["approvals-1"]);
    await releaseLock(held.liveLock, OTHER);
  }, 30_000);

  it("ends after 5 seconds in all, by a clock that does not go back, whatever it waits for", async () => {
    const { relay, mesh, one } = await waiting();
    const files = filesOf(one, mesh);
    const { files: session } = (await named(files, NAME))[0]!;
    await writePoll(session, { every: 15_000 }, Date.now(), OTHER);
    let clock = 1000;
    let wall = 0;
    const real = Date.now;
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    // The wall clock goes back a minute at each wait.
    vi.spyOn(Date, "now").mockImplementation(() => real() - wall);
    for (const waits of ["the lock", "a check", "the lock, then a check"]) {
      const lock = files.openLock(NAME);
      if (waits !== "a check") expect(await claimLock(lock, OTHER)).toBe(true);
      if (waits !== "the lock") expect(await claimLock(session.liveLock, OTHER)).toBe(true);
      const from = clock;
      let freed = false;
      const sleep = vi.spyOn(fsOps, "sleep").mockImplementation(async (ms) => {
        clock += ms;
        wall += 60_000;
        if (waits === "the lock, then a check" && !freed && clock - from > 3000) {
          freed = true;
          await releaseLock(lock, OTHER);
        }
      });
      const t = term(one.root, relay);
      expect(await run(t, "inbox", "--as", NAME), waits).toBe(3);
      expect(said(t)).toBe(BUSY);
      // The last wait may pass the limit by its own length.
      expect(clock - from, waits).toBeGreaterThan(5000);
      expect(clock - from, waits).toBeLessThanOrEqual(5050);
      sleep.mockRestore();
      await releaseLock(lock, OTHER);
      await releaseLock(session.liveLock, OTHER);
    }
  }, 30_000);

  it("refuses a watch that loses the name after it looked", async () => {
    const { relay, mesh, one } = await waiting();
    const files = filesOf(one, mesh);
    const { files: session } = (await named(files, NAME))[0]!;
    const live = SessionFiles.prototype.isLiveElsewhere;
    let looks = 0;
    vi.spyOn(SessionFiles.prototype, "isLiveElsewhere").mockImplementation(async function (this: SessionFiles) {
      const held = await live.call(this);
      // Free at both of the watch's own looks; taken before it opens the session.
      if (this.sid === session.sid && ++looks === 2) expect(await claimLock(session.liveLock, OTHER)).toBe(true);
      return held;
    });
    const t = term(one.root, relay);
    // A watch that started all the same would end at once.
    t.stop.abort();
    expect(await run(t, "watch", "--as", NAME)).toBe(1);
    expect(looks).toBeGreaterThan(2);
    expect(said(t)).toBe(`wim: ${BUSY.slice(0, -1)}`);
    expect(await names(files)).toEqual([NAME]);
    expect(atRelay(relay, mesh, one)).toEqual([NAME]);
    await releaseLock(session.liveLock, OTHER);
  }, 30_000);
});
