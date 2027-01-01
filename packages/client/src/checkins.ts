// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// What waits in a session for a night watch check-in (docs/night-watch.md): the relayed items it
// holds unread, each as a number, a group and how bad it says it is. No text leaves here.

import { RELAYED_LINE, severityOf, SEVERITIES, type Severity } from "@worldinmotion/alerts";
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

/** Where the labels begin on a firing alert's line: what follows is the alert's, whatever it holds. */
const LABELS = / (?:cluster|namespace|service|job|instance)=/;

/**
 * The severity `wim alerts` wrote, read only from the place it has in each of its three messages, so
 * that a word in an alert's name, labels or text is not taken for one. A resolved alert has none.
 */
function alertLevel(text: string): Severity | undefined {
  const [first, head = "", ...lines] = text.split("\n");
  if (first !== RELAYED_LINE) return undefined;
  const metric = /^\[(\w+)\] Sentry metric alert, /.exec(head);
  const words = metric !== null
    ? [metric[1]]
    : head.startsWith("[TRIGGERED] Sentry issue alert, ")
      ? [/^ {2}level (\S+?)(?:,|$)/.exec(lines[1] ?? "")?.[1]]
      : lines.filter((l) => l.startsWith("- FIRING ")).map((l) => / \(([^()]+)\)$/.exec(l.split(LABELS, 1)[0]!)?.[1]);
  return SEVERITIES[Math.max(-1, ...words.map((w) => SEVERITIES.indexOf(severityOf(w)!)))];
}

/**
 * The texts that the GitHub action and the GitLab component send (packaging/github-action/notify.mjs,
 * packaging/gitlab-component), which say how the run went in the last words before the URL. The names
 * of a branch, a workflow or a project come before that, whatever they hold. Such a text begins with
 * the project, and its URL is a run's of that same project, so a text a person wrote is not taken for one.
 */
const CI_OUTCOME = /^(\S+): (?:.* run [\d?]+(?: \(attempt \d+\))? on .+ finished(?:: ([\w-]+))?\. https?:\/\/\S+\/\1\/actions\/runs\/\d*|pipeline \d+ on .+ (passed|failed)\. https?:\/\/\S+\/\1\/(?:-\/)?pipelines\/\d+)\s*$/;

/** The longest text, in characters, that CI_OUTCOME is used on: a crafted one takes it time that grows with the cube of the length. */
export const CI_TEXT_MAX = 2048;

/** Whether a CI notice says that the run failed; a text of another form, or a longer one, is searched for the word. */
function ciFailed(text: string): boolean {
  const own = text.length > CI_TEXT_MAX ? null : CI_OUTCOME.exec(text);
  return /\bfail(ed|ure)\b/i.test(own === null ? text : (own[2] ?? own[3] ?? ""));
}

/** What one relayed item is. A CI notice that says it failed counts as critical; only an alert has another severity. */
export function arrivalOf(i: SpoolItem): Arrival {
  const text = textOf(i.rendered);
  const name = i.from.split("@")[0];
  // A signed CI notice comes from no device; `wim ci` and `wim alerts` run as these names unless told otherwise.
  const group = i.device === "" || name === "ci" ? "ci" : name === "alerts" ? "alert" : "other";
  const level = group === "alert" ? alertLevel(text) : group === "ci" && ciFailed(text) ? "critical" : undefined;
  return { id: i.id, group, ...(level === undefined ? {} : { level }) };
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
    const { waiting, ids, whole } = await new Spool(files.spoolDir, env, 0).relayedNow();
    const items = waiting.filter((i) => (i.device === "" || (isTrusted(config, i.device) && !paused.has(i.device))));
    return { session: sid, items: items.map(arrivalOf), ids, whole, held: (await new HeldBox(files.heldDir, env).list()).length };
  }
  return undefined;
}
