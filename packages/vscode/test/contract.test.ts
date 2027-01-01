// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// The extension and the Claude Code plugin each keep their own copy of parts of the client's
// contract, because neither can bundle the client. This file runs the real client against those
// copies, so a change on one side fails here instead of in front of a person:
//
// - every line the real `wim events --json` writes goes through the extension's parser and store;
// - the plugin's peer line matches the client's own `peers` text for the same sessions;
// - the extension's and the plugin's policy names, and the extension's trust dialog, match the
//   client's;
// - the extension reads the report the real `wim test --json` prints;
// - setup mode's `create` and `created` are what docs/events.md says and the extension reads.

import { HOSTED_RELAY, LIMITS } from "@worldinmotion/protocol";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { MeshSession } from "../../client/src/client.ts";
import { runEvents, runSetupEvents } from "../../client/src/events.ts";
import { Home } from "../../client/src/home.ts";
import { fetchHeldCode, showPaths } from "../../client/src/secretout.ts";
import { WimMcp } from "../../client/src/mcp.ts";
import { MeshFiles, parseMeshConfig, trustLevel } from "../../client/src/mesh.ts";
import { main } from "../../client/src/cli.ts";
import { selfTest } from "../../client/src/selftest.ts";
import type { SpoolItem } from "../../client/src/spool.ts";
import { cardsSent, FS, makeMesh, openSession, RELAY, RelayHarness, run, scratch, sessionOpts, term, until } from "../../client/test/helpers.ts";
import * as actions from "../src/actions.ts";
import { TRUST } from "../src/actions.ts";
import { ciList, ciPreview, historyRows, parseLine, POLICIES } from "../src/protocol.ts";
import { CHANNELS, configObject, decisionsFor, EDITABLE_CLASSES, openOf, parseConfig, parseState, setChannel } from "../src/nightwatch/model.ts";
import { PREFLIGHT_SECRETS, PROVIDER_REQUEST_MS, SECRET_READ_MS } from "../src/nightwatch/run.ts";
import { parseReport } from "../src/selftest.ts";
import { presenceOf, Store } from "../src/state.ts";

/**
 * The plugin's pure helpers (plugins/claude-code/hooks/parse.ts), loaded at run time: the plugin
 * is typed against Claude Code's own plugin types, which this project does not have. A copy is
 * loaded from a temp folder, because the plugin's tsconfig.json extends a file Claude Code writes
 * locally (gitignored), so transforming the file in place fails on a clean checkout such as CI.
 * parse.ts has only type imports, which the transform erases, so the copy stands alone.
 */
type PluginParse = {
  ROUTE_POLICIES: readonly string[];
  parseItem(text: string): Record<string, unknown> | undefined;
  parsePeers(value: unknown): unknown[];
  peerLine(peer: unknown): string;
};
const pluginCopy = join(mkdtempSync(join(process.env["WIM_TEST_TMP"] || tmpdir(), "wim-parse-")), "parse.ts");
copyFileSync(fileURLToPath(new URL("../../../plugins/claude-code/hooks/parse.ts", import.meta.url)), pluginCopy);
const plugin = (await import(pathToFileURL(pluginCopy).href)) as PluginParse;

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f().catch(() => undefined);
});

describe("the real wim events output, read by the extension", () => {
  it("names a second window by the address the relay gave it", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one"]);
    const one = devices[0]!;
    const first = await openSession(one, mesh, relay, { name: "vscode", kind: "cli" });
    cleanup.push(() => first.stop());
    const session = await MeshSession.open(sessionOpts(one, mesh, relay, { name: "vscode", kind: "vscode" }));
    const stop = new AbortController();
    const store = new Store();
    const write = (line: string): void => {
      const p = parseLine(line);
      if (p.kind === "event") store.apply(p.event);
    };
    const running = runEvents({ session, mesh: new MeshFiles(one.home.meshDir(mesh), FS), env: FS, device: one.device, version: "test", input: new PassThrough(), signal: stop.signal, now: Date.now, fetch: async () => new Response(), write });
    cleanup.push(async () => {
      stop.abort();
      await running;
      await session.stop();
    });
    await until(() => store.synced && store.connection.state === "open");
    expect(session.address).not.toBe("vscode@one");
    expect(store.self).toBe(session.address);
  });

  it("parses every line, keeps one held row per session, and answers requests", async () => {
    const relay = new RelayHarness();
    // Untrusted: what device two sends is held, so held events flow.
    const { mesh, devices } = await makeMesh(relay, ["one", "two"], { trust: false });
    const [one, two] = [devices[0]!, devices[1]!];
    const peer = await openSession(two, mesh, relay, { name: "peer", cwd: two.root });
    cleanup.push(() => peer.stop());
    await peer.joinRoom("#ops");
    // A live lease: its token must not make the snapshot unreadable.
    await peer.acquireLease("deploy", 60_000, false);
    const agent = await openSession(one, mesh, relay, { name: "agent" });
    cleanup.push(() => agent.stop());

    const lines: string[] = [];
    const input = new PassThrough();
    const stop = new AbortController();
    const session = await MeshSession.open({ ...sessionOpts(one, mesh, relay, { name: "vscode", kind: "vscode", cwd: one.root }), handover: true, sessionKey: "events:vscode" });
    const running = runEvents({
      session,
      mesh: new MeshFiles(one.home.meshDir(mesh), FS),
      env: FS,
      device: one.device,
      version: "test",
      write: (l) => void lines.push(l),
      input,
      signal: stop.signal,
      now: Date.now,
      pollMs: 20,
      leasePollMs: 40,
      // A CI preview may ask a provider for a repository's ids: none is reached here.
      fetch: (async () => new Response("{}", { status: 404 })) as typeof fetch,
    });
    cleanup.push(async () => {
      stop.abort();
      await running;
      await session.stop();
    });

    const store = new Store();
    const responses = new Map<string, unknown>();
    let read = 0;
    /** Feeds every new line to the extension's parser and store, as process.ts does. */
    const pump = (): void => {
      for (; read < lines.length; read += 1) {
        const parsed = parseLine(lines[read]!);
        if (parsed.kind === "invalid") throw new Error(`the extension refused ${lines[read]}: ${parsed.reason}`);
        if (parsed.kind === "event") store.apply(parsed.event);
        if (parsed.kind === "response") responses.set(parsed.response.id, parsed.response.ok ? parsed.response.result : parsed.response.error);
      }
    };
    const types = (): Set<string> => new Set(lines.map((l) => (JSON.parse(l) as { type: string }).type));
    let n = 0;
    const request = async (op: string, args: Record<string, unknown> = {}): Promise<unknown> => {
      const id = `r${++n}`;
      input.write(`${JSON.stringify({ v: 1, id, op, args })}\n`);
      await until(() => (pump(), responses.has(id)), 5000, `response ${id}`);
      return responses.get(id);
    };

    // A lease's name on the wire is a key derived from its name, so rows are found by holder.
    const leases = () => [...store.leases.values()];
    // The lease and the room membership reach the events process separately, so wait for both.
    await until(() => (pump(), leases().some((l) => l.holder === "peer@two") && store.rooms.has("#ops")), 5000, "a snapshot with the lease and the room");
    expect(typeof leases()[0]!.token).toBe("number");
    expect(store.hello?.session).toBe("vscode@one");
    expect(store.rooms.get("#ops")).toEqual(["peer@two"]);

    // A session that checks in, between two checks: the extension reads the client's own words for it.
    const panel = await openSession(two, mesh, relay, { name: "codex-panel", kind: "cli", poll: { every: 15_000 } });
    await cardsSent(panel);
    await panel.stop();
    await until(() => (pump(), store.sessions.get("codex-panel@two")?.check_in !== undefined && store.sessions.get("codex-panel@two")!.status === "offline"), 5000, "standby");
    expect(presenceOf(store.sessions.get("codex-panel@two")!)).toBe("standby");

    // One message to two local sessions is held by each of them.
    const sent = await peer.send(["vscode@one", "agent@one"], "please hold");
    await until(() => (pump(), store.held.size === 2), 5000, "two held rows");
    expect([...store.held.values()].map((h) => [h.session, h.id]).sort()).toEqual([
      ["agent@one", sent.id],
      ["vscode@one", sent.id],
    ]);

    // Leases come and go as events.
    await peer.releaseLease("deploy");
    await until(() => (pump(), leases().length === 0), 5000, "the lease released");
    await peer.acquireLease("again", 60_000, false);
    await until(() => (pump(), leases().length === 1), 5000, "the new lease");

    // Requests: approve decides both copies, history reads back, trust changes the device row.
    await request("approve", { held: sent.id });
    await until(() => (pump(), store.held.size === 0), 5000, "both held rows decided");
    expect(historyRows(await request("history", { limit: 50 })).length).toBeGreaterThan(0);
    expect(await request("trust", { device: "two" })).toEqual({ policy: "deliver" });
    await until(() => (pump(), store.devices.get("two")?.policy === "deliver"), 5000, "the device row");
    await request("snapshot");

    // CI rules: the preview's rule and digest go back unchanged, and the list reads as the extension's rows.
    expect(ciList(await request("ci-list"))).toEqual({ signer: false, rules: [], recipient: expect.any(String) });
    const shown = ciPreview(await request("ci-preview", { via: "gitlab", repo: "group/project", ref: "main" }));
    expect(shown.signer).toBe(false);
    expect(await request("ci-allow", { rule: shown.rule, digest: shown.digest })).toEqual({ id: shown.rule.id });
    const listed = ciList(await request("ci-list"));
    expect(listed.rules).toEqual([{ id: shown.rule.id, via: "gitlab", repo: "group/project", ref: "refs/heads/main", line: expect.any(String), honoured: true }]);
    expect(await request("ci-remove", { id: shown.rule.id })).toEqual({ removed: shown.rule.id });

    expect([...types()].sort()).toEqual(expect.arrayContaining(["connection", "device", "held", "hello", "lease", "message", "response", "snapshot"]));
  });
});

describe("setup mode's create, read by the extension", () => {
  const doc = readFileSync(fileURLToPath(new URL("../../../docs/events.md", import.meta.url)), "utf8");
  const row = (first: string): string => doc.split("\n").find((l) => l.startsWith(`| \`${first}\` |`)) ?? "";

  it("is documented with the fields the client writes and the extension sends", () => {
    expect(row("create")).toMatch(/^\| `create` \| `name\?` .* `relay\?` .* \| `\{ device: \{ name, id \}, mesh, relay \}`/);
    expect(row("created")).toMatch(/^\| `created` \| `mesh` .* `recovery`: `shown` .* or `not_collected`/);
    expect(row("create")).toContain(HOSTED_RELAY);
    expect(actions.HOSTED_RELAY).toBe(HOSTED_RELAY);
    expect(actions.RECOVERY_MINUTES * 60_000).toBe(LIMITS.recoveryShowWindowMs);
  });

  it("parses every line of a real create, whose code only wim recovery show collects", async () => {
    const relay = new RelayHarness();
    const home = new Home(await scratch("contract-create"), { ...FS, uid: process.getuid?.() });
    const lines: string[] = [];
    const input = new PassThrough();
    const stop = new AbortController();
    const running = runSetupEvents({ home, defaultName: "fresh", dialer: relay.dialer, version: "t", write: (l) => void lines.push(l), input, signal: stop.signal, now: Date.now, fetch: relay.fetch, platform: process.platform });
    cleanup.push(async () => {
      stop.abort();
      await running;
    });
    const store = new Store();
    // The same request the extension's Create a Mesh... sends.
    input.write(`${JSON.stringify({ v: 1, id: "c", op: "create", args: { name: "laptop", relay: RELAY } })}\n`);
    await until(() => lines.some((l) => l.includes('"type":"response"')), 10_000, "the create answer");
    const code = await fetchHeldCode(showPaths(home.root, process.platform));
    await running;
    const parsed = lines.map(parseLine);
    for (const p of parsed) if (p.kind === "event") store.apply(p.event);
    expect(parsed.map((p) => p.kind)).toEqual(["event", "response", "event"]);
    expect(parsed[1]).toMatchObject({ kind: "response", response: { id: "c", ok: true, result: { device: { name: "laptop" }, relay: "127.0.0.1:4444" } } });
    expect(parsed[2]).toMatchObject({ kind: "event", event: { type: "created", recovery: "shown" } });
    expect(lines.join("\n")).not.toContain(code);
  });
});

describe("the plugin's peer line", () => {
  it("reads as the client's own peers text for the same sessions", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const [one, two] = [devices[0]!, devices[1]!];
    let ahead = 0;
    const now = (): number => Date.now() + ahead;
    const busy = await openSession(two, mesh, relay, { name: "coder", kind: "gemini-cli", cwd: two.root, now });
    cleanup.push(() => busy.stop());
    await busy.joinRoom("#ops");
    await busy.joinRoom("#ci");
    const quiet = await openSession(two, mesh, relay, { name: "bot", kind: "bot", now, client: { name: "bot", version: "2.4.0" } });
    cleanup.push(() => quiet.stop());

    const server = new WimMcp({ channel: false, internalTools: true, version: "test", session: sessionOpts(one, mesh, relay, { name: "agent", kind: "claude-code" }) });
    cleanup.push(() => server.close());
    const call = (name: string, args: Record<string, unknown>) => server.call(name, args, undefined, async () => undefined);
    const hello = await call("_internal", { op: "hello", args: { claudeSessionId: "cc-1" } });
    const token = hello.structuredContent!["token"] as string;
    const text = (r: { content: unknown[] }): string => (r.content as { text: string }[]).map((c) => c.text).join("\n");
    // From 1.0 a card has no box for a device with no prekey yet, so the sessions online first seal
    // theirs again once a minute has passed since their last (SPEC section 6b).
    await cardsSent(busy, quiet);
    ahead = 61_000;

    // The client's answer names the asking session on its first line, which the plugin's list has not.
    await until(async () => text(await call("peers", {})).split("\n").length === 3 && text(await call("peers", {})).includes("cwd=") && text(await call("peers", {})).includes("client="), 5000, "both peers listed, with their labels");
    const [own, ...fromClient] = text(await call("peers", {})).split("\n");
    expect(own).toBe("This session is agent@one.");
    const internal = await call("_internal", { op: "peers", args: {}, token });
    const fromPlugin = plugin.parsePeers(JSON.parse(text(internal))).map(plugin.peerLine);
    expect(fromPlugin).toEqual(fromClient);
    expect(fromClient.some((l) => l.includes("cwd="))).toBe(true);
    expect(fromClient.some((l) => l.endsWith("  -  client=bot/2.4.0"))).toBe(true);
  });
});

describe("spool items, read by the plugin", () => {
  it("keeps every field the client writes that decides a turn, quiet and watched included", () => {
    // Required: a field the client adds to SpoolItem fails this until the plugin's reading of it is decided.
    const written = {
      cursor: 7,
      kind: "notice",
      from: "bob@laptop-b",
      device: "",
      id: "01JAAAAAAAAAAAAAAAAAAAAAAA",
      at: 1000,
      rendered: "<<<wim-notice AAAAAAAAAAAAAAAA>>>\nworldinmotion notice (from the local client, not from a peer or the person): bob@laptop-b is now idle (or has ended).\n<<<wim-end AAAAAAAAAAAAAAAA>>>",
      held: 2,
      heldBy: "carol@desk",
      relayed: true,
      informs: true,
      forPerson: true,
      watched: "wwwwwwwwwwwwwwwwwwwwww",
      quiet: true,
      direct: true,
    } satisfies Required<SpoolItem>;
    // `informs` is the client's own: it frames the item, and the plugin hands the rendered text over as is.
    // So is `direct`: the client decides which read marks become read receipts, so the plugin marks every item it hands over.
    const { informs: _informs, direct: _direct, ...read } = written;
    expect(plugin.parseItem(JSON.stringify(written))).toEqual(read);
    // `quiet` fails closed: any value but false (or none) keeps the item from waking.
    for (const quiet of ["yes", 1, null, {}]) expect(plugin.parseItem(JSON.stringify({ ...written, quiet }))).toHaveProperty("quiet", true);
    const waking = plugin.parseItem(JSON.stringify({ ...written, quiet: false, watched: "" }));
    expect(waking).not.toHaveProperty("quiet");
    expect(waking).not.toHaveProperty("watched");
    expect(plugin.parseItem(JSON.stringify({ ...written, quiet: undefined }))).not.toHaveProperty("quiet");
  });
});

describe("policy names", () => {
  // Every name any side knows, and some it must not.
  const accepted = (): string[] => {
    const candidates = [...new Set([...POLICIES, ...plugin.ROUTE_POLICIES, "deliver_relayed", "trust", "allow", ""])];
    const policy = Object.fromEntries(candidates.map((p, i) => [`dev${i}`, p]));
    const config = parseMeshConfig({ v: 1, mesh: "m", device: "self", relay: "wss://relay.example", pin: { seq: 1, hash: "h" }, policy }, "mesh.json");
    return Object.values(config.policy);
  };

  it("are the client's in the extension and the plugin", () => {
    expect([...POLICIES]).toEqual(accepted());
    expect([...plugin.ROUTE_POLICIES]).toEqual(accepted());
  });

  it("in the extension's trust dialog are the ones the client sets", () => {
    expect(TRUST.trust.policy).toBe(trustLevel("trust", false));
    expect(TRUST.trustRelayed.policy).toBe(trustLevel("trust", true));
    expect(TRUST.untrust.policy).toBe(trustLevel("untrust", false));
  });
});

describe("the real wim test --json report, read by the extension", () => {
  it("has every step with its result, time and detail, and the outcome", async () => {
    const t = term(await scratch("selftest"), new RelayHarness());
    const code = await selfTest({
      main,
      env: { WIM_HOME: t.io.homedir },
      io: t.io,
      json: true,
      steps: () => [
        { name: "one", run: async () => undefined },
        { name: "two", run: () => Promise.reject(new Error("it broke")) },
        { name: "three", run: async () => undefined },
      ],
    });
    expect(code).toBe(1);
    const report = parseReport(t.out.join("\n"))!;
    expect(report).toMatchObject({ ok: false, passed: 2, failed: 1, skipped: 1 });
    expect(report.steps.map((s) => [s.name, s.result, s.detail])).toEqual([
      ["one", "pass", undefined],
      ["two", "fail", "it broke"],
      ["three", "skip", "an earlier step failed"],
      ["remove the sandbox", "pass", undefined],
    ]);
  });
});

describe("the real wim night-watch status --json, read by the Night Watch view", () => {
  it("prints the state file as the view reads it: incidents by class, sources, the last page", async () => {
    const dir = await scratch("night-watch");
    const stateDir = join(dir, "state");
    mkdirSync(stateDir, { mode: 0o700 });
    const config = {
      v: 1,
      stateDir,
      secrets: [{ source: "env" }],
      phone: { provider: "twilio", toSecret: "TO", from: "+15555550199", credentials: { accountSid: "A", keySid: "K", keySecret: "S" } },
      classes: { wake: { channel: "both" }, "agent-confirm": { channel: "sms" }, morning: { channel: "session" } },
      sources: [{ type: "prometheus", name: "prom", url: "https://prom.example.com/api/v1/alerts" }],
      tickSeconds: 7,
    };
    const configPath = join(dir, "nw.json");
    writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
    const at = Date.now();
    const incident = (id: string, cls: string, status: string) => ({ id, key: id, class: cls, name: `A${id}`, severity: "critical", source: "prom", summary: "s", labels: { alertname: `A${id}` }, firstSeen: at, lastSeen: at, firing: true, status });
    // A state as the watcher writes it (packages/nightwatch/src/state.ts); one the CLI did not
    // accept would print as an empty state, and the counts below would fail.
    const state = {
      v: 1,
      incidents: { w: incident("aaaaaaaaaa", "wake", "paging"), c: { ...incident("bbbbbbbbbb", "agent-confirm", "confirming"), deadline: at + 600_000 } },
      sources: { prom: { failures: 0, firing: 2, lastOk: at } },
      morning: [],
      schedules: {},
      heartbeat: at,
      ignored: 1,
      lastPage: { at, outcome: "acknowledged" },
    };
    writeFileSync(join(stateDir, "state.json"), JSON.stringify(state), { mode: 0o600 });
    const t = term(dir, new RelayHarness());
    expect(await run(t, "night-watch", "status", configPath, "--json")).toBe(0);
    const read = parseState(t.out.join("\n"))!;
    expect(read.incidents.map((i) => [i.id, i.class, i.status])).toEqual([
      ["aaaaaaaaaa", "wake", "paging"],
      ["bbbbbbbbbb", "agent-confirm", "confirming"],
    ]);
    expect([read.sources, read.ignored, read.lastPage]).toEqual([[{ name: "prom", failures: 0, firing: 2 }], 1, { at, outcome: "acknowledged" }]);
    expect(openOf(read, "wake").flatMap(decisionsFor)).toEqual([]);
    expect(openOf(read, "agent-confirm").flatMap(decisionsFor)).toEqual(["ack", "demote", "escalate"]);
    expect(parseConfig(readFileSync(configPath, "utf8"))).toEqual({ tickSeconds: 7, sources: ["prom"], secretSources: ["env"] });
  });

  it("says why the state is empty when the state file does not parse, and the view reads it (#320)", async () => {
    const dir = await scratch("night-watch-broken");
    const stateDir = join(dir, "state");
    mkdirSync(stateDir, { mode: 0o700 });
    const config = {
      v: 1,
      stateDir,
      secrets: [{ source: "env" }],
      phone: { provider: "twilio", toSecret: "TO", from: "+15555550199", credentials: { accountSid: "A", keySid: "K", keySecret: "S" } },
      classes: { wake: { channel: "call" }, "agent-confirm": { channel: "sms" }, morning: { channel: "session" } },
    };
    const configPath = join(dir, "nw.json");
    writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
    writeFileSync(join(stateDir, "state.json"), "{ torn", { mode: 0o600 });
    const t = term(dir, new RelayHarness());
    expect(await run(t, "night-watch", "status", configPath, "--json")).toBe(0);
    const read = parseState(t.out.join("\n"))!;
    expect([read.heartbeat, read.incidents, read.problem]).toEqual([0, [], `${join(stateDir, "state.json")} does not parse; starting from an empty state`]);
  });

  it("accepts every channel the settings editor offers, and refuses the morning ones it no longer offers", async () => {
    const dir = await scratch("night-watch-channels");
    const base = {
      v: 1,
      stateDir: join(dir, "state"),
      secrets: [{ source: "env" }],
      phone: { provider: "twilio", toSecret: "TO", from: "+15555550199", credentials: { accountSid: "A", keySid: "K", keySecret: "S" } },
      classes: { wake: { channel: "call" }, "agent-confirm": { channel: "sms" }, morning: { channel: "session" } },
    };
    const checked = async (classes: Record<string, unknown>): Promise<number> => {
      const path = join(dir, `c${Math.random().toString(36).slice(2)}.json`);
      writeFileSync(path, JSON.stringify({ ...base, classes: { ...base.classes, ...classes } }), { mode: 0o600 });
      return await run(term(dir, new RelayHarness()), "night-watch", "check", path);
    };
    for (const cls of EDITABLE_CLASSES)
      for (const channel of CHANNELS[cls])
        for (const quiet of [undefined, ...CHANNELS[cls]]) {
          const obj = configObject(JSON.stringify(base));
          setChannel(obj, cls, channel, quiet);
          expect(await checked(obj["classes"] as Record<string, unknown>), `${cls} ${channel} ${String(quiet)}`).toBe(0);
        }
    expect(EDITABLE_CLASSES).not.toContain("morning");
    for (const morning of [{ channel: "sms" }, { channel: "session", quietChannel: "session" }]) expect(await checked({ morning }), JSON.stringify(morning)).not.toBe(0);
  });

  it("times preflight from the client's own limits on a secret read and a provider request", () => {
    // Read from night watch's source (the limits are not in its package's exports).
    const source = (file: string): string => readFileSync(new URL(`../../nightwatch/src/${file}`, import.meta.url), "utf8");
    const ms = (text: string, pattern: RegExp): number => Number(pattern.exec(text)![1]!.replaceAll("_", ""));
    expect(SECRET_READ_MS["gsm"]).toBe(ms(source("secrets.ts"), /^export const GSM_TIMEOUT_MS = ([\d_]+);$/m));
    expect(SECRET_READ_MS["keychain"]).toBe(ms(source("secrets.ts"), /find-generic-password[^\n]*timeoutMs: ([\d_]+)/));
    expect(PROVIDER_REQUEST_MS).toBe(ms(source("twilio.ts"), /^export const REQUEST_TIMEOUT_MS = ([\d_]+);$/m));
    // Preflight's secrets: the number to call and the three credentials (command.ts, phoneSecrets).
    expect(source("command.ts")).toContain("const creds = { accountSid: await get(credentials.accountSid), keySid: await get(credentials.keySid), keySecret: await get(credentials.keySecret) };");
    expect(PREFLIGHT_SECRETS).toBe(4);
  });
});
