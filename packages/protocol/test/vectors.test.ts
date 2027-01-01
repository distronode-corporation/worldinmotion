// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { readdirSync, readFileSync } from "node:fs";
import {
  checkCiPlaintext,
  ciOpenRequest,
  ciRecipientCode,
  ciCandidateTags,
  ciRuleTag,
  ciSenderId,
  githubAudience,
  githubCountingKey,
  gitlabAudience,
  gitlabCountingKey,
  parseCiRecipientCode,
  verifyCiToken,
} from "../src/ci.ts";
import { parseJwks, type Jwk } from "../src/jwt.ts";
import { openBox } from "../src/keyring.ts";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { buildVectors, vectorPublicKeys } from "../scripts/vectors.ts";
import {
  b64u,
  canon,
  deviceIdFromSignPub,
  deviceKeysFromSecrets,
  generateDeviceKeys,
  isVectorKey,
  VECTOR_SEED_PUBLIC_KEYS,
  openMessage,
  openRdv,
  parseInvite,
  parseShortCode,
  rdvId,
  rdvKey,
  parseJson,
  parseRecoveryCode,
  permitDigest,
  permitVerdict,
  plaintextSchema,
  sha256,
  verifyObject,
  verifyPrekey,
  verifyRosterChain,
  type SignType,
} from "../src/index.ts";

const dir = new URL("../vectors/", import.meta.url);
const read = (name: string) => readFileSync(new URL(name, dir), "utf8");
const load = (name: string) => JSON.parse(read(name)) as Record<string, any>;
const bytes = (hex: string) => new Uint8Array((hex.match(/../g) ?? []).map((x) => parseInt(x, 16)));

/** The schema of a client that knows only `kinds`: today's, without the newer ones. */
function olderSchema(kinds: string[]) {
  const older = plaintextSchema.options.filter((o) => kinds.includes(o.shape.kind.value));
  expect(older.map((o) => o.shape.kind.value).sort()).toEqual([...kinds].sort());
  return z.discriminatedUnion("kind", older as never);
}

// Building the vectors runs real crypto over a quarter megabyte, slow under coverage.
describe("test vectors", { timeout: 60_000 }, () => {
  const built = buildVectors();

  it("the committed files equal a fresh generation, byte for byte (no drift)", () => {
    expect(readdirSync(dir).filter((f) => f.endsWith(".json")).sort()).toEqual(Object.keys(built).sort());
    for (const [name, text] of Object.entries(built)) expect(read(name), name).toBe(text);
  });

  it("generation is deterministic and the files are ASCII with a trailing newline", () => {
    expect(buildVectors()).toEqual(built);
    for (const text of Object.values(built)) {
      expect(text.endsWith("}\n")).toBe(true);
      expect(/^[\n\x20-\x7e]*$/.test(text)).toBe(true);
    }
  });

  it("VECTOR_SEED_PUBLIC_KEYS lists exactly the vectors' fixed keys", () => {
    expect([...VECTOR_SEED_PUBLIC_KEYS]).toEqual(vectorPublicKeys());
    const alice = load("keys.json").keys[0];
    expect(isVectorKey(alice.signPub)).toBe(true);
    expect(isVectorKey(b64u.decode(alice.boxPub))).toBe(true);
    expect(isVectorKey(generateDeviceKeys().signPub)).toBe(false);
  });

  it("the library reproduces the committed values", () => {
    for (const v of load("canon.json").valid) expect(canon((parseJson(v.json) as { value: unknown } & { ok: true }).value)).toBe(v.canon);
    for (const v of load("b64u.json").valid) expect(b64u.encode(bytes(v.hex))).toBe(v.b64u);
    for (const k of load("keys.json").keys) {
      const keys = deviceKeysFromSecrets(bytes(k.signSec), bytes(k.boxSec));
      expect([b64u.encode(keys.signPub), b64u.encode(keys.boxPub), deviceIdFromSignPub(keys.signPub)]).toEqual([k.signPub, k.boxPub, k.id]);
    }
    const alice = load("keys.json").keys[0];
    for (const c of load("sign.json").cases) {
      expect(verifyObject(c.type as SignType, { ...c.object, sig: c.sig }, b64u.decode(alice.signPub))).toBe(true);
    }
    const roster = load("roster.json");
    const chain = roster.chain.map((c: { roster: unknown }) => c.roster);
    expect(verifyRosterChain({ seq: 1, hash: roster.chain[0].hash }, chain).ok).toBe(true);
    expect(parseRecoveryCode(roster.recovery.code).mesh).toBe(chain[0].mesh);
    const invite = load("invite.json");
    expect(parseInvite(invite.code).inviteId).toBe(invite.invite_id);
    const rdv = load("rdv.json");
    expect(parseShortCode(rdv.code)).toEqual({ k: rdv.k, relay: "wss://relay.example" });
    expect([rdvId(rdv.k), Buffer.from(rdvKey(rdv.k)).toString("hex")]).toEqual([rdv.rdv, rdv.key_hex]);
    expect(openRdv(rdv.k, rdv.answer)).toEqual({ ok: true, value: invite.code });
    for (const v of rdv.valid) expect(parseShortCode(v.code)).toEqual({ k: rdv.k, relay: v.relay });
    for (const v of rdv.invalid) expect(() => parseShortCode(v.code), v.reason).toThrow();
    const message = load("message.json");
    const bob = load("keys.json").keys[1];
    const me = { ...message.receiver, deviceId: bob.id, keys: deviceKeysFromSecrets(bytes(bob.signSec), bytes(bob.boxSec)) };
    expect(openMessage(message.frame, { roster: message.roster, me, now: message.now })).toEqual({ ok: true, value: message.plaintext });
    for (const t of message.tampers) {
      expect(openMessage(t.frame, { roster: message.roster, me: { ...me, address: t.address }, now: t.now })).toEqual({ ok: false, reason: t.reason });
    }
    const pk = load("prekey.json");
    const bobPk = { ...me, roster: pk.roster };
    const held = (ids: string[]) => (id: string) =>
      ids.includes(id) ? b64u.decode(id === pk.prekeys.bob.prekey.id ? pk.prekeys.bob.secret : pk.prekeys.alice.secret) : undefined;
    expect(verifyPrekey(pk.prekeys.bob.prekey, pk.roster, pk.message.now).ok).toBe(true);
    expect(openMessage(pk.message.frame, { roster: pk.roster, me: { ...bobPk, ...pk.message.receiver, prekey: held([pk.prekeys.bob.prekey.id]) }, now: pk.message.now })).toEqual({
      ok: true,
      value: pk.message.plaintext,
    });
    for (const t of pk.message.tampers) {
      expect(openMessage(t.frame, { roster: pk.roster, me: { ...bobPk, ...pk.message.receiver, prekey: held(t.held) }, now: pk.message.now })).toEqual({ ok: false, reason: t.reason });
    }
    for (const v of pk.invalid_prekeys) expect(verifyPrekey(v.prekey, pk.roster, v.now)).toEqual({ ok: false, reason: v.reason });
    const ping = load("ping.json");
    const aliceKeys = deviceKeysFromSecrets(bytes(alice.signSec), bytes(alice.boxSec));
    const atBob = { ...ping.ping.receiver, deviceId: bob.id, keys: me.keys, prekey: held([pk.prekeys.bob.prekey.id]) };
    const atAlice = { ...ping.pong.receiver, deviceId: alice.id, keys: aliceKeys, prekey: held([pk.prekeys.alice.prekey.id]) };
    expect(openMessage(ping.ping.frame, { roster: ping.roster, me: atBob, now: ping.ping.now })).toEqual({ ok: true, value: ping.ping.plaintext });
    expect(openMessage(ping.pong.frame, { roster: ping.roster, me: atAlice, now: ping.pong.now })).toEqual({ ok: true, value: ping.pong.plaintext });
    expect(ping.pong.plaintext.reply_to).toBe(ping.ping.plaintext.id);
    for (const v of ping.invalid_plaintexts) expect(plaintextSchema.safeParse(v.plaintext).success, v.why).toBe(false);
  });

  it("card.json: a card with every field one with unknown fields or words, one with the longest client and one with work open as given, one without a box does not, the invalid ones are refused, and a client up to 2.3 refuses each", () => {
    const card = load("card.json");
    const pk = load("prekey.json");
    const bob = load("keys.json").keys[1];
    const prekey = (p: string) => (p === pk.prekeys.bob.prekey.id ? b64u.decode(pk.prekeys.bob.secret) : undefined);
    const atBob = { deviceId: bob.id, keys: deviceKeysFromSecrets(bytes(bob.signSec), bytes(bob.boxSec)), prekey };
    const older = z.strictObject(Object.fromEntries(card.older_card_fields.map((f: string) => [f, z.unknown().optional()])));
    for (const which of ["every_field", "unknown_fields", "longest_client", "work", "unknown_words"] as const) {
      const v = card[which];
      expect(openMessage(v.frame, { roster: card.roster, me: { ...v.receiver, ...atBob }, now: v.now, history: true }), which).toEqual({ ok: true, value: { ...v.plaintext, card: v.read } });
      expect(older.safeParse(v.plaintext.card).success, which).toBe(false);
    }
    const { client: _client, ...before } = card.every_field.read;
    expect(older.safeParse(before).success).toBe(true);
    expect(card.every_field.read).toEqual(card.every_field.plaintext.card);
    const own = card.own_device_only;
    expect(openMessage(own.frame, { roster: card.roster, me: { ...own.receiver, ...atBob }, now: own.now, history: true })).toEqual({ ok: false, reason: own.reason });
    expect(verifyPrekey(own.frame.pk, card.roster, own.now).ok).toBe(true);
    expect(card.work.read).toEqual(card.work.plaintext.card);
    expect(card.unknown_words.read).toEqual({ work: { state: "dreaming", why: "tired", since: expect.any(Number) } });
    expect(card.unknown_fields.read).toEqual({ cwd: "billing", client: { name: "cli", version: "9.0.0" } });
    for (const v of card.invalid_plaintexts) expect(plaintextSchema.safeParse(v.plaintext).success, v.why).toBe(false);
  });

  it("pause.json: a pause with every field and a lift open as given, the invalid ones are refused, and an older client drops both", () => {
    const pause = load("pause.json");
    const pk = load("prekey.json");
    const alice = load("keys.json").keys[0];
    const aliceKeys = deviceKeysFromSecrets(bytes(alice.signSec), bytes(alice.boxSec));
    const held = (ids: string[]) => (id: string) => (ids.includes(id) ? b64u.decode(pk.prekeys.alice.secret) : undefined);
    for (const which of ["paused", "lifted"] as const) {
      const v = pause[which];
      const atAlice = { ...v.receiver, deviceId: alice.id, keys: aliceKeys, prekey: held([pk.prekeys.alice.prekey.id]) };
      expect(openMessage(v.frame, { roster: pause.roster, me: atAlice, now: v.now }), which).toEqual({ ok: true, value: v.plaintext });
    }
    expect(pause.paused.plaintext).toMatchObject({ kind: "pause", reply_to: expect.any(String), pause: { state: "paused", rule: "peer", count: 121, limit: 120, minutes: 60, auto: true } });
    // `minutes` is the window the rule counts over (SPEC section 12), never the cool-down: 60 for
    // the per-peer and total rules, 10 for ping-pong.
    const p = pause.paused.plaintext.pause;
    expect(p.minutes).toBe({ peer: 60, total: 60, pingpong: 10 }[p.rule as "peer"]);
    expect(pause.lifted.plaintext.pause).toEqual({ state: "lifted" });
    for (const v of pause.invalid_plaintexts) expect(plaintextSchema.safeParse(v.plaintext).success, v.why).toBe(false);
    // A client before \`pause\`: the same schema without that kind, which refuses both, so the
    // receiving checks drop them as plaintext_malformed (SPEC section 6, step 8).
    const older = olderSchema(pause.older_kinds);
    for (const which of ["paused", "lifted"] as const) {
      expect(older.safeParse(pause[which].plaintext).success, which).toBe(false);
      expect(older.safeParse({ ...pause[which].plaintext, kind: "pong", reply_to: pause.paused.plaintext.reply_to }).success).toBe(false);
    }
  });

  it("permit.json: an ask, its answer and a close open as given, the decision counts for exactly its request, and an older client drops all three", () => {
    const permit = load("permit.json");
    const pk = load("prekey.json");
    const [alice, bob] = load("keys.json").keys;
    const people: Record<string, any> = { alice, bob };
    for (const which of ["ask", "answer", "closed"] as const) {
      const v = permit[which];
      const { device, ...receiver } = v.receiver;
      const me = people[device];
      const prekey = (p: string) => (p === pk.prekeys[device].prekey.id ? b64u.decode(pk.prekeys[device].secret) : undefined);
      expect(openMessage(v.frame, { roster: permit.roster, me: { ...receiver, deviceId: me.id, keys: deviceKeysFromSecrets(bytes(me.signSec), bytes(me.boxSec)), prekey }, now: v.now }), which).toEqual({ ok: true, value: v.plaintext });
    }
    expect(b64u.encode(sha256(bytes(permit.digest_bytes)))).toBe(permit.digest);
    expect(permitDigest(permit.request)).toBe(permit.digest);
    const { id, from, permit: { state: _state, ...call } } = permit.ask.plaintext;
    expect({ mesh: permit.ask.frame.mesh, id, asker: from.device, session: from.session, sid: from.sid, approver: alice.id, ...call }).toEqual(permit.request);
    const alicePub = b64u.decode(alice.signPub);
    expect(permitVerdict(permit.answer.plaintext.permit.decision, permit.request, alicePub, permit.answer.now)).toBe("allow");
    for (const c of permit.refused) expect(permitVerdict(c.decision, c.request, alicePub, c.now), c.why).toBeUndefined();
    for (const v of permit.invalid_plaintexts) expect(plaintextSchema.safeParse(v.plaintext).success, v.why).toBe(false);
    const older = olderSchema(permit.older_kinds);
    for (const which of ["ask", "answer", "closed"] as const) expect(older.safeParse(permit[which].plaintext).success, which).toBe(false);
  });

  it("ci.json: every derivation, both notices open and verify, and each refused token fails for its reason", async () => {
    const ci = load("ci.json");
    const pk = load("prekey.json");
    const r = ci.recipient;
    expect(ciRecipientCode({ relay: r.relay, mesh: r.mesh, sign: r.sign })).toBe(r.code);
    expect(parseCiRecipientCode(r.code)).toEqual({ ok: true, value: { relay: r.relay, mesh: r.mesh, sign: r.sign, device: r.device } });
    const d = ci.derivations;
    expect(githubAudience(r.mesh, r.device, d.otk)).toBe(d.github_audience);
    expect(gitlabAudience(r.mesh, r.device)).toBe(d.gitlab_audience);
    expect(ciRuleTag(d.rule_tag)).toBe(d.rule_tag.tag);
    expect(ciRuleTag(d.pattern_tag)).toBe(d.pattern_tag.tag);
    expect(ciCandidateTags(d.candidate_tags)).toEqual(d.candidate_tags.tags);
    expect(d.candidate_tags.tags).toContain(d.pattern_tag.tag);
    expect(githubCountingKey("https://token.actions.githubusercontent.com", "65", "74")).toBe(d.github_counting_key);
    expect(gitlabCountingKey(r.device)).toBe(d.gitlab_counting_key);
    const jwks = parseJwks(JSON.stringify(ci.issuer.jwks))!;
    const keys = async (_iss: string, kid: string): Promise<Jwk | undefined> => jwks.get(kid);
    const secret = (id: string) => (id === pk.prekeys.bob.prekey.id ? b64u.decode(pk.prekeys.bob.secret) : undefined);
    for (const via of ["github", "gitlab"] as const) {
      const v = ci[via];
      expect(ciSenderId(v.notice.xk)).toBe(v.ci_sender_id);
      const req = ciOpenRequest(v.notice, { mesh: r.mesh, device: r.device, name: "deploys" });
      expect(req.ok).toBe(true);
      const opened = req.ok && checkCiPlaintext(req.value.notice, openBox(undefined, secret, req.value.req));
      expect(opened).toEqual({ ok: true, value: v.plaintext });
      expect((await verifyCiToken(v.plaintext.token, v.notice, keys)).ok, via).toBe(true);
    }
    expect(ci.github.request.token).toBe(ci.github.plaintext.token);
    expect(ci.gitlab.request.token).toBeUndefined();
    for (const t of ci.refused_tokens) expect(await verifyCiToken(t.token, ci.github.notice, keys), t.why).toEqual({ ok: false, reason: t.reason });
  });
});
