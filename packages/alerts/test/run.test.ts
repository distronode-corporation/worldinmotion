// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it, onTestFinished } from "vitest";
import { startAlerts } from "../src/run.ts";
import { amPayload, Recorder, selfSignedTls, TOKEN } from "./helpers.ts";

describe("startAlerts", () => {
  it("needs the token in the environment before it listens", async () => {
    const io = new Recorder();
    await expect(startAlerts({ listen: { host: "127.0.0.1", port: 0 }, minSeverity: "info", tokenEnv: "T" }, io, {})).rejects.toThrow("environment variable T is not set");
  });

  it("serves, and keeps the token out of every log line", async () => {
    const io = new Recorder();
    io.error = new Error(`refused for ${TOKEN}`);
    const running = await startAlerts({ listen: { host: "127.0.0.1", port: 0 }, minSeverity: "info", tokenEnv: "T" }, io, { T: TOKEN });
    onTestFinished(() => running.close());
    const res = await fetch(`${running.url}/alertmanager`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(amPayload()) });
    expect(res.status).toBe(502);
    expect(io.logs).toEqual(["alerts: Alertmanager alert group [FIRING:1] not delivered: refused for [redacted]"]);
  });

  it("reads the TLS files for a listener beyond loopback", async () => {
    const tls = selfSignedTls();
    const io = new Recorder();
    const running = await startAlerts({ listen: { host: "0.0.0.0", port: 0 }, minSeverity: "info", tokenEnv: "T", tls: { certPath: tls.certPath, keyPath: tls.keyPath } }, io, { T: TOKEN });
    expect(running.url).toMatch(/^https:\/\/0\.0\.0\.0:\d+$/);
    await running.close();
  });
});
