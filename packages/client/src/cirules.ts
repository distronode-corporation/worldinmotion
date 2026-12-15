// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// The person's CI sender rules (SPEC section 18): which repositories, refs and workflows may send
// this device notices. They live in `ci-rules.json` beside the mesh config, change only through
// `wim ci allow|remove`, the VS Code extension's CI rules view and a held notice's approval, and
// are matched exactly, a ref pattern by its prefix. The relay only ever learns a hash of each
// GitHub rule's repository and ref (its tag).
//
// Two file formats. Version 1 is a plain list, which a device without the signer reads and writes.
// Version 2 is written by a device whose keys are in the signer: its `rules` are signed by the
// device key, after the person confirmed the change in the signer's own terminal or dialog, and a
// session on such a device honours only those. Rules it holds unsigned (`unsigned`: a version 1
// file's rules when the signer was set up, or anything else that wrote one) are listed and never
// honoured there until the person approves each again (SECURITY-MODEL section 7.6).

import { b64u, canonBytes, CI_REF_MAX, ciRefMatches, ciRuleRefSchema, ciRuleTag, GITHUB_ISSUER, isCiRefPattern, isCiRuleRef, isId22, isUlid, parseJson, sanitizeForDisplay, sha256, utf8, type CiClaims } from "@worldinmotion/protocol";
import { sign as edSign, verify, type KeyObject } from "node:crypto";
import { dirname, join } from "node:path";
import { z } from "zod";
import { ed25519Public } from "./channel.ts";
import { readText, withLock, writeJson, writeNew, type FsEnv } from "./fsx.ts";

/** At most this many rules (the relay holds at most 64 tags per device). */
export const CI_RULES_MAX = 64;

/** The events a fork can steer on the default branch's ref: refused unless a rule names them. */
export const PRIVILEGED_EVENTS: readonly string[] = ["pull_request_target", "workflow_run"];

const id = z.string().regex(/^[0-9]{1,20}$/);
// A full ref or a ref pattern (one trailing `*`), as the protocol defines them; any other spelling
// makes the whole file invalid (SPEC section 18).
const ref = ciRuleRefSchema;
const environment = z.string().min(1).max(255).regex(/^[^\u0000-\u001f\u007f]+$/);
const ruleId = z.string().regex(/^[0-9A-Z]{26}$/);
/** Whether `x` has the shape of a rule's id. */
export const isCiRuleId = (x: unknown): x is string => ruleId.safeParse(x).success;

/** `owner/repo`, lower-cased. */
export const GITHUB_REPO = /^[a-z0-9_.-]{1,100}\/[a-z0-9_.-]{1,100}$/;
/** `group/subgroup/project`, lower-cased. */
export const GITLAB_REPO = /^[a-z0-9_.-]{1,255}(\/[a-z0-9_.-]{1,255}){1,20}$/;
/** A workflow file directly under `.github/workflows/`. */
export const WORKFLOW_FILE = /^[A-Za-z0-9_.-]{1,200}\.ya?ml$/;
/** A GitHub event name. */
export const EVENT_NAME = /^[a-z_]{1,64}$/;

const githubRule = z.strictObject({
  id: ruleId,
  via: z.literal("github"),
  repo: z.string().regex(GITHUB_REPO),
  ref,
  workflow: z.string().regex(WORKFLOW_FILE),
  events: z.array(z.string().regex(EVENT_NAME)).min(1).max(16).optional(),
  environment: environment.optional(),
  hold: z.literal(true).optional(),
  pins: z.strictObject({ repositoryId: id, ownerId: id }).optional(),
});

const gitlabRule = z.strictObject({
  id: ruleId,
  via: z.literal("gitlab"),
  repo: z.string().regex(GITLAB_REPO),
  ref,
  unprotected: z.literal(true).optional(),
  environment: environment.optional(),
  hold: z.literal(true).optional(),
  pins: z.strictObject({ projectId: id, namespaceId: id }).optional(),
});

const ruleSchema = z.discriminatedUnion("via", [githubRule, gitlabRule]);
/** Whether no two of `rules` share an id: a rule is removed and pinned by its id. */
const uniqueIds = (rules: readonly { id: string }[]): boolean => new Set(rules.map((r) => r.id)).size === rules.length;
const rulesList = z.array(ruleSchema).max(CI_RULES_MAX).refine(uniqueIds);
const plainSchema = z.strictObject({ v: z.literal(1), rules: rulesList });
/** Who signed a version 2 file's `rules`, and when: the signature is over these with the rules. */
const signatureSchema = z.strictObject({
  device: z.string().refine(isId22, "expected a device id"),
  mesh: z.string().max(64),
  at: z.int().min(0),
  n: z.string().refine(isUlid, "expected a ULID"),
  sig: z.string().max(200),
});
// Signed and unsigned rules together stay within the limit: a session without the signer honours both.
const signedSchema = z
  .strictObject({ v: z.literal(2), rules: rulesList, signed: signatureSchema, unsigned: rulesList.optional() })
  .refine((f) => uniqueIds([...f.rules, ...(f.unsigned ?? [])]))
  .refine((f) => f.rules.length + (f.unsigned?.length ?? 0) <= CI_RULES_MAX);
const fileSchema = z.union([plainSchema, signedSchema]);

export type GithubRule = z.infer<typeof githubRule>;
export type GitlabRule = z.infer<typeof gitlabRule>;
export type CiRule = z.infer<typeof ruleSchema>;
/** A version 2 file's signature block. */
export type CiRulesSignature = z.infer<typeof signatureSchema>;
/** `ci-rules.json` as it is on disk. */
export type CiRulesFile = { v: 1; rules: CiRule[] } | { v: 2; rules: CiRule[]; signed: CiRulesSignature; unsigned?: CiRule[] };
/** The ids a rule pins: a GitHub repository's and owner's, or a GitLab project's and namespace's. */
export type CiPins = Record<string, string>;

/**
 * Checks a rule before it is shown for approval or written; throws a readable error for anything
 * the file would refuse, and for a rule the signer could not sign (text that is not valid Unicode,
 * such as a lone surrogate in its environment). A file that already holds such a rule is read as
 * before, so the rule can still be listed and removed.
 */
export function checkRule(rule: CiRule): CiRule {
  const parsed = ruleSchema.safeParse(rule);
  if (!parsed.success) throw new TypeError(`invalid CI rule: ${parsed.error.issues[0]!.path.join(".")}: ${parsed.error.issues[0]!.message}`);
  try {
    canonBytes(parsed.data);
  } catch {
    throw new TypeError("invalid CI rule: it holds text that is not valid Unicode");
  }
  return parsed.data;
}

/** A `ci-rules.json` whose text is not exactly a rules file. */
export class CiRulesFileError extends Error {}

/** A rules file's text as a file, or undefined for none; throws on a file that is not exactly one. */
export function parseCiRulesFile(path: string, text: string | undefined): CiRulesFile | undefined {
  if (text === undefined) return undefined;
  const json = parseJson(text);
  const parsed = json.ok ? fileSchema.safeParse(json.value) : undefined;
  if (parsed?.success !== true) throw new CiRulesFileError(`${path}: not a valid CI rules file`);
  return parsed.data as CiRulesFile;
}

/**
 * The file on disk, or undefined when there is none. Throws on a file that is not exactly a rules
 * file: the command line shows that, and a session then allows nothing.
 */
export async function readCiRulesFile(path: string): Promise<CiRulesFile | undefined> {
  return parseCiRulesFile(path, await readText(path));
}

/** Every rule a file holds, signed or not: what a person is shown and what held notices are grouped by. */
export function allRules(file: CiRulesFile | undefined): CiRule[] {
  if (file === undefined) return [];
  return file.v === 1 ? file.rules : [...file.rules, ...(file.unsigned ?? [])];
}

/**
 * Every rule on disk, signed or not, or undefined when there is no file; throws like
 * `readCiRulesFile`. For listing and grouping: what a session honours is `honouredRules`.
 */
export async function readCiRules(path: string): Promise<CiRule[] | undefined> {
  const file = await readCiRulesFile(path);
  return file === undefined ? undefined : allRules(file);
}

/** Every rule on disk; none when there is no file. Throws like `readCiRules`. */
export async function loadCiRules(path: string): Promise<CiRule[]> {
  return (await readCiRules(path)) ?? [];
}

/** Writes a file (0600, atomically). */
export async function saveCiRulesFile(path: string, file: CiRulesFile, env: FsEnv): Promise<void> {
  await writeJson(path, fileSchema.parse(file), env);
}

/** Writes the rules as a plain (version 1) file. */
export async function saveCiRules(path: string, rules: readonly CiRule[], env: FsEnv): Promise<void> {
  await saveCiRulesFile(path, { v: 1, rules: [...rules] }, env);
}

/**
 * Changes the file on disk under its own lock: reads it again, hands it to `change` (which may
 * throw to refuse), and writes what it returns. Every change to `ci-rules.json` the signer did not
 * sign goes through here, after the person's confirmation, so two commands in two terminals never
 * write back a list the other changed in the meantime. A damaged file is refused.
 */
export async function updateCiRulesFile(path: string, env: FsEnv, change: (file: CiRulesFile | undefined) => CiRulesFile): Promise<void> {
  await withLock(`${path}.lock`, async () => await saveCiRulesFile(path, change(parseCiRulesFile(path, await readText(path))), env), env);
}

/**
 * Writes a change the signer signed (`signedChange`) under the file's lock, only over the text the
 * signer read. That text is compared, not parsed: a damaged file the signer read and said it
 * replaces is replaced, and any text that changed after it read is refused. When it replaces a
 * version 1 file that holds rules (the first signed write), a copy of that file is kept first
 * (`keepPlainCopy`); returns its path, or undefined when none was kept.
 */
export async function writeSignedChange(path: string, env: FsEnv, change: { file: CiRulesFile; base: string }): Promise<string | undefined> {
  return await withLock(
    `${path}.lock`,
    async () => {
      const text = await readText(path);
      const file = signedChange(text, change);
      const kept = plainWithRules(path, text) ? await keepPlainCopy(path, text!, env) : undefined;
      await saveCiRulesFile(path, file, env);
      return kept;
    },
    env,
  );
}

/** Whether `text` is a version 1 rules file with at least one rule: what a 1.x client could go back to. */
function plainWithRules(path: string, text: string | undefined): boolean {
  try {
    const file = parseCiRulesFile(path, text);
    return file?.v === 1 && file.rules.length > 0;
  } catch {
    return false;
  }
}

/**
 * Where a copy of the version 1 file is kept (`n` 0 for the first, then 1, 2...): beside
 * `ci-rules.json`, under a name no client reads, so its rules count nowhere until the person
 * moves it back in place under 1.x (SPEC section 18).
 */
export function ciRulesBackupPath(path: string, n: number): string {
  return join(dirname(path), n === 0 ? "ci-rules.1x-backup.json" : `ci-rules.1x-backup-${n}.json`);
}

/**
 * Keeps the version 1 file's text as it is (0600), for going back to 1.x: under the first name no
 * file holds yet, so an earlier copy is never written over.
 */
async function keepPlainCopy(path: string, text: string, env: FsEnv): Promise<string> {
  let n = 0;
  while ((await readText(ciRulesBackupPath(path, n))) !== undefined) n++;
  const backup = ciRulesBackupPath(path, n);
  // Created exclusively: a file that appeared there meanwhile stops the change, never written over.
  await writeNew(backup, text, env);
  return backup;
}

/**
 * Changes the rules as a device without the signer does: every rule the file holds, signed or not,
 * handed to `change`, and the result written as a plain file. A signature does not survive it,
 * which is right there: without the signer no rule needs one.
 */
export async function updateCiRules(path: string, env: FsEnv, change: (rules: CiRule[]) => CiRule[]): Promise<void> {
  await updateCiRulesFile(path, env, (file) => ({ v: 1, rules: change(allRules(file)) }));
}

/** The signed bytes' label: no other signature of the device's key (SPEC section 3, design.md) uses it. */
const RULES_LABEL = "wim-agent/2 ci-rules\n";

/** What a version 2 file's signature covers. */
export type SignedRulesBody = { device: string; mesh: string; at: number; n: string; rules: CiRule[] };

function rulesBytes(body: SignedRulesBody): Uint8Array {
  return new Uint8Array(Buffer.concat([utf8(RULES_LABEL), canonBytes({ device: body.device, mesh: body.mesh, at: body.at, n: body.n, rules: body.rules })]));
}

/** Signs a rule set with the device key (the signer, once the person confirmed the change). */
export function signCiRules(body: SignedRulesBody, signKey: KeyObject): { rules: CiRule[]; signed: CiRulesSignature } {
  const { rules, ...rest } = body;
  return { rules, signed: { ...rest, sig: b64u.encode(edSign(null, rulesBytes(body), signKey)) } };
}

/** Whether a version 2 file's rules carry a good signature of this device's key, for this device and mesh. */
export function rulesSignedBy(file: Extract<CiRulesFile, { v: 2 }>, o: { signPub: Uint8Array; device: string; mesh: string }): boolean {
  const { device, mesh, at, n, sig } = file.signed;
  if (device !== o.device || mesh !== o.mesh) return false;
  try {
    return verify(null, rulesBytes({ device, mesh, at, n, rules: file.rules }), ed25519Public(o.signPub), b64u.decode(sig));
  } catch {
    return false;
  }
}

/**
 * Which rules a session honours, and which it shows but does not. Without the signer (`signer`
 * false) every rule in the file counts, as before signed rules existed. With it, only a version 2
 * file's `rules` under a good signature count; a version 1 file's rules, `unsigned`, and every rule
 * of a file whose signature fails do not, and `why` says so.
 */
export function honouredRules(file: CiRulesFile | undefined, o: { signer: boolean; signPub: Uint8Array; device: string; mesh: string }): { honoured: CiRule[]; unhonoured: CiRule[]; why?: string } {
  if (file === undefined) return { honoured: [], unhonoured: [] };
  if (!o.signer) return { honoured: allRules(file), unhonoured: [] };
  if (file.v === 1) return { honoured: [], unhonoured: file.rules, ...(file.rules.length === 0 ? {} : { why: UNSIGNED_WHY }) };
  if (!rulesSignedBy(file, o)) {
    // A file whose signature fails holds no rule that counts; with none in it there is nothing to say.
    const all = allRules(file);
    return { honoured: [], unhonoured: all, ...(all.length === 0 ? {} : { why: "the CI rules file's signature is not this device's signer's" }) };
  }
  const unsigned = file.unsigned ?? [];
  return { honoured: file.rules, unhonoured: unsigned, ...(unsigned.length === 0 ? {} : { why: UNSIGNED_WHY }) };
}

/** Why a rule is listed but not honoured on a device whose keys are in the signer. */
export const UNSIGNED_WHY = "this device's keys are in the signer, and a CI rule counts only once you approved it there; rules written without it wait for that";

/** A digest of a rules file's text, as the signer read it ("" for none): a change it confirmed is written only over that text. */
export function rulesTextDigest(text: string | undefined): string {
  return b64u.encode(sha256(utf8(text ?? "")));
}

/**
 * The rules a change starts from on a device whose keys are in the signer: the signed set when its
 * signature holds (`signed`), and every other rule the file holds (`unsigned`, honoured nowhere).
 */
export function signedBase(file: CiRulesFile | undefined, o: { signPub: Uint8Array; device: string; mesh: string }): { signed: CiRule[]; unsigned: CiRule[] } {
  const h = honouredRules(file, { ...o, signer: true });
  return { signed: h.honoured, unsigned: h.unhonoured };
}

/**
 * The next file after a change the signer signed: the signed rules, and the rules that stay
 * unsigned, less any the signed set now covers by its terms (one approved again).
 */
export function nextSignedFile(signed: { rules: CiRule[]; signed: CiRulesSignature }, unsigned: readonly CiRule[]): Extract<CiRulesFile, { v: 2 }> {
  const keys = new Set(signed.rules.map(ruleKey));
  const rest = unsigned.filter((r) => !keys.has(ruleKey(r)));
  return { v: 2, rules: signed.rules, signed: signed.signed, ...(rest.length === 0 ? {} : { unsigned: rest }) };
}

/**
 * A change the signer signed, as the asking process writes it: the file the signer built, only
 * over the text it read (`base`), so a change made meanwhile is never written over.
 */
export function signedChange(text: string | undefined, change: { file: CiRulesFile; base: string }): CiRulesFile {
  if (rulesTextDigest(text) !== change.base) throw new Error("the CI rules changed while you were confirming in the signer; nothing changed");
  return change.file;
}

/**
 * The file without the unhonoured rule `id`, as a device whose keys are in the signer removes one
 * (it counts for nothing, so no signature is made): a version 2 file stays version 2, its signature
 * block as it is, even when its signed set is empty or its signature fails, so a removal never
 * turns it back into a file 1.x reads and honours. A version 1 file stays a plain file.
 */
export function withoutUnsigned(file: CiRulesFile | undefined, o: { signPub: Uint8Array; device: string; mesh: string }, id: string): CiRulesFile {
  const base = signedBase(file, o);
  if (!base.unsigned.some((r) => r.id === id)) throw new Error("that CI rule is not an unapproved one any more; nothing changed");
  // A rule is unhonoured only in a file there is, so `file` is one here.
  const f = file!;
  if (f.v === 1) return { v: 1, rules: f.rules.filter((r) => r.id !== id) };
  // A failed signature's rules are all unhonoured, so `id` may be in `rules`: dropped from either list.
  const unsigned = (f.unsigned ?? []).filter((r) => r.id !== id);
  return { v: 2, rules: f.rules.filter((r) => r.id !== id), signed: f.signed, ...(unsigned.length === 0 ? {} : { unsigned }) };
}

/**
 * How many rules the file holds once `rule` is allowed beside `counted` (the rules a new one is
 * checked against) and `others` (the rest the file holds): one of `others` with its terms is
 * approved again, so it is replaced, not added to. The callers refuse a count above CI_RULES_MAX.
 */
export const rulesAfterAllow = (counted: readonly CiRule[], others: readonly CiRule[], rule: CiRule): number => counted.length + 1 + others.filter((r) => ruleKey(r) !== ruleKey(rule)).length;

/**
 * A rule's terms, without its id and pins: two rules with the same terms are one. A GitHub rule's
 * events are compared as a set, as matching reads them: `push,workflow_dispatch` is
 * `workflow_dispatch,push`.
 */
export const ruleKey = (r: CiRule): string => JSON.stringify({ ...r, id: "", pins: undefined, ...(r.via === "github" && r.events !== undefined ? { events: [...new Set(r.events)].sort() } : {}) });

/** Which flag of `wim ci allow` names the ref: `--ref` or `--tag`. */
export type RefFlag = "ref" | "tag";

/**
 * The full ref or ref pattern a person means: `--tag 'v*'` is `refs/tags/v*` (a tag name, never a
 * full ref), and `--ref` keeps a full ref or pattern (`refs/heads/release/*`) as it is and reads a
 * bare name as a branch (`--ref main`, `--ref 'release/*'`). Not checked here: `refRefusal` says
 * what is wrong with one.
 */
export function ruleRef(flag: RefFlag, name: string): string {
  if (flag === "tag") return `refs/tags/${name}`;
  return name.startsWith("refs/") ? name : `refs/heads/${name}`;
}

/**
 * What git refuses in a ref that the rule grammar takes (git check-ref-format): a rule for one can
 * never match a real token, so it would do nothing. For a pattern, its prefix: a sequence there is
 * in every ref it matches, but its last part goes on past the `*`, so only a trailing `/` and a
 * part ending in `.lock` or `.` count for a full ref alone. Undefined when git takes it.
 */
export function gitRefRefusal(ref: string): string | undefined {
  const pattern = isCiRefPattern(ref);
  const name = pattern ? ref.slice(0, -1) : ref;
  const parts = name.split("/");
  const done = pattern ? parts.slice(0, -1) : parts;
  const seq = [":", "..", "~", "^", "@{", "//"].find((bad) => name.includes(bad));
  if (seq !== undefined) return `it holds ${seq}`;
  if (!pattern && name.endsWith("/")) return "it ends in /";
  if (!pattern && name.endsWith(".")) return "it ends in .";
  if (parts.some((p) => p.startsWith("."))) return "a part of it starts with .";
  if (done.some((p) => p.endsWith(".lock"))) return "a part of it ends in .lock";
  return undefined;
}

/**
 * Why `wim ci allow` cannot save a rule for `ref`, for the person; undefined when it is a full ref
 * or a ref pattern that git takes and that the terminal shows as it is. A ref that display
 * escaping would change (a format or default-ignorable character, shown as `<U+...>`) is refused
 * too: the protection advice for a pattern (patternLines) would name the escaped text, so a person
 * who copied it would protect another name and leave the rule's refs open. Rules already on disk
 * are read as before: this is only the check before one is saved.
 */
export function refRefusal(ref: string): string | undefined {
  if (!isCiRuleRef(ref)) {
    if ([...ref].length > CI_REF_MAX) return `the ref is longer than ${CI_REF_MAX} characters: ${sanitizeForDisplay([...ref].slice(0, 64).join(""))}...`;
    return `not a branch or tag name, or a pattern: ${sanitizeForDisplay(ref)}. A pattern ends in one * (--tag 'v*', --ref 'release/*'); a name holds no whitespace, control character, ?, [ or \\, and no * anywhere else`;
  }
  const git = gitRefRefusal(ref);
  if (git !== undefined) return `not a ref git accepts: ${sanitizeForDisplay(ref)}: ${git}, so no token could ever carry it. A name holds no :, .., ~, ^, @{ or //, no part starts with . or ends in .lock, and it does not end in / or .`;
  if (sanitizeForDisplay(ref) !== ref) return `the ref holds a character the terminal shows escaped: ${sanitizeForDisplay(ref)}. A rule for it could not be shown, or protected at the provider, as it is`;
  return undefined;
}

/** What a ref pattern's rule takes, in words, and how to protect the same refs at the provider. Empty for a full ref. */
export function patternLines(rule: CiRule): string[] {
  if (!isCiRefPattern(rule.ref)) return [];
  const tag = rule.ref.startsWith("refs/tags/");
  const kind = tag ? "tag" : "branch";
  const prefix = sanitizeForDisplay(rule.ref.slice(tag ? "refs/tags/".length : "refs/heads/".length, -1));
  const lines = [
    prefix === ""
      ? `This rule is a pattern: it takes every ${kind}, so anyone who can push any ${kind} can send.`
      : `This rule is a pattern: it takes every ${kind} whose name starts with "${prefix}" (that name itself included, and names with / in them), so anyone who can push such a ${kind} can send.`,
  ];
  if (rule.via === "github") {
    // A ruleset target is fnmatch: its * stops at /, and /**/ spans any depth.
    lines.push(`Protect the same ${kind}s at GitHub with a ${kind} ruleset (Settings, Rules, Rulesets) that restricts creating, updating and deleting them, targeting both ${prefix}* and ${prefix}*/**/* (a ruleset's * does not match /).`);
  } else {
    lines.push(
      `Protect the same ${kind}s at GitLab: Settings, Repository, Protected ${tag ? "tags" : "branches"}, with the wildcard ${prefix}*.`,
      rule.unprotected === true
        ? `This rule also takes unprotected refs (--unprotected): until they are protected, anyone who can push a matching ${kind} can send.`
        : `This rule takes only refs GitLab marks protected: nothing from a matching ${kind} is delivered until it is protected.`,
    );
  }
  return lines;
}

/** The ids a verified token carries, as a rule pins them. */
export function claimIds(c: CiClaims): CiPins {
  return c.via === "github" ? { repositoryId: c.repositoryId, ownerId: c.ownerId } : { projectId: c.projectId, namespaceId: c.namespaceId };
}

function samePins(a: CiPins, b: CiPins): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => a[k] === b[k]);
}

/**
 * Whether a GitHub `workflow_ref` is `<repository>/.github/workflows/<file>@<ref>`, where `<ref>` is
 * the token's own `ref` exactly: the rule's ref (full or pattern) is then checked on that ref.
 */
function workflowMatches(workflowRef: string, repository: string, file: string, ref: string): boolean {
  const head = workflowRef.slice(0, repository.length);
  return head.toLowerCase() === repository.toLowerCase() && workflowRef.slice(repository.length) === `/.github/workflows/${file}@${ref}`;
}

/** Whether a rule matches a verified token by everything but the ids (SPEC section 18, the rules table). */
export function matchesByName(rule: CiRule, c: CiClaims): boolean {
  if (rule.via === "github") {
    if (c.via !== "github") return false;
    if (c.repository.toLowerCase() !== rule.repo || !ciRefMatches(rule.ref, c.ref)) return false;
    if (!workflowMatches(c.workflowRef, c.repository, rule.workflow, c.ref)) return false;
    const eventOk = rule.events === undefined ? !PRIVILEGED_EVENTS.includes(c.event) : rule.events.includes(c.event);
    return eventOk && (rule.environment === undefined || c.environment === rule.environment);
  }
  if (c.via !== "gitlab") return false;
  if (c.projectPath.toLowerCase() !== rule.repo || !ciRefMatches(rule.ref, c.ref)) return false;
  if (!c.refProtected && rule.unprotected !== true) return false;
  return rule.environment === undefined || (c.environment === rule.environment && c.environmentProtected === true);
}

/**
 * The rule a notice falls under. `pinned`: a rule with these ids pinned matched. Otherwise a rule
 * with no ids yet matched by name: the notice is held for the person, whose approval pins `ids`.
 * Undefined when nothing matches (a rule pinned to other ids does not).
 */
export function matchRule(rules: readonly CiRule[], c: CiClaims): { rule: CiRule; pinned: true } | { rule: CiRule; pinned: false; ids: CiPins } | undefined {
  const byName = rules.filter((r) => matchesByName(r, c));
  const ids = claimIds(c);
  const pinned = byName.find((r) => r.pins !== undefined && samePins(r.pins, ids));
  if (pinned !== undefined) return { rule: pinned, pinned: true };
  const open = byName.find((r) => r.pins === undefined);
  return open === undefined ? undefined : { rule: open, pinned: false, ids };
}

/** What a device tells the relay about its rules (SPEC section 18, `ci.rules`). */
export function rulesFrame(rules: readonly CiRule[], mesh: string, device: string): { t: "ci.rules"; tags: string[]; gitlab: boolean } {
  const tags = new Set<string>();
  for (const r of rules) if (r.via === "github") tags.add(ciRuleTag({ mesh, device, iss: GITHUB_ISSUER, repo: r.repo, ref: r.ref }));
  return { t: "ci.rules", tags: [...tags], gitlab: rules.some((r) => r.via === "gitlab") };
}

/**
 * Pins ids into a rule, as the person's approval of a held notice does. Throws when the rule is
 * gone, or already pinned to other ids (then the notice comes from another repository that has
 * the name now). Returns the rules to write; unchanged when the same ids are already pinned.
 */
export function pinRule(rules: readonly CiRule[], ruleId: string, ids: CiPins): CiRule[] {
  const rule = rules.find((r) => r.id === ruleId);
  if (rule === undefined) throw new Error("the rule this notice matched was removed; nothing to pin");
  if (rule.pins !== undefined && !samePins(rule.pins, ids)) {
    throw new Error("the rule this notice matched is already pinned to other ids: this notice comes from another repository with the same name");
  }
  return rules.map((r) => (r.id === ruleId ? checkRule({ ...r, pins: ids } as CiRule) : r));
}

/** Whether `ruleId` is pinned to exactly `ids` now. */
export function isPinned(rules: readonly CiRule[], ruleId: string, ids: CiPins): boolean {
  const rule = rules.find((r) => r.id === ruleId);
  return rule?.pins !== undefined && samePins(rule.pins, ids);
}

/** One rule on one line, for `wim ci list` and the confirmations. */
export function ruleLine(r: CiRule): string {
  const parts = [r.via, r.repo, r.ref];
  if (r.via === "github") parts.push(`workflow ${r.workflow}`, r.events === undefined ? "events: all but pull_request_target, workflow_run" : `events ${r.events.join(",")}`);
  if (r.via === "gitlab") parts.push(r.unprotected === true ? "protected or not" : "protected refs only");
  if (r.environment !== undefined) parts.push(`environment ${r.environment}`);
  parts.push(r.pins === undefined ? "ids not pinned yet (the first notice is held for you)" : `ids ${Object.entries(r.pins).map(([k, v]) => `${k}=${v}`).join(" ")}`);
  if (r.hold === true) parts.push("every notice held");
  return parts.join("  ");
}
