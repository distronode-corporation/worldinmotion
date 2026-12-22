// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// Decisions on held messages, signed by the signer (`wim signer`) once the person confirmed them
// there. With an encrypted key file, an approve, refuse or resume reaches a session only as one of
// these: the signer read the items from disk itself, showed them to the person in its own terminal
// or dialog, and signed exactly those ids, each bound to a digest of the item it showed. A mark file
// any process can write is refused. Without a signer nothing here is used (SECURITY-MODEL 7.2).

import { b64u, canonBytes, isId22, isUlid, sha256, utf8, type PermitDecision, type PermitRequest } from "@worldinmotion/protocol";
import { randomInt, sign as edSign, verify, type KeyObject } from "node:crypto";
import { z } from "zod";
import { agentEndpoint, type AgentEnv } from "./agentpath.ts";
import type { ApprovalRecord, ApprovalRole } from "./approvals.ts";
import { ed25519Public } from "./channel.ts";
import { SetupError } from "./errors.ts";
import { preview, type HeldItem } from "./held.ts";
import type { CiRule, CiRulesFile } from "./cirules.ts";
import { SignerClient } from "./signer.ts";

/** What a decision does: release (`approve`), drop (`refuse`), or release and lift the breaker's pause on `peer` (`resume`). */
export type DecisionVerdict = "approve" | "refuse" | "resume";

export type DecisionItem = { id: string; digest: string };

/** One held copy of an item as the signer read it, with the name of the session holding it. */
export type HeldCopy = { item: HeldItem; session: string };

/** A decision as the signer signed it. */
export type Decision = {
  v: 1;
  /** The device whose signer signed it: a session takes only its own device's. */
  device: string;
  mesh: string;
  verdict: DecisionVerdict;
  /** For `resume`: the address whose device's pause is lifted. */
  peer?: string;
  /** Every held copy the person was shown: its id and the digest of the item as it was read. */
  items: DecisionItem[];
  at: number;
  /** A fresh ULID: the decision's own name, and its file's. */
  n: string;
  sig: string;
};

/**
 * How long a decision is good for after the signer signed it: as long as a message can be (SPEC
 * section 6, 47 hours, with room), so one left for a session that is not running still applies
 * when it next runs. A replay releases nothing new either way: it names ids, each bound to a digest
 * of its item, and a decided id is never held again.
 */
export const DECISION_TTL_MS = 48 * 60 * 60_000;

/** How far into the future a decision's time may be (the signer's clock against the session's). */
export const DECISION_SKEW_MS = 5 * 60_000;

/** How long a client waits for the person to answer the signer (its dialog or terminal). */
export const DECIDE_WAIT_MS = 6 * 60_000;

/**
 * At most this many ids in one decision: the most a UI may send in one set (`wim events`), so a set
 * is always one decision. More (a resume of a long pause, a large set at the command line) is asked
 * in chunks of this size (decisionsFor), each its own confirmation.
 */
export const MAX_DECISION_IDS = 1000;

/**
 * At most this many signed copies in one decision (an id held in several sessions is one copy per
 * distinct version): what a session takes, so the signer refuses more before the person is asked.
 */
export const MAX_DECISION_ITEMS = MAX_DECISION_IDS * 8;

/** The signed bytes' label: no other signature of the device's key (SPEC section 3, design.md) uses it. */
const LABEL = "wim-agent/2 held-decision\n";

const ulidSchema = z.string().refine(isUlid, "expected a ULID");
const digestSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/, "expected a digest");

export const decisionSchema = z.strictObject({
  v: z.literal(1),
  device: z.string().refine(isId22, "expected a device id"),
  mesh: z.string().max(64),
  verdict: z.enum(["approve", "refuse", "resume"]),
  peer: z.string().min(1).max(200).optional(),
  items: z.array(z.strictObject({ id: ulidSchema, digest: digestSchema })).max(MAX_DECISION_ITEMS),
  at: z.int().min(0),
  n: ulidSchema,
  sig: z.string().max(200),
});

/**
 * A held copy the signer takes as one: anything else in a held directory (a file planted or
 * damaged, a time no date can show) is no item, never shown or signed. Fields it does not name are
 * kept: the digest is over the copy as it is.
 */
export const heldItemSchema = z.looseObject({
  id: ulidSchema,
  from: z.string().max(300),
  device: z.string().max(64),
  kind: z.enum(["msg", "task", "result", "file"]),
  at: z.int().min(0).max(8.64e15),
  preview: z.string(),
  rendered: z.string(),
  reason: z.enum(["policy", "breaker", "assignment"]),
  entry: z.looseObject({ text: z.string() }),
  ci: z.looseObject({ rule: z.string() }).optional(),
});

/**
 * What the person is shown of a copy, and what is delivered: two copies of one id that differ in
 * any of it are refused (the person would be shown one and approve the other). Which session holds
 * it, and why (a policy or a breaker hold, its pause), may differ.
 */
export function shownOf(item: HeldItem): string {
  const { from, device, kind, at, entry, rendered, ci, fileInfo } = item;
  return b64u.encode(sha256(canonBytes({ from, device, kind, at, text: entry.text, ...(ci === undefined ? {} : { ci, rendered }), ...(fileInfo === undefined ? {} : { fileInfo }) })));
}

/** A digest of a held item as it is on disk: a decision releases a copy only while it is unchanged. */
export function heldDigest(item: HeldItem): string {
  return b64u.encode(sha256(canonBytes(item)));
}

function signedBytes(body: Omit<Decision, "sig">): Uint8Array {
  return new Uint8Array(Buffer.concat([utf8(LABEL), canonBytes(body)]));
}

/** Signs a decision with the device key (the signer, after the person confirmed it). */
export function signDecision(body: Omit<Decision, "sig">, signKey: KeyObject): Decision {
  return { ...body, sig: b64u.encode(edSign(null, signedBytes(body), signKey)) };
}

/**
 * The decision in `raw` if it is one this session may act on: well formed, for this device and
 * mesh, signed by the device's key, and current. Otherwise why not, for the log.
 */
export function checkDecision(raw: unknown, o: { signPub: Uint8Array; device: string; mesh: string; now: number }): Decision | { refused: string } {
  const parsed = decisionSchema.safeParse(raw);
  if (!parsed.success) return { refused: "it is not a decision" };
  const d = parsed.data as Decision;
  if (d.device !== o.device || d.mesh !== o.mesh) return { refused: "it is for another device or mesh" };
  if (d.verdict === "resume" && d.peer === undefined) return { refused: "a resume names no peer" };
  const { sig, ...body } = d;
  let good = false;
  try {
    good = verify(null, signedBytes(body), ed25519Public(o.signPub), b64u.decode(sig));
  } catch {
    good = false;
  }
  if (!good) return { refused: "its signature is not this device's signer's" };
  if (o.now - d.at > DECISION_TTL_MS) return { refused: `it is more than ${DECISION_TTL_MS / 3_600_000} hours old` };
  if (d.at - o.now > DECISION_SKEW_MS) return { refused: "it is dated in the future" };
  return d;
}

/** Whether a decision covers this held copy: its id, with the digest of the item as the person was shown it. */
export function covers(d: Decision, item: HeldItem): boolean {
  const digest = heldDigest(item);
  return d.items.some((i) => i.id === item.id && i.digest === digest);
}

/** What a client asks the signer to decide. The signer reads the items itself; `ids` only names them. */
export type DecideRequest = { mesh: string; verdict: DecisionVerdict; ids: readonly string[]; peer?: string; code: string };

/**
 * A change to the device's CI rules the signer is asked to confirm and sign (cirules.ts): a rule to
 * allow, or the id of a rule it signed before to remove. The signer reads the rules file itself.
 */
export type CiChangeRequest = { mesh: string; verdict: "ci-allow"; rule: CiRule; code: string } | { mesh: string; verdict: "ci-remove"; ruleId: string; code: string };

/** The rules file a signed change produced, to be written only over the text the signer read (`base`). */
export type SignedRules = { file: CiRulesFile; base: string };

/**
 * A fresh code for one request: the asking process shows it, the signer shows it too, and the
 * person confirms only when the two match. Another process's request, timed to come when the
 * person expects one, shows a code they were never given.
 */
export function decisionCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, "0");
}

/** A code as `decide` takes it: six digits. */
export const CODE_RE = /^\d{6}$/;

/**
 * Asks this device's signer for a decision, on a connection of its own (the person may take
 * minutes, and a connection answers in order). The signer shows the items in its own terminal or
 * dialog and signs only what the person confirms there; every refusal is thrown as a SetupError in
 * the signer's words.
 */
export async function requestDecision(o: { root: string; env: AgentEnv; signPub: Uint8Array }, req: DecideRequest, stop?: AbortSignal): Promise<Decision> {
  return (await requestSigned(o, req, stop))["decision"] as Decision;
}

/**
 * An approve of held CI notices that pin their rules' ids, with the change to the signed rules the
 * signer made of it (`rules`); it refuses one that pins nothing. Refusals as requestDecision.
 */
export async function requestPinning(o: { root: string; env: AgentEnv; signPub: Uint8Array }, req: DecideRequest & { verdict: "approve" }, stop?: AbortSignal): Promise<{ decision: Decision; rules: SignedRules }> {
  const r = await requestSigned(o, { ...req, pin: true }, stop);
  return { decision: r["decision"] as Decision, rules: r["rules"] as SignedRules };
}

/** A change to the CI rules, signed once the person confirmed it in the signer. Refusals as requestDecision. */
export async function requestCiChange(o: { root: string; env: AgentEnv; signPub: Uint8Array }, req: CiChangeRequest, stop?: AbortSignal): Promise<SignedRules> {
  return (await requestSigned(o, { ...req, ids: [] }, stop, CI_NEEDS_SIGNER))["rules"] as SignedRules;
}

/** How long the signer may take to answer what asks nobody. */
const STANDING_WAIT_MS = 10_000;

/** Who approves this device's tool calls, or whose it approves (approvals.ts): the device's name, which the signer looks up. */
export type ApprovalRequest = { mesh: string; verdict: ApprovalRole; peer: string; code: string };

/** A choice of approver or asker, signed once the person confirmed it in the signer. Refusals as requestDecision. */
export async function requestApproval(o: { root: string; env: AgentEnv; signPub: Uint8Array }, req: ApprovalRequest, stop?: AbortSignal): Promise<ApprovalRecord> {
  return (await requestSigned(o, { ...req, ids: [] }, stop, APPROVALS_NEED_SIGNER))["approval"] as ApprovalRecord;
}

/** What `requestStanding` gives. `uncounted`: choices that name nobody while the mesh's roster does not follow from theirs, and why. `failed`: when and why the last tool call could not be put to the person here. */
export type Standing = { approver?: ApprovalRecord; askers: ApprovalRecord[]; uncounted?: { choice: ApprovalRecord; why: string }[]; failed?: { at: number; why: string }; passphrase: boolean };

/** Who approves this device's tool calls and whose it may be asked to, as its signer counts them, and whether a yes here takes the passphrase. */
export async function requestStanding(o: { root: string; env: AgentEnv; signPub: Uint8Array }, mesh: string): Promise<Standing> {
  return (await atSigner(o, "approvals", { mesh }, STANDING_WAIT_MS, undefined, "the signer did not say")) as Standing;
}

/** Whether a yes to a tool call takes the passphrase here too, changed once the person typed it in the signer. */
export async function requestPassphrase(o: { root: string; env: AgentEnv; signPub: Uint8Array }, req: { mesh: string; on: boolean; code: string }, stop?: AbortSignal): Promise<void> {
  await atSigner(o, "decide", { mesh: req.mesh, verdict: req.on ? "passphrase-on" : "passphrase-off", ids: [], code: req.code }, DECIDE_WAIT_MS, stop, "this is changed only in the signer, with your passphrase");
}

/** The signed end of one choice (`off`, `remove`). */
export async function requestWithdraw(o: { root: string; env: AgentEnv; signPub: Uint8Array }, choice: { mesh: string; role: ApprovalRole; id: string }): Promise<ApprovalRecord> {
  return (await atSigner(o, "withdraw", choice, STANDING_WAIT_MS, undefined, "the signer did not sign it"))["approval"] as ApprovalRecord;
}

/**
 * Puts another device's tool call to the person through this device's signer, for at most `ms`:
 * the decision it signed, or undefined when they gave none. Refusals as requestDecision.
 */
export async function requestPermit(o: { root: string; env: AgentEnv; signPub: Uint8Array }, request: PermitRequest, ms: number, stop?: AbortSignal): Promise<PermitDecision | undefined> {
  // A little longer than the request: the signer ends its own dialog when the time is up.
  const answer = await atSigner(o, "permit", { request }, ms + 5_000, stop, "the signer did not take it");
  return answer["decision"] as PermitDecision | undefined;
}

async function requestSigned(
  o: { root: string; env: AgentEnv; signPub: Uint8Array },
  req: (DecideRequest | CiChangeRequest | ApprovalRequest) & { ids: readonly string[]; pin?: true },
  stop: AbortSignal | undefined,
  needs = NEEDS_SIGNER,
): Promise<Record<string, unknown>> {
  const extra = "rule" in req ? { rule: req.rule } : "ruleId" in req ? { ruleId: req.ruleId } : "peer" in req && req.peer !== undefined ? { peer: req.peer } : {};
  if (req.pin === true) Object.assign(extra, { pin: true });
  return atSigner(o, "decide", { mesh: req.mesh, verdict: req.verdict, ids: [...req.ids], code: req.code, ...extra }, DECIDE_WAIT_MS, stop, needs);
}

/** One question to the signer on a connection of its own, ended when `stop` aborts. */
async function atSigner(o: { root: string; env: AgentEnv; signPub: Uint8Array }, op: "decide" | "permit" | "approvals" | "withdraw", args: Record<string, unknown>, waitMs: number, stop: AbortSignal | undefined, needs: string): Promise<Record<string, unknown>> {
  const client = new SignerClient({ endpoint: () => agentEndpoint(o.root, o.env, false), expect: o.signPub });
  // Stopped (the asking process ends): the connection closes at once, and the signer, seeing its
  // asker gone, signs nothing even if the person then confirms.
  const onStop = (): void => client.close();
  stop?.addEventListener("abort", onStop, { once: true });
  try {
    stop?.throwIfAborted();
    // Connected and checked first, then the stop looked at again: one given while connecting sends no `decide`.
    await client.hello();
    stop?.throwIfAborted();
    return await client.call(op, args, waitMs);
  } catch (error) {
    throw new SetupError(`${needs}: ${stop?.aborted === true ? "stopped before the signer answered; nothing was decided" : (error as Error).message}`, { cause: error });
  } finally {
    stop?.removeEventListener("abort", onStop);
    client.close();
  }
}

/**
 * `ids` in chunks of at most `size` (MAX_DECISION_IDS, the most the signer takes), in order; one
 * empty chunk for none (a resume of an empty pause).
 */
export function idChunks(ids: readonly string[], size = MAX_DECISION_IDS): string[][] {
  const out: string[][] = [];
  for (let i = 0; i < ids.length; i += size) out.push(ids.slice(i, i + size));
  return out.length === 0 ? [[]] : out;
}

/**
 * The signer's decisions over `ids`: one per chunk of `size`, asked in order, so no request carries
 * more ids than the signer takes. A refusal of any chunk is thrown, and nothing is decided.
 */
export async function decisionsFor(ask: (ids: readonly string[]) => Promise<Decision>, ids: readonly string[], size = MAX_DECISION_IDS): Promise<Decision[]> {
  const out: Decision[] = [];
  for (const chunk of idChunks(ids, size)) out.push(await ask(chunk));
  return out;
}

/**
 * Of a device's decisions, the one that names `id`; the first when none does (it covers nothing of
 * that id, so nothing is decided by it). Undefined without decisions (no signer).
 */
export function decisionFor(ds: readonly Decision[] | undefined, id: string): Decision | undefined {
  return ds === undefined ? undefined : (ds.find((d) => d.items.some((i) => i.id === id)) ?? ds[0]);
}

/** A device's way to ask its signer for decisions (the events process's `decide`). */
export function decider(o: { root: string; env: AgentEnv; signPub: Uint8Array }): (req: DecideRequest, stop?: AbortSignal) => Promise<Decision> {
  return (req, stop) => requestDecision(o, req, stop);
}

/** The start of every refusal a change to the CI rules gets from the signer side. */
export const CI_NEEDS_SIGNER = "this device's keys are in the signer, so a change to its CI rules needs the signer to confirm it with you";

/** The start of every refusal a choice of approver or asker gets from the signer side. */
export const APPROVALS_NEED_SIGNER = "who may approve is signed by this device's signer, once you confirm it there";

/** The start of every refusal a decision gets from the signer side. */
export const NEEDS_SIGNER = "this device's keys are in the signer, so a decision on held messages needs the signer to confirm it with you";

/** Said when an unsigned decision (a mark file) is refused. */
export function unsignedRefusal(what: string): string {
  return `refused an unsigned ${what}: this device's keys are in the signer, so a decision on held messages is taken only with the signer's confirmation (\`wim held\` in your own terminal, or VS Code). A file anything can write is not one`;
}

/** How many items the signer lists one by one; the rest are counted. */
const SHOWN = 10;

/** One line of free text from a peer or a file on disk: sanitized, whitespace and line breaks collapsed. */
function one(text: string, max = 100): string {
  return preview(text, max);
}

/**
 * What the signer shows the person before it signs: the code of the request, what the decision
 * does, then each item it read from disk itself (never text the asking process sent), its sender,
 * sessions, kind, time and first line; for a CI notice, the text that is delivered. The first
 * lines say to decline anything the person did not just ask for. `peer`: a resume's peer, as the
 * roster names its device.
 */
export function decisionView(req: DecideRequest, copies: readonly HeldCopy[], peer?: { session: string; device: string; id: string }): string[] {
  const ids = [...new Set(copies.map((c) => c.item.id))];
  const n = ids.length === 1 ? "1 held message" : `${ids.length} held messages`;
  const what =
    req.verdict === "approve"
      ? `Approve ${n}: they are delivered to your agents.`
      : req.verdict === "refuse"
        ? `Refuse ${n}: they are dropped, never delivered.`
        : `Resume ${one(peer!.session, 64)}@${one(peer!.device, 64)} (device id ${peer!.id}): lift the loop breaker's pause on its device and release ${n}.`;
  const lines = [
    "worldinmotion signer: a process on this computer asks you to decide on held messages.",
    `Code ${req.code}: confirm only if you just asked for this yourself (wim held, VS Code) and it showed you this code. If not, choose Cancel.`,
    what,
  ];
  for (const [i, id] of ids.slice(0, SHOWN).entries()) {
    const mine = copies.filter((c) => c.item.id === id);
    const r = mine[0]!.item;
    const text = r.ci === undefined ? r.entry.text : r.rendered;
    lines.push(`${i + 1}. from ${one(r.from)} to ${mine.map((c) => one(c.session, 64)).join(", ")}, ${one(r.kind, 16)}, ${new Date(r.at).toISOString()}: ${one(text)}`);
  }
  if (ids.length > SHOWN) lines.push(`... and ${ids.length - SHOWN} more.`);
  lines.push(`mesh ${req.mesh}`);
  return lines;
}
