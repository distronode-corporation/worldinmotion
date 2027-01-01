// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { nightWatch, NIGHT_WATCH_USAGE, type NightWatchDeps, type NightWatchFlags } from "../src/command.ts";
import { ProviderError } from "../src/escalate.ts";
import { fingerprint, type RunProgram } from "../src/secrets.ts";
import type { TwilioCredentials } from "../src/twilio.ts";
import { ACCOUNT, baseConfig, Clock, FAKE_FROM, FAKE_TO, fakeFetch, FakeProvider, KEY_SECRET, KEY_SID, scratch, type Step } from "./helpers.ts";

const SECRETS = { ONCALL_PHONE: FAKE_TO, TWILIO_ACCOUNT_SID: ACCOUNT, TWILIO_API_KEY_SID: KEY_SID, TWILIO_API_KEY_SECRET: KEY_SECRET };
const NO_FLAGS: NightWatchFlags = { dryRun: false };
const NO_GCLOUD: RunProgram = () => Promise.reject(Object.assign(new Error("spawn gcloud ENOENT"), { code: "ENOENT" }));

function setup(o: { config?: unknown; env?: Record<string, string>; scenarios?: Step[][]; run?: RunProgram; readError?: Error; notPerson?: NightWatchDeps["notPerson"] | null } = {}) {
  const clock = new Clock();
  const provider = new FakeProvider(o.scenarios ?? [], [], clock);
  const out: string[] = [];
  const err: string[] = [];
  const made: TwilioCredentials[] = [];
  const net = fakeFetch([]);
  const home = scratch();
  const deps: NightWatchDeps = {
    home,
    env: o.env ?? SECRETS,
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    fetch: net.fetch,
    now: clock.now,
    steady: clock.steady,
    sleep: clock.sleep,
    run: o.run ?? NO_GCLOUD,
    readFile: (path) => (o.readError !== undefined ? Promise.reject(o.readError) : path === "nw.json" ? Promise.resolve(JSON.stringify(o.config ?? baseConfig())) : Promise.reject(new Error("unexpected path"))),
    provider: (c) => {
      made.push(c);
      return provider;
    },
    ...(o.notPerson === null ? {} : { notPerson: o.notPerson ?? (() => undefined) }),
  };
  /** The log lines without their timestamps. */
  const said = () => out.map((l) => l.replace(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ night-watch: /, ""));
  /** A value's fingerprint under the salt the run made in its state directory. */
  const fp = (value: string): string => fingerprint(value, Buffer.from(readFileSync(join(home, ".local", "state", "wim-night-watch", "log-salt"), "utf8").trim(), "base64"));
  return { clock, provider, out, err, made, deps, said, fp, sent: net.sent };
}

describe("who may phone", () => {
  it("refuses test-call and test-sms, dry or not, unless the person runs them; preflight stays open", async () => {
    for (const [notPerson, why] of [[() => "an agent's variables are set", "an agent's variables are set"], [null, "this wim cannot tell"]] as const) {
      for (const [action, flags] of [["test-call", NO_FLAGS], ["test-sms", NO_FLAGS], ["test-call", { dryRun: true }], ["test-sms", { dryRun: true }]] as const) {
        const s = setup({ notPerson });
        expect(await nightWatch([action, "nw.json"], flags, s.deps)).toBe(2);
        expect(s.err).toEqual([`wim night-watch: only the person can run ${action}, at a terminal: ${why}`]);
        // Refused before any secret is read or any provider made.
        expect(s.made).toEqual([]);
        expect(s.provider.calls).toEqual([]);
      }
      const p = setup({ notPerson });
      expect(await nightWatch(["preflight", "nw.json"], NO_FLAGS, p.deps)).not.toBe(2);
    }
  });
});

describe("usage and config", () => {
  it("refuses a bad usage with exit 2 before reading anything", async () => {
    for (const argv of [[], ["nope", "nw.json"], ["test-call"], ["test-call", "nw.json", "extra"], ["ack", "nw.json"]]) {
      const s = setup();
      expect(await nightWatch(argv, NO_FLAGS, s.deps)).toBe(2);
      expect(s.err).toEqual(`wim night-watch: usage: ${NIGHT_WATCH_USAGE}`.split("\n"));
    }
    const s = setup();
    expect(await nightWatch(["ack", "nw.json", "XYZ"], NO_FLAGS, s.deps)).toBe(2);
    expect(s.err).toEqual(['wim night-watch: "XYZ" is not an incident id (10 hex digits, from wim night-watch status)']);
    for (const [argv, flags, line] of [
      [["snooze", "nw.json", "XYZ"], { ...NO_FLAGS, for: "1h" }, '"XYZ" is not an incident id (10 hex digits, from wim night-watch status)'],
      [["unsnooze", "nw.json", "XYZ"], NO_FLAGS, '"XYZ" is not an incident id (10 hex digits, from wim night-watch status)'],
      [["snooze", "nw.json", "0123456789"], NO_FLAGS, "snooze takes --for"],
      [["snooze", "nw.json", "0123456789"], { ...NO_FLAGS, for: "1h", until: "07:00" }, "--until is not an option of snooze"],
      [["snooze", "nw.json"], { ...NO_FLAGS, for: "1h" }, `usage: ${NIGHT_WATCH_USAGE}`],
    ] as const) {
      const t = setup();
      expect(await nightWatch(argv, flags, t.deps)).toBe(2);
      expect(t.err).toEqual(`wim night-watch: ${line}`.split("\n"));
    }
  });

  it("refuses flags on the actions that do not take them, and bad values", async () => {
    const cases: Array<[string, NightWatchFlags, string]> = [
      ["preflight", { dryRun: true }, "--dry-run is not an option of preflight"],
      ["test-sms", { dryRun: false, attempts: "2" }, "--attempts is not an option of test-sms"],
      ["preflight", { dryRun: false, summary: "x" }, "--summary is not an option of preflight"],
      ["status", { dryRun: false, once: true }, "--once is not an option of status"],
      ["units", { dryRun: false }, "units takes one of --launchd and --systemd"],
      ["units", { dryRun: false, launchd: true, systemd: true }, "units takes one of --launchd and --systemd"],
      ["ack", { dryRun: false }, "usage"],
      ["test-call", { dryRun: false, attempts: "0" }, "--attempts takes a whole number from 1 to 60"],
      ["test-call", { dryRun: false, attempts: "61" }, "--attempts takes a whole number from 1 to 60"],
      ["test-call", { dryRun: false, attempts: "2.5" }, "--attempts takes a whole number from 1 to 60"],
      ["test-call", { dryRun: false, summary: "\n\t" }, "--summary is empty"],
      ["pause", { dryRun: false }, "pause takes one of --for and --until"],
      ["pause", { dryRun: false, until: "07:00", for: "1h" }, "pause takes one of --for and --until"],
      ["pause", { dryRun: false, until: "7:00" }, "--until takes a time of day as HH:MM, 00:00 to 23:59"],
      ["pause", { dryRun: false, until: "24:00" }, "--until takes a time of day as HH:MM, 00:00 to 23:59"],
      ["pause", { dryRun: false, for: "1d" }, "--for takes a length as 90m, 2h or 1h30m"],
      ["resume", { dryRun: false, for: "1h" }, "--for is not an option of resume"],
      ["status", { dryRun: false, until: "07:00" }, "--until is not an option of status"],
    ];
    for (const [action, flags, line] of cases) {
      const s = setup();
      expect(await nightWatch([action, "nw.json"], flags, s.deps)).toBe(2);
      expect(s.err).toEqual(`wim night-watch: ${line === "usage" ? `usage: ${NIGHT_WATCH_USAGE}` : line}`.split("\n"));
    }
  });

  it("reports an unreadable config by its error code, or message", async () => {
    const a = setup({ readError: Object.assign(new Error("x"), { code: "ENOENT" }) });
    expect(await nightWatch(["preflight", "nw.json"], NO_FLAGS, a.deps)).toBe(2);
    expect(a.err).toEqual(["wim night-watch: cannot read the config nw.json: ENOENT"]);
    const b = setup({ readError: new Error("boom") });
    expect(await nightWatch(["preflight", "nw.json"], NO_FLAGS, b.deps)).toBe(2);
    expect(b.err).toEqual(["wim night-watch: cannot read the config nw.json: boom"]);
  });

  it("lists every problem of a refused config, one per line, before any secret is read", async () => {
    let ran = 0;
    const s = setup({ config: { ...baseConfig(), v: 2, extra: true }, run: () => (ran++, NO_GCLOUD("", [])) });
    expect(await nightWatch(["test-call", "nw.json"], NO_FLAGS, s.deps)).toBe(2);
    expect(s.err).toEqual(["wim night-watch: the config nw.json is refused:", "wim night-watch: v: Invalid input: expected 1", 'wim night-watch: (root): Unrecognized key: "extra"']);
    expect(ran).toBe(0);
    expect(s.made).toEqual([]);
  });

  it("names a secret no source holds, and the sources tried", async () => {
    const s = setup({ env: {} });
    expect(await nightWatch(["preflight", "nw.json"], NO_FLAGS, s.deps)).toBe(2);
    expect(s.err).toEqual(["wim night-watch: no source holds the secret ONCALL_PHONE (tried: env, gsm project my-project (could not read: gcloud is not on PATH (give its absolute path as \"gcloud\" in this gsm source)))"]);
    expect(s.said()).toEqual(["secret ONCALL_PHONE: not in env", 'secret ONCALL_PHONE: could not read gsm project my-project: gcloud is not on PATH (give its absolute path as "gcloud" in this gsm source)']);
  });

  it("refuses a destination that is not E.164 without showing it", async () => {
    const s = setup({ env: { ...SECRETS, ONCALL_PHONE: "6135550100" } });
    expect(await nightWatch(["preflight", "nw.json"], NO_FLAGS, s.deps)).toBe(2);
    expect(s.err).toEqual([`wim night-watch: the secret ONCALL_PHONE is not an E.164 number (${s.fp("6135550100")})`]);
    expect(s.err.join("")).not.toContain("6135550100");
  });

  it("refuses malformed Twilio credentials, naming the field", async () => {
    const s = setup({ env: { ...SECRETS, TWILIO_API_KEY_SID: ACCOUNT } });
    expect(await nightWatch(["preflight", "nw.json"], NO_FLAGS, s.deps)).toBe(2);
    expect(s.err).toEqual(["wim night-watch: the Twilio credentials are malformed: the API key SID is not SK followed by 32 hex digits"]);
  });

  it("reads secrets from GSM through gcloud when the environment lacks them", async () => {
    const asked: string[] = [];
    const run: RunProgram = (_cmd, args) => {
      const name = args.find((a) => a.startsWith("--secret="))!.slice(9);
      asked.push(name);
      return Promise.resolve({ code: 0, stdout: `${SECRETS[name as keyof typeof SECRETS]}\n`, stderr: "" });
    };
    const s = setup({ env: {}, run });
    expect(await nightWatch(["test-sms", "nw.json"], { dryRun: true }, s.deps)).toBe(0);
    expect(asked).toEqual(["ONCALL_PHONE", "TWILIO_ACCOUNT_SID", "TWILIO_API_KEY_SID", "TWILIO_API_KEY_SECRET"]);
    expect(s.said()).toContain(`secret TWILIO_API_KEY_SECRET: from gsm project my-project (${s.fp(KEY_SECRET)})`);
  });

  it("passes other errors through", async () => {
    const s = setup();
    s.deps.readFile = () => Promise.resolve(JSON.stringify(baseConfig()));
    s.deps.run = NO_GCLOUD;
    s.deps.provider = () => {
      throw new TypeError("bug");
    };
    await expect(nightWatch(["preflight", "nw.json"], NO_FLAGS, s.deps)).rejects.toThrow("bug");
  });
});

describe("never prints a secret", () => {
  it("logs fingerprints only, in every action", async () => {
    for (const [action, flags] of [["preflight", NO_FLAGS], ["test-sms", { dryRun: true }], ["test-call", { dryRun: true }]] as const) {
      const s = setup();
      await nightWatch([action, "nw.json"], flags, s.deps);
      const all = [...s.out, ...s.err].join("\n");
      for (const v of Object.values(SECRETS)) expect(all).not.toContain(v);
      expect(s.said()).toContain(`destination ${s.fp(FAKE_TO)}; caller id ${FAKE_FROM}; texts from ${FAKE_FROM}`);
    }
  });
});

describe("preflight", () => {
  it("checks the caller id on the account and passes, placing nothing", async () => {
    const s = setup();
    expect(await nightWatch(["preflight", "nw.json"], NO_FLAGS, s.deps)).toBe(0);
    expect(s.said().slice(-2)).toEqual([
      `preflight: ${FAKE_FROM} is on the account, voice=true sms=true`,
      "preflight OK: secrets resolved, credentials accepted, numbers checked; no call placed, no SMS sent",
    ]);
    expect(s.made).toEqual([{ accountSid: ACCOUNT, keySid: KEY_SID, keySecret: KEY_SECRET }]);
    expect(s.provider.calls).toEqual([]);
    expect(s.provider.sms).toEqual([]);
  });

  it("fails on a number the account does not hold", async () => {
    const s = setup();
    s.provider.numbers = {};
    expect(await nightWatch(["preflight", "nw.json"], NO_FLAGS, s.deps)).toBe(1);
    expect(s.said().at(-1)).toBe(`PREFLIGHT FAIL: ${FAKE_FROM} is not a number on this FakeTel account`);
  });

  it("fails when the caller id cannot call or text", async () => {
    const s = setup();
    s.provider.numbers = { [FAKE_FROM]: { voice: false, sms: false } };
    expect(await nightWatch(["preflight", "nw.json"], NO_FLAGS, s.deps)).toBe(1);
    expect(s.said().slice(-2)).toEqual([`PREFLIGHT FAIL: the caller id ${FAKE_FROM} cannot place calls`, `PREFLIGHT FAIL: the SMS sender ${FAKE_FROM} cannot send texts`]);
  });

  it("checks a separate SMS sender for texts only", async () => {
    const config = baseConfig();
    (config.phone as Record<string, unknown>).smsFrom = "+15555550111";
    const ok = setup({ config });
    ok.provider.numbers = { [FAKE_FROM]: { voice: true, sms: false }, "+15555550111": { voice: false, sms: true } };
    expect(await nightWatch(["preflight", "nw.json"], NO_FLAGS, ok.deps)).toBe(0);
    const bad = setup({ config });
    bad.provider.numbers = { [FAKE_FROM]: { voice: true, sms: false }, "+15555550111": { voice: true, sms: false } };
    expect(await nightWatch(["preflight", "nw.json"], NO_FLAGS, bad.deps)).toBe(1);
    expect(bad.said().at(-1)).toBe("PREFLIGHT FAIL: the SMS sender +15555550111 cannot send texts");
  });

  it("reports a provider refusal, and passes other errors through", async () => {
    const s = setup();
    s.provider.numberError = new ProviderError(401, 20003, "Authenticate");
    expect(await nightWatch(["preflight", "nw.json"], NO_FLAGS, s.deps)).toBe(1);
    expect(s.said().at(-1)).toBe("PREFLIGHT FAIL: FakeTel answered: HTTP 401, code 20003: Authenticate");
    const b = setup();
    b.provider.ownedNumber = () => Promise.reject(new TypeError("bug"));
    await expect(nightWatch(["preflight", "nw.json"], NO_FLAGS, b.deps)).rejects.toThrow("bug");
  });

  it("uses the real Twilio provider when none is injected", async () => {
    const s = setup();
    delete s.deps.provider;
    const net = fakeFetch([{ body: JSON.stringify({ incoming_phone_numbers: [{ phone_number: FAKE_FROM, capabilities: { voice: true, sms: true } }] }) }]);
    s.deps.fetch = net.fetch;
    expect(await nightWatch(["preflight", "nw.json"], NO_FLAGS, s.deps)).toBe(0);
    expect(net.sent.map((r) => r.url)).toEqual([`https://api.twilio.com/2010-04-01/Accounts/${ACCOUNT}/IncomingPhoneNumbers.json?PhoneNumber=%2B15555550199&PageSize=5`]);
  });
});

describe("test-sms", () => {
  it("dry run: prints the text and sends nothing", async () => {
    const s = setup();
    expect(await nightWatch(["test-sms", "nw.json"], { dryRun: true, summary: "Hello\nthere" }, s.deps)).toBe(0);
    expect(s.said().slice(-2)).toEqual([`dry run: would text ${s.fp(FAKE_TO)} from ${FAKE_FROM}: "Night watch alert. Get to a computer. Hello there"`, "dry run: no SMS sent, no provider request made"]);
    expect(s.provider.sms).toEqual([]);
  });

  it("sends one text and says that accepted is not delivered", async () => {
    const s = setup();
    expect(await nightWatch(["test-sms", "nw.json"], NO_FLAGS, s.deps)).toBe(0);
    expect(s.provider.sms).toEqual([{ to: FAKE_TO, from: FAKE_FROM, body: "Night watch alert. Get to a computer. Test message. No emergency." }]);
    expect(s.said().at(-1)).toBe("test SMS SM1 accepted by FakeTel (status queued); accepted is not delivered: check the phone");
  });

  it("reports a refused text with exit 1, and passes other errors through", async () => {
    const s = setup();
    s.provider.smsError = new ProviderError(400, 30034, "unregistered sender");
    expect(await nightWatch(["test-sms", "nw.json"], NO_FLAGS, s.deps)).toBe(1);
    expect(s.said().at(-1)).toBe("test SMS FAILED: HTTP 400, code 30034: unregistered sender");
    // A provider's error text that quotes the number or a credential is masked (the number with or without its +).
    const r = setup();
    r.provider.smsError = new ProviderError(400, 21211, `The 'To' number ${FAKE_TO} (${FAKE_TO.slice(1)}) is not valid for key ${SECRETS["TWILIO_API_KEY_SECRET"]}`);
    expect(await nightWatch(["test-sms", "nw.json"], NO_FLAGS, r.deps)).toBe(1);
    expect(r.said().at(-1)).toBe("test SMS FAILED: HTTP 400, code 21211: The 'To' number [redacted] ([redacted]) is not valid for key [redacted]");
    const b = setup();
    b.provider.sendSms = () => Promise.reject(new TypeError("bug"));
    await expect(nightWatch(["test-sms", "nw.json"], NO_FLAGS, b.deps)).rejects.toThrow("bug");
    // A bug's error that quotes a secret is masked before it goes on; something thrown that is not an Error passes as is.
    const c = setup();
    c.provider.sendSms = (to) => Promise.reject(new TypeError(`bug with ${to}`));
    const thrown = (await nightWatch(["test-sms", "nw.json"], NO_FLAGS, c.deps).catch((e: unknown) => e)) as Error;
    expect(thrown.message).toBe("bug with [redacted]");
    expect(thrown.stack).not.toContain(FAKE_TO);
    const d = setup();
    d.provider.sendSms = () => Promise.reject("plain");
    await expect(nightWatch(["test-sms", "nw.json"], NO_FLAGS, d.deps)).rejects.toBe("plain");
  });
});

describe("test-call", () => {
  it("dry run: prints the plan and the TwiML and places nothing", async () => {
    const s = setup();
    expect(await nightWatch(["test-call", "nw.json"], { dryRun: true }, s.deps)).toBe(0);
    const said = s.said();
    expect(said).toContain("dry run: 2 attempts, one every 120s (start to start), ring 45s, no answering machine detection, star within 120s of the answer");
    expect(said).toContain(`dry run: final SMS from ${FAKE_FROM} if no attempt is acknowledged`);
    expect(said.find((l) => l.startsWith("<?xml"))).toContain("Night watch alert. Get to a computer. Test call. No emergency.");
    expect(said.at(-1)).toBe("dry run: no call placed, no provider request made");
    expect(s.provider.calls).toEqual([]);
  });

  it("dry run with the final SMS off and an attempt count", async () => {
    const config = baseConfig();
    (config.phone as Record<string, unknown>).call = { finalSms: false };
    const s = setup({ config });
    expect(await nightWatch(["test-call", "nw.json"], { dryRun: true, attempts: "5", summary: "Hi" }, s.deps)).toBe(0);
    expect(s.said()).toContain("dry run: 5 attempts, one every 120s (start to start), ring 45s, no answering machine detection, star within 120s of the answer");
    expect(s.said()).toContain("dry run: final SMS off");
  });

  it("rings twice by default: voicemail, then a press, exit 0", async () => {
    const s = setup({ scenarios: [[{ status: "ringing" }, { status: "in-progress", answeredBy: "machine_start" }], [{ status: "in-progress", answeredBy: "human", ack: true }]] });
    expect(await nightWatch(["test-call", "nw.json"], NO_FLAGS, s.deps)).toBe(0);
    expect(s.provider.calls.map((c) => [c.attempt, c.summary, c.message])).toEqual([
      [1, "Test call. No emergency.", "Night watch alert. Get to a computer."],
      [2, "Test call. No emergency.", "Night watch alert. Get to a computer."],
    ]);
    expect(s.said()).toContain("ACKNOWLEDGED on attempt 2");
  });

  it("exits 1 when no attempt is acknowledged, after the final SMS", async () => {
    const s = setup({ scenarios: [[{ status: "no-answer" }]] });
    expect(await nightWatch(["test-call", "nw.json"], { dryRun: false, attempts: "1" }, s.deps)).toBe(1);
    expect(s.provider.sms).toEqual([{ to: FAKE_TO, from: FAKE_FROM, body: "Night watch alert. Get to a computer. Test call. No emergency. 1 call was not acknowledged." }]);
  });

  it("an interrupt ends the live call and exits 130", async () => {
    const s = setup({ scenarios: [[{ status: "ringing" }]] });
    s.clock.interruptAt(2);
    const ctl = new AbortController();
    expect(await nightWatch(["test-call", "nw.json"], NO_FLAGS, { ...s.deps, signal: ctl.signal })).toBe(130);
    expect(s.provider.ended).toEqual([{ id: "CA1", status: "ringing" }]);
    expect(s.said().at(-1)).toBe("interrupted; exiting");
  });
});
