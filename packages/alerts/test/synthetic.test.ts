// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it, onTestFinished } from "vitest";
import { renderWebhook, WebhookSchema } from "../src/alertmanager.ts";
import { AlertsServer } from "../src/server.ts";
import { checkTestUrl, sendTestPair, syntheticWebhook, TEST_ALERT_NAME } from "../src/synthetic.ts";
import { Recorder, TOKEN } from "./helpers.ts";

const NOW = Date.parse("2026-12-07T20:00:00Z");

async function receiver() {
  const io = new Recorder();
  const server = new AlertsServer({ io, token: TOKEN, host: "127.0.0.1", port: 0, minSeverity: "critical" });
  const { url } = await server.start();
  onTestFinished(() => server.close());
  return { io, url };
}

describe("the synthetic pair", () => {
  it("is a valid Alertmanager group that passes every severity filter", () => {
    for (const status of ["firing", "resolved"] as const) {
      const w = WebhookSchema.parse(syntheticWebhook(status, NOW));
      expect(w.alerts[0]!.labels["alertname"]).toBe(TEST_ALERT_NAME);
      expect("text" in renderWebhook(w, "critical")).toBe(true);
    }
    expect(syntheticWebhook("resolved", NOW).alerts[0]!.endsAt).toBe("2026-12-07T20:00:01.000Z");
  });
});

describe("sendTestPair", () => {
  it("posts a firing alert and its resolution through the running receiver", async () => {
    const { io, url } = await receiver();
    let calls = 0;
    const r = await sendTestPair(`${url}/`, TOKEN, { fetch, now: () => NOW + 1000 * calls++ });
    expect(r).toEqual({ ok: true, lines: ["  firing: delivered (ops@laptop routed)", "  resolved: delivered (ops@laptop routed)"] });
    // One start time for both: the resolution is of the same alert.
    expect(io.sent.map((t) => /since ([^,\s]+)/.exec(t)![1])).toEqual(["2026-12-07T20:00:00.000Z", "2026-12-07T20:00:00.000Z"]);
    expect(io.sent.map((t) => t.split("\n")[1])).toEqual(["[FIRING:1] Alertmanager alert, receiver wim-alerts-test", "[RESOLVED:1] Alertmanager alert, receiver wim-alerts-test"]);
  });

  it("says when the mesh took it for no one", async () => {
    const { io, url } = await receiver();
    io.delivery = { delivered: false, results: [] };
    const r = await sendTestPair(url, TOKEN, { fetch, now: () => NOW });
    expect(r).toEqual({ ok: false, lines: ["  firing: NOT delivered (no recipient)", "  resolved: NOT delivered (no recipient)"] });
  });

  it("explains a refused token and other refusals, and stops at the first", async () => {
    const { url } = await receiver();
    expect(await sendTestPair(url, "wrong-token-0123456789", { fetch, now: () => NOW })).toEqual({
      ok: false,
      lines: ["  firing: not sent (the token was refused: use the same --token-env as wim alerts serve)"],
    });
    const fake: typeof fetch = async () => new Response("not json", { status: 500 });
    expect(await sendTestPair(url, TOKEN, { fetch: fake, now: () => NOW })).toEqual({ ok: false, lines: ["  firing: not sent (HTTP 500)"] });
    const odd: typeof fetch = async () => Response.json({ t: "alerts.filtered", filtered: 1 });
    expect((await sendTestPair(url, TOKEN, { fetch: odd, now: () => NOW })).lines).toEqual(["  firing: not sent (HTTP 200)"]);
    // Each answer counts only with its own status: a proxy's 5xx never reads as a delivery.
    const proxy: typeof fetch = async () => Response.json({ t: "alerts.sent", delivered: true, results: [] }, { status: 500 });
    expect((await sendTestPair(url, TOKEN, { fetch: proxy, now: () => NOW })).lines).toEqual(["  firing: not sent (HTTP 500)"]);
    const mixed: typeof fetch = async () => Response.json({ error: "not_delivered", results: [] }, { status: 200 });
    expect((await sendTestPair(url, TOKEN, { fetch: mixed, now: () => NOW })).lines).toEqual(["  firing: not sent (HTTP 200)"]);
  });

  it("posts to /alertmanager under the URL's own path", async () => {
    const seen: string[] = [];
    const record: typeof fetch = async (input) => {
      seen.push(String(input));
      return Response.json({ t: "alerts.sent", delivered: true, results: [] });
    };
    await sendTestPair("https://alerts.example/base/", TOKEN, { fetch: record, now: () => NOW });
    await sendTestPair("http://127.0.0.1:9095", TOKEN, { fetch: record, now: () => NOW });
    expect(seen).toEqual(["https://alerts.example/base/alertmanager", "https://alerts.example/base/alertmanager", "http://127.0.0.1:9095/alertmanager", "http://127.0.0.1:9095/alertmanager"]);
  });

  it("says when the receiver cannot be reached", async () => {
    const down: typeof fetch = async () => {
      throw new Error("connect ECONNREFUSED 127.0.0.1:9095");
    };
    expect(await sendTestPair("http://127.0.0.1:9095", TOKEN, { fetch: down, now: () => NOW, timeoutMs: 100 })).toEqual({
      ok: false,
      lines: ["  firing: could not reach http://127.0.0.1:9095/alertmanager (connect ECONNREFUSED 127.0.0.1:9095); is wim alerts serve running there?"],
    });
  });

  it("sends the token only over https, or http to loopback", async () => {
    expect(checkTestUrl("http://127.0.0.1:9095").href).toBe("http://127.0.0.1:9095/");
    expect(checkTestUrl("http://[::1]:9095/").hostname).toBe("[::1]");
    expect(checkTestUrl("http://localhost:1").port).toBe("1");
    expect(checkTestUrl("https://alerts.example").protocol).toBe("https:");
    expect(() => checkTestUrl("http://10.0.0.5:9095")).toThrow("--url must be https, or http to a loopback address");
    expect(() => checkTestUrl("ftp://127.0.0.1")).toThrow("--url must be https");
    expect(() => checkTestUrl("https://u:p@alerts.example")).toThrow("--url must not carry credentials");
    expect(() => checkTestUrl("https://:p@alerts.example")).toThrow("--url must not carry credentials");
    expect(() => checkTestUrl("http://127.0.0.1:9095?x=1")).toThrow("--url must not have a query or fragment");
    expect(() => checkTestUrl("http://127.0.0.1:9095#x")).toThrow("--url must not have a query or fragment");
    // The refusal never repeats what was given: it may hold a secret.
    expect(() => checkTestUrl(`nope ${TOKEN}`)).toThrow(/^--url is not a URL$/);
    const never: typeof fetch = async () => {
      throw new Error("must not be called");
    };
    await expect(sendTestPair("http://alerts.example", TOKEN, { fetch: never, now: () => NOW })).rejects.toThrow("--url must be https");
  });
});
