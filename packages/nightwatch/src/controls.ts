// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// A pause (every new page waits) and snoozes (one alert's new pages wait), each until a time. The
// CLI writes them to the state directory as small files (pause.json, snoozes.json); the watcher
// reads them every pass and never writes them, so the two never race on one file, and both hold
// absolute times, so a restarted watcher keeps them and each ends on its own. Neither ever stops a
// page already under way: a wake that is ringing rings on. The watcher holds each one to the
// config's maximum from when it first reads it, whatever a file says (watch.ts).

import { join } from "node:path";
import { parseJson } from "@worldinmotion/protocol";
import { z } from "zod";
import { localTime, minuteOf } from "./clock.ts";
import type { Config } from "./config.ts";
import { readRegular, remove, writeAtomic } from "./files.ts";
import { alertName } from "./sources.ts";
import type { Incident } from "./state.ts";

export const pausePath = (dir: string): string => join(dir, "pause.json");
export const snoozesPath = (dir: string): string => join(dir, "snoozes.json");

/** The most snoozes kept; past it the one that ends first goes. */
export const SNOOZES_MAX = 200;
/** The size a control file may have: pause.json is tens of bytes, snoozes.json a few hundred per entry. */
const CONTROL_MAX_BYTES = 256 * 1024;

const Pause = z.strictObject({ v: z.literal(1), at: z.number(), until: z.number() });
export type Pause = z.infer<typeof Pause>;
const Snooze = z.strictObject({ id: z.string().regex(/^[0-9a-f]{10}$/), at: z.number(), until: z.number() });
export type Snooze = z.infer<typeof Snooze>;
const Snoozes = z.strictObject({ v: z.literal(1), snoozes: z.record(z.string(), Snooze) });

/** What the files say: the pause, the snoozes by incident key, and what could not be read. */
export type Controls = { pause?: Pause; snoozes: Record<string, Snooze>; problems: string[] };

type Read = (path: string, max: number) => Promise<string | undefined | false>;

async function readControl<T>(path: string, schema: z.ZodType<T>, read: Read): Promise<{ value?: T; problem?: string }> {
  let text: string | undefined | false;
  try {
    text = await read(path, CONTROL_MAX_BYTES);
  } catch (error) {
    return { problem: `${path} could not be read (${(error as Error).message}); ignored` };
  }
  if (text === undefined) return {};
  if (text === false) return { problem: `${path} is not a small plain file; ignored` };
  const json = parseJson(text);
  const parsed = json.ok ? schema.safeParse(json.value) : undefined;
  return parsed?.success === true ? { value: parsed.data } : { problem: `${path} does not parse; ignored` };
}

/** Reads pause.json and snoozes.json. One missing is none; one that cannot be read is ignored and said why. */
export async function readControls(dir: string, read: Read = readRegular): Promise<Controls> {
  const pause = await readControl(pausePath(dir), Pause, read);
  const snoozes = await readControl(snoozesPath(dir), Snoozes, read);
  return {
    ...(pause.value === undefined ? {} : { pause: pause.value }),
    snoozes: snoozes.value?.snoozes ?? {},
    problems: [pause.problem, snoozes.problem].filter((p): p is string => p !== undefined),
  };
}

export async function writePause(dir: string, p: Pause): Promise<void> {
  await writeAtomic(pausePath(dir), `${JSON.stringify(p)}\n`);
}

export async function removePause(dir: string): Promise<void> {
  await remove(pausePath(dir));
}

/** Writes the snoozes, the expired ones (at `now`) left out and at most SNOOZES_MAX kept; none left removes the file. */
export async function writeSnoozes(dir: string, snoozes: Record<string, Snooze>, now: number): Promise<void> {
  const live = Object.entries(snoozes)
    .filter(([, s]) => s.until > now)
    .sort(([, a], [, b]) => b.until - a.until)
    .slice(0, SNOOZES_MAX);
  if (live.length === 0) return await remove(snoozesPath(dir));
  await writeAtomic(snoozesPath(dir), `${JSON.stringify({ v: 1, snoozes: Object.fromEntries(live) })}\n`);
}

/**
 * When a control set at `at` until `until` really ends: no later than the config's maximum after
 * it was set, and a time set in the future (a clock set back since) counts from now.
 */
export function endOf(c: { at: number; until: number }, maxHours: number, now: number): number {
  return Math.min(c.until, Math.min(c.at, now) + maxHours * 3_600_000);
}

/** The time the pause holds pages until, or undefined when there is none in force at `now`. */
export function pausedUntil(controls: Controls, config: Config, now: number): number | undefined {
  const p = controls.pause;
  if (p === undefined) return undefined;
  const end = endOf(p, config.pauseMaxHours, now);
  return now < end ? end : undefined;
}

/**
 * Why an incident cannot be snoozed, or undefined when it can: a source's own down alert, the
 * alert that says a source read more than it could, and a source's required alert are how night
 * watch knows it can still see; a snooze never hides them.
 */
export function cannotSnooze(inc: Pick<Incident, "key" | "name" | "source">, config: Config): string | undefined {
  if (inc.key.startsWith("source-down:")) return "it is a source-down alert, which cannot be snoozed";
  if (inc.key.startsWith("over-capacity:")) return "it says a source had more alerts than night watch could read, which cannot be snoozed";
  const source = config.sources.find((s) => s.name === inc.source);
  const required = source !== undefined && "requireAlert" in source ? source.requireAlert : undefined;
  if (required !== undefined && inc.name === alertName(required)) return `it is ${inc.source}'s required alert, which cannot be snoozed`;
  return undefined;
}

/** The time a snooze holds this incident's new pages until, or undefined when none is in force at `now`. */
export function snoozedUntil(controls: Controls, inc: Pick<Incident, "key" | "name" | "source">, config: Config, now: number): number | undefined {
  if (!Object.hasOwn(controls.snoozes, inc.key) || cannotSnooze(inc, config) !== undefined) return undefined;
  const end = endOf(controls.snoozes[inc.key]!, config.snoozeMaxHours, now);
  return now < end ? end : undefined;
}

/** `--for`: whole minutes or hours, as `90m`, `2h` or `1h30m`; undefined when it is not one. */
export function parseDuration(text: string): number | undefined {
  const m = /^(?:(\d{1,3})h)?(?:(\d{1,4})m)?$/.exec(text);
  if (m === null || (m[1] === undefined && m[2] === undefined)) return undefined;
  const ms = (Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0)) * 60_000;
  return ms > 0 ? ms : undefined;
}

/**
 * `--until HH:MM`: the first minute after `now`, and within `withinMs` of it, at which the wall
 * clock in `timeZone` reads that time; undefined when there is none so soon. Read minute by minute,
 * so a daylight saving change in between moves it with the wall clock.
 */
export function nextWallTime(hhmm: string, now: number, timeZone: string, withinMs: number): number | undefined {
  const target = minuteOf(hhmm);
  for (let at = now - (now % 60_000) + 60_000; at <= now + withinMs; at += 60_000) if (localTime(at, timeZone).minute === target) return at;
  return undefined;
}
