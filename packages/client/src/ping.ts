// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// `wim ping` (SPEC section 12): a ping is answered by the receiving client itself with a pong,
// never by an agent. This module holds the answering side's budget and the asking side's report.

import { clientLabel, type ClientInfo } from "./cards.ts";
import { everyText, type CheckIn } from "./standby.ts";

/** The limits on answering pings (SPEC section 9). */
export const PING = {
  /** A ping older than this is not answered: one that waited in an offline session's queue is stale. */
  freshMs: 60_000,
  /** Pongs a session sends to one device, and to all devices together, in a sliding minute. */
  perDevicePerMinute: 10,
  perSessionPerMinute: 60,
  /** How long `wim ping` waits for pongs by default. */
  waitMs: 5000,
} as const;

const MINUTE = 60_000;

/** One answering session's pong budget, per sender device and in total, over a sliding minute. */
export class PongBudget {
  private readonly byDevice = new Map<string, number[]>();
  private total: number[] = [];

  /** Whether a ping from `device`, sent at `at`, is answered now; counts it when it is. */
  allow(device: string, at: number, now: number): boolean {
    if (now - at > PING.freshMs) return false;
    const recent = (times: number[] | undefined): number[] => (times ?? []).filter((t) => now - t < MINUTE);
    const mine = recent(this.byDevice.get(device));
    this.total = recent(this.total);
    if (mine.length >= PING.perDevicePerMinute || this.total.length >= PING.perSessionPerMinute) {
      this.byDevice.set(device, mine);
      return false;
    }
    mine.push(now);
    this.total.push(now);
    this.byDevice.set(device, mine);
    return true;
  }
}

/** One pinged session: the relay's status for the ping, and the round trip when a pong came back. */
export type PingRow = { to: string; status: string; ms?: number };

/** The bounds on a roll call (`wim peers --probe`, `wim ping`, the MCP `peers` tool's `probe`). */
export const PROBE = {
  /** The wait, in seconds: 1 to 30 from the command line, 1 to 15 from the MCP tool. */
  minS: 1,
  cliMaxS: 30,
  mcpMaxS: 15,
  /** One probe per asking session in this long. */
  everyMs: 10_000,
} as const;

/**
 * A probed session's state. `answered`: its client sent a pong back. `silent`: the relay handed it
 * the ping and no pong came in time. `unknown`: it was not asked, or the relay could not say it
 * was handed over; `why` says which. A session is never called offline here: a probe cannot tell
 * a stopped session from one the relay has not heard from.
 */
export type ProbeState = "answered" | "silent" | "unknown";

/** One row of a roll call. */
export type ProbeRow = { address: string; kind?: string; state: ProbeState; rtt_ms?: number; why?: string; connected: boolean; since?: number; client?: ClientInfo };

/** A session to probe: whether the relay lists it as connected, since when it is not, and how often it checks in when it does (standby.ts). */
export type ProbeTarget = { address: string; kind?: string; connected: boolean; since?: number; checksEvery?: number; client?: ClientInfo };

/** The probe targets for peer rows: connected unless the relay lists the session as not, since then. */
export function probeTargets(peers: ReadonlyArray<{ address: string; kind: string; status: string; since: number; checkIn?: CheckIn; client?: ClientInfo }>): ProbeTarget[] {
  return peers.map((p) => ({ ...(p.client === undefined ? {} : { client: p.client }), ...(p.status === "offline" ? { address: p.address, kind: p.kind, connected: false, since: p.since, ...(p.checkIn === undefined ? {} : { checksEvery: p.checkIn.every }) } : { address: p.address, kind: p.kind, connected: true }) }));
}

/** The latest time a Date can hold (ECMA-262), in ms since the epoch. */
const DATE_MAX = 8_640_000_000_000_000;

/** A relay time as the person reads it, to the minute, in UTC; nothing for one no date can show. */
const when = (t: number): string => (t <= DATE_MAX ? ` since ${new Date(t).toISOString().slice(0, 16).replace("T", " ")} UTC` : "");

/** What a relay send status other than `routed` means for a ping. */
function relaySaid(status: string): string {
  switch (status) {
    case "queued":
      return "the relay holds it for later, so it is not connected now";
    case "unknown":
      return "no device in the mesh answers to this address";
    case "ended":
      return "the session said goodbye, so the relay did not pass the ping on";
    case "full":
      return "the relay did not pass the ping on: the session's queue is full (50 messages, or 10 from this device)";
    case "limited":
      return "the relay did not pass the ping on: this device is sending too fast for now";
    case "invalid":
      return "the relay refused the ping as invalid, so it was not passed on";
    case "lost":
      return "the connection to the relay was lost before its answer came";
    default:
      return `the relay answered ${status}, so the ping was not passed on`;
  }
}

/**
 * The rows of a roll call: `asked` is what `MeshSession.ping` returned for the connected targets
 * (`lost` for one the connection to the relay was lost before). A target that is not connected was not
 * pinged at all, since a ping would only wait in its queue and be stale before it could be read;
 * nor was one in `unkeyed`, whose device has no prekey on a device that refuses v0.1 boxes.
 */
export function probeRows(targets: readonly ProbeTarget[], asked: readonly PingRow[], self: string, waitMs: number, unkeyed: ReadonlySet<string> = new Set()): ProbeRow[] {
  return targets.map((t): ProbeRow => {
    const base = { address: t.address, ...(t.kind === undefined ? {} : { kind: t.kind }), connected: t.connected, ...(t.since === undefined ? {} : { since: t.since }), ...(t.client === undefined ? {} : { client: t.client }) };
    if (t.address === self) return { ...base, state: "unknown", why: "this session" };
    if (t.checksEvery !== undefined) return { ...base, state: "unknown", why: `checks in ${everyText(t.checksEvery)}, not connected now (not asked)` };
    if (!t.connected) return { ...base, state: "unknown", why: `not connected to the relay${t.since === undefined ? "" : when(t.since)} (not asked)` };
    if (unkeyed.has(t.address)) return { ...base, state: "unknown", why: "its device has no current prekey and this device refuses v0.1 boxes (not asked)" };
    // Every other target was in the one send, so it has a row.
    const r = asked.find((x) => x.to === t.address)!;
    if (r.ms !== undefined) return { ...base, state: "answered", rtt_ms: r.ms };
    if (r.status === "routed") return { ...base, state: "silent", why: `did not answer within ${waitMs / 1000} s` };
    return { ...base, state: "unknown", why: relaySaid(r.status) };
  });
}

/** The words of a row's state column: the round trip for an answer, else why; then the client it runs, when its card says so. */
const detail = (r: ProbeRow): string => [r.state === "answered" ? `${r.rtt_ms!} ms` : r.why!, clientLabel(r.client)].filter((x) => x !== "").join("  ");

/**
 * The report `wim peers --probe` prints: what was asked and how long it waited, a row per session,
 * then a count of each state. A pong proves both directions at once: this device sealed the ping
 * and the other opened it, and the other sealed the pong and this device opened it.
 */
export function probeReport(rows: readonly ProbeRow[], from: string, waitMs: number): string[] {
  const width = Math.max(0, ...rows.map((r) => r.address.length));
  const lines = [`Probed from ${from}, waited ${waitMs / 1000} s:`, ...rows.map((r) => `  ${r.address.padEnd(width)}  ${r.state.padEnd(8)}  ${detail(r)}`)];
  const count = (s: ProbeState): number => rows.filter((r) => r.state === s).length;
  lines.push(`${rows.length} session(s): ${count("answered")} answered, ${count("silent")} silent, ${count("unknown")} unknown`);
  if (count("silent") > 0) lines.push("A silent session may be busy past its answer budget, refusing this device, or on a client older than ping.");
  return lines;
}

/** The device name of an address (`name@device`). */
const deviceOf = (address: string): string => address.slice(address.indexOf("@") + 1);

/**
 * The report `wim ping` prints: the rows of a roll call, then one line per device. A device with
 * an answer has both directions working, encryption included.
 */
export function pingReport(rows: readonly ProbeRow[], from: string, waitMs: number): string[] {
  const lines = probeReport(rows, from, waitMs);
  lines[0] = `Pinged from ${from}, waited ${waitMs / 1000} s:`;
  const devices = new Map<string, { asked: number; answered: number }>();
  for (const r of rows) {
    const d = devices.get(deviceOf(r.address)) ?? { asked: 0, answered: 0 };
    d.asked++;
    if (r.state === "answered") d.answered++;
    devices.set(deviceOf(r.address), d);
  }
  const here = deviceOf(from);
  lines.push(`Devices (an answer means ${here} -> device and device -> ${here} both work, encryption included):`);
  const nameWidth = Math.max(...[...devices.keys()].map((n) => n.length));
  for (const [name, d] of devices) {
    const verdict = d.answered > 0 ? `both directions ok (${d.answered} of ${d.asked} answered)` : "no answer";
    lines.push(`  ${name.padEnd(nameWidth)}  ${verdict}`);
  }
  return lines;
}
