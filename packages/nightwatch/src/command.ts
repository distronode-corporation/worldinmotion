// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// `wim night-watch <action> <config.json>`: the watcher (`run`), its checks and status, the decisions
// a person or a session leaves for it, a pause and snoozes, the turn-start grant, service units and the
// service itself (`service install|uninstall|status`, service.ts), and the phone path on
// its own (preflight, test-call, test-sms) so a person can prove it before anything depends on it.
// Exit codes: 0 done, 1 the provider refused, nobody acknowledged or the decision names nothing,
// 2 a usage, config or secret problem found before any provider request, 3 another run holds the
// lock, 130 interrupted.

import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute, posix, win32 } from "node:path";
import { MIN_SECRET_LENGTH } from "@worldinmotion/alerts";
import { isMeshId, sanitizeForDisplay } from "@worldinmotion/protocol";
import { CALL_BOUNDS, compileRules, E164, parseConfig, secretSources, type Config, type ConfigError } from "./config.ts";
import { cannotSnooze, endOf, nextWallTime, parseDuration, pausedUntil, readControls, removePause, SNOOZES_MAX, writePause, writeSnoozes, type Controls } from "./controls.ts";
import { escalate, Interrupted, ProviderError, sanitizeSummary, SMS_MAX, type PhoneProvider } from "./escalate.ts";
import { checkinGrant, checkinPolicy, checkinText, intervalAt, nextMark, type Arrivals } from "./checkin.ts";
import { checkinOutcome, deliverDrop, disable, enable, readCapability, settleCheckin, type Receipt, type WatchDraft } from "./local.ts";
import { classify } from "./matchers.ts";
import { Redactor } from "./redact.ts";
import { fingerprint, resolveSecret, type RunProgram, type SecretMissing } from "./secrets.ts";
import { listenWebhook, normalize, WebhookSet, type WebhookListener } from "./sources.ts";
import { expandHome, logSalt, pidAlive, readConfigFile, readState, releaseLock, stateDirProblem, takeLock, writeDecision, type ConfigRead, type DecisionAction, type Incident } from "./state.ts";
import { buildTwiml, conferenceName, credentialProblem, TwilioProvider, type TwilioCredentials } from "./twilio.ts";
import { launchdPlist, systemdUnit } from "./units.ts";
import { argvProblem, inspect, installPlan, perform as performSteps, preview, recorded, SERVICE_PLATFORMS, serviceLocation, StepFailed, SYSTEMCTL, uninstallPlan, windowsUser, type Found, type Launch, type ServicePlatform, type ServiceSystem, type ServiceWhere } from "./service.ts";
import { Watcher, type WatcherDeps } from "./watch.ts";

export const NIGHT_WATCH_USAGE = [
  "wim night-watch run <config.json> [--once] [--dry-run]",
  "wim night-watch check <config.json> [--alerts <file.json>]",
  "wim night-watch status <config.json> [--json]",
  "wim night-watch escalate|demote|ack <config.json> <id>",
  "wim night-watch pause <config.json> --for <duration>|--until <HH:MM>",
  "wim night-watch resume <config.json>",
  "wim night-watch snooze <config.json> <id> --for <duration>",
  "wim night-watch unsnooze <config.json> <id>",
  "wim night-watch enable|disable <config.json> [--session <name@device>]",
  "wim night-watch units <config.json> --launchd|--systemd",
  "wim night-watch service install <config.json> [--dry-run] [--wim <path>]",
  "wim night-watch service uninstall [--dry-run]",
  "wim night-watch service status [--json]",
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
  /** enable and disable: the session the person confirmed; the grant changes only if the config names it. */
  session?: string;
  /** The standalone wim a service runs (`service install --wim`). */
  wim?: string;
  /** pause: until this wall-clock time, `HH:MM`. */
  until?: string;
  /** pause, snooze: for this long, as `90m`, `2h` or `1h30m`. */
  for?: string;
};

/** Where a session's grant lives on this device, or why that session cannot have one here. */
export type LocalSession =
  | {
      dir: string;
      name: string;
      /** What waits in the running session of that name for a check-in; undefined while none runs. */
      arrivals?: () => Promise<Arrivals | undefined>;
    }
  | { problem: string };

export type NightWatchDeps = {
  env: Record<string, string | undefined>;
  out: (line: string) => void;
  err: (line: string) => void;
  fetch: typeof fetch;
  now: () => number;
  /** Milliseconds on a clock that never goes back, for how long something took. */
  steady: () => number;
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
  /**
   * The standalone wim a service runs: the Node.js binary and wim.mjs, found from `--wim` or else
   * from this wim or the one on PATH; a string says why there is none.
   */
  launch?: (wim: string | undefined) => Promise<Launch | string>;
  /** The files and programs `service` uses (realServiceSystem). */
  service?: ServiceSystem;
  /** Asks the person at the terminal; the answer typed. */
  prompt?: (question: string) => Promise<string>;
  /**
   * The wim state directory this command uses, and the one a service would: a service starts
   * without this shell's WIM_HOME, CLAUDE_CONFIG_DIR and XDG_CONFIG_HOME. A session's grant is in it.
   */
  wimHomes?: { now: string; service: string };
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
    if (positional[0] === "service") return await service(positional, flags, deps);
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
        return await grant(action, config, flags, deps);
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
  } catch (caught) {
    // A service manager that cannot be read (service.ts) is a refusal by the provider's rule: exit 1.
    const error = caught instanceof StepFailed ? new Failed(caught.message) : caught;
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
    enable: ["session"],
    disable: ["session"],
    units: ["launchd", "systemd"],
  };
  onlyFlags(flags, allowed[action], action);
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

const flagName = (k: string): string => `--${k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;

/** Refuses any flag set that `action` does not take. */
function onlyFlags(flags: NightWatchFlags, allowed: readonly (keyof NightWatchFlags)[], action: string): void {
  for (const [k, v] of Object.entries(flags)) {
    if (v === undefined || v === false) continue;
    if (!allowed.includes(k as keyof NightWatchFlags)) throw new Refused(`${flagName(k)} is not an option of ${action}`);
  }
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
    log(`dry run: ${call.attempts} attempts, one every ${call.intervalSeconds}s (start to start), ring ${call.ringSeconds}s, no answering machine detection, star within ${call.pressWindowSeconds}s of the answer`);
    log(`dry run: final SMS ${call.finalSms ? `from ${smsFrom} if no attempt is acknowledged` : "off"}`);
    log("dry run: the TwiML of attempt 1:");
    deps.out(buildTwiml(message, summary, conferenceName(1, deps.now())));
    log("dry run: no call placed, no provider request made");
    return 0;
  }
  const result = await escalate({ to, from: phone.from, smsFrom, message, summary, call }, { provider, steady: deps.steady, sleep: deps.sleep, log, ...(deps.signal === undefined ? {} : { signal: deps.signal }) });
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
async function localSession(config: Config, deps: NightWatchDeps): Promise<{ dir: string; name: string; address: string; arrivals?: () => Promise<Arrivals | undefined> }> {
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
    let deliver: WatcherDeps["deliver"];
    let checkins: WatcherDeps["checkins"];
    if (config.session !== undefined) {
      const { dir, address, arrivals: waiting } = await localSession(config, deps);
      const receiptMs = config.session.receiptSeconds * 1000;
      // A dry run writes no drop: the session would take it, start a turn and spend its quota.
      deliver = flags.dryRun
        ? (draft) => {
            log(`dry run: no ${draft.event} drop written to session ${address} (${draft.entries.length + draft.more} alert(s)); taken as if it started a turn`);
            return Promise.resolve("turn");
          }
        : (draft, id) => deliverDrop(dir, draft, receiptMs, { now: deps.now, steady: deps.steady, sleep: deps.sleep }, id);
      log(`session ${address}: alerts to confirm and scheduled prompts go there (receipt within ${config.session.receiptSeconds}s, else a call)`);
      const { checkin, quietHours } = config;
      if (checkin !== undefined && quietHours !== undefined) {
        log(`to ${address}: ${checkinText(checkin, quietHours)}`);
        checkins = {
          arrivals: async () => {
            const cap = await readCapability(dir);
            if (cap === undefined) return `night watch is not enabled for ${address} (wim night-watch enable)`;
            if (cap.checkin?.policy !== checkinPolicy(checkin, quietHours)) return `the grant for ${address} was not made for these check-ins (run wim night-watch enable again)`;
            return (await waiting?.()) ?? `no session runs as ${address}`;
          },
          // Settling takes back a drop that still waits: a dry run only looks.
          settle: (id) => (flags.dryRun ? checkinOutcome(dir, id) : settleCheckin(dir, id, deps.pid, deps.alive)),
        };
      }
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
      steady: deps.steady,
      sleep: deps.sleep,
      log,
      fetch: deps.fetch,
      secret: (n) => Promise.resolve(secrets.get(n)!),
      webhooks,
      ...(phone === undefined ? {} : { phone }),
      ...(deliver === undefined ? {} : { deliver }),
      ...(checkins === undefined ? {} : { checkins }),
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

/**
 * The pause and the snoozes in force at `now`, each with the end the watcher holds it to. A snooze
 * the watcher ignores (its alert became a source's required alert since, say) is not in force.
 */
function inForce(controls: Controls, config: Config, incidents: Record<string, Incident>, now: number): { paused?: number; snoozes: Array<{ key: string; id: string; until: number }> } {
  const paused = pausedUntil(controls, config, now);
  const snoozes = Object.entries(controls.snoozes)
    .filter(([key]) => cannotSnooze(Object.hasOwn(incidents, key) ? incidents[key]! : { key, name: "", source: "" }, config) === undefined)
    .map(([key, s]) => ({ key, id: s.id, until: endOf(s, config.snoozeMaxHours, now) }))
    .filter((s) => s.until > now);
  return { ...(paused === undefined ? {} : { paused }), snoozes };
}

async function status(config: Config, flags: NightWatchFlags, deps: NightWatchDeps): Promise<number> {
  const stateDir = await stateDirOf(config, deps);
  const { state, problem } = await readState(stateDir);
  const now = deps.now();
  const controls = await readControls(stateDir);
  const { paused, snoozes } = inForce(controls, config, state.incidents, now);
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
  if (config.checkin !== undefined && config.quietHours !== undefined) {
    const at = intervalAt(now, config.checkin, config.quietHours);
    const last = state.checkin?.last;
    deps.out(`check-ins: ${at.night ? "night" : "day"}, every ${at.minutes} min, next ${iso(nextMark(now, config.checkin, config.quietHours))}; last ${last === undefined ? "none yet" : `${iso(last.at)}: ${last.outcome}`}`);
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
    deps.out(paused === undefined ? "night watch was not paused" : `night watch resumed: held alerts that still fire, and that no snooze holds, page within ${config.tickSeconds}s`);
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
    deps.out(`incident ${id} unsnoozed: if it is held, still fires and is not paused, it pages within ${config.tickSeconds}s`);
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
  // The file keeps at most SNOOZES_MAX: a new one that would not be kept is refused, not dropped unsaid.
  const others = Object.entries(controls.snoozes).filter(([key, s]) => key !== inc.key && s.until > now);
  if (others.length >= SNOOZES_MAX) throw new Failed(`${others.length} alerts are snoozed already, the most night watch keeps (${SNOOZES_MAX}): unsnooze one first`);
  await writeSnoozes(stateDir, { ...controls.snoozes, [inc.key]: { id, at: now, until: now + ms } }, now);
  deps.out(`incident ${id} (${inc.source}/${inc.name}) snoozed until ${iso(now + ms)}: its new pages wait until then, and go out if it still fires`);
  deps.out(`a page under way goes on; wim night-watch unsnooze ${id} ends the snooze sooner. The running watcher applies it within ${config.tickSeconds}s`);
  return 0;
}

async function grant(action: "enable" | "disable", config: Config, flags: NightWatchFlags, deps: NightWatchDeps): Promise<number> {
  // The config read here may have changed since the person confirmed a session (the VS Code view
  // asks before it runs this): then nothing changes, rather than another session's grant.
  const to = config.session?.to;
  if (flags.session !== undefined && flags.session !== to) {
    throw new Refused(`the config names ${to === undefined ? "no session" : `the session ${to}`}, not ${flags.session} as confirmed: nothing was changed`);
  }
  const { dir, name, address } = await localSession(config, deps);
  if (action === "disable") {
    deps.out((await disable(dir)) ? `night watch can no longer start turns in ${address}` : `night watch was not enabled for ${address}`);
    return 0;
  }
  const why = deps.notPerson === undefined ? "this wim cannot tell" : deps.notPerson();
  if (why !== undefined) throw new Refused(`only the person can enable night watch, at a terminal: ${why}`);
  const { checkin, quietHours } = config;
  // --session says that another program asked the person, and what it showed was no schedule.
  if (flags.session !== undefined && checkin !== undefined) throw new Refused("the config has check-ins, which only `wim night-watch enable <config>` typed in your own terminal, without --session, can allow: it shows their schedule. Nothing was changed");
  const allowed = checkin === undefined || quietHours === undefined ? undefined : { text: checkinText(checkin, quietHours), ...checkinGrant(checkin, quietHours) };
  const cap = await enable(dir, name, deps.now(), undefined, allowed && { policy: allowed.policy, perHour: allowed.perHour, perDay: allowed.perDay });
  deps.out(`night watch may now start turns in ${address}: at most ${cap.perHour} an hour and ${cap.perDay} a day${allowed === undefined ? "" : `; and ${allowed.text}, at most ${allowed.perHour} an hour and ${allowed.perDay} a day of their own`}; any earlier grant is replaced`);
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

const SERVICE_FLAGS: Record<string, readonly (keyof NightWatchFlags)[]> = { install: ["dryRun", "wim"], uninstall: ["dryRun"], status: ["json"] };

/** `service install|uninstall|status` (service.ts): the watcher as this user's own service. */
async function service(positional: readonly string[], flags: NightWatchFlags, deps: NightWatchDeps): Promise<number> {
  const action = positional[1] ?? "";
  if (!Object.hasOwn(SERVICE_FLAGS, action) || positional.length !== (action === "install" ? 3 : 2)) throw new Usage();
  onlyFlags(flags, SERVICE_FLAGS[action]!, `service ${action}`);
  // A service runs without anyone watching: installing or removing one is the person's to decide.
  // An agent may preview either (--dry-run), and read the status.
  if (action !== "status" && !flags.dryRun) {
    const why = deps.notPerson === undefined ? "this wim cannot tell" : deps.notPerson();
    if (why !== undefined) throw new Refused(`only the person can ${action} the night watch service, at a terminal: ${why}. --dry-run shows what it would do.`);
  }
  const sys = deps.service;
  if (sys === undefined) throw new Refused("this wim cannot install a service");
  if (!SERVICE_PLATFORMS.includes(sys.platform)) throw new Refused(`a night watch service is made on macOS, Linux and Windows only; on ${sys.platform}, run wim night-watch run under your own service manager`);
  const platform = sys.platform as ServicePlatform;
  if (platform === "win32" && windowsUser(deps.env) === undefined) throw new Refused("USERNAME is not set, so the scheduled task cannot name its user");
  if (platform === "darwin" && sys.uid === undefined) throw new Refused("this wim cannot tell your user id, which launchd needs");
  let systemctl = "";
  if (platform === "linux") {
    for (const p of SYSTEMCTL) if (systemctl === "" && (await sys.exists(p))) systemctl = p;
    if (systemctl === "") throw new Refused(`systemctl is not in ${SYSTEMCTL.join(" or ")}, so this Linux has no systemd user manager to run the service; run wim night-watch run under your own service manager`);
  }
  const where: ServiceWhere = { platform, home: deps.home ?? homedir(), uid: sys.uid, env: deps.env, systemctl };
  if (action === "status") return await serviceStatus(where, sys, flags, deps);
  return action === "install" ? await serviceInstall(where, sys, positional[2]!, flags, deps) : await serviceUninstall(where, sys, flags, deps);
}

/** What to tell a person whose service file was not written by `service install`: it is theirs to remove. */
function notOurs(where: string): Refused {
  return new Refused(`${where} is there but was not written by wim night-watch service install (a unit saved from wim night-watch units, perhaps): stop and remove it yourself, then run this again`);
}

/**
 * Why the service its manager has loaded is not one install made, or undefined when it may be:
 * loaded with no file where install puts it (loaded from elsewhere, or its file removed since), or
 * loaded from another file than that one. Install and uninstall then leave it to the person.
 */
function loadedElsewhere(where: string, found: Found): Refused | undefined {
  const from = found.text === undefined ? `but ${where} is not there` : found.origin !== undefined && found.origin !== where ? `from ${found.origin}, not from ${where}` : undefined;
  if (!found.loaded || from === undefined) return undefined;
  return new Refused(`a night watch service is loaded (${found.state}) ${from}, so it is not one wim night-watch service install can vouch for: stop and remove it yourself, then run this again`);
}

/** Asks the person; only a typed yes is a yes. */
async function confirmed(deps: NightWatchDeps, question: string): Promise<boolean> {
  const answer = deps.prompt === undefined ? "" : await deps.prompt(`${question} [y/N] `);
  if (/^y(es)?$/i.test(answer.trim())) return true;
  deps.err("wim night-watch: nothing changed.");
  return false;
}

async function performOrFail(plan: Parameters<typeof performSteps>[0], sys: ServiceSystem, action: string): Promise<void> {
  try {
    await performSteps(plan, sys);
  } catch (error) {
    if (!(error instanceof StepFailed)) throw error;
    throw new Failed(`${error.message}\nthe steps after it were not done${action === "install" ? "; wim night-watch service uninstall removes what was" : ""}`);
  }
}

async function serviceInstall(where: ServiceWhere, sys: ServiceSystem, configPath: string, flags: NightWatchFlags, deps: NightWatchDeps): Promise<number> {
  // The config the service will read is checked now, as every other action checks it.
  const config = await loadConfig(configPath, deps);
  const abs = deps.absolute?.(configPath) ?? configPath;
  if (deps.mesh !== undefined && !isMeshId(deps.mesh)) throw new Refused("--mesh or WIM_MESH is not a mesh id");
  const launch = deps.launch === undefined ? "this wim cannot look for one" : await deps.launch(flags.wim);
  if (typeof launch === "string") throw new Refused(`the service needs a standalone wim: ${launch}`);
  // A service has neither this shell's WIM_MESH nor its flags, so the mesh goes in its argv.
  const argv = [launch.node, launch.script, "night-watch", "run", abs, ...(deps.mesh === undefined ? [] : ["--mesh", deps.mesh])];
  const at = serviceLocation(where);
  const p = where.platform === "win32" ? win32 : posix;
  // The service does not start in this directory, so a relative state directory would be another
  // one. It is a path on this machine, which the watcher makes and checks (stateDirOf).
  const stateDir = expandHome(config.stateDir, where.home);
  // On Windows a path rooted without a drive (\\certs) is on the drive the task starts on, not this one.
  const fixed = (f: string): boolean => (where.platform === "win32" ? /^([A-Za-z]:[\\/]|[\\/]{2})/.test(f) : isAbsolute(f));
  if (!fixed(stateDir)) throw new Refused(`the config's stateDir ${JSON.stringify(config.stateDir)} is relative, and the service does not start in this directory: make it absolute, or start it with ~/`);
  // So would a relative TLS file of a webhook source, which `run` reads as given.
  for (const s of config.sources) {
    const tls = s.type === "alertmanager-webhook" ? s.tls : undefined;
    const relative = [tls?.certPath, tls?.keyPath].find((f) => f !== undefined && !fixed(f));
    if (relative !== undefined) throw new Refused(`source ${s.name}: its TLS file ${JSON.stringify(relative)} is relative, and the service does not start in this directory: make it absolute`);
  }
  // The service reads the session's grant from its own wim state directory, which must be this one
  // (in any spelling: a trailing slash, `..`; Windows paths are case-blind).
  const sameDir = (a: string, b: string): boolean => (where.platform === "win32" ? p.resolve(a).toLowerCase() === p.resolve(b).toLowerCase() : p.resolve(a) === p.resolve(b));
  if (config.session !== undefined && deps.wimHomes !== undefined && !sameDir(deps.wimHomes.now, deps.wimHomes.service)) {
    throw new Refused(`the config names a session, whose grant is in ${deps.wimHomes.now}, and the service would use ${deps.wimHomes.service}: it starts without this shell's WIM_HOME, CLAUDE_CONFIG_DIR and XDG_CONFIG_HOME. Run wim night-watch run under your own service manager with them set`);
  }
  // Its own name, so two installs at once never register each other's task.
  const taskFile = p.join(stateDir, `service-task-${randomBytes(6).toString("hex")}.xml`);
  const files = where.platform === "darwin" ? [at.where, at.log] : where.platform === "win32" ? [taskFile] : [at.where];
  const problem = argvProblem([...argv, ...files], [launch.node, launch.script, abs, ...files], where.platform);
  if (problem !== undefined) throw new Refused(problem);
  const found = await inspect(where, sys);
  if (found.text !== undefined && recorded(found.text) === undefined) throw notOurs(at.where);
  const elsewhere = loadedElsewhere(at.where, found);
  if (elsewhere !== undefined) throw elsewhere;
  const plan = installPlan(where, argv, taskFile);
  deps.out(`wim night-watch service install${flags.dryRun ? " (dry run: nothing is written or changed)" : ""}`);
  if (found.text !== undefined) deps.out(`It replaces the one installed now (${found.state}).`);
  for (const line of preview(plan, "install")) deps.out(line);
  if (flags.dryRun) return 0;
  if (!(await confirmed(deps, "Install this service?"))) return 1;
  // The watcher refuses a state directory that is not this user's alone at every start, so it is
  // made and checked now (the task's XML is put there, too, for the moment schtasks reads it).
  await stateDirOf(config, deps);
  await performOrFail(plan, sys, "install");
  deps.out(`installed: ${at.where}. It runs now and at each log in. Check it with wim night-watch service status, then wim night-watch status <config> until a recent pass shows.`);
  return 0;
}

async function serviceUninstall(where: ServiceWhere, sys: ServiceSystem, flags: NightWatchFlags, deps: NightWatchDeps): Promise<number> {
  const found = await inspect(where, sys);
  const plan = uninstallPlan(where, found.loaded);
  const elsewhere = loadedElsewhere(plan.where, found);
  if (elsewhere !== undefined) throw elsewhere;
  if (found.text === undefined) {
    deps.out(`no night watch service is installed at ${plan.where} (${found.state}); nothing to remove`);
    return 0;
  }
  if (recorded(found.text) === undefined) throw notOurs(plan.where);
  deps.out(`wim night-watch service uninstall${flags.dryRun ? " (dry run: nothing is removed or changed)" : ""}: the service is ${found.state}`);
  for (const line of preview(plan, "uninstall")) deps.out(line);
  if (flags.dryRun) return 0;
  if (!(await confirmed(deps, "Stop and remove this service? Nothing watches your alerts after that."))) return 1;
  await performOrFail(plan, sys, "uninstall");
  deps.out(`removed: ${plan.where}${plan.kind === "launchd" ? ` (its log ${plan.log} is kept)` : ""}`);
  return 0;
}

async function serviceStatus(where: ServiceWhere, sys: ServiceSystem, flags: NightWatchFlags, deps: NightWatchDeps): Promise<number> {
  const at = serviceLocation(where);
  const found = await inspect(where, sys);
  const argv = found.text === undefined ? undefined : recorded(found.text);
  // The binaries the service names must still be there: an upgrade of Node.js or a move of wim
  // leaves a service that fails at every start.
  const missing: string[] = [];
  for (const path of (argv ?? []).slice(0, 2)) if (!(await sys.exists(path))) missing.push(path);
  const installed = found.text !== undefined;
  if (flags.json === true) {
    deps.out(JSON.stringify({ installed, ours: installed && argv !== undefined, kind: at.kind, where: at.where, log: at.log, state: found.state, argv: argv ?? null, missing }));
    return 0;
  }
  if (!installed) {
    deps.out(`service: not installed (${at.where}: ${found.state})`);
    return 0;
  }
  deps.out(`service: ${at.where}, ${found.state}`);
  if (argv === undefined) deps.out("it was not written by wim night-watch service install");
  else if (argv === null) deps.out("its record of the command it runs does not read");
  else deps.out(`runs: ${argv.join(" ")}`);
  for (const path of missing) deps.out(`MISSING: ${path}; run wim night-watch service install again from the wim you use now`);
  deps.out(`output: ${at.log}`);
  return 0;
}
