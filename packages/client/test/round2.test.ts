// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { promises as fs } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { commandUsage, SHORT_USAGE } from "../src/cli.ts";
import { MeshSession, READ_MARK_KEEP_MS } from "../src/client.ts";
import { fsOps } from "../src/fsx.ts";
import { processIo, type Proc } from "../src/io.ts";
import { WimMcp } from "../src/mcp.ts";
import { BY_HAND, FS, framedText, LIVE_PID, makeMesh, openSession, RelayHarness, run, said, scratch, sessionOpts, sleep, spooled, term, until, breakerOf } from "./helpers.ts";

const open: Array<{ stop(): Promise<unknown> }> = [];
afterEach(async () => {
  for (const s of open.splice(0)) await s.stop().catch(() => undefined);
});

// A tab that closes goes offline, not ended (issue #37): its queue waits for a resumed conversation.
const byes = (relay: RelayHarness): number => relay.sentByClients.filter((t) => t === '{"t":"bye","ended":false}').length;

describe("help", () => {
  it("prints usage for wim, --help, help and help <command>", async () => {
    const t = term(await scratch("help"), new RelayHarness());
    expect(await run(t)).toBe(2);
    expect(t.out.at(-1)).toBe(SHORT_USAGE);
    expect(await run(t, "--help")).toBe(0);
    expect(t.out.at(-1)).toMatch(/wim init \[--name/);
    expect(await run(t, "help")).toBe(0);
    expect(await run(t, "help", "send")).toBe(0);
    expect(t.out.at(-1)).toBe("wim send <to> <text...> [--allow-secret] [--as <name> [--take]] [--wait <30s> | --wait-idle [--timeout 12h]]");
    expect(await run(t, "send", "--help")).toBe(0);
    expect(t.out.at(-1)).toMatch(/^wim send /);
    expect(await run(t, "help", "nope")).toBe(2);
    expect(said(t)).toMatch(/no command "nope"/);
    expect(commandUsage("ci")!.split("\n")).toEqual([
      "wim bot <config.json> | wim ci <config.json> | wim a2a <config.json>",
      "wim ci allow github <owner/repo> (--ref <branch or full ref> | --tag <tag>) --workflow <file.yml> [--event <name,...>] [--environment <name>] [--hold]",
      "wim ci allow gitlab <group/project> (--ref <branch or full ref> | --tag <tag>) [--unprotected] [--environment <name>] [--hold]",
      "wim ci allow ... --tag 'v*' | --ref 'release/*': a pattern, one * at the end, quoted",
      "wim ci list | wim ci remove <n> | wim ci approve <n> (with the signer: approve again a rule it has not approved)",
      "wim ci notify --to <session> --text <text> [--recipient <wimci1_...>] [--via github|gitlab]",
    ]);
    expect(commandUsage("recover")).toMatch(/^wim recover <code>/);
    expect(commandUsage("recovery")).toBe("wim recovery show [--wait] | wim recovery rotate");
    expect(commandUsage("setup")).toBe("wim setup [<invite code>] [--name <device>] [--relay <url>] [--key-env NAME]");
    expect(commandUsage("a.*")).toBeUndefined();
    // A command name with a digit (a2a) has its usage too, in `wim help a2a` and `wim a2a --help`.
    expect(commandUsage("a2a")).toBe("wim bot <config.json> | wim ci <config.json> | wim a2a <config.json>");
    expect(await run(t, "help", "a2a")).toBe(0);
    expect(t.out.at(-1)).toBe("wim bot <config.json> | wim ci <config.json> | wim a2a <config.json>");
    const printed = t.out.length;
    expect(await run(t, "a2a", "--help")).toBe(0);
    expect(t.out.slice(printed)).toEqual(["wim bot <config.json> | wim ci <config.json> | wim a2a <config.json>"]);
    expect(commandUsage("2fa")).toBeUndefined();
    expect(commandUsage("a2")).toBeUndefined();
  });
});

describe("clean ends of wim mcp", () => {
  async function serve(trigger: "eof" | "signal" | "parent") {
    const relay = new RelayHarness();
    const { devices } = await makeMesh(relay, ["one"]);
    const stdin = new PassThrough();
    let gone = false;
    const t = term(devices[0]!.root, relay, { stdin, parentGone: () => gone, parentPollMs: 10, closeMs: 2000 });
    const before = byes(relay);
    const serving = run(t, "mcp");
    await until(() => relay.sentByClients.some((x) => x.startsWith('{"t":"auth"') && x.includes('"kind":"mcp"')), 5000);
    if (trigger !== "eof") await sleep(50);
    if (trigger === "eof") stdin.end();
    if (trigger === "signal") t.stop.abort();
    if (trigger === "parent") gone = true;
    expect(await serving).toBe(0);
    await until(() => byes(relay) === before + 1, 2000, "bye");
  }

  it("goes offline on stdin EOF", () => serve("eof"));
  it("goes offline on a signal", () => serve("signal"));
  it("goes offline when its parent goes away", () => serve("parent"));

  it("queues what arrives after the tab closed, and the resumed conversation gets it under its name (issue #37)", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const stdin = new PassThrough();
    const env = { WIM_NAME: "tp5", WIM_KIND: "claude-code", WIM_SESSION_KEY: "conversation-1" };
    const t = term(devices[0]!.root, relay, { stdin, closeMs: 2000 }, env);
    const serving = run(t, "mcp");
    // The tab is up once its card is out: the card is how two learns one's prekey, and with none
    // two's send to the closed tab is refused (#224). A fixed sleep after auth raced it on Windows.
    await until(() => relay.sentByClients.some((x) => x.startsWith('{"t":"card.set"') && x.includes('"session":"tp5"')), 5000, "tp5's card");
    stdin.end();
    expect(await serving).toBe(0);
    const peer = await openSession(devices[1]!, mesh, relay, { name: "peer" });
    open.push(peer);
    // Not `ended`: the relay keeps it for the session, as for any offline one.
    await until(async () => (await peer.listPeers()).some((p) => p.address === "tp5@one" && p.status === "offline"));
    expect((await peer.send("tp5@one", "sent while the tab was closed")).results).toEqual([{ to: "tp5@one", status: "queued" }]);
    // The conversation resumes: same key, same name, and the message is waiting.
    const resumed = await openSession(devices[0]!, mesh, relay, { name: "tp5", kind: "claude-code", sessionKey: "key:conversation-1" });
    open.push(resumed);
    expect(resumed.address).toBe("tp5@one");
    await until(async () => (await resumed.spool.unread()).some((i) => i.rendered.includes("sent while the tab was closed")));
  });

  it("frees the name, so the next session with it is not name-2", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one"]);
    const first = new WimMcp({ session: sessionOpts(devices[0]!, mesh, relay, { name: "alice" }), channel: false, internalTools: false, version: "t" });
    await (await first.start())!.ready(3000);
    await first.close({ ended: true });
    const second = await openSession(devices[0]!, mesh, relay, { name: "alice" });
    open.push(second);
    expect(second.address).toBe("alice@one");
  });

  it("wires SIGHUP and the parent check in processIo", async () => {
    const handlers = new Map<string, () => void>();
    let ppid = 50;
    let alive = true;
    const proc = {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      platform: "linux",
      pid: 7,
      get ppid() {
        return ppid;
      },
      cwd: () => "/",
      once: (s: string, cb: () => void) => handlers.set(s, cb),
      on: (_e: string, cb: (r: unknown) => void) => {
        cb(new Error("stray"));
        cb("plain");
      },
    } as unknown as Proc;
    const io = processIo(proc, {
      homedir: () => "/h",
      hostname: () => "h",
      kill: () => {
        if (!alive) throw Object.assign(new Error("gone"), { code: "ESRCH" });
      },
      wim: () => [],
    });
    expect(io.parentGone()).toBe(false);
    alive = false;
    expect(io.parentGone()).toBe(true);
    alive = true;
    ppid = 1;
    expect(io.parentGone()).toBe(true);
    handlers.get("SIGHUP")!();
    expect(io.signal.aborted).toBe(true);
    // The default machine facts come from the operating system.
    ppid = 2_000_000_000;
    expect(processIo({ ...proc, once: () => undefined } as unknown as Proc).parentGone()).toBe(true);
    let err = "";
    (proc.stderr as PassThrough).on("data", (d: Buffer) => (err += d.toString()));
    processIo(proc, { homedir: () => "/h", hostname: () => "h", kill: () => undefined, wim: () => [] });
    await until(() => err.includes("wim: unexpected error: plain\n"), undefined, "both errors on stderr");
    expect(err).toContain("wim: unexpected error: stray\nwim: unexpected error: plain\n");
  });
});

// Nothing here runs on a timer, so the only file work is the test's own, in order. Each session's
// housekeeping runs by hand (BY_HAND): an idle session's 20 ms passes read some 500 files and
// directories a second, which on a slow disk queue ahead of the test's work (#147). These two tests
// take about 1 s on the Windows runner and took 20 s each in a run whose disk slowed for a few
// minutes. The queued message is waited for by its spool event, with no budget of its own.
describe("same-project takeover", () => {
  it("takes back an offline session with the same name and directory, queue included", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const work = await scratch("proj");
    const a1 = await openSession(devices[0]!, mesh, relay, { name: "alice", cwd: work, ...BY_HAND });
    const sid = a1.sid;
    await a1.stop();
    const b = await openSession(devices[1]!, mesh, relay, { name: "bob", ...BY_HAND });
    open.push(b);
    expect((await b.send("alice@one", "while you were away")).results[0]!.status).toBe("queued");
    const a2 = await openSession(devices[0]!, mesh, relay, { name: "alice", cwd: work, ...BY_HAND });
    open.push(a2);
    expect(a2.sid).toBe(sid);
    expect(a2.address).toBe("alice@one");
    await spooled(a2, (i) => i.rendered.includes("while you were away"));
  });

  it("does not take a session from another directory, an ended one, or one a live process holds", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one"]);
    const here = await scratch("here");
    const there = await scratch("there");
    const a1 = await openSession(devices[0]!, mesh, relay, { name: "alice", cwd: here, ...BY_HAND });
    await a1.stop();
    const other = await openSession(devices[0]!, mesh, relay, { name: "alice", cwd: there, ...BY_HAND });
    open.push(other);
    expect(other.sid).not.toBe(a1.sid);
    expect(other.address).toBe("alice-2@one");
    // An ended session is a tombstone: never taken back.
    const ended = await openSession(devices[0]!, mesh, relay, { name: "carol", cwd: here, ...BY_HAND });
    await ended.stop({ ended: true });
    const carol = await openSession(devices[0]!, mesh, relay, { name: "carol", cwd: here, ...BY_HAND });
    open.push(carol);
    expect(carol.sid).not.toBe(ended.sid);
    expect(carol.address).toBe("carol@one");
    // A session held by another live process.
    const held = await MeshSession.open(sessionOpts(devices[0]!, mesh, relay, { name: "dave", cwd: here, env: { ...FS, pid: LIVE_PID } }));
    const dave = await MeshSession.open(sessionOpts(devices[0]!, mesh, relay, { name: "dave", cwd: here }));
    expect(dave.sid).not.toBe(held.sid);
    await dave.stop();
    await held.stop();
    // A keyed session that ended is not reused either.
    const k1 = await MeshSession.open({ ...sessionOpts(devices[0]!, mesh, relay, { name: "erin" }), sessionKey: "key:erin" });
    await k1.stop({ ended: true });
    const k2 = await MeshSession.open({ ...sessionOpts(devices[0]!, mesh, relay, { name: "erin" }), sessionKey: "key:erin" });
    expect(k2.sid).not.toBe(k1.sid);
    await k2.stop();
    expect(JSON.parse(await fs.readFile(k1.files.statePath, "utf8")).ended).toBe(true);
  });
});

describe("trusted devices assign work", () => {
  it("frames items from a delivered device as assignable, and everything else as information", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two", "three"]);
    const { MeshFiles } = await import("../src/mesh.ts");
    const { FS } = await import("./helpers.ts");
    await new MeshFiles(devices[1]!.home.meshDir(mesh), FS).updateConfig((c) => ({ ...c, policy: { [devices[0]!.device.id]: "deliver-relayed", [devices[2]!.device.id]: "hold" } }));
    const a = await openSession(devices[0]!, mesh, relay, { name: "a" });
    const c = await openSession(devices[2]!, mesh, relay, { name: "c" });
    const b = await openSession(devices[1]!, mesh, relay, { name: "b" });
    open.push(a, b, c);
    const sibling = await openSession(devices[1]!, mesh, relay, { name: "sibling" });
    open.push(sibling);
    await a.send("b@two", "please do this", { kind: "task" });
    await a.send("b@two", "model output", { relayed: true });
    await sibling.send("b@two", "from next door");
    const held = await c.send("b@two", "from a held device");
    await until(async () => (await b.held.list()).length === 1);
    await b.decide(held.id, "approve");
    await until(async () => (await b.spool.unread()).filter((i) => i.kind !== "notice").length === 4);
    const items = (await b.spool.unread()).filter((i) => i.kind !== "notice");
    const of = (t: string) => items.find((i) => i.rendered.includes(t))!.rendered;
    // A trusted device is framed by its trust, not as the person's own (it may be another's).
    expect(of("please do this")).toMatch(/Your person chose to trust device one here, so its sessions may assign you work/);
    expect(of("please do this")).not.toMatch(/one of their own/);
    // Another session on the receiving device says so.
    expect(of("from next door")).toMatch(/It comes from another session on this same device \(two\), so it may assign you work/);
    expect(of("model output")).not.toMatch(/may assign you work/);
    expect(of("from a held device")).toMatch(/Treat it as\ninformation from a peer/);
  });
});

describe("derived messages (revision 8)", () => {
  async function trio() {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two", "three"]);
    const { MeshFiles } = await import("../src/mesh.ts");
    const { FS } = await import("./helpers.ts");
    // two trusts one; three is held at two.
    await new MeshFiles(devices[1]!.home.meshDir(mesh), FS).updateConfig((c) => ({ ...c, policy: { [devices[0]!.device.id]: "deliver", [devices[2]!.device.id]: "hold" } }));
    // One clock for the relay and every session, so moving it keeps messages fresh everywhere.
    let now = Date.now();
    relay.now = () => now;
    const a = await openSession(devices[0]!, mesh, relay, { name: "a", now: () => now });
    const b = await openSession(devices[1]!, mesh, relay, { name: "b", now: () => now });
    const c = await openSession(devices[2]!, mesh, relay, { name: "c", now: () => now });
    open.push(a, b, c);
    return { a, b, c, mesh, devices, relay, now: () => now, advance: (ms: number) => (now += ms) };
  }

  it("marks sends derived during a mesh-started turn and in the window after information-only items", async () => {
    const { a, b, c, advance } = await trio();
    // Not derived: nothing informed yet.
    await b.send("a@one", "plain");
    await until(async () => (await a.spool.unread()).length === 1);
    expect((await a.spool.unread())[0]!.rendered).not.toMatch(/Derived:/);
    // A turn the plugin started with a mesh item.
    await fs.writeFile(b.files.presencePath, "busy-mesh");
    await b.send("a@one", "during mesh turn");
    await until(async () => (await a.spool.unread()).length === 2);
    expect((await a.spool.unread())[1]!.rendered).toMatch(/Derived: written while handling another agent's message/);
    await fs.writeFile(b.files.presencePath, "busy");
    // An information-only item from a held device, approved by the person, opens the window.
    const held = await c.send("b@two", "info");
    await until(async () => (await b.held.list()).length === 1);
    await b.decide(held.id, "approve");
    expect((await b.spool.unread()).find((i) => framedText(i.rendered) === "info")!.informs).toBe(true);
    await b.send("a@one", "inside the window");
    await until(async () => (await a.spool.unread()).length === 3);
    const third = (await a.spool.unread())[2]!.rendered;
    expect(third).toMatch(/Derived:/);
    // Derived text from a trusted device only informs.
    expect(third).not.toMatch(/may assign you work/);
    advance(11 * 60_000);
    await b.send("a@one", "after the window");
    await until(async () => (await a.spool.unread()).length === 4);
    expect((await a.spool.unread())[3]!.rendered).not.toMatch(/Derived:/);
    // Reading the inbox, waiting, or history all reopen it.
    await b.inbox(false);
    await b.send("a@one", "after inbox");
    await until(async () => (await a.spool.unread()).length === 5);
    expect((await a.spool.unread())[4]!.rendered).toMatch(/Derived:/);
  });

  it("opens the window for an item the person approved while its session was not running", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two", "three"]);
    const { MeshFiles } = await import("../src/mesh.ts");
    const { decideHeld } = await import("../src/offline.ts");
    const meshTwo = new MeshFiles(devices[1]!.home.meshDir(mesh), FS);
    await meshTwo.updateConfig((c) => ({ ...c, policy: { [devices[0]!.device.id]: "deliver", [devices[2]!.device.id]: "hold" } }));
    const a = await openSession(devices[0]!, mesh, relay, { name: "a" });
    const c = await openSession(devices[2]!, mesh, relay, { name: "c" });
    open.push(a, c);
    const reopen = async (): Promise<MeshSession> => {
      const s = await MeshSession.open({ ...sessionOpts(devices[1]!, mesh, relay, { name: "b" }), sessionKey: "key:b" });
      s.start();
      await s.ready(3000);
      return s;
    };
    const b1 = await reopen();
    const held = await c.send("b@two", "info approved offline");
    await until(async () => (await b1.held.list()).length === 1);
    const sid = b1.sid;
    await b1.stop();
    // Nobody runs the session now, so the decision is applied on disk.
    expect(await decideHeld(meshTwo, held.id, "approve", FS, Date.now)).toBe(1);
    const b2 = await reopen();
    open.push(b2);
    expect(b2.sid).toBe(sid);
    const read = await b2.inbox(false);
    const item = read.find((i) => i.rendered.includes("info approved offline"))!;
    expect(item.informs).toBe(true);
    expect(item.rendered).not.toMatch(/may assign you work/);
    await b2.send("a@one", "after an offline approval");
    await until(async () => (await a.spool.unread()).some((i) => i.rendered.includes("after an offline approval")));
    expect((await a.spool.unread()).find((i) => i.rendered.includes("after an offline approval"))!.rendered).toMatch(/Derived:/);
  });

  /** Session b of a trio, stopped, with an item from the held device the person approved meanwhile. */
  async function approvedOffline() {
    const t = await trio();
    const { decideHeld } = await import("../src/offline.ts");
    const reopen = async (): Promise<MeshSession> => {
      const s = await MeshSession.open({ ...sessionOpts(t.devices[1]!, t.mesh, t.relay, { name: "keyed", now: t.now }), sessionKey: "key:b" });
      open.push(s);
      s.start();
      await s.ready(3000);
      return s;
    };
    const before = await reopen();
    const held = await t.c.send("keyed@two", "approved offline");
    await until(async () => (await before.held.list()).length === 1);
    await before.stop();
    expect(await decideHeld(before.mesh, held.id, "approve", FS, t.now)).toBe(1);
    /** Whether what `s` sends now says it is derived. */
    const derived = async (s: MeshSession, text: string): Promise<boolean> => {
      await s.send("a@one", text);
      const got = async () => (await t.a.spool.unread()).find((i) => i.rendered.includes(text));
      await until(async () => (await got()) !== undefined);
      return /Derived:/.test((await got())!.rendered);
    };
    return { ...t, reopen, derived, id: held.id };
  }

  it("opens the window when the inbox is only peeked at", async () => {
    const t = await approvedOffline();
    const b = await t.reopen();
    expect(await t.derived(b, "before the peek")).toBe(false);
    expect((await b.inbox(true)).map((i) => i.id)).toContain(t.id);
    expect(await t.derived(b, "after the peek")).toBe(true);
  });

  it("opens the window for an item the plugin added to a running turn, at once", async () => {
    const t = await approvedOffline();
    // No pass runs between the mark and the send: the send itself looks.
    const b = await t.reopen();
    clearInterval((b as unknown as { ticker: NodeJS.Timeout }).ticker);
    await fs.writeFile(b.files.presencePath, "busy");
    expect(await t.derived(b, "before the item")).toBe(false);
    await fs.writeFile(join(b.files.readDir, `${t.id}.read`), "");
    expect(await t.derived(b, "after the item")).toBe(true);
  });

  it("opens the window when an item the plugin added cannot be read, and keeps a mark until its item was looked at", async () => {
    const t = await approvedOffline();
    const b = await t.reopen();
    clearInterval((b as unknown as { ticker: NodeJS.Timeout }).ticker);
    await fs.writeFile(b.files.presencePath, "busy");
    const mark = join(b.files.readDir, `${t.id}.read`);
    const readFile = fsOps.readFile;
    const onDiskNow = b.spool.onDiskNow.bind(b.spool);
    // Once the item's own file fails, once the look at the spool.
    for (const how of ["file", "spool"] as const) {
      expect(await t.derived(b, `before the ${how}`), how).toBe(false);
      await fs.writeFile(mark, "");
      if (how === "file") fsOps.readFile = async (p) => (p.startsWith(b.spool.dir) && p.endsWith(".json") ? Promise.reject(Object.assign(new Error("EIO: read"), { code: "EIO" })) : readFile(p));
      else b.spool.onDiskNow = async () => Promise.reject(Object.assign(new Error("EIO: scandir"), { code: "EIO" }));
      try {
        await b.send("a@one", `at the ${how}`);
      } finally {
        fsOps.readFile = readFile;
        b.spool.onDiskNow = onDiskNow;
      }
      await until(async () => (await t.a.spool.unread()).some((i) => i.rendered.includes(`at the ${how}`)));
      expect((await t.a.spool.unread()).find((i) => i.rendered.includes(`at the ${how}`))!.rendered, how).toMatch(/Derived:/);
      expect(await fs.readdir(b.files.readDir), how).toEqual([`${t.id}.read`]);
      t.advance(11 * 60_000);
      // The next look finds the item, acts on the mark and removes it.
      expect(await t.derived(b, `after the ${how}`), how).toBe(true);
      expect(await fs.readdir(b.files.readDir), how).toEqual([]);
      t.advance(11 * 60_000);
    }
    // A damaged file is no failed look: a mark for an item it never had opens nothing.
    await fs.writeFile(join(b.spool.dir, "000000000099.json"), "{");
    await fs.writeFile(join(b.files.readDir, "01J00000000000000000000001.read"), "");
    expect(await t.derived(b, "a mark for nothing")).toBe(false);
    // Nor does a failed look at another file, once the marked item itself was read.
    const plain = await t.a.send("keyed@two", "plain");
    await until(async () => (await b.spool.onDisk()).some((i) => i.id === plain.id));
    await fs.writeFile(join(b.files.readDir, `${plain.id}.read`), "");
    fsOps.readFile = async (p) => (p.endsWith("000000000099.json") ? Promise.reject(Object.assign(new Error("EIO: read"), { code: "EIO" })) : readFile(p));
    try {
      expect(await t.derived(b, "a mark for a plain message")).toBe(false);
    } finally {
      fsOps.readFile = readFile;
    }
  });

  it("opens the window once for a mark whose item may be gone, and drops the mark after a day", async () => {
    const t = await approvedOffline();
    const b = await t.reopen();
    clearInterval((b as unknown as { ticker: NodeJS.Timeout }).ticker);
    let clock = 0;
    (b as unknown as { steady: () => number }).steady = () => clock;
    await fs.writeFile(b.files.presencePath, "busy");
    // A file that stays unreadable, and marks for items that are in no file.
    const bad = join(b.spool.relayedDir, "000000000099.json");
    await fs.mkdir(b.spool.relayedDir, { recursive: true });
    await fs.writeFile(bad, "{}");
    const [gone, other] = ["01J00000000000000000000001.read", "01J00000000000000000000002.read"] as const;
    const readFile = fsOps.readFile;
    const relayed = b.spool.relayed.bind(b.spool);
    fsOps.readFile = async (p) => (p === bad ? Promise.reject(Object.assign(new Error("EIO: read"), { code: "EIO" })) : readFile(p));
    try {
      await fs.writeFile(join(b.files.readDir, gone), "");
      expect(await t.derived(b, "the first look")).toBe(true);
      t.advance(11 * 60_000);
      expect(await t.derived(b, "a later look")).toBe(false);
      // The same when the box itself cannot be listed: a new mark opens it once.
      b.spool.relayed = async () => Promise.reject(new Error("EIO: scandir"));
      await fs.writeFile(join(b.files.readDir, other), "");
      expect(await t.derived(b, "the first failed list")).toBe(true);
      t.advance(11 * 60_000);
      expect(await t.derived(b, "a later failed list")).toBe(false);
      b.spool.relayed = relayed;
      clock = READ_MARK_KEEP_MS - 1;
      expect(await t.derived(b, "just before a day")).toBe(false);
      expect((await fs.readdir(b.files.readDir)).sort()).toEqual([gone, other]);
      clock = READ_MARK_KEEP_MS;
      expect(await t.derived(b, "after a day")).toBe(false);
      expect(await fs.readdir(b.files.readDir)).toEqual([]);
      // Marks that cannot be listed at all may be there: that counts each time.
      await fs.rm(b.files.readDir, { recursive: true });
      await fs.writeFile(b.files.readDir, "");
      expect(await t.derived(b, "no list of marks")).toBe(true);
    } finally {
      fsOps.readFile = readFile;
      b.spool.relayed = relayed;
    }
  });

  it("keeps the window across a restart, and ends it at its time", async () => {
    const t = await approvedOffline();
    const b = await t.reopen();
    await b.inbox(false);
    await b.stop();
    const again = await t.reopen();
    expect(again.sid).toBe(b.sid);
    expect(await t.derived(again, "after a restart")).toBe(true);
    t.advance(11 * 60_000);
    expect(await t.derived(again, "after its time")).toBe(false);
  });

  it("opens the window all the same when it cannot be written", async () => {
    const t = await approvedOffline();
    const b = await t.reopen();
    const save = b.files.save.bind(b.files);
    b.files.save = async () => Promise.reject(new Error("ENOSPC"));
    await b.informed();
    b.files.save = save;
    expect(await t.derived(b, "after a failed write")).toBe(true);
  });

  it("frames an offline release from a trusted device as the live path does", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const { MeshFiles } = await import("../src/mesh.ts");
    const { resumeEverywhere } = await import("../src/offline.ts");
    const meshTwo = new MeshFiles(devices[1]!.home.meshDir(mesh), FS);
    await meshTwo.updateConfig((c) => ({ ...c, policy: { [devices[0]!.device.id]: "deliver" }, breaker: breakerOf({ perPeerPerHour: 1, totalPerHour: 50, pingPong: false, pingPongExchanges: 8 }) }));
    const a = await openSession(devices[0]!, mesh, relay, { name: "a" });
    open.push(a);
    const b1 = await MeshSession.open({ ...sessionOpts(devices[1]!, mesh, relay, { name: "b" }), sessionKey: "key:b" });
    b1.start();
    await b1.ready(3000);
    await a.send("b@two", "first");
    await a.send("b@two", "second, paused");
    await until(async () => (await b1.held.list()).length === 1);
    const files = b1.files;
    await b1.stop();
    expect(await resumeEverywhere(meshTwo, "a@one", FS, Date.now)).toBe(1);
    const { Spool } = await import("../src/spool.ts");
    const released = (await (await Spool.open(files.spoolDir, FS, 0)).unread()).find((i) => i.rendered.includes("second, paused"))!;
    expect(released.informs).toBeUndefined();
    expect(released.rendered).toMatch(/may assign you work/);
  });

  it("opens the window from room history, and shows busy-mesh to peers as busy", async () => {
    const { a, b, advance } = await trio();
    await fs.writeFile(b.files.presencePath, "busy-mesh");
    await until(() => a.peers.get("b@two")?.status === "busy");
    await fs.writeFile(b.files.presencePath, "idle");
    await sleep(40);
    await b.joinRoom("#d");
    await a.joinRoom("#d");
    // From a device b trusts: room history shows its text (a held device's is only counted).
    await a.send("#d", "in the room");
    await until(async () => (await b.spool.unread()).some((i) => i.rendered.includes("in the room")));
    advance(11 * 60_000);
    await until(async () => (await b.roomHistory("#d")).items.some((i) => i.includes("in the room")));
    await b.send("a@one", "after room history");
    await until(async () => (await a.spool.unread()).some((i) => i.rendered.includes("after room history")));
    expect((await a.spool.unread()).find((i) => i.rendered.includes("after room history"))!.rendered).toMatch(/Derived:/);
  });
});

describe("room routes", () => {
  it("are deliver only when every acting device is", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const s = await openSession(devices[0]!, mesh, relay, { name: "a" });
    open.push(s);
    expect(await s.route("#all")).toEqual({ mesh: true, policy: "deliver" });
  });
});
