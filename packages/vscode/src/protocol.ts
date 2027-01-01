// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// The `wim events --json` contract (docs/events.md), version 1: types for each event and row,
// and a parser that turns one stdout line into an event, a response, or nothing. A line with any
// `v` other than 1 is refused; an unknown event type or field is ignored, because a newer client
// may add both. Only the fields named here are copied out of a line.

/** The inbound policies, as the client names them (test/contract.test.ts holds the two equal). */
export const POLICIES = ["deliver", "deliver-relayed", "hold", "refuse"] as const;
export type Policy = (typeof POLICIES)[number];
export type Presence = "idle" | "busy" | "offline";
export type MessageKind = "msg" | "task" | "result" | "file";
export type FileInfo = { name: string; size: number; mime: string };

/** `added_by`: the device that signed the roster adding this one, as the client read it from its verified chain (from 0.2.0). */
export type DeviceRow = { name: string; id: string; role: "admin" | "member"; policy: Policy; self: boolean; added_by?: string; added_by_id?: string };
/**
 * What the client makes of a session that connects for a moment at a regular interval: `standby`
 * between checks, `busy` while an agent turn runs in it. Its `status` stays the relay's, and the
 * client withdraws this once the session is overdue. `last` is by this device's clock.
 */
export type CheckIn = { state: "standby" | "busy"; every: number; last: number };
export type Card = { cwd?: string; branch?: string; title?: string };
export type SessionRow = {
  address: string;
  sid?: string;
  kind: string;
  status: Presence;
  since: number;
  rooms: string[];
  card?: Card;
  /** The client the session says it runs: a label. */
  client?: { name: string; version: string };
  check_in?: CheckIn;
  /** What the agent session does, for the board: only for sessions the client knows it of. */
  work?: Work;
  local: boolean;
};
/** The board's settings: whether this device's sessions share what they do, why they cannot, and the slots by device name. */
export type BoardSettings = { share: boolean; off?: string; slots: Record<string, number> };
export const BOARD_STATES = ["working", "needs_you", "waiting", "idle", "stopped", "no_news", "offline", "standby", "unknown"] as const;
export type BoardState = (typeof BOARD_STATES)[number];
/** The client's reading of one session (docs/events.md, session `work`). `why` and `doing` are words of its fixed lists; one this extension does not know is not shown. */
export type Work = {
  state: BoardState;
  why?: string;
  doing?: string;
  since?: number;
  seen?: number;
  said?: { text: string; at: number; earlier?: boolean };
  waits_for?: string;
  needs_person: boolean;
};
export type MessageRow = {
  id: string;
  dir: "in" | "out";
  session: string;
  peer: string;
  device?: string;
  kind: MessageKind;
  text: string;
  reply_to?: string;
  status?: string;
  deadline?: number;
  file?: FileInfo;
  relayed?: true;
  derived?: true;
  unsolicited?: true;
  /** Released by the person while its device was not trusted (2.2.0): it never starts a turn. */
  quiet?: true;
  at: number;
  to?: string[];
};
export type HeldRow = {
  id: string;
  session: string;
  from: string;
  device: string;
  kind: MessageKind;
  at: number;
  preview: string;
  reason: "policy" | "breaker" | "assignment";
  file?: FileInfo;
  /**
   * The set it is decided with (one per sending device or CI rule) and who that set is from, from
   * a client that groups held items (0.2.0); an older client's rows are each a set of their own.
   */
  set?: string;
  set_title?: string;
  /** A CI notice: what its job claimed (provider, repository, ref, workflow, event). */
  ci?: string;
  /** A CI notice whose approval pins its rule's ids: those ids. It is approved only on its own, in a terminal. */
  pins?: string;
};
export type RoomRow = { name: string; members: string[] };
export type LeaseRow = { name: string; holder: string; token: number; expires_at: number };
export type BreakerReason = "peer" | "total" | "pingpong";
/** `until`: when the pause ends, from a client that reports it (0.1.9); else it lapses after an hour. */
/** `session` (2.2.0): the local session the pause is in; a row without one, from an older client, covers every session. */
export type BreakerRow = { peer: string; session?: string; reason?: BreakerReason; at: number; until?: number };
/** `read` (2.0): the message was put in front of the recipient session's agent; advisory. */
export type ReceiptStatus = "delivered" | "held" | "refused" | "expired" | "read";
/** A device waiting to join (an admin device only): never its comparison code, which the person types. */
/** `own` (from 0.2.0): the invite was made for one of the person's own devices, so admitting it trusts it. */
export type JoinRow = { name: string; id: string; invite: string; at: number; exp: number; own?: boolean };
export type DeviceRef = { name: string; id: string };
/** A device of the mesh this device just joined, and who added it when the client could tell. */
export type JoinedDevice = DeviceRef & { added_by?: string; added_by_id?: string };
/** The device that admitted this one without being the invite's maker, and why the client says so. */
export type AdmittedOther = DeviceRef & { reason: "not_issuer" | "no_issuer" };
/**
 * A session the person forgot on this device (from 1.3.0): hidden while it stays offline since
 * `since` (the relay's clock), forgotten at `at` (this device's), `device` when with its device.
 */
export type ForgottenRow = { address: string; sid?: string; since: number; at: number; device?: true };
/** Where the device keys are: in the client (a plaintext key file) or in the signer (`wim signer`). */
export type KeysAt = "local" | "signer";

export type WimEvent =
  | { type: "hello"; at: number; version: string; device: { name: string; id: string }; keys?: KeysAt; agent?: string; session: string; relay: string; mesh: string }
  | { type: "connection"; at: number; state: "connecting" | "open" | "closed"; detail?: string; session?: string }
  | {
      type: "snapshot";
      at: number;
      devices: DeviceRow[];
      sessions: SessionRow[];
      rooms: RoomRow[];
      leases: LeaseRow[];
      held: HeldRow[];
      breakers: BreakerRow[];
      joins: JoinRow[];
      forgotten: ForgottenRow[];
    }
  | { type: "device"; at: number; device: DeviceRow }
  | { type: "device-removed"; at: number; name: string; id: string }
  | { type: "peer"; at: number; session: SessionRow }
  | { type: "peer-removed"; at: number; address: string }
  | { type: "message"; at: number; message: MessageRow }
  | { type: "receipt"; at: number; id: string; to: string; status: ReceiptStatus }
  | { type: "held"; at: number; op: "add" | "remove"; item: HeldRow }
  | { type: "lease"; at: number; lease: LeaseRow }
  | { type: "lease-released"; at: number; name: string }
  | { type: "breaker"; at: number; peer: string; session?: string; state: "tripped" | "resumed"; reason?: BreakerReason; until?: number }
  | { type: "join"; at: number; op: "add" | "remove"; request: JoinRow }
  | { type: "forgotten"; at: number; entries: ForgottenRow[] }
  | { type: "board"; at: number; board: BoardSettings }
  | { type: "setup"; at: number; version: string; device?: DeviceRef }
  | { type: "joined"; at: number; mesh: string; devices: JoinedDevice[]; admitted_by?: DeviceRef; admitted_other?: AdmittedOther }
  | { type: "join_failed"; at: number; message: string }
  | { type: "created"; at: number; mesh: string; recovery: "shown" | "not_collected" };

export type WimResponse = { id: string; ok: true; result: unknown } | { id: string; ok: false; error: { code: string; message: string } };

export type Parsed =
  | { kind: "event"; event: WimEvent }
  | { kind: "response"; response: WimResponse }
  | { kind: "ignored"; type: string }
  | { kind: "invalid"; reason: string };

class ShapeError extends Error {}

type Obj = Record<string, unknown>;

function isObj(x: unknown): x is Obj {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

function obj(x: unknown, where: string): Obj {
  if (!isObj(x)) throw new ShapeError(`${where} is not an object`);
  return x;
}

function str(o: Obj, k: string): string {
  const v = o[k];
  if (typeof v !== "string") throw new ShapeError(`${k} is not a string`);
  return v;
}

function num(o: Obj, k: string): number {
  const v = o[k];
  if (typeof v !== "number" || !Number.isFinite(v)) throw new ShapeError(`${k} is not a number`);
  return v;
}

function bool(o: Obj, k: string): boolean {
  const v = o[k];
  if (typeof v !== "boolean") throw new ShapeError(`${k} is not a boolean`);
  return v;
}

function oneOf<T extends string>(o: Obj, k: string, allowed: readonly T[]): T {
  const v = str(o, k);
  if (!(allowed as readonly string[]).includes(v)) throw new ShapeError(`${k} is not one of ${allowed.join(", ")}`);
  return v as T;
}

function strings(o: Obj, k: string): string[] {
  const v = o[k];
  if (!Array.isArray(v) || !v.every((x) => typeof x === "string")) throw new ShapeError(`${k} is not a list of strings`);
  return [...(v as string[])];
}

function list<T>(o: Obj, k: string, row: (x: unknown) => T): T[] {
  const v = o[k];
  if (!Array.isArray(v)) throw new ShapeError(`${k} is not a list`);
  return v.map(row);
}

/** Copies an optional field only when present; a present field of the wrong type is an error. */
function opt<T>(o: Obj, k: string, read: (o: Obj, k: string) => T): T | undefined {
  return o[k] === undefined ? undefined : read(o, k);
}

/** Builds an object without the keys whose value is undefined. */
function compact<T extends Obj>(o: T): T {
  for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k];
  return o;
}

function flag(o: Obj, k: string): true | undefined {
  return o[k] === true ? true : undefined;
}

const KINDS = ["msg", "task", "result", "file"] as const;
const REASONS = ["peer", "total", "pingpong"] as const;

function file(o: Obj, k: string): FileInfo {
  const f = obj(o[k], k);
  return { name: str(f, "name"), size: num(f, "size"), mime: str(f, "mime") };
}

export function deviceRow(x: unknown): DeviceRow {
  const o = obj(x, "device");
  return compact<DeviceRow>({ name: str(o, "name"), id: str(o, "id"), role: oneOf(o, "role", ["admin", "member"]), policy: oneOf(o, "policy", POLICIES), self: bool(o, "self"), added_by: opt(o, "added_by", str), added_by_id: opt(o, "added_by_id", str) });
}

export function sessionRow(x: unknown): SessionRow {
  const o = obj(x, "session");
  const card = opt(o, "card", (o, k) => {
    const c = obj(o[k], k);
    return compact<Card>({ cwd: opt(c, "cwd", str), branch: opt(c, "branch", str), title: opt(c, "title", str) });
  });
  return compact<SessionRow>({
    address: str(o, "address"),
    sid: opt(o, "sid", str),
    kind: str(o, "kind"),
    status: oneOf(o, "status", ["idle", "busy", "offline"]),
    since: num(o, "since"),
    rooms: strings(o, "rooms"),
    card,
    client: opt(o, "client", (o, k) => {
      const c = obj(o[k], k);
      return { name: str(c, "name"), version: str(c, "version") };
    }),
    check_in: opt(o, "check_in", (o, k) => {
      const c = obj(o[k], k);
      return { state: oneOf(c, "state", ["standby", "busy"]), every: num(c, "every"), last: num(c, "last") };
    }),
    work: opt(o, "work", (o, k) => workOf(obj(o[k], k))),
    local: bool(o, "local"),
  });
}

function boardSettings(o: Obj): BoardSettings {
  const slots = obj(o["slots"], "slots");
  return compact<BoardSettings>({ share: bool(o, "share"), off: opt(o, "off", str), slots: Object.fromEntries(Object.keys(slots).map((k) => [k, num(slots, k)])) });
}

/** A state of a newer client that this extension does not know counts as `unknown`, not as a bad row. */
function workOf(w: Obj): Work {
  const state = str(w, "state");
  return compact<Work>({
    state: (BOARD_STATES as readonly string[]).includes(state) ? (state as BoardState) : "unknown",
    why: opt(w, "why", str),
    doing: opt(w, "doing", str),
    since: opt(w, "since", num),
    seen: opt(w, "seen", num),
    said: opt(w, "said", (w, k) => {
      const s = obj(w[k], k);
      return compact<NonNullable<Work["said"]>>({ text: str(s, "text"), at: num(s, "at"), earlier: opt(s, "earlier", bool) });
    }),
    waits_for: opt(w, "waits_for", str),
    needs_person: bool(w, "needs_person"),
  });
}

export function messageRow(x: unknown): MessageRow {
  const o = obj(x, "message");
  return compact<MessageRow>({
    id: str(o, "id"),
    dir: oneOf(o, "dir", ["in", "out"]),
    session: str(o, "session"),
    peer: str(o, "peer"),
    device: opt(o, "device", str),
    kind: oneOf(o, "kind", KINDS),
    text: str(o, "text"),
    reply_to: opt(o, "reply_to", str),
    status: opt(o, "status", str),
    deadline: opt(o, "deadline", num),
    file: opt(o, "file", file),
    relayed: flag(o, "relayed"),
    derived: flag(o, "derived"),
    unsolicited: flag(o, "unsolicited"),
    quiet: flag(o, "quiet"),
    at: num(o, "at"),
    to: opt(o, "to", strings),
  });
}

function heldRow(x: unknown): HeldRow {
  const o = obj(x, "held");
  return compact<HeldRow>({
    id: str(o, "id"),
    session: str(o, "session"),
    from: str(o, "from"),
    device: str(o, "device"),
    kind: oneOf(o, "kind", KINDS),
    at: num(o, "at"),
    preview: str(o, "preview"),
    reason: oneOf(o, "reason", ["policy", "breaker", "assignment"]),
    file: opt(o, "file", file),
    set: opt(o, "set", str),
    set_title: opt(o, "set_title", str),
    ci: opt(o, "ci", str),
    pins: opt(o, "pins", str),
  });
}

function roomRow(x: unknown): RoomRow {
  const o = obj(x, "room");
  return { name: str(o, "name"), members: strings(o, "members") };
}

function leaseRow(x: unknown): LeaseRow {
  const o = obj(x, "lease");
  return { name: str(o, "name"), holder: str(o, "holder"), token: num(o, "token"), expires_at: num(o, "expires_at") };
}

function breakerRow(x: unknown): BreakerRow {
  const o = obj(x, "breaker");
  return compact<BreakerRow>({ peer: str(o, "peer"), session: opt(o, "session", str), reason: opt(o, "reason", (o, k) => oneOf(o, k, REASONS)), at: num(o, "at"), until: opt(o, "until", num) });
}

function joinRow(x: unknown): JoinRow {
  const o = obj(x, "join");
  return compact<JoinRow>({ name: str(o, "name"), id: str(o, "id"), invite: str(o, "invite"), at: num(o, "at"), exp: num(o, "exp"), own: opt(o, "own", bool) });
}

function forgottenRow(x: unknown): ForgottenRow {
  const o = obj(x, "forgotten");
  return compact<ForgottenRow>({ address: str(o, "address"), sid: opt(o, "sid", str), since: num(o, "since"), at: num(o, "at"), device: flag(o, "device") });
}

function deviceRef(x: unknown): DeviceRef {
  const o = obj(x, "device");
  return { name: str(o, "name"), id: str(o, "id") };
}

function joinedDevice(x: unknown): JoinedDevice {
  const o = obj(x, "device");
  return compact<JoinedDevice>({ name: str(o, "name"), id: str(o, "id"), added_by: opt(o, "added_by", str), added_by_id: opt(o, "added_by_id", str) });
}

function admittedOther(o: Obj, k: string): AdmittedOther {
  const a = obj(o[k], k);
  return { name: str(a, "name"), id: str(a, "id"), reason: oneOf(a, "reason", ["not_issuer", "no_issuer"]) };
}

function event(o: Obj, type: string, at: number): WimEvent | undefined {
  switch (type) {
    case "hello": {
      const device = obj(o.device, "device");
      return compact({
        type,
        at,
        version: str(o, "version"),
        device: { name: str(device, "name"), id: str(device, "id") },
        // Added later, so optional; a value this extension does not know is ignored.
        keys: o.keys === "local" || o.keys === "signer" ? (o.keys as KeysAt) : undefined,
        // Added in 2.0: the agent variable the client inherited, when it did.
        agent: typeof o.agent === "string" && o.agent !== "" ? o.agent : undefined,
        session: str(o, "session"),
        relay: str(o, "relay"),
        mesh: str(o, "mesh"),
      });
    }
    case "connection":
      // `session` was added in 3.0.
      return compact({ type, at, state: oneOf(o, "state", ["connecting", "open", "closed"] as const), detail: opt(o, "detail", str), session: opt(o, "session", str) });
    case "snapshot":
      return {
        type,
        at,
        devices: list(o, "devices", deviceRow),
        sessions: list(o, "sessions", sessionRow),
        rooms: list(o, "rooms", roomRow),
        leases: list(o, "leases", leaseRow),
        held: list(o, "held", heldRow),
        breakers: list(o, "breakers", breakerRow),
        // A client from before devices could be added here sends none.
        joins: opt(o, "joins", (o, k) => list(o, k, joinRow)) ?? [],
        // A client from before forgetting (1.3.0) sends none.
        forgotten: opt(o, "forgotten", (o, k) => list(o, k, forgottenRow)) ?? [],
      };
    case "device":
      return o.removed === true ? { type: "device-removed", at, name: str(o, "name"), id: str(o, "id") } : { type, at, device: deviceRow(o) };
    case "peer":
      return o.removed === true ? { type: "peer-removed", at, address: str(o, "address") } : { type, at, session: sessionRow(o) };
    case "message":
      return { type, at, message: messageRow(o) };
    case "receipt":
      return { type, at, id: str(o, "id"), to: str(o, "to"), status: oneOf(o, "status", ["delivered", "held", "refused", "expired", "read"]) };
    case "held":
      return { type, at, op: oneOf(o, "op", ["add", "remove"]), item: heldRow(o.item) };
    case "lease":
      return o.released === true ? { type: "lease-released", at, name: str(o, "name") } : { type, at, lease: leaseRow(o) };
    case "breaker":
      return compact({
        type,
        at,
        peer: str(o, "peer"),
        session: opt(o, "session", str),
        state: oneOf(o, "state", ["tripped", "resumed"] as const),
        reason: opt(o, "reason", (o, k) => oneOf(o, k, REASONS)),
        until: opt(o, "until", num),
      });
    case "join":
      return { type, at, op: oneOf(o, "op", ["add", "remove"]), request: joinRow(o.request) };
    case "board":
      return { type, at, board: boardSettings(o) };
    case "forgotten":
      return { type, at, entries: list(o, "entries", forgottenRow) };
    case "setup":
      return compact({ type, at, version: str(o, "version"), device: o.device === null ? undefined : deviceRef(o.device) });
    case "joined":
      return compact({ type, at, mesh: str(o, "mesh"), devices: list(o, "devices", joinedDevice), admitted_by: opt(o, "admitted_by", (o, k) => deviceRef(o[k])), admitted_other: opt(o, "admitted_other", admittedOther) });
    case "join_failed":
      return { type, at, message: str(o, "message") };
    case "created":
      return { type, at, mesh: str(o, "mesh"), recovery: oneOf(o, "recovery", ["shown", "not_collected"] as const) };
    default:
      return undefined;
  }
}

function response(o: Obj): WimResponse {
  const id = str(o, "id");
  if (bool(o, "ok")) return { id, ok: true, result: o.result ?? {} };
  const error = obj(o.error, "error");
  return { id, ok: false, error: { code: str(error, "code"), message: str(error, "message") } };
}

/** A CI rule as `ci-list` shows it: `honoured` is false for one the signer has not approved. */
export type CiRuleRow = { id: string; via: string; repo: string; ref: string; line: string; honoured: boolean };
/** A `ci-list` result. */
export type CiList = { signer: boolean; rules: CiRuleRow[]; why?: string; recipient: string };
/** A `ci-preview` result: the rule exactly as `ci-allow` takes it back, what allowing it means, and the digest binding the two. */
export type CiPreview = { rule: Record<string, unknown>; lines: string[]; digest: string; signer: boolean };

function ciRuleRow(x: unknown): CiRuleRow {
  const o = obj(x, "rule");
  return { id: str(o, "id"), via: str(o, "via"), repo: str(o, "repo"), ref: str(o, "ref"), line: str(o, "line"), honoured: bool(o, "honoured") };
}

/** A `ci-list` result; one of the wrong shape throws. */
export function ciList(result: unknown): CiList {
  const o = obj(result, "result");
  return compact({ signer: bool(o, "signer"), rules: list(o, "rules", ciRuleRow), why: opt(o, "why", str), recipient: str(o, "recipient") });
}

/** A `ci-preview` result; one of the wrong shape throws. */
export function ciPreview(result: unknown): CiPreview {
  const o = obj(result, "result");
  return { rule: obj(o.rule, "rule"), lines: strings(o, "lines"), digest: str(o, "digest"), signer: bool(o, "signer") };
}

/**
 * What a `ci-allow` result says about the 1.x rules file the first signed write kept (`line`, in
 * the client's words), or undefined. The rule is in once the client answered, so an answer of
 * another shape (an older client's `{ id }`) is not a failure: it says nothing more.
 */
export function ciKeptLine(result: unknown): string | undefined {
  return isObj(result) && typeof result.line === "string" ? result.line : undefined;
}

/** The messages in a `history` result; a row of the wrong shape makes the whole answer invalid. */
export function historyRows(result: unknown): MessageRow[] {
  const list = isObj(result) ? result.messages : undefined;
  return Array.isArray(list) ? list.map(messageRow) : [];
}

/** Parses one line of `wim events --json` output. */
export function parseLine(line: string): Parsed {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return { kind: "invalid", reason: "not JSON" };
  }
  if (!isObj(raw)) return { kind: "invalid", reason: "not a JSON object" };
  if (raw.v !== 1) return { kind: "invalid", reason: `unsupported version ${JSON.stringify(raw.v)}` };
  const type = raw.type;
  if (typeof type !== "string") return { kind: "invalid", reason: "type is not a string" };
  try {
    if (type === "response") return { kind: "response", response: response(raw) };
    const at = num(raw, "at");
    const ev = event(raw, type, at);
    return ev === undefined ? { kind: "ignored", type } : { kind: "event", event: ev };
  } catch (e) {
    return { kind: "invalid", reason: `${type}: ${(e as ShapeError).message}` };
  }
}
