// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it, vi } from "vitest";
import { HeldView, LeasesView, MeshView, Nodes, RoomsView, type Node } from "../src/tree.ts";
import { ThemeIcon, TreeItem, TreeItemCollapsibleState } from "./fake-vscode.ts";
import { device, heldRow, mesh, NOW, session } from "./helpers.ts";

const now = () => NOW;
const item = (v: { getTreeItem(n: Node): unknown }, n: Node) => v.getTreeItem(n) as TreeItem;

describe("Nodes", () => {
  it("returns the same object for the same key, and recognises only its own", () => {
    const n = new Nodes();
    expect(n.device("a")).toBe(n.device("a"));
    expect(n.ours(n.held("a@b", "h"), "held")).toBe(n.held("a@b", "h"));
    expect(n.held("a@b", "h")).not.toBe(n.held("c@b", "h"));
    expect(n.ours({ kind: "held", session: "a@b", id: "h" }, "held")).toBeUndefined();
    expect(n.ours(n.held("a@b", "h"), "device")).toBeUndefined();
    expect(n.ours(null, "held")).toBeUndefined();
    expect(n.ours("h", "held")).toBeUndefined();
    expect(n.member("#r", "a@b")).toEqual({ kind: "member", room: "#r", address: "a@b" });
    expect(n.lease("l")).toEqual({ kind: "lease", name: "l" });
  });
});

describe("MeshView", () => {
  it("lists devices, then their sessions, with presence, card and policy", () => {
    const s = mesh();
    s.apply({ type: "peer", at: NOW, session: session("ghost@attic") });
    const nodes = new Nodes();
    const v = new MeshView(s, nodes, now);
    const roots = v.getChildren();
    expect(roots.map((n) => item(v, n).label)).toEqual(["laptop", "attic", "buildbox"]);

    const laptop = item(v, roots[0]!);
    expect(laptop).toMatchObject({ description: "this device, admin", contextValue: "device.self", collapsibleState: TreeItemCollapsibleState.Expanded });
    expect(laptop.tooltip).not.toContain("Inbound policy");
    const attic = item(v, roots[1]!);
    expect(attic).toMatchObject({ description: "not in the roster", contextValue: "device.unknown" });
    const buildbox = item(v, roots[2]!);
    expect(buildbox).toMatchObject({ description: "held for you", contextValue: "device", id: "device:buildbox" });
    expect((buildbox.iconPath as ThemeIcon).id).toBe("inbox");
    expect(buildbox.tooltip).toContain("Inbound policy: hold (held for you)");

    const onLaptop = v.getChildren(roots[0]!);
    expect(onLaptop.map((n) => item(v, n).label)).toEqual(["reviewer", "vscode"]);
    const reviewer = item(v, onLaptop[0]!);
    expect(reviewer.description).toBe("/home/me/app · review");
    expect((reviewer.iconPath as ThemeIcon).color!.id).toBe("charts.yellow");
    expect(reviewer.command).toEqual({ command: "worldinmotion.openThread", title: "Open Thread", arguments: [onLaptop[0]] });
    expect(item(v, onLaptop[1]!).description).toBe("this window");
    const [coder, offline] = v.getChildren(roots[2]!);
    expect(offline).toBe(nodes.offline("buildbox"));
    const [tester] = v.getChildren(offline!);
    expect((item(v, coder!).iconPath as ThemeIcon).color!.id).toBe("testing.iconPassed");
    expect(item(v, coder!).tooltip).toMatch(/^coder@buildbox\nKind: claude-code\nStatus: idle since \d{4}-/);
    expect(item(v, coder!).tooltip).toContain("Rooms: #ops\nTitle: Coder\nDirectory: /srv/app\nBranch: main");
    expect(item(v, coder!).tooltip).not.toContain("Client:");
    s.apply({ type: "peer", at: NOW, session: { ...s.sessions.get("coder@buildbox")!, client: { name: "cli", version: "2.4\u202e.0" } } });
    expect(item(v, coder!).tooltip).toContain("Rooms: #ops\nClient: cli 2.4<U+202E>.0\nTitle: Coder");
    s.apply({ type: "peer", at: NOW, session: { ...s.sessions.get("coder@buildbox")!, client: { name: "c\tli", version: "2.4.0\nBranch: release" } } });
    expect((item(v, coder!).tooltip as string).split("\n").filter((l) => /^(Client|Branch):/.test(l))).toEqual(["Client: c li 2.4.0 Branch: release", "Branch: main"]);
    s.apply({ type: "peer", at: NOW, session: { ...s.sessions.get("coder@buildbox")!, card: { title: "a\nBranch: x", cwd: "b\nBranch: y", branch: "c\nTitle: z" } } });
    expect((item(v, coder!).tooltip as string).split("\n").slice(-3)).toEqual(["Title: a Branch: x", "Directory: b Branch: y", "Branch: c Title: z"]);
    expect((item(v, tester!).iconPath as ThemeIcon).id).toBe("circle-outline");
    expect(item(v, tester!).tooltip).toMatch(/\nOffline, last seen \d{4}-/);
    expect(v.getChildren(coder!)).toEqual([]);
    expect(v.getParent(coder!)).toBe(roots[2]);
    expect(v.getParent(roots[0]!)).toBeUndefined();
  });

  it("shows a paused peer with its reason, and a vanished session", () => {
    const s = mesh();
    s.apply({ type: "breaker", at: NOW, peer: "coder@buildbox", state: "tripped", reason: "pingpong", until: NOW + 600_000 });
    s.apply({ type: "breaker", at: NOW, peer: "tester@buildbox", state: "tripped" });
    const nodes = new Nodes();
    const v = new MeshView(s, nodes, now);
    const coder = item(v, nodes.session("coder@buildbox"));
    expect(coder).toMatchObject({ contextValue: "session.paused", description: "paused · /srv/app · main" });
    expect(coder.tooltip).toMatch(/Paused by the breaker \(pingpong\) at .*, until /);
    expect(item(v, nodes.session("tester@buildbox")).tooltip).toMatch(/Paused by the breaker at /);
    expect(item(v, nodes.session("gone@nowhere"))).toMatchObject({ description: "gone", contextValue: "session" });
  });

  it("labels every policy and keeps peer text plain", () => {
    const s = mesh();
    const v = new MeshView(s, new Nodes(), now);
    const nodes = new Nodes();
    const w = new MeshView(s, nodes, now);
    for (const [policy, label] of [
      ["deliver", "trusted"],
      ["deliver-relayed", "trusted, relayed text too"],
      ["refuse", "refused"],
    ] as const) {
      s.apply({ type: "device", at: NOW, device: device("buildbox", { policy, role: "admin" }) });
      expect(item(w, nodes.device("buildbox")).description).toBe(`${label}, admin`);
    }
    s.apply({ type: "peer", at: NOW, session: session("x@buildbox", { kind: "$(zap)", card: { cwd: "$(alert) [a](command:b)\n", branch: "" } }) });
    const x = item(v, v.getChildren(v.getChildren()[1]!)[1]!);
    expect(x.description).toBe("$ (alert) [a](command:b)");
    expect(x.tooltip).toContain("Kind: $ (zap)");
    v.dispose();
  });

  it("puts offline sessions under a collapsed Offline row, and leaves out ones not seen for the set days (#276)", () => {
    const s = mesh();
    const day = 24 * 60 * 60 * 1000;
    s.apply({ type: "peer", at: NOW, session: session("old@buildbox", { status: "offline", since: NOW - 8 * day }) });
    s.apply({ type: "peer", at: NOW, session: session("older@buildbox", { status: "offline", since: NOW - 30 * day }) });
    // This window's own session is never left out, whatever its row says.
    s.apply({ type: "peer", at: NOW, session: session("vscode@laptop", { status: "offline", since: NOW - 30 * day, local: true }) });
    let days = 7;
    const nodes = new Nodes();
    const v = new MeshView(s, nodes, now, () => days);
    const buildbox = nodes.device("buildbox");
    const offline = nodes.offline("buildbox");
    expect(v.getChildren(buildbox)).toEqual([nodes.session("coder@buildbox"), offline]);
    expect(v.getChildren(offline)).toEqual([nodes.session("tester@buildbox")]);
    const row = item(v, offline);
    expect(row).toMatchObject({ label: "Offline (1)", id: "offline:buildbox", contextValue: "offline", description: "2 older not shown", collapsibleState: TreeItemCollapsibleState.Collapsed });
    expect((row.iconPath as ThemeIcon).id).toBe("history");
    expect(row.tooltip).toContain("Open Thread still shows each one's history.");
    expect(row.tooltip).toContain("2 more have not been seen for over 7 days and are not listed (the worldinmotion.hideOfflineAfterDays setting).");
    // The laptop's sessions are all live (its own offline row counts as this window's): no Offline row.
    expect(v.getChildren(nodes.device("laptop"))).toEqual([nodes.session("reviewer@laptop"), nodes.session("vscode@laptop")]);
    expect(v.getParent(nodes.session("tester@buildbox"))).toBe(offline);
    expect(v.getParent(offline)).toBe(buildbox);
    expect(v.getParent(nodes.session("coder@buildbox"))).toBe(buildbox);
    expect(v.getParent(nodes.session("gone@buildbox"))).toBe(buildbox);
    expect(v.getParent(nodes.lease("deploy"))).toBeUndefined();

    // A session left out is placed at its device's Offline row; a listed or unknown one at its own.
    expect(v.place("older@buildbox")).toBe(offline);
    expect(v.place("tester@buildbox")).toBe(nodes.session("tester@buildbox"));
    expect(v.place("gone@buildbox")).toBe(nodes.session("gone@buildbox"));

    days = 10;
    expect(v.getChildren(offline)).toEqual([nodes.session("old@buildbox"), nodes.session("tester@buildbox")]);
    expect(item(v, offline).tooltip).toContain("1 more has not been seen for over 10 days and is not listed");
    days = 1;
    s.apply({ type: "peer", at: NOW, session: session("tester@buildbox", { status: "offline", since: NOW - 2 * day }) });
    // Nothing offline is listed, but some are left out: the row stays, with no children to open.
    expect(item(v, offline)).toMatchObject({ label: "Offline (0)", description: "3 older not shown", collapsibleState: TreeItemCollapsibleState.None });
    expect(item(v, offline).tooltip).toContain("over 1 day and are not listed");
    expect(v.getChildren(offline)).toEqual([]);
    // 0 lists every one.
    days = 0;
    expect(v.getChildren(offline)).toHaveLength(3);
    expect(item(v, offline).description).toBeUndefined();
    expect(item(v, offline).tooltip).not.toContain("not listed");
    // No offline session at all: no Offline row.
    for (const a of ["old@buildbox", "older@buildbox", "tester@buildbox"]) s.apply({ type: "peer-removed", at: NOW, address: a });
    expect(v.getChildren(buildbox)).toEqual([nodes.session("coder@buildbox")]);
  });

  it("flags a session name used on more than one device (#276)", () => {
    const s = mesh();
    s.apply({ type: "peer", at: NOW, session: session("coder@laptop") });
    s.apply({ type: "peer", at: NOW, session: session("coder@attic", { status: "offline", since: NOW - 60_000 }) });
    s.apply({ type: "peer", at: NOW, session: session("tester@attic", { status: "offline", since: NOW - 30 * 24 * 60 * 60 * 1000 }) });
    const nodes = new Nodes();
    const v = new MeshView(s, nodes, now);
    const coder = item(v, nodes.session("coder@buildbox"));
    expect(coder.description).toBe("name also on attic, laptop · /srv/app · main");
    expect(coder.tooltip).toContain("coder@buildbox\nThe name coder is also used by coder@attic, coder@laptop. Send to the full address (name@device): wim refuses a bare name.\nKind:");
    expect(item(v, nodes.session("coder@laptop")).description).toBe("name also on attic, buildbox");
    // tester@attic has not been seen for 30 days, so it is not listed, and tester@buildbox is not flagged for it.
    expect(item(v, nodes.session("tester@buildbox")).description).toBe("");
    expect(item(v, nodes.session("reviewer@laptop")).tooltip).not.toContain("also used by");
  });

  it("fires a change on refresh", () => {
    const v = new MeshView(mesh(), new Nodes(), now);
    const fn = vi.fn();
    v.onDidChangeTreeData(fn);
    v.refresh();
    expect(fn).toHaveBeenCalledWith(undefined);
  });
});

describe("a session on standby (#401)", () => {
  const every = 15_000;
  const panel = "codex-panel@buildbox";
  const at = (status: "idle" | "busy" | "offline", check_in?: "standby" | "busy", last = NOW) =>
    session(panel, { kind: "cli", status, since: last, ...(check_in === undefined ? {} : { check_in: { state: check_in, every, last } }) });

  it("keeps its row in place between checks and changes only its icon, until it stops checking in", () => {
    const s = mesh();
    const nodes = new Nodes();
    const v = new MeshView(s, nodes, now);
    const row = nodes.session(panel);
    const look = () => {
      const i = item(v, row);
      return { list: v.getChildren(nodes.device("buildbox")), label: i.label, id: i.id, description: i.description, contextValue: i.contextValue, collapsibleState: i.collapsibleState };
    };
    const icon = (): string => {
      const i = item(v, row).iconPath as ThemeIcon;
      return `${i.id} ${i.color!.id}`;
    };
    s.apply({ type: "peer", at: NOW, session: at("idle") });
    const online = look();
    expect(online.list).toEqual([nodes.session("coder@buildbox"), row, nodes.offline("buildbox")]);
    expect(online.contextValue).toBe("session");
    expect(icon()).toBe("circle-filled testing.iconPassed");
    for (let n = 1; n <= 3; n += 1) {
      s.apply({ type: "peer", at: NOW, session: at("offline", "standby", NOW + n * every) });
      expect(look()).toEqual(online);
      expect(icon()).toBe("circle-filled charts.blue");
      s.apply({ type: "peer", at: NOW, session: at("idle", undefined, NOW + n * every) });
      expect(look()).toEqual(online);
      expect(icon()).toBe("circle-filled testing.iconPassed");
    }
    // A woken turn: busy in place too, connected or not.
    for (const status of ["idle", "offline"] as const) {
      s.apply({ type: "peer", at: NOW, session: at(status, "busy") });
      expect(look()).toEqual(online);
      expect(icon()).toBe("circle-filled charts.yellow");
    }
    // The client withdraws `check_in` once it is overdue: a plain offline row, under Offline, which can be forgotten.
    s.apply({ type: "peer", at: NOW, session: at("offline") });
    expect(v.getChildren(nodes.device("buildbox"))).toEqual([nodes.session("coder@buildbox"), nodes.offline("buildbox")]);
    expect(icon()).toBe("circle-outline disabledForeground");
    expect(look().contextValue).toBe("session.offline");
  });

  it("says in its tooltip how often it checks and when it last did", () => {
    const s = mesh();
    const nodes = new Nodes();
    const v = new MeshView(s, nodes, now);
    s.apply({ type: "peer", at: NOW, session: at("offline", "standby") });
    expect(item(v, nodes.session(panel)).tooltip).toMatch(/\nStandby, checks every 15 s, last check \d{4}-/);
    s.apply({ type: "peer", at: NOW, session: at("offline", "busy") });
    expect(item(v, nodes.session(panel)).tooltip).toMatch(/\nStatus: busy, checks every 15 s, last check \d{4}-/);
  });

  it("reads the same in the rooms view", () => {
    const s = mesh();
    s.apply({ type: "peer", at: NOW, session: { ...at("offline", "standby"), rooms: ["#ops"] } });
    const nodes = new Nodes();
    expect(item(new RoomsView(s, nodes, now), nodes.member("#ops", panel)).description).toBe("standby");
  });
});

describe("RoomsView", () => {
  it("lists rooms and members", () => {
    const s = mesh();
    s.apply({ type: "peer", at: NOW, session: session("solo@buildbox", { rooms: ["#one"] }) });
    const v = new RoomsView(s, new Nodes(), now);
    const rooms = v.getChildren();
    expect(rooms.map((r) => item(v, r).description)).toEqual(["1 member", "2 members"]);
    expect(item(v, rooms[1]!)).toMatchObject({ label: "#ops", contextValue: "room", id: "room:#ops" });
    const members = v.getChildren(rooms[1]!);
    expect(members.map((m) => [item(v, m).label, item(v, m).description])).toEqual([
      ["coder@buildbox", "idle"],
      ["reviewer@laptop", "busy"],
    ]);
    expect(v.getChildren(members[0]!)).toEqual([]);
    // Membership can change between a refresh and a draw.
    s.apply({ type: "peer-removed", at: NOW, address: "solo@buildbox" });
    s.apply({ type: "peer-removed", at: NOW, address: "coder@buildbox" });
    expect(item(v, rooms[0]!).description).toBe("0 members");
    expect(v.getChildren(rooms[0]!)).toEqual([]);
    expect(item(v, members[0]!).description).toBe("");
    expect(v.getParent(rooms[0]!)).toBeUndefined();
  });
});

describe("LeasesView", () => {
  it("lists leases with holder and time left, never the token", () => {
    const s = mesh();
    s.apply({ type: "lease", at: NOW, lease: { name: "old", holder: "a@b", token: 2, expires_at: NOW - 1 } });
    const v = new LeasesView(s, new Nodes(), now);
    const leases = v.getChildren();
    expect(leases.map((l) => [item(v, l).label, item(v, l).description])).toEqual([
      ["deploy", "coder@buildbox, 2 min left"],
      ["old", "a@b, expired"],
    ]);
    expect(item(v, leases[0]!).tooltip).not.toContain("987654321");
    expect(v.getChildren(leases[0]!)).toEqual([]);
    s.apply({ type: "lease-released", at: NOW, name: "old" });
    expect(item(v, leases[1]!).description).toBeUndefined();
  });
});

describe("HeldView", () => {
  it("says where a task held for a session that does not ask is approved", () => {
    const s = mesh();
    s.apply({ type: "held", at: NOW, op: "add", item: heldRow("h0", { at: NOW - 5, kind: "task", reason: "assignment" }) });
    const v = new HeldView(s, new Nodes(), now);
    const task = v.getChildren().flatMap((n) => v.getChildren(n))[0]!;
    expect(item(v, task).tooltip).toContain("A task from a device you trust, for a session that does not ask before it acts. Approve it in that session's /wim pane");
  });

  it("lists a set per sender, oldest first, each item under it with an inline-action context value", () => {
    const s = mesh();
    s.apply({ type: "held", at: NOW, op: "add", item: heldRow("h0", { at: NOW - 5, reason: "breaker", file: { name: "a.bin", size: 2048, mime: "x/y" } }) });
    const v = new HeldView(s, new Nodes(), now);
    // A client that does not group: each row is a set of its own.
    const sets = v.getChildren();
    expect(sets.map((n) => item(v, n).label)).toEqual(["From coder@buildbox", "From coder@buildbox"]);
    expect(item(v, sets[0]!)).toMatchObject({ contextValue: "heldSet", description: expect.stringMatching(/^1 message, \d\d:\d\d:\d\d$/), collapsibleState: TreeItemCollapsibleState.Expanded });
    expect((item(v, sets[0]!).iconPath as ThemeIcon).id).toBe("debug-pause");
    expect((item(v, sets[1]!).iconPath as ThemeIcon).id).toBe("inbox");
    const held = sets.flatMap((n) => v.getChildren(n));
    expect(held.map((h) => (h as { id: string }).id)).toEqual(["h0", "h1"]);
    expect(held.map((h) => v.getParent(h))).toEqual(sets);
    const file = item(v, held[0]!);
    expect(file).toMatchObject({ label: "coder@buildbox (msg)", description: "a.bin", contextValue: "held", id: "held:vscode@laptop:h0" });
    expect((file.iconPath as ThemeIcon).id).toBe("debug-pause");
    expect(file.tooltip).toContain("Held because the breaker paused this peer.");
    expect(file.tooltip).toContain("File: a.bin, 2.0 KiB, x/y");
    const plain = item(v, held[1]!);
    expect(plain.description).toBe("preview");
    expect(plain.tooltip).toContain("Held by this device's policy");
    expect(plain.tooltip).toContain("Preview (another agent's text):\npreview");
    expect(v.getChildren(held[0]!)).toEqual([]);
    expect(v.getParent(sets[0]!)).toBeUndefined();
    s.apply({ type: "held", at: NOW, op: "remove", item: heldRow("h1") });
    expect(item(v, held[1]!)).toMatchObject({ label: "(decided)", contextValue: undefined, id: "held:vscode@laptop:h1" });
    expect(item(v, sets[1]!)).toMatchObject({ label: "(decided)", contextValue: undefined });
    expect(v.getChildren(sets[1]!)).toEqual([]);
    expect(v.getParent(held[1]!)).toBeUndefined();
  });

  it("groups by the set the client names, with its title, count and span, and marks a CI notice that pins ids", () => {
    const set = { set: "device:dev-buildbox", set_title: "device buildbox (device id dev-buildbox)" };
    const s = mesh({ held: [heldRow("b", { at: NOW + 60_000, ...set }), heldRow("a", { ...set }), heldRow("c", { set: "ci:R1", set_title: "CI rule github  o/r", from: "ci:github:o/r", device: "", ci: "github, o/r, refs/heads/main", pins: "repositoryId=1 ownerId=2" })] });
    const v = new HeldView(s, new Nodes(), now);
    const sets = v.getChildren();
    expect(sets.map((n) => item(v, n).label)).toEqual(["From device buildbox (device id dev-buildbox)", "From CI rule github o/r"]);
    expect(item(v, sets[0]!).description).toMatch(/^2 messages, \d\d:\d\d:\d\d to \d\d:\d\d:\d\d$/);
    expect(item(v, sets[0]!).tooltip).toMatch(/^2 messages held from device buildbox \(device id dev-buildbox\), from .+ to .+\.\nApprove or Refuse shows them all together/);
    expect(item(v, sets[1]!).description).toMatch(/^1 CI notice, /);
    expect(v.getChildren(sets[0]!).map((h) => (h as { id: string }).id)).toEqual(["a", "b"]);
    const ci = item(v, v.getChildren(sets[1]!)[0]!);
    expect(ci.tooltip).toContain("Held by its CI rule.");
    expect(ci.tooltip).toContain("CI: github, o/r, refs/heads/main");
    expect(ci.tooltip).toContain("Approved only on its own, in a terminal: it pins repositoryId=1 ownerId=2");
  });

  it("shows a message held by two local sessions as two rows of one set", () => {
    const s = mesh({ held: [heldRow("x", { session: "agent@laptop", set: "device:b" }), heldRow("x", { set: "device:b" })] });
    const v = new HeldView(s, new Nodes(), now);
    const [set] = v.getChildren();
    const held = v.getChildren(set!);
    expect(item(v, set!).description).toMatch(/^1 message, /);
    expect(held.map((h) => item(v, h).tooltip)).toEqual([expect.stringContaining("For agent@laptop"), expect.stringContaining("For vscode@laptop")]);
    s.apply({ type: "held", at: NOW, op: "remove", item: heldRow("x", { session: "agent@laptop" }) });
    expect(held.map((h) => item(v, h).label)).toEqual(["(decided)", "coder@buildbox (msg)"]);
  });
});
