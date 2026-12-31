// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// Text this client writes itself: notices for the agent or the person, and peer rows.

import { frameNotice, sanitizeForDisplay, type Peer } from "@worldinmotion/protocol";
import { cardLabel, clientLabel, type Card, type ClientInfo } from "./cards.ts";
import type { MeshConfig, Policy } from "./mesh.ts";
import { presenceOf, type CheckIn } from "./standby.ts";

/** How every notice's line starts. */
export const NOTICE_HEAD = "worldinmotion notice (from the local client, not from a peer or the person): ";

/** A notice the client raises (never a peer's words), labelled and framed so the agent cannot mistake it. */
export function noticeText(line: string): string {
  return frameNotice(NOTICE_HEAD, line);
}

/** One peer per line, address first (design.md): address, kind, status (or standby), rooms, card fields, then the client it runs. */
export function peerLine(p: Peer & { card?: Card; client?: ClientInfo; checkIn?: CheckIn }): string {
  const rooms = p.rooms.join(",");
  const card = cardLabel(p.card);
  return [p.address, sanitizeForDisplay(p.kind), presenceOf(p), rooms === "" ? "-" : rooms, card, clientLabel(p.client)].filter((x) => x !== "").join("  ");
}

/**
 * The stored policy level for a sender device (SPEC section 6a, design.md): this device's own
 * sessions are `deliver`, a device the person trusts `deliver` (or `deliver-relayed`),
 * anything else `hold` unless set otherwise. Only the person sets it, at the command line.
 */
export function policyLevel(config: MeshConfig, sender: string): Policy {
  const set = config.policy[sender];
  if (sender === config.device) return set === "deliver-relayed" ? set : "deliver";
  return set ?? "hold";
}

/**
 * Whether the person trusts a sender device (its policy is `deliver` or `deliver-relayed`, or it is
 * this device): only those reach the loop breaker, and a trip is a cool-down (SECURITY-MODEL section 7.3).
 */
export function isTrusted(config: MeshConfig, sender: string): boolean {
  const level = policyLevel(config, sender);
  return level === "deliver" || level === "deliver-relayed";
}

/**
 * The permission modes in which an agent's host stands between a request and the action: it asks
 * the person (`default`, `acceptEdits`, `plan`), has its classifier decide (`auto`), or refuses what
 * was not allowed beforehand (`dontAsk`). `acceptEdits` lets file edits through and still asks
 * before commands and everything else. Any other, `bypassPermissions` and one this client does
 * not know included, counts as a session that does not ask.
 */
const ASKING_MODES: ReadonlySet<string> = new Set(["default", "acceptEdits", "plan", "auto", "dontAsk"]);

/** Whether a session in permission mode `mode` asks before it acts. */
export function asksFirst(mode: string): boolean {
  return ASKING_MODES.has(mode);
}

/** What happens to one item: a relayed item from a plain `deliver` device is held. */
export function policyFor(config: MeshConfig, sender: string, relayed: boolean): "deliver" | "hold" | "refuse" {
  const level = policyLevel(config, sender);
  if (level === "deliver-relayed") return "deliver";
  if (level === "deliver") return relayed ? "hold" : "deliver";
  return level;
}

/** How long an offline session without a card stays listed by default. */
export const STALE_PEER_MS = 60 * 60_000;

/**
 * A session offline for over an hour that never published a card: in practice a one-off CLI
 * command that is not coming back. The relay keeps it until its queue expires; listings hide it
 * unless asked for everything.
 */
export function isStalePeer(p: Peer & { card?: Card }, now: number): boolean {
  return p.status === "offline" && p.card === undefined && now - p.since > STALE_PEER_MS;
}
