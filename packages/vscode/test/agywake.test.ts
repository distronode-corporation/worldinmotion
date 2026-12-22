// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";
import { wakeText as clientWakeText } from "../../client/src/wake.ts";
import {
  AGY_ADD_CONTEXT,
  AGY_COMMANDS,
  AGY_NEW_CONVERSATION,
  AGY_TRIGGER_SEND,
  agySession,
  agyWakeOn,
  AgyWaker,
  FRESH_MS,
  GATHER_MS,
  localFolders,
  missingCommands,
  runWake,
  TEST_PROMPT,
  wakeText,
  whyNotWoken,
  type AgyWakeDeps,
  markTurn,
  type Unmark,
} from "../src/agywake.ts";
import type { MessageRow, SessionRow } from "../src/protocol.ts";
import { Store } from "../src/state.ts";
import { device, flush, heldRow, mesh, message, NOW, session } from "./helpers.ts";

/** A fake of the commands Antigravity registers: which exist, which fail, and every call in order. */
function fakeDeps(o: { have?: readonly string[]; failing?: string; listFails?: boolean } = {}) {
  const calls: { id: string; args: unknown[] }[] = [];
  const messages: { level: "info" | "error"; text: string }[] = [];
  const logs: string[] = [];
  const timers: { fn: () => void; ms: number }[] = [];
  const have = o.have ?? AGY_COMMANDS;
  const deps: AgyWakeDeps = {
    commands: {
      getCommands: (filterInternal?: boolean) => {
        calls.push({ id: "getCommands", args: [filterInternal] });
        return o.listFails === true ? Promise.reject(new Error("no list")) : Promise.resolve(["workbench.action.files.save", ...have]);
      },
      executeCommand: (id: string, ...args: unknown[]) => {
        calls.push({ id, args });
        return id === o.failing ? Promise.reject(new Error(`${id} broke`)) : Promise.resolve(undefined);
      },
    },
    window: {
      showInformationMessage: (text: string) => Promise.resolve(void messages.push({ level: "info", text })),
      showErrorMessage: (text: string) => Promise.resolve(void messages.push({ level: "error", text })),
    },
    log: (line) => void logs.push(line),
    setTimeout: (fn, ms) => timers.push({ fn, ms }),
  };
  /** Runs the timers set so far, as their time came. */
  const tick = async (): Promise<void> => {
    for (const t of timers.splice(0)) t.fn();
    await flush();
  };
  return { deps, calls, messages, logs, timers, tick, ran: () => calls.filter((c) => c.id !== "getCommands") };
}

/** A store with this device (trusted), buildbox (held) and ci (trusted with relayed text), and an agy session in /work/app. */
function agyMesh(agy: Partial<SessionRow> = {}) {
  return mesh({
    devices: [device("laptop", { self: true, role: "admin", policy: "deliver" }), device("buildbox"), device("ci", { policy: "deliver-relayed" })],
    sessions: [session("vscode@laptop", { kind: "vscode", local: true }), session("agy@laptop", { kind: "antigravity", local: true, card: { cwd: "/work/app" }, ...agy }), session("coder@buildbox")],
  });
}

const toAgy = (id: string, over: Partial<MessageRow> = {}): MessageRow => message(id, { session: "agy@laptop", peer: "vscode@laptop", device: "dev-laptop", ...over });
/** A waker over `store`, with the setting, the folders and the clock as `o` holds them (and a test may change). */
function wakerOf(f: ReturnType<typeof fakeDeps>, store: Store, o: { on: boolean; folders: string[]; now: number; meshTurn?: (session: string) => Promise<Unmark | undefined> } = { on: true, folders: ["/work/app"], now: NOW }) {
  // Each mesh-turn request goes in the calls, in order with the commands.
  const meshTurn = (session: string): Promise<Unmark | undefined> => {
    f.calls.push({ id: "mesh-turn", args: [session] });
    return o.meshTurn?.(session) ?? Promise.resolve(undefined);
  };
  return new AgyWaker({ ...f.deps, store, on: () => o.on, folders: () => o.folders, now: () => o.now, meshTurn });
}

describe("the wake line", () => {
  it("is the client's own, and holds nothing a peer wrote", () => {
    for (const n of [1, 2, 7]) expect(wakeText(n)).toBe(clientWakeText(n));
    expect(wakeText(1)).toBe("1 message from another AI session is waiting in worldinmotion. Call the worldinmotion inbox tool to read it.");
  });
});

describe("the settings", () => {
  it("are off unless the setting is true itself", () => {
    const of = (values: Record<string, unknown>) => agyWakeOn((key) => values[key]);
    expect(of({})).toBe(false);
    expect(of({ "experimental.agyWake": true })).toBe(true);
    expect(of({ "experimental.agyWake": "true" })).toBe(false);
    expect(of({ "experimental.agyWake": 1 })).toBe(false);
  });

  it("read only the window's folders on this machine's disk", () => {
    expect(localFolders(undefined)).toEqual([]);
    expect(localFolders([{ uri: { scheme: "file", fsPath: "/work/app" } }, { uri: { scheme: "vscode-remote", fsPath: "/srv/app" } }])).toEqual(["/work/app"]);
  });
});

describe("detection", () => {
  it("finds Antigravity's three chat commands among the internal ones", async () => {
    const f = fakeDeps();
    expect(await missingCommands(f.deps.commands)).toEqual([]);
    // Internal commands are listed too: these three are not in Antigravity's manifest.
    expect(f.calls).toEqual([{ id: "getCommands", args: [true] }]);
  });

  it("names each missing command, in run order", async () => {
    expect(await missingCommands(fakeDeps({ have: [AGY_NEW_CONVERSATION] }).deps.commands)).toEqual([AGY_ADD_CONTEXT, AGY_TRIGGER_SEND]);
    expect(await missingCommands(fakeDeps({ have: [] }).deps.commands)).toEqual([...AGY_COMMANDS]);
  });
});

describe("the agy session", () => {
  it("is the one live Antigravity session on this device in a folder of this window", () => {
    expect(agySession(agyMesh(), ["/work/app"])?.address).toBe("agy@laptop");
    expect(agySession(agyMesh({ card: { cwd: "/work/app/sub" } }), ["/work/app/"])?.address).toBe("agy@laptop");
    expect(agySession(agyMesh({ kind: "agy", card: { cwd: "C:\\work\\app\\sub" } }), ["C:\\work\\app"])?.address).toBe("agy@laptop");
    // Another folder, a folder whose name only starts the same, no card, offline, or another kind: none.
    expect(agySession(agyMesh(), ["/work/other"])).toBeUndefined();
    expect(agySession(agyMesh({ card: { cwd: "/work/application" } }), ["/work/app"])).toBeUndefined();
    expect(agySession(agyMesh({ card: {} }), ["/work/app"])).toBeUndefined();
    // A card names only the folder's last part by default (cardFor), as on the iMac test.
    expect(agySession(agyMesh({ card: { cwd: "app" } }), ["/work/other", "/work/app/"])?.address).toBe("agy@laptop");
    expect(agySession(agyMesh({ card: { cwd: "app" } }), ["C:\\work\\app"])?.address).toBe("agy@laptop");
    expect(agySession(agyMesh({ card: { cwd: "app" } }), ["/work/application"])).toBeUndefined();
    expect(agySession(agyMesh({ card: { cwd: "app" } }), ["/work/app/sub"])).toBeUndefined();
    expect(agySession(agyMesh({ card: { cwd: "" } }), ["/"])).toBeUndefined();
    expect(agySession(agyMesh({ status: "offline" }), ["/work/app"])).toBeUndefined();
    expect(agySession(agyMesh({ kind: "claude-code" }), ["/work/app"])).toBeUndefined();
  });

  it("is none when two could be meant", () => {
    const store = agyMesh();
    store.apply({ type: "peer", at: NOW, session: session("agy-2@laptop", { kind: "antigravity", local: true, card: { cwd: "/work/app" } }) });
    expect(agySession(store, ["/work/app"])).toBeUndefined();
  });

  it("is never another device's session, whatever its card says", () => {
    expect(agySession(agyMesh({ local: false }), ["/work/app"])).toBeUndefined();
  });
});

describe("the hold rule", () => {
  const store = agyMesh();
  const target = store.sessions.get("agy@laptop")!;

  it("wakes for a new message the client delivered from this device, a trusted device, or relayed-trusted ci's own text", () => {
    expect(whyNotWoken(store, toAgy("m1"), target, NOW)).toBeUndefined();
    expect(whyNotWoken(store, toAgy("m2", { peer: "lead@ci", device: "dev-ci", kind: "task" }), target, NOW)).toBeUndefined();
  });

  it("never wakes for relayed text, even from a device trusted with its relayed text", () => {
    expect(whyNotWoken(store, toAgy("m1", { relayed: true }), target, NOW)).toBe("relayed text never starts a turn");
    expect(whyNotWoken(store, toAgy("m2", { peer: "lead@ci", device: "dev-ci", relayed: true }), target, NOW)).toBe("relayed text never starts a turn");
  });

  it("never wakes for an item the person released while its device was not trusted (quiet)", () => {
    expect(whyNotWoken(store, toAgy("m1", { quiet: true }), target, NOW)).toBe("released while its device was not trusted: it never starts a turn");
  });

  it("never wakes for what is held, or for a device the person does not trust (an item they approved by hand)", () => {
    const held = agyMesh();
    held.apply({ type: "held", at: NOW, op: "add", item: heldRow("h9", { session: "agy@laptop" }) });
    expect(whyNotWoken(held, toAgy("h9"), target, NOW)).toBe("held for the person");
    expect(whyNotWoken(store, toAgy("m1", { peer: "coder@buildbox", device: "dev-buildbox" }), target, NOW)).toBe("its device is not one the person trusts");
    expect(whyNotWoken(store, toAgy("m2", { device: "dev-gone" }), target, NOW)).toBe("its device is not one the person trusts");
    expect(whyNotWoken(store, toAgy("m3", { device: undefined }), target, NOW)).toBe("its device is not one the person trusts");
  });

  it("never wakes for a peer the loop breaker paused, an old line, a sent message, another session, or a session in a turn", () => {
    const paused = agyMesh();
    paused.apply({ type: "breaker", at: NOW, peer: "vscode@laptop", state: "tripped", reason: "peer" });
    expect(whyNotWoken(paused, toAgy("m1"), target, NOW)).toBe("the loop breaker paused its sender");
    // The breaker counts per receiving session: a pause in another local session does not cover
    // this one, one in this session does, and a row from an older client (no session) covers all.
    const elsewhere = agyMesh();
    elsewhere.apply({ type: "breaker", at: NOW, peer: "vscode@laptop", session: "other@laptop", state: "tripped", reason: "peer" });
    expect(whyNotWoken(elsewhere, toAgy("m1"), target, NOW)).toBeUndefined();
    elsewhere.apply({ type: "breaker", at: NOW, peer: "vscode@laptop", session: "agy@laptop", state: "tripped", reason: "peer" });
    expect(whyNotWoken(elsewhere, toAgy("m1"), target, NOW)).toBe("the loop breaker paused its sender");
    elsewhere.apply({ type: "breaker", at: NOW, peer: "vscode@laptop", session: "agy@laptop", state: "resumed" });
    expect(whyNotWoken(elsewhere, toAgy("m1"), target, NOW)).toBeUndefined();
    expect(whyNotWoken(store, toAgy("m2", { at: NOW - FRESH_MS - 1 }), target, NOW)).toBe("not a new arrival");
    expect(whyNotWoken(store, toAgy("m3", { dir: "out" }), target, NOW)).toBe("not a message to the agy session");
    expect(whyNotWoken(store, toAgy("m4", { session: "vscode@laptop" }), target, NOW)).toBe("not a message to the agy session");
    expect(whyNotWoken(store, toAgy("m5"), { ...target, status: "busy" }, NOW)).toBe("the session is in a turn, whose end wakes it");
  });
});

describe("a run", () => {
  it("starts a new conversation, then adds the text, then sends it, saying each step", async () => {
    const f = fakeDeps();
    const said: string[] = [];
    expect(await runWake(f.deps, "hello", (l) => void said.push(l))).toBe("sent");
    expect(f.ran()).toEqual([
      { id: AGY_NEW_CONVERSATION, args: [] },
      { id: AGY_ADD_CONTEXT, args: ["hello"] },
      { id: AGY_TRIGGER_SEND, args: [] },
    ]);
    expect(said).toEqual(["Antigravity's chat commands found.", "A new conversation started.", "The prompt was added.", "The prompt was sent."]);
    expect(f.messages).toEqual([]);
  });

  for (const have of [[AGY_NEW_CONVERSATION, AGY_TRIGGER_SEND], [AGY_NEW_CONVERSATION, AGY_ADD_CONTEXT], [AGY_ADD_CONTEXT, AGY_TRIGGER_SEND]]) {
    it(`refuses, calling none of them, without ${AGY_COMMANDS.find((c) => !have.includes(c))}`, async () => {
      const f = fakeDeps({ have });
      expect(await runWake(f.deps, "hello", () => undefined)).toBe("none");
      expect(f.ran()).toEqual([]);
      expect(f.messages).toHaveLength(1);
      expect(f.messages[0]!.level).toBe("error");
      expect(f.messages[0]!.text).toContain(`missing ${AGY_COMMANDS.find((c) => !have.includes(c))}`);
      expect(f.messages[0]!.text).toContain("nothing was sent");
    });
  }

  it("says why when VS Code cannot list its commands, and calls none", async () => {
    const f = fakeDeps({ listFails: true });
    expect(await runWake(f.deps, "hello", () => undefined)).toBe("none");
    expect(f.ran()).toEqual([]);
    expect(f.messages).toEqual([{ level: "error", text: "worldinmotion: agy wake: could not list VS Code's commands: no list" }]);
  });

  it("stops at the first step that fails: no text is added to a conversation that did not start, and nothing is sent", async () => {
    const f = fakeDeps({ failing: AGY_NEW_CONVERSATION });
    expect(await runWake(f.deps, "hello", () => undefined)).toBe("failed");
    expect(f.ran().map((c) => c.id)).toEqual([AGY_NEW_CONVERSATION]);
    expect(f.messages).toEqual([{ level: "error", text: `worldinmotion: agy wake: ${AGY_NEW_CONVERSATION} failed: ${AGY_NEW_CONVERSATION} broke` }]);
    const g = fakeDeps({ failing: AGY_ADD_CONTEXT });
    expect(await runWake(g.deps, "hello", () => undefined)).toBe("failed");
    expect(g.ran().map((c) => c.id)).toEqual([AGY_NEW_CONVERSATION, AGY_ADD_CONTEXT]);
  });
});

describe("the test command", () => {
  it("sends the fixed prompt, with a message at each step, whatever the hold rule would say", async () => {
    const f = fakeDeps();
    expect(await wakerOf(f, agyMesh(), { on: false, folders: [], now: NOW }).test()).toBe(true);
    expect(f.ran()).toEqual([
      { id: AGY_NEW_CONVERSATION, args: [] },
      { id: AGY_ADD_CONTEXT, args: [TEST_PROMPT] },
      { id: AGY_TRIGGER_SEND, args: [] },
    ]);
    expect(TEST_PROMPT).toBe("Reply with the word WAKE-OK and nothing else.");
    expect(f.messages.map((m) => m.text)).toEqual([
      "worldinmotion: agy wake test: Antigravity's chat commands found.",
      "worldinmotion: agy wake test: A new conversation started.",
      "worldinmotion: agy wake test: The prompt was added.",
      "worldinmotion: agy wake test: The prompt was sent.",
    ]);
  });

  it("shows an error and sends nothing when the commands are missing", async () => {
    const f = fakeDeps({ have: [] });
    expect(await wakerOf(f, agyMesh()).test()).toBe(false);
    expect(f.ran()).toEqual([]);
    expect(f.messages.map((m) => m.level)).toEqual(["error"]);
  });
});

describe("the waker", () => {
  it("does nothing while the setting is off, or for a sent message", async () => {
    const f = fakeDeps();
    wakerOf(f, agyMesh(), { on: false, folders: ["/work/app"], now: NOW }).arrived(toAgy("m1"));
    wakerOf(f, agyMesh()).arrived(toAgy("m2", { dir: "out" }));
    expect(f.timers).toEqual([]);
    expect(f.logs).toEqual([]);
  });

  it("wakes once for messages that arrive together, with the client's line, and never twice for one message", async () => {
    const f = fakeDeps();
    const w = wakerOf(f, agyMesh());
    w.arrived(toAgy("m1"));
    w.arrived(toAgy("m2"));
    w.arrived(toAgy("m1"));
    expect(f.timers.map((t) => t.ms)).toEqual([GATHER_MS]);
    await f.tick();
    // The turn is marked a mesh turn first, once the commands were found, and only then driven.
    expect(f.ran()).toEqual([
      { id: "mesh-turn", args: ["agy@laptop"] },
      { id: AGY_NEW_CONVERSATION, args: [] },
      { id: AGY_ADD_CONTEXT, args: [wakeText(2)] },
      { id: AGY_TRIGGER_SEND, args: [] },
    ]);
    expect(f.calls[0]).toEqual({ id: "getCommands", args: [true] });
    expect(f.logs).toContain("agy wake: waking the panel for 2 messages");
    expect(f.logs).toContain("agy wake: The turn is marked a mesh turn.");
    expect(f.logs).toContain("agy wake: The prompt was sent.");
    // Errors only, never an info message, for a wake the person did not ask for.
    expect(f.messages).toEqual([]);
    w.arrived(toAgy("m1"));
    expect(f.timers).toEqual([]);
    w.arrived(toAgy("m3"));
    await f.tick();
    expect(f.ran().filter((c) => c.id === AGY_ADD_CONTEXT).map((c) => c.args)).toEqual([[wakeText(2)], [wakeText(1)]]);
    expect(f.logs).toContain("agy wake: waking the panel for 1 message");
  });

  it("logs why a message to the agy session does not wake it, and wakes nothing", async () => {
    const f = fakeDeps();
    const w = wakerOf(f, agyMesh());
    w.arrived(toAgy("m1", { relayed: true }));
    expect(f.logs).toEqual([`agy wake: m1 to agy@laptop does not wake the panel: relayed text never starts a turn`]);
    // A message the panel's session does not take is not this waker's business.
    w.arrived(toAgy("m2", { session: "vscode@laptop" }));
    expect(f.logs).toHaveLength(1);
    expect(f.timers).toEqual([]);
  });

  it("says when no session is the agy panel's, only for a message to an Antigravity session", async () => {
    const f = fakeDeps();
    const w = wakerOf(f, agyMesh(), { on: true, folders: ["/elsewhere"], now: NOW });
    w.arrived(toAgy("m1"));
    w.arrived(toAgy("m3", { session: "vscode@laptop" }));
    w.arrived(toAgy("m4", { session: "nobody@laptop" }));
    expect(f.logs).toEqual(["agy wake: m1 to agy@laptop wakes nothing: not exactly one live Antigravity session in this window's folders"]);
    expect(f.timers).toEqual([]);
  });

  it("judges each message again just before the run: a change while it waits cancels the wake", async () => {
    const store = agyMesh();
    const o = { on: true, folders: ["/work/app"], now: NOW };
    const f = fakeDeps();
    const w = wakerOf(f, store, o);
    // The setting is turned off while the message waits.
    w.arrived(toAgy("m1"));
    o.on = false;
    await f.tick();
    o.on = true;
    // The panel's session starts a turn.
    w.arrived(toAgy("m2"));
    store.apply({ type: "peer", at: NOW, session: { ...store.sessions.get("agy@laptop")!, status: "busy" } });
    await f.tick();
    store.apply({ type: "peer", at: NOW, session: { ...store.sessions.get("agy@laptop")!, status: "idle" } });
    // The sender's device is untrusted.
    w.arrived(toAgy("m3", { peer: "lead@ci", device: "dev-ci" }));
    store.apply({ type: "device", at: NOW, device: device("ci") });
    await f.tick();
    // The window's folder is closed.
    w.arrived(toAgy("m4"));
    o.folders = [];
    await f.tick();
    expect(f.ran()).toEqual([]);
    expect(f.logs).toEqual([
      "agy wake: m1 to agy@laptop does not wake the panel: the setting was turned off",
      "agy wake: m2 to agy@laptop does not wake the panel: the session is in a turn, whose end wakes it",
      "agy wake: m3 to agy@laptop does not wake the panel: its device is not one the person trusts",
      "agy wake: m4 to agy@laptop does not wake the panel: not exactly one live Antigravity session in this window's folders",
    ]);
    // Not woken, so not remembered: once it may wake, a replay of it does.
    o.folders = ["/work/app"];
    w.arrived(toAgy("m4"));
    await f.tick();
    expect(f.ran().filter((c) => c.id === AGY_ADD_CONTEXT).map((c) => c.args)).toEqual([[wakeText(1)]]);
  });

  it("keeps what arrives before the first snapshot, and judges it once one came", async () => {
    const store = new Store();
    const o = { on: true, folders: ["/work/app"], now: NOW };
    const f = fakeDeps();
    const w = wakerOf(f, store, o);
    w.arrived(toAgy("m1"));
    w.arrived(toAgy("m2", { session: "vscode@laptop" }));
    await f.tick();
    // No snapshot yet: nothing ran, nothing was said, and the next pass is set.
    expect(f.calls).toEqual([]);
    expect(f.logs).toEqual([]);
    expect(f.timers.map((t) => t.ms)).toEqual([GATHER_MS]);
    const synced = agyMesh();
    store.apply({ type: "snapshot", at: NOW, devices: [...synced.devices.values()], sessions: [...synced.sessions.values()], rooms: [], leases: [], held: [], breakers: [], joins: [], forgotten: [] });
    await f.tick();
    expect(f.ran().filter((c) => c.id === AGY_ADD_CONTEXT).map((c) => c.args)).toEqual([[wakeText(1)]]);
    // A restarted events process has sent no snapshot yet.
    store.reset();
    expect(store.synced).toBe(false);
  });

  it("says why what it kept wakes nothing once the snapshot names no panel, only for a message to an Antigravity session", async () => {
    const store = new Store();
    const f = fakeDeps();
    const w = wakerOf(f, store, { on: true, folders: ["/elsewhere"], now: NOW });
    w.arrived(toAgy("m1"));
    w.arrived(toAgy("m2", { session: "vscode@laptop" }));
    w.arrived(toAgy("m3", { session: "nobody@laptop" }));
    const synced = agyMesh();
    store.apply({ type: "snapshot", at: NOW, devices: [...synced.devices.values()], sessions: [...synced.sessions.values()], rooms: [], leases: [], held: [], breakers: [], joins: [], forgotten: [] });
    await f.tick();
    expect(f.calls).toEqual([]);
    expect(f.logs).toEqual(["agy wake: m1 to agy@laptop does not wake the panel: not exactly one live Antigravity session in this window's folders"]);
    expect(f.timers).toEqual([]);
  });

  it("stops waiting for a snapshot once what it kept is no longer new", async () => {
    const o = { on: true, folders: ["/work/app"], now: NOW };
    const f = fakeDeps();
    const w = wakerOf(f, new Store(), o);
    w.arrived(toAgy("m1"));
    o.now = NOW + FRESH_MS + 1;
    await f.tick();
    expect(f.timers).toEqual([]);
    expect(f.calls).toEqual([]);
  });

  it("runs one wake at a time: what arrives during one waits for the next", async () => {
    const f = fakeDeps();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const direct = f.deps.commands.executeCommand;
    // The first send waits for the gate; once it is open, every send goes through.
    f.deps.commands.executeCommand = (id, ...args) => (id === AGY_TRIGGER_SEND ? gate.then(() => direct(id, ...args)) : direct(id, ...args));
    const w = wakerOf(f, agyMesh());
    w.arrived(toAgy("m1"));
    await f.tick();
    w.arrived(toAgy("m2"));
    await f.tick();
    // The first is still sending: the second's timer was set again, and nothing more ran.
    expect(f.ran().filter((c) => c.id === AGY_NEW_CONVERSATION)).toHaveLength(1);
    expect(f.timers.map((t) => t.ms)).toEqual([GATHER_MS]);
    release();
    await flush();
    await f.tick();
    expect(f.ran().filter((c) => c.id === AGY_NEW_CONVERSATION)).toHaveLength(2);
  });

  it("runs the test command and the wakes one at a time, in either order", async () => {
    const f = fakeDeps();
    let release!: () => void;
    let gate = new Promise<void>((r) => (release = r));
    const direct = f.deps.commands.executeCommand;
    // Each send waits for the gate, so a run is held in its last step until the test opens it.
    f.deps.commands.executeCommand = (id, ...args) => (id === AGY_TRIGGER_SEND ? gate.then(() => direct(id, ...args)) : direct(id, ...args));
    const w = wakerOf(f, agyMesh());
    const sent = () => f.ran().filter((c) => c.id === AGY_ADD_CONTEXT).map((c) => c.args[0]);
    // A wake is sending: the test command waits for it, and a second test waits for the first.
    w.arrived(toAgy("m1"));
    await f.tick();
    const first = w.test();
    const second = w.test();
    await flush();
    expect(sent()).toEqual([wakeText(1)]);
    let open = release;
    gate = new Promise<void>((r) => (release = r));
    open();
    await flush();
    expect(sent()).toEqual([wakeText(1), TEST_PROMPT]);
    // The first test is sending: what arrives now waits for both tests.
    w.arrived(toAgy("m2"));
    await f.tick();
    expect(sent()).toEqual([wakeText(1), TEST_PROMPT]);
    expect(f.timers.map((t) => t.ms)).toEqual([GATHER_MS]);
    open = release;
    gate = Promise.resolve();
    open();
    expect(await first).toBe(true);
    expect(await second).toBe(true);
    expect(sent()).toEqual([wakeText(1), TEST_PROMPT, TEST_PROMPT]);
    await f.tick();
    expect(sent()).toEqual([wakeText(1), TEST_PROMPT, TEST_PROMPT, wakeText(1)]);
  });

  it("starts the next run after one that threw", async () => {
    const f = fakeDeps();
    const w = wakerOf(f, agyMesh());
    f.deps.window.showInformationMessage = () => {
      throw new Error("no window");
    };
    // Saying its first step threw, so the test command ran none of Antigravity's commands.
    await expect(w.test()).rejects.toThrow("no window");
    expect(f.ran()).toEqual([]);
    w.arrived(toAgy("m1"));
    await f.tick();
    expect(f.ran().filter((c) => c.id === AGY_ADD_CONTEXT).map((c) => c.args)).toEqual([[wakeText(1)]]);
  });

  it("forgets a message whose wake called no command, and remembers one whose wake started", async () => {
    // Antigravity's commands are not there yet: nothing ran, so the message may wake once they are.
    const have: string[] = [];
    const f = fakeDeps({ have });
    const w = wakerOf(f, agyMesh());
    w.arrived(toAgy("m1"));
    await f.tick();
    expect(f.ran()).toEqual([]);
    have.push(...AGY_COMMANDS);
    w.arrived(toAgy("m1"));
    await f.tick();
    expect(f.ran().filter((c) => c.id === AGY_ADD_CONTEXT).map((c) => c.args)).toEqual([[wakeText(1)]]);
    // A step failed after the conversation started: a replay would start another, so it does not wake.
    const g = fakeDeps({ failing: AGY_ADD_CONTEXT });
    const v = wakerOf(g, agyMesh());
    v.arrived(toAgy("m2"));
    await g.tick();
    expect(g.ran().map((c) => c.id)).toEqual(["mesh-turn", AGY_NEW_CONVERSATION, AGY_ADD_CONTEXT]);
    v.arrived(toAgy("m2"));
    expect(g.timers).toEqual([]);
  });

  it("drives nothing when the turn cannot be marked a mesh turn (an older client, or a failed write), and may wake later", async () => {
    let refuse: Error | undefined = Object.assign(new Error("unknown op mesh-turn"), { code: "input" });
    const f = fakeDeps();
    const w = wakerOf(f, agyMesh(), { on: true, folders: ["/work/app"], now: NOW, meshTurn: () => (refuse === undefined ? Promise.resolve(undefined) : Promise.reject(refuse)) });
    w.arrived(toAgy("m1"));
    await f.tick();
    expect(f.ran()).toEqual([{ id: "mesh-turn", args: ["agy@laptop"] }]);
    expect(f.messages).toEqual([{ level: "error", text: "worldinmotion: agy wake: could not mark the turn a mesh turn, so nothing was sent: unknown op mesh-turn" }]);
    // Nothing was driven, so the message may still wake once the mark succeeds.
    refuse = undefined;
    w.arrived(toAgy("m1"));
    await f.tick();
    expect(f.ran().map((c) => c.id)).toEqual(["mesh-turn", "mesh-turn", AGY_NEW_CONVERSATION, AGY_ADD_CONTEXT, AGY_TRIGGER_SEND]);
  });

  it("takes its mark back when no turn started, and only then (#391)", async () => {
    const run = async (failing: string | undefined, unmark: Unmark | undefined) => {
      const f = fakeDeps(failing === undefined ? {} : { failing });
      let undone = 0;
      const w = wakerOf(f, agyMesh(), {
        on: true,
        folders: ["/work/app"],
        now: NOW,
        meshTurn: () => Promise.resolve(unmark === undefined ? undefined : () => ((undone += 1), unmark())),
      });
      w.arrived(toAgy("m1"));
      await f.tick();
      return { undone, said: f.logs.filter((l) => /marked/.test(l) && !/is marked a mesh turn/.test(l)) };
    };
    const free = ["agy wake: no turn started, so the session is no longer marked in a mesh turn"];
    const stays = ["agy wake: the session stays marked in a mesh turn until its turn-end hook runs"];
    for (const id of [AGY_NEW_CONVERSATION, AGY_ADD_CONTEXT]) expect(await run(id, () => Promise.resolve(true)), id).toEqual({ undone: 1, said: free });
    // Another writer's mark stands by then, or the events process is gone.
    expect(await run(AGY_ADD_CONTEXT, () => Promise.resolve(false))).toEqual({ undone: 1, said: stays });
    expect(await run(AGY_ADD_CONTEXT, () => Promise.reject(new Error("gone")))).toEqual({ undone: 1, said: stays });
    // The turn may have started, or did; and an older client gave nothing to take the mark back with.
    expect(await run(AGY_TRIGGER_SEND, () => Promise.resolve(true))).toEqual({ undone: 0, said: [] });
    expect(await run(undefined, () => Promise.resolve(true))).toEqual({ undone: 0, said: [] });
    expect(await run(AGY_ADD_CONTEXT, undefined)).toEqual({ undone: 0, said: [] });
  });

  it("asks the client for the mark and gives its token back (markTurn)", async () => {
    const asked: unknown[] = [];
    const client = (answers: unknown[]) => (op: string, args: Record<string, unknown>) => (asked.push([op, args]), Promise.resolve(answers.shift()));
    const unmark = await markTurn(client([{ session: "agy@laptop", token: "t1" }, { released: true }, { released: false }]), "agy@laptop");
    expect([await unmark!(), await unmark!()]).toEqual([true, false]);
    expect(asked).toEqual([["mesh-turn", { session: "agy@laptop" }], ["mesh-turn-release", { token: "t1" }], ["mesh-turn-release", { token: "t1" }]]);
    // A client from before the token: the mark stays until the turn end, as it did.
    expect(await markTurn(client([{ session: "agy@laptop" }]), "agy@laptop")).toBeUndefined();
    await expect(markTurn(() => Promise.reject(new Error("unknown op mesh-turn")), "agy@laptop")).rejects.toThrow("unknown op");
  });

  it("marks no mesh turn for the test command, which is the person's", async () => {
    const f = fakeDeps();
    const w = wakerOf(f, agyMesh());
    expect(await w.test()).toBe(true);
    expect(f.ran().map((c) => c.id)).toEqual([AGY_NEW_CONVERSATION, AGY_ADD_CONTEXT, AGY_TRIGGER_SEND]);
  });

  it("runs nothing gathered once stopped", async () => {
    const f = fakeDeps();
    const w = wakerOf(f, agyMesh());
    w.arrived(toAgy("m1"));
    w.stop();
    await f.tick();
    expect(f.calls).toEqual([]);
  });

  it("remembers a bounded number of woken messages", async () => {
    const f = fakeDeps();
    const w = wakerOf(f, agyMesh());
    for (let i = 0; i <= 500; i += 1) w.arrived(toAgy(`m${i}`));
    await f.tick();
    // The oldest was forgotten, so a replay of it would wake again; the newest is remembered.
    w.arrived(toAgy("m500"));
    expect(f.timers).toEqual([]);
    w.arrived(toAgy("m0"));
    expect(f.timers).toHaveLength(1);
  });
});
