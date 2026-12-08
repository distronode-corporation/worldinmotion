// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

/** The severity levels `--min-severity` takes, lowest first. */
export const SEVERITIES = ["info", "warning", "error", "critical"] as const;
export type Severity = (typeof SEVERITIES)[number];

/**
 * The words alert sources use for each level. Alertmanager has no fixed vocabulary (a rule's
 * `severity` label is free text), so the common ones are mapped; Sentry's event levels (`fatal`,
 * `error`, `warning`, `info`, `debug`) and metric actions (`critical`, `warning`) are among them.
 */
const WORDS: ReadonlyMap<string, Severity> = new Map(
  Object.entries({
    critical: "critical",
    crit: "critical",
    fatal: "critical",
    emergency: "critical",
    page: "critical",
    p1: "critical",
    error: "error",
    err: "error",
    high: "error",
    major: "error",
    p2: "error",
    warning: "warning",
    warn: "warning",
    medium: "warning",
    p3: "warning",
    info: "info",
    informational: "info",
    notice: "info",
    low: "info",
    minor: "info",
    debug: "info",
    none: "info",
    p4: "info",
    p5: "info",
  } satisfies Record<string, Severity>) as [string, Severity][],
);

/** The level a severity word names, or undefined when it is missing or not one we know. */
export function severityOf(word: string | undefined): Severity | undefined {
  return word === undefined ? undefined : WORDS.get(word.trim().toLowerCase());
}

/**
 * Whether an alert of this severity word passes the filter. A missing or unknown severity passes:
 * a rule with a typo in its label must not go quiet because of it.
 */
export function passes(word: string | undefined, min: Severity): boolean {
  const level = severityOf(word);
  return level === undefined || SEVERITIES.indexOf(level) >= SEVERITIES.indexOf(min);
}

/** Parses `--min-severity`; throws with the accepted values when it is not one of them. */
export function parseSeverity(text: string): Severity {
  const found = (SEVERITIES as readonly string[]).includes(text) ? (text as Severity) : undefined;
  if (found === undefined) throw new Error(`--min-severity must be one of ${SEVERITIES.join(", ")}`);
  return found;
}
