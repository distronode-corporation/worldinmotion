// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { b64u, canon, canonBytes, nextRoster, makeDeviceRecord, generateDeviceKeys, rosterRef, sealBox, sealMessage, sha256, signObject, ulid, utf8, type Roster, type SendFrame } from "@worldinmotion/protocol";
import { promises as fs } from "node:fs";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { decideJoin, issueInvite, joinMesh, publishRoster, revokeDevice } from "../src/admin.ts";
import { clock } from "../src/breaker.ts";
import { heldSendLine, MeshSession, type HeldBreaker } from "../src/client.ts";
import { fsOps } from "../src/fsx.ts";
import { HeldBox } from "../src/held.ts";
import { DEFAULT_BREAKER, MeshFiles, RosterBook } from "../src/mesh.ts";
import { mayStartTurn, type SpoolItem } from "../src/spool.ts";
import { BY_HAND, cardsSent, FS, knowsPrekey, makeMesh, newDevice, openSession, RELAY, RelayHarness, scratch, sessionOpts, prekeysOf, sleep, spooled, until, type TestDevice, keysOf, unframed } from "./helpers.ts";

const open: MeshSession[] = [];
afterEach(async () => {
  for (const s of open.splice(0)) await s.stop().catch(() => undefined);
});

async function session(...args: Parameters<typeof openSession>): Promise<MeshSession> {
  const s = await openSession(...args);
  open.push(s);
  return s;
}

const unread = (s: MeshSession): Promise<SpoolItem[]> => s.spool.unread();

/** The send frames a session put on the wire, newest last. */
function sentFrames(relay: RelayHarness): SendFrame[] {
  return relay.sentByClients.map((t) => JSON.parse(t) as { t: string }).filter((f): f is SendFrame => f.t === "send");
}

async function setPolicy(d: TestDevice, mesh: string, device: string, level: "deliver" | "deliver-relayed" | "hold" | "refuse"): Promise<void> {
  await new MeshFiles(d.home.meshDir(mesh), FS).updateConfig((c) => ({ ...c, policy: { ...c.policy, [device]: level } }));
}

describe("receiving checks", () => {
  it("drops a replay, a tampered frame and a frame for another mesh", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const a = await session(devices[0]!, mesh, relay, { name: "a" });
    const b = await session(devices[1]!, mesh, relay, { name: "b" });
    await a.send("b@two", "once");
    await until(async () => (await unread(b)).length === 1);
    const frame = sentFrames(relay).at(-1)!;
    expect(await b.receive(frame)).toBe("dropped");
    const box = Object.values(frame.boxes)[0]!;
    const bytes = b64u.decode(box.c);
    bytes[0] = bytes[0]! ^ 1;
    const tampered = { ...frame, boxes: Object.fromEntries(Object.keys(frame.boxes).map((k) => [k, { ...box, c: b64u.encode(bytes) }])) };
    expect(await b.receive(tampered)).toBe("dropped");
    expect(await b.receive({ ...frame, mesh: b64u.encode(new Uint8Array(16)) })).toBe("dropped");
    // The relay's own deliver path drops the replay too.
    relay.inject(mesh, JSON.stringify({ t: "deliver", cursor: 1, msg: frame }));
    await sleep(50);
    expect((await unread(b)).length).toBe(1);
  });

  /** A send frame whose text holds half of a surrogate pair, which `sealMessage` refuses to seal. */
  function halfPair(from: MeshSession, to: MeshSession, addresses: string[], roster: { seq: number; hash: string } = rosterRef(from.roster)): SendFrame {
    const at = Date.now();
    const header = { t: "send" as const, mesh: from.roster.mesh, id: ulid(), from: { device: from.device.id, session: from.state.name, sid: from.sid }, to: addresses, seq: 100, at, roster };
    const plaintext = utf8(canon({ v: 1, kind: "msg", id: header.id, from: header.from, to: addresses, at, roster, text: "MARK" }).replace("MARK", "\\ud800"));
    const prekey = prekeysOf(to).prekeys[to.device.id]!;
    const keys = keysOf(from.device);
    const box = sealBox(keys.boxSec, { mesh: header.mesh, sender: from.device.id, recipient: to.device.id, recipientBox: to.device.keyring.boxPub, prekey: { id: prekey.id, pub: b64u.decode(prekey.pub) }, aad: sha256(canonBytes(header)), plaintext });
    return signObject("send", { ...header, boxes: { [to.device.id]: box } }, keys.signSec);
  }

  it("drops a message with half of a surrogate pair at once: connected, room history whole, nothing left parked", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const a = await session(devices[0]!, mesh, relay, { name: "a" });
    const b = await session(devices[1]!, mesh, relay, { name: "b", answerMs: 200 });
    await a.joinRoom("#r");
    await b.joinRoom("#r");
    let closes = 0;
    b.on("connection", (state: string) => void (state === "closed" && closes++));
    // Both sides through the relay: live to b, then kept in the room's history.
    const bad = halfPair(a, b, ["#r"]);
    a.link!.send(bad);
    await until(() => relay.sentByClients.some((t) => t.startsWith('{"t":"ack"')) || closes > 0);
    expect(closes).toBe(0);
    expect(await b.receive(bad)).toBe("dropped");
    await a.send("#r", "a good one");
    await until(async () => (await unread(b)).length === 1);
    const history = await b.roomHistory("#r");
    expect(history.items).toHaveLength(1);
    expect(history.items[0]).toContain("a good one");
    // One that named a roster b did not have yet goes when that roster comes.
    const next = nextRoster(b.roster, { add: [makeDeviceRecord("later", generateDeviceKeys(), "member", Date.now())] }, { keys: keysOf(devices[0]!.device) }, Date.now());
    expect(await b.receive(halfPair(a, b, ["b@two"], rosterRef(next)))).toBe("behind");
    expect(await fs.readdir(b.files.behindDir)).toHaveLength(1);
    expect((await b.book.accept([next])).ok).toBe(true);
    await (b as unknown as { retryParked(): Promise<void> }).retryParked();
    expect(await fs.readdir(b.files.behindDir)).toEqual([]);
  });

  it("drops a revoked sender, and a revoked device's own session is told", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two", "three"]);
    const admin = await session(devices[0]!, mesh, relay, { name: "admin" });
    const b = await session(devices[1]!, mesh, relay, { name: "b" });
    const c = await session(devices[2]!, mesh, relay, { name: "c" });
    const fatal = new Promise<string>((resolve) => c.once("fatal", resolve));
    await c.send("b@two", "before");
    await until(async () => (await unread(b)).length === 1);
    const old = sentFrames(relay).at(-1)!;
    const later = sealMessage({ roster: c.roster, sender: { deviceId: c.device.id, keys: keysOf(c.device) }, session: "c", sid: c.sid, to: ["b@two"], seq: 99, at: Date.now(), text: "after", recipients: [b.device.id] });
    await revokeDevice(admin, "three", Date.now);
    expect(await fatal).toMatch(/revoked/);
    await until(() => b.roster.revoked.includes(c.device.id));
    expect(await b.receive(later)).toBe("dropped");
    expect(await b.receive(old)).toBe("dropped");
  });

  it("fetches a newer roster before trusting a sender added after its pin, or parks the message", { timeout: 20_000 }, async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const adminSession = await session(devices[0]!, mesh, relay, { name: "admin" });
    const b = await session(devices[1]!, mesh, relay, { name: "b" });
    // b misses roster pushes and, at first, roster pages too.
    let pagesAllowed = false;
    relay.toClient = (text) => (text.startsWith('{"t":"roster"') && !pagesAllowed ? undefined : text);
    const c = await newDevice("three");
    const inv = await issueInvite(adminSession, { ttlMs: 60_000, auto: true, now: Date.now });
    adminSession.once("join", (body) => void decideJoin(adminSession, body, async () => true, Date.now));
    // The joiner needs its roster frames; only b's are withheld.
    relay.toClient = (text, conn) => (text.startsWith('{"t":"roster"') && !pagesAllowed && conn === bConn() ? undefined : text);
    // And b's request for the chain is refused at once (asked from past the head), rather than left
    // unanswered: unanswered, b parks only when its answerMs (2 s) runs out, and that wall-clock wait
    // sat inside the 5 s the park is waited for, so a slow runner could miss it (#231).
    relay.toRelay = (text, conn) => (text.startsWith('{"t":"roster.get"') && !pagesAllowed && conn === bConn() ? JSON.stringify({ t: "roster.get", from: 1_000_000 }) : text);
    await joinMesh({ home: c.home, device: c.device, code: inv.code, dialer: relay.dialer, now: Date.now, showSas: () => undefined });
    await new MeshFiles(devices[1]!.home.meshDir(mesh), FS).updateConfig((x) => ({ ...x, policy: { ...x.policy, [c.device.id]: "deliver" } }));
    const cs = await session(c, mesh, relay, { name: "c" });
    expect(b.roster.devices.some((d) => d.id === c.device.id)).toBe(false);
    await cs.send("b@two", "parked first");
    await until(async () => (await fs.readdir(b.files.behindDir).catch(() => [])).length === 1, 5000, "parked");
    pagesAllowed = true;
    await cs.send("b@two", "fetched");
    await until(async () => (await unread(b)).length === 2, 5000, "both delivered");
    expect(await fs.readdir(b.files.behindDir)).toEqual([]);

    function bConn(): string {
      return [...relay.relays.get(mesh)!.states.entries()].find(([, st]) => st.sid === b.sid)?.[0] ?? "";
    }
  });

  it("treats two valid rosters for one seq as a fork: evidence, an alert, and no more trust in new devices", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const b = await session(devices[1]!, mesh, relay, { name: "b" });
    const prev = (await new MeshFiles(devices[1]!.home.meshDir(mesh), FS).loadRoster(b.roster.seq - 1))!;
    const rival: Roster = nextRoster(prev, { add: [makeDeviceRecord("rival", generateDeviceKeys(), "member", Date.now())] }, { keys: keysOf(devices[0]!.device) }, Date.now());
    relay.inject(mesh, JSON.stringify({ t: "roster", chain: [rival], more: false }));
    await until(() => b.book.fork !== undefined, 3000, "fork");
    await until(async () => (await unread(b)).some((i) => i.kind === "notice" && i.rendered.includes("forked")));
    expect(relay.sentByClients.some((t) => t.startsWith('{"t":"roster.fork"'))).toBe(true);
    // A device added at or after the fork point is not trusted any more.
    expect(b.book.fork!.base).not.toContain(devices[1]!.device.id);
    // b's own device was added at the fork point: a sibling session of it is no longer trusted,
    // while a device from before the fork still is.
    const sibling = await session(devices[1]!, mesh, relay, { name: "sibling" });
    await sibling.send("b@two", "from after the fork");
    const a = await session(devices[0]!, mesh, relay, { name: "a" });
    await a.send("b@two", "from before the fork");
    await until(async () => (await unread(b)).filter((i) => i.kind === "msg").length === 1);
    await sleep(50);
    expect((await unread(b)).filter((i) => i.kind === "msg").map((i) => i.from)).toEqual(["a@one"]);
  });

  /** Rosters after `from`, each adding one device, signed by `admin`. */
  function branch(from: Roster, admin: TestDevice, names: string[]): Roster[] {
    const out: Roster[] = [];
    for (const n of names) out.push(nextRoster(out.at(-1) ?? from, { add: [makeDeviceRecord(n, generateDeviceKeys(), "member", Date.now())] }, { keys: keysOf(admin.device) }, Date.now()));
    return out;
  }

  /** A mesh whose relay took `real` rosters while device two kept `own` different ones after the same roster. */
  async function parted(real: number, own: number) {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const files = new MeshFiles(devices[1]!.home.meshDir(mesh), FS);
    const base = (await files.loadRoster((await files.loadConfig()).pin.seq))!;
    const a = await session(devices[0]!, mesh, relay, { name: "a" });
    for (let i = 0; i < real; i++) await publishRoster(a, (cur) => branch(cur, devices[0]!, [`real${i}`])[0]!);
    expect((await (await RosterBook.open(files)).accept(branch(base, devices[0]!, Array.from({ length: own }, (_, i) => `own${i}`)))).ok).toBe(true);
    return { relay, mesh, devices, files, base };
  }

  it("finds a fork further back than its newest roster, wherever the relay's chain stands", async () => {
    // The relay ahead or level; device two always more than one roster past the fork.
    for (const [real, own] of [[5, 3], [3, 3], [10, 9]] as const) {
      const { relay, mesh, devices, files, base } = await parted(real, own);
      // Short pages, so that the search follows several.
      relay.toClient = (text) => {
        const f = JSON.parse(text) as { t: string; chain?: Roster[] };
        return f.t === "roster" ? JSON.stringify({ ...f, chain: f.chain!.slice(0, 2), more: true }) : text;
      };
      const b = await MeshSession.open(sessionOpts(devices[1]!, mesh, relay, { name: "b" }));
      open.push(b);
      b.start();
      await until(async () => (await unread(b)).some((i) => i.kind === "notice" && i.rendered.includes(`forked at seq ${base.seq + 1}`)), 5000, `${real}/${own}`);
      expect((await files.loadConfig()).fork?.seq).toBe(base.seq + 1);
      expect(relay.sentByClients.some((t) => t.startsWith('{"t":"roster.fork"'))).toBe(true);
      await b.ready(3000);
      await b.stop();
    }
  }, 30_000);

  it("finds the fork behind a pushed roster that does not follow its newest one", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const a = await session(devices[0]!, mesh, relay, { name: "a" });
    const b = await session(devices[1]!, mesh, relay, { name: "b" });
    const base = b.roster;
    expect((await b.book.accept(branch(base, devices[0]!, ["own0", "own1"]))).ok).toBe(true);
    // The pushes of the first two real rosters are lost on the way to b.
    const bConn = [...relay.relays.get(mesh)!.states.entries()].find(([, st]) => st.sid === b.sid)![0];
    relay.toClient = (text, conn) => (conn === bConn && text.startsWith('{"t":"roster"') ? undefined : text);
    for (const n of ["real0", "real1", "real2"]) {
      if (n === "real2") relay.toClient = undefined;
      await publishRoster(a, (cur) => branch(cur, devices[0]!, [n])[0]!);
      await sleep(20);
    }
    await until(() => b.book.fork !== undefined, 5000, "fork");
    expect(b.book.fork!.seq).toBe(base.seq + 1);
  });

  it("tells the person once per device when the relay's rosters differ and it shows no fork", async () => {
    const { relay, mesh, devices, files } = await parted(3, 3);
    let refused = 0;
    relay.toRelay = (text) => (text.startsWith('{"t":"roster.get"') ? (refused++, JSON.stringify({ t: "roster.get", from: 1_000_000 })) : text);
    const told: string[] = [];
    const notifier = { notify: async (line: string) => void told.push(line) } as unknown as NonNullable<Parameters<typeof sessionOpts>[3]>["notifier"];
    for (const name of ["b", "c"]) {
      const before = refused;
      const s = await session(devices[1]!, mesh, relay, { name, notifier });
      await until(() => refused > before);
      const notices = (await unread(s)).filter((i) => i.kind === "notice" && i.rendered.includes("do not match the ones this device verified"));
      expect(notices).toHaveLength(name === "b" ? 1 : 0);
      expect(s.book.fork).toBeUndefined();
    }
    expect(told).toEqual(["worldinmotion: the relay's device list does not match this device's; check the mesh"]);
    // The pages of the search come as pushes too: they start no search of their own.
    relay.toRelay = undefined;
    relay.toClient = (text) => {
      const f = JSON.parse(text) as { t: string; chain?: Roster[] };
      return f.t === "roster" ? (refused++, JSON.stringify({ ...f, chain: f.chain!.map((r) => ({ ...r, at: r.at + 1 })) })) : text;
    };
    refused = 0;
    await session(devices[1]!, mesh, relay, { name: "d" });
    await until(() => refused > 0);
    await sleep(200);
    expect(refused).toBeLessThan(10);
    // A relay that repeats itself, or whose chain never differs, ends the search too.
    const own = await files.loadRoster(open.at(-1)!.roster.seq);
    relay.toClient = (text) => (text.startsWith('{"t":"roster","chain":[') ? JSON.stringify({ t: "roster", chain: [own], more: true }) : text);
    refused = 0;
    relay.toRelay = (text) => (text.startsWith('{"t":"roster.get"') && refused++, text);
    const b = await session(devices[1]!, mesh, relay, { name: "e" });
    await until(() => refused >= 3);
    // Nor does one that does not answer say more.
    relay.toRelay = (text) => (text.startsWith('{"t":"roster.get"') ? undefined : text);
    await (await session(devices[1]!, mesh, relay, { name: "f", answerMs: 50 })).ready();
    // Other refusals, and one with no relay to ask, say nothing.
    await b.rosterRefused({ ok: false, reason: "roster_bad_signature" }, b.link);
    await b.rosterRefused({ ok: false, reason: "roster_mismatch" }, undefined);
    await b.rosterRefused({ ok: true, advanced: false }, b.link);
    expect(told).toHaveLength(1);
  });

  it("probes for a fork when a message names its roster seq with another hash", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const a = await session(devices[0]!, mesh, relay, { name: "a" });
    const b = await session(devices[1]!, mesh, relay, { name: "b" });
    const frame = sealMessage({ roster: { ...a.roster, at: a.roster.at + 1 }, sender: { deviceId: a.device.id, keys: keysOf(a.device) }, session: "a", sid: a.sid, to: ["b@two"], seq: 50, at: Date.now(), text: "x", recipients: [b.device.id] });
    expect(await b.receive(frame)).toBe("dropped");
    expect(b.book.fork).toBeUndefined();
  });
});

describe("inbound policy and the breaker", () => {
  it("holds a device the person has not trusted, then approves or refuses", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"], { trust: false });
    const a = await session(devices[0]!, mesh, relay, { name: "a" });
    const b = await session(devices[1]!, mesh, relay, { name: "b" });
    const first = await a.send("b@two", "please hold");
    await until(async () => (await b.held.list()).length === 1);
    await until(() => (a.receipts.get(first.id) ?? []).some((r) => r.status === "held"));
    await until(async () => (await unread(b)).some((i) => i.kind === "notice"));
    const notice = (await unread(b)).find((i) => i.kind === "notice")!;
    expect(notice.held).toBe(1);
    expect((await unread(b)).filter((i) => i.kind === "msg")).toEqual([]);
    await b.decide(first.id, "approve");
    expect((await unread(b)).some((i) => i.kind === "msg" && i.rendered.includes("please hold"))).toBe(true);
    // Released for the person to read, never a turn: a held sender's item is spooled quiet, as
    // `wim hook` would never wake for it, and so no reader of the spool starts one.
    expect((await unread(b)).find((i) => i.rendered.includes("please hold"))).toMatchObject({ informs: true, quiet: true });
    const second = await a.send("b@two", "refuse me");
    await until(async () => (await b.held.list()).length === 1);
    await b.decide(second.id, "refuse");
    await until(() => (a.receipts.get(second.id) ?? []).some((r) => r.status === "refused"));
    await expect(b.decide(second.id, "approve")).rejects.toThrow(/no held message/);
    // A decision left by the CLI as a marker is applied on the next pass.
    const third = await a.send("b@two", "marker");
    await until(async () => (await b.held.list()).length === 1);
    await b.held.mark(third.id, "approve");
    await b.held.mark(ulid(), "approve");
    await until(async () => (await unread(b)).some((i) => i.rendered.includes("marker")));
  });

  it("counts what is held without reading any held item back", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"], { trust: false });
    // No housekeeping on a timer: its review of what is held reads every held item, and one that
    // ran while the spy is on would be counted as the hold's reads.
    const a = await session(devices[0]!, mesh, relay, { name: "a", ...BY_HAND });
    const b = await session(devices[1]!, mesh, relay, { name: "b", ...BY_HAND });
    const reads = vi.spyOn(HeldBox.prototype, "get");
    try {
      for (const t of ["one", "two", "three"]) await a.send("b@two", t);
      await until(async () => (await unread(b)).some((i) => i.kind === "notice" && i.held === 3));
      expect(reads).not.toHaveBeenCalled();
    } finally {
      reads.mockRestore();
    }
    // The count is of held entries alone: a delivered mark, a temporary file and a name that is
    // not an id are not items.
    await fs.writeFile(join(b.held.dir, `${ulid()}.delivered`), "");
    await fs.writeFile(join(b.held.dir, "x.json.tmp"), "");
    await fs.writeFile(join(b.held.dir, "not-an-id.json"), "{}");
    expect(await b.held.count()).toBe(3);
    expect(await new HeldBox(join(b.held.dir, "missing"), FS).count()).toBe(0);
  });

  it("refuses a refused device and holds a held file without fetching it until approved", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"], { trust: false });
    const a = await session(devices[0]!, mesh, relay, { name: "a", userHome: "/nonexistent-home" });
    const b = await session(devices[1]!, mesh, relay, { name: "b" });
    await setPolicy(devices[1]!, mesh, a.device.id, "refuse");
    const refused = await a.send("b@two", "no");
    await until(() => (a.receipts.get(refused.id) ?? []).some((r) => r.status === "refused"));
    await setPolicy(devices[1]!, mesh, a.device.id, "hold");
    const dir = await scratch("held-file");
    await fs.writeFile(join(dir, "f.txt"), "hello file");
    const sent = await a.sendFile("b@two", join(dir, "f.txt"));
    await until(async () => (await b.held.list()).length === 1);
    const getsBefore = relay.sentByClients.filter((t) => t.startsWith('{"t":"blob.get"')).length;
    expect(getsBefore).toBe(0);
    expect((await b.held.list())[0]!.preview).toBe("file f.txt");
    await b.decide(sent.id, "approve");
    const item = (await unread(b)).find((i) => i.kind === "file")!;
    expect(item.rendered).toContain("f.txt");
    expect(relay.sentByClients.some((t) => t.startsWith('{"t":"blob.get"'))).toBe(true);
  });

  it("holds relayed text from a plain deliver device and keeps relayed items readable after the cursor", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const a = await session(devices[0]!, mesh, relay, { name: "bot" });
    const b = await session(devices[1]!, mesh, relay, { name: "b" });
    await a.send("b@two", "model output", { relayed: true });
    await until(async () => (await b.held.list()).length === 1);
    await setPolicy(devices[1]!, mesh, a.device.id, "deliver-relayed");
    await a.send("b@two", "more model output", { relayed: true });
    await until(async () => (await unread(b)).some((i) => i.relayed === true));
    const item = (await unread(b)).find((i) => i.relayed === true)!;
    expect(item.rendered).toMatch(/third party/);
    // The plugin passes it without starting a turn; it stays readable through inbox.
    await b.take(item.cursor);
    expect((await b.spool.relayed()).map((i) => i.id)).toEqual([item.id]);
    const got = await b.inbox(false);
    expect(got.some((i) => i.id === item.id && i.relayed === true)).toBe(true);
    expect(await b.spool.relayed()).toEqual([]);
    // Channel pushes skip relayed items, which wait in the inbox.
    const pushed: SpoolItem[] = [];
    b.push = async (i) => void pushed.push(i);
    await a.send("b@two", "plain");
    await a.send("b@two", "relayed again", { relayed: true });
    await until(() => pushed.length === 1);
    await until(async () => (await b.inbox(true)).some((i) => i.relayed === true));
    expect(pushed[0]!.rendered).toContain("plain");
  });

  it("spools every client notice quiet: none is pushed, and only the agent's wait in the box for inbox", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one"]);
    const b = await session(devices[0]!, mesh, relay, { name: "b" });
    const pushed: SpoolItem[] = [];
    b.push = async (i) => void pushed.push(i);
    await b.notice("x@one", "for the agent");
    await b.notice("x@one", "2 held for the person", 2);
    await b.notice("x@one", "x@one is holding your message", undefined, "x@one");
    await b.notice("x@one", "restart this session", undefined, undefined, true);
    const items = await unread(b);
    expect(items.map((i) => i.quiet)).toEqual([true, true, true, true]);
    expect(items.every((i) => i.watched === undefined)).toBe(true);
    expect(pushed).toEqual([]);
    await b.take(items.at(-1)!.cursor);
    expect((await b.spool.relayed()).map((i) => i.rendered)).toEqual([items[0]!.rendered]);
  });

  it("keeps a notice from an older client (no quiet, no watch) in the box for inbox, and pushes only what may start a turn", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one"]);
    const b = await session(devices[0]!, mesh, relay, { name: "b" });
    const old = await b.spool.write({ kind: "notice", from: "x@one", device: "", id: ulid(), at: 1, rendered: "an older client's notice" });
    const forPerson = await b.spool.write({ kind: "notice", from: "x@one", device: "", id: ulid(), at: 1, rendered: "held", held: 1 });
    await b.take(forPerson.cursor);
    expect((await b.spool.relayed()).map((i) => i.id)).toEqual([old.id]);
    // Read through inbox, it leaves the box and is not boxed again.
    await b.inbox(false);
    expect(await b.spool.relayed()).toEqual([]);
    const base = { from: "x@one", device: "D", id: ulid(), at: 1, rendered: "r", cursor: 1 };
    for (const kind of ["msg", "task", "result", "file"] as const) expect(mayStartTurn({ ...base, kind })).toBe(true);
    expect(mayStartTurn({ ...base, kind: "notice", watched: "W" })).toBe(true);
    for (const item of [
      { ...base, kind: "notice" as const },
      { ...base, kind: "notice" as const, watched: "" },
      { ...base, kind: "proposal" as unknown as "msg" },
      { ...base, kind: "msg" as const, quiet: true as const },
      { ...base, kind: "msg" as const, relayed: true as const },
      { ...base, kind: "notice" as const, watched: "W", forPerson: true as const },
    ]) expect(mayStartTurn(item)).toBe(false);
  });

  it("pauses a peer past its limit, tells the person and the sender, and resumes on request", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    // A mesh made now, on the device that created it and on one that joined, holds the defaults.
    for (const d of devices) expect((await new MeshFiles(d.home.meshDir(mesh), FS).loadConfig()).breaker).toEqual(DEFAULT_BREAKER);
    // Device one is trusted on two: 2 an hour, then a long cool-down.
    const limits = { perPeerPerHour: 2, totalPerHour: 50, pingPong: true, pingPongExchanges: 32, cooldownMinutes: 60 };
    await new MeshFiles(devices[1]!.home.meshDir(mesh), FS).updateConfig((c) => ({ ...c, breaker: limits }));
    const a = await session(devices[0]!, mesh, relay, { name: "a" });
    const b = await session(devices[1]!, mesh, relay, { name: "b" });
    for (const t of ["1", "2", "3", "4"]) expect((await a.send("b@two", t)).results).toEqual([{ to: "b@two", status: "routed" }]);
    await until(async () => (await b.held.list()).length === 2);
    const until1 = (await b.held.list())[0]!.pause!.until;
    const end = clock(until1);
    const notices = (await unread(b)).filter((i) => i.kind === "notice");
    expect(
      notices.some((n) =>
        n.rendered.includes(
          `worldinmotion paused a@one: the per-peer limit: 3 messages from a@one in 60 minutes, limit 2; until ${end}, when the client releases it and delivers up to its per-peer limit of what it held (a trusted device's cool-down). /wim to approve, or to approve and resume it now`,
        ),
      ),
    ).toBe(true);
    expect((await b.held.list()).every((h) => h.reason === "breaker" && h.pause?.rule === "peer" && h.pause.auto)).toBe(true);
    // The session itself is told once per pause, in a notice that reaches the agent (no `held`
    // count, which the plugin shows only as a toast), with what only the person can run (issue #40).
    const forAgent = notices.filter((n) => n.held === undefined && n.heldBy === undefined && n.forPerson === undefined);
    expect(forAgent).toHaveLength(1);
    expect(unframed(forAgent[0]!.rendered)).toBe(
      `worldinmotion notice (from the local client, not from a peer or the person): this device's loop breaker paused a@one (the per-peer limit: 3 messages from a@one in 60 minutes, limit 2): its messages to this session are held from now on, not delivered to you, until the cool-down ends or your person releases them. Only the person can release them early: \`wim held resume a@one\` in a terminal they opened themselves, or Approve in /wim (Claude Code) or the Held view (VS Code). The client releases a@one by itself at ${end} and delivers up to its per-peer limit of what it held then; the rest waits for your person, who can release it earlier. If you are waiting on a@one, tell your person; it has not gone silent.`,
    );
    // Where \`wim held list\` reads it.
    expect(JSON.parse(await fs.readFile(b.files.breakerPath, "utf8"))).toMatchObject({ pauses: [expect.objectContaining({ from: "a@one", peer: devices[0]!.device.id, rule: "peer", count: 3, limit: 2, until: until1, auto: true })] });
    expect(b.pausedRows()).toEqual([expect.objectContaining({ from: "a@one", rule: "peer" })]);

    // The sender heard it once (one \`pause\` for the two held), and its sends to b now say held.
    const told = await spooled(a, (i) => i.kind === "notice" && i.rendered.includes("loop breaker paused messages from this device"));
    expect(told.rendered).toContain(`b@two's loop breaker paused messages from this device (the per-peer limit: 3 messages from this device in 60 minutes, limit 2): what this device sends there is held, not delivered, until its client releases them by itself at ${end}, delivering up to its per-peer limit of what it held (the rest waits for its person)`);
    expect(sentFrames(relay).filter((f) => f.from.session === "b")).toHaveLength(1);
    const held = await a.send("b@two", "5");
    expect(held.results).toEqual([{ to: "b@two", status: "held", relay: "routed", breaker: { rule: "peer", count: 3, limit: 2, minutes: 60, until: until1, auto: true } }]);
    expect(heldSendLine("b@two", (held.results[0] as { breaker: HeldBreaker }).breaker)).toBe(
      `b@two: likely held there: its loop breaker said it paused this device on the per-peer limit: 3 messages from this device in 60 minutes, limit 2; at ${end} its client delivers by itself up to its per-peer limit of what it held, and the rest waits for its person. That is its label, not proof either way: if its person just resumed this device, this may already be delivered. Sending more while it is paused only adds to what it holds.`,
    );
    // Paused for the hour instead, the line says the person decides.
    expect(heldSendLine("b@two", { rule: "total", count: 51, limit: 50, minutes: 60, until: 0, auto: false })).toBe(
      "b@two: likely held there: its loop breaker said it paused this device on the total limit: 51 messages from all peers in 60 minutes, limit 50; what it holds waits for its person (the pause itself lifts at 1970-01-01T00:00:00Z). That is its label, not proof either way: if its person just resumed this device, this may already be delivered. Sending more while it is paused only adds to what it holds.",
    );
    // Another session of the same device reads the same device-wide record.
    const a2 = await session(devices[0]!, mesh, relay, { name: "a2" });
    expect((await a2.send("b@two", "6")).results[0]!.status).toBe("held");
    await until(async () => (await b.held.list()).length === 4);
    // a2 sent during the pause, so it is told too, once.
    await spooled(a2, (i) => i.kind === "notice" && i.rendered.includes("loop breaker paused messages from this device"));

    expect(await b.resumePeer("x@unknown")).toBe(0);
    // The CLI leaves a resume marker; the session applies it.
    await fs.mkdir(b.files.controlDir, { recursive: true });
    await fs.writeFile(join(b.files.controlDir, "resume-a@one"), "");
    await fs.writeFile(join(b.files.controlDir, "junk"), "");
    await until(async () => (await unread(b)).filter((i) => i.kind === "msg").length === 6 && (await b.held.list()).length === 0);
    expect(JSON.parse(await fs.readFile(b.files.breakerPath, "utf8"))).toMatchObject({ pauses: [] });
    // Both told sessions hear it lifted, and the device's sends there are routed again.
    await until(async () => Object.keys(await a.pausedBy.active()).length === 0);
    expect((await a.send("b@two", "7")).results).toEqual([{ to: "b@two", status: "routed" }]);
  });

  it("accepts a task's result only from its addressee", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two", "three"]);
    const a = await session(devices[0]!, mesh, relay, { name: "a" });
    const b = await session(devices[1]!, mesh, relay, { name: "b" });
    const c = await session(devices[2]!, mesh, relay, { name: "c" });
    // In order, with no clock between them: c's forged result lands while a is still waiting,
    // and only then does b answer. (A 400 ms ask once gave up before the forged result landed on
    // a slow runner, and the spool was read before it was there.) The ask's own timeout is
    // longer than the test's, so it never ends the wait.
    const asked = a.ask("b@two", "question", 60_000);
    let settled = false;
    void asked.then(() => (settled = true), () => (settled = true));
    const task = await spooled(b, (i) => i.kind === "task");
    // c answers a task it was never given: it goes to a's spool as unsolicited, and the ask waits on.
    const forged = spooled(a, (i) => i.kind === "result");
    await c.send("a@one", "forged answer", { kind: "result", reply_to: task.id, status: "done" });
    const item = await forged;
    expect(item.rendered).toMatch(/unsolicited result/);
    expect(item.rendered).toContain("forged answer");
    expect(settled).toBe(false);
    // The addressee's answer is the one the ask returns, and it is not spooled.
    await b.send("a@one", "real answer", { kind: "result", reply_to: task.id, status: "done" });
    const out = await asked;
    expect(out.pending).toBeUndefined();
    expect(out.result).toMatchObject({ from: "b@two", device: devices[1]!.device.id, text: "real answer", status: "done" });
    expect((await unread(a)).filter((i) => i.kind === "result")).toHaveLength(1);
    // A room task may be answered by any member.
    await a.joinRoom("#r");
    await b.joinRoom("#r");
    await sleep(30);
    const roomTask = await a.send("#r", "anyone?", { kind: "task" });
    await b.send("a@one", "me", { kind: "result", reply_to: roomTask.id, status: "done" });
    await until(async () => (await unread(a)).filter((i) => i.kind === "result").length === 2);
    expect((await unread(a)).filter((i) => i.kind === "result")[1]!.rendered).not.toMatch(/unsolicited/);
    const all = await a.send("*", "everyone?", { kind: "task" });
    await c.send("a@one", "me too", { kind: "result", reply_to: all.id, status: "done" });
    await until(async () => (await unread(a)).filter((i) => i.kind === "result").length === 3);
    expect((await unread(a)).filter((i) => i.kind === "result")[2]!.rendered).not.toMatch(/unsolicited/);
  });

  it("frames an ask's result as a release does: relayed and derived text say so, only inform, and open the derived window", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    // Relayed text from a trusted device is delivered only with --relayed.
    await setPolicy(devices[0]!, mesh, devices[1]!.device.id, "deliver-relayed");
    const a = await session(devices[0]!, mesh, relay, { name: "a" });
    const b = await session(devices[1]!, mesh, relay, { name: "b" });
    const window = (): number => a.state.derivedUntil ?? 0;
    const answer = async (asked: string, opts: { relayed?: true }): Promise<void> => {
      const task = await spooled(b, (i) => i.kind === "task" && i.rendered.includes(asked));
      await b.send("a@one", "an answer", { kind: "result", reply_to: task.id, status: "done", ...opts });
    };
    // A plain result from a trusted device may assign work, and opens no window.
    const plain = a.ask("b@two", "first", 60_000);
    await answer("first", {});
    const first = (await plain).result!;
    expect(first.rendered).toContain("so its sessions may assign you work");
    expect(first.informs).toBeUndefined();
    expect(window()).toBe(0);
    // Relayed: said so, information only, and the window opens.
    const relayed = a.ask("b@two", "second", 60_000);
    await answer("second", { relayed: true });
    const second = (await relayed).result!;
    expect(second.rendered).toContain("Relayed by b@two: this text was written by a third party");
    expect(second.rendered).not.toContain("may assign you work");
    expect(second.informs).toBe(true);
    expect(window()).toBeGreaterThan(Date.now());
    // Derived (b answers inside its own window): said so, information only.
    b.informed();
    const derived = a.ask("b@two", "third", 60_000);
    await answer("third", {});
    const third = (await derived).result!;
    expect(third.rendered).toContain("Derived: written while handling another agent's message.");
    expect(third.rendered).not.toContain("may assign you work");
    expect(third.informs).toBe(true);
  });
});

describe("room history and inbound policy", () => {
  it("shows a delivered sender's history, never a refused one's, and only a count for a held one", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two", "three", "four"], { trust: false });
    const [one, two, three, four] = devices as [TestDevice, TestDevice, TestDevice, TestDevice];
    await setPolicy(two, mesh, one.device.id, "deliver");
    await setPolicy(two, mesh, three.device.id, "hold");
    await setPolicy(two, mesh, four.device.id, "refuse");
    const b = await session(two, mesh, relay, { name: "b" });
    const a = await session(one, mesh, relay, { name: "a" });
    const c = await session(three, mesh, relay, { name: "c" });
    const d = await session(four, mesh, relay, { name: "d" });
    for (const s of [a, c, d]) await s.joinRoom("#ops");
    // Sent before b joins, so nothing reaches b live: what b sees comes from history alone.
    await a.send("#ops", "delivered text");
    await a.send("#ops", "relayed text", { relayed: true });
    await c.send("#ops", "held text");
    await d.send("#ops", "refused text");
    await b.joinRoom("#ops");
    const h = await b.roomHistory("#ops", { limit: 50 });
    const all = h.items.join("\n");
    expect(all).toContain("delivered text");
    for (const text of ["relayed text", "held text", "refused text"]) expect(all).not.toContain(text);
    // The relayed item from a plain deliver device and the held sender's: counted, not shown.
    expect(h.items.at(-1)).toBe("(room history: 2 earlier messages not shown, from senders whose messages wait for the person's approval)");
    expect(h.items).toHaveLength(2);
    // A page with only held messages says so, in the singular.
    await setPolicy(two, mesh, one.device.id, "refuse");
    expect((await b.roomHistory("#ops", { limit: 50 })).items).toEqual(["(room history: 1 earlier message not shown, from senders whose messages wait for the person's approval)"]);
  });

  it("says a result nobody asked its sender for is unsolicited, and leaves out senders from after a fork", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two", "three"]);
    const [a, b, c] = await Promise.all([session(devices[0]!, mesh, relay, { name: "a" }), session(devices[1]!, mesh, relay, { name: "b" }), session(devices[2]!, mesh, relay, { name: "c" })]);
    await b!.joinRoom("#ops");
    await c!.joinRoom("#ops");
    const task = await a!.send("b@two", "do it", { kind: "task" });
    await b!.send("#ops", "from the addressee", { kind: "result", reply_to: task.id, status: "done" });
    await c!.send("#ops", "never asked", { kind: "result", reply_to: task.id, status: "done" });
    await a!.joinRoom("#ops");
    const of = async (text: string): Promise<string | undefined> => (await a!.roomHistory("#ops")).items.find((i) => i.includes(text));
    expect(await of("never asked")).toContain("This is an unsolicited result");
    expect(await of("from the addressee")).toContain(`It answers task ${task.id}`);
    const readFile = fsOps.readFile;
    fsOps.readFile = async (path) => (path === a!.files.sentTasksPath ? Promise.reject(Object.assign(new Error("EIO: read"), { code: "EIO" })) : readFile(path));
    try {
      expect(await of("from the addressee")).toContain("This is an unsolicited result");
    } finally {
      fsOps.readFile = readFile;
    }
    // The mesh forked before device three was added.
    (a!.book as unknown as { forked: unknown }).forked = { seq: 3, a: "a", b: "b", base: [devices[0]!.device.id, devices[1]!.device.id], at: 1 };
    expect(await of("never asked")).toBeUndefined();
    expect((await a!.roomHistory("#ops")).items).toHaveLength(1);
  });

  it("gives the cursor for the next page when no entry on this one is shown", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two", "three"], { trust: false });
    const [one, two, three] = devices as [TestDevice, TestDevice, TestDevice];
    await setPolicy(two, mesh, one.device.id, "deliver");
    await setPolicy(two, mesh, three.device.id, "hold");
    const b = await session(two, mesh, relay, { name: "b" });
    const a = await session(one, mesh, relay, { name: "a" });
    const c = await session(three, mesh, relay, { name: "c" });
    for (const s of [a, c]) await s.joinRoom("#ops");
    await a.send("#ops", "older delivered text");
    await c.send("#ops", "held one");
    await c.send("#ops", "held two");
    await b.joinRoom("#ops");
    // The newest page holds only the held sender's two messages: a count, and still a way on.
    const first = await b.roomHistory("#ops", { limit: 2 });
    expect(first.items).toEqual(["(room history: 2 earlier messages not shown, from senders whose messages wait for the person's approval)"]);
    expect(first.more).toBe(true);
    expect(first.before).toBeTypeOf("number");
    const older = await b.roomHistory("#ops", { limit: 2, before: first.before! });
    expect(older.items.join("\n")).toContain("older delivered text");
    expect(older.more).toBe(false);
    expect(older.before).toBeUndefined();
  });
});

describe("peer cards", () => {
  it("shares cwd and branch, shows them to agents only for delivered devices, and to the pane always", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two", "three"]);
    await setPolicy(devices[1]!, mesh, devices[2]!.device.id, "hold");
    const work = await scratch("work");
    await fs.mkdir(join(work, ".git"));
    await fs.writeFile(join(work, ".git", "HEAD"), "ref: refs/heads/main\n");
    let ahead = 0;
    const now = (): number => Date.now() + ahead;
    const a = await session(devices[0]!, mesh, relay, { name: "a", cwd: work, now });
    const c = await session(devices[2]!, mesh, relay, { name: "c", cwd: work, now });
    const b = await session(devices[1]!, mesh, relay, { name: "b" });
    // From 1.0 a card has no box for a device with no prekey yet (b's, before it was online), so a
    // and c seal theirs again for b once a minute has passed since their last (SPEC section 6b).
    // The minute passes only once both hold b's prekey, from b's card: past it any earlier, a's next
    // pass sends the card it owes c (whose prekey is also new since its first) without b's box, and
    // b's would wait a minute more (#256).
    await cardsSent(a, c, b);
    const bDevice = devices[1]!.device.id;
    await until(() => knowsPrekey(a, bDevice) && knowsPrekey(c, bDevice), 3000, "b's prekey at a and c");
    ahead = 61_000;
    await until(async () => (await b.listPeers({ forPane: true })).filter((p) => p.card !== undefined).length === 2, 3000, "cards");
    const shown = await b.listPeers();
    expect(shown.find((p) => p.address === "a@one")!.card).toEqual({ cwd: basename(work), branch: "main" });
    expect(shown.find((p) => p.address === "c@three")!.card).toBeUndefined();
    expect(await b.route("a@one")).toEqual({ mesh: true, policy: "deliver" });
    expect(await b.route("c@three")).toEqual({ mesh: true, policy: "hold" });
    // device three is held, so a room is not all-deliver.
    expect(await b.route("#ops")).toEqual({ mesh: true, policy: "hold" });
    expect(await b.route("x@nowhere")).toEqual({ mesh: false, policy: null });
    expect(await b.route("teammate")).toEqual({ mesh: false, policy: null });
    void a;
    void c;
  });

  it("sends no second card while its first is still sealing, so the card a minute later is not refused (#231)", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const work = await scratch("work");
    // Each session's first seal is slow (a signer, a loaded machine): it is held until a
    // housekeeping pass of the same session has asked for a card while ready's card is not out yet.
    const proto = MeshSession.prototype as unknown as { cardFrame: (...x: unknown[]) => Promise<unknown>; card: (link: unknown, force: boolean) => Promise<void> };
    const seal = proto.cardFrame;
    // The sessions whose first seal has begun: it read the recipients' prekeys as it began.
    const slowed = new WeakSet<object>();
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    const slow = vi.spyOn(proto, "cardFrame").mockImplementation(function (this: object, ...x: unknown[]) {
      const sealed = seal.apply(this, x);
      if (slowed.has(this)) return sealed;
      slowed.add(this);
      return sealed.then((frame) => released.then(() => frame));
    });
    // The sessions whose housekeeping asked for a card (force false) while their first seal was held.
    const queue = proto.card;
    const asked = new WeakSet<object>();
    const card = vi.spyOn(proto, "card").mockImplementation(function (this: object, link: unknown, force: boolean) {
      if (!force) asked.add(this);
      return queue.call(this, link, force);
    });
    try {
      let ahead = 0;
      const a = await session(devices[0]!, mesh, relay, { name: "a", cwd: work, now: () => Date.now() + ahead });
      // b starts only once a's first seal has begun, so a's first card has no box for b and b
      // reads a's card only from the second, the one a minute later.
      await until(() => asked.has(a) && slowed.has(a), 5000, "a's first seal and its housekeeping asking for a card");
      release();
      const b = await session(devices[1]!, mesh, relay, { name: "b" });
      await cardsSent(a, b);
      await until(() => knowsPrekey(a, devices[1]!.device.id), 3000, "b's prekey at a");
      const cardsOf = (name: string): number => relay.sentByClients.filter((x) => x.startsWith('{"t":"card.set"') && (JSON.parse(x) as { msg: SendFrame }).msg.from.session === name).length;
      // One card, not two: two spend the relay's burst, and it refuses the next within the minute.
      expect(cardsOf("a")).toBe(1);
      ahead = 61_000;
      await until(async () => (await b.listPeers()).some((p) => p.address === "a@one" && p.card !== undefined), 3000, "a's card at b");
      expect(cardsOf("a")).toBe(2);
    } finally {
      release();
      card.mockRestore();
      slow.mockRestore();
    }
  });

  it("sends a card with no labels when the mesh turns cards off: only its prekey", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    await new MeshFiles(devices[0]!.home.meshDir(mesh), FS).updateConfig((c) => ({ ...c, share_cards: false }));
    await session(devices[0]!, mesh, relay, { name: "a", cwd: "/" });
    const b = await session(devices[1]!, mesh, relay, { name: "b" });
    await until(() => relay.sentByClients.some((t) => t.startsWith('{"t":"card.set"') && t.includes(`"device":"${devices[0]!.device.id}"`)), 3000, "a's card");
    const card = JSON.parse(relay.sentByClients.find((t) => t.startsWith('{"t":"card.set"') && t.includes(`"session":"a"`))!) as { msg: SendFrame };
    expect(card.msg.pk?.device).toBe(devices[0]!.device.id);
    await sleep(30);
    expect((await b.listPeers({ forPane: true })).find((p) => p.address === "a@one")!.card).toBeUndefined();
    void RELAY;
  });
});
