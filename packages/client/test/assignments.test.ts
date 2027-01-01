// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// Tasks from a device the person trusts, in a session whose agent does not ask before it acts
// (SECURITY-MODEL section 7.2): held for the person, whatever a program writes to this device's files.

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolResultSchema, ElicitRequestSchema, type ElicitResult } from "@modelcontextprotocol/sdk/types.js";
import { promises as fs } from "node:fs";
import { dirname, join } from "node:path";
import { ulid } from "@worldinmotion/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { REDACTED_TEXT, type MeshSession, type SessionOptions } from "../src/client.ts";
import { NEEDS_SIGNER } from "../src/decisions.ts";
import { CONFIRM_TEXT } from "../src/held.ts";
import { WimMcp } from "../src/mcp.ts";
import { ASSIGNMENT_WHERE, decideHeld, resumeEverywhere } from "../src/offline.ts";
import { asksFirst } from "../src/render.ts";
import type { SpoolItem } from "../src/spool.ts";
import { BY_HAND, FS, makeMesh, openSession, pass, RelayHarness, run, said, sessionOpts, term, until, type TestDevice } from "./helpers.ts";

const open: Array<{ stop(): Promise<unknown> }> = [];
afterEach(async () => {
  for (const s of open.splice(0).reverse()) await s.stop().catch(() => undefined);
});

async function live(d: TestDevice, mesh: string, relay: RelayHarness, extra: Partial<SessionOptions>): Promise<MeshSession> {
  const s = await openSession(d, mesh, relay, extra);
  open.push(s);
  return s;
}

const items = async (s: MeshSession): Promise<SpoolItem[]> => (await s.spool.unread()).filter((i) => i.kind !== "notice");
const heldIds = async (s: MeshSession): Promise<string[]> => (await s.held.list()).map((h) => h.id);
const ASSIGNS = /sessions may assign you work/;
const INFORMS = /information from a peer/;

/** A trusted peer, and a session `bot@one` whose agent asks as `asks` says. Housekeeping runs by hand. */
async function pair(asks: SessionOptions["asks"], extra: Partial<SessionOptions> = {}, trust = true) {
  const relay = new RelayHarness();
  const { mesh, devices } = await makeMesh(relay, ["one", "two"], { trust });
  const logs: string[] = [];
  const bot = await live(devices[0]!, mesh, relay, { name: "bot", ...BY_HAND, heldReviewMs: 0, log: (l) => logs.push(l), asks: asks!, ...extra });
  const peer = await live(devices[1]!, mesh, relay, { name: "peer" });
  /** Sends one item and waits until the session has it, held or delivered. */
  const send = async (text: string, kind: "msg" | "task"): Promise<string> => {
    const { id } = await peer.send("bot@one", text, kind === "task" ? { kind } : {});
    await until(async () => (await heldIds(bot)).includes(id) || (await items(bot)).some((i) => i.id === id), undefined, `${kind} ${text}`);
    return id;
  };
  return { relay, mesh, devices, bot, peer, logs, send };
}

describe("asksFirst", () => {
  it("knows the modes that ask, and takes any other for one that does not", () => {
    for (const mode of ["default", "acceptEdits", "plan", "auto", "dontAsk"]) expect(asksFirst(mode), mode).toBe(true);
    for (const mode of ["bypassPermissions", "", "Default", "yolo", "toString"]) expect(asksFirst(mode), mode).toBe(false);
  });
});

describe("a trusted device's task", () => {
  it("is held where the agent does not ask or nothing says whether it does, while a message goes on as information", async () => {
    for (const asks of [() => false, () => undefined, undefined]) {
      const { bot, send } = await pair(asks as SessionOptions["asks"]);
      const task = await send("deploy it", "task");
      expect(await bot.held.get(task)).toMatchObject({ reason: "assignment", kind: "task", from: "peer@two" });
      const msg = await send("tests are green", "msg");
      const [got, ...more] = await items(bot);
      expect(more).toEqual([]);
      expect(got!.id).toBe(msg);
      expect(got!.rendered).toMatch(INFORMS);
      expect(got!.rendered).not.toMatch(ASSIGNS);
      // Otherwise the item it was: it may wake the session, and opens no derived window of its own.
      expect([got!.quiet, got!.informs]).toEqual([undefined, undefined]);
    }
  }, 30_000);

  it("is delivered as before where the agent asks, and from this device's own sessions everywhere", async () => {
    const asking = await pair(() => true);
    await asking.send("deploy it", "task");
    expect((await items(asking.bot))[0]!.rendered).toMatch(ASSIGNS);
    expect(await heldIds(asking.bot)).toEqual([]);
    const not = await pair(() => false);
    const sibling = await live(not.devices[0]!, not.mesh, not.relay, { name: "sibling" });
    await sibling.send("bot@one", "from next door", { kind: "task" });
    await until(async () => (await items(not.bot)).length === 1);
    expect((await items(not.bot))[0]!.rendered).toMatch(/another session on this same device \(one\), so it may assign/);
  }, 30_000);

  it("that only informs (relayed or derived text) is not an assignment, so it is not held as one", async () => {
    const { bot, peer, devices } = await pair(() => false);
    await bot.mesh.updateConfig((c) => ({ ...c, policy: { ...c.policy, [devices[1]!.device.id]: "deliver-relayed" } }));
    await peer.send("bot@one", "someone wrote this", { kind: "task", relayed: true });
    await until(async () => (await items(bot)).length === 1);
    expect((await items(bot))[0]).toMatchObject({ relayed: true, informs: true });
    expect(await heldIds(bot)).toEqual([]);
  });

  it("is held without its text by a session that keeps none", async () => {
    const { bot, send } = await pair(() => false, { redactStoredText: true });
    const id = await send("deploy it", "task");
    expect(await bot.held.get(id)).toMatchObject({ reason: "assignment" });
    expect(await fs.readFile(join(bot.files.heldDir, `${id}.json`), "utf8")).not.toContain("deploy it");
  });

  it("approved by the person is delivered as work, and refused is dropped", async () => {
    const { bot, send } = await pair(() => false);
    const [yes, no] = [await send("do this", "task"), await send("not this", "task")];
    await bot.decide(yes, "approve");
    await bot.decide(no, "refuse");
    expect((await items(bot)).map((i) => i.id)).toEqual([yes]);
    expect((await items(bot))[0]!.rendered).toMatch(ASSIGNS);
    expect(await heldIds(bot)).toEqual([]);
  });
});

describe("no file an agent can write releases it", () => {
  it("held/<id>.approve and .resume, and control/resume-<peer>", async () => {
    const { bot, send, logs } = await pair(() => false);
    const id = await send("deploy it", "task");
    for (const path of [join(bot.files.heldDir, `${id}.approve`), join(bot.files.heldDir, `${id}.resume`), join(bot.files.controlDir, "resume-peer@two")]) {
      await fs.mkdir(dirname(path), { recursive: true });
      await fs.writeFile(path, "");
      await pass(bot);
      // Taken and refused: the mark is gone, the item is not.
      await expect(fs.access(path)).rejects.toThrow();
      expect(await heldIds(bot), path).toEqual([id]);
    }
    expect(await items(bot)).toEqual([]);
    expect(logs.filter((l) => l === `wim: ${ASSIGNMENT_WHERE(id)}`)).toHaveLength(2);
    // A refusal releases nothing, so a mark still does that.
    await fs.writeFile(join(bot.files.heldDir, `${id}.refuse`), "");
    await pass(bot);
    expect(await heldIds(bot)).toEqual([]);
    expect(await items(bot)).toEqual([]);
  });

  it("an edited held file: the reason, the kind, or the sender's device changed before the mark", async () => {
    for (const edit of [{ reason: "policy" }, { reason: "breaker" }, { kind: "msg", reason: "policy" }, { device: "self", reason: "policy" }]) {
      const { bot, send, devices } = await pair(() => false);
      const id = await send("deploy it", "task");
      const path = join(bot.files.heldDir, `${id}.json`);
      const item = JSON.parse(await fs.readFile(path, "utf8")) as Record<string, unknown>;
      const change = edit.device === "self" ? { ...edit, device: devices[0]!.device.id } : edit;
      await fs.writeFile(path, JSON.stringify({ ...item, ...change, ...(edit.kind === undefined ? {} : { entry: { ...(item["entry"] as object), kind: "msg" } }) }));
      await fs.writeFile(join(bot.files.heldDir, `${id}.approve`), "");
      await pass(bot);
      await pass(bot);
      expect(await items(bot), JSON.stringify(edit)).toEqual([]);
      expect(await heldIds(bot)).toEqual([id]);
    }
  }, 40_000);

  it("mesh.json: trusting the sender's device, in either form, or naming it as this one", async () => {
    const { bot, send, devices } = await pair(() => false, {}, false);
    const two = devices[1]!.device.id;
    const id = await send("deploy it", "task");
    expect(await bot.held.get(id)).toMatchObject({ reason: "policy" });
    for (const level of ["deliver", "deliver-relayed"] as const) {
      await bot.mesh.updateConfig((c) => ({ ...c, policy: { [two]: level } }));
      await pass(bot);
      expect(await items(bot), level).toEqual([]);
      expect(await bot.held.get(id)).toMatchObject({ reason: "assignment" });
    }
    await fs.writeFile(bot.mesh.configPath, JSON.stringify({ ...(await bot.mesh.loadConfig()), device: two }));
    await fs.writeFile(join(bot.files.heldDir, `${id}.approve`), "");
    await pass(bot);
    expect(await items(bot)).toEqual([]);
    // Nor does a new task pass under it.
    const next = await send("deploy that", "task");
    expect((await heldIds(bot)).sort()).toEqual([id, next].sort());
    expect(await items(bot)).toEqual([]);
  });

  it("`wim held approve`, in a terminal or through the UI's path, for a running session or a stopped one", async () => {
    const { bot, mesh, send, devices, relay } = await pair(() => false);
    const id = await send("deploy it", "task");
    const files = bot.mesh;
    await expect(decideHeld(files, id, "approve", FS, Date.now)).rejects.toThrow(ASSIGNMENT_WHERE(id));
    for (const args of [["approve", id], ["approve", "--all"], ["approve", "--from", "two"]]) {
      const t = term(devices[0]!.root, relay, { prompt: async () => "y", isTTY: true, inputIsTTY: true });
      expect(await run(t, "held", ...args), args.join(" ")).not.toBe(0);
      expect(said(t)).toContain(ASSIGNMENT_WHERE(id));
    }
    // With others in its set, those can be approved here and it stays.
    const second = await send("and that", "task");
    const t = term(devices[0]!.root, relay, { prompt: async () => "all", isTTY: true, inputIsTTY: true });
    expect(await run(t, "held", "approve", id)).not.toBe(0);
    expect(said(t)).toContain("because it is a task from a device you trust");
    const list = term(devices[0]!.root, relay);
    await run(list, "held", "list");
    expect(said(list)).toContain("assignment");
    await bot.stop();
    await expect(decideHeld(files, id, "approve", FS, Date.now)).rejects.toThrow(ASSIGNMENT_WHERE(id));
    // A message held beside them can be approved here, and they stay.
    const beside = { ...(await bot.held.get(id))!, id: ulid(), kind: "msg" as const, reason: "policy" as const };
    await bot.held.add({ ...beside, entry: { ...beside.entry, id: beside.id, kind: "msg" } });
    const asked: string[] = [];
    const mixed = term(devices[0]!.root, relay, { prompt: async (q) => (asked.push(q), "all"), isTTY: true, inputIsTTY: true });
    expect(await run(mixed, "held", "approve", beside.id)).toBe(0);
    expect(asked[0]).toContain("Type all to approve the 1 that can be approved here");
    for (const stays of [id, second]) expect(said(mixed)).toContain(`Not approved: ${ASSIGNMENT_WHERE(stays)}`);
    expect((await heldIds(bot)).sort()).toEqual([id, second].sort());
    // A resume releases what the breaker held, and this is not that.
    expect(await resumeEverywhere(files, "peer@two", FS, Date.now)).toBe(0);
    expect((await heldIds(bot)).sort()).toEqual([id, second].sort());
    expect(await decideHeld(files, id, "refuse", FS, Date.now)).toBe(1);
    expect(mesh).toBe(bot.config.mesh);
  }, 30_000);

  it("an approval or a resume of a stopped session: left to it, which holds the task unless its agent asks", async () => {
    for (const [asks, how] of [[false, "approve"], [true, "approve"], [false, "resume"], [true, "resume"]] as const) {
      const { bot, send, devices, mesh, relay } = await pair(() => false, { sessionKey: "one-bot" }, false);
      const id = await send("deploy it", "task");
      const files = bot.mesh;
      const item = (await bot.held.get(id))!;
      if (how === "resume") await bot.held.add({ ...item, reason: "breaker" });
      await bot.stop();
      await files.updateConfig((c) => ({ ...c, policy: { [devices[1]!.device.id]: "deliver" } }));
      if (how === "approve") expect(await decideHeld(files, id, "approve", FS, Date.now)).toBe(1);
      else expect(await resumeEverywhere(files, "peer@two", FS, Date.now)).toBe(1);
      // Nothing is in the stopped session's spool as work.
      expect(await items(bot), `${how} ${asks}`).toEqual([]);
      expect(await heldIds(bot)).toEqual([id]);
      let known: boolean | undefined;
      const next = await live(devices[0]!, mesh, relay, { name: "bot", ...BY_HAND, heldReviewMs: 0, sessionKey: "one-bot", asks: () => known });
      expect(next.sid).toBe(bot.sid);
      await pass(next);
      expect(await items(next)).toEqual([]);
      known = asks;
      await next.asksKnown();
      expect((await items(next)).map((i) => i.id), `${how} ${asks}`).toEqual(asks ? [id] : []);
      expect(await heldIds(next)).toEqual(asks ? [] : [id]);
    }
  }, 60_000);

  it("an approval of a task that another session holds for another reason: neither copy is released", async () => {
    const { bot, send, devices, mesh, relay } = await pair(() => false);
    const other = await live(devices[0]!, mesh, relay, { name: "other", ...BY_HAND, heldReviewMs: 0, asks: () => true });
    const id = await send("deploy it", "task");
    await other.held.add({ ...(await bot.held.get(id))!, reason: "policy" });
    await bot.stop();
    await other.stop();
    await expect(decideHeld(bot.mesh, id, "approve", FS, Date.now)).rejects.toThrow(ASSIGNMENT_WHERE(id));
    for (const s of [bot, other]) {
      expect(await heldIds(s)).toEqual([id]);
      expect((await fs.readdir(s.files.heldDir)).filter((n) => !n.endsWith(".json"))).toEqual([]);
    }
  });

  it("the breaker's cool-down: a task it held while the agent asked stays held once the agent does not", async () => {
    let asks = true;
    let now = Date.now();
    const { bot, peer, send, devices } = await pair(() => asks, { now: () => now });
    await bot.mesh.updateConfig((c) => ({ ...c, breaker: { ...c.breaker, perPeerPerHour: 1 } }));
    await send("one", "task");
    const { id } = await peer.send("bot@one", "two", { kind: "task" });
    const msg = (await peer.send("bot@one", "three")).id;
    await until(async () => (await heldIds(bot)).length === 2);
    expect(await bot.held.get(id)).toMatchObject({ reason: "breaker" });
    asks = false;
    now += 2 * 3600_000;
    await pass(bot);
    const held = await bot.held.get(id);
    expect(held).toMatchObject({ reason: "assignment", device: devices[1]!.device.id });
    expect(held).not.toHaveProperty("pause");
    // The message it held goes on, as information.
    expect((await items(bot)).find((i) => i.id === msg)?.rendered).toMatch(INFORMS);
  }, 30_000);
});

/** An MCP server for a Claude Code session on `devices[0]`, and a client that may ask its person. */
async function served(person: ((q: string) => ElicitResult | Promise<ElicitResult>) | undefined) {
  const relay = new RelayHarness();
  const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
  const server = new WimMcp({ session: sessionOpts(devices[0]!, mesh, relay, { name: "bot", kind: "claude-code" }), channel: false, internalTools: true, version: "t" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "1" }, { capabilities: person === undefined ? {} : { elicitation: {} } });
  if (person !== undefined) client.setRequestHandler(ElicitRequestSchema, (r) => person(r.params.message));
  await server.server.connect(b);
  await client.connect(a);
  open.push({ stop: async () => (await client.close(), await server.close()) });
  const s = (await server.start())!;
  await s.ready(3000);
  let token: string | undefined;
  const op = async (name: string, args: Record<string, unknown>, meta?: Record<string, unknown>) => {
    const r = (await client.callTool({ name: "_internal", arguments: { op: name, args, ...(token === undefined ? {} : { token }) }, ...(meta === undefined ? {} : { _meta: meta }) }, CallToolResultSchema)) as {
      content: Array<{ text: string }>;
      isError?: boolean;
      structuredContent?: Record<string, unknown>;
    };
    token ??= r.structuredContent?.["token"] as string | undefined;
    return { isError: r.isError === true, text: r.content.map((c) => c.text).join("\n"), json: r.structuredContent };
  };
  const peer = await live(devices[1]!, mesh, relay, { name: "peer" });
  const task = async (text: string): Promise<string> => {
    const { id } = await peer.send("bot@one", text, { kind: "task" });
    await until(async () => (await heldIds(s)).includes(id) || (await items(s)).some((i) => i.id === id));
    return id;
  };
  return { s, op, task };
}

describe("the Claude Code plugin's server", () => {
  it("follows the mode the plugin reports, delivering what it held only because that was not known yet", async () => {
    const { s, op, task } = await served(undefined);
    const [early, gone, taken] = [await task("before the plugin said"), await task("refused meanwhile"), await task("taken out by another process")];
    expect((await heldIds(s)).sort()).toEqual([early, gone, taken].sort());
    await s.decide(gone, "refuse");
    await s.held.remove(taken);
    await op("hello", { claudeSessionId: "c", mode: "default" });
    expect((await items(s)).map((i) => i.id)).toEqual([early]);
    expect((await items(s))[0]!.rendered).toMatch(ASSIGNS);
    // A switch to bypass holds the next one, and a switch back does not release it: the person does.
    expect((await op("mode", { mode: "bypassPermissions" })).isError).toBe(false);
    const held = await task("while nobody is asked");
    await op("mode", { mode: "plan" });
    expect(await heldIds(s)).toEqual([held]);
  });

  it("does not deliver a task the person marked to refuse before the mode was known", async () => {
    let asks: boolean | undefined;
    const { bot, send } = await pair(() => asks);
    const id = await send("deploy it", "task");
    await fs.writeFile(join(bot.files.heldDir, `${id}.refuse`), "");
    asks = true;
    await bot.asksKnown();
    expect(await items(bot)).toEqual([]);
    await pass(bot);
    await until(async () => (await heldIds(bot)).length === 0);
    expect(await items(bot)).toEqual([]);
  });

  it("delivers a task whose hold was being written when the first mode was reported", async () => {
    let asks: boolean | undefined;
    const { bot, send } = await pair(() => asks);
    const inner = bot as unknown as { hold(...a: unknown[]): Promise<void> };
    const hold = inner.hold.bind(bot);
    let known: Promise<void> | undefined;
    inner.hold = async (...a) => {
      asks = true;
      known = bot.asksKnown();
      await hold(...a);
    };
    const id = await send("deploy it", "task");
    await known;
    expect((await items(bot)).map((i) => i.id)).toEqual([id]);
    expect(await heldIds(bot)).toEqual([]);
  });

  it("delivers within the breaker's limits once the mode is known, trips no pause, and leaves a paused device's", async () => {
    let asks: boolean | undefined;
    const { bot, peer, send } = await pair(() => asks);
    await bot.mesh.updateConfig((c) => ({ ...c, breaker: { ...c.breaker, perPeerPerHour: 1 } }));
    await pass(bot);
    const [first, second] = [await send("one", "task"), await send("two", "task")];
    asks = true;
    await bot.asksKnown();
    expect((await items(bot)).map((i) => i.id)).toEqual([first]);
    expect(await heldIds(bot)).toEqual([second]);
    expect(bot.pausedRows()).toEqual([]);
    // The next delivery trips the limit as any does, and the session goes on.
    const { id } = await peer.send("bot@one", "three");
    await until(async () => (await heldIds(bot)).includes(id));
    expect(bot.pausedRows()).toHaveLength(1);

    let later: boolean | undefined;
    const other = await pair(() => later);
    await other.bot.mesh.updateConfig((c) => ({ ...c, breaker: { ...c.breaker, perPeerPerHour: 1 } }));
    await pass(other.bot);
    const task = await other.send("early", "task");
    await other.send("a message", "msg");
    const over = (await other.peer.send("bot@one", "one too many")).id;
    await until(async () => (await heldIds(other.bot)).includes(over));
    later = true;
    await other.bot.asksKnown();
    expect((await heldIds(other.bot)).sort()).toEqual([task, over].sort());
  }, 30_000);

  it("keeps holding what came first when the first mode it hears does not ask", async () => {
    const { s, op, task } = await served(undefined);
    const id = await task("early");
    await op("hello", { claudeSessionId: "c", mode: "bypassPermissions" });
    await op("mode", { mode: "default" });
    expect(await heldIds(s)).toEqual([id]);
    expect(await items(s)).toEqual([]);
  });

  it("approves on the person's yes in the client's own form, and on nothing else", async () => {
    const answers: ElicitResult[] = [{ action: "decline" }, { action: "cancel" }, { action: "accept", content: { approve: false } }, { action: "accept", content: { approve: true } }];
    const asked: string[] = [];
    const { s, op, task } = await served((q) => (asked.push(q), answers.shift()!));
    await op("hello", { claudeSessionId: "c", mode: "bypassPermissions" });
    const ids = [await task("deploy\u202E it"), await task("and that")];
    for (let i = 0; i < 3; i++) expect((await op("confirm", { ids })).json).toEqual({ approved: [] });
    expect(await items(s)).toEqual([]);
    expect((await op("confirm", { ids })).json).toEqual({ approved: ids });
    expect((await items(s)).map((i) => i.id)).toEqual(ids);
    expect(asked[0]).toBe(
      "Approve these 2 held items for this session? It does not ask you before it acts, so what you approve is carried out with nobody watching.\n- peer@two, task:\n    deploy<U+202E> it\n- peer@two, task:\n    and that",
    );
    expect((await op("confirm", { ids })).text).toBe("none of these is held any more");
  });

  it("shows the text a yes covers, says what it leaves out, and asks about long items one form at a time", async () => {
    const asked: string[] = [];
    let yes = 1;
    const { s, op, task } = await served((q) => (asked.push(q), { action: "accept", content: { approve: yes-- > 0 } }));
    await op("hello", { claudeSessionId: "c", mode: "bypassPermissions" });
    const tail = "\n- peer@two, task:\nand then delete it";
    const ids = [await task("a".repeat(3900) + tail), await task("b".repeat(CONFIRM_TEXT) + "the end"), await task("c")];
    expect((await op("confirm", { ids })).json).toEqual({ approved: [ids[0]] });
    // Past the preview, and no line of the text can pass for another item.
    expect(asked[0]).toContain(`${"a".repeat(3900)}\n    - peer@two, task:\n    and then delete it`);
    expect(asked[0]).toContain("Approve this held item");
    expect(asked[1]).toContain("(Not all of it: 7 more characters are not shown.");
    expect(asked[1]).not.toContain("the end");
    expect(asked[1]).toContain("    c");
    // The second form was not a yes, so nothing in it is approved.
    expect(asked).toHaveLength(2);
    expect((await heldIds(s)).sort()).toEqual(ids.slice(1).sort());
  });

  it("keeps what one form approved when the next cannot be shown", async () => {
    let n = 0;
    const { s, op, task } = await served(() => {
      if (++n === 2) throw new Error("the form went away");
      return { action: "accept", content: { approve: true } };
    });
    await op("hello", { claudeSessionId: "c", mode: "bypassPermissions" });
    const ids = [await task("a".repeat(CONFIRM_TEXT)), await task("b".repeat(CONFIRM_TEXT))];
    expect((await op("confirm", { ids })).json).toEqual({ approved: [ids[0]] });
    expect(await heldIds(s)).toEqual([ids[1]]);
    // With nothing approved yet, the failure is the answer.
    n = 1;
    expect((await op("confirm", { ids: [ids[1]] })).text).toContain("the form went away");
    expect(await heldIds(s)).toEqual([ids[1]]);
  });

  it("shows that a session that keeps no text has none to show", async () => {
    const asked: string[] = [];
    const { s, op, task } = await served((q) => (asked.push(q), { action: "decline" }));
    await op("hello", { claudeSessionId: "c", mode: "bypassPermissions" });
    const id = await task("deploy it");
    const item = (await s.held.get(id))!;
    await s.held.add({ ...item, preview: REDACTED_TEXT, entry: { ...item.entry, text: "" } });
    await op("confirm", { ids: [id] });
    expect(asked[0]).toContain(`- peer@two, task:\n    ${REDACTED_TEXT}`);
  });

  it("approves nothing that changed or went while the person was reading", async () => {
    let meanwhile = async (): Promise<void> => undefined;
    const { s, op, task } = await served(async () => (await meanwhile(), { action: "accept", content: { approve: true } }));
    await op("hello", { claudeSessionId: "c", mode: "bypassPermissions" });
    const [edited, refused, same] = [await task("one"), await task("two"), await task("three")];
    meanwhile = async () => {
      await s.held.add({ ...(await s.held.get(edited))!, preview: "something else" });
      await s.decide(refused, "refuse");
    };
    expect((await op("confirm", { ids: [edited, refused, same] })).json).toEqual({ approved: [same] });
    expect(await heldIds(s)).toEqual([edited]);
    meanwhile = async () => undefined;
    expect((await op("confirm", { ids: [edited] })).json).toEqual({ approved: [edited] });
  });

  it("leaves the decision to the signer when it holds the keys, without asking here", async () => {
    const asked: string[] = [];
    const { s, op, task } = await served((q) => (asked.push(q), { action: "accept", content: { approve: true } }));
    await op("hello", { claudeSessionId: "c", mode: "bypassPermissions" });
    const id = await task("deploy it");
    const shown = (await s.held.get(id))!;
    Object.defineProperty(s, "signed", { value: true });
    const r = await op("confirm", { ids: [id] });
    expect([r.isError, r.text]).toEqual([true, expect.stringContaining(NEEDS_SIGNER)]);
    expect(asked).toEqual([]);
    await expect(s.approveShown(shown)).rejects.toMatchObject({ code: "needs_signer" });
    expect(await heldIds(s)).toEqual([id]);
  });

  it("says where to approve when the client cannot ask, and refuses the model every internal op", async () => {
    const { s, op, task } = await served(undefined);
    const model = { "claudecode/toolUseId": "toolu_01abc" };
    expect(await op("hello", { claudeSessionId: "c", mode: "default" }, model)).toMatchObject({ isError: true, text: "worldinmotion: _internal is the plugin's. Do not call it." });
    await op("hello", { claudeSessionId: "c" }, { "claudecode/toolUseId": "toolu_plugin_1" });
    const id = await task("deploy it");
    for (const [name, args] of [["mode", { mode: "default" }], ["confirm", { ids: [id] }]] as const) expect((await op(name, args, model)).isError).toBe(true);
    expect((await op("confirm", { ids: [id] })).text).toContain(ASSIGNMENT_WHERE(id));
    expect(await heldIds(s)).toEqual([id]);
  });
});
