// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// The signer (`wim signer`), the ssh-agent model: one long-running process per device holds the
// device's secret keys and the data key that seals its prekey secrets, and answers sessions over a
// local socket. It signs, seals and opens; it never hands out a key. Locking wipes the keys from
// its memory for good: `wim signer unlock` starts a new signer, so the passphrase is never sent
// over the socket, where something posing as a locked signer could collect it.
//
// What it stops and what it does not is in SECURITY-MODEL section 5.8.

import {
  b64u,
  boxSchema,
  isUlid,
  ulid,
  canonBytes,
  createPrekey,
  isMeshId,
  openBox,
  prekeyDeleteAt,
  prekeySchema,
  sanitizeForDisplay,
  sealBox,
  sessionAddressSchema,
  verifyObject,
  permitDecisionBody,
  permitRequestSchema,
  PERMIT_MAX_MS,
  type Opened,
  type PermitRequest,
  type Prekey,
  type RosterRef,
  type SignType,
} from "@worldinmotion/protocol";
import { createPrivateKey, sign as edSign, type KeyObject } from "node:crypto";
import { promises as fs } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { z } from "zod";
import type { EndpointFiles } from "./agentpath.ts";
import { approvalsIn, approverOf, askersOf, latest, newer, signApproval, slotOf, type ApprovalRecord, type ApprovalRole } from "./approvals.ts";
import { certBytes, channelFor, ephemeral, helloTranscript, runKey, type CertBody, type Channel, type HelloInfo } from "./channel.ts";
import { checkRule, CI_RULES_MAX, nextSignedFile, parseCiRulesFile, patternLines, pinRule, ruleKey, ruleLine, rulesAfterAllow, rulesTextDigest, signCiRules, signedBase, type CiPins, type CiRule } from "./cirules.ts";
import { CODE_RE, decisionView, heldDigest, heldItemSchema, MAX_DECISION_IDS, MAX_DECISION_ITEMS, shownOf, signDecision, type DecisionItem, type HeldCopy } from "./decisions.ts";
import { MAX_LINE, unseal } from "./signer.ts";
import { permitRefusal, permitView } from "./permits.ts";
import { BadPassphrase, openKeyFile, openPrekeySecret, sealKeyFile, sealPrekeySecret, wipe, type SealedKeyFile, type Unlocked } from "./vault.ts";

/** A refusal with a code the client maps to a SignerError. */
export class AgentError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** Key operations per second, with a burst: a room history page or a broadcast fits, a loop does not. */
export const AGENT_RATE = { perSecond: 100, burst: 1000 };

/** A token bucket on an injected clock: `take` is false while the bucket is empty. */
export class TokenBucket {
  private tokens: number;
  private last: number;
  private readonly perSecond: number;
  private readonly burst: number;
  private readonly now: () => number;
  constructor(perSecond: number, burst: number, now: () => number) {
    this.perSecond = perSecond;
    this.burst = burst;
    this.now = now;
    this.tokens = burst;
    this.last = now();
  }

  take(): boolean {
    const now = this.now();
    // A clock set back gives no time: never a negative refill, which would starve the bucket.
    const elapsed = Math.max(0, now - this.last);
    this.tokens = Math.min(this.burst, this.tokens + (elapsed * this.perSecond) / 1000);
    this.last = now;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
}

/** One line of the signer's log: what was asked and the answer, never a key or a plaintext. */
export type LogEntry = { at: number; op: string; ok: boolean; code?: string; type?: string; mesh?: string; peer?: string };

/** The log as JSON lines (mode 0600), moved to `.1` past `maxBytes`. A failed write never stops the signer. */
export class AgentLog {
  private chain: Promise<void> = Promise.resolve();
  private readonly path: string;
  private readonly maxBytes: number;
  constructor(path: string, maxBytes = 1024 * 1024) {
    this.path = path;
    this.maxBytes = maxBytes;
  }

  write(entry: LogEntry): void {
    this.chain = this.chain
      .then(async () => {
        await fs.appendFile(this.path, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
        if ((await fs.stat(this.path)).size > this.maxBytes) await fs.rename(this.path, `${this.path}.1`);
      })
      .catch(() => undefined);
  }

  /** Resolves once every write so far is on disk (or failed). */
  flushed(): Promise<void> {
    return this.chain;
  }
}

const bytes = (n?: number) =>
  z.string().refine((s) => {
    try {
      return n === undefined || b64u.decode(s).length === n;
    } catch {
      return false;
    }
  }, "expected b64u bytes");
const id22 = z.string().length(22);
const boxArgs = { mesh: z.string().refine(isMeshId, "expected a mesh id"), sender: id22, recipient: id22, aad: bytes(32) };
const sealArgs = z.strictObject({ ...boxArgs, recipientBox: bytes(32), plaintext: bytes(), prekey: z.strictObject({ id: id22, pub: bytes(32) }).optional() });
const openArgs = z.strictObject({ ...boxArgs, senderBox: bytes(32), box: boxSchema });
const open2Args = openArgs.extend({ entry: z.strictObject({ prekey: prekeySchema, sealed: z.string() }) });
const signArgs = z.strictObject({ type: z.string(), obj: z.record(z.string(), z.unknown()) });
const ARGS = {
  hello: z.strictObject({ nonce: bytes(32), epub: bytes(32) }),
  status: z.strictObject({}),
  sign: signArgs,
  seal: sealArgs,
  open: openArgs,
  open2: open2Args,
  prekey: z.strictObject({ mesh: boxArgs.mesh, at: z.int().min(0) }),
  adopt: z.strictObject({ prekey: prekeySchema, secret: bytes(32) }),
  decide: z.strictObject({
    mesh: boxArgs.mesh,
    // `ci-allow` and `ci-remove` change this device's CI rules: no held ids, a rule or a rule id.
    // `approver` and `asker` choose who answers this device's tool calls and who may ask it: `peer` names a device.
    // `passphrase-on` and `passphrase-off`: whether a yes to a tool call takes the passphrase too, in every mesh.
    verdict: z.enum(["approve", "refuse", "resume", "ci-allow", "ci-remove", "approver", "asker", "passphrase-on", "passphrase-off"]),
    ids: z.array(z.string().refine(isUlid, "expected a held id")).max(MAX_DECISION_IDS),
    peer: z.string().min(1).max(200).optional(),
    rule: z.record(z.string(), z.unknown()).optional(),
    ruleId: z.string().refine(isUlid, "expected a rule id").optional(),
    // An approve that also pins the ids its CI notices carry into their rules (`wim held approve`).
    pin: z.literal(true).optional(),
    code: z.string().regex(CODE_RE, "expected the six-digit code the asking process shows"),
  }),
  permit: z.strictObject({ request: permitRequestSchema }),
  approvals: z.strictObject({ mesh: boxArgs.mesh }),
  withdraw: z.strictObject({ mesh: boxArgs.mesh, role: z.enum(["approver", "asker"]), id: id22 }),
  lock: z.strictObject({}),
  stop: z.strictObject({}),
};
type Op = keyof typeof ARGS;

/**
 * Whose a signed object says it is, per signature type. The signer signs only what names this
 * device, and never a prekey: those it makes itself (`prekey`), so no caller can get a prekey
 * signed for a secret it holds and read the device's traffic after the signer is locked.
 */
const OWNER: Record<string, (o: Record<string, unknown>) => unknown> = {
  auth: (o) => o["device"],
  roster: (o) => o["by"],
  send: (o) => (o["from"] as { device?: unknown } | undefined)?.device,
  join: (o) => (o["device"] as { id?: unknown } | undefined)?.id,
};

/**
 * An Ed25519 private key as Node's crypto takes it, made once per unlock. The PKCS#8 DER around the
 * seed is built in a buffer of its own (Buffer.concat would copy the seed into Node's shared pool,
 * where nothing zeroes it) and zeroed once the key object holds it.
 */
function ed25519Private(seed: Uint8Array): KeyObject {
  const prefix = Buffer.from("302e020100300506032b657004220420", "hex");
  const der = Buffer.alloc(prefix.length + seed.length);
  prefix.copy(der);
  der.set(seed, prefix.length);
  try {
    return createPrivateKey({ key: der, format: "der", type: "pkcs8" });
  } finally {
    der.fill(0);
  }
}

/**
 * How far an `auth` or `send` object's `at`, or a new prekey's, may be from the signer's clock. Receivers take a
 * message up to its freshness window old, so what the signer signs while unlocked stays usable
 * after a lock for that long (SECURITY-MODEL 5.8); it does not sign for later than this.
 */
export const SIGN_SKEW_MS = 5 * 60_000;

/** How long a run key's certificate holds (see Signer.run). */
export const RUN_LIFETIME_MS = 24 * 60 * 60_000;

/** Present on a `hello` answer whose signer opened a channel; JSON.stringify leaves symbol keys out. */
export const CHANNEL: unique symbol = Symbol("channel");

/**
 * How the signer takes a decision on held messages (`decide`): it reads the items from the state
 * directory itself, and the device a resume names from the mesh's roster, and asks the person in
 * its own terminal or dialog. `confirm` is why it cannot ask when it cannot (it runs under an
 * agent's variables, or has neither); `gone` aborts when the asker went away, which ends the ask.
 */
export type Desk = {
  read: (mesh: string, ids: readonly string[]) => Promise<HeldCopy[]>;
  /** The text of the mesh's CI rules file (`ci-rules.json`), undefined when there is none. */
  rules: (mesh: string) => Promise<string | undefined>;
  /** The id of the roster's device named `name` in `mesh`, or undefined when there is none. */
  device: (mesh: string, name: string) => Promise<string | undefined>;
  /** The roster `device` looks in: the newest of `mesh` this signer verified. Throws when it does not follow from `since`. */
  roster: (mesh: string, since?: RosterRef) => Promise<RosterRef>;
  /** The text of the mesh's `approvals.json`, undefined when there is none. */
  approvals: (mesh: string) => Promise<string | undefined>;
  /** `what`: a `setting` (who approves) says so in its title, a decision on held messages has none of its own. */
  confirm: ((lines: string[], gone?: AbortSignal, what?: "setting") => Promise<boolean>) | { cannot: string };
  /** What it needs to take another device's tool calls (`permit`); without it, each is refused. */
  permits?: PermitDesk;
};

/** How the signer takes other devices' tool calls: the roster, read by the signer itself, and the dialog. */
export type PermitDesk = {
  /** The name of the roster's device `id` in `mesh`, or undefined when it is not (or no longer) one. Throws when that roster does not follow from `since`. */
  member: (mesh: string, id: string, since: RosterRef) => Promise<string | undefined>;
  /** Puts one tool call to the person for at most `ms`; anything but a clear yes or no is `later`. */
  choose: (lines: string[], ms: number, gone?: AbortSignal) => Promise<PermitChoice>;
  /** Without it, the passphrase cannot be asked for here, and nothing that needs it is done. */
  passphrase?: {
    /** What the person typed, never shown, within `ms`; undefined when they gave none (cancelled, timed out, closed). `what` it is for shows in the title. */
    ask: (lines: string[], ms: number, gone: AbortSignal | undefined, what: "call" | "setting") => Promise<string | undefined>;
    /** Writes the key file `next` over `was`; throws when the one on disk is another. `still` throws when it is not to be written any more: called last, right before it takes the other's place. */
    save: (next: SealedKeyFile, was: SealedKeyFile, still: () => void) => Promise<void>;
  };
};

/** A promise and its resolve. */
function signal(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

/** Resolves once `gone` aborts, and never without one. */
function aborted(gone: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => gone?.addEventListener("abort", () => resolve(), { once: true }));
}

/** A promise that resolves after `ms`, and what lets it go sooner. */
function timer(ms: number): { promise: Promise<void>; clear: () => void } {
  let id: NodeJS.Timeout;
  const promise = new Promise<void>((resolve) => (id = setTimeout(resolve, ms)));
  return { promise, clear: () => clearTimeout(id) };
}

/** What the person said to one tool call. `later` (closed, timed out, not now) signs nothing. */
export type PermitChoice = "allow" | "deny" | "later";

/** How many tool calls may wait their turn at the signer: per asking device, and in all. */
export const PERMIT_QUEUE = { perAsker: 8, total: 32 };

/**
 * An answer given sooner than this after a tool call is put to the person was meant for the one
 * before it (a second click, a key typed ahead). Counted from the start of the dialog's program,
 * which takes up to about half a second to show it, so the person has a second at least.
 */
export const PERMIT_READ_MS = 1_500;

/**
 * A dialog that is not a tool call's comes this long after one of those closed at the soonest: a
 * click or a passphrase still meant for the call never lands in it.
 */
export const DECIDE_PAUSE_MS = 3_000;

/** The most questions one asking device opens here in a minute: far more than a person answers, far fewer than a program can send. */
export const PERMIT_PER_MINUTE = 30;

/**
 * After this many of one device's calls in a row that the person closed, put off or left alone, its
 * next is shown only this long after (doubling to maxMs). A yes or a no starts it over: both are
 * answers, and the next call may be fine.
 */
export const PERMIT_LATER = { after: 2, firstMs: 10_000, maxMs: 5 * 60_000 };

/** After a wrong or empty passphrase the next is taken only this long after (doubling to maxMs; the right one starts it over). */
export const PASSPHRASE_BACKOFF = { firstMs: 2_000, maxMs: 5 * 60_000 };

/** How long the person has to type the passphrase that changes the setting. */
const PASSPHRASE_MS = 5 * 60_000;

/** How often one device's calls are put to the person: its questions this minute, and its pause. */
type Pace = { shown: TokenBucket; later: number; until: number; ms: number };

/** After a decline the signer takes the next decision only this long after (doubling to maxMs; a yes starts it over). */
export const DECLINE_BACKOFF = { firstMs: 10_000, maxMs: 5 * 60_000 };

/** Why nothing that takes the passphrase is done where it cannot be asked for: never a click instead. */
const NO_PASSPHRASE_HERE = "this signer has no way to ask you for the passphrase without showing it (a dialog, or `wim signer start --foreground` in your own terminal)";

export type SignerOptions = {
  file: SealedKeyFile;
  unlocked: Unlocked;
  now: () => number;
  pid: number;
  log: (entry: LogEntry) => void;
  rate?: { perSecond: number; burst: number };
  /** Without one, every `decide` is refused. */
  desk?: Desk;
  /** The wait after a decline (DECLINE_BACKOFF by default). */
  backoff?: { firstMs: number; maxMs: number };
  /** The soonest an answer to a tool call counts (PERMIT_READ_MS by default). */
  readMs?: number;
  /** The pause between a tool call's dialog and another one (DECIDE_PAUSE_MS by default). */
  pauseMs?: number;
  /** The pause after calls put off (PERMIT_LATER by default). */
  later?: { after: number; firstMs: number; maxMs: number };
  /** The wait after a wrong passphrase (PASSPHRASE_BACKOFF by default). */
  wrong?: { firstMs: number; maxMs: number };
};

/**
 * The signer's state and its answer to each request, apart from any socket. Locked, it holds no
 * key and answers only `hello`, `status`, `lock` and `stop`. There is no unlock over the socket.
 */
export class Signer {
  /** This device's key file as this signer opened it, or last wrote it (`setPassphrase`). */
  file: SealedKeyFile;
  readonly started: number;
  private keys: Unlocked | undefined;
  private signKey: KeyObject | undefined;
  /**
   * This run's own key and its certificate from the device key, so the signer proves it is this
   * device's signer, locked or not (`lock` and `stop` need that proof). It signs nothing but
   * hellos. The certificate says whether the signer is locked and holds for RUN_LIFETIME_MS: an
   * unlocked signer issues a new one at half of that, and `lock` issues a locked one (whose key can
   * only ever pose as a locked signer) before the device key goes; a locked signer stops when its
   * certificate runs out.
   */
  private run!: { privateKey: KeyObject; body: CertBody; sig: string };
  private readonly bucket: TokenBucket;
  private readonly counts: Record<string, number> = {};
  private refused = 0;
  private limited = 0;
  /** A `decide` or a tool call is waiting for the person. */
  private deciding = false;
  /** What waits for the person is a tool call: a `decide` waits for its end, ahead of every other call. */
  private showing = false;
  /** A `decide` waits for the tool call that is shown: a second one is refused, never queued behind it. */
  private decideNext = false;
  /** When the last tool call's dialog closed (performance.now). */
  private callClosed = -Infinity;
  /** After a decline: when the next decision is taken, and how long the wait after another decline is. */
  private declined = { until: 0, ms: 0 };
  /** After a wrong passphrase: when the next is taken, and how long the wait after another wrong one is. */
  private wrong = { until: 0, ms: 0 };
  /** A yes to a tool call takes the passphrase too (`wim approvals passphrase on`), as the opened key file says. */
  private asksPassphrase: boolean;
  /** The last dialog about a tool call that could not be shown or read, until one is again. */
  private noDialog: { at: number; why: string } | undefined;
  /** Tool calls waiting for the person, in the order they came. */
  private readonly waiting: PermitRequest[] = [];
  /** How often each asking device's calls may be shown, by its id. */
  private readonly paces = new Map<string, Pace>();
  /** Wakes every waiting tool call to look whether it is its turn (`wake`). */
  private turn = signal();
  /** The tool calls put to the person or waiting for it, by id, until each expires: none is asked about twice. */
  private readonly permitsSeen = new Map<string, number>();
  /** The newest line of `approvals.json` this signer read or signed, by mesh and slot (`choices`). */
  private readonly newest = new Map<string, ApprovalRecord>();
  private readonly o: SignerOptions;

  constructor(o: SignerOptions) {
    this.o = o;
    this.file = o.file;
    this.keys = o.unlocked;
    this.asksPassphrase = o.unlocked.approve !== undefined;
    this.signKey = ed25519Private(o.unlocked.keys.signSec);
    this.issue(false, this.signKey);
    this.started = o.now();
    const rate = o.rate ?? AGENT_RATE;
    this.bucket = new TokenBucket(rate.perSecond, rate.burst, o.now);
  }

  get locked(): boolean {
    return this.keys === undefined;
  }

  /**
   * Wipes the keys from memory as far as JavaScript can: the byte arrays are zeroed, and the key
   * object is dropped (OpenSSL frees its copy when it is collected; JavaScript cannot zero it).
   */
  lock(): void {
    const k = this.keys;
    if (k === undefined) return;
    // The last thing the device key signs: a run key that can only say "locked".
    this.issue(true, this.signKey!);
    this.keys = undefined;
    this.signKey = undefined;
    wipe(k);
  }

  /** A new run key and its certificate, signed with the device key. */
  private issue(locked: boolean, signKey: KeyObject): void {
    const key = runKey();
    const now = this.o.now();
    const body: CertBody = { pub: b64u.encode(key.pub), locked, issued: now, expires: now + RUN_LIFETIME_MS, pid: this.o.pid };
    this.run = { privateKey: key.privateKey, body, sig: b64u.encode(edSign(null, certBytes(body), signKey)) };
  }

  /**
   * An unlocked signer issues a new run key when its certificate is half spent, or was issued
   * after the clock's now: a clock set back (NTP, a resumed VM) would otherwise leave clients
   * refusing a certificate from their future until the clock caught up. Run at every hello and on
   * the server's watch. A locked signer has no device key to issue with (SECURITY-MODEL 5.8).
   */
  refresh(): void {
    const age = this.o.now() - this.run.body.issued;
    if (this.signKey !== undefined && (age < 0 || age >= RUN_LIFETIME_MS / 2)) this.issue(false, this.signKey);
  }

  /** A locked signer whose certificate ran out: it can no longer prove itself, and stops. */
  get spent(): boolean {
    return this.locked && this.o.now() >= this.run.body.expires;
  }

  /** Its endpoint now names another socket (renamed or replaced): locked, and logged. */
  replaced(): void {
    this.lock();
    this.o.log({ at: this.o.now(), op: "replaced", ok: false, code: "replaced" });
  }

  /** Answers one request, or throws an AgentError. Every answer is logged. */
  /** `gone`: aborted when the asker went away (its connection closed); a `decide` then signs nothing. */
  async handle(op: string, raw: unknown, gone?: AbortSignal): Promise<Record<string, unknown>> {
    const entry: LogEntry = { at: this.o.now(), op, ok: false };
    try {
      const result = await this.answer(op, raw, entry, gone);
      entry.ok = true;
      // `hello` and `status` only ask about the signer; the counts are of what it was asked to do.
      if (op !== "hello" && op !== "status") this.counts[op] = (this.counts[op] ?? 0) + 1;
      return result;
    } catch (error) {
      const code = error instanceof AgentError ? error.code : "bad_request";
      entry.code = code;
      if (code === "refused") this.refused++;
      throw error instanceof AgentError ? error : new AgentError("bad_request", (error as Error).message);
    } finally {
      this.o.log(entry);
    }
  }

  private async answer(op: string, raw: unknown, entry: LogEntry, gone: AbortSignal | undefined): Promise<Record<string, unknown>> {
    if (!Object.hasOwn(ARGS, op)) throw new AgentError("bad_request", `no operation ${JSON.stringify(op)}`);
    const parsed = ARGS[op as Op].safeParse(raw);
    if (!parsed.success) throw new AgentError("bad_request", `${op}: ${parsed.error.issues[0]!.message}`);
    const a = parsed.data as Record<string, unknown>;
    switch (op as Op) {
      case "hello":
        return this.hello(b64u.decode(a["nonce"] as string), b64u.decode(a["epub"] as string));
      case "status":
        return { id: this.file.id, name: this.file.name, locked: this.locked, pid: this.o.pid, started: this.started, ops: { ...this.counts }, refused: this.refused, limited: this.limited };
      case "lock": {
        // The answer, sealed on the channel, says whether it was locked already: never the hello's flag.
        const was = this.locked;
        this.lock();
        return { was };
      }
      case "stop":
        return {};
    }
    const keys = this.keys;
    if (keys === undefined) throw new AgentError("locked", "the signer is locked: run `wim signer unlock` in a terminal you opened yourself");
    if (!this.bucket.take()) {
      this.limited++;
      throw new AgentError("rate_limited", "too many signer operations; slow down");
    }
    if (op === "decide") return this.decide(a as z.infer<typeof ARGS.decide>, entry, gone);
    if (op === "permit") return this.permit((a as z.infer<typeof ARGS.permit>).request, entry, gone);
    if (op === "approvals") return this.standing((a as z.infer<typeof ARGS.approvals>).mesh, entry);
    if (op === "withdraw") return this.withdraw(a as z.infer<typeof ARGS.withdraw>, entry);
    return this.keyOp(op as Exclude<Op, "hello" | "status" | "lock" | "stop" | "decide" | "permit" | "approvals" | "withdraw">, a, keys, this.signKey!, entry);
  }

  /**
   * A decision on held messages, signed only once the person confirmed it here: the signer reads
   * every held copy of the ids from disk itself, shows them in its own terminal or dialog with the
   * request's code, and signs those ids, each with the digest of the copy it showed. One at a time,
   * and after a decline not again for a while. A lock while the person reads it signs nothing.
   *
   * Refused before the person is asked: a copy that is not a held item is dropped, and an id whose
   * copies differ in what the person would be shown is refused (one would be shown, the other
   * released). A resume names a session address whose device is in the roster, and covers only
   * that device's breaker holds.
   */
  private async decide(req: z.infer<typeof ARGS.decide>, entry: LogEntry, gone: AbortSignal | undefined): Promise<Record<string, unknown>> {
    entry.mesh = req.mesh;
    const desk = this.o.desk;
    if (desk === undefined) throw new AgentError("refused", "this signer takes no decisions on held messages");
    if (!(typeof desk.confirm === "function")) throw new AgentError("refused", desk.confirm.cannot);
    if (req.verdict === "resume" && req.peer === undefined) throw new AgentError("bad_request", "decide: a resume names its peer");
    // From here to the end one dialog at most is this decision's: `deciding` is set before anything else can run.
    if (this.deciding || this.decideNext) await this.nextTurn(gone);
    else this.deciding = true;
    try {
      const wait = this.declined.until - this.o.now();
      if (wait > 0) throw new AgentError("refused", `you declined a decision in the signer just now: it takes the next one in ${Math.ceil(wait / 1000)} s`);
      await this.afterCall(gone);
      if (req.verdict === "ci-allow" || req.verdict === "ci-remove") return await this.ciChange(req, desk, gone);
      if (req.verdict === "passphrase-on" || req.verdict === "passphrase-off") return await this.setPassphrase(req.verdict === "passphrase-on", req.code, desk, gone);
      if (req.verdict === "approver" || req.verdict === "asker") return await this.enrol(req, req.verdict, desk, gone);
      const peer = req.verdict === "resume" ? await this.resumed(desk, req.mesh, req.peer!) : undefined;
      const items = (await desk.read(req.mesh, req.ids)).filter((c) => req.ids.includes(c.item.id) && heldItemSchema.safeParse(c.item).success);
      const shown = new Map<string, string>();
      const seen = new Set<string>();
      const signed: DecisionItem[] = [];
      for (const { item } of items) {
        const view = shownOf(item);
        if ((shown.get(item.id) ?? view) !== view) throw new AgentError("refused", `held message ${item.id} is held in copies that differ in what you would be shown: nothing was signed (\`wim held list\` shows them)`);
        shown.set(item.id, view);
        if (peer !== undefined && !(item.reason === "breaker" && item.device === peer.id && item.from.slice(item.from.indexOf("@") + 1) === peer.device)) {
          throw new AgentError("refused", `held message ${item.id} is not held by the loop breaker from ${sanitizeForDisplay(req.peer!)}'s device: a resume releases only those`);
        }
        const one = { id: item.id, digest: heldDigest(item) };
        if (seen.has(`${one.id} ${one.digest}`)) continue;
        seen.add(`${one.id} ${one.digest}`);
        signed.push(one);
      }
      if (signed.length > MAX_DECISION_ITEMS) throw new AgentError("refused", `these ids are held in ${signed.length} copies, more than one decision takes (${MAX_DECISION_ITEMS}): ask for fewer at once`);
      // A resume may lift a pause that holds nothing yet; anything else decides something held.
      if (items.length === 0 && req.verdict !== "resume") throw new AgentError("refused", "none of these ids is held on this device");
      // Approving a CI notice held because its rule had no ids yet pins them: with the keys here,
      // that is a change to the signed rules, shown and signed along with the decision.
      const pins = req.verdict === "approve" && req.pin === true ? await this.pinsOf(desk, req.mesh, items) : undefined;
      const verdict = req.verdict as "approve" | "refuse" | "resume";
      const signKey = await this.ask(desk, [...decisionView({ ...req, verdict }, items, peer), ...(pins?.lines ?? [])], gone);
      const at = this.o.now();
      const body = { v: 1 as const, device: this.file.id, mesh: req.mesh, verdict, ...(req.peer === undefined ? {} : { peer: req.peer }), items: signed, at, n: ulid(at) };
      return { decision: signDecision(body, signKey), ...(pins === undefined ? {} : { rules: this.signRules(pins.base, pins.rules, req.mesh, at) }) };
    } finally {
      this.deciding = false;
      this.wake();
    }
  }

  /**
   * Whether a yes to a tool call takes the passphrase, in every mesh of this device. The passphrase
   * itself confirms the change, on as well as off: the choice is sealed with the keys, so writing it
   * takes the passphrase, and the signer never keeps that. A wrong one changes nothing.
   */
  private async setPassphrase(on: boolean, code: string, desk: Desk, gone: AbortSignal | undefined): Promise<Record<string, unknown>> {
    const by = desk.permits?.passphrase;
    if (by === undefined) throw new AgentError("refused", NO_PASSPHRASE_HERE);
    if (on === this.asksPassphrase) throw new AgentError("refused", `"Approve once" ${on ? "asks for the passphrase already" : "does not ask for the passphrase"}: nothing changed`);
    const wait = this.wrong.until - this.o.now();
    if (wait > 0) throw new AgentError("refused", `a wrong passphrase was typed just now: the signer takes the next one in ${Math.ceil(wait / 1000)} s`);
    const lines = [
      "worldinmotion signer: a process on this computer asks you to change how you approve tool calls here.",
      `Code ${code}: go on only if you just asked for this yourself (wim approvals passphrase) and it showed you this code. If not, choose Cancel.`,
      on ? "From then on \"Approve once\" also asks for this device's passphrase, each time." : "From then on one click on \"Approve once\" is enough. Nothing asks for the passphrase after it.",
      "Type this device's passphrase to confirm.",
    ];
    const left = (): void => {
      if (gone?.aborted === true) throw new AgentError("refused", "the process that asked went away before you answered: nothing changed");
    };
    const typed = await by.ask(lines, PASSPHRASE_MS, gone, "setting");
    left();
    this.declined = typed === undefined ? this.nextBackoff() : { until: 0, ms: 0 };
    if (typed === undefined) throw new AgentError("refused", "you declined it in the signer: nothing changed");
    const opened = await this.opens(typed);
    if (opened === undefined) throw new AgentError("refused", "that is not this device's passphrase: nothing changed");
    try {
      const { N, r, p } = this.file.kdf;
      const next = await sealKeyFile({ name: this.file.name, keys: opened.keys, data: opened.data, passphrase: typed, approve: on ? "passphrase" : undefined, kdf: { N, r, p } });
      // Checking, sealing and writing take a while: the command may be stopped over it, or the signer locked.
      await by.save(next, this.file, () => {
        if (this.locked) throw new AgentError("locked", "the signer was locked meanwhile: nothing changed");
        left();
      });
      this.file = next;
      this.asksPassphrase = on;
      return { passphrase: on };
    } finally {
      wipe(opened);
    }
  }

  /** What `typed` opens this device's key file to, or undefined; a wrong or empty one makes the next wait. */
  private async opens(typed: string): Promise<Unlocked | undefined> {
    try {
      const opened = await openKeyFile(this.file, typed);
      this.wrong = { until: 0, ms: 0 };
      return opened;
    } catch (error) {
      if (!(error instanceof BadPassphrase)) throw error;
      const w = this.o.wrong ?? PASSPHRASE_BACKOFF;
      const ms = Math.min(this.wrong.ms === 0 ? w.firstMs : this.wrong.ms * 2, w.maxMs);
      this.wrong = { until: this.o.now() + ms, ms };
      return undefined;
    }
  }

  /**
   * The passphrase after a yes to `r`, checked against the key file each time and never kept.
   * Undefined when it was the right one; else what the person is told when the call is shown again,
   * with nothing approved.
   */
  private async unproved(by: NonNullable<PermitDesk["passphrase"]>, r: PermitRequest, name: string, gone: AbortSignal | undefined): Promise<string | undefined> {
    const wait = this.wrong.until - this.o.now();
    if (wait > 0) return `NOT approved: a wrong passphrase was typed. "Approve once" works again in ${Math.ceil(wait / 1000)} s; the other buttons work now.`;
    const typed = await this.dialog(by.ask([`Passphrase of this device, to approve the one call you were just shown: ${sanitizeForDisplay(r.tool)}, from ${r.session}@${name}.`], r.expires - this.o.now(), gone, "call"));
    if (typed === undefined) return "NOT approved: no passphrase was given.";
    const opened = await this.opens(typed);
    if (opened !== undefined) return void wipe(opened);
    this.o.log({ at: this.o.now(), op: "permit", ok: false, code: "bad_passphrase", mesh: r.mesh, peer: r.asker, type: r.tool });
    return "NOT approved: that was not this device's passphrase.";
  }

  /**
   * Waits for the tool call that is shown to end, ahead of those behind it: a flood of them never
   * keeps the person from a decision of their own. When it returns the turn is taken (`deciding`):
   * taken only after an await, a waiting tool call would see nothing asked and show its own dialog.
   */
  private async nextTurn(gone: AbortSignal | undefined): Promise<void> {
    if (!this.showing || this.decideNext) throw new AgentError("refused", "the signer is already asking you about another decision: answer that one first");
    this.decideNext = true;
    const left = aborted(gone);
    while (this.deciding && gone?.aborted !== true) await Promise.race([this.turn.promise, left]);
    this.decideNext = false;
    if (gone?.aborted === true || this.locked) {
      this.wake();
      throw this.leftOrLocked();
    }
    this.deciding = true;
  }

  /** Lets some time pass since a tool call's dialog closed (DECIDE_PAUSE_MS). */
  private async afterCall(gone: AbortSignal | undefined): Promise<void> {
    const pause = this.callClosed + (this.o.pauseMs ?? DECIDE_PAUSE_MS) - performance.now();
    if (pause <= 0) return;
    const over = timer(pause);
    await Promise.race([over.promise, aborted(gone)]);
    over.clear();
    if (gone?.aborted === true || this.locked) throw this.leftOrLocked();
  }

  private leftOrLocked(): AgentError {
    return this.locked ? new AgentError("locked", "the signer was locked meanwhile: nothing was decided") : new AgentError("refused", "the process that asked went away before its turn: nothing was signed");
  }

  /** The waiting tool call whose turn it is: the first of a device that is not paused, once nothing else is asked. */
  private next(): PermitRequest | undefined {
    if (this.deciding || this.decideNext) return undefined;
    return this.waiting.find((w) => this.pace(w.asker).until <= this.o.now());
  }

  private pace(asker: string): Pace {
    const known = this.paces.get(asker);
    if (known !== undefined) return known;
    const fresh = { shown: new TokenBucket(PERMIT_PER_MINUTE / 60, PERMIT_PER_MINUTE, () => this.o.now()), later: 0, until: 0, ms: 0 };
    this.paces.set(asker, fresh);
    return fresh;
  }

  /** Counts how one call ended: an answer starts its device's count over, one more put off may pause it. */
  private paced(pace: Pace, verdict: PermitChoice): void {
    const l = this.o.later ?? PERMIT_LATER;
    pace.later = verdict === "later" ? pace.later + 1 : 0;
    pace.ms = pace.later < l.after ? 0 : Math.min(pace.ms === 0 ? l.firstMs : pace.ms * 2, l.maxMs);
    pace.until = this.o.now() + pace.ms;
  }

  /** A held message's decision or a tool call is done with: whatever waits looks whether it is next. */
  private wake(): void {
    this.turn.resolve();
    this.turn = signal();
  }

  /**
   * Names the device that approves this one's tool calls (`approver`), or one this device may be
   * asked by (`asker`), signed once the person confirmed it here (SECURITY-MODEL section 7.11). The
   * device is found in the roster by its name, and what is signed is its id.
   */
  private async enrol(req: z.infer<typeof ARGS.decide>, role: ApprovalRole, desk: Desk, gone: AbortSignal | undefined): Promise<Record<string, unknown>> {
    if (req.peer === undefined) throw new AgentError("bad_request", `decide: an ${role} names its device`);
    const id = await desk.device(req.mesh, req.peer);
    const roster = await desk.roster(req.mesh);
    const name = sanitizeForDisplay(req.peer);
    if (id === undefined) throw new AgentError("refused", `no device named ${name} is in this mesh's roster: nothing was signed`);
    if (id === this.file.id) throw new AgentError("refused", "a device does not approve its own tool calls through the mesh: name another one");
    const lines = [
      "worldinmotion signer: a process on this computer asks you to change who approves tool calls.",
      `Code ${req.code}: confirm only if you just asked for this yourself (wim approvals) and it showed you this code. If not, choose Cancel.`,
      ...(role === "approver"
        ? [`Let ${name} answer this device's Claude Code permission prompts.`, "Its person sees each tool call whole and can allow that one call or refuse it. The prompt here stays open too, and the first answer counts.", "It replaces any device chosen before."]
        : [`Let ${name} ask you here to approve its Claude Code tool calls.`, "Each one opens a window on this computer. Your yes runs that one call there."]),
      `device id ${id}`,
      `mesh ${req.mesh}`,
    ];
    const signKey = await this.ask(desk, lines, gone, "setting");
    return { approval: await this.signChoice(desk, { mesh: req.mesh, role, on: true, peer: { id, name: req.peer }, roster }, signKey, gone) };
  }

  /**
   * The choices of `mesh` that count: what `approvals.json` holds under this device's signature,
   * without any line older than one this signer read or signed since it started. A copy of the file
   * put back after `wim approvals off` or `remove` then names nobody. An older line that says what
   * the newest does stands for that one: a choice made again is signed before the command writes it. A new
   * signer has seen nothing: it takes the file as it finds it (SECURITY-MODEL section 7.11).
   */
  private async choices(desk: Desk, mesh: string): Promise<ApprovalRecord[]> {
    const mine = { signPub: b64u.decode(this.file.signPub), device: this.file.id, mesh };
    return latest(approvalsIn(await desk.approvals(mesh), mine)).flatMap((r) => {
      const seen = this.newest.get(`${mesh} ${slotOf(r)}`);
      if (seen !== undefined && newer(seen, r)) return seen.on && r.on && r.peer.id === seen.peer.id && r.peer.name === seen.peer.name ? [seen] : [];
      this.newest.set(`${mesh} ${slotOf(r)}`, r);
      return [r];
    });
  }

  /** Signs one line of `approvals.json`, later than every line about the same slot, whatever the clock says. */
  private async signChoice(desk: Desk, c: Pick<ApprovalRecord, "mesh" | "role" | "on" | "peer" | "roster">, signKey: KeyObject, gone?: AbortSignal): Promise<ApprovalRecord> {
    await this.choices(desk, c.mesh);
    if (gone?.aborted === true) throw new AgentError("refused", "the process that asked went away before you answered: nothing was signed");
    if (this.locked) throw new AgentError("locked", "the signer was locked before it signed: nothing changed");
    const slot = `${c.mesh} ${slotOf(c)}`;
    const at = Math.max(this.o.now(), (this.newest.get(slot)?.at ?? 0) + 1);
    const record = signApproval({ v: 1, device: this.file.id, ...c, at, n: ulid(at) }, signKey);
    this.newest.set(slot, record);
    return record;
  }

  /**
   * Who approves this device's tool calls, and whose this one may be asked to approve, as the signer
   * counts them: only while the mesh's newest roster follows from the one the choice was made with.
   * `uncounted`: the choices it does not follow from, with why. They name nobody, and can be ended.
   * `failed`: the last dialog about a tool call that could not be shown or read, until one is again.
   */
  private async standing(mesh: string, entry: LogEntry): Promise<Record<string, unknown>> {
    entry.mesh = mesh;
    const desk = this.o.desk;
    if (desk === undefined) throw new AgentError("refused", "this signer reads no choices of who approves");
    const all: ApprovalRecord[] = [];
    const uncounted: { choice: ApprovalRecord; why: string }[] = [];
    for (const choice of await this.choices(desk, mesh)) {
      if (!choice.on) continue;
      const why = await desk.roster(mesh, choice.roster).then(() => undefined, (e: unknown) => (e as Error).message);
      if (why === undefined) all.push(choice);
      else uncounted.push({ choice, why });
    }
    const approver = approverOf(all);
    return { ...(approver === undefined ? {} : { approver }), askers: askersOf(all), ...(uncounted.length === 0 ? {} : { uncounted }), ...(this.noDialog === undefined ? {} : { failed: this.noDialog }), passphrase: this.asksPassphrase };
  }

  /**
   * Signs the end of a choice. The person is not asked: it only takes away, which any process that
   * can delete the file can do too, and it must work while a dialog of the device is open.
   */
  private async withdraw(req: z.infer<typeof ARGS.withdraw>, entry: LogEntry): Promise<Record<string, unknown>> {
    Object.assign(entry, { mesh: req.mesh, peer: req.id, type: req.role });
    const desk = this.o.desk;
    const was = desk === undefined ? undefined : (await this.choices(desk, req.mesh)).find((r) => r.on && r.role === req.role && r.peer.id === req.id);
    const signKey = this.signKey;
    if (desk === undefined || was === undefined || signKey === undefined) throw new AgentError("refused", "no such choice counts here: nothing was signed");
    return { approval: await this.signChoice(desk, { mesh: req.mesh, role: req.role, on: false, peer: was.peer, roster: was.roster }, signKey) };
  }

  /**
   * Why the signer does not put `r` to the person or sign their answer (checked when it comes, at
   * its turn, and once more when they answered); else the asking device's name. The name is the one
   * the person accepted, from the signed line: the roster on disk only has to agree.
   */
  private async permitted(desk: Desk, permits: PermitDesk, r: PermitRequest): Promise<string> {
    this.inTime(r);
    const refused = (): AgentError => new AgentError("refused", "you have not accepted tool calls from that device here (`wim approvals accept`)");
    const asker = askersOf(await this.choices(desk, r.mesh)).find((a) => a.peer.id === r.asker);
    if (asker === undefined) throw refused();
    const name = await permits.member(r.mesh, r.asker, asker.roster);
    // Taken back while the roster was read.
    if (this.newest.get(`${r.mesh} ${slotOf(asker)}`)?.on === false) throw refused();
    if (name === undefined) throw new AgentError("refused", "the asking device is not in this mesh's roster");
    // No device is ever renamed (SPEC section 4), so a program changed the roster on this computer.
    if (name !== asker.peer.name) {
      throw new AgentError("refused", `the device you accepted as ${asker.peer.name} is called ${sanitizeForDisplay(name)} in this computer's copy of the roster, so that copy or your choice is wrong: if you know the new name, accept it (\`wim approvals accept ${sanitizeForDisplay(name)}\`)`);
    }
    return name;
  }

  private inTime(r: PermitRequest): void {
    if (r.expires <= this.o.now()) throw new AgentError("refused", "the request expired: nothing was signed");
  }

  /**
   * One tool call of another device, put to the person here and signed as they chose (SPEC section
   * 12, permit). What is signed is the digest of the very request shown, computed here; the asker
   * chooses no field of the decision. Several wait in the order they came, each for its own answer,
   * and none is asked about twice; a device whose calls the person keeps putting off waits longer
   * (PERMIT_LATER), without holding up another's. Unlike a held message's decision there is no code (the person
   * did not start this) and a no starts no wait: the next call may be fine.
   *
   * When the person chose so (`wim approvals passphrase on`), a yes counts only with the passphrase,
   * asked right after it. Without it nothing is approved, and the call is shown again.
   *
   * Only a clear yes or no is signed. Closed, timed out, expired, locked meanwhile, or the asker
   * gone: nothing is, and the prompt at the asking device stays.
   */
  private async permit(r: PermitRequest, entry: LogEntry, gone: AbortSignal | undefined): Promise<Record<string, unknown>> {
    Object.assign(entry, { mesh: r.mesh, peer: r.asker, type: r.tool });
    const desk = this.o.desk;
    const permits = desk?.permits;
    if (desk === undefined || permits === undefined) throw new AgentError("refused", "this signer has no way to tell you from an agent, or no dialog: it takes no decisions on tool calls (start it yourself, `wim signer start`)");
    if (r.approver !== this.file.id) throw new AgentError("refused", "the request is for another device");
    if (r.expires - this.o.now() > PERMIT_MAX_MS + SIGN_SKEW_MS) throw new AgentError("refused", "the request stays open for longer than an hour");
    if (this.asksPassphrase && permits.passphrase === undefined) throw new AgentError("refused", NO_PASSPHRASE_HERE);
    // Whose it is comes first: a device the person never accepted gets no work out of this signer.
    // Then whether it fits a dialog, which costs little, and only then what it says.
    const view = permitView(r, await this.permitted(desk, permits, r));
    const refusal = "cannot" in view ? view.cannot : permitRefusal(r);
    if ("cannot" in view || refusal !== undefined) throw new AgentError("refused", `${refusal}: it is answered at the asking device only`);
    for (const [id, until] of this.permitsSeen) if (until <= this.o.now()) this.permitsSeen.delete(id);
    const key = `${r.asker} ${r.id}`;
    if (this.permitsSeen.has(key)) throw new AgentError("refused", "you were already asked about this request");
    if (this.waiting.length >= PERMIT_QUEUE.total || this.waiting.filter((w) => w.asker === r.asker).length >= PERMIT_QUEUE.perAsker) throw new AgentError("refused", "too many tool calls wait for you already");
    this.permitsSeen.set(key, r.expires);
    this.waiting.push(r);
    try {
      const left = aborted(gone);
      while (this.next() !== r && gone?.aborted !== true) {
        const pause = this.pace(r.asker).until - this.o.now();
        const over = pause > 0 ? timer(pause) : undefined;
        await Promise.race([this.turn.promise, left, ...(over === undefined ? [] : [over.promise])]);
        over?.clear();
      }
      return await this.choose(desk, permits, r, view.lines, entry, gone);
    } finally {
      this.waiting.splice(this.waiting.indexOf(r), 1);
      this.wake();
    }
  }

  /** Waits for a dialog about a tool call. One that cannot be shown or read is an error of its own, kept for `wim approvals status`: to the person it is a click that did nothing. */
  private async dialog<T>(answer: Promise<T>): Promise<T> {
    try {
      return await answer;
    } catch (error) {
      const why = (error as Error).message;
      this.noDialog = { at: this.o.now(), why };
      throw error instanceof AgentError ? error : new AgentError("no_dialog", why);
    }
  }

  /** The turn of one waiting tool call: checked again, shown, and signed on a yes or a no. */
  private async choose(desk: Desk, permits: PermitDesk, r: PermitRequest, lines: string[], entry: LogEntry, gone: AbortSignal | undefined): Promise<Record<string, unknown>> {
    const left = (): void => {
      if (gone?.aborted === true) throw new AgentError("refused", "the request was closed before you answered: nothing was signed");
    };
    const key = (): KeyObject => {
      if (this.signKey === undefined) throw new AgentError("locked", "the signer was locked before it signed: nothing was decided");
      return this.signKey;
    };
    left();
    // Locked while it waited its turn: a yes could not be signed, so it is not asked for.
    key();
    this.deciding = this.showing = true;
    try {
      const name = await this.permitted(desk, permits, r);
      const pace = this.pace(r.asker);
      if (!pace.shown.take()) throw new AgentError("refused", `that device asked more than ${PERMIT_PER_MINUTE} times in a minute: this one is answered there only`);
      let verdict: PermitChoice;
      let again: string[] = [];
      const by = this.asksPassphrase ? permits.passphrase : undefined;
      const after = by === undefined ? [] : ['"Approve once" then asks for the passphrase of this device.'];
      for (;;) {
        const shown = performance.now();
        verdict = await this.dialog(permits.choose([...lines, ...after, ...again], r.expires - this.o.now(), gone));
        left();
        // Too soon to have been read: asked again. "Not now" signs nothing, so it always counts.
        if (verdict !== "later" && performance.now() - shown < (this.o.readMs ?? PERMIT_READ_MS)) {
          again = ["Your answer came before this could be read, so it is asked again."];
          continue;
        }
        const missing = verdict === "allow" && by !== undefined ? await this.unproved(by, r, name, gone) : undefined;
        left();
        if (missing === undefined) break;
        // Time ran out over it: that ends as an unanswered question does.
        if (r.expires <= this.o.now()) {
          verdict = "later";
          break;
        }
        again = [missing];
      }
      this.paced(pace, verdict);
      this.noDialog = undefined;
      entry.type = `${r.tool} ${verdict}`;
      if (verdict === "later") return { verdict };
      // The person may have taken the device back while its question was open: then nothing is signed.
      await this.permitted(desk, permits, r);
      // That read the disk: from here to the signature nothing is waited for.
      left();
      this.inTime(r);
      const signKey = key();
      const at = this.o.now();
      const body = permitDecisionBody(r, verdict, at);
      return { verdict, decision: { ...body, sig: b64u.encode(edSign(null, Buffer.concat([Buffer.from("wim/1 permit\n", "utf8"), canonBytes(body)]), signKey)) } };
    } finally {
      this.callClosed = performance.now();
      this.deciding = this.showing = false;
    }
  }

  /**
   * Asks the person, then hands back the key to sign with: throws when they declined (the next ask
   * then waits a while), when the asker went away, or when the signer was locked meanwhile.
   */
  private async ask(desk: Desk, lines: string[], gone: AbortSignal | undefined, what?: "setting"): Promise<KeyObject> {
    const yes = await (desk.confirm as Exclude<Desk["confirm"], object & { cannot: string }>)(lines, gone, what);
    // An asker that went away is no decline of the person's: it starts no wait.
    if (gone?.aborted === true) throw new AgentError("refused", "the process that asked went away before you answered: nothing was signed");
    this.declined = yes ? { until: 0, ms: 0 } : this.nextBackoff();
    if (!yes) throw new AgentError("refused", "you declined it in the signer: nothing changed");
    const signKey = this.signKey;
    if (signKey === undefined) throw new AgentError("locked", "the signer was locked before it signed: nothing changed");
    return signKey;
  }

  /** The mesh's CI rules as the signer reads them itself: its signed set, the rest, and the text's digest. */
  private async rulesBase(desk: Desk, mesh: string): Promise<{ signed: CiRule[]; unsigned: CiRule[]; digest: string; damaged: boolean }> {
    const text = await desk.rules(mesh);
    const digest = rulesTextDigest(text);
    try {
      return { ...signedBase(parseCiRulesFile("ci-rules.json", text), { signPub: b64u.decode(this.file.signPub), device: this.file.id, mesh }), digest, damaged: false };
    } catch {
      // A file that is not a rules file honours nothing: a change replaces it.
      return { signed: [], unsigned: [], digest, damaged: true };
    }
  }

  /** A signed rule set and the file it goes in, to be written only over the text read (`base`). */
  private signRules(base: { unsigned: CiRule[]; digest: string }, rules: CiRule[], mesh: string, at: number): Record<string, unknown> {
    const signed = signCiRules({ device: this.file.id, mesh, at, n: ulid(at), rules }, this.signKey!);
    return { file: nextSignedFile(signed, base.unsigned), base: base.digest };
  }

  /**
   * For an approve that pins (`pin`): the signed rules with the ids pinned that the held CI notices
   * among `items` carry, and what the person is shown of it. Refused when none pins anything, when a
   * notice's rule is not in the signed set (a session here would not have taken it under that
   * rule), or is pinned to other ids.
   */
  private async pinsOf(desk: Desk, mesh: string, items: readonly HeldCopy[]): Promise<{ base: { unsigned: CiRule[]; digest: string }; rules: CiRule[]; lines: string[] }> {
    const pinning = items.filter((c) => (c.item.ci as { pins?: CiPins } | undefined)?.pins !== undefined);
    if (pinning.length === 0) throw new AgentError("refused", "none of these held messages pins a CI rule's ids: nothing was signed");
    const base = await this.rulesBase(desk, mesh);
    let rules = base.signed;
    const lines: string[] = [];
    for (const { item } of pinning) {
      const ci = item.ci as { rule: string; pins: CiPins };
      try {
        rules = pinRule(rules, ci.rule, ci.pins);
      } catch (e) {
        throw new AgentError("refused", `held CI notice ${item.id}: ${(e as Error).message}: nothing was signed`);
      }
      const rule = rules.find((r) => r.id === ci.rule)!;
      lines.push(`Approving ${item.id} also pins the repository ids of this CI rule, so only that repository can send under it from then on:`, `  ${sanitizeForDisplay(ruleLine(rule))}`);
    }
    return { base, rules, lines };
  }

  /**
   * A change to the device's CI rules (`ci-allow`, `ci-remove`), signed only once the person
   * confirmed it here: the signer reads the rules file itself, starts from the rules it signed
   * before (none when the file is unsigned or its signature fails), and shows the rule in its own
   * words, never text the asking process sent. Rules the file holds unsigned stay unsigned unless
   * the one allowed has their terms (the person approves it again).
   */
  private async ciChange(req: z.infer<typeof ARGS.decide>, desk: Desk, gone: AbortSignal | undefined): Promise<Record<string, unknown>> {
    const base = await this.rulesBase(desk, req.mesh);
    const head = [
      "worldinmotion signer: a process on this computer asks you to change this device's CI rules.",
      `Code ${req.code}: confirm only if you just asked for this yourself (wim ci, VS Code) and it showed you this code. If not, choose Cancel.`,
    ];
    let rules: CiRule[];
    let lines: string[];
    if (req.verdict === "ci-allow") {
      if (req.rule === undefined) throw new AgentError("bad_request", "decide: a ci-allow names its rule");
      let rule: CiRule;
      try {
        rule = checkRule(req.rule as CiRule);
      } catch (e) {
        throw new AgentError("bad_request", `decide: ${(e as Error).message}`);
      }
      if (rulesAfterAllow(base.signed, base.unsigned, rule) > CI_RULES_MAX) throw new AgentError("refused", `this device already has ${CI_RULES_MAX} CI rules, approved here or not: remove one first`);
      if (base.signed.some((r) => ruleKey(r) === ruleKey(rule))) throw new AgentError("refused", "this CI rule is already allowed: nothing to sign");
      // A rule is removed and pinned by its id, so a new rule's id must be new to the file: a reused
      // one would make a later remove or pin of one rule act on another. The asker mints it (its
      // preview and the events process's answer name it), so a reused one is refused, not replaced.
      if ([...base.signed, ...base.unsigned].some((r) => r.id === rule.id)) throw new AgentError("refused", "a CI rule in the file already has this rule's id: nothing to sign");
      const again = base.unsigned.some((r) => ruleKey(r) === ruleKey(rule));
      const others = base.unsigned.filter((r) => ruleKey(r) !== ruleKey(rule)).length;
      rules = [...base.signed, rule];
      lines = [
        ...head,
        again ? "Approve again a CI rule that is in the file without your approval here, so sessions honour it:" : "Allow CI notices to this device under this rule:",
        `  ${sanitizeForDisplay(ruleLine(rule))}`,
        "Then any job that matches it (and anything that job runs) can send your sessions information-only notices. They never assign work and never wake a session.",
        ...patternLines(rule),
        ...(rule.via === "github" && rule.events?.some((e) => e === "pull_request_target" || e === "workflow_run") === true ? ["This rule names pull_request_target or workflow_run: a pull request from a fork can steer those runs."] : []),
        ...(base.damaged ? ["The CI rules file is damaged: confirming replaces it with the rules you approved here."] : []),
        ...(others === 0 ? [] : [`${others} other CI ${others === 1 ? "rule is" : "rules are"} in the file without your approval here: ${others === 1 ? "it stays" : "they stay"} unused, and this does not approve ${others === 1 ? "it" : "them"}.`]),
        `mesh ${req.mesh}`,
      ];
    } else {
      const rule = base.signed.find((r) => r.id === req.ruleId);
      if (rule === undefined) throw new AgentError("refused", "no CI rule you approved here has that id: nothing to sign");
      rules = base.signed.filter((r) => r.id !== req.ruleId);
      lines = [...head, "Remove this CI rule:", `  ${sanitizeForDisplay(ruleLine(rule))}`, "Its notices are dropped from now on; held ones stay held.", `mesh ${req.mesh}`];
    }
    await this.ask(desk, lines, gone);
    return { rules: this.signRules(base, rules, req.mesh, this.o.now()) };
  }

  /** The wait after one more decline: firstMs, then doubling, at most maxMs. */
  private nextBackoff(): { until: number; ms: number } {
    const b = this.o.backoff ?? DECLINE_BACKOFF;
    const ms = Math.min(this.declined.ms === 0 ? b.firstMs : this.declined.ms * 2, b.maxMs);
    return { until: this.o.now() + ms, ms };
  }

  /** A resume's peer: a session address whose device the mesh's roster names, never free text. */
  private async resumed(desk: Desk, mesh: string, peer: string): Promise<{ session: string; device: string; id: string }> {
    if (!sessionAddressSchema.safeParse(peer).success) throw new AgentError("bad_request", "decide: a resume's peer is a session address (name@device)");
    const at = peer.indexOf("@");
    const device = peer.slice(at + 1);
    const id = await desk.device(mesh, device);
    if (id === undefined) throw new AgentError("refused", `no device named ${sanitizeForDisplay(device)} is in this mesh's roster: nothing to resume`);
    return { session: peer.slice(0, at), device, id };
  }

  /**
   * Who it is and whether it is locked (HelloInfo), its own channel key, its run key's certificate,
   * and the run key's signature over the client's nonce, both channel keys and the HelloInfo; with
   * the channel (CHANNEL) for the server to use. The same locked or unlocked. An unlocked signer
   * whose certificate is half spent issues a new run key first.
   */
  private hello(nonce: Uint8Array, clientPub: Uint8Array): Record<string | symbol, unknown> {
    this.refresh();
    const f = this.file;
    const info: HelloInfo = { id: f.id, name: f.name, signPub: f.signPub, boxPub: f.boxPub, locked: this.locked, pid: this.o.pid };
    const mine = ephemeral();
    const transcript = helloTranscript(nonce, clientPub, mine.pub, info);
    const channel = channelFor("signer", mine.privateKey, clientPub, transcript);
    return { ...info, epub: b64u.encode(mine.pub), cert: { ...this.run.body, sig: this.run.sig }, proof: b64u.encode(edSign(null, transcript, this.run.privateKey)), [CHANNEL]: channel };
  }

  private keyOp(op: "sign" | "seal" | "open" | "open2" | "prekey" | "adopt", a: Record<string, unknown>, k: Unlocked, signKey: KeyObject, entry: LogEntry): Record<string, unknown> {
    const me = this.file.id;
    const refuse = (why: string): never => {
      throw new AgentError("refused", why);
    };
    switch (op) {
      case "sign": {
        const type = a["type"] as string;
        const obj = a["obj"] as Record<string, unknown>;
        entry.type = type;
        if (type === "prekey") refuse("prekeys are made by the signer itself (the prekey operation)");
        const owner = OWNER[type];
        if (owner === undefined) throw new AgentError("bad_request", `no signature type ${JSON.stringify(type)}`);
        if (owner(obj) !== me) refuse(`this ${type} object is not this device's`);
        if ((type === "auth" || type === "send") && !(typeof obj["at"] === "number" && Math.abs(obj["at"] - this.o.now()) <= SIGN_SKEW_MS)) {
          refuse(`this ${type} object's time is not within ${SIGN_SKEW_MS / 60_000} minutes of the signer's clock`);
        }
        entry.mesh = typeof obj["mesh"] === "string" ? obj["mesh"] : undefined;
        // The same bytes signObject signs: the type label, then the canonical object without sig.
        const { sig: _sig, ...rest } = obj;
        const message = Buffer.concat([Buffer.from(`wim/1 ${type}\n`, "utf8"), canonBytes(rest)]);
        return { sig: b64u.encode(edSign(null, message, signKey)) };
      }
      case "seal": {
        const req = a as z.infer<typeof sealArgs>;
        Object.assign(entry, { mesh: req.mesh, peer: req.recipient });
        if (req.sender !== me) refuse("a box from another device");
        const box = sealBox(k.keys.boxSec, {
          mesh: req.mesh,
          sender: req.sender,
          recipient: req.recipient,
          aad: b64u.decode(req.aad),
          recipientBox: b64u.decode(req.recipientBox),
          plaintext: b64u.decode(req.plaintext),
          ...(req.prekey === undefined ? {} : { prekey: { id: req.prekey.id, pub: b64u.decode(req.prekey.pub) } }),
        });
        return { box };
      }
      case "open":
      case "open2": {
        const req = a as z.infer<typeof open2Args>;
        Object.assign(entry, { mesh: req.mesh, peer: req.sender });
        if (req.recipient !== me) refuse("a box to another device");
        const open = { mesh: req.mesh, sender: req.sender, recipient: req.recipient, aad: b64u.decode(req.aad), senderBox: b64u.decode(req.senderBox), box: req.box };
        if (op === "open") return opened(openBox(k.keys.boxSec, () => undefined, open));
        return opened(this.openPrekeyBox(req.entry, open, k));
      }
      case "prekey": {
        const mesh = a["mesh"] as string;
        entry.mesh = mesh;
        const at = a["at"] as number;
        // A prekey dated far ahead would sort first in the device's store and push current ones out.
        if (Math.abs(at - this.o.now()) > SIGN_SKEW_MS) refuse(`a prekey's time must be within ${SIGN_SKEW_MS / 60_000} minutes of the signer's clock`);
        const made = createPrekey({ mesh, deviceId: me, signSec: k.keys.signSec, at });
        const sealed = sealPrekeySecret(k.data, made.prekey, made.secret);
        made.secret.fill(0);
        return { prekey: made.prekey, sealed };
      }
      case "adopt": {
        const prekey = a["prekey"] as Prekey;
        entry.mesh = prekey.mesh;
        if (prekey.device !== me || !verifyObject("prekey", prekey, b64u.decode(this.file.signPub))) refuse("not one of this device's prekeys");
        return { sealed: sealPrekeySecret(k.data, prekey, b64u.decode(a["secret"] as string)) };
      }
    }
  }

  /**
   * A scheme 2 box, opened with a sealed prekey secret from `prekeys.json`. The signer keeps the
   * deletion schedule itself: past `until` + 72 hours a prekey is gone, even in a copy of the file.
   */
  private openPrekeyBox(e: { prekey: Prekey; sealed: string }, req: Parameters<typeof openBox>[2], k: Unlocked): Opened {
    if (e.prekey.device !== this.file.id || prekeyDeleteAt(e.prekey) <= this.o.now()) return "key_expired";
    if (!("s" in req.box) || req.box.p !== e.prekey.id) return "decrypt_failed";
    const secret = openPrekeySecret(k.data, e.prekey, e.sealed);
    if (secret === undefined) return "decrypt_failed";
    try {
      return openBox(undefined, () => secret, req);
    } finally {
      secret.fill(0);
    }
  }
}

function opened(o: Opened): Record<string, unknown> {
  return typeof o === "string" ? { reason: o } : { opened: b64u.encode(o) };
}

/** Whether a signer answers at `endpoint` now (a connect that succeeds). */
export function answers(endpoint: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection(endpoint);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

/**
 * The signer's socket. Each connection's requests are answered in order, one at a time; separate
 * connections run side by side. After an unlocked signer's `hello`, a connection's lines are
 * sealed on its channel. `stop` answers, then closes everything.
 *
 * The signer holds its endpoint's identity (POSIX: the socket file's inode) from the moment it
 * listens. If the path comes to name anything else (renamed away, or a process put its own socket
 * there), the signer locks and stops: checked before every request, and every `watchMs`.
 */
export class AgentServer {
  private server: Server | undefined;
  private readonly sockets = new Set<Socket>();
  private stopping = false;
  private identity: string | undefined;
  private watcher: NodeJS.Timeout | undefined;
  readonly stopped: Promise<void>;
  private resolveStopped!: () => void;
  private readonly o: { signer: Signer; endpoint: string; files: EndpointFiles; watchMs?: number };

  constructor(o: { signer: Signer; endpoint: string; files: EndpointFiles; watchMs?: number }) {
    this.o = o;
    this.stopped = new Promise((r) => (this.resolveStopped = r));
  }

  /**
   * Listens. Refuses when a signer already answers there; a stale socket file is replaced. A
   * request that comes in before the endpoint's identity is recorded waits for it (`bound`), and
   * the listener is this server's from the start, so a close at any point closes it.
   */
  async listen(): Promise<void> {
    if (await answers(this.o.endpoint)) throw new AgentError("running", `a signer is already running at ${this.o.endpoint}`);
    await this.o.files.clear(this.o.endpoint);
    let markBound!: () => void;
    this.bound = new Promise<void>((resolve) => (markBound = resolve));
    const server = createServer((socket) => this.serve(socket));
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.o.endpoint, () => resolve());
    });
    await this.o.files.secure(this.o.endpoint);
    this.identity = await this.o.files.id(this.o.endpoint);
    markBound();
    this.watcher = setInterval(() => void this.watch(), this.o.watchMs ?? 2000);
    this.watcher.unref();
  }

  /** Resolves once listen() has recorded the endpoint's identity. */
  private bound: Promise<void> = Promise.resolve();

  /** Whether the endpoint still names this signer's own socket. */
  private async owned(): Promise<boolean> {
    return (await this.o.files.id(this.o.endpoint)) === this.identity;
  }

  /** Locks and stops when the endpoint is no longer this signer's own; stops when it is locked and its certificate ran out. */
  async watch(): Promise<void> {
    this.afterWatch(await this.owned());
  }

  private afterWatch(owned: boolean): void {
    if (!owned) this.replacedNow();
    else if (this.o.signer.spent) void this.close();
    else this.o.signer.refresh();
  }

  private replacedNow(): void {
    this.o.signer.replaced();
    void this.close();
  }

  private serve(socket: Socket): void {
    this.sockets.add(socket);
    socket.setEncoding("utf8");
    let buffered = "";
    let queue: Promise<void> = Promise.resolve();
    // `gone`: aborted when the connection closes, so a decision whose asker went away is never signed.
    const closed = new AbortController();
    const state: { channel?: Channel; gone: AbortSignal } = { gone: closed.signal };
    socket.on("error", () => undefined);
    socket.on("close", () => {
      this.sockets.delete(socket);
      closed.abort();
    });
    socket.on("data", (chunk: string) => {
      buffered += chunk;
      // A request past the limit ends the connection.
      if (buffered.length > MAX_LINE) {
        socket.destroy();
        return;
      }
      for (let nl = buffered.indexOf("\n"); nl !== -1; nl = buffered.indexOf("\n")) {
        const line = buffered.slice(0, nl);
        buffered = buffered.slice(nl + 1);
        queue = queue.then(() => this.request(socket, line, state));
      }
    });
  }

  private async request(socket: Socket, line: string, state: { channel?: Channel; gone: AbortSignal }): Promise<void> {
    await this.bound;
    return this.dispatch(socket, line, state, await this.owned());
  }

  /** Someone else's socket at the path: nothing is answered, and the signer locks and stops. */
  private dispatch(socket: Socket, line: string, state: { channel?: Channel; gone: AbortSignal }, owned: boolean): Promise<void> {
    if (!owned) {
      socket.destroy();
      this.replacedNow();
      return Promise.resolve();
    }
    return this.handleLine(line, state).then((handled) => this.answerLine(socket, state, handled));
  }

  /** The answer to one line, or undefined for a sealed line that does not open (the connection then ends). */
  private async handleLine(line: string, state: { channel?: Channel; gone: AbortSignal }): Promise<{ op: string; answer: Answer } | undefined> {
    const text = state.channel === undefined ? line : unseal(state.channel, line);
    if (text === undefined) return undefined;
    let i: unknown = 0;
    let op = "";
    try {
      const req = JSON.parse(text) as { i?: unknown; op?: unknown; a?: unknown };
      i = req.i;
      op = String(req.op);
      return { op, answer: { i, r: await this.o.signer.handle(op, req.a ?? {}, state.gone) } };
    } catch (error) {
      return { op, answer: { i, e: { code: error instanceof AgentError ? error.code : "bad_request", message: (error as Error).message } } };
    }
  }

  /**
   * Writes an answer (sealed on the channel when there is one), takes up the channel a `hello`
   * opened, and acts on `stop`. Kept synchronous: every branch after the awaits is here.
   */
  private answerLine(socket: Socket, state: { channel?: Channel }, handled: { op: string; answer: Answer } | undefined): void {
    if (handled === undefined) {
      socket.destroy();
      return;
    }
    const text = JSON.stringify(handled.answer);
    const out = `${state.channel === undefined ? text : JSON.stringify({ x: state.channel.seal(text) })}\n`;
    const opened = handled.answer.r?.[CHANNEL] as Channel | undefined;
    if (opened !== undefined) state.channel = opened;
    if (handled.op !== "stop" || handled.answer.r === undefined) {
      // A connection that went away meanwhile drops the answer (its error is ignored above).
      socket.write(out);
      return;
    }
    // Stopped listening before the answer goes out, so a client that has the answer finds the
    // endpoint closed (`wim signer unlock` relies on that to tell a signer from an impostor). The
    // answer is flushed, then this connection is closed like every other.
    this.server!.close();
    socket.end(out, () => socket.destroy());
    void this.close(socket);
  }

  /**
   * Stops listening, closes every connection (but `answering`, which closes itself once its
   * answer is out) and wipes the keys. It waits for no client: one that keeps its end of a
   * connection open, or a Windows pipe slow to report its close, does not keep it running.
   */
  async close(answering?: Socket): Promise<void> {
    if (this.stopping) return this.stopped;
    this.stopping = true;
    clearInterval(this.watcher);
    this.o.signer.lock();
    for (const s of this.sockets) if (s !== answering) s.destroy();
    await new Promise<void>((resolve) => (this.server === undefined ? resolve() : this.server.close(() => resolve())));
    this.resolveStopped();
  }
}

type Answer = { i: unknown; r?: Record<string | symbol, unknown>; e?: { code: string; message: string } };
