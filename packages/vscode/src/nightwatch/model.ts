// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// The Night Watch panel's reading of `wim night-watch status --json` (the watcher's state file as
// it is) and of the config, and the edits the settings editor makes to the config. No `vscode`
// import. Nothing here decides anything: decisions go through the CLI, which applies its own rules.

/** The incident classes, in the order the panel lists them. */
export const CLASSES = ["wake", "agent-confirm", "morning"] as const;
export type IncidentClass = (typeof CLASSES)[number];

export type NwIncident = {
  id: string;
  /** The alert it is for (source, name and labels): what a snooze holds. */
  key: string;
  class: IncidentClass;
  status: string;
  name: string;
  source: string;
  severity: string;
  summary: string;
  firing: boolean;
  firstSeen: number;
  lastSeen: number;
  deadline?: number;
  /** Held by a pause or a snooze until then (status `held`). */
  heldUntil?: number;
  by?: string;
};

export type NwSource = { name: string; failures: number; firing: number; lastError?: string };

export type NwState = {
  /** When the watcher last made a pass; 0 when it never ran. */
  heartbeat: number;
  sources: NwSource[];
  incidents: NwIncident[];
  morning: number;
  ignored: number;
  lastPage?: { at: number; outcome: string };
  /** Why the state is empty: the state file does not parse (`status --json` says so since #320). */
  problem?: string;
  /** Until when night watch is paused, when it is (#317). */
  paused?: number;
  /** The snoozes in force, by the alert's key (#318). */
  snoozes: { key: string; id: string; until: number }[];
};

/**
 * What the panel reads of the config: the pass interval, the alert sources it names, the kind of
 * each secret source in order (preflight's time limit counts them), and the session.
 */
/**
 * What the view reads from the config. `required` is each source's required alert by source name,
 * and the two maxima are the config's `pauseMaxHours` and `snoozeMaxHours`; each only when set.
 */
export type NwConfig = { tickSeconds: number; sources: string[]; secretSources: string[]; session?: string; checkins?: true; required?: Record<string, string>; pauseMaxHours?: number; snoozeMaxHours?: number };

/** The watcher's default pass interval (config `tickSeconds`). */
export const DEFAULT_TICK_SECONDS = 5;

/**
 * Said for a wake wherever one is shown. A ringing wake stops only by the star press on the call:
 * the panel offers no stop, ack or demote for one, and the CLI refuses them too.
 */
export const WAKE_NOTE = "Only the key press on the call stops a ringing wake: answer the call and press star.";

const OPEN = new Set(["confirming", "waiting", "held", "paging"]);

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const str = (v: unknown): string => (typeof v === "string" ? v : "");

function incident(v: unknown): NwIncident | undefined {
  if (!isObject(v) || typeof v["id"] !== "string" || !CLASSES.includes(v["class"] as IncidentClass) || typeof v["status"] !== "string") return undefined;
  const i: NwIncident = {
    id: v["id"],
    key: str(v["key"]),
    class: v["class"] as IncidentClass,
    status: v["status"],
    name: str(v["name"]),
    source: str(v["source"]),
    severity: str(v["severity"]),
    summary: str(v["summary"]),
    firing: v["firing"] === true,
    firstSeen: num(v["firstSeen"]) ? v["firstSeen"] : 0,
    lastSeen: num(v["lastSeen"]) ? v["lastSeen"] : 0,
  };
  if (num(v["deadline"])) i.deadline = v["deadline"];
  if (num(v["heldUntil"])) i.heldUntil = v["heldUntil"];
  if (typeof v["by"] === "string") i.by = v["by"];
  return i;
}

/** The state `status --json` printed, or undefined when it is not one (an older or newer wim, say). */
export function parseState(text: string): NwState | undefined {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isObject(v) || v["v"] !== 1 || !num(v["heartbeat"]) || !isObject(v["incidents"]) || !isObject(v["sources"])) return undefined;
  const sources = Object.entries(v["sources"]).flatMap(([name, s]): NwSource[] =>
    isObject(s) && num(s["failures"]) && num(s["firing"]) ? [{ name, failures: s["failures"], firing: s["firing"], ...(typeof s["lastError"] === "string" ? { lastError: s["lastError"] } : {}) }] : [],
  );
  const page = v["lastPage"];
  const snoozes = Array.isArray(v["snoozes"])
    ? v["snoozes"].flatMap((x: unknown) => (isObject(x) && typeof x["key"] === "string" && typeof x["id"] === "string" && num(x["until"]) ? [{ key: x["key"], id: x["id"], until: x["until"] }] : []))
    : [];
  return {
    heartbeat: v["heartbeat"],
    sources,
    incidents: Object.values(v["incidents"]).flatMap((x) => incident(x) ?? []),
    morning: Array.isArray(v["morning"]) ? v["morning"].length : 0,
    ignored: num(v["ignored"]) ? v["ignored"] : 0,
    ...(isObject(page) && num(page["at"]) && typeof page["outcome"] === "string" ? { lastPage: { at: page["at"], outcome: page["outcome"] } } : {}),
    ...(typeof v["problem"] === "string" ? { problem: v["problem"] } : {}),
    ...(num(v["paused"]) ? { paused: v["paused"] } : {}),
    snoozes,
  };
}

/** What the panel reads of a config's text, or undefined when it is not a JSON object. */
export function parseConfig(text: string): NwConfig | undefined {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isObject(v)) return undefined;
  const sources = Array.isArray(v["sources"]) ? v["sources"].flatMap((s: unknown) => (isObject(s) && typeof s["name"] === "string" ? [s["name"]] : [])) : [];
  // A source of a kind this extension does not know reads as "", which preflight's limit counts as the slowest.
  const secretSources = Array.isArray(v["secrets"]) ? v["secrets"].map((s: unknown) => (isObject(s) ? str(s["source"]) : "")) : [];
  const session = isObject(v["session"]) && typeof v["session"]["to"] === "string" ? v["session"]["to"] : undefined;
  const required = Array.isArray(v["sources"]) ? v["sources"].flatMap((s: unknown) => (isObject(s) && typeof s["name"] === "string" && typeof s["requireAlert"] === "string" ? [[s["name"], s["requireAlert"]] as const] : [])) : [];
  return {
    tickSeconds: num(v["tickSeconds"]) ? v["tickSeconds"] : DEFAULT_TICK_SECONDS,
    sources,
    secretSources,
    ...(session === undefined ? {} : { session }),
    ...(v["checkin"] === undefined ? {} : { checkins: true as const }),
    ...(required.length === 0 ? {} : { required: Object.fromEntries(required) }),
    ...(num(v["pauseMaxHours"]) ? { pauseMaxHours: v["pauseMaxHours"] } : {}),
    ...(num(v["snoozeMaxHours"]) ? { snoozeMaxHours: v["snoozeMaxHours"] } : {}),
  };
}

/** Open as `status` counts it: still firing, or waiting on a decision, a receipt or a page. */
export function isOpen(i: NwIncident): boolean {
  return i.firing || OPEN.has(i.status);
}

/**
 * The watcher's pass age in seconds and whether it looks stopped, by the same rule as `status`
 * (older than three passes and a minute); undefined when it never ran.
 */
export function watcher(state: NwState, config: NwConfig, now: number): { age: number; stale: boolean } | undefined {
  if (state.heartbeat === 0) return undefined;
  const age = Math.max(0, Math.round((now - state.heartbeat) / 1000));
  return { age, stale: age > config.tickSeconds * 3 + 60 };
}

/** Each source the config names, then any the state still holds: its state, or undefined when not read yet. */
export function sourceRows(state: NwState, config: NwConfig): { name: string; state: NwSource | undefined }[] {
  const names = [...new Set([...config.sources, ...state.sources.map((s) => s.name)])];
  return names.map((name) => ({ name, state: state.sources.find((s) => s.name === name) }));
}

/** The open incidents of one class, newest first. */
export function openOf(state: NwState, cls: IncidentClass): NwIncident[] {
  return state.incidents.filter((i) => i.class === cls && isOpen(i)).sort((a, b) => b.lastSeen - a.lastSeen);
}

/** The closed incidents the watcher still remembers (it forgets them after 7 days), newest first. */
export function history(state: NwState): NwIncident[] {
  return state.incidents.filter((i) => !isOpen(i)).sort((a, b) => b.lastSeen - a.lastSeen);
}

/** The statuses of an incident whose call has started: the watcher refuses a demote then (ack it instead). */
const CALLED = new Set(["paging", "paged"]);

/** The statuses the watcher has closed an incident in (CLOSED in packages/nightwatch/src/watch.ts). */
const CLOSED = new Set(["acked", "demoted", "listed", "ignored"]);

/**
 * The decisions the panel offers for an incident: none for a wake (only the star press stops
 * one), and for an open agent-confirm incident ack and escalate, with demote only before a call
 * has started. An incident the watcher already closed that still fires counts as open, but an
 * ack or demote of it would only be logged as already done, so it offers escalate alone (the
 * person's escalate reopens it). The CLI checks again.
 */
export function decisionsFor(i: NwIncident): readonly ("ack" | "demote" | "escalate")[] {
  if (i.class !== "agent-confirm" || !isOpen(i)) return [];
  if (CLOSED.has(i.status)) return ["escalate"];
  return CALLED.has(i.status) ? ["ack", "escalate"] : ["ack", "demote", "escalate"];
}

/** Until when a snooze holds this incident's alert, or undefined when none does. */
export function snoozedUntil(state: NwState, i: NwIncident): number | undefined {
  return state.snoozes.find((s) => s.key === i.key)?.until;
}

/**
 * Whether the panel offers Snooze for an incident: an open agent-confirm one not being paged
 * now, not already snoozed, and not a source's own down or over-capacity alert or the alert the
 * config requires of its source (which say whether night watch can see at all). A wake is never
 * offered one: the panel shows wakes read-only. The CLI checks again.
 */
export function snoozable(state: NwState, i: NwIncident, config?: NwConfig): boolean {
  const required = config?.required !== undefined && Object.hasOwn(config.required, i.source) && config.required[i.source] === i.name;
  return (
    i.class === "agent-confirm" &&
    isOpen(i) &&
    i.status !== "paging" &&
    !i.key.startsWith("source-down:") &&
    !i.key.startsWith("over-capacity:") &&
    !required &&
    snoozedUntil(state, i) === undefined
  );
}

/** The lengths the panel offers for a pause or a snooze, as `--for` takes them. */
export const HOLD_LENGTHS = [
  { label: "30 minutes", value: "30m", minutes: 30 },
  { label: "1 hour", value: "1h", minutes: 60 },
  { label: "2 hours", value: "2h", minutes: 120 },
  { label: "4 hours", value: "4h", minutes: 240 },
  { label: "8 hours", value: "8h", minutes: 480 },
] as const;

/** The config's default `pauseMaxHours` and `snoozeMaxHours`. */
export const DEFAULT_HOLD_MAX_HOURS = 12;

/** The lengths no longer than `maxHours` (the default when the config sets none): the CLI refuses a longer one. */
export function holdLengths(maxHours: number | undefined): (typeof HOLD_LENGTHS)[number][] {
  return HOLD_LENGTHS.filter((l) => l.minutes <= (maxHours ?? DEFAULT_HOLD_MAX_HOURS) * 60);
}

// ---- the settings editor's edits ----

/**
 * The channels the settings editor offers, each as `check` accepts it: a wake must place a call.
 * The morning list always goes to the session and has no quiet-hours channel, so the editor
 * offers nothing for it.
 */
export const CHANNELS = { wake: ["call", "both"], "agent-confirm": ["call", "sms", "both", "session"] } as const satisfies Record<string, readonly string[]>;
export type EditableClass = keyof typeof CHANNELS;
export const EDITABLE_CLASSES = Object.keys(CHANNELS) as EditableClass[];

export const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

/**
 * Whether any object in a valid JSON text repeats a key, compared after unescaping. The same scan
 * as hasDuplicateKeys in @worldinmotion/protocol (a test holds the two equal); the extension keeps
 * its own copy, as importing that package would bundle its crypto.
 */
export function repeatsKey(text: string): boolean {
  // One entry per open container: the keys seen so far for an object, null for an array.
  const stack: (Set<string> | null)[] = [];
  let expectKey = false;
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      const keys = stack.at(-1);
      if (expectKey && keys) {
        const key = JSON.parse(text.slice(i, j + 1)) as string;
        if (keys.has(key)) return true;
        keys.add(key);
        expectKey = false;
      }
      i = j + 1;
      continue;
    }
    if (c === "{") {
      stack.push(new Set());
      expectKey = true;
    } else if (c === "[") stack.push(null);
    else if (c === "}" || c === "]") stack.pop();
    else if (c === ",") expectKey = Boolean(stack.at(-1));
    i++;
  }
  return false;
}

/**
 * The config's top-level object, for an edit; throws when the text is not one, or repeats a key:
 * JSON.parse keeps the last of two, so an edit would save the one the person may not have meant,
 * where `check` refuses the file as it is.
 */
export function configObject(text: string): Record<string, unknown> {
  const v: unknown = JSON.parse(text);
  if (!isObject(v)) throw new Error("the config is not a JSON object");
  if (repeatsKey(text)) throw new Error("the config has a key twice");
  return v;
}

/** A nested object of `obj` at `key`, made when missing (an edit adds what the config lacked). */
function child(obj: Record<string, unknown>, key: string): Record<string, unknown> {
  const have = obj[key];
  if (isObject(have)) return have;
  const made: Record<string, unknown> = {};
  obj[key] = made;
  return made;
}

/** Quiet hours set, or removed with undefined. */
export function setQuietHours(obj: Record<string, unknown>, q: { timezone: string; start: string; end: string } | undefined): void {
  if (q === undefined) delete obj["quietHours"];
  else obj["quietHours"] = { timezone: q.timezone, start: q.start, end: q.end };
}

/** A class's channel and quiet-hours channel (undefined: none, so `channel` applies all day). */
export function setChannel(obj: Record<string, unknown>, cls: EditableClass, channel: string, quietChannel: string | undefined): void {
  const c = child(child(obj, "classes"), cls);
  c["channel"] = channel;
  if (quietChannel === undefined) delete c["quietChannel"];
  else c["quietChannel"] = quietChannel;
}

/** Whether an unanswered call ends with a text. */
export function setFinalSms(obj: Record<string, unknown>, on: boolean): void {
  child(child(obj, "phone"), "call")["finalSms"] = on;
}

/** What the editor shows as each setting's current value. */
export function current(obj: Record<string, unknown>): { quiet: string; channels: Record<EditableClass, string>; finalSms: boolean } {
  const q = obj["quietHours"];
  const classes = isObject(obj["classes"]) ? obj["classes"] : {};
  const channel = (cls: EditableClass): string => {
    const c = classes[cls];
    if (!isObject(c)) return "not set";
    return `${str(c["channel"]) || "not set"}${typeof c["quietChannel"] === "string" ? `, ${c["quietChannel"]} in quiet hours` : ""}`;
  };
  const phone = isObject(obj["phone"]) ? obj["phone"] : {};
  const call = isObject(phone["call"]) ? phone["call"] : {};
  return {
    quiet: isObject(q) ? `${str(q["start"])} to ${str(q["end"])} ${str(q["timezone"])}` : "none",
    channels: { wake: channel("wake"), "agent-confirm": channel("agent-confirm") },
    // The CLI's default is on.
    finalSms: call["finalSms"] !== false,
  };
}
