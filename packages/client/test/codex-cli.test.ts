// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// `wim codex panel-wake|panel-bridge` from the command line: the words, the refusals, the printed
// launchd agents, the real codex for the bridge, and one wake end to end: a peer's message through
// the in-process relay, the panel's CLI session, and a fake app-server control socket.

import { promises as fs } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { codexCommand, runChild, wait, type CodexDeps } from "../src/codexcli.ts";
import { LABELS, panelWakeText } from "../src/codexwake.ts";
import { MeshFiles } from "../src/mesh.ts";
import { FakeCodex } from "./codex-fake.ts";
import { presenceOf } from "../src/standby.ts";
import { cardsSent, FS, makeMesh, openSession, RelayHarness, run, said, scratch, term, until } from "./helpers.ts";

const PRIVATE = '[analytics]\nenabled = false\n[feedback]\nenabled = false\n[otel]\nmetrics_exporter = "none"\n';

const open: Array<{ stop(): Promise<unknown> }> = [];
afterEach(async () => {
  for (const s of open.splice(0)) await s.stop().catch(() => undefined);
});

async function fake(): Promise<FakeCodex> {
  const f = await FakeCodex.start();
  open.push(f);
  return f;
}

function deps(extra: Partial<CodexDeps> & { flags?: Map<string, string | true> } = {}): CodexDeps & { outs: string[]; errs: string[] } {
  const outs: string[] = [];
  const errs: string[] = [];
  return {
    env: {},
    homedir: "/Users/me",
    wimHome: "/Users/me/.config/worldinmotion",
    version: "0.0.0-test",
    positional: [],
    flags: new Map(),
    name: () => "codex-panel",
    mesh: () => Promise.reject(new Error("no mesh in this test")),
    drain: () => Promise.reject(new Error("no session in this test")),
    fsEnv: FS,
    wim: ["/usr/local/bin/node", "/opt/wim/wim.mjs"],
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    out: (l) => void outs.push(l),
    err: (l) => void errs.push(l),
    now: Date.now,
    signal: new AbortController().signal,
    ...extra,
    outs,
    errs,
  };
}

const USAGE = "usage: wim codex panel-wake [--as <name>] [--once] | wim codex panel-wake units --launchd [server|wake] [--as <name>] (experimental) | wim codex panel-bridge [--codex <path>] -- <codex arguments> (experimental: the Codex panel's chatgpt.cliExecutable runs it) | wim codex desktop-wake [--as <name>] [--once] | wim codex desktop-wake units --systemd server|wake [--codex <path>] [--as <name>] (experimental)";

describe("wim codex: the words", () => {
  it("says its usage for anything it does not take", async () => {
    const cases: Array<[string[], Array<[string, string | true]>]> = [
      [[], []],
      [["wake"], []],
      [["panel-wake", "units"], [["systemd", true]]],
      [["desktop-wake"], [["systemd", true]]],
      [["desktop-wake", "units"], [["launchd", true]]],
      [["desktop-wake", "units"], []],
      [["desktop-wake", "units"], [["systemd", true]]],
      [["desktop-wake", "units", "both"], [["systemd", true]]],
      [["desktop-wake", "units", "wake"], [["systemd", true], ["once", true]]],
      [["desktop-wake", "units", "server"], [["systemd", true], ["codex", true]]],
      [["panel-wake", "now"], []],
      [["panel-wake"], [["launchd", true]]],
      [["panel-wake"], [["codex", "/x"]]],
      [["panel-wake", "units"], []],
      [["panel-wake", "units", "both"], [["launchd", true]]],
      [["panel-wake", "units", "server", "wake"], [["launchd", true]]],
      [["panel-wake", "units"], [["launchd", true], ["once", true]]],
      [["panel-wake", "units"], [["launchd", true], ["codex", "/x"]]],
      [["panel-bridge"], [["once", true]]],
      [["panel-bridge"], [["launchd", true]]],
      [["panel-bridge"], [["as", "p"]]],
      [["panel-bridge"], [["codex", true]]],
    ];
    for (const [positional, flags] of cases) await expect(codexCommand(deps({ positional, flags: new Map(flags) })), positional.join(" ")).rejects.toThrow(USAGE);
  });

  it("refuses to start the waker or print its agents under an agent's variables, but not for CODEX_HOME", async () => {
    for (const env of [{ CLAUDECODE: "1" }, { CODEX_SANDBOX: "seatbelt" }]) {
      for (const positional of [["panel-wake"], ["panel-wake", "units"]]) {
        await expect(codexCommand(deps({ env, positional }))).rejects.toThrow(`${Object.keys(env)[0]} is set: an agent's shell does not start the panel wake. Run it from your own terminal or a launchd agent (wim codex panel-wake units --launchd)`);
      }
    }
    const d = deps({ env: { CODEX_HOME: "/c" }, positional: ["panel-wake", "units"], flags: new Map([["launchd", true]]) });
    expect(await codexCommand(d)).toBe(0);
  });

  it("carries CODEX_HOME and the chosen mesh (--mesh, else WIM_MESH) into the printed agents", async () => {
    const flagged = deps({ env: { CODEX_HOME: "/c/home", WIM_MESH: "from-env" }, positional: ["panel-wake", "units", "wake"], flags: new Map<string, string | true>([["launchd", true], ["mesh", "m2"]]) });
    expect(await codexCommand(flagged)).toBe(0);
    expect(flagged.outs[0]).toContain("<key>CODEX_HOME</key><string>/c/home</string>");
    expect(flagged.outs[0]).toContain("<key>WIM_MESH</key><string>m2</string>");
    const fromEnv = deps({ env: { WIM_MESH: "from-env" }, positional: ["panel-wake", "units", "wake"], flags: new Map([["launchd", true]]) });
    expect(await codexCommand(fromEnv)).toBe(0);
    expect(fromEnv.outs[0]).toContain("<key>WIM_MESH</key><string>from-env</string>");
    expect(fromEnv.outs[0]).not.toContain("CODEX_HOME");
  });

  it("prints both launchd agents, or one, for this wim and its home", async () => {
    const both = deps({ positional: ["panel-wake", "units"], flags: new Map([["launchd", true]]) });
    expect(await codexCommand(both)).toBe(0);
    expect(both.outs).toHaveLength(1);
    expect(both.outs[0]).toContain(`<key>Label</key><string>${LABELS.server}</string>`);
    expect(both.outs[0]).toContain(`<key>Label</key><string>${LABELS.wake}</string>`);
    expect(both.outs[0]).toContain("<key>PATH</key><string>/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin</string>");
    const one = deps({ positional: ["panel-wake", "units", "wake"], flags: new Map([["launchd", true]]), name: () => "p2" });
    expect(await codexCommand(one)).toBe(0);
    expect(one.outs[0]!.startsWith("<?xml")).toBe(true);
    expect(one.outs[0]).toContain("<string>p2</string>");
    expect(one.outs[0]).not.toContain(LABELS.server);
    const node = deps({ positional: ["panel-wake", "units", "server"], flags: new Map([["launchd", true]]), wim: ["/opt/node/bin/node", "/w.mjs"] });
    expect(await codexCommand(node)).toBe(0);
    expect(node.outs[0]).toContain("<string>/opt/node/bin:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin</string>");
  });

  it("bridges to the socket under CODEX_HOME, and runs the codex it is told to, else the newest extension's", async () => {
    const codexHome = await scratch("cxh");
    const missing = deps({ positional: ["panel-bridge", "app-server"], env: { CODEX_HOME: codexHome } });
    expect(await codexCommand(missing)).toBe(1);
    expect(missing.errs[0]).toContain(join(codexHome, "app-server-control", "app-server-control.sock"));
    const ran: string[] = [];
    const named = deps({ positional: ["panel-bridge", "--version"], flags: new Map([["codex", "/x/codex"]]), spawn: (file) => (ran.push(file), { exited: Promise.resolve(0), kill: () => undefined }) });
    expect(await codexCommand(named)).toBe(0);
    expect(ran).toEqual(["/x/codex"]);
    const home = await scratch("cxu");
    const none = deps({ positional: ["panel-bridge", "--version"], homedir: home });
    expect(await codexCommand(none)).toBe(1);
    expect(none.errs).toEqual(["wim codex panel-bridge: no codex binary found: install the Codex extension, or name the binary with --codex <path>"]);
  });
});

describe("wim codex panel-wake: where it looks", () => {
  it("uses the control socket and config.toml under CODEX_HOME, else ~/.codex", async () => {
    for (const [env, home] of [[{ CODEX_HOME: "/c/x" }, "/c/x"], [{}, join("/Users/me", ".codex")]] as const) {
      const d = deps({ env, positional: ["panel-wake"], flags: new Map([["once", true]]), mesh: async () => new MeshFiles("/no/mesh", FS) });
      expect(await codexCommand(d)).toBe(0);
      expect(d.outs[0]).toBe(`wim codex panel-wake (experimental): wakes the Codex panel on ${join(home, "app-server-control", "app-server-control.sock")} for the session codex-panel, one check.`);
      expect(d.outs[1]).toContain(`no wake: ${join(home, "config.toml")} does not set analytics.enabled = false`);
    }
  });
});

describe("wim codex: processes and timers", () => {
  it("runs the real codex with this process's stdio and gives its exit code", async () => {
    const errs: string[] = [];
    const err = (l: string): void => void errs.push(l);
    expect(await runChild(process.execPath, ["-e", "process.exit(4)"], err).exited).toBe(4);
    const missing = join(await scratch("cxn"), "no-such-codex");
    expect(await runChild(missing, [], err).exited).toBe(1);
    expect(errs).toEqual([expect.stringMatching(new RegExp(`^wim codex panel-bridge: cannot run ${missing.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}: .*ENOENT`))]);
    const long = runChild(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], err);
    long.kill();
    expect(await long.exited).toBe(1);
  });

  it("waits, and stops waiting when the signal aborts", async () => {
    const stop = new AbortController();
    const started = Date.now();
    await wait(5, stop.signal);
    const pending = wait(60_000, stop.signal);
    stop.abort();
    await pending;
    await wait(60_000, stop.signal);
    expect(Date.now() - started).toBeLessThan(5000);
  });
});

describe("wim codex from the command line", () => {
  it("is listed in the help", async () => {
    const t = term(await scratch("cxhelp"), new RelayHarness());
    expect(await run(t, "help", "codex")).toBe(0);
    expect(t.out.join("\n")).toBe("wim codex panel-wake [--as <name>] [--once] | wim codex panel-wake units --launchd [server|wake] [--as <name>] (experimental)\nwim codex panel-bridge [--codex <path>] -- <codex arguments> (experimental: the Codex panel's chatgpt.cliExecutable runs it)\nwim codex desktop-wake [--as <name>] [--once] | wim codex desktop-wake units --systemd server|wake [--codex <path>] [--as <name>] (experimental)");
    const bad = term(await scratch("cxhelp"), new RelayHarness());
    expect(await run(bad, "codex", "panel-wake", "--prompt", "x")).toBe(2);
  });

  it("wakes the panel for a trusted peer's message, with the fixed line, and Codex can then read it as the session", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["imac", "laptop"]);
    const root = devices[0]!.root;
    const codexHome = await scratch("cxh");
    await fs.writeFile(join(codexHome, "config.toml"), PRIVATE);
    const f = await fake();
    f.threads([{ id: "thread-1", status: "idle" }]);
    f.turns("turn-1");
    const env = { CODEX_HOME: codexHome };
    // The first `wim inbox` registers codex-panel@imac with the relay, so sends to it queue.
    const prime = term(root, relay, {}, env);
    expect(await run(prime, "inbox", "--as", "codex-panel")).toBe(0);
    expect(said(prime)).toContain("Nothing new for codex-panel@imac.");
    const peer = await openSession(devices[1]!, mesh, relay, { name: "peer" });
    open.push(peer);
    await peer.ready(3000);
    expect((await peer.send("codex-panel@imac", "PEER TEXT: please review")).results[0]!.status).toBe("queued");

    const t = term(root, relay, { codexSocket: f.path }, env);
    expect(await run(t, "codex", "panel-wake", "--once")).toBe(0);
    expect(said(t)).toMatch(/woke thread thread-1 \(1 messages, 0 notices waiting\); the turn completed/);
    const text = (f.calls.find((c) => c.method === "turn/start")!.params["input"] as Array<{ text: string }>)[0]!.text;
    expect(text).toBe(panelWakeText("codex-panel", mesh, 1));
    expect(text).not.toContain("PEER TEXT");

    // The same message does not wake again; Codex reads it with the command the line names.
    const again = term(root, relay, { codexSocket: f.path }, env);
    expect(await run(again, "codex", "panel-wake", "--once", "--as", "codex-panel")).toBe(0);
    expect(said(again)).toContain("no wake: nothing new since the last announcement");
    // The line names the mesh, so a WIM_MESH Codex's shell inherits points nowhere else.
    const read = term(root, relay, {}, { ...env, CODEX_SANDBOX: "seatbelt", WIM_MESH: "not-this-mesh" });
    expect(await run(read, "inbox", "--as", "codex-panel", "--mesh", mesh, "--mark-read")).toBe(0);
    expect(said(read)).toContain("PEER TEXT: please review");
  }, 30_000);

  it("shows peers a waker that checks in as standby, busy while the turn it woke runs, and offline once it stopped", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["imac", "laptop"]);
    const codexHome = await scratch("cxh");
    await fs.writeFile(join(codexHome, "config.toml"), PRIVATE);
    const f = await fake();
    f.threads([{ id: "thread-1", status: "idle" }]);
    let end: (() => void) | undefined;
    f.handlers.set("turn/start", (params, conn) => {
      end = () => conn.send({ method: "turn/completed", params: { threadId: params["threadId"], turn: { id: "t" } } });
      return { turn: { id: "t" } };
    });
    let ahead = 0;
    const peer = await openSession(devices[1]!, mesh, relay, { name: "peer", now: () => Date.now() + ahead });
    open.push(peer);
    await cardsSent(peer);
    const seen = (): string | undefined => {
      const row = peer.knownPeers().find((p) => p.address === "codex-panel@imac");
      return row === undefined ? undefined : presenceOf(row);
    };
    const t = term(devices[0]!.root, relay, { codexSocket: f.path }, { CODEX_HOME: codexHome });
    const waking = run(t, "codex", "panel-wake");
    // Its first check is over, so it waits for the next one.
    await until(() => seen() === "standby" && said(t).includes("no wake: nothing waiting"), 5000, "standby");
    t.stop.abort();
    expect(await waking).toBe(0);

    // Mail wakes it at the next check: here, a waker started again.
    expect(await peer.send("codex-panel@imac", "please review")).toMatchObject({ results: [{ status: "queued" }], standby: [{ to: "codex-panel@imac" }] });
    const again = term(devices[0]!.root, relay, { codexSocket: f.path }, { CODEX_HOME: codexHome });
    const turning = run(again, "codex", "panel-wake");
    await until(() => end !== undefined && seen() === "busy", 5000, "busy");
    // The command the woken turn runs opens the session itself, and the row stays busy.
    const read = term(devices[0]!.root, relay, {}, { CODEX_HOME: codexHome });
    expect(await run(read, "inbox", "--as", "codex-panel", "--mark-read")).toBe(0);
    expect(seen()).toBe("busy");
    again.stop.abort();
    expect(await turning).toBe(0);
    ahead = 46_000;
    expect(seen()).toBe("offline");
  }, 30_000);

  it("shows peers a panel busy while the person's own turn runs, and takes mail that comes meanwhile once", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["imac", "laptop"]);
    const codexHome = await scratch("cxh");
    await fs.writeFile(join(codexHome, "config.toml"), PRIVATE);
    const f = await fake();
    f.threads([{ id: "thread-1", status: "idle" }]);
    f.turns("turn-1");
    const peer = await openSession(devices[1]!, mesh, relay, { name: "peer" });
    open.push(peer);
    await cardsSent(peer);
    const seen = (): string | undefined => peer.knownPeers().filter((p) => p.address === "codex-panel@imac").map(presenceOf)[0];
    const root = devices[0]!.root;
    /** One check of a waker that stays, as one of its rounds. */
    const round = async (line: string): Promise<void> => {
      const t = term(root, relay, { codexSocket: f.path }, { CODEX_HOME: codexHome });
      const running = run(t, "codex", "panel-wake");
      await until(() => said(t).includes(line), 5000, line);
      t.stop.abort();
      expect(await running).toBe(0);
    };
    // A woken turn ends with a turn mark, which the next checks must not report as this turn's end.
    await round("no wake: nothing waiting");
    await peer.send("codex-panel@imac", "one");
    await round("the turn completed");
    const inbox = async (): Promise<string> => {
      const t = term(root, relay, {}, { CODEX_HOME: codexHome });
      expect(await run(t, "inbox", "--as", "codex-panel", "--mark-read")).toBe(0);
      return said(t);
    };
    expect(await inbox()).toContain("one");

    f.threads([{ id: "thread-1", status: "active" }]);
    const told: string[] = [];
    peer.on("item", (i: { kind: string; rendered: string }) => void (i.kind === "notice" && told.push(i.rendered)));
    await peer.notifyWhenIdle(["codex-panel@imac"]);
    await peer.send("codex-panel@imac", "PEER TEXT: during the turn");
    await round("a turn is running in Codex");
    await until(() => seen() === "busy", 5000, "busy");
    await round("a turn is running in Codex");
    expect(seen()).toBe("busy");
    expect(told).toEqual([]);
    expect(f.methods().filter((m) => m === "turn/start")).toHaveLength(1);

    // Over: a peer waiting for it to be idle hears so, and the message wakes the panel once.
    f.threads([{ id: "thread-1", status: "idle" }]);
    await round("woke thread thread-1 (1 messages, 0 notices waiting); the turn completed");
    await until(() => told.length === 1, 5000, "the idle notice");
    const read = await inbox();
    expect(read.split("PEER TEXT: during the turn")).toHaveLength(2);
    expect(await inbox()).not.toContain("PEER TEXT");
    await round("no wake: nothing waiting");
    expect(f.methods().filter((m) => m === "turn/start")).toHaveLength(2);
  }, 30_000);

  it("bridges through the CLI: a codex command that is not the panel's server runs the real codex", async () => {
    const t = term(await scratch("cxb"), new RelayHarness());
    expect(await run(t, "codex", "panel-bridge", "--codex", process.execPath, "--", "-e", "process.exit(5)")).toBe(5);
  });
});

describe("wim codex desktop-wake", () => {
  it("leaves the start and service setup to the person and requires a private runtime path", async () => {
    for (const positional of [["desktop-wake"], ["desktop-wake", "units", "wake"]]) {
      await expect(codexCommand(deps({ env: { AI_AGENT: "1" }, positional }))).rejects.toThrow("AI_AGENT is set");
    }
    for (const runtime of [undefined, "relative"]) {
      await expect(codexCommand(deps({ positional: ["desktop-wake"], env: { XDG_RUNTIME_DIR: runtime } }))).rejects.toThrow("absolute XDG_RUNTIME_DIR");
    }
    const d = deps({ positional: ["desktop-wake"], flags: new Map([["once", true]]), env: { XDG_RUNTIME_DIR: "/run/user/44" }, mesh: async () => new MeshFiles("/none", FS) });
    expect(await codexCommand(d)).toBe(0);
    expect(d.outs[0]).toContain("desktop-wake (experimental): wakes a new Codex inbox thread on /run/user/44/wim-codex/desktop.sock");
  });

  it("prints one correctly quoted service, including the selected mesh and runtime socket", async () => {
    const flags = new Map<string, string | true>([["systemd", true]]);
    const server = deps({ positional: ["desktop-wake", "units", "server"], flags });
    expect(await codexCommand(server)).toBe(0);
    expect(server.outs[0]).toContain('ExecStart="/usr/lib/chatgpt/resources/codex" "app-server" "--listen" unix://%t/wim-codex/desktop.sock');
    expect(server.outs[0]).toContain("RuntimeDirectory=wim-codex\nRuntimeDirectoryMode=0700");
    for (const path of ["codex", "/bad\nExecStart=/bin/false"]) {
      flags.set("codex", path);
      await expect(codexCommand(server)).rejects.toThrow("absolute executables and no control characters");
    }
    flags.set("codex", '/path with spaces/%n/$HOME/"codex"');
    await codexCommand(server);
    expect(server.outs[1]).toContain('ExecStart="/path with spaces/%%n/$$HOME/\\"codex\\""');
    const wake = deps({ positional: ["desktop-wake", "units", "wake"], flags, env: { CODEX_HOME: "/c/%t" }, name: () => "inbox" });
    await codexCommand(wake);
    expect(wake.outs[0]).toContain('Environment="CODEX_HOME=/c/%%t"');
    expect(wake.outs[0]).toContain('ExecStart="/usr/local/bin/node" "/opt/wim/wim.mjs" "codex" "desktop-wake" "--as" "inbox"');
    expect(wake.outs[0]).not.toContain("WIM_MESH=");
    flags.set("mesh", "chosen");
    await codexCommand(wake);
    expect(wake.outs[1]).toContain('Environment="WIM_MESH=chosen"');
  });

  it("delivers a queued message only to the new thread's inbox tool and leaves it unread", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["linux", "laptop"]);
    const root = devices[0]!.root;
    const env = { CODEX_HOME: await scratch("desk") };
    await fs.writeFile(join(env.CODEX_HOME, "config.toml"), PRIVATE);
    const f = await fake();
    const threadId = "00000000-0000-0000-0000-000000000001";
    f.handlers.set("initialize", () => ({ userAgent: "Codex Desktop/0.180.0-alpha.5.1 (Linux)" }));
    f.handlers.set("thread/start", () => ({ thread: { id: threadId, ephemeral: false, status: { type: "idle" } }, sandbox: { type: "readOnly" } }));
    f.turns("t", false);
    const once = async () => {
      const t = term(root, relay, { codexSocket: f.path }, env);
      expect(await run(t, "codex", "desktop-wake", "--once")).toBe(0);
      return said(t);
    };
    expect(await once()).toContain("nothing waiting that may wake");
    expect(f.methods()).not.toContain("thread/start");
    const peer = await openSession(devices[1]!, mesh, relay, { name: "peer" });
    open.push(peer);
    await peer.ready(3000);
    expect((await peer.send("codex-desktop@linux", "PEER TEXT: reply now")).results[0]!.status).toBe("queued");
    const wake = once();
    await until(() => f.methods().includes("turn/start"));
    expect(f.calls[0]!.params["capabilities"]).toEqual({ experimentalApi: true });
    expect(f.methods()).not.toContain("thread/resume");
    expect(f.frames.join(" ")).not.toContain("PEER TEXT");
    const conn = f.conns.at(-1)!;
    conn.send({ id: 70, method: "item/tool/call", params: { threadId, turnId: "t", tool: "wim_read_inbox" } });
    await until(() => f.frames.some((frame) => frame.includes("PEER TEXT")));
    conn.send({ method: "turn/completed", params: { threadId, turn: { id: "t" } } });
    const output = await wake;
    expect(output).toContain(`codex://threads/${threadId}`);
    expect(output).not.toContain("PEER TEXT");
    expect(await once()).toContain("nothing new since the last announcement");
    const read = term(root, relay, {}, env);
    expect(await run(read, "inbox", "--as", "codex-desktop", "--peek")).toBe(0);
    expect(said(read)).toContain("PEER TEXT: reply now");
  }, 30_000);
});
