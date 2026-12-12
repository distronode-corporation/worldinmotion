// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { isSentryResource, parseSentry, renderSentry, ReplayGuard, sentrySignatureMatches, type SentryAlert } from "../src/sentry.ts";
import { LONG_MAX, RELAYED_LINE } from "../src/text.ts";
import { eventAlert, metricAlert, SENTRY_SECRET } from "./helpers.ts";

const sign = (body: string | Uint8Array, secret = SENTRY_SECRET) => createHmac("sha256", secret).update(body).digest("hex");
const bytes = (s: string) => new TextEncoder().encode(s);

describe("Sentry-Hook-Signature", () => {
  it("is the HMAC-SHA256 hex digest of the raw body, keyed with the client secret", () => {
    const body = JSON.stringify(metricAlert());
    expect(sentrySignatureMatches(bytes(body), sign(body), SENTRY_SECRET)).toBe(true);
    expect(sentrySignatureMatches(bytes(body), ` ${sign(body).toUpperCase()} `, SENTRY_SECRET)).toBe(true);
  });

  it("refuses a missing, malformed or wrong signature, another secret, and a re-serialized body", () => {
    const body = JSON.stringify(metricAlert());
    expect(sentrySignatureMatches(bytes(body), undefined, SENTRY_SECRET)).toBe(false);
    expect(sentrySignatureMatches(bytes(body), "", SENTRY_SECRET)).toBe(false);
    expect(sentrySignatureMatches(bytes(body), sign(body).slice(0, 63), SENTRY_SECRET)).toBe(false);
    expect(sentrySignatureMatches(bytes(body), `${sign(body)}00`, SENTRY_SECRET)).toBe(false);
    expect(sentrySignatureMatches(bytes(body), "z".repeat(64), SENTRY_SECRET)).toBe(false);
    expect(sentrySignatureMatches(bytes(body), sign(body, "another-secret-0123456789"), SENTRY_SECRET)).toBe(false);
    expect(sentrySignatureMatches(bytes(`${body} `), sign(body), SENTRY_SECRET)).toBe(false);
    const flipped = sign(body).replace(/^./, (c) => (c === "0" ? "1" : "0"));
    expect(sentrySignatureMatches(bytes(body), flipped, SENTRY_SECRET)).toBe(false);
  });
});

describe("ReplayGuard", () => {
  it("claims each body once within the window, forgets it after, and lets a failed one go again", () => {
    let now = 0;
    const g = new ReplayGuard({ ttlMs: 1000, max: 10, now: () => now });
    const k = ReplayGuard.key(bytes("a"));
    expect(k).toMatch(/^[0-9a-f]{64}$/);
    expect(g.claim(k)).toBe(true);
    expect(g.claim(k)).toBe(false);
    now = 1000;
    expect(g.claim(k)).toBe(true);
    g.release(k);
    expect(g.claim(k)).toBe(true);
  });

  it("keeps at most `max` keys, dropping the oldest", () => {
    const g = new ReplayGuard({ ttlMs: 1_000_000, max: 2, now: () => 0 });
    expect(g.claim("a")).toBe(true);
    expect(g.claim("b")).toBe(true);
    expect(g.claim("c")).toBe(true);
    expect(g.claim("a")).toBe(true);
    expect(g.claim("c")).toBe(false);
  });
});

describe("the resources", () => {
  it("relays issue and metric alerts only", () => {
    expect(isSentryResource("event_alert")).toBe(true);
    expect(isSentryResource("metric_alert")).toBe(true);
    for (const other of ["installation", "issue", "error", "comment", "seer", undefined, "toString"]) expect(isSentryResource(other)).toBe(false);
  });
});

const parsed = (resource: "event_alert" | "metric_alert", body: unknown): SentryAlert => {
  const p = parseSentry(resource, body);
  if (p === undefined) throw new Error("did not parse");
  return p;
};
/** The message without its first line, RELAYED_LINE (checked here). */
const text = (r: ReturnType<typeof renderSentry>): string => {
  if (!("text" in r)) throw new Error("filtered");
  const [first, ...rest] = r.text.split("\n");
  expect(first).toBe(RELAYED_LINE);
  return rest.join("\n");
};

describe("issue alerts", () => {
  it("renders the rule, the event's title, level, environment, culprit and link", () => {
    const r = renderSentry(parsed("event_alert", eventAlert()), "info");
    expect(r).toMatchObject({
      what: "Sentry issue alert",
      text: [
        RELAYED_LINE,
        "[TRIGGERED] Sentry issue alert, rule Very Important Alert!",
        "- ReferenceError: heck is not defined",
        "  level error, environment production, culprit ?(runner)",
        "  source: https://sentry.example/organizations/acme/issues/1117540176/events/e4874d664c3540c1a32eab185f12c5ab/",
      ].join("\n"),
    });
  });

  it("reads the environment from the tags, and leaves out what is missing or of a type it does not know", () => {
    const tagged = eventAlert({ environment: undefined, culprit: null, level: undefined, web_url: "ftp://x", title: undefined });
    expect(text(renderSentry(parsed("event_alert", tagged), "critical")).split("\n")).toEqual(["[TRIGGERED] Sentry issue alert, rule Very Important Alert!", "- (no title)", "  environment production"]);
    const odd = eventAlert({ environment: 7, culprit: ["x"], level: { l: 1 }, tags: "nope", web_url: 1 });
    expect(text(renderSentry(parsed("event_alert", odd), "info")).split("\n")).toEqual(["[TRIGGERED] Sentry issue alert, rule Very Important Alert!", "- ReferenceError: heck is not defined"]);
    const bare = eventAlert({ tags: [["browser", "Chrome"]], environment: null });
    expect(text(renderSentry(parsed("event_alert", bare), "info")).split("\n")[2]).toBe("  level error, culprit ?(runner)");
  });

  it("falls back to the culprit, then the exception or message, when the title is missing", () => {
    const noTitle = eventAlert({ title: undefined });
    expect(text(renderSentry(parsed("event_alert", noTitle), "info")).split("\n")[1]).toBe("- ?(runner)");
    const empty = eventAlert({ title: "" });
    expect(text(renderSentry(parsed("event_alert", empty), "info")).split("\n")[1]).toBe("- ?(runner)");
    const untitled = eventAlert({ title: "<untitled>" });
    expect(text(renderSentry(parsed("event_alert", untitled), "info")).split("\n")[1]).toBe("- ?(runner)");
    const exception = eventAlert({ title: undefined, culprit: null, metadata: { type: "TypeError", value: "boom" } });
    expect(text(renderSentry(parsed("event_alert", exception), "info")).split("\n")[1]).toBe("- TypeError: boom");
    const typeOnly = eventAlert({ title: undefined, culprit: null, metadata: { type: "TypeError" } });
    expect(text(renderSentry(parsed("event_alert", typeOnly), "info")).split("\n")[1]).toBe("- TypeError");
    const valueOnly = eventAlert({ title: undefined, culprit: null, metadata: { value: "boom" } });
    expect(text(renderSentry(parsed("event_alert", valueOnly), "info")).split("\n")[1]).toBe("- boom");
    const message = eventAlert({ title: undefined, culprit: null, metadata: { message: "something broke" } });
    expect(text(renderSentry(parsed("event_alert", message), "info")).split("\n")[1]).toBe("- something broke");
    const bare = eventAlert({ title: undefined, culprit: null });
    expect(text(renderSentry(parsed("event_alert", bare), "info")).split("\n")[1]).toBe("- (no title)");
  });

  it("shows `(no title)` when the metadata is present but holds nothing usable", () => {
    const line = (event: Record<string, unknown>) => text(renderSentry(parsed("event_alert", eventAlert({ title: undefined, culprit: null, ...event })), "info")).split("\n")[1];
    expect(line({ metadata: null })).toBe("- (no title)");
    expect(line({ metadata: {} })).toBe("- (no title)");
    expect(line({ title: "  ", culprit: " ", metadata: { type: " ", value: "", message: "\t" } })).toBe("- (no title)");
    expect(line({ metadata: { type: 1, value: ["boom"], message: { text: "x" } } })).toBe("- (no title)");
    expect(line({ metadata: "TypeError: boom" })).toBe("- (no title)");
  });

  it("renders a test notification, whose event title is Sentry's `<untitled>` placeholder", () => {
    const test = eventAlert({ title: "<untitled>" });
    expect(text(renderSentry(parsed("event_alert", test), "info")).split("\n")).toEqual([
      "[TRIGGERED] Sentry issue alert, rule Very Important Alert!",
      "- ?(runner)",
      "  level error, environment production, culprit ?(runner)",
      "  source: https://sentry.example/organizations/acme/issues/1117540176/events/e4874d664c3540c1a32eab185f12c5ab/",
    ]);
  });

  it("filters by the event's level", () => {
    expect(renderSentry(parsed("event_alert", eventAlert({ level: "warning" })), "error")).toEqual({ filtered: 1 });
    expect("text" in renderSentry(parsed("event_alert", eventAlert({ level: "fatal" })), "critical")).toBe(true);
  });

  it("refuses a body that is not an issue alert", () => {
    expect(parseSentry("event_alert", { ...eventAlert(), action: "created" })).toBeUndefined();
    expect(parseSentry("event_alert", { action: "triggered", data: { event: {} } })).toBeUndefined();
    expect(parseSentry("event_alert", { action: "triggered", data: { triggered_rule: "r" } })).toBeUndefined();
    expect(parseSentry("event_alert", null)).toBeUndefined();
  });
});

describe("metric alerts", () => {
  it("renders the action, the rule, the description and the link", () => {
    expect(renderSentry(parsed("metric_alert", metricAlert()), "info")).toMatchObject({
      what: "Sentry metric alert [CRITICAL]",
      text: [
        RELAYED_LINE,
        "[CRITICAL] Sentry metric alert, rule Too many errors",
        "- Critical: Too many errors",
        "  1000 events in the last 10 minutes Filter: level:error",
        "  source: https://sentry.example/organizations/acme/alerts/1/",
      ].join("\n"),
    });
  });

  it("filters warning and critical by level, never resolved, and cuts long text", () => {
    expect(renderSentry(parsed("metric_alert", metricAlert({ action: "warning" })), "error")).toEqual({ filtered: 1 });
    const resolved = text(renderSentry(parsed("metric_alert", metricAlert({ action: "resolved", description_text: null, web_url: null })), "critical"));
    expect(resolved.split("\n")).toEqual(["[RESOLVED] Sentry metric alert, rule Too many errors", "- Critical: Too many errors"]);
    const long = text(renderSentry(parsed("metric_alert", metricAlert({ description_title: "t".repeat(5000) })), "info"));
    expect(long.split("\n")[1]).toBe(`- ${"t".repeat(LONG_MAX - 3)}...`);
  });

  it("refuses a body that is not a metric alert", () => {
    expect(parseSentry("metric_alert", metricAlert({ action: "triggered" }))).toBeUndefined();
    expect(parseSentry("metric_alert", { action: "critical", data: { description_title: "t", metric_alert: {} } })).toBeUndefined();
    expect(parseSentry("metric_alert", { action: "critical", data: { metric_alert: { alert_rule: { name: "r" } } } })).toBeUndefined();
  });
});
