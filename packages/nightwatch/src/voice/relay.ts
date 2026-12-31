// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { z } from "zod";

const sid = z.string().regex(/^CA[\da-f]{32}$/i);
const message = z.discriminatedUnion("type", [
  z.object({ type: z.literal("setup"), accountSid: z.string(), callSid: sid, sessionId: z.string().regex(/^VX[\da-f]{32}$/i) }),
  z.object({ type: z.literal("prompt"), voicePrompt: z.string().max(1500), last: z.boolean() }),
  z.object({ type: z.literal("dtmf"), digit: z.string().regex(/^[0-9*#]$/) }),
  z.object({ type: z.literal("interrupt") }),
  z.object({ type: z.literal("error") }),
]);

export type Route = { direction: "inbound" } | { direction: "outbound"; incident: string };
export type Call = Route & { call: string; session: string };
export type Input = { type: "start" } | Extract<z.infer<typeof message>, { type: "prompt" | "dtmf" | "interrupt" }>;
export type Output = { type: "text"; token: string; last: boolean; interruptible: true } | { type: "end" };
export type Conversation = { input: (event: Input) => void; close: () => void };
export type RelayOptions = {
  origin: string;
  account: string;
  authToken: string;
  number: string;
  now: () => number;
  // A reservation must be durable and unique by call SID, even across restarts.
  reserve: (call: string, to: string, direction: string) => Route | undefined;
  open: (call: Call, send: (message: Output) => void) => Conversation;
};

type Ticket = { call: string; route: Route; path: string; expires: number; xml: string };
const hangup = "<Response><Hangup/></Response>";

// Twilio's default form and handshake signatures. Use only our configured public URL.
// Reject repeated keys so the signature and the fields we act on always have the same interpretation.
// Twilio signs some requests with the default port in the URL, as its own SDK validators allow for,
// so each of our origins is tried both ways.
function signed(key: string, origins: string[], path: string, signature: string, fields: URLSearchParams): boolean {
  const keys = [...fields.keys()].sort();
  if (new Set(keys).size !== keys.length) return false;
  const data = path + keys.map((k) => k + fields.get(k)).join("");
  const actual = Buffer.from(signature);
  return origins.flatMap((origin) => [origin, origin + ":443"]).some((origin) => {
    const expected = createHmac("sha1", key).update(origin + data).digest("base64");
    return actual.length === expected.length && timingSafeEqual(Buffer.from(expected), actual);
  });
}

/** One deployment per workspace. The socket capability is random and single-use.
 * No credentials, numbers, caller text or incident data go in TwiML or path names. */
export class Relay {
  private readonly options: RelayOptions;
  private readonly pending = new Map<string, Ticket>();

  constructor(options: RelayOptions) {
    if (!/^https:\/\/[a-z0-9.-]+$/i.test(options.origin) || options.authToken.length < 16) throw new Error("Invalid relay configuration");
    this.options = options;
  }

  private prune(): void {
    for (const [id, ticket] of this.pending) if (ticket.expires <= this.options.now()) this.pending.delete(id);
  }

  webhook(signature: string, body: string): string | undefined {
    const { account, origin, authToken, reserve, now, number } = this.options;
    const fields = new URLSearchParams(body);
    if (!signed(authToken, [origin], "/voice", signature, fields) || fields.get("AccountSid") !== account) return;
    const parsed = sid.safeParse(fields.get("CallSid"));
    if (!parsed.success) return;
    const call = parsed.data;
    const to = fields.get("To");
    const direction = fields.get("Direction");
    if (!to || !direction || (direction === "inbound" ? to : fields.get("From")) !== number) return;
    this.prune();
    const duplicate = this.pending.get(call);
    if (duplicate) return duplicate.xml;
    const route = reserve(call, to, direction);
    if (!route) return hangup;
    const path = "/relay/" + randomUUID();
    const url = origin.replace("https:", "wss:") + path;
    // The microphone can pick up our own voice: echoPromptFiltering keeps it from coming back as the
    // caller's words. partialPromptOnHangup, on by default, would send a sentence nobody finished.
    const xml = `<Response><Connect><ConversationRelay url="${url}" language="en-US" interruptible="any" preemptible="false" dtmfDetection="true" reportInputDuringAgentSpeech="any" echoPromptFiltering="true" partialPromptOnHangup="false"/></Connect><Hangup/></Response>`;
    this.pending.set(call, { call, route, path, expires: now() + 30_000, xml });
    return xml;
  }

  claim(path: string, signature: string): Ticket | undefined {
    this.prune();
    const ticket = [...this.pending.values()].find((t) => t.path === path);
    if (!ticket) return;
    const { origin, authToken } = this.options;
    // The edge may sign the HTTPS upgrade URL or the original WSS URL.
    if (!signed(authToken, [origin, origin.replace("https:", "wss:")], path, signature, new URLSearchParams())) return;
    this.pending.delete(ticket.call);
    return ticket;
  }

  connect(ticket: Ticket, send: (message: Output) => void): { receive: (frame: string) => void; close: () => void } {
    let session: string | undefined;
    let conversation: Conversation | undefined;
    let ended = false;
    const close = (): void => {
      if (ended) return;
      ended = true;
      conversation?.close();
    };
    const output = (m: Output): void => {
      if (ended) return;
      if (m.type === "end") close();
      send(m);
    };
    const fail = (): void => output({ type: "end" });
    const receive = (frame: string): void => {
      if (ended) return;
      try {
        const event = message.parse(JSON.parse(frame));
        if (event.type === "setup") {
          if (event.accountSid !== this.options.account || event.callSid !== ticket.call) return fail();
          if (session !== undefined) return session === event.sessionId ? undefined : fail();
          session = event.sessionId;
          conversation = this.options.open({ ...ticket.route, call: ticket.call, session }, output);
          return conversation.input({ type: "start" });
        }
        if (!conversation || event.type === "error") return fail();
        if (event.type !== "prompt" || event.last) conversation.input(event);
      } catch {
        fail();
      }
    };
    return { receive, close };
  }
}
