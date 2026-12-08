// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { readFile } from "node:fs/promises";
import { createSecureContext } from "node:tls";
import { readSecret, redactor } from "./auth.ts";
import type { Listen } from "./listen.ts";
import { AlertsServer, type AlertsIO } from "./server.ts";
import type { Severity } from "./severity.ts";

/** What `wim alerts serve` was told, already checked. */
export interface AlertsConfig {
  listen: Listen;
  minSeverity: Severity;
  /** The environment variable holding the bearer token. */
  tokenEnv: string;
  /** PEM files, for a listener beyond loopback. */
  tls?: { certPath: string; keyPath: string };
  /** The environment variable holding the Sentry integration's client secret; turns on `/sentry`. */
  sentrySecretEnv?: string;
}

/**
 * Reads the PEM files and parses them as a pair, so a missing file, a bad PEM or a key that does
 * not match its certificate stops startup before anything connects.
 */
export async function readTls(paths: { certPath: string; keyPath: string }): Promise<{ cert: Buffer; key: Buffer }> {
  const cert = await readFile(paths.certPath);
  const key = await readFile(paths.keyPath);
  createSecureContext({ cert, key });
  return { cert, key };
}

export interface RunningAlerts {
  url: string;
  close(): Promise<void>;
}

/**
 * Reads the token (and the Sentry secret), then starts the receiver. Every log line passes through
 * a redactor for both, so not even an error that quotes a request can print them.
 */
export async function startAlerts(config: AlertsConfig, io: AlertsIO, env: Record<string, string | undefined>): Promise<RunningAlerts> {
  // One variable for both would make the Sentry secret readable by anyone who can read the token.
  if (config.sentrySecretEnv === config.tokenEnv) throw new Error("--sentry-secret-env must name another variable than --token-env");
  const token = readSecret(env, config.tokenEnv);
  const sentrySecret = config.sentrySecretEnv === undefined ? undefined : readSecret(env, config.sentrySecretEnv);
  const redact = redactor(sentrySecret === undefined ? [token] : [token, sentrySecret]);
  const tls = config.tls === undefined ? undefined : await readTls(config.tls);
  const server = new AlertsServer({
    io: { deliver: (text) => io.deliver(text), log: (line) => io.log(redact(line)) },
    token,
    host: config.listen.host,
    port: config.listen.port,
    minSeverity: config.minSeverity,
    ...(tls === undefined ? {} : { tls }),
    ...(sentrySecret === undefined ? {} : { sentrySecret }),
  });
  const { url } = await server.start();
  return { url, close: () => server.close() };
}
