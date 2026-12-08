// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { createHash, timingSafeEqual } from "node:crypto";

/** A bearer token or secret shorter than this is refused at startup. */
export const MIN_SECRET_LENGTH = 16;

/** An environment variable name: the value itself never goes on a command line. */
export function checkEnvName(name: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`${name} is not an environment variable name`);
  return name;
}

/**
 * Reads a token or secret from the environment variable `name`. Errors name the variable, never
 * the value, so nothing secret reaches a terminal or a log.
 */
export function readSecret(env: Record<string, string | undefined>, name: string): string {
  // Own properties only: `__proto__` is a valid name, and must not read Object.prototype.
  const value = Object.hasOwn(env, name) ? env[name] : undefined;
  if (value === undefined || value === "") throw new Error(`environment variable ${name} is not set`);
  if (value.length < MIN_SECRET_LENGTH) throw new Error(`environment variable ${name} must hold at least ${MIN_SECRET_LENGTH} characters`);
  // What an Authorization header can carry as one token: a space would make every request a 401.
  if (!/^[\x21-\x7e]+$/.test(value)) throw new Error(`environment variable ${name} must hold printable ASCII only, with no spaces`);
  return value;
}

/**
 * Checks an `Authorization` header against the bearer token in constant time. Both sides are
 * hashed first, so neither the comparison nor a length check leaks the token's length.
 */
export function bearerMatches(header: string | undefined, token: string): boolean {
  const match = /^Bearer[ ]+(\S+)[ ]*$/i.exec(header ?? "");
  const presented = match?.[1] ?? "";
  const a = createHash("sha256").update(presented).digest();
  const b = createHash("sha256").update(token).digest();
  return timingSafeEqual(a, b);
}

/** Replaces every occurrence of each secret, so none can reach a log line. */
export function redactor(secrets: readonly string[]): (text: string) => string {
  // An empty string would split every character apart.
  const live = secrets.filter((s) => s !== "");
  return (text) => live.reduce((t, s) => t.split(s).join("[redacted]"), text);
}
