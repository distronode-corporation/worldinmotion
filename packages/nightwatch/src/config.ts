// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// The night watch config file: JSON, strict. An unknown key, a value out of range or a missing
// block is refused with every problem listed, before any secret is read or any request is made.
// The file holds secret NAMES only; their values come from the sources it lists (secrets.ts).

import { parseListen, requireTlsBeyondLoopback, SEVERITIES } from "@worldinmotion/alerts";
import { parseJson } from "@worldinmotion/protocol";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { CHECKIN_MINUTES } from "./checkin.ts";
import { CLASSES, parseMatcher, type Rule } from "./matchers.ts";
import { EnvSource, GsmSource, KeychainSource, SECRET_NAME, type RunProgram, type SecretSource } from "./secrets.ts";

/** A phone number in E.164: `+`, a country code that does not start with 0, 8 to 15 digits in all. */
export const E164 = /^\+[1-9][0-9]{7,14}$/;

/** Where a page goes: a phone call, a text, both, or only the mesh session. */
export const CHANNELS = ["call", "sms", "both", "session"] as const;
export type Channel = (typeof CHANNELS)[number];

/** The call schedule's bounds and defaults: every attempt rings, waits for a key press, and redials. */
export const CALL_BOUNDS = {
  attempts: { min: 1, max: 60, default: 20 },
  intervalSeconds: { min: 30, max: 1800, default: 120 },
  ringSeconds: { min: 10, max: 120, default: 45 },
  pressWindowSeconds: { min: 60, max: 600, default: 120 },
  amdTimeoutSeconds: { min: 3, max: 59, default: 15 },
} as const;

/** The opening line of a call or text when the config names none. */
export const DEFAULT_MESSAGE = "Night watch alert. Get to a computer.";

const SecretName = z.string().regex(SECRET_NAME, "must be a secret name (letters, digits, _ and -), never a value");
const Phone = z.string().regex(E164, "must be an E.164 number such as +15555550100");
const bounded = (b: { min: number; max: number; default: number }) => z.number().int().min(b.min).max(b.max).default(b.default);

const EnvSourceConfig = z.strictObject({
  source: z.literal("env"),
  /** Read `prefix + name` instead of `name`, so a shared environment cannot collide. */
  prefix: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "must be the start of an environment variable name").optional(),
});
const GsmSourceConfig = z.strictObject({
  source: z.literal("gsm"),
  project: z.string().regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/, "must be a Google Cloud project id"),
  /**
   * gcloud by its absolute path, for a service whose PATH has none (a launch agent's is
   * /usr/bin:/bin:/usr/sbin:/sbin). Unset, gcloud is looked up on PATH.
   */
  gcloud: z.string().refine(isAbsolute, "must be an absolute path (command -v gcloud prints it)").optional(),
});
const KeychainSourceConfig = z.strictObject({
  source: z.literal("keychain"),
  /** The keychain items' service; each item's account is the secret's name. macOS only. */
  service: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/, "must be 1 to 128 of letters, digits, ., _ and -"),
});
const SourceConfig = z.discriminatedUnion("source", [EnvSourceConfig, GsmSourceConfig, KeychainSourceConfig]);

const CallConfig = z.strictObject({
  attempts: bounded(CALL_BOUNDS.attempts),
  intervalSeconds: bounded(CALL_BOUNDS.intervalSeconds),
  ringSeconds: bounded(CALL_BOUNDS.ringSeconds),
  pressWindowSeconds: bounded(CALL_BOUNDS.pressWindowSeconds),
  amdTimeoutSeconds: bounded(CALL_BOUNDS.amdTimeoutSeconds),
  /** A text after the last unanswered attempt. */
  finalSms: z.boolean().default(true),
});

const PhoneConfig = z.strictObject({
  provider: z.literal("twilio"),
  /** The secret holding the number to call and text: a phone number is personal data, so it is not in the file. */
  toSecret: SecretName,
  from: Phone,
  smsFrom: Phone.optional(),
  credentials: z.strictObject({ accountSid: SecretName, keySid: SecretName, keySecret: SecretName }),
  /** Said first on every call and opens every text; the alert's summary follows it. */
  message: z.string().trim().min(1).max(120).default(DEFAULT_MESSAGE),
  call: CallConfig.prefault({}),
});

/** Minutes after it clears within which the same alert firing again is still the same incident. */
const rearm = (fallback: number) => z.number().int().min(0).max(1440).default(fallback);
const PageClass = z.strictObject({ channel: z.enum(CHANNELS), quietChannel: z.enum(CHANNELS).optional() });
/** A wake's channel: one that calls. */
const WakeChannel = z.enum(["call", "both"], { error: 'a wake must place a call: use "call" or "both"' });

/** `HH:MM`, 24-hour. */
const ClockTime = z.string().regex(/^([01][0-9]|2[0-3]):[0-5][0-9]$/, "must be a 24-hour time such as 06:30");
/** An IANA time zone this runtime knows, such as America/New_York. */
const TimeZone = z.string().refine((tz) => {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}, "must be an IANA time zone such as America/New_York");
/** A name in the protocol's alphabet: sources, schedules and sessions are named this way. */
const Name = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/, "must be 1 to 32 of a-z, 0-9 and -, starting with a letter or digit");
/** An https URL with no credentials in it: a token goes in a secret, never in the URL. */
const HttpsUrl = z.string().refine((value) => {
  try {
    const u = new URL(value);
    return u.protocol === "https:" && u.username === "" && u.password === "";
  } catch {
    return false;
  }
}, "must be an https URL with no credentials in it");
/** An RFC 6901 JSON pointer, `""` for the whole document. */
const Pointer = z.string().regex(/^(\/([^~/]|~[01])*)*$/, "must be a JSON pointer such as /data/alerts");
const SourceClass = z.enum(["wake", "agent-confirm", "morning"]);

const polled = {
  name: Name,
  url: HttpsUrl,
  bearerSecret: SecretName.optional(),
  intervalSeconds: z.number().int().min(15).max(3600).default(120),
  /** After this many failed polls in a row, the source being down is itself an alert of `downClass`. */
  downAfter: z.number().int().min(1).max(100).default(3),
  downClass: SourceClass.default("morning"),
  /**
   * An alert that always fires (Prometheus's Watchdog, say): an answer without it counts as a failed
   * poll, so a source that stopped evaluating its rules is down rather than all clear.
   */
  requireAlert: z.string().min(1).max(128).optional(),
};
const PrometheusSource = z.strictObject({ type: z.literal("prometheus"), ...polled });
const HttpJsonSource = z.strictObject({
  type: z.literal("http-json"),
  ...polled,
  /** Where the list of firing alerts is in the response. */
  items: Pointer,
  /** Where each field is inside one item. */
  fields: z.strictObject({ id: Pointer, name: Pointer, severity: Pointer.optional(), labels: Pointer.optional(), summary: Pointer.optional(), value: Pointer.optional() }),
});
const WebhookSource = z.strictObject({
  type: z.literal("alertmanager-webhook"),
  name: Name,
  listen: z.string().min(1),
  tokenSecret: SecretName,
  tls: z.strictObject({ certPath: z.string().min(1), keyPath: z.string().min(1) }).optional(),
  /** Alertmanager re-sends what still fires on its repeat interval: an alert not heard again for this long is dropped. */
  staleMinutes: z.number().int().min(10).max(1440).default(300),
});
const AlertSource = z.discriminatedUnion("type", [PrometheusSource, HttpJsonSource, WebhookSource]);

const RuleConfig = z.strictObject({
  match: z.array(z.string()).min(1, "must hold at least one matcher").max(16),
  minValue: z.number().optional(),
  class: z.enum(CLASSES),
  /** Only alerts from these sources; every source when left out. */
  sources: z.array(Name).min(1).optional(),
});

const CheckinMinutes = z.number().refine((n) => CHECKIN_MINUTES.includes(n), "must be 5, 10, 15, 20, 30 or 60, so check-ins fall on the same minutes of every hour");

const TICK_RANGE = "must be a whole number of seconds from 1 to 60: the pause between the watcher's passes";

const ConfigSchema = z.strictObject({
  v: z.literal(1),
  /** Where the watcher keeps its state, decisions and lock; `~` is the home directory. */
  stateDir: z.string().min(1).default("~/.local/state/wim-night-watch"),
  secrets: z.array(SourceConfig).min(1, "must list at least one secret source").max(8),
  phone: PhoneConfig,
  classes: z.strictObject({
    // A wake re-arms fast: a second real event minutes after the first cleared must phone again;
    // 2 minutes, not 0, so an alert flapping at the resolve threshold does not phone on every flap.
    // A wake always places a call: a text can go unnoticed, and a session turn is an agent's to take.
    wake: z.strictObject({ channel: WakeChannel, quietChannel: WakeChannel.optional(), rearmMinutes: rearm(2) }),
    "agent-confirm": PageClass.extend({ ackWindowMinutes: z.number().int().min(1).max(60).default(10), rearmMinutes: rearm(15) }),
    morning: z.strictObject({ channel: z.literal("session"), rearmMinutes: rearm(15) }),
  }),
  /** The session on this device that judges agent-confirm alerts and gets the scheduled prompts. */
  session: z.strictObject({ to: z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}@[a-z0-9][a-z0-9-]{0,31}$/, "must be a session address name@device"), receiptSeconds: z.number().int().min(10).max(300).default(60) }).optional(),
  sources: z.array(AlertSource).max(16).default([]),
  rules: z.array(RuleConfig).max(200).default([]),
  quietHours: z.strictObject({ timezone: TimeZone, start: ClockTime, end: ClockTime }).optional(),
  schedules: z
    .array(
      z.strictObject({
        name: Name,
        at: ClockTime,
        timezone: TimeZone,
        prompt: z.string().trim().min(1).max(500),
        include: z.enum(["morning-list", "none"]).default("morning-list"),
        /** A prompt not sent by then (the watcher was down) is skipped until the next day. */
        windowHours: z.number().int().min(1).max(12).default(4),
      }),
    )
    .max(8)
    .default([]),
  /** Wakes the session on a schedule when relayed items wait unread (checkin.ts); night is `quietHours`. */
  checkin: z
    .strictObject({
      dayMinutes: CheckinMinutes.default(15),
      nightMinutes: CheckinMinutes.default(5),
      wakeWhenEmpty: z.boolean().default(false),
      /** An item at or above this severity brings the next check-in forward. */
      immediateAt: z.enum(SEVERITIES).optional(),
    })
    .optional(),
  /**
   * The watcher's heartbeat, pushed every `intervalSeconds` to an OTLP/HTTP JSON metrics endpoint
   * (heartbeat.ts), with a bearer token from a secret; `instance` names this watcher there.
   */
  heartbeat: z
    .strictObject({
      url: HttpsUrl,
      tokenSecret: SecretName,
      intervalSeconds: z.number().int().min(15).max(600).default(60),
      instance: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, "must be 1 to 64 of letters, digits, ., _ and -"),
    })
    .optional(),
  /** A dead man's switch: a GET to this URL (held in a secret) while the watcher is healthy. */
  health: z.strictObject({ pingUrlSecret: SecretName, everySeconds: z.number().int().min(60).max(3600).default(300) }).optional(),
  /** A firing alert seen again within this many hours of its last sighting is the same incident. */
  dedupeHours: z.number().int().min(1).max(168).default(24),
  /** The longest a pause (`wim night-watch pause`) holds new pages; the watcher ends a longer one at this. */
  pauseMaxHours: z.number().int().min(1).max(24).default(12),
  /** The longest a snooze (`wim night-watch snooze`) holds one alert's new pages. */
  snoozeMaxHours: z.number().int().min(1).max(72).default(12),
  /**
   * The pause between passes. Each pass reads the decision files and writes the state file, and
   * sources poll on their own interval (15 s at least), so a second is the shortest pause that is
   * still a pause: 0 or less would run passes back to back, a busy loop rewriting the state file.
   */
  tickSeconds: z.number().int(TICK_RANGE).min(1, TICK_RANGE).max(60, TICK_RANGE).default(5),
});

export type Config = z.infer<typeof ConfigSchema>;
export type PhoneSettings = Config["phone"];
export type CallSettings = PhoneSettings["call"];

/** A config the parser refused; the message lists each problem on its own line, by path. */
export class ConfigError extends Error {}

/** Parses the file's text: JSON with no duplicate key, then the schema. */
export function parseConfig(text: string): Config {
  const json = parseJson(text);
  if (!json.ok) throw new ConfigError(json.reason === "duplicate_key" ? "the config has a key twice" : "the config is not JSON");
  const parsed = ConfigSchema.safeParse(json.value);
  if (!parsed.success) {
    throw new ConfigError(parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("\n"));
  }
  const c = parsed.data;
  const problems: string[] = [];
  if (new Set(c.secrets.map((s) => JSON.stringify(s))).size !== c.secrets.length) problems.push("secrets: lists the same source twice");
  const names = c.sources.map((s) => s.name);
  if (new Set(names).size !== names.length) problems.push("sources: two sources have the same name");
  if (new Set(c.schedules.map((s) => s.name)).size !== c.schedules.length) problems.push("schedules: two schedules have the same name");
  if (c.checkin !== undefined && c.session === undefined) problems.push("checkin: needs session.to, the session it wakes");
  if (c.checkin !== undefined && c.quietHours === undefined) problems.push("checkin: needs quietHours, which says when it is night and in which time zone");
  for (const [i, s] of c.sources.entries()) {
    if (s.type !== "alertmanager-webhook") continue;
    try {
      const l = parseListen(s.listen);
      requireTlsBeyondLoopback(l.host, s.tls !== undefined);
    } catch (error) {
      problems.push(`sources.${i}.listen: ${(error as Error).message.replace("--listen", "listen").replace("--tls-cert and --tls-key", "tls")}`);
    }
  }
  for (const [i, r] of c.rules.entries()) {
    for (const [j, m] of r.match.entries()) {
      try {
        parseMatcher(m);
      } catch (error) {
        problems.push(`rules.${i}.match.${j}: ${(error as Error).message}`);
      }
    }
    for (const name of r.sources ?? []) if (!names.includes(name)) problems.push(`rules.${i}.sources: no source is named ${name}`);
  }
  if (problems.length > 0) throw new ConfigError(problems.join("\n"));
  return c;
}

/** The sources the config lists, in its order. */
export function secretSources(config: Config, env: Record<string, string | undefined>, run: RunProgram, platform?: NodeJS.Platform): SecretSource[] {
  return config.secrets.map((s) => {
    switch (s.source) {
      case "env":
        return new EnvSource(env, s.prefix);
      case "gsm":
        return new GsmSource(s.project, run, s.gcloud);
      case "keychain":
        return new KeychainSource(s.service, run, platform);
    }
  });
}

export type SourceSettings = Config["sources"][number];
export type ScheduleSettings = Config["schedules"][number];

/** The config's rules with their matchers parsed (parseConfig has checked every one). */
export function compileRules(config: Config): Rule[] {
  return config.rules.map((r) => ({
    match: r.match.map(parseMatcher),
    class: r.class,
    ...(r.minValue === undefined ? {} : { minValue: r.minValue }),
    ...(r.sources === undefined ? {} : { sources: r.sources }),
  }));
}
