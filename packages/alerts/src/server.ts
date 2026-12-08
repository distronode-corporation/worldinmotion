// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createTlsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { parseJson } from "@worldinmotion/protocol";
import { renderWebhook, WebhookSchema, type Rendered } from "./alertmanager.ts";
import { bearerMatches } from "./auth.ts";
import { requireTlsBeyondLoopback } from "./listen.ts";
import { isSentryResource, parseSentry, renderSentry, ReplayGuard, sentrySignatureMatches } from "./sentry.ts";
import type { Severity } from "./severity.ts";
import { refuseSecrets } from "./text.ts";

/** The largest request body read; anything larger is refused unread. */
export const MAX_BODY_BYTES = 1024 * 1024;
/** Sentry's issue alert carries the whole event, stack frames included, so it gets more room. */
export const MAX_SENTRY_BODY_BYTES = 4 * 1024 * 1024;
/** Requests handled at once; more are answered 503 so the sender retries later. */
export const MAX_IN_FLIGHT = 16;
/**
 * Sentry requests handled at once, counted apart: a `/sentry` body is read before its signature
 * can be checked, so anyone who reaches that path can hold these slots, but never the others.
 */
export const MAX_SENTRY_IN_FLIGHT = 4;
/** Alertmanager's webhook receiver and Grafana's webhook contact point. Both take the same payload. */
export const WEBHOOK_PATHS: readonly string[] = ["/alertmanager", "/grafana"];
/** Sentry's integration webhooks, served only when a client secret is configured. */
export const SENTRY_PATH = "/sentry";
/** How long a delivered Sentry body is remembered, so a replay of it is not delivered again. */
export const SENTRY_REPLAY_MS = 24 * 60 * 60_000;
/** The most Sentry bodies remembered at once; the oldest goes first. */
export const SENTRY_REPLAY_MAX = 10_000;
/**
 * Sentry does not retry a webhook to an internal (unpublished) integration, so a Sentry alert the
 * mesh did not take is kept here and tried again: every 30 s, for up to a day, at most 100 at once.
 */
export const SENTRY_RETRY_MS = 30_000;
export const SENTRY_RETRY_FOR_MS = 24 * 60 * 60_000;
export const SENTRY_QUEUE_MAX = 100;

/** What the mesh said about one message: each recipient's status, and whether any accepted it. */
export interface Delivery {
  delivered: boolean;
  results: { to: string; status: string }[];
}

/** Where `wim alerts` delivers: the mesh session in production, a recorder in tests. */
export interface AlertsIO {
  deliver(text: string): Promise<Delivery>;
  log(line: string): void;
}

export interface AlertsServerOptions {
  io: AlertsIO;
  /** The bearer token Alertmanager and Grafana must send. */
  token: string;
  host: string;
  /** 0 for an ephemeral port. */
  port: number;
  minSeverity: Severity;
  /** A PEM certificate chain and key: required for any bind beyond loopback. */
  tls?: { cert: string | Buffer; key: string | Buffer };
  /** The Sentry integration's client secret; without it there is no `/sentry`. */
  sentrySecret?: string;
  now?: () => number;
  /** How often kept Sentry alerts are tried again (tests shorten it). Default SENTRY_RETRY_MS. */
  sentryRetryMs?: number;
}

/** A Sentry alert the mesh did not take yet: its text as it will go, and its replay key. */
interface Kept {
  text: string;
  what: string;
  key: string;
  until: number;
}

function reply(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** A header's value; Node joins repeats of the ones read here into one string. */
function single(value: string | string[] | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** The body, or undefined once it passes `max` bytes (the rest is never read). */
async function readBody(req: IncomingMessage, max: number): Promise<Buffer | undefined> {
  if (Number(req.headers["content-length"] ?? "0") > max) return undefined;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > max) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** The path of a request target, or undefined for one the URL parser refuses (such as `//`). */
function pathOf(target: string): string | undefined {
  try {
    return new URL(target, "http://alerts").pathname;
  } catch {
    return undefined;
  }
}

/** Strict UTF-8, then strict JSON (a duplicate key is refused): undefined when either fails. */
export function parseBody(body: Uint8Array): unknown {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(body);
  } catch {
    return undefined;
  }
  const parsed = parseJson(text);
  return parsed.ok ? parsed.value : undefined;
}

/**
 * The webhook receiver. Alertmanager and Grafana requests need the bearer token, compared in
 * constant time before the body is read, and a body of at most 1 MiB. A `/sentry` request needs
 * Sentry's signature over its body instead (up to 4 MiB, read first, so it has its own slots).
 * Every body must be valid UTF-8 and JSON with no duplicate key, and fit its format; nothing in it
 * is evaluated. There is no `Host` check: a browser page that reaches this port through DNS
 * rebinding still cannot present the token or sign a body.
 */
export class AlertsServer {
  private readonly opts: AlertsServerOptions;
  private readonly replay: ReplayGuard;
  private readonly now: () => number;
  private readonly kept: Kept[] = [];
  private retryTimer?: NodeJS.Timeout;
  private retrying?: Promise<void>;
  private closing = false;
  private server?: Server;
  private inflight = 0;
  private sentryInflight = 0;

  constructor(opts: AlertsServerOptions) {
    this.opts = opts;
    this.now = opts.now ?? Date.now;
    this.replay = new ReplayGuard({ ttlMs: SENTRY_REPLAY_MS, max: SENTRY_REPLAY_MAX, now: this.now });
  }

  /** Alertmanager and Grafana requests being handled now (Sentry's are `sentryInFlight`). */
  get inFlight(): number {
    return this.inflight;
  }

  /** Sentry alerts kept for another try. */
  get keptForRetry(): number {
    return this.kept.length;
  }

  /** `/sentry` requests being handled now, on their own budget. */
  get sentryInFlight(): number {
    return this.sentryInflight;
  }

  /** Starts listening; returns the URL actually bound. */
  async start(): Promise<{ url: string; port: number }> {
    const { host, tls } = this.opts;
    requireTlsBeyondLoopback(host, tls !== undefined);
    // A request that dies mid-body (the sender hung up) just ends its socket.
    const onRequest = (req: IncomingMessage, res: ServerResponse) => void this.handle(req, res).catch(() => res.destroy());
    const server: Server = tls === undefined ? createServer(onRequest) : createTlsServer({ cert: tls.cert, key: tls.key }, onRequest);
    // A slow sender cannot hold a connection open: headers within 10 s, the whole request within 30 s.
    server.headersTimeout = 10_000;
    server.requestTimeout = 30_000;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.opts.port, host, () => resolve());
    });
    this.server = server;
    if (this.opts.sentrySecret !== undefined) {
      this.retryTimer = setInterval(() => void this.retryKept(), this.opts.sentryRetryMs ?? SENTRY_RETRY_MS);
      this.retryTimer.unref();
    }
    const port = (server.address() as AddressInfo).port;
    const urlHost = host.includes(":") ? `[${host}]` : host;
    return { url: `${tls === undefined ? "http" : "https"}://${urlHost}:${port}`, port };
  }

  async close(): Promise<void> {
    // A pass in progress stops after the delivery it is waiting on, so a slow mesh cannot hold
    // shutdown for every kept alert in turn.
    this.closing = true;
    clearInterval(this.retryTimer);
    await this.retrying;
    const server = this.server;
    this.server = undefined;
    if (server === undefined) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = pathOf(req.url as string);
    const secret = path === SENTRY_PATH ? this.opts.sentrySecret : undefined;
    const sentry = secret !== undefined;
    if ((sentry ? this.sentryInflight : this.inflight) >= (sentry ? MAX_SENTRY_IN_FLIGHT : MAX_IN_FLIGHT)) {
      return reply(res, 503, { error: "busy" }, { "retry-after": "5", connection: "close" });
    }
    if (sentry) this.sentryInflight += 1;
    else this.inflight += 1;
    try {
      await this.route(req, res, path, secret);
    } finally {
      if (sentry) this.sentryInflight -= 1;
      else this.inflight -= 1;
    }
  }

  private async route(req: IncomingMessage, res: ServerResponse, path: string | undefined, secret: string | undefined): Promise<void> {
    if (secret === undefined && (path === undefined || !WEBHOOK_PATHS.includes(path))) return reply(res, 404, { error: "not_found" });
    if (req.method !== "POST") return reply(res, 405, { error: "method_not_allowed" }, { allow: "POST" });
    // Sentry cannot send a header of our choosing, so it signs the body instead, checked once read.
    if (secret === undefined && !bearerMatches(req.headers.authorization, this.opts.token)) {
      return reply(res, 401, { error: "unauthorized" }, { "www-authenticate": "Bearer", connection: "close" });
    }
    const type = (req.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
    if (type !== "application/json") return reply(res, 415, { error: "content type must be application/json" });
    const body = await readBody(req, secret === undefined ? MAX_BODY_BYTES : MAX_SENTRY_BODY_BYTES);
    if (body === undefined) return reply(res, 413, { error: "too_large" }, { connection: "close" });
    if (secret !== undefined) return this.sentry(req, res, body, secret);
    const hook = WebhookSchema.safeParse(parseBody(body));
    // The parser's own words would quote the body: the answer names no field and no value.
    if (!hook.success) return reply(res, 400, { error: "malformed" });
    return this.relay(res, renderWebhook(hook.data, this.opts.minSeverity));
  }

  /**
   * A Sentry webhook: the signature over the raw bytes first, before anything parses them; then
   * only issue and metric alerts, each delivered once (a replayed body is acknowledged, not sent).
   */
  private async sentry(req: IncomingMessage, res: ServerResponse, body: Buffer, secret: string): Promise<void> {
    if (!sentrySignatureMatches(body, single(req.headers["sentry-hook-signature"]), secret)) {
      return reply(res, 401, { error: "unauthorized" }, { connection: "close" });
    }
    const resource = single(req.headers["sentry-hook-resource"]);
    // Installation, issue, comment and other webhooks the integration may also send: acknowledged.
    if (!isSentryResource(resource)) return reply(res, 200, { t: "alerts.ignored" });
    const alert = parseSentry(resource, parseBody(body));
    if (alert === undefined) return reply(res, 400, { error: "malformed" });
    const key = ReplayGuard.key(body);
    // A kept body is a duplicate too, even once the replay memory has let its key go.
    if (this.kept.some((k) => k.key === key) || !this.replay.claim(key)) return reply(res, 200, { t: "alerts.duplicate" });
    return this.relay(res, renderSentry(alert, this.opts.minSeverity), key);
  }

  /**
   * Tries each kept Sentry alert again, one pass at a time: delivered ones go, and one kept a day
   * goes with a log line (and its replay key, so Sentry may send it again).
   */
  retryKept(): Promise<void> {
    this.retrying ??= this.retryPass().finally(() => (this.retrying = undefined));
    return this.retrying;
  }

  private async retryPass(): Promise<void> {
    for (const k of [...this.kept]) {
      if (this.closing) return;
      if (this.now() >= k.until) {
        this.kept.splice(this.kept.indexOf(k), 1);
        this.replay.release(k.key);
        this.opts.io.log(`alerts: ${k.what} dropped: not delivered within a day`);
        continue;
      }
      const delivery = await this.opts.io.deliver(k.text).catch(() => undefined);
      if (delivery?.delivered === true) {
        this.kept.splice(this.kept.indexOf(k), 1);
        this.opts.io.log(`alerts: ${k.what} delivered on a later try`);
      }
    }
  }

  /**
   * Delivers a rendered alert. One the mesh did not take, or no one accepted, is answered 502 so
   * Alertmanager and Grafana try again; a Sentry one (`sentryKey`) is kept here instead, since
   * Sentry does not retry, and answered 202, unless the queue is full.
   */
  private async relay(res: ServerResponse, r: Rendered, sentryKey?: string): Promise<void> {
    if ("filtered" in r) return reply(res, 200, { t: "alerts.filtered", filtered: r.filtered });
    const out = refuseSecrets(r.text, r.what, [this.opts.token, this.opts.sentrySecret ?? ""], r.scan);
    if (out.refused.length > 0) this.opts.io.log(`alerts: ${r.what} withheld: its text looks like it carries a credential (${out.refused.join(", ")})`);
    let delivery: Delivery;
    try {
      delivery = await this.opts.io.deliver(out.text);
    } catch (err) {
      this.opts.io.log(`alerts: ${r.what} not delivered: ${message(err)}`);
      return this.undelivered(res, r.what, out.text, sentryKey, []);
    }
    if (!delivery.delivered) {
      this.opts.io.log(`alerts: ${r.what} reached no recipient (${delivery.results.map((x) => `${x.to} ${x.status}`).join(", ") || "no members"})`);
      return this.undelivered(res, r.what, out.text, sentryKey, delivery.results);
    }
    return reply(res, 200, { t: "alerts.sent", delivered: true, results: delivery.results });
  }

  private undelivered(res: ServerResponse, what: string, text: string, sentryKey: string | undefined, results: Delivery["results"]): void {
    if (sentryKey !== undefined && this.kept.length < SENTRY_QUEUE_MAX) {
      this.kept.push({ text, what, key: sentryKey, until: this.now() + SENTRY_RETRY_FOR_MS });
      this.opts.io.log(`alerts: ${what} kept, to be tried again`);
      return reply(res, 202, { t: "alerts.kept", results });
    }
    // Given back, so the same body may be sent again; Sentry itself will not.
    if (sentryKey !== undefined) this.replay.release(sentryKey);
    return reply(res, 502, { error: "not_delivered", results });
  }

}
