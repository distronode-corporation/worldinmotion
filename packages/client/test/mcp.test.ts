// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MeshSession } from "../src/client.ts";
import { LIMITS } from "@worldinmotion/protocol";
import { INTERNAL_TOOLS, PUBLIC_TOOLS, WimMcp, type McpOptions } from "../src/mcp.ts";
import { MeshFiles } from "../src/mesh.ts";
import { ForgottenList } from "../src/forgotten.ts";
import { SessionKeys } from "../src/session.ts";
import { fsOps, listDir, type FsEnv } from "../src/fsx.ts";
import { itemName } from "../src/spool.ts";
import { BY_HAND, cardsSent, FS, LIVE_PID, makeMesh, openSession, pass, RelayHarness, scratch, sessionOpts, sleep, until, type TestDevice } from "./helpers.ts";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f().catch(() => undefined);
});

type Text = { content: Array<{ type: string; text: string }>; isError?: boolean; structuredContent?: Record<string, unknown> };

async function connect(o: Partial<McpOptions> & { device?: TestDevice; mesh?: string; relay?: RelayHarness; name?: string }) {
  const server = new WimMcp({
    channel: false,
    internalTools: true,
    version: "test",
    ...(o.device === undefined ? {} : { session: sessionOpts(o.device, o.mesh!, o.relay!, { name: o.name ?? "agent", kind: "claude-code" }) }),
    ...o,
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const notes: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const client = new Client({ name: "test", version: "1" });
  client.fallbackNotificationHandler = async (n) => void notes.push(n as never);
  await server.server.connect(b);
  await client.connect(a);
  cleanup.push(async () => {
    await client.close();
    await server.close();
  });
  // Plays the plugin: keeps the token `_hello` hands out and sends it on every internal call.
  let token: string | undefined;
  const call = async (name: string, args: Record<string, unknown> = {}, onprogress?: (p: unknown) => void): Promise<Text> => {
    // Internal operations go through the one `_internal` tool, as the plugin calls them.
    const internal = name.startsWith("_");
    const { token: given, ...rest } = args as { token?: string };
    const useToken = "token" in args ? given : token;
    const wire = internal ? { name: "_internal", arguments: { op: name.slice(1), args: rest, ...(useToken === undefined ? {} : { token: useToken }) } } : { name, arguments: args };
    const r = (await client.callTool(wire, CallToolResultSchema, onprogress === undefined ? {} : { onprogress })) as Text;
    if (name === "_hello" && typeof r.structuredContent?.["token"] === "string") token = r.structuredContent["token"] as string;
    return r;
  };
  return { server, client, call, notes };
}

const text = (r: Text): string => r.content.map((c) => c.text).join("\n");

describe("wim mcp", () => {
  it("lists public tools, and internal ones only for the plugin", async () => {
    const { client } = await connect({ setupProblem: "not set up" });
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual([...PUBLIC_TOOLS, ...INTERNAL_TOOLS].map((t) => t.name));
    expect(INTERNAL_TOOLS.map((t) => [t.name, t.description])).toEqual([["_internal", "Internal to the worldinmotion plugin. Do not call."]]);
    // The old names are gone, and an unknown op is refused.
    expect(text((await client.callTool({ name: "_held", arguments: {} }, CallToolResultSchema)) as Text)).toMatch(/unknown tool _held/);
    expect(text((await client.callTool({ name: "_internal", arguments: { op: "nope" } }, CallToolResultSchema)) as Text)).toMatch(/invalid input: op/);
    const direct = new WimMcp({ channel: false, internalTools: true, version: "t" });
    expect((await direct.call("_internal", "not an object", undefined, async () => undefined)).content[0]).toMatchObject({ text: expect.stringMatching(/invalid input: input:/) });
    const plain = await connect({ internalTools: false });
    expect((await plain.client.listTools()).tools.map((t) => t.name)).toEqual(PUBLIC_TOOLS.map((t) => t.name));
    expect(text(await plain.call("_held"))).toMatch(/unknown tool/);
    expect(text(await plain.call("nope"))).toMatch(/unknown tool/);
  });

  it("offers a hosted session (wim run) only inbox, send, reply and peers, and refuses every other tool", async () => {
    // Gemini CLI allows every tool of a server named in --allowed-mcp-server-names without asking,
    // so the hosted server itself offers no more than the four a hosted session allows.
    const { client, call } = await connect({ setupProblem: "not set up", hosted: true });
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["peers", "send", "reply", "inbox"]);
    for (const [name, args] of [["send_file", { to: "a@b", path: "/etc/hosts" }], ["wait", {}], ["history", {}], ["ask", { to: "a@b", task: "t" }], ["rename", { name: "x" }], ["_hello", { claudeSessionId: "c" }]] as const) {
      const r = await call(name, args);
      expect(r.isError).toBe(true);
      expect(text(r)).toBe(`worldinmotion: ${name.startsWith("_") ? "_internal" : name} is not offered in a hosted session (wim run), which offers only inbox, send, reply and peers`);
    }
    // An offered tool runs as anywhere else.
    expect(text(await call("inbox"))).toMatch(/not set up/);
  });

  it("advertises schemas derived from the zod inputs, with the protocol's bounds", async () => {
    const byName = Object.fromEntries(PUBLIC_TOOLS.map((t) => [t.name, t]));
    const props = (name: string): Record<string, Record<string, unknown>> => byName[name]!.inputSchema["properties"] as Record<string, Record<string, unknown>>;
    expect(props("lease")["ttl_s"]).toEqual({ type: "integer", minimum: 1, maximum: 3600 });
    expect(props("lease")["name"]).toEqual({ type: "string", minLength: 1, maxLength: 256 });
    expect(props("ask")["to"]).toEqual({ type: "string", minLength: 1 });
    expect(props("rooms")["limit"]).toEqual({ type: "integer", minimum: 1, maximum: 50 });
    expect(props("send")["to"]!["description"]).toBe("name@device, #room, *, or a list");
    expect(byName["send"]!.inputSchema["required"]).toEqual(["to"]);
    expect(byName["wait"]!.description).toBe("Block until the next item arrives (default 110 s, max 300). For a message addressed to this session by name, its sender may get a read receipt (advisory); none when this device turned them off or the relay does not support them.");
    expect(byName["send_file"]!.description).toContain("at most 25 MiB");
    for (const t of [...PUBLIC_TOOLS, ...INTERNAL_TOOLS]) expect(t.inputSchema["$schema"]).toBeUndefined();
    expect((INTERNAL_TOOLS[0]!.inputSchema["properties"] as Record<string, { enum?: string[] }>)["op"]!.enum).toEqual(["hello", "mode", "peers", "route", "held", "confirm", "leases", "board", "status", "permit", "permit-done"]);
  });

  it("reports a failure that is neither a refusal nor the relay's as the client's own", async () => {
    const relay = new RelayHarness();
    const root = await scratch("nomesh");
    const { devices } = await makeMesh(relay, ["one"]);
    const { call } = await connect({ session: { ...sessionOpts(devices[0]!, "x", relay), mesh: new MeshFiles(join(root, "missing"), FS) } });
    expect(text(await call("peers"))).toMatch(/^worldinmotion: .*mesh\.json does not exist$/);
  });

  it("says why when the device is not set up, and validates input", async () => {
    const { call } = await connect({ setupProblem: "this device is not set up: run `wim init` first" });
    const r = await call("_hello", { claudeSessionId: "abc" });
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/not set up/);
    expect(text(await call("peers"))).toMatch(/not set up/);
    expect(text(await call("send", { to: 3 }))).toMatch(/invalid input: to/);
    const bare = await connect({});
    expect(text(await bare.call("peers"))).toMatch(/is not set up on this device/);
  });

  it("runs the public tools against a mesh", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const peer = await openSession(devices[1]!, mesh, relay, { name: "peer" });
    cleanup.push(() => peer.stop());
    const { call, server, client } = await connect({ device: devices[0]!, mesh, relay, name: "writer" });
    await server.start();
    await server.current!.ready(3000);
    // As from a Claude Code that asks its person first: a trusted device's tasks then arrive as they always did.
    await call("_hello", { claudeSessionId: "w", mode: "default" });
    expect(text(await call("peers"))).toMatch(/^peer@two {2}mcp {2}idle {2}-$/m);
    const sent = await call("send", { to: "peer@two", text: "hi", notify_when_idle: true });
    expect(sent.structuredContent).toMatchObject({ results: [{ to: "peer@two", status: "routed" }], watching: [{ to: "peer@two", until: expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/) }] });
    expect(sent.structuredContent).not.toHaveProperty("watch_note");
    // Without notify_when_idle a send says nothing of watches.
    expect((await call("send", { to: "peer@two", text: "plain" })).structuredContent).not.toHaveProperty("watching");
    // With no text (or empty text), a send only arms: nothing goes to the peer.
    await until(async () => (await peer.spool.unread()).some((i) => i.rendered.includes("plain")));
    const before = (await peer.spool.unread()).length;
    expect((await call("send", { to: ["w0@two", "#room"], notify_when_idle: true })).structuredContent).toEqual({
      watching: [{ to: "w0@two", until: expect.any(String) }],
      watch_note: "Idle notices are for name@device only, so none is armed for #room.",
    });
    expect((await call("send", { to: "w1@two", text: "", notify_when_idle: true })).structuredContent).toEqual({ watching: [{ to: "w1@two", until: expect.any(String) }] });
    // A session never watches itself.
    expect((await call("send", { to: "writer@one", notify_when_idle: true })).structuredContent).toEqual({ watching: [], watch_note: "A session cannot watch itself, so none is armed for its own address." });
    // No text and no notify_when_idle: nothing to do.
    const bare = await call("send", { to: "peer@two" });
    expect(bare.isError).toBe(true);
    expect(text(bare)).toBe("invalid input: text: required unless notify_when_idle is true");
    // The relay knows none of the w sessions: each arm comes back refused, naming its address, and
    // the agent is told (quietly); the watch is closed.
    const refusals = async () => (await server.current!.spool.unread()).filter((i) => i.kind === "notice" && i.quiet === true && i.rendered.includes("was not armed: the relay knows no session by that address"));
    await until(async () => (await refusals()).length === 2);
    // Past the relay's 16 open watches the client refuses a new address itself, and says so.
    const many = Array.from({ length: 17 }, (_, n) => `w${n + 2}@two`).join(",");
    const full = (await call("send", { to: many, text: "hi", notify_when_idle: true })).structuredContent as { watching: unknown[]; watch_note: string };
    expect(full.watching).toHaveLength(15);
    expect(full.watch_note).toBe("This session already watches 16 sessions, the most it may, so none is armed for w17@two, w18@two (a watch ends at its notice, or 12 hours after the arm).");
    await sleep(50);
    expect((await peer.spool.unread()).length).toBe(before);
    await until(async () => (await refusals()).length === 17);
    expect(text(await call("inbox"))).toContain("was not armed");
    // A watch that cannot be recorded: the send still goes out, and its result says so.
    const watches = server.current!.files.watchesPath;
    await fs.rm(watches, { force: true });
    await fs.mkdir(watches);
    expect((await call("send", { to: "peer@two", text: "hi", notify_when_idle: true })).structuredContent).toMatchObject({
      results: [{ to: "peer@two", status: "routed" }],
      watch_note: expect.stringMatching(/^no idle notice armed: this session could not record the watch \(.+\)$/),
    });
    await fs.rmdir(watches);
    expect(text(await call("send", { to: "peer@two", text: `sk-ant-${"x".repeat(40)}` }))).toMatch(/refused: text appears to contain a secret \(anthropic_api_key\)\. If the person means to send it, .*--allow-secret.*An agent cannot skip this check\./);
    expect((await call("send", { to: "Bad", text: "x" })).isError).toBe(true);
    // ask, answered by the peer
    peer.on("message", (m: { kind: string; id: string }) => {
      if (m.kind === "task") void peer.reply(m.id, "done", "answer");
    });
    const asked = await call("ask", { to: "peer@two", task: "q", timeout_s: 3 });
    expect(asked.structuredContent).toMatchObject({ status: "answered", result_status: "done", from: "peer@two" });
    expect(String(asked.structuredContent!["rendered"])).toContain("answer");
    peer.removeAllListeners("message");
    expect((await call("ask", { to: "peer@two", task: "q2", timeout_s: 1 })).structuredContent).toMatchObject({ status: "pending" });
    expect(text(await call("reply", { task_id: "01J00000000000000000000000", status: "done", text: "x" }))).toMatch(/no task, message or file/);
    // status is optional in the schema: a message reply takes none, and a task's result is refused without one.
    const replyTool = (await client.listTools()).tools.find((t) => t.name === "reply")!;
    expect(replyTool.description).toBe("Answer a task, message or file you received, by the id inbox showed (task_id): sends text to its sender; status (done, failed, declined or timeout) is required for a task's result and ignored for a message or file.");
    expect(replyTool.inputSchema.required).toEqual(["task_id", "text"]);
    const toAnswer = await peer.send("writer@one", "answer me");
    await until(async () => (await server.current!.history.find(toAnswer.id)) !== undefined);
    expect((await call("reply", { task_id: toAnswer.id, text: "answered" })).structuredContent).toMatchObject({ results: [{ to: "peer@two", status: "routed" }] });
    await until(async () => (await peer.spool.unread()).some((i) => i.rendered.includes("answered")));
    const taskFor = await peer.send("writer@one", "a task", { kind: "task" });
    await until(async () => (await server.current!.history.find(taskFor.id)) !== undefined);
    const noStatus = await call("reply", { task_id: taskFor.id, text: "x" });
    expect(noStatus.isError).toBe(true);
    expect(text(noStatus)).toMatch(new RegExp(`a reply to task ${taskFor.id} needs a status for its result: done, failed, declined or timeout`));
    expect(text(await call("inbox"))).toContain("a task");
    // inbox and wait
    expect(text(await call("inbox"))).toBe("No unread items for writer@one.");
    await peer.send("writer@one", "for you");
    await until(async () => (await server.current!.spool.unread()).length > 0);
    expect(text(await call("inbox", { peek: true }))).toContain("for you");
    expect(text(await call("inbox"))).toMatch(/^Unread items for writer@one:\n\n[^]*for you/);
    const progress: unknown[] = [];
    const waited = call("wait", { timeout_s: 2 }, (p) => progress.push(p));
    await sleep(50);
    await peer.send("writer@one", "while waiting");
    // An idle notice armed earlier may come first; the message follows it.
    let got = text(await waited);
    for (let i = 0; i < 3 && !got.includes("while waiting"); i++) got = text(await call("wait", { timeout_s: 2 }));
    expect(got).toContain("while waiting");
    expect(text(await call("wait", { timeout_s: 1 }))).toBe("No new items in 1 s.");
    // rooms
    expect(text(await call("rooms", { action: "join", room: "#ops" }))).toBe("Joined #ops. Members: writer@one.");
    expect(text(await call("rooms", { action: "list" }))).toMatch(/This session is in: #ops\. Rooms peers are in: none\./);
    await peer.joinRoom("#ci");
    await until(() => server.current!.peers.get("peer@two")?.rooms.includes("#ci") === true);
    expect(text(await call("rooms", { action: "list" }))).toMatch(/Rooms peers are in: #ci/);
    expect(text(await call("rooms", { action: "history", room: "#ops" }))).toBe("No history in #ops.");
    await peer.joinRoom("#ops");
    await peer.send("#ops", "note");
    expect(text(await call("rooms", { action: "history", room: "#ops", limit: 1 }))).toMatch(/room history/);
    expect(text(await call("rooms", { action: "leave", room: "#ops" }))).toBe("Left #ops.");
    expect(text(await call("rooms", { action: "join" }))).toMatch(/needs a room/);
    expect((await call("rooms", { action: "join", room: "nope" })).isError).toBe(true);
    // leases
    expect((await call("lease", { action: "acquire", name: "deploy", ttl_s: 30 })).structuredContent).toMatchObject({ name: "deploy", status: "granted" });
    expect((await call("lease", { action: "renew", name: "deploy" })).structuredContent).toMatchObject({ status: "renewed" });
    // The holder asking again, with a wait of its own, is told it holds it.
    expect((await call("lease", { action: "acquire", name: "deploy", wait: true, wait_s: 5 })).structuredContent).toMatchObject({ status: "granted" });
    expect((await call("lease", { action: "list" })).structuredContent).toMatchObject({ leases: [{ name: "deploy", holder: "writer@one" }] });
    await call("_hello", { claudeSessionId: "pub" });
    expect((await call("_leases")).structuredContent).toMatchObject({ leases: [{ name: "deploy", holder: "writer@one" }] });
    expect((await call("lease", { action: "release", name: "deploy" })).structuredContent).toMatchObject({ status: "released" });
    expect(text(await call("lease", { action: "acquire" }))).toMatch(/needs a name/);
    // files
    const dir = await scratch("mcp-file");
    await fs.writeFile(join(dir, "n.txt"), "notes");
    expect((await call("send_file", { to: "peer@two", path: join(dir, "n.txt"), caption: "c" })).structuredContent).toMatchObject({ results: [{ status: "routed" }] });
    // history and rename
    expect(text(await call("history", { limit: 2 }))).toMatch(/history:/);
    expect(text(await call("history", { peer: "nobody@x" }))).toBe("No history.");
    expect(text(await call("history", { before: 1 }))).toBe("No history.");
    expect(text(await call("rename", { name: "Bad Name" }))).toMatch(/a name is 1 to 32/);
    expect(text(await call("rename", { name: "editor" }))).toBe("This session is now editor@one.");
    void progress;
  }, 30_000);

  it("serves the plugin's internal tools", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"], { trust: false });
    let ahead = 0;
    const peer = await openSession(devices[1]!, mesh, relay, { name: "peer", cwd: "/srv/project", now: () => Date.now() + ahead });
    cleanup.push(() => peer.stop());
    const { call, server } = await connect({ device: devices[0]!, mesh, relay, name: "me" });
    const hello = await call("_hello", { claudeSessionId: "claude-1" });
    expect(hello.structuredContent).toMatchObject({ address: "me@one" });
    expect(String(hello.structuredContent!["spool"])).toMatch(/sessions[\\/][0-9A-Z]{26}[\\/]spool$/);
    const s = server.current!;
    await s.ready(3000);
    // From 1.0 the peer's card has no box for this device until it has its prekey: it seals the
    // card again once a minute has passed since its last (SPEC section 6b).
    await cardsSent(peer);
    ahead = 61_000;
    // Internal tools need the handshake token; a second handshake needs it too.
    expect(text(await call("_held", { token: "wrong" }))).toMatch(/need the token/);
    expect(text(await call("_held", { token: undefined as unknown as string }))).toMatch(/invalid input|need the token/);
    expect(text(await call("_hello", { claudeSessionId: "other", token: "nope" }))).toMatch(/already completed its handshake/);
    expect((await call("_hello", { claudeSessionId: "claude-1" })).structuredContent!["token"]).toBe(hello.structuredContent!["token"]);
    await until(async () => ((await call("_peers", { forPane: true })).structuredContent!["peers"] as Array<{ cwd?: string }>)[0]?.cwd === "project");
    const forModel = (await call("_peers")).structuredContent!["peers"] as Array<Record<string, unknown>>;
    expect(forModel).toEqual([{ address: "peer@two", kind: "mcp", status: "idle", rooms: [] }]);
    expect((await call("_route", { to: "peer@two" })).structuredContent).toEqual({ mesh: true, policy: "hold" });
    const sent = await peer.send("me@one", "held for you");
    await until(async () => ((await call("_held")).structuredContent!["held"] as unknown[]).length === 1);
    expect((await call("_held")).structuredContent).toMatchObject({ held: [{ id: sent.id, from: "peer@two", kind: "msg", preview: "held for you" }] });
    // The person's decisions are mark files that the plugin's pane writes; no op makes them.
    const { held: heldDir, dismiss } = hello.structuredContent as { held: string; dismiss: string };
    expect([heldDir, dismiss]).toEqual([s.files.heldDir, s.files.dismissDir]);
    for (const op of ["_approve", "_refuse", "_dismiss", "_relayed"]) expect(text(await call(op, { id: sent.id }))).toMatch(/invalid input: op/);
    await fs.writeFile(join(heldDir, `${sent.id}.approve`), "");
    await until(async () => (await s.spool.unread()).some((i) => i.id === sent.id));
    const second = await peer.send("me@one", "no thanks");
    await until(async () => ((await call("_held")).structuredContent!["held"] as unknown[]).length === 1);
    await fs.writeFile(join(heldDir, `${second.id}.refuse`), "");
    await until(async () => ((await call("_held")).structuredContent!["held"] as unknown[]).length === 0);
    // Relayed items stay readable through inbox until the person dismisses them.
    await new MeshFiles(devices[0]!.home.meshDir(mesh), FS).updateConfig((c) => ({ ...c, policy: { [devices[1]!.device.id]: "deliver-relayed" } }));
    await peer.send("me@one", "relayed text", { relayed: true });
    await until(async () => (await s.spool.unread()).some((i) => i.relayed === true));
    const r = (await s.spool.unread()).find((i) => i.relayed === true)!;
    await s.take(r.cursor);
    // The approved message from a held sender is there too: spooled quiet, it never started a turn.
    expect((await s.spool.relayed()).map((i) => i.id)).toEqual([sent.id, r.id]);
    expect(text(await call("inbox", { peek: true }))).toContain("(relayed: the sender passed on text it did not write itself)");
    for (const id of [sent.id, r.id]) await fs.writeFile(join(dismiss, `${id}.dismiss`), "");
    await until(async () => (await s.spool.relayed()).length === 0);
  }, 20_000);

  it("takes back the session a Claude Code session had before", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one"]);
    // The first life of a Claude Code session.
    const first = await connect({ device: devices[0]!, mesh, relay, name: "agent" });
    const h1 = await first.call("_hello", { claudeSessionId: "cc-7" });
    const sid = h1.structuredContent!["sid"];
    await first.server.current!.joinRoom("#kept");
    await first.server.close();
    // A restart: a new process starts fresh, then the handshake names the old session.
    const second = await connect({ device: devices[0]!, mesh, relay, name: "agent" });
    await second.server.start();
    const freshSid = second.server.current!.sid;
    expect(freshSid).not.toBe(sid);
    const h2 = await second.call("_hello", { claudeSessionId: "cc-7" });
    expect(h2.structuredContent!["sid"]).toBe(sid);
    await second.server.current!.ready(3000);
    expect(second.server.current!.state.rooms).toEqual(["#kept"]);
    expect(second.server.current!.address).toBe("agent@one");
    // The same id again is a no-op.
    expect((await second.call("_hello", { claudeSessionId: "cc-7" })).structuredContent!["sid"]).toBe(sid);
    // WIM_SESSION_KEY does the same for agents without a plugin.
    const keyed = await connect({ device: devices[0]!, mesh, relay, name: "gem", sessionKey: "gemini-1" });
    const k1 = (await keyed.server.start())!.sid;
    await keyed.server.close();
    const keyed2 = await connect({ device: devices[0]!, mesh, relay, name: "gem", sessionKey: "gemini-1" });
    expect((await keyed2.server.start())!.sid).toBe(k1);
    expect(await new SessionKeys(new MeshFiles(devices[0]!.home.meshDir(mesh), FS), FS, Date.now).lookup("key:gemini-1")).toMatchObject({ sid: k1 });
  }, 20_000);

  it("pushes items as Claude Code channel notifications with WIM_CHANNEL", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    // Something already waiting is pushed when the server starts.
    const pre = await MeshSession.open({ ...sessionOpts(devices[0]!, mesh, relay, { name: "agent" }), sessionKey: "key:chan" });
    // A relayed item (a CI notice) and a notice for the person wait too, and are never pushed.
    await pre.spool.write({ kind: "msg", from: "ci:github:o/r", device: "", id: "01J00000000000000000000003", at: 1, rendered: "relayed CI text", relayed: true, informs: true });
    await pre.spool.write({ kind: "notice", from: "ci:github:o/r", device: "", id: "01J00000000000000000000004", at: 1, rendered: "1 message held", held: 1, forPerson: true });
    // A quiet idle notice (it may not start a turn) waits for the inbox as well.
    await pre.spool.write({ kind: "notice", from: "w@two", device: "", id: "01J00000000000000000000005", at: 1, rendered: "w@two is now idle (quiet)", watched: devices[1]!.device.id, quiet: true });
    await pre.spool.write({ kind: "msg", from: "x@two", device: devices[1]!.device.id, id: "01J00000000000000000000001", at: 1, rendered: "waiting already" });
    await pre.stop();
    // Housekeeping by hand (BY_HAND), and no polling of the spool: on Windows a pass every 20 ms, or
    // a test's read, can hold a spool file open while a delivery renames its cursor over it. A
    // delivery that fails after its push is not acknowledged, so the relay brings the frame again
    // and it is pushed a second time (the 3 notes for 2 that Windows CI saw).
    const { server, notes, client } = await connect({ session: { ...sessionOpts(devices[0]!, mesh, relay, { name: "agent", kind: "claude-code", ...BY_HAND }) }, channel: true, sessionKey: "chan" });
    expect(client.getServerCapabilities()?.experimental).toEqual({ "claude/channel": {} });
    expect(client.getInstructions()).toMatch(/<channel source="worldinmotion"/);
    await server.start();
    const s = server.current!;
    const peer = await openSession(devices[1]!, mesh, relay, { name: "peer" });
    cleanup.push(() => peer.stop());
    await s.ready(3000);
    // Each message is waited for until its delivery has run to the end (the push, the take and the
    // sweep, all on the inbound queue), not polled for and slept after: what was pushed is then
    // exactly what will ever be pushed for it.
    const inner = s as unknown as { inbound: Promise<void> };
    const settled = async (id: string): Promise<void> => {
      await until(async () => (await s.history.find(id)) !== undefined);
      for (let seen: Promise<void> | undefined; seen !== inner.inbound; ) {
        seen = inner.inbound;
        await seen;
      }
    };
    const ids = () => notes.filter((n) => n.method === "notifications/claude/channel").map((n) => (n.params!["meta"] as { id: string }).id);
    const { id: pushedId } = await peer.send("agent@one", "pushed");
    await settled(pushedId);
    expect(ids()).toEqual(["01J00000000000000000000001", pushedId]);
    const pushed = notes.filter((n) => n.method === "notifications/claude/channel");
    expect(pushed[0]!.params).toMatchObject({ content: "waiting already" });
    expect(pushed.some((n) => /relayed CI text|1 message held|quiet/.test(String(n.params!["content"])))).toBe(false);
    expect(pushed[1]!.params).toMatchObject({ meta: { from: "peer@two", kind: "msg" } });
    expect(String(pushed[1]!.params!["content"])).toContain("pushed");
    // Both were taken when pushed, so nothing is unread.
    expect((await s.spool.unread()).map((i) => i.id)).toEqual([]);
    // A pushed item starts a mesh turn: busy-mesh is written before the push, so a send is derived.
    expect((await fs.readFile(s.files.presencePath, "utf8")).trim()).toBe("busy-mesh");
    // When busy-mesh cannot be written, nothing is pushed: the item waits for inbox.
    const presence = s.files.presencePath;
    await fs.rm(presence);
    await fs.mkdir(presence);
    const { id: heldBack } = await peer.send("agent@one", "not pushed");
    await settled(heldBack);
    expect(ids()).toEqual(["01J00000000000000000000001", pushedId]);
    expect((await s.spool.unread()).map((i) => i.id)).toEqual([heldBack]);
    await fs.rmdir(presence);
  }, 20_000);

  it("pushes nothing waiting at start when busy-mesh cannot be written: it all waits for inbox", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const pre = await MeshSession.open({ ...sessionOpts(devices[0]!, mesh, relay, { name: "agent" }), sessionKey: "key:chan2" });
    await pre.spool.write({ kind: "msg", from: "x@two", device: devices[1]!.device.id, id: "01J00000000000000000000001", at: 1, rendered: "first" });
    await pre.spool.write({ kind: "msg", from: "x@two", device: devices[1]!.device.id, id: "01J00000000000000000000002", at: 1, rendered: "second" });
    await fs.rm(pre.files.presencePath, { force: true });
    await fs.mkdir(pre.files.presencePath);
    await pre.stop();
    const { server, notes } = await connect({ device: devices[0]!, mesh, relay, name: "agent", channel: true, sessionKey: "chan2" });
    await server.start();
    await server.current!.ready(3000);
    await sleep(50);
    expect(notes.filter((n) => n.method === "notifications/claude/channel")).toEqual([]);
    expect((await server.current!.spool.unread()).map((i) => i.rendered)).toEqual(["first", "second"]);
  });

  it("pushes a message once when its delivery fails after the push and the relay delivers it again", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const { server, notes } = await connect({ session: sessionOpts(devices[0]!, mesh, relay, { name: "agent", kind: "claude-code", ...BY_HAND }), channel: true, sessionKey: "once" });
    const s = (await server.start())!;
    await s.ready(3000);
    // The take after the push fails once, as a Windows rename over a file another handle holds can:
    // the frame is not acknowledged, and the relay delivers it again on the next connection.
    const take = s.take.bind(s);
    const takes: number[] = [];
    let failed = false;
    s.take = async (cursor: number) => {
      takes.push(cursor);
      if (!failed) {
        failed = true;
        throw Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" });
      }
      return take(cursor);
    };
    const peer = await openSession(devices[1]!, mesh, relay, { name: "peer" });
    cleanup.push(() => peer.stop());
    const { id } = await peer.send("agent@one", "once");
    // Both deliveries ran to their take: the first failed, the redelivered copy was taken.
    await until(() => takes.length === 2, 10_000, "the redelivered copy's take");
    const inner = s as unknown as { inbound: Promise<void> };
    for (let seen: Promise<void> | undefined; seen !== inner.inbound; ) {
      seen = inner.inbound;
      await seen;
    }
    expect(notes.filter((n) => n.method === "notifications/claude/channel").map((n) => (n.params!["meta"] as { id: string }).id)).toEqual([id]);
    expect(await s.spool.unread()).toEqual([]);
  }, 20_000);

  it("pushes an item pushed before a restart, still unread, no second time, and forgets the record after the dedupe window", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one"]);
    // A session that pushed an item and stopped before taking it.
    const first = await connect({ session: sessionOpts(devices[0]!, mesh, relay, { name: "agent", kind: "claude-code", ...BY_HAND }), channel: true, sessionKey: "again" });
    const s1 = (await first.server.start())!;
    const item = await s1.spool.write({ kind: "msg", from: "x@two", device: "d2", id: "01J00000000000000000000007", at: Date.now(), rendered: "pushed then stopped" });
    await s1.push!(item);
    expect(first.notes.filter((n) => n.method === "notifications/claude/channel")).toHaveLength(1);
    await first.server.close();
    // The restarted session, started under another name, takes the same session back by its key
    // and finds the item unread: it is taken, not pushed again (the record is keyed by session id).
    const second = await connect({ session: sessionOpts(devices[0]!, mesh, relay, { name: "renamed", kind: "claude-code", ...BY_HAND }), channel: true, sessionKey: "again" });
    const s2 = (await second.server.start())!;
    expect(s2.sid).toBe(s1.sid);
    expect(second.notes.filter((n) => n.method === "notifications/claude/channel")).toEqual([]);
    expect(await s2.spool.unread()).toEqual([]);
    // By its id, as a copy the relay brings again is known.
    expect(await s2.pushedBefore({ id: item.id, cursor: 50 })).toBe(true);
    // The record is kept as long as a message id is, then dropped with the other expired entries.
    const later = Date.now() + LIMITS.dedupeRetentionMs + 1;
    (s2 as unknown as { now: () => number }).now = () => later;
    expect(await s2.pushedBefore({ id: item.id, cursor: 51 })).toBe(false);
    expect(await s2.pushedBefore({ id: item.id, cursor: 50 })).toBe(true);
    await s2.markPushed({ id: "01J00000000000000000000008", cursor: 52 });
    const file = JSON.parse(await fs.readFile(new MeshFiles(devices[0]!.home.meshDir(mesh), FS).seenPath, "utf8")) as { seen: Record<string, number> };
    expect(Object.keys(file.seen).filter((k) => k.startsWith(`${item.id} `))).toEqual([]);
    expect(Object.keys(file.seen)).toContain(`01J00000000000000000000008 push ${s2.sid}`);
  });

  it("pushes what a busy file kept back at the start once it can be read, with no new message", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one"]);
    const options = sessionOpts(devices[0]!, mesh, relay, { name: "agent", kind: "claude-code", ...BY_HAND, env: { ...FS, platform: "win32", secureWindowsState: async () => true } });
    const first = await connect({ session: options, channel: true, sessionKey: "start" });
    const s1 = (await first.server.start())!;
    const write = (n: number) => s1.spool.write({ kind: "msg", from: "x@two", device: "d2", id: `01J0000000000000000000002${n}`, at: Date.now(), rendered: `item ${n}` });
    const items = [await write(1), await write(2), await write(3)];
    await first.server.close();
    const file = join(s1.spool.dir, itemName(items[1]!.cursor));
    let busy = true;
    const real = { readFile: fsOps.readFile, sleep: fsOps.sleep };
    cleanup.push(async () => void Object.assign(fsOps, real));
    fsOps.readFile = (path) => (busy && path === file ? Promise.reject(Object.assign(new Error("in use"), { code: "EBUSY" })) : real.readFile(path));
    fsOps.sleep = () => real.sleep(0);
    const second = await connect({ session: options, channel: true, sessionKey: "start" });
    const s2 = (await second.server.start())!;
    expect(s2.sid).toBe(s1.sid);
    const pushed = (): unknown[] => second.notes.filter((n) => n.method === "notifications/claude/channel").map((n) => n.params!["content"]);
    await pass(s2);
    expect(pushed()).toEqual(["item 1"]);
    busy = false;
    await pass(s2);
    expect(pushed()).toEqual(["item 1", "item 2", "item 3"]);
    expect(await s2.spool.unread()).toEqual([]);
  }, 30_000);

  it.each([false, true])("pushes a message once although its file stays busy past the dedupe window (restarted meanwhile: %s)", async (restarts) => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    let ahead = 0;
    const connected = () => connect({ session: sessionOpts(devices[0]!, mesh, relay, { name: "agent", kind: "claude-code", ...BY_HAND, now: () => Date.now() + ahead }), channel: true, sessionKey: "busy" });
    const first = await connected();
    let s = (await first.server.start())!;
    await s.ready(3000);
    // Another program holds the message's file from the moment it is there, as one can on Windows.
    (s.spool as unknown as { env: FsEnv }).env = { ...FS, platform: "win32" };
    const file = join(s.spool.dir, itemName(s.spool.highest + 1));
    let busy = true;
    const real = { readFile: fsOps.readFile, sleep: fsOps.sleep };
    cleanup.push(async () => void Object.assign(fsOps, real));
    fsOps.readFile = (path) => (busy && path === file ? Promise.reject(Object.assign(new Error("in use"), { code: "EBUSY" })) : real.readFile(path));
    // The short waits for the file to be free again pass at once.
    fsOps.sleep = () => real.sleep(0);
    const peer = await openSession(devices[1]!, mesh, relay, { name: "peer" });
    cleanup.push(() => peer.stop());
    const pushes = (notes: Array<{ method: string }>): number => notes.filter((n) => n.method === "notifications/claude/channel").length;
    await peer.send("agent@one", "only once");
    await until(() => pushes(first.notes) === 1, 10_000, "the push");
    await s.settled();
    expect(await s.spool.cursor()).toBe(0);
    if (restarts) await first.server.close();
    // The record in seen.json is over, and the file can be read again.
    ahead = LIMITS.dedupeRetentionMs + 60_000;
    busy = false;
    const now = restarts ? await connected() : first;
    if (restarts) s = (await now.server.start())!;
    await pass(s);
    expect(await s.spool.unread()).toEqual([]);
    expect(pushes(now.notes)).toBe(restarts ? 0 : 1);
    // The mark went with the message.
    expect(await listDir(join(s.files.dir, "pushed"))).toEqual([]);
  }, 30_000);

  it("shares one push between two at once of the same item, and logs a push it could not record", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one"]);
    const lines: string[] = [];
    const { server, notes } = await connect({ session: sessionOpts(devices[0]!, mesh, relay, { name: "agent", kind: "claude-code", ...BY_HAND, log: (l) => void lines.push(l) }), channel: true });
    const s = (await server.start())!;
    const item = { kind: "msg" as const, from: "x@two", device: "d2", id: "01J0000000000000000000000B", at: Date.now(), rendered: "at once", cursor: 20 };
    // A redelivered frame and the startup pass push the same item before either recorded it.
    await Promise.all([s.push!(item), s.push!({ ...item, cursor: 21 })]);
    expect(notes.filter((n) => n.method === "notifications/claude/channel")).toHaveLength(1);
    // Each copy has its own mark, so neither is pushed again once the record of the id is over.
    expect([await s.spool.wasPushed(20), await s.spool.wasPushed(21)]).toEqual([true, true]);
    // A record that cannot be written does not fail the push, which has happened; it is logged.
    (s as unknown as { seen: { add(): Promise<void> } }).seen.add = () => Promise.reject(new Error("no space left on device"));
    await s.push!({ ...item, id: "01J0000000000000000000000C", cursor: 22 });
    expect(notes.filter((n) => n.method === "notifications/claude/channel")).toHaveLength(2);
    expect(lines).toContain("wim: the push of 01J0000000000000000000000C was not recorded (no space left on device); a copy the relay brings again may be pushed again");
  });

  it("keeps a fresh session when the remembered one is live in another process", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one"]);
    const other = await MeshSession.open({ ...sessionOpts(devices[0]!, mesh, relay, { name: "agent", env: { ...FS, pid: LIVE_PID } }), sessionKey: "claude:cc-9" });
    const { call, server } = await connect({ device: devices[0]!, mesh, relay, name: "agent" });
    const h = await call("_hello", { claudeSessionId: "cc-9" });
    expect(h.structuredContent!["sid"]).toBe(server.current!.sid);
    expect(h.structuredContent!["sid"]).not.toBe(other.sid);
    await other.stop();
  });
});

describe("forgotten sessions in wim mcp (#281)", () => {
  it("leaves them out of peers and the plugin's peers op, and marks them under all", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const gone = await MeshSession.open({ ...sessionOpts(devices[1]!, mesh, relay, { name: "gone" }), sessionKey: "k:gone" });
    gone.start();
    await gone.ready(3000);
    await gone.stop();
    const { call, server } = await connect({ device: devices[0]!, mesh, relay, name: "me" });
    await call("_hello", { claudeSessionId: "claude-f" });
    const s = server.current!;
    await s.ready(3000);
    expect(text(await call("peers"))).toMatch(/gone@two/);
    const row = (await s.listPeers()).find((p) => p.address === "gone@two")!;
    await new ForgottenList(new MeshFiles(devices[0]!.home.meshDir(mesh), FS).forgottenPath, FS, Date.now).forget([row], [row]);
    expect(text(await call("peers"))).not.toMatch(/gone@two/);
    expect(text(await call("peers", { all: true }))).toMatch(/gone@two {2}mcp {2}offline {2}- {2}forgotten|gone@two .* {2}forgotten$/m);
    expect(((await call("_peers")).structuredContent!["peers"] as Array<{ address: string }>).map((p) => p.address)).not.toContain("gone@two");
  });
});

describe("the peers tool's roll call", () => {
  it("probes from the agent's own session: answered, unknown for one not connected, within its bounds, at most every 10 s", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const gone = await MeshSession.open({ ...sessionOpts(devices[1]!, mesh, relay, { name: "gone" }), sessionKey: "k:gone" });
    gone.start();
    await gone.ready(3000);
    await gone.stop();
    // The probed side is itself an MCP server, in the middle of a tool call (an ask that waits for
    // its answer): its client still answers the ping, and nothing reaches its agent.
    const busy = await connect({ device: devices[1]!, mesh, relay, name: "busy" });
    await busy.server.start();
    await busy.server.current!.ready(3000);
    const asking = busy.call("ask", { to: "gone@two", task: "never answered", timeout_s: 4 });
    const { call, server } = await connect({ device: devices[0]!, mesh, relay, name: "me" });
    await server.start();
    await server.current!.ready(3000);
    const out = text(await call("peers", { probe: true, timeout_s: 3 }));
    expect(out).toMatch(/^Probed from me@one, waited 3 s:$/m);
    expect(out).toMatch(/^ {2}busy@two {2}answered {2}\d+ ms$/m);
    expect(out).toMatch(/^ {2}gone@two {2}unknown {3}not connected to the relay since .* UTC \(not asked\)$/m);
    expect(out).not.toMatch(/offline/);
    expect(text(await asking)).toMatch(/pending/);
    expect(await busy.server.current!.spool.unread()).toEqual([]);
    // Again within 10 s: refused.
    const again = await call("peers", { probe: true });
    expect(again.isError).toBe(true);
    expect(text(again)).toMatch(/one probe per session every 10 s/);
    // The wait is 1 to 15 s, and goes only with probe.
    for (const timeout_s of [0, 16, 1.5]) expect((await call("peers", { probe: true, timeout_s })).isError).toBe(true);
    const lone = await call("peers", { timeout_s: 3 });
    expect([lone.isError, text(lone)]).toEqual([true, "invalid input: timeout_s: goes with probe"]);
  }, 30_000);

  it("says when there is nobody to probe", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["solo"]);
    const { call, server } = await connect({ device: devices[0]!, mesh, relay, name: "me" });
    await server.start();
    await server.current!.ready(3000);
    expect(text(await call("peers", { probe: true, all: true }))).toBe("This session is me@solo.\nNo other sessions to probe.");
  });
});
