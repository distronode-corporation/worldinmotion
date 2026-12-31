// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { ProviderError, TERMINAL, type PhoneProvider } from "../escalate.ts";
import type { TwilioProvider } from "../twilio.ts";
import type { WatcherDeps } from "../watch.ts";
import type { Budget } from "./budget.ts";

export type VoiceDialer = {
  budget: Budget;
  twilio: Pick<TwilioProvider, "startVoice" | "readVoice">;
  origin: string;
  sleep: (ms: number) => Promise<void>;
};

/** Decorate only Night Watch's first attempt. Do not run a second retry scheduler.
 * The rest of the attempts (and every text) stay with the ordinary provider. */
export function voicePaging(d: VoiceDialer): NonNullable<WatcherDeps["voice"]> {
  return (standard, active, attempts, resumed): PhoneProvider => ({
    name: standard.name,
    ownedNumber: (number) => standard.ownedNumber(number),
    sendSms: (to, from, text) => standard.sendSms(to, from, text),
    createCall: async (r) => {
      const ids = active();
      if (!ids.length) throw new ProviderError(undefined, undefined, "Alert closed");
      let wait: number;
      let ticket: string | undefined;
      try {
        // Only a page a restart cut short goes on with the attempts it had left. Someone who asks to
        // be called again, or an alert that comes back, gets every call the settings promise.
        if (r.attempt === 1 && !resumed) d.budget.renew(ids);
        if (!d.budget.attempt(ids, attempts)) throw new ProviderError(409, undefined, "Retry budget exhausted");
        wait = Math.max(0, ...ids.map((id) => d.budget.remaining(id)));
        const [id] = ids;
        if (ids.length === 1 && r.attempt === 1) ticket = d.budget.dial(r.to, id!, r.ringSeconds);
      } catch (error) {
        if (error instanceof ProviderError) throw error;
        return standard.createCall(r);
      }
      // On restart or an ambiguous REST failure allow the provider's hard timeout
      // to expire before dialing again. Never ring for a resolved alert.
      if (wait > 0) {
        await d.sleep(wait);
        if (!active().length) throw new ProviderError(undefined, undefined, "Alert closed");
      }
      if (!ticket) return standard.createCall(r);
      try {
        const ref = await d.twilio.startVoice(r, d.origin + "/voice", d.budget.seconds);
        d.budget.bind(ticket, ref.id);
        return { ref, status: "queued" };
      } catch (error) {
        // An HTTP refusal means no call was placed: ring the ordinary way now. Anything else may
        // still be ringing, so the next attempt waits until that call must have ended.
        if (error instanceof ProviderError && error.status !== undefined && error.status < 500) {
          try { d.budget.release(ticket); } catch { /* Keep the conservative reservation. */ }
          return standard.createCall(r);
        }
        throw new ProviderError(undefined, undefined, "Conversation unavailable");
      }
    },
    readCall: async (ref) => {
      if (ref.marker !== "voice") return standard.readCall(ref);
      try {
        const state = await d.twilio.readVoice(ref);
        if (TERMINAL.has(state.status)) d.budget.finish(ref.id);
        return { ...state, acknowledged: false };
      } catch {
        throw new ProviderError(undefined, undefined, "Conversation status unavailable");
      }
    },
    endCall: async (ref, status) => {
      // Leave a short window for the persisted acknowledgment to be spoken.
      // Shutdown can interrupt that delay but must still terminate the call.
      if (ref.marker === "voice" && status === "in-progress" && active().length === 0) {
        try { await d.sleep(4000); } catch { /* Interrupted. */ }
      }
      await standard.endCall(ref, status);
      if (ref.marker === "voice") {
        try { d.budget.finish(ref.id); } catch { /* Keep the conservative reservation. */ }
      }
    },
  });
}
