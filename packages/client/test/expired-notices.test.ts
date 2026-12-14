// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// The relay's notice of queued items that expired unread (SPEC section 7), end to end through an
// in-process relay on a hand-wound clock: shown under its fixed label as a quiet notice that never
// starts a turn, the sender's ids marked `expired` once, counted for `wim status`, and taken once.

import { promises as fs } from "node:fs";
import { join } from "node:path";
import { LIMITS, parseRelayFrame, plaintextSchema, ulid, type ExpiredNoticeFrame } from "@worldinmotion/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { clock } from "../src/breaker.ts";
import { EXPIRED_SEEN_MAX, type MeshSession } from "../src/client.ts";
import { countExpired, EXPIRED_COUNT_FILE, EXPIRED_LABEL, expiredCounts, expiredLine, expiredStatusLine } from "../src/expired.ts";
import { History } from "../src/history.ts";
import { noticeText } from "../src/render.ts";
import type { SpoolItem } from "../src/spool.ts";
import { FS, makeMesh, openSession, RelayHarness, run, scratch, term, until, type TestDevice } from "./helpers.ts";

const open: Array<{ stop(): Promise<unknown> }> = [];
afterEach(async () => {
  for (const s of open.splice(0)) await s.stop().catch(() => undefined);
});

const DAY = LIMITS.queueLifetimeMs;

/** A relay and two devices on one clock that the test winds. */
async function setup() {
  const relay = new RelayHarness();
  let t = Date.now();
  relay.now = () => t;
  const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
  const session = async (d: TestDevice, name: string): Promise<MeshSession> => {
    const s = await openSession(d, mesh, relay, { name, now: () => t, expiredCountPath: join(d.root, EXPIRED_COUNT_FILE), sessionKey: `key:${name}` });
    open.push(s);
    return s;
  };
  const advance = (ms: number): void => {
    t += ms;
    relay.tick();
  };
  return { relay, mesh, devices, session, advance, now: () => t };
}

const notices = async (s: MeshSession): Promise<SpoolItem[]> => (await s.spool.unread()).filter((i) => i.kind === "notice");

describe("expiry notices in the client", () => {
  it("tells an online sender once beside the per-id receipt, as a quiet notice, and counts it", async () => {
    const { session, advance, devices, relay } = await setup();
    const a = await session(devices[0]!, "a");
    const b = await session(devices[1]!, "b");
    await b.stop();
    const events: ExpiredNoticeFrame[] = [];
    a.on("expired", (f: ExpiredNoticeFrame) => events.push(f));
    const sent = await a.send("b@two", "never read");
    advance(DAY);
    await until(async () => (await notices(a)).length === 1);
    const [n] = await notices(a);
    expect(n).toMatchObject({ from: "b@two", quiet: true });
    expect(n!.rendered).toMatch(new RegExp(`^${noticeText(`${EXPIRED_LABEL}: 1 message to b@two expired unread`).replace(/[()]/g, "\\$&")}`));
    expect(n!.rendered).not.toMatch(/never read/);
    expect(events).toMatchObject([{ role: "sender", to: "b@two", ids: [sent.id], count: 1 }]);
    // The per-id receipt and the notice name the same id: it is recorded expired once.
    const history = new History(a.files.historyPath, () => 0);
    await until(async () => (await history.receiptsFrom(sent.id, 0)).length > 0);
    expect((await history.receiptsFrom(sent.id, 0)).map((r) => r.status)).toEqual(["expired"]);
    expect(await expiredCounts(join(devices[0]!.root, EXPIRED_COUNT_FILE))).toEqual({ sent: 1, received: 0 });
    const t = term(devices[0]!.root, relay);
    // Its exit says the terminal's real clock is a day off the wound relay's; only the line is checked.
    await run(t, "status");
    expect(t.out).toContain(expiredStatusLine({ sent: 1, received: 0 }));
  });

  it("tells a sender that was away at its next ready, marking the ids it finds in its history", async () => {
    const { session, advance, devices } = await setup();
    const a = await session(devices[0]!, "a");
    const b = await session(devices[1]!, "b");
    await b.stop();
    const sent = await a.send("b@two", "first");
    await a.stop();
    advance(DAY);
    advance(1000);
    const back = await session(devices[0]!, "a");
    await until(async () => (await notices(back)).length === 1);
    const history = new History(back.files.historyPath, () => 0);
    await until(async () => (await history.receiptsFrom(sent.id, 0)).length > 0);
    expect((await history.receiptsFrom(sent.id, 0)).map((r) => r.status)).toEqual(["expired"]);
  });

  it("tells the recipient on its return, and the agent sees it quietly at its next inbox", async () => {
    const { session, advance, devices, relay } = await setup();
    const a = await session(devices[0]!, "a");
    const b = await session(devices[1]!, "b");
    await b.stop();
    await a.send("b@two", "one");
    await a.send("b@two", "two");
    advance(DAY);
    advance(1000);
    const back = await session(devices[1]!, "b");
    await until(async () => (await notices(back)).length === 1);
    const [n] = await notices(back);
    expect(n).toMatchObject({ from: "a@one", quiet: true });
    expect(n!.rendered).toContain(`${EXPIRED_LABEL}: 2 items from a@one expired in the relay queue while this session was away`);
    expect(await expiredCounts(join(devices[1]!.root, EXPIRED_COUNT_FILE))).toEqual({ sent: 0, received: 2 });
    const t = term(devices[1]!.root, relay);
    // Its exit says the terminal's real clock is a day off the wound relay's; only the line is checked.
    await run(t, "status");
    expect(t.out).toContain(expiredStatusLine({ sent: 0, received: 2 }));
  });

  it("takes a notice the relay sends twice once, names CI senders, and marks no id this session did not send", async () => {
    const { session, devices, relay, mesh, now } = await setup();
    const a = await session(devices[0]!, "a");
    const stranger = ulid();
    const frame = { t: "notice", kind: "expired", role: "sender", to: "b@two", ids: [stranger], count: 1, bytes: 10, first: now(), last: now() };
    relay.inject(mesh, JSON.stringify(frame));
    relay.inject(mesh, JSON.stringify(frame));
    relay.inject(mesh, JSON.stringify({ t: "notice", kind: "expired", role: "recipient", from: "ci", count: 3, first: now() - 1000, last: now() }));
    await until(async () => (await notices(a)).length === 2);
    const ci = (await notices(a)).find((i) => i.from === "ci")!.rendered;
    expect(ci).toContain(`3 items from CI senders expired`);
    expect(ci).toContain(`queued ${clock(now() - 1000)} to ${clock(now())}`);
    const history = new History(a.files.historyPath, () => 0);
    expect(await history.receiptsFrom(stranger, 0)).toEqual([]);
    expect(await expiredCounts(join(devices[0]!.root, EXPIRED_COUNT_FILE))).toEqual({ sent: 1, received: 3 });
  });

  it("forgets the oldest notice it took past its bound", async () => {
    const { devices, relay, mesh } = await setup();
    const a = await openSession(devices[0]!, mesh, relay, { name: "solo" });
    open.push(a);
    const seen = (a as unknown as { expiredSeen: Set<string> }).expiredSeen;
    // Only the bound is under test here: no notice is written for each.
    (a as unknown as { notice: () => Promise<void> }).notice = async () => undefined;
    for (let i = 0; i <= EXPIRED_SEEN_MAX; i++) {
      relay.inject(mesh, JSON.stringify({ t: "notice", kind: "expired", role: "recipient", from: "x@two", count: 1, first: i, last: i }));
    }
    await until(() => seen.size === EXPIRED_SEEN_MAX && !seen.has(JSON.stringify(["recipient", "x@two", 0, 0, 1])), 20_000);
  });

  it("still shows the notice when the count cannot be written, and takes a receipt that comes after the notice once", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one"]);
    const logs: string[] = [];
    // A directory where the count's file should be: it can be neither read as a count nor replaced.
    const countPath = join(await scratch("expiredcount"), EXPIRED_COUNT_FILE);
    await fs.mkdir(countPath);
    const s = await openSession(devices[0]!, mesh, relay, { name: "x", log: (l) => logs.push(l), expiredCountPath: countPath });
    open.push(s);
    const sent = await s.send("x@one", "to itself");
    const receipts: string[] = [];
    s.on("receipt", (f: { status: string }) => receipts.push(f.status));
    relay.inject(mesh, JSON.stringify({ t: "notice", kind: "expired", role: "sender", to: "y@one", ids: [sent.id], count: 1, bytes: 5, first: 1, last: 1 }));
    await until(async () => (await notices(s)).some((i) => i.from === "y@one"));
    expect(logs.some((l) => l.startsWith("wim: expired count: "))).toBe(true);
    relay.inject(mesh, JSON.stringify({ t: "receipt", id: sent.id, to: "y@one", status: "expired" }));
    await s.settled();
    await until(async () => (await new History(s.files.historyPath, () => 0).receiptsFrom(sent.id, 0)).some((r) => r.status === "expired"));
    expect(receipts.filter((r) => r === "expired")).toEqual(["expired"]);
  });

  it("logs a notice it cannot write", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one"]);
    const logs: string[] = [];
    const s = await openSession(devices[0]!, mesh, relay, { name: "x", log: (l) => logs.push(l) });
    open.push(s);
    await fs.rm(s.files.spoolDir, { recursive: true, force: true });
    await fs.writeFile(s.files.spoolDir, "");
    relay.inject(mesh, JSON.stringify({ t: "notice", kind: "expired", role: "recipient", from: "y@one", count: 1, first: 1, last: 1 }));
    await until(() => logs.some((l) => l.startsWith("wim: notice: ")));
  });

  it("is not a plaintext kind: a peer cannot send one inside a message", () => {
    const imitation = { kind: "notice", text: `${EXPIRED_LABEL}: 9 messages to b@two expired unread` };
    expect(plaintextSchema.safeParse(imitation).success).toBe(false);
    // And a relay frame is only ever parsed from the relay's own connection.
    expect(parseRelayFrame(JSON.stringify({ t: "notice", kind: "expired", role: "recipient", from: "a@one", count: 1, first: 1, last: 1 })).ok).toBe(true);
  });
});

describe("expiry notice text and count", () => {
  it("says one or many, one time or a span, the size and ids for a sender, and names nothing the relay could not know", () => {
    const [i1, i2] = [ulid(), ulid()];
    const one = expiredLine({ t: "notice", kind: "expired", role: "sender", to: "b@two", ids: [i1], count: 1, bytes: 1, first: 0, last: 0 });
    expect(one).toBe(`${EXPIRED_LABEL}: 1 message to b@two expired unread in the relay queue (queued ${clock(0)}; 1 bytes; ids ${i1}). They were not delivered; send again if they still matter.`);
    const capped = expiredLine({ t: "notice", kind: "expired", role: "sender", to: "b@two", ids: [i1, i2], count: 60, bytes: 900, first: 0, last: 0 });
    expect(capped).toContain(`60 messages to b@two expired unread in the relay queue (queued ${clock(0)}; 900 bytes; ids ${i1}, ${i2}, the first 2 of them)`);
    const many = expiredLine({ t: "notice", kind: "expired", role: "recipient", from: "a@one", count: 1, first: 0, last: 60_000 });
    expect(many).toBe(`${EXPIRED_LABEL}: 1 item from a@one expired in the relay queue while this session was away (queued ${clock(0)} to ${clock(60_000)}). Their text never reached this device.`);
  });

  it("adds by role under a lock, reads a missing or damaged file as none, and says nothing for none", async () => {
    const path = join(await scratch("expired"), EXPIRED_COUNT_FILE);
    expect(await expiredCounts(path)).toEqual({ sent: 0, received: 0 });
    expect(expiredStatusLine({ sent: 0, received: 0 })).toBeUndefined();
    await Promise.all([countExpired(path, "sender", 2, FS), countExpired(path, "recipient", 3, FS), countExpired(path, "sender", 1, FS)]);
    expect(await fs.readFile(path, "utf8")).toBe("3 3\n");
    await fs.writeFile(path, "x -1\n");
    expect(await expiredCounts(path)).toEqual({ sent: 0, received: 0 });
    await fs.writeFile(path, "4");
    expect(await expiredCounts(path)).toEqual({ sent: 4, received: 0 });
  });
});
