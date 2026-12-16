// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";
import { classify, DEPTH_MAX, MATCH_VALUE_MAX, matches, parseMatcher, regexRisk, type Alert, type Rule } from "../src/matchers.ts";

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
  it("refuses a repeat of a part that has a quantifier, or of an alternation whose branches overlap, and keeps the ordinary shapes", () => {
    for (const re of ["(a+)+", "(\\d*,)*", "((a)+)+", "(?:a|b+){2,}", "(x[a-z]?)+", "(a{2,})*", "(a+){10}", "([\\]x]+)+", "(a|a)+", "(\\w|\\d)+", "(.|\\s)*x", "(\\w|-)+", "(?:ab|ac)*", "(?:a|)+", "(?:x|\\x78)+", "(?:a|\\u0061){2}", "(?:\\.|\\x2e)+"]) {
      expect(regexRisk(re), re).toMatch(/^it repeats (a part that itself has a quantifier|an alternation whose branches could match the same text)/);
    }
    for (const re of ["(ab)+", "api|web", "[(a+)]+", "\\(a+\\)+", "(?:prod|staging)-[0-9]+", "(a+)", "(a+){1}", "(?<n>a)+", "x+(y)?", "(?:db|cache|web)+", "[\\w-]+", "(a+)?", ".*-prod-.*", "(?:a|b|c){3}", "\\u{1F600}+", "crit.*|page.*"]) {
      expect(regexRisk(re), re).toBeUndefined();
    }
    expect(() => parseMatcher('x=~"(a+)+"')).toThrow('"x=~\\"(a+)+\\"": the regular expression is refused: it repeats a part that itself has a quantifier (like (a+)+ or (a?){20}), which can take exponential time');
    expect(() => parseMatcher('x=~"(\\\\w|-)+"')).toThrow("a character class such as [\\w-]+ matches the same");
  });

  it("refuses more than two unbounded repeats, too many ways to match, lookarounds and backreferences", () => {
    for (const re of [".*.*.*x", ".*.*.*.*.*x", ".*.*.*.*.*.*x", "a*b*c*", "\\w+-\\w+-\\w+", "a{2,}b{2,}c+"]) expect(regexRisk(re), re).toMatch(/^it has \d unbounded repeats \(\*, \+ or \{n,\}\), and at most 2 are allowed$/);
    for (const re of [".*.*x", "\\w+-\\w+", ".{0,4096}x"]) expect(regexRisk(re), re).toBeUndefined();
    // Two unbounded repeats leave no room for other choices; one leaves plenty.
    for (const re of [".*a?b?c?.*", "a?".repeat(20) + "a".repeat(20), "(?:a|a)".repeat(20), ".{0,64}".repeat(4) + "x", ".{0,4096}.{0,4096}x", "a?".repeat(14) + ".*"]) expect(regexRisk(re), re).toMatch(/^it has too many ways to match one value/);
    for (const re of [".*-?prod", ".*-?.*", "a?".repeat(16) + "a".repeat(16), "(?:a|aa)x", ".{0,1024}.*x"]) expect(regexRisk(re), re).toBeUndefined();
    for (const re of ["(?=a)a", "(?!a)b", "(?<=a)b", "(?<!a)b"]) expect(regexRisk(re), re).toBe("it uses a lookaround, which Prometheus's RE2 does not support");
    for (const re of ["(a)\\1", "(?<n>a)\\k<n>"]) expect(regexRisk(re), re).toMatch(/^it uses a backreference/);
    // Escapes are read as the character they stand for, so two spellings of one character overlap.
    for (const re of ["\\d+-\\w+", "\\p{L}+x", "(?:\\cJ|\\cK)+", "(?:\\ud83d\\ude00|\\u{1F601})+"]) expect(regexRisk(re), re).toBeUndefined();
    for (const re of ["(?:\\cJ|\\n)+", "(?:\\ud83d\\ude00|\\u{1F600})+"]) expect(regexRisk(re), re).toMatch(/^it repeats an alternation/);
    expect(regexRisk("(?i:a)")).toBe("it uses a group modifier such as (?i:...), which this check does not read; match the case you mean instead");
    // A stray `)` would close the anchored wrapper; nothing after it may go unread.
    for (const re of ["x)|(a|a)+$|(?:x", "x)|(\\w|\\d)+$|(?:x", "a)", "(a))(b"]) expect(regexRisk(re), re).toBe("it has an unbalanced parenthesis");
    // The same as whole matchers, as a config holds them: refused when the config is read.
    for (const m of ['l=~"x)|(a|a)+$|(?:x"', 'l=~"x)|(\\\\w|\\\\d)+$|(?:x"']) expect(() => parseMatcher(m), m).toThrow(`${JSON.stringify(m)}: the regular expression is refused: it has an unbalanced parenthesis`);
    // Deep nesting is refused before the check's recursion could overflow the stack (3000 levels did).
    const nest = (n: number): string => "(".repeat(n) + "a" + ")".repeat(n);
    expect(regexRisk(nest(DEPTH_MAX))).toBeUndefined();
    for (const n of [DEPTH_MAX + 1, 3000, 30_000]) expect(regexRisk(nest(n)), String(n)).toBe(`it nests groups more than ${DEPTH_MAX} deep`);
  });

  it("refuses at load, or matches a hostile 128-character value within 50 ms, each shape that backtracks", () => {
    const shapes = ["(a|a)+", "(\\w|\\d)+", "(.|\\s)*x", ".*.*.*.*.*x", ".*.*.*.*.*.*x", "(a+)+", "(a{1,3})+", "(?:a?){20}a{20}", ".*.*x", "\\w*\\w*x", "(?:a|b)*a*x", "a?".repeat(20) + "a".repeat(20), "a?".repeat(16) + "a".repeat(16), ".{0,64}".repeat(4) + "x", "(?:a|a)".repeat(18) + "x"];
    for (const re of shapes) {
      let m;
      try {
        m = parseMatcher(`v=~"${re.replace(/\\/g, "\\\\")}"`);
      } catch (error) {
        expect((error as Error).message, re).toContain("the regular expression is refused");
        continue;
      }
      for (const value of ["a".repeat(128), "1".repeat(127) + "!", " ".repeat(128)]) {
        const t = performance.now();
        matches(m, { v: value });
        expect(performance.now() - t, `${re} on ${value.slice(0, 4)}...`).toBeLessThan(50);
      }
    }
  });

  it("matches a regular expression against the first MATCH_VALUE_MAX characters of a value only", () => {
    const m = parseMatcher('v=~"a*"');
    expect(matches(m, { v: "a".repeat(MATCH_VALUE_MAX) + "b" })).toBe(true);
    expect(matches(parseMatcher('v!~"a*"'), { v: "a".repeat(MATCH_VALUE_MAX) + "b" })).toBe(false);
    expect(matches(parseMatcher('v="aa"'), { v: "aab" })).toBe(false);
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
