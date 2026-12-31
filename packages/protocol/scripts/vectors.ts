// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

/*
 * Deterministic test vectors for wim/1 (SPEC section 16). Every random input comes from a fixed,
 * labelled byte stream, so running this twice gives byte-identical files. Another implementation
 * checks itself by reproducing these values exactly.
 *
 * `buildVectors` returns the file contents; `write-vectors.ts` writes them, and
 * `test/vectors.test.ts` regenerates them in memory and compares with the committed files.
 */
import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 as nobleSha256 } from "@noble/hashes/sha2.js";
import {
  b64u,
  canon,
  canonBytes,
  createGenesisRoster,
  createInvite,
  createJoin,
  createRecoveryKeys,
  deviceIdFromSignPub,
  deviceKeysFromSecrets,
  hash,
  joinProof,
  makeDeviceRecord,
  nextRoster,
  openBlob,
  openMessage,
  parseInvite,
  permitDecisionBody,
  permitDigest,
  permitVerdict,
  parseJson,
  parseRecoveryCode,
  recoveryCode,
  sasFor,
  sealBlob,
  sealMessage,
  sha256,
  signObject,
  utf8,
  verifyNextRoster,
  verifyObject,
  verifyRecoveryChain,
  createPrekey,
  formatShortCode,
  newShortKey,
  openRdv,
  parseShortCode,
  rdvId,
  rdvKey,
  sealRdv,
  SHORT_CODE_RELAY,
  prekeyId,
  verifyPrekey,
  plaintextSchema,
  type DeviceKeys,
  type Card,
  type PauseInfo,
  type PermitDecision,
  type PermitInfo,
  type PermitRequest,
  type Prekey,
  type Roster,
  type SendFrame,
  type SignType,
} from "../src/index.ts";
import { hpkeSealAuth } from "../src/hpke.ts";
import { withRandomSource } from "../src/ids.ts";
import { openBox } from "../src/keyring.ts";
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
  sealCiNotice,
  verifyCiPrekey,
} from "../src/ci.ts";
import { GITHUB_ISSUER, GITLAB_ISSUER } from "../src/jwt.ts";
import { FIXTURE_JWKS, FIXTURE_KID, fixtureSigned, githubClaims, gitlabClaims, mintToken } from "./ci-issuer.ts";

const T = 1760000000000;

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function check(condition: boolean, what: string): void {
  if (!condition) throw new Error(`vectors: ${what}`);
}

/** A fixed byte stream: SHA-256(label || counter) blocks, concatenated. */
function stream(label: string): (n: number) => Uint8Array {
  let counter = 0;
  let buffer = new Uint8Array(0);
  return (n) => {
    while (buffer.length < n) {
      const block = sha256(utf8(`${label} ${counter++}`));
      const next = new Uint8Array(buffer.length + block.length);
      next.set(buffer);
      next.set(block, buffer.length);
      buffer = next;
    }
    const out = buffer.slice(0, n);
    buffer = buffer.slice(n);
    return out;
  };
}

function fixedKeys(name: string): DeviceKeys {
  return deviceKeysFromSecrets(sha256(utf8(`wim vectors ${name} sign`)), sha256(utf8(`wim vectors ${name} box`)));
}

const MESH = b64u.encode(sha256(utf8("wim vectors mesh")).subarray(0, 16));
const alice = fixedKeys("alice");
const bob = fixedKeys("bob");
const carol = fixedKeys("carol");
const dave = fixedKeys("dave");
const id = (k: DeviceKeys) => deviceIdFromSignPub(k.signPub);

/**
 * Pretty JSON with a trailing newline, in ASCII only: everything from DEL up is written as a JSON
 * escape, so no invisible or non-ASCII character lands in a committed file. Parsing gives the same
 * values either way.
 */
function json(value: unknown): string {
  const text = JSON.stringify(value, null, 2).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
  return `${text}\n`;
}

function canonVectors() {
  const valid: Array<[string, string]> = [
    ['{"b":1,"a":2}', ""],
    ['{"\\ue000":1,"\\ud83d\\ude00":2,"a":3,"A":4,"_":5,"1":6}', ""],
    ['"\\u0001\\b\\f\\n\\r\\t\\"\\\\/\\u007f\\u00e9\\u4e2d"', ""],
    ["[-0,0,1,-9007199254740991,9007199254740991]", ""],
    ['{"z":{"y":[3,{"b":null,"a":true}]},"a":"x","e":false}', ""],
    ['{ "a" : [ 1 , 2 ] ,\n "b" : { } , "c" : [ ] }', ""],
    ['"caf\\u0065\\u0301 vs caf\\u00e9"', ""],
  ];
  const out = valid.map(([input]) => {
    const parsed = parseJson(input);
    check(parsed.ok, `canon input parses: ${input}`);
    return { json: input, canon: canon((parsed as { value: unknown }).value) };
  });
  const invalid: Array<{ json: string; reason: string }> = [
    { json: "1.5", reason: "not an integer" },
    { json: "9007199254740992", reason: "outside the safe integer range" },
    { json: "-9007199254740992", reason: "outside the safe integer range" },
    { json: '{"a":0.1}', reason: "not an integer" },
    { json: '"\\ud800"', reason: "unpaired surrogate" },
    { json: '["a\\udc00b"]', reason: "unpaired surrogate" },
    { json: '{"a":1,"a":2}', reason: "duplicate key (refused by the JSON parser)" },
    { json: '{"a":1,"\\u0061":2}', reason: "duplicate key after unescaping (refused by the JSON parser)" },
    { json: "[".repeat(65) + "]".repeat(65), reason: "nesting deeper than 64" },
  ];
  for (const v of invalid) {
    const parsed = parseJson(v.json);
    let refused = !parsed.ok;
    if (parsed.ok) {
      try {
        canon(parsed.value);
      } catch {
        refused = true;
      }
    }
    check(refused, `canon refuses ${v.json.slice(0, 20)}`);
  }
  return {
    description: "Each valid `json` text, parsed (refusing duplicate keys), encodes to `canon`. Each invalid one is refused.",
    valid: out,
    invalid,
    not_representable_in_json: [
      "NaN and the infinities",
      "undefined inside an array, and sparse arrays",
      "bigint, functions and symbols",
      "objects that are not plain (dates, maps, typed arrays, class instances) or have symbol keys",
      "cyclic values",
    ],
  };
}

function b64uVectors() {
  const inputs = ["", "66", "666f", "666f6f", "666f6f62", "666f6f6261", "666f6f626172", "fbff", "00", "ffffffff"];
  const valid = inputs.map((h) => {
    const bytes = new Uint8Array((h.match(/../g) ?? []).map((x) => parseInt(x, 16)));
    return { hex: h, b64u: b64u.encode(bytes) };
  });
  const invalid = [
    { b64u: "Z", reason: "impossible length" },
    { b64u: "Zg==", reason: "padding" },
    { b64u: "Zm+v", reason: "standard alphabet character" },
    { b64u: "Zm/v", reason: "standard alphabet character" },
    { b64u: "Zh", reason: "non-zero trailing bits" },
    { b64u: "Zm9", reason: "non-zero trailing bits" },
    { b64u: " Zg", reason: "whitespace" },
    { b64u: "Zg\n", reason: "whitespace" },
  ];
  for (const v of invalid) {
    let refused = false;
    try {
      b64u.decode(v.b64u);
    } catch {
      refused = true;
    }
    check(refused, `b64u refuses ${JSON.stringify(v.b64u)}`);
  }
  return { description: "base64url without padding; decoders accept only the canonical form.", valid, invalid };
}

function keysVectors() {
  return {
    description: "Ed25519 seed and X25519 secret to public keys and device id (b64u(SHA-256(signPub)), first 22 characters).",
    keys: Object.entries({ alice, bob, carol, dave }).map(([name, k]) => ({
      name,
      signSec: hex(k.signSec),
      boxSec: hex(k.boxSec),
      signPub: b64u.encode(k.signPub),
      boxPub: b64u.encode(k.boxPub),
      id: id(k),
    })),
  };
}

function signVectors() {
  const objects: Record<SignType, Record<string, unknown>> = {
    roster: { mesh: MESH, seq: 1, prev: null, devices: [], revoked: [], by: id(alice), at: T },
    send: { t: "send", id: "01K70000000000000000005E0D", seq: 1, at: T },
    auth: { t: "auth", v: 1, relay: "wss://relay.example", at: T },
    join: { t: "join", mesh: MESH, invite: "AAAAAAAAAAAAAAAAAAAAAA" },
    prekey: { mesh: MESH, device: id(alice), id: "AAAAAAAAAAAAAAAAAAAAAA", at: T, until: T + 2 * 86400000 },
    ci: { t: "ci.send", mesh: MESH, id: "01K70000000000000000000C10", via: "github", at: T },
    permit: { v: 1, mesh: MESH, id: "01K700000000000000000006P1", digest: hash({}), verdict: "allow", at: T },
  };
  const cases = (Object.keys(objects) as SignType[]).map((type) => {
    const signed = signObject(type, objects[type]!, alice.signSec);
    const bytes = new Uint8Array([...utf8(`wim/1 ${type}\n`), ...canonBytes(objects[type])]);
    check(ed25519.verify(b64u.decode(signed.sig), bytes, alice.signPub), `sign ${type}`);
    return { type, signer: "alice", object: objects[type], signed_bytes_utf8: new TextDecoder().decode(bytes), sig: signed.sig };
  });
  const send = signObject("send", objects.send, alice.signSec);
  const tampered = [
    { type: "send", object: { ...objects.send, seq: 2 }, sig: send.sig, why: "object changed after signing" },
    { type: "auth", object: objects.send, sig: send.sig, why: "signature of another type" },
    { type: "send", object: objects.send, sig: signObject("send", objects.send, bob.signSec).sig, why: "signed by bob, checked against alice" },
  ];
  for (const t of tampered) check(!verifyObject(t.type as SignType, { ...t.object, sig: t.sig }, alice.signPub), `tamper ${t.why}`);
  return {
    description: "Ed25519 over UTF-8('wim/1 ' + type + '\\n') followed by canon(object without sig). Every tampered case must fail against alice's key.",
    cases,
    tampered: tampered.map((t) => ({ ...t, valid: false })),
  };
}

function boxVectors() {
  const header = {
    t: "send",
    mesh: MESH,
    id: "01K70000000000000000000B01",
    from: { device: id(alice), session: "writer", sid: "01K700000000000000000005D1" },
    to: ["reviewer@bob"],
    seq: 1,
    at: T,
    roster: { seq: 1, hash: b64u.encode(sha256(utf8("wim vectors roster ref"))) },
  };
  const plaintext = canon({ v: 1, kind: "msg", id: header.id, from: header.from, to: header.to, at: T, roster: header.roster, text: "hello" });
  const nonce = sha256(utf8("wim vectors box nonce")).subarray(0, 24);
  const shared = x25519.getSharedSecret(alice.boxSec, bob.boxPub);
  const key = hkdf(nobleSha256, shared, utf8(MESH), utf8(`wim/1 box ${id(alice)} ${id(bob)}`), 32);
  const aad = sha256(canonBytes(header));
  const ciphertext = xchacha20poly1305(key, nonce, aad).encrypt(utf8(plaintext));
  return {
    description: "One box: X25519(alice box secret, bob box public), HKDF-SHA256(salt = mesh id, info = 'wim/1 box ' + sender id + ' ' + recipient id), XChaCha20-Poly1305 with AAD = SHA-256(canon(header)).",
    sender: "alice",
    recipient: "bob",
    mesh: MESH,
    header,
    nonce: b64u.encode(nonce),
    shared_secret: b64u.encode(shared),
    box_key: b64u.encode(key),
    aad: b64u.encode(aad),
    plaintext,
    ciphertext: b64u.encode(ciphertext),
  };
}

function rosterVectors() {
  return withRandomSource(stream("wim vectors roster"), () => {
    const recoveryKeys = createRecoveryKeys(MESH, { now: T });
    const genesis = createGenesisRoster({ name: "alice", keys: alice, now: T, meshId: MESH, recovery: recoveryKeys.record });
    const recovery = { record: recoveryKeys.record, code: recoveryCode(recoveryKeys.keys, { mesh: MESH, genesis: hash(genesis) }) };
    const r2 = nextRoster(genesis, { add: [makeDeviceRecord("bob", bob, "member", T + 1)] }, { keys: alice }, T + 1);
    const r3 = nextRoster(r2, { promote: [id(bob)] }, { keys: alice }, T + 2);
    const r4 = nextRoster(r3, { add: [makeDeviceRecord("carol", carol, "member", T + 3)], revoke: [id(alice)] }, { keys: bob }, T + 3);
    const r5 = nextRoster(r4, { add: [makeDeviceRecord("dave", dave, "admin", T + 4)] }, { keys: parseRecoveryCode(recovery.code, MESH) }, T + 4);
    const chain: Roster[] = [genesis, r2, r3, r4, r5];
    check(verifyRecoveryChain(recovery.code, chain.slice(0, 4)).ok, "recovery chain");
    for (let i = 1; i < chain.length; i++) check(verifyNextRoster(chain[i - 1]!, chain[i]).ok, `roster step ${i}`);

    const resign = (r: Record<string, unknown>, k: DeviceKeys) => signObject("roster", r, k.signSec);
    const base = { ...r3, seq: r3.seq + 1, prev: hash(r3), by: id(bob), at: T + 9 };
    const invalid = [
      { prev: 3, roster: resign({ ...base, seq: 5 }, bob), reason: "roster_wrong_seq" },
      { prev: 3, roster: resign({ ...base, prev: hash(r2) }, bob), reason: "roster_wrong_prev" },
      { prev: 3, roster: resign({ ...base, by: id(carol) }, carol), reason: "roster_signer_not_admin" },
      { prev: 3, roster: { ...resign(base, bob), at: T + 10 }, reason: "roster_bad_signature" },
      {
        prev: 3,
        roster: resign({ ...base, devices: r3.devices.map((d) => (d.id === id(alice) ? { ...d, role: "member" } : d)) }, bob),
        reason: "roster_device_changed",
      },
      { prev: 4, roster: resign({ ...r4, seq: 5, prev: hash(r4), revoked: [], at: T + 9 }, bob), reason: "roster_revocation_undone" },
      {
        prev: 3,
        roster: resign({ ...base, devices: r3.devices.filter((d) => d.id !== id(alice)) }, bob),
        reason: "roster_device_dropped",
      },
    ];
    for (const v of invalid) {
      const result = verifyNextRoster(chain[v.prev - 1]!, v.roster);
      check(!result.ok && result.reason === v.reason, `roster invalid ${v.reason}: got ${JSON.stringify(result).slice(0, 80)}`);
    }
    return {
      description: "A chain: genesis (alice plus a recovery record), add bob, promote bob, bob adds carol and revokes alice, the recovery identity adds dave as admin. Each invalid successor is checked against roster `prev` (a seq in the chain) and must fail with `reason`.",
      recovery: { code: recovery.code, record: recovery.record },
      chain: chain.map((r) => ({ roster: r, hash: hash(r) })),
      invalid,
    };
  });
}

function inviteVectors() {
  return withRandomSource(stream("wim vectors invite"), () => {
    const pin = { seq: 1, hash: b64u.encode(sha256(utf8("wim vectors roster ref"))) };
    const tls = b64u.encode(sha256(utf8("wim vectors spki")));
    const invite = createInvite({ relay: "wss://relay.example", mesh: MESH, pin, exp: T + 3600000, now: T, tls });
    const code = parseInvite(invite.code);
    const helloNonce = b64u.encode(sha256(utf8("wim vectors hello nonce")));
    const join = createJoin(code, "carol", carol, helloNonce);
    check(join.proof === joinProof(invite.secret, join.device), "join proof");
    return {
      description: "An invite code with a TLS pin, its id, and carol's join on a connection whose hello nonce is join.nonce: proof = HMAC-SHA256(secret, canon(device)), sig of type join over { t, mesh, invite, device, nonce }, and the short authentication string.",
      secret: b64u.encode(invite.secret),
      code: invite.code,
      decoded: { relay: code.relay, mesh: code.mesh, pin: code.pin, exp: code.exp, tls: code.tls },
      invite_id: invite.inviteId,
      join,
      sas: sasFor(join.device),
    };
  });
}

function rdvVectors() {
  // The full code is invite.json's; its own random stream is restarted so the code is the same.
  const full = inviteVectors().code;
  return withRandomSource(stream("wim vectors rdv"), () => {
    const k = newShortKey();
    const box = sealRdv(k, full);
    const nonce = b64u.decode(box.n);
    const code = formatShortCode(k, "wss://relay.example");
    check(parseShortCode(code).k === k, "short code reads back");
    check(openRdv(k, { v: 1, exp: T + 3600000, ...box }).ok, "rdv box opens");
    const valid = [
      { code: formatShortCode(k, SHORT_CODE_RELAY), relay: SHORT_CODE_RELAY },
      { code, relay: "wss://relay.example" },
      { code: `${code.toLowerCase().replace(/-/g, " ").replace("wim2 ", "wim2-")}`, relay: "wss://relay.example" },
      { code: formatShortCode(k, "ws://127.0.0.1:8787"), relay: "ws://127.0.0.1:8787" },
    ];
    for (const v of valid) check(parseShortCode(v.code).relay === v.relay && parseShortCode(v.code).k === k, `short code ${v.code}`);
    const body = code.slice("wim2-".length, code.indexOf("@"));
    const invalid = [
      { code: full, reason: "not a short code: no wim2- prefix" },
      { code: `wim2-${body.slice(0, -5)}`, reason: "fewer than 24 characters" },
      { code: `wim2-${body.replace(/^./, (c) => (c === "0" ? "1" : "0"))}`, reason: "the check does not match (one character changed)" },
      { code: `wim2-${body}U`, reason: "U is not in the alphabet" },
      { code: `wim2-${body}@ws://relay.example`, reason: "ws:// to a host that is not loopback" },
    ];
    for (const v of invalid) {
      let refused = false;
      try {
        parseShortCode(v.code);
      } catch {
        refused = true;
      }
      check(refused, `short code refused: ${v.reason}`);
    }
    return {
      description:
        "A short invite code (SPEC section 5) for invite.json's full code. k is 100 bits as 20 Crockford base32 characters; the code is wim2- and k with its 4-character check (the first 20 bits of SHA-256(UTF-8('wim/1 short code ' + k))) in six groups of four, then @ and the relay without wss:// unless it is the hosted relay. rdv = first 22 characters of b64u(SHA-256(UTF-8('wim/1 rdv id ' + k))); key = HKDF-SHA256(UTF-8(k), empty salt, info 'wim/1 rdv key', 32 bytes); the box is XChaCha20-Poly1305(key, nonce, AAD = UTF-8('wim/1 rdv ' + rdv)) over UTF-8 of the full code. Each valid code reads back as k and its relay; each invalid one MUST be refused.",
      k,
      check: code.slice(-4 - "@relay.example".length, -"@relay.example".length),
      code,
      rdv: rdvId(k),
      key_hex: hex(rdvKey(k)),
      aad: `wim/1 rdv ${box.rdv}`,
      nonce_hex: hex(nonce),
      plaintext: full,
      c: box.c,
      answer: { v: 1, rdv: box.rdv, exp: T + 3600000, n: box.n, c: box.c },
      valid,
      invalid,
    };
  });
}

function messageVectors() {
  return withRandomSource(stream("wim vectors message"), () => {
    const genesis = createGenesisRoster({ name: "alice", keys: alice, now: T, meshId: MESH });
    const roster = nextRoster(genesis, { add: [makeDeviceRecord("bob", bob, "member", T)] }, { keys: alice }, T);
    const frame = sealMessage({
      roster,
      sender: { deviceId: id(alice), keys: alice },
      session: "writer",
      sid: "01K700000000000000000005D1",
      to: ["reviewer@bob"],
      seq: 1,
      at: T,
      id: "01K700000000000000000005G1",
      text: "please review the diff",
      recipients: [id(bob)],
    });
    const me = { deviceId: id(bob), keys: bob, address: "reviewer@bob", sid: "01K700000000000000000005D2" };
    const opened = openMessage(frame, { roster, me, now: T });
    check(opened.ok, "message opens");
    const resigned = (f: Record<string, unknown>) => signObject("send", f, alice.signSec) as SendFrame;
    const box = frame.boxes[id(bob)]!;
    const flipped = b64u.decode(box.c);
    flipped[0]! ^= 1;
    const tampers: Array<{ why: string; frame: unknown; reason: string; now?: number; address?: string }> = [
      { why: "header changed", frame: { ...frame, seq: 2 }, reason: "bad_signature" },
      { why: "header changed and re-signed", frame: resigned({ ...frame, seq: 2 }), reason: "decrypt_failed" },
      { why: "ciphertext altered and re-signed", frame: resigned({ ...frame, boxes: { [id(bob)]: { ...box, c: b64u.encode(flipped) } } }), reason: "decrypt_failed" },
      { why: "signed by bob", frame: signObject("send", frame, bob.signSec), reason: "bad_signature" },
      { why: "another mesh", frame: { ...frame, mesh: b64u.encode(new Uint8Array(16)) }, reason: "wrong_mesh" },
      { why: "not addressed to this session", frame, reason: "not_addressed", address: "other@bob" },
      { why: "too old", frame, reason: "too_old", now: T + 47 * 3600000 + 1 },
      { why: "too new", frame, reason: "too_new", now: T - 600001 },
    ];
    for (const v of tampers) {
      const result = openMessage(v.frame, { roster, me: { ...me, address: v.address ?? me.address }, now: v.now ?? T });
      check(!result.ok && result.reason === v.reason, `message tamper ${v.why}`);
    }
    return {
      description: "alice seals a scheme 1 (v0.1, static-static) message to reviewer@bob, as receivers still accept during the migration window (SPEC section 6b). Bob's session (address reviewer@bob, clock `now`) opens it to `plaintext`. Each tamper case must fail with `reason`, given the same roster and the `now` and `address` shown (or the defaults).",
      roster,
      receiver: { device: "bob", address: me.address, sid: me.sid },
      now: T,
      frame,
      plaintext: (opened as { value: unknown }).value,
      tampers: tampers.map((v) => ({ why: v.why, now: v.now ?? T, address: v.address ?? me.address, reason: v.reason, frame: v.frame })),
    };
  });
}

const HOUR = 3600000;

/** Alice's and bob's prekeys for the vectors: made an hour before T, from a fixed stream. */
function vectorPrekeys(): { alice: { prekey: Prekey; secret: Uint8Array }; bob: { prekey: Prekey; secret: Uint8Array } } {
  return withRandomSource(stream("wim vectors prekey"), () => ({
    alice: createPrekey({ mesh: MESH, deviceId: id(alice), signSec: alice.signSec, at: T - HOUR }),
    bob: createPrekey({ mesh: MESH, deviceId: id(bob), signSec: bob.signSec, at: T - HOUR }),
  }));
}

function prekeyVectors() {
  const pks = vectorPrekeys();
  const genesis = createGenesisRoster({ name: "alice", keys: alice, now: T, meshId: MESH });
  const roster = nextRoster(genesis, { add: [makeDeviceRecord("bob", bob, "member", T)] }, { keys: alice }, T);
  check(verifyPrekey(pks.bob.prekey, roster, T).ok, "bob's prekey verifies");

  // One box by hand, with every intermediate value.
  const header = {
    t: "send",
    mesh: MESH,
    id: "01K70000000000000000000B02",
    from: { device: id(alice), session: "writer", sid: "01K700000000000000000005D1" },
    to: ["reviewer@bob"],
    seq: 1,
    at: T,
    roster: { seq: 2, hash: hash(roster) },
  };
  const plaintext = canon({ v: 1, kind: "msg", id: header.id, from: header.from, to: header.to, at: T, roster: header.roster, text: "hello" });
  const info = `wim/1 box2 ${MESH} ${id(alice)} ${id(bob)} ${pks.bob.prekey.id}`;
  const aad = sha256(canonBytes(header));
  const ephemeral = sha256(utf8("wim vectors box2 ephemeral"));
  const trace = hpkeSealAuth({ pkR: b64u.decode(pks.bob.prekey.pub), skS: alice.boxSec, info: utf8(info), aad, plaintext: utf8(plaintext), ephemeral });

  // A whole frame, as sealMessage makes it.
  const message = withRandomSource(stream("wim vectors message2"), () => {
    const frame = sealMessage({
      roster,
      sender: { deviceId: id(alice), keys: alice },
      session: "writer",
      sid: "01K700000000000000000005D1",
      to: ["reviewer@bob"],
      seq: 1,
      at: T,
      id: "01K700000000000000000005G2",
      text: "please review the diff",
      recipients: [id(bob)],
      prekeys: { [id(bob)]: pks.bob.prekey },
      prekey: pks.alice.prekey,
    });
    const me = { deviceId: id(bob), keys: bob, address: "reviewer@bob", sid: "01K700000000000000000005D2" };
    const lookup = (pid: string) => (pid === pks.bob.prekey.id ? pks.bob.secret : undefined);
    const opened = openMessage(frame, { roster, me: { ...me, prekey: lookup }, now: T });
    check(opened.ok, "message2 opens");
    const box = frame.boxes[id(bob)] as { s: 2; p: string; e: string; c: string };
    const resigned = (f: Record<string, unknown>) => signObject("send", f, alice.signSec) as SendFrame;
    const otherE = b64u.encode(x25519.getPublicKey(sha256(utf8("wim vectors other ephemeral"))));
    const tampers: Array<{ why: string; frame: unknown; reason: string; held: string[]; legacy?: boolean }> = [
      { why: "bob no longer holds the prekey secret (deleted 72 hours after until)", frame, reason: "key_expired", held: [] },
      { why: "ephemeral key replaced and re-signed", frame: resigned({ ...frame, boxes: { [id(bob)]: { ...box, e: otherE } } }), reason: "decrypt_failed", held: [pks.bob.prekey.id] },
      { why: "header changed and re-signed", frame: resigned({ ...frame, seq: 2 }), reason: "decrypt_failed", held: [pks.bob.prekey.id] },
      { why: "box names another prekey bob holds", frame: resigned({ ...frame, boxes: { [id(bob)]: { ...box, p: pks.alice.prekey.id } } }), reason: "decrypt_failed", held: [pks.bob.prekey.id, pks.alice.prekey.id] },
      { why: "re-signed by bob, who is not the sender", frame: signObject("send", frame, bob.signSec), reason: "bad_signature", held: [pks.bob.prekey.id] },
    ];
    for (const v of tampers) {
      const held = (pid: string) => (v.held.includes(pid) ? (pid === pks.bob.prekey.id ? pks.bob.secret : pks.alice.secret) : undefined);
      const result = openMessage(v.frame, { roster, me: { ...me, prekey: held }, now: T });
      check(!result.ok && result.reason === v.reason, `message2 tamper ${v.why}`);
    }
    return { frame, me, plaintext: (opened as { value: unknown }).value, tampers };
  });

  const forged = signObject("prekey", { ...pks.bob.prekey, pub: pks.alice.prekey.pub, id: pks.alice.prekey.id }, alice.signSec);
  const invalid: Array<{ why: string; prekey: unknown; now: number; reason: string }> = [
    { why: "signed by alice, published as bob's", prekey: forged, now: T, reason: "bad_signature" },
    { why: "id not derived from pub", prekey: { ...pks.bob.prekey, id: pks.alice.prekey.id }, now: T, reason: "bad_id" },
    { why: "replayed into another mesh", prekey: { ...pks.bob.prekey, mesh: b64u.encode(new Uint8Array(16)) }, now: T, reason: "wrong_mesh" },
    { why: "validity longer than 48 hours", prekey: signObject("prekey", { ...pks.bob.prekey, until: pks.bob.prekey.at + 48 * HOUR + 1 }, bob.signSec), now: T, reason: "bad_window" },
    { why: "expired: fewer than 10 minutes before until", prekey: pks.bob.prekey, now: pks.bob.prekey.until - 10 * 60000, reason: "expired" },
    { why: "made more than 10 minutes in the future", prekey: pks.bob.prekey, now: pks.bob.prekey.at - 10 * 60000 - 1, reason: "not_yet" },
  ];
  for (const v of invalid) {
    const r = verifyPrekey(v.prekey, roster, v.now);
    check(!r.ok && r.reason === v.reason, `prekey invalid ${v.why}`);
  }

  return {
    description:
      "Scheme 2 boxes (SPEC section 6b). `prekeys` are alice's and bob's signed prekeys (type prekey, signed by each device's own sign key) with their secrets. `box` is one box by hand: RFC 9180 HPKE mode_auth, DHKEM(X25519, HKDF-SHA256), HKDF-SHA256, ChaCha20-Poly1305, to bob's prekey, authenticated by alice's roster box key, with a fixed ephemeral secret, info as given and AAD = SHA-256(canon(header)). `message` is a whole frame from sealMessage carrying alice's prekey as `pk`; bob opens it to `plaintext` while he holds his prekey secret, and each tamper must fail with `reason` when he holds only the prekey ids listed in `held`. Each `invalid_prekeys` entry must fail verifyPrekey at `now` with `reason`.",
    roster,
    prekeys: {
      alice: { prekey: pks.alice.prekey, secret: b64u.encode(pks.alice.secret), id_rule: "b64u(SHA-256(pub)) cut to 22", id: prekeyId(b64u.decode(pks.alice.prekey.pub)) },
      bob: { prekey: pks.bob.prekey, secret: b64u.encode(pks.bob.secret), id_rule: "b64u(SHA-256(pub)) cut to 22", id: prekeyId(b64u.decode(pks.bob.prekey.pub)) },
    },
    box: {
      sender: "alice",
      recipient: "bob",
      header,
      info,
      aad: b64u.encode(aad),
      ephemeral_secret: b64u.encode(ephemeral),
      enc: b64u.encode(trace.enc),
      shared_secret: b64u.encode(trace.sharedSecret),
      key: b64u.encode(trace.key),
      base_nonce: b64u.encode(trace.nonce),
      plaintext,
      ciphertext: b64u.encode(trace.ciphertext),
      box: { s: 2, p: pks.bob.prekey.id, e: b64u.encode(trace.enc), c: b64u.encode(trace.ciphertext) },
    },
    message: {
      receiver: { device: "bob", address: message.me.address, sid: message.me.sid },
      now: T,
      frame: message.frame,
      plaintext: message.plaintext,
      tampers: message.tampers.map((v) => ({ why: v.why, held: v.held, reason: v.reason, frame: v.frame })),
    },
    invalid_prekeys: invalid,
  };
}

function pingVectors() {
  const pks = vectorPrekeys();
  const genesis = createGenesisRoster({ name: "alice", keys: alice, now: T, meshId: MESH });
  const roster = nextRoster(genesis, { add: [makeDeviceRecord("bob", bob, "member", T)] }, { keys: alice }, T);
  const writer = { session: "writer", sid: "01K700000000000000000005D1" };
  const reviewer = { session: "reviewer", sid: "01K700000000000000000005D2" };
  return withRandomSource(stream("wim vectors ping"), () => {
    // alice's writer pings reviewer@bob; bob's client answers with a pong, sealed back to alice.
    const ping = sealMessage({
      roster,
      sender: { deviceId: id(alice), keys: alice },
      ...writer,
      to: ["reviewer@bob"],
      seq: 2,
      at: T,
      id: "01K700000000000000000005P1",
      kind: "ping",
      recipients: [id(bob)],
      prekeys: { [id(bob)]: pks.bob.prekey },
      prekey: pks.alice.prekey,
    });
    const pong = sealMessage({
      roster,
      sender: { deviceId: id(bob), keys: bob },
      ...reviewer,
      to: ["writer@alice"],
      seq: 1,
      at: T + 40,
      id: "01K700000000000000000005P2",
      kind: "pong",
      reply_to: ping.id,
      recipients: [id(alice)],
      prekeys: { [id(alice)]: pks.alice.prekey },
      prekey: pks.bob.prekey,
    });
    const atBob = { deviceId: id(bob), keys: bob, address: "reviewer@bob", sid: reviewer.sid, prekey: (p: string) => (p === pks.bob.prekey.id ? pks.bob.secret : undefined) };
    const atAlice = { deviceId: id(alice), keys: alice, address: "writer@alice", sid: writer.sid, prekey: (p: string) => (p === pks.alice.prekey.id ? pks.alice.secret : undefined) };
    const pingOpened = openMessage(ping, { roster, me: atBob, now: T + 20 });
    const pongOpened = openMessage(pong, { roster, me: atAlice, now: T + 60 });
    check(pingOpened.ok && pongOpened.ok, "ping and pong open");
    const base = { v: 1, id: ping.id, from: { device: id(alice), ...writer }, to: ["reviewer@bob"], at: T, roster: { seq: 2, hash: hash(roster) } };
    const invalid = [
      { why: "a ping with text", plaintext: { ...base, kind: "ping", text: "hello" } },
      { why: "a ping to *", plaintext: { ...base, kind: "ping", to: ["*"] } },
      { why: "a ping to a room", plaintext: { ...base, kind: "ping", to: ["#ops"] } },
      { why: "a ping marked relayed", plaintext: { ...base, kind: "ping", relayed: true } },
      { why: "a pong without reply_to", plaintext: { ...base, kind: "pong" } },
      { why: "a pong to two sessions", plaintext: { ...base, kind: "pong", reply_to: ping.id, to: ["reviewer@bob", "other@bob"] } },
      { why: "a pong marked derived", plaintext: { ...base, kind: "pong", reply_to: ping.id, derived: true } },
    ];
    for (const v of invalid) check(!plaintextSchema.safeParse(v.plaintext).success, `ping invalid ${v.why}`);
    return {
      description:
        "Ping and pong (SPEC section 12), with the roster and prekeys of prekey.json. alice's writer session sends a `ping` to reviewer@bob, sealed to bob's prekey; bob opens it at `now` to `plaintext`, and his client answers itself with a `pong` to writer@alice, sealed to alice's prekey, whose `reply_to` is the ping's id; alice opens it at its `now`. Neither carries text. Each `invalid_plaintexts` entry MUST be refused by the plaintext schema (reason `plaintext_malformed` when it arrives sealed).",
      roster,
      ping: { receiver: { device: "bob", address: atBob.address, sid: atBob.sid }, now: T + 20, frame: ping, plaintext: (pingOpened as { value: unknown }).value },
      pong: { receiver: { device: "alice", address: atAlice.address, sid: atAlice.sid }, now: T + 60, frame: pong, plaintext: (pongOpened as { value: unknown }).value },
      invalid_plaintexts: invalid,
    };
  });
}

function pauseVectors() {
  const pks = vectorPrekeys();
  const genesis = createGenesisRoster({ name: "alice", keys: alice, now: T, meshId: MESH });
  const roster = nextRoster(genesis, { add: [makeDeviceRecord("bob", bob, "member", T)] }, { keys: alice }, T);
  const writer = { session: "writer", sid: "01K700000000000000000005D1" };
  const reviewer = { session: "reviewer", sid: "01K700000000000000000005D2" };
  const held = "01K700000000000000000006H1";
  // The per-peer rule counts over 60 minutes (ping-pong over 10); the 10-minute cool-down is `until`.
  const paused = { state: "paused" as const, rule: "peer" as const, count: 121, limit: 120, minutes: 60, until: T + 40 + 600_000, auto: true };
  return withRandomSource(stream("wim vectors pause"), () => {
    // bob's breaker paused alice: his reviewer session tells writer@alice, whose message `held` it
    // holds, and later that the person lifted the pause. Each is sealed to alice's prekey.
    const seal = (msgId: string, at: number, seq: number, pause: PauseInfo, replyTo?: string) =>
      sealMessage({
        roster,
        sender: { deviceId: id(bob), keys: bob },
        ...reviewer,
        to: ["writer@alice"],
        seq,
        at,
        id: msgId,
        kind: "pause",
        pause,
        ...(replyTo === undefined ? {} : { reply_to: replyTo }),
        recipients: [id(alice)],
        prekeys: { [id(alice)]: pks.alice.prekey },
        prekey: pks.bob.prekey,
      });
    const pausedFrame = seal("01K700000000000000000006Q1", T + 40, 1, paused, held);
    const liftedFrame = seal("01K700000000000000000006Q2", T + 80, 2, { state: "lifted" });
    const atAlice = { deviceId: id(alice), keys: alice, address: "writer@alice", sid: writer.sid, prekey: (p: string) => (p === pks.alice.prekey.id ? pks.alice.secret : undefined) };
    const pausedOpened = openMessage(pausedFrame, { roster, me: atAlice, now: T + 60 });
    const liftedOpened = openMessage(liftedFrame, { roster, me: atAlice, now: T + 100 });
    check(pausedOpened.ok && liftedOpened.ok, "pause and lifted open");
    const base = { v: 1, id: pausedFrame.id, from: { device: id(bob), ...reviewer }, to: ["writer@alice"], at: T + 40, roster: { seq: 2, hash: hash(roster) }, kind: "pause" };
    const invalid = [
      { why: "a pause with text", plaintext: { ...base, pause: paused, text: "hello" } },
      { why: "a pause marked relayed", plaintext: { ...base, pause: paused, relayed: true } },
      { why: "a pause marked derived", plaintext: { ...base, pause: paused, derived: true } },
      { why: "a pause to *", plaintext: { ...base, pause: paused, to: ["*"] } },
      { why: "a pause to a room", plaintext: { ...base, pause: paused, to: ["#ops"] } },
      { why: "a pause to two sessions", plaintext: { ...base, pause: paused, to: ["writer@alice", "other@alice"] } },
      { why: "a pause without its pause field", plaintext: { ...base } },
      { why: "a pause that ends at its own at", plaintext: { ...base, pause: { ...paused, until: T + 40 } } },
      { why: "a pause that ends more than an hour after its at", plaintext: { ...base, pause: { ...paused, until: T + 40 + 3_600_001 } } },
      { why: "an unknown rule", plaintext: { ...base, pause: { ...paused, rule: "budget" } } },
      { why: "a count of 0", plaintext: { ...base, pause: { ...paused, count: 0 } } },
      { why: "a limit that is not a whole number", plaintext: { ...base, pause: { ...paused, limit: 1.5 } } },
      { why: "a window over 60 minutes", plaintext: { ...base, pause: { ...paused, minutes: 61 } } },
      { why: "auto that is not a boolean", plaintext: { ...base, pause: { ...paused, auto: "yes" } } },
      { why: "a field paused does not have", plaintext: { ...base, pause: { ...paused, reason: "loop" } } },
      { why: "a lifted with an until", plaintext: { ...base, pause: { state: "lifted", until: T + 100 } } },
      { why: "an unknown state", plaintext: { ...base, pause: { state: "resumed" } } },
    ];
    for (const v of invalid) check(!plaintextSchema.safeParse(v.plaintext).success, `pause invalid ${v.why}`);
    return {
      description:
        "Pause (SPEC section 12), with the roster and prekeys of prekey.json. bob's loop breaker paused alice (the per-peer rule, which counts over 60 minutes; the cool-down ends at `until`), so his reviewer session sends writer@alice a `pause` with every field, whose `reply_to` names the message it held, and later a `pause` saying the person lifted it; each is sealed to alice's prekey, and alice opens it at its `now` to `plaintext`. Neither carries text. Each `invalid_plaintexts` entry MUST be refused by the plaintext schema (reason `plaintext_malformed` when it arrives sealed). `older_kinds` are the kinds a client before `pause` knows: a plaintext schema of only those kinds MUST refuse both plaintexts, which is how an older client drops them (`plaintext_malformed`).",
      roster,
      paused: { receiver: { device: "alice", address: atAlice.address, sid: atAlice.sid }, now: T + 60, frame: pausedFrame, plaintext: (pausedOpened as { value: unknown }).value },
      lifted: { receiver: { device: "alice", address: atAlice.address, sid: atAlice.sid }, now: T + 100, frame: liftedFrame, plaintext: (liftedOpened as { value: unknown }).value },
      invalid_plaintexts: invalid,
      older_kinds: ["msg", "task", "result", "card", "file", "ping", "pong"],
    };
  });
}

/** The card fields a client up to 2.3 reads, in a schema that refuses any other. */
const OLDER_CARD_FIELDS = ["cwd", "branch", "title", "poll"];

function cardVectors() {
  const pks = vectorPrekeys();
  const genesis = createGenesisRoster({ name: "alice", keys: alice, now: T, meshId: MESH });
  const roster = nextRoster(genesis, { add: [makeDeviceRecord("bob", bob, "member", T)] }, { keys: alice }, T);
  const writer = { session: "writer", sid: "01K700000000000000000005F1" };
  const atBob = { deviceId: id(bob), keys: bob, address: "reviewer@bob", sid: "01K700000000000000000005F2", prekey: (p: string) => (p === pks.bob.prekey.id ? pks.bob.secret : undefined) };
  return withRandomSource(stream("wim vectors card"), () => {
    const seal = (msgId: string, at: number, card: object, recipients = [id(alice), id(bob)]) =>
      sealMessage({
        roster,
        sender: { deviceId: id(alice), keys: alice },
        ...writer,
        to: ["*"],
        seq: 0,
        at,
        id: msgId,
        kind: "card",
        card: card as Card,
        recipients,
        prekeys: { [id(alice)]: pks.alice.prekey, [id(bob)]: pks.bob.prekey },
        prekey: pks.alice.prekey,
      });
    const base = { v: 1, from: { device: id(alice), ...writer }, to: ["*"], roster: { seq: 2, hash: hash(roster) }, kind: "card" };
    const entry = (msgId: string, at: number, sent: object) => {
      const frame = seal(msgId, at, sent);
      const opened = openMessage(frame, { roster, me: atBob, now: at + 20, history: true });
      if (!opened.ok || opened.value.kind !== "card") throw new Error("vectors: a card does not open");
      return { receiver: { device: "bob", address: atBob.address, sid: atBob.sid }, now: at + 20, frame, plaintext: { ...base, id: msgId, at, card: sent }, read: opened.value.card };
    };
    const full = { cwd: "billing", branch: "fix-refunds", title: "Fixing the refund test", poll: { every: 15_000, busy: true }, client: { name: "cli", version: "2.4.0" } };
    const every = entry("01K700000000000000000006S1", T + 40, full);
    const unknown = entry("01K700000000000000000006S2", T + 80, { cwd: "billing", client: { name: "cli", version: "9.0.0", channel: "beta" }, later: { list: [1, null] } });
    const longest = entry("01K700000000000000000006S3", T + 120, { client: { name: "\u{1f600}".repeat(32), version: "\u{1f600}".repeat(64) } });
    const doing = { state: "needs_you", why: "permission", since: T + 100_000, seen: T + 100_000, doing: "command", said: T + 90_000, needs_you: true };
    const working = entry("01K700000000000000000006S4", T + 160, { title: "Fixing the refund test", work: doing });
    const later = entry("01K700000000000000000006S5", T + 200, { work: { state: "dreaming", why: "tired", since: T, mood: 1 } });
    const own = seal("01K700000000000000000006S6", T + 240, { title: "For this device only" }, [id(alice)]);
    const shut = openMessage(own, { roster, me: atBob, now: T + 260, history: true });
    check(!shut.ok && shut.reason === "no_box", "a card without a box for bob");
    const one = { ...base, id: every.frame.id, at: T + 40 };
    const invalid = [
      { why: "a card with text", plaintext: { ...one, card: full, text: "hello" } },
      { why: "a card to one session", plaintext: { ...one, card: full, to: ["reviewer@bob"] } },
      { why: "a plaintext without its card", plaintext: { ...one } },
      { why: "an unknown field beside the card", plaintext: { ...one, card: full, later: 1 } },
      { why: "a cwd over 512 characters", plaintext: { ...one, card: { cwd: "x".repeat(513) } } },
      { why: "a branch over 255 characters", plaintext: { ...one, card: { branch: "x".repeat(256) } } },
      { why: "a title over 120 characters", plaintext: { ...one, card: { title: "x".repeat(121) } } },
      { why: "a poll every 0 ms", plaintext: { ...one, card: { poll: { every: 0 } } } },
      { why: "a client without a version", plaintext: { ...one, card: { client: { name: "cli" } } } },
      { why: "a client name over 32 characters", plaintext: { ...one, card: { client: { name: "x".repeat(33), version: "1" } } } },
      { why: "a client name of 33 characters outside the Basic Multilingual Plane", plaintext: { ...one, card: { client: { name: "\u{1f600}".repeat(33), version: "1" } } } },
      { why: "a work without a state", plaintext: { ...one, card: { work: { since: T } } } },
      { why: "a work without since", plaintext: { ...one, card: { work: { state: "idle" } } } },
      { why: "a state that is no word", plaintext: { ...one, card: { work: { state: "npm test", since: T } } } },
      { why: "a word over 24 characters", plaintext: { ...one, card: { work: { state: "idle", why: "x".repeat(25), since: T } } } },
      { why: "a seen that is no time", plaintext: { ...one, card: { work: { state: "idle", since: T, seen: -1 } } } },
      { why: "needs_you that is false", plaintext: { ...one, card: { work: { state: "idle", since: T, needs_you: false } } } },
      { why: "an empty client version", plaintext: { ...one, card: { client: { name: "cli", version: "" } } } },
      { why: "a client version over 64 characters", plaintext: { ...one, card: { client: { name: "cli", version: "x".repeat(65) } } } },
    ];
    for (const v of invalid) check(!plaintextSchema.safeParse(v.plaintext).success, `card invalid ${v.why}`);
    return {
      description:
        "Peer cards (SPEC section 17), with the roster and prekeys of prekey.json. writer@alice's cards, each sealed to both devices' prekeys and opened by bob as history: `every_field` holds each field, and `unknown_fields` holds fields this version does not define, in the card and in its `client`. `longest_client` holds a name and a version of the most code points allowed, each two UTF-16 code units. `work` holds the agent's line in `title` and what it does, and `unknown_words` a state and a reason no version defines, which are read as words. `own_device_only` has no box for bob, who fails with its `reason` and still takes its `pk`. `plaintext` is what the box holds, whose canonical bytes a reader checks whole; `read` is the card a reader takes from it, without what it does not know. Each `invalid_plaintexts` entry MUST be refused (reason `plaintext_malformed` when it arrives sealed). `older_card_fields` are the fields a client up to 2.3 knows: its schema refuses a card with any other, so it MUST refuse each that opens, and lists the session without labels.",
      roster,
      every_field: every,
      unknown_fields: unknown,
      longest_client: longest,
      work: working,
      unknown_words: later,
      own_device_only: { receiver: { device: "bob", address: atBob.address, sid: atBob.sid }, now: T + 260, frame: own, reason: "no_box" },
      invalid_plaintexts: invalid,
      older_card_fields: OLDER_CARD_FIELDS,
    };
  });
}

function permitVectors() {
  const pks = vectorPrekeys();
  const genesis = createGenesisRoster({ name: "alice", keys: alice, now: T, meshId: MESH });
  const roster = nextRoster(genesis, { add: [makeDeviceRecord("bob", bob, "member", T)] }, { keys: alice }, T);
  const app = { session: "app", sid: "01K700000000000000000005E1" };
  const approvals = { session: "approvals", sid: "01K700000000000000000005E2" };
  const expires = T + 40 + 1_800_000;
  return withRandomSource(stream("wim vectors permit"), () => {
    // bob's app session asks alice, whose person approves the one call; her key signs the decision.
    const asker = { deviceId: id(bob), keys: bob, ...app, address: "app@bob", prekey: pks.bob };
    const approver = { deviceId: id(alice), keys: alice, ...approvals, address: "approvals@alice", prekey: pks.alice };
    const seal = (from: typeof asker, to: typeof asker, msgId: string, at: number, seq: number, permit: PermitInfo, replyTo?: string) =>
      sealMessage({
        roster,
        sender: { deviceId: from.deviceId, keys: from.keys },
        session: from.session,
        sid: from.sid,
        to: [to.address],
        seq,
        at,
        id: msgId,
        kind: "permit",
        permit,
        ...(replyTo === undefined ? {} : { reply_to: replyTo }),
        recipients: [to.deviceId],
        prekeys: { [to.deviceId]: to.prekey.prekey },
        prekey: from.prekey.prekey,
      });
    const askId = "01K700000000000000000006P1";
    const call = { tool: "Bash", input: '{"command":"npm test","description":"Run the tests"}', cwd: "/work/app", expires };
    const request: PermitRequest = { mesh: MESH, id: askId, asker: id(bob), ...app, approver: id(alice), ...call };
    const decision = signObject("permit", permitDecisionBody(request, "allow", T + 90), alice.signSec) as PermitDecision;
    check(permitVerdict(decision, request, alice.signPub, T + 100) === "allow", "permit decision verifies");
    const ask = { state: "ask" as const, ...call };
    const askFrame = seal(asker, approver, askId, T + 40, 1, ask);
    const answerFrame = seal(approver, asker, "01K700000000000000000006P2", T + 90, 1, { state: "answer", decision }, askId);
    const closedFrame = seal(asker, approver, "01K700000000000000000006P3", T + 95, 2, { state: "closed" }, askId);
    const opened = (frame: typeof askFrame, at: typeof asker, now: number) => {
      const r = openMessage(frame, { roster, me: { deviceId: at.deviceId, keys: at.keys, address: at.address, sid: at.sid, prekey: (p: string) => (p === at.prekey.prekey.id ? at.prekey.secret : undefined) }, now });
      check(r.ok, "permit opens");
      return { receiver: { device: at === asker ? "bob" : "alice", address: at.address, sid: at.sid }, now, frame, plaintext: (r as { value: unknown }).value };
    };
    const refused = [
      { why: "another input", request: { ...request, input: '{"command":"npm publish","description":"Run the tests"}' } },
      { why: "another tool", request: { ...request, tool: "PowerShell" } },
      { why: "another directory", request: { ...request, cwd: "/work/other" } },
      { why: "another session", request: { ...request, session: "other" } },
      { why: "another run of the session", request: { ...request, sid: "01K700000000000000000005E9" } },
      { why: "another asking device", request: { ...request, asker: id(carol) } },
      { why: "another approving device", request: { ...request, approver: id(carol) } },
      { why: "another request id", request: { ...request, id: "01K700000000000000000006P9" } },
      { why: "another mesh", request: { ...request, mesh: "01K70000000000000000000009" } },
      { why: "another expiry", request: { ...request, expires: expires + 1 } },
      { why: "read at the expiry", now: expires },
      { why: "the verdict changed after signing", decision: { ...decision, verdict: "deny" } },
      { why: "signed by the asking device", decision: signObject("permit", permitDecisionBody(request, "allow", T + 90), bob.signSec) },
      { why: "signed as another type", decision: signObject("send", permitDecisionBody(request, "allow", T + 90), alice.signSec) },
    ].map((c) => ({ why: c.why, request: c.request ?? request, decision: (c.decision ?? decision) as PermitDecision, now: c.now ?? T + 100 }));
    for (const c of refused) check(permitVerdict(c.decision, c.request, alice.signPub, c.now) === undefined, `permit refused ${c.why}`);
    const base = { v: 1, id: askId, from: { device: id(bob), ...app }, to: ["approvals@alice"], at: T + 40, roster: { seq: 2, hash: hash(roster) }, kind: "permit" };
    const invalid = [
      { why: "a permit with text", plaintext: { ...base, permit: ask, text: "please" } },
      { why: "a permit marked relayed", plaintext: { ...base, permit: ask, relayed: true } },
      { why: "a permit marked derived", plaintext: { ...base, permit: ask, derived: true } },
      { why: "a permit to *", plaintext: { ...base, permit: ask, to: ["*"] } },
      { why: "a permit to a room", plaintext: { ...base, permit: ask, to: ["#ops"] } },
      { why: "a permit to two sessions", plaintext: { ...base, permit: ask, to: ["approvals@alice", "other@alice"] } },
      { why: "a permit without its permit field", plaintext: { ...base } },
      { why: "an ask that answers a message", plaintext: { ...base, permit: ask, reply_to: askId } },
      { why: "an answer that names no ask", plaintext: { ...base, permit: { state: "answer", decision } } },
      { why: "a close that names no ask", plaintext: { ...base, permit: { state: "closed" } } },
      { why: "an ask that expires at its own at", plaintext: { ...base, permit: { ...ask, expires: T + 40 } } },
      { why: "an ask that expires more than an hour after its at", plaintext: { ...base, permit: { ...ask, expires: T + 40 + 3_600_001 } } },
      { why: "an input that is not an object", plaintext: { ...base, permit: { ...ask, input: '"npm test"' } } },
      { why: "an input with a key twice", plaintext: { ...base, permit: { ...ask, input: '{"command":"npm test","command":"npm publish"}' } } },
      { why: "an input with other white space", plaintext: { ...base, permit: { ...ask, input: '{ "command": "npm test" }' } } },
      { why: "an input over 16,384 characters", plaintext: { ...base, permit: { ...ask, input: JSON.stringify({ command: "x".repeat(16_384) }) } } },
      { why: "a tool name with a space", plaintext: { ...base, permit: { ...ask, tool: "Bash and more" } } },
      { why: "a field ask does not have", plaintext: { ...base, permit: { ...ask, rule: "Bash(npm *)" } } },
      { why: "a verdict for more than the one call", plaintext: { ...base, permit: { state: "answer", decision: { ...decision, verdict: "always" } }, reply_to: askId } },
      { why: "an unsigned decision", plaintext: { ...base, permit: { state: "answer", decision: permitDecisionBody(request, "allow", T + 90) }, reply_to: askId } },
      { why: "an unknown state", plaintext: { ...base, permit: { state: "allow" }, reply_to: askId } },
    ];
    for (const v of invalid) check(!plaintextSchema.safeParse(v.plaintext).success, `permit invalid ${v.why}`);
    return {
      description:
        "Permit (SPEC section 12), with the roster and prekeys of prekey.json. bob's app session asks alice's person to approve one tool call (`ask`), her device's key signs the decision (`answer`), and bob's session tells hers the request ended another way (`closed`); each frame is sealed to the receiver's prekey and opens at its `now` to `plaintext`. `request` is what both devices bind the decision to, `digest` its digest over `digest_bytes`. The decision counts for exactly that request at `answer.now`; each `refused` entry MUST give no verdict, which is never a yes. Each `invalid_plaintexts` entry MUST be refused by the plaintext schema (reason `plaintext_malformed` when it arrives sealed). `older_kinds` are the kinds a client before `permit` knows: a plaintext schema of only those kinds MUST refuse all three plaintexts.",
      roster,
      request,
      digest_bytes: hex(utf8(`wim/1 permit-request\n${canon({ v: 1, ...request })}`)),
      digest: permitDigest(request),
      ask: opened(askFrame, approver, T + 60),
      answer: opened(answerFrame, asker, T + 100),
      closed: opened(closedFrame, approver, T + 110),
      refused,
      invalid_plaintexts: invalid,
      older_kinds: ["msg", "task", "result", "card", "file", "ping", "pong", "pause"],
    };
  });
}

function blobVectors() {
  return withRandomSource(stream("wim vectors blob"), () => {
    const size = 256 * 1024 + 5;
    const file = Uint8Array.from({ length: size }, (_, i) => i % 251);
    const sealed = sealBlob(file, { blob: "01K70000000000000000000B10" });
    check(openBlob(sealed).ok, "blob opens");
    return {
      description: "A 2-chunk file whose byte i is i mod 251 (262149 bytes). Each chunk: XChaCha20-Poly1305 under `key` and its nonce, AAD = UTF-8('wim/1 blob ' + blob + ' ' + index + ' ' + (last ? '1' : '0')). The first ciphertext is given by length and SHA-256 to keep this file small.",
      file: { rule: "byte i = i mod 251", size, sha256: sealed.sha256 },
      blob: sealed.blob,
      key: sealed.key,
      chunks: sealed.chunks.map((c) => ({
        index: c.index,
        last: c.last,
        n: c.n,
        aad: `wim/1 blob ${sealed.blob} ${c.index} ${c.last ? "1" : "0"}`,
        ciphertext_bytes: b64u.decode(c.data).length,
        ciphertext_sha256: b64u.encode(sha256(b64u.decode(c.data))),
        ...(c.index === 1 ? { ciphertext: c.data } : {}),
      })),
    };
  });
}

function ciVectors() {
  const relay = "wss://relay.example";
  const pks = vectorPrekeys();
  const code = ciRecipientCode({ relay, mesh: MESH, sign: b64u.encode(bob.signPub) });
  const recipient = parseCiRecipientCode(code);
  check(recipient.ok && recipient.value.device === id(bob), "the recipient code names bob");
  check(verifyCiPrekey(pks.bob.prekey, { mesh: MESH, sign: b64u.encode(bob.signPub) }, T).ok, "bob's prekey verifies against the code");

  const otkSec = sha256(utf8("wim vectors ci one-time key"));
  const otk = { pub: b64u.encode(ed25519.getPublicKey(otkSec)), sec: otkSec };
  const ghAud = githubAudience(MESH, id(bob), otk.pub);
  const glAud = gitlabAudience(MESH, id(bob));
  const ghToken = mintToken(githubClaims(ghAud, T));
  const glToken = mintToken(gitlabClaims(glAud, T));
  check(fixtureSigned(ghToken) && fixtureSigned(glToken), "the fixture issuer signed both tokens");

  const seal = (via: "github" | "gitlab", token: string, label: string) =>
    withRandomSource(stream(`wim vectors ci ${label}`), () =>
      sealCiNotice({
        mesh: MESH,
        device: id(bob),
        prekey: pks.bob.prekey,
        to: "deploys",
        text: `deployed e3b0c44 to production (${via})`,
        token,
        via,
        ...(via === "github" ? { otk } : {}),
        at: T,
        // Fixed ids: `ulid` is monotonic within a process, so a generated one would drift.
        id: via === "github" ? "01K70000000000000000000C11" : "01K70000000000000000000C12",
      }),
    );
  const github = seal("github", ghToken, "github");
  const gitlab = seal("gitlab", glToken, "gitlab");
  const opened = (notice: object) => {
    const r = ciOpenRequest(notice, { mesh: MESH, device: id(bob), name: "deploys" });
    check(r.ok, "the notice is for bob's deploys session");
    const req = (r as { value: { notice: Parameters<typeof checkCiPlaintext>[0]; req: Parameters<typeof openBox>[2] } }).value;
    const p = checkCiPlaintext(req.notice, openBox(undefined, (k) => (k === pks.bob.prekey.id ? pks.bob.secret : undefined), req.req));
    check(p.ok, "bob opens the notice");
    return (p as { value: unknown }).value;
  };
  check(verifyObject("ci", github.notice as { sig: string }, b64u.decode(otk.pub)), "the one-time key signed the github notice");

  // Tokens a receiver MUST refuse for the github notice, with the reason `verifyCiToken` gives.
  const base = githubClaims(ghAud, T);
  const flip = (t: string) => `${t.slice(0, -2)}${t.at(-2) === "A" ? "B" : "A"}${t.at(-1)}`;
  const refused = [
    { why: "alg none", token: `${mintToken(base, { alg: "none", kid: FIXTURE_KID }).split(".").slice(0, 2).join(".")}.AA`, reason: "bad_header" },
    { why: "HS256", token: mintToken(base, { alg: "HS256", kid: FIXTURE_KID, typ: "JWT" }), reason: "bad_header" },
    { why: "a jku header", token: mintToken(base, { alg: "RS256", kid: FIXTURE_KID, jku: "https://attacker.example/jwks" }), reason: "bad_header" },
    { why: "a crit header", token: mintToken(base, { alg: "RS256", kid: FIXTURE_KID, crit: ["exp"] }), reason: "bad_header" },
    { why: "another issuer", token: mintToken({ ...base, iss: "https://attacker.example" }), reason: "bad_issuer" },
    { why: "an audience array", token: mintToken({ ...base, aud: [ghAud] }), reason: "aud_array" },
    { why: "the audience of another one-time key", token: mintToken({ ...base, aud: githubAudience(MESH, id(bob), b64u.encode(bob.signPub)) }), reason: "wrong_audience" },
    { why: "the audience of another device", token: mintToken({ ...base, aud: githubAudience(MESH, id(alice), otk.pub) }), reason: "wrong_audience" },
    { why: "a GitLab-style static audience", token: mintToken({ ...base, aud: gitlabAudience(MESH, id(bob)) }), reason: "wrong_audience" },
    { why: "claims to live over 24 hours", token: mintToken({ ...base, exp: (base["iat"] as number) + 86401 }), reason: "bad_lifetime" },
    { why: "an unknown key id", token: mintToken(base, { alg: "RS256", kid: "not-in-the-jwks", typ: "JWT" }), reason: "unknown_key" },
    { why: "a forged signature (one bit changed)", token: flip(ghToken), reason: "bad_signature" },
  ];
  for (const r of refused) check(r.why !== "a forged signature (one bit changed)" || !fixtureSigned(r.token), r.why);

  return {
    description:
      "CI senders (SPEC section 18). The fixture issuer's RSA key is published in packages/protocol/scripts/ci-issuer.ts: its tokens prove nothing outside these vectors. Opening uses bob's prekey secret from prekey.json.",
    recipient: { relay, mesh: MESH, sign: b64u.encode(bob.signPub), device: id(bob), code },
    derivations: {
      otk: otk.pub,
      otk_secret_hex: hex(otk.sec),
      github_audience: ghAud,
      gitlab_audience: glAud,
      rule_tag: { mesh: MESH, device: id(bob), iss: GITHUB_ISSUER, repo: "Octo-Org/Deploys", ref: "refs/heads/main", tag: ciRuleTag({ mesh: MESH, device: id(bob), iss: GITHUB_ISSUER, repo: "Octo-Org/Deploys", ref: "refs/heads/main" }) },
      pattern_tag: { mesh: MESH, device: id(bob), iss: GITHUB_ISSUER, repo: "Octo-Org/Deploys", ref: "refs/tags/v*", tag: ciRuleTag({ mesh: MESH, device: id(bob), iss: GITHUB_ISSUER, repo: "Octo-Org/Deploys", ref: "refs/tags/v*" }) },
      candidate_tags: {
        mesh: MESH,
        device: id(bob),
        iss: GITHUB_ISSUER,
        repo: "Octo-Org/Deploys",
        ref: "refs/tags/v3.3.0",
        tags: ciCandidateTags({ mesh: MESH, device: id(bob), iss: GITHUB_ISSUER, repo: "Octo-Org/Deploys", ref: "refs/tags/v3.3.0" }),
      },
      github_counting_key: githubCountingKey(GITHUB_ISSUER, "65", "74"),
      gitlab_counting_key: gitlabCountingKey(id(bob)),
    },
    issuer: { jwks: FIXTURE_JWKS },
    prekey: pks.bob.prekey,
    github: { request: github.request, notice: github.notice, ci_sender_id: ciSenderId(github.notice.xk), plaintext: opened(github.notice) },
    gitlab: { request: gitlab.request, notice: gitlab.notice, ci_sender_id: ciSenderId(gitlab.notice.xk), plaintext: opened(gitlab.notice) },
    refused_tokens: refused.map((r) => ({ ...r, for: "github" })),
  };
}

/** Public keys (b64u) of every fixed key in the vectors, signing and box, sorted. */
export function vectorPublicKeys(): string[] {
  const recovery = withRandomSource(stream("wim vectors roster"), () => createRecoveryKeys(MESH, { now: T }).keys);
  const pks = vectorPrekeys();
  return [alice, bob, carol, dave, recovery]
    .flatMap((k) => [b64u.encode(k.signPub), b64u.encode(k.boxPub)])
    .concat([pks.alice.prekey.pub, pks.bob.prekey.pub])
    .sort();
}

/** Every vectors file, by name, as the exact text to commit. */
export function buildVectors(): Record<string, string> {
  return {
    "canon.json": json(canonVectors()),
    "b64u.json": json(b64uVectors()),
    "keys.json": json(keysVectors()),
    "sign.json": json(signVectors()),
    "box.json": json(boxVectors()),
    "roster.json": json(rosterVectors()),
    "invite.json": json(inviteVectors()),
    "rdv.json": json(rdvVectors()),
    "message.json": json(messageVectors()),
    "prekey.json": json(prekeyVectors()),
    "ping.json": json(pingVectors()),
    "pause.json": json(pauseVectors()),
    "permit.json": json(permitVectors()),
    "card.json": json(cardVectors()),
    "blob.json": json(blobVectors()),
    "ci.json": json(ciVectors()),
  };
}
