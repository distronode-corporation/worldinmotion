// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { z } from "zod";
import { readBounded } from "../body.ts";

const intents = ["status", "impact", "change", "agents", "investigate", "result", "short", "repeat", "help", "goodbye", "ack", "unknown"] as const;
export const Intent = z.enum(intents);
export type Intent = z.infer<typeof Intent>;
export type Model = (words: string, signal: AbortSignal) => Promise<Intent>;

// Keep names, addresses, numbers, credentials, incident details and tool output out of
// model input. The model can choose an intent, never a person, device or incident ID.
const vocabulary = new Set(("i we me my the a an that this it them who is are was what when why where which how many has have been since there any now " +
  "please can could would you do did tell give show ask check investigate run look into find out on with for from by last back call about " +
  "agent agents device devices north south east west worker workers online offline available first second one two both list choose switch other next open alert alerts " +
  "incident incidents status update report result results finished done task progress investigation happened changed recent latest new deploy release " +
  "impact affected affecting customer customers user users error errors see seeing failures service down affected still resolved wrong time " +
  "acknowledge acknowledged ack confirm stop calls retries page paging repeat again say shorter summary briefly help goodbye bye hang up thanks " +
  "cancel no never not dont wait sorry actually instead").split(" "));

export function minimize(text: string): string {
  return text.toLowerCase().replaceAll("'", "").split(/[^a-z0-9]+/).filter((w) => vocabulary.has(w)).slice(0, 48).join(" ");
}

/** OpenAI-compatible chat completions on a trusted regional endpoint.
 * Always render facts locally. Never speak arbitrary model output or accept a tool call from it. */
export function intentModel(endpoint: string, name: string, request: typeof fetch): Model {
  if (!/^https:\/\/[a-z0-9.-]+\/v1\/chat\/completions$/.test(endpoint) && endpoint !== "http://127.0.0.1:8080/v1/chat/completions") throw new Error("Invalid regional model URL");
  return async (words, signal) => {
    const response = await request(endpoint, {
      method: "POST", redirect: "error", signal,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: name, temperature: 0, max_tokens: 8,
        messages: [
          { role: "system", content: "Classify a phone request. Reply with one label only. For ambiguity, negation or noise return unknown. Labels: " + intents.join(", ") },
          { role: "user", content: words },
        ],
      }),
    });
    if (!response.ok) throw new Error("Voice model unavailable");
    const reply = z.object({ choices: z.array(z.object({ message: z.object({ content: z.string() }) })).length(1) }).parse(JSON.parse(await readBounded(response, 8192) ?? "null"));
    return Intent.catch("unknown").parse(reply.choices[0]!.message.content.trim());
  };
}
