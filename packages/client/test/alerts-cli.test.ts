// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { createHmac, randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { selfSignedCert } from "@worldinmotion/relay-node";
import { afterEach, describe, expect, it } from "vitest";
import type { MeshSession } from "../src/client.ts";
import { makeMesh, openSession, RelayHarness, run, said, scratch, term, until, type Term, type TestDevice } from "./helpers.ts";

/** Made per run, so no token- or secret-shaped value is committed. */
const TOKEN = randomBytes(16).toString("hex");
const SENTRY_SECRET = randomBytes(16).toString("hex");
const env = { WIM_ALERTS_TOKEN: TOKEN, WIM_SENTRY_SECRET: SENTRY_SECRET };

const open: MeshSession[] = [];
afterEach(async () => {
  for (const s of open.splice(0)) await s.stop().catch(() => undefined);
});

/** The URL `wim alerts serve` printed. */
function urlOf(t: Term): string {
  return /listening on (\S+),/.exec(said(t))![1]!;
}

async function mesh() {
  const relay = new RelayHarness();
  const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
  const [one, two] = devices as [TestDevice, TestDevice];
  const ops = await openSession(two, mesh, relay, { name: "ops" });
  open.push(ops);
  return { relay, mesh, one, two, ops };
}

describe("wim alerts serve and wim alerts test", () => {
  it("delivers to a session, warns who would hold the alerts, and proves delivery with a synthetic pair", async () => {
    const { relay, one } = await mesh();
    const serve = term(one.root, relay, {}, env);
    const serving = run(serve, "alerts", "serve", "--to", "ops@two", "--listen", "127.0.0.1:0", "--min-severity", "warning");
    await until(() => serve.out.some((l) => l.startsWith("alerts running as alerts@one")), 10_000, "alerts running");
    expect(said(serve)).toMatch(/listening on http:\/\/127\.0\.0\.1:\d+, delivering to ops@two \(Ctrl-C to stop\)\./);
    expect(serve.err).toContain("wim: note: wim alerts posts relayed text (what the alert sources wrote), and a session holds relayed text unless its device trusts the sending device with --relayed:");
    expect(serve.err).toContain("  ops@two holds them unless two trusts one with --relayed, which this device cannot see. If two does not yet, on two, run: wim devices trust one --relayed");

    const tester = term(one.root, relay, { fetch }, env);
    expect(await run(tester, "alerts", "test", "--url", urlOf(serve))).toBe(0);
    expect(tester.out).toEqual([
      `wim alerts test: a synthetic firing alert, then its resolution, to ${urlOf(serve)}`,
      "  firing: delivered (ops@two routed)",
      "  resolved: delivered (ops@two routed)",
      "A recipient sees them only if its device delivers relayed text from this device; wim held list on that device shows any it holds.",
    ]);
    serve.stop.abort();
    expect(await serving).toBe(0);
  }, 30_000);

  it("joins a room once and delivers to its members, over TLS when it listens beyond loopback", async () => {
    const { relay, one, ops } = await mesh();
    await ops.joinRoom("#alerts");
    const dir = await scratch("alerts-tls");
    const made = selfSignedCert(["localhost", "127.0.0.1"], new Date());
    await fs.writeFile(join(dir, "key.pem"), made.key, { mode: 0o600 });
    await fs.writeFile(join(dir, "cert.pem"), made.cert);
    const serve = term(one.root, relay, {}, env);
    const serving = run(serve, "alerts", "serve", "--to", "#alerts", "--listen", "0.0.0.0:0", "--tls-cert", join(dir, "cert.pem"), "--tls-key", join(dir, "key.pem"), "--as", "pager");
    await until(() => serve.out.some((l) => l.startsWith("alerts running as pager@one")), 10_000, "alerts running");
    expect(urlOf(serve)).toMatch(/^https:\/\/0\.0\.0\.0:\d+$/);
    expect(serve.err).toContain("  #alerts: ops@two holds them unless two trusts one with --relayed, which this device cannot see. If two does not yet, on two, run: wim devices trust one --relayed");
    const port = new URL(urlOf(serve)).port;
    // The test command sends over plain loopback HTTP, so this one posts itself, trusting the certificate.
    const { request } = await import("node:https");
    const post = (status: "firing" | "resolved") =>
      new Promise<number | undefined>((resolve, reject) => {
        const body = JSON.stringify({ version: "4", status, receiver: "r", alerts: [{ status, labels: { alertname: "Disk" } }] });
        const req = request({ host: "127.0.0.1", port, path: "/alertmanager", method: "POST", ca: made.cert, servername: "localhost", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" } }, (res) => {
          res.resume();
          resolve(res.statusCode);
        });
        req.on("error", reject);
        req.end(body);
      });
    expect(await post("firing")).toBe(200);
    expect(await post("resolved")).toBe(200);
    serve.stop.abort();
    expect(await serving).toBe(0);
  }, 30_000);

  it("takes Sentry's signed webhooks on /sentry with --sentry-secret-env", async () => {
    const { relay, one } = await mesh();
    const serve = term(one.root, relay, {}, env);
    const serving = run(serve, "alerts", "serve", "--to", "ops@two", "--listen", "127.0.0.1:0", "--sentry-secret-env", "WIM_SENTRY_SECRET");
    await until(() => serve.out.some((l) => l.startsWith("alerts running")), 10_000, "alerts running");
    const body = JSON.stringify({ action: "critical", data: { description_title: "Too many errors", metric_alert: { alert_rule: { name: "errors" } } } });
    const post = (signature: string) =>
      fetch(`${urlOf(serve)}/sentry`, { method: "POST", headers: { "content-type": "application/json", "sentry-hook-resource": "metric_alert", "sentry-hook-signature": signature }, body });
    expect((await post("0".repeat(64))).status).toBe(401);
    const answer = await post(createHmac("sha256", SENTRY_SECRET).update(body).digest("hex"));
    expect(await answer.json()).toEqual({ t: "alerts.sent", delivered: true, results: [{ to: "ops@two", status: "routed" }] });
    serve.stop.abort();
    expect(await serving).toBe(0);
    expect(said(serve)).not.toContain(SENTRY_SECRET);
  }, 30_000);

  it("refuses what it cannot run with, before connecting", async () => {
    const relay = new RelayHarness();
    const { devices } = await makeMesh(relay, ["one"]);
    const t = term(devices[0]!.root, relay, {}, env);
    const cases: [string[], string][] = [
      [["alerts"], "usage: wim alerts serve --to <session@device | #room> | wim alerts test"],
      [["alerts", "serve", "extra", "--to", "#a"], "usage: wim alerts serve"],
      [["alerts", "serve"], "wim alerts serve needs --to <session@device | #room>"],
      [["alerts", "serve", "--to", "nobody"], "wim alerts serve needs --to"],
      [["alerts", "serve", "--to", "#a", "--tls-cert", "c.pem"], "--tls-cert and --tls-key go together"],
      [["alerts", "serve", "--to", "#a", "--tls-key", "k.pem"], "--tls-cert and --tls-key go together"],
      [["alerts", "serve", "--to", "#a", "--listen", "example.com:80"], "--listen must be host:port"],
      [["alerts", "serve", "--to", "#a", "--min-severity", "page"], "--min-severity must be one of info, warning, error, critical"],
      [["alerts", "serve", "--to", "#a", "--token-env", "1X"], "1X is not an environment variable name"],
      [["alerts", "serve", "--to", "#a", "--token-env", "UNSET_TOKEN"], "environment variable UNSET_TOKEN is not set"],
      [["alerts", "serve", "--to", "#a", "--listen", "0.0.0.0:0"], "refusing to listen on 0.0.0.0 without TLS"],
      [["alerts", "serve", "--to", "#a", "--sentry-secret-env", "1S"], "1S is not an environment variable name"],
      [["alerts", "serve", "--to", "#a", "--sentry-secret-env", "WIM_ALERTS_TOKEN"], "--sentry-secret-env must name another variable than --token-env"],
      [["alerts", "serve", "--to", "#a", "--sentry-secret-env", "UNSET_SECRET"], "environment variable UNSET_SECRET is not set"],
      [["alerts", "test", "extra"], "usage: wim alerts test"],
      [["alerts", "test", "--token-env", "UNSET_TOKEN"], "environment variable UNSET_TOKEN is not set"],
      [["alerts", "test", "--url", "http://10.0.0.5:9095"], "--url must be https, or http to a loopback address"],
      [["alerts", "serve", "--to", "#a", "--listen", "0.0.0.0:0", "--tls-cert", "/nonexistent/c.pem", "--tls-key", "/nonexistent/k.pem"], "ENOENT"],
      [["alerts", "serve", "--to", "#a", "--bogus"], "unknown flag --bogus for wim alerts"],
    ];
    const dials = relay.dials.length;
    for (const [argv, message] of cases) {
      t.err.length = 0;
      expect(await run(t, ...argv), argv.join(" ")).not.toBe(0);
      expect(t.err.join("\n"), argv.join(" ")).toContain(message);
    }
    // Refused before connecting: no session was announced, and the relay was never dialled.
    expect(said(t)).not.toContain("alerts running");
    expect(relay.dials.length).toBe(dials);
    expect(said(t)).not.toContain(TOKEN);
    expect(said(t)).not.toContain(SENTRY_SECRET);
  }, 30_000);

  it("says when the receiver cannot be reached", async () => {
    const relay = new RelayHarness();
    const t = term(await scratch("alerts-down"), relay, {}, env);
    expect(await run(t, "alerts", "test", "--url", "http://127.0.0.1:9")).toBe(1);
    expect(said(t)).toContain("  firing: could not reach http://127.0.0.1:9/alertmanager (no network in tests); is wim alerts serve running there?");
    // Without --url, the receiver's default address.
    expect(await run(t, "alerts", "test")).toBe(1);
    expect(said(t)).toContain("  firing: could not reach http://127.0.0.1:9095/alertmanager (no network in tests); is wim alerts serve running there?");
  });

  it("keeps running when the relay does not answer the peer list, and says so", async () => {
    const relay = new RelayHarness();
    const { devices } = await makeMesh(relay, ["one"]);
    relay.toRelay = (text) => (text.startsWith('{"t":"peers"') ? undefined : text);
    const t = term(devices[0]!.root, relay, {}, env);
    const serving = run(t, "alerts", "serve", "--to", "#alerts", "--listen", "127.0.0.1:0");
    await until(() => t.err.some((l) => l.startsWith("wim: warning: could not list the peers")), 25_000, "the fallback warning");
    await until(() => t.out.some((l) => l.startsWith("alerts running")), 10_000, "alerts running");
    t.stop.abort();
    expect(await serving).toBe(0);
  }, 40_000);
});
