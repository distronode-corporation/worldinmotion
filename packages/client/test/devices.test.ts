// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// Adding a device without the y/N dance (SPEC section 5, SECURITY-MODEL section 5.6): the person
// types the comparison code the new device shows, only at an interactive terminal with no agent's
// variables; admin-device sessions keep join requests on disk for `wim devices pending` and
// `wim devices admit`; and both sides are asked whether the other device is the person's own.

import { b64u, canonBytes, createJoin, generateDeviceKeys, parseInvite, sasFor, type JoinBody } from "@worldinmotion/protocol";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { admitPending, decideJoin, issueInvite, joinMesh, promoteDevice } from "../src/admin.ts";
import { ClientError, MeshSession } from "../src/client.ts";
import { fsOps } from "../src/fsx.ts";
import { Invites, PENDING_MAX, PendingJoins, sameCode } from "../src/joins.ts";
import { MeshFiles, setDevicePolicy } from "../src/mesh.ts";
import { canConfirm } from "../src/secretout.ts";
import { OWN_QUESTION } from "../src/cli.ts";
import { FS, inviteCodeOf, makeMesh, newDevice, openSession, unreadable, RELAY, RelayHarness, run, said, sasOf, scratch, term, until, type TestDevice } from "./helpers.ts";

/**
 * A terminal's clock that the test moves two hours ahead while `wim invite` waits, and back
 * when it ends. The invite gets an hour, so the relay always takes it (a real expiry of a few
 * hundred milliseconds raced the work before the relay checked it, and lost on a slow runner),
 * and it still expires unused within the second the wait loop sleeps.
 */
function inviteClock(): { now: () => number; skew: (ms: number) => void } {
  let skew = 0;
  return { now: () => Date.now() + skew, skew: (ms) => void (skew = ms) };
}

/** Runs `wim invite` with `args` in a terminal on `clock`, and moves the clock past the invite's expiry once it waits. */
async function inviteExpiring(t: ReturnType<typeof term>, clock: ReturnType<typeof inviteClock>, ...args: string[]): Promise<number> {
  const waits = (): number => said(t).split("Waiting for the device to join").length;
  const before = waits();
  const inviting = run(t, "invite", ...args, "--exp", "1h");
  await until(() => waits() > before);
  clock.skew(2 * 3_600_000);
  try {
    return await inviting;
  } finally {
    clock.skew(0);
  }
}

const open: MeshSession[] = [];
const later: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const s of open.splice(0)) await s.stop({ ended: true }).catch(() => undefined);
  for (const f of later.splice(0)) await f().catch(() => undefined);
});

async function session(...args: Parameters<typeof openSession>): Promise<MeshSession> {
  const s = await openSession(...args);
  open.push(s);
  return s;
}

/** An invite issued from a short admin session that then ends: nobody is at `wim invite`. */
async function inviteAndLeave(relay: RelayHarness, admin: TestDevice, mesh: string, auto = false): Promise<string> {
  const s = await openSession(admin, mesh, relay, { name: "inviter", kind: "cli" });
  const inv = await issueInvite(s, { ttlMs: 3_600_000, auto, now: Date.now });
  await s.stop({ ended: true });
  return inv.code;
}

/** A device joining with `code`, waiting for an admin; resolves its comparison code once shown. */
async function joining(relay: RelayHarness, name: string, code: string, shown?: (sas: string) => void) {
  const d = await newDevice(name);
  let sas = "";
  const done = joinMesh({ home: d.home, device: d.device, code, dialer: relay.dialer, now: Date.now, showSas: (s) => (shown?.(s), (sas = s)) });
  done.catch(() => undefined);
  await until(() => sas !== "");
  return { d, sas, done };
}

describe("the comparison code", () => {
  it("is compared without case, dashes or spaces, reading I and L as 1 and O as 0", () => {
    expect(sameCode("7kq2m-x4d9p", "7KQ2M-X4D9P")).toBe(true);
    expect(sameCode(" 7KQ2M X4D9P ", "7KQ2M-X4D9P")).toBe(true);
    expect(sameCode("1l1i0-o0000", "11110-00000")).toBe(true);
    expect(sameCode("7KQ2M-X4D9Q", "7KQ2M-X4D9P")).toBe(false);
    expect(sameCode("7KQ2M", "7KQ2M-X4D9P")).toBe(false);
  });

  it("is taken only from a terminal on both ends with no agent's variables", () => {
    expect(canConfirm({}, { isTTY: true, inputIsTTY: true })).toBe(true);
    expect(canConfirm({}, { isTTY: true, inputIsTTY: false })).toBe(false);
    expect(canConfirm({}, { isTTY: false, inputIsTTY: true })).toBe(false);
    expect(canConfirm({ CLAUDECODE: "1" }, { isTTY: true, inputIsTTY: true })).toBe(false);
  });
});

describe("join requests kept on an admin device", () => {
  it("are kept by any admin session, told once, and admitted only with the new device's code", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["admin"]);
    // An `--auto` invite gets no exception: admitting a kept request still takes the code.
    const code = await inviteAndLeave(relay, devices[0]!, mesh, true);
    const j = await joining(relay, "newbox", code);
    // The relay queued the request; the next admin session takes it and keeps it.
    const notes: string[] = [];
    const s = await session(devices[0]!, mesh, relay, { name: "watcher", notifier: { notify: async (t) => void notes.push(t) } });
    const pending = new PendingJoins(s.mesh, FS);
    const invites = new Invites(s.mesh, FS, Date.now);
    await until(async () => (await pending.list(s.roster, invites, Date.now())).length === 1);
    await s.joinsKept();
    expect(notes).toEqual(["worldinmotion: a device named newbox asks to join the mesh (wim devices pending)"]);
    // A second session gets the same request: kept once, told once.
    const s2 = await session(devices[0]!, mesh, relay, { name: "second" });
    await s2.listPeers();
    await s2.settled();
    expect(notes.length).toBe(1);
    const [row] = await pending.list(s.roster, invites, Date.now());
    expect(row).toMatchObject({ name: "newbox", id: j.d.device.id });
    // The kept file holds no comparison code.
    for (const name of await fs.readdir(s.mesh.joinsDir)) expect(await fs.readFile(join(s.mesh.joinsDir, name), "utf8")).not.toContain(j.sas);
    await expect(admitPending(s, "ghost", j.sas, Date.now)).rejects.toMatchObject({ code: "not_found" });
    await expect(admitPending(s, "newbox", "AAAAA-AAAAA", Date.now)).rejects.toMatchObject({ code: "mismatch" });
    expect(await admitPending(s, "newbox", j.sas.toLowerCase(), Date.now)).toMatchObject({ outcome: "admitted", name: "newbox" });
    expect((await j.done).roster.devices.some((x) => x.name === "newbox")).toBe(true);
    expect(await pending.list(s.roster, invites, Date.now())).toEqual([]);
  }, 20_000);

  it("are all answered by one admission, which trusts the device only when every invite was for an own device", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["admin"]);
    const s = await session(devices[0]!, mesh, relay, { name: "a" });
    const pending = new PendingJoins(s.mesh, FS);
    const invites = new Invites(s.mesh, FS, Date.now);
    const now = Date.now();
    /** A device named `name` that asked with one invite for each of `owns`, in that order. */
    const asked = async (name: string, owns: boolean[]) => {
      const keys = generateDeviceKeys();
      const ids: string[] = [];
      let body!: JoinBody;
      for (const [i, own] of owns.entries()) {
        const inv = await issueInvite(s, { ttlMs: 3_600_000, auto: false, own, now: Date.now });
        const { t: _t, ...rest } = createJoin(parseInvite(inv.code), name, keys, b64u.encode(new Uint8Array(32).fill(i)));
        body = rest;
        await pending.save(body, inv.exp, now + i);
        ids.push(inv.inviteId);
      }
      return { ids, sas: sasFor(body.device), id: body.device.id };
    };
    // Another device's request is not part of it.
    const other = await asked("other", [false]);
    const cases: Array<[string, boolean[], object, string | undefined]> = [
      ["both-own", [true, true], { trusted: true }, "deliver"],
      ["own-first", [true, false], { withheld: true }, undefined],
      ["own-last", [false, true], { withheld: true }, undefined],
      ["neither", [false, false], {}, undefined],
    ];
    for (const [name, owns, trust, policy] of cases) {
      const j = await asked(name, owns);
      expect(await admitPending(s, name, j.sas, Date.now)).toEqual({ outcome: "admitted", name, ...trust });
      expect((await s.mesh.loadConfig()).policy[j.id]).toBe(policy);
      for (const id of j.ids) expect((await invites.get(id))!.used, name).toBe(true);
    }
    expect((await pending.list(s.roster, invites, now)).map((r) => r.id)).toEqual([other.id]);
  }, 20_000);

  it("count only while they wait: one the person refused does not take the trust from a later own-device invite", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["admin"]);
    const s = await session(devices[0]!, mesh, relay, { name: "a" });
    const pending = new PendingJoins(s.mesh, FS);
    const d = await newDevice("newbox");
    /** The device asks with an invite, and the person answers; a refused request is dropped, as `wim invite` does. */
    const ask = async (own: boolean, yes: boolean) => {
      const inv = await issueInvite(s, { ttlMs: 3_600_000, auto: false, own, now: Date.now });
      const body = new Promise<JoinBody>((resolve) => s.once("join", resolve));
      const joined = joinMesh({ home: d.home, device: d.device, code: inv.code, dialer: relay.dialer, now: Date.now, showSas: () => undefined }).catch(() => undefined);
      const decision = await decideJoin(s, await body, async () => yes, Date.now);
      await s.settled();
      if (!yes) await pending.remove(inv.inviteId, Date.now(), d.device.id);
      return { decision, joined };
    };
    expect((await ask(false, false)).decision).toMatchObject({ outcome: "refused" });
    // Yes to a request on an invite for a device of their own: that trust is what they agreed to.
    const second = await ask(true, true);
    expect(second.decision).toEqual({ outcome: "admitted", name: "newbox", trusted: true });
    expect((await s.mesh.loadConfig()).policy[d.device.id]).toBe("deliver");
    await second.joined;
  }, 20_000);

  it("give no trust from an own-device invite whose request was refused and comes back", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["admin"]);
    const root = devices[0]!.root;
    const a = term(root, relay);
    // The person says the new device is theirs, then refuses its request.
    a.answers.push("y", "");
    const inviting = run(a, "invite");
    await until(() => said(a).includes("Waiting for the device to join"));
    const first = await joining(relay, "newbox", inviteCodeOf(a));
    expect(await inviting).toBe(1);
    expect(said(a)).toContain("wim: refused the join: the person did not confirm.");
    // The same device asks with an ordinary invite, which another session keeps.
    const s = await session(devices[0]!, mesh, relay, { name: "watcher" });
    const ordinary = await issueInvite(s, { ttlMs: 3_600_000, auto: false, now: Date.now });
    const second = joinMesh({ home: first.d.home, device: first.d.device, code: ordinary.code, dialer: relay.dialer, now: Date.now, showSas: () => undefined });
    await until(async () => (await fs.readdir(s.mesh.joinsDir).catch(() => [])).some((n) => n.startsWith(ordinary.inviteId)));
    // The relay hands `wim devices admit` both again.
    const b = term(root, relay);
    expect(await run(b, "devices", "admit", "newbox", first.sas)).toBe(0);
    expect(said(b)).toContain("newbox is not trusted, because it also asked with an invite that was not for one of your own devices. If it is your own: wim devices trust newbox");
    expect(said(b)).not.toContain("Trusted newbox");
    expect((await new MeshFiles(devices[0]!.home.meshDir(mesh), FS).loadConfig()).policy[first.d.device.id]).toBeUndefined();
    await second;
    first.done.catch(() => undefined);
  }, 20_000);

  it("are skipped, not deleted, while one cannot be read: `pending` says so, and `wim invite` goes on", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["admin"]);
    const more = await inviteAndLeave(relay, devices[0]!, mesh);
    const early = await joining(relay, "early", await inviteAndLeave(relay, devices[0]!, mesh));
    early.done.catch(() => undefined);
    const root = devices[0]!.root;
    const first = term(root, relay);
    expect(await run(first, "devices", "pending")).toBe(0);
    expect(said(first)).toContain("early");
    expect(said(first)).not.toContain("could not be read");
    const busy = unreadable(new MeshFiles(devices[0]!.home.meshDir(mesh), FS), early.d.device.id);
    const second = term(root, relay);
    expect(await run(second, "devices", "pending")).toBe(0);
    expect(second.out.filter((l) => l.includes("could not be read"))).toEqual(["Saved requests that could not be read just now, and are not listed: 1. Run this again in a moment."]);
    expect(said(second)).not.toContain("No device is waiting to join.");
    const a = term(root, relay);
    let code = "";
    a.answers.push("n", () => code);
    const inviting = run(a, "invite");
    await until(() => said(a).includes("could not be read just now"));
    // Said once, also when another request comes meanwhile.
    (await joining(relay, "other", more)).done.catch(() => undefined);
    await until(() => said(a).includes("Another device waits to join with another invite."));
    busy.over();
    const late = await joining(relay, "late", inviteCodeOf(a), (sas) => void (code = sas));
    expect(await inviting).toBe(0);
    await late.done;
    expect(a.out.filter((l) => l.includes("could not be read"))).toEqual(["A saved request to join with another invite could not be read just now. Run `wim devices pending` in a moment to see it."]);
    // It was there all the time.
    const third = term(root, relay);
    expect(await run(third, "devices", "pending")).toBe(0);
    expect(said(third)).toContain("early");
  }, 30_000);

  it("give an admit no false reason while one cannot be read: not that it is over, not there, or of another code", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["admin"]);
    const s = await session(devices[0]!, mesh, relay, { name: "a" });
    const [mine, other] = [await issueInvite(s, { ttlMs: 3_600_000, auto: false, now: Date.now }), await issueInvite(s, { ttlMs: 3_600_000, auto: false, now: Date.now })];
    const saved = (n: number) => until(async () => (await fs.readdir(s.mesh.joinsDir).catch(() => [])).filter((f) => f.endsWith(".json")).length === n);
    const first = await joining(relay, "newbox", mine.code);
    await saved(1);
    await s.joinsKept();
    const busy = unreadable(s.mesh, first.d.device.id);
    const again = { code: "unread", message: "a saved request to join could not be read just now. Try again in a moment" };
    // As the VS Code extension asks, and as `wim devices admit` does.
    await expect(admitPending(s, "newbox", first.sas, Date.now, mine.inviteId)).rejects.toMatchObject(again);
    await expect(admitPending(s, "newbox", first.sas, Date.now)).rejects.toMatchObject(again);
    await joining(relay, "newbox", other.code);
    await saved(2);
    await s.joinsKept();
    await expect(admitPending(s, "newbox", first.sas, Date.now)).rejects.toMatchObject(again);
    // The request that was shown can be read: the code is wrong.
    await expect(admitPending(s, "newbox", first.sas, Date.now, other.inviteId)).rejects.toMatchObject({ code: "mismatch" });
    await expect(admitPending(s, "newbox", first.sas, Date.now, "A".repeat(22))).rejects.toMatchObject({ code: "not_found" });
    busy.over();
    expect(await admitPending(s, "newbox", first.sas, Date.now, mine.inviteId)).toMatchObject({ outcome: "admitted" });
  }, 20_000);

  it("hold up no list when one that is over cannot be removed, but a refused one that stays is said", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["admin"]);
    const s = await session(devices[0]!, mesh, relay, { name: "a" });
    const pending = new PendingJoins(s.mesh, FS);
    const inv = await issueInvite(s, { ttlMs: 3_600_000, auto: false, now: Date.now });
    const { t: _t, ...body } = createJoin(parseInvite(inv.code), "newbox", generateDeviceKeys(), b64u.encode(new Uint8Array(32).fill(4)));
    await pending.save(body, inv.exp, Date.now());
    const real = fsOps.rm;
    const rm = vi.spyOn(fsOps, "rm").mockImplementation((path) => (path.startsWith(join(s.mesh.joinsDir, "/")) ? Promise.reject(Object.assign(new Error("not permitted"), { code: "EACCES" })) : real(path)));
    const invites = new Invites(s.mesh, FS, Date.now);
    await expect(pending.remove(inv.inviteId, Date.now(), body.device.id)).rejects.toThrow("not permitted");
    expect(await pending.list(s.roster, invites, inv.exp, true)).toEqual([]);
    rm.mockRestore();
    expect(await pending.list(s.roster, invites, inv.exp)).toEqual([]);
    expect(await fs.readdir(s.mesh.joinsDir)).toEqual([]);
  });

  it("are removed, though they cannot be read, once their invite is over, and hold up nobody then", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["admin"]);
    const s = await session(devices[0]!, mesh, relay, { name: "a" });
    const files = s.mesh;
    const invites = new Invites(files, FS, Date.now);
    const pending = new PendingJoins(files, FS);
    const nonce = b64u.encode(new Uint8Array(32).fill(4));
    for (const end of ["used", "expired", "gone", "waits"]) {
      const inv = await issueInvite(s, { ttlMs: 3_600_000, auto: false, now: Date.now });
      const { t: _t, ...body } = createJoin(parseInvite(inv.code), end, generateDeviceKeys(), nonce);
      await pending.save(body, inv.exp, Date.now());
      const busy = unreadable(files, body.device.id);
      if (end === "used") await invites.markUsed(inv.inviteId);
      if (end === "gone") await invites.remove(inv.inviteId);
      const at = end === "expired" ? inv.exp : Date.now();
      if (end === "waits") await expect(pending.list(s.roster, invites, at, true)).rejects.toThrow("too many open files");
      expect(await pending.list(s.roster, invites, at, end !== "waits")).toEqual([]);
      expect(pending.skipped).toEqual(end === "waits" ? [`${inv.inviteId}/${body.device.id}`] : []);
      expect((await fs.readdir(files.joinsDir)).length, end).toBe(end === "waits" ? 1 : 0);
      // Nor does an invite whose own record cannot be read say that the request is over.
      if (end === "waits") {
        const get = vi.spyOn(Invites.prototype, "get").mockRejectedValue(new Error("too many open files"));
        expect(await pending.list(s.roster, invites, at)).toEqual([]);
        busy.over();
        expect(await pending.list(s.roster, invites, at)).toEqual([]);
        expect(pending.skipped).toHaveLength(1);
        await expect(pending.list(s.roster, invites, at, true)).rejects.toThrow("too many open files");
        get.mockRestore();
        expect((await pending.list(s.roster, invites, at)).map((r) => r.name)).toEqual(["waits"]);
      }
      busy.over();
    }
  });

  it("leave a device untrusted when another request of it could not be read, and say so", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["admin"]);
    const ordinary = await inviteAndLeave(relay, devices[0]!, mesh);
    const first = await joining(relay, "newbox", ordinary);
    first.done.catch(() => undefined);
    const get = Invites.prototype.get;
    vi.spyOn(Invites.prototype, "get").mockImplementation(async function (this: Invites, id) {
      if (id === parseInvite(ordinary).inviteId) throw new Error("too many open files");
      return get.call(this, id);
    });
    const a = term(devices[0]!.root, relay);
    a.answers.push("y", () => first.sas);
    const inviting = run(a, "invite");
    await until(() => said(a).includes("Waiting for the device to join"));
    const second = joinMesh({ home: first.d.home, device: first.d.device, code: inviteCodeOf(a), dialer: relay.dialer, now: Date.now, showSas: () => undefined });
    second.catch(() => undefined);
    expect(await inviting).toBe(0);
    expect(said(a)).toContain("newbox is not trusted, because not every waiting request could be checked. If it is your own: wim devices trust newbox");
    expect(said(a)).not.toContain("it also asked");
    expect((await new MeshFiles(devices[0]!.home.meshDir(mesh), FS).loadConfig()).policy[first.d.device.id]).toBeUndefined();
  }, 20_000);

  it("leave a device untrusted while another one waits under its name, and say why", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["admin"]);
    const other = await joining(relay, "twin", await inviteAndLeave(relay, devices[0]!, mesh));
    const a = term(devices[0]!.root, relay);
    let code = "";
    a.answers.push("y", () => code);
    const inviting = run(a, "invite");
    await until(() => said(a).includes("Waiting for the device to join"));
    const mine = await joining(relay, "twin", inviteCodeOf(a), (sas) => void (code = sas));
    expect(await inviting).toBe(0);
    await mine.done;
    expect(said(a)).toContain("twin is not trusted, because another device waits to join under the same name. If it is your own: wim devices trust twin");
    expect((await new MeshFiles(devices[0]!.home.meshDir(mesh), FS).loadConfig()).policy[mine.d.device.id]).toBeUndefined();
    other.done.catch(() => undefined);
  }, 20_000);

  it("are left to `wim devices admit` by a `wim invite` that made another invite", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["admin"]);
    const early = await joining(relay, "early", await inviteAndLeave(relay, devices[0]!, mesh));
    const again = await joining(relay, "again", await inviteAndLeave(relay, devices[0]!, mesh));
    again.done.catch(() => undefined);
    const a = term(devices[0]!.root, relay);
    let code = "";
    a.answers.push("n", () => code);
    const inviting = run(a, "invite");
    await until(() => said(a).includes("Waiting for the device to join"));
    const late = await joining(relay, "late", inviteCodeOf(a), (sas) => void (code = sas));
    expect(await inviting).toBe(0);
    expect(said(a)).toContain("Admitted late.");
    // The others are mentioned once, without anything they wrote.
    expect(said(a).split("Another device waits to join with another invite. `wim devices pending` shows it.")).toHaveLength(2);
    expect(said(a)).not.toMatch(/early|again/);
    await late.done;
    const b = term(devices[0]!.root, relay);
    b.answers.push("n");
    expect(await run(b, "devices", "admit", "early", early.sas)).toBe(0);
    await early.done;
  }, 20_000);

  it("are mentioned once by a `wim invite` that was waiting when they came", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["admin"]);
    const codes = [await inviteAndLeave(relay, devices[0]!, mesh), await inviteAndLeave(relay, devices[0]!, mesh)];
    const a = term(devices[0]!.root, relay);
    let code = "";
    a.answers.push("n", () => code);
    const inviting = run(a, "invite");
    await until(() => said(a).includes("Waiting for the device to join"));
    (await joining(relay, "early", codes[0]!)).done.catch(() => undefined);
    await until(() => said(a).includes("Another device waits to join with another invite."));
    // Requests are taken in the order they came, so both are dealt with once the last one is admitted.
    (await joining(relay, "again", codes[1]!)).done.catch(() => undefined);
    const last = await joining(relay, "last", inviteCodeOf(a), (sas) => void (code = sas));
    expect(await inviting).toBe(0);
    await last.done;
    expect(said(a).split("Another device waits")).toHaveLength(2);
  }, 20_000);

  it("do not make a `wim invite` wait for a file download before it asks about its own", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["admin", "peer"]);
    const early = await inviteAndLeave(relay, devices[0]!, mesh);
    await setDevicePolicy(new MeshFiles(devices[0]!.home.meshDir(mesh), FS), devices[1]!.device.id, "deliver");
    const peer = await session(devices[1]!, mesh, relay, { name: "peer" });
    const a = term(devices[0]!.root, relay);
    let code = "";
    a.answers.push("n", () => code);
    const inviting = run(a, "invite");
    await until(() => said(a).includes("Waiting for the device to join"));
    // The relay never answers for the file, so it stays at the head of the queue.
    let asked = false;
    relay.toRelay = (text) => (text.startsWith('{"t":"blob.get"') ? void (asked = true) : text);
    const file = join(await scratch("slow"), "f.txt");
    await fs.writeFile(file, "slow");
    await peer.sendFile("invite@admin", file);
    await until(() => asked);
    (await joining(relay, "early", early)).done.catch(() => undefined);
    await until(() => said(a).includes("Another device waits to join with another invite."));
    const late = await joining(relay, "late", inviteCodeOf(a), (sas) => void (code = sas));
    expect(await inviting).toBe(0);
    expect(said(a)).toContain("Admitted late.");
    await late.done;
  }, 20_000);

  it("are not mentioned by `wim invite` when they are not kept", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["admin", "helper"]);
    const s = await session(devices[0]!, mesh, relay, { name: "a" });
    await promoteDevice(s, "helper", Date.now);
    // An invite of the other admin: this device keeps no request on it.
    await joining(relay, "theirs", await inviteAndLeave(relay, devices[1]!, mesh));
    const a = term(devices[0]!.root, relay);
    let code = "";
    a.answers.push("n", () => code);
    const inviting = run(a, "invite");
    await until(() => said(a).includes("Waiting for the device to join"));
    await joining(relay, "late", inviteCodeOf(a), (sas) => void (code = sas));
    expect(await inviting).toBe(0);
    expect(said(a)).not.toContain("Another device waits");
  }, 20_000);

  it("drop what can no longer be admitted, keep at most 16, and skip what does not read", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["admin", "member"]);
    const s = await session(devices[0]!, mesh, relay, { name: "a" });
    const files = s.mesh;
    const invites = new Invites(files, FS, Date.now);
    const pending = new PendingJoins(files, FS);
    const inv = await issueInvite(s, { ttlMs: 3_600_000, auto: false, now: Date.now });
    const parsed = parseInvite(inv.code);
    const nonce = b64u.encode(new Uint8Array(32).fill(4));
    const body = (name: string, keys = generateDeviceKeys()): JoinBody => {
      const { t: _t, ...rest } = createJoin(parsed, name, keys, nonce);
      return rest;
    };
    const now = Date.now();
    for (let i = 0; i <= PENDING_MAX; i++) expect(await pending.save(body(`d${i}`), inv.exp, now + i)).toBe(true);
    let rows = await pending.list(s.roster, invites, now);
    expect(rows.length).toBe(PENDING_MAX);
    expect(rows[0]!.name).toBe("d1");
    // Saving the same request again is not new.
    const again = body("again");
    // A kept file that no longer reads counts as not kept: the request is new.
    await fs.writeFile(join(files.joinsDir, `${again.invite}.${again.device.id}.json`), "{");
    expect(await pending.save(again, inv.exp, now + 100)).toBe(true);
    expect(await pending.save(again, inv.exp, now + 101)).toBe(false);
    // What does not read, or does not verify, is dropped; other names are left alone.
    await fs.writeFile(join(files.joinsDir, "broken.json"), "{");
    // Two sessions that save one request at once: it is new to one of them, also over a damaged file.
    const path = join(files.joinsDir, `${again.invite}.${again.device.id}.json`);
    for (const damaged of [false, true]) {
      await (damaged ? fs.writeFile(path, "{") : fs.rm(path, { force: true }));
      expect((await Promise.all([1, 2].map(() => new PendingJoins(files, FS).save(again, inv.exp, now)))).sort()).toEqual([false, true]);
    }
    await fs.writeFile(join(files.joinsDir, "odd.json"), JSON.stringify({ v: 1, at: now, exp: inv.exp, body: { ...again, sig: again.proof } }));
    await fs.writeFile(join(files.joinsDir, "partial.json"), JSON.stringify({ v: 1, exp: inv.exp, body: again }));
    await fs.writeFile(join(files.joinsDir, "notes.txt"), "kept");
    rows = await pending.list(s.roster, invites, now);
    expect(rows.length).toBe(PENDING_MAX);
    expect((await fs.readdir(files.joinsDir)).sort().filter((n) => !n.startsWith(inv.inviteId))).toEqual(["notes.txt"]);
    // Past the invite's expiry, every request on it is dropped.
    expect(await pending.list(s.roster, invites, inv.exp)).toEqual([]);
    // A request from a device the roster lists, or on an invite this device does not hold, is dropped.
    await pending.save(body("member", (devices[1]!.device as unknown as { keys: ReturnType<typeof generateDeviceKeys> }).keys), inv.exp, now);
    const unknown = body("stray");
    await pending.save({ ...unknown, invite: "Z".repeat(22) }, inv.exp, now);
    await pending.save(body("left"), inv.exp, now + 200);
    expect((await pending.list(s.roster, invites, now)).map((r) => r.name)).toEqual(["left"]);
    // A used invite takes its requests with it; remove() drops one device's or all.
    await pending.save(body("other"), inv.exp, now + 201);
    const [left, other] = await pending.list(s.roster, invites, now);
    await pending.remove(inv.inviteId, Date.now(), left!.id);
    expect((await pending.list(s.roster, invites, now)).map((r) => r.name)).toEqual(["other"]);
    await invites.markUsed(inv.inviteId);
    expect(await pending.list(s.roster, invites, now)).toEqual([]);
    void other;
  }, 20_000);

  it("are logged, not kept, when the invite record does not read", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["admin"]);
    const lines: string[] = [];
    const s = await session(devices[0]!, mesh, relay, { name: "a", log: (l) => void lines.push(l) });
    const inv = await issueInvite(s, { ttlMs: 3_600_000, auto: false, now: Date.now });
    await fs.writeFile(join(s.mesh.invitesDir, `${inv.inviteId}.json`), "{");
    const { t: _t, ...body } = createJoin(parseInvite(inv.code), "newbox", generateDeviceKeys(), b64u.encode(new Uint8Array(32).fill(4)));
    relay.inject(mesh, JSON.stringify({ t: "join.request", join: body }));
    await until(() => lines.some((l) => l.startsWith("wim: join request not kept:")));
  });

  it("ignore a request for an invite this device did not issue", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["admin", "admin2"]);
    const other = await session(devices[1]!, mesh, relay, { name: "x" });
    // Only admins issue invites: promote the second device first.
    const s = await session(devices[0]!, mesh, relay, { name: "a" });
    const { promoteDevice } = await import("../src/admin.ts");
    await promoteDevice(s, "admin2", Date.now);
    await until(() => other.roster.devices.find((d) => d.name === "admin2")!.role === "admin");
    const code = await inviteAndLeave(relay, devices[1]!, mesh);
    await joining(relay, "newbox", code);
    await s.listPeers();
    await s.settled();
    expect(await new PendingJoins(s.mesh, FS).list(s.roster, new Invites(s.mesh, FS, Date.now), Date.now())).toEqual([]);
    await until(async () => (await new PendingJoins(other.mesh, FS).list(other.roster, new Invites(other.mesh, FS, Date.now), Date.now())).length === 1);
  }, 20_000);
});

describe("wim invite, join and devices", () => {
  it("refuse a confirmation from an agent or a pipe, before any invite exists", async () => {
    const relay = new RelayHarness();
    const { devices } = await makeMesh(relay, ["admin"]);
    const agent = term(devices[0]!.root, relay, {}, { CLAUDECODE: "1" });
    expect(await run(agent, "invite")).toBe(1);
    expect(said(agent)).toMatch(/run `wim invite` in your own terminal: .*an agent is running this command\. For an unattended device you control, `wim invite --auto`/);
    expect(said(agent)).not.toContain("wim1_");
    const piped = term(devices[0]!.root, relay, { inputIsTTY: false });
    expect(await run(piped, "invite")).toBe(1);
    expect(said(piped)).toMatch(/this is not an interactive terminal/);
    expect(await run(piped, "devices", "admit", "x", "AAAAA-AAAAA")).toBe(1);
    expect(said(piped)).toMatch(/run `wim devices admit` in your own terminal/);
    expect(await run(agent, "devices", "admit", "x")).toBe(1);
    expect(said(agent)).toMatch(/usage: wim devices admit <name> <code>/);
  });

  it("admits unattended with --auto, and asks nobody anything", async () => {
    const relay = new RelayHarness();
    const { devices } = await makeMesh(relay, ["admin"]);
    const person = term(devices[0]!.root, relay);
    const b = term(await scratch("auto-b"), relay, {}, { CLAUDECODE: "1" });
    const inviting = run(person, "invite", "--auto");
    await until(() => said(person).includes("wim1_"));
    expect(said(person)).not.toContain("wim invite show");
    expect(await run(b, "join", inviteCodeOf(person), "--name", "bot")).toBe(0);
    expect(await inviting).toBe(0);
    expect(said(person)).toContain("Admitted bot.");
    expect(said(person)).not.toContain("[y/N]");
    expect(said(person)).toContain("Messages from bot are held for your approval. If it is your own: wim devices trust bot");
    expect(said(b)).toContain("Messages from admin are held for your approval.");
  }, 20_000);

  it("never prints an --auto invite code to an agent or a pipe: it holds it for `wim invite show`", async () => {
    const relay = new RelayHarness();
    const { devices } = await makeMesh(relay, ["admin"]);
    const agent = term(devices[0]!.root, relay, { isTTY: false }, { CLAUDECODE: "1" });
    const b = term(await scratch("auto-held"), relay);
    const inviting = run(agent, "invite", "--auto");
    await until(() => said(agent).includes("wim invite show"));
    expect(said(agent)).not.toMatch(/wim[12][_-]/);
    expect(said(agent)).toMatch(/The invite code is not shown here: CLAUDECODE is set: this shell belongs to Claude Code\./);
    // The agent cannot collect it either.
    expect(await run(agent, "invite", "show")).toBe(1);
    expect(said(agent)).toContain("CLAUDECODE is set: this shell belongs to Claude Code. Open a terminal yourself (VS Code: Terminal > New Terminal) and run `wim invite show` there");
    expect(said(agent)).not.toMatch(/wim[12][_-]/);
    // The person, in their own terminal, sees it once.
    const person = term(devices[0]!.root, relay);
    expect(await run(person, "invite", "show")).toBe(0);
    expect(said(person)).toContain("Invite code (single use;");
    await until(() => said(agent).includes("The invite code was shown."));
    expect(await run(person, "invite", "show")).toBe(1);
    expect(said(person)).toMatch(/no invite code is waiting/);
    expect(await run(b, "join", inviteCodeOf(person), "--name", "bot")).toBe(0);
    expect(await inviting).toBe(0);
    expect(said(agent)).toContain("Admitted bot.");
    expect(said(agent)).not.toMatch(/wim[12][_-]/);
  }, 20_000);

  it("refuses an --auto invite whose code cannot be held, and a stray argument", async () => {
    const relay = new RelayHarness();
    const { devices } = await makeMesh(relay, ["admin"]);
    const clock = inviteClock();
    const piped = term(devices[0]!.root, relay, { isTTY: false, now: clock.now });
    // Something else is where the proof goes, so the code cannot be offered.
    await fs.mkdir(join(devices[0]!.home.root, "invite.proof"));
    expect(await run(piped, "invite", "--auto")).toBe(1);
    expect(said(piped)).toMatch(/wim: the invite code could not be offered for `wim invite show` \(.+\): make a new invite\./);
    expect(said(piped)).not.toMatch(/wim[12][_-]/);
    await fs.rmdir(join(devices[0]!.home.root, "invite.proof"));
    // A held code nobody collects before the invite expires: the invite was never usable.
    expect(await inviteExpiring(piped, clock, "--auto")).toBe(1);
    expect(said(piped)).toContain("wim: the invite expired, and no request reached this computer before that. A device already in the mesh can have used it: `wim devices` lists them.");
    expect(said(piped)).not.toMatch(/wim[12][_-]/);
    expect(await fs.access(join(devices[0]!.home.root, "invite.proof")).then(() => true, () => false)).toBe(false);
    expect(await run(piped, "invite", "shw")).toBe(1);
    expect(said(piped)).toContain("usage: wim invite [--exp 1h] [--auto] [--full] | wim invite show");
  }, 20_000);

  it("does not say that no request came when one did, and was refused, before the invite expired", async () => {
    const relay = new RelayHarness();
    const { devices } = await makeMesh(relay, ["admin", "taken"]);
    const clock = inviteClock();
    const a = term(devices[0]!.root, relay, { now: clock.now });
    a.answers.push("n");
    const inviting = run(a, "invite");
    await until(() => said(a).includes("wim1_"));
    // Its name is in use: refused without a question, and the command goes on waiting.
    await joining(relay, "taken", inviteCodeOf(a));
    await until(() => said(a).includes("the name taken is taken"));
    clock.skew(2 * 3_600_000);
    expect(await inviting).toBe(1);
    expect(said(a)).toContain("wim: the invite expired.");
    expect(said(a)).not.toContain("no request reached");
  }, 20_000);

  it("does not say that no request came when one is waiting as the invite expires", async () => {
    const relay = new RelayHarness();
    const { devices } = await makeMesh(relay, ["admin"]);
    const clock = inviteClock();
    const a = term(devices[0]!.root, relay, { now: clock.now });
    a.answers.push("n");
    const inviting = run(a, "invite");
    await until(() => said(a).includes("wim1_"));
    // The invite expires in the same step in which the request comes in, right before it.
    relay.toClient = (text) => {
      if (text.startsWith('{"t":"join.request"')) setImmediate(() => clock.skew(2 * 3_600_000));
      return text;
    };
    await joining(relay, "newbox", inviteCodeOf(a));
    expect(await inviting).toBe(1);
    expect(said(a)).toContain("wim: the invite expired.");
    expect(said(a)).not.toContain("no request reached");
  }, 20_000);

  it("says when an invite expired with no request, without claiming that nobody used it, and refuses a request whose code the person will not confirm", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["admin"]);
    const clock = inviteClock();
    const a = term(devices[0]!.root, relay, { now: clock.now });
    expect(await inviteExpiring(a, clock)).toBe(1);
    expect(said(a)).toContain("wim: the invite expired, and no request reached this computer before that. A device already in the mesh can have used it: `wim devices` lists them.");
    a.out.length = 0;
    a.err.length = 0;
    // Three wrong codes refuse it, and the request is not kept for later.
    a.answers.push("n", "AAAAA-AAAAA", "BBBBB-BBBBB", "CCCCC-CCCCC");
    const inviting = run(a, "invite");
    await until(() => said(a).includes("wim1_"));
    const j = await joining(relay, "newbox", inviteCodeOf(a));
    expect(await inviting).toBe(1);
    expect(said(a)).toMatch(/refused the join: the person did not confirm/);
    expect(said(a)).toMatch(/someone else used the invite: make a new one/);
    const files = new MeshFiles(devices[0]!.home.meshDir(mesh), FS);
    expect((await fs.readdir(files.joinsDir).catch(() => [])).filter((n) => n.includes(j.d.device.id))).toEqual([]);
  }, 20_000);

  it("lists waiting devices and admits one by its code, trusting it only on an own-device invite", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["admin", "member"]);
    const a = term(devices[0]!.root, relay);
    expect(await run(a, "devices", "pending")).toBe(0);
    expect(said(a)).toContain("No device is waiting to join.");
    const m = term(devices[1]!.root, relay);
    expect(await run(m, "devices", "pending")).toBe(0);
    expect(said(m)).toContain("This device is not an admin, so no join requests come here.");
    // `wim invite` stopped before anyone joined: the invite stays valid.
    const inviting = run(a, "invite");
    await until(() => said(a).includes("wim1_"));
    const code = inviteCodeOf(a);
    a.stop.abort();
    expect(await inviting).toBe(1);
    const j = await joining(relay, "newbox", code);
    const p = term(devices[0]!.root, relay);
    expect(await run(p, "devices", "pending")).toBe(0);
    expect(said(p)).toMatch(new RegExp(`^newbox  ${j.d.device.id}  asked \\S+  invite expires \\S+$`, "m"));
    expect(said(p)).toContain("admit one with the comparison code it shows: wim devices admit <name> <code>");
    expect(said(p)).not.toContain(j.sas);
    expect(await run(p, "devices", "admit", "newbox", "AAAAA-AAAAA")).toBe(1);
    expect(said(p)).toMatch(/that is not the comparison code of newbox's request/);
    // The invite was answered no (Enter) to "one of yours?": held, and nothing is asked after the admit.
    expect(await run(p, "devices", "admit", "newbox", j.sas)).toBe(0);
    expect(said(p)).toContain("Admitted newbox.");
    expect(said(p)).toContain("Messages from newbox are held for your approval. If it is your own: wim devices trust newbox");
    expect(said(p)).not.toContain("[y/N]");
    const files = new MeshFiles(devices[0]!.home.meshDir(mesh), FS);
    expect((await files.loadConfig()).policy[j.d.device.id]).toBeUndefined();
    await j.done;
    // y: the record says own, so the admit trusts it and says how to undo that; untrust undoes it.
    const own = term(devices[0]!.root, relay);
    own.answers.push("y");
    const ownInvite = run(own, "invite");
    await until(() => said(own).includes("wim1_"));
    const ownCode = inviteCodeOf(own);
    own.stop.abort();
    expect(await ownInvite).toBe(1);
    expect(said(own)).toContain(OWN_QUESTION);
    // The answer is in the record, never in the code: a field check, as the mesh id and secret are
    // random and can spell "own".
    expect(Object.keys(parseInvite(ownCode))).not.toContain("own");
    const mine = await joining(relay, "minebox", ownCode);
    // `wim devices pending` says, before the admit, that admitting it trusts it; the earlier
    // request on a plain invite said nothing of the kind.
    const listed = term(devices[0]!.root, relay);
    expect(await run(listed, "devices", "pending")).toBe(0);
    expect(said(listed)).toMatch(/^minebox {2}\S+ {2}asked \S+ {2}invite expires \S+ {2}\(This invite was for your own device\. Admitting minebox trusts its messages here only if all its waiting invites were for your own devices\.\)$/m);
    expect(said(p)).not.toContain("This invite was for your own device");
    const q = term(devices[0]!.root, relay);
    expect(await run(q, "devices", "admit", "minebox", mine.sas)).toBe(0);
    expect(said(q)).toContain("Trusted minebox. wim devices untrust minebox undoes it.");
    expect(said(q)).not.toContain("[y/N]");
    expect((await files.loadConfig()).policy[mine.d.device.id]).toBe("deliver");
    await mine.done;
    const undo = term(devices[0]!.root, relay);
    undo.answers.push("y");
    expect(await run(undo, "devices", "untrust", "minebox")).toBe(0);
    expect((await files.loadConfig()).policy[mine.d.device.id]).toBe("hold");
    void sasFor;
  }, 30_000);

  it("joins with a code that names its maker (`by`) as with one from before 0.2.0 that names none", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["admin"]);
    const withoutBy = (code: string): string => {
      const { by: _by, ...body } = JSON.parse(new TextDecoder().decode(b64u.decode(code.slice(5)))) as Record<string, unknown>;
      return `wim1_${b64u.encode(canonBytes(body))}`;
    };
    const p = term(devices[0]!.root, relay);
    for (const [name, code, issuer] of [["newer", await inviteAndLeave(relay, devices[0]!, mesh), devices[0]!.device.id], ["older", withoutBy(await inviteAndLeave(relay, devices[0]!, mesh)), undefined]] as const) {
      const j = await joining(relay, name, code);
      expect(await run(p, "devices", "admit", name, j.sas)).toBe(0);
      const done = await j.done;
      expect(done.mesh).toBe(mesh);
      expect(done.roster.devices.map((d) => d.name)).toContain(name);
      expect(done.issuer).toBe(issuer);
    }
  }, 30_000);

  it("refuses to admit a second device under a name the first one took", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["admin"]);
    const first = await joining(relay, "twin", await inviteAndLeave(relay, devices[0]!, mesh));
    const second = await joining(relay, "twin", await inviteAndLeave(relay, devices[0]!, mesh));
    const p = term(devices[0]!.root, relay);
    expect(await run(p, "devices", "admit", "twin", first.sas)).toBe(0);
    await first.done;
    expect(await run(p, "devices", "admit", "twin", second.sas)).toBe(1);
    expect(said(p)).toContain("could not admit twin: the name twin is taken");
  }, 20_000);

  it("asks a joining person about the admitting device, then each other device on its own", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["admin", "member"], { trust: false });
    const a = term(devices[0]!.root, relay);
    const b = term(await scratch("all-b"), relay);
    a.answers.push("n", () => sasOf(b));
    b.answers.push("y", "n");
    const inviting = run(a, "invite");
    await until(() => said(a).includes("wim1_"));
    expect(await run(b, "join", inviteCodeOf(a), "--name", "third")).toBe(0);
    expect(await inviting).toBe(0);
    // The approver first, alone; then member, which joined before the invite's pin (so no adder is known here).
    expect(b.out.filter((l) => l.endsWith("[y/N] "))).toEqual(["admin admitted this device. Is admin your own device? [y/N] ", "The mesh also has member. Is member your own device? [y/N] "]);
    expect(said(b)).toContain("Trusted admin. wim devices untrust admin undoes it.");
    expect(said(b)).toContain("Messages from member are held for your approval. If it is your own: wim devices trust member");
    expect(said(b)).not.toMatch(/Are .* your own devices/);
    // An invite made now pins the roster as it is; a device admitted after that pin is named with
    // who added it when the next device joins on this invite.
    const early = await inviteAndLeave(relay, devices[0]!, mesh);
    const c = term(await scratch("all-c"), relay, {}, { CLAUDECODE: "1" });
    a.answers.push("n", () => sasOf(c));
    const again = run(a, "invite");
    await until(() => (said(a).match(/wim1_/g) ?? []).length === 2);
    const second = [...said(a).matchAll(/wim1_\S+/g)][1]![0];
    // An agent's shell: nothing is asked, each device is held with its own command.
    expect(await run(c, "join", second, "--name", "fourth")).toBe(0);
    expect(await again).toBe(0);
    expect(said(c)).not.toContain("[y/N]");
    for (const n of ["admin", "member", "third"]) expect(said(c)).toContain(`Messages from ${n} are held for your approval. If it is your own: wim devices trust ${n}`);
    const d = term(await scratch("all-d"), relay);
    const fifth = run(d, "join", early, "--name", "fifth");
    await until(() => said(d).includes("Its comparison code is"));
    expect(await run(term(devices[0]!.root, relay), "devices", "admit", "fifth", sasOf(d))).toBe(0);
    expect(await fifth).toBe(0);
    expect(d.out.filter((l) => l.endsWith("[y/N] "))).toEqual([
      "admin admitted this device. Is admin your own device? [y/N] ",
      "The mesh also has member. Is member your own device? [y/N] ",
      "The mesh also has third. Is third your own device? [y/N] ",
      "The mesh also has fourth (added by admin). Is fourth your own device? [y/N] ",
    ]);
    // The agent cannot trust them either; the same device at the person's own terminal can.
    expect(await run(c, "devices", "trust", "--all", "--relayed")).toBe(1);
    expect(said(c)).toContain("CLAUDECODE is set: this shell belongs to Claude Code. Open a terminal yourself (VS Code: Terminal > New Terminal) and run `wim devices trust --all --relayed` there");
    const person = term(c.env["WIM_HOME"]!, relay);
    // trust --all and untrust --all; --all with a name, or for another action, is a usage error.
    person.answers.push("y", "y");
    expect(await run(person, "devices", "trust", "--all", "--relayed")).toBe(0);
    expect(said(person)).toContain("Changing the inbound policy of these 3 devices:");
    expect(said(person)).toContain("Trust all 3? [y/N] ");
    expect(said(person)).toContain("Messages from third are delivered, including text it relays from others (bots, CI, external agents).");
    expect(await run(person, "devices", "untrust", "--all")).toBe(0);
    expect(said(person)).toContain("Messages from member are held for approval.");
    expect(await run(c, "devices", "trust", "member", "--all")).toBe(1);
    expect(said(c)).toContain("usage: wim devices trust <name> | --all");
    expect(await run(c, "devices", "revoke", "--all")).toBe(1);
    expect(said(c)).toContain("usage: wim devices revoke <name>");
  }, 30_000);

  it("trusts --all with nobody else in the mesh", async () => {
    const relay = new RelayHarness();
    const { devices } = await makeMesh(relay, ["alone"]);
    const t = term(devices[0]!.root, relay);
    expect(await run(t, "devices", "trust", "--all")).toBe(0);
    expect(said(t)).toContain("No other devices in the mesh.");
    void RELAY;
    void ClientError;
  });
});
