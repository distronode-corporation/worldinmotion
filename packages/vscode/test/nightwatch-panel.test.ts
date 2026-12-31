// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// The Night Watch view and its controls, against the fake `vscode`: what it shows from a status,
// that a wake is read-only, that person-only actions open a terminal only after a modal the person
// answered, and that the settings editor saves only what `night-watch check` accepted.

import { basename, dirname, join, posix } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { WAKE_NOTE } from "../src/nightwatch/model.ts";
import { CONFIGURED, HISTORY_MAX, NightWatchPanel, writeNewFile, type NewFileOps, type NwNode, type PanelDeps } from "../src/nightwatch/panel.ts";
import { WindowsArgRefused } from "../src/nightwatch/winhold.ts";
import { MAX_SECRET_SOURCES, preflightTimeoutMs, RUN_TIMEOUT_MS, type RunResult } from "../src/nightwatch/run.ts";
import { fake, FakeTerminal, TreeItem, Uri } from "./fake-vscode.ts";
import { flush, NOW as T, rawIncident, stateText } from "./helpers.ts";

const CONFIG = "/home/me/nw.json";
const CONFIG_TEXT = JSON.stringify({ v: 1, tickSeconds: 5, sources: [{ name: "prom" }, { name: "am" }], session: { to: "oncall@laptop" }, classes: { wake: { channel: "both" } } }, null, 2);

type World = {
  panel: NightWatchPanel;
  deps: PanelDeps;
  runs: string[][];
  /** Each run's time limit, as the panel asked (undefined: the default). */
  timeouts: (number | undefined)[];
  results: RunResult[];
  files: Map<string, string>;
  channel: string[];
  terminals: { name: string; args: string[]; t: FakeTerminal }[];
  logs: string[];
  failWrite?: boolean;
  failRename?: boolean;
  failRemove?: boolean;
};

function world(over: { configPath?: string; platform?: NodeJS.Platform; status?: string; home?: string; wimPath?: string } = {}): World {
  const w = { runs: [] as string[][], timeouts: [] as (number | undefined)[], results: [] as RunResult[], files: new Map([[CONFIG, CONFIG_TEXT]]), channel: [] as string[], terminals: [] as World["terminals"], logs: [] as string[] } as World;
  let path = over.configPath ?? CONFIG;
  w.deps = {
    configPath: () => path,
    setConfigPath: (p) => ((path = p), Promise.resolve()),
    run: (args, timeoutMs) => {
      w.runs.push(args);
      w.timeouts.push(timeoutMs);
      // A status answers with the state unless a test queued another result.
      return Promise.resolve(w.results.shift() ?? (args[0] === "status" ? { code: 0, stdout: over.status ?? stateText(), stderr: "" } : { code: 0, stdout: "ok\n", stderr: "" }));
    },
    terminal: (name, args) => {
      const t = new FakeTerminal({ name, shellPath: "wim", shellArgs: args, env: {}, cwd: "/" });
      w.terminals.push({ name, args, t });
      return t as never;
    },
    files: {
      readFile: (p) => (w.files.has(p) ? Promise.resolve(w.files.get(p)!) : Promise.reject(Object.assign(new Error("gone"), { code: "ENOENT" }))),
      writeNew: (p, text) => (w.failWrite === true ? Promise.reject(new Error("EACCES")) : (w.files.set(p, text), Promise.resolve())),
      rename: (from, to) => (w.failRename === true ? Promise.reject(new Error("EXDEV")) : (w.files.set(to, w.files.get(from)!), w.files.delete(from), Promise.resolve())),
      remove: (p) => (w.failRemove === true ? Promise.reject(new Error("EBUSY")) : (w.files.delete(p), Promise.resolve())),
    },
    channel: { appendLine: (l) => w.channel.push(l), show: () => (fake.state.outputShown += 1) },
    now: () => T,
    wimPath: () => over.wimPath ?? "",
    platform: over.platform ?? "linux",
    home: over.home ?? "/home/me",
    log: (l) => w.logs.push(l),
  };
  w.panel = new NightWatchPanel(w.deps);
  return w;
}

const labels = (p: NightWatchPanel, nodes: NwNode[]): string[] => nodes.map((n) => String(p.getTreeItem(n).label));
const find = (p: NightWatchPanel, kind: NwNode["kind"]): NwNode => p.getChildren().find((n) => n.kind === kind)!;
const incidentNode = (p: NightWatchPanel, cls: "wake" | "agent-confirm" | "morning", index = 0): NwNode => p.getChildren(p.getChildren().find((n) => n.kind === "class" && n.cls === cls))[index]!;

const BUSY = stateText({
  incidents: {
    w: rawIncident("aaaaaaaaaa", { class: "wake", status: "paging", summary: "disk full $(alert) [x](command:evil)" }),
    c: rawIncident("bbbbbbbbbb", { deadline: T + 600_000 }),
    m: rawIncident("cccccccccc", { class: "morning", status: "listed", severity: "" }),
    h: rawIncident("dddddddddd", { status: "acked", firing: false, by: "person" }),
  },
  sources: { prom: { failures: 0, firing: 3 }, am: { failures: 2, firing: 0, lastError: "connection refused" } },
  morning: [{}],
  ignored: 4,
  lastPage: { at: T - 60_000, outcome: "unacknowledged" },
});

beforeEach(() => fake.reset());

describe("the status view", () => {
  it("shows nothing and sets the welcome context when no config is chosen", async () => {
    const w = world({ configPath: "" });
    await w.panel.refresh();
    expect(fake.state.context.get(CONFIGURED)).toBe(false);
    expect(w.panel.getChildren()).toEqual([]);
    expect(w.runs).toEqual([]);
  });

  it("reads the status with the config, and shows the watcher, sources, incidents by class, the last page and the history", async () => {
    const w = world({ status: BUSY });
    await w.panel.refresh();
    expect(fake.state.context.get(CONFIGURED)).toBe(true);
    expect(w.runs).toEqual([["status", CONFIG, "--json"]]);
    const p = w.panel;
    expect(labels(p, p.getChildren())).toEqual(["Watcher: running", "Sources", "Wake: 1 open", "Agent confirm: 1 open", "Morning: 1 open", "Last page: unacknowledged", "History"]);
    expect(p.getTreeItem(find(p, "watcher")).description).toBe("last pass 0 s ago");
    const sources = p.getChildren(find(p, "sources"));
    expect(p.getTreeItem(find(p, "sources")).description).toBe("2, 1 failing");
    expect(sources.map((n) => [p.getTreeItem(n).label, p.getTreeItem(n).description, p.getTreeItem(n).tooltip])).toEqual([
      ["prom", "reachable, 3 firing", undefined],
      ["am", "2 failure(s) in a row", "connection refused"],
    ]);
    // The morning row says the list's length and the ignored count.
    expect(p.getTreeItem(p.getChildren()[4]!).description).toBe("1 on the morning list, 4 ignored");
    const last = p.getTreeItem(find(p, "lastPage"));
    expect((last.iconPath as { id: string }).id).toBe("warning");
    const hist = p.getChildren(find(p, "history"));
    expect(labels(p, hist)).toEqual(["prom/Alertdddddddddd"]);
    expect(p.getTreeItem(find(p, "history")).description).toBe("1 closed in the last 7 days");
    // An incident row: where it is in its handling, and its deadline.
    const confirm = p.getTreeItem(incidentNode(p, "agent-confirm"));
    expect(confirm.description).toMatch(/^confirming, firing, until \d{4}-/);
    expect(confirm.contextValue).toBe("nwIncident.confirm.snooze");
    expect(p.getTreeItem(hist[0]!).tooltip).toContain("acked by person");
    expect(p.getTreeItem(incidentNode(p, "morning")).contextValue).toBe("nwIncident");
  });

  it("shows a wake read-only: no decision in its menu, and the star press said wherever it shows", async () => {
    const w = world({ status: BUSY });
    await w.panel.refresh();
    const p = w.panel;
    const group = p.getTreeItem(p.getChildren()[2]!);
    expect([group.description, group.tooltip]).toEqual(["answer the call and press star", WAKE_NOTE]);
    const wake = p.getTreeItem(incidentNode(p, "wake"));
    // No menu entry matches this context value (package.json offers decisions on nwIncident.confirm only).
    expect(wake.contextValue).toBe("nwIncident.wake");
    expect(wake.tooltip).toContain(WAKE_NOTE);
    // Alert text cannot draw an icon in the tooltip.
    expect(wake.tooltip).toContain("$ (alert)");
    // Asked anyway (another extension, a stale node): nothing is opened.
    for (const action of ["ack", "demote", "escalate"] as const) await w.panel.decide(action, incidentNode(p, "wake"));
    expect([fake.state.messages, w.terminals]).toEqual([[], []]);
  });

  it("marks a stopped watcher, one that never ran, an empty history and no page yet", async () => {
    const w = world({ status: stateText({ heartbeat: T - 3_600_000 }) });
    await w.panel.refresh();
    const p = w.panel;
    expect([p.getTreeItem(find(p, "watcher")).label, (p.getTreeItem(find(p, "watcher")).iconPath as { id: string }).id]).toEqual(["Watcher: NOT RUNNING?", "warning"]);
    expect(p.getTreeItem(find(p, "lastPage")).label).toBe("Last page: none");
    expect(p.getTreeItem(find(p, "history")).collapsibleState).toBe(0);
    expect(p.getTreeItem(find(p, "sources")).description).toBe("2");
    // A class with nothing open does not expand, and a wake row says nothing of the star press.
    const classes = p.getChildren().filter((n) => n.kind === "class").map((n) => p.getTreeItem(n));
    expect(classes.map((c) => [c.label, c.collapsibleState, c.tooltip])).toEqual([
      ["Wake: 0 open", 0, undefined],
      ["Agent confirm: 0 open", 0, undefined],
      ["Morning: 0 open", 0, undefined],
    ]);
    expect(p.getChildren(find(p, "sources")).map((n) => p.getTreeItem(n).description)).toEqual(["not read yet", "not read yet"]);
    // A source only an earlier state named, read again without it: not read yet.
    const old = world({ status: stateText({ sources: { old: { failures: 0, firing: 0 } } }) });
    await old.panel.refresh();
    const oldNode = old.panel.getChildren(find(old.panel, "sources"))[2]!;
    old.results.push({ code: 0, stdout: stateText(), stderr: "" });
    await old.panel.refresh();
    expect(old.panel.getTreeItem(oldNode).description).toBe("not read yet");
    // A row with no children of its own.
    expect(p.getChildren(find(p, "watcher"))).toEqual([]);
    const never = world({ status: stateText({ heartbeat: 0, lastPage: { at: T, outcome: "acknowledged" } }) });
    await never.panel.refresh();
    const watcherItem = never.panel.getTreeItem(find(never.panel, "watcher"));
    expect([watcherItem.label, watcherItem.description]).toEqual(["Watcher: never ran", undefined]);
    expect((never.panel.getTreeItem(find(never.panel, "lastPage")).iconPath as { id: string }).id).toBe("check");
  });

  it("lists at most HISTORY_MAX closed incidents", async () => {
    const incidents = Object.fromEntries(Array.from({ length: HISTORY_MAX + 5 }, (_, i) => [String(i), rawIncident(String(i).padStart(10, "0"), { status: "acked", firing: false, lastSeen: T - i })]));
    const w = world({ status: stateText({ incidents }) });
    await w.panel.refresh();
    expect(w.panel.getChildren(find(w.panel, "history")).length).toBe(HISTORY_MAX);
  });

  it("says why there is nothing to show: an unreadable or broken config, a refused status, an unreadable state", async () => {
    const missing = world({ configPath: "/nope.json" });
    await missing.panel.refresh();
    expect(labels(missing.panel, missing.panel.getChildren())).toEqual(["Cannot read the config /nope.json: ENOENT"]);
    expect(missing.runs).toEqual([]);

    const broken = world();
    broken.files.set(CONFIG, "[]");
    await broken.panel.refresh();
    expect(broken.panel.getChildren().map((n) => broken.panel.getTreeItem(n).tooltip)).toEqual([`The config ${CONFIG} is not a JSON object: run worldinmotion: Night Watch: Check Config.`]);

    const refused = world();
    refused.results.push({ code: 2, stdout: "", stderr: "wim night-watch: the state directory /x is refused: its mode is 755: run chmod 700 on it\n" });
    await refused.panel.refresh();
    expect(labels(refused.panel, refused.panel.getChildren())[0]).toContain("its mode is 755");

    const newer = world({ status: '{"v":2}' });
    await newer.panel.refresh();
    expect(labels(newer.panel, newer.panel.getChildren())[0]).toContain("no state this extension reads");

    // A read error without a code says its message.
    const odd = world();
    odd.deps.files.readFile = () => Promise.reject(new Error("weird"));
    await odd.panel.refresh();
    expect(labels(odd.panel, odd.panel.getChildren())).toEqual([`Cannot read the config ${CONFIG}: weird`]);
  });

  it("shows an incident that went between reads as gone, and accepts only nodes it issued", async () => {
    const w = world({ status: BUSY });
    await w.panel.refresh();
    const node = incidentNode(w.panel, "agent-confirm");
    w.results.push({ code: 0, stdout: stateText(), stderr: "" });
    await w.panel.refresh();
    expect(w.panel.getTreeItem(node).label).toBe("(gone)");
    expect(w.panel.ours(node)).toBe(node);
    expect(w.panel.ours({ kind: "incident", id: "bbbbbbbbbb" })).toBeUndefined();
    expect(w.panel.ours(null)).toBeUndefined();
    expect(w.panel.ours("bbbbbbbbbb")).toBeUndefined();
    expect(w.panel.ours(find(w.panel, "watcher"))).toBeUndefined();
    // Deciding on a gone incident opens nothing.
    await w.panel.decide("ack", node);
    expect(w.terminals).toEqual([]);
    // Nor on one still there once the config setting was cleared.
    w.results.push({ code: 0, stdout: BUSY, stderr: "" });
    await w.panel.refresh();
    w.deps.configPath = () => "";
    await w.panel.decide("ack", node);
    expect([w.terminals, fake.state.messages]).toEqual([[], []]);
  });
});

describe("choosing the config", () => {
  it("stores the picked file and reads its status; a cancelled pick changes nothing", async () => {
    const w = world({ configPath: "" });
    fake.state.openDialogAnswers.push(undefined, [Uri.file(CONFIG)]);
    await w.panel.chooseConfig();
    expect(w.deps.configPath()).toBe("");
    await w.panel.chooseConfig();
    expect(w.deps.configPath()).toBe(CONFIG);
    expect(w.runs).toEqual([["status", CONFIG, "--json"]]);
  });

  it("asks for a config before any control runs", async () => {
    const w = world({ configPath: "" });
    await w.panel.preflight();
    await w.panel.check();
    await w.panel.test("call");
    await w.panel.grant(true);
    await w.panel.editSettings();
    expect(fake.state.messages.map((m) => m.message)).toEqual(Array(5).fill("worldinmotion: choose the night watch config first (worldinmotion: Night Watch: Choose Config...)."));
    expect([w.runs, w.terminals]).toEqual([[], []]);
    // A decision without a config does nothing at all.
    await w.panel.decide("ack", {});
    expect(fake.state.messages.length).toBe(5);
  });
});

describe("preflight and check", () => {
  it("run in the background, log what they printed and say the outcome", async () => {
    const w = world();
    await w.panel.preflight();
    expect(w.runs).toEqual([["preflight", CONFIG]]);
    expect(fake.state.progress.length).toBe(1);
    expect(w.channel.slice(1)).toEqual(["ok"]);
    expect(fake.state.messages.at(-1)!.message).toContain("preflight OK");
    w.results.push({ code: 2, stdout: "a line\n", stderr: "wim night-watch: the config is refused:\n  rules[0].match: bad\n" });
    fake.state.messageAnswers.push("Show Output");
    await w.panel.check();
    await flush();
    expect(w.runs.at(-1)).toEqual(["check", CONFIG]);
    expect(fake.state.messages.at(-1)).toMatchObject({ level: "error", message: "worldinmotion: night watch config check failed: rules[0].match: bad", items: ["Show Output"] });
    expect(fake.state.outputShown).toBe(1);
    expect(w.channel).toContain("  rules[0].match: bad");
    // Dismissed: the output is not shown.
    w.results.push({ code: 1, stdout: "", stderr: "PREFLIGHT FAIL\n" });
    await w.panel.preflight();
    await flush();
    expect(fake.state.outputShown).toBe(1);
    w.results.push({ code: 0, stdout: "config OK\n", stderr: "" });
    await w.panel.check();
    expect(fake.state.messages.at(-1)!.message).toBe("worldinmotion: the night watch config is OK.");
  });

  it("give preflight a time limit from the config's secret sources as it is now; check keeps the default", async () => {
    const w = world();
    // No secret source to wait on: the default limit.
    await w.panel.preflight();
    await w.panel.check();
    expect(w.timeouts).toEqual([RUN_TIMEOUT_MS, undefined]);
    // Two gcloud sources: each of the four secrets may wait on both.
    w.files.set(CONFIG, JSON.stringify({ secrets: [{ source: "gsm", project: "a" }, { source: "gsm", project: "b" }] }));
    await w.panel.preflight();
    expect(w.timeouts.at(-1)).toBe(preflightTimeoutMs(["gsm", "gsm"]));
    // A config that cannot be read now: the most the schema allows.
    w.files.delete(CONFIG);
    await w.panel.preflight();
    expect(w.timeouts.at(-1)).toBe(preflightTimeoutMs(Array<string>(MAX_SECRET_SOURCES).fill("gsm")));
    w.files.set(CONFIG, "not json");
    await w.panel.preflight();
    expect(w.timeouts.at(-1)).toBe(preflightTimeoutMs(undefined));
  });
});

describe("person-only actions", () => {
  it("place a test call only after the modal, in a terminal; dismissed, nothing runs", async () => {
    const w = world();
    await w.panel.refresh();
    await w.panel.test("call");
    expect(fake.state.messages[0]).toMatchObject({ level: "warning", options: { modal: true }, items: ["Dry Run", "Place the Test Call"] });
    expect(w.terminals).toEqual([]);
    fake.state.messageAnswers.push("Place the Test Call");
    await w.panel.test("call");
    expect(w.terminals.map((t) => [t.name, t.args])).toEqual([["worldinmotion night watch test-call", ["test-call", CONFIG]]]);
    fake.state.messageAnswers.push("Dry Run");
    await w.panel.test("sms");
    expect(w.terminals[1]!.args).toEqual(["test-sms", CONFIG, "--dry-run"]);
    expect(fake.state.messages.at(-1)!.items).toEqual(["Dry Run", "Send the Test SMS"]);
    fake.state.messageAnswers.push("Send the Test SMS", "Dry Run");
    await w.panel.test("sms");
    await w.panel.test("call");
    expect(w.terminals.slice(2).map((t) => t.args)).toEqual([["test-sms", CONFIG], ["test-call", CONFIG, "--dry-run"]]);
  });

  it("say the outcome when the terminal closes, and read the status again", async () => {
    const w = world();
    fake.state.messageAnswers.push("Place the Test Call", "Send the Test SMS", "Dry Run", "Dry Run");
    await w.panel.test("call");
    await w.panel.test("sms");
    await w.panel.test("sms");
    await w.panel.test("call");
    const said = async (i: number, code: number | undefined): Promise<string | undefined> => {
      const before = fake.state.messages.length;
      w.terminals[i]!.t.exitStatus = { code };
      w.panel.terminalClosed(w.terminals[i]!.t as never, true);
      await flush();
      return fake.state.messages.length === before ? undefined : fake.state.messages.at(-1)!.message;
    };
    expect(await said(0, 0)).toBe("worldinmotion: the test call was acknowledged.");
    expect(await said(1, 0)).toContain("accepted is not delivered");
    expect(await said(2, 0)).toBe("worldinmotion: the test-sms dry run finished; nothing was placed.");
    expect(await said(3, 1)).toBe("worldinmotion: the test call did not complete (exit code 1); its terminal said why.");
    expect(w.runs.filter((r) => r[0] === "status").length).toBe(4);
    // A terminal the panel did not open, or one already said, is not its business.
    const runs = w.runs.length;
    w.panel.terminalClosed(w.terminals[0]!.t as never, true);
    w.panel.terminalClosed(new FakeTerminal({ name: "x", shellPath: "x", shellArgs: [], env: {}, cwd: "/" }) as never, true);
    expect(w.runs.length).toBe(runs);
  });

  it("say nothing for a terminal closed before its command ended; a failed read is logged", async () => {
    const w = world();
    fake.state.messageAnswers.push("Enable");
    await w.panel.grant(true);
    w.deps.configPath = () => {
      throw new Error("settings gone");
    };
    const before = fake.state.messages.length;
    w.terminals[0]!.t.exitStatus = { code: undefined };
    w.panel.terminalClosed(w.terminals[0]!.t as never, true);
    await flush();
    expect(fake.state.messages.length).toBe(before);
    expect(w.logs).toEqual(["could not read the night watch status: settings gone"]);
  });

  it("installs and removes the service in a terminal, only after its dry run is shown in full and the modal is answered", async () => {
    const preview = (action: string): RunResult => ({ code: 0, stdout: `wim night-watch service ${action} (dry run: nothing is written or changed)\nSteps, in order (no shell; each program by its path):\n1. run /usr/bin/systemctl --user daemon-reload\n`, stderr: "" });
    const w = world({ wimPath: " /usr/lib/node_modules/worldinmotion/wim.mjs " });
    w.results.push(preview("install"), preview("install"), preview("uninstall"));
    fake.state.messageAnswers.push("Not Now", "Install in a Terminal", "Remove in a Terminal");
    await w.panel.service(true);
    // The dry run ran in the background, and its whole text opened as a preview; Not Now did nothing.
    expect(w.runs).toEqual([["service", "install", CONFIG, "--wim", "/usr/lib/node_modules/worldinmotion/wim.mjs", "--dry-run"]]);
    expect(fake.state.shown.at(-1)!.getText()).toBe(preview("install").stdout);
    expect(w.terminals).toEqual([]);
    expect(fake.state.messages[0]!).toMatchObject({ message: "Install night watch as your own service?", items: ["Not Now", "Install in a Terminal", "Cancel"] });
    expect((fake.state.messages[0]!.options as { detail: string }).detail).toMatch(/^The preview shows every file it writes and every command it runs, exactly; nothing needs an administrator\. The watcher then runs now and at each log in\./);
    await w.panel.service(true);
    await w.panel.service(false);
    expect(fake.state.messages[2]!.message).toBe("Stop and remove the night watch service?");
    expect(w.runs.at(-1)).toEqual(["service", "uninstall", "--dry-run"]);
    // The change itself runs without --dry-run, in a terminal: the CLI checks the person there and asks again.
    expect(w.terminals.map((t) => [t.name, t.args])).toEqual([
      ["worldinmotion night watch service install", ["service", "install", CONFIG, "--wim", "/usr/lib/node_modules/worldinmotion/wim.mjs"]],
      ["worldinmotion night watch service uninstall", ["service", "uninstall"]],
    ]);
    for (const [i, done] of [[0, "night watch is installed as your service. Its status shows here once its first pass is saved."], [1, "the night watch service is stopped and removed."]] as const) {
      w.terminals[i]!.t.exitStatus = { code: 0 };
      w.panel.terminalClosed(w.terminals[i]!.t as never, true);
      expect(fake.state.messages.at(-1)!.message).toBe(`worldinmotion: ${done}`);
    }
  });

  it("shows why a service preview failed, says when there is nothing to remove, and needs a config to install", async () => {
    const w = world();
    w.results.push({ code: 2, stdout: "", stderr: "wim night-watch: the service needs a standalone wim: this wim is not a standalone install, and no wim on PATH is one: install wim with npm install --global worldinmotion\n" });
    w.results.push({ code: 0, stdout: "no night watch service is installed at /home/me/.config/systemd/user/wim-night-watch.service (not-found); nothing to remove\n", stderr: "" });
    await w.panel.service(true);
    // No --wim without the setting: the CLI finds the wim on PATH.
    expect(w.runs[0]).toEqual(["service", "install", CONFIG, "--dry-run"]);
    expect(fake.state.messages[0]!).toMatchObject({ level: "error", message: "worldinmotion: the night watch service install cannot go ahead: wim night-watch: the service needs a standalone wim: this wim is not a standalone install, and no wim on PATH is one: install wim with npm install --global worldinmotion" });
    await w.panel.service(false);
    expect(fake.state.messages[1]!).toMatchObject({ level: "info", message: "worldinmotion: no night watch service is installed at /home/me/.config/systemd/user/wim-night-watch.service (not-found); nothing to remove" });
    expect([fake.state.shown, w.terminals]).toEqual([[], []]);
    const none = world({ configPath: "" });
    await none.panel.service(true);
    expect(none.runs).toEqual([]);
    expect(fake.state.messages.at(-1)!.message).toBe("worldinmotion: choose the night watch config first (worldinmotion: Night Watch: Choose Config...).");
  });

  it("gives --wim an absolute path: a relative wimPath from the home directory, and a bare name none", async () => {
    // The night watch commands run from the home directory, so a relative wimPath means the same
    // file there. A bare name (found on PATH) is the wim the command runs as, which the CLI takes
    // without --wim; --wim would refuse it, as it is not absolute.
    for (const [platform, home, wimPath, want] of [
      ["linux", "/home/me", "tools/wim.mjs", "/home/me/tools/wim.mjs"],
      ["linux", "/home/me", "/opt/wim/wim.mjs", "/opt/wim/wim.mjs"],
      ["linux", "/home/me", "wim", undefined],
      ["win32", "C:\\Users\\me", "tools\\wim.mjs", "C:\\Users\\me\\tools\\wim.mjs"],
      ["win32", "C:\\Users\\me", "tools/wim.cmd", "C:\\Users\\me\\tools\\wim.cmd"],
      ["win32", "C:\\Users\\me", "D:\\wim\\wim.mjs", "D:\\wim\\wim.mjs"],
      ["win32", "C:\\Users\\me", "wim.cmd", undefined],
    ] as const) {
      const w = world({ platform, home, wimPath });
      await w.panel.service(true);
      expect(w.runs[0]!.slice(3)).toEqual(want === undefined ? ["--dry-run"] : ["--wim", want, "--dry-run"]);
    }
  });

  it("enable and disable the session's turn-start in a terminal after the modal", async () => {
    const w = world();
    await w.panel.refresh();
    fake.state.messageAnswers.push(undefined, "Enable", "Disable");
    await w.panel.grant(true);
    expect(w.terminals).toEqual([]);
    expect(fake.state.messages[0]!.message).toBe("Let night watch start agent turns in oncall@laptop?");
    await w.panel.grant(true);
    await w.panel.grant(false);
    expect(fake.state.messages[2]!.message).toBe("Stop night watch starting agent turns in oncall@laptop?");
    // The CLI changes the grant only if the config it loads still names the session confirmed.
    expect(w.terminals.map((t) => t.args)).toEqual([["enable", CONFIG, "--session=oncall@laptop"], ["disable", CONFIG, "--session=oncall@laptop"]]);
    expect(fake.state.messages.slice(0, 3).map((m) => m.items)).toEqual([
      ["Not Now", "Enable", "Cancel"],
      ["Not Now", "Enable", "Cancel"],
      ["Not Now", "Disable", "Cancel"],
    ]);
    // The CLI exits 0 only for the session confirmed, so the notice names it.
    for (const [i, done] of [[0, "night watch may now start turns in oncall@laptop."], [1, "night watch can no longer start turns in oncall@laptop."]] as const) {
      w.terminals[i]!.t.exitStatus = { code: 0 };
      w.panel.terminalClosed(w.terminals[i]!.t as never, true);
      expect(fake.state.messages.at(-1)!.message).toBe(`worldinmotion: ${done}`);
    }
    // Before the view read the config, the session is read from it to ask.
    const fresh = world();
    await fresh.panel.grant(false);
    expect(fake.state.messages.at(-1)!.message).toBe("Stop night watch starting agent turns in oncall@laptop?");
  });

  it("decide an agent-confirm incident in a terminal, after the modal, so wim records it as the person's", async () => {
    const w = world({ status: BUSY });
    await w.panel.refresh();
    const node = incidentNode(w.panel, "agent-confirm");
    fake.state.messageAnswers.push(undefined, "Acknowledge", "Demote", "Escalate");
    await w.panel.decide("ack", node);
    expect(w.terminals).toEqual([]);
    await w.panel.decide("ack", node);
    await w.panel.decide("demote", node);
    await w.panel.decide("escalate", node);
    expect(w.terminals.map((t) => t.args)).toEqual([
      ["ack", CONFIG, "bbbbbbbbbb"],
      ["demote", CONFIG, "bbbbbbbbbb"],
      ["escalate", CONFIG, "bbbbbbbbbb"],
    ]);
    // Enter picks the first button, which does nothing; the action is the second; Escape is Cancel.
    expect(fake.state.messages.map((m) => m.items)).toEqual([
      ["Leave It", "Acknowledge", "Cancel"],
      ["Leave It", "Acknowledge", "Cancel"],
      ["Leave It", "Demote", "Cancel"],
      ["Leave It", "Escalate", "Cancel"],
    ]);
    expect(fake.state.messages[0]!.raw.at(-1)).toEqual({ title: "Cancel", isCloseAffordance: true });
    expect(fake.state.messages[3]!.options).toMatchObject({ modal: true, detail: expect.stringContaining("Your phone is called now") });
    w.terminals[0]!.t.exitStatus = { code: 0 };
    w.panel.terminalClosed(w.terminals[0]!.t as never, true);
    expect(fake.state.messages.at(-1)!.message).toBe("worldinmotion: the ack of bbbbbbbbbb was recorded; the watcher log says whether it applied.");
    // A morning incident has no decision either.
    await w.panel.decide("ack", incidentNode(w.panel, "morning"));
    expect(w.terminals.length).toBe(3);
  });

  it("drops Demote once a call has started for an agent-confirm incident, as the watcher refuses it then", async () => {
    const w = world({ status: stateText({ incidents: { c: rawIncident("bbbbbbbbbb", { status: "paging" }) } }) });
    await w.panel.refresh();
    const row = incidentNode(w.panel, "agent-confirm");
    // Its context value matches the ack and escalate menu entries only (package.json).
    expect(w.panel.getTreeItem(row).contextValue).toBe("nwIncident.called");
    // Asked anyway (a stale menu, another extension): no modal, no terminal.
    await w.panel.decide("demote", row);
    expect([fake.state.messages, w.terminals]).toEqual([[], []]);
    fake.state.messageAnswers.push("Acknowledge");
    await w.panel.decide("ack", row);
    expect(w.terminals.map((t) => t.args)).toEqual([["ack", CONFIG, "bbbbbbbbbb"]]);
  });
});

describe("the modals' default", () => {
  it("does nothing: Not Now and Leave It, what Enter picks, open no terminal", async () => {
    const w = world({ status: BUSY });
    await w.panel.refresh();
    fake.state.messageAnswers.push("Not Now", "Not Now", "Leave It", "Leave It", "Leave It", "Cancel");
    await w.panel.grant(true);
    await w.panel.grant(false);
    for (const action of ["ack", "demote", "escalate"] as const) await w.panel.decide(action, incidentNode(w.panel, "agent-confirm"));
    await w.panel.grant(true);
    expect(w.terminals).toEqual([]);
  });

  it("asks nothing about a config with check-ins, whose schedule the question does not show, but still withdraws", async () => {
    const w = world();
    w.files.set(CONFIG, JSON.stringify({ session: { to: "oncall@laptop" }, checkin: {} }));
    await w.panel.refresh();
    await w.panel.grant(true);
    expect(fake.state.messages.map((m) => m.message)).toEqual([expect.stringContaining("this night watch config has check-ins, which can be allowed only in your own terminal")]);
    expect(w.terminals).toEqual([]);
    fake.state.messageAnswers.push("Disable");
    await w.panel.grant(false);
    expect(w.terminals).toHaveLength(1);
  });

  it("names a session from the config in the modal as plain text", async () => {
    const w = world();
    w.files.set(CONFIG, JSON.stringify({ session: { to: "on$(alert)call\u202e@x" } }));
    await w.panel.refresh();
    fake.state.messageAnswers.push("Enable");
    await w.panel.grant(true);
    expect(fake.state.messages.at(-1)!.message).toBe("Let night watch start agent turns in on$(alert)call<U+202E>@x?");
    w.terminals[0]!.t.exitStatus = { code: 0 };
    w.panel.terminalClosed(w.terminals[0]!.t as never, true);
    expect(fake.state.messages.at(-1)!.message).toBe("worldinmotion: night watch may now start turns in on$ (alert)call<U+202E>@x.");
  });
});

describe("reading again", () => {
  it("shows the config problem, not the old state, when a config goes unreadable after a good read, and reads it again once fixed", async () => {
    const w = world({ status: BUSY });
    await w.panel.refresh();
    expect(w.panel.getChildren().length).toBe(7);
    w.files.set(CONFIG, "{ broken");
    await w.panel.refresh();
    const rows = w.panel.getChildren();
    expect(rows.map((n) => n.kind)).toEqual(["problem"]);
    // Nothing of the old read is drawn, so nothing throws.
    expect(() => rows.map((n) => w.panel.getTreeItem(n))).not.toThrow();
    expect(w.panel.state).toBeUndefined();
    w.files.delete(CONFIG);
    await w.panel.refresh();
    expect(labels(w.panel, w.panel.getChildren())).toEqual([`Cannot read the config ${CONFIG}: ENOENT`]);
    expect(w.panel.state).toBeUndefined();
    w.files.set(CONFIG, CONFIG_TEXT);
    await w.panel.refresh();
    expect(w.panel.getChildren().length).toBe(7);
  });

  it("runs one status at a time: refreshes asked for meanwhile become one more read, whose result is shown last", async () => {
    const w = world();
    const pending: ((r: RunResult) => void)[] = [];
    w.deps.run = (args) => {
      w.runs.push(args);
      return new Promise((resolve) => pending.push(resolve));
    };
    const first = w.panel.refresh();
    await flush();
    const more = [w.panel.refresh(), w.panel.refresh(), w.panel.refresh()];
    await flush();
    expect(w.runs.length).toBe(1);
    pending.shift()!({ code: 0, stdout: stateText({ ignored: 1 }), stderr: "" });
    await flush();
    // The first read ended; the three asked for meanwhile are one read.
    expect(w.runs.length).toBe(2);
    pending.shift()!({ code: 0, stdout: stateText({ ignored: 2 }), stderr: "" });
    await Promise.all([first, ...more]);
    expect(w.runs.length).toBe(2);
    expect(w.panel.state!.ignored).toBe(2);
    // Idle again: a new refresh reads at once.
    w.deps.run = (args) => (w.runs.push(args), Promise.resolve({ code: 0, stdout: stateText({ ignored: 3 }), stderr: "" }));
    await w.panel.refresh();
    expect([w.runs.length, w.panel.state!.ignored]).toEqual([3, 3]);
  });

  it("lets a read that failed go, so the next refresh reads again", async () => {
    const w = world();
    const path = w.deps.configPath;
    w.deps.configPath = () => {
      throw new Error("settings gone");
    };
    await expect(w.panel.refresh()).rejects.toThrow("settings gone");
    w.deps.configPath = path;
    await w.panel.refresh();
    expect(w.runs.length).toBe(1);
  });
});

describe("an action Windows cannot carry exactly (#324)", () => {
  it("is refused with the reason, and no terminal is opened or awaited", async () => {
    const w = world();
    w.deps.terminal = () => {
      throw new WindowsArgRefused("an argument holds a NUL character, which a Windows command line cannot carry");
    };
    fake.state.messageAnswers.push("Enable");
    await w.panel.grant(true);
    expect(fake.state.messages.at(-1)).toMatchObject({ level: "error", message: "worldinmotion: night watch enable was not started: an argument holds a NUL character, which a Windows command line cannot carry" });
    expect(w.terminals).toEqual([]);
  });
});

describe("a state the CLI could not read (#320)", () => {
  it("shows what the CLI said above the empty state, so it does not read as a watcher that never ran", async () => {
    const w = world({ status: stateText({ heartbeat: 0, problem: "/s/state.json does not parse; starting from an empty state" }) });
    await w.panel.refresh();
    const root = w.panel.getChildren();
    expect(root.map((n) => n.kind)).toEqual(["problem", "watcher", "sources", "class", "class", "class", "lastPage", "history"]);
    const item = w.panel.getTreeItem(root[0]!);
    expect([item.label, (item.iconPath as { id: string }).id]).toEqual(["/s/state.json does not parse; starting from an empty state", "warning"]);
    // A later read of a good state drops it.
    w.results.push({ code: 0, stdout: stateText(), stderr: "" });
    await w.panel.refresh();
    expect(w.panel.getChildren()[0]!.kind).toBe("watcher");
  });
});

describe("the nodes it keeps (#322)", () => {
  it("forgets the sources and incidents a read no longer holds, and keeps the rest", async () => {
    const w = world();
    const keys = (): string[] => [...(w.panel as unknown as { byKey: Map<string, NwNode> }).byKey.keys()].sort();
    const busy = stateText({ incidents: { a: rawIncident("aaaaaaaaaa"), b: rawIncident("bbbbbbbbbb") }, sources: { old: { failures: 0, firing: 0 } } });
    const calm = stateText({ incidents: { a: rawIncident("aaaaaaaaaa") } });
    const show = (): NwNode[] => {
      const root = w.panel.getChildren();
      for (const n of root) for (const c of w.panel.getChildren(n)) w.panel.getChildren(c);
      return w.panel.getChildren(root.find((n) => n.kind === "class" && n.cls === "agent-confirm"));
    };
    w.results.push({ code: 0, stdout: busy, stderr: "" });
    await w.panel.refresh();
    const [a1, b1] = show();
    expect(keys()).toEqual(["c\nagent-confirm", "c\nmorning", "c\nwake", "h", "i\naaaaaaaaaa", "i\nbbbbbbbbbb", "l", "s", "s\nam", "s\nold", "s\nprom", "w"]);
    w.results.push({ code: 0, stdout: calm, stderr: "" });
    await w.panel.refresh();
    expect(show()).toEqual([a1]);
    expect(show()[0]).toBe(a1);
    expect(keys()).toEqual(["c\nagent-confirm", "c\nmorning", "c\nwake", "h", "i\naaaaaaaaaa", "l", "s", "s\nam", "s\nprom", "w"]);
    // A forgotten incident's old node is refused; when it comes back it gets a new one.
    fake.state.messageAnswers.push("Acknowledge");
    await w.panel.decide("ack", b1);
    expect(w.terminals).toEqual([]);
    w.results.push({ code: 0, stdout: busy, stderr: "" });
    await w.panel.refresh();
    const [, b2] = show();
    expect(b2).not.toBe(b1);
    // Nothing chosen: only the fixed nodes are kept.
    await w.deps.setConfigPath("");
    await w.panel.refresh();
    expect(keys()).toEqual(["c\nagent-confirm", "c\nmorning", "c\nwake", "h", "l", "s", "w"]);
  });
});

describe("the watcher log", () => {
  it("tails launchd's log file on macOS and the user journal on Linux; elsewhere it says where to look", () => {
    world({ platform: "darwin" }).panel.showLog();
    world({ platform: "linux" }).panel.showLog();
    world({ platform: "win32" }).panel.showLog();
    expect(fake.state.terminals.map((t) => [t.options.shellPath, t.options.shellArgs, t.shown])).toEqual([
      // A macOS path on every platform the tests run on: the product joins it with posix separators.
      ["/usr/bin/tail", ["-n", "200", "-F", "/home/me/Library/Logs/wim-night-watch.log"], 1],
      ["journalctl", ["--user", "-u", "wim-night-watch", "-n", "200", "-f"], 1],
    ]);
    expect(fake.state.messages.at(-1)!.message).toContain("launchd and systemd services only");
  });
});

describe("the settings editor", () => {
  const pick =
    (label: string) =>
    (items: readonly unknown[]): unknown =>
      items.find((i) => (typeof i === "string" ? i : (i as { label: string }).label) === label);

  it("shows each setting's current value, and opens the config for the rest", async () => {
    const w = world();
    fake.state.quickPickAnswers.push(pick("Rules, sources and everything else"));
    await w.panel.editSettings();
    expect((fake.state.quickPicks[0]!.items as { label: string; description: string }[]).map((i) => `${i.label}: ${i.description}`)).toEqual([
      "Quiet hours: none",
      "Wake channel: both",
      "Agent confirm channel: not set",
      "Text after an unanswered call: on",
      "Rules, sources and everything else: open the config as JSON",
    ]);
    expect(fake.state.shown.map((d) => d.uri.fsPath)).toEqual([CONFIG]);
    expect(fake.state.messages.at(-1)!.message).toContain("run worldinmotion: Night Watch: Check Config");
  });

  it("saves an edit only after night-watch check accepted it, from a private file beside the config", async () => {
    const w = world();
    fake.state.quickPickAnswers.push(pick("Wake channel"), pick("call"), pick("the same in quiet hours"));
    await w.panel.editSettings();
    const check = w.runs.find((r) => r[0] === "check")!;
    // Beside the config, joined with this platform's separator as the product joins it.
    expect(basename(check[1]!)).toMatch(/^\.nw\.json\.[0-9a-f]{12}\.tmp$/);
    expect(check[1]).toBe(join(dirname(CONFIG), basename(check[1]!)));
    const saved = JSON.parse(w.files.get(CONFIG)!) as { classes: { wake: unknown }; session: unknown };
    expect(saved.classes.wake).toEqual({ channel: "call" });
    // Everything else is kept.
    expect(saved.session).toEqual({ to: "oncall@laptop" });
    expect([...w.files.keys()]).toEqual([CONFIG]);
    expect(fake.state.messages.at(-1)!.message).toContain("passed night-watch check and was saved");
    // The view is read again.
    expect(w.runs.at(-1)![0]).toBe("status");
  });

  it("leaves the config as it was when check refuses the edit", async () => {
    const w = world();
    w.results.push({ code: 2, stdout: "", stderr: "wim night-watch: the config is refused:\n  classes.agent-confirm.ackWindowMinutes: required\n" });
    fake.state.quickPickAnswers.push(pick("Agent confirm channel"), pick("sms"), pick("call"));
    fake.state.messageAnswers.push("Show Output");
    await w.panel.editSettings();
    await flush();
    expect(w.files.get(CONFIG)).toBe(CONFIG_TEXT);
    expect([...w.files.keys()]).toEqual([CONFIG]);
    expect(fake.state.messages.at(-1)).toMatchObject({ level: "error", message: expect.stringContaining("was not changed: night-watch check refused the edit") });
    expect(w.channel).toContain("  classes.agent-confirm.ackWindowMinutes: required");
    expect(fake.state.outputShown).toBe(1);
    // Dismissed: the output is not shown.
    w.results.push({ code: 2, stdout: "", stderr: "refused\n" });
    fake.state.quickPickAnswers.push(pick("Text after an unanswered call"));
    await w.panel.editSettings();
    await flush();
    expect(fake.state.outputShown).toBe(1);
  });

  it("toggles the final SMS, and sets or removes quiet hours", async () => {
    const w = world();
    fake.state.quickPickAnswers.push(pick("Text after an unanswered call"));
    await w.panel.editSettings();
    expect(JSON.parse(w.files.get(CONFIG)!).phone).toEqual({ call: { finalSms: false } });
    fake.state.quickPickAnswers.push(pick("Quiet hours"), pick("Set quiet hours"));
    fake.state.inputAnswers.push("22:00", "07:00", " America/Toronto ");
    await w.panel.editSettings();
    expect(JSON.parse(w.files.get(CONFIG)!).quietHours).toEqual({ timezone: "America/Toronto", start: "22:00", end: "07:00" });
    const validate = fake.state.inputBoxes[0]!.validateInput!;
    expect([validate("22:00"), validate("24:00"), validate("7:00")]).toEqual([undefined, "HH:MM, such as 22:00", "HH:MM, such as 22:00"]);
    expect(fake.state.inputBoxes[2]!.value).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
    fake.state.quickPickAnswers.push(pick("Quiet hours"), pick("No quiet hours"));
    await w.panel.editSettings();
    expect(JSON.parse(w.files.get(CONFIG)!).quietHours).toBeUndefined();
  });

  it("changes nothing when the person backs out at any step", async () => {
    const w = world();
    const steps: [((items: readonly unknown[]) => unknown)[], (string | undefined)[]][] = [
      [[], []],
      [[pick("Quiet hours")], []],
      [[pick("Quiet hours"), pick("Set quiet hours")], [undefined]],
      [[pick("Quiet hours"), pick("Set quiet hours")], ["22:00", undefined]],
      [[pick("Quiet hours"), pick("Set quiet hours")], ["22:00", "07:00", undefined]],
      [[pick("Quiet hours"), pick("Set quiet hours")], ["22:00", "07:00", "  "]],
      [[pick("Agent confirm channel")], []],
      [[pick("Agent confirm channel"), pick("sms")], []],
    ];
    for (const [picks, inputs] of steps) {
      fake.state.quickPickAnswers.push(...picks);
      fake.state.inputAnswers.push(...inputs);
      await w.panel.editSettings();
      fake.state.quickPickAnswers.length = 0;
      fake.state.inputAnswers.length = 0;
    }
    expect(w.runs).toEqual([]);
    expect(w.files.get(CONFIG)).toBe(CONFIG_TEXT);
  });

  it("says why it cannot edit or save, and leaves the config as it was", async () => {
    const w = world();
    w.files.set(CONFIG, "{ not json");
    await w.panel.editSettings();
    expect(fake.state.messages.at(-1)!.message).toContain("cannot edit the night watch config");
    w.files.set(CONFIG, CONFIG_TEXT);
    w.failWrite = true;
    expect(await w.panel.save(CONFIG, "{}", CONFIG_TEXT)).toBe(false);
    expect(fake.state.messages.at(-1)!.message).toBe("worldinmotion: the night watch config was not changed: EACCES");
    w.failWrite = false;
    w.failRename = true;
    expect(await w.panel.save(CONFIG, "{}", CONFIG_TEXT)).toBe(false);
    expect(fake.state.messages.at(-1)!.message).toBe("worldinmotion: the night watch config was not changed: EXDEV");
    expect([...w.files.entries()]).toEqual([[CONFIG, CONFIG_TEXT]]);
    // A private file that cannot be removed afterwards does not change the outcome.
    w.failRemove = true;
    expect(await w.panel.save(CONFIG, "{}", CONFIG_TEXT)).toBe(false);
    w.failRename = false;
    w.results.push({ code: 2, stdout: "", stderr: "refused\n" });
    expect(await w.panel.save(CONFIG, "{}", CONFIG_TEXT)).toBe(false);
    expect(w.files.get(CONFIG)).toBe(CONFIG_TEXT);
  });
});

describe("review fixes (#316)", () => {
  it("says a status larger than it reads is too large, not that the wim is older", async () => {
    const w = world();
    w.results.push({ code: 0, stdout: stateText().slice(0, 20), stderr: "", truncated: true });
    await w.panel.refresh();
    expect(labels(w.panel, w.panel.getChildren())).toEqual(["wim night-watch status printed more than the 4 MiB this view reads: run it in a terminal"]);
    expect(w.panel.state).toBeUndefined();
  });

  it("reads a relative config path from the home directory, where the CLI runs, for the view and every control", async () => {
    const w = world({ configPath: "nw.json", status: BUSY });
    // The panel follows the platform it is given (linux here), whatever the host.
    const abs = posix.resolve("/home/me", "nw.json");
    w.files.set(abs, CONFIG_TEXT);
    await w.panel.refresh();
    expect(w.runs).toEqual([["status", abs, "--json"]]);
    expect(w.panel.getChildren().length).toBe(7);
    await w.panel.check();
    fake.state.messageAnswers.push("Acknowledge");
    await w.panel.decide("ack", incidentNode(w.panel, "agent-confirm"));
    expect([w.runs.at(-1), w.terminals[0]!.args]).toEqual([["check", abs], ["ack", abs, "bbbbbbbbbb"]]);
  });

  it("reads a Windows path rooted at a separator but no drive from the home drive, as the CLI does", async () => {
    for (const [given, read] of [
      ["\\nw.json", "D:\\nw.json"],
      ["/nw.json", "D:\\nw.json"],
      ["C:\\nw.json", "C:\\nw.json"],
      ["\\\\server\\share\\nw.json", "\\\\server\\share\\nw.json"],
    ] as const) {
      const w = world({ configPath: given, platform: "win32", home: "D:\\Users\\me" });
      w.files.set(read, CONFIG_TEXT);
      await w.panel.refresh();
      expect(w.runs, given).toEqual([["status", read, "--json"]]);
    }
    // Elsewhere a path rooted at a separator is absolute as it is.
    const posixWorld = world({ configPath: "/nw.json" });
    posixWorld.files.set("/nw.json", CONFIG_TEXT);
    await posixWorld.panel.refresh();
    expect(posixWorld.runs).toEqual([["status", "/nw.json", "--json"]]);
  });

  it("drops a read queued behind a running one once the view hides", async () => {
    const w = world();
    let answer!: (r: RunResult) => void;
    w.deps.run = (args) => (w.runs.push(args), new Promise<RunResult>((r) => (answer = r)));
    const first = w.panel.refresh();
    await flush();
    void w.panel.refresh();
    w.panel.hidden();
    answer({ code: 0, stdout: stateText(), stderr: "" });
    await first;
    expect(w.runs.filter((r) => r[0] === "status").length).toBe(1);
  });

  it("does not read a hidden view when a terminal closes, but still says the outcome", async () => {
    const w = world();
    fake.state.messageAnswers.push("Dry Run");
    await w.panel.test("sms");
    w.terminals[0]!.t.exitStatus = { code: 0 };
    w.panel.terminalClosed(w.terminals[0]!.t as never, false);
    await flush();
    expect(fake.state.messages.at(-1)!.message).toBe("worldinmotion: the test-sms dry run finished; nothing was placed.");
    expect(w.runs).toEqual([]);
  });

  it("sends a decision only to the config its row was read from, checked again after the modal", async () => {
    const w = world({ status: BUSY });
    await w.panel.refresh();
    const node = incidentNode(w.panel, "agent-confirm");
    const changed = "worldinmotion: the night watch config changed since the view was read: refresh it and choose the incident again.";
    // Another config chosen, its read not done yet: the row is the old config's.
    w.deps.configPath = () => "/home/me/other.json";
    await w.panel.decide("ack", node);
    expect([w.terminals, fake.state.messages.map((m) => m.message)]).toEqual([[], [changed]]);
    // Chosen while the modal was open.
    let calls = 0;
    w.deps.configPath = () => (calls++ < 2 ? CONFIG : "/home/me/other.json");
    fake.state.messageAnswers.push("Acknowledge");
    await w.panel.decide("ack", node);
    expect(w.terminals).toEqual([]);
    expect(fake.state.messages.at(-1)!.message).toBe(changed);
    // The modal says the watcher decides at its pass, and where its outcome is.
    expect(fake.state.messages.at(-2)!.options).toMatchObject({ detail: expect.stringContaining("its log says what it did") });
  });

  it("asks about no grant, and runs none, for a config that names no session or cannot be read", async () => {
    const w = world();
    const none = "worldinmotion: the night watch config names no session (session.to), or could not be read: nothing was asked or changed.";
    for (const text of [JSON.stringify({ v: 1 }), "not json", undefined]) {
      if (text === undefined) w.files.delete(CONFIG);
      else w.files.set(CONFIG, text);
      await w.panel.grant(true);
      expect(fake.state.messages.at(-1)!.message, String(text)).toBe(none);
    }
    expect(fake.state.messages.map((m) => m.message)).toEqual([none, none, none]);
    expect(w.terminals).toEqual([]);
  });

  it("runs a grant only on the config chosen when it asked, checked again after the modal", async () => {
    const w = world();
    await w.panel.refresh();
    let calls = 0;
    w.deps.configPath = () => (calls++ < 1 ? CONFIG : "/home/me/other.json");
    fake.state.messageAnswers.push("Enable");
    await w.panel.grant(true);
    expect(w.terminals).toEqual([]);
    expect(fake.state.messages.at(-1)!.message).toBe("worldinmotion: the night watch config changed while the command asked: run it again.");
  });

  it("offers Escalate alone on an agent-confirm row the watcher closed that still fires", async () => {
    const w = world({ status: stateText({ incidents: { c: rawIncident("bbbbbbbbbb", { status: "acked", firing: true }) } }) });
    await w.panel.refresh();
    const row = incidentNode(w.panel, "agent-confirm");
    expect(w.panel.getTreeItem(row).contextValue).toBe("nwIncident.closed");
    await w.panel.decide("ack", row);
    await w.panel.decide("demote", row);
    expect([fake.state.messages, w.terminals]).toEqual([[], []]);
    fake.state.messageAnswers.push("Escalate");
    await w.panel.decide("escalate", row);
    expect(w.terminals.map((t) => t.args)).toEqual([["escalate", CONFIG, "bbbbbbbbbb"]]);
  });

  it("refuses to edit a config that repeats a key, and changes nothing", async () => {
    const w = world();
    const twice = '{"v":1,"session":{"to":"a@x"},"session":{"to":"b@x"}}';
    w.files.set(CONFIG, twice);
    fake.state.quickPickAnswers.push(() => "never asked");
    await w.panel.editSettings();
    expect(fake.state.messages.at(-1)!.message).toBe("worldinmotion: cannot edit the night watch config: the config has a key twice. Open it and fix it, then run Check Config.");
    expect([w.runs, w.files.get(CONFIG), fake.state.quickPicks]).toEqual([[], twice, []]);
  });

  it("does not overwrite a config saved elsewhere while the editor was open, and says so", async () => {
    const pick = (label: string) => (items: readonly unknown[]) => items.find((i) => (typeof i === "string" ? i : (i as { label: string }).label) === label);
    const w = world();
    const elsewhere = JSON.stringify({ v: 1, quietHours: { timezone: "UTC", start: "22:00", end: "07:00" } });
    // The other save lands while the channel picker is open.
    fake.state.quickPickAnswers.push(pick("Wake channel"), (items) => (w.files.set(CONFIG, elsewhere), pick("call")(items)), pick("the same in quiet hours"));
    await w.panel.editSettings();
    expect(w.files.get(CONFIG)).toBe(elsewhere);
    expect([...w.files.keys()]).toEqual([CONFIG]);
    expect(fake.state.messages.at(-1)).toMatchObject({ level: "error", message: "worldinmotion: the night watch config was not changed: it was changed elsewhere after the editor read it: open Edit Settings again" });
    // Nor one removed meanwhile.
    w.files.delete(CONFIG);
    expect(await w.panel.save(CONFIG, "{}", CONFIG_TEXT)).toBe(false);
    expect([...w.files.keys()]).toEqual([]);
  });

  it("takes its saves one at a time: of two made from the same config, the second finds it changed", async () => {
    const w = world();
    const [a, b] = await Promise.all([w.panel.save(CONFIG, '{"v":1,"a":1}', CONFIG_TEXT), w.panel.save(CONFIG, '{"v":1,"b":1}', CONFIG_TEXT)]);
    expect([a, b]).toEqual([true, false]);
    expect(w.files.get(CONFIG)).toBe('{"v":1,"a":1}');
    expect([...w.files.keys()]).toEqual([CONFIG]);
  });

  it("removes the private file it created when the write into it fails, and says why", async () => {
    const log: string[] = [];
    const ops = (fail: { write?: boolean; close?: boolean; remove?: boolean }): NewFileOps => ({
      open: (path, flags, mode) => (
        log.push(`open ${path} ${flags} ${mode.toString(8)}`),
        Promise.resolve({
          writeFile: (text: string) => (log.push(`write ${text}`), fail.write === true ? Promise.reject(new Error("EFBIG")) : Promise.resolve()),
          close: () => (log.push("close"), fail.close === true ? Promise.reject(new Error("EIO")) : Promise.resolve()),
        })
      ),
      remove: (path) => (log.push(`remove ${path}`), fail.remove === true ? Promise.reject(new Error("EBUSY")) : Promise.resolve()),
    });
    await writeNewFile("/c/.t.tmp", "x", ops({}));
    expect(log.splice(0)).toEqual(["open /c/.t.tmp wx 600", "write x", "close"]);
    await expect(writeNewFile("/c/.t.tmp", "x", ops({ write: true }))).rejects.toThrow("EFBIG");
    expect(log.splice(0)).toEqual(["open /c/.t.tmp wx 600", "write x", "close", "remove /c/.t.tmp"]);
    // A removal that fails too still reports the write's own error.
    await expect(writeNewFile("/c/.t.tmp", "x", ops({ write: true, remove: true }))).rejects.toThrow("EFBIG");
    log.length = 0;
    // A close that fails, after a good write or a failed one, still removes the file.
    await expect(writeNewFile("/c/.t.tmp", "x", ops({ close: true }))).rejects.toThrow("EIO");
    expect(log.splice(0)).toEqual(["open /c/.t.tmp wx 600", "write x", "close", "remove /c/.t.tmp"]);
    await expect(writeNewFile("/c/.t.tmp", "x", ops({ write: true, close: true }))).rejects.toThrow("EFBIG");
    expect(log.splice(0)).toEqual(["open /c/.t.tmp wx 600", "write x", "close", "remove /c/.t.tmp"]);
  });
});

it("disposes its event emitter", async () => {
  const w = world();
  const fired = vi.fn();
  w.panel.onDidChangeTreeData(fired);
  await w.panel.refresh();
  expect(fired).toHaveBeenCalled();
  fired.mockClear();
  w.panel.dispose();
  await w.panel.refresh();
  expect(fired).not.toHaveBeenCalled();
  expect(new TreeItem("x").label).toBe("x");
});

it("offers the decisions only on an agent-confirm row, and keeps them out of the command palette", async () => {
  const { readFileSync } = await import("node:fs");
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
    contributes: { menus: Record<string, { command: string; when: string }[]> };
  };
  const menus = manifest.contributes.menus;
  const decisions = ["worldinmotion.nightWatch.ack", "worldinmotion.nightWatch.demote", "worldinmotion.nightWatch.escalate"];
  // Offered on the incident row only, once each, and in no other menu.
  const offered = Object.entries(menus).flatMap(([where, entries]) => entries.filter((m) => decisions.includes(m.command) && m.when !== "false").map((m) => ({ where, ...m })));
  expect(offered.map((m) => [m.where, m.command])).toEqual(decisions.map((d) => ["view/item/context", d]));
  const whens = Object.fromEntries(offered.map((m) => [m.command.split(".").at(-1), m.when]));
  expect(whens).toEqual({
    ack: "view == worldinmotion.nightWatch && viewItem =~ /^nwIncident\\.(confirm|called)(\\.(un)?snooze)?$/",
    demote: "view == worldinmotion.nightWatch && viewItem =~ /^nwIncident\\.confirm(\\.(un)?snooze)?$/",
    escalate: "view == worldinmotion.nightWatch && viewItem =~ /^nwIncident\\.(confirm|called|closed)(\\.(un)?snooze)?$/",
  });
  // The patterns, as VS Code reads them: an agent-confirm row before or after its call starts, snoozable or snoozed, and nothing else.
  const pattern = (when: string): RegExp => new RegExp(/=~ \/(.*)\/$/.exec(when)![1]!);
  const values = ["nwIncident.confirm", "nwIncident.called", "nwIncident.confirm.snooze", "nwIncident.called.unsnooze", "nwIncident.wake", "nwIncident", "xnwIncident.confirm", "nwIncident.calledx", "nwIncident.wake.snooze", "nwIncident.snooze"];
  expect(values.map((v) => pattern(whens["ack"]!).test(v))).toEqual([true, true, true, true, false, false, false, false, false, false]);
  expect(values.map((v) => pattern(whens["demote"]!).test(v))).toEqual([true, false, true, false, false, false, false, false, false, false]);
  const holds = Object.fromEntries(
    Object.values(menus)
      .flat()
      .filter((m) => /\.(un)?snooze$/.test(m.command) && m.when !== "false")
      .map((m) => [m.command.split(".").at(-1), pattern(m.when)]),
  );
  expect(values.map((v) => holds["snooze"]!.test(v))).toEqual([false, false, true, false, false, false, false, false, false, false]);
  expect(values.map((v) => holds["unsnooze"]!.test(v))).toEqual([false, false, false, true, false, false, false, false, false, false]);
  expect(pattern(whens["ack"]!).test("nwIncident.closed")).toBe(false);
  // Escalate alone also matches a closed incident that still fires.
  const escalate = pattern(whens["escalate"]!);
  expect(["nwIncident.confirm", "nwIncident.called", "nwIncident.closed", "nwIncident.called.unsnooze", "nwIncident.wake", "nwIncident"].map((v) => escalate.test(v))).toEqual([true, true, true, true, false, false]);
  // No menu entry names a wake's row.
  expect(JSON.stringify(menus)).not.toContain("nwIncident.wake");
  expect(menus["commandPalette"]!.filter((m) => [...decisions, "worldinmotion.nightWatch.snooze", "worldinmotion.nightWatch.unsnooze"].includes(m.command)).map((m) => m.when)).toEqual(["false", "false", "false", "false", "false"]);
  // Resume sits on the paused row; Pause in the view's menu.
  expect(menus["view/item/context"]!.find((m) => m.command === "worldinmotion.nightWatch.resume")).toMatchObject({ when: "view == worldinmotion.nightWatch && viewItem == nwPaused", group: "inline" });
  expect(menus["view/title"]!.find((m) => m.command === "worldinmotion.nightWatch.pause")!.when).toBe("view == worldinmotion.nightWatch && worldinmotion.nightWatch.configured");
});

describe("pause and snooze (#317, #318)", () => {
  const pick =
    (label: string) =>
    (items: readonly unknown[]): unknown =>
      items.find((i) => (i as { label: string }).label === label);
  const HELD = stateText({
    paused: T + 3_600_000,
    snoozes: [{ key: "kcccccccccc", id: "cccccccccc", until: T + 7_200_000 }],
    incidents: {
      b: rawIncident("bbbbbbbbbb", { status: "held", heldUntil: T + 3_600_000, lastSeen: T }),
      c: rawIncident("cccccccccc", { status: "waiting", deadline: T + 600_000, lastSeen: T - 1 }),
      d: rawIncident("dddddddddd", { status: "paged", lastSeen: T - 2 }),
      e: rawIncident("eeeeeeeeee", { status: "paging", lastSeen: T - 3 }),
      w: rawIncident("aaaaaaaaaa", { class: "wake", status: "held", heldUntil: T + 3_600_000 }),
    },
  });

  it("shows the pause, what is held and what is snoozed, and offers Snooze or Unsnooze on agent-confirm rows only", async () => {
    const w = world({ status: HELD });
    await w.panel.refresh();
    const p = w.panel;
    expect(p.getChildren().map((n) => n.kind).slice(0, 3)).toEqual(["watcher", "paused", "sources"]);
    const paused = p.getTreeItem(find(p, "paused"));
    expect(String(paused.label)).toMatch(/^Paused until \d{4}-/);
    expect([paused.description, paused.contextValue, (paused.iconPath as { id: string }).id]).toEqual(["new pages wait", "nwPaused", "debug-pause"]);
    expect(paused.tooltip).toContain("a ringing wake still stops only by the key press");
    const rows = p.getChildren(p.getChildren().find((n) => n.kind === "class" && n.cls === "agent-confirm"));
    const items = rows.map((n) => p.getTreeItem(n));
    expect(items.map((i) => i.contextValue)).toEqual(["nwIncident.confirm.snooze", "nwIncident.confirm.unsnooze", "nwIncident.called.snooze", "nwIncident.called"]);
    expect(items[0]!.description).toMatch(/^held, firing, until \d{4}-/);
    expect(items[1]!.description).toMatch(/^waiting, firing, until \d{4}-.*, snoozed until \d{4}-/);
    // A wake stays read-only, held or not.
    expect(p.getTreeItem(incidentNode(p, "wake"))).toMatchObject({ contextValue: "nwIncident.wake" });
    expect(p.getTreeItem(incidentNode(p, "wake")).description).toMatch(/^held, firing, until /);
    // Not paused: no row.
    const q = world();
    await q.panel.refresh();
    expect(q.panel.getChildren().some((n) => n.kind === "paused")).toBe(false);
  });

  it("pauses for a length or until a time, after the modal, in a terminal; backing out at any step runs nothing", async () => {
    const w = world();
    await w.panel.refresh();
    fake.state.quickPickAnswers.push(() => undefined);
    await w.panel.pause();
    fake.state.quickPickAnswers.push(pick("Until a time..."));
    fake.state.inputAnswers.push(undefined);
    await w.panel.pause();
    fake.state.quickPickAnswers.push(pick("For 2 hours"));
    fake.state.messageAnswers.push("Not Now");
    await w.panel.pause();
    expect(w.terminals).toEqual([]);
    fake.state.quickPickAnswers.push(pick("For 2 hours"), pick("Until a time..."));
    fake.state.inputAnswers.push("07:00");
    fake.state.messageAnswers.push("Pause", "Pause");
    await w.panel.pause();
    await w.panel.pause();
    expect(w.terminals.map((t) => t.args)).toEqual([
      ["pause", CONFIG, "--for", "2h"],
      ["pause", CONFIG, "--until", "07:00"],
    ]);
    expect((fake.state.quickPicks[0]!.items as { label: string }[]).map((i) => i.label)).toEqual(["For 30 minutes", "For 1 hour", "For 2 hours", "For 4 hours", "For 8 hours", "Until a time..."]);
    const validate = fake.state.inputBoxes[0]!.validateInput!;
    expect([validate("07:00"), validate("7:00")]).toEqual([undefined, "HH:MM, such as 07:00"]);
    expect(fake.state.messages.filter((m) => m.options !== undefined).map((m) => [m.message, m.items])).toEqual([
      ["Pause night watch for 2 hours?", ["Not Now", "Pause", "Cancel"]],
      ["Pause night watch for 2 hours?", ["Not Now", "Pause", "Cancel"]],
      ["Pause night watch until 07:00?", ["Not Now", "Pause", "Cancel"]],
    ]);
    expect(fake.state.messages.at(-1)!.options).toMatchObject({ modal: true, detail: expect.stringContaining("a ringing wake still stops only by the key press") });
    w.terminals[1]!.t.exitStatus = { code: 0 };
    w.panel.terminalClosed(w.terminals[1]!.t as never, true);
    expect(fake.state.messages.at(-1)!.message).toBe("worldinmotion: night watch is paused until 07:00; Resume ends it sooner.");
  });

  it("resumes in the background, then reads the status again", async () => {
    const w = world({ status: HELD });
    await w.panel.refresh();
    await w.panel.resume();
    expect(w.runs.slice(1)).toEqual([["resume", CONFIG], ["status", CONFIG, "--json"]]);
    expect(fake.state.messages.at(-1)!.message).toBe("worldinmotion: night watch is not paused; held alerts that still fire, and that no snooze holds, page within one pass.");
  });

  it("snoozes an agent-confirm incident after the modal, in a terminal, and unsnoozes one in the background", async () => {
    const w = world({ status: HELD });
    await w.panel.refresh();
    const rows = w.panel.getChildren(w.panel.getChildren().find((n) => n.kind === "class" && n.cls === "agent-confirm"));
    fake.state.quickPickAnswers.push(() => undefined, pick("For 4 hours"), pick("For 1 hour"));
    fake.state.messageAnswers.push("Leave It", "Snooze");
    await w.panel.snooze(rows[0]);
    await w.panel.snooze(rows[0]);
    expect(w.terminals).toEqual([]);
    await w.panel.snooze(rows[0]);
    expect(w.terminals.map((t) => t.args)).toEqual([["snooze", CONFIG, "bbbbbbbbbb", "--for", "1h"]]);
    expect(fake.state.messages.at(-1)).toMatchObject({ message: "Snooze night watch incident bbbbbbbbbb (Alertbbbbbbbbbb) for 1 hour?", items: ["Leave It", "Snooze", "Cancel"] });
    w.terminals[0]!.t.exitStatus = { code: 0 };
    w.panel.terminalClosed(w.terminals[0]!.t as never, true);
    expect(fake.state.messages.at(-1)!.message).toBe("worldinmotion: bbbbbbbbbb is snoozed for 1 hour; Unsnooze ends it sooner.");
    // Not offered: snoozed already, being paged, a wake, a node it did not issue. Nothing opens.
    const before = fake.state.quickPicks.length;
    for (const node of [rows[1], rows[3], incidentNode(w.panel, "wake"), { kind: "incident", id: "bbbbbbbbbb" }]) await w.panel.snooze(node);
    expect(fake.state.quickPicks.length).toBe(before);
    // Unsnooze: only a snoozed row, in the background, then the status again.
    const runs = w.runs.length;
    await w.panel.unsnooze(rows[0]);
    await w.panel.unsnooze({ kind: "incident", id: "cccccccccc" });
    expect(w.runs.length).toBe(runs);
    await w.panel.unsnooze(rows[1]);
    expect(w.runs.slice(runs)).toEqual([["unsnooze", CONFIG, "cccccccccc"], ["status", CONFIG, "--json"]]);
    expect(fake.state.messages.at(-1)!.message).toBe("worldinmotion: cccccccccc is no longer snoozed; if it is held, still fires and is not paused, it pages within one pass.");
  });

  it("snoozes and unsnoozes only on the config the row was read from, checked again after the modal", async () => {
    const w = world({ status: HELD });
    await w.panel.refresh();
    const rows = w.panel.getChildren(w.panel.getChildren().find((n) => n.kind === "class" && n.cls === "agent-confirm"));
    const changed = "worldinmotion: the night watch config changed since the view was read: refresh it and choose the incident again.";
    // Another config chosen, its read not done yet: the rows are the old config's.
    w.deps.configPath = () => "/home/me/other.json";
    await w.panel.snooze(rows[0]);
    await w.panel.unsnooze(rows[1]);
    expect([w.terminals, w.runs.length, fake.state.quickPicks.length, fake.state.messages.map((m) => m.message)]).toEqual([[], 1, 0, [changed, changed]]);
    // Chosen while the modal was open.
    let calls = 0;
    w.deps.configPath = () => (calls++ < 2 ? CONFIG : "/home/me/other.json");
    fake.state.quickPickAnswers.push(pick("For 1 hour"));
    fake.state.messageAnswers.push("Snooze");
    await w.panel.snooze(rows[0]);
    expect(w.terminals).toEqual([]);
    expect(fake.state.messages.at(-1)!.message).toBe(changed);
  });

  it("offers only the lengths within the config's maxima, and no Snooze on the source's required alert", async () => {
    const w = world({ status: HELD });
    w.files.set(CONFIG, JSON.stringify({ sources: [{ name: "prom", requireAlert: "Alertbbbbbbbbbb" }], pauseMaxHours: 2, snoozeMaxHours: 1 }));
    await w.panel.refresh();
    const rows = w.panel.getChildren(w.panel.getChildren().find((n) => n.kind === "class" && n.cls === "agent-confirm"));
    const item = w.panel.getTreeItem(rows[0]!);
    expect(item.contextValue).toBe("nwIncident.confirm");
    await w.panel.snooze(rows[0]);
    expect(fake.state.quickPicks).toEqual([]);
    fake.state.quickPickAnswers.push(() => undefined);
    await w.panel.pause();
    expect((fake.state.quickPicks[0]!.items as { label: string }[]).map((i) => i.label)).toEqual(["For 30 minutes", "For 1 hour", "For 2 hours", "Until a time..."]);
    w.files.set(CONFIG, JSON.stringify({ sources: [{ name: "prom" }], snoozeMaxHours: 1 }));
    await w.panel.refresh();
    const again = w.panel.getChildren(w.panel.getChildren().find((n) => n.kind === "class" && n.cls === "agent-confirm"));
    fake.state.quickPickAnswers.push(() => undefined);
    await w.panel.snooze(again[0]);
    expect((fake.state.quickPicks[1]!.items as { label: string }[]).map((i) => i.label)).toEqual(["For 30 minutes", "For 1 hour"]);
  });

  it("does nothing without a config", async () => {
    const w = world({ status: HELD });
    await w.panel.refresh();
    const rows = w.panel.getChildren(w.panel.getChildren().find((n) => n.kind === "class" && n.cls === "agent-confirm"));
    await w.deps.setConfigPath("");
    await w.panel.snooze(rows[0]);
    await w.panel.unsnooze(rows[1]);
    await w.panel.pause();
    await w.panel.resume();
    expect(w.terminals).toEqual([]);
    expect(w.runs.length).toBe(1);
    expect(fake.state.quickPicks).toEqual([]);
  });
});
