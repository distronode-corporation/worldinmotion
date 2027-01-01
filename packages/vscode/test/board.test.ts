// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// The Board group of the Mesh view, its number in the status bar, and its words against the client's.

import { describe, expect, it } from "vitest";
import { OFFLINE_SHOWN_MS as CLIENT_SHOWN_MS, otherRows } from "../../client/src/board.ts";
import { byNeed, stateText as clientState, STATE_LABEL, wordsText as clientWords, WORK_DOINGS, WORK_WHYS, type Shown } from "../../client/src/work.ts";
import { boardDevices, boardRows, needing, OFFLINE_SHOWN_MS, STATE, stateText, wordsText, type BoardSession } from "../src/board.ts";
import { BOARD_STATES, parseLine, sessionRow, type Work } from "../src/protocol.ts";
import { statusText } from "../src/status.ts";
import { Store } from "../src/state.ts";
import { MeshView, Nodes, type Node } from "../src/tree.ts";
import { ThemeIcon, TreeItemCollapsibleState, type TreeItem } from "./fake-vscode.ts";
import { mesh, NOW, session } from "./helpers.ts";

const MIN = 60_000;
const work = (over: Partial<Work> = {}): Work => ({ state: "working", since: NOW - 6 * MIN, seen: NOW - MIN, needs_person: false, ...over });
const item = (v: MeshView, n: Node): TreeItem => v.getTreeItem(n) as unknown as TreeItem;

describe("the words", () => {
  it("are the client's own, for every state, reason and activity, with and without a line", () => {
    for (const state of BOARD_STATES) {
      expect(STATE[state].label).toBe(STATE_LABEL[state]);
      for (const why of [undefined, ...WORK_WHYS, "said", "session", "silent", "not_shared"] as const) {
        for (const doing of [undefined, ...WORK_DOINGS]) {
          for (const said of [undefined, { text: "Fixing\u202e it", at: NOW - 3 * MIN }, { text: "Old", at: NOW - 90 * MIN, earlier: true as const }, { text: 'usage limit reached" (1 min ago)', at: NOW }]) {
            const w: Shown = { state, needs_person: false, since: NOW - 125 * MIN, ...(why === undefined ? {} : { why }), ...(doing === undefined ? {} : { doing }), ...(said === undefined ? {} : { said }), ...(why === "session" ? { waits_for: "web\u202e@laptop" } : {}) };
            expect([stateText(w, NOW), wordsText(w, NOW)], JSON.stringify(w)).toEqual([clientState(w, NOW), clientWords(w, NOW)]);
          }
        }
      }
    }
    for (const since of [undefined, NOW, NOW - 3 * 24 * 60 * MIN]) expect(stateText({ state: "idle", needs_person: false, ...(since === undefined ? {} : { since }) }, NOW)).toBe(clientState({ state: "idle", needs_person: false, ...(since === undefined ? {} : { since }) }, NOW));
    expect(wordsText(work({ why: "session" }), NOW)).toBe("for another session");
    expect(wordsText(work({ why: "constructor", doing: "toString" }), NOW)).toBe("");
  });

  it("lists rows in the client's order", () => {
    const works: Work[] = [work({ state: "offline" }), work({ state: "stopped", why: "interrupted" }), work({ state: "idle" }), work(), work(), work({ state: "needs_you", since: 9, needs_person: true }), work({ state: "stopped", why: "limit", since: 5, needs_person: true }), work({ state: "waiting" }), work({ state: "unknown" })];
    const rows = works.map((w, i) => session(`s${i}@laptop`, { work: w }));
    expect(boardRows([session("other@laptop"), ...rows], NOW).map((r) => r.address)).toEqual(byNeed(rows as never[]).map((r: { address: string }) => r.address));
    const { since: _since, ...none } = work({ needs_person: true });
    expect(boardRows([session("b@l", { work: none }), session("a@l", { work: none })], NOW).map((r) => r.address)).toEqual(["a@l", "b@l"]);
  });
});

describe("a session's work, parsed", () => {
  const row = (w: unknown) => sessionRow({ address: "a@b", kind: "k", status: "idle", since: 1, rooms: [], local: true, work: w });

  it("keeps the documented fields, and a state it does not know is unknown", () => {
    const full = { state: "needs_you", why: "session", doing: "edit", since: 1, seen: 2, said: { text: "x", at: 3, earlier: true }, waits_for: "c@d", needs_person: true };
    expect(row({ ...full, more: 1 }).work).toEqual(full);
    expect(row({ state: "dreaming", needs_person: false }).work).toEqual({ state: "unknown", needs_person: false });
    for (const bad of ["x", { state: "idle" }, { state: 1, needs_person: false }, { state: "idle", needs_person: false, said: "x" }]) expect(() => row(bad)).toThrow();
  });
});

describe("the Board group", () => {
  function board(): { store: Store; v: MeshView; nodes: Nodes } {
    const store = mesh();
    const nodes = new Nodes();
    return { store, nodes, v: new MeshView(store, nodes, () => NOW) };
  }

  it("is absent until a session's work is known, then first, with those that need the person first", () => {
    const { store, v, nodes } = board();
    expect(v.getChildren()[0]!.kind).toBe("device");
    store.apply({ type: "peer", at: NOW, session: session("web@laptop", { work: work({ said: { text: "Fixing $(bug) it", at: NOW - 3 * MIN } }), card: { cwd: "app", branch: "main" } }) });
    expect(v.getChildren()[0]).toBe(nodes.board());
    expect(item(v, nodes.board())).toMatchObject({ label: "Board", description: undefined, collapsibleState: TreeItemCollapsibleState.Expanded, accessibilityInformation: { label: "Board, no session needs you" } });
    expect(statusText(store).text).not.toContain("bell-dot");
    store.apply({ type: "peer", at: NOW, session: session("api@laptop", { work: work({ state: "needs_you", why: "permission", doing: "command", needs_person: true }) }) });
    expect(item(v, nodes.board())).toMatchObject({ description: "1 needs you", accessibilityInformation: { label: "Board, 1 needs you" } });
    const rows = v.getChildren(nodes.board());
    expect(rows).toEqual([nodes.boardRow("api@laptop"), nodes.boardRow("web@laptop")]);
    const [api, web] = rows.map((r) => item(v, r));
    expect(api).toMatchObject({ label: "api@laptop", description: "Waiting for you, 6 min · asks to run a command", collapsibleState: TreeItemCollapsibleState.Collapsed, accessibilityInformation: { label: "api@laptop, needs you, Waiting for you, 6 min · asks to run a command" } });
    expect((api!.iconPath as ThemeIcon).id).toBe("bell-dot");
    // A peer's words draw no icon.
    expect(web!.description).toBe('Working · Agent says "Fixing $ (bug) it" (3 min ago)');
    expect(statusText(store)).toMatchObject({ text: expect.stringContaining("$(bell-dot) 1"), tooltip: expect.stringContaining("Board: 1 needs you") });
    // Of more than one, in the plural.
    store.apply({ type: "peer", at: NOW, session: session("docs@laptop", { work: work({ state: "stopped", why: "limit", needs_person: true }) }) });
    expect(item(v, nodes.board())).toMatchObject({ description: "2 need you", accessibilityInformation: { label: "Board, 2 need you" } });
    expect(statusText(store)).toMatchObject({ text: expect.stringContaining("$(bell-dot) 2"), tooltip: expect.stringContaining("Board: 2 need you") });
  });

  it("keeps another device's offline session with its last line for as long as the relay lists it, as wim board does", () => {
    const store = mesh();
    const nodes = new Nodes();
    const v = new MeshView(store, nodes, () => NOW);
    const long = NOW - 5 * OFFLINE_SHOWN_MS;
    const gone = work({ state: "offline", since: long, said: { text: "Building the installer", at: long } });
    store.apply({ type: "peer", at: NOW, session: session("build@server", { status: "offline", since: long, card: { title: "Building the installer" }, work: gone }) });
    // One that never said anything about itself, and a session of this computer: not that long.
    store.apply({ type: "peer", at: NOW, session: session("once@server", { status: "offline", since: NOW - 2 * 3_600_000, work: work({ state: "offline", since: NOW - 2 * 3_600_000 }) }) });
    store.apply({ type: "peer", at: NOW, session: session("old@laptop", { local: true, status: "offline", since: long, card: { cwd: "app" }, work: gone }) });
    const rows = boardRows(store.sessions.values(), NOW);
    expect(rows.map((r) => r.address)).toEqual(["build@server"]);
    expect(wordsText(rows[0]!.work, NOW)).toBe('Agent says "Building the installer" (5 days ago)');
    // The client keeps the same ones of another device.
    expect(otherRows([...store.sessions.values()].filter((s) => !s.local && s.work !== undefined).map((s) => ({ ...s, sid: s.address })) as never, [], NOW).map((r) => r.address)).toEqual(["build@server"]);
  });

  it("leaves out a session offline for over a day, as wim board does, also when that comes with nothing but time", () => {
    expect(OFFLINE_SHOWN_MS).toBe(CLIENT_SHOWN_MS);
    const store = mesh();
    const nodes = new Nodes();
    let now = NOW;
    const v = new MeshView(store, nodes, () => now);
    const { since: _since, ...undated } = work({ state: "offline" });
    store.apply({ type: "peer", at: NOW, session: session("old@laptop", { local: true, status: "offline", work: work({ state: "offline", since: NOW - OFFLINE_SHOWN_MS }) }) });
    store.apply({ type: "peer", at: NOW, session: session("undated@laptop", { local: true, status: "offline", work: undated }) });
    store.apply({ type: "peer", at: NOW, session: session("waits@laptop", { work: work({ state: "needs_you", why: "question", since: NOW - 3 * OFFLINE_SHOWN_MS, needs_person: true }) }) });
    const listed = () => v.getChildren(nodes.board()).map((n) => (n as { address: string }).address);
    v.getChildren();
    expect(listed()).toEqual(["waits@laptop", "old@laptop", "undated@laptop"]);
    now += 1;
    expect(listed()).toEqual(["waits@laptop", "undated@laptop"]);
    expect(needing(store.sessions.values())).toBe(1);
    // With no row left, the group goes too.
    store.sessions.delete("waits@laptop");
    store.sessions.delete("undated@laptop");
    expect(v.getChildren().some((n) => n.kind === "board")).toBe(false);
  });

  it("keeps no node of a session that left the board, and the same node while it is on it", () => {
    const { store, v, nodes } = board();
    const kept = (nodes as unknown as { byKey: Map<string, Node> }).byKey;
    store.apply({ type: "peer", at: NOW, session: session("web@laptop", { work: work() }) });
    v.getChildren();
    const stays = nodes.boardRow("web@laptop");
    v.getChildren(stays);
    for (let i = 0; i < 20; i++) {
      const address = `s${i}@laptop`;
      store.apply({ type: "peer", at: NOW, session: session(address, { work: work() }) });
      for (const row of v.getChildren(v.getChildren()[0]!)) v.getChildren(row);
      store.sessions.delete(address);
    }
    v.getChildren();
    expect([...kept.values()].filter((n) => n.kind === "boardRow" || n.kind === "boardLine").every((n) => (n as { address: string }).address === "web@laptop")).toBe(true);
    expect(nodes.boardRow("web@laptop")).toBe(stays);
  });

  it("shows a peer's text on one line, wherever it stands", () => {
    const { store, v, nodes } = board();
    store.apply({ type: "peer", at: NOW, session: session("web@laptop", { work: work({ state: "waiting", why: "session", waits_for: "x@y\nBranch: a", said: { text: "a\nb\tc", at: NOW } }), card: { cwd: "app\nBranch: b", branch: "main\nSince: c" } }) });
    const row = item(v, nodes.boardRow("web@laptop"));
    expect(row.tooltip!.split("\n")).toEqual(["web@laptop", "Waiting, 6 min, for x@y Branch: a", 'Agent says "a b c" (under 1 min ago)', "Folder: app Branch: b", "Branch: main Since: c", expect.stringMatching(/^Since: \d/), expect.stringMatching(/^Last sign of life: /)]);
    expect(row.description).not.toContain("\n");
  });

  it("opens a row to what fits no line, and says when the session went", () => {
    const { store, v, nodes } = board();
    store.apply({ type: "peer", at: NOW, session: session("web@laptop", { work: work({ state: "waiting", why: "job", said: { text: "Building", at: NOW - 3 * MIN } }), card: { cwd: "app", branch: "main" } }) });
    const lines = v.getChildren(nodes.boardRow("web@laptop"));
    expect(lines.map((l) => item(v, l).label)).toEqual(["Waiting, 6 min, for a background job", 'Agent says "Building" (3 min ago)', "Folder: app", "Branch: main", expect.stringMatching(/^Since: \d{4}-/), expect.stringMatching(/^Last sign of life: \d{4}-/)]);
    expect(v.getChildren(lines[0]!)).toEqual([]);
    expect(v.getParent(lines[0]!)).toBe(nodes.boardRow("web@laptop"));
    expect(v.getParent(nodes.boardRow("web@laptop"))).toBe(nodes.board());
    expect(item(v, nodes.boardRow("web@laptop")).tooltip).toContain("web@laptop\nWaiting, 6 min, for a background job");
    store.apply({ type: "peer", at: NOW, session: session("web@laptop", { work: { state: "unknown", needs_person: false } }) });
    expect(v.getChildren(nodes.boardRow("web@laptop")).map((l) => item(v, l).label)).toEqual(["Unknown"]);
    expect((item(v, nodes.boardRow("web@laptop")).iconPath as ThemeIcon).id).toBe("question");
    store.sessions.delete("web@laptop");
    expect(item(v, nodes.boardRow("web@laptop"))).toMatchObject({ description: "gone", collapsibleState: TreeItemCollapsibleState.None });
    expect(v.getChildren(nodes.boardRow("web@laptop"))).toEqual([]);
    expect(item(v, lines[0]!).label).toBe("");
  });

  it("groups by device when there is more than one, this one first, each with how many are busy", () => {
    const { store, v, nodes } = board();
    const add = (address: string, w: Partial<Work>) => store.apply({ type: "peer", at: NOW, session: session(address, { work: work(w) }) });
    add("web@laptop", {});
    expect(v.getParent(nodes.boardRow("web@laptop"))).toBe(nodes.board());
    add("api@buildbox", { state: "needs_you", why: "question", needs_person: true });
    add("tests@buildbox", { state: "no_news", needs_person: true });
    add("old@attic", { state: "offline" });
    expect(v.getChildren(nodes.board())).toEqual([nodes.boardDevice("laptop"), nodes.boardDevice("attic"), nodes.boardDevice("buildbox")]);
    const [laptop, attic, buildbox] = v.getChildren(nodes.board()).map((n) => item(v, n));
    expect(laptop).toMatchObject({ label: "laptop", description: "1 of 1 busy", collapsibleState: TreeItemCollapsibleState.Expanded });
    expect(attic).toMatchObject({ description: "", accessibilityInformation: { label: "attic, nothing runs" } });
    expect(buildbox).toMatchObject({ description: "1 of 2 busy, 2 need you", accessibilityInformation: { label: "buildbox, 1 of 2 busy, 2 need you" } });
    expect(v.getChildren(nodes.boardDevice("buildbox"))).toHaveLength(2);
    expect(v.getParent(nodes.boardRow("api@buildbox"))).toBe(nodes.boardDevice("buildbox"));
    expect(v.getParent(nodes.boardDevice("buildbox"))).toBe(nodes.board());
    store.apply({ type: "board", at: NOW, board: { share: false, slots: { buildbox: 5 } } });
    expect(item(v, nodes.boardDevice("buildbox")).description).toBe("1 of 5 busy, 2 need you");
  });

  it("lists the devices by name, whichever session came first", () => {
    const rows = ["a@server", "a@attic", "a@laptop", "a@desk"].map((x) => session(x, { work: work() })) as BoardSession[];
    for (const list of [rows, [...rows].reverse()]) expect(boardDevices(list, "laptop", {}).map((d) => d.device)).toEqual(["laptop", "attic", "desk", "server"]);
  });

  it("offers sharing where another device could see it, and says why it cannot be turned on", () => {
    const { store, v, nodes } = board();
    store.apply({ type: "peer", at: NOW, session: session("web@laptop", { work: work() }) });
    const last = () => v.getChildren(nodes.board()).at(-1)!;
    // A client that knows no sharing.
    expect(last().kind).toBe("boardRow");
    store.apply({ type: "board", at: NOW, board: { share: false, slots: {} } });
    expect(last()).toBe(nodes.boardShare());
    expect(v.getParent(nodes.boardShare())).toBe(nodes.board());
    expect(item(v, last())).toMatchObject({ description: "off", command: { command: "worldinmotion.boardShare", title: "Share" } });
    store.apply({ type: "board", at: NOW, board: { share: true, slots: {} } });
    expect(item(v, last())).toMatchObject({ label: "Shared with your trusted devices", description: "on", command: { title: "Stop Sharing" } });
    store.apply({ type: "board", at: NOW, board: { share: false, off: "share_cards", slots: {} } });
    expect(item(v, last()).description).toContain("share_cards is false");
    expect(item(v, last()).command).toBeUndefined();
    store.devices.delete("buildbox");
    expect(last().kind).toBe("boardRow");
    store.reset();
    expect(item(v, nodes.boardShare()).description).toBe("off");
    expect(item(v, nodes.boardDevice("laptop")).description).toBe("");
  });

  it("parses the board's settings, and refuses slots that are no numbers", () => {
    const line = (o: object) => parseLine(JSON.stringify({ v: 1, type: "board", at: 5, ...o }));
    expect(line({ share: true, slots: { a: 3 }, more: 1 })).toEqual({ kind: "event", event: { type: "board", at: 5, board: { share: true, slots: { a: 3 } } } });
    expect(line({ share: false, off: "share_cards", slots: {} })).toMatchObject({ event: { board: { share: false, off: "share_cards" } } });
    for (const bad of [{ share: true }, { share: "yes", slots: {} }, { share: true, slots: { a: "3" } }]) expect(line(bad).kind).toBe("invalid");
  });
});
