// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { Route } from "./relay.ts";

export const Limits = z.strictObject({
  seconds: z.number().int().min(30).max(180),
  concurrent: z.number().int().min(1).max(8),
  dailyCalls: z.number().int().min(1).max(500),
  centsPerMinute: z.number().int().min(1).max(10000),
  dailyCents: z.number().int().min(1).max(100000),
});
export type Limits = z.infer<typeof Limits>;
export type BudgetOptions = {
  db: DatabaseSync;
  scope: string;
  now: () => number;
  limits: Limits;
  enabled: () => boolean;
  destination?: string;
};
const day = 86_400_000;
const hash = (id: string): string => createHash("sha256").update(id).digest("hex");

export function estimate(ms: number, centsPerMinute: number): { minutes: number; cents: number } {
  const minutes = Math.ceil(ms / 60000);
  return { minutes, cents: minutes * centsPerMinute };
}

/** Single writer, one private database per installation. Reserve full duration at
 * admission so a crash, disconnect or missing usage callback never restores spend. */
export class Budget {
  private readonly d: BudgetOptions;
  readonly seconds: number;
  constructor(d: BudgetOptions) {
    this.d = { ...d, limits: Limits.parse(d.limits) };
    this.seconds = d.limits.seconds;
    d.db.exec(`CREATE TABLE IF NOT EXISTS calls(
      scope TEXT, ticket TEXT PRIMARY KEY, sid TEXT UNIQUE, incident TEXT,
      at INTEGER, until_ms INTEGER, cents INTEGER, claimed INTEGER DEFAULT 0);
      CREATE INDEX IF NOT EXISTS call_scope ON calls(scope, at);
      CREATE TABLE IF NOT EXISTS attempts(scope TEXT, incident TEXT, at INTEGER, count INTEGER, PRIMARY KEY(scope,incident))`);
  }

  private book(sid: string | null, incident: string | null, ring: number): string | undefined {
    const { db, now, limits, scope, enabled } = this.d;
    const at = now();
    if (!enabled()) return;
    db.prepare("DELETE FROM calls WHERE at < ?").run(at - 2 * day);
    const { cents } = estimate((limits.seconds + 30) * 1000, limits.centsPerMinute);
    const ticket = randomUUID();
    // One statement checks and reserves together. A rolling day avoids a midnight burst.
    const result = db.prepare(`INSERT OR IGNORE INTO calls(scope,ticket,sid,incident,at,until_ms,cents)
      SELECT ?,?,?,?,?,?,? FROM (SELECT count(*) AS used, coalesce(sum(cents),0) AS spent,
        count(*) FILTER (WHERE until_ms>?) AS live, count(*) FILTER (WHERE incident=?) AS prior
        FROM calls WHERE scope=? AND at>?) WHERE used < ? AND spent+? <= ? AND live < ? AND prior=0`)
      .run(scope, ticket, sid, incident, at, at + (ring + 30 + limits.seconds) * 1000, cents,
        at, incident, scope, at - day, limits.dailyCalls, cents, limits.dailyCents, limits.concurrent);
    return result.changes ? ticket : undefined;
  }

  /** Count the shared voice and ordinary attempts of one page, even across a restart in the
   * middle of it. An incident that joins late still gets its own allowance. */
  attempt(ids: string[], limit: number): boolean {
    const { db, scope, now } = this.d;
    const at = now();
    db.prepare("DELETE FROM attempts WHERE at < ?").run(at - 2 * day);
    const take = db.prepare(`INSERT INTO attempts VALUES(?,?,?,1) ON CONFLICT(scope,incident)
      DO UPDATE SET count=count+1, at=excluded.at WHERE count<?`);
    return ids.map((id) => take.run(scope, id, at, limit).changes).some(Boolean);
  }

  /** A new page starts with its full allowance, whatever an earlier one for the same incident used. */
  renew(ids: string[]): void {
    const { db, scope } = this.d;
    for (const id of ids) db.prepare("DELETE FROM attempts WHERE scope=? AND incident=?").run(scope, id);
  }

  dial(to: string, incident: string, ring: number): string | undefined {
    if (to !== this.d.destination) return;
    return this.book(null, incident, ring);
  }

  /** The provider refused this dial, so no phone rings and nothing waits for it. Its spend stays reserved. */
  release(ticket: string): void {
    const { db, scope, now } = this.d;
    db.prepare("UPDATE calls SET until_ms=? WHERE scope=? AND ticket=?").run(now(), scope, ticket);
  }

  bind(ticket: string, sid: string): void {
    this.d.db.prepare("UPDATE calls SET sid=? WHERE scope=? AND ticket=? AND sid IS NULL").run(hash(sid), this.d.scope, ticket);
  }

  reserve(call: string, to: string, direction: string): Route | undefined {
    const { scope, now, db, enabled, destination } = this.d;
    const id = hash(call);
    if (direction === "inbound") return this.book(id, null, 0) ? { direction: "inbound" } : undefined;
    if (direction !== "outbound-api" || to !== destination || !enabled()) return;
    const row = db.prepare(`UPDATE calls SET claimed=1 WHERE scope=? AND sid=? AND incident IS NOT NULL
      AND claimed=0 AND until_ms>? RETURNING incident`).get(scope, id, now());
    if (row) return { direction: "outbound", incident: String(row.incident) };
    return;
  }

  finish(call: string): void {
    const { db, scope, now } = this.d;
    db.prepare("UPDATE calls SET until_ms=? WHERE scope=? AND sid=?").run(now(), scope, hash(call));
  }

  remaining(incident: string): number {
    const { db, scope, now } = this.d;
    const row = db.prepare("SELECT max(until_ms) AS deadline FROM calls WHERE scope=? AND incident=?").get(scope, incident)!;
    return Math.max(0, Number(row.deadline) - now());
  }
}
