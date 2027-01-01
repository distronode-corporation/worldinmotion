// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// One session's files: session.json (name, resume secret, cursor, rooms, seq), its liveness
// lock, and the map that lets a restarted agent take its session back.

import { b64u, isName, isUlid, parseJson, randomBytes, sanitizeForDisplay, sha256, ulid, utf8 } from "@worldinmotion/protocol";
import { join } from "node:path";
import { claimLock, FOREIGN_LOCK_STALE_MS, foreignLock, listDir, lockHeld, lockMine, readJson, readText, readUndamaged, refreshLock, releaseLock, removeFile, whileBusy, withLock, writeAtomic, writeJson, type FsEnv } from "./fsx.ts";
import { SetupError } from "./errors.ts";
import type { MeshFiles } from "./mesh.ts";

export type SessionState = {
  v: 1;
  sid: string;
  name: string;
  kind: string;
  /** b64u of 32 random bytes; its hash at the relay proves a later claim on this session. */
  resume: string;
  /** The last relay cursor this session acknowledged. */
  cursor: number;
  rooms: string[];
  /** The last seq this session sent (SPEC section 6: per sid, from 1). */
  seq: number;
  /** The last spool item number handed out. */
  spool: number;
  /** Lease key to fencing token, for leases this session holds. */
  leases: Record<string, number>;
  /**
   * Lease key to the `until` the relay last gave it (relay clock), for leases this session holds:
   * a token whose lease ran out is dropped (absent for a lease held before this was kept).
   */
  leaseUntil?: Record<string, number>;
  /** The address the relay assigned at the last `ready`. */
  address?: string;
  /**
   * The name this session asked for, kept beside the one the relay assigned: a session that got
   * `name-N` is still taken back under `name` (design.md, taking a session back).
   */
  asked?: string;
  /**
   * The name this session asked for before its first rename (the folder default a client without
   * a session key asks for again when it restarts), so the same-project rule can take a renamed
   * session back (issue #381). Absent for a session never renamed, or renamed before this was kept;
   * such a session renamed again records the name it had then, the earliest one still known.
   */
  origin?: string;
  /** Addresses this session had before the present one, oldest first: mail sent to one before it was given up is still this session's. */
  formerly?: FormerAddress[];
  /** Claims that took this session over (`--take`, `WIM_TAKE=1`, `rename` with `take`), for `wim status`. */
  claims?: ClaimRecord[];
  /** The working directory of the process that ran it, for same-project takeover. */
  cwd?: string;
  /** Set while the state is one that came from the copy, as session.json was lost, until that was said. */
  restored?: Lost | undefined;
  /** Until when what this session sends is derived from information its agent was handed (SPEC section 6a). */
  derivedUntil?: number;
  /** Set once the session said `bye { ended: true }`: the relay keeps it only as a tombstone. */
  ended?: true;
};

/** An address a session gave up, and the latest `at` (relay clock) of a message that may still name it. */
export type FormerAddress = { address: string; until: number };

/** One claim of a session: when, the address taken over, and the claiming process's working directory. */
export type ClaimRecord = { at: number; address: string; cwd?: string };

/** How long `wim status` lists a takeover, and how long a session keeps its claim records. */
export const CLAIM_SHOWN_MS = 24 * 3600 * 1000;

function parseClaims(raw: unknown[]): ClaimRecord[] {
  return (raw as Array<Partial<ClaimRecord> | null>).flatMap((c) =>
    typeof c?.at === "number" && Number.isFinite(c.at) && typeof c.address === "string" ? [{ at: c.at, address: c.address, ...(typeof c.cwd === "string" ? { cwd: c.cwd } : {}) }] : [],
  );
}

/**
 * The takeovers of the last 24 hours among this mesh's sessions on this device, newest first, as
 * `wim status` and `wim doctor` show them: a peer's text can prompt an agent to claim a name, so
 * the person sees each one.
 */
export async function recentTakeovers(mesh: MeshFiles, env: FsEnv, now: number): Promise<string[]> {
  const found: ClaimRecord[] = [];
  for (const sid of await listSessions(mesh)) {
    const state = await new SessionFiles(mesh, sid, env).load();
    for (const c of state?.claims ?? []) if (now - c.at < CLAIM_SHOWN_MS) found.push(c);
  }
  return found.sort((a, b) => b.at - a.at).map((c) => `${shown(c.address)} was taken over ${ago(now - c.at)} ago by a session ${c.cwd === undefined ? "with no working directory" : `in ${shown(c.cwd)}`}`);
}

/**
 * The sessions whose liveness lock a holder in another pid namespace holds, one line each for `wim
 * doctor`: the holder, how long ago it last refreshed the lock (fsx refreshLock), and whether the
 * next claim from here takes it over.
 */
export async function foreignHolders(mesh: MeshFiles, env: FsEnv): Promise<string[]> {
  const lines: string[] = [];
  for (const sid of await listSessions(mesh)) {
    const files = new SessionFiles(mesh, sid, env);
    const held = await foreignLock(files.liveLock, env);
    if (held === undefined) continue;
    const name = (await files.load())?.name;
    const then = held.takeover
      ? "stale, so the next claim here takes it over"
      : held.age <= FOREIGN_LOCK_STALE_MS
        ? `left alone while its holder refreshes it (stale ${FOREIGN_LOCK_STALE_MS / 1000} s after the last)`
        : `stale, but pid ${held.pid} is a live process here, so it is left alone until that process exits (or remove ${shown(files.liveLock)} by hand)`;
    lines.push(`session ${name === undefined ? sid : `${name} (${sid})`} is held from another pid namespace (pid ${held.pid} in ${shown(held.ns)}), last refreshed ${seconds(held.age)} ago: ${then}`);
  }
  return lines;
}

/** A lock's age as `wim doctor` shows it: in seconds for the first two minutes, then as `ago` does. */
function seconds(ms: number): string {
  return ms < 120_000 ? `${Math.max(0, Math.round(ms / 1000))} s` : ago(ms);
}

/** A field of a claim record as a terminal line shows it: controls and invisible characters escaped visibly, on one line. */
function shown(text: string): string {
  return sanitizeForDisplay(text).replace(/\n/g, "<U+000A>").replace(/\t/g, " ");
}

function ago(ms: number): string {
  const min = Math.max(0, Math.floor(ms / 60_000));
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h`;
}

export function newSessionState(name: string, kind: string): SessionState {
  return { v: 1, sid: ulid(), name, kind, resume: b64u.encode(randomBytes(32)), cursor: 0, rooms: [], seq: 0, spool: 0, leases: {} };
}

export function parseSessionState(raw: unknown): SessionState | undefined {
  const s = raw as Partial<SessionState> | undefined;
  if (s?.v !== 1 || !isUlid(s.sid) || !isName(s.name) || !isName(s.kind) || typeof s.resume !== "string") return undefined;
  const int = (n: unknown): number => (Number.isSafeInteger(n) && (n as number) >= 0 ? (n as number) : 0);
  // No default for these two: from 0 on, peers would drop the next messages as seen, and with no rooms this
  // session would drop, and acknowledge, what waits for it in one. The others are learned again, or only hint.
  if (int(s.seq) !== s.seq || !Array.isArray(s.rooms)) return undefined;
  return {
    v: 1,
    sid: s.sid,
    name: s.name,
    kind: s.kind,
    resume: s.resume,
    cursor: int(s.cursor),
    rooms: s.rooms.filter((r) => typeof r === "string"),
    seq: s.seq,
    spool: int(s.spool),
    leases: typeof s.leases === "object" && s.leases !== null ? s.leases : {},
    ...(typeof s.leaseUntil === "object" && s.leaseUntil !== null ? { leaseUntil: s.leaseUntil } : {}),
    ...(typeof s.address === "string" ? { address: s.address } : {}),
    ...(isName(s.asked) ? { asked: s.asked } : {}),
    ...(isName(s.origin) ? { origin: s.origin } : {}),
    ...(Array.isArray(s.formerly) ? { formerly: s.formerly.filter((f: Partial<FormerAddress> | null) => typeof f?.address === "string" && Number.isSafeInteger(f.until)) } : {}),
    ...(Array.isArray(s.claims) ? { claims: parseClaims(s.claims) } : {}),
    ...(typeof s.cwd === "string" ? { cwd: s.cwd } : {}),
    ...(s.restored === "gone" || s.restored === "damaged" ? { restored: s.restored } : {}),
    ...(int(s.derivedUntil) > 0 ? { derivedUntil: int(s.derivedUntil) } : {}),
    ...(s.ended === true ? { ended: true as const } : {}),
  };
}

/**
 * Why there is no state to go on from: no file, one that is not this session's state, or one that a
 * newer version wrote. Only its version field (`v`, a number above this version's) says the last.
 */
export type NoState = Lost | "newer";
type Lost = "gone" | "damaged";

/**
 * A session's saved state, or why there is none. `lost`: session.json is gone or damaged, and this is the
 * copy, whose counters (`seq`, `cursor`, `spool`) are as old as it is. Who only looks may read it; only who
 * opens the session goes on from it, above its count (countAbove).
 */
export type Saved = Found | { none: NoState };
type Found = { state: SessionState; lost?: Lost };

/** More messages than one session sends between two writes of its copy, which every open makes. */
const COUNT_STEP = 2 ** 32;

/**
 * A message count above every number that a session can have used when its copy says `seq`: receivers take any
 * higher one (SPEC section 6). It is the time in ms, which no count from 1 reaches, or COUNT_STEP above
 * the copy's if that is higher (a second loss, a clock that was set back). `look` takes no copy for which
 * that would pass the largest safe integer, which is after a million losses.
 */
export const countAbove = (seq: number, now: number): number => Math.max(2 ** 40, Math.min(now, 2 ** 52), seq + COUNT_STEP);

/**
 * A turn mark in the presence file, `idle <n>`, which `wim hook` writes at each turn end that lets
 * the agent stop: idle, and a new turn end whenever `n` changes. The plugin writes plain words.
 */
export const IDLE_MARK = /^idle ([0-9]{1,15})$/;

/**
 * The liveness locks this process took and has not given back. A lock file that names this pid does
 * not tell: a process that died may have had the same one (after a reboot, or in a container, where
 * every start can get the same pid), and its lock is free to take.
 */
const taken = new Set<string>();

/** The directory tree of one session (design.md, state on disk). */
export class SessionFiles {
  readonly dir: string;

  readonly sid: string;
  readonly env: FsEnv;
  /** What the copy says beside its counters, as this process last wrote it. */
  private copied: string | undefined;

  constructor(mesh: MeshFiles, sid: string, env: FsEnv) {
    this.sid = sid;
    this.env = env;
    this.dir = mesh.sessionDir(sid);
  }

  get statePath(): string {
    return join(this.dir, "session.json");
  }
  /** A second copy of the whole state, for when session.json is lost (`look`, `save`). */
  get copyPath(): string {
    return join(this.dir, "session.copy.json");
  }
  get spoolDir(): string {
    return join(this.dir, "spool");
  }
  get cursorPath(): string {
    return join(this.dir, "spool", "cursor");
  }
  get presencePath(): string {
    return join(this.dir, "presence");
  }
  get heldDir(): string {
    return join(this.dir, "held");
  }
  /** The loop breaker's running pauses in this session, for `wim held list` (pauses.ts). */
  get breakerPath(): string {
    return join(this.dir, "breaker.json");
  }
  /** Read marks (`<id>.read`), left by the plugin for each item it handed into a turn (SPEC section 7). */
  get readDir(): string {
    return join(this.dir, "read");
  }
  /** Dismiss marks for relayed items (`<id>.dismiss`), left by the plugin's pane. */
  get dismissDir(): string {
    return join(this.dir, "dismiss");
  }
  get filesDir(): string {
    return join(this.dir, "files");
  }
  get historyPath(): string {
    return join(this.dir, "history.jsonl");
  }
  /** CI notices acknowledged while their provider's keys could not be fetched, to be checked again. */
  get ciParkedPath(): string {
    return join(this.dir, "ci-parked.json");
  }
  /** The idle notices this session armed, so a notice nobody asked for is dropped (watches.ts). */
  get watchesPath(): string {
    return join(this.dir, "watches.json");
  }
  get tasksPath(): string {
    return join(this.dir, "tasks.json");
  }
  get sentTasksPath(): string {
    return join(this.dir, "sent-tasks.json");
  }
  get behindDir(): string {
    return join(this.dir, "behind");
  }
  get controlDir(): string {
    return join(this.dir, "control");
  }
  /** Written by the process that checks in for this session (`wim codex panel-wake`; standby.ts). */
  get pollPath(): string {
    return join(this.dir, "poll.json");
  }
  get liveLock(): string {
    return join(this.dir, "live.lock");
  }
  /** Held by a command that edits this session's files while no process runs it (offline.ts), around the liveness lock. */
  get offlineLock(): string {
    return join(this.dir, "offline.lock");
  }
  /** Written by a session that takes handed-over sends (`wim watch`): the pid of its process. */
  get handoverPath(): string {
    return join(this.dir, "handover");
  }

  /** One of the two state files. Rejects when it cannot be read now: it may be whole. */
  private async readState(path: string): Promise<SessionState | NoState> {
    const text = await readText(path);
    if (text === undefined) return "gone";
    const parsed = parseJson(text);
    const raw = parsed.ok ? (parsed.value as { v?: unknown } | null) : null;
    const s = parseSessionState(raw ?? undefined);
    // One put in the wrong directory (a backup restored by hand) is not this session's: its lock is elsewhere.
    if (s?.sid === this.sid) return s;
    return typeof raw?.v === "number" && raw.v > 1 ? "newer" : "damaged";
  }

  /** The saved state, from the copy when session.json is gone or damaged. Rejects as readState does. */
  async look(): Promise<Saved> {
    const first = await this.readState(this.statePath);
    if (typeof first !== "string") {
      // An end is for good, and the relay heard of it before it was written: also when only the copy says so.
      const copy = first.ended === true ? undefined : await this.readState(this.copyPath).catch(() => undefined);
      const over = typeof copy === "object" && copy.resume === first.resume && copy.ended === true;
      return { state: over ? { ...first, ended: true } : first };
    }
    const copy = first === "newer" ? first : await this.readState(this.copyPath);
    if (typeof copy !== "string" && copy.seq <= Number.MAX_SAFE_INTEGER - 2 * COUNT_STEP) return { state: copy, lost: first as Lost };
    return { none: copy === "newer" ? copy : first };
  }

  /**
   * The saved state (see `look`), undefined when there is none to go on from: one damaged file stops no
   * command that looks through every session. Rejects as readState does.
   */
  async load(): Promise<SessionState | undefined> {
    const s = await this.look();
    return "state" in s ? s.state : undefined;
  }

  /**
   * `look` for who is to open the session: undefined when there is no state to go on from. A state file that a
   * newer version wrote, the copy too, is an error, and nothing is touched.
   */
  async toOpen(): Promise<Found | undefined> {
    const s = await this.look();
    // A copy that cannot be read is no reason to refuse a whole session.json: it is written anew.
    const newer = "state" in s ? await this.readState(this.copyPath).catch(() => undefined) : s.none;
    // That one is the copy, unless session.json is such a file itself.
    if (newer === "newer") throw new SetupError(`${"none" in s && (await this.readState(this.statePath)) === "newer" ? this.statePath : this.copyPath} was written by a newer version of wim than this one, which cannot go on with that session: update wim here`);
    return "state" in s ? s : undefined;
  }

  /**
   * Writes the state: its copy first, when more than a counter changed since this process wrote one, then
   * session.json. After a stop between the two, session.json is whole, and it is what counts.
   */
  async save(state: SessionState): Promise<void> {
    // `derivedUntil` moves with each message that informs, and whoever goes on from the copy starts it anew (hold).
    const { seq: _seq, cursor: _cursor, spool: _spool, derivedUntil: _derived, ...rest } = state;
    const text = JSON.stringify(rest);
    if (text !== this.copied) {
      await writeJson(this.copyPath, state, this.env);
      this.copied = text;
    }
    await writeJson(this.statePath, state, this.env);
  }

  /** This session's liveness lock in `taken`. */
  private get own(): string {
    return `${this.env.pid} ${this.liveLock}`;
  }

  /**
   * Marks this process as the session's live holder. False when another live process holds it, and
   * also when this one does already: two holders in one process would use a message number twice,
   * and the first to stop would give the lock up for both.
   */
  async claim(): Promise<boolean> {
    if (taken.has(this.own)) return false;
    taken.add(this.own);
    let got = false;
    try {
      got = await claimLock(this.liveLock, this.env);
    } finally {
      if (!got) taken.delete(this.own);
    }
    return got;
  }

  /** Gives up the liveness lock, while this process still holds it: one another process holds is left alone. */
  async release(): Promise<void> {
    if (!taken.has(this.own)) return;
    try {
      await releaseLock(this.liveLock, this.env);
    } finally {
      // Last, so that no claim here takes the lock file that is about to go for its own.
      taken.delete(this.own);
    }
  }

  /** Refreshes the liveness lock's heartbeat while this process holds it, for readers in other pid namespaces (fsx refreshLock). */
  refresh(): Promise<void> {
    return refreshLock(this.liveLock, this.env);
  }

  /** Whether this process holds the liveness lock (a UI's events process that runs the session itself). */
  async holds(): Promise<boolean> {
    return taken.has(this.own) && (await lockMine(this.liveLock, this.env));
  }

  isLiveElsewhere(): Promise<boolean> {
    return lockHeld(this.liveLock, this.env);
  }

  /**
   * Says whether this process's session takes handed-over sends (`wim watch`): the handover file
   * names this pid, or is removed. Written after the liveness claim, by its holder.
   */
  async markHandover(takes: boolean): Promise<void> {
    if (takes) await writeAtomic(this.handoverPath, String(this.env.pid), this.env);
    else await removeFile(this.handoverPath);
  }

  /**
   * Whether another live process runs this session and takes handed-over sends: it holds the
   * liveness lock and the handover file names the same pid. Any other holder (a `wim send --wait`,
   * a `wim inbox`) holds the name without taking sends, and a file left by a watch that died names
   * a pid that no longer holds the lock.
   */
  async takesHandoverElsewhere(): Promise<boolean> {
    // As lockHeld reads the lock: a file being replaced just then is busy for a moment on Windows.
    const read = (path: string): Promise<string | undefined> => whileBusy(() => readText(path), this.env.platform);
    const [live, marker, lock] = await Promise.all([this.isLiveElsewhere(), read(this.handoverPath), read(this.liveLock)]);
    return takesSends(live, marker, lock);
  }
}

/** Kept apart from the awaits above (see AgentServer.answerLine): a live holder whose pid the handover file names. */
export function takesSends(live: boolean, marker: string | undefined, lock: string | undefined): boolean {
  return live && marker !== undefined && marker.trim() === (lock ?? "").trim();
}

/** All session ids that have state on disk. */
export async function listSessions(mesh: MeshFiles): Promise<string[]> {
  return (await listDir(mesh.sessionsDir)).filter(isUlid).sort();
}

/** How long an unused session key mapping is kept. */
export const SESSION_KEY_TTL_MS = 7 * 24 * 3600 * 1000;

type KeyEntry = { v: 1; sid: string; resume: string; used: number; stays?: true };

/**
 * Maps a stable outside key (a Claude Code session id, or `WIM_SESSION_KEY`) to a wim session,
 * so an agent that restarts or resumes takes back its sid and resume secret, and with them its
 * name, queue, rooms, leases and history. Files are named by a hash of the key, never the key.
 */
export class SessionKeys {
  private readonly mesh: MeshFiles;
  private readonly env: FsEnv;
  private readonly now: () => number;

  constructor(mesh: MeshFiles, env: FsEnv, now: () => number) {
    this.mesh = mesh;
    this.env = env;
    this.now = now;
  }

  private path(key: string): string {
    return join(this.mesh.keysDir, `${b64u.encode(sha256(utf8(key))).slice(0, 22)}.json`);
  }

  /** The session a key names, if its mapping is still fresh. Expired mappings are deleted. */
  async lookup(key: string): Promise<{ sid: string; resume: string } | undefined> {
    await this.prune();
    return this.read(key);
  }

  private async read(key: string): Promise<{ sid: string; resume: string } | undefined> {
    const raw = (await readJson(this.path(key))) as Partial<KeyEntry> | undefined;
    return raw?.v === 1 && isUlid(raw.sid) && typeof raw.resume === "string" && !this.expired(raw) ? { sid: raw.sid, resume: raw.resume } : undefined;
  }

  private expired(raw: Partial<KeyEntry>): boolean {
    return raw.stays !== true && (typeof raw.used !== "number" || raw.used < this.now() - SESSION_KEY_TTL_MS);
  }

  /**
   * Runs `fn`, which writes or removes mappings, under the lock for that: what removes one reads it
   * under the lock again, so it never removes one written since. Held for a few file calls, and no
   * other lock is taken under it, so a caller may hold any (a session's, `open-<name>.lock`).
   */
  private locked<T>(fn: () => Promise<T>): Promise<T> {
    return withLock(this.mesh.keysLock, fn, this.env);
  }

  /**
   * Records (or refreshes) a mapping; 0600 like every state file, since it holds the resume secret.
   * One for a session to send from (`send:<name>:<n>`) or put aside (`aside:<name>`) never expires: no
   * other key finds it again, so a name used that way once a week would get one more session each time,
   * and what waits in the one before would be told to nobody. There are few of them.
   */
  async remember(key: string, sid: string, resume: string): Promise<void> {
    await this.locked(() => writeJson(this.path(key), { v: 1, sid, resume, used: this.now(), ...(/^(send|aside):/.test(key) ? { stays: true as const } : {}) } satisfies KeyEntry, this.env));
  }

  /** Removes the mapping of `key` while it names the session `sid`: one another process wrote since stays. */
  async forget(key: string, sid: string): Promise<void> {
    await this.locked(async () => {
      if ((await this.read(key))?.sid === sid) await removeFile(this.path(key));
    });
  }

  private async prune(): Promise<void> {
    for (const name of await listDir(this.mesh.keysDir)) {
      const path = join(this.mesh.keysDir, name);
      if (!(await this.spent(path))) continue;
      await this.locked(async () => {
        if (await this.spent(path)) await removeFile(path);
      });
    }
  }

  /** Whether a mapping is expired, damaged or gone. One that cannot be read now may be a good one, with the secret that takes a session and its unread mail back: it is not. */
  private spent(path: string): Promise<boolean> {
    return readUndamaged(path).then((raw) => raw === undefined || raw === null || this.expired(raw as Partial<KeyEntry>), () => false);
  }
}
