// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// The night watch config file: JSON, strict. An unknown key, a value out of range or a missing
// block is refused with every problem listed, before any secret is read or any request is made.
// The file holds secret NAMES only; their values come from the sources it lists (secrets.ts).

import { parseJson } from "@worldinmotion/protocol";
import { z } from "zod";
import { EnvSource, GsmSource, SECRET_NAME, type RunProgram, type SecretSource } from "./secrets.ts";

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

const SecretName =z.string().regex(SECRET_NAME, "must be a secret name (letters, digits, _ and -), never a value");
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
});
const SourceConfig = z.discriminatedUnion("source", [EnvSourceConfig, GsmSourceConfig]);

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

const PageClass = z.strictObject({ channel: z.enum(CHANNELS), quietChannel: z.enum(CHANNELS).optional() });

const ConfigSchema = z.strictObject({
  v: z.literal(1),
  secrets: z.array(SourceConfig).min(1, "must list at least one secret source").max(8),
  phone: PhoneConfig,
  classes: z.strictObject({
    wake: PageClass,
    "agent-confirm": PageClass.extend({ ackWindowMinutes: z.number().int().min(1).max(60).default(10) }),
    morning: z.strictObject({ channel: z.literal("session") }),
  }),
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
  const two = new Set(parsed.data.secrets.map((s) => JSON.stringify(s)));
  if (two.size !== parsed.data.secrets.length) throw new ConfigError("secrets: lists the same source twice");
  return parsed.data;
}

/** The sources the config lists, in its order. */
export function secretSources(config: Config, env: Record<string, string | undefined>, run: RunProgram): SecretSource[] {
  return config.secrets.map((s) => (s.source === "env" ? new EnvSource(env, s.prefix) : new GsmSource(s.project, run)));
}
