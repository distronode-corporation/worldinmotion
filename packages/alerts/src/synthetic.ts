// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { z } from "zod";
import type { Webhook } from "./alertmanager.ts";

/** The alert name `wim alerts test` sends, so a recipient can tell it from a real one. */
export const TEST_ALERT_NAME = "WimAlertsTest";

/**
 * A synthetic Alertmanager group, firing or resolved. Its severity is `critical`, so it passes
 * every `--min-severity`: the test proves delivery, not the filter.
 */
export function syntheticWebhook(status: "firing" | "resolved", now: number): Webhook {
  const startsAt = new Date(now).toISOString();
  return {
    version: "4",
    status,
    receiver: "wim-alerts-test",
    truncatedAlerts: 0,
    alerts: [
      {
        status,
        labels: { alertname: TEST_ALERT_NAME, severity: "critical", service: "wim-alerts" },
        annotations: {
          summary: `A synthetic ${status} alert from wim alerts test.`,
          description: "This checks that alerts reach this session. No action is needed.",
        },
        startsAt,
        endsAt: status === "resolved" ? new Date(now + 1000).toISOString() : "0001-01-01T00:00:00Z",
      },
    ],
  };
}

const SentAnswer = z.object({
  t: z.literal("alerts.sent"),
  delivered: z.boolean(),
  results: z.array(z.object({ to: z.string(), status: z.string() })),
});

export interface TestDeps {
  fetch: typeof fetch;
  now: () => number;
  /** Per request. */
  timeoutMs?: number;
}

/**
 * `wim alerts test`: posts a synthetic firing group and then its resolution to a running receiver,
 * with the same token Alertmanager would send, and reports what the mesh said about each. Returns
 * the lines to print and whether both were delivered.
 */
export async function sendTestPair(baseUrl: string, token: string, deps: TestDeps): Promise<{ ok: boolean; lines: string[] }> {
  const url = `${baseUrl.replace(/\/+$/, "")}/alertmanager`;
  const lines: string[] = [];
  let ok = true;
  for (const status of ["firing", "resolved"] as const) {
    let res: Response;
    try {
      res = await deps.fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify(syntheticWebhook(status, deps.now())),
        signal: AbortSignal.timeout(deps.timeoutMs ?? 30_000),
      });
    } catch (err) {
      lines.push(`  ${status}: could not reach ${url} (${(err as Error).message}); is wim alerts serve running?`);
      return { ok: false, lines };
    }
    const answer = SentAnswer.safeParse(await res.json().catch(() => undefined));
    if (!res.ok || !answer.success) {
      const why = res.status === 401 ? "the token was refused: use the same --token-env as wim alerts serve" : `HTTP ${res.status}`;
      lines.push(`  ${status}: not sent (${why})`);
      return { ok: false, lines };
    }
    const each = answer.data.results.map((r) => `${r.to} ${r.status}`).join(", ");
    lines.push(`  ${status}: ${answer.data.delivered ? "delivered" : "NOT delivered"} (${each || "no recipient"})`);
    ok &&= answer.data.delivered;
  }
  return { ok, lines };
}
