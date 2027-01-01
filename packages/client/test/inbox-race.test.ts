// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// `wim inbox` and another command that open the same CLI session at the same moment (issue #486):
// the inbox reads the mail that waits in that session, or says that it is busy. It never opens a
// second session. Each test forces the order, so nothing here depends on how fast a run is.

import { promises as fs } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { claimLock, fsOps, releaseLock } from "../src/fsx.ts";
import { MeshFiles } from "../src/mesh.ts";
import { listSessions, SessionFiles, SessionKeys } from "../src/session.ts";
import { writePoll } from "../src/standby.ts";
import { FakeCodex } from "./codex-fake.ts";
import { FS, LIVE_PID, makeMesh, openSession, RelayHarness, run, said, scratch, term, type TestDevice } from "./helpers.ts";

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
