// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";
import { EnvSource, fingerprint, GsmSource, resolveSecret, SecretMissing, type RunProgram } from "../src/secrets.ts";
import { KEY_SECRET } from "./helpers.ts";

describe("fingerprint", () => {
  it("shows the length and a sha256 prefix, never the value", () => {
    const fp = fingerprint(KEY_SECRET);
    expect(fp).toMatch(/^len=\d+ sha256=[0-9a-f]{8}$/);
    expect(fp).not.toContain(KEY_SECRET);
    expect(fingerprint("abc")).toBe("len=3 sha256=ba7816bf");
  });
});

describe("EnvSource", () => {
  it("reads the variable of the same name, trimmed, and treats blank as absent", async () => {
    const env = { A: " v1 ", B: "  ", P_A: "v2" };
    const s = new EnvSource(env);
    expect(s.label).toBe("env");
    expect(await s.get("A")).toBe("v1");
    expect(await s.get("B")).toBeUndefined();
    expect(await s.get("C")).toBeUndefined();
    expect(await s.get("__proto__")).toBeUndefined();
    const p = new EnvSource(env, "P_");
    expect(p.label).toBe("env P_*");
    expect(await p.get("A")).toBe("v2");
  });
});

describe("GsmSource", () => {
  it("runs gcloud with no shell and the exact arguments, and reads stdout", async () => {
    const calls: Array<[string, readonly string[], string | undefined, unknown]> = [];
    const run: RunProgram = (cmd, args, input, options) => {
      calls.push([cmd, args, input, options]);
      return Promise.resolve({ code: 0, stdout: "value\n", stderr: "" });
    };
    const s = new GsmSource("my-project", run);
    expect(s.label).toBe("gsm project my-project");
    expect(await s.get("ONCALL_PHONE")).toBe("value");
    expect(calls).toEqual([["gcloud", ["secrets", "versions", "access", "latest", "--secret=ONCALL_PHONE", "--project=my-project"], "", { timeoutMs: 45_000 }]]);
  });

  it("a failed, empty, killed or unrunnable gcloud is a miss", async () => {
    const answers: Array<Awaited<ReturnType<RunProgram>> | Error> = [
      { code: 1, stdout: "", stderr: "NOT_FOUND" },
      { code: 0, stdout: "  \n", stderr: "" },
      { code: null, stdout: "partial", stderr: "" },
      Object.assign(new Error("spawn gcloud ENOENT"), { code: "ENOENT" }),
    ];
    const run: RunProgram = () => {
      const a = answers.shift()!;
      return a instanceof Error ? Promise.reject(a) : Promise.resolve(a);
    };
    const s = new GsmSource("my-project", run);
    for (let i = 0; i < 4; i++) expect(await s.get("X")).toBeUndefined();
  });
});

describe("resolveSecret", () => {
  it("takes the first source that holds the name, logging each miss", async () => {
    const lines: string[] = [];
    const got = await resolveSecret("X", [new EnvSource({}), new EnvSource({ P_X: "v" }, "P_")], (l) => lines.push(l));
    expect(got).toEqual({ value: "v", source: "env P_*" });
    expect(lines).toEqual(["secret X: not in env"]);
    expect(await resolveSecret("X", [new EnvSource({ X: "w" })])).toEqual({ value: "w", source: "env" });
  });

  it("names the secret and every source it tried when none holds it", async () => {
    const err = (await resolveSecret("X", [new EnvSource({}), new GsmSource("my-project", () => Promise.resolve({ code: 1, stdout: "", stderr: "" }))]).catch((e: unknown) => e)) as SecretMissing;
    expect(err).toBeInstanceOf(SecretMissing);
    expect(err.secret).toBe("X");
    expect(err.message).toBe("no source holds the secret X (tried: env, gsm project my-project)");
  });
});
