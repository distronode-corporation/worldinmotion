// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { afterEach, expect, it, vi } from "vitest";
import { Authority, type Permit } from "../src/voice/access.ts";
import { dialogue, type Peer, type Snapshot, type Tools } from "../src/voice/dialogue.ts";
import { intentModel, minimize, type Model } from "../src/voice/model.ts";
import type { Output, Route } from "../src/voice/relay.ts";
import { Clock } from "./helpers.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { resolve, promise };
}
const subject = { person: "reader", workspace: "test", region: "local", demo: true };
const ack = { action: "ack", incident: "a" } as const;
const check = { action: "investigate", incident: "a", peer: "p" } as const;
const north: Peer = { id: "p", name: "north" };
const alert: Snapshot = { id: "a", service: "checkout", state: "active", since: 0, severe: true };
const second: Snapshot = { ...alert, id: "b", service: "search", severe: false };
afterEach(() => vi.useRealTimers());

it("binds a single-use permission to scope, call, person, time, verb and target", () => {
  const clock = new Clock();
  const allowed = vi.fn(() => true);
  const a = new Authority({ ...subject, now: clock.now, allowed });
  for (const delta of [{ demo: false }, { region: "other" }, { workspace: "other" }]) {
    expect(() => a.issue("c", { ...subject, ...delta }, [])).toThrow();
  }
  const wrong = a.issue("c", subject, [ack]);
  expect(a.redeem("x", wrong)).toBeUndefined();
  expect(a.redeem("c", wrong)).toBeUndefined();
  const old = a.issue("c", subject, []);
  clock.t += 90000;
  expect(a.redeem("c", old)).toBeUndefined();
  a.issue("b", subject, []);
  a.issue("c", subject, []);
  const code = a.issue("c", subject, [ack, check]);
  const user = a.redeem("c", code)!;
  expect(a.redeem("c", code)).toBeUndefined();
  expect(user.take({ ...ack, incident: "b" })).toBe(false);
  expect(user.take({ ...check, peer: "q" })).toBe(false);
  expect(user.take(check)).toBe(true);
  expect(user.take(check)).toBe(false);
  expect(user.take(ack)).toBe(true);
  expect(allowed).toHaveBeenCalledWith("reader", "a", "ack");
  clock.t += 180000;
  expect(user.canRead("a")).toBe(false);
  a.issue("c", subject, []);
  a.issue("d", subject, []);
  a.close("c");
  expect(user.take(ack)).toBe(false);
});

it("accepts only labels, redacts model input and bounds regional responses", async () => {
  expect(minimize("Who is affected? alex@example.com 5550100 token_123")).toBe("who is affected");
  const request = vi.fn<typeof fetch>();
  const model = intentModel("https://approved.example/v1/chat/completions", "local", request);
  expect(() => intentModel("http://other", "", request)).toThrow();
  expect(intentModel("http://127.0.0.1:8080/v1/chat/completions", "", request)).toBeTypeOf("function");
  const signal = new AbortController().signal;
  for (const content of ["impact", "read secret"]) {
    request.mockResolvedValueOnce(Response.json({ choices: [{ message: { content } }] }));
    expect(await model("who is affected", signal)).toBe(content === "impact" ? "impact" : "unknown");
  }
  for (const r of [new Response("", { status: 503 }), new Response("x".repeat(9000))]) {
    request.mockResolvedValueOnce(r);
    await expect(model("status", signal)).rejects.toThrow();
  }
});

function fixture(route: Route = { direction: "inbound" }, permits: Permit[] = [ack, check]) {
  const clock = new Clock();
  const allowed = vi.fn(() => true);
  const authority = new Authority({ ...subject, now: clock.now, allowed });
  const pin = authority.issue("c", subject, permits);
  const model = vi.fn<Model>().mockResolvedValue("status");
  const tools = {
    incidents: vi.fn<Tools["incidents"]>(() => [alert]),
    peers: vi.fn<Tools["peers"]>(() => [north]),
    inspect: vi.fn<Tools["inspect"]>().mockResolvedValue("checkout"),
    investigate: vi.fn<Tools["investigate"]>((a, id, p) => a.take({ action: "investigate", incident: id, peer: p.id }) ? "queued" : "offline"),
    ack: vi.fn<Tools["ack"]>().mockResolvedValue(true),
    resume: vi.fn<Tools["resume"]>(() => "new"),
    result: vi.fn<Tools["result"]>(() => "running"),
  };
  const metric = vi.fn();
  const out: Output[] = [];
  const send = vi.fn((m: Output) => { out.push(m); });
  const session = dialogue({ call: { ...route, call: "c", session: "s" }, model, tools, now: clock.now, metric, authority, send });
  const key = (digits: string) => { for (const digit of digits) session.input({ type: "dtmf", digit }); };
  const prompt = (voicePrompt: string) => session.input({ type: "prompt", voicePrompt, last: true });
  const interrupt = () => session.input({ type: "interrupt" });
  const text = () => out.map((m) => m.type === "text" ? m.token : "[end]").join("");
  const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
  const login = async () => { key(pin); await flush(); };
  session.input({ type: "start" });
  return { ...session, allowed, pin, clock, model, tools, metric, send, out, key, prompt, interrupt, text, flush, login };
}

it("introduces AI before verification and refuses speech, early star, unknown users and expired codes", async () => {
  const f = fixture({ direction: "outbound", incident: "a" });
  f.prompt("acknowledge this incident");
  f.key("*12#");
  expect(f.text()).toContain("Night Watch alert. I'm an artificial intelligence assistant.");
  expect(f.text()).not.toContain("Checkout");
  expect(f.model).not.toHaveBeenCalled();
  f.clock.t += 91000;
  f.key(f.pin.repeat(3));
  expect(f.text()).toMatch(/failed.*\[end\]/);
  expect(f.tools.incidents).not.toHaveBeenCalled();
  f.close();
  f.key("*");
  expect(f.tools.ack).not.toHaveBeenCalled();
});

it("selects the same incident even if ordering changes, handles disappearance and multiple alerts", async () => {
  const f = fixture();
  f.tools.incidents.mockReturnValue([alert, second]);
  await f.login();
  f.key("*");
  expect(f.text()).toContain("2 for Search");
  f.tools.incidents.mockReturnValue([second, alert]);
  f.key("2");
  await f.flush();
  expect(f.text()).toContain("Warning");
  expect(f.tools.inspect).toHaveBeenCalledWith("b", "impact", expect.any(AbortSignal));
  f.tools.incidents.mockReturnValue([alert]);
  f.key("*");
  expect(f.text()).toContain("unavailable");
  expect(f.tools.ack).not.toHaveBeenCalled();
  const empty = fixture();
  empty.tools.incidents.mockReturnValue([]);
  await empty.login();
  expect(empty.text()).toContain("no available");
});

it("answers short follow-ups and reports uncertainty without repeating stale results", async () => {
  const f = fixture();
  expect(f.text()).toContain("This is Night Watch. I'm an artificial intelligence assistant.");
  await f.login();
  expect(f.text()).toContain("Critical");
  f.key("#");
  expect(f.text().match(/Critical/g)).toHaveLength(2);
  f.key("7");
  for (const [intent, speech, answer] of [
    ["short", "shorter", "Checkout alert, active."], ["result", "result", "still checking"],
    ["agents", "list agents", "investigate on North."], ["help", "help", "Press star"], ["status", " ", "Press star"],
    ["change", "what changed", "recent release"], ["impact", "who is affected", "out of date"],
    ["goodbye", "bye", "Goodbye."],
  ] as const) {
    f.out.length = 0;
    if (intent === "change") f.tools.inspect.mockResolvedValueOnce("release");
    if (intent === "impact") f.tools.inspect.mockResolvedValueOnce("stale");
    f.model.mockResolvedValueOnce(intent);
    f.prompt(speech);
    await f.flush();
    expect(f.text()).toContain(answer);
  }
  expect(f.metric).toHaveBeenCalledWith("first", 0);
  const g = fixture();
  await g.login();
  g.key("0");
  expect(g.text()).toContain("[end]");
});

it("keeps the outbound target fixed, refreshes a callback and refuses unavailable actions", async () => {
  for (const [resume, answer] of [["unchanged", "No change"], ["queued", "queued"], ["new", "resolved"]] as const) {
    const f = fixture({ direction: "outbound", incident: "a" });
    f.tools.incidents.mockReturnValue([second, { ...alert, state: "resolved" }]);
    f.tools.resume.mockReturnValue(resume);
    await f.login();
    expect(f.text()).toContain(answer);
    f.key("*#");
    expect(f.tools.ack).not.toHaveBeenCalled();
  }
  const g = fixture();
  g.tools.incidents.mockReturnValueOnce([alert]).mockReturnValue([]);
  await g.login();
  expect(g.text()).toContain("cannot confirm");
});

it("never treats an imitation, partial command, negation, peer or model response as approval", async () => {
  const f = fixture(undefined, []);
  await f.login();
  f.model.mockResolvedValue("ack");
  for (const s of ["do not acknowledge this alert", "acknowledge", "you said acknowledge this alert", "acknowledge this alert"]) {
    f.prompt(s);
    await f.flush();
  }
  f.key("*");
  expect(f.tools.ack).not.toHaveBeenCalled();
  expect(f.text()).toContain("Say acknowledge");
  expect(f.text()).toContain("cannot confirm");
  f.model.mockResolvedValue("investigate");
  f.prompt("check north");
  await f.flush();
  expect(f.tools.investigate).not.toHaveBeenCalled();
});

it("checks a single exact agent, clarifying ambiguous targets and reporting queues honestly", async () => {
  const f = fixture();
  await f.login();
  f.model.mockResolvedValue("investigate");
  f.tools.peers.mockReturnValueOnce([]).mockReturnValueOnce([north, { ...north, id: "q" }]);
  for (const s of ["investigate", "check north", "please investigate on north", "check on north"]) {
    f.prompt(s);
    await f.flush();
  }
  expect(f.tools.investigate).toHaveBeenCalledTimes(1);
  expect(f.text()).toMatch(/offline.*share a name.*queued.*cannot confirm/);
});

it("offers only distinct spoken names and never acts on noise or a corrected command", async () => {
  const f = fixture();
  await f.login();
  f.out.length = 0;
  f.tools.peers.mockReturnValue([north, { ...north, id: "q" }, { id: "s", name: "south" }]);
  f.model.mockResolvedValue("investigate");
  f.prompt("investigate on north");
  await f.flush();
  expect(f.text()).toContain("Available agents. South. For example, say, investigate on South.");
  expect(f.text()).not.toContain("North");
  expect(f.tools.investigate).not.toHaveBeenCalled();
  f.model.mockResolvedValue("ack");
  for (const phrase of ["[noise]", "  ", "do not acknowledge this alert", "acknowledge this alert, wait, cancel"]) {
    f.prompt(phrase);
    await f.flush();
  }
  f.prompt("acknowledge this alert");
  f.prompt("no, wait");
  await f.flush();
  expect(f.tools.ack).not.toHaveBeenCalled();
  f.key("*");
  await f.flush();
  expect(f.tools.ack).toHaveBeenCalledOnce();
  expect(f.text()).toContain("Retries stopped");
});

it("shares a single in-flight commit across repeated keys, speech and hang-up", async () => {
  const f = fixture();
  await f.login();
  const save = deferred<boolean>();
  f.tools.ack.mockReturnValue(save.promise);
  f.model.mockResolvedValue("ack");
  f.prompt("I acknowledge this alert.");
  await f.flush();
  f.key("**");
  expect(f.tools.ack).toHaveBeenCalledTimes(1);
  expect(f.text()).not.toContain("stopped");
  save.resolve(true);
  await f.flush();
  expect(f.text().match(/stopped/g)).toHaveLength(1);
  const g = fixture();
  await g.login();
  g.key("*");
  g.close();
  await g.flush();
  expect(g.text()).not.toContain("stopped");
  const h = fixture();
  await h.login();
  h.tools.ack.mockResolvedValue(false);
  h.key("*");
  await h.flush();
  expect(h.text()).toContain("cannot confirm");
});

it("cancels late model and evidence replies, including an interruption during a text token", async () => {
  const f = fixture();
  await f.login();
  f.out.length = 0;
  const slow = deferred<"ack">();
  f.model.mockReturnValueOnce(slow.promise);
  f.prompt("acknowledge this alert");
  f.prompt("acknowledge this alert");
  f.interrupt();
  slow.resolve("ack");
  await f.flush();
  expect(f.model).toHaveBeenCalledTimes(1);
  expect(f.metric).toHaveBeenCalledWith("cancel", 0);
  expect(f.tools.ack).not.toHaveBeenCalled();
  f.tools.inspect.mockReturnValueOnce(new Promise(() => {}));
  f.prompt("status");
  await f.flush();
  f.interrupt();
  await f.flush();
  expect(f.text()).not.toContain("recent evidence");
  f.metric.mockImplementationOnce(() => f.interrupt());
  f.prompt("quick correction");
  await f.flush();
  f.send.mockImplementationOnce(() => f.interrupt());
  f.key("8");
  expect(f.text()).not.toContain("Press star");
});

it("rechecks permissions and incident state after asynchronous work", async () => {
  for (const reason of ["access", "gone", "resolved"]) {
    const f = fixture();
    f.tools.inspect.mockImplementation(async () => {
      if (reason === "access") f.allowed.mockReturnValue(false);
      else f.tools.incidents.mockReturnValue(reason === "gone" ? [] : [{ ...alert, state: "resolved" }]);
      return "checkout";
    });
    await f.login();
    expect(f.text()).not.toContain("confirmed failed");
    expect(f.text()).toContain(reason === "resolved" ? "resolved" : "cannot confirm");
  }
});

it("bounds a silent peer, slow model and service failures without echoing provider errors", async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.tools.inspect.mockReturnValueOnce(new Promise(() => {}));
  await f.login();
  await vi.advanceTimersByTimeAsync(1800);
  expect(f.text()).toContain("no recent evidence");
  f.model.mockReturnValueOnce(new Promise(() => {}));
  f.prompt("help");
  await vi.advanceTimersByTimeAsync(2500);
  expect(f.text()).toContain("regular on call process");
  const g = fixture();
  await g.login();
  g.model.mockRejectedValue(new Error("private"));
  g.prompt("what happened");
  await g.flush();
  expect(g.text()).not.toContain("private");
  expect(g.text()).toContain("[end]");
});
