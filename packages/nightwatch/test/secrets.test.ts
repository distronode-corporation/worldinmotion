// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { EnvSource, fingerprint, GsmSource, gsmFailure, KeychainSource, resolveSecret, SecretMissing, SourceFailure, type RunProgram } from "../src/secrets.ts";
import { KEY_SECRET } from "./helpers.ts";

describe("fingerprint", () => {
  it("shows the length and an HMAC prefix under the install's salt, never the value", () => {
    const salt = Buffer.alloc(32, 1);
    const fp = fingerprint(KEY_SECRET, salt);
    expect(fp).toMatch(/^len=\d+ hmac=[0-9a-f]{8}$/);
    expect(fp).not.toContain(KEY_SECRET);
    expect(fingerprint("abc", salt)).toBe(`len=3 hmac=${createHmac("sha256", salt).update("abc").digest("hex").slice(0, 8)}`);
    // Another install's salt gives another fingerprint; the unsalted sha256 prefix is never shown.
    expect(fingerprint("abc", Buffer.alloc(32, 2))).not.toBe(fingerprint("abc", salt));
    expect(fingerprint("abc", salt)).not.toContain("ba7816bf");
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

  it("a secret Secret Manager does not have, or an empty value, is a miss", async () => {
    // gcloud's own words for a missing secret (579.0.0), the project number and account elided.
    const notFound = "ERROR: (gcloud.secrets.versions.access) NOT_FOUND: Secret [projects/1/secrets/X] not found or has no versions.";
    const answers = [
      { code: 1, stdout: "", stderr: notFound },
      { code: 0, stdout: "  \n", stderr: "" },
    ];
    const s = new GsmSource("my-project", () => Promise.resolve(answers.shift()!));
    expect(await s.get("X")).toBeUndefined();
    expect(await s.get("X")).toBeUndefined();
  });

  it("a read that failed is a failure that says why, never a miss", async () => {
    const answers: Array<Awaited<ReturnType<RunProgram>> | Error> = [
      Object.assign(new Error("spawn gcloud ENOENT"), { code: "ENOENT" }),
      Object.assign(new Error("spawn gcloud EACCES"), { code: "EACCES" }),
      new Error("no code"),
      { code: null, stdout: "partial", stderr: "" },
      { code: 1, stdout: "", stderr: "ERROR: (gcloud.secrets.versions.access) You do not currently have an active account selected.\nPlease run:\n\n  $ gcloud auth login" },
      { code: 1, stdout: "", stderr: "ERROR: (gcloud.secrets.versions.access) There was a problem refreshing your current auth tokens: ('invalid_grant: Bad Request')" },
    ];
    const run: RunProgram = () => {
      const a = answers.shift()!;
      return a instanceof Error ? Promise.reject(a) : Promise.resolve(a);
    };
    const s = new GsmSource("my-project", run);
    const why = async (): Promise<string> => {
      const got = await s.get("X");
      expect(got).toBeInstanceOf(SourceFailure);
      return (got as SourceFailure).why;
    };
    expect(await why()).toBe('gcloud is not on PATH (give its absolute path as "gcloud" in this gsm source)');
    expect(await why()).toBe("gcloud could not be started (EACCES)");
    expect(await why()).toBe("gcloud could not be started (unknown error)");
    expect(await why()).toBe("gcloud was stopped after 45 s with no answer");
    expect(await why()).toBe("gcloud has no login or application default credentials (run gcloud auth login)");
    expect(await why()).toBe("the gcloud login has expired or needs reauthentication (run gcloud auth login)");
  });

  it("runs gcloud by the absolute path the config gives, and says when it is not there", async () => {
    const cmds: string[] = [];
    const answers: Array<Awaited<ReturnType<RunProgram>> | Error> = [
      { code: 0, stdout: "value\n", stderr: "" },
      Object.assign(new Error("spawn /opt/homebrew/bin/gcloud ENOENT"), { code: "ENOENT" }),
    ];
    const run: RunProgram = (cmd) => {
      cmds.push(cmd);
      const a = answers.shift()!;
      return a instanceof Error ? Promise.reject(a) : Promise.resolve(a);
    };
    const s = new GsmSource("my-project", run, "/opt/homebrew/bin/gcloud");
    expect(s.label).toBe("gsm project my-project");
    expect(await s.get("X")).toBe("value");
    expect(await s.get("X")).toEqual(new SourceFailure("/opt/homebrew/bin/gcloud does not exist"));
    expect(cmds).toEqual(["/opt/homebrew/bin/gcloud", "/opt/homebrew/bin/gcloud"]);
  });
});

describe("gsmFailure", () => {
  it("sorts gcloud's exit and stderr into a miss or one failure", () => {
    const why = (code: number | null, stderr: string): string | undefined => gsmFailure(code, stderr)?.why;
    expect(why(1, "ERROR: NOT_FOUND: Secret [projects/1/secrets/X] not found or has no versions.")).toBeUndefined();
    expect(why(1, "ERROR: PERMISSION_DENIED: Permission 'secretmanager.versions.access' denied")).toBe("permission denied: the account gcloud uses cannot read this secret");
    expect(why(1, "ERROR: FAILED_PRECONDITION: Secret Version [x] is in DISABLED state.")).toBe("the latest version is disabled or destroyed");
    const expired = "the gcloud login has expired or needs reauthentication (run gcloud auth login)";
    expect(why(1, "There was a problem refreshing auth tokens for account a: x")).toBe(expired);
    expect(why(1, "There was a problem reauthenticating while refreshing your current auth tokens: x")).toBe(expired);
    expect(why(1, "Reauthentication failed. cannot prompt during non-interactive execution.")).toBe(expired);
    expect(why(1, "invalid_grant: Token has been expired or revoked.")).toBe(expired);
    const none = "gcloud has no login or application default credentials (run gcloud auth login)";
    expect(why(1, "Your default credentials were not found.")).toBe(none);
    expect(why(1, "Could not find default credentials.")).toBe(none);
    expect(why(2, "ERROR: (gcloud) Invalid choice: 'secrets'.")).toBe("gcloud exited 2");
    expect(why(null, "")).toBe("gcloud was stopped after 45 s with no answer");
  });
});

describe("KeychainSource", () => {
  it("on macOS runs /usr/bin/security with no shell and the exact arguments, and reads stdout", async () => {
    const calls: Array<[string, readonly string[], string | undefined, unknown]> = [];
    const run: RunProgram = (cmd, args, input, options) => {
      calls.push([cmd, args, input, options]);
      return Promise.resolve({ code: 0, stdout: "value\n", stderr: "" });
    };
    const s = new KeychainSource("wim-night-watch", run, "darwin");
    expect(s.label).toBe("keychain service wim-night-watch");
    expect(await s.get("ONCALL_PHONE")).toBe("value");
    expect(calls).toEqual([["/usr/bin/security", ["find-generic-password", "-s", "wim-night-watch", "-a", "ONCALL_PHONE", "-w"], "", { timeoutMs: 10_000 }]]);
  });

  it("holds nothing off macOS, and never runs a program there", async () => {
    let ran = 0;
    const run: RunProgram = () => {
      ran++;
      return Promise.resolve({ code: 0, stdout: "value", stderr: "" });
    };
    expect(await new KeychainSource("svc", run, "linux").get("X")).toBeUndefined();
    expect(await new KeychainSource("svc", run, "win32").get("X")).toBeUndefined();
    expect(ran).toBe(0);
  });

  it("defaults to this process's platform", async () => {
    const run: RunProgram = () => Promise.resolve({ code: 0, stdout: "value", stderr: "" });
    expect(await new KeychainSource("svc", run).get("X")).toBe(process.platform === "darwin" ? "value" : undefined);
  });

  it("a missing item, a locked keychain, an empty, killed or unrunnable security is a miss", async () => {
    const answers: Array<Awaited<ReturnType<RunProgram>> | Error> = [
      { code: 44, stdout: "", stderr: "The specified item could not be found in the keychain." },
      { code: 36, stdout: "", stderr: "User interaction is not allowed." },
      { code: 0, stdout: " \n", stderr: "" },
      { code: null, stdout: "partial", stderr: "" },
      Object.assign(new Error("spawn /usr/bin/security ENOENT"), { code: "ENOENT" }),
    ];
    const run: RunProgram = () => {
      const a = answers.shift()!;
      return a instanceof Error ? Promise.reject(a) : Promise.resolve(a);
    };
    const s = new KeychainSource("svc", run, "darwin");
    for (let i = 0; i < 5; i++) expect(await s.get("X")).toBeUndefined();
  });

  it("falls through to the next source, logging the miss by label only", async () => {
    const lines: string[] = [];
    const run: RunProgram = () => Promise.resolve({ code: 44, stdout: "", stderr: "" });
    const got = await resolveSecret("A", [new KeychainSource("svc", run, "darwin"), new EnvSource({ A: "v" })], (l) => lines.push(l));
    expect(got).toEqual({ value: "v", source: "env" });
    expect(lines).toEqual(["secret A: not in keychain service svc"]);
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
    const err = (await resolveSecret("X", [new EnvSource({}), new GsmSource("my-project", () => Promise.resolve({ code: 1, stdout: "", stderr: "NOT_FOUND" }))]).catch((e: unknown) => e)) as SecretMissing;
    expect(err).toBeInstanceOf(SecretMissing);
    expect(err.secret).toBe("X");
    expect(err.message).toBe("no source holds the secret X (tried: env, gsm project my-project)");
  });

  it("logs a source that could not be read apart from one that does not hold the name, and says why", async () => {
    const lines: string[] = [];
    const expired = new GsmSource("my-project", () => Promise.resolve({ code: 1, stdout: "", stderr: "There was a problem refreshing your current auth tokens: x" }));
    const got = await resolveSecret("X", [expired, new EnvSource({}), new EnvSource({ X: "v" })], (l) => lines.push(l));
    expect(got).toEqual({ value: "v", source: "env" });
    expect(lines).toEqual([
      "secret X: could not read gsm project my-project: the gcloud login has expired or needs reauthentication (run gcloud auth login)",
      "secret X: not in env",
    ]);
    const err = (await resolveSecret("X", [expired, new EnvSource({})]).catch((e: unknown) => e)) as SecretMissing;
    expect(err.message).toBe(
      "no source holds the secret X (tried: gsm project my-project (could not read: the gcloud login has expired or needs reauthentication (run gcloud auth login)), env)",
    );
  });
});
