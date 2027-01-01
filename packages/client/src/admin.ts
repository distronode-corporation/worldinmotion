// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// Membership: creating a mesh, invites and the admin's decision on a join (with the person's
// SAS confirmation), joining, and revocation. Roster signing is serialised by a lock file.

import {
  admitJoin,
  b64u,
  CLOSE,
  createGenesisRosterWith,
  createRecoveryIdentity,
  createRecoveryKeys,
  recoveryCode as makeRecoveryCode,
  verifyRecoveryChain,
  parseRecoveryCode,
  createInvite,
  createJoinWith,
  hash,
  nextRoster,
  parseInvite,
  randomBytes,
  relayDialUrl,
  rosterRef,
  nextRosterWith,
  sasFor,
  signAuthWith,
  signRecoverAuth,
  ulid,
  verifyRosterChain,
  recoverySummary,
  deviceIdFromSignPub as deviceIdOf,
  isRecoveryName,
  isVectorKey,
  type JoinBody,
  type JoinedFrame,
  type ErrorFrame,
  type RecoverReadyFrame,
  type RelayFrame,
  type Roster,
} from "@worldinmotion/protocol";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { withLock } from "./fsx.ts";
import { EXPIRED, Invites, ownInvite, PendingJoins, sameCode, screenJoin, type PendingRow, type Screened } from "./joins.ts";
import { SetupError, type Device, type Home } from "./home.ts";
import { DEFAULT_BREAKER, MeshFiles, setDevicePolicy, type MeshConfig } from "./mesh.ts";
import { ClientError, relayRefusal, type MeshSession } from "./client.ts";
import { storeShortCode } from "./shortcode.ts";
import { authRefusal, checkDialable, errorFor, Link, relayCode, type Dialer } from "./wire.ts";

export type RecoverySummary = ReturnType<typeof recoverySummary>;

export { Invites, type InviteRecord } from "./joins.ts";

function newConfig(mesh: string, relay: string, device: string, roster: Roster, tls?: string): MeshConfig {
  return { v: 1, mesh, relay, device, pin: rosterRef(roster), policy: {}, breaker: DEFAULT_BREAKER, share_cards: true, ...(tls === undefined ? {} : { tls }) };
}

/** A session `auth` for a one-off connection that only proves this device can connect, then says bye. */
function probeAuth(o: { relay: string; mesh: string; nonce: string; now: number; pin: Roster; device: Device }) {
  return signAuthWith(
    { relay: o.relay, mesh: o.mesh, nonce: o.nonce, at: o.now, session: { name: "create", kind: "cli", sid: ulid(), resume: b64u.encode(randomBytes(32)) }, pin: rosterRef(o.pin) },
    o.device.keyring,
  );
}

/**
 * Creates a mesh with this device as its first admin (SPEC section 11). Before anything is saved
 * here, the same connection authenticates as this device: a relay that routes this URL but
 * signs in under another spelling of it (`localhost` for `127.0.0.1`, a proxy's host name)
 * refuses that, and a mesh saved anyway could never connect.
 */
export async function createMesh(o: {
  home: Home;
  device: Device;
  relay: string;
  key?: string;
  dialer: Dialer;
  now: () => number;
  tls?: string;
  recovery?: boolean;
  /** Told the mesh's id once the relay has made it, before this device signs in to it. */
  onCreated?: (mesh: string) => void;
}): Promise<{ mesh: string; roster: Roster; recoveryCode?: string }> {
  checkDialable(o.relay, o.tls);
  const meshId = b64u.encode(randomBytes(16));
  // The recovery identity (SPEC section 4a): its code is returned once and never written down here.
  const recovery = o.recovery === false ? undefined : createRecoveryKeys(meshId, { now: o.now() });
  const genesis = await createGenesisRosterWith({ name: o.device.name, keyring: o.device.keyring, now: o.now(), meshId, ...(recovery === undefined ? {} : { recovery: recovery.record }) });
  const { link, hello } = await Link.open(o.dialer, relayDialUrl(o.relay, genesis.mesh), o.tls === undefined ? {} : { tlsPin: o.tls });
  try {
    const answer = await link.request({ t: "create", roster: genesis, ...(o.key === undefined ? {} : { key: o.key }) }, (f) => f.t === "roster" || errorFor("create")(f), 15_000);
    if (answer.t === "error") throw relayRefusal("the relay refused to create the mesh", answer);
    o.onCreated?.(genesis.mesh);
    const auth = await probeAuth({ relay: o.relay, mesh: genesis.mesh, nonce: hello.nonce, now: o.now(), pin: genesis, device: o.device });
    const ready = await link.request(auth, (f) => f.t === "ready" || errorFor("auth")(f), 15_000);
    if (ready.t !== "ready") {
      throw new ClientError(`the relay created the mesh but refused this device's authentication: ${authRefusal(ready as ErrorFrame) ?? `code ${relayCode((ready as ErrorFrame).code)}`}. Nothing was saved on this device`, "auth_refused");
    }
    link.send({ t: "bye", ended: true });
    const files = new MeshFiles(o.home.meshDir(genesis.mesh), o.home.env);
    await files.createConfig(newConfig(genesis.mesh, o.relay, o.device.id, genesis, o.tls), [genesis]);
    // The code pins this genesis (revision 4, H3), so it can only be made now.
    const recoveryCode = recovery === undefined ? undefined : makeRecoveryCode(recovery.keys, { mesh: meshId, genesis: hash(genesis) });
    return { mesh: genesis.mesh, roster: genesis, ...(recoveryCode === undefined ? {} : { recoveryCode }) };
  } finally {
    link.close();
  }
}

/** An issued invite: its full code, id and expiry, and with `short`, its short code or why there is none. */
export type IssuedInvite = { code: string; inviteId: string; exp: number; short?: { code: string; exp: number }; shortRefused?: string };

/**
 * Issues an invite from an admin session and registers its id and expiry with the relay. With
 * `short`, it also stores the full code at the relay as a short code's box (SPEC section 5),
 * except for a mesh that pins its relay's certificate: a joiner holding only the short code could
 * not check that certificate before it had the pin, which is inside the full code.
 */
export async function issueInvite(session: MeshSession, o: { ttlMs: number; auto: boolean; own?: boolean; now: () => number; short?: boolean }): Promise<IssuedInvite> {
  const me = session.roster.devices.find((d) => d.id === session.device.id);
  if (me?.role !== "admin") throw new ClientError("only an admin device can invite", "not_admin");
  const now = o.now();
  const tls = session.config.tls;
  // The relay starts the joining device's chain at the pin in the code. Without it here, a roster that
  // another admin publishes meanwhile would start it too late, and the code could never be used.
  const pin = rosterRef(session.roster);
  // `by` names this device, so the joining device can tell whether the device that admits it is
  // the one whose invite it holds (another admin could add it first).
  const invite = createInvite({ relay: session.config.relay, mesh: session.config.mesh, pin, exp: now + o.ttlMs, now, by: session.device.id, ...(tls === undefined ? {} : { tls }) });
  const invites = new Invites(session.mesh, session.files.env, o.now);
  // Nobody approves an auto-accept join, so it never trusts (SPEC section 6a).
  const own = o.own === true && !o.auto;
  await invites.put({ v: 1, id: invite.inviteId, exp: invite.exp, auto: o.auto, ...(own ? { own } : {}), used: false, created: now, secret: b64u.encode(invite.secret) });
  const link = await session.ready();
  const refused = await link.request(
    { t: "invite.create", invite: invite.inviteId, exp: invite.exp, pin },
    (f) => (f.t === "invite.created" && f.invite === invite.inviteId) || errorFor("invite.create")(f),
    10_000,
  );
  if (refused.t === "error") {
    await invites.remove(invite.inviteId);
    throw relayRefusal("the relay refused the invite", refused);
  }
  const made = { code: invite.code, inviteId: invite.inviteId, exp: invite.exp };
  if (o.short !== true) return made;
  if (tls !== undefined) return { ...made, shortRefused: "this mesh pins its relay's certificate, which a short code cannot carry" };
  return { ...made, ...(await storeShortCode(link, session.config.relay, invite.code, invite.exp, o.now())) };
}

/** `own`: the invite was made for one of the person's own devices, so admitting trusts the device. */
export type JoinPrompt = { name: string; id: string; sas: string; own: boolean };

/**
 * `trusted` (only when true): the invite was an own-device one, so the device admitted is `deliver` here now.
 * `withheld` (only when true): one of its invites was, but not every one, or (`namesake`) another
 * device waits under its name, or (`unread`) not every waiting request could be checked, so it is not trusted.
 */
export type JoinDecision = { outcome: "admitted" | "refused" | "ignored"; reason?: string; name?: string; trusted?: boolean; withheld?: boolean; namesake?: boolean; unread?: boolean };

/**
 * The admin's side of a join (SPEC section 5): only an invite this device issued, unused and
 * unexpired by its own clock; proof, signature and id checked; the name free; then the person
 * confirms the SAS unless the invite was created with auto-accept. An invite the person made for
 * a device of their own (`own`, never with auto-accept) trusts the device admitted, as part of
 * that approval (SPEC section 6a): between this device and the new one only.
 *
 * One admission answers every request the device has waiting here, whatever invites they came with:
 * all of those invites are used, here and at the relay, and the device is trusted only when every
 * one of them was made for an own device, and no other device waits under its name.
 */
export async function decideJoin(session: MeshSession, body: JoinBody, confirm: (p: JoinPrompt) => Promise<boolean>, now: () => number): Promise<JoinDecision> {
  const invites = new Invites(session.mesh, session.files.env, now);
  const screened = await screenJoin(invites, session.roster, body, now());
  if (screened.outcome !== "ok") return screened;
  const { record, device, sas } = screened;
  const own = ownInvite(record);
  if (!record.auto && !(await confirm({ name: device.name, id: device.id, sas, own }))) return { outcome: "refused", reason: "the person did not confirm", name: device.name };
  const pending = new PendingJoins(session.mesh, session.files.env);
  let others: Array<Pick<PendingRow, "id" | "invite" | "own">> = [];
  let namesake = false;
  // Whether a request may be missing in the count.
  let unclear = false;
  let over: Exclude<Screened, { outcome: "ok" }> | undefined;
  const stop = (why: Exclude<Screened, { outcome: "ok" }>): Error => ((over = why), new Error(why.reason));
  let changed = false;
  const again = (): Error => ((changed = true), new Error("Join requests changed during admission. Try again."));
  let base = session.roster;
  let received: Promise<void> | undefined;
  // Every request that comes from here on, for the last count.
  const came: JoinBody[] = [];
  const note = (b: JoinBody): void => void came.push(b);
  session.on("join", note);
  const admitOnce = (): Promise<Roster> =>
    publishRoster(session, async (current) => {
      base = current;
      // A connection that comes back brings the requests that wait at the relay, so it is waited for before they are counted.
      await session.ready();
      await session.joinsKept();
      // The person and the lock took a while: this invite may be over by now.
      const still = await screenJoin(invites, current, body, now());
      if (still.outcome !== "ok") throw stop(still);
      // Read last, just before signing, so whatever came until now counts: when one came during the read, again.
      // One this session refused under an older roster, and has yet to look at again, counts as well.
      received = session.recheckJoins();
      await received;
      const saved = await pending.list(current, invites, now(), true);
      // One dropped for newer ones waits like any other.
      const dropped = await pending.dropped(current, invites, now(), saved.length);
      const rows: Array<Pick<PendingRow, "id" | "name" | "invite" | "own" | "exp">> = [...saved, ...dropped.rows];
      // So does one it could not save: those that are over are forgotten by now (recheckJoins).
      rows.push(...session.unsavedJoins.values());
      if (received !== session.joinsKept()) throw again();
      const at = now();
      if (record.exp <= at) throw stop(EXPIRED);
      others = rows.filter((p) => p.id === device.id && p.invite !== record.id && p.exp > at);
      namesake = rows.some((p) => p.id !== device.id && p.name === device.name && p.exp > at);
      // One that could not be examined may be on any invite, so the trust is withheld for it as well.
      const unread = session.unreadJoins().filter((b) => b.invite !== record.id);
      unclear = !dropped.complete || unread.some((b) => b.device.id === device.id);
      namesake ||= unread.some((b) => b.device.id !== device.id && b.device.name === device.name);
      return nextRosterWith(current, { add: [admitJoin(device, at)] }, session.device.keyring, at);
    }, async () => {
      // The relay had sent these before it took the roster: too late for another try, not for the trust.
      for (const b of came) {
        const mine = b.device.id === device.id;
        if (b.invite === record.id || (!mine && b.device.name !== device.name) || others.some((p) => p.invite === b.invite)) continue;
        const late = await screenJoin(invites, base, b, now()).catch(() => undefined);
        if (late !== undefined && late.outcome !== "ok") continue;
        if (!mine) namesake = true;
        else if (late === undefined) unclear = true;
        else others.push({ id: device.id, invite: b.invite, own: ownInvite(late.record) });
      }
      for (const id of [record.id, ...others.map((p) => p.invite)]) {
        await invites.markUsed(id);
        // Other requests on this invite (someone else's who also held the code) can never be admitted now.
        // The device is in the mesh by now: a file that cannot be removed changes nothing about that.
        await pending.remove(id, now()).catch(() => undefined);
      }
    }, () => {
      // A signer can take a while, and so can a connection: whoever came meanwhile counts too, in another try.
      if (received !== session.joinsKept()) throw again();
      if (record.exp <= now()) throw stop(EXPIRED);
    });
  try {
    for (let attempt = 1; ; attempt++) {
      changed = false;
      try {
        await admitOnce();
        break;
      } catch (error) {
        if (over !== undefined) return over;
        if (!changed || attempt === 3) throw error;
      }
    }
  } finally {
    session.off("join", note);
  }
  if (!own || !others.every((p) => p.own)) return { outcome: "admitted", name: device.name, ...(own || others.some((p) => p.own) ? { withheld: true } : {}) };
  if (unclear) return { outcome: "admitted", name: device.name, withheld: true, unread: true };
  if (namesake) return { outcome: "admitted", name: device.name, withheld: true, namesake };
  await setDevicePolicy(session.mesh, device.id, "deliver");
  session.config = await session.mesh.loadConfig();
  return { outcome: "admitted", name: device.name, trusted: true };
}

/**
 * Admits a device waiting to join (`wim devices admit`, a local UI's `admit`): the request from a
 * device named `name` whose comparison code is the one the person typed, read from the new
 * device's screen. The typed code picks the request, so one from a device that only took the same
 * name is never admitted, and an invite made with `--auto` gets no exception here. `invite`: the
 * request the person was shown. No other one stands in for it once it is gone: its trust can differ.
 */
export async function admitPending(session: MeshSession, name: string, typed: string, now: () => number, invite?: string): Promise<JoinDecision> {
  const invites = new Invites(session.mesh, session.files.env, now);
  const pending = new PendingJoins(session.mesh, session.files.env);
  const waiting = (await pending.list(session.roster, invites, now())).filter((p) => p.name === name);
  const shown = waiting.filter((p) => invite === undefined || p.invite === invite);
  const match = shown.find((p) => sameCode(typed, sasFor(p.body.device)));
  if (match !== undefined) return decideJoin(session, match.body, async () => true, now);
  // It may be the one that is meant, so nothing is said about the invite, the name or the code.
  if (pending.skipped.some((k) => invite === undefined || k.startsWith(`${invite}/`))) throw new ClientError("a saved request to join could not be read just now. Try again in a moment", "unread");
  if (waiting.length === 0) throw new ClientError(`no device named ${name} is waiting to join`, "not_found");
  if (shown.length === 0) throw new ClientError(`the request from ${name} that was shown is not waiting any more: its invite expired or was used. Look at the waiting requests again`, "not_found");
  throw new ClientError(
    `that is not the comparison code of ${name}'s request. Check the code on the new device; if it shows another one, the request is not from it, so do not admit it`,
    "mismatch",
  );
}

/** Signs and publishes the next roster under the device's signing lock (SPEC section 4). `beforePublish` runs once it is signed and can be sent, and stops it by throwing; `then` runs before the lock is let go. */
export async function publishRoster(session: MeshSession, make: (current: Roster) => Roster | Promise<Roster>, then?: () => Promise<void>, beforePublish?: () => void): Promise<Roster> {
  return withLock(session.mesh.rosterLock, async () => {
    await session.book.reload();
    const next = await make(session.roster);
    const h = hash(next);
    const link = await session.ready();
    beforePublish?.();
    const answer = (await link.request(
      { t: "roster.publish", roster: next },
      (f) => (f.t === "roster" && f.chain.some((r) => hash(r) === h)) || errorFor("roster.publish")(f),
      15_000,
    )) as RelayFrame;
    if (answer.t === "error") throw relayRefusal("the relay refused the roster", answer);
    const accepted = await session.book.accept([next]);
    if (!accepted.ok) await session.rosterRefused(accepted, link);
    if (!accepted.ok) throw new ClientError(`the new roster did not verify here: ${accepted.reason}`, accepted.reason);
    await then?.();
    return next;
  }, session.files.env);
}

/** Revokes a device by name (admins only). */
export async function revokeDevice(session: MeshSession, name: string, now: () => number): Promise<Roster> {
  const target = session.roster.devices.find((d) => d.name === name);
  if (target === undefined) throw new ClientError(`no device named ${name}`, "not_found");
  if (target.id === session.device.id) throw new ClientError("a device cannot revoke itself", "invalid");
  return publishRoster(session, (current) => nextRosterWith(current, { revoke: [target.id] }, session.device.keyring, now()));
}

/**
 * Deletes the session's mesh at the relay (SPEC section 11, `mesh.delete`; admins only), with
 * everything the relay holds for it. Who may ask is the caller's to check first: the person, at
 * their own terminal (`wim mesh delete`). This device's copy of the mesh stays until
 * `forgetMesh`.
 */
export async function deleteMesh(session: MeshSession): Promise<void> {
  const me = session.roster.devices.find((d) => d.id === session.device.id);
  if (me?.role !== "admin") throw new ClientError("only an admin device can delete the mesh", "not_admin");
  const mesh = session.config.mesh;
  const link = await session.ready();
  session.deletingMesh = true;
  let answer: RelayFrame | undefined;
  try {
    answer = await link.request({ t: "mesh.delete", mesh }, (f) => (f.t === "mesh.deleted" && f.mesh === mesh) || errorFor("mesh.delete")(f), 15_000);
  } catch (error) {
    // A relay closes every connection on a mesh it deletes, this one too: a `deleted` close that
    // came before the answer says the same.
    if (link.isOpen || (await link.closed).code !== CLOSE.deleted) {
      session.deletingMesh = false;
      throw error;
    }
  }
  if (answer?.t !== "error") return;
  session.deletingMesh = false;
  if (answer.code === "unknown_type" || answer.code === "unsupported") {
    throw new ClientError("this relay cannot delete meshes (it runs a version older than wim 0.1.9, or its host does not support it); nothing was deleted. An unused mesh is removed after the time the relay publishes (`wim status` shows it)", "unsupported");
  }
  throw relayRefusal("the relay refused to delete the mesh", answer);
}

/** Removes this device's copy of a mesh (its configuration, rosters, prekeys, sessions and history). */
export async function forgetMesh(home: Home, mesh: string): Promise<void> {
  await rm(home.meshDir(mesh), { recursive: true, force: true });
}

/**
 * Joins a mesh with an invite code (SPEC section 5): shows the SAS, waits for an admin to admit
 * this device, verifies the chain from the code's pin, and checks its own record is in the
 * newest roster before saving anything.
 */
export async function joinMesh(o: {
  home: Home;
  device: Device;
  code: string;
  dialer: Dialer;
  now: () => number;
  showSas: (sas: string) => void;
  waitMs?: number;
}): Promise<{ mesh: string; roster: Roster; issuer?: string }> {
  const invite = parseInvite(o.code);
  const tls = invite.tls;
  checkDialable(invite.relay, tls);
  if ((await o.home.meshIds()).includes(invite.mesh)) throw new SetupError("this device is already in that mesh");
  const { link, hello } = await Link.open(o.dialer, relayDialUrl(invite.relay, invite.mesh), tls === undefined ? {} : { tlsPin: tls });
  try {
    const frame = await createJoinWith(invite, o.device.name, o.device.keyring, hello.nonce);
    o.showSas(sasFor(frame.device));
    const wait = Math.max(1000, Math.min(o.waitMs ?? Infinity, invite.exp - o.now()));
    const answer = (await link.request(frame, (f) => f.t === "joined" || errorFor("join")(f), wait)) as RelayFrame;
    if (answer.t === "error") throw relayRefusal("the join was refused", answer);
    const chain: Roster[] = [...(answer as JoinedFrame).chain];
    const first = verifyRosterChain(invite.pin, chain);
    if (!first.ok) throw new ClientError(`the relay's roster chain does not start at the invite's pin (${first.reason})`, first.reason);
    let newest = first.value;
    if ((answer as JoinedFrame).more) {
      // Authenticate with the newest verified roster as the pin, walk the rest, then end that session.
      newest = await walkAuthenticated(link, hello.nonce, o, invite, chain, newest);
    }
    if (!newest.devices.some((d) => d.id === o.device.id)) throw new ClientError("this device is not in the mesh's newest roster", "not_admitted");
    const files = new MeshFiles(o.home.meshDir(invite.mesh), o.home.env);
    await files.createConfig(newConfig(invite.mesh, invite.relay, o.device.id, newest, tls), chain);
    // `issuer`: the device the code says made the invite (none in a code from before 0.2.0).
    return { mesh: invite.mesh, roster: newest, ...(invite.by === undefined ? {} : { issuer: invite.by }) };
  } finally {
    link.close();
  }
}

/** Asks for a session of `o.device`, with `newest` as its pin: the relay's `ready`, or its refusal. */
async function authenticate(link: Link, nonce: string, o: { device: Device; now: () => number }, at: { relay: string; mesh: string }, newest: Roster, name: string, answerMs = 15_000): Promise<RelayFrame> {
  const auth = await signAuthWith(
    {
      relay: at.relay,
      mesh: at.mesh,
      nonce,
      at: o.now(),
      session: { name, kind: "cli", sid: ulid(), resume: b64u.encode(randomBytes(32)) },
      pin: rosterRef(newest),
    },
    o.device.keyring,
  );
  return link.request(auth, (f) => f.t === "ready" || errorFor("auth")(f), answerMs);
}

async function walkAuthenticated(
  link: Link,
  nonce: string,
  o: { device: Device; now: () => number },
  invite: { relay: string; mesh: string },
  chain: Roster[],
  newest: Roster,
): Promise<Roster> {
  const ready = await authenticate(link, nonce, o, invite, newest, "join");
  if (ready.t !== "ready") throw new ClientError("the relay refused this device after admitting it", "auth");
  let head = newest;
  for (;;) {
    const page = await link.request({ t: "roster.get", from: head.seq }, (f) => f.t === "roster" || errorFor("roster.get")(f), 15_000);
    if (page.t !== "roster") throw new ClientError("the relay would not serve the roster chain", "roster");
    const step = verifyRosterChain(rosterRef(head), page.chain);
    if (!step.ok) throw new ClientError(`the relay's roster chain does not verify (${step.reason})`, step.reason);
    if (page.more && step.value.seq === head.seq) throw new ClientError("the relay says its roster chain goes on, but serves no more of it", "roster");
    chain.push(...page.chain.slice(1));
    head = step.value;
    if (!page.more) break;
  }
  link.send({ t: "bye", ended: true });
  return head;
}

/** The name for a new recovery record: `recovery-N`, the lowest N from 2 that no current device has. */
function nextRecoveryName(roster: Roster): string {
  const taken = new Set(roster.devices.map((d) => d.name));
  let n = 2;
  while (taken.has(`recovery-${n}`)) n++;
  return `recovery-${n}`;
}

/**
 * Replaces the mesh's recovery code from an admin device (SPEC section 4a): one roster that
 * revokes every current recovery record and adds a fresh one. Returns the new code, to be shown
 * once. The old code no longer works once the roster is published.
 */
export async function rotateRecovery(session: MeshSession, now: () => number): Promise<{ roster: Roster; recoveryCode: string }> {
  const me = session.roster.devices.find((d) => d.id === session.device.id);
  if (me?.role !== "admin") throw new ClientError("only an admin device can replace the recovery code", "not_admin");
  const genesis = await session.mesh.loadRoster(1);
  if (genesis === undefined) throw new ClientError("this device does not hold the mesh's first roster", "roster");
  const fresh = createRecoveryIdentity(session.config.mesh, { name: nextRecoveryName(session.roster), now: now(), genesis: hash(genesis) });
  try {
    const roster = await publishRoster(session, (current) => {
      const old = current.devices.filter((d) => isRecoveryName(d.name)).map((d) => d.id);
      return nextRosterWith(current, { add: [fresh.record], revoke: old }, session.device.keyring, now());
    });
    return { roster, recoveryCode: fresh.code };
  } finally {
    fresh.keys.signSec.fill(0);
    fresh.keys.boxSec.fill(0);
  }
}

/** Promotes a member to admin (admins only; SPEC section 4). */
export async function promoteDevice(session: MeshSession, name: string, now: () => number): Promise<Roster> {
  const target = session.roster.devices.find((d) => d.name === name);
  if (target === undefined) throw new ClientError(`no device named ${name}`, "not_found");
  if (target.role === "admin") throw new ClientError(`${name} is already an admin`, "invalid");
  return publishRoster(session, (current) => nextRosterWith(current, { promote: [target.id] }, session.device.keyring, now()));
}

/**
 * A recovery whose roster was sent, and which this device could not finish. With the code
 * `unsaved` the relay has that roster, so the mesh's recovery code is `recoveryCode`; otherwise it
 * is the old one or `recoveryCode`, depending on whether the relay stored it. The person must see
 * the new one either way (never in the message: whoever shows it chooses where).
 */
export class RecoveryUnclear extends ClientError {
  readonly recoveryCode: string;

  constructor(message: string, code: string, recoveryCode: string) {
    super(message, code);
    this.recoveryCode = recoveryCode;
  }
}

/** Whether the relay takes `o.device` with the recovery roster `next`: it does only once it stored it. */
async function recoveryStored(o: { device: Device; relay: string; tls?: string; dialer: Dialer; now: () => number }, next: Roster, answerMs: number): Promise<boolean> {
  const { link, hello } = await Link.open(o.dialer, relayDialUrl(o.relay, next.mesh), o.tls === undefined ? {} : { tlsPin: o.tls });
  try {
    const ready = await authenticate(link, hello.nonce, o, { relay: o.relay, mesh: next.mesh }, next, "recover", answerMs);
    if (ready.t !== "ready") return false;
    link.send({ t: "bye", ended: true });
    return ready.roster.seq > next.seq || hash(ready.roster) === hash(next);
  } finally {
    link.close();
  }
}

/**
 * Recovers admin access with the recovery code (SPEC section 4a): verifies the whole chain from
 * the genesis the code pins, shows the person the newest roster and waits for confirmation, then
 * signs one roster that adds this device as an admin, adds a fresh recovery record, revokes the
 * used one and any devices named in `revoke`. Returns the new recovery code, shown once. The
 * recovery keys live only in memory and are wiped before returning. When the connection ends with
 * no answer to the new roster, the relay is asked as this device whether it stored it; if that
 * does not say so either, this throws RecoveryUnclear, which carries the new code.
 *
 * The chain fetch and the publish need a session the relay accepts. Relays refuse recovery
 * records (revision 4, M2) and wim/1 defines no other way for a device outside the roster to
 * publish, so against such a relay this fails at `auth` with a clear reason (reported as a SPEC
 * gap).
 */
export async function recoverMesh(o: {
  home: Home;
  device: Device;
  code: string;
  relay: string;
  tls?: string;
  revoke: string[];
  dialer: Dialer;
  now: () => number;
  confirm: (summary: RecoverySummary) => Promise<boolean>;
  /** How long to wait for each relay answer. */
  answerMs?: number;
}): Promise<{ mesh: string; roster: Roster; recoveryCode: string }> {
  const answerMs = o.answerMs ?? 15_000;
  const rec = parseRecoveryCode(o.code);
  try {
    // The published test vectors' secrets are public (SPEC section 16).
    if ([rec.signPub, rec.boxPub].some(isVectorKey)) throw new ClientError("refusing a recovery code built from a published test-vector key", "vector_key");
    checkDialable(o.relay, o.tls);
    if ((await o.home.meshIds()).includes(rec.mesh)) throw new SetupError("this device is already in that mesh");
    const recId = deviceIdOf(rec.signPub);
    const { link, hello } = await Link.open(o.dialer, relayDialUrl(o.relay, rec.mesh), o.tls === undefined ? {} : { tlsPin: o.tls });
    try {
      // The recovery connection (SPEC section 4a): no session, only roster.get and one publish.
      const ready = await link.request(
        signRecoverAuth({ relay: o.relay, mesh: rec.mesh, nonce: hello.nonce, at: o.now(), genesis: rec.genesis }, rec),
        (f) => f.t === "recover.ready" || errorFor("auth")(f),
        answerMs,
      );
      if (ready.t !== "recover.ready") throw relayRefusal("the relay refused the recovery connection", ready as ErrorFrame);
      const chain: Roster[] = [];
      for (let from = 1; ; ) {
        const page = await link.request({ t: "roster.get", from }, (f) => f.t === "roster" || errorFor("roster.get")(f), answerMs);
        if (page.t !== "roster") throw relayRefusal("the relay would not serve the roster chain", page as ErrorFrame);
        const more = page.chain.filter((r) => r.seq >= from);
        if (more.length === 0) throw new ClientError("the relay says its roster chain goes on, but serves no more of it", "roster");
        // Each page is verified as it comes: a relay cannot make up a chain that never ends.
        const last = chain.at(-1);
        const step = last === undefined ? verifyRosterChain({ seq: 1, hash: rec.genesis }, more) : verifyRosterChain(rosterRef(last), [last, ...more]);
        if (!step.ok) throw new ClientError(`the roster chain does not match this recovery code (${step.reason})`, step.reason);
        chain.push(...more);
        from = more.at(-1)!.seq + 1;
        // Walk up to the newest roster the relay named in `recover.ready`.
        if (!page.more || from > (ready as RecoverReadyFrame).roster.seq) break;
      }
      const verified = verifyRecoveryChain(o.code, chain);
      if (!verified.ok) throw new ClientError(`the roster chain does not match this recovery code (${verified.reason})`, verified.reason);
      const current = verified.value;
      if (!(await o.confirm(recoverySummary(chain)))) throw new ClientError("recovery cancelled; nothing was signed", "cancelled");
      const revoke = [recId];
      for (const name of o.revoke) {
        const d = current.devices.find((x) => x.name === name);
        if (d === undefined) throw new ClientError(`no device named ${name}`, "not_found");
        if (d.id !== recId) revoke.push(d.id);
      }
      const fresh = createRecoveryIdentity(rec.mesh, { name: nextRecoveryName(current), now: o.now(), genesis: rec.genesis });
      const me = { ...admitJoin({ id: o.device.id, name: o.device.name, sign: b64u.encode(o.device.keyring.signPub), box: b64u.encode(o.device.keyring.boxPub) }, o.now()), role: "admin" as const };
      // Listed already when an earlier recovery on this device reached the relay but not this disk (RecoveryUnclear).
      const listed = current.devices.find((d) => d.id === o.device.id);
      const change = { add: listed === undefined ? [me, fresh.record] : [fresh.record], revoke, promote: listed?.role === "member" ? [listed.id] : [] };
      const next = nextRoster(current, change, { keys: rec }, o.now());
      // The relay may confirm with the new roster, and then closes the connection with 4000.
      const answer = await link
        .request({ t: "roster.publish", roster: next }, (f) => (f.t === "roster" && f.chain.some((r) => hash(r) === hash(next))) || errorFor("roster.publish")(f), answerMs)
        .catch(async () => (link.isOpen ? undefined : await link.closed));
      if (answer !== undefined && "t" in answer && answer.t === "error") throw relayRefusal("the relay refused the recovery roster", answer);
      const closed = answer !== undefined && typeof answer.code === "number" ? answer.code : undefined;
      if (answer === undefined || (closed !== undefined && closed !== CLOSE.recovered)) {
        link.close();
        if (!(await recoveryStored(o, next, answerMs).catch(() => false))) {
          throw closed === undefined
            ? new RecoveryUnclear("the relay did not confirm the recovery roster", "unconfirmed", fresh.code)
            : new RecoveryUnclear(`the relay closed the recovery connection (${closed})`, "closed", fresh.code);
        }
      }
      const files = new MeshFiles(o.home.meshDir(rec.mesh), o.home.env);
      await files.createConfig(newConfig(rec.mesh, o.relay, o.device.id, next, o.tls), [...chain, next]).catch((error: unknown) => {
        throw new RecoveryUnclear(`the relay has the recovery roster, but this device could not save the mesh: ${(error as Error).message}`, "unsaved", fresh.code);
      });
      return { mesh: rec.mesh, roster: next, recoveryCode: fresh.code };
    } finally {
      link.close();
    }
  } finally {
    rec.signSec.fill(0);
    rec.boxSec.fill(0);
  }
}
