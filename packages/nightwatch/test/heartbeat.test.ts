// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";
import { HEARTBEAT_TIMEOUT_MS, heartbeatBody, sendHeartbeat } from "../src/heartbeat.ts";

// The receiver's documented request body, verbatim but for the instance name; NOW is unix seconds.
const EXAMPLE = `{
  "resourceMetrics": [{
    "resource": {
      "attributes": [
        {"key": "service.name", "value": {"stringValue": "wim-nightwatch"}},
        {"key": "service.instance.id", "value": {"stringValue": "host-a"}}
      ]
    },
    "scopeMetrics": [{
      "scope": {"name": "wim-nightwatch"},
      "metrics": [{
        "name": "wim_nightwatch_heartbeat_timestamp_seconds",
        "gauge": {
          "dataPoints": [{
            "asDouble": NOW,
            "timeUnixNano": "NOW000000000"
          }]
        }
      }]
    }]
  }]
}`;

describe("heartbeatBody", () => {
  it("is the documented example byte for byte, compact, with the send time in whole seconds", () => {
    const expected = EXAMPLE.replaceAll("NOW", "1765650000").replace(/\s+/g, "");
    expect(heartbeatBody("host-a", 1_765_650_000_999)).toBe(expected);
    expect(expected).toBe(
      '{"resourceMetrics":[{"resource":{"attributes":[{"key":"service.name","value":{"stringValue":"wim-nightwatch"}},{"key":"service.instance.id","value":{"stringValue":"host-a"}}]},"scopeMetrics":[{"scope":{"name":"wim-nightwatch"},"metrics":[{"name":"wim_nightwatch_heartbeat_timestamp_seconds","gauge":{"dataPoints":[{"asDouble":1765650000,"timeUnixNano":"1765650000000000000"}]}}]}]}]}',
    );
  });
});

describe("sendHeartbeat", () => {
  it("POSTs the body as JSON with the bearer token and a bounded timeout, and answers the status", async () => {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const fetchFn = ((url: string, init: RequestInit) => {
      seen.push({ url, init });
      return Promise.resolve(new Response("", { status: 401 }));
    }) as unknown as typeof fetch;
    expect(await sendHeartbeat("https://m.example/v1/metrics", "tok", "host-a", 1_765_650_000_000, fetchFn)).toBe(401);
    expect(seen).toHaveLength(1);
    const { url, init } = seen[0]!;
    expect(url).toBe("https://m.example/v1/metrics");
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({ authorization: "Bearer tok", "content-type": "application/json" });
    expect(init.body).toBe(heartbeatBody("host-a", 1_765_650_000_000));
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(HEARTBEAT_TIMEOUT_MS).toBe(5_000);
  });
});
