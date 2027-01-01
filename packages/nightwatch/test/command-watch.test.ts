// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { selfSignedCert } from "@worldinmotion/relay-node";
import { describe, expect, it } from "vitest";
import { HEARTBEAT_TOKEN_MISSING, nightWatch, type NightWatchDeps, type NightWatchFlags } from "../src/command.ts";
import { readControls, SNOOZES_MAX, writeSnoozes } from "../src/controls.ts";
import type { Arrivals } from "../src/checkin.ts";
import { enable, readCapability } from "../src/local.ts";
import type { RunProgram } from "../src/secrets.ts";
import { emptyState, readState, writeDecision, writeState, type Incident } from "../src/state.ts";
import { systemdWord } from "../src/units.ts";
import { ACCOUNT, baseConfig, Clock, FAKE_TO, FakeProvider, KEY_SECRET, KEY_SID, scratch, type Step } from "./helpers.ts";

const SECRETS = { ONCALL_PHONE: FAKE_TO, TWILIO_ACCOUNT_SID: ACCOUNT, TWILIO_API_KEY_SID: KEY_SID, TWILIO_API_KEY_SECRET: KEY_SECRET, PROM_TOKEN: "t".repeat(20), AM_TOKEN: "a".repeat(20) };
const F: NightWatchFlags = { dryRun: false };
const NO_GCLOUD: RunProgram = () => Promise.reject(Object.assign(new Error("spawn gcloud ENOENT"), { code: "ENOENT" }));
const PROM = "https://prom.example/api/v1/alerts";

function setup(o: { config?: Record<string, unknown>; scenarios?: Step[][]; env?: Record<string, string>; person?: boolean; local?: NightWatchDeps["local"] | null; minimal?: boolean; firing?: unknown[]; fetch?: typeof fetch } = {}) {
  const dir = scratch();
  const stateDir = join(dir, "state");
  const sessionDir = join(dir, "mesh", "night-watch", "oncall");
  // Mode 600 whatever the umask: a config group or others can write is refused.
  writeFileSync(join(dir, "nw.json"), JSON.stringify({ ...baseConfig(), stateDir, ...o.config }), { mode: 0o600 });
  const clock = new Clock();
  const provider = new FakeProvider(o.scenarios ?? [], [], clock);
  const out: string[] = [];
  const err: string[] = [];
  const fetched: string[] = [];
  const fetchFn = (async (url: string | URL | Request) => {
    fetched.push(String(url));
    return new Response(JSON.stringify({ status: "success", data: { alerts: o.firing ?? [] } }));
  }) as typeof fetch;
  const deps: NightWatchDeps = {
    env: o.env ?? SECRETS,
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    fetch: o.fetch ?? fetchFn,
    now: clock.now,
    steady: clock.steady,
    sleep: clock.sleep,
    run: NO_GCLOUD,
    readFile: (p) => readFile(join(dir, p), "utf8"),
    provider: () => provider,
    ...(o.minimal === true
      ? {}
      : {
          absolute: (p: string) => join(dir, p),
          notPerson: () => (o.person === false ? "an agent's variables are set" : undefined),
          home: dir,
          pid: 4242,
          alive: () => true,
          wimArgv: ["/usr/bin/node", "/opt/wim.mjs"],
        }),
    ...(o.local === null ? {} : { local: o.local ?? ((address: string) => Promise.resolve(address === "oncall@laptop" ? { dir: sessionDir, name: "oncall" } : { problem: "is not a session on this device (laptop)" })) }),
  };
  const said = () => out.map((l) => l.replace(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ night-watch: /, ""));
  return { dir, stateDir, sessionDir, clock, provider, out, err, said, deps, fetched };
}

/** A mesh id: 16 bytes of canonical base64url. */
const MESH = Buffer.alloc(16, 7).toString("base64url");
const promSource = { type: "prometheus", name: "prom", url: PROM, bearerSecret: "PROM_TOKEN" };
const rules = [{ match: ['severity="critical"'], class: "agent-confirm" }];

describe("run", () => {
  it("makes one pass with --once: secrets by fingerprint, the session told, a page when it does not answer", async () => {
    const s = setup({ config: { sources: [promSource], rules, session: { to: "oncall@laptop" } }, scenarios: [[{ status: "in-progress", answeredBy: "human", ack: true }]], firing: [{ state: "firing", labels: { alertname: "Api", severity: "critical" } }] });
    expect(await nightWatch(["run", "nw.json"], { ...F, once: true }, s.deps)).toBe(0);
    const said = s.said();
    expect(said).toContain("session oncall@laptop: alerts to confirm and scheduled prompts go there (receipt within 60s, else a call)");
    expect(said.some((l) => l.startsWith("secret PROM_TOKEN: from env (len=20"))).toBe(true);
    expect(said.join("\n")).not.toContain("t".repeat(20));
    // Not enabled: no receipt, so the alert pages (a text in the daytime).
    expect(said).toContain("the session did not take 1 alert(s) (receipt none); paging");
    expect(s.provider.sms).toHaveLength(1);
    expect(said.at(-1)).toBe("one pass done");
    expect(existsSync(join(s.stateDir, "run.lock"))).toBe(false);
    expect(JSON.parse(readFileSync(join(s.stateDir, "state.json"), "utf8")).heartbeat).toBe(s.clock.t);
  });

  it("logs pages instead of placing them with --dry-run, and needs no phone secret", async () => {
    const s = setup({ env: { PROM_TOKEN: "t".repeat(20) }, config: { sources: [promSource], rules }, firing: [{ state: "firing", labels: { alertname: "Api", severity: "critical" } }] });
    expect(await nightWatch(["run", "nw.json"], { dryRun: true, once: true }, s.deps)).toBe(0);
    expect(s.said()).toContain("dry run: pages are logged, never placed; no provider request is made");
    expect(s.said()).toContain('dry run: would page by sms: "Api."');
  });

  it("rehearses with --dry-run without touching what a real run uses: no drop, no health ping, no state, decisions left", async () => {
    const s = setup({
      env: { ...SECRETS, PING: "https://ping.example/x" },
      config: { sources: [promSource], rules, session: { to: "oncall@laptop" }, health: { pingUrlSecret: "PING" } },
      firing: [{ state: "firing", labels: { alertname: "Api", severity: "critical" } }],
    });
    expect(await nightWatch(["enable", "nw.json"], F, s.deps)).toBe(0);
    await writeDecision(s.stateDir, { v: 1, id: "0123456789", action: "ack", by: "agent", at: 1 });
    const decisions = readdirSync(join(s.stateDir, "decisions"));
    expect(decisions).toHaveLength(1);
    expect(await nightWatch(["run", "nw.json"], { dryRun: true, once: true }, s.deps)).toBe(0);
    expect(s.said()).toContain("dry run: no alert drop written to session oncall@laptop (1 alert(s)); taken as if it started a turn");
    expect(s.said()).toContain("dry run: the health ping is not sent");
    expect(existsSync(join(s.sessionDir, "in")) ? readdirSync(join(s.sessionDir, "in")) : []).toEqual([]);
    expect(s.fetched).not.toContain("https://ping.example/x");
    expect(existsSync(join(s.stateDir, "state.json"))).toBe(false);
    expect(readdirSync(join(s.stateDir, "decisions"))).toEqual(decisions);
  });

  it("exits 3 while another run holds the lock, and 2 for a missing secret (lock released)", async () => {
    const s = setup();
    const { mkdirSync } = await import("node:fs");
    mkdirSync(s.stateDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(s.stateDir, "run.lock"), "777\n");
    expect(await nightWatch(["run", "nw.json"], { ...F, once: true }, s.deps)).toBe(3);
    expect(s.err).toEqual([`wim night-watch: another run holds ${s.stateDir}/run.lock (pid 777)`]);
    const t = setup({ env: {} });
    expect(await nightWatch(["run", "nw.json"], { ...F, once: true }, t.deps)).toBe(2);
    expect(t.err[0]).toMatch(/^wim night-watch: no source holds the secret ONCALL_PHONE/);
    expect(existsSync(join(t.stateDir, "run.lock"))).toBe(false);
  });

  it("refuses a session that is not on this device, or with no mesh", async () => {
    const s = setup({ config: { session: { to: "oncall@desk" } } });
    expect(await nightWatch(["run", "nw.json"], { ...F, once: true }, s.deps)).toBe(2);
    expect(s.err).toEqual(["wim night-watch: session oncall@desk: is not a session on this device (laptop)"]);
    const t = setup({ config: { session: { to: "oncall@laptop" } }, local: null });
    expect(await nightWatch(["run", "nw.json"], { ...F, once: true }, t.deps)).toBe(2);
    expect(t.err).toEqual(["wim night-watch: session oncall@laptop: this wim cannot reach a mesh"]);
  });

  it("runs until interrupted, then saves and releases the lock (exit 130)", async () => {
    const s = setup();
    s.clock.interruptAt(2);
    expect(await nightWatch(["run", "nw.json"], F, s.deps)).toBe(130);
    expect(s.said().at(-1)).toBe("interrupted; exiting");
    expect(existsSync(join(s.stateDir, "run.lock"))).toBe(false);
  });

  it("reports a state file that does not parse, and listens on a webhook source, with TLS when configured", async () => {
    const made = selfSignedCert(["localhost", "127.0.0.1"], new Date());
    const s = setup({
      config: {
        sources: [
          { type: "alertmanager-webhook", name: "am", listen: "127.0.0.1:0", tokenSecret: "AM_TOKEN" },
          { type: "alertmanager-webhook", name: "am2", listen: "127.0.0.1:0", tokenSecret: "AM_TOKEN", tls: { certPath: "c.pem", keyPath: "k.pem" } },
        ],
      },
    });
    writeFileSync(join(s.dir, "c.pem"), made.cert);
    writeFileSync(join(s.dir, "k.pem"), made.key);
    const { mkdirSync } = await import("node:fs");
    mkdirSync(s.stateDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(s.stateDir, "state.json"), "{");
    expect(await nightWatch(["run", "nw.json"], { ...F, once: true }, s.deps)).toBe(0);
    const said = s.said();
    expect(said).toContain(`${join(s.stateDir, "state.json")} does not parse; starting from an empty state`);
    expect(said.some((l) => /^source am: listening at http:\/\/127\.0\.0\.1:\d+\/alertmanager$/.test(l))).toBe(true);
    expect(said.some((l) => /^source am2: listening at https:\/\/127\.0\.0\.1:\d+\/alertmanager$/.test(l))).toBe(true);
    // One secret read once, however many sources name it.
    expect(said.filter((l) => l.startsWith("secret AM_TOKEN:"))).toHaveLength(1);
  });

  it("refuses a webhook token shorter than 16 characters or not one header word, as wim alerts does", async () => {
    for (const token of ["a".repeat(15), `${"a".repeat(16)} b`, `${"a".repeat(16)}\u00e9`]) {
      const s = setup({ config: { sources: [{ type: "alertmanager-webhook", name: "am", listen: "127.0.0.1:0", tokenSecret: "AM_TOKEN" }] }, env: { ...SECRETS, AM_TOKEN: token } });
      expect(await nightWatch(["run", "nw.json"], { ...F, once: true }, s.deps)).toBe(2);
      expect(s.err).toEqual(["wim night-watch: source am: the secret AM_TOKEN must hold at least 16 printable ASCII characters, with no spaces"]);
    }
  });

  it("refuses TLS files it cannot read", async () => {
    const s = setup({ config: { sources: [{ type: "alertmanager-webhook", name: "am", listen: "127.0.0.1:0", tokenSecret: "AM_TOKEN", tls: { certPath: "none.pem", keyPath: "k.pem" } }] } });
    expect(await nightWatch(["run", "nw.json"], { ...F, once: true }, s.deps)).toBe(2);
    expect(s.err).toEqual(["wim night-watch: source am: cannot read its TLS files: ENOENT"]);
    const t = setup({ config: { sources: [{ type: "alertmanager-webhook", name: "am", listen: "127.0.0.1:0", tokenSecret: "AM_TOKEN", tls: { certPath: "c.pem", keyPath: "k.pem" } }] } });
    t.deps.readFile = (p) => (p === "nw.json" ? readFile(join(t.dir, p), "utf8") : Promise.reject(new Error("odd")));
    expect(await nightWatch(["run", "nw.json"], { ...F, once: true }, t.deps)).toBe(2);
    expect(t.err).toEqual(["wim night-watch: source am: cannot read its TLS files: odd"]);
  });

  it("builds the Twilio provider itself when none is given (no request unless it pages), and passes the signal on", async () => {
    const s = setup({ config: { sources: [{ type: "prometheus", name: "prom", url: PROM }] } });
    delete s.deps.provider;
    s.deps.signal = new AbortController().signal;
    expect(await nightWatch(["run", "nw.json"], { ...F, once: true }, s.deps)).toBe(0);
    // The only request was the poll: a source without a token sends none.
    expect(s.fetched).toEqual([PROM]);
  });

  it("resolves the heartbeat token at start and masks it", async () => {
    const token = "beat-token-value-123";
    const fetchFn = ((u: string | URL | Request) =>
      String(u) === "https://metrics.example/v1/metrics" ? Promise.reject(new TypeError(`refused with ${token}`)) : Promise.resolve(new Response(JSON.stringify({ status: "success", data: { alerts: [] } })))) as typeof fetch;
    const s = setup({ config: { heartbeat: { url: "https://metrics.example/v1/metrics", tokenSecret: "BEAT", instance: "host-a" } }, env: { ...SECRETS, BEAT: token }, fetch: fetchFn, scenarios: [] });
    expect(await nightWatch(["run", "nw.json"], { ...F, once: true }, s.deps)).toBe(0);
    expect(s.said().some((l) => l.startsWith("secret BEAT: from env (len=20"))).toBe(true);
    expect(s.said()).toContain("heartbeat failed: TypeError: refused with [redacted]");
    expect(s.out.join("\n")).not.toContain(token);
    // A token no source holds: one warning, and the run goes on without pushing.
    const m = setup({ config: { heartbeat: { url: "https://metrics.example/v1/metrics", tokenSecret: "BEAT", instance: "host-a" } }, scenarios: [] });
    expect(await nightWatch(["run", "nw.json"], { ...F, once: true }, m.deps)).toBe(0);
    expect(m.said().filter((l) => l.startsWith("warning:"))).toEqual([HEARTBEAT_TOKEN_MISSING]);
    expect(m.said()).toContain("secret BEAT: not in env");
    expect(m.fetched).not.toContain("https://metrics.example/v1/metrics");
    // A dry run never sends it, so it does not need the token either.
    const d = setup({ config: { heartbeat: { url: "https://metrics.example/v1/metrics", tokenSecret: "BEAT", instance: "host-a" } } });
    expect(await nightWatch(["run", "nw.json"], { ...F, once: true, dryRun: true }, d.deps)).toBe(0);
    expect(d.said()).toContain("dry run: the heartbeat is not sent");
  });

  it("never prints the health ping URL, even when an error quotes it", async () => {
    const url = "https://ping.example/secret-check-id";
    const fetchFn = ((u: string | URL | Request) => Promise.reject(new TypeError(`Failed to parse URL from ${String(u)}`))) as typeof fetch;
    const s = setup({ minimal: true, local: null, config: { health: { pingUrlSecret: "PING" } }, env: { ...SECRETS, PING: url }, fetch: fetchFn });
    expect(await nightWatch(["run", "nw.json"], { ...F, once: true }, s.deps)).toBe(0);
    expect(s.said()).toContain("health ping failed: Failed to parse URL from [redacted]");
    expect(s.out.join("\n")).not.toContain("secret-check-id");
  });

  it("resolves the health ping secret, and works with only the required dependencies", async () => {
    const s = setup({ minimal: true, local: null, config: { health: { pingUrlSecret: "PING" } }, env: { ...SECRETS, PING: "https://ping.example/x" } });
    expect(await nightWatch(["run", "nw.json"], { ...F, once: true }, s.deps)).toBe(0);
    expect(s.fetched).toEqual(["https://ping.example/x"]);
  });
});

describe("check", () => {
  it("validates and classifies sample alerts", async () => {
    const s = setup({ config: { sources: [promSource], rules: [{ match: ['alertname="A"'], class: "wake" }], session: { to: "oncall@laptop" } } });
    writeFileSync(join(s.dir, "samples.json"), JSON.stringify([{ labels: { alertname: "A" } }, { source: "prom", labels: { alertname: "B", severity: "x" }, value: 1, summary: "s" }, "junk", { labels: "no" }]));
    expect(await nightWatch(["check", "nw.json"], F, s.deps)).toBe(0);
    expect(s.out).toEqual(["config OK: 1 source(s), 1 rule(s), 0 schedule(s), session oncall@laptop"]);
    s.out.length = 0;
    expect(await nightWatch(["check", "nw.json"], { ...F, alerts: "samples.json" }, s.deps)).toBe(0);
    expect(s.out.slice(1)).toEqual(["0: sample/A -> wake (rule 0)", "1: prom/B -> ignore (no rule matches)", "2: sample/(no alertname) -> ignore (no rule matches)", "3: sample/(no alertname) -> ignore (no rule matches)"]);
  });

  it("refuses sample files it cannot read or that hold no list", async () => {
    const s = setup();
    expect(await nightWatch(["check", "nw.json"], { ...F, alerts: "none.json" }, s.deps)).toBe(2);
    expect(s.err.at(-1)).toBe("wim night-watch: cannot read the sample alerts none.json: ENOENT");
    writeFileSync(join(s.dir, "bad.json"), "{");
    expect(await nightWatch(["check", "nw.json"], { ...F, alerts: "bad.json" }, s.deps)).toBe(2);
    expect(s.err.at(-1)).toMatch(/^wim night-watch: cannot read the sample alerts bad.json: /);
    writeFileSync(join(s.dir, "obj.json"), "{}");
    expect(await nightWatch(["check", "nw.json"], { ...F, alerts: "obj.json" }, s.deps)).toBe(2);
    expect(s.err.at(-1)).toBe('wim night-watch: obj.json must hold a JSON list of {"source", "labels", "value", "summary"} objects');
  });
});

const incident = (over: Partial<Incident>): Incident => ({
  id: "0123456789",
  key: "k",
  class: "agent-confirm",
  name: "Api",
  severity: "critical",
  source: "prom",
  summary: "5xx",
  labels: {},
  firstSeen: 0,
  lastSeen: 0,
  firing: true,
  status: "waiting",
  ...over,
});

describe("status", () => {
  it("says a watcher never ran, then shows sources, open incidents and the last page", async () => {
    const s = setup({ config: { sources: [promSource, { ...promSource, name: "p2" }, { ...promSource, name: "p3" }, { ...promSource, name: "constructor" }] } });
    expect(await nightWatch(["status", "nw.json"], F, s.deps)).toBe(0);
    expect(s.out).toEqual(["watcher: never ran", "source prom: not read yet", "source p2: not read yet", "source p3: not read yet", "source constructor: not read yet", "incidents: 0 open; 0 on the morning list; 0 ignored"]);
    const state = {
      ...emptyState(),
      heartbeat: s.clock.t - 10_000,
      ignored: 3,
      sources: { prom: { failures: 0, firing: 2, lastOk: 1 }, p2: { failures: 2, firing: 0, lastError: "HTTP 503" } },
      incidents: {
        a: incident({ deadline: 600_000 }),
        b: incident({ id: "1111111111", key: "b", status: "listed", firing: false }),
        c: incident({ id: "2222222222", key: "c", status: "paging", firing: false, class: "wake", name: "WakeX" }),
      },
      lastPage: { at: 0, outcome: "acknowledged" },
    };
    await writeState(s.stateDir, state);
    s.out.length = 0;
    expect(await nightWatch(["status", "nw.json"], F, s.deps)).toBe(0);
    expect(s.out).toEqual([
      "watcher: last pass 10s ago",
      "source prom: ok, 2 firing",
      "source p2: 2 failure(s) in a row: HTTP 503",
      "source p3: not read yet",
      "source constructor: not read yet",
      "incidents: 2 open; 0 on the morning list; 3 ignored",
      "  0123456789 agent-confirm waiting until 1970-01-01T00:10:00.000Z prom/Api: 5xx",
      "  2222222222 wake paging prom/WakeX: 5xx",
      "last page: 1970-01-01T00:00:00.000Z acknowledged",
    ]);
    await writeState(s.stateDir, { ...state, heartbeat: s.clock.t - 200_000 });
    s.out.length = 0;
    await nightWatch(["status", "nw.json"], F, s.deps);
    expect(s.out[0]).toBe("watcher: last pass 200s ago (NOT RUNNING?)");
    s.out.length = 0;
    expect(await nightWatch(["status", "nw.json"], { ...F, json: true }, s.deps)).toBe(0);
    expect(JSON.parse(s.out[0]!).ignored).toBe(3);
  });

  it("reports a state file that does not parse", async () => {
    const s = setup();
    const { mkdirSync } = await import("node:fs");
    mkdirSync(s.stateDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(s.stateDir, "state.json"), "{");
    await nightWatch(["status", "nw.json"], F, s.deps);
    const problem = `${join(s.stateDir, "state.json")} does not parse; starting from an empty state`;
    expect(s.out[0]).toBe(problem);
    expect(s.out[1]).toBe("watcher: never ran");
    // The JSON carries it too (#320), beside the empty state; a state that parses has none.
    s.out.length = 0;
    expect(await nightWatch(["status", "nw.json"], { ...F, json: true }, s.deps)).toBe(0);
    expect(JSON.parse(s.out[0]!)).toMatchObject({ v: 1, heartbeat: 0, problem });
    writeFileSync(join(s.stateDir, "state.json"), JSON.stringify(emptyState()));
    s.out.length = 0;
    await nightWatch(["status", "nw.json"], { ...F, json: true }, s.deps);
    expect(JSON.parse(s.out[0]!)).not.toHaveProperty("problem");
  });
});

/** Deps without `absolute`, so the config file's own check does not run (Windows reports a file's mode as 666). */
function noConfigCheck<T extends { absolute?: unknown }>(deps: T): Omit<T, "absolute"> {
  const copy = { ...deps };
  delete copy.absolute;
  return copy;
}

describe("the config file", () => {
  it("is refused when group or others can write it, where modes are access control", async () => {
    const s = setup();
    chmodSync(join(s.dir, "nw.json"), 0o666);
    // The file owner's uid, injected, makes the mode count on every platform (Windows reports 666 for a writable file).
    expect(await nightWatch(["status", "nw.json"], F, { ...s.deps, uid: statSync(join(s.dir, "nw.json")).uid })).toBe(2);
    expect(s.err).toEqual(["wim night-watch: the config nw.json is refused: group or others can write it (mode 666): run chmod go-w on it"]);
  });

  it("is refused when another uid owns it, on every platform", async () => {
    const s = setup();
    const owner = statSync(join(s.dir, "nw.json")).uid;
    expect(await nightWatch(["status", "nw.json"], F, { ...s.deps, uid: owner + 1 })).toBe(2);
    expect(s.err).toEqual([`wim night-watch: the config nw.json is refused: it is owned by uid ${owner}, not by you (${owner + 1})`]);
  });

  it("says when it cannot be read", async () => {
    const s = setup();
    expect(await nightWatch(["status", "missing.json"], F, s.deps)).toBe(2);
    expect(s.err).toEqual(["wim night-watch: cannot read the config missing.json: ENOENT"]);
  });
});

describe("the state directory", () => {
  // Windows has no owner uid or mode bits: there the directory is used as it is.
  it.skipIf(process.platform === "win32")("is refused unless it is this user's alone, before anything reads or writes it", async () => {
    const s = setup();
    mkdirSync(s.stateDir, { recursive: true, mode: 0o777 });
    chmodSync(s.stateDir, 0o777);
    for (const [args, flags] of [[["status", "nw.json"], F], [["ack", "nw.json", "0123456789"], F], [["run", "nw.json"], { ...F, once: true }]] as const) {
      expect(await nightWatch(args, flags, s.deps)).toBe(2);
      expect(s.err.at(-1)).toBe(`wim night-watch: the state directory ${s.stateDir} is refused: its mode is 777: run chmod 700 on it`);
    }
    expect(readdirSync(s.stateDir)).toEqual([]);
  });

  it("is refused plainly when the path is a regular file, on every platform", async () => {
    const s = setup();
    mkdirSync(join(s.stateDir, ".."), { recursive: true });
    writeFileSync(s.stateDir, "not a directory");
    expect(await nightWatch(["status", "nw.json"], F, noConfigCheck(s.deps))).toBe(2);
    expect(s.err.at(-1)).toBe(`wim night-watch: the state directory ${s.stateDir} is refused: it is not a directory (a link is refused too)`);
    expect(readFileSync(s.stateDir, "utf8")).toBe("not a directory");
  });

  it("is refused when another uid owns it, on every platform", async () => {
    const s = setup();
    mkdirSync(s.stateDir, { recursive: true, mode: 0o700 });
    expect(await nightWatch(["status", "nw.json"], F, { ...noConfigCheck(s.deps), uid: 4242 })).toBe(2);
    expect(s.err.at(-1)).toMatch(new RegExp(`^wim night-watch: the state directory .+ is refused: it is owned by uid \\d+, not by you \\(4242\\)$`));
  });

  it("refuses a session's night watch directory another uid owns, on every platform", async () => {
    const s = setup({ config: { session: { to: "oncall@laptop" } } });
    mkdirSync(s.sessionDir, { recursive: true, mode: 0o700 });
    expect(await nightWatch(["enable", "nw.json"], F, { ...noConfigCheck(s.deps), uid: 4242 })).toBe(2);
    expect(s.err.at(-1)).toMatch(/^wim night-watch: session oncall@laptop: its night watch directory .+ is refused: it is owned by uid \d+, not by you \(4242\)$/);
  });

  it("is used as it is where modes are not access control (no uid)", async () => {
    const s = setup();
    mkdirSync(s.stateDir, { recursive: true, mode: 0o777 });
    expect(await nightWatch(["status", "nw.json"], F, { ...s.deps, uid: undefined })).toBe(0);
  });
});

describe("escalate, demote, ack", () => {
  it("records the person's decision, or an agent's, for the running watcher", async () => {
    const s = setup();
    await writeState(s.stateDir, { ...emptyState(), incidents: { a: incident({}) } });
    expect(await nightWatch(["ack", "nw.json", "0123456789"], F, s.deps)).toBe(0);
    expect(s.out).toEqual(["ack 0123456789 recorded as the person's; the running watcher applies it within 5s"]);
    const agent = setup({ person: false });
    await writeState(agent.stateDir, { ...emptyState(), incidents: { a: incident({}) } });
    expect(await nightWatch(["demote", "nw.json", "0123456789"], F, agent.deps)).toBe(0);
    expect(agent.out).toEqual([
      "demote 0123456789 recorded as an agent's (an agent's variables are set); the running watcher applies it within 5s",
      "an agent's ack or demote applies only to an agent-confirm alert no call has started for",
    ]);
    agent.out.length = 0;
    expect(await nightWatch(["escalate", "nw.json", "0123456789"], F, agent.deps)).toBe(0);
    expect(agent.out).toHaveLength(1);
    // Both decisions carry the same instant, so their file order is the random suffix's: compare as a set.
    const files = readdirSync(join(agent.stateDir, "decisions"));
    const actions = files.map((f) => JSON.parse(readFileSync(join(agent.stateDir, "decisions", f), "utf8")) as { action: string }).sort((a, b) => a.action.localeCompare(b.action));
    expect(actions).toMatchObject([{ v: 1, action: "demote", id: "0123456789", by: "agent" }, { v: 1, action: "escalate", id: "0123456789", by: "agent" }]);
  });

  it("refuses every decision about a wake, saying only the key press stops it, and records nothing", async () => {
    const s = setup();
    await writeState(s.stateDir, { ...emptyState(), incidents: { a: incident({ class: "wake" }) } });
    for (const action of ["ack", "demote", "escalate"]) {
      expect(await nightWatch([action, "nw.json", "0123456789"], F, s.deps)).toBe(1);
      expect(s.err.at(-1)).toBe(`wim night-watch: incident 0123456789 is a wake: ${action} cannot stop or change it. Only the key press on the call stops a ringing wake.`);
    }
    expect(existsSync(join(s.stateDir, "decisions"))).toBe(false);
  });

  it("exits 1 for an incident it does not know, and counts a wim that cannot tell as an agent", async () => {
    const s = setup();
    expect(await nightWatch(["ack", "nw.json", "ffffffffff"], F, s.deps)).toBe(1);
    expect(s.err).toEqual(["wim night-watch: no incident ffffffffff (see wim night-watch status)"]);
    const m = setup({ minimal: true });
    await writeState(m.stateDir, { ...emptyState(), incidents: { a: incident({}) } });
    expect(await nightWatch(["escalate", "nw.json", "0123456789"], F, m.deps)).toBe(0);
    expect(m.out[0]).toBe("escalate 0123456789 recorded as an agent's (this wim cannot tell); the running watcher applies it within 5s");
  });
});

describe("check-ins", () => {
  const config = { session: { to: "oncall@laptop" }, quietHours: { timezone: "UTC", start: "22:00", end: "07:00" }, checkin: {} };

  it("need a grant made with them, then a running session; status shows the schedule and the last one", async () => {
    let waits: Arrivals | undefined;
    const local: NightWatchDeps["local"] = () => Promise.resolve({ dir: s.sessionDir, name: "oncall", arrivals: () => Promise.resolve(waits) });
    const s = setup({ config, local });
    const status = async (): Promise<string> => {
      s.out.length = 0;
      expect(await nightWatch(["status", "nw.json"], F, s.deps)).toBe(0);
      return s.out.find((l) => l.startsWith("check-ins: "))!;
    };
    /** One pass, a quarter of an hour after the last. */
    const pass = async (): Promise<string[]> => {
      s.clock.t += 900_000;
      s.out.length = 0;
      expect(await nightWatch(["run", "nw.json"], { ...F, once: true }, s.deps)).toBe(0);
      return s.said().filter((l) => /^(to oncall@laptop: )?check-in/.test(l));
    };
    const goes = "to oncall@laptop: check-ins every 15 min, every 5 min from 22:00 to 07:00 (UTC), only when something is new";
    expect(await pass()).toEqual([goes]);
    expect(await status()).toBe("check-ins: day, every 15 min, next 2027-01-15T08:30:00.000Z; last none yet");
    expect(await pass()).toEqual([goes, "check-in: night watch is not enabled for oncall@laptop (wim night-watch enable); waiting"]);
    // A grant from before the config had them keeps its turns for the alerts.
    await enable(s.sessionDir, "oncall", s.clock.t);
    expect(await pass()).toEqual([goes, "check-in: the grant for oncall@laptop was not made for these check-ins (run wim night-watch enable again); waiting"]);
    s.out.length = 0;
    expect(await nightWatch(["enable", "nw.json"], F, s.deps)).toBe(0);
    expect(s.out).toEqual(["night watch may now start turns in oncall@laptop: at most 6 an hour and 30 a day; and check-ins every 15 min, every 5 min from 22:00 to 07:00 (UTC), only when something is new, at most 14 an hour and 290 a day of their own; any earlier grant is replaced"]);
    expect(await pass()).toEqual([goes, "check-in: no session runs as oncall@laptop; waiting"]);
    waits = { session: "s1", items: [], held: 0, ids: [], whole: true };
    expect(await pass()).toEqual([goes]);
    expect(await status()).toBe("check-ins: day, every 15 min, next 2027-01-15T09:30:00.000Z; last 2027-01-15T09:15:00.000Z: nothing new");
    s.clock.t += 14 * 3_600_000;
    expect(await status()).toContain("check-ins: night, every 5 min, next 2027-01-15T23:20:00.000Z");
  });

  it("stop when the config's schedule is not the one the grant was made for, though its limits are the same", async () => {
    const waits: Arrivals = { session: "s1", items: [], held: 0, ids: [], whole: true };
    const local: NightWatchDeps["local"] = () => Promise.resolve({ dir: s.sessionDir, name: "oncall", arrivals: () => Promise.resolve(waits) });
    const s = setup({ config: { ...config, checkin: { dayMinutes: 60, nightMinutes: 5 } }, local });
    expect(await nightWatch(["enable", "nw.json"], F, s.deps)).toBe(0);
    const pass = async (): Promise<string[]> => {
      s.clock.t += 3_600_000;
      s.out.length = 0;
      expect(await nightWatch(["run", "nw.json"], { ...F, once: true }, s.deps)).toBe(0);
      return s.said().filter((l) => l.startsWith("check-in"));
    };
    await pass();
    expect(await pass()).toEqual([]);
    const path = join(s.dir, "nw.json");
    const now = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    writeFileSync(path, JSON.stringify({ ...now, checkin: { dayMinutes: 5, nightMinutes: 5, wakeWhenEmpty: true } }), { mode: 0o600 });
    expect(await pass()).toEqual(["check-in: the grant for oncall@laptop was not made for these check-ins (run wim night-watch enable again); waiting"]);
  });

  it("are not allowed through a confirmation that showed no schedule, as VS Code's", async () => {
    const s = setup({ config });
    expect(await nightWatch(["enable", "nw.json"], { ...F, session: "oncall@laptop" }, s.deps)).toBe(2);
    expect(s.err).toEqual(["wim night-watch: the config has check-ins, which only `wim night-watch enable <config>` typed in your own terminal, without --session, can allow: it shows their schedule. Nothing was changed"]);
    expect(await readCapability(s.sessionDir)).toBeUndefined();
    // Withdrawing is always possible.
    expect(await nightWatch(["disable", "nw.json"], { ...F, session: "oncall@laptop" }, s.deps)).toBe(0);
  });

  it("settle one whose receipt was lost from what the session wrote down", async () => {
    const local: NightWatchDeps["local"] = () => Promise.resolve({ dir: s.sessionDir, name: "oncall", arrivals: () => Promise.resolve({ session: "s1", items: [{ id: "a", group: "ci" as const }], held: 0, ids: ["a"], whole: true }) });
    const s = setup({ config, local });
    expect(await nightWatch(["enable", "nw.json"], F, s.deps)).toBe(0);
    const run = () => nightWatch(["run", "nw.json"], { ...F, once: true }, s.deps);
    expect(await run()).toBe(0);
    s.clock.t += 900_000;
    // No session takes it within the receipt's time: it is withdrawn.
    expect(await run()).toBe(0);
    const pending = async () => (await readState(s.stateDir)).state.checkin?.pending;
    const first = (await pending())!.id;
    expect(readdirSync(join(s.sessionDir, "in"))).toEqual([]);
    // A watcher from before check-ins reads the state: it knows none of them, and refuses a key more.
    expect(Object.keys(JSON.parse(readFileSync(join(s.stateDir, "state.json"), "utf8")) as object)).not.toContain("checkin");
    writeFileSync(join(s.sessionDir, "checkin.json"), JSON.stringify({ id: first, outcome: "turn" }));
    expect(await run()).toBe(0);
    expect(await pending()).toBeUndefined();
    expect(s.said()).toContain("check-in: 1 new item(s) (receipt turn)");
  });

  it("are left as they are by a dry run: one that still waits can be taken afterwards", async () => {
    const local: NightWatchDeps["local"] = () => Promise.resolve({ dir: s.sessionDir, name: "oncall", arrivals: () => Promise.resolve({ session: "s1", items: [{ id: "a", group: "ci" as const }], held: 0, ids: ["a"], whole: true }) });
    const s = setup({ config, local });
    expect(await nightWatch(["enable", "nw.json"], F, s.deps)).toBe(0);
    const run = (dryRun: boolean) => nightWatch(["run", "nw.json"], { ...F, once: true, dryRun }, s.deps);
    expect(await run(false)).toBe(0);
    s.clock.t += 900_000;
    expect(await run(false)).toBe(0);
    const first = (await readState(s.stateDir)).state.checkin!.pending!.id;
    // As after a watcher that was killed while it waited for the receipt.
    writeFileSync(join(s.sessionDir, "in", `${first}.json`), "waits");
    const disk = () => Object.fromEntries((readdirSync(s.dir, { recursive: true }) as string[]).sort().map((n) => [n, statSync(join(s.dir, n)).isFile() ? readFileSync(join(s.dir, n), "utf8") : "dir"]));
    const before = disk();
    expect(await run(true)).toBe(0);
    expect(disk()).toEqual(before);
    expect(s.said().at(-2)).toBe("check-in: 1 new item(s) (receipt turn)");
    // Taken meanwhile: it says what the session wrote down.
    writeFileSync(join(s.sessionDir, "checkin.json"), JSON.stringify({ id: first, outcome: "quiet" }));
    const taken = disk();
    expect(await run(true)).toBe(0);
    expect(disk()).toEqual(taken);
    expect(s.said().at(-2)).toMatch(/^check-in: .*\(receipt quiet\)$/);
  });

  it("wait when this wim cannot read the session", async () => {
    const s = setup({ config });
    expect(await nightWatch(["enable", "nw.json"], F, s.deps)).toBe(0);
    for (let i = 0; i < 2; i++) {
      expect(await nightWatch(["run", "nw.json"], { ...F, once: true }, s.deps)).toBe(0);
      s.clock.t += 900_000;
    }
    expect(s.said()).toContain("check-in: no session runs as oncall@laptop; waiting");
  });
});

describe("enable, disable", () => {
  it("grants the configured session the turn-start, person only, and withdraws it", async () => {
    const s = setup({ config: { session: { to: "oncall@laptop" } } });
    expect(await nightWatch(["enable", "nw.json"], F, s.deps)).toBe(0);
    expect(s.out).toEqual(["night watch may now start turns in oncall@laptop: at most 6 an hour and 30 a day; any earlier grant is replaced"]);
    expect((await readCapability(s.sessionDir))?.session).toBe("oncall");
    expect(await nightWatch(["disable", "nw.json"], F, s.deps)).toBe(0);
    expect(await nightWatch(["disable", "nw.json"], F, s.deps)).toBe(0);
    expect(s.out.slice(1)).toEqual(["night watch can no longer start turns in oncall@laptop", "night watch was not enabled for oncall@laptop"]);
  });

  it("refuses an agent, a wim that cannot tell, and a config with no session", async () => {
    const a = setup({ person: false, config: { session: { to: "oncall@laptop" } } });
    expect(await nightWatch(["enable", "nw.json"], F, a.deps)).toBe(2);
    expect(a.err).toEqual(["wim night-watch: only the person can enable night watch, at a terminal: an agent's variables are set"]);
    const m = setup({ minimal: true, config: { session: { to: "oncall@laptop" } } });
    expect(await nightWatch(["enable", "nw.json"], F, m.deps)).toBe(2);
    expect(m.err).toEqual(["wim night-watch: only the person can enable night watch, at a terminal: this wim cannot tell"]);
    const n = setup();
    expect(await nightWatch(["enable", "nw.json"], F, n.deps)).toBe(2);
    expect(n.err).toEqual(["wim night-watch: the config names no session (session.to)"]);
  });

  it("changes the grant only for the session --session names, the one the person confirmed", async () => {
    const s = setup({ config: { session: { to: "oncall@laptop" } } });
    // The config names another session than the one confirmed: nothing is granted or withdrawn.
    expect(await nightWatch(["enable", "nw.json"], { ...F, session: "other@laptop" }, s.deps)).toBe(2);
    expect(await readCapability(s.sessionDir)).toBeUndefined();
    expect(await nightWatch(["enable", "nw.json"], { ...F, session: "oncall@laptop" }, s.deps)).toBe(0);
    expect(await nightWatch(["disable", "nw.json"], { ...F, session: "other@laptop" }, s.deps)).toBe(2);
    expect((await readCapability(s.sessionDir))?.session).toBe("oncall");
    expect(s.err).toEqual([
      "wim night-watch: the config names the session oncall@laptop, not other@laptop as confirmed: nothing was changed",
      "wim night-watch: the config names the session oncall@laptop, not other@laptop as confirmed: nothing was changed",
    ]);
    expect(await nightWatch(["disable", "nw.json"], { ...F, session: "oncall@laptop" }, s.deps)).toBe(0);
    expect(s.out.at(-1)).toBe("night watch can no longer start turns in oncall@laptop");
    // A config with no session matches no confirmed one.
    const n = setup();
    expect(await nightWatch(["disable", "nw.json"], { ...F, session: "oncall@laptop" }, n.deps)).toBe(2);
    expect(n.err).toEqual(["wim night-watch: the config names no session, not oncall@laptop as confirmed: nothing was changed"]);
    // No other action takes it.
    const u = setup({ config: { session: { to: "oncall@laptop" } } });
    expect(await nightWatch(["status", "nw.json"], { ...F, session: "oncall@laptop" }, u.deps)).toBe(2);
    expect(u.err).toEqual(["wim night-watch: --session is not an option of status"]);
  });
});

describe("units", () => {
  it("prints a launchd agent or a systemd service for this config, never installing either", async () => {
    const s = setup();
    expect(await nightWatch(["units", "nw.json"], { ...F, launchd: true }, s.deps)).toBe(0);
    expect(s.out[0]).toContain(`<string>${join(s.dir, "nw.json")}</string>`);
    expect(s.out[0]).toContain("<string>/opt/wim.mjs</string>");
    expect(s.out[0]).toContain(`<string>${s.dir}/Library/Logs/wim-night-watch.log</string>`);
    expect(s.err[0]).toMatch(/^wim night-watch: printed, not installed\./);
    expect(s.err[1]).toBe('wim night-watch: list the keychain source first in secrets. A launch agent\'s PATH has no gcloud: a gsm source needs "gcloud" set to its absolute path (command -v gcloud).');
    expect(await nightWatch(["units", "nw.json"], { ...F, systemd: true }, s.deps)).toBe(0);
    // systemd reads `\` in a quoted word as an escape, so a Windows-style path prints doubled.
    expect(s.out[1]).toContain(`ExecStart="/usr/bin/node" "/opt/wim.mjs" "night-watch" "run" ${systemdWord(join(s.dir, "nw.json"))}`);
    expect(await nightWatch(["units", "nw.json"], { ...F, systemd: true }, { ...s.deps, mesh: MESH })).toBe(0);
    expect(s.out[2]).toContain(`"night-watch" "run" ${systemdWord(join(s.dir, "nw.json"))} "--mesh" "${MESH}"\n`);
    const m = setup({ minimal: true });
    expect(await nightWatch(["units", "nw.json"], { ...F, launchd: true }, m.deps)).toBe(0);
    expect(m.out[0]).toContain("<string>wim</string>");
    expect(m.out[0]).toContain("<string>nw.json</string>");
    expect(m.out[0]).toContain(`${homedir()}/Library/Logs/wim-night-watch.log`);
  });

  it("refuses a launch agent whose log path, under the home directory, has an invisible character", async () => {
    const s = setup();
    expect(await nightWatch(["units", "nw.json"], { ...F, launchd: true }, { ...s.deps, home: "/Users/a\u200Db" })).toBe(2);
    expect(s.out).toEqual([]);
    // A systemd unit names no log path, so the same home does not matter there.
    const t = setup();
    expect(await nightWatch(["units", "nw.json"], { ...F, systemd: true }, { ...t.deps, home: "/Users/a\u200Db" })).toBe(0);
  });

  it("refuses a mesh that is not a mesh id, and any argument with a control character, printing nothing", async () => {
    for (const [deps, line] of [
      [{ mesh: "m1" }, "--mesh or WIM_MESH is not a mesh id"],
      [{ mesh: `${MESH}\nExecStartPre=/bin/true` }, "--mesh or WIM_MESH is not a mesh id"],
      [{ wimArgv: ["/usr/bin/node", "/opt/w\nim.mjs"] }, "a service argument (the config path, the wim command or the home directory) has a control or invisible character; use a path without one"],
      [{ wimArgv: ["/usr/bin/node", "/opt/w\u2028im.mjs"] }, "a service argument (the config path, the wim command or the home directory) has a control or invisible character; use a path without one"],
      // A joiner or a bidi control would be shown escaped, so the printed unit would name another file.
      [{ wimArgv: ["/usr/bin/node", "/opt/w\u200Dim.mjs"] }, "a service argument (the config path, the wim command or the home directory) has a control or invisible character; use a path without one"],
      [{ wimArgv: ["/usr/bin/node", "/opt/w\u202Eim.mjs"] }, "a service argument (the config path, the wim command or the home directory) has a control or invisible character; use a path without one"],
    ] as const) {
      for (const kind of [{ launchd: true }, { systemd: true }]) {
        const s = setup();
        expect(await nightWatch(["units", "nw.json"], { ...F, ...kind }, { ...s.deps, ...deps })).toBe(2);
        expect(s.out).toEqual([]);
        expect(s.err).toEqual([`wim night-watch: ${line}`]);
      }
    }
  });
});

describe("pause, resume", () => {
  const H = 3_600_000;

  it("pauses for a length, person only; shows it in status; anyone resumes", async () => {
    const s = setup();
    const t = s.clock.t;
    expect(await nightWatch(["pause", "nw.json"], { ...F, for: "2h" }, s.deps)).toBe(0);
    expect(s.out).toEqual([
      `night watch paused until ${new Date(t + 2 * H).toISOString()}: new pages wait until then, and go out if their alert still fires`,
      "a page under way goes on, and only the key press on the call stops a ringing wake; wim night-watch resume ends the pause sooner. The running watcher applies it within 5s",
    ]);
    expect(JSON.parse(readFileSync(join(s.stateDir, "pause.json"), "utf8"))).toEqual({ v: 1, at: t, until: t + 2 * H });
    s.out.length = 0;
    await nightWatch(["status", "nw.json"], F, s.deps);
    expect(s.out[1]).toBe(`paused until ${new Date(t + 2 * H).toISOString()}: new pages wait (wim night-watch resume ends it)`);
    s.out.length = 0;
    await nightWatch(["status", "nw.json"], { ...F, json: true }, s.deps);
    expect(JSON.parse(s.out[0]!)).toMatchObject({ paused: t + 2 * H });
    expect(JSON.parse(s.out[0]!)).not.toHaveProperty("snoozes");
    const agent = setup({ person: false });
    writeFileSync(join(agent.dir, "nw.json"), readFileSync(join(s.dir, "nw.json")), { mode: 0o600 });
    expect(await nightWatch(["resume", "nw.json"], F, { ...agent.deps, absolute: (p) => join(s.dir, p) })).toBe(0);
    expect(agent.out).toEqual(["night watch resumed: held alerts that still fire, and that no snooze holds, page within 5s"]);
    expect(existsSync(join(s.stateDir, "pause.json"))).toBe(false);
    agent.out.length = 0;
    expect(await nightWatch(["resume", "nw.json"], F, { ...agent.deps, absolute: (p) => join(s.dir, p) })).toBe(0);
    expect(agent.out).toEqual(["night watch was not paused"]);
  });

  it("pauses until a wall-clock time, in the quiet hours' zone, or the given one, or this system's", async () => {
    // The clock reads 2027-01-15T08:00:00Z: 03:00 in Toronto.
    const s = setup({ config: { quietHours: { timezone: "America/Toronto", start: "23:00", end: "07:00" } } });
    expect(await nightWatch(["pause", "nw.json"], { ...F, until: "07:00" }, s.deps)).toBe(0);
    expect(s.out[0]).toBe("night watch paused until 2027-01-15T12:00:00.000Z (07:00 in America/Toronto): new pages wait until then, and go out if their alert still fires");
    const u = setup();
    expect(await nightWatch(["pause", "nw.json"], { ...F, until: "09:30" }, { ...u.deps, timeZone: "UTC" })).toBe(0);
    expect(u.out[0]).toBe("night watch paused until 2027-01-15T09:30:00.000Z (09:30 in UTC): new pages wait until then, and go out if their alert still fires");
    const local = setup({ config: { pauseMaxHours: 24 } });
    expect(await nightWatch(["pause", "nw.json"], { ...F, until: "12:00" }, local.deps)).toBe(0);
    expect(local.out[0]).toContain(`(12:00 in ${Intl.DateTimeFormat().resolvedOptions().timeZone})`);
  });

  it("refuses an agent, a wim that cannot tell, and a pause past pauseMaxHours", async () => {
    const cases: Array<[Parameters<typeof setup>[0], NightWatchFlags, Partial<NightWatchDeps>, string]> = [
      [{ person: false }, { ...F, for: "1h" }, {}, "only the person can pause night watch, at a terminal: an agent's variables are set"],
      [{}, { ...F, for: "1h" }, { notPerson: undefined }, "only the person can pause night watch, at a terminal: this wim cannot tell"],
      [{}, { ...F, for: "12h1m" }, {}, "a pause lasts at most 12 hour(s) (pauseMaxHours in the config)"],
      [{ config: { pauseMaxHours: 1 } }, { ...F, until: "07:00" }, { timeZone: "UTC" }, "a pause lasts at most 1 hour(s) (pauseMaxHours in the config), and 07:00 in UTC is further away"],
    ];
    for (const [o, flags, deps, line] of cases) {
      const s = setup(o);
      const d = { ...s.deps, ...deps };
      if (!("notPerson" in deps)) expect(d.notPerson).toBeDefined();
      else delete d.notPerson;
      expect(await nightWatch(["pause", "nw.json"], flags, d)).toBe(2);
      expect(s.err).toEqual([`wim night-watch: ${line}`]);
      expect(existsSync(join(s.stateDir, "pause.json"))).toBe(false);
    }
  });
});

describe("snooze, unsnooze", () => {
  const H = 3_600_000;

  it("snoozes an incident's alert, person only; shows it in status; anyone unsnoozes, by the incident it was snoozed through or a newer one", async () => {
    const s = setup();
    const t = s.clock.t;
    await writeState(s.stateDir, { ...emptyState(), incidents: { k: incident({ status: "held", heldUntil: t + H }) } });
    expect(await nightWatch(["snooze", "nw.json", "0123456789"], { ...F, for: "1h30m" }, s.deps)).toBe(0);
    expect(s.out).toEqual([
      `incident 0123456789 (prom/Api) snoozed until ${new Date(t + 1.5 * H).toISOString()}: its new pages wait until then, and go out if it still fires`,
      "a page under way goes on; wim night-watch unsnooze 0123456789 ends the snooze sooner. The running watcher applies it within 5s",
    ]);
    expect(JSON.parse(readFileSync(join(s.stateDir, "snoozes.json"), "utf8"))).toEqual({ v: 1, snoozes: { k: { id: "0123456789", at: t, until: t + 1.5 * H } } });
    s.out.length = 0;
    await nightWatch(["status", "nw.json"], F, s.deps);
    expect(s.out).toContain(`snoozed until ${new Date(t + 1.5 * H).toISOString()}: incident 0123456789's alert (wim night-watch unsnooze ends it)`);
    expect(s.out).toContain(`  0123456789 agent-confirm held until ${new Date(t + H).toISOString()} prom/Api: 5xx`);
    s.out.length = 0;
    await nightWatch(["status", "nw.json"], { ...F, json: true }, s.deps);
    expect(JSON.parse(s.out[0]!)).toMatchObject({ snoozes: [{ key: "k", id: "0123456789", until: t + 1.5 * H }] });
    expect(JSON.parse(s.out[0]!)).not.toHaveProperty("paused");
    // A newer incident of the same alert: unsnoozed by its own id, by an agent.
    await writeState(s.stateDir, { ...emptyState(), incidents: { k: incident({ id: "1111111111" }) } });
    const agent = { ...s.deps, notPerson: () => "an agent's variables are set" };
    s.out.length = 0;
    expect(await nightWatch(["unsnooze", "nw.json", "1111111111"], F, agent)).toBe(0);
    expect(s.out).toEqual(["incident 1111111111 unsnoozed: if it is held, still fires and is not paused, it pages within 5s"]);
    expect(existsSync(join(s.stateDir, "snoozes.json"))).toBe(false);
    expect(await nightWatch(["unsnooze", "nw.json", "1111111111"], F, agent)).toBe(1);
    expect(s.err).toEqual(["wim night-watch: incident 1111111111 is not snoozed (see wim night-watch status)"]);
    // By the id it was snoozed through, after that incident is forgotten; other snoozes stay.
    await writeState(s.stateDir, emptyState());
    writeFileSync(join(s.stateDir, "snoozes.json"), JSON.stringify({ v: 1, snoozes: { k: { id: "0123456789", at: t, until: t + H }, j: { id: "2222222222", at: t, until: t + H } } }));
    expect(await nightWatch(["unsnooze", "nw.json", "0123456789"], F, agent)).toBe(0);
    expect(Object.keys(JSON.parse(readFileSync(join(s.stateDir, "snoozes.json"), "utf8")).snoozes)).toEqual(["j"]);
  });

  it("refuses an agent, an unknown incident, one never snoozable, one being paged, and a snooze past snoozeMaxHours", async () => {
    const cases: Array<[Partial<Incident>, NightWatchFlags, boolean, number, string]> = [
      [{}, { ...F, for: "1h" }, false, 2, "only the person can snooze an alert, at a terminal: an agent's variables are set"],
      [{ id: "1111111111" }, { ...F, for: "1h" }, true, 1, "no incident 0123456789 (see wim night-watch status)"],
      [{ key: "source-down:prom", name: "NightWatchSourceDown" }, { ...F, for: "1h" }, true, 1, "incident 0123456789 cannot be snoozed: it is a source-down alert, which cannot be snoozed"],
      [{ status: "paging" }, { ...F, for: "1h" }, true, 1, "incident 0123456789 is being paged now, and a snooze never stops a page under way: ack it to stop the calls (wim night-watch ack 0123456789)"],
      [{ status: "paging", class: "wake" }, { ...F, for: "1h" }, true, 1, "incident 0123456789 is being paged now, and a snooze never stops a page under way: only the key press on the call stops a ringing wake"],
      [{}, { ...F, for: "13h" }, true, 2, "a snooze lasts at most 12 hour(s) (snoozeMaxHours in the config)"],
    ];
    for (const [over, flags, person, code, line] of cases) {
      const s = setup({ person });
      await writeState(s.stateDir, { ...emptyState(), incidents: { k: incident(over) } });
      expect(await nightWatch(["snooze", "nw.json", "0123456789"], flags, s.deps)).toBe(code);
      expect(s.err).toEqual([`wim night-watch: ${line}`]);
      expect(existsSync(join(s.stateDir, "snoozes.json"))).toBe(false);
    }
  });

  it("leaves out of status a snooze the watcher ignores: one on a source's required alert, or a source's down alert", async () => {
    const prom = { type: "prometheus", name: "prom", url: "https://prom.example/api/v1/alerts" };
    const s = setup({ config: { sources: [{ ...prom, requireAlert: "Api" }] } });
    const t = s.clock.t;
    await writeState(s.stateDir, { ...emptyState(), incidents: { k: incident({}) } });
    await writeSnoozes(s.stateDir, { k: { id: "0123456789", at: t, until: t + H }, "source-down:prom": { id: "2222222222", at: t, until: t + H }, gone: { id: "3333333333", at: t, until: t + H } }, t);
    await nightWatch(["status", "nw.json"], { ...F, json: true }, s.deps);
    expect(JSON.parse(s.out[0]!)).toMatchObject({ snoozes: [{ key: "gone", id: "3333333333", until: t + H }] });
    expect(JSON.parse(s.out[0]!).snoozes).toHaveLength(1);
  });

  it("refuses a snooze the file could not keep, at SNOOZES_MAX others in force; a renewed one is not counted", async () => {
    const s = setup();
    const now = s.deps.now();
    const full = Object.fromEntries(Array.from({ length: SNOOZES_MAX }, (_, n) => [`other-${n}`, { id: "1111111111", at: now, until: now + 13 * 3_600_000 }]));
    await writeState(s.stateDir, { ...emptyState(), incidents: { k: incident({}) } });
    await writeSnoozes(s.stateDir, full, now);
    expect(await nightWatch(["snooze", "nw.json", "0123456789"], { ...F, for: "1h" }, s.deps)).toBe(1);
    expect(s.err).toEqual([`wim night-watch: ${SNOOZES_MAX} alerts are snoozed already, the most night watch keeps (${SNOOZES_MAX}): unsnooze one first`]);
    expect(Object.keys((await readControls(s.stateDir)).snoozes)).toHaveLength(SNOOZES_MAX);
    // One already snoozed is renewed, not added: with one fewer other, it is taken.
    const { ["other-0"]: _dropped, ...rest } = full;
    await writeSnoozes(s.stateDir, { ...rest, k: { id: "0123456789", at: now, until: now + 60_000 } }, now);
    s.err.length = 0;
    expect(await nightWatch(["snooze", "nw.json", "0123456789"], { ...F, for: "1h" }, s.deps)).toBe(0);
    expect((await readControls(s.stateDir)).snoozes["k"]).toMatchObject({ until: now + 3_600_000 });
  });

  it("says in status that a control file is ignored", async () => {
    const s = setup();
    mkdirSync(s.stateDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(s.stateDir, "pause.json"), "{");
    await nightWatch(["status", "nw.json"], F, s.deps);
    expect(s.out[0]).toBe(`${join(s.stateDir, "pause.json")} does not parse; ignored`);
  });
});
