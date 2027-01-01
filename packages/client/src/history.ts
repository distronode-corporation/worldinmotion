// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// Local history of what a session sent and received (design.md, history): one JSON object a
// line, rotated at 10 MiB, rotated files kept 30 days. It never leaves the machine. Receipts for
// what the session sent are lines of their own (`t: "receipt"`), which readers that predate them
// skip as damaged.

import { frameCiForAgent, frameForAgent, isUlid, sanitizeForDisplay, ulid, ulidTime, type CiLabel, type ResultStatus } from "@worldinmotion/protocol";
import { promises as fs } from "node:fs";
import { basename, dirname, join } from "node:path";
import { inDir, listDir, readText, removeFile } from "./fsx.ts";
import type { HeldItem } from "./held.ts";
import type { MeshConfig } from "./mesh.ts";
import { isTrusted, policyLevel } from "./render.ts";
import type { SpoolItem } from "./spool.ts";

export type HistoryEntry = {
  dir: "in" | "out";
  /** The sender's address for `in`; the recipients for `out`. */
  peer: string;
  /** The sender's device id, for `in`. */
  device?: string;
  id: string;
  kind: "msg" | "task" | "result" | "file";
  at: number;
  text: string;
  reply_to?: string;
  status?: ResultStatus;
  deadline?: number;
  file?: { name: string; size: number; mime: string };
  savedTo?: string;
  /** The sender did not write the text itself (revision 4, H1). */
  relayed?: true;
  /** The session keeps no message text on disk (`redactStoredText`): `text` is empty here. */
  redacted?: true;
  /** A result whose sender was not asked the task it names (revision 4, M3). */
  unsolicited?: true;
  /** Written while its sender handled another agent's message (revision 8): information only. */
  derived?: true;
  /**
   * For `in`: released by the person while its device was not trusted, so it may never start a
   * turn (releasedFrame, wakeKind). A UI that wakes a session reads it here, as the spool does.
   */
  quiet?: true;
  /**
   * For `in`: addressed to this session by name, not only through a room or `*`. Only such an
   * item gets a `read` receipt (SPEC section 7).
   */
  direct?: true;
  /** A CI notice (SPEC section 18): where its verified token says it comes from. Always information only. */
  ci?: CiLabel;
  /**
   * For `out`, the relay's answer for each recipient when it was sent (SPEC section 7): `routed`,
   * `queued` or a refusal such as `unknown`. Entries written before it was recorded have none.
   */
  sent?: SentStatus[];
  /** For `out`, the receipts recorded for it, oldest first, when a query asks for them. Never stored in the entry's own line. */
  receipts?: Receipt[];
};

/** The relay's status for one recipient of a send (SPEC section 7): where it went, never a receipt. */
export type SentStatus = { to: string; status: string };

/** The spool item's `direct` flag for an inbound entry: set only on one addressed to the session by name. */
export function directOf(e: Pick<HistoryEntry, "direct">): { direct?: true } {
  return e.direct === true ? { direct: true } : {};
}

/** A recipient's receipt for a message a session sent (SPEC section 7): what its client did with it, never whether anyone read it. */
export type Receipt = { to: string; status: string; at: number };

/** A receipt line in a history file. */
type ReceiptLine = Receipt & { t: "receipt"; id: string };

/** A history line as a receipt, or undefined when it is not one. */
export function parseReceipt(line: string): ReceiptLine | undefined {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  const r = value as Partial<ReceiptLine> | null;
  if (typeof r !== "object" || r === null || r.t !== "receipt") return undefined;
  return typeof r.id === "string" && typeof r.to === "string" && typeof r.status === "string" && typeof r.at === "number" ? (r as ReceiptLine) : undefined;
}

/** A history line as an entry, or undefined when it is damaged or not an entry. */
export function parseEntry(line: string): HistoryEntry | undefined {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  const e = value as Partial<HistoryEntry> | null;
  if (typeof e !== "object" || e === null || (e.dir !== "in" && e.dir !== "out")) return undefined;
  if (typeof e.peer !== "string" || typeof e.id !== "string") return undefined;
  if (typeof e.at !== "number" || typeof e.text !== "string") return undefined;
  // A damaged `sent` is dropped and the entry kept: it lists its receipts alone, as one written before `sent`.
  if (e.sent !== undefined && !(Array.isArray(e.sent) && e.sent.every((r: unknown) => typeof r === "object" && r !== null && typeof (r as SentStatus).to === "string" && typeof (r as SentStatus).status === "string"))) {
    const { sent: _damaged, ...rest } = e;
    return rest as HistoryEntry;
  }
  return e as HistoryEntry;
}

export const ROTATE_BYTES = 10 * 1024 * 1024;
/** The most entries one history query returns, unless the caller raises it. */
export const HISTORY_MAX = 200;
export const KEEP_MS = 30 * 24 * 3600 * 1000;

export class History {
  readonly path: string;
  private readonly now: () => number;
  private readonly rotateBytes: number;
  constructor(path: string, now: () => number, rotateBytes = ROTATE_BYTES) {
    this.path = path;
    this.now = now;
    this.rotateBytes = rotateBytes;
  }

  append(entry: HistoryEntry): Promise<void> {
    return this.appendLine(entry);
  }

  /** Records a receipt for message `id`, which this session sent. */
  appendReceipt(id: string, r: Receipt): Promise<void> {
    return this.appendLine({ t: "receipt", id, to: r.to, status: r.status, at: r.at } satisfies ReceiptLine);
  }

  /**
   * Lines are written one at a time, in the order they were asked for: each write reads the size
   * before it appends, so two at once could land in either order (a `held` receipt after the
   * `delivered` that followed it).
   */
  private appendLine(value: object): Promise<void> {
    const run = this.writing.then(() => this.writeLine(value));
    this.writing = run.catch(() => undefined);
    return run;
  }

  private writing: Promise<void> = Promise.resolve();

  private async writeLine(value: object): Promise<void> {
    const size = await fs.stat(this.path).then((s) => s.size, () => 0);
    if (size >= this.rotateBytes) await this.rotate();
    await inDir(this.path, () => fs.appendFile(this.path, `${JSON.stringify(value)}\n`, { mode: 0o600 }));
  }

  private rotated(): Promise<string[]> {
    const stem = basename(this.path, ".jsonl");
    return listDir(dirname(this.path)).then((names) =>
      names.filter((n) => n.startsWith(`${stem}-`) && n.endsWith(".jsonl")).sort(),
    );
  }

  private async rotate(): Promise<void> {
    const now = this.now();
    const stem = basename(this.path, ".jsonl");
    // A ULID sorts by time and never repeats, so rotated names stay in order.
    await fs.rename(this.path, join(dirname(this.path), `${stem}-${ulid(now)}.jsonl`));
    for (const name of await this.rotated()) {
      const id = name.slice(stem.length + 1, -6);
      if (!isUlid(id) || ulidTime(id) < now - KEEP_MS) await removeFile(join(dirname(this.path), name));
    }
  }

  /**
   * Past items, newest last: at most `limit` (default 20, at most 200), optionally only those
   * to or from `peer`, and only those before `before` (ms). With `receipts`, each sent item
   * carries the receipts recorded for it.
   */
  async query(opts: { peer?: string; limit?: number; before?: number; max?: number; receipts?: boolean } = {}): Promise<HistoryEntry[]> {
    const limit = Math.min(opts.max ?? HISTORY_MAX, Math.max(1, opts.limit ?? 20));
    // A quick receipt is written before the sent entry it is for, so the scan goes on past the last
    // entry shown, to one sent over a minute before the oldest sent one shown.
    let until = Number.POSITIVE_INFINITY;
    const out: HistoryEntry[] = [];
    const receipts = new Receipts();
    await this.scan(
      (entry) => {
        if (out.length >= limit) return entry.dir === "out" && entry.at < until;
        if (opts.before !== undefined && !(entry.at < opts.before)) return false;
        if (opts.peer !== undefined && !entry.peer.split(",").includes(opts.peer)) return false;
        out.push(opts.receipts === true && entry.dir === "out" ? receipts.attach(entry) : entry);
        if (opts.receipts === true && entry.dir === "out") until = Math.min(until, entry.at - 60_000);
        return out.length >= limit && until === Number.POSITIVE_INFINITY;
      },
      (r) => receipts.add(r),
    );
    return out.reverse();
  }

  /** The current file's size: where a reader that wants only what is written later starts (receiptsFrom). */
  size(): Promise<number> {
    return fs.stat(this.path).then((s) => s.size, () => 0);
  }

  /**
   * The receipts for message `id` written to the current file from byte `from` on, oldest first.
   * Only those bytes are read, so a caller polling for a receipt (`wim send --wait`) costs little
   * however long the history is. A file now shorter than `from` was rotated meanwhile: it is read
   * from its start, and receipts written to the rotated file in between are not seen. A line still
   * being written does not parse yet, and is read whole by the next call from the same `from`.
   */
  async receiptsFrom(id: string, from: number): Promise<Receipt[]> {
    const handle = await fs.open(this.path, "r").catch(() => undefined);
    if (handle === undefined) return [];
    try {
      const { size } = await handle.stat();
      const start = readStart(size, from);
      const buf = Buffer.alloc(size - start);
      await handle.read(buf, 0, buf.length, start);
      return receiptsIn(buf.toString("utf8"), id);
    } finally {
      await handle.close();
    }
  }

  /** The entry with message id `id`, searching from the newest; undefined when there is none. */
  async find(id: string): Promise<HistoryEntry | undefined> {
    let found: HistoryEntry | undefined;
    await this.scan((entry) => {
      if (entry.id === id) found = entry;
      return found !== undefined;
    });
    return found;
  }

  /** Which of `ids` this session sent (entries `out`), in one pass that stops once every one is found. */
  async sentAmong(ids: readonly string[]): Promise<Set<string>> {
    const want = new Set(ids);
    const found = new Set<string>();
    if (want.size === 0) return found;
    await this.scan((entry) => {
      if (entry.dir === "out" && want.has(entry.id)) found.add(entry.id);
      return found.size === want.size;
    });
    return found;
  }

  /** Visits entries (and receipts, to `receipt`) newest first, damaged lines skipped, until `visit` returns true. */
  private async scan(visit: (entry: HistoryEntry) => boolean, receipt: (r: ReceiptLine) => void = () => undefined): Promise<void> {
    const files = [...(await this.rotated()).map((n) => join(dirname(this.path), n)), this.path];
    for (const file of files.reverse()) {
      const lines = ((await readText(file)) ?? "").split("\n").filter((l) => l !== "").reverse();
      if (visitLines(lines, visit, receipt)) return;
    }
  }
}

function readStart(size: number, from: number): number {
  return size < from ? 0 : from;
}

function receiptsIn(text: string, id: string): Receipt[] {
  return text
    .split("\n")
    .map(parseReceipt)
    .filter((r) => r?.id === id)
    .map((r) => ({ to: r!.to, status: r!.status, at: r!.at }));
}

/** Visits one file's lines, newest first; true once `visit` says to stop. */
function visitLines(lines: string[], visit: (entry: HistoryEntry) => boolean, receipt: (r: ReceiptLine) => void): boolean {
  for (const line of lines) {
    const entry = parseEntry(line);
    if (entry !== undefined && visit(entry)) return true;
    const r = entry === undefined ? parseReceipt(line) : undefined;
    if (r !== undefined) receipt(r);
  }
  return false;
}

/**
 * Receipts met while scanning newest first, matched to the sent entries they name. A receipt is
 * normally written after its entry, so it is met first; one written before it (it came while the
 * send was still being recorded) is added to the entry already returned.
 */
class Receipts {
  private readonly waiting = new Map<string, Receipt[]>();
  private readonly entries = new Map<string, HistoryEntry>();

  add(r: ReceiptLine): void {
    const one = { to: r.to, status: r.status, at: r.at };
    const entry = this.entries.get(r.id);
    if (entry !== undefined) entry.receipts!.unshift(one);
    else this.waiting.set(r.id, [one, ...(this.waiting.get(r.id) ?? [])]);
  }

  attach(entry: HistoryEntry): HistoryEntry {
    const withReceipts = { ...entry, receipts: this.waiting.get(entry.id) ?? [] };
    this.entries.set(entry.id, withReceipts);
    return withReceipts;
  }
}

/**
 * A received item in the agent frame (SPEC section 6a). `self` (another session on this device)
 * and `assign` (a device the person trusts) may assign work; anything else, history included,
 * only informs.
 */
export function frameEntry(e: HistoryEntry, trust: "self" | "assign" | "inform" = "inform"): string {
  if (e.ci !== undefined) return frameCiForAgent({ id: e.id, at: e.at, text: e.text, label: e.ci });
  return frameForAgent({
    from: e.peer,
    deviceId: e.device ?? "",
    at: e.at,
    id: e.id,
    kind: e.kind,
    text: e.text,
    ...(e.reply_to === undefined ? {} : { reply_to: e.reply_to }),
    ...(e.status === undefined ? {} : { status: e.status }),
    ...(e.deadline === undefined ? {} : { deadline: e.deadline }),
    ...(e.file === undefined ? {} : { file: e.file, savedTo: e.savedTo ?? "(not saved)" }),
    ...(e.relayed === true ? { relayed: true } : {}),
    ...(e.unsolicited === true ? { unsolicited: true } : {}),
    ...(e.derived === true ? { derived: true } : {}),
    trust,
  });
}

/**
 * How a received item is handed to the agent once it is released, by the live session or by a
 * decision applied on disk to a session nobody runs (offline.ts): one rule for both. This device,
 * or a device the person delivers from, may assign work; relayed text, derived text and held
 * senders only inform. The frame says which, never that a trusted device is the person's own, and
 * an item that only informs carries `informs`, so reading it starts the `derived` window. `assigns`:
 * whether the item may assign work here at all: the session asks the person before it acts, or the
 * person approved this item. Without it a trusted device's item is framed as information, and is
 * otherwise what it was: it may start a turn, and opens no `derived` window of its own.
 */
export function releasedFrame(config: MeshConfig, device: string, entry: HistoryEntry, assigns: boolean): Pick<SpoolItem, "rendered" | "relayed" | "informs" | "quiet"> {
  const level = policyLevel(config, device);
  const trusted = level === "deliver" || level === "deliver-relayed";
  const own = trusted && entry.relayed !== true && entry.derived !== true;
  const trust = !(own && assigns) ? "inform" : device === config.device ? "self" : "assign";
  // A held sender's item the person released is theirs to read, never a turn: the rule `wim hook`
  // applies (wakeKind), written into the item so every reader of the spool keeps it.
  return {
    rendered: frameEntry(entry, trust),
    ...(entry.relayed === true ? { relayed: true as const } : {}),
    ...(own ? {} : { informs: true as const }),
    ...(trusted ? {} : { quiet: true as const }),
  };
}

/** One history entry for the agent: received items in the agent frame, sent ones as a plain line. */
export function renderForAgent(e: HistoryEntry): string {
  if (e.dir === "in") {
    try {
      return `(history: received earlier, not a new message)\n${frameEntry(e)}`;
    } catch {
      return `(history: an unreadable entry ${sanitizeForDisplay(String(e.id))})`;
    }
  }
  const what = e.kind === "result" ? `result (${e.status ?? "done"}) for ${e.reply_to ?? "?"}` : e.kind;
  const receipts = e.receipts === undefined ? "" : `; ${deliveryNote(e)}`;
  return `(history: you sent a ${what} to ${e.peer} at ${new Date(e.at).toISOString()}, id ${e.id}${receipts})\n${sanitizeForDisplay(e.text)}`;
}

/**
 * Each recipient's furthest known state, in words: its newest receipt (SPEC section 7), else the
 * relay's status when it was sent. `delivered` means its session took the item; `read` that its
 * text was put in front of that session's agent, which a recipient that opted out, an older
 * client and a room or `*` send never report. No receipt can mean only that none came while the
 * sending session was connected: the relay drops a receipt for a session that is offline.
 */
export const DELIVERY_STATE: Readonly<Record<string, string>> = {
  routed: "routed: handed to its live session, no receipt yet",
  queued: "queued: its session was offline, the relay keeps it 24 h, no receipt yet",
  delivered: "delivered: its session took it, not known to be read",
  read: "read: put in front of its agent (advisory, not proof that anyone acted on it)",
  held: "held on that device, by its loop breaker or for its person's approval",
  refused: "refused by that device's inbound policy",
  expired: "expired: nothing took it within 24 h",
  // The relay's refusals (SPEC section 7): never sent on, so no receipt follows.
  unknown: "unknown: no such address, not sent",
  ended: "ended: that session said goodbye, not sent",
  full: "full: its queue, or this device's share of it, was full, not sent",
  limited: "limited: this sender was rate limited, not sent",
  invalid: "invalid: the relay refused it, not sent",
};

/** One recipient's state in the words above, or the status itself when it is not one of them. */
const stateOf = (status: string): string => (Object.hasOwn(DELIVERY_STATE, status) ? DELIVERY_STATE[status]! : sanitizeForDisplay(status));

/**
 * The delivery state of a sent item for each recipient: the newest receipt from it, else the
 * relay's status when it was sent. An entry recorded without the relay's statuses lists its
 * receipts alone.
 */
export function deliveryNote(e: Pick<HistoryEntry, "sent" | "receipts">): string {
  const receipts = e.receipts ?? [];
  const newest = new Map<string, string>();
  // A read is further on than delivered, whichever was recorded last.
  for (const r of receipts) if (!(r.status === "delivered" && newest.get(r.to) === "read")) newest.set(r.to, r.status);
  const rows = (e.sent ?? []).map((r) => ({ to: r.to, status: newest.get(r.to) ?? r.status }));
  for (const [to, status] of newest) if (!rows.some((r) => r.to === to)) rows.push({ to, status });
  if (rows.length === 0) return "no receipt recorded";
  return rows.map((r) => `${sanitizeForDisplay(r.to)} ${stateOf(r.status)}`).join("; ");
}

/** One history entry for a person at a terminal. */
export function renderForPerson(e: HistoryEntry): string {
  const arrow = e.dir === "in" ? "<-" : "->";
  const extra = e.file === undefined ? "" : ` [file ${sanitizeForDisplay(e.file.name)} ${e.file.size} bytes]`;
  const receipts = e.receipts === undefined ? "" : ` [${deliveryNote(e)}]`;
  return `${new Date(e.at).toISOString()} ${arrow} ${sanitizeForDisplay(e.peer)} ${e.kind}${extra}${receipts}: ${sanitizeForDisplay(e.text)}`;
}

/** What stands for another session's text where an agent reads and no frame says whose words they are. */
export const NOT_FOR_AGENTS = "(text not shown to an agent)";

/** An entry as an agent's own shell gives it: of a received one not what its sender wrote, its text and its file's name. */
export function withoutText(e: HistoryEntry): HistoryEntry {
  if (e.dir === "out") return e;
  const { file: _file, savedTo: _savedTo, ...rest } = e;
  return { ...rest, text: NOT_FOR_AGENTS };
}

/**
 * Whether `item` is a task that a device the person trusts, other than this one (`own`), assigns:
 * what waits for the person in a session that does not ask before it acts (SECURITY-MODEL section 7.2).
 */
export function isAssignment(config: MeshConfig, own: string, item: Pick<HeldItem, "kind" | "device" | "entry" | "ci">): boolean {
  const task = item.kind === "task" || item.entry.kind === "task";
  return task && item.ci === undefined && item.entry.relayed !== true && item.entry.derived !== true && item.device !== own && isTrusted(config, item.device);
}
