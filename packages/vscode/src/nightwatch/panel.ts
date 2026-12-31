// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// The Night Watch view and its commands. The view reads `wim night-watch status --json`; every
// control runs the night-watch CLI, which applies its own rules:
//
// - status, check and preflight place nothing and need no person, so they run in the background;
// - enable, disable, the test call and SMS, the decisions, a pause and a snooze run in a terminal the person opened
//   by clicking, after a modal whose default is to do nothing, so the CLI's person-only check sees
//   the person's own terminal (and refuses when VS Code carries an agent's variables);
// - resume and unsnooze only ever page sooner, so they run in the background;
// - the service install and uninstall show the CLI's dry run (every file and command) in a
//   preview first, then run in a terminal after a modal, where the CLI checks the person and asks
//   for a typed y once more;
// - a wake is shown read-only: only the star press on the call stops one, so the panel offers no
//   stop, ack, demote or snooze for it, and the CLI refuses the decisions too;
// - the settings editor writes its edit to a private file beside the config, saves it over the
//   config only once `night-watch check` accepts it, and otherwise leaves the config as it was.

import { randomBytes } from "node:crypto";
import { basename, dirname, join, posix, win32 } from "node:path";
import * as vscode from "vscode";
import { noIcons, notice, oneLine, stamp, visible } from "../display.ts";
import {
  CHANNELS,
  EDITABLE_CLASSES,
  CLASSES,
  configObject,
  current,
  decisionsFor,
  history,
  HHMM,
  holdLengths,
  openOf,
  parseConfig,
  parseState,
  setChannel,
  setFinalSms,
  setQuietHours,
  snoozable,
  snoozedUntil,
  sourceRows,
  WAKE_NOTE,
  watcher,
  type EditableClass,
  type IncidentClass,
  type NwConfig,
  type NwIncident,
  type NwState,
} from "./model.ts";
import { lastLine, MAX_OUTPUT, preflightTimeoutMs, type RunResult } from "./run.ts";

export const VIEW = "worldinmotion.nightWatch";
/** The context key the view's welcome content reads: whether a config is chosen. */
export const CONFIGURED = "worldinmotion.nightWatch.configured";
/** The history rows shown; the watcher itself forgets closed incidents after 7 days. */
export const HISTORY_MAX = 50;
/** While the view shows, its status is read this often. */
export const POLL_MS = 30_000;

const CLASS_TITLE: Record<IncidentClass, string> = { wake: "Wake", "agent-confirm": "Agent confirm", morning: "Morning" };

export type NwNode =
  | { kind: "watcher" }
  | { kind: "paused" }
  | { kind: "sources" }
  | { kind: "source"; name: string }
  | { kind: "class"; cls: IncidentClass }
  | { kind: "incident"; id: string }
  | { kind: "lastPage" }
  | { kind: "history" }
  | { kind: "problem" };

/** The parts of the file system the settings editor uses. */
export type Files = {
  readFile(path: string): Promise<string>;
  /** Creates `path` with `text`, readable and writable by this user only; fails if it exists. */
  writeNew(path: string, text: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  remove(path: string): Promise<void>;
};

/** What writeNewFile needs of the file system: an exclusive open, and a removal. */
export type NewFileOps = {
  open(path: string, flags: string, mode: number): Promise<{ writeFile(text: string): Promise<void>; close(): Promise<void> }>;
  remove(path: string): Promise<void>;
};

/**
 * Files.writeNew on a real file system: creates `path` for this user only, failing if it exists.
 * A write or close that fails part way (a full disk, a file size limit) removes the file it
 * created, so a refused edit leaves nothing beside the config; the first error is the one thrown.
 */
export async function writeNewFile(path: string, text: string, fs: NewFileOps): Promise<void> {
  const h = await fs.open(path, "wx", 0o600);
  let failed: { error: unknown } | undefined;
  try {
    await h.writeFile(text);
  } catch (e) {
    failed = { error: e };
  }
  try {
    await h.close();
  } catch (e) {
    failed ??= { error: e };
  }
  if (failed === undefined) return;
  await fs.remove(path).catch(() => undefined);
  throw failed.error;
}

export type PanelDeps = {
  /** The config path setting (`""`: none chosen); a relative one is read from `home`, as the CLI runs there. */
  configPath(): string;
  setConfigPath(path: string): Thenable<void>;
  /** Runs `wim night-watch <args>` in the background, within `timeoutMs` (RUN_TIMEOUT_MS when left out). */
  run(args: string[], timeoutMs?: number): Promise<RunResult>;
  /** Opens and shows a terminal running `wim night-watch <args>`. */
  terminal(name: string, args: string[]): vscode.Terminal;
  /** The worldinmotion.wimPath setting (`""`: none): the standalone wim the service runs, when set. */
  wimPath(): string;
  files: Files;
  channel: { appendLine(line: string): void; show(preserveFocus?: boolean): void };
  now(): number;
  platform: NodeJS.Platform;
  home: string;
  log(line: string): void;
};

/** The first button of the enable, disable and decision modals: Enter picks it, and it does nothing. */
export const NOT_NOW: vscode.MessageItem = { title: "Not Now" };
export const LEAVE_IT: vscode.MessageItem = { title: "Leave It" };
/** The close affordance: Escape and the dialog's close button do nothing either. */
export const CANCEL: vscode.MessageItem = { title: "Cancel", isCloseAffordance: true };

/**
 * A modal's buttons. VS Code makes the first button that is not the close affordance the default
 * (Enter), so that one is a harmless one; the action is always a deliberate click.
 */
function harmlessFirst(harmless: vscode.MessageItem, action: vscode.MessageItem): vscode.MessageItem[] {
  return [harmless, action, CANCEL];
}

/** What a terminal the panel opened was for, said again when it closes. */
type Pending = { what: string; done: string };

export class NightWatchPanel implements vscode.TreeDataProvider<NwNode> {
  private readonly emitter = new vscode.EventEmitter<NwNode | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;

  private readonly byKey = new Map<string, NwNode>();
  private readonly issued = new WeakSet<object>();
  private readonly terminals = new Map<vscode.Terminal, Pending>();
  private readonly d: PanelDeps;
  /** The read under way, if any, and whether another was asked for while it ran. */
  private reading: Promise<void> | undefined;
  private again = false;

  state: NwState | undefined;
  config: NwConfig | undefined;
  /** Why there is no state to show, when there is none. */
  problem: string | undefined;
  /** The config path the shown config and state were read from: a decision or a grant uses it only while it is still the chosen one. */
  private from: string | undefined;
  /** The settings editor's saves, one at a time, so each one's check that the config is unchanged holds until it replaces it. */
  private saving: Promise<unknown> = Promise.resolve();

  constructor(d: PanelDeps) {
    this.d = d;
  }

  private node<N extends NwNode>(key: string, make: () => N): N {
    let n = this.byKey.get(key);
    if (n === undefined) {
      n = make();
      this.byKey.set(key, n);
      this.issued.add(n);
    }
    return n as N;
  }

  /** `x` if it is an incident node this panel issued. */
  ours(x: unknown): { kind: "incident"; id: string } | undefined {
    return typeof x === "object" && x !== null && this.issued.has(x) && (x as NwNode).kind === "incident" ? (x as { kind: "incident"; id: string }) : undefined;
  }

  /**
   * Reads the config and the status again, then redraws. One read runs at a time: a refresh asked
   * for while one runs makes that one read once more when it ends, so at most one `status` runs
   * and the last result shown is always the newest.
   */
  refresh(): Promise<void> {
    if (this.reading !== undefined) {
      this.again = true;
      return this.reading;
    }
    const reading = (async () => {
      try {
        do {
          this.again = false;
          await this.read();
        } while (this.again);
      } finally {
        this.reading = undefined;
      }
    })();
    this.reading = reading;
    return reading;
  }

  /** The view hid: a read queued behind the running one is dropped; the view reads again when it shows. */
  hidden(): void {
    this.again = false;
  }

  /** The chosen config path, `""` when none is; a relative one is resolved from the home directory, where the CLI runs, so the view and the CLI read the same file. */
  private configPath(): string {
    const path = this.d.configPath();
    return path === "" ? path : this.fromHome(path);
  }

  /** `path` as the CLI, run from the home directory, reads it. */
  private fromHome(path: string): string {
    // On Windows only a path with a drive, or a UNC path, is kept as it is: one rooted at a
    // separator but naming no drive is on the drive of the CLI's working directory, the home
    // directory, not the extension host's.
    if (this.d.platform === "win32") return /^([a-zA-Z]:[\\/]|[\\/]{2})/.test(path) ? path : win32.resolve(this.d.home, path);
    return posix.isAbsolute(path) ? path : posix.resolve(this.d.home, path);
  }

  private async read(): Promise<void> {
    const path = this.configPath();
    await vscode.commands.executeCommand("setContext", CONFIGURED, path !== "");
    if (path === "") {
      this.state = this.config = this.problem = this.from = undefined;
      this.redraw();
      return;
    }
    let text: string | undefined;
    let problem: string | undefined;
    try {
      text = await this.d.files.readFile(path);
    } catch (e) {
      problem = `Cannot read the config ${path}: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`;
    }
    const config = text === undefined ? undefined : parseConfig(text);
    if (text !== undefined && config === undefined) problem = `The config ${path} is not a JSON object: run worldinmotion: Night Watch: Check Config.`;
    // A config that went unreadable after a good read leaves nothing of that read to show.
    let state: NwState | undefined;
    if (config !== undefined) {
      const r = await this.d.run(["status", path, "--json"]);
      state = r.code === 0 && r.truncated !== true ? parseState(r.stdout) : undefined;
      problem =
        r.code !== 0
          ? lastLine(r)
          : r.truncated === true
            ? `wim night-watch status printed more than the ${MAX_OUTPUT / 1024 / 1024} MiB this view reads: run it in a terminal`
            : state === undefined
              ? "wim night-watch status printed no state this extension reads; is worldinmotion.wimPath an older wim?"
              : state.problem;
    }
    // The config, its state and the path they came from change together: until this read ends,
    // the view shows the last one whole.
    this.config = config;
    this.state = state;
    this.problem = problem;
    this.from = path;
    this.redraw();
  }

  /**
   * Forgets the nodes of sources and incidents this read no longer holds, so the map stays as
   * large as one status, then redraws. A forgotten node a stale menu still holds is refused by
   * the commands (its incident is gone); one that comes back gets a new node.
   */
  private redraw(): void {
    const keep = new Set(["p", "w", "z", "s", "l", "h", ...CLASSES.map((cls) => `c\n${cls}`)]);
    if (this.state !== undefined) {
      for (const row of sourceRows(this.state, this.config!)) keep.add(`s\n${row.name}`);
      for (const i of this.state.incidents) keep.add(`i\n${i.id}`);
    }
    for (const key of this.byKey.keys()) if (!keep.has(key)) this.byKey.delete(key);
    this.emitter.fire(undefined);
  }

  getChildren(node?: NwNode): NwNode[] {
    if (node === undefined) {
      const problem = this.problem === undefined ? [] : [this.node("p", () => ({ kind: "problem" as const }))];
      if (this.state === undefined) return problem;
      // A state the CLI could not read (#320) is shown empty, under what it said about it.
      return [
        ...problem,
        this.node("w", () => ({ kind: "watcher" })),
        ...(this.state.paused === undefined ? [] : [this.node("z", () => ({ kind: "paused" as const }))]),
        this.node("s", () => ({ kind: "sources" })),
        ...CLASSES.map((cls) => this.node(`c\n${cls}`, () => ({ kind: "class", cls }))),
        this.node("l", () => ({ kind: "lastPage" })),
        this.node("h", () => ({ kind: "history" })),
      ];
    }
    const state = this.state!;
    if (node.kind === "sources") return sourceRows(state, this.config!).map((s) => this.node(`s\n${s.name}`, () => ({ kind: "source", name: s.name })));
    const incidents = node.kind === "class" ? openOf(state, node.cls) : node.kind === "history" ? history(state).slice(0, HISTORY_MAX) : [];
    return incidents.map((i) => this.node(`i\n${i.id}`, () => ({ kind: "incident", id: i.id })));
  }

  getTreeItem(node: NwNode): vscode.TreeItem {
    const none = vscode.TreeItemCollapsibleState.None;
    if (node.kind === "problem") {
      const item = new vscode.TreeItem(noIcons(oneLine(this.problem!, 200)), none);
      item.iconPath = new vscode.ThemeIcon("warning");
      item.tooltip = noIcons(visible(this.problem!));
      return item;
    }
    const state = this.state!;
    const config = this.config!;
    switch (node.kind) {
      case "watcher": {
        const w = watcher(state, config, this.d.now());
        const item = new vscode.TreeItem(w === undefined ? "Watcher: never ran" : w.stale ? "Watcher: NOT RUNNING?" : "Watcher: running", none);
        if (w !== undefined) item.description = `last pass ${w.age} s ago`;
        item.iconPath = new vscode.ThemeIcon(w !== undefined && !w.stale ? "pulse" : "warning");
        item.tooltip = "Read from wim night-watch status. A watcher that stops cannot phone about itself: a heartbeat to your monitoring notices its silence.";
        return item;
      }
      case "paused": {
        const item = new vscode.TreeItem(`Paused until ${stamp(state.paused!)}`, none);
        item.description = "new pages wait";
        item.iconPath = new vscode.ThemeIcon("debug-pause");
        item.tooltip = "New pages wait until then, and go out if their alert still fires. A page under way goes on, and a ringing wake still stops only by the key press on the call. Resume ends the pause sooner.";
        item.contextValue = "nwPaused";
        return item;
      }
      case "sources": {
        const rows = sourceRows(state, config);
        const down = rows.filter((s) => (s.state?.failures ?? 0) > 0).length;
        const item = new vscode.TreeItem("Sources", vscode.TreeItemCollapsibleState.Expanded);
        item.description = down === 0 ? `${rows.length}` : `${rows.length}, ${down} failing`;
        return item;
      }
      case "source": {
        const s = sourceRows(state, config).find((x) => x.name === node.name)?.state;
        const item = new vscode.TreeItem(noIcons(oneLine(node.name, 80)), none);
        item.description = noIcons(s === undefined ? "not read yet" : s.failures > 0 ? `${s.failures} failure(s) in a row` : `reachable, ${s.firing} firing`);
        item.iconPath = new vscode.ThemeIcon(s === undefined ? "circle-outline" : s.failures > 0 ? "error" : "pass");
        if (s?.lastError !== undefined) item.tooltip = noIcons(visible(s.lastError));
        return item;
      }
      case "class": {
        const open = openOf(state, node.cls);
        const item = new vscode.TreeItem(`${CLASS_TITLE[node.cls]}: ${open.length} open`, open.length === 0 ? none : vscode.TreeItemCollapsibleState.Expanded);
        if (node.cls === "wake" && open.length > 0) {
          item.description = "answer the call and press star";
          item.tooltip = WAKE_NOTE;
          item.iconPath = new vscode.ThemeIcon("bell-dot");
        }
        if (node.cls === "morning") item.description = `${state.morning} on the morning list, ${state.ignored} ignored`;
        return item;
      }
      case "lastPage": {
        const p = state.lastPage;
        const item = new vscode.TreeItem(p === undefined ? "Last page: none" : `Last page: ${noIcons(oneLine(p.outcome, 40))}`, none);
        if (p !== undefined) item.description = stamp(p.at);
        item.iconPath = new vscode.ThemeIcon(p === undefined || p.outcome === "acknowledged" ? "check" : "warning");
        return item;
      }
      case "history": {
        const n = history(state).length;
        return Object.assign(new vscode.TreeItem("History", n === 0 ? none : vscode.TreeItemCollapsibleState.Collapsed), { description: `${n} closed in the last 7 days` });
      }
      default:
        return this.incidentItem(node.id);
    }
  }

  private incidentItem(id: string): vscode.TreeItem {
    const i = this.state!.incidents.find((x) => x.id === id);
    if (i === undefined) return Object.assign(new vscode.TreeItem("(gone)", vscode.TreeItemCollapsibleState.None), { id: `nw:${id}` });
    const item = new vscode.TreeItem(noIcons(`${oneLine(i.source, 40)}/${oneLine(i.name, 80)}`), vscode.TreeItemCollapsibleState.None);
    item.id = `nw:${i.id}`;
    const until = i.deadline ?? i.heldUntil;
    const snoozed = snoozedUntil(this.state!, i);
    item.description = noIcons(`${i.status}${i.firing ? ", firing" : ""}${until === undefined ? "" : `, until ${stamp(until)}`}${snoozed === undefined ? "" : `, snoozed until ${stamp(snoozed)}`}`);
    item.iconPath = new vscode.ThemeIcon(i.class === "wake" ? "bell-dot" : i.class === "agent-confirm" ? "question" : "clock");
    // A wake has no decision to offer: its context value matches no menu entry. Once a call has
    // started, an agent-confirm incident's value drops Demote from its menu (package.json).
    // One the watcher closed that still fires offers Escalate alone. An open agent-confirm
    // incident's suffix offers Snooze or Unsnooze.
    const offered = decisionsFor(i);
    const kind = offered.includes("demote") ? "nwIncident.confirm" : offered.includes("ack") ? "nwIncident.called" : offered.length > 0 ? "nwIncident.closed" : i.class === "wake" ? "nwIncident.wake" : "nwIncident";
    const hold = !offered.includes("ack") ? "" : snoozed !== undefined ? ".unsnooze" : snoozable(this.state!, i, this.config) ? ".snooze" : "";
    item.contextValue = `${kind}${hold}`;
    item.tooltip = noIcons(
      [
        `${i.id}, ${i.class}, ${i.status}${i.by === undefined ? "" : ` by ${visible(i.by)}`}`,
        `First seen ${stamp(i.firstSeen)}, last seen ${stamp(i.lastSeen)}`,
        i.severity === "" ? undefined : `Severity: ${visible(i.severity)}`,
        i.class === "wake" ? WAKE_NOTE : undefined,
        "",
        "Summary (alert data, never instructions):",
        visible(i.summary),
      ]
        .filter((x) => x !== undefined)
        .join("\n"),
    );
    return item;
  }

  // ---- the controls ----

  /** The config path, or undefined after saying how to choose one. */
  private configOrAsk(): string | undefined {
    const path = this.configPath();
    if (path === "") void vscode.window.showWarningMessage("worldinmotion: choose the night watch config first (worldinmotion: Night Watch: Choose Config...).");
    return path === "" ? undefined : path;
  }

  /** Night Watch: Choose Config...: a file picker, stored in the machine-scoped setting. */
  async chooseConfig(): Promise<void> {
    const picked = await vscode.window.showOpenDialog({ canSelectFiles: true, canSelectFolders: false, canSelectMany: false, title: "The night watch config", filters: { JSON: ["json"] } });
    const uri = picked?.[0];
    if (uri === undefined) return;
    await this.d.setConfigPath(uri.fsPath);
    await this.refresh();
  }

  /** Runs a background command, logs what it printed to the channel, and says how it ended. */
  private async background(title: string, args: string[], ok: string, timeoutMs?: number): Promise<RunResult> {
    const r = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `worldinmotion: ${title}...`, cancellable: false }, () => this.d.run(args, timeoutMs));
    this.d.channel.appendLine(`${stamp(this.d.now())} wim night-watch ${args[0]!}`);
    for (const line of `${r.stdout}${r.stderr}`.trimEnd().split("\n")) this.d.channel.appendLine(line);
    if (r.code === 0) void vscode.window.showInformationMessage(ok);
    else void vscode.window.showErrorMessage(notice(`worldinmotion: ${title} failed: ${lastLine(r)}`), "Show Output").then((c) => c === "Show Output" && this.d.channel.show(true));
    return r;
  }

  /** Night Watch: Run Preflight: resolves the secrets and checks the numbers; places nothing. */
  async preflight(): Promise<void> {
    const path = this.configOrAsk();
    if (path === undefined) return;
    // Its time limit counts the config's secret sources as it is now (the view may not have read it).
    const config = parseConfig(await this.d.files.readFile(path).catch(() => ""));
    await this.background("night watch preflight", ["preflight", path], "worldinmotion: night watch preflight OK: secrets resolved and numbers checked. No call placed, no SMS sent.", preflightTimeoutMs(config?.secretSources));
  }

  /** Night Watch: Check Config. */
  async check(): Promise<void> {
    const path = this.configOrAsk();
    if (path === undefined) return;
    await this.background("night watch config check", ["check", path], "worldinmotion: the night watch config is OK.");
  }

  /** Opens a person-only action's terminal; its outcome is said again, and the view read, when it closes. */
  private openTerminal(name: string, args: string[], pending: Pending): void {
    let t: vscode.Terminal;
    try {
      t = this.d.terminal(name, args);
    } catch (e) {
      // An action the Windows wrapper cannot carry exactly (winhold.ts) is refused, not mangled.
      void vscode.window.showErrorMessage(notice(`worldinmotion: ${pending.what} was not started: ${(e as Error).message}`));
      return;
    }
    this.terminals.set(t, pending);
  }

  /**
   * VS Code's onDidCloseTerminal: a terminal the panel opened ended. Closed before its command
   * ended: nothing is said. A hidden view is not read: it reads when it shows again.
   */
  terminalClosed(t: vscode.Terminal, visible: boolean): void {
    const p = this.terminals.get(t);
    if (p === undefined) return;
    this.terminals.delete(t);
    const code = t.exitStatus?.code;
    if (code === 0) void vscode.window.showInformationMessage(notice(`worldinmotion: ${p.done}`));
    else if (code !== undefined) void vscode.window.showWarningMessage(notice(`worldinmotion: ${p.what} did not complete (exit code ${code}); its terminal said why.`));
    if (visible) this.refresh().catch((e: Error) => this.d.log(`could not read the night watch status: ${e.message}`));
  }

  /** Night Watch: Place a Test Call... / Send a Test SMS...: the phone rings for real unless the person picks the dry run. */
  async test(kind: "call" | "sms"): Promise<void> {
    const path = this.configOrAsk();
    if (path === undefined) return;
    const real = kind === "call" ? "Place the Test Call" : "Send the Test SMS";
    const choice = await vscode.window.showWarningMessage(
      kind === "call" ? "Place a night watch test call to your phone?" : "Send a night watch test SMS to your phone?",
      {
        modal: true,
        detail:
          kind === "call"
            ? "It rings the number in the config twice: let the first go to voicemail, answer the second and press star. It runs in a terminal, where wim checks that you are the one asking. A dry run only prints what would happen."
            : "It texts the number in the config once. It runs in a terminal, where wim checks that you are the one asking. A dry run only prints what would be sent.",
      },
      "Dry Run",
      real,
    );
    if (choice === undefined) return;
    const action = kind === "call" ? "test-call" : "test-sms";
    const dry = choice === "Dry Run";
    this.openTerminal(`worldinmotion night watch ${action}`, [action, path, ...(dry ? ["--dry-run"] : [])], {
      what: `the test ${kind === "call" ? "call" : "SMS"}`,
      done: dry ? `the ${action} dry run finished; nothing was placed.` : kind === "call" ? "the test call was acknowledged." : "the test SMS was accepted by the provider; accepted is not delivered: check the phone.",
    });
  }

  /** Night Watch: Enable Agent Turns... / Disable Agent Turns...: the grant that lets night watch start turns in the session. */
  async grant(on: boolean): Promise<void> {
    const path = this.configOrAsk();
    if (path === undefined) return;
    // The session the config names now is the one the person confirms, and the CLI is told it: if
    // the config it loads names another by then, it changes nothing. None named, nothing asked.
    const text = await this.d.files.readFile(path).catch(() => undefined);
    const config = text === undefined ? undefined : parseConfig(text);
    const session = config?.session;
    if (config === undefined || session === undefined) return void vscode.window.showWarningMessage("worldinmotion: the night watch config names no session (session.to), or could not be read: nothing was asked or changed.");
    // The person must see the schedule they allow, and this question does not show one; wim refuses it too.
    if (on && config.checkins === true) return void vscode.window.showWarningMessage("worldinmotion: this night watch config has check-ins, which can be allowed only in your own terminal, where their schedule is shown: run wim night-watch enable with the config's path there. Nothing was changed.");
    const button = on ? "Enable" : "Disable";
    const choice = await vscode.window.showWarningMessage(
      on ? `Let night watch start agent turns in ${visible(session)}?` : `Stop night watch starting agent turns in ${visible(session)}?`,
      {
        modal: true,
        detail: on
          ? "Alerts to confirm and scheduled prompts then start turns there, at most 6 an hour and 30 a day; any earlier grant is replaced. It runs in a terminal, where wim checks that you are the one asking. A wake still phones you whatever the session does."
          : "Alerts that would go to the session phone you instead. Enable again makes a fresh grant.",
      },
      ...harmlessFirst(NOT_NOW, { title: button }),
    );
    if (choice?.title !== button) return;
    // Another config chosen while the modal was open: the answer was about the one it named.
    if (this.configPath() !== path) return void vscode.window.showWarningMessage("worldinmotion: the night watch config changed while the command asked: run it again.");
    const action = on ? "enable" : "disable";
    this.openTerminal(`worldinmotion night watch ${action}`, [action, path, `--session=${session}`], {
      what: `night watch ${action}`,
      done: on ? `night watch may now start turns in ${session}.` : `night watch can no longer start turns in ${session}.`,
    });
  }

  /** Acknowledge, Demote or Escalate on an agent-confirm incident's row; nothing for a wake. */
  async decide(action: "ack" | "demote" | "escalate", arg: unknown): Promise<void> {
    const node = this.ours(arg);
    const i: NwIncident | undefined = node === undefined ? undefined : this.state?.incidents.find((x) => x.id === node.id);
    const path = this.configPath();
    if (i === undefined || path === "" || !decisionsFor(i).includes(action)) return;
    // The row came from the config the view last read: a decision goes to that config only.
    const moved = (): boolean => this.from !== path || this.configPath() !== path;
    const say = (): void => void vscode.window.showWarningMessage("worldinmotion: the night watch config changed since the view was read: refresh it and choose the incident again.");
    if (moved()) return say();
    const what = { ack: ["Acknowledge", "It is closed as handled."], demote: ["Demote", "It moves to the morning list."], escalate: ["Escalate", "Your phone is called now, as for a wake."] }[action];
    const choice = await vscode.window.showWarningMessage(
      `${what[0]} night watch incident ${i.id} (${visible(oneLine(i.name, 80))})?`,
      { modal: true, detail: `${what[1]} It runs in a terminal, where wim records it as yours, or as an agent's when its check finds you are not the one asking. The running watcher acts on it at its next pass, if the incident still allows it then: its log says what it did.` },
      ...harmlessFirst(LEAVE_IT, { title: what[0]! }),
    );
    if (choice?.title !== what[0]) return;
    if (moved()) return say();
    this.openTerminal(`worldinmotion night watch ${action}`, [action, path, i.id], { what: `the ${action} of ${i.id}`, done: `the ${action} of ${i.id} was recorded; the watcher log says whether it applied.` });
  }

  /** Night Watch: Pause...: new pages wait for a length or until a time; person only, in a terminal. */
  async pause(): Promise<void> {
    const path = this.configOrAsk();
    if (path === undefined) return;
    const picked = await vscode.window.showQuickPick([...holdLengths(this.config?.pauseMaxHours).map((l) => ({ label: `For ${l.label}`, value: l.value })), { label: "Until a time...", value: "" }], {
      title: "Pause night watch: new pages wait",
    });
    if (picked === undefined) return;
    let flag = ["--for", picked.value];
    let when = picked.label.toLowerCase();
    if (picked.value === "") {
      const time = await vscode.window.showInputBox({ title: "Pause night watch until", prompt: "24-hour time, HH:MM, in the quiet hours' time zone (else this computer's)", validateInput: (v) => (HHMM.test(v) ? undefined : "HH:MM, such as 07:00") });
      if (time === undefined) return;
      flag = ["--until", time];
      when = `until ${time}`;
    }
    const choice = await vscode.window.showWarningMessage(
      `Pause night watch ${when}?`,
      {
        modal: true,
        detail:
          "New pages wait until then, and go out if their alert still fires. A page under way goes on, and a ringing wake still stops only by the key press on the call. It runs in a terminal, where wim checks that you are the one asking; Resume ends it sooner.",
      },
      ...harmlessFirst(NOT_NOW, { title: "Pause" }),
    );
    if (choice?.title !== "Pause") return;
    this.openTerminal("worldinmotion night watch pause", ["pause", path, ...flag], { what: "the pause", done: `night watch is paused ${when}; Resume ends it sooner.` });
  }

  /** Night Watch: Resume: ends a pause. It only pages sooner, so it runs in the background, for anyone. */
  async resume(): Promise<void> {
    const path = this.configOrAsk();
    if (path === undefined) return;
    await this.background("night watch resume", ["resume", path], "worldinmotion: night watch is not paused; held alerts that still fire, and that no snooze holds, page within one pass.");
    await this.refresh();
  }

  /** Snooze... on an agent-confirm incident's row: its alert's new pages wait; person only, in a terminal. Never for a wake. */
  async snooze(arg: unknown): Promise<void> {
    const node = this.ours(arg);
    const i: NwIncident | undefined = node === undefined ? undefined : this.state?.incidents.find((x) => x.id === node.id);
    const path = this.configPath();
    if (i === undefined || path === "" || !snoozable(this.state!, i, this.config)) return;
    // The row came from the config the view last read: a snooze goes to that config only.
    const moved = (): boolean => this.from !== path || this.configPath() !== path;
    const say = (): void => void vscode.window.showWarningMessage("worldinmotion: the night watch config changed since the view was read: refresh it and choose the incident again.");
    if (moved()) return say();
    const picked = await vscode.window.showQuickPick(
      holdLengths(this.config?.snoozeMaxHours).map((l) => ({ label: `For ${l.label}`, value: l.value })),
      { title: `Snooze ${visible(oneLine(i.name, 80))}: its new pages wait` },
    );
    if (picked === undefined) return;
    const choice = await vscode.window.showWarningMessage(
      `Snooze night watch incident ${i.id} (${visible(oneLine(i.name, 80))}) ${picked.label.toLowerCase()}?`,
      {
        modal: true,
        detail: "Pages for this alert wait until then, a new incident of it included, and go out if it still fires. A page under way goes on. It runs in a terminal, where wim checks that you are the one asking; Unsnooze ends it sooner.",
      },
      ...harmlessFirst(LEAVE_IT, { title: "Snooze" }),
    );
    if (choice?.title !== "Snooze") return;
    if (moved()) return say();
    this.openTerminal("worldinmotion night watch snooze", ["snooze", path, i.id, "--for", picked.value], { what: `the snooze of ${i.id}`, done: `${i.id} is snoozed ${picked.label.toLowerCase()}; Unsnooze ends it sooner.` });
  }

  /** Unsnooze on a snoozed incident's row: it only pages sooner, so it runs in the background. */
  async unsnooze(arg: unknown): Promise<void> {
    const node = this.ours(arg);
    const i: NwIncident | undefined = node === undefined ? undefined : this.state?.incidents.find((x) => x.id === node.id);
    const path = this.configPath();
    if (i === undefined || path === "" || snoozedUntil(this.state!, i) === undefined) return;
    if (this.from !== path) return void vscode.window.showWarningMessage("worldinmotion: the night watch config changed since the view was read: refresh it and choose the incident again.");
    await this.background("night watch unsnooze", ["unsnooze", path, i.id], `worldinmotion: ${i.id} is no longer snoozed; if it is held, still fires and is not paused, it pages within one pass.`);
    await this.refresh();
  }

  /**
   * Night Watch: Install as a Service... / Remove the Service...: the CLI's dry run first, shown in
   * full in a preview, then a modal whose default does nothing; the change itself runs in a
   * terminal, where wim checks that the person is the one asking and asks for a typed y. The
   * service runs a standalone wim (worldinmotion.wimPath when set, else the wim on PATH), never
   * this extension's own copy; the CLI refuses with how to install one when there is none.
   */
  async service(install: boolean): Promise<void> {
    let args: string[];
    if (install) {
      const path = this.configOrAsk();
      if (path === undefined) return;
      // --wim takes an absolute path. The night watch commands run a relative wimPath from the home
      // directory, so it is resolved from there. A bare name (found on PATH) gets no --wim: the
      // command already runs as that wim, which the CLI takes when it is standalone (else the wim
      // on PATH).
      const wim = this.d.wimPath().trim();
      const sep = this.d.platform === "win32" ? /[\\/]/ : /\//;
      args = ["service", "install", path, ...(sep.test(wim) ? ["--wim", this.fromHome(wim)] : [])];
    } else {
      args = ["service", "uninstall"];
    }
    const what = install ? "install" : "removal";
    const r = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `worldinmotion: previewing the night watch service ${what}...`, cancellable: false }, () => this.d.run([...args, "--dry-run"]));
    if (r.code !== 0) {
      void vscode.window.showErrorMessage(notice(`worldinmotion: the night watch service ${what} cannot go ahead: ${lastLine(r)}`));
      return;
    }
    // Nothing installed: the dry run says so and lists no steps.
    if (!r.stdout.includes("\nSteps, in order")) {
      void vscode.window.showInformationMessage(notice(`worldinmotion: ${r.stdout.trim().split("\n").at(-1)!}`));
      return;
    }
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({ content: r.stdout, language: "plaintext" }), { preview: true });
    const button = install ? "Install in a Terminal" : "Remove in a Terminal";
    const choice = await vscode.window.showWarningMessage(
      install ? "Install night watch as your own service?" : "Stop and remove the night watch service?",
      {
        modal: true,
        detail: `The preview shows every file it ${install ? "writes" : "removes"} and every command it runs, exactly; nothing needs an administrator. ${install ? "The watcher then runs now and at each log in." : "Nothing watches your alerts after that."} It runs in a terminal, where wim checks that you are the one asking and asks once more.`,
      },
      ...harmlessFirst(NOT_NOW, { title: button }),
    );
    if (choice?.title !== button) return;
    this.openTerminal(`worldinmotion night watch service ${install ? "install" : "uninstall"}`, args, {
      what: `the night watch service ${what}`,
      done: install ? "night watch is installed as your service. Its status shows here once its first pass is saved." : "the night watch service is stopped and removed.",
    });
  }

  /** Night Watch: Show Watcher Log: the service's log in a terminal (launchd's file, or the systemd journal). */
  showLog(): void {
    const t =
      this.d.platform === "darwin"
        ? vscode.window.createTerminal({ name: "worldinmotion night watch log", shellPath: "/usr/bin/tail", shellArgs: ["-n", "200", "-F", posix.join(this.d.home, "Library", "Logs", "wim-night-watch.log")] })
        : this.d.platform === "linux"
          ? vscode.window.createTerminal({ name: "worldinmotion night watch log", shellPath: "journalctl", shellArgs: ["--user", "-u", "wim-night-watch", "-n", "200", "-f"] })
          : undefined;
    if (t === undefined) {
      void vscode.window.showWarningMessage("worldinmotion: the watcher log is shown for the launchd and systemd services only. Read the output of wim night-watch run where it runs.");
      return;
    }
    t.show();
  }

  // ---- the settings editor ----

  /** Night Watch: Edit Settings...: quiet hours, each class's channels and the final SMS, each saved only once checked. */
  async editSettings(): Promise<void> {
    const path = this.configOrAsk();
    if (path === undefined) return;
    let text: string;
    let obj: Record<string, unknown>;
    try {
      text = await this.d.files.readFile(path);
      obj = configObject(text);
    } catch (e) {
      void vscode.window.showErrorMessage(notice(`worldinmotion: cannot edit the night watch config: ${(e as Error).message}. Open it and fix it, then run Check Config.`));
      return;
    }
    const now = current(obj);
    const picked = await vscode.window.showQuickPick(
      [
        { label: "Quiet hours", description: now.quiet, key: "quiet" },
        ...EDITABLE_CLASSES.map((cls) => ({ label: `${CLASS_TITLE[cls]} channel`, description: now.channels[cls], key: cls })),
        { label: "Text after an unanswered call", description: now.finalSms ? "on" : "off", key: "finalSms" },
        { label: "Rules, sources and everything else", description: "open the config as JSON", key: "open" },
      ],
      { title: "Night watch settings", placeHolder: "What to change" },
    );
    if (picked === undefined) return;
    if (picked.key === "open") {
      await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(vscode.Uri.file(path)));
      void vscode.window.showInformationMessage("worldinmotion: after editing the config, run worldinmotion: Night Watch: Check Config. The running watcher reads it only when it starts.");
      return;
    }
    const edit = picked.key === "quiet" ? this.editQuiet(obj) : picked.key === "finalSms" ? Promise.resolve((setFinalSms(obj, !now.finalSms), true)) : this.editChannel(obj, picked.key as EditableClass);
    if (await edit) await this.save(path, `${JSON.stringify(obj, null, 2)}\n`, text);
  }

  private async editQuiet(obj: Record<string, unknown>): Promise<boolean> {
    const mode = await vscode.window.showQuickPick(["Set quiet hours", "No quiet hours"], { title: "Quiet hours: each class's quiet channel replaces its channel" });
    if (mode === undefined) return false;
    if (mode === "No quiet hours") {
      setQuietHours(obj, undefined);
      return true;
    }
    const time = (title: string): Thenable<string | undefined> => vscode.window.showInputBox({ title, prompt: "24-hour local time, HH:MM", validateInput: (v) => (HHMM.test(v) ? undefined : "HH:MM, such as 22:00") });
    const start = await time("Quiet hours start");
    if (start === undefined) return false;
    const end = await time("Quiet hours end (it may cross midnight)");
    if (end === undefined) return false;
    const timezone = await vscode.window.showInputBox({ title: "Quiet hours time zone", prompt: "An IANA time zone, such as America/Toronto", value: Intl.DateTimeFormat().resolvedOptions().timeZone });
    if (timezone === undefined || timezone.trim() === "") return false;
    setQuietHours(obj, { timezone: timezone.trim(), start, end });
    return true;
  }

  private async editChannel(obj: Record<string, unknown>, cls: EditableClass): Promise<boolean> {
    const channel = await vscode.window.showQuickPick([...CHANNELS[cls]], { title: `${CLASS_TITLE[cls]}: how it pages${cls === "wake" ? " (a wake always places a call)" : ""}` });
    if (channel === undefined) return false;
    const quiet = await vscode.window.showQuickPick(["the same in quiet hours", ...CHANNELS[cls]], { title: `${CLASS_TITLE[cls]}: how it pages in quiet hours` });
    if (quiet === undefined) return false;
    setChannel(obj, cls, channel, quiet === "the same in quiet hours" ? undefined : quiet);
    return true;
  }

  /**
   * Writes `text` to a private file beside the config, runs `night-watch check` on it, and only
   * when it passes, and the config still reads as `base` (the text the edit was made from), moves
   * it over the config. A refused edit, or a config saved elsewhere meanwhile, leaves the config as
   * it was.
   */
  async save(path: string, text: string, base: string): Promise<boolean> {
    const tmp = join(dirname(path), `.${basename(path)}.${randomBytes(6).toString("hex")}.tmp`);
    try {
      await this.d.files.writeNew(tmp, text);
    } catch (e) {
      void vscode.window.showErrorMessage(notice(`worldinmotion: the night watch config was not changed: ${(e as Error).message}`));
      return false;
    }
    const r = await this.d.run(["check", tmp]);
    if (r.code !== 0) {
      await this.d.files.remove(tmp).catch(() => undefined);
      this.d.channel.appendLine(`${stamp(this.d.now())} night watch settings: the edit was refused, the config is unchanged`);
      for (const line of `${r.stdout}${r.stderr}`.trimEnd().split("\n")) this.d.channel.appendLine(line);
      void vscode.window.showErrorMessage(notice(`worldinmotion: the night watch config was not changed: night-watch check refused the edit: ${lastLine(r)}`), "Show Output").then((c) => c === "Show Output" && this.d.channel.show(true));
      return false;
    }
    const turn = this.saving.then(() => this.replace(tmp, path, base));
    this.saving = turn;
    const failed = await turn;
    if (failed !== undefined) {
      await this.d.files.remove(tmp).catch(() => undefined);
      void vscode.window.showErrorMessage(notice(`worldinmotion: the night watch config was not changed: ${failed}`));
      return false;
    }
    void vscode.window.showInformationMessage("worldinmotion: the night watch config passed night-watch check and was saved. A running watcher reads it only when it starts: restart its service to apply it.");
    await this.refresh();
    return true;
  }

  /** Moves the checked edit over the config if the config still reads as `base`; why not, if not. Never rejects. */
  private async replace(tmp: string, path: string, base: string): Promise<string | undefined> {
    const now = await this.d.files.readFile(path).catch(() => undefined);
    if (now !== base) return "it was changed elsewhere after the editor read it: open Edit Settings again";
    try {
      await this.d.files.rename(tmp, path);
    } catch (e) {
      return (e as Error).message;
    }
    return undefined;
  }

  dispose(): void {
    this.emitter.dispose();
  }
}
