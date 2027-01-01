// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { homedir, tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { BACKOFF_MS, clientCommand, clientCwd, crashReportsTerminal, HOLD_OPEN, nightWatchCommand, nightWatchTerminal, NodeNotFound, recoveryTerminal, signerTerminal, EventsProcess, LineSplitter, MAX_LINE, REQUEST_TIMEOUT_MS, RequestError, STABLE_MS, type Child, type SpawnFn, type Timers } from "../src/process.ts";
import type { WimEvent } from "../src/protocol.ts";
import { flush } from "./helpers.ts";

const FIXTURE = fileURLToPath(new URL("./fixtures/fake-wim.mjs", import.meta.url));

describe("LineSplitter", () => {
  it("splits across chunks, strips CR, skips blank lines, and keeps UTF-8 split across chunks", () => {
    const lines: string[] = [];
    const s = new LineSplitter((l) => lines.push(l), () => lines.push("DROP"));
    const euro = Buffer.from("€", "utf8");
    s.push(Buffer.from("ab"));
    s.push(Buffer.from("c\r\n\n  \nx"));
    s.push(euro.subarray(0, 1));
    s.push(Buffer.concat([euro.subarray(1), Buffer.from("\n")]));
    expect(lines).toEqual(["abc", `x${"€"}`]);
  });

  it("drops an overlong line once and resumes after its newline", () => {
    const lines: string[] = [];
    const s = new LineSplitter((l) => lines.push(l), () => lines.push("DROP"), 4);
    s.push(Buffer.from("12345"));
    s.push(Buffer.from("678"));
    s.push(Buffer.from("90123"));
    s.push(Buffer.from("\nok\n"));
    expect(lines).toEqual(["DROP", "ok"]);
    expect(MAX_LINE).toBeGreaterThan(1024 * 1024);
  });
});

class FakeChild extends EventEmitter implements Child {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly written: string[] = [];
  killed = false;
  constructor() {
    super();
    this.stdin.on("data", (c: Buffer) => this.written.push(...c.toString("utf8").split("\n").filter((l) => l !== "")));
  }
  kill(): boolean {
    this.killed = true;
    return true;
  }
  line(o: unknown): void {
    this.stdout.write(`${JSON.stringify(o)}\n`);
  }
  requests(): { id: string; op: string; args: unknown; v: number }[] {
    return this.written.map((l) => JSON.parse(l) as { id: string; op: string; args: unknown; v: number });
  }
}

class ManualTimers implements Timers {
  readonly queue: { fn: () => void; ms: number; handle: number }[] = [];
  private next = 1;
  setTimeout(fn: () => void, ms: number): unknown {
    const handle = this.next++;
    this.queue.push({ fn, ms, handle });
    return handle;
  }
  clearTimeout(handle: unknown): void {
    const i = this.queue.findIndex((t) => t.handle === handle);
    if (i >= 0) this.queue.splice(i, 1);
  }
  /** Runs the oldest timer with this delay. */
  fire(ms: number): void {
    const i = this.queue.findIndex((t) => t.ms === ms);
    if (i < 0) throw new Error(`no timer for ${ms} ms in ${JSON.stringify(this.queue.map((t) => t.ms))}`);
    this.queue.splice(i, 1)[0]!.fn();
  }
}

function harness(over: { command?: () => { cmd: string; args: string[]; env: NodeJS.ProcessEnv; cwd: string }; spawn?: SpawnFn } = {}) {
  const children: FakeChild[] = [];
  const events: WimEvent[] = [];
  const states: string[] = [];
  const logs: string[] = [];
  const timers = new ManualTimers();
  let clock = 1000;
  const spawn = vi.fn<SpawnFn>(() => {
    const c = new FakeChild();
    children.push(c);
    return c;
  });
  const proc = new EventsProcess({
    command: over.command ?? (() => ({ cmd: "wim", args: ["events", "--json"], env: { A: "1" }, cwd: "/work" })),
    onEvent: (e) => events.push(e),
    onState: (s, d) => states.push(d === undefined ? s : `${s}: ${d}`),
    log: (l) => logs.push(l),
    spawn: over.spawn ?? spawn,
    timers,
    now: () => clock,
  });
  return { proc, children, events, states, logs, timers, spawn, advance: (ms: number) => (clock += ms) };
}

describe("EventsProcess", () => {
  it("spawns the command once and delivers events, logging bad lines and stderr", async () => {
    const h = harness();
    h.proc.start();
    h.proc.start();
    expect(h.spawn).toHaveBeenCalledTimes(1);
    expect(h.spawn).toHaveBeenCalledWith("wim", ["events", "--json"], { cwd: "/work", env: { A: "1" }, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    const c = h.children[0]!;
    // Running: a request reaches the child.
    void h.proc.request("snapshot").catch(() => undefined);
    await flush();
    expect(c.requests().map((r) => r.op)).toEqual(["snapshot"]);
    c.line({ v: 1, type: "connection", at: 1, state: "open" });
    c.line({ v: 1, type: "weather", at: 1 });
    c.line({ v: 9, type: "connection", at: 1, state: "open" });
    c.stderr.write("warming up\n");
    await flush();
    expect(h.events).toEqual([{ type: "connection", at: 1, state: "open" }]);
    expect(h.logs).toContain("ignored a line from wim events: unsupported version 9");
    expect(h.logs).toContain("warming up");
    expect(h.states).toEqual(["starting"]);
  });

  it("matches responses to requests by id", async () => {
    const h = harness();
    h.proc.start();
    const c = h.children[0]!;
    const ok = h.proc.request("history", { limit: 5 });
    const bad = h.proc.request("approve", { held: "x" });
    const plain = h.proc.request("snapshot");
    await flush();
    const [r1, r2, r3] = c.requests();
    expect(r1).toEqual({ v: 1, id: "r1", op: "history", args: { limit: 5 } });
    expect(r3).toEqual({ v: 1, id: "r3", op: "snapshot", args: {} });
    c.line({ v: 1, type: "response", at: 1, id: r2!.id, ok: false, error: { code: "not_found", message: "no held message x" } });
    c.line({ v: 1, type: "response", at: 1, id: r1!.id, ok: true, result: { messages: [] } });
    c.line({ v: 1, type: "response", at: 1, id: r3!.id, ok: true });
    c.line({ v: 1, type: "response", at: 1, id: "stray", ok: true });
    await expect(ok).resolves.toEqual({ messages: [] });
    await expect(plain).resolves.toEqual({});
    const err = await bad.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RequestError);
    expect(err).toMatchObject({ code: "not_found", message: "no held message x" });
    expect(h.logs).toContain('a response to no pending request ("stray")');
    expect(h.timers.queue).toEqual([]);
  });

  it("times a request out", async () => {
    const h = harness();
    h.proc.start();
    const p = h.proc.request("send", {}, 500);
    h.timers.fire(500);
    await expect(p).rejects.toMatchObject({ code: "timeout", message: "no answer to send within 0.5 s" });
    const q = h.proc.request("send");
    h.timers.fire(REQUEST_TIMEOUT_MS);
    await expect(q).rejects.toMatchObject({ code: "timeout" });
  });

  it("reads the lines a client wrote before it exited, though they arrive after its exit", async () => {
    const h = harness();
    h.proc.start();
    const c = h.children[0]!;
    // The process is gone (`exit`) while its last line is still in the pipe; `close` comes once
    // the pipes are drained, and only then is it finished with.
    c.emit("exit", 0, null);
    c.stdout.write(`${JSON.stringify({ v: 1, type: "created", at: 2, mesh: "ab…", recovery: "not_collected" })}\n`);
    await flush();
    expect(h.states).toEqual(["starting"]);
    c.emit("close", 0, null);
    expect(h.events).toEqual([{ type: "created", at: 2, mesh: "ab…", recovery: "not_collected" }]);
    expect(h.states).toEqual(["starting", "exited: exited with code 0"]);
  });

  it("refuses a request while not running", async () => {
    const h = harness();
    await expect(h.proc.request("snapshot")).rejects.toMatchObject({ code: "closed" });
  });

  it("restarts with backoff after an exit, failing what was pending, and resets after a stable run", async () => {
    const h = harness();
    h.proc.start();
    const p = h.proc.request("snapshot");
    h.children[0]!.stderr.write("wim: this device is not set up: run `wim init` first\n");
    await flush();
    h.children[0]!.emit("close", 2, null);
    await expect(p).rejects.toMatchObject({ code: "closed", message: "the wim events process exited with code 2: wim: this device is not set up: run `wim init` first" });
    // Not running until the restart: a request is refused at once.
    await expect(h.proc.request("snapshot")).rejects.toMatchObject({ code: "closed", message: "the wim events process is not running" });
    expect(h.states).toEqual(["starting", "exited: exited with code 2: wim: this device is not set up: run `wim init` first"]);
    expect(h.logs).toContain("restarting in 1 s");
    h.timers.fire(BACKOFF_MS[0]!);
    expect(h.children.length).toBe(2);
    h.children[1]!.emit("close", null, "SIGTERM");
    expect(h.states.at(-1)).toBe("exited: stopped by SIGTERM");
    h.timers.fire(BACKOFF_MS[1]!);
    for (let i = 2; i < BACKOFF_MS.length + 1; i += 1) {
      h.children[i]!.emit("close", 1, null);
      h.timers.fire(BACKOFF_MS[Math.min(i, BACKOFF_MS.length - 1)]!);
    }
    // A process that stayed up long enough starts the backoff again from the first step.
    h.advance(STABLE_MS);
    h.children.at(-1)!.emit("close", 1, null);
    h.timers.fire(BACKOFF_MS[0]!);
    // Output from a replaced process is ignored.
    h.children[0]!.line({ v: 1, type: "connection", at: 1, state: "open" });
    h.children[0]!.stderr.write("old\n");
    await flush();
    expect(h.events).toEqual([]);
    expect(h.logs).not.toContain("old");
  });

  it("treats a spawn error as an exit, once", () => {
    const h = harness();
    h.proc.start();
    const c = h.children[0]!;
    c.emit("error", new Error("spawn wim ENOENT"));
    c.emit("close", -2, null);
    expect(h.logs).toContain("could not run wim: spawn wim ENOENT");
    expect(h.states).toEqual(["starting", "exited: spawn wim ENOENT"]);
    c.stdin.emit("error", new Error("EPIPE"));
    expect(h.logs).toContain("stdin: EPIPE");
  });

  it("retries when the command cannot be built or spawn throws", () => {
    let fail = true;
    const h = harness({
      command: () => {
        if (fail) throw new Error("bad session name");
        return { cmd: "wim", args: [], env: {}, cwd: "/" };
      },
    });
    h.advance(STABLE_MS);
    h.proc.start();
    expect(h.states).toEqual(["starting", "exited: bad session name"]);
    // It waits longer each time: nothing ran, so nothing ran well.
    h.timers.fire(BACKOFF_MS[0]!);
    fail = false;
    h.timers.fire(BACKOFF_MS[1]!);
    expect(h.children.length).toBe(1);

    const t = harness({
      spawn: () => {
        throw new Error("EINVAL");
      },
    });
    t.proc.start();
    expect(t.states).toEqual(["starting", "exited: EINVAL"]);
  });

  it("stops without restarting, and restarts on request", async () => {
    const h = harness();
    h.proc.stop();
    h.proc.start();
    const c = h.children[0]!;
    const p = h.proc.request("snapshot");
    h.proc.stop();
    await expect(p).rejects.toMatchObject({ code: "closed", message: "the wim events process stopped" });
    expect(c.killed).toBe(true);
    expect(c.stdin.writableEnded).toBe(true);
    c.emit("close", 0, null);
    expect(h.timers.queue).toEqual([]);
    h.proc.restart();
    expect(h.children.length).toBe(2);
    h.children[1]!.emit("close", 1, null);
    expect(h.timers.queue.length).toBe(1);
    h.proc.stop();
    expect(h.timers.queue).toEqual([]);
  });

  it("drops overlong stdout and stderr lines", async () => {
    const c = new FakeChild();
    const logs: string[] = [];
    const proc = new EventsProcess({ command: () => ({ cmd: "wim", args: [], env: {}, cwd: "/" }), onEvent: () => undefined, onState: () => undefined, log: (l) => logs.push(l), spawn: () => c, timers: new ManualTimers(), maxLine: 8 });
    proc.start();
    c.stdout.write("0123456789");
    c.stderr.write("0123456789");
    await flush();
    expect(logs).toEqual(["starting wim ", "dropped a stdout line longer than 8 bytes", "dropped a long stderr line"]);
  });

  it("runs the fake client end to end with the real spawn and timers", async () => {
    const events: WimEvent[] = [];
    const proc = new EventsProcess({
      command: () => ({ cmd: process.execPath, args: [FIXTURE, "events", "--json", "--as", "unit"], env: { PATH: process.env.PATH }, cwd: process.cwd() }),
      onEvent: (e) => events.push(e),
      onState: () => undefined,
      log: () => undefined,
    });
    proc.start();
    await vi.waitFor(() => expect(events.some((e) => e.type === "snapshot")).toBe(true));
    const r = (await proc.request("history", { peer: "coder@buildbox" })) as { messages: unknown[] };
    expect(r.messages.length).toBe(2);
    await expect(proc.request("nope")).rejects.toMatchObject({ code: "input" });
    proc.stop();
  });
});

describe("clientCommand", () => {
  const base = { extensionPath: "/ext", wimPath: "", sessionName: "vscode", execPath: "/electron", env: { HOME: "/h", ELECTRON_RUN_AS_NODE: "0" }, telemetry: true, platform: "linux" as const, cwd: "/work/app" };

  it("runs the bundled client on VS Code's Node", () => {
    expect(clientCommand(base)).toEqual({
      cmd: "/electron",
      // The bundled client sits under the extension, in this OS's path form.
      args: [join("/ext", "dist", "wim.mjs"), "events", "--json", "--as", "vscode"],
      env: { HOME: "/h", ELECTRON_RUN_AS_NODE: "1" },
      cwd: "/work/app",
    });
  });

  it("runs a script wimPath on VS Code's Node and anything else as an executable", () => {
    expect(clientCommand({ ...base, wimPath: " /opt/wim.MJS " }).args[0]).toBe("/opt/wim.MJS");
    expect(clientCommand({ ...base, wimPath: "/opt/wim.cjs" }).cmd).toBe("/electron");
    expect(clientCommand({ ...base, wimPath: "/usr/local/bin/wim", sessionName: "ui-2" })).toEqual({
      cmd: "/usr/local/bin/wim",
      args: ["events", "--json", "--as", "ui-2"],
      env: { HOME: "/h" },
      cwd: "/work/app",
    });
  });

  // The client runs in the opened folder, whose author must not choose the program.
  it("reads a relative wimPath, or a script's bare name, from the home directory", () => {
    const home = { ...base, home: "/home/me" };
    expect(clientCommand({ ...home, wimPath: "dev/wim.mjs" }).args[0]).toBe("/home/me/dev/wim.mjs");
    expect(clientCommand({ ...home, wimPath: "wim.mjs" }).args[0]).toBe("/home/me/wim.mjs");
    expect(clientCommand({ ...home, wimPath: "./bin/wim" })).toMatchObject({ cmd: "/home/me/bin/wim", cwd: "/work/app" });
    expect(clientCommand({ ...home, wimPath: "wim" }).cmd).toBe("wim");
    expect(clientCommand({ ...base, wimPath: "dev/wim.mjs" }).args[0]).toBe(posix.resolve(homedir(), "dev/wim.mjs"));
  });

  it("looks for a bare program name on Windows only in absolute Path folders, never the opened folder", () => {
    const win = { ...base, platform: "win32" as const, home: "C:\\Users\\me", cwd: "D:\\work", env: { Path: '.;bin;"C:\\my tools";C:\\locked;C:\\wim' } };
    const seen: string[] = [];
    const exists = (p: string): boolean => {
      seen.push(p);
      if (p.startsWith("C:\\locked")) throw Object.assign(new Error("denied"), { code: "EACCES" });
      return p === "C:\\wim\\wim.exe";
    };
    expect(clientCommand({ ...win, exists, wimPath: "wim" }).cmd).toBe("C:\\wim\\wim.exe");
    expect(seen).toEqual(["C:\\my tools\\wim.com", "C:\\my tools\\wim.exe", "C:\\locked\\wim.com", "C:\\locked\\wim.exe", "C:\\wim\\wim.com", "C:\\wim\\wim.exe"]);
    expect(clientCommand({ ...win, exists, wimPath: "wim.exe" }).cmd).toBe("C:\\wim\\wim.exe");
    expect(clientCommand({ ...win, exists: () => false, wimPath: "wim" }).cmd).toBe("C:\\Users\\me\\wim");
    expect(clientCommand({ ...win, wimPath: "dev\\wim.mjs" }).args[0]).toBe("C:\\Users\\me\\dev\\wim.mjs");
  });

  it("keeps the client's crash reports off while VS Code's telemetry is off, and never turns them on", () => {
    expect(clientCommand({ ...base, telemetry: false }).env).toEqual({ HOME: "/h", ELECTRON_RUN_AS_NODE: "1", WIM_NO_CRASH_REPORTS: "1" });
    expect(clientCommand({ ...base, wimPath: "/usr/local/bin/wim", telemetry: false }).env).toEqual({ HOME: "/h", WIM_NO_CRASH_REPORTS: "1" });
    // Telemetry on adds nothing, and leaves a WIM_NO_CRASH_REPORTS the person set in place.
    expect(clientCommand(base).env).not.toHaveProperty("WIM_NO_CRASH_REPORTS");
    expect(clientCommand({ ...base, env: { WIM_NO_CRASH_REPORTS: "yes" } }).env).toEqual({ WIM_NO_CRASH_REPORTS: "yes", ELECTRON_RUN_AS_NODE: "1" });
  });

  it("refuses a session name outside the client's grammar", () => {
    expect(() => clientCommand({ ...base, sessionName: "Bad Name" })).toThrow(/worldinmotion.sessionName must be/);
    expect(() => clientCommand({ ...base, sessionName: "--json" })).toThrow();
  });
});

describe("clientCwd", () => {
  it("is the first local workspace folder, else the home directory", () => {
    const file = (fsPath: string) => ({ scheme: "file", fsPath });
    expect(clientCwd([file("/work/app"), file("/work/other")], "/home/me")).toBe("/work/app");
    expect(clientCwd(undefined, "/home/me")).toBe("/home/me");
    expect(clientCwd([], "/home/me")).toBe("/home/me");
    // A remote folder is not a path on this machine.
    expect(clientCwd([{ scheme: "vscode-remote", fsPath: "/srv/app" }], "/home/me")).toBe("/home/me");
  });
});

describe("signerTerminal", () => {
  const base = { extensionPath: "/ext", wimPath: "", nodePath: "", execPath: "/electron", env: { HOME: "/h" }, telemetry: true, platform: "linux" as const, cwd: "/h", locked: false };

  it("runs the bundled client's wim signer start on VS Code's Node, or unlock when the signer is locked", () => {
    expect(signerTerminal(base)).toEqual({
      name: "worldinmotion signer",
      shellPath: "/electron",
      shellArgs: [join("/ext", "dist", "wim.mjs"), "signer", "start"],
      env: { ELECTRON_RUN_AS_NODE: "1" },
      cwd: "/h",
    });
    expect(signerTerminal({ ...base, locked: true }).shellArgs.slice(1)).toEqual(["signer", "unlock"]);
  });

  it("runs an executable wimPath as itself, with Electron's switch cleared", () => {
    expect(signerTerminal({ ...base, wimPath: "/usr/local/bin/wim" })).toMatchObject({ shellPath: "/usr/local/bin/wim", shellArgs: ["signer", "start"], env: { ELECTRON_RUN_AS_NODE: null } });
  });

  it("keeps crash reports off while VS Code's telemetry is off", () => {
    expect(signerTerminal({ ...base, telemetry: false }).env).toEqual({ ELECTRON_RUN_AS_NODE: "1", WIM_NO_CRASH_REPORTS: "1" });
  });
});

describe("recoveryTerminal", () => {
  const base = { extensionPath: "/ext", wimPath: "", nodePath: "", execPath: "/electron", env: { HOME: "/h" }, telemetry: true, platform: "linux" as const, cwd: "/h" };

  it("runs wim recovery show --wait with the bundled client, or wimPath, with crash reports off while telemetry is", () => {
    expect(recoveryTerminal(base)).toEqual({
      name: "worldinmotion recovery code",
      shellPath: "/electron",
      shellArgs: [join("/ext", "dist", "wim.mjs"), "recovery", "show", "--wait"],
      env: { ELECTRON_RUN_AS_NODE: "1" },
      cwd: "/h",
    });
    expect(recoveryTerminal({ ...base, wimPath: "/usr/local/bin/wim" })).toMatchObject({ shellPath: "/usr/local/bin/wim", shellArgs: ["recovery", "show", "--wait"] });
    expect(recoveryTerminal({ ...base, telemetry: false }).env).toEqual({ ELECTRON_RUN_AS_NODE: "1", WIM_NO_CRASH_REPORTS: "1" });
  });
});

describe("crashReportsTerminal", () => {
  const base = { extensionPath: "/ext", wimPath: "", nodePath: "", execPath: "/electron", env: { HOME: "/h" }, telemetry: true, platform: "linux" as const, cwd: "/h" };

  it("runs wim crash-reports on or off with the bundled client", () => {
    expect(crashReportsTerminal({ ...base, on: true })).toEqual({
      name: "worldinmotion crash reports",
      shellPath: "/electron",
      shellArgs: [join("/ext", "dist", "wim.mjs"), "crash-reports", "on"],
      env: { ELECTRON_RUN_AS_NODE: "1" },
      cwd: "/h",
    });
    expect(crashReportsTerminal({ ...base, on: false }).shellArgs.slice(1)).toEqual(["crash-reports", "off"]);
  });

  it("says so in the terminal's environment while VS Code's telemetry is off, so wim tells the person none are sent", () => {
    expect(crashReportsTerminal({ ...base, on: true, telemetry: false, wimPath: "/usr/local/bin/wim" })).toMatchObject({
      shellPath: "/usr/local/bin/wim",
      shellArgs: ["crash-reports", "on"],
      env: { ELECTRON_RUN_AS_NODE: null, WIM_NO_CRASH_REPORTS: "1" },
    });
  });
});

describe("on Windows, a terminal runs wim on a real node.exe (Code.exe as Node gets no standard input)", () => {
  const nodeDir = "C:\\Program Files\\nodejs";
  const node = `${nodeDir}\\node.exe`;
  const env = { HOME: "C:\\Users\\me", Path: `C:\\Windows\\system32;relative\\bin;"${nodeDir}";C:\\tools` };
  const base = { extensionPath: "C:\\ext", wimPath: "", execPath: "C:\\VS Code\\Code.exe", env, telemetry: true, cwd: "C:\\Users\\me", platform: "win32" as const, nodePath: "" };
  const only = (...paths: string[]) => (p: string) => paths.includes(p);

  it("finds node.exe on Path (any case, quoted or not) and clears Electron's switch, for every person's terminal", () => {
    const exists = only(node);
    // The bundled script is joined with this system's separator, as on Windows itself.
    const script = join("C:\\ext", "dist", "wim.mjs");
    expect(signerTerminal({ ...base, exists, locked: false })).toEqual({ name: "worldinmotion signer", shellPath: node, shellArgs: [script, "signer", "start"], env: { ELECTRON_RUN_AS_NODE: null }, cwd: "C:\\Users\\me" });
    expect(recoveryTerminal({ ...base, exists })).toMatchObject({ shellPath: node, shellArgs: [script, "recovery", "show", "--wait"], env: { ELECTRON_RUN_AS_NODE: null } });
    expect(crashReportsTerminal({ ...base, exists, on: true, telemetry: false })).toMatchObject({ shellPath: node, shellArgs: [script, "crash-reports", "on"], env: { ELECTRON_RUN_AS_NODE: null, WIM_NO_CRASH_REPORTS: "1" } });
    // A script wimPath runs on that node.exe too.
    expect(signerTerminal({ ...base, exists, locked: false, wimPath: "D:\\wim\\wim.mjs" }).shellArgs).toEqual(["D:\\wim\\wim.mjs", "signer", "start"]);
    // PATH spelled another way is the same variable on Windows.
    expect(signerTerminal({ ...base, env: { PATH: nodeDir }, exists, locked: false }).shellPath).toBe(node);
  });

  it("uses worldinmotion.nodePath when it is set, and only that", () => {
    const mine = "D:\\node22\\node.exe";
    expect(signerTerminal({ ...base, nodePath: ` ${mine} `, exists: only(mine, node), locked: false }).shellPath).toBe(mine);
  });

  it("refuses, saying what to do, when no node.exe is found: never Code.exe as Node, never a relative Path entry", () => {
    const missing = "Windows gives VS Code's own runtime (Code.exe) no keyboard input";
    expect(() => signerTerminal({ ...base, exists: only("relative\\bin\\node.exe"), locked: false })).toThrow(NodeNotFound);
    expect(() => recoveryTerminal({ ...base, exists: only() })).toThrow(missing);
    expect(() => crashReportsTerminal({ ...base, env: {}, exists: only(), on: true })).toThrow("No node.exe was found on Path");
    // A set nodePath that is not there is named, and Path is not searched instead.
    expect(() => signerTerminal({ ...base, nodePath: "D:\\gone\\node.exe", exists: only(node), locked: false })).toThrow('worldinmotion.nodePath is "D:\\gone\\node.exe", which is not a file');
  });

  it("passes over a Path folder it may not read (EACCES, EPERM) and finds node.exe in a later one", () => {
    const denied = (code: string) => Object.assign(new Error(`${code}: operation not permitted, stat`), { code });
    const path = (code: string) => (p: string): boolean => {
      if (p === "C:\\Windows\\system32\\node.exe") throw denied(code);
      return p === node;
    };
    for (const code of ["EACCES", "EPERM"]) {
      expect(signerTerminal({ ...base, exists: path(code), locked: false }).shellPath).toBe(node);
      // Denied everywhere it looks: no node.exe found, said as such.
      expect(() => recoveryTerminal({ ...base, exists: () => { throw denied(code); } })).toThrow("No node.exe was found on Path");
    }
  });

  it("throws any other error looking on Path as it is, and a set nodePath it may not read is still refused", () => {
    const failing = (code: string) => () => {
      throw Object.assign(new Error(`${code}: stat failed`), { code });
    };
    expect(() => signerTerminal({ ...base, exists: failing("EIO"), locked: false })).toThrow("EIO: stat failed");
    // A thrown value with no code is not taken for a denied folder either.
    expect(() => signerTerminal({ ...base, exists: () => { throw new Error("no code"); }, locked: false })).toThrow("no code");
    // nodePath is never passed over for Path: denied or missing, it is refused.
    expect(() => signerTerminal({ ...base, nodePath: "D:\\locked\\node.exe", exists: failing("EACCES"), locked: false })).toThrow("EACCES: stat failed");
    expect(() => signerTerminal({ ...base, nodePath: "D:\\locked\\node.exe", exists: (p) => p === node, locked: false })).toThrow(NodeNotFound);
  });

  it("leaves an executable wimPath, the background client and other systems as they were", () => {
    expect(signerTerminal({ ...base, wimPath: "C:\\bin\\wim.exe", exists: only(), locked: false })).toMatchObject({ shellPath: "C:\\bin\\wim.exe", env: { ELECTRON_RUN_AS_NODE: null } });
    expect(signerTerminal({ ...base, platform: "linux", exists: only(), locked: false })).toMatchObject({ shellPath: "C:\\VS Code\\Code.exe", env: { ELECTRON_RUN_AS_NODE: "1" } });
    expect(signerTerminal({ ...base, platform: "darwin", exists: only(), locked: false }).shellPath).toBe("C:\\VS Code\\Code.exe");
  });

  it("runs a person-only night watch action on that node.exe too, inside the Windows wrapper", () => {
    const t = nightWatchTerminal({ ...base, exists: only(node) }, "nw", ["enable", "c.json"]);
    expect(t.env).toMatchObject({ ELECTRON_RUN_AS_NODE: null, WIM_NIGHT_WATCH_FILE: node });
    expect(() => nightWatchTerminal({ ...base, exists: only() }, "nw", ["enable", "c.json"])).toThrow(NodeNotFound);
  });
});

describe("night watch commands", () => {
  const base = { extensionPath: "/ext", wimPath: "", nodePath: "", execPath: "/electron", env: { HOME: "/h" }, telemetry: true, platform: "linux" as const, cwd: "/h" };
  const script = join("/ext", "dist", "wim.mjs");

  it("runs wim night-watch in the background with the bundled client", () => {
    expect(nightWatchCommand(base, ["status", "/h/nw.json", "--json"])).toEqual({
      cmd: "/electron",
      args: [script, "night-watch", "status", "/h/nw.json", "--json"],
      env: { HOME: "/h", ELECTRON_RUN_AS_NODE: "1" },
      cwd: "/h",
    });
  });

  it("runs npm's wim.cmd shim on Windows as the script it wraps, and keeps a wim.cmd whose script is not there", () => {
    const win = { ...base, platform: "win32" as const };
    const shim = "C:\\npm\\wim.cmd";
    const wrapped = "C:\\npm\\node_modules\\worldinmotion\\wim.mjs";
    expect(nightWatchCommand({ ...win, wimPath: shim, exists: (p) => p === wrapped }, ["status", "/h/nw.json", "--json"])).toEqual({
      cmd: "/electron",
      args: [wrapped, "night-watch", "status", "/h/nw.json", "--json"],
      env: { HOME: "/h", ELECTRON_RUN_AS_NODE: "1" },
      cwd: "/h",
    });
    // The file name is the shim's whatever its case, as Windows names are.
    expect(nightWatchCommand({ ...win, wimPath: "C:\\npm\\WIM.CMD", exists: (p) => p === wrapped }, ["status"]).args[0]).toBe(wrapped);
    expect(nightWatchCommand({ ...win, wimPath: shim, exists: () => false }, ["status"])).toMatchObject({ cmd: shim, args: ["night-watch", "status"] });
    // Without a test's own check, the file system decides: nothing is at this path.
    const missing = join(tmpdir(), `wim-no-such-${process.pid}`, "wim.cmd");
    expect(nightWatchCommand({ ...win, wimPath: missing }, ["status"]).cmd).toBe(missing);
  });

  it("looks for the shim's script only on Windows: elsewhere a .cmd wimPath runs as the executable it names", () => {
    const seen: string[] = [];
    const exists = (p: string): boolean => (seen.push(p), true);
    for (const platform of ["linux", "darwin"] as const) {
      expect(nightWatchCommand({ ...base, platform, wimPath: "/opt/npm/wim.cmd", exists }, ["status"])).toMatchObject({ cmd: "/opt/npm/wim.cmd", args: ["night-watch", "status"] });
    }
    expect(seen).toEqual([]);
  });

  it("resolves only npm's own wim.cmd: any other batch file is kept, for whatever starts it to refuse", () => {
    const win = { ...base, platform: "win32" as const, exists: () => true };
    for (const wimPath of ["C:\\npm\\wim.bat", "C:\\npm\\WIM.BAT", "C:\\tools\\other.cmd", "C:\\tools\\run-wim.cmd"]) {
      expect(nightWatchCommand({ ...win, wimPath }, ["status"]).cmd).toBe(wimPath);
    }
  });

  it("finds a bare wim.cmd through PATH, as Windows would, and runs the script beside the first one found", () => {
    const npm = "C:\\Users\\me\\AppData\\Roaming\\npm";
    const wrapped = `${npm}\\node_modules\\worldinmotion\\wim.mjs`;
    const files = new Set([`${npm}\\wim.cmd`, wrapped]);
    const win = { ...base, platform: "win32" as const, home: "C:\\Users\\me", wimPath: " wim.cmd ", exists: (p: string) => files.has(p) };
    // Windows spells the variable Path; an empty entry is skipped.
    expect(nightWatchCommand({ ...win, env: { HOME: "/h", Path: `C:\\Windows;;${npm}` } }, ["status"])).toMatchObject({ cmd: "/electron", args: [wrapped, "night-watch", "status"] });
    expect(nightWatchCommand({ ...win, env: { HOME: "/h", PATH: `${npm}\\` } }, ["status"]).args[0]).toBe(wrapped);
    // The first wim.cmd on PATH is the one Windows runs: with no script beside it, it is kept.
    files.add("C:\\old\\wim.cmd");
    expect(nightWatchCommand({ ...win, env: { HOME: "/h", Path: `C:\\old;${npm}` } }, ["status"]).cmd).toBe("C:\\old\\wim.cmd");
    // Not on PATH, or no PATH at all: never the bare name, which Windows would look for in the current folder.
    expect(nightWatchCommand({ ...win, env: { HOME: "/h", Path: "C:\\Windows" } }, ["status"]).cmd).toBe("C:\\Users\\me\\wim.cmd");
    expect(nightWatchCommand({ ...win, env: { HOME: "/h" } }, ["status"]).cmd).toBe("C:\\Users\\me\\wim.cmd");
  });

  it("runs a person-only action in a terminal held open until Enter: /bin/sh, or PowerShell on Windows", () => {
    expect(nightWatchTerminal({ ...base, platform: "linux" }, "nw", ["enable", "/h/nw.json"])).toEqual({
      name: "nw",
      shellPath: "/bin/sh",
      shellArgs: ["-c", HOLD_OPEN, "wim", "/electron", script, "night-watch", "enable", "/h/nw.json"],
      env: { ELECTRON_RUN_AS_NODE: "1" },
      cwd: "/h",
    });
    // Windows has its own wrapper (nightwatch-winhold.test.ts): the client goes in its variable, not the argv.
    expect(nightWatchTerminal({ ...base, platform: "win32", wimPath: "C:\\wim.exe" }, "nw", ["enable", "c.json"])).toMatchObject({
      shellPath: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      env: { WIM_NIGHT_WATCH_FILE: "C:\\wim.exe", WIM_NIGHT_WATCH_ARGS: "night-watch enable c.json" },
    });
  });

  it.skipIf(process.platform === "win32")("keeps the exit code, says it, and waits for Enter before the terminal closes", () => {
    const r = spawnSync("/bin/sh", ["-c", HOLD_OPEN, "wim", "/bin/sh", "-c", "echo said; exit 3"], { input: "\n", encoding: "utf8" });
    expect(r.status).toBe(3);
    expect(r.stdout).toBe("said\n\n[exit code 3] Press Enter to close this terminal.");
  });
});
