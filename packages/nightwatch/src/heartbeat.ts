// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// The watcher's own heartbeat, pushed to an OTLP/HTTP JSON metrics endpoint: one gauge whose value
// is the send time in unix seconds. Whoever receives it alerts on its silence, which is the only
// way to notice a watcher that is down or wedged, since a dead watcher cannot phone about itself.
// It is sent from the watcher's own pass, so a pass that hangs stops the heartbeat too.

/** The resource's `service.name` (the `job` a Prometheus OTLP receiver makes of it) and the scope's name. */
export const HEARTBEAT_SERVICE = "wim-nightwatch";
/** The gauge's name. It carries no unit, so a receiver that adds unit suffixes keeps it as it is. */
export const HEARTBEAT_METRIC = "wim_nightwatch_heartbeat_timestamp_seconds";
/** One push's limit, in ms: a slow endpoint never holds anything up for longer. */
export const HEARTBEAT_TIMEOUT_MS = 5_000;

/**
 * The request body: one OTLP ExportMetricsServiceRequest in its JSON encoding. `asDouble` is a
 * number; `timeUnixNano` is a decimal string, as OTLP JSON encodes 64-bit integers. No data-point
 * attributes: a receiver would turn each into a label.
 */
export function heartbeatBody(instance: string, nowMs: number): string {
  const seconds = Math.floor(nowMs / 1000);
  return JSON.stringify({
    resourceMetrics: [
      {
        resource: {
          attributes: [
            { key: "service.name", value: { stringValue: HEARTBEAT_SERVICE } },
            { key: "service.instance.id", value: { stringValue: instance } },
          ],
        },
        scopeMetrics: [
          {
            scope: { name: HEARTBEAT_SERVICE },
            metrics: [{ name: HEARTBEAT_METRIC, gauge: { dataPoints: [{ asDouble: seconds, timeUnixNano: `${seconds}000000000` }] } }],
          },
        ],
      },
    ],
  });
}

/** One push; resolves with the HTTP status, rejects on a transport failure or the timeout. */
export async function sendHeartbeat(url: string, token: string, instance: string, nowMs: number, fetchFn: typeof fetch): Promise<number> {
  const res = await fetchFn(url, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: heartbeatBody(instance, nowMs),
    signal: AbortSignal.timeout(HEARTBEAT_TIMEOUT_MS),
  });
  return res.status;
}
