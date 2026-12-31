// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { askWorker, demoDialer, demoMesh, sampleCheck } from "../src/voice-mesh.ts";
import type { MeshSession } from "../src/client.ts";

const request = { receipt: randomUUID(), incident: "0123456789", question: "investigate" as const };

it("runs a fixed calculation on two fresh devices over a real isolated relay", async () => {
  await expect(demoDialer("ws://127.0.0.1:9")("ws://127.0.0.1:90/mesh", {})).rejects.toThrow("Outside");
  const mesh = await demoMesh();
  try {
    const peers = mesh.eligible(request.incident);
    expect(peers.map((p) => p.name)).toEqual(["north", "south"]);
    const first = await Promise.all(peers.map((p) => mesh.check(p, request, AbortSignal.timeout(5000))));
    for (const answer of first) expect(answer).toMatchObject({ receipt: request.receipt, fact: "release" });
    expect(await mesh.check(peers[0]!, { ...request, question: "impact" }, AbortSignal.timeout(5000))).toMatchObject({ fact: "checkout" });
    await expect(mesh.check({ id: "other", name: "east" }, request, AbortSignal.timeout(50))).rejects.toThrow("Unknown");
  } finally {
    await mesh.close();
  }
  expect(sampleCheck("{}", 1)).toEqual({ kind: "refused" });
  expect(sampleCheck(JSON.stringify(request), 1, [])).toMatchObject({ answer: expect.stringContaining("healthy") });
  await expect(demoMesh(AbortSignal.abort())).rejects.toThrow();
}, 30000);

it("accepts a result only from the expected peer and task, never a routed message", async () => {
  const target = { id: "signed", address: "voice@north", name: "north" as const };
  const valid = { device: target.id, peer: target.address, kind: "result", reply_to: "job", status: "done", text: "42" };
  for (const change of [{}, { status: "declined" }, { text: "malformed" }]) {
    const bus = Object.assign(new EventEmitter(), { send: vi.fn(async () => ({ id: "job", results: [{ status: "routed" }] })) });
    const answer = askWorker(bus as unknown as MeshSession, target, request, AbortSignal.timeout(2000));
    for (const wrong of [{ device: "other" }, { peer: "other" }, { kind: "msg" }, { reply_to: "" }, { reply_to: "other" }]) {
      bus.emit("message", { ...valid, ...wrong, text: "0" });
    }
    bus.emit("message", { ...valid, ...change });
    if (Object.keys(change).length) await expect(answer).rejects.toThrow("verified");
    else expect(await answer).toBe(42);
    expect(bus.listenerCount("message")).toBe(0);
  }
  const limited = Object.assign(new EventEmitter(), { send: async () => ({ id: "job", results: [{ status: "limited" }] }) });
  await expect(askWorker(limited as unknown as MeshSession, target, request, AbortSignal.timeout(1000))).rejects.toThrow("verified");
  expect(limited.listenerCount("message")).toBe(0);
  const stop = new AbortController();
  const sender = Object.assign(new EventEmitter(), { send: async () => ({ id: "job", results: [{ status: "routed" }] }) });
  const pending = askWorker(sender as unknown as MeshSession, target, request, stop.signal);
  stop.abort();
  await expect(pending).rejects.toThrow();
  expect(sender.listenerCount("message")).toBe(0);
});
