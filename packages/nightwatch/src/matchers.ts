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

/** The longest value a regular expression is run on; past it only the first MATCH_VALUE_MAX characters are matched. */
export const MATCH_VALUE_MAX = 4096;

/** At most this many unbounded repeats (`*`, `+`, `{n,}`) in one regular expression. */
export const UNBOUNDED_MAX = 2;

/** Groups nest at most this deep, which keeps the check's own recursion far from the stack limit. */
export const DEPTH_MAX = 32;

/**
 * The bounds on how many ways a regular expression has to match one value, which is how long a
 * backtracking engine can take on a near miss. Each `?` or `{n,m}` multiplies the ways by its
 * choices, and so does each alternation whose branches could both match; each unbounded repeat
 * multiplies them by the MATCH_VALUE_MAX + 1 places it can stop.
 *
 * - CHOICES_MAX bounds the bounded choices times the atoms each way walks: `a?` sixteen times then
 *   `a` sixteen times (2^16 ways of 33 atoms) matched a 128-character near miss in about 6 ms on
 *   Node 24, and 2^18 ways of 37 atoms took 23 ms.
 * - WAYS_MAX bounds every way together: two unbounded repeats alone (`.*.*x`, about 2^24 ways)
 *   took about 16 ms on a 4096-character value, and with one `?` between them about 21 ms.
 */
const CHOICES_MAX = 2 ** 22;
const WAYS_MAX = 2 ** 26;

/** What a parsed piece of a regular expression holds, for the checks a repeat makes on it. */
type Piece = {
  /** It holds a quantifier of any kind. */
  quantified: boolean;
  /** It holds an alternation whose branches could match the same text. */
  overlapping: boolean;
  /** The literal character it always starts with, when it starts with one. */
  first?: string;
};

/** One refused shape: the message says what was found, so the person can rewrite it. */
class Refused extends Error {}

/** The character a literal escape stands for (`\.`, `\n`, `\x41`, `\u{1F600}`); undefined for a class or an assertion. */
function escapeChar(re: string, i: number): { char?: string; end: number } {
  const c = re[i + 1]!;
  const simple: Record<string, string> = { n: "\n", r: "\r", t: "\t", v: "\v", f: "\f", "0": "\0" };
  if (Object.hasOwn(simple, c)) return { char: simple[c]!, end: i + 2 };
  if ("dDwWsSbB".includes(c)) return { end: i + 2 };
  if (c === "p" || c === "P") return { end: re.indexOf("}", i) + 1 };
  if (/[1-9]/.test(c) || c === "k") throw new Refused("it uses a backreference, which can take exponential time and which Prometheus's RE2 does not support");
  if (c === "c") return { char: String.fromCharCode(re.charCodeAt(i + 2) % 32), end: i + 3 };
  if (c === "x") return { char: String.fromCharCode(parseInt(re.slice(i + 2, i + 4), 16)), end: i + 4 };
  if (c === "u" && re[i + 2] === "{") {
    const close = re.indexOf("}", i);
    return { char: String.fromCodePoint(parseInt(re.slice(i + 3, close), 16)), end: close + 1 };
  }
  if (c === "u") {
    const unit = parseInt(re.slice(i + 2, i + 6), 16);
    // A surrogate pair written as two escapes is one character under the u flag.
    if (unit >= 0xd800 && unit <= 0xdbff && re.slice(i + 6, i + 8) === "\\u") return { char: String.fromCharCode(unit, parseInt(re.slice(i + 8, i + 12), 16)), end: i + 12 };
    return { char: String.fromCharCode(unit), end: i + 6 };
  }
  // Any other escape is a syntax character standing for itself.
  return { char: String.fromCodePoint(re.codePointAt(i + 1)!), end: i + 1 + String.fromCodePoint(re.codePointAt(i + 1)!).length };
}

/**
 * Reads a regular expression that already compiled with the u flag, counting what makes a
 * backtracking engine slow: it throws Refused on a repeat of a piece that holds a quantifier, on a
 * repeat of an alternation whose branches could match the same text, on lookarounds and
 * backreferences, on more than UNBOUNDED_MAX unbounded repeats, and past WAYS_MAX ways to match.
 */
class Shape {
  private i = 0;
  private unbounded = 0;
  private ways = 1;
  private atoms = 0;
  private depth = 0;
  private readonly re: string;

  constructor(re: string) {
    this.re = re;
  }

  check(): void {
    this.alternation();
    // A stray `)` ends the reading early and would close the `^(?:...)$` wrapper the pattern is
    // compiled in, so whatever follows it is refused unread.
    if (this.i !== this.re.length) throw new Refused("it has an unbalanced parenthesis");
    if (this.unbounded > UNBOUNDED_MAX) throw new Refused(`it has ${this.unbounded} unbounded repeats (*, + or {n,}), and at most ${UNBOUNDED_MAX} are allowed`);
    if (this.ways * this.atoms > CHOICES_MAX || this.ways * (MATCH_VALUE_MAX + 1) ** this.unbounded > WAYS_MAX) throw new Refused("it has too many ways to match one value (optional parts, ranges and alternatives that overlap, beside its unbounded repeats)");
  }

  private alternation(): Piece {
    const branches = [this.sequence()];
    while (this.re[this.i] === "|") {
      this.i++;
      branches.push(this.sequence());
    }
    if (branches.length === 1) return branches[0]!;
    const firsts = branches.map((b) => b.first);
    // Branches that each start with a different literal character can never both match: the next
    // character picks one. Any other alternation counts as overlapping.
    const disjoint = firsts.every((f) => f !== undefined) && new Set(firsts).size === firsts.length;
    if (!disjoint) this.ways *= branches.length;
    return { quantified: branches.some((b) => b.quantified), overlapping: !disjoint || branches.some((b) => b.overlapping) };
  }

  private sequence(): Piece {
    const piece: Piece = { quantified: false, overlapping: false };
    let started = false;
    while (this.i < this.re.length && this.re[this.i] !== "|" && this.re[this.i] !== ")") {
      const term = this.term();
      piece.quantified ||= term.quantified;
      piece.overlapping ||= term.overlapping;
      if (!started) {
        if (term.first !== undefined) piece.first = term.first;
        started = true;
      }
    }
    return piece;
  }

  /** One atom and its quantifier, if any. */
  private term(): Piece {
    const atom = this.atom();
    const q = /^(?:([*+?])|\{(\d+)(?:(,)(\d*))?\})\??/.exec(this.re.slice(this.i));
    if (q === null) return atom;
    this.i += q[0].length;
    const min = q[1] === "+" ? 1 : q[1] !== undefined ? 0 : Number(q[2]);
    const max = q[1] === "?" ? 1 : q[1] !== undefined ? Infinity : q[3] === undefined ? min : q[4] === "" ? Infinity : Number(q[4]);
    const repeats = max >= 2;
    if (repeats && atom.quantified) throw new Refused("it repeats a part that itself has a quantifier (like (a+)+ or (a?){20}), which can take exponential time");
    if (repeats && atom.overlapping) throw new Refused("it repeats an alternation whose branches could match the same text (like (a|a)+ or (\\w|-)+), which can take exponential time; a character class such as [\\w-]+ matches the same");
    if (max === Infinity) this.unbounded++;
    else this.ways *= Math.min(max, MATCH_VALUE_MAX) - Math.min(min, MATCH_VALUE_MAX) + 1;
    // An atom that may be skipped no longer fixes the first character.
    return { quantified: true, overlapping: atom.overlapping, ...(min >= 1 && atom.first !== undefined ? { first: atom.first } : {}) };
  }

  private atom(): Piece {
    this.atoms++;
    const re = this.re;
    const c = re[this.i]!;
    if (c === "(") {
      if (re.startsWith("(?=", this.i) || re.startsWith("(?!", this.i) || re.startsWith("(?<=", this.i) || re.startsWith("(?<!", this.i)) {
        throw new Refused("it uses a lookaround, which Prometheus's RE2 does not support");
      }
      if (re.startsWith("(?:", this.i)) this.i += 3;
      else if (re.startsWith("(?<", this.i)) this.i = re.indexOf(">", this.i) + 1;
      else if (re.startsWith("(?", this.i)) throw new Refused("it uses a group modifier such as (?i:...), which this check does not read; match the case you mean instead");
      else this.i++;
      if (++this.depth > DEPTH_MAX) throw new Refused(`it nests groups more than ${DEPTH_MAX} deep`);
      const inner = this.alternation();
      this.depth--;
      this.i++;
      return inner;
    }
    if (c === "[") {
      // A class is one atom: skip to its closing bracket, past escapes.
      for (this.i++; this.i < re.length && re[this.i] !== "]"; this.i++) if (re[this.i] === "\\") this.i++;
      this.i++;
      return { quantified: false, overlapping: false };
    }
    if (c === "\\") {
      const e = escapeChar(re, this.i);
      this.i = e.end;
      return { quantified: false, overlapping: false, ...(e.char === undefined ? {} : { first: e.char }) };
    }
    if (c === "." || c === "^" || c === "$") {
      this.i++;
      return { quantified: false, overlapping: false };
    }
    const char = String.fromCodePoint(re.codePointAt(this.i)!);
    this.i += char.length;
    return { quantified: false, overlapping: false, first: char };
  }
}

/**
 * Why a regular expression could take more than linear time on a hostile value, or undefined when
 * it cannot take long. JavaScript has no bounded-time engine and a matcher runs on every alert of
 * every pass, so these shapes are refused when the config is read: a repeat of a part that itself
 * has a quantifier, a repeat of an alternation whose branches could match the same text, more than
 * UNBOUNDED_MAX unbounded repeats, too many ways to match in all (WAYS_MAX), a lookaround and a
 * backreference. `re` must already compile with the u flag.
 */
export function regexRisk(re: string): string | undefined {
  try {
    new Shape(re).check();
    return undefined;
  } catch (error) {
    // Shape throws only Refused: with groups capped at DEPTH_MAX, its recursion cannot overflow the stack.
    return (error as Refused).message;
  }
}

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
    const risk = regexRisk(value);
    if (risk !== undefined) throw new Error(`${JSON.stringify(text)}: the regular expression is refused: ${risk}`);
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
      return m.re!.test(v.slice(0, MATCH_VALUE_MAX));
    case "!~":
      return !m.re!.test(v.slice(0, MATCH_VALUE_MAX));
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
