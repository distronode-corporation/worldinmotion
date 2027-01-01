// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// `wim inbox` and another command that open the same CLI session at the same moment (issue #486):
// the inbox reads the mail that waits in that session, or says that it is busy. It never opens a
// second session. Each test forces the order, so nothing here depends on how fast a run is.

import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MeshSession } from "../src/client.ts";
import { claimLock, fsOps, releaseLock } from "../src/fsx.ts";
import { MeshFiles } from "../src/mesh.ts";
import { listSessions, SessionFiles, SessionKeys } from "../src/session.ts";
import { writePoll } from "../src/standby.ts";
import { FakeCodex } from "./codex-fake.ts";
import { Spool } from "../src/spool.ts";
import { FS, LIVE_PID, makeMesh, openSession, RelayHarness, run, said, scratch, sessionOpts, term, until, type TestDevice } from "./helpers.ts";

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

describe("a terminal session whose state file is no state", () => {
  it("goes on when it is damaged, says so once and prints what waited at the relay", async () => {
    const { relay, mesh, one } = await waiting();
    const files = filesOf(one, mesh);
    const [old] = await named(files, NAME);
    const before = await listSessions(files);
    await fs.writeFile(old!.files.statePath, "{");
    const t = term(one.root, relay);
    expect(await run(t, "inbox", "--as", NAME)).toBe(0);
    expect(said(t)).toContain("PEER TEXT");
    expect(t.err.filter((l) => l.startsWith(`wim: this session goes on as ${NAME}@one`) && l.includes(`${old!.files.statePath}.damaged`))).toHaveLength(1);
    const again = term(one.root, relay);
    expect(await run(again, "inbox", "--as", NAME)).toBe(0);
    expect(said(again)).not.toContain("goes on as");
    expect(await listSessions(files)).toEqual(before);
    // The ones that look through every session go on too.
    expect(await run(term(one.root, relay), "held", "list")).toBe(0);
  }, 30_000);

  it("is left alone when a newer version wrote it: the command says so and makes no session", async () => {
    const { relay, mesh, one } = await waiting();
    const files = filesOf(one, mesh);
    const [old] = await named(files, NAME);
    const before = (await listSessions(files)).length;
    await fs.writeFile(old!.files.statePath, '{"v":2}');
    for (let i = 0; i < 2; i++) {
      const t = term(one.root, relay);
      expect(await run(t, "inbox", "--as", NAME)).toBe(1);
      expect(said(t)).toContain("was written by a newer version of wim");
    }
    expect((await listSessions(files)).length).toBe(before);
  }, 30_000);
});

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
function atRelay(relay: RelayHarness, mesh: string, one: TestDevice, start = NAME): string[] {
  const inner = relay.relays.get(mesh)!.relay as unknown as { store: { sessionsOf(device: string): Array<{ name: string; ended: number | null }> } };
  return inner.store.sessionsOf(one.device.id).filter((s) => s.ended === null && s.name.startsWith(start)).map((s) => s.name);
}

/** The session id that the key of `name` stands for. */
const keyOf = async (mesh: MeshFiles, name = NAME): Promise<string | undefined> => (await new SessionKeys(mesh, FS, Date.now).lookup(`cli:${name}`))?.sid;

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

/** Has the peer write to this process's session `to` as it stops: the relay takes the message, the session never gets it. */
function replyWhileClosing(w: World, to: string, text: string): { undelivered: number } {
  const seen = { undelivered: 0 };
  const stop = MeshSession.prototype.stop;
  let once = false;
  vi.spyOn(MeshSession.prototype, "stop").mockImplementation(async function (this: MeshSession, opts) {
    if (once || this.address !== `${to}@one`) return stop.call(this, opts);
    once = true;
    w.relay.toClient = (frame) => (frame.startsWith('{"t":"deliver"') ? (seen.undelivered++, undefined) : frame);
    expect((await w.peer.send(`${to}@one`, text)).results[0]!.status).toBe("routed");
    await stop.call(this, opts);
    w.relay.toClient = undefined;
  });
  return seen;
}

describe("a name that another terminal session of this device has at the relay", () => {
  /** Lets such a client make the session once this process's command has found no key for it, and leave mail in it. */
  function olderFirst(w: World): void {
    const lookup = SessionKeys.prototype.lookup;
    let reads = 0;
    const spy = vi.spyOn(SessionKeys.prototype, "lookup").mockImplementation(async function (this: SessionKeys, key: string) {
      const found = await lookup.call(this, key);
      if (key === `cli:${NAME}` && ++reads === 3) {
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
    const closing = replyWhileClosing(w, `${NAME}-2`, "TO THE SECOND");
    expect(await run(term(w.one.root, w.relay), "inbox", "--as", NAME)).toBe(3);
    expect(closing.undelivered).toBe(1);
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

  it("asks with the session put aside however long ago that was, also when its state is lost, and with one new one when it is over", async () => {
    const w = await unused();
    const tab = await openSession(w.one, w.mesh, w.relay, { name: NAME, kind: "claude-code", env: OTHER });
    cleanup.push(() => tab.stop());
    const inbox = () => run(term(w.one.root, w.relay), "inbox", "--as", NAME);
    const count = async () => (await listSessions(w.files)).length;
    const aside = async () => new SessionFiles(w.files, (await new SessionKeys(w.files, FS, Date.now).lookup(`aside:${NAME}`))!.sid, FS);
    expect(await inbox()).toBe(1);
    const first = await aside();
    const before = await count();
    // Eight days later: any look-up drops the mappings that expired.
    await new SessionKeys(w.files, FS, () => Date.now() + 8 * 86_400_000).lookup("another");
    expect(await inbox()).toBe(1);
    expect([(await aside()).sid, await count()]).toEqual([first.sid, before]);
    await first.save({ ...(await first.load())!, ended: true });
    expect(await inbox()).toBe(1);
    const second = await aside();
    expect([second.sid === first.sid, await count()]).toEqual([false, before + 1]);
    await fs.rm(second.statePath);
    for (let i = 0; i < 2; i++) expect(await inbox()).toBe(1);
    expect([(await aside()).sid, await count()]).toEqual([second.sid, before + 1]);
    // With its copy lost too it is over: one new session, and no more.
    await fs.rm(second.dir, { recursive: true });
    for (let i = 0; i < 2; i++) expect(await inbox()).toBe(1);
    expect([(await aside()).sid === second.sid, await count()]).toEqual([false, before + 1]);
  }, 30_000);

  it.each([["open", false], ["open", true], ["send", true]] as const)("leaves no session busy when its %s lock cannot be removed (another command has the name: %s)", async (which, taken) => {
    const w = await unused();
    const holder = taken ? await older(w) : undefined;
    cleanup.push(() => holder?.stop());
    const lock = which === "send" ? w.files.sendLock(NAME) : w.files.openLock(NAME);
    const rm = fsOps.rm;
    let failed = 0;
    vi.spyOn(fsOps, "rm").mockImplementation(async (path) => {
      if (path === lock && failed++ === 0) throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
      return rm(path);
    });
    const t = term(w.one.root, w.relay);
    expect(await run(t, "send", "peer@two", "hello", "--as", NAME)).toBe(1);
    expect(said(t)).toContain("EIO");
    vi.restoreAllMocks();
    for (const s of await named(w.files, NAME)) expect(await s.files.holds()).toBe(false);
    await releaseLock(lock, FS);
    expect(await run(term(w.one.root, w.relay), "send", "peer@two", "hello", "--as", NAME)).toBe(0);
  }, 30_000);

  it("tells of the answers to a send as `approvals` under the name that had", async () => {
    const w = await unused();
    const holder = await openSession(w.one, w.mesh, w.relay, { name: "approvals-1", kind: "cli", env: OTHER, sessionKey: "cli:approvals-1" });
    cleanup.push(() => holder.stop());
    const send = () => run(term(w.one.root, w.relay), "send", "peer@two", "hello", "--as", "approvals");
    expect(await send()).toBe(0);
    expect((await w.peer.send("approvals-1-2@one", "ANSWER")).results[0]!.status).toBe("queued");
    // The next send brings it to this device.
    expect(await send()).toBe(0);
    await holder.stop();
    const t = term(w.one.root, w.relay);
    expect(await run(t, "inbox", "--as", "approvals")).toBe(0);
    expect(t.err.join("\n")).toContain("`wim inbox --as approvals-1-2` shows 1");
  }, 30_000);

  it("reopens exactly the session it is given", async () => {
    const w = await unused();
    const made = await older(w);
    const o = sessionOpts(w.one, w.mesh, w.relay, { name: "other", kind: "cli" });
    expect(await MeshSession.reopen(o, made.sid)).toBeUndefined();
    await made.stop();
    // Its state is damaged or gone, its copy too, or the session is over: it is not opened, and not kept busy.
    const state = (await made.files.load())!;
    await fs.rm(made.files.copyPath);
    await fs.writeFile(made.files.statePath, "{");
    expect(await MeshSession.reopen(o, made.sid)).toBeUndefined();
    await fs.rm(made.files.statePath);
    expect(await MeshSession.reopen(o, made.sid)).toBeUndefined();
    await made.files.save({ ...state, ended: true });
    expect(await MeshSession.reopen(o, made.sid)).toBeUndefined();
    // The state of another session, restored into this one's directory.
    await made.files.save({ ...state, sid: "01J0000000000000000000000A" });
    expect(await MeshSession.reopen(o, made.sid)).toBeUndefined();
    expect(await made.files.holds()).toBe(false);
    await made.files.save(state);
    const back = (await MeshSession.reopen({ ...o, sessionKey: "k" }, made.sid))!;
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

describe("a send while another command has the name", () => {
  /** Each session at the relay and each here, by name, and the session each of these keys stands for. */
  async function state(w: World, ...keys: string[]) {
    const k = new SessionKeys(w.files, FS, () => w.relay.now());
    const all = await named(w.files, NAME);
    const nameOf = async (key: string): Promise<string | undefined> => {
      const sid = (await k.lookup(key))?.sid;
      return sid === undefined ? undefined : all.find((s) => s.files.sid === sid)!.name;
    };
    return { relay: atRelay(w.relay, w.mesh, w.one).sort(), here: all.map((s) => s.name).sort(), keys: await Promise.all(keys.map(nameOf)) };
  }
  const CLI = `cli:${NAME}`;
  const ASIDE = `aside:${NAME}`;
  const SEND = (n: number): string => `send:${NAME}:${n}`;
  const where = (n: number, waiting: number): string => `wim: this ran as ${NAME}-${n}@one, as ${NAME} is in use. Answers to it are kept there, not under ${NAME}: \`wim inbox --as ${NAME}-${n}\` shows them (${waiting} waiting now).`;
  const sends = async (w: World, io: Parameters<typeof term>[2] = {}, ...more: string[]) => {
    const t = term(w.one.root, w.relay, io);
    expect(await run(t, "send", "peer@two", "hello", "--as", NAME, ...more), said(t)).toBe(0);
    return t;
  };
  const reads = async (w: World, name: string, io: Parameters<typeof term>[2] = {}): Promise<string> => {
    const t = term(w.one.root, w.relay, io);
    expect(await run(t, "inbox", "--as", name), said(t)).toBe(0);
    return said(t);
  };

  it.each(["a send", "an inbox"] as const)("goes on with the same session, and its answers, when its state is lost, by %s", async (by) => {
    const w = await unused();
    const holder = await older(w);
    cleanup.push(() => holder.stop());
    await sends(w);
    const keys = new SessionKeys(w.files, FS, Date.now);
    const known = (await keys.lookup(SEND(1)))!;
    const files = new SessionFiles(w.files, known.sid, FS);
    // One answer is here already, one waits at the relay.
    await w.peer.send(`${NAME}-2@one`, "ANSWER ONE");
    await sends(w);
    expect((await w.peer.send(`${NAME}-2@one`, "ANSWER TWO")).results[0]!.status).toBe("queued");
    const sessions = await listSessions(w.files);
    await fs.writeFile(files.statePath, "{");
    // Nor does a key that cannot be read hide the others.
    await fs.mkdir(join(w.files.keysDir, "0.json"));
    if (by === "a send") await sends(w);
    await holder.stop();
    // The inbox of the name tells of it, though its state may be no state now.
    expect(await reads(w, NAME)).toContain(`\`wim inbox --as ${NAME}-2\` shows ${by === "a send" ? 2 : 1}`);
    const shown = await reads(w, `${NAME}-2`);
    for (const text of ["ANSWER ONE", "ANSWER TWO"]) expect(shown).toContain(text);
    expect((await keys.lookup(SEND(1)))!.sid).toBe(known.sid);
    expect(await listSessions(w.files)).toEqual(sessions);
  }, 30_000);

  it("sends nothing, and touches nothing, when a newer version wrote that session's state", async () => {
    const w = await unused();
    const holder = await older(w);
    cleanup.push(() => holder.stop());
    await sends(w);
    const keys = new SessionKeys(w.files, FS, Date.now);
    const known = (await keys.lookup(SEND(1)))!;
    const files = new SessionFiles(w.files, known.sid, FS);
    await w.peer.send(`${NAME}-2@one`, "ANSWER");
    await sends(w);
    await fs.writeFile(files.statePath, '{"v":2}');
    const before = await listSessions(w.files);
    const t = term(w.one.root, w.relay);
    expect(await run(t, "send", "peer@two", "hello", "--as", NAME)).toBe(1);
    expect(said(t)).toContain("was written by a newer version of wim");
    expect([(await keys.lookup(SEND(1)))!.sid, await fs.readFile(files.statePath, "utf8"), await listSessions(w.files)]).toEqual([known.sid, '{"v":2}', before]);
    // Nor does an inbox of the name tell of what it could not show.
    await holder.stop();
    expect(await reads(w, NAME)).not.toContain(`${NAME}-2`);
  }, 30_000);

  it("keeps an answer that comes as it ends, and goes on with the same session each time, which reads nothing", async () => {
    const w = await unused();
    const holder = await older(w);
    const closing = replyWhileClosing(w, `${NAME}-2`, "AS IT ENDS");
    expect((await sends(w)).err).toEqual([where(2, 0)]);
    expect(closing.undelivered).toBe(1);
    vi.restoreAllMocks();
    // The next ones take it in and leave it, and what comes between them, unread.
    for (let i = 0; i < 4; i++) {
      if (i === 2) expect((await w.peer.send(`${NAME}-2@one`, "BETWEEN")).results[0]!.status).toBe("queued");
      expect((await sends(w)).err).toEqual([where(2, i < 2 ? 1 : 2)]);
    }
    const idle = term(w.one.root, w.relay);
    expect(await run(idle, "wait-idle", "peer@two", "--timeout", "1ms", "--as", NAME)).toBe(2);
    expect(idle.err).toEqual([where(2, 2)]);
    expect(await state(w, CLI, SEND(1), SEND(2), ASIDE)).toEqual({ relay: [NAME, `${NAME}-2`], here: [NAME, `${NAME}-2`], keys: [NAME, `${NAME}-2`, undefined, undefined] });
    const read = await reads(w, `${NAME}-2`);
    expect(read).toContain("AS IT ENDS");
    expect(read).toContain("BETWEEN");
    await holder.stop();
    expect(await reads(w, NAME)).toBe(`Nothing new for ${NAME}@one.`);
    // The name is free: a send runs as it again, and says nothing of the other.
    expect((await sends(w)).err).toEqual([]);
  }, 60_000);

  it("goes on at once however many run, each in a session of its own, and leaves no more than ran together", async () => {
    const w = await unused();
    const holder = await older(w);
    // Every answer is held back, so each send waits until it is stopped.
    w.relay.toClient = (text) => (text.startsWith('{"t":"receipt"') ? undefined : text);
    const pids = [FS.pid, ...(await Promise.all([0, 1].map(async () => {
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      cleanup.push(() => child.kill());
      await new Promise((resolve) => child.once("spawn", resolve));
      return child.pid!;
    })))];
    for (let round = 0; round < 3; round++) {
      const ts = pids.map((pid) => term(w.one.root, w.relay, { pid }));
      const running = ts.map((t) => run(t, "send", "peer@two", "hello", "--wait", "1h", "--as", NAME));
      await until(() => ts.every((t) => said(t).includes("Waiting up to 1h")), 20_000, "three sends that wait");
      for (const t of ts) t.stop.abort();
      expect(await Promise.all(running)).toEqual([0, 0, 0]);
      expect(ts.map((t) => t.err).flat().sort()).toEqual([where(2, 0), where(3, 0), where(4, 0)]);
    }
    const four = [NAME, `${NAME}-2`, `${NAME}-3`, `${NAME}-4`];
    expect(await state(w, CLI, SEND(1), SEND(2), SEND(3), SEND(4))).toEqual({ relay: four, here: four, keys: [...four, undefined] });
    await holder.stop();
  }, 60_000);

  it("counts on from the last message of a send that stopped just before it took the session over", async () => {
    for (const key of [SEND(1), ASIDE]) {
      const w = await unused();
      const holder = await older(w);
      if (key === ASIDE) {
        await holder.stop();
        await fs.rm(holder.files.dir, { recursive: true });
        await new SessionKeys(w.files, FS, Date.now).forget(CLI, holder.sid);
      }
      await sends(w);
      const { sid } = (await new SessionKeys(w.files, FS, Date.now).lookup(key))!;
      // Another send has the session, sends one more, and stops after this one read its state and before it has the lock.
      const claim = SessionFiles.prototype.claim;
      let between = 0;
      vi.spyOn(SessionFiles.prototype, "claim").mockImplementation(async function (this: SessionFiles) {
        if (this.sid === sid && between++ === 0) {
          const other = (await MeshSession.reopen({ ...sessionOpts(w.one, w.mesh, w.relay, { name: NAME, kind: "cli" }), env: OTHER }, sid))!;
          other.start();
          await other.ready(5000);
          expect((await other.send("peer@two", "FROM THE OTHER")).results[0]!.status).toBe("routed");
          await other.stop();
        }
        return claim.call(this);
      });
      const t = term(w.one.root, w.relay);
      expect(await run(t, "send", "peer@two", "FROM THIS ONE", "--as", NAME), said(t)).toBe(0);
      expect(between).toBeGreaterThan(1);
      vi.restoreAllMocks();
      const texts = async () => JSON.stringify(await w.peer.spool.unread());
      await until(async () => (await texts()).includes("FROM THIS ONE"), 5000, `both messages (${key})`);
      expect(await texts()).toContain("FROM THE OTHER");
      expect(await state(w, key)).toMatchObject({ relay: [NAME, `${NAME}-2`], keys: [`${NAME}-2`] });
    }
  }, 60_000);

  it("is stopped by no other command that hangs as it opens its session", async () => {
    const w = await unused();
    const holder = await older(w);
    const lock = w.files.openLock(NAME);
    expect(await claimLock(lock, OTHER)).toBe(true);
    let clock = 0;
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    vi.spyOn(fsOps, "sleep").mockImplementation(async (ms) => void (clock += ms));
    expect((await sends(w)).err).toEqual([where(2, 0)]);
    vi.restoreAllMocks();
    await releaseLock(lock, OTHER);
    expect((await sends(w)).err).toEqual([where(2, 0)]);
    expect(await state(w, CLI, SEND(1), SEND(2))).toEqual({ relay: [NAME, `${NAME}-2`], here: [NAME, `${NAME}-2`], keys: [NAME, `${NAME}-2`, undefined] });
    // A failure of another kind is said.
    vi.spyOn(MeshSession, "reopen").mockRejectedValueOnce(new Error("no space left"));
    const t = term(w.one.root, w.relay);
    expect(await run(t, "send", "peer@two", "hello", "--as", NAME)).toBe(1);
    expect(said(t)).toBe("wim: no space left");
    await holder.stop();
  }, 30_000);

  it("never leaves a session of another name under the name's key, whichever command comes first", async () => {
    for (const first of ["inbox", "send", "peers"]) {
      const w = await unused();
      const lost = await older(w);
      await lost.stop();
      await fs.rm(lost.files.dir, { recursive: true });
      await new SessionKeys(w.files, FS, Date.now).forget(CLI, lost.sid);
      // Each session a command starts, and the folder its card would name: only a watch has one.
      const folders: unknown[] = [];
      const start = MeshSession.prototype.start;
      const started = vi.spyOn(MeshSession.prototype, "start").mockImplementation(function (this: MeshSession) {
        folders.push((this as unknown as { o: { cwd?: string } }).o.cwd);
        start.call(this);
      });
      for (const command of [first, "send", "peers", "send", "inbox", "send"]) {
        const t = term(w.one.root, w.relay);
        const args = command === "send" ? ["send", "peer@two", "hello"] : [command];
        expect(await run(t, ...args, "--as", NAME), `${first}: ${command}`).toBe(command === "inbox" ? 1 : 0);
        if (command === "send") expect(t.err).toEqual([where(2, 0)]);
        expect(await state(w, CLI, ASIDE, SEND(1)), `${first}: ${command}`).toEqual({ relay: [NAME, `${NAME}-2`], here: [`${NAME}-2`], keys: [undefined, `${NAME}-2`, undefined] });
      }
      expect(folders).toEqual(Array(6).fill(undefined));
      started.mockRestore();
      // While another command reads the one put aside, a send takes one of its own, and a look a throwaway one.
      const aside = (await named(w.files, NAME))[0]!.files;
      expect(await claimLock(aside.liveLock, OTHER)).toBe(true);
      for (const more of [[], [], ["--take"]]) expect((await sends(w, {}, ...more)).err).toEqual([where(3, 0)]);
      expect(await run(term(w.one.root, w.relay), "peers", "--as", NAME)).toBe(0);
      await releaseLock(aside.liveLock, OTHER);
      expect((await state(w, CLI, ASIDE, SEND(1))).relay).toEqual([NAME, `${NAME}-2`, `${NAME}-3`]);
      expect((await state(w, CLI, ASIDE, SEND(1))).keys).toEqual([undefined, `${NAME}-2`, `${NAME}-3`]);
      expect((await w.peer.send(`${NAME}-2@one`, "SECOND ONLY")).results[0]!.status).toBe("queued");
      w.relay.now = () => Date.now() + 25 * 3_600_000;
      w.relay.tick();
      expect(await reads(w, NAME, { now: w.relay.now })).toBe(`Nothing new for ${NAME}@one.`);
      // The one put aside is no session to ask with any more, but still the one whose mail the inbox names.
      expect((await state(w, CLI, ASIDE)).keys).toEqual([NAME, `${NAME}-2`]);
    }
  }, 90_000);

  it("makes another one only when its own ended, within the longest name, and is refused beside a session of another kind", async () => {
    const w = await unused();
    const long = "n".repeat(32);
    const two = `${"n".repeat(27)}-2`;
    await openSession(w.one, w.mesh, w.relay, { name: long, kind: "cli", env: OTHER, sessionKey: `cli:${long}` });
    const go = () => run(term(w.one.root, w.relay), "send", "peer@two", "hello", "--as", long);
    const keys = new SessionKeys(w.files, FS, Date.now);
    const sids: string[] = [];
    for (let i = 0; i < 3; i++) {
      expect(await go()).toBe(0);
      sids.push((await keys.lookup(`send:${long}:1`))!.sid);
      expect(atRelay(w.relay, w.mesh, w.one, "nnn").sort()).toEqual([two, long].sort());
      // An earlier version can have ended it.
      if (i === 1) await (await openSession(w.one, w.mesh, w.relay, { name: two, kind: "cli", sessionKey: `send:${long}:1` })).stop({ ended: true });
    }
    expect(sids[1]).toBe(sids[0]);
    expect(sids[2]).not.toBe(sids[1]);

    // A Claude Code session has the name at the relay, and another command is alive here under it.
    await openSession(w.one, w.mesh, w.relay, { name: "tab", kind: "claude-code" });
    const stale = await MeshSession.open({ ...sessionOpts(w.one, w.mesh, w.relay, { name: "tab", kind: "cli" }), env: OTHER, sessionKey: "cli:tab" });
    cleanup.push(() => stale.stop());
    for (let i = 0; i < 2; i++) {
      const t = term(w.one.root, w.relay);
      expect(await run(t, "send", "peer@two", "hello", "--as", "tab")).toBe(1);
      expect(said(t)).toContain("is a claude-code session on this device");
      expect(atRelay(w.relay, w.mesh, w.one, "tab").sort()).toEqual(["tab", "tab-2"]);
      expect(await keys.lookup("send:tab:1")).toBeDefined();
      expect(await keys.lookup("aside:tab")).toBeUndefined();
      expect((await keys.lookup("cli:tab"))!.sid).toBe(stale.sid);
    }
  }, 30_000);

  it("knows the session of a command that died just after the relay gave it another name", async () => {
    const w = await unused();
    const lost = await older(w);
    await lost.stop();
    await fs.rm(lost.files.dir, { recursive: true });
    await new SessionKeys(w.files, FS, Date.now).forget(CLI, lost.sid);
    // It dies as it is about to write down that its session has another name.
    const remember = SessionKeys.prototype.remember;
    vi.spyOn(SessionKeys.prototype, "remember").mockImplementation(async function (this: SessionKeys, key, sid, resume) {
      if (key === ASIDE && (await new SessionFiles(w.files, sid, FS).load())!.name !== NAME) throw new Error("killed");
      return remember.call(this, key, sid, resume);
    });
    let dying: MeshSession | undefined;
    const start = MeshSession.prototype.start;
    vi.spyOn(MeshSession.prototype, "start").mockImplementation(function (this: MeshSession) {
      dying = this;
      start.call(this);
    });
    const t = term(w.one.root, w.relay);
    expect(await run(t, "inbox", "--as", NAME)).toBe(1);
    expect(said(t)).toBe("wim: killed");
    vi.restoreAllMocks();
    // It gave its lock back, as a waker lives on.
    expect(await dying!.files.holds()).toBe(false);
    expect((await w.peer.send(`${NAME}-2@one`, "SECOND ONLY")).results[0]!.status).toBe("queued");
    const next = term(w.one.root, w.relay);
    expect(await run(next, "inbox", "--as", NAME)).toBe(1);
    expect(said(next)).toContain("whose files are not in this state directory");
    expect(await state(w, CLI, ASIDE)).toEqual({ relay: [NAME, `${NAME}-2`], here: [`${NAME}-2`], keys: [undefined, `${NAME}-2`] });
    expect(await reads(w, `${NAME}-2`)).toContain("SECOND ONLY");
  }, 30_000);

  /** The name's session is offline at the relay, and its files are lost. */
  async function lostFiles(w: World): Promise<void> {
    const lost = await older(w);
    await lost.stop();
    await fs.rm(lost.files.dir, { recursive: true });
    await new SessionKeys(w.files, FS, Date.now).forget(CLI, lost.sid);
  }

  it("knows its session as new until the relay named it, also when the first connection failed", async () => {
    for (const next of ["inbox", "send"]) {
      const w = await unused();
      await lostFiles(w);
      w.relay.down = true;
      expect(await run(term(w.one.root, w.relay, { connectMs: 100 }), "inbox", "--as", NAME)).toBe(1);
      w.relay.down = false;
      if (next === "send") await sends(w);
      else expect(await run(term(w.one.root, w.relay), "inbox", "--as", NAME)).toBe(1);
      expect(await state(w, CLI, ASIDE)).toEqual({ relay: [NAME, `${NAME}-2`], here: [`${NAME}-2`], keys: [undefined, `${NAME}-2`] });
      expect((await w.peer.send(`${NAME}-2@one`, "SECOND ONLY")).results[0]!.status).toBe("queued");
      const t = term(w.one.root, w.relay);
      expect(await run(t, "inbox", "--as", NAME)).toBe(1);
      expect(said(t)).not.toContain("SECOND ONLY");
      expect(await reads(w, `${NAME}-2`)).toContain("SECOND ONLY");
    }
  }, 30_000);

  it("is never taken back under a name it did not get, so what waits for it is not dropped", async () => {
    for (const again of [false, true]) {
      const w = await unused();
      const holder = await older(w);
      const [two, got] = [`${NAME}-2`, `${NAME}-2-2`];
      if (again) {
        // It had the name until the relay forgot it, and another session took that.
        await sends(w);
        w.relay.now = () => Date.now() + 25 * 3_600_000;
        w.relay.tick();
      }
      const tab = await openSession(w.one, w.mesh, w.relay, { name: two, kind: "claude-code", now: w.relay.now });
      expect(tab.address).toBe(`${two}@one`);
      expect((await sends(w, { now: w.relay.now })).err[0]).toContain(`this ran as ${got}@one`);
      const watch = async (name: string): Promise<void> => {
        const t = term(w.one.root, w.relay, { cwd: "/work", now: w.relay.now });
        t.stop.abort();
        expect(await run(t, "watch", "--as", name), said(t)).toBe(0);
      };
      await watch(got);
      await tab.stop({ ended: true });
      const late = await openSession(w.one, w.mesh, w.relay, { name: "late", kind: "cli", now: w.relay.now });
      expect((await late.send(`${got}@one`, "RETURN MAIL")).results[0]!.status).toBe("queued");
      await late.stop();
      await watch(two);
      expect(await keyOf(w.files, two)).not.toBe(await keyOf(w.files, got));
      expect(await reads(w, got, { now: w.relay.now })).toContain("RETURN MAIL");
      await holder.stop();
    }
  }, 60_000);

  it("gives its session back when a key cannot be written, in a process that lives on", async () => {
    const w = await unused();
    const holder = await older(w);
    const remember = SessionKeys.prototype.remember;
    const failing = (failed: string): void => {
      vi.spyOn(SessionKeys.prototype, "remember").mockImplementation(async function (this: SessionKeys, key, sid, resume) {
        if (key === failed) throw new Error("disk full");
        return remember.call(this, key, sid, resume);
      });
    };
    const held = async (): Promise<boolean[]> => Promise.all((await named(w.files, NAME)).map((s) => s.files.holds()));
    failing(SEND(1));
    const t = term(w.one.root, w.relay);
    expect(await run(t, "send", "peer@two", "hello", "--as", NAME)).toBe(1);
    expect(said(t)).toBe("wim: disk full");
    expect(await held()).toEqual([false, false]);
    vi.restoreAllMocks();
    await holder.stop();
    await fs.rm(holder.files.dir, { recursive: true });
    await new SessionKeys(w.files, FS, Date.now).forget(CLI, holder.sid);
    failing(ASIDE);
    // Nor does a stop that fails hide what was wrong.
    const stopping = MeshSession.prototype.stop;
    vi.spyOn(MeshSession.prototype, "stop").mockImplementationOnce(async function (this: MeshSession, opts) {
      await stopping.call(this, opts);
      throw new Error("no stop");
    });
    expect(await run(term(w.one.root, w.relay), "send", "peer@two", "hello", "--as", NAME)).toBe(1);
    expect((await held()).includes(true)).toBe(false);
  }, 30_000);

  it("has its mail named by the inbox of the name, from the files here alone, which marks nothing and never fails on them", async () => {
    const w = await unused();
    const holder = await older(w);
    const more = (...each: string[]): string => `wim: messages also wait in ${each.length === 1 ? "a session" : "sessions"} that ran beside ${NAME}: ${each.join(", ")}. Only those already on this device are counted; the relay may keep more.`;
    const show = (n: number, count: number): string => `\`wim inbox --as ${NAME}-${n}\` shows ${count}`;
    const look = async (code: number, name = NAME): Promise<string[]> => {
      const t = term(w.one.root, w.relay);
      expect(await run(t, "inbox", "--as", name), said(t)).toBe(code);
      return t.err;
    };
    await sends(w);
    for (const text of ["ONE", "TWO"]) expect((await w.peer.send(`${NAME}-2@one`, text)).results[0]!.status).toBe("queued");
    // At the relay alone, so nobody here knows.
    expect(await look(3)).toEqual([]);
    await sends(w);
    expect(await look(3)).toEqual([more(show(2, 2))]);
    await holder.stop();
    for (let i = 0; i < 2; i++) expect(await look(0)).toEqual([more(show(2, 2))]);
    // A second one, and one put aside.
    const keys = new SessionKeys(w.files, FS, Date.now);
    for (const [name, key] of [[`${NAME}-3`, SEND(2)], [`${NAME}-4`, ASIDE]] as const) {
      const s = await openSession(w.one, w.mesh, w.relay, { name, kind: "cli", sessionKey: key });
      await w.peer.send(`${name}@one`, "ANOTHER");
      await until(async () => (await s.spool.unread()).length === 1, 3000);
      await s.stop();
    }
    expect(await look(0)).toEqual([more(show(4, 1), show(2, 2), show(3, 1))]);
    // What cannot be read is left out: a session's messages, or a key.
    const sid = (await keys.lookup(ASIDE))!.sid;
    const unread = Spool.prototype.unreadNow;
    vi.spyOn(Spool.prototype, "unreadNow").mockImplementation(async function (this: Spool) {
      if (this.dir.includes(sid)) throw new Error("EIO");
      return unread.call(this);
    });
    expect(await look(0)).toEqual([more(show(2, 2), show(3, 1))]);
    vi.restoreAllMocks();
    // Or its state, which this inbox itself could read a moment before.
    const two = (await keys.lookup(SEND(1)))!.sid;
    const stop = MeshSession.prototype.stop;
    vi.spyOn(MeshSession.prototype, "stop").mockImplementation(async function (this: MeshSession, opts) {
      await stop.call(this, opts);
      const read = SessionFiles.prototype.look;
      vi.spyOn(SessionFiles.prototype, "look").mockImplementation(function (this: SessionFiles) {
        return this.sid === two ? Promise.reject(new Error("EIO")) : read.call(this);
      });
    });
    expect(await look(0)).toEqual([more(show(4, 1), show(3, 1))]);
    vi.restoreAllMocks();
    const lookup = SessionKeys.prototype.lookup;
    let asides = 0;
    vi.spyOn(SessionKeys.prototype, "lookup").mockImplementation(async function (this: SessionKeys, key) {
      // The inbox itself looks for the one put aside first.
      if (key === SEND(1) || (key === ASIDE && ++asides === 2)) throw new Error("EIO");
      return lookup.call(this, key);
    });
    expect(await look(0)).toEqual([]);
    expect(asides).toBe(2);
    vi.restoreAllMocks();
    await new SessionKeys(w.files, FS, Date.now).forget(ASIDE, sid);
    expect(await reads(w, `${NAME}-2`)).toContain("TWO");
    expect(await look(0)).toEqual([more(show(3, 1))]);
    const last = new SessionFiles(w.files, (await keys.lookup(SEND(2)))!.sid, FS);
    await last.save({ ...(await last.load())!, ended: true });
    expect(await look(0)).toEqual([]);
  }, 30_000);

  it("makes no session while another command gets one, and says so", async () => {
    const w = await unused();
    const holder = await older(w);
    const lock = w.files.sendLock(NAME);
    expect(await claimLock(lock, OTHER)).toBe(true);
    let clock = 0;
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    vi.spyOn(fsOps, "sleep").mockImplementation(async (ms) => void (clock += ms));
    const t = term(w.one.root, w.relay);
    expect(await run(t, "send", "peer@two", "hello", "--as", NAME)).toBe(1);
    expect(said(t)).toBe(`wim: nothing was sent: another wim command on this device is getting a session to send from as ${NAME}, and has not finished in 5 seconds. Try again, or use --as <name>`);
    vi.restoreAllMocks();
    await releaseLock(lock, OTHER);
    expect(await state(w, SEND(1))).toEqual({ relay: [NAME], here: [NAME], keys: [undefined] });
    await holder.stop();
  }, 30_000);

  it("is used again after a month, and says nothing of a count it cannot have", async () => {
    const w = await unused();
    const holder = await older(w);
    await sends(w);
    await new SessionKeys(w.files, FS, () => Date.now() + 30 * 24 * 3_600_000).lookup("unrelated");
    for (const count of [() => Promise.reject(new Error("EIO")), () => Promise.resolve({ items: [], whole: false })]) {
      const stop = MeshSession.prototype.stop;
      vi.spyOn(MeshSession.prototype, "stop").mockImplementation(async function (this: MeshSession, opts) {
        await stop.call(this, opts);
        vi.spyOn(this.spool, "unreadNow").mockImplementation(count);
      });
      expect((await sends(w)).err).toEqual([where(2, 0).replace(" (0 waiting now)", "")]);
      vi.restoreAllMocks();
    }
    expect(await state(w, SEND(1))).toEqual({ relay: [NAME, `${NAME}-2`], here: [NAME, `${NAME}-2`], keys: [`${NAME}-2`] });
    await holder.stop();
  }, 30_000);

  it("never gets the name itself from the relay, however long that is", async () => {
    const w = await unused();
    const stem = "n".repeat(28);
    for (const [name, taken] of [[`${"n".repeat(30)}-3`, `${"n".repeat(30)}-2`], [`${"n".repeat(26)}-2-2`, `${"n".repeat(26)}-2`]] as const) {
      const tab = await openSession(w.one, w.mesh, w.relay, { name: taken, kind: "claude-code" });
      // Alive here, and not yet at the relay.
      const base = await MeshSession.open({ ...sessionOpts(w.one, w.mesh, w.relay, { name, kind: "cli" }), env: OTHER });
      cleanup.push(() => base.stop());
      const t = term(w.one.root, w.relay);
      expect(await run(t, "send", "peer@two", "hello", "--as", name)).toBe(0);
      expect(atRelay(w.relay, w.mesh, w.one, stem.slice(0, 20))).not.toContain(name);
      expect(said(t)).toContain("wim: this ran as ");
      await tab.stop({ ended: true });
    }
  }, 30_000);

  it("ends no session of the person's with a command that only needs one for a moment, also with WIM_TAKE", async () => {
    const w = await unused();
    const mine = await openSession(w.one, w.mesh, w.relay, { name: "ping", kind: "cli", sessionKey: "cli:ping" });
    await mine.stop();
    expect((await w.peer.send("ping@one", "MINE")).results[0]!.status).toBe("queued");
    await run(term(w.one.root, w.relay, {}, { WIM_NAME: "ping", WIM_TAKE: "1" }), "ping", "peer@two");
    expect((await mine.files.load())!.ended).toBeUndefined();
    expect(await reads(w, "ping")).toContain("MINE");
  }, 30_000);

  it("ends no session that --take or WIM_TAKE took over just as it became free", async () => {
    for (const command of [["peers"], ["send", "peer@two", "hello"]]) {
      const w = await unused();
      const holder = await older(w);
      // Free once the command has found it in use.
      const live = SessionFiles.prototype.isLiveElsewhere;
      let looks = 0;
      const freed = command[0] === "send" ? 3 : 2;
      vi.spyOn(SessionFiles.prototype, "isLiveElsewhere").mockImplementation(async function (this: SessionFiles) {
        const held = await live.call(this);
        if (this.sid === holder.sid && ++looks === freed) await holder.stop();
        return held;
      });
      const t = term(w.one.root, w.relay, {}, { WIM_NAME: NAME, WIM_TAKE: "1" });
      expect(await run(t, ...command), said(t)).toBe(0);
      expect(looks).toBeGreaterThan(freed);
      vi.restoreAllMocks();
      expect(await state(w, CLI)).toEqual({ relay: [NAME], here: [NAME], keys: [NAME] });
      expect((await w.peer.send(`${NAME}@one`, "STILL HERE")).results[0]!.status).toBe("queued");
      expect(await reads(w, NAME)).toContain("STILL HERE");
    }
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
