// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.ts";
import {
  cannotSnooze,
  endOf,
  nextWallTime,
  parseDuration,
  pausedUntil,
  pausePath,
  readControls,
  removePause,
  SNOOZES_MAX,
  snoozedUntil,
  snoozesPath,
  writePause,
  writeSnoozes,
  type Controls,
} from "../src/controls.ts";
import { baseConfig, scratch } from "./helpers.ts";

const H = 3_600_000;
const T = Date.parse("2027-01-15T12:00:00Z");
const ID = "0123456789";
const config = parseConfig(
  JSON.stringify({
    ...baseConfig(),
    sources: [
      { type: "prometheus", name: "prom", url: "https://prom.example/api/v1/alerts", requireAlert: "Watch  dog" },
      { type: "alertmanager-webhook", name: "am", listen: "127.0.0.1:9096", tokenSecret: "AM_TOKEN" },
    ],
  }),
);
const none: Controls = { snoozes: {}, problems: [] };

describe("controls: the files", () => {
  it("reads none when neither file is there, and what was written back", async () => {
    const dir = scratch();
    expect(await readControls(dir)).toEqual(none);
    await writePause(dir, { v: 1, at: T, until: T + H });
    await writeSnoozes(dir, { k1: { id: ID, at: T, until: T + H } }, T);
    expect(await readControls(dir)).toEqual({ pause: { v: 1, at: T, until: T + H }, snoozes: { k1: { id: ID, at: T, until: T + H } }, problems: [] });
    await removePause(dir);
    await removePause(dir);
    expect(existsSync(pausePath(dir))).toBe(false);
  });

  it("ignores a file that does not parse, is not a small plain file, or cannot be read, and says why", async () => {
    const dir = scratch();
    writeFileSync(pausePath(dir), '{"v":1,"at":1,"until":2,"extra":3}');
    mkdirSync(snoozesPath(dir));
    expect(await readControls(dir)).toEqual({ snoozes: {}, problems: [`${pausePath(dir)} does not parse; ignored`, `${snoozesPath(dir)} is not a small plain file; ignored`] });
    writeFileSync(pausePath(dir), "not json");
    expect((await readControls(dir)).problems[0]).toBe(`${pausePath(dir)} does not parse; ignored`);
    const failing = (): Promise<string> => Promise.reject(new Error("EIO"));
    expect((await readControls(dir, failing)).problems).toEqual([`${pausePath(dir)} could not be read (EIO); ignored`, `${snoozesPath(dir)} could not be read (EIO); ignored`]);
  });

  it("refuses a snooze whose id is not an incident id", async () => {
    const dir = scratch();
    writeFileSync(snoozesPath(dir), JSON.stringify({ v: 1, snoozes: { k: { id: "../x", at: 1, until: 2 } } }));
    expect((await readControls(dir)).problems).toEqual([`${snoozesPath(dir)} does not parse; ignored`]);
  });

  it("writes only the snoozes still in force, at most SNOOZES_MAX, the latest to end kept; none left removes the file", async () => {
    const dir = scratch();
    const many = Object.fromEntries(Array.from({ length: SNOOZES_MAX + 2 }, (_, i) => [`k${i}`, { id: ID, at: T, until: T + 1 + i }]));
    await writeSnoozes(dir, { ...many, gone: { id: ID, at: T - H, until: T } }, T);
    const kept = (await readControls(dir)).snoozes;
    expect(Object.keys(kept)).toHaveLength(SNOOZES_MAX);
    expect(kept["gone"]).toBeUndefined();
    expect(kept["k0"]).toBeUndefined();
    expect(kept["k1"]).toBeUndefined();
    expect(kept[`k${SNOOZES_MAX + 1}`]).toBeDefined();
    expect(readFileSync(snoozesPath(dir), "utf8").endsWith("\n")).toBe(true);
    await writeSnoozes(dir, { gone: { id: ID, at: T - H, until: T } }, T);
    expect(existsSync(snoozesPath(dir))).toBe(false);
  });
});

describe("controls: how long each holds", () => {
  it("ends at its time, or at the config's maximum after it was set, counted from now when it was set in the future", () => {
    expect(endOf({ at: T, until: T + H }, 12, T)).toBe(T + H);
    expect(endOf({ at: T, until: T + 48 * H }, 12, T)).toBe(T + 12 * H);
    expect(endOf({ at: T + 24 * H, until: T + 48 * H }, 12, T)).toBe(T + 12 * H);
  });

  it("pauses while a pause is in force, held to pauseMaxHours", () => {
    expect(config.pauseMaxHours).toBe(12);
    expect(pausedUntil(none, config, T)).toBeUndefined();
    const c: Controls = { ...none, pause: { v: 1, at: T, until: T + 30 * H } };
    expect(pausedUntil(c, config, T)).toBe(T + 12 * H);
    expect(pausedUntil(c, config, T + 12 * H)).toBeUndefined();
  });

  it("snoozes an incident's alert by key, held to snoozeMaxHours", () => {
    const inc = { key: "k", name: "Disk", source: "prom" };
    const c: Controls = { ...none, snoozes: { k: { id: ID, at: T, until: T + 100 * H } } };
    expect(snoozedUntil(none, inc, config, T)).toBeUndefined();
    expect(snoozedUntil(c, inc, config, T)).toBe(T + config.snoozeMaxHours * H);
    expect(snoozedUntil(c, inc, config, T + config.snoozeMaxHours * H)).toBeUndefined();
    expect(snoozedUntil(c, { ...inc, key: "other" }, config, T)).toBeUndefined();
    // An inherited name is not a snooze.
    expect(snoozedUntil(c, { ...inc, key: "constructor" }, config, T)).toBeUndefined();
  });

  it("never snoozes a source's down alert, its over-capacity alert or its required alert", () => {
    const snoozed = (key: string): Controls => ({ ...none, snoozes: { [key]: { id: ID, at: T, until: T + H } } });
    const down = { key: "source-down:prom", name: "NightWatchSourceDown", source: "prom" };
    const over = { key: "over-capacity:am", name: "NightWatchSourceOverCapacity", source: "am" };
    const required = { key: "r", name: "Watch dog", source: "prom" };
    expect(cannotSnooze(down, config)).toBe("it is a source-down alert, which cannot be snoozed");
    expect(cannotSnooze(over, config)).toBe("it says a source had more alerts than night watch could read, which cannot be snoozed");
    expect(cannotSnooze(required, config)).toBe("it is prom's required alert, which cannot be snoozed");
    for (const inc of [down, over, required]) expect(snoozedUntil(snoozed(inc.key), inc, config, T)).toBeUndefined();
    // The same name from a source that does not require it, a webhook source, or a source no longer configured.
    for (const source of ["am", "gone"]) expect(cannotSnooze({ ...required, source }, config)).toBeUndefined();
    expect(cannotSnooze({ key: "k", name: "Disk", source: "prom" }, config)).toBeUndefined();
  });
});

describe("controls: --for and --until", () => {
  it("reads minutes, hours, or both", () => {
    expect(parseDuration("90m")).toBe(90 * 60_000);
    expect(parseDuration("2h")).toBe(2 * H);
    expect(parseDuration("1h30m")).toBe(H + 30 * 60_000);
    for (const bad of ["", "h", "m", "0m", "0h0m", "1.5h", "30", "1d", "-1h", "1m1h", "1000h", " 1h"]) expect(parseDuration(bad), bad).toBeUndefined();
  });

  it("finds the next time the wall clock reads HH:MM, after now and within the limit", () => {
    // 12:00 UTC is 07:00 in Toronto (EST) on January 15.
    expect(nextWallTime("07:30", T, "America/Toronto", 12 * H)).toBe(T + 30 * 60_000);
    expect(nextWallTime("07:00", T, "America/Toronto", 24 * H)).toBe(T + 24 * H);
    expect(nextWallTime("07:00", T, "America/Toronto", 12 * H)).toBeUndefined();
    expect(nextWallTime("06:59", T + 30_000, "UTC", 24 * H)).toBe(T - 5 * H - 60_000 + 24 * H);
  });

  it("follows the wall clock across a daylight saving change", () => {
    // Toronto springs forward at 02:00 local on 2027-03-14 (07:00 UTC): 08:00 local that day is 12:00 UTC, not 13:00.
    const evening = Date.parse("2027-03-14T03:00:00Z"); // 22:00 EST on March 13
    expect(nextWallTime("08:00", evening, "America/Toronto", 12 * H)).toBe(Date.parse("2027-03-14T12:00:00Z"));
  });
});
