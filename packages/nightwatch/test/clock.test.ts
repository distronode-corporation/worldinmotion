// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";
import { dueDate, inWindow, localTime, minuteOf } from "../src/clock.ts";

const at = (iso: string): number => Date.parse(iso);

describe("clock", () => {
  it("reads the local date and minute in a zone, across daylight saving", () => {
    expect(localTime(at("2026-01-15T11:30:00Z"), "America/New_York")).toEqual({ date: "2026-01-15", minute: 6 * 60 + 30 });
    expect(localTime(at("2026-07-15T10:30:00Z"), "America/New_York")).toEqual({ date: "2026-07-15", minute: 6 * 60 + 30 });
    expect(localTime(at("2026-01-15T00:00:00Z"), "UTC")).toEqual({ date: "2026-01-15", minute: 0 });
    expect(minuteOf("23:59")).toBe(1439);
  });

  it("knows a window inside one day and one that crosses midnight", () => {
    const day = { timezone: "UTC", start: "09:00", end: "17:00" };
    expect(inWindow(at("2026-01-15T09:00:00Z"), day)).toBe(true);
    expect(inWindow(at("2026-01-15T17:00:00Z"), day)).toBe(false);
    expect(inWindow(at("2026-01-15T08:59:00Z"), day)).toBe(false);
    const night = { timezone: "UTC", start: "22:00", end: "07:00" };
    expect(inWindow(at("2026-01-15T23:00:00Z"), night)).toBe(true);
    expect(inWindow(at("2026-01-15T06:59:00Z"), night)).toBe(true);
    expect(inWindow(at("2026-01-15T07:00:00Z"), night)).toBe(false);
    expect(inWindow(at("2026-01-15T21:59:00Z"), night)).toBe(false);
  });

  it("says a schedule is due once a day, inside its window", () => {
    const s = { at: "06:30", timezone: "UTC", windowHours: 2 };
    expect(dueDate(at("2026-01-15T06:29:00Z"), s, undefined)).toBeUndefined();
    expect(dueDate(at("2026-01-15T06:30:00Z"), s, undefined)).toBe("2026-01-15");
    expect(dueDate(at("2026-01-15T08:29:00Z"), s, "2026-01-14")).toBe("2026-01-15");
    expect(dueDate(at("2026-01-15T08:30:00Z"), s, "2026-01-14")).toBeUndefined();
    expect(dueDate(at("2026-01-15T07:00:00Z"), s, "2026-01-15")).toBeUndefined();
  });
});
