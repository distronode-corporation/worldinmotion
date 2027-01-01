// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// The watcher: every tick it applies the decisions left by the CLI, polls the sources that are
// due, sorts each new alert by the rules, and acts on its class. A wake phones at once; an
// agent-confirm alert goes to the session first and phones when the session does not take it or
// does not decide by the deadline; a morning alert waits for the scheduled prompt. Pages run in
// the background, one call at a time, so the ticks (and the decisions that stop a call) go on.
// A pause or a snooze (controls.ts) holds a page that would start, never one under way: the held
// incident pages when the hold ends, if it still fires, and goes to the morning list if it clears.

import { createHash } from "node:crypto";
import { basename } from "node:path";
import { dueDate, inWindow } from "./clock.ts";
import type { Channel, Config } from "./config.ts";
import { compileRules } from "./config.ts";
import { endOf, pausedUntil, readControls, snoozedUntil, type Controls } from "./controls.ts";
import { escalate, Interrupted, ProviderError, sanitizeSummary, type PhoneProvider } from "./escalate.ts";
import { checkinPolicy, current, decideCheckin, markAt, mayCheckIn, type Arrivals } from "./checkin.ts";
import { sendHeartbeat } from "./heartbeat.ts";
import { dropId, ENTRIES_MAX, type Receipt, type WatchDraft, type WatchEntry, type WatchEvent } from "./local.ts";
import { classify, type Alert, type AlertClass, type Rule } from "./matchers.ts";
import { alertName, MAX_SOURCE_ALERTS, normalize, pollHttpJson, pollPrometheus, SOURCE_OVER_CAPACITY, SourceError, type WebhookSet } from "./sources.ts";
import { FORGET_MS, MORNING_MAX, readDecisions, removeDecisions, writeState, type Decision, type Incident, type MorningEntry, type State } from "./state.ts";

/** The alert name of the alert a source that keeps failing becomes. */
export const SOURCE_DOWN = "NightWatchSourceDown";

/**
 * The key of a source's own down alert: outside the label hashes every polled alert gets, so a
 * real alert with the same name and labels is a different incident and can neither stand in for
 * it nor resolve it.
 */
const sourceDownKey = (source: string): string => `source-down:${source}`;
/** The health ping's limit, in ms. */
export const PING_TIMEOUT_MS = 10_000;
/** An alert that stops showing resolves only after this many successful reads of its source without it... */
export const RESOLVE_READS = 3;
/** ...spanning at least this long, so one poll that misses it (a flap, a slow rule) does not close it. */
export const RESOLVE_MS = 5 * 60_000;

export type WatcherDeps = {
  config: Config;
  configPath: string;
  stateDir: string;
  state: State;
  now: () => number;
  /** Milliseconds on a clock that never goes back, for how long a call rings and waits. */
  steady: () => number;
  sleep: (ms: number) => Promise<void>;
  log: (msg: string) => void;
  fetch: typeof fetch;
  /** A secret's value by name (already resolved once at start, so this does not fail). */
  secret: (name: string) => Promise<string>;
  /** The phone; undefined in a dry run, which logs each page instead. */
  phone?: { provider: PhoneProvider; to: string };
  /** Drops a watch item for the configured session; undefined when the config names none. */
  deliver?: (draft: WatchDraft, id?: string) => Promise<Receipt>;
  /** For check-ins: what waits in the configured session, or why none can go out now; and what became of one whose receipt did not come (settleCheckin). */
  checkins?: { arrivals: () => Promise<Arrivals | string>; settle: (id: string) => Promise<"turn" | "quiet" | "busy" | undefined> };
  /** The webhook sources' alert sets, by source name. */
  webhooks: ReadonlyMap<string, WebhookSet>;
  signal?: AbortSignal;
  /** Removes decision files acted on, saying which could not be; `removeDecisions` when left out (tests replace it). */
  removeDecisions?: (files: readonly string[]) => Promise<string[]>;
};

/** A sighting that needs action; `again` marks one that cleared while paging and fires again: it is paged, never confirmed. */
type Fresh = { incident: Incident; cls: Exclude<AlertClass, "ignore">; again?: true };

const CLOSED: ReadonlySet<string> = new Set(["acked", "demoted", "listed", "ignored"]);
/**
 * The statuses a stop (a restart, SIGTERM, a crash) can leave half done: the session's receipt or
 * the call was still under way. `open` is not one: it never outlives the pass that set it.
 */
/** How long past its deadline and the receipt wait an incident may stay confirming before it pages anyway. */
export const CONFIRM_GRACE_MS = 60_000;

const UNFINISHED: ReadonlySet<string> = new Set(["confirming", "paging"]);

/** An alert name the watch item accepts: other characters become `_`, cut to 64. */
export const itemName = (name: string): string => name.replace(/[^A-Za-z0-9_.:-]/g, "_").slice(0, 64) || "unnamed";

/** The answer, when it holds the source's required alert (or the source names none); a SourceError otherwise. */
function withRequired(alerts: Alert[], required: string | undefined): Alert[] {
  // An answer without the always-firing alert is from a source that stopped evaluating: it would read as all clear.
  // Names are folded as they are read (spaces runs to one, cut at a length), so the required one is compared folded too.
  if (required === undefined || alerts.some((a) => a.name === alertName(required))) return alerts;
  throw new SourceError(`the required alert ${required} is not firing`);
}

/** A page's spoken summary: one incident's name and summary, or how many and their names. */
const summaryOf = (incidents: readonly Incident[]): string => sanitizeSummary(incidents.length === 1 ? `${incidents[0]!.name}. ${incidents[0]!.summary}` : `${incidents.length} alerts: ${incidents.map((i) => i.name).join(", ")}`);

/** A pause or a snooze, known by what its file says: one rewritten with other times is a new one. */
const pauseId = (p: { at: number; until: number }): string => `pause\n${p.at}\n${p.until}`;
const snoozeId = (key: string, s: { at: number; until: number }): string => `snooze\n${key}\n${s.at}\n${s.until}`;

/** The class whose channel an incident pages on: a wake's, or one someone escalated, keeps the wake channel. */
const pageClass = (inc: Incident): "wake" | "agent-confirm" => (inc.class === "wake" || inc.escalated === true ? "wake" : "agent-confirm");

/**
 * A page under way: the incidents it is for, whether it places a call, the mark at which each
 * incident that joined after it began joined, the mark at which its last call attempt began, and
 * its attempt number (`owner`): it settles only the incidents it still owns.
 */
type Page = { ids: Set<string>; calls: boolean; joined: Map<string, number>; attempt?: number; owner: number };

export class Watcher {
  readonly state: State;
  private readonly d: WatcherDeps;
  private readonly rules: Rule[];
  private readonly due = new Map<string, number>();
  private readonly pending = new Set<Promise<void>>();
  /** The save in flight, settled either way: the next one starts after it (see save). */
  private saving: Promise<unknown> = Promise.resolve();
  /**
   * The ignored alerts seen within the last `dedupeHours`, by key, with when each was last seen: a
   * repeat inside that window is counted once, as a firing incident is, and a key not seen for
   * longer is dropped, so labels that change on each firing do not grow it without bound.
   */
  private readonly ignoredKeys = new Map<string, number>();
  private readonly scheduling = new Set<string>();
  /** A check-in is being looked at or waits for its receipt: one at a time. */
  private checkingIn = false;
  /** Why the last look sent no check-in, as logged: said again only when it changes. */
  private checkinWhy: string | undefined;
  /** The over-capacity alerts the webhook sets raised this pass: wakes whatever the rules say. */
  private readonly overCapacity = new Set<Alert>();
  /**
   * The pages under way, each with the incidents it is for and whether it places a call, which new
   * incidents ride on. At most one places a call; a page that places none can run beside it.
   */
  private readonly pages = new Set<Page>();
  /** Orders joins against call attempts: each takes the next mark. */
  private mark = 0;
  /** Pages that place no call, waiting for one in progress that places none either. */
  private readonly queued: Array<{ channel: Channel; ids: string[]; owner: number }> = [];
  /**
   * Which attempt (a confirmation drop or a page) owns each incident now, by incident id. Each
   * attempt takes the next number; an attempt's outcome applies only to the incidents it still
   * owns, so a late receipt from one that was superseded (an incident reopened, escalated, or
   * handed to the session again) changes nothing.
   */
  private readonly owner = new Map<string, number>();
  /** The confirmation drops still waiting for their receipt, by attempt number. */
  private readonly confirming = new Set<number>();
  /** The decision files that could not be taken or removed, already logged. */
  private readonly saidStuck = new Set<string>();
  /** The decision files this run acted on, so one that could not be removed is not acted on twice. */
  private readonly actedOn = new Set<string>();
  private attempts = 0;
  /** When the health ping was last due in a dry run, which sends none and saves no state. */
  private dryPing: number | undefined;
  /** When the last heartbeat went out (or was due in a dry run); one per interval, never retried. */
  private lastBeat: number | undefined;
  /** The pause and the snoozes, as read at the start of this pass. */
  private controls: Controls = { snoozes: {}, problems: [] };
  /**
   * The time this watcher has seen pass, by its clock read each pass, a step back counting as none,
   * and the last reading. A hold runs out against this too, so a clock set back cannot stretch one.
   */
  private elapsed = 0;
  private lastNow: number | undefined;
  /** Each pause and snooze in the files, by its content: the `elapsed` at which it ends, fixed when this watcher first read it. */
  private holds = new Map<string, number>();
  /**
   * The incidents a stop caught mid-page: their page had started, so no pause or snooze holds it
   * when it is paged again. One still `queued` behind another page had not started, and is held as any other.
   */
  private readonly underWay = new Set<string>();

  constructor(d: WatcherDeps) {
    this.d = d;
    this.state = d.state;
    this.rules = compileRules(d.config);
    // Nothing is in flight in a new watcher, so an unfinished incident would never be paged: page it on the first pass.
    const now = d.now();
    for (const inc of Object.values(this.state.incidents)) {
      if (!UNFINISHED.has(inc.status)) continue;
      // One that cleared while it was being paged is not paged again on a restart: it is listed.
      if (inc.status === "paging" && !inc.firing) {
        d.log(`incident ${inc.id}: was paging when the watcher last stopped, and has cleared since; listed, not paged`);
        this.closeResolved(inc, now);
        continue;
      }
      d.log(`incident ${inc.id}: still ${inc.status} when the watcher last stopped; paging on the first pass`);
      if (inc.status === "paging" && inc.queued !== true) this.underWay.add(inc.id);
      delete inc.queued;
      inc.status = "waiting";
      inc.deadline = now;
    }
  }

  /** One pass. Pages and deliveries it starts run on; `idle()` waits for them. */
  async tick(): Promise<void> {
    const now = this.d.now();
    const acted = await this.applyDecisions(now);
    this.controls = await readControls(this.d.stateDir);
    this.logStuck(this.controls.problems);
    this.refreshHolds(now);
    let fresh: Fresh[] = [];
    // Every source is polled at once, so a wake waits for the slowest poll, never for the sum of
    // them; what they found is then taken in the config's order, as one pass.
    const polled = await Promise.all(
      this.d.config.sources.map(async (s) => {
        const own: Fresh[] = [];
        const cut = { truncated: false };
        return { s, own, cut, answer: await this.read(s, now, own, cut) };
      }),
    );
    for (const { s, own, cut, answer } of polled) {
      fresh.push(...own);
      if (answer === undefined) continue;
      const st = this.sourceState(s.name);
      st.failures = 0;
      st.lastOk = now;
      delete st.lastError;
      st.firing = answer.length;
      const keys = new Set(answer.map((a) => a.key));
      // An answer the cap cut short does not show what cleared: an alert left out may still fire,
      // so its count of misses starts again. The source's own down alert is the exception: any
      // answer at all clears it.
      for (const inc of Object.values(this.state.incidents)) {
        if (inc.source !== s.name || !inc.firing || keys.has(inc.key)) continue;
        if (!cut.truncated || inc.key === sourceDownKey(s.name)) this.miss(inc, now);
        else {
          delete inc.missing;
          delete inc.missingSince;
        }
      }
      for (const alert of answer) {
        const cls = this.overCapacity.has(alert) ? "wake" : (classify(this.rules, alert)?.class ?? "ignore");
        const got = this.see(alert, cls, now);
        if (got !== undefined) fresh.push(got);
      }
    }
    this.overCapacity.clear();
    // One that cleared while it was being paged and fires again had its session turn already: it is
    // paged again on the channel its page used, the wake channel for one someone escalated. Its
    // first page ended when it cleared, so this is a new one: a pause or a snooze holds it.
    const again = fresh.filter((f) => f.again === true && f.cls !== "wake").map((f) => f.incident);
    fresh = fresh.filter((f) => f.again !== true || f.cls === "wake");
    const wakes = fresh.filter((f) => f.cls === "wake").map((f) => f.incident);
    const confirms = fresh.filter((f) => f.cls === "agent-confirm").map((f) => f.incident);
    for (const f of fresh.filter((f) => f.cls === "morning")) this.list(f.incident, now);
    for (const cls of ["wake", "agent-confirm"] as const) {
      const these = again.filter((i) => pageClass(i) === cls);
      if (these.length > 0) this.pageOrHold(cls, these, now);
    }
    if (wakes.length > 0) {
      this.pageOrHold("wake", wakes, now);
      // The session hears of a wake too, to help when the person arrives; it cannot stop the call.
      if (this.d.deliver !== undefined) this.background(this.d.deliver(this.draft("alert", wakes)).then(() => undefined));
    }
    if (confirms.length > 0) this.confirm(confirms, now);
    // A drop whose receipt never settles (a hung file system, say) leaves its incidents confirming:
    // past the deadline and the receipt's own wait, they page like a missed decision.
    const grace = (this.d.config.session?.receiptSeconds ?? 0) * 1000 + CONFIRM_GRACE_MS;
    for (const inc of Object.values(this.state.incidents)) {
      if (inc.status === "waiting" && now >= inc.deadline!) {
        this.d.log(`incident ${inc.id}: no decision by the deadline; paging`);
        this.pageOrHold(pageClass(inc), [inc], now);
      } else if (inc.status === "confirming" && now >= inc.deadline! + grace) {
        this.d.log(`incident ${inc.id}: the session's receipt never came; paging`);
        this.pageOrHold("agent-confirm", [inc], now);
      }
    }
    this.release(now);
    this.schedules(now);
    this.checkin(now);
    this.beat(now);
    await this.ping(now);
    for (const [k, inc] of Object.entries(this.state.incidents)) {
      // One still being paged or confirmed is kept whatever its age, so its page ends as pages do.
      if (inc.firing || UNFINISHED.has(inc.status) || now - inc.lastSeen <= FORGET_MS) continue;
      delete this.state.incidents[k];
    }
    for (const [key, seen] of this.ignoredKeys) if (now - seen > this.d.config.dedupeHours * 3_600_000) this.ignoredKeys.delete(key);
    this.forgetOwners();
    this.state.heartbeat = now;
    await this.save();
    // Only now, with their effect saved, are the decision files removed: a run that stopped before
    // this reads them again, and acting on one twice changes nothing.
    this.logStuck(await (this.d.removeDecisions ?? removeDecisions)(acted));
  }

  /**
   * Drops the owner entries no attempt will read again: those of incidents no longer in the state
   * (forgotten, or replaced by a new incident for the same alert, which has a new id) whose attempt
   * has ended. An attempt still under way (a page, one waiting for it, a confirmation drop) keeps
   * its entries, so it settles its incidents exactly as before.
   */
  private forgetOwners(): void {
    const kept = new Set(Object.values(this.state.incidents).map((i) => i.id));
    const live = new Set([...this.confirming, ...[...this.pages].map((p) => p.owner), ...this.queued.map((q) => q.owner)]);
    for (const [id, owner] of this.owner) if (!kept.has(id) && !live.has(owner)) this.owner.delete(id);
  }

  /** Waits for every page and delivery under way, then saves. */
  async idle(): Promise<void> {
    while (this.pending.size > 0) await Promise.all([...this.pending]);
    await this.save();
  }

  /**
   * Saves the state; a dry run saves nothing, so a rehearsal leaves no record a real run would read.
   * One write at a time, each of the state as it is when its turn comes: two at once could land in
   * either order, and on Windows the second rename over the file fails while the first is under way.
   */
  async save(): Promise<void> {
    if (this.d.phone === undefined) return;
    const write = this.saving.then(() => writeState(this.d.stateDir, this.state));
    this.saving = Promise.allSettled([write]);
    await write;
  }

  private sourceState(name: string): State["sources"][string] {
    // Own entries only: a source may be named `constructor`, which every object inherits.
    if (!Object.hasOwn(this.state.sources, name)) this.state.sources[name] = { failures: 0, firing: 0 };
    return this.state.sources[name]!;
  }

  /** A source's alerts; undefined when it is not due or its poll failed (which `failed` handles). */
  private async read(s: Config["sources"][number], now: number, fresh: Fresh[], cut: { truncated: boolean }): Promise<Alert[] | undefined> {
    if (s.type === "alertmanager-webhook") {
      const set = this.d.webhooks.get(s.name)!;
      const over = set.overCapacity(now);
      if (over === undefined) return set.current(now);
      this.overCapacity.add(over);
      return [...set.current(now), over];
    }
    if (now < (this.due.get(s.name) ?? 0)) return undefined;
    this.due.set(s.name, now + s.intervalSeconds * 1000);
    const deps = { fetch: this.d.fetch, secret: this.d.secret, log: this.d.log, truncated: () => void (cut.truncated = true), ...(s.requireAlert === undefined ? {} : { required: s.requireAlert }) };
    try {
      const alerts = withRequired(s.type === "prometheus" ? await pollPrometheus(s.name, s.url, s.bearerSecret, deps) : await pollHttpJson(s, deps), s.requireAlert);
      return cut.truncated ? [...alerts, this.cutShort(s.name)] : alerts;
    } catch (error) {
      // The pollers turn every transport and parse failure into a SourceError; anything else is a bug and stops the run.
      if (!(error instanceof SourceError)) throw error;
      // A read that failed says nothing about what is missing: start the count again, so an outage between a miss and the
      // alert's return cannot read as "missing for RESOLVE_MS" and phone again for an alert that never cleared.
      for (const inc of Object.values(this.state.incidents)) {
        if (inc.source !== s.name) continue;
        delete inc.missing;
        delete inc.missingSince;
      }
      const st = this.sourceState(s.name);
      st.failures += 1;
      st.lastError = error.message;
      this.d.log(`source ${s.name}: poll failed (${st.failures} in a row): ${error.message}`);
      if (st.failures >= s.downAfter) {
        const down = normalize(s.name, SOURCE_DOWN, "critical", {}, `source ${s.name} failed ${st.failures} polls in a row: ${error.message}`);
        const got = this.see({ ...down, key: sourceDownKey(s.name) }, s.downClass, now);
        if (got !== undefined) fresh.push(got);
      }
      return undefined;
    }
  }

  /**
   * The alert a polled source raises when the cap left firing alerts unread: a wake may be among
   * them, so, as for a webhook source at its cap, it pages as a wake whatever the rules say.
   */
  private cutShort(source: string): Alert {
    const over = normalize(source, SOURCE_OVER_CAPACITY, "critical", {}, `source ${source} answered with more than ${MAX_SOURCE_ALERTS} firing alerts; the rest were not read; some may be wakes`);
    const marked = { ...over, key: `over-capacity:${source}` };
    this.overCapacity.add(marked);
    return marked;
  }

  /**
   * Records a sighting. Returns the incident when it needs action: a new alert, one that fires again
   * after it cleared and the re-arm time passed (a new incident), or one that cleared before the
   * session decided and fires again within the re-arm time (back to the session).
   */
  private see(alert: Alert, cls: AlertClass, now: number): Fresh | undefined {
    if (cls === "ignore") {
      // Counted once while it keeps firing, and again when it fires after dedupeHours unseen,
      // whether or not a pass since then dropped its key (the next pass may be the first after it).
      const last = this.ignoredKeys.get(alert.key);
      if (last === undefined || now - last > this.d.config.dedupeHours * 3_600_000) this.state.ignored += 1;
      this.ignoredKeys.set(alert.key, now);
      return undefined;
    }
    const old = this.state.incidents[alert.key];
    // Missing for RESOLVE_MS, however few reads saw it missing (a source that was down meanwhile): it cleared back then.
    if (old?.missingSince !== undefined && now - old.missingSince >= RESOLVE_MS) this.resolve(old, old.missingSince);
    // While it fires, a sighting is the same incident (up to dedupeHours across a gap in the reads);
    // once it has cleared, only within the re-arm time: a cleared wake that fires again phones again.
    if (old !== undefined && (old.firing ? now - old.lastSeen <= this.d.config.dedupeHours * 3_600_000 : now - old.clearedAt! <= this.d.config.classes[old.class].rearmMinutes * 60_000)) {
      const refired = !old.firing;
      old.lastSeen = now;
      old.firing = true;
      old.summary = alert.summary;
      delete old.missing;
      delete old.missingSince;
      delete old.clearedAt;
      if (!refired || old.autoListed !== true) return undefined;
      const wasPaging = old.by === "resolved";
      delete old.autoListed;
      delete old.by;
      this.state.morning = this.state.morning.filter((m) => m.id !== old.id);
      if (wasPaging) {
        this.d.log(`incident ${old.id}: fires again within its re-arm time after it cleared while paging; paging again`);
        return { incident: old, cls: old.class, again: true };
      }
      this.d.log(`incident ${old.id}: fires again before anyone decided; back to the session`);
      return { incident: old, cls: old.class };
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

  /** A successful read of its source without it: it resolves after RESOLVE_READS such reads over RESOLVE_MS. */
  private miss(inc: Incident, now: number): void {
    // The source answering is what resolves its own down alert.
    if (inc.key === sourceDownKey(inc.source)) return this.resolve(inc, now);
    inc.missing = (inc.missing ?? 0) + 1;
    inc.missingSince ??= now;
    if (inc.missing >= RESOLVE_READS && now - inc.missingSince >= RESOLVE_MS) this.resolve(inc, now);
  }

  private resolve(inc: Incident, now: number): void {
    inc.firing = false;
    inc.clearedAt = now;
    delete inc.missing;
    delete inc.missingSince;
    this.d.log(`incident ${inc.id}: resolved at the source`);
    // One held that clears pages nobody when the hold ends: it waits for the morning. It was due a
    // page, so a re-fire within the re-arm time is paged as one that cleared while paging, on the
    // channel it was due (the wake channel for one someone escalated), never back to the session.
    if (inc.status === "held") {
      this.closeResolved(inc, now);
      this.d.log(`incident ${inc.id}: cleared while held; on the morning list`);
      return;
    }
    // An agent-confirm alert that clears before anyone decides is not worth a call: it waits for the morning.
    if (inc.class === "agent-confirm" && (inc.status === "confirming" || inc.status === "waiting")) {
      // Its deadline stays: a re-fire goes back to the session with the time it had, so a flap never pushes the call back.
      const deadline = inc.deadline!;
      this.list(inc, now);
      inc.autoListed = true;
      inc.deadline = deadline;
    } else if (inc.status === "paging") {
      // Resolved while it was being paged: its calls stop. escalate asks `stopped` (allClosed) on
      // every poll and before every redial, and this incident no longer counts as paging there.
      this.d.log(`incident ${inc.id}: resolved while paging; its calls stop`);
      this.closeResolved(inc, now);
    }
  }

  /**
   * Takes an incident that cleared while paging off the page: listed for the morning, once (the
   * only notice it gets), and a re-fire within the re-arm time pages it again as `see` does.
   */
  private closeResolved(inc: Incident, now: number): void {
    this.list(inc, now);
    inc.autoListed = true;
    inc.by = "resolved";
  }

  private list(inc: Incident, now: number): void {
    inc.status = "listed";
    delete inc.deadline;
    delete inc.heldUntil;
    this.rememberForMorning(inc, now);
  }

  private rememberForMorning(inc: Incident, now: number): void {
    this.state.morning = [...this.state.morning, { at: now, id: inc.id, name: inc.name, severity: inc.severity, source: inc.source, summary: inc.summary }].slice(-MORNING_MAX);
  }

  /** The class's channel, or its quiet channel inside quiet hours. */
  private channel(cls: "wake" | "agent-confirm", now: number): Channel {
    const c = this.d.config.classes[cls];
    const q = this.d.config.quietHours;
    return c.quietChannel !== undefined && q !== undefined && inWindow(now, q) ? c.quietChannel : c.channel;
  }

  private background(p: Promise<void>): void {
    const tracked = p
      .catch((error: unknown) => this.d.log(error instanceof Interrupted ? "stopped mid-step; the next run takes it up" : `background step failed: ${(error as Error).message}`))
      .finally(() => this.pending.delete(tracked));
    this.pending.add(tracked);
  }

  private entry(inc: Incident, deadline?: number): WatchEntry {
    const labels = Object.fromEntries(
      Object.entries(inc.labels)
        .filter(([k]) => k !== "alertname" && k !== "severity" && k !== "source")
        .slice(0, 16),
    );
    return {
      // A wake's id is left out: no decision applies to a wake, so the agent has no use for it.
      ...(inc.class === "wake" ? {} : { id: inc.id }),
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

  private draft(event: WatchEvent, incidents: readonly Incident[], withDeadlines = false): WatchDraft {
    const ev = incidents.every((i) => i.key === sourceDownKey(i.source)) ? "source-down" : event;
    return { event: ev, entries: incidents.slice(0, ENTRIES_MAX).map((i) => this.entry(i, withDeadlines ? i.deadline : undefined)), more: Math.max(0, incidents.length - ENTRIES_MAX), config: this.d.configPath };
  }

  /** Hands agent-confirm alerts to the session; phones when it does not start a turn for them. */
  private confirm(incidents: Incident[], now: number): void {
    const deliver = this.d.deliver;
    if (deliver === undefined) {
      this.d.log(`no session is configured to confirm ${incidents.length} alert(s); paging`);
      this.pageOrHold("agent-confirm", incidents, now);
      return;
    }
    const fresh = now + this.d.config.classes["agent-confirm"].ackWindowMinutes * 60_000;
    const owner = ++this.attempts;
    this.confirming.add(owner);
    for (const inc of incidents) {
      this.owner.set(inc.id, owner);
      inc.status = "confirming";
      // A new alert gets the full window; one back from the morning list keeps its first deadline.
      inc.deadline ??= fresh;
    }
    this.background(
      this.drop(incidents, true).then((receipt) => {
        this.confirming.delete(owner);
        // A decision may have closed some while the drop waited, or a later attempt taken them over.
        const open = incidents.filter((i) => i.status === "confirming" && this.owner.get(i.id) === owner);
        if (open.length === 0) return;
        if (receipt === "turn") {
          // The item lists ENTRIES_MAX; the session never saw the ids of the rest, so it cannot
          // decide them: they page now.
          const shown = new Set(incidents.slice(0, ENTRIES_MAX));
          const seen = open.filter((i) => shown.has(i));
          const unseen = open.filter((i) => !shown.has(i));
          for (const i of seen) i.status = "waiting";
          if (seen.length > 0) this.d.log(`the session took ${seen.length} alert(s); deciding by ${new Date(Math.min(...seen.map((i) => i.deadline!))).toISOString()}`);
          if (unseen.length > 0) {
            this.d.log(`${unseen.length} alert(s) past the ${ENTRIES_MAX} the session was shown; paging`);
            this.pageOrHold("agent-confirm", unseen, this.d.now());
          }
          return;
        }
        this.d.log(`the session did not take ${open.length} alert(s) (receipt ${receipt}); paging`);
        this.pageOrHold("agent-confirm", open, this.d.now());
      }),
    );
  }

  /**
   * Drops a watch item for the session; a drop that fails (a full disk, say) is a receipt of `none`,
   * so the caller phones. A run stopping while it waits is no answer: that goes up, and its
   * incidents stay as they are for the next run's first pass.
   */
  private drop(incidents: readonly Incident[], withDeadlines = false): Promise<Receipt> {
    return this.d.deliver!(this.draft("alert", incidents, withDeadlines)).catch((error: unknown): Receipt => {
      if (error instanceof Interrupted) throw error;
      this.d.log(`the watch item for the session could not be dropped: ${(error as Error).message}`);
      return "none";
    });
  }

  /**
   * Fixes, for each pause and snooze first read now, the `elapsed` at which it ends: what is left of
   * it now, never more than the config's maximum (a start in the future counts from now). After
   * that only time seen to pass uses it up, so neither a future start nor a clock set back stretches it.
   */
  private refreshHolds(now: number): void {
    if (this.lastNow !== undefined) this.elapsed += Math.max(0, now - this.lastNow);
    this.lastNow = now;
    const seen = new Map<string, number>();
    const keep = (id: string, c: { at: number; until: number }, maxHours: number): void => void seen.set(id, this.holds.get(id) ?? this.elapsed + endOf(c, maxHours, now) - now);
    const p = this.controls.pause;
    if (p !== undefined) keep(pauseId(p), p, this.d.config.pauseMaxHours);
    for (const [key, s] of Object.entries(this.controls.snoozes)) keep(snoozeId(key, s), s, this.d.config.snoozeMaxHours);
    this.holds = seen;
  }

  /** `end`, the wall-clock end of the control `id`, cut to what is left of it by `elapsed`; undefined once either has passed. */
  private bounded(id: string, end: number | undefined, now: number): number | undefined {
    if (end === undefined) return undefined;
    const until = Math.min(end, now + this.holds.get(id)! - this.elapsed);
    return now < until ? until : undefined;
  }

  /** When a pause or a snooze holds this incident's page until, and which; undefined when neither does. */
  private holdOf(inc: Incident, now: number): { until: number; by: string } | undefined {
    const p = this.controls.pause;
    const paused = p === undefined ? undefined : this.bounded(pauseId(p), pausedUntil(this.controls, this.d.config, now), now);
    const s = Object.hasOwn(this.controls.snoozes, inc.key) ? this.controls.snoozes[inc.key]! : undefined;
    const snoozed = s === undefined ? undefined : this.bounded(snoozeId(inc.key, s), snoozedUntil(this.controls, inc, this.d.config, now), now);
    if (paused === undefined && snoozed === undefined) return undefined;
    return (snoozed ?? 0) > (paused ?? 0) ? { until: snoozed!, by: "a snooze" } : { until: paused!, by: "the pause" };
  }

  /**
   * Pages for `incidents` on `cls`'s channel, but for those a pause or a snooze holds: they wait,
   * `held`, for `release`. Only a page that would start now is held; one under way goes on, and so
   * does one a stop cut short (its page had started), whatever pause or snooze was set since.
   */
  private pageOrHold(cls: "wake" | "agent-confirm", incidents: Incident[], now: number): void {
    const go = this.holdBack(incidents, now);
    if (go.length > 0) this.page(this.channel(cls, now), go, now);
  }

  /** Marks `held` those of `incidents` a pause or a snooze holds, and returns the rest, to page now. */
  private holdBack(incidents: Incident[], now: number): Incident[] {
    const go: Incident[] = [];
    for (const inc of incidents) {
      const hold = this.underWay.has(inc.id) ? undefined : this.holdOf(inc, now);
      if (hold === undefined) {
        go.push(inc);
        continue;
      }
      inc.status = "held";
      inc.heldUntil = hold.until;
      delete inc.deadline;
      delete inc.queued;
      this.d.log(`incident ${inc.id}: held by ${hold.by} until ${new Date(hold.until).toISOString()}; it pages then if it still fires`);
    }
    return go;
  }

  /** Pages the held incidents whose pause or snooze ended (resumed, unsnoozed or run out); the rest keep their new end. */
  private release(now: number): void {
    const due: Incident[] = [];
    for (const inc of Object.values(this.state.incidents)) {
      if (inc.status !== "held") continue;
      const hold = this.holdOf(inc, now);
      if (hold !== undefined) inc.heldUntil = hold.until;
      else due.push(inc);
    }
    if (due.length === 0) return;
    this.d.log(`${due.length} held alert(s) no longer held and still firing; paging`);
    const wakes = due.filter((i) => pageClass(i) === "wake");
    const others = due.filter((i) => pageClass(i) !== "wake");
    if (wakes.length > 0) this.page(this.channel("wake", now), wakes, now);
    if (others.length > 0) this.page(this.channel("agent-confirm", now), others, now);
  }

  /**
   * Pages for `incidents`. While a page that places a call runs, new incidents ride on it: the
   * person's key press acknowledges them all. A page that places no call (a text, a session turn)
   * cannot carry them: a wake, or anything paged by a call, starts its own page at once beside it;
   * anything else waits for it to end and gets its own.
   */
  private page(channel: Channel, incidents: Incident[], now: number): void {
    const owner = ++this.attempts;
    for (const i of incidents) {
      this.owner.set(i.id, owner);
      i.status = "paging";
      this.underWay.delete(i.id);
      delete i.deadline;
      delete i.heldUntil;
      delete i.queued;
    }
    const calling = [...this.pages].find((p) => p.calls);
    if (calling !== undefined) {
      for (const i of incidents) this.join(calling, i.id);
      this.d.log(`${incidents.length} more alert(s) ride on the page in progress`);
      return;
    }
    const calls = channel === "call" || channel === "both";
    if (this.pages.size > 0) {
      if (!calls && !incidents.some((i) => i.class === "wake")) {
        this.queued.push({ channel, ids: incidents.map((i) => i.id), owner });
        for (const i of incidents) i.queued = true;
        this.d.log(`${incidents.length} more alert(s) wait for the page in progress, which places no call`);
        return;
      }
      this.d.log(`${incidents.length} more alert(s) page at once, beside the page in progress, which places no call`);
    }
    const ids = new Set(incidents.map((i) => i.id));
    const page: Page = { ids, calls, joined: new Map(), owner };
    this.pages.add(page);
    const summary = summaryOf(incidents);
    this.background(
      this.sendPage(channel, summary, incidents, page).then(
        (outcome) => this.settle(page, now, outcome),
        (error: unknown) => {
          // Interrupted: the run is stopping mid-page, so its incidents stay `paging` and the next run pages them again.
          this.settle(page, now, error instanceof Interrupted ? undefined : "failed");
          throw error;
        },
      ),
    );
  }

  /**
   * Whether every incident on a page is closed, read live each time the calls ask: an incident
   * that joins the page after a decision closed the rest keeps them ringing.
   */
  private allClosed(ids: ReadonlySet<string>): boolean {
    return !Object.values(this.state.incidents).some((i) => ids.has(i.id) && i.status === "paging");
  }

  /**
   * What a call attempt says: every incident still paging on the page, those that joined it
   * included, so a key press acknowledges only what the call named. Something is always still
   * paging here: escalate asks `stopped` (allClosed) just before each attempt, with no await between.
   */
  private spoken(page: Page): string {
    // The page's own incidents first, then the ones that joined, in the order they joined.
    const order = (i: Incident): number => page.joined.get(i.id) ?? 0;
    const open = Object.values(this.state.incidents)
      .filter((i) => page.ids.has(i.id) && i.status === "paging")
      .sort((a, b) => order(a) - order(b));
    return summaryOf(open);
  }

  /** Adds an incident to a page already under way, noting when, against its call attempts. */
  private join(page: Page, id: string): void {
    this.owner.set(id, page.owner);
    page.ids.add(id);
    page.joined.set(id, ++this.mark);
  }

  /** Ends a page, whichever way it went: the next page may start; `outcome` undefined leaves its incidents unfinished. */

  private settle(page: Page, at: number, outcome: string | undefined): void {
    this.pages.delete(page);
    const ids = page.ids;
    // An interrupted run leaves the waiting ones `paging` too, so the next run pages them. A page
    // whose incidents joined the call in progress ends with that call, which settles them.
    if (outcome === undefined || outcome === "joined") return;
    // Only a key press acknowledges. The calls stopped because everything on the page was closed,
    // so one still paging joined after that: it is paged again, never marked acknowledged. One
    // that joined during or after the last attempt (its last ring, the key press, the final text)
    // was never rung for on its own, so it is paged again too, and so is any joiner the page did
    // not get acknowledged.
    const again: Incident[] = [];
    for (const inc of Object.values(this.state.incidents)) {
      // One a later page took over (reopened and escalated, say) is that page's to settle.
      if (!ids.has(inc.id) || inc.status !== "paging" || this.owner.get(inc.id) !== page.owner) continue;
      const joined = page.joined.get(inc.id);
      const late = joined !== undefined && (outcome !== "acknowledged" || joined > page.attempt!);
      if (outcome === "stopped" || late) again.push(inc);
      else if (outcome === "acknowledged") {
        inc.status = "acked";
        inc.by = "phone";
      } else inc.status = "paged";
    }
    this.state.lastPage = { at, outcome };
    if (again.length > 0) {
      this.d.log(`${again.length} alert(s) joined the page too late to be acknowledged by it; paging them again`);
      const wakes = again.filter((i) => pageClass(i) === "wake");
      const others = again.filter((i) => pageClass(i) !== "wake");
      if (wakes.length > 0) this.page(this.channel("wake", this.d.now()), wakes, this.d.now());
      if (others.length > 0) this.page(this.channel("agent-confirm", this.d.now()), others, this.d.now());
      return;
    }
    // The next waiting page starts, with what is still waiting for it (a decision may have closed
    // some). It had not started, so a pause or a snooze set while it waited holds it.
    for (let next = this.queued.shift(); next !== undefined; next = this.queued.shift()) {
      const owner = next.owner;
      const still = next.ids.flatMap((id) => Object.values(this.state.incidents).filter((i) => i.id === id && i.status === "paging" && this.owner.get(i.id) === owner));
      const go = this.holdBack(still, this.d.now());
      if (go.length === 0) continue;
      this.page(next.channel, go, this.d.now());
      return;
    }
  }

  /**
   * How the page ended: acknowledged, stopped (everything on it closed), delivered (a session
   * turn), accepted (a text the provider took, which says nothing of the phone having it, as
   * `test-sms` says too), unacknowledged, failed, dry-run, or joined (its incidents rode on the
   * call in progress).
   */
  private async sendPage(channel: Channel, summary: string, incidents: Incident[], page: Page): Promise<string> {
    const phone = this.d.phone;
    if (phone === undefined) {
      this.d.log(`dry run: would page by ${channel}: ${JSON.stringify(summary)}`);
      return "dry-run";
    }
    const p = this.d.config.phone;
    const smsFrom = p.smsFrom ?? p.from;
    const message = sanitizeSummary(p.message);
    if (channel === "session") {
      const receipt = this.d.deliver === undefined ? "none" : await this.drop(incidents);
      if (receipt === "turn") {
        // The item lists ENTRIES_MAX; the rest were only counted, so they page again on their own:
        // those still paging on this page, never one acknowledged or taken over meanwhile.
        const past = incidents.slice(ENTRIES_MAX);
        for (const i of past) page.ids.delete(i.id);
        const rest = past.filter((i) => i.status === "paging" && this.owner.get(i.id) === page.owner);
        if (rest.length > 0) {
          this.d.log(`${rest.length} alert(s) past the ${ENTRIES_MAX} the session was shown page on their own`);
          this.page(channel, rest, this.d.now());
        }
        return "delivered";
      }
      this.d.log(`the session did not take the page (receipt ${receipt}); calling instead`);
    }
    // A run that is stopping starts no new text or call: its incidents stay paging for the next run.
    if (this.d.signal?.aborted === true) throw new Interrupted();
    if (channel === "sms" || channel === "both") {
      try {
        const sms = await phone.provider.sendSms(phone.to, smsFrom, `${message} ${summary}`.slice(0, 320));
        this.d.log(`page SMS ${sms.id} (${sms.status})`);
        if (channel === "sms") return "accepted";
      } catch (error) {
        if (!(error instanceof ProviderError)) throw error;
        this.d.log(`page SMS FAILED: ${error.message}; calling instead`);
      }
    }
    // An incident a later page took over while the text or the receipt was pending (reopened and
    // escalated, say) is that page's: this one neither calls for it nor joins it to a call again.
    for (const id of [...page.ids]) if (this.owner.get(id) !== page.owner) page.ids.delete(id);
    // Acknowledged or cleared while the text or the session's receipt was pending: no call.
    if (this.allClosed(page.ids)) {
      this.d.log("every alert on the page was closed meanwhile; no call");
      return "stopped";
    }
    // A text or session page that falls back to a call: one call runs at a time, so it joins the
    // call already under way, or else becomes the page that calls, which later alerts ride on.
    if (!page.calls) {
      const calling = [...this.pages].find((other) => other.calls);
      if (calling !== undefined) {
        for (const id of page.ids) this.join(calling, id);
        this.d.log(`${page.ids.size} alert(s) join the call in progress instead of placing another`);
        return "joined";
      }
      page.calls = true;
    }
    const ids = page.ids;
    const r = await escalate(
      { to: phone.to, from: p.from, smsFrom, message, summary, call: p.call },
      { provider: phone.provider, steady: this.d.steady, sleep: this.d.sleep, log: this.d.log, stopped: () => Promise.resolve(this.allClosed(ids)), onAttempt: () => void (page.attempt = ++this.mark), summary: () => this.spoken(page), ...(this.d.signal === undefined ? {} : { signal: this.d.signal }) },
    );
    return r.acknowledged ? "acknowledged" : r.stopped === true ? "stopped" : "unacknowledged";
  }

  /** Acts on the waiting decisions; returns the files to remove once the state is saved. */
  private async applyDecisions(now: number): Promise<string[]> {
    // A dry run leaves decision files for the real watcher: taking one would remove it.
    if (this.d.phone === undefined) return [];
    const { decisions, problems, stuck, spent } = await readDecisions(this.d.stateDir);
    // Both are logged once: a file whose removal fails is met again on every pass.
    this.logStuck([...problems, ...stuck]);
    const acted = [...spent];
    for (const { file, decision } of decisions) {
      acted.push(file);
      // One this run acted on whose file could not be removed is not acted on again.
      if (this.actedOn.has(file)) continue;
      this.actedOn.add(file);
      this.decide(decision, now, basename(file));
    }
    return acted;
  }

  /** A file left in place is met again every pass: each is logged once. */
  private logStuck(lines: readonly string[]): void {
    for (const p of lines) {
      if (this.saidStuck.has(p)) continue;
      this.saidStuck.add(p);
      this.d.log(p);
    }
  }

  /** Acts on decision `d`, read from the decision file named `file`. */
  private decide(d: Decision, now: number, file: string): void {
    const inc = Object.values(this.state.incidents).find((i) => i.id === d.id);
    const say = (msg: string): void => this.d.log(`decision ${d.action} ${d.id} by ${d.by}: ${msg}`);
    if (inc === undefined) return say("no such incident");
    // A decision file proves nothing about who wrote it, so it never touches a wake: only the key
    // press on the call stops one.
    if (inc.class === "wake") return say("ignored: a wake stops only by the key press on the call");
    // The same escalate read again (the run stopped before its file was removed) pages nothing,
    // whatever the incident's status became meanwhile; it is known by its file's unique name, not
    // by a time a clock set back could repeat.
    if (d.action === "escalate" && inc.escalation === file) return say("already acted on");
    // The person's escalate reopens even a closed incident, and phones again for one already paged: a demote or ack (an agent's, or an earlier one) never stands in the person's way.
    if (d.action === "escalate" && d.by === "person" && (CLOSED.has(inc.status) || inc.status === "paged")) {
      say(`was ${inc.status}; paging now`);
      inc.escalated = true;
      inc.escalation = file;
      return this.page(this.channel("wake", now), [inc], now);
    }
    if (CLOSED.has(inc.status)) return say(`already ${inc.status}`);
    if (d.action === "escalate") {
      if (inc.status === "paging" || inc.status === "paged") return say("already paged");
      say("paging now");
      inc.escalated = true;
      inc.escalation = file;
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
    inc.status = "acked";
    inc.by = d.by;
    delete inc.deadline;
    delete inc.heldUntil;
    if (d.by === "agent") this.rememberForMorning(inc, now);
    // The calls stop only when nothing else on the page still needs them (a wake riding on it, say).
    // The calls read allClosed live, so a wake that joins the page later keeps them up.
    const page = [...this.pages].find((p) => p.calls && p.ids.has(inc.id));
    say(page !== undefined && this.allClosed(page.ids) ? "acknowledged; the calls stop" : "acknowledged");
  }

  private morningStatus(source: string, inc: Incident | undefined): string {
    // A source no longer configured keeps its last failure count in the state; it says nothing now.
    if (!this.d.config.sources.some((s) => s.name === source)) return "Source status unknown.";
    if (this.sourceState(source).failures > 0) return "Source unreachable.";
    if (inc === undefined) return "Source status unknown.";
    if (inc.firing) return "Still firing at source.";
    const cleared = new Date(inc.clearedAt ?? NaN);
    return Number.isFinite(cleared.getTime()) ? `Cleared at ${cleared.toISOString()}.` : "Cleared at source.";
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
      const incidents = new Map(Object.values(this.state.incidents).map((inc) => [inc.id, inc]));
      const priority: MorningEntry[] = [];
      const ordinary: MorningEntry[] = [];
      for (const m of listed) {
        const inc = incidents.get(m.id);
        const first = inc?.status === "acked" && inc.by === "agent" && inc.firing;
        (first ? priority : ordinary).push(m);
      }
      // Only the items the prompt lists leave the morning list; the rest wait for the next one.
      const first = priority.slice(-ENTRIES_MAX);
      const shown = [...first, ...ordinary.slice(Math.max(0, ordinary.length - (ENTRIES_MAX - first.length)))];
      const entries = shown.map((m): WatchEntry => {
        const inc = incidents.get(m.id);
        const closure = inc === undefined ? "Closure unknown." : `Closed by ${inc.by === "resolved" ? "source" : (inc.by ?? "morning policy")}.`;
        const summary = `${closure} ${this.morningStatus(m.source, inc)} ${m.summary}`.trimEnd().slice(0, 300);
        return { id: m.id, class: "morning", severity: m.severity, source: m.source, alertname: itemName(m.name), labels: {}, since: m.at, summary };
      });
      const draft: WatchDraft = { event: "schedule", entries, more: Math.max(0, listed.length - ENTRIES_MAX), prompt: s.prompt, config: this.d.configPath };
      this.scheduling.add(s.name);
      this.background(
        deliver(draft)
          .then(
            (receipt) => {
              if (receipt === "none") {
                // Not delivered: tried again on the next tick while the window lasts.
                delete this.state.schedules[s.name];
                this.d.log(`schedule ${s.name}: the session did not take the prompt; trying again`);
                return;
              }
              // By incident and time, not incident alone: the same incident listed again while this
              // prompt awaited its receipt is a new entry, kept for the next prompt.
              const key = (m: MorningEntry): string => `${m.id} ${m.at}`;
              const sent = new Set(shown.map(key));
              this.state.morning = this.state.morning.filter((m) => !sent.has(key(m)));
              this.d.log(`schedule ${s.name}: sent for ${date} with ${shown.length} morning item(s)${listed.length > shown.length ? `, ${listed.length - shown.length} kept for the next` : ""} (receipt ${receipt})`);
            },
            (error: unknown) => {
              // A drop that could not be written (a full disk, say) is not delivered either.
              delete this.state.schedules[s.name];
              this.d.log(`schedule ${s.name}: the prompt could not be delivered (${(error as Error).message}); trying again`);
            },
          )
          .finally(() => this.scheduling.delete(s.name)),
      );
    }
  }

  /**
   * A check-in when one is due, or when an urgent item may bring it forward (checkin.ts), in the
   * background. The pause holds it. Until the session took it, the mark stays due: a session that
   * starts later gets one, not one for each mark that passed.
   *
   * Each is written down before it goes out, by its drop's id. While its receipt has not come, no
   * other goes out: the next pass, of this run or a later one, first settles what became of it.
   */
  private checkin(now: number): void {
    const { checkin: c, quietHours: night } = this.d.config;
    const { deliver, checkins } = this.d;
    if (c === undefined || night === undefined || deliver === undefined || checkins === undefined || this.checkingIn) return;
    const p = this.controls.pause;
    if (p !== undefined && this.bounded(pauseId(p), pausedUntil(this.controls, this.d.config, now), now) !== undefined) return;
    const mark = markAt(now, c, night);
    const { pending, ...s } = (this.state.checkin = current(this.state.checkin, now, mark));
    if (pending === undefined && !mayCheckIn(s, now, mark, c)) return;
    const wait = (why: string): void => {
      if (this.checkinWhy !== why) this.d.log(`check-in: ${why}; waiting`);
      this.checkinWhy = why;
    };
    const taken = async (p: NonNullable<typeof pending>, receipt: "turn" | "quiet"): Promise<void> => {
      this.checkinWhy = undefined;
      this.state.checkin = p[receipt];
      this.d.log(`check-in: ${p[receipt].last!.outcome} (receipt ${receipt})`);
      await this.save();
    };
    this.checkingIn = true;
    this.background(
      (async () => {
        if (pending !== undefined) {
          const was = await checkins.settle(pending.id);
          if (was === "busy") return;
          if (was !== undefined) return await taken(pending, was);
          this.state.checkin = s;
        }
        const got = await checkins.arrivals();
        if (typeof got === "string") return wait(got);
        const next = decideCheckin(s, now, mark, c, got);
        if (next === undefined) return;
        if ("record" in next) {
          this.state.checkin = next.record;
          return;
        }
        const { counts, turn, quiet } = next.digest;
        const mine = { id: dropId(), turn, quiet };
        this.state.checkin = { ...s, pending: mine };
        await this.save();
        const receipt = await deliver({ event: "checkin", entries: [], more: 0, config: this.d.configPath, checkin: { policy: checkinPolicy(c, night), sid: got.session, ...counts } }, mine.id);
        if (receipt === "none") return wait("the session did not take it");
        await taken(mine, receipt);
      })()
        .catch((error: unknown) => wait(`it could not be made (${(error as Error).message})`))
        .finally(() => (this.checkingIn = false)),
    );
  }

  /** Pushes the heartbeat when it is due, in the background: a failure is logged, and the next try is the next interval. */
  private beat(now: number): void {
    const b = this.d.config.heartbeat;
    if (b === undefined || (this.lastBeat !== undefined && now - this.lastBeat < b.intervalSeconds * 1000)) return;
    this.lastBeat = now;
    // A dry run is often a second copy of the watcher: its heartbeat would hide a dead real one.
    if (this.d.phone === undefined) return this.d.log("dry run: the heartbeat is not sent");
    this.background(
      this.d
        .secret(b.tokenSecret)
        .then((token) => sendHeartbeat(b.url, token, b.instance, now, this.d.fetch))
        .then(
          (status) => {
            if (status < 200 || status > 299) this.d.log(`heartbeat refused: HTTP ${status}${status === 401 ? " (the token is wrong or not yet accepted)" : ""}`);
          },
          (error: unknown) => this.d.log(`heartbeat failed: ${(error as Error).name}: ${(error as Error).message}`),
        ),
    );
  }

  private async ping(now: number): Promise<void> {
    const h = this.d.config.health;
    const dry = this.d.phone === undefined;
    if (h === undefined || now - ((dry ? this.dryPing : this.state.lastPing) ?? 0) < h.everySeconds * 1000) return;
    // Like the heartbeat: a dry run's check-in would tell the dead-man check a watcher runs.
    if (dry) {
      this.dryPing = now;
      return this.d.log("dry run: the health ping is not sent");
    }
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
