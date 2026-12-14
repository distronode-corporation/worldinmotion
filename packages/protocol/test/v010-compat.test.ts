// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// The idle notice frames and fields a relay added in 0.2.0 (SPEC section 8), parsed by today's
// schemas and by a copy of 0.1.10's (v010-frames.ts). A 0.1.x client ignores every relay frame
// that does not parse (packages/client/src/wire.ts, `receive`, unchanged since 0.1.0), so each new
// frame must either parse there, its new keys kept and ignored, or not parse at all: never turn a
// frame 0.1.x took into one it drops. The frames are the exact shapes relay-core sends
// (packages/relay-core/test/idle-notices.test.ts and messages.test.ts pin them).

import { describe, expect, it } from "vitest";
import { EXPIRED_IDS_MAX, parseClientFrame, parseRelayFrame, ulid } from "../src/index.ts";
import { mesh, T0 } from "./helpers.ts";
import * as v010 from "./v010-frames.ts";

const roster = mesh(["laptop"]).chain.at(-1)!;
const peer = { address: "writer@laptop", sid: ulid(), kind: "claude-code", status: "idle", since: T0, rooms: [] };
const marked = { ...peer, presence: true };

/** Frames a 0.2.0 relay sends that a 0.1.10 relay sent too, now with new keys. */
const widened: [string, Record<string, unknown>][] = [
  ["notice, idle", { t: "notice", kind: "idle", of: "reviewer@server", why: "idle" }],
  ["notice, ended", { t: "notice", kind: "idle", of: "reviewer@server", why: "ended" }],
  ["notice, offline", { t: "notice", kind: "idle", of: "reviewer@server", why: "offline" }],
  ["notice, a reason a later relay adds", { t: "notice", kind: "idle", of: "reviewer@server", why: "suspended" }],
  ["error, not_found", { t: "error", code: "not_found", message: "no such session", ref: "notify_idle", of: "x@laptop" }],
  ["error, limited", { t: "error", code: "limited", message: "too many idle notices armed", ref: "notify_idle", of: "root@admin" }],
  ["peer", { t: "peer", peer: marked }],
  ["peers", { t: "peers", peers: [marked, peer] }],
  ["ready", { t: "ready", sid: ulid(), name: "writer", cursor: 0, roster, more: false, peers: [marked] }],
];

describe("idle notice frames under 0.1.10's schemas and today's", () => {
  for (const [what, frame] of widened) {
    it(`a 0.1.x client takes the ${what} frame and keeps the new key as an unknown one`, () => {
      const text = JSON.stringify(frame);
      expect(v010.parseRelayFrame(text)).toEqual({ ok: true, value: frame });
      expect(parseRelayFrame(text)).toEqual({ ok: true, value: frame });
    });
  }

  it("a 0.1.x client ignores idle.armed, a type it does not know; today's client reads it", () => {
    const text = JSON.stringify({ t: "idle.armed", of: "reviewer@server", exp: T0 });
    expect(v010.parseRelayFrame(text)).toEqual({ ok: false, reason: "unknown_type" });
    expect(parseRelayFrame(text)).toEqual({ ok: true, value: { t: "idle.armed", of: "reviewer@server", exp: T0 } });
  });

  it("today's schemas still take each of those frames as a 0.1.x relay sends it, without the new keys", () => {
    const old = [
      { t: "notice", kind: "idle", of: "reviewer@server" },
      { t: "error", code: "not_found", message: "no such session", ref: "notify_idle" },
      { t: "peers", peers: [peer] },
      { t: "ready", sid: ulid(), name: "writer", cursor: 0, roster, more: false, peers: [peer] },
    ];
    for (const frame of old) {
      expect(v010.parseRelayFrame(JSON.stringify(frame)), frame.t).toEqual({ ok: true, value: frame });
      expect(parseRelayFrame(JSON.stringify(frame)), frame.t).toEqual({ ok: true, value: frame });
    }
  });

  it("adds no key to a client frame: a 0.1.x relay takes what a 0.2.0 client sends for idle notices and presence", () => {
    for (const frame of [{ t: "notify_idle", of: "reviewer@server" }, { t: "presence", status: "idle" }, { t: "presence", status: "busy" }, { t: "bye", ended: false }]) {
      const text = JSON.stringify(frame);
      expect(v010.parseClientFrame(text)).toEqual({ ok: true, value: frame });
      expect(parseClientFrame(text)).toEqual({ ok: true, value: frame });
    }
    // Both refuse a key they do not know in a client frame, so nothing new can slip in unnoticed.
    const extra = JSON.stringify({ t: "notify_idle", of: "reviewer@server", why: "idle" });
    expect(v010.parseClientFrame(extra)).toEqual({ ok: false, reason: "malformed" });
    expect(parseClientFrame(extra)).toEqual({ ok: false, reason: "malformed" });
  });
});

describe("expiry notices (SPEC section 7) under 0.1.10's schemas and today's", () => {
  const ids = [ulid(), ulid()];
  const sender = { t: "notice", kind: "expired", role: "sender", to: "reviewer@server", ids, count: 3, bytes: 900, first: T0, last: T0 + 1000 };
  const recipient = { t: "notice", kind: "expired", role: "recipient", from: "writer@laptop", count: 2, first: T0, last: T0 };
  const ci = { t: "notice", kind: "expired", role: "recipient", from: "ci", count: 1, first: T0, last: T0 };

  it("today's client reads each; a client that predates them drops the frame, as one that does not parse", () => {
    for (const frame of [sender, recipient, ci]) {
      const text = JSON.stringify(frame);
      expect(parseRelayFrame(text)).toEqual({ ok: true, value: frame });
      expect(v010.parseRelayFrame(text)).toEqual({ ok: false, reason: "malformed" });
    }
  });

  it(`refuses one that names no id, more than ${EXPIRED_IDS_MAX}, no count, a recipient's ids in place of a sender, or a sender that is not an address`, () => {
    const bad = [
      { ...sender, ids: [] },
      { ...sender, ids: Array.from({ length: EXPIRED_IDS_MAX + 1 }, () => ulid()) },
      { ...sender, ids: ["x"] },
      { ...sender, count: 0 },
      { ...sender, bytes: -1 },
      { ...sender, to: "ci" },
      { ...recipient, from: "*" },
      { ...recipient, first: -1 },
      { ...recipient, role: "witness" },
      // Impossible metadata: more ids than items, a span that runs backwards, a time no Date holds.
      { ...sender, count: 1 },
      { ...sender, first: T0 + 2000 },
      { ...recipient, first: T0 + 1 },
      { ...recipient, last: 8_640_000_000_000_001 },
      { t: "notice", kind: "expired", role: "sender", to: "reviewer@server", count: 1, first: T0, last: T0 },
    ];
    for (const frame of bad) expect(parseRelayFrame(JSON.stringify(frame)), JSON.stringify(frame)).toEqual({ ok: false, reason: "malformed" });
  });
});
