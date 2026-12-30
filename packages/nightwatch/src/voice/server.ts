// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { createServer, type Server } from "node:http";
import { WebSocketServer } from "ws";
import type { Relay } from "./relay.ts";

const max = 16_384;

/** Bind only to loopback behind a TLS reverse proxy with request logging disabled.
 * Bound the socket even if the caller never sends setup or the provider stops reading. */
export function voiceServer(relay: Relay, durationMs: number): Server & { disconnect: () => void } {
  const ws = new WebSocketServer({ noServer: true, maxPayload: max, perMessageDeflate: false });
  const server = createServer({ requestTimeout: 10_000 }, (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const signature = req.headers["x-twilio-signature"];
    if (req.method !== "POST" || req.url !== "/voice" || typeof signature !== "string" ||
      req.headers["content-type"]?.split(";")[0] !== "application/x-www-form-urlencoded") {
      res.writeHead(403).end();
      return;
    }
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      if (body.length <= max) body += chunk;
    });
    req.on("end", () => {
      try {
        const xml = body.length <= max && relay.webhook(signature, body);
        if (xml) {
          res.writeHead(200, { "Content-Type": "text/xml" }).end(xml);
          return;
        }
      } catch {
        // A failed reservation must never start a session or echo provider errors.
      }
      res.writeHead(403).end();
    });
  });
  server.on("upgrade", (req, socket, head) => {
    const signature = req.headers["x-twilio-signature"];
    const ticket = typeof signature === "string" && relay.claim(req.url!, signature);
    if (!ticket) {
      socket.destroy();
      return;
    }
    ws.handleUpgrade(req, socket, head, (client) => {
      const stop = (): void => client.terminate();
      const timeout = setTimeout(stop, durationMs);
      const connection = relay.connect(ticket, (m) => {
        client.send(JSON.stringify(m));
        if (m.type === "end") client.close();
      });
      client.on("message", (frame) => connection.receive(frame.toString()));
      client.once("error", stop);
      client.once("close", () => {
        clearTimeout(timeout);
        connection.close();
      });
    });
  });
  return Object.assign(server, { disconnect: () => { for (const client of ws.clients) client.terminate(); } });
}
