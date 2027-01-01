// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as actions from "../src/actions.ts";
import { GATHER_MS } from "../src/agywake.ts";
import { notice } from "../src/display.ts";
import { activate, days, deactivate, NOT_MINE_KEY, RECOVERY_LOST, settings, SETUP_HINT, type TestApi } from "../src/extension.ts";
import { ExtensionMode, fake, FakeTerminal, Position, Selection, TextDocument, Uri } from "./fake-vscode.ts";
import { quoteWindowsArg } from "../src/nightwatch/winhold.ts";
import { threadUri } from "../src/thread.ts";
import { flush } from "./helpers.ts";

const PKG = fileURLToPath(new URL("..", import.meta.url));
const FIXTURE = fileURLToPath(new URL("./fixtures/fake-wim.mjs", import.meta.url));
const HELD = "01JFAKEHELD000000000000001";

type Memento = { get<T>(key: string): T | undefined; update(key: string, value: unknown): Promise<void> };
type Ctx = { subscriptions: { dispose(): unknown }[]; extensionUri: Uri; extensionPath: string; extensionMode: number; globalState: Memento };

/** The extension's global state, in memory: what survives a restart of the extension in a test. */
function memento(values = new Map<string, unknown>()): Memento & { values: Map<string, unknown> } {
  return { values, get: <T>(key: string) => values.get(key) as T | undefined, update: async (key, value) => void values.set(key, value) };
}

/** Waits long enough for a loaded machine: the fake client is a real process. */
const waitFor = <T>(check: () => T): Promise<T> => vi.waitFor(check, { timeout: 10_000, interval: 20 });

let dir: string;
let ctx: Ctx | undefined;

function start(mode: number = ExtensionMode.Test, globalState: Memento = memento()): { api: TestApi | undefined; ctx: Ctx } {
  ctx = { subscriptions: [], extensionUri: Uri.file(PKG), extensionPath: PKG, extensionMode: mode, globalState };
  return { api: activate(ctx as never), ctx };
}

function stop(): void {
  for (const d of ctx?.subscriptions ?? []) d.dispose();
  ctx = undefined;
}

const requests = (): { op: string; args: Record<string, unknown> }[] =>
  readFileSync(join(dir, "requests.log"), "utf8")
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l) as { op: string; args: Record<string, unknown> });

/** Electron's run-as-Node switch in a person's terminal: cleared on Windows, where it runs on node.exe. */
const RUN_AS_NODE = process.platform === "win32" ? null : "1";

beforeEach(() => {
  fake.reset();
  // The real path: the client reports its working directory as the OS resolves it, and on macOS
  // the temp directory is reached through a link (/var is /private/var).
  dir = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "wim-vscode-")));
  vi.stubEnv("WIM_FAKE_LOG", join(dir, "requests.log"));
  fake.state.config.set("worldinmotion.wimPath", FIXTURE);
  // On Windows a person's terminal runs the client on node.exe: this test's own.
  fake.state.config.set("worldinmotion.nodePath", process.execPath);
});

afterEach(() => {
  stop();
  vi.unstubAllEnvs();
  // The fake client is a real process that `stop` only signals. On Windows the directory stays
  // busy (EPERM or EBUSY) until that process has exited and let go of its log and working
  // directory, so the removal is retried: Node retries those codes with a linear backoff, here
  // for up to 5.5 s in all, inside the 10 s hook timeout.
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("the client's working directory", () => {
  it("is the home directory without a local folder, and does not follow folder changes", async () => {
    fake.state.workspaceFolders = [{ uri: Uri.from({ scheme: "vscode-remote", authority: "ssh-remote+box", path: "/srv/app" }), name: "app", index: 0 }];
    const { api } = start();
    await waitFor(() => expect(api!.store.sessions.get("vscode@laptop")!.card).toEqual({ cwd: homedir() }));
    // No restart when the folders change: the card keeps the folder the client started in.
    fake.state.workspaceFolders = [{ uri: Uri.file(dir), name: "work", index: 0 }];
    expect(fake.state.output.filter((l) => l.startsWith("starting ")).length).toBe(1);
  });
});

describe("startup", () => {
  it("activates once VS Code has started, and its session goes online at once, before any view is shown", async () => {
    // Activated with the window, never only by opening a view: the session must answer pings
    // and take messages while the panel is closed.
    const manifest = JSON.parse(readFileSync(join(PKG, "package.json"), "utf8")) as { activationEvents: string[] };
    expect(manifest.activationEvents).toEqual(["onStartupFinished"]);
    const { api } = start();
    expect(fake.state.output[0]).toMatch(/events --json --as vscode$/);
    await waitFor(() => expect(api!.store.connection.state).toBe("open"));
    await waitFor(() => expect(api!.store.sessions.get("vscode@laptop")!.status).toBe("idle"));
    // No view was drawn, and nothing was said to the person.
    expect(fake.state.shown).toHaveLength(0);
    expect(fake.state.messages).toHaveLength(0);
  });

  it("stays quiet on a device in no mesh: one process waiting to join, no notification", async () => {
    vi.stubEnv("WIM_FAKE_SCENARIO", "setup");
    const { api } = start();
    await waitFor(() => expect(api!.store.setup).toEqual({}));
    // The view has no text of its own, so its welcome content (Create a Mesh, Join with a Code) shows.
    await waitFor(() => expect(fake.state.context.get("worldinmotion.state")).toBe("setup"));
    expect(fake.state.treeViews.get("worldinmotion.mesh")!.message).toBeUndefined();
    expect(fake.state.output.filter((l) => l.startsWith("starting ")).length).toBe(1);
    expect(fake.state.messages).toHaveLength(0);
  });
});

describe("settings", () => {
  it("has defaults", () => {
    fake.reset();
    expect(settings()).toEqual({ sessionName: "vscode", wimPath: "", nodePath: "", notifyOnMessage: true, notifyForClaudeTabs: false, hideOfflineAfterDays: 7 });
  });

  it("reads hideOfflineAfterDays as a whole number of days, falling back to 7 for anything else", () => {
    for (const [value, read] of [
      [0, 0],
      [30, 30],
      [-1, 7],
      [1.5, 7],
      ["3", 7],
      [null, 7],
    ] as const) {
      fake.setConfig("worldinmotion.hideOfflineAfterDays", value);
      expect(settings().hideOfflineAfterDays).toBe(read);
    }
    expect(days(Number.NaN)).toBe(7);
  });
});

describe("activate", () => {
  it("runs against the fake client: trees, history, approve, notifications, threads and settings", async () => {
    fake.state.workspaceFolders = [{ uri: Uri.file(dir), name: "work", index: 0 }];
    const { api } = start();
    const t = fake.state.treeViews;
    expect(t.get("worldinmotion.mesh")!.message).toBe("Not connected (starting).");
    await waitFor(() => expect(api!.store.messages.length).toBe(2));
    await waitFor(() => expect(t.get("worldinmotion.held")!.badge).toEqual({ value: 1, tooltip: "1 held for you" }));
    // The board's number is the Mesh view's, where the Board group is first.
    expect(t.get("worldinmotion.mesh")!.badge).toBeUndefined();
    expect(t.get("worldinmotion.mesh")!.message).toBeUndefined();
    expect(t.get("worldinmotion.rooms")!.message).toBeUndefined();
    expect(t.get("worldinmotion.leases")!.message).toBeUndefined();
    expect(api!.mesh.getChildren().length).toBe(2);
    // The client runs in this window's first workspace folder, so its card shows that folder.
    expect(api!.store.sessions.get("vscode@laptop")!.card).toEqual({ cwd: dir });
    expect(fake.state.statusItems[0]!.text).toBe("$(broadcast) wim  $(inbox) 1");
    expect(fake.state.output[0]).toMatch(/^starting .*fake-wim\.mjs events --json --as vscode$/);

    // Approve: the modal shows the set, and the delivered message notifies, naming the sender only.
    fake.state.messageAnswers.push("Approve all 1", "Open Thread");
    await fake.run("worldinmotion.approve", api!.nodes.held("vscode@laptop", HELD));
    await waitFor(() => expect(fake.state.shown.length).toBe(1));
    expect(requests().find((r) => r.op === "approve")!.args).toEqual({ held: HELD, set: [HELD] });
    expect(fake.state.messages.find((m) => m.items.includes("Open Thread"))!.message).toBe("worldinmotion: a msg from coder@buildbox.");
    expect(fake.state.shown[0]!.getText()).toContain("    Could you look at the failing test in auth.ts? It fails on main");
    await waitFor(() => expect(t.get("worldinmotion.held")!.message).toBe("Nothing is held for you."));
    expect(t.get("worldinmotion.held")!.badge).toBeUndefined();

    // A send gets a reply; dismissing its notification opens nothing.
    fake.state.activeTextEditor = { document: new TextDocument(Uri.file("/work/a.ts"), "x = 1"), selection: new Selection(new Position(0, 0), new Position(0, 5)) };
    fake.state.quickPickAnswers.push((items) => items.find((i) => (i as { label: string }).label === "coder@buildbox"));
    await fake.run("worldinmotion.sendSelection");
    await waitFor(() => expect(fake.state.messages.filter((m) => m.message === "worldinmotion: a result from coder@buildbox.").length).toBe(1));
    expect(fake.state.shown.length).toBe(1);
    // With notifications off, a reply arrives quietly.
    fake.setConfig("worldinmotion.notifyOnMessage", false);
    fake.state.quickPickAnswers.push((items) => items.find((i) => (i as { label: string }).label === "coder@buildbox"));
    await fake.run("worldinmotion.sendSelection");
    await waitFor(() => expect(api!.store.messages.filter((m) => m.kind === "result" && m.session === "vscode@laptop").length).toBe(2));
    expect(fake.state.messages.filter((m) => m.message.startsWith("worldinmotion: a result")).length).toBe(1);

    // The activity view: select a session in the Mesh tree, open a thread.
    const wv = fake.resolveWebview("worldinmotion.activity");
    wv.webview.receive({ type: "selectSession", address: "coder@buildbox" });
    await waitFor(() => expect(t.get("worldinmotion.mesh")!.revealed).toEqual([api!.nodes.session("coder@buildbox")]));
    wv.webview.receive({ type: "openThread", peer: "coder@buildbox", session: "reviewer@laptop" });
    await waitFor(() => expect(fake.state.shown.length).toBe(2));
    expect(fake.state.shown[1]!.getText()).toContain("Review the auth change, please.");
    fake.state.closeEvents.fire(fake.state.shown[1]!);

    await fake.run("worldinmotion.showActivity");
    expect(fake.state.executed.map((e) => e.id)).toContain("worldinmotion.activity.focus");
    await fake.run("worldinmotion.showLog");
    expect(fake.state.outputShown).toBe(1);
    await fake.run("worldinmotion.refresh");
    expect(requests().some((r) => r.op === "snapshot")).toBe(true);

    // The other commands are registered and reach their actions.
    fake.state.messageAnswers.push("Trust");
    await fake.run("worldinmotion.trust", api!.nodes.device("buildbox"));
    await waitFor(() => expect(api!.store.devices.get("buildbox")!.policy).toBe("deliver"));
    fake.state.messageAnswers.push("Trust, relayed text too");
    await fake.run("worldinmotion.trustRelayed", api!.nodes.device("buildbox"));
    fake.state.messageAnswers.push("Untrust");
    await fake.run("worldinmotion.untrust", api!.nodes.device("buildbox"));
    await fake.run("worldinmotion.resume", api!.nodes.session("coder@buildbox"));
    // Forgetting: an online session and this device are never offered, and nothing is forgotten yet.
    await fake.run("worldinmotion.forgetSession", api!.nodes.session("coder@buildbox"));
    await fake.run("worldinmotion.forgetDevice", api!.nodes.device("laptop"));
    await fake.run("worldinmotion.bringBack");
    expect(fake.state.messages.at(-1)!.message).toBe("worldinmotion: no sessions are forgotten on this device.");
    await fake.run("worldinmotion.refuse", api!.nodes.held("vscode@laptop", "gone"));
    await fake.run("worldinmotion.openThread", api!.nodes.room("#ops"));
    await fake.run("worldinmotion.askAboutSelection");
    await fake.run("worldinmotion.sendMessage");
    await fake.run("worldinmotion.sendFile", Uri.file(FIXTURE));
    expect(requests().map((r) => r.op)).toEqual(expect.arrayContaining(["trust", "untrust", "resume"]));
    // A held row decided meanwhile is no longer shown, so nothing is sent for it.
    expect(requests().map((r) => r.op)).not.toContain("refuse");

    // A session name or client change restarts the client; other settings do not.
    const starts = () => fake.state.output.filter((l) => l.startsWith("starting ")).length;
    fake.setConfig("worldinmotion.sessionName", "other");
    await waitFor(() => expect(api!.store.self).toBe("other@laptop"));
    fake.setConfig("worldinmotion.wimPath", FIXTURE);
    fake.setConfig("worldinmotion.notifyOnMessage", true);
    expect(starts()).toBe(3);
    await fake.run("worldinmotion.restart");
    expect(starts()).toBe(4);

    // Disposal with a redraw pending.
    api!.store.apply({ type: "connection", at: 1, state: "closed" });
    stop();
    deactivate();
  });

  it("counts a message read when it arrives while the Activity view or a thread with its sender shows (#276)", async () => {
    fake.setConfig("worldinmotion.notifyOnMessage", false);
    const { api } = start();
    const store = api!.store;
    // The session it sends to, not just the connection: "open" and the snapshot that lists the
    // sessions are separate lines, and a send between them finds no one to send to (#231).
    await waitFor(() => expect(store.targets().map((t) => t.target)).toContain("coder@buildbox"));
    fake.state.activeTextEditor = { document: new TextDocument(Uri.file("/work/a.ts"), "x = 1"), selection: new Selection(new Position(0, 0), new Position(0, 5)) };
    let replies = 0;
    /** Sends the selection to coder@buildbox and waits for its reply to this window's session. */
    const exchange = async (): Promise<void> => {
      replies += 1;
      fake.state.quickPickAnswers.push((items) => items.find((i) => (i as { label: string }).label === "coder@buildbox"));
      await fake.run("worldinmotion.sendSelection");
      await waitFor(() => expect(store.messages.filter((m) => m.kind === "result" && m.session === store.self).length).toBe(replies));
    };
    const thread = (peer: string, session?: string) => new TextDocument(threadUri(peer, session), "");

    // Nothing showing: the reply is unread.
    await exchange();
    expect(store.unread).toBe(1);
    // Its thread comes into view: read.
    fake.showEditors(new TextDocument(Uri.file("/work/a.ts"), ""), thread("coder@buildbox"));
    expect(store.unread).toBe(0);
    // A reply that arrives while that thread shows is read as it arrives: it never sticks.
    await exchange();
    expect(store.unread).toBe(0);
    // A thread with someone else, or as another local session sees it, does not show this one.
    fake.showEditors(thread("reviewer@laptop"), thread("coder@buildbox", "reviewer@laptop"));
    await exchange();
    expect(store.unread).toBe(1);
    fake.showEditors(thread("coder@buildbox", "vscode@laptop"));
    expect(store.unread).toBe(0);
    fake.showEditors();
    await exchange();
    expect(store.unread).toBe(1);
    // The status bar is drawn in batches (REDRAW_MS after a change), so each check of it waits for
    // the draw that shows the store's count, never for a fixed time (#295). This one shows it
    // unread, so the wait below for it read cannot pass on a bar that was never drawn with it.
    const bar = (): string => fake.state.statusItems[0]!.text;
    await waitFor(() => expect(bar()).toContain("$(mail) 1"));
    // The Activity view lists every message: shown, it reads them, and one that arrives while it
    // shows is read at once, without hiding and showing it again.
    const wv = fake.resolveWebview("worldinmotion.activity");
    expect(store.unread).toBe(0);
    await exchange();
    expect(store.unread).toBe(0);
    // Read at once: the next draw shows no unread count, however quickly the round trip ended.
    await waitFor(() => expect(bar()).not.toContain("$(mail)"));
    wv.setVisible(false);
    await exchange();
    expect(store.unread).toBe(1);
    await waitFor(() => expect(bar()).toContain("$(mail) 1"));
    // A thread opened from the timeline as another local session sees it leaves it unread; as this
    // window's session sees it, it reads that peer's messages.
    wv.webview.receive({ type: "openThread", peer: "coder@buildbox", session: "reviewer@laptop" });
    expect(store.unread).toBe(1);
    wv.webview.receive({ type: "openThread", peer: "coder@buildbox", session: "vscode@laptop" });
    expect(store.unread).toBe(0);

    // The offline setting redraws the Mesh view without restarting the client.
    const starts = fake.state.output.filter((l) => l.startsWith("starting ")).length;
    const buildbox = api!.nodes.device("buildbox");
    expect(api!.mesh.getChildren(buildbox)).toContain(api!.nodes.offline("buildbox"));
    fake.setConfig("worldinmotion.hideOfflineAfterDays", 0);
    expect(api!.mesh.getChildren(api!.nodes.offline("buildbox"))).toEqual([api!.nodes.session("tester@buildbox")]);
    expect(fake.state.output.filter((l) => l.startsWith("starting ")).length).toBe(starts);
    // Six round trips through the fake client, a real process: more than the default 5 s on a loaded machine.
  }, 20_000);

  it("runs the self-test with this window's client, and shows its steps and outcome", async () => {
    start();
    fake.state.messageAnswers.push("Show Steps");
    await fake.run("worldinmotion.runSelfTest");
    expect(requests().some((r) => r.op === "test" && JSON.stringify(r.args) === JSON.stringify({ argv: ["test", "--json"] }))).toBe(true);
    expect(fake.state.progress).toEqual([{ location: 15, title: "worldinmotion: running the self-test (throwaway devices and a relay on loopback)...", cancellable: true }]);
    expect(fake.state.messages.at(-1)).toMatchObject({ level: "info", message: "worldinmotion: the self-test passed (3 of 3 steps, in 6.0 s).", items: ["Show Steps"] });
    expect(fake.state.output).toContain("PASS  create the mesh       900 ms");
    const shown = fake.state.outputShown;
    expect(shown).toBeGreaterThan(0);

    vi.stubEnv("WIM_FAKE_TEST", "fail");
    await fake.run("worldinmotion.runSelfTest");
    expect(fake.state.messages.at(-1)).toMatchObject({ level: "error", message: "worldinmotion: the self-test failed: 1 failed, 1 skipped; first: ping both directions (no pong from qa@test-b)." });
    expect(fake.state.output).toContain("FAIL  ping both directions   5.0 s  no pong from qa@test-b");
    expect(fake.state.outputShown).toBe(shown);

    // Cancelled while it runs: the client is asked to stop, reports the run stopped, and the
    // person is told it was cancelled, not that it failed.
    vi.stubEnv("WIM_FAKE_TEST", "hang");
    fake.state.cancelProgress = true;
    await fake.run("worldinmotion.runSelfTest");
    expect(fake.state.messages.at(-1)).toMatchObject({ level: "info", message: "worldinmotion: the self-test was cancelled." });
    // The rows are the cancelled run's own: its stopped step, not the earlier run's.
    expect(fake.state.output.some((l: string) => l.startsWith("FAIL  create the mesh") && l.endsWith("stopped"))).toBe(true);
  });

  it("starts the signer in a terminal, and restarts the client when that terminal closes", async () => {
    const { api } = start();
    await waitFor(() => expect(api!.store.hello).toBeDefined());
    const starts = () => fake.state.output.filter((l) => l.startsWith("starting ")).length;
    expect(starts()).toBe(1);
    await fake.run("worldinmotion.startSigner");
    const first = fake.state.terminals[0]!;
    expect(first.options).toEqual({ name: "worldinmotion signer", shellPath: process.execPath, shellArgs: [FIXTURE, "signer", "start"], env: { ELECTRON_RUN_AS_NODE: RUN_AS_NODE }, cwd: homedir() });
    expect(first.shown).toBe(1);
    fake.closeTerminal(first, 0);
    expect(fake.state.messages.at(-1)).toMatchObject({ level: "info", message: "worldinmotion: the signer is running. It keeps running after VS Code closes, and stops at log out or `wim signer stop`." });
    expect(starts()).toBe(2);

    await fake.run("worldinmotion.startSigner");
    fake.closeTerminal(fake.state.terminals[1]!, 1);
    expect(fake.state.messages.at(-1)).toMatchObject({ level: "warning", message: expect.stringMatching(/^worldinmotion: the signer did not start \(exit code 1\)\. Run worldinmotion: Start Signer again/) });
    expect(starts()).toBe(3);

    // Closed by the person before it exited: no message, and the client still restarts.
    const shown = fake.state.messages.length;
    await fake.run("worldinmotion.startSigner");
    fake.closeTerminal(fake.state.terminals[2]!, undefined);
    expect(fake.state.messages.length).toBe(shown);
    expect(starts()).toBe(4);
    // Another terminal closing changes nothing, nor does the signer's terminal closing twice.
    fake.closeTerminal(new FakeTerminal(first.options), 0);
    fake.closeTerminal(fake.state.terminals[2]!, 0);
    expect(starts()).toBe(4);

    // A locked signer is unlocked rather than started.
    api!.store.exited("exited with code 1: wim: the signer is locked: run `wim signer unlock` in your own terminal");
    await fake.run("worldinmotion.startSigner");
    expect(fake.state.terminals[3]!.options.shellArgs).toEqual([FIXTURE, "signer", "unlock"]);
  });

  it("on Windows with no node.exe, says what to do and opens no terminal a person could not answer in", async () => {
    const { api } = start();
    await waitFor(() => expect(api!.store.hello).toBeDefined());
    const starts = () => fake.state.output.filter((l) => l.startsWith("starting ")).length;
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    try {
      // A path that is not there, and a folder: neither is a node.exe to run.
      for (const [nodePath, shown] of [["Z:\\no-such\\node.exe", "Z:\\no-such\\node.exe"], [dir, dir]]) {
        fake.setConfig("worldinmotion.nodePath", nodePath);
        for (const id of ["worldinmotion.startSigner", "worldinmotion.crashReportsOn"]) {
          await fake.run(id);
          expect(fake.state.messages.at(-1)).toMatchObject({
            level: "error",
            // Shortened as every notice is (300 characters): macOS's temp folder is a long path.
            message: notice(`worldinmotion: Windows gives VS Code's own runtime (Code.exe) no keyboard input, so this step runs wim on Node.js instead. worldinmotion.nodePath is "${shown}", which is not a file: point it at node.exe, or clear it to use the node.exe on Path.`),
          });
        }
      }
      expect(fake.state.terminals).toEqual([]);
      // A node.exe that is there: the signer's terminal runs on it, with Electron's switch cleared.
      fake.setConfig("worldinmotion.nodePath", process.execPath);
      await fake.run("worldinmotion.startSigner");
      expect(fake.state.terminals[0]!.options).toMatchObject({ shellPath: process.execPath, shellArgs: [FIXTURE, "signer", "start"], env: { ELECTRON_RUN_AS_NODE: null } });
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
    expect(starts()).toBe(1);
  });

  it("opens a terminal for wim crash-reports on and off, and restarts the client when VS Code's telemetry changes", async () => {
    const { api } = start();
    await waitFor(() => expect(api!.store.hello).toBeDefined());
    const starts = () => fake.state.output.filter((l) => l.startsWith("starting ")).length;
    await fake.run("worldinmotion.crashReportsOn");
    expect(fake.state.terminals[0]!.options).toEqual({ name: "worldinmotion crash reports", shellPath: process.execPath, shellArgs: [FIXTURE, "crash-reports", "on"], env: { ELECTRON_RUN_AS_NODE: RUN_AS_NODE }, cwd: homedir() });
    expect(fake.state.terminals[0]!.shown).toBe(1);
    await fake.run("worldinmotion.crashReportsOff");
    expect(fake.state.terminals[1]!.options.shellArgs).toEqual([FIXTURE, "crash-reports", "off"]);
    // Closing either terminal is not the signer's: the client is not restarted for it. VS Code
    // closes the terminal when the client exits, so the outcome is said again.
    fake.closeTerminal(fake.state.terminals[0]!, 0);
    expect(starts()).toBe(1);
    expect(fake.state.messages.at(-1)).toMatchObject({ level: "info", message: "worldinmotion: crash reports are on. worldinmotion: Turn Crash Reports Off stops them." });
    fake.closeTerminal(fake.state.terminals[1]!, 0);
    expect(fake.state.messages.at(-1)).toMatchObject({ level: "info", message: "worldinmotion: crash reports are off." });
    // A no, or a refusal, exits 1; closed before it exited, or a second close, says nothing.
    await fake.run("worldinmotion.crashReportsOn");
    fake.closeTerminal(fake.state.terminals[2]!, 1);
    expect(fake.state.messages.at(-1)).toMatchObject({ level: "warning", message: "worldinmotion: crash reports were not changed (exit code 1)." });
    const shown = fake.state.messages.length;
    await fake.run("worldinmotion.crashReportsOff");
    fake.closeTerminal(fake.state.terminals[3]!, undefined);
    fake.closeTerminal(fake.state.terminals[3]!, 0);
    expect(fake.state.messages.length).toBe(shown);

    fake.setTelemetry(false);
    expect(starts()).toBe(2);
    await fake.run("worldinmotion.crashReportsOn");
    expect(fake.state.terminals[4]!.options.env).toEqual({ ELECTRON_RUN_AS_NODE: RUN_AS_NODE, WIM_NO_CRASH_REPORTS: "1" });
  });

  it("opens a terminal for sharing the board, on or off by what it is now", async () => {
    const { api } = start();
    await waitFor(() => expect(api!.store.hello).toBeDefined());
    await fake.run("worldinmotion.boardShare");
    expect(fake.state.terminals[0]!.options).toMatchObject({ name: "worldinmotion board", shellArgs: [FIXTURE, "board", "share", "on"] });
    api!.store.apply({ type: "board", at: 0, board: { share: true, slots: {} } });
    await fake.run("worldinmotion.boardShare");
    expect(fake.state.terminals[1]!.options.shellArgs).toEqual([FIXTURE, "board", "share", "off"]);
  });

  it("puts the number of sessions that need the person on the Mesh view, and takes it away when none does", async () => {
    const { api } = start();
    await waitFor(() => expect(api!.store.sessions.has("coder@buildbox")).toBe(true));
    const badge = () => fake.state.treeViews.get("worldinmotion.mesh")!.badge;
    const now = (address: string, state: "working" | "needs_you" | "stopped", needs_person: boolean): void =>
      api!.store.apply({ type: "peer", at: 1, session: { address, kind: "claude-code", status: "busy", since: 1, rooms: [], local: true, work: { state, needs_person } } });
    now("web@laptop", "working", false);
    now("api@laptop", "needs_you", true);
    await waitFor(() => expect(badge()).toEqual({ value: 1, tooltip: "1 needs you" }));
    now("tests@laptop", "stopped", true);
    await waitFor(() => expect(badge()).toEqual({ value: 2, tooltip: "2 need you" }));
    now("api@laptop", "working", false);
    now("tests@laptop", "working", false);
    await waitFor(() => expect(badge()).toBeUndefined());
  });

  it("tells the client whether the view with the board shows, and goes on with a client that does not know the question", async () => {
    fake.state.hiddenViews.add("worldinmotion.mesh");
    const { api } = start();
    await waitFor(() => expect(api!.store.hello).toBeDefined());
    const looks = () => requests().filter((r) => r.op === "board-look").map((r) => r.args);
    await waitFor(() => expect(looks()).toEqual([{ looking: false }]));
    const view = fake.state.treeViews.get("worldinmotion.mesh")!;
    view.setVisible(true);
    view.setVisible(false);
    await waitFor(() => expect(looks()).toEqual([{ looking: false }, { looking: true }, { looking: false }]));
    expect(api!.store.connection.state).toBe("open");
  });

  it("lists the CI rules, removes and allows through the client's own preview, and asks each sender in turn for everything held", async () => {
    // With the keys in the signer: the fake's one rule is one it has not approved.
    vi.stubEnv("WIM_FAKE_KEYS", "signer");
    const { api } = start();
    const t = fake.state.treeViews;
    await waitFor(() => expect(t.get("worldinmotion.ciRules")!.message).toBe("Some rules are not honoured: it was added without the signer's approval."));
    const [rule] = api!.ci.getChildren();
    expect(api!.ci.getTreeItem(rule!).contextValue).toBe("ciRule.unapproved");
    fake.state.messageAnswers.push("Remove");
    await fake.run("worldinmotion.ciRemove", rule);
    await waitFor(() => expect(t.get("worldinmotion.ciRules")!.message).toBe("No CI rules: this device takes no CI notices. Allow a repository... adds one."));
    fake.state.quickPickAnswers.push((items) => items.find((i) => (i as { label: string }).label === "GitLab"));
    fake.state.inputAnswers.push("group/other");
    fake.state.quickPickAnswers.push((items) => items.find((i) => (i as { label: string }).label === "A branch"));
    fake.state.inputAnswers.push("main");
    fake.state.messageAnswers.push("Allow");
    await fake.run("worldinmotion.ciAllow");
    await waitFor(() => expect(api!.ci.getChildren()).toHaveLength(1));
    await waitFor(() => expect(t.get("worldinmotion.ciRules")!.message).toBeUndefined());
    await fake.run("worldinmotion.ciApproveAgain", api!.ci.getChildren()[0]);
    await fake.run("worldinmotion.ciRefresh");
    fake.state.messageAnswers.push("Keep them held");
    await fake.run("worldinmotion.approveEverything");
    fake.state.messageAnswers.push("Cancel");
    await fake.run("worldinmotion.refuseEverything");
    expect(requests().map((r) => r.op).filter((op) => op.startsWith("ci-") || op === "approve" || op === "refuse")).toEqual(["ci-list", "ci-remove", "ci-list", "ci-preview", "ci-allow", "ci-list", "ci-list"]);
    expect(fake.state.messages.filter((m) => m.message.startsWith("Sender 1 of 1: ")).map((m) => m.raw[0])).toEqual([actions.KEEP, actions.KEEP]);
  });

  it("under an agent's variables: says so in the status, shows no CI rules, and every decision fails closed", async () => {
    vi.stubEnv("WIM_FAKE_AGENT", "CLAUDECODE");
    const { api } = start();
    const t = fake.state.treeViews;
    await waitFor(() => expect(t.get("worldinmotion.ciRules")!.message).toBe("Not shown: ci-list is the person's: this events process runs with an agent's variables (CLAUDECODE)"));
    await waitFor(() => expect(fake.state.statusItems[0]!.text).toContain("$(warning) agent environment"));
    expect(api!.ci.getChildren()).toEqual([]);
    fake.state.messageAnswers.push("Approve all 1");
    await fake.run("worldinmotion.approve", api!.nodes.held("vscode@laptop", HELD));
    await waitFor(() => expect(fake.state.messages.at(-1)!.message).toBe("worldinmotion: could not approve it: refused: approve is the person's: this events process runs with an agent's variables (CLAUDECODE)"));
    expect(api!.store.held.size).toBe(1);
  });

  it("returns nothing outside test mode, and survives a client that exits", async () => {
    vi.stubEnv("WIM_FAKE_SCENARIO", "exit-after-hello");
    const { api } = start(ExtensionMode.Production);
    expect(api).toBeUndefined();
    // The fake exits after hello every time, so the client cycles between starting and closed
    // (restarting after 1 s); each check below holds at some point in that cycle.
    await waitFor(() => expect(fake.state.output).toContain("restarting in 1 s"));
    await waitFor(() => expect(fake.state.output.some((l) => l.startsWith("could not load history: the wim events process"))).toBe(true));
    await waitFor(() => expect(fake.state.statusItems[0]!.text).toBe("$(debug-disconnect) wim"));
    await fake.run("worldinmotion.refresh");
    await waitFor(() => expect(fake.state.messages.at(-1)!.message).toMatch(/^worldinmotion: could not refresh: the wim events process (is not running|exited with code 3: fake wim events for vscode@laptop \(scenario exit-after-hello\))$/));
    await waitFor(() => expect(fake.state.treeViews.get("worldinmotion.mesh")!.message).toBe("Not connected (closed: exited with code 3: fake wim events for vscode@laptop (scenario exit-after-hello))."));
    await waitFor(() => expect(fake.state.treeViews.get("worldinmotion.rooms")!.message).toBe("No rooms."));
    expect(fake.state.treeViews.get("worldinmotion.leases")!.message).toBe("No leases.");
  });

  it("says how to get wim when the device is not set up", async () => {
    vi.stubEnv("WIM_FAKE_SCENARIO", "not-set-up");
    start();
    const mesh = fake.state.treeViews.get("worldinmotion.mesh")!;
    await waitFor(() => expect(mesh.message).toMatch(/^Not connected \(closed: exited with code 2: wim: this device is not set up/));
    expect(mesh.message).toContain(` ${SETUP_HINT}`);
    expect(fake.state.context.get("worldinmotion.state")).toBe("closed");
    // VS Code alone needs no npm: the extension's own client sets the device up from the Mesh view.
    expect(SETUP_HINT).not.toMatch(/npm install/);
    expect(SETUP_HINT).toContain("VS Code alone needs no npm");
    expect(SETUP_HINT).toContain("Create a Mesh or Join with a Code in the Mesh view");
  });

  it("notifies for a message to a Claude Code tab on this device only when asked to, naming the tab", async () => {
    vi.stubEnv("WIM_FAKE_SCENARIO", "tab-message");
    fake.setConfig("worldinmotion.notifyForClaudeTabs", true);
    const { api } = start();
    await waitFor(() => expect(fake.state.messages.map((m) => m.message)).toContain("worldinmotion: a msg from coder@buildbox to reviewer@laptop."));
    expect(api!.store.unread).toBe(0);
    stop();
    // Off by default: the same message arrives quietly.
    fake.state.config.delete("worldinmotion.notifyForClaudeTabs");
    fake.state.messages.length = 0;
    const quiet = start();
    await waitFor(() => expect(quiet.api!.store.messages.some((m) => m.text === "for the tab")).toBe(true));
    expect(fake.state.messages.filter((m) => m.message.includes("to reviewer@laptop"))).toHaveLength(0);
  });

  it("wakes an Antigravity panel in this window's folder for a message its session takes, only when asked to", async () => {
    const sent: unknown[][] = [];
    for (const id of ["antigravity.startNewConversation", "antigravity.addContext", "antigravity.triggerSend"]) fake.state.commands.set(id, (...args: unknown[]) => void sent.push([id, ...args]));
    fake.state.workspaceFolders = [{ uri: Uri.file(dir), name: "work", index: 0 }];
    vi.stubEnv("WIM_FAKE_SCENARIO", "agy-message");
    // Off by default: the message arrives and nothing is driven, even once a gathered wake would
    // have run. Every gather timer set is run now, with the extension still active.
    const timers = vi.spyOn(globalThis, "setTimeout");
    const quiet = start();
    try {
      await waitFor(() => expect(quiet.api!.store.messages.some((m) => m.text === "for the agy panel")).toBe(true));
      for (const [fn, ms] of timers.mock.calls) if (ms === GATHER_MS) (fn as () => void)();
      await flush();
    } finally {
      timers.mockRestore();
    }
    expect(sent).toEqual([]);
    expect(fake.state.output.filter((l) => l.startsWith("agy wake:"))).toEqual([]);
    stop();
    fake.setConfig("worldinmotion.experimental.agyWake", true);
    start();
    await waitFor(() => expect(sent.map((s) => s[0])).toEqual(["antigravity.startNewConversation", "antigravity.addContext", "antigravity.triggerSend"]));
    expect(sent[1]![1]).toBe("1 message from another AI session is waiting in worldinmotion. Call the worldinmotion inbox tool to read it.");
    expect(fake.state.output).toContain("agy wake: waking the panel for 1 message");
    // The turn was marked a mesh turn through the events process before the panel was driven.
    expect(fake.state.output).toContain("agy wake: The turn is marked a mesh turn.");
  });

  it("tests the agy wake on command, and says when Antigravity's commands are missing", async () => {
    start();
    await fake.run("worldinmotion.testAgyWake");
    expect(fake.state.messages.map((m) => [m.level, m.message])).toEqual([["error", expect.stringContaining("missing antigravity.startNewConversation, antigravity.addContext, antigravity.triggerSend")]]);
    const sent: unknown[][] = [];
    for (const id of ["antigravity.startNewConversation", "antigravity.addContext", "antigravity.triggerSend"]) fake.state.commands.set(id, (...args: unknown[]) => void sent.push([id, ...args]));
    fake.state.messages.length = 0;
    await fake.run("worldinmotion.testAgyWake");
    expect(sent).toEqual([["antigravity.startNewConversation"], ["antigravity.addContext", "Reply with the word WAKE-OK and nothing else."], ["antigravity.triggerSend"]]);
    expect(fake.state.messages.map((m) => m.level)).toEqual(["info", "info", "info", "info"]);
  });

  it("joins a mesh in setup mode, asks about trust once in it, and adds a device by its code", async () => {
    vi.stubEnv("WIM_FAKE_SCENARIO", "setup");
    const { api } = start();
    const meshView = fake.state.treeViews.get("worldinmotion.mesh")!;
    await waitFor(() => expect(api!.store.setup).toEqual({}));
    await waitFor(() => expect(meshView.message).toBeUndefined());
    // The comparison code's dialog has no buttons; the trust question that follows does.
    fake.state.quickPickAnswers.push((items) => items[1]);
    fake.state.inputAnswers.push("wim1_fake");
    fake.state.messageAnswers.push("Trust");
    await fake.run("worldinmotion.joinMesh");
    await waitFor(() => expect(fake.state.messages.some((m) => m.message === "worldinmotion: this device's comparison code is ABCDE-FGHJK")).toBe(true));
    // Joined: the client starts again in the mesh, and its first snapshot brings the question.
    await waitFor(() => expect(api!.store.hello).toBeDefined());
    await waitFor(() => expect(fake.state.context.get("worldinmotion.state")).toBe("mesh"));
    await waitFor(() => expect(requests().find((r) => r.op === "trust")?.args).toEqual({ device: "buildbox", relayed: false }));
    // Only the device that admitted this one is asked about, once.
    expect(fake.state.messages.filter((m) => m.message.endsWith("your own device?")).map((m) => m.message)).toEqual(['"buildbox" admitted this device. Is "buildbox" your own device?']);
    // Add a Device...: one of the person's own, the invite is copied, and the request on it asks for its code at once.
    fake.state.quickPickAnswers.push((items) => items.find((i) => (i as { way: string }).way === "own"));
    fake.state.messageAnswers.push("Copy Invite Code");
    fake.state.inputAnswers.push("abcde-fghjk");
    await fake.run("worldinmotion.addDevice");
    await waitFor(() => expect(api!.store.devices.has("newbox")).toBe(true));
    expect(fake.state.clipboard).toMatch(/^wim1_fakeinv-/);
    expect(requests().find((r) => r.op === "invite")!.args).toEqual({ own: true });
    expect(requests().find((r) => r.op === "admit")!.args).toEqual({ device: "newbox", code: "abcde-fghjk", invite: "inv-100" });
    await waitFor(() => expect(fake.state.messages.some((m) => m.message === "worldinmotion: admitted newbox. Trusted newbox. Untrust on it in the Mesh view (or wim devices untrust newbox) undoes it.")).toBe(true));
    // This device added newbox: no notification asks about it.
    expect(fake.state.messages.some((m) => /added newbox to this mesh/.test(m.message))).toBe(false);
    await waitFor(() => expect(api!.store.joins.size).toBe(0));
    await fake.run("worldinmotion.admitDevice");
    expect(fake.state.messages.at(-1)!.message).toBe("worldinmotion: no device is waiting to join.");
  });

  it("asks about a device another device added, keeps Not Mine across restarts, and lists it in Review Trust...", async () => {
    vi.stubEnv("WIM_FAKE_SCENARIO", "third-device");
    const state = memento();
    fake.state.messageAnswers.push("Not Mine");
    const { api } = start(ExtensionMode.Test, state);
    await waitFor(() => expect(api!.store.devices.has("desk")).toBe(true));
    await waitFor(() => expect(state.values.get(NOT_MINE_KEY)).toEqual(["dev-desk"]));
    const asked = fake.state.messages.filter((m) => m.message === "worldinmotion: buildbox added desk to this mesh. Is desk your own device?");
    expect(asked).toEqual([expect.objectContaining({ level: "info", items: ["Trust...", "Not Mine"] })]);
    fake.state.quickPickAnswers.push(() => undefined);
    await fake.run("worldinmotion.reviewTrust");
    expect((fake.state.quickPicks.at(-1)!.items as { label: string; description: string }[]).find((i) => i.label === "desk")!.description).toBe("hold, added by buildbox, not mine");
    // Started again with the same state: desk is not asked about again.
    stop();
    const again = start(ExtensionMode.Test, state);
    await waitFor(() => expect(again.api!.store.devices.has("desk")).toBe(true));
    expect(fake.state.messages.filter((m) => /added desk/.test(m.message))).toHaveLength(1);
    // Marked again: kept once, at the end.
    await state.update(NOT_MINE_KEY, ["dev-desk", "dev-other"]);
    fake.state.quickPickAnswers.push((items) => items.find((i) => (i as { label: string }).label === "desk"));
    fake.state.messageAnswers.push("Not Mine");
    await fake.run("worldinmotion.reviewTrust");
    await waitFor(() => expect(state.values.get(NOT_MINE_KEY)).toEqual(["dev-other", "dev-desk"]));
  });

  it("asks about an undecided device already in the snapshot once, never a trusted one, and not again after a reconnect", async () => {
    vi.stubEnv("WIM_FAKE_SCENARIO", "third-snapshot");
    const { api } = start();
    await waitFor(() => expect(fake.state.messages.some((m) => m.message === "worldinmotion: buildbox added desk to this mesh. Is desk your own device?")).toBe(true));
    // A second snapshot (a reconnect, or Refresh) asks nothing again.
    await fake.run("worldinmotion.refresh");
    await waitFor(() => expect(api!.store.devices.has("ci")).toBe(true));
    await new Promise((r) => setTimeout(r, 300));
    expect(fake.state.messages.filter((m) => /added (desk|ci) to this mesh/.test(m.message)).map((m) => m.message)).toEqual(["worldinmotion: buildbox added desk to this mesh. Is desk your own device?"]);
  });

  it("does not ask whose a device is when a trusted one is untrusted", async () => {
    vi.stubEnv("WIM_FAKE_SCENARIO", "untrust-later");
    const { api } = start();
    await waitFor(() => expect(api!.store.devices.get("ci")?.policy).toBe("hold"));
    await new Promise((r) => setTimeout(r, 300));
    // desk (never decided) is asked about; ci, trusted when first seen, is not, once untrusted.
    expect(fake.state.messages.filter((m) => /added (desk|ci) to this mesh/.test(m.message)).map((m) => m.message)).toEqual(["worldinmotion: buildbox added desk to this mesh. Is desk your own device?"]);
  });

  it("asks once its adder becomes known, and not again for the same row", async () => {
    vi.stubEnv("WIM_FAKE_SCENARIO", "adder-later");
    const { api } = start();
    await waitFor(() => expect(api!.store.devices.get("desk")?.added_by_id).toBe("dev-buildbox"));
    await waitFor(() => expect(fake.state.messages.filter((m) => /added desk/.test(m.message))).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 300));
    expect(fake.state.messages.filter((m) => /added desk/.test(m.message))).toHaveLength(1);
  });

  it("says when joining a mesh fails after the code was shown", async () => {
    vi.stubEnv("WIM_FAKE_SCENARIO", "setup-fail");
    const { api } = start();
    await waitFor(() => expect(api!.store.setup).toEqual({}));
    fake.state.quickPickAnswers.push((items) => items[1]);
    fake.state.inputAnswers.push("wim1_fake");
    await fake.run("worldinmotion.joinMesh");
    await waitFor(() => expect(fake.state.messages.at(-1)!.message).toBe("worldinmotion: joining the mesh failed: the relay went away"));
  });

  it("creates a mesh in setup mode, opens the recovery terminal, and restarts in the mesh on created", async () => {
    vi.stubEnv("WIM_FAKE_SCENARIO", "setup");
    const { api } = start();
    await waitFor(() => expect(fake.state.context.get("worldinmotion.state")).toBe("setup"));
    fake.state.inputAnswers.push("laptop");
    fake.state.quickPickAnswers.push((items) => items[0]);
    fake.state.messageAnswers.push("Create Mesh", "Show Recovery Code");
    await fake.run("worldinmotion.createMesh");
    expect(requests().find((r) => r.op === "create")!.args).toEqual({ name: "laptop", relay: "wss://worldinmotion.distronode.com" });
    // The code is shown only in this terminal, by the client's own `wim recovery show --wait`.
    const t = fake.state.terminals.at(-1)!;
    expect(t.options).toMatchObject({ name: "worldinmotion recovery code", shellArgs: [FIXTURE, "recovery", "show", "--wait"], env: { ELECTRON_RUN_AS_NODE: RUN_AS_NODE }, cwd: homedir() });
    expect(t.shown).toBe(1);
    await waitFor(() => expect(api!.store.hello).toBeDefined());
    await waitFor(() => expect(fake.state.context.get("worldinmotion.state")).toBe("mesh"));
    expect(fake.state.output.filter((l) => l.startsWith("starting ")).length).toBe(2);
    expect(fake.state.messages.filter((m) => m.level === "warning")).toHaveLength(0);
  });

  it("says the recovery code is gone when the client holding it is restarted", async () => {
    vi.stubEnv("WIM_FAKE_SCENARIO", "setup");
    vi.stubEnv("WIM_FAKE_RECOVERY", "hold");
    const { api } = start();
    await waitFor(() => expect(api!.store.setup).toEqual({}));
    fake.state.inputAnswers.push("laptop");
    fake.state.quickPickAnswers.push((items) => items[0]);
    fake.state.messageAnswers.push("Create Mesh", "Show Recovery Code");
    await fake.run("worldinmotion.createMesh");
    expect(fake.state.messages.filter((m) => m.message === RECOVERY_LOST)).toHaveLength(0);
    await fake.run("worldinmotion.restart");
    expect(fake.state.messages.filter((m) => m.message === RECOVERY_LOST)).toEqual([expect.objectContaining({ level: "warning" })]);
    await waitFor(() => expect(api!.store.hello).toBeDefined());
    // Said once: a later restart has nothing to lose.
    await fake.run("worldinmotion.restart");
    expect(fake.state.messages.filter((m) => m.message === RECOVERY_LOST)).toHaveLength(1);
  }, 20_000);

  it("says the recovery code is gone, once, when the client holding it exits on its own", async () => {
    vi.stubEnv("WIM_FAKE_SCENARIO", "setup");
    vi.stubEnv("WIM_FAKE_RECOVERY", "crash");
    const { api } = start();
    await waitFor(() => expect(api!.store.setup).toEqual({}));
    fake.state.inputAnswers.push("laptop");
    fake.state.quickPickAnswers.push((items) => items[0]);
    fake.state.messageAnswers.push("Create Mesh", "Show Recovery Code");
    await fake.run("worldinmotion.createMesh");
    await waitFor(() => expect(fake.state.messages.filter((m) => m.message === RECOVERY_LOST)).toEqual([expect.objectContaining({ level: "warning" })]));
    // Started again after its backoff, now in the mesh; a later restart has nothing to lose.
    await waitFor(() => expect(api!.store.hello).toBeDefined());
    await fake.run("worldinmotion.restart");
    await waitFor(() => expect(api!.store.hello).toBeDefined());
    expect(fake.state.messages.filter((m) => m.message === RECOVERY_LOST)).toHaveLength(1);
  }, 20_000);

  it("says nothing of a recovery code when a client that held none exits on its own and is restarted", async () => {
    vi.stubEnv("WIM_FAKE_SCENARIO", "exit-after-hello");
    const { api } = start();
    await waitFor(() => expect(api!.store.connection.state).toBe("closed"));
    await fake.run("worldinmotion.restart");
    await waitFor(() => expect(fake.state.output.filter((l) => l.startsWith("starting ")).length).toBeGreaterThanOrEqual(2));
    expect(fake.state.messages.filter((m) => m.message === RECOVERY_LOST)).toHaveLength(0);
  }, 20_000);

  it("says when the recovery code was not collected", async () => {
    vi.stubEnv("WIM_FAKE_SCENARIO", "setup");
    vi.stubEnv("WIM_FAKE_RECOVERY", "lost");
    const { api } = start();
    await waitFor(() => expect(api!.store.setup).toEqual({}));
    fake.state.inputAnswers.push("laptop");
    fake.state.quickPickAnswers.push((items) => items[0]);
    fake.state.messageAnswers.push("Create Mesh", undefined, undefined);
    await fake.run("worldinmotion.createMesh");
    await waitFor(() => expect(fake.state.messages.filter((m) => m.message === RECOVERY_LOST)).toEqual([expect.objectContaining({ level: "warning" })]));
    expect(RECOVERY_LOST).toBe("worldinmotion: the recovery code was not collected and is gone. In a terminal: wim recovery rotate");
    await waitFor(() => expect(api!.store.hello).toBeDefined());
    expect(fake.state.terminals).toHaveLength(0);
  });

  it("logs and ignores a line of a newer contract version, and keeps going", async () => {
    vi.stubEnv("WIM_FAKE_SCENARIO", "bad-version");
    const { api } = start();
    await waitFor(() => expect(fake.state.output).toContain("ignored a line from wim events: unsupported version 2"));
    expect(api!.store.hello?.version).toBe("0.0.0-fake");
    expect(api!.store.connection.state).toBe("open");
  });
});

describe("the Night Watch view", () => {
  it("reads the status with this window's client, and wires its commands, terminals, settings editor and polling", async () => {
    const config = join(dir, "nw.json");
    writeFileSync(config, JSON.stringify({ v: 1, tickSeconds: 5, sources: [{ name: "prom" }], session: { to: "oncall@laptop" } }));
    const intervals: [() => void, number][] = [];
    const real = globalThis.setInterval;
    const spy = vi.spyOn(globalThis, "setInterval").mockImplementation(((fn: () => void, ms: number) => (intervals.push([fn, ms]), real(() => undefined, 1_000_000))) as never);
    start();
    const view = fake.state.treeViews.get("worldinmotion.nightWatch")!;
    // No config yet: the welcome content shows, and no status is read.
    await waitFor(() => expect(fake.state.context.get("worldinmotion.nightWatch.configured")).toBe(false));
    expect(view.provider.getChildren()).toEqual([]);
    const statuses = (): number => requests().filter((r) => r.op === "night-watch" && (r.args["argv"] as string[])[1] === "status").length;

    // Choose Config stores it (machine-wide) and reads the status.
    fake.state.openDialogAnswers.push([Uri.file(config)]);
    await fake.run("worldinmotion.nightWatch.chooseConfig");
    expect(fake.state.configUpdates).toEqual([{ key: "worldinmotion.nightWatch.configPath", value: config, target: 1 }]);
    await waitFor(() => expect(view.provider.getChildren().length).toBe(7));
    expect(requests().find((r) => r.op === "night-watch")!.args["argv"]).toEqual(["night-watch", "status", config, "--json"]);
    const wakeGroup = view.provider.getChildren()[2]!;
    expect(view.provider.getChildren(wakeGroup).length).toBe(1);

    // Polling: only while the view shows and a config was read.
    const [poll, ms] = intervals.find(([, m]) => m === 30_000)!;
    expect(ms).toBe(30_000);
    const before = statuses();
    view.setVisible(false);
    poll();
    view.setVisible(true);
    await waitFor(() => expect(statuses()).toBe(before + 1));
    poll();
    await waitFor(() => expect(statuses()).toBe(before + 2));
    await fake.run("worldinmotion.nightWatch.refresh");
    await waitFor(() => expect(statuses()).toBe(before + 3));
    // A config that goes unreadable shows its problem, and polling goes on, so a fixed config is read again.
    const good = readFileSync(config, "utf8");
    writeFileSync(config, "{ broken");
    poll();
    await waitFor(() => expect(view.provider.getChildren().map((n) => (n as { kind: string }).kind)).toEqual(["problem"]));
    writeFileSync(config, good);
    poll();
    await waitFor(() => expect(view.provider.getChildren().length).toBe(7));
    expect(statuses()).toBe(before + 4);

    // Background commands.
    await fake.run("worldinmotion.nightWatch.preflight");
    await fake.run("worldinmotion.nightWatch.check");
    expect(fake.state.messages.slice(-2).map((m) => m.level)).toEqual(["info", "info"]);

    // A person-only command opens a held-open terminal with this window's client.
    fake.state.messageAnswers.push("Dry Run", "Send the Test SMS", "Enable", "Disable", "Acknowledge", "Demote", "Escalate");
    await fake.run("worldinmotion.nightWatch.testCall");
    const t = fake.state.terminals[0]!;
    // It runs under a wrapper that keeps the terminal open until Enter: /bin/sh, or on Windows
    // PowerShell with the command in one variable (nightwatch/winhold.ts).
    const win = process.platform === "win32";
    const wim = [process.execPath, FIXTURE, "night-watch", "test-call", config, "--dry-run"];
    const winRun = (o: { env: Record<string, string | null> }): { file: string; commandLine: string } => ({ file: o.env["WIM_NIGHT_WATCH_FILE"]!, commandLine: o.env["WIM_NIGHT_WATCH_ARGS"]! });
    if (win) expect(winRun(t.options)).toEqual({ file: wim[0], commandLine: wim.slice(1).map(quoteWindowsArg).join(" ") });
    expect(t.options).toMatchObject({ name: "worldinmotion night watch test-call", shellPath: win ? expect.stringMatching(/powershell\.exe$/) : "/bin/sh", shellArgs: win ? expect.arrayContaining(["-EncodedCommand"]) : ["-c", expect.stringContaining("read -r _"), "wim", ...wim], cwd: homedir() });
    expect(t.shown).toBe(1);
    await fake.run("worldinmotion.nightWatch.testSms");
    await fake.run("worldinmotion.nightWatch.enable");
    await fake.run("worldinmotion.nightWatch.disable");
    const confirm = view.provider.getChildren(view.provider.getChildren()[3]!)[0]!;
    await fake.run("worldinmotion.nightWatch.ack", confirm);
    await fake.run("worldinmotion.nightWatch.demote", confirm);
    await fake.run("worldinmotion.nightWatch.escalate", confirm);
    // A wake's node is refused by every decision command.
    await fake.run("worldinmotion.nightWatch.ack", view.provider.getChildren(wakeGroup)[0]!);
    // Pause and Snooze back out at their first pick, so they open nothing; Unsnooze passes over a row
    // not snoozed; Resume runs in the background.
    await fake.run("worldinmotion.nightWatch.pause");
    await fake.run("worldinmotion.nightWatch.snooze", confirm);
    await fake.run("worldinmotion.nightWatch.unsnooze", confirm);
    const resumed = statuses();
    await fake.run("worldinmotion.nightWatch.resume");
    await waitFor(() => expect(statuses()).toBe(resumed + 1));
    expect(fake.state.quickPicks.slice(-2).map((q) => (q.options as { title: string }).title)).toEqual(["Pause night watch: new pages wait", expect.stringMatching(/^Snooze /)]);
    // The action's own arguments, after the client and its script (on Windows, in its command line).
    const actions = [
      ["test-call", config, "--dry-run"],
      ["test-sms", config],
      ["enable", config, "--session=oncall@laptop"],
      ["disable", config, "--session=oncall@laptop"],
      ["ack", config, "bbbbbbbbbb"],
      ["demote", config, "bbbbbbbbbb"],
      ["escalate", config, "bbbbbbbbbb"],
    ];
    expect(fake.state.terminals.map((x) => (win ? winRun(x.options).commandLine : x.options.shellArgs.slice(6)))).toEqual(
      actions.map((a) => (win ? [FIXTURE, "night-watch", ...a].map(quoteWindowsArg).join(" ") : a)),
    );
    // Its close says the outcome and reads the status again.
    const reads = statuses();
    fake.closeTerminal(t, 0);
    expect(fake.state.messages.at(-1)!.message).toBe("worldinmotion: the test-call dry run finished; nothing was placed.");
    await waitFor(() => expect(statuses()).toBe(reads + 1));

    await fake.run("worldinmotion.nightWatch.showLog");
    expect(fake.state.terminals.length).toBe(process.platform === "linux" || process.platform === "darwin" ? 8 : 7);

    // The service commands preview with this window's client first; the fake's dry run lists no
    // steps, so each says what it printed and opens no terminal.
    const terminals = fake.state.terminals.length;
    await fake.run("worldinmotion.nightWatch.installService");
    expect(fake.state.messages.at(-1)!.message).toBe("worldinmotion: fake wim: night-watch service done");
    await fake.run("worldinmotion.nightWatch.uninstallService");
    expect(fake.state.messages.at(-1)!.message).toBe("worldinmotion: fake wim: night-watch service done");
    expect(fake.state.terminals.length).toBe(terminals);

    // The settings editor saves through a private file that check accepted, and removes one it refused.
    fake.state.quickPickAnswers.push((items) => items.find((i) => (i as { label: string }).label === "Text after an unanswered call"));
    await fake.run("worldinmotion.nightWatch.editSettings");
    expect(JSON.parse(readFileSync(config, "utf8")).phone).toEqual({ call: { finalSms: false } });
    expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    writeFileSync(config, JSON.stringify({ v: 1, note: "refuse-me" }));
    fake.state.quickPickAnswers.push((items) => items.find((i) => (i as { label: string }).label === "Text after an unanswered call"));
    await fake.run("worldinmotion.nightWatch.editSettings");
    expect(JSON.parse(readFileSync(config, "utf8"))).toEqual({ v: 1, note: "refuse-me" });
    expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);

    // Changing the config setting reads the view again.
    const now = statuses();
    fake.setConfig("worldinmotion.nightWatch.configPath", "");
    await waitFor(() => expect(fake.state.context.get("worldinmotion.nightWatch.configured")).toBe(false));
    expect(statuses()).toBe(now);
    // With no config chosen, polling reads nothing.
    poll();
    await flush();
    expect(statuses()).toBe(now);
    // A hand-edited value that is not a string counts as none chosen: the poll neither throws nor reads.
    for (const bad of [42, null, ["/x.json"], { path: "/x.json" }]) {
      fake.setConfig("worldinmotion.nightWatch.configPath", bad);
      expect(() => poll()).not.toThrow();
      await fake.run("worldinmotion.nightWatch.refresh");
      await waitFor(() => expect(fake.state.context.get("worldinmotion.nightWatch.configured")).toBe(false));
    }
    await flush();
    expect(statuses()).toBe(now);
    spy.mockRestore();
  });

  it("starts no client for a hidden view: not at startup, nor on a config change, until it first shows", async () => {
    const config = join(dir, "nw.json");
    writeFileSync(config, JSON.stringify({ v: 1, sources: [{ name: "prom" }] }));
    fake.setConfig("worldinmotion.nightWatch.configPath", config);
    fake.state.hiddenViews.add("worldinmotion.nightWatch");
    start();
    const view = fake.state.treeViews.get("worldinmotion.nightWatch")!;
    const statuses = (): number => requests().filter((r) => r.op === "night-watch").length;
    expect(view.visible).toBe(false);
    fake.setConfig("worldinmotion.nightWatch.configPath", `${config} `);
    fake.setConfig("worldinmotion.wimPath", FIXTURE);
    // The events client has started and asked the fixture by now; the view has asked nothing.
    await waitFor(() => expect(requests().length).toBeGreaterThan(0));
    await flush();
    expect(statuses()).toBe(0);
    expect(view.provider.getChildren()).toEqual([]);
    view.setVisible(true);
    await waitFor(() => expect(view.provider.getChildren().length).toBe(7));
    expect(statuses()).toBe(1);
    // Hiding it again starts nothing.
    view.setVisible(false);
    await flush();
    expect(statuses()).toBe(1);
  });
});
