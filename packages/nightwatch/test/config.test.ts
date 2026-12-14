// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";
import { ConfigError, DEFAULT_MESSAGE, parseConfig, secretSources } from "../src/config.ts";
import { EnvSource, GsmSource } from "../src/secrets.ts";
import { baseConfig } from "./helpers.ts";

const parse = (v: unknown) => parseConfig(JSON.stringify(v));
const refused = (v: unknown): string => {
  try {
    parse(v);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return (error as Error).message;
  }
  throw new Error("accepted");
};

describe("parseConfig", () => {
  it("accepts the smallest config and fills every default", () => {
    const c = parse(baseConfig());
    expect(c.phone.call).toEqual({ attempts: 20, intervalSeconds: 120, ringSeconds: 45, pressWindowSeconds: 120, amdTimeoutSeconds: 15, finalSms: true });
    expect(c.phone.message).toBe(DEFAULT_MESSAGE);
    expect(c.phone.smsFrom).toBeUndefined();
    expect(c.classes["agent-confirm"]).toEqual({ channel: "sms", quietChannel: "call", ackWindowMinutes: 10 });
  });

  it("keeps what the config sets", () => {
    const v = baseConfig();
    (v.phone as Record<string, unknown>).call = { attempts: 3, finalSms: false };
    (v.phone as Record<string, unknown>).smsFrom = "+15555550111";
    (v.phone as Record<string, unknown>).message = "  Wake up.  ";
    const c = parse(v);
    expect(c.phone.call.attempts).toBe(3);
    expect(c.phone.call.finalSms).toBe(false);
    expect(c.phone.smsFrom).toBe("+15555550111");
    expect(c.phone.message).toBe("Wake up.");
  });

  it("refuses text that is not JSON, or has a key twice", () => {
    expect(() => parseConfig("{")).toThrow("the config is not JSON");
    expect(() => parseConfig('{"v":1,"v":1}')).toThrow("the config has a key twice");
  });

  it("refuses an unknown key anywhere, by path", () => {
    expect(refused({ ...baseConfig(), extra: 1 })).toContain('(root): Unrecognized key: "extra"');
    const v = baseConfig();
    (v.phone as Record<string, unknown>).toNumber = "+15555550100";
    expect(refused(v)).toContain("phone: Unrecognized key");
    const w = baseConfig();
    (w.secrets as unknown[]).push({ source: "env", path: "x" });
    expect(refused(w)).toContain("secrets.2: Unrecognized key");
  });

  it("refuses a missing block or class, listing every problem", () => {
    const v = baseConfig();
    delete v.phone;
    delete (v.classes as Record<string, unknown>).morning;
    const msg = refused(v);
    expect(msg.split("\n")).toHaveLength(2);
    expect(msg).toContain("phone:");
    expect(msg).toContain("classes.morning:");
  });

  it("refuses values out of range, a bad channel, a version it does not know", () => {
    const v = baseConfig();
    (v.phone as Record<string, unknown>).call = { attempts: 61, intervalSeconds: 29, ringSeconds: 121, pressWindowSeconds: 59, amdTimeoutSeconds: 60 };
    (v.classes as Record<string, Record<string, unknown>>).wake!.channel = "pager";
    (v.classes as Record<string, Record<string, unknown>>).morning!.channel = "call";
    (v.classes as Record<string, Record<string, unknown>>)["agent-confirm"]!.ackWindowMinutes = 0;
    v.v = 2;
    const lines = refused(v).split("\n");
    expect(lines.map((l) => l.split(":")[0])).toEqual([
      "v",
      "phone.call.attempts",
      "phone.call.intervalSeconds",
      "phone.call.ringSeconds",
      "phone.call.pressWindowSeconds",
      "phone.call.amdTimeoutSeconds",
      "classes.wake.channel",
      "classes.agent-confirm.ackWindowMinutes",
      "classes.morning.channel",
    ]);
  });

  it("refuses a secret value where a secret name belongs, and a number that is not E.164", () => {
    const v = baseConfig();
    (v.phone as Record<string, unknown>).toSecret = "+15555550100";
    (v.phone as Record<string, unknown>).from = "5555550199";
    expect(refused(v)).toBe(
      "phone.toSecret: must be a secret name (letters, digits, _ and -), never a value\nphone.from: must be an E.164 number such as +15555550100",
    );
  });

  it("refuses bad secret sources: none, an unknown one, a bad project or prefix, the same one twice", () => {
    expect(refused({ ...baseConfig(), secrets: [] })).toBe("secrets: must list at least one secret source");
    expect(refused({ ...baseConfig(), secrets: [{ source: "vault" }] })).toContain("secrets.0");
    expect(refused({ ...baseConfig(), secrets: [{ source: "gsm", project: "X" }] })).toBe("secrets.0.project: must be a Google Cloud project id");
    expect(refused({ ...baseConfig(), secrets: [{ source: "env", prefix: "1X" }] })).toBe("secrets.0.prefix: must be the start of an environment variable name");
    expect(refused({ ...baseConfig(), secrets: [{ source: "env" }, { source: "env" }] })).toBe("secrets: lists the same source twice");
    expect(refused({ ...baseConfig(), secrets: Array.from({ length: 9 }, (_, i) => ({ source: "env", prefix: `P${i}_` })) })).toContain("secrets:");
  });

  it("refuses an empty or overlong message", () => {
    const v = baseConfig();
    (v.phone as Record<string, unknown>).message = "   ";
    expect(refused(v)).toContain("phone.message");
    (v.phone as Record<string, unknown>).message = "x".repeat(121);
    expect(refused(v)).toContain("phone.message");
  });
});

describe("secretSources", () => {
  it("builds the listed sources in order", async () => {
    const v = baseConfig();
    v.secrets = [{ source: "gsm", project: "my-project" }, { source: "env", prefix: "NW_" }];
    const run = () => Promise.resolve({ code: 1, stdout: "", stderr: "" });
    const [gsm, env] = secretSources(parse(v), { NW_A: "x" }, run);
    expect(gsm).toBeInstanceOf(GsmSource);
    expect(env).toBeInstanceOf(EnvSource);
    expect(gsm!.label).toBe("gsm project my-project");
    expect(await env!.get("A")).toBe("x");
  });
});
