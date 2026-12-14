// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// Label matchers in Prometheus syntax (`name="v"`, `name!="v"`, `name=~"re"`, `name!~"re"`; a regular
// expression matches the whole value, as in Prometheus) and the rules that map an alert to a class.
// The first rule that matches wins; an alert no rule matches is ignored, and counted.

/** A normalized alert, whatever source it came from. `labels` always holds `alertname`, `severity` and `source`. */
export type Alert = {
  /** Stable across polls: the source name and the sorted labels, hashed. */
  key: string;
  source: string;
  name: string;
  severity: string;
  labels: Record<string, string>;
  summary: string;
  /** The alert's value, when the source gives one (Prometheus: the expression's value). */
  value?: number;
  /** When it started firing, ms, when the source says. */
  since?: number;
};

export type Op = "=" | "!=" | "=~" | "!~";
export type Matcher = { label: string; op: Op; value: string; re?: RegExp };

export const CLASSES = ["wake", "agent-confirm", "morning", "ignore"] as const;
export type AlertClass = (typeof CLASSES)[number];

export type Rule = { match: Matcher[]; minValue?: number; class: AlertClass; sources?: readonly string[] };

const MATCHER = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*(=~|!~|!=|=)\s*"((?:[^"\\]|\\.)*)"\s*$/;

/** Parses one matcher, or throws an Error saying what is wrong with it. */
export function parseMatcher(text: string): Matcher {
  const m = MATCHER.exec(text);
  if (m === null) throw new Error(`${JSON.stringify(text)} is not a matcher like name="value", name!="value", name=~"regex" or name!~"regex"`);
  const [, label, op, raw] = m as unknown as [string, string, Op, string];
  // Only \" and \\ are escapes; any other backslash stays, so a regex keeps its \d and \.
  const value = raw.replace(/\\(["\\])/g, "$1");
  if (op === "=~" || op === "!~") {
    let re: RegExp;
    try {
      re = new RegExp(`^(?:${value})$`, "u");
    } catch (error) {
      throw new Error(`${JSON.stringify(text)}: the regular expression does not compile (${(error as Error).message})`);
    }
    return { label, op, value, re };
  }
  return { label, op, value };
}

/** Whether `labels` satisfies the matcher. A missing label reads as the empty string, as in Prometheus. */
export function matches(m: Matcher, labels: Readonly<Record<string, string>>): boolean {
  const v = Object.hasOwn(labels, m.label) ? labels[m.label]! : "";
  switch (m.op) {
    case "=":
      return v === m.value;
    case "!=":
      return v !== m.value;
    case "=~":
      return m.re!.test(v);
    case "!~":
      return !m.re!.test(v);
  }
}

/** The class of the first rule that matches, with its index; undefined when none does. */
export function classify(rules: readonly Rule[], alert: Alert): { class: AlertClass; rule: number } | undefined {
  for (const [i, r] of rules.entries()) {
    if (r.sources !== undefined && !r.sources.includes(alert.source)) continue;
    if (!r.match.every((m) => matches(m, alert.labels))) continue;
    if (r.minValue !== undefined && !(alert.value !== undefined && alert.value >= r.minValue)) continue;
    return { class: r.class, rule: i };
  }
  return undefined;
}
