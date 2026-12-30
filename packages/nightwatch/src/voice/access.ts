// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { randomInt } from "node:crypto";

export type Action = "ack" | "investigate";
export type Grant = { action: "ack" } | { action: "investigate"; peer: string };
export type Permit = Grant & { incident: string };
export type Principal = { person: string; workspace: string; region: string; demo: boolean };
export type Access = {
  subject: Principal;
  canRead: (incident: string) => boolean;
  allows: (operation: Permit) => boolean;
  take: (operation: Permit) => boolean;
};
type Credential = { subject: Principal; expires: number; permits: Permit[] };
export type AuthorityOptions = {
  workspace: string;
  region: string;
  demo: boolean;
  now: () => number;
  // Called again at disclosure and commit, including after awaited work.
  allowed: (person: string, incident: string, action: "read" | Action) => boolean;
};

/** Owned exclusively by the trusted operator. Give the call only redeem(), never issue().
 * No grants survive restart, and a PIN is spent even when somebody tries it on the wrong call. */
export class Authority {
  private readonly options: AuthorityOptions;
  private readonly pins = new Map<string, Credential & { call: string }>();
  private readonly active = new Map<string, Credential>();

  constructor(options: AuthorityOptions) {
    this.options = options;
  }

  issue(call: string, subject: Principal, permits: Permit[]): string {
    const { workspace, region, demo, now } = this.options;
    if (workspace !== subject.workspace || region !== subject.region || demo !== subject.demo) throw new Error("Wrong voice scope");
    for (const [pin, grant] of this.pins) if (grant.call === call || grant.expires <= now()) this.pins.delete(pin);
    this.active.delete(call);
    let pin: string;
    do pin = String(randomInt(10000000, 100000000)); while (this.pins.has(pin));
    this.pins.set(pin, { call, subject: { ...subject }, permits: structuredClone(permits), expires: now() + 90_000 });
    return pin;
  }

  close(call: string): void {
    this.active.delete(call);
    for (const [pin, grant] of this.pins) if (grant.call === call) this.pins.delete(pin);
  }

  redeem(call: string, pin: string): Access | undefined {
    const grant = this.pins.get(pin);
    this.pins.delete(pin);
    const { now, allowed } = this.options;
    if (!grant || grant.call !== call || grant.expires <= now()) return;
    grant.expires = now() + 180_000;
    this.active.set(call, grant);
    const person = grant.subject.person;
    const canRead = (id: string): boolean => this.active.get(call) === grant && now() < grant.expires && allowed(person, id, "read");
    const find = (op: Permit): number => {
      if (!canRead(op.incident) || !allowed(person, op.incident, op.action)) return -1;
      return grant.permits.findIndex((p) => p.incident === op.incident && p.action === op.action &&
        (p.action === "ack" || ("peer" in op && p.peer === op.peer)));
    };
    return {
      subject: Object.freeze(grant.subject), canRead,
      allows: (op) => find(op) >= 0,
      take: (op) => {
        const index = find(op);
        if (index < 0) return false;
        grant.permits.splice(index, 1);
        return true;
      },
    };
  }
}
