// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { createHmac, randomBytes } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { WebSocket } from "ws";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { emptyState, readState } from "@worldinmotion/nightwatch/state";
import { voiceHost, type VoiceHostOptions } from "@worldinmotion/nightwatch/voice/host";
import type { Model } from "@worldinmotion/nightwatch/voice/model";
import type { Output, Relay } from "@worldinmotion/nightwatch/voice/relay";
import { exampleConfig, judgeDemo, unavailable } from "../src/voice-demo.ts";
import { rehearsal } from "../src/voice-rehearsal.ts";
import { demoMesh } from "../src/voice-mesh.ts";
import { scratch, until } from "./helpers.ts";

const account = "AC" + "a".repeat(32);
const number = "+15555550199";
const to = "+15555550100";
const call = "CA" + "1".repeat(32);
const authToken = randomBytes(24).toString("hex");
const origin = "https://demo.example.org";
const limits = { seconds: 60, concurrent: 1, dailyCalls: 10, centsPerMinute: 20, dailyCents: 500 };
const subject = { workspace: "test", person: "caller", region: "local", demo: true };
const model: Model = async (words) => {
  if (words.includes("affected")) return "impact";
  if (words.includes("investigate")) return "investigate";
  if (words.includes("acknowledge")) return "ack";
  if (words.includes("result")) return "result";
  return "status";
};
const sign = (data: string) => createHmac("sha1", authToken).update(data).digest("base64");
function signed(sid: string, inbound: boolean) {
  const params = new URLSearchParams({
    AccountSid: account, CallSid: sid, Direction: inbound ? "inbound" : "outbound-api",
    From: inbound ? to : number, To: inbound ? number : to,
  });
  const signature = sign(origin + "/voice" + [...params].flat().join(""));
  const setup = { type: "setup", callSid: sid, accountSid: account, sessionId: "VX" + "2".repeat(32) };
  return { body: params.toString(), signature, setup };
}
function database() {
  const db = new DatabaseSync(":memory:");
  onTestFinished(() => db.close());
  return db;
}
function connect(relay: Relay, sid: string, inbound: boolean) {
  const { body, signature, setup } = signed(sid, inbound);
  const xml = relay.webhook(signature, body)!;
  const path = xml.match(/\/relay\/[a-f0-9-]+/)![0];
  const output: Output[] = [];
  const handle = relay.connect(relay.claim(path, sign(origin + path))!, (m) => output.push(m));
  const send = (m: unknown) => handle.receive(JSON.stringify(m));
  const text = () => output.map((m) => m.type === "text" ? m.token : "[end]").join("");
  const keys = (value: string) => { for (const digit of value) send({ type: "dtmf", digit }); };
  const prompt = (voicePrompt: string) => send({ type: "prompt", last: true, voicePrompt });
  onTestFinished(handle.close);
  return { ...handle, send, text, keys, prompt, setup, output };
}

async function fixture() {
  const dir = await scratch("voice");
  let pin = "";
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  const enabled = vi.fn(() => true);
  const metric = vi.fn();
  const ordinary = vi.fn(async () => ({ ref: { id: "other", marker: "regular" }, status: "completed" }));
  const dialer = {
    startVoice: vi.fn(async () => ({ id: call, marker: "voice" })),
    readVoice: vi.fn(async () => ({ status: "completed", acknowledged: false })),
  };
  const state = emptyState();
  const options: VoiceHostOptions = {
    origin, account, number, authToken, limits, subject, enabled, region: "local", allowed: () => true, db: database(),
    metric, dialer, model,
    mesh: { eligible: () => [], check: unavailable },
    challenge: (issue) => {
      const incident = state.incidents[Object.keys(state.incidents)[0]!]!.id;
      pin = issue([{ action: "ack", incident }, ...options.mesh.eligible(incident).map((peer) =>
        ({ action: "investigate" as const, incident, peer: peer.id }))]);
    },
    watcher: {
      state, configPath: "demo", config: exampleConfig(), stateDir: dir, webhooks: new Map(),
      now: () => Date.now(), sleep: () => wait, log: () => undefined, secret: unavailable,
      fetch: async () => Response.json({ status: "success", data: { alerts: [{
        labels: { alertname: "Checkout", severity: "critical" }, state: "firing", annotations: { summary: "private" },
      }] } }),
      phone: { to, provider: {
        name: "offline", createCall: ordinary, endCall: async () => undefined, readCall: async () => ({ status: "completed", acknowledged: false }),
        sendSms: unavailable, ownedNumber: unavailable,
      } },
    },
  };
  return { options, pin: () => pin, dir, metric, enabled, release, ordinary, dialer };
}
afterEach(() => vi.useRealTimers());

it("wakes, interrupts, delegates over the isolated mesh, commits once, then resumes after verified callback", async () => {
  const f = await fixture();
  const mesh = await demoMesh();
  onTestFinished(() => mesh.close());
  f.options.mesh = mesh;
  const host = voiceHost(f.options);
  await host.watcher.tick();
  await until(() => f.dialer.startVoice.mock.calls.length === 1);
  const first = connect(host.relay, call, false);
  first.send(first.setup);
  first.keys("*");
  expect(first.text()).not.toContain("Checkout");
  first.keys(f.pin());
  expect(first.text()).toContain("Checkout alert, active");
  first.send({ type: "interrupt" });
  first.prompt("Who is affected?");
  await until(() => first.text().includes("failed checkout"), 5000);
  first.prompt("Investigate on North");
  await until(() => first.text().includes("queued"));
  first.prompt("I acknowledge this alert.");
  await until(() => first.text().includes("Retries stopped"));
  first.keys("*");
  first.close();
  f.release();
  await host.watcher.idle();
  const saved = Object.values((await readState(f.dir)).state.incidents);
  expect(saved).toHaveLength(1);
  expect(saved[0]).toMatchObject({ status: "acked", by: "phone" });
  expect(f.ordinary).not.toHaveBeenCalled();
  expect(f.metric).toHaveBeenCalledWith("cancel", expect.any(Number));
  expect(first.text()).not.toContain("private");
  await host.board.idle();
  const back = connect(host.relay, "CA" + "2".repeat(32), true);
  const oldPin = f.pin();
  back.send(back.setup);
  back.keys(oldPin);
  expect(back.text()).not.toContain("Checkout");
  back.keys(f.pin());
  expect(back.text()).toContain("Checkout alert, acknowledged");
  expect(back.text()).toContain("recent release");
  back.close();
}, 30000);

it("keeps regular retries after a rejected webhook and an early disconnect", async () => {
  const f = await fixture();
  const host = voiceHost(f.options);
  await host.watcher.tick();
  expect(host.relay.webhook("invalid", signed(call, false).body)).toBeUndefined();
  f.release();
  await host.watcher.idle();
  expect(f.ordinary).toHaveBeenCalledTimes(1);
  expect(Object.values(host.watcher.state.incidents)[0]!.status).toBe("paged");
});

it("retains the ordinary provider without an outbound voice dialer", async () => {
  const f = await fixture();
  const host = voiceHost({ ...f.options, dialer: undefined });
  f.release();
  await host.watcher.tick();
  await host.watcher.idle();
  expect(f.ordinary).toHaveBeenCalledTimes(2);
  expect(f.dialer.startVoice).not.toHaveBeenCalled();
});

it("blocks unsupported routes, cuts off a session at its deadline and handles a regional stop", async () => {
  const f = await fixture();
  for (const [region, workspace] of [["other", "a"], ["", "a"], ["local", ""]] as const) {
    expect(() => voiceHost({ ...f.options, region, subject: { ...subject, workspace, region: region === "" ? "" : "local" } })).toThrow("Unsupported");
  }
  const host = voiceHost(f.options);
  await host.watcher.tick();
  vi.useFakeTimers();
  const first = connect(host.relay, call, false);
  first.send(first.setup);
  await vi.advanceTimersByTimeAsync(55000);
  expect(first.text()).toMatch(/limit.*\[end\]/);
  vi.useRealTimers();
  f.release();
  await host.watcher.idle();
  vi.useFakeTimers();
  const second = connect(host.relay, "CA" + "3".repeat(32), true);
  f.enabled.mockReturnValue(false);
  second.send(second.setup);
  expect(second.text()).toBe("[end]");
  f.enabled.mockReturnValue(true);
  const next = connect(host.relay, "CA" + "4".repeat(32), true);
  next.send(next.setup);
  const i = Object.values(host.watcher.state.incidents)[0]!;
  for (const name of ["Search", "Payments", "private"]) {
    host.watcher.state.incidents[name] = { ...i, id: name, name, status: "listed", firing: false };
  }
  next.keys(f.pin());
  expect(next.text()).toContain("Service");
  expect(next.text()).not.toContain("private");
  f.enabled.mockReturnValue(false);
  f.options.db.exec("DROP TABLE calls");
  await vi.advanceTimersByTimeAsync(1000);
  expect(next.text()).toContain("Goodbye");
});

it("serves the actual judge endpoint on loopback and permits no outbound traffic", async () => {
  let pin = "";
  const demo = await judgeDemo({ origin, account, authToken, number, limits, db: database(), deliver: (value) => { pin = value; }, log: vi.fn(),
    enabled: () => true, metric: () => undefined, model });
  try {
    demo.server.listen(0, "127.0.0.1");
    await once(demo.server, "listening");
    const addr = "127.0.0.1:" + (demo.server.address() as AddressInfo).port;
    const { body, signature, setup } = signed(call, true);
    const response = await fetch("http://" + addr + "/voice", {
      method: "POST", body, headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": signature },
    });
    const path = (await response.text()).match(/\/relay\/[a-f0-9-]+/)![0];
    const socket = new WebSocket("ws://" + addr + path, { headers: { "x-twilio-signature": sign(origin + path) } });
    await once(socket, "open");
    let text = "";
    socket.on("message", (data) => { text += JSON.parse(data.toString()).token; });
    socket.send(JSON.stringify(setup));
    await until(() => pin.length === 8);
    for (const digit of pin) socket.send(JSON.stringify({ type: "dtmf", digit }));
    await until(() => text.includes("failed checkout"), 5000);
    socket.send(JSON.stringify({ type: "dtmf", digit: "*" }));
    await until(() => text.includes("Acknowledged"));
    await expect(unavailable()).rejects.toThrow("cannot send");
  } finally {
    await demo.close();
  }
}, 30000);

it("restricts the attended rehearsal to one explicit mock dial and a verified callback", async () => {
  const f = await fixture();
  let code = "";
  const log = vi.fn();
  const opts = {
    origin, account, authToken, number, destination: to, limits, db: database(), deliver: (value: string) => { code = value; },
    enabled: f.enabled, metric: f.metric, model, log,
    carrier: {
      startVoice: f.dialer.startVoice, readVoice: vi.fn(async () => ({ status: "in-progress", acknowledged: false })),
      endCall: vi.fn(async () => undefined),
    },
  };
  for (const destination of [number, "invalid"]) await expect(rehearsal({ ...opts, destination })).rejects.toThrow("destination");
  const run = await rehearsal(opts);
  try {
    await expect(run.begin()).rejects.toThrow("unavailable");
    run.server.listen(0, "127.0.0.1");
    await once(run.server, "listening");
    f.enabled.mockReturnValueOnce(false);
    await expect(run.begin()).rejects.toThrow("unavailable");
    const addr = "127.0.0.1:" + (run.server.address() as AddressInfo).port;
    async function phone(sid: string, inbound: boolean) {
      const { signature, body, setup } = signed(sid, inbound);
      const result = await fetch("http://" + addr + "/voice", {
        method: "POST", body, headers: { "x-twilio-signature": signature, "content-type": "application/x-www-form-urlencoded" },
      });
      const path = (await result.text()).match(/\/relay\/[a-f0-9-]+/)![0];
      const socket = new WebSocket("ws://" + addr + path, { headers: { "x-twilio-signature": sign(origin + path) } });
      await once(socket, "open");
      code = "";
      let answer = "";
      socket.on("message", (event) => { answer += JSON.parse(event.toString()).token ?? ""; });
      socket.send(JSON.stringify(setup));
      return { socket, answer: () => answer };
    }
    const early = await phone("CA" + "3".repeat(32), true);
    await until(() => early.socket.readyState === WebSocket.CLOSED);
    const end = run.begin();
    await until(() => opts.carrier.startVoice.mock.calls.length === 1);
    const first = await phone(call, false);
    await until(() => code.length === 8);
    for (const digit of code + "*") first.socket.send(JSON.stringify({ type: "dtmf", digit }));
    await until(() => first.answer().includes("Retries stopped"), 5000);
    first.socket.close();
    await end;
    expect(log).toHaveBeenCalledWith(expect.stringContaining("Watcher confirmed"));
    await expect(run.begin()).rejects.toThrow("unavailable");
    expect(opts.carrier.startVoice).toHaveBeenCalledOnce();
    expect(opts.carrier.endCall).toHaveBeenCalledOnce();
    const back = await phone("CA" + "4".repeat(32), true);
    await until(() => code.length === 8);
    for (const digit of code) back.socket.send(JSON.stringify({ type: "dtmf", digit }));
    await until(() => back.answer().includes("acknowledged"));
    back.socket.close();
  } finally {
    await run.close();
  }
  const capped = await rehearsal({ ...opts, limits: { ...limits, dailyCents: 1 } });
  try {
    capped.server.listen(0, "127.0.0.1");
    await once(capped.server, "listening");
    await capped.begin();
    expect(log).toHaveBeenCalledWith(expect.stringContaining("suppressed"));
    expect(log).toHaveBeenCalledWith(expect.stringContaining("No verified"));
    expect(opts.carrier.startVoice).toHaveBeenCalledOnce();
  } finally {
    await capped.close();
  }
}, 30000);
