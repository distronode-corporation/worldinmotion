// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// Who may approve this device's tool calls, and whose this device may approve (`wim approvals`,
// SECURITY-MODEL section 7.11). Two separate choices, one made on each device by its own person and
// signed there by its signer: neither follows from trusting a device, from a join, or from a
// message. A line in the file without that signature counts for nothing, so a process that can
// write files cannot name an approver.

import { b64u, canonBytes, isId22, isUlid, utf8 } from "@worldinmotion/protocol";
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

/** One choice, as this device's signer signed it. */
export type ApprovalRecord = { v: 1; device: string; mesh: string; role: ApprovalRole; peer: { id: string; name: string }; at: number; n: string; sig: string };

/** The signed bytes' label: no other signature of the device's key uses it. */
const LABEL = "wim-agent/2 approvals\n";

const recordSchema = z.strictObject({
  v: z.literal(1),
  device: z.string().refine(isId22),
  mesh: z.string().max(64),
  role: z.enum(["approver", "asker"]),
  peer: z.strictObject({ id: z.string().refine(isId22), name: z.string().min(1).max(64) }),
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

/** The choices in the text of `approvals.json` that this device's signer signed. Anything else in it, or a damaged file, is none. */
export function approvalsIn(text: string | undefined, o: ApprovalOwner): ApprovalRecord[] {
  try {
    const file = fileSchema.parse(JSON.parse(text ?? "null"));
    return file.records.filter((r): r is ApprovalRecord => mine(r, o)).sort((a, b) => b.at - a.at);
  } catch {
    return [];
  }
}

/** The one device this one asks: the newest choice. */
export function approverOf(records: readonly ApprovalRecord[]): ApprovalRecord | undefined {
  return records.find((r) => r.role === "approver");
}

/** The devices that may ask this one. */
export function askersOf(records: readonly ApprovalRecord[]): ApprovalRecord[] {
  return records.filter((r, i) => r.role === "asker" && records.findIndex((x) => x.role === "asker" && x.peer.id === r.peer.id) === i);
}

/** Writes the choices left after `change`, dropping what does not verify. */
export async function changeApprovals(path: string, o: ApprovalOwner, env: FsEnv, change: (records: ApprovalRecord[]) => ApprovalRecord[]): Promise<void> {
  await withLock(`${path}.lock`, async () => writeJson(path, { v: 1, records: change(approvalsIn(await readText(path), o)) }, env), env);
}
