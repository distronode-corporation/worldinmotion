// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const packages = join(import.meta.dirname, "..", "packages");
/** A pattern written out in the source, with its flags. */
const LITERAL = /(?<![\w)\]/*])\/((?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[*])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])*)\/([a-z]*)/g;

/**
 * V8 14.6 (Node 26.15.1) can miss a match of a pattern with the `u` flag that is tied to the end and not
 * to the start, when it is of limited length and has a `[...]` class. `\p{..}` without brackets, `^`, an
 * unlimited repeat, or one of the flags `g`, `m` and `v` avoid it.
 */
const missed = (pattern: string, flags: string): boolean =>
  flags.includes("u") && !/[gmv]/.test(flags) && !pattern.startsWith("^") && /(?<!\\)\$$/.test(pattern) && /(?<!\\)\[/.test(pattern) && !/[+*]|\{\d+,\}/.test(pattern.replace(/\\.|\[(?:\\.|[^\]\\])*\]/g, "x"));

describe("patterns that Node 26 matches wrongly", () => {
  it("are found by this test", () => {
    for (const p of ["\\p{Extended_Pictographic}[\\u{1F3FB}-\\u{1F3FF}\\uFE0F]?$", "[a-z]a$", "[+*]{2}$"]) expect(missed(p, "u"), p).toBe(true);
    for (const p of ["^[a-z]$", "[a-z]+$", "\\p{L}$", "[a-z]{2,}$", "[a-z]\\$"]) expect(missed(p, "u"), p).toBe(false);
    for (const flags of ["", "gu", "mu", "v"]) expect(missed("[a-z]$", flags), flags).toBe(false);
  });

  it("are in no package", () => {
    const found: string[] = [];
    for (const name of readdirSync(packages)) {
      for (const file of readdirSync(join(packages, name, "src"), { recursive: true, encoding: "utf8" })) {
        if (!/\.[cm]?tsx?$/.test(file)) continue;
        for (const [all, pattern, flags] of readFileSync(join(packages, name, "src", file), "utf8").matchAll(LITERAL)) if (missed(pattern!, flags!)) found.push(`${name}/src/${file}: ${all}`);
      }
    }
    expect(found).toEqual([]);
  });
});
