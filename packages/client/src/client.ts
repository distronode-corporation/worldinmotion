// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// A session on a mesh: the connection, the receiving checks and inbound policy, the spool, and
// everything a session can do (send, ask, rooms, leases, files, presence).

import {
  CI_ISSUERS,
  CLOSE,
  ciDedupeExpiry,
  dedupeExpiry,
  frameCiForAgent,
  isRecoveryName,
  isRoom,
  isVectorKey,
  knownIdleWhy,
  leaseKey,
  LIMITS,
  openBlob,
  openMessageWith,
  relayDialUrl,
  rosterRef,
  sanitizeForDisplay,
  sealBlob,
  sealMessageWith,
  sessionAddressSchema,
  signAuthWith,
  ulid,
  ulidTime,
  isUlid,
  type BlobChunkFrame,
  type ErrorFrame,
  type ExpiredNoticeFrame,
  type Card,
  type ClientInfo,
  type Poll,
  type CiClaims,
  type CiNotice,
  type FileInfo,
  type IdleWhy,
  type JwksFetch,
  type JoinBody,
  type LeaseFrame,
  type Prekey,
  type LeasesFrame,
  type Opened,
  type OpenRequest,
  type Peer,
  type Plaintext,
  type ReadyFrame,
  type RelayFrame,
  type Result,
  type ResultStatus,
  type RoomHistoryFrame,
  type RoomJoinedFrame,
  type Roster,
  type SendFrame,
  type PauseInfo,
  type PermitInfo,
  type SendResult,
  type SentFrame,
} from "@worldinmotion/protocol";
import { grantDirProblem, takeDrops, watchDir, type Taken } from "@worldinmotion/nightwatch";
import { EventEmitter } from "node:events";
import { constants as fsConstants, promises as fs } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { sessionName } from "./approvals.ts";
import { Breaker, pauseNotice, pauseNoticeForAgent, pauseRule, releasedNotice, clock, type Pause } from "./breaker.ts";
import { cardFor, sameCard } from "./cards.ts";
import { type CardWork, beatDue, cardWork, theirWork, unsaid, type Shown } from "./work.ts";
import { checkCiNotice, CI_BREAKER, CI_PARKED_MAX, ciBucket, ciFrom, CiKeys, ciLabel, CiParked, ciPauseNotices, fetchJwks, jtiKey, noticeId } from "./cireceive.ts";
import { allRules, honouredRules, isPinned, readCiRulesFile, rulesFrame, type CiPins, type CiRule } from "./cirules.ts";
import { credentialDirsFrom, homeCredentialDirs, mimeFor, saveReceived, secretsInFile, unsendable, wireFileName } from "./files.ts";
import { SetupError } from "./errors.ts";
import { ensureDir, FailedReads, fsOps, listDir, LOCK_HEARTBEAT_MS, noFollow, openNoFollow, readJson, readText, readUndamaged, removeFile, takeUnder, tryRemove, tryTake, withLock, writeAtomic, writeJson, type FsEnv } from "./fsx.ts";
import { checkDecision, covers, DECISION_SKEW_MS, DECISION_TTL_MS, heldDigest, NEEDS_SIGNER, unsignedRefusal, type Decision } from "./decisions.ts";
import { HeldBox, useDecision, listMarks, preview, staysHeld, takeMarks, type HeldItem, type KeylessFile, type Mark, type Verdict } from "./held.ts";
import { expiredFeedLines, expiryText, policyNow } from "./feeds.ts";
import { directOf, frameEntry, History, isAssignment, KEEP_MS, releasedFrame, type HistoryEntry } from "./history.ts";
import type { Device } from "./home.ts";
import { heldFeedLimits, RosterBook, type AcceptResult, type MeshConfig, type MeshFiles, type Policy } from "./mesh.ts";
import { ASSIGNMENT_WHERE, resumeEverywhere } from "./offline.ts";
import { PausedBy, readBreakerFile, savePauses, SentTo, type PausedByEntry, type PauseRow } from "./pauses.ts";
import type { Notifier } from "./notify.ts";
import { countDropped, droppedNotice, droppedPath, refusedLine, refusesLegacy, skippedNote } from "./legacyboxes.ts";
import { countExpired, expiredLine } from "./expired.ts";
import { PeerPrekeys, PrekeyStore } from "./prekeys.ts";
import { isTrusted, noticeText, policyFor, policyLevel } from "./render.ts";
import { receiverKey, SeenStore, SeqStore } from "./replay.ts";
import { CLAIM_SHOWN_MS, countAbove, IDLE_MARK, listSessions, newSessionState, SessionFiles, SessionKeys, type FormerAddress, type SessionState } from "./session.ts";
import { checkIn, endHeard, openPoll, pollFile, pollNow, type CheckIn, type PollFile } from "./standby.ts";
import { NeedsSigner } from "./keyring.ts";
import { PongBudget, PROBE, probeRows, type PingRow, type ProbeRow, type ProbeTarget } from "./ping.ts";
import { Invites, ownInvite, PendingJoins, screenJoin, type PendingRow } from "./joins.ts";
import { SignerError } from "./signer.ts";
import { keptInBox, mayStartTurn, Spool, type SpoolItem } from "./spool.ts";
import { Watches, type Armed } from "./watches.ts";
import { Connection, errorFor, relayCode, relayText, WireError, type Dialer, type Link, type RelayQuote } from "./wire.ts";

/** How many times a delivered frame may fail for a reason of its own before it is let go. */
const FRAME_ATTEMPTS = 3;

/** How many of its former addresses a session remembers, the newest. */
const FORMERLY_MAX = 16;
/** `until` of an address this session asked for while it is not known whether it has it (rename). */
const ASKED_FOR = Number.MAX_SAFE_INTEGER;

/** The backoff before a held frame is brought again (inboundFailed): first, and at most. */
const RETRY_FIRST_MS = 1000;
const RETRY_MAX_MS = 5 * 60_000;

/** Error codes that are the machine's fault, not a frame's: retried, never given up on. */
const LOCAL_FAULTS: ReadonlySet<string> = new Set(["ENOSPC", "EDQUOT", "EIO", "EROFS", "EACCES", "EPERM", "EBUSY", "EMFILE", "ENFILE", "EAGAIN", "ENOTDIR", "EISDIR", "ENOENT", "ELOOP"]);

function localFault(error: unknown): boolean {
  const code = String((error as NodeJS.ErrnoException).code);
  // Node has no name for some that a network home folder gives (a stale file handle).
  return LOCAL_FAULTS.has(code) || code.startsWith("Unknown system error");
}

/** A parked message's file; `msg` is undefined when it is damaged. */
type ParkedRow = { name: string; path: string; msg: SendFrame | undefined };

/**
 * `rows` (by name, so by id) with those of one sender session by their seq, in the places they had: the order
 * between senders stays. An id says when it was made, by a clock that may have been set back, not when it was sent.
 */
function inSentOrder(rows: readonly ParkedRow[]): ParkedRow[] {
  const sender = ({ msg }: ParkedRow): string => JSON.stringify([msg?.from?.device, msg?.from?.sid]);
  const place = ({ msg }: ParkedRow): number => msg?.seq ?? 0;
  const left = [...rows].sort((a, b) => place(a) - place(b));
  return rows.map((row) => left.splice(left.findIndex((l) => sender(l) === sender(row)), 1)[0]!);
}

/** The roster moved on at every look: as a local fault, so the message is not acknowledged, and comes again. */
const rosterMoves = (): Error => Object.assign(new Error("the roster changed each time the messages that wait were looked at; tried again later"), { code: "EAGAIN" });

/**
 * Added to every refusal for a secret: how the person sends it anyway, and that it is theirs to
 * decide. The CLI, the MCP `send` tool and `wim events` all show it, so it names the one override
 * (`wim send --allow-secret`, a person at their own terminal: SECURITY-MODEL 7.4).
 */
export const SECRET_OVERRIDE =
  "If the person means to send it, the person runs the send themselves in a terminal they opened themselves: wim send <to> <text...> --allow-secret. An agent cannot skip this check.";

/** A refusal the caller should show as it is: a secret in the text, an unknown peer, a limit. */
export class ClientError extends Error {
  override readonly name = "ClientError";
  readonly code: string;
  /** Set when the message quotes the relay's own words (an `error` frame). */
  readonly quote: RelayQuote | undefined;

  constructor(message: string, code: string, quote?: RelayQuote) {
    super(message);
    this.code = code;
    this.quote = quote;
  }
}

/** A refusal that quotes a relay `error` frame: its message made safe, its code kept only when it reads as one. */
export function relayRefusal(what: string, frame: ErrorFrame): ClientError {
  const said = relayText(frame.message);
  return new ClientError(`${what}: ${said}`, relayCode(frame.code), { what, said });
}

/** The refusal of a claim while a live process holds the name. */
function nameLive(address: string): ClientError {
  return new ClientError(`cannot take ${address}: a live session on this device holds it now. A claim takes only an offline name; this one is left as it is`, "name_live");
}

/**
 * Aborted once the relay refuses `s` or its device for good. The connection does not try again then, so
 * a service ends with that error (`throwIfAborted`), for whatever runs it to see.
 */
export function refusedForGood(s: MeshSession): AbortSignal {
  const refused = new AbortController();
  s.once("fatal", (why: string) => refused.abort(new SetupError(why)));
  return refused.signal;
}

/**
 * Whether a send's status means the message was taken (SPEC section 9): routed now, or queued, or
 * `held`, which the client reports for a routed or queued message that the recipient's loop breaker
 * holds (SPEC section 12, `pause`).
 */
export function accepted(status: string): boolean {
  return status === "routed" || status === "queued" || status === "held";
}

/**
 * Why `a` is not a recipient. A bare session name gets the addresses that carry it, from `known`
 * (relay peer rows, so each is a valid `name@device`): one is a suggestion, several are named as
 * the reason a bare name is never sent.
 */
export function notAnAddress(a: string, known: readonly string[]): string {
  const same = [...new Set(known.filter((k) => k.slice(0, k.indexOf("@")) === a))].sort();
  const said = `not an address: ${JSON.stringify(a)} (use name@device, #room or *)`;
  if (same.length === 0) return said;
  if (same.length === 1) return `${said}; did you mean ${same[0]}?`;
  return `${said}: ${JSON.stringify(a)} is ambiguous, ${same.length} sessions carry that name (${same.join(", ")}). Name one of them as name@device.`;
}

/**
 * Who decided a held item: the person (a press in a UI this process serves, or the signer), a file
 * that any program of theirs can write, or the client itself (a policy that changed, a cool-down).
 */
type DecidedBy = "person" | "file" | "client";

export type SessionOptions = {
  device: Device;
  mesh: MeshFiles;
  name: string;
  kind: string;
  /** A stable key (a Claude Code session id, `WIM_SESSION_KEY`) that takes back an earlier session. */
  sessionKey?: string;
  /**
   * With `sessionKey`: while another live process runs the key's session under `name`, opening
   * fails (`key_live`) instead of making a new session.
   */
  keyOnly?: boolean;
  /**
   * The session belongs to the name the relay gives it, not to the one it asked for: no later open
   * takes it for that one again (sameProject). Its mail is for the address it had, where the person was
   * told to look for it. For terminal commands, which are found by name.
   */
  ownName?: boolean;
  /**
   * Takes over the offline session on this device that holds `name`, from any directory
   * (`--take`, `WIM_TAKE=1`): refused while a live process holds the name (MeshSession.claimState).
   */
  take?: boolean;
  /**
   * Whether the agent this session feeds asks the person before it acts, read at every delivery.
   * Absent, or undefined while not known yet, counts as no: a task from a device the person trusts
   * is then held for them, and its other items only inform (SECURITY-MODEL section 7.2).
   */
  asks?: () => boolean | undefined;
  dialer: Dialer;
  env: FsEnv;
  now?: () => number;
  log?: (line: string) => void;
  random?: () => number;
  /** The working directory shown in this session's peer card. */
  cwd?: string;
  /**
   * The program and version this session's peer card names (SPEC section 17, `client`). No command
   * of this release sets it: clients up to 2.3 refuse a card that carries it, so a released version
   * must read it first.
   */
  client?: ClientInfo;
  /**
   * Whether the person turned sharing on in this mesh (`wim board share on`), read before each card: the card then says
   * what this session does, and is sealed for this device and those whose policy is `deliver` alone.
   * A rejection means that nobody can say: then no card goes out, and the next pass asks again.
   */
  sharesWork?: () => Promise<boolean>;
  /** This process opens the session for a moment at this interval: its card says so (standby.ts). */
  poll?: Poll;
  /** With `poll`: a turn came and went since the last check, which no check saw run. */
  turnEnded?: boolean;
  /** With `poll`: called once the check-in file holds it, before the session connects. */
  polled?: () => void;
  /** The user's home, for the credential paths `send_file` refuses. */
  userHome?: string;
  /** The environment that names more of them (`%APPDATA%`, `CLOUDSDK_CONFIG`, `GH_CONFIG_DIR`); this process's by default. */
  vars?: Record<string, string | undefined>;
  notifier?: Notifier;
  /** Milliseconds between housekeeping passes (spool sweep, presence, decisions). */
  tickMs?: number;
  /** Milliseconds between reviews of what is held (reviewHeld): a policy the person changed, feed lines that expired. */
  heldReviewMs?: number;
  /** How long a send waits for the relay's `sent`. */
  answerMs?: number;
  /** How long a message from a newer roster waits for the chain before it is parked. */
  rosterWaitMs?: number;
  /** Backoff base for reconnects. */
  reconnectMs?: number;
  /** Takes one-off sends handed over by `wim send` on this device (`wim watch` only). */
  handover?: boolean;
  /** Logs full relay URLs (`WIM_DEBUG=1`). */
  debug?: boolean;
  /** How CI providers' token keys are fetched (SPEC section 18). Default `fetchJwks`; tests pass their own. */
  jwksFetch?: JwksFetch;
  /**
   * The device's `legacy-boxes` file (legacyboxes.ts), read at each send and each open: unless it
   * says `accept`, no v0.1 box is sent or accepted (SPEC section 6b). Without a path, the same: a
   * session refuses v0.1 boxes, as from 1.0.
   */
  legacyBoxesPath?: string;
  /** The device's count of expired items it was told of (expired.ts), which `wim status` shows. Without a path, none is kept. */
  expiredCountPath?: string;
  /**
   * Keeps no message text on disk (`wim worker`): an inbound item's spool file and history entry
   * keep every field but the text, so ids, receipts and the audit trail still work while a wake
   * code or a task never lands in this session's files. In-process consumers still get the text.
   */
  redactStoredText?: boolean;
  /**
   * Hands each delivered item's signed frame to in-process consumers (`Inbound.frame`), so a
   * program the session passes it to can verify the sender itself (`wim agent` with a
   * privileged runner). Kept in memory only, while the item is accepted.
   */
  withFrame?: boolean;
};

/** A peer row with its card's labels, the client it says it runs, what it does (sessions of other devices, work.ts `theirWork`) and, for a session that checks in, what that makes of it (standby.ts). */
export type PeerRow = Peer & { card?: Card; client?: ClientInfo; work?: Shown; checkIn?: CheckIn };

/** A row without a `checkIn`, `card`, `client` or `work` the relay may have put in it: the first is this client's to work out, the others come only from the card the session sealed itself. */
function bare(p: Peer): Peer {
  const { checkIn: _checkIn, client: _client, card: _card, work: _work, ...row } = p as PeerRow;
  return row;
}

/** What this client saw of one peer row's changes on this connection (`changed`). */
type Changed = { since: number; status: Peer["status"]; at: number; live: Peer["status"] | undefined; said: Peer["status"] | undefined };

/** A delivered item's verified fields, for in-process consumers. */
export type Inbound = HistoryEntry & {
  cursor: number;
  /** The signed frame the item came in, as the relay delivered it, when the session keeps frames (`withFrame`). */
  frame?: SendFrame;
};

/** What `post` sends: a message, or a ping, pong, pause or permit of the client's own (SPEC section 12). */
type Outgoing = Omit<SendOptions, "kind"> & { kind?: SendOptions["kind"] | "ping" | "pong" | "pause" | "permit"; pause?: PauseInfo; permit?: PermitInfo };

/** Every address's status for a ping: the ones no roster device answers to, then the relay's. */
function pingResults(out: { local: SendResult[]; sent?: SentFrame }): SendResult[] {
  return [...out.local, ...(out.sent === undefined ? [] : out.sent.results)];
}

/** A ping's row for one address: the relay's status, and the round trip once its pong came back. */
function pingRow(address: string, results: readonly SendResult[], pongs: ReadonlyMap<string, number>): PingRow {
  const status = results.find((r) => r.to === address)!.status;
  const ms = pongs.get(address);
  return ms === undefined ? { to: address, status } : { to: address, status, ms };
}

export type SendOptions = {
  kind?: "msg" | "task" | "result" | "file";
  reply_to?: string;
  deadline?: number;
  status?: ResultStatus;
  file?: FileInfo;
  /** Only ever set by a person at the command line (SPEC section 6a). */
  allowSecrets?: boolean;
  /** A message id chosen in advance, so a waiter can be armed before the answer can arrive. */
  id?: string;
  /** The text was not written by this session (a model's output, CI logs, an external agent). */
  relayed?: boolean;
};

/**
 * During the migration window (SPEC section 6b), a send with any recipient device that has no
 * current prekey (a v0.1 client, or one offline for over 48 hours) goes in the v0.1 format for
 * every recipient, because a v0.1 client drops a frame holding a `pk` or a scheme 2 box.
 * `unprotected` then names every device that got a scheme 1 box, without forward secrecy, and
 * `no_prekey` the devices that caused it. Both are absent when every box was sealed to a prekey.
 *
 * On a device that refuses v0.1 boxes (the default from 1.0), a direct send naming such a
 * device is refused instead, and a broadcast or room send skips it: `no_prekey` then names the
 * devices skipped, and `unprotected` is absent.
 */
export type SendOutcome = { id: string; results: SendRow[]; unprotected?: string[]; no_prekey?: string[]; standby?: Standby[] };

/** A recipient whose message was queued although it checks in, and how often: it takes it at its next check. */
export type Standby = { to: string; every: number };

/**
 * One recipient's status for a send: the relay's, or `held` when the relay routed or queued it but
 * that session's loop breaker said it holds this device's messages (a `pause`, SPEC section 12).
 * `breaker` then names the rule, its numbers and when the pause ends; `relay` keeps the relay's own
 * status. A label like a receipt, never proof.
 */
export type SendRow = SendResult | { to: string; status: "held"; relay: "routed" | "queued"; breaker: HeldBreaker };

/** What a peer's breaker said when it paused this device: the rule, its numbers, and when it ends. */
export type HeldBreaker = Omit<PausedByEntry, "to" | "state" | "at">;

/** What a `held` row carries of a recorded `pause`: the rule, its numbers, and how it ends. */
function breakerOf(e: PausedByEntry): HeldBreaker {
  const { to: _to, state: _state, at: _at, ...breaker } = e;
  return breaker;
}

/** The running pause that the session at address `to` reported (paused-by.json's entries), as a `held` row carries it. */
export function pauseFrom(entries: Readonly<Record<string, PausedByEntry>>, to: string): HeldBreaker | undefined {
  const e = Object.values(entries).find((x) => x.to === to);
  return e === undefined ? undefined : breakerOf(e);
}

/**
 * What a `held` send row means, for the agent and the person: which rule that session's client
 * said holds this device's messages, and until when. A pause is a label (SPEC section 12):
 * advisory, never proof that anything was or was not delivered. A resume there, just before this
 * send, may have let it through before the `lifted` arrives, so the line says what was reported,
 * not that the message was not delivered.
 */
export function heldSendLine(to: string, b: HeldBreaker): string {
  const after = b.auto
    ? `at ${clock(b.until)} its client delivers by itself up to its per-peer limit of what it held, and the rest waits for its person`
    : `what it holds waits for its person (the pause itself lifts at ${clock(b.until)})`;
  return `${to}: likely held there: its loop breaker said it paused this device on ${pauseRule("this device", b)}; ${after}. That is its label, not proof either way: if its person just resumed this device, this may already be delivered. Sending more while it is paused only adds to what it holds.`;
}

/** The notice for a `held` receipt: the message waits for the recipient device's person. */
export function heldReceiptLine(to: string, id: string): string {
  return `${to} is holding your message ${id}. It is not delivered now: it reaches that session if its person approves it on that device (/wim in Claude Code, the Held view in VS Code, or \`wim held approve ${id}\`), or, when its loop breaker holds it for a cool-down, possibly when that ends.`;
}

/**
 * The notice that tells the sending agent its message is held (issue #42). The `heldBy` notice is
 * the person's toast; this one reaches the model, once per recipient until something gets through.
 */
export function heldForAgentLine(to: string, id: string): string {
  return `${to} is holding your message ${id}: it is not delivered now. It gets through if the person on that device approves it, or, when that device's loop breaker holds it for a cool-down, possibly when the cool-down ends (a notice says which). Resending will not get it through sooner; if it cannot wait, tell your person.`;
}

/** The notice for a session the relay gave another name than the one it had or asked for. */
export function renamedLine(was: string, now: string): string {
  return `this session's address is ${now}, not ${was}: another session on this device holds that name. Give peers ${now}; messages sent to ${was} do not reach this session.`;
}

/** The notice for a session whose rename was done at the relay, and the answer never came. */
export function lateRenameLine(was: string, now: string): string {
  return `this session's address is ${now}, no longer ${was}: the relay did the rename that it had not answered. Give peers ${now}.`;
}

/** The notice for a session that got back the name it asked for, after the relay had given it `name-N`. */
export function reclaimedLine(was: string, now: string): string {
  return `this session's address is ${now} again, not ${was}: the name it asked for is free now. Give peers ${now}; messages sent to ${was} do not reach this session.`;
}

/**
 * The one notice after a claim (`--take`, the `rename` tool's `take`): the address taken over, and
 * what came with it. Held items stay the person's to decide.
 */
export function claimLine(address: string, c: TakenCounts): string {
  return `this session took over ${address}, an offline session on this device, with its queue, rooms, history and leases. With it came ${counted(c)}. Held items wait for the person on this device to approve or refuse (/wim, the Held view, or wim held list); a claim does not decide them.`;
}

/** What came with a session taken over or resumed, as claimLine and resumedLine count it. */
export type TakenCounts = { unread: number; held: number; leases: number };

function plural(k: number, one: string, many: string): string {
  return `${k} ${k === 1 ? one : many}`;
}

function counted(c: TakenCounts): string {
  return `${plural(c.unread, "unread message", "unread messages")}, ${plural(c.held, "held item", "held items")} and ${plural(c.leases, "lease", "leases")}`;
}

/**
 * The one notice after the same-project rule took back a renamed session (issue #381): this
 * process asked for `from`, the name that session had before its rename, and got `address` back.
 */
export function resumedLine(address: string, from: string, c: TakenCounts): string {
  return `this session's address is ${address}: it asked for ${from} and resumed ${address}, the offline session from this working directory that was renamed from ${from}, with its queue, rooms, history and leases. With it came ${counted(c)}. Give peers ${address}. Held items wait for the person on this device to approve or refuse (/wim, the Held view, or wim held list).`;
}

/** What is said once when a session goes on from the copy of its state. `file`: the state file. */
export function restoredLine(address: string, why: "gone" | "damaged", file: string): string {
  return `this session goes on as ${address} from a second copy of its state: ${file} was ${why}${why === "gone" ? "" : `, and is kept as ${file}.damaged`}.`;
}

/** What is said once when a new session took the place of one whose state and its copy are both lost, in `dir`. `earlier`: that one's address, when the relay still lists it. */
export function startedOverLine(address: string, dir: string, earlier?: string): string {
  return `${address} is a new session: neither the state of the earlier one nor its second copy can be used (${dir}). What waits for that one at the relay${earlier === undefined ? "" : `, where its address is ${earlier},`} cannot be had here any more. What it had received and not shown is in the files under spool and held there, if they are left.`;
}

/** An offline session the same-project rule left alone (strandedLine): its address and unread messages on this device. */
export type Stranded = { address: string; unread: number };

/** Whether `s` is a session of this kind and directory that did not end and was renamed from the name `o` asks for. */
const renamedFrom = (s: SessionState | undefined, o: SessionOptions): s is SessionState => s?.origin === o.name && s.cwd === o.cwd && s.kind === o.kind && s.ended !== true;

/** The session the same-project rule takes back; `renamedFrom` when it was renamed from the name asked for. */
type ProjectFind = { state: SessionState; renamedFrom?: string };

/**
 * The notice that names the offline sessions from this working directory that were renamed from the
 * name this one asked for and not resumed (issue #381): which one it was is not known, or a process
 * still held it, or the session of that name itself was taken back (`resumed`). The agent is told how
 * to take one back.
 */
export function strandedLine(address: string, from: string, left: readonly Stranded[], resumed = false): string {
  const each = left.map((l) => `${l.address} (${plural(l.unread, "unread message", "unread messages")} here)`).join(", ");
  const were = `${plural(left.length, "offline session", "offline sessions")} from this working directory ${left.length === 1 ? "was" : "were"} renamed from ${from}`;
  const how = resumed ? `. It asked for ${from} and resumed the session of that name. ${were}: ${each}` : `, a new session. It asked for ${from}, and ${were}, so it resumed none of them: ${each}`;
  return `this session's address is ${address}${how}. Messages sent to those addresses wait there and do not reach this session. If the person says this session is one of them, call rename with that name and take: true; the person is asked to confirm.`;
}

/**
 * The relay's answer to this session's lease request for `key`: any `lease` frame for it except
 * an expiry with a token, which is the relay telling the holder its lease ended (onFrame), sent
 * just before the answer to a request that found the lease past its `until`.
 */
function leaseAnswer(key: string): (f: RelayFrame) => boolean {
  return (f) => f.t === "lease" && f.key === key && !(f.status === "expired" && f.token !== undefined);
}

/** Why a session no longer holds a lease it had a token for (leaseLostLine). */
export type LeaseLoss = "expired" | "away" | "renew" | "release";

/**
 * The notice when this session learns it lost a lease (SPEC section 14): whatever the lease
 * protected may now be another session's turn. `name` is shown as given (quoted by the caller).
 */
export function leaseLostLine(name: string, why: LeaseLoss): string {
  const how = {
    expired: "it expired (its ttl passed without a renew)",
    away: "it ended while this session was offline or not running",
    renew: "the relay refused to renew it: it had expired or ended",
    release: "the relay refused the release: it had expired or ended before",
  }[why];
  return `this session no longer holds the lease ${name}: ${how}, and another session may hold it now. Stop any step it protected, and acquire it again before going on.`;
}

/**
 * The notice after a same-project takeover that brought leases with it: the agent now holds them,
 * though it never asked for them.
 */
export function inheritedLeasesLine(names: readonly string[]): string {
  return `this session took over an earlier session from this working directory, and with it ${names.length} ${names.length === 1 ? "lease" : "leases"}: ${names.join(", ")}. Renew one before relying on it, or release it if this session does not need it.`;
}

/** What a person or an agent is told about a send that went without forward secrecy. */
export function unprotectedNote(unprotected: readonly string[], noPrekey: readonly string[]): string {
  return `Sent without forward secrecy to ${unprotected.join(", ")}: no current prekey for ${noPrekey.join(", ")} (a v0.1 client, or offline for over 48 hours), so the whole send went in the v0.1 format.`;
}

/**
 * The note a send's outcome carries about forward secrecy, if any: it went without (the window),
 * or it skipped devices with no prekey (a device that refuses v0.1 boxes). An outcome from a watch
 * that predates `no_prekey` has only `unprotected`.
 */
export function prekeyNote(o: { unprotected?: readonly string[]; no_prekey?: readonly string[] }): string | undefined {
  if (o.unprotected !== undefined) return unprotectedNote(o.unprotected, o.no_prekey ?? o.unprotected);
  return o.no_prekey === undefined ? undefined : skippedNote(o.no_prekey);
}

/**
 * A task's result as `ask` returns it. `rendered` is the agent frame, made by the rule every release
 * uses (releasedFrame), so relayed or derived text says so and only informs; `informs` is set then,
 * and the ask has started the derived window, as reading it from the inbox would.
 */
export type AskResult = { from: string; device: string; at: number; status: ResultStatus; text: string; id: string; rendered: string; informs?: true };

export type Delivered = {
  item: SpoolItem;
  plaintext?: Plaintext;
  fromAddress: string;
};

type TaskRecord = { from: string; at: number };
/** `to`: the first address named, and `answered`: when a result came, both for the board (board.ts pendingTask). */
type SentTask = { at: number; any: boolean; addressees: string[]; to?: string; answered?: number };

const CARD_EVERY_MS = 60_000;
/** Whom a card is for, as one word to compare. */
const audienceOf = (ids: readonly string[]): string => [...ids].sort().join(" ");
/** Why a card whose signature verified could not be opened here (openMessage): it has no box this device can read. */
const SHUT: ReadonlySet<string> = new Set(["no_box", "legacy_box", "key_expired", "decrypt_failed"]);
export const PARKED_MAX = 64;
/** How many times at most the parked messages are looked at in one go, or a new one is opened, because the roster moved on. */
const ROSTER_LOOKS = 4;
/**
 * How long before a session began a message to a room or to everyone may be dated for it to take:
 * the relay delivers one only to sessions it has then, and lets each device's clock be off by
 * `authSkewMs`, the sender's one way and this one's the other.
 */
const BEFORE_SESSION_MS = 2 * LIMITS.authSkewMs;
/** How many ids of its own sends a session remembers, to know their receipts before history has them. */
export const SENT_IDS_MAX = 4096;
/** How many sent ids keep their receipts in memory (MeshSession.receipts). */
export const RECEIPTS_MAX = 1024;
/** How many receipts are taken for one id: more than every session of a full mesh can give. */
export const RECEIPTS_PER_ID_MAX = 4 * LIMITS.sessionsPerMesh;
/** How long the plugin's read mark is kept for an item whose file cannot be read, from the first look at it. */
export const READ_MARK_KEEP_MS = 24 * 60 * 60_000;

/** How many ids a session keeps waiting for their `read` receipt, on either side (MeshSession.flushReads). */
export const READ_IDS_MAX = 1024;
/** How many history lookups for receipts of unknown ids may run at once; more are dropped. */
export const RECEIPT_LOOKUPS_MAX = 4;

/** Expiry notices one run remembers having taken (expiredNotice). */
export const EXPIRED_SEEN_MAX = 256;
/** How far ahead of this clock a send id's time may be and still be this session's. */
const RECEIPT_SKEW_MS = 5 * 60_000;
/** How long an answer to a handed-over send waits for the CLI that asked. */
export const ANSWER_KEEP_MS = 5 * 60_000;
const GROUP = (to: readonly string[]): boolean => to.some((a) => a === "*" || isRoom(a));
/** The agent hears that a peer session paused this device at most this often per session. */
const PAUSE_TELL_MS = 10 * 60_000;

/** Swallows a failure already reported to the caller of the promise it follows. */
const ignore = (): undefined => undefined;

/** How long a stop waits for the relay's answer (caughtUp). */
const CAUGHT_UP_MS = 2000;
/**
 * Whether the relay answers on `link`: it has read everything sent there before, and everything it
 * sent before the answer is here (Link.caughtUp). Not the keepalive, which a host may answer without
 * the mesh logic that sends the rest.
 */
const caughtUp = (link: Link): Promise<boolean> => link.caughtUp(CAUGHT_UP_MS);
/** How long a stop that asks whether the session may end waits for a housekeeping pass: less than `wim mcp` gets to close. */
const PASS_WAIT_MS = 2000;
/** How long the first `ready` waits for the look for renamed sessions: a notice is not worth a late start. */
const RENAMED_WAIT_MS = 1000;
/** How long a stop waits for the person's notifications: a little more than their command may run. */
const NOTIFY_WAIT_MS = 16_000;
/** Whether `work`, which never fails, is over within `ms`. */
const overWithin = (work: Promise<void>, ms: number): Promise<boolean> => {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), ms)));
  return Promise.race([work.then(() => true), late]).finally(() => clearTimeout(timer));
};
/** What a session that keeps no message text writes in a spool file in place of the frame. */
export const REDACTED_TEXT = "(this session keeps no message text on disk)";
/** Where a file would have been saved, for a session that keeps no message content. */
export const REDACTED_FILE = "(not saved: this session keeps no message content on disk)";
/** What a session that keeps no text replies when its loop breaker refuses a sender's messages. */
export const BREAKER_REFUSED = "busy: too many messages from your device for now, so they are refused, not kept; resend later";

/** A running pause's record: the address of the message that tripped it, the sending sessions told, and whether its notices went out. */
type PauseEntry = { from: string; told: Set<string>; announced: boolean };

/** A pause's numbers as `breaker` events and rows carry them. */
function breakerFields(p: Pause): { count: number; limit: number; minutes: number; until: number; auto: boolean } {
  return { count: p.count, limit: p.limit, minutes: p.minutes, until: p.until, auto: p.auto };
}

/** The notice for the agent when a peer session's breaker says it holds this device's messages. */
export function pausedThereLine(to: string, p: Extract<PauseInfo, { state: "paused" }>): string {
  const end = p.auto
    ? `until its client releases them by itself at ${clock(p.until)}, delivering up to its per-peer limit of what it held (the rest waits for its person)`
    : `until its person releases them; the pause itself lifts at ${clock(p.until)}`;
  return `${to}'s loop breaker paused messages from this device (${pauseRule("this device", p)}): what this device sends there is held, not delivered, ${end}. \`send\` reports \`held\` for ${to} until then. Sending more only adds to what it holds; if it cannot wait, tell your person.`;
}

/** A plaintext that is a message to someone: neither a card nor a ping, pong, pause or permit (SPEC section 12). */
type Message = Exclude<Plaintext, { kind: "card" | "ping" | "pong" | "pause" | "permit" }>;

/** A peer breaker's word that it holds this device's messages, or lifted that (SPEC section 12). */
type PauseMessage = Extract<Plaintext, { kind: "pause" }>;

/** A tool call put to a person at another device, their signed decision, or its end (SPEC section 12). */
export type PermitMessage = Extract<Plaintext, { kind: "permit" }>;

/** A ping or a pong: answered or taken by the client itself, never spooled or shown to an agent. */
type Probe = Extract<Plaintext, { kind: "ping" | "pong" }>;

/** The verified fields of a received plaintext, as history and the agent frame read them. */
/** A held item's file without its decryption key (#132), for a session that keeps no content. */
function keyless(file: FileInfo | undefined): { fileInfo?: KeylessFile } {
  if (file === undefined) return {};
  const { key: _key, ...rest } = file;
  return { fileInfo: rest };
}

/** Adds `id` to a set kept to its newest READ_IDS_MAX. */
function remember(set: Set<string>, id: string): void {
  set.delete(id);
  set.add(id);
  if (set.size > READ_IDS_MAX) set.delete(set.values().next().value!);
}

function entryOf(p: Message, from: string): HistoryEntry {
  return {
    dir: "in",
    peer: from,
    device: p.from.device,
    id: p.id,
    kind: p.kind,
    at: p.at,
    text: p.text ?? "",
    ...(p.reply_to === undefined ? {} : { reply_to: p.reply_to }),
    ...(p.kind === "result" ? { status: p.status } : {}),
    ...(p.kind === "task" && p.deadline !== undefined ? { deadline: p.deadline } : {}),
    ...(p.kind === "file" ? { file: { name: p.file.name, size: p.file.size, mime: p.file.mime } } : {}),
    ...(p.relayed === true ? { relayed: true as const } : {}),
    ...(p.derived === true ? { derived: true as const } : {}),
  };
}

/** The address under which token ids (`jti`) are kept: one store for the whole device. */
const CI_SEEN = "ci";

/**
 * Held CI notices per rule (finding 1 of the CI review): enough for the person to see and pin an
 * unpinned rule, and a page of a `--hold` rule's; past that a notice is dropped and logged.
 */
const CI_HELD_UNPINNED = 5;
/** The most held files one review releases (each is fetched on the inbound queue); the rest wait for the next. */
export const REVIEW_FILES = 4;
/** How often a running session looks again at what it holds when its policy did not change (reviewHeld). */
export const HELD_REVIEW_MS = 60_000;
const CI_HELD_PER_RULE = 20;

/** The person hears about held CI notices at most once an hour per rule. */
const CI_TELL_MS = 60 * 60_000;

/** How often notices parked for their provider's keys are checked again (refetches are once a minute anyway). */
const CI_PARKED_RETRY_MS = 60_000;

/**
 * Drop lines for CI notices per minute (finding 15 of the CI review): anyone holding a GitLab code
 * can make 60 drops a minute, so past these the drops are counted by reason, one line a minute.
 */
const CI_DROP_LINES = 10;
const CI_DROP_WINDOW_MS = 60_000;

/** One session on one mesh. */
/** Why the relay refused an arm, from its code only: the relay's own text is never passed on (SPEC section 8). */
export function armRefusedWhy(code: string): string {
  if (code === "not_found") return "the relay knows no session by that address (it may have ended)";
  return code === "limited" ? `this session already has ${LIMITS.notifyIdlePerSession} armed at the relay` : "the relay refused it";
}

/**
 * What ended a watch, emitted as `watch` once its notice is in the spool (`wim wait-idle` reads
 * it): the watched session's idle notice came (`why` when the relay said a reason this version
 * knows), the relay refused the arm (`code`; `of` is unset when which arm is not known), or the
 * watch lapsed. `until` is when the watch the idle notice closed would have lapsed, or the one that
 * did lapsed, so a wait can tell its own arm from an older one of the session. `quiet`: the notice may not start a turn.
 * `item` is the spooled notice.
 */
export type WatchEnd = { of?: string; end: "idle" | "refused" | "lapsed"; quiet: boolean; why?: IdleWhy; code?: string; until?: number; item: SpoolItem };

export class MeshSession extends EventEmitter {
  readonly device: Device;
  readonly files: SessionFiles;
  state: SessionState;
  config!: MeshConfig;
  book!: RosterBook;
  spool!: Spool;
  readonly held: HeldBox;
  readonly history: History;
  readonly breaker: Breaker;
  /** The loop breaker's own bucket for CI notices, so CI never pauses a real peer (SECURITY-MODEL 7.3). */
  readonly ciBreaker: Breaker;
  readonly peers = new Map<string, PeerRow>();
  readonly receipts = new Map<string, Array<{ to: string; status: string }>>();
  private readonly cards = new Map<string, Card>();
  /** How the sessions that say so check in, by the same key as `cards`. */
  private readonly polls = new Map<string, Poll>();
  /** The client each session says it runs, by the same key as `cards`. */
  private readonly clients = new Map<string, ClientInfo>();
  /** What the sessions that share it do, with the line in their card's title, by the same key. */
  private readonly works = new Map<string, CardWork>();
  /** When the newest card of each session was sealed, by the same key: an older one that cannot be opened drops nothing. */
  private readonly cardTimes = new Map<string, number>();
  /**
   * By address, the relay's `since` of a peer row and when that was by this device's clock
   * (rowsFrom); `live` is its last status while connected, and `said` the one it last left with.
   */
  private changed = new Map<string, Changed>();
  /** The session's check-in file: as it was when this process opened the session, then as last read (readPresence). */
  private checking: PollFile | undefined;
  /** For a check: a turn that ran at an earlier one is over (when that was first seen), and the relay has not heard so. */
  private turnEnded: number | undefined;
  /** This session told the relay that it is busy because the check-in file says a turn runs. */
  private inTurn = false;
  /** The presence file as it was while something checked in: no news once nothing does, until it changes. */
  private oldMark: string | undefined;
  /** The turn's end said on this connection (tellEnd), by when it was first seen: said once on it. */
  private toldEnd: number | undefined;
  /** Settles once the relay heard of a turn's end, or did not (tellEnd). */
  private telling: Promise<unknown> = Promise.resolve();
  /** This session's own card as the relay stores it, read back after `ready` (keptCard). */
  private echoed: { link: Link | undefined; card: Card; pk: string | undefined; keyed: Set<string>; audience: string } | undefined;
  private readonly seen: SeenStore;
  private readonly seqs: SeqStore;
  private readonly o: SessionOptions;
  /** Frames of the items being accepted right now, by id (`withFrame`). */
  private readonly frames = new Map<string, SendFrame>();
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly answerMs: number;
  private conn!: Connection;
  private inbound: Promise<void> = Promise.resolve();
  /** The join requests received so far, being kept: beside the inbound queue, whose file downloads can take minutes. */
  private joins: Promise<void> = Promise.resolve();
  /**
   * Those with no clear answer yet (takeJoin). `unread`: the last look could not examine it. `last`: the
   * frames that came before it are handled, so a refusal is for good.
   */
  private readonly openJoins = new Map<JoinBody, { unread: boolean; last: boolean }>();
  /** Those that passed but could not be saved, by invite and device: an admission counts them as if they were (decideJoin). */
  readonly unsavedJoins = new Map<string, PendingRow & { body: JoinBody }>();
  /** The person's notifications about them. */
  private announcing: Promise<void> = Promise.resolve();
  /** The connection on which a delivered frame waits (for the signer, say); nothing more is taken or acked on it. */
  private heldLink: Link | undefined;
  /** Whether this session said it must be restarted to use the signer (notOpened). */
  private toldRestart = false;
  /** Frames that failed for a reason of their own, by id: how many times (inboundFailed). */
  private readonly failures = new Map<string, number>();
  /** The pending drop that brings held frames again, and the backoff before the next one (retryLater). */
  private retryTimer: NodeJS.Timeout | undefined;
  private retryDelay = RETRY_FIRST_MS;
  /** How many reads in a row found the spool's list cut short by a busy file (deliverNow); 0 once it is whole again. */
  private cutShort = 0;
  /** The check-in in the spool whose push has yet to go out (takeWatchDrops): housekeeping sees to it (pushKept). */
  private unpushed: string | undefined;
  /** Peer cards, opened one at a time in the order they came. */
  private cardsOpened: Promise<void> = Promise.resolve();
  /** Peers' prekeys being stored (learn): settled once every one asked for so far has landed. */
  private learning: Promise<void> = Promise.resolve();
  /** Changes to the record of sent tasks (changeSentTasks). */
  private sentTasksChanged: Promise<void> = Promise.resolve();
  /** Sends from seal to wire, one at a time, so frames leave in seq order (SPEC section 6). */
  private sending: Promise<void> = Promise.resolve();
  /** Spool writes, one at a time, so items are numbered and announced in order. */
  private delivering: Promise<void> = Promise.resolve();
  private ticker: NodeJS.Timeout | undefined;
  private ticking = false;
  /** Why this session's night watch grant directory was last refused, so it is logged once. */
  private watchRefused: string | undefined;
  private sentPresence: string | undefined;
  /**
   * The assignments this process held for the person, each with whether it was held only because the
   * agent's mode was not known yet. In memory, so no edit of a held file takes one out of it; after
   * a restart what was held as an assignment waits for the person, whatever the first mode is.
   */
  private readonly assignments = new Map<string, boolean>();
  private askWaiters = new Map<string, (p: Plaintext & { kind: "result" }, from: string, framed: { rendered: string; informs?: true }) => void>();
  private myCard: Card | undefined;
  /** The devices the last card had a box for, a v0.1 one too (audienceOf). */
  private cardAudience = "";
  private cardAt = 0;
  /** The prekey id the last card carried, so a rotation is published at once. */
  private cardPk: string | undefined;
  /**
   * The devices whose prekey the last card was sealed to. A device that refuses v0.1 boxes gives
   * a card no box for a device with no prekey, so once such a device publishes one the card goes
   * again (within the minute): else a device first online after the card was sent never reads
   * its labels.
   */
  private cardKeyed = new Set<string>();
  /** Sends waiting for a peer's prekey (send): each is checked again whenever one is learned. */
  private readonly prekeyWaits = new Set<() => void>();
  /** Settles once the last send that waited for a prekey (post) entered the queue: the next one enters after it. */
  private prewaits: Promise<void> = Promise.resolve();
  private prekeys!: PrekeyStore;
  private peerKeys!: PeerPrekeys;
  /**
   * Settles when the first `cards` page after `ready` has been read: peers' prekeys are known
   * then. Set by every `ready`, before any frame of that connection is handled or any send waits.
   */
  private cardsIn!: Promise<void>;
  private gotCards!: () => void;
  /** The same for the last page: every card the relay keeps, this session's own among them. */
  private allCardsIn!: Promise<void>;
  private gotAllCards!: () => void;
  /** Sender devices already told about once: a message this device could no longer read. */
  private readonly unreadable = new Set<string>();
  /** Expiry notices taken by this run, by role, peer and span, so one the relay sends twice is shown once. */
  private readonly expiredSeen = new Set<string>();
  /** Sender devices already told about once: a message dropped for its v0.1 box. */
  private readonly legacyTold = new Set<string>();
  private stopped = false;
  /** Whether deliveries are left with the relay: the session is deciding whether it ends (stop). */
  private deaf = false;
  private sweeping: Promise<void> = Promise.resolve();
  /** Relayed items and quiet notices an agent read, through `inbox` or in a turn, so they are not kept for later. */
  private readonly readRelayed = new Set<string>();
  /** The ones the plugin showed the agent that may still be in the box: removed at the next sweep that can. */
  private shownRelayed: readonly string[] = [];
  /** The link whose relay listed `read` in its `ready` (SPEC section 8): read receipts go only there. */
  private readLink: Link | undefined;
  /** The link whose relay listed `blobSize`: an upload says its whole size only there. */
  private sizeLink: Link | undefined;
  /** Direct items whose `delivered` this process sent, which may get a `read` once (newest READ_IDS_MAX). */
  private readonly readable = new Set<string>();
  /** Items the agent was shown, whose `read` waits for them to be readable (newest READ_IDS_MAX). */
  private readonly readWanted = new Set<string>();
  /** How many pings this session answers (SPEC section 12). */
  private readonly pongBudget = new PongBudget();
  /** When this session last probed (`rollCall`), for its one-per-PROBE.everyMs limit. */
  private lastProbe: number | undefined;
  /** Per paused sender device: its pause's record (PauseEntry). Changed only with the breaker's pause, on the inbound queue. */
  private readonly pauseFrom = new Map<string, PauseEntry>();
  /** `breaker.json` writes, one at a time, each taking the rows when its turn comes. */
  private saving: Promise<void> = Promise.resolve();
  /** The last housekeeping pass, so `stop` waits for one under way. */
  private ticked: Promise<void> = Promise.resolve();
  /** When the liveness lock's heartbeat last ran (the first tick runs one), and that run, so `stop` waits for it. */
  private beatAt = -Infinity;
  private beaten: Promise<void> = Promise.resolve();
  /** A release the pass put on the inbound queue that has not run yet: at most one waits. */
  private releaseQueued = false;
  /** When what is held was last reviewed (reviewHeld), and the policy it was reviewed under; the first pass reviews it. */
  private reviewedAt = -Infinity;
  private reviewedPolicy: string | undefined;
  /** Whether the connection to the relay is open now (its `connection` state), for what a review fetches. */
  private online = false;
  /** Deliveries counted since `breaker.json` was last written (the next pass writes them). */
  private countsChanged = false;
  /** Sessions still to hear that a pause they were told about was lifted (sent at the next pass). */
  private readonly pendingLifts = new Set<string>();
  /** The peer sessions this device's sessions sent to in the last hour, device-wide: a `pause` counts only from one. */
  readonly sentTo: SentTo;
  /** When the agent was last told that a peer device's session paused this device, by device. */
  private readonly pausedToldAt = new Map<string, number>();
  /** What peers' breakers said about this device's messages, device-wide (pauses.ts). */
  readonly pausedBy: PausedBy;
  /** Pings this session sent and still waits on, by id: each takes the pongs that answer it. */
  private readonly pongWaiters = new Map<string, (device: string, session: string) => void>();
  private readonly ciKeys: CiKeys;
  /** The `ci.rules` frame last sent on this connection, so an unchanged rules file is not sent again. */
  private ciSent: string | undefined;
  /** Whether a damaged rules file was already logged (housekeeping reads it every pass). */
  private ciDamaged = false;
  /** When the person was last told about held CI notices, per rule. */
  private readonly ciTold = new Map<string, number>();
  /** The paused CI buckets whose drops were logged since the breaker last tripped. */
  private readonly ciPausedLogged = new Set<string>();
  private readonly ciParked: CiParked;
  /** The idle notices this session armed: a relay notice is taken only for one of them, once (watches.ts). */
  private readonly watches: Watches;
  /**
   * Arms to send at the next `ready`: one that could not be sent, and at a process's first
   * `ready` every open watch (re-sending one the relay holds only renews it).
   */
  private readonly unsentArms = new Set<string>();
  private armsResent = false;
  /**
   * Arms sent and not yet answered, with when: a relay refusal is placed on one (armRefused). One
   * that an unplaced refusal may have been for is `unsure`: it is never named by elimination.
   */
  private readonly armsInFlight = new Map<string, { at: number; unsure: boolean }>();
  /** When watches are next checked for ones that lapsed with no notice. */
  private lapseDue = 0;
  /** When parked CI notices are next checked again. */
  private ciParkedDue = 0;
  /** This minute's CI drop lines, and the drops past CI_DROP_LINES by reason. */
  private ciDrops = { since: 0, lines: 0, quiet: new Map<string, number>() };
  /** Delivery through MCP channel notifications instead of leaving items for the plugin. */
  push: ((item: SpoolItem) => Promise<void>) | undefined;
  /** Whether this session was opened by a claim (`take`): it took over an offline session's address. */
  takenOver = false;
  /**
   * The name this session asked for when the same-project rule gave it back a session renamed
   * from that name (issue #381): it gets the claim notice's counts in resumedLine. Not a claim:
   * `takenOver` stays false, so the plugin's handshake may still swap in its keyed session.
   */
  resumedFrom: string | undefined;
  /** Offline sessions renamed from the name asked for that the same-project rule left alone, told once (strandedLine). */
  private stranded: Stranded[] = [];
  /** Whether the first `ready` looks for them (lookForRenamed), and whether this one was taken back by its name. */
  private looksForRenamed = false;
  private resumedByName = false;
  /** Whether the claim notice is written or under way (claimNotice): once, retried at the next `ready` if it failed. */
  private claimTold = false;
  /** The claim notice under way, which `stop` waits for, so a one-off command does not exit before it. */
  private claimNoticing: Promise<void> = Promise.resolve();
  /** The stranded notice under way (strandedNotice), which `stop` waits for, as for the claim notice. */
  private strandedNoticing: Promise<void> = Promise.resolve();
  /** Whether this session was taken over by the same-project rule; its inherited leases are told once (checkLeases). */
  private projectTaken = false;
  /** The earlier session of this one's key when nothing is left to go on from, until that was said (startedOverLine). */
  private missed: SessionFiles | undefined;
  /** What a terminal command says itself about a lost state, as no agent reads its session. */
  lostSaid: string | undefined;
  /** Whether this process made the session, rather than taking an earlier one back. */
  private made = false;
  /** The lease check of the last `ready` (checkLeases), which `stop` waits for. */
  private leaseChecking: Promise<void> = Promise.resolve();
  /**
   * The card of the last `ready` (sendCard), which `stop` waits for: its header is how peers learn
   * this device's prekey, and from 1.0 a direct send to a device with none is refused, so a
   * one-off command (`wim init`, `wim join`, `wim inbox`) must not stop before its card is sent.
   */
  private carding: Promise<void> = Promise.resolve();
  /** Why the last card could not be made, as it was said: once, not at every pass, until one is made again. */
  private cardFault: string | undefined;
  /**
   * The `ready` of the connection under way (onReady), which `stop` waits for before the others:
   * it sets `carding`, so a stop that came while it ran (a tab closed as it connected) read the
   * card before it and closed the link under it, and the device's prekey never reached the relay.
   */
  private readying: Promise<void> = Promise.resolve();
  /** Set by `deleteMesh` (admin.ts) from its request on: the relay's `deleted` close is then expected. */
  deletingMesh = false;
  /** The relay's clock minus this one, from the last `hello` (lease `until` is the relay's time). */
  private relayOffset = 0;

  private constructor(o: SessionOptions, files: SessionFiles, state: SessionState) {
    super();
    this.o = o;
    this.device = o.device;
    this.now = o.now ?? Date.now;
    this.log = o.log ?? (() => undefined);
    this.answerMs = o.answerMs ?? 10_000;
    this.files = files;
    this.state = state;
    this.held = new HeldBox(files.heldDir, o.env);
    this.history = new History(files.historyPath, this.now);
    this.seen = new SeenStore(o.mesh.seenPath, o.env);
    this.seqs = new SeqStore(o.mesh.seqPath, o.env);
    this.breaker = new Breaker(() => this.config.breaker, this.now);
    this.ciBreaker = new Breaker(() => CI_BREAKER, this.now);
    this.pausedBy = new PausedBy(o.mesh.pausedByPath, o.env, this.now);
    this.sentTo = new SentTo(o.mesh.sentToPath, o.env, this.now);
    this.ciKeys = new CiKeys({ path: o.mesh.ciJwksPath, env: o.env, fetch: o.jwksFetch ?? fetchJwks, now: this.now });
    this.ciParked = new CiParked(files.ciParkedPath, o.env);
    this.watches = new Watches(files.watchesPath, o.env, this.now);
  }

  /**
   * Opens a session: with `take`, the one a claim finds (claimState); else the one `sessionKey`
   * names when its mapping is fresh and no live process holds it; else an earlier one from this
   * directory (sameProject); else a new one. Claims the session's liveness lock.
   */
  static async open(o: SessionOptions): Promise<MeshSession> {
    o = { ...o, name: sessionName(o.name, o.kind) };
    // An explicit claim comes first: the person asked for this name, not for the key's session.
    return MeshSession.opened(o, o.take === true ? await MeshSession.claimState(o) : undefined);
  }

  /**
   * A claim of the session named `o.name` (the MCP `rename` tool's `take`): opened, not started,
   * or undefined when no session on this device has that name. Refused as `claimState` refuses.
   * `besides`: the asking session, which can have that name too and is never the one it finds.
   */
  static async claim(o: SessionOptions, besides?: string): Promise<MeshSession | undefined> {
    const state = await MeshSession.claimState(o, besides);
    return state === undefined ? undefined : MeshSession.opened(o, state);
  }

  /**
   * The session `sid` and no other, under its own name: opened, not started, or undefined while
   * another process runs it, or when it ended or its state is gone. Not a claim: nobody takes a name
   * over here.
   */
  static async reopen(o: SessionOptions, sid: string): Promise<MeshSession | undefined> {
    const state = await MeshSession.hold(new SessionFiles(o.mesh, sid, o.env), (s) => s.ended !== true, (o.now ?? Date.now)());
    if (state === undefined) return undefined;
    const session = await MeshSession.opened({ ...o, name: state.name }, { ...state, asked: state.name });
    session.takenOver = false;
    return session;
  }

  /**
   * Takes the lock of an earlier session and then reads its state: undefined, and the lock given
   * back, when another process runs it or the state is not one that `fits`. Every way to take a
   * session back goes by what this gives, never by an earlier read: a holder that stopped just before
   * wrote its last state after that. Going on from an older one would use a message number twice, and
   * the receiver drops the second message as one it already has. So a state that cannot be read now is
   * an error, and the lock is given back. One that is gone or damaged comes from its copy, above the count
   * that has (countAbove), and `opened` writes both files before anything is sent; a damaged file is kept.
   */
  private static async hold(files: SessionFiles, fits: (s: SessionState) => boolean, now: number): Promise<SessionState | undefined> {
    // A command that decides on held messages has the lock for a moment (offline.ts). It ends its turn first:
    // going on without it would be a second session beside this one.
    if (!(await files.claim()) && !(await takeUnder(files.offlineLock, () => files.claim(), async (got) => got && files.release(), files.env))) return undefined;
    let state: SessionState | undefined;
    try {
      const read = await files.toOpen();
      if (read !== undefined && fits(read.state)) {
        if (read.lost === "damaged") await fsOps.rename(files.statePath, `${files.statePath}.damaged`);
        // What its agent was handed last, the lost file may have said alone: it goes on as derived.
        state = read.lost === undefined ? read.state : { ...read.state, restored: read.lost, seq: countAbove(read.state.seq, now), derivedUntil: now + LIMITS.derivedWindowMs };
      }
    } finally {
      if (state === undefined) await files.release();
    }
    return state;
  }

  /** `open` once a claim, if any, has found its session (`claimed`, its lock already taken). */
  private static async opened(o: SessionOptions, claimed: SessionState | undefined): Promise<MeshSession> {
    const now = o.now ?? Date.now;
    const keys = new SessionKeys(o.mesh, o.env, now);
    let state = claimed;
    let missed: SessionFiles | undefined;
    const known = state !== undefined || o.sessionKey === undefined ? undefined : await keys.lookup(o.sessionKey);
    if (known !== undefined) {
      const kf = new SessionFiles(o.mesh, known.sid, o.env);
      const saved = (await kf.toOpen())?.state;
      if (saved === undefined) missed = kf;
      // An ended session is only a tombstone at the relay; and taking the liveness lock is the
      // check that no other live process runs it.
      const held = saved === undefined || saved.ended === true ? undefined : await MeshSession.hold(kf, (s) => s.ended !== true, now());
      if (held !== undefined) {
        state = { ...held, resume: known.resume, kind: o.kind };
      } else if (o.keyOnly === true && saved !== undefined && saved.ended !== true && saved.name === o.name) {
        throw new ClientError(`another live process runs the session ${o.name}`, "key_live");
      }
    }
    const project = state === undefined ? await MeshSession.sameProject(o) : undefined;
    state ??= project?.state;
    const made = state === undefined;
    state ??= newSessionState(o.name, o.kind);
    // In the place of one that left nothing to go on from, a new session or an offline one of this folder:
    // what that one's agent was handed is not known.
    if (missed !== undefined) state = { ...state, derivedUntil: now() + LIMITS.derivedWindowMs };
    // A saved session may have the kept name from before it was kept.
    state = { ...state, name: sessionName(state.name, o.kind), ...(o.cwd === undefined ? {} : { cwd: o.cwd }) };
    const files = new SessionFiles(o.mesh, state.sid, o.env);
    try {
      // The lock of an earlier one is taken already (hold). A new one's directory is new, so this claim
      // cannot find another holder.
      if (made) await files.claim();
      // Whether this holder takes handed-over sends, so a one-off command neither hands a send to
      // a session that does not take them nor mistakes that session for a watch.
      await files.markHandover(o.handover === true);
      // The plugin's pane writes its marks here, so both exist from the start.
      await ensureDir(files.heldDir);
      await ensureDir(files.dismissDir);
      await files.save(state);
      const ended = await openPoll(files, o.poll, now(), o.env, o.turnEnded);
      if (o.poll !== undefined) o.polled?.();
      if (o.sessionKey !== undefined) await keys.remember(o.sessionKey, state.sid, state.resume);
      const session = new MeshSession(o, files, state);
      session.takenOver = claimed !== undefined;
      if (made) session.missed = missed;
      session.checking = await pollFile(files);
      session.oldMark = (await readText(files.presencePath).catch(ignore))?.trim();
      session.turnEnded = ended;
      session.made = made;
      // A renamed session taken back counts its leases in resumedLine, so it gets no inherited-leases line.
      session.projectTaken = project?.state !== undefined && project.renamedFrom === undefined;
      session.resumedFrom = project?.renamedFrom;
      // A key or a claim says which session it is, and so does the one renamed session there was.
      session.looksForRenamed = o.cwd !== undefined && o.sessionKey === undefined && claimed === undefined && session.resumedFrom === undefined;
      session.resumedByName = session.projectTaken;
      await session.load();
      await session.migrateReplay();
      await session.settleDelivered();
      await session.restorePauses();
      return session;
    } catch (e) {
      // Nobody gets this session to stop it, and a process that lives on (the waker) would keep it busy.
      await files.release().catch(ignore);
      throw e;
    }
  }

  /**
   * Same-project takeover (design.md, state on disk): an earlier session on this device that asked
   * for the same name from the same working directory, not ended and run by no live process, is
   * taken back with its sid and resume secret, so the relay hands over its name, queue and rooms
   * by proof. One that holds the name itself comes first; one the relay gave `name-N` asks for
   * `name` again. Sessions from another directory keep their name; this one then gets `name-N`.
   * So does one of another kind: a window reload takes every panel of the folder offline at once,
   * so the name and the folder alone do not say whose session it was (issue #381).
   * Failing that, a session renamed from `name` here may be taken back (renamedHere).
   */
  private static async sameProject(o: SessionOptions): Promise<ProjectFind | undefined> {
    if (o.cwd === undefined) return undefined;
    const fits = (s: SessionState): boolean => (s.asked ?? s.name) === o.name && s.cwd === o.cwd && s.kind === o.kind && s.ended !== true;
    const found: Array<{ files: SessionFiles; saved: SessionState }> = [];
    for (const sid of (await listSessions(o.mesh)).reverse()) {
      const files = new SessionFiles(o.mesh, sid, o.env);
      const saved = await files.load();
      if (saved !== undefined && fits(saved)) found.push({ files, saved });
    }
    // Stable: newest first within each group.
    found.sort((a, b) => Number(b.saved.name === o.name) - Number(a.saved.name === o.name));
    for (const { files } of found) {
      const state = await MeshSession.hold(files, fits, (o.now ?? Date.now)());
      if (state !== undefined) return { state: { ...state, name: o.name } };
    }
    // A keyed client proves which session it had by its key; a key with no mapping is a new one.
    return o.sessionKey === undefined ? MeshSession.renamedHere(o) : undefined;
  }

  /**
   * A client with no session key (a Codex or Antigravity panel) asks for the folder's default name
   * again after a reload, so a session it renamed matched nothing and its queue was stranded (issue
   * #381). Taken back here, keeping its renamed address: an offline session of this kind from this
   * directory, not ended, whose first name before a rename (`origin`) is the one asked for, if it
   * is the only one. Any session of this kind whose name or `asked` is that name was the first
   * pass's to take. With two or more, which one this process was is not known: none is taken, and
   * the first `ready` tells the agent of each (lookForRenamed). A live session is never a candidate: its lock is not
   * free.
   *
   * The scan runs under one lock per mesh: the locks it takes to count candidates look live to a
   * concurrent scan, so two panels reloading at once would each see one of a pair as the only one.
   */
  private static async renamedHere(o: SessionOptions): Promise<ProjectFind | undefined> {
    const matches = (s: SessionState): boolean => renamedFrom(s, o);
    return takeUnder(
      o.mesh.renamedLock,
      async () => {
        const offline: Array<{ files: SessionFiles; saved: SessionState }> = [];
        let kept = false;
        try {
          for (const sid of (await listSessions(o.mesh)).reverse()) {
            const files = new SessionFiles(o.mesh, sid, o.env);
            const before = await files.load();
            // One this process runs reads as its own lock, which a claim would take: it is live.
            if (before === undefined || !matches(before) || (await files.holds())) continue;
            const saved = await MeshSession.hold(files, matches, (o.now ?? Date.now)());
            if (saved !== undefined) offline.push({ files, saved });
          }
          if (offline.length === 1) {
            kept = true;
            return { state: offline[0]!.saved, renamedFrom: o.name };
          }
        } finally {
          // The locks taken to count the offline ones are given back, whatever ended the scan.
          if (!kept) for (const f of offline) await f.files.release();
        }
        return undefined;
      },
      async (found: ProjectFind | undefined) => found && new SessionFiles(o.mesh, found.state.sid, o.env).release(),
      o.env,
    );
  }

  /**
   * A claim (`--take`, `WIM_TAKE=1`, the `rename` tool's `take`): the session on this device whose
   * saved name is `o.name`, from any directory, taken with its sid and resume secret, as the
   * same-project rule takes one (design.md, taking a session back). Only one that did not end, is
   * of this session's kind and whose liveness lock is free. While a live process holds the name,
   * or only a session of another kind has it, the claim is refused out loud: never a `name-N`,
   * never a replaced connection. Undefined when no session on this device has the name.
   */
  private static async claimState(o: SessionOptions, besides?: string): Promise<SessionState | undefined> {
    const mine = await MeshSession.findClaim(o, besides);
    if (mine === undefined) return undefined;
    const address = `${o.name}@${o.device.name}`;
    // One that stopped just now and is another's or over by its last state had a live holder too.
    const saved = await MeshSession.hold(mine.files, (s) => s.name === o.name && s.kind === o.kind && s.ended !== true, (o.now ?? Date.now)());
    if (saved === undefined) throw nameLive(address);
    // The name asked for is now this one, so the same-project rule never hands it back as another.
    // The claim is recorded for the person (`wim status`), the records of the last 24 hours kept.
    const at = (o.now ?? Date.now)();
    const claims = (saved.claims ?? []).filter((c) => at - c.at < CLAIM_SHOWN_MS);
    return { ...saved, asked: o.name, claims: [...claims, { at, address, ...(o.cwd === undefined ? {} : { cwd: o.cwd }) }] };
  }

  /**
   * The offline session a claim of `o.name` would take, without taking it: claimState's rules and
   * refusals. `besides` is the asking session, which never finds itself.
   */
  private static async findClaim(o: SessionOptions, besides?: string): Promise<{ files: SessionFiles; saved: SessionState } | undefined> {
    const address = `${o.name}@${o.device.name}`;
    const found: Array<{ files: SessionFiles; saved: SessionState }> = [];
    for (const sid of (await listSessions(o.mesh)).reverse()) {
      const files = new SessionFiles(o.mesh, sid, o.env);
      const saved = await files.load();
      if (sid !== besides && saved?.name === o.name && saved.ended !== true) found.push({ files, saved });
    }
    const mine = found.find((f) => f.saved.kind === o.kind);
    if (mine === undefined) {
      if (found.length === 0) return undefined;
      const holderKind = found[0]!.saved.kind;
      throw new ClientError(
        `cannot take ${address}: it belongs to a session of another kind on this device (${holderKind}). Reopen the ${holderKind} session to receive its messages, or choose a different name for this session (CLI: --as <name>)`,
        "name_kind",
      );
    }
    for (const f of found) if (await f.files.isLiveElsewhere()) throw nameLive(address);
    return mine;
  }

  /**
   * What an offline session of this device left under `o.name`, for a rename to that name: how
   * many unread and held items, or undefined when a claim would find no session. The relay forgets
   * an offline session after a day, so its name reads as free there while these still wait here.
   */
  static async leftUnder(o: SessionOptions, besides: string): Promise<{ unread: number; held: number } | undefined> {
    const left = await MeshSession.findClaim(o, besides);
    if (left === undefined) return undefined;
    const spool = await Spool.open(left.files.spoolDir, o.env, left.saved.spool);
    const unread = (await spool.unread()).filter((i) => i.kind !== "notice").length;
    return { unread, held: await new HeldBox(left.files.heldDir, o.env).count() };
  }

  /**
   * Whether this session holds nothing anyone could miss: nothing unread or held, no lease, no
   * room, and nothing sent (receipts and results come back to its sid). Such a session may end
   * for good when another takes over its process (the `rename` tool's claim, the `hello` op).
   */
  async holdsNothing(): Promise<boolean> {
    return this.state.seq === 0 && (await this.nothingWaits());
  }

  /**
   * Whether this session may end for good with the print-mode run it was opened for: this process
   * made it (it took none over), and nothing waits in it. What it sent does not keep it, as it does
   * in `holdsNothing`: any later message to it, an answer too, is refused as `ended`, or goes to the
   * session that has its name by then on this device, which sees an answer it did not ask for marked
   * as unsolicited. A later run that resumes the conversation (`claude --resume`) gets a new session.
   * Not while disconnected: the relay would not hear of the end, and would go on queueing for it.
   */
  async doneWithRun(): Promise<boolean> {
    return this.made && this.link?.isOpen === true && !this.leftWithRelay() && (await this.nothingWaits());
  }

  /** Whether this process made this session: it took none over, by key, name or claim. */
  get isNew(): boolean {
    return this.made;
  }

  /** Whether the relay sent something on this connection that is not acked: an end would delete it there. */
  private leftWithRelay(): boolean {
    return this.heldLink !== undefined && this.heldLink === this.link;
  }

  private async nothingWaits(): Promise<boolean> {
    if (this.state.rooms.length > 0 || this.heldLeases().length > 0) return false;
    // Acked, but not checked yet: a message that names a roster this device has not seen, or a CI
    // notice whose provider's keys are out of reach. Before the spool: one that passes meanwhile is
    // in there by the time it is not here.
    if ((await listDir(this.files.behindDir)).length + (await this.ciParked.list()).length > 0) return false;
    // An item the cursor passed is in the spool or in its box after a sweep, never between the two.
    await this.sweep();
    // Notices are this client's own lines (a `name-N`, say): nothing a peer sent. A relayed item the
    // cursor passed still waits in its box, where `inbox` returns it.
    const { items, whole } = await this.spool.unreadNow();
    const unread = [...items, ...(await this.spool.relayed())].filter((i) => i.kind !== "notice");
    // What cannot be read now may be a message. Held ones are counted by their files.
    return whole && (await this.spool.relayedNow()).whole && unread.length + (await this.held.count()) === 0;
  }

  private async load(): Promise<void> {
    this.config = await this.o.mesh.loadConfig();
    this.book = await RosterBook.open(this.o.mesh);
    this.spool = await Spool.open(this.files.spoolDir, this.o.env, this.state.spool);
    this.spool.onSetAside = (path) => this.log(`wim: gave up on an unread item: its file could not be read for 10 minutes, and newer ones are handed out without it. The inbox shows it if it can be read again: ${path}`);
    // The plugin's read marks: here for a session an older version made too.
    await ensureDir(this.files.readDir);
    this.prekeys = new PrekeyStore({ path: this.o.mesh.prekeysPath, env: this.o.env, device: this.device, mesh: this.config.mesh, now: this.now });
    // Store, rotate, delete: every process that opens the mesh runs the schedule once (SPEC section 6b).
    await this.prekeys.maintain();
    this.peerKeys = new PeerPrekeys({ path: this.o.mesh.peerPrekeysPath, env: this.o.env, now: this.now });
    await this.peerKeys.reload();
  }

  get mesh(): MeshFiles {
    return this.o.mesh;
  }

  get sid(): string {
    return this.state.sid;
  }

  /**
   * This session in the device's replay stores (seen.json, seq.json): its session id, which this
   * client chose and keeps across restarts, reconnects and renames, so neither the relay nor a
   * rename can give it an empty store.
   */
  private get replayKey(): string {
    return receiverKey(this.state.sid);
  }

  /**
   * Carries what an older client recorded under this session's last address over to its session
   * id (replay.ts), before anything is received, so upgrading reopens no replay window.
   */
  private async migrateReplay(): Promise<void> {
    const address = this.state.address;
    if (address === undefined) return;
    await this.seen.migrate(address, this.replayKey, this.now());
    await this.seqs.migrate(address, this.replayKey, this.now());
  }

  /** This session's address: the name the relay assigned, at this device's roster name. */
  get address(): string {
    return this.state.address ?? `${this.state.name}@${this.device.name}`;
  }

  /**
   * The address a message reached this session by: the present one, or one it gave up, when the message
   * names that one and not the present, and was sent before (`at`). The relay queues by session and not
   * by address, so what it took before a rename still comes here, and nobody else gets it. Only an
   * address this session held itself counts, and only for mail as old as that: what is sent to the name
   * later is for whoever has it then.
   */
  private addressFor(m: { to?: unknown; at?: unknown }): string {
    const names = (address: string): boolean => Array.isArray(m.to) && m.to.includes(address);
    const former = (this.state.formerly ?? []).find((f) => names(f.address) && (m.at as number) <= f.until);
    return former === undefined || names(this.address) ? this.address : former.address;
  }

  /**
   * What to save along with the address `next`: the one it takes the place of, if this session had one,
   * beside those before it, one that was only asked for among them. Each is kept for as long as a message
   * sent to it can still be fresh; one that has a deadline keeps it, also when it was asked for again.
   */
  private giveUp(next: string): { formerly?: FormerAddress[] } {
    const { address: old, formerly } = this.state;
    // One without an address never had a `ready`, so it has asked for none either.
    if (old === undefined || (old === next && formerly?.some((f) => f.until === ASKED_FOR) !== true)) return {};
    const now = this.now() + this.relayOffset;
    // A sender's clock may be ahead of the relay's by this much.
    const until = now + LIMITS.authSkewMs;
    const kept = new Map<string, number>();
    for (const f of [...(formerly ?? []), { address: old, until }]) {
      if (f.address === next || f.until <= now - LIMITS.messageMaxAgeMs) continue;
      const own = kept.get(f.address) ?? 0;
      // The newest comes last.
      kept.delete(f.address);
      kept.set(f.address, Math.max(own, f.until === ASKED_FOR ? until : f.until));
    }
    return { formerly: [...kept].map(([address, till]) => ({ address, until: till })).slice(-FORMERLY_MAX) };
  }

  get roster(): Roster {
    return this.book.current;
  }

  get link(): Link | undefined {
    return this.conn?.current;
  }

  /** Connects and keeps reconnecting until `stop`. */
  start(): void {
    this.conn = new Connection({
      dialer: this.o.dialer,
      url: relayDialUrl(this.config.relay, this.config.mesh),
      ...(this.config.tls === undefined ? {} : { tlsPin: this.config.tls }),
      auth: (hello) =>
        signAuthWith(
          {
            relay: this.config.relay,
            mesh: this.config.mesh,
            nonce: hello.nonce,
            at: this.now(),
            session: { name: this.state.name, kind: this.state.kind, sid: this.state.sid, resume: this.state.resume },
            resume: { cursor: this.state.cursor },
            pin: this.book.ref,
          },
          this.device.keyring,
        ),
      onReady: (ready, link, hello) => (this.readying = this.onReady(ready, link, hello.at)),
      onFrame: (f) => this.onFrame(f),
      onFatal: (reason, code) => {
        // The relay closes the session that asked for the delete too, and that close can arrive
        // before `stop` has closed the connection: it is the answer, not news (issue #392).
        if (this.deletingMesh && code === CLOSE.deleted) return;
        this.log(`wim: ${reason}`);
        this.emit("fatal", reason);
      },
      log: this.log,
      onState: (state, detail) => {
        this.online = state === "open";
        this.emit("connection", state, detail);
      },
      random: this.o.random ?? Math.random,
      debug: this.o.debug === true,
      baseMs: this.o.reconnectMs ?? 500,
    });
    this.conn.start();
    this.ticker = setInterval(() => {
      this.beat();
      void this.tick();
    }, this.o.tickMs ?? 1000);
  }

  /**
   * The liveness lock's heartbeat (fsx refreshLock), every LOCK_HEARTBEAT_MS on the session's
   * ticker: beside the housekeeping pass, never inside it, so a pass that runs long (or a tick it
   * skips) cannot starve it and let a reader in another pid namespace take a live session over.
   */
  private beat(): void {
    if (this.now() - this.beatAt < LOCK_HEARTBEAT_MS) return;
    this.beatAt = this.now();
    this.beaten = this.files.refresh().catch((error: unknown) => this.log(`wim: heartbeat: ${(error as Error).message}`));
  }

  /** Peer rows as this session knows them now (no relay round trip), with every card unless `forPane` is false (listPeers). */
  knownPeers(opts: { forPane?: boolean } = {}): PeerRow[] {
    return [...this.peers.values()].map((p) => this.withCard(p, opts.forPane !== false));
  }

  /**
   * A row with what its session's card says, where the caller may see it: an agent, of trusted devices only.
   * `lines`: with the line its agent wrote, which is the card's title too. An agent never gets that: no frame
   * says whose words it is.
   */
  private withCard(p: Peer, forPane: boolean, lines = forPane): PeerRow {
    const row = this.withLine(p, forPane);
    if (lines) return row;
    const { title: _title, ...card } = row.card ?? {};
    return { ...row, ...(row.card === undefined ? {} : { card }), ...(row.work === undefined ? {} : { work: unsaid(row.work) }) };
  }

  private withLine(p: Peer, forPane: boolean): PeerRow {
    const card = this.cards.get(this.cardKey(p));
    const shown = forPane || isTrusted(this.config, this.pairOf(p.address).split("/")[0]!);
    // Whether it checks in is this client's own reading of two numbers, so every row says it.
    const row = { ...bare(p), ...this.does(p, shown), ...this.checksIn(p) };
    return shown ? { ...row, ...(card === undefined ? {} : { card }), ...this.runs(p) } : row;
  }

  /** Where a peer row's card is kept: its device id and sid. */
  private cardKey(p: Peer): string {
    return `${this.pairOf(p.address).split("/")[0]!}/${p.sid}`;
  }

  /** A row's `client` field, for a session whose card names it. */
  private runs(p: Peer): { client?: ClientInfo } {
    const client = this.clients.get(this.cardKey(p));
    return client === undefined ? {} : { client };
  }

  /**
   * A row's `work` field, for a session of another device: this device's are read from their files
   * (board.ts). `shown`: whether its card may be shown to the caller; if not, it shares nothing.
   */
  private does(p: Peer, shown: boolean): { work?: Shown } {
    const key = this.cardKey(p);
    if (key.startsWith(`${this.device.id}/`)) return {};
    const work = theirWork(p, this.checksIn(p).checkIn !== undefined, shown ? this.works.get(key) : undefined, this.relayOffset, this.now());
    return work === undefined ? {} : { work };
  }

  /** A time of the relay's, by this device's clock. */
  hereTime(at: number): number {
    return at - this.relayOffset;
  }

  /** A row's `checkIn` field, for a session that says it checks in and still does. */
  private checksIn(p: Peer): { checkIn?: CheckIn } {
    const row = this.changed.get(p.address);
    const seen = checkIn(p.status, this.polls.get(this.cardKey(p)), row?.at ?? -Infinity, this.now(), row?.said);
    return seen === undefined ? {} : { checkIn: seen };
  }

  /**
   * Notes when each listed row last changed, by this device's clock: `since` is the relay's, and
   * the last `hello` said how far apart the two are. A row whose `since` is known keeps its time.
   */
  private rowsFrom(rows: readonly Peer[]): void {
    this.changed = new Map(rows.map((p) => [p.address, this.change(p, p.since - this.relayOffset)]));
    // The list is whole, so what is kept of any other session's card goes: that session ended. After
    // the cards that came before the list, one of which may still be opening.
    this.cardsOpened = this.cardsOpened.then(() => {
      const live = new Set([`${this.device.id}/${this.state.sid}`, ...rows.map((p) => this.cardKey(p))]);
      for (const kept of [this.cards, this.polls, this.clients, this.works, this.cardTimes]) for (const key of kept.keys()) if (!live.has(key)) kept.delete(key);
    });
  }

  /** The same for one row the relay pushed as it changed: that is now, whatever either clock says. */
  private rowChanged(p: Peer): void {
    this.changed.set(p.address, this.change(p, this.now()));
  }

  /**
   * A row's entry in `changed`: the one it has, unless its `since` or status moved (two changes in
   * one millisecond of the relay's clock share a `since`). One that is idle while connected and has
   * said so itself (it went there from busy, or the relay says it reported on this connection:
   * `presence`) runs no turn, whatever it last left with.
   */
  private change(p: Peer, at: number): Changed {
    const was = this.changed.get(p.address);
    const saysIdle = p.status === "idle" && (p.presence === true || was?.status === "busy");
    if (was?.since === p.since && was.status === p.status) return saysIdle ? { ...was, said: p.status } : was;
    const row = { since: p.since, status: p.status, at };
    if (p.status === "offline") return { ...row, live: was?.live, said: was?.live };
    return { ...row, live: p.status, said: saysIdle ? p.status : was?.said };
  }

  /** Resolves once every frame received so far has been processed. */
  settled(): Promise<void> {
    return this.inbound;
  }

  /** Resolves once every join request received so far is kept (`wim devices pending`), without waiting for the frames before it. */
  joinsKept(): Promise<void> {
    return this.joins;
  }

  /** Waits for the session to be connected. */
  ready(timeoutMs = 15_000): Promise<Link> {
    return this.conn.ready(timeoutMs);
  }

  /**
   * Stops the session. `ended` tells the relay it is gone for good (its name and queue are freed).
   * Given as a question (`doneWithRun`), it is asked once a housekeeping pass under way is over and
   * every message taken in is written, and none is taken in after. One that comes then keeps the
   * session, and the relay keeps it for that. So does a pass that is not over in time.
   */
  async stop(opts: { ended?: boolean | (() => Promise<boolean>) } = {}): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    await this.readied();
    clearInterval(this.ticker);
    clearTimeout(this.retryTimer);
    let ended = opts.ended === true;
    if (typeof opts.ended === "function") {
      const question = opts.ended;
      const ask = (): Promise<boolean> => Promise.resolve().then(question).catch(() => false);
      const link = this.link;
      // The pass may still put something in this session (a night watch drop, a released message).
      // It can wait for the relay, so only so long: the goodbye below is what lets go of it then.
      const passed = await overWithin(this.ticked, PASS_WAIT_MS);
      this.deaf = true;
      await this.inbound;
      // One that cannot tell keeps the session, and the stop goes on. So does a connection that went
      // meanwhile: the relay would not hear of the end, or has more to deliver on the next one.
      ended = passed && (await ask());
      // One that came meanwhile, for a stop during the connect, is no reason to stay. What the relay
      // queued for this session follows its `ready` at once, so any answer comes after it. Asked again
      // then: the session may have learned of a lease it holds.
      await this.readied();
      const now = this.link;
      if (ended && link === undefined && now !== undefined) ended = (await caughtUp(now)) && (await ask());
      ended = ended && this.link === (link ?? now) && this.link?.isOpen !== false && !this.leftWithRelay();
    }
    // Before the connection goes: whether the relay heard of a turn's end is asked on it.
    await this.telling;
    this.conn?.stop({ ended });
    // A pass under way, what it queued, and the breaker's writes all land before the lock goes.
    await this.ticked;
    await this.beaten;
    await this.inbound;
    if (!(await overWithin(this.announcing, NOTIFY_WAIT_MS))) this.log("wim: stopped waiting for join notifications");
    // The peers' prekeys those frames and the cards page carried, written into the mesh directory.
    await this.learning;
    try {
      await this.savePauses();
      if (ended) this.state = { ...this.state, ended: true };
      await this.persist();
    } catch (e) {
      // Also when a file could not be written, which is what is said: a stopped session is not stopped again.
      await this.files.release().catch(ignore);
      throw e;
    }
    await this.files.release();
  }

  /**
   * Waits for a `ready` under way, and for what it starts: the card, the lease check, and a claim or
   * stranded notice, written before the connection goes. One that fails has nothing for them to
   * wait on (the connection logs it).
   */
  private async readied(): Promise<void> {
    await this.readying.catch(ignore);
    await this.claimNoticing;
    await this.strandedNoticing;
    await this.leaseChecking;
    await this.carding;
  }

  private async save(change: Partial<SessionState>): Promise<void> {
    this.state = { ...this.state, ...change, spool: Math.max(this.state.spool, this.spool.highest) };
    await this.persist();
  }

  /** The session state's writes, one at a time; settled whatever the last one did. */
  private stateWrites: Promise<void> = Promise.resolve();

  /**
   * Writes the session's state as it is now, after every write asked for before it. Two writes in
   * flight can land in either order, and an older one landing last undid a newer field: the
   * `ended` that `stop({ ended: true })` writes, so the next command took that sid again and the
   * relay refused it as ended.
   */
  private persist(): Promise<void> {
    const state = this.state;
    const write = this.stateWrites.then(() => this.files.save(state));
    this.stateWrites = write.catch(ignore);
    return write;
  }

  // ---- connection ----

  private async onReady(ready: ReadyFrame, link: Link, relayAt: number): Promise<void> {
    this.relayOffset = relayAt - this.now();
    const roster = ready.roster;
    const pin = this.book.ref;
    // Walk forward from the pin; a relay that cannot show a valid chain is not believed. Once the
    // mesh forked no roster is taken, and the session goes on with the devices from before it.
    if (this.book.fork === undefined && roster.seq > pin.seq) await this.walk(link, roster.seq);
    else await this.forkFrom(roster, link);
    // A device keeps the name it joined with; the roster has no rename (SPEC section 4).
    const address = `${ready.name}@${this.device.name}`;
    // The address this session had, or for a new one the address it asked for.
    const was = this.state.address ?? `${this.state.name}@${this.device.name}`;
    // The name asked for is kept beside the one assigned, so a `name-N` is taken back as `name`.
    const asked = this.state.asked ?? this.state.name;
    // With `ownName`, from the first name it is given on. One an earlier version named otherwise stays as it is.
    const own = this.o.ownName === true && (this.state.address === undefined || asked === this.state.name);
    const { restored } = this.state;
    const renamed = this.state.formerly?.some((f) => f.address === address && f.until === ASKED_FOR) === true;
    await this.save({ name: ready.name, asked: own ? ready.name : asked, address, ...(renamed ? this.renamedTo(ready.name) : {}), ...this.giveUp(address), cursor: Math.max(this.state.cursor, ready.cursor), restored: undefined });
    // The relay gave another name (another session on this device holds the one asked for): the
    // agent must learn its own address, or it gives peers one that does not reach it (issue #36).
    // The stranded sessions first: that notice names this session's address too.
    await this.lookForRenamed(ready.peers);
    if (this.stranded.length > 0) this.strandedNotice();
    if (restored !== undefined || this.missed !== undefined) this.sayLost(restored, ready.peers);
    if (renamed) this.noticeLater(this.address, lateRenameLine(was, address));
    else if (address !== was) this.noticeLater(this.address, ready.name === asked ? reclaimedLine(was, address) : renamedLine(was, address));
    if ((this.takenOver || this.resumedFrom !== undefined) && !this.claimTold) this.claimNotice(link);
    this.checkLeases(link);
    this.peers.clear();
    for (const p of ready.peers) this.peers.set(p.address, p);
    // Every row anew: this device's clock may have been set, or the device asleep, since the last one.
    this.changed.clear();
    this.rowsFrom(ready.peers);
    this.emit("peers");
    // A relay that does not list `read` refuses the status as malformed: none goes to it.
    this.readLink = ready.features?.includes("read") === true ? link : undefined;
    this.sizeLink = ready.features?.includes("blobSize") === true ? link : undefined;
    // The connection makes `link` current only once this returns: reads kept waiting go now.
    this.flushReads(link);
    this.sentPresence = undefined;
    this.toldEnd = undefined;
    this.reportCheck(link);
    this.cardsIn = new Promise((resolve) => (this.gotCards = resolve));
    this.allCardsIn = new Promise((resolve) => (this.gotAllCards = resolve));
    this.emit("ready", this.address);
    void this.card(link, true);
    this.ciSent = undefined;
    void this.sendCiRules(link);
    // Never rejects: a damaged file reads as no watches, and sending an arm never throws.
    void this.resendArms(link);
    this.retryParkedLater();
  }

  /** Says once that the state was lost, and what goes on. */
  private sayLost(restored: "gone" | "damaged" | undefined, peers: readonly Peer[]): void {
    const line = restored !== undefined ? restoredLine(this.address, restored, this.files.statePath) : startedOverLine(this.address, this.missed!.dir, peers.find((p) => p.sid === this.missed!.sid)?.address);
    this.missed = undefined;
    if (this.o.ownName === true && this.o.asks !== undefined) this.lostSaid = line;
    else this.noticeLater(this.address, line);
  }

  /**
   * Sends the arms that are not at the relay yet (SPEC section 8): ones made while offline, and
   * at a process's first `ready` every open watch, so an arm is not lost to a connection that
   * dropped. A re-sent arm the relay already holds is only renewed there.
   */
  private async resendArms(link: Link): Promise<void> {
    const all = !this.armsResent;
    this.armsResent = true;
    // One that cannot be sent now is kept again by sendArm; one whose watch is gone is forgotten.
    const unsent = new Set(this.unsentArms);
    this.unsentArms.clear();
    for (const { of } of await this.watches.open()) {
      if (!all && !unsent.has(of)) continue;
      // Read again, in order with the notices being taken, just before the send: a watch a held
      // notice took meanwhile is not armed again.
      if ((await this.watches.open()).some((w) => w.of === of)) this.sendArm(of, link);
    }
  }

  /** Sends one arm, or keeps it for the next `ready` when there is no connection. */
  private sendArm(of: string, link: Link | undefined = this.link): void {
    try {
      if (link === undefined) throw new Error("offline");
      link.send({ t: "notify_idle", of });
      this.unsentArms.delete(of);
      this.pruneInFlight();
      this.armsInFlight.set(of, { at: this.now(), unsure: false });
    } catch {
      this.unsentArms.add(of);
    }
  }

  /** Looks once for the renamed sessions this one may have been (renamedLeft). One that takes too long or fails is left out, with a line in the log. */
  private async lookForRenamed(peers: readonly Peer[]): Promise<void> {
    if (!this.looksForRenamed) return;
    this.looksForRenamed = false;
    // What comes later only lands here, where nobody looks any more.
    let found: Stranded[] | Error | undefined;
    await overWithin(this.renamedLeft(peers).then((left) => void (found = left), (e: unknown) => void (found = e as Error)), RENAMED_WAIT_MS);
    const got = found as Stranded[] | Error | undefined;
    if (Array.isArray(got)) this.stranded = got;
    else this.log(`wim: renamed sessions not looked for: ${got?.message ?? "it took too long"}`);
  }

  /**
   * The renamed sessions this one may have been, when the same-project rule took none of them: two or
   * more that match (renamedHere), one a process still held as this one started (the panel's old one,
   * as it shut down) and let go of since, or any, when the session of the name asked for was offline
   * too and was taken back. Only one that mail can wait for: the relay lists it, or some is unread here.
   */
  private async renamedLeft(peers: readonly Peer[]): Promise<Stranded[]> {
    const left: Stranded[] = [];
    for (const sid of (await listSessions(this.o.mesh)).reverse()) {
      const files = new SessionFiles(this.o.mesh, sid, this.o.env);
      const live = async (): Promise<boolean> => (await files.holds()) || (await files.isLiveElsewhere());
      if (sid === this.sid || !renamedFrom(await files.load(), this.o) || (await live())) continue;
      // Read again once its lock is free: a process that stopped meanwhile wrote its last state before it let go.
      const saved = await files.load();
      if (!renamedFrom(saved, this.o)) continue;
      const unread = (await (await Spool.open(files.spoolDir, this.o.env, saved.spool)).unread()).filter((i) => i.kind !== "notice").length;
      // Another panel may have taken it back by now.
      if ((unread > 0 || peers.some((p) => p.sid === sid)) && !(await live())) left.push({ address: saved.address ?? `${saved.name}@${this.device.name}`, unread });
    }
    return left;
  }

  /**
   * Writes the stranded notice once (strandedLine); one not in the spool is tried again at the next
   * `ready`. One the spool took is not, whatever failed after it, or a reconnect told it twice.
   */
  private strandedNotice(): void {
    const left = this.stranded;
    this.stranded = [];
    let written = false;
    const wrote = async (): Promise<void> => void (written = true);
    this.strandedNoticing = this.notice(this.address, strandedLine(this.address, this.o.name, left, this.resumedByName), undefined, undefined, false, wrote).catch((e: unknown) => {
      if (!written) this.stranded = left;
      this.log(`wim: notice: ${(e as Error).message}`);
    });
  }

  /**
   * Writes the claim notice once (claimLine, or resumedLine for a renamed session taken back). The
   * relay sends what it queued for the session right after `ready` and answers a later request only after that, so once the lease list is in, every
   * queued message is on the inbound queue; the count is taken when those are spooled.
   */
  private claimNotice(link: Link): void {
    this.claimTold = true;
    this.claimNoticing = link
      .request({ t: "lease.list" }, (f) => f.t === "leases", this.answerMs)
      .then(async (f) => {
        await this.inbound;
        const unread = (await this.spool.unread()).filter((i) => i.kind !== "notice").length;
        const held = await this.held.count();
        const leases = (f as LeasesFrame).leases.filter((l) => l.holder === this.address).length;
        const c = { unread, held, leases };
        await this.notice(this.address, this.resumedFrom === undefined ? claimLine(this.address, c) : resumedLine(this.address, this.resumedFrom, c));
      })
      .catch((e: unknown) => {
        // The next `ready` tries again.
        this.claimTold = false;
        this.log(`wim: claim notice not written: ${(e as Error).message}`);
      });
  }

  /**
   * Retries parked messages after the frames already queued. Each parked message's own failure is
   * kept to it (retryParked); anything else is logged. Never left as a rejection on the inbound
   * queue, where it would be unhandled, or skip the next frame's handler.
   */
  private retryParkedLater(): void {
    this.inbound = this.inbound.then(() => this.retryParked()).catch((e: unknown) => this.log(`wim: parked: ${(e as Error).message}`));
  }

  /** Fetches roster pages from the newest verified one until `upto` (or the relay's newest). */
  private async walk(link: Link, upto: number): Promise<void> {
    while (this.roster.seq < upto) {
      const page = (await link.request({ t: "roster.get", from: this.roster.seq }, (f) => f.t === "roster" || errorFor("roster.get")(f), this.answerMs)) as RelayFrame;
      if (page.t !== "roster") {
        const what = "the relay would not serve the roster chain";
        const said = relayText((page as ErrorFrame).message);
        throw new WireError(`${what}: ${said}`, "roster", { what, said });
      }
      const result = await this.book.accept(page.chain);
      if (!result.ok) {
        await this.rosterRefused(result, link);
        throw new WireError(`the relay served a roster chain that does not verify (${result.reason})`, "roster");
      }
      // A page that moved nothing forward ends the walk, so a relay cannot keep it looping.
      if (!page.more || !result.advanced) break;
    }
  }

  private async forkFrom(other: Roster, link: Link): Promise<void> {
    await this.rosterRefused(await this.book.accept([other]), link);
  }

  /**
   * What a refused roster means for the person. A proved fork is told as one. A roster that does
   * not match this device's, or does not follow its newest one, comes from a branch that may have
   * left this device's further back: the relay is asked for the rosters before it, until the first
   * that differs proves the fork. A relay that serves none that does is told once per device.
   */
  async rosterRefused(result: AcceptResult, link: Link | undefined): Promise<void> {
    if (result.ok) return;
    let fork = result.fork;
    if (fork === undefined) {
      if (link === undefined || (result.reason !== "roster_mismatch" && result.reason !== "roster_wrong_prev")) return;
      // Once per connection: the pages of the search come here as pushes too, and each would start another.
      if (this.forkSearched === link) return;
      this.forkSearched = link;
      fork = await this.findFork(link);
    }
    if (fork !== undefined) return this.alertFork(fork.a, fork.b, link);
    // A push may have proved it meanwhile, and told it.
    if (this.book.fork !== undefined || !(await this.o.mesh.mismatchFirst(this.book.ref, this.now()))) return;
    const line = `the relay's rosters do not match the ones this device verified (its newest is seq ${this.roster.seq}), and what the relay serves does not show where they part. Roster changes from this relay are not accepted here. Compare \`wim status\` on this device with another device of the mesh, and check with the mesh's admins.`;
    this.log(`wim: ${line}`);
    await this.notice(this.address, line);
    await this.o.notifier?.notify("worldinmotion: the relay's device list does not match this device's; check the mesh");
  }

  /** The connection on which this session last looked for a fork (rosterRefused). */
  private forkSearched: Link | undefined;

  /** Reads the relay's rosters from ever further below this device's newest one, until one proves a fork (undefined: none does). */
  private async findFork(link: Link): Promise<{ a: Roster; b: Roster } | undefined> {
    const top = this.roster.seq;
    for (let back = 0; ; back = back * 2 + 1) {
      const from = Math.max(1, top - back);
      // From a roster both have, the pages up to this device's newest hold the first that differs.
      for (let at = from; ; ) {
        const page = await link.request({ t: "roster.get", from: at }, (f) => f.t === "roster" || errorFor("roster.get")(f), this.answerMs).catch(() => undefined);
        if (page === undefined) return undefined;
        // It may hold none this new.
        if (page.t !== "roster") break;
        const result = await this.book.accept(page.chain);
        if (!result.ok && result.fork !== undefined) return result.fork;
        const last = page.chain.at(-1)!.seq;
        // Every page reaches further, so a relay cannot keep this going.
        if (!result.ok || last <= at || last >= top) break;
        at = last;
      }
      if (from === 1) return undefined;
    }
  }

  private async alertFork(a: Roster, b: Roster, link: Link | undefined): Promise<void> {
    this.config = await this.o.mesh.loadConfig();
    try {
      link?.send({ t: "roster.fork", a, b });
    } catch {
      // Evidence is a courtesy to the relay; the person is told either way.
    }
    const line = `the mesh roster forked at seq ${a.seq}: two different valid rosters exist. No more roster changes are accepted, and messages from devices added after the fork are dropped. Check with the mesh's admins.`;
    this.log(`wim: ${line}`);
    await this.notice(this.address, line);
    await this.o.notifier?.notify("worldinmotion: the mesh roster forked; check the mesh");
  }

  private onFrame(f: RelayFrame): void {
    // A delivery (the frames with a cursor), not acked, so still the relay's (stop).
    if (this.deaf && "cursor" in f) {
      this.heldLink = this.link;
      return;
    }
    switch (f.t) {
      case "deliver": {
        // The connection it came on: only that one acks it (see ack).
        const via = this.link;
        this.inbound = this.inbound.then(() => this.handleDeliver(f.cursor, f.msg, via)).catch((e: unknown) => this.inboundFailed(e, f.msg.id, via));
        return;
      }
      case "roster":
        this.inbound = this.inbound.then(() => this.onRosterPush(f.chain)).catch((e: unknown) => this.log(`wim: roster: ${(e as Error).message}`));
        return;
      case "peers":
        this.peers.clear();
        for (const p of f.peers) this.peers.set(p.address, p);
        this.rowsFrom(f.peers);
        this.emit("peers");
        return;
      case "peer":
        if (f.peer.address !== this.address) this.peers.set(f.peer.address, f.peer);
        this.rowChanged(f.peer);
        this.emit("peers");
        return;
      case "receipt":
        this.onReceipt(f);
        return;
      case "notice":
        // On the inbound queue, which `settled` and `stop` wait for: the relay deleted the notice
        // when it sent it, so a one-shot command must not end before it is spooled. One at a time,
        // so a burst of notices runs one history scan after another, never all at once.
        if (f.kind === "expired") this.inbound = this.inbound.then(() => this.expiredNotice(f)).catch((e: unknown) => this.log(`wim: notice: ${(e as Error).message}`));
        else void this.idleNotice(f.of, knownIdleWhy(f.why)).catch((e: unknown) => this.log(`wim: notice: ${(e as Error).message}`));
        return;
      case "error":
        // The relay did not keep that card, and no request waits for this: it is owed again, also with
        // nothing new to say. When it was sent still counts, so it goes within the limit of one a minute.
        if (f.ref === "card.set") this.myCard = undefined;
        // Other refusals go to the request that waits for them; one for an arm has no waiter.
        // On the inbound queue, so two refusals never both place themselves on the one arm in flight.
        if (f.ref === "notify_idle") this.inbound = this.inbound.then(() => this.armRefused(f)).catch((e: unknown) => this.log(`wim: watches: ${(e as Error).message}`));
        return;
      case "join.request":
        // `wim invite` decides these as they come; every session of an admin device also keeps
        // one that passes the checks for `wim devices admit`.
        this.emit("join", f.join);
        this.takeJoin(f.join);
        return;
      // Cards (SPEC section 17) only annotate peer rows: never spooled, never a wake.
      case "cards": {
        for (const c of f.cards) this.takeCard(c);
        // Peers' prekeys from this page are known now (sends wait for the first page).
        this.gotCards();
        // Pages are in sid order; the next one starts after the last card of this one.
        const last = f.cards.at(-1);
        if (f.more && last !== undefined) this.sendIfOpen({ t: "cards.get", after: last.from.sid });
        else this.gotAllCards();
        return;
      }
      case "card":
        this.takeCard(f.msg);
        return;
      case "lease":
        // The relay tells a holder when its lease expires (SPEC section 14), answered or not.
        if (f.status === "expired" && f.token !== undefined) void this.leaseLost(f.key, f.token, "expired").catch((e: unknown) => this.log(`wim: lease: ${(e as Error).message}`));
        return;
      case "ci.deliver": {
        const via = this.link;
        this.inbound = this.inbound.then(() => this.handleCiDeliver(f.cursor, f.msg, via)).catch((e: unknown) => this.inboundFailed(e, f.msg.id, via));
        return;
      }
    }
  }

  /**
   * Keeps a join request at once, beside the frames that came before it. One that is refused is checked
   * again after them: a roster among them can have freed its name. `settled` and `stop` wait for both.
   * An admission meanwhile checks it too (recheckJoins). One that could not be examined stays open.
   */
  private takeJoin(body: JoinBody): void {
    this.openJoins.set(body, { unread: false, last: false });
    this.joins = this.joins.then(() => this.forgetUnsaved()).then(() => this.lookAtJoin(body));
    const early = this.joins;
    this.inbound = this.inbound.then(() => early).then(() => {
      const open = this.openJoins.get(body);
      if (open === undefined) return undefined;
      open.last = true;
      return this.recheckJoins();
    });
  }

  /** One look at an open request: only a clear answer, kept or refused for good, closes it. */
  private async lookAtJoin(body: JoinBody): Promise<void> {
    const open = this.openJoins.get(body);
    if (open === undefined) return;
    // As it was when the look began: a later one goes by a newer roster.
    const { last } = open;
    const kept = await this.keepJoin(body).catch((e: unknown) => {
      this.log(`wim: join request not kept: ${(e as Error).message}`);
      return undefined;
    });
    open.unread = kept === undefined;
    if (kept === true || (kept === false && last)) this.openJoins.delete(body);
  }

  /** Forgets the requests that could not be saved whose invite is expired, used or gone, or whose device is in the mesh or was revoked. */
  private async forgetUnsaved(): Promise<void> {
    const invites = new Invites(this.o.mesh, this.o.env, this.now);
    for (const [key, row] of [...this.unsavedJoins]) {
      const known = this.roster.devices.some((d) => d.id === row.id) || this.roster.revoked.includes(row.id);
      if (known || row.exp <= this.now()) {
        this.unsavedJoins.delete(key);
        continue;
      }
      // An invite that cannot be read may still be open: the request stays.
      const used = await invites.get(row.invite).then((r) => r === undefined || r.used, () => false);
      if (used || row.exp <= this.now()) this.unsavedJoins.delete(key);
    }
  }

  /**
   * Looks again at the join requests with no clear answer yet, against the roster this session has by
   * now, and keeps those that pass. Resolves as joinsKept, which it is part of.
   */
  recheckJoins(): Promise<void> {
    this.joins = this.joins.then(async () => {
      await this.forgetUnsaved();
      for (const body of [...this.openJoins.keys()]) await this.lookAtJoin(body);
    });
    return this.joins;
  }

  /** The join requests that could not be examined at the last look: nobody knows yet what their invites say. */
  unreadJoins(): JoinBody[] {
    return [...this.openJoins].filter(([, open]) => open.unread).map(([body]) => body);
  }

  /**
   * Keeps a join request for the person (SPEC section 5): only one for an invite this device
   * issued that passes every check a person is not needed for. Its comparison code is not kept:
   * the person types it from the new device's screen. Resolves once it is saved, or in `unsavedJoins` when it
   * could not be, or false when it was refused. Rejects when it could not be examined.
   */
  private keepJoin(body: JoinBody): Promise<boolean> {
    // Chained rather than awaited, so each decision sits in a plain function (see publishCard).
    return screenJoin(new Invites(this.o.mesh, this.o.env, this.now), this.roster, body, this.now()).then((screened) => {
      if (screened.outcome !== "ok") return false;
      const { record, device } = screened;
      const key = `${record.id}.${device.id}`;
      return new PendingJoins(this.o.mesh, this.o.env).save(body, record.exp, this.now()).then(
        (fresh) => {
          this.unsavedJoins.delete(key);
          this.announceJoin(fresh, device.name);
          return true;
        },
        (e: unknown) => {
          this.unsavedJoins.set(key, { name: device.name, id: device.id, invite: record.id, at: this.now(), exp: record.exp, own: ownInvite(record), body });
          this.log(`wim: join request not kept: ${(e as Error).message}`);
          return true;
        },
      );
    });
  }

  /** Tells the person about a join request kept for the first time; one kept before is not news. Its command can take a while: only `stop` waits for it. */
  private announceJoin(fresh: boolean, name: string): void {
    const notifier = this.o.notifier;
    if (!fresh || notifier === undefined) return;
    const told = notifier.notify(`worldinmotion: a device named ${name} asks to join the mesh (wim devices pending)`).catch((e: unknown) => this.log(`wim: join request not announced: ${(e as Error).message}`));
    this.announcing = Promise.all([this.announcing, told]).then(ignore);
  }

  /** Takes a prekey from a card or message header: known at once, written for siblings in the background. */
  private learn(pk: unknown): void {
    // Once stopping, none starts: the stop may already be past its wait for `learning`, and the
    // record is a cache the next connection's cards page fills again.
    if (this.stopped) return;
    const stored = this.peerKeys.offer(pk, this.roster).then(
      () => {
        for (const check of this.prekeyWaits) check();
      },
      (e: unknown) => this.log(`wim: prekey not stored: ${(e as Error).message}`),
    );
    // Tracked so stop waits for it: an untracked write into the mesh directory once raced
    // `wim mesh delete` removing that directory (ENOTEMPTY, #231).
    this.learning = Promise.all([this.learning, stored]).then(() => undefined);
  }

  /**
   * A card's header carries its device's prekey, known at once; its labels annotate the session's
   * peer row once it is opened, in the order cards came.
   */
  private takeCard(frame: SendFrame): void {
    this.learn(frame.pk);
    const link = this.link;
    this.cardsOpened = this.cardsOpened
      .then(() => this.openFresh(frame, true))
      .then((opened) => this.annotate(opened, frame, link))
      .catch((e: unknown) => this.notOpened("peer card not read", e));
  }

  private annotate(opened: Result<Plaintext>, frame: SendFrame, link: Link | undefined): void {
    if (!opened.ok) return this.shut(opened.reason, frame);
    if (opened.value.kind !== "card") return;
    // A card belongs to its sending session: device id and sid, never the relay's name label.
    const from = opened.value.from;
    const key = `${from.device}/${from.sid}`;
    // Kept apart from the labels: a card with only a `poll` or a `client` still names nothing (isStalePeer).
    const { poll, client, work, ...labels } = opened.value.card;
    this.cardTimes.set(key, frame.at);
    if (work === undefined) this.works.delete(key);
    else this.works.set(key, { ...work, at: frame.at, ...(labels.title === undefined ? {} : { title: labels.title }) });
    if (client === undefined) this.clients.delete(key);
    else this.clients.set(key, client);
    if (poll === undefined) this.polls.delete(key);
    else this.polls.set(key, poll);
    // A card with no labels only carried its prekey (cards off, or no working directory).
    if (Object.keys(labels).length === 0) this.cards.delete(key);
    else this.cards.set(key, labels);
    if (key === `${this.device.id}/${this.state.sid}`) {
      const keyed = Object.entries(frame.boxes).filter(([, box]) => "s" in box).map(([id]) => id);
      this.echoed = { link, card: opened.value.card, pk: frame.pk?.id, keyed: new Set(keyed), audience: audienceOf(Object.keys(frame.boxes)) };
    }
    this.emit("peers");
  }

  /**
   * A card this device cannot open: its session shares nothing with this device any more, so what an
   * older card said of it goes. Only for the reasons that come after the signature was verified
   * (openMessage), so no one but its own device can have a session's labels dropped.
   */
  private shut(reason: string, frame: SendFrame): void {
    const key = `${frame.from.device}/${frame.from.sid}`;
    if (!SHUT.has(reason) || frame.at < (this.cardTimes.get(key) ?? 0)) return;
    this.cardTimes.set(key, frame.at);
    for (const kept of [this.cards, this.polls, this.clients, this.works]) kept.delete(key);
    this.emit("peers");
  }

  private async onRosterPush(chain: Roster[]): Promise<void> {
    const result = await this.book.accept(chain);
    if (!result.ok && result.reason === "gap" && this.link !== undefined) await this.walk(this.link, chain.at(-1)!.seq);
    else await this.rosterRefused(result, this.link);
    if (this.roster.revoked.includes(this.device.id)) this.emit("fatal", "this device was revoked from the mesh");
    // Every page comes here too, also one that was asked for. With nothing newer in it all were looked at already,
    // and looking again would ask for the next page, without end. What waits for more than a roster has its own retries.
    if (this.parkedSeen !== this.roster.seq) await this.retryParked();
  }

  // ---- receiving ----

  private receiver(msg: SendFrame) {
    return {
      deviceId: this.device.id,
      keyring: this.prekeys.opener(),
      address: this.addressFor(msg),
      sid: this.state.sid,
      rooms: this.state.rooms,
    };
  }

  private async open(msg: SendFrame, history = false) {
    // A device that refuses v0.1 boxes drops them as `legacy_box`, the reason 1.0 gives (SPEC section 6b).
    const legacy = !(await this.refusesLegacy());
    return openMessageWith(msg, { roster: this.roster, me: this.receiver(msg), now: this.now(), history, legacy });
  }

  /** Whether this device refuses v0.1 boxes now (`wim legacy-boxes`): read each time, so a change reaches a running session. */
  private async refusesLegacy(): Promise<boolean> {
    return this.o.legacyBoxesPath === undefined ? true : (await refusesLegacy(this.o.legacyBoxesPath)).refuse;
  }

  /**
   * Opens a frame; a box for a prekey this session has not read yet is tried again after a reload.
   * Rejects when the device's keyring cannot answer (the signer is locked or stopped) or the prekeys
   * cannot be read: the frame is then not acknowledged, and the relay delivers it again.
   */
  private async openFresh(msg: SendFrame, history = false) {
    return this.retryOpen(await this.open(msg, history), msg, history);
  }

  /**
   * Tried again after reading the device's prekeys afresh: a box for a prekey a sibling session
   * made since (`key_expired`), or one whose sealed secret this session holds from before the key
   * file was decrypted and encrypted again, under a new data key (`decrypt_failed`).
   */
  private retryOpen(first: Awaited<ReturnType<MeshSession["open"]>>, msg: SendFrame, history: boolean) {
    if (first.ok || (first.reason !== "key_expired" && first.reason !== "decrypt_failed")) return Promise.resolve(first);
    return this.prekeys.reload(true).then(() => this.open(msg, history));
  }

  /** Sends a frame if connected; while offline it is dropped (acks and receipts are not resent). */
  private sendIfOpen(frame: object): boolean {
    const link = this.link;
    if (link === undefined || !link.isOpen) return false;
    link.send(frame);
    return true;
  }

  /**
   * A delivered frame that could not be handled is not acknowledged. When the device's signer
   * could not answer (locked, stopped, slow), nothing more is acknowledged on this connection and
   * it is dropped: acks are cumulative, so acking a later frame would tell the relay this one was
   * taken. The next connection authenticates only once the signer answers, and the relay then
   * delivers everything after the last ack again.
   */
  /** How many times this frame has failed for a reason of its own, this one included (the last 64 frames are remembered). */
  private failedAgain(id: string): number {
    const n = (this.failures.get(id) ?? 0) + 1;
    this.failures.delete(id);
    this.failures.set(id, n);
    if (this.failures.size > 64) this.failures.delete(this.failures.keys().next().value!);
    return n;
  }

  /**
   * Logs why something sealed was not opened: `what`, and the cause. That this session must be restarted
   * to use the signer is one fact, whatever could not be opened, and every card and message
   * of every connection would say it: it is said once, for all of them, and to the person too.
   */
  private notOpened(what: string, error: unknown): void {
    const why = (error as Error).message;
    if (!(error instanceof NeedsSigner)) return this.log(`wim: ${what}: ${why}`);
    if (this.toldRestart) return;
    this.toldRestart = true;
    this.log(`wim: ${why}`);
    // Also where the person looks: the plugin shows it, `wim watch` prints it.
    this.noticeLater(this.address, why, true);
  }

  /** `via`: the connection the frame came on, which may have dropped meanwhile: what came behind the frame came on it too. */
  private inboundFailed(error: unknown, id?: string, via: Link | undefined = this.link): void {
    // The key file was encrypted under this session: no reconnect helps (this process will never
    // open it), so nothing more is acked on this connection and the person is told once to restart.
    if (error instanceof NeedsSigner) {
      this.heldLink = via;
      this.notOpened("inbound", error);
      return;
    }
    this.log(`wim: inbound: ${(error as Error).message}`);
    // When the signer could not answer, or what answers is not the signer, nothing more is acked
    // on this connection and it goes now: the next one authenticates only once the real signer
    // answers, and the relay delivers this frame again then. Never given up on.
    if (error instanceof SignerError && (error.transient || error.code === "mismatch")) {
      this.heldLink = via;
      this.link?.close(CLOSE.bye, "the device's signer did not answer");
      return;
    }
    // A frame that fails for a reason of its own (a signer's `refused` or `bad_request`, a bad
    // file) the third time it comes is let go: logged, not held, so the next ack passes it. A
    // local fault (a full disk, an I/O error, a permission) is the machine's, not the frame's:
    // never counted, retried until it clears.
    if (id !== undefined && !localFault(error) && this.failedAgain(id) >= FRAME_ATTEMPTS) {
      this.log(`wim: inbound: giving up on message ${id} after ${FRAME_ATTEMPTS} attempts; it will not be delivered`);
      return;
    }
    // Otherwise nothing more is acked on this connection (a later ack would take this frame with
    // it), and the connection is dropped after a backoff, so the relay delivers it again.
    this.heldLink = via;
    this.retryLater();
  }

  /**
   * Drops the connection a frame is held on after the current backoff (1 s, doubling to 5 min, back to 1 s once a
   * frame is acked), so a held frame is delivered again without waiting for a reconnect.
   */
  private retryLater(): void {
    if (this.retryTimer !== undefined) return;
    const delay = this.retryDelay;
    this.retryDelay = Math.min(RETRY_MAX_MS, delay * 2);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      this.heldLink?.close(CLOSE.bye, "trying a message that could not be handled again");
    }, delay);
    this.retryTimer.unref();
  }

  /**
   * Acks a frame on the connection it came on, `via`. Acks are cumulative, so a frame from an
   * earlier connection, handled after a reconnect, is not acked on the new one (it could ack past
   * a frame that failed); the relay delivers it again there, and dedupe drops the copy. Nothing
   * is acked on a connection on which a frame waits for the signer (inboundFailed).
   */
  private ack(cursor: number, via: Link | undefined): void {
    if (via !== this.link || via === this.heldLink) return;
    // The relay redelivers anything not acked, and dedupe drops the copy.
    if (!this.sendIfOpen({ t: "ack", cursor })) return;
    this.state = { ...this.state, cursor: Math.max(this.state.cursor, cursor) };
    this.retryDelay = RETRY_FIRST_MS;
  }

  /** Whether it went: while offline a receipt is dropped. */
  private receipt(id: string, status: "delivered" | "held" | "refused"): boolean {
    return this.sendIfOpen({ t: "receipt", id, to: this.address, status });
  }

  /** Whether this device's sessions send read receipts (`read_receipts` in mesh.json, on unless false). */
  get sendsReads(): boolean {
    return this.config.read_receipts !== false;
  }

  /**
   * The agent was shown these items' text: an `inbox` or `wait` result (with or without `peek`),
   * or a turn the plugin handed them into (its `<id>.read` marks). Only a direct item gets a `read`
   * receipt, once, after its `delivered`. A person's `wim inbox` is not a read and never calls this.
   */
  readByAgent(ids: readonly string[]): void {
    if (!this.sendsReads) return;
    for (const id of ids) remember(this.readWanted, id);
    this.flushReads();
  }

  /**
   * The plugin marks every item it hands into a turn. A relayed or quiet one this session holds, in
   * the spool or already in the box, is read: `inbox` does not return it again (#375). A direct one
   * (its `delivered` sent, or its file still in the spool, whether or not the cursor has passed it)
   * gets a read receipt. Marks for anything else are dropped, so a stream of room or `*` items, or
   * marks for ids it never had, cannot push a direct one out of the bounded wait. A marked item
   * that may be in a file that cannot be read is taken as one that informs, once. Returns the marks
   * of such items, which stay: until the item is read or no file is unreadable any more, and for
   * READ_MARK_KEEP_MS at most, since the item may be gone and the file another one.
   */
  private async noteShown(ids: readonly string[]): Promise<ReadonlySet<string>> {
    const { items: spooled, unreadable } = await this.spool.onDiskNow();
    let unread = unreadable !== undefined;
    const handed = [...spooled, ...(await this.spool.relayed(() => void (unread = true)))].filter((i) => ids.includes(i.id));
    const missing = unread ? ids.filter((id) => !handed.some((i) => i.id === id)) : [];
    await this.informed(this.firstUnread(missing) ? undefined : handed);
    const shown = handed.filter(keptInBox).map((i) => i.id);
    for (const id of shown) this.readRelayed.add(id);
    this.shownRelayed = [...this.shownRelayed, ...shown];
    this.readByAgent(ids.filter((id) => this.readable.has(id) || spooled.some((i) => i.id === id && i.direct === true)));
    // One in `readable` was read by the sweep that delivered it.
    return new Set(missing.filter((id) => !this.readable.has(id) && this.steady() - this.unreadMarks.get(id)! < READ_MARK_KEEP_MS));
  }

  /** The read marks whose item could not be looked at, and when that was first so (by `steady`). */
  private readonly unreadMarks = new Map<string, number>();
  /** Milliseconds this process has run: setting the computer's clock does not move it. */
  private readonly steady: () => number = () => performance.now();

  /** Notes these marks as such; whether any was not one before, so that each opens the `derived` window once. */
  private firstUnread(ids: readonly string[]): boolean {
    const added = ids.filter((id) => !this.unreadMarks.has(id));
    for (const id of added) this.unreadMarks.set(id, this.steady());
    return added.length > 0;
  }

  /**
   * Sends `read` for each item that is both wanted and readable, on a link whose relay lists the
   * feature. Each id sent is dropped from both sets, so a read goes at most once. Until such a link
   * is open (none open, its `ready` not yet handled, or a relay that does not list `read`) they
   * wait, bounded by READ_IDS_MAX, and go on the first link that takes them.
   */
  private flushReads(link = this.link): void {
    // Opted out since they were wanted (mesh.json is read again): they wait, unsent.
    if (link === undefined || !link.isOpen || link !== this.readLink || !this.sendsReads) return;
    for (const id of [...this.readWanted]) {
      if (!this.readable.has(id)) continue;
      this.readWanted.delete(id);
      this.readable.delete(id);
      link.send({ t: "receipt", id, to: this.address, status: "read" });
    }
  }

  private async handleDeliver(cursor: number, msg: SendFrame, via: Link | undefined): Promise<void> {
    // A preceding delivery needs redelivery. Nothing later on this
    // connection may advance the sender's recorded sequence past it.
    if (via !== undefined && via === this.heldLink) return;
    await this.check(msg);
    this.ack(cursor, via);
    await this.save({});
  }

  /** Runs a frame through the receiving checks on the inbound queue, one frame at a time. */
  receive(msg: SendFrame): Promise<"accepted" | "dropped" | "behind"> {
    const run = this.inbound.then(() => this.check(msg));
    this.inbound = run.then(() => undefined, () => undefined);
    return run;
  }

  /** The receiving checks of SPEC section 6, in order, then policy, the breaker and the spool. */
  /** `under`: a parked message, and the roster (its seq) that retryParked looks at all of them under. */
  private async check(msg: SendFrame, under?: number): Promise<"accepted" | "dropped" | "behind"> {
    const parked = under !== undefined;
    let r: Awaited<ReturnType<MeshSession["openFresh"]>>;
    let asked = false;
    for (let looks = 1; ; looks++) {
      if (!parked) await this.parkedFirst();
      r = await this.openFresh(msg);
      if (!r.ok && r.reason === "not_addressed" && (await this.inRoomAfterAll(msg.to))) r = await this.openFresh(msg);
      if (!parked && !asked && !r.ok && r.reason === "roster_behind") {
        asked = true;
        await this.fetchRoster(msg.roster.seq);
      }
      // Judged only under the roster that all before it were looked at under: when that moved on, they go first.
      if (this.roster.seq === (under ?? this.parkedSeen)) break;
      if (parked) return "behind";
      if (looks === ROSTER_LOOKS) throw rosterMoves();
    }
    if (!r.ok && r.reason === "roster_behind") {
      // Held until the chain can be verified: parked on disk, retried when the roster moves.
      if (parked) this.parkedWants = Math.max(this.parkedWants, msg.roster.seq);
      else await this.park(msg);
      return "behind";
    }
    if (!r.ok) {
      if (r.reason === "roster_fork" && this.link !== undefined) await this.probeFork(this.link, msg.roster.seq);
      if (r.reason === "key_expired") await this.unreadableFrom(msg);
      if (r.reason === "legacy_box") await this.legacyFrom(msg);
      this.log(`wim: dropped ${msg.id}: ${r.reason}`);
      return "dropped";
    }
    this.learn(msg.pk);
    const refused = this.senderRefused(msg);
    if (refused !== undefined) {
      this.log(`wim: dropped ${msg.id}: its sender ${refused}`);
      return "dropped";
    }
    const p = r.value;
    // A card is never a message: it comes only in card frames, so one delivered is dropped.
    if (p.kind === "card") return "dropped";
    // Keyed by this session's id, never its address: the relay assigns the name (SPEC section 6, dedupe).
    const replay = this.replayKey;
    if (await this.seen.has(p.id, replay, this.now())) return "dropped";
    if (!(await this.seqs.isNew(replay, msg.from.device, msg.from.sid, msg.seq))) return "dropped";
    // Another session of this device may have taken it before: the relay says which one has a name.
    // By the address it was sent to, also one this session gave up since: another may have that now.
    const address = this.addressFor(p);
    if (p.to.includes(address)) {
      if (!(await this.seen.claimAddressed(p.id, address, replay, dedupeExpiry(p.at), this.now()))) {
        this.log(`wim: dropped ${msg.id}: another session of this device took it as ${address}`);
        return "dropped";
      }
    } else if (this.beganAfter(p.at)) {
      this.log(`wim: dropped ${msg.id}: it was sent to a room or to everyone before this session began`);
      return "dropped";
    }
    // The verified frame rides along to in-process consumers that asked for it (`withFrame`),
    // in memory only, for as long as this item is being accepted.
    if (this.o.withFrame === true) this.frames.set(p.id, msg);
    try {
      await this.accept(p);
    } finally {
      this.frames.delete(p.id);
    }
    await this.seen.add(p.id, replay, dedupeExpiry(p.at), this.now());
    await this.seqs.record(replay, msg.from.device, msg.from.sid, msg.seq, this.now());
    return "accepted";
  }

  /** Why nothing from the sender of an opened frame is shown, live or from history; undefined when it may be. */
  private senderRefused(msg: SendFrame): string | undefined {
    const fork = this.book.fork;
    if (fork !== undefined && !fork.base.includes(msg.from.device)) return "was added after the roster fork";
    // A device whose key is a published test-vector key is not believed (SPEC section 16): its secret is public.
    const sender = this.roster.devices.find((d) => d.id === msg.from.device);
    return sender !== undefined && [sender.sign, sender.box].some(isVectorKey) ? "holds a published test-vector key" : undefined;
  }

  /**
   * Whether this session began (its id says when) too long after `at` for the relay to have had it
   * then. Never when the id's time is still to come: the clock has been set back since.
   */
  private beganAfter(at: number): boolean {
    const began = ulidTime(this.state.sid);
    return began <= this.now() && at < began - BEFORE_SESSION_MS;
  }

  /**
   * Parks a message behind a roster this device has not verified yet. At most PARKED_MAX wait in
   * the mesh on this device, counted across all of its sessions (SPEC section 6, step 2): a flood
   * from a relay withholding rosters drops the oldest, wherever it waits, rather than 64 per
   * session. Under the mesh's parking lock, so sibling sessions parking at once keep the bound.
   */
  private async park(msg: SendFrame): Promise<void> {
    const mesh = this.o.mesh;
    await withLock(join(mesh.dir, "behind.lock"), async () => {
      // Each as its file name, then NUL, then its directory: no file name holds a NUL.
      const waiting: string[] = [];
      for (const sid of await listSessions(mesh)) {
        const files = new SessionFiles(mesh, sid, this.o.env);
        const dir = files.behindDir;
        // An ended session is a tombstone nothing resumes (SessionState.ended): what it parked will
        // never be retried, so it is deleted here rather than kept against the bound.
        const ended = sid !== this.state.sid && (await files.load())?.ended === true;
        for (const name of await listDir(dir)) {
          // A file Windows reports busy (another session retrying it, a scanner) is left for a later park.
          if (ended) await tryRemove(join(dir, name), this.o.env);
          else waiting.push(`${name}\0${dir}`);
        }
      }
      // Oldest first: a parked file is named by its message id, a ULID, which sorts by time.
      waiting.sort();
      for (const w of waiting.slice(0, Math.max(0, waiting.length - (PARKED_MAX - 1)))) {
        const cut = w.indexOf("\0");
        // Busy on Windows: left, so the bound is over by that one until a later park removes it.
        await tryRemove(join(w.slice(cut + 1), w.slice(0, cut)), this.o.env);
      }
      await writeJson(join(this.files.behindDir, `${msg.id}.json`), msg, this.o.env);
    }, this.o.env);
  }

  /**
   * A live message sealed to a prekey this device no longer holds (SPEC section 6b): deleted on
   * schedule, or lost with the prekey file. The relay offers no way to tell the sender, so the
   * session is told, once per sender device, and the message is dropped like any unreadable one.
   */
  private async unreadableFrom(msg: SendFrame): Promise<void> {
    if (this.unreadable.has(msg.from.device)) return;
    this.unreadable.add(msg.from.device);
    // Its signature verified before decryption was tried, so the sender is in the roster.
    const name = this.roster.devices.find((d) => d.id === msg.from.device)!.name;
    await this.notice(
      `${msg.from.session}@${name}`,
      `A message from ${msg.from.session}@${name} could not be read: it was sealed to a prekey this device no longer holds (deleted 72 hours after it expired, or lost with this device's prekey file). Ask the sender to send it again.`,
    );
  }

  /**
   * A message dropped for its v0.1 box, on a device that refuses them (SPEC section 6b): the
   * session is told once per sender device, naming the first address seen, with no text (none was
   * opened), and the device's count, which `wim status` shows, goes up by one. Keyed by the
   * verified device, not the address: the session name is the sender's to choose, so one device
   * could otherwise get a notice per name.
   */
  private async legacyFrom(msg: SendFrame): Promise<void> {
    if (!this.legacyTold.has(msg.from.device)) {
      this.legacyTold.add(msg.from.device);
      // Its signature verified before the box was looked at, so the sender is in the roster.
      const address = `${msg.from.session}@${this.roster.devices.find((d) => d.id === msg.from.device)!.name}`;
      await this.notice(address, droppedNotice(address));
    }
    // The count lives beside the setting's file; a session given none (a library caller) has no
    // state directory to count in, and refuses all the same.
    if (this.o.legacyBoxesPath !== undefined) await countDropped(droppedPath(this.o.legacyBoxesPath), this.o.env);
  }

  /** A message whose roster ref has our seq but another hash: ask the relay which roster it holds. */
  private async probeFork(link: Link, seq: number): Promise<void> {
    const page = await link.request({ t: "roster.get", from: seq }, (f) => f.t === "roster" || errorFor("roster.get")(f), this.answerMs).catch(() => undefined);
    if (page?.t === "roster") await this.forkFrom(page.chain[0]!, link);
  }

  /** Parked files that cannot be read now. */
  private readonly parkedFailedReads = new FailedReads();
  /** What was last logged of a parked message that failed: said once, not at each retry. */
  private parkedSaid = "";
  /** The fault of this computer that ended the last retry of the parked messages before its end, if one did. */
  private parkedStuck: unknown;
  /** The roster (its seq) under which every parked message was looked at; undefined from the start of a retry until it came to its end. */
  private parkedSeen: number | undefined;
  /** The newest roster (its seq) a parked message waits for, as the present look found. */
  private parkedWants = 0;

  /**
   * The one rule for a new message: it is checked only once every parked one was looked at under the
   * roster of now, whatever ended the last retry or brought that roster. Accepted before, it would have
   * its sender's parked ones refused later, for a seq that is not new. So while a fault keeps one of them
   * from being looked at, a new message meets the same fault: not acknowledged, and delivered again.
   */
  private async parkedFirst(): Promise<void> {
    if (this.parkedSeen === this.roster.seq) return;
    await this.retryParked();
    if (this.parkedStuck !== undefined) throw this.parkedStuck;
  }

  /** `walk` for a message that names a newer roster; a relay that does not serve it is logged, and the message waits. */
  private async fetchRoster(upto: number): Promise<void> {
    if (this.link !== undefined) await this.walk(this.link, upto).catch((e: unknown) => this.log(`wim: ${(e as Error).message}`));
  }

  /**
   * Looks at all parked messages (lookAtParked), each time under one roster. When that moves on, by what
   * is fetched for them here or from elsewhere, it starts again from the oldest: judged under a newer one,
   * a later message would be taken past an earlier one that the older roster could not open. The relay is
   * asked once a look, for all of them, and only while that brings a newer roster, a few times at most.
   */
  private async retryParked(): Promise<void> {
    this.parkedSeen = undefined;
    for (let looks = 1; ; looks++) {
      const seq = this.roster.seq;
      if (!(await this.lookAtParked(seq))) return;
      if (this.roster.seq === seq && this.parkedWants > seq && looks < ROSTER_LOOKS) await this.fetchRoster(this.parkedWants);
      if (this.roster.seq === seq) return void (this.parkedSeen = seq);
      if (looks === ROSTER_LOOKS) return void (this.parkedStuck = rosterMoves());
    }
  }

  /**
   * Checks parked messages again, oldest first and each sender session's in the order of their seq, under the roster `seq`; false when a fault ended it. It
   * ends early when that roster is no longer the newest. One that fails stays parked for the next retry (each
   * ready and each roster change). A failure of its own (a signer's refusal) ends there; a local fault
   * (a full disk, a read error, a locked signer) ends the retry, since those after it would be taken past it. A file
   * whose reads fail holds them back for 10 minutes at most (FailedReads). After that it stays, but
   * once a later message of its sender is taken it is refused, should it ever be read: a lost message.
   */
  private async lookAtParked(seq: number): Promise<boolean> {
    const dir = this.files.behindDir;
    this.parkedStuck = undefined;
    this.parkedWants = 0;
    let names: string[] = [];
    try {
      names = (await listDir(dir)).sort();
      this.parkedFailedReads.worked(dir);
    } catch (error) {
      // What waits in there is not known, so it holds back as one of them that cannot be read does.
      const how = this.parkedFailedReads.failed(dir);
      if (how === "waits") {
        this.parkedFailed("messages", error);
        this.parkedStuck = error;
        return false;
      }
      if (how === "gives_up") this.log(`wim: gave up on the messages that wait for a roster: their folder could not be read for 10 minutes, and newer messages are taken without them: ${dir} (${(error as Error).message})`);
    }
    // All are read before one is checked: park keeps them to PARKED_MAX.
    const rows: ParkedRow[] = [];
    let waits: { name: string; error: unknown } | undefined;
    for (const name of names) {
      const path = join(dir, name);
      try {
        rows.push({ name, path, msg: (await readUndamaged(path)) as SendFrame | undefined });
        this.parkedFailedReads.worked(path);
      } catch (error) {
        const how = this.parkedFailedReads.failed(path);
        // The others are read all the same, so that the 10 minutes of several run together.
        if (how === "waits") waits ??= { name, error };
        if (how === "gives_up") this.log(`wim: gave up on a message that waits for a roster: its file could not be read for 10 minutes, and newer messages are taken without it: ${path} (${(error as Error).message})`);
      }
    }
    if (waits !== undefined) {
      // Whose it is and which number it has is not known, so it may come before any of the others.
      this.parkedFailed(`message ${waits.name}`, waits.error);
      this.parkedStuck = waits.error;
      return false;
    }
    for (const { name, path, msg } of inSentOrder(rows)) {
      const outcome = msg === undefined ? "dropped" : await this.check(msg, seq).catch((e: unknown) => this.parkedFailed(`message ${name}`, e));
      // Anything that is this computer's fault holds back what comes after it, as above.
      if (this.parkedStuck !== undefined) return false;
      // Checked again on a later retry if it cannot be removed yet; a repeat is dropped as seen.
      if (outcome !== "behind") {
        await tryRemove(path, this.o.env).catch((e: unknown) => this.log(`wim: parked message ${name} is done with and could not be removed: ${(e as Error).message}`));
      }
      if (this.roster.seq !== seq) return true;
    }
    this.parkedSaid = "";
    return true;
  }

  /** A parked message that could not be checked now: logged, and left parked ("behind") for the next retry. */
  private parkedFailed(what: string, error: unknown): "behind" {
    const said = `${what} ${(error as Error).message}`;
    if (said !== this.parkedSaid) this.notOpened(`parked ${what} kept for the next retry`, error);
    this.parkedSaid = said;
    if (localFault(error) || (error instanceof SignerError && error.transient)) this.parkedStuck = error;
    return "behind";
  }

  // ---- CI notices (SPEC section 18) ----

  /** Every CI rule on disk, honoured or not, for grouping held notices into sets (none when the file is missing or damaged). */
  async ciRules(): Promise<CiRule[]> {
    return allRules(await readCiRulesFile(this.o.mesh.ciRulesPath).catch(() => undefined));
  }

  /**
   * The person's CI rules this session honours: undefined with no rules file; none when the file
   * is damaged (logged once until it reads again). With the keys in the signer, only the rules the
   * person approved there, under a good signature (cirules.ts honouredRules); why the others are
   * not honoured is logged once until it changes.
   */
  private ciRulesNow(): Promise<CiRule[] | undefined> {
    return readCiRulesFile(this.o.mesh.ciRulesPath).then(
      (file) => {
        this.ciDamaged = false;
        if (file === undefined) return undefined;
        const h = honouredRules(file, { signer: this.signed, signPub: this.device.keyring.signPub, device: this.device.id, mesh: this.config.mesh });
        const why = h.why === undefined ? undefined : `wim: ${h.unhonoured.length} CI ${h.unhonoured.length === 1 ? "rule is" : "rules are"} not honoured: ${h.why} (wim ci list)`;
        if (why !== undefined && why !== this.ciUnhonoured) this.log(why);
        this.ciUnhonoured = why;
        return h.honoured;
      },
      (e: unknown) => {
        if (!this.ciDamaged) this.log(`wim: ${(e as Error).message}; no CI notice is accepted until it is fixed`);
        this.ciDamaged = true;
        return [];
      },
    );
  }

  /** The last line logged about CI rules that are not honoured, so it is logged once until it changes. */
  private ciUnhonoured: string | undefined;

  /**
   * Tells the relay this device's rule tags (`ci.rules`), which also marks this session as taking
   * CI notices: after `ready`, and whenever the rules file changes. A device with no rules file
   * sends nothing; one whose rules are all removed (or whose file is damaged) sends none, so the
   * relay forgets the old tags.
   */
  private async sendCiRules(link: Link): Promise<void> {
    const rules = await this.ciRulesNow();
    if (rules === undefined && this.ciSent === undefined) return;
    const frame = rulesFrame(rules ?? [], this.config.mesh, this.device.id);
    const text = JSON.stringify(frame);
    if (text === this.ciSent) return;
    try {
      link.send(frame);
      this.ciSent = text;
    } catch (error) {
      this.log(`wim: CI rules not sent: ${(error as Error).message}`);
    }
  }

  /**
   * A notice is always acknowledged once handled: one whose provider's keys cannot be fetched now
   * is parked locally and checked again later, so it never holds the ack stream (which would keep
   * every later message, a real peer's included, queued at the relay).
   */
  private async handleCiDeliver(cursor: number, msg: CiNotice, via: Link | undefined): Promise<void> {
    if ((await this.checkCi(msg)) === "unreachable") await this.parkCi(msg);
    this.ack(cursor, via);
    await this.save({});
  }

  private async parkCi(msg: CiNotice): Promise<void> {
    let full = false;
    await this.ciParked.update((parked) => {
      full = parked.length >= CI_PARKED_MAX;
      return full ? parked : [...parked, msg];
    });
    if (full) {
      this.logCiDrop("parked_full", `wim: dropped CI notice ${msg.id}: its provider's keys could not be fetched, and ${CI_PARKED_MAX} notices already wait for them`);
      return;
    }
    this.ciParkedDue = this.now() + CI_PARKED_RETRY_MS;
    this.log(`wim: CI notice ${msg.id}: its provider's keys could not be fetched; it is kept and checked again later`);
  }

  /**
   * Checks parked notices again (housekeeping, once a minute): delivered, dropped, or kept while
   * the keys are still out of reach, until the notice is too old to be delivered at all.
   */
  private async retryCiParked(): Promise<void> {
    if (this.now() < this.ciParkedDue) return;
    this.ciParkedDue = this.now() + CI_PARKED_RETRY_MS;
    const parked = await this.ciParked.list();
    if (parked.length === 0) return;
    const kept: CiNotice[] = [];
    const settled = new Set(parked.map((n) => n.id));
    for (const n of parked) {
      if (this.now() - n.at > LIMITS.messageMaxAgeMs) this.log(`wim: dropped CI notice ${n.id}: its provider's keys could not be fetched before it was too old`);
      else if ((await this.checkCi(n)) === "unreachable") kept.push(n);
    }
    // Notices parked while these were checked stay parked.
    await this.ciParked.update((now) => [...kept, ...now.filter((n) => !settled.has(n.id))]);
  }

  /** Logs a CI drop while this minute's lines last; past them it is only counted, by reason. */
  private logCiDrop(reason: string, line: string): void {
    this.flushCiDrops();
    if (this.ciDrops.lines < CI_DROP_LINES) {
      this.ciDrops.lines += 1;
      this.log(line);
      return;
    }
    this.ciDrops.quiet.set(reason, (this.ciDrops.quiet.get(reason) ?? 0) + 1);
  }

  /** Once the minute is over (checked on each drop and in housekeeping): one line for the uncounted drops, and new lines. */
  private flushCiDrops(): void {
    const now = this.now();
    if (now - this.ciDrops.since < CI_DROP_WINDOW_MS) return;
    const quiet = [...this.ciDrops.quiet];
    if (quiet.length > 0) {
      const total = quiet.reduce((n, [, c]) => n + c, 0);
      this.log(`wim: dropped ${total} more CI notices without a line in the last minute (${quiet.map(([r, c]) => `${r}: ${c}`).join(", ")})`);
    }
    this.ciDrops = { since: now, lines: 0, quiet: new Map() };
  }

  /** Opens a notice's box; one for a prekey a sibling session made since is tried again after a reload. */
  private async openCi(req: OpenRequest): Promise<Opened> {
    const first = await this.prekeys.opener().open(req);
    if (first !== "key_expired" && first !== "decrypt_failed") return first;
    await this.prekeys.reload(true);
    return this.prekeys.opener().open(req);
  }

  /**
   * The receiving checks of SPEC section 18, then single use, the rule's hold, the CI breaker and
   * the spool. `unreachable` when the notice names a key of a provider whose keys could not be
   * fetched: no verdict yet.
   */
  private async checkCi(raw: CiNotice): Promise<"unreachable" | undefined> {
    const now = this.now();
    // A notice names the session without its device; one sent before a rename names the old name.
    const address = this.addressFor({ to: [`${raw.to}@${this.device.name}`], at: raw.at });
    const r = await checkCiNotice(raw, {
      me: { mesh: this.config.mesh, device: this.device.id, name: address.slice(0, address.indexOf("@")) },
      open: (req) => this.openCi(req),
      keys: this.ciKeys.lookup,
      rules: (await this.ciRulesNow()) ?? [],
      now,
    });
    if (!r.ok && r.reason === "unknown_key" && this.ciKeys.unreachable(CI_ISSUERS[raw.via])) return "unreachable";
    if (!r.ok) {
      this.logCiDrop(r.reason, `wim: dropped CI notice ${noticeId(raw)}: ${r.reason}`);
      return undefined;
    }
    const { notice, plaintext, claims, rule, pins } = r.value;
    // A token's id is single use on the whole device, a notice id per receiving session. Claimed
    // under the device-wide lock before the notice is delivered, so two sessions given one token
    // at once cannot both pass; a failure after the claim loses the notice, the safe side.
    const until = ciDedupeExpiry(notice.at, claims.exp);
    if (!(await this.seen.claim([[notice.id, this.replayKey], [jtiKey(claims), CI_SEEN]], until, now))) {
      this.logCiDrop("seen", `wim: dropped CI notice ${notice.id}: seen before`);
      return undefined;
    }
    await this.acceptCi(notice, plaintext.text, claims, rule, pins);
    return undefined;
  }

  /**
   * A notice that passed every check: relayed CI text, information only. Held for the person when
   * its rule has no ids yet (approving it pins them), when the rule holds every notice, or when it
   * trips the CI breaker; otherwise it waits in the inbox and never starts a turn. Once the breaker
   * paused its repository (or all CI), later notices are dropped, and a rule holds at most a few,
   * so no repository can fill the held list or raise notices without limit.
   */
  private async acceptCi(notice: CiNotice, text: string, claims: CiClaims, rule: CiRule, pins: CiPins | undefined): Promise<void> {
    const label = ciLabel(claims, rule);
    const from = ciFrom(label);
    const entry: HistoryEntry = { dir: "in", peer: from, id: notice.id, kind: "msg", at: notice.at, text, relayed: true, ci: label };
    const item: Omit<HeldItem, "reason"> = {
      id: notice.id,
      from,
      device: "",
      kind: "msg",
      at: notice.at,
      preview: preview(text),
      rendered: frameCiForAgent({ id: notice.id, at: notice.at, text, label }),
      entry,
      ci: { rule: rule.id, ...(pins === undefined ? {} : { pins }) },
    };
    // Counted before any hold, held or delivered alike. Only the notice that trips the breaker is
    // held (with the pause notices); while it stays paused the rest are dropped, logged once a pause.
    const bucket = ciBucket(claims);
    const admitted = this.ciBreaker.admit(bucket, text.length);
    if (!admitted.ok && !admitted.newly) {
      if (!this.ciPausedLogged.has(bucket)) {
        this.ciPausedLogged.add(bucket);
        this.log(`wim: dropped CI notice ${notice.id}: CI notices from ${from} are paused; later ones are dropped without a line until the hour rolls over`);
      }
      return;
    }
    const reason = admitted.ok ? "policy" : "breaker";
    if (admitted.ok && pins === undefined && rule.hold !== true) return this.release(item, undefined);
    const cap = pins !== undefined ? CI_HELD_UNPINNED : CI_HELD_PER_RULE;
    if ((await this.held.list()).filter((h) => h.ci?.rule === rule.id).length >= cap) {
      this.logCiDrop("held_full", `wim: dropped CI notice ${notice.id}: ${cap} notices under its rule already wait for the person (wim held list)`);
      return;
    }
    if (!admitted.ok) {
      this.ciPausedLogged.clear();
      this.emit("breaker", { peer: from, state: "tripped", reason: admitted.reason });
    }
    return this.hold({ ...item, reason }, admitted.ok ? undefined : ciPauseNotices(from, admitted.reason as "peer" | "total", item.id));
  }

  private fromAddress(p: Plaintext): string {
    const name = this.roster.devices.find((d) => d.id === p.from.device)!.name;
    return `${p.from.session}@${name}`;
  }

  private async accept(p: Exclude<Plaintext, { kind: "card" }>): Promise<void> {
    if (p.kind === "ping" || p.kind === "pong") return this.probe(p);
    if (p.kind === "pause") return this.pausedThere(p);
    if (p.kind === "permit") return this.permitted(p);
    const from = this.fromAddress(p);
    this.config = await this.o.mesh.loadConfig();
    const policy = policyFor(this.config, p.from.device, p.relayed === true);
    if (policy === "refuse") {
      this.receipt(p.id, "refused");
      return;
    }
    const unsolicited = await this.isUnsolicited(p);
    if (p.kind === "result" && !unsolicited) {
      await this.taskAnswered(p.reply_to).catch((error: unknown) => {
        if (localFault(error)) throw error;
      });
    }
    // Addressed by name, not only through a room or `*`: the one kind of item a `read` receipt is for.
    const direct = p.to.includes(this.addressFor(p));
    const entry: HistoryEntry = { ...entryOf(p, from), ...(unsolicited ? { unsolicited: true as const } : {}), ...(direct ? { direct: true as const } : {}) };
    if (p.kind === "task") await this.recordTask(p.id, from, p.at);
    const held: Omit<HeldItem, "reason"> = {
      id: p.id,
      from,
      device: p.from.device,
      kind: p.kind,
      at: p.at,
      preview: preview(entry.text === "" && p.kind === "file" ? `file ${p.file.name}` : entry.text),
      rendered: "",
      entry,
      ...(p.kind === "file" ? { fileInfo: p.file } : {}),
    };
    // A file from a sender that is not delivered is not even fetched until the person approves.
    // A session that keeps no text holds only the metadata for the person's decision: a file
    // without its key, since it is never fetched (#132).
    const reason = policy === "hold" ? "policy" : this.needsPerson(held) ? "assignment" : undefined;
    if (reason !== undefined) {
      // Read before the hold is written: the first mode may be reported meanwhile (asksKnown, queued behind this).
      const unknown = this.o.asks?.() === undefined;
      await this.hold(this.redacting ? { ...held, preview: REDACTED_TEXT, entry: this.stored(entry), ...keyless(p.kind === "file" ? p.file : undefined), reason } : { ...held, reason });
      if (reason === "assignment") this.assignments.set(p.id, unknown);
      return;
    }

    // A trusted peer whose cool-down ended is released first (this runs on the inbound queue, as
    // every release does), so what it held comes before this, and this is counted after it. A
    // copy of a message that release just delivered (its frame was not acknowledged) goes no further.
    if ((await this.releaseDue()).has(p.id)) return;
    const admitted = this.breaker.admit(p.from.device, entry.text.length, isTrusted(this.config, p.from.device));
    if (!admitted.ok) {
      const pause = admitted.pause;
      if (admitted.newly) {
        this.pauseFrom.set(pause.peer, { from, told: new Set(), announced: false });
        await this.savePauses();
        this.emit("breaker", { peer: from, state: "tripped", reason: pause.rule, ...breakerFields(pause) });
      }
      const record = this.pauseFrom.get(pause.peer)!;
      if (this.redacting) {
        // Holding it would put its text on disk: refused instead, and the sender hears once a pause.
        this.receipt(p.id, "refused");
        if (!record.announced) {
          record.announced = true;
          void this.send(from, BREAKER_REFUSED, { relayed: true, reply_to: p.id }).catch((e: unknown) => this.log(`wim: no busy reply sent to ${from}: ${(e as Error).message}`));
        }
        this.tellPaused(pause, record, from, p.id);
        return;
      }
      const under = { rule: pause.rule, count: pause.count, limit: pause.limit, minutes: pause.minutes, at: pause.at, until: pause.until, auto: pause.auto };
      // The notices go with the first hold that is written: one that failed leaves them for the next.
      await this.hold({ ...held, reason: "breaker", pause: under }, record.announced ? undefined : { person: pauseNotice(from, pause), agent: pauseNoticeForAgent(from, pause) });
      record.announced = true;
      // The sending session hears it too, once a pause, so its `send` reports `held` (SPEC section 12).
      this.tellPaused(pause, record, from, p.id);
      return;
    }
    this.countsChanged = true;
    const waiter = p.kind === "result" && !unsolicited ? this.askWaiters.get(p.reply_to) : undefined;
    if (waiter !== undefined && p.kind === "result") {
      // The asker is waiting in a tool call: hand it over there instead of waking the agent again. At
      // once, with nothing awaited since the look: a wait that ended meanwhile would answer
      // `pending`, and the result would be in no inbox either.
      // Framed as a release frames it: relayed or derived text only informs, and says so.
      waiter(p, from, releasedFrame(this.config, p.from.device, entry, this.assigns(p.from.device, "client")));
      this.receipt(p.id, "delivered");
      // The asker has it: a history that cannot be written is no reason to take it as new again.
      await this.history.append(this.stored(entry)).catch((e: unknown) => this.log(`wim: history: ${(e as Error).message}`));
      return;
    }
    await this.release(held, p.kind === "file" ? p.file : undefined);
  }

  /**
   * A ping is answered here, by the client, with a pong to the session that sent it; a pong goes
   * to the ping this session is waiting on. Neither is spooled, kept in history, receipted or
   * shown to an agent (SPEC section 12). A device the person refuses gets no answer, and the
   * budget bounds how many pongs any device can draw.
   */
  private probe(p: Probe): Promise<void> {
    if (p.kind === "pong") return Promise.resolve(void this.pongWaiters.get(p.reply_to)?.(p.from.device, p.from.session));
    // The person's newest policy, as for any message.
    return this.o.mesh.loadConfig().then((config) => {
      this.config = config;
      if (policyLevel(config, p.from.device) === "refuse" || !this.pongBudget.allow(p.from.device, p.at, this.now())) return;
      const to = this.fromAddress(p);
      void this.post(to, undefined, { kind: "pong", reply_to: p.id }).catch((e: unknown) => this.log(`wim: no pong sent to ${to}: ${(e as Error).message}`));
    });
  }

  /**
   * Whether an item from `device` may assign work in this session: from this device's own sessions,
   * once the person approved it, or when the agent here asks before it acts. This device is the one
   * whose keys the session holds, not the one a file names.
   */
  private assigns(device: string, by: DecidedBy): boolean {
    return by === "person" || device === this.device.id || this.o.asks?.() === true;
  }

  /**
   * Whether `item` waits for the person themselves: a task a trusted device assigns while this
   * session does not ask before it acts, or one this process held as such, whatever its file and the
   * policy say since.
   */
  private needsPerson(item: Omit<HeldItem, "reason"> & { reason?: HeldItem["reason"] }): boolean {
    if (item.reason === "assignment" || this.assignments.has(item.id)) return true;
    return this.o.asks?.() !== true && isAssignment(this.config, this.device.id, item);
  }

  /**
   * The agent's host said for the first time whether it asks. If it does, the tasks held only
   * because that was not known yet are delivered, each within the breaker's limits and counted, as a
   * review's are (reviewHeld). What they leave, what a paused device sent (or one whose cool-down
   * ended but was not released yet) and what the person marked to refuse is not delivered here.
   */
  asksKnown(): Promise<void> {
    return this.onQueue(async () => {
      const early = [...this.assignments].filter(([, unknown]) => unknown).map(([id]) => id);
      for (const id of early) this.assignments.set(id, false);
      if (this.o.asks?.() !== true) return;
      const paused = new Set(this.breaker.kept().map((p) => p.peer));
      const marks = new Set(await listDir(this.files.heldDir));
      for (const item of (await this.held.list()).filter((i) => early.includes(i.id))) {
        const { id } = item;
        if (marks.has(`${id}.refuse`) || paused.has(item.device) || this.breaker.headroom(item.device) === 0) continue;
        this.breaker.count(item.device, Number(await this.decideEach(id, "approve", "person")));
        this.countsChanged = true;
      }
    });
  }

  /** Fetches a file if there is one, renders the frame and puts the item in the spool. */
  /** `written`: what a release from held/ records once the item is in the spool (decideNow). */
  private async release(item: Omit<HeldItem, "reason">, file: FileInfo | KeylessFile | undefined, written?: () => Promise<void>, by: DecidedBy = "client"): Promise<void> {
    // A CI notice was framed when it arrived, and is always information only.
    if (item.ci !== undefined) {
      await this.deliver({ kind: item.kind, from: item.from, device: "", id: item.id, at: item.at, rendered: item.rendered, relayed: true, informs: true }, item.entry, written);
      return;
    }
    const entry = { ...item.entry };
    // A session that keeps no message content does not fetch a file to disk either (and holds one without its key).
    if (file !== undefined) entry.savedTo = "key" in file && !this.redacting ? await this.fetchFile(item.id, file).catch((e: unknown) => this.notSaved(item.id, e as Error)) : REDACTED_FILE;
    // The same trust decision as a release applied on disk (offline.ts). A quiet item's history
    // entry says so too, so a UI that follows history never wakes the session for it.
    const framed = releasedFrame(this.config, item.device, entry, this.assigns(item.device, by));
    await this.deliver({ kind: item.kind, from: item.from, device: item.device, id: item.id, at: item.at, ...framed, ...directOf(entry) }, framed.quiet === true ? { ...entry, quiet: true } : entry, written);
  }

  /**
   * What stands in an item's frame for a file that was not saved: this client's own words only. The
   * frame's lines above the text are the client's, so what the relay said goes to the log.
   */
  private notSaved(id: string, error: Error & { quote?: RelayQuote | undefined }): string {
    this.log(`wim: the file of ${id} was not saved: ${error.message}`);
    return `(not saved: ${error.quote?.what ?? error.message})`;
  }

  /** `pause`: the breaker tripped on this item, which the person and (once) the agent are told. */
  private async hold(item: HeldItem, pause?: { person: string; agent: string }): Promise<void> {
    await this.held.add(item);
    // No receipt is sent for a CI notice: its sender is gone, and the relay forwards none.
    if (item.ci === undefined) this.receipt(item.id, "held");
    const count = await this.held.count();
    if (item.ci !== undefined) return this.heldCi(item, item.ci.rule, count, pause);
    const line = pause?.person ?? `${count} message${count === 1 ? "" : "s"} held for the person's approval (latest from ${item.from}).`;
    await this.notice(item.from, line, count);
    if (pause !== undefined) await this.notice(item.from, pause.agent);
    await this.o.notifier?.notify(`worldinmotion: ${count} message${count === 1 ? "" : "s"} held for approval`);
    this.emit("held", item);
  }

  /**
   * Tells the person about a held CI notice: information only, so never a turn. The notices are
   * for the person (`forPerson`: a toast in the plugin, never pushed as a channel turn), at most
   * once an hour per rule, apart from a breaker's pause, which trips once per hour anyway.
   */
  private async heldCi(item: HeldItem, rule: string, count: number, pause: { person: string; agent: string } | undefined): Promise<void> {
    const told = this.ciTold.get(rule);
    if (pause !== undefined || told === undefined || this.now() - told >= CI_TELL_MS) {
      this.ciTold.set(rule, this.now());
      await this.notice(item.from, pause?.person ?? `${count} message${count === 1 ? "" : "s"} held for the person's approval (latest from ${item.from}).`, count, undefined, true);
      if (pause !== undefined) await this.notice(item.from, pause.agent, undefined, undefined, true);
      await this.o.notifier?.notify(`worldinmotion: ${count} message${count === 1 ? "" : "s"} held for approval`);
    }
    this.emit("held", item);
  }

  /**
   * Starts (or extends) the `derived` window (revision 8): for a while after the agent was handed
   * information it may not act on, what this session sends is marked as derived from it. Kept with
   * the session's state, so a restart does not end it: the next process may run the same agent.
   */
  async informed(items: ReadonlyArray<{ informs?: true }> = [{ informs: true }]): Promise<void> {
    if (!items.some((i) => i.informs === true)) return;
    await this.save({ derivedUntil: this.now() + LIMITS.derivedWindowMs }).catch((e: unknown) => this.log(`wim: the derived window was not written: ${(e as Error).message}`));
  }

  /** Whether a send now is derived: during a turn a mesh item started, or inside the window. */
  async isDerived(): Promise<boolean> {
    // What the plugin added to the running turn since the last pass counts too (noteShown).
    await this.sweep().catch(ignore);
    const presence = (await readText(this.files.presencePath))?.trim();
    const now = this.now();
    const until = this.state.derivedUntil ?? 0;
    // Further off than a window lasts: the clock was set back since. The window starts again, so it also ends.
    if (until > now + LIMITS.derivedWindowMs) await this.informed();
    return presence === "busy-mesh" || now < until;
  }

  /**
   * Puts an item in the spool (or pushes it as a channel notification) and records history. One
   * delivery at a time: deliveries start from the inbound queue, notices, the person's decisions
   * and resumes, and two that overlap would otherwise announce a higher item before a lower one.
   */
  private deliver(item: Omit<SpoolItem, "cursor">, entry: HistoryEntry | undefined, written?: () => Promise<void>): Promise<SpoolItem> {
    const run = this.delivering.then(() => this.deliverNow(item, entry, written));
    this.delivering = run.then(() => undefined, () => undefined);
    return run;
  }

  private get redacting(): boolean {
    return this.o.redactStoredText === true;
  }

  /** An inbound history entry as this session stores it: without its text when it keeps none. */
  private stored(entry: HistoryEntry): HistoryEntry {
    return this.redacting ? { ...entry, text: "", redacted: true } : entry;
  }

  /** `afterWrite`: runs once the item is durably in the spool, before anything takes it from there. */
  private async deliverNow(item: Omit<SpoolItem, "cursor">, entry: HistoryEntry | undefined, afterWrite?: () => Promise<void>): Promise<SpoolItem> {
    await this.informed([item]);
    const stored = await this.spool.write(this.redacting && item.kind !== "notice" ? { ...item, rendered: REDACTED_TEXT } : item);
    if (afterWrite !== undefined) await afterWrite();
    await this.save({});
    if (entry !== undefined) await this.history.append(this.stored(entry));
    // The item as it arrived, for consumers in this process; the spool and history keep the redacted copy.
    const written = { ...stored, rendered: item.rendered };
    this.emit("item", written);
    // In-process consumers (bot, ci, a2a adapters) read the verified fields, not the rendered frame.
    // A CI notice is for the agent's inbox only: in-process consumers never act on it.
    if (entry !== undefined && entry.ci === undefined) {
      const frame = this.frames.get(entry.id);
      this.emit("message", { ...entry, cursor: written.cursor, ...(frame === undefined ? {} : { frame }) } satisfies Inbound);
    }
    // A relayed item must not start a turn, so it waits in the inbox instead of being pushed; a
    // notice for the person is not the model's either, and a quiet one never starts a turn.
    if (this.push !== undefined && mayStartTurn(written)) {
      // Taking this item takes every one before it: one whose own push never came goes first.
      let unread: SpoolItem[] = [];
      let whole = false;
      // A file that another program holds (Windows) ends that list early, so one before this item may be
      // missing. Each read waits for it for about a second. Once it stayed busy through three, nothing waits
      // for it here any more: housekeeping pushes it when it can be read (pushKept).
      while (!whole && this.cutShort < FRAME_ATTEMPTS) {
        unread = await this.spool.unread();
        whole = await this.reaches(unread, written.cursor);
        this.cutShort = whole ? 0 : this.cutShort + 1;
        if (this.cutShort === FRAME_ATTEMPTS) this.log("wim: an item in the spool cannot be read for now: what comes after it is pushed, and nothing is marked read until it can be");
      }
      for (const earlier of unread) {
        if (earlier.cursor >= written.cursor) break;
        if (mayStartTurn(earlier)) await this.pushItem(this.push, earlier);
      }
      await this.pushItem(this.push, written);
      if (whole) await this.take(written.cursor);
    }
    return written;
  }

  /** Pushed once is enough: what fails after that, marking it read for one, starts no second turn for a check-in. */
  private async pushItem(push: (item: SpoolItem) => Promise<void>, item: SpoolItem): Promise<void> {
    await push(item);
    if (this.unpushed === item.id) this.unpushed = undefined;
  }

  /** Whether a list of unread items goes as far as the item `cursor`, or that one was taken meanwhile. */
  private async reaches(unread: readonly SpoolItem[], cursor: number): Promise<boolean> {
    return unread.some((i) => i.cursor >= cursor) || (await this.spool.cursor()) >= cursor;
  }

  /** The pass over the unread items at the start stopped before a busy file: housekeeping finishes it (pushKept), with no new message. */
  pushLater(): void {
    this.cutShort = Math.max(1, this.cutShort);
  }

  /**
   * Pushes what a busy spool file kept back (deliverNow), once it can be read, and a check-in whose
   * delivery failed after it was saved, in each pass until it is pushed: no other message has to
   * come. In line with the deliveries, but it waits for the file before it joins them.
   */
  private async pushKept(): Promise<void> {
    const push = this.push;
    if (push === undefined || (this.cutShort === 0 && this.unpushed === undefined) || !(await this.spool.unreadNow()).whole) return;
    const run = this.delivering.then(async () => {
      const { items: unread, whole } = await this.spool.unreadNow();
      if (!whole) return;
      // One whose push fails is left to the next message, as any other, but for a check-in that was never pushed.
      this.cutShort = 0;
      for (const item of unread) {
        if (!mayStartTurn(item)) continue;
        await this.pushItem(push, item);
        await this.take(item.cursor);
      }
      // The agent may have read it meanwhile.
      this.unpushed = undefined;
    });
    this.delivering = run.catch(ignore);
    await run;
  }

  /**
   * A relay's idle notice (SPEC section 8): spooled only when this session armed one for that
   * address, it has not lapsed, and no notice took it yet; the watch is closed then. Any other is
   * dropped, as a relay may lie in notices (SECURITY-MODEL section 5.4). The notice names the
   * address the agent armed, and the device that address names decides whether it may start a
   * turn (mayWake): the relay cannot change which device that is. One that may not is `quiet`.
   */
  private async idleNotice(of: string, why: IdleWhy | undefined): Promise<void> {
    const watch = await this.watches.take(of, this.peers.get(of)?.sid);
    if (watch === undefined) return this.log(`wim: dropped a notice for ${sanitizeForDisplay(of)}: not asked for`);
    this.armsInFlight.delete(watch.of);
    this.unsentArms.delete(watch.of);
    const device = this.roster.devices.find((d) => d.name === watch.of.slice(watch.of.indexOf("@") + 1));
    const wakes = device !== undefined && (await this.mayWake(device.id, watch.of));
    // Only the address the agent armed: never one the relay or the peer chose since (a rename).
    await this.watchNotice(watch.of, `${watch.of} is now idle (or has ended).`, device?.id, !wakes, { of: watch.of, end: "idle", until: watch.until, ...(why === undefined ? {} : { why }) });
  }

  /**
   * The relay's notice of queued items that expired unread (SPEC section 7). Relay-authored and
   * advisory like a receipt (SECURITY-MODEL section 6.8): it is shown under a fixed label as a
   * quiet notice, so it never starts an agent turn (the agent sees it at its next inbox or hook),
   * and counted for `wim status`. A sender's ids that this session sent are marked `expired` in
   * its receipts, as the per-id receipt does for an online sender; an id it did not send is
   * ignored. Taken once per role, peer and span.
   */
  private async expiredNotice(f: ExpiredNoticeFrame): Promise<void> {
    const peer = f.role === "sender" ? f.to : f.from;
    const key = JSON.stringify([f.role, peer, f.first, f.last, f.count]);
    if (this.expiredSeen.has(key)) return;
    this.expiredSeen.add(key);
    if (this.expiredSeen.size > EXPIRED_SEEN_MAX) this.expiredSeen.delete(this.expiredSeen.values().next().value!);
    this.emit("expired", f);
    if (f.role === "sender") {
      // Ids this run sent are known at once; the rest are looked up in history in one pass.
      // takeReceipt drops one the per-id receipt already gave.
      const unknown = f.ids.filter((id) => !this.sentIds.has(id));
      const sent = await this.history.sentAmong(unknown);
      for (const id of f.ids) if (this.sentIds.has(id) || sent.has(id)) this.takeReceipt({ id, to: f.to, status: "expired" });
    }
    // The count is for `wim status` only: a count that cannot be written never costs the notice.
    if (this.o.expiredCountPath !== undefined) await countExpired(this.o.expiredCountPath, f.role, f.count, this.o.env).catch((e: unknown) => this.log(`wim: expired count: ${(e as Error).message}`));
    await this.notice(peer, expiredLine(f));
  }

  /**
   * Whether an idle notice about `device` (the device the armed address `from` names) may start a
   * turn (SECURITY-MODEL 7.3, "Finished notices count"): the person trusts that device now, the
   * loop breaker does not pause it, and the breaker admits one more notice wake from it, which it
   * then counts. A notice past a limit trips a pause on that
   * device, as a message would: the person is told, and the agent quietly. A policy that cannot be
   * read is a no.
   */
  private async mayWake(device: string, from: string): Promise<boolean> {
    const config = await this.o.mesh.loadConfig().catch(() => undefined);
    if (config === undefined || !isTrusted(config, device)) return false;
    this.config = config;
    const admitted = this.breaker.admitWake(device);
    this.countsChanged = true;
    if (admitted.ok) return true;
    if (!admitted.newly) return false;
    const pause = admitted.pause;
    this.pauseFrom.set(pause.peer, { from, told: new Set(), announced: true });
    await this.savePauses();
    this.emit("breaker", { peer: from, state: "tripped", reason: pause.rule, ...breakerFields(pause) });
    await this.notice(from, pauseNotice(from, pause), undefined, undefined, true);
    await this.watchNotice(from, pauseNoticeForAgent(from, pause), undefined, true);
    await this.o.notifier?.notify(`worldinmotion: paused ${from}: its idle notices reached the loop breaker's limit`);
    return false;
  }

  /**
   * A notice about a watch: `watched` names its device when known, and a `quiet` one never starts a
   * turn. One that ends a watch (`end`) is also emitted as `watch` once it is spooled, for `wim
   * wait-idle`.
   */
  private async watchNotice(from: string, line: string, watched: string | undefined, quiet: boolean, end?: Omit<WatchEnd, "quiet" | "item">): Promise<void> {
    const item = { kind: "notice" as const, from, device: "", id: ulid(this.now()), at: this.now(), rendered: noticeText(line) };
    const written = await this.deliver({ ...item, ...(watched === undefined ? {} : { watched }), ...(quiet ? { quiet: true as const } : {}) }, undefined);
    if (end !== undefined) this.emit("watch", { ...end, quiet, item: written } satisfies WatchEnd);
  }

  /** Forgets the arms in flight for longer than the answer time: a refusal now is not theirs. */
  private pruneInFlight(): void {
    const now = this.now();
    for (const [of, a] of this.armsInFlight) if (now - a.at > this.answerMs) this.armsInFlight.delete(of);
  }

  /**
   * The relay refused an arm (`error` with ref `notify_idle`), on the inbound queue. A refusal is
   * taken only for an arm in flight or, when the relay sends `of`, for an open watch, and each uses
   * one up, so there are never more refusal notices than arms and watches; any other is dropped and
   * logged. It names an address when the relay's `of` is such an arm or watch, or when exactly one
   * arm is in flight and no earlier refusal could have been for it: that watch is closed and the
   * agent told, quietly.
   * Otherwise the oldest arm in flight is used up, the rest become unsure, and the agent is told a
   * refusal came; the watches stay until they lapse. The relay's text is never passed on: the code
   * is read against the ones SPEC section 8 names.
   */
  private async armRefused(f: ErrorFrame): Promise<void> {
    this.pruneInFlight();
    const said = (f as { of?: unknown }).of;
    const inFlight = [...this.armsInFlight];
    const open = (await this.watches.open()).map((w) => w.of);
    const byRelay = typeof said === "string" && (this.armsInFlight.has(said) || open.includes(said)) ? said : undefined;
    if (byRelay === undefined && inFlight.length === 0) return this.log("wim: dropped a refusal of an idle notice: no arm was in flight");
    const only = inFlight.length === 1 && !inFlight[0]![1].unsure ? inFlight[0]![0] : undefined;
    const named = byRelay ?? only;
    const why = armRefusedWhy(f.code);
    if (named === undefined) {
      this.armsInFlight.delete(inFlight[0]![0]);
      for (const a of this.armsInFlight.values()) a.unsure = true;
      return this.watchNotice(this.address, `an idle notice this session asked for was not armed: ${why}. Which address is not known, so its watch stays open until it lapses 12 hours after the arm.`, undefined, true, { end: "refused", code: f.code });
    }
    this.armsInFlight.delete(named);
    // Its watch was taken or removed meanwhile: nothing is left to tell.
    if (!open.includes(named)) return this.log(`wim: a refused idle notice for ${named} has no open watch`);
    await this.watches.drop(named);
    await this.watchNotice(named, `the idle notice for ${named} was not armed: ${why}. No notice will come for it.`, undefined, true, { of: named, end: "refused", code: f.code });
  }

  /** Tells the agent, quietly, about each watch that lapsed with no notice: once a minute at most. */
  private async lapseWatches(): Promise<void> {
    if (this.now() < this.lapseDue) return;
    this.lapseDue = this.now() + 60_000;
    for (const w of await this.watches.lapse()) {
      this.armsInFlight.delete(w.of);
      this.unsentArms.delete(w.of);
      await this.watchNotice(w.of, `no idle notice came for ${w.of} within 12 hours of the arm, so the watch lapsed and no notice will come for it. Arm it again if this session still needs to know.`, undefined, true, { of: w.of, end: "lapsed", until: w.until });
    }
  }

  /** A notice from a handler that does not wait for it: a failure to write it is logged. */
  private noticeLater(from: string, line: string, forPerson = false): void {
    void this.notice(from, line, undefined, undefined, forPerson).catch((e: unknown) => this.log(`wim: notice: ${(e as Error).message}`));
  }

  /**
   * A notice for the agent or the person, written to the spool like any item. `forPerson`: only
   * the person can act on it (restart this session). `afterWrite`: as for deliver.
   */
  async notice(from: string, line: string, held?: number, heldBy?: string, forPerson = false, afterWrite?: () => Promise<void>): Promise<void> {
    // Quiet always: only an idle notice this session armed may start a turn (watchNotice).
    const item = { kind: "notice" as const, from, device: "", id: ulid(this.now()), at: this.now(), rendered: noticeText(line), quiet: true as const };
    await this.deliver(
      { ...item, ...(held === undefined ? {} : { held }), ...(heldBy === undefined ? {} : { heldBy }), ...(forPerson ? { forPerson: true as const } : {}) },
      undefined,
      afterWrite,
    );
  }

  /**
   * Records a receipt in history. A `held` one is also a notice, so whoever sent the message (the
   * person through the plugin's toast, or the agent) learns that it waits for the recipient's
   * person and is not delivered. Branches before any await (see AgentServer.answerLine).
   */
  private onReceipt(f: { id: string; to: string; status: string }): void {
    const dropped = (why: string): void => this.log(`wim: dropped a receipt for ${sanitizeForDisplay(f.id)}: ${why}`);
    // A `read` counts only from a session this one named itself: the relay lists room and `*`
    // members as recipients too, and a read from one of them is not one this session asked for.
    const named = (to: readonly string[]): void => (f.status !== "read" || to.includes(f.to) ? this.takeReceipt(f) : dropped("a read from a session not addressed by name"));
    const direct = this.sentIds.get(f.id);
    if (direct !== undefined) return named(direct);
    // Not sent by this run: sent before a restart (its history has it), or the relay's invention.
    // Only an id history could hold is looked up, and only a few at a time.
    const now = this.now();
    if (!isUlid(f.id) || ulidTime(f.id) > now + RECEIPT_SKEW_MS || ulidTime(f.id) < now - KEEP_MS) return dropped("not a message this session sent");
    if (this.receiptLookups >= RECEIPT_LOOKUPS_MAX) return dropped("too many receipts for unknown messages at once");
    this.receiptLookups++;
    void this.history
      .find(f.id)
      // `peer` lists the addresses the send named (a refused one too), comma-separated.
      .then((entry) => (entry?.dir === "out" ? named(entry.peer.split(",")) : dropped("not a message this session sent")))
      .catch((e: unknown) => this.log(`wim: receipt: ${(e as Error).message}`))
      .finally(() => this.receiptLookups--);
  }

  /** Lookups in history for receipts this run does not know, under way now. */
  private receiptLookups = 0;

  /** A receipt for a message this session sent: kept for `send --wait` (the newest RECEIPTS_MAX ids), told, recorded. */
  private takeReceipt(f: { id: string; to: string; status: string }): void {
    const list = this.receipts.get(f.id) ?? [];
    // Each status is taken once from each recipient: an expiry comes as a receipt and in the
    // relay's notice, whose lookups may finish in either order, and one repeated by its sender or
    // the relay would be another notice each time.
    if (list.length >= RECEIPTS_PER_ID_MAX || list.some((r) => r.to === f.to && r.status === f.status)) return;
    list.push({ to: f.to, status: f.status });
    this.receipts.delete(f.id);
    this.receipts.set(f.id, list);
    if (this.receipts.size > RECEIPTS_MAX) this.receipts.delete(this.receipts.keys().next().value!);
    this.emit("receipt", f);
    void this.recordOwnReceipt(f).catch((e: unknown) => this.log(`wim: receipt: ${(e as Error).message}`));
  }

  /** A receipt for a message this session sent. */
  private recordOwnReceipt(f: { id: string; to: string; status: string }): Promise<void> {
    const recorded = this.history.appendReceipt(f.id, { to: f.to, status: f.status, at: this.now() });
    // Something got through to that recipient: a later hold there is news again. (A pause it
    // reported is not over for that: the person there may have approved this one message alone.)
    if (f.status === "delivered") this.heldTold.delete(f.to);
    if (f.status !== "held") return recorded;
    // The agent is told once per recipient (not per message), so a peer that holds everything
    // cannot wake the sender over and over.
    const tell = !this.heldTold.has(f.to);
    this.heldTold.add(f.to);
    const person = recorded.then(() => this.notice(f.to, heldReceiptLine(f.to, f.id), undefined, f.to));
    return tell ? person.then(() => this.notice(f.to, heldForAgentLine(f.to, f.id))) : person;
  }

  /** Recipients whose `held` receipt the agent was told about, since the last `delivered` from each. */
  private readonly heldTold = new Set<string>();

  /**
   * Ids this run put on the wire, newest last, at most SENT_IDS_MAX: a receipt may come before the
   * send is in history. Each with the `name@device` addresses the send named, the only ones whose
   * `read` it takes.
   */
  private readonly sentIds = new Map<string, readonly string[]>();

  private noteSentId(id: string, to: readonly string[]): void {
    this.sentIds.delete(id);
    this.sentIds.set(id, to.filter((a) => a !== "*" && !isRoom(a)));
    if (this.sentIds.size > SENT_IDS_MAX) this.sentIds.delete(this.sentIds.keys().next().value!);
  }

  /**
   * Whether this session already pushed the item `id` as a channel notification, in this process
   * or an earlier one (markPushed). A frame whose delivery failed after its push is not
   * acknowledged, so the relay delivers it again; and an item pushed but not yet taken is still
   * unread after a restart. Either would otherwise be pushed, and start a turn, a second time.
   * An item known only by its id (such a copy, or one an earlier version pushed) gets a mark of its
   * own here, which lasts as long as it is in the spool.
   */
  async pushedBefore(item: Pick<SpoolItem, "id" | "cursor">): Promise<boolean> {
    if (await this.spool.wasPushed(item.cursor)) return true;
    if (!(await this.seen.has(item.id, `push ${this.sid}`, this.now()))) return false;
    await this.recordPush(item.id, () => this.spool.markPushed(item.cursor));
    return true;
  }

  /**
   * Records, durably, that an item was pushed: in the device's seen.json by its id, for a copy the
   * relay brings again, and beside the spool (Spool.markPushed) for as long as the item is unread.
   * The first is keyed by the session id, which owns the spool and stays the same when a restart
   * takes the session back under another name. It is kept as long as a message id is (dedupe
   * retention), and dropped with the other expired entries after that, so it stays bounded.
   * Never rejects: the push has happened, and failing the delivery for
   * a record that could not be written would only make the relay bring the frame again, to be
   * pushed again. It is logged instead.
   */
  async markPushed(item: Pick<SpoolItem, "id" | "cursor">): Promise<void> {
    await this.recordPush(item.id, () => this.seen.add(item.id, `push ${this.sid}`, dedupeExpiry(this.now()), this.now()));
    await this.recordPush(item.id, () => this.spool.markPushed(item.cursor));
  }

  private async recordPush(id: string, write: () => Promise<void>): Promise<void> {
    await write().catch((error: unknown) =>
      this.log(`wim: the push of ${id} was not recorded (${(error as Error).message}); a copy the relay brings again may be pushed again`),
    );
  }

  /** Marks spool items read up to `cursor`; the next sweep deletes them and sends receipts. */
  async take(cursor: number): Promise<void> {
    await this.spool.take(cursor);
    await this.sweep();
  }

  /** One sweep at a time: two at once could both copy a relayed item to its box, one after a dismiss. */
  private sweep(): Promise<void> {
    const run = this.sweeping.then(async () => {
      // The plugin's marks for items it handed into a turn, taken even when reads are off. Inside
      // the sweep, so no other sweep moves an item between the spool and `readable` or the box
      // meanwhile, and before the box is written: one the agent was shown is not kept for `inbox` too.
      await this.takeReads();
      // Notices are the client's own, and CI notices (no device) get no receipt. A direct item
      // whose `delivered` went may get a `read` after it, once its agent is shown it.
      for (const item of await this.spool.sweep(this.readRelayed, (id) => this.proven(id))) {
        if (item.kind === "notice" || item.device === "") continue;
        if (this.receipt(item.id, "delivered") && item.direct === true) remember(this.readable, item.id);
      }
      if (this.shownRelayed.length > 0) this.shownRelayed = (await this.spool.dismissRelayed(this.shownRelayed)).left;
      this.flushReads();
    });
    this.sweeping = run.catch(() => undefined);
    return run;
  }

  /**
   * Acts on the plugin's read marks, then removes them: a mark goes only once its item was looked
   * at (noteShown says which were not), and noting one twice changes nothing. When that fails, the
   * agent may have been handed information all the same, so the `derived` window opens, once for each
   * mark; the marks left wait for the next pass.
   */
  private async takeReads(): Promise<void> {
    let ids: string[] | undefined;
    try {
      ids = (await listMarks(this.files.readDir, ["read"])).map((m) => m.id);
      if (ids.length === 0) return;
      const waiting = await this.noteShown(ids);
      for (const id of ids) {
        if (!waiting.has(id) && (await tryRemove(join(this.files.readDir, `${id}.read`), this.o.env))) this.unreadMarks.delete(id);
      }
    } catch (error) {
      this.log(`wim: the plugin's read marks: ${(error as Error).message}`);
      if (ids === undefined || this.firstUnread(ids)) await this.informed();
    }
  }

  // ---- housekeeping ----

  /** One housekeeping pass: sweep the spool, presence, decisions left by the CLI, the card. */
  tick(): Promise<void> {
    if (this.ticking || this.stopped) return Promise.resolve();
    this.ticked = this.tickNow();
    return this.ticked;
  }

  private async tickNow(): Promise<void> {
    this.ticking = true;
    try {
      await this.sweep();
      await this.pruneLeases();
      await this.lapseWatches();
      await this.readPresence();
      // The person's marks and the end of a cool-down change what is held and paused: on the
      // inbound queue, so neither interleaves with a message being admitted or held. Queued, not
      // waited for, so a slow frame never holds up this pass (the sweep and its receipts).
      // With the keys in the signer, a mark file is no decision: anything of the user's can write one.
      for (const { id, verdict } of await this.held.takeMarks()) {
        if (this.signed) this.log(`wim: ${unsignedRefusal(`${verdict} mark for held message ${id}`)}; it stays held`);
        else void this.onQueue(() => this.applyMark(id, verdict)).catch((e: unknown) => ((e as ClientError).code === "person_only" ? this.log(`wim: ${(e as Error).message}`) : undefined));
      }
      for (const raw of await this.held.takeDecisions()) void this.onQueue(() => this.applyDecision(raw)).catch(ignore);
      this.queueRelease();
      if (this.link !== undefined) await this.flushLifts();
      if (this.countsChanged) await this.savePauses();
      const dismissed = (await takeMarks(this.files.dismissDir, ["dismiss"], this.o.env)).map((m) => m.id);
      if (dismissed.length > 0) {
        // A dismissal the box could not settle yet keeps its mark for the next pass.
        const { left } = await this.spool.dismissRelayed(dismissed);
        for (const id of left) await writeAtomic(join(this.files.dismissDir, `${id}.dismiss`), "", this.o.env);
      }
      for (const name of await listDir(this.files.controlDir)) {
        // A marker still being written is a temp file, and an answer is for the CLI to read.
        if (name.endsWith(".tmp")) continue;
        // An answer the CLI never collected (it timed out or was stopped) goes after 5 minutes.
        const done = /^send-([0-9A-Z]{26})\.done\.json$/.exec(name);
        if (done !== null) {
          if (ulidTime(done[1]!) < this.now() - ANSWER_KEEP_MS) await removeFile(join(this.files.controlDir, name));
          continue;
        }
        const m = /^resume-(.+)$/.exec(name);
        const req = /^send-([0-9A-Z]{26})\.json$/.exec(name);
        // A send request is only for a session that takes them; others leave it for the CLI.
        if (req !== null && this.o.handover !== true) continue;
        const path = join(this.files.controlDir, name);
        const read = req === null ? { body: undefined } : await readUndamaged(path).then((body) => ({ body }), () => undefined);
        // Nor one that cannot be read yet.
        if (read === undefined) continue;
        // Taking a request is removing it: one that cannot be removed yet is left for the next pass,
        // and one the command withdrew just now is not sent.
        if (!(await tryTake(path, this.o.env))) continue;
        if (m !== null && this.signed) this.log(`wim: ${unsignedRefusal(`resume of ${sanitizeForDisplay(m[1]!)}`)}`);
        else if (m !== null) void this.onQueue(() => this.resumeNow(m[1]!, "file")).catch((e: unknown) => this.log(`wim: housekeeping: ${(e as Error).message}`));
        if (req !== null && this.o.handover === true) await this.handOverSend(req[1]!, read.body);
      }
      await this.book.reload();
      // Rotation and deletion on schedule; a new prekey goes out with the card below.
      if (this.now() >= this.prekeys.due) await this.prekeys.maintain();
      if (this.link !== undefined) await this.card(this.link, false);
      if (this.link !== undefined) await this.sendCiRules(this.link);
      await this.retryCiParked();
      if (this.parkedSeen !== this.roster.seq) this.retryParkedLater();
      this.flushCiDrops();
      await this.takeWatchDrops();
      await this.pushKept();
      // An item that cannot be read is looked at until it can be, or is given up.
      if (this.spool.stuck) await this.spool.unreadNow();
    } catch (error) {
      this.log(`wim: housekeeping: ${(error as Error).message}`);
    } finally {
      this.ticking = false;
    }
  }

  /**
   * Night watch drops for this session's name (SPEC section 6a): verified against the person's
   * grant, then spooled as `watch` items, quiet when they fail a check. No device sent them, so no
   * receipt goes back over the mesh; night watch reads the one its drop directory gets.
   */
  private async takeWatchDrops(): Promise<void> {
    const name = this.address.slice(0, this.address.indexOf("@"));
    const spool = async (t: Taken): Promise<void> => {
      // A watch item is no work assignment (SPEC section 6a), so reading it starts the derived window.
      let written = false;
      const item = { kind: "watch" as const, from: "night-watch", device: "", id: ulid(this.now()), at: this.now(), rendered: t.rendered, informs: true as const, ...(t.quiet ? { quiet: true as const } : {}) };
      const inSpool = async (): Promise<void> => {
        written = true;
        // Its turn is counted and its receipt says so, so its push must go out.
        if (t.checkin === true && !t.quiet && this.push !== undefined) this.unpushed = item.id;
      };
      await this.deliver(item, undefined, inSpool).catch((error: unknown) => {
        // A check-in in the spool is delivered: sent again, it could start a second turn. An alert is
        // not, until its turn was asked for: night watch then phones the person.
        if (!written || t.checkin !== true) throw error;
        this.log(`wim: night watch: a check-in is in the inbox, but what follows failed: ${(error as Error).message}`);
      });
    };
    const dir = watchDir(this.o.mesh.dir, name);
    // A grant directory another user could write vouches for nothing: its drops are left, and the
    // refusal is logged once, not on every pass.
    // Checked up to the wim home (the mesh directory is `<home>/meshes/<mesh>`), so no directory
    // above the grant is left that another user could write.
    const problem = await grantDirProblem(dir, dirname(dirname(this.o.mesh.dir)), process.getuid?.());
    if (problem !== undefined) {
      if (this.watchRefused !== problem) this.log(`wim: night watch: the grant directory ${dir} is refused: ${problem}; its drops are not taken`);
      this.watchRefused = problem;
      return;
    }
    this.watchRefused = undefined;
    for (const line of await takeDrops(dir, name, this.now(), spool, undefined, undefined, undefined, this.state.sid)) this.log(line);
  }

  /**
   * What a session that checks in says of its turns at each `ready`, at once since a check is over
   * in a moment: that one runs, or that it ended, so armed idle notices fire. Otherwise nothing: a
   * session that is just still idle ended no turn. A command that opens the session while a turn
   * runs says so too: peers go by what they last saw.
   */
  private reportCheck(link: Link): void {
    if (this.turnRuns()) {
      link.send({ t: "presence", status: "busy" });
      this.inTurn = true;
      this.sentPresence = "busy";
    }
    if (this.turnEnded !== undefined) this.tellEnd(link, this.turnEnded);
  }

  /** Whether a turn runs in the session by its last check, for as long as that counts. */
  private turnRuns(): boolean {
    return pollNow(this.checking, this.now())?.busy === true;
  }

  /**
   * Tells the relay that the turn is over. The check-in file keeps saying so until the relay
   * answered something sent after it: a connection that died meanwhile leaves it to the next one.
   * On this one it is said once, however late that answer is, and a later turn's end is news at once.
   */
  private tellEnd(link: Link, end: number): void {
    link.send({ t: "presence", status: "idle" });
    this.inTurn = false;
    this.sentPresence = "ended";
    this.toldEnd = end;
    this.telling = caughtUp(link).then((heard) => (heard ? this.endHeard(end) : undefined)).catch(ignore);
  }

  private async endHeard(end: number): Promise<void> {
    this.turnEnded = undefined;
    await endHeard(this.files, end, this.o.env);
  }

  private async readPresence(): Promise<void> {
    if (this.o.poll !== undefined) return;
    this.checking = await pollFile(this.files);
    this.sayPresence((await readText(this.files.presencePath))?.trim());
  }

  /**
   * What a pass says of the session's presence. While something checks in, the check-in file says
   * whether a turn runs, also in a session that this command holds for longer than a check, and
   * the presence file (`mark`) says nothing: its last mark may be of an earlier turn. Once nothing
   * has checked in for INTERVALS, whether the turn still runs is not known. That is no turn end,
   * so no `idle`, which would use up armed notices; but it is not busy for good either: a new
   * connection starts out idle at the relay and fires none.
   */
  private sayPresence(mark: string | undefined): void {
    const poll = pollNow(this.checking, this.now());
    if (poll === undefined) {
      if (this.inTurn) {
        this.inTurn = false;
        this.link?.close(CLOSE.bye, "the turn is no longer checked on");
      } else if (this.checking === undefined || mark !== this.oldMark) {
        this.oldMark = undefined;
        this.sayMark(mark);
      }
      return;
    }
    this.oldMark = mark;
    if (poll.busy === true) {
      this.sayStatus("busy", "busy");
      this.inTurn = this.sentPresence === "busy";
    } else if (this.checking!.ended !== undefined && this.checking!.ended !== this.toldEnd && !this.stopped && this.link?.isOpen === true) this.tellEnd(this.link, this.checking!.ended);
  }

  /** What the presence file says, when that is news. */
  private sayMark(read: string | undefined): void {
    // `busy-mesh` (a turn the plugin or a hook started with a mesh item) is busy to the relay. A
    // turn mark (`idle <n>`, from `wim hook`) is idle, and a new mark is a new turn end: it is sent
    // again even when the session was idle already, so each turn end fires armed notices.
    if (read === "busy-mesh" || read === "busy") this.sayStatus("busy", "busy");
    else if (read === "idle" || IDLE_MARK.test(read ?? "")) this.sayStatus("idle", read!);
  }

  /** Sends `status` unless `seen` is what was last sent. */
  private sayStatus(status: "busy" | "idle", seen: string): void {
    if (this.sentPresence !== seen && this.sendIfOpen({ t: "presence", status })) this.sentPresence = seen;
  }

  /**
   * Sends the card once the one still being sealed is out (sendCard), never beside it: until a
   * card is sent nothing records it, so a housekeeping pass that ran while ready's card waited on
   * its seal sent a second. That spent the relay's burst of two cards a minute, so the next card
   * (one the clock or a newly learned prekey owed) was refused, and peers went a minute more
   * without it; the relay also kept whichever card went last, maybe the one with fewer boxes (#231).
   */
  private card(link: Link, force: boolean): Promise<void> {
    this.carding = this.carding.then(() => this.sendCard(link, force)).catch((error: unknown) => {
      // A file that cannot be read now ends neither the cards after it nor `stop`: owed again, as
      // with a prekey no card carried yet, so the next housekeeping pass sends it.
      this.cardPk = undefined;
      const why = (error as Error).message;
      if (why === this.cardFault) return;
      this.cardFault = why;
      this.log(`wim: peer card not sent: ${why}`);
      // Also where the person looks, for what they can put right.
      if (error instanceof SetupError) this.noticeLater(this.address, why, true);
    });
    return this.carding;
  }

  /**
   * Sends this session's card after ready, when it changes (at most once a minute) and when the
   * device's prekey rotates. Every session sends one, empty when cards are off: its header is how
   * peers learn the device's prekey (SPEC section 6b). It carries the prekey even in a mesh with
   * v0.1 devices, which drop it (see keysFor).
   */
  private async sendCard(link: Link, forced: boolean): Promise<void> {
    const checks = (): Poll | undefined => (this.config.share_cards !== false ? pollNow(this.checking, this.now()) : undefined);
    const force = forced && !(checks() !== undefined && (await this.keptCard(link)));
    const pk = this.prekeys.current()?.id;
    const before = { pk: this.cardPk, keyed: this.cardKeyed };
    const rotated = pk !== before.pk;
    // Claimed before any await, so the housekeeping pass and `ready` do not both publish a
    // rotation; given back if the card is not sent (publishCard), so the next pass tries again.
    this.cardPk = pk;
    if (!force && !rotated && this.now() - this.cardAt < CARD_EVERY_MS) return;
    // A device that has published a prekey since the last card: at most once a minute, as the
    // relay allows, so a card reaches a device first online after it within the minute.
    const keyed = Object.keys(this.keysFor(this.roster.devices.map((d) => d.id), true).keys.prekeys);
    const widened = keyed.some((id) => !before.keyed.has(id));
    this.cardKeyed = new Set(keyed);
    // With sharing on, no other device gets a box: it learns this device's prekey from the header, and no label.
    // Whom it is for, and whether a card may say anything, is read again then, past the check of the rate.
    // Both at once: the first card brings this device's prekey, and a broadcast skips a device whose
    // prekey is not known yet, so nothing may come before it that need not.
    let asked = false;
    if (this.o.sharesWork !== undefined) [asked, this.config] = await Promise.all([this.o.sharesWork(), this.o.mesh.loadConfig()]);
    const shared = this.config.share_cards;
    const sharing = asked && shared !== false;
    const poll = checks();
    const ids = this.roster.devices.map((d) => d.id).filter((id) => !sharing || id === this.device.id || policyLevel(this.config, id) === "deliver");
    // Those that get a box: with v0.1 boxes accepted, one with no prekey does too. A recovery record never does.
    const strict = await this.refusesLegacy();
    const acting = new Set(this.roster.devices.filter((d) => !isRecoveryName(d.name)).map((d) => d.id));
    const audience = audienceOf(ids.filter((id) => acting.has(id) && (!strict || this.cardKeyed.has(id))));
    const work = sharing ? await cardWork(this.files, this.relayOffset, this.now()) : undefined;
    const labels = this.o.cwd === undefined || shared === false ? {} : await cardFor(this.o.cwd, shared === "full", this.o.userHome ?? homedir());
    const card: Card = { ...labels, ...work, ...(poll === undefined ? {} : { poll }), ...(this.o.client === undefined || shared === false ? {} : { client: this.o.client }) };
    this.publishCard(link, card, await this.cardFrame(force || rotated || widened || audience !== this.cardAudience || beatDue(this.myCard?.work, card.work, this.now() - this.cardAt), card, ids, strict), before, audience);
  }

  /**
   * Whether the relay sent back this session's own card (on any page), which then counts as the last one sent. A
   * session that checks in opens again and again, and the relay takes two cards at once and then
   * one a minute: one sent at every `ready` would leave none for the card that says a turn started.
   * Bounded, since `stop` waits for the card and the page may never come.
   */
  private async keptCard(link: Link): Promise<boolean> {
    await this.allCardsRead(link);
    return this.takeEchoed(link);
  }

  /** Waits until every page of cards came and is read: at once when they have, and no longer than for an answer. */
  private async allCardsRead(link: Link): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([this.allCardsIn.then(() => this.cardsOpened), link.closed, new Promise<void>((resolve) => (timer = setTimeout(resolve, this.answerMs)))]);
    clearTimeout(timer);
  }

  /** The part of keptCard after its await, kept synchronous (see publishCard). */
  private takeEchoed(link: Link): boolean {
    const s = this.echoed;
    if (s === undefined || s.link !== link) return false;
    this.myCard = s.card;
    this.cardPk = s.pk;
    this.cardKeyed = s.keyed;
    this.cardAudience = s.audience;
    return true;
  }

  /**
   * The card frame to send, or undefined when the card is unchanged and nothing forces it. Not
   * async: the decision is taken before the seal (which may wait on the signer) and a seal that
   * fails comes back as its error, so no branch follows an await (see publishCard). A device that
   * refuses v0.1 boxes (`strict`) gives none to a device with no prekey: the card skips it.
   */
  private cardFrame(always: boolean, card: Card, ids: string[], strict: boolean): Promise<SendFrame | Error | undefined> {
    if (!always && sameCard(this.myCard, card)) return Promise.resolve(undefined);
    return sealMessageWith({ ...this.sealBase(["*"]), ...this.keysFor(ids, true).keys, ...(strict ? { legacy: false } : {}), kind: "card", card, recipients: ids }).catch((error: unknown) => error as Error);
  }

  /**
   * The part of sendCard after its awaits, kept synchronous: V8 counts a branch that follows an
   * await in an async function by subtraction, and on Windows that count came out negative, so
   * the coverage gate reported a branch the tests do run as never taken.
   */
  private publishCard(link: Link, card: Card, frame: SendFrame | Error | undefined, before: { pk: string | undefined; keyed: Set<string> }, audience: string): void {
    this.cardFault = undefined;
    if (frame === undefined) return;
    try {
      if (frame instanceof Error) throw frame;
      // A link that closed meanwhile throws too.
      link.send({ t: "card.set", msg: frame });
      // Recorded only once sent: a card that was not (a locked signer) goes again on the next pass.
      this.cardAt = this.now();
      this.myCard = card;
      this.cardAudience = audience;
    } catch (error) {
      this.cardPk = before.pk;
      this.cardKeyed = before.keyed;
      this.log(`wim: peer card not sent: ${(error as Error).message}`);
    }
  }

  // ---- held messages ----

  /**
   * Runs `fn` on the inbound queue: after every frame received so far and before any received
   * later. What changes the breaker's pauses or what they hold runs here, so a release, a
   * person's decision and a message being admitted never interleave.
   */
  private onQueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.inbound.then(fn);
    this.inbound = run.then(ignore, ignore);
    return run;
  }

  /**
   * Whether this device's keys are in the signer: then a decision on held messages is taken only
   * signed by it (`decide` with a decision, or a decision file), never from a mark file.
   */
  get signed(): boolean {
    return this.device.keyring.kind === "signer";
  }

  /**
   * The person's decision on a held message (a UI's events process, for its own session). Never
   * reachable by a message. With the keys in the signer, `decision` must be the signer's, cover
   * this item as it is held, and say `verdict`.
   */
  decide(id: string, verdict: Verdict, decision?: unknown): Promise<void> {
    return this.onQueue(async () => {
      if (this.signed) {
        const item = await this.held.get(id);
        const d = this.checked(decision);
        if (typeof d === "string" || d.verdict !== verdict || (item !== undefined && !covers(d, item))) {
          throw new ClientError(`${NEEDS_SIGNER}: ${typeof d === "string" ? d : `it does not ${verdict} ${id} as it is held`}`, "needs_signer");
        }
      }
      return this.decideNow(id, verdict, "person");
    });
  }

  /**
   * The person's yes to a held item exactly as a form in this process showed it. One that changed or
   * went meanwhile stays as it is, and the answer is false: the item compared is the item released,
   * in one step of the queue. With the keys in the signer only a signed decision approves.
   */
  approveShown(shown: HeldItem): Promise<boolean> {
    return this.onQueue(async () => {
      if (this.signed) throw new ClientError(NEEDS_SIGNER, "needs_signer");
      const item = await this.held.get(shown.id);
      if (item === undefined || heldDigest(item) !== heldDigest(shown)) return false;
      await this.decideItem(item, "approve", "person");
      return true;
    });
  }

  /**
   * Whether this session has not acted on decision `d` yet; it is recorded as acted on now, in the
   * mesh's record. A record that cannot be read refuses the decision (`needs_signer`).
   */
  private async firstUse(d: Decision): Promise<boolean> {
    try {
      return await useDecision(join(this.o.mesh.dir, "decisions.used"), `${this.sid} ${d.n}`, d.at + DECISION_TTL_MS + DECISION_SKEW_MS, this.now(), this.o.env);
    } catch (error) {
      throw Object.assign(new ClientError(`${NEEDS_SIGNER}: the record of decisions acted on cannot be read (${(error as Error).message}), so decision ${d.n} is not taken`, "needs_signer"), { cause: error });
    }
  }

  /** A decision this session may act on, or why not. */
  private checked(raw: unknown): Decision | string {
    const d = checkDecision(raw, { signPub: this.device.keyring.signPub, device: this.device.id, mesh: this.config.mesh, now: this.now() });
    return "refused" in d ? `the decision is refused: ${d.refused}` : d;
  }

  /**
   * A signed decision another process left (decision file): each copy held here that it covers,
   * unchanged since the person was shown it, is decided; anything else stays held. `resume` also
   * lifts the breaker's pause on its peer's device. Taken whether or not the keys are in the
   * signer, since only the signer can make one.
   */
  private async applyDecision(raw: unknown): Promise<void> {
    const d = this.checked(raw);
    if (typeof d === "string") {
      this.log(`wim: a decision file for held messages: ${d}; nothing changed`);
      return;
    }
    const covered = await this.coveredBy(d);
    if (covered === undefined) return;
    const first = await this.firstUse(d).catch((error: unknown) => error as Error);
    // Not read or written for now (a damaged record is no such fault): the decision is not used up, and waits.
    if (first instanceof Error && localFault(first.cause)) return this.held.leaveDecision(d);
    if (first !== true) {
      this.log(`wim: a decision file for held messages: ${first === false ? `decision ${d.n} was acted on already (a copy)` : first.message}; nothing changed`);
      return;
    }
    for (const line of covered.without) this.log(line);
    // A resume releases only breaker holds (the signer signs no other for one).
    if (d.verdict === "resume") await this.resumeNow(d.peer!, "person", covered.items, d.at);
    else for (const item of covered.items) await this.decideEach(item, d.verdict, "person");
  }

  /**
   * The held items that the signed decision `d` covers, read before it is used up. While one cannot be
   * read, undefined: the decision is left as a file for the next pass (applyDecision). After 10 minutes
   * it is carried out without that one, with a line for the log in `without`. It is left the same way for as
   * long as it is not known which held items were delivered (uncertain): none would be released.
   */
  private async coveredBy(d: Decision): Promise<{ items: HeldItem[]; without: string[] } | undefined> {
    const mine = new Map<string, HeldItem>();
    const without: string[] = [];
    let waits = d.verdict !== "refuse" && (await this.uncertain()) !== undefined;
    // Each in every pass, so that the 10 minutes of several run together.
    for (const { id } of d.items) {
      try {
        const item = await this.held.get(id);
        this.heldFailedReads.worked(id);
        if (item !== undefined && covers(d, item)) mine.set(id, item);
      } catch (error) {
        if (this.heldFailedReads.failed(id) === "waits") waits = true;
        else without.push(`wim: gave up on held message ${id}: it could not be read for 10 minutes (${(error as Error).message}), so the decision on it is not carried out and it stays held: decide it again once it can be read`);
      }
    }
    if (waits) return void (await this.held.leaveDecision(d));
    return { items: [...mine.values()], without };
  }

  /** Held items that a signed decision covers and that cannot be read now, by id. */
  private readonly heldFailedReads = new FailedReads();

  /** decideNow for one item of several, by its id or as just read: a failure is logged, and the rest are still decided. */
  private async decideEach(which: string | HeldItem, verdict: Verdict, by: DecidedBy): Promise<boolean> {
    const id = typeof which === "string" ? which : which.id;
    try {
      await (typeof which === "string" ? this.decideNow(which, verdict, by) : this.decideItem(which, verdict, by));
      return true;
    } catch (error) {
      this.log(`wim: held message ${id}: ${(error as Error).message}; it stays held`);
      return false;
    }
  }

  /**
   * `by`: only the person (a UI's press in this process, or the signer) approves what waits for them
   * (needsPerson). A mark file, a policy that changed and a cool-down that ended leave it held.
   */
  private async decideNow(id: string, verdict: Verdict, by: DecidedBy): Promise<void> {
    const item = await this.held.get(id);
    if (item === undefined) throw new ClientError(`no held message ${id}`, "not_found");
    await this.decideItem(item, verdict, by);
  }

  /** decideNow for an item as just read from held/. */
  private async decideItem(item: HeldItem, verdict: Verdict, by: DecidedBy): Promise<void> {
    const { id } = item;
    // Approving a notice that pins its rule's ids changes a rule: only `wim held approve` at the
    // person's terminal pins them (SPEC section 18), and the notice is released once they are.
    const pins = item.ci?.pins;
    if (verdict === "approve" && pins !== undefined && !isPinned((await this.ciRulesNow()) ?? [], item.ci!.rule, pins)) {
      throw new ClientError(`held CI notice ${id} pins its rule's ids: approve it with \`wim held approve ${id}\` in a terminal you opened yourself`, "person_only");
    }
    if (verdict === "approve" && by !== "person" && this.needsPerson(item)) {
      if (item.reason !== "assignment") {
        const { pause: _pause, ...rest } = item;
        await this.held.add({ ...rest, reason: "assignment" });
        // Marked before the mode is known (or while the session was stopped): taken once it is one that asks.
        this.assignments.set(id, this.o.asks?.() === undefined);
      }
      throw new ClientError(ASSIGNMENT_WHERE(id), "person_only");
    }
    if (verdict === "refuse") {
      await this.held.remove(id);
      if (item.ci === undefined) this.receipt(id, "refused");
      return this.decided(item);
    }
    // Written to the spool before it leaves held/, so a process that stops in between loses
    // nothing: the next one finds it delivered (its mark, or the spool) and only takes it out of
    // held/ (settleDelivered), and one that cannot be delivered (a full disk) simply stays held.
    if (this.halfDone) {
      const unreadable = await this.uncertain();
      if ((await this.held.get(id)) === undefined) return;
      if (unreadable !== undefined) throw new ClientError(staysHeld(id, unreadable), "busy");
    }
    const written = (): Promise<void> => {
      this.spooled.add(id);
      return this.held.markDelivered(id);
    };
    if (!this.spooled.has(id) && !(await this.held.wasDelivered(id))) await this.release(item, item.fileInfo, written, by);
    await this.decided(item);
    await this.held.settle(id);
    this.spooled.delete(id);
  }

  /**
   * Finishes what an earlier process of this session, or a step that failed in this one, left half done:
   * an item that is in the spool (or marked delivered) and still in held/ is taken out of held/, never
   * delivered again, and a delivered mark whose entry is gone is cleared. By the names in held/: what an
   * entry holds is not needed, so one that cannot be read is taken out too. One that cannot be taken out
   * now is not delivered either, and a later pass tries again. While a spool file cannot be read, the items
   * it may be stay held, undelivered (decideItem), and a later pass looks again. Between two sweeps, as a
   * sweep takes from the spool what this reads.
   */
  private settleDelivered(): Promise<void> {
    const run = this.sweeping.then(async () => {
      const { ids, unreadable } = await this.held.deliveredIn(this.spool);
      if (unreadable !== undefined && unreadable !== this.unsettled) this.log(`wim: what is held stays held: whether it was delivered already is not known, as ${unreadable} cannot be read now; tried again in each pass`);
      this.unsettled = unreadable;
      const names = new Set(await listDir(this.files.heldDir));
      for (const id of new Set([...ids, ...this.spooled])) {
        try {
          // Its time is in the entry. Counted from now it is kept a little longer, which does no harm.
          if (names.has(`${id}.json`)) await this.decided({ id, at: this.now() });
          if (names.has(`${id}.json`) || names.has(`${id}.delivered`)) await this.held.settle(id);
          this.spooled.delete(id);
        } catch (error) {
          if (!this.spooled.has(id)) this.log(`wim: held message ${id} was delivered and could not be taken out of the held ones: ${(error as Error).message}; tried again later`);
          this.spooled.add(id);
        }
      }
    });
    this.sweeping = run.catch(ignore);
    return run;
  }

  /** The spool file that could not be read when settleDelivered last looked, if any. */
  private unsettled: string | undefined;
  /** Ids known here to be delivered that may still be in held/ (settleDelivered). Never the only proof: see proven. */
  private readonly spooled = new Set<string>();

  /**
   * Before the sweep takes the item `id` from the spool. While settleDelivered has something left to do, that
   * file may be all that says it was delivered: one still in held/ gets its mark first, or stays in the spool.
   * So the proof is on disk at any time, also when this process stops before it looks again.
   */
  private async proven(id: string): Promise<boolean> {
    if (!this.halfDone) return true;
    try {
      if ((await listDir(this.files.heldDir)).includes(`${id}.json`)) await this.held.markDelivered(id);
      return true;
    } catch {
      return false;
    }
  }

  /** Whether settleDelivered has something left to do. */
  private get halfDone(): boolean {
    return this.unsettled !== undefined || this.spooled.size > 0;
  }

  /** The spool file that keeps it unknown which held items were delivered, if one still cannot be read. */
  private async uncertain(): Promise<string | undefined> {
    if (this.halfDone) await this.settleDelivered();
    return this.unsettled;
  }

  /**
   * A held item was decided: its id is recorded as seen, so a copy the relay brings again (its
   * frame was not acknowledged) is dropped, never held or delivered a second time.
   */
  private decided(item: Pick<HeldItem, "id" | "at">): Promise<void> {
    this.assignments.delete(item.id);
    return this.seen.add(item.id, this.replayKey, dedupeExpiry(item.at), this.now());
  }

  /**
   * A one-off `wim send` handed to this live CLI session (a `wim watch`), so replies come back to
   * a session the person is reading. Only a session opened with `handover` takes these, and only
   * from the device's own state directory: the same person, at the same command line. A handed-over
   * send never skips the secrets check: `--allow-secret` sends directly, so it never travels in a file.
   */
  private async handOverSend(id: string, body: unknown): Promise<void> {
    const r = body as { to?: unknown; text?: unknown } | undefined;
    const answer = join(this.files.controlDir, `send-${id}.done.json`);
    try {
      if (typeof r?.to !== "string" || typeof r.text !== "string") throw new ClientError("malformed send request", "malformed");
      const out = await this.send(r.to, r.text);
      // Live addresses let the CLI suggest one for an address nobody answers to, and name a live
      // Claude Code tab on a device whose terminal inbox a send was queued for.
      const peers = [...this.peers.values()].filter((p) => p.status !== "offline");
      const live = peers.map((p) => p.address);
      const claude = peers.filter((p) => p.kind === "claude-code").map((p) => p.address);
      await writeJson(answer, { ok: true, ...out, live, claude }, this.o.env);
    } catch (error) {
      await writeJson(answer, { ok: false, error: (error as Error).message }, this.o.env);
    }
  }

  /**
   * Lifts a breaker pause on a peer (by address) and releases what it held from that device. With
   * the keys in the signer, only with the signer's `resume` decision for that peer, and only the
   * items it covers are released.
   */
  resumePeer(peer: string, decision?: unknown): Promise<number> {
    return this.onQueue(async () => {
      if (!this.signed) return this.resumeNow(peer, "person");
      const d = this.checked(decision);
      if (typeof d === "string" || d.verdict !== "resume" || d.peer !== peer) throw new ClientError(`${NEEDS_SIGNER}: ${typeof d === "string" ? d : `it does not resume ${peer}`}`, "needs_signer");
      const covered = await this.coveredBy(d);
      // As for a session in another process: it is carried out at a later pass, and counts nothing now.
      if (covered === undefined) {
        const from = sanitizeForDisplay(peer);
        this.log(this.unsettled === undefined ? `wim: a held message from ${from} cannot be read now: its resume waits for it, for 10 minutes at most` : `wim: whether the held messages from ${from} were delivered already is not known, as ${this.unsettled} cannot be read now: its resume waits for that`);
        return 0;
      }
      if (!(await this.firstUse(d))) throw new ClientError(`${NEEDS_SIGNER}: decision ${d.n} was acted on already`, "needs_signer");
      for (const line of covered.without) this.log(line);
      return this.resumeNow(peer, "person", covered.items, d.at);
    });
  }

  /**
   * The resume itself; `only`: release just these of what the pause held (a signed decision's, as read for it).
   * `before`: a signed decision's time; it lifts only a pause that started by then, so a copy of
   * it played later lifts no pause that came after. Each item released on its own: one that fails
   * is logged and stays held, and the rest go.
   */
  private async resumeNow(peer: string, by: DecidedBy, only?: readonly HeldItem[], before?: number): Promise<number> {
    const device = this.roster.devices.find((d) => d.name === peer.slice(peer.indexOf("@") + 1));
    if (device === undefined) return 0;
    // A resume another command left (or a mark) would lift the pause and release nothing: left again for the next pass.
    if (by === "file" && (await this.uncertain()) !== undefined) {
      await writeAtomic(join(this.files.controlDir, `resume-${peer}`), "", this.o.env);
      return 0;
    }
    const pause = this.breaker.kept().find((p) => p.peer === device.id);
    if (before === undefined || (pause !== undefined && pause.at <= before)) {
      this.breaker.resume(device.id);
      // The sessions told about the pause hear it lifted at the next pass, so their sends stop reporting `held`.
      for (const to of this.pauseFrom.get(device.id)?.told ?? []) this.pendingLifts.add(to);
      this.pauseFrom.delete(device.id);
      await this.savePauses();
      this.emit("breaker", { peer, state: "resumed" });
    }
    let n = 0;
    for (const item of only ?? (await this.held.list())) {
      if (item.device !== device.id || item.reason !== "breaker") continue;
      if (await this.decideEach(item, "approve", by)) n++;
    }
    return n;
  }

  /**
   * A mark the person left in the pane: approve, refuse, or approve and resume (`resume`), which
   * also lifts the breaker's pause on the item's device and releases everything it held from
   * there, in this session and in the device's other sessions, as `wim held resume` does.
   */
  private async applyMark(id: string, mark: Mark): Promise<void> {
    // Nothing is released meanwhile, so the mark is left again, as below.
    if (mark !== "refuse" && (await this.uncertain()) !== undefined) return this.held.mark(id, mark);
    const read = await this.held.get(id).then((item) => ({ item }), () => undefined);
    // Not read now: the mark was taken, so it is left again for the next pass.
    if (read === undefined) return this.held.mark(id, mark);
    const { item } = read;
    if (mark !== "resume") return this.decideNow(id, mark, "file");
    // A policy hold has no pause to lift: the item alone is approved.
    if (item?.reason !== "breaker" || (await this.resumeNow(item.from, "file")) === 0) return this.decideNow(id, "approve", "file");
    await resumeEverywhere(this.o.mesh, item.from, this.o.env, this.now, this.sid);
  }

  // ---- the loop breaker's pauses ----

  /** The running pauses of this session's breaker, with the address that tripped each and the sessions told. */
  pausedRows(): PauseRow[] {
    return this.rowsOf(this.breaker.pauses());
  }

  private rowsOf(pauses: Pause[]): PauseRow[] {
    return pauses.map((p) => {
      const { from, told } = this.pauseFrom.get(p.peer)!;
      return { ...p, from, told: [...told] };
    });
  }

  /**
   * Carries on what an earlier process of this session wrote: each pause that still holds
   * something keeps its end, a trusted peer's cool-down still releases (at the first pass, when it
   * ended meanwhile), the sessions told still hear a resume, a release in the last hour still makes
   * a second trip wait for the person, and lifts not yet sent go out. A pause that holds nothing
   * any more is not taken back (an older `wim held resume` released what it held without knowing
   * this file, and the counts start over anyway); its sessions hear it lifted. A pause idle notices
   * tripped (`wake`) is taken back whatever it holds: it never needed a message to stand.
   */
  private async restorePauses(): Promise<void> {
    const file = await readBreakerFile(this.files.breakerPath);
    const held = await this.held.list();
    // With one that cannot be read, no pause is known to hold nothing.
    const whole = held.length === (await this.held.count());
    for (const r of file.pauses) {
      const { from, told, ...pause } = r;
      // A pause idle notices tripped holds no message of its own, and is kept all the same.
      if (pause.wake !== true && whole && !held.some((h) => h.reason === "breaker" && h.device === pause.peer && h.pause !== undefined && h.pause.at === pause.at)) {
        for (const to of told) this.pendingLifts.add(to);
        continue;
      }
      this.breaker.restore(pause);
      this.pauseFrom.set(pause.peer, { from, told: new Set(told), announced: true });
    }
    for (const [peer, at] of Object.entries(file.released)) this.breaker.restoreRelease(peer, at);
    for (const [peer, times] of Object.entries(file.counts)) this.breaker.restoreCounts(peer, times);
    for (const [peer, times] of Object.entries(file.wakes)) this.breaker.restoreWakes(peer, times);
    for (const to of file.lifts) this.pendingLifts.add(to);
    await this.savePauses();
  }

  /**
   * Writes the pauses where `wim held list` reads them (it shows the running ones) and a later
   * process of this session takes them back: a cool-down that ended stays written until its
   * release has run, so a process that exits first leaves it for the next one. One write at a
   * time, each taking the rows when its turn comes, so an older picture never lands last.
   */
  private savePauses(): Promise<void> {
    const run = this.saving.then(() => {
      this.countsChanged = false;
      return savePauses(
        this.files.breakerPath,
        { pauses: this.rowsOf(this.breaker.kept()), released: this.breaker.releases(), lifts: [...this.pendingLifts], counts: this.breaker.counts(), wakes: this.breaker.wakeCounts() },
        this.o.env,
      );
    });
    this.saving = run.catch(ignore);
    return run;
  }

  /**
   * Releases every trusted peer whose cool-down has ended. On the inbound queue only (accept, and
   * the housekeeping pass through onQueue), so nothing is admitted or decided meanwhile.
   */
  private async releaseDue(): Promise<Set<string>> {
    const delivered = new Set<string>();
    // A cool-down's release is used up once it is taken: it waits until held items can be released.
    while (this.unsettled === undefined) {
      const due = this.breaker.takeDue();
      if (due.length === 0) return delivered;
      const taken = due.map((p) => ({ p, record: this.pauseFrom.get(p.peer)! }));
      for (const { p } of taken) this.pauseFrom.delete(p.peer);
      await this.savePauses();
      for (const { p, record } of taken) await this.autoRelease(p, record, delivered);
    }
    return delivered;
  }

  /** Puts a release on the inbound queue from the housekeeping pass, unless one already waits there. */
  private queueRelease(): void {
    if (this.releaseQueued) return;
    this.releaseQueued = true;
    void this.onQueue(async () => {
      this.releaseQueued = false;
      await this.uncertain();
      await this.releaseDue();
      await this.reviewHeld();
    }).catch((e: unknown) => this.log(`wim: housekeeping: ${(e as Error).message}`));
  }

  /**
   * Looks again at what this session holds (SECURITY-MODEL section 7.2), on the inbound queue: on
   * the first pass, whenever the person's policy in mesh.json changed, and every `heldReviewMs`
   * (for feed lines that grew too old, and what the breaker's limits left to wait). What the
   * policy now delivers is delivered, what it now refuses is dropped, and held feed lines past
   * their bound expire. So `wim devices trust <device> --relayed` releases what that device's
   * sessions relayed before it, in every session on this device, within a pass while each runs,
   * and when it next starts otherwise. A release is an automatic delivery like any other: it
   * goes through the breaker's hourly limits, and what they leave waits for the next review.
   */
  private async reviewHeld(): Promise<void> {
    // A mesh.json that cannot be read now is read again on the next pass (a message refuses it meanwhile).
    const config = await this.o.mesh.loadConfig().catch(() => undefined);
    if (config === undefined) return;
    const policy = JSON.stringify(config.policy);
    if (policy === this.reviewedPolicy && this.now() - this.reviewedAt < (this.o.heldReviewMs ?? HELD_REVIEW_MS)) return;
    this.reviewedPolicy = policy;
    this.reviewedAt = this.now();
    this.config = config;
    const items = await this.held.list();
    if (items.length === 0) return;
    const limits = heldFeedLimits(this.config);
    const expired = expiredFeedLines(items, limits, this.now());
    let dropped = 0;
    // decideEach logs an item it could not decide (taken out by another process meanwhile), which then counts for nothing.
    for (const item of expired) dropped += Number(await this.decideEach(item.id, "refuse", "client"));
    if (dropped > 0) this.log(`wim: ${dropped} held feed line${dropped === 1 ? "" : "s"} expired (${expiryText(limits)}), never delivered`);
    const gone = new Set(expired.map((i) => i.id));
    const inRoster = (device: string): boolean => this.roster.devices.some((d) => d.id === device);
    const paused = new Set(this.breaker.pauses().map((p) => p.peer));
    const out = { delivered: 0, refused: 0, waiting: 0 };
    // A held file is fetched as it is released, on this queue: so only while connected (offline it
    // would be delivered unsaved), and a few a review, so a backlog of files never stalls inbound frames.
    let files = 0;
    for (const item of items.filter((i) => !gone.has(i.id))) {
      const now = policyNow(item, this.config, inRoster);
      if (now === "hold") continue;
      if (now === "refuse") {
        out.refused += Number(await this.decideEach(item.id, "refuse", "client"));
        continue;
      }
      const file = item.fileInfo !== undefined;
      if (paused.has(item.device) || this.breaker.headroom(item.device) === 0 || (file && (files >= REVIEW_FILES || !this.online))) {
        out.waiting++;
        continue;
      }
      files += Number(file);
      // Counted as the breaker counts any delivery; one that failed stays held and counts nothing.
      const ok = Number(await this.decideEach(item.id, "approve", "client"));
      this.breaker.count(item.device, ok);
      this.countsChanged = true;
      out.delivered += ok;
    }
    if (out.delivered + out.refused + out.waiting === 0) return;
    this.log(`wim: the policy now delivers ${out.delivered} and refuses ${out.refused} of what was held${out.waiting === 0 ? "" : `; ${out.waiting} more wait for a later review (the breaker's hourly limits, a paused device, or a file fetched only while connected, a few a review)`}`);
  }

  /**
   * A trusted peer's cool-down ended: the breaker already lifted it. Of what it held under that
   * pause, oldest first, at most the per-peer limit is delivered, as a resume by the person would,
   * and counted as delivered; the rest waits for the person, as in 0.1.8. Nothing is delivered for
   * a device the person stopped trusting meanwhile, or one no longer in the roster (revoked). The
   * session is told either way. Never reachable by a message or a tool.
   */
  private async autoRelease(p: Pause, record: PauseEntry, delivered: Set<string>): Promise<void> {
    this.emit("breaker", { peer: record.from, state: "resumed", auto: true });
    this.config = await this.o.mesh.loadConfig();
    const still = isTrusted(this.config, p.peer) && this.roster.devices.some((d) => d.id === p.peer);
    const mine = (await this.held.list()).filter((h) => h.reason === "breaker" && h.device === p.peer && h.pause !== undefined && h.pause.at === p.at);
    // At most the per-peer limit, and no more than is left under the total.
    const most = still ? this.breaker.allowance() : 0;
    let released = 0;
    try {
      for (const item of mine) {
        if (released >= most) break;
        // Each is counted as it is delivered; one that fails stays held, and ends this release.
        // One that is gone (taken out of held/ by another process) is passed over, and so is one
        // that now waits for the person themselves: neither takes a place from the rest.
        const done = await this.decideNow(item.id, "approve", "client").then(
          () => true,
          (e: unknown) => {
            if (!["not_found", "person_only"].includes((e as ClientError).code)) throw e;
            return false;
          },
        );
        if (!done) continue;
        this.breaker.count(p.peer, 1);
        delivered.add(item.id);
        released++;
      }
    } finally {
      this.countsChanged = true;
      await this.notice(record.from, releasedNotice(record.from, p, released, mine.length - released, still ? "limit" : "untrusted"));
    }
  }

  /**
   * Tells the session that sent `id` that this session's breaker holds its device's messages, once
   * a pause. Without waiting for the relay, like a pong; one that cannot be sent is tried again
   * with that session's next held message.
   */
  private tellPaused(pause: Pause, record: PauseEntry, to: string, id: string): void {
    if (record.told.has(to)) return;
    record.told.add(to);
    // A lift still owed from an earlier pause must not follow this one and clear its label.
    this.pendingLifts.delete(to);
    const info: PauseInfo = { state: "paused", rule: pause.rule, count: pause.count, limit: pause.limit, minutes: pause.minutes, until: pause.until, auto: pause.auto };
    // Written first, so a later process of this session still tells this one when the pause is lifted.
    void this.savePauses()
      .then(() => this.post(to, undefined, { kind: "pause", pause: info, reply_to: id }))
      .catch((e: unknown) => {
        record.told.delete(to);
        this.log(`wim: no pause sent to ${to}: ${(e as Error).message}`);
      });
  }

  /** Sends the lifts still owed; one that cannot be sent now stays for the next pass. */
  private async flushLifts(): Promise<void> {
    let sent = 0;
    for (const to of [...this.pendingLifts]) {
      const ok = await this.post(to, undefined, { kind: "pause", pause: { state: "lifted" } }).then(
        () => true,
        (e: unknown) => void this.log(`wim: no pause sent to ${to}: ${(e as Error).message}`),
      );
      if (ok !== true) continue;
      this.pendingLifts.delete(to);
      sent++;
    }
    if (sent > 0) await this.savePauses();
  }

  /**
   * A peer session's breaker holds this device's messages, or lifted that (SPEC section 12). A
   * pause is taken only from a session one of this device's sessions sent to in the last hour, a
   * lift from any session (it can only clear a label); either way only as a label: it changes what
   * a send to that session reports (`held`), never what is sent or delivered. The agent is told
   * when a pause starts, at most once in 10 minutes per peer session.
   */
  private async pausedThere(p: PauseMessage): Promise<void> {
    this.config = await this.o.mesh.loadConfig();
    if (policyLevel(this.config, p.from.device) === "refuse") return;
    const pair = `${p.from.device}/${p.from.session}`;
    const to = this.fromAddress(p);
    if (p.pause.state === "lifted") return this.pausedBy.note(pair, to, p.pause, this.now());
    // One that ended before it came (it waited in a queue) says nothing any more.
    if (p.pause.until <= this.now() || !(await this.sentTo.has(pair))) return;
    await this.pausedBy.note(pair, to, p.pause, this.now());
    // The agent hears it only from a device the person trusts, at most once in 10 minutes per
    // device; for any other the label is enough (the next send's `held` row and `held_note`).
    const last = this.pausedToldAt.get(p.from.device);
    if (!isTrusted(this.config, p.from.device) || (last !== undefined && this.now() - last < PAUSE_TELL_MS)) return;
    this.pausedToldAt.set(p.from.device, this.now());
    await this.notice(to, pausedThereLine(to, p.pause));
  }

  /**
   * A `permit` for this session (SPEC section 12): handed to the code that asks or answers (the
   * `permit` event), never spooled, kept, receipted or shown to an agent. A session with no such
   * code drops it, and no answer is never a yes.
   */
  private async permitted(p: PermitMessage): Promise<void> {
    this.config = await this.o.mesh.loadConfig();
    if (policyLevel(this.config, p.from.device) !== "refuse") this.emit("permit", p, this.fromAddress(p));
  }

  /** Sends one `permit` to one session; the relay's status for it, `unknown` when no such device. */
  async permit(to: string, permit: PermitInfo, ids: { id?: string; reply_to?: string }): Promise<SendResult["status"]> {
    return pingResults(await this.post(to, undefined, { ...ids, kind: "permit", permit }))[0]!.status;
  }

  // ---- tasks ----

  private async tasks(): Promise<Record<string, TaskRecord>> {
    const raw = (await readUndamaged(this.files.tasksPath)) as Record<string, TaskRecord> | undefined;
    return typeof raw === "object" && raw !== null ? raw : {};
  }

  private async recordTask(id: string, from: string, at: number): Promise<void> {
    const cutoff = this.now() - 2 * LIMITS.taskDeadlineMaxMs;
    const kept = Object.fromEntries(Object.entries(await this.tasks()).filter(([, t]) => t.at > cutoff));
    await writeJson(this.files.tasksPath, { ...kept, [id]: { from, at } }, this.o.env);
  }

  /** Who may answer each task this session sent: `device/session` pairs, or anyone for `*`. A record that cannot be read is an error, never an empty one: a change would write over it. */
  private async sentTasks(): Promise<Record<string, SentTask>> {
    const raw = await readJson(this.files.sentTasksPath);
    if (raw === undefined) return {};
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      throw new Error(`Cannot read the record of sent tasks: ${this.files.sentTasksPath}`);
    }
    // A damaged entry is left out, and goes with the next change: thrown for, it would refuse every new
    // task from then on, though the other entries are good.
    return Object.fromEntries(
      Object.entries(raw).filter(([, value]) => {
        const task = value as Partial<SentTask> | null;
        return task && typeof task.at === "number" && typeof task.any === "boolean" && Array.isArray(task.addressees) && task.addressees.every((a) => typeof a === "string");
      }),
    ) as Record<string, SentTask>;
  }

  private async recordSentTask(id: string, to: string[]): Promise<void> {
    const addressees = new Set<string>();
    for (const a of to) {
      if (isRoom(a)) {
        // A room's members at send time, as the peer rows list them.
        for (const p of this.peers.values()) if (p.rooms.includes(a)) addressees.add(this.pairOf(p.address));
      } else if (a !== "*") addressees.add(this.pairOf(a));
    }
    const cutoff = this.now() - 2 * LIMITS.taskDeadlineMaxMs;
    const task: SentTask = { at: this.now(), any: to.includes("*"), addressees: [...addressees], to: to[0]! };
    await this.changeSentTasks((all) => ({ ...Object.fromEntries(Object.entries(all).filter(([, t]) => t.at > cutoff)), [id]: task }));
  }

  /**
   * Changes the record of sent tasks, one change after the other: a task goes out while another's
   * result comes in, and each writes the whole file. A queue of its own, not `serially`: a send there
   * can wait for the relay, and what comes in would wait behind it. `change` gives undefined for none.
   */
  private changeSentTasks(change: (all: Record<string, SentTask>) => Record<string, SentTask> | undefined): Promise<void> {
    const run = this.sentTasksChanged.then(async () => {
      const next = change(await this.sentTasks());
      if (next !== undefined) await writeJson(this.files.sentTasksPath, next, this.o.env);
    });
    this.sentTasksChanged = run.catch(ignore);
    return run;
  }

  /**
   * The relay answered for a sent task. One it refused, or that no session took, has no result to come:
   * its record goes. Else the board names a session that did take it. A send with no answer keeps its
   * record, since the task may have gone out.
   */
  private taskSent(id: string, taken: readonly string[]): Promise<void> {
    return this.changeSentTasks((all) => {
      const { [id]: task, ...rest } = all;
      if (task === undefined) return undefined;
      if (taken.length === 0) return rest;
      // A room or `*` stands for whoever took it.
      return task.to === undefined || !task.to.includes("@") || taken.includes(task.to) ? undefined : { ...all, [id]: { ...task, to: taken[0]! } };
    });
  }

  private pairOf(address: string): string {
    const at = address.indexOf("@");
    const device = this.roster.devices.find((d) => d.name === address.slice(at + 1));
    return `${device?.id ?? "?"}/${address.slice(0, at)}`;
  }

  /** Whether a message is a result nobody asked its sender for. */
  private async isUnsolicited(p: Message): Promise<boolean> {
    return p.kind === "result" && !(await this.solicited(p.reply_to, p.from.device, p.from.session));
  }

  /**
   * A result answers a task only from one of that task's addressees (revision 4, M3). A fault of the
   * machine's holds the result back until it passes (inboundFailed). With a damaged record it is
   * delivered as unsolicited: it would be given up on after three attempts otherwise.
   */
  private async solicited(taskId: string, device: string, session: string): Promise<boolean> {
    const all = await this.sentTasks().catch((error: unknown) => {
      if (localFault(error)) throw error;
      return {} as Record<string, SentTask>;
    });
    const task = all[taskId];
    return task !== undefined && (task.any || task.addressees.includes(`${device}/${session}`));
  }

  /** A result came for a task this session sent: the board no longer shows the session as waiting for it. */
  private async taskAnswered(taskId: string): Promise<void> {
    await this.changeSentTasks((all) => (all[taskId] === undefined || all[taskId].answered !== undefined ? undefined : { ...all, [taskId]: { ...all[taskId], answered: this.now() } }));
  }

  // ---- sending ----

  private sealBase(to: string[]) {
    return {
      roster: this.roster,
      sender: { deviceId: this.device.id, keyring: this.device.keyring },
      session: this.state.name,
      sid: this.state.sid,
      to,
      seq: this.state.seq + 1,
      at: this.now(),
    };
  }

  /**
   * What to seal with (SPEC section 6b): the newest usable prekey of each recipient device, this
   * device's own for its sibling sessions, and the own one again as the header's `pk`. `missing`
   * lists the recipient devices (recovery records aside, which get no box) with no usable prekey:
   * a v0.1 client, or one offline for over 48 hours.
   *
   * When any device is missing, a message goes in the v0.1 format for everyone: no `pk` and only
   * scheme 1 boxes. A v0.1 client parses the whole frame strictly and drops it for a `pk` or for
   * any scheme 2 box, its own box being a v0.1 one or not, so a mixed frame would never reach it.
   * One frame per format is not possible: the frame is signed over every box, and receivers drop
   * a second frame with the same id or seq as a replay. The send reports it as `unprotected`.
   *
   * A card always carries the prekeys (`card`): cards are how upgraded devices learn each other's
   * prekeys, and a downgraded card would leave a mixed mesh with no forward secrecy at all. A v0.1
   * client drops such a card, so it misses that session's labels and nothing else.
   *
   * A device that refuses v0.1 boxes (`strict`) never falls back either: it seals as from 1.0.
   */
  private keysFor(ids: readonly string[], card = false, strict = false): { keys: { prekeys: Record<string, Prekey>; prekey?: Prekey }; missing: string[] } {
    const own = this.prekeys.current();
    const prekeys = this.peerKeys.forSend(this.roster, ids);
    if (own !== undefined && ids.includes(this.device.id)) prekeys[this.device.id] = own;
    const acting = new Set(this.roster.devices.filter((d) => !isRecoveryName(d.name)).map((d) => d.id));
    const missing = ids.filter((id) => acting.has(id) && !Object.hasOwn(prekeys, id));
    if (missing.length > 0 && !card && !strict) return { keys: { prekeys: {} }, missing };
    return { keys: own === undefined ? { prekeys } : { prekeys, prekey: own }, missing };
  }

  /** Recipient device ids that a frame seals to without forward secrecy (scheme 1 boxes). */
  private legacyIds(frame: SendFrame): string[] {
    return Object.entries(frame.boxes)
      .filter(([, box]) => !("s" in box))
      .map(([id]) => id);
  }

  /** The device ids a send needs boxes for, and the addresses no device in the roster answers to. */
  private recipients(to: string[]): { ids: string[]; unknown: string[] } {
    if (GROUP(to)) return { ids: this.roster.devices.map((d) => d.id), unknown: [] };
    const ids = new Set<string>();
    const unknown: string[] = [];
    for (const a of to) {
      const device = this.roster.devices.find((d) => d.name === a.slice(a.indexOf("@") + 1));
      if (device === undefined) unknown.push(a);
      else ids.add(device.id);
    }
    return { ids: [...ids], unknown };
  }

  /**
   * Validates addresses: `name@device`, `#room` or `*`, without repeats. A bare session name is
   * never resolved, not even when one session carries it: a device gone for good can still list
   * the same name as a live one. With `known` (the addresses this session knows), the refusal
   * names the sessions a bare name could mean, and says when there are several.
   */
  static parseTo(to: string | readonly string[], known: readonly string[] = []): string[] {
    const list = (typeof to === "string" ? to.split(",") : [...to]).map((a) => a.trim()).filter((a) => a !== "");
    if (list.length === 0) throw new ClientError("no recipient", "bad_address");
    for (const a of list) {
      if (a !== "*" && !isRoom(a) && !sessionAddressSchema.safeParse(a).success) throw new ClientError(notAnAddress(a, known), "bad_address");
    }
    return [...new Set(list)];
  }

  /** Every session address this session knows, for parseTo's refusal of a bare name. */
  private knownAddresses(): string[] {
    return [...this.peers.values()].map((p) => p.address);
  }

  /** Seals and sends, then waits briefly for the relay's per-recipient statuses. */
  async send(toInput: string | readonly string[], text: string | undefined, opts: SendOptions = {}): Promise<SendOutcome> {
    return this.recordSend(await this.post(toInput, text, opts), text, opts);
  }

  /** What a sent message adds to the post: the breaker's count and history. Not async (see publishCard). */
  private recordSend(out: Awaited<ReturnType<MeshSession["post"]>>, text: string | undefined, opts: SendOptions): Promise<SendOutcome> {
    if (out.sent === undefined) {
      // Nothing reached the relay: every address was one no device answers to. History says so too.
      const outcome = { id: out.id, results: out.local };
      return this.history
        .append(this.sentEntry(out.id, out.local.map((r) => r.to).join(","), this.now(), out.local, text, opts))
        .catch((e: unknown) => this.log(`wim: history: ${(e as Error).message}`))
        .then(() => outcome);
    }
    const { id, routed, frame, missing, sent } = out;
    for (const a of routed) if (!isRoom(a) && a !== "*") this.breaker.noteSent(this.pairOf(a).split("/")[0]!, (text ?? "").length);
    const name = (d: string): string => this.roster.devices.find((r) => r.id === d)!.name;
    const unprotected = this.legacyIds(frame).map(name);
    // Missing devices were sealed scheme 1 boxes (the window) or skipped (a device that refuses them).
    const outcome: SendOutcome = {
      id,
      results: [...out.local, ...sent.results],
      ...(missing.length > 0 ? { ...(unprotected.length > 0 ? { unprotected } : {}), no_prekey: missing.map(name) } : {}),
    };
    // Where the relay put it for each recipient (routed or queued), so history can say so until a
    // receipt comes, and each address no device answers to (unknown, never sent on), so `peer` names
    // every requested address and a filter on one of them finds the send.
    return this.history.append(this.sentEntry(id, [...out.local.map((r) => r.to), ...routed].join(","), frame.at, [...out.local, ...sent.results], text, opts))
      // Bookkeeping only: the relay took the message, so a failure here never fails the send (a
      // caller that read it as one would send again, as `wim alerts` retries do).
      .catch((e: unknown) => this.log(`wim: history: ${(e as Error).message}`))
      .then(() => this.sentTo.note(this.sessionsOf(routed)).catch((e: unknown) => this.log(`wim: sent-to: ${(e as Error).message}`)))
      .then(() => this.heldRows(outcome));
  }

  /** The history entry for a send: what went where, with each recipient's status when it was sent. */
  private sentEntry(id: string, peer: string, at: number, results: readonly SendResult[], text: string | undefined, opts: SendOptions): HistoryEntry {
    return {
      dir: "out",
      peer,
      id,
      kind: opts.kind ?? "msg",
      at,
      sent: results.map((r) => ({ to: r.to, status: r.status })),
      // A session that keeps no message text keeps none of what it sends either (an answer can quote files).
      text: this.redacting ? "" : (text ?? ""),
      ...(this.redacting ? { redacted: true as const } : {}),
      ...(opts.reply_to === undefined ? {} : { reply_to: opts.reply_to }),
      ...(opts.status === undefined ? {} : { status: opts.status }),
      ...(opts.file === undefined ? {} : { file: { name: opts.file.name, size: opts.file.size, mime: opts.file.mime } }),
      ...(opts.relayed === true ? { relayed: true as const } : {}),
    };
  }

  /**
   * The peer sessions (`deviceId/session`) a send reached, as far as this session knows them: each
   * named session, each member of a named room, every other session for `*`. A `pause` counts
   * only from one of them, a room member's included.
   */
  private sessionsOf(routed: readonly string[]): string[] {
    const pairs = new Set<string>();
    for (const a of routed) {
      if (a === "*" || isRoom(a)) {
        for (const p of this.peers.values()) if (a === "*" || p.rooms.includes(a)) pairs.add(this.pairOf(p.address));
      } else pairs.add(this.pairOf(a));
    }
    return [...pairs];
  }

  /** Routed or queued rows whose session said its breaker holds this device's messages, reported as `held`. */
  private async heldRows(outcome: SendOutcome): Promise<SendOutcome> {
    const paused = await this.pausedBy.active();
    const results = outcome.results.map((r): SendRow => {
      const e = r.status === "routed" || r.status === "queued" ? paused[this.pairOf(r.to)] : undefined;
      if (e === undefined) return r;
      return { to: r.to, status: "held", relay: r.status as "routed" | "queued", breaker: breakerOf(e) };
    });
    const queued = results.filter((r) => r.status === "queued").map((r) => r.to);
    return queued.length === 0 ? { ...outcome, results } : this.cardsOpened.then(() => ({ ...outcome, results, ...this.standbyOf(queued) }));
  }

  /** The `standby` field of a send: those of these queued recipients that check in, once the cards that came are read. */
  private standbyOf(queued: readonly string[]): { standby?: Standby[] } {
    const rows = new Map(this.knownPeers().map((p) => [p.address, p.checkIn]));
    const standby = queued.flatMap((to) => (rows.get(to) === undefined ? [] : [{ to, every: rows.get(to)!.every }]));
    return standby.length === 0 ? {} : { standby };
  }

  /**
   * Seals one frame, puts it on the wire and waits for the relay's `sent`. `local` holds the
   * addresses no roster device answers to; `sent` is absent when nothing was left to send. What a
   * message adds on top (history, the breaker's count) is `send`'s; pings and pongs go through
   * here alone.
   */
  private async post(
    toInput: string | readonly string[],
    text: string | undefined,
    opts: Outgoing,
  ): Promise<{ id: string; local: SendResult[]; sent?: undefined } | { id: string; local: SendResult[]; routed: string[]; frame: SendFrame; missing: string[]; sent: SentFrame }> {
    const to = MeshSession.parseTo(toInput, this.knownAddresses());
    const { ids, unknown } = this.recipients(to);
    const local = unknown.map((a) => ({ to: a, status: "unknown" as const }));
    const id = opts.id ?? ulid(this.now());
    const routed = to.filter((a) => !unknown.includes(a));
    if (routed.length === 0) return { id, local };
    // Before the queue, so the sends behind it (a pong, a pause) never wait on this one. Only when
    // a prekey is missing: a send that needs no wait awaits nothing here, so it enters the queue
    // at once. Sends that do wait, wait at the same time, then enter the queue in the order they
    // were made (prewaits): two made together keep their order, and neither waits longer than
    // its own answer time plus what is left of the other's. The client's own pause and pong never
    // wait: a lift the housekeeping pass retries would hold up every pass.
    const own = opts.kind === "pause" || opts.kind === "pong";
    const unkeyed = GROUP(routed) || own ? [] : this.keysFor(ids, false, true).missing;
    if (unkeyed.length > 0) {
      const turn = this.prewaits;
      let done!: () => void;
      this.prewaits = new Promise<void>((resolve) => (done = resolve));
      try {
        if (await this.refusesLegacy()) await this.prekeysArrive(unkeyed);
        await turn;
      } finally {
        // In the same turn as the queue is entered below, so the next one cannot get in first.
        done();
      }
    }
    // From seal to wire, one send at a time: the seq is read when sealing and saved before the
    // frame goes out, so an overlapping send would reuse it or overtake it, and the receiver
    // would drop one as a replay.
    let retried = false;
    const { frame, missing, answer: answering } = await this.serially(async () => {
      const strict = await this.refusesLegacy();
      let sealed = await this.seal(id, routed, ids, text, opts, strict);
      const link = await this.ready(this.answerMs);
      if (sealed.missing.length > 0) {
        // A device with no prekey may only be unknown so far: read what sibling sessions learned
        // and the first cards page of this connection, then seal again (same id and seq). A
        // strict direct send did that before the queue (prekeysArrive), and the client's own pause
        // and pong never wait, in or out of the window, so nothing is waited for twice.
        if ((!strict || GROUP(routed)) && !own) {
          await this.peerKeys.reload();
          let timer: NodeJS.Timeout | undefined;
          await Promise.race([this.cardsIn, new Promise<void>((resolve) => (timer = setTimeout(resolve, this.answerMs)))]);
          clearTimeout(timer);
        }
        if (sealed.frame === undefined || Object.keys(this.peerKeys.forSend(this.roster, sealed.missing)).length > 0) sealed = await this.seal(id, routed, ids, text, opts, strict, true);
      }
      // Only a strict direct send that still waits on a prekey leaves no frame, and its last seal refused it.
      await this.save({ seq: sealed.frame!.seq });
      // Recorded before sending, so a quick answer already finds its task.
      if (opts.kind === "task") await this.recordSentTask(id, routed);
      // Before the frame goes out, so its receipts are known as this session's.
      this.noteSentId(id, routed);
      return {
        frame: sealed.frame!,
        missing: sealed.missing,
        answer: this.sendFrame(link, sealed.frame!, id, () => {
          retried = true;
        }),
      };
    });
    const answer = await answering;
    if (opts.kind === "task") {
      const taken = answer.t === "error" ? [] : (answer as SentFrame).results.filter((r) => accepted(r.status)).map((r) => r.to);
      // A refused retry says nothing about the first try, which may have arrived: the record stays.
      if (!retried || taken.length > 0) await this.taskSent(id, taken).catch(ignore);
    }
    if (answer.t === "error") throw relayRefusal("the relay refused the send", answer);
    return { id, local, routed, frame, missing, sent: answer as SentFrame };
  }

  /**
   * A direct send from a device that refuses v0.1 boxes waits, at most the answer timeout, for the
   * first cards page and for the prekey of each recipient device in `missing` (none yet): a session
   * that came online a moment ago may not have published its card, and without its prekey the
   * send is refused (SPEC section 6b). Outside the one-at-a-time queue of `post`, so nothing else
   * this session sends waits behind it. A broadcast or room send skips such a device instead.
   */
  private async prekeysArrive(missing: readonly string[]): Promise<void> {
    await this.ready(this.answerMs);
    await this.peerKeys.reload();
    let timer: NodeJS.Timeout | undefined;
    let allKnown!: () => void;
    const keyed = new Promise<void>((resolve) => (allKnown = resolve));
    const check = (): void => void (Object.keys(this.peerKeys.forSend(this.roster, missing)).length === missing.length && allKnown());
    this.prekeyWaits.add(check);
    check();
    await Promise.race([Promise.all([this.cardsIn, keyed]), new Promise<void>((resolve) => (timer = setTimeout(resolve, this.answerMs)))]);
    clearTimeout(timer);
    this.prekeyWaits.delete(check);
  }

  /**
   * Pings sessions (`wim ping`, SPEC section 12) and waits up to `waitMs` for their pongs. Each
   * row is a pinged address with the relay's status for it and, when its pong came back, the round
   * trip in milliseconds. Only sessions: a ping is never sent to `*` or a room.
   */
  async ping(targets: string | readonly string[], waitMs: number): Promise<PingRow[]> {
    const to = MeshSession.parseTo(targets, this.knownAddresses());
    if (to.some((a) => a === "*" || isRoom(a))) throw new ClientError("a ping names sessions (name@device), never * or a room", "bad_address");
    const id = ulid(this.now());
    const asked = new Map(to.map((a) => [this.pairOf(a), a]));
    const pongs = new Map<string, number>();
    const started = this.now();
    let answered!: () => void;
    const all = new Promise<void>((resolve) => (answered = resolve));
    // Until the relay says which pings it routed, every pinged session is waited on.
    let waiting: readonly string[] = to;
    const check = (): void => (waiting.every((a) => pongs.has(a)) ? answered() : undefined);
    this.pongWaiters.set(id, (device, session) => {
      const address = asked.get(`${device}/${session}`);
      if (address === undefined || pongs.has(address)) return;
      pongs.set(address, this.now() - started);
      check();
    });
    try {
      let results: SendResult[];
      try {
        results = pingResults(await this.post(to, undefined, { kind: "ping", id }));
      } catch (error) {
        // The relay went away before it said where the ping went: a pong that came anyway counts.
        if (!(error instanceof WireError) || !["closed", "offline", "timeout"].includes(error.code)) throw error;
        return to.map((a) => (pongs.has(a) ? { to: a, status: "routed", ms: pongs.get(a)! } : { to: a, status: "lost" }));
      }
      waiting = results.filter((r) => r.status === "routed").map((r) => r.to);
      check();
      // A connection lost while waiting ends the wait: what has not answered by then is not silent.
      // The relay's `sent` came over the current link with no I/O since, so there is one.
      let lost = false;
      let timer: NodeJS.Timeout | undefined;
      const gone = this.link!.closed.then(() => void (lost = true));
      await Promise.race([all, gone, new Promise<void>((resolve) => (timer = setTimeout(resolve, waitMs)))]);
      clearTimeout(timer);
      return to.map((a) => {
        const row = pingRow(a, results, pongs);
        return lost && row.ms === undefined && row.status === "routed" ? { to: a, status: "lost" } : row;
      });
    } finally {
      this.pongWaiters.delete(id);
    }
  }

  /**
   * A roll call (SPEC section 12): pings, in one send, every target the relay lists as connected,
   * and classes each target answered, silent or unknown (`probeRows`). A target that is not
   * connected is not pinged. At most one probe per session every PROBE.everyMs.
   */
  async rollCall(targets: readonly ProbeTarget[], waitMs: number): Promise<ProbeRow[]> {
    const now = this.now();
    if (this.lastProbe !== undefined && now - this.lastProbe < PROBE.everyMs) {
      throw new ClientError(`one probe per session every ${PROBE.everyMs / 1000} s: try again in ${Math.ceil((PROBE.everyMs - (now - this.lastProbe)) / 1000)} s`, "limited");
    }
    this.lastProbe = now;
    let ask = targets.filter((t) => t.connected && t.address !== this.address).map((t) => t.address);
    const unkeyed = new Set<string>();
    let asked: PingRow[] = [];
    // On a device that refuses v0.1 boxes, a direct send naming a device with no prekey is refused
    // whole (SPEC section 6b): such targets are left out of the one send and said as not asked.
    if (ask.length > 0 && (await this.refusesLegacy())) {
      const deviceOf = (a: string): string => this.pairOf(a).split("/")[0]!;
      const ids = [...new Set(ask.map(deviceOf))];
      let missing = this.keysFor(ids, false, true).missing;
      if (missing.length > 0) {
        await this.prekeysArrive(missing);
        missing = this.keysFor(ids, false, true).missing;
      }
      for (const a of ask) if (missing.includes(deviceOf(a))) unkeyed.add(a);
      ask = ask.filter((a) => !unkeyed.has(a));
    }
    // A relay lost while asking makes the unanswered rows unknown, not silent (`ping`).
    if (ask.length > 0) asked = await this.ping(ask, waitMs);
    return probeRows(targets, asked, this.address, waitMs, unkeyed);
  }

  private serially<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.sending.then(fn);
    this.sending = run.then(() => undefined, () => undefined);
    return run;
  }

  /**
   * Seals a message at the next seq; the secrets check and the protocol limits refuse here. On a
   * device that refuses v0.1 boxes (`strict`), a direct send naming a device with no prekey has no
   * frame until `last`, the seal after waiting for prekeys, which refuses it (SPEC section 6b,
   * from 1.0); a broadcast or room send skips such a device.
   */
  private async seal(id: string, routed: string[], ids: string[], text: string | undefined, opts: Outgoing, strict: boolean, last = false): Promise<{ frame?: SendFrame; missing: string[] }> {
    // A ping, pong, pause or permit is the client's own, never written while handling anything (SPEC section 6a).
    const derived = opts.kind === "ping" || opts.kind === "pong" || opts.kind === "pause" || opts.kind === "permit" ? false : await this.isDerived();
    const { keys, missing } = this.keysFor(ids, false, strict);
    if (strict && !GROUP(routed) && missing.length > 0) {
      if (!last) return { missing };
      throw new ClientError(refusedLine(missing.map((d) => this.roster.devices.find((r) => r.id === d)!.name)), "invalid");
    }
    try {
      const frame = await sealMessageWith({
        ...this.sealBase(routed),
        ...keys,
        ...(strict ? { legacy: false } : {}),
        id,
        kind: opts.kind ?? "msg",
        ...(text === undefined ? {} : { text }),
        ...(opts.reply_to === undefined ? {} : { reply_to: opts.reply_to }),
        ...(opts.deadline === undefined ? {} : { deadline: opts.deadline }),
        ...(opts.status === undefined ? {} : { status: opts.status }),
        ...(opts.file === undefined ? {} : { file: opts.file }),
        ...(opts.pause === undefined ? {} : { pause: opts.pause }),
        ...(opts.permit === undefined ? {} : { permit: opts.permit }),
        recipients: ids,
        ...(opts.relayed === true ? { relayed: true } : {}),
        ...(derived ? { derived: true } : {}),
        ...(opts.allowSecrets === true ? { allowSecrets: true } : {}),
      });
      return { frame, missing };
    } catch (error) {
      const message = (error as Error).message.replace(/^sealMessage: /, "");
      if (/secret/.test(message)) throw new ClientError(`refused: ${message}. ${SECRET_OVERRIDE}`, "secret");
      throw new ClientError(`refused: ${message}`, "invalid");
    }
  }

  /**
   * Puts a sealed frame on the wire and waits for `sent`. If the connection drops first, the
   * same frame goes again once reconnected: the relay accepts a repeat of an id from its own
   * sender, and receivers drop the copy by id. `retry` is called before it goes again.
   */
  private async sendFrame(link: Link, frame: SendFrame, id: string, retry: () => void): Promise<RelayFrame> {
    const match = (f: RelayFrame): boolean => (f.t === "sent" && f.id === id) || errorFor(id)(f);
    try {
      return await link.request(frame, match, this.answerMs);
    } catch (error) {
      if ((error as WireError).code !== "closed") throw error;
      retry();
      this.log(`wim: the connection dropped while sending ${id}; sending again after reconnecting`);
      return (await this.ready(this.answerMs)).request(frame, match, this.answerMs);
    }
  }

  /** Sends a task and waits for its result; `pending` when none arrives in time. */
  async ask(to: string, task: string, timeoutMs: number): Promise<{ result?: AskResult; pending?: true; task_id: string; results: SendRow[] }> {
    const id = ulid(this.now());
    let resolveResult!: (v: AskResult) => void;
    const got = new Promise<AskResult>((r) => (resolveResult = r));
    const waiter = (p: Plaintext & { kind: "result" }, from: string, framed: { rendered: string; informs?: true }): void => {
      // It takes one: a second result, also one that comes before the send is over, is for the inbox.
      this.askWaiters.delete(id);
      resolveResult({ from, device: p.from.device, at: p.at, status: p.status, text: p.text, id: p.id, rendered: framed.rendered, ...(framed.informs === true ? { informs: true as const } : {}) });
    };
    this.askWaiters.set(id, waiter);
    try {
      const sent = await this.send(to, task, { kind: "task", id });
      if (!sent.results.some((r) => accepted(r.status))) return { task_id: id, results: sent.results, pending: true };
      let timer: NodeJS.Timeout | undefined;
      // The waiter goes with the timeout itself: a result from here on is for the inbox.
      const timeout = new Promise<undefined>((r) => (timer = setTimeout(() => (this.askWaiters.delete(id), r(undefined)), timeoutMs)));
      const result = await Promise.race([got, timeout]);
      clearTimeout(timer);
      // Text that only informs starts the derived window, as reading it from the inbox does.
      if (result !== undefined) await this.informed([result]);
      return result === undefined ? { task_id: id, results: sent.results, pending: true } : { task_id: id, results: sent.results, result };
    } finally {
      this.askWaiters.delete(id);
    }
  }

  /**
   * Answers what this session received, by its id: a task with its result (`status`), a message or
   * a file with a message to its sender that names it (`reply_to`; `status` is required for a
   * task's result and ignored otherwise). A message counts when it is in this session's history as
   * received from a session: only what was handed to the agent is there (a held item is not, until
   * the person releases it), and never a relayed item (a CI notice is one). Anything else is
   * refused, as before.
   */
  async reply(id: string, status: ResultStatus | undefined, text: string): Promise<SendOutcome> {
    // A delivery writes the spool before the history line: one `inbox` has just shown may still be
    // on its way there. Nothing awaits a reply inside a delivery, so this cannot wait on itself.
    await this.delivering;
    const task = (await this.tasks())[id];
    if (task !== undefined) {
      if (status === undefined) throw new ClientError(`a reply to task ${id} needs a status for its result: done, failed, declined or timeout`, "invalid");
      return this.send(task.from, text, { kind: "result", reply_to: id, status });
    }
    const got = await this.history.find(id);
    if (got?.dir === "in" && (got.kind === "msg" || got.kind === "file") && got.relayed !== true) return this.send(got.peer, text, { reply_to: id });
    throw new ClientError(`no task, message or file ${id} was received by this session: reply answers a task, message or file that inbox showed, by its id; to write to a session, use send with its address`, "not_found");
  }

  /**
   * Arms one idle notice for each session address, recorded in `watches.json` first, so the notice
   * is taken when it comes, and sent to the relay (at the next `ready` when offline). Rooms, `*`
   * and anything else are not armed, nor a new address past the relay's limit of open watches; a
   * watch with no notice lapses after 12 hours. Answers what is watched and until when, and a
   * note for the send's result about anything not armed.
   */
  async notifyWhenIdle(addresses: readonly string[]): Promise<{ watching: Array<{ to: string; until: number }>; note?: string }> {
    // This session's own address, or one the relay's rows give its session id: a session never
    // watches itself, so its own presence can never wake it.
    const self = (of: string): boolean => of === this.address || this.peers.get(of)?.sid === this.state.sid;
    const valid = [...new Set(addresses.filter((of) => sessionAddressSchema.safeParse(of).success))];
    const wanted = valid.filter((of) => !self(of));
    const skipped = [...new Set(addresses.filter((of) => !valid.includes(of)))];
    const notes = skipped.length === 0 ? [] : [`Idle notices are for name@device only, so none is armed for ${skipped.map((a) => sanitizeForDisplay(a)).join(", ")}.`];
    if (wanted.length < valid.length) notes.push("A session cannot watch itself, so none is armed for its own address.");
    let armed: Armed;
    try {
      armed = await this.watches.arm(wanted.map((of) => ({ of, sid: this.peers.get(of)?.sid })));
    } catch (error) {
      this.log(`wim: watches: ${(error as Error).message}`);
      return { watching: [], note: [`no idle notice armed: this session could not record the watch (${(error as Error).message})`, ...notes].join(" ") };
    }
    if (armed.refused.length > 0) {
      notes.push(`This session already watches ${LIMITS.notifyIdlePerSession} sessions, the most it may, so none is armed for ${armed.refused.join(", ")} (a watch ends at its notice, or 12 hours after the arm).`);
    }
    for (const w of armed.watching) this.sendArm(w.of);
    return { watching: armed.watching.map((w) => ({ to: w.of, until: w.until })), ...(notes.length === 0 ? {} : { note: notes.join(" ") }) };
  }

  async rename(name: string): Promise<string> {
    if (sessionName(name, this.state.kind) !== name) throw new ClientError(`the name ${name} is kept for \`wim approvals serve\`, which shows other devices' permission requests: choose another one`, "name_kind");
    // In turn with a question for this session's row, which names it by the name it has (inRoomAfterAll).
    return this.roomTurn(async () => {
      const link = await this.ready();
      const me = this.roster.devices.find((d) => d.id === this.device.id)!;
      const want = `${name}@${me.name}`;
      // Written first, as a room is: without an answer, mail that the relay took for the new name is this session's
      // too. One more than FORMERLY_MAX for now: giveUp leaves the oldest out once the outcome is known.
      const isNew = want !== this.address;
      const undo = (): Promise<void> => this.save({ formerly: this.state.formerly!.filter((f) => f.until !== ASKED_FOR) });
      if (isNew) {
        await this.save({ formerly: [...(this.state.formerly ?? []), { address: want, until: ASKED_FOR }] }).catch(async (error: unknown) => {
          // Not asked for, then. One of the two files may have it all the same.
          await undo().catch(ignore);
          throw error;
        });
      }
      // A card under way carries the name it has now, which the relay refuses once it gave the new one: it goes first.
      await overWithin(this.carding, this.answerMs);
      const answer = await this.askInTurn(link, { t: "rename", name }, (f) => f.t === "peer" && f.peer.sid === this.sid && f.peer.address === want);
      if (answer.t === "error") {
        if (isNew) await undo();
        throw relayRefusal("rename refused", answer);
      }
      await this.save({ name, address: want, ...this.renamedTo(name), ...this.giveUp(want) });
      return want;
    });
  }

  /**
   * What a rename to `name` saves beside it. The first name is kept across renames, so a restart that asks for
   * it again finds this session (renamedHere). `asked` is saved at every ready, which a rename waits for.
   */
  private renamedTo(name: string): { asked: string; origin: string } {
    return { asked: name, origin: this.state.origin ?? this.state.asked! };
  }

  /**
   * Fresh peer rows from the relay. Card fields are shown to an agent only for devices the person
   * delivers from; the person's own pane (`forPane`) sees every card (revision 4, M1). `lines`: withCard.
   */
  async listPeers(opts: { forPane?: boolean; lines?: boolean } = {}): Promise<PeerRow[]> {
    const link = await this.ready();
    const answer = await link.peers(this.answerMs);
    this.config = await this.o.mesh.loadConfig();
    // Every page of cards is read, and the cards that came before this answer: a command that lists once has no later look.
    // Bounded: a card whose opening stalls (a signer that does not answer) holds up no listing.
    await this.allCardsRead(link);
    return answer.peers.map((p) => this.withCard(p, opts.forPane === true, opts.lines));
  }

  /** How a SendMessage target would be treated (the plugin's `_internal` op `route`). */
  async route(to: string): Promise<{ mesh: boolean; policy: Policy | null }> {
    if (isRoom(to as unknown)) {
      // A room reaches every device, so it is `deliver` only if every acting device is.
      this.config = await this.o.mesh.loadConfig();
      const all = this.roster.devices.filter((d) => !isRecoveryName(d.name)).every((d) => {
        const level = policyLevel(this.config, d.id);
        return level === "deliver" || level === "deliver-relayed";
      });
      return { mesh: true, policy: all ? "deliver" : "hold" };
    }
    if (!sessionAddressSchema.safeParse(to).success) return { mesh: false, policy: null };
    const device = this.roster.devices.find((d) => d.name === to.slice(to.indexOf("@") + 1));
    if (device === undefined) return { mesh: false, policy: null };
    this.config = await this.o.mesh.loadConfig();
    return { mesh: true, policy: policyLevel(this.config, device.id) };
  }

  // ---- rooms ----

  /** The last join, leave, rename or question for this session's row. One at a time: the relay's refusal does not say which room it is for. */
  private rooming: Promise<unknown> = Promise.resolve();

  /**
   * Joins a room. It is written down before the relay is asked, and taken out again only when that refused
   * it: mail for a room this session is in and does not list would be acknowledged and dropped, after a stop
   * in between say. One it lists and is not in costs nothing. So it stays after no answer, too.
   */
  joinRoom(room: string): Promise<string[]> {
    return this.inRooms(room, async () => {
      const link = await this.ready();
      this.notIn.rooms.delete(room);
      const { rooms } = this.state;
      const listed = rooms.includes(room);
      if (!listed) {
        // Not written, it is not asked for.
        await this.save({ rooms: [...rooms, room] }).catch((error: unknown) => {
          this.state = { ...this.state, rooms };
          throw error;
        });
      }
      const answer = await this.askInTurn(link, { t: "room.join", room }, (f) => f.t === "room.joined" && f.room === room);
      if (answer.t === "error") {
        // `room_limit` is said of a room it is not in. Another refusal leaves one listed before as it was.
        if (!listed || answer.code === "room_limit") await this.save({ rooms: this.state.rooms.filter((r) => r !== room) });
        throw relayRefusal(`could not join ${room}`, answer);
      }
      return (answer as RoomJoinedFrame).members;
    });
  }

  /** Leaves a room: no longer listed once the relay says so, in this session's own peer row (see joinRoom). */
  leaveRoom(room: string): Promise<void> {
    return this.inRooms(room, async () => {
      const link = await this.ready();
      const answer = await this.askInTurn(link, { t: "room.leave", room }, (f) => f.t === "peer" && f.peer.sid === this.sid && !f.peer.rooms.includes(room));
      if (answer.t === "error") throw relayRefusal(`could not leave ${room}`, answer);
      await this.save({ rooms: this.state.rooms.filter((r) => r !== room) });
    });
  }

  private async inRooms<T>(room: string, change: () => Promise<T>): Promise<T> {
    if (!isRoom(room)) throw new ClientError(`not a room: ${JSON.stringify(room)} (use #name)`, "bad_address");
    return this.roomTurn(change);
  }

  private roomTurn<T>(change: () => Promise<T>): Promise<T> {
    const run = this.rooming.then(change);
    this.rooming = run.catch(ignore);
    return run;
  }

  /**
   * The one way to ask in `roomTurn`: `frame`'s answer, or the relay's refusal of it. Neither names the request
   * it is for. So when none comes in time the connection ends, or a late one would be taken for the next one's.
   */
  private async askInTurn(link: Link, frame: { t: string; [field: string]: unknown }, match: (f: RelayFrame) => boolean): Promise<RelayFrame> {
    try {
      return await link.request(frame, (f) => match(f) || errorFor(frame.t)(f), this.answerMs);
    } catch (error) {
      if ((error as WireError).code === "timeout") link.retire(`${frame.t} was not answered in time`);
      throw error;
    }
  }

  /** The rooms that the relay said on this connection this session is not in: asked once for each. */
  private notIn: { link?: Link; rooms: Set<string> } = { rooms: new Set() };

  /**
   * Whether a verified frame to `to`, refused as for a room that is not listed here, is for this session
   * after all. However that list got wrong, acknowledged the mail would be lost, so the relay says which
   * rooms it has: a rename to the present name changes nothing, and is answered with the session's own row.
   * With no answer it rejects as a local fault does: the frame is not acknowledged, and comes again (a
   * parked one stays). Asked from the inbound queue: nothing that runs in turn here waits for that one.
   */
  private async inRoomAfterAll(to: readonly string[]): Promise<boolean> {
    const rooms = to.filter(isRoom);
    if (rooms.length === 0) return false;
    return this.roomTurn(async () => {
      const listed = (): boolean => rooms.some((r) => this.state.rooms.includes(r));
      // A join that was under way has listed it.
      if (listed()) return true;
      const link = this.link;
      const unsure = (why: string): Error => Object.assign(new Error(`the relay did not say whether this session is in ${rooms.join(" ")}: ${why}`), { code: "EAGAIN" });
      if (link === undefined) throw unsure("not connected");
      if (this.notIn.link !== link) this.notIn = { link, rooms: new Set() };
      if (rooms.every((r) => this.notIn.rooms.has(r))) return false;
      const answer = await this.askInTurn(link, { t: "rename", name: this.state.name }, (f) => f.t === "peer" && f.peer.sid === this.sid).catch((e: unknown) => Promise.reject(unsure((e as Error).message)));
      if (answer.t !== "peer") throw unsure(relayText((answer as ErrorFrame).message));
      await this.save({ rooms: answer.peer.rooms });
      if (listed()) return true;
      for (const r of rooms) this.notIn.rooms.add(r);
      return false;
    });
  }

  /**
   * A room's recent messages, checked like any message but without freshness, shown as history.
   * With `more`, `before` is the cursor that asks for the next older page: the oldest on this
   * page, whether or not its entry is shown (a page can hold only withheld or unreadable ones).
   */
  async roomHistory(room: string, opts: { limit?: number; before?: number } = {}): Promise<{ items: string[]; more: boolean; before?: number }> {
    if (!isRoom(room)) throw new ClientError(`not a room: ${JSON.stringify(room)} (use #name)`, "bad_address");
    const link = await this.ready();
    const frame = { t: "room.history", room, ...(opts.before === undefined ? {} : { before: opts.before }), limit: Math.min(LIMITS.roomHistoryPageMax, Math.max(1, opts.limit ?? 20)) };
    const answer = (await link.request(frame, (f) => (f.t === "room.history" && f.room === room) || errorFor("room.history")(f), this.answerMs)) as RelayFrame;
    if (answer.t === "error") throw relayRefusal(`no history for ${room}`, answer);
    const page = answer as RoomHistoryFrame;
    const top = Math.max(0, ...page.msgs.map((m) => m.msg.roster.seq));
    if (top > this.roster.seq) await this.walk(link, top).catch(() => undefined);
    const items: string[] = [];
    // The person's delivery policy applies to history as to any message: a refused sender's
    // text is not shown, and a held sender's only after the person approves a live message.
    this.config = await this.o.mesh.loadConfig();
    let withheld = 0;
    for (const { cursor, msg } of page.msgs) {
      const r = await this.openFresh(msg, true);
      if (!r.ok || this.senderRefused(msg) !== undefined) continue;
      // A card is addressed to `*` only, and a ping or pong to sessions only (the plaintext
      // schema), so a room never holds one.
      const p = r.value as Message;
      const policy = policyFor(this.config, p.from.device, p.relayed === true);
      if (policy === "refuse") continue;
      if (policy === "hold") {
        withheld++;
        continue;
      }
      const entry = entryOf(p, this.fromAddress(p));
      // A record that cannot be read just now hides no history: the result is shown as one nobody asked for.
      if (await this.isUnsolicited(p).catch(() => true)) entry.unsolicited = true;
      if (p.kind === "file") entry.savedTo = "(not fetched: an earlier file from room history)";
      items.push(`(room history, cursor ${cursor}: an earlier message, not a new one to act on)\n${frameEntry(entry)}`);
    }
    // Only peer text starts the derived window, never this line of the client's own.
    if (items.length > 0) await this.informed();
    if (withheld > 0) items.push(`(room history: ${withheld} earlier message${withheld === 1 ? "" : "s"} not shown, from senders whose messages wait for the person's approval)`);
    // A relay that says `more` for an empty page gives no cursor to go on from.
    const oldest = page.msgs.length === 0 ? undefined : Math.min(...page.msgs.map((m) => m.cursor));
    return { items, more: page.more, ...(page.more && oldest !== undefined ? { before: oldest } : {}) };
  }

  // ---- leases ----

  /** The leases' plain names by key; none when the file cannot be read, which for a change (`changing`) rejects. */
  private async leaseNames(changing = false): Promise<Record<string, string>> {
    const raw = (await readUndamaged(this.o.mesh.leaseNamesPath).catch((error: unknown) => {
      if (changing) throw error;
    })) as Record<string, string> | undefined;
    return typeof raw === "object" && raw !== null ? raw : {};
  }

  private async keyFor(name: string): Promise<string> {
    const key = leaseKey(this.config.mesh, name);
    // Not read now: the lease goes on, and a later one writes the name. Written over, all others would be gone.
    const names = await this.leaseNames(true).catch(() => undefined);
    if (names !== undefined && names[key] !== name) await writeJson(this.o.mesh.leaseNamesPath, { ...names, [key]: name }, this.o.env);
    return key;
  }

  /**
   * Acquires a lease. With `wait`, a held lease is waited for up to `waitMs` (SPEC section 14's
   * `timeout`), else up to `ttlMs` as before. A relay older than `timeout` refuses the frame as
   * malformed (with no `ref`): the acquire is then asked again without it, waiting up to `ttlMs`.
   */
  async acquireLease(name: string, ttlMs: number, wait: boolean, waitMs?: number): Promise<LeaseFrame> {
    const key = await this.keyFor(name);
    const link = await this.ready();
    const timeout = wait ? waitMs : undefined;
    const ask = (withTimeout: boolean): Promise<RelayFrame> =>
      link.request(
        { t: "lease.acquire", key, ttl: ttlMs, ...(wait ? { wait: true } : {}), ...(withTimeout ? { timeout } : {}) },
        (f) => leaseAnswer(key)(f) || (withTimeout && f.t === "error" && f.code === "malformed" && f.ref === undefined),
        (wait ? (withTimeout ? timeout! : ttlMs) : 0) + this.answerMs,
      );
    let answer = await ask(timeout !== undefined);
    if (answer.t === "error") {
      this.log("wim: the relay does not take a lease wait timeout; waiting up to the lease ttl instead");
      answer = await ask(false);
    }
    const lease = answer as LeaseFrame;
    if (lease.status === "granted" && lease.token !== undefined) await this.keepLease(key, lease.token, lease.until);
    return lease;
  }

  /** Renews a lease. A refused renew is checked against the relay's list: a lease this session lost is dropped, and the agent told. */
  async renewLease(name: string, ttlMs: number): Promise<LeaseFrame> {
    const key = await this.keyFor(name);
    const token = this.state.leases[key];
    if (token === undefined) throw new ClientError(`this session does not hold the lease ${JSON.stringify(name)}`, "not_held");
    const link = await this.ready();
    const answer = (await link.request({ t: "lease.renew", key, token, ttl: ttlMs }, leaseAnswer(key), this.answerMs)) as LeaseFrame;
    if (answer.status === "renewed") await this.keepLease(key, token, answer.until);
    // Refused for a bad ttl or the 4-hour cap, the lease is still held: only a lost one is dropped.
    else if (!(await this.stillHeld(link, key, token).catch(() => true))) await this.leaseLost(key, token, "renew");
    return answer;
  }

  async releaseLease(name: string): Promise<LeaseFrame> {
    const key = await this.keyFor(name);
    const token = this.state.leases[key];
    if (token === undefined) throw new ClientError(`this session does not hold the lease ${JSON.stringify(name)}`, "not_held");
    const link = await this.ready();
    const answer = (await link.request({ t: "lease.release", key, token }, leaseAnswer(key), this.answerMs)) as LeaseFrame;
    // Refused, the lease had already ended: the agent learns that what it protected was not its own.
    if (answer.status === "refused") await this.leaseLost(key, token, "release");
    else await this.forgetLease(key, token);
    return answer;
  }

  /** Lease keys this session holds a token for, less those whose `until` has passed (relay clock). */
  private heldLeases(): string[] {
    const until = this.state.leaseUntil ?? {};
    const now = this.relayNow();
    return Object.keys(this.state.leases).filter((k) => !(until[k]! <= now));
  }

  private relayNow(): number {
    return this.now() + this.relayOffset;
  }

  /** Keeps a lease's token and, when the relay gave one, its `until`. */
  private async keepLease(key: string, token: number, until: number | undefined): Promise<void> {
    const { [key]: _old, ...untils } = this.state.leaseUntil ?? {};
    await this.save({ leases: { ...this.state.leases, [key]: token }, leaseUntil: until === undefined ? untils : { ...untils, [key]: until } });
  }

  /** Forgets a lease if this session still has `token` for it; true when it did. */
  private async forgetLease(key: string, token: number): Promise<boolean> {
    if (this.state.leases[key] !== token) return false;
    const { [key]: _t, ...leases } = this.state.leases;
    const { [key]: _u, ...leaseUntil } = this.state.leaseUntil ?? {};
    await this.save({ leases, leaseUntil });
    return true;
  }

  /** Forgets a lost lease and tells the agent, once: only while this session still has that token. */
  private async leaseLost(key: string, token: number, why: LeaseLoss): Promise<void> {
    if (!(await this.forgetLease(key, token))) return;
    await this.notice(this.address, leaseLostLine(await this.leaseShown(key), why));
  }

  /** A lease as a notice names it: its plain name where this device knows it, else its key. */
  private async leaseShown(key: string): Promise<string> {
    return JSON.stringify(sanitizeForDisplay((await this.leaseNames())[key] ?? key));
  }

  /** Whether the relay lists this session as the lease's holder with `token`. */
  private async stillHeld(link: Link, key: string, token: number): Promise<boolean> {
    const f = (await link.request({ t: "lease.list" }, (x) => x.t === "leases", this.answerMs)) as LeasesFrame;
    return f.leases.some((l) => l.key === key && l.holder === this.address && l.token === token);
  }

  /** Drops each lease whose `until` has passed (relay clock), telling the agent: from the housekeeping pass. */
  private async pruneLeases(): Promise<void> {
    const held = new Set(this.heldLeases());
    for (const [key, token] of Object.entries(this.state.leases)) if (!held.has(key)) await this.leaseLost(key, token, "expired");
  }

  /**
   * At each `ready`, asks the relay which leases this session holds (SPEC section 14 sends an
   * expiry only to a connected holder): a token for a lease that ended meanwhile is dropped, and
   * the agent told; one the relay holds for this session that it did not know (a grant after the
   * client gave up waiting) is kept. After a same-project takeover the agent is told, once, which
   * leases came with it. The tokens are taken when the list comes, so a grant after it is kept.
   */
  private checkLeases(link: Link): void {
    const inherit = this.projectTaken;
    if (Object.keys(this.state.leases).length === 0 && !inherit) return;
    this.projectTaken = false;
    this.leaseChecking = link
      .request({ t: "lease.list" }, (f) => f.t === "leases", this.answerMs)
      .then(async (f) => {
        const had = Object.entries(this.state.leases);
        const mine = new Map((f as LeasesFrame).leases.filter((l) => l.holder === this.address).map((l) => [l.key, l]));
        for (const [key, token] of had) {
          const l = mine.get(key);
          // Held under another token, the session was granted it again (a wait it gave up on).
          if (l === undefined) await this.leaseLost(key, token, "away");
        }
        for (const l of mine.values()) await this.keepLease(l.key, l.token, l.until);
        if (!inherit || mine.size === 0) return;
        const names: string[] = [];
        for (const key of mine.keys()) names.push(await this.leaseShown(key));
        await this.notice(this.address, inheritedLeasesLine(names));
      })
      .catch((e: unknown) => {
        // The next `ready` asks again.
        this.projectTaken ||= inherit;
        this.log(`wim: leases not checked: ${(e as Error).message}`);
      });
  }

  /** Current leases with plain names where this device knows them (else the key). */
  async listLeases(): Promise<Array<{ name: string; holder: string; expires_at: number; token: number }>> {
    const link = await this.ready();
    const answer = (await link.request({ t: "lease.list" }, (f) => f.t === "leases", this.answerMs)) as LeasesFrame;
    const names = await this.leaseNames();
    return answer.leases.map((l) => ({ name: names[l.key] ?? l.key, holder: l.holder, expires_at: l.until, token: l.token }));
  }

  // ---- files ----

  /** Uploads a file's encrypted chunks, then sends the `file` message that carries its key. */
  async sendFile(toInput: string | readonly string[], path: string, caption?: string): Promise<SendOutcome> {
    const full = await fs.realpath(resolve(path)).catch(() => undefined);
    if (full === undefined) throw new ClientError(`not a regular file: ${path}`, "not_found");
    const wimHome = resolve(this.o.mesh.dir, "..", "..");
    // Through links like the file itself, so a home reached by a link still guards its credential directories.
    const userHome = this.o.userHome ?? homedir();
    // Each credential directory through its own links too, as the file was resolved.
    const named = [...homeCredentialDirs(userHome), ...credentialDirsFrom(this.o.vars ?? process.env)];
    const envDirs = await Promise.all(named.map(async (d) => ({ ...d, dir: await fs.realpath(d.dir).catch(() => resolve(d.dir)) })));
    const why = unsendable(full, await fs.realpath(wimHome), await fs.realpath(userHome).catch(() => resolve(userHome)), envDirs);
    if (why !== undefined) throw new ClientError(`refusing to send ${path}: ${why}`, "forbidden");
    // Opened once, refusing a link (so a path swapped for one after the check above fails), and
    // checked and read through that one handle. Non-blocking, so a FIFO is refused, not waited on
    // (Windows has neither flag nor FIFOs; `|` reads its missing O_NONBLOCK as 0).
    const flags = fsConstants.O_RDONLY | noFollow(fsConstants) | fsConstants.O_NONBLOCK;
    const handle = await openNoFollow(full, flags);
    if (handle === undefined) throw new ClientError(`not a regular file: ${path}`, "not_found");
    let bytes: Uint8Array;
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) throw new ClientError(`not a regular file: ${path}`, "not_found");
      if (stat.size > LIMITS.blobFileBytes) throw new ClientError(`the file is over ${LIMITS.blobFileBytes / 1024 / 1024} MiB`, "too_large");
      bytes = new Uint8Array(await handle.readFile());
    } finally {
      await handle.close();
    }
    const secrets = secretsInFile(bytes);
    if (secrets.length > 0) throw new ClientError(`refusing to send ${path}: it appears to contain a secret (${secrets.join(", ")})`, "secret");
    const sealed = sealBlob(bytes);
    const link = await this.ready();
    // With the whole size on the first chunk, the relay refuses a file that does not fit before
    // the rest is sent. A relay that does not list `blobSize` refuses the field.
    const size = link === this.sizeLink ? sealed.chunks.reduce((n, c) => n + Math.floor((c.data.length * 3) / 4), 0) : undefined;
    for (const c of sealed.chunks) {
      const answer = (await link.request(
        { t: "blob.put", blob: sealed.blob, index: c.index, last: c.last, n: c.n, data: c.data, ...(c.index === 0 && size !== undefined ? { size } : {}) },
        (f) => (f.t === "blob.stored" && f.blob === sealed.blob && f.index === c.index) || errorFor("blob.put")(f),
        this.answerMs * 3,
      )) as RelayFrame;
      if (answer.t === "error") throw relayRefusal("the relay did not store the file", answer);
    }
    const file: FileInfo = {
      blob: sealed.blob,
      name: wireFileName(basename(full)),
      size: sealed.size,
      mime: mimeFor(full),
      key: sealed.key,
      sha256: sealed.sha256,
      chunks: sealed.chunks.length,
    };
    return this.send(toInput, caption, { kind: "file", file });
  }

  /** Downloads, decrypts and checks a file, and saves it under a name of this client's choosing. */
  private async fetchFile(id: string, file: FileInfo): Promise<string> {
    const link = await this.ready(this.answerMs);
    const chunks: Array<{ index: number; last: boolean; n: string; data: string }> = [];
    for (let index = 0; index < file.chunks; index++) {
      const answer = (await link.request(
        { t: "blob.get", blob: file.blob, index },
        (f) => (f.t === "blob.chunk" && f.blob === file.blob && f.index === index) || errorFor("blob.get")(f),
        this.answerMs * 3,
      )) as RelayFrame;
      if (answer.t === "error") throw relayRefusal("the relay did not serve the file", answer);
      const c = answer as BlobChunkFrame;
      chunks.push({ index: c.index, last: c.last, n: c.n, data: c.data });
    }
    const opened = openBlob({ blob: file.blob, key: file.key, sha256: file.sha256, size: file.size, chunks });
    if (!opened.ok) throw new ClientError(opened.reason, opened.reason);
    return saveReceived(this.files.filesDir, id, file.name, opened.value);
  }

  // ---- reading ----

  /**
   * Unread items, marked read unless `peek`: relayed items kept after the plugin passed them
   * first, then the spool. For agents without push delivery, and for relayed items everywhere.
   */
  async inbox(peek: boolean): Promise<SpoolItem[]> {
    const kept = await this.spool.relayed();
    const items = [...kept, ...(await this.spool.unread())];
    if (!peek) await this.markRead(items);
    // Shown all the same, and what is sent next may come from them.
    else await this.informed(items);
    return items;
  }

  /**
   * Marks items an `inbox(true)` returned as read: the spool's up to the newest of them, and the
   * relayed ones out of the box. A caller that shows them one at a time (`wim inbox`) marks each
   * once it is shown, so what it could not show stays unread.
   */
  async markRead(items: readonly SpoolItem[]): Promise<void> {
    // Read here, so no sweep (this one or a concurrent pass) keeps them in the relayed box.
    for (const i of items) if (keptInBox(i)) this.readRelayed.add(i.id);
    const newest = Math.max(0, ...items.map((i) => i.cursor));
    if (newest > this.spool.taken) await this.take(newest);
    // A pass that was already writing one to the box when the read began is undone here.
    await this.spool.dismissRelayed([...this.readRelayed, ...items.map((i) => i.id)]);
    await this.informed(items);
  }

  /** The next unread item, waiting up to `timeoutMs`. Marks it read. */
  next(timeoutMs: number, onTick?: (elapsed: number) => void, tickMs = 30_000): Promise<SpoolItem | undefined> {
    const started = this.now();
    return new Promise((resolve, reject) => {
      // Set once the wait has its item, has failed or has run out: nothing is taken after that.
      let over = false;
      let timer: NodeJS.Timeout | undefined;
      const finish = (): void => {
        over = true;
        clearTimeout(timer);
        clearInterval(beat);
        this.off("item", onItem);
      };
      const fail = (error: unknown): void => {
        finish();
        reject(error);
      };
      // The oldest unread item, taken by the first look that sees one: a second item delivered
      // meanwhile stays unread for the next call.
      const takeFirst = (items: SpoolItem[]): void => {
        const first = items[0];
        if (over || first === undefined) return;
        finish();
        // A relayed item or a quiet notice is read now, so the sweep does not keep it in the box for inbox.
        if (keptInBox(first)) this.readRelayed.add(first.id);
        this.take(first.cursor)
          .then(() => this.informed([first]))
          .then(() => resolve(first), reject);
      };
      const look = (): void => void this.spool.unread().then(takeFirst, fail);
      // The time counts from the end of the first look, so an item already unread is returned
      // however slow the look (a Windows runner) and however short the wait.
      const firstLook = (items: SpoolItem[]): void => {
        takeFirst(items);
        if (!over) timer = setTimeout(() => (finish(), resolve(undefined)), timeoutMs);
      };
      // An item's event starts a look. One at or below the cursor is not new: its event came after
      // a look already took it. With push set, items go to the channel instead.
      const onItem = (item: SpoolItem): void => {
        if (this.push === undefined && item.cursor > this.spool.taken) look();
      };
      const beat = setInterval(() => onTick?.(this.now() - started), tickMs);
      // Listening starts before the first look: an item written after that look listed the spool,
      // whose event came before a listener was there, would otherwise wait out the timeout unseen.
      this.on("item", onItem);
      void this.spool.unread().then(firstLook, fail);
    });
  }
}
