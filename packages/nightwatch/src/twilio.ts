// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// Twilio as a PhoneProvider, over its REST API with an API key, and with no webhook server:
//
// - The call's TwiML is inline (`Twiml`) and starts speaking the moment the call is answered. No
//   answering machine detection is asked for: synchronous detection holds the TwiML until it
//   decides, so a person hears silence meanwhile, and on 2026-12-15 it read three of four calls a
//   person answered as `machine_start`, which the wake loop hung up 4 to 6 s in, nothing said. A
//   voicemail that answers may miss the message or keep only its end (speech starts during the
//   greeting, before recording does), and the press window ends the call. The config's
//   `amdTimeoutSeconds` is still accepted, and unused here.
// - Press-to-acknowledge is STAR, not a digit. A <Gather> posts its digits only to an absolute
//   `action` URL, which needs a server. <Dial hangupOnStar="true"> into a one-person <Conference>
//   continues to the next verb with no URL, and a conference is a REST resource: the attempt's
//   conference reading `completed` while the call is still `in-progress` means star was pressed.
//   A hang-up inside the conference ends both at once, so it never reads as an acknowledgement.

import { randomBytes } from "node:crypto";
import { readBounded } from "./body.ts";
import { ProviderError, type CallRef, type CallRequest, type CallState, type PhoneProvider } from "./escalate.ts";

export const TWILIO_API = "https://api.twilio.com/2010-04-01";
/** The `Twiml` parameter's documented limit, in characters. */
export const TWIML_MAX = 4000;
/** Each REST request's limit, in ms. */
export const REQUEST_TIMEOUT_MS = 20_000;
/** The largest Twilio response read, in bytes; its call and message resources are a few KiB. */
export const TWILIO_MAX_BODY = 256 * 1024;

const ACCOUNT_SID = /^AC[0-9a-f]{32}$/;
const KEY_SID = /^SK[0-9a-f]{32}$/;

export type TwilioCredentials = { accountSid: string; keySid: string; keySecret: string };

/** Why these credentials cannot be right, or undefined. Names the field, never a value. */
export function credentialProblem(c: TwilioCredentials): string | undefined {
  if (!ACCOUNT_SID.test(c.accountSid)) return "the account SID is not AC followed by 32 hex digits";
  if (!KEY_SID.test(c.keySid)) return "the API key SID is not SK followed by 32 hex digits";
  if (c.keySecret === "") return "the API key secret is empty";
  return undefined;
}

/** Text safe inside an XML element or a double-quoted attribute. */
export function escapeXml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

/** A conference name unique to one attempt: the acknowledgement marker. */
export function conferenceName(attempt: number, at: number, random: () => string = () => randomBytes(3).toString("hex")): string {
  const stamp = new Date(at).toISOString().replace(/[-:T]/g, "").slice(0, 14);
  return `wake-${stamp}-${attempt}-${random()}`;
}

/** What is said when the message and the summary are both empty: a wake call is never silent. */
export const FALLBACK_LINE = "Night watch alert.";

/** One attempt's TwiML: the message twice, the star prompt, the conference, and the acknowledgement. */
export function buildTwiml(message: string, summary: string, conference: string): string {
  const said = `${message} ${summary}`.trim();
  const line = escapeXml(said === "" ? FALLBACK_LINE : said);
  const twiml =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    "<Response>" +
    // Speech starts at once, with no pause and no detection ahead of it: whoever answers hears it.
    `<Say loop="2">${line}</Say>` +
    "<Say>Press star to acknowledge. If you do not press star, this call will repeat.</Say>" +
    '<Dial hangupOnStar="true">' +
    '<Conference beep="false" startConferenceOnEnter="true" endConferenceOnExit="true" waitUrl="">' +
    `${escapeXml(conference)}</Conference></Dial>` +
    '<Say loop="2">Acknowledged. Get to a computer now.</Say>' +
    "<Hangup/>" +
    "</Response>";
  if (twiml.length > TWIML_MAX) throw new ProviderError(undefined, undefined, `the TwiML is ${twiml.length} characters, over Twilio's ${TWIML_MAX}`);
  return twiml;
}

type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

export type TwilioDeps = { fetch: typeof fetch; now: () => number; random?: () => string };

export class TwilioProvider implements PhoneProvider {
  readonly name = "Twilio";
  private readonly auth: string;
  private readonly creds: TwilioCredentials;
  private readonly deps: TwilioDeps;

  constructor(creds: TwilioCredentials, deps: TwilioDeps) {
    this.creds = creds;
    this.deps = deps;
    this.auth = `Basic ${Buffer.from(`${creds.keySid}:${creds.keySecret}`, "utf8").toString("base64")}`;
  }

  private async request(method: "GET" | "POST", path: string, params: Record<string, string>): Promise<Json> {
    let url = `${TWILIO_API}/Accounts/${this.creds.accountSid}/${path}`;
    const headers: Record<string, string> = { authorization: this.auth, accept: "application/json" };
    let body: string | undefined;
    if (method === "GET") {
      const query = new URLSearchParams(params).toString();
      if (query !== "") url += `?${query}`;
    } else {
      body = new URLSearchParams(params).toString();
      headers["content-type"] = "application/x-www-form-urlencoded";
    }
    let status: number;
    let ok: boolean;
    let statusText: string;
    let read: string | undefined;
    try {
      const res = await this.deps.fetch(url, { method, headers, ...(body === undefined ? {} : { body }), signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      ({ status, ok, statusText } = res);
      read = await readBounded(res, TWILIO_MAX_BODY);
    } catch (error) {
      const e = error as Error;
      throw new ProviderError(undefined, undefined, `transport: ${e.name}: ${e.message}`);
    }
    // An oversized refusal keeps its status, so a 4xx that cannot succeed is not tried again.
    if (read === undefined) throw ok ? new ProviderError(undefined, undefined, `transport: HTTP ${status} with a body over ${TWILIO_MAX_BODY} bytes`) : new ProviderError(status, undefined, `a body over ${TWILIO_MAX_BODY} bytes`);
    const text = read;
    let parsed: unknown;
    try {
      parsed = text === "" ? {} : JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    const json = isRecord(parsed) ? parsed : undefined;
    if (!ok) {
      const code = json?.code;
      throw new ProviderError(status, typeof code === "number" || typeof code === "string" ? code : undefined, str(json?.message) ?? statusText);
    }
    if (json === undefined) throw new ProviderError(undefined, undefined, `transport: HTTP ${status} with a body that is not a JSON object`);
    return json;
  }

  async createCall(r: CallRequest): Promise<{ ref: CallRef; status: string }> {
    const marker = conferenceName(r.attempt, this.deps.now(), this.deps.random);
    const call = await this.request("POST", "Calls.json", {
      To: r.to,
      From: r.from,
      Twiml: buildTwiml(r.message, r.summary, marker),
      Timeout: String(r.ringSeconds),
    });
    const id = str(call.sid);
    if (id === undefined) throw new ProviderError(undefined, undefined, "Twilio created a call but named no sid");
    return { ref: { id, marker }, status: str(call.status) ?? "queued" };
  }

  /** An opt-in ConversationRelay call uses a signed answer webhook instead of the
   * conference. Never interpret the end of this call as a page-wide key press. */
  async startVoice(r: CallRequest, url: string, seconds: number): Promise<CallRef> {
    const call = await this.request("POST", "Calls.json", {
      To: r.to, From: r.from, Url: url, Method: "POST", Timeout: String(r.ringSeconds), TimeLimit: String(seconds),
    });
    const id = str(call.sid);
    if (!id || !/^CA[0-9a-f]{32}$/i.test(id)) throw new ProviderError(undefined, undefined, "No conversation call SID");
    return { id, marker: "voice" };
  }

  async readVoice(ref: CallRef): Promise<CallState> {
    return { ...await this.call(ref.id), acknowledged: false };
  }

  private async call(id: string): Promise<{ status: string; answeredBy?: string }> {
    const call = await this.request("GET", `Calls/${id}.json`, {});
    const answeredBy = str(call.answered_by);
    return { status: str(call.status) ?? "unknown", ...(answeredBy === undefined ? {} : { answeredBy }) };
  }

  async readCall(ref: CallRef): Promise<CallState> {
    const state = await this.call(ref.id);
    const machine = state.answeredBy !== undefined && (state.answeredBy.startsWith("machine") || state.answeredBy === "fax");
    if (state.status !== "in-progress" || machine) return { ...state, acknowledged: false };
    // Status is explicit: the list's default is `in-progress`.
    const list = await this.request("GET", "Conferences.json", { FriendlyName: ref.marker, Status: "completed", PageSize: "20" });
    const rows = Array.isArray(list.conferences) ? (list.conferences as unknown[]) : [];
    const done = rows.some((c) => isRecord(c) && c.friendly_name === ref.marker);
    if (!done) return { ...state, acknowledged: false };
    // Read the call again: a hang-up inside the conference completes both, and only star leaves the call up.
    const again = await this.call(ref.id);
    return { ...again, ...(again.answeredBy === undefined && state.answeredBy !== undefined ? { answeredBy: state.answeredBy } : {}), acknowledged: again.status === "in-progress" };
  }

  async endCall(ref: CallRef, status: string): Promise<void> {
    // Twilio takes only `canceled` (queued or ringing) or `completed`.
    const target = status === "queued" || status === "initiated" || status === "ringing" ? "canceled" : "completed";
    await this.request("POST", `Calls/${ref.id}.json`, { Status: target });
  }

  async sendSms(to: string, from: string, body: string): Promise<{ id: string; status: string }> {
    const msg = await this.request("POST", "Messages.json", { To: to, From: from, Body: body });
    return { id: str(msg.sid) ?? "(no sid)", status: str(msg.status) ?? "unknown" };
  }

  async ownedNumber(number: string): Promise<{ voice: boolean; sms: boolean } | undefined> {
    const res = await this.request("GET", "IncomingPhoneNumbers.json", { PhoneNumber: number, PageSize: "5" });
    const rows = Array.isArray(res.incoming_phone_numbers) ? (res.incoming_phone_numbers as unknown[]) : [];
    const row = rows.find((r): r is Json => isRecord(r) && r.phone_number === number);
    if (row === undefined) return undefined;
    const caps = isRecord(row.capabilities) ? row.capabilities : {};
    return { voice: caps.voice === true, sms: caps.sms === true };
  }
}
