// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// The board of a person's other devices (docs/board.md, SPEC section 17): what a card says of a
// session's work, whom it is sealed for, what a reader makes of it, and the commands that turn it on.

import { promises as fs } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { Peer, WorkInfo } from "@worldinmotion/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { BOARD_FILE, busyText, groups, otherRows, readBoardSettings, shareTerms } from "../src/board.ts";
import type { MeshSession, SessionOptions } from "../src/client.ts";
import { runEvents } from "../src/events.ts";
import { MeshFiles, type Policy } from "../src/mesh.ts";
import { beatDue, CARD_BEAT_MS, cardWork, sameWork, say, SILENT_COMMAND_MS, SILENT_MS, theirWork, turnBegan, WORK_FILE, type Shown, type Work } from "../src/work.ts";
import { cardsSent, FS, knowsPrekey, makeMesh, openSession, RelayHarness, run, said, term, until, type TestDevice } from "./helpers.ts";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f().catch(() => undefined);
});

const NOW = 1_800_000_000_000;
const MIN = 60_000;

describe("another device's session", () => {
  const peer = (status: Peer["status"], kind = "claude-code"): Pick<Peer, "kind" | "status" | "since"> => ({ kind, status, since: NOW - 7 * MIN });
  const info = (over: Partial<WorkInfo & { title: string }> = {}): WorkInfo & { title?: string } => ({ state: "working", since: NOW - 5 * MIN, seen: NOW - MIN, ...over });
  const see = (status: Peer["status"], i: ReturnType<typeof info> | undefined, o: { standby?: boolean; skew?: number; kind?: string } = {}): Shown | undefined => theirWork(peer(status, o.kind), o.standby === true, i, o.skew ?? 0, NOW);

  it("is offline or on standby by the relay's word, whatever the card says, and keeps its last line", () => {
    const i = info({ state: "needs_you", why: "question", title: "Building", said: NOW - 3 * MIN });
    expect(see("offline", i)).toEqual({ state: "offline", since: NOW - 7 * MIN, said: { text: "Building", at: NOW - 3 * MIN }, needs_person: false });
    expect(see("offline", i, { standby: true })).toEqual({ state: "standby", said: { text: "Building", at: NOW - 3 * MIN }, needs_person: false });
    expect(see("offline", undefined)).toEqual({ state: "offline", since: NOW - 7 * MIN, needs_person: false });
  });

  it("is listed as today, not shared, when its card says nothing here, and wim's own sessions not at all", () => {
    expect(see("busy", undefined)).toEqual({ state: "working", why: "not_shared", since: NOW - 7 * MIN, needs_person: false });
    expect(see("idle", undefined)).toEqual({ state: "idle", why: "not_shared", since: NOW - 7 * MIN, needs_person: false });
    for (const kind of ["cli", "vscode", "approvals"]) expect(see("idle", undefined, { kind })).toBeUndefined();
  });

  it("goes by the relay on whether a turn runs, since the card can be a minute behind", () => {
    expect(see("busy", info())).toEqual({ state: "working", since: NOW - 5 * MIN, seen: NOW - MIN, needs_person: false });
    for (const state of ["idle", "waiting", "stopped", "unknown", "dreaming"]) expect(see("busy", info({ state, why: "error" })), state).toMatchObject({ state: "working", since: NOW - 7 * MIN, needs_person: false });
    expect(see("busy", info({ state: "needs_you", why: "permission", doing: "command" }))).toMatchObject({ state: "needs_you", why: "permission", doing: "command", since: NOW - 5 * MIN, needs_person: true });
    for (const i of [info(), info({ state: "needs_you", why: "plan" })]) {
      expect(see("idle", i)).toMatchObject({ state: "idle", since: NOW - 7 * MIN, needs_person: false });
      expect(see("idle", i)).not.toHaveProperty("why");
    }
    expect(see("idle", info({ state: "stopped", why: "limit" }))).toMatchObject({ state: "stopped", why: "limit", needs_person: true });
    expect(see("idle", info({ state: "waiting", why: "session" }))).toMatchObject({ state: "waiting", why: "session" });
    expect(see("idle", info({ state: "waiting", why: "job" }))).toMatchObject({ state: "waiting", why: "job" });
  });

  it("shows what the agent said, busy or idle, and only while it says that it needs the person", () => {
    const asks = info({ state: "needs_you", why: "said", title: "Which database?", said: NOW - 2 * MIN, needs_you: true });
    for (const status of ["busy", "idle"] as const) expect(see(status, asks)).toMatchObject({ state: "needs_you", why: "said", since: NOW - 2 * MIN, needs_person: true });
    expect(see("busy", info({ title: "Old", said: NOW - 6 * MIN }))!.said).toEqual({ text: "Old", at: NOW - 6 * MIN, earlier: true });
    // The flag with no line to go with it says nothing.
    expect(see("idle", info({ state: "needs_you", why: "said", needs_you: true }))).toMatchObject({ state: "unknown", needs_person: false });
    expect(see("idle", info({ state: "idle", title: "", said: NOW }))).not.toHaveProperty("said");
  });

  it("falls silent at the limits of part 1, and not at all for an agent that gives no sign of life", () => {
    const silent = (ms: number, doing?: string) => see("busy", info({ since: NOW - 60 * MIN, seen: NOW - ms, ...(doing === undefined ? {} : { doing }) }))!.state;
    expect([silent(SILENT_MS), silent(SILENT_MS + 1), silent(SILENT_COMMAND_MS, "command"), silent(SILENT_COMMAND_MS + 1, "command"), silent(SILENT_MS + 1, "juggling")]).toEqual(["working", "no_news", "working", "no_news", "no_news"]);
    const { seen: _seen, ...none } = info({ since: NOW - 11 * MIN });
    expect(see("busy", none)).toEqual({ state: "unknown", why: "silent", since: NOW - 11 * MIN, needs_person: false });
  });

  it("reads times by the relay's clock", () => {
    const skew = 90 * MIN;
    const i = info({ since: NOW - 5 * MIN + skew, seen: NOW - MIN + skew, title: "x", said: NOW - 3 * MIN + skew });
    expect(theirWork({ kind: "k", status: "busy", since: NOW + skew }, false, i, skew, NOW)).toEqual({ state: "working", since: NOW - 5 * MIN, seen: NOW - MIN, said: { text: "x", at: NOW - 3 * MIN }, needs_person: false });
  });
});

describe("a card's work", () => {
  it("is the same but for the sign of life and the activity, which alone are due every 5 minutes of a turn", () => {
    const a: WorkInfo = { state: "working", since: 1, seen: 2, doing: "edit" };
    expect(sameWork(a, { ...a, seen: 9, doing: "read" })).toBe(true);
    for (const over of [{ state: "idle" }, { why: "job" }, { since: 2 }, { said: 1 }, { needs_you: true as const }]) expect(sameWork(a, { ...a, ...over }), JSON.stringify(over)).toBe(false);
    expect(sameWork(undefined, undefined)).toBe(true);
    expect(sameWork(undefined, a)).toBe(false);
    expect(beatDue(a, { ...a, seen: 3 }, CARD_BEAT_MS)).toBe(true);
    expect(beatDue(a, { ...a, seen: 3 }, CARD_BEAT_MS - 1)).toBe(false);
    expect(beatDue(a, a, CARD_BEAT_MS)).toBe(false);
    expect(beatDue(undefined, a, CARD_BEAT_MS)).toBe(true);
    const { seen: _seen, ...none } = a;
    expect(beatDue(none, none, CARD_BEAT_MS)).toBe(false);
    expect(beatDue(a, { ...a, state: "idle", seen: 3 }, CARD_BEAT_MS)).toBe(false);
    expect(beatDue(a, undefined, CARD_BEAT_MS)).toBe(false);
  });
});

describe("the groups", () => {
  const row = (address: string, state: Shown["state"], over: Partial<Shown> = {}) => ({ address, sid: address, kind: "k", work: { state, needs_person: false, ...over } });

  it("take a peer row's folder and branch, and leave out this device's, stale and forgotten ones", () => {
    const work: Shown = { state: "idle", needs_person: false };
    const peer = (address: string, over: object = {}) => ({ address, sid: `sid-${address}`, kind: "k", status: "idle" as const, since: NOW, rooms: [], work, ...over });
    const { work: _work, ...own } = peer("own@desk");
    const rows = [peer("a@x", { card: { cwd: "app", branch: "main" } }), peer("b@x"), own, peer("old@x", { status: "offline", since: 0 }), peer("gone@x", { status: "offline" })];
    expect(otherRows(rows as never, [{ address: "gone@x", since: NOW, at: NOW }], NOW)).toEqual([
      { address: "a@x", sid: "sid-a@x", kind: "k", work, folder: "app", branch: "main" },
      { address: "b@x", sid: "sid-b@x", kind: "k", work },
    ]);
  });

  it("put this device first, count what is busy of the slots or of what runs, and say nothing of a device where nothing does", () => {
    const rows = [row("a@server", "offline"), row("b@laptop", "working"), row("c@laptop", "no_news", { since: 1, needs_person: true }), row("d@laptop", "needs_you", { since: 2, needs_person: true }), row("e@desk", "idle"), row("f@alpha", "standby")];
    const all = groups(rows, "desk", { laptop: 5 });
    expect(all.map((g) => [g.device, busyText(g), g.rows.map((r) => r.address)])).toEqual([["desk", "0 of 1 busy", ["e@desk"]], ["alpha", "0 of 1 busy", ["f@alpha"]], ["laptop", "2 of 5 busy", ["c@laptop", "d@laptop", "b@laptop"]], ["server", "", ["a@server"]]]);
    expect(groups([row("a@constructor", "working")], "desk", {})[0]!.of).toBe(1);
  });
});

/** Three devices of one person's mesh; `one` trusts `two` and not `three`. */
async function three() {
  const relay = new RelayHarness();
  const { mesh, devices } = await makeMesh(relay, ["one", "two", "three"]);
  const [one, two, third] = devices as [TestDevice, TestDevice, TestDevice];
  const files = (d: TestDevice) => new MeshFiles(d.home.meshDir(mesh), FS);
  const trust = (d: TestDevice, of: TestDevice, level: Policy) => files(d).updateConfig((c) => ({ ...c, policy: { ...c.policy, [of.device.id]: level } }));
  await trust(one, third, "deliver-relayed");
  const open = async (d: TestDevice, name: string, extra: Partial<SessionOptions> = {}): Promise<MeshSession> => {
    const s = await openSession(d, mesh, relay, { name, kind: "claude-code", ...extra });
    cleanup.push(() => s.stop());
    return s;
  };
  return { relay, mesh, one, two, third, files, trust, open };
}

const working = (over: Partial<Work> = {}): Work => ({ v: 1, state: "working", doing: "edit", since: Date.now() - 1000, seen: Date.now(), turn: Date.now() - 1000, beats: true, ...over });
const write = (s: MeshSession, w: Work): Promise<void> => fs.writeFile(join(s.files.dir, WORK_FILE), JSON.stringify(w));

describe("sharing between real sessions", () => {
  it("seals the card for this device and those whose policy is deliver, and follows trust, sharing and the work", async () => {
    const w = await three();
    let ahead = 0;
    // The relay takes a card a minute by its own clock.
    w.relay.now = () => Date.now() + ahead;
    let share = false;
    const now = (): number => Date.now() + ahead;
    const near = await w.open(w.two, "near", { now });
    const far = await w.open(w.third, "far", { now });
    const mine = await w.open(w.one, "mine", { now });
    await cardsSent(near, far, mine);
    const web = await w.open(w.one, "web", { now, cwd: w.one.root, sharesWork: async () => share });
    await until(() => [w.two, w.third].every((d) => knowsPrekey(web, d.device.id)), 5000, "their prekeys");
    const boxes = (): string[][] => w.relay.sentByClients.filter((t) => t.startsWith('{"t":"card.set"') && t.includes('"session":"web"')).map((t) => Object.keys((JSON.parse(t) as { msg: { boxes: object } }).msg.boxes).sort());
    const ids = (...d: TestDevice[]): string[] => d.map((x) => x.device.id).sort();
    const row = (s: MeshSession) => s.knownPeers().find((p) => p.address === "web@one");
    /** The next card may go once a minute has passed. */
    const minute = async (n: number): Promise<void> => {
      const had = boxes().length;
      ahead += 61_000 * n;
      await until(() => boxes().length > had, 5000, "the next card");
    };
    await minute(1);
    await until(() => row(far)?.card !== undefined && row(near)?.card !== undefined, 5000, "labels everywhere while sharing is off");
    expect(row(near)!.work).toMatchObject({ why: "not_shared" });

    // On: the untrusted device, and the one trusted with relayed text besides, lose the labels they had.
    await write(web, working());
    await say(web.files, "Fixing the login test", false, now(), FS);
    share = true;
    await minute(1);
    expect(boxes().at(-1)).toEqual(ids(w.one, w.two));
    await until(() => row(near)?.work?.said !== undefined && row(far)?.card === undefined, 5000, "shared with one, dropped at the other");
    expect(row(near)!.card!.title).toBe("Fixing the login test");
    expect(row(near)!.work!.said!.text).toBe("Fixing the login test");
    expect(row(far)!.work).toMatchObject({ why: "not_shared" });
    // A session of the same device is read from its files, not from its card.
    expect(row(mine)).not.toHaveProperty("work");
    // Its prekey still comes with the card it cannot open.
    expect(knowsPrekey(far, w.one.device.id)).toBe(true);

    // A new sign of life alone waits five minutes.
    const had = boxes().length;
    ahead += 61_000;
    await write(web, working({ seen: now(), since: (await cardWork(web.files, 0, now()))!.work!.since }));
    await web.tick();
    await cardsSent(web);
    expect(boxes().length).toBe(had);
    await minute(5);

    // Trust changes whom it is for.
    await w.trust(w.one, w.third, "deliver");
    await minute(1);
    expect(boxes().at(-1)).toEqual(ids(w.one, w.two, w.third));
    await until(() => row(far)?.work?.said !== undefined, 5000, "shared with both");

    // Off: neither line nor work, and every device again.
    await w.trust(w.one, w.third, "hold");
    share = false;
    await minute(1);
    expect(boxes().at(-1)).toEqual(ids(w.one, w.two, w.third));
    await until(() => row(near)?.work?.why === "not_shared" && row(near)?.card !== undefined, 5000, "the plain card");
    expect(row(near)!.card).not.toHaveProperty("title");

    // share_cards false beats sharing.
    await w.files(w.one).updateConfig((c) => ({ ...c, share_cards: false }));
    share = true;
    const quiet = await w.open(w.one, "quiet", { now, cwd: w.one.root, sharesWork: async () => true });
    await write(quiet, working());
    await cardsSent(quiet);
    await near.listPeers();
    expect(near.knownPeers().find((p) => p.address === "quiet@one")).toMatchObject({ work: { why: "not_shared" } });
  });

  it("puts times in the relay's time, and leaves out a line that holds a secret or a session no agent runs in", async () => {
    const w = await three();
    const s = await w.open(w.one, "web");
    expect(await cardWork(s.files, 0, NOW)).toBeUndefined();
    await write(s, working({ since: NOW - 5 * MIN, seen: NOW - MIN, turn: NOW - 5 * MIN }));
    await say(s.files, "Which one?", true, NOW - 2 * MIN, FS);
    expect(await cardWork(s.files, 7000.4, NOW)).toEqual({ title: "Which one?", work: { state: "needs_you", why: "said", since: NOW - 2 * MIN + 7000, seen: NOW - MIN + 7000, said: NOW - 2 * MIN + 7000, needs_you: true } });
    // Silence is for the reader to judge, by its own clock.
    await say(s.files, `ghp_${"Ab3".repeat(12)}`, true, NOW, FS);
    expect(await cardWork(s.files, 0, NOW + 60 * MIN)).toEqual({ work: { state: "working", since: NOW - 5 * MIN, seen: NOW - MIN, doing: "edit" } });
    await turnBegan(s.files, 5, FS, false);
    expect(await cardWork(s.files, -1000, NOW)).toEqual({ work: { state: "working", since: 0 } });
  });

  it("an older card the relay shows again takes nothing away, and one that does not verify neither", async () => {
    const w = await three();
    const near = await w.open(w.two, "near");
    await cardsSent(near);
    const web = await w.open(w.one, "web", { sharesWork: async () => true });
    await write(web, working());
    const card = (s: string): { msg: { at: number; from: { sid: string } } } => JSON.parse(w.relay.sentByClients.findLast((t) => t.startsWith('{"t":"card.set"') && t.includes(`"session":"${s}"`))!) as never;
    await cardsSent(web);
    await until(() => near.knownPeers().some((p) => p.address === "web@one"), 5000, "its row");
    const times = (near as unknown as { cardTimes: Map<string, number>; clients: Map<string, unknown> });
    const key = `${w.one.device.id}/${web.sid}`;
    await until(() => times.cardTimes.has(key), 5000, "its card");
    times.clients.set(key, { name: "kept", version: "1" });
    const shut = (reason: string, at: number): void => (near as unknown as { shut: (r: string, f: unknown) => void }).shut(reason, { ...card("web").msg, at });
    const at = times.cardTimes.get(key)!;
    shut("no_box", at - 1);
    shut("bad_signature", at + 1);
    shut("plaintext_malformed", at + 1);
    expect(times.clients.has(key)).toBe(true);
    shut("no_box", at + 1);
    expect(times.clients.has(key)).toBe(false);
    // One it never saw a card of.
    times.cardTimes.delete(key);
    shut("key_expired", 1);
    expect(times.cardTimes.get(key)).toBe(1);
  });
});

describe("wim board with other devices", () => {
  const person = { isTTY: true, inputIsTTY: true };

  it("groups by device, for an agent with trusted devices only, and says so when the relay cannot be reached", async () => {
    const w = await three();
    const viewer = await w.open(w.two, "viewer", { kind: "vscode" });
    await cardsSent(viewer);
    const web = await w.open(w.one, "web", { sharesWork: async () => true });
    await write(web, working());
    await say(web.files, "Fixing it", false, Date.now(), FS);
    await w.open(w.third, "plain");
    // Its card goes again with the work once a minute has passed: here, by a new connection.
    await web.stop();
    const again = await w.open(w.one, "web2", { sharesWork: async () => true });
    await write(again, working());
    await say(again.files, "Fixing it", false, Date.now(), FS);
    await cardsSent(again);
    await fs.writeFile(join(w.two.root, BOARD_FILE), JSON.stringify({ v: 1, slots: { [w.one.device.id]: 4, gone: 2 } }));
    const look = async (env: Record<string, string> = {}, ...args: string[]) => {
      const t = term(w.two.root, w.relay, { isTTY: false }, env);
      expect(await run(t, "board", ...args)).toBe(0);
      return t;
    };
    const t = await look();
    expect(said(t)).toContain("This computer, and what your other devices share with it.");
    expect(said(t)).toMatch(/^one {2}\d of 4 busy$/m);
    expect(said(t)).toMatch(/^three {2}0 of 1 busy$/m);
    expect(said(t)).toMatch(/plain@three +Idle, under 1 min +not shared/);
    expect(said(t)).not.toContain("viewer@");
    const j = JSON.parse((await look({}, "--json")).out[0]!) as { scope: string; devices: unknown[]; sessions: Array<{ address: string }> };
    expect(j).toMatchObject({ scope: "devices", devices: [{ name: "one", of: 4 }, { name: "three", busy: 0, of: 1 }] });
    expect(j.sessions.map((s) => s.address)).toContain("plain@three");
    await w.trust(w.two, w.one, "hold");
    expect(said(await look({ CLAUDECODE: "1" }))).toMatch(/web2@one +Idle, under 1 min +not shared/);
    const down = term(w.two.root, w.relay, { dialer: () => Promise.reject(new Error("no route")), connectMs: 50 });
    expect(await run(down, "board")).toBe(0);
    expect(said(down)).toMatch(/This computer only: .*relay/);
    expect(JSON.parse((await (async () => { const d = term(w.two.root, w.relay, { dialer: () => Promise.reject(new Error("no route")), connectMs: 50 }); await run(d, "board", "--json"); return d; })()).out[0]!)).toMatchObject({ scope: "computer" });
  });

  it("share is the person's, says what it means, and stays off where cards are off", async () => {
    const w = await three();
    for (const words of [["share", "on"], ["share", "off"], ["slots", "two", "3"]]) {
      expect(await run(term(w.one.root, w.relay, person, { CLAUDECODE: "1" }), "board", ...words)).toBe(1);
      expect(await run(term(w.one.root, w.relay, { isTTY: false, inputIsTTY: false }), "board", ...words)).toBe(1);
    }
    const no = term(w.one.root, w.relay, { ...person, prompt: async () => "n" });
    expect(await run(no, "board", "share", "on")).toBe(1);
    expect(said(no)).toContain("the devices you trust from here: two.");
    expect(said(no)).toContain("customer's name");
    expect((await readBoardSettings(w.one.root)).share).toBe(false);
    const yes = { ...person, prompt: async () => "y" };
    expect(await run(term(w.one.root, w.relay, yes), "board", "share", "on")).toBe(0);
    expect(await run(term(w.one.root, w.relay, yes), "board", "slots", "two", "3")).toBe(0);
    expect(await run(term(w.one.root, w.relay, yes), "board", "on", "--language", "German")).toBe(0);
    expect(await readBoardSettings(w.one.root)).toEqual({ lines: true, language: "German", share: true, slots: { [w.two.device.id]: 3 } });
    expect(await run(term(w.one.root, w.relay, yes), "board", "slots", "two", "0")).toBe(0);
    expect(await run(term(w.one.root, w.relay, yes), "board", "share", "off")).toBe(0);
    expect(await readBoardSettings(w.one.root)).toEqual({ lines: true, language: "German", share: false, slots: {} });
    for (const [words, why] of [[["slots", "two", "100"], "from 0 to 99"], [["slots", "two", "x"], "from 0 to 99"], [["slots", "nobody", "2"], "no device named nobody"], [["slots", "two"], "usage"], [["slots", "two", "2", "3"], "usage"], [["share", "maybe"], "usage"], [["share", "on", "now"], "usage"], [["share"], "usage"], [["share", "on", "--json"], "usage"]] as const) {
      const t = term(w.one.root, w.relay, yes);
      expect(await run(t, "board", ...words), words.join(" ")).toBe(1);
      expect(said(t)).toContain(why);
    }
    await w.files(w.one).updateConfig((c) => ({ ...c, share_cards: false }));
    const off = term(w.one.root, w.relay, yes);
    expect(await run(off, "board", "share", "on")).toBe(1);
    expect(said(off)).toContain("share_cards is false");
    expect(shareTerms([])[0]).toContain("none yet");
  });
});

describe("wim events with other devices", () => {
  it("tells the work of their sessions, and the board's settings as they change", async () => {
    const w = await three();
    const viewer = await w.open(w.two, "vscode", { kind: "vscode" });
    await cardsSent(viewer);
    const web = await w.open(w.one, "web", { sharesWork: async () => true });
    let set = { lines: false, share: false, slots: { [w.one.device.id]: 3, gone: 1 } as Record<string, number> };
    const lines: Array<Record<string, unknown>> = [];
    const stop = new AbortController();
    const running = runEvents({ session: viewer, mesh: viewer.mesh, env: FS, device: w.two.device, version: "test", write: (l) => void lines.push(JSON.parse(l) as Record<string, unknown>), input: new PassThrough(), signal: stop.signal, now: Date.now, pollMs: 20, leasePollMs: 40, board: async () => set, fetch: (async () => Promise.reject(new Error("none"))) as typeof fetch });
    cleanup.push(async () => {
      stop.abort();
      await running;
    });
    const boards = () => lines.filter((l) => l["type"] === "board").map(({ share, off, slots }) => ({ share, ...(off === undefined ? {} : { off }), slots }));
    await until(() => lines.some((l) => l["type"] === "snapshot"), 5000, "a snapshot");
    expect(boards()).toEqual([{ share: false, slots: { one: 3 } }]);
    const row = () => (lines.find((l) => l["type"] === "snapshot")!["sessions"] as Array<Record<string, unknown>>).find((r) => r["address"] === "web@one")!;
    expect(row()["work"]).toMatchObject({ state: "idle", why: "not_shared" });
    // What its card then says comes as an event, the sign of life to the minute.
    const minute = Math.floor(Date.now() / MIN) * MIN;
    (viewer as unknown as { works: Map<string, unknown> }).works.set(`${w.one.device.id}/${web.sid}`, { state: "stopped", why: "limit", since: minute, seen: minute + 5 });
    const works = () => lines.filter((l) => l["type"] === "peer" && l["address"] === "web@one").map((l) => l["work"] as Record<string, unknown>);
    await until(() => works().at(-1)?.["state"] === "stopped", 5000, "its work");
    expect((works().at(-1)!["seen"] as number) % MIN).toBe(0);
    set = { ...set, share: true, slots: {} };
    await until(() => boards().length === 2, 5000, "the change");
    await w.files(w.two).updateConfig((c) => ({ ...c, share_cards: false }));
    await until(() => boards().length === 3, 5000, "cards turned off");
    expect(boards().slice(1)).toEqual([{ share: true, slots: {} }, { share: false, off: "share_cards", slots: {} }]);
  });
});
