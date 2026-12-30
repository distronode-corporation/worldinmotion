// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import type { DatabaseSync } from "node:sqlite";
import { Watcher, type WatcherDeps } from "../watch.ts";
import { Authority, type AuthorityOptions, type Permit, type Principal } from "./access.ts";
import { Board, type ReadOnlyMesh } from "./board.ts";
import { Budget, type Limits } from "./budget.ts";
import { dialogue, type DialogueOptions, type Snapshot } from "./dialogue.ts";
import type { Model } from "./model.ts";
import { voicePaging, type VoiceDialer } from "./paging.ts";
import { Relay, type RelayOptions } from "./relay.ts";

export type VoiceHostOptions = Pick<RelayOptions, "origin" | "account" | "authToken" | "number"> & {
  db: DatabaseSync;
  subject: Principal;
  region: string;
  enabled: () => boolean;
  allowed: AuthorityOptions["allowed"];
  limits: Limits;
  watcher: Omit<WatcherDeps, "voice">;
  dialer?: VoiceDialer["twilio"];
  mesh: ReadOnlyMesh;
  model: Model;
  metric: DialogueOptions["metric"];
  // Called locally. Only a trusted human channel gets the ability to issue a PIN.
  challenge: (issue: (permits: Permit[]) => string) => void;
};

/** Run inside the watcher's single-writer lock. Never start a second watcher
 * against the state directory of an existing service. */
export function voiceHost(d: VoiceHostOptions) {
  const { subject, db, watcher: deps, mesh, allowed, enabled, limits } = d;
  const { now, sleep } = deps;
  if (d.region !== subject.region || !d.region || !subject.workspace) throw new Error("Unsupported voice route");
  const scope = JSON.stringify([subject.demo, subject.workspace, d.region]);
  const available = (): boolean => enabled() && subject.region === d.region;
  const budget = new Budget({ db, scope, now, limits, enabled: available, destination: d.dialer && deps.phone?.to });
  const authority = new Authority({ ...subject, now, allowed });
  const voice: NonNullable<WatcherDeps["voice"]> = d.dialer
    ? voicePaging({ budget, sleep, twilio: d.dialer, origin: d.origin })
    : (provider) => provider;
  const watcher = new Watcher({ ...deps, voice });
  const snapshots = (): Snapshot[] => Object.values(watcher.state.incidents)
    .filter((i) => i.status === "paging" || i.status === "paged" || i.status === "acked" || !i.firing)
    .map((i) => ({
      id: i.id,
      service: i.name === "Checkout" || i.name === "Search" || i.name === "Payments" ? i.name.toLowerCase() as Snapshot["service"] : "service",
      severe: i.severity === "critical",
      since: i.firstSeen,
      state: !i.firing ? "resolved" : i.status === "acked" ? "acknowledged" : "active",
    }));
  const board = new Board({
    db, subject, now, mesh, available, snapshots,
    permitted: (id, action) => allowed(subject.person, id, action),
    commit: (id, verify) => watcher.acknowledgePhone(id, verify),
  });
  const relay = new Relay({
    origin: d.origin, account: d.account, authToken: d.authToken, number: d.number, now,
    reserve: (call, to, direction) => budget.reserve(call, to, direction),
    open: (call, send) => {
      const session = dialogue({ call, authority, tools: board.tools(), now, model: d.model, metric: d.metric, send });
      const stop = (): void => {
        session.close();
        clearInterval(timer);
        if (call.direction === "inbound") {
          try { budget.finish(call.call); } catch { /* Retain the reservation until expiry. */ }
        }
      };
      const deadline = now() + (budget.seconds - 5) * 1000;
      const timer = setInterval(() => {
        if (!available() || now() >= deadline) {
          send({ type: "text", token: "The call limit has been reached. Goodbye.", last: true, interruptible: true });
          send({ type: "end" });
        }
      }, 1000);
      return {
        close: stop,
        input: (event) => {
          if (!available()) return send({ type: "end" });
          if (event.type === "start") d.challenge((permits) => authority.issue(call.call, subject, permits));
          session.input(event);
        },
      };
    },
  });
  return { watcher, board, relay, budget };
}
