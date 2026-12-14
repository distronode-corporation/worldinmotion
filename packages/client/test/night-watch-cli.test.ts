// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { promises as fs } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { NIGHT_WATCH_USAGE } from "@worldinmotion/nightwatch";
import type { Programs } from "../src/autostart.ts";
import { commandUsage } from "../src/cli.ts";
import { RelayHarness, run, scratch, term } from "./helpers.ts";

// `wim night-watch` is wired to the nightwatch package (whose own tests cover the phone path);
// these prove the wiring: flags, the config path from the working directory, the secret sources'
// program runner, and that no request leaves the machine on a dry run.

const SECRETS = {
  ONCALL_PHONE: "+15555550100",
  TWILIO_ACCOUNT_SID: `AC${"a".repeat(32)}`,
  TWILIO_API_KEY_SID: `SK${"b".repeat(32)}`,
  TWILIO_API_KEY_SECRET: `k-${Math.random().toString(36).slice(2)}`,
};

async function home(): Promise<string> {
  const root = await scratch("night-watch");
  const config = {
    v: 1,
    secrets: [{ source: "env" }, { source: "gsm", project: "my-project" }],
    phone: {
      provider: "twilio",
      toSecret: "ONCALL_PHONE",
      from: "+15555550199",
      credentials: { accountSid: "TWILIO_ACCOUNT_SID", keySid: "TWILIO_API_KEY_SID", keySecret: "TWILIO_API_KEY_SECRET" },
    },
    classes: { wake: { channel: "both" }, "agent-confirm": { channel: "sms" }, morning: { channel: "session" } },
  };
  await fs.writeFile(join(root, "nw.json"), JSON.stringify(config));
  return root;
}

describe("wim night-watch", () => {
  it("is in the usage, with its flags", () => {
    expect(commandUsage("night-watch")).toBe(NIGHT_WATCH_USAGE);
  });

  it("dry-runs a test call from a config named relative to the working directory, with no request made", async () => {
    const t = term(await home(), new RelayHarness(), {}, SECRETS);
    expect(await run(t, "night-watch", "test-call", "nw.json", "--dry-run", "--attempts", "3", "--summary", "Hello")).toBe(0);
    expect(t.out.some((l) => l.endsWith("night-watch: dry run: 3 attempts, one every 120s (start to start), ring 45s, answering machine detection up to 15s, star within 120s of the answer"))).toBe(true);
    expect(t.out.some((l) => l.includes("Night watch alert. Get to a computer. Hello"))).toBe(true);
    expect(t.out.at(-1)).toMatch(/night-watch: dry run: no call placed, no provider request made$/);
    expect([...t.out, ...t.err].join("\n")).not.toContain(SECRETS.TWILIO_API_KEY_SECRET);
  });

  it("dry-runs a test SMS with no flags but --dry-run", async () => {
    const t = term(await home(), new RelayHarness(), {}, SECRETS);
    expect(await run(t, "night-watch", "test-sms", "nw.json", "--dry-run")).toBe(0);
    expect(t.out.at(-1)).toMatch(/night-watch: dry run: no SMS sent, no provider request made$/);
  });

  it("asks gcloud through the process's program runner, and without one reads GSM as holding nothing", async () => {
    const asked: string[][] = [];
    const programs = {
      run: (cmd: string, args: readonly string[]) => {
        asked.push([cmd, ...args]);
        return Promise.resolve({ code: 1, stdout: "", stderr: "" });
      },
    } as unknown as Programs;
    const withRunner = term(await home(), new RelayHarness(), { programs }, {});
    expect(await run(withRunner, "night-watch", "preflight", "nw.json")).toBe(2);
    expect(asked).toEqual([["gcloud", "secrets", "versions", "access", "latest", "--secret=ONCALL_PHONE", "--project=my-project"]]);
    expect(withRunner.err).toEqual(["wim night-watch: no source holds the secret ONCALL_PHONE (tried: env, gsm project my-project)"]);

    const without = term(await home(), new RelayHarness(), {}, {});
    expect(await run(without, "night-watch", "preflight", "nw.json")).toBe(2);
    expect(without.err).toEqual(["wim night-watch: no source holds the secret ONCALL_PHONE (tried: env, gsm project my-project)"]);
  });

  it("refuses a bad usage, with controls in it made visible", async () => {
    const t = term(await home(), new RelayHarness(), {}, SECRETS);
    expect(await run(t, "night-watch", "test-call")).toBe(2);
    expect(t.err).toEqual([`wim night-watch: usage: ${NIGHT_WATCH_USAGE}`]);
    const bad = term(await home(), new RelayHarness(), {}, SECRETS);
    expect(await run(bad, "night-watch", "preflight", "no\u001bsuch.json")).toBe(2);
    expect(bad.err).toEqual(["wim night-watch: cannot read the config no<U+001B>such.json: ENOENT"]);
  });

  it("refuses its flags on other commands", async () => {
    const t = term(await home(), new RelayHarness(), {}, SECRETS);
    expect(await run(t, "status", "--dry-run")).toBe(2);
  });
});
