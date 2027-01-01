// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// The extension's model of the mesh: a pure store fed by `wim events` lines, with the queries
// the views need. No `vscode` import, so all of it runs under plain tests.

import { deviceOf, duration, nameOf, oneLine, visible } from "./display.ts";
import type {
  BreakerReason,
  BreakerRow,
  CiList,
  DeviceRow,
  BoardSettings, ForgottenRow,
  HeldRow,
  JoinRow,
  KeysAt,
  LeaseRow,
  MessageRow,
  Presence,
  ReceiptStatus,
  SessionRow,
  WimEvent,
} from "./protocol.ts";

/**
 * A breaker pause lapses after an hour, and the client does not report that (docs/events.md),
 * unless it says when the pause ends (`until`, from 0.1.9): a trusted device's cool-down is shorter.
 */
export const PAUSE_MS = 60 * 60 * 1000;
export const MESSAGE_CAP = 1000;

/** What a session's row shows: standby or busy for one that checks in (`check_in`), else its relay status. */
export const presenceOf = (s: SessionRow): Presence | "standby" => s.check_in?.state ?? s.status;

const DAY_MS = 24 * 60 * 60 * 1000;
export const RECEIPT_CAP = 2000;
/** Timeline rows show the start of a message; the thread shows all of it. */
export const TEXT_CHARS = 300;

/** Where the store keeps a breaker row: one per receiving session and peer (a row without a session, from an older client, per peer). */
export const breakerKey = (b: { peer: string; session?: string }): string => `${b.session ?? ""} ${b.peer}`;

/**
 * The key of a held row: each local session holds its own copy of a message, so one message
 * held by two sessions is two rows, and deciding one copy leaves the other.
 */
export function heldKey(h: { session: string; id: string }): string {
  return `${h.session}\n${h.id}`;
}

/**
 * Held items decided together: every row from one sending device, or under one CI rule, oldest
 * first. `ids` has each message once (a room message held by two sessions is two rows, one id).
 */
export type HeldSet = { key: string; title: string; rows: HeldRow[]; ids: string[]; first: number; last: number };

/** The set a held row is decided with; a row from a client that does not group is a set of its own. */
export function heldSetKey(h: HeldRow): string {
  return h.set ?? `one\n${heldKey(h)}`;
}

/** The key of a waiting join request: one device on one invite. */
export function joinKey(j: { invite: string; id: string }): string {
  return `${j.invite}/${j.id}`;
}

export type ConnectionState = "starting" | "connecting" | "open" | "closed";
export type Hello = { version: string; device: { name: string; id: string }; keys?: KeysAt; agent?: string; session: string; relay: string; mesh: string };
export type Receipt = { to: string; status: ReceiptStatus; at: number };

export class Store {
  hello: Hello | undefined;
  connection: { state: ConnectionState; detail?: string } = { state: "starting" };
  readonly devices = new Map<string, DeviceRow>();
  readonly sessions = new Map<string, SessionRow>();
  readonly rooms = new Map<string, string[]>();
  readonly leases = new Map<string, LeaseRow>();
  /** Held rows by `heldKey`. */
  readonly held = new Map<string, HeldRow>();
  readonly breakers = new Map<string, BreakerRow>();
  readonly receipts = new Map<string, Receipt[]>();
  /** Devices waiting to join, by `invite/id` (an admin device only). */
  readonly joins = new Map<string, JoinRow>();
  /** Set while the events process runs in setup mode: this device is in no mesh yet. */
  setup: { device?: { name: string; id: string } } | undefined;
  messages: MessageRow[] = [];
  /**
   * Counts restarts of the events process (`reset`): an answer to a request the previous process
   * was sent is dropped when it arrives after one.
   */
  epoch = 0;
  /** Whether a snapshot came since the events process started: until then its rows are not the mesh's. */
  synced = false;
  /** The device's CI rules as the last `ci-list` gave them; undefined before one answered (or when it was refused, with why). */
  ci: CiList | { refused: string } | undefined;
  /**
   * Sessions the person forgot on this device (the client leaves them out of the session rows):
   * what Bring Back Forgotten Sessions... offers.
   */
  forgotten: ForgottenRow[] = [];
  /** The board's settings, once a client that has them said so. */
  board: BoardSettings | undefined;
  /** Live messages to this window's own session not yet seen: each one's sender, by `session\nid`. */
  private readonly unseen = new Map<string, string>();
  private readonly seen = new Set<string>();
  private readonly listeners = new Set<(ev: WimEvent | undefined) => void>();

  /** Calls `fn` after every change, with the event that caused it (undefined for a local change). */
  onChange(fn: (ev: WimEvent | undefined) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private changed(ev?: WimEvent): void {
    for (const fn of this.listeners) fn(ev);
  }

  /**
   * Whether the person is asked about a device (SPEC section 6a): another device added it (the
   * client read who from its verified roster chain), it is held here, and the person has not
   * marked it Not Mine. One this device admitted was decided when it was invited.
   */
  askAbout(row: DeviceRow, notMine: { has(id: string): boolean }): boolean {
    // Before a snapshot named this device, nothing is asked: a row cannot be told apart from one it
    // added. Ids, never names, say which device added it.
    const me = [...this.devices.values()].find((r) => r.self)?.id;
    return me !== undefined && !row.self && row.policy === "hold" && row.added_by_id !== undefined && row.added_by_id !== me && !notMine.has(row.id);
  }

  /** This process's own session address, once `hello` has arrived. */
  get self(): string | undefined {
    return this.hello?.session;
  }

  /** A new events process is starting: nothing from the previous one still holds. */
  reset(): void {
    this.epoch += 1;
    this.hello = undefined;
    this.setup = undefined;
    this.synced = false;
    this.connection = { state: "starting" };
    for (const m of [this.devices, this.sessions, this.rooms, this.leases, this.held, this.breakers, this.receipts, this.joins]) m.clear();
    this.messages = [];
    this.forgotten = [];
    this.board = undefined;
    this.ci = undefined;
    this.seen.clear();
    this.unseen.clear();
    this.changed();
  }

  /** A `ci-list` answer, or why there is none. */
  setCi(ci: CiList | { refused: string }): void {
    this.ci = ci;
    this.changed();
  }

  /** The events process exited; the views keep what they had, marked as closed. */
  exited(detail: string): void {
    this.connection = { state: "closed", detail };
    this.changed();
  }

  apply(ev: WimEvent): void {
    switch (ev.type) {
      case "hello":
        this.hello = { version: ev.version, device: ev.device, ...(ev.keys === undefined ? {} : { keys: ev.keys }), ...(ev.agent === undefined ? {} : { agent: ev.agent }), session: ev.session, relay: ev.relay, mesh: ev.mesh };
        break;
      case "connection":
        // The relay names a second window `vscode-2`: `hello` came before it said so.
        if (ev.session !== undefined && this.hello !== undefined) this.hello = { ...this.hello, session: ev.session };
        this.connection = ev.detail === undefined ? { state: ev.state } : { state: ev.state, detail: ev.detail };
        break;
      case "snapshot":
        this.synced = true;
        this.replace(this.devices, ev.devices, (d) => d.name);
        this.replace(this.sessions, ev.sessions, (s) => s.address);
        this.rooms.clear();
        for (const r of ev.rooms) this.rooms.set(r.name, [...r.members]);
        this.replace(this.leases, ev.leases, (l) => l.name);
        this.replace(this.held, ev.held, heldKey);
        this.replace(this.breakers, ev.breakers, breakerKey);
        this.replace(this.joins, ev.joins, joinKey);
        this.forgotten = [...ev.forgotten];
        break;
      case "board":
        this.board = ev.board;
        break;
      case "forgotten":
        this.forgotten = [...ev.entries];
        break;
      case "join":
        if (ev.op === "add") this.joins.set(joinKey(ev.request), ev.request);
        else this.joins.delete(joinKey(ev.request));
        break;
      case "setup":
        this.setup = ev.device === undefined ? {} : { device: ev.device };
        break;
      case "device":
        this.devices.set(ev.device.name, ev.device);
        break;
      case "device-removed":
        // Not one admitted since under the same name.
        if (this.devices.get(ev.name)?.id === ev.id) this.devices.delete(ev.name);
        break;
      case "peer":
        this.sessions.set(ev.session.address, ev.session);
        this.placeInRooms(ev.session.address, ev.session.rooms);
        break;
      case "peer-removed":
        this.sessions.delete(ev.address);
        this.placeInRooms(ev.address, []);
        break;
      case "message":
        if (this.add(ev.message) && ev.message.dir === "in" && ev.message.session === this.self) this.unseen.set(`${ev.message.session}\n${ev.message.id}`, ev.message.peer);
        break;
      case "receipt": {
        const list = this.receipts.get(ev.id) ?? [];
        list.push({ to: ev.to, status: ev.status, at: ev.at });
        this.receipts.set(ev.id, list);
        if (this.receipts.size > RECEIPT_CAP) this.receipts.delete(this.receipts.keys().next().value!);
        break;
      }
      case "held":
        if (ev.op === "add") this.held.set(heldKey(ev.item), ev.item);
        else this.held.delete(heldKey(ev.item));
        break;
      case "lease":
        this.leases.set(ev.lease.name, ev.lease);
        break;
      case "lease-released":
        this.leases.delete(ev.name);
        break;
      case "breaker":
        if (ev.state === "tripped") {
          this.breakers.set(breakerKey(ev), { peer: ev.peer, ...(ev.session === undefined ? {} : { session: ev.session }), at: ev.at, ...(ev.reason === undefined ? {} : { reason: ev.reason }), ...(ev.until === undefined ? {} : { until: ev.until }) });
        }
        else this.breakers.delete(breakerKey(ev));
        break;
    }
    this.changed(ev);
  }

  private replace<T>(map: Map<string, T>, rows: T[], key: (row: T) => string): void {
    map.clear();
    for (const row of rows) map.set(key(row), row);
  }

  /** Keeps the room lists in step with one session's `rooms`, dropping rooms left empty. */
  private placeInRooms(address: string, rooms: string[]): void {
    for (const [name, members] of this.rooms) {
      const rest = members.filter((m) => m !== address);
      if (rest.length === 0) this.rooms.delete(name);
      else this.rooms.set(name, rest);
    }
    for (const name of rooms) this.rooms.set(name, [...(this.rooms.get(name) ?? []), address]);
  }

  /** Adds a message unless this session already has it; keeps the newest MESSAGE_CAP. Whether it is among them. */
  private add(m: MessageRow): boolean {
    const key = `${m.session}\n${m.id}`;
    if (this.seen.has(key)) return false;
    this.seen.add(key);
    let i = this.messages.length;
    while (i > 0 && this.messages[i - 1]!.at > m.at) i -= 1;
    this.messages.splice(i, 0, m);
    while (this.messages.length > MESSAGE_CAP) {
      const old = this.messages.shift()!;
      this.seen.delete(`${old.session}\n${old.id}`);
      // Unread goes with it, so the count never holds more than the store keeps.
      this.unseen.delete(`${old.session}\n${old.id}`);
    }
    return this.seen.has(key);
  }

  /** Merges the answer to a `history` request. Past messages do not count as unread. */
  addHistory(messages: MessageRow[]): void {
    for (const m of messages) this.add(m);
    this.changed();
  }

  /** How many live messages to this window's own session the person has not seen. */
  get unread(): number {
    return this.unseen.size;
  }

  /**
   * The person has seen every message, or with `peer` those from that peer (a thread with it is
   * showing). Kept per message, so a thread open with one peer leaves another's messages unread.
   */
  markRead(peer?: string): void {
    let gone = 0;
    for (const [key, from] of this.unseen) {
      if (peer !== undefined && from !== peer) continue;
      this.unseen.delete(key);
      gone += 1;
    }
    if (gone > 0) this.changed();
  }

  /**
   * A breaker pause on `peer` that has not lapsed: in the local session `session` when it is given
   * (the breaker counts per receiving session), else in any. A row from an older client names no
   * session, and covers every one.
   */
  pause(peer: string, now: number, session?: string): { reason?: BreakerReason; at: number; until?: number } | undefined {
    for (const b of this.breakers.values()) {
      if (b.peer === peer && (session === undefined || b.session === undefined || b.session === session) && now < (b.until ?? b.at + PAUSE_MS)) return b;
    }
    return undefined;
  }

  /** Device names for the Mesh tree: the roster, plus any device a session names but the roster lacks. */
  deviceNames(): string[] {
    const names = new Set(this.devices.keys());
    for (const address of this.sessions.keys()) names.add(deviceOf(address));
    return [...names].sort(selfFirst(this.hello?.device.name));
  }

  sessionsOn(device: string): SessionRow[] {
    return [...this.sessions.values()].filter((s) => deviceOf(s.address) === device).sort((a, b) => a.address.localeCompare(b.address));
  }

  /**
   * Whether a session is left out of the Mesh tree: offline, not this window, and not seen for
   * more than `days` days (0 keeps every one). Its history and threads stay.
   */
  agedOut(s: SessionRow, now: number, days: number): boolean {
    return days > 0 && s.status === "offline" && s.address !== this.self && now - s.since > days * DAY_MS;
  }

  /**
   * Session names that sessions on more than one device carry, each with those sessions' addresses,
   * among the sessions the Mesh tree lists. A bare name could mean any of them, so the tree flags
   * them and the client refuses a send to one.
   */
  sharedNames(now: number, days: number): Map<string, string[]> {
    const byName = new Map<string, string[]>();
    for (const s of this.sessions.values()) {
      if (this.agedOut(s, now, days)) continue;
      byName.set(nameOf(s.address), [...(byName.get(nameOf(s.address)) ?? []), s.address]);
    }
    // Addresses are unique, so one name twice is one name on two devices.
    for (const [name, addresses] of byName) {
      if (addresses.length < 2) byName.delete(name);
      else addresses.sort();
    }
    return byName;
  }

  /** What the person can send to: live sessions (one on standby takes a message at its next check) other than this one, then rooms. */
  targets(): { target: string; detail: string }[] {
    const live = [...this.sessions.values()]
      .filter((s) => presenceOf(s) !== "offline" && s.address !== this.self)
      .sort((a, b) => a.address.localeCompare(b.address))
      .map((s) => ({ target: s.address, detail: [s.kind, presenceOf(s), s.card?.branch].filter((x) => x !== undefined).join(", ") }));
    const rooms = [...this.rooms.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, members]) => ({ target: name, detail: `${members.length} ${members.length === 1 ? "member" : "members"}` }));
    return [...live, ...rooms];
  }

  /** Held rows as sets, each oldest first (the id breaking ties), the sets by their first item. */
  heldSets(): HeldSet[] {
    const rows = [...this.held.values()].sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const sets = new Map<string, HeldSet>();
    for (const h of rows) {
      const key = heldSetKey(h);
      const set = sets.get(key) ?? { key, title: h.set_title ?? h.from, rows: [], ids: [], first: h.at, last: h.at };
      set.rows.push(h);
      if (!set.ids.includes(h.id)) set.ids.push(h.id);
      set.last = h.at;
      sets.set(key, set);
    }
    return [...sets.values()];
  }

  /** Every peer a thread can be opened with: sessions, rooms and anyone in recent messages. */
  threadPeers(): string[] {
    const peers = new Set<string>();
    for (const s of this.sessions.keys()) if (s !== this.self) peers.add(s);
    for (const r of this.rooms.keys()) peers.add(r);
    for (const m of this.messages) for (const p of counterparts(m)) peers.add(p);
    return [...peers].sort();
  }

  /** Delivery receipts for an outgoing message, with the latency each one allows. */
  latency(m: MessageRow): { to: string; status: ReceiptStatus; ms: number }[] {
    return (this.receipts.get(m.id) ?? []).map((r) => ({ to: r.to, status: r.status, ms: Math.max(0, r.at - m.at) }));
  }
}

/** Sorts device names with this device first, then by name. */
export function selfFirst(self: string | undefined): (a: string, b: string) => number {
  const rank = (d: string): number => Number(d !== self);
  return (a, b) => rank(a) - rank(b) || a.localeCompare(b);
}

/**
 * The message to tell the person about, if `ev` is one: an incoming message for this window's own
 * session, and with `claudeTabs` also one for any Claude Code session on this device (a tab's
 * address is `<folder>@<device>`, so the person learns which tab it went to).
 */
export function toNotify(store: Store, ev: WimEvent, claudeTabs = false): MessageRow | undefined {
  if (ev.type !== "message" || ev.message.dir !== "in") return undefined;
  const m = ev.message;
  if (m.session === store.self) return m;
  const tab = store.sessions.get(m.session);
  return claudeTabs && tab?.local === true && tab.kind === "claude-code" ? m : undefined;
}

/** The other side of a message: its sender, or its recipients. */
export function counterparts(m: MessageRow): string[] {
  if (m.dir === "in") return [m.peer];
  return m.to ?? m.peer.split(",").filter((p) => p !== "");
}

export type TimelineRow = {
  key: string;
  time: string;
  from: string;
  to: string;
  kind: string;
  badges: string[];
  status: string;
  text: string;
  /** What a click opens: the thread with this peer, as seen from this local session. */
  peer: string;
  session: string;
};

/** Newest first, at most `limit` rows, peer text escaped; the webview sets each as textContent. */
export function timeline(store: Store, limit: number, clock: (at: number) => string): TimelineRow[] {
  return store.messages
    .slice(-limit)
    .reverse()
    .map((m) => {
      const others = counterparts(m);
      const receipts = m.dir === "out" ? store.latency(m) : [];
      const status = receipts.length > 0 ? receipts.map((r) => `${r.status} in ${duration(r.ms)}`).join(", ") : (m.status ?? "");
      return {
        key: `${m.session}\n${m.id}`,
        time: clock(m.at),
        from: visible(m.dir === "in" ? m.peer : m.session),
        to: visible(m.dir === "in" ? m.session : others.join(", ")),
        kind: m.kind,
        badges: [m.relayed && "relayed", m.derived && "derived", m.unsolicited && "unsolicited"].filter((b): b is string => typeof b === "string"),
        status: visible(status),
        text: oneLine(m.file === undefined ? m.text : `${m.file.name} (${m.file.size} bytes)`, TEXT_CHARS),
        peer: others[0] ?? "",
        session: m.session,
      };
    });
}

export type Edge = { from: string; to: string; count: number };

/**
 * Message counts between sessions over the last `windowMs`. A message seen by two local
 * sessions (sent by one, received by the other) counts once.
 */
export function edges(store: Store, now: number, windowMs: number): Edge[] {
  const counted = new Set<string>();
  const counts = new Map<string, Edge>();
  for (const m of store.messages) {
    if (m.at < now - windowMs || m.at > now) continue;
    const pairs = m.dir === "in" ? [[m.peer, m.session] as const] : counterparts(m).map((p) => [m.session, p] as const);
    for (const [from, to] of pairs) {
      const once = `${m.id}\n${from}\n${to}`;
      if (counted.has(once)) continue;
      counted.add(once);
      const key = `${from}\n${to}`;
      const edge = counts.get(key) ?? { from, to, count: 0 };
      edge.count += 1;
      counts.set(key, edge);
    }
  }
  return [...counts.values()].sort((a, b) => b.count - a.count || a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
}

/** Graph nodes grouped by device: every session that is online, on standby or on an edge. Rooms group as `#`. */
export function groups(store: Store, list: Edge[]): { device: string; nodes: string[] }[] {
  const nodes = new Set<string>();
  for (const s of store.sessions.values()) if (presenceOf(s) !== "offline") nodes.add(s.address);
  for (const e of list) {
    nodes.add(e.from);
    nodes.add(e.to);
  }
  const byDevice = new Map<string, string[]>();
  for (const n of nodes) {
    const device = n.startsWith("#") ? "#" : deviceOf(n);
    byDevice.set(device, [...(byDevice.get(device) ?? []), n]);
  }
  const order = selfFirst(store.hello?.device.name);
  return [...byDevice.entries()]
    .sort(([a], [b]) => order(a, b))
    .map(([device, list]) => ({ device, nodes: list.sort((a, b) => nameOf(a).localeCompare(nameOf(b))) }));
}
