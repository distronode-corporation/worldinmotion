// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";
import type { CallSettings } from "../src/config.ts";
import { abortableSleep, escalate, finalSmsBody, Interrupted, MIN_GAP_MS, POLL_MS, ProviderError, sanitizeSummary, SMS_MAX, SUMMARY_MAX, type EscalateRequest } from "../src/escalate.ts";
import { Clock, FAKE_FROM, FAKE_TO, FakeProvider, type Step } from "./helpers.ts";

const CALL: CallSettings = { attempts: 20, intervalSeconds: 120, ringSeconds: 45, pressWindowSeconds: 120, amdTimeoutSeconds: 15, finalSms: true };
const req = (call: Partial<CallSettings> = {}): EscalateRequest => ({ to: FAKE_TO, from: FAKE_FROM, smsFrom: FAKE_FROM, message: "Alert.", summary: "disk full", call: { ...CALL, ...call } });

const RINGING: Step = { status: "ringing" };
const HUMAN: Step = { status: "in-progress", answeredBy: "human" };
const PRESSED: Step = { status: "in-progress", answeredBy: "human", ack: true };
const MACHINE: Step = { status: "in-progress", answeredBy: "machine_start" };

function harness(scenarios: Step[][], createErrors: Array<Error | undefined> = []) {
  const clock = new Clock();
  const provider = new FakeProvider(scenarios, createErrors, clock);
  const lines: string[] = [];
  const deps = { provider, steady: clock.steady, sleep: clock.sleep, log: (l: string) => lines.push(l) };
  return { clock, provider, lines, deps };
}

describe("one attempt", () => {
  it("a key press with the call still up is an acknowledgement", async () => {
    const h = harness([[RINGING, HUMAN, PRESSED]]);
    const r = await escalate(req(), h.deps);
    expect(r).toEqual({ acknowledged: true, attempts: 1, outcomes: ["acknowledged"] });
    expect(h.lines).toContain("attempt 1: key pressed with the call still up");
    expect(h.lines).toContain("ACKNOWLEDGED on attempt 1");
    expect(h.provider.ended).toEqual([]);
    expect(h.provider.sms).toEqual([]);
  });

  it("passes the request to the provider as given", async () => {
    const h = harness([[PRESSED]]);
    await escalate(req(), h.deps);
    expect(h.provider.calls).toEqual([{ to: FAKE_TO, from: FAKE_FROM, message: "Alert.", summary: "disk full", attempt: 1, ringSeconds: 45, amdTimeoutSeconds: 15 }]);
  });

  it("a hang-up (the conference and the call ending together) is not an acknowledgement", async () => {
    const h = harness([[HUMAN, { status: "completed", answeredBy: "human" }]]);
    const r = await escalate(req({ attempts: 1 }), h.deps);
    expect(r.outcomes).toEqual(["hung-up"]);
    expect(r.acknowledged).toBe(false);
  });

  it("hangs up a machine at once, and a fax counts as one", async () => {
    for (const answeredBy of ["machine_start", "machine_end_beep", "fax"]) {
      const h = harness([[{ status: "in-progress", answeredBy }]]);
      const r = await escalate(req({ attempts: 1, finalSms: false }), h.deps);
      expect(r.outcomes).toEqual(["machine"]);
      expect(h.provider.ended).toEqual([{ id: "CA1", status: "in-progress" }]);
      expect(h.lines).toContain(`attempt 1: answered by ${answeredBy}, not a person; hanging up`);
    }
  });

  it("an unknown or missing detection result still waits for the key", async () => {
    for (const step of [{ status: "in-progress", answeredBy: "unknown" }, { status: "in-progress" }]) {
      const h = harness([[step, step, PRESSED]]);
      expect((await escalate(req(), h.deps)).outcomes).toEqual(["acknowledged"]);
    }
  });

  it("maps every terminal status, logging each change of state once", async () => {
    for (const status of ["no-answer", "busy", "failed", "canceled"]) {
      const h = harness([[RINGING, RINGING, { status }]]);
      const r = await escalate(req({ attempts: 1, finalSms: false }), h.deps);
      expect(r.outcomes).toEqual([status]);
      expect(h.lines.filter((l) => l.startsWith("attempt 1: status=ringing"))).toHaveLength(1);
      expect(h.provider.ended).toEqual([]);
    }
  });

  it("hangs up when no key is pressed within the press window of the answer", async () => {
    const h = harness([[RINGING, HUMAN]]);
    const r = await escalate(req({ attempts: 1, finalSms: false }), h.deps);
    expect(r.outcomes).toEqual(["no-press"]);
    expect(h.lines).toContain("attempt 1: no key press within 120s of the answer; hanging up");
    expect(h.provider.ended).toEqual([{ id: "CA1", status: "in-progress" }]);
    // Answered at the second read; ended on the first read past 120 s after it.
    expect(h.clock.sleeps).toBe(2 + 120 / (POLL_MS / 1000) + 1);
  });

  it("ends a call still ringing 30 s past its ring time, canceling it", async () => {
    const h = harness([[RINGING]]);
    const r = await escalate(req({ attempts: 1, finalSms: false }), h.deps);
    expect(r.outcomes).toEqual(["ring-timeout"]);
    expect(h.provider.ended).toEqual([{ id: "CA1", status: "ringing" }]);
    expect(h.lines).toContain("attempt 1: still ringing after 75s; ending it");
  });

  it("stops a live call once acknowledged elsewhere, ending it unless it already ended", async () => {
    let n = 0;
    const h = harness([[RINGING, HUMAN]]);
    const r = await escalate(req(), { ...h.deps, stopped: () => Promise.resolve(++n > 3) });
    expect(r).toEqual({ acknowledged: false, stopped: true, attempts: 1, outcomes: ["stopped"] });
    expect(h.provider.ended).toEqual([{ id: "CA1", status: "in-progress" }]);
    expect(h.lines).toContain("attempt 1: acknowledged elsewhere; ending call CA1");

    const done = harness([[{ status: "busy" }], [PRESSED]]);
    // Stopped on the very first check of attempt 2, whose call is still queued: canceled.
    const r2 = await escalate(req(), { ...done.deps, stopped: () => Promise.resolve(done.provider.calls.length === 2) });
    expect(r2.outcomes).toEqual(["busy", "stopped"]);
    expect(done.provider.ended).toEqual([{ id: "CA2", status: "queued" }]);
  });

  it("does not end a call that already ended when acknowledged elsewhere", async () => {
    const h = harness([[{ status: "completed" }]]);
    let n = 0;
    // The first check passes, the read sees `completed`... and the loop returns hung-up before a second check,
    // so drive the terminal-status branch through a provider whose call starts terminal instead.
    const terminal = new FakeProvider([[{ status: "completed" }]], [], h.clock);
    terminal.createCall = (r) => {
      terminal.calls.push(r);
      return Promise.resolve({ ref: { id: "CA9", marker: "m" }, status: "completed" });
    };
    const r = await escalate(req({ attempts: 1 }), { ...h.deps, provider: terminal, stopped: () => Promise.resolve(++n >= 1) });
    expect(r.outcomes).toEqual(["stopped"]);
    expect(terminal.ended).toEqual([]);
  });

  it("an interrupt ends the live call and is rethrown", async () => {
    const h = harness([[RINGING, HUMAN]]);
    h.clock.interruptAt(3);
    await expect(escalate(req(), h.deps)).rejects.toBeInstanceOf(Interrupted);
    expect(h.provider.ended).toEqual([{ id: "CA1", status: "in-progress" }]);
    expect(h.lines).toContain("interrupted: ended call CA1");
  });

  it("an interrupt logs when the hang-up fails, and leaves an ended call alone", async () => {
    const h = harness([[RINGING]]);
    h.provider.endError = new ProviderError(503, 20003, "down");
    h.clock.interruptAt(2);
    await expect(escalate(req(), h.deps)).rejects.toBeInstanceOf(Interrupted);
    expect(h.lines).toContain("interrupted: could not end call CA1: HTTP 503, code 20003: down");

    // A call the provider reports as already failed when it is created is not ended again.
    const ended = harness([[{ status: "failed" }]]);
    const create = ended.provider.createCall.bind(ended.provider);
    ended.provider.createCall = async (r) => ({ ...(await create(r)), status: "failed" });
    ended.clock.interruptAt(1);
    await expect(escalate(req(), ended.deps)).rejects.toBeInstanceOf(Interrupted);
    expect(ended.provider.ended).toEqual([]);
  });

  it("an interrupt before any call is placed just stops", async () => {
    const h = harness([[{ status: "busy" }]]);
    h.clock.interruptAt(2);
    await expect(escalate(req(), h.deps)).rejects.toBeInstanceOf(Interrupted);
    expect(h.provider.calls).toHaveLength(1);
  });

  it("other errors pass through, after the live call is ended", async () => {
    const h = harness([[RINGING]]);
    h.provider.readCall = () => Promise.reject(new TypeError("bug"));
    await expect(escalate(req(), h.deps)).rejects.toThrow("bug");
    expect(h.provider.ended).toEqual([{ id: "CA1", status: "queued" }]);
    expect(h.lines).toContain("failed: ended call CA1");
    const c = harness([], [new TypeError("bug2")]);
    await expect(escalate(req(), c.deps)).rejects.toThrow("bug2");
  });

  it("a status read that fails after the answer ends that call before the redial", async () => {
    const h = harness([[RINGING, HUMAN], [PRESSED]]);
    const read = h.provider.readCall.bind(h.provider);
    let n = 0;
    h.provider.readCall = () => (++n === 3 ? Promise.reject(new ProviderError(503, 0, "unavailable")) : read());
    const r = await escalate(req({ attempts: 2 }), h.deps);
    expect(r).toMatchObject({ acknowledged: true, outcomes: ["error", "acknowledged"] });
    expect(h.provider.ended).toEqual([{ id: "CA1", status: "in-progress" }]);
    expect(h.lines).toContain("failed: ended call CA1");
  });

  it("an interrupt during a status read stops the run, with no redial and no final SMS", async () => {
    const h = harness([[RINGING, { status: "completed" }]]);
    const ac = new AbortController();
    const read = h.provider.readCall.bind(h.provider);
    let n = 0;
    h.provider.readCall = () => {
      if (++n === 2) ac.abort();
      return read();
    };
    await expect(escalate(req({ attempts: 1 }), { ...h.deps, signal: ac.signal })).rejects.toBeInstanceOf(Interrupted);
    expect(h.provider.sms).toEqual([]);
    expect(h.provider.ended).toEqual([]);
    // A press the same read reports still counts: the person did acknowledge.
    const p = harness([[PRESSED]]);
    const pressed = p.provider.readCall.bind(p.provider);
    const bc = new AbortController();
    p.provider.readCall = () => (bc.abort(), pressed());
    expect(await escalate(req(), { ...p.deps, signal: bc.signal })).toMatchObject({ acknowledged: true });
  });

  it("an interrupt during a hang-up stops before the final SMS, and one before the first call places none", async () => {
    const h = harness([[MACHINE]]);
    const ac = new AbortController();
    const end = h.provider.endCall.bind(h.provider);
    h.provider.endCall = (ref, status) => (ac.abort(), end(ref, status));
    await expect(escalate(req({ attempts: 1 }), { ...h.deps, signal: ac.signal })).rejects.toBeInstanceOf(Interrupted);
    expect(h.provider.sms).toEqual([]);
    const early = harness([[PRESSED]]);
    await expect(escalate(req(), { ...early.deps, signal: AbortSignal.abort() })).rejects.toBeInstanceOf(Interrupted);
    expect(early.provider.calls).toEqual([]);
  });
});

describe("the computer's clock set back or forward during a call", () => {
  const HOUR = 3_600_000;
  /** Moves the wall clock by `by` once, at the third sleep: the call rings, or waits for the key, by then. */
  const jump = (clock: Clock, by: number): void => {
    clock.onSleep = (c) => {
      if (c.sleeps === 3) c.t += by;
    };
  };

  it.each([-HOUR, HOUR])("leaves the ring time, the press window and the redial gap as they are (%i ms)", async (by) => {
    const ring = harness([[RINGING]]);
    jump(ring.clock, by);
    expect((await escalate(req({ attempts: 1, finalSms: false }), ring.deps)).outcomes).toEqual(["ring-timeout"]);
    expect(ring.clock.steady()).toBe(45_000 + 30_000 + 1000);

    const press = harness([[HUMAN]]);
    jump(press.clock, by);
    expect((await escalate(req({ attempts: 1, finalSms: false }), press.deps)).outcomes).toEqual(["no-press"]);
    // Answered at the first read; ended on the first read past 120 s after it.
    expect(press.clock.steady()).toBe(POLL_MS + 120_000 + POLL_MS);

    const redial = harness([[RINGING, RINGING, RINGING, MACHINE], [PRESSED]]);
    jump(redial.clock, by);
    expect((await escalate(req(), redial.deps)).outcomes).toEqual(["machine", "acknowledged"]);
    expect(redial.lines).toContain("next attempt in 112s");
  });
});

describe("the attempt loop", () => {
  it("redials on the two-minute schedule until a press: machine, then acknowledged", async () => {
    const h = harness([[RINGING, MACHINE], [RINGING, HUMAN, PRESSED]]);
    const r = await escalate(req(), h.deps);
    expect(r).toEqual({ acknowledged: true, attempts: 2, outcomes: ["machine", "acknowledged"] });
    expect(h.provider.createdAt[1]! - h.provider.createdAt[0]!).toBe(120_000);
    expect(h.lines).toContain("next attempt in 116s");
  });

  it("places the next call when it is due although a sleep returned late", async () => {
    const h = harness([[MACHINE], [PRESSED]]);
    // The first sleep is the look at the call, the second the first of the gap.
    h.clock.onSleep = (c) => {
      if (c.sleeps === 2) c.late(90_000);
    };
    expect((await escalate(req(), h.deps)).outcomes).toEqual(["machine", "acknowledged"]);
    expect(h.provider.createdAt[1]! - h.provider.createdAt[0]!).toBe(120_000);
  });

  it("follows a long attempt with the minimum gap", async () => {
    const h = harness([[HUMAN], [PRESSED]]);
    const r = await escalate(req({ pressWindowSeconds: 600, intervalSeconds: 30 }), h.deps);
    expect(r.outcomes).toEqual(["no-press", "acknowledged"]);
    expect(h.lines).toContain(`next attempt in ${MIN_GAP_MS / 1000}s`);
  });

  it("sends one final SMS when the cap is reached", async () => {
    const h = harness([[{ status: "no-answer" }], [MACHINE], [{ status: "busy" }]]);
    const r = await escalate(req({ attempts: 3 }), h.deps);
    expect(r).toEqual({ acknowledged: false, attempts: 3, outcomes: ["no-answer", "machine", "busy"], sms: { id: "SM1", status: "queued" } });
    expect(h.provider.sms).toEqual([{ to: FAKE_TO, from: FAKE_FROM, body: "Alert. disk full. 3 calls were not acknowledged." }]);
    expect(h.lines.at(-1)).toBe("not acknowledged after 3 attempts; final SMS SM1 (queued)");
  });

  it("skips the final SMS when finalSms is false", async () => {
    const h = harness([[{ status: "no-answer" }]]);
    const r = await escalate(req({ attempts: 1, finalSms: false }), h.deps);
    expect(r).toEqual({ acknowledged: false, attempts: 1, outcomes: ["no-answer"] });
    expect(h.lines.at(-1)).toBe("not acknowledged after 1 attempts; no final SMS (finalSms is false)");
  });

  it("counts a transient error as an attempt and redials", async () => {
    const h = harness([[PRESSED]], [new ProviderError(undefined, undefined, "transport: TypeError: fetch failed"), new ProviderError(503, undefined, "x")]);
    const r = await escalate(req(), h.deps);
    expect(r.outcomes).toEqual(["error", "error", "acknowledged"]);
    expect(h.lines).toContain("attempt 1: transport: TypeError: fetch failed; will redial");
  });

  it("a transient error on the last attempt still ends in the final SMS", async () => {
    const h = harness([], [new ProviderError(429, 20429, "slow down")]);
    const r = await escalate(req({ attempts: 1 }), h.deps);
    expect(r.outcomes).toEqual(["error"]);
    expect(h.provider.sms).toHaveLength(1);
  });

  it("a refused request stops the redials but still texts", async () => {
    const h = harness([], [new ProviderError(400, 21211, "Invalid 'To' Phone Number")]);
    const r = await escalate(req(), h.deps);
    expect(r.outcomes).toEqual(["error"]);
    expect(h.provider.calls).toEqual([]);
    expect(h.lines).toContain("attempt 1: FakeTel refused the call: HTTP 400, code 21211: Invalid 'To' Phone Number; not redialing a request that cannot succeed");
    expect(h.provider.sms[0]!.body).toBe("Alert. disk full. 1 call was not acknowledged.");
  });

  it("logs an SMS failure rather than raising it, and passes other SMS errors through", async () => {
    const h = harness([[{ status: "no-answer" }]]);
    h.provider.smsError = new ProviderError(400, 30034, "unregistered sender");
    const r = await escalate(req({ attempts: 1 }), h.deps);
    expect(r.sms).toEqual({ error: "HTTP 400, code 30034: unregistered sender" });
    expect(h.lines.at(-1)).toBe("not acknowledged after 1 attempts; final SMS FAILED: HTTP 400, code 30034: unregistered sender");

    const bug = harness([[{ status: "no-answer" }]]);
    bug.provider.sendSms = () => Promise.reject(new TypeError("bug"));
    await expect(escalate(req({ attempts: 1 }), bug.deps)).rejects.toThrow("bug");
  });

  it("an acknowledgement elsewhere between attempts stops the loop", async () => {
    const h = harness([[{ status: "no-answer" }], [PRESSED]]);
    let stop = false;
    h.clock.onSleep = (c) => {
      if (h.provider.calls.length === 1 && c.sleeps === 10) stop = true;
    };
    const r = await escalate(req(), { ...h.deps, stopped: () => Promise.resolve(stop) });
    expect(r).toEqual({ acknowledged: false, stopped: true, attempts: 1, outcomes: ["no-answer"] });
    expect(h.lines.at(-1)).toBe("acknowledged elsewhere; stopping");
    expect(h.provider.calls).toHaveLength(1);
  });

  it("places no call when everything was closed in the last step of the wait before it", async () => {
    // At the very end of the wait, a little before it, and with a clock that jumped over the rest of it.
    for (const [closed, jump] of [[120_000, 0], [119_000, 0], [20_000, 600_000]] as const) {
      const h = harness([[{ status: "no-answer" }], [PRESSED]]);
      const from = h.clock.steady();
      const steady = (): number => h.clock.steady() + (h.clock.steady() - from >= closed ? jump : 0);
      const r = await escalate(req(), { ...h.deps, steady, stopped: () => Promise.resolve(h.clock.steady() - from >= closed) });
      expect(h.provider.calls).toHaveLength(1);
      expect(r).toEqual({ acknowledged: false, stopped: true, attempts: 1, outcomes: ["no-answer"] });
      expect(h.provider.sms).toEqual([]);
    }
  });

  it("calls, calls again and sends the final text when nobody can say whether the alerts are closed, and says so once", async () => {
    const h = harness([[RINGING, { status: "no-answer" }], [RINGING, { status: "no-answer" }]]);
    const r = await escalate(req({ attempts: 2 }), { ...h.deps, stopped: () => Promise.reject(new Error("EIO")) });
    expect(r).toMatchObject({ acknowledged: false, attempts: 2, outcomes: ["no-answer", "no-answer"] });
    expect(h.provider.calls).toHaveLength(2);
    expect(h.provider.sms).toHaveLength(1);
    expect(h.provider.ended).toEqual([]);
    expect(h.lines.filter((l) => l.startsWith("could not check whether the alerts are closed"))).toEqual(["could not check whether the alerts are closed, so the calls go on: EIO"]);
  });

  it("sends no final text when everything was closed after the last attempt ended", async () => {
    const h = harness([[{ status: "no-answer" }]]);
    let asked = 0;
    // Open while the only call rings; closed (resolved at its source, say) once it has ended.
    const r = await escalate(req({ attempts: 1 }), { ...h.deps, stopped: () => Promise.resolve(++asked > 1) });
    expect(r).toEqual({ acknowledged: false, stopped: true, attempts: 1, outcomes: ["no-answer"] });
    expect(h.provider.sms).toEqual([]);
    expect(h.lines.at(-1)).toBe("not acknowledged after 1 attempts, but everything on the page was closed meanwhile; no final SMS");
  });

  it("uses the poll interval it is given", async () => {
    const h = harness([[RINGING, PRESSED]]);
    await escalate(req(), { ...h.deps, pollMs: 500 });
    expect(h.clock.t - 1_800_000_000_000).toBe(1000);
  });
});

describe("helpers", () => {
  it("sanitizes a summary to one capped line", () => {
    expect(sanitizeSummary("a\u0000b\nc\u2028d\u0085e   f")).toBe("a b c d e f");
    const long = sanitizeSummary("word ".repeat(100));
    expect(long.length).toBeLessThanOrEqual(SUMMARY_MAX);
    expect(long.endsWith("...")).toBe(true);
    expect(sanitizeSummary(" \t ")).toBe("");
  });

  it("caps the final SMS body", () => {
    expect(finalSmsBody("M", "x".repeat(400), 2)).toHaveLength(SMS_MAX);
    expect(finalSmsBody("M", "All quiet!?.", 1)).toBe("M All quiet. 1 call was not acknowledged.");
  });

  it("ProviderError is retryable only for transport failures and the retryable statuses", () => {
    expect(new ProviderError(undefined, undefined, "t").retryable).toBe(true);
    for (const s of [429, 500, 502, 503, 504]) expect(new ProviderError(s, undefined, "x").retryable).toBe(true);
    for (const s of [400, 401, 403, 404]) expect(new ProviderError(s, 1, "x").retryable).toBe(false);
    expect(new ProviderError(401, undefined, "no").message).toBe("HTTP 401: no");
  });
});

describe("abortableSleep", () => {
  it("resolves after the time, and removes its abort listener", async () => {
    const ctl = new AbortController();
    await abortableSleep(ctl.signal)(1);
    ctl.abort();
    await abortableSleep(undefined)(1);
  });

  it("rejects at once when already aborted, and on a later abort clears its timer", async () => {
    const ctl = new AbortController();
    ctl.abort();
    await expect(abortableSleep(ctl.signal)(1)).rejects.toBeInstanceOf(Interrupted);

    const later = new AbortController();
    const cleared: unknown[] = [];
    const sleep = abortableSleep(later.signal, ((fn: () => void) => ({ fn }) as unknown as NodeJS.Timeout) as unknown as typeof setTimeout, ((t: unknown) => cleared.push(t)) as typeof clearTimeout);
    const pending = sleep(60_000);
    later.abort();
    await expect(pending).rejects.toBeInstanceOf(Interrupted);
    expect(cleared).toHaveLength(1);
  });
});
