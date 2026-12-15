// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// `wim night-watch <action> <config.json>`: the watcher (`run`), its checks and status, the decisions
// a person or a session leaves for it, a pause and snoozes, the turn-start grant, service units, and the phone path on
// its own (preflight, test-call, test-sms) so a person can prove it before anything depends on it.
// Exit codes: 0 done, 1 the provider refused, nobody acknowledged or the decision names nothing,
// 2 a usage, config or secret problem found before any provider request, 3 another run holds the
// lock, 130 interrupted.

import { homedir } from "node:os";
import { MIN_SECRET_LENGTH } from "@worldinmotion/alerts";
import { isMeshId, sanitizeForDisplay } from "@worldinmotion/protocol";
import { CALL_BOUNDS, compileRules, E164, parseConfig, secretSources, type Config, type ConfigError } from "./config.ts";
import { cannotSnooze, endOf, nextWallTime, parseDuration, pausedUntil, readControls, removePause, writePause, writeSnoozes, type Controls } from "./controls.ts";
import { escalate, Interrupted, ProviderError, sanitizeSummary, SMS_MAX, type PhoneProvider } from "./escalate.ts";
import { deliverDrop, disable, enable, type Receipt, type WatchDraft } from "./local.ts";
import { classify } from "./matchers.ts";
import { Redactor } from "./redact.ts";
import { fingerprint, resolveSecret, type RunProgram, type SecretMissing } from "./secrets.ts";
import { listenWebhook, normalize, WebhookSet, type WebhookListener } from "./sources.ts";
import { expandHome, logSalt, pidAlive, readConfigFile, readState, releaseLock, stateDirProblem, takeLock, writeDecision, type ConfigRead, type DecisionAction } from "./state.ts";
import { buildTwiml, conferenceName, credentialProblem, TwilioProvider, type TwilioCredentials } from "./twilio.ts";
import { launchdPlist, systemdUnit } from "./units.ts";
import { Watcher } from "./watch.ts";

export const NIGHT_WATCH_USAGE = [
  "wim night-watch run <config.json> [--once] [--dry-run]",
  "wim night-watch check <config.json> [--alerts <file.json>]",
  "wim night-watch status <config.json> [--json]",
  "wim night-watch escalate|demote|ack <config.json> <id>",
  "wim night-watch pause <config.json> --for <duration>|--until <HH:MM>",
  "wim night-watch resume <config.json>",
  "wim night-watch snooze <config.json> <id> --for <duration>",
  "wim night-watch unsnooze <config.json> <id>",
  "wim night-watch enable|disable <config.json>",
  "wim night-watch units <config.json> --launchd|--systemd",
  "wim night-watch preflight <config.json>",
  "wim night-watch test-call <config.json> [--dry-run] [--attempts N] [--summary <text>]",
  "wim night-watch test-sms <config.json> [--dry-run] [--summary <text>]",
].join("\n  ");
/** A test call rings twice unless --attempts says otherwise: one to let go to voicemail, one to answer. */
export const TEST_CALL_ATTEMPTS = 2;
export const TEST_CALL_SUMMARY = "Test call. No emergency.";
export const TEST_SMS_SUMMARY = "Test message. No emergency.";

export type NightWatchFlags = {
  dryRun: boolean;
  attempts?: string;
  summary?: string;
  once?: boolean;
  json?: boolean;
  alerts?: string;
  launchd?: boolean;
  systemd?: boolean;
  /** pause: until this wall-clock time, `HH:MM`. */
  until?: string;
  /** pause, snooze: for this long, as `90m`, `2h` or `1h30m`. */
  for?: string;
};

/** Where a session's grant lives on this device, or why that session cannot have one here. */
export type LocalSession = { dir: string; name: string } | { problem: string };

export type NightWatchDeps = {
  env: Record<string, string | undefined>;
  out: (line: string) => void;
  err: (line: string) => void;
  fetch: typeof fetch;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  run: RunProgram;
  /** The operating system, for the keychain source (macOS only); this process's when left out. */
  platform?: NodeJS.Platform;
  readFile: (path: string) => Promise<string>;
  signal?: AbortSignal;
  /** Replaces the Twilio provider (tests). */
  provider?: (creds: TwilioCredentials) => PhoneProvider;
  /** The absolute form of a path the person gave. */
  absolute?: (path: string) => string;
  /** Why this process cannot speak for the person (an agent's variables, no terminal), or undefined when it can. */
  notPerson?: () => string | undefined;
  /** The grant directory of the session at `address` on this device (needs the mesh). */
  local?: (address: string) => Promise<LocalSession>;
  home?: string;
  pid?: number;
  alive?: (pid: number) => boolean;
  /** This user's id, for the state directory's owner; undefined where modes are not ACLs (tests). */
  uid?: number | undefined;
  /** How to start this wim: the node binary and the script, for service units. */
  wimArgv?: readonly string[];
  /** The mesh this command was pointed at (`--mesh` or WIM_MESH), carried into service units. */
  mesh?: string;
  /** The time zone `pause --until` reads when the config has no quiet hours; this system's when left out. */
  timeZone?: string;
};

const ACTIONS = ["preflight", "test-call", "test-sms", "run", "check", "status", "escalate", "demote", "ack", "pause", "resume", "snooze", "unsnooze", "enable", "disable", "units"] as const;
type Action = (typeof ACTIONS)[number];
const PHONE_ACTIONS: ReadonlySet<string> = new Set(["preflight", "test-call", "test-sms"]);
const DECIDE: ReadonlySet<string> = new Set(["escalate", "demote", "ack"]);
/** The actions that name an incident. */
const WITH_ID: ReadonlySet<string> = new Set([...DECIDE, "snooze", "unsnooze"]);

/** A problem found before any provider request: printed as is, exit 2. */
class Refused extends Error {}
/** A usage refusal: its continuation lines are printed as they are. */
class Usage extends Refused {
  constructor() {
    super(`usage: ${NIGHT_WATCH_USAGE}`);
  }
}
/** A refusal after the config was read: printed as is, exit 1. */
class Failed extends Error {}

/** The one warning `run` gives, and goes on, when the heartbeat's token is in no secret source. */
export const HEARTBEAT_TOKEN_MISSING =
  "warning: heartbeat token missing; not pushing heartbeats. Once the monitoring side's heartbeat-missing alert is live, its never-existed case fires, so the dead-man check still catches this.";

/** A log line writer that also learns the secret values it must mask from then on. */
type Log = ((msg: string) => void) & { hide: (value: string) => void };

export async function nightWatch(positional: readonly string[], flags: NightWatchFlags, deps: NightWatchDeps): Promise<number> {
  const redactor = new Redactor();
  const log: Log = Object.assign((msg: string): void => deps.out(`${new Date(deps.now()).toISOString().replace(/\.\d{3}Z$/, "Z")} night-watch: ${redactor.apply(msg)}`), {
    hide: (value: string) => redactor.add(value),
  });
  try {
    const action = checkUsage(positional, flags);
    const configPath = positional[1]!;
    const config = await loadConfig(configPath, deps);
    if (PHONE_ACTIONS.has(action)) return await perform(action, config, flags, deps, log);
    const abs = deps.absolute?.(configPath) ?? configPath;
    switch (action) {
      case "run":
        return await runWatch(config, abs, flags, deps, log);
      case "check":
        return await check(config, flags, deps);
      case "status":
        return await status(config, flags, deps);
      case "enable":
      case "disable":
        return await grant(action, config, deps);
      case "units":
        return units(abs, flags, deps);
      case "pause":
      case "resume":
        return await pauseOrResume(action, config, flags, deps);
      case "snooze":
      case "unsnooze":
        return await snoozeOrNot(action, positional[2]!, config, flags, deps);
      default:
        return await decide(action as DecisionAction, positional[2]!, config, deps);
    }
  } catch (error) {
    if (error instanceof Refused || error instanceof Failed) {
      for (const [i, line] of error.message.split("\n").entries()) deps.err(redactor.apply(error instanceof Usage && i > 0 ? line : `wim night-watch: ${line}`));
      return error instanceof Refused ? 2 : 1;
    }
    if (error instanceof Interrupted) {
      log("interrupted; exiting");
      return 130;
    }
    // A bug's error goes on to the caller, which prints it: masked like every other line.
    if (error instanceof Error) {
      error.message = redactor.apply(error.message);
      error.stack = redactor.apply(String(error.stack));
    }
    throw error;
  }
}

function checkUsage(positional: readonly string[], flags: NightWatchFlags): Action {
  const action = ACTIONS.find((a) => a === positional[0]);
  if (action === undefined || positional.length !== (WITH_ID.has(action) ? 3 : 2)) throw new Usage();
  const allowed: Record<Action, readonly (keyof NightWatchFlags)[]> = {
    preflight: [],
    "test-call": ["dryRun", "attempts", "summary"],
    "test-sms": ["dryRun", "summary"],
    run: ["once", "dryRun"],
    check: ["alerts"],
    status: ["json"],
    escalate: [],
    demote: [],
    ack: [],
    pause: ["until", "for"],
    resume: [],
    snooze: ["for"],
    unsnooze: [],
    enable: [],
    disable: [],
    units: ["launchd", "systemd"],
  };
  const flagName = (k: string): string => `--${k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;
  for (const [k, v] of Object.entries(flags)) {
    if (v === undefined || v === false) continue;
    if (!allowed[action].includes(k as keyof NightWatchFlags)) throw new Refused(`${flagName(k)} is not an option of ${action}`);
  }
  if (action === "units" && flags.launchd === flags.systemd) throw new Refused("units takes one of --launchd and --systemd");
  if (flags.attempts !== undefined) {
    const { min, max } = CALL_BOUNDS.attempts;
    if (!/^\d{1,2}$/.test(flags.attempts) || Number(flags.attempts) < min || Number(flags.attempts) > max) throw new Refused(`--attempts takes a whole number from ${min} to ${max}`);
  }
  if (flags.summary !== undefined && sanitizeSummary(flags.summary) === "") throw new Refused("--summary is empty");
  if (action === "pause" && (flags.until === undefined) === (flags.for === undefined)) throw new Refused("pause takes one of --for and --until");
  if (action === "snooze" && flags.for === undefined) throw new Refused("snooze takes --for");
  if (flags.until !== undefined && !/^([01]\d|2[0-3]):[0-5]\d$/.test(flags.until)) throw new Refused("--until takes a time of day as HH:MM, 00:00 to 23:59");
  if (flags.for !== undefined && parseDuration(flags.for) === undefined) throw new Refused("--for takes a length as 90m, 2h or 1h30m");
  if (WITH_ID.has(action) && !/^[0-9a-f]{10}$/.test(positional[2]!)) throw new Refused(`${JSON.stringify(positional[2])} is not an incident id (10 hex digits, from wim night-watch status)`);
  return action;
}

async function loadConfig(path: string, deps: NightWatchDeps): Promise<Config> {
  let got: ConfigRead;
  try {
    // Where the file is on disk (the CLI says), it must be this user's to change alone, and the
    // text parsed is read from the very file checked.
    got = deps.absolute !== undefined ? await readConfigFile(deps.absolute(path), "uid" in deps ? deps.uid : process.getuid?.()) : { text: await deps.readFile(path) };
  } catch (error) {
    throw new Refused(`cannot read the config ${path}: ${(error as NodeJS.ErrnoException).code ?? (error as Error).message}`);
  }
  if ("problem" in got) throw new Refused(`the config ${path} is refused: ${got.problem}`);
  const text = got.text;
  try {
    return parseConfig(text);
  } catch (error) {
    // parseConfig throws only ConfigError: JSON and the schema are both parsed without throwing.
    throw new Refused(`the config ${path} is refused:\n${(error as ConfigError).message}`);
  }
}

/** A secret getter, and the fingerprint it logs values by. */
type Getter = ((name: string) => Promise<string>) & { fp: (value: string) => string };

/** A secret by name from the config's sources, logged by fingerprint only; missing is a Refused. */
async function secretGetter(config: Config, deps: NightWatchDeps, log: Log): Promise<Getter> {
  const sources = secretSources(config, deps.env, deps.run, deps.platform);
  const salt = await logSalt(await stateDirOf(config, deps));
  const fp = (value: string): string => fingerprint(value, salt);
  return Object.assign(async (name: string): Promise<string> => {
    try {
      const got = await resolveSecret(name, sources, log);
      log.hide(got.value);
      log(`secret ${name}: from ${got.source} (${fp(got.value)})`);
      return got.value;
    } catch (error) {
      // resolveSecret throws only SecretMissing: a source answers a miss or a failure, never throws.
      throw new Refused((error as SecretMissing).message);
    }
  }, { fp });
}

/** Every secret the phone needs, by name, from the config's sources. Logs where each came from, never a value. */
async function phoneSecrets(config: Config, deps: NightWatchDeps, log: Log): Promise<{ to: string; creds: TwilioCredentials; fp: (value: string) => string }> {
  const get = await secretGetter(config, deps, log);
  const { toSecret, credentials } = config.phone;
  const to = await get(toSecret);
  // Also without its +, as some error texts quote a number.
  log.hide(to.slice(1));
  if (!E164.test(to)) throw new Refused(`the secret ${toSecret} is not an E.164 number (${get.fp(to)})`);
  const creds = { accountSid: await get(credentials.accountSid), keySid: await get(credentials.keySid), keySecret: await get(credentials.keySecret) };
  const problem = credentialProblem(creds);
  if (problem !== undefined) throw new Refused(`the Twilio credentials are malformed: ${problem}`);
  return { to, creds, fp: get.fp };
}

async function perform(action: string, config: Config, flags: NightWatchFlags, deps: NightWatchDeps, log: Log): Promise<number> {
  // A test call or text reaches the person's phone: the person's to start, like enable. Preflight
  // places nothing, so it stays open.
  if (action !== "preflight") {
    const why = deps.notPerson === undefined ? "this wim cannot tell" : deps.notPerson();
    if (why !== undefined) throw new Refused(`only the person can run ${action}, at a terminal: ${why}`);
  }
  const phone = config.phone;
  const smsFrom = phone.smsFrom ?? phone.from;
  const message = sanitizeSummary(phone.message);
  const { to, creds, fp } = await phoneSecrets(config, deps, log);
  log(`destination ${fp(to)}; caller id ${phone.from}; texts from ${smsFrom}`);
  const provider = deps.provider?.(creds) ?? new TwilioProvider(creds, { fetch: deps.fetch, now: deps.now });

  if (action === "preflight") return await preflight(provider, phone.from, smsFrom, log);

  if (action === "test-sms") {
    const body = `${message} ${sanitizeSummary(flags.summary ?? TEST_SMS_SUMMARY)}`.slice(0, SMS_MAX);
    if (flags.dryRun) {
      log(`dry run: would text ${fp(to)} from ${smsFrom}: ${JSON.stringify(body)}`);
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

/** The state directory the config names, `~` expanded. */
/** The state directory, refused unless it is this user's alone (stateDirProblem). */
async function stateDirOf(config: Config, deps: NightWatchDeps): Promise<string> {
  const dir = expandHome(config.stateDir, deps.home ?? homedir());
  const problem = await stateDirProblem(dir, "uid" in deps ? deps.uid : process.getuid?.());
  if (problem !== undefined) throw new Refused(`the state directory ${dir} is refused: ${problem}`);
  return dir;
}

/** The session's grant directory, refused when the config names no session or it is not on this device. */
async function localSession(config: Config, deps: NightWatchDeps): Promise<{ dir: string; name: string; address: string }> {
  const to = config.session?.to;
  if (to === undefined) throw new Refused("the config names no session (session.to)");
  const got = (await deps.local?.(to)) ?? { problem: "this wim cannot reach a mesh" };
  if ("problem" in got) throw new Refused(`session ${to}: ${got.problem}`);
  // The grant's key is in it: refused unless it is this user's alone, as the state directory is.
  const problem = await stateDirProblem(got.dir, "uid" in deps ? deps.uid : process.getuid?.());
  if (problem !== undefined) throw new Refused(`session ${to}: its night watch directory ${got.dir} is refused: ${problem}`);
  return { ...got, address: to };
}

async function runWatch(config: Config, configPath: string, flags: NightWatchFlags, deps: NightWatchDeps, log: Log): Promise<number> {
  const stateDir = await stateDirOf(config, deps);
  const holder = await takeLock(stateDir, deps.pid ?? process.pid, deps.alive ?? pidAlive);
  if (holder !== undefined) {
    deps.err(`wim night-watch: another run holds ${stateDir}/run.lock (pid ${holder})`);
    return 3;
  }
  const listeners: WebhookListener[] = [];
  let watcher: Watcher | undefined;
  try {
    const get = await secretGetter(config, deps, log);
    const secrets = new Map<string, string>();
    const names = [...config.sources.flatMap((s) => (s.type === "alertmanager-webhook" ? [s.tokenSecret] : s.bearerSecret === undefined ? [] : [s.bearerSecret])), ...(config.health === undefined ? [] : [config.health.pingUrlSecret])];
    for (const n of names) if (!secrets.has(n)) secrets.set(n, await get(n));
    // The heartbeat token is the one secret whose absence does not stop the run: the receiver's
    // silence alert covers a watcher that never pushed. A dry run never pushes, so never needs it.
    let watchConfig = config;
    if (config.heartbeat !== undefined && !flags.dryRun) {
      try {
        secrets.set(config.heartbeat.tokenSecret, await get(config.heartbeat.tokenSecret));
      } catch {
        // The getter throws only a Refused for a secret no source holds; it has logged where it looked.
        log(HEARTBEAT_TOKEN_MISSING);
        watchConfig = { ...config };
        delete watchConfig.heartbeat;
      }
    }
    let phone: { provider: PhoneProvider; to: string } | undefined;
    if (flags.dryRun) log("dry run: pages are logged, never placed; no provider request is made");
    else {
      const { to, creds } = await phoneSecrets(config, deps, log);
      phone = { to, provider: deps.provider?.(creds) ?? new TwilioProvider(creds, { fetch: deps.fetch, now: deps.now }) };
    }
    let deliver: ((draft: WatchDraft) => Promise<Receipt>) | undefined;
    if (config.session !== undefined) {
      const { dir, address } = await localSession(config, deps);
      const receiptMs = config.session.receiptSeconds * 1000;
      // A dry run writes no drop: the session would take it, start a turn and spend its quota.
      deliver = flags.dryRun
        ? (draft) => {
            log(`dry run: no ${draft.event} drop written to session ${address} (${draft.entries.length + draft.more} alert(s)); taken as if it started a turn`);
            return Promise.resolve("turn");
          }
        : (draft) => deliverDrop(dir, draft, receiptMs, { now: deps.now, sleep: deps.sleep });
      log(`session ${address}: alerts to confirm and scheduled prompts go there (receipt within ${config.session.receiptSeconds}s, else a call)`);
    }
    const webhooks = new Map<string, WebhookSet>();
    for (const s of config.sources) {
      if (s.type !== "alertmanager-webhook") continue;
      // The same rule as wim alerts: a token that is short or not one header word is refused.
      const token = secrets.get(s.tokenSecret)!;
      if (token.length < MIN_SECRET_LENGTH || !/^[\x21-\x7e]+$/.test(token)) throw new Refused(`source ${s.name}: the secret ${s.tokenSecret} must hold at least ${MIN_SECRET_LENGTH} printable ASCII characters, with no spaces`);
      const set = new WebhookSet(s.name, s.staleMinutes * 60_000, log);
      let tls: { cert: string; key: string } | undefined;
      if (s.tls !== undefined) {
        try {
          tls = { cert: await deps.readFile(s.tls.certPath), key: await deps.readFile(s.tls.keyPath) };
        } catch (error) {
          throw new Refused(`source ${s.name}: cannot read its TLS files: ${(error as NodeJS.ErrnoException).code ?? (error as Error).message}`);
        }
      }
      const l = await listenWebhook(set, s.listen, token, deps.now, tls);
      listeners.push(l);
      webhooks.set(s.name, set);
      log(`source ${s.name}: listening at ${l.url}`);
    }
    const { state, problem } = await readState(stateDir);
    if (problem !== undefined) log(problem);
    watcher = new Watcher({
      config: watchConfig,
      configPath,
      stateDir,
      state,
      now: deps.now,
      sleep: deps.sleep,
      log,
      fetch: deps.fetch,
      secret: (n) => Promise.resolve(secrets.get(n)!),
      webhooks,
      ...(phone === undefined ? {} : { phone }),
      ...(deliver === undefined ? {} : { deliver }),
      ...(deps.signal === undefined ? {} : { signal: deps.signal }),
    });
    log(`watching ${config.sources.length} source(s) with ${config.rules.length} rule(s); state in ${stateDir}`);
    for (;;) {
      await watcher.tick();
      if (flags.once === true) {
        await watcher.idle();
        log("one pass done");
        return 0;
      }
      await deps.sleep(config.tickSeconds * 1000);
    }
  } finally {
    for (const l of listeners) await l.close();
    // Pages under way see the same signal and end; their outcome is saved before the lock goes.
    await watcher?.idle();
    await releaseLock(stateDir);
  }
}

async function check(config: Config, flags: NightWatchFlags, deps: NightWatchDeps): Promise<number> {
  deps.out(`config OK: ${config.sources.length} source(s), ${config.rules.length} rule(s), ${config.schedules.length} schedule(s), session ${config.session?.to ?? "none"}`);
  if (flags.alerts === undefined) return 0;
  let samples: unknown;
  try {
    samples = JSON.parse(await deps.readFile(flags.alerts));
  } catch (error) {
    throw new Refused(`cannot read the sample alerts ${flags.alerts}: ${(error as NodeJS.ErrnoException).code ?? (error as Error).message}`);
  }
  if (!Array.isArray(samples)) throw new Refused(`${flags.alerts} must hold a JSON list of {"source", "labels", "value", "summary"} objects`);
  const rules = compileRules(config);
  for (const [i, raw] of samples.entries()) {
    const s = (typeof raw === "object" && raw !== null ? raw : {}) as { source?: unknown; labels?: unknown; value?: unknown; summary?: unknown };
    const labels = (typeof s.labels === "object" && s.labels !== null ? s.labels : {}) as Record<string, unknown>;
    const str = (v: unknown): string => (typeof v === "string" ? v : "");
    const alert = normalize(typeof s.source === "string" ? s.source : "sample", str(labels["alertname"]), str(labels["severity"]), labels, str(s.summary), typeof s.value === "number" ? s.value : undefined);
    const c = classify(rules, alert);
    deps.out(`${i}: ${alert.source}/${alert.name || "(no alertname)"} -> ${c === undefined ? "ignore (no rule matches)" : `${c.class} (rule ${c.rule})`}`);
  }
  return 0;
}

const iso = (ms: number): string => new Date(ms).toISOString();

/** The pause and the snoozes in force at `now`, each with the end the watcher holds it to. */
function inForce(controls: Controls, config: Config, now: number): { paused?: number; snoozes: Array<{ key: string; id: string; until: number }> } {
  const paused = pausedUntil(controls, config, now);
  const snoozes = Object.entries(controls.snoozes)
    .map(([key, s]) => ({ key, id: s.id, until: endOf(s, config.snoozeMaxHours, now) }))
    .filter((s) => s.until > now);
  return { ...(paused === undefined ? {} : { paused }), snoozes };
}

async function status(config: Config, flags: NightWatchFlags, deps: NightWatchDeps): Promise<number> {
  const stateDir = await stateDirOf(config, deps);
  const { state, problem } = await readState(stateDir);
  const now = deps.now();
  const controls = await readControls(stateDir);
  const { paused, snoozes } = inForce(controls, config, now);
  if (flags.json === true) {
    // The state as the watcher keeps it, and why it is empty when the file does not parse, so a
    // broken state file does not read as a watcher that never ran; then the pause and snoozes in force.
    deps.out(JSON.stringify({ ...state, ...(problem === undefined ? {} : { problem }), ...(paused === undefined ? {} : { paused }), ...(snoozes.length === 0 ? {} : { snoozes }) }));
    return 0;
  }
  if (problem !== undefined) deps.out(problem);
  for (const p of controls.problems) deps.out(p);
  const age = state.heartbeat === 0 ? undefined : Math.round((now - state.heartbeat) / 1000);
  deps.out(age === undefined ? "watcher: never ran" : `watcher: last pass ${age}s ago${age > config.tickSeconds * 3 + 60 ? " (NOT RUNNING?)" : ""}`);
  if (paused !== undefined) deps.out(`paused until ${iso(paused)}: new pages wait (wim night-watch resume ends it)`);
  for (const s of snoozes) deps.out(`snoozed until ${iso(s.until)}: incident ${s.id}'s alert (wim night-watch unsnooze ends it)`);
  for (const s of config.sources) {
    // Own entries only: a source may be named `constructor`.
    const st = Object.hasOwn(state.sources, s.name) ? state.sources[s.name] : undefined;
    deps.out(`source ${s.name}: ${st === undefined ? "not read yet" : st.failures > 0 ? `${st.failures} failure(s) in a row: ${st.lastError}` : `ok, ${st.firing} firing`}`);
  }
  const open = Object.values(state.incidents).filter((i) => i.firing || ["confirming", "waiting", "paging"].includes(i.status));
  deps.out(`incidents: ${open.length} open; ${state.morning.length} on the morning list; ${state.ignored} ignored`);
  for (const i of open) {
    const until = i.deadline ?? i.heldUntil;
    deps.out(`  ${i.id} ${i.class} ${i.status}${until === undefined ? "" : ` until ${iso(until)}`} ${i.source}/${i.name}: ${i.summary}`);
  }
  if (state.lastPage !== undefined) deps.out(`last page: ${new Date(state.lastPage.at).toISOString()} ${state.lastPage.outcome}`);
  return 0;
}

async function decide(action: DecisionAction, id: string, config: Config, deps: NightWatchDeps): Promise<number> {
  const stateDir = await stateDirOf(config, deps);
  const { state } = await readState(stateDir);
  const inc = Object.values(state.incidents).find((i) => i.id === id);
  if (inc === undefined) throw new Failed(`no incident ${id} (see wim night-watch status)`);
  // The watcher ignores every decision about a wake; saying so beats a decision that silently does nothing.
  if (inc.class === "wake") throw new Failed(`incident ${id} is a wake: ${action} cannot stop or change it. Only the key press on the call stops a ringing wake.`);
  const why = deps.notPerson === undefined ? "this wim cannot tell" : deps.notPerson();
  const by = why === undefined ? "person" : "agent";
  await writeDecision(stateDir, { v: 1, action, id, by, at: deps.now() });
  deps.out(`${action} ${id} recorded as ${by === "person" ? "the person's" : `an agent's (${why})`}; the running watcher applies it within ${config.tickSeconds}s`);
  if (by === "agent" && action !== "escalate") deps.out("an agent's ack or demote applies only to an agent-confirm alert no call has started for");
  return 0;
}

/** Why this process cannot speak for the person, or undefined when it can. */
const notPersonWhy = (deps: NightWatchDeps): string | undefined => (deps.notPerson === undefined ? "this wim cannot tell" : deps.notPerson());

/**
 * `pause` holds every page that would start until a time; `resume` ends it. A pause keeps the
 * person from being phoned, so it is the person's to set; resuming only pages sooner, so anyone may.
 */
async function pauseOrResume(action: "pause" | "resume", config: Config, flags: NightWatchFlags, deps: NightWatchDeps): Promise<number> {
  const stateDir = await stateDirOf(config, deps);
  const now = deps.now();
  if (action === "resume") {
    const paused = pausedUntil(await readControls(stateDir), config, now);
    await removePause(stateDir);
    deps.out(paused === undefined ? "night watch was not paused" : `night watch resumed: held alerts that still fire page within ${config.tickSeconds}s`);
    return 0;
  }
  const why = notPersonWhy(deps);
  if (why !== undefined) throw new Refused(`only the person can pause night watch, at a terminal: ${why}`);
  const max = config.pauseMaxHours * 3_600_000;
  const tz = config.quietHours?.timezone ?? deps.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const until = flags.for === undefined ? nextWallTime(flags.until!, now, tz, max) : now + parseDuration(flags.for)!;
  if (until === undefined || until - now > max) {
    throw new Refused(`a pause lasts at most ${config.pauseMaxHours} hour(s) (pauseMaxHours in the config)${flags.until === undefined ? "" : `, and ${flags.until} in ${tz} is further away`}`);
  }
  await writePause(stateDir, { v: 1, at: now, until });
  deps.out(`night watch paused until ${iso(until)}${flags.until === undefined ? "" : ` (${flags.until} in ${tz})`}: new pages wait until then, and go out if their alert still fires`);
  deps.out(`a page under way goes on, and only the key press on the call stops a ringing wake; wim night-watch resume ends the pause sooner. The running watcher applies it within ${config.tickSeconds}s`);
  return 0;
}

/**
 * `snooze` holds the pages of one incident's alert (its source, name and labels) for a while,
 * including a new incident of the same alert; `unsnooze` ends it. Like a pause, a snooze is the
 * person's; ending one only pages sooner, so anyone may.
 */
async function snoozeOrNot(action: "snooze" | "unsnooze", id: string, config: Config, flags: NightWatchFlags, deps: NightWatchDeps): Promise<number> {
  const stateDir = await stateDirOf(config, deps);
  const now = deps.now();
  const controls = await readControls(stateDir);
  const { state } = await readState(stateDir);
  const inc = Object.values(state.incidents).find((i) => i.id === id);
  if (action === "unsnooze") {
    const keys = Object.entries(controls.snoozes)
      .filter(([key, s]) => s.id === id || key === inc?.key)
      .map(([key]) => key);
    if (keys.length === 0) throw new Failed(`incident ${id} is not snoozed (see wim night-watch status)`);
    const left = { ...controls.snoozes };
    for (const k of keys) delete left[k];
    await writeSnoozes(stateDir, left, now);
    deps.out(`incident ${id} unsnoozed: if it is held and still fires, it pages within ${config.tickSeconds}s`);
    return 0;
  }
  const why = notPersonWhy(deps);
  if (why !== undefined) throw new Refused(`only the person can snooze an alert, at a terminal: ${why}`);
  if (inc === undefined) throw new Failed(`no incident ${id} (see wim night-watch status)`);
  const refusal = cannotSnooze(inc, config);
  if (refusal !== undefined) throw new Failed(`incident ${id} cannot be snoozed: ${refusal}`);
  if (inc.status === "paging") {
    throw new Failed(`incident ${id} is being paged now, and a snooze never stops a page under way: ${inc.class === "wake" ? "only the key press on the call stops a ringing wake" : `ack it to stop the calls (wim night-watch ack ${id})`}`);
  }
  const ms = parseDuration(flags.for!)!;
  if (ms > config.snoozeMaxHours * 3_600_000) throw new Refused(`a snooze lasts at most ${config.snoozeMaxHours} hour(s) (snoozeMaxHours in the config)`);
  await writeSnoozes(stateDir, { ...controls.snoozes, [inc.key]: { id, at: now, until: now + ms } }, now);
  deps.out(`incident ${id} (${inc.source}/${inc.name}) snoozed until ${iso(now + ms)}: its new pages wait until then, and go out if it still fires`);
  deps.out(`a page under way goes on; wim night-watch unsnooze ${id} ends the snooze sooner. The running watcher applies it within ${config.tickSeconds}s`);
  return 0;
}

async function grant(action: "enable" | "disable", config: Config, deps: NightWatchDeps): Promise<number> {
  const { dir, name, address } = await localSession(config, deps);
  if (action === "disable") {
    deps.out((await disable(dir)) ? `night watch can no longer start turns in ${address}` : `night watch was not enabled for ${address}`);
    return 0;
  }
  const why = deps.notPerson === undefined ? "this wim cannot tell" : deps.notPerson();
  if (why !== undefined) throw new Refused(`only the person can enable night watch, at a terminal: ${why}`);
  const cap = await enable(dir, name, deps.now());
  deps.out(`night watch may now start turns in ${address}: at most ${cap.perHour} an hour and ${cap.perDay} a day; any earlier grant is replaced`);
  return 0;
}

function units(configPath: string, flags: NightWatchFlags, deps: NightWatchDeps): number {
  if (deps.mesh !== undefined && !isMeshId(deps.mesh)) throw new Refused("--mesh or WIM_MESH is not a mesh id");
  // A service has neither this shell's WIM_MESH nor its flags, so the mesh goes in its argv.
  const argv = [...(deps.wimArgv ?? ["wim"]), "night-watch", "run", configPath, ...(deps.mesh === undefined ? [] : ["--mesh", deps.mesh])];
  // Neither format escapes a line break, and the terminal shows invisible characters escaped, so the
  // printed unit would name another file: any argument, or the log path, that display would change
  // is refused, not printed.
  const log = `${deps.home ?? homedir()}/Library/Logs/wim-night-watch.log`;
  if ([...argv, ...(flags.launchd === true ? [log] : [])].some((a) => /[\p{Cc}\p{Zl}\p{Zp}]/u.test(a) || sanitizeForDisplay(a) !== a)) {
    throw new Refused("a service argument (the config path, the wim command or the home directory) has a control or invisible character; use a path without one");
  }
  if (flags.launchd === true) {
    deps.out(launchdPlist(argv, log));
    deps.err("wim night-watch: printed, not installed. Review it, save it as ~/Library/LaunchAgents/dev.worldinmotion.night-watch.plist and load it with launchctl bootstrap gui/$(id -u) <that file>.");
    deps.err('wim night-watch: list the keychain source first in secrets. A launch agent\'s PATH has no gcloud: a gsm source needs "gcloud" set to its absolute path (command -v gcloud).');
  } else {
    deps.out(systemdUnit(argv));
    deps.err("wim night-watch: printed, not installed. Review it, save it as ~/.config/systemd/user/wim-night-watch.service, then systemctl --user enable --now wim-night-watch.");
  }
  return 0;
}
