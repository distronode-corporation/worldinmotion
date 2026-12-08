// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { selfSignedCert } from "@worldinmotion/relay-node";
import { onTestFinished } from "vitest";
import type { AlertsIO, Delivery } from "../src/server.ts";

/** Made per run, so no token-shaped value is committed. */
export const TOKEN = randomBytes(16).toString("hex");

/** Waits until `check` returns something other than undefined, or fails after `ms`. */
export async function until<T>(check: () => T | undefined, ms = 2000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = check();
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** Records what the receiver delivers and logs; answers with `delivery` (or throws `error`). */
export class Recorder implements AlertsIO {
  readonly sent: string[] = [];
  readonly logs: string[] = [];
  delivery: Delivery = { delivered: true, results: [{ to: "ops@laptop", status: "routed" }] };
  error: Error | undefined;
  /** When set, each delivery waits for it. */
  gate: Promise<void> | undefined;

  async deliver(text: string): Promise<Delivery> {
    if (this.gate !== undefined) await this.gate;
    if (this.error !== undefined) throw this.error;
    this.sent.push(text);
    return this.delivery;
  }

  log(line: string): void {
    this.logs.push(line);
  }
}

/** A self-signed certificate for localhost, written to a scratch directory removed after the test. */
export function selfSignedTls(): { certPath: string; keyPath: string; cert: Buffer; key: Buffer } {
  const root = process.env["WIM_TEST_TMP"] || tmpdir();
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, "wim-alerts-tls-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const certPath = join(dir, "cert.pem");
  const keyPath = join(dir, "key.pem");
  const made = selfSignedCert(["localhost", "127.0.0.1"], new Date());
  writeFileSync(keyPath, made.key, { mode: 0o600 });
  writeFileSync(certPath, made.cert);
  return { certPath, keyPath, cert: readFileSync(certPath), key: readFileSync(keyPath) };
}

/** An Alertmanager v4 payload as Alertmanager sends it, with `over` merged in. */
export function amPayload(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: "4",
    groupKey: '{}:{alertname="HighLatency"}',
    truncatedAlerts: 0,
    status: "firing",
    receiver: "wim",
    groupLabels: { alertname: "HighLatency" },
    commonLabels: { alertname: "HighLatency", severity: "critical" },
    commonAnnotations: {},
    externalURL: "http://alertmanager.example:9093",
    alerts: [
      {
        status: "firing",
        labels: { alertname: "HighLatency", severity: "critical", cluster: "prod", service: "api", pod: "api-1" },
        annotations: { summary: "p99 latency above 2s", description: "The api p99 has been over 2s\\nfor 10 minutes." },
        startsAt: "2026-12-07T20:00:00Z",
        endsAt: "0001-01-01T00:00:00Z",
        generatorURL: "http://prometheus.example:9090/graph?g0.expr=latency",
        fingerprint: "c6eadffa33fcdf37",
      },
    ],
    ...over,
  };
}

/** Grafana's webhook contact point payload (from Grafana's documentation), with `over` merged in. */
export function grafanaPayload(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    receiver: "My Super Webhook",
    status: "firing",
    orgId: 1,
    alerts: [
      {
        status: "firing",
        labels: { alertname: "High memory usage", team: "blue", zone: "us-1" },
        annotations: { description: "The system has high memory usage", runbook_url: "https://myrunbook.com/runbook/1234", summary: "This alert was triggered for zone us-1" },
        startsAt: "2021-10-12T09:51:03.157076+02:00",
        endsAt: "0001-01-01T00:00:00Z",
        generatorURL: "https://play.grafana.org/alerting/1afz29v7z/edit",
        fingerprint: "c6eadffa33fcdf37",
        silenceURL: "https://play.grafana.org/alerting/silence/new?alertmanager=grafana",
        dashboardURL: "",
        panelURL: "",
        values: { B: 44.23943737541908, C: 1 },
      },
    ],
    groupLabels: {},
    commonLabels: { team: "blue" },
    commonAnnotations: {},
    externalURL: "https://play.grafana.org/",
    version: "1",
    groupKey: "{}:{}",
    truncatedAlerts: 0,
    title: "[FIRING:1]  (blue)",
    state: "alerting",
    message: "**Firing**\n\nLabels:\n - alertname = T2",
    ...over,
  };
}

export const SENTRY_SECRET = randomBytes(16).toString("hex");

/**
 * A Sentry issue alert (`Sentry-Hook-Resource: event_alert`) in the shape Sentry's webhook
 * documentation gives, cut to the keys that matter plus a few it carries anyway; `event` keys in
 * `over` replace the event's (undefined deletes one).
 */
export function eventAlert(over: Record<string, unknown> = {}): Record<string, unknown> {
  const event: Record<string, unknown> = {
    event_id: "e4874d664c3540c1a32eab185f12c5ab",
    issue_id: "1117540176",
    level: "error",
    culprit: "?(runner)",
    environment: "production",
    platform: "javascript",
    title: "ReferenceError: heck is not defined",
    tags: [
      ["browser", "Chrome 75.0.3770"],
      ["environment", "production"],
      ["level", "error"],
    ],
    url: "https://sentry.example/api/0/projects/acme/front-end/events/e4874d664c3540c1a32eab185f12c5ab/",
    web_url: "https://sentry.example/organizations/acme/issues/1117540176/events/e4874d664c3540c1a32eab185f12c5ab/",
    issue_url: "https://sentry.example/api/0/issues/1117540176/",
  };
  for (const [k, v] of Object.entries(over)) {
    if (v === undefined) delete event[k];
    else event[k] = v;
  }
  return {
    action: "triggered",
    actor: { id: "sentry", name: "Sentry", type: "application" },
    data: { event, triggered_rule: "Very Important Alert!", issue_alert: { title: "Very Important Alert!", settings: [] } },
    installation: { uuid: "a8e5d37a-696c-4c54-adb5-b3f28d64c7de" },
  };
}

/** A Sentry metric alert (`metric_alert`); `action` sets the action, other keys replace `data`'s. */
export function metricAlert(over: Record<string, unknown> = {}): Record<string, unknown> {
  const { action = "critical", ...data } = over;
  return {
    action,
    actor: { id: "sentry", name: "Sentry", type: "application" },
    data: {
      description_text: "1000 events in the last 10 minutes\nFilter: level:error",
      description_title: "Critical: Too many errors",
      metric_alert: {
        alert_rule: { aggregate: "count()", dataset: "events", id: "7", name: "Too many errors", query: "level:error", time_window: 10, triggers: [] },
        id: "4",
        identifier: "1",
        status: 2,
        title: "Sacred Marmot",
      },
      web_url: "https://sentry.example/organizations/acme/alerts/1/",
      ...data,
    },
    installation: { uuid: "a8e5d37a-696c-4c54-adb5-b3f28d64c7de" },
  };
}
