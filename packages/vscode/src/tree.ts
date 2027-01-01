// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// The tree views: Mesh (devices, then their sessions), Rooms, Leases, Held and CI rules. Every label,
// description and tooltip is a plain string; peer text goes through `oneLine` or `visible` and
// `noIcons`, so it is never read as Markdown, a link or an icon.

import * as vscode from "vscode";
import { clock, deviceOf, duration, nameOf, noIcons, oneLine, size, stamp, visible } from "./display.ts";
import { boardDetails, boardDevices, boardRows, busyText, needText, STATE, stateText, wordsText, type BoardSession } from "./board.ts";
import type { Policy, SessionRow } from "./protocol.ts";
import { heldKey, heldSetKey, presenceOf, type HeldSet, type Store } from "./state.ts";

export type DeviceNode = { kind: "device"; name: string };
export type SessionNode = { kind: "session"; address: string };
/** A device's offline sessions, collapsed under one row so the live ones stand out. */
export type OfflineNode = { kind: "offline"; device: string };
export type RoomNode = { kind: "room"; name: string };
export type MemberNode = { kind: "member"; room: string; address: string };
export type LeaseNode = { kind: "lease"; name: string };
export type HeldNode = { kind: "held"; session: string; id: string };
/** The items held from one sending device, or under one CI rule: decided together. */
export type HeldSetNode = { kind: "heldSet"; key: string };
/** One CI rule (`ci-list`), by its id. */
export type CiRuleNode = { kind: "ciRule"; id: string };
/** The Board group, first in the Mesh view, one session on it, and one line of that session's details. */
export type BoardNode = { kind: "board" };
export type BoardRowNode = { kind: "boardRow"; address: string };
/** A device's sessions on the board, when it lists more than one device; and the row that turns sharing on or off. */
export type BoardDeviceNode = { kind: "boardDevice"; name: string };
export type BoardShareNode = { kind: "boardShare" };
export type BoardLineNode = { kind: "boardLine"; address: string; line: number };
export type Node = BoardNode | BoardDeviceNode | BoardShareNode | BoardRowNode | BoardLineNode | DeviceNode | SessionNode | OfflineNode | RoomNode | MemberNode | LeaseNode | HeldNode | HeldSetNode | CiRuleNode;

/**
 * Every node handed to VS Code comes from here, and the same key always gives the same object.
 * A command that acts for the person accepts only nodes from this set, so another extension
 * cannot invent one by passing a look-alike object to `executeCommand`.
 */
export class Nodes {
  private readonly byKey = new Map<string, Node>();
  private readonly issued = new WeakSet<object>();

  private get<N extends Node>(key: string, make: () => N): N {
    let n = this.byKey.get(key);
    if (n === undefined) {
      n = make();
      this.byKey.set(key, n);
      this.issued.add(n);
    }
    return n as N;
  }

  board(): BoardNode {
    return this.get("b", () => ({ kind: "board" }));
  }
  boardDevice(name: string): BoardDeviceNode {
    return this.get(`bd\n${name}`, () => ({ kind: "boardDevice", name }));
  }
  boardShare(): BoardShareNode {
    return this.get("bs", () => ({ kind: "boardShare" }));
  }
  boardRow(address: string): BoardRowNode {
    return this.get(`br\n${address}`, () => ({ kind: "boardRow", address }));
  }
  boardLine(address: string, line: number): BoardLineNode {
    return this.get(`bl\n${line}\n${address}`, () => ({ kind: "boardLine", address, line }));
  }
  device(name: string): DeviceNode {
    return this.get(`d\n${name}`, () => ({ kind: "device", name }));
  }
  session(address: string): SessionNode {
    return this.get(`s\n${address}`, () => ({ kind: "session", address }));
  }
  offline(device: string): OfflineNode {
    return this.get(`o\n${device}`, () => ({ kind: "offline", device }));
  }
  room(name: string): RoomNode {
    return this.get(`r\n${name}`, () => ({ kind: "room", name }));
  }
  member(room: string, address: string): MemberNode {
    return this.get(`m\n${room}\n${address}`, () => ({ kind: "member", room, address }));
  }
  lease(name: string): LeaseNode {
    return this.get(`l\n${name}`, () => ({ kind: "lease", name }));
  }
  /** A held row: one message held by two local sessions is two rows. */
  held(session: string, id: string): HeldNode {
    return this.get(`h\n${heldKey({ session, id })}`, () => ({ kind: "held", session, id }));
  }
  heldSet(key: string): HeldSetNode {
    return this.get(`hs\n${key}`, () => ({ kind: "heldSet", key }));
  }
  ciRule(id: string): CiRuleNode {
    return this.get(`ci\n${id}`, () => ({ kind: "ciRule", id }));
  }

  /** Forgets the board nodes of sessions no longer on it, so that a window open for weeks keeps none for each that ended. */
  keepBoard(addresses: ReadonlySet<string>): void {
    for (const [key, n] of this.byKey) if ((n.kind === "boardRow" || n.kind === "boardLine") && !addresses.has(n.address)) this.byKey.delete(key);
  }

  /** `x` if it is a node this extension issued with the given kind. */
  ours<K extends Node["kind"]>(x: unknown, kind: K): Extract<Node, { kind: K }> | undefined {
    return typeof x === "object" && x !== null && this.issued.has(x) && (x as Node).kind === kind ? (x as Extract<Node, { kind: K }>) : undefined;
  }
}

export const POLICY_LABEL: Record<Policy, string> = {
  deliver: "trusted",
  "deliver-relayed": "trusted, relayed text too",
  hold: "held for you",
  refuse: "refused",
};

const POLICY_ICON: Record<Policy, string> = {
  deliver: "pass",
  "deliver-relayed": "pass-filled",
  hold: "inbox",
  refuse: "circle-slash",
};

/** A plain-string tooltip, with icon syntax broken in case a hover renders it. */
function lines(...parts: (string | undefined)[]): string {
  return noIcons(parts.filter((p) => p !== undefined).join("\n"));
}

/** One provider per view; `refresh` redraws it from the store. */
abstract class View implements vscode.TreeDataProvider<Node> {
  private readonly emitter = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;

  protected readonly store: Store;
  protected readonly nodes: Nodes;
  protected readonly now: () => number;

  constructor(store: Store, nodes: Nodes, now: () => number) {
    this.store = store;
    this.nodes = nodes;
    this.now = now;
  }

  refresh(): void {
    this.emitter.fire(undefined);
  }

  abstract getChildren(node?: Node): Node[];
  abstract getTreeItem(node: Node): vscode.TreeItem;

  getParent(_node: Node): Node | undefined {
    return undefined;
  }

  dispose(): void {
    this.emitter.dispose();
  }
}

/** The default of `worldinmotion.hideOfflineAfterDays`: offline sessions older than this are not listed. */
export const HIDE_OFFLINE_AFTER_DAYS = 7;

/**
 * First the Board, when the client knows what any session does: each such session with its state and
 * its agent's line, those that need the person first (board.ts). Then, under each device, its live sessions, then one collapsed "Offline (n)" row holding the sessions
 * that are offline. An offline session not seen for `days()` days (the setting; 0 keeps them all)
 * is not listed at all; its history and threads stay.
 */
export class MeshView extends View {
  private readonly days: () => number;

  constructor(store: Store, nodes: Nodes, now: () => number, days: () => number = () => HIDE_OFFLINE_AFTER_DAYS) {
    super(store, nodes, now);
    this.days = days;
  }

  /** A device's sessions the tree lists: live ones, offline ones, and how many were left out. */
  private split(device: string): { live: SessionRow[]; offline: SessionRow[]; hidden: number } {
    const now = this.now();
    const days = this.days();
    const all = this.store.sessionsOn(device);
    const listed = all.filter((s) => !this.store.agedOut(s, now, days));
    return { live: listed.filter((s) => !this.tucked(s)), offline: listed.filter((s) => this.tucked(s)), hidden: all.length - listed.length };
  }

  /**
   * Whether a session goes under its device's Offline row: offline, and not this window's own. One
   * that checks in stays with the live ones between its checks, so its row never moves.
   */
  private tucked(s: SessionRow): boolean {
    return presenceOf(s) === "offline" && s.address !== this.store.self;
  }

  getChildren(node?: Node): Node[] {
    if (node === undefined) this.nodes.keepBoard(new Set(this.board().map((s) => s.address)));
    if (node === undefined) return [...(this.board().length === 0 ? [] : [this.nodes.board()]), ...this.store.deviceNames().map((d) => this.nodes.device(d))];
    if (node.kind === "board") {
      const devices = this.devices();
      const rows: Node[] = devices.length > 1 ? devices.map((d) => this.nodes.boardDevice(d.device)) : this.board().map((s) => this.nodes.boardRow(s.address));
      // Offered where another device could see it; a client that does not know sharing says nothing of it.
      return this.store.board === undefined || this.store.devices.size < 2 ? rows : [...rows, this.nodes.boardShare()];
    }
    if (node.kind === "boardDevice") return this.board().filter((s) => deviceOf(s.address) === node.name).map((s) => this.nodes.boardRow(s.address));
    if (node.kind === "boardRow") return this.details(node.address).map((_, i) => this.nodes.boardLine(node.address, i));
    if (node.kind === "device") {
      const { live, offline, hidden } = this.split(node.name);
      const rows: Node[] = live.map((s) => this.nodes.session(s.address));
      return offline.length + hidden > 0 ? [...rows, this.nodes.offline(node.name)] : rows;
    }
    if (node.kind === "offline") return this.split(node.device).offline.map((s) => this.nodes.session(s.address));
    return [];
  }

  private board(): BoardSession[] {
    return boardRows(this.store.sessions.values(), this.now());
  }

  private devices(): { device: string; busy: number; of: number }[] {
    const here = [...this.store.devices.values()].find((d) => d.self)?.name;
    return boardDevices(this.board(), here, this.store.board?.slots ?? {});
  }

  private boardDeviceItem(node: BoardDeviceNode): vscode.TreeItem {
    const busy = this.devices().filter((d) => d.device === node.name).map(busyText).join("");
    const need = needText(this.board().filter((s) => deviceOf(s.address) === node.name && s.work.needs_person).length);
    const item = new vscode.TreeItem(noIcons(oneLine(node.name, 64)), vscode.TreeItemCollapsibleState.Expanded);
    item.id = `board-device:${node.name}`;
    item.contextValue = "boardDevice";
    item.description = [busy, need].filter((x) => x !== "").join(", ");
    item.iconPath = new vscode.ThemeIcon("vm");
    item.tooltip = lines(`Sessions on ${oneLine(node.name, 64)}.`, `To count them of a number you choose: wim board slots ${oneLine(node.name, 64)} <n>. It limits nothing.`);
    item.accessibilityInformation = { label: `${oneLine(node.name, 64)}, ${item.description === "" ? "nothing runs" : item.description}` };
    return item;
  }

  private boardShareItem(): vscode.TreeItem {
    const b = this.store.board;
    const on = b?.share === true;
    const item = new vscode.TreeItem(on ? "Shared with your trusted devices" : "Share with your other devices...", vscode.TreeItemCollapsibleState.None);
    item.id = "board-share";
    item.contextValue = "boardShare";
    item.description = on ? "on" : b?.off === undefined ? "off" : "off: share_cards is false in mesh.json";
    item.iconPath = new vscode.ThemeIcon(on ? "broadcast" : "circle-slash");
    item.tooltip = lines(on ? "What the sessions on this device do is shared with the devices you trust. Click to turn that off, in a terminal." : "What the sessions on this device do stays on it. Click to share it with the devices you trust: a terminal shows what that means and asks first.");
    item.accessibilityInformation = { label: `${item.label as string}, ${item.description}` };
    if (b?.off === undefined) item.command = { command: "worldinmotion.boardShare", title: on ? "Stop Sharing" : "Share" };
    return item;
  }

  /** What a board row says when it is opened: every detail that fits no line. */
  private details(address: string): string[] {
    const s = this.board().find((r) => r.address === address);
    return s === undefined ? [] : boardDetails(s, this.now()).filter((x) => x !== undefined).slice(1);
  }

  private boardItem(): vscode.TreeItem {
    const rows = this.board();
    const need = needText(rows.filter((r) => r.work.needs_person).length);
    const item = new vscode.TreeItem("Board", vscode.TreeItemCollapsibleState.Expanded);
    item.id = "board";
    item.description = need === "" ? undefined : need;
    item.iconPath = new vscode.ThemeIcon("dashboard");
    item.contextValue = "board";
    item.tooltip = lines("What each agent session does: on this computer, and on your other devices where sharing is on. Open a row for its details. `wim board` shows the same in a terminal.", need === "" ? "No session needs you." : `${need}: they come first.`);
    item.accessibilityInformation = { label: `Board, ${need === "" ? "no session needs you" : need}` };
    return item;
  }

  private boardRowItem(node: BoardRowNode): vscode.TreeItem {
    const s = this.board().find((r) => r.address === node.address);
    const item = new vscode.TreeItem(noIcons(oneLine(node.address, 80)), s === undefined ? vscode.TreeItemCollapsibleState.None : vscode.TreeItemCollapsibleState.Collapsed);
    item.id = `board:${node.address}`;
    item.contextValue = "boardRow";
    if (s === undefined) {
      item.description = "gone";
      return item;
    }
    const { icon, color } = STATE[s.work.state];
    const said = [stateText(s.work, this.now()), wordsText(s.work, this.now())].filter((x) => x !== "").join(" · ");
    item.description = noIcons(said);
    item.iconPath = new vscode.ThemeIcon(icon, color === undefined ? undefined : new vscode.ThemeColor(color));
    item.tooltip = lines(...boardDetails(s, this.now()));
    item.accessibilityInformation = { label: `${oneLine(s.address, 250)}, ${s.work.needs_person ? "needs you, " : ""}${said}` };
    return item;
  }

  /** One line of a row's details; empty for one that went as the tree was drawn. */
  private boardLineItem(node: BoardLineNode): vscode.TreeItem {
    const item = new vscode.TreeItem(noIcons(this.details(node.address)[node.line] ?? ""), vscode.TreeItemCollapsibleState.None);
    item.id = `board:${node.address}:${node.line}`;
    item.contextValue = "boardLine";
    return item;
  }

  /**
   * Where the tree shows a session: its own row, or, for one left out for its age, its device's
   * Offline row (whose hover says why), so a click in the Activity graph still lands somewhere.
   */
  place(address: string): SessionNode | OfflineNode {
    const s = this.store.sessions.get(address);
    return s !== undefined && this.store.agedOut(s, this.now(), this.days()) ? this.nodes.offline(deviceOf(address)) : this.nodes.session(address);
  }

  override getParent(node: Node): Node | undefined {
    if (node.kind === "boardDevice" || node.kind === "boardShare") return this.nodes.board();
    if (node.kind === "boardRow") return this.devices().length > 1 ? this.nodes.boardDevice(deviceOf(node.address)) : this.nodes.board();
    if (node.kind === "boardLine") return this.nodes.boardRow(node.address);
    if (node.kind === "offline") return this.nodes.device(node.device);
    if (node.kind !== "session") return undefined;
    const s = this.store.sessions.get(node.address);
    return s !== undefined && this.tucked(s) ? this.nodes.offline(deviceOf(node.address)) : this.nodes.device(deviceOf(node.address));
  }

  getTreeItem(node: Node): vscode.TreeItem {
    if (node.kind === "board") return this.boardItem();
    if (node.kind === "boardDevice") return this.boardDeviceItem(node);
    if (node.kind === "boardShare") return this.boardShareItem();
    if (node.kind === "boardRow") return this.boardRowItem(node);
    if (node.kind === "boardLine") return this.boardLineItem(node);
    if (node.kind === "device") return this.deviceItem(node);
    if (node.kind === "offline") return this.offlineItem(node);
    return this.sessionItem(node as SessionNode);
  }

  private offlineItem(node: OfflineNode): vscode.TreeItem {
    const { offline, hidden } = this.split(node.device);
    const days = this.days();
    const item = new vscode.TreeItem(`Offline (${offline.length})`, offline.length === 0 ? vscode.TreeItemCollapsibleState.None : vscode.TreeItemCollapsibleState.Collapsed);
    item.id = `offline:${node.device}`;
    item.iconPath = new vscode.ThemeIcon("history");
    item.contextValue = "offline";
    item.description = hidden === 0 ? undefined : `${hidden} older not shown`;
    item.tooltip = lines(
      `Sessions on ${visible(node.device)} that are offline now. Messages to one wait at the relay (24 hours by default). Open Thread still shows each one's history.`,
      hidden === 0 ? undefined : `${hidden} more ${hidden === 1 ? "has" : "have"} not been seen for over ${days} ${days === 1 ? "day" : "days"} and ${hidden === 1 ? "is" : "are"} not listed (the worldinmotion.hideOfflineAfterDays setting).`,
    );
    return item;
  }

  private deviceItem(node: DeviceNode): vscode.TreeItem {
    const row = this.store.devices.get(node.name);
    const item = new vscode.TreeItem(noIcons(oneLine(node.name, 64)), vscode.TreeItemCollapsibleState.Expanded);
    item.id = `device:${node.name}`;
    if (row === undefined) {
      item.description = "not in the roster";
      item.iconPath = new vscode.ThemeIcon("question");
      item.contextValue = "device.unknown";
      item.tooltip = lines(`Device ${visible(node.name)}`, "Sessions name this device, but the roster you hold does not list it.");
      return item;
    }
    const parts = [row.self ? "this device" : POLICY_LABEL[row.policy], row.role === "admin" ? "admin" : undefined];
    item.description = parts.filter((p) => p !== undefined).join(", ");
    item.iconPath = new vscode.ThemeIcon(row.self ? "vm" : POLICY_ICON[row.policy]);
    item.contextValue = row.self ? "device.self" : "device";
    item.tooltip = lines(
      `Device ${visible(row.name)}${row.self ? " (this device)" : ""}`,
      `Role: ${row.role}`,
      row.self ? undefined : `Inbound policy: ${row.policy} (${POLICY_LABEL[row.policy]})`,
      `Id: ${visible(row.id)}`,
    );
    return item;
  }

  private sessionItem(node: SessionNode): vscode.TreeItem {
    const s = this.store.sessions.get(node.address);
    const item = new vscode.TreeItem(noIcons(oneLine(nameOf(node.address), 64)), vscode.TreeItemCollapsibleState.None);
    item.id = `session:${node.address}`;
    item.command = { command: "worldinmotion.openThread", title: "Open Thread", arguments: [node] };
    if (s === undefined) {
      item.description = "gone";
      item.iconPath = new vscode.ThemeIcon("circle-outline");
      item.contextValue = "session";
      return item;
    }
    const pause = this.store.pause(s.address, this.now());
    const self = s.address === this.store.self;
    const presence = presenceOf(s);
    const where = [s.card?.cwd, s.card?.branch].filter((x) => x !== undefined && x !== "").map((x) => oneLine(x!, 80));
    // The same name on another device: a bare name could mean either, so the tree says so.
    const others = (this.store.sharedNames(this.now(), this.days()).get(nameOf(s.address)) ?? []).filter((a) => a !== s.address);
    const shared = others.length === 0 ? undefined : `name also on ${others.map((a) => oneLine(deviceOf(a), 32)).join(", ")}`;
    item.description = noIcons([shared, pause === undefined ? undefined : "paused", self ? "this window" : undefined, ...where].filter((x) => x !== undefined).join(" · "));
    item.iconPath =
      pause !== undefined
        ? new vscode.ThemeIcon("debug-pause", new vscode.ThemeColor("list.warningForeground"))
        : presence === "idle"
          ? new vscode.ThemeIcon("circle-filled", new vscode.ThemeColor("testing.iconPassed"))
          : presence === "busy"
            ? new vscode.ThemeIcon("circle-filled", new vscode.ThemeColor("charts.yellow"))
            : presence === "standby"
              ? new vscode.ThemeIcon("circle-filled", new vscode.ThemeColor("charts.blue"))
              : new vscode.ThemeIcon("circle-outline", new vscode.ThemeColor("disabledForeground"));
    // An offline session (never this window's own) can be forgotten on this device, paused or not.
    const forgettable = presence === "offline" && !self ? ".offline" : "";
    item.contextValue = `${pause === undefined ? "session" : "session.paused"}${forgettable}`;
    item.tooltip = lines(
      visible(s.address),
      others.length === 0
        ? undefined
        : `The name ${visible(nameOf(s.address))} is also used by ${others.map(visible).join(", ")}. Send to the full address (name@device): wim refuses a bare name.`,
      `Kind: ${visible(s.kind)}`,
      s.check_in !== undefined
        ? `${s.check_in.state === "busy" ? "Status: busy" : "Standby"}, checks every ${Math.round(s.check_in.every / 1000)} s, last check ${stamp(s.check_in.last)}`
        : s.status === "offline" ? `Offline, last seen ${stamp(s.since)}` : `Status: ${s.status} since ${stamp(s.since)}`,
      s.rooms.length > 0 ? `Rooms: ${s.rooms.map(visible).join(", ")}` : undefined,
      s.client === undefined ? undefined : `Client: ${oneLine(`${s.client.name} ${s.client.version}`, 1000)}`,
      s.card?.title === undefined ? undefined : `Title: ${oneLine(s.card.title, 250)}`,
      s.card?.cwd === undefined ? undefined : `Directory: ${oneLine(s.card.cwd, 600)}`,
      s.card?.branch === undefined ? undefined : `Branch: ${oneLine(s.card.branch, 300)}`,
      pause === undefined
        ? undefined
        : `Paused by the breaker${pause.reason === undefined ? "" : ` (${pause.reason})`} at ${stamp(pause.at)}${pause.until === undefined ? "" : `, until ${stamp(pause.until)}`}`,
    );
    return item;
  }
}

export class RoomsView extends View {
  getChildren(node?: Node): Node[] {
    if (node === undefined) return [...this.store.rooms.keys()].sort().map((r) => this.nodes.room(r));
    if (node.kind === "room") return [...(this.store.rooms.get(node.name) ?? [])].sort().map((a) => this.nodes.member(node.name, a));
    return [];
  }

  getTreeItem(node: Node): vscode.TreeItem {
    if (node.kind === "room") {
      const members = this.store.rooms.get(node.name) ?? [];
      const item = new vscode.TreeItem(noIcons(oneLine(node.name, 64)), vscode.TreeItemCollapsibleState.Collapsed);
      item.id = `room:${node.name}`;
      item.description = `${members.length} ${members.length === 1 ? "member" : "members"}`;
      item.iconPath = new vscode.ThemeIcon("comment-discussion");
      item.contextValue = "room";
      item.command = { command: "worldinmotion.openThread", title: "Open Thread", arguments: [node] };
      return item;
    }
    const m = node as MemberNode;
    const s = this.store.sessions.get(m.address);
    const item = new vscode.TreeItem(noIcons(oneLine(m.address, 80)), vscode.TreeItemCollapsibleState.None);
    item.id = `member:${m.room}:${m.address}`;
    item.description = s === undefined ? "" : presenceOf(s);
    item.iconPath = new vscode.ThemeIcon("account");
    item.contextValue = "member";
    return item;
  }
}

export class LeasesView extends View {
  getChildren(node?: Node): Node[] {
    if (node !== undefined) return [];
    return [...this.store.leases.keys()].sort().map((l) => this.nodes.lease(l));
  }

  getTreeItem(node: Node): vscode.TreeItem {
    const name = (node as LeaseNode).name;
    const l = this.store.leases.get(name);
    const item = new vscode.TreeItem(noIcons(oneLine(name, 64)), vscode.TreeItemCollapsibleState.None);
    item.id = `lease:${name}`;
    item.iconPath = new vscode.ThemeIcon("lock");
    item.contextValue = "lease";
    if (l === undefined) return item;
    const left = l.expires_at - this.now();
    item.description = noIcons(`${oneLine(l.holder, 64)}, ${left > 0 ? `${duration(left)} left` : "expired"}`);
    // The token is the holder's proof of the lease; it is not shown.
    item.tooltip = lines(`Lease ${visible(name)}`, `Held by ${visible(l.holder)}`, `Expires at ${stamp(l.expires_at)}`);
    return item;
  }
}

export class HeldView extends View {
  getChildren(node?: Node): Node[] {
    const sets = this.store.heldSets();
    if (node === undefined) return sets.map((set) => this.nodes.heldSet(set.key));
    if (node.kind !== "heldSet") return [];
    return (sets.find((set) => set.key === node.key)?.rows ?? []).map((h) => this.nodes.held(h.session, h.id));
  }

  /** A held row's parent is its set, so a row can be revealed. */
  override getParent(node: Node): Node | undefined {
    const h = node.kind === "held" ? this.store.held.get(heldKey(node)) : undefined;
    return h === undefined ? undefined : this.nodes.heldSet(heldSetKey(h));
  }

  getTreeItem(node: Node): vscode.TreeItem {
    if (node.kind === "heldSet") return setItem(node, this.store.heldSets().find((set) => set.key === node.key));
    const held = node as HeldNode;
    const h = this.store.held.get(heldKey(held));
    const id = `held:${held.session}:${held.id}`;
    if (h === undefined) {
      const gone = new vscode.TreeItem("(decided)", vscode.TreeItemCollapsibleState.None);
      gone.id = id;
      return gone;
    }
    const item = new vscode.TreeItem(noIcons(`${oneLine(h.from, 80)} (${h.kind})`), vscode.TreeItemCollapsibleState.None);
    item.id = id;
    item.description = noIcons(h.file === undefined ? oneLine(h.preview, 120) : oneLine(h.file.name, 120));
    item.iconPath = new vscode.ThemeIcon(h.reason === "breaker" ? "debug-pause" : "mail");
    item.contextValue = "held";
    item.tooltip = lines(
      `From ${visible(h.from)} on device ${visible(h.device)}`,
      `For ${visible(h.session)}, ${h.kind}, ${stamp(h.at)}`,
      h.reason === "breaker" ? "Held because the breaker paused this peer." : h.reason === "assignment" ? "A task from a device you trust, for a session that does not ask before it acts. Approve it in that session's /wim pane, or here once this device's keys are in the signer." : h.ci === undefined ? "Held by this device's policy for the sending device." : "Held by its CI rule.",
      h.ci === undefined ? undefined : `CI: ${visible(h.ci)}`,
      h.pins === undefined ? undefined : `Approved only on its own, in a terminal: it pins ${visible(h.pins)}`,
      h.file === undefined ? undefined : `File: ${visible(h.file.name)}, ${size(h.file.size)}, ${visible(h.file.mime)}`,
      "",
      "Preview (another agent's text):",
      visible(h.preview),
    );
    return item;
  }
}

/** What a set holds, in words: "3 messages", "1 CI notice". */
export function setCount(set: HeldSet): string {
  const n = set.ids.length;
  return `${n} ${set.rows[0]!.ci === undefined ? "message" : "CI notice"}${n === 1 ? "" : "s"}`;
}

/** When a set's items arrived: one time, or the first and the last. */
export function setSpan(set: HeldSet): string {
  return set.first === set.last ? `at ${stamp(set.first)}` : `from ${stamp(set.first)} to ${stamp(set.last)}`;
}

/** A set's row: who it is from, how many and when; its items are its children. */
function setItem(node: HeldSetNode, set: HeldSet | undefined): vscode.TreeItem {
  const id = `heldSet:${node.key}`;
  if (set === undefined) {
    const gone = new vscode.TreeItem("(decided)", vscode.TreeItemCollapsibleState.None);
    gone.id = id;
    return gone;
  }
  const item = new vscode.TreeItem(noIcons(`From ${oneLine(set.title, 100)}`), vscode.TreeItemCollapsibleState.Expanded);
  item.id = id;
  item.description = `${setCount(set)}, ${set.first === set.last ? clock(set.first) : `${clock(set.first)} to ${clock(set.last)}`}`;
  item.iconPath = new vscode.ThemeIcon(set.rows.some((h) => h.reason === "breaker") ? "debug-pause" : "inbox");
  item.contextValue = "heldSet";
  item.tooltip = lines(`${setCount(set)} held from ${visible(set.title)}, ${setSpan(set)}.`, "Approve or Refuse shows them all together, then decides them as one.");
  return item;
}

/**
 * The device's CI rules (SPEC section 18): which repositories' jobs may send this device's sessions
 * information-only notices. A rule the signer has not approved is listed and marked: sessions do
 * not honour it until it is approved again.
 */
export class CiRulesView extends View {
  getChildren(node?: Node): Node[] {
    const ci = this.store.ci;
    if (node !== undefined || ci === undefined || "refused" in ci) return [];
    return ci.rules.map((r) => this.nodes.ciRule(r.id));
  }

  getTreeItem(node: Node): vscode.TreeItem {
    const id = (node as CiRuleNode).id;
    const ci = this.store.ci;
    const row = ci === undefined || "refused" in ci ? undefined : ci.rules.find((r) => r.id === id);
    if (row === undefined) {
      const gone = new vscode.TreeItem("(removed)", vscode.TreeItemCollapsibleState.None);
      gone.id = `ciRule:${id}`;
      return gone;
    }
    const item = new vscode.TreeItem(noIcons(`${oneLine(row.via, 16)} ${oneLine(row.repo, 120)}`), vscode.TreeItemCollapsibleState.None);
    item.id = `ciRule:${id}`;
    item.description = noIcons(`${oneLine(row.ref, 120)}${row.honoured ? "" : " · not approved in the signer"}`);
    // The provider's own icon for a rule that counts (none is GitLab's, so a generic one there).
    item.iconPath = row.honoured ? new vscode.ThemeIcon(row.via === "github" ? "github-action" : "server-process") : new vscode.ThemeIcon("warning", new vscode.ThemeColor("list.warningForeground"));
    item.contextValue = row.honoured ? "ciRule" : "ciRule.unapproved";
    item.tooltip = lines(
      visible(row.line),
      row.honoured ? "Jobs that match it can send your sessions information-only notices." : `Not honoured: ${visible(ci !== undefined && !("refused" in ci) && ci.why !== undefined ? ci.why : "the signer has not approved it")}. Approve Again asks the signer.`,
    );
    return item;
  }
}
