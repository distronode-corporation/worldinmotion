// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// The `read` receipt status and the `features` a relay lists in `ready` (SPEC sections 7 and 8),
// parsed by today's schemas and by a copy of 0.1.10's (v010-frames.ts). An older client drops a
// relay frame that does not parse (packages/client/src/wire.ts, `receive`), so a `read` receipt
// forwarded to it is ignored. An older relay refuses a client frame with a status it does not
// know as malformed, which is why a client sends `read` only to a relay that lists it.

import { describe, expect, it } from "vitest";
import { parseClientFrame, parseRelayFrame, RELAY_FEATURES, ulid } from "../src/index.ts";
import { mesh } from "./helpers.ts";
import * as v010 from "./v010-frames.ts";

const roster = mesh(["laptop"]).chain.at(-1)!;
const read = { t: "receipt", id: ulid(), to: "reviewer@laptop", status: "read" };

describe("read receipts", () => {
  it("are a receipt status in both directions", () => {
    expect(parseClientFrame(JSON.stringify(read))).toEqual({ ok: true, value: read });
    expect(parseRelayFrame(JSON.stringify(read))).toEqual({ ok: true, value: read });
  });

  it("an older client drops a forwarded read receipt as a frame that does not parse, and takes the others as before", () => {
    expect(v010.parseRelayFrame(JSON.stringify(read))).toEqual({ ok: false, reason: "malformed" });
    const delivered = { ...read, status: "delivered" };
    expect(v010.parseRelayFrame(JSON.stringify(delivered))).toEqual({ ok: true, value: delivered });
  });

  it("an older relay refuses one as malformed, so it is sent only to a relay that lists the feature", () => {
    expect(v010.parseClientFrame(JSON.stringify(read))).toEqual({ ok: false, reason: "malformed" });
    expect(RELAY_FEATURES).toEqual(["read", "blobSize"]);
  });

  it("ready lists the relay's features; an older client keeps the key as an unknown one", () => {
    const ready = { t: "ready", sid: ulid(), name: "writer", cursor: 0, roster, more: false, peers: [], features: ["read"] };
    expect(parseRelayFrame(JSON.stringify(ready))).toEqual({ ok: true, value: ready });
    expect(v010.parseRelayFrame(JSON.stringify(ready))).toEqual({ ok: true, value: ready });
    // A feature this client does not know is kept, and a list that is not one is refused.
    const later = { ...ready, features: ["read", "something-later"] };
    expect(parseRelayFrame(JSON.stringify(later))).toEqual({ ok: true, value: later });
    expect(parseRelayFrame(JSON.stringify({ ...ready, features: "read" })).ok).toBe(false);
    expect(parseRelayFrame(JSON.stringify({ ...ready, features: [""] })).ok).toBe(false);
  });
});
