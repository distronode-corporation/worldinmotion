// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// Builders for rows and events in the `wim events` shapes, so each test states only what it needs.

import type { DeviceRow, HeldRow, MessageRow, SessionRow, WimEvent } from "../src/protocol.ts";
import { Store } from "../src/state.ts";

export const NOW = 1_800_000_000_000;

export function device(name: string, over: Partial<DeviceRow> = {}): DeviceRow {
  return { name, id: `dev-${name}`, role: "member", policy: "hold", self: false, ...over };
}

export function session(address: string, over: Partial<SessionRow> = {}): SessionRow {
  return { address, kind: "claude-code", status: "idle", since: NOW - 1000, rooms: [], local: false, ...over };
}

export function message(id: string, over: Partial<MessageRow> = {}): MessageRow {
  return { id, dir: "in", session: "vscode@laptop", peer: "coder@buildbox", kind: "msg", text: `text ${id}`, at: NOW, ...over };
}

export function heldRow(id: string, over: Partial<HeldRow> = {}): HeldRow {
  return { id, session: "vscode@laptop", from: "coder@buildbox", device: "buildbox", kind: "msg", at: NOW, preview: "preview", reason: "policy", ...over };
}

export function hello(): WimEvent {
  return { type: "hello", at: NOW, version: "1.0.0", device: { name: "laptop", id: "dev-laptop" }, session: "vscode@laptop", relay: "relay.example", mesh: "abcd" };
}

/** A store after hello, open and a snapshot of two devices and three sessions. */
export function mesh(extra: Partial<Extract<WimEvent, { type: "snapshot" }>> = {}): Store {
  const s = new Store();
  s.apply(hello());
  s.apply({ type: "connection", at: NOW, state: "open" });
  s.apply({
    type: "snapshot",
    at: NOW,
    devices: [device("laptop", { self: true, role: "admin", policy: "deliver" }), device("buildbox")],
    sessions: [
      session("vscode@laptop", { kind: "vscode", local: true }),
      session("reviewer@laptop", { status: "busy", local: true, rooms: ["#ops"], card: { cwd: "/home/me/app", branch: "review" } }),
      session("coder@buildbox", { rooms: ["#ops"], card: { cwd: "/srv/app", branch: "main", title: "Coder" } }),
      session("tester@buildbox", { status: "offline" }),
    ],
    rooms: [{ name: "#ops", members: ["reviewer@laptop", "coder@buildbox"] }],
    leases: [{ name: "deploy", holder: "coder@buildbox", token: 987654321, expires_at: NOW + 120_000 }],
    held: [heldRow("h1")],
    breakers: [],
    joins: [],
    forgotten: [],
    ...extra,
  } as Extract<WimEvent, { type: "snapshot" }>);
  return s;
}

/** Lets pending promise callbacks run. */
export async function flush(times = 5): Promise<void> {
  for (let i = 0; i < times; i += 1) await new Promise<void>((r) => setImmediate(r));
}

/** An incident in the state file's own shape (packages/nightwatch/src/state.ts). */
export function rawIncident(id: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return { id, key: `k${id}`, class: "agent-confirm", name: `Alert${id}`, severity: "critical", source: "prom", summary: `summary ${id}`, labels: {}, firstSeen: NOW - 60_000, lastSeen: NOW, firing: true, status: "confirming", ...over };
}

/** A state file's text as `status --json` prints it. */
export function stateText(over: Record<string, unknown> = {}): string {
  return JSON.stringify({ v: 1, incidents: {}, sources: {}, morning: [], schedules: {}, heartbeat: NOW, ignored: 0, ...over });
}
