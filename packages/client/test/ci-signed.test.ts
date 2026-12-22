// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// Signed CI rules (cirules.ts, SECURITY-MODEL section 7.6): on a device whose keys are in the
// signer, a CI rule counts only once the person approved it in the signer's own dialog, which
// signs the rule set; `wim ci`, `wim held approve` (a pin) and the events process's ci-* actions
// all go through it. Without the signer every rule counts, as before. The events process refuses
// every ci-* action under an agent's variables, and no MCP tool reaches the rules.

import { b64u, deviceIdFromSignPub, generateDeviceKeys, randomBytes, ulid, type DeviceKeys } from "@worldinmotion/protocol";
import { createPrivateKey, type KeyObject } from "node:crypto";
import { promises as fs } from "node:fs";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentServer, Signer, type Desk } from "../src/agent.ts";
import { agentEndpoint, endpointFiles } from "../src/agentpath.ts";
import { encryptDevice } from "../src/agentcli.ts";
import { MeshSession } from "../src/client.ts";
import {
  allRules,
  checkRule,
  ciRulesBackupPath,
  CI_RULES_MAX,
  honouredRules,
  isCiRuleId,
  nextSignedFile,
  parseCiRulesFile,
  readCiRules,
  readCiRulesFile,
  ruleKey,
  rulesSignedBy,
  rulesTextDigest,
  saveCiRules,
  saveCiRulesFile,
  signCiRules,
  signedChange,
  UNSIGNED_WHY,
  updateCiRules,
  withoutUnsigned,
  writeSignedChange,
  type CiRule,
  type CiRulesFile,
} from "../src/cirules.ts";
import { allowBase, keptLine, roomFor } from "../src/cicli.ts";
import { CI_NEEDS_SIGNER, requestCiChange, requestPinning } from "../src/decisions.ts";
import { CI_PREVIEW_TTL_MS, CI_PREVIEWS_MAX, ciDigest, runEvents } from "../src/events.ts";
import { readText } from "../src/fsx.ts";
import { HeldBox, type HeldItem } from "../src/held.ts";
import type { Device } from "../src/home.ts";
import { INTERNAL_OPS, PUBLIC_TOOLS } from "../src/mcp.ts";
import { MeshFiles, RosterBook } from "../src/mesh.ts";
import { listAllHeld } from "../src/offline.ts";
import { AGENT_ENV_VARS } from "../src/secretout.ts";
import { SessionFiles } from "../src/session.ts";
import { openKeyFile } from "../src/vault.ts";
import { FS, keysOf, makeMesh, openSession, scratch, RelayHarness, run, said, sessionOpts, term, until as untilEvent, type TestDevice, OFFLINE } from "./helpers.ts";

vi.setConfig({ testTimeout: 60_000 });
const until = (check: () => boolean | Promise<boolean>, what?: string): Promise<void> => untilEvent(check, 30_000, what);

const KDF = { N: 1024, r: 8, p: 1 };
const PASS = "pass phrase";
const CODE = "123456";

const cleanup: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  // Every callback runs, newest first, even after one rejects; their errors are reported after.
  const errors: unknown[] = [];
  for (const c of cleanup.splice(0).reverse()) {
    try {
      await c();
    } catch (e) {
      errors.push(e);
    }
  }
  if (errors.length > 0) throw new AggregateError(errors, "cleanup failed");
});

function signKeyOf(keys: DeviceKeys): KeyObject {
  return createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(keys.signSec)]), format: "der", type: "pkcs8" });
}

const github = (over: Partial<Extract<CiRule, { via: "github" }>> = {}): CiRule => ({ id: ulid(), via: "github", repo: "octo/deploys", ref: "refs/heads/main", workflow: "deploy.yml", ...over });
const gitlab = (over: Partial<Extract<CiRule, { via: "gitlab" }>> = {}): CiRule => ({ id: ulid(), via: "gitlab", repo: "group/project", ref: "refs/heads/main", ...over });

/** A rule set signed with `keys`, as the signer signs one. */
function signedFile(keys: DeviceKeys, mesh: string, rules: CiRule[], unsigned?: CiRule[]): Extract<CiRulesFile, { v: 2 }> {
  const device = deviceIdFromSignPub(keys.signPub);
  return nextSignedFile(signCiRules({ device, mesh, at: Date.now(), n: ulid(), rules }, signKeyOf(keys)), unsigned ?? []);
}

describe("a CI rules file", () => {
  const keys = generateDeviceKeys();
  const device = deviceIdFromSignPub(keys.signPub);
  const mesh = b64u.encode(randomBytes(16));
  const o = { signPub: keys.signPub, device, mesh };

  it("counts every rule without the signer, and with it only rules under a good signature", () => {
    const a = github();
    const b = gitlab();
    const plain: CiRulesFile = { v: 1, rules: [a, b] };
    expect(honouredRules(undefined, { ...o, signer: true })).toEqual({ honoured: [], unhonoured: [] });
    expect(honouredRules(plain, { ...o, signer: false })).toEqual({ honoured: [a, b], unhonoured: [] });
    expect(honouredRules(plain, { ...o, signer: true })).toEqual({ honoured: [], unhonoured: [a, b], why: UNSIGNED_WHY });
    expect(honouredRules({ v: 1, rules: [] }, { ...o, signer: true })).toEqual({ honoured: [], unhonoured: [] });
    const signed = signedFile(keys, mesh, [a], [b]);
    expect(signed.unsigned).toEqual([b]);
    expect(rulesSignedBy(signed, o)).toBe(true);
    expect(honouredRules(signed, { ...o, signer: true })).toEqual({ honoured: [a], unhonoured: [b], why: UNSIGNED_WHY });
    expect(honouredRules(signedFile(keys, mesh, [a]), { ...o, signer: true })).toEqual({ honoured: [a], unhonoured: [] });
    // Without the signer, a signed file's rules all count, unsigned ones too.
    expect(honouredRules(signed, { ...o, signer: false })).toEqual({ honoured: [a, b], unhonoured: [] });
    expect(allRules(signed)).toEqual([a, b]);
    expect(allRules(undefined)).toEqual([]);
  });

  it("honours nothing whose signature fails: a changed rule, another device, mesh or key, or no signature at all", () => {
    const a = github();
    const signed = signedFile(keys, mesh, [a]);
    const bad: Array<Extract<CiRulesFile, { v: 2 }>> = [
      { ...signed, rules: [{ ...a, repo: "evil/deploys" }] },
      { ...signed, rules: [a, github({ repo: "evil/more" })] },
      { ...signed, signed: { ...signed.signed, at: signed.signed.at + 1 } },
      { ...signed, signed: { ...signed.signed, sig: "!!!" } },
      signedFile(generateDeviceKeys(), mesh, [a]),
    ];
    for (const f of bad) {
      expect(rulesSignedBy(f, o)).toBe(false);
      expect(honouredRules(f, { ...o, signer: true })).toEqual({ honoured: [], unhonoured: allRules(f), why: "the CI rules file's signature is not this device's signer's" });
    }
    // With no rule in it, a file whose signature fails has nothing to say: no rule is waiting.
    const empty = signedFile(keys, mesh, []);
    expect(honouredRules({ ...empty, signed: { ...empty.signed, sig: "x" } }, { ...o, signer: true })).toEqual({ honoured: [], unhonoured: [] });
    expect(rulesSignedBy(signed, { ...o, mesh: b64u.encode(randomBytes(16)) })).toBe(false);
    expect(rulesSignedBy(signed, { ...o, device: "E".repeat(22) })).toBe(false);
  });

  it("is exactly one of the two formats", () => {
    const a = github();
    const signed = signedFile(keys, mesh, [a]);
    expect(parseCiRulesFile("f", undefined)).toBeUndefined();
    expect(parseCiRulesFile("f", JSON.stringify(signed))).toEqual(signed);
    for (const text of ["nope", JSON.stringify({ v: 3, rules: [] }), JSON.stringify({ ...signed, extra: 1 }), JSON.stringify({ v: 1, rules: [a], signed: signed.signed }), JSON.stringify({ ...signed, signed: { ...signed.signed, device: "x" } })]) {
      expect(() => parseCiRulesFile("f", text)).toThrow("f: not a valid CI rules file");
    }
    // Two rules with one id: a remove or a pin of one would act on the other.
    const b = gitlab({ id: a.id });
    for (const text of [JSON.stringify({ v: 1, rules: [a, b] }), JSON.stringify({ ...signedFile(keys, mesh, [a, b]) }), JSON.stringify(signedFile(keys, mesh, [a], [b]))]) {
      expect(() => parseCiRulesFile("f", text)).toThrow("f: not a valid CI rules file");
    }
    expect(isCiRuleId(a.id)).toBe(true);
    expect(isCiRuleId("../x")).toBe(false);
  });

  it("holds at most CI_RULES_MAX rules, signed and unsigned together", () => {
    const many = (n: number, at: number) => Array.from({ length: n }, (_, i) => github({ repo: `octo/r${at + i}` }));
    const full = signedFile(keys, mesh, many(CI_RULES_MAX / 2, 0), many(CI_RULES_MAX / 2, 100));
    expect(allRules(parseCiRulesFile("f", JSON.stringify(full)))).toHaveLength(CI_RULES_MAX);
    // One more on either side: a session without the signer would honour them all.
    for (const over of [signedFile(keys, mesh, many(CI_RULES_MAX / 2 + 1, 0), many(CI_RULES_MAX / 2, 100)), signedFile(keys, mesh, many(CI_RULES_MAX / 2, 0), many(CI_RULES_MAX / 2 + 1, 100))]) {
      expect(() => parseCiRulesFile("f", JSON.stringify(over))).toThrow("f: not a valid CI rules file");
    }
  });

  it("has room for one more rule only while signed and unapproved ones together leave it, and for one approved again in place", () => {
    const others = Array.from({ length: CI_RULES_MAX - 2 }, (_, i) => gitlab({ repo: `group/p${i}` }));
    const signed = [github(), github({ repo: "octo/two" })];
    expect(() => roomFor(signed, github({ repo: "octo/new" }), others)).toThrow(`this device already has ${CI_RULES_MAX} CI rules; remove one first (wim ci list)`);
    expect(() => roomFor(signed, github({ repo: "octo/new" }), others.slice(1))).not.toThrow();
    // Approving an unapproved rule again replaces it: the count stays where it was.
    expect(() => roomFor(signed, { ...others[0]!, id: ulid() }, others)).not.toThrow();
  });

  it("compares a GitHub rule's events as a set, and refuses a rule the signer could not sign", () => {
    const a = github({ events: ["push", "workflow_dispatch"] });
    expect(ruleKey(github({ events: ["workflow_dispatch", "push", "push"] }))).toBe(ruleKey(a));
    expect(ruleKey(github({ events: ["push"] }))).not.toBe(ruleKey(a));
    expect(ruleKey(github())).not.toBe(ruleKey(a));
    // The rule itself, and so what is shown and signed, keeps the order it was given in.
    expect(checkRule(github({ events: ["workflow_dispatch", "push"] }))).toMatchObject({ events: ["workflow_dispatch", "push"] });
    expect(() => checkRule(gitlab({ environment: "\ud800" }))).toThrow("invalid CI rule: it holds text that is not valid Unicode");
    expect(checkRule(gitlab({ environment: "prod" })).environment).toBe("prod");
    // A file that holds one is still read, so the rule can be listed and removed.
    expect(allRules(parseCiRulesFile("f", JSON.stringify({ v: 1, rules: [gitlab({ environment: "\ud800" })] })))).toHaveLength(1);
  });

  it("writes a signed change only over the text the signer read", () => {
    const file = signedFile(keys, mesh, [github()]);
    const text = JSON.stringify({ v: 1, rules: [] });
    expect(signedChange(text, { file, base: rulesTextDigest(text) })).toBe(file);
    expect(signedChange(undefined, { file, base: rulesTextDigest(undefined) })).toBe(file);
    expect(() => signedChange(`${text} `, { file, base: rulesTextDigest(text) })).toThrow("the CI rules changed while you were confirming in the signer; nothing changed");
  });

  it("drops an unsigned rule the signed set now covers by its terms, and removes an unhonoured rule without touching a good signature", () => {
    const a = github();
    const b = gitlab();
    // b approved again under a new id: its unsigned copy goes.
    expect(signedFile(keys, mesh, [{ ...b, id: ulid() }], [a, b]).unsigned).toEqual([a]);
    const signed = signedFile(keys, mesh, [a], [b]);
    expect(withoutUnsigned(signed, o, b.id)).toEqual({ v: 2, rules: signed.rules, signed: signed.signed });
    const two = signedFile(keys, mesh, [a], [b, gitlab({ repo: "group/other" })]);
    expect(withoutUnsigned(two, o, b.id)).toEqual({ ...two, unsigned: [two.unsigned![1]] });
    expect(withoutUnsigned({ v: 1, rules: [a, b] }, o, a.id)).toEqual({ v: 1, rules: [b] });
    // A version 2 file stays one, with an empty signed set or a signature that fails: 1.x never reads what is left.
    const empty = signedFile(keys, mesh, [], [a, b]);
    expect(withoutUnsigned(empty, o, a.id)).toEqual({ v: 2, rules: [], signed: empty.signed, unsigned: [b] });
    const failed = { ...signed, signed: { ...signed.signed, sig: "x" } };
    expect(withoutUnsigned(failed, o, b.id)).toEqual({ v: 2, rules: [a], signed: failed.signed });
    expect(withoutUnsigned(failed, o, a.id)).toEqual({ v: 2, rules: [], signed: failed.signed, unsigned: [b] });
    // A failed signature over a file with no unsigned list: the last rule goes, and it stays version 2.
    const alone = signedFile(keys, mesh, [a]);
    const failedAlone = { ...alone, signed: { ...alone.signed, sig: "x" } };
    expect(failedAlone.unsigned).toBeUndefined();
    expect(withoutUnsigned(failedAlone, o, a.id)).toEqual({ v: 2, rules: [], signed: failedAlone.signed });
    expect(() => withoutUnsigned(signed, o, a.id)).toThrow("that CI rule is not an unapproved one any more; nothing changed");
    expect(() => withoutUnsigned(undefined, o, a.id)).toThrow("not an unapproved one");
  });

  it("is written as a plain file by a change without the signer, every rule kept", async () => {
    const dir = await scratch("ci-rules");
    cleanup.push(() => fs.rm(dir, { recursive: true, force: true }));
    const path = join(dir, "ci-rules.json");
    const [a, b, c] = [github(), gitlab(), github({ repo: "octo/more" })];
    await saveCiRulesFile(path, signedFile(keys, mesh, [a], [b]), FS);
    await updateCiRules(path, FS, (rules) => [...rules, c]);
    expect(await readCiRulesFile(path)).toEqual({ v: 1, rules: [a, b, c] });
  });
});

// ---- the signer, the command line and the events process ----

/** What the person answers, in order; `during` runs while a confirmation is open (a change racing it). */
type Answers = { said: string[][]; next: boolean[]; during?: () => Promise<void> };

/** Encrypts `d`'s key file and runs its signer in this process, with a scripted person at its desk. */
async function underSigner(d: TestDevice): Promise<{ device: Device; answers: Answers; keys: DeviceKeys; signer: { root: string; env: typeof d.home.env; signPub: Uint8Array } }> {
  const keys = keysOf(d.device);
  await encryptDevice(d.home, PASS, KDF);
  const file = await d.home.readKeyFile();
  if (file === undefined || !("sealed" in file)) throw new Error("not encrypted");
  const answers: Answers = { said: [], next: [] };
  const desk: Desk = {
    device: async (mesh, name) => (await RosterBook.open(new MeshFiles(d.home.meshDir(mesh), FS))).current.devices.find((x) => x.name === name)?.id,
    roster: async (mesh) => (await RosterBook.open(new MeshFiles(d.home.meshDir(mesh), FS))).ref,
    read: async (mesh, ids) => {
      const rows = await listAllHeld(new MeshFiles(d.home.meshDir(mesh), FS), FS);
      return rows.filter((r) => ids.includes(r.id)).map(({ sid: _s, session, ...i }) => ({ item: i, session }));
    },
    rules: (mesh) => readText(new MeshFiles(d.home.meshDir(mesh), FS).ciRulesPath),
    approvals: async () => undefined,
    confirm: async (lines) => {
      answers.said.push(lines);
      await answers.during?.();
      return answers.next.shift() ?? false;
    },
  };
  const signer = new Signer({ file: file.sealed, unlocked: await openKeyFile(file.sealed, PASS), now: Date.now, pid: process.pid, log: () => undefined, desk, backoff: { firstMs: 0, maxMs: 0 } });
  const at = (await agentEndpoint(d.home.root, d.home.env, true))!;
  const server = new AgentServer({ signer, endpoint: at, files: endpointFiles(process.platform) });
  await server.listen();
  cleanup.push(() => server.close());
  return { device: (await d.home.loadDevice())!, answers, keys, signer: { root: d.home.root, env: d.home.env, signPub: keys.signPub } };
}

/** A device whose keys are in a signer run here, in a mesh of its own. */
async function signerWorld() {
  const relay = new RelayHarness();
  const { mesh, devices } = await makeMesh(relay, ["desk"]);
  const d = devices[0]!;
  const files = new MeshFiles(d.home.meshDir(mesh), FS);
  const s = await underSigner(d);
  const o = { signPub: s.keys.signPub, device: s.device.id, mesh };
  return { relay, mesh, d, files, o, ...s };
}

const honoured = async (w: { files: MeshFiles; o: { signPub: Uint8Array; device: string; mesh: string } }) => honouredRules(await readCiRulesFile(w.files.ciRulesPath), { ...w.o, signer: true });

describe("the signer, asked to change the CI rules", () => {
  it("signs a rule the person allowed there, shown in its own words with the code, and starts from what it signed before", async () => {
    const w = await signerWorld();
    const old = github({ repo: "octo/old" });
    await saveCiRules(w.files.ciRulesPath, [old], FS);
    const rule = github({ ref: "refs/tags/v*" });
    w.answers.next.push(true);
    const change = await requestCiChange(w.signer, { mesh: w.mesh, verdict: "ci-allow", rule, code: CODE });
    const lines = w.answers.said[0]!;
    expect(lines[0]).toBe("worldinmotion signer: a process on this computer asks you to change this device's CI rules.");
    expect(lines[1]).toContain(`Code ${CODE}: confirm only if you just asked for this yourself`);
    expect(lines).toContain("Allow CI notices to this device under this rule:");
    expect(lines).toContain(`  github  octo/deploys  refs/tags/v*  workflow deploy.yml  events: all but pull_request_target, workflow_run  ids not pinned yet (the first notice is held for you)`);
    expect(lines.some((l) => l.startsWith("This rule is a pattern"))).toBe(true);
    expect(lines).toContain("1 other CI rule is in the file without your approval here: it stays unused, and this does not approve it.");
    expect(lines.at(-1)).toBe(`mesh ${w.mesh}`);
    await saveCiRulesFile(w.files.ciRulesPath, signedChange(await readText(w.files.ciRulesPath), change), FS);
    expect(await honoured(w)).toEqual({ honoured: [rule], unhonoured: [old], why: UNSIGNED_WHY });
    // The old one approved again (its terms, a new id): it is signed, and its unsigned copy goes.
    const again = { ...old, id: ulid() };
    w.answers.next.push(true);
    const second = await requestCiChange(w.signer, { mesh: w.mesh, verdict: "ci-allow", rule: again, code: CODE });
    expect(w.answers.said[1]).toContain("Approve again a CI rule that is in the file without your approval here, so sessions honour it:");
    expect(w.answers.said[1]!.some((l) => l.includes("other CI rule"))).toBe(false);
    await saveCiRulesFile(w.files.ciRulesPath, signedChange(await readText(w.files.ciRulesPath), second), FS);
    expect(await honoured(w)).toEqual({ honoured: [rule, again], unhonoured: [] });
    // Removed: only once confirmed, and only a rule it signed.
    w.answers.next.push(true);
    const third = await requestCiChange(w.signer, { mesh: w.mesh, verdict: "ci-remove", ruleId: rule.id, code: CODE });
    expect(w.answers.said[2]).toEqual(expect.arrayContaining(["Remove this CI rule:", "Its notices are dropped from now on; held ones stay held."]));
    await saveCiRulesFile(w.files.ciRulesPath, signedChange(await readText(w.files.ciRulesPath), third), FS);
    expect(await honoured(w)).toEqual({ honoured: [again], unhonoured: [] });
  });

  it("refuses before asking: a rule it signed already, a malformed one, none, a full set, an id it did not sign; and signs nothing declined", async () => {
    const w = await signerWorld();
    const rule = github();
    const ask = (req: Record<string, unknown>) => requestCiChange(w.signer, { mesh: w.mesh, code: CODE, ...req } as never);
    await saveCiRulesFile(w.files.ciRulesPath, signedFile(w.keys, w.mesh, [rule], [gitlab()]), FS);
    await expect(ask({ verdict: "ci-allow", rule: { ...rule, id: ulid() } })).rejects.toThrow(`${CI_NEEDS_SIGNER}: this CI rule is already allowed: nothing to sign`);
    await expect(ask({ verdict: "ci-allow", rule: { ...rule, repo: "Not A Repo" } })).rejects.toThrow(/decide: invalid CI rule: repo/);
    await expect(ask({ verdict: "ci-allow" })).rejects.toThrow("decide: a ci-allow names its rule");
    // Another rule under an id the file already holds, signed or not.
    const held = (await readCiRulesFile(w.files.ciRulesPath)) as Extract<CiRulesFile, { v: 2 }>;
    for (const id of [rule.id, held.unsigned![0]!.id]) {
      await expect(ask({ verdict: "ci-allow", rule: github({ id, repo: "octo/other" }) })).rejects.toThrow("a CI rule in the file already has this rule's id: nothing to sign");
    }
    await expect(ask({ verdict: "ci-remove", ruleId: ulid() })).rejects.toThrow("no CI rule you approved here has that id: nothing to sign");
    // An unsigned rule's id is not one it signed either.
    const unsigned = (await readCiRulesFile(w.files.ciRulesPath)) as Extract<CiRulesFile, { v: 2 }>;
    await expect(ask({ verdict: "ci-remove", ruleId: unsigned.unsigned![0]!.id })).rejects.toThrow("no CI rule you approved here has that id");
    const full = Array.from({ length: CI_RULES_MAX }, (_, i) => github({ repo: `octo/r${i}` }));
    await saveCiRulesFile(w.files.ciRulesPath, signedFile(w.keys, w.mesh, full), FS);
    await expect(ask({ verdict: "ci-allow", rule: github({ repo: "octo/one-more" }) })).rejects.toThrow(`this device already has ${CI_RULES_MAX} CI rules, approved here or not: remove one first`);
    expect(w.answers.said).toEqual([]);
    const before = await readText(w.files.ciRulesPath);
    w.answers.next.push(false);
    await expect(ask({ verdict: "ci-remove", ruleId: full[0]!.id })).rejects.toThrow("you declined it in the signer: nothing changed");
    expect(await readText(w.files.ciRulesPath)).toBe(before);
  });

  it("refuses an allow that would take signed and unapproved rules together past the limit, and asks for one approved again in place", async () => {
    const w = await signerWorld();
    const ask = (req: Record<string, unknown>) => requestCiChange(w.signer, { mesh: w.mesh, code: CODE, ...req } as never);
    const others = Array.from({ length: CI_RULES_MAX - 2 }, (_, i) => gitlab({ repo: `group/p${i}` }));
    await saveCiRulesFile(w.files.ciRulesPath, signedFile(w.keys, w.mesh, [github(), github({ repo: "octo/two" })], others), FS);
    await expect(ask({ verdict: "ci-allow", rule: github({ repo: "octo/one-more" }) })).rejects.toThrow(`this device already has ${CI_RULES_MAX} CI rules, approved here or not: remove one first`);
    expect(w.answers.said).toEqual([]);
    w.answers.next.push(false);
    await expect(ask({ verdict: "ci-allow", rule: { ...others[0]!, id: ulid() } })).rejects.toThrow("you declined it in the signer: nothing changed");
    expect(w.answers.said[0]).toContain("Approve again a CI rule that is in the file without your approval here, so sessions honour it:");
  });

  it("names the events a fork can steer, and counts every other rule it has not approved", async () => {
    const w = await signerWorld();
    await saveCiRules(w.files.ciRulesPath, [gitlab(), gitlab({ repo: "group/other" })], FS);
    w.answers.next.push(false, false);
    await expect(requestCiChange(w.signer, { mesh: w.mesh, verdict: "ci-allow", rule: github({ events: ["push", "workflow_run"] }), code: CODE })).rejects.toThrow("you declined it in the signer");
    expect(w.answers.said[0]).toContain("This rule names pull_request_target or workflow_run: a pull request from a fork can steer those runs.");
    expect(w.answers.said[0]).toContain("2 other CI rules are in the file without your approval here: they stay unused, and this does not approve them.");
    await expect(requestCiChange(w.signer, { mesh: w.mesh, verdict: "ci-allow", rule: github({ events: ["push"] }), code: CODE })).rejects.toThrow("you declined it in the signer");
    expect(w.answers.said[1]!.some((l) => l.includes("a fork can steer"))).toBe(false);
  });

  it("replaces a damaged file with only what the person approved there, and says so", async () => {
    const w = await signerWorld();
    await fs.writeFile(w.files.ciRulesPath, "{ damaged");
    const rule = gitlab();
    w.answers.next.push(true);
    const change = await requestCiChange(w.signer, { mesh: w.mesh, verdict: "ci-allow", rule, code: CODE });
    expect(w.answers.said[0]).toContain("The CI rules file is damaged: confirming replaces it with the rules you approved here.");
    // Written over the damaged text the signer read; a file changed since is never written over.
    await fs.writeFile(w.files.ciRulesPath, "{ damaged, then changed");
    await expect(writeSignedChange(w.files.ciRulesPath, FS, change)).rejects.toThrow("the CI rules changed while you were confirming in the signer; nothing changed");
    expect(await readText(w.files.ciRulesPath)).toBe("{ damaged, then changed");
    await fs.writeFile(w.files.ciRulesPath, "{ damaged");
    await writeSignedChange(w.files.ciRulesPath, FS, change);
    expect(await honoured(w)).toEqual({ honoured: [rule], unhonoured: [] });
    // Without the signer, a change still needs a valid file.
    await fs.writeFile(w.files.ciRulesPath, "{ damaged");
    await expect(updateCiRules(w.files.ciRulesPath, FS, (rules) => rules)).rejects.toThrow("not a valid CI rules file");
  });

  it("pins a held CI notice's ids into its signed rule with the approval, and refuses a pin it cannot sign", async () => {
    const w = await signerWorld();
    const rule = github();
    await saveCiRulesFile(w.files.ciRulesPath, signedFile(w.keys, w.mesh, [rule]), FS);
    const box = new HeldBox(new SessionFiles(w.files, ulid(), FS).heldDir, FS);
    await fs.mkdir(box.dir, { recursive: true });
    const pins = { repositoryId: "74", ownerId: "65" };
    const notice = heldNotice({ rule: rule.id, pins });
    await box.add(notice);
    const ask = (id: string) => requestPinning(w.signer, { mesh: w.mesh, verdict: "approve", ids: [id], code: CODE });
    // Only an approve pins: the type refuses any other verdict.
    // @ts-expect-error a refuse cannot ask the signer to pin
    void (() => requestPinning(w.signer, { mesh: w.mesh, verdict: "refuse", ids: [], code: CODE }));
    w.answers.next.push(true);
    const { decision, rules } = await ask(notice.id);
    expect(decision.verdict).toBe("approve");
    expect(decision.items.map((i) => i.id)).toEqual([notice.id]);
    expect(w.answers.said[0]).toContain(`Approving ${notice.id} also pins the repository ids of this CI rule, so only that repository can send under it from then on:`);
    expect(w.answers.said[0]!.some((l) => l.includes("ids repositoryId=74 ownerId=65"))).toBe(true);
    await saveCiRulesFile(w.files.ciRulesPath, signedChange(await readText(w.files.ciRulesPath), rules), FS);
    expect((await honoured(w)).honoured).toEqual([{ ...rule, pins }]);
    // A rule the signer never approved, ids other than those pinned, or a notice that pins nothing.
    const stray = heldNotice({ rule: ulid(), pins });
    const other = heldNotice({ rule: rule.id, pins: { repositoryId: "1", ownerId: "2" } });
    const plain = heldNotice(undefined);
    for (const x of [stray, other, plain]) await box.add(x);
    await expect(ask(stray.id)).rejects.toThrow(`held CI notice ${stray.id}: the rule this notice matched was removed; nothing to pin: nothing was signed`);
    await expect(ask(other.id)).rejects.toThrow("is already pinned to other ids");
    await expect(ask(plain.id)).rejects.toThrow("none of these held messages pins a CI rule's ids: nothing was signed");
    expect(w.answers.said).toHaveLength(1);
  });
});

/** A held CI notice (`ci` given) or a plain held message. */
function heldNotice(ci: { rule: string; pins: Record<string, string> } | undefined): HeldItem {
  const id = ulid();
  const at = Date.now();
  return {
    id,
    from: ci === undefined ? "a@one" : "ci@octo/deploys",
    device: "D".repeat(22),
    kind: "msg",
    at,
    preview: "hi",
    rendered: ci === undefined ? "" : "[CI] deployed",
    reason: "policy",
    entry: { dir: "in", peer: "a@one", id, kind: "msg", at, text: "deployed" },
    ...(ci === undefined ? {} : { ci }),
  } as HeldItem;
}

describe("wim ci, with the keys in the signer", () => {
  const allow = ["ci", "allow", "github", "Octo/Deploys", "--ref", "main", "--workflow", "deploy.yml"];

  it("allows, lists, approves again and removes only through the signer, with the code shown first", async () => {
    const w = await signerWorld();
    const old = gitlab();
    await saveCiRules(w.files.ciRulesPath, [old], FS);
    const t = term(w.d.root, w.relay);
    // Listed, but not honoured: it was written without the signer.
    expect(await run(t, "ci", "list")).toBe(0);
    expect(said(t)).toContain(`1  ${"gitlab  group/project  refs/heads/main  protected refs only  ids not pinned yet (the first notice is held for you)"}  (not honoured: not approved in the signer: wim ci approve 1)`);
    expect(said(t)).toContain(`1 rule is not honoured: ${UNSIGNED_WHY}. \`wim ci approve <n>\` asks the signer to approve one again; \`wim ci remove <n>\` drops it.`);
    const a = term(w.d.root, w.relay);
    a.answers.push("y");
    w.answers.next.push(true);
    expect(await run(a, ...allow)).toBe(0);
    expect(said(a)).toContain("Confirm it in the signer too: its dialog, or the terminal it runs in.");
    // The first signed write keeps the 1.x file as it was, and says where and how to go back.
    const backup = ciRulesBackupPath(w.files.ciRulesPath, 0);
    expect(said(a)).toContain(keptLine(backup, w.files.ciRulesPath));
    expect(keptLine(backup, w.files.ciRulesPath)).toContain(`A copy of the 1.x file is kept at ${backup}; no client reads it. To go back to 1.x, move it to ${w.files.ciRulesPath}: rules allowed since are not in it, and rules removed since are back in it.`);
    expect(JSON.parse((await readText(backup))!)).toEqual({ v: 1, rules: [old] });
    const code = /The signer shows the code (\d{6}): confirm only if it does\./.exec(said(a))![1]!;
    expect(w.answers.said[0]![1]).toContain(`Code ${code}:`);
    let h = await honoured(w);
    expect(h.honoured.map((r) => r.repo)).toEqual(["octo/deploys"]);
    expect(h.unhonoured).toEqual([old]);
    // Approved again: a new id, its terms, signed. The file is signed already: no copy is kept again.
    const b = term(w.d.root, w.relay);
    b.answers.push("y");
    w.answers.next.push(true);
    expect(await run(b, "ci", "approve", "2")).toBe(0);
    expect(said(b)).toContain("Allowed.");
    expect(said(b)).not.toContain("A copy of the 1.x file");
    h = await honoured(w);
    expect(h.honoured.map((r) => r.repo)).toEqual(["octo/deploys", "group/project"]);
    expect(h.unhonoured).toEqual([]);
    const c = term(w.d.root, w.relay);
    expect(await run(c, "ci", "approve", "1")).toBe(1);
    expect(said(c)).toContain("that CI rule is approved in the signer already");
    // Removed through the signer: declined there, nothing changes.
    const r = term(w.d.root, w.relay);
    r.answers.push("y");
    w.answers.next.push(false);
    expect(await run(r, "ci", "remove", "1")).toBe(1);
    expect(said(r)).toContain("you declined it in the signer: nothing changed");
    expect((await honoured(w)).honoured).toHaveLength(2);
    const r2 = term(w.d.root, w.relay);
    r2.answers.push("y");
    w.answers.next.push(true);
    expect(await run(r2, "ci", "remove", "1")).toBe(0);
    expect((await honoured(w)).honoured.map((x) => x.repo)).toEqual(["group/project"]);
    expect(w.answers.said).toHaveLength(4);
  });

  it("counts every rule not honoured, and approves one again only on a typed yes, with its ids read again", async () => {
    const w = await signerWorld();
    const pattern = github({ ref: "refs/tags/v*" });
    await saveCiRules(w.files.ciRulesPath, [pattern, gitlab()], FS);
    const l = term(w.d.root, w.relay);
    expect(await run(l, "ci", "list")).toBe(0);
    expect(said(l)).toContain(`2 rules are not honoured: ${UNSIGNED_WHY}.`);
    const fetched: string[] = [];
    const fetcher = (async (url: string) => {
      fetched.push(String(url));
      return String(url).endsWith("/repos/octo/deploys") ? Response.json({ id: 74, full_name: "octo/deploys", owner: { id: 65 } }) : new Response("{}", { status: 404 });
    }) as unknown as typeof fetch;
    const no = term(w.d.root, w.relay, { fetch: fetcher });
    no.answers.push("n");
    expect(await run(no, "ci", "approve", "1")).toBe(1);
    expect(w.answers.said).toEqual([]);
    const yes = term(w.d.root, w.relay, { fetch: fetcher });
    yes.answers.push("y");
    w.answers.next.push(true);
    expect(await run(yes, "ci", "approve", "1")).toBe(0);
    // The relay was asked whether it checks ref patterns, and the provider for the ids.
    expect(fetched.some((u) => u.endsWith("/v1/info"))).toBe(true);
    expect(said(yes)).toContain("Warning: whether this device's relay checks ref patterns could not be checked");
    expect((await honoured(w)).honoured).toEqual([expect.objectContaining({ repo: "octo/deploys", ref: "refs/tags/v*", pins: { repositoryId: "74", ownerId: "65" } })]);
  });

  it("refuses before asking to pin a notice whose rule the signer has not approved, and says what to do", async () => {
    const w = await signerWorld();
    const unsigned = github();
    await saveCiRules(w.files.ciRulesPath, [unsigned], FS);
    const box = new HeldBox(new SessionFiles(w.files, ulid(), FS).heldDir, FS);
    await fs.mkdir(box.dir, { recursive: true });
    const pins = { repositoryId: "74", ownerId: "65" };
    const notice = heldNotice({ rule: unsigned.id, pins });
    const stray = heldNotice({ rule: ulid(), pins });
    await box.add(notice);
    await box.add(stray);
    const t = term(w.d.root, w.relay);
    expect(await run(t, "held", "approve", notice.id)).toBe(1);
    expect(said(t)).toContain(`held CI notice ${notice.id}: its rule is not approved in the signer yet, so approving this notice cannot pin its ids. Refuse it (wim held refuse ${notice.id}) and approve the rule again (wim ci list, then wim ci approve <n>): the next notice comes under the approved rule.`);
    // A rule that is gone altogether is refused as before.
    const g = term(w.d.root, w.relay);
    expect(await run(g, "held", "approve", stray.id)).toBe(1);
    expect(said(g)).toContain("the rule this notice matched was removed");
    expect(w.answers.said).toEqual([]);
    expect((await listAllHeld(w.files, FS)).map((r) => r.id).sort()).toEqual([notice.id, stray.id].sort());
  });

  it("says so when a held notice was decided elsewhere while the signer was asked", async () => {
    const w = await signerWorld();
    const rule = github();
    await saveCiRulesFile(w.files.ciRulesPath, signedFile(w.keys, w.mesh, [rule]), FS);
    const box = new HeldBox(new SessionFiles(w.files, ulid(), FS).heldDir, FS);
    await fs.mkdir(box.dir, { recursive: true });
    const notice = heldNotice({ rule: rule.id, pins: { repositoryId: "74", ownerId: "65" } });
    await box.add(notice);
    w.answers.during = () => fs.rm(box.dir, { recursive: true, force: true });
    const t = term(w.d.root, w.relay);
    t.answers.push("y");
    w.answers.next.push(true);
    expect(await run(t, "held", "approve", notice.id)).toBe(1);
    expect(said(t)).toContain(`no held message ${notice.id}`);
  });

  it("keeps the 1.x file it replaces at the first signed write, 0600, never over an earlier copy", async () => {
    const w = await signerWorld();
    const path = w.files.ciRulesPath;
    const ask = async () => {
      w.answers.next.push(true);
      return requestCiChange(w.signer, { mesh: w.mesh, verdict: "ci-allow", rule: github({ repo: `octo/r${ulid().toLowerCase()}` }), code: CODE });
    };
    const plain = JSON.stringify({ v: 1, rules: [gitlab()] });
    await fs.writeFile(path, plain);
    expect(await writeSignedChange(path, FS, await ask())).toBe(ciRulesBackupPath(path, 0));
    expect(await readText(ciRulesBackupPath(path, 0))).toBe(plain);
    if (process.platform !== "win32") expect((await fs.stat(ciRulesBackupPath(path, 0))).mode & 0o777).toBe(0o600);
    // Signed already: nothing more is kept.
    expect(await writeSignedChange(path, FS, await ask())).toBeUndefined();
    // A 1.x file again (the person went back and forth): the earlier copy stays, the new one goes beside it.
    const again = JSON.stringify({ v: 1, rules: [gitlab({ repo: "group/again" })] });
    await fs.writeFile(path, again);
    expect(await writeSignedChange(path, FS, await ask())).toBe(ciRulesBackupPath(path, 1));
    expect(await readText(ciRulesBackupPath(path, 0))).toBe(plain);
    expect(await readText(ciRulesBackupPath(path, 1))).toBe(again);
    // Nothing to go back to: no file, a 1.x file with no rule, or a damaged one.
    for (const text of [undefined, JSON.stringify({ v: 1, rules: [] }), "{ damaged"]) {
      if (text === undefined) await fs.rm(path, { force: true });
      else await fs.writeFile(path, text);
      expect(await writeSignedChange(path, FS, await ask())).toBeUndefined();
    }
    expect(ciRulesBackupPath(path, 2)).toBe(join(dirname(path), "ci-rules.1x-backup-2.json"));
    expect(await fs.readdir(dirname(path))).not.toContain("ci-rules.1x-backup-2.json");
  });

  it("starts an allow from no rule on a damaged file only with the signer, and stops on anything else it cannot read", async () => {
    const w = await signerWorld();
    await fs.writeFile(w.files.ciRulesPath, "{ damaged");
    expect(await allowBase(w.files, w.device, true)).toEqual({ all: [], signed: [], unsigned: [] });
    await expect(allowBase(w.files, w.device, false)).rejects.toThrow("not a valid CI rules file");
    await fs.rm(w.files.ciRulesPath);
    await fs.mkdir(w.files.ciRulesPath);
    await expect(allowBase(w.files, w.device, true)).rejects.toThrow();
  });

  it("removes an unapproved rule without asking the signer, keeping the signed ones", async () => {
    const w = await signerWorld();
    const good = github();
    const stray = gitlab();
    await saveCiRulesFile(w.files.ciRulesPath, signedFile(w.keys, w.mesh, [good], [stray]), FS);
    const t = term(w.d.root, w.relay);
    t.answers.push("y");
    expect(await run(t, "ci", "remove", "2")).toBe(0);
    expect(w.answers.said).toEqual([]);
    expect(await honoured(w)).toEqual({ honoured: [good], unhonoured: [] });
  });

  it("has nothing to approve again without the signer", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["desk"]);
    await saveCiRules(new MeshFiles(devices[0]!.home.meshDir(mesh), FS).ciRulesPath, [github()], FS);
    const t = term(devices[0]!.root, relay);
    expect(await run(t, "ci", "approve", "1")).toBe(1);
    expect(said(t)).toContain("this device's keys are not in the signer, so every CI rule counts already: nothing to approve");
    const l = term(devices[0]!.root, relay);
    expect(await run(l, "ci", "list")).toBe(0);
    expect(said(l)).not.toContain("not honoured");
  });

  it("wim held approve pins a notice's ids through the signer, which signs the pinned rule", async () => {
    const w = await signerWorld();
    const rule = github();
    await saveCiRulesFile(w.files.ciRulesPath, signedFile(w.keys, w.mesh, [rule]), FS);
    const box = new HeldBox(new SessionFiles(w.files, ulid(), FS).heldDir, FS);
    await fs.mkdir(box.dir, { recursive: true });
    const pins = { repositoryId: "74", ownerId: "65" };
    const notice = heldNotice({ rule: rule.id, pins });
    await box.add(notice);
    const t = term(w.d.root, w.relay);
    t.answers.push("y");
    w.answers.next.push(true);
    expect(await run(t, "held", "approve", notice.id)).toBe(0);
    expect(said(t)).toContain(`Approved ${notice.id}.`);
    expect(said(t)).toMatch(/The signer shows the code \d{6}: confirm only if it does\./);
    expect((await honoured(w)).honoured).toEqual([{ ...rule, pins }]);
    expect(await listAllHeld(w.files, FS)).toEqual([]);
  });
});

/** An events process for device `d`, with the deps a test gives it, and a way to send it requests. */
async function events(d: TestDevice, device: Device, mesh: string, relay: RelayHarness, extra: Partial<Parameters<typeof runEvents>[0]> = {}) {
  const lines: Array<Record<string, unknown>> = [];
  const input = new PassThrough();
  const stop = new AbortController();
  const session = await MeshSession.open({ ...sessionOpts(d, mesh, relay, { name: "vscode", kind: "vscode", device }), handover: true, sessionKey: "events:vscode" });
  const running = runEvents({ fetch: OFFLINE, session, mesh: new MeshFiles(d.home.meshDir(mesh), FS), env: FS, device, version: "t", write: (l) => void lines.push(JSON.parse(l) as Record<string, unknown>), input, signal: stop.signal, now: Date.now, pollMs: 20, leasePollMs: 40, ...extra });
  cleanup.push(async () => {
    stop.abort();
    try {
      await running;
    } finally {
      await session.stop();
    }
  });
  let n = 0;
  const request = async (op: string, args: Record<string, unknown> = {}) => {
    const id = `r${++n}`;
    input.write(`${JSON.stringify({ v: 1, id, op, args })}\n`);
    await until(() => lines.some((l) => l["type"] === "response" && l["id"] === id), `response ${id}`);
    return lines.find((l) => l["type"] === "response" && l["id"] === id)! as { ok: boolean; result?: Record<string, unknown>; error?: { code: string; message: string } };
  };
  await until(() => lines.some((l) => l["type"] === "snapshot"), "snapshot");
  return { request, lines };
}

const notFound = (async () => new Response("{}", { status: 404 })) as unknown as typeof fetch;

describe("the events process's ci-* actions", () => {
  it("are refused under every agent variable, before anything is read or asked, and hello says which variable", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["desk"]);
    const d = devices[0]!;
    const path = new MeshFiles(d.home.meshDir(mesh), FS).ciRulesPath;
    const rule = github();
    await saveCiRules(path, [rule], FS);
    const before = await readText(path);
    let fetched = 0;
    for (const name of [...AGENT_ENV_VARS, "CODEX_SANDBOX"]) {
      const stdin = new PassThrough();
      const t = term(d.root, relay, { stdin, fetch: (async () => (fetched++, new Response("{}", { status: 404 }))) as typeof fetch }, { [name]: "1" });
      const running = run(t, "events", "--json");
      // Stopped even when an assertion below fails: the runner waits for the end of its input.
      cleanup.push(async () => (stdin.end(), await running));
      await until(() => t.out.some((l) => l.includes('"type":"snapshot"')), "snapshot");
      expect(JSON.parse(t.out[0]!)).toMatchObject({ type: "hello", agent: name });
      const ops: Array<[string, Record<string, unknown>]> = [
        ["ci-list", {}],
        ["ci-preview", { via: "github", repo: "octo/deploys", ref: "main", workflow: "deploy.yml" }],
        ["ci-allow", { rule, digest: "A".repeat(43) }],
        ["ci-remove", { id: rule.id }],
      ];
      for (const [i, [op, args]] of ops.entries()) stdin.write(`${JSON.stringify({ v: 1, id: `x${i}`, op, args })}\n`);
      await until(() => t.out.filter((l) => l.includes('"type":"response"')).length === ops.length, "the answers");
      const answers = t.out.filter((l) => l.includes('"type":"response"')).map((l) => JSON.parse(l) as { ok: boolean; error: { code: string; message: string } });
      for (const a of answers) {
        expect(a.ok).toBe(false);
        expect(a.error.code).toBe("refused");
        expect(a.error.message).toContain(`this events process runs with an agent's variables (${name})`);
      }
      stdin.end();
      expect(await running).toBe(0);
    }
    expect(fetched).toBe(0);
    expect(await readText(path)).toBe(before);
  });

  it("without the signer: previews, allows exactly the rule shown and only once, lists and removes", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["desk"]);
    const d = devices[0]!;
    const files = new MeshFiles(d.home.meshDir(mesh), FS);
    let now = Date.now();
    const e = await events(d, d.device, mesh, relay, { fetch: notFound, now: () => now });
    expect((await e.request("ci-list")).result).toEqual({ signer: false, rules: [], recipient: expect.any(String) });
    const shown = (await e.request("ci-preview", { via: "github", repo: "Octo/Deploys", ref: "release/*", workflow: "deploy.yml", events: ["push"], environment: "prod", hold: true })).result!;
    const rule = shown["rule"] as CiRule;
    expect(rule).toMatchObject({ via: "github", repo: "octo/deploys", ref: "refs/heads/release/*", workflow: "deploy.yml", events: ["push"], environment: "prod", hold: true });
    expect(shown["lines"]).toEqual(expect.arrayContaining(["Allowing CI notices to this device:"]));
    expect(shown["digest"]).toBe(ciDigest(rule, shown["lines"] as string[]));
    expect(shown["signer"]).toBe(false);
    // Another rule under the digest, a digest never given, or a preview too old: refused, nothing written.
    for (const args of [{ rule: { ...rule, repo: "evil/deploys" }, digest: shown["digest"] }, { rule, digest: "B".repeat(43) }]) {
      expect((await e.request("ci-allow", args)).error).toEqual({ code: "stale", message: expect.stringContaining("preview it again") });
    }
    now += CI_PREVIEW_TTL_MS + 1;
    expect((await e.request("ci-allow", { rule, digest: shown["digest"] })).error!.code).toBe("stale");
    expect(await readCiRulesFile(files.ciRulesPath)).toBeUndefined();
    const fresh = (await e.request("ci-preview", { via: "gitlab", repo: "group/project", tag: "v1", unprotected: true })).result!;
    expect(fresh["rule"]).toMatchObject({ via: "gitlab", ref: "refs/tags/v1", unprotected: true });
    expect((await e.request("ci-allow", { rule: fresh["rule"], digest: fresh["digest"] })).result).toEqual({ id: (fresh["rule"] as CiRule).id });
    // Taken once: the same digest again is stale.
    expect((await e.request("ci-allow", { rule: fresh["rule"], digest: fresh["digest"] })).error!.code).toBe("stale");
    expect(await readCiRulesFile(files.ciRulesPath)).toEqual({ v: 1, rules: [fresh["rule"]] });
    const listed = (await e.request("ci-list")).result!;
    expect(listed["rules"]).toEqual([{ id: (fresh["rule"] as CiRule).id, via: "gitlab", repo: "group/project", ref: "refs/tags/v1", line: expect.stringContaining("protected or not"), honoured: true }]);
    // The same terms again: refused before anything is fetched.
    expect((await e.request("ci-preview", { via: "gitlab", repo: "group/project", tag: "v1", unprotected: true })).error).toEqual({ code: "refused", message: "this rule is already allowed (wim ci list)" });
    expect((await e.request("ci-remove", { id: ulid() })).error!.code).toBe("not_found");
    expect((await e.request("ci-remove", { id: "../x" })).error!.code).toBe("not_found");
    expect((await e.request("ci-remove", { id: (fresh["rule"] as CiRule).id })).result).toEqual({ removed: (fresh["rule"] as CiRule).id });
    expect(await readCiRulesFile(files.ciRulesPath)).toEqual({ v: 1, rules: [] });
  });

  it("refuses a preview it cannot build, and keeps only the newest previews", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["desk"]);
    const d = devices[0]!;
    const e = await events(d, d.device, mesh, relay, { fetch: notFound });
    expect((await e.request("ci-preview", { repo: "octo/x" })).error).toEqual({ code: "input", message: "ci-preview takes via and repo, or from" });
    expect((await e.request("ci-preview", { via: "github", repo: "octo/x", ref: "main" })).error!.code).toBe("input");
    expect((await e.request("ci-preview", { via: "github", repo: "not a repo", ref: "main", workflow: "d.yml" })).error!.code).toBe("input");
    // Without the signer there is nothing waiting for it to approve.
    expect((await e.request("ci-preview", { from: ulid() })).error!.code).toBe("not_found");
    const first = (await e.request("ci-preview", { via: "gitlab", repo: "group/p0", ref: "main" })).result!;
    for (let i = 1; i <= CI_PREVIEWS_MAX; i++) await e.request("ci-preview", { via: "gitlab", repo: `group/p${i}`, ref: "main" });
    expect((await e.request("ci-allow", { rule: first["rule"], digest: first["digest"] })).error!.code).toBe("stale");
  });

  it("with the keys in the signer: replaces a damaged file through a preview and an allow the person confirmed there", async () => {
    const w = await signerWorld();
    await fs.writeFile(w.files.ciRulesPath, "{ damaged");
    const e = await events(w.d, w.device, w.mesh, w.relay, { fetch: notFound, ciChange: (req, stop) => requestCiChange(w.signer, req, stop) });
    const shown = (await e.request("ci-preview", { via: "gitlab", repo: "group/project", ref: "main" })).result!;
    w.answers.next.push(true);
    expect((await e.request("ci-allow", { rule: shown["rule"], digest: shown["digest"] })).ok).toBe(true);
    expect(w.answers.said[0]).toContain("The CI rules file is damaged: confirming replaces it with the rules you approved here.");
    expect(await honoured(w)).toEqual({ honoured: [shown["rule"]], unhonoured: [] });
  });

  it("refuses to preview approving again a rule on disk the signer could not sign, which stays removable", async () => {
    const w = await signerWorld();
    const odd = gitlab({ environment: "\ud800" });
    await fs.writeFile(w.files.ciRulesPath, JSON.stringify({ v: 1, rules: [odd] }));
    const e = await events(w.d, w.device, w.mesh, w.relay, { fetch: notFound, ciChange: (req, stop) => requestCiChange(w.signer, req, stop) });
    expect((await e.request("ci-preview", { from: odd.id })).error).toEqual({ code: "input", message: "invalid CI rule: it holds text that is not valid Unicode" });
    expect((await e.request("ci-remove", { id: odd.id })).result).toEqual({ removed: odd.id });
    expect(await readCiRules(w.files.ciRulesPath)).toEqual([]);
    expect(w.answers.said).toEqual([]);
  });

  it("without the signer: a damaged file stops a preview, as any other read", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["desk"]);
    const d = devices[0]!;
    await fs.writeFile(new MeshFiles(d.home.meshDir(mesh), FS).ciRulesPath, "{ damaged");
    const e = await events(d, d.device, mesh, relay, { fetch: notFound });
    expect((await e.request("ci-preview", { via: "gitlab", repo: "group/project", ref: "main" })).error!.message).toContain("not a valid CI rules file");
  });

  it("with the keys in the signer: refuses a preview while signed and unapproved rules together are full", async () => {
    const w = await signerWorld();
    await saveCiRules(w.files.ciRulesPath, Array.from({ length: CI_RULES_MAX }, (_, i) => gitlab({ repo: `group/p${i}` })), FS);
    const e = await events(w.d, w.device, w.mesh, w.relay, { fetch: notFound });
    expect((await e.request("ci-preview", { via: "github", repo: "octo/deploys", ref: "main", workflow: "deploy.yml" })).error).toEqual({ code: "refused", message: `this device already has ${CI_RULES_MAX} CI rules; remove one first (wim ci list)` });
    // One of them approved again keeps the count: it is previewed.
    expect((await e.request("ci-preview", { from: (await readCiRulesFile(w.files.ciRulesPath))!.rules[0]!.id })).ok).toBe(true);
  });

  it("with the keys in the signer: lists what it has not approved, and allows, approves again and removes only through it", async () => {
    const w = await signerWorld();
    const old = gitlab();
    await saveCiRules(w.files.ciRulesPath, [old], FS);
    const without = await events(w.d, w.device, w.mesh, w.relay, { fetch: notFound });
    const p = (await without.request("ci-preview", { via: "github", repo: "octo/deploys", ref: "main", workflow: "deploy.yml" })).result!;
    expect(p["signer"]).toBe(true);
    expect((await without.request("ci-allow", { rule: p["rule"], digest: p["digest"] })).error).toEqual({ code: "needs_signer", message: `${CI_NEEDS_SIGNER}, and this process cannot ask it` });
    const e = await events(w.d, w.device, w.mesh, w.relay, { fetch: notFound, ciChange: (req, stop) => requestCiChange(w.signer, req, stop) });
    const listed = (await e.request("ci-list")).result!;
    expect(listed).toMatchObject({ signer: true, why: UNSIGNED_WHY, rules: [{ id: old.id, honoured: false }] });
    const shown = (await e.request("ci-preview", { via: "github", repo: "octo/deploys", ref: "main", workflow: "deploy.yml" })).result!;
    w.answers.next.push(true);
    // The first signed write: the answer says where the 1.x file is kept, in the client's words.
    const kept = ciRulesBackupPath(w.files.ciRulesPath, 0);
    expect((await e.request("ci-allow", { rule: shown["rule"], digest: shown["digest"], code: "654321" })).result).toEqual({ id: (shown["rule"] as CiRule).id, kept, line: keptLine(kept, w.files.ciRulesPath) });
    expect(w.answers.said[0]![1]).toContain("Code 654321:");
    expect((await honoured(w)).honoured).toEqual([shown["rule"]]);
    // Approved again from its id: its terms, a new id, ids not carried over.
    const again = (await e.request("ci-preview", { from: old.id })).result!;
    expect(again["rule"]).toMatchObject({ via: "gitlab", repo: old.repo, ref: old.ref });
    expect((again["rule"] as CiRule).id).not.toBe(old.id);
    w.answers.next.push(true);
    expect((await e.request("ci-allow", { rule: again["rule"], digest: again["digest"] })).result).toEqual({ id: (again["rule"] as CiRule).id });
    expect(await honoured(w)).toEqual({ honoured: [shown["rule"], again["rule"]], unhonoured: [] });
    expect((await e.request("ci-preview", { from: old.id })).error!.code).toBe("not_found");
    // A remove of an approved rule is asked there; declined, nothing changes.
    w.answers.next.push(false);
    expect((await e.request("ci-remove", { id: (shown["rule"] as CiRule).id })).ok).toBe(false);
    expect((await honoured(w)).honoured).toHaveLength(2);
    w.answers.next.push(true);
    expect((await e.request("ci-remove", { id: (shown["rule"] as CiRule).id })).result).toEqual({ removed: (shown["rule"] as CiRule).id });
    expect((await honoured(w)).honoured).toEqual([again["rule"]]);
  });
});

describe("wim events --json, with the keys in the signer", () => {
  it("asks the signer for a ci-allow, with the ids the provider gave", async () => {
    const w = await signerWorld();
    const stdin = new PassThrough();
    const fetcher = (async (url: string) => (String(url).endsWith("/projects/group%2Fproject") ? Response.json({ id: 20, path_with_namespace: "group/project", namespace: { id: 11 } }) : new Response("{}", { status: 404 }))) as unknown as typeof fetch;
    const t = term(w.d.root, w.relay, { stdin, fetch: fetcher });
    const running = run(t, "events", "--json");
    cleanup.push(async () => (stdin.end(), await running));
    const answers = () => t.out.filter((l) => l.includes('"type":"response"')).map((l) => JSON.parse(l) as { id: string; ok: boolean; result: Record<string, unknown> });
    await until(() => t.out.some((l) => l.includes('"type":"snapshot"')), "snapshot");
    stdin.write(`${JSON.stringify({ v: 1, id: "p", op: "ci-preview", args: { via: "gitlab", repo: "group/project", ref: "main" } })}\n`);
    await until(() => answers().length === 1, "the preview");
    const shown = answers()[0]!.result;
    expect(shown["rule"]).toMatchObject({ pins: { projectId: "20", namespaceId: "11" } });
    w.answers.next.push(true);
    stdin.write(`${JSON.stringify({ v: 1, id: "a", op: "ci-allow", args: { rule: shown["rule"], digest: shown["digest"], code: CODE } })}\n`);
    await until(() => answers().length === 2, "the allow");
    expect(answers()[1]).toMatchObject({ id: "a", ok: true });
    stdin.end();
    expect(await running).toBe(0);
    expect((await honoured(w)).honoured).toEqual([shown["rule"]]);
  });
});

describe("a session whose device keys are in the signer", () => {
  it("honours only rules the signer approved: it tells the relay no tag for an unsigned one, and logs why once", async () => {
    const w = await signerWorld();
    const logs: string[] = [];
    const rule = github();
    await saveCiRules(w.files.ciRulesPath, [rule], FS);
    const rulesFrames = () => w.relay.sentByClients.filter((t) => t.includes('"t":"ci.rules"')).map((t) => JSON.parse(t) as { tags: string[] });
    const a = await openSession(w.d, w.mesh, w.relay, { name: "a", device: w.device, log: (l) => logs.push(l) });
    cleanup.push(() => a.stop());
    await until(() => rulesFrames().length >= 1, "ci.rules");
    expect(rulesFrames().at(-1)!.tags).toEqual([]);
    expect(await a.ciRules()).toEqual([rule]);
    expect(logs.filter((l) => l.includes("CI rule is not honoured"))).toEqual([`wim: 1 CI rule is not honoured: ${UNSIGNED_WHY} (wim ci list)`]);
    await saveCiRulesFile(w.files.ciRulesPath, signedFile(w.keys, w.mesh, [rule]), FS);
    const b = await openSession(w.d, w.mesh, w.relay, { name: "b", device: w.device });
    cleanup.push(() => b.stop());
    await until(() => rulesFrames().some((f) => f.tags.length === 1), "a tag for the signed rule");
  });

  it("counts several rules not honoured in one line, and lists none from a damaged file", async () => {
    const w = await signerWorld();
    const logs: string[] = [];
    await saveCiRules(w.files.ciRulesPath, [github(), gitlab()], FS);
    const a = await openSession(w.d, w.mesh, w.relay, { name: "a", device: w.device, log: (l) => logs.push(l) });
    cleanup.push(() => a.stop());
    await until(() => logs.some((l) => l.includes("not honoured")), "the log line");
    expect(logs.filter((l) => l.includes("not honoured"))).toEqual([`wim: 2 CI rules are not honoured: ${UNSIGNED_WHY} (wim ci list)`]);
    await fs.writeFile(w.files.ciRulesPath, "{ damaged");
    expect(await a.ciRules()).toEqual([]);
  });

  it("logs nothing about rules not honoured when a file whose signature fails holds none", async () => {
    const w = await signerWorld();
    const logs: string[] = [];
    const empty = signedFile(w.keys, w.mesh, []);
    await saveCiRulesFile(w.files.ciRulesPath, { ...empty, signed: { ...empty.signed, sig: "x" } }, FS);
    const rulesFrames = () => w.relay.sentByClients.filter((t) => t.includes('"t":"ci.rules"'));
    const a = await openSession(w.d, w.mesh, w.relay, { name: "a", device: w.device, log: (l) => logs.push(l) });
    cleanup.push(() => a.stop());
    await until(() => rulesFrames().length >= 1, "ci.rules");
    expect(logs.filter((l) => l.includes("not honoured"))).toEqual([]);
  });
});

describe("the MCP server", () => {
  it("offers no tool or internal op that approves, refuses or changes a CI rule", () => {
    const names = [...PUBLIC_TOOLS.map((t) => t.name), ...INTERNAL_OPS];
    for (const n of names) expect(n).not.toMatch(/^ci|approve|refuse|allow|trust|resume|admit|invite/);
  });
});
