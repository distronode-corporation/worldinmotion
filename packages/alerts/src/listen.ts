// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { isIP } from "node:net";

/** Where `wim alerts serve` listens unless `--listen` says otherwise. */
export const DEFAULT_LISTEN = "127.0.0.1:9095";

export interface Listen {
  host: string;
  port: number;
}

/** `localhost`, `127.0.0.0/8` and `::1`, in any spelling (`0:0:0:0:0:0:0:1`, `::ffff:127.0.0.1`). */
export function isLoopbackHost(host: string): boolean {
  if (host === "localhost") return true;
  if (isIP(host) === 4) return host.startsWith("127.");
  if (isIP(host) !== 6) return false;
  // The URL parser writes an IPv6 address in its one canonical form. It refuses a scope id
  // (`fe80::1%lo`), which is never loopback.
  let canonical: string;
  try {
    canonical = new URL(`http://[${host}]/`).hostname.slice(1, -1);
  } catch {
    return false;
  }
  return canonical === "::1" || /^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(canonical);
}

/** Parses `host:port` or `[ipv6]:port`; the host is an IP address or `localhost`. */
export function parseListen(text: string): Listen {
  const m = /^(?:\[([0-9a-fA-F:.]+)\]|([0-9.]+|localhost)):(\d{1,5})$/.exec(text);
  const host = m?.[1] ?? m?.[2];
  const port = Number(m?.[3]);
  if (host === undefined || (host !== "localhost" && isIP(host) === 0) || port > 65_535) {
    throw new Error(`--listen must be host:port, with an IP address or localhost (got ${JSON.stringify(text)})`);
  }
  return { host, port };
}

/**
 * Refuses a listener beyond loopback without TLS: the bearer token would cross the network in the
 * clear. Checked by the CLI before anything connects, and by the server itself.
 */
export function requireTlsBeyondLoopback(host: string, tls: boolean): void {
  if (!isLoopbackHost(host) && !tls) {
    throw new Error(`refusing to listen on ${host} without TLS: the bearer token would cross the network in the clear (use --tls-cert and --tls-key, or a TLS proxy in front of a loopback listener)`);
  }
}
