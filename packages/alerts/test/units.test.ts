// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { bearerMatches, checkEnvName, MIN_SECRET_LENGTH, readSecret, redactor } from "../src/auth.ts";
import { DEFAULT_LISTEN, isLoopbackHost, parseListen, requireTlsBeyondLoopback } from "../src/listen.ts";
import { parseSeverity, passes, SEVERITIES, severityOf } from "../src/severity.ts";
import { compose, link, MAX_LISTED, MAX_MESSAGE_BYTES, oneLine, refuseSecrets, RELAYED_LINE, SHORT_MAX } from "../src/text.ts";
import { TOKEN } from "./helpers.ts";

describe("severity", () => {
  it("maps the common words to four levels, case and spaces ignored", () => {
    expect(severityOf("Critical ")).toBe("critical");
    expect(severityOf("page")).toBe("critical");
    expect(severityOf("fatal")).toBe("critical");
    expect(severityOf("high")).toBe("error");
    expect(severityOf("warn")).toBe("warning");
    expect(severityOf("debug")).toBe("info");
    expect(severityOf("sev-unknown")).toBeUndefined();
    expect(severityOf(undefined)).toBeUndefined();
    // Not an own property of the table: never a level.
    expect(severityOf("constructor")).toBeUndefined();
  });

  it("filters at or above the minimum, and lets a missing or unknown severity through", () => {
    expect(passes("warning", "warning")).toBe(true);
    expect(passes("info", "warning")).toBe(false);
    expect(passes("critical", "error")).toBe(true);
    expect(passes(undefined, "critical")).toBe(true);
    expect(passes("sev-unknown", "critical")).toBe(true);
  });

  it("parses --min-severity strictly", () => {
    for (const s of SEVERITIES) expect(parseSeverity(s)).toBe(s);
    expect(() => parseSeverity("Critical")).toThrow("--min-severity must be one of info, warning, error, critical");
    expect(() => parseSeverity("page")).toThrow("--min-severity");
  });
});

describe("text", () => {
  it("folds whitespace, makes hidden characters visible and cuts long values", () => {
    expect(oneLine("  a\n\tb  c ")).toBe("a b c");
    expect(oneLine("x‮y")).toBe("x<U+202E>y");
    const long = oneLine("é".repeat(SHORT_MAX + 50));
    expect(Array.from(long)).toHaveLength(SHORT_MAX);
    expect(long.endsWith("...")).toBe(true);
    expect(oneLine("abcdef", 5)).toBe("ab...");
    // A template is text: shown as written, never evaluated.
    expect(oneLine("{{ .CommonLabels.secret }} ${HOME} $(id)")).toBe("{{ .CommonLabels.secret }} ${HOME} $(id)");
  });

  it("keeps http and https links only", () => {
    expect(link("https://grafana.example/d/1")).toBe("https://grafana.example/d/1");
    expect(link("http://prom:9090/graph")).toBe("http://prom:9090/graph");
    expect(link("javascript:alert(1)")).toBeUndefined();
    expect(link("file:///etc/passwd")).toBeUndefined();
    expect(link("not a url")).toBeUndefined();
    expect(link("")).toBeUndefined();
    expect(link(undefined)).toBeUndefined();
    expect(link(null)).toBeUndefined();
    expect(link("https://user:pw@grafana.example/d/1")).toBeUndefined();
    expect(link("https://user@grafana.example/d/1")).toBeUndefined();
    expect(link("https://:pw@grafana.example/d/1")).toBeUndefined();
  });

  it("opens with RELAYED_LINE, lists at most MAX_LISTED blocks and counts the rest, including the sender's cut", () => {
    const blocks = Array.from({ length: MAX_LISTED + 3 }, (_, i) => [`- alert ${i}`]);
    const text = compose(["head"], blocks, 4);
    expect(text.split("\n")).toHaveLength(2 + MAX_LISTED + 1);
    expect(text.endsWith("...and 7 more (4 cut by the sender)")).toBe(true);
    expect(compose(["head"], [["- one"]])).toBe(`${RELAYED_LINE}\nhead\n- one`);
    expect(compose(["head"], [], 2)).toBe(`${RELAYED_LINE}\nhead\n...and 2 more (2 cut by the sender)`);
  });

  it("stays within MAX_MESSAGE_BYTES, first line and count line included", () => {
    const big = (i: number) => [`- ${i} ${"x".repeat(5000)}`];
    const text = compose(["head"], [big(1), big(2), big(3), big(4), big(5)]);
    expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(MAX_MESSAGE_BYTES);
    expect(text.endsWith("...and 2 more")).toBe(true);
    // Sized so the last block fits only without the count line after it: the count line wins.
    const head = [RELAYED_LINE, "h"].join("\n").length + 1;
    const exact = (n: number) => [`- ${"y".repeat(n)}`];
    const room = MAX_MESSAGE_BYTES - head - 1;
    const tight = compose(["h"], [exact(room - 3), exact(10)], 999);
    expect(new TextEncoder().encode(tight).length).toBeLessThanOrEqual(MAX_MESSAGE_BYTES);
    expect(tight.endsWith("...and 1001 more (999 cut by the sender)")).toBe(true);
    // With nothing after it, the same block fits whole.
    expect(compose(["h"], [exact(room - 3)]).split("\n")).toHaveLength(3);
  });

  it("withholds text that looks like a credential, naming the patterns only", () => {
    expect(refuseSecrets("all fine", "x")).toEqual({ text: "all fine", refused: [] });
    const key = `AKIA${"A".repeat(16)}`;
    const out = refuseSecrets(`leaked ${key} here`, "Alertmanager alert group [FIRING:1]");
    expect(out.refused).toEqual(["aws_access_key_id"]);
    expect(out.text).toBe(`${RELAYED_LINE}\nAlertmanager alert group [FIRING:1]: withheld by wim alerts, because its text looks like it carries a credential (aws_access_key_id). Check the alert at its source.`);
    expect(out.text).not.toContain(key);
  });

  it("checks the uncut source values too", () => {
    const token = `ghp_${"A".repeat(36)}`;
    expect(refuseSecrets(`summary: ${token.slice(0, 39)}...`, "x").refused).toEqual([]);
    expect(refuseSecrets(`summary: ${token.slice(0, 39)}...`, "x", [], [`${token} tail`]).refused).toEqual(["github_token"]);
    expect(refuseSecrets("fine", "x", [TOKEN], [`own ${TOKEN}`]).refused).toEqual(["wim_alerts_own_secret"]);
  });

  it("never puts an own secret in the notice, even one that is a word of the notice", () => {
    const odd = "wim_alerts_own_secret";
    const out = refuseSecrets(`echo ${odd}`, "x", [odd, ""]);
    expect(out.refused).toEqual(["wim_alerts_own_secret"]);
    expect(out.text).not.toContain(odd);
    expect(out.text).toContain("( [redacted] )");
  });

  it("withholds text holding the receiver's own secret, whatever its shape", () => {
    expect(refuseSecrets(`echo ${TOKEN}`, "x", [TOKEN]).refused).toEqual(["wim_alerts_own_secret"]);
    expect(refuseSecrets("fine", "x", [TOKEN, ""]).refused).toEqual([]);
  });
});

describe("listen", () => {
  it("parses host:port, bracketed IPv6 and localhost", () => {
    expect(parseListen(DEFAULT_LISTEN)).toEqual({ host: "127.0.0.1", port: 9095 });
    expect(parseListen("[::1]:0")).toEqual({ host: "::1", port: 0 });
    expect(parseListen("localhost:8080")).toEqual({ host: "localhost", port: 8080 });
    expect(parseListen("0.0.0.0:9095")).toEqual({ host: "0.0.0.0", port: 9095 });
  });

  it("refuses names, missing ports and out-of-range ports", () => {
    for (const bad of ["example.com:80", "127.0.0.1", "127.0.0.1:65536", "[zz]:1", "999.1.1.1:80", ":80", "::1:80", ""]) {
      expect(() => parseListen(bad), bad).toThrow("--listen must be host:port");
    }
  });

  it("requires TLS beyond loopback", () => {
    expect(() => requireTlsBeyondLoopback("127.0.0.1", false)).not.toThrow();
    expect(() => requireTlsBeyondLoopback("0.0.0.0", true)).not.toThrow();
    expect(() => requireTlsBeyondLoopback("0.0.0.0", false)).toThrow("refusing to listen on 0.0.0.0 without TLS");
  });

  it("knows loopback", () => {
    expect(isLoopbackHost("127.0.0.1")).toBe(true);
    expect(isLoopbackHost("127.9.9.9")).toBe(true);
    expect(isLoopbackHost("::1")).toBe(true);
    expect(isLoopbackHost("0:0:0:0:0:0:0:1")).toBe(true);
    expect(isLoopbackHost("::ffff:127.0.0.1")).toBe(true);
    expect(isLoopbackHost("::ffff:10.0.0.1")).toBe(false);
    expect(isLoopbackHost("::2")).toBe(false);
    expect(isLoopbackHost("example.com")).toBe(false);
    expect(isLoopbackHost("fe80::1%lo")).toBe(false);
    expect(isLoopbackHost("localhost")).toBe(true);
    expect(isLoopbackHost("0.0.0.0")).toBe(false);
    expect(isLoopbackHost("::")).toBe(false);
    expect(isLoopbackHost("10.0.0.1")).toBe(false);
  });
});

describe("auth", () => {
  it("matches the bearer token in constant time, and nothing else", () => {
    expect(bearerMatches(`Bearer ${TOKEN}`, TOKEN)).toBe(true);
    expect(bearerMatches(`bearer   ${TOKEN} `, TOKEN)).toBe(true);
    expect(bearerMatches(`Bearer ${TOKEN}x`, TOKEN)).toBe(false);
    expect(bearerMatches(`Basic ${TOKEN}`, TOKEN)).toBe(false);
    expect(bearerMatches(TOKEN, TOKEN)).toBe(false);
    expect(bearerMatches(`Bearer ${TOKEN} extra`, TOKEN)).toBe(false);
    expect(bearerMatches(undefined, TOKEN)).toBe(false);
    expect(bearerMatches("Bearer ", TOKEN)).toBe(false);
    // An empty presented token against a hash of the empty string still fails for a real token.
    expect(createHash("sha256").update("").digest("hex")).not.toBe(createHash("sha256").update(TOKEN).digest("hex"));
  });

  it("reads a secret from the environment, naming the variable and never the value", () => {
    expect(readSecret({ T: TOKEN }, "T")).toBe(TOKEN);
    expect(() => readSecret({}, "T")).toThrow("environment variable T is not set");
    expect(() => readSecret({ T: "" }, "T")).toThrow("environment variable T is not set");
    expect(() => readSecret({}, "__proto__")).toThrow("environment variable __proto__ is not set");
    expect(() => readSecret({}, "toString")).toThrow("environment variable toString is not set");
    expect(() => readSecret({ T: `${"a".repeat(16)} b` }, "T")).toThrow("environment variable T must hold printable ASCII only, with no spaces");
    expect(() => readSecret({ T: `${"a".repeat(16)}é` }, "T")).toThrow("printable ASCII only");
    const short = "s".repeat(MIN_SECRET_LENGTH - 1);
    let message = "";
    try {
      readSecret({ T: short }, "T");
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toBe(`environment variable T must hold at least ${MIN_SECRET_LENGTH} characters`);
    expect(message).not.toContain(short);
  });

  it("checks environment variable names", () => {
    expect(checkEnvName("WIM_ALERTS_TOKEN")).toBe("WIM_ALERTS_TOKEN");
    expect(() => checkEnvName("1BAD")).toThrow("1BAD is not an environment variable name");
    expect(() => checkEnvName("A-B")).toThrow("not an environment variable name");
  });

  it("redacts every occurrence of each secret", () => {
    expect(redactor([TOKEN])(`a ${TOKEN} b ${TOKEN}`)).toBe("a [redacted] b [redacted]");
    expect(redactor(["", TOKEN])("abc")).toBe("abc");
  });
});
