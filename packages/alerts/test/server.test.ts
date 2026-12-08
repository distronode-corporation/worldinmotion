// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { request as httpsRequest } from "node:https";
import { connect } from "node:net";
import { describe, expect, it, onTestFinished } from "vitest";
import { AlertsServer, MAX_BODY_BYTES, MAX_IN_FLIGHT, parseBody, type AlertsServerOptions } from "../src/server.ts";
import { RELAYED_LINE } from "../src/text.ts";
import { amPayload, grafanaPayload, Recorder, selfSignedTls, TOKEN, until } from "./helpers.ts";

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
    const { io, post } = await setup();
    expect((await post(JSON.stringify(amPayload()), { type: "text/plain" })).status).toBe(415);
    expect((await post(new TextEncoder().encode(JSON.stringify(amPayload())), { type: null })).status).toBe(415);
    expect((await post(JSON.stringify(amPayload()), { type: "application/json; charset=utf-8" })).status).toBe(200);
    expect((await post("x".repeat(MAX_BODY_BYTES + 1))).status).toBe(413);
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
    expect(r.body).toEqual({ error: "not_delivered" });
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
