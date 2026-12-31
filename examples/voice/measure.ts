// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { performance } from "node:perf_hooks";
import { Authority } from "@worldinmotion/nightwatch/voice/access";
import { Board } from "@worldinmotion/nightwatch/voice/board";
import { dialogue, type Metric, type Snapshot } from "@worldinmotion/nightwatch/voice/dialogue";
import { demoMesh } from "../../packages/client/src/voice-mesh.ts";

// Application timings only. No carrier audio, remote model, accounts or caller material.
const mesh = await demoMesh();
const db = new DatabaseSync(":memory:");
try {
  const item: Snapshot = { id: "0123456789", service: "checkout", severe: true, since: Date.now(), state: "active" };
  const subject = { workspace: "test", region: "local", person: "tester", demo: true };
  const board = new Board({
    db, subject, mesh, now: Date.now, permitted: () => true, available: () => true,
    snapshots: () => [item], commit: async () => false,
  });
  const authority = new Authority({ ...subject, now: Date.now, allowed: () => true });
  const timings: Record<Metric, number[]> = { cancel: [], first: [], model: [], tool: [] };
  let done: (answer: string) => void;
  let record = false;
  const session = dialogue({
    call: { direction: "inbound", call: "fixture", session: "fixture" },
    tools: board.tools(), authority, now: () => performance.now(),
    model: async () => "impact",
    metric: (key, ms) => { if (record) timings[key].push(ms); },
    send: (m) => { if (m.type === "text" && m.last) done(m.token); },
  });
  const ready = new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Warm-up timed out")), 5000);
    done = (line) => {
      if (!line.includes("affected")) return;
      clearTimeout(timer);
      resolve(line);
    };
  });
  for (const digit of authority.issue("fixture", subject, [])) session.input({ type: "dtmf", digit });
  await ready;
  record = true;
  for (let i = 0; i < 10; i++) {
    // Two worker tasks per question. Respect the default relay rate of one send per second.
    await delay(2200);
    const text = await new Promise<string>((resolve) => {
      done = resolve;
      session.input({ type: "prompt", last: true, voicePrompt: i % 2 ? "Who is affected?" : "What is the impact?" });
    });
    if (!text.includes("affected")) throw new Error("No fresh observation on turn " + (i+1) + ": " + text);
    session.input({ type: "interrupt" });
  }
  session.close();
  for (const [key, values] of Object.entries(timings)) {
    const sorted = values.sort((a, b) => a - b);
    const percentile = (q: number) => sorted[Math.ceil(q * sorted.length) - 1]!.toFixed(3);
    console.log(key, sorted.length, "samples in ms, median", percentile(.5), "p95", percentile(.95));
  }
} finally {
  await mesh.close();
  db.close();
}
