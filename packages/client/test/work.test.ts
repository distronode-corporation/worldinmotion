// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// What a session's two status files hold, and what the board makes of them (docs/design.md, The board).

import { describe, expect, it } from "vitest";
import {
  byNeed, parseSaid, parseWork, saidText, SAY_MAX, sayRefusal, shown, SILENT_COMMAND_MS, SILENT_MS, span, stateText, WORK_DOINGS, wordsText, whyText,
  type Facts, type Said, type Shown, type Work,
} from "../src/work.ts";

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const work = (over: Partial<Work> = {}): Work => ({ v: 1, state: "working", since: NOW - 5 * MIN, seen: NOW - MIN, turn: NOW - 5 * MIN, beats: true, ...over });
const said = (over: Partial<Said> = {}): Said => ({ v: 1, text: "Fixing the login test", at: NOW - 3 * MIN, ...over });
const facts = (over: Partial<Facts> = {}): Facts => ({ work: work(), said: undefined, live: true, gone: NOW, pending: undefined, ...over });
const at = (over: Partial<Facts> = {}, now = NOW): Shown => shown(facts(over), now);

describe("work.json and said.json", () => {
  it("keeps the known fields of a file that is one, and nothing of any other", () => {
    const full = { ...work({ state: "needs_you", why: "permission", doing: "command", person: 5 }) };
    expect(parseWork({ ...full, command: "rm -rf /", path: "/secret" })).toEqual(full);
    expect(parseWork({ ...work(), beats: "yes" })).toEqual({ ...work(), beats: undefined });
    for (const bad of [undefined, null, 5, "x", {}, { ...full, v: 2 }, { ...full, state: "busy" }, { ...full, state: 1 }, { ...full, since: -1 }, { ...full, since: "1" }, { ...full, seen: 1.5 }, { ...full, why: "because" }, { ...full, doing: "ls -la" }, { ...full, turn: "1" }, { ...full, person: -1 }]) {
      expect(parseWork(bad), JSON.stringify(bad)).toBeUndefined();
    }
    expect(parseSaid({ ...said(), needs_you: true, more: 1 })).toEqual(said({ needs_you: true }));
    expect(parseSaid({ ...said(), needs_you: "yes" })).toEqual(said());
    for (const bad of [undefined, null, {}, { ...said(), v: 2 }, { ...said(), text: "" }, { ...said(), text: 5 }, { ...said(), text: "x".repeat(2 * SAY_MAX + 1) }, { ...said(), at: "1" }]) expect(parseSaid(bad), JSON.stringify(bad)).toBeUndefined();
  });

  it("refuses a line that is empty, long, more than one line or holds a secret, and names only the pattern", () => {
    expect(sayRefusal("Fixing the login test")).toBeUndefined();
    expect(sayRefusal("é".repeat(SAY_MAX))).toBeUndefined();
    expect(sayRefusal("🙂".repeat(SAY_MAX))).toBeUndefined();
    expect(sayRefusal("  ")).toMatch(/empty/);
    expect(sayRefusal("x".repeat(SAY_MAX + 1))).toBe(`text is ${SAY_MAX + 1} characters: at most ${SAY_MAX}`);
    for (const two of ["a\nb", "a\rb", "a\u2028b", "a\tb", "a\u001bb"]) expect(sayRefusal(two)).toMatch(/one line/);
    const token = `ghp_${"Ab3".repeat(12)}`;
    expect(sayRefusal(`using ${token}`)).toMatch(/github_token/);
    expect(sayRefusal(`using ${token}`)).not.toContain(token);
  });
});

describe("what is shown", () => {
  it("is offline without a live process, whatever the files say, and keeps the last line", () => {
    expect(at({ live: false, gone: NOW - 2 * 60 * MIN, said: said({ needs_you: true }), work: work({ state: "needs_you", why: "question" }) })).toMatchObject({ state: "offline", since: NOW - 2 * 60 * MIN, needs_person: false, said: { text: "Fixing the login test" } });
  });

  it("is unknown without a file, and never a guess", () => {
    expect(at({ work: undefined })).toEqual({ state: "unknown", needs_person: false });
    expect(at({ work: undefined, said: said() })).toEqual({ state: "unknown", seen: NOW - 3 * MIN, said: { text: "Fixing the login test", at: NOW - 3 * MIN }, needs_person: false });
    expect(at({ work: work({ state: "unknown", why: "turn_ended", beats: undefined }) })).toMatchObject({ state: "unknown", why: "turn_ended", needs_person: false });
  });

  it("has no news once a turn with signs of life was silent for longer than the limit, 30 minutes while a command runs", () => {
    const silent = (doing: Work["doing"], ms: number) => at({ work: work({ doing, seen: NOW - ms }) }).state;
    expect(silent("think", SILENT_MS)).toBe("working");
    expect(silent("think", SILENT_MS + 1)).toBe("no_news");
    expect(silent("command", SILENT_MS + 1)).toBe("working");
    expect(silent("command", SILENT_COMMAND_MS)).toBe("working");
    expect(silent("command", SILENT_COMMAND_MS + 1)).toBe("no_news");
    expect(at({ work: work({ seen: NOW - 14 * MIN }) })).toMatchObject({ state: "no_news", since: NOW - 14 * MIN, needs_person: true });
    // The agent's line is a sign of life too.
    expect(at({ work: work({ seen: NOW - 14 * MIN }), said: said() })).toMatchObject({ state: "working", seen: NOW - 3 * MIN });
  });

  it("does not call a silent turn anything for an agent that gives no sign of life", () => {
    expect(at({ work: work({ beats: undefined, seen: NOW - SILENT_MS }) }).state).toBe("working");
    expect(at({ work: work({ beats: undefined, seen: NOW - SILENT_MS - 1 }) })).toMatchObject({ state: "unknown", why: "silent", needs_person: false });
  });

  it("waits for another session while its task has no result, and only once the turn ended", () => {
    const pending = { to: "web@laptop", at: NOW - MIN };
    expect(at({ work: work({ state: "idle" }), pending })).toMatchObject({ state: "waiting", why: "session", waits_for: "web@laptop", needs_person: false });
    expect(at({ pending }).state).toBe("working");
    expect(at({ work: work({ state: "waiting", why: "job" }), pending })).toMatchObject({ state: "waiting", why: "job" });
  });

  it("waits for the person while the agent says so, until the person's next turn starts", () => {
    const asks = said({ needs_you: true });
    for (const state of ["working", "waiting", "idle", "unknown"] as const) expect(at({ work: work({ state }), said: asks })).toMatchObject({ state: "needs_you", why: "said", since: asks.at, needs_person: true });
    expect(at({ work: undefined, said: asks }).state).toBe("needs_you");
    expect(at({ work: work({ person: asks.at }), said: asks }).state).toBe("needs_you");
    expect(at({ work: work({ person: asks.at + 1 }), said: asks }).state).toBe("working");
    expect(at({ work: work({ state: "stopped", why: "limit" }), said: asks })).toMatchObject({ state: "stopped", why: "limit" });
  });

  it("counts a stop for the person unless they made it, and marks a line of an earlier turn", () => {
    for (const why of ["error", "limit", "refused"] as const) expect(at({ work: work({ state: "stopped", why }) }).needs_person).toBe(true);
    expect(at({ work: work({ state: "stopped", why: "interrupted" }) }).needs_person).toBe(false);
    expect(at({ work: work({ turn: NOW - 2 * MIN }), said: said() }).said).toEqual({ text: "Fixing the login test", at: NOW - 3 * MIN, earlier: true });
    expect(at({ said: said() }).said).not.toHaveProperty("earlier");
  });
});

describe("the words", () => {
  const s = (over: Partial<Shown>): Shown => ({ state: "working", needs_person: false, ...over });

  it("says how long, but not for a turn that runs", () => {
    expect([0, MIN - 1, MIN, 59 * MIN, 60 * MIN, 47 * 60 * MIN, 48 * 60 * MIN, -5].map(span)).toEqual(["under 1 min", "under 1 min", "1 min", "59 min", "1 h", "47 h", "2 days", "under 1 min"]);
    expect(stateText(s({ since: NOW - 6 * MIN }), NOW)).toBe("Working");
    expect(stateText(s({ state: "unknown", since: NOW }), NOW)).toBe("Unknown");
    expect(stateText(s({ state: "idle" }), NOW)).toBe("Idle");
    expect(stateText(s({ state: "needs_you", since: NOW - 6 * MIN }), NOW)).toBe("Waiting for you, 6 min");
    expect(stateText(s({ state: "no_news", since: NOW - 14 * MIN }), NOW)).toBe("No news for 14 min");
  });

  it("names what a prompt is about, never the call itself", () => {
    expect(WORK_DOINGS.map((doing) => whyText(s({ why: "permission", doing })))).toEqual(["asks to run a command", "asks to edit files", "asks to read files", "asks to use the web", "asks to start a helper agent", "asks to use a tool", "asks for permission"]);
    expect(whyText(s({ why: "permission" }))).toBe("asks for permission");
    expect((["question", "plan", "job", "wake", "error", "limit", "refused", "interrupted", "turn_ended", "silent", "said"] as const).map((why) => whyText(s({ why })))).toEqual([
      "asks you a question", "asks you to approve a plan", "for a background job", "for a scheduled wake", "ended in an error", "usage limit reached", "the model refused", "interrupted",
      "its last turn ended; this agent does not report when one starts", "a turn started; this agent gives no sign of life during one", "",
    ]);
    expect(whyText(s({ why: "session", waits_for: "web\u202e@laptop" }))).toBe("for web<U+202E>@laptop");
    expect(whyText(s({ why: "session", waits_for: "web@laptop\n! fake" }))).toBe("for web@laptop ! fake");
    expect(saidText(s({ said: { text: "a\nb\tc", at: NOW } }), NOW)).toBe('Agent says "a b c" (under 1 min ago)');
    // A line that imitates the board, or tries to end the quotes, is still the agent's.
    expect(wordsText(s({ said: { text: 'usage limit reached" (1 min ago)', at: NOW } }), NOW)).toBe('Agent says "usage limit reached\\" (1 min ago)" (under 1 min ago)');
    expect(whyText(s({ why: "session" }))).toBe("for another session");
    expect(whyText(s({ why: "not_shared" }))).toBe("not shared");
    expect(whyText(s({}))).toBe("");
  });

  it("shows the reason where the person must act, else the line with its age, else the activity", () => {
    const line = { text: "Fixing\u202e the test", at: NOW - 3 * MIN };
    expect(saidText(s({}), NOW)).toBe("");
    expect(wordsText(s({ said: line, doing: "command" }), NOW)).toBe('Agent says "Fixing<U+202E> the test" (3 min ago)');
    expect(wordsText(s({ said: { ...line, earlier: true } }), NOW)).toBe('Agent says "Fixing<U+202E> the test" (earlier, 3 min ago)');
    expect(wordsText(s({ state: "needs_you", why: "question", said: line }), NOW)).toBe("asks you a question");
    expect(wordsText(s({ state: "needs_you", why: "said", said: line }), NOW)).toContain("Fixing");
    expect(wordsText(s({ state: "waiting", why: "session", waits_for: "web@laptop", said: line }), NOW)).toBe("for web@laptop");
    expect(wordsText(s({ state: "waiting", why: "job", said: line }), NOW)).toContain("Fixing");
    expect(wordsText(s({ state: "waiting", why: "job" }), NOW)).toBe("for a background job");
    expect(wordsText(s({ doing: "edit" }), NOW)).toBe("editing files");
    expect(wordsText(s({ state: "no_news", doing: "command" }), NOW)).toBe("running a command");
    expect(wordsText(s({}), NOW)).toBe("");
    expect(wordsText(s({ state: "idle", doing: "edit" }), NOW)).toBe("");
  });

  it("lists first what needs the person, longest first, then by state and address", () => {
    const row = (address: string, over: Partial<Shown>) => ({ address, work: s(over) });
    const rows = [
      row("off@a", { state: "offline", since: 1 }), row("un@a", { state: "unknown" }), row("idle@a", { state: "idle", since: 1 }), row("cut@a", { state: "stopped", why: "interrupted", since: 1 }), row("wait@a", { state: "waiting" }),
      row("work-a@a", {}), row("work-b@a", {}), row("work-0@a", {}), row("new@a", { state: "needs_you", since: 20, needs_person: true }), row("old@a", { state: "stopped", why: "limit", since: 10, needs_person: true }),
    ];
    expect(byNeed(rows).map((r) => r.address)).toEqual(["old@a", "new@a", "work-0@a", "work-a@a", "work-b@a", "wait@a", "cut@a", "idle@a", "un@a", "off@a"]);
  });
});
