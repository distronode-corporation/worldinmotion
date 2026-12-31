// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { z } from "zod";
import { passes, type Severity } from "./severity.ts";
import { composeParts, LONG_MAX, link, oneLine } from "./text.ts";

/** Most alerts one payload may carry; more is refused as malformed rather than half read. */
export const MAX_ALERTS = 1000;

const Labels = z.record(z.string(), z.string());
const Status = z.enum(["firing", "resolved"]);

/**
 * One alert. Unknown keys are allowed (Grafana adds `values`, `silenceURL`, `dashboardURL` and
 * more), but every key read here must have the type the webhook format gives it.
 */
/**
 * An RFC 3339 time (Grafana's carries an offset and microseconds). One that is not is left out of
 * the message rather than refusing the alert: a time is shown, never needed.
 */
const Time = z.iso.datetime({ offset: true }).optional().catch(undefined);

const AlertSchema = z.looseObject({
  status: Status,
  labels: Labels,
  annotations: Labels.default({}),
  startsAt: Time,
  endsAt: Time,
  generatorURL: z.string().optional(),
});

/**
 * Alertmanager's webhook payload, version 4, and Grafana's webhook contact point, which sends the
 * same shape under its own version `1` (with `orgId`, `title`, `state` and `message` added).
 */
export const WebhookSchema = z.looseObject({
  version: z.enum(["4", "1"]),
  status: Status,
  receiver: z.string(),
  truncatedAlerts: z.number().int().nonnegative().default(0),
  alerts: z.array(AlertSchema).min(1).max(MAX_ALERTS),
});
export type Webhook = z.infer<typeof WebhookSchema>;
type Alert = Webhook["alerts"][number];

/** Labels shown on an alert's first line, when present, after its name and severity. */
const SHOWN_LABELS = ["cluster", "namespace", "service", "job", "instance"];

const LABEL_START = new RegExp(`(^| )(${SHOWN_LABELS.join("|")})=`, "g");

/** Alertmanager's and Grafana's "not ended yet": the zero time, or no time at all. */
function ended(endsAt: string | undefined): string | undefined {
  if (endsAt === undefined || endsAt.startsWith("0001-")) return undefined;
  return endsAt;
}

/** An alert's lines, and the source values they show, uncut (for the secret check). */
function block(a: Alert): { lines: string[]; raw: string[] } {
  const name = a.labels["alertname"] ?? "(no alertname)";
  const sev = a.labels["severity"];
  // The brackets after the name are the severity's place, and the labels follow it: a name must look like neither.
  const named = oneLine(name).replace(LABEL_START, "$1$2 =");
  const shown = SHOWN_LABELS.filter((k) => a.labels[k] !== undefined).map((k) => `${k}=${oneLine(a.labels[k]!)}`);
  const lines = [`- ${a.status.toUpperCase()} ${named}${sev !== undefined ? ` (${oneLine(sev)})` : a.labels["alertname"] !== undefined && named.endsWith(")") ? " (no severity)" : ""}${shown.length === 0 ? "" : ` ${shown.join(" ")}`}`];
  const summary = a.annotations["summary"];
  const description = a.annotations["description"];
  if (summary !== undefined) lines.push(`  summary: ${oneLine(summary, LONG_MAX)}`);
  if (description !== undefined) lines.push(`  description: ${oneLine(description, LONG_MAX)}`);
  const times = [a.startsAt === undefined ? undefined : `since ${oneLine(a.startsAt)}`, a.status === "resolved" && ended(a.endsAt) !== undefined ? `resolved ${oneLine(a.endsAt!)}` : undefined];
  const when = times.filter((t) => t !== undefined);
  if (when.length > 0) lines.push(`  ${when.join(", ")}`);
  const source = link(a.generatorURL);
  if (source !== undefined) lines.push(`  source: ${source}`);
  const raw = [name, sev, ...SHOWN_LABELS.map((k) => a.labels[k]), summary, description, source === undefined ? undefined : a.generatorURL];
  return { lines, raw: raw.filter((v) => v !== undefined) };
}

/**
 * What a payload becomes: the message text, or why there is none. `scan` holds the source values
 * the text shows, before any cut, so the secret check sees a credential that a cut would hide.
 */
export type Rendered = { text: string; what: string; scan: string[] } | { filtered: number };

/**
 * One message for one alert group: a header with the counts, then each alert that passes the
 * severity filter. A group whose every alert is filtered out sends nothing.
 */
export function renderWebhook(w: Webhook, min: Severity): Rendered {
  const kept = w.alerts.filter((a) => passes(a.labels["severity"], min));
  if (kept.length === 0) return { filtered: w.alerts.length };
  const firing = kept.filter((a) => a.status === "firing").length;
  const resolved = kept.length - firing;
  const counts = [firing > 0 ? `FIRING:${firing}` : undefined, resolved > 0 ? `RESOLVED:${resolved}` : undefined].filter((c) => c !== undefined).join(", ");
  const source = w.version === "1" ? "Grafana" : "Alertmanager";
  const what = `${source} alert group [${counts}]`;
  const header = [`[${counts}] ${source} alert, receiver ${oneLine(w.receiver)}`];
  const blocks = kept.map(block);
  const { text, listed } = composeParts(header, blocks.map((b) => b.lines), w.truncatedAlerts);
  // Only what the message shows: a credential in an alert left out is not relayed either.
  return { text, what, scan: [w.receiver, ...blocks.slice(0, listed).flatMap((b) => b.raw)] };
}
