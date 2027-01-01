// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { DurableObject } from "cloudflare:workers";
import { b64u, randomBytes } from "@worldinmotion/protocol";
import type { Env } from "./config.ts";

/** The registry object's name: there is one for the whole Worker. */
export const REGISTRY_NAME = "registry";

/** Starts the id of a mesh from before places had one, given to it when it is deleted. */
export const UNPLACED = "old:";

/**
 * How many meshes the relay holds, for the `WIM_MAX_MESHES` cap. A mesh object calls it only on
 * a `create` (`reserve` first, `release` if that create then fails) and when it deletes an
 * expired mesh (`release`), never per message. It counts meshes created since it was added; a
 * mesh created by an earlier version is not counted, and its deletion never takes the count below the
 * places that have an id.
 *
 * It also keeps the relay's secret for source keys (`sourceSecret`), which each Worker isolate
 * reads once.
 */
export class MeshRegistry extends DurableObject<Env> {
  private count(): number {
    const sql = this.ctx.storage.sql;
    sql.exec("CREATE TABLE IF NOT EXISTS meshes (id INTEGER PRIMARY KEY CHECK (id = 0), n INTEGER NOT NULL)");
    const row = sql.exec<{ n: number }>("SELECT n FROM meshes WHERE id = 0").toArray()[0];
    return row === undefined ? 0 : row.n;
  }

  private set(n: number): void {
    this.ctx.storage.sql.exec("INSERT INTO meshes (id, n) VALUES (0, ?) ON CONFLICT (id) DO UPDATE SET n = excluded.n", n);
  }

  /** Counts one more mesh, by the id of its place, if fewer than `max` are held (`null`: no cap). Returns whether it did. */
  reserve(max: number | null, id: string): boolean {
    const n = this.count();
    if (max !== null && n >= max) return false;
    this.ctx.storage.transactionSync(() => {
      this.ids("places").exec("INSERT INTO places (id) VALUES (?)", id);
      this.set(n + 1);
    });
    return true;
  }

  private ids(table: "places" | "released"): SqlStorage {
    const sql = this.ctx.storage.sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS ${table} (id TEXT PRIMARY KEY)`);
    return sql;
  }

  /**
   * The secret source keys are made under: 32 random bytes (base64url), made on first use and
   * kept for good, so every isolate keys an address the same way and no operator has to set one.
   */
  sourceSecret(): string {
    const sql = this.ctx.storage.sql;
    sql.exec("CREATE TABLE IF NOT EXISTS secrets (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
    sql.exec("INSERT INTO secrets (k, v) VALUES ('source', ?) ON CONFLICT (k) DO NOTHING", b64u.encode(randomBytes(32)));
    return sql.exec<{ v: string }>("SELECT v FROM secrets WHERE k = 'source'").one().v;
  }

  /**
   * Gives a place back: of a create that made no mesh, or of a mesh that was deleted. An object that
   * did not hear the answer tells of it again, however late, so each id counts once: a place while it is
   * held, and for a mesh from before places had ids the first time (those ids are kept for good; there
   * is at most one for each such mesh).
   */
  release(id: string): void {
    this.ctx.storage.transactionSync(() => {
      const gone = id.startsWith(UNPLACED)
        ? this.ids("released").exec("INSERT INTO released (id) VALUES (?) ON CONFLICT (id) DO NOTHING RETURNING id", id)
        : this.ids("places").exec("DELETE FROM places WHERE id = ? RETURNING id", id);
      if (gone.toArray().length === 0) return;
      // Whether a mesh without a place was ever counted is not known: the places held are, and stay.
      const held = this.ids("places").exec<{ n: number }>("SELECT COUNT(*) AS n FROM places").one().n;
      this.set(Math.max(held, this.count() - 1));
    });
  }
}
