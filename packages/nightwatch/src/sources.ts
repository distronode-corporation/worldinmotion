// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// Where firing alerts come from. A polled source (Prometheus's /api/v1/alerts, or any JSON API)
// answers "these alerts fire now" or fails; a webhook source (Alertmanager's version 4 payload, or
// Grafana's) keeps the set its requests last described. Every value is hostile input: folded to
// one line, cut, and never evaluated. Nothing a source sends is ever an instruction.

import { createHash } from "node:crypto";
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { bearerMatches, parseBody, parseListen, WebhookSchema } from "@worldinmotion/alerts";
import { readBounded } from "./body.ts";
import type { SourceSettings } from "./config.ts";
import type { Alert } from "./matchers.ts";

/** The most alerts one source reports at once; past it the rest are dropped and the count logged. */
export const MAX_SOURCE_ALERTS = 500;
/** The longest label value or name kept, in characters. */
export const LABEL_MAX = 128;
/** The most labels kept per alert. */
export const LABELS_MAX = 32;
/** The longest summary kept, in characters. */
export const SOURCE_SUMMARY_MAX = 300;
/** The largest response body or request read, in bytes. */
export const MAX_BODY = 4 * 1024 * 1024;
/** Each poll's limit, in ms. */
export const POLL_TIMEOUT_MS = 20_000;

/** One line: control, format and separator characters become spaces, runs collapse, cut to `max`. */
export function fold(text: string, max: number): string {
  const one = text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").split(/\s+/u).filter((w) => w !== "").join(" ");
  return one.length > max ? `${one.slice(0, max - 3)}...` : one;
}

/** An alert name as `normalize` gives it: folded, and cut at LABEL_MAX. */
export const alertName = (raw: string): string => fold(raw, LABEL_MAX);

/**
 * A normalized alert from raw fields. The key is the source and every label, sorted, hashed: all of
 * them, so two alerts that differ only past the LABELS_MAX kept for display (an http-json item's
 * `id`, say) stay two, and the order a source lists labels in never matters. The key hashes each
 * value whole, before it is folded and cut for display, so two values that differ only past
 * LABEL_MAX stay two alerts as well.
 */
export function normalize(source: string, name: string, severity: string, rawLabels: Readonly<Record<string, unknown>>, summary: string, value?: number, since?: number): Alert {
  // A Map, not a plain object: a label named `__proto__` would set an object's prototype rather
  // than become a key, and so drop out of the alert's key.
  const whole = new Map<string, string>();
  for (const [k, v] of Object.entries(rawLabels)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(k) || typeof v !== "string") continue;
    whole.set(k, v);
  }
  whole.set("alertname", name);
  whole.set("severity", severity);
  whole.set("source", source);
  const entries = [...whole].sort(([a], [b]) => (a < b ? -1 : 1));
  const key = createHash("sha256").update(JSON.stringify(entries)).digest("hex").slice(0, 32);
  const sorted = entries.map(([k, v]): [string, string] => [k, fold(v, LABEL_MAX)]);
  const all = Object.fromEntries(sorted);
  // The three fixed labels are always kept; the rest fill the display limit in name order.
  const fixed = new Set(["alertname", "severity", "source"]);
  const labels = Object.fromEntries([...sorted.filter(([k]) => !fixed.has(k)).slice(0, LABELS_MAX), ...sorted.filter(([k]) => fixed.has(k))]);
  return {
    key,
    source,
    name: all["alertname"]!,
    severity: all["severity"]!,
    labels,
    summary: fold(summary, SOURCE_SUMMARY_MAX),
    ...(value !== undefined && Number.isFinite(value) ? { value } : {}),
    // A start time outside what a date can show (before 1970, say) is left out, not passed on.
    ...(since !== undefined && Number.isFinite(since) && since >= 0 && since <= 8_640_000_000_000_000 ? { since } : {}),
  };
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const asString = (v: unknown): string | undefined => (typeof v === "string" ? v : typeof v === "number" && Number.isFinite(v) ? String(v) : undefined);

/** The value an RFC 6901 pointer names, or undefined. */
export function pointer(doc: unknown, ptr: string): unknown {
  if (ptr === "") return doc;
  let at: unknown = doc;
  for (const raw of ptr.slice(1).split("/")) {
    const part = raw.replace(/~1/g, "/").replace(/~0/g, "~");
    if (Array.isArray(at) && /^(0|[1-9][0-9]*)$/.test(part)) at = at[Number(part)];
    else if (isRecord(at) && Object.hasOwn(at, part)) at = at[part];
    else return undefined;
  }
  return at;
}

/** A poll that failed: the reason, shown in logs and status, never with a token in it. */
export class SourceError extends Error {}

export type PollDeps = {
  fetch: typeof fetch;
  secret: (name: string) => Promise<string>;
  log?: (msg: string) => void;
  required?: string;
  /** Told when the cap left firing alerts out, so an alert missing from this answer may still fire. */
  truncated?: () => void;
};

/**
 * The first MAX_SOURCE_ALERTS of a source's firing alerts; how many more there were is logged, and
 * `truncated` is told.
 * The source's required alert goes first, so the cap never drops the proof that it is evaluating.
 */
function capped(name: string, alerts: Alert[], deps: Pick<PollDeps, "log" | "required" | "truncated">): Alert[] {
  if (alerts.length <= MAX_SOURCE_ALERTS) return alerts;
  deps.truncated?.();
  deps.log?.(`source ${name}: ${alerts.length} alerts firing; the ${alerts.length - MAX_SOURCE_ALERTS} past ${MAX_SOURCE_ALERTS} are dropped`);
  const required = deps.required === undefined ? undefined : alertName(deps.required);
  return [...alerts.filter((a) => a.name === required), ...alerts.filter((a) => a.name !== required)].slice(0, MAX_SOURCE_ALERTS);
}

/** A response body as text, counting bytes as they arrive: one past MAX_BODY is cancelled, unread. */
async function readCapped(res: Response): Promise<string> {
  const text = await readBounded(res, MAX_BODY);
  if (text === undefined) throw new SourceError(`the response is over ${MAX_BODY} bytes`);
  return text;
}

/** One GET with an optional bearer token: the parsed JSON body, or a SourceError. */
async function getJson(url: string, bearerSecret: string | undefined, deps: PollDeps): Promise<unknown> {
  const headers: Record<string, string> = { accept: "application/json" };
  let token: string | undefined;
  if (bearerSecret !== undefined) {
    token = await deps.secret(bearerSecret);
    // fetch quotes a header value it refuses in its error, and that error is logged and saved in
    // state: a token a header cannot carry is refused here, by name only.
    if (!/^[\x21-\x7e]+$/.test(token)) throw new SourceError(`the secret ${bearerSecret} is not a bearer token a header can carry`);
    headers["authorization"] = `Bearer ${token}`;
  }
  let text: string;
  try {
    const res = await deps.fetch(url, { headers, signal: AbortSignal.timeout(POLL_TIMEOUT_MS) });
    // An error's body is never read; a body is read only up to MAX_BODY bytes, then dropped.
    if (!res.ok) {
      await res.body?.cancel();
      throw new SourceError(`HTTP ${res.status}`);
    }
    // A declared length past the limit is refused before a byte is read.
    if (Number(res.headers.get("content-length") ?? 0) > MAX_BODY) {
      await res.body?.cancel();
      throw new SourceError(`the response is over ${MAX_BODY} bytes`);
    }
    text = await readCapped(res);
  } catch (error) {
    if (error instanceof SourceError) throw error;
    const said = `${(error as Error).name}: ${(error as Error).message}`;
    throw new SourceError(`unreachable: ${token === undefined ? said : said.split(token).join("[redacted]")}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new SourceError("the response is not JSON");
  }
}

/** Prometheus's /api/v1/alerts (or a Grafana datasource proxy in front of it): the alerts in state `firing`. */
export async function pollPrometheus(name: string, url: string, bearerSecret: string | undefined, deps: PollDeps): Promise<Alert[]> {
  const body = await getJson(url, bearerSecret, deps);
  const alerts = isRecord(body) && body["status"] === "success" && isRecord(body["data"]) ? body["data"]["alerts"] : undefined;
  if (!Array.isArray(alerts)) throw new SourceError("the response is not a Prometheus alerts answer");
  // Pending alerts are dropped before the cap, so a crowd of them cannot push a firing one out.
  const firing = alerts.flatMap((a): Alert[] => {
    if (!isRecord(a) || a["state"] !== "firing" || !isRecord(a["labels"])) return [];
    const labels = a["labels"];
    const annotations = isRecord(a["annotations"]) ? a["annotations"] : {};
    const value = typeof a["value"] === "string" ? Number(a["value"]) : undefined;
    const since = typeof a["activeAt"] === "string" ? Date.parse(a["activeAt"]) : undefined;
    return [normalize(name, asString(labels["alertname"]) ?? "", asString(labels["severity"]) ?? "", labels, asString(annotations["summary"]) ?? "", value, since)];
  });
  return capped(name, firing, deps);
}

type HttpJsonSettings = Extract<SourceSettings, { type: "http-json" }>;

/** Any JSON API: every item at `items` is a firing alert, its fields read by pointer. */
export async function pollHttpJson(s: HttpJsonSettings, deps: PollDeps): Promise<Alert[]> {
  const body = await getJson(s.url, s.bearerSecret, deps);
  const items = pointer(body, s.items);
  if (!Array.isArray(items)) throw new SourceError(`nothing is a list at ${s.items || "the top"}`);
  const firing = items.flatMap((item): Alert[] => {
    const id = asString(pointer(item, s.fields.id));
    const name = asString(pointer(item, s.fields.name));
    if (id === undefined || name === undefined) return [];
    const labels = s.fields.labels === undefined ? undefined : pointer(item, s.fields.labels);
    const value = s.fields.value === undefined ? undefined : pointer(item, s.fields.value);
    return [
      normalize(
        s.name,
        name,
        (s.fields.severity === undefined ? undefined : asString(pointer(item, s.fields.severity))) ?? "",
        { ...(isRecord(labels) ? labels : {}), id },
        (s.fields.summary === undefined ? undefined : asString(pointer(item, s.fields.summary))) ?? "",
        typeof value === "number" ? value : undefined,
      ),
    ];
  });
  return capped(s.name, firing, deps);
}

/** The alert a webhook source raises itself while it drops new firing alerts at its cap; always a wake. */
export const SOURCE_OVER_CAPACITY = "NightWatchSourceOverCapacity";

/**
 * The alerts an Alertmanager or Grafana webhook described: firing ones are added, resolved ones
 * removed, by the key their labels make. Alertmanager re-sends what still fires on its repeat
 * interval, so a set that is not refreshed for `staleMs` is emptied of what it did not hear again.
 */
export class WebhookSet {
  private readonly firing = new Map<string, { alert: Alert; heard: number }>();
  /**
   * The new firing alerts dropped at the cap, by key, with when each was last dropped: a re-send of
   * the same alert counts once. Each is forgotten `staleMs` after its last drop; at most
   * MAX_SOURCE_ALERTS are kept, the oldest going first.
   */
  private readonly dropped = new Map<string, number>();
  /** The alerts the sender itself left out of its last payload that left any out (`truncatedAlerts`), and when. */
  private truncated: { count: number; at: number } | undefined;
  readonly name: string;
  private readonly staleMs: number;
  private readonly log: ((msg: string) => void) | undefined;

  constructor(name: string, staleMs: number, log?: (msg: string) => void) {
    this.name = name;
    this.staleMs = staleMs;
    this.log = log;
  }

  /**
   * Applies one parsed payload. Returns how many alerts it named. The set holds at most
   * MAX_SOURCE_ALERTS: a new firing alert past that is dropped and counted (`log`), while a resolved
   * one or a refresh of one already held always applies. Resolutions apply first, so the room they
   * free in a payload counts for that payload's new firing alerts.
   */
  apply(payload: unknown, now: number): number | undefined {
    const parsed = WebhookSchema.safeParse(payload);
    if (!parsed.success) return undefined;
    const { alerts, truncatedAlerts } = parsed.data;
    // What went stale is gone before the cap is counted, so it never keeps a new firing alert out.
    this.expire(now);
    let dropped = 0;
    for (const a of [...alerts.filter((x) => x.status === "resolved"), ...alerts.filter((x) => x.status !== "resolved")]) {
      const alert = normalize(this.name, a.labels["alertname"] ?? "", a.labels["severity"] ?? "", a.labels, a.annotations["summary"] ?? "", undefined, a.startsAt === undefined ? undefined : Date.parse(a.startsAt));
      if (a.status === "resolved") this.firing.delete(alert.key);
      else if (this.firing.has(alert.key) || this.firing.size < MAX_SOURCE_ALERTS) this.firing.set(alert.key, { alert, heard: now });
      else {
        dropped++;
        this.dropped.delete(alert.key);
        this.dropped.set(alert.key, now);
        if (this.dropped.size > MAX_SOURCE_ALERTS) this.dropped.delete(this.dropped.keys().next().value!);
      }
    }
    if (dropped > 0) this.log?.(`source ${this.name}: ${MAX_SOURCE_ALERTS} alerts held already; ${dropped} new firing alert(s) dropped`);
    if (truncatedAlerts > 0) {
      this.log?.(`source ${this.name}: the sender left ${truncatedAlerts} alert(s) out of its payload`);
      this.truncated = { count: truncatedAlerts, at: now };
    }
    return alerts.length;
  }

  /**
   * While new firing alerts were dropped at the cap, or the sender said it left alerts out of a
   * payload (`truncatedAlerts`), within the source's stale time, the alert that says so: a real
   * wake could be among them, so the watcher pages it as a wake whatever the rules say. It is a new object, never one a payload sent, and its key is outside the label hashes
   * every other alert gets, so a payload that names it is a different incident and cannot hold it.
   */
  overCapacity(now: number): Alert | undefined {
    for (const [k, at] of this.dropped) if (now - at > this.staleMs) this.dropped.delete(k);
    if (this.truncated !== undefined && now - this.truncated.at > this.staleMs) this.truncated = undefined;
    const lost: string[] = [];
    if (this.dropped.size > 0) lost.push(`holds ${MAX_SOURCE_ALERTS} alerts and dropped ${this.dropped.size}${this.dropped.size === MAX_SOURCE_ALERTS ? " or more" : ""} new firing alert(s)`);
    if (this.truncated !== undefined) lost.push(`was sent a payload that left out ${this.truncated.count} alert(s)`);
    if (lost.length === 0) return undefined;
    const alert = normalize(this.name, SOURCE_OVER_CAPACITY, "critical", {}, `source ${this.name} ${lost.join(" and ")}; some may be wakes`);
    return { ...alert, key: `over-capacity:${this.name}` };
  }

  current(now: number): Alert[] {
    this.expire(now);
    return [...this.firing.values()].map((v) => v.alert);
  }

  /** Forgets the firing alerts not heard again within the stale time. */
  private expire(now: number): void {
    for (const [k, v] of this.firing) if (now - v.heard > this.staleMs) this.firing.delete(k);
  }
}

export type WebhookListener = { url: string; close: () => Promise<void> };

/**
 * Serves POST /alertmanager (and /grafana) into `set`: the bearer token first, compared in constant time before
 * the body is read; at most MAX_BODY bytes of strict UTF-8 JSON with no duplicate key. TLS when
 * given (required beyond loopback, which the config checks).
 */
export async function listenWebhook(set: WebhookSet, listen: string, token: string, now: () => number, tls?: { cert: string; key: string }): Promise<WebhookListener> {
  const { host, port } = parseListen(listen);
  const handler = (req: IncomingMessage, res: ServerResponse): void => {
    const answer = (code: number, text: string): void => void res.writeHead(code, { "content-type": "text/plain" }).end(`${text}\n`);
    if (req.method !== "POST" || (req.url !== "/alertmanager" && req.url !== "/grafana")) return answer(404, "not found");
    if (!bearerMatches(req.headers.authorization, token)) return answer(401, "unauthorized");
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        answer(413, "too large");
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      const named = set.apply(parseBody(new Uint8Array(Buffer.concat(chunks))), now());
      if (named === undefined) answer(400, "not an Alertmanager or Grafana webhook payload");
      else answer(200, `ok ${named}`);
    });
  };
  const server: Server = tls === undefined ? createHttpServer(handler) : createHttpsServer({ cert: tls.cert, key: tls.key }, handler);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve());
  });
  const addr = server.address() as { port: number };
  const shownHost = host.includes(":") ? `[${host}]` : host;
  return {
    url: `${tls === undefined ? "http" : "https"}://${shownHost}:${addr.port}/alertmanager`,
    // Stopping ends every connection, one mid-body included, so a stalled sender cannot hold the
    // run (and its lock) open; a sender whose request was cut sends it again.
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
