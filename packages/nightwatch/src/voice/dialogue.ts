// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import type { Access, Authority } from "./access.ts";
import { minimize, type Intent, type Model } from "./model.ts";
import type { Call, Conversation, Input, Output } from "./relay.ts";

export type Snapshot = {
  id: string;
  service: "checkout" | "search" | "payments" | "service";
  severe: boolean;
  since: number;
  state: "active" | "acknowledged" | "resolved";
};
export type Peer = { id: string; name: "north" | "south" | "east" | "west" };
export type Evidence = "checkout" | "healthy" | "release" | "possible" | "conflict" | "stale" | "missing";
export type Job = "queued" | "running" | "offline" | "none" | Evidence;
export type Tools = {
  incidents: (access: Access) => Snapshot[];
  peers: (id: string) => Peer[];
  inspect: (id: string, kind: "impact" | "change", signal: AbortSignal) => Promise<Evidence>;
  investigate: (access: Access, id: string, peer: Peer) => Job;
  result: (access: Access, id: string) => Job;
  resume: (access: Access, incident: Snapshot) => Job | "unchanged" | "new";
  ack: (access: Access, id: string) => Promise<boolean>;
};
export type Metric = "first" | "cancel" | "model" | "tool";
export type DialogueOptions = {
  call: Call;
  send: (out: Output) => void;
  authority: Pick<Authority, "redeem" | "close">;
  model: Model;
  tools: Tools;
  now: () => number;
  metric: (metric: Metric, ms: number) => void;
};

const reports: Record<Job, string> = {
  checkout: "The check confirmed failed checkout requests. The number of people affected is unknown.",
  healthy: "The latest check passed. Other users may still be affected.",
  release: "The worker saw a recent release. The cause is still unknown.",
  possible: "A release may be involved. That is only a hypothesis.",
  conflict: "The checks disagree. I cannot confirm the impact.",
  stale: "The last check is out of date. Current impact is unknown.",
  missing: "I have no recent evidence. Try a read only check.",
  queued: "The check is queued. There is no result yet.",
  running: "The worker is still checking.",
  offline: "The worker is offline. I have no confirmed result.",
  none: "There is no check for this incident.",
};
const verify = "Enter your eight-digit code on the keypad. Press pound to start over.";
const help = "Say status, who is affected, list agents, or repeat. Press star to acknowledge the selected alert. Press zero to exit.";
const denied = "I cannot confirm that action. Check with your operator.";
const pick = "Choose an alert by number on your keypad.";
const fallback = "Voice assistance is unavailable. Use the regular on call process.";
const bye = "Goodbye.";
const services = { checkout: "Checkout", search: "Search", payments: "Payments", service: "Service" };
const device = { north: "North", south: "South", east: "East", west: "West" };

function summary(incident: Snapshot, short: boolean): string {
  const time = new Date(incident.since).toISOString().slice(11, 16);
  const line = `${services[incident.service]} alert, ${incident.state}.`;
  return short ? line : `${line} ${incident.severe ? "Critical" : "Warning"}, first seen at ${time} U T C.`;
}

// Only fixed, local speech templates reach TTS. Aborting a speech turn must never roll
// back an already submitted decision, or leave a pending model able to select a tool.
export function dialogue(d: DialogueOptions): Conversation {
  const { tools, now, call } = d;
  let access: Access | undefined;
  let selected: string | undefined;
  let menu: string[] = [];
  let digits = "";
  let failures = 0;
  let previous = help;
  let current: AbortController | undefined;
  let ended = false;
  let lastPrompt = "";
  let lastAt = -Infinity;
  let pendingAck: Promise<boolean> | undefined;
  const close = (): void => {
    ended = true;
    current?.abort();
    d.authority.close(call.call);
    digits = "";
  };

  async function turn(event: Exclude<Input, { type: "interrupt" }>, controller: AbortController): Promise<void> {
    const start = now();
    const { signal } = controller;
    let first = true;
    const say = (line: string, end = false): void => {
      if (signal.aborted) return;
      if (first && event.type === "prompt") d.metric("first", now() - start);
      first = false;
      previous = line;
      const parts = line.split(/(?<=\. )/);
      for (const [index, token] of parts.entries()) {
        if (signal.aborted) return;
        d.send({ type: "text", token, last: index === parts.length - 1, interruptible: true });
      }
      if (end) d.send({ type: "end" });
    };
    const bounded = async <T>(run: (signal: AbortSignal) => Promise<T>, ms: number, kind: Metric = "tool"): Promise<T> => {
      const begin = now();
      const clock = new AbortController();
      const deadline = AbortSignal.any([signal, clock.signal]);
      const timeout = setTimeout(() => clock.abort(), ms);
      try {
        return await Promise.race([run(deadline), new Promise<never>((_, reject) =>
          deadline.addEventListener("abort", () => reject(new Error("turn cancelled")), { once: true }))]);
      } finally {
        clearTimeout(timeout);
        d.metric(kind, now() - begin);
      }
    };

    try {
      if (event.type === "start") {
        // Some speech engines read a standalone A as the indefinite article.
        const intro = call.direction === "inbound" ? "This is Night Watch." : "Night Watch alert.";
        return say(intro + " I'm an artificial intelligence assistant. " + verify);
      }
      const key = event.type === "dtmf" ? event.digit : "";
      let login = false;
      if (!access) {
        if (key === "#") digits = "";
        if (!/^\d$/.test(key)) return say(verify);
        digits += key;
        if (digits.length < 8) return;
        access = d.authority.redeem(call.call, digits);
        digits = "";
        if (!access) return ++failures >= 3 ? say("Verification failed. Goodbye.", true) : say(verify);
        login = true;
      }
      const user = access;
      const list = (): Snapshot[] => tools.incidents(user).filter((i) => user.canRead(i.id));
      const available = list();
      if (login) {
        if (call.direction === "outbound") selected = call.incident;
        else if (available.length === 1) selected = available[0]!.id;
        else {
          if (available.length === 0) return say("There are no available alerts. Goodbye.", true);
          menu = available.slice(0, 9).map((i) => i.id);
          return say(pick + " " + available.slice(0, 9).map((i, n) => `${n + 1} for ${services[i.service]}.`).join(" "));
        }
      } else if (key === "0") return say(bye, true);
      else if (menu.length) {
        selected = menu[Number(key) - 1];
        if (!selected) return say(pick);
        menu = [];
        login = true;
      }
      const item = available.find((i) => i.id === selected);
      if (!item) return say("That alert is unavailable. Goodbye.", true);
      const id = item.id;
      const phrase = event.type === "prompt" ? event.voicePrompt.trim() : "";
      const words = minimize(phrase);
      let intent: Intent;
      if (login) intent = "status";
      else if (key) intent = key === "*" ? "ack" : key === "#" ? "repeat" : "help";
      else {
        intent = await bounded((s) => d.model(words, s), 2500, "model");
        if (signal.aborted) return;
        if (!words || /\b(no|never|not|dont|cancel|instead)\b/.test(words)) intent = "unknown";
      }
      const refreshed = list().find((i) => i.id === id);
      if (!refreshed) return say(denied, true);
      if (intent === "goodbye") return say(bye, true);
      if (intent === "repeat") return say(refreshed.state === "active" ? previous : summary(refreshed, true));
      if (intent === "help" || intent === "unknown") return say(help);
      if (intent === "short") return say(summary(refreshed, true));
      if (intent === "result") return say(reports[tools.result(user, id)]);
      if (intent === "status") {
        const resume = login ? tools.resume(user, refreshed) : "new";
        if (resume === "unchanged") return say("No change since your last call. " + summary(refreshed, true));
        if (resume !== "new") return say(summary(refreshed, true) + " " + reports[resume]);
        if (refreshed.state !== "active") return say(summary(refreshed, true));
        say(summary(refreshed, false));
      }
      if (intent === "impact" || intent === "change" || intent === "status") {
        const kind = intent === "change" ? "change" : "impact";
        const evidence = await bounded((s) => tools.inspect(id, kind, s), 1800).catch(() => "missing" as const);
        if (!user.canRead(id)) return say(denied, true);
        const live = list().find((i) => i.id === id);
        if (!live) return say(denied, true);
        if (live.state !== refreshed.state) return say(summary(live, true));
        say(reports[evidence]);
        if (!signal.aborted && intent === "status") previous = summary(live, false) + " " + reports[evidence];
        return;
      }
      if (refreshed.state !== "active") return say(summary(refreshed, true));
      if (intent === "ack") {
        // Check the original, complete phrase. Filtering words must never turn an
        // ambiguous or negative sentence into an affirmative one.
        if (key !== "*" && !(event.type === "prompt" && /^(?:i )?acknowledge (?:this|the) (?:incident|alert)[.!]?$/i.test(event.voicePrompt.trim()))) {
          return say("Say acknowledge this alert, or press star.");
        }
        // This receipt belongs to the selected incident, fixed for the rest of this call.
        if (!pendingAck) {
          if (!user.allows({ action: "ack", incident: id })) return say(denied);
          pendingAck = tools.ack(user, id);
        }
        const saved = await bounded(() => pendingAck!, 3500);
        return say(saved && user.canRead(id) ? "Acknowledged. Retries stopped for this alert." : denied);
      }
      const peers = tools.peers(id);
      if (!peers.length) return say(reports.offline);
      // Only suggest names that the caller can actually use to select one worker.
      const names = peers.filter((p) => peers.filter((other) => other.name === p.name).length === 1).map((p) => device[p.name]);
      if (!names.length) return say("The agents share a name. Ask your operator for a unique name.");
      const choices = "Available agents. " + names.join(", ") + ". For example, say, investigate on " + names[0] + ".";
      if (intent === "agents") return say(choices);
      const target = /^(?:please )?(?:investigate|check)(?: on)? (north|south|east|west)[.!]?$/i.exec(phrase)?.[1]?.toLowerCase();
      const matches = peers.filter((p) => p.name === target);
      if (matches.length !== 1) return say(choices);
      const peer = matches[0]!;
      if (!user.allows({ action: "investigate", incident: id, peer: peer.id })) return say(denied);
      say(reports[tools.investigate(user, id, peer)]);
    } catch {
      if (!signal.aborted) say(fallback, true);
    }
  }

  return {
    close,
    input: (event) => {
      if (ended) return;
      const at = now();
      if (event.type === "prompt") {
        if (event.voicePrompt === lastPrompt && at - lastAt < 900) return;
        lastPrompt = event.voicePrompt;
        lastAt = at;
      }
      current?.abort();
      if (event.type === "interrupt") {
        d.metric("cancel", now() - at);
        return;
      }
      current = new AbortController();
      void turn(event, current);
    },
  };
}
