// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { abortableSleep, E164, type TwilioProvider } from "@worldinmotion/nightwatch";
import { emptyState, readState } from "@worldinmotion/nightwatch/state";
import { voiceHost } from "@worldinmotion/nightwatch/voice/host";
import { voiceServer } from "@worldinmotion/nightwatch/voice/server";
import { exampleConfig, noPhone, unavailable, type DemoOptions } from "./voice-demo.ts";
import { demoMesh } from "./voice-mesh.ts";

type RehearsalOptions = DemoOptions & {
  destination: string;
  carrier: Pick<TwilioProvider, "startVoice" | "readVoice" | "endCall">;
};

/** An owner-only, one-shot rehearsal. No public trigger and no access to the
 * operator's alerts. Only the explicitly authorized first call can leave the
 * process. Fallback is observed locally, never sent to a second destination. */
export async function rehearsal(options: RehearsalOptions) {
  if (!E164.test(options.destination) || options.destination === options.number) throw new Error("Invalid rehearsal destination");
  const mesh = await demoMesh();
  const dir = await mkdtemp(join(tmpdir(), "wim-rehearsal-"));
  const state = emptyState();
  const stop = new AbortController();
  const config = exampleConfig();
  config.phone.from = options.number;
  config.phone.call.pressWindowSeconds = options.limits.seconds;
  const region = "isolated-demo";
  const subject = { workspace: "synthetic", person: randomUUID(), region, demo: true };
  const incident = () => Object.values(state.incidents)[0];
  const host = voiceHost({
    ...options, subject, region, mesh, dialer: options.carrier,
    allowed: (_, id) => Object.values(state.incidents).some((i) => i.id === id),
    challenge: (issue) => {
      const item = incident();
      if (!item) throw new Error("No rehearsal in progress");
      options.deliver(issue([
        { incident: item.id, action: "ack" },
        ...mesh.eligible(item.id).map((peer) => ({ action: "investigate" as const, peer: peer.id, incident: item.id })),
      ]));
    },
    watcher: {
      config, state, configPath: "synthetic", stateDir: dir, webhooks: new Map(), signal: stop.signal,
      now: Date.now, sleep: abortableSleep(stop.signal), log: () => undefined, secret: unavailable,
      fetch: async () => Response.json({ status: "success", data: { alerts: [{
        labels: { alertname: "Checkout", severity: "critical" }, state: "firing", annotations: {},
      }] } }),
      phone: {
        to: options.destination,
        provider: {
          ...noPhone, endCall: (ref, status) => options.carrier.endCall(ref, status),
          createCall: async () => {
            options.log("Conventional retry requested and suppressed in the rehearsal.");
            throw new Error("No further calls allowed");
          },
        },
      },
    },
  });
  const server = voiceServer(host.relay, host.budget.seconds * 1000);
  let started = false;
  async function begin(): Promise<void> {
    if (started || !server.listening || !options.enabled()) throw new Error("Rehearsal unavailable");
    started = true;
    await host.watcher.tick();
    await host.watcher.idle();
    const saved = Object.values((await readState(dir)).state.incidents);
    options.log(saved.some((row) => row.id === incident()!.id && row.status === "acked" && row.by === "phone")
      ? "Watcher confirmed this synthetic alert is acknowledged." : "No verified acknowledgment recorded.");
  }
  return {
    server, begin,
    async close() {
      stop.abort();
      server.disconnect();
      await new Promise<void>((done) => server.close(() => done()));
      await host.watcher.idle();
      await host.board.idle();
      host.board.forget();
      await mesh.close();
      await rm(dir, { recursive: true, force: true, maxRetries: 5 });
    },
  };
}
