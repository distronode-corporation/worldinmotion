// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// `wim events --json` (docs/events.md): JSON lines over stdio for a local UI. The process is a
// session of its own; the UI sees what the device's sessions do and acts through it, without
// ever touching keys or the relay itself.

import { b64u, canonBytes, hash, HOSTED_RELAY, isCiRefPattern, isName, sha256, ulid, isRecoveryName, isUlid, LIMITS, parseInvite, sanitizeForDisplay, type ExpiredNoticeFrame } from "@worldinmotion/protocol";
import { constants, promises as fs } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { admitPending, createMesh, issueInvite, joinMesh } from "./admin.ts";
import { ClientError, MeshSession, type PeerRow } from "./client.ts";
import { noFollow, openNoFollow, readText, type FsEnv } from "./fsx.ts";
import { History, NOT_FOR_AGENTS, parseEntry, withoutText, type HistoryEntry } from "./history.ts";
import type { Device, Home } from "./home.ts";
import { Invites, PendingJoins } from "./joins.ts";
import { addersOf, joinApproval, MeshFiles, setDevicePolicy, trustLevel, type Adder } from "./mesh.ts";
import type { Dialer } from "./wire.ts";
import { SetupError } from "./errors.ts";
import { resolveInvite, type BoxFetcher } from "./shortcode.ts";
import { ASSIGNMENT_WHERE, decideHeld, listAllHeld, needsItsSession, resumeEverywhere, type HeldRow } from "./offline.ts";
import { allRules, checkRule, honouredRules, isCiRuleId, loadCiRules, readCiRulesFile, ruleLine, type CiRule } from "./cirules.ts";
import { addRule, allowBase, allowLines, countedRules, keptLine, publicIds, recipient, relayTakesPatterns, removeRule, roomFor, ruleOf, rulesNow, type SignedChange } from "./cicli.ts";
import { localWork, sharesWork, type BoardSettings } from "./board.ts";
import { unsaid, type Shown } from "./work.ts";
import type { Verdict } from "./held.ts";
import { CI_NEEDS_SIGNER, CODE_RE, decisionCode, decisionFor, decisionsFor, NEEDS_SIGNER, type CiChangeRequest, type DecideRequest, type Decision, type DecisionVerdict, type SignedRules } from "./decisions.ts";
import { pinsIds, setFields, setKey } from "./heldsets.ts";
import { listAllPauses } from "./pauses.ts";
import { policyLevel } from "./render.ts";
import { listSessions, SessionFiles } from "./session.ts";
import { markMeshTurn, releaseMark, type MeshMark } from "./wake.ts";
import { deviceToForget, ForgottenList, isForgotten, sessionToForget, type Forgotten } from "./forgotten.ts";
import type { Platform } from "./platform.ts";
import { holdForShow, showPaths } from "./secretout.ts";
import { checkDialable } from "./wire.ts";

export const EVENTS_VERSION = 1;

/** Bytes read from one history file in one pass; the rest waits for the next pass. */
export const FOLLOW_READ_MAX = 1024 * 1024;

/** Extra entries asked of each session for a `history` page, for entries at the cut's own time. */
const TIE_SLACK = 16;

const READ_FLAGS = constants.O_RDONLY | noFollow(constants);

/** Opens a history file for reading, never through a link; undefined when it is missing or a link. */
const openHistory = (path: string) => openNoFollow(path, READ_FLAGS);

export type EventsDeps = {
  /** Opened, not yet started: listeners go on before the first frame can arrive. */
  session: MeshSession;
  mesh: MeshFiles;
  env: FsEnv;
  device: Device;
  version: string;
  /** One line of stdout. */
  write: (line: string) => void;
  input: Readable;
  signal: AbortSignal;
  now: () => number;
  /** How often history files and held items are polled (500 ms). */
  pollMs?: number;
  /** How often leases are asked for while connected (5 s; each is a relay round trip). */
  leasePollMs?: number;
  /**
   * The agent variable in this process's environment, if any (`agentEnv`). Adding a device, and
   * deciding what reaches the agents, are the person's (SECURITY-MODEL sections 5.6 and 7.5), so
   * `invite`, `admit`, `approve`, `refuse`, `resume`, `trust` and `untrust` are refused when one is set,
   * and so are `forget-session` and `forget-device`, which hide a peer from the person's lists.
   */
  agent?: string;
  /**
   * Asks this device's signer for a decision on held messages (decisions.ts requestDecision). Used
   * when the keys are in the signer: then an approve, refuse or resume goes ahead only signed.
   */
  decide?: (req: DecideRequest, stop?: AbortSignal) => Promise<Decision>;
  /** Asks this device's signer to confirm and sign a change to the CI rules (decisions.ts requestCiChange). */
  ciChange?: (req: CiChangeRequest, stop?: AbortSignal) => Promise<SignedRules>;
  /** The person's board settings (board.ts), for the `board` event. */
  board?: () => Promise<BoardSettings>;
  /** For `ci-preview`: the provider's public API (a repository's ids) and the relay's `/v1/info`. */
  fetch: typeof fetch;
};

/** How often this computer's sessions are read for the board while no UI says that the person looks at it. */
export const LOOK_AWAY_MS = 5000;
/** At most this many `ci-preview` answers are remembered for a `ci-allow`, the newest kept. */
export const CI_PREVIEWS_MAX = 16;
/** How long a `ci-preview` answer may be allowed after it was given: a dialog left open longer is shown again. */
export const CI_PREVIEW_TTL_MS = 10 * 60_000;
/** How many `mesh-turn` marks this process can still take back (the newest). */
export const TURN_MARKS_MAX = 16;

/** The digest that binds a rule to the lines the person was shown for it (`ci-preview`, `ci-allow`). */
export function ciDigest(rule: CiRule, lines: readonly string[]): string {
  return b64u.encode(sha256(canonBytes({ rule, lines })));
}

type Row = Record<string, unknown>;

/** Runs `fn` (waiting for the person in the signer) without holding the request queue, then takes the queue's next turn. */
type Ask = <T>(fn: () => Promise<T>) => Promise<T>;

const Request = z.object({ v: z.literal(EVENTS_VERSION), id: z.string().min(1).max(200), op: z.string(), args: z.record(z.string(), z.unknown()).optional() });
const To = z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]);
const Args = {
  snapshot: z.object({}),
  history: z.object({ session: z.string().optional(), peer: z.string().optional(), before: z.string().optional(), limit: z.number().int().min(1).max(500).optional() }),
  send: z.object({ to: To, text: z.string(), reply_to: z.string().optional(), kind: z.enum(["msg", "task"]).optional() }),
  send_file: z.object({ to: To, path: z.string().min(1) }),
  // `set`: the ids of the set the person was shown (a UI draws one set per sending device or CI
  // rule); the decision covers exactly those. Without it, `held` alone is decided.
  // `code`: the code the UI showed the person, which the signer shows too (one is made when none is given).
  approve: z.object({ held: z.string(), set: z.array(z.string()).min(1).max(1000).optional(), code: z.string().regex(CODE_RE).optional() }),
  refuse: z.object({ held: z.string(), set: z.array(z.string()).min(1).max(1000).optional(), code: z.string().regex(CODE_RE).optional() }),
  trust: z.object({ device: z.string(), relayed: z.boolean().optional() }),
  untrust: z.object({ device: z.string() }),
  resume: z.object({ peer: z.string(), code: z.string().regex(CODE_RE).optional() }),
  invite: z.object({ exp: z.number().int().min(60_000).max(LIMITS.inviteMaxTtlMs).optional(), own: z.boolean().optional() }),
  admit: z.object({ device: z.string(), code: z.string().min(1).max(64), invite: z.string().length(22).optional() }),
  // CI rules (SPEC section 18): the person's, as `wim ci` is. `ci-preview` builds a rule from the
  // fields `wim ci allow` takes (or from an unapproved rule, `from`), and says what allowing it
  // means; `ci-allow` allows exactly that rule, bound to that text by `digest`.
  "ci-list": z.object({}),
  "ci-preview": z.object({
    via: z.enum(["github", "gitlab"]).optional(),
    repo: z.string().min(1).max(600).optional(),
    ref: z.string().min(1).max(400).optional(),
    tag: z.string().min(1).max(400).optional(),
    workflow: z.string().min(1).max(220).optional(),
    events: z.array(z.string().min(1).max(64)).min(1).max(16).optional(),
    environment: z.string().min(1).max(255).optional(),
    hold: z.boolean().optional(),
    unprotected: z.boolean().optional(),
    from: z.string().optional(),
  }),
  "ci-allow": z.object({ rule: z.record(z.string(), z.unknown()), digest: z.string().regex(/^[A-Za-z0-9_-]{43}$/), code: z.string().regex(CODE_RE).optional() }),
  "ci-remove": z.object({ id: z.string(), code: z.string().regex(CODE_RE).optional() }),
  "forget-session": z.object({ address: z.string().min(1).max(200) }),
  "forget-device": z.object({ device: z.string().min(1).max(200) }),
  unforget: z.object({ address: z.string().min(1).max(200).optional(), device: z.string().min(1).max(200).optional() }),
  // A UI that is about to start a turn in a local session for what arrived marks it a mesh turn first.
  "mesh-turn": z.object({ session: z.string().min(1).max(200) }),
  // And takes that mark back when the turn could not be started.
  "mesh-turn-release": z.object({ token: z.string().min(1).max(64) }),
  // Whether the person looks at the board now: what this computer's sessions do is read less often while no one does.
  "board-look": z.object({ looking: z.boolean() }),
} as const;

type Op = keyof typeof Args;

class RequestError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** The relay URL without its path: what a UI may show of where the mesh lives. */
export function relayHost(relay: string): string {
  return new URL(relay).host;
}

/** JSON with every object's keys sorted, so two rows with the same fields compare equal. */
export function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v !== null && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1))) : v,
  );
}

/**
 * A held row as the UI sees it, `session` being the holding session's address: no text yet.
 * `set` is the set it is decided with (one per sending device or CI rule) and `set_title` who that
 * set is from; a CI notice adds what its job claimed (`ci`) and, when approving it pins its rule's
 * ids, those ids (`pins`): it is then approved only on its own, at the person's terminal.
 */
function heldRow(h: HeldRow, session: string, rules: readonly CiRule[], agent: boolean): Row {
  return {
    id: h.id,
    session,
    from: h.from,
    device: h.device,
    kind: h.kind,
    at: h.at,
    // An agent reads what waits for the person's yes as in `wim held list`: not the text.
    preview: agent ? NOT_FOR_AGENTS : h.preview,
    reason: h.reason,
    ...setFields(h, rules),
    ...(h.entry.file === undefined || agent ? {} : { file: h.entry.file }),
    ...(h.pause === undefined ? {} : { pause: h.pause }),
  };
}

/**
 * A paused peer as a breaker hold on disk shows it: the session holding it, and the rule and the
 * pause's end when the hold recorded them.
 */
function pausedFromHold(row: Row): Row {
  const pause = row["pause"] as { rule: string; until: number; auto: boolean } | undefined;
  return { peer: row["from"], session: row["session"], at: row["at"], ...(pause === undefined ? {} : { reason: pause.rule, until: pause.until, auto: pause.auto }) };
}

/** Where `paused` keeps a pause: the breaker counts per receiving session, so one session's pause is not another's. */
const pauseKey = (b: Row): string => `${b["session"] as string} ${b["peer"] as string}`;

/** A join request as the UI sees it: never its comparison code, which the person types from the new device. */
type JoinRow = { name: string; id: string; invite: string; at: number; exp: number; own: boolean };

/** Refuses a person's device action in an events process an agent started. */
function personOnly(agent: string | undefined, what: string): void {
  if (agent !== undefined) throw new RequestError("refused", `${what} is the person's: this events process runs with an agent's variables (${agent})`);
}

/** Runs the events process until stdin closes or the signal aborts. */
export async function runEvents(d: EventsDeps): Promise<void> {
  const s = d.session;
  const emit = (type: string, fields: Row = {}): void => d.write(JSON.stringify({ v: EVENTS_VERSION, type, at: d.now(), ...fields }));
  const myDevice = d.device.id;

  /** Who added each device, from the verified roster chain on disk; read again when the roster moves. */
  let adders: { hash: string; map: Map<string, Adder> } = { hash: "", map: new Map() };
  /**
   * The device rows, with who added each (`added_by`, `added_by_id`). The roster is read once, and
   * the adders are read for that same roster, so a roster that moves meanwhile cannot send a row
   * out without its adder.
   */
  async function deviceRows(): Promise<Row[]> {
    const roster = s.roster;
    const h = hash(roster);
    if (adders.hash !== h) adders = { hash: h, map: await addersOf(d.mesh, roster) };
    const map = adders.map;
    // Recovery records never act (SPEC section 4a), so a UI has nothing to show or decide for them.
    return roster.devices
      .filter((dev) => !isRecoveryName(dev.name))
      .map((dev) => {
        const by = map.get(dev.id);
        return { name: dev.name, id: dev.id, role: dev.role, policy: policyLevel(s.config, dev.id), self: dev.id === myDevice, ...(by === undefined ? {} : { added_by: by.name, added_by_id: by.id }) };
      });
  }
  /** An agent that runs this sees the cards of trusted devices only, as in its own peer list. */
  const forPane = d.agent === undefined;
  const known = (): PeerRow[] => s.knownPeers({ forPane });
  /** What the agent sessions of this computer do (board.ts), by session id, as the last pass read it. */
  let works = new Map<string, Shown>();
  let worksAt = -Infinity;
  let looking = false;
  /**
   * A row's `work`: from its files for a session of this computer, from its card for one of another
   * device (`PeerRow.work`). The relay's `offline` goes before the files, and the last sign of life is
   * told to the minute, so that a session that works is no event every 10 seconds.
   */
  const workOf = (p: PeerRow): { work?: Shown } => {
    const { work } = workSaid(p);
    // As `wim board`: an agent that runs this gets no line that another agent wrote.
    return work === undefined ? {} : { work: d.agent === undefined ? work : unsaid(work) };
  };
  const workSaid = (p: PeerRow): { work?: Shown } => {
    const minute = (t: number): number => Math.floor(t / 60_000) * 60_000;
    // This device's rows have none here. A row from an older relay names no sid, and then matches none.
    if (p.work !== undefined) return { work: { ...p.work, ...(p.work.seen === undefined ? {} : { seen: minute(p.work.seen) }) } };
    const w = works.get(p.sid!);
    if (w === undefined || !p.address.endsWith(`@${d.device.name}`)) return {};
    // A session with a work.json always has a last sign of life.
    const seen = minute(w.seen!);
    if (p.status !== "offline") return { work: { ...w, seen } };
    const { why: _why, doing: _doing, waits_for: _waits, ...rest } = w;
    return { work: { ...rest, seen, state: "offline", since: s.hereTime(p.since), needs_person: false } };
  };
  let boardSaid = "";
  /** The settings a UI shows with the board: whether this device shares, and the slots by device name. */
  async function boardPass(): Promise<void> {
    if (d.board === undefined) return;
    const set = await d.board();
    const off = (await d.mesh.loadConfig()).share_cards === false;
    const slots = Object.fromEntries(s.roster.devices.flatMap((x) => (set.slots[x.id] === undefined ? [] : [[x.name, set.slots[x.id]!]])));
    const row = { share: !off && (await sharesWork(d.mesh)), ...(off ? { off: "share_cards" } : {}), slots };
    if (boardSaid !== JSON.stringify(row)) emit("board", row);
    boardSaid = JSON.stringify(row);
  }
  /** Reads them again; a change comes as a `peer` event once a snapshot went out. */
  async function workPass(): Promise<void> {
    if (!looking && Math.abs(d.now() - worksAt) < LOOK_AWAY_MS) return;
    await readWorks();
    // The hide-list is read after the files, as in the snapshot: a session forgotten meanwhile gets no row.
    await forgottenPass();
    if (synced) peers = diff("peer", shownRows(known()).map(sessionRow), (r) => r["address"] as string, peers, peerGone);
    await boardPass();
  }
  async function readWorks(): Promise<void> {
    worksAt = d.now();
    // Those the relay lists: a directory is kept for every session this computer ever had.
    const sids = known().flatMap((p) => (p.address.endsWith(`@${d.device.name}`) && p.sid !== undefined ? [p.sid] : []));
    works = await localWork(d.mesh, sids, d.device.name, d.env, d.now());
  }
  const sessionRow = (p: PeerRow): Row => ({
    address: p.address,
    sid: p.sid,
    kind: p.kind,
    status: p.status,
    since: p.since,
    rooms: p.rooms,
    ...(p.card === undefined ? {} : { card: p.card }),
    ...(p.client === undefined ? {} : { client: p.client }),
    // Beside `status`, which stays the relay's: withdrawn once the session is overdue (overduePass).
    ...(p.checkIn === undefined ? {} : { check_in: p.checkIn }),
    ...workOf(p),
    local: p.address.endsWith(`@${d.device.name}`),
  });
  const roomsOf = (rows: PeerRow[]): Row[] => {
    const rooms = new Map<string, string[]>();
    for (const p of rows) for (const r of p.rooms) rooms.set(r, [...(rooms.get(r) ?? []), p.address]);
    return [...rooms.entries()].sort().map(([name, members]) => ({ name, members }));
  };

  // ---- state the diffs compare against ----
  let devices = new Map<string, string>();
  let peers = new Map<string, string>();
  let held = new Map<string, { sid: string; row: Row }>();
  let leases = new Map<string, string>();
  let joins = new Map<string, string>();
  /** Per session: the history file being followed (by inode) and how far it was read. */
  const followed = new Map<string, { ino: bigint; offset: number }>();
  /** Whether a snapshot went out since the last connection change: peer changes count only then. */
  let synced = false;
  /** Peers paused and not yet resumed, per receiving session (pauseKey), as the `breaker` events reported them. */
  const paused = new Map<string, Row>();
  /**
   * When each paused row's pause started, by pauseKey, for a signed resume's cutoff: a row's `at`
   * is when this process saw it. A hold that recorded no pause gives its own time.
   */
  const pauseStarts = new Map<string, number>();
  const breaker = (b: Row, started = d.now()): void => {
    const { state: _state, ...row } = b;
    const key = pauseKey(b);
    if (b["state"] === "tripped" && !paused.has(key)) {
      paused.set(key, { ...row, at: d.now() });
      pauseStarts.set(key, started);
    }
    if (b["state"] === "resumed") {
      paused.delete(key);
      pauseStarts.delete(key);
    }
    emit("breaker", b);
  };
  /** The pause start of a hold's row: the pause it recorded, else the hold's own time. */
  const holdStart = (row: Row): number => (row["pause"] as { at: number } | undefined)?.at ?? (row["at"] as number);
  /** The person's hide-list (forgotten.ts) as last read, and its JSON, to tell a change. */
  const hideList = new ForgottenList(d.mesh.forgottenPath, d.env, d.now);
  let forgotten: Forgotten[] = [];
  let forgottenJson = "[]";
  /** The rows a UI is shown: none the person forgot on this device. */
  const shownRows = (rows: PeerRow[]): PeerRow[] => rows.filter((p) => !isForgotten(p, forgotten));

  const remember = <T>(rows: T[], key: (r: T) => string): Map<string, string> => new Map(rows.map((r) => [key(r), JSON.stringify(r)]));

  /** The join requests waiting on this device, as the UI sees them. */
  async function joinsNow(pending = new PendingJoins(d.mesh, d.env)): Promise<JoinRow[]> {
    const rows = await pending.list(s.roster, new Invites(d.mesh, d.env, d.now), d.now());
    return rows.map((r) => ({ name: r.name, id: r.id, invite: r.invite, at: r.at, exp: r.exp, own: r.own }));
  }
  const joinKey = (r: Row | JoinRow): string => `${r["invite"] as string}/${r["id"] as string}`;

  /** One pass at a time (the poll and an admit), so a request is announced once. */
  let joinsQueue: Promise<void> = Promise.resolve();
  function joinsPass(): Promise<void> {
    const run = joinsQueue.then(joinsPassNow);
    joinsQueue = run.catch(() => undefined);
    return run;
  }

  async function joinsPassNow(): Promise<void> {
    const pending = new PendingJoins(d.mesh, d.env);
    const rows = await joinsNow(pending);
    const next = remember(rows, joinKey);
    // One that cannot be read just now still waits: it is not taken back.
    for (const k of pending.skipped) if (joins.has(k)) next.set(k, joins.get(k)!);
    for (const r of rows) if (!joins.has(joinKey(r))) emit("join", { op: "add", request: r });
    for (const [k, text] of joins) if (!next.has(k)) emit("join", { op: "remove", request: JSON.parse(text) as Row });
    joins = next;
  }

  /**
   * The signer's decision over `ids` when this device's keys are in it (the person confirms it in
   * the signer's own terminal or dialog); undefined when they are not, and nothing changes.
   */
  async function signed(ask: Ask, verdict: DecisionVerdict, ids: readonly string[], code: string | undefined, peer?: string): Promise<Decision[] | undefined> {
    if (d.device.keyring.kind !== "signer") return undefined;
    const decide = d.decide;
    if (decide === undefined) throw new RequestError("needs_signer", `${NEEDS_SIGNER}, and this process cannot ask it`);
    // Nothing to ask the person about: an approve or refuse of ids no session holds any more.
    const held = new Set((await listAllHeld(d.mesh, d.env)).map((r) => r.id));
    if (verdict !== "resume" && !ids.some((id) => held.has(id))) throw new RequestError("not_found", `no held message ${ids[0]!}`);
    // The person may take minutes: the request gives up its turn meanwhile (ask), so other requests
    // are answered; when this process stops, the ask is dropped (stopping) and nothing is decided.
    const shown = code ?? decisionCode();
    return ask(() => decisionsFor((chunk) => decide({ mesh: s.config.mesh, verdict, ids: chunk, code: shown, ...(peer === undefined ? {} : { peer }) }, stopping.signal), ids));
  }

  /** `ci-preview` answers not yet allowed, by digest: a `ci-allow` takes only one of these, once. */
  const previews = new Map<string, { rule: CiRule; at: number }>();
  /** The marks `mesh-turn` made, by the token it answered, until `mesh-turn-release` uses it. */
  const turnMarks = new Map<string, { files: SessionFiles; mark: MeshMark }[]>();

  /** The signer's confirmation of a CI rules change, when this device's keys are in it; undefined when they are not. */
  function ciSigner(ask: Ask): SignedChange | undefined {
    if (d.device.keyring.kind !== "signer") return undefined;
    const change = d.ciChange;
    if (change === undefined) throw new RequestError("needs_signer", `${CI_NEEDS_SIGNER}, and this process cannot ask it`);
    // As a decision on held messages: the request gives up its turn while the person reads it.
    return (req) => ask(() => change(req, stopping.signal));
  }

  /** The rule a `ci-preview` describes: from its fields, or (`from`) an unapproved rule's terms, approved again. */
  async function previewRule(i: z.infer<(typeof Args)["ci-preview"]>, signer: boolean): Promise<CiRule> {
    if (i.from !== undefined) {
      const was = signer && isCiRuleId(i.from) ? (await rulesNow(d.mesh, d.device)).unsigned.find((r) => r.id === i.from) : undefined;
      if (was === undefined) throw new RequestError("not_found", "no CI rule waiting for the signer's approval has that id");
      // Ids it pinned are not kept: the file is not signed, so they are read again.
      const { pins: _pins, ...terms } = was;
      try {
        return checkRule({ ...terms, id: ulid(d.now()) } as CiRule);
      } catch (e) {
        // A rule on disk the signer could not sign (checkRule): refused before any preview.
        throw new RequestError("input", (e as Error).message);
      }
    }
    if (i.via === undefined || i.repo === undefined) throw new RequestError("input", "ci-preview takes via and repo, or from");
    const flags = new Map<string, string | true>();
    for (const k of ["ref", "tag", "workflow", "environment"] as const) if (i[k] !== undefined) flags.set(k, i[k]);
    if (i.events !== undefined) flags.set("event", i.events.join(","));
    if (i.hold === true) flags.set("hold", true);
    if (i.unprotected === true) flags.set("unprotected", true);
    try {
      return ruleOf(i.via, i.repo, flags, d.now());
    } catch (e) {
      throw new RequestError("input", (e as Error).message);
    }
  }

  /** Decides one held id wherever it is held; false when nothing held it. */
  async function decideOne(id: string, verdict: Verdict, decision: Decision | undefined): Promise<boolean> {
    // This process decides its own items itself (it can send the receipt); others on disk.
    const mine = (await s.held.get(id)) !== undefined;
    // Checked before its own copy is decided: another session may hold the same task for its person.
    if (mine && verdict === "approve" && decision === undefined && (await listAllHeld(d.mesh, d.env)).some((r) => r.id === id && needsItsSession(r))) throw new SetupError(ASSIGNMENT_WHERE(id));
    if (mine) await s.decide(id, verdict, decision);
    const others = await decideHeld(d.mesh, id, verdict, d.env, d.now, s.sid, decision);
    return mine || others > 0;
  }

  /**
   * Decides the set the person was shown: exactly those ids, all from one set, checked before any
   * is decided. `decided` lists the ids this request decided; `gone` the ids it was sent that were
   * no longer held, before the loop or decided elsewhere during it; an item that arrived after the
   * UI drew the set is not in `ids`, so it stays held. Approving never covers a notice that pins its
   * rule's ids (`kept`): that one is approved on its own, at the person's terminal.
   */
  async function decideSet(ask: Ask, held: string, ids: readonly string[], verdict: Verdict, code: string | undefined): Promise<Row> {
    if (!ids.includes(held) || !ids.every(isUlid)) throw new RequestError("input", "set must be the held ids shown, held among them");
    // The rules are read after the rows, as heldNow reads them (see there).
    const rows = await listAllHeld(d.mesh, d.env);
    const rules = await loadCiRules(d.mesh.ciRulesPath).catch(() => []);
    const unique = [...new Set(ids)];
    const now = unique.flatMap((id) => rows.filter((r) => r.id === id).slice(0, 1));
    // The set is the one its ids still held are in: `held` itself may have been decided elsewhere.
    const first = now.find((r) => r.id === held) ?? now[0];
    if (first === undefined) throw new RequestError("not_found", `no held message ${held}`);
    const key = setKey(first, rules);
    const stranger = now.find((r) => setKey(r, rules) !== key);
    if (stranger !== undefined) throw new RequestError("input", `${stranger.id} is not held in the same set as ${held}: each set is decided on its own`);
    const decided: string[] = [];
    const gone = unique.filter((id) => !now.some((r) => r.id === id));
    // Nor a held assignment, unless the signer signs for it: that one is approved in its own session.
    const elsewhere = new Set(s.signed ? [] : rows.filter(needsItsSession).map((r) => r.id));
    const kept = now.filter((r) => verdict === "approve" && (pinsIds(r) || elsewhere.has(r.id))).map((r) => r.id);
    const go = now.filter((r) => !kept.includes(r.id));
    const decisions = go.length === 0 ? undefined : await signed(ask, verdict, go.map((r) => r.id), code);
    for (const r of go) {
      if (await decideIfHeld(r.id, verdict, decisionFor(decisions, r.id))) decided.push(r.id);
      else gone.push(r.id);
    }
    return { decided, kept, gone };
  }

  /** decideOne, with an item decided elsewhere meanwhile (not found) as false; any other error is thrown. */
  async function decideIfHeld(id: string, verdict: Verdict, decision: Decision | undefined): Promise<boolean> {
    try {
      return await decideOne(id, verdict, decision);
    } catch (error) {
      if (error instanceof ClientError && error.code === "not_found") return false;
      throw error;
    }
  }

  /** Every held item on this device, keyed by holding session and id. */
  async function heldNow(): Promise<Map<string, { sid: string; row: Row }>> {
    const out = new Map<string, { sid: string; row: Row }>();
    // The held items first, then the rules: a rule saved before a notice for it was held is then
    // always read with it. Read the other way round, a pass that read the rules just before the
    // rule was saved and listed the items just after showed its notice as one whose rule was removed.
    const listed = await listAllHeld(d.mesh, d.env);
    const rules = await loadCiRules(d.mesh.ciRulesPath).catch(() => []);
    const addresses = new Map<string, string>();
    for (const h of listed) {
      const address = addresses.get(h.sid) ?? (await addressOf(h.sid));
      addresses.set(h.sid, address);
      out.set(`${h.sid}/${h.id}`, { sid: h.sid, row: heldRow(h, address, rules, d.agent !== undefined) });
    }
    return out;
  }

  async function snapshot(): Promise<void> {
    // Offline, the snapshot is what this session last knew; it never waits for the relay.
    const online = s.link?.isOpen === true;
    const all = await peerRows();
    const leaseRows = online ? await s.listLeases().catch(() => []) : [];
    held = await heldNow();
    const heldRows = [...held.values()].map((h) => h.row);
    const joinRows = await joinsNow();
    joins = remember(joinRows, joinKey);
    const devs = await deviceRows();
    devices = remember(devs, (r) => r["id"] as string);
    leases = remember(leaseRows, (l) => l.name);
    // Running pauses on disk count as paused peers too (from before this process started, or in
    // another session), and so do breaker holds an older client wrote without a pause file.
    for (const p of await listAllPauses(d.mesh, d.env, d.now())) {
      const row = { peer: p.from, session: await addressOf(p.sid), at: p.at, reason: p.rule, until: p.until, auto: p.auto };
      if (!paused.has(pauseKey(row))) {
        paused.set(pauseKey(row), row);
        pauseStarts.set(pauseKey(row), p.at);
      }
    }
    for (const h of held.values()) {
      const row = pausedFromHold(h.row);
      if (h.row["reason"] === "breaker" && !paused.has(pauseKey(row))) {
        paused.set(pauseKey(row), row);
        pauseStarts.set(pauseKey(row), holdStart(h.row));
      }
    }
    await readWorks();
    // The hide-list is read last, and the rows filtered with it in the same turn as the emit, so a
    // forget another process made meanwhile is never published with rows from before it.
    forgotten = await hideList.read();
    forgottenJson = JSON.stringify(forgotten);
    const rows = shownRows(all);
    peers = remember(rows.map(sessionRow), (r) => r["address"] as string);
    synced = true;
    emit("snapshot", { devices: devs, sessions: rows.map(sessionRow), rooms: roomsOf(rows), leases: leaseRows, held: heldRows, breakers: [...paused.values()], joins: joinRows, forgotten });
  }

  /** The relay's peer rows: fresh while connected, else what this session last knew (never waiting for the relay). */
  async function peerRows(): Promise<PeerRow[]> {
    return s.link?.isOpen === true ? s.listPeers({ forPane }).catch(known) : known();
  }

  /**
   * Reads the hide-list again (this process or another changed it): on a change, a `forgotten`
   * event, and, once a snapshot went out, the session rows it now hides or shows.
   */
  async function forgottenPass(): Promise<void> {
    const next = await hideList.read();
    const text = JSON.stringify(next);
    if (text === forgottenJson) return;
    forgotten = next;
    forgottenJson = text;
    emit("forgotten", { entries: next });
    if (synced) peers = diff("peer", shownRows(known()).map(sessionRow), (r) => r["address"] as string, peers, peerGone);
    else {
      // Between connections no row is added (the snapshot after `open` brings them), but a row the
      // UI holds that is now hidden still leaves at once.
      for (const p of known()) {
        if (!peers.has(p.address) || !isForgotten(p, next)) continue;
        peers.delete(p.address);
        emit("peer", { address: p.address, removed: true });
      }
    }
  }

  /**
   * Reports each session that stopped checking in (standby.ts). Nothing arrives then, so only this
   * process's own clock says it, connected or not: a row the UI holds never stays on standby.
   */
  function overduePass(): void {
    for (const p of shownRows(known())) {
      const was = peers.get(p.address);
      if (was === undefined || p.checkIn !== undefined || (JSON.parse(was) as Row)["check_in"] === undefined) continue;
      const row = sessionRow(p);
      peers.set(p.address, JSON.stringify(row));
      emit("peer", row);
    }
  }

  /** Emits rows that are new or changed since the last look, and `removed` for rows now gone. */
  function diff(kind: string, rows: Row[], key: (r: Row) => string, last: Map<string, string>, gone: (old: Row) => Row): Map<string, string> {
    const next = new Map<string, string>();
    for (const r of rows) {
      const k = key(r);
      const text = JSON.stringify(r);
      next.set(k, text);
      if (last.get(k) !== text) emit(kind, r);
    }
    for (const [k, text] of last) if (!next.has(k)) emit(kind, { ...gone(JSON.parse(text) as Row), removed: true });
    return next;
  }
  const deviceGone = (r: Row): Row => ({ name: r["name"], id: r["id"] });
  const peerGone = (r: Row): Row => ({ address: r["address"] });

  /** A history entry as a message row: `to` lists an outgoing message's recipients. */
  const messageRow = (e: HistoryEntry, session: string): Row => ({ ...(d.agent === undefined ? e : withoutText(e)), session, ...(e.dir === "out" ? { to: e.peer.split(",") } : {}) });

  // ---- message events: follow every local session's history ----
  /** A local session's address, from its state (the name the relay last assigned), read each time: a rename changes it. */
  async function addressOf(sid: string): Promise<string> {
    const state = await new SessionFiles(d.mesh, sid, d.env).load();
    return state?.address ?? `${state?.name ?? "?"}@${d.device.name}`;
  }

  /** Emits the whole lines of `handle` from `start`, at most FOLLOW_READ_MAX bytes; returns the new offset. */
  async function readLines(handle: FileHandle, start: number, size: number, sid: string): Promise<number> {
    const buf = Buffer.alloc(Math.min(size - start, FOLLOW_READ_MAX));
    const { bytesRead } = await handle.read(buf, 0, buf.length, start);
    // Only whole lines: a line still being written is read on the next pass.
    const end = buf.subarray(0, bytesRead).lastIndexOf(0x0a) + 1;
    if (end === 0) {
      // A full pass with no line end in it is not a history line: skip it. What follows up to the
      // next line end then reads as a damaged line, and is skipped too.
      return bytesRead === FOLLOW_READ_MAX ? start + bytesRead : start;
    }
    const address = await addressOf(sid);
    for (const line of buf.subarray(0, end).toString("utf8").split("\n")) {
      const entry = parseEntry(line);
      if (entry !== undefined) emit("message", messageRow(entry, address));
    }
    return start + end;
  }

  /**
   * Goes on in the history files rotated away since the last pass: the one `was` stands in, found by
   * its inode, then those rotated after it, in order. Where the follower stands after one read, or
   * undefined when nothing is left in them.
   */
  async function drainRotated(files: SessionFiles, was: { ino: bigint; offset: number }, sid: string): Promise<{ ino: bigint; offset: number } | undefined> {
    let found = false;
    // A rotated name sorts by its time.
    for (const name of (await fs.readdir(files.dir)).sort()) {
      if (!/^history-[0-9A-Z]{26}\.jsonl$/.test(name)) continue;
      const handle = await openHistory(join(files.dir, name));
      if (handle === undefined) continue;
      try {
        const st = await handle.stat({ bigint: true });
        if (!found && st.ino !== was.ino) continue;
        const start = found ? 0 : was.offset;
        found = true;
        const offset = Number(st.size) > start ? await readLines(handle, start, Number(st.size), sid) : start;
        if (offset !== start) return { ino: st.ino, offset };
      } finally {
        await handle.close();
      }
    }
    return undefined;
  }

  async function followOne(sid: string, initial: boolean): Promise<void> {
    const files = new SessionFiles(d.mesh, sid, d.env);
    const handle = await openHistory(files.historyPath);
    if (handle === undefined) return;
    try {
      const st = await handle.stat({ bigint: true });
      const size = Number(st.size);
      const was = followed.get(sid);
      // At start nothing is replayed; a file seen first later is read from its beginning.
      if (initial) return void followed.set(sid, { ino: st.ino, offset: size });
      let start = 0;
      // Another inode is the successor after a rotation: what was left in the old file comes first.
      // One read a pass, as for the file itself.
      if (was !== undefined && was.ino !== st.ino) {
        const left = await drainRotated(files, was, sid);
        if (left !== undefined) return void followed.set(sid, left);
      }
      // The same file, unless it was cut shorter in place.
      else if (was !== undefined && was.offset <= size) start = was.offset;
      followed.set(sid, { ino: st.ino, offset: start === size ? start : await readLines(handle, start, size, sid) });
    } finally {
      await handle.close();
    }
  }

  async function follow(initial: boolean): Promise<void> {
    // One session's damaged or unreadable history never stops the others' in the same pass.
    for (const sid of await listSessions(d.mesh)) await followOne(sid, initial).catch(() => undefined);
  }

  async function heldPass(): Promise<void> {
    const next = await heldNow();
    // Pairs of (session, peer) already paused, so one pause is reported once.
    const pausedIn = new Set([...held.values()].filter((o) => o.row["reason"] === "breaker").map((o) => `${o.sid} ${o.row["from"] as string}`));
    for (const [k, h] of next) {
      const was = held.get(k);
      // A row that changed (its CI rule was removed or pinned: its set or its title) is sent again,
      // so the UI regroups or relabels it. Every field of a row is read from disk, none is relative
      // to now, so an unchanged row compares equal from pass to pass.
      if (was !== undefined && stableJson(was.row) === stableJson(h.row)) continue;
      emit("held", { op: "add", item: h.row });
      if (was !== undefined) continue;
      // Another local session's first breaker hold for a peer shows that peer as paused there.
      // This process's own breaker reports itself, with the reason.
      const pair = `${h.sid} ${h.row["from"] as string}`;
      if (h.row["reason"] === "breaker" && h.sid !== s.sid && !pausedIn.has(pair)) {
        pausedIn.add(pair);
        const { at: _at, ...row } = pausedFromHold(h.row);
        breaker({ ...row, state: "tripped" }, holdStart(h.row));
      }
    }
    for (const [k, h] of held) if (!next.has(k)) emit("held", { op: "remove", item: h.row });
    held = next;
  }

  async function poll(): Promise<void> {
    // The hide list first, so a session just forgotten gets no row for no longer checking in. Neither
    // waits for the histories, which a directory that cannot be read would stop.
    await forgottenPass();
    overduePass();
    await follow(false);
    await heldPass();
    await joinsPass();
    devices = diff("device", await deviceRows(), (r) => r["id"] as string, devices, deviceGone);
  }

  async function leasePass(): Promise<void> {
    if (s.link === undefined) return;
    const rows = await s.listLeases();
    const next = remember(rows, (l) => l.name);
    for (const l of rows) if (leases.get(l.name) !== JSON.stringify(l)) emit("lease", l);
    for (const name of leases.keys()) if (!next.has(name)) emit("lease", { name, released: true });
    leases = next;
  }

  // ---- requests ----
  async function history(a: z.infer<typeof Args.history>): Promise<Row> {
    const want = a.limit ?? 50;
    const sessions: Array<{ address: string; history: History }> = [];
    for (const sid of await listSessions(d.mesh)) {
      const address = await addressOf(sid);
      if (a.session !== undefined && a.session !== address) continue;
      sessions.push({ address, history: new History(new SessionFiles(d.mesh, sid, d.env).historyPath, d.now) });
    }
    const shown = (e: HistoryEntry): boolean => a.peer === undefined || e.peer.split(",").includes(a.peer);
    // The page ends just before `before`: its time bounds what each session is asked for.
    let until: number | undefined;
    for (const { history: h } of a.before === undefined ? [] : sessions) {
      const cut = await h.find(a.before!);
      if (cut !== undefined && shown(cut)) {
        until = cut.at;
        break;
      }
    }
    // Each session gives at most a page (plus entries at the cut's own time), never its whole file.
    const ask = { limit: want + TIE_SLACK, max: want + TIE_SLACK, ...(until === undefined ? {} : { before: until + 1 }), ...(a.peer === undefined ? {} : { peer: a.peer }) };
    const all: HistoryEntry[] = [];
    for (const { address, history: h } of sessions) for (const e of await h.query(ask)) all.push(messageRow(e, address) as HistoryEntry);
    // A stable sort keeps each file's own order for entries with the same time.
    all.sort((x, y) => x.at - y.at);
    const cut = a.before === undefined ? -1 : all.findIndex((e) => e.id === a.before);
    const upto = cut === -1 ? all : all.slice(0, cut);
    return { messages: upto.slice(-want) };
  }

  // `a` was validated against Args[op], so each branch reads it as that shape.
  async function run(op: Op, a: any, ask: Ask): Promise<Row> {
    switch (op) {
      case "snapshot":
        await snapshot();
        return {};
      case "history":
        return history(a as z.infer<typeof Args.history>);
      case "send": {
        const i = a as z.infer<typeof Args.send>;
        return s.send(i.to, i.text, { ...(i.reply_to === undefined ? {} : { reply_to: i.reply_to }), ...(i.kind === undefined ? {} : { kind: i.kind }) });
      }
      case "send_file": {
        const i = a as z.infer<typeof Args.send_file>;
        if (!isAbsolute(i.path)) throw new RequestError("input", "path must be absolute");
        return s.sendFile(i.to, i.path);
      }
      case "approve":
      case "refuse": {
        personOnly(d.agent, op === "approve" ? "approving a held message" : "refusing a held message");
        const i = a as { held: string; set?: string[]; code?: string };
        if (!isUlid(i.held)) throw new RequestError("input", "held must be a held message id");
        const verdict = op === "approve" ? "approve" : "refuse";
        if (i.set !== undefined) return decideSet(ask, i.held, i.set, verdict, i.code);
        if (!(await decideOne(i.held, verdict, decisionFor(await signed(ask, verdict, [i.held], i.code), i.held)))) throw new RequestError("not_found", `no held message ${i.held}`);
        return {};
      }
      case "trust":
      case "untrust": {
        personOnly(d.agent, "changing a device's trust");
        const name = (a as { device: string }).device;
        const target = s.roster.devices.find((x) => x.name === name);
        if (target === undefined) throw new RequestError("not_found", `no device named ${sanitizeForDisplay(name)}`);
        const policy = await setDevicePolicy(d.mesh, target.id, trustLevel(op, (a as { relayed?: boolean }).relayed === true, target.id === s.device.id));
        s.config = await d.mesh.loadConfig();
        devices = diff("device", await deviceRows(), (r) => r["id"] as string, devices, deviceGone);
        return { policy };
      }
      case "resume": {
        personOnly(d.agent, "releasing what the loop breaker held");
        const { peer, code } = a as { peer: string; code?: string };
        // What the pause holds now, for the signer to show: a resume releases only those.
        const device = peer.split("@")[1];
        const holds = (await listAllHeld(d.mesh, d.env)).filter((r) => r.reason === "breaker" && r.from.split("@")[1] === device).map((r) => r.id);
        // More than one decision takes holds in chunks; without a signer, one resume with none.
        let released = 0;
        let later = 0;
        // A signed resume lifts only the pauses that started by its time (resumeOffline).
        let upTo = Number.NEGATIVE_INFINITY;
        for (const decision of (await signed(ask, "resume", [...new Set(holds)], code, peer)) ?? [undefined]) {
          released += (await s.resumePeer(peer, decision)) + (await resumeEverywhere(d.mesh, peer, d.env, d.now, s.sid, decision, (n) => void (later += n)));
          upTo = Math.max(upTo, decision?.at ?? Number.POSITIVE_INFINITY);
        }
        // The resume lifts the device's pauses in every local session (the breaker counts per sender
        // device), so every row for a session of that device goes, whichever address it names. A
        // session another process runs lifts its own at its next pass; its row goes now.
        for (const [key, row] of [...paused]) {
          if ((row["peer"] as string).split("@")[1] === device && pauseStarts.get(key)! <= upTo) breaker({ peer: row["peer"], session: row["session"], state: "resumed" });
        }
        return { released, ...(later === 0 ? {} : { later }) };
      }
      case "ci-list": {
        personOnly(d.agent, "listing the CI rules");
        const file = await readCiRulesFile(d.mesh.ciRulesPath);
        const signer = d.device.keyring.kind === "signer";
        const h = honouredRules(file, { signer, signPub: d.device.keyring.signPub, device: d.device.id, mesh: s.config.mesh });
        // In `wim ci list`'s order, so a rule here has the number it has there.
        const rules = allRules(file).map((r) => ({ id: r.id, via: r.via, repo: r.repo, ref: r.ref, line: ruleLine(r), honoured: h.honoured.includes(r) }));
        return { signer, rules, ...(h.why === undefined ? {} : { why: h.why }), recipient: (await recipient(d.mesh, d.device)).code };
      }
      case "ci-preview": {
        personOnly(d.agent, "allowing a CI sender");
        const signer = d.device.keyring.kind === "signer";
        const base = await previewRule(a as z.infer<(typeof Args)["ci-preview"]>, signer);
        const now = await allowBase(d.mesh, d.device, signer);
        try {
          roomFor(countedRules(now, signer), base, signer ? now.unsigned : []);
        } catch (e) {
          throw new RequestError("refused", (e as Error).message);
        }
        const pins = await publicIds(d.fetch, base.via, base.repo);
        const patterns = base.via === "github" && isCiRefPattern(base.ref) ? await relayTakesPatterns(d.mesh, d.fetch) : "yes";
        const lines = allowLines(base, pins, patterns);
        const rule = checkRule({ ...base, ...(pins === undefined ? {} : { pins }) } as CiRule);
        const digest = ciDigest(rule, lines);
        previews.set(digest, { rule, at: d.now() });
        if (previews.size > CI_PREVIEWS_MAX) previews.delete(previews.keys().next().value!);
        return { rule, lines, digest, signer };
      }
      case "ci-allow": {
        personOnly(d.agent, "allowing a CI sender");
        const i = a as z.infer<(typeof Args)["ci-allow"]>;
        const shown = previews.get(i.digest);
        if (shown === undefined || d.now() - shown.at > CI_PREVIEW_TTL_MS || stableJson(shown.rule) !== stableJson(i.rule)) {
          throw new RequestError("stale", "this is not the rule last shown with that text, or it was shown too long ago: nothing changed; preview it again");
        }
        previews.delete(i.digest);
        const kept = await addRule(d.mesh, ciSigner(ask), shown.rule, () => undefined, i.code ?? decisionCode());
        // `kept`: where the first signed write kept the 1.x rules file, for the UI to say.
        return { id: shown.rule.id, ...(kept === undefined ? {} : { kept, line: keptLine(kept, d.mesh.ciRulesPath) }) };
      }
      case "ci-remove": {
        personOnly(d.agent, "removing a CI rule");
        const i = a as z.infer<(typeof Args)["ci-remove"]>;
        const rule = isCiRuleId(i.id) ? (await rulesNow(d.mesh, d.device)).all.find((r) => r.id === i.id) : undefined;
        if (rule === undefined) throw new RequestError("not_found", "no CI rule with that id");
        await removeRule(d.mesh, d.device, ciSigner(ask), rule, () => undefined, i.code ?? decisionCode());
        return { removed: rule.id };
      }
      case "invite": {
        personOnly(d.agent, "inviting a device");
        // Never `auto`: a UI's invite is always admitted by the person, with the code they type.
        // `own` is the person's answer in the UI's own dialog, kept in the record, never in the code.
        const i = a as z.infer<typeof Args.invite>;
        const made = await issueInvite(s, { ttlMs: i.exp ?? 3_600_000, auto: false, own: i.own === true, now: d.now, short: true });
        // With a short code, `code` is it and `exp` its end; `full` is the full code, for older devices.
        if (made.short === undefined) return { code: made.code, invite: made.inviteId, exp: made.exp };
        return { code: made.short.code, invite: made.inviteId, exp: made.short.exp, full: made.code };
      }
      case "forget-session": {
        personOnly(d.agent, "forgetting a session");
        const all = await peerRows();
        const row = sessionToForget(all, (a as { address: string }).address, s.address);
        await hideList.forget([row], all);
        await forgottenPass();
        return { address: row.address };
      }
      case "forget-device": {
        personOnly(d.agent, "forgetting a device");
        const name = (a as { device: string }).device;
        const all = await peerRows();
        const plan = deviceToForget(all, name, s.roster.devices.map((x) => x.name), d.device.name);
        await hideList.forget(plan.offline, all, true);
        await forgottenPass();
        return { device: name, forgotten: plan.offline.map((p) => p.address).sort(), online: plan.online, in_roster: plan.inRoster };
      }
      case "unforget": {
        const i = a as z.infer<(typeof Args)["unforget"]>;
        if ((i.address === undefined) === (i.device === undefined)) throw new RequestError("input", "unforget takes address or device, exactly one");
        // Each in its own shape, so a bare name is never read as a device.
        if (i.address !== undefined && !i.address.includes("@")) throw new RequestError("input", "address is name@device");
        if (i.device?.includes("@") === true) throw new RequestError("input", "device is a device name, without @");
        const restored = await hideList.unforget(i.address ?? i.device!);
        await forgottenPass();
        return { restored };
      }
      case "mesh-turn": {
        // Marks a local session's next turn a mesh turn, as `wim hook` does before a wake
        // (SECURITY-MODEL section 7.1): what the agent sends in it is derived. It only ever marks
        // more as derived, so an agent's events process may ask it too. The session's turn end
        // ends it.
        const { session } = a as z.infer<(typeof Args)["mesh-turn"]>;
        if (session === s.address) throw new RequestError("self", "this events process's own session takes no turns");
        // Only a running session, by the address in its state now. The relay gives an address to one
        // live session at a time.
        const found: SessionFiles[] = [];
        for (const sid of await listSessions(d.mesh)) {
          const files = new SessionFiles(d.mesh, sid, d.env);
          // Running in another process, or in this one beside the events session (as in an embedding host).
          if (sid === s.sid || !((await files.isLiveElsewhere()) || (await files.holds()))) continue;
          // One the relay has not given an address yet, or whose state cannot be read, is not a session a UI can name.
          if ((await files.load().catch(() => undefined))?.address === session) found.push(files);
        }
        if (found.length === 0) throw new RequestError("not_found", `no running session on this device has the address ${sanitizeForDisplay(session)}`);
        // A session already in a turn (its own, or a mesh turn) is not given another: the UI waits
        // for its turn end. A turn its agent gives no turn-start hook for cannot be seen here.
        for (const files of found) {
          const now = (await readText(files.presencePath).catch(() => undefined))?.trim();
          if (now === "busy" || now === "busy-mesh") throw new RequestError("busy", `${sanitizeForDisplay(session)} is in a turn`);
        }
        const marks: { files: SessionFiles; mark: MeshMark }[] = [];
        for (const files of found) marks.push({ files, mark: await markMeshTurn(files, d.env) });
        const token = ulid();
        turnMarks.set(token, marks);
        if (turnMarks.size > TURN_MARKS_MAX) turnMarks.delete(turnMarks.keys().next().value!);
        return { session, token };
      }
      case "board-look": {
        looking = (a as z.infer<(typeof Args)["board-look"]>).looking;
        return {};
      }
      case "mesh-turn-release": {
        // Only a mark this process made and that still stands: never a turn that started since, nor
        // another writer's mark. Used once.
        const { token } = a as z.infer<(typeof Args)["mesh-turn-release"]>;
        const marks = turnMarks.get(token) ?? [];
        turnMarks.delete(token);
        let released = false;
        for (const { files, mark } of marks) if (await releaseMark(files, mark, d.now(), d.env)) released = true;
        return { released };
      }
      case "admit": {
        personOnly(d.agent, "admitting a device");
        const i = a as z.infer<typeof Args.admit>;
        const decision = await admitPending(s, i.device, i.code, d.now, i.invite);
        if (decision.outcome !== "admitted") throw new RequestError("refused", `could not admit ${sanitizeForDisplay(i.device)}: ${decision.reason!}`);
        // The device is in the mesh: what the list of requests does now is for the next poll, not for this answer.
        await joinsPass().catch(() => undefined);
        devices = diff("device", await deviceRows(), (r) => r["id"] as string, devices, deviceGone);
        // `trusted`: an own-device invite set `deliver` for it (the UI says how to undo that).
        // `namesake`, `unread`: why an own-device invite did not, when it is not one of the invites.
        return { device: i.device, trusted: decision.trusted === true, ...(decision.namesake === true ? { namesake: true } : {}), ...(decision.unread === true ? { unread: true } : {}) };
      }
    }
  }

  async function handle(line: string, ask: Ask): Promise<void> {
    let id: string | undefined;
    try {
      let raw: unknown;
      try {
        raw = JSON.parse(line);
      } catch {
        throw new RequestError("input", "not JSON");
      }
      const req = Request.safeParse(raw);
      if (!req.success) {
        id = typeof (raw as { id?: unknown } | null)?.id === "string" ? (raw as { id: string }).id : undefined;
        throw new RequestError("input", "a request is { v: 1, id, op, args? }");
      }
      id = req.data.id;
      if (!Object.hasOwn(Args, req.data.op)) throw new RequestError("input", `unknown op ${req.data.op}`);
      const op = req.data.op as Op;
      const args = Args[op].safeParse(req.data.args ?? {});
      if (!args.success) throw new RequestError("input", args.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
      const result = await run(op, args.data as never, ask);
      emit("response", { id, ok: true, result });
    } catch (error) {
      const code = error instanceof RequestError ? error.code : error instanceof ClientError ? (error.code === "secret" ? "refused" : error.code === "bad_address" ? "input" : error.code) : "error";
      emit("response", { ...(id === undefined ? {} : { id }), ok: false, error: { code, message: (error as Error).message } });
    }
  }

  // ---- wiring ----
  emit("hello", {
    version: d.version,
    device: { name: d.device.name, id: d.device.id },
    // Where the device keys are: in this process (`local`), or in the signer (`signer`).
    keys: d.device.keyring.kind,
    // The agent variable this process inherited, if any: then every decision of the person's is
    // refused here, and a UI says so.
    ...(d.agent === undefined ? {} : { agent: d.agent }),
    session: s.address,
    relay: relayHost(s.config.relay),
    mesh: `${s.config.mesh.slice(0, 4)}…`,
  });
  s.on("connection", (state: string, detail?: string) => {
    synced = false;
    // The relay may have given another name than the one asked for (a second VS Code window).
    emit("connection", { state, ...(state === "open" ? { session: s.address } : {}), ...(detail === undefined ? {} : { detail }) });
    if (state === "open") void snapshot().catch(() => undefined);
  });
  s.on("peers", () => {
    // Rows that arrive with `ready` belong to the snapshot that follows `open`, not to changes.
    if (!synced) return;
    peers = diff("peer", shownRows(known()).map(sessionRow), (r) => r["address"] as string, peers, peerGone);
  });
  s.on("receipt", (f: { id: string; to: string; status: string }) => emit("receipt", { id: f.id, to: f.to, status: f.status }));
  // The relay's notice of queued items that expired unread: metadata only, never text.
  s.on("expired", (f: ExpiredNoticeFrame) =>
    emit("expired", f.role === "sender" ? { role: f.role, to: f.to, ids: f.ids, count: f.count, bytes: f.bytes, first: f.first, last: f.last } : { role: f.role, from: f.from, count: f.count, first: f.first, last: f.last }),
  );
  // This process's own breaker: the receiving session is its own.
  s.on("breaker", (b: Row) => breaker({ ...b, session: s.address }));

  await follow(true);
  // The hide-list as it is now is the baseline: the first poll reports changes only.
  forgotten = await hideList.read();
  forgottenJson = JSON.stringify(forgotten);
  held = await heldNow();
  await boardPass();
  joins = remember(await joinsNow(), joinKey);
  // Devices are part of the first snapshot, not changes before it: the baseline carries who added
  // each, so the first poll does not report every device as changed.
  devices = remember(await deviceRows(), (r) => r["id"] as string);
  s.start();

  let busy = false;
  const tick = setInterval(() => {
    if (busy) return;
    busy = true;
    const failed = (): undefined => undefined;
    void poll()
      .catch(failed)
      // Last and apart: neither a slow disk nor a failure here holds up messages, joins and histories.
      .then(workPass)
      .catch(failed)
      .finally(() => (busy = false));
  }, d.pollMs ?? 500);
  const leaseTick = setInterval(() => void leasePass().catch(() => undefined), d.leasePollMs ?? 5000);

  /** Aborted once this process stops (stdin closed or the signal): asks still open are dropped. */
  const stopping = new AbortController();
  // Requests are answered in order, one at a time; a request waiting for the person in the signer
  // gives up its turn meanwhile (ask), and takes the next free turn for what it does after.
  let queue: Promise<void> = Promise.resolve();
  const inflight = new Set<Promise<void>>();
  /** The next turn: resolves once every earlier turn ended, with the function that ends this one. */
  const turn = (): Promise<() => void> => {
    let end!: () => void;
    const ended = new Promise<void>((resolve) => (end = resolve));
    const mine = queue.then(() => end);
    queue = queue.then(() => ended);
    return mine;
  };
  const lines = createInterface({ input: d.input });
  lines.on("line", (line) => {
    if (line.trim() === "") return;
    const job = turn().then(async (first) => {
      let end = first;
      const ask: Ask = async (fn) => {
        end();
        try {
          return await fn();
        } finally {
          end = await turn();
        }
      };
      try {
        await handle(line, ask);
      } finally {
        end();
      }
    });
    inflight.add(job);
    void job.then(() => inflight.delete(job));
  });
  const ended = new Promise<void>((resolve) => lines.once("close", resolve));
  const aborted = new Promise<void>((resolve) => (d.signal.aborted ? resolve() : d.signal.addEventListener("abort", () => resolve(), { once: true })));
  await Promise.race([ended, aborted]);
  // Asks still waiting for the person are dropped, so the requests in flight end now.
  stopping.abort();
  clearInterval(tick);
  clearInterval(leaseTick);
  lines.close();
  await Promise.all(inflight);
}

export type SetupDeps = {
  home: Home;
  /** The name a new device takes when the request names none (the CLI's, from the host name). */
  defaultName: string;
  dialer: Dialer;
  version: string;
  write: (line: string) => void;
  input: Readable;
  signal: AbortSignal;
  now: () => number;
  agent?: string;
  /** Reads a short invite code's box from its relay (`fetch`). */
  fetch: BoxFetcher;
  /** Where `wim recovery show` finds a held recovery code (secretout.ts `showPaths`). */
  platform: Platform;
  /** How long a new mesh's recovery code waits for `wim recovery show` (tests shorten it). */
  recoveryMs?: number;
};

const SetupArgs = z.object({ code: z.string().min(1).max(16 * 1024), name: z.string().optional() });
const CreateArgs = z.object({ name: z.string().optional(), relay: z.string().min(1).max(2048).optional() });
/** The client's own words for a relay that refuses a new mesh (cli.ts `createHere`); the relay's text is not repeated. */
const CREATE_REFUSED: Record<string, string> = {
  full: "the relay refused to create the mesh: it has reached its limit of new meshes. Choose another relay, or run your own (packages/relay-node)",
  unauthorized: "the relay refused to create the mesh: it is not accepting new meshes, or it needs an operator key, which only wim mesh create --key-env NAME in a terminal can pass",
};

/**
 * `wim events --json` on a device in no mesh yet (docs/events.md, setup mode): a `setup` event
 * instead of `hello`, and two requests. `join` is answered once the comparison code is known; the
 * outcome follows as a `joined` or `join_failed` event. `create` makes a mesh with this device as
 * its admin and holds the recovery code for `wim recovery show`, which the person runs in a
 * terminal of their own; `created` follows when the hold ends. After `joined` or `created` the
 * process ends, and the UI starts it again, now in the mesh.
 */
export async function runSetupEvents(d: SetupDeps): Promise<void> {
  const emit = (type: string, fields: Row = {}): void => d.write(JSON.stringify({ v: EVENTS_VERSION, type, at: d.now(), ...fields }));
  const known = await d.home.loadDevice();
  emit("setup", { version: d.version, device: known === undefined ? null : { name: known.name, id: known.id } });
  let joining = false;
  /** Set once a `create` starts, and never cleared after it made a mesh: this device is then in one. */
  let creating = false;
  /** A `create` under way, until its answer is written; stdin closing does not cut it short. */
  let making: Promise<unknown> | undefined;
  /** A recovery code's hold: the process ends only after it, even when stdin closes first. */
  let holding: Promise<void> | undefined;
  /** Run once the current request's answer is written. */
  let afterResponse: (() => void) | undefined;
  let finish!: () => void;
  const joined = new Promise<void>((resolve) => (finish = resolve));

  /** `create`: a mesh on `relay` (the hosted one by default), its recovery code held for `wim recovery show`. */
  async function create(a: z.infer<typeof CreateArgs>): Promise<Row> {
    personOnly(d.agent, "creating a mesh");
    if (joining || creating) throw new RequestError("busy", joining ? "a join is already waiting for an admin" : "a mesh is already being created on this device");
    const relay = a.relay ?? HOSTED_RELAY;
    creating = true;
    let made: { mesh: string; recoveryCode?: string } | undefined;
    try {
      // Checked before any key is made, so a wrong URL or name leaves no device behind.
      try {
        checkDialable(relay, undefined);
      } catch (error) {
        throw new RequestError("input", (error as Error).message);
      }
      const known = await d.home.loadDevice();
      const name = a.name ?? d.defaultName;
      if (known === undefined && !isName(name)) throw new RequestError("input", `invalid device name ${JSON.stringify(name)}: use 1 to 32 of a-z, 0-9 and -`);
      const device = known ?? (await d.home.createDevice(name));
      made = await createMesh({ home: d.home, device, relay, dialer: d.dialer, now: d.now }).catch((error: unknown) => {
        const own = error instanceof ClientError ? CREATE_REFUSED[error.code] : undefined;
        throw own === undefined ? error : new RequestError((error as ClientError).code, own);
      });
      const result = { device: { name: device.name, id: device.id }, mesh: `${made.mesh.slice(0, 4)}…`, relay: relayHost(relay) };
      // Answered once the code waits for `wim recovery show`, so the UI can open that terminal.
      const code = made.recoveryCode!;
      // Stopped while the mesh was made: nothing can collect the code now.
      if (d.signal.aborted) {
        emit("created", { mesh: result.mesh, recovery: "not_collected" });
        finish();
        return result;
      }
      return await new Promise<Row>((resolve, reject) => {
        holding = holdForShow(showPaths(d.home.root, d.platform), code, {
          ms: d.recoveryMs ?? LIMITS.recoveryShowWindowMs,
          signal: d.signal,
          platform: d.platform,
          onListening: () => resolve(result),
        }).then(
          (handed) => {
            emit("created", { mesh: result.mesh, recovery: handed ? "shown" : "not_collected" });
            finish();
          },
          (error: unknown) => {
            // Nothing holds the code: the mesh exists and its code is gone. The process ends
            // once this answer is written, as after `created`.
            afterResponse = finish;
            reject(new RequestError("error", `the mesh was created, but its recovery code could not be held for wim recovery show (${(error as Error).message}). Run wim recovery rotate in a terminal of your own for a new one`));
          },
        );
      });
    } catch (error) {
      // After a mesh was made, `creating` stays set: this device is in it now.
      if (made === undefined) creating = false;
      throw error;
    }
  }

  async function join(a: z.infer<typeof SetupArgs>): Promise<Row> {
    personOnly(d.agent, "joining a mesh");
    if (joining || creating) throw new RequestError("busy", joining ? "a join is already waiting for an admin" : "a mesh is being created on this device");
    // Read before any key is made, so a mistyped code leaves no device behind. A short code is
    // resolved through its relay (which counts the lookup), then read as a full one.
    joining = true;
    try {
      const code = await resolveInvite(a.code, d.fetch).catch((error: unknown) => {
        throw error instanceof SetupError ? new RequestError("input", error.message) : error;
      });
      try {
        parseInvite(code);
      } catch {
        throw new RequestError("input", "not an invite code (wim1_... or wim2-...)");
      }
      const device = (await d.home.loadDevice()) ?? (await d.home.createDevice(a.name ?? d.defaultName));
      return await new Promise<Row>((resolve, reject) => {
        let answered = false;
        joinMesh({
          home: d.home,
          device,
          code,
          dialer: d.dialer,
          now: d.now,
          showSas: (sas) => {
            answered = true;
            resolve({ device: { name: device.name, id: device.id }, code: sas });
          },
        }).then(
          async (done) => {
            const map = await addersOf(new MeshFiles(d.home.meshDir(done.mesh), d.home.env), done.roster);
            // `admitted_by`: the device whose approval this join was, the one a UI asks about first:
            // only when the invite code names it as the invite's maker. Otherwise `admitted_other`
            // names the device that admitted this one, which a UI asks about like any other.
            const { admitter, approver } = joinApproval(map, device.id, done.issuer);
            const others = done.roster.devices
              .filter((x) => x.id !== device.id && !isRecoveryName(x.name))
              .map((x) => {
                const adder = map.get(x.id);
                return { name: x.name, id: x.id, ...(adder === undefined ? {} : { added_by: adder.name, added_by_id: adder.id }) };
              });
            emit("joined", {
              mesh: `${done.mesh.slice(0, 4)}…`,
              ...(approver === undefined ? {} : { admitted_by: { name: approver.name, id: approver.id } }),
              ...(admitter === undefined || approver !== undefined ? {} : { admitted_other: { name: admitter.name, id: admitter.id, reason: done.issuer === undefined ? "no_issuer" : "not_issuer" } }),
              devices: others,
            });
            finish();
          },
          (error: unknown) => {
            joining = false;
            if (!answered) return reject(error);
            emit("join_failed", { message: sanitizeForDisplay((error as Error).message) });
          },
        );
      });
    } catch (error) {
      joining = false;
      throw error;
    }
  }

  async function handle(line: string): Promise<void> {
    let id: string | undefined;
    try {
      const raw = (() => {
        try {
          return JSON.parse(line) as unknown;
        } catch {
          throw new RequestError("input", "not JSON");
        }
      })();
      const req = Request.safeParse(raw);
      if (!req.success) throw new RequestError("input", "a request is { v: 1, id, op, args? }");
      id = req.data.id;
      const op = req.data.op;
      if (op !== "join" && op !== "create") throw new RequestError("setup", "this device is in no mesh yet: create or join one first");
      const args = (op === "join" ? SetupArgs : CreateArgs).safeParse(req.data.args ?? {});
      if (!args.success) throw new RequestError("input", args.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
      const answer = op === "join" ? join(args.data as z.infer<typeof SetupArgs>) : (making = create(args.data));
      emit("response", { id, ok: true, result: await answer });
    } catch (error) {
      // The client's own errors before the code was shown (a dial that failed, the device already in that mesh) are `error`.
      const code = error instanceof RequestError ? error.code : "error";
      emit("response", { ...(id === undefined ? {} : { id }), ok: false, error: { code, message: sanitizeForDisplay((error as Error).message) } });
    }
    afterResponse?.();
  }

  let queue = Promise.resolve();
  const lines = createInterface({ input: d.input });
  lines.on("line", (line) => {
    if (line.trim() === "") return;
    queue = queue.then(() => handle(line));
  });
  const ended = new Promise<void>((resolve) => lines.once("close", resolve));
  const aborted = new Promise<void>((resolve) => (d.signal.aborted ? resolve() : d.signal.addEventListener("abort", () => resolve(), { once: true })));
  await Promise.race([ended, aborted, joined]);
  lines.close();
  // A mesh being made, and then its held recovery code, outlive stdin: only `wim recovery show`,
  // the code's window or the signal ends them.
  await making?.catch(() => undefined);
  await holding;
}
