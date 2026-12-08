// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { z } from "zod";
import type { Webhook } from "./alertmanager.ts";
import { isLoopbackHost } from "./listen.ts";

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

const Results = z.array(z.object({ to: z.string(), status: z.string() }));
/** The receiver's answer: sent (200), or taken by no one (502, with the mesh's statuses). */
const Answer = z.union([
  z.object({ t: z.literal("alerts.sent"), delivered: z.literal(true), results: Results }),
  z.object({ error: z.literal("not_delivered"), results: Results }),
]);

/**
 * The receiver URL `wim alerts test` may send the token to: `https`, or `http` to a loopback
 * address only, so the token never crosses a network in the clear, with no credentials, query or
 * fragment. Throws with the reason, which never repeats the URL (it may hold a secret).
 */
export function checkTestUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("--url is not a URL");
  }
  if (url.username !== "" || url.password !== "") throw new Error("--url must not carry credentials");
  if (url.search !== "" || url.hash !== "") throw new Error("--url must not have a query or fragment");
  if (url.protocol === "https:") return url;
  if (url.protocol === "http:" && isLoopbackHost(url.hostname.replace(/^\[(.*)\]$/, "$1"))) return url;
  throw new Error("--url must be https, or http to a loopback address: the token must not cross a network in the clear");
}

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
  const target = checkTestUrl(baseUrl);
  target.pathname = `${target.pathname.replace(/\/+$/, "")}/alertmanager`;
  const url = target.href;
  const lines: string[] = [];
  let ok = true;
  // One start time for both, so the resolution is of the same alert.
  const at = deps.now();
  for (const status of ["firing", "resolved"] as const) {
    let res: Response;
    try {
      res = await deps.fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify(syntheticWebhook(status, at)),
        signal: AbortSignal.timeout(deps.timeoutMs ?? 30_000),
      });
    } catch (err) {
      lines.push(`  ${status}: could not reach ${url} (${(err as Error).message}); is wim alerts serve running there?`);
      return { ok: false, lines };
    }
    const answer = Answer.safeParse(await res.json().catch(() => undefined));
    // Each answer only with its own status, so a proxy's 5xx cannot read as a delivery.
    const fits = answer.success && res.status === ("t" in answer.data ? 200 : 502);
    if (!answer.success || !fits) {
      const why = res.status === 401 ? "the token was refused: use the same --token-env as wim alerts serve" : `HTTP ${res.status}`;
      lines.push(`  ${status}: not sent (${why})`);
      return { ok: false, lines };
    }
    const delivered = "t" in answer.data;
    const each = answer.data.results.map((r) => `${r.to} ${r.status}`).join(", ");
    lines.push(`  ${status}: ${delivered ? "delivered" : "NOT delivered"} (${each || "no recipient"})`);
    ok &&= delivered;
  }
  return { ok, lines };
}
