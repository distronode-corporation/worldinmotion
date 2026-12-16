// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";
import { REDACT_MIN, Redactor } from "../src/redact.ts";

describe("Redactor", () => {
  it("masks every value it was given, longest first, and leaves short ones alone", () => {
    const r = new Redactor();
    expect(r.apply("nothing yet")).toBe("nothing yet");
    r.add("https://ping.example/abc123");
    r.add("abc123");
    r.add("abc123");
    r.add("x".repeat(REDACT_MIN - 1));
    expect(r.apply("Failed to parse URL from https://ping.example/abc123 (abc123) xxxxx")).toBe("Failed to parse URL from [redacted] ([redacted]) xxxxx");
  });
});
