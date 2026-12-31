// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { createHmac } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { WebSocket } from "ws";
import { expect, it, vi } from "vitest";
import { Relay, type Output, type RelayOptions } from "../src/voice/relay.ts";
import { voiceServer } from "../src/voice/server.ts";
import { ACCOUNT, FAKE_FROM, FAKE_TO, KEY_SECRET } from "./helpers.ts";

const origin = "https://voice.example.org";
const call = "CA" + "1".repeat(32);
const setup = { type: "setup", accountSid: ACCOUNT, callSid: call, sessionId: "VX" + "2".repeat(32) };
const form = { To: FAKE_TO, From: FAKE_FROM, Direction: "inbound", AccountSid: ACCOUNT, CallSid: call };
const sign = (url: string, data = "") => createHmac("sha1", KEY_SECRET).update(url + data).digest("base64");
const reply = { type: "text", token: "Hello ", last: false, interruptible: true } as const;
function fixture() {
  let now = 0;
  const close = vi.fn();
  const input = vi.fn();
  let send!: (message: Output) => void;
  const reserve = vi.fn<RelayOptions["reserve"]>(() => ({ direction: "inbound" }));
  const open = vi.fn<RelayOptions["open"]>((_, output) => {
    send = output;
    return { input, close };
  });
  const config = { account: ACCOUNT, authToken: KEY_SECRET, origin, number: FAKE_TO, now: () => now, reserve, open };
  const relay = new Relay(config);
  function hook(fields: Record<string, string> = form, suffix = "") {
    const body = new URLSearchParams(fields).toString() + suffix;
    const signature = sign(origin + "/voice", Object.keys(fields).sort().map((key) => key + fields[key]).join(""));
    return { body, signature, post: () => relay.webhook(signature, body) };
  }
  function ticket() {
    const path = hook().post()!.match(/\/relay\/[a-f0-9-]+/)![0];
    return { path, claim: () => relay.claim(path, sign(origin + path)) };
  }
  function connect() {
    const out = vi.fn();
    const conn = relay.connect(ticket().claim()!, out);
    return { out, ...conn, event: (m: unknown) => conn.receive(JSON.stringify(m)) };
  }
  return { relay, hook, ticket, connect, config, open, close, input, reserve, send: (m: Output) => send(m), expire: () => now = 30_000 };
}

it("checks the external URL, all form fields, account, direction and local number", () => {
  const { config, relay, hook, reserve } = fixture();
  expect(() => new Relay({ ...config, origin: "http://test" })).toThrow();
  expect(() => new Relay({ ...config, authToken: "" })).toThrow();
  expect(relay.webhook("", hook().body)).toBeUndefined();
  expect(hook(form, "&To=0").post()).toBeUndefined();
  for (const fields of [{ AccountSid: "" }, { CallSid: "" }, { Direction: "" }, { To: "" }, { To: FAKE_FROM }, { Direction: "outbound-api" }]) {
    expect(hook({ ...form, ...fields }).post()).toBeUndefined();
  }
  expect(reserve).not.toHaveBeenCalled();
  reserve.mockReturnValueOnce(undefined);
  expect(hook().post()).toContain("<Hangup/>");
  const xml = hook({ ...form, Direction: "outbound-api", To: FAKE_FROM, From: FAKE_TO }).post();
  expect(xml).toContain('reportInputDuringAgentSpeech="any"');
  expect(xml).toContain('echoPromptFiltering="true" partialPromptOnHangup="false"');
  expect(xml).not.toContain(FAKE_TO);
});

it("reserves once, signs the upgrade and consumes or expires its ticket", () => {
  const { relay, hook, reserve, ticket, expire } = fixture();
  expect(hook().post()).toBe(hook().post());
  const t = ticket();
  expect(reserve).toHaveBeenCalledOnce();
  expect(relay.claim(t.path, sign(origin))).toBeUndefined();
  expect(t.claim()?.call).toBe(call);
  expect(t.claim()).toBeUndefined();
  const other = ticket();
  expire();
  expect(other.claim()).toBeUndefined();
});

it("accepts the default port in the signed URL, and no other port, host or path", () => {
  const { relay, ticket } = fixture();
  const fields = { ...form, CallSid: "CA" + "4".repeat(32) };
  const body = new URLSearchParams(fields).toString();
  const data = Object.entries(fields).sort(([a], [b]) => (a < b ? -1 : 1)).flat().join("");
  for (const base of ["https://voice.example.org:8443", "https://voice.example.com:443", "http://voice.example.org:80"]) {
    expect(relay.webhook(sign(base + "/voice", data), body)).toBeUndefined();
  }
  expect(relay.webhook(sign(origin + ":443/other", data), body)).toBeUndefined();
  expect(relay.webhook(sign(origin + ":443/voice", data), body)).toContain("<ConversationRelay");
  for (const base of [origin, "wss://voice.example.org"]) {
    const { path } = ticket();
    expect(relay.claim(path, sign(base + ":8443" + path))).toBeUndefined();
    expect(relay.claim(path, sign(base + ":443" + path))?.call).toBe(call);
  }
});

it("correlates setup once, ignores partial transcripts, delivers early keys and cancels late speech", () => {
  const f = fixture();
  const { event, out, close } = f.connect();
  event(setup);
  event(setup);
  event({ type: "dtmf", digit: "*" });
  event({ type: "prompt", last: false, voicePrompt: "oh" });
  f.send(reply);
  event({ type: "interrupt", utteranceUntilInterrupt: "private" });
  event({ type: "prompt", last: true, voicePrompt: "status" });
  f.send({ ...reply, last: true });
  close();
  close();
  f.send(reply);
  event(setup);
  expect(f.open).toHaveBeenCalledExactlyOnceWith({ direction: "inbound", call, session: setup.sessionId }, expect.any(Function));
  expect(f.input.mock.calls.flat()).toEqual([{ type: "start" }, { type: "dtmf", digit: "*" }, { type: "interrupt" }, { type: "prompt", last: true, voicePrompt: "status" }]);
  expect(f.close).toHaveBeenCalledOnce();
  expect(out).toHaveBeenCalledTimes(2);
});

it("ends mismatched, malformed, premature and failed sessions without echoing errors", () => {
  for (const frame of [{ ...setup, accountSid: "" }, { ...setup, callSid: "CA" + "3".repeat(32) }, { type: "interrupt" }, {}, "bad"]) {
    const { receive, out } = fixture().connect();
    receive(frame === "bad" ? "{" : JSON.stringify(frame));
    expect(out).toHaveBeenCalledExactlyOnceWith({ type: "end" });
  }
  for (const frame of [{ type: "error" }, { ...setup, sessionId: "VX" + "3".repeat(32) }]) {
    const { event, out } = fixture().connect();
    event(setup);
    event(frame);
    expect(out).toHaveBeenCalledExactlyOnceWith({ type: "end" });
  }
});

it("exchanges real loopback HTTP and WebSocket frames with a hard deadline", async () => {
  const f = fixture();
  const server = voiceServer(f.relay, 350);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = "127.0.0.1:" + (server.address() as AddressInfo).port;
  const url = "http://" + addr + "/voice";
  const { body, signature } = f.hook();
  const headers = { "x-twilio-signature": signature, "content-type": "application/x-www-form-urlencoded; charset=utf-8" };
  const post = (value: string) => fetch(url, { headers, method: "POST", body: value });
  try {
    for (const req of [fetch(url), fetch(url + "/", { method: "POST" }), fetch(url, { method: "POST" }), fetch(url, { method: "POST", headers: { "x-twilio-signature": signature } }), post("x".repeat(90_000)), post("")]) {
      expect((await req).status).toBe(403);
    }
    f.reserve.mockImplementationOnce(() => { throw new Error("private"); });
    expect((await post(body)).status).toBe(403);
    const rejected = new WebSocket("ws://" + addr + "/bad");
    await once(rejected, "error");
    for (const end of ["end", "timeout", "oversize"]) {
      const xml = await (await post(body)).text();
      const path = xml.match(/\/relay\/[a-f0-9-]+/)![0];
      const client = new WebSocket("ws://" + addr + path, { headers: { "x-twilio-signature": sign("wss://voice.example.org" + path) } });
      await once(client, "open");
      const closed = once(client, "close");
      const ready = new Promise<void>((resolve) => f.input.mockImplementationOnce(() => resolve()));
      client.send(JSON.stringify(setup));
      await ready;
      const answer = once(client, "message");
      f.send(reply);
      expect(JSON.parse(String((await answer)[0]))).toEqual(reply);
      if (end === "end") f.send({ type: "end" });
      if (end === "oversize") client.send("x".repeat(20_000));
      await closed;
    }
    await vi.waitFor(() => expect(f.close).toHaveBeenCalledTimes(3));
  } finally {
    server.close();
  }
});
