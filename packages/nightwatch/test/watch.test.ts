// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkinPolicy, type Arrival, type Arrivals } from "../src/checkin.ts";
import { parseConfig } from "../src/config.ts";
import { pausePath, removePause, writePause, writeSnoozes } from "../src/controls.ts";
import { Interrupted, ProviderError } from "../src/escalate.ts";
import type { Receipt, WatchDraft } from "../src/local.ts";
import { MAX_SOURCE_ALERTS, SOURCE_OVER_CAPACITY, WebhookSet } from "../src/sources.ts";
import { emptyState, FORGET_MS, readState, writeDecision, type Decision, type State } from "../src/state.ts";
import { heartbeatBody } from "../src/heartbeat.ts";
import { CONFIRM_GRACE_MS, itemName, RESOLVE_MS, SOURCE_DOWN, Watcher, type WatcherDeps } from "../src/watch.ts";
import { baseConfig, Clock, FAKE_TO, FakeProvider, scratch, type Step } from "./helpers.ts";

const PRESSED: Step = { status: "in-progress", answeredBy: "human", ack: true };
const NO_ANSWER: Step = { status: "no-answer" };
const PROM = "https://prom.example/api/v1/alerts";
const PING = "https://ping.example/x";
const BEAT = "https://metrics.example/v1/metrics";

type Fire = { alertname: string; severity?: string; summary?: string; value?: string; activeAt?: string; [k: string]: string | undefined };

/** Waits, a macrotask at a time, until `ok` holds; fails after 1000 turns. */
async function until(ok: () => boolean): Promise<void> {
  for (let n = 0; !ok(); n++) {
    if (n > 1000) throw new Error("timed out waiting for the condition");
    await new Promise((r) => setImmediate(r));
  }
}

/** A deferred receipt, so a test decides when the session answers. */
function deferred(): { promise: Promise<Receipt>; resolve: (r: Receipt) => void } {
  let resolve!: (r: Receipt) => void;
  const promise = new Promise<Receipt>((r) => (resolve = r));
  return { promise, resolve };
}

function harness(o: { config?: Record<string, unknown>; scenarios?: Step[][]; receipts?: Array<Receipt | Promise<Receipt>>; noSession?: boolean; dryRun?: boolean; webhooks?: Map<string, WebhookSet>; signal?: AbortSignal; state?: State; dir?: string; deliverFn?: (d: WatchDraft, id?: string) => Promise<Receipt>; checkins?: WatcherDeps["checkins"] } = {}) {
  const dir = o.dir ?? scratch();
  const clock = new Clock();
  const provider = new FakeProvider(o.scenarios ?? [], [], clock);
  const lines: string[] = [];
  const drops: WatchDraft[] = [];
  const receipts = [...(o.receipts ?? [])];
  let firing: Fire[] = [];
  let promError: number | Error | undefined;
  let pingStatus: number | Error = 200;
  let beatStatus: number | Error = 200;
  let promHang = false;
  // Resolved when a poll enters the hung fetch, so a test waits for that event, not for a count
  // of event-loop turns: the pass reads its state directory first, real file work whose time no
  // count of turns bounds on a loaded runner.
  let hung: () => void = () => undefined;
  const fetched: string[] = [];
  const beats: RequestInit[] = [];
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    fetched.push(String(url));
    if (String(url) === BEAT) {
      beats.push(init!);
      if (beatStatus instanceof Error) throw beatStatus;
      return new Response("", { status: beatStatus });
    }
    if (promHang) {
      hung();
      return new Promise<Response>(() => undefined);
    }
    if (String(url) === PING) {
      if (pingStatus instanceof Error) throw pingStatus;
      return new Response("", { status: pingStatus });
    }
    if (promError instanceof Error) throw promError;
    if (promError !== undefined) return new Response("", { status: promError });
    const alerts = firing.map(({ summary, value, activeAt, ...labels }) => ({ state: "firing", labels: { severity: "critical", ...labels }, annotations: summary === undefined ? {} : { summary }, value, activeAt }));
    return new Response(JSON.stringify({ status: "success", data: { alerts } }));
  }) as typeof fetch;
  const config = parseConfig(
    JSON.stringify({
      ...baseConfig(),
      sources: [{ type: "prometheus", name: "prom", url: PROM, intervalSeconds: 15, downAfter: 2, downClass: "agent-confirm" }],
      rules: [
        { match: ['alertname="Watchdog"'], class: "ignore" },
        { match: ['alertname=~"Wake.*"'], class: "wake" },
        { match: ['severity="critical"'], class: "agent-confirm" },
        { match: ['severity="warning"'], class: "morning" },
      ],
      ...o.config,
      phone: { ...(baseConfig().phone as object), call: { attempts: 2, finalSms: false }, ...((o.config?.["phone"] as object | undefined) ?? {}) },
    }),
  );
  const deliver = (d: WatchDraft, id?: string): Promise<Receipt> => {
    drops.push(d);
    return o.deliverFn?.(d, id) ?? Promise.resolve(receipts.shift() ?? "turn");
  };
  const w = new Watcher({
    config,
    configPath: "/c/nw.json",
    stateDir: dir,
    state: o.state ?? emptyState(),
    now: clock.now,
    steady: clock.steady,
    sleep: clock.sleep,
    log: (l) => lines.push(l),
    fetch: fetchFn,
    secret: (n) => Promise.resolve(n === "PING_URL" ? PING : `v-${n}`),
    webhooks: o.webhooks ?? new Map(),
    ...(o.dryRun === true ? {} : { phone: { provider, to: FAKE_TO } }),
    ...(o.noSession === true ? {} : { deliver }),
    ...(o.checkins === undefined ? {} : { checkins: o.checkins }),
    ...(o.signal === undefined ? {} : { signal: o.signal }),
  });
  // Ticks run one after another, as the run loop runs them (it awaits each before the next). A
  // test that ticks from inside a provider or session hook, to make an alert fire while a call is
  // under way, would otherwise start a tick while the one that started the call is still saving:
  // two saves renaming onto state.json at once, which Windows can refuse (EPERM), failing that
  // hook's call step. Its tick now waits for the running one instead.
  const tick = w.tick.bind(w);
  let ticking: Promise<void> = Promise.resolve();
  w.tick = (): Promise<void> => {
    const next = ticking.then(tick);
    ticking = next.catch(() => undefined);
    return next;
  };
  const pass = async (): Promise<void> => {
    await w.tick();
    await w.idle();
  };
  const incident = (name: string) => Object.values(w.state.incidents).find((i) => i.name === name)!;
  const decide = (d: Omit<Decision, "v" | "at">) => writeDecision(dir, { v: 1, at: clock.t, ...d });
  return {
    dir,
    clock,
    provider,
    lines,
    drops,
    w,
    pass,
    incident,
    decide,
    config,
    fetched,
    beats,
    beat: (s: number | Error) => void (beatStatus = s),
    /** Every Prometheus poll from now on hangs; the promise resolves once one is stuck in it. */
    hangProm: (): Promise<void> => {
      promHang = true;
      return new Promise<void>((r) => (hung = r));
    },
    fire: (f: Fire[]) => void (firing = f),
    failProm: (e: number | Error | undefined) => void (promError = e),
    ping: (s: number | Error) => void (pingStatus = s),
    advance: (ms: number) => void (clock.t += ms),
    /** Stops everything firing and runs the reads it takes to resolve: three, over RESOLVE_MS. */
    clearAll: async (): Promise<void> => {
      firing = [];
      for (const ms of [15_000, 15_000, RESOLVE_MS]) {
        clock.t += ms;
        await pass();
      }
    },
  };
}

describe("Watcher: classes", () => {
  it("phones at once for a wake (text, then a call acknowledged on the phone), tells the session, and does not page again for the same alert", async () => {
    const h = harness({ scenarios: [[PRESSED]] });
    h.fire([{ alertname: "WakeDisk", summary: "Disk full", team: "db" }]);
    await h.pass();
    const inc = h.incident("WakeDisk");
    expect(inc).toMatchObject({ class: "wake", status: "acked", by: "phone", firing: true });
    expect(h.provider.sms).toHaveLength(1);
    expect(h.provider.sms[0]!.body).toBe("Night watch alert. Get to a computer. WakeDisk. Disk full");
    expect(h.provider.calls[0]!.summary).toBe("WakeDisk. Disk full");
    expect(h.drops).toHaveLength(1);
    expect(h.drops[0]).toEqual({
      event: "alert",
      // No id: no decision applies to a wake.
      entries: [{ class: "wake", severity: "critical", source: "prom", alertname: "WakeDisk", labels: { team: "db" }, summary: "Disk full" }],
      more: 0,
      config: "/c/nw.json",
    });
    expect(h.w.state.lastPage).toEqual({ at: inc.firstSeen, outcome: "acknowledged" });
    h.advance(15_000);
    await h.pass();
    expect(h.provider.calls).toHaveLength(1);
    expect((await readState(h.dir)).state.incidents[inc.key]!.lastSeen).toBe(h.clock.t);
  });

  it("keeps an alert's value and start, and shows an empty severity as -", async () => {
    const h = harness({ scenarios: [[PRESSED]], signal: new AbortController().signal });
    h.fire([{ alertname: "WakeX", severity: "", value: "7", activeAt: "2027-01-15T07:00:00Z" }]);
    await h.pass();
    const inc = h.incident("WakeX");
    expect(inc).toMatchObject({ value: 7, since: Date.parse("2027-01-15T07:00:00Z") });
    expect(h.lines).toContain(`incident ${inc.id}: prom/WakeX severity=- class=wake`);
    expect(h.drops[0]!.entries[0]!.since).toBe(inc.since);
  });

  it("polls an http-json source", async () => {
    const h = harness({ config: { sources: [{ type: "http-json", name: "api", url: PROM, items: "/data/alerts", fields: { id: "/labels/alertname", name: "/labels/alertname", severity: "/labels/severity" } }] } });
    h.fire([{ alertname: "Disk", severity: "warning" }]);
    await h.pass();
    expect(h.incident("Disk")).toMatchObject({ source: "api", status: "listed" });
  });

  it("hands an agent-confirm alert to the session, then phones at the deadline when nobody decided", async () => {
    const h = harness({ scenarios: [[PRESSED]] });
    h.fire([{ alertname: "Api", summary: "5xx" }]);
    await h.pass();
    const inc = h.incident("Api");
    expect(inc.status).toBe("waiting");
    expect(inc.deadline).toBe(inc.firstSeen + 10 * 60_000);
    expect(h.drops[0]!.entries[0]!.deadline).toBe(inc.deadline);
    expect(h.provider.calls).toHaveLength(0);
    h.advance(10 * 60_000);
    await h.pass();
    expect(h.lines).toContain(`incident ${inc.id}: no decision by the deadline; paging`);
    // Daytime: the agent-confirm channel is a text.
    expect(h.provider.sms).toHaveLength(1);
    expect(h.incident("Api").status).toBe("paged");
    expect(h.w.state.lastPage?.outcome).toBe("accepted");
  });

  it("phones at once when the session does not take the alert, or no session is configured", async () => {
    const quiet = { quietHours: { timezone: "UTC", start: "00:00", end: "23:59" } };
    const a = harness({ receipts: ["quiet"], scenarios: [[PRESSED]], config: quiet });
    a.fire([{ alertname: "Api" }]);
    await a.pass();
    expect(a.lines).toContain("the session did not take 1 alert(s) (receipt quiet); paging");
    // Quiet hours: the quiet channel, a call.
    expect([a.provider.sms.length, a.provider.calls.length]).toEqual([0, 1]);
    expect(a.incident("Api").status).toBe("acked");
    const b = harness({ noSession: true });
    b.fire([{ alertname: "Api" }]);
    await b.pass();
    expect(b.lines).toContain("no session is configured to confirm 1 alert(s); paging");
    expect(b.provider.sms).toHaveLength(1);
  });

  it("does not phone for an alert decided while the session still held it", async () => {
    const later = deferred();
    const h = harness({ receipts: [later.promise] });
    h.fire([{ alertname: "Api" }]);
    await h.w.tick();
    const inc = h.incident("Api");
    expect(inc.status).toBe("confirming");
    await h.decide({ action: "ack", id: inc.id, by: "agent" });
    await h.w.tick();
    later.resolve("none");
    await h.w.idle();
    expect(h.incident("Api").status).toBe("acked");
    expect(h.provider.sms).toHaveLength(0);
  });

  it("lists morning alerts, ignores what the rules say or match nothing (counted once), and folds names", async () => {
    const h = harness();
    h.fire([{ alertname: "Disk", severity: "warning" }, { alertname: "Watchdog" }, { alertname: "Other", severity: "info" }]);
    await h.pass();
    h.advance(15_000);
    await h.pass();
    expect(h.w.state.morning.map((m) => m.name)).toEqual(["Disk"]);
    expect(h.incident("Disk").status).toBe("listed");
    expect(h.w.state.ignored).toBe(2);
    expect(itemName("a b/c")).toBe("a_b_c");
    expect(itemName("")).toBe("unnamed");
    expect(itemName("x".repeat(70))).toHaveLength(64);
  });

  it("lists at most 20 entries in one drop and counts the rest", async () => {
    const h = harness();
    h.fire(Array.from({ length: 22 }, (_, i) => ({ alertname: `Api${i}` })));
    await h.pass();
    expect(h.drops[0]!.entries).toHaveLength(20);
    expect(h.drops[0]!.more).toBe(2);
  });
});

describe("Watcher: incidents over time", () => {
  it("resolves what stops firing; an undecided agent-confirm alert that clears goes to the morning list", async () => {
    const h = harness();
    h.fire([{ alertname: "Api" }, { alertname: "Disk", severity: "warning" }]);
    await h.pass();
    await h.clearAll();
    expect(h.incident("Api")).toMatchObject({ firing: false, status: "listed", autoListed: true });
    expect(h.incident("Disk").firing).toBe(false);
    expect(h.w.state.morning.map((m) => m.name)).toEqual(["Disk", "Api"]);
    // Firing again within the re-arm time, before anyone decided: back to the session, off the morning list.
    h.fire([{ alertname: "Api" }]);
    h.advance(15_000);
    await h.pass();
    expect(h.drops).toHaveLength(2);
    expect(h.incident("Api")).toMatchObject({ firing: true, status: "waiting" });
    expect(h.incident("Api").autoListed).toBeUndefined();
    expect(h.w.state.morning.map((m) => m.name)).toEqual(["Disk"]);
    expect(h.lines).toContain(`incident ${h.incident("Api").id}: fires again before anyone decided; back to the session`);
    // The morning alert firing again within the re-arm time is the same incident, and nothing new.
    h.fire([{ alertname: "Api" }, { alertname: "Disk", severity: "warning" }]);
    h.advance(15_000);
    await h.pass();
    expect(h.drops).toHaveLength(2);
    expect(h.w.state.morning.map((m) => m.name)).toEqual(["Disk"]);
  });

  it("does not resolve an alert one read misses, nor before RESOLVE_MS has passed (regression: a flap sent agent-confirm to the morning list)", async () => {
    const h = harness({ scenarios: [[NO_ANSWER]], config: { phone: { call: { attempts: 1, finalSms: false } } } });
    h.fire([{ alertname: "Api" }]);
    await h.pass();
    h.fire([]);
    h.advance(15_000);
    await h.pass();
    expect(h.incident("Api")).toMatchObject({ firing: true, status: "waiting", missing: 1 });
    h.fire([{ alertname: "Api" }]);
    h.advance(15_000);
    await h.pass();
    expect(h.incident("Api").missing).toBeUndefined();
    // Missing for many reads but under RESOLVE_MS: still firing.
    h.fire([]);
    for (let i = 0; i < 5; i++) {
      h.advance(15_000);
      await h.pass();
    }
    expect(h.incident("Api")).toMatchObject({ firing: true, missing: 5 });
    h.fire([{ alertname: "Api" }]);
    h.advance(15_000);
    await h.pass();
    expect(h.incident("Api").missing).toBeUndefined();
    // Past the deadline with no decision: paged (a text, this class's channel), as the flap never resolved it.
    h.advance(10 * 60_000);
    await h.pass();
    expect(h.provider.sms).toHaveLength(1);
    expect(h.incident("Api").status).toBe("paged");
  });

  it("phones again for a wake that cleared and fires again past the re-arm time (regression: deduped for a day)", async () => {
    const h = harness({ scenarios: [[PRESSED], [PRESSED]] });
    h.fire([{ alertname: "WakeRoot", userArn: "root" }]);
    await h.pass();
    const first = h.incident("WakeRoot").id;
    expect(h.provider.calls).toHaveLength(1);
    await h.clearAll();
    expect(h.incident("WakeRoot")).toMatchObject({ firing: false, status: "acked" });
    h.advance(3 * 3_600_000);
    h.fire([{ alertname: "WakeRoot", userArn: "root" }]);
    await h.pass();
    expect(h.incident("WakeRoot").id).not.toBe(first);
    expect(h.provider.calls).toHaveLength(2);
    expect(h.incident("WakeRoot")).toMatchObject({ status: "acked", firing: true });
  });

  it("phones again for a wake missing from one read and back hours later (it cleared in between)", async () => {
    const h = harness({ scenarios: [[PRESSED], [PRESSED]] });
    h.fire([{ alertname: "WakeRoot" }]);
    await h.pass();
    h.fire([]);
    h.advance(15_000);
    await h.pass();
    h.fire([{ alertname: "WakeRoot" }]);
    h.advance(3 * 3_600_000);
    await h.pass();
    expect(h.provider.calls).toHaveLength(2);
  });

  it("treats a wake that fires again within the re-arm time as the same incident", async () => {
    const h = harness({ scenarios: [[PRESSED]] });
    h.fire([{ alertname: "WakeRoot" }]);
    await h.pass();
    await h.clearAll();
    h.advance(60_000);
    h.fire([{ alertname: "WakeRoot" }]);
    await h.pass();
    expect(h.provider.calls).toHaveLength(1);
    expect(h.incident("WakeRoot")).toMatchObject({ status: "acked", firing: true });
  });

  it("opens a new incident for a re-fire past the dedupe window, and forgets old resolved ones", async () => {
    const h = harness();
    h.fire([{ alertname: "Disk", severity: "warning" }]);
    await h.pass();
    const first = h.incident("Disk").id;
    h.advance(25 * 3_600_000);
    await h.pass();
    expect(h.incident("Disk").id).not.toBe(first);
    await h.clearAll();
    h.advance(FORGET_MS + 1);
    await h.pass();
    expect(h.w.state.incidents).toEqual({});
  });

  it("keeps an ignored alert's key for dedupeHours after its last sighting, counting a repeat inside that once", async () => {
    const h = harness();
    const keys = () => (h.w as unknown as { ignoredKeys: Map<string, number> }).ignoredKeys;
    h.fire([{ alertname: "Watchdog", run: "1" }]);
    await h.pass();
    h.advance(23 * 3_600_000);
    await h.pass();
    expect(h.w.state.ignored).toBe(1);
    // Labels that change on each firing make a new key each time: each is counted once...
    h.fire([{ alertname: "Watchdog", run: "2" }]);
    h.advance(23 * 3_600_000);
    await h.pass();
    expect(h.w.state.ignored).toBe(2);
    expect(keys().size).toBe(2);
    // ...and a key not seen for longer than dedupeHours is dropped, so they do not pile up.
    h.advance(3_600_000 + 1);
    await h.pass();
    expect(keys().size).toBe(1);
    // Back after the window, it is counted again.
    h.fire([{ alertname: "Watchdog", run: "1" }]);
    h.advance(15_000);
    await h.pass();
    expect(h.w.state.ignored).toBe(3);
  });

  it("counts an ignored alert again when it fires after dedupeHours unseen, with no pass between to drop its key", async () => {
    const h = harness();
    h.fire([{ alertname: "Watchdog" }]);
    await h.pass();
    expect(h.w.state.ignored).toBe(1);
    // The next pass is the first after the window (the watcher was stopped, or the machine slept):
    // the key is still held when the alert is seen, and it is counted all the same.
    h.advance(24 * 3_600_000 + 1);
    await h.pass();
    expect(h.w.state.ignored).toBe(2);
    // Seen again inside the window: still once.
    h.advance(15_000);
    await h.pass();
    expect(h.w.state.ignored).toBe(2);
  });

  it("drops the attempt owner of an incident a new one replaced", async () => {
    const h = harness({ scenarios: [[PRESSED], [PRESSED]] });
    const owner = () => (h.w as unknown as { owner: Map<string, number> }).owner;
    h.fire([{ alertname: "WakeRoot" }]);
    await h.pass();
    const first = h.incident("WakeRoot").id;
    expect(owner().has(first)).toBe(true);
    await h.clearAll();
    h.advance(3 * 3_600_000);
    h.fire([{ alertname: "WakeRoot" }]);
    await h.pass();
    const second = h.incident("WakeRoot").id;
    expect(second).not.toBe(first);
    expect([...owner().keys()]).toEqual([second]);
  });

  it("keeps a replaced incident's owner while its confirmation drop still waits, then drops it", async () => {
    let answer!: (r: Receipt) => void;
    const waiting = new Promise<Receipt>((resolve) => (answer = resolve));
    const classes = { wake: { channel: "call" }, "agent-confirm": { channel: "sms", rearmMinutes: 0 }, morning: { channel: "session" } };
    const h = harness({ receipts: [waiting, "turn"], config: { classes } });
    const owner = () => (h.w as unknown as { owner: Map<string, number> }).owner;
    h.fire([{ alertname: "Api" }]);
    await h.w.tick();
    const first = h.incident("Api").id;
    expect(h.incident("Api").status).toBe("confirming");
    // It clears (three reads over RESOLVE_MS) and fires again past its re-arm time of 0: a new incident.
    h.fire([]);
    for (const ms of [15_000, 15_000, RESOLVE_MS]) {
      h.advance(ms);
      await h.w.tick();
    }
    h.fire([{ alertname: "Api" }]);
    h.advance(15_000);
    await h.w.tick();
    const second = h.incident("Api").id;
    expect(second).not.toBe(first);
    expect(owner().has(first)).toBe(true);
    answer("turn");
    await h.pass();
    expect([...owner().keys()]).toEqual([second]);
    expect(h.provider.sms).toHaveLength(0);
  });

  it("polls a source only when it is due", async () => {
    const h = harness();
    await h.pass();
    h.advance(14_999);
    await h.pass();
    expect(h.fetched).toEqual([PROM]);
    h.advance(1);
    await h.pass();
    expect(h.fetched).toEqual([PROM, PROM]);
  });

  it("makes a source that keeps failing an alert of its down class, and resolves it when the source answers", async () => {
    const h = harness({ scenarios: [[PRESSED]], noSession: true });
    h.failProm(503);
    await h.pass();
    expect(h.w.state.sources["prom"]).toMatchObject({ failures: 1, lastError: "HTTP 503" });
    expect(Object.keys(h.w.state.incidents)).toEqual([]);
    h.advance(15_000);
    await h.pass();
    const down = h.incident(SOURCE_DOWN);
    expect(down).toMatchObject({ class: "agent-confirm", summary: "source prom failed 2 polls in a row: HTTP 503" });
    h.advance(15_000);
    await h.pass();
    expect(h.provider.sms).toHaveLength(1);
    h.failProm(undefined);
    h.advance(15_000);
    await h.pass();
    expect(h.incident(SOURCE_DOWN).firing).toBe(false);
    expect(h.w.state.sources["prom"]).toEqual({ failures: 0, firing: 0, lastOk: h.clock.t });
  });

  it("names a drop of only source-down alerts source-down", async () => {
    const h = harness({ receipts: ["turn"] });
    h.failProm(new TypeError("fetch failed"));
    await h.pass();
    h.advance(15_000);
    await h.pass();
    expect(h.drops[0]!.event).toBe("source-down");
  });

  it("stops the run on a failure that is not the source's (a bug, a secret gone)", async () => {
    const h = harness({ config: { sources: [{ type: "prometheus", name: "prom", url: PROM, bearerSecret: "TOKEN" }] } });
    (h.w as unknown as { d: { secret: () => Promise<string> } }).d.secret = () => Promise.reject(new Error("gone"));
    await expect(h.w.tick()).rejects.toThrow("gone");
  });

  it("reads a webhook source's current alerts every tick", async () => {
    const set = new WebhookSet("am", 60_000);
    const h = harness({ config: { sources: [{ type: "alertmanager-webhook", name: "am", listen: "127.0.0.1:9096", tokenSecret: "AM" }] }, webhooks: new Map([["am", set]]) });
    set.apply({ version: "4", status: "firing", receiver: "x", alerts: [{ status: "firing", labels: { alertname: "Disk", severity: "warning" } }] }, h.clock.t);
    await h.pass();
    expect(h.incident("Disk").source).toBe("am");
  });

  it("phones a wake when a webhook source drops new firing alerts at its cap, whatever the rules say, and not for a payload that names it", async () => {
    const set = new WebhookSet("am", 60_000);
    const classes = { wake: { channel: "call" }, "agent-confirm": { channel: "sms" }, morning: { channel: "session" } };
    // Every alert the rules know is a morning one, so only the over-capacity alert can phone.
    const h = harness({ scenarios: [[PRESSED]], noSession: true, config: { classes, rules: [{ match: ['alertname=~".+"'], class: "morning" }], sources: [{ type: "alertmanager-webhook", name: "am", listen: "127.0.0.1:9096", tokenSecret: "AM" }] }, webhooks: new Map([["am", set]]) });
    const firing = (n: number, from = 0) => Array.from({ length: n }, (_, i) => ({ status: "firing", labels: { alertname: `A${from + i}`, severity: "warning" } }));
    // A payload that names the alert itself is an ordinary alert, classed by the rules.
    set.apply({ version: "4", status: "firing", receiver: "x", alerts: [{ status: "firing", labels: { alertname: SOURCE_OVER_CAPACITY, severity: "critical" } }] }, h.clock.t);
    await h.pass();
    expect(h.provider.calls).toHaveLength(0);
    set.apply({ version: "4", status: "firing", receiver: "x", alerts: firing(MAX_SOURCE_ALERTS + 3) }, h.clock.t);
    await h.pass();
    expect(h.provider.calls).toHaveLength(1);
    expect(h.provider.calls[0]!.summary).toBe(`${SOURCE_OVER_CAPACITY}. source am holds ${MAX_SOURCE_ALERTS} alerts and dropped 4 new firing alert(s); some may be wakes`);
    const over = Object.values(h.w.state.incidents).filter((i) => i.name === SOURCE_OVER_CAPACITY && i.class === "wake");
    expect(over).toHaveLength(1);
    expect(over[0]).toMatchObject({ status: "acked", by: "phone" });
    // Once no alert has been dropped for the source's stale time, it is missing, and resolves.
    h.advance(61_000);
    await h.clearAll();
    expect(over[0]!.firing).toBe(false);
  });

  it("a failed poll restarts only its own source's missing counts", async () => {
    const set = new WebhookSet("am", 60 * 60_000);
    const h = harness({
      config: { sources: [{ type: "prometheus", name: "prom", url: PROM, intervalSeconds: 15, downAfter: 5 }, { type: "alertmanager-webhook", name: "am", listen: "127.0.0.1:9096", tokenSecret: "AM" }] },
      webhooks: new Map([["am", set]]),
    });
    set.apply({ version: "4", status: "firing", receiver: "x", alerts: [{ status: "firing", labels: { alertname: "Disk", severity: "warning" } }] }, h.clock.t);
    await h.pass();
    set.apply({ version: "4", status: "resolved", receiver: "x", alerts: [{ status: "resolved", labels: { alertname: "Disk", severity: "warning" } }] }, h.clock.t);
    h.failProm(503);
    h.advance(15_000);
    await h.pass();
    expect(h.incident("Disk").missing).toBe(1);
  });
});

describe("Watcher: pages", () => {
  it("lets new alerts ride on the call in progress, and closes them with it", async () => {
    const h = harness({ scenarios: [[NO_ANSWER], [PRESSED]], noSession: true, config: { classes: { wake: { channel: "call" }, "agent-confirm": { channel: "call" }, morning: { channel: "session" } } } });
    h.fire([{ alertname: "WakeA" }]);
    let once = false;
    (h.w as unknown as { d: { sleep: (ms: number) => Promise<void> } }).d.sleep = async (ms) => {
      await h.clock.sleep(ms);
      if (once) return;
      once = true;
      h.fire([{ alertname: "WakeA" }, { alertname: "WakeB" }]);
      h.advance(15_000);
      await h.w.tick();
    };
    await h.pass();
    expect(h.lines).toContain("1 more alert(s) ride on the page in progress");
    expect(h.incident("WakeB")).toMatchObject({ status: "acked", by: "phone" });
  });

  it("never holds a wake behind a text: it is called at once, beside the text, which it does not ride on", async () => {
    const h = harness({ scenarios: [[PRESSED]], noSession: true, config: { classes: { wake: { channel: "call" }, "agent-confirm": { channel: "sms" }, morning: { channel: "session" } } } });
    let release!: () => void;
    const send = h.provider.sendSms.bind(h.provider);
    h.provider.sendSms = async (to, from, body) => {
      await new Promise<void>((r) => (release = r));
      return await send(to, from, body);
    };
    h.fire([{ alertname: "DbSlow" }]);
    await h.w.tick();
    h.fire([{ alertname: "DbSlow" }, { alertname: "WakeDb" }, { alertname: "WakeDisk" }]);
    h.advance(15_000);
    await h.w.tick();
    expect(h.lines).toContain("2 more alert(s) page at once, beside the page in progress, which places no call");
    // The text is still going out, and the wakes' call is already acknowledged.
    await until(() => h.incident("WakeDb").status === "acked");
    expect(h.provider.calls).toHaveLength(1);
    expect(h.provider.calls[0]!.summary).toBe("2 alerts: WakeDb, WakeDisk");
    expect(h.incident("WakeDb")).toMatchObject({ status: "acked", by: "phone" });
    expect(h.incident("WakeDisk")).toMatchObject({ status: "acked", by: "phone" });
    expect(h.incident("DbSlow").status).toBe("paging");
    release();
    await h.w.idle();
    expect(h.provider.sms).toHaveLength(1);
    expect(h.incident("DbSlow").status).toBe("paged");
  });

  it("never places a second call at once: a text page that falls back to calling joins the call in progress, and a later alert rides on a fallback call", async () => {
    const h = harness({ scenarios: [[PRESSED], [PRESSED], [PRESSED], [PRESSED]], noSession: true, config: { classes: { wake: { channel: "call" }, "agent-confirm": { channel: "sms" }, morning: { channel: "session" } } } });
    let failSms!: () => void;
    let texts = 0;
    h.provider.sendSms = () => (++texts === 1 ? new Promise((_, reject) => (failSms = () => reject(new ProviderError(500, 20500, "down")))) : Promise.reject(new ProviderError(500, 20500, "down")));
    const create = h.provider.createCall.bind(h.provider);
    let first = true;
    h.provider.createCall = async (r) => {
      if (first) {
        first = false;
        // The text fails while the wake's call is being placed, so the text page falls back to a call.
        failSms();
        await until(() => h.lines.some((l) => l.includes("join the call in progress")));
      }
      return await create(r);
    };
    h.fire([{ alertname: "DbSlow" }]);
    await h.w.tick();
    h.fire([{ alertname: "DbSlow" }, { alertname: "WakeDb" }]);
    h.advance(15_000);
    await h.w.tick();
    await h.w.idle();
    expect(h.lines).toContain("1 alert(s) join the call in progress instead of placing another");
    // It joined once the attempt had begun, so that key press does not count for it: it gets its own call, after.
    expect(h.lines).toContain("1 alert(s) joined the page too late to be acknowledged by it; paging them again");
    expect(h.provider.calls.map((c) => c.summary)).toEqual(["WakeDb.", "DbSlow."]);
    expect(h.incident("DbSlow")).toMatchObject({ status: "acked", by: "phone" });
    expect(h.incident("WakeDb")).toMatchObject({ status: "acked", by: "phone" });
    expect(h.w.state.lastPage?.outcome).toBe("acknowledged");

    // With no call under way, the fallback page becomes the one that calls, and a wake rides on it.
    h.fire([{ alertname: "DbSlow" }, { alertname: "WakeDb" }, { alertname: "DbFull" }]);
    h.advance(15_000);
    let joined = false;
    h.provider.createCall = async (r) => {
      if (!joined) {
        joined = true;
        h.fire([{ alertname: "DbSlow" }, { alertname: "WakeDb" }, { alertname: "DbFull" }, { alertname: "WakeDisk" }]);
        h.advance(15_000);
        await h.w.tick();
      }
      return await create(r);
    };
    await h.w.tick();
    await h.w.idle();
    expect(h.lines).toContain("1 more alert(s) ride on the page in progress");
    expect(h.provider.calls.map((c) => c.summary)).toEqual(["WakeDb.", "DbSlow.", "DbFull.", "WakeDisk."]);
    expect(h.incident("DbFull")).toMatchObject({ status: "acked", by: "phone" });
    expect(h.incident("WakeDisk")).toMatchObject({ status: "acked", by: "phone" });
  });

  it("pages again an alert that joins during the final text, instead of leaving it paged", async () => {
    const h = harness({ scenarios: [[NO_ANSWER], [NO_ANSWER], [PRESSED]], noSession: true, config: { classes: { wake: { channel: "call" }, "agent-confirm": { channel: "call" }, morning: { channel: "session" } }, phone: { call: { attempts: 2, finalSms: true } } } });
    h.fire([{ alertname: "WakeA" }]);
    const send = h.provider.sendSms.bind(h.provider);
    let joined = false;
    h.provider.sendSms = async (to, from, body) => {
      if (!joined) {
        joined = true;
        // Both attempts went unanswered; the final text is going out when WakeB fires and rides on the page.
        h.fire([{ alertname: "WakeA" }, { alertname: "WakeB" }]);
        h.advance(15_000);
        await h.w.tick();
      }
      return await send(to, from, body);
    };
    await h.pass();
    expect(h.lines).toContain("1 more alert(s) ride on the page in progress");
    expect(h.lines).toContain("1 alert(s) joined the page too late to be acknowledged by it; paging them again");
    expect(h.provider.calls.map((c) => c.summary)).toEqual(["WakeA.", "WakeA.", "WakeB."]);
    expect(h.incident("WakeA").status).toBe("paged");
    expect(h.incident("WakeB")).toMatchObject({ status: "acked", by: "phone" });
  });

  it("names on each attempt, and in the final text, every alert still on the page, those that joined it included", async () => {
    const h = harness({ scenarios: [[NO_ANSWER], [NO_ANSWER], [NO_ANSWER], [PRESSED]], noSession: true, config: { classes: { wake: { channel: "call" }, "agent-confirm": { channel: "call" }, morning: { channel: "session" } }, phone: { call: { attempts: 3, finalSms: true } } } });
    h.fire([{ alertname: "WakeA" }]);
    let once = false;
    (h.w as unknown as { d: { sleep: (ms: number) => Promise<void> } }).d.sleep = async (ms) => {
      await h.clock.sleep(ms);
      if (once) return;
      once = true;
      h.fire([{ alertname: "WakeA" }, { alertname: "WakeB" }]);
      h.advance(15_000);
      await h.w.tick();
    };
    await h.pass();
    // The attempts after WakeB joined say it; so does the final text.
    expect(h.provider.calls.slice(0, 3).map((c) => c.summary)).toEqual(["WakeA.", "2 alerts: WakeA, WakeB", "2 alerts: WakeA, WakeB"]);
    expect(h.provider.sms.at(-1)!.body).toContain("2 alerts: WakeA, WakeB");
  });

  it("keeps the wake channel for an incident the person escalated: riding an unacknowledged call, it is paged again by call, not by the session", async () => {
    const classes = { wake: { channel: "call" }, "agent-confirm": { channel: "session" }, morning: { channel: "session" } };
    const h = harness({ receipts: ["turn"], scenarios: [[NO_ANSWER], [NO_ANSWER], [PRESSED]], config: { classes } });
    // Api goes to the session, which takes it for a turn: it waits for a decision.
    h.fire([{ alertname: "Api" }]);
    await h.pass();
    expect(h.incident("Api").status).toBe("waiting");
    let once = false;
    (h.w as unknown as { d: { sleep: (ms: number) => Promise<void> } }).d.sleep = async (ms) => {
      await h.clock.sleep(ms);
      if (once || h.provider.calls.length !== 1) return;
      once = true;
      // During WakeA's call, the person escalates Api: it rides on that call.
      await h.decide({ action: "escalate", id: h.incident("Api").id, by: "person" });
      await h.w.tick();
    };
    h.fire([{ alertname: "Api" }, { alertname: "WakeA" }]);
    h.advance(15_000);
    const drops = h.drops.length;
    await h.pass();
    expect(h.lines).toContain("1 more alert(s) ride on the page in progress");
    expect(h.incident("WakeA").status).toBe("paged");
    // Paged again on its own, by call: no session page for it.
    expect(h.provider.calls.map((c) => c.summary)).toEqual(["WakeA.", "2 alerts: WakeA, Api", "Api."]);
    expect(h.drops.slice(drops).filter((d) => JSON.stringify(d).includes("Api"))).toHaveLength(0);
    expect(h.incident("Api")).toMatchObject({ status: "acked", by: "phone", escalated: true });
  });

  it("keeps the wake channel for an escalated incident a restart found mid-page", async () => {
    const classes = { wake: { channel: "call" }, "agent-confirm": { channel: "session" }, morning: { channel: "session" } };
    const first = harness({ receipts: ["turn"], config: { classes } });
    first.fire([{ alertname: "Api" }]);
    await first.pass();
    const inc = first.incident("Api");
    // The last run stopped while the escalated incident was being paged.
    const state = structuredClone(first.w.state);
    state.incidents[inc.key] = { ...state.incidents[inc.key]!, status: "paging", escalated: true };
    const h = harness({ dir: first.dir, state, scenarios: [[PRESSED]], config: { classes } });
    h.fire([{ alertname: "Api" }]);
    const drops = h.drops.length;
    await h.pass();
    expect(h.provider.calls.map((c) => c.summary)).toEqual(["Api."]);
    expect(h.drops.slice(drops).filter((d) => JSON.stringify(d).includes("Api"))).toHaveLength(0);
    expect(h.incident("Api")).toMatchObject({ status: "acked", by: "phone" });
  });

  it("does not let a key press acknowledge an alert that joined between the press and the poll that reads it", async () => {
    const RINGING: Step = { status: "ringing" };
    const h = harness({ scenarios: [[RINGING, PRESSED], [PRESSED]], noSession: true, config: { classes: { wake: { channel: "call" }, "agent-confirm": { channel: "call" }, morning: { channel: "session" } } } });
    h.fire([{ alertname: "WakeA" }]);
    const read = h.provider.readCall.bind(h.provider);
    let reads = 0;
    h.provider.readCall = async () => {
      // The second read of the first call returns the key press: the person pressed before it, and WakeB fires in between.
      if (++reads === 2) {
        h.fire([{ alertname: "WakeA" }, { alertname: "WakeB" }]);
        h.advance(15_000);
        await h.w.tick();
      }
      return await read();
    };
    await h.pass();
    expect(h.provider.calls.map((c) => c.summary)).toEqual(["WakeA.", "WakeB."]);
    expect(h.lines).toContain("1 alert(s) joined the page too late to be acknowledged by it; paging them again");
    expect(h.incident("WakeA")).toMatchObject({ status: "acked", by: "phone" });
    expect(h.incident("WakeB")).toMatchObject({ status: "acked", by: "phone" });
    expect(h.w.state.lastPage?.outcome).toBe("acknowledged");
  });

  it("calls at once for a wake that fires while a session page hangs, and still queues a text behind it", async () => {
    const classes = { wake: { channel: "call" }, "agent-confirm": { channel: "session" }, morning: { channel: "session" } };
    let hang!: (r: Receipt) => void;
    // The confirm drop is not taken, so DbSlow pages through the session, whose drop hangs; the
    // third drop tells the session of the wake, and later ones are not taken.
    let drops = 0;
    const h = harness({ scenarios: [[PRESSED], [PRESSED]], config: { classes, rules: [{ match: ['alertname=~"Wake.*"'], class: "wake" }, { match: ['alertname=~"Db.*"'], class: "agent-confirm" }] }, deliverFn: () => (++drops === 2 ? new Promise<Receipt>((r) => (hang = r)) : Promise.resolve(drops === 3 ? "turn" : "none")) });
    h.fire([{ alertname: "DbSlow" }]);
    await h.w.tick();
    h.fire([{ alertname: "DbSlow" }, { alertname: "WakeDb" }]);
    h.advance(15_000);
    await h.w.tick();
    expect(h.lines).toContain("1 more alert(s) page at once, beside the page in progress, which places no call");
    await until(() => h.incident("WakeDb").status === "acked");
    expect(h.provider.calls.map((c) => c.summary)).toEqual(["WakeDb."]);
    expect(h.incident("DbSlow").status).toBe("paging");
    // A second alert for the session's channel waits for the hung page rather than starting one beside it.
    h.fire([{ alertname: "DbSlow" }, { alertname: "WakeDb" }, { alertname: "DbFull" }]);
    h.advance(15_000);
    await h.w.tick();
    await until(() => h.lines.includes("1 more alert(s) wait for the page in progress, which places no call"));
    expect(h.incident("DbFull")).toMatchObject({ status: "paging", queued: true });
    expect(h.incident("DbSlow").queued).toBeUndefined();
    hang("turn");
    await h.w.idle();
    expect(h.incident("DbSlow").status).toBe("paged");
    expect(h.incident("DbFull").queued).toBeUndefined();
    // DbFull's own page started once the hung one ended: the session did not take it, so it called.
    expect(h.provider.calls.map((c) => c.summary)).toEqual(["WakeDb.", "DbFull."]);
  });

  it("skips a waiting page whose alerts were all closed while it waited", async () => {
    const h = harness({ noSession: true, config: { classes: { wake: { channel: "call" }, "agent-confirm": { channel: "sms" }, morning: { channel: "session" } } } });
    let release!: () => void;
    const send = h.provider.sendSms.bind(h.provider);
    h.provider.sendSms = async (to, from, body) => {
      if (h.provider.sms.length === 0) await new Promise<void>((r) => (release = r));
      return await send(to, from, body);
    };
    h.fire([{ alertname: "DbFirst" }]);
    await h.w.tick();
    h.fire([{ alertname: "DbFirst" }, { alertname: "DbSlow" }]);
    h.advance(15_000);
    await h.w.tick();
    await h.decide({ action: "ack", id: h.incident("DbSlow").id, by: "person" });
    h.advance(15_000);
    await h.w.tick();
    release();
    await h.w.idle();
    expect(h.provider.sms).toHaveLength(1);
    expect(h.incident("DbSlow")).toMatchObject({ status: "acked", by: "person" });
  });

  it("holds a waiting page under a pause set while it waited: it had not started", async () => {
    const h = harness({ noSession: true, config: { classes: { wake: { channel: "call" }, "agent-confirm": { channel: "sms" }, morning: { channel: "session" } } } });
    let release!: () => void;
    const send = h.provider.sendSms.bind(h.provider);
    h.provider.sendSms = async (to, from, body) => {
      if (h.provider.sms.length === 0) await new Promise<void>((r) => (release = r));
      return await send(to, from, body);
    };
    h.fire([{ alertname: "DbFirst" }]);
    await h.w.tick();
    h.fire([{ alertname: "DbFirst" }, { alertname: "DbSlow" }]);
    h.advance(15_000);
    await h.w.tick();
    expect(h.incident("DbSlow")).toMatchObject({ status: "paging", queued: true });
    const t1 = h.clock.t;
    await writePause(h.dir, { v: 1, at: t1, until: t1 + 3_600_000 });
    h.advance(15_000);
    await h.w.tick();
    release();
    await h.w.idle();
    expect(h.provider.sms).toHaveLength(1);
    expect(h.incident("DbSlow")).toMatchObject({ status: "held", heldUntil: t1 + 3_600_000 });
    expect(h.incident("DbSlow").queued).toBeUndefined();
  });

  it("stops the calls once everything on the page is acknowledged, and records who", async () => {
    const h = harness({ scenarios: [[NO_ANSWER], [PRESSED]], noSession: true, config: { classes: { wake: { channel: "call" }, "agent-confirm": { channel: "call" }, morning: { channel: "session" } } } });
    h.fire([{ alertname: "Api" }, { alertname: "Db" }]);
    let once = false;
    (h.w as unknown as { d: { sleep: (ms: number) => Promise<void> } }).d.sleep = async (ms) => {
      await h.clock.sleep(ms);
      if (once || h.provider.calls.length !== 1) return;
      once = true;
      await h.decide({ action: "ack", id: h.incident("Api").id, by: "person" });
      await h.decide({ action: "ack", id: h.incident("Db").id, by: "person" });
      await h.w.tick();
    };
    await h.pass();
    expect(h.provider.calls).toHaveLength(1);
    expect(h.incident("Api")).toMatchObject({ status: "acked", by: "person" });
    expect(h.incident("Db")).toMatchObject({ status: "acked", by: "person" });
    // The first ack leaves the call up for the other; the second stops it.
    expect(h.lines.filter((l) => l.startsWith("decision ack ")).map((l) => l.replace(/ [0-9a-f]{10} /, " ID "))).toEqual(["decision ack ID by person: acknowledged", "decision ack ID by person: acknowledged; the calls stop"]);
  });

  it("never stops a wake by a decision file, nor the call a wake rides on", async () => {
    const h = harness({ scenarios: [[NO_ANSWER], [PRESSED]], noSession: true, config: { classes: { wake: { channel: "call" }, "agent-confirm": { channel: "call" }, morning: { channel: "session" } } } });
    h.fire([{ alertname: "WakeA" }, { alertname: "Api" }]);
    let once = false;
    (h.w as unknown as { d: { sleep: (ms: number) => Promise<void> } }).d.sleep = async (ms) => {
      await h.clock.sleep(ms);
      if (once || h.provider.calls.length !== 1) return;
      once = true;
      for (const action of ["ack", "demote", "escalate"] as const) await h.decide({ action, id: h.incident("WakeA").id, by: "person" });
      await h.decide({ action: "ack", id: h.incident("Api").id, by: "person" });
      await h.w.tick();
    };
    await h.pass();
    const id = h.incident("WakeA").id;
    for (const action of ["ack", "demote", "escalate"]) expect(h.lines).toContain(`decision ${action} ${id} by person: ignored: a wake stops only by the key press on the call`);
    expect(h.lines).toContain(`decision ack ${h.incident("Api").id} by person: acknowledged`);
    expect(h.provider.calls).toHaveLength(2);
    expect(h.incident("WakeA")).toMatchObject({ status: "acked", by: "phone" });
    expect(h.incident("Api")).toMatchObject({ status: "acked", by: "person" });
  });

  it("keeps the calls up for a wake that joins the page after the decision that closed everything else", async () => {
    const RINGING: Step = { status: "ringing" };
    const h = harness({ scenarios: [[RINGING, NO_ANSWER], [PRESSED]], noSession: true, config: { classes: { wake: { channel: "call" }, "agent-confirm": { channel: "call" }, morning: { channel: "session" } } } });
    h.fire([{ alertname: "Api" }]);
    let once = false;
    (h.w as unknown as { d: { sleep: (ms: number) => Promise<void> } }).d.sleep = async (ms) => {
      await h.clock.sleep(ms);
      if (once || h.provider.calls.length !== 1) return;
      once = true;
      // In one pass: the decision closes the only incident on the page, then a wake fires and rides on it.
      await h.decide({ action: "ack", id: h.incident("Api").id, by: "person" });
      h.fire([{ alertname: "Api" }, { alertname: "WakeB" }]);
      h.advance(15_000);
      await h.w.tick();
    };
    await h.pass();
    expect(h.lines).toContain("1 more alert(s) ride on the page in progress");
    // The wake is acknowledged only by the key press on a call that rang on, never by the decision.
    expect(h.provider.calls).toHaveLength(2);
    expect(h.lines).not.toContainEqual(expect.stringMatching(/acknowledged elsewhere/));
    expect(h.incident("WakeB")).toMatchObject({ status: "acked", by: "phone" });
    expect(h.incident("Api")).toMatchObject({ status: "acked", by: "person" });
    expect(h.w.state.lastPage?.outcome).toBe("acknowledged");
  });

  it("pages again for a wake that joined while a stopped call was being ended", async () => {
    const RINGING: Step = { status: "ringing" };
    const h = harness({ scenarios: [[RINGING], [PRESSED]], noSession: true, config: { classes: { wake: { channel: "call" }, "agent-confirm": { channel: "call" }, morning: { channel: "session" } } } });
    h.fire([{ alertname: "Api" }]);
    let once = false;
    (h.w as unknown as { d: { sleep: (ms: number) => Promise<void> } }).d.sleep = async (ms) => {
      await h.clock.sleep(ms);
      if (once || h.provider.calls.length !== 1) return;
      once = true;
      await h.decide({ action: "ack", id: h.incident("Api").id, by: "person" });
      await h.w.tick();
    };
    // The call is being ended for the closed page when the wake fires and joins it.
    const end = h.provider.endCall.bind(h.provider);
    let joined = false;
    h.provider.endCall = async (ref, status) => {
      if (!joined) {
        joined = true;
        h.fire([{ alertname: "Api" }, { alertname: "WakeB" }]);
        h.advance(15_000);
        await h.w.tick();
      }
      return await end(ref, status);
    };
    await h.pass();
    expect(h.lines).toContain("decision ack " + h.incident("Api").id + " by person: acknowledged; the calls stop");
    expect(h.provider.calls).toHaveLength(2);
    expect(h.provider.calls[1]!.summary).toBe("WakeB.");
    expect(h.incident("WakeB")).toMatchObject({ status: "acked", by: "phone" });
  });

  it("pages again, on its own class's channel, for an agent-confirm incident that joined while a stopped call was being ended", async () => {
    const RINGING: Step = { status: "ringing" };
    const h = harness({ scenarios: [[RINGING], [PRESSED]], noSession: true, config: { classes: { wake: { channel: "call" }, "agent-confirm": { channel: "call" }, morning: { channel: "session" } } } });
    h.fire([{ alertname: "Api" }]);
    let once = false;
    (h.w as unknown as { d: { sleep: (ms: number) => Promise<void> } }).d.sleep = async (ms) => {
      await h.clock.sleep(ms);
      if (once || h.provider.calls.length !== 1) return;
      once = true;
      await h.decide({ action: "ack", id: h.incident("Api").id, by: "person" });
      await h.w.tick();
    };
    const end = h.provider.endCall.bind(h.provider);
    let joined = false;
    h.provider.endCall = async (ref, status) => {
      if (!joined) {
        joined = true;
        h.fire([{ alertname: "Api" }, { alertname: "Db" }]);
        h.advance(15_000);
        await h.w.tick();
      }
      return await end(ref, status);
    };
    await h.pass();
    expect(h.lines).toContain("1 alert(s) joined the page too late to be acknowledged by it; paging them again");
    expect(h.provider.calls).toHaveLength(2);
    expect(h.provider.calls[1]!.summary).toBe("Db.");
    expect(h.incident("Db")).toMatchObject({ class: "agent-confirm", status: "acked", by: "phone" });
  });

  it("records an unacknowledged page, and logs instead of paging in a dry run", async () => {
    const h = harness({ scenarios: [[NO_ANSWER], [NO_ANSWER]], noSession: true, config: { classes: { wake: { channel: "call" }, "agent-confirm": { channel: "sms" }, morning: { channel: "session" } } } });
    h.fire([{ alertname: "WakeA", summary: "x" }, { alertname: "WakeB" }]);
    await h.pass();
    expect(h.provider.calls[0]!.summary).toBe("2 alerts: WakeA, WakeB");
    expect(h.incident("WakeA").status).toBe("paged");
    expect(h.w.state.lastPage?.outcome).toBe("unacknowledged");
    const d = harness({ dryRun: true, noSession: true });
    d.fire([{ alertname: "WakeA", summary: "x" }]);
    await d.pass();
    expect(d.lines).toContain('dry run: would page by both: "WakeA. x"');
    expect(d.w.state.lastPage?.outcome).toBe("dry-run");
  });

  it("pages a session channel through the session, calling when it does not take it", async () => {
    // An agent-confirm alert the session does not take for a turn pages at once, here through the session again.
    const classes = { wake: { channel: "call" }, "agent-confirm": { channel: "session" }, morning: { channel: "session" } };
    const a = harness({ receipts: ["none", "turn"], config: { classes } });
    a.fire([{ alertname: "Api" }]);
    await a.pass();
    expect(a.w.state.lastPage?.outcome).toBe("delivered");
    expect(a.provider.calls).toHaveLength(0);
    const b = harness({ receipts: ["none", "none"], scenarios: [[PRESSED]], config: { classes } });
    b.fire([{ alertname: "Api" }]);
    await b.pass();
    expect(b.lines).toContain("the session did not take the page (receipt none); calling instead");
    expect(b.provider.calls).toHaveLength(1);
    const c = harness({ noSession: true, scenarios: [[PRESSED]], config: { classes } });
    c.fire([{ alertname: "Api" }]);
    await c.pass();
    expect(c.provider.calls).toHaveLength(1);
  });

  it("pages again, on their own, the alerts a session page could only count", async () => {
    const classes = { wake: { channel: "call" }, "agent-confirm": { channel: "session" }, morning: { channel: "session" } };
    const h = harness({ receipts: ["none", "turn", "turn"], config: { classes } });
    h.fire(Array.from({ length: 22 }, (_, i) => ({ alertname: `A${i}` })));
    await h.pass();
    await h.w.idle();
    expect(h.drops.map((d) => [d.entries.length, d.more])).toEqual([[20, 2], [20, 2], [2, 0]]);
    expect(h.lines).toContain("2 alert(s) past the 20 the session was shown page on their own");
    expect(h.provider.calls).toHaveLength(0);
    expect(Object.values(h.w.state.incidents).every((i) => i.status !== "paging")).toBe(true);
  });

  it("places no call when everything on a session page closed while its receipt was pending", async () => {
    const classes = { wake: { channel: "call" }, "agent-confirm": { channel: "session" }, morning: { channel: "session" } };
    const later = deferred();
    const h = harness({ receipts: ["none", later.promise], scenarios: [[PRESSED]], config: { classes } });
    h.fire([{ alertname: "Api" }]);
    await h.w.tick();
    await h.decide({ action: "ack", id: h.incident("Api").id, by: "person" });
    h.advance(15_000);
    await h.w.tick();
    later.resolve("none");
    await h.w.idle();
    expect(h.lines).toContain("every alert on the page was closed meanwhile; no call");
    expect(h.provider.calls).toHaveLength(0);
    expect(h.w.state.lastPage?.outcome).toBe("stopped");
  });

  it("leaves an alert confirming, with no text or call, when the run stops while the session's receipt is awaited", async () => {
    const h = harness({ deliverFn: () => Promise.reject(new Interrupted()), config: { classes: { wake: { channel: "call" }, "agent-confirm": { channel: "sms" }, morning: { channel: "session" } } } });
    h.fire([{ alertname: "Api" }]);
    await h.pass();
    expect(h.lines).toContain("stopped mid-step; the next run takes it up");
    expect(h.incident("Api").status).toBe("confirming");
    expect([h.provider.sms, h.provider.calls]).toEqual([[], []]);
  });

  it("starts no text or call once the run is stopping, and leaves the incident paging for the next run", async () => {
    const stop = new AbortController();
    stop.abort();
    const h = harness({ noSession: true, signal: stop.signal, config: { classes: { wake: { channel: "call" }, "agent-confirm": { channel: "sms" }, morning: { channel: "session" } } } });
    h.fire([{ alertname: "Api" }]);
    await h.pass();
    expect(h.incident("Api").status).toBe("paging");
    expect([h.provider.sms, h.provider.calls]).toEqual([[], []]);
  });

  it("calls when a text fails, and reports a failure that is not the provider's", async () => {
    const h = harness({ scenarios: [[PRESSED]], noSession: true });
    h.provider.smsError = new ProviderError(400, 21610, "unsubscribed");
    h.fire([{ alertname: "Api" }]);
    await h.pass();
    expect(h.lines).toContain("page SMS FAILED: HTTP 400, code 21610: unsubscribed; calling instead");
    expect(h.provider.calls).toHaveLength(1);
    const b = harness({ noSession: true });
    b.provider.smsError = new Error("bug") as ProviderError;
    b.fire([{ alertname: "Api" }]);
    await b.pass();
    expect(b.lines).toContain("background step failed: bug");
  });
});

describe("Watcher: decisions", () => {
  async function waiting() {
    const h = harness({ scenarios: [[PRESSED], [PRESSED]] });
    h.fire([{ alertname: "Api" }, { alertname: "WakeA" }]);
    await h.pass();
    return h;
  }

  it("lets an agent ack or demote an agent-confirm alert before a call, never a wake", async () => {
    const h = await waiting();
    const api = h.incident("Api");
    const wake = h.incident("WakeA");
    expect(wake.status).toBe("acked");
    await h.decide({ action: "demote", id: api.id, by: "agent" });
    await h.pass();
    expect(h.incident("Api")).toMatchObject({ status: "demoted", by: "agent" });
    expect(h.w.state.morning.map((m) => m.name)).toEqual(["Api"]);
    expect(h.lines).toContain(`decision demote ${api.id} by agent: moved to the morning list`);
    await h.decide({ action: "ack", id: api.id, by: "agent" });
    await h.decide({ action: "ack", id: "ffffffffff", by: "agent" });
    await h.pass();
    expect(h.lines).toContain(`decision ack ${api.id} by agent: already demoted`);
    expect(h.lines).toContain("decision ack ffffffffff by agent: no such incident");
  });

  it("refuses an agent's ack once a call started, and a demote once a call started; escalate pages once", async () => {
    const h = harness({ scenarios: [[NO_ANSWER], [NO_ANSWER], [PRESSED]], noSession: true, config: { classes: { wake: { channel: "call" }, "agent-confirm": { channel: "call" }, morning: { channel: "session" } } } });
    h.fire([{ alertname: "Api" }]);
    await h.w.tick();
    const id = h.incident("Api").id;
    await h.decide({ action: "ack", id, by: "agent" });
    await h.decide({ action: "demote", id, by: "person" });
    await h.decide({ action: "escalate", id, by: "agent" });
    await h.w.tick();
    expect(h.lines).toContain(`decision ack ${id} by agent: refused: an agent may only ack or demote an agent-confirm alert before a call starts`);
    expect(h.lines).toContain(`decision demote ${id} by person: refused: a call has started; ack it instead`);
    expect(h.lines).toContain(`decision escalate ${id} by agent: already paged`);
    await h.w.idle();
  });

  it("escalates a waiting alert at once, and logs a decision file that does not parse", async () => {
    const h = harness({ scenarios: [[PRESSED]] });
    h.fire([{ alertname: "Api" }]);
    await h.pass();
    const id = h.incident("Api").id;
    await h.decide({ action: "escalate", id, by: "agent" });
    const { writeFileSync, mkdirSync } = await import("node:fs");
    mkdirSync(`${h.dir}/decisions`, { recursive: true });
    writeFileSync(`${h.dir}/decisions/bad.json`, "{");
    await h.pass();
    expect(h.lines).toContain(`decision escalate ${id} by agent: paging now`);
    expect(h.lines).toContain("decision bad.json does not parse; removing it");
    expect(h.provider.sms).toHaveLength(1);
    // Escalated as a wake: a text, then a call answered with the key.
    expect(h.incident("Api")).toMatchObject({ status: "acked", by: "phone" });
    await h.decide({ action: "ack", id, by: "person" });
    await h.pass();
    expect(h.lines).toContain(`decision ack ${id} by person: already acked`);
  });
});

describe("Watcher: schedules and health", () => {
  const schedule = { name: "morning", at: "08:00", timezone: "UTC", prompt: "Write the report.", windowHours: 1 };

  it("sends the prompt once a day with the morning list, and clears what it sent", async () => {
    // The clock starts at 2027-01-15T08:00:00Z.
    const h = harness({ config: { schedules: [schedule] } });
    h.fire([{ alertname: "Disk", severity: "warning", summary: "80%" }, { alertname: "Odd name!", severity: "warning" }]);
    h.advance(-1);
    await h.pass();
    expect(h.drops).toHaveLength(0);
    h.advance(1);
    await h.pass();
    expect(h.drops[0]).toMatchObject({ event: "schedule", prompt: "Write the report.", more: 0 });
    expect(h.drops[0]!.entries.map((e) => [e.alertname, e.summary])).toEqual([
      ["Disk", "Closed by morning policy. Still firing at source. 80%"],
      ["Odd_name_", "Closed by morning policy. Still firing at source."],
    ]);
    expect(h.w.state.morning).toEqual([]);
    expect(h.w.state.schedules["morning"]).toBe("2027-01-15");
    h.advance(15_000);
    await h.pass();
    expect(h.drops).toHaveLength(1);
  });

  it("prioritizes still-firing agent acknowledgments and reports closure and current source status", async () => {
    const h = harness({ config: { schedules: [schedule] } });
    const warnings = Array.from({ length: 20 }, (_, i) => ({ alertname: `D${i}`, severity: "warning" }));
    h.advance(-360_000);
    h.fire([{ alertname: "Api" }, { alertname: "Db" }]);
    await h.pass();
    await h.decide({ action: "ack", id: h.incident("Api").id, by: "agent" });
    await h.decide({ action: "demote", id: h.incident("Db").id, by: "person" });
    h.fire([{ alertname: "Api" }, ...warnings]);
    for (let i = 0; i < 3; i++) {
      h.advance(15_000);
      await h.pass();
    }
    h.advance(315_000);
    await h.pass();
    const drop = h.drops.find((d) => d.event === "schedule")!;
    expect(drop.more).toBe(2);
    expect(drop.entries[0]).toMatchObject({ alertname: "Api", summary: "Closed by agent. Still firing at source." });
    expect(h.incident("Api").status).toBe("acked");
    expect(h.provider.calls).toEqual([]);

    h.advance(86_400_000);
    await h.pass();
    expect(h.drops.at(-1)?.entries[0]).toMatchObject({
      alertname: "Db",
      summary: `Closed by person. Cleared at ${new Date(h.incident("Db").clearedAt!).toISOString()}.`,
    });
  });

  it("reports an unreachable source and a legacy entry with no retained incident", async () => {
    const h = harness({ config: { schedules: [schedule] } });
    h.advance(-15_000);
    h.fire([{ alertname: "Disk", severity: "warning", summary: "80%" }]);
    await h.pass();
    h.w.state.morning.unshift({ at: h.clock.t, id: "abcdef1234", name: "Legacy", severity: "warning", source: "other", summary: "previous report" });
    h.failProm(503);
    h.advance(15_000);
    await h.pass();
    expect(h.drops[0]?.entries.map((e) => e.summary)).toEqual([
      "Closure unknown. Source status unknown. previous report",
      "Closed by morning policy. Source unreachable. 80%",
    ]);
  });

  it("says a source no longer configured has an unknown status, whatever failures it kept", async () => {
    const h = harness({ config: { schedules: [schedule] } });
    h.w.state.sources["gone"] = { failures: 3, firing: 0 };
    h.w.state.morning.push({ at: h.clock.t, id: "abcdef1234", name: "Old", severity: "warning", source: "gone", summary: "kept" });
    await h.pass();
    expect(h.drops[0]?.entries.map((e) => e.summary)).toEqual(["Closure unknown. Source status unknown. kept"]);
  });

  it("says the status is unknown for an incident no longer kept, from a source still configured", async () => {
    const h = harness({ config: { schedules: [schedule] } });
    h.w.state.morning.push({ at: h.clock.t, id: "abcdef1234", name: "Old", severity: "warning", source: "prom", summary: "kept" });
    await h.pass();
    expect(h.drops[0]?.entries.map((e) => e.summary)).toEqual(["Closure unknown. Source status unknown. kept"]);
  });

  it("keeps an entry listed again for the same incident while the prompt awaits its receipt", async () => {
    const later = deferred();
    const h = harness({ config: { schedules: [schedule] }, receipts: [later.promise] });
    h.advance(-15_000);
    h.fire([{ alertname: "Disk", severity: "warning", summary: "80%" }]);
    await h.pass();
    h.advance(15_000);
    await h.w.tick();
    expect(h.drops).toHaveLength(1);
    const again = { ...h.w.state.morning[0]!, at: h.clock.t + 1 };
    h.w.state.morning.push(again);
    later.resolve("turn");
    await h.w.idle();
    expect(h.w.state.morning).toEqual([again]);
  });

  it("preserves a known closure when an older saved incident has no usable clear time", async () => {
    const h = harness({ config: { schedules: [schedule] } });
    h.advance(-15_000);
    h.fire([{ alertname: "Disk", severity: "warning", summary: "x".repeat(300) }]);
    await h.pass();
    const disk = h.incident("Disk");
    disk.firing = false;
    disk.by = "phone";
    h.fire([]);
    h.advance(15_000);
    await h.pass();
    const summary = h.drops[0]?.entries[0]?.summary;
    expect(summary).toMatch(/^Closed by phone\. Cleared at source\. x+$/);
    expect(summary).toHaveLength(300);
  });

  it("names the source as the closer of an incident that cleared there while it was being paged", async () => {
    const h = harness({ config: { schedules: [schedule] } });
    h.advance(-15_000);
    h.fire([{ alertname: "Disk", severity: "warning" }]);
    await h.pass();
    const disk = h.incident("Disk");
    disk.firing = false;
    disk.by = "resolved";
    h.fire([]);
    h.advance(15_000);
    await h.pass();
    expect(h.drops[0]?.entries[0]?.summary).toMatch(/^Closed by source\. Cleared at source\./);
  });

  it("tries again while the window lasts when the session does not take it, never twice at once", async () => {
    const later = deferred();
    const h = harness({ config: { schedules: [{ ...schedule, include: "none" }] }, receipts: [later.promise, "quiet"] });
    await h.w.tick();
    await h.w.tick();
    expect(h.drops).toHaveLength(1);
    later.resolve("none");
    await h.w.idle();
    expect(h.lines).toContain("schedule morning: the session did not take the prompt; trying again");
    await h.pass();
    expect(h.drops).toHaveLength(2);
    expect(h.drops[1]!.entries).toEqual([]);
    expect(h.lines.at(-1)).toBe("schedule morning: sent for 2027-01-15 with 0 morning item(s) (receipt quiet)");
  });

  it("skips a schedule with no session, and counts a morning list longer than one drop", async () => {
    const a = harness({ noSession: true, config: { schedules: [schedule] } });
    await a.pass();
    expect(a.lines).toContain("schedule morning: no session is configured; skipped for 2027-01-15");
    const b = harness({ config: { schedules: [schedule] } });
    b.advance(-3_600_000);
    b.fire(Array.from({ length: 22 }, (_, i) => ({ alertname: `D${i}`, severity: "warning" })));
    await b.pass();
    b.advance(3_600_000);
    await b.pass();
    expect(b.drops[0]).toMatchObject({ more: 2 });
    expect(b.drops[0]!.entries).toHaveLength(20);
    await b.w.idle();
    // Only what the prompt listed leaves the list; the two it counted wait for the next one.
    expect(b.w.state.morning.map((m) => m.name)).toEqual(["D0", "D1"]);
    expect(b.lines).toContain("schedule morning: sent for 2027-01-15 with 20 morning item(s), 2 kept for the next (receipt turn)");
  });

  it("tries again when the prompt cannot be delivered at all", async () => {
    let first = true;
    const h = harness({
      config: { schedules: [{ ...schedule, include: "none" }] },
      deliverFn: () => {
        if (!first) return Promise.resolve("turn");
        first = false;
        return Promise.reject(new Error("no space left"));
      },
    });
    await h.pass();
    expect(h.lines).toContain("schedule morning: the prompt could not be delivered (no space left); trying again");
    expect(h.w.state.schedules["morning"]).toBeUndefined();
    await h.pass();
    expect(h.lines.at(-1)).toBe("schedule morning: sent for 2027-01-15 with 0 morning item(s) (receipt turn)");
  });

  it("sends no health ping in a dry run, and says so once an interval", async () => {
    const h = harness({ dryRun: true, config: { health: { pingUrlSecret: "PING_URL", everySeconds: 60 } } });
    await h.pass();
    h.advance(30_000);
    await h.pass();
    expect(h.fetched).not.toContain(PING);
    expect(h.lines.filter((l) => l === "dry run: the health ping is not sent")).toHaveLength(1);
    h.advance(30_000);
    await h.pass();
    expect(h.lines.filter((l) => l === "dry run: the health ping is not sent")).toHaveLength(2);
    expect(h.w.state.lastPing).toBeUndefined();
  });

  it("pings the health URL while every source is up, and reports a failed ping", async () => {
    const h = harness({ config: { health: { pingUrlSecret: "PING_URL", everySeconds: 60 } } });
    await h.pass();
    expect(h.fetched).toContain(PING);
    expect(h.w.state.lastPing).toBe(h.clock.t);
    const pings = () => h.fetched.filter((u) => u === PING).length;
    h.advance(30_000);
    await h.pass();
    expect(pings()).toBe(1);
    h.advance(30_000);
    h.ping(500);
    await h.pass();
    expect(h.lines).toContain("health ping failed: HTTP 500");
    h.ping(new TypeError("fetch failed"));
    h.advance(60_000);
    await h.pass();
    expect(h.lines).toContain("health ping failed: fetch failed");
    h.failProm(503);
    for (let i = 0; i < 2; i++) {
      h.advance(60_000);
      await h.pass();
    }
    expect(h.lines).toContain("health ping withheld: prom down");
  });

  it("pings with a webhook source, which never counts as down", async () => {
    const h = harness({ config: { sources: [{ type: "alertmanager-webhook", name: "am", listen: "127.0.0.1:9096", tokenSecret: "AM" }], health: { pingUrlSecret: "PING_URL" } }, webhooks: new Map([["am", new WebhookSet("am", 1000)]]) });
    await h.pass();
    expect(h.fetched).toEqual([PING]);
  });
});

describe("Watcher: a stop and a restart", () => {
  it("pages again a wake whose call a stop interrupted (regression: it stayed paging, silenced for good)", async () => {
    const a = harness({ scenarios: [[{ status: "ringing" }]] });
    a.clock.interruptAt(2);
    a.fire([{ alertname: "WakeDisk" }]);
    await a.pass();
    const saved = (await readState(a.dir)).state;
    expect(Object.values(saved.incidents)[0]!.status).toBe("paging");
    expect(saved.lastPage).toBeUndefined();
    expect(a.lines.some((l) => l === "stopped mid-step; the next run takes it up")).toBe(true);
    const b = harness({ dir: a.dir, state: structuredClone(saved), scenarios: [[PRESSED]] });
    b.fire([{ alertname: "WakeDisk" }]);
    const id = Object.values(saved.incidents)[0]!.id;
    expect(b.lines).toEqual([`incident ${id}: still paging when the watcher last stopped; paging on the first pass`]);
    expect(b.incident("WakeDisk")).toMatchObject({ status: "waiting", deadline: b.clock.t });
    await b.pass();
    expect(b.provider.calls).toHaveLength(1);
    expect(b.provider.sms).toHaveLength(1);
    expect(b.incident("WakeDisk")).toMatchObject({ status: "acked", by: "phone" });
    // No decision file touches a wake made to wait by a restart.
    const c = harness({ dir: a.dir, state: structuredClone(saved) });
    await c.decide({ action: "ack", id, by: "person" });
    await c.pass();
    expect(c.lines).toContain(`decision ack ${id} by person: ignored: a wake stops only by the key press on the call`);
    // A settled incident is left as it is by the next restart.
    const d = harness({ dir: a.dir, state: structuredClone(b.w.state) });
    expect(d.lines).toEqual([]);
  });

  it("pages an agent-confirm alert a stop caught waiting for the receipt (regression: never paged)", async () => {
    const a = harness({ deliverFn: () => new Promise<Receipt>(() => undefined) });
    a.fire([{ alertname: "DbDown" }]);
    await a.w.tick();
    const saved = (await readState(a.dir)).state;
    expect(Object.values(saved.incidents)[0]).toMatchObject({ status: "confirming", deadline: a.clock.t + 10 * 60_000 });
    const b = harness({ dir: a.dir, state: saved, scenarios: [[NO_ANSWER]], config: { phone: { call: { attempts: 1, finalSms: false } } } });
    b.fire([{ alertname: "DbDown" }]);
    await b.pass();
    expect(b.provider.sms).toHaveLength(1);
    expect(b.incident("DbDown").status).toBe("paged");
  });
});

describe("Watcher: a receipt that never comes", () => {
  for (const receiptSeconds of [undefined, 30]) {
    it(`pages a confirming alert once its deadline and the receipt wait are past (${receiptSeconds === undefined ? "no session config" : `receipt ${receiptSeconds}s`})`, async () => {
      const config = { phone: { call: { attempts: 1, finalSms: false } }, ...(receiptSeconds === undefined ? {} : { session: { to: "oncall@laptop", receiptSeconds } }) };
      const h = harness({ deliverFn: () => new Promise<Receipt>(() => undefined), scenarios: [[NO_ANSWER]], config });
      h.fire([{ alertname: "DbDown" }]);
      await h.w.tick();
      const grace = (receiptSeconds ?? 0) * 1000 + CONFIRM_GRACE_MS;
      h.advance(10 * 60_000 + grace - 1);
      await h.w.tick();
      expect(h.incident("DbDown").status).toBe("confirming");
      h.advance(1);
      await h.w.tick();
      expect(h.lines).toContain(`incident ${h.incident("DbDown").id}: the session's receipt never came; paging`);
      // The hung drop never settles, so only the page is waited for.
      while (h.provider.sms.length === 0 || h.incident("DbDown").status === "paging") await new Promise((r) => setImmediate(r));
      expect(h.incident("DbDown").status).toBe("paged");
    });
  }
});

describe("Watcher: failures inside a page", () => {
  it("phones when the watch item cannot be dropped (regression: stuck confirming)", async () => {
    const h = harness({ deliverFn: () => Promise.reject(Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" })) });
    h.fire([{ alertname: "DbDown" }]);
    await h.pass();
    expect(h.lines).toContain("the watch item for the session could not be dropped: ENOSPC: no space left on device");
    expect(h.provider.sms).toHaveLength(1);
    expect(h.incident("DbDown").status).toBe("paged");
  });

  it("calls when a session page cannot be dropped", async () => {
    const h = harness({
      scenarios: [[PRESSED]],
      config: { classes: { wake: { channel: "call" }, "agent-confirm": { channel: "session" }, morning: { channel: "session" } } },
      deliverFn: () => Promise.reject(new Error("EIO")),
    });
    h.fire([{ alertname: "DbDisk" }]);
    await h.pass();
    expect(h.provider.calls).toHaveLength(1);
    expect(h.incident("DbDisk").status).toBe("acked");
  });

  it("ends a page that failed outright, so the next page can start", async () => {
    const h = harness({ scenarios: [[PRESSED]] });
    h.provider.smsError = new Error("provider bug") as unknown as ProviderError;
    h.fire([{ alertname: "WakeOne" }]);
    await h.pass();
    expect(h.incident("WakeOne").status).toBe("paged");
    expect(h.w.state.lastPage?.outcome).toBe("failed");
    delete h.provider.smsError;
    h.fire([{ alertname: "WakeOne" }, { alertname: "WakeTwo" }]);
    h.advance(15_000);
    await h.pass();
    expect(h.lines).not.toContain("1 more alert(s) ride on the page in progress");
    expect(h.incident("WakeTwo").status).toBe("acked");
  });
});

describe("Watcher: the person's escalate", () => {
  for (const close of ["demote", "ack"] as const) {
    it(`reopens an incident an agent closed with ${close} (regression: refused)`, async () => {
      const h = harness({ scenarios: [[PRESSED]] });
      h.fire([{ alertname: "DbDown" }]);
      await h.pass();
      const id = h.incident("DbDown").id;
      await h.decide({ action: close, id, by: "agent" });
      h.advance(5_000);
      await h.pass();
      await h.decide({ action: "escalate", id, by: "person" });
      h.advance(5_000);
      await h.pass();
      expect(h.lines).toContain(`decision escalate ${id} by person: was ${close === "ack" ? "acked" : "demoted"}; paging now`);
      expect(h.provider.calls).toHaveLength(1);
      expect(h.incident("DbDown").status).toBe("acked");
    });
  }

  it("still refuses an agent's escalate of a closed incident", async () => {
    const h = harness();
    h.fire([{ alertname: "DbDown" }]);
    await h.pass();
    const id = h.incident("DbDown").id;
    await h.decide({ action: "demote", id, by: "agent" });
    h.advance(5_000);
    await h.pass();
    await h.decide({ action: "escalate", id, by: "agent" });
    h.advance(5_000);
    await h.pass();
    expect(h.lines).toContain(`decision escalate ${id} by agent: already demoted`);
    expect(h.provider.calls).toHaveLength(0);
  });
});

describe("Watcher: a required alert", () => {
  it("counts an answer without the required alert as a failed poll, so the source goes down instead of all clear", async () => {
    const h = harness({ scenarios: [[PRESSED]], config: { sources: [{ type: "prometheus", name: "prom", url: PROM, intervalSeconds: 15, downAfter: 2, downClass: "wake", requireAlert: "Watchdog" }] } });
    h.fire([{ alertname: "Watchdog", severity: "none" }]);
    await h.pass();
    expect(h.w.state.sources["prom"]).toMatchObject({ failures: 0, firing: 1 });
    // Other alerts without the required one are no better than none.
    h.fire([{ alertname: "Other", severity: "warning" }]);
    h.advance(15_000);
    await h.pass();
    expect(h.lines).toContain("source prom: poll failed (1 in a row): the required alert Watchdog is not firing");
    h.advance(15_000);
    await h.pass();
    expect(h.incident(SOURCE_DOWN)).toMatchObject({ class: "wake", status: "acked" });
    // Back: the down alert resolves at the first good answer.
    h.fire([{ alertname: "Watchdog", severity: "none" }]);
    h.advance(15_000);
    await h.pass();
    expect(h.incident(SOURCE_DOWN).firing).toBe(false);
  });
});

describe("Watcher: a source named like an object's own property", () => {
  it("counts the failures of a source named constructor", async () => {
    const h = harness({ config: { sources: [{ type: "prometheus", name: "constructor", url: PROM, intervalSeconds: 15, downAfter: 2, requireAlert: "Watchdog" }] } });
    h.fire([{ alertname: "Other", severity: "warning" }]);
    await h.pass();
    expect(Object.hasOwn(h.w.state.sources, "constructor")).toBe(true);
    expect(h.w.state.sources["constructor"]).toMatchObject({ failures: 1 });
    expect(h.lines).toContain("source constructor: poll failed (1 in a row): the required alert Watchdog is not firing");
  });
});

describe("Watcher: re-arm, flaps and outages (verify pass)", () => {
  // A minute-by-minute run: one poll a minute, as a real source.
  const minutes = async (h: ReturnType<typeof harness>, n: number): Promise<void> => {
    for (let i = 0; i < n; i++) {
      h.advance(60_000);
      await h.pass();
    }
  };
  const presses = Array.from({ length: 30 }, () => [PRESSED]);
  const minutely = { sources: [{ type: "prometheus", name: "prom", url: PROM, intervalSeconds: 60, downAfter: 2, downClass: "agent-confirm" }] };

  it("G4: phones again for a second wake 11 minutes after the first, though the default re-arm is 15 for other classes", async () => {
    const h = harness({ scenarios: presses, config: minutely });
    h.fire([{ alertname: "WakeRoot" }]);
    await minutes(h, 1);
    h.fire([]);
    await minutes(h, 11);
    h.fire([{ alertname: "WakeRoot" }]);
    await minutes(h, 3);
    expect(h.provider.calls).toHaveLength(2);
  });

  it("G2: a wake flapping 6 minutes off and 4 on for an hour phones once (the 2-minute wake re-arm)", { timeout: 30_000 }, async () => {
    const h = harness({ scenarios: presses, config: minutely });
    h.fire([{ alertname: "WakeRoot" }]);
    await minutes(h, 1);
    for (let k = 0; k < 6; k++) {
      h.fire([]);
      await minutes(h, 6);
      h.fire([{ alertname: "WakeRoot" }]);
      await minutes(h, 4);
    }
    expect(h.provider.calls).toHaveLength(1);
    expect(Object.values(h.w.state.incidents)).toHaveLength(1);
  });

  it("G3: an outage between one missed read and the alert's return does not phone again", async () => {
    const h = harness({ scenarios: presses, config: minutely });
    h.fire([{ alertname: "WakeRoot" }]);
    await minutes(h, 1);
    h.fire([]);
    await minutes(h, 1);
    expect(h.incident("WakeRoot").missing).toBe(1);
    h.fire([{ alertname: "WakeRoot" }]);
    h.failProm(503);
    await minutes(h, 20);
    expect(h.incident("WakeRoot").missing).toBeUndefined();
    h.failProm(undefined);
    await minutes(h, 5);
    // One call for the wake, one for the source-down alert of class agent-confirm (a text), none again for the wake.
    expect(h.provider.calls).toHaveLength(1);
    expect(h.incident("WakeRoot")).toMatchObject({ status: "acked", firing: true });
  });

  it("G6: an agent-confirm alert flapping 3 on and 6 off is paged at its first deadline, not pushed back by each flap", async () => {
    const h = harness({ config: minutely });
    const first = h.clock.t + 60_000;
    for (let k = 0; k < 4; k++) {
      h.fire([{ alertname: "Db" }]);
      await minutes(h, 3);
      h.fire([]);
      await minutes(h, 6);
    }
    expect(h.provider.sms).toHaveLength(1);
    expect(h.drops.length).toBeGreaterThan(1);
    // Every drop carried the first deadline.
    expect(new Set(h.drops.map((d) => d.entries[0]!.deadline))).toEqual(new Set([first + 10 * 60_000]));
  });

  it("lets the person escalate an incident already paged, and not an agent", async () => {
    const h = harness({ noSession: true, scenarios: [[NO_ANSWER], [PRESSED]], config: { phone: { call: { attempts: 1, finalSms: false } }, classes: { wake: { channel: "call" }, "agent-confirm": { channel: "call" }, morning: { channel: "session" } } } });
    h.fire([{ alertname: "Disk" }]);
    await h.pass();
    const id = h.incident("Disk").id;
    expect(h.incident("Disk").status).toBe("paged");
    await h.decide({ action: "escalate", id, by: "agent" });
    h.advance(5_000);
    await h.pass();
    expect(h.lines).toContain(`decision escalate ${id} by agent: already paged`);
    await h.decide({ action: "escalate", id, by: "person" });
    h.advance(5_000);
    await h.pass();
    expect(h.lines).toContain(`decision escalate ${id} by person: was paged; paging now`);
    expect(h.provider.calls).toHaveLength(2);
    expect(h.incident("Disk").status).toBe("acked");
  });
});

describe("Watcher: what an attempt still owns, and answers cut short", () => {
  const settle = async (): Promise<void> => {
    for (let n = 0; n < 20; n++) await new Promise((r) => setImmediate(r));
  };

  it("does not count an alert a capped answer left out as missing", async () => {
    const h = harness({ scenarios: [[PRESSED]] });
    h.fire([{ alertname: "Old", severity: "warning" }]);
    await h.pass();
    // 500 others come first, so the cap leaves Old out of every answer: it may still fire.
    h.fire([...Array.from({ length: MAX_SOURCE_ALERTS }, (_, i) => ({ alertname: `N${i}`, severity: "warning" })), { alertname: "Old", severity: "warning" }]);
    for (const ms of [15_000, 15_000, RESOLVE_MS]) {
      h.advance(ms);
      await h.pass();
    }
    expect(h.incident("Old").firing).toBe(true);
    // A whole answer without it does count.
    await h.clearAll();
    expect(h.incident("Old").firing).toBe(false);
  });

  it("clears a source's own down alert on an answer the cap cut short, so its next outage phones again", async () => {
    const h = harness({ noSession: true, scenarios: [[PRESSED], [PRESSED], [PRESSED]], config: { sources: [{ type: "prometheus", name: "prom", url: PROM, intervalSeconds: 15, downAfter: 2, downClass: "wake" }] } });
    const outage = async (): Promise<void> => {
      h.failProm(new TypeError("fetch failed"));
      for (const ms of [15_000, 15_000]) {
        h.advance(ms);
        await h.pass();
      }
    };
    await outage();
    expect(h.provider.calls).toHaveLength(1);
    // Back, with more alerts than the cap: the answer is cut short, and the outage is over all the same.
    h.failProm(undefined);
    h.fire(Array.from({ length: MAX_SOURCE_ALERTS + 1 }, (_, i) => ({ alertname: `N${i}`, severity: "warning" })));
    h.advance(15_000);
    await h.pass();
    expect(h.w.state.incidents["source-down:prom"]!.firing).toBe(false);
    // Down again past the re-arm time, well inside the dedupe window: a new call (the capped
    // answer's own over-capacity wake was the second).
    h.advance(5 * 60_000);
    await outage();
    expect(h.provider.calls.map((c) => c.summary.split(".")[0])).toEqual([SOURCE_DOWN, SOURCE_OVER_CAPACITY, SOURCE_DOWN]);
  });

  it("phones a wake when a polled answer is cut at the cap, whatever the rules say, and clears the miss count of what it left out", async () => {
    const h = harness({ noSession: true, scenarios: [[PRESSED]], config: { rules: [{ match: ['alertname=~".+"'], class: "morning" }] } });
    h.fire([{ alertname: "Old" }]);
    await h.pass();
    h.fire([]);
    h.advance(15_000);
    await h.pass();
    expect(h.incident("Old").missing).toBe(1);
    h.fire([...Array.from({ length: MAX_SOURCE_ALERTS }, (_, i) => ({ alertname: `N${i}` })), { alertname: "Old" }]);
    h.advance(15_000);
    await h.pass();
    expect(h.incident("Old")).toMatchObject({ firing: true });
    expect(h.incident("Old").missing).toBeUndefined();
    expect(h.incident("Old").missingSince).toBeUndefined();
    expect(h.w.state.incidents["over-capacity:prom"]).toMatchObject({ class: "wake", status: "acked", by: "phone" });
    expect(h.provider.calls[0]!.summary).toContain(`source prom answered with more than ${MAX_SOURCE_ALERTS} firing alerts`);
  });

  it("finds a required alert by its name as read, runs of spaces and all, under the cap too", async () => {
    const config = { sources: [{ type: "prometheus", name: "prom", url: PROM, intervalSeconds: 15, downAfter: 1, downClass: "wake", requireAlert: "Watch  Dog" }], rules: [{ match: ['alertname=~".+"'], class: "morning" }] };
    const h = harness({ noSession: true, scenarios: [[PRESSED]], config });
    h.fire([{ alertname: "Watch  Dog" }]);
    await h.pass();
    expect(h.w.state.sources["prom"]!.failures).toBe(0);
    // Past the cap, last in the answer: kept first, so the poll still proves the source evaluates.
    h.fire([...Array.from({ length: MAX_SOURCE_ALERTS }, (_, i) => ({ alertname: `N${i}` })), { alertname: "Watch  Dog" }]);
    h.advance(15_000);
    await h.pass();
    expect(h.w.state.sources["prom"]!.failures).toBe(0);
    expect(h.w.state.incidents["source-down:prom"]).toBeUndefined();
  });

  it("keeps an incident still being paged however old, so its call ends with the key press", async () => {
    const classes = { wake: { channel: "call" }, "agent-confirm": { channel: "call" }, morning: { channel: "session" } };
    const first = harness({ noSession: true, scenarios: [[PRESSED]], config: { classes } });
    first.fire([{ alertname: "WakeDisk" }]);
    await first.pass();
    const inc = first.incident("WakeDisk");
    // The last run stopped mid-page while the alert still fired; its source is down now, so
    // nothing reads it again, and the pass runs more than FORGET_MS after its last sighting.
    const state = structuredClone(first.w.state);
    state.incidents[inc.key] = { ...state.incidents[inc.key]!, status: "paging" };
    const h = harness({ dir: first.dir, state, noSession: true, scenarios: [[PRESSED]], config: { classes } });
    h.failProm(503);
    h.advance(FORGET_MS + 60_000);
    await h.pass();
    expect(h.provider.calls.map((c) => c.summary)).toEqual(["WakeDisk."]);
    expect(h.w.state.incidents[inc.key]).toMatchObject({ status: "acked", by: "phone" });
  });

  it("forgets, without a call, an old incident a restart found paging after it cleared: listed for the morning instead", async () => {
    const classes = { wake: { channel: "call" }, "agent-confirm": { channel: "call" }, morning: { channel: "session" } };
    const first = harness({ noSession: true, scenarios: [[PRESSED]], config: { classes } });
    first.fire([{ alertname: "WakeDisk" }]);
    await first.pass();
    const inc = first.incident("WakeDisk");
    const state = structuredClone(first.w.state);
    state.incidents[inc.key] = { ...state.incidents[inc.key]!, status: "paging", firing: false, clearedAt: inc.lastSeen };
    const h = harness({ dir: first.dir, state, noSession: true, config: { classes } });
    h.advance(FORGET_MS + 60_000);
    await h.pass();
    expect(h.provider.calls).toHaveLength(0);
    expect(h.w.state.incidents[inc.key]).toBeUndefined();
    expect(h.w.state.morning.filter((m) => m.id === inc.id)).toHaveLength(1);
  });

  it("removes a decision file only after the state that records it is saved, so a stopped run's decision is acted on by the next", async () => {
    const config = { phone: { call: { attempts: 1, finalSms: false } }, classes: { wake: { channel: "call" }, "agent-confirm": { channel: "call" }, morning: { channel: "session" } }, sources: [{ type: "prometheus", name: "prom", url: PROM, bearerSecret: "TOKEN", intervalSeconds: 15 }] };
    const first = harness({ noSession: true, scenarios: [[NO_ANSWER]], config });
    first.fire([{ alertname: "Disk" }]);
    await first.pass();
    const inc = first.incident("Disk");
    expect(inc.status).toBe("paged");
    await first.decide({ action: "escalate", id: inc.id, by: "person" });
    // The run stops (a failure that is not the source's) after acting on the decision, before saving.
    (first.w as unknown as { d: { secret: () => Promise<string> } }).d.secret = () => Promise.reject(new Error("gone"));
    first.advance(15_000);
    await expect(first.w.tick()).rejects.toThrow("gone");
    expect(readdirSync(join(first.dir, "decisions"))).toHaveLength(1);
    const { state } = await readState(first.dir);
    expect(state.incidents[inc.key]!.status).toBe("paged");
    // The next run acts on it, then removes it.
    const next = harness({ dir: first.dir, state, noSession: true, scenarios: [[PRESSED]], config });
    next.fire([{ alertname: "Disk" }]);
    await next.pass();
    expect(next.lines).toContain(`decision escalate ${inc.id} by person: was paged; paging now`);
    expect(next.provider.calls).toHaveLength(1);
    expect(readdirSync(join(first.dir, "decisions"))).toEqual([]);
  });

  it("acts on a decision once: read again after its effect was saved, or left by a failed removal", async () => {
    const config = { phone: { call: { attempts: 1, finalSms: false } }, classes: { wake: { channel: "call" }, "agent-confirm": { channel: "call" }, morning: { channel: "session" } } };
    const h = harness({ noSession: true, scenarios: [[NO_ANSWER], [PRESSED]], config });
    h.fire([{ alertname: "Disk" }]);
    await h.pass();
    const id = h.incident("Disk").id;
    // The run saves its effect but stops before the file is removed (a removal that does nothing here).
    (h.w as unknown as { d: { removeDecisions: (f: readonly string[]) => Promise<string[]> } }).d.removeDecisions = () => Promise.resolve([]);
    await h.decide({ action: "escalate", id, by: "person" });
    h.advance(5_000);
    await h.pass();
    expect(h.provider.calls).toHaveLength(2);
    expect(readdirSync(join(h.dir, "decisions"))).toHaveLength(1);
    // The next run reads the same file again: nothing pages, whatever the incident's status.
    const { state } = await readState(h.dir);
    const next = harness({ dir: h.dir, state, noSession: true, config });
    next.fire([{ alertname: "Disk" }]);
    await next.pass();
    expect(next.lines).toContain(`decision escalate ${id} by person: already acted on`);
    expect(next.provider.calls).toHaveLength(0);
    expect(readdirSync(join(h.dir, "decisions"))).toEqual([]);
    // A file this run acted on that could not be removed is not acted on again, and is logged once.
    const stuck = harness({ noSession: true, scenarios: [[NO_ANSWER]], config });
    (stuck.w as unknown as { d: { removeDecisions: (f: readonly string[]) => Promise<string[]> } }).d.removeDecisions = (f) => Promise.resolve(f.map(() => "decision x.json could not be removed (EPERM); left as it is"));
    stuck.fire([{ alertname: "Disk" }]);
    await stuck.pass();
    await stuck.decide({ action: "ack", id: stuck.incident("Disk").id, by: "person" });
    for (let n = 0; n < 2; n++) {
      stuck.advance(5_000);
      await stuck.pass();
    }
    expect(stuck.lines.filter((l) => l.startsWith("decision ack"))).toHaveLength(1);
    expect(stuck.lines.filter((l) => l === "decision x.json could not be removed (EPERM); left as it is")).toHaveLength(1);
  });

  it("pages for a person's new escalate even after the clock was set back past the last one", async () => {
    const config = { phone: { call: { attempts: 1, finalSms: false } }, classes: { wake: { channel: "call" }, "agent-confirm": { channel: "call" }, morning: { channel: "session" } } };
    const h = harness({ noSession: true, scenarios: [[NO_ANSWER], [NO_ANSWER], [PRESSED]], config });
    h.fire([{ alertname: "Disk" }]);
    await h.pass();
    const id = h.incident("Disk").id;
    await h.decide({ action: "escalate", id, by: "person" });
    h.advance(5_000);
    await h.pass();
    expect(h.provider.calls).toHaveLength(2);
    // The clock goes back a minute: the person's next escalate is earlier by the clock, and still new.
    h.advance(-60_000);
    await h.decide({ action: "escalate", id, by: "person" });
    h.advance(5_000);
    await h.pass();
    expect(h.lines.filter((l) => l === `decision escalate ${id} by person: was paged; paging now`)).toHaveLength(2);
    expect(h.provider.calls).toHaveLength(3);
  });

  it("pages once for an escalate read again after a restart in the middle of its page", async () => {
    const config = { phone: { call: { attempts: 1, finalSms: false } }, classes: { wake: { channel: "call" }, "agent-confirm": { channel: "call" }, morning: { channel: "session" } } };
    const first = harness({ noSession: true, scenarios: [[NO_ANSWER], [NO_ANSWER]], config });
    first.fire([{ alertname: "Disk" }]);
    await first.pass();
    const inc = first.incident("Disk");
    (first.w as unknown as { d: { removeDecisions: (f: readonly string[]) => Promise<string[]> } }).d.removeDecisions = () => Promise.resolve([]);
    await first.decide({ action: "escalate", id: inc.id, by: "person" });
    first.advance(5_000);
    await first.pass();
    // As if saved mid-page, with the file still there: the restart pages the unfinished incident
    // once, and the escalate read again adds nothing.
    const state = structuredClone(first.w.state);
    state.incidents[inc.key] = { ...state.incidents[inc.key]!, status: "paging" };
    const next = harness({ dir: first.dir, state, noSession: true, scenarios: [[PRESSED]], config });
    next.fire([{ alertname: "Disk" }]);
    await next.pass();
    expect(next.lines).toContain(`decision escalate ${inc.id} by person: already acted on`);
    expect(next.provider.calls).toHaveLength(1);
  });

  it("logs a decision file that cannot be taken once, however many passes meet it", async () => {
    const h = harness();
    const { mkdirSync } = await import("node:fs");
    mkdirSync(`${h.dir}/decisions/stuck.json`, { recursive: true });
    await h.pass();
    h.advance(15_000);
    await h.pass();
    expect(h.lines.filter((l) => l === "decision stuck.json is not a small plain file; left as it is")).toHaveLength(1);
    // One that does not parse and cannot be removed is said once too, and never said to be removed.
    const g = harness();
    (g.w as unknown as { d: { removeDecisions: (f: readonly string[]) => Promise<string[]> } }).d.removeDecisions = () => Promise.resolve([]);
    mkdirSync(`${g.dir}/decisions`, { recursive: true });
    const { writeFileSync } = await import("node:fs");
    writeFileSync(`${g.dir}/decisions/bad.json`, "{");
    await g.pass();
    g.advance(15_000);
    await g.pass();
    expect(g.lines.filter((l) => l.startsWith("decision bad.json"))).toEqual(["decision bad.json does not parse; removing it"]);
  });

  it("keeps a source's own down alert apart from a real alert with the same name and labels", async () => {
    const h = harness({ receipts: ["turn", "turn"] });
    h.fire([{ alertname: SOURCE_DOWN }]);
    await h.pass();
    const real = h.incident(SOURCE_DOWN);
    h.failProm(new TypeError("fetch failed"));
    for (const ms of [15_000, 15_000]) {
      h.advance(ms);
      await h.pass();
    }
    const down = h.w.state.incidents["source-down:prom"]!;
    expect(down.id).not.toBe(real.id);
    expect(h.drops.map((d) => d.event)).toEqual(["alert", "source-down"]);
    // The source answers again: its down alert resolves at once; the real one fires on.
    h.failProm(undefined);
    h.advance(15_000);
    await h.pass();
    expect(down.firing).toBe(false);
    expect(h.w.state.incidents[real.key]!.firing).toBe(true);
  });

  it("ignores a receipt from a confirmation the session was handed again since", async () => {
    const first = deferred();
    const second = deferred();
    const h = harness({ receipts: [first.promise, second.promise] });
    h.fire([{ alertname: "Api" }]);
    await h.w.tick();
    // It clears before the session answers, then fires again within the re-arm time: back to the session.
    h.fire([]);
    for (const ms of [15_000, 15_000, RESOLVE_MS]) {
      h.advance(ms);
      await h.w.tick();
    }
    h.fire([{ alertname: "Api" }]);
    h.advance(15_000);
    await h.w.tick();
    expect(h.drops).toHaveLength(2);
    first.resolve("turn");
    await settle();
    expect(h.incident("Api").status).toBe("confirming");
    second.resolve("none");
    await h.w.idle();
    expect(h.lines).toContain("the session did not take 1 alert(s) (receipt none); paging");
    expect(h.provider.sms).toHaveLength(1);
  });

  it("waits for a decision only on the alerts the session was shown, and pages the rest", async () => {
    const h = harness({ receipts: ["turn"] });
    h.fire(Array.from({ length: 21 }, (_, i) => ({ alertname: `A${i}` })));
    await h.pass();
    expect(h.drops.map((d) => [d.entries.length, d.more])).toEqual([[20, 1]]);
    expect(h.lines).toContain("1 alert(s) past the 20 the session was shown; paging");
    expect(h.incident("A0").status).toBe("waiting");
    expect(h.incident("A19").status).toBe("waiting");
    expect(h.incident("A20").status).toBe("paged");
    expect(h.provider.sms).toHaveLength(1);
    // Every listed one decided before the receipt: only the unlisted one is left, and it pages.
    const later = deferred();
    const g = harness({ receipts: [later.promise] });
    g.fire(Array.from({ length: 21 }, (_, i) => ({ alertname: `A${i}` })));
    await g.w.tick();
    for (let i = 0; i < 20; i++) await g.decide({ action: "ack", id: g.incident(`A${i}`).id, by: "agent" });
    g.advance(1_000);
    await g.w.tick();
    later.resolve("turn");
    await g.w.idle();
    expect(g.lines.some((l) => l.startsWith("the session took"))).toBe(false);
    expect(g.incident("A20").status).toBe("paged");
  });

  it("does not let an old session page settle an incident the person reopened and escalated", async () => {
    const classes = { wake: { channel: "call" }, "agent-confirm": { channel: "session" }, morning: { channel: "session" } };
    const old = deferred();
    const h = harness({ receipts: ["none", old.promise], scenarios: [[NO_ANSWER], [NO_ANSWER]], config: { classes } });
    h.fire([{ alertname: "Api" }]);
    await h.w.tick();
    await settle();
    const id = h.incident("Api").id;
    expect(h.incident("Api").status).toBe("paging");
    await h.decide({ action: "ack", id, by: "person" });
    h.advance(1_000);
    await h.w.tick();
    await h.decide({ action: "escalate", id, by: "person" });
    h.advance(1_000);
    // The old page's receipt comes while the new call runs: it settles nothing the call now owns.
    h.clock.onSleep = () => {
      old.resolve("turn");
      delete h.clock.onSleep;
    };
    await h.w.tick();
    await h.w.idle();
    expect(h.provider.calls).toHaveLength(2);
    expect(h.w.state.lastPage?.outcome).toBe("unacknowledged");
  });

  it("does not call again after the key press when an old session page falls back to the call that took its incident over", async () => {
    const classes = { wake: { channel: "call" }, "agent-confirm": { channel: "session" }, morning: { channel: "session" } };
    const old = deferred();
    const h = harness({ receipts: ["none", old.promise], scenarios: [[PRESSED], [PRESSED]], config: { classes } });
    h.fire([{ alertname: "Api" }]);
    await h.w.tick();
    await settle();
    const id = h.incident("Api").id;
    await h.decide({ action: "ack", id, by: "person" });
    h.advance(1_000);
    await h.w.tick();
    await h.decide({ action: "escalate", id, by: "person" });
    h.advance(1_000);
    // The old page's receipt says none while the escalation's call rings.
    h.clock.onSleep = () => {
      old.resolve("none");
      delete h.clock.onSleep;
    };
    await h.w.tick();
    await h.w.idle();
    expect(h.provider.calls).toHaveLength(1);
    expect(h.incident("Api")).toMatchObject({ status: "acked", by: "phone" });
  });

  it("pages again, past the ones a session page could only count, only those still paging on it", async () => {
    const classes = { wake: { channel: "call" }, "agent-confirm": { channel: "session" }, morning: { channel: "session" } };
    const page = deferred();
    const h = harness({ receipts: ["none", page.promise, "turn"], config: { classes } });
    h.fire(Array.from({ length: 22 }, (_, i) => ({ alertname: `A${i}` })));
    await h.w.tick();
    await settle();
    await h.decide({ action: "ack", id: h.incident("A21").id, by: "person" });
    h.advance(1_000);
    await h.w.tick();
    page.resolve("turn");
    await h.w.idle();
    expect(h.drops.map((d) => [d.entries.length, d.more])).toEqual([[20, 2], [20, 2], [1, 0]]);
    expect(h.lines).toContain("1 alert(s) past the 20 the session was shown page on their own");
    expect(h.incident("A21").status).toBe("acked");
    expect(h.incident("A20").status).toBe("paged");
  });
});

describe("Watcher: the heartbeat push", () => {
  const beatConfig = { heartbeat: { url: BEAT, tokenSecret: "BEAT_TOKEN", instance: "host-a" } };

  it("pushes on the first pass, once per interval, with the token and the contract body", async () => {
    const h = harness({ config: beatConfig });
    await h.pass();
    expect(h.beats).toHaveLength(1);
    expect(h.beats[0]!.headers).toEqual({ authorization: "Bearer v-BEAT_TOKEN", "content-type": "application/json" });
    expect(h.beats[0]!.body).toBe(heartbeatBody("host-a", h.clock.t));
    h.advance(59_000);
    await h.pass();
    expect(h.beats).toHaveLength(1);
    h.advance(1_000);
    await h.pass();
    expect(h.beats).toHaveLength(2);
    expect(h.lines.filter((l) => l.startsWith("heartbeat"))).toEqual([]);
  });

  it("logs a refusal or a failure and does not retry before the next interval; polling goes on", async () => {
    const h = harness({ config: beatConfig });
    h.beat(401);
    await h.pass();
    h.beat(500);
    h.advance(60_000);
    await h.pass();
    h.beat(Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }));
    h.advance(60_000);
    await h.pass();
    h.advance(15_000);
    await h.pass();
    expect(h.lines.filter((l) => l.startsWith("heartbeat"))).toEqual([
      "heartbeat refused: HTTP 401 (the token is wrong or not yet accepted)",
      "heartbeat refused: HTTP 500",
      "heartbeat failed: TimeoutError: The operation was aborted due to timeout",
    ]);
    expect(h.beats).toHaveLength(3);
    expect(h.fetched.filter((u) => u === PROM)).toHaveLength(4);
  });

  it("is not sent in a dry run, where it could hide a dead real watcher", async () => {
    const h = harness({ config: beatConfig, dryRun: true });
    await h.pass();
    expect(h.beats).toHaveLength(0);
    expect(h.lines).toContain("dry run: the heartbeat is not sent");
  });

  it("stops when a pass hangs: it is sent from the pass itself", async () => {
    const h = harness({ config: beatConfig });
    const stuck = h.hangProm();
    void h.w.tick();
    // Wait until the pass is stuck in its poll, then let it sit there a while longer.
    await stuck;
    for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
    expect(h.fetched).toEqual([PROM]);
    expect(h.beats).toHaveLength(0);
  });
});

describe("Watcher: a pause and snoozes", () => {
  const H = 3_600_000;
  const iso = (ms: number): string => new Date(ms).toISOString();

  it("holds a new wake's page under a pause (the session still hears of it), and pages it once the pause is lifted", async () => {
    const h = harness({ scenarios: [[PRESSED]] });
    const t0 = h.clock.t;
    await writePause(h.dir, { v: 1, at: t0, until: t0 + H });
    h.fire([{ alertname: "WakeDisk", summary: "Disk full" }]);
    await h.pass();
    const inc = h.incident("WakeDisk");
    expect(inc).toMatchObject({ status: "held", heldUntil: t0 + H });
    expect(h.lines).toContain(`incident ${inc.id}: held by the pause until ${iso(t0 + H)}; it pages then if it still fires`);
    expect(h.provider.calls).toHaveLength(0);
    expect(h.provider.sms).toHaveLength(0);
    expect(h.drops).toHaveLength(1);
    // Saved held: a restarted watcher holds it too.
    expect((await readState(h.dir)).state.incidents[inc.key]).toMatchObject({ status: "held", heldUntil: t0 + H });
    await removePause(h.dir);
    h.advance(15_000);
    await h.pass();
    expect(h.lines).toContain("1 held alert(s) no longer held and still firing; paging");
    expect(h.incident("WakeDisk")).toMatchObject({ status: "acked", by: "phone" });
    expect(h.incident("WakeDisk").heldUntil).toBeUndefined();
    expect(h.provider.calls).toHaveLength(1);
  });

  it("holds an agent-confirm alert at its deadline, or at once with no session, and pages it when the pause runs out on its own, at pauseMaxHours", async () => {
    const h = harness({ config: { pauseMaxHours: 1 } });
    const t0 = h.clock.t;
    h.fire([{ alertname: "Api", summary: "5xx" }]);
    await h.pass();
    expect(h.incident("Api").status).toBe("waiting");
    // A pause set far past the maximum ends at it.
    await writePause(h.dir, { v: 1, at: t0, until: t0 + 10 * H });
    h.advance(10 * 60_000);
    await h.pass();
    expect(h.incident("Api")).toMatchObject({ status: "held", heldUntil: t0 + H });
    expect(h.incident("Api").deadline).toBeUndefined();
    expect(h.provider.sms).toHaveLength(0);
    h.advance(50 * 60_000 - 15_000);
    await h.pass();
    expect(h.incident("Api").status).toBe("held");
    h.advance(15_000);
    await h.pass();
    expect(h.incident("Api").status).toBe("paged");
    expect(h.provider.sms).toHaveLength(1);

    const n = harness({ noSession: true });
    await writePause(n.dir, { v: 1, at: n.clock.t, until: n.clock.t + H });
    n.fire([{ alertname: "Api" }]);
    await n.pass();
    expect(n.incident("Api").status).toBe("held");
    expect(n.provider.sms).toHaveLength(0);
  });

  it("never stops a page under way: a pause that starts while a wake rings lets every attempt ring to its end, and holds the next wake", async () => {
    const h = harness({ scenarios: [[NO_ANSWER], [NO_ANSWER]] });
    // The page's text goes once; a second would be a page cut short and sent again: it stops the run instead, rather than loop.
    const sendSms = h.provider.sendSms.bind(h.provider);
    h.provider.sendSms = (...a) => (h.provider.sms.length > 0 ? Promise.reject(new Interrupted()) : sendSms(...a));
    h.clock.onSleep = (c) => writeFileSync(pausePath(h.dir), JSON.stringify({ v: 1, at: c.t, until: c.t + H }));
    h.fire([{ alertname: "WakeDisk" }]);
    await h.pass();
    // Each attempt rang until the provider said how it ended: none was cut short by the pause.
    expect(h.provider.calls).toHaveLength(2);
    expect(h.provider.sms).toHaveLength(1);
    expect(h.provider.ended).toEqual([]);
    expect(h.lines).toContain("attempt 1: outcome no-answer");
    expect(h.lines).toContain("attempt 2: outcome no-answer");
    expect(h.lines.some((l) => l.includes("acknowledged elsewhere"))).toBe(false);
    expect(h.incident("WakeDisk").status).toBe("paged");
    expect(h.lines.some((l) => l.includes("held"))).toBe(false);
    // The pause was in force while it rang: a wake that would start now waits.
    h.clock.onSleep = undefined;
    h.fire([{ alertname: "WakeDisk" }, { alertname: "WakeCpu" }]);
    h.advance(15_000);
    await h.pass();
    expect(h.incident("WakeCpu").status).toBe("held");
    expect(h.provider.calls).toHaveLength(2);
  });

  it("holds, after a restart, a page that was still waiting behind another: it had not started", async () => {
    const a = harness({});
    a.fire([{ alertname: "Api" }]);
    await a.pass();
    const state = structuredClone(a.w.state);
    const key = a.incident("Api").key;
    state.incidents[key] = { ...state.incidents[key]!, status: "paging", queued: true };
    const b = harness({ dir: a.dir, state, scenarios: [[PRESSED]] });
    expect(b.incident("Api").queued).toBeUndefined();
    await writePause(b.dir, { v: 1, at: b.clock.t, until: b.clock.t + H });
    b.fire([{ alertname: "Api" }]);
    await b.pass();
    expect(b.incident("Api")).toMatchObject({ status: "held", heldUntil: b.clock.t + H });
    expect(b.provider.calls).toHaveLength(0);
  });

  it("pages a call a stop cut short, whatever pause was set since: a pause holds only pages not yet started", async () => {
    const a = harness({ scenarios: [[{ status: "ringing" }]] });
    a.clock.interruptAt(2);
    a.fire([{ alertname: "WakeDisk" }, { alertname: "Api" }]);
    await a.pass();
    const saved = (await readState(a.dir)).state;
    expect(Object.values(saved.incidents).find((i) => i.name === "WakeDisk")!.status).toBe("paging");
    const b = harness({ dir: a.dir, state: structuredClone(saved), scenarios: [[PRESSED]] });
    const b0 = b.clock.t;
    await writePause(b.dir, { v: 1, at: b0, until: b0 + 12 * H });
    b.fire([{ alertname: "WakeDisk" }, { alertname: "Api" }]);
    await b.pass();
    expect(b.incident("WakeDisk")).toMatchObject({ status: "acked", by: "phone" });
    expect(b.incident("WakeDisk").heldUntil).toBeUndefined();
    expect(b.provider.calls).toHaveLength(1);
    // The agent-confirm alert's page had not started (the session had it to decide): at its deadline the pause holds it.
    expect(b.incident("Api").status).toBe("waiting");
    b.advance(11 * 60_000);
    await b.pass();
    expect(b.incident("Api")).toMatchObject({ status: "held", heldUntil: b0 + 12 * H });
    // A later restart pages nothing held: the call that was cut short has ended.
    const c = harness({ dir: b.dir, state: structuredClone(b.w.state) });
    await c.pass();
    expect(c.incident("Api").status).toBe("held");
    expect(c.provider.calls).toHaveLength(0);
  });

  it("holds no longer than the maximum after the watcher first reads a control that says it starts in the future", async () => {
    const h = harness({ scenarios: [[PRESSED], [PRESSED]], config: { pauseMaxHours: 1, snoozeMaxHours: 2 } });
    const t0 = h.clock.t;
    h.fire([{ alertname: "Api" }]);
    await h.pass();
    const api = h.incident("Api");
    await writePause(h.dir, { v: 1, at: t0 + 10_000 * H, until: t0 + 10_000 * H });
    await writeSnoozes(h.dir, { [api.key]: { id: api.id, at: t0 + 10_000 * H, until: t0 + 10_000 * H } }, t0);
    h.fire([{ alertname: "Api" }, { alertname: "WakeDisk" }]);
    h.advance(15_000);
    // First read now, at t1: the pause counts from here, not from the time it names.
    const t1 = h.clock.t;
    await h.pass();
    expect(h.incident("WakeDisk")).toMatchObject({ status: "held", heldUntil: t1 + H });
    h.advance(H - 15_000);
    await h.pass();
    expect(h.incident("WakeDisk")).toMatchObject({ status: "held", heldUntil: t1 + H });
    h.advance(15_000);
    await h.pass();
    expect(h.incident("WakeDisk").status).toBe("acked");
    // The agent-confirm alert reaches its deadline under the snooze, also counted from t1.
    expect(h.incident("Api")).toMatchObject({ status: "held", heldUntil: t1 + 2 * H });
    h.advance(H - 15_000);
    await h.pass();
    expect(h.incident("Api").status).toBe("held");
    h.advance(15_000);
    await h.pass();
    expect(h.incident("Api").status).toBe("paged");
  });

  it("does not stretch a hold when the clock is set back: what was left of it still runs out", async () => {
    const h = harness({ scenarios: [[PRESSED]], config: { pauseMaxHours: 12 } });
    const t0 = h.clock.t;
    await writePause(h.dir, { v: 1, at: t0, until: t0 + 2 * H });
    h.fire([{ alertname: "WakeDisk" }]);
    await h.pass();
    expect(h.incident("WakeDisk")).toMatchObject({ status: "held", heldUntil: t0 + 2 * H });
    h.advance(30 * 60_000);
    await h.pass();
    // The clock goes back a day: an hour and a half of the pause was left, and that is what it keeps.
    h.clock.t = t0 - 24 * H;
    await h.pass();
    expect(h.incident("WakeDisk")).toMatchObject({ status: "held", heldUntil: h.clock.t + 90 * 60_000 });
    h.advance(90 * 60_000 - 15_000);
    await h.pass();
    expect(h.incident("WakeDisk").status).toBe("held");
    h.advance(15_000);
    await h.pass();
    expect(h.incident("WakeDisk")).toMatchObject({ status: "acked", by: "phone" });
  });

  it("lists one held that clears for the morning, and pages it if it fires again once the pause is over", async () => {
    const h = harness({ scenarios: [[PRESSED]] });
    await writePause(h.dir, { v: 1, at: h.clock.t, until: h.clock.t + H });
    h.fire([{ alertname: "WakeDisk" }]);
    await h.pass();
    const id = h.incident("WakeDisk").id;
    await h.clearAll();
    expect(h.incident("WakeDisk")).toMatchObject({ status: "listed", autoListed: true, by: "resolved", firing: false });
    expect(h.incident("WakeDisk").heldUntil).toBeUndefined();
    expect(h.lines).toContain(`incident ${id}: cleared while held; on the morning list`);
    expect(h.w.state.morning.map((m) => m.id)).toEqual([id]);
    expect(h.provider.calls).toHaveLength(0);
    await removePause(h.dir);
    h.fire([{ alertname: "WakeDisk" }]);
    h.advance(15_000);
    await h.pass();
    expect(h.incident("WakeDisk")).toMatchObject({ id, status: "acked" });
    expect(h.w.state.morning).toEqual([]);
  });

  it("holds a snoozed alert's page, refuses an agent's ack of it, and pages at once on the person's escalate", async () => {
    const h = harness({ scenarios: [[PRESSED]] });
    const t0 = h.clock.t;
    h.fire([{ alertname: "Api" }]);
    await h.pass();
    const inc = h.incident("Api");
    await writeSnoozes(h.dir, { [inc.key]: { id: inc.id, at: t0, until: t0 + 2 * H } }, t0);
    h.advance(10 * 60_000);
    await h.pass();
    expect(h.incident("Api")).toMatchObject({ status: "held", heldUntil: t0 + 2 * H });
    expect(h.lines).toContain(`incident ${inc.id}: held by a snooze until ${iso(t0 + 2 * H)}; it pages then if it still fires`);
    await h.decide({ action: "ack", id: inc.id, by: "agent" });
    h.advance(15_000);
    await h.pass();
    expect(h.lines).toContain(`decision ack ${inc.id} by agent: refused: an agent may only ack or demote an agent-confirm alert before a call starts`);
    await h.decide({ action: "escalate", id: inc.id, by: "person" });
    h.advance(15_000);
    await h.pass();
    expect(h.incident("Api")).toMatchObject({ status: "acked", by: "phone", escalated: true });
    expect(h.incident("Api").heldUntil).toBeUndefined();
  });

  it("lets the person ack or demote a held alert", async () => {
    const h = harness();
    await writePause(h.dir, { v: 1, at: h.clock.t, until: h.clock.t + H });
    h.fire([{ alertname: "Api" }, { alertname: "Db" }]);
    await h.pass();
    h.advance(10 * 60_000);
    await h.pass();
    await h.decide({ action: "ack", id: h.incident("Api").id, by: "person" });
    await h.decide({ action: "demote", id: h.incident("Db").id, by: "person" });
    h.advance(15_000);
    await h.pass();
    expect(h.incident("Api")).toMatchObject({ status: "acked", by: "person" });
    expect(h.incident("Db")).toMatchObject({ status: "demoted", by: "person" });
    expect(h.incident("Api").heldUntil).toBeUndefined();
    expect(h.incident("Db").heldUntil).toBeUndefined();
    await removePause(h.dir);
    h.advance(15_000);
    await h.pass();
    expect(h.provider.sms).toHaveLength(0);
  });

  it("holds each until the later of the pause and its snooze, and releases each at its own end", async () => {
    const h = harness({ scenarios: [[PRESSED], [PRESSED], [PRESSED]] });
    const t0 = h.clock.t;
    h.fire([{ alertname: "WakeA" }]);
    await h.pass();
    const a = h.incident("WakeA");
    await h.clearAll();
    h.advance(3 * 60_000);
    await writeSnoozes(h.dir, { [a.key]: { id: a.id, at: h.clock.t, until: h.clock.t + 2 * H } }, h.clock.t);
    await writePause(h.dir, { v: 1, at: h.clock.t, until: h.clock.t + H });
    const t1 = h.clock.t;
    h.fire([{ alertname: "WakeA" }, { alertname: "WakeB" }]);
    await h.pass();
    expect(h.incident("WakeA")).toMatchObject({ status: "held", heldUntil: t1 + 2 * H });
    expect(h.incident("WakeA").id).not.toBe(a.id);
    expect(h.incident("WakeB")).toMatchObject({ status: "held", heldUntil: t1 + H });
    h.advance(H);
    await h.pass();
    expect(h.incident("WakeB").status).toBe("acked");
    expect(h.incident("WakeA")).toMatchObject({ status: "held", heldUntil: t1 + 2 * H });
    // The snooze cut short, and a pause that outlasts it set: the pause holds it now.
    await writeSnoozes(h.dir, { [a.key]: { id: a.id, at: t1, until: h.clock.t + 10_000 } }, h.clock.t);
    const t2 = h.clock.t;
    await writePause(h.dir, { v: 1, at: t2, until: t2 + 2 * H });
    h.advance(15_000);
    await h.pass();
    expect(h.incident("WakeA").heldUntil).toBe(t2 + 2 * H);
    await removePause(h.dir);
    h.advance(15_000);
    await h.pass();
    expect(h.incident("WakeA").status).toBe("acked");
    expect(h.provider.calls).toHaveLength(3);
    expect(t1).toBeGreaterThan(t0);
  });

  it("never snoozes a source's down alert, and says once that a control file is unreadable", async () => {
    const h = harness({ scenarios: [[PRESSED]], config: { sources: [{ type: "prometheus", name: "prom", url: PROM, intervalSeconds: 15, downAfter: 2, downClass: "wake" }] } });
    await writeSnoozes(h.dir, { "source-down:prom": { id: "0123456789", at: h.clock.t, until: h.clock.t + H } }, h.clock.t);
    writeFileSync(pausePath(h.dir), "not json");
    h.failProm(500);
    await h.pass();
    h.advance(15_000);
    await h.pass();
    expect(h.incident(SOURCE_DOWN)).toMatchObject({ status: "acked" });
    expect(h.lines.filter((l) => l === `${pausePath(h.dir)} does not parse; ignored`)).toHaveLength(1);
  });
});

describe("Watcher: an alert that resolves while it is paged", () => {
  const RINGING: Step = { status: "ringing" };
  const classes = { wake: { channel: "call" }, "agent-confirm": { channel: "call" }, morning: { channel: "session" } };

  it("stops the calls, lists it once, and never phones again for it (regression: 2026-12-15, resolved PostgresFatal kept re-paging)", async () => {
    // The person answered and the call is up, unacknowledged, as on 2026-12-15.
    const UP: Step = { status: "in-progress", answeredBy: "human" };
    const h = harness({ noSession: true, scenarios: [[UP], [UP], [UP]], config: { classes, phone: { call: { attempts: 3, finalSms: true } } } });
    h.fire([{ alertname: "PostgresFatal", summary: "FATAL in the cell" }]);
    const read = h.provider.readCall.bind(h.provider);
    let reads = 0;
    h.provider.readCall = async () => {
      // While the first call rings, the alert stops firing and the source reads it gone for RESOLVE_MS.
      if (++reads === 1) {
        h.fire([]);
        for (const ms of [15_000, 15_000, RESOLVE_MS]) {
          h.advance(ms);
          await h.w.tick();
        }
      }
      return await read();
    };
    await h.pass();
    const inc = h.incident("PostgresFatal");
    expect(h.lines).toContain(`incident ${inc.id}: resolved while paging; its calls stop`);
    expect(h.lines).toContain(`attempt 1: acknowledged elsewhere; ending call CA1`);
    expect(h.provider.calls).toHaveLength(1);
    expect(h.provider.ended).toEqual([{ id: "CA1", status: "in-progress" }]);
    // No final text either: a resolved alert is not "not acknowledged".
    expect(h.provider.sms).toHaveLength(0);
    expect(inc).toMatchObject({ status: "listed", by: "resolved", firing: false, autoListed: true });
    expect(h.w.state.morning.filter((m) => m.id === inc.id)).toHaveLength(1);
    expect(h.w.state.lastPage?.outcome).toBe("stopped");
    // Later passes, well past every redial: nothing more.
    for (let n = 0; n < 20; n++) {
      h.advance(60_000);
      await h.pass();
    }
    expect(h.provider.calls).toHaveLength(1);
    expect(h.provider.sms).toHaveLength(0);
    expect(h.w.state.morning.filter((m) => m.id === inc.id)).toHaveLength(1);
    expect(h.lines.filter((l) => l.includes("resolved while paging"))).toHaveLength(1);
  });

  it("pages again when it fires again within the re-arm time", async () => {
    const h = harness({ noSession: true, scenarios: [[RINGING], [PRESSED]], config: { classes, phone: { call: { attempts: 3, finalSms: false } } } });
    h.fire([{ alertname: "WakeDb" }]);
    const read = h.provider.readCall.bind(h.provider);
    let reads = 0;
    h.provider.readCall = async () => {
      if (++reads === 1) {
        h.fire([]);
        for (const ms of [15_000, 15_000, RESOLVE_MS]) {
          h.advance(ms);
          await h.w.tick();
        }
      }
      return await read();
    };
    await h.pass();
    expect(h.incident("WakeDb")).toMatchObject({ status: "listed", by: "resolved" });
    h.fire([{ alertname: "WakeDb" }]);
    h.advance(15_000);
    await h.pass();
    expect(h.provider.calls).toHaveLength(2);
    expect(h.incident("WakeDb")).toMatchObject({ status: "acked", by: "phone", firing: true });
    expect(h.incident("WakeDb").autoListed).toBeUndefined();
  });

  it("pages an escalated incident again by the wake channel, not the session, when it fires again within the re-arm time", async () => {
    const sessionFirst = { wake: { channel: "call" }, "agent-confirm": { channel: "session" }, morning: { channel: "session" } };
    const first = harness({ receipts: ["turn"], config: { classes: sessionFirst } });
    first.fire([{ alertname: "Api" }]);
    await first.pass();
    const inc = first.incident("Api");
    // The person escalated it, and it cleared while that page was under way.
    const state = structuredClone(first.w.state);
    state.incidents[inc.key] = { ...state.incidents[inc.key]!, status: "paging", escalated: true, firing: false, clearedAt: inc.lastSeen };
    const h = harness({ dir: first.dir, state, scenarios: [[PRESSED]], config: { classes: sessionFirst } });
    expect(h.incident("Api")).toMatchObject({ status: "listed", by: "resolved", escalated: true });
    h.fire([{ alertname: "Api" }]);
    const drops = h.drops.length;
    await h.pass();
    expect(h.provider.calls.map((c) => c.summary)).toEqual(["Api."]);
    expect(h.drops.slice(drops).filter((d) => JSON.stringify(d).includes("Api"))).toHaveLength(0);
    expect(h.incident("Api")).toMatchObject({ status: "acked", by: "phone", escalated: true });
  });

  it("pages an agent-confirm incident again on its own channel, with no second session turn, when it fires again within the re-arm time", async () => {
    const first = harness({ receipts: ["turn"], config: { classes } });
    first.fire([{ alertname: "Api" }]);
    await first.pass();
    const inc = first.incident("Api");
    // The session had its turn and the deadline passed: it was being paged when it cleared.
    const state = structuredClone(first.w.state);
    state.incidents[inc.key] = { ...state.incidents[inc.key]!, status: "paging", firing: false, clearedAt: inc.lastSeen };
    const h = harness({ dir: first.dir, state, scenarios: [[PRESSED]], config: { classes } });
    h.fire([{ alertname: "Api" }]);
    const drops = h.drops.length;
    await h.pass();
    expect(h.lines).toContain(`incident ${inc.id}: fires again within its re-arm time after it cleared while paging; paging again`);
    expect(h.provider.calls.map((c) => c.summary)).toEqual(["Api."]);
    expect(h.drops.slice(drops).filter((d) => JSON.stringify(d).includes("Api"))).toHaveLength(0);
    expect(h.incident("Api")).toMatchObject({ status: "acked", by: "phone" });
  });

  it("holds such a re-fire under a pause, as any page not yet started, and pages it when the pause ends", async () => {
    const first = harness({ receipts: ["turn"], config: { classes } });
    first.fire([{ alertname: "Api" }]);
    await first.pass();
    const inc = first.incident("Api");
    const state = structuredClone(first.w.state);
    state.incidents[inc.key] = { ...state.incidents[inc.key]!, status: "paging", escalated: true, firing: false, clearedAt: inc.lastSeen };
    const h = harness({ dir: first.dir, state, scenarios: [[PRESSED]], config: { classes } });
    await writePause(h.dir, { v: 1, at: h.clock.t, until: h.clock.t + 3_600_000 });
    h.fire([{ alertname: "Api" }]);
    await h.pass();
    expect(h.incident("Api")).toMatchObject({ status: "held", heldUntil: h.clock.t + 3_600_000 });
    expect(h.provider.calls).toHaveLength(0);
    await removePause(h.dir);
    h.advance(15_000);
    await h.pass();
    expect(h.provider.calls.map((c) => c.summary)).toEqual(["Api."]);
    expect(h.incident("Api")).toMatchObject({ status: "acked", by: "phone", escalated: true });
  });

  it("keeps an escalated incident on the wake channel when it clears while held and fires again, never back to the session", async () => {
    const sessionFirst = { wake: { channel: "call" }, "agent-confirm": { channel: "session" }, morning: { channel: "session" } };
    const first = harness({ receipts: ["turn"], config: { classes: sessionFirst } });
    first.fire([{ alertname: "Api" }]);
    await first.pass();
    const inc = first.incident("Api");
    const state = structuredClone(first.w.state);
    state.incidents[inc.key] = { ...state.incidents[inc.key]!, status: "paging", escalated: true, firing: false, clearedAt: inc.lastSeen };
    const h = harness({ dir: first.dir, state, scenarios: [[PRESSED]], config: { classes: sessionFirst } });
    await writePause(h.dir, { v: 1, at: h.clock.t, until: h.clock.t + 3_600_000 });
    h.fire([{ alertname: "Api" }]);
    await h.pass();
    expect(h.incident("Api").status).toBe("held");
    await h.clearAll();
    expect(h.incident("Api")).toMatchObject({ status: "listed", by: "resolved", autoListed: true, escalated: true });
    await removePause(h.dir);
    h.fire([{ alertname: "Api" }]);
    const drops = h.drops.length;
    h.advance(15_000);
    await h.pass();
    expect(h.provider.calls.map((c) => c.summary)).toEqual(["Api."]);
    expect(h.drops.slice(drops).filter((d) => JSON.stringify(d).includes("Api"))).toHaveLength(0);
    expect(h.incident("Api")).toMatchObject({ status: "acked", by: "phone", escalated: true });
  });

  it("pages an escalated morning alert again by the wake channel when it fires again within the re-arm time", async () => {
    const first = harness({ config: { classes } });
    first.fire([{ alertname: "DiskWarn", severity: "warning" }]);
    await first.pass();
    const inc = first.incident("DiskWarn");
    expect(inc.status).toBe("listed");
    // The person escalated it from the morning list, and it cleared while that page was under way.
    const state = structuredClone(first.w.state);
    state.incidents[inc.key] = { ...state.incidents[inc.key]!, status: "paging", escalated: true, firing: false, clearedAt: inc.lastSeen };
    const h = harness({ dir: first.dir, state, scenarios: [[PRESSED]], config: { classes } });
    h.fire([{ alertname: "DiskWarn", severity: "warning" }]);
    await h.pass();
    expect(h.provider.calls.map((c) => c.summary)).toEqual(["DiskWarn."]);
    expect(h.incident("DiskWarn")).toMatchObject({ status: "acked", by: "phone", escalated: true });
  });

  it("is listed, not paged, when a restart finds it paging but no longer firing", async () => {
    const first = harness({ noSession: true, config: { classes } });
    first.fire([{ alertname: "PostgresFatal" }]);
    await first.w.tick();
    const fresh = structuredClone(first.w.state);
    const inc = Object.values(fresh.incidents)[0]!;
    // The last run stopped mid-page, and the alert had cleared by then.
    fresh.incidents[inc.key] = { ...inc, status: "paging", firing: false, clearedAt: first.clock.t };
    const h = harness({ dir: first.dir, state: fresh, noSession: true, config: { classes } });
    expect(h.lines).toContain(`incident ${inc.id}: was paging when the watcher last stopped, and has cleared since; listed, not paged`);
    await h.pass();
    expect(h.provider.calls).toHaveLength(0);
    expect(h.incident("PostgresFatal")).toMatchObject({ status: "listed", by: "resolved" });
    expect(h.w.state.morning.filter((m) => m.id === inc.id)).toHaveLength(1);
  });
});

describe("Watcher: saves", () => {
  it("writes one save at a time, of the state as it is when its turn comes, and goes on after one that failed", async () => {
    // A page's call reads run beside the pass that started them (tests run passes from them), so
    // saves can overlap: on Windows the second rename over state.json failed while the first ran.
    const h = harness({ noSession: true });
    const deps = (h.w as unknown as { d: { stateDir: string } }).d;
    const good = deps.stateDir;
    const saves: Array<Promise<void>> = [];
    for (let n = 1; n <= 5; n++) {
      h.w.state.heartbeat = n;
      saves.push(h.w.save());
    }
    await Promise.all(saves);
    expect((await readState(good)).state.heartbeat).toBe(5);
    // A save that fails (its directory is a file) rejects, and the one queued behind it still runs.
    let reads = 0;
    Object.defineProperty(deps, "stateDir", { get: () => (++reads === 1 ? join(good, "state.json") : good) });
    const failed = h.w.save();
    h.w.state.heartbeat = 6;
    const next = h.w.save();
    await expect(failed).rejects.toThrow();
    await next;
    expect(reads).toBe(2);
    expect((await readState(good)).state.heartbeat).toBe(6);
  });
});

describe("Watcher: check-ins", () => {
  const MIN = 60_000;
  const config = { session: { to: "oncall@laptop" }, quietHours: { timezone: "UTC", start: "09:00", end: "10:00" }, checkin: { dayMinutes: 15, nightMinutes: 5, immediateAt: "critical" } };
  /** A watcher from 08:00 UTC whose session holds `items`; `outcomes`: what the session recorded, by drop id. */
  function checkins(o: Parameters<typeof harness>[0] = {}) {
    const inbox: { session: string; items: Arrival[]; held: number; why?: string } = { session: "s1", items: [], held: 0 };
    const outcomes = new Map<string, "turn" | "quiet" | "busy">();
    const settled: string[] = [];
    let looks = 0;
    const h = harness({
      checkins: {
        arrivals: async () => (looks++, inbox.why ?? { session: inbox.session, items: [...inbox.items], held: inbox.held, ids: inbox.items.map((i) => i.id), whole: true }),
        settle: async (id) => (settled.push(id), outcomes.get(id)),
      },
      ...o,
      config: { ...config, ...o.config },
    });
    let count = 0;
    const arrive = (level?: Arrival["level"], group: Arrival["group"] = "ci"): void => void inbox.items.push({ id: `i${++count}`, group, ...(level === undefined ? {} : { level }) });
    /** Passes every minute for `n` minutes; the minutes past 08:00 at which a check-in went out. */
    const minutes = async (n: number): Promise<number[]> => {
      const out: number[] = [];
      for (let i = 0; i < n; i++) {
        h.advance(MIN);
        const before = h.drops.length;
        await h.pass();
        if (h.drops.length > before) out.push((h.clock.t - 1_800_000_000_000) / MIN);
      }
      return out;
    };
    return { ...h, inbox, arrive, minutes, outcomes, settled, looks: () => looks };
  }

  it("go out at the day's and the night's marks while something new came, with counts and no text", async () => {
    const h = checkins({ config: { checkin: { dayMinutes: 15, nightMinutes: 5 } } });
    await h.pass();
    expect(h.drops).toEqual([]);
    const went: number[] = [];
    for (let i = 0; i < 80; i++) {
      h.arrive();
      went.push(...(await h.minutes(1)));
    }
    expect(went).toEqual([15, 30, 45, 60, 65, 70, 75, 80]);
    expect(h.drops[0]).toEqual({ event: "checkin", entries: [], more: 0, config: "/c/nw.json", checkin: { policy: checkinPolicy(h.config.checkin!, h.config.quietHours!), sid: "s1", ci: 15, failed: 0, alerts: 0, other: 0, held: 0 } });
    expect(h.drops[1]).toMatchObject({ checkin: { ci: 15 } });
    expect(h.lines).toContain("check-in: 15 new item(s) (receipt turn)");
    expect((await readState(h.dir)).state.checkin).toMatchObject({ session: "s1", announced: h.inbox.items.map((i) => i.id) });
  });

  it("start no turn when nothing is new, and read the session only when a mark is due", async () => {
    const h = checkins({ config: { checkin: {} } });
    await h.pass();
    expect(await h.minutes(40)).toEqual([]);
    expect(h.looks()).toBe(2);
    expect(h.w.state.checkin?.last?.outcome).toBe("nothing new");
    h.arrive();
    expect(await h.minutes(10)).toEqual([45]);
    expect(await h.minutes(15)).toEqual([]);
    const all = checkins({ config: { checkin: { wakeWhenEmpty: true } } });
    await all.pass();
    expect(await all.minutes(30)).toEqual([15, 30]);
  });

  it("come at the next pass for a critical item, at most once in ten minutes", async () => {
    const h = checkins();
    await h.pass();
    h.arrive("warning", "alert");
    expect(await h.minutes(1)).toEqual([]);
    h.arrive("critical", "alert");
    expect(await h.minutes(1)).toEqual([2]);
    expect(h.drops[0]).toMatchObject({ checkin: { alerts: 2 } });
    h.arrive("critical");
    expect(await h.minutes(12)).toEqual([12]);
    h.arrive("critical");
    expect(await h.minutes(3)).toEqual([15]);
  });

  it("wait for a session, once in the log, and give the next one a single check-in", async () => {
    const h = checkins();
    await h.pass();
    h.arrive();
    h.inbox.why = "no session runs as oncall@laptop";
    expect(await h.minutes(40)).toEqual([]);
    expect(h.lines.filter((l) => l.startsWith("check-in: "))).toEqual(["check-in: no session runs as oncall@laptop; waiting"]);
    delete h.inbox.why;
    h.inbox.session = "s2";
    expect(await h.minutes(10)).toEqual([41, 45].slice(0, 1));
    expect(h.w.state.checkin).toMatchObject({ session: "s2", announced: ["i1"] });
  });

  it("are tried again when the session does not take one or it cannot be written, and count again when it waits quietly", async () => {
    const receipts: Array<Receipt | Error> = ["none", new Error("ENOSPC"), "quiet", "turn"];
    const h = checkins({ config: { checkin: {} }, deliverFn: () => { const r = receipts.shift()!; return r instanceof Error ? Promise.reject(r) : Promise.resolve(r); } });
    await h.pass();
    h.arrive();
    expect(await h.minutes(30)).toEqual([15, 16, 17, 30]);
    expect(h.lines.filter((l) => l.startsWith("check-in: "))).toEqual([
      "check-in: the session did not take it; waiting",
      "check-in: it could not be made (ENOSPC); waiting",
      "check-in: waits in the inbox: the session's limit of check-ins was reached (receipt quiet)",
      "check-in: 1 new item(s) (receipt turn)",
    ]);
  });

  it("start no second turn when the receipt of the first was lost, in this run or after a crash", async () => {
    for (const crash of [false, true]) {
      const ids: string[] = [];
      let h = checkins({ config: { checkin: { wakeWhenEmpty: true } }, deliverFn: (_d, id) => (ids.push(id!), Promise.resolve("none")) });
      await h.pass();
      // The session took it at 08:15 and wrote down so; its receipt came too late for the watcher.
      expect(await h.minutes(15)).toEqual([15]);
      const written = (await readState(h.dir)).state;
      expect(written.checkin?.pending?.id).toBe(ids[0]);
      if (crash) {
        const { clock } = h;
        h = checkins({ config: { checkin: { wakeWhenEmpty: true } }, dir: h.dir, state: written, deliverFn: (_d, id) => (ids.push(id!), Promise.resolve("turn")) });
        h.clock.t = clock.t;
      }
      h.outcomes.set(ids[0]!, "busy");
      expect(await h.minutes(1)).toEqual([]);
      h.outcomes.set(ids[0]!, "turn");
      expect(await h.minutes(10)).toEqual([]);
      expect(h.settled).toEqual([ids[0], ids[0]]);
      expect(h.w.state.checkin).toEqual({ mark: 1_800_000_000_000 + 15 * MIN, session: "s1", announced: [], last: { at: 1_800_000_000_000 + 15 * MIN, outcome: "0 new item(s)" } });
      expect(h.lines).toContain("check-in: 0 new item(s) (receipt turn)");
      expect(ids).toHaveLength(1);
    }
  });

  it("are not brought forward again for an item whose check-in was taken without its receipt", async () => {
    const ids: string[] = [];
    const h = checkins({ deliverFn: (_d, id) => (ids.push(id!), Promise.resolve("none")) });
    await h.pass();
    h.arrive("critical");
    expect(await h.minutes(1)).toEqual([1]);
    h.outcomes.set(ids[0]!, "turn");
    expect(await h.minutes(13)).toEqual([]);
    expect(h.w.state.checkin).toMatchObject({ announced: ["i1"], forwardAt: 1_800_000_000_000 + MIN });
  });

  it("are held by the pause, and one is made after it", async () => {
    const h = checkins();
    await h.pass();
    h.arrive("critical");
    await writePause(h.dir, { v: 1, at: h.clock.t, until: h.clock.t + 20 * MIN });
    expect(await h.minutes(25)).toEqual([20]);
  });

  it("run one at a time, and never without a way to read the session", async () => {
    const later = deferred();
    const h = checkins({ deliverFn: () => later.promise });
    await h.pass();
    h.arrive("critical");
    h.advance(MIN);
    await h.w.tick();
    await until(() => h.drops.length === 1);
    h.advance(MIN);
    await h.w.tick();
    later.resolve("turn");
    await h.w.idle();
    expect([h.drops.length, h.looks()]).toEqual([1, 2]);
    const none = harness({ config: { ...config } });
    await none.pass();
    expect(none.w.state.checkin).toBeUndefined();
  });
});
