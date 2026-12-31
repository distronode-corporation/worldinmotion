// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { Access, Principal } from "./access.ts";
import type { Evidence, Job, Peer, Snapshot, Tools } from "./dialogue.ts";

export type Question = "impact" | "change" | "investigate";
export type Check = { incident: string; receipt: string; question: Question };
export type ReadOnlyMesh = {
  eligible: (incident: string) => Peer[];
  // The adapter must authenticate the responding device and match the original
  // mesh task. A transport receipt is never an observation.
  check: (peer: Peer, check: Check, signal: AbortSignal) => Promise<unknown>;
};
export type BoardOptions = {
  db: DatabaseSync;
  subject: Principal;
  mesh: ReadOnlyMesh;
  now: () => number;
  permitted: (incident: string, action: "read" | "investigate" | "ack") => boolean;
  available: () => boolean;
  snapshots: () => Snapshot[];
  commit: (id: string, verify: () => boolean) => Promise<boolean>;
};
const Observation = z.strictObject({
  receipt: z.string(), incident: z.string(), observed: z.number().int(),
  fact: z.enum(["checkout", "healthy", "release", "possible"]),
});
const retention = 24 * 60 * 60 * 1000;
const fresh = 5 * 60 * 1000;
const scopeOf = (s: Principal): string => JSON.stringify([s.workspace, s.region, s.demo, s.person]);

/** A single trusted host owns the database. All rows are scoped to the caller.
 * Do not persist text, phone numbers, credentials or the worker's raw answer. */
export class Board {
  private readonly d: BoardOptions;
  private readonly scope: string;
  private readonly running = new Set<Promise<void>>();
  constructor(d: BoardOptions) {
    this.d = d;
    this.scope = scopeOf(d.subject);
    d.db.exec(`PRAGMA secure_delete=ON;
      CREATE TABLE IF NOT EXISTS jobs(
        scope TEXT, incident TEXT, receipt TEXT UNIQUE, owner TEXT, state TEXT, at INTEGER,
        observed INTEGER, PRIMARY KEY(scope, incident));
      CREATE TABLE IF NOT EXISTS checkpoints(
        scope TEXT, incident TEXT, state TEXT, receipt TEXT, result TEXT, at INTEGER,
        PRIMARY KEY(scope, incident))`);
    this.purge();
    // After process loss no reply listener owns the old request. Require a
    // fresh, verified assignment before starting another investigation.
    d.db.prepare("UPDATE jobs SET state='offline' WHERE scope=? AND state IN ('queued','running')").run(this.scope);
  }

  purge(): void {
    const cut = this.d.now() - retention;
    for (const table of ["jobs", "checkpoints"]) this.d.db.prepare(`DELETE FROM ${table} WHERE at<=?`).run(cut);
  }

  forget(): void {
    for (const table of ["jobs", "checkpoints"]) this.d.db.prepare(`DELETE FROM ${table} WHERE scope=?`).run(this.scope);
  }

  private allowed(id: string): boolean {
    return this.d.available() && this.d.permitted(id, "read");
  }

  private readable(a: Access, id: string): boolean {
    return scopeOf(a.subject) === this.scope && a.canRead(id) && this.allowed(id);
  }

  private peers(id: string): Peer[] {
    return this.allowed(id) ? this.d.mesh.eligible(id).slice(0, 4) : [];
  }

  private async observe(p: Peer, request: Check, signal: AbortSignal): Promise<{ fact: Evidence; observed: number }> {
    const raw = await this.d.mesh.check(p, request, signal);
    const { receipt, incident, question } = request;
    const parsed = Observation.safeParse(raw);
    if (signal.aborted || !parsed.success || parsed.data.receipt !== receipt || parsed.data.incident !== incident ||
        !this.peers(incident).some((candidate) => candidate.id === p.id)) throw new Error("Observation unavailable");
    const { fact, observed } = parsed.data;
    const age = this.d.now() - observed;
    if (age < 0 || age >= fresh) return { fact: "stale", observed };
    if (question !== "investigate" && (question === "change") !== (fact === "release" || fact === "possible")) return { fact: "missing", observed };
    return { fact, observed };
  }

  private async inspect(id: string, question: "impact" | "change", signal: AbortSignal): Promise<Evidence> {
    const observations = await Promise.allSettled(this.peers(id).map((peer) =>
      this.observe(peer, { incident: id, receipt: randomUUID(), question }, signal)));
    const facts = observations.flatMap((r) => r.status === "fulfilled" ? [r.value.fact] : []);
    const live = new Set(facts.filter((f) => f !== "stale" && f !== "missing"));
    if (live.size > 1) return "conflict";
    return [...live][0] ?? (facts.includes("stale") ? "stale" : "missing");
  }

  receipt(a: Access, id: string): { receipt: string; owner: string; state: Job; observed: number | null } | undefined {
    if (!this.readable(a, id)) return;
    this.purge();
    const row = this.d.db.prepare("SELECT receipt,owner,state,observed FROM jobs WHERE scope=? AND incident=?").get(this.scope, id);
    if (!row) return;
    const observed = row.observed as number | null;
    const state = observed !== null && this.d.now() - observed >= fresh ? "stale" : row.state as Job;
    return { receipt: String(row.receipt), owner: String(row.owner), state, observed };
  }

  private async run(peer: Peer, check: Check): Promise<void> {
    const { db } = this.d;
    const mark = db.prepare("UPDATE jobs SET state=?,observed=? WHERE scope=? AND receipt=?");
    const update = (state: Job, at: number | null): boolean => Boolean(mark.run(state, at, this.scope, check.receipt).changes);
    if (!update("running", null)) return;
    try {
      if (!this.allowed(check.incident) || !this.d.permitted(check.incident, "investigate")) throw new Error("Permission changed");
      const result = await this.observe(peer, check, AbortSignal.timeout(15_000));
      update(result.fact, result.observed);
    } catch {
      update("offline", null);
    }
  }

  private assign(a: Access, id: string, peer: Peer): Job {
    if (!this.readable(a, id) || !this.d.permitted(id, "investigate") || !this.peers(id).some((p) => p.id === peer.id)) return "offline";
    const existing = this.receipt(a, id);
    if (existing && existing.state !== "offline" && existing.state !== "stale") return existing.state;
    if (!a.take({ action: "investigate", incident: id, peer: peer.id })) return "offline";
    const receipt = randomUUID();
    const { db, now } = this.d;
    db.prepare("INSERT OR REPLACE INTO jobs VALUES(?,?,?,?,'queued',?,NULL)").run(this.scope, id, receipt, peer.id, now());
    db.prepare("UPDATE checkpoints SET receipt=?, result='queued', at=? WHERE scope=? AND incident=?").run(receipt, now(), this.scope, id);
    // Queue outside the call turn. Disconnect cancels speech, never the worker.
    const pending = Promise.resolve().then(() => this.run(peer, { incident: id, receipt, question: "investigate" }))
      .catch(() => { /* Storage lost. No completion can be reported. */ })
      .finally(() => { this.running.delete(pending); });
    this.running.add(pending);
    return "queued";
  }

  async idle(): Promise<void> {
    await Promise.all(this.running);
  }

  private resume(a: Access, item: Snapshot): ReturnType<Tools["resume"]> {
    const id = item.id;
    if (!this.readable(a, id)) return "none";
    const { db, now } = this.d;
    const job = this.receipt(a, id);
    const result = job?.state ?? "none";
    const last = db.prepare("SELECT state,receipt,result FROM checkpoints WHERE scope=? AND incident=?").get(this.scope, id);
    const receipt = job?.receipt ?? null;
    db.prepare("INSERT OR REPLACE INTO checkpoints VALUES(?,?,?,?,?,?)").run(this.scope, id, item.state, receipt, result, now());
    if (!last) return "new";
    if (last.state === item.state && last.receipt === receipt && last.result === result) return "unchanged";
    return result;
  }

  tools(): Tools {
    return {
      incidents: (a) => this.d.snapshots().filter((item) => this.readable(a, item.id)),
      peers: (id) => this.peers(id),
      inspect: (id, kind, signal) => this.inspect(id, kind, signal),
      investigate: (a, id, peer) => this.assign(a, id, peer),
      result: (a, id) => this.receipt(a, id)?.state ?? "none",
      resume: (a, item) => this.resume(a, item),
      ack: async (a, id) => {
        if (!this.readable(a, id)) return false;
        const saved = await this.d.commit(id, () => this.readable(a, id) && this.d.permitted(id, "ack") && a.take({ action: "ack", incident: id }));
        if (saved) this.d.db.prepare("UPDATE checkpoints SET state='acknowledged',at=? WHERE scope=? AND incident=?").run(this.d.now(), this.scope, id);
        return saved;
      },
    };
  }
}
