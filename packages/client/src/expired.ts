// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// The relay's notice of queued items that expired unread (SPEC section 7): the sender session is
// told which of its messages to which address went unread, and the recipient session, on its
// return, how many items from whom it missed. The relay never had their text, so the notice is
// metadata only, relay-authored and unsigned like a receipt (SECURITY-MODEL section 6.8). The
// client shows it under one fixed label, as a quiet notice that never starts an agent turn, and
// counts it for `wim status`.

import type { ExpiredNoticeFrame } from "@worldinmotion/protocol";
import { readText, withLock, writeAtomic, type FsEnv } from "./fsx.ts";
import { clock } from "./breaker.ts";

/** The fixed label every such notice carries: what follows is the relay's word, about metadata only. */
export const EXPIRED_LABEL = "relay notice (metadata only)";

/**
 * How many expired items this device's sessions were told of, in the state directory: two counts,
 * as sender and as recipient. Every session of the device adds to it, under a lock. It holds
 * counts only, never an address or an id.
 */
export const EXPIRED_COUNT_FILE = "relay-expired";

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** When the items were queued: one time, or the first and the last. */
function span(first: number, last: number): string {
  return first === last ? `queued ${clock(first)}` : `queued ${clock(first)} to ${clock(last)}`;
}

/** The notice line for the session. Addresses passed the frame's schema, and noticeText sanitizes the whole line. */
export function expiredLine(f: ExpiredNoticeFrame): string {
  if (f.role === "sender") {
    const more = f.count > f.ids.length ? `, the first ${f.ids.length} of them` : "";
    return `${EXPIRED_LABEL}: ${plural(f.count, "message", "messages")} to ${f.to} expired unread in the relay queue (${span(f.first, f.last)}; ${f.bytes} bytes; ids ${f.ids.join(", ")}${more}). They were not delivered; send again if they still matter.`;
  }
  const from = f.from === "ci" ? "CI senders" : f.from;
  return `${EXPIRED_LABEL}: ${plural(f.count, "item", "items")} from ${from} expired in the relay queue while this session was away (${span(f.first, f.last)}). Their text never reached this device.`;
}

/** The two counts at `path`: none when there is no file, and none for a count the file does not hold. */
export async function expiredCounts(path: string): Promise<{ sent: number; received: number }> {
  const [a, b] = ((await readText(path)) ?? "").trim().split(" ");
  const n = (v: string | undefined): number => {
    const x = Number(v ?? "0");
    return Number.isSafeInteger(x) && x >= 0 ? x : 0;
  };
  return { sent: n(a), received: n(b) };
}

/** Adds one notice's items to the count at `path`, by role. */
export function countExpired(path: string, role: ExpiredNoticeFrame["role"], count: number, env: FsEnv): Promise<void> {
  return withLock(
    `${path}.lock`,
    async () => {
      const c = await expiredCounts(path);
      if (role === "sender") c.sent += count;
      else c.received += count;
      await writeAtomic(path, `${c.sent} ${c.received}\n`, env);
    },
    env,
  );
}

/** What `wim status` says of the counts, or nothing when there are none. */
export function expiredStatusLine(c: { sent: number; received: number }): string | undefined {
  if (c.sent === 0 && c.received === 0) return undefined;
  return `Queued items that expired unread (relay notices, metadata only): ${c.sent} sent from this device's sessions, ${c.received} sent to them.`;
}
