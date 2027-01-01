// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished } from "vitest";
import { Interrupted, ProviderError, type CallRef, type CallRequest, type CallState, type PhoneProvider } from "../src/escalate.ts";

/** Reserved for fiction (555-01xx), so no test can ring a real phone. */
export const FAKE_TO = "+15555550100";
export const FAKE_FROM = "+15555550199";
export const ACCOUNT = `AC${"a".repeat(32)}`;
export const KEY_SID = `SK${"b".repeat(32)}`;
/** Made per run, so nothing secret-shaped is committed. */
export const KEY_SECRET = `k-${Math.random().toString(36).slice(2)}-${Date.now()}`;

/** A monotonic clock advanced only by `sleep`, which can also abort the run at a chosen moment. */
export class Clock {
  t = 1_800_000_000_000;
  sleeps = 0;
  onSleep?: (c: Clock) => void;
  readonly now = (): number => this.t;
  /** What was slept so far, whatever is done to `t`. */
  private slept = 0;
  readonly steady = (): number => this.slept;
  readonly sleep = (ms: number): Promise<void> => {
    this.sleeps++;
    this.t += ms;
    this.slept += ms;
    try {
      this.onSleep?.(this);
    } catch (error) {
      return Promise.reject(error);
    }
    return Promise.resolve();
  };
  /** Lets `ms` more pass, on both clocks: a sleep that returns late. */
  late(ms: number): void {
    this.t += ms;
    this.slept += ms;
  }
  /** Makes the n-th sleep from now (1 = the next) reject as Ctrl-C would. */
  interruptAt(n: number): void {
    const target = this.sleeps + n;
    this.onSleep = (c) => {
      if (c.sleeps === target) throw new Interrupted();
    };
  }
}

/** One read of a scenario: a call state, plus `ack` for the provider's word that the key was pressed. */
export type Step = { status: string; answeredBy?: string; ack?: boolean };

/**
 * Each scenario is the list of states successive reads of one call return; the last repeats.
 * `createErrors` are thrown by successive createCall calls (undefined = succeed).
 */
export class FakeProvider implements PhoneProvider {
  readonly name = "FakeTel";
  readonly calls: CallRequest[] = [];
  readonly createdAt: number[] = [];
  readonly ended: Array<{ id: string; status: string }> = [];
  readonly sms: Array<{ to: string; from: string; body: string }> = [];
  private current: Step[] = [];
  private idx = 0;
  smsError?: ProviderError;
  endError?: Error;
  numbers: Record<string, { voice: boolean; sms: boolean }> = { [FAKE_FROM]: { voice: true, sms: true } };
  numberError?: ProviderError;
  readonly scenarios: Step[][];
  readonly createErrors: Array<Error | undefined>;
  readonly clock: Clock | undefined;

  constructor(scenarios: Step[][], createErrors: Array<Error | undefined> = [], clock?: Clock) {
    this.scenarios = [...scenarios];
    this.createErrors = [...createErrors];
    this.clock = clock;
  }

  createCall(r: CallRequest): Promise<{ ref: CallRef; status: string }> {
    const err = this.createErrors.shift();
    if (err !== undefined) return Promise.reject(err);
    this.calls.push(r);
    this.createdAt.push(this.clock?.t ?? 0);
    this.current = this.scenarios.shift()!;
    this.idx = 0;
    return Promise.resolve({ ref: { id: `CA${this.calls.length}`, marker: `m${this.calls.length}` }, status: "queued" });
  }

  readCall(): Promise<CallState> {
    const step = this.current[Math.min(this.idx, this.current.length - 1)]!;
    this.idx++;
    return Promise.resolve({ status: step.status, ...(step.answeredBy === undefined ? {} : { answeredBy: step.answeredBy }), acknowledged: step.ack === true });
  }

  endCall(ref: CallRef, status: string): Promise<void> {
    this.ended.push({ id: ref.id, status });
    return this.endError === undefined ? Promise.resolve() : Promise.reject(this.endError);
  }

  sendSms(to: string, from: string, body: string): Promise<{ id: string; status: string }> {
    if (this.smsError !== undefined) return Promise.reject(this.smsError);
    this.sms.push({ to, from, body });
    return Promise.resolve({ id: `SM${this.sms.length}`, status: "queued" });
  }

  ownedNumber(number: string): Promise<{ voice: boolean; sms: boolean } | undefined> {
    if (this.numberError !== undefined) return Promise.reject(this.numberError);
    return Promise.resolve(this.numbers[number]);
  }
}

/** A recorded fetch: answers each request with the next canned response, and keeps what was sent. */
export type Sent = { url: string; method: string; headers: Record<string, string>; body: string | undefined };

export function fakeFetch(answers: Array<{ status?: number; body?: string; statusText?: string } | Error>): { fetch: typeof fetch; sent: Sent[] } {
  const sent: Sent[] = [];
  const queue = [...answers];
  const f = (async (url: string | URL | Request, init?: RequestInit) => {
    sent.push({ url: String(url), method: init?.method ?? "GET", headers: { ...(init?.headers as Record<string, string>) }, body: init?.body as string | undefined });
    const next = queue.shift();
    if (next === undefined) throw new Error("fakeFetch: no answer left");
    if (next instanceof Error) throw next;
    return new Response(next.body ?? "{}", { status: next.status ?? 200, statusText: next.statusText ?? "" });
  }) as typeof fetch;
  return { fetch: f, sent };
}

/** The smallest valid config; each test changes one thing. */
export function baseConfig(): Record<string, unknown> {
  return {
    v: 1,
    secrets: [{ source: "env" }, { source: "gsm", project: "my-project" }],
    phone: {
      provider: "twilio",
      toSecret: "ONCALL_PHONE",
      from: FAKE_FROM,
      credentials: { accountSid: "TWILIO_ACCOUNT_SID", keySid: "TWILIO_API_KEY_SID", keySecret: "TWILIO_API_KEY_SECRET" },
    },
    classes: { wake: { channel: "both" }, "agent-confirm": { channel: "sms", quietChannel: "call" }, morning: { channel: "session" } },
  };
}

/** A scratch directory removed after the test. */
export function scratch(): string {
  const root = process.env["WIM_TEST_TMP"] || tmpdir();
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, "wim-nw-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
