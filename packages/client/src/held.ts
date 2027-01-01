// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// Messages held for the person: by inbound policy, or by the loop breaker. Each waits as
// `held/<id>.json` until the person approves or refuses it. A decision made while another
// process runs the session is left as a marker file that the live process applies.

import { isUlid, sanitizeForDisplay, type FileInfo } from "@worldinmotion/protocol";
import { join } from "node:path";
import { listDir, listFiles, readJson, readUndamaged, removeFile, tryRemove, withLock, writeAtomic, writeEmpty, writeJson, type FsEnv } from "./fsx.ts";
import type { Pause } from "./breaker.ts";
import type { Decision } from "./decisions.ts";
import type { HistoryEntry } from "./history.ts";
import type { SpoolKind } from "./spool.ts";

/** A file's details without its decryption key: how a session that keeps no content holds one. */
export type KeylessFile = Omit<FileInfo, "key">;

export type HeldItem = {
  id: string;
  from: string;
  device: string;
  kind: Exclude<SpoolKind, "notice">;
  at: number;
  /** A short, sanitized first line for the person. */
  preview: string;
  /** Unused for messages held here: the frame is rendered when the item is released. */
  rendered: string;
  /**
   * Why it waits: the person's policy for its sender, the loop breaker, or `assignment`: a task from
   * a device the person trusts, for a session that does not ask them before it acts, or whose client
   * does not know whether it does (asksFirst).
   */
  reason: "policy" | "breaker" | "assignment";
  /** For a breaker hold: the pause it was held under (the rule, its numbers, when it ends). */
  pause?: Pick<Pause, "rule" | "count" | "limit" | "minutes" | "at" | "until" | "auto">;
  /**
   * A held file's details; it is fetched only once the person approves (revision 4, M6). A session
   * that keeps no message content (`redactStoredText`) never fetches it, so it holds no key.
   */
  fileInfo?: FileInfo | KeylessFile;
  /** The message's own fields, for history (and in-process listeners) once it is delivered. */
  entry: HistoryEntry;
  /**
   * A CI notice (SPEC section 18): framed when it arrived (`rendered`), never receipted. `pins`:
   * its rule had no ids yet, and approving it at the person's terminal pins these.
   */
  ci?: { rule: string; pins?: Record<string, string> };
};

export type Verdict = "approve" | "refuse";

/** A decision the pane leaves as a mark: a verdict, or `resume` (approve, and resume the item's device). */
export type Mark = Verdict | "resume";

/** A one-line preview a person can read safely: controls and invisible characters made visible. */
export function preview(text: string, max = 120): string {
  const line = sanitizeForDisplay(text).replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** How much of one held item's text the person is shown before they decide. */
export const CONFIRM_TEXT = 4000;

/**
 * The text an approval covers, for the person who decides: not a preview of it, its lines apart and
 * safe to show. `cut`: how many more characters there are, which whoever shows it must say.
 */
export function heldText(h: Pick<HeldItem, "entry" | "preview">): { lines: string[]; cut: number } {
  const text = [...sanitizeForDisplay(h.entry.text === "" ? h.preview : h.entry.text)];
  return { lines: text.slice(0, CONFIRM_TEXT).join("").split("\n"), cut: Math.max(0, text.length - CONFIRM_TEXT) };
}

export class HeldBox {
  readonly dir: string;
  private readonly env: FsEnv;
  constructor(dir: string, env: FsEnv) {
    this.dir = dir;
    this.env = env;
  }

  private path(id: string): string {
    return join(this.dir, `${id}.json`);
  }

  async add(item: HeldItem): Promise<void> {
    await writeJson(this.path(item.id), item, this.env);
  }

  /** One held item; undefined when it is not held or its file is damaged. Rejects when it cannot be read now. */
  async get(id: string): Promise<HeldItem | undefined> {
    if (!isUlid(id)) return undefined;
    const raw = (await readUndamaged(this.path(id))) as HeldItem | undefined;
    return raw?.id === id ? raw : undefined;
  }

  /** Held items, oldest first. One that cannot be read now is left out; `count` has it. */
  async list(): Promise<HeldItem[]> {
    const out: HeldItem[] = [];
    for (const name of (await listDir(this.dir)).sort()) {
      const id = name.endsWith(".json") ? name.slice(0, -5) : "";
      const item = await this.get(id).catch(() => undefined);
      if (item !== undefined) out.push(item);
    }
    return out.sort((a, b) => a.at - b.at);
  }

  /**
   * How many items are held, from the file names alone: no item is read, so a hold costs the same
   * however many wait before it.
   */
  async count(): Promise<number> {
    return (await listDir(this.dir)).filter((name) => name.endsWith(".json") && isUlid(name.slice(0, -5))).length;
  }

  async remove(id: string): Promise<void> {
    await removeFile(this.path(id));
  }

  /**
   * Records that `id` is in the spool now, before its held entry goes. A process that stops between
   * the two leaves this mark, and the next takes the entry out instead of delivering it again
   * (`settle`); one that stops before the mark leaves the item in the spool, which the next reads.
   */
  async markDelivered(id: string): Promise<void> {
    await writeEmpty(join(this.dir, `${id}.delivered`), this.env);
  }

  /** Whether `id` was written to the spool already (markDelivered). By the mark's name: it has no content to read. */
  async wasDelivered(id: string): Promise<boolean> {
    return (await this.deliveredMarks()).includes(id);
  }

  /**
   * The ids that were delivered already, by their marks and by what is in the spool and the relayed box,
   * where a sweep or `setAside` moves an item. `unreadable`: a spool file that cannot be read now. Any id
   * that is not listed may be in it: what is not known to be undelivered stays held, or the agent gets it
   * twice. One in the box is not waited for: it was given up, or waits there for long.
   */
  async deliveredIn(spool: { onDiskNow(): Promise<{ items: readonly { id: string }[]; unreadable?: string }>; relayed(): Promise<readonly { id: string }[]> }): Promise<{ ids: ReadonlySet<string>; unreadable?: string }> {
    const { items, ...rest } = await spool.onDiskNow();
    // After the spool: an item is written there before it goes from here.
    const box = await spool.relayed();
    return { ids: new Set([...[...items, ...box].map((i) => i.id), ...(await this.deliveredMarks())]), ...rest };
  }

  /** Takes a delivered item out of held/: its entry first, then its mark. */
  async settle(id: string): Promise<void> {
    await this.remove(id);
    await removeFile(join(this.dir, `${id}.delivered`));
  }

  /** The ids with a delivered mark, entry or not. */
  async deliveredMarks(): Promise<string[]> {
    return (await listFiles(this.dir)).flatMap((name) => {
      const m = /^([0-9A-Z]{26})\.delivered$/.exec(name);
      return m === null ? [] : [m[1]!];
    });
  }

  /** Leaves a decision for the process that runs this session. */
  async mark(id: string, verdict: Mark): Promise<void> {
    await writeAtomic(join(this.dir, `${id}.${verdict}`), "", this.env);
  }

  /** Leaves a signed decision for the process that runs this session (a device whose keys are in the signer). */
  async leaveDecision(d: Decision): Promise<void> {
    await writeJson(join(this.dir, `${d.n}.decision`), d, this.env);
  }

  /**
   * Signed decisions left by other processes, consumed as they are read: what each file holds,
   * unchecked (the session checks the signature). One that cannot be read or removed yet waits for the next pass.
   */
  async takeDecisions(): Promise<unknown[]> {
    const out: unknown[] = [];
    for (const name of (await listFiles(this.dir)).sort()) {
      if (!/^[0-9A-Z]{26}\.decision$/.test(name)) continue;
      const path = join(this.dir, name);
      const read = await readUndamaged(path).then((raw) => ({ raw }), () => undefined);
      if (read !== undefined && (await tryRemove(path, this.env))) out.push(read.raw);
    }
    return out;
  }

  /** Decisions left by other processes (`wim held`, the plugin's pane), consumed as they are read. */
  async takeMarks(): Promise<Array<{ id: string; verdict: Mark }>> {
    return (await takeMarks(this.dir, ["approve", "refuse", "resume"], this.env)).map(({ id, mark }) => ({ id, verdict: mark as Mark }));
  }
}

/** Why an item is not delivered while the spool file `unreadable` may be that item (HeldBox.deliveredIn). */
export const staysHeld = (id: string, unreadable: string): string => `${id} stays held: whether it was delivered already is not known, as ${unreadable} cannot be read now. Try again`;

/**
 * Mark files in `dir`: empty files named exactly `<ULID>.<mark>`, removed as they are read. A
 * mark carries no content, so nothing is read from it, and anything but a regular file (a link,
 * a directory) is not a mark. Taking one is removing it: a mark that cannot be removed yet is
 * left for the next pass, so it is acted on once.
 */
export async function takeMarks(dir: string, marks: readonly string[], env: FsEnv): Promise<Array<{ id: string; mark: string }>> {
  const out: Array<{ id: string; mark: string }> = [];
  for (const m of await listMarks(dir, marks)) if (await tryRemove(join(dir, `${m.id}.${m.mark}`), env)) out.push(m);
  return out;
}

/** The marks takeMarks would take, left where they are. */
export async function listMarks(dir: string, marks: readonly string[]): Promise<Array<{ id: string; mark: string }>> {
  return (await listFiles(dir)).sort().flatMap((name) => {
    const m = /^([0-9A-Z]{26})\.([a-z]+)$/.exec(name);
    return m === null || !marks.includes(m[2]!) ? [] : [{ id: m[1]!, mark: m[2]! }];
  });
}

/**
 * Records that the signed decision named `key` (a session and the decision's `n`) was acted on,
 * until `until` (when it is too old to be taken anyway); false when it was already. The record is
 * the mesh's (`decisions.used` in its directory), written under its lock, so a session opened
 * later finds what was used before it. It fails closed: a record that cannot be read is thrown,
 * never started over; a missing one is empty. Entries past their time are dropped.
 */
export async function useDecision(path: string, key: string, until: number, now: number, env: FsEnv): Promise<boolean> {
  return withLock(
    `${path}.lock`,
    async () => {
      const raw = await readJson(path);
      if (raw !== undefined && (typeof raw !== "object" || raw === null || Array.isArray(raw))) throw new Error(`${path}: not a record of decisions`);
      const kept = Object.fromEntries(Object.entries((raw ?? {}) as Record<string, unknown>).filter(([, t]) => typeof t === "number" && t > now));
      if (kept[key] !== undefined) return false;
      await writeJson(path, { ...kept, [key]: until }, env);
      return true;
    },
    env,
  );
}
