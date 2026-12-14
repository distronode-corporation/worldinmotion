// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";
import { classify, matches, nestedRepeat, parseMatcher, type Alert, type Rule } from "../src/matchers.ts";

const alert = (labels: Record<string, string>, extra: Partial<Alert> = {}): Alert => ({
  key: "k",
  source: "prom",
  name: labels["alertname"] ?? "",
  severity: labels["severity"] ?? "",
  labels: { source: "prom", ...labels },
  summary: "",
  ...extra,
});

describe("parseMatcher", () => {
  it("reads the four operators, with spaces around them", () => {
    expect(parseMatcher('alertname="Disk"')).toEqual({ label: "alertname", op: "=", value: "Disk" });
    expect(parseMatcher(' severity != "info" ')).toEqual({ label: "severity", op: "!=", value: "info" });
    expect(parseMatcher('x=~"a|b"').re).toBeInstanceOf(RegExp);
    expect(parseMatcher('x!~"a"').op).toBe("!~");
  });

  it('unescapes only \\" and \\\\, so a regex keeps its own escapes', () => {
    expect(parseMatcher('x="say \\"hi\\" \\\\ done"').value).toBe('say "hi" \\ done');
    expect(parseMatcher('x=~"\\d+\\.\\d"').value).toBe("\\d+\\.\\d");
  });

  it("refuses what is not a matcher, and a regex that does not compile", () => {
    for (const bad of ["", "x", 'x=="a"', "x=a", '1x="a"', 'x="a" y="b"', 'x="a']) expect(() => parseMatcher(bad)).toThrow("is not a matcher like");
    expect(() => parseMatcher('x=~"("')).toThrow('"x=~\\"(\\"": the regular expression does not compile');
  });
});

describe("matches", () => {
  it("refuses a regex that repeats a repeating group, and keeps the ordinary shapes", () => {
    for (const re of ["(a+)+", "(\\d*,)*", "((a)+)+", "(?:a|b+){2,}", "(x[a-z]?)+", "(a{2,})*", "(a+){10}", "([\\]x]+)+"]) {
      expect(nestedRepeat(re), re).toBe(true);
    }
    for (const re of ["(ab)+", "api|web", "[(a+)]+", "\\(a+\\)+", "(?:prod|staging)-[0-9]+", "(a+)", "(a+){1}", "(?<n>a)+", "x+(y)?"]) {
      expect(nestedRepeat(re), re).toBe(false);
    }
    expect(() => parseMatcher('x=~"(a+)+"')).toThrow('"x=~\\"(a+)+\\"": the regular expression repeats a group that itself repeats, which can take exponential time; rewrite it without the nesting');
  });

  it("anchors a regex to the whole value, as Prometheus does", () => {
    const m = parseMatcher('alertname=~"Disk"');
    expect(matches(m, { alertname: "Disk" })).toBe(true);
    expect(matches(m, { alertname: "DiskFull" })).toBe(false);
    expect(matches(parseMatcher('alertname=~"a|b"'), { alertname: "ab" })).toBe(false);
    expect(matches(parseMatcher('alertname!~"Disk"'), { alertname: "DiskFull" })).toBe(true);
  });

  it("reads a missing label as empty", () => {
    expect(matches(parseMatcher('team=""'), {})).toBe(true);
    expect(matches(parseMatcher('team!=""'), {})).toBe(false);
    expect(matches(parseMatcher('team="a"'), { team: "a" })).toBe(true);
    // An inherited property is not a label.
    expect(matches(parseMatcher('toString=""'), {})).toBe(true);
  });
});

describe("classify", () => {
  const rules: Rule[] = [
    { match: [parseMatcher('alertname="Watchdog"')], class: "ignore" },
    { match: [parseMatcher('alertname="Finding"')], minValue: 7, class: "wake" },
    { match: [parseMatcher('severity="critical"')], class: "agent-confirm", sources: ["other"] },
    { match: [parseMatcher('severity="critical"')], class: "agent-confirm" },
    { match: [parseMatcher('severity=~"warning|info"')], class: "morning" },
  ];

  it("returns the first rule that matches", () => {
    expect(classify(rules, alert({ alertname: "Watchdog", severity: "critical" }))).toEqual({ class: "ignore", rule: 0 });
    expect(classify(rules, alert({ alertname: "X", severity: "critical" }))).toEqual({ class: "agent-confirm", rule: 3 });
    expect(classify(rules, alert({ alertname: "X", severity: "info" }))).toEqual({ class: "morning", rule: 4 });
    expect(classify(rules, alert({ alertname: "X", severity: "debug" }))).toBeUndefined();
  });

  it("checks minValue against the alert's value, and skips a rule without one", () => {
    expect(classify(rules, alert({ alertname: "Finding", severity: "critical" }, { value: 8 }))).toEqual({ class: "wake", rule: 1 });
    expect(classify(rules, alert({ alertname: "Finding", severity: "critical" }, { value: 6 }))?.rule).toBe(3);
    expect(classify(rules, alert({ alertname: "Finding", severity: "critical" }))?.rule).toBe(3);
  });

  it("limits a rule to its sources", () => {
    expect(classify(rules, alert({ alertname: "X", severity: "critical" }, { source: "other" }))?.rule).toBe(2);
  });
});
