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

/** `localhost`, `127.0.0.0/8` and `::1`. */
export function isLoopbackHost(host: string): boolean {
  if (host === "localhost" || host === "::1") return true;
  return isIP(host) === 4 && host.startsWith("127.");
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
