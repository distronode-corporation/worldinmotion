// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// The spool: inbound items for the agent as numbered files (design.md, the plugin contract). The
// plugin, the inbox tool or a channel push moves `spool/cursor`; this side then deletes what was
// taken and sends the `delivered` receipts.

import { join } from "node:path";
import { FailedReads, fsOps, inDir, listDir, readJson, readText, tryRemove, whileBusy, writeAtomic, writeEmpty, writeJson, writeNew, type FsEnv } from "./fsx.ts";

/** `watch` is local only, never a wire kind: a night watch alert this session's own client checked (SPEC section 6a). */
export type SpoolKind = "msg" | "task" | "result" | "file" | "notice" | "watch";

/** One spool file, exactly as the plugin parses it. */
export type SpoolItem = {
  cursor: number;
  kind: SpoolKind;
  from: string;
  device: string;
  id: string;
  at: number;
  rendered: string;
  /** On a notice about held messages: how many wait for the person. */
  held?: number;
  /** On a notice about a `held` receipt: the address holding a message this session sent, for its person's approval. */
  heldBy?: string;
  /** The sender did not write this text itself (revision 4, H1): never start a turn for it. */
  relayed?: true;
  /**
   * Information only because of who wrote it (relayed or derived text, a CI notice, a night watch
   * alert, a device that is not trusted); handing it to the agent starts the `derived` window (SPEC
   * section 6a).
   */
  informs?: true;
  /** A notice only the person can act on (restart this session): the plugin shows it, never starts a turn. */
  forPerson?: true;
  /** On an idle notice: the roster device id of the session this session armed it for (SPEC section 8). */
  watched?: string;
  /** Addressed to this session by name (HistoryEntry.direct): once its agent reads it, a `read` receipt goes. */
  direct?: true;
  /** On a notice that may not start a turn: every notice but an idle one this session armed whose device is trusted, not paused and admitted by the breaker. It waits for `inbox`, `wait` or a running turn. */
  quiet?: true;
};

const NAME = /^(\d{12})\.json$/;

export const itemName = (cursor: number): string => `${String(cursor).padStart(12, "0")}.json`;

/** An item file that is there but still busy after the bounded wait (Windows only). */
const BUSY = Symbol("busy");

/** Item files that cannot be read now, over every Spool of this process (a waker opens one for each look). */
const failedReads = new FailedReads();

/** The item number a cursor file names, or 0. Anything else in it is ignored. */
export function cursorNumber(text: string | undefined): number {
  const m = NAME.exec((text ?? "").trim());
  return m === null ? 0 : Number(m[1]);
}

/**
 * Whether the sweep keeps a passed item in the relayed box for `inbox` (see Spool.sweep): a relayed
 * item, and anything for the agent that may not start a turn (a quiet item, or a notice that names
 * no watch, as an older client wrote them). A notice for the person (held counts, a held receipt,
 * a restart) is theirs and is not kept.
 */
export function keptInBox(item: SpoolItem): boolean {
  if (item.relayed === true) return true;
  if (item.held !== undefined || item.heldBy !== undefined || item.forPerson === true) return false;
  return item.quiet === true || (item.kind === "notice" && item.watched === undefined);
}

/**
 * Whether an item may be pushed to start a turn (a channel push): a message, task, result or file,
 * an idle notice this session armed, or a night watch item its client verified, and none that is
 * relayed, for the person or quiet. The
 * allow-list `wim hook` (wakeKind) and the Claude Code plugin apply, so a kind this client does
 * not know never starts one.
 */
export function mayStartTurn(item: SpoolItem): boolean {
  if (item.relayed === true || item.forPerson === true || item.quiet === true) return false;
  return (["msg", "task", "result", "file", "watch"] as const).some((kind) => kind === item.kind) || (item.kind === "notice" && item.watched !== undefined && item.watched !== "");
}

/**
 * The read or write of each cursor file under way in this process, which the next one waits for.
 * Windows refuses to rename a file over one that any handle has open (EPERM), and a session reads
 * its own cursor on every housekeeping pass, every look for an item and every take. Overlapping,
 * those reads kept the file open through every retry of the rename (#238). One at a time per path,
 * across every Spool of this process, no read here holds the file while a take renames over it;
 * whileBusy is then left with what it was for, a reader in another process (the plugin's poll).
 */
const cursorTurns = new Map<string, Promise<void>>();

function cursorTurn<T>(path: string, op: () => Promise<T>): Promise<T> {
  const run = (cursorTurns.get(path) ?? Promise.resolve()).then(op);
  const done = run.then(
    () => undefined,
    () => undefined,
  );
  cursorTurns.set(path, done);
  // The last one out forgets the path, so the map holds only cursors in use.
  void done.then(() => {
    if (cursorTurns.get(path) === done) cursorTurns.delete(path);
  });
  return run;
}

export class Spool {
  /** The highest item number handed out so far, never reused. */
  private last: number;
  /** The take in progress, which the next one waits for. */
  private taking: Promise<void> = Promise.resolve();
  /** The highest cursor this process wrote: a read of the file never goes back past it. */
  private written = 0;
  /** Relayed items this process already copied to the box, so one it could not delete yet is not copied again. */
  private readonly boxed = new Set<string>();

  /** Whether the last list of unread items stopped before one that cannot be read: housekeeping looks again then. */
  stuck = false;
  /** Told the new path of an item that was given up. */
  onSetAside: ((path: string) => void) | undefined;

  readonly dir: string;
  readonly relayedDir: string;
  /** One empty file for each item here whose channel push went out, named as the item's. */
  private readonly pushedDir: string;
  private readonly env: FsEnv;

  constructor(dir: string, env: FsEnv, last: number) {
    this.dir = dir;
    // Beside the spool, not in it: the plugin lists only the spool directory.
    this.relayedDir = join(dir, "..", "relayed");
    this.pushedDir = join(dir, "..", "pushed");
    this.env = env;
    this.last = last;
  }

  get cursorPath(): string {
    return join(this.dir, "cursor");
  }

  /** Opens a spool, numbering after the highest of `last`, any item on disk and the cursor. */
  static async open(dir: string, env: FsEnv, last: number): Promise<Spool> {
    const spool = new Spool(dir, env, last);
    // The marks are listed first: one is written only while its item is here, so a mark with no item
    // was left when the item went (a crash between the two, a mark too busy to go).
    const marks = await listDir(spool.pushedDir);
    const names = await spool.names();
    const here = new Set(names);
    // One that cannot be removed is harmless, as no item gets that number again: the session opens all the same.
    for (const name of marks) if (!here.has(name)) await tryRemove(join(spool.pushedDir, name), env).catch(() => false);
    // The relayed box too: an item that was set aside keeps its number, and another of that number would be swept over it.
    const onDisk = [...names, ...(await spool.names(spool.relayedDir))].map((n) => Number(NAME.exec(n)![1]));
    spool.last = Math.max(last, await spool.cursor(), ...onDisk);
    return spool;
  }

  get highest(): number {
    return this.last;
  }

  /** The item files in the spool, or in the relayed box. */
  private async names(dir = this.dir): Promise<string[]> {
    return (await listDir(dir)).filter((n) => NAME.test(n)).sort();
  }

  /** The highest cursor this process has taken, without reading the file. */
  get taken(): number {
    return this.written;
  }

  /**
   * The cursor: the file (read again while it is busy for a moment), and never less than what
   * this process last wrote, whatever a file system that is slow to show a rename says.
   */
  cursor(): Promise<number> {
    return cursorTurn(this.cursorPath, () => this.readCursor());
  }

  /** The cursor, read inside a turn this caller already holds (see cursorTurn). */
  private async readCursor(): Promise<number> {
    return Math.max(this.written, cursorNumber(await whileBusy(() => readText(this.cursorPath), this.env.platform)));
  }

  /**
   * Writes an item under a number of its own. Another process may write into this spool too (a
   * `wim held approve` releasing items into a session no process runs), so the number is past
   * every item on disk and the cursor, not only past this process's own count, and the file is
   * created exclusively: a name another process took meanwhile is skipped, never written over.
   */
  async write(item: Omit<SpoolItem, "cursor">): Promise<SpoolItem> {
    for (;;) {
      const onDisk = (await this.names()).map((n) => Number(NAME.exec(n)![1]));
      const cursor = Math.max(this.last, await this.cursor(), ...onDisk) + 1;
      this.last = cursor;
      const full: SpoolItem = { cursor, ...item };
      try {
        await writeNew(join(this.dir, itemName(cursor)), `${JSON.stringify(full, null, 1)}\n`, this.env);
        return full;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
  }

  /** Every item file still in the spool, the taken ones not yet swept included, oldest first. One that cannot be read now is left out. */
  async onDisk(): Promise<SpoolItem[]> {
    return (await this.onDiskNow()).items;
  }

  /** `onDisk`, and the first file that is left out as it cannot be read now: what is not in the list may be in there. */
  async onDiskNow(): Promise<{ items: SpoolItem[]; unreadable?: string }> {
    const items: SpoolItem[] = [];
    let unreadable: string | undefined;
    for (const name of await this.names()) {
      const path = join(this.dir, name);
      const item = await this.read(path);
      if (item === BUSY) unreadable ??= path;
      else if (item !== undefined) items.push(item);
    }
    return { items, ...(unreadable === undefined ? {} : { unreadable }) };
  }

  /**
   * Items not yet taken, oldest first. A file that does not parse is skipped. The list stops
   * before an item that cannot be read now (BUSY), so nothing after it is handed out and taken past
   * it: it comes first on a later call. One whose reads fail for 10 minutes is set aside (setAside).
   */
  async unread(): Promise<SpoolItem[]> {
    return (await this.unreadNow()).items;
  }

  /**
   * `unread`, and whether the list is `whole`: it did not stop before one that cannot be read now. That is told by the
   * files there are, not by `highest`: a number whose write failed has no file, and none comes.
   */
  async unreadNow(): Promise<{ items: SpoolItem[]; whole: boolean }> {
    const after = await this.cursor();
    const items: SpoolItem[] = [];
    for (const name of await this.names()) {
      if (Number(NAME.exec(name)![1]) <= after) continue;
      const item = await this.read(join(this.dir, name));
      if (item === BUSY) {
        // Only one with nothing unread before it: what is set aside counts as passed by the cursor.
        if (items.length === 0 && failedReads.failed(join(this.dir, name)) !== "waits" && (await this.setAside(name))) continue;
        this.stuck = true;
        return { items, whole: false };
      }
      if (item !== undefined) items.push(item);
    }
    this.stuck = false;
    return { items, whole: true };
  }

  /** Moves an item that is given up (FailedReads) to the relayed box: `inbox` returns it from there if it can ever be read. */
  private async setAside(name: string): Promise<boolean> {
    const from = join(this.dir, name);
    const to = join(this.relayedDir, name);
    try {
      await inDir(to, () => fsOps.rename(from, to));
    } catch {
      return false;
    }
    failedReads.worked(from);
    this.onSetAside?.(to);
    return true;
  }

  /**
   * One item file: the item, undefined when it is gone or does not parse as one, or BUSY when
   * it is there but cannot be read now: still busy after the bounded wait, or the read failed.
   */
  private async read(path: string): Promise<SpoolItem | undefined | typeof BUSY> {
    let raw: SpoolItem | undefined;
    try {
      raw = (await whileBusy(() => readJson(path), this.env.platform)) as SpoolItem | undefined;
    } catch (error) {
      // An error with a code is the system's (a bad disk, too many open files), not the content's.
      if ((error as NodeJS.ErrnoException).code !== undefined) return BUSY;
    }
    failedReads.worked(path);
    return typeof raw?.rendered === "string" && typeof raw.id === "string" ? raw : undefined;
  }

  /**
   * Marks everything up to `cursor` as taken. The cursor never moves back: one take at a time,
   * since two that overlap would both read the old cursor and the lower one could land last.
   * The check and the write share one turn, so two Spools of this process on one directory
   * cannot both pass the check before either writes.
   */
  take(cursor: number): Promise<void> {
    const run = this.taking.then(() =>
      cursorTurn(this.cursorPath, async () => {
        if (cursor <= (await this.readCursor())) return;
        await writeAtomic(this.cursorPath, itemName(cursor), this.env);
        this.written = cursor;
      }),
    );
    this.taking = run.catch(() => undefined);
    return run;
  }

  /**
   * Records that the item `cursor` was pushed, for as long as it is here: one whose file is busy can
   * stay unread for longer than any time kept for its id (#479).
   */
  markPushed(cursor: number): Promise<void> {
    return writeEmpty(join(this.pushedDir, itemName(cursor)), this.env);
  }

  async wasPushed(cursor: number): Promise<boolean> {
    return (await listDir(this.pushedDir)).includes(itemName(cursor));
  }

  /**
   * Deletes taken items and returns them, so the caller can send their receipts. A relayed item,
   * or a quiet notice for the agent, is kept in the relayed box instead: nothing starts a turn for
   * one, so it stays readable through `inbox` until an agent reads it or the person dismisses it,
   * even when the cursor passed it for a later item that was pushed. A notice for the person (held
   * counts, a held receipt, a restart) is theirs, shown by the plugin, and goes like any item.
   * `mayGo`: asked before an item leaves; one it says no to stays for the next pass.
   */
  async sweep(alreadyRead: ReadonlySet<string> = new Set(), mayGo: (id: string) => Promise<boolean> = () => Promise.resolve(true)): Promise<SpoolItem[]> {
    const upto = await this.cursor();
    const gone: SpoolItem[] = [];
    for (const name of await this.names()) {
      if (Number(NAME.exec(name)![1]) > upto) break;
      const item = await this.read(join(this.dir, name));
      // One that cannot be read yet is neither boxed nor removed: the next pass deals with it.
      if (item === BUSY) continue;
      if (item !== undefined && !(await mayGo(item.id))) continue;
      if (item !== undefined && keptInBox(item) && !alreadyRead.has(item.id) && !this.boxed.has(name)) {
        await writeJson(join(this.relayedDir, name), item, this.env);
        this.boxed.add(name);
      }
      // One that cannot be deleted yet stays for the next pass, which sends its receipt then.
      if (!(await tryRemove(join(this.dir, name), this.env))) continue;
      // Its push mark goes after it, never before. One that cannot go now goes at the next open.
      await tryRemove(join(this.pushedDir, name), this.env).catch(() => false);
      if (item !== undefined) gone.push(item);
    }
    return gone;
  }

  /** Relayed items and quiet notices the cursor passed but nobody has read, oldest first. One that cannot be read now is left out, and `unread` is called then. */
  async relayed(unread?: () => void): Promise<SpoolItem[]> {
    const { items, busy } = await this.box();
    if (busy) unread?.();
    return items;
  }

  /**
   * The relayed items here: `waiting`, those nobody has read, and `ids`, of every one that still has a
   * file; `whole` is false when one was too busy to be read. The spool is read before the box: a sweep
   * writes an item there before it takes it from here, so none is missed while it moves.
   */
  async relayedNow(): Promise<{ waiting: SpoolItem[]; ids: string[]; whole: boolean }> {
    const after = await this.cursor();
    const found = new Map<string, { item: SpoolItem; waits: boolean }>();
    let whole = true;
    for (const name of await this.names()) {
      const item = await this.read(join(this.dir, name));
      if (item === BUSY) whole = false;
      else if (item?.relayed === true) found.set(item.id, { item, waits: Number(NAME.exec(name)![1]) > after });
    }
    const box = await this.box();
    for (const item of box.items) if (item.relayed === true) found.set(item.id, { item, waits: true });
    return { waiting: [...found.values()].filter((f) => f.waits).map((f) => f.item), ids: [...found.keys()], whole: whole && !box.busy };
  }

  /** The box's readable items, and whether any item in it could not be read yet. */
  private async box(): Promise<{ items: SpoolItem[]; busy: boolean }> {
    const items: SpoolItem[] = [];
    let busy = false;
    for (const name of await this.names(this.relayedDir)) {
      const item = await this.read(join(this.relayedDir, name));
      if (item === BUSY) busy = true;
      else if (item !== undefined) items.push(item);
    }
    return { items, busy };
  }

  /**
   * Removes relayed items from the box: the ones given, or all. Returns how many went, and which
   * of the ids given may still be there: one that could not be removed yet, or any not found
   * while an item in the box could not be read yet. The caller asks again for those later.
   */
  async dismissRelayed(ids?: readonly string[]): Promise<{ removed: number; left: string[] }> {
    const { items, busy } = await this.box();
    let removed = 0;
    const left: string[] = [];
    for (const item of items) {
      if (ids !== undefined && !ids.includes(item.id)) continue;
      if (await tryRemove(join(this.relayedDir, itemName(item.cursor)), this.env)) removed++;
      else left.push(item.id);
    }
    if (busy) for (const id of ids ?? []) if (!items.some((i) => i.id === id)) left.push(id);
    return { removed, left };
  }
}
