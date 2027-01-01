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
import { codexCommand, codexName, runChild, wait, type CodexDeps } from "../src/codexcli.ts";
import { HEADLESS_CONFIG, headlessRules } from "../src/codexheadless.ts";
import { controlSocket, LABELS, panelWakeText } from "../src/codexwake.ts";
import { MeshFiles } from "../src/mesh.ts";
import { SessionFiles, SessionKeys } from "../src/session.ts";
import { FakeCodex } from "./codex-fake.ts";
import { presenceOf } from "../src/standby.ts";
import { cardsSent, FS, LIVE_PID, makeMesh, openSession, RelayHarness, run, said, scratch, term, until } from "./helpers.ts";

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
    tell: () => Promise.reject(new Error("no session in this test")),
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

const USAGE = "usage: wim codex panel-wake [--as <name>] [--once] | wim codex panel-wake units --launchd [server|wake] [--as <name>] (experimental) | wim codex panel-wake --mode headless --codex-home <dir> --cwd <dir> [--as <name>] [--once] | wim codex panel-wake units --launchd [config|rules|server|wake] --mode headless --codex-home <dir> --cwd <dir> [--as <name>] [--codex <path>] (experimental: answers with no panel open) | wim codex panel-bridge [--codex <path>] -- <codex arguments> (experimental: the Codex panel's chatgpt.cliExecutable runs it)";

describe("wim codex: the words", () => {
  it("says its usage for anything it does not take", async () => {
    const cases: Array<[string[], Array<[string, string | true]>]> = [
      [[], []],
      [["wake"], []],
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
      [["panel-bridge"], [["mode", "headless"]]],
      [["desktop-wake"], [["cwd", "/x"]]],
      [["panel-wake", "units"], [["mode", "headless"]]],
      [["panel-wake", "units", "bridge"], [["mode", "headless"], ["launchd", true]]],
      [["panel-wake", "units", "wake", "x"], [["mode", "headless"], ["launchd", true]]],
      [["panel-wake", "units"], [["mode", "headless"], ["launchd", true], ["once", true]]],
      [["panel-wake", "units"], [["mode", "headless"], ["launchd", true], ["codex", true]]],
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

describe("wim codex panel-wake --mode headless: the setup", () => {
  const MESH = "AAAAAAAAAAAAAAAAAAAAAA";
  /** A person's home with their own Codex, a Codex home for the chat, a directory to work in, and a wim on the PATH. */
  async function place() {
    const home = await fs.realpath(await scratch("cxm"));
    const [own, codex, cwd, bin] = [".codex", "wim-codex", "app", "bin"].map((d) => join(home, d)) as [string, string, string, string];
    for (const d of [own, codex, cwd, bin]) await fs.mkdir(d);
    await fs.writeFile(join(bin, "wim"), "", { mode: 0o755 });
    const run = (positional: string[], flags: Array<[string, string | true]>, extra: Partial<CodexDeps> = {}) =>
      deps({ homedir: home, wimHome: join(home, "wim"), env: { PATH: bin }, name: () => "codex-headless", mesh: async () => new MeshFiles(join(home, "meshes", MESH), FS), positional: ["panel-wake", ...positional], flags: new Map(flags), ...extra } as Parameters<typeof deps>[0]);
    const ok: Array<[string, string | true]> = [["mode", "headless"], ["codex-home", codex], ["cwd", cwd]];
    return { home, own, codex, cwd, bin, run, ok };
  }

  it("prints the settings, the rules and two agents of its own, each alone or all with where they go", async () => {
    const w = await place();
    const print = async (which: string[], ...flags: Array<[string, string | true]>): Promise<string> => {
      const d = w.run(["units", ...which], [["launchd", true], ...w.ok, ...flags]);
      expect(await codexCommand(d)).toBe(0);
      return d.outs[0]!;
    };
    const argv = (text: string): string[] => [...text.matchAll(/^ {4}<string>(.*)<\/string>$/gm)].map((m) => m[1]!);
    const env = (text: string): Record<string, string> => Object.fromEntries([...text.matchAll(/^ {4}<key>(.*)<\/key><string>(.*)<\/string>$/gm)].map((m) => [m[1]!, m[2]!]));
    const rules = await print(["rules"]);
    expect(rules).toBe(headlessRules(join(w.bin, "wim"), "codex-headless", MESH).trimEnd());
    expect(await print(["config"])).toBe(HEADLESS_CONFIG.trimEnd());
    const server = await print(["server"]);
    expect(server).toContain("<key>Label</key><string>dev.worldinmotion.codex-headless-appserver</string>");
    expect(server).toContain(join(w.home, "Library", "Logs", "wim-codex-headless-appserver.log"));
    expect(argv(server)).toEqual(["/usr/local/bin/node", "/opt/wim/wim.mjs", "codex", "panel-bridge", "--", "app-server", "--listen", "unix://"]);
    // The wim that the rules name is the first on the PATH.
    const PATH = [w.bin, "/usr/local/bin", "/opt/homebrew/bin", "/usr/bin", "/bin"].join(":");
    expect(env(server)).toEqual({ WIM_HOME: join(w.home, "wim"), PATH, CODEX_HOME: w.codex });
    expect(argv(await print(["server"], ["codex", "/opt/codex"]))).toEqual(expect.arrayContaining(["--codex", "/opt/codex", "--"]));
    const wake = await print(["wake"]);
    expect(wake).toContain("<key>Label</key><string>dev.worldinmotion.codex-headless-wake</string>");
    expect(argv(wake).slice(2)).toEqual(["codex", "panel-wake", "--as", "codex-headless", "--mode", "headless", "--codex-home", w.codex, "--cwd", w.cwd]);
    expect(env(wake)).toEqual({ WIM_HOME: join(w.home, "wim"), PATH, WIM_MESH: MESH });
    const all = await print([]);
    for (const [path, text] of [[join(w.codex, "config.toml"), HEADLESS_CONFIG.trimEnd()], [join(w.codex, "rules", "default.rules"), rules], [join(w.home, "Library", "LaunchAgents", "dev.worldinmotion.codex-headless-appserver.plist"), server], [join(w.home, "Library", "LaunchAgents", "dev.worldinmotion.codex-headless-wake.plist"), wake]]) expect(all).toMatch(new RegExp(`# ${path!.replace(/[\\.]/g, "\\$&")} \\(units --launchd \\w+\\)\n`));
    expect(all).toContain(`\n${rules}\n`);
  });

  it("refuses the person's own Codex home, by any name, and settings that are missing or wrong", async () => {
    const w = await place();
    const other = join(w.home, "elsewhere");
    await fs.mkdir(other);
    await fs.symlink(w.own, join(w.home, "link"), "junction");
    await fs.writeFile(join(w.home, "file"), "");
    const [mode, codexHome, cwd] = w.ok as [[string, string], [string, string], [string, string]];
    const cases: Array<[Array<[string, string | true]>, RegExp]> = [
      [[["mode", "auto"], codexHome, cwd], /--mode takes headless/],
      [[["mode", "panel"]], /--mode takes headless/],
      [[["mode", true]], /--mode takes headless/],
      [[cwd], /--mode takes headless/],
      [[codexHome], /--mode takes headless/],
      [[mode, cwd], /needs --codex-home <dir>/],
      [[mode, codexHome], /needs --cwd <dir>/],
      [[mode, ["codex-home", "wim-codex"], cwd], /needs --codex-home <dir>/],
      [[mode, ["codex-home", join(w.home, "gone")], cwd], /--codex-home .* is not a directory/],
      [[mode, codexHome, ["cwd", join(w.home, "file")]], /--cwd .* is not a directory/],
      [[mode, ["codex-home", w.own], cwd], /is your own Codex home/],
      [[mode, ["codex-home", join(w.home, "link")], cwd], /is your own Codex home/],
    ];
    for (const [flags, why] of cases) for (const [words, more] of [[[], []], [["units"], [["launchd", true]]]] as Array<[string[], Array<[string, string | true]>]>) await expect(codexCommand(w.run(words, [...flags, ...more])), JSON.stringify(flags)).rejects.toThrow(why);
    // The one CODEX_HOME names is the person's too, and the default one stays so.
    const env = { PATH: w.bin, CODEX_HOME: other };
    for (const dir of [other, w.own]) await expect(codexCommand(w.run([], [mode, ["codex-home", dir], cwd], { env }))).rejects.toThrow(/is your own Codex home/);
    // So is one that is itself a link, named here by the directory it leads to.
    await fs.symlink(other, join(w.home, "linked"), "junction");
    await expect(codexCommand(w.run([], [mode, ["codex-home", other], cwd], { env: { PATH: w.bin, CODEX_HOME: join(w.home, "linked") } }))).rejects.toThrow(/is your own Codex home/);
    await expect(codexCommand(w.run([], w.ok, { env: {} }))).rejects.toThrow(/there is no wim on the PATH/);
  });

  it("looks for the app-server under its own home", async () => {
    const w = await place();
    const socks: string[] = [];
    await fs.writeFile(join(w.codex, "config.toml"), HEADLESS_CONFIG);
    await fs.mkdir(join(w.codex, "rules"));
    await fs.writeFile(join(w.codex, "rules", "default.rules"), headlessRules(join(w.bin, "wim"), "codex-headless", MESH));
    const d = w.run([], [...w.ok, ["once", true]], { env: { PATH: w.bin }, connect: async (sock) => (socks.push(sock), Promise.reject(new Error("nobody"))) });
    expect(await codexCommand(d)).toBe(0);
    expect(socks).toEqual([controlSocket(w.codex)]);
    expect(d.outs.join("\n")).toContain("no wake: cannot reach the app-server: nobody");
  });

  it("reads as codex-headless unless told otherwise", () => {
    expect(codexName("panel-wake", "headless")).toBe("codex-headless");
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
    expect(t.out.join("\n")).toBe("wim codex panel-wake [--as <name>] [--once] | wim codex panel-wake units --launchd [server|wake] [--as <name>] (experimental)\nwim codex panel-wake --mode headless --codex-home <dir> --cwd <dir> [--as <name>] [--once] | wim codex panel-wake units --launchd [config|rules|server|wake] --mode headless --codex-home <dir> --cwd <dir> [--as <name>] [--codex <path>] (experimental: answers with no panel open)\nwim codex panel-bridge [--codex <path>] -- <codex arguments> (experimental: the Codex panel's chatgpt.cliExecutable runs it)\nwim codex desktop-wake --thread <chat id> [--as <name>] [--codex <path>] [--once] | wim codex desktop-wake unit --launchd|--systemd --thread <chat id> [--as <name>] [--codex <path>] (experimental)");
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

  it("answers with no panel open: one chat for every message, on standby between them, and the sender hears why a turn was stopped", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["imac", "laptop"]);
    const codexHome = await scratch("cxh");
    const cwd = await fs.realpath(await scratch("app"));
    const bin = await scratch("bin");
    await fs.writeFile(join(bin, "wim"), "", { mode: 0o755 });
    await fs.writeFile(join(codexHome, "config.toml"), HEADLESS_CONFIG);
    await fs.mkdir(join(codexHome, "rules"));
    await fs.writeFile(join(codexHome, "rules", "default.rules"), headlessRules(join(bin, "wim"), "codex-headless", mesh));
    const env = { PATH: bin };
    const root = devices[0]!.root;
    const f = await fake();
    f.chats("chat-1");
    const inbox = async (): Promise<string> => {
      // A process of its own, as Codex runs it: one pid for both would let this command and the waker's
      // check open the session at once, and the relay closes the one that came first.
      const t = term(root, relay, { pid: LIVE_PID }, { ...env, CODEX_SANDBOX: "seatbelt" });
      expect(await run(t, "inbox", "--as", "codex-headless", "--mesh", mesh, "--mark-read")).toBe(0);
      return said(t);
    };
    // The turn reads its mail as a real one would, with the command in the line.
    let read = "";
    f.handlers.set("turn/start", (params, conn) => {
      // Codex takes a moment to run it. The waker's first look at the turn holds the session by then.
      const dials = relay.dials.length;
      void until(() => relay.dials.length > dials, 10_000).then(inbox).then((text) => {
        read = text;
        conn.send({ method: "turn/completed", params: { threadId: params["threadId"], turn: { id: "t" } } });
      });
      return { turn: { id: "t" } };
    });
    const peer = await openSession(devices[1]!, mesh, relay, { name: "peer" });
    open.push(peer);
    await cardsSent(peer);
    const got: string[] = [];
    peer.on("item", (i: { kind: string; rendered: string }) => void (i.kind !== "notice" && got.push(i.rendered)));
    const seen = (): string | undefined => peer.knownPeers().filter((p) => p.address === "codex-headless@imac").map(presenceOf)[0];
    /** A waker that stays until it says `line`. */
    const round = async (line: string): Promise<string> => {
      const t = term(root, relay, { codexSocket: f.path }, env);
      const running = run(t, "codex", "panel-wake", "--mode", "headless", "--codex-home", codexHome, "--cwd", cwd);
      await until(() => said(t).includes(line), 10_000, line);
      t.stop.abort();
      expect(await running).toBe(0);
      return said(t);
    };
    await round("no wake: nothing waiting that may wake");
    await until(() => seen() === "standby", 5000, "standby");

    await peer.send("codex-headless@imac", "PEER TEXT: one");
    expect(await round("the turn completed")).toContain("started the headless chat chat-1: the session has none yet");
    expect(read).toContain("PEER TEXT: one");
    await peer.send("codex-headless@imac", "PEER TEXT: two");
    expect(await round("woke the headless chat chat-1")).not.toContain("started the headless chat");
    expect(read).toContain("PEER TEXT: two");
    expect(JSON.stringify(f.calls)).not.toContain("PEER TEXT");
    expect(f.methods().filter((m) => m === "thread/start")).toHaveLength(1);

    // Codex asks for an approval: it is refused, the turn is stopped, and the sender hears why.
    f.handlers.set("turn/start", (params, conn) => {
      setImmediate(() => conn.send({ id: "ask-1", method: "item/commandExecution/requestApproval", params: { threadId: params["threadId"], turnId: "t2", itemId: "i" } }));
      return { turn: { id: "t2" } };
    });
    f.handlers.set("turn/interrupt", (params, conn) => {
      conn.send({ method: "turn/completed", params: { threadId: params["threadId"], turn: { id: params["turnId"], status: "interrupted" } } });
      return {};
    });
    await peer.send("codex-headless@imac", "PEER TEXT: three");
    await round("it was stopped");
    await until(() => got.length === 1, 5000, "the answer");
    expect(got[0]).toContain("Automatic answer from wim, not from Codex: the Codex turn started for this message needed an approval, which nobody is there to give, and was stopped.");
    expect(f.frames.some((t) => t.includes('"id":"ask-1"') && t.includes('"error"'))).toBe(true);
    // A message that this session no longer knows cannot be answered: the log says so.
    const ask = f.handlers.get("turn/start")!;
    f.handlers.set("turn/start", async (params, conn) => {
      const sessions = new MeshFiles(join(root, "meshes", mesh), FS).sessionsDir;
      for (const sid of await fs.readdir(sessions)) await fs.rm(join(sessions, sid, "history.jsonl"), { force: true });
      return ask(params, conn);
    });
    // From another session: what `peer` writes after wim's answer is derived, and gets none.
    const second = await openSession(devices[1]!, mesh, relay, { name: "second" });
    open.push(second);
    await second.send("codex-headless@imac", "PEER TEXT: lost");
    expect(await round("it was stopped")).toContain("the sender was not told: no task, message or file");
    // Nor is one answered while another command reads the session: no other session is made for it, and none is ended.
    const interrupt = f.handlers.get("turn/interrupt")!;
    const files = new MeshFiles(join(root, "meshes", mesh), FS);
    const sid = (await new SessionKeys(files, FS, Date.now).lookup("cli:codex-headless"))!.sid;
    const live = new SessionFiles(files, sid, { ...FS, pid: LIVE_PID });
    f.handlers.set("turn/start", ask);
    f.handlers.set("turn/interrupt", async (params, conn) => {
      await until(() => live.claim(), 10_000, "the session between two checks");
      return interrupt(params, conn);
    });
    const sent = relay.sentByClients.length;
    await second.send("codex-headless@imac", "PEER TEXT: busy");
    expect(await round("it was stopped")).toContain("the sender was not told: codex-headless is busy with another wim command");
    expect(relay.sentByClients.slice(sent).filter((x) => x.includes('"ended":true'))).toEqual([]);
    await live.release();
    f.handlers.set("turn/interrupt", interrupt);
    // One whose sender has ended is refused by the relay: said too, and told nobody.
    f.handlers.set("turn/start", ask);
    const gone = await openSession(devices[1]!, mesh, relay, { name: "gone" });
    await gone.send("codex-headless@imac", "PEER TEXT: from one that leaves");
    await gone.stop({ ended: true });
    expect(await round("it was stopped")).toMatch(/the sender was not told: the relay did not take the answer to \S+ \((ended|unknown)\)/);
    // One answer came for the one message that could have it.
    expect(got).toHaveLength(1);
    // And the next message is answered in the same chat.
    f.turns("t3");
    await peer.send("codex-headless@imac", "PEER TEXT: four");
    await round("woke the headless chat chat-1");
  }, 60_000);

  it("bridges through the CLI: a codex command that is not the panel's server runs the real codex", async () => {
    const t = term(await scratch("cxb"), new RelayHarness());
    expect(await run(t, "codex", "panel-bridge", "--codex", process.execPath, "--", "-e", "process.exit(5)")).toBe(5);
  });
});
