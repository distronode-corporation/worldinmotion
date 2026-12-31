// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// What waits in a session for a night watch check-in (docs/night-watch.md): the relayed items it
// holds unread, each as a number, a group and how bad it says it is. No text leaves here.

import { severityOf, SEVERITIES, type Severity } from "@worldinmotion/alerts";
import type { Arrival, Arrivals } from "@worldinmotion/nightwatch";
import type { FsEnv } from "./fsx.ts";
import { HeldBox } from "./held.ts";
import type { MeshFiles } from "./mesh.ts";
import { readPauses } from "./pauses.ts";
import { isTrusted } from "./render.ts";
import { listSessions, SessionFiles } from "./session.ts";
import { Spool, type SpoolItem } from "./spool.ts";

/** The text inside an item's frame: a peer's text never holds the frame's own marker. */
const textOf = (rendered: string): string => /^<<<wim-text \S+>>>\n([\s\S]*)\n<<<wim-end \S+>>>$/m.exec(rendered)?.[1] ?? "";

/**
 * The severity words where `wim alerts` writes one: a firing alert's brackets, a Sentry issue's
 * level, a metric alert's action. A resolved alert has none that counts.
 */
function alertLevel(text: string): Severity | undefined {
  const words = text.split("\n").flatMap((line) =>
    line.startsWith("- FIRING ") ? [...line.matchAll(/\(([^()]+)\)/g)].map((m) => m[1]!) : [/^ {2}level (\S+?)(?:,|$)/.exec(line)?.[1], /^\[(\w+)\] Sentry metric alert/.exec(line)?.[1]],
  );
  const levels = words.map((w) => SEVERITIES.indexOf(severityOf(w)!));
  return SEVERITIES[Math.max(-1, ...levels)];
}

/** What one relayed item is. A CI notice that says it failed counts as critical, any other one says nothing. */
export function arrivalOf(i: SpoolItem): Arrival {
  const text = textOf(i.rendered);
  const name = i.from.split("@")[0];
  // A signed CI notice comes from no device; `wim ci` and `wim alerts` run as these names unless told otherwise.
  const group = i.device === "" || name === "ci" ? "ci" : name === "alerts" ? "alert" : "other";
  const level = group !== "ci" ? alertLevel(text) : /\bfail(ed|ure)\b/i.test(text) ? "critical" : undefined;
  return { cursor: i.cursor, group, ...(level === undefined ? {} : { level }) };
}

/**
 * The relayed items that wait unread in the running session named `name`, only those the person's
 * trust covers now and the breaker does not pause; undefined while no session runs under the name.
 */
export async function arrivalsFor(mesh: MeshFiles, name: string, env: FsEnv, now: () => number): Promise<Arrivals | undefined> {
  for (const sid of await listSessions(mesh)) {
    const files = new SessionFiles(mesh, sid, env);
    const state = await files.load();
    if (state?.name !== name || !((await files.isLiveElsewhere()) || (await files.holds()))) continue;
    const config = await mesh.loadConfig();
    const paused = new Set((await readPauses(files.breakerPath, now())).map((p) => p.peer));
    const spool = new Spool(files.spoolDir, env, 0);
    const items = [...(await spool.relayed()), ...(await spool.unread())].filter((i) => i.relayed === true && (i.device === "" || (isTrusted(config, i.device) && !paused.has(i.device))));
    return { session: sid, items: items.map(arrivalOf), held: (await new HeldBox(files.heldDir, env).list()).length };
  }
  return undefined;
}
