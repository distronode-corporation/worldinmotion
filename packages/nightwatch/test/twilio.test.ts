// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";
import { ProviderError } from "../src/escalate.ts";
import { buildTwiml, conferenceName, credentialProblem, escapeXml, FALLBACK_LINE, TWILIO_API, TWILIO_MAX_BODY, TwilioProvider, TWIML_MAX } from "../src/twilio.ts";
import { ACCOUNT, FAKE_FROM, FAKE_TO, fakeFetch, KEY_SECRET, KEY_SID } from "./helpers.ts";

const CREDS = { accountSid: ACCOUNT, keySid: KEY_SID, keySecret: KEY_SECRET };
const BASE = `${TWILIO_API}/Accounts/${ACCOUNT}`;
const AT = Date.UTC(2026, 11, 14, 3, 12, 5);

function provider(answers: Parameters<typeof fakeFetch>[0]) {
  const f = fakeFetch(answers);
  return { tw: new TwilioProvider(CREDS, { fetch: f.fetch, now: () => AT, random: () => "abc123" }), sent: f.sent };
}
const form = (body: string | undefined) => Object.fromEntries(new URLSearchParams(body ?? ""));
const json = (v: unknown) => ({ body: JSON.stringify(v) });

describe("TwiML", () => {
  it("says the message twice, asks for star and holds the line in the attempt's conference", () => {
    const xml = buildTwiml("Alert.", "disk full", "wake-1");
    expect(xml).toBe(
      '<?xml version="1.0" encoding="UTF-8"?><Response><Say loop="2">Alert. disk full</Say>' +
        "<Say>Press star to acknowledge. If you do not press star, this call will repeat.</Say>" +
        '<Dial hangupOnStar="true"><Conference beep="false" startConferenceOnEnter="true" endConferenceOnExit="true" waitUrl="">wake-1</Conference></Dial>' +
        '<Say loop="2">Acknowledged. Get to a computer now.</Say><Hangup/></Response>',
    );
  });

  it("is audible: the first verb speaks non-empty text, with nothing silent ahead of it (regression: 2026-12-15 silent wake calls)", () => {
    for (const [message, summary, spoken] of [
      ["Night watch alert. Get to a computer.", "PostgresFatal.", "Night watch alert. Get to a computer. PostgresFatal."],
      ["", "", FALLBACK_LINE],
      ["  ", " ", FALLBACK_LINE],
    ] as const) {
      const xml = buildTwiml(message, summary, "wake-1");
      const verbs = [...xml.matchAll(/<(Say|Play|Pause|Dial|Gather|Hangup|Record)\b[^>]*?(?:\/>|>([^<]*)<\/\1>)/g)].map((m) => ({ verb: m[1], text: (m[2] ?? "").trim() }));
      // The very first verb is speech, so whoever answers hears words at once.
      expect(verbs[0]).toEqual({ verb: "Say", text: spoken });
      for (const v of verbs.filter((x) => x.verb === "Say" || x.verb === "Play")) expect(v.text).not.toBe("");
      expect(xml).not.toContain("<Pause");
    }
  });

  it("escapes the message, the summary and the conference name", () => {
    const xml = buildTwiml("A & B", `<Say>"x"</Say> 'y'`, "c<1>");
    expect(xml).toContain("A &amp; B &lt;Say&gt;&quot;x&quot;&lt;/Say&gt; &apos;y&apos;");
    expect(xml).toContain("c&lt;1&gt;</Conference>");
    expect(escapeXml("&<>\"'")).toBe("&amp;&lt;&gt;&quot;&apos;");
  });

  it("puts a space for a character XML does not allow, and keeps the rest", () => {
    expect(escapeXml("a\u0000b\u001Bc\uFFFEd\uFFFFe\uD800f")).toBe("a b c d e f");
    expect(escapeXml("disk\t\r\n\u00FC\uE000\uFFFD\u{1F525}")).toBe("disk\t\r\n\u00FC\uE000\uFFFD\u{1F525}");
  });

  it("refuses TwiML over Twilio's limit", () => {
    expect(() => buildTwiml("m", "&".repeat(TWIML_MAX), "c")).toThrow(ProviderError);
  });

  it("names each attempt's conference uniquely", () => {
    expect(conferenceName(2, AT, () => "ff00aa")).toBe("wake-20261214031205-2-ff00aa");
    expect(conferenceName(1, AT)).not.toBe(conferenceName(1, AT));
    expect(conferenceName(1, AT)).toMatch(/^wake-20261214031205-1-[0-9a-f]{6}$/);
  });

  it("checks the credentials' shape, naming the field and never a value", () => {
    expect(credentialProblem(CREDS)).toBeUndefined();
    expect(credentialProblem({ ...CREDS, accountSid: "AC123" })).toBe("the account SID is not AC followed by 32 hex digits");
    expect(credentialProblem({ ...CREDS, keySid: ACCOUNT })).toBe("the API key SID is not SK followed by 32 hex digits");
    expect(credentialProblem({ ...CREDS, keySecret: "" })).toBe("the API key secret is empty");
  });
});

describe("TwilioProvider over REST", () => {
  it("creates a call with inline TwiML, no answering machine detection, and API-key Basic auth", async () => {
    const { tw, sent } = provider([json({ sid: "CA1", status: "queued" })]);
    const r = await tw.createCall({ to: FAKE_TO, from: FAKE_FROM, message: "Alert.", summary: "s", attempt: 3, ringSeconds: 45, amdTimeoutSeconds: 15 });
    expect(r).toEqual({ ref: { id: "CA1", marker: "wake-20261214031205-3-abc123" }, status: "queued" });
    expect(sent).toHaveLength(1);
    const s = sent[0]!;
    expect(s.url).toBe(`${BASE}/Calls.json`);
    expect(s.method).toBe("POST");
    expect(s.headers).toEqual({
      authorization: `Basic ${Buffer.from(`${KEY_SID}:${KEY_SECRET}`).toString("base64")}`,
      accept: "application/json",
      "content-type": "application/x-www-form-urlencoded",
    });
    expect(form(s.body)).toEqual({
      To: FAKE_TO,
      From: FAKE_FROM,
      Twiml: buildTwiml("Alert.", "s", "wake-20261214031205-3-abc123"),
      Timeout: "45",
    });
    // Synchronous detection holds the TwiML, so the person hears silence, and it read answering people as machines.
    expect(form(s.body)).not.toHaveProperty("MachineDetection");
  });

  it("a created call without a sid is an error, and a missing status reads as queued", async () => {
    await expect(provider([json({ status: "queued" })]).tw.createCall({ to: FAKE_TO, from: FAKE_FROM, message: "m", summary: "s", attempt: 1, ringSeconds: 45, amdTimeoutSeconds: 15 })).rejects.toThrow("named no sid");
    const r = await provider([json({ sid: "CA2" })]).tw.createCall({ to: FAKE_TO, from: FAKE_FROM, message: "m", summary: "s", attempt: 1, ringSeconds: 45, amdTimeoutSeconds: 15 });
    expect(r.status).toBe("queued");
  });

  it("reads a ringing call without asking about the conference", async () => {
    const { tw, sent } = provider([json({ sid: "CA1", status: "ringing" })]);
    expect(await tw.readCall({ id: "CA1", marker: "m" })).toEqual({ status: "ringing", acknowledged: false });
    expect(sent.map((s) => [s.method, s.url, s.body])).toEqual([["GET", `${BASE}/Calls/CA1.json`, undefined]]);
  });

  it("reads a machine answer without asking about the conference", async () => {
    const { tw, sent } = provider([json({ status: "in-progress", answered_by: "machine_start" })]);
    expect(await tw.readCall({ id: "CA1", marker: "m" })).toEqual({ status: "in-progress", answeredBy: "machine_start", acknowledged: false });
    expect(sent).toHaveLength(1);
    const fax = provider([json({ status: "in-progress", answered_by: "fax" })]);
    expect((await fax.tw.readCall({ id: "CA1", marker: "m" })).acknowledged).toBe(false);
    expect(fax.sent).toHaveLength(1);
  });

  it("asks for the attempt's conference by name with Status=completed explicitly", async () => {
    const { tw, sent } = provider([json({ status: "in-progress", answered_by: "human" }), json({ conferences: [{ friendly_name: "other" }, "junk", null] })]);
    expect(await tw.readCall({ id: "CA1", marker: "wake-x" })).toEqual({ status: "in-progress", answeredBy: "human", acknowledged: false });
    expect(sent[1]!.url).toBe(`${BASE}/Conferences.json?FriendlyName=wake-x&Status=completed&PageSize=20`);
    const none = provider([json({ status: "in-progress" }), json({})]);
    expect((await none.tw.readCall({ id: "CA1", marker: "m" })).acknowledged).toBe(false);
  });

  it("star: the conference completed while the call is still up is an acknowledgement", async () => {
    const { tw, sent } = provider([json({ status: "in-progress", answered_by: "human" }), json({ conferences: [{ friendly_name: "wake-x" }] }), json({ status: "in-progress" })]);
    expect(await tw.readCall({ id: "CA1", marker: "wake-x" })).toEqual({ status: "in-progress", answeredBy: "human", acknowledged: true });
    expect(sent).toHaveLength(3);
  });

  it("a hang-up inside the conference completes both, so it is not an acknowledgement", async () => {
    const { tw } = provider([json({ status: "in-progress" }), json({ conferences: [{ friendly_name: "wake-x" }] }), json({ status: "completed", answered_by: "unknown" })]);
    expect(await tw.readCall({ id: "CA1", marker: "wake-x" })).toEqual({ status: "completed", answeredBy: "unknown", acknowledged: false });
  });

  it("reads a call with no status as unknown", async () => {
    expect(await provider([json({})]).tw.readCall({ id: "CA1", marker: "m" })).toEqual({ status: "unknown", acknowledged: false });
  });

  it("ends a call with canceled before the answer and completed after", async () => {
    for (const [status, target] of [["queued", "canceled"], ["initiated", "canceled"], ["ringing", "canceled"], ["in-progress", "completed"]] as const) {
      const { tw, sent } = provider([json({ sid: "CA1" })]);
      await tw.endCall({ id: "CA1", marker: "m" }, status);
      expect([sent[0]!.method, sent[0]!.url, form(sent[0]!.body)]).toEqual(["POST", `${BASE}/Calls/CA1.json`, { Status: target }]);
    }
  });

  it("sends an SMS and reads back its sid and status", async () => {
    const { tw, sent } = provider([json({ sid: "SM1", status: "queued" }), json({})]);
    expect(await tw.sendSms(FAKE_TO, FAKE_FROM, "hello")).toEqual({ id: "SM1", status: "queued" });
    expect([sent[0]!.url, form(sent[0]!.body)]).toEqual([`${BASE}/Messages.json`, { To: FAKE_TO, From: FAKE_FROM, Body: "hello" }]);
    expect(await tw.sendSms(FAKE_TO, FAKE_FROM, "x")).toEqual({ id: "(no sid)", status: "unknown" });
  });

  it("looks a number up on the account, matching it exactly", async () => {
    const { tw, sent } = provider([
      json({ incoming_phone_numbers: [{ phone_number: "+15555550000" }, 7, { phone_number: FAKE_FROM, capabilities: { voice: true, sms: false } }] }),
      json({ incoming_phone_numbers: [] }),
      json({}),
      json({ incoming_phone_numbers: [{ phone_number: FAKE_FROM, capabilities: "x" }] }),
    ]);
    expect(await tw.ownedNumber(FAKE_FROM)).toEqual({ voice: true, sms: false });
    expect(sent[0]!.url).toBe(`${BASE}/IncomingPhoneNumbers.json?PhoneNumber=%2B15555550199&PageSize=5`);
    expect(await tw.ownedNumber(FAKE_FROM)).toBeUndefined();
    expect(await tw.ownedNumber(FAKE_FROM)).toBeUndefined();
    expect(await tw.ownedNumber(FAKE_FROM)).toEqual({ voice: false, sms: false });
  });

  it("an HTTP error carries Twilio's code and message, never the secret", async () => {
    const { tw } = provider([{ status: 401, body: JSON.stringify({ code: 20003, message: "Authenticate" }) }]);
    const err = (await tw.sendSms(FAKE_TO, FAKE_FROM, "x").catch((e: unknown) => e)) as ProviderError;
    expect(err).toBeInstanceOf(ProviderError);
    expect([err.status, err.code, err.message, err.retryable]).toEqual([401, 20003, "HTTP 401, code 20003: Authenticate", false]);
    expect(err.message).not.toContain(KEY_SECRET);
  });

  it("an HTTP error without a JSON body falls back to the status text; a string code is kept", async () => {
    const plain = provider([{ status: 503, body: "<html>", statusText: "Service Unavailable" }]);
    const e1 = (await plain.tw.sendSms(FAKE_TO, FAKE_FROM, "x").catch((e: unknown) => e)) as ProviderError;
    expect([e1.message, e1.retryable]).toEqual(["HTTP 503: Service Unavailable", true]);
    const coded = provider([{ status: 400, body: JSON.stringify({ code: "E1", message: 5 }), statusText: "Bad Request" }]);
    expect(((await coded.tw.sendSms(FAKE_TO, FAKE_FROM, "x").catch((e: unknown) => e)) as Error).message).toBe("HTTP 400, code E1: Bad Request");
    const odd = provider([{ status: 404, body: JSON.stringify({ code: { x: 1 } }), statusText: "Not Found" }]);
    expect(((await odd.tw.sendSms(FAKE_TO, FAKE_FROM, "x").catch((e: unknown) => e)) as ProviderError).code).toBeUndefined();
  });

  it("transport failures and non-object bodies are retryable errors", async () => {
    const down = provider([new TypeError("fetch failed")]);
    const e1 = (await down.tw.sendSms(FAKE_TO, FAKE_FROM, "x").catch((e: unknown) => e)) as ProviderError;
    expect([e1.message, e1.retryable]).toEqual(["transport: TypeError: fetch failed", true]);
    for (const body of ["not json", "[1,2]", "null"]) {
      const bad = provider([{ body }]);
      const e2 = (await bad.tw.sendSms(FAKE_TO, FAKE_FROM, "x").catch((e: unknown) => e)) as ProviderError;
      expect([e2.message, e2.retryable]).toEqual(["transport: HTTP 200 with a body that is not a JSON object", true]);
    }
    const empty = provider([{ body: "" }]);
    expect(await empty.tw.sendSms(FAKE_TO, FAKE_FROM, "x")).toEqual({ id: "(no sid)", status: "unknown" });
  });

  it("a body that fails while being read is a transport failure", async () => {
    const f = (async () => new Response(new ReadableStream({ pull: (c) => c.error(new Error("reset")) }))) as unknown as typeof fetch;
    const tw = new TwilioProvider(CREDS, { fetch: f, now: () => AT });
    await expect(tw.sendSms(FAKE_TO, FAKE_FROM, "x")).rejects.toThrow("transport: Error: reset");
  });

  it(`reads at most ${TWILIO_MAX_BODY} bytes of a response, streamed with no length or not, and cancels the rest`, async () => {
    const at = provider([{ body: " ".repeat(TWILIO_MAX_BODY - 2) + "{}" }]);
    expect(await at.tw.sendSms(FAKE_TO, FAKE_FROM, "x")).toEqual({ id: "(no sid)", status: "unknown" });
    const over = provider([{ status: 500, body: " ".repeat(TWILIO_MAX_BODY + 1) }]);
    const e = (await over.tw.sendSms(FAKE_TO, FAKE_FROM, "x").catch((x: unknown) => x)) as ProviderError;
    expect([e.status, e.message, e.retryable]).toEqual([500, `HTTP 500: a body over ${TWILIO_MAX_BODY} bytes`, true]);
    // A refusal that cannot succeed on retry keeps its status, oversized or not.
    const refused = provider([{ status: 401, body: " ".repeat(TWILIO_MAX_BODY + 1) }]);
    const r = (await refused.tw.sendSms(FAKE_TO, FAKE_FROM, "x").catch((x: unknown) => x)) as ProviderError;
    expect([r.status, r.retryable]).toEqual([401, false]);
    let pulled = 0;
    let cancelled = false;
    const chunk = new Uint8Array(64 * 1024);
    const endless = new ReadableStream<Uint8Array>({ pull: (c) => void (pulled++, c.enqueue(chunk)), cancel: () => void (cancelled = true) });
    const tw = new TwilioProvider(CREDS, { fetch: (async () => new Response(endless)) as unknown as typeof fetch, now: () => AT });
    await expect(tw.sendSms(FAKE_TO, FAKE_FROM, "x")).rejects.toThrow(`transport: HTTP 200 with a body over ${TWILIO_MAX_BODY} bytes`);
    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThanOrEqual(TWILIO_MAX_BODY / chunk.byteLength + 2);
  });
});
