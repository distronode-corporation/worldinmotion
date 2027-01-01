// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// Mail that was sent to an address before its session got another one (a rename, or another name at a
// `ready`), and that the session checks only afterwards.

import { LIMITS, sealMessage, ulid, type SendFrame } from "@worldinmotion/protocol";
import { afterEach, describe, expect, it } from "vitest";
import type { MeshSession } from "../src/client.ts";
import { parseSessionState } from "../src/session.ts";
import { keysOf, makeMesh, openSession, prekeysOf, RelayHarness, until } from "./helpers.ts";

const open: MeshSession[] = [];
afterEach(async () => {
  for (const s of open.splice(0)) await s.stop().catch(() => undefined);
});

async function world() {
  const relay = new RelayHarness();
  const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
  const session = async (device: number, name: string, key = name): Promise<MeshSession> => {
    const s = await openSession(devices[device]!, mesh, relay, { name, sessionKey: `key:${key}` });
    open.push(s);
    return s;
  };
  return { relay, session, a: await session(0, "a"), b: await session(1, "b") };
}

/** Holds back what the session checks, as a slow disk does, until the function returned is called. */
function hold(s: MeshSession): () => void {
  const inner = s as unknown as { inbound: Promise<unknown> };
  let go!: () => void;
  const gate = new Promise<void>((resolve) => (go = resolve));
  inner.inbound = inner.inbound.then(() => gate);
  return go;
}

const texts = async (s: MeshSession): Promise<string[]> => (await s.spool.unread()).filter((i) => i.kind !== "notice").map((i) => /(early|later|third)/.exec(i.rendered)![1]!);
const sealed = (from: MeshSession, to: MeshSession, address: string, at: number): SendFrame =>
  sealMessage({ roster: from.roster, sender: { deviceId: from.device.id, keys: keysOf(from.device) }, session: from.state.name, sid: ulid(), to: [address], seq: 1, at, text: "early", recipients: [to.device.id], ...prekeysOf(to) });

describe("mail sent before a session's address changed", () => {
  it("arrives after a rename, as sent to the session by name", async () => {
    const { a, b } = await world();
    const go = hold(a);
    await b.send("a@one", "early");
    expect(await a.rename("writer")).toBe("writer@one");
    await b.send("writer@one", "later");
    go();
    await until(async () => (await texts(a)).length === 2);
    expect(await texts(a)).toEqual(["early", "later"]);
    expect((await a.history.query()).map((e) => e.direct)).toEqual([true, true]);
  });

  it("arrives after two renames, and after one back", async () => {
    const { a, b } = await world();
    let go = hold(a);
    await b.send("a@one", "early");
    await a.rename("writer");
    await b.send("writer@one", "later");
    await a.rename("editor");
    await b.send("editor@one", "third");
    go();
    await until(async () => (await texts(a)).length === 3);
    expect(await texts(a)).toEqual(["early", "later", "third"]);
    await a.inbox(false);
    go = hold(a);
    await b.send("editor@one", "early");
    await a.rename("writer");
    await b.send("writer@one", "later");
    go();
    await until(async () => (await texts(a)).length === 2);
    // Each address once, and never the present one.
    expect(a.state.formerly!.map((f) => f.address)).toEqual(["a@one", "editor@one"]);
  });

  it("arrives after a restart that came right after the rename", async () => {
    const { relay, session, a, b } = await world();
    relay.toClient = (t) => (t.startsWith('{"t":"deliver"') ? undefined : t);
    await b.send("a@one", "early");
    await a.rename("writer");
    await a.stop();
    relay.toClient = undefined;
    const again = await session(0, "writer", "a");
    expect(again.sid).toBe(a.sid);
    await until(async () => (await texts(again)).length === 1);
    expect(await texts(again)).toEqual(["early"]);
  });

  it("arrives when the relay gives the session another name as it comes back", async () => {
    const { relay, session, b } = await world();
    const first = await session(0, "n", "n1");
    const second = await session(0, "n", "n2");
    expect(second.address).toBe("n-2@one");
    await second.stop();
    await first.stop({ ended: true });
    await b.send("n-2@one", "early");
    relay.toClient = (t) => (t.startsWith('{"t":"ready"') ? t.replace('"name":"n-2"', '"name":"n"') : t);
    const back = await session(0, "n", "n2");
    expect(back.sid).toBe(second.sid);
    await until(async () => (await texts(back)).length === 1);
    expect(await texts(back)).toEqual(["early"]);
  });

  it("is no way in for mail to anybody else's address", async () => {
    const { session, a, b } = await world();
    // The name asked for was never this session's: another has it.
    const second = await session(0, "a", "a2");
    expect(second.address).toBe("a-2@one");
    expect(second.state.formerly).toBeUndefined();
    expect(await second.receive(sealed(b, second, "a@one", Date.now()))).toBe("dropped");
    await a.rename("writer");
    // Sent once the name was given up for longer than two clocks may differ: whoever has it then.
    expect(await a.receive(sealed(b, a, "a@one", Date.now() + LIMITS.authSkewMs + 60_000))).toBe("dropped");
    expect(await a.receive(sealed(b, a, "other@one", Date.now()))).toBe("dropped");
    // The next one under that name gets its own mail, and only that.
    const next = await session(0, "a", "a3");
    expect(next.address).toBe("a@one");
    await b.send("a@one", "later");
    await until(async () => (await texts(next)).length === 1);
    expect(await texts(a)).toEqual([]);
    expect(await next.receive(sealed(b, next, "writer@one", Date.now()))).toBe("dropped");
  });

  it("keeps no more former addresses than a message can still name, and reads only well-formed ones", async () => {
    const { a } = await world();
    for (let i = 0; i < 20; i++) await a.rename(`n${i}`);
    expect(a.state.formerly).toHaveLength(16);
    const state = { ...a.state, formerly: [{ address: "x@one", until: 5 }, { address: "y@one" }, null, { address: 7, until: 5 }] };
    expect(parseSessionState(state)!.formerly).toEqual([{ address: "x@one", until: 5 }]);
    expect(parseSessionState({ ...state, formerly: "x@one" })!.formerly).toBeUndefined();
    (a.state as { formerly?: unknown }).formerly = [{ address: "x@one", until: Date.now() - LIMITS.messageMaxAgeMs - 1000 }];
    await a.rename("last");
    expect(a.state.formerly!.map((f) => f.address)).toEqual(["n19@one"]);
  }, 20_000);
});
