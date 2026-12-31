// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished, vi } from "vitest";
import { parseConfig } from "../src/config.ts";
import { emptyState, readState, writeDecision, type Incident } from "../src/state.ts";
import { TwilioProvider } from "../src/twilio.ts";
import { Budget, estimate } from "../src/voice/budget.ts";
import { voicePaging } from "../src/voice/paging.ts";
import { Watcher, type WatcherDeps } from "../src/watch.ts";
import { ACCOUNT, baseConfig, Clock, FakeProvider, FAKE_FROM, FAKE_TO, KEY_SECRET, KEY_SID, scratch } from "./helpers.ts";

const limits = { seconds: 90, concurrent: 1, dailyCalls: 3, centsPerMinute: 20, dailyCents: 100 };
const sid = "CA" + "1".repeat(32);
const request = { to: FAKE_TO, from: FAKE_FROM, message: "private", summary: "private", attempt: 1, ringSeconds: 25, amdTimeoutSeconds: 5 };
function fixture() {
  const clock = new Clock();
  const db = new DatabaseSync(":memory:");
  onTestFinished(() => db.close());
  const enabled = vi.fn(() => true);
  const config = { db, now: clock.now, limits, scope: "demo", enabled, destination: FAKE_TO };
  const budget = new Budget(config);
  const http = vi.fn<typeof fetch>();
  const twilio = new TwilioProvider({ accountSid: ACCOUNT, keySid: KEY_SID, keySecret: KEY_SECRET }, { now: clock.now, fetch: http });
  const standard = new FakeProvider([[{ status: "completed" }]], [], clock);
  const active = vi.fn(() => ["a"]);
  const voice = voicePaging({ twilio, budget, origin: "https://example.org", sleep: clock.sleep });
  const provider = voice(standard, active, 2, false);
  return { db, budget, config, clock, http, enabled, twilio, standard, voice, provider, active };
}

it("reserves concurrent calls and rolling spend across restarts without retaining numbers", () => {
  const { budget, config, clock, enabled, db } = fixture();
  expect(estimate(61000, 20)).toEqual({ minutes: 2, cents: 40 });
  expect(budget.reserve("one", FAKE_FROM, "inbound")).toEqual({ direction: "inbound" });
  expect(budget.reserve("two", FAKE_FROM, "inbound")).toBeUndefined();
  budget.finish("one");
  expect(new Budget(config).reserve("one", FAKE_FROM, "inbound")).toBeUndefined();
  expect(budget.reserve("two", FAKE_FROM, "inbound")).toBeTruthy();
  clock.t += 200000;
  expect(budget.reserve("three", FAKE_FROM, "inbound")).toBeUndefined();
  const other = new Budget({ ...config, limits: { ...limits, dailyCalls: 1 }, scope: "other" });
  expect(other.reserve("four", FAKE_FROM, "inbound")).toBeTruthy();
  other.finish("four");
  expect(other.reserve("five", FAKE_FROM, "inbound")).toBeUndefined();
  enabled.mockReturnValue(false);
  clock.t += 3 * 86400000;
  expect(budget.reserve("five", FAKE_FROM, "inbound")).toBeUndefined();
  enabled.mockReturnValue(true);
  expect(budget.reserve("five", FAKE_FROM, "inbound")).toBeTruthy();
  const rows = db.prepare("SELECT * FROM calls").all();
  expect(rows).toHaveLength(1);
  expect(JSON.stringify(rows)).not.toContain(FAKE_FROM);
});

it("binds the REST sid, destination and direction, and never gives a conference receipt for AI", async () => {
  const { http, provider, budget, enabled, standard } = fixture();
  expect(budget.dial(FAKE_FROM, "a", 1)).toBeUndefined();
  http.mockResolvedValueOnce(Response.json({ sid }));
  const { ref } = await provider.createCall(request);
  const body = new URLSearchParams(String(http.mock.calls[0]![1]!.body));
  expect(body.get("Url")).toBe("https://example.org/voice");
  expect(body.get("TimeLimit")).toBe("90");
  expect(body.has("Twiml")).toBe(false);
  expect(body.toString()).not.toContain("private");
  expect(budget.reserve(sid, FAKE_TO, "other")).toBeUndefined();
  expect(budget.reserve(sid, FAKE_FROM, "outbound-api")).toBeUndefined();
  enabled.mockReturnValueOnce(false);
  expect(budget.reserve(sid, FAKE_TO, "outbound-api")).toBeUndefined();
  expect(budget.reserve(sid, FAKE_TO, "outbound-api")).toEqual({ direction: "outbound", incident: "a" });
  expect(budget.reserve(sid, FAKE_TO, "outbound-api")).toBeUndefined();
  http.mockResolvedValueOnce(Response.json({ status: "in-progress", acknowledged: true })).mockResolvedValueOnce(Response.json({ status: "completed" }));
  expect((await provider.readCall(ref)).acknowledged).toBe(false);
  expect(budget.remaining("a")).toBeGreaterThan(0);
  await provider.readCall(ref);
  expect(budget.remaining("a")).toBe(0);
  const next = await provider.createCall({ ...request, attempt: 2 });
  expect(standard.calls).toHaveLength(1);
  expect((await provider.readCall(next.ref)).status).toBe("completed");
  await provider.endCall(next.ref, "completed");
  expect(await provider.ownedNumber(FAKE_FROM)).toBeTruthy();
  await provider.sendSms(FAKE_TO, FAKE_FROM, "test");
  expect(standard.sms).toHaveLength(1);
});

it("bounds ambiguous failures and never overlaps a prior voice call on restart", async () => {
  for (const value of [{}, { sid: "wrong" }]) {
    const { http, provider, voice, standard, active, clock } = fixture();
    http.mockResolvedValueOnce(Response.json(value));
    await expect(provider.createCall(request)).rejects.toThrow("Conversation unavailable");
    const start = clock.t;
    await voice(standard, active, 2, true).createCall(request);
    expect(clock.t - start).toBe(145000);
    await expect(voice(standard, active, 2, true).createCall(request)).rejects.toThrow("budget exhausted");
    expect(standard.calls).toHaveLength(1);
  }
  const { active, http, provider } = fixture();
  http.mockRejectedValueOnce(new Error("unknown"));
  await expect(provider.createCall(request)).rejects.toThrow("unavailable");
  active.mockReturnValueOnce(["a"]).mockReturnValue([]);
  await expect(provider.createCall(request)).rejects.toThrow("closed");
  await expect(provider.createCall(request)).rejects.toThrow("closed");
});

it("rings the ordinary way at once when the provider refuses the conversation", async () => {
  for (const status of [400, 401, 429]) {
    const { http, provider, budget, standard, clock, db } = fixture();
    http.mockResolvedValueOnce(Response.json({ code: 21205, message: "private" }, { status }));
    const start = clock.t;
    await provider.createCall(request);
    expect(standard.calls).toHaveLength(1);
    await provider.createCall({ ...request, attempt: 2 }).catch(() => undefined);
    expect(clock.t).toBe(start);
    expect(budget.remaining("a")).toBe(0);
    // Released from the wait, never from the spend.
    expect(db.prepare("SELECT cents FROM calls").all()).toHaveLength(1);
  }
  const lost = fixture();
  lost.http.mockImplementationOnce(async () => {
    lost.db.exec("DROP TABLE calls");
    return new Response("", { status: 403 });
  });
  await lost.provider.createCall(request);
  expect(lost.standard.calls).toHaveLength(1);
  // A server error may come after the call was placed: nothing else rings beside it.
  const unsure = fixture();
  unsure.http.mockResolvedValueOnce(new Response("", { status: 503 }));
  await expect(unsure.provider.createCall(request)).rejects.toThrow("Conversation unavailable");
  expect(unsure.standard.calls).toHaveLength(0);
  expect(unsure.budget.remaining("a")).toBeGreaterThan(0);
});

it("preserves ordinary paging on budget and provider failures", async () => {
  const { active, http, provider, standard, db } = fixture();
  active.mockReturnValueOnce(["a", "b"]);
  await provider.createCall(request);
  http.mockResolvedValueOnce(Response.json({ sid }));
  const { ref } = await provider.createCall(request);
  http.mockRejectedValue(new Error("failure"));
  await expect(provider.readCall(ref)).rejects.toThrow("unavailable");
  await provider.endCall(ref, "in-progress");
  active.mockReturnValue([]);
  await provider.endCall(ref, "in-progress");
  active.mockReturnValue(["c"]);
  db.exec("DROP TABLE calls");
  await provider.endCall(ref, "queued");
  await provider.createCall(request);
  expect(standard.calls).toHaveLength(2);
});

function watch(cls: "wake" | "agent-confirm" = "wake") {
  const f = fixture();
  const base = baseConfig();
  const config = parseConfig(JSON.stringify({
    ...base, phone: { ...base.phone as object, call: { attempts: 2, finalSms: false } },
    sources: [{ type: "prometheus", name: "prom", url: "https://prom.example" }],
    rules: [{ match: ['severity="critical"'], class: cls }],
    classes: { ...base.classes as object, wake: { channel: "call" }, "agent-confirm": { channel: "call" } },
  }));
  const dir = scratch();
  const deps: WatcherDeps = {
    config, configPath: "example", state: emptyState(), stateDir: dir, webhooks: new Map(), log: vi.fn(),
    now: f.clock.now, sleep: f.clock.sleep, secret: async () => "", voice: f.voice,
    fetch: async () => Response.json({ status: "success", data: { alerts: [
      { labels: { alertname: "Wake", severity: "critical" }, state: "firing", annotations: {} },
    ] } }),
    phone: { to: FAKE_TO, provider: f.standard },
  };
  const watcher = new Watcher(deps);
  const a: Incident = { id: "a", key: "key", name: "test", class: "wake", summary: "", source: "prom", severity: "critical",
    labels: {}, firing: true, status: "paging", firstSeen: f.clock.t, lastSeen: f.clock.t };
  return { ...f, deps, watcher, dir, a };
}

it("keeps the wake live until a persisted phone decision and never acknowledges its neighbor", async () => {
  const { watcher, a, dir, deps } = watch();
  const incidents = watcher.state.incidents;
  incidents.key = a;
  incidents.other = { ...a, key: "other", id: "b" };
  expect(await watcher.acknowledgePhone("z", () => true)).toBe(false);
  expect(await watcher.acknowledgePhone("a", () => false)).toBe(false);
  a.status = "paged";
  const commit = watcher.acknowledgePhone("a", () => true);
  const duplicate = watcher.acknowledgePhone("a", () => true);
  expect(a.status).toBe("paged");
  expect(await commit).toBe(true);
  expect(await duplicate).toBe(false);
  const saved = (await readState(dir)).state;
  expect(saved.incidents.key).toMatchObject({ by: "phone", status: "acked" });
  expect(saved.incidents.other!.status).toBe("paging");
  expect(deps.log).toHaveBeenCalledWith("incident a: acknowledged by a verified caller");
  const restarted = new Watcher({ ...deps, state: saved });
  expect(restarted.state.incidents.key!.status).toBe("acked");
  expect(restarted.state.incidents.other!.status).toBe("waiting");
  for (const change of [{ voice: undefined }, { phone: undefined }]) {
    expect(await new Watcher({ ...deps, ...change }).acknowledgePhone("b", () => true)).toBe(false);
  }
});

it("does not silence a replacement, resolution or independent decision during a write", async () => {
  for (const reason of ["replace", "clear", "decision"]) {
    const { watcher, a, dir } = watch();
    watcher.state.incidents.key = a;
    const committing = watcher.acknowledgePhone("a", () => true);
    await Promise.resolve();
    if (reason === "replace") watcher.state.incidents.key = { ...a, id: "c" };
    if (reason === "clear") a.firing = false;
    if (reason === "decision") a.status = "listed";
    expect(await committing).toBe(false);
    expect(a.status).not.toBe("acked");
    expect((await readState(dir)).state.incidents.key!.status).not.toBe("acked");
  }
});

it("picks the first call for a conversation, then uses the normal retry loop on disconnect", async () => {
  const { watcher, http, standard } = watch();
  http.mockResolvedValueOnce(Response.json({ sid })).mockResolvedValueOnce(Response.json({ status: "completed" }));
  await watcher.tick();
  await watcher.idle();
  expect(http).toHaveBeenCalledTimes(2);
  expect(standard.calls.map((r) => r.attempt)).toEqual([2]);
  expect(Object.values(watcher.state.incidents)[0]!.status).toBe("paged");
});

it("gives a page someone asks for again every call, and one a restart cut short only what was left", async () => {
  const { watcher, http, standard, dir, budget, deps } = watch("agent-confirm");
  const ended = [{ status: "completed" }];
  standard.scenarios.push(ended, ended, ended);
  http.mockResolvedValueOnce(Response.json({ sid })).mockResolvedValueOnce(Response.json({ status: "completed" }));
  await watcher.tick();
  await watcher.idle();
  expect(standard.calls).toHaveLength(1);
  const { id } = Object.values(watcher.state.incidents)[0]!;
  await writeDecision(dir, { v: 1, id, action: "escalate", by: "person", at: 1 });
  await watcher.tick();
  await watcher.idle();
  expect(standard.calls.map((r) => r.attempt)).toEqual([2, 1, 2]);
  expect(http).toHaveBeenCalledTimes(2);
  // A stop in the middle of a page: only the calls it had left, none when both were placed.
  for (const [used, left] of [[1, 1], [2, 0]] as const) {
    const state = structuredClone(watcher.state);
    Object.values(state.incidents)[0]!.status = "paging";
    budget.renew([id]);
    for (let n = 0; n < used; n++) budget.attempt([id], 2);
    const before = standard.calls.length;
    const restarted = new Watcher({ ...deps, state });
    await restarted.tick();
    await restarted.idle();
    expect(standard.calls.length - before).toBe(left);
  }
});
