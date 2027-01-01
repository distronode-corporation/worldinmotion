// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// Read receipts (SPEC section 7): a session sends `read` for a message addressed to it by name
// once its text was put in front of its model (an `inbox` or `wait` result, or the Claude Code
// plugin's turn, told by a `<id>.read` mark), once per id and only after `delivered`, and only to
// a relay whose `ready` lists the feature. Room and `*` messages stay at delivered, a person's
// `wim inbox` is not a read, and `read_receipts: false` in mesh.json stops the device sending any.
// The sender records a read in history only: no spool item, no turn.

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { ulid } from "@worldinmotion/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { READ_IDS_MAX, type MeshSession } from "../src/client.ts";
import { fsOps } from "../src/fsx.ts";
import { deliveryNote, type HistoryEntry } from "../src/history.ts";
import { WimMcp } from "../src/mcp.ts";
import { MeshFiles } from "../src/mesh.ts";
import { itemName } from "../src/spool.ts";
import { BY_HAND, FS, makeMesh, openSession, pass, RelayHarness, run, said, sessionOpts, sleep, term, until, type TestDevice } from "./helpers.ts";

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f().catch(() => undefined);
});

type Text = { content: Array<{ type: string; text: string }>; structuredContent?: Record<string, unknown> };
const text = (r: Text): string => r.content.map((c) => c.text).join("\n");

/** The reading session behind an MCP server, as Claude Code runs it, and a call that plays the model (or, for `_` ops, the plugin). */
async function mcpOn(device: TestDevice, mesh: string, relay: RelayHarness, name = "reader") {
  const server = new WimMcp({ channel: false, internalTools: true, version: "test", session: sessionOpts(device, mesh, relay, { name, kind: "claude-code", ...BY_HAND }) });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await server.server.connect(b);
  await client.connect(a);
  cleanup.push(async () => {
    await client.close();
    await server.close();
  });
  let token: string | undefined;
  const call = async (tool: string, args: Record<string, unknown> = {}): Promise<Text> => {
    const wire = tool.startsWith("_") ? { name: "_internal", arguments: { op: tool.slice(1), args, ...(token === undefined ? {} : { token }) } } : { name: tool, arguments: args };
    const r = (await client.callTool(wire, CallToolResultSchema)) as Text;
    if (tool === "_hello" && typeof r.structuredContent?.["token"] === "string") token = r.structuredContent["token"] as string;
    return r;
  };
  const link = (await call("_hello", { claudeSessionId: `claude-${name}` })).structuredContent!;
  const s = server.current!;
  return { server, call, link, s };
}

/** A sender on device one and a reader (an MCP session) on device two. */
async function world(opts: { optOut?: boolean; relay?: RelayHarness } = {}) {
  const relay = opts.relay ?? new RelayHarness();
  const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
  if (opts.optOut === true) await new MeshFiles(devices[1]!.home.meshDir(mesh), FS).updateConfig((c) => ({ ...c, read_receipts: false }));
  const sender = await openSession(devices[0]!, mesh, relay, { name: "sender" });
  cleanup.push(() => sender.stop());
  const reader = await mcpOn(devices[1]!, mesh, relay);
  return { relay, mesh, devices, sender, reader };
}

/** The receipt statuses the sender's history holds for message `id`, oldest first. */
async function statuses(sender: MeshSession, id: string): Promise<string[]> {
  const entry = (await sender.history.query({ receipts: true })).find((e) => e.id === id);
  return (entry?.receipts ?? []).map((r) => r.status);
}

/** The `read` receipt frames the clients sent the relay. */
const readFrames = (relay: RelayHarness): Array<Record<string, unknown>> =>
  relay.sentByClients.map((t) => JSON.parse(t) as Record<string, unknown>).filter((f) => f["t"] === "receipt" && f["status"] === "read");

/** Moves the cursor past every unread item, as the plugin does, with no read mark: each gets its delivered only. */
async function takeAll(s: MeshSession): Promise<void> {
  const last = Math.max(...(await s.spool.unread()).map((i) => i.cursor));
  await fs.writeFile(join(s.files.dir, "spool", "cursor"), itemName(last));
  await pass(s);
}

const unread = (s: MeshSession) => until(async () => (await s.spool.unread()).length > 0, undefined, "an unread item");

describe("read receipts", () => {
  it("an inbox result is a read: delivered first, then read, once per id; the sender records it and is not woken", async () => {
    const { relay, sender, reader } = await world();
    const sent = await sender.send("reader@two", "please look");
    await unread(reader.s);
    expect(text(await reader.call("inbox"))).toContain("please look");
    await pass(reader.s);
    await until(async () => (await statuses(sender, sent.id)).includes("read"), undefined, "the read receipt");
    expect(await statuses(sender, sent.id)).toEqual(["delivered", "read"]);
    // Asked again, and another pass: nothing more is sent for it.
    expect(text(await reader.call("inbox"))).toBe("No unread items for reader@two.");
    await pass(reader.s);
    await sleep(100);
    expect(readFrames(relay)).toHaveLength(1);
    expect(await statuses(sender, sent.id)).toEqual(["delivered", "read"]);
    // History only: the sender's spool holds nothing, so no turn starts for it.
    expect(await sender.spool.unread()).toEqual([]);
    const entry = (await sender.history.query({ receipts: true })).find((e) => e.id === sent.id)!;
    expect(deliveryNote(entry)).toBe("reader@two read: put in front of its agent (advisory, not proof that anyone acted on it)");
  });

  it("an inbox peek is a read too, sent only once the item is delivered", async () => {
    const { relay, sender, reader } = await world();
    const sent = await sender.send("reader@two", "peeked");
    await unread(reader.s);
    expect(text(await reader.call("inbox", { peek: true }))).toContain("peeked");
    await pass(reader.s);
    await sleep(100);
    // Still unread on this side: nothing is delivered, so no read goes either.
    expect(readFrames(relay)).toHaveLength(0);
    expect(await statuses(sender, sent.id)).toEqual([]);
    expect(text(await reader.call("inbox"))).toContain("peeked");
    await until(async () => (await statuses(sender, sent.id)).length === 2, undefined, "both receipts");
    expect(await statuses(sender, sent.id)).toEqual(["delivered", "read"]);
    expect(readFrames(relay)).toHaveLength(1);
  });

  it("a wait result is a read", async () => {
    const { sender, reader } = await world();
    const sent = await sender.send("reader@two", "waited for");
    expect(text(await reader.call("wait", { timeout_s: 3 }))).toContain("waited for");
    await until(async () => (await statuses(sender, sent.id)).includes("read"), undefined, "the read receipt");
    expect(await statuses(sender, sent.id)).toEqual(["delivered", "read"]);
  });

  it("room and * messages stay at delivered", async () => {
    const { relay, sender, reader } = await world();
    await reader.call("rooms", { action: "join", room: "#ops" });
    await sender.joinRoom("#ops");
    const room = await sender.send("#ops", "to the room");
    const all = await sender.send("*", "to everyone");
    await until(async () => (await reader.s.spool.unread()).length >= 2, undefined, "both items");
    expect(text(await reader.call("inbox"))).toContain("to everyone");
    await until(async () => (await statuses(sender, room.id)).length > 0 && (await statuses(sender, all.id)).length > 0, undefined, "the delivered receipts");
    await pass(reader.s);
    await sleep(100);
    expect(await statuses(sender, room.id)).toEqual(["delivered"]);
    expect(await statuses(sender, all.id)).toEqual(["delivered"]);
    expect(readFrames(relay)).toHaveLength(0);
  });

  it("a read from a room or * member is dropped by the sender, whether it knows the send from this run or from history", async () => {
    const { sender, reader } = await world();
    await reader.call("rooms", { action: "join", room: "#ops" });
    await sender.joinRoom("#ops");
    const room = await sender.send("#ops", "to the room");
    const all = await sender.send("*", "to everyone");
    const both = await sender.send(["reader@two", "#ops"], "named and in the room");
    await until(async () => (await reader.s.spool.unread()).length >= 3, undefined, "the three items");
    await takeAll(reader.s);
    await until(async () => (await statuses(sender, room.id)).length > 0 && (await statuses(sender, all.id)).length > 0 && (await statuses(sender, both.id)).length > 0, undefined, "the delivered receipts");
    // A modified client in the room claims to have read what it was not sent by name.
    const forge = (id: string) => reader.s.link!.send({ t: "receipt", id, to: reader.s.address, status: "read" });
    forge(room.id);
    forge(all.id);
    forge(both.id);
    await until(async () => (await statuses(sender, both.id)).includes("read"), undefined, "the named recipient's read");
    // As a new process: the sends are known from history only.
    (sender as unknown as { sentIds: Map<string, unknown> }).sentIds.clear();
    const later = await sender.send("reader@two", "after a restart");
    (sender as unknown as { sentIds: Map<string, unknown> }).sentIds.clear();
    await unread(reader.s);
    await takeAll(reader.s);
    await until(async () => (await statuses(sender, later.id)).length > 0, undefined, "its delivered receipt");
    forge(room.id);
    forge(later.id);
    await until(async () => (await statuses(sender, later.id)).includes("read"), undefined, "the read found through history");
    await sleep(100);
    expect(await statuses(sender, room.id)).toEqual(["delivered"]);
    expect(await statuses(sender, all.id)).toEqual(["delivered"]);
    expect(await statuses(sender, both.id)).toEqual(["delivered", "read"]);
    expect(await statuses(sender, later.id)).toEqual(["delivered", "read"]);
  });

  it("reads wanted while the relay does not list the feature wait, and go on the first link whose relay does", async () => {
    const relay = new RelayHarness();
    let old = true;
    relay.toClient = (t) => {
      const f = JSON.parse(t) as Record<string, unknown>;
      if (f["t"] !== "ready" || !old) return t;
      delete f["features"];
      return JSON.stringify(f);
    };
    const { sender, reader } = await world({ relay });
    const sent = await sender.send("reader@two", "read before the upgrade");
    await unread(reader.s);
    expect(text(await reader.call("inbox"))).toContain("read before the upgrade");
    await until(async () => (await statuses(sender, sent.id)).length > 0, undefined, "the delivered receipt");
    await pass(reader.s);
    await sleep(100);
    expect(readFrames(relay)).toHaveLength(0);
    // The relay is upgraded: the next connection's ready lists `read`.
    old = false;
    relay.dropAll();
    await until(async () => (await statuses(sender, sent.id)).includes("read"), undefined, "the read on the new link");
    expect(await statuses(sender, sent.id)).toEqual(["delivered", "read"]);
    expect(readFrames(relay)).toHaveLength(1);
  });

  it("a read wanted while a reconnect's ready is being handled goes when that ready is handled, not lost", async () => {
    const { relay, sender, reader } = await world();
    const sent = await sender.send("reader@two", "read across a reconnect");
    await unread(reader.s);
    const [item] = await reader.s.spool.unread();
    // Taken without a mark, so its delivered goes and nothing is wanted yet.
    await fs.writeFile(join(reader.s.files.dir, "spool", "cursor"), itemName(item!.cursor));
    await pass(reader.s);
    await until(async () => (await statuses(sender, sent.id)).length > 0, undefined, "the delivered receipt");
    // The agent is shown it while the new connection's ready is still being handled.
    const inside = reader.s as unknown as { onReady: (...a: unknown[]) => Promise<void> };
    const real = inside.onReady.bind(reader.s);
    inside.onReady = (...a: unknown[]) => {
      inside.onReady = real;
      reader.s.readByAgent([sent.id]);
      return real(...a);
    };
    const atReady = new Promise<number>((resolve) => reader.s.once("ready", () => resolve(readFrames(relay).length)));
    relay.dropAll();
    // Sent as that ready is handled, without waiting for the next sweep.
    expect(await atReady).toBe(1);
    await until(async () => (await statuses(sender, sent.id)).includes("read"), undefined, "the read receipt");
    expect(await statuses(sender, sent.id)).toEqual(["delivered", "read"]);
  });

  it("the plugin's mark for an item it handed into a turn is a read; a mark for any other id sends nothing", async () => {
    const { relay, sender, reader } = await world();
    const readDir = reader.link["read"];
    expect(readDir).toBe(join(reader.s.files.dir, "read"));
    const sent = await sender.send("reader@two", "for the turn");
    await unread(reader.s);
    const [item] = await reader.s.spool.unread();
    // As the plugin does: the mark once the engine took the turn, then the cursor past the item.
    await fs.writeFile(join(readDir as string, `${sent.id}.read`), "");
    await fs.writeFile(join(reader.s.files.dir, "spool", "cursor"), itemName(item!.cursor));
    await pass(reader.s);
    await until(async () => (await statuses(sender, sent.id)).includes("read"), undefined, "the read receipt");
    expect(await statuses(sender, sent.id)).toEqual(["delivered", "read"]);
    expect(await fs.readdir(readDir as string)).toEqual([]);
    // An id this session never had delivered to it: the mark is taken and nothing is sent.
    await fs.writeFile(join(readDir as string, `${ulid()}.read`), "");
    await pass(reader.s);
    await pass(reader.s);
    expect(await fs.readdir(readDir as string)).toEqual([]);
    expect(readFrames(relay)).toHaveLength(1);
  });

  it("a mark written before the cursor passes the item waits for its delivered; a room item's mark is dropped", async () => {
    const { relay, sender, reader } = await world();
    const readDir = reader.link["read"] as string;
    const wanted = (reader.s as unknown as { readWanted: Set<string> }).readWanted;
    await reader.call("rooms", { action: "join", room: "#ops" });
    await sender.joinRoom("#ops");
    const room = await sender.send("#ops", "room item");
    const sent = await sender.send("reader@two", "direct item");
    await until(async () => (await reader.s.spool.unread()).length >= 2, undefined, "both items");
    // Marked as the engine takes the turn, before the plugin moves the cursor.
    await fs.writeFile(join(readDir, `${room.id}.read`), "");
    await fs.writeFile(join(readDir, `${sent.id}.read`), "");
    await pass(reader.s);
    expect([...wanted]).toEqual([sent.id]);
    expect(readFrames(relay)).toHaveLength(0);
    const last = Math.max(...(await reader.s.spool.unread()).map((i) => i.cursor));
    await fs.writeFile(join(reader.s.files.dir, "spool", "cursor"), itemName(last));
    await pass(reader.s);
    await until(async () => (await statuses(sender, sent.id)).includes("read"), undefined, "the read receipt");
    expect(await statuses(sender, sent.id)).toEqual(["delivered", "read"]);
    await until(async () => (await statuses(sender, room.id)).length > 0, undefined, "the room item's delivered");
    expect(await statuses(sender, room.id)).toEqual(["delivered"]);
    expect(readFrames(relay)).toHaveLength(1);
  });

  it("a mark for an item the cursor passed after the sweep looked is kept until that item is delivered", async () => {
    const { relay, sender, reader } = await world();
    const readDir = reader.link["read"] as string;
    const sent = await sender.send("reader@two", "raced");
    await unread(reader.s);
    const [item] = await reader.s.spool.unread();
    // A sweep that read the cursor just before the plugin moved it: it takes nothing this time.
    const spool = reader.s.spool as unknown as { sweep: () => Promise<unknown[]> };
    const real = spool.sweep.bind(spool);
    spool.sweep = async () => ((spool.sweep = real), []);
    await fs.writeFile(join(reader.s.files.dir, "spool", "cursor"), itemName(item!.cursor));
    await fs.writeFile(join(readDir, `${sent.id}.read`), "");
    await pass(reader.s);
    expect([...(reader.s as unknown as { readWanted: Set<string> }).readWanted]).toEqual([sent.id]);
    expect(readFrames(relay)).toHaveLength(0);
    await pass(reader.s);
    await until(async () => (await statuses(sender, sent.id)).includes("read"), undefined, "the read receipt");
    expect(await statuses(sender, sent.id)).toEqual(["delivered", "read"]);
  });

  it("a marked item the cursor passed while its file could not be read gets both receipts once it can", async () => {
    const { relay, sender, reader } = await world();
    const sent = await sender.send("reader@two", "on a bad disk");
    await unread(reader.s);
    const [item] = await reader.s.spool.unread();
    const file = join(reader.s.spool.dir, itemName(item!.cursor));
    const readFile = fsOps.readFile;
    fsOps.readFile = async (p) => (p === file ? Promise.reject(Object.assign(new Error("EIO: read"), { code: "EIO" })) : readFile(p));
    try {
      await fs.writeFile(join(reader.link["read"] as string, `${sent.id}.read`), "");
      await fs.writeFile(join(reader.s.files.dir, "spool", "cursor"), itemName(item!.cursor));
      await pass(reader.s);
      await pass(reader.s);
      expect(await statuses(sender, sent.id)).toEqual([]);
    } finally {
      fsOps.readFile = readFile;
    }
    await pass(reader.s);
    await until(async () => (await statuses(sender, sent.id)).includes("read"), undefined, "the read receipt");
    expect(await statuses(sender, sent.id)).toEqual(["delivered", "read"]);
    expect(await fs.readdir(reader.link["read"] as string)).toEqual([]);
    expect(readFrames(relay)).toHaveLength(1);
  });

  /** A world where the reader's device lets the sender's relayed text through. */
  async function relayedWorld(opts: { optOut?: boolean } = {}) {
    const w = await world(opts);
    const [one, two] = w.devices as [TestDevice, TestDevice];
    await new MeshFiles(two.home.meshDir(w.mesh), FS).updateConfig((c) => ({ ...c, policy: { ...c.policy, [one.device.id]: "deliver-relayed" } }));
    return w;
  }
  /** What the plugin does with a relayed item it appended to a running turn. */
  const mark = (reader: { link: Record<string, unknown> }, id: string) => fs.writeFile(join(reader.link["read"] as string, `${id}.read`), "");
  const passed = async (s: MeshSession, cursor: number) => fs.writeFile(join(s.files.dir, "spool", "cursor"), itemName(cursor));

  it("a relayed item the plugin showed the agent is not returned by inbox again (#375)", async () => {
    const { sender, reader } = await relayedWorld();
    const shown = await sender.send("reader@two", "a worker's answer", { relayed: true });
    const kept = await sender.send("reader@two", "left in the pane", { relayed: true });
    await until(async () => (await reader.s.spool.unread()).length === 2, undefined, "both items");
    await mark(reader, shown.id);
    await passed(reader.s, Math.max(...(await reader.s.spool.unread()).map((i) => i.cursor)));
    await pass(reader.s);
    const inbox = text(await reader.call("inbox"));
    expect(inbox).toContain("left in the pane");
    expect(inbox).not.toContain("a worker's answer");
    await until(async () => (await statuses(sender, shown.id)).includes("read"), undefined, "the read receipt");
    expect(await statuses(sender, kept.id)).toContain("delivered");
  });

  it("a relayed item marked only after a pass kept it for inbox is taken out again (#375)", async () => {
    const { sender, reader } = await relayedWorld();
    const sent = await sender.send("reader@two", "a worker's answer", { relayed: true });
    await unread(reader.s);
    const [item] = await reader.s.spool.unread();
    await passed(reader.s, item!.cursor);
    await pass(reader.s);
    expect((await reader.s.spool.relayed()).map((i) => i.id)).toEqual([sent.id]);
    // The box cannot give it up at the first try (Windows, a file in use): the next pass does.
    const spool = reader.s.spool as unknown as { dismissRelayed: (ids?: readonly string[]) => Promise<{ removed: number; left: string[] }> };
    const real = spool.dismissRelayed.bind(spool);
    spool.dismissRelayed = async (ids) => ((spool.dismissRelayed = real), { removed: 0, left: [...ids!] });
    await mark(reader, sent.id);
    await pass(reader.s);
    expect(await reader.s.spool.relayed()).toHaveLength(1);
    await pass(reader.s);
    expect(await reader.s.spool.relayed()).toEqual([]);
    expect(text(await reader.call("inbox"))).toBe("No unread items for reader@two.");
  });

  it("with read_receipts false, what the plugin showed is still not returned again, and no read is sent (#375)", async () => {
    const { relay, sender, reader } = await relayedWorld({ optOut: true });
    const sent = await sender.send("reader@two", "a worker's answer", { relayed: true });
    await unread(reader.s);
    await mark(reader, sent.id);
    await passed(reader.s, (await reader.s.spool.unread())[0]!.cursor);
    await pass(reader.s);
    expect(text(await reader.call("inbox"))).toBe("No unread items for reader@two.");
    await until(async () => (await statuses(sender, sent.id)).length > 0, undefined, "the delivered receipt");
    await pass(reader.s);
    expect(readFrames(relay)).toHaveLength(0);
  });

  it("with read_receipts false in mesh.json, no read is sent", async () => {
    const { relay, sender, reader } = await world({ optOut: true });
    const sent = await sender.send("reader@two", "not told");
    await unread(reader.s);
    expect(text(await reader.call("inbox"))).toContain("not told");
    await until(async () => (await statuses(sender, sent.id)).length > 0, undefined, "the delivered receipt");
    await pass(reader.s);
    await sleep(100);
    expect(await statuses(sender, sent.id)).toEqual(["delivered"]);
    expect(readFrames(relay)).toHaveLength(0);
  });

  it("a relay that does not list the feature gets no read receipt", async () => {
    const relay = new RelayHarness();
    // An older relay: its ready names no features.
    relay.toClient = (t) => {
      const f = JSON.parse(t) as Record<string, unknown>;
      if (f["t"] !== "ready") return t;
      delete f["features"];
      return JSON.stringify(f);
    };
    const { sender, reader } = await world({ relay });
    const sent = await sender.send("reader@two", "old relay");
    await unread(reader.s);
    expect(text(await reader.call("inbox"))).toContain("old relay");
    await until(async () => (await statuses(sender, sent.id)).length > 0, undefined, "the delivered receipt");
    await pass(reader.s);
    await sleep(100);
    expect(readFrames(relay)).toHaveLength(0);
    expect(await statuses(sender, sent.id)).toEqual(["delivered"]);
  });

  it("a person's wim inbox printing an item is not a read", async () => {
    const { relay, mesh, devices, sender } = await world();
    const t = term(devices[1]!.root, relay);
    expect(await run(t, "inbox")).toBe(0);
    const sent = await sender.send(`cli@two`, "for the person");
    expect(sent.results[0]!.status).toBe("queued");
    const shown = term(devices[1]!.root, relay);
    expect(await run(shown, "inbox")).toBe(0);
    expect(said(shown)).toContain("for the person");
    await until(async () => (await statuses(sender, sent.id)).length > 0, undefined, "the delivered receipt");
    await sleep(100);
    expect(await statuses(sender, sent.id)).toEqual(["delivered"]);
    expect(readFrames(relay)).toHaveLength(0);
    void mesh;
  });

  it("keeps read waiting to its newest READ_IDS_MAX ids, the oldest dropped first", async () => {
    const { reader } = await world();
    const wanted = (reader.s as unknown as { readWanted: Set<string> }).readWanted;
    const ids = Array.from({ length: READ_IDS_MAX + 2 }, () => ulid());
    reader.s.readByAgent(ids);
    // Asked again, an id moves to the newest end instead of growing the set.
    reader.s.readByAgent([ids.at(-1)!]);
    expect(wanted.size).toBe(READ_IDS_MAX);
    expect(wanted.has(ids[0]!)).toBe(false);
    expect(wanted.has(ids[1]!)).toBe(false);
    expect(wanted.has(ids[2]!)).toBe(true);
    expect([...wanted].at(-1)).toBe(ids.at(-1));
  });

  it("history shows read as further on than delivered, whichever was recorded last", () => {
    const at = 1;
    const e: Pick<HistoryEntry, "sent" | "receipts"> = {
      sent: [{ to: "a@one", status: "routed" }, { to: "b@two", status: "routed" }],
      receipts: [
        { to: "a@one", status: "read", at },
        { to: "a@one", status: "delivered", at },
        { to: "b@two", status: "delivered", at },
      ],
    };
    expect(deliveryNote(e)).toBe("a@one read: put in front of its agent (advisory, not proof that anyone acted on it); b@two delivered: its session took it, not known to be read");
  });
});
