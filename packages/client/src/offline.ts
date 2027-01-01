// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// The person's decisions on held messages from the command line. A session that a live process
// runs gets a marker file and applies the decision itself (it can send the receipt); a session
// nobody runs is updated on disk directly.

import { dedupeExpiry } from "@worldinmotion/protocol";
import { join, relative } from "node:path";
import { isPinned, loadCiRules } from "./cirules.ts";
import { covers, type Decision } from "./decisions.ts";
import { SetupError } from "./errors.ts";
import { expiredFeedLines } from "./feeds.ts";
import { listFiles, withLock, writeAtomic, type FsEnv } from "./fsx.ts";
import { HeldBox, staysHeld, type HeldItem, type Verdict } from "./held.ts";
import { directOf, History, isAssignment, releasedFrame } from "./history.ts";
import { heldFeedLimits, type MeshConfig, type MeshFiles } from "./mesh.ts";
import { readBreakerFile, savePauses } from "./pauses.ts";
import { receiverKey, SeenStore } from "./replay.ts";
import { listSessions, SessionFiles } from "./session.ts";
import { Spool } from "./spool.ts";

export type HeldRow = HeldItem & { sid: string; session: string };

/** Every held message of every session of a mesh on this device. */
export async function listAllHeld(mesh: MeshFiles, env: FsEnv): Promise<HeldRow[]> {
  const rows: HeldRow[] = [];
  for (const sid of await listSessions(mesh)) {
    const files = new SessionFiles(mesh, sid, env);
    const name = (await files.load())?.name ?? "?";
    for (const item of await new HeldBox(files.heldDir, env).list()) rows.push({ ...item, sid, session: name });
  }
  return rows.sort((a, b) => a.at - b.at);
}

/**
 * Runs `edit` on the files of a session that no process runs, with its liveness lock, so a session that
 * starts meanwhile reads them after. Undefined, and nothing done, when a process runs it (this one
 * included). Commands that do this take turns: none takes another one for the running session.
 */
function whileOffline<T>(files: SessionFiles, edit: () => Promise<T>): Promise<{ done: T } | undefined> {
  return withLock(
    files.offlineLock,
    async () => {
      if (!(await files.claim())) return undefined;
      try {
        return { done: await edit() };
      } finally {
        await files.release();
      }
    },
    files.env,
  );
}

/** whileOffline for a decision: refused, before anything is delivered or written, when a newer version wrote the session's state. */
const decideOffline = <T>(files: SessionFiles, edit: () => Promise<T>): ReturnType<typeof whileOffline<T>> => whileOffline(files, () => files.toOpen().then(edit));

/**
 * Drops the held feed lines past their bound (feeds.ts) in every session no live process runs; a
 * session that runs drops its own (MeshSession reviewHeld), as does one this process runs (a UI's
 * events process). Returns how many it dropped. Dropping never delivers anything.
 */
export async function expireOffline(mesh: MeshFiles, env: FsEnv, now: number): Promise<number> {
  const limits = heldFeedLimits(await mesh.loadConfig());
  let n = 0;
  for (const sid of await listSessions(mesh)) {
    const files = new SessionFiles(mesh, sid, env);
    await whileOffline(files, async () => {
      const box = new HeldBox(files.heldDir, env);
      for (const item of expiredFeedLines(await box.list(), limits, now)) {
        await box.remove(item.id);
        n++;
      }
    });
  }
  return n;
}

/**
 * Applies decisions to one session that no live process holds. An approved item is framed and
 * flagged as the live session would frame it (`releasedFrame`), so reading it later starts the
 * `derived` window the same way. The session's state is read and its spool opened once, at its
 * first approval, and its spool counter is written once, after its last (`done`): a resume of many
 * items costs only each item's own writes (#195). The counter only hints at the next number:
 * the spool numbers past every item on disk and the cursor anyway (Spool.open).
 */
class OfflineSession {
  private opened: Promise<Spool> | undefined;
  /** The ids in the spool, or marked delivered, before this command wrote any: an approval that stopped half way left its item there and in held/. */
  private delivered: Promise<{ ids: ReadonlySet<string>; unreadable?: string }> | undefined;
  private wrote = false;
  private readonly box: HeldBox;
  private readonly seen: SeenStore;
  private readonly files: SessionFiles;
  private readonly config: MeshConfig;
  private readonly env: FsEnv;
  private readonly now: () => number;
  constructor(mesh: MeshFiles, files: SessionFiles, config: MeshConfig, env: FsEnv, now: () => number) {
    this.files = files;
    this.config = config;
    this.env = env;
    this.now = now;
    this.box = new HeldBox(files.heldDir, env);
    this.seen = new SeenStore(mesh.seenPath, env);
  }

  async apply(item: HeldItem, verdict: Verdict): Promise<void> {
    if (verdict === "refuse") return this.box.remove(item.id);
    this.opened ??= this.files.load().then((state) => Spool.open(this.files.spoolDir, this.env, state?.spool ?? 0));
    const spool = await this.opened;
    // Only taking it out is left to do then, as when the session next runs (MeshSession.settleDelivered).
    this.delivered ??= this.box.deliveredIn(spool);
    const { ids, unreadable } = await this.delivered;
    if (ids.has(item.id)) return this.box.settle(item.id);
    if (unreadable !== undefined) throw new SetupError(staysHeld(item.id, unreadable));
    // A CI notice was framed when it arrived, and only ever informs (SPEC section 18).
    const framed = item.ci === undefined ? releasedFrame(this.config, item.device, item.entry, true) : { rendered: item.rendered, relayed: true as const, informs: true as const };
    // In the spool before it leaves held/, as in a live session: if this stops in between, the
    // session's next process finds it delivered and only takes it out of held/.
    await spool.write({ kind: item.kind, from: item.from, device: item.device, id: item.id, at: item.at, ...framed, ...(item.ci === undefined ? directOf(item.entry) : {}) });
    this.wrote = true;
    await this.box.markDelivered(item.id);
    // A quiet item's entry says so, as a live session's does (MeshSession.release).
    await new History(this.files.historyPath, this.now).append("quiet" in framed && framed.quiet === true ? { ...item.entry, quiet: true } : item.entry);
    await this.box.settle(item.id);
  }

  /**
   * Records the spool's highest number in the session's state, once anything was written to it.
   * Only its counter changes. No process runs the session meanwhile (whileOffline), so no other write is undone.
   * With session.json lost nothing is written: that is for who opens the session, above its count.
   */
  async done(): Promise<void> {
    if (!this.wrote) return;
    const spool = (await this.opened)!;
    const saved = await this.files.look();
    if ("state" in saved && saved.lost === undefined) await this.files.save({ ...saved.state, spool: Math.max(saved.state.spool, spool.highest) });
  }

  /**
   * Runs `fn` with this session's decisions on `items`, then `done`, whether or not `fn` finished. They are
   * noted as seen first, in one write: the session may have stopped after it held one and before it did
   * that, and the relay then brings it again.
   */
  async run<T>(items: readonly HeldItem[], fn: (s: OfflineSession) => Promise<T>): Promise<T> {
    const key = receiverKey(this.files.sid);
    if (items.length > 0) await this.seen.claim(items.map((i) => [i.id, key] as const), dedupeExpiry(this.now()), this.now(), true);
    try {
      return await fn(this);
    } finally {
      await this.done();
    }
  }
}

/** Whether only the session that holds this item, or the signer, takes its approval. */
export function needsItsSession(item: Pick<HeldItem, "reason">): boolean {
  return item.reason === "assignment";
}

/**
 * Whether an unsigned approval of `item` is left to its session, as a mark, rather than applied on
 * disk: a task from a trusted device held for another reason. Only the session knows whether its
 * agent asks; it takes the mark if so, and holds the task for the person if not.
 */
function leftToSession(config: MeshConfig, item: HeldItem, decision: Decision | undefined): boolean {
  return decision === undefined && isAssignment(config, config.device, item);
}

/** Where a held assignment is approved. */
export const ASSIGNMENT_WHERE = (id: string): string =>
  `held message ${id} is a task for a session that does not ask before it acts, so it is approved only where no program can answer for you: the /wim pane of that Claude Code session, or here once this device's keys are in the signer (wim signer)`;

/** Only the copies a signed decision covers, unchanged since the signer showed them; every copy without one. */
function coveredBy(decision: Decision | undefined, row: HeldRow): boolean {
  if (decision === undefined) return true;
  const { sid: _sid, session: _session, ...item } = row;
  return covers(decision, item);
}

/**
 * Approves or refuses a held message wherever it is held. Returns how many sessions held it. A CI
 * notice whose approval pins its rule's ids is approved only once `wim held approve`, at the
 * person's terminal, has pinned them (SPEC section 18); until then it stays held.
 *
 * `decision`: the signer's, when this device's keys are in it. Then only the copies it covers are
 * decided, and a session another process runs gets the decision file, never a mark. Without one, a
 * held assignment is not approved here (`needsItsSession`): what this writes, any program can.
 *
 * A session no process runs is edited with its lock (whileOffline), by what is held then: of two
 * commands at once the second waits for the first, and does not count what that one decided.
 */
export async function decideHeld(mesh: MeshFiles, id: string, verdict: Verdict, env: FsEnv, now: () => number, skipSid?: string, decision?: Decision): Promise<number> {
  let n = 0;
  const config = await mesh.loadConfig();
  const rules = await loadCiRules(mesh.ciRulesPath).catch(() => []);
  // The caller's own live session decides its items itself (it can send the receipt).
  const rows = (await listAllHeld(mesh, env)).filter((row) => row.id === id && row.sid !== skipSid && coveredBy(decision, row));
  // Before any copy is decided: one that waits in its own session keeps them all held.
  if (verdict === "approve" && decision === undefined && rows.some(needsItsSession)) throw new SetupError(ASSIGNMENT_WHERE(id));
  for (const row of rows) {
    const pins = row.ci?.pins;
    if (verdict === "approve" && pins !== undefined && !isPinned(rules, row.ci!.rule, pins)) continue;
    const files = new SessionFiles(mesh, row.sid, env);
    // A file is fetched by the session itself when it next runs: nothing is downloaded here.
    const later = verdict === "approve" && (row.fileInfo !== undefined || leftToSession(config, row, decision));
    const box = new HeldBox(files.heldDir, env);
    const stillHeld = async (): Promise<boolean> => (await box.get(id)) !== undefined;
    const here = later
      ? undefined
      : await decideOffline(files, async () => {
          if (!(await stillHeld())) return false;
          await new OfflineSession(mesh, files, config, env, now).run([row], (o) => o.apply(row, verdict));
          return true;
        });
    // Its session decided it since the look above, or another command did.
    if (here?.done === false || (here === undefined && !(await stillHeld()))) continue;
    if (here === undefined) {
      // Nor is one left for a session whose state a newer version wrote.
      await files.toOpen();
      if (decision !== undefined) await box.leaveDecision(decision);
      else await box.mark(id, verdict);
    }
    n++;
  }
  return n;
}

/**
 * Lifts a breaker pause on `peer` in every session, releasing what the breaker held. Returns how many it
 * released. A session that runs, in this process too, gets a marker and does it itself, in order with its own
 * writes: `left` is told how many that one holds. Any other is edited with its lock
 * (whileOffline), so a session that starts meanwhile does not take back a pause this is removing. One
 * that cannot be edited keeps no other waiting: the first error is thrown once all were seen to.
 */
export async function resumeEverywhere(mesh: MeshFiles, peer: string, env: FsEnv, now: () => number, skipSid?: string, decision?: Decision, left?: (items: number) => void): Promise<number> {
  let released = 0;
  const config = await mesh.loadConfig();
  const device = peer.split("@")[1];
  const failed: unknown[] = [];
  for (const sid of (await listSessions(mesh)).filter((s) => s !== skipSid)) {
    const files = new SessionFiles(mesh, sid, env);
    try {
      const here = await decideOffline(files, () => resumeOffline(mesh, files, device!, config, env, now, decision));
      if (here !== undefined) {
        released += here.done;
        continue;
      }
      await files.toOpen();
      // Before the mark, as the session may act on that at once.
      const items = (await heldByPause(new HeldBox(files.heldDir, env), device!, decision)).length;
      // With the keys in the signer, the session gets the signed resume; a marker would be refused.
      if (decision !== undefined) await new HeldBox(files.heldDir, env).leaveDecision(decision);
      else await writeAtomic(join(files.controlDir, `resume-${peer}`), "", env);
      if (items > 0) left?.(items);
    } catch (error) {
      failed.push(error);
    }
  }
  if (failed.length > 0) throw failed[0];
  return released;
}

/**
 * What a resume of `device` releases in one session: the breaker counts per sender device, so all that it
 * held from there; with a signed resume, only what that covers (what the person was shown).
 */
async function heldByPause(box: HeldBox, device: string, decision: Decision | undefined): Promise<HeldItem[]> {
  return (await box.list()).filter((item) => item.from.split("@")[1] === device && item.reason === "breaker" && (decision === undefined || covers(decision, item)));
}

/**
 * The resume in one session no process runs. Its pauses on that device are over too (with a signed
 * resume, those that started by its time), so `wim held
 * list` stops showing them, the sessions told hear it lifted from the session's next process, and
 * the device's counts start over. Every other pause stays as written, a cool-down that ended
 * included: the next process releases it.
 */
async function resumeOffline(mesh: MeshFiles, files: SessionFiles, device: string, config: MeshConfig, env: FsEnv, now: () => number, decision: Decision | undefined): Promise<number> {
  const box = new HeldBox(files.heldDir, env);
  const items = await heldByPause(box, device, decision);
  const file = await readBreakerFile(files.breakerPath);
  // A signed resume lifts only the pauses that started by its time: a copy played later lifts none that came after.
  const resumed = file.pauses.filter((p) => p.from.split("@")[1] === device && (decision === undefined || p.at <= decision.at));
  const ids = new Set([...resumed.map((p) => p.peer), ...(decision === undefined ? items.map((i) => i.device) : [])]);
  // Released first: when that fails, the pause stays as it was, and so does its end, which releases by itself.
  // After a stop in between, nothing is released twice: what was has left held/, or is found delivered.
  await new OfflineSession(mesh, files, config, env, now).run(items, async (offline) => {
    for (const item of items) {
      if (item.fileInfo !== undefined && decision !== undefined) await box.leaveDecision(decision);
      else if (item.fileInfo !== undefined || leftToSession(config, item, decision)) await box.mark(item.id, "approve");
      else await offline.apply(item, "approve");
    }
  });
  await savePauses(
    files.breakerPath,
    {
      pauses: file.pauses.filter((p) => !resumed.includes(p)),
      released: Object.fromEntries(Object.entries(file.released).filter(([id]) => !ids.has(id))),
      lifts: [...new Set([...file.lifts, ...resumed.flatMap((p) => p.told)])],
      counts: Object.fromEntries(Object.entries(file.counts).filter(([id]) => !ids.has(id))),
      wakes: Object.fromEntries(Object.entries(file.wakes).filter(([id]) => !ids.has(id))),
    },
    env,
  );
  return items.length;
}

/**
 * The mark files in this mesh's sessions that carry a decision without a signature: `held/<id>.approve`,
 * `.refuse` and `.resume`, and `control/resume-<peer>`. With the keys in the signer every one is
 * refused (`wim doctor` lists them); paths relative to the mesh directory.
 */
export async function unsignedMarks(mesh: MeshFiles, env: FsEnv): Promise<string[]> {
  const out: string[] = [];
  for (const sid of await listSessions(mesh)) {
    const files = new SessionFiles(mesh, sid, env);
    for (const name of await listFiles(files.heldDir)) if (/^[0-9A-Z]{26}\.(approve|refuse|resume)$/.test(name)) out.push(relative(mesh.dir, join(files.heldDir, name)));
    for (const name of await listFiles(files.controlDir)) if (name.startsWith("resume-") && !name.endsWith(".tmp")) out.push(relative(mesh.dir, join(files.controlDir, name)));
  }
  return out.sort();
}
