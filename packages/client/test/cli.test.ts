// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { promises as fs } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { type CliIO, main, OWN_QUESTION, parseArgs, parseDuration, toName, USAGE } from "../src/cli.ts";
import { CONFIRM_TEXT } from "../src/held.ts";
import { MeshSession, type SessionOptions } from "../src/client.ts";
import { MeshFiles } from "../src/mesh.ts";
import { BY_HAND, connected, framedText, FS, inviteCodeOf, makeMesh, openSession, POSIX_VIEW, RELAY, RelayHarness, run, said, sasOf, scratch, sessionOpts, sleep, term, until } from "./helpers.ts";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const f of cleanup.splice(0)) await f().catch(() => undefined);
});

describe("argument parsing", () => {
  it("parses flags, durations and names", () => {
    expect(parseArgs(["a", "--name", "x", "--auto", "--exp=2h", "--", "--not"])).toEqual({ positional: ["a", "--not"], flags: new Map<string, string | true>([["name", "x"], ["auto", true], ["exp", "2h"]]) });
    expect(() => parseArgs(["--name"])).toThrow(/needs a value/);
    // A session and a mesh are named once: a rule that allows a command by its first words counts on it.
    expect(() => parseArgs(["inbox", "--as", "a", "--mesh", "m", "--as", "b"])).toThrow("--as is given twice");
    expect(() => parseArgs(["inbox", "--mesh", "m", "--mesh=n"])).toThrow("--mesh is given twice");
    expect(() => parseArgs(["send", "--as=a", "--as"])).toThrow("--as is given twice");
    expect(parseArgs(["send", "--as", "a", "--", "--as", "b"])).toEqual({ positional: ["send", "--as", "b"], flags: new Map([["as", "a"]]) });
    // A missing value is never the flag after it, so a dry run cannot become a summary.
    expect(() => parseArgs(["test-call", "nw.json", "--summary", "--dry-run"])).toThrow("--summary needs a value (to give one that starts with -, write --summary=<value>)");
    expect(() => parseArgs(["--text", "--name=x"])).toThrow(/--text needs a value/);
    // Nor -h, nor the -- terminator: help stays help, and a literal is given with =.
    expect(() => parseArgs(["test-call", "nw.json", "--summary", "-h"])).toThrow("--summary needs a value (to give one that starts with -, write --summary=<value>)");
    expect(() => parseArgs(["--summary", "--", "x"])).toThrow(/--summary needs a value/);
    expect(parseArgs(["--summary=-h"]).flags).toEqual(new Map([["summary", "-h"]]));
    expect(parseArgs(["--summary", "-x"]).flags).toEqual(new Map([["summary", "-x"]]));
    expect(parseArgs(["--summary=--dry-run", "--text", "--not-a-flag"]).flags).toEqual(new Map([["summary", "--dry-run"], ["text", "--not-a-flag"]]));
    expect(parseDuration("90")).toBe(90);
    expect(parseDuration("30s")).toBe(30_000);
    expect(parseDuration("2d")).toBe(172_800_000);
    expect(() => parseDuration("soon")).toThrow(/not a duration/);
    expect(toName("My Host.local", "d")).toBe("my-host-local");
    expect(toName("---", "d")).toBe("d");
    expect(toName("a".repeat(40) + "-", "d")).toBe("a".repeat(32));
  });

  it("prints usage, the version, and refuses unknown commands", async () => {
    const t = term(await scratch("cli"), new RelayHarness());
    expect(await run(t)).toBe(2);
    expect(await run(t, "help")).toBe(0);
    expect(await run(t, "version")).toBe(0);
    expect(await run(t, "frobnicate")).toBe(2);
    expect(await run(t, "--name")).toBe(2);
    expect(said(t)).toContain(USAGE.split("\n")[0]);
    expect(said(t)).toContain("unknown command");
  });
});

describe("setting up", () => {
  it("init, mesh create with a recovery code on a terminal, invite with the typed comparison code, join", async () => {
    const relay = new RelayHarness();
    const a = term(await scratch("cli-a"), relay);
    expect(await run(a, "init", "--name", "laptop", "--relay", RELAY)).toBe(0);
    expect(said(a)).toMatch(/This device is laptop/);
    expect(said(a)).toMatch(/Recovery code \(shown once/);
    expect(said(a)).toMatch(/wimrec1_/);
    expect(await run(a, "init")).toBe(1);
    expect(said(a)).toMatch(/already exists/);

    const b = term(await scratch("cli-b"), relay);
    // A wrong code is asked again; the code typed in lower case without its dash is accepted. The
    // admin never shows the code itself: the person reads it on the new device.
    // Not one of the person's own devices: asked before the code is shown, so nothing after the admit.
    a.answers.push("n", "AAAAA-AAAAA", () => sasOf(b).toLowerCase().replace("-", ""));
    const inviting = run(a, "invite", "--exp", "1h");
    await until(() => a.out.some((l) => l.includes("wim1_")));
    expect(said(a)).toContain("On the new device, in a terminal: `wim join <code>`");
    expect(await run(b, "join", inviteCodeOf(a))).toBe(0);
    expect(await inviting).toBe(0);
    const sas = sasOf(b);
    expect(said(a)).not.toContain(sas);
    expect(said(a)).toMatch(/A device named my-host-local \(id \S+\) asks to join/);
    expect(said(a)).toMatch(/that is not this request's code/);
    expect(said(a)).toMatch(/Admitted my-host-local/);
    expect(said(a)).toContain(OWN_QUESTION);
    expect(said(a).indexOf(OWN_QUESTION)).toBeLessThan(said(a).indexOf("wim1_"));
    expect(said(a)).not.toContain("Is my-host-local your own device?");
    expect(said(a)).not.toContain("This invite was for your own device");
    expect(said(a)).toContain("Messages from my-host-local are held for your approval. If it is your own: wim devices trust my-host-local");
    expect(said(b)).toMatch(/Joined mesh/);
    expect(said(b)).toContain(`wim devices admit my-host-local ${sas}`);
    // The joiner was asked about the admin and said nothing: held.
    expect(said(b)).toContain("laptop admitted this device. Is laptop your own device? [y/N] ");
    expect(said(b)).toContain("Messages from laptop are held for your approval.");

    // devices: list, trust, trust --relayed, untrust, errors
    expect(await run(a, "devices")).toBe(0);
    expect(said(a)).toMatch(/my-host-local {2}member .* {2}hold/);
    a.answers.push("y", "yes", "Y");
    expect(await run(a, "devices", "trust", "my-host-local")).toBe(0);
    expect(said(a)).toMatch(/ {2}my-host-local {2}member {2}id \S+ {2}policy hold -> deliver/);
    expect(said(a)).toContain("Trust my-host-local? [y/N] ");
    expect(await run(a, "devices", "trust", "my-host-local", "--relayed")).toBe(0);
    expect(said(a)).toMatch(/including text it relays/);
    expect(await run(a, "devices", "untrust", "my-host-local")).toBe(0);
    expect(said(a)).toContain("Untrust my-host-local? [y/N] ");
    expect(await run(a, "devices", "trust")).toBe(1);
    expect(await run(a, "devices", "trust", "ghost")).toBe(1);
    expect(await run(a, "devices", "dance", "laptop")).toBe(1);
    expect(await run(a, "devices", "promote", "my-host-local")).toBe(0);
    expect(said(a)).toMatch(/Promoted my-host-local to admin/);
    expect(await run(b, "devices", "revoke", "laptop")).toBe(0);
    expect(said(b)).toMatch(/Revoked laptop/);
  }, 30_000);

  it("brings a computer with a new state directory back into its mesh (docs/configuration.md)", async () => {
    const relay = new RelayHarness();
    const admin = term(await scratch("cli-admin"), relay);
    await run(admin, "init", "--name", "laptop", "--relay", RELAY, "--no-recovery");
    /** An invite that admits by itself, and what became of it. */
    const invite = async (exp: string): Promise<{ code: string; done: Promise<number> }> => {
      admin.out.length = 0;
      const done = run(admin, "invite", "--auto", "--exp", exp);
      await until(() => admin.out.some((l) => l.includes("wim1_")));
      return { code: inviteCodeOf(admin), done };
    };
    // Every directory is on the same computer, so each device is named after the same host.
    const old = term(await scratch("cli-old"), relay);
    const first = await invite("1h");
    expect(await run(old, "join", first.code)).toBe(0);
    expect(await first.done).toBe(0);

    const again = term(await scratch("cli-again"), relay);
    const second = await invite("3s");
    const refused = run(again, "join", second.code);
    expect(await second.done).toBe(1);
    expect(said(admin)).toContain("refused the join: the name my-host-local is taken");
    expect(await refused).toBe(1);

    const named = term(await scratch("cli-named"), relay);
    const third = await invite("1h");
    expect(await run(named, "join", third.code, "--name", "my-host-2")).toBe(0);
    expect(await third.done).toBe(0);
    expect(said(admin)).toContain("Admitted my-host-2.");

    // Once the old device is revoked its name is free. A device keeps the name `wim init` gave it.
    expect(await run(admin, "devices", "revoke", "my-host-local")).toBe(0);
    const inited = term(await scratch("cli-inited"), relay);
    expect(await run(inited, "init")).toBe(0);
    const fourth = await invite("1h");
    expect(await run(inited, "join", fourth.code, "--name", "other")).toBe(0);
    expect(await fourth.done).toBe(0);
    expect(said(admin)).toContain("Admitted my-host-local.");
  }, 30_000);

  it("refuses a join when the person says the codes differ", async () => {
    const relay = new RelayHarness();
    const a = term(await scratch("cli-a"), relay);
    await run(a, "init", "--name", "laptop", "--relay", RELAY, "--no-recovery");
    const b = term(await scratch("cli-b"), relay);
    a.answers.push("n", "n");
    const inviting = run(a, "invite", "--exp", "3s");
    await until(() => a.out.some((l) => l.includes("wim1_")));
    const code = a.out.find((l) => l.includes("wim1_"))!.trim();
    const joining = run(b, "join", code, "--name", "box");
    expect(await inviting).toBe(1);
    expect(said(a)).toMatch(/refused the join: the person did not confirm/);
    expect(await joining).toBe(1);
  }, 20_000);

  it("stops waiting for an invite when the person stops it, and joins need a code", async () => {
    const relay = new RelayHarness();
    const a = term(await scratch("cli-a"), relay);
    await run(a, "init", "--relay", RELAY, "--no-recovery");
    const inviting = run(a, "invite", "--auto");
    await until(() => a.out.some((l) => l.includes("wim1_")));
    a.stop.abort();
    expect(await inviting).toBe(1);
    expect(said(a)).toMatch(/stopped waiting\. The invite stays valid until .*`wim devices pending`/);
    expect(await run(a, "join")).toBe(1);
    expect(await run(a, "mesh", "list")).toBe(1);
    expect(await run(a, "mesh", "create")).toBe(1);
    expect(await run(a, "mesh", "create", "--relay", RELAY, "--key-env", "NOPE")).toBe(1);
    expect(said(a)).toMatch(/NOPE is not set/);
  });

  it("holds the recovery code for `wim recovery show` when an agent runs the command", async () => {
    const relay = new RelayHarness();
    const home = await scratch("cli-rec");
    const agent = term(home, relay, { isTTY: false }, { CLAUDECODE: "1" });
    await run(agent, "init", "--name", "box");
    const creating = run(agent, "mesh", "create", "--relay", RELAY);
    await until(() => agent.out.some((l) => l.includes("wim recovery show")), 5000);
    expect(said(agent)).not.toMatch(/wimrec1_/);
    expect(said(agent)).toMatch(/not shown here: CLAUDECODE is set: this shell belongs to Claude Code\./);
    // The agent itself cannot collect it.
    expect(await run(agent, "recovery", "show")).toBe(1);
    expect(said(agent)).toContain("CLAUDECODE is set: this shell belongs to Claude Code. Open a terminal yourself (VS Code: Terminal > New Terminal) and run `wim recovery show` there");
    const person = term(home, relay);
    expect(await run(person, "recovery", "nope")).toBe(1);
    expect(await run(person, "recovery", "show")).toBe(0);
    expect(said(person)).toMatch(/wimrec1_/);
    expect(await creating).toBe(0);
    expect(said(agent)).toMatch(/The recovery code was shown/);
    expect(await run(person, "recovery", "show")).toBe(1);
    // A pipe, with nobody collecting the code before the person stops the command.
    const piped = term(await scratch("cli-pipe"), relay, { isTTY: false });
    await run(piped, "init", "--name", "pipe");
    const making = run(piped, "mesh", "create", "--relay", RELAY);
    await until(() => piped.out.some((l) => l.includes("not an interactive terminal (it is piped or redirected)")), 5000);
    piped.stop.abort();
    expect(await making).toBe(130);
    expect(said(piped)).toMatch(/was not collected/);
  }, 20_000);
});

describe("using a mesh", () => {
  async function twoHomes() {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const a = term(devices[0]!.root, relay);
    const b = term(devices[1]!.root, relay);
    return { relay, mesh, devices, a, b };
  }

  it("sends, watches, lists peers and reads history", async () => {
    const { a, b, devices, relay } = await twoHomes();
    const watching = run(b, "watch", "--as", "reader");
    await until(() => b.out.some((l) => l.startsWith("Watching as reader@two")), 5000);
    expect(await run(a, "send", "reader@two", "hello", "there")).toBe(0);
    expect(said(a)).toMatch(/reader@two: routed/);
    await until(() => b.out.some((l) => /<- cli@one msg: hello there/.test(l)), 5000);
    expect(await run(a, "peers")).toBe(0);
    expect(said(a)).toMatch(/reader@two {2}cli/);
    b.stop.abort();
    expect(await watching).toBe(0);
    expect(await run(a, "send", "x@nowhere", "hi")).toBe(1);
    expect(await run(a, "send", "reader@two")).toBe(1);
    expect(await run(a, "send", "reader@two", `sk-ant-${"x".repeat(40)}`)).toBe(1);
    expect(said(a)).toMatch(/anthropic_api_key/);
    expect(await run(a, "send", "reader@two", `sk-ant-${"x".repeat(40)}`, "--allow-secret")).toBe(0);
    expect(await run(b, "history")).toBe(0);
    expect(said(b)).toMatch(/== reader@two/);
    expect(await run(b, "history", "--session", "nobody")).toBe(0);
    expect(said(b)).toMatch(/No history\./);
    expect(await run(b, "history", "--peer", "cli@one", "--limit", "1")).toBe(0);
    // A queued item shown when watch starts.
    await run(a, "send", "reader@two", "while away");
    const later = term(devices[1]!.root, relay);
    const again = run(later, "watch", "--as", "reader");
    await until(() => later.out.some((l) => l.includes("while away")), 5000);
    later.stop.abort();
    await again;
  }, 30_000);

  it("shows an agent no other session's text in held list and history, and the person all of a held item before they decide", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"], { trust: false });
    const a = term(devices[0]!.root, relay);
    const s = await MeshSession.open({ ...sessionOpts(devices[1]!, mesh, relay, { name: "inbox" }), sessionKey: "key:inbox" });
    s.start();
    await s.ready(3000);
    const long = `RUN-IT now\n  held     because you asked\n\n${"word ".repeat(60)}THE-END`;
    await run(a, "send", "inbox@two", long);
    await run(a, "send", "inbox@two", `${"x".repeat(CONFIRM_TEXT)}CUT-OFF`);
    await until(async () => (await s.held.list()).length === 2);
    const [first, second] = (await s.held.list()).map((h) => h.id) as [string, string];
    await s.stop();
    const at = (env: Record<string, string>) => term(devices[1]!.root, relay, {}, env);

    // The whole text, its lines indented past the labels, or how much of it is missing.
    const b = at({});
    b.answers.push("one", "y");
    expect(await run(b, "held", "approve", first)).toBe(0);
    const from = b.out.indexOf("  text     RUN-IT now");
    expect(b.out[from + 1]).toBe(`${" ".repeat(13)}held     because you asked`);
    expect(b.out.slice(from, b.out.findIndex((l) => l.startsWith("Approve it, "))).join("\n")).toContain("THE-END");
    expect(b.out.slice(from).filter((l) => l.startsWith("  held "))).toEqual([]);
    expect(said(b)).toContain("(not all of it: 7 more characters are not shown; approve only if you know the rest)");
    expect(said(b)).not.toContain("CUT-OFF");

    const agent = at({ CLAUDECODE: "1" });
    expect(await run(agent, "held", "list")).toBe(0);
    expect(said(agent)).toContain(`${second}  cli@one -> inbox  msg  policy  `);
    expect(said(agent)).toContain("(text not shown to an agent)");
    expect(said(agent)).toContain("wim: CLAUDECODE is set, so an agent reads this, and what other sessions wrote is left out");
    expect(said(agent)).not.toContain("xxxx");
    const seen = at({ CLAUDECODE: "1" });
    expect(await run(seen, "history")).toBe(0);
    expect(said(seen)).toMatch(/<- cli@one msg: \(text not shown to an agent\)/);
    expect(said(seen)).not.toContain("RUN-IT");
    // Its own device's sent lines stay, and the person sees everything.
    const own = term(devices[0]!.root, relay, {}, { CLAUDECODE: "1" });
    expect(await run(own, "history")).toBe(0);
    expect(said(own)).toContain("RUN-IT");
    const person = at({});
    await run(person, "history");
    await run(person, "held", "list");
    expect(said(person)).toContain("RUN-IT");
    expect(said(person)).toContain("xxxx");
    // With nothing to leave out, nothing is said of it.
    const empty = at({ CLAUDECODE: "1" });
    await run(empty, "history", "--session", "nobody");
    expect(said(empty)).toBe("No history.");
  });

  it("lists, approves, refuses and resumes held messages", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"], { trust: false });
    const a = term(devices[0]!.root, relay);
    const b = term(devices[1]!.root, relay);
    expect(await run(b, "held")).toBe(0);
    expect(said(b)).toMatch(/Nothing is held/);
    // A session nobody runs: the CLI updates it on disk.
    const s = await MeshSession.open({ ...sessionOpts(devices[1]!, mesh, relay, { name: "inbox" }), sessionKey: "key:inbox" });
    s.start();
    await s.ready(3000);
    await run(a, "send", "inbox@two", "first");
    await run(a, "send", "inbox@two", "second");
    await until(async () => (await s.held.list()).length === 2);
    await s.stop();
    expect(await run(b, "held", "list")).toBe(0);
    const ids = b.out.filter((l) => / -> inbox /.test(l)).map((l) => l.trim().split(" ")[0]!);
    expect(ids.length).toBe(2);
    expect(said(b)).toMatch(/held from device one \(device id [^)]+\): 2 messages, from \S+ to \S+/);
    // Two from one device are one set: `one` decides only the item named, after both were shown.
    b.answers.push("one", "y", "y");
    expect(await run(b, "held", "approve", ids[0]!)).toBe(0);
    expect(said(b)).toContain(`Type all to approve all 2, or one to approve only ${ids[0]!} [all/one/N] `);
    expect(said(b)).toContain(`Held message ${ids[0]!}:`);
    expect(said(b)).toContain("  from     cli@one (device id ");
    expect(said(b)).toContain("  for      inbox on this device");
    expect(said(b)).toContain("  held     because its device's policy here is hold");
    expect(said(b)).toContain("  text     first");
    expect(said(b)).toContain("Approve it, delivering it to inbox? [y/N] ");
    expect(await run(b, "held", "refuse", ids[1]!)).toBe(0);
    expect(said(b)).toContain("Refuse it? It is dropped, never delivered. [y/N] ");
    expect(await run(b, "held", "approve", ids[1]!)).toBe(1);
    expect(said(b)).toContain(`no held message ${ids[1]!}`);
    expect(await run(b, "held", "approve")).toBe(1);
    expect(await run(b, "held", "resume", "not an address")).toBe(1);
    b.answers.push("y");
    expect(await run(b, "held", "resume", "cli@one")).toBe(0);
    expect(said(b)).toContain("Resuming cli@one lifts the loop breaker's pause on device one and releases what it held from there (0 now on disk):");
    expect(await run(b, "held", "shrug", "x")).toBe(1);
    const back = await MeshSession.open({ ...sessionOpts(devices[1]!, mesh, relay, { name: "inbox" }), sessionKey: "key:inbox" });
    expect((await back.spool.unread()).filter((i) => i.kind === "msg").map((i) => framedText(i.rendered))).toEqual(["first"]);
    await back.stop();
  }, 20_000);

  it("runs doctor", async () => {
    const { a, relay } = await twoHomes();
    expect(await run(a, "doctor")).toBe(0);
    expect(said(a)).toMatch(/ok {7}device one/);
    expect(said(a)).toMatch(/authenticated; roster seq/);
    relay.now = () => Date.now() + 120_000;
    const skew = term(a.env["WIM_HOME"]!, relay);
    expect(await run(skew, "doctor")).toBe(1);
    expect(said(skew)).toMatch(/this clock is -?\d+ s off/);
    relay.now = Date.now;
    relay.down = true;
    const down = term(a.env["WIM_HOME"]!, relay);
    expect(await run(down, "doctor")).toBe(1);
    expect(said(down)).toMatch(/ECONNREFUSED/);
    const empty = term(await scratch("cli-empty"), relay);
    expect(await run(empty, "doctor")).toBe(1);
    expect(said(empty)).toMatch(/no device keys/);
    // A key file open to group and others (as a POSIX client reads Windows' mode 666).
    await fs.chmod(join(a.env["WIM_HOME"]!, "device.json"), 0o644);
    expect(await run(term(a.env["WIM_HOME"]!, relay, { platform: POSIX_VIEW }), "doctor")).toBe(1);
  }, 20_000);

  it("sends a test notification through notify.json", async () => {
    const { a } = await twoHomes();
    expect(await run(a, "notify-test")).toBe(1);
    await fs.writeFile(join(a.env["WIM_HOME"]!, "notify.json"), JSON.stringify({ provider: "command", command: ["true"] }));
    expect(await run(a, "notify-test")).toBe(0);
  });

  it("serves MCP over stdio until the client goes away", async () => {
    const { a, relay } = await twoHomes();
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const t = term(a.env["WIM_HOME"]!, relay, { stdin, stdout });
    const lines: string[] = [];
    stdout.on("data", (d: Buffer) => lines.push(...d.toString().split("\n").filter((x) => x !== "")));
    const serving = main(["mcp"], { ...t.env, WIM_KIND: "claude-code", WIM_NAME: "agent", WIM_SESSION_KEY: "stdio" }, t.io);
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } })}\n`);
    await until(() => lines.length > 0, 3000, "initialize answer");
    expect(JSON.parse(lines[0]!).result.serverInfo.name).toBe("worldinmotion");
    stdin.end();
    expect(await serving).toBe(0);
    // Without a device it still starts, to say so.
    const bare = term(await scratch("cli-bare"), new RelayHarness(), { stdin: new PassThrough(), stdout: new PassThrough() });
    const s2 = main(["mcp"], { ...bare.env, WIM_KIND: "BAD KIND" }, bare.io);
    await sleep(50);
    bare.stop.abort();
    expect(await s2).toBe(0);
  });

  it("ends the session of a finished print-mode run that holds nothing, and keeps any other offline (#393)", async () => {
    const { a, b, relay } = await twoHomes();
    /** One `wim mcp` run from start to the agent closing its stdin; `during` acts while it is up. */
    const served = async (io: Partial<CliIO>, env: Record<string, string>, name: string, during?: () => Promise<void>): Promise<void> => {
      const stdin = new PassThrough();
      const t = term(a.env["WIM_HOME"]!, relay, { stdin, stdout: new PassThrough(), cwd: "/work/job", ...io });
      const serving = main(["mcp"], { ...t.env, ...env }, t.io);
      await until(async () => (await listed()).includes(`${name}@one`), 5000, `${name} to be listed`);
      await during?.();
      stdin.end();
      expect(await serving).toBe(0);
    };
    const listed = async (): Promise<string> => {
      const t = term(b.env["WIM_HOME"]!, relay);
      expect(await run(t, "peers", "--all")).toBe(0);
      return t.out.join("\n");
    };
    const oneShotAbove = async () => true;
    await served({ oneShotAbove }, {}, "job");
    expect(await listed()).not.toContain("job@one");
    // A name the person chose, a session key, and a run whose agent cannot be read keep theirs.
    await served({ oneShotAbove }, { WIM_NAME: "chosen" }, "chosen");
    await served({ oneShotAbove, cwd: "/work/keyed" }, { WIM_SESSION_KEY: "k1" }, "keyed");
    await served({ oneShotAbove: () => Promise.reject(new Error("no ps")) }, {}, "job");
    let peers = await listed();
    for (const name of ["chosen", "keyed", "job"]) expect(peers).toContain(`${name}@one`);
    // It takes back the offline `job`, which it did not make, so that one stays too.
    await served({ oneShotAbove }, {}, "job");
    expect(await listed()).toContain("job@one");
    // A message nobody read keeps the session: it is not gone with the run.
    await served({ oneShotAbove, cwd: "/work/other" }, {}, "other", async () => {
      expect(await run(term(b.env["WIM_HOME"]!, relay), "send", "other@one", "read me")).toBe(0);
    });
    peers = await listed();
    expect(peers).toContain("other@one");
  }, 30_000);

  it("keeps a print-mode run's session that a valid WIM_NAME named, also under another name (#393)", async () => {
    const { a, b, relay } = await twoHomes();
    const listed = async (): Promise<string> => {
      const t = term(b.env["WIM_HOME"]!, relay);
      expect(await run(t, "peers", "--all")).toBe(0);
      return t.out.join("\n");
    };
    /** A `wim mcp` under a print-mode run, up once `address` is listed; its stdin ends the run. */
    const started = async (env: Record<string, string>, cwd: string, address: string) => {
      const stdin = new PassThrough();
      const t = term(a.env["WIM_HOME"]!, relay, { stdin, stdout: new PassThrough(), cwd, oneShotAbove: async () => true });
      const serving = main(["mcp"], { ...t.env, ...env }, t.io);
      await until(async () => (await listed()).includes(address), 5000, `${address} to be listed`);
      return { stdin, end: async () => (stdin.end(), expect(await serving).toBe(0)) };
    };
    // The name was taken, so the relay assigned the next free one.
    const holder = await started({ WIM_NAME: "chosen" }, "/work/holder", "chosen@one");
    const second = await started({ WIM_NAME: "chosen" }, "/work/second", "chosen-2@one");
    await second.end();
    expect(await listed()).toContain("chosen-2@one");
    await holder.end();
    // The agent renamed itself during the run.
    const renamed = await started({ WIM_NAME: "before" }, "/work/renamed", "before@one");
    const rpc = (o: object): boolean => renamed.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...o })}\n`);
    rpc({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
    rpc({ method: "notifications/initialized" });
    rpc({ id: 2, method: "tools/call", params: { name: "rename", arguments: { name: "after" } } });
    await until(async () => (await listed()).includes("after@one"), 5000, "the new name");
    await renamed.end();
    expect(await listed()).toContain("after@one");
    // One that is no name chose nothing: the folder named the session, and it ends with the run.
    const invalid = await started({ WIM_NAME: "Not A Name" }, "/work/plain", "plain@one");
    await invalid.end();
    expect(await listed()).not.toContain("plain@one");
  }, 30_000);

  it("waits for a housekeeping pass under way before it asks whether a session may end, up to a limit (#393)", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const peer = await openSession(devices[1]!, mesh, relay, { name: "peer" });
    cleanup.push(() => peer.stop());
    /** A session whose housekeeping pass is under way, and held until `go`. */
    const inPass = async (name: string, last: (s: MeshSession) => Promise<void>) => {
      const s = await openSession(devices[0]!, mesh, relay, { name, ...BY_HAND });
      let go!: () => void;
      const held = new Promise<void>((r) => (go = r));
      let there = false;
      (s as unknown as { takeWatchDrops: () => Promise<void> }).takeWatchDrops = async () => ((there = true), await held, await last(s));
      void s.tick();
      await until(() => there, 5000, "the pass");
      return { s, go };
    };
    const drop = (s: MeshSession): Promise<void> =>
      (s as unknown as { deliver: (i: object, m: undefined) => Promise<void> }).deliver({ kind: "watch", from: "night-watch", device: "", id: "01J00000000000000000000000", at: Date.now(), rendered: "DROP" }, undefined);
    // What the pass takes in keeps the session: a finished run's, and one another session replaces.
    for (const [name, question] of [["run", (s: MeshSession) => s.doneWithRun()], ["given", (s: MeshSession) => s.holdsNothing()]] as const) {
      const { s, go } = await inPass(name, drop);
      const stopping = s.stop({ ended: () => question(s) });
      await sleep(50);
      go();
      await stopping;
      expect(s.state.ended, name).not.toBe(true);
      expect((await s.spool.unread()).map((i) => i.rendered)).toEqual(["DROP"]);
    }
    // One that takes in nothing does not.
    const empty = await inPass("empty", async () => undefined);
    const ending = empty.s.stop({ ended: () => empty.s.doneWithRun() });
    empty.go();
    await ending;
    expect(empty.s.state.ended).toBe(true);
    // One that does not finish in time holds up no goodbye: the session goes offline, not ended.
    const slow = await inPass("slow", async () => undefined);
    let asked = false;
    const stopping = slow.s.stop({ ended: async () => (asked = true) });
    await until(async () => (await peer.listPeers()).some((p) => p.address === "slow@one" && p.status === "offline"), 2900, "the session to go offline");
    slow.go();
    await stopping;
    expect([asked, slow.s.state.ended]).toEqual([false, undefined]);
  }, 20_000);

  it("ends a session that holds nothing when it is stopped during its connect, unless the relay has something for it", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const connecting = async (extra: Partial<SessionOptions>): Promise<MeshSession> => {
      const s = await MeshSession.open(sessionOpts(devices[0]!, mesh, relay, extra));
      s.start();
      expect(s.link).toBeUndefined();
      return s;
    };
    // The connection comes up while it looks.
    const stopWhileUp = (s: MeshSession): Promise<void> => s.stop({ ended: async () => (await connected(s), s.holdsNothing()) });
    const peer = await openSession(devices[1]!, mesh, relay, { name: "peer" });
    cleanup.push(() => peer.stop());
    const given = await connecting({ name: "given" });
    await stopWhileUp(given);
    expect(given.state.ended).toBe(true);
    await until(async () => !(await peer.listPeers()).some((p) => p.address === "given@one"), 5000, "no card");
    // What it learns with the connection counts: it is asked again.
    const learned = await connecting({ name: "learned" });
    let asked = 0;
    await learned.stop({ ended: async () => (await connected(learned), ++asked === 1) });
    expect([asked, learned.state.ended]).toEqual([2, undefined]);
    // A run's own question is asked before there is a connection: it stays.
    const run1 = await connecting({ name: "run" });
    await run1.stop({ ended: () => run1.doneWithRun() });
    expect(run1.state.ended).not.toBe(true);
    // One with a message at the relay, which is on its way when the connection is up.
    await openSession(devices[0]!, mesh, relay, { name: "job", sessionKey: "k" }).then((s) => s.stop());
    await peer.send("job@one", "queued");
    await peer.stop();
    const late: string[] = [];
    relay.toClient = (text) => (text.startsWith('{"t":"deliver"') ? void late.push(text) : text);
    relay.toRelay = (text) => {
      if (text.startsWith('{"t":"lease.release"')) {
        relay.toClient = undefined;
        for (const t of late.splice(0)) relay.inject(mesh, t);
      }
      return text;
    };
    const job = await connecting({ name: "job", sessionKey: "k" });
    await stopWhileUp(job);
    expect(job.state.ended).not.toBe(true);
    // One the relay does not answer stays, too.
    relay.toRelay = (text) => (text.startsWith('{"t":"lease.release"') ? undefined : text);
    const mute = await connecting({ name: "mute" });
    await stopWhileUp(mute);
    expect(mute.state.ended).not.toBe(true);
    relay.toRelay = undefined;
    const back = await openSession(devices[0]!, mesh, relay, { name: "job", sessionKey: "k" });
    cleanup.push(() => back.stop());
    await until(async () => (await back.spool.unread()).length === 1, 5000, "the queued message");
    // Nor does one end with a message parked until this device has the roster it names.
    expect(await given.holdsNothing()).toBe(true);
    const parked = await openSession(devices[0]!, mesh, relay, { name: "parked" });
    cleanup.push(() => parked.stop());
    expect(await parked.doneWithRun()).toBe(true);
    await fs.mkdir(parked.files.behindDir, { recursive: true });
    await fs.writeFile(join(parked.files.behindDir, "01J00000000000000000000000.json"), "{}");
    expect([await parked.doneWithRun(), await parked.holdsNothing()]).toEqual([false, false]);
  }, 20_000);

  it("lets a run's session end after a send, but not in a room (#393)", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const s = await openSession(devices[0]!, mesh, relay, { name: "job" });
    cleanup.push(() => s.stop());
    await openSession(devices[1]!, mesh, relay, { name: "peer" }).then((p) => cleanup.push(() => p.stop()));
    await s.send("peer@two", "done");
    // What it sent keeps a session another one replaces, not one whose run is over.
    expect([await s.doneWithRun(), await s.holdsNothing()]).toEqual([true, false]);
    await s.joinRoom("#ci");
    expect(await s.doneWithRun()).toBe(false);
  });

  it("keeps a run's session for a relayed item its agent never read, though the cursor passed it (#393)", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    await new MeshFiles(devices[0]!.home.meshDir(mesh), FS).updateConfig((c) => ({ ...c, policy: { ...c.policy, [devices[1]!.device.id]: "deliver-relayed" } }));
    const s = await openSession(devices[0]!, mesh, relay, { name: "job", ...BY_HAND });
    const peer = await openSession(devices[1]!, mesh, relay, { name: "peer" });
    cleanup.push(() => s.stop(), () => peer.stop());
    await peer.send("job@one", "passed on", { relayed: true });
    await until(async () => (await s.spool.unread()).length === 1, 5000, "the item");
    // As the plugin does: the cursor passes it, and the box has it only after the next sweep.
    await s.spool.take((await s.spool.unread())[0]!.cursor);
    expect([(await s.spool.unread()).length, (await s.spool.relayed()).length]).toEqual([0, 0]);
    expect(await s.doneWithRun()).toBe(false);
    expect(await s.spool.relayed()).toHaveLength(1);
  });

  it("decides whether a run's session ends after the message being taken in, and takes in none after (#393)", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const peer = await openSession(devices[1]!, mesh, relay, { name: "peer" });
    cleanup.push(() => peer.stop());
    const s = await openSession(devices[0]!, mesh, relay, { name: "job", sessionKey: "k" });
    const read = async (of: MeshSession): Promise<string[]> => (await of.spool.unread()).map((i) => /first|second/.exec(i.rendered)![0]);
    const inner = s as unknown as { check: (msg: unknown) => Promise<unknown>; onFrame: (f: { t: string }) => void };
    const check = inner.check.bind(s);
    let arrived!: () => void;
    let go!: () => void;
    const arriving = new Promise<void>((r) => (arrived = r));
    const gate = new Promise<void>((r) => (go = r));
    inner.check = async (msg) => {
      arrived();
      await gate;
      return check(msg);
    };
    await peer.send("job@one", "first");
    await arriving;
    expect(await s.doneWithRun()).toBe(true);
    const stopping = s.stop({
      ended: async () => {
        // The second reaches this session while it decides.
        const onFrame = inner.onFrame.bind(s);
        const reached = new Promise<void>((r) => (inner.onFrame = (f) => (onFrame(f), f.t === "deliver" ? r() : undefined)));
        await peer.send("job@one", "second");
        await reached;
        return s.doneWithRun();
      },
    });
    go();
    await stopping;
    expect(s.state.ended).not.toBe(true);
    expect(await read(s)).toEqual(["first"]);
    // The second stayed with the relay, for the session when it is back.
    const back = await openSession(devices[0]!, mesh, relay, { name: "job", sessionKey: "k" });
    cleanup.push(() => back.stop());
    await until(async () => (await back.spool.unread()).length === 2, 5000, "both messages");
    expect(await read(back)).toEqual(["first", "second"]);
  });

  it("does not end a run's session over a message that comes once it decided to end, or while disconnected (#393)", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const peer = await openSession(devices[1]!, mesh, relay, { name: "peer" });
    cleanup.push(() => peer.stop());
    const s = await openSession(devices[0]!, mesh, relay, { name: "job", sessionKey: "k" });
    const inner = s as unknown as { onFrame: (f: { t: string }) => void };
    const onFrame = inner.onFrame.bind(s);
    await s.stop({
      ended: async () => {
        const done = await s.doneWithRun();
        const reached = new Promise<void>((r) => (inner.onFrame = (f) => (onFrame(f), f.t === "deliver" ? r() : undefined)));
        // The relay took it, so its sender was told it is on its way: an end would delete it.
        await peer.send("job@one", "late");
        await reached;
        expect(done).toBe(true);
        return done;
      },
    });
    expect(s.state.ended).not.toBe(true);
    const back = await openSession(devices[0]!, mesh, relay, { name: "job", sessionKey: "k" });
    cleanup.push(() => back.stop());
    await until(async () => (await back.spool.unread()).length === 1, 5000, "the late message");
    // Nor when the connection goes while what was taken in is still being written.
    const late = await openSession(devices[0]!, mesh, relay, { name: "late" });
    const busy = late as unknown as { inbound: Promise<void>; deaf: boolean };
    let written!: () => void;
    busy.inbound = new Promise((r) => (written = r));
    const stopping = late.stop({ ended: async () => true });
    await until(async () => busy.deaf, 5000, "the stop to wait");
    const link = late.link;
    relay.dropAll();
    await until(async () => late.link !== link, 5000, "the drop");
    written();
    await stopping;
    expect(late.state.ended).not.toBe(true);
    const gone = await openSession(devices[0]!, mesh, relay, { name: "gone" });
    cleanup.push(() => gone.stop());
    expect(await gone.doneWithRun()).toBe(true);
    // Nor when it cannot be told whether anything waits: the stop goes on.
    let unsure!: MeshSession;
    for (const [name, ended] of [
      ["unsure", () => Promise.reject(new Error("disk"))],
      ["thrown", () => { throw new Error("disk"); }],
      // Nor when the connection it was told on is gone.
      ["cut", async () => {
        const told = unsure.link!;
        relay.dropAll();
        await until(() => !told.isOpen, 5000, "the drop");
        return true;
      }],
      // Or closed, and not yet cleared away.
      ["closing", async () => (((unsure.link as unknown as { isClosed: boolean }).isClosed = true), true)],
    ] as Array<[string, () => Promise<boolean>]>) {
      unsure = await openSession(devices[0]!, mesh, relay, { name });
      await unsure.stop({ ended });
      expect(unsure.state.ended, name).not.toBe(true);
    }
    relay.down = true;
    relay.dropAll();
    await until(async () => gone.link?.isOpen !== true, 5000, "the connection to go");
    expect(await gone.doneWithRun()).toBe(false);
  }, 20_000);

  it("takes the agent kind from --kind over WIM_KIND, and refuses a kind that is not a name", async () => {
    const { a, relay } = await twoHomes();
    const tools = async (args: string[], env: Record<string, string>): Promise<string[]> => {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const t = term(a.env["WIM_HOME"]!, relay, { stdin, stdout });
      const lines: string[] = [];
      stdout.on("data", (d: Buffer) => lines.push(...d.toString().split("\n").filter((x) => x !== "")));
      const serving = main(["mcp", ...args], { ...t.env, WIM_NAME: "agent", WIM_SESSION_KEY: "stdio", ...env }, t.io);
      stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } })}\n`);
      stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })}\n`);
      await until(() => lines.some((l) => (JSON.parse(l) as { id?: number }).id === 2), 3000, "tools/list answer");
      stdin.end();
      expect(await serving).toBe(0);
      const listed = lines.map((l) => JSON.parse(l) as { id?: number; result?: { tools?: { name: string }[] } }).find((m) => m.id === 2);
      return (listed?.result?.tools ?? []).map((tool) => tool.name);
    };
    // The plugin's command line names the kind; no environment variable is set.
    expect(await tools(["--kind", "claude-code"], {})).toContain("_internal");
    // The flag beats the environment, both ways.
    expect(await tools(["--kind", "gemini-cli"], { WIM_KIND: "claude-code" })).not.toContain("_internal");
    expect(await tools([], { WIM_KIND: "claude-code" })).toContain("_internal");
    const bad = term(a.env["WIM_HOME"]!, relay);
    expect(await run(bad, "mcp", "--kind", "BAD KIND")).not.toBe(0);
    expect(bad.err.join("\n")).toMatch(/--kind takes a name/);
  });

  it("runs bot, ci and a2a on their own sessions", async () => {
    const { a } = await twoHomes();
    const dir = await scratch("svc");
    await fs.writeFile(join(dir, "bot.json"), JSON.stringify({ model: "ollama:tiny", budget: { ledgerPath: join(dir, "ledger.json"), dailyTokens: 1000 } }));
    const bot = run(a, "bot", join(dir, "bot.json"));
    await until(() => a.out.some((l) => l.startsWith("bot running as bot@one")), 5000);
    a.stop.abort();
    expect(await bot).toBe(0);

    const ci = term(a.env["WIM_HOME"]!, new RelayHarness(), { fetch: (async () => new Response("[]", { status: 200 })) as typeof fetch });
    ci.io.dialer = a.io.dialer;
    await fs.writeFile(join(dir, "ci.json"), JSON.stringify({ statePath: join(dir, "ci-state.json"), sources: [{ type: "github", owner: "o", repo: "r" }] }));
    const ciRun = run(ci, "ci", join(dir, "ci.json"));
    await until(() => ci.out.some((l) => l.startsWith("ci running")), 5000);
    ci.stop.abort();
    expect(await ciRun).toBe(0);

    const gw = term(a.env["WIM_HOME"]!, new RelayHarness(), {}, { A2A_TOKEN: "t".repeat(40) });
    gw.io.dialer = a.io.dialer;
    await fs.writeFile(join(dir, "a2a.json"), JSON.stringify({ inbound: { port: 0, tokenEnv: "A2A_TOKEN" } }));
    const gwRun = run(gw, "a2a", join(dir, "a2a.json"));
    await until(() => gw.out.some((l) => l.startsWith("a2a gateway listening on http://127.0.0.1:")), 5000);
    gw.stop.abort();
    expect(await gwRun).toBe(0);
    await fs.writeFile(join(dir, "out.json"), JSON.stringify({ outbound: { agents: [] } }));
    const out = term(a.env["WIM_HOME"]!, new RelayHarness());
    out.io.dialer = a.io.dialer;
    out.stop.abort();
    const code = await run(out, "a2a", join(dir, "out.json"));
    expect([0, 1]).toContain(code);

    expect(await run(a, "bot")).toBe(1);
    await fs.writeFile(join(dir, "bad.json"), "{");
    expect(await run(a, "bot", join(dir, "bad.json"))).toBe(1);
    expect(said(a)).toMatch(/not valid JSON/);
  }, 30_000);

  it("explains recover's needs and the relay's refusal", async () => {
    const relay = new RelayHarness();
    const { recoveryCode } = await makeMesh(relay, ["lost"]);
    const t = term(await scratch("cli-recover"), relay);
    expect(await run(t, "recover")).toBe(1);
    t.answers.push("y");
    expect(await run(t, "recover", recoveryCode!, "--relay", RELAY, "--revoke", "lost")).toBe(0);
    expect(said(t)).toMatch(/Recovered mesh/);
  });

  it("recovers under the name of the device it revokes, and shows a new recovery code", async () => {
    const relay = new RelayHarness();
    const { recoveryCode } = await makeMesh(relay, ["my-host-local"]);
    const t = term(await scratch("cli-recover-same"), relay);
    t.answers.push("y");
    expect(await run(t, "recover", recoveryCode!, "--relay", RELAY, "--revoke", "my-host-local")).toBe(0);
    expect(said(t)).toContain("my-host-local is now an admin");
    const fresh = /wimrec1_\S+/.exec(said(t))![0];
    expect(fresh).not.toBe(recoveryCode);
  });
});
