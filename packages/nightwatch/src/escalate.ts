// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// The wake loop, independent of any phone provider: ring, let answering machine detection decide,
// wait for the key press that acknowledges, hang up a machine at once, redial on a fixed schedule,
// and send a final text when no attempt was acknowledged. A provider only places, reads and ends
// calls and sends texts (PhoneProvider); every decision is here, so a second provider inherits it.

import type { CallSettings } from "./config.ts";

/** A call status that cannot change any more. */
export const TERMINAL: ReadonlySet<string> = new Set(["completed", "busy", "failed", "no-answer", "canceled"]);
/** HTTP statuses worth a redial: rate limiting and the provider's own failures. */
export const RETRYABLE_HTTP: ReadonlySet<number> = new Set([429, 500, 502, 503, 504]);
/** How often a live call is read, in ms. */
export const POLL_MS = 2000;
/** The least gap between one attempt's end and the next one's start, in ms. */
export const MIN_GAP_MS = 5000;
/** A call still not answered this long after its ring time is ended, in ms. */
export const RING_GRACE_MS = 30_000;
/** The longest summary spoken or texted, in characters. */
export const SUMMARY_MAX = 200;
/** The longest text body, in characters (two SMS segments). */
export const SMS_MAX = 320;

/** A provider failure: the HTTP status when there was one, and the provider's own error code. */
export class ProviderError extends Error {
  readonly status: number | undefined;
  readonly code: string | number | undefined;

  constructor(status: number | undefined, code: string | number | undefined, message: string) {
    super(status === undefined ? message : `HTTP ${status}${code === undefined ? "" : `, code ${code}`}: ${message}`);
    this.status = status;
    this.code = code;
  }

  /** A transport failure or a status worth retrying; a refusal such as an invalid number is not. */
  get retryable(): boolean {
    return this.status === undefined || RETRYABLE_HTTP.has(this.status);
  }
}

/** The person stopped the command (Ctrl-C); the live call, if any, was ended first. */
export class Interrupted extends Error {
  constructor() {
    super("interrupted");
  }
}

/** One live call: the provider's id and its acknowledgement marker (a conference name for Twilio). */
export type CallRef = { id: string; marker: string };

/** One read of a live call. `acknowledged` is the provider's word that the person pressed the key. */
export type CallState = { status: string; answeredBy?: string; acknowledged: boolean };

/** What a call attempt asks the provider for. */
export type CallRequest = { to: string; from: string; message: string; summary: string; attempt: number; ringSeconds: number; amdTimeoutSeconds: number };

/** A phone provider: places, reads and ends calls, sends texts and says what a number of its can do. */
export interface PhoneProvider {
  readonly name: string;
  createCall(r: CallRequest): Promise<{ ref: CallRef; status: string }>;
  readCall(ref: CallRef): Promise<CallState>;
  endCall(ref: CallRef, status: string): Promise<void>;
  sendSms(to: string, from: string, body: string): Promise<{ id: string; status: string }>;
  /** The number's capabilities, or undefined when this account does not hold it. */
  ownedNumber(number: string): Promise<{ voice: boolean; sms: boolean } | undefined>;
}

/** How one attempt ended. */
export type Outcome = "acknowledged" | "stopped" | "machine" | "no-answer" | "busy" | "failed" | "canceled" | "hung-up" | "no-press" | "ring-timeout" | "error";

export type EscalateDeps = {
  provider: PhoneProvider;
  /** Milliseconds on a clock that never goes back: every wait here is measured with it. */
  steady: () => number;
  /** Waits `ms`; rejects once `signal` is aborted. */
  sleep: (ms: number) => Promise<void>;
  log: (line: string) => void;
  signal?: AbortSignal;
  /** True once someone acknowledged another way (`wim night-watch ack`): the calls stop. */
  stopped?: () => Promise<boolean>;
  /** Called as each attempt begins, before its call is placed. */
  onAttempt?: (attempt: number) => void;
  /** The summary to speak, read again as each attempt begins (and for the final text); `req.summary` without it. */
  summary?: () => string;
  pollMs?: number;
};

/** The same inside a run, which always asks (closedCheck). */
type Running = EscalateDeps & { stopped: () => Promise<boolean> };

export type EscalateRequest = { to: string; from: string; smsFrom: string; message: string; summary: string; call: CallSettings };

/** `stopped`: the calls ended because `stopped()` said so, which is not an acknowledgement. */
export type EscalateResult = { acknowledged: boolean; stopped?: true; attempts: number; outcomes: Outcome[]; sms?: { id: string; status: string } | { error: string } };

/** One spoken or texted line: no control characters, spaces collapsed, at most SUMMARY_MAX characters. */
export function sanitizeSummary(text: string): string {
  const one = text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ").split(/\s+/).filter((w) => w !== "").join(" ");
  return one.length > SUMMARY_MAX ? `${one.slice(0, SUMMARY_MAX - 3).trimEnd()}...` : one;
}

/** The text after the last unanswered attempt. */
export function finalSmsBody(message: string, summary: string, attempts: number): string {
  const calls = attempts === 1 ? "1 call was" : `${attempts} calls were`;
  // The summary's own closing stop is dropped, so a summary ending in "." does not read "..".
  return `${message} ${summary.replace(/[.!?]+$/, "")}. ${calls} not acknowledged.`.slice(0, SMS_MAX);
}

/** Throws Interrupted once the person stopped the run: a provider request that was in flight can still return. */
function halt(deps: EscalateDeps): void {
  if (deps.signal?.aborted === true) throw new Interrupted();
}

const isMachine = (answeredBy: string | undefined): boolean => answeredBy !== undefined && (answeredBy.startsWith("machine") || answeredBy === "fax");

/** One call, from creation to its outcome. Ends the call itself on a machine, a timeout or an interrupt. */
async function attemptCall(req: EscalateRequest, deps: Running, attempt: number): Promise<Outcome> {
  const { provider, log } = deps;
  const pollMs = deps.pollMs ?? POLL_MS;
  const { ref, status: first } = await provider.createCall({
    to: req.to,
    from: req.from,
    message: req.message,
    summary: req.summary,
    attempt,
    ringSeconds: req.call.ringSeconds,
    amdTimeoutSeconds: req.call.amdTimeoutSeconds,
  });
  log(`attempt ${attempt}/${req.call.attempts}: call ${ref.id} created (${first})`);
  const t0 = deps.steady();
  let status = first;
  let answeredAt: number | undefined;
  let last = "";
  try {
    for (;;) {
      if (await deps.stopped()) {
        log(`attempt ${attempt}: acknowledged elsewhere; ending call ${ref.id}`);
        if (!TERMINAL.has(status)) await provider.endCall(ref, status);
        return "stopped";
      }
      await deps.sleep(pollMs);
      const state = await provider.readCall(ref);
      status = state.status;
      const seen = `${status}/${state.answeredBy ?? "-"}`;
      if (seen !== last) {
        log(`attempt ${attempt}: status=${status} answered_by=${state.answeredBy ?? "-"}`);
        last = seen;
      }
      if (state.acknowledged) {
        log(`attempt ${attempt}: key pressed with the call still up`);
        return "acknowledged";
      }
      halt(deps);
      if (TERMINAL.has(status)) return status === "completed" ? "hung-up" : (status as Outcome);
      if (status !== "in-progress") {
        if (deps.steady() - t0 > req.call.ringSeconds * 1000 + RING_GRACE_MS) {
          log(`attempt ${attempt}: still ${status} after ${req.call.ringSeconds + RING_GRACE_MS / 1000}s; ending it`);
          await provider.endCall(ref, status);
          return "ring-timeout";
        }
        continue;
      }
      answeredAt ??= deps.steady();
      if (isMachine(state.answeredBy)) {
        log(`attempt ${attempt}: answered by ${state.answeredBy}, not a person; hanging up`);
        await provider.endCall(ref, status);
        return "machine";
      }
      if (deps.steady() - answeredAt > req.call.pressWindowSeconds * 1000) {
        log(`attempt ${attempt}: no key press within ${req.call.pressWindowSeconds}s of the answer; hanging up`);
        await provider.endCall(ref, status);
        return "no-press";
      }
    }
  } catch (error) {
    // Interrupted or failed with the call maybe still up: it is ended before the error goes on, so
    // a redial or the final SMS never leaves a live call nobody reads. The first error is kept.
    const why = error instanceof Interrupted ? "interrupted" : "failed";
    if (!TERMINAL.has(status)) {
      await provider.endCall(ref, status).then(
        () => log(`${why}: ended call ${ref.id}`),
        (e: unknown) => log(`${why}: could not end call ${ref.id}: ${(e as Error).message}`),
      );
    }
    throw error;
  }
}

/** `deps.stopped`, where a check that fails counts as open: it must not cost a call that may be needed. Said once. */
function closedCheck({ stopped, log }: EscalateDeps): () => Promise<boolean> {
  let said = false;
  return async () => {
    try {
      return stopped !== undefined && (await stopped());
    } catch (error) {
      if (!said) log(`could not check whether the alerts are closed, so the calls go on: ${(error as Error).message}`);
      said = true;
      return false;
    }
  };
}

/**
 * Rings until the person presses the key, at most `call.attempts` times, one attempt every
 * `call.intervalSeconds` (start to start; one that runs longer is followed MIN_GAP_MS after it
 * ends). A refusal that cannot succeed on retry (a 4xx other than 429) stops the redials. Throws
 * Interrupted when the person stops it.
 */
export async function escalate(req: EscalateRequest, given: EscalateDeps): Promise<EscalateResult> {
  const { log } = given;
  const deps: Running = { ...given, stopped: closedCheck(given) };
  log(`start: up to ${req.call.attempts} attempts, one every ${req.call.intervalSeconds}s, from ${req.from}, summary ${JSON.stringify(req.summary)}`);
  const outcomes: Outcome[] = [];
  for (let attempt = 1; attempt <= req.call.attempts; attempt++) {
    halt(deps);
    deps.onAttempt?.(attempt);
    if (deps.summary !== undefined) req = { ...req, summary: deps.summary() };
    const begin = deps.steady();
    let outcome: Outcome;
    try {
      outcome = await attemptCall(req, deps, attempt);
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error;
      if (!error.retryable) {
        outcomes.push("error");
        log(`attempt ${attempt}: ${deps.provider.name} refused the call: ${error.message}; not redialing a request that cannot succeed`);
        break;
      }
      outcome = "error";
      log(`attempt ${attempt}: ${error.message}; will redial`);
    }
    outcomes.push(outcome);
    log(`attempt ${attempt}: outcome ${outcome}`);
    if (outcome === "acknowledged") {
      log(`ACKNOWLEDGED on attempt ${attempt}`);
      return { acknowledged: true, attempts: attempt, outcomes };
    }
    if (outcome === "stopped") return { acknowledged: false, stopped: true, attempts: attempt, outcomes };
    if (attempt === req.call.attempts) break;
    // A due time, not a count of the sleeps: one that returns late must not put the call off by as much.
    const due = Math.max(begin + req.call.intervalSeconds * 1000, deps.steady() + MIN_GAP_MS);
    let wait = due - deps.steady();
    log(`next attempt in ${Math.round(wait / 1000)}s`);
    const step = deps.pollMs ?? POLL_MS;
    // Asked once more when the wait is over, or an alert that closed in its last step is phoned again.
    for (;;) {
      if (await deps.stopped()) {
        log("acknowledged elsewhere; stopping");
        return { acknowledged: false, stopped: true, attempts: attempt, outcomes };
      }
      if (wait <= 0) break;
      const slice = Math.min(step, wait);
      await deps.sleep(slice);
      wait = due - deps.steady();
    }
  }
  const attempts = outcomes.length;
  if (!req.call.finalSms) {
    log(`not acknowledged after ${attempts} attempts; no final SMS (finalSms is false)`);
    return { acknowledged: false, attempts, outcomes };
  }
  halt(deps);
  // Closed after the last attempt ended (acknowledged elsewhere, or resolved at its source): not "not acknowledged".
  if (await deps.stopped()) {
    log(`not acknowledged after ${attempts} attempts, but everything on the page was closed meanwhile; no final SMS`);
    return { acknowledged: false, stopped: true, attempts, outcomes };
  }
  try {
    const sms = await deps.provider.sendSms(req.to, req.smsFrom, finalSmsBody(req.message, req.summary, attempts));
    log(`not acknowledged after ${attempts} attempts; final SMS ${sms.id} (${sms.status})`);
    return { acknowledged: false, attempts, outcomes, sms };
  } catch (error) {
    if (!(error instanceof ProviderError)) throw error;
    log(`not acknowledged after ${attempts} attempts; final SMS FAILED: ${error.message}`);
    return { acknowledged: false, attempts, outcomes, sms: { error: error.message } };
  }
}

/** A sleep that rejects with Interrupted once `signal` is aborted, and clears its timer either way. */
export function abortableSleep(signal: AbortSignal | undefined, setTimer: typeof setTimeout = setTimeout, clearTimer: typeof clearTimeout = clearTimeout): (ms: number) => Promise<void> {
  return (ms) =>
    new Promise<void>((resolve, reject) => {
      if (signal?.aborted === true) {
        reject(new Interrupted());
        return;
      }
      const onAbort = (): void => {
        clearTimer(timer);
        reject(new Interrupted());
      };
      const timer = setTimer(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
}
