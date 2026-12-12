// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// What `wim ci` says when it starts (issue #159, B): its lines are relayed text, and a session holds
// relayed text unless its device's person trusts the sending device with `--relayed`. Each room
// member whose device would hold them is named, with the exact command for that device. Only this
// device's own policy is known here; another device's is on that device and is never sent here, so
// its members are named with the condition, said to be one this device cannot check (#272). A
// member of this device that holds them is certain, so it makes the lines a warning; members of
// other devices alone make them a note.

import { isRoom, sanitizeForDisplay } from "@worldinmotion/protocol";
import type { PeerRow } from "./client.ts";
import type { HeldFeedLimits, MeshConfig } from "./mesh.ts";
import { policyLevel } from "./render.ts";

/** The device part of an address (`session@device`). */
const deviceOf = (address: string): string => address.slice(address.lastIndexOf("@") + 1);

/** Which service is warning: its command, and whose text it relays. */
export type RelayTool = { command: string; source: string };

/** `wim ci` posts what CI providers wrote. */
const CI_TOOL: RelayTool = { command: "wim ci", source: "CI providers" };

/**
 * The warning lines for a `wim ci` session at `self` (its own address) posting to `rooms`, given
 * the peers the relay lists: none when no other session is in those rooms, or when every member is
 * on this device and this device already delivers relayed text to its own sessions.
 */
export function ciTrustLines(self: string, rooms: readonly string[], peers: readonly PeerRow[], config: MeshConfig, held: HeldFeedLimits): string[] {
  return relayTrustLines(CI_TOOL, self, rooms, peers, config, held);
}

/**
 * The same warning for any service that posts relayed text (`wim ci`, `wim alerts`), to rooms or
 * to sessions: a target that is not a room (`#name`) is one session's address.
 */
export function relayTrustLines(tool: RelayTool, self: string, targets: readonly string[], peers: readonly PeerRow[], config: MeshConfig, held: HeldFeedLimits): string[] {
  const here = deviceOf(self);
  const selfRelayed = policyLevel(config, config.device) === "deliver-relayed";
  const lines: string[] = [];
  let certain = false;
  for (const target of [...new Set(targets)]) {
    const room = isRoom(target);
    const members = peers.filter((p) => p.address !== self && (room ? p.rooms.includes(target) : p.address === target));
    const byDevice = new Map<string, string[]>();
    for (const p of members) byDevice.set(deviceOf(p.address), [...(byDevice.get(deviceOf(p.address)) ?? []), sanitizeForDisplay(p.address)]);
    for (const [device, names] of byDevice) {
      const who = room ? `${target}: ${names.join(", ")}` : names.join(", ");
      if (device === here) {
        if (!selfRelayed) {
          certain = true;
          lines.push(`  ${who} (this device) hold${names.length === 1 ? "s" : ""} them. Here, run: wim devices trust ${sanitizeForDisplay(here)} --relayed`);
        }
      } else {
        const there = sanitizeForDisplay(device);
        lines.push(`  ${who} hold${names.length === 1 ? "s" : ""} them unless ${there} trusts ${sanitizeForDisplay(here)} with --relayed, which this device cannot see. If ${there} does not yet, on ${there}, run: wim devices trust ${sanitizeForDisplay(here)} --relayed`);
      }
    }
  }
  if (lines.length === 0) return [];
  return [
    `wim: ${certain ? "warning" : "note"}: ${tool.command} posts relayed text (what ${tool.source} wrote), and a session holds relayed text unless its device trusts the sending device with --relayed:`,
    ...lines,
    `Lines held anyway expire by themselves after ${held.maxAgeHours} hour${held.maxAgeHours === 1 ? "" : "s"} (heldFeeds in mesh.json), or once ${held.keep} newer ones wait; the person clears the rest with wim held refuse --from ${sanitizeForDisplay(self)}.`,
  ];
}
