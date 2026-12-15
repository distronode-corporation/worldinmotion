// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// The Night Watch panel's reading of `wim night-watch status --json` and of the config, the
// decisions it offers (none for a wake), the settings editor's edits, and the background runner.

import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_HOLD_MAX_HOURS,
  HOLD_LENGTHS,
  holdLengths,
  snoozable,
  snoozedUntil,
  configObject,
  current,
  decisionsFor,
  DEFAULT_TICK_SECONDS,
  history,
  isOpen,
  openOf,
  parseConfig,
  parseState,
  repeatsKey,
  setChannel,
  setFinalSms,
  setQuietHours,
  sourceRows,
  watcher,
  type NwIncident,
  type NwState,
} from "../src/nightwatch/model.ts";
import { lastLine, MAX_OUTPUT, systemStopperDeps, treeStopper, type Stopper, type StopperDeps, MAX_SECRET_SOURCES, PREFLIGHT_MARGIN_MS, PREFLIGHT_REQUESTS, PREFLIGHT_SECRETS, preflightTimeoutMs, PROVIDER_REQUEST_MS, RUN_TIMEOUT_MS, runCapture, SECRET_READ_MS } from "../src/nightwatch/run.ts";
import type { SpawnFn } from "../src/process.ts";
import { hasDuplicateKeys } from "@worldinmotion/protocol";
import { NOW as T, rawIncident, stateText } from "./helpers.ts";

const inc = (over: Partial<NwIncident> = {}): NwIncident => ({ id: "0123456789", key: "k", class: "agent-confirm", status: "confirming", name: "A", source: "prom", severity: "", summary: "", firing: false, firstSeen: 0, lastSeen: 0, ...over });

describe("reading the state", () => {
  it("reads incidents, sources, the morning list, the ignored count and the last page", () => {
    const s = parseState(
      stateText({
        incidents: { a: rawIncident("aaaaaaaaaa", { deadline: T + 600_000, by: "phone" }), b: rawIncident("bbbbbbbbbb", { class: "wake", status: "paging" }) },
        sources: { prom: { failures: 0, firing: 2, lastOk: T }, status: { failures: 3, firing: 0, lastError: "HTTP 500" } },
        morning: [{}, {}],
        ignored: 7,
        lastPage: { at: T - 1000, outcome: "acknowledged" },
      }),
    )!;
    expect(s.heartbeat).toBe(T);
    expect(s.incidents.map((i) => [i.id, i.class, i.status, i.deadline, i.by])).toEqual([
      ["aaaaaaaaaa", "agent-confirm", "confirming", T + 600_000, "phone"],
      ["bbbbbbbbbb", "wake", "paging", undefined, undefined],
    ]);
    expect(s.sources).toEqual([
      { name: "prom", failures: 0, firing: 2 },
      { name: "status", failures: 3, firing: 0, lastError: "HTTP 500" },
    ]);
    expect([s.morning, s.ignored, s.lastPage]).toEqual([2, 7, { at: T - 1000, outcome: "acknowledged" }]);
  });

  it("is lenient inside a state it recognizes, dropping only what it cannot read", () => {
    const s = parseState(
      JSON.stringify({
        v: 1,
        heartbeat: 0,
        incidents: {
          a: rawIncident("aaaaaaaaaa", { name: 5, source: null, firstSeen: "x", lastSeen: undefined }),
          b: { id: "b", class: "other", status: "open" },
          c: null,
          d: rawIncident("dddddddddd", { status: 3 }),
          // No id, or one that is not a string: nothing to name the incident by, so it is dropped.
          e: rawIncident("eeeeeeeeee", { id: undefined }),
          f: rawIncident("ffffffffff", { id: 7 }),
        },
        sources: { ok: { failures: 0, firing: 0 }, bad: { failures: "x", firing: 0 }, half: { failures: 0, firing: "x" }, worse: null },
        morning: "not a list",
        ignored: "x",
        lastPage: { at: "x", outcome: "acknowledged" },
      }),
    )!;
    expect(s.incidents).toEqual([{ id: "aaaaaaaaaa", key: "kaaaaaaaaaa", class: "agent-confirm", status: "confirming", name: "", source: "", severity: "critical", summary: "summary aaaaaaaaaa", firing: true, firstSeen: 0, lastSeen: 0 }]);
    expect(s.sources).toEqual([{ name: "ok", failures: 0, firing: 0 }]);
    expect([s.morning, s.ignored, s.lastPage]).toEqual([0, 0, undefined]);
  });

  it("reads the pause, the snoozes and when a held incident pages (#317, #318), dropping what it cannot read", () => {
    const s = parseState(
      stateText({
        incidents: { a: rawIncident("aaaaaaaaaa", { status: "held", heldUntil: T + 60_000 }), b: rawIncident("bbbbbbbbbb", { heldUntil: "x", key: 3 }) },
        paused: T + 3_600_000,
        snoozes: [{ key: "kaaaaaaaaaa", id: "aaaaaaaaaa", until: T + 7_200_000 }, { key: 1, id: "x", until: 1 }, { key: "k", id: 2, until: 1 }, { key: "k", id: "x", until: "x" }, null],
      }),
    )!;
    expect(s.incidents.map((i) => [i.key, i.status, i.heldUntil])).toEqual([
      ["kaaaaaaaaaa", "held", T + 60_000],
      ["", "confirming", undefined],
    ]);
    expect(s.paused).toBe(T + 3_600_000);
    expect(s.snoozes).toEqual([{ key: "kaaaaaaaaaa", id: "aaaaaaaaaa", until: T + 7_200_000 }]);
    expect(parseState(stateText({ paused: "x", snoozes: {} }))).toMatchObject({ snoozes: [] });
    expect(parseState(stateText())).not.toHaveProperty("paused");
  });

  it("reads why the CLI found the state empty, when it says (#320)", () => {
    expect(parseState(stateText({ problem: "/s/state.json does not parse" }))!.problem).toBe("/s/state.json does not parse");
    expect(parseState(stateText({ problem: 3 }))).not.toHaveProperty("problem");
    expect(parseState(stateText())).not.toHaveProperty("problem");
  });

  it("refuses what is not a state", () => {
    expect(parseState(stateText({ lastPage: { at: T, outcome: 3 } }))!.lastPage).toBeUndefined();
    expect(parseState(stateText({ lastPage: null }))!.lastPage).toBeUndefined();
    for (const text of ["", "not json", "null", "[]", "{}", stateText({ v: 2 }), stateText({ heartbeat: "x" }), stateText({ incidents: [] }), stateText({ sources: null })]) expect(parseState(text), text).toBeUndefined();
  });
});

describe("reading the config", () => {
  it("reads the pass interval, the source names and the session", () => {
    expect(parseConfig(JSON.stringify({ tickSeconds: 10, sources: [{ name: "prom" }, { type: "x" }, null], session: { to: "oncall@laptop" } }))).toEqual({ tickSeconds: 10, sources: ["prom"], secretSources: [], session: "oncall@laptop" });
    expect(parseConfig(JSON.stringify({ sources: "x", secrets: "x", session: { to: 1 } }))).toEqual({ tickSeconds: DEFAULT_TICK_SECONDS, sources: [], secretSources: [] });
    expect(parseConfig(JSON.stringify({ session: null }))).toEqual({ tickSeconds: DEFAULT_TICK_SECONDS, sources: [], secretSources: [] });
  });

  it("reads each source's required alert and the pause and snooze maxima, each only when set", () => {
    const text = JSON.stringify({ sources: [{ name: "prom", requireAlert: "Watchdog" }, { name: "am" }, { name: "x", requireAlert: 3 }, { requireAlert: "Lost" }], pauseMaxHours: 2, snoozeMaxHours: 4 });
    expect(parseConfig(text)).toEqual({ tickSeconds: DEFAULT_TICK_SECONDS, sources: ["prom", "am", "x"], secretSources: [], required: { prom: "Watchdog" }, pauseMaxHours: 2, snoozeMaxHours: 4 });
    expect(parseConfig(JSON.stringify({ pauseMaxHours: "2", snoozeMaxHours: null }))).toEqual({ tickSeconds: DEFAULT_TICK_SECONDS, sources: [], secretSources: [] });
  });

  it("reads each secret source's kind in order, an unknown one as \"\"", () => {
    expect(parseConfig(JSON.stringify({ secrets: [{ source: "env" }, { source: "gsm", project: "p" }, null, { source: 3 }, { source: "keychain" }] }))!.secretSources).toEqual(["env", "gsm", "", "", "keychain"]);
  });

  it("refuses what is not a JSON object", () => {
    for (const text of ["", "{", "[]", "3"]) expect(parseConfig(text)).toBeUndefined();
  });
});

describe("the status view's reading", () => {
  const state = (over: Partial<NwState> = {}): NwState => ({ heartbeat: T, sources: [], incidents: [], morning: 0, ignored: 0, snoozes: [], ...over });
  const config = { tickSeconds: 5, sources: ["prom", "am"], secretSources: [] };

  it("calls the watcher stopped by the same rule as status: three passes and a minute", () => {
    expect(watcher(state({ heartbeat: 0 }), config, T)).toBeUndefined();
    expect(watcher(state(), config, T + 75_000)).toEqual({ age: 75, stale: false });
    expect(watcher(state(), config, T + 76_000)).toEqual({ age: 76, stale: true });
    // A clock behind the heartbeat reads as a pass just now.
    expect(watcher(state(), config, T - 5000)).toEqual({ age: 0, stale: false });
  });

  it("lists each configured source, then any only the state still holds", () => {
    const rows = sourceRows(state({ sources: [{ name: "am", failures: 1, firing: 0 }, { name: "old", failures: 0, firing: 0 }] }), config);
    expect(rows.map((r) => [r.name, r.state?.failures])).toEqual([
      ["prom", undefined],
      ["am", 1],
      ["old", 0],
    ]);
  });

  it("counts an incident open while it fires or waits on a decision, a receipt or a page", () => {
    expect(["confirming", "waiting", "held", "paging"].map((status) => isOpen(inc({ status })))).toEqual([true, true, true, true]);
    expect(isOpen(inc({ status: "acked" }))).toBe(false);
    expect(isOpen(inc({ status: "acked", firing: true }))).toBe(true);
    const s = state({ incidents: [inc({ id: "1", lastSeen: 1 }), inc({ id: "2", lastSeen: 2 }), inc({ id: "3", class: "wake", status: "paging" }), inc({ id: "4", status: "acked", lastSeen: 1 }), inc({ id: "5", status: "demoted", lastSeen: 2 })] });
    expect(openOf(s, "agent-confirm").map((i) => i.id)).toEqual(["2", "1"]);
    expect(openOf(s, "wake").map((i) => i.id)).toEqual(["3"]);
    expect(openOf(s, "morning")).toEqual([]);
    expect(history(s).map((i) => i.id)).toEqual(["5", "4"]);
  });

  it("offers no decision for a wake, whatever its state, and ack, demote or escalate only for an open agent-confirm one", () => {
    for (const status of ["open", "paging", "paged", "acked"]) for (const firing of [true, false]) expect(decisionsFor(inc({ class: "wake", status, firing }))).toEqual([]);
    expect(decisionsFor(inc({ class: "morning", firing: true }))).toEqual([]);
    expect(decisionsFor(inc({ status: "acked" }))).toEqual([]);
    expect(decisionsFor(inc())).toEqual(["ack", "demote", "escalate"]);
    expect(decisionsFor(inc({ status: "waiting" }))).toEqual(["ack", "demote", "escalate"]);
  });

  it("drops Demote once a call has started, as the watcher refuses it then", () => {
    for (const firing of [true, false]) expect(decisionsFor(inc({ status: "paging", firing }))).toEqual(["ack", "escalate"]);
    // Paged and still firing is open; paged and no longer firing is closed, with nothing to offer.
    expect(decisionsFor(inc({ status: "paged", firing: true }))).toEqual(["ack", "escalate"]);
    expect(decisionsFor(inc({ status: "paged", firing: false }))).toEqual([]);
  });

  it("offers Escalate alone for one the watcher closed that still fires: an ack or demote would only be logged as done", () => {
    for (const status of ["acked", "demoted", "listed", "ignored"]) {
      expect(decisionsFor(inc({ status, firing: true })), status).toEqual(["escalate"]);
      // Still counted open, as status counts it.
      expect(isOpen(inc({ status, firing: true }))).toBe(true);
    }
    expect(decisionsFor(inc({ status: "confirming", firing: true }))).toEqual(["ack", "demote", "escalate"]);
  });
});

describe("the settings editor's edits", () => {
  it("sets and removes quiet hours", () => {
    const obj = configObject('{"v":1}');
    setQuietHours(obj, { timezone: "America/Toronto", start: "22:00", end: "07:00" });
    expect(current(obj).quiet).toBe("22:00 to 07:00 America/Toronto");
    setQuietHours(obj, undefined);
    expect(obj).toEqual({ v: 1 });
    expect(current(obj).quiet).toBe("none");
  });

  it("sets a class's channels, adding what the config lacked and keeping the rest", () => {
    const obj = configObject(JSON.stringify({ classes: { wake: { channel: "both", rearmMinutes: 2 } } }));
    setChannel(obj, "agent-confirm", "sms", "call");
    setChannel(obj, "wake", "call", undefined);
    expect(obj["classes"]).toEqual({ wake: { channel: "call", rearmMinutes: 2 }, "agent-confirm": { channel: "sms", quietChannel: "call" } });
    expect(current(obj).channels).toEqual({ wake: "call", "agent-confirm": "sms, call in quiet hours" });
    expect(current(configObject('{"classes":{"wake":{}}}')).channels.wake).toBe("not set");
    expect(current(configObject('{"classes":[]}')).channels.wake).toBe("not set");
  });

  it("turns the final SMS on and off; on unless the config says false, as the CLI's default", () => {
    const obj = configObject('{"phone":{"provider":"twilio"}}');
    expect(current(obj).finalSms).toBe(true);
    setFinalSms(obj, false);
    expect(obj).toEqual({ phone: { provider: "twilio", call: { finalSms: false } } });
    expect(current(obj).finalSms).toBe(false);
    expect(current(configObject('{"phone":{"call":null}}')).finalSms).toBe(true);
  });

  it("refuses a config that is not an object", () => {
    expect(() => configObject("[]")).toThrow("not a JSON object");
    expect(() => configObject("{")).toThrow(SyntaxError);
  });

  it("refuses a config that repeats a key, which JSON.parse would quietly read as the last one", () => {
    expect(() => configObject('{"session":{"to":"a@x"},"session":{"to":"b@x"}}')).toThrow("the config has a key twice");
    expect(() => configObject('{"phone":{"call":{"finalSms":true,"finalSms":false}}}')).toThrow("the config has a key twice");
    expect(configObject('{"a":{"x":1},"b":{"x":1}}')).toEqual({ a: { x: 1 }, b: { x: 1 } });
  });

  it("finds a repeated key as the protocol's hasDuplicateKeys does, escapes and nesting included", () => {
    const texts = [
      "{}",
      "[]",
      '"a"',
      '{"a":1,"b":2}',
      '{"a":1,"a":2}',
      '{"a":1,"\\u0061":2}',
      '{"a\\"b":1,"a\\"b":2}',
      '{"a":"a","b":"a"}',
      '{"a":[{"x":1},{"x":1}]}',
      '{"a":[{"x":1,"x":2}]}',
      '{"a":{"b":1},"c":{"b":1}}',
      '{"a":{"b":1},"a":{"b":1}}',
      '[{"k":1},{"k":2}]',
      '[{"k":1,"k":2}]',
      '{"s":"{\\"k\\":1,\\"k\\":2}"}',
      '{"a":["a","a"],"b":1}',
      '{ "a" : 1 , "b" : { "a" : 2 } , "a" : 3 }',
    ];
    for (const t of texts) expect(repeatsKey(t), t).toBe(hasDuplicateKeys(t));
    expect(texts.filter((t) => repeatsKey(t)).length).toBe(7);
  });
});

/** A child process stand-in for the runner. */
class FakeChild extends EventEmitter {
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  ended = false;
  readonly stdin = Object.assign(new EventEmitter(), { write: () => true, end: () => void (this.ended = true) });
  killed: (string | undefined)[] = [];
  /** Whether SIGTERM ends it; a hung one ends at SIGKILL only, or never. */
  ends: "term" | "kill" | "never" = "term";
  kill(signal?: string): boolean {
    this.killed.push(signal);
    if (this.ends === "term" || (this.ends === "kill" && signal === "SIGKILL")) setImmediate(() => this.emit("close", null, signal ?? "SIGTERM"));
    return true;
  }
}
const cmd = { cmd: "wim", args: ["night-watch", "status", "c.json", "--json"], env: {}, cwd: "/" };
/** Stops only the command itself: SIGTERM, then SIGKILL. */
const LEADER: Stopper = { detached: false, term: (c) => void c.kill(), kill: (c) => void c.kill("SIGKILL") };

describe("preflight's time limit", () => {
  const rest = PREFLIGHT_REQUESTS * PROVIDER_REQUEST_MS + PREFLIGHT_MARGIN_MS;

  it("lets each secret wait on every source in order, then the provider requests, then a margin", () => {
    expect(preflightTimeoutMs(["gsm"])).toBe(PREFLIGHT_SECRETS * 45_000 + rest);
    expect(preflightTimeoutMs(["env", "keychain", "gsm"])).toBe(PREFLIGHT_SECRETS * (0 + 10_000 + 45_000) + rest);
    // Four gcloud reads of 45 s each alone (180 s) already reach the old fixed limit.
    expect(preflightTimeoutMs(["gsm"])).toBeGreaterThan(PREFLIGHT_SECRETS * SECRET_READ_MS["gsm"]! + PREFLIGHT_REQUESTS * PROVIDER_REQUEST_MS);
  });

  it("is never under the default limit", () => {
    expect(preflightTimeoutMs([])).toBe(RUN_TIMEOUT_MS);
    expect(preflightTimeoutMs(["env"])).toBe(RUN_TIMEOUT_MS);
  });

  it("counts a source of a kind it does not know as the slowest, and an unreadable config as the most gcloud sources", () => {
    for (const kind of ["", "vault", "toString", "__proto__", "constructor"]) expect(preflightTimeoutMs([kind]), kind).toBe(preflightTimeoutMs(["gsm"]));
    expect(preflightTimeoutMs(undefined)).toBe(PREFLIGHT_SECRETS * MAX_SECRET_SOURCES * 45_000 + rest);
  });
});

describe("running a background command", () => {
  it("keeps stdout and stderr, split characters and all, and the exit code; its input is closed", async () => {
    const child = new FakeChild();
    const spawn = vi.fn(() => child) as unknown as SpawnFn;
    const done = runCapture(cmd, spawn, LEADER);
    expect(spawn).toHaveBeenCalledWith("wim", cmd.args, { cwd: "/", env: {}, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    const e = Buffer.from("é");
    child.stdout.emit("data", Buffer.concat([Buffer.from("ok "), e.subarray(0, 1)]));
    child.stdout.emit("data", e.subarray(1));
    child.stderr.emit("data", Buffer.from("warn\n"));
    child.emit("close", 2);
    expect(await done).toEqual({ code: 2, stdout: "ok é", stderr: "warn\n" });
    expect(child.ended).toBe(true);
    // An error on its input is not a crash.
    child.stdin.emit("error", new Error("EPIPE"));
  });

  it("keeps at most MAX_OUTPUT bytes of a stream, and says when stdout ran past it", async () => {
    const child = new FakeChild();
    const done = runCapture(cmd, (() => child) as unknown as SpawnFn, LEADER);
    child.stdout.emit("data", Buffer.alloc(MAX_OUTPUT - 1, "a"));
    child.stdout.emit("data", Buffer.from("bc"));
    child.emit("close", 0);
    const r = await done;
    expect(r.stdout.length).toBe(MAX_OUTPUT);
    expect(r.stdout.endsWith("ab")).toBe(true);
    expect(r.truncated).toBe(true);
    // Exactly MAX_OUTPUT, or a long stderr, is not a cut stdout.
    const exact = new FakeChild();
    const whole = runCapture(cmd, (() => exact) as unknown as SpawnFn, LEADER);
    exact.stdout.emit("data", Buffer.alloc(MAX_OUTPUT, "a"));
    exact.stderr.emit("data", Buffer.alloc(MAX_OUTPUT + 1, "e"));
    exact.emit("close", 0);
    expect(await whole).not.toHaveProperty("truncated");
    // Nor is it lost when the command is given up on.
    const hung = new FakeChild();
    hung.ends = "never";
    const given = runCapture(cmd, (() => hung) as unknown as SpawnFn, LEADER, 5, 5);
    hung.stdout.emit("data", Buffer.alloc(MAX_OUTPUT + 1, "a"));
    expect((await given).truncated).toBe(true);
  });

  it("keeps the end of a long stderr, where the reason is, and does not call stdout cut for it", async () => {
    const child = new FakeChild();
    const done = runCapture(cmd, (() => child) as unknown as SpawnFn, LEADER);
    // Past twice the limit, so the running trim happens too.
    child.stderr.emit("data", Buffer.alloc(2 * MAX_OUTPUT + 10, "e"));
    child.stderr.emit("data", Buffer.from("\nthe real reason\n"));
    child.emit("close", 1);
    const r = await done;
    expect(lastLine(r)).toBe("the real reason");
    expect(r.stderr.length).toBe(MAX_OUTPUT);
    expect(r).not.toHaveProperty("truncated");
  });

  it("keeps a split character a command given up on left unfinished, as a replacement character", async () => {
    const hung = new FakeChild();
    hung.ends = "never";
    const given = runCapture(cmd, (() => hung) as unknown as SpawnFn, LEADER, 5, 5);
    const e = Buffer.from("é");
    hung.stdout.emit("data", Buffer.concat([Buffer.from("out "), e.subarray(0, 1)]));
    hung.stderr.emit("data", Buffer.concat([Buffer.from("err "), e.subarray(0, 1)]));
    const r = await given;
    expect(r.stdout).toBe("out \ufffd");
    expect(r.stderr).toBe("err \ufffd\nthe command did not end after 0.01 s and was killed");
  });

  it("reads a command stopped at its limit as not finished, even when it then exits 0", async () => {
    const wrapper = new FakeChild();
    const stop: Stopper = { detached: false, term: (c) => void setImmediate(() => (c as unknown as FakeChild).emit("close", 0, null)), kill: () => undefined };
    const done = runCapture(cmd, (() => wrapper) as unknown as SpawnFn, stop, 5, 5);
    wrapper.stderr.emit("data", Buffer.from("reading secret"));
    const r = await done;
    expect(r).toEqual({ code: null, stdout: "", stderr: "reading secret\nthe command did not end within 0.005 s and was stopped" });
    expect(lastLine(r)).toBe("the command did not end within 0.005 s and was stopped");
    // One that ends before its limit keeps its own code.
    const quick = new FakeChild();
    const ok = runCapture(cmd, (() => quick) as unknown as SpawnFn, stop, 60_000, 5);
    quick.emit("close", 0, null);
    expect(await ok).toEqual({ code: 0, stdout: "", stderr: "" });
  });

  it("still kills a process group after the grace when its leader closed first, but no tree by a pid that is gone (#323)", async () => {
    const calls: string[] = [];
    const stopper = (detached: boolean): Stopper => ({ detached, term: (c) => (calls.push(`term ${String(detached)}`), void setImmediate(() => (c as unknown as FakeChild).emit("close", null, "SIGTERM"))), kill: () => void calls.push(`kill ${String(detached)}`) });
    for (const detached of [true, false]) {
      const leader = new FakeChild();
      expect((await runCapture(cmd, (() => leader) as unknown as SpawnFn, stopper(detached), 5, 20)).code).toBeNull();
      // The grace has not run yet when the result comes back; give it time to.
      await new Promise((f) => setTimeout(f, 60));
    }
    expect(calls).toEqual(["term true", "kill true", "term false"]);
  });

  it("kills a command that runs past its time", async () => {
    const child = new FakeChild();
    const r = await runCapture(cmd, (() => child) as unknown as SpawnFn, LEADER, 5, 5);
    expect([r.code, child.killed]).toEqual([null, [undefined]]);
  });

  it("kills a command that ignores SIGTERM with SIGKILL, and gives up on one that does not end even then", async () => {
    const stubborn = new FakeChild();
    stubborn.ends = "kill";
    expect((await runCapture(cmd, (() => stubborn) as unknown as SpawnFn, LEADER, 5, 5)).code).toBeNull();
    expect(stubborn.killed).toEqual([undefined, "SIGKILL"]);
    const hung = new FakeChild();
    hung.ends = "never";
    const done = runCapture(cmd, (() => hung) as unknown as SpawnFn, LEADER, 5, 5);
    hung.stdout.emit("data", Buffer.from("partial"));
    hung.stderr.emit("data", Buffer.from("warn\n"));
    expect(await done).toEqual({ code: null, stdout: "partial", stderr: "warn\nthe command did not end after 0.01 s and was killed" });
    expect(hung.killed).toEqual([undefined, "SIGKILL"]);
  });

  it("puts the time-limit message on its own line, after a stderr line left unfinished or none at all", async () => {
    const midLine = new FakeChild();
    midLine.ends = "never";
    const done = runCapture(cmd, (() => midLine) as unknown as SpawnFn, LEADER, 5, 5);
    midLine.stderr.emit("data", Buffer.from("reading secret TO"));
    const r = await done;
    expect(r.stderr).toBe("reading secret TO\nthe command did not end after 0.01 s and was killed");
    expect(lastLine(r)).toBe("the command did not end after 0.01 s and was killed");
    const silent = new FakeChild();
    silent.ends = "never";
    expect((await runCapture(cmd, (() => silent) as unknown as SpawnFn, LEADER, 5, 5)).stderr).toBe("the command did not end after 0.01 s and was killed");
  });

  it("starts the command in a process group of its own when the stopper signals groups (#323)", async () => {
    const child = new FakeChild();
    const spawn = vi.fn((..._args: unknown[]) => child);
    const done = runCapture(cmd, spawn as unknown as SpawnFn, { ...LEADER, detached: true });
    child.emit("close", 0, null);
    await done;
    expect(spawn.mock.calls[0]![2]).toMatchObject({ detached: true });
    const plain = vi.fn((..._args: unknown[]) => child);
    const again = runCapture(cmd, plain as unknown as SpawnFn, LEADER);
    child.emit("close", 0, null);
    await again;
    expect(plain.mock.calls[0]![2]).not.toHaveProperty("detached");
  });

  it("stops the command's tree with the stopper at the limit, and again after the grace (#323)", async () => {
    const hung = new FakeChild();
    hung.ends = "never";
    const calls: string[] = [];
    const stop: Stopper = { detached: true, term: (c) => void calls.push(`term ${String(c === hung)}`), kill: (c) => void calls.push(`kill ${String(c === hung)}`) };
    expect((await runCapture(cmd, (() => hung) as unknown as SpawnFn, stop, 5, 5)).code).toBeNull();
    expect(calls).toEqual(["term true", "kill true"]);
    // The stopper alone signals: the command is not killed behind its back.
    expect(hung.killed).toEqual([]);
  });

  it("says why a command could not start, thrown or as an error event", async () => {
    const thrown = await runCapture(cmd, (() => {
      throw new Error("ENOENT");
    }) as unknown as SpawnFn, LEADER);
    expect(thrown).toEqual({ code: null, stdout: "", stderr: "the client could not start: ENOENT" });
    const child = new FakeChild();
    const done = runCapture(cmd, (() => child) as unknown as SpawnFn, LEADER);
    child.emit("error", new Error("EACCES"));
    expect((await done).stderr).toBe("the client could not start: EACCES");
  });

  it("names the last line on stderr, or the exit code when there is none", () => {
    expect(lastLine({ code: 2, stdout: "", stderr: "one\nwim night-watch: refused\n" })).toBe("wim night-watch: refused");
    expect(lastLine({ code: 1, stdout: "x", stderr: "" })).toBe("the client exited 1 with nothing on stderr");
  });
});

describe("stopping a command's whole tree (#323)", () => {
  const child = (pid: number | undefined): FakeChild => Object.assign(new FakeChild(), { pid });
  const deps = (over: Partial<StopperDeps> = {}) => {
    const log: unknown[][] = [];
    const d: StopperDeps = {
      killGroup: (pgid, signal) => void log.push(["group", pgid, signal]),
      execFile: (file, args, done) => (log.push(["exec", file, args]), done(null)),
      systemRoot: "D:\\Win",
      ...over,
    };
    return { d, log };
  };

  it("on POSIX starts it in its own group, and signals the group: SIGTERM, then SIGKILL", () => {
    const { d, log } = deps();
    const stop = treeStopper("linux", d);
    expect(stop.detached).toBe(true);
    const c = child(4242);
    stop.term(c);
    stop.kill(c);
    expect(log).toEqual([
      ["group", 4242, "SIGTERM"],
      ["group", 4242, "SIGKILL"],
    ]);
    expect(c.killed).toEqual([]);
    expect(treeStopper("darwin", d).detached).toBe(true);
  });

  it("on POSIX signals the command itself when the group cannot be signalled or it has no pid", () => {
    const { d } = deps({
      killGroup: () => {
        throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
      },
    });
    const stop = treeStopper("linux", d);
    const c = child(4242);
    stop.term(c);
    stop.kill(c);
    const none = child(undefined);
    stop.term(none);
    expect([c.killed, none.killed]).toEqual([["SIGTERM", "SIGKILL"], ["SIGTERM"]]);
  });

  it("on Windows ends the tree with taskkill /T /F by its absolute path and argv, no shell", () => {
    const { d, log } = deps();
    const stop = treeStopper("win32", d);
    expect(stop.detached).toBe(false);
    const c = child(77);
    stop.term(c);
    stop.kill(c);
    expect(log).toEqual([
      ["exec", "D:\\Win\\System32\\taskkill.exe", ["/T", "/F", "/PID", "77"]],
      ["exec", "D:\\Win\\System32\\taskkill.exe", ["/T", "/F", "/PID", "77"]],
    ]);
    expect(c.killed).toEqual([]);
    const { d: noRoot, log: log2 } = deps({ systemRoot: undefined });
    treeStopper("win32", noRoot).term(c);
    expect(log2[0]![1]).toBe("C:\\Windows\\System32\\taskkill.exe");
  });

  it("on Windows kills the command itself when taskkill fails or it has no pid", () => {
    const { d } = deps({ execFile: (_f, _a, done) => done(new Error("exit 128")) });
    const stop = treeStopper("win32", d);
    const c = child(77);
    stop.term(c);
    const none = child(undefined);
    stop.kill(none);
    expect([c.killed, none.killed]).toEqual([["SIGKILL"], ["SIGKILL"]]);
  });

  it("runs a program with argv and reports how it ended, and reads SystemRoot", async () => {
    const d = systemStopperDeps();
    const ended = (code: number): Promise<Error | null> => new Promise((f) => d.execFile(process.execPath, ["-e", `process.exit(${code})`], f));
    expect(await ended(0)).toBeNull();
    expect(await ended(3)).toBeInstanceOf(Error);
    expect(d.systemRoot).toBe(process.env["SystemRoot"]);
    // A group that does not exist: the call throws, and treeStopper falls back on the command.
    expect(() => d.killGroup(2 ** 22 + 12345, "SIGTERM")).toThrow();
  });

  it.skipIf(process.platform === "win32")("on POSIX, for real, leaves nothing the command started running", async () => {
    const { spawn } = await import("node:child_process");
    const stop = treeStopper(process.platform, systemStopperDeps());
    // A shell that starts a long helper, says its pid, and waits on it: the shape of a client
    // waiting on gcloud.
    const shell = { cmd: "/bin/sh", args: ["-c", "sleep 60 & echo $!; wait"], env: process.env, cwd: "/" };
    // The limit is the test's own: the stop waits until the shell has said its helper's pid, so a
    // slow start cannot stop the shell before the helper exists. Setting up has a limit of its own.
    let ready!: (pid: number) => void;
    const started = new Promise<number>((f) => (ready = f));
    const watched = ((...a: Parameters<typeof spawn>) => {
      const c = (spawn as (...x: unknown[]) => import("node:child_process").ChildProcess)(...a);
      c.stdout!.once("data", (b: Buffer) => ready(Number(b.toString().trim())));
      return c;
    }) as unknown as SpawnFn;
    const setup = setTimeout(() => ready(0), 20_000);
    const afterReady: Stopper = { detached: stop.detached, term: (c) => void started.then(() => stop.term(c)), kill: (c) => void started.then(() => stop.kill(c)) };
    const alive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    let helper = 0;
    try {
      const r = await runCapture(shell, watched, afterReady, 1, 2000);
      helper = await started;
      expect(helper).toBeGreaterThan(0);
      expect(r.code).toBeNull();
      expect(Number(r.stdout.trim())).toBe(helper);
      // A dead child may linger as a zombie until reaped by init; give it a moment.
      for (let i = 0; i < 50 && alive(helper); i++) await new Promise((f) => setTimeout(f, 20));
      expect(alive(helper)).toBe(false);
    } finally {
      clearTimeout(setup);
      // Whatever the outcome, the helper does not outlive the test.
      if (helper > 0 && alive(helper)) process.kill(helper, "SIGKILL");
    }
  }, 30_000);
});

describe("snoozes", () => {
  const state = (over: Partial<NwState> = {}): NwState => ({ heartbeat: T, sources: [], incidents: [], morning: 0, ignored: 0, snoozes: [], ...over });

  it("finds an incident's snooze by its alert's key", () => {
    const s = state({ snoozes: [{ key: "k", id: "1111111111", until: T + 1 }] });
    expect(snoozedUntil(s, inc())).toBe(T + 1);
    expect(snoozedUntil(s, inc({ key: "other" }))).toBeUndefined();
  });

  it("offers Snooze only for an open agent-confirm incident not being paged, not snoozed, and not a source's own alert; never for a wake", () => {
    const s = state();
    expect(["confirming", "waiting", "held", "paged"].map((status) => snoozable(s, inc({ status, firing: true })))).toEqual([true, true, true, true]);
    expect(snoozable(s, inc({ status: "paging" }))).toBe(false);
    expect(snoozable(s, inc({ status: "acked" }))).toBe(false);
    expect(snoozable(s, inc({ class: "wake", status: "held" }))).toBe(false);
    expect(snoozable(s, inc({ class: "morning", firing: true }))).toBe(false);
    expect(snoozable(s, inc({ key: "source-down:prom" }))).toBe(false);
    expect(snoozable(s, inc({ key: "over-capacity:am" }))).toBe(false);
    expect(snoozable(state({ snoozes: [{ key: "k", id: "1111111111", until: T + 1 }] }), inc())).toBe(false);
  });

  it("does not offer Snooze for the alert the config requires of the incident's source, as the CLI refuses it", () => {
    const s = state();
    const config = { tickSeconds: 5, sources: ["prom"], secretSources: [], required: { prom: "Watchdog" } };
    const own = inc();
    expect(snoozable(s, { ...own, source: "prom", name: "Watchdog" }, config)).toBe(false);
    expect(snoozable(s, { ...own, source: "prom", name: "DbDown" }, config)).toBe(true);
    expect(snoozable(s, { ...own, source: "am", name: "Watchdog" }, config)).toBe(true);
    expect(snoozable(s, { ...own, source: "constructor", name: "Watchdog" }, config)).toBe(true);
    expect(snoozable(s, { ...own, source: "prom", name: "Watchdog" }, { tickSeconds: 5, sources: [], secretSources: [] })).toBe(true);
  });

  it("offers lengths --for takes, within the config's maximum (12 hours when it sets none)", () => {
    for (const l of HOLD_LENGTHS) expect(l.value).toMatch(/^\d{1,3}[hm]$/);
    for (const l of HOLD_LENGTHS) expect(Number(l.value.slice(0, -1)) * (l.value.endsWith("h") ? 60 : 1)).toBe(l.minutes);
    expect(holdLengths(undefined).map((l) => l.value)).toEqual(["30m", "1h", "2h", "4h", "8h"]);
    expect(holdLengths(DEFAULT_HOLD_MAX_HOURS).map((l) => l.value)).toEqual(["30m", "1h", "2h", "4h", "8h"]);
    expect(holdLengths(4).map((l) => l.value)).toEqual(["30m", "1h", "2h", "4h"]);
    expect(holdLengths(1).map((l) => l.value)).toEqual(["30m", "1h"]);
  });
});
