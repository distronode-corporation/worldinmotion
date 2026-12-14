// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// Wall-clock questions in a named time zone: is it quiet hours, is a schedule due. Intl does the
// zone arithmetic, so daylight saving moves the hours with the clock on the wall.

/** The local date (YYYY-MM-DD) and minute of the day at `ms` in `timeZone`. */
export function localTime(ms: number, timeZone: string): { date: string; minute: number } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
      .formatToParts(ms)
      .map((p) => [p.type, p.value]),
  );
  return { date: `${parts["year"]}-${parts["month"]}-${parts["day"]}`, minute: Number(parts["hour"]) * 60 + Number(parts["minute"]) };
}

/** `HH:MM` as a minute of the day. */
export const minuteOf = (hhmm: string): number => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

/** Whether `ms` falls in [start, end) local time; a window whose end is before its start crosses midnight. */
export function inWindow(ms: number, w: { timezone: string; start: string; end: string }): boolean {
  const { minute } = localTime(ms, w.timezone);
  const start = minuteOf(w.start);
  const end = minuteOf(w.end);
  return start <= end ? minute >= start && minute < end : minute >= start || minute < end;
}

/**
 * The local date a schedule is due on at `ms`, or undefined: due from `at` for `windowHours`, on a
 * date it has not been sent on. A window is cut at midnight, so a prompt is sent on its own day.
 */
export function dueDate(ms: number, s: { at: string; timezone: string; windowHours: number }, lastDate: string | undefined): string | undefined {
  const { date, minute } = localTime(ms, s.timezone);
  const at = minuteOf(s.at);
  return date !== lastDate && minute >= at && minute < at + s.windowHours * 60 ? date : undefined;
}
