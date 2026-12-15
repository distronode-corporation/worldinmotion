// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";
import { compileRules, ConfigError, DEFAULT_MESSAGE, parseConfig, secretSources } from "../src/config.ts";
import { EnvSource, GsmSource, KeychainSource } from "../src/secrets.ts";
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
    expect(c.classes["agent-confirm"]).toEqual({ channel: "sms", quietChannel: "call", ackWindowMinutes: 10, rearmMinutes: 15 });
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

  it("holds pauseMaxHours to 1 to 24 and snoozeMaxHours to 1 to 72, whole hours", () => {
    for (const [key, bad] of [["pauseMaxHours", 0], ["pauseMaxHours", 25], ["pauseMaxHours", 1.5], ["snoozeMaxHours", 0], ["snoozeMaxHours", 73]] as const) {
      expect(refused({ ...baseConfig(), [key]: bad }).split(":")[0]).toBe(key);
    }
    expect(parse({ ...baseConfig(), pauseMaxHours: 24, snoozeMaxHours: 72 })).toMatchObject({ pauseMaxHours: 24, snoozeMaxHours: 72 });
    expect(parse({ ...baseConfig(), pauseMaxHours: 1, snoozeMaxHours: 1 })).toMatchObject({ pauseMaxHours: 1, snoozeMaxHours: 1 });
  });

  it("refuses a wake channel that places no call, by day or in quiet hours", () => {
    for (const [key, channel] of [["channel", "sms"], ["channel", "session"], ["quietChannel", "sms"], ["quietChannel", "session"]] as const) {
      const v = baseConfig();
      (v.classes as Record<string, Record<string, unknown>>).wake![key] = channel;
      expect(refused(v), `${key} ${channel}`).toBe(`classes.wake.${key}: a wake must place a call: use "call" or "both"`);
    }
    const ok = baseConfig();
    (ok.classes as Record<string, Record<string, unknown>>).wake = { channel: "call", quietChannel: "both" };
    expect(parseConfig(JSON.stringify(ok)).classes.wake).toEqual({ channel: "call", quietChannel: "both", rearmMinutes: 2 });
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

describe("the watcher's settings", () => {
  const prom = { type: "prometheus", name: "prom", url: "https://prom.example.com/api/v1/alerts", bearerSecret: "PROM_TOKEN" };
  const hook = { type: "alertmanager-webhook", name: "am", listen: "127.0.0.1:9096", tokenSecret: "AM_TOKEN" };
  const api = { type: "http-json", name: "api", url: "https://status.example.com/a", items: "/alerts", fields: { id: "/id", name: "/title" } };

  it("fills the defaults of the watcher's settings", () => {
    const c = parse(baseConfig());
    expect(c.stateDir).toBe("~/.local/state/wim-night-watch");
    expect(c.sources).toEqual([]);
    expect(c.rules).toEqual([]);
    expect(c.schedules).toEqual([]);
    expect([c.dedupeHours, c.tickSeconds]).toEqual([24, 5]);
    expect([c.pauseMaxHours, c.snoozeMaxHours]).toEqual([12, 12]);
    expect([c.classes.wake.rearmMinutes, c.classes["agent-confirm"].rearmMinutes, c.classes.morning.rearmMinutes]).toEqual([2, 15, 15]);
    expect(c.session).toBeUndefined();
  });

  it("refuses a tickSeconds below 1 or above 60, or not whole, with what it must be (#321)", () => {
    const why = "tickSeconds: must be a whole number of seconds from 1 to 60: the pause between the watcher's passes";
    for (const bad of [-5, -1, 0, 0.5, 61]) expect(refused({ ...baseConfig(), tickSeconds: bad }), String(bad)).toBe(why);
    for (const ok of [1, 60]) expect(parse({ ...baseConfig(), tickSeconds: ok }).tickSeconds).toBe(ok);
  });

  it("accepts a required alert on a polled source", () => {
    const c = parse({ ...baseConfig(), sources: [{ ...api, requireAlert: "Watchdog" }] });
    expect(c.sources[0]).toMatchObject({ requireAlert: "Watchdog" });
    expect(refused({ ...baseConfig(), sources: [{ ...api, requireAlert: "" }] })).toMatch(/^sources\.0\.requireAlert: /);
  });

  it("accepts every source type, rules, a session, quiet hours, schedules and health", () => {
    const c = parse({
      ...baseConfig(),
      sources: [prom, hook, api],
      rules: [
        { match: ['alertname="Watchdog"'], class: "ignore" },
        { match: ['alertname="Finding"', 'severity="critical"'], minValue: 7, class: "wake", sources: ["prom"] },
      ],
      session: { to: "oncall@laptop" },
      quietHours: { timezone: "America/New_York", start: "22:00", end: "07:00" },
      schedules: [{ name: "morning", at: "06:30", timezone: "America/New_York", prompt: " Write the report. " }],
      health: { pingUrlSecret: "PING_URL" },
    });
    expect(c.sources[0]).toMatchObject({ intervalSeconds: 120, downAfter: 3, downClass: "morning" });
    expect(c.sources[1]).toMatchObject({ staleMinutes: 300 });
    expect(c.session).toEqual({ to: "oncall@laptop", receiptSeconds: 60 });
    expect(c.schedules[0]).toMatchObject({ prompt: "Write the report.", include: "morning-list", windowHours: 4 });
    expect(c.health).toEqual({ pingUrlSecret: "PING_URL", everySeconds: 300 });
    const rules = compileRules(c);
    expect(rules[0]).toEqual({ match: [{ label: "alertname", op: "=", value: "Watchdog" }], class: "ignore" });
    expect(rules[1]).toMatchObject({ minValue: 7, sources: ["prom"], class: "wake" });
  });

  it("refuses a bad URL, zone, time, name, pointer and session", () => {
    const lines = refused({
      ...baseConfig(),
      sources: [
        { ...prom, url: "http://prom.example.com/" },
        { ...prom, name: "p2", url: "https://user:pw@prom.example.com/" },
        { ...prom, name: "Bad Name", url: "not a url" },
        { ...api, items: "alerts" },
      ],
      session: { to: "oncall" },
      quietHours: { timezone: "Mars/Olympus", start: "24:00", end: "7:00" },
    }).split("\n");
    expect(lines).toEqual([
      "session.to: must be a session address name@device",
      "sources.0.url: must be an https URL with no credentials in it",
      "sources.1.url: must be an https URL with no credentials in it",
      "sources.2.name: must be 1 to 32 of a-z, 0-9 and -, starting with a letter or digit",
      "sources.2.url: must be an https URL with no credentials in it",
      "sources.3.items: must be a JSON pointer such as /data/alerts",
      "quietHours.timezone: must be an IANA time zone such as America/New_York",
      "quietHours.start: must be a 24-hour time such as 06:30",
      "quietHours.end: must be a 24-hour time such as 06:30",
    ]);
  });

  it("checks across entries: duplicate names, listeners, matchers and the sources a rule names", () => {
    const lines = refused({
      ...baseConfig(),
      sources: [prom, prom, hook, { ...hook, name: "am2", listen: "0.0.0.0:9097" }, { ...hook, name: "am3", listen: "nowhere" }, { ...hook, name: "am4", listen: "0.0.0.0:9098", tls: { certPath: "c", keyPath: "k" } }],
      rules: [{ match: ["nope", 'x=~"("'], class: "wake", sources: ["prom", "ghost"] }],
      schedules: [
        { name: "m", at: "06:30", timezone: "UTC", prompt: "a" },
        { name: "m", at: "07:30", timezone: "UTC", prompt: "b" },
      ],
    }).split("\n");
    expect(lines).toEqual([
      "sources: two sources have the same name",
      "schedules: two schedules have the same name",
      "sources.3.listen: refusing to listen on 0.0.0.0 without TLS: the bearer token would cross the network in the clear (use tls, or a TLS proxy in front of a loopback listener)",
      'sources.4.listen: listen must be host:port, with an IP address or localhost (got "nowhere")',
      'rules.0.match.0: "nope" is not a matcher like name="value", name!="value", name=~"regex" or name!~"regex"',
      expect.stringContaining('rules.0.match.1: "x=~\\"(\\"": the regular expression does not compile'),
      "rules.0.sources: no source is named ghost",
    ]);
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

  it("builds a gsm source that runs gcloud by the absolute path the config gives", async () => {
    const v = baseConfig();
    v.secrets = [{ source: "gsm", project: "my-project", gcloud: "/opt/homebrew/bin/gcloud" }];
    const cmds: string[] = [];
    const run = (cmd: string) => (cmds.push(cmd), Promise.resolve({ code: 0, stdout: "v", stderr: "" }));
    expect(await secretSources(parse(v), {}, run)[0]!.get("A")).toBe("v");
    expect(cmds).toEqual(["/opt/homebrew/bin/gcloud"]);
  });

  it("refuses a gcloud path that is not absolute", () => {
    expect(refused({ ...baseConfig(), secrets: [{ source: "gsm", project: "my-project", gcloud: "bin/gcloud" }] })).toBe(
      "secrets.0.gcloud: must be an absolute path (command -v gcloud prints it)",
    );
  });

  it("builds a keychain source, which holds nothing off macOS", async () => {
    const v = baseConfig();
    v.secrets = [{ source: "keychain", service: "wim-night-watch" }, { source: "env" }];
    const run = () => Promise.resolve({ code: 0, stdout: "v", stderr: "" });
    const [kc] = secretSources(parse(v), {}, run, "linux");
    expect(kc).toBeInstanceOf(KeychainSource);
    expect(kc!.label).toBe("keychain service wim-night-watch");
    expect(await kc!.get("A")).toBeUndefined();
    expect(await secretSources(parse(v), {}, run, "darwin")[0]!.get("A")).toBe("v");
  });

  it("refuses a keychain service that is not a plain name", () => {
    expect(refused({ ...baseConfig(), secrets: [{ source: "keychain", service: "a b" }] })).toBe("secrets.0.service: must be 1 to 128 of letters, digits, ., _ and -");
  });
});
