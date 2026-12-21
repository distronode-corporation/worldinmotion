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
  agyWakeSettings,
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
} from "../src/agywake.ts";
import type { MessageRow, SessionRow } from "../src/protocol.ts";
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
const ON = { enabled: true, session: "" };

describe("the wake line", () => {
  it("is the client's own, and holds nothing a peer wrote", () => {
    for (const n of [1, 2, 7]) expect(wakeText(n)).toBe(clientWakeText(n));
    expect(wakeText(1)).toBe("1 message from another AI session is waiting in worldinmotion. Call the worldinmotion inbox tool to read it.");
  });
});

describe("the settings", () => {
  it("are off, and name no session, unless set to values of the right type", () => {
    const of = (values: Record<string, unknown>) => agyWakeSettings((key) => values[key]);
    expect(of({})).toEqual({ enabled: false, session: "" });
    expect(of({ "experimental.agyWake": true, "experimental.agyWakeSession": "  agy@laptop " })).toEqual({ enabled: true, session: "agy@laptop" });
    expect(of({ "experimental.agyWake": "true", "experimental.agyWakeSession": 3 })).toEqual({ enabled: false, session: "" });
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
  it("is the one the setting names, by address or by its name on this device, if it is local", () => {
    const store = agyMesh();
    expect(agySession(store, "agy@laptop", [])?.address).toBe("agy@laptop");
    expect(agySession(store, "agy", [])?.address).toBe("agy@laptop");
    expect(agySession(store, "coder@buildbox", [])).toBeUndefined();
    expect(agySession(store, "nobody", [])).toBeUndefined();
  });

  it("without a setting, is the one live Antigravity session in a folder of this window", () => {
    expect(agySession(agyMesh(), "", ["/work/app"])?.address).toBe("agy@laptop");
    expect(agySession(agyMesh({ card: { cwd: "/work/app/sub" } }), "", ["/work/app/"])?.address).toBe("agy@laptop");
    expect(agySession(agyMesh({ kind: "agy", card: { cwd: "C:\\work\\app\\sub" } }), "", ["C:\\work\\app"])?.address).toBe("agy@laptop");
    // Another folder, a folder whose name only starts the same, no card, offline, or another kind: none.
    expect(agySession(agyMesh(), "", ["/work/other"])).toBeUndefined();
    expect(agySession(agyMesh({ card: { cwd: "/work/application" } }), "", ["/work/app"])).toBeUndefined();
    expect(agySession(agyMesh({ card: {} }), "", ["/work/app"])).toBeUndefined();
    // A card names only the folder's last part by default (cardFor), as on the iMac test.
    expect(agySession(agyMesh({ card: { cwd: "app" } }), "", ["/work/other", "/work/app/"])?.address).toBe("agy@laptop");
    expect(agySession(agyMesh({ card: { cwd: "app" } }), "", ["C:\\work\\app"])?.address).toBe("agy@laptop");
    expect(agySession(agyMesh({ card: { cwd: "app" } }), "", ["/work/application"])).toBeUndefined();
    expect(agySession(agyMesh({ card: { cwd: "app" } }), "", ["/work/app/sub"])).toBeUndefined();
    expect(agySession(agyMesh({ card: { cwd: "" } }), "", ["/"])).toBeUndefined();
    expect(agySession(agyMesh({ status: "offline" }), "", ["/work/app"])).toBeUndefined();
    expect(agySession(agyMesh({ kind: "claude-code" }), "", ["/work/app"])).toBeUndefined();
  });

  it("is none when two could be meant", () => {
    const store = agyMesh();
    store.apply({ type: "peer", at: NOW, session: session("agy-2@laptop", { kind: "antigravity", local: true, card: { cwd: "/work/app" } }) });
    expect(agySession(store, "", ["/work/app"])).toBeUndefined();
  });

  it("is none before the client said which device this is, for a bare name", () => {
    const store = agyMesh();
    store.hello = undefined;
    expect(agySession(store, "agy", [])).toBeUndefined();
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
    expect(await runWake(f.deps, "hello", (l) => void said.push(l))).toBe(true);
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
      expect(await runWake(f.deps, "hello", () => undefined)).toBe(false);
      expect(f.ran()).toEqual([]);
      expect(f.messages).toHaveLength(1);
      expect(f.messages[0]!.level).toBe("error");
      expect(f.messages[0]!.text).toContain(`missing ${AGY_COMMANDS.find((c) => !have.includes(c))}`);
      expect(f.messages[0]!.text).toContain("nothing was sent");
    });
  }

  it("says why when VS Code cannot list its commands, and calls none", async () => {
    const f = fakeDeps({ listFails: true });
    expect(await runWake(f.deps, "hello", () => undefined)).toBe(false);
    expect(f.ran()).toEqual([]);
    expect(f.messages).toEqual([{ level: "error", text: "worldinmotion: agy wake: could not list VS Code's commands: no list" }]);
  });

  it("stops at the first step that fails: no text is added to a conversation that did not start, and nothing is sent", async () => {
    const f = fakeDeps({ failing: AGY_NEW_CONVERSATION });
    expect(await runWake(f.deps, "hello", () => undefined)).toBe(false);
    expect(f.ran().map((c) => c.id)).toEqual([AGY_NEW_CONVERSATION]);
    expect(f.messages).toEqual([{ level: "error", text: `worldinmotion: agy wake: ${AGY_NEW_CONVERSATION} failed: ${AGY_NEW_CONVERSATION} broke` }]);
    const g = fakeDeps({ failing: AGY_ADD_CONTEXT });
    expect(await runWake(g.deps, "hello", () => undefined)).toBe(false);
    expect(g.ran().map((c) => c.id)).toEqual([AGY_NEW_CONVERSATION, AGY_ADD_CONTEXT]);
  });
});

describe("the test command", () => {
  it("sends the fixed prompt, with a message at each step, whatever the hold rule would say", async () => {
    const f = fakeDeps();
    expect(await new AgyWaker(f.deps).test()).toBe(true);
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
    expect(await new AgyWaker(f.deps).test()).toBe(false);
    expect(f.ran()).toEqual([]);
    expect(f.messages.map((m) => m.level)).toEqual(["error"]);
  });
});

describe("the waker", () => {
  const folders = ["/work/app"];

  it("does nothing while the setting is off, or for a sent message", async () => {
    const f = fakeDeps();
    const w = new AgyWaker(f.deps);
    w.arrived(agyMesh(), toAgy("m1"), { enabled: false, session: "" }, folders, NOW);
    w.arrived(agyMesh(), toAgy("m2", { dir: "out" }), ON, folders, NOW);
    expect(f.timers).toEqual([]);
    expect(f.logs).toEqual([]);
  });

  it("wakes once for messages that arrive together, with the client's line, and never twice for one message", async () => {
    const f = fakeDeps();
    const w = new AgyWaker(f.deps);
    const store = agyMesh();
    w.arrived(store, toAgy("m1"), ON, folders, NOW);
    w.arrived(store, toAgy("m2"), ON, folders, NOW);
    w.arrived(store, toAgy("m1"), ON, folders, NOW);
    expect(f.timers.map((t) => t.ms)).toEqual([GATHER_MS]);
    await f.tick();
    expect(f.ran()).toEqual([
      { id: AGY_NEW_CONVERSATION, args: [] },
      { id: AGY_ADD_CONTEXT, args: [wakeText(2)] },
      { id: AGY_TRIGGER_SEND, args: [] },
    ]);
    expect(f.logs).toContain("agy wake: waking the panel for 2 messages");
    expect(f.logs).toContain("agy wake: The prompt was sent.");
    // Errors only, never an info message, for a wake the person did not ask for.
    expect(f.messages).toEqual([]);
    w.arrived(store, toAgy("m1"), ON, folders, NOW);
    expect(f.timers).toEqual([]);
    w.arrived(store, toAgy("m3"), ON, folders, NOW);
    await f.tick();
    expect(f.ran().filter((c) => c.id === AGY_ADD_CONTEXT).map((c) => c.args)).toEqual([[wakeText(2)], [wakeText(1)]]);
    expect(f.logs).toContain("agy wake: waking the panel for 1 message");
  });

  it("logs why a message to the agy session does not wake it, and wakes nothing", async () => {
    const f = fakeDeps();
    const w = new AgyWaker(f.deps);
    w.arrived(agyMesh(), toAgy("m1", { relayed: true }), ON, folders, NOW);
    expect(f.logs).toEqual([`agy wake: m1 to agy@laptop does not wake the panel: relayed text never starts a turn`]);
    // A message the setting's session does not take is not this waker's business.
    w.arrived(agyMesh(), toAgy("m2", { session: "vscode@laptop" }), ON, folders, NOW);
    expect(f.logs).toHaveLength(1);
    expect(f.timers).toEqual([]);
  });

  it("says when no session is the agy panel's, only for a message to an Antigravity session", async () => {
    const f = fakeDeps();
    const w = new AgyWaker(f.deps);
    w.arrived(agyMesh(), toAgy("m1"), ON, ["/elsewhere"], NOW);
    w.arrived(agyMesh(), toAgy("m2"), { enabled: true, session: "other@laptop" }, folders, NOW);
    w.arrived(agyMesh(), toAgy("m3", { session: "vscode@laptop" }), ON, ["/elsewhere"], NOW);
    w.arrived(agyMesh(), toAgy("m4", { session: "nobody@laptop" }), ON, ["/elsewhere"], NOW);
    expect(f.logs).toEqual([
      "agy wake: m1 to agy@laptop wakes nothing: not exactly one live Antigravity session in this window's folders",
      "agy wake: m2 to agy@laptop wakes nothing: the setting names other@laptop",
    ]);
    expect(f.timers).toEqual([]);
  });

  it("runs one wake at a time: what arrives during one waits for the next", async () => {
    const f = fakeDeps();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const direct = f.deps.commands.executeCommand;
    // The first send waits for the gate; once it is open, every send goes through.
    f.deps.commands.executeCommand = (id, ...args) => (id === AGY_TRIGGER_SEND ? gate.then(() => direct(id, ...args)) : direct(id, ...args));
    const w = new AgyWaker(f.deps);
    const store = agyMesh();
    w.arrived(store, toAgy("m1"), ON, folders, NOW);
    await f.tick();
    w.arrived(store, toAgy("m2"), ON, folders, NOW);
    await f.tick();
    // The first is still sending: the second's timer was set again, and nothing more ran.
    expect(f.ran().filter((c) => c.id === AGY_NEW_CONVERSATION)).toHaveLength(1);
    expect(f.timers.map((t) => t.ms)).toEqual([GATHER_MS]);
    release();
    await flush();
    await f.tick();
    expect(f.ran().filter((c) => c.id === AGY_NEW_CONVERSATION)).toHaveLength(2);
  });

  it("runs nothing gathered once stopped", async () => {
    const f = fakeDeps();
    const w = new AgyWaker(f.deps);
    w.arrived(agyMesh(), toAgy("m1"), ON, folders, NOW);
    w.stop();
    await f.tick();
    expect(f.calls).toEqual([]);
  });

  it("remembers a bounded number of woken messages", async () => {
    const f = fakeDeps();
    const w = new AgyWaker(f.deps);
    const store = agyMesh();
    for (let i = 0; i <= 500; i += 1) w.arrived(store, toAgy(`m${i}`), ON, folders, NOW);
    await f.tick();
    // The oldest was forgotten, so a replay of it would wake again; the newest is remembered.
    w.arrived(store, toAgy("m500"), ON, folders, NOW);
    expect(f.timers).toEqual([]);
    w.arrived(store, toAgy("m0"), ON, folders, NOW);
    expect(f.timers).toHaveLength(1);
  });
});
