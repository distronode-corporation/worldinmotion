// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { LIMITS, type SendFrame } from "@worldinmotion/protocol";
import { promises as fs } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MeshSession } from "../src/client.ts";
import { receiverKey, SeenStore } from "../src/replay.ts";
import { FS, knowsPrekey, makeMesh, openSession, RelayHarness, until, type TestDevice } from "./helpers.ts";

// The replay stores (seen.json, seq.json) key a receiving session by its session id, never by the
// address the relay's unsigned `ready.name` gives it (SPEC section 6, dedupe): a relay that hands
// out another name, or a rename, must not give the session an empty store.

const open: MeshSession[] = [];
afterEach(async () => {
  for (const s of open.splice(0)) await s.stop().catch(() => undefined);
});

async function session(d: TestDevice, mesh: string, relay: RelayHarness, name: string, sessionKey?: string): Promise<MeshSession> {
  const s = await openSession(d, mesh, relay, { name, ...(sessionKey === undefined ? {} : { sessionKey }) });
  open.push(s);
  return s;
}

function lastSend(relay: RelayHarness): SendFrame {
  return relay.sentByClients.map((t) => JSON.parse(t) as { t: string }).filter((f): f is SendFrame => f.t === "send").at(-1)!;
}

/** A broadcast from `a` that `b` accepted, and its frame: `*` reaches b under any name it is given. */
async function accepted(relay: RelayHarness, a: MeshSession, b: MeshSession): Promise<SendFrame> {
  await a.send("*", "once");
  const frame = lastSend(relay);
  await until(async () => (await b.spool.unread()).some((i) => i.id === frame.id));
  return frame;
}

/** Has the relay assign `name` at b's next ready, then drops every connection so b reconnects to it. */
async function reReady(relay: RelayHarness, b: MeshSession, name: string): Promise<void> {
  relay.toClient = (text) => (text.startsWith('{"t":"ready"') ? JSON.stringify({ ...(JSON.parse(text) as object), name }) : text);
  relay.dropAll();
  await until(() => b.address.startsWith(`${name}@`), 10_000, "the new name");
}

describe("replay stores keyed by the session, not the relay's name", () => {
  it("drops a broadcast delivered again after the relay gives the session another name", { timeout: 20_000 }, async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const a = await session(devices[0]!, mesh, relay, "a");
    const b = await session(devices[1]!, mesh, relay, "b");
    const frame = await accepted(relay, a, b);
    expect(await b.receive(frame)).toBe("dropped");
    await reReady(relay, b, "fresh");
    expect(b.address).toBe("fresh@two");
    expect(await b.receive(frame)).toBe("dropped");
  });

  it("drops a broadcast delivered again after a rename", { timeout: 20_000 }, async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const a = await session(devices[0]!, mesh, relay, "a");
    const b = await session(devices[1]!, mesh, relay, "b");
    const frame = await accepted(relay, a, b);
    expect(await b.rename("bee")).toBe("bee@two");
    expect(await b.receive(frame)).toBe("dropped");
  });

  it("drops a message another session of the device took under the same name: one that ended, or one the relay names so now", { timeout: 20_000 }, async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const a = await session(devices[0]!, mesh, relay, "a");
    const first = await session(devices[1]!, mesh, relay, "b");
    const other = await session(devices[1]!, mesh, relay, "c");
    await a.send("b@two", "do it once");
    const frame = lastSend(relay);
    await until(async () => (await first.spool.unread()).some((i) => i.id === frame.id));
    // The relay gives a live session the name of the one that took it.
    await first.stop({ ended: true });
    relay.toClient = (text) => (text.startsWith('{"t":"ready"') ? text.replace('"name":"c"', '"name":"b"') : text);
    relay.dropAll();
    await until(() => other.address === "b@two", 10_000, "the other session's new name");
    expect(await other.receive(frame)).toBe("dropped");
    await other.stop({ ended: true });
    // A new session that asks for the name itself.
    const next = await session(devices[1]!, mesh, relay, "b");
    expect(next.address).toBe("b@two");
    expect(next.sid).not.toBe(first.sid);
    expect(await next.receive(frame)).toBe("dropped");
    expect(await next.spool.unread()).toEqual([]);
    // What nobody took before is taken.
    await a.send("b@two", "and this");
    await until(async () => (await next.spool.unread()).some((i) => i.rendered.includes("and this")));
  });

  it("drops mail to an address a session gave up when another session took it under that address, and the other way round", { timeout: 20_000 }, async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const a = await session(devices[0]!, mesh, relay, "a");
    const b = await session(devices[1]!, mesh, relay, "b");
    await until(() => knowsPrekey(a, b.device.id));
    // The relay keeps both back, and gives them out as it likes once the name has changed hands.
    relay.toClient = (t) => (t.startsWith('{"t":"deliver"') ? undefined : t);
    await a.send("b@two", "first");
    const first = lastSend(relay);
    await a.send("b@two", "second");
    const second = lastSend(relay);
    await b.rename("writer");
    const next = await session(devices[1]!, mesh, relay, "b", "key-next");
    expect(next.address).toBe("b@two");
    expect(await b.receive(first)).toBe("accepted");
    expect(await next.receive(first)).toBe("dropped");
    expect(await next.receive(second)).toBe("accepted");
    expect(await b.receive(second)).toBe("dropped");
  });

  it("takes a message again that it could not finish, and still leaves it to no other session", { timeout: 20_000 }, async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const a = await session(devices[0]!, mesh, relay, "a");
    const b = await session(devices[1]!, mesh, relay, "b");
    relay.toClient = (text) => (text.startsWith('{"t":"deliver"') ? undefined : text);
    await a.send("b@two", "once more");
    const frame = lastSend(relay);
    const write = b.spool.write.bind(b.spool);
    b.spool.write = async () => Promise.reject(new Error("ENOSPC"));
    await expect(b.receive(frame)).rejects.toThrow("ENOSPC");
    b.spool.write = write;
    const seen = new SeenStore(b.mesh.seenPath, FS);
    expect(await seen.claimAddressed(frame.id, "b@two", receiverKey("another"), Date.now() + 1000, Date.now())).toBe(false);
    expect(await b.receive(frame)).toBe("accepted");
    expect(await b.receive(frame)).toBe("dropped");
  });

  it("drops what went to everyone before the session began, with room for clocks that differ, unless its own was set back", { timeout: 20_000 }, async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const a = await openSession(devices[0]!, mesh, relay, { name: "a", now: () => Date.now() });
    open.push(a);
    // Another session of the device, for its prekey.
    const other = await session(devices[1]!, mesh, relay, "other");
    await until(() => knowsPrekey(a, other.device.id));
    const start = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    relay.now = () => Date.now();
    try {
      const sent: Record<number, SendFrame> = {};
      for (const minutes of [12, 10, 9, 11]) {
        vi.setSystemTime(start + (12 - minutes) * 60_000);
        await a.send("*", `${minutes} minutes before`);
        sent[minutes] = lastSend(relay);
      }
      vi.setSystemTime(start + 12 * 60_000);
      let back = 0;
      const b = await openSession(devices[1]!, mesh, relay, { name: "b", now: () => Date.now() - back });
      open.push(b);
      expect(await b.receive(sent[12]!)).toBe("dropped");
      expect(await b.receive(sent[10]!)).toBe("accepted");
      expect(await b.receive(sent[9]!)).toBe("accepted");
      back = 30_000;
      expect(await b.receive(sent[11]!)).toBe("accepted");
    } finally {
      vi.useRealTimers();
    }
  });

  it("carries an older client's address-keyed entries over to the session, so an upgrade reopens no window", { timeout: 20_000 }, async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const a = await session(devices[0]!, mesh, relay, "a");
    const b = await session(devices[1]!, mesh, relay, "b", "key-b");
    const frame = await accepted(relay, a, b);
    const { sid } = b;
    const files = b.mesh;
    await b.stop();
    open.splice(open.indexOf(b), 1);
    // Rewrite both stores as an older client left them: keyed by the address b@two.
    const mine = receiverKey(sid);
    const seen = JSON.parse(await fs.readFile(files.seenPath, "utf8")) as { v: 1; seen: Record<string, number> };
    const legacy = Object.fromEntries(Object.entries(seen.seen).map(([k, t]) => [k.replace(` ${mine}`, " b@two"), t]));
    expect(Object.keys(legacy)).toContain(`${frame.id} b@two`);
    await fs.writeFile(files.seenPath, JSON.stringify({ v: 1, seen: legacy }));
    const seq = JSON.parse(await fs.readFile(files.seqPath, "utf8")) as { v: 1; byAddress: Record<string, unknown> };
    await fs.writeFile(files.seqPath, JSON.stringify({ v: 1, byAddress: { "b@two": seq.byAddress[mine] } }));
    // The same session comes back, and the relay names it something else. The relay's own copies
    // are held back, so the one below is the only delivery.
    relay.toClient = (text) => (text.startsWith('{"t":"ready"') ? JSON.stringify({ ...(JSON.parse(text) as object), name: "other" }) : text.startsWith('{"t":"deliver"') ? undefined : text);
    const back = await session(devices[1]!, mesh, relay, "b", "key-b");
    expect(back.sid).toBe(sid);
    expect(back.address).toBe("other@two");
    expect(await back.receive(frame)).toBe("dropped");
    const migrated = JSON.parse(await fs.readFile(files.seenPath, "utf8")) as { seen: Record<string, number> };
    expect(migrated.seen[`${frame.id} ${mine}`]).toBe(legacy[`${frame.id} b@two`]);
  });

  it("writes the time a session is derived until to session.json alone: whoever goes on from the copy starts as derived anyway", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one"]);
    const s = await session(devices[0]!, mesh, relay, "a");
    await s.settled();
    const read = async (path: string) => fs.readFile(path, "utf8");
    const copy = await read(s.files.copyPath);
    await s.informed();
    expect((JSON.parse(await read(s.files.statePath)) as { derivedUntil: number }).derivedUntil).toBeGreaterThan(Date.now());
    expect(await read(s.files.copyPath)).toBe(copy);
  });

  it("an offline session of the same folder that is taken for one that left nothing starts as derived", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one"]);
    const start = async (sessionKey?: string) => {
      const s = await openSession(devices[0]!, mesh, relay, { name: "b", cwd: "/work", ...(sessionKey === undefined ? {} : { sessionKey }) });
      open.push(s);
      return s;
    };
    const lost = await start("key-b");
    const other = await start("key-c");
    await other.stop();
    await lost.stop();
    for (const path of [lost.files.statePath, lost.files.copyPath]) await fs.rm(path);
    const next = await start("key-b");
    expect(next.sid).toBe(other.sid);
    expect(await next.isDerived()).toBe(true);
    // With nothing lost the same session goes on as it was.
    await next.stop();
    await next.files.save({ ...next.state, derivedUntil: 0 });
    const again = await start();
    expect(again.sid).toBe(other.sid);
    expect(await again.isDerived()).toBe(false);
  });

  it("with the clock set back by hours, what it sends is derived for one more window and no longer", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one"]);
    let offset = 0;
    const s = await openSession(devices[0]!, mesh, relay, { name: "a", now: () => Date.now() + offset });
    open.push(s);
    await s.informed();
    offset -= 3 * 60 * 60_000;
    expect(await s.isDerived()).toBe(true);
    offset += LIMITS.derivedWindowMs - 60_000;
    expect(await s.isDerived()).toBe(true);
    offset += 2 * 60_000;
    expect(await s.isDerived()).toBe(false);
  });

  // The last ones, each hours after the one before: ids never go back in time, and these set the clock on.
  it.each([["gone", 2], ["damaged", 4], ["both gone", 6]] as const)("a session whose state is %s starts as derived, and one that goes on takes what waited, however old, and nothing twice", { timeout: 20_000 }, async (how, hours) => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + hours * 60 * 60_000 });
    try {
      const relay = new RelayHarness();
      relay.now = () => Date.now();
      const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
      const a = await openSession(devices[0]!, mesh, relay, { name: "a", now: () => Date.now() });
      open.push(a);
      const start = async () => {
        const s = await openSession(devices[1]!, mesh, relay, { name: "b", sessionKey: "key-b", now: () => Date.now() });
        open.push(s);
        return s;
      };
      const derived = (s: MeshSession) => (s as unknown as { isDerived(): Promise<boolean> }).isDerived();
      const b = await start();
      const taken = await accepted(relay, a, b);
      expect(await derived(b)).toBe(false);
      await b.stop();
      await a.send("*", "waits");
      const waits = lastSend(relay);
      if (how === "damaged") await fs.writeFile(b.files.statePath, "{");
      else await fs.rm(b.files.statePath);
      if (how === "both gone") await fs.rm(b.files.copyPath);
      // It comes back half an hour later.
      vi.setSystemTime(Date.now() + 30 * 60_000);
      relay.toClient = (t) => (t.startsWith('{"t":"deliver"') ? undefined : t);
      const next = await start();
      expect(next.sid === b.sid).toBe(how !== "both gone");
      expect(await derived(next)).toBe(true);
      if (how !== "both gone") {
        expect(await next.receive(taken)).toBe("dropped");
        expect(await next.receive(waits)).toBe("accepted");
        expect(await next.receive(waits)).toBe("dropped");
      }
      // Kept with the state, and over at its time.
      await next.stop();
      const again = await start();
      expect(again.sid).toBe(next.sid);
      expect(await derived(again)).toBe(true);
      vi.setSystemTime(Date.now() + 11 * 60_000);
      expect(await derived(again)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
