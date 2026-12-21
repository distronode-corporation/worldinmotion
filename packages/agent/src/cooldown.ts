// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// The quota cooldown of the CLI runners: once a CLI reports a quota or rate limit, the runner
// refuses jobs as busy for a while without starting the CLI, so a peer retrying does not spend
// what is left. The end time is on disk, like the daily ledger, so a new runner process (one per
// job) sees it.

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const MINUTE_MS = 60_000;

/** Reads and starts a cooldown kept in one JSON file: `{"until": <epoch ms>}`. */
export class Cooldown {
  private readonly path: string;
  private readonly minutes: number;
  private readonly now: () => number;

  constructor(path: string, minutes: number, now: () => number) {
    this.path = path;
    this.minutes = minutes;
    this.now = now;
  }

  /**
   * Milliseconds left, or 0 when no cooldown is running. A file that cannot be read as one starts
   * a fresh cooldown, so a corrupt file never lifts it, and the next one written ends it in time.
   */
  async remaining(): Promise<number> {
    let raw: string;
    try {
      raw = await readFile(this.path, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return 0;
      throw err;
    }
    let until: unknown;
    try {
      until = (JSON.parse(raw) as { until?: unknown } | null)?.until;
    } catch {
      until = undefined;
    }
    if (typeof until !== "number" || !Number.isFinite(until)) return this.start();
    // Never longer than one cooldown from now, so a shortened setting (or a clock set back) applies:
    // the earlier end is written back, so it is the one the next job sees.
    const now = this.now();
    if (until - now > this.minutes * MINUTE_MS) return this.start();
    return Math.max(0, until - now);
  }

  /** Starts (or restarts) the cooldown now and returns its length in milliseconds. */
  async start(): Promise<number> {
    const ms = this.minutes * MINUTE_MS;
    await mkdir(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.${process.pid}.tmp`;
    await writeFile(tmp, `${JSON.stringify({ until: this.now() + ms })}\n`, { mode: 0o600 });
    await rename(tmp, this.path);
    return ms;
  }
}
