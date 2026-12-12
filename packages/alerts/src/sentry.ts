// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { Rendered } from "./alertmanager.ts";
import { passes, type Severity } from "./severity.ts";
import { compose, LONG_MAX, link, oneLine } from "./text.ts";

/**
 * Checks `Sentry-Hook-Signature`: the HMAC-SHA256 hex digest of the raw body as received, keyed
 * with the integration's client secret. The digest is compared in constant time; a header that is
 * not 64 hex digits is refused before comparing, which tells a caller nothing it did not know.
 */
export function sentrySignatureMatches(body: Uint8Array, header: string | undefined, secret: string): boolean {
  const presented = (header ?? "").trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(presented)) return false;
  const expected = createHmac("sha256", secret).update(body).digest("hex");
  return timingSafeEqual(Buffer.from(expected, "utf8"), Buffer.from(presented, "utf8"));
}

/**
 * Remembers the digests of recently delivered Sentry bodies, so a captured request replayed
 * against the receiver is not delivered twice. Sentry's `Sentry-Hook-Timestamp` header is not
 * covered by the signature, so it cannot prove freshness; the body can.
 */
export class ReplayGuard {
  private readonly seen = new Map<string, number>();
  private readonly ttlMs: number;
  private readonly max: number;
  private readonly now: () => number;

  constructor(opts: { ttlMs: number; max: number; now: () => number }) {
    this.ttlMs = opts.ttlMs;
    this.max = opts.max;
    this.now = opts.now;
  }

  /** The key for a body. */
  static key(body: Uint8Array): string {
    return createHash("sha256").update(body).digest("hex");
  }

  /** Records `key`, or returns false when it was recorded within the window. */
  claim(key: string): boolean {
    const now = this.now();
    // Entries are in insertion order, so the expired ones are at the front.
    for (const [k, until] of this.seen) {
      if (until > now) break;
      this.seen.delete(k);
    }
    if (this.seen.has(key)) return false;
    if (this.seen.size >= this.max) this.seen.delete(this.seen.keys().next().value!);
    this.seen.set(key, now + this.ttlMs);
    return true;
  }

  /** Forgets `key`, so a request whose delivery failed is delivered when Sentry sends it again. */
  release(key: string): void {
    this.seen.delete(key);
  }
}

const Text = z.string();
/**
 * A field only shown, never needed: a type Sentry did not document reads as absent rather than
 * refusing the whole alert.
 */
const Optional = z.string().nullish().catch(undefined);

/** An issue alert (`Sentry-Hook-Resource: event_alert`). Unknown keys are allowed. */
const EventAlertSchema = z.looseObject({
  action: z.literal("triggered"),
  data: z.looseObject({
    triggered_rule: Text,
    event: z.looseObject({
      title: Optional,
      level: Optional,
      culprit: Optional,
      // The exception, or the message, Sentry records for the event; used when the
      // title is missing, empty, or Sentry's own `<untitled>` placeholder.
      metadata: z.looseObject({ type: Optional, value: Optional, message: Optional }).nullish().catch(undefined),
      environment: Optional,
      web_url: Optional,
      // `[key, value]` pairs; Sentry sends `environment` here too.
      tags: z.array(z.tuple([z.string(), z.string()])).nullish().catch(undefined),
    }),
  }),
});

/** A metric alert (`Sentry-Hook-Resource: metric_alert`). Unknown keys are allowed. */
const MetricAlertSchema = z.looseObject({
  action: z.enum(["critical", "warning", "resolved"]),
  data: z.looseObject({
    description_title: Text,
    description_text: Optional,
    web_url: Optional,
    metric_alert: z.looseObject({
      alert_rule: z.looseObject({ name: Text }),
    }),
  }),
});

/** The Sentry resources wim alerts relays; every other one is acknowledged and dropped. */
export const SENTRY_RESOURCES = ["event_alert", "metric_alert"] as const;
export type SentryResource = (typeof SENTRY_RESOURCES)[number];

export function isSentryResource(value: string | undefined): value is SentryResource {
  return (SENTRY_RESOURCES as readonly (string | undefined)[]).includes(value);
}

/** Validates a parsed body for its resource; undefined when it does not fit. */
export function parseSentry(resource: SentryResource, body: unknown): SentryAlert | undefined {
  if (resource === "event_alert") {
    const r = EventAlertSchema.safeParse(body);
    return r.success ? { resource, alert: r.data } : undefined;
  }
  const r = MetricAlertSchema.safeParse(body);
  return r.success ? { resource, alert: r.data } : undefined;
}

export type SentryAlert =
  | { resource: "event_alert"; alert: z.infer<typeof EventAlertSchema> }
  | { resource: "metric_alert"; alert: z.infer<typeof MetricAlertSchema> };

type SentryEvent = z.infer<typeof EventAlertSchema>["data"]["event"];

/**
 * The line an issue alert shows for its event. Sentry gives the title, except for a
 * test notification, whose event has no title at all: the title is then the event's
 * culprit, else the exception type and value, or the message, from its metadata, else
 * `(no title)`. An empty title and Sentry's own `<untitled>` placeholder count as no title.
 */
function eventTitle(event: SentryEvent): string {
  const title = event.title?.trim();
  if (title !== undefined && title !== "" && title !== "<untitled>") return title;
  const culprit = event.culprit?.trim();
  if (culprit !== undefined && culprit !== "") return culprit;
  const metadata = event.metadata;
  if (metadata !== undefined && metadata !== null) {
    const type = metadata.type?.trim();
    const value = metadata.value?.trim();
    if (type !== undefined && type !== "" && value !== undefined && value !== "") return `${type}: ${value}`;
    if (type !== undefined && type !== "") return type;
    if (value !== undefined && value !== "") return value;
    const message = metadata.message?.trim();
    if (message !== undefined && message !== "") return message;
  }
  return "(no title)";
}

function tag(tags: readonly (readonly [string, string])[] | null | undefined, key: string): string | undefined {
  return tags?.find(([k]) => k === key)?.[1];
}

/** One message for one Sentry alert, unless the severity filter drops it. */
export function renderSentry(s: SentryAlert, min: Severity): Rendered {
  if (s.resource === "event_alert") {
    const { triggered_rule: rule, event } = s.alert.data;
    const level = event.level ?? undefined;
    if (!passes(level, min)) return { filtered: 1 };
    const environment = event.environment ?? tag(event.tags, "environment");
    const facts = [
      level === undefined ? undefined : `level ${oneLine(level)}`,
      environment === undefined ? undefined : `environment ${oneLine(environment)}`,
      event.culprit === undefined || event.culprit === null ? undefined : `culprit ${oneLine(event.culprit)}`,
    ].filter((f) => f !== undefined);
    const title = eventTitle(event);
    const lines = [`- ${oneLine(title, LONG_MAX)}`];
    if (facts.length > 0) lines.push(`  ${facts.join(", ")}`);
    const url = link(event.web_url);
    if (url !== undefined) lines.push(`  source: ${url}`);
    const scan = [rule, title, level, environment, event.culprit, url === undefined ? undefined : event.web_url];
    return {
      text: compose([`[TRIGGERED] Sentry issue alert, rule ${oneLine(rule)}`], [lines]),
      what: "Sentry issue alert",
      scan: scan.filter((v): v is string => typeof v === "string"),
    };
  }
  const { action, data } = s.alert;
  // A resolved alert says nothing of the level it had, so it is never filtered out.
  if (action !== "resolved" && !passes(action, min)) return { filtered: 1 };
  const lines = [`- ${oneLine(data.description_title, LONG_MAX)}`];
  if (data.description_text !== undefined && data.description_text !== null) lines.push(`  ${oneLine(data.description_text, LONG_MAX)}`);
  const url = link(data.web_url);
  if (url !== undefined) lines.push(`  source: ${url}`);
  const header = `[${action.toUpperCase()}] Sentry metric alert, rule ${oneLine(data.metric_alert.alert_rule.name)}`;
  const scan = [data.metric_alert.alert_rule.name, data.description_title, data.description_text, url === undefined ? undefined : data.web_url];
  return { text: compose([header], [lines]), what: `Sentry metric alert [${action.toUpperCase()}]`, scan: scan.filter((v): v is string => typeof v === "string") };
}
