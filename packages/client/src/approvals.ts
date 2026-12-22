// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// Who may approve this device's tool calls, and whose this device may approve (`wim approvals`,
// SECURITY-MODEL section 7.11). Two separate choices, one made on each device by its own person and
// signed there by its signer: neither follows from trusting a device, from a join, or from a
// message. A line in the file without that signature counts for nothing, so a process that can
// write files cannot name an approver. Taking a choice back is signed too (`on: false`), and the
// newest line about a device is the one that counts: the signer keeps the newest it has seen while
// it runs, so putting back an older copy of the file brings nothing back (agent.ts, `choices`).

import { b64u, canonBytes, isId22, isUlid, utf8, type RosterRef } from "@worldinmotion/protocol";
import { sign as edSign, verify, type KeyObject } from "node:crypto";
import { z } from "zod";
import { ed25519Public } from "./channel.ts";
import { readText, withLock, writeJson, type FsEnv } from "./fsx.ts";

/**
 * The name and the kind of the session that shows requests at the approving device (`wim approvals
 * serve`). Requests are sent to that name, so no session of another kind on a device takes it.
 */
export const APPROVALS_SESSION = "approvals";

/** The name a session of `kind` that asks for `name` gets: the kept one is not for others, a folder's name included. */
export function sessionName(name: string, kind: string): string {
  return name === APPROVALS_SESSION && kind !== APPROVALS_SESSION ? `${APPROVALS_SESSION}-1` : name;
}

/** `approver`: the peer is the one device this one asks. `asker`: the peer may ask this one. */
export type ApprovalRole = "approver" | "asker";

/** One choice (`on`), or its end, as this device's signer signed it. `roster`: the mesh's roster it was made with, which every later one has to follow. */
export type ApprovalRecord = { v: 1; device: string; mesh: string; role: ApprovalRole; on: boolean; peer: { id: string; name: string }; roster: RosterRef; at: number; n: string; sig: string };

/** The signed bytes' label: no other signature of the device's key uses it. */
const LABEL = "wim-agent/2 approvals\n";

const recordSchema = z.strictObject({
  v: z.literal(1),
  device: z.string().refine(isId22),
  mesh: z.string().max(64),
  role: z.enum(["approver", "asker"]),
  on: z.boolean(),
  peer: z.strictObject({ id: z.string().refine(isId22), name: z.string().min(1).max(64) }),
  roster: z.strictObject({ seq: z.int().min(1), hash: z.string().max(64) }),
  at: z.int().min(0),
  n: z.string().refine(isUlid),
  sig: z.string().max(200),
});
const fileSchema = z.object({ v: z.literal(1), records: z.array(z.unknown()).max(1000) });

function signedBytes(body: Omit<ApprovalRecord, "sig">): Uint8Array {
  return new Uint8Array(Buffer.concat([utf8(LABEL), canonBytes(body)]));
}

/** Signs a choice with the device key (the signer, after the person confirmed it). */
export function signApproval(body: Omit<ApprovalRecord, "sig">, signKey: KeyObject): ApprovalRecord {
  return { ...body, sig: b64u.encode(edSign(null, signedBytes(body), signKey)) };
}

/** The device and mesh whose choices are read, and the key that must have signed them. */
export type ApprovalOwner = { signPub: Uint8Array; device: string; mesh: string };

function mine(raw: unknown, o: ApprovalOwner): raw is ApprovalRecord {
  const parsed = recordSchema.safeParse(raw);
  if (!parsed.success || parsed.data.device !== o.device || parsed.data.mesh !== o.mesh) return false;
  const { sig, ...body } = parsed.data;
  try {
    return verify(null, signedBytes(body), ed25519Public(o.signPub), b64u.decode(sig));
  } catch {
    return false;
  }
}

/** Whether `a` was signed after `b`. */
export function newer(a: ApprovalRecord, b: ApprovalRecord): boolean {
  return a.at === b.at ? a.n > b.n : a.at > b.at;
}

/** What a line decides: which device approves (one at a time), or whether one device may ask. */
export function slotOf(r: Pick<ApprovalRecord, "role"> & { peer: { id: string } }): string {
  return r.role === "approver" ? "approver" : `asker ${r.peer.id}`;
}

/** The choices in the text of `approvals.json` that this device's signer signed. Anything else in it, or a damaged file, is none. */
export function approvalsIn(text: string | undefined, o: ApprovalOwner): ApprovalRecord[] {
  try {
    const file = fileSchema.parse(JSON.parse(text ?? "null"));
    return file.records.filter((r): r is ApprovalRecord => mine(r, o)).sort((a, b) => (newer(a, b) ? -1 : 1));
  } catch {
    return [];
  }
}

/** The newest line of each slot, of records newest first. */
export function latest(records: readonly ApprovalRecord[]): ApprovalRecord[] {
  return records.filter((r, i) => records.findIndex((x) => slotOf(x) === slotOf(r)) === i);
}

/** The one device this one asks, if the newest choice names one. */
export function approverOf(records: readonly ApprovalRecord[]): ApprovalRecord | undefined {
  return latest(records).find((r) => r.role === "approver" && r.on);
}

/** The devices that may ask this one. */
export function askersOf(records: readonly ApprovalRecord[]): ApprovalRecord[] {
  return latest(records).filter((r) => r.role === "asker" && r.on);
}

/** Writes what `change` leaves of the newest lines, dropping what does not verify or is older, and returns it. */
export async function changeApprovals(path: string, o: ApprovalOwner, env: FsEnv, change: (records: ApprovalRecord[]) => ApprovalRecord[]): Promise<ApprovalRecord[]> {
  return withLock(`${path}.lock`, async () => {
    const records = change(latest(approvalsIn(await readText(path), o)));
    await writeJson(path, { v: 1, records }, env);
    return records;
  }, env);
}

/**
 * Writes one signed line in place of the one it follows, and returns the line that then stands: one
 * signed later stays, however late this one is written, or a restarted signer would take up a
 * choice that was ended meanwhile.
 */
export async function keepApproval(path: string, o: ApprovalOwner, env: FsEnv, record: ApprovalRecord): Promise<ApprovalRecord> {
  const all = await changeApprovals(path, o, env, (was) => {
    const same = was.find((r) => slotOf(r) === slotOf(record));
    return same !== undefined && newer(same, record) ? was : [record, ...was.filter((r) => r !== same)];
  });
  return all.find((r) => slotOf(r) === slotOf(record))!;
}
