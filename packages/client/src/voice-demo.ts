// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfig, type PhoneProvider } from "@worldinmotion/nightwatch";
import { emptyState } from "@worldinmotion/nightwatch/state";
import { voiceHost, type VoiceHostOptions } from "@worldinmotion/nightwatch/voice/host";
import { voiceServer } from "@worldinmotion/nightwatch/voice/server";
import { demoMesh } from "./voice-mesh.ts";

// The judge path is inbound only. All outbound methods fail locally. There is
// no REST client, operational Watcher, production config or existing mesh.
export async function unavailable(): Promise<never> {
  throw new Error("The demo cannot send calls or messages");
}
export const noPhone: PhoneProvider = {
  name: "demo", createCall: unavailable, endCall: unavailable, readCall: unavailable, sendSms: unavailable, ownedNumber: unavailable,
};
export const exampleConfig = () => parseConfig(JSON.stringify({
  v: 1, secrets: [{ source: "env" }],
  phone: { provider: "twilio", from: "+15555550199", toSecret: "UNUSED_TO",
    credentials: { accountSid: "UNUSED_ACCOUNT", keySid: "UNUSED_KEY", keySecret: "UNUSED_SECRET" },
    call: { attempts: 2, finalSms: false } },
  classes: { wake: { channel: "call" }, "agent-confirm": { channel: "sms" }, morning: { channel: "session" } },
  sources: [{ type: "prometheus", name: "synthetic", url: "https://example.invalid" }],
  rules: [{ match: ['severity="critical"'], class: "wake" }],
}));

export type DemoOptions = Pick<VoiceHostOptions, "db" | "origin" | "account" | "authToken" | "number" | "limits" | "enabled" | "model" | "metric"> & {
  // Only an independent trusted operator gets the single-use verification code.
  deliver: (pin: string) => void;
  log: (line: string) => void;
};

export async function judgeDemo(options: DemoOptions) {
  const mesh = await demoMesh();
  const dir = await mkdtemp(join(tmpdir(), "wim-judge-"));
  const state = emptyState();
  const id = "0123456789";
  state.incidents.sample = {
    id, key: "sample", class: "wake", name: "Checkout", severity: "critical", source: "synthetic",
    summary: "", labels: {}, firing: true, firstSeen: Date.now() - 60000, lastSeen: Date.now(), status: "paged",
  };
  const region = "isolated-demo";
  const subject = { workspace: "synthetic", person: randomUUID(), region, demo: true };
  const host = voiceHost({
    ...options, dialer: undefined, subject, region, mesh, allowed: (_, incident) => incident === id,
    challenge: (issue) => options.deliver(issue([
      { incident: id, action: "ack" },
      ...mesh.eligible(id).map((peer) => ({ incident: id, action: "investigate" as const, peer: peer.id })),
    ])),
    watcher: {
      stateDir: dir, configPath: "synthetic", config: exampleConfig(), state, webhooks: new Map(),
      now: Date.now, sleep: unavailable, log: options.log, secret: unavailable, fetch: unavailable,
      phone: { provider: noPhone, to: "+15555550100" },
    },
  });
  const server = voiceServer(host.relay, host.budget.seconds * 1000);
  return {
    server,
    async close() {
      server.disconnect();
      await new Promise<void>((done) => server.close(() => done()));
      await host.board.idle();
      host.board.forget();
      await mesh.close();
      await rm(dir, { recursive: true, force: true, maxRetries: 5 });
    },
  };
}
