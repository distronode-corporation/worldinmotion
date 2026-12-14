// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// The watcher: every tick it applies the decisions left by the CLI, polls the sources that are
// due, sorts each new alert by the rules, and acts on its class. A wake phones at once; an
// agent-confirm alert goes to the session first and phones when the session does not take it or
// does not decide by the deadline; a morning alert waits for the scheduled prompt. Pages run in
// the background, one call at a time, so the ticks (and the decisions that stop a call) go on.

import { createHash } from "node:crypto";
import { dueDate, inWindow } from "./clock.ts";
import type { Channel, Config } from "./config.ts";
import { compileRules } from "./config.ts";
import { escalate, ProviderError, sanitizeSummary, type PhoneProvider } from "./escalate.ts";
import { ENTRIES_MAX, type Receipt, type WatchDraft, type WatchEntry, type WatchEvent } from "./local.ts";
import { classify, type Alert, type AlertClass, type Rule } from "./matchers.ts";
import { normalize, pollHttpJson, pollPrometheus, SourceError, type WebhookSet } from "./sources.ts";
import { FORGET_MS, MORNING_MAX, takeDecisions, writeState, type Decision, type Incident, type State } from "./state.ts";

/** The alert name of the alert a source that keeps failing becomes. */
export const SOURCE_DOWN = "NightWatchSourceDown";
/** The health ping's limit, in ms. */
export const PING_TIMEOUT_MS = 10_000;

export type WatcherDeps = {
  config: Config;
  configPath: string;
  stateDir: string;
  state: State;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  log: (msg: string) => void;
  fetch: typeof fetch;
  /** A secret's value by name (already resolved once at start, so this does not fail). */
  secret: (name: string) => Promise<string>;
  /** The phone; undefined in a dry run, which logs each page instead. */
  phone?: { provider: PhoneProvider; to: string };
  /** Drops a watch item for the configured session; undefined when the config names none. */
  deliver?: (draft: WatchDraft) => Promise<Receipt>;
  /** The webhook sources' alert sets, by source name. */
  webhooks: ReadonlyMap<string, WebhookSet>;
  signal?: AbortSignal;
};

type Fresh = { incident: Incident; cls: Exclude<AlertClass, "ignore"> };

const CLOSED: ReadonlySet<string> = new Set(["acked", "demoted", "listed", "ignored"]);

/** An alert name the watch item accepts: other characters become `_`, cut to 64. */
export const itemName = (name: string): string => name.replace(/[^A-Za-z0-9_.:-]/g, "_").slice(0, 64) || "unnamed";

export class Watcher {
  readonly state: State;
  private readonly d: WatcherDeps;
  private readonly rules: Rule[];
  private readonly due = new Map<string, number>();
  private readonly pending = new Set<Promise<void>>();
  private readonly ignoredKeys = new Set<string>();
  private readonly scheduling = new Set<string>();
  /** The incidents the call in progress is for; undefined when no page runs. */
  private paging: Set<string> | undefined;
  private stopRequested = false;

  constructor(d: WatcherDeps) {
    this.d = d;
    this.state = d.state;
    this.rules = compileRules(d.config);
  }

  /** One pass. Pages and deliveries it starts run on; `idle()` waits for them. */
  async tick(): Promise<void> {
    const now = this.d.now();
    await this.applyDecisions(now);
    const fresh: Fresh[] = [];
    for (const s of this.d.config.sources) {
      const answer = await this.read(s, now, fresh);
      if (answer === undefined) continue;
      const st = this.sourceState(s.name);
      st.failures = 0;
      st.lastOk = now;
      delete st.lastError;
      st.firing = answer.length;
      const keys = new Set(answer.map((a) => a.key));
      for (const inc of Object.values(this.state.incidents)) {
        if (inc.source === s.name && inc.firing && !keys.has(inc.key)) this.resolve(inc);
      }
      for (const alert of answer) {
        const c = classify(this.rules, alert);
        const got = this.see(alert, c?.class ?? "ignore", now);
        if (got !== undefined) fresh.push(got);
      }
    }
    const wakes = fresh.filter((f) => f.cls === "wake").map((f) => f.incident);
    const confirms = fresh.filter((f) => f.cls === "agent-confirm").map((f) => f.incident);
    for (const f of fresh.filter((f) => f.cls === "morning")) this.list(f.incident, now);
    if (wakes.length > 0) {
      this.page(this.channel("wake", now), wakes, now);
      // The session hears of a wake too, to help when the person arrives; it cannot stop the call.
      if (this.d.deliver !== undefined) this.background(this.d.deliver(this.draft("alert", wakes)).then(() => undefined));
    }
    if (confirms.length > 0) this.confirm(confirms, now);
    for (const inc of Object.values(this.state.incidents)) {
      if (inc.status === "waiting" && now >= inc.deadline!) {
        this.d.log(`incident ${inc.id}: no decision by the deadline; paging`);
        this.page(this.channel("agent-confirm", now), [inc], now);
      }
    }
    this.schedules(now);
    await this.ping(now);
    for (const [k, inc] of Object.entries(this.state.incidents)) if (!inc.firing && now - inc.lastSeen > FORGET_MS) delete this.state.incidents[k];
    this.state.heartbeat = now;
    await this.save();
  }

  /** Waits for every page and delivery under way, then saves. */
  async idle(): Promise<void> {
    while (this.pending.size > 0) await Promise.all([...this.pending]);
    await this.save();
  }

  async save(): Promise<void> {
    await writeState(this.d.stateDir, this.state);
  }

  private sourceState(name: string): State["sources"][string] {
    return (this.state.sources[name] ??= { failures: 0, firing: 0 });
  }

  /** A source's alerts; undefined when it is not due or its poll failed (which `failed` handles). */
  private async read(s: Config["sources"][number], now: number, fresh: Fresh[]): Promise<Alert[] | undefined> {
    if (s.type === "alertmanager-webhook") return this.d.webhooks.get(s.name)!.current(now);
    if (now < (this.due.get(s.name) ?? 0)) return undefined;
    this.due.set(s.name, now + s.intervalSeconds * 1000);
    const deps = { fetch: this.d.fetch, secret: this.d.secret };
    try {
      return s.type === "prometheus" ? await pollPrometheus(s.name, s.url, s.bearerSecret, deps) : await pollHttpJson(s, deps);
    } catch (error) {
      // The pollers turn every transport and parse failure into a SourceError; anything else is a bug and stops the run.
      if (!(error instanceof SourceError)) throw error;
      const st = this.sourceState(s.name);
      st.failures += 1;
      st.lastError = error.message;
      this.d.log(`source ${s.name}: poll failed (${st.failures} in a row): ${error.message}`);
      if (st.failures >= s.downAfter) {
        const down = normalize(s.name, SOURCE_DOWN, "critical", {}, `source ${s.name} failed ${st.failures} polls in a row: ${error.message}`);
        const got = this.see(down, s.downClass, now);
        if (got !== undefined) fresh.push(got);
      }
      return undefined;
    }
  }

  /** Records a sighting. Returns the incident when it is new (or a re-fire past the dedupe window) and needs action. */
  private see(alert: Alert, cls: AlertClass, now: number): Fresh | undefined {
    if (cls === "ignore") {
      if (!this.ignoredKeys.has(alert.key)) {
        this.ignoredKeys.add(alert.key);
        this.state.ignored += 1;
      }
      return undefined;
    }
    const old = this.state.incidents[alert.key];
    if (old !== undefined && now - old.lastSeen <= this.d.config.dedupeHours * 3_600_000) {
      old.lastSeen = now;
      old.firing = true;
      old.summary = alert.summary;
      return undefined;
    }
    const incident: Incident = {
      id: createHash("sha256").update(`${alert.key}:${now}`).digest("hex").slice(0, 10),
      key: alert.key,
      class: cls,
      name: alert.name,
      severity: alert.severity,
      source: alert.source,
      summary: alert.summary,
      labels: alert.labels,
      firstSeen: now,
      lastSeen: now,
      firing: true,
      status: "open",
      ...(alert.since === undefined ? {} : { since: alert.since }),
      ...(alert.value === undefined ? {} : { value: alert.value }),
    };
    this.state.incidents[alert.key] = incident;
    this.d.log(`incident ${incident.id}: ${alert.source}/${alert.name} severity=${alert.severity || "-"} class=${cls}`);
    return { incident, cls };
  }

  private resolve(inc: Incident): void {
    inc.firing = false;
    this.d.log(`incident ${inc.id}: resolved at the source`);
    // An agent-confirm alert that clears before anyone decides is not worth a call: it waits for the morning.
    if (inc.status === "confirming" || inc.status === "waiting") this.list(inc, this.d.now());
  }

  private list(inc: Incident, now: number): void {
    inc.status = "listed";
    delete inc.deadline;
    this.state.morning = [...this.state.morning, { at: now, id: inc.id, name: inc.name, severity: inc.severity, source: inc.source, summary: inc.summary }].slice(-MORNING_MAX);
  }

  /** The class's channel, or its quiet channel inside quiet hours. */
  private channel(cls: "wake" | "agent-confirm", now: number): Channel {
    const c = this.d.config.classes[cls];
    const q = this.d.config.quietHours;
    return c.quietChannel !== undefined && q !== undefined && inWindow(now, q) ? c.quietChannel : c.channel;
  }

  private background(p: Promise<void>): void {
    const tracked = p.catch((error: unknown) => this.d.log(`background step failed: ${(error as Error).message}`)).finally(() => this.pending.delete(tracked));
    this.pending.add(tracked);
  }

  private entry(inc: Incident, deadline?: number): WatchEntry {
    const labels = Object.fromEntries(
      Object.entries(inc.labels)
        .filter(([k]) => k !== "alertname" && k !== "severity" && k !== "source")
        .slice(0, 16),
    );
    return {
      id: inc.id,
      class: inc.class,
      severity: inc.severity,
      source: inc.source,
      alertname: itemName(inc.name),
      labels,
      ...(inc.since === undefined ? {} : { since: inc.since }),
      ...(deadline === undefined ? {} : { deadline }),
      ...(inc.summary === "" ? {} : { summary: inc.summary }),
    };
  }

  private draft(event: WatchEvent, incidents: readonly Incident[], deadline?: number): WatchDraft {
    const ev = incidents.every((i) => i.name === SOURCE_DOWN) ? "source-down" : event;
    return { event: ev, entries: incidents.slice(0, ENTRIES_MAX).map((i) => this.entry(i, deadline)), more: Math.max(0, incidents.length - ENTRIES_MAX), config: this.d.configPath };
  }

  /** Hands agent-confirm alerts to the session; phones when it does not start a turn for them. */
  private confirm(incidents: Incident[], now: number): void {
    const deliver = this.d.deliver;
    if (deliver === undefined) {
      this.d.log(`no session is configured to confirm ${incidents.length} alert(s); paging`);
      this.page(this.channel("agent-confirm", now), incidents, now);
      return;
    }
    const deadline = now + this.d.config.classes["agent-confirm"].ackWindowMinutes * 60_000;
    for (const inc of incidents) inc.status = "confirming";
    this.background(
      deliver(this.draft("alert", incidents, deadline)).then((receipt) => {
        // A decision may have closed some while the drop waited.
        const open = incidents.filter((i) => i.status === "confirming");
        if (open.length === 0) return;
        if (receipt === "turn") {
          for (const i of open) {
            i.status = "waiting";
            i.deadline = deadline;
          }
          this.d.log(`the session took ${open.length} alert(s); deciding by ${new Date(deadline).toISOString()}`);
          return;
        }
        this.d.log(`the session did not take ${open.length} alert(s) (receipt ${receipt}); paging`);
        this.page(this.channel("agent-confirm", this.d.now()), open, this.d.now());
      }),
    );
  }

  /** Pages for `incidents`. While a call runs, new incidents ride on it. */
  private page(channel: Channel, incidents: Incident[], now: number): void {
    for (const i of incidents) {
      i.status = "paging";
      delete i.deadline;
    }
    if (this.paging !== undefined) {
      for (const i of incidents) this.paging.add(i.id);
      this.d.log(`${incidents.length} more alert(s) ride on the page in progress`);
      return;
    }
    const ids = new Set(incidents.map((i) => i.id));
    this.paging = ids;
    this.stopRequested = false;
    const summary = sanitizeSummary(incidents.length === 1 ? `${incidents[0]!.name}. ${incidents[0]!.summary}` : `${incidents.length} alerts: ${incidents.map((i) => i.name).join(", ")}`);
    this.background(
      this.sendPage(channel, summary, incidents).then((outcome) => {
        const acked = outcome === "acknowledged";
        for (const inc of Object.values(this.state.incidents)) {
          if (!ids.has(inc.id) || inc.status !== "paging") continue;
          inc.status = acked ? "acked" : "paged";
          if (acked) inc.by = this.stopRequested ? "person" : "phone";
        }
        this.state.lastPage = { at: now, outcome };
        this.paging = undefined;
      }),
    );
  }

  /** How the page ended: acknowledged, delivered (a text or a session turn), unacknowledged, failed or dry-run. */
  private async sendPage(channel: Channel, summary: string, incidents: Incident[]): Promise<string> {
    const phone = this.d.phone;
    if (phone === undefined) {
      this.d.log(`dry run: would page by ${channel}: ${JSON.stringify(summary)}`);
      return "dry-run";
    }
    const p = this.d.config.phone;
    const smsFrom = p.smsFrom ?? p.from;
    const message = sanitizeSummary(p.message);
    if (channel === "session") {
      const receipt = this.d.deliver === undefined ? "none" : await this.d.deliver(this.draft("alert", incidents));
      if (receipt === "turn") return "delivered";
      this.d.log(`the session did not take the page (receipt ${receipt}); calling instead`);
    }
    if (channel === "sms" || channel === "both") {
      try {
        const sms = await phone.provider.sendSms(phone.to, smsFrom, `${message} ${summary}`.slice(0, 320));
        this.d.log(`page SMS ${sms.id} (${sms.status})`);
        if (channel === "sms") return "delivered";
      } catch (error) {
        if (!(error instanceof ProviderError)) throw error;
        this.d.log(`page SMS FAILED: ${error.message}; calling instead`);
      }
    }
    const r = await escalate(
      { to: phone.to, from: p.from, smsFrom, message, summary, call: p.call },
      { provider: phone.provider, now: this.d.now, sleep: this.d.sleep, log: this.d.log, stopped: () => Promise.resolve(this.stopRequested), ...(this.d.signal === undefined ? {} : { signal: this.d.signal }) },
    );
    return r.acknowledged ? "acknowledged" : "unacknowledged";
  }

  private async applyDecisions(now: number): Promise<void> {
    const { decisions, problems } = await takeDecisions(this.d.stateDir);
    for (const p of problems) this.d.log(p);
    for (const d of decisions) this.decide(d, now);
  }

  private decide(d: Decision, now: number): void {
    const inc = Object.values(this.state.incidents).find((i) => i.id === d.id);
    const say = (msg: string): void => this.d.log(`decision ${d.action} ${d.id} by ${d.by}: ${msg}`);
    if (inc === undefined) return say("no such incident");
    if (CLOSED.has(inc.status)) return say(`already ${inc.status}`);
    if (d.action === "escalate") {
      if (inc.status === "paging" || inc.status === "paged") return say("already paged");
      say("paging now");
      return this.page(this.channel("wake", now), [inc], now);
    }
    if (d.by === "agent") {
      // An agent decides only agent-confirm alerts no call has started for: an injected "ack everything" cannot silence a wake.
      if (inc.class !== "agent-confirm" || (inc.status !== "confirming" && inc.status !== "waiting")) return say("refused: an agent may only ack or demote an agent-confirm alert before a call starts");
    }
    if (d.action === "demote") {
      if (inc.status === "paging" || inc.status === "paged") return say("refused: a call has started; ack it instead");
      this.list(inc, now);
      inc.status = "demoted";
      inc.by = d.by;
      return say("moved to the morning list");
    }
    if (this.paging?.has(inc.id) === true) this.stopRequested = true;
    inc.status = "acked";
    inc.by = d.by;
    delete inc.deadline;
    say(this.stopRequested ? "acknowledged; the calls stop" : "acknowledged");
  }

  private schedules(now: number): void {
    for (const s of this.d.config.schedules) {
      if (this.scheduling.has(s.name)) continue;
      const date = dueDate(now, s, this.state.schedules[s.name]);
      if (date === undefined) continue;
      this.state.schedules[s.name] = date;
      const deliver = this.d.deliver;
      if (deliver === undefined) {
        this.d.log(`schedule ${s.name}: no session is configured; skipped for ${date}`);
        continue;
      }
      const listed = s.include === "morning-list" ? [...this.state.morning] : [];
      const entries = listed.slice(-ENTRIES_MAX).map(
        (m): WatchEntry => ({ id: m.id, class: "morning", severity: m.severity, source: m.source, alertname: itemName(m.name), labels: {}, since: m.at, ...(m.summary === "" ? {} : { summary: m.summary }) }),
      );
      const draft: WatchDraft = { event: "schedule", entries, more: Math.max(0, listed.length - ENTRIES_MAX), prompt: s.prompt, config: this.d.configPath };
      this.scheduling.add(s.name);
      this.background(
        deliver(draft)
          .then((receipt) => {
            if (receipt === "none") {
              // Not delivered: tried again on the next tick while the window lasts.
              delete this.state.schedules[s.name];
              this.d.log(`schedule ${s.name}: the session did not take the prompt; trying again`);
              return;
            }
            const sent = new Set(listed.map((m) => m.id));
            this.state.morning = this.state.morning.filter((m) => !sent.has(m.id));
            this.d.log(`schedule ${s.name}: sent for ${date} with ${listed.length} morning item(s) (receipt ${receipt})`);
          })
          .finally(() => this.scheduling.delete(s.name)),
      );
    }
  }

  private async ping(now: number): Promise<void> {
    const h = this.d.config.health;
    if (h === undefined || now - (this.state.lastPing ?? 0) < h.everySeconds * 1000) return;
    // Every polled source has a state by now: the first tick polls each one.
    const down = this.d.config.sources.filter((s) => "downAfter" in s && this.state.sources[s.name]!.failures >= s.downAfter);
    if (down.length > 0) return this.d.log(`health ping withheld: ${down.map((s) => s.name).join(", ")} down`);
    try {
      const res = await this.d.fetch(await this.d.secret(h.pingUrlSecret), { signal: AbortSignal.timeout(PING_TIMEOUT_MS) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      this.state.lastPing = now;
    } catch (error) {
      this.d.log(`health ping failed: ${(error as Error).message}`);
    }
  }
}
