// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { createHmac } from "node:crypto";
import { request as httpsRequest } from "node:https";
import { connect } from "node:net";
import { describe, expect, it, onTestFinished } from "vitest";
import { AlertsServer, MAX_BODY_BYTES, MAX_IN_FLIGHT, MAX_SENTRY_BODY_BYTES, MAX_SENTRY_IN_FLIGHT, parseBody, SENTRY_PATH, SENTRY_QUEUE_MAX, SENTRY_REPLAY_MS, SENTRY_RETRY_FOR_MS, type AlertsServerOptions } from "../src/server.ts";
import { MAX_LISTED, RELAYED_LINE } from "../src/text.ts";
import { amPayload, eventAlert, grafanaPayload, metricAlert, Recorder, SENTRY_SECRET, selfSignedTls, TOKEN, until } from "./helpers.ts";

/**
 * The status line the server answers a request whose headers declare `length` body bytes, none of
 * them sent. The server refuses a declared size over its limit without reading on, so a client
 * that kept writing the body would meet a reset connection (on Windows, before the answer).
 */
function declared(port: number, path: string, length: number, headers: string): Promise<string> {
  return new Promise<string>((resolve) => {
    const sock = connect(port, "127.0.0.1", () => {
      sock.write(`POST ${path} HTTP/1.1\r\nhost: 127.0.0.1\r\ncontent-type: application/json\r\n${headers}content-length: ${length}\r\n\r\n`);
    });
    let got = "";
    sock.on("data", (d: Buffer) => {
      got += d.toString();
      if (got.includes("\r\n")) {
        sock.destroy();
        resolve(got.split("\r\n")[0]!);
      }
    });
    sock.on("error", () => undefined);
  });
}

async function setup(opts: Partial<AlertsServerOptions> = {}) {
  const io = new Recorder();
  const server = new AlertsServer({ io, token: TOKEN, host: "127.0.0.1", port: 0, minSeverity: "info", ...opts });
  const { url, port } = await server.start();
  onTestFinished(() => server.close());
  const post = async (body: string | Uint8Array, o: { path?: string; auth?: string | null; type?: string | null; method?: string } = {}) => {
    const headers: Record<string, string> = o.type === null ? {} : { "content-type": o.type ?? "application/json" };
    if (o.auth !== null) headers.authorization = o.auth ?? `Bearer ${TOKEN}`;
    const res = await fetch(`${url}${o.path ?? "/alertmanager"}`, { method: o.method ?? "POST", headers, ...(o.method === "GET" ? {} : { body }) });
    return { status: res.status, headers: res.headers, body: (await res.json()) as Record<string, unknown> };
  };
  return { io, server, url, port, post };
}

describe("the receiver", () => {
  it("delivers an Alertmanager group, marked as relayed external text, and says what the mesh answered", async () => {
    const { io, post } = await setup();
    const r = await post(JSON.stringify(amPayload()));
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ t: "alerts.sent", delivered: true, results: [{ to: "ops@laptop", status: "routed" }] });
    expect(io.sent).toHaveLength(1);
    expect(io.sent[0]!.split("\n").slice(0, 2)).toEqual([RELAYED_LINE, "[FIRING:1] Alertmanager alert, receiver wim"]);
    expect(io.logs).toEqual([]);
  });

  it("takes Grafana's payload on /grafana as well as on /alertmanager", async () => {
    const { io, post } = await setup();
    expect((await post(JSON.stringify(grafanaPayload()), { path: "/grafana" })).status).toBe(200);
    expect((await post(JSON.stringify(grafanaPayload()), { path: "/alertmanager?x=1" })).status).toBe(200);
    expect(io.sent.map((t) => t.split("\n")[1])).toEqual(["[FIRING:1] Grafana alert, receiver My Super Webhook", "[FIRING:1] Grafana alert, receiver My Super Webhook"]);
  });

  it("refuses a missing or wrong token before reading the body, and delivers nothing", async () => {
    const { io, post } = await setup();
    for (const auth of [null, `Bearer ${TOKEN}x`, `Basic ${TOKEN}`, "Bearer"]) {
      const r = await post(JSON.stringify(amPayload()), { auth });
      expect(r.status).toBe(401);
      expect(r.body).toEqual({ error: "unauthorized" });
      expect(r.headers.get("www-authenticate")).toBe("Bearer");
    }
    expect(io.sent).toEqual([]);
  });

  it("answers 404 for other paths and 405 for other methods", async () => {
    const { post, port } = await setup();
    expect((await post("{}", { path: "/" })).status).toBe(404);
    expect((await post("{}", { path: "/sentry" })).status).toBe(404);
    // A target the URL parser refuses gets an answer, not a reset connection.
    const raw = await new Promise<string>((resolve) => {
      const sock = connect(port, "127.0.0.1", () => sock.write("POST // HTTP/1.1\r\nhost: 127.0.0.1\r\ncontent-length: 0\r\n\r\n"));
      let got = "";
      sock.on("data", (d: Buffer) => {
        got += d.toString();
        if (got.includes("\r\n")) {
          sock.destroy();
          resolve(got.split("\r\n")[0]!);
        }
      });
    });
    expect(raw).toBe("HTTP/1.1 404 Not Found");
    const get = await post("", { method: "GET" });
    expect(get.status).toBe(405);
    expect(get.headers.get("allow")).toBe("POST");
  });

  it("refuses a body that is not JSON by type, too large, not UTF-8, not JSON, has a duplicate key, or does not fit", async () => {
    const { io, post, port } = await setup();
    expect((await post(JSON.stringify(amPayload()), { type: "text/plain" })).status).toBe(415);
    expect((await post(new TextEncoder().encode(JSON.stringify(amPayload())), { type: null })).status).toBe(415);
    expect((await post(JSON.stringify(amPayload()), { type: "application/json; charset=utf-8" })).status).toBe(200);
    expect(await declared(port, "/alertmanager", MAX_BODY_BYTES + 1, `authorization: Bearer ${TOKEN}\r\n`)).toBe("HTTP/1.1 413 Payload Too Large");
    const malformed = [new Uint8Array([0x7b, 0xff, 0x7d]), "{", '{"version":"4","version":"4"}', JSON.stringify(amPayload({ version: "5" })), "[]"];
    for (const body of malformed) {
      const r = await post(body);
      expect(r.status).toBe(400);
      expect(r.body).toEqual({ error: "malformed" });
    }
    expect(io.sent).toHaveLength(1);
  });

  it("refuses a body over the limit even without a content-length", async () => {
    const { io, port } = await setup();
    const status = await new Promise<string>((resolve) => {
      const sock = connect(port, "127.0.0.1", () => {
        const chunk = "x".repeat(64 * 1024);
        let head = `POST /alertmanager HTTP/1.1\r\nhost: 127.0.0.1\r\nauthorization: Bearer ${TOKEN}\r\ncontent-type: application/json\r\ntransfer-encoding: chunked\r\n\r\n`;
        for (let i = 0; i < 17; i++) head += `${chunk.length.toString(16)}\r\n${chunk}\r\n`;
        sock.write(head);
      });
      let got = "";
      sock.on("data", (d: Buffer) => {
        got += d.toString();
        if (got.includes("\r\n")) {
          sock.destroy();
          resolve(got.split("\r\n")[0]!);
        }
      });
      sock.on("error", () => undefined);
    });
    expect(status).toBe("HTTP/1.1 413 Payload Too Large");
    expect(io.sent).toEqual([]);
  });

  it("sends nothing for a group the severity filter empties, and says so", async () => {
    const { io, post } = await setup({ minSeverity: "critical" });
    const low = amPayload({ alerts: [{ status: "firing", labels: { alertname: "A", severity: "warning" } }] });
    expect((await post(JSON.stringify(low))).body).toEqual({ t: "alerts.filtered", filtered: 1 });
    expect(io.sent).toEqual([]);
  });

  it("withholds an alert whose text looks like a credential, and relays only that it was withheld", async () => {
    const { io, post } = await setup();
    const key = `ghp_${"a".repeat(36)}`;
    const leaky = amPayload({ alerts: [{ status: "firing", labels: { alertname: "Leak" }, annotations: { description: `token ${key}` } }] });
    expect((await post(JSON.stringify(leaky))).status).toBe(200);
    expect(io.sent).toEqual([`${RELAYED_LINE}\nAlertmanager alert group [FIRING:1]: withheld by wim alerts, because its text looks like it carries a credential (github_token). Check the alert at its source.`]);
    expect(io.logs).toEqual(["alerts: Alertmanager alert group [FIRING:1] withheld: its text looks like it carries a credential (github_token)"]);
    expect(JSON.stringify(io.logs)).not.toContain(key);
  });

  it("withholds a credential a field's cut would shorten past its pattern", async () => {
    const { io, post } = await setup();
    const summary = `${"x".repeat(957)} ghp_${"A".repeat(36)} tail`;
    const cut = amPayload({ alerts: [{ status: "firing", labels: { alertname: "Cut" }, annotations: { summary } }] });
    expect((await post(JSON.stringify(cut))).status).toBe(200);
    expect(io.sent).toHaveLength(1);
    expect(io.sent[0]).toContain("(github_token)");
    expect(io.sent[0]).not.toContain("ghp_");
  });

  it("leaves a credential in an alert the message leaves out to the cut, not to the refusal", async () => {
    const { io, post } = await setup();
    const listed = Array.from({ length: MAX_LISTED }, (_, i) => ({ status: "firing", labels: { alertname: `A${i}` } }));
    const unseen = { status: "firing", labels: { alertname: "Unseen" }, annotations: { summary: `ghp_${"A".repeat(36)}` } };
    expect((await post(JSON.stringify(amPayload({ alerts: [...listed, unseen] })))).status).toBe(200);
    expect(io.sent[0]).not.toContain("withheld");
    expect(io.sent[0]).not.toContain("ghp_");
    expect(io.sent[0]!.endsWith("...and 1 more")).toBe(true);
  });

  it("never relays its own token, whatever its shape", async () => {
    const { io, post } = await setup();
    const echo = amPayload({ alerts: [{ status: "firing", labels: { alertname: "Echo" }, annotations: { summary: `configured with ${TOKEN}` } }] });
    expect((await post(JSON.stringify(echo))).status).toBe(200);
    expect(io.sent).toEqual([`${RELAYED_LINE}\nAlertmanager alert group [FIRING:1]: withheld by wim alerts, because its text looks like it carries a credential (wim_alerts_own_secret). Check the alert at its source.`]);
    expect(JSON.stringify([io.sent, io.logs])).not.toContain(TOKEN);
  });

  it("answers 502 when delivery fails, so the sender retries, and logs why", async () => {
    const { io, post } = await setup();
    io.error = new Error("relay unreachable");
    const r = await post(JSON.stringify(amPayload()));
    expect(r.status).toBe(502);
    expect(r.body).toEqual({ error: "not_delivered", results: [] });
    expect(io.logs).toEqual(["alerts: Alertmanager alert group [FIRING:1] not delivered: relay unreachable"]);
    io.error = "plain" as unknown as Error;
    expect((await post(JSON.stringify(amPayload()))).status).toBe(502);
    expect(io.logs[1]).toBe("alerts: Alertmanager alert group [FIRING:1] not delivered: plain");
  });

  it("answers 502 to a send that reached no recipient, with the mesh's statuses, and logs it", async () => {
    const { io, post } = await setup();
    io.delivery = { delivered: false, results: [{ to: "ops@laptop", status: "unknown" }] };
    expect(await post(JSON.stringify(amPayload()))).toMatchObject({ status: 502, body: { error: "not_delivered", results: [{ to: "ops@laptop", status: "unknown" }] } });
    io.delivery = { delivered: false, results: [] };
    await post(JSON.stringify(amPayload()));
    expect(io.logs).toEqual(["alerts: Alertmanager alert group [FIRING:1] reached no recipient (ops@laptop unknown)", "alerts: Alertmanager alert group [FIRING:1] reached no recipient (no members)"]);
  });

  it(`answers 503 past ${MAX_IN_FLIGHT} requests at once`, async () => {
    const { io, server, post } = await setup();
    let open!: () => void;
    io.gate = new Promise<void>((r) => (open = r));
    const held = Array.from({ length: MAX_IN_FLIGHT }, () => post(JSON.stringify(amPayload())));
    await until(() => (server.inFlight === MAX_IN_FLIGHT ? true : undefined));
    const busy = await post(JSON.stringify(amPayload()));
    expect(busy.status).toBe(503);
    expect(busy.headers.get("retry-after")).toBe("5");
    open();
    expect((await Promise.all(held)).map((r) => r.status)).toEqual(Array(MAX_IN_FLIGHT).fill(200));
    expect(server.inFlight).toBe(0);
  });

  it("survives a sender that hangs up mid-body", async () => {
    const { io, server, port, post } = await setup();
    const sock = connect(port, "127.0.0.1", () => {
      sock.write(`POST /alertmanager HTTP/1.1\r\nhost: 127.0.0.1\r\nauthorization: Bearer ${TOKEN}\r\ncontent-type: application/json\r\ncontent-length: 100\r\n\r\n{"ver`);
    });
    sock.on("error", () => undefined);
    // Waits on the handler itself: it is reading the body, then it has given up on it.
    await until(() => (server.inFlight === 1 ? true : undefined));
    sock.destroy();
    await until(() => (server.inFlight === 0 ? true : undefined));
    expect(io.sent).toEqual([]);
    expect((await post(JSON.stringify(amPayload()))).status).toBe(200);
  });
});

describe("binding", () => {
  it("refuses a listener beyond loopback without TLS", async () => {
    const server = new AlertsServer({ io: new Recorder(), token: TOKEN, host: "0.0.0.0", port: 0, minSeverity: "info" });
    await expect(server.start()).rejects.toThrow("refusing to listen on 0.0.0.0 without TLS");
  });

  it("serves HTTPS with a certificate, and closes twice harmlessly", async () => {
    const tls = selfSignedTls();
    const io = new Recorder();
    const server = new AlertsServer({ io, token: TOKEN, host: "::1", port: 0, minSeverity: "info", tls: { cert: tls.cert, key: tls.key } });
    const { url, port } = await server.start();
    expect(url).toBe(`https://[::1]:${port}`);
    const body = JSON.stringify(amPayload());
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const req = httpsRequest({ host: "::1", port, path: "/alertmanager", method: "POST", ca: tls.cert, servername: "localhost", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" } }, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on("error", reject);
      req.end(body);
    });
    expect(status).toBe(200);
    expect(io.sent).toHaveLength(1);
    await server.close();
    await server.close();
  });

  it("reports a port already in use", async () => {
    const { port } = await setup();
    const second = new AlertsServer({ io: new Recorder(), token: TOKEN, host: "127.0.0.1", port, minSeverity: "info" });
    await expect(second.start()).rejects.toThrow(/EADDRINUSE/);
  });
});

describe("parseBody", () => {
  it("is strict about UTF-8 and duplicate keys", () => {
    expect(parseBody(new TextEncoder().encode('{"a":1}'))).toEqual({ a: 1 });
    expect(parseBody(new Uint8Array([0xc3]))).toBeUndefined();
    expect(parseBody(new TextEncoder().encode('{"a":1,"a":2}'))).toBeUndefined();
  });
});

describe("the Sentry endpoint", () => {
  async function sentrySetup(opts: Partial<AlertsServerOptions> = {}) {
    let now = 1_000_000;
    const s = await setup({ sentrySecret: SENTRY_SECRET, now: () => now, ...opts });
    const send = async (body: string | Uint8Array, o: { resource?: string | null; signature?: string | null; type?: string } = {}) => {
      const headers: Record<string, string> = { "content-type": o.type ?? "application/json", "sentry-hook-timestamp": "1700000000", "request-id": "r1" };
      if (o.resource !== null) headers["sentry-hook-resource"] = o.resource ?? "metric_alert";
      if (o.signature !== null) headers["sentry-hook-signature"] = o.signature ?? createHmac("sha256", SENTRY_SECRET).update(body).digest("hex");
      const res = await fetch(`${s.url}${SENTRY_PATH}`, { method: "POST", headers, body });
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };
    return { ...s, send, advance: (ms: number) => (now += ms) };
  }

  it("delivers a signed metric alert and a signed issue alert, marked as relayed, without the bearer token", async () => {
    const { io, send } = await sentrySetup();
    expect(await send(JSON.stringify(metricAlert()))).toEqual({ status: 200, body: { t: "alerts.sent", delivered: true, results: [{ to: "ops@laptop", status: "routed" }] } });
    expect((await send(JSON.stringify(eventAlert()), { resource: "event_alert" })).status).toBe(200);
    expect(io.sent.map((t) => t.split("\n").slice(0, 2))).toEqual([
      [RELAYED_LINE, "[CRITICAL] Sentry metric alert, rule Too many errors"],
      [RELAYED_LINE, "[TRIGGERED] Sentry issue alert, rule Very Important Alert!"],
    ]);
  });

  it("refuses an unsigned or badly signed request before parsing it, and delivers nothing", async () => {
    const { io, send } = await sentrySetup();
    const body = JSON.stringify(metricAlert());
    for (const signature of [null, "", "0".repeat(64), createHmac("sha256", "wrong-secret-0123456789").update(body).digest("hex")]) {
      expect(await send(body, { signature })).toEqual({ status: 401, body: { error: "unauthorized" } });
    }
    // Signed over other bytes than the ones sent: refused, even though both parse to the same JSON.
    expect((await send(`${body}\n`, { signature: createHmac("sha256", SENTRY_SECRET).update(body).digest("hex") })).status).toBe(401);
    // Garbage that is not even JSON is refused as unsigned, not as malformed.
    expect((await send("{", { signature: "x" })).status).toBe(401);
    expect(io.sent).toEqual([]);
  });

  it("acknowledges and drops the resources it does not relay", async () => {
    const { io, send } = await sentrySetup();
    for (const resource of ["installation", "issue", "error", "comment", null]) {
      expect(await send(JSON.stringify({ action: "created", data: {} }), { resource })).toEqual({ status: 200, body: { t: "alerts.ignored" } });
    }
    expect(io.sent).toEqual([]);
  });

  it("refuses a signed body that does not fit, or is not strict JSON", async () => {
    const { io, send } = await sentrySetup();
    expect((await send(JSON.stringify({ action: "critical" }))).body).toEqual({ error: "malformed" });
    expect((await send('{"action":"critical","action":"resolved"}')).status).toBe(400);
    expect((await send(new Uint8Array([0xff]))).status).toBe(400);
    expect((await send(JSON.stringify(eventAlert()), { resource: "metric_alert" })).status).toBe(400);
    expect(io.sent).toEqual([]);
  });

  it("delivers a replayed body once, for a day", async () => {
    const { io, send, advance } = await sentrySetup();
    const body = JSON.stringify(metricAlert());
    expect((await send(body)).body.t).toBe("alerts.sent");
    expect(await send(body)).toEqual({ status: 200, body: { t: "alerts.duplicate" } });
    expect(io.sent).toHaveLength(1);
    advance(SENTRY_REPLAY_MS);
    expect((await send(body)).body.t).toBe("alerts.sent");
    expect(io.sent).toHaveLength(2);
  });

  it("keeps an alert the mesh did not take and tries it again, since Sentry does not retry", async () => {
    const { io, server, send, advance } = await sentrySetup();
    const failed = JSON.stringify(metricAlert({ action: "resolved" }));
    io.error = new Error("relay unreachable");
    expect(await send(failed)).toEqual({ status: 202, body: { t: "alerts.kept", results: [] } });
    // Taken by no one is a failure too.
    const unaccepted = JSON.stringify(metricAlert({ action: "warning" }));
    io.error = undefined;
    io.delivery = { delivered: false, results: [{ to: "ops@laptop", status: "unknown" }] };
    expect(await send(unaccepted)).toEqual({ status: 202, body: { t: "alerts.kept", results: [{ to: "ops@laptop", status: "unknown" }] } });
    expect(server.keptForRetry).toBe(2);
    // A replay while it is kept is still a duplicate: it will be delivered once.
    expect((await send(failed)).body).toEqual({ t: "alerts.duplicate" });
    // Still failing: both stay. Two passes at once are one pass.
    io.error = new Error("still down");
    await Promise.all([server.retryKept(), server.retryKept()]);
    expect(server.keptForRetry).toBe(2);
    io.error = undefined;
    io.delivery = { delivered: true, results: [{ to: "ops@laptop", status: "routed" }] };
    await server.retryKept();
    expect(server.keptForRetry).toBe(0);
    // The first [WARNING] is the try no one accepted; then both kept alerts, delivered.
    expect(io.sent.map((t) => t.split("\n")[1])).toEqual(["[WARNING] Sentry metric alert, rule Too many errors", "[RESOLVED] Sentry metric alert, rule Too many errors", "[WARNING] Sentry metric alert, rule Too many errors"]);
    expect(io.logs.filter((l) => l.includes("later try"))).toHaveLength(2);
    // One kept a day is dropped, with its replay key given back.
    const late = JSON.stringify(metricAlert({ description_title: "late" }));
    io.error = new Error("down for a day");
    expect((await send(late)).status).toBe(202);
    advance(SENTRY_RETRY_FOR_MS);
    await server.retryKept();
    expect(server.keptForRetry).toBe(0);
    expect(io.logs.at(-1)).toBe("alerts: Sentry metric alert [CRITICAL] dropped: not delivered within a day");
    io.error = undefined;
    expect((await send(late)).body.t).toBe("alerts.sent");
  });

  it(`keeps at most ${SENTRY_QUEUE_MAX}, then answers 502 and gives the body back`, async () => {
    const { io, server, send } = await sentrySetup();
    io.error = new Error("relay unreachable");
    for (let i = 0; i < SENTRY_QUEUE_MAX; i++) expect((await send(JSON.stringify(metricAlert({ description_title: `n${i}` })))).status).toBe(202);
    const over = JSON.stringify(metricAlert({ description_title: "over" }));
    expect(await send(over)).toEqual({ status: 502, body: { error: "not_delivered", results: [] } });
    expect(server.keptForRetry).toBe(SENTRY_QUEUE_MAX);
    io.error = undefined;
    expect((await send(over)).body.t).toBe("alerts.sent");
  });

  it("answers a kept body as a duplicate even once the replay memory has let it go", async () => {
    const { io, server, send, advance } = await sentrySetup();
    const body = JSON.stringify(metricAlert());
    io.error = new Error("relay unreachable");
    expect((await send(body)).status).toBe(202);
    advance(SENTRY_REPLAY_MS);
    io.error = undefined;
    expect((await send(body)).body).toEqual({ t: "alerts.duplicate" });
    expect(io.sent).toEqual([]);
    expect(server.keptForRetry).toBe(1);
  });

  it("stops a retry pass at close, after the delivery it is waiting on", async () => {
    const { io, server, send } = await sentrySetup();
    io.error = new Error("relay unreachable");
    expect((await send(JSON.stringify(metricAlert({ description_title: "one" })))).status).toBe(202);
    expect((await send(JSON.stringify(metricAlert({ description_title: "two" })))).status).toBe(202);
    io.error = undefined;
    let open!: () => void;
    io.gate = new Promise<void>((r) => (open = r));
    const pass = server.retryKept();
    const closing = server.close();
    open();
    await Promise.all([pass, closing]);
    expect(io.sent).toHaveLength(1);
    expect(server.keptForRetry).toBe(1);
  });

  it("tries kept alerts on its own timer, and stops it on close", async () => {
    const { io, server, send } = await sentrySetup({ sentryRetryMs: 10 });
    io.error = new Error("relay unreachable");
    expect((await send(JSON.stringify(metricAlert()))).status).toBe(202);
    io.error = undefined;
    await until(() => (server.keptForRetry === 0 ? true : undefined));
    expect(io.sent).toHaveLength(1);
    await server.close();
  });


  it("filters by severity, withholds secret-shaped text, and takes a body over the Alertmanager limit", async () => {
    const { io, send, port } = await sentrySetup({ minSeverity: "critical" });
    expect((await send(JSON.stringify(metricAlert({ action: "warning" })))).body).toEqual({ t: "alerts.filtered", filtered: 1 });
    const key = `sk-ant-${"x".repeat(40)}`;
    expect((await send(JSON.stringify(eventAlert({ level: "fatal", title: `boom ${key}` })), { resource: "event_alert" })).status).toBe(200);
    expect(io.sent).toEqual([`${RELAYED_LINE}\nSentry issue alert: withheld by wim alerts, because its text looks like it carries a credential (anthropic_api_key). Check the alert at its source.`]);
    // Nor the client secret, whatever its shape.
    expect((await send(JSON.stringify(metricAlert({ description_text: `secret ${SENTRY_SECRET}` })))).status).toBe(200);
    expect(io.sent[1]).toContain("(wim_alerts_own_secret)");
    const big = JSON.stringify(eventAlert({ level: "fatal", breadcrumbs: "b".repeat(MAX_BODY_BYTES) }));
    expect((await send(big, { resource: "event_alert" })).status).toBe(200);
    expect(await declared(port, SENTRY_PATH, MAX_SENTRY_BODY_BYTES + 1, "")).toBe("HTTP/1.1 413 Payload Too Large");
    expect((await send(JSON.stringify(metricAlert()), { type: "text/plain" })).status).toBe(415);
  });

  it("withholds a credential in a title that came from the event's metadata, even past the title's cut", async () => {
    const { io, send } = await sentrySetup({ minSeverity: "info" });
    const key = `sk-ant-${"x".repeat(40)}`;
    for (const value of [`bad key ${key}`, `${"y".repeat(980)} ${key}`]) {
      const event = eventAlert({ title: undefined, culprit: null, metadata: { type: "Error", value } });
      expect((await send(JSON.stringify(event), { resource: "event_alert" })).status).toBe(200);
    }
    const withheld = `${RELAYED_LINE}\nSentry issue alert: withheld by wim alerts, because its text looks like it carries a credential (anthropic_api_key). Check the alert at its source.`;
    expect(io.sent).toEqual([withheld, withheld]);
  });

  it(`holds Sentry to ${MAX_SENTRY_IN_FLIGHT} requests at once, apart from Alertmanager's`, async () => {
    const { server, port, post, send } = await sentrySetup();
    // Unsigned slow bodies: they hold Sentry's slots while the receiver waits to read them.
    const socks = Array.from({ length: MAX_SENTRY_IN_FLIGHT }, () => {
      const sock = connect(port, "127.0.0.1", () => sock.write(`POST ${SENTRY_PATH} HTTP/1.1\r\nhost: 127.0.0.1\r\ncontent-type: application/json\r\ncontent-length: 100\r\n\r\n{`));
      sock.on("error", () => undefined);
      return sock;
    });
    await until(() => (server.sentryInFlight === MAX_SENTRY_IN_FLIGHT ? true : undefined));
    expect((await send(JSON.stringify(metricAlert()))).status).toBe(503);
    expect((await post(JSON.stringify(amPayload()))).status).toBe(200);
    for (const sock of socks) sock.destroy();
    await until(() => (server.sentryInFlight === 0 ? true : undefined));
    expect((await send(JSON.stringify(metricAlert()))).status).toBe(200);
  });

  it("is not served without a client secret, and needs POST", async () => {
    const plain = await setup();
    expect((await plain.post(JSON.stringify(metricAlert()), { path: SENTRY_PATH, auth: null })).status).toBe(404);
    const { url } = await sentrySetup();
    expect((await fetch(`${url}${SENTRY_PATH}`)).status).toBe(405);
  });
});
