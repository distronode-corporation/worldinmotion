// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// Activation: starts `wim events --json`, feeds the store, and wires the views, the status bar,
// the activity webview, the thread documents and the commands to it.

import * as vscode from "vscode";
import * as actions from "./actions.ts";
import { VIEW_ID, ActivityView } from "./activity/view.ts";
import { AgyWaker, agyWakeOn, localFolders, markTurn } from "./agywake.ts";
import { notice, oneLine } from "./display.ts";
import { homedir } from "node:os";
import { boardTerminal, clientCommand, clientCwd, crashReportsTerminal, EventsProcess, nightWatchCommand, nightWatchTerminal, recoveryTerminal, selfTestCommand, signerTerminal, type SpawnFn, type TerminalSpec } from "./process.ts";
import { NightWatchPanel, POLL_MS, VIEW as NIGHT_WATCH_VIEW, writeNewFile } from "./nightwatch/panel.ts";
import { runCapture, systemStopperDeps, treeStopper } from "./nightwatch/run.ts";
import { open as openFile, readFile, rename, rm } from "node:fs/promises";
import { runSelfTest } from "./selftest.ts";
import { spawn as nodeSpawn } from "node:child_process";
import { historyRows, type AdmittedOther, type DeviceRef, type JoinedDevice, type MessageRow } from "./protocol.ts";
import { Store, toNotify } from "./state.ts";
import { boardRows, needText } from "./board.ts";
import { signerState, StatusItem } from "./status.ts";
import { parseThreadUri, SCHEME, showThread, ThreadProvider, type Requester } from "./thread.ts";
import { CiRulesView, HeldView, HIDE_OFFLINE_AFTER_DAYS, LeasesView, MeshView, Nodes, RoomsView } from "./tree.ts";

export const HISTORY_ON_START = 200;
/** Redraws are batched: a burst of events draws once. */
export const REDRAW_MS = 50;
/** Lease countdowns and lapsed breaker pauses are redrawn this often even without events. */
export const TICK_MS = 15_000;

/**
 * Shown with a "not set up" exit, which the extension's own client does not give (it runs in
 * setup mode instead), but a client chosen with worldinmotion.wimPath may. VS Code alone needs
 * no npm: the extension runs its own copy of the client.
 */
export const SETUP_HINT =
  "This extension runs its own copy of wim, so VS Code alone needs no npm: clear the worldinmotion.wimPath setting (or point it at a newer wim) and run worldinmotion: Restart Client, then choose Create a Mesh or Join with a Code in the Mesh view.";

/** Where the device ids the person marked Not Mine are kept (global state: this machine only). */
export const NOT_MINE_KEY = "worldinmotion.notMine";
/** At most this many are kept; the oldest go first. */
export const NOT_MINE_MAX = 1000;

/** The `worldinmotion.state` context key, which the welcome content and menus read. */
export type ViewState = "setup" | "mesh" | "closed";

/** Said when a new mesh's recovery code was not collected, or the client holding it was stopped. */
export const RECOVERY_LOST = "worldinmotion: the recovery code was not collected and is gone. In a terminal: wim recovery rotate";

export type Settings = { sessionName: string; wimPath: string; nodePath: string; notifyOnMessage: boolean; notifyForClaudeTabs: boolean; hideOfflineAfterDays: number };

export function settings(): Settings {
  const c = vscode.workspace.getConfiguration("worldinmotion");
  return {
    sessionName: c.get<string>("sessionName", "vscode"),
    wimPath: c.get<string>("wimPath", ""),
    nodePath: c.get<string>("nodePath", ""),
    notifyOnMessage: c.get<boolean>("notifyOnMessage", true),
    notifyForClaudeTabs: c.get<boolean>("notifyForClaudeTabs", false),
    hideOfflineAfterDays: days(c.get<unknown>("hideOfflineAfterDays", HIDE_OFFLINE_AFTER_DAYS)),
  };
}

/** A days setting as a whole number of at least 0; anything else (a hand-edited settings.json) is the default. */
export function days(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : HIDE_OFFLINE_AFTER_DAYS;
}

/** What the integration smoke test may look at; returned only in test mode. */
export type TestApi = { store: Store; nodes: Nodes; mesh: MeshView; held: HeldView; ci: CiRulesView };

export function activate(context: vscode.ExtensionContext): TestApi | undefined {
  const out = vscode.window.createOutputChannel("worldinmotion");
  const store = new Store();
  const nodes = new Nodes();
  const now = (): number => Date.now();
  const log = (line: string): void => out.appendLine(line);

  // Filled in below; the views and providers only call it after activation.
  let proc: EventsProcess | undefined;
  const client: Requester = { request: (op, args, timeoutMs) => proc!.request(op, args, timeoutMs) };
  const notMine = {
    has: (id: string): boolean => (context.globalState.get<string[]>(NOT_MINE_KEY) ?? []).includes(id),
    add: (id: string): Thenable<void> => context.globalState.update(NOT_MINE_KEY, [...(context.globalState.get<string[]>(NOT_MINE_KEY) ?? []).filter((x) => x !== id), id].slice(-NOT_MINE_MAX)),
  };
  const deps: actions.Deps = { store, client, nodes, now, invited: new Set(), notMine };
  /** Who admitted this device and the other devices, asked about once the client runs in the mesh this device just joined. */
  let trustAfterJoin: { approver: DeviceRef | undefined; other: AdmittedOther | undefined; others: JoinedDevice[] } | undefined;
  /** Device ids the person was asked about in this window, so a reconnect's snapshot asks nothing again. */
  const asked = new Set<string>();
  /** Set from a `create` answer until its `created`: the client holds a recovery code. */
  let recoveryWaits = false;
  /**
   * Restarts the client. One that holds a recovery code loses it when stopped, and its last line
   * (`created`) is not read once it is being stopped, so that is said here.
   */
  const restartClient = (): void => {
    if (recoveryWaits) void vscode.window.showWarningMessage(RECOVERY_LOST);
    recoveryWaits = false;
    proc!.restart();
  };

  const mesh = new MeshView(store, nodes, now, () => settings().hideOfflineAfterDays);
  const rooms = new RoomsView(store, nodes, now);
  const leases = new LeasesView(store, nodes, now);
  const held = new HeldView(store, nodes, now);
  const ci = new CiRulesView(store, nodes, now);
  const meshTree = vscode.window.createTreeView("worldinmotion.mesh", { treeDataProvider: mesh, showCollapseAll: true });
  const roomsTree = vscode.window.createTreeView("worldinmotion.rooms", { treeDataProvider: rooms });
  const leasesTree = vscode.window.createTreeView("worldinmotion.leases", { treeDataProvider: leases });
  const heldTree = vscode.window.createTreeView("worldinmotion.held", { treeDataProvider: held });
  const ciTree = vscode.window.createTreeView("worldinmotion.ciRules", { treeDataProvider: ci });
  const status = new StatusItem(store);
  const threads = new ThreadProvider(client);

  /** Logs a failed background step; nothing the person asked for directly. */
  const failed =
    (what: string) =>
    (e: Error): void =>
      log(`could not ${what}: ${e.message}`);
  const openThreadAs = (peer: string, session: string): void => {
    // A thread as another local session sees it does not show this window's messages.
    if (session === store.self) store.markRead(peer);
    showThread(peer, session).catch(failed("open the thread"));
  };
  const activity = new ActivityView(
    context.extensionUri,
    store,
    {
      openThread: openThreadAs,
      selectSession: (address) => {
        meshTree.reveal(mesh.place(address), { select: true, focus: true }).then(undefined, failed(`reveal ${address}`));
      },
      log,
    },
    now,
  );

  let redraw: ReturnType<typeof setTimeout> | undefined;
  let viewState: ViewState | undefined;
  const draw = (): void => {
    redraw = undefined;
    for (const v of [mesh, rooms, leases, held, ci]) v.refresh();
    status.refresh();
    activity.refresh();
    const n = store.held.size;
    heldTree.badge = n === 0 ? undefined : { value: n, tooltip: `${n} held for you` };
    heldTree.message = n === 0 ? "Nothing is held for you." : undefined;
    const need = boardRows(store.sessions.values()).filter((r) => r.work.needs_person).length;
    meshTree.badge = need === 0 ? undefined : { value: need, tooltip: needText(need) };
    const { state, detail } = store.connection;
    const setup = detail?.includes("not set up") === true ? ` ${SETUP_HINT}` : "";
    const now: ViewState = store.setup !== undefined ? "setup" : state === "open" || store.sessions.size > 0 ? "mesh" : "closed";
    if (now !== viewState) {
      viewState = now;
      vscode.commands.executeCommand("setContext", "worldinmotion.state", now).then(undefined, failed("set the view state"));
    }
    // In setup mode the view has no text of its own, so its welcome content (package.json
    // `viewsWelcome`: Create a Mesh, Join with a Code) shows instead.
    meshTree.message =
      now !== "closed" ? undefined : `Not connected (${state}${detail === undefined ? "" : `: ${oneLine(detail, 200)}`}).${setup}`;
    roomsTree.message = store.rooms.size === 0 ? "No rooms." : undefined;
    leasesTree.message = store.leases.size === 0 ? "No leases." : undefined;
    const rules = store.ci;
    ciTree.message =
      rules === undefined
        ? undefined
        : "refused" in rules
          ? `Not shown: ${oneLine(rules.refused, 200)}`
          : rules.rules.length === 0
            ? "No CI rules: this device takes no CI notices. Allow a repository... adds one."
            : rules.why === undefined
              ? undefined
              : `Some rules are not honoured: ${oneLine(rules.why, 200)}.`;
  };
  const schedule = (): void => {
    redraw ??= setTimeout(draw, REDRAW_MS);
  };
  const tick = setInterval(schedule, TICK_MS);

  const notify = (m: MessageRow): void => {
    // The notification names the sender and the kind, never the text; for another local session
    // (a Claude Code tab), also the address it went to.
    const to = m.session === store.self ? "" : ` to ${m.session}`;
    vscode.window.showInformationMessage(notice(`worldinmotion: a ${m.kind} from ${m.peer}${to}.`, 160), "Open Thread").then((choice) => {
      if (choice === "Open Thread") openThreadAs(m.peer, m.session);
    });
  };

  /** Experimental: wakes an Antigravity chat panel for what its session takes (agywake.ts). */
  const agy = new AgyWaker({
    commands: vscode.commands,
    window: vscode.window,
    log,
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    store,
    on: () => {
      const c = vscode.workspace.getConfiguration("worldinmotion");
      return agyWakeOn((key) => c.get<unknown>(key));
    },
    folders: () => localFolders(vscode.workspace.workspaceFolders),
    now,
    meshTurn: (session) => markTurn((op, args) => client.request(op, args), session),
  });

  const loadHistory = (): void => {
    client
      .request("history", { limit: HISTORY_ON_START })
      .then((r) => store.addHistory(historyRows(r)))
      .catch(failed("load history"));
  };

  /** Tells the client whether the Mesh view, where the board is, shows: it reads this computer's sessions less often while not. */
  const boardLook = (): void => void client.request("board-look", { looking: meshTree.visible }).catch(() => undefined);

  proc = new EventsProcess({
    command: () => {
      const s = settings();
      // Read at each (re)start. A folder added to a multi-root window later does not restart the
      // client, so the card keeps the folder it started with; opening another folder reloads
      // the window, which starts a new client there.
      const cwd = clientCwd(vscode.workspace.workspaceFolders?.map((f) => f.uri), homedir());
      return clientCommand({ extensionPath: context.extensionPath, wimPath: s.wimPath, sessionName: s.sessionName, execPath: process.execPath, env: process.env, telemetry: vscode.env.isTelemetryEnabled, platform: process.platform, cwd });
    },
    onEvent: (ev) => {
      store.apply(ev);
      // A device another device added and nobody decided: asked about once in this window, when a
      // snapshot shows it (it may have joined while VS Code was closed) or a device row does (it is
      // new, or its adder became known).
      const rows = ev.type === "device" ? [ev.device] : ev.type === "snapshot" ? ev.devices : [];
      for (const row of rows) {
        // A device seen trusted was decided: untrusting it later is not a reason to ask whose it is.
        if (row.policy !== "hold") asked.add(row.id);
        if (asked.has(row.id) || !store.askAbout(row, notMine)) continue;
        asked.add(row.id);
        void actions.thirdDevice(deps, row);
      }
      if (ev.type === "hello") {
        boardLook();
        loadHistory();
        void actions.loadCi(deps);
      }
      if (ev.type === "join" && ev.op === "add") void actions.joinRequested(deps, ev.request);
      if (ev.type === "join_failed") void vscode.window.showErrorMessage(notice(`worldinmotion: joining the mesh failed: ${ev.message}`));
      if (ev.type === "joined") {
        // The client ends after joining; started again, it runs in the mesh, and its first
        // snapshot is when the person is asked about the other devices.
        trustAfterJoin = { approver: ev.admitted_by, other: ev.admitted_other, others: ev.devices };
        // Each of these is asked about once in the mesh, by joinTrust.
        for (const x of ev.devices) asked.add(x.id);
        proc!.restart();
      }
      if (ev.type === "created") {
        // The client ends once the recovery code was collected or its window closed; started
        // again, it runs in the new mesh.
        recoveryWaits = false;
        if (ev.recovery === "not_collected") void vscode.window.showWarningMessage(RECOVERY_LOST);
        proc!.restart();
      }
      if (ev.type === "snapshot" && trustAfterJoin !== undefined) {
        void actions.joinTrust(deps, trustAfterJoin.approver, trustAfterJoin.others, trustAfterJoin.other);
        trustAfterJoin = undefined;
      }
      if (ev.type === "message") {
        threads.messageArrived(ev.message);
        seenOnArrival(ev.message);
        agy.arrived(ev.message);
      }
      const s = settings();
      const m = toNotify(store, ev, s.notifyForClaudeTabs);
      if (m !== undefined && s.notifyOnMessage) notify(m);
    },
    onState: (state, detail) => {
      if (state === "starting") return store.reset();
      store.exited(detail!);
      // A client that exited on its own holds no recovery code any more: said once if it held one.
      if (recoveryWaits) void vscode.window.showWarningMessage(RECOVERY_LOST);
      recoveryWaits = false;
    },
    log,
  });
  const stopStore = store.onChange(schedule);

  /** The peers whose thread with this window's session shows in an editor now. */
  const threadsShown = (): string[] =>
    vscode.window.visibleTextEditors.flatMap((e) => {
      const t = parseThreadUri(e.document.uri);
      return t === undefined || (t.session !== undefined && t.session !== store.self) ? [] : [t.peer];
    });
  /**
   * A message the person can see as it arrives is not unread: the activity view is showing (it
   * lists every message), or a thread with its sender is open in an editor (it reloads with the
   * message). Without this, a message that came while either showed stayed counted until the view
   * was hidden and shown again (#276).
   */
  const seenOnArrival = (m: MessageRow): void => {
    if (activity.visible) store.markRead();
    else if (threadsShown().includes(m.peer)) store.markRead(m.peer);
  };
  /** A thread brought into view marks its peer's messages seen. */
  const editorsShown = (): void => {
    for (const peer of threadsShown()) store.markRead(peer);
  };

  /**
   * Opens a terminal running `wim signer start` (or `unlock`) with this window's client. When it
   * closes, the client is restarted at once instead of waiting out its backoff.
   */
  let signer: vscode.Terminal | undefined;
  /** What every terminal a person types into is opened with (process.ts, TerminalOptions). */
  const terminalOptions = () => {
    const s = settings();
    return { extensionPath: context.extensionPath, wimPath: s.wimPath, nodePath: s.nodePath, execPath: process.execPath, env: process.env, telemetry: vscode.env.isTelemetryEnabled, platform: process.platform, cwd: homedir() };
  };
  /** Opens and shows a terminal a person types into; one that cannot run (no node.exe on Windows) is said instead. */
  const personTerminal = (spec: () => TerminalSpec): vscode.Terminal | undefined => {
    let t: vscode.Terminal;
    try {
      t = vscode.window.createTerminal(spec());
    } catch (e) {
      void vscode.window.showErrorMessage(notice(`worldinmotion: ${(e as Error).message}`));
      return undefined;
    }
    t.show();
    return t;
  };
  const startSigner = (): void => {
    signer = personTerminal(() => signerTerminal({ ...terminalOptions(), locked: signerState(store) === "locked" })) ?? signer;
  };
  /** Opens the terminal where `wim recovery show --wait` shows a new mesh's recovery code. */
  const showRecovery = (): void => void personTerminal(() => recoveryTerminal(terminalOptions()));
  /** The crash-reports terminals still open, and whether each turns reports on. */
  const crashTerminals = new Map<vscode.Terminal, boolean>();
  /** Opens a terminal running `wim crash-reports on` (which asks first) or `off`. */
  const crashReports = (on: boolean): void => {
    const t = personTerminal(() => crashReportsTerminal({ ...terminalOptions(), on }));
    if (t !== undefined) crashTerminals.set(t, on);
  };
  /**
   * VS Code closes a terminal as soon as its process exits, taking the client's last line with it,
   * so the outcome is said again here. Closed by the person before it exited: nothing is said.
   */
  const crashReportsClosed = (t: vscode.Terminal): void => {
    const on = crashTerminals.get(t);
    if (on === undefined) return;
    crashTerminals.delete(t);
    const code = t.exitStatus?.code;
    if (code === 0) vscode.window.showInformationMessage(on ? "worldinmotion: crash reports are on. worldinmotion: Turn Crash Reports Off stops them." : "worldinmotion: crash reports are off.");
    else if (code !== undefined) vscode.window.showWarningMessage(`worldinmotion: crash reports were not changed (exit code ${code}).`);
  };
  const signerClosed = (t: vscode.Terminal): void => {
    if (t !== signer) return;
    signer = undefined;
    const code = t.exitStatus?.code;
    if (code === 0) vscode.window.showInformationMessage("worldinmotion: the signer is running. It keeps running after VS Code closes, and stops at log out or `wim signer stop`.");
    else if (code !== undefined) vscode.window.showWarningMessage(`worldinmotion: the signer did not start (exit code ${code}). Run worldinmotion: Start Signer again, or \`wim signer status\` in a terminal.`);
    restartClient();
  };

  /** The Night Watch view: `wim night-watch` status and controls (src/nightwatch/panel.ts). */
  const clientOptions = () => ({ extensionPath: context.extensionPath, wimPath: settings().wimPath, execPath: process.execPath, env: process.env, telemetry: vscode.env.isTelemetryEnabled, platform: process.platform, cwd: homedir() });
  const nightOut = vscode.window.createOutputChannel("worldinmotion night watch");
  // A command stopped at its time limit is stopped with everything it started (run.ts).
  const nightStop = treeStopper(process.platform, systemStopperDeps());
  // A hand-edited value that is not a string counts as no config chosen.
  const nightConfigPath = (): string => {
    const v: unknown = vscode.workspace.getConfiguration("worldinmotion").get("nightWatch.configPath", "");
    return typeof v === "string" ? v.trim() : "";
  };
  const nightRemove = (path: string): Promise<void> => rm(path, { force: true });
  const night = new NightWatchPanel({
    configPath: nightConfigPath,
    setConfigPath: (path) => vscode.workspace.getConfiguration("worldinmotion").update("nightWatch.configPath", path, vscode.ConfigurationTarget.Global),
    run: (args, timeoutMs) => runCapture(nightWatchCommand(clientOptions(), args), nodeSpawn as unknown as SpawnFn, nightStop, timeoutMs),
    wimPath: () => settings().wimPath,
    terminal: (name, args) => {
      const t = vscode.window.createTerminal(nightWatchTerminal(terminalOptions(), name, args));
      t.show();
      return t;
    },
    files: {
      readFile: (path) => readFile(path, "utf8"),
      writeNew: (path, text) => writeNewFile(path, text, { open: openFile, remove: nightRemove }),
      rename,
      remove: nightRemove,
    },
    channel: nightOut,
    now,
    platform: process.platform,
    home: homedir(),
    log,
  });
  const nightTree = vscode.window.createTreeView(NIGHT_WATCH_VIEW, { treeDataProvider: night });
  const readNight = (): void => {
    night.refresh().catch(failed("read the night watch status"));
  };
  // Read only while the view shows: when it comes into view (or already shows at startup), when
  // its config or client changes, then every POLL_MS while a config is chosen (readable or not,
  // so a fixed one is read again). A hidden view starts no client.
  const nightPoll = setInterval(() => nightTree.visible && nightConfigPath() !== "" && readNight(), POLL_MS);

  /** The self-test's own output channel, made at its first run. */
  let selfTestOut: vscode.OutputChannel | undefined;
  const selfTest = (): Promise<void> => {
    selfTestOut ??= vscode.window.createOutputChannel("worldinmotion self-test");
    return runSelfTest({
      window: vscode.window,
      notification: vscode.ProgressLocation.Notification,
      channel: selfTestOut,
      command: () => selfTestCommand({ extensionPath: context.extensionPath, wimPath: settings().wimPath, execPath: process.execPath, env: process.env, telemetry: vscode.env.isTelemetryEnabled, platform: process.platform, cwd: homedir() }),
      spawn: nodeSpawn as unknown as SpawnFn,
    });
  };

  const command = (id: string, fn: (arg: unknown) => unknown): vscode.Disposable => vscode.commands.registerCommand(id, fn);
  context.subscriptions.push(
    out,
    meshTree,
    roomsTree,
    leasesTree,
    heldTree,
    ciTree,
    ci,
    mesh,
    rooms,
    leases,
    held,
    status,
    threads,
    vscode.workspace.registerTextDocumentContentProvider(SCHEME, threads),
    vscode.workspace.onDidCloseTextDocument((doc) => threads.closed(doc.uri)),
    vscode.window.registerWebviewViewProvider(VIEW_ID, activity, { webviewOptions: { retainContextWhenHidden: false } }),
    command("worldinmotion.sendMessage", () => actions.sendMessage(deps)),
    command("worldinmotion.sendSelection", () => actions.sendSelection(deps)),
    command("worldinmotion.askAboutSelection", () => actions.askAboutSelection(deps)),
    command("worldinmotion.sendFile", (arg) => actions.sendFile(deps, arg)),
    command("worldinmotion.openThread", (arg) => actions.openThread(deps, arg)),
    command("worldinmotion.approve", (arg) => actions.approve(deps, arg)),
    command("worldinmotion.refuse", (arg) => actions.refuse(deps, arg)),
    command("worldinmotion.approveEverything", () => actions.approveEverything(deps)),
    command("worldinmotion.refuseEverything", () => actions.refuseEverything(deps)),
    command("worldinmotion.ciAllow", () => actions.ciAllow(deps)),
    command("worldinmotion.ciApproveAgain", (arg) => actions.ciApproveAgain(deps, arg)),
    command("worldinmotion.ciRemove", (arg) => actions.ciRemove(deps, arg)),
    command("worldinmotion.ciRefresh", () => actions.loadCi(deps)),
    command("worldinmotion.trust", (arg) => actions.setTrust(deps, arg, "trust")),
    command("worldinmotion.trustRelayed", (arg) => actions.setTrust(deps, arg, "trustRelayed")),
    command("worldinmotion.untrust", (arg) => actions.setTrust(deps, arg, "untrust")),
    command("worldinmotion.resume", (arg) => actions.resume(deps, arg)),
    command("worldinmotion.forgetSession", (arg) => actions.forgetSession(deps, arg)),
    command("worldinmotion.forgetDevice", (arg) => actions.forgetDevice(deps, arg)),
    command("worldinmotion.bringBack", () => actions.bringBack(deps)),
    command("worldinmotion.addDevice", () => actions.addDevice(deps)),
    command("worldinmotion.admitDevice", () => actions.admitDevice(deps)),
    command("worldinmotion.reviewTrust", () => actions.reviewTrust(deps)),
    command("worldinmotion.joinMesh", () => actions.joinMesh(deps)),
    command("worldinmotion.createMesh", () => actions.createMesh(deps, showRecovery, () => (recoveryWaits = true))),
    command("worldinmotion.refresh", () =>
      client.request("snapshot").catch((e: Error) => vscode.window.showErrorMessage(notice(`worldinmotion: could not refresh: ${e.message}`))),
    ),
    command("worldinmotion.showActivity", async () => {
      await vscode.commands.executeCommand(`${VIEW_ID}.focus`);
      store.markRead();
    }),
    command("worldinmotion.showLog", () => out.show(true)),
    command("worldinmotion.restart", restartClient),
    command("worldinmotion.startSigner", startSigner),
    // Run by a click on the board's own row, not listed in the palette: the terminal shows what sharing means and asks.
    command("worldinmotion.boardShare", () => void personTerminal(() => boardTerminal({ ...terminalOptions(), args: ["share", store.board?.share === true ? "off" : "on"] }))),
    command("worldinmotion.crashReportsOn", () => crashReports(true)),
    command("worldinmotion.crashReportsOff", () => crashReports(false)),
    command("worldinmotion.runSelfTest", selfTest),
    command("worldinmotion.testAgyWake", () => agy.test()),
    nightOut,
    nightTree,
    night,
    meshTree.onDidChangeVisibility(boardLook),
    nightTree.onDidChangeVisibility((e) => (e.visible ? readNight() : night.hidden())),
    vscode.window.onDidCloseTerminal((t) => night.terminalClosed(t, nightTree.visible)),
    command("worldinmotion.nightWatch.chooseConfig", () => night.chooseConfig()),
    command("worldinmotion.nightWatch.refresh", readNight),
    command("worldinmotion.nightWatch.check", () => night.check()),
    command("worldinmotion.nightWatch.preflight", () => night.preflight()),
    command("worldinmotion.nightWatch.testCall", () => night.test("call")),
    command("worldinmotion.nightWatch.testSms", () => night.test("sms")),
    command("worldinmotion.nightWatch.enable", () => night.grant(true)),
    command("worldinmotion.nightWatch.disable", () => night.grant(false)),
    command("worldinmotion.nightWatch.ack", (arg) => night.decide("ack", arg)),
    command("worldinmotion.nightWatch.demote", (arg) => night.decide("demote", arg)),
    command("worldinmotion.nightWatch.escalate", (arg) => night.decide("escalate", arg)),
    command("worldinmotion.nightWatch.pause", () => night.pause()),
    command("worldinmotion.nightWatch.resume", () => night.resume()),
    command("worldinmotion.nightWatch.snooze", (arg) => night.snooze(arg)),
    command("worldinmotion.nightWatch.unsnooze", (arg) => night.unsnooze(arg)),
    command("worldinmotion.nightWatch.showLog", () => night.showLog()),
    command("worldinmotion.nightWatch.installService", () => night.service(true)),
    command("worldinmotion.nightWatch.uninstallService", () => night.service(false)),
    command("worldinmotion.nightWatch.editSettings", () => night.editSettings()),
    // The client is told at start whether VS Code's telemetry is off (no crash reports then).
    vscode.env.onDidChangeTelemetryEnabled(restartClient),
    vscode.window.onDidCloseTerminal(signerClosed),
    vscode.window.onDidChangeVisibleTextEditors(editorsShown),
    vscode.window.onDidCloseTerminal(crashReportsClosed),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("worldinmotion.sessionName") || e.affectsConfiguration("worldinmotion.wimPath")) restartClient();
      if (e.affectsConfiguration("worldinmotion.hideOfflineAfterDays")) schedule();
      if (nightTree.visible && (e.affectsConfiguration("worldinmotion.nightWatch.configPath") || e.affectsConfiguration("worldinmotion.wimPath"))) readNight();
    }),
    {
      dispose: () => {
        selfTestOut?.dispose();
        agy.stop();
        proc!.stop();
        stopStore();
        clearInterval(tick);
        clearInterval(nightPoll);
        if (redraw !== undefined) clearTimeout(redraw);
      },
    },
  );

  proc.start();
  draw();
  if (nightTree.visible) readNight();
  return context.extensionMode === vscode.ExtensionMode.Test ? { store, nodes, mesh, held, ci } : undefined;
}

export function deactivate(): void {
  // Everything is disposed through context.subscriptions.
}
