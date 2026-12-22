// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// The `permit` kind (SPEC section 12): one device asks the person at another to approve or reject
// one tool call, and takes only a decision that device's key signed for exactly that call.

import { z } from "zod";
import { b64u, canon, sha256, utf8 } from "./encoding.ts";
import { deviceIdSchema, hashSchema, meshIdSchema, nameSchema, sigSchema, timeSchema, ulidSchema } from "./schema.ts";
import { verifyObject } from "./sign.ts";

/** The longest a request may stay open: an hour. */
export const PERMIT_MAX_MS = 3_600_000;

/** The longest tool input a request carries, in characters of JSON text. */
export const PERMIT_INPUT_MAX = 16_384;

/** The longest working directory a request carries. */
export const PERMIT_CWD_MAX = 1_024;

/**
 * Whether `text` is a JSON object written exactly as `JSON.stringify` writes what `JSON.parse` reads
 * from it. A repeated key, or a number `JSON.parse` changes, is not: what is shown and signed then
 * always has one reading.
 */
export function isPermitInput(text: string): boolean {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value) && JSON.stringify(value) === text;
  } catch {
    return false;
  }
}

const toolSchema = z.string().regex(/^[A-Za-z0-9_.:-]{1,200}$/, "expected a tool name");

/** A person's decision on one request, as their device's key signed it. */
export const permitDecisionSchema = z.strictObject({
  v: z.literal(1),
  mesh: meshIdSchema,
  id: ulidSchema,
  digest: hashSchema,
  tool: toolSchema,
  session: nameSchema,
  asker: deviceIdSchema,
  approver: deviceIdSchema,
  verdict: z.enum(["allow", "deny"]),
  expires: timeSchema,
  at: timeSchema,
  sig: sigSchema,
});
export type PermitDecision = z.infer<typeof permitDecisionSchema>;

export const permitSchema = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("ask"),
    tool: toolSchema,
    input: z.string().max(PERMIT_INPUT_MAX).refine(isPermitInput, "expected a JSON object as JSON.stringify writes it"),
    cwd: z.string().max(PERMIT_CWD_MAX),
    expires: timeSchema,
  }),
  z.strictObject({ state: z.literal("answer"), decision: permitDecisionSchema }),
  z.strictObject({ state: z.literal("closed") }),
]);
export type PermitInfo = z.infer<typeof permitSchema>;

/** Everything a decision is bound to: the call, who asked from where, who was asked, and until when. */
export const permitRequestSchema = z.strictObject({
  mesh: meshIdSchema,
  id: ulidSchema,
  asker: deviceIdSchema,
  session: nameSchema,
  sid: ulidSchema,
  approver: deviceIdSchema,
  ...permitSchema.options[0].omit({ state: true }).shape,
});
export type PermitRequest = z.infer<typeof permitRequestSchema>;

/**
 * The digest of a request (SPEC section 12): the approving device computes it from what it shows,
 * the asking device from what it asked, so a decision fits only the very call the person was shown.
 */
export function permitDigest(r: PermitRequest): string {
  const { mesh, id, asker, session, sid, approver, tool, input, cwd, expires } = r;
  return b64u.encode(sha256(utf8(`wim/1 permit-request\n${canon({ v: 1, mesh, id, asker, session, sid, approver, tool, input, cwd, expires })}`)));
}

/** The decision to sign for `r`: every field of it names the request, none is the caller's to choose. */
export function permitDecisionBody(r: PermitRequest, verdict: PermitDecision["verdict"], at: number): Omit<PermitDecision, "sig"> {
  return { v: 1, mesh: r.mesh, id: r.id, digest: permitDigest(r), tool: r.tool, session: r.session, asker: r.asker, approver: r.approver, verdict, expires: r.expires, at };
}

/**
 * The verdict of `d` if it is a decision on exactly `r`, signed by the approving device's key and
 * still in time by the asking device's clock; undefined for anything else, which is never a yes.
 */
export function permitVerdict(d: PermitDecision, r: PermitRequest, approverSignPub: Uint8Array, now: number): PermitDecision["verdict"] | undefined {
  if (now >= r.expires) return undefined;
  const { sig: _sig, ...body } = d;
  if (canon(body) !== canon(permitDecisionBody(r, d.verdict, d.at))) return undefined;
  return verifyObject("permit", d, approverSignPub) ? d.verdict : undefined;
}
