// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { randomBytes } from "node:crypto";
import { request as httpsRequest } from "node:https";
import { connect } from "node:net";
import { selfSignedCert } from "@worldinmotion/relay-node";
import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.ts";
import { fold, listenWebhook, MAX_BODY, MAX_SOURCE_ALERTS, normalize, pointer, pollHttpJson, pollPrometheus, SOURCE_OVER_CAPACITY, SourceError, WebhookSet } from "../src/sources.ts";
import { baseConfig, fakeFetch } from "./helpers.ts";

const TOKEN = randomBytes(16).toString("hex");
const secret = (name: string): Promise<string> => Promise.resolve(`value-of-${name}`);

const promBody = (alerts: unknown[]): string => JSON.stringify({ status: "success", data: { alerts } });

describe("fold and normalize", () => {
  it("folds to one line and cuts", () => {
    expect(fold("a\nb c​ d\t\te", 100)).toBe("a b c d e");
    expect(fold("abcdefghij", 8)).toBe("abcde...");
  });

  it("keeps only label names and string values a matcher can read, and always sets alertname, severity and source", () => {
    const a = normalize("prom", "Disk", "critical", { team: "a\nb", "bad-name": "x", n: 5, alertname: "spoofed", source: "spoofed" }, "full", 3, 1000);
    expect(a.labels).toEqual({ team: "a b", alertname: "Disk", severity: "critical", source: "prom" });
    expect(a).toMatchObject({ source: "prom", name: "Disk", severity: "critical", summary: "full", value: 3, since: 1000 });
    expect(a.key).toMatch(/^[0-9a-f]{32}$/);
    expect(normalize("prom", "Disk", "critical", { team: "a\nb" }, "other summary").key).toBe(a.key);
    expect(normalize("other", "Disk", "critical", { team: "a\nb" }, "").key).not.toBe(a.key);
    // The key reads the raw value, so two values that fold to the same display stay two alerts.
    expect(normalize("prom", "Disk", "critical", { team: "a b" }, "").key).not.toBe(a.key);
    const b = normalize("prom", "X", "", {}, "", Number.NaN, Number.NaN);
    expect("value" in b || "since" in b).toBe(false);
    const many = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`l${i}`, "v"]));
    expect(Object.keys(normalize("p", "X", "", many, "").labels)).toHaveLength(32 + 3);
  });

  it("keys on every label, past the display limit and in any order", () => {
    const many = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`l${String(i).padStart(2, "0")}`, "v"]));
    // `zz` sorts after the 32 labels kept for display, so only the key can tell the two apart.
    const one = normalize("h", "X", "", { ...many, zz: "1" }, "");
    const two = normalize("h", "X", "", { ...many, zz: "2" }, "");
    expect("zz" in one.labels).toBe(false);
    expect(one.labels).toEqual(two.labels);
    expect(one.key).not.toBe(two.key);
    expect(Object.keys(one.labels)).toHaveLength(32 + 3);
    const reversed = Object.fromEntries(Object.entries({ ...many, zz: "1" }).reverse());
    const back = normalize("h", "X", "", reversed, "");
    expect(back.key).toBe(one.key);
    expect(back.labels).toEqual(one.labels);
  });

  it("keys on a label named __proto__ like any other", () => {
    // As a source's JSON carries it: an own key, which a plain object's assignment would turn into its prototype.
    const one = normalize("h", "X", "", JSON.parse('{"__proto__": "a", "team": "t"}') as Record<string, unknown>, "");
    const two = normalize("h", "X", "", JSON.parse('{"__proto__": "b", "team": "t"}') as Record<string, unknown>, "");
    const none = normalize("h", "X", "", { team: "t" }, "");
    expect(one.key).not.toBe(two.key);
    expect(one.key).not.toBe(none.key);
    expect(Object.hasOwn(one.labels, "__proto__")).toBe(true);
    expect(Object.getPrototypeOf(one.labels)).toBe(Object.prototype);
  });

  it("keys on the whole value, past the display cut", () => {
    const stem = "x".repeat(125);
    const one = normalize("h", "X", "", { id: `${stem}AAAA` }, "");
    const two = normalize("h", "X", "", { id: `${stem}BBBB` }, "");
    expect(one.labels["id"]).toBe(two.labels["id"]);
    expect(one.key).not.toBe(two.key);
  });

  it("keeps a start time only when it is a real date", () => {
    for (const bad of [-1, 8_640_000_000_000_001, Number.POSITIVE_INFINITY]) expect("since" in normalize("h", "X", "", {}, "", undefined, bad)).toBe(false);
    expect(normalize("h", "X", "", {}, "", undefined, 0).since).toBe(0);
    expect(normalize("h", "X", "", {}, "", undefined, 8_640_000_000_000_000).since).toBe(8_640_000_000_000_000);
  });
});

describe("pointer", () => {
  it("follows RFC 6901 through objects and arrays", () => {
    const doc = { a: [{ "b/c": { "d~e": 1 } }], z: 0 };
    expect(pointer(doc, "")).toBe(doc);
    expect(pointer(doc, "/a/0/b~1c/d~0e")).toBe(1);
    expect(pointer(doc, "/a/1")).toBeUndefined();
    expect(pointer(doc, "/a/01")).toBeUndefined();
    expect(pointer(doc, "/zz")).toBeUndefined();
    expect(pointer(doc, "/z/x")).toBeUndefined();
    expect(pointer(doc, "/toString")).toBeUndefined();
  });
});

describe("pollPrometheus", () => {
  it("reads the firing alerts with the bearer token, skipping pending and malformed ones", async () => {
    const net = fakeFetch([
      {
        body: promBody([
          { state: "firing", labels: { alertname: "Disk", severity: "critical", team: "x" }, annotations: { summary: "Disk full" }, value: "7e+00", activeAt: "2026-01-01T00:00:00Z" },
          { state: "firing", labels: { alertname: 5 } },
          { state: "pending", labels: { alertname: "Later" } },
          { state: "firing" },
          { state: "firing", labels: { severity: { no: 1 } } },
          "junk",
        ]),
      },
    ]);
    const alerts = await pollPrometheus("prom", "https://p.example/api/v1/alerts", "PROM_TOKEN", { fetch: net.fetch, secret });
    expect(net.sent[0]!.headers["authorization"]).toBe("Bearer value-of-PROM_TOKEN");
    expect(alerts).toHaveLength(3);
    expect(alerts[2]).toMatchObject({ name: "", severity: "" });
    expect(alerts[0]).toMatchObject({ name: "Disk", severity: "critical", summary: "Disk full", value: 7, since: Date.parse("2026-01-01T00:00:00Z") });
    expect(alerts[1]).toMatchObject({ name: "5", severity: "", summary: "" });
  });

  it("sends no token when the source names none, and turns every failure into a SourceError", async () => {
    const ok = fakeFetch([{ body: promBody([]) }]);
    expect(await pollPrometheus("prom", "https://p.example/", undefined, { fetch: ok.fetch, secret })).toEqual([]);
    expect(ok.sent[0]!.headers["authorization"]).toBeUndefined();
    const cases: Array<[Parameters<typeof fakeFetch>[0][number], string]> = [
      [new TypeError("fetch failed"), "unreachable: TypeError: fetch failed"],
      [{ status: 503 }, "HTTP 503"],
      [{ body: "x".repeat(MAX_BODY + 1) }, `the response is over ${MAX_BODY} bytes`],
      // Counted in bytes, not characters: two bytes each.
      [{ body: "é".repeat(MAX_BODY / 2 + 1) }, `the response is over ${MAX_BODY} bytes`],
      [{ body: "<html>" }, "the response is not JSON"],
      [{ body: JSON.stringify({ status: "error" }) }, "the response is not a Prometheus alerts answer"],
      [{ body: JSON.stringify({ status: "success", data: { alerts: {} } }) }, "the response is not a Prometheus alerts answer"],
      [{ body: "[]" }, "the response is not a Prometheus alerts answer"],
    ];
    for (const [answer, message] of cases) {
      const net = fakeFetch([answer]);
      const got = await pollPrometheus("prom", "https://p.example/", undefined, { fetch: net.fetch, secret }).catch((e: unknown) => e);
      expect(got).toBeInstanceOf(SourceError);
      expect((got as Error).message).toBe(message);
    }
    // A token a header cannot carry is refused by name before any request; a transport error that
    // quotes the token has it masked, so neither reaches the log or state.json.
    const bad = fakeFetch([{ body: promBody([]) }]);
    const odd = (): Promise<string> => Promise.resolve("tok-1234\nsecret-part");
    await expect(pollPrometheus("prom", "https://p.example/", "PROM_TOKEN", { fetch: bad.fetch, secret: odd })).rejects.toThrow(/^the secret PROM_TOKEN is not a bearer token a header can carry$/);
    expect(bad.sent).toEqual([]);
    const quoting = fakeFetch([new TypeError("invalid header Bearer tok-abcdef")]);
    const tok = (): Promise<string> => Promise.resolve("tok-abcdef");
    await expect(pollPrometheus("prom", "https://p.example/", "PROM_TOKEN", { fetch: quoting.fetch, secret: tok })).rejects.toThrow(/^unreachable: TypeError: invalid header Bearer \[redacted\]$/);
    // A declared length past the limit is refused without reading the body.
    let pulled = 0;
    const declared = (() =>
      Promise.resolve(
        new Response(new ReadableStream({ pull: (c) => void (pulled++, c.enqueue(new TextEncoder().encode("{}")), c.close()) }), { headers: { "content-length": String(MAX_BODY + 1) } }),
      )) as unknown as typeof fetch;
    await expect(pollPrometheus("prom", "https://p.example/", undefined, { fetch: declared, secret })).rejects.toThrow(`the response is over ${MAX_BODY} bytes`);
    expect(pulled).toBeLessThanOrEqual(1);
    // A response with no body at all reads as empty.
    const empty = (() => Promise.resolve(new Response(null, { status: 204 }))) as unknown as typeof fetch;
    await expect(pollPrometheus("prom", "https://p.example/", undefined, { fetch: empty, secret })).rejects.toThrow("the response is not JSON");
  });
});

describe("pollHttpJson", () => {
  const settings = (fields: Record<string, string>, items = "/alerts") => {
    const c = parseConfig(JSON.stringify({ ...baseConfig(), sources: [{ type: "http-json", name: "api", url: "https://s.example/a", bearerSecret: "API_TOKEN", items, fields }] }));
    return c.sources[0] as Extract<(typeof c.sources)[number], { type: "http-json" }>;
  };

  it("reads each item's fields by pointer; an item without an id or name is skipped", async () => {
    const net = fakeFetch([
      {
        body: JSON.stringify({
          alerts: [
            { id: 1, title: "Down", level: "critical", tags: { team: "a" }, text: "It is down", score: 9 },
            { id: "2", title: "Slow", tags: "no", score: "9" },
            { title: "no id" },
            { id: 3, title: { not: "a string" } },
          ],
        }),
      },
    ]);
    const alerts = await pollHttpJson(settings({ id: "/id", name: "/title", severity: "/level", labels: "/tags", summary: "/text", value: "/score" }), { fetch: net.fetch, secret });
    expect(alerts).toHaveLength(2);
    expect(alerts[0]).toMatchObject({ name: "Down", severity: "critical", summary: "It is down", value: 9, labels: { team: "a", id: "1" } });
    expect(alerts[1]).toMatchObject({ name: "Slow", severity: "", summary: "", labels: { id: "2" } });
    expect(alerts[1]!.value).toBeUndefined();
    const bare = fakeFetch([{ body: JSON.stringify([{ id: "x", title: "T" }]) }]);
    expect((await pollHttpJson(settings({ id: "/id", name: "/title" }, ""), { fetch: bare.fetch, secret }))[0]).toMatchObject({ name: "T", severity: "", summary: "" });
  });

  it("caps the items at MAX_SOURCE_ALERTS after skipping unusable ones, and logs the count", async () => {
    const items = [...Array.from({ length: 50 }, () => ({ title: "no id" })), ...Array.from({ length: MAX_SOURCE_ALERTS + 1 }, (_, i) => ({ id: i, title: "A" }))];
    const lines: string[] = [];
    const net = fakeFetch([{ body: JSON.stringify(items) }]);
    expect(await pollHttpJson(settings({ id: "/id", name: "/title" }, ""), { fetch: net.fetch, secret, log: (l) => lines.push(l) })).toHaveLength(MAX_SOURCE_ALERTS);
    expect(lines).toEqual([`source api: ${MAX_SOURCE_ALERTS + 1} alerts firing; the 1 past ${MAX_SOURCE_ALERTS} are dropped`]);
  });

  it("refuses a response with no list where items points", async () => {
    for (const items of ["/alerts", ""]) {
      const net = fakeFetch([{ body: JSON.stringify({ alerts: {} }) }]);
      await expect(pollHttpJson(settings({ id: "/id", name: "/t" }, items), { fetch: net.fetch, secret })).rejects.toThrow(`nothing is a list at ${items || "the top"}`);
    }
  });
});

describe("WebhookSet", () => {
  const payload = (status: string, alerts: unknown[]) => ({ version: "4", status, receiver: "wim", alerts });

  it("adds firing alerts, removes resolved ones, and forgets what is not heard again", () => {
    const set = new WebhookSet("am", 1000);
    expect(set.apply({ nope: true }, 0)).toBeUndefined();
    expect(set.apply(payload("firing", [{ status: "firing", labels: { alertname: "A", severity: "warning" }, annotations: { summary: "s" }, startsAt: "2026-01-01T00:00:00Z" }, { status: "firing", labels: {} }]), 0)).toBe(2);
    const now = set.current(500);
    expect(now.map((a) => a.name).sort()).toEqual(["", "A"]);
    expect(now.find((a) => a.name === "A")).toMatchObject({ severity: "warning", summary: "s", since: Date.parse("2026-01-01T00:00:00Z"), source: "am" });
    expect(set.apply(payload("resolved", [{ status: "resolved", labels: { alertname: "A", severity: "warning" } }]), 600)).toBe(1);
    expect(set.current(700).map((a) => a.name)).toEqual([""]);
    expect(set.current(1001)).toEqual([]);
  });

  it(`holds at most ${MAX_SOURCE_ALERTS}: new ones past it are dropped and logged, refreshes and resolutions still apply`, () => {
    const logs: string[] = [];
    const set = new WebhookSet("am", 60_000, (l) => logs.push(l));
    const firing = (n: number, from = 0) => Array.from({ length: n }, (_, i) => ({ status: "firing", labels: { alertname: `A${from + i}` } }));
    expect(set.apply(payload("firing", firing(MAX_SOURCE_ALERTS + 1)), 0)).toBe(MAX_SOURCE_ALERTS + 1);
    expect(set.current(0)).toHaveLength(MAX_SOURCE_ALERTS);
    expect(logs).toEqual([`source am: ${MAX_SOURCE_ALERTS} alerts held already; 1 new firing alert(s) dropped`]);
    set.apply(payload("firing", [...firing(1), { status: "resolved", labels: { alertname: "A1" } }]), 10);
    expect(set.current(10)).toHaveLength(MAX_SOURCE_ALERTS - 1);
    expect(logs).toHaveLength(1);
    // With room again, a new one goes in; with no log, the drop is silent.
    set.apply(payload("firing", firing(2, 1000)), 20);
    expect(set.current(20)).toHaveLength(MAX_SOURCE_ALERTS);
    const quiet = new WebhookSet("q", 60_000);
    quiet.apply(payload("firing", firing(MAX_SOURCE_ALERTS + 1)), 0);
    expect(quiet.current(0)).toHaveLength(MAX_SOURCE_ALERTS);
  });

  it("raises its own over-capacity alert while it drops, counting drops within the stale time and starting again after it", () => {
    const set = new WebhookSet("am", 60_000);
    const firing = (n: number, from = 0) => Array.from({ length: n }, (_, i) => ({ status: "firing", labels: { alertname: `A${from + i}` } }));
    expect(set.overCapacity(0)).toBeUndefined();
    set.apply(payload("firing", firing(MAX_SOURCE_ALERTS + 2)), 0);
    const first = set.overCapacity(0)!;
    expect(first).toMatchObject({ key: "over-capacity:am", name: SOURCE_OVER_CAPACITY, severity: "critical", source: "am", summary: `source am holds ${MAX_SOURCE_ALERTS} alerts and dropped 2 new firing alert(s); some may be wakes` });
    // A payload alert with the same labels gets a label-hash key, never this one, so it cannot stand in for it.
    expect(normalize("am", SOURCE_OVER_CAPACITY, "critical", {}, "").key).toMatch(/^[0-9a-f]{32}$/);
    set.apply(payload("firing", [{ status: "firing", labels: { alertname: SOURCE_OVER_CAPACITY, severity: "critical" } }]), 10);
    set.apply(payload("firing", firing(1, 2000)), 30_000);
    expect(set.overCapacity(30_000)!.summary).toContain("dropped 4 new");
    expect(set.overCapacity(90_000)).toBeDefined();
    expect(set.overCapacity(90_001)).toBeUndefined();
    // What went stale is gone before the cap is counted: a new alert past the stale time is held.
    set.apply(payload("firing", firing(1, 3000)), 100_000);
    expect(set.overCapacity(100_000)).toBeUndefined();
    expect(set.current(100_000).map((a) => a.name)).toEqual(["A3000"]);
    // A drop after the stale time counts afresh.
    set.apply(payload("firing", firing(MAX_SOURCE_ALERTS - 1, 4000)), 100_000);
    set.apply(payload("firing", firing(1, 5000)), 100_000);
    expect(set.overCapacity(100_000)!.summary).toContain("dropped 1 new");
  });

  it("counts a dropped alert once however often it is re-sent, and at most its cap", () => {
    const set = new WebhookSet("am", 60_000);
    const firing = (n: number, from = 0) => Array.from({ length: n }, (_, i) => ({ status: "firing", labels: { alertname: `A${from + i}` } }));
    set.apply(payload("firing", firing(MAX_SOURCE_ALERTS)), 0);
    for (const at of [0, 10, 20]) set.apply(payload("firing", firing(10, 5000)), at);
    expect(set.overCapacity(20)!.summary).toBe(`source am holds ${MAX_SOURCE_ALERTS} alerts and dropped 10 new firing alert(s); some may be wakes`);
    // Each dropped alert is forgotten a stale time after it was last dropped.
    expect(set.overCapacity(60_020)).toBeDefined();
    expect(set.overCapacity(60_021)).toBeUndefined();
    // Past its cap, the oldest dropped alert goes first and the count says there may be more. The
    // held alerts are re-sent first, so the set is still full.
    set.apply(payload("firing", firing(MAX_SOURCE_ALERTS)), 70_000);
    set.apply(payload("firing", firing(MAX_SOURCE_ALERTS + 1, 9000)), 70_000);
    expect(set.overCapacity(70_000)!.summary).toContain(`dropped ${MAX_SOURCE_ALERTS} or more new`);
  });

  it("applies a payload's resolutions before its new firing alerts", () => {
    const set = new WebhookSet("am", 60_000);
    const firing = (n: number) => Array.from({ length: n }, (_, i) => ({ status: "firing", labels: { alertname: `A${i}` } }));
    set.apply(payload("firing", firing(MAX_SOURCE_ALERTS)), 0);
    set.apply(payload("firing", [{ status: "firing", labels: { alertname: "New" } }, { status: "resolved", labels: { alertname: "A0" } }]), 10);
    expect(set.current(10).map((a) => a.name)).toContain("New");
    expect(set.overCapacity(10)).toBeUndefined();
  });

  it("raises the over-capacity alert when the sender says it left alerts out", () => {
    const logs: string[] = [];
    const set = new WebhookSet("am", 60_000, (l) => logs.push(l));
    set.apply({ ...payload("firing", [{ status: "firing", labels: { alertname: "Watchdog" } }]), truncatedAlerts: 1 }, 0);
    expect(set.overCapacity(0)!.summary).toBe("source am was sent a payload that left out 1 alert(s); some may be wakes");
    expect(logs).toEqual(["source am: the sender left 1 alert(s) out of its payload"]);
    expect(set.overCapacity(60_001)).toBeUndefined();
    // With drops at the cap as well, the alert names both; a quiet set logs nothing.
    const both = new WebhookSet("b", 60_000);
    both.apply({ ...payload("firing", Array.from({ length: MAX_SOURCE_ALERTS + 1 }, (_, i) => ({ status: "firing", labels: { alertname: `A${i}` } }))), truncatedAlerts: 3 }, 0);
    expect(both.overCapacity(0)!.summary).toBe(`source b holds ${MAX_SOURCE_ALERTS} alerts and dropped 1 new firing alert(s) and was sent a payload that left out 3 alert(s); some may be wakes`);
  });
});

describe("listenWebhook", () => {
  const body = JSON.stringify({ version: "4", status: "firing", receiver: "wim", alerts: [{ status: "firing", labels: { alertname: "A" } }] });

  it("checks the token before the body, then the body, and keeps the alerts", async () => {
    const set = new WebhookSet("am", 60_000);
    const l = await listenWebhook(set, "127.0.0.1:0", TOKEN, () => 0);
    try {
      expect(l.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/alertmanager$/);
      const post = (path: string, auth: string | undefined, b: string, method = "POST") =>
        fetch(l.url.replace("/alertmanager", path), { method, ...(method === "GET" ? {} : { body: b }), headers: auth === undefined ? {} : { authorization: auth } });
      expect((await post("/alertmanager", undefined, body)).status).toBe(401);
      expect((await post("/alertmanager", "Bearer wrong", body)).status).toBe(401);
      expect((await post("/other", `Bearer ${TOKEN}`, body)).status).toBe(404);
      expect((await post("/alertmanager", `Bearer ${TOKEN}`, "", "GET")).status).toBe(404);
      expect((await post("/alertmanager", `Bearer ${TOKEN}`, '{"a":1,"a":2}')).status).toBe(400);
      const ok = await post("/grafana", `Bearer ${TOKEN}`, body);
      expect([ok.status, await ok.text()]).toEqual([200, "ok 1\n"]);
      expect(set.current(0).map((a) => a.name)).toEqual(["A"]);
      const big = await post("/alertmanager", `Bearer ${TOKEN}`, "x".repeat(MAX_BODY + 10)).catch((e: unknown) => e);
      if (big instanceof Response) expect(big.status).toBe(413);
    } finally {
      await l.close();
    }
  });

  it("serves TLS when given a certificate, and brackets an IPv6 host", async () => {
    const made = selfSignedCert(["localhost", "127.0.0.1"], new Date());
    const set = new WebhookSet("am", 60_000);
    const l = await listenWebhook(set, "[::1]:0", TOKEN, () => 0, { cert: made.cert, key: made.key });
    try {
      expect(l.url).toMatch(/^https:\/\/\[::1\]:\d+\/alertmanager$/);
      const port = Number(new URL(l.url).port);
      const status = await new Promise<number>((resolve, reject) => {
        const req = httpsRequest({ host: "::1", port, path: "/alertmanager", method: "POST", ca: made.cert, servername: "localhost", headers: { authorization: `Bearer ${TOKEN}` } }, (res) => {
          res.resume();
          resolve(res.statusCode!);
        });
        req.on("error", reject);
        req.end(body);
      });
      expect(status).toBe(200);
    } finally {
      await l.close();
    }
  });

  it("stops at once although a sender is still mid-body", async () => {
    const l = await listenWebhook(new WebhookSet("am", 60_000), "127.0.0.1:0", TOKEN, () => 0);
    const u = new URL(l.url);
    const socket = connect(Number(u.port), "127.0.0.1");
    await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
    socket.on("error", () => undefined);
    socket.write(`POST /alertmanager HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${TOKEN}\r\nContent-Length: 1000\r\n\r\n{"alerts":`);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
    await l.close();
    await closed;
  });

  it("rejects when the port is taken", async () => {
    const a = await listenWebhook(new WebhookSet("a", 1), "127.0.0.1:0", TOKEN, () => 0);
    try {
      await expect(listenWebhook(new WebhookSet("b", 1), `127.0.0.1:${new URL(a.url).port}`, TOKEN, () => 0)).rejects.toThrow("EADDRINUSE");
    } finally {
      await a.close();
    }
  });
});

describe("the per-source cap", () => {
  it("drops pending alerts before the cap, so they cannot push a firing one out (regression)", async () => {
    const pending = Array.from({ length: MAX_SOURCE_ALERTS + 100 }, (_, i) => ({ state: "pending", labels: { alertname: `P${i}` } }));
    const net = fakeFetch([{ body: promBody([...pending, { state: "firing", labels: { alertname: "Real" } }]) }]);
    const lines: string[] = [];
    const got = await pollPrometheus("prom", "https://p.example/", undefined, { fetch: net.fetch, secret, log: (l) => lines.push(l) });
    expect(got.map((a) => a.name)).toEqual(["Real"]);
    expect(lines).toEqual([]);
  });

  it("keeps the first MAX_SOURCE_ALERTS firing alerts and logs how many were dropped, with or without a log", async () => {
    const firing = Array.from({ length: MAX_SOURCE_ALERTS + 7 }, (_, i) => ({ state: "firing", labels: { alertname: `F${i}` } }));
    const lines: string[] = [];
    const a = fakeFetch([{ body: promBody(firing) }]);
    expect(await pollPrometheus("prom", "https://p.example/", undefined, { fetch: a.fetch, secret, log: (l) => lines.push(l) })).toHaveLength(MAX_SOURCE_ALERTS);
    expect(lines).toEqual([`source prom: ${MAX_SOURCE_ALERTS + 7} alerts firing; the 7 past ${MAX_SOURCE_ALERTS} are dropped`]);
    const b = fakeFetch([{ body: promBody(firing) }]);
    expect(await pollPrometheus("prom", "https://p.example/", undefined, { fetch: b.fetch, secret })).toHaveLength(MAX_SOURCE_ALERTS);
  });

  it("keeps the required alert when the cap drops others, wherever it was in the answer", async () => {
    const firing = [...Array.from({ length: MAX_SOURCE_ALERTS }, (_, i) => ({ state: "firing", labels: { alertname: `F${i}` } })), { state: "firing", labels: { alertname: "Watchdog" } }];
    const net = fakeFetch([{ body: promBody(firing) }]);
    const got = await pollPrometheus("prom", "https://p.example/", undefined, { fetch: net.fetch, secret, required: "Watchdog" });
    expect(got).toHaveLength(MAX_SOURCE_ALERTS);
    expect(got[0]!.name).toBe("Watchdog");
    expect(got.at(-1)!.name).toBe(`F${MAX_SOURCE_ALERTS - 2}`);
  });
});
