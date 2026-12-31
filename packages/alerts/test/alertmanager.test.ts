// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";
import { MAX_ALERTS, renderWebhook, WebhookSchema, type Rendered } from "../src/alertmanager.ts";
import { LONG_MAX, RELAYED_LINE } from "../src/text.ts";
import { amPayload, grafanaPayload } from "./helpers.ts";

const parse = (v: unknown) => WebhookSchema.parse(v);
/** The message without its first line, RELAYED_LINE (checked here). */
const text = (r: Rendered): string => {
  if (!("text" in r)) throw new Error("filtered");
  const [first, ...rest] = r.text.split("\n");
  expect(first).toBe(RELAYED_LINE);
  return rest.join("\n");
};

function alert(over: Record<string, unknown> = {}, labels: Record<string, string> = {}): Record<string, unknown> {
  return { status: "firing", labels: { alertname: "A", ...labels }, annotations: {}, ...over };
}

describe("Alertmanager webhook v4", () => {
  it("renders a firing group: counts, name, severity, the shown labels, summary, description, time and source", () => {
    const r = renderWebhook(parse(amPayload()), "info");
    expect(r).toMatchObject({
      what: "Alertmanager alert group [FIRING:1]",
      text: [
        RELAYED_LINE,
        "[FIRING:1] Alertmanager alert, receiver wim",
        "- FIRING HighLatency (critical) cluster=prod service=api",
        "  summary: p99 latency above 2s",
        "  description: The api p99 has been over 2s\\nfor 10 minutes.",
        "  since 2026-12-07T20:00:00Z",
        "  source: http://prometheus.example:9090/graph?g0.expr=latency",
      ].join("\n"),
    });
  });

  it("keeps a name that ends in brackets out of the severity's place", () => {
    const line = (labels: Record<string, string>) => text(renderWebhook(parse(amPayload({ alerts: [alert({}, labels)] })), "info")).split("\n")[1];
    expect(line({ alertname: "Db (critical)", job: "x" })).toBe("- FIRING Db (critical) (no severity) job=x");
    expect(line({ alertname: "Db (critical)", severity: "warning" })).toBe("- FIRING Db (critical) (warning)");
    expect(line({ alertname: "Db" })).toBe("- FIRING Db");
    // As it is shown: trimmed, and with nothing in it that looks like a label.
    expect(line({ alertname: "Db (critical) " })).toBe("- FIRING Db (critical) (no severity)");
    expect(line({ alertname: "Disk (critical) job=backup", severity: "warning", job: "x" })).toBe("- FIRING Disk (critical) job =backup (warning) job=x");
    expect(line({ alertname: "job=backup stalled", severity: "critical", job: "x" })).toBe("- FIRING job =backup stalled (critical) job=x");
    expect(line({ alertname: "A\tservice=a job=b cluster=c" })).toBe("- FIRING A service =a job =b cluster =c");
  });

  it("renders a resolved group with its end time", () => {
    const resolved = amPayload({
      status: "resolved",
      alerts: [alert({ status: "resolved", startsAt: "2026-12-07T20:00:00Z", endsAt: "2026-12-07T20:30:00Z" }, { severity: "warning", namespace: "web", job: "api", instance: "10.0.0.1:9100" })],
    });
    expect(text(renderWebhook(parse(resolved), "info")).split("\n")).toEqual([
      "[RESOLVED:1] Alertmanager alert, receiver wim",
      "- RESOLVED A (warning) namespace=web job=api instance=10.0.0.1:9100",
      "  since 2026-12-07T20:00:00Z, resolved 2026-12-07T20:30:00Z",
    ]);
  });

  it("counts firing and resolved alerts in a mixed group, and leaves out what it does not have", () => {
    const mixed = amPayload({ alerts: [alert({}, { alertname: "One" }), alert({ status: "resolved", endsAt: "0001-01-01T00:00:00Z" }), alert({ status: "resolved" })] });
    const lines = text(renderWebhook(parse(mixed), "info")).split("\n");
    expect(lines).toEqual(["[FIRING:1, RESOLVED:2] Alertmanager alert, receiver wim", "- FIRING One", "- RESOLVED A", "- RESOLVED A"]);
  });

  it("names an alert without an alertname, and drops a source that is not an http link", () => {
    const odd = amPayload({ alerts: [{ status: "firing", labels: {}, generatorURL: "javascript:alert(1)" }] });
    expect(text(renderWebhook(parse(odd), "info"))).toBe("[FIRING:1] Alertmanager alert, receiver wim\n- FIRING (no alertname)");
  });

  it("filters by severity, per alert, and sends nothing when every alert is filtered", () => {
    const group = amPayload({ alerts: [alert({}, { alertname: "Low", severity: "info" }), alert({}, { alertname: "Hi", severity: "critical" }), alert({}, { alertname: "None" })] });
    const lines = text(renderWebhook(parse(group), "error")).split("\n");
    expect(lines).toEqual(["[FIRING:2] Alertmanager alert, receiver wim", "- FIRING Hi (critical)", "- FIRING None"]);
    const quiet = amPayload({ alerts: [alert({}, { severity: "info" }), alert({ status: "resolved" }, { severity: "warning" })] });
    expect(renderWebhook(parse(quiet), "critical")).toEqual({ filtered: 2 });
  });

  it("truncates long values and counts alerts cut by the sender", () => {
    const long = amPayload({ truncatedAlerts: 3, alerts: [alert({ annotations: { summary: "s".repeat(5000) } }, { cluster: "c".repeat(500) })] });
    const lines = text(renderWebhook(parse(long), "info")).split("\n");
    expect(lines[1]).toBe(`- FIRING A cluster=${"c".repeat(197)}...`);
    expect(lines[2]).toBe(`  summary: ${"s".repeat(LONG_MAX - 3)}...`);
    expect(lines[3]).toBe("...and 3 more (3 cut by the sender)");
  });

  it("leaves out a time that is not RFC 3339, and a link carrying credentials, rather than refusing the alert", () => {
    const odd = amPayload({ alerts: [alert({ status: "resolved", startsAt: "yesterday", endsAt: 7, generatorURL: "https://user:pw@prom.example/graph" })] });
    expect(text(renderWebhook(parse(odd), "info")).split("\n")).toEqual(["[RESOLVED:1] Alertmanager alert, receiver wim", "- RESOLVED A"]);
  });

  it("keeps every line one line, whatever the labels hold", () => {
    const hostile = amPayload({ receiver: "a\nb", alerts: [alert({ annotations: { summary: "x\n- FIRING forged\u0007" } }, { alertname: "N\r\nM" })] });
    const lines = text(renderWebhook(parse(hostile), "info")).split("\n");
    expect(lines).toEqual(["[FIRING:1] Alertmanager alert, receiver a b", "- FIRING N<U+000D> M", "  summary: x - FIRING forged<U+0007>"]);
  });
});

describe("Grafana's webhook contact point", () => {
  it("is read as the same shape under version 1, with its extra keys ignored", () => {
    const r = renderWebhook(parse(grafanaPayload()), "info");
    expect(r).toMatchObject({
      what: "Grafana alert group [FIRING:1]",
      text: [
        RELAYED_LINE,
        "[FIRING:1] Grafana alert, receiver My Super Webhook",
        "- FIRING High memory usage",
        "  summary: This alert was triggered for zone us-1",
        "  description: The system has high memory usage",
        "  since 2021-10-12T09:51:03.157076+02:00",
        "  source: https://play.grafana.org/alerting/1afz29v7z/edit",
      ].join("\n"),
    });
  });
});

describe("the payload schema", () => {
  it("refuses other versions, statuses and wrong types", () => {
    expect(WebhookSchema.safeParse(amPayload({ version: "3" })).success).toBe(false);
    expect(WebhookSchema.safeParse(amPayload({ version: 4 })).success).toBe(false);
    expect(WebhookSchema.safeParse(amPayload({ status: "pending" })).success).toBe(false);
    expect(WebhookSchema.safeParse(amPayload({ receiver: 1 })).success).toBe(false);
    expect(WebhookSchema.safeParse(amPayload({ alerts: [] })).success).toBe(false);
    expect(WebhookSchema.safeParse(amPayload({ alerts: [alert({}, { n: 1 as unknown as string })] })).success).toBe(false);
    expect(WebhookSchema.safeParse(amPayload({ alerts: [alert({ annotations: { a: ["x"] } })] })).success).toBe(false);
    expect(WebhookSchema.safeParse(amPayload({ truncatedAlerts: -1 })).success).toBe(false);
    expect(WebhookSchema.safeParse(amPayload({ alerts: Array.from({ length: MAX_ALERTS + 1 }, () => alert()) })).success).toBe(false);
    expect(WebhookSchema.safeParse(null).success).toBe(false);
    expect(WebhookSchema.safeParse([]).success).toBe(false);
  });

  it("defaults what Alertmanager may leave out", () => {
    const minimal = parse({ version: "4", status: "firing", receiver: "r", alerts: [{ status: "firing", labels: {} }] });
    expect(minimal.truncatedAlerts).toBe(0);
    expect(minimal.alerts[0]!.annotations).toEqual({});
  });
});
