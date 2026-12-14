// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// `wim night-watch preflight | test-call | test-sms <config.json>`: the phone path on its own, so a
// person can prove it end to end before anything depends on it. Exit codes: 0 done (a test call
// acknowledged, a text accepted, preflight passed), 1 the provider refused or nobody acknowledged,
// 2 a usage, config or secret problem found before any provider request, 130 interrupted.

import { CALL_BOUNDS, E164, parseConfig, secretSources, type Config, type ConfigError } from "./config.ts";
import { escalate, Interrupted, ProviderError, sanitizeSummary, SMS_MAX, type PhoneProvider } from "./escalate.ts";
import { fingerprint, resolveSecret, type RunProgram, type SecretMissing } from "./secrets.ts";
import { buildTwiml, conferenceName, credentialProblem, TwilioProvider, type TwilioCredentials } from "./twilio.ts";

export const NIGHT_WATCH_USAGE = "wim night-watch preflight|test-call|test-sms <config.json> [--dry-run] [--attempts N] [--summary <text>]";
/** A test call rings twice unless --attempts says otherwise: one to let go to voicemail, one to answer. */
export const TEST_CALL_ATTEMPTS = 2;
export const TEST_CALL_SUMMARY = "Test call. No emergency.";
export const TEST_SMS_SUMMARY = "Test message. No emergency.";

export type NightWatchFlags = { dryRun: boolean; attempts?: string; summary?: string };

export type NightWatchDeps = {
  env: Record<string, string | undefined>;
  out: (line: string) => void;
  err: (line: string) => void;
  fetch: typeof fetch;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  run: RunProgram;
  readFile: (path: string) => Promise<string>;
  signal?: AbortSignal;
  /** Replaces the Twilio provider (tests). */
  provider?: (creds: TwilioCredentials) => PhoneProvider;
};

const ACTIONS = ["preflight", "test-call", "test-sms"] as const;
type Action = (typeof ACTIONS)[number];

/** A problem found before any provider request: printed as is, exit 2. */
class Refused extends Error {}

export async function nightWatch(positional: readonly string[], flags: NightWatchFlags, deps: NightWatchDeps): Promise<number> {
  const log = (msg: string): void => deps.out(`${new Date(deps.now()).toISOString().replace(/\.\d{3}Z$/, "Z")} night-watch: ${msg}`);
  try {
    const action = checkUsage(positional, flags);
    const config = await loadConfig(positional[1]!, deps);
    return await perform(action, config, flags, deps, log);
  } catch (error) {
    if (error instanceof Refused) {
      for (const line of error.message.split("\n")) deps.err(`wim night-watch: ${line}`);
      return 2;
    }
    if (error instanceof Interrupted) {
      log("interrupted; exiting");
      return 130;
    }
    throw error;
  }
}

function checkUsage(positional: readonly string[], flags: NightWatchFlags): Action {
  const action = ACTIONS.find((a) => a === positional[0]);
  if (action === undefined || positional.length !== 2) throw new Refused(`usage: ${NIGHT_WATCH_USAGE}`);
  if (flags.dryRun && action === "preflight") throw new Refused("--dry-run is for test-call and test-sms; preflight never dials");
  if (flags.attempts !== undefined && action !== "test-call") throw new Refused("--attempts is for test-call");
  if (flags.summary !== undefined && action === "preflight") throw new Refused("--summary is for test-call and test-sms");
  if (flags.attempts !== undefined) {
    const { min, max } = CALL_BOUNDS.attempts;
    if (!/^\d{1,2}$/.test(flags.attempts) || Number(flags.attempts) < min || Number(flags.attempts) > max) throw new Refused(`--attempts takes a whole number from ${min} to ${max}`);
  }
  if (flags.summary !== undefined && sanitizeSummary(flags.summary) === "") throw new Refused("--summary is empty");
  return action;
}

async function loadConfig(path: string, deps: NightWatchDeps): Promise<Config> {
  let text: string;
  try {
    text = await deps.readFile(path);
  } catch (error) {
    throw new Refused(`cannot read the config ${path}: ${(error as NodeJS.ErrnoException).code ?? (error as Error).message}`);
  }
  try {
    return parseConfig(text);
  } catch (error) {
    // parseConfig throws only ConfigError: JSON and the schema are both parsed without throwing.
    throw new Refused(`the config ${path} is refused:\n${(error as ConfigError).message}`);
  }
}

/** Every secret the phone needs, by name, from the config's sources. Logs where each came from, never a value. */
async function phoneSecrets(config: Config, deps: NightWatchDeps, log: (msg: string) => void): Promise<{ to: string; creds: TwilioCredentials }> {
  const sources = secretSources(config, deps.env, deps.run);
  const get = async (name: string): Promise<string> => {
    try {
      const got = await resolveSecret(name, sources, log);
      log(`secret ${name}: from ${got.source} (${fingerprint(got.value)})`);
      return got.value;
    } catch (error) {
      // resolveSecret throws only SecretMissing: every source answers a failure as "not held".
      throw new Refused((error as SecretMissing).message);
    }
  };
  const { toSecret, credentials } = config.phone;
  const to = await get(toSecret);
  if (!E164.test(to)) throw new Refused(`the secret ${toSecret} is not an E.164 number (${fingerprint(to)})`);
  const creds = { accountSid: await get(credentials.accountSid), keySid: await get(credentials.keySid), keySecret: await get(credentials.keySecret) };
  const problem = credentialProblem(creds);
  if (problem !== undefined) throw new Refused(`the Twilio credentials are malformed: ${problem}`);
  return { to, creds };
}

async function perform(action: Action, config: Config, flags: NightWatchFlags, deps: NightWatchDeps, log: (msg: string) => void): Promise<number> {
  const phone = config.phone;
  const smsFrom = phone.smsFrom ?? phone.from;
  const message = sanitizeSummary(phone.message);
  const { to, creds } = await phoneSecrets(config, deps, log);
  log(`destination ${fingerprint(to)}; caller id ${phone.from}; texts from ${smsFrom}`);
  const provider = deps.provider?.(creds) ?? new TwilioProvider(creds, { fetch: deps.fetch, now: deps.now });

  if (action === "preflight") return await preflight(provider, phone.from, smsFrom, log);

  if (action === "test-sms") {
    const body = `${message} ${sanitizeSummary(flags.summary ?? TEST_SMS_SUMMARY)}`.slice(0, SMS_MAX);
    if (flags.dryRun) {
      log(`dry run: would text ${fingerprint(to)} from ${smsFrom}: ${JSON.stringify(body)}`);
      log("dry run: no SMS sent, no provider request made");
      return 0;
    }
    try {
      const sms = await provider.sendSms(to, smsFrom, body);
      log(`test SMS ${sms.id} accepted by ${provider.name} (status ${sms.status}); accepted is not delivered: check the phone`);
      return 0;
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error;
      log(`test SMS FAILED: ${error.message}`);
      return 1;
    }
  }

  const call = { ...phone.call, attempts: flags.attempts === undefined ? TEST_CALL_ATTEMPTS : Number(flags.attempts) };
  const summary = sanitizeSummary(flags.summary ?? TEST_CALL_SUMMARY);
  if (flags.dryRun) {
    log(`dry run: ${call.attempts} attempts, one every ${call.intervalSeconds}s (start to start), ring ${call.ringSeconds}s, answering machine detection up to ${call.amdTimeoutSeconds}s, star within ${call.pressWindowSeconds}s of the answer`);
    log(`dry run: final SMS ${call.finalSms ? `from ${smsFrom} if no attempt is acknowledged` : "off"}`);
    log("dry run: the TwiML of attempt 1:");
    deps.out(buildTwiml(message, summary, conferenceName(1, deps.now())));
    log("dry run: no call placed, no provider request made");
    return 0;
  }
  const result = await escalate({ to, from: phone.from, smsFrom, message, summary, call }, { provider, now: deps.now, sleep: deps.sleep, log, ...(deps.signal === undefined ? {} : { signal: deps.signal }) });
  return result.acknowledged ? 0 : 1;
}

async function preflight(provider: PhoneProvider, from: string, smsFrom: string, log: (msg: string) => void): Promise<number> {
  const checks = smsFrom === from ? [{ number: from, voice: true, sms: true }] : [{ number: from, voice: true, sms: false }, { number: smsFrom, voice: false, sms: true }];
  let ok = true;
  for (const need of checks) {
    let caps: { voice: boolean; sms: boolean } | undefined;
    try {
      caps = await provider.ownedNumber(need.number);
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error;
      log(`PREFLIGHT FAIL: ${provider.name} answered: ${error.message}`);
      return 1;
    }
    if (caps === undefined) {
      log(`PREFLIGHT FAIL: ${need.number} is not a number on this ${provider.name} account`);
      return 1;
    }
    log(`preflight: ${need.number} is on the account, voice=${caps.voice} sms=${caps.sms}`);
    if (need.voice && !caps.voice) {
      log(`PREFLIGHT FAIL: the caller id ${need.number} cannot place calls`);
      ok = false;
    }
    if (need.sms && !caps.sms) {
      log(`PREFLIGHT FAIL: the SMS sender ${need.number} cannot send texts`);
      ok = false;
    }
  }
  if (!ok) return 1;
  log("preflight OK: secrets resolved, credentials accepted, numbers checked; no call placed, no SMS sent");
  return 0;
}
