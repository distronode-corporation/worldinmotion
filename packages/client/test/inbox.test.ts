// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// `wim inbox` marks read only what it printed: a closed pipe (`wim inbox | head`) leaves the rest
// unread, and `--peek` marks nothing. `print` in processIo reports a reader that went away.

import { spawn } from "node:child_process";
import { PassThrough, Writable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { processIo, written, type Proc } from "../src/io.ts";
import { makeMesh, openSession, RelayHarness, run, said, term, until } from "./helpers.ts";

const open: Array<{ stop(): Promise<unknown> }> = [];
afterEach(async () => {
  for (const s of open.splice(0)) await s.stop().catch(() => undefined);
});

/** A device whose terminal inbox (cli@one) holds `texts`, unread, and a terminal on it. */
async function inboxWith(texts: string[]) {
  const relay = new RelayHarness();
  const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
  const t = term(devices[0]!.root, relay);
  // The first run registers cli@one with the relay, so sends to it queue.
  expect(await run(t, "inbox")).toBe(0);
  expect(said(t)).toContain("Nothing new for cli@one.");
  const peer = await openSession(devices[1]!, mesh, relay, { name: "peer" });
  open.push(peer);
  await peer.ready(3000);
  for (const text of texts) expect((await peer.send("cli@one", text)).results[0]!.status).toBe("queued");
  return { relay, root: devices[0]!.root, t };
}

/** What one `wim inbox` run printed, item by item, with a stdout that takes `takes` items and then closes. */
async function inboxRun(root: string, relay: RelayHarness, takes = Infinity, ...rest: Array<string | boolean>) {
  const printed: string[] = [];
  // A leading boolean is whether stdout is a terminal (it is unless said otherwise).
  const isTTY = typeof rest[0] === "boolean" ? (rest.shift() as boolean) : true;
  const flags = rest as string[];
  const t = term(root, relay, {
    isTTY,
    print: async (line) => {
      if (printed.length >= takes) return false;
      printed.push(line);
      return true;
    },
  });
  expect(await run(t, "inbox", ...flags)).toBe(0);
  return { printed, t };
}

describe("wim inbox", () => {
  it("--peek prints everything and marks nothing; a plain run then prints and marks it", async () => {
    const { relay, root } = await inboxWith(["alpha", "beta"]);
    for (let i = 0; i < 2; i++) {
      const { printed } = await inboxRun(root, relay, Infinity, "--peek");
      expect(printed).toHaveLength(2);
      expect(printed[0]).toContain("alpha");
      expect(printed[1]).toContain("beta");
    }
    expect((await inboxRun(root, relay)).printed).toHaveLength(2);
    const after = await inboxRun(root, relay);
    expect(after.printed).toHaveLength(0);
    expect(said(after.t)).toContain("Nothing new for cli@one.");
  }, 30_000);

  it("marks read only what a closed pipe took, says how many stay unread, and the next run prints those", async () => {
    const { relay, root } = await inboxWith(["first", "second", "third"]);
    const cut = await inboxRun(root, relay, 1);
    expect(cut.printed).toHaveLength(1);
    expect(cut.printed[0]).toContain("first");
    expect(cut.t.err).toContain("wim: the output closed after 1 of 3 items; the other 2 stay unread.");

    // A reader that went away before the first item: nothing is marked.
    const none = await inboxRun(root, relay, 0);
    expect(none.t.err).toContain("wim: the output closed after 0 of 2 items; the other 2 stay unread.");

    const rest = await inboxRun(root, relay);
    expect(rest.printed).toHaveLength(2);
    expect(rest.printed[0]).toContain("second");
    expect(rest.printed[1]).toContain("third");
    expect(rest.t.err).toHaveLength(0);
    expect((await inboxRun(root, relay)).printed).toHaveLength(0);
  }, 30_000);

  it("exits 1 when the output disk is full, and the item stays unread; not when the reader just went away", async () => {
    const { relay, root } = await inboxWith(["keep me"]);
    for (const [code, exit] of [["ENOSPC", 1], ["EPIPE", 0]] as const) {
      const t = term(root, relay, { isTTY: false, print: async () => false, outputError: () => Object.assign(new Error("no space left on device"), { code }) });
      expect(await run(t, "inbox", "--mark-read")).toBe(exit);
      expect(t.err).toContain("wim: the output closed after 0 of 1 items; the other 1 stay unread.");
      expect(t.err.includes("wim: the output could not be written: no space left on device")).toBe(exit === 1);
    }
    expect((await inboxRun(root, relay)).printed).toHaveLength(1);
  }, 30_000);

  it("without a print of its own, prints through out and marks everything read", async () => {
    const { relay, root, t } = await inboxWith(["only"]);
    t.out.length = 0;
    expect(await run(t, "inbox")).toBe(0);
    expect(said(t)).toContain("only");
    expect((await inboxRun(root, relay)).printed).toHaveLength(0);
  }, 30_000);

  it("--as the name of a live Claude Code session refuses, however often, and keeps the one <name>-2 that peers may have written to (issue #38)", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const tab = await openSession(devices[0]!, mesh, relay, { name: "distronode-2", kind: "claude-code" });
    open.push(tab);
    const watcher = await openSession(devices[1]!, mesh, relay, { name: "watcher" });
    open.push(watcher);
    const t = term(devices[0]!.root, relay);
    expect(await run(t, "inbox", "--as", "distronode-2")).toBe(1);
    expect(t.err.at(-1)).toBe(
      "wim: distronode-2@one is a claude-code session on this device (idle): its messages go to that session, not to a terminal. `wim history --session distronode-2` shows what it received; for a terminal session of your own, pick another name with --as <name>.",
    );
    expect(said(t)).not.toContain("Nothing new");
    // Ten more tries, of a read and of a send: the one session stays, offline, and there is no other.
    for (let i = 0; i < 20; i++) {
      const more = term(devices[0]!.root, relay);
      expect(await run(more, ...(i % 2 === 0 ? ["inbox"] : ["send", "watcher@two", "not sent"]), "--as", "distronode-2")).toBe(1);
      expect(more.err).toEqual([t.err.at(-1)]);
    }
    const extra = (await watcher.listPeers()).filter((p) => p.address.startsWith("distronode-2-"));
    expect(extra.map((p) => [p.address, p.status])).toEqual([["distronode-2-2@one", "offline"]]);
    expect((await watcher.send("distronode-2-2@one", "KEEP THIS")).results[0]!.status).toBe("queued");
    const second = term(devices[0]!.root, relay);
    expect(await run(second, "inbox", "--as", "distronode-2-2")).toBe(0);
    expect(said(second)).toContain("KEEP THIS");
    // The same name for a terminal session of its own works as before once it is free.
    await tab.stop({ ended: true });
    open.splice(open.indexOf(tab), 1);
    const again = term(devices[0]!.root, relay);
    expect(await run(again, "inbox", "--as", "distronode-2")).toBe(0);
    expect(said(again)).toContain("Nothing new for distronode-2@one.");
  }, 30_000);

  it("marks nothing when stdout is not a terminal, says how to mark them, and --mark-read marks them (issue #33)", async () => {
    const { relay, root } = await inboxWith(["one\ntwo\nthree", "four"]);
    // A pipe or a file: `wim inbox | head` can cut an item part-way, and the writer cannot know.
    const piped = await inboxRun(root, relay, Infinity, false);
    expect(piped.printed).toHaveLength(2);
    expect(piped.t.err).toEqual([
      "wim: stdout is not a terminal, so these 2 items stay unread (a pipe such as `| head` can cut one off part-way). Run `wim inbox` in a terminal to read and mark them, or add --mark-read to mark what this run printed.",
    ]);
    // A pipe that closes early marks nothing either, and says the same.
    const cut = await inboxRun(root, relay, 1, false);
    expect(cut.printed).toHaveLength(1);
    expect(cut.t.err).toEqual([piped.t.err[0]]);
    expect((await inboxRun(root, relay, Infinity, false)).printed).toHaveLength(2);
    // --peek says nothing about marking: it never marks.
    expect((await inboxRun(root, relay, Infinity, false, "--peek")).t.err).toEqual([]);
    const marked = await inboxRun(root, relay, Infinity, false, "--mark-read");
    expect(marked.printed).toHaveLength(2);
    expect(marked.t.err).toEqual([]);
    expect((await inboxRun(root, relay)).printed).toHaveLength(0);
  }, 30_000);

  it("names a single unmarked item in the singular", async () => {
    const { relay, root } = await inboxWith(["only"]);
    expect((await inboxRun(root, relay, Infinity, false)).t.err).toEqual([
      "wim: stdout is not a terminal, so this item stays unread (a pipe such as `| head` can cut one off part-way). Run `wim inbox` in a terminal to read and mark it, or add --mark-read to mark what this run printed.",
    ]);
    // Nothing waiting: nothing to say about marking.
    const { relay: r2, root: root2 } = await inboxWith([]);
    expect((await inboxRun(root2, r2, Infinity, false)).t.err).toEqual([]);
  }, 30_000);

  it("refuses --peek with --mark-read", async () => {
    const { relay, root } = await inboxWith([]);
    const t = term(root, relay);
    expect(await run(t, "inbox", "--peek", "--mark-read")).toBe(1);
    expect(t.err.at(-1)).toBe("wim: --peek marks nothing and --mark-read marks what is printed: use one");
  }, 30_000);

  it("lists --peek and --mark-read in its usage", async () => {
    const t = term("/nonexistent", new RelayHarness());
    expect(await run(t, "help", "inbox")).toBe(0);
    expect(t.out.at(-1)).toBe("wim inbox [--peek | --mark-read] [--as <name> [--take]]");
  });
});

/** A process stand-in whose stdout is `stdout`. */
function procWith(stdout: Writable): Proc {
  return {
    stdin: new PassThrough(),
    stdout,
    stderr: new PassThrough(),
    platform: "linux",
    pid: 7,
    ppid: 50,
    cwd: () => "/",
    once: () => undefined,
    on: () => undefined,
  } as unknown as Proc;
}

const machine = { homedir: () => "/h", hostname: () => "h", kill: () => undefined, wim: () => [] };

describe("print", () => {
  it("resolves true once stdout took the line", async () => {
    const out = new PassThrough();
    const io = processIo(procWith(out), machine);
    expect(await io.print!("one")).toBe(true);
    expect(await io.print!("two")).toBe(true);
    // Node 26 gives one chunk for each read, Node 24 all that is buffered.
    let text = "";
    for (let chunk: unknown; (chunk = out.read()) !== null; ) text += String(chunk);
    expect(text).toBe("one\ntwo\n");
  });

  it("resolves false for a write that fails (EPIPE), without an error thrown at the process", async () => {
    let writes = 0;
    const out = new Writable({
      write: (_chunk, _enc, done) => {
        writes++;
        done(writes === 1 ? null : Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
      },
    });
    const io = processIo(procWith(out), machine);
    expect(await io.print!("taken")).toBe(true);
    expect(await io.print!("refused")).toBe(false);
    // The stream is destroyed after the error: later lines are refused without a write.
    expect(await io.print!("after")).toBe(false);
    expect(writes).toBe(2);
  });

  it("resolves false for a stdout that was ended or destroyed", async () => {
    const ended = new PassThrough();
    ended.end();
    expect(await written(ended, "x", () => undefined)).toBe(false);
    const destroyed = new PassThrough();
    destroyed.destroy();
    expect(await written(destroyed, "x", () => undefined)).toBe(false);
  });

  it("resolves false once the reader at the other end of a real pipe has gone", async () => {
    // The reader takes one chunk and exits, as `head -n 1` does.
    const child = spawn(process.execPath, ["-e", "process.stdin.once('data', () => process.exit(0))"], { stdio: ["pipe", "ignore", "ignore"] });
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    const io = processIo(procWith(child.stdin), machine);
    expect(await io.print!("first")).toBe(true);
    await exited;
    // A pipe may still take a write the kernel buffered before it saw the reader go; it refuses
    // one soon after, and nothing is thrown at this process.
    let refused = false;
    for (let i = 0; i < 50 && !refused; i++) refused = !(await io.print!(`line ${i}`));
    expect(refused).toBe(true);
    await until(() => child.stdin.destroyed);
  }, 20_000);
});
