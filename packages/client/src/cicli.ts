// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// `wim ci allow|list|remove|approve|notify` (SPEC section 18). All but `notify` are the person's:
// the same guard as `wim devices trust` (an interactive terminal, no agent's variables, a typed
// yes), and no MCP tool or message reaches them. With the device keys in the signer, a change is
// also confirmed in the signer's own terminal or dialog, which signs the rules (cirules.ts).
// `notify` is the CI job's side.

import { b64u, ciRecipientCode, gitlabAudience, isCiRefPattern, sanitizeForDisplay, ulid } from "@worldinmotion/protocol";
import type { AgentEnv } from "./agentpath.ts";
import {
  allRules,
  checkRule,
  CiRulesFileError,
  CI_RULES_MAX,
  EVENT_NAME,
  GITHUB_REPO,
  GITLAB_REPO,
  honouredRules,
  patternLines,
  PRIVILEGED_EVENTS,
  readCiRulesFile,
  refRefusal,
  ruleKey,
  ruleLine,
  ruleRef,
  rulesAfterAllow,
  signedBase,
  updateCiRules,
  updateCiRulesFile,
  withoutUnsigned,
  writeSignedChange,
  WORKFLOW_FILE,
  type CiPins,
  type CiRule,
  type RefFlag,
} from "./cirules.ts";
import { decisionCode, requestCiChange, type CiChangeRequest, type SignedRules } from "./decisions.ts";
import { ciNotify, GITLAB_TOKEN_VAR } from "./cisend.ts";
import { SetupError } from "./errors.ts";
import type { Device } from "./home.ts";
import type { MeshFiles } from "./mesh.ts";
import { fetchRelayInfo } from "./relayinfo.ts";
import { confirmTyped, requirePerson } from "./secretout.ts";

/** The subcommands; any other first word is still the polling watcher's config path (`wim ci <config.json>`). */
export const CI_ACTIONS: readonly string[] = ["allow", "list", "remove", "approve", "notify"];

export type CiCliIO = {
  out: (line: string) => void;
  err: (line: string) => void;
  prompt: (question: string) => Promise<string>;
  isTTY: boolean;
  inputIsTTY: boolean;
  fetch: typeof fetch;
  now: () => number;
};

export type CiCli = {
  env: Record<string, string | undefined>;
  io: CiCliIO;
  positional: readonly string[];
  flags: ReadonlyMap<string, string | true>;
  mesh: () => Promise<{ device: Device; files: MeshFiles }>;
  /** This device's signer, when its keys are in it (an encrypted key file); undefined when they are not. */
  signer: () => Promise<SignerRef | undefined>;
};

/** Where to reach this device's signer, and the key it must prove. */
export type SignerRef = { root: string; env: AgentEnv; signPub: Uint8Array };

const value = (c: CiCli, name: string): string | undefined => {
  const v = c.flags.get(name);
  return typeof v === "string" ? v : undefined;
};
const on = (c: CiCli, name: string): boolean => c.flags.get(name) === true;

/** Runs `wim ci <action>`. */
export async function ciCommand(c: CiCli): Promise<number> {
  const action = c.positional[0];
  if (action === "notify") return notify(c);
  if (action === "allow") return allow(c);
  if (action === "list") return list(c);
  if (action === "approve") return approveAgain(c);
  return remove(c);
}

/**
 * `wim ci notify`: always exit 0, so a notice never fails the job it reports on. The outcome is
 * one line: on stdout when the relay took the notice, on stderr otherwise.
 */
async function notify(c: CiCli): Promise<number> {
  const text = value(c, "text") ?? (c.positional.length > 1 ? c.positional.slice(1).join(" ") : undefined);
  const req = {
    ...(value(c, "recipient") === undefined ? {} : { recipient: value(c, "recipient")! }),
    ...(value(c, "to") === undefined ? {} : { to: value(c, "to")! }),
    ...(text === undefined ? {} : { text }),
    ...(value(c, "via") === undefined ? {} : { via: value(c, "via")! }),
  };
  const out = await ciNotify(req, { env: c.env, fetch: c.io.fetch, now: c.io.now });
  (out.sent ? c.io.out : c.io.err)(out.line);
  return 0;
}

/** The recipient code for this device in this mesh: what goes in the CI variable. Not a secret. */
export async function recipient(files: MeshFiles, device: Device): Promise<{ code: string; mesh: string }> {
  const config = await files.loadConfig();
  return { code: ciRecipientCode({ relay: config.relay, mesh: config.mesh, sign: b64u.encode(device.keyring.signPub) }), mesh: config.mesh };
}

/**
 * The repository's ids from the provider's public API, when it is public; undefined for a private
 * one (or any failure), whose first matching notice is then held so the person's approval pins them.
 */
export async function publicIds(fetcher: typeof fetch, via: "github" | "gitlab", repo: string): Promise<CiPins | undefined> {
  const url = via === "github" ? `https://api.github.com/repos/${repo}` : `https://gitlab.com/api/v4/projects/${encodeURIComponent(repo)}`;
  try {
    const res = await fetcher(url, { headers: { accept: "application/json", "user-agent": "worldinmotion-wim" }, redirect: "error", signal: AbortSignal.timeout(10_000) });
    if (res.status !== 200) return undefined;
    const body = (await res.json()) as Record<string, unknown>;
    const owner = (via === "github" ? body["owner"] : body["namespace"]) as { id?: unknown } | undefined;
    const name = via === "github" ? body["full_name"] : body["path_with_namespace"];
    const ids = [body["id"], owner?.id];
    if (typeof name !== "string" || name.toLowerCase() !== repo || !ids.every((n) => Number.isSafeInteger(n) && (n as number) > 0)) return undefined;
    const [a, b] = ids.map(String) as [string, string];
    return via === "github" ? { repositoryId: a, ownerId: b } : { projectId: a, namespaceId: b };
  } catch {
    return undefined;
  }
}

const ALLOW_USAGE = [
  "usage: wim ci allow github <owner/repo> (--ref <branch or full ref> | --tag <tag>) --workflow <file.yml> [--event <name,...>] [--environment <name>] [--hold]",
  "       wim ci allow gitlab <group/project> (--ref <branch or full ref> | --tag <tag>) [--unprotected] [--environment <name>] [--hold]",
  "       a branch, tag or full ref may be a pattern ending in one *, quoted so the shell leaves it alone: --tag 'v*', --ref 'release/*'",
].join("\n");

const REF_FLAGS: readonly RefFlag[] = ["ref", "tag"];

/** The rule's ref from exactly one of `--ref` and `--tag`, checked. */
function refFrom(c: CiCli): string {
  const given = REF_FLAGS.filter((f) => c.flags.has(f));
  if (given.length === 0) throw new SetupError(`--ref or --tag is required\n${ALLOW_USAGE}`);
  // 0.1.9 read `--ref v1 --tag` as a tag; `--tag` now takes the name itself.
  if (given.length > 1) throw new SetupError(`give one of --ref and --tag (for a tag, --tag <name> alone)\n${ALLOW_USAGE}`);
  const flag = given[0]!;
  // parseArgs gives every value flag a string.
  const name = c.flags.get(flag) as string;
  if (name === "" || name.startsWith("-")) throw new SetupError(flag === "tag" ? "--tag needs a tag name or a pattern ending in * (quoted: --tag 'v*')" : "--ref needs a branch name, a full ref or a pattern ending in * (quoted: --ref 'release/*')");
  const ref = ruleRef(flag, name);
  const why = refRefusal(ref);
  if (why !== undefined) throw new SetupError(why);
  return ref;
}

/**
 * The rule a local UI describes (`wim events` `ci-preview`), by the same flags `wim ci allow`
 * takes: `ref` or `tag`, `workflow`, `event` (comma-separated), `environment`, `hold`, `unprotected`.
 */
export function ruleOf(via: string, repo: string, flags: ReadonlyMap<string, string | true>, now: number): CiRule {
  return ruleFrom({ positional: ["allow", via, repo], flags, io: { now: () => now } } as unknown as CiCli);
}

/** The rule `wim ci allow` describes, checked; refuses flags that do not apply to the provider. */
function ruleFrom(c: CiCli): CiRule {
  const [, via, rawRepo] = c.positional;
  if ((via !== "github" && via !== "gitlab") || rawRepo === undefined || c.positional.length > 3) throw new SetupError(ALLOW_USAGE);
  const repo = rawRepo.toLowerCase();
  if (!(via === "github" ? GITHUB_REPO : GITLAB_REPO).test(repo)) throw new SetupError(`not a ${via === "github" ? "GitHub owner/repo" : "GitLab group/project"}: ${sanitizeForDisplay(rawRepo)}`);
  const base = {
    id: ulid(c.io.now()),
    repo,
    ref: refFrom(c),
    ...(value(c, "environment") === undefined ? {} : { environment: value(c, "environment")! }),
    ...(on(c, "hold") ? { hold: true as const } : {}),
  };
  if (via === "gitlab") {
    if (c.flags.has("workflow") || c.flags.has("event")) throw new SetupError("--workflow and --event are for GitHub rules");
    return checkRule({ ...base, via, ...(on(c, "unprotected") ? { unprotected: true as const } : {}) });
  }
  if (c.flags.has("unprotected")) throw new SetupError("--unprotected is for GitLab rules");
  const workflow = value(c, "workflow");
  if (workflow === undefined || !WORKFLOW_FILE.test(workflow)) throw new SetupError(`--workflow must name the workflow file under .github/workflows/ (deploy.yml)\n${ALLOW_USAGE}`);
  const events = value(c, "event")?.split(",");
  if (events !== undefined && !events.every((e) => EVENT_NAME.test(e))) throw new SetupError("--event takes GitHub event names, comma-separated (push,workflow_dispatch)");
  return checkRule({ ...base, via, workflow, ...(events === undefined ? {} : { events }) });
}

/**
 * Whether the mesh's relay says it computes pattern candidate tags (`ciPatterns` in `/v1/info`):
 * `yes`, `no` (it answered without it), or `unknown` (no info could be read).
 */
export async function relayTakesPatterns(files: MeshFiles, fetcher: typeof fetch): Promise<"yes" | "no" | "unknown"> {
  const config = await files.loadConfig();
  const info = await fetchRelayInfo(config.relay, fetcher, { tlsPin: config.tls });
  if (info === undefined) return "unknown";
  return info.ciPatterns === true ? "yes" : "no";
}

/**
 * The warning for a pattern rule on a relay that may not take patterns. Only `wim ci allow github`
 * asks: the relay filters GitHub notices by tag, never GitLab ones (SPEC section 18,
 * Compatibility), so a GitLab pattern rule works on any relay that takes CI senders.
 */
function capabilityLines(patterns: "yes" | "no" | "unknown"): string[] {
  const effect = "a relay without them refuses every GitHub notice that only a pattern rule matches, so notices under this rule are refused until the relay is updated. Allowing it saves the rule all the same.";
  if (patterns === "no") return [`Warning: this device's relay does not say it checks ref patterns (its /v1/info lacks "ciPatterns": true): ${effect}`];
  if (patterns === "unknown") return [`Warning: whether this device's relay checks ref patterns could not be checked (its /v1/info could not be read): ${effect}`];
  return [];
}

/** What the person reads before allowing a rule. */
export function allowLines(rule: CiRule, pins: CiPins | undefined, patterns: "yes" | "no" | "unknown"): string[] {
  const where = isCiRefPattern(rule.ref) ? "on a matching ref" : "on that ref";
  const who = rule.via === "github" ? `any job of that workflow file ${where}` : `any job of that project ${where}`;
  return [
    "Allowing CI notices to this device:",
    `  ${ruleLine({ ...rule, ...(pins === undefined ? {} : { pins }) } as CiRule)}`,
    `Then ${who} (and anything that job runs) can send your sessions information-only notices. They never assign work and never wake a session.`,
    pins === undefined
      ? "The repository's ids could not be read from the provider's public API (a private repository, or no network): the first matching notice is held for you, showing the ids its token carries, and approving it with `wim held approve <id>` pins them."
      : "The repository's ids were read from the provider's public API and are pinned: a recycled name cannot send.",
    ...patternLines(rule),
    ...capabilityLines(patterns),
    ...(rule.via === "github" && rule.events?.some((e) => PRIVILEGED_EVENTS.includes(e)) === true
      ? ["This rule names pull_request_target or workflow_run: a pull request from a fork can steer those runs."]
      : []),
    ...(rule.via === "gitlab"
      ? ["A GitLab token cannot be bound to one notice: anything that can read the job's variables can send one notice as that project until the job times out (set a short timeout:)."]
      : []),
  ];
}

/**
 * Whether one more rule can be allowed beside `rules`, the file also holding `others` (unapproved
 * ones on a device whose keys are in the signer): throws when together they are full or it is
 * there already.
 */
export function roomFor(rules: readonly CiRule[], rule: CiRule, others: readonly CiRule[] = []): void {
  if (rulesAfterAllow(rules, others, rule) > CI_RULES_MAX) throw new SetupError(`this device already has ${CI_RULES_MAX} CI rules; remove one first (wim ci list)`);
  if (rules.some((r) => ruleKey(r) === ruleKey(rule))) throw new SetupError("this rule is already allowed (wim ci list)");
}

/** The rules a new one is checked against: every rule without the signer, only the approved ones with it. */
export function countedRules(rules: { all: CiRule[]; signed: CiRule[] }, signed: boolean): CiRule[] {
  return signed ? rules.signed : rules.all;
}

/** Asks the signer to confirm and sign a change to the CI rules (decisions.ts requestCiChange). */
export type SignedChange = (req: CiChangeRequest) => Promise<SignedRules>;

/** How `wim ci` asks this device's signer. */
const viaSigner = (signer: SignerRef | undefined): SignedChange | undefined => (signer === undefined ? undefined : (req) => requestCiChange(signer, req));

/**
 * The rules an allow is checked against before the person is asked. A damaged file stops it
 * without the signer; with it, the signer starts from no rule and its dialog says that confirming
 * replaces the file, so the allow goes on from none.
 */
export async function allowBase(files: MeshFiles, device: Device, signer: boolean): Promise<{ all: CiRule[]; signed: CiRule[]; unsigned: CiRule[] }> {
  try {
    return await rulesNow(files, device);
  } catch (e) {
    if (!signer || !(e instanceof CiRulesFileError)) throw e;
    return { all: [], signed: [], unsigned: [] };
  }
}

/** The rules on disk, every one and the ones this device's signer approved. */
export async function rulesNow(files: MeshFiles, device: Device): Promise<{ all: CiRule[]; signed: CiRule[]; unsigned: CiRule[] }> {
  const file = await readCiRulesFile(files.ciRulesPath);
  const { mesh } = await files.loadConfig();
  const base = signedBase(file, { signPub: device.keyring.signPub, device: device.id, mesh });
  return { all: allRules(file), ...base };
}

/**
 * Adds a rule the person confirmed: without the signer, written at once; with it, only once the
 * person confirmed it in the signer too (the code shown here must match the signer's), which signs
 * the new rule set. `say` shows the code.
 */
export async function addRule(files: MeshFiles, signer: SignedChange | undefined, added: CiRule, say: (line: string) => void, code = decisionCode()): Promise<string | undefined> {
  if (signer === undefined) {
    await updateCiRules(files.ciRulesPath, files.env, (rules) => (roomFor(rules, added), [...rules, added]));
    return undefined;
  }
  return await signedRuleChange(files, signer, { mesh: (await files.loadConfig()).mesh, verdict: "ci-allow", rule: added, code }, say);
}

/**
 * What the person is told when a signed write kept the 1.x file (`kept`): where it is and how to go
 * back with it, and what it does not hold.
 */
export function keptLine(kept: string, path: string): string {
  return `The CI rules file is now in the 2.0 format, which 1.x cannot read. A copy of the 1.x file is kept at ${kept}; no client reads it. To go back to 1.x, move it to ${path}: rules allowed since are not in it, and rules removed since are back in it.`;
}

/**
 * Removes a rule: one the signer approved only once the person confirmed it there; an unapproved
 * one (it counts for nothing) and any rule without the signer, at once. Throws when it was removed
 * meanwhile.
 */
export async function removeRule(files: MeshFiles, device: Device, signer: SignedChange | undefined, rule: CiRule, say: (line: string) => void, code = decisionCode()): Promise<void> {
  const { mesh } = await files.loadConfig();
  const o = { signPub: device.keyring.signPub, device: device.id, mesh };
  if (signer !== undefined && (await rulesNow(files, device)).signed.some((r) => r.id === rule.id)) {
    await signedRuleChange(files, signer, { mesh, verdict: "ci-remove", ruleId: rule.id, code }, say);
    return;
  }
  // By id, on the file as it is now: a rule another command removed meanwhile is not there to remove.
  await updateCiRulesFile(files.ciRulesPath, files.env, (file) => {
    if (!allRules(file).some((r) => r.id === rule.id)) throw new SetupError("that CI rule was removed meanwhile; nothing changed (wim ci list)");
    return signer === undefined ? { v: 1, rules: allRules(file).filter((r) => r.id !== rule.id) } : withoutUnsigned(file, o, rule.id);
  });
}

/**
 * Asks the signer to confirm and sign a change, then writes the file it built over the text it
 * read; returns where a copy of the 1.x file was kept, if one was (writeSignedChange).
 */
async function signedRuleChange(files: MeshFiles, signer: SignedChange, req: CiChangeRequest, say: (line: string) => void): Promise<string | undefined> {
  say("Confirm it in the signer too: its dialog, or the terminal it runs in.");
  say(`The signer shows the code ${req.code}: confirm only if it does.`);
  const change = await signer(req);
  const kept = await writeSignedChange(files.ciRulesPath, files.env, change);
  if (kept !== undefined) say(keptLine(kept, files.ciRulesPath));
  return kept;
}

/** `wim ci allow`: the person adds a rule. */
async function allow(c: CiCli): Promise<number> {
  requirePerson(c.env, c.io, `wim ci allow ${c.positional.slice(1).join(" ")}`);
  const rule = ruleFrom(c);
  const { device, files } = await c.mesh();
  const signer = await c.signer();
  // Checked before the prompt, and again on the list as it is when the person has answered.
  const now = await allowBase(files, device, signer !== undefined);
  roomFor(countedRules(now, signer !== undefined), rule, signer === undefined ? [] : now.unsigned);
  const pins = await publicIds(c.io.fetch, rule.via, rule.repo);
  const patterns = rule.via === "github" && isCiRefPattern(rule.ref) ? await relayTakesPatterns(files, c.io.fetch) : "yes";
  if (!(await confirmTyped(c.io, allowLines(rule, pins, patterns), "Allow it?"))) return 1;
  const added = checkRule({ ...rule, ...(pins === undefined ? {} : { pins }) } as CiRule);
  await addRule(files, viaSigner(signer), added, c.io.out);
  return allowed(c, files, device, rule);
}

/** What `wim ci allow` and `wim ci approve` say once a rule is in: how the job sends under it. */
async function allowed(c: CiCli, files: MeshFiles, device: Device, rule: CiRule): Promise<number> {
  const { code, mesh } = await recipient(files, device);
  c.io.out("Allowed. Sessions of this device that are running tell the relay now; others when they next start.");
  c.io.out(`Recipient code for the job (not a secret): ${code}`);
  if (rule.via === "github") {
    c.io.out("In the job: `permissions: id-token: write`, then `wim ci notify --recipient <code> --to <session> --text <text>`.");
  } else {
    c.io.out(`In the job: \`id_tokens: { ${GITLAB_TOKEN_VAR}: { aud: ${gitlabAudience(mesh, device.id)} } }\` and a short \`timeout:\`, then \`wim ci notify --recipient <code> --to <session> --text <text>\`.`);
  }
  return 0;
}

/** Said beside a rule that a device whose keys are in the signer does not honour. */
export const NOT_APPROVED = "not honoured: not approved in the signer";

/**
 * `wim ci list`: the person's rules, numbered, and this device's recipient code. With the keys in
 * the signer, a rule not approved there is marked, and how to approve it again is said.
 */
async function list(c: CiCli): Promise<number> {
  requirePerson(c.env, c.io, "wim ci list");
  const { device, files } = await c.mesh();
  const signer = await c.signer();
  const file = await readCiRulesFile(files.ciRulesPath);
  const h = honouredRules(file, { signer: signer !== undefined, signPub: device.keyring.signPub, device: device.id, mesh: (await files.loadConfig()).mesh });
  const rules = allRules(file);
  if (rules.length === 0) c.io.out("No CI rules: this device takes no CI notices.");
  rules.forEach((r, i) => c.io.out(`${i + 1}  ${ruleLine(r)}${h.unhonoured.includes(r) ? `  (${NOT_APPROVED}: wim ci approve ${i + 1})` : ""}`));
  if (h.why !== undefined) c.io.out(`${h.unhonoured.length} ${h.unhonoured.length === 1 ? "rule is" : "rules are"} not honoured: ${h.why}. \`wim ci approve <n>\` asks the signer to approve one again; \`wim ci remove <n>\` drops it.`);
  c.io.out(`Recipient code (not a secret): ${(await recipient(files, device)).code}`);
  return 0;
}

/** The rule `wim ci remove|approve <n>` names: numbered as `wim ci list` numbers them. */
async function ruleAt(c: CiCli, verb: string): Promise<{ rule: CiRule; device: Device; files: MeshFiles; rules: Awaited<ReturnType<typeof rulesNow>> }> {
  const n = Number(c.positional[1]);
  if (!Number.isSafeInteger(n) || n < 1 || c.positional.length !== 2) throw new SetupError(`usage: wim ci ${verb} <n> (the number \`wim ci list\` shows)`);
  const { device, files } = await c.mesh();
  const rules = await rulesNow(files, device);
  const rule = rules.all[n - 1];
  if (rule === undefined) throw new SetupError(`no CI rule ${n} (wim ci list)`);
  return { rule, device, files, rules };
}

/** `wim ci remove <n>`: the person removes a rule (`wim ci list` numbers them). */
async function remove(c: CiCli): Promise<number> {
  requirePerson(c.env, c.io, `wim ci remove ${c.positional.slice(1).join(" ")}`);
  const { rule, device, files } = await ruleAt(c, "remove");
  if (!(await confirmTyped(c.io, ["Removing this CI rule:", `  ${ruleLine(rule)}`, "Its notices are dropped from now on; held ones stay held."], "Remove it?"))) return 1;
  await removeRule(files, device, viaSigner(await c.signer()), rule, c.io.out);
  c.io.out("Removed. Sessions of this device that are running tell the relay now; others when they next start.");
  return 0;
}

/**
 * `wim ci approve <n>`: with the keys in the signer, approves again a rule the file holds without
 * the signer's approval (written before the signer was set up, or by anything else), so sessions
 * honour it. Its terms are kept; ids it pinned are not (the file is not signed), so they are read
 * from the provider again, or pinned by the person's approval of its first notice.
 */
async function approveAgain(c: CiCli): Promise<number> {
  requirePerson(c.env, c.io, `wim ci approve ${c.positional.slice(1).join(" ")}`);
  const signer = await c.signer();
  if (signer === undefined) throw new SetupError("this device's keys are not in the signer, so every CI rule counts already: nothing to approve (wim ci list)");
  const { rule: was, device, files, rules } = await ruleAt(c, "approve");
  if (!rules.unsigned.includes(was)) throw new SetupError("that CI rule is approved in the signer already (wim ci list)");
  const { pins: _old, ...terms } = was;
  const rule = checkRule({ ...terms, id: ulid(c.io.now()) } as CiRule);
  roomFor(rules.signed, rule, rules.unsigned);
  const pins = await publicIds(c.io.fetch, rule.via, rule.repo);
  const patterns = rule.via === "github" && isCiRefPattern(rule.ref) ? await relayTakesPatterns(files, c.io.fetch) : "yes";
  if (!(await confirmTyped(c.io, allowLines(rule, pins, patterns), "Approve it again?"))) return 1;
  await addRule(files, viaSigner(signer), checkRule({ ...rule, ...(pins === undefined ? {} : { pins }) } as CiRule), c.io.out);
  return allowed(c, files, device, rule);
}
