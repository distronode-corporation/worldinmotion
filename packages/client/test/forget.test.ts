// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// Forgetting a session or a device (design.md, #281): a hide-list on this device, never a
// revocation. `wim peers forget`, the events requests, and the rule that a forgotten session
// that comes back online is listed again.

import { promises as fs } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { Peer } from "@worldinmotion/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { revokeDevice } from "../src/admin.ts";
import { ClientError, MeshSession } from "../src/client.ts";
import { runEvents } from "../src/events.ts";
import { deviceForgotLines, deviceToForget, FORGET_IS_LOCAL, FORGOTTEN_ABSENT_KEEP_MS, ForgottenList, hides, isForgotten, sessionForgotLines, sessionToForget, type Forgotten } from "../src/forgotten.ts";
import { MeshFiles } from "../src/mesh.ts";
import { FS, makeMesh, openSession, RelayHarness, run, said, scratch, sessionOpts, term, until, type TestDevice, OFFLINE } from "./helpers.ts";

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f().catch(() => undefined);
});

const peer = (address: string, over: Partial<Peer> = {}): Peer => ({ address, kind: "mcp", status: "offline", since: 1000, rooms: [], ...over });
const entry = (address: string, over: Partial<Forgotten> = {}): Forgotten => ({ address, since: 1000, at: 5, ...over });

/** The ClientError code `fn` throws. */
function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    return `${(error as ClientError).code}: ${(error as Error).message}`;
  }
  return "no error";
}

describe("what an entry hides", () => {
  it("hides one session while it is offline since the period it was forgotten in", () => {
    const e = entry("a@b", { sid: "S1" });
    expect(hides(e, peer("a@b", { sid: "S1" }))).toBe(true);
    expect(hides(e, peer("a@b"))).toBe(true);
    expect(hides(entry("a@b"), peer("a@b", { sid: "S9" }))).toBe(true);
    expect(hides(e, peer("a@b", { sid: "S1", since: 900 }))).toBe(true);
    // Back online, offline again since later, another session with that name, or another address.
    expect(hides(e, peer("a@b", { sid: "S1", status: "idle" }))).toBe(false);
    expect(hides(e, peer("a@b", { sid: "S1", since: 1001 }))).toBe(false);
    expect(hides(e, peer("a@b", { sid: "S2" }))).toBe(false);
    expect(hides(e, peer("c@b", { sid: "S1" }))).toBe(false);
    expect(isForgotten(peer("a@b"), [entry("x@y"), e])).toBe(true);
    expect(isForgotten(peer("a@b"), [])).toBe(false);
  });
});

describe("choosing what to forget", () => {
  const rows = [peer("me@one", { status: "idle" }), peer("gone@two"), peer("live@two", { status: "busy" }), peer("dup@one"), peer("dup@two"), peer("solo@two")];

  it("forgets only a listed offline session, by its full address", () => {
    expect(sessionToForget(rows, "gone@two", "me@one")).toBe(rows[1]);
    expect(codeOf(() => sessionToForget(rows, "dup", "me@one"))).toBe("input: give the full address, name@device: dup could be dup@one or dup@two");
    expect(codeOf(() => sessionToForget(rows, "solo", "me@one"))).toBe("input: give the full address, name@device (did you mean solo@two?)");
    expect(codeOf(() => sessionToForget(rows, "nobody", "me@one"))).toBe("input: give the full address, name@device");
    expect(codeOf(() => sessionToForget(rows, "Bad Name@two", "me@one"))).toBe("input: not a session address: Bad Name@two (use name@device)");
    expect(codeOf(() => sessionToForget(rows, "me@one", "me@one"))).toBe("self: me@one is this session; it cannot forget itself");
    expect(codeOf(() => sessionToForget(rows, "else@two", undefined))).toBe("not_found: no session else@two is listed on the mesh");
    expect(codeOf(() => sessionToForget(rows, "live@two", "me@one"))).toBe("online: live@two is online; only an offline session can be forgotten");
  });

  it("forgets a device's offline sessions, in the roster or not, never this device", () => {
    expect(deviceToForget(rows, "two", ["one", "two"], "one")).toEqual({ offline: [rows[1], rows[4], rows[5]], online: ["live@two"], inRoster: true });
    expect(deviceToForget(rows, "two", ["one"], "one")).toMatchObject({ inRoster: false });
    expect(deviceToForget(rows, "three", ["one", "three"], "one")).toEqual({ offline: [], online: [], inRoster: true });
    expect(codeOf(() => deviceToForget(rows, "one", ["one"], "one"))).toBe("self: one is this device; it cannot forget itself");
    expect(codeOf(() => deviceToForget(rows, "four", ["one"], "one"))).toBe("not_found: no device named four in the roster or among the listed sessions");
  });
});

describe("what forgetting says", () => {
  it("names what it hid, what stays listed, and the roster step it never takes", () => {
    expect(sessionForgotLines("a@two")).toEqual([expect.stringMatching(/^Forgot a@two: .* wim peers unforget a@two brings it back now\./), FORGET_IS_LOCAL]);
    expect(deviceForgotLines("two", { offline: [peer("b@two"), peer("a@two")], online: ["c@two"], inRoster: true })).toEqual([
      "Forgot device two: a@two, b@two no longer listed while offline.",
      "Still listed, because online: c@two.",
      FORGET_IS_LOCAL,
      "two is still in the mesh's roster. To remove it from the mesh, an admin runs wim devices revoke two.",
    ]);
    // A device whose sessions a stale view still lists after it left the roster.
    expect(deviceForgotLines("old", { offline: [], online: [], inRoster: false })).toEqual(["Device old has no offline session listed; nothing was hidden.", FORGET_IS_LOCAL, "old is not in the roster any more."]);
  });
});

describe("the forgotten.json file", () => {
  const list = async () => {
    const path = join(await scratch("forgotten"), "forgotten.json");
    let now = 100;
    return { path, l: new ForgottenList(path, FS, () => now++) };
  };

  it("adds entries, drops those that hide nothing any more, and brings them back by address or device", async () => {
    const { path, l } = await list();
    expect(await l.read()).toEqual([]);
    const a = peer("a@two", { sid: "S1" });
    const b = peer("b@two");
    const c = peer("c@three", { sid: "S3" });
    expect(await l.forget([a], [a, b, c])).toEqual([{ address: "a@two", sid: "S1", since: 1000, at: 100 }]);
    await l.forget([b, c], [a, b, c], true);
    expect((await l.read()).map((e) => [e.address, e.device])).toEqual([["a@two", undefined], ["b@two", true], ["c@three", true]]);
    // Forgetting again replaces the entry. One whose session is online is kept (a cached list
    // could be stale); one whose session went offline again since is dropped.
    await l.forget([peer("b@two", { since: 2000 })], [{ ...a, status: "idle" }, peer("b@two", { since: 2000 }), c]);
    expect((await l.read()).map((e) => [e.address, e.since])).toEqual([["a@two", 1000], ["c@three", 1000], ["b@two", 2000]]);
    await l.forget([], [{ ...a, since: 1500 }, peer("b@two", { since: 2000 }), c]);
    expect((await l.read()).map((e) => e.address)).toEqual(["c@three", "b@two"]);
    // Another session holds the address now: spent. A session the list lacks is kept while recent.
    await l.forget([], [peer("b@two", { since: 2000 }), peer("c@three", { sid: "OTHER" })]);
    expect((await l.read()).map((e) => e.address)).toEqual(["b@two"]);
    await l.forget([], []);
    expect((await l.read()).map((e) => e.address)).toEqual(["b@two"]);
    expect(JSON.parse(await fs.readFile(path, "utf8"))).toMatchObject({ v: 1 });
    expect(await l.unforget("nobody@x")).toEqual([]);
    expect(await l.unforget("two")).toEqual(["b@two"]);
    expect(await l.read()).toEqual([]);
    await l.forget([a], [a]);
    expect(await l.unforget("a@two")).toEqual(["a@two"]);
    // An entry the list lacks goes once it is older than the keep window.
    await l.forget([a], [a]);
    const later = new ForgottenList(path, FS, () => 10_000 + FORGOTTEN_ABSENT_KEEP_MS);
    await later.forget([], []);
    expect(await l.read()).toEqual([]);
  });

  it("reads a damaged file as empty and never writes over it", async () => {
    const { path, l } = await list();
    for (const text of ["not json", "[]", '{"sessions":[]}', '{"v":2,"sessions":[]}', '{"v":1,"sessions":[null]}', '{"v":1,"sessions":[7]}', '{"v":1,"sessions":[{"address":"a@b","since":1.5,"at":2}]}', '{"sessions":{}}', '{"sessions":[{"address":"a@b","since":1}]}', '{"sessions":[{"address":"a@b","since":1,"at":2,"device":false}]}', '{"sessions":[{"address":"bad","since":1,"at":2}]}', '{"sessions":[{"address":"a@b","sid":1,"since":1,"at":2}]}', "null"]) {
      await fs.writeFile(path, text);
      expect(await l.read()).toEqual([]);
      await expect(l.forget([peer("a@b")], [peer("a@b")])).rejects.toThrow(/is damaged; it is left as it is/);
      await expect(l.unforget("a@b")).rejects.toMatchObject({ code: "damaged" });
      expect(await fs.readFile(path, "utf8")).toBe(text);
    }
  });
});

describe("wim peers forget", () => {
  /** A mesh of two devices where `gone@two` has gone offline and `live@two` is online. */
  async function twoDevices() {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const gone = await MeshSession.open({ ...sessionOpts(devices[1]!, mesh, relay, { name: "gone" }), sessionKey: "k:gone" });
    gone.start();
    await gone.ready(3000);
    await gone.stop();
    const live = await openSession(devices[1]!, mesh, relay, { name: "live" });
    cleanup.push(() => live.stop());
    return { relay, mesh, devices };
  }

  it("hides an offline session from wim peers until it comes back online, and brings it back", async () => {
    const { relay, mesh, devices } = await twoDevices();
    const t = term(devices[0]!.root, relay);
    expect(await run(t, "peers", "forget", "gone@two")).toBe(0);
    expect(said(t)).toMatch(/Forgot gone@two: wim peers, the agents' peers tool and the VS Code Mesh view no longer list it while it stays offline/);
    expect(said(t)).toMatch(/This device only: nothing is revoked/);
    const list = term(devices[0]!.root, relay);
    expect(await run(list, "peers")).toBe(0);
    expect(said(list)).not.toMatch(/gone@two/);
    expect(said(list)).toMatch(/live@two/);
    expect(said(list)).toMatch(/\(1 forgotten session\(s\) hidden; --all shows them, wim peers unforget <name@device \| device> brings one back\)/);
    const all = term(devices[0]!.root, relay);
    expect(await run(all, "peers", "--all")).toBe(0);
    expect(said(all)).toMatch(/gone@two {2}mcp {2}offline {2}- {2}.*forgotten|gone@two .* {2}forgotten/);
    expect(said(all)).not.toMatch(/forgotten session\(s\) hidden/);
    // Refusals: online, unknown, a bare name.
    for (const [args, why] of [[["live@two"], /live@two is online/], [["nobody@two"], /no session nobody@two is listed/], [["gone"], /give the full address, name@device \(did you mean gone@two\?\)/]] as const) {
      const r = term(devices[0]!.root, relay);
      expect(await run(r, "peers", "forget", ...args)).toBe(1);
      expect(said(r)).toMatch(why);
    }
    // Back online: listed again, and offline again later it stays listed.
    const back = await MeshSession.open({ ...sessionOpts(devices[1]!, mesh, relay, { name: "gone" }), sessionKey: "k:gone" });
    back.start();
    await back.ready(3000);
    const seen = term(devices[0]!.root, relay);
    expect(await run(seen, "peers")).toBe(0);
    expect(said(seen)).toMatch(/gone@two {2}mcp {2}idle/);
    await back.stop();
    const after = term(devices[0]!.root, relay);
    expect(await run(after, "peers")).toBe(0);
    expect(said(after)).toMatch(/gone@two {2}mcp {2}offline/);
    // Forgotten again, then brought back at once (no relay needed for that).
    expect(await run(term(devices[0]!.root, relay), "peers", "forget", "gone@two")).toBe(0);
    const un = term(devices[0]!.root, relay);
    expect(await run(un, "peers", "unforget", "gone@two")).toBe(0);
    expect(said(un)).toMatch(/Listed again: gone@two\./);
    const none = term(devices[0]!.root, relay);
    expect(await run(none, "peers", "unforget", "two")).toBe(0);
    expect(said(none)).toMatch(/Nothing forgotten under two\./);
  }, 20_000);

  it("forgets a device's offline sessions, names the roster step, and leaves the roster alone", async () => {
    const { relay, mesh, devices } = await twoDevices();
    const t = term(devices[0]!.root, relay);
    expect(await run(t, "peers", "forget", "--device", "two")).toBe(0);
    expect(said(t)).toMatch(/Forgot device two: gone@two no longer listed while offline\./);
    expect(said(t)).toMatch(/Still listed, because online: live@two\./);
    expect(said(t)).toMatch(/two is still in the mesh's roster\. To remove it from the mesh, an admin runs wim devices revoke two\./);
    const files = new MeshFiles(devices[0]!.home.meshDir(mesh), FS);
    expect((await new ForgottenList(files.forgottenPath, FS, Date.now).read()).map((e) => [e.address, e.device])).toEqual([["gone@two", true]]);
    const devs = term(devices[0]!.root, relay);
    expect(await run(devs, "devices")).toBe(0);
    expect(said(devs)).toMatch(/^two {2}member/m);
    // Again: nothing offline is left to hide. And this device, or one nobody knows, is refused.
    const again = term(devices[0]!.root, relay);
    expect(await run(again, "peers", "forget", "--device", "two")).toBe(0);
    expect(said(again)).toMatch(/Forgot device two: gone@two/);
    const self = term(devices[0]!.root, relay);
    expect(await run(self, "peers", "forget", "--device", "one")).toBe(1);
    expect(said(self)).toMatch(/one is this device; it cannot forget itself/);
    const unknown = term(devices[0]!.root, relay);
    expect(await run(unknown, "peers", "forget", "--device", "nine")).toBe(1);
    expect(said(unknown)).toMatch(/no device named nine/);
    // A device with no offline session: nothing hidden.
    const quiet = await makeMesh(relay, ["solo", "other"]);
    const q = term(quiet.devices[0]!.root, relay);
    expect(await run(q, "peers", "forget", "--device", "other")).toBe(0);
    expect(said(q)).toMatch(/Device other has no offline session listed; nothing was hidden\./);
  }, 20_000);

  it("finds nothing to forget for a revoked device: the relay drops its sessions with it", async () => {
    const { relay, mesh, devices } = await twoDevices();
    const admin = await MeshSession.open(sessionOpts(devices[0]!, mesh, relay, { name: "admin", kind: "cli" }));
    admin.start();
    await admin.ready(3000);
    cleanup.push(() => admin.stop({ ended: true }));
    await revokeDevice(admin, "two", Date.now);
    const t = term(devices[0]!.root, relay);
    expect(await run(t, "peers", "forget", "--device", "two")).toBe(1);
    expect(said(t)).toMatch(/no device named two in the roster or among the listed sessions/);
  }, 20_000);

  it("is the person's, and takes its words in one shape", async () => {
    const relay = new RelayHarness();
    const { devices } = await makeMesh(relay, ["one"]);
    const agent = term(devices[0]!.root, relay, {}, { CLAUDECODE: "1" });
    expect(await run(agent, "peers", "forget", "x@one")).toBe(1);
    expect(said(agent)).toMatch(/CLAUDECODE is set: forgetting a session hides it from the person's lists, so it is the person's/);
    const agentDevice = term(devices[0]!.root, relay, {}, { CLAUDECODE: "1" });
    expect(await run(agentDevice, "peers", "forget", "--device", "two")).toBe(1);
    expect(said(agentDevice)).toMatch(/wim peers forget --device two/);
    for (const args of [["nope"], ["list", "x"], ["--device", "x"], ["forget"], ["forget", "a@b", "--device", "b"], ["forget", "a@b", "c@d"], ["unforget"], ["unforget", "a@b", "--device", "b"]]) {
      const t = term(devices[0]!.root, relay);
      expect(await run(t, "peers", ...args)).toBe(1);
      expect(said(t)).toMatch(/usage: wim peers \[--all\] \[--probe \[--timeout 5s\] \[--json\]\] \| wim peers forget <name@device> \| wim peers forget --device <name> \| wim peers unforget/);
    }
  });
});

describe("forgetting through wim events", () => {
  type Line = Record<string, unknown> & { type: string };

  async function start(d: TestDevice, mesh: string, relay: RelayHarness, agent?: string) {
    const lines: Line[] = [];
    const input = new PassThrough();
    const stop = new AbortController();
    let n = 0;
    const session = await MeshSession.open({ ...sessionOpts(d, mesh, relay, { name: "vscode", kind: "vscode" }), sessionKey: "events:vscode" });
    const running = runEvents({ fetch: OFFLINE,
      session,
      mesh: new MeshFiles(d.home.meshDir(mesh), FS),
      env: FS,
      device: d.device,
      version: "test",
      write: (l) => void lines.push(JSON.parse(l) as Line),
      input,
      signal: stop.signal,
      now: Date.now,
      pollMs: 20,
      leasePollMs: 1000,
      ...(agent === undefined ? {} : { agent }),
    });
    cleanup.push(async () => {
      stop.abort();
      await running;
      await session.stop();
    });
    const of = (type: string): Line[] => lines.filter((l) => l.type === type);
    const request = async (op: string, args?: Record<string, unknown>): Promise<Line> => {
      const id = `r${++n}`;
      input.write(`${JSON.stringify({ v: 1, id, op, ...(args === undefined ? {} : { args }) })}\n`);
      await until(() => lines.some((l) => l.type === "response" && l["id"] === id), 5000, `response ${id}`);
      return lines.find((l) => l.type === "response" && l["id"] === id)!;
    };
    await until(() => of("snapshot").length > 0, 5000, "first snapshot");
    return { lines, of, request, session };
  }

  const addresses = (l: Line): string[] => (l["sessions"] as Array<{ address: string }>).map((s) => s.address).sort();

  it("hides a session and a device's sessions, says what it did, and shows them again", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const gone = await MeshSession.open({ ...sessionOpts(devices[1]!, mesh, relay, { name: "gone" }), sessionKey: "k:gone" });
    gone.start();
    await gone.ready(3000);
    await gone.stop();
    const old = await MeshSession.open({ ...sessionOpts(devices[1]!, mesh, relay, { name: "old" }), sessionKey: "k:old" });
    old.start();
    await old.ready(3000);
    await old.stop();
    const live = await openSession(devices[1]!, mesh, relay, { name: "live" });
    cleanup.push(() => live.stop());
    const e = await start(devices[0]!, mesh, relay);
    await e.request("snapshot");
    expect(e.of("snapshot").at(-1)!["forgotten"]).toEqual([]);
    expect(addresses(e.of("snapshot").at(-1)!)).toEqual(["gone@two", "live@two", "old@two"]);

    expect(await e.request("forget-session", { address: "gone@two" })).toMatchObject({ ok: true, result: { address: "gone@two" } });
    expect(e.of("forgotten").at(-1)).toMatchObject({ entries: [{ address: "gone@two", since: expect.any(Number), at: expect.any(Number) }] });
    expect(e.of("peer").at(-1)).toMatchObject({ address: "gone@two", removed: true });
    await e.request("snapshot");
    expect(addresses(e.of("snapshot").at(-1)!)).toEqual(["live@two", "old@two"]);
    expect(e.of("snapshot").at(-1)!["forgotten"]).toMatchObject([{ address: "gone@two" }]);

    // Refusals, each with its code.
    for (const [args, code] of [[{ address: "gone" }, "input"], [{ address: "live@two" }, "online"], [{ address: "vscode@one" }, "self"], [{ address: "nobody@two" }, "not_found"]] as const) {
      expect(await e.request("forget-session", args)).toMatchObject({ ok: false, error: { code } });
    }
    expect(await e.request("forget-device", { device: "one" })).toMatchObject({ ok: false, error: { code: "self" } });
    expect(await e.request("forget-device", { device: "nine" })).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(await e.request("forget-device", {})).toMatchObject({ ok: false, error: { code: "input" } });

    expect(await e.request("forget-device", { device: "two" })).toMatchObject({ ok: true, result: { device: "two", forgotten: ["gone@two", "old@two"], online: ["live@two"], in_roster: true } });
    await until(() => e.of("peer").some((p) => p["address"] === "old@two" && p["removed"] === true));
    expect((e.of("forgotten").at(-1)!["entries"] as Forgotten[]).map((x) => [x.address, x.device])).toEqual([["gone@two", true], ["old@two", true]]);

    // Bringing back is not the person's alone, and takes exactly one of address or device.
    expect(await e.request("unforget", {})).toMatchObject({ ok: false, error: { code: "input" } });
    expect(await e.request("unforget", { address: "a@b", device: "b" })).toMatchObject({ ok: false, error: { code: "input" } });
    expect(await e.request("unforget", { address: "two" })).toMatchObject({ ok: false, error: { code: "input", message: "address is name@device" } });
    expect(await e.request("unforget", { device: "old@two" })).toMatchObject({ ok: false, error: { code: "input" } });
    expect(await e.request("unforget", { address: "old@two" })).toMatchObject({ ok: true, result: { restored: ["old@two"] } });
    await until(() => e.of("peer").some((p) => p["address"] === "old@two" && p["status"] === "offline"));
    expect(await e.request("unforget", { device: "two" })).toMatchObject({ ok: true, result: { restored: ["gone@two"] } });
    expect(await e.request("unforget", { device: "two" })).toMatchObject({ ok: true, result: { restored: [] } });
    expect(e.of("forgotten").at(-1)).toMatchObject({ entries: [] });
  }, 20_000);

  it("follows another process's change on its next poll, and shows a forgotten session that comes back", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const gone = await MeshSession.open({ ...sessionOpts(devices[1]!, mesh, relay, { name: "gone" }), sessionKey: "k:gone" });
    gone.start();
    await gone.ready(3000);
    await gone.stop();
    const e = await start(devices[0]!, mesh, relay);
    // Another process (a terminal's wim peers forget) writes the file.
    const files = new MeshFiles(devices[0]!.home.meshDir(mesh), FS);
    const row = (await e.session.listPeers()).find((p) => p.address === "gone@two")!;
    await new ForgottenList(files.forgottenPath, FS, Date.now).forget([row], [row]);
    await until(() => e.of("forgotten").length === 1, 5000, "forgotten event");
    await until(() => e.of("peer").some((p) => p["address"] === "gone@two" && p["removed"] === true), 5000, "peer removed");
    // It comes back online: listed again as a plain row, while the entry stays in the file.
    const back = await MeshSession.open({ ...sessionOpts(devices[1]!, mesh, relay, { name: "gone" }), sessionKey: "k:gone" });
    cleanup.push(() => back.stop());
    back.start();
    await back.ready(3000);
    await until(() => e.of("peer").some((p) => p["address"] === "gone@two" && p["status"] === "idle"), 5000, "back online");
    expect(e.of("forgotten").length).toBe(1);
  }, 20_000);

  it("works from what it last knew while the relay is away, and reports a change from then without peer lines", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const gone = await MeshSession.open({ ...sessionOpts(devices[1]!, mesh, relay, { name: "gone" }), sessionKey: "k:gone" });
    gone.start();
    await gone.ready(3000);
    await gone.stop();
    const old = await MeshSession.open({ ...sessionOpts(devices[1]!, mesh, relay, { name: "old" }), sessionKey: "k:old" });
    old.start();
    await old.ready(3000);
    await old.stop();
    const e = await start(devices[0]!, mesh, relay);
    await until(() => e.session.knownPeers().some((p) => p.address === "old@two" && p.status === "offline"), 5000, "old offline");
    const rows = await e.session.listPeers();
    relay.down = true;
    relay.dropAll();
    await until(() => e.of("connection").some((c) => c["state"] === "closed"), 5000, "closed");
    const peerLines = e.of("peer").length;
    // Another process forgets while this one is not synced: the list comes, and the row leaves.
    const files = new MeshFiles(devices[0]!.home.meshDir(mesh), FS);
    const row = rows.find((p) => p.address === "old@two")!;
    await new ForgottenList(files.forgottenPath, FS, Date.now).forget([row], rows);
    await until(() => e.of("forgotten").length === 1, 5000, "forgotten event");
    // The row the UI holds leaves at once; no other peer line comes until the next snapshot.
    expect(e.of("peer").slice(peerLines)).toEqual([expect.objectContaining({ type: "peer", address: "old@two", removed: true })]);
    // A forget from what this session last knew.
    expect(await e.request("forget-session", { address: "gone@two" })).toMatchObject({ ok: true, result: { address: "gone@two" } });
    expect(e.of("peer").at(-1)).toMatchObject({ address: "gone@two", removed: true });
  }, 20_000);

  it("refuses to forget with an agent's variables, but brings back", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one"]);
    const e = await start(devices[0]!, mesh, relay, "CLAUDECODE");
    expect(await e.request("forget-session", { address: "x@one" })).toMatchObject({ ok: false, error: { code: "refused", message: expect.stringMatching(/forgetting a session is the person's/) } });
    expect(await e.request("forget-device", { device: "one" })).toMatchObject({ ok: false, error: { code: "refused" } });
    expect(await e.request("unforget", { device: "one" })).toMatchObject({ ok: true, result: { restored: [] } });
  });
});
