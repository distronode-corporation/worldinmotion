// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import {
  b64u,
  createInvite,
  createJoin,
  generateDeviceKeys,
  deviceIdFromSignPub,
  hash,
  joinProof,
  makeDeviceRecord,
  signObject,
  nextRoster,
  parseInvite,
  parseRecoveryCode,
  rosterRef,
  ulid,
  type JoinBody,
  type Roster,
} from "@worldinmotion/protocol";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMesh, decideJoin, Invites, issueInvite, joinMesh, promoteDevice, publishRoster, recoverMesh, RecoveryUnclear, revokeDevice, rotateRecovery } from "../src/admin.ts";
import { MeshSession } from "../src/client.ts";
import { DROPPED_MAX, PENDING_MAX, PendingJoins, type PendingRow } from "../src/joins.ts";
import { MeshFiles, setDevicePolicy } from "../src/mesh.ts";
import type { Dialer, WireSocket } from "../src/wire.ts";
import { fsOps, withLock } from "../src/fsx.ts";
import { BY_HAND, FS, makeMesh, newDevice, openSession, RELAY, RelayHarness, until, rosterSeqs, keysOf, scratch } from "./helpers.ts";

const open: MeshSession[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const s of open.splice(0)) await s.stop({ ended: true }).catch(() => undefined);
});

async function session(...args: Parameters<typeof openSession>): Promise<MeshSession> {
  const s = await openSession(...args);
  open.push(s);
  return s;
}

describe("createMesh", () => {
  it("creates a mesh with a recovery record and a code pinned to its genesis", async () => {
    const relay = new RelayHarness();
    const d = await newDevice("first");
    const made = await createMesh({ home: d.home, device: d.device, relay: RELAY, dialer: relay.dialer, now: Date.now });
    expect(made.roster.devices.map((x) => x.name)).toEqual(["first", "recovery"]);
    const code = parseRecoveryCode(made.recoveryCode!);
    expect(code.genesis).toBe(hash(made.roster));
    expect(await d.home.meshIds()).toEqual([made.mesh]);
    const config = await new MeshFiles(d.home.meshDir(made.mesh), FS).loadConfig();
    expect(config).toMatchObject({ relay: RELAY, device: d.device.id, share_cards: true });
    // The code is never written to disk.
    const all = await fs.readdir(d.home.meshDir(made.mesh), { recursive: true, withFileTypes: true });
    const files = all.filter((f) => f.isFile());
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) expect(await fs.readFile(join(f.parentPath, f.name), "utf8")).not.toContain("wimrec1_");
  });

  it("can skip recovery, needs the operator key where the relay wants one, and refuses bad URLs", async () => {
    const relay = new RelayHarness({ createKey: "sesame" });
    const d = await newDevice("first");
    await expect(createMesh({ home: d.home, device: d.device, relay: RELAY, dialer: relay.dialer, now: Date.now })).rejects.toThrow(/operator key/);
    const made = await createMesh({ home: d.home, device: d.device, relay: RELAY, key: "sesame", recovery: false, dialer: relay.dialer, now: Date.now, tls: "A".repeat(43) });
    expect(made.recoveryCode).toBeUndefined();
    expect(made.roster.devices.length).toBe(1);
    expect((await new MeshFiles(d.home.meshDir(made.mesh), FS).loadConfig()).tls).toBe("A".repeat(43));
    await expect(createMesh({ home: d.home, device: d.device, relay: "ws://example.com", dialer: relay.dialer, now: Date.now })).rejects.toThrow(/refusing relay URL/);
  });
});

describe("invites and joining", () => {
  it("shows the SAS on both sides and admits only after the person confirms", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["admin"]);
    const admin = await session(devices[0]!, mesh, relay, { name: "inviter" });
    const joiner = await newDevice("newbox");
    const inv = await issueInvite(admin, { ttlMs: 60_000, auto: false, now: Date.now });
    expect(inv.code.startsWith("wim1_")).toBe(true);
    // The relay starts the joiner's chain at this roster, whatever another admin publishes meanwhile.
    const created = relay.sentByClients.map((t) => JSON.parse(t) as { t: string; pin?: unknown }).find((f) => f.t === "invite.create");
    expect(created!.pin).toEqual(parseInvite(inv.code).pin);
    let shownToJoiner = "";
    let shownToAdmin = "";
    admin.once("join", (body) => {
      void decideJoin(admin, body, async (p) => {
        shownToAdmin = p.sas;
        expect(p.name).toBe("newbox");
        expect(p.id).toBe(joiner.device.id);
        return true;
      }, Date.now);
    });
    const joined = await joinMesh({ home: joiner.home, device: joiner.device, code: inv.code, dialer: relay.dialer, now: Date.now, showSas: (s) => (shownToJoiner = s) });
    expect(shownToJoiner).toMatch(/^[0-9A-Z]{5}-[0-9A-Z]{5}$/);
    expect(shownToAdmin).toBe(shownToJoiner);
    expect(joined.roster.devices.some((d) => d.id === joiner.device.id)).toBe(true);
    // Single use: the secret is gone and a second join is refused by the admin.
    await until(async () => (await new Invites(admin.mesh, FS, Date.now).get(inv.inviteId))?.used === true);
    const record = await new Invites(admin.mesh, FS, Date.now).get(inv.inviteId);
    expect(record?.secret).toBeUndefined();
    await expect(joinMesh({ home: joiner.home, device: joiner.device, code: inv.code, dialer: relay.dialer, now: Date.now, showSas: () => undefined })).rejects.toThrow(/already in that mesh/);
  });

  it("refuses when the person says no, and the joiner hears it", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["admin"]);
    const admin = await session(devices[0]!, mesh, relay, { name: "inviter" });
    const joiner = await newDevice("newbox");
    const inv = await issueInvite(admin, { ttlMs: 60_000, auto: false, now: Date.now });
    const decided = new Promise((resolve) => admin.once("join", (body) => void decideJoin(admin, body, async () => false, Date.now).then(resolve)));
    const attempt = joinMesh({ home: joiner.home, device: joiner.device, code: inv.code, dialer: relay.dialer, now: Date.now, showSas: () => undefined, waitMs: 300 });
    expect(await decided).toMatchObject({ outcome: "refused", reason: "the person did not confirm" });
    await expect(attempt).rejects.toThrow(/did not answer/);
  });

  it("counts a request that came while the person decided, also one not written down yet", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["admin"]);
    const admin = await session(devices[0]!, mesh, relay, { name: "inviter" });
    const joiner = await newDevice("newbox");
    const join = (code: string) => joinMesh({ home: joiner.home, device: joiner.device, code, dialer: relay.dialer, now: Date.now, showSas: () => undefined }).catch(() => undefined);
    const own = await issueInvite(admin, { ttlMs: 60_000, auto: false, own: true, now: Date.now });
    const ordinary = await issueInvite(admin, { ttlMs: 60_000, auto: false, now: Date.now });
    // Work before it holds the second request back until the decision waits for what was received.
    const inner = admin as unknown as { joins: Promise<void> };
    let go!: () => void;
    const gate = new Promise<void>((resolve) => (go = resolve));
    const kept = admin.joinsKept.bind(admin);
    admin.joinsKept = () => (go(), kept());
    const body = new Promise<JoinBody>((resolve) => admin.once("join", resolve));
    const joins = [join(own.code)];
    const decision = decideJoin(admin, await body, async () => {
      inner.joins = inner.joins.then(() => gate);
      const second = new Promise((resolve) => admin.once("join", resolve));
      joins.push(join(ordinary.code));
      await second;
      return true;
    }, Date.now);
    expect(await decision).toEqual({ outcome: "admitted", name: "newbox", withheld: true });
    expect((await admin.mesh.loadConfig()).policy[joiner.device.id]).toBeUndefined();
    await Promise.all(joins);
  });

  it("counts a request that came while it waited to sign", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["admin"]);
    const admin = await session(devices[0]!, mesh, relay, { name: "inviter" });
    const joiner = await newDevice("newbox");
    const join = (code: string) => joinMesh({ home: joiner.home, device: joiner.device, code, dialer: relay.dialer, now: Date.now, showSas: () => undefined }).catch(() => undefined);
    const own = await issueInvite(admin, { ttlMs: 60_000, auto: false, own: true, now: Date.now });
    const ordinary = await issueInvite(admin, { ttlMs: 60_000, auto: false, now: Date.now });
    const body = new Promise<JoinBody>((resolve) => admin.once("join", resolve));
    const joins = [join(own.code)];
    const request = await body;
    // Another process signs a roster, so this one waits for the lock: that is when it sleeps.
    const sleep = fsOps.sleep;
    let decision!: Promise<unknown>;
    try {
      await withLock(admin.mesh.rosterLock, async () => {
        const waits = new Promise<void>((resolve) => (fsOps.sleep = (ms) => (resolve(), sleep(ms))));
        decision = decideJoin(admin, request, async () => true, Date.now);
        await waits;
        const second = new Promise((resolve) => admin.once("join", resolve));
        joins.push(join(ordinary.code));
        await second;
        await admin.settled();
      }, FS);
    } finally {
      fsOps.sleep = sleep;
    }
    expect(await decision).toEqual({ outcome: "admitted", name: "newbox", withheld: true });
    expect((await admin.mesh.loadConfig()).policy[joiner.device.id]).toBeUndefined();
    for (const i of [own, ordinary]) expect((await new Invites(admin.mesh, FS, Date.now).get(i.inviteId))!.used).toBe(true);
    await Promise.all(joins);
  });

  it("counts a request that came while the invite was read under the lock", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["admin"]);
    const admin = await session(devices[0]!, mesh, relay, { name: "inviter" });
    const joiner = await newDevice("newbox");
    const join = (code: string) => joinMesh({ home: joiner.home, device: joiner.device, code, dialer: relay.dialer, now: Date.now, showSas: () => undefined }).catch(() => undefined);
    const own = await issueInvite(admin, { ttlMs: 60_000, auto: false, own: true, now: Date.now });
    const ordinary = await issueInvite(admin, { ttlMs: 60_000, auto: false, now: Date.now });
    const body = new Promise<JoinBody>((resolve) => admin.once("join", resolve));
    const joins = [join(own.code)];
    const request = await body;
    await admin.joinsKept();
    // The second request comes, and is kept, during the first read of the invite under the lock.
    const get = Invites.prototype.get;
    let came = false;
    const read = vi.spyOn(Invites.prototype, "get").mockImplementation(async function (this: Invites, id) {
      const record = await get.call(this, id);
      if (came || id !== own.inviteId || !(await fs.stat(admin.mesh.rosterLock).then(() => true, () => false))) return record;
      came = true;
      const second = new Promise((resolve) => admin.once("join", resolve));
      joins.push(join(ordinary.code));
      await second;
      await admin.joinsKept();
      return record;
    });
    try {
      expect(await decideJoin(admin, request, async () => true, Date.now)).toEqual({ outcome: "admitted", name: "newbox", withheld: true });
    } finally {
      read.mockRestore();
    }
    expect(came).toBe(true);
    expect((await new Invites(admin.mesh, FS, Date.now).get(ordinary.inviteId))!.used).toBe(true);
    await Promise.all(joins);
  });

  it("admits nobody on an invite that expired while the person decided", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["admin"]);
    const admin = await session(devices[0]!, mesh, relay, { name: "inviter" });
    const inv = await issueInvite(admin, { ttlMs: 60_000, auto: false, own: true, now: Date.now });
    const { t: _t, ...body } = createJoin(parseInvite(inv.code), "newbox", generateDeviceKeys(), b64u.encode(new Uint8Array(32).fill(4)));
    let ahead = 0;
    expect(await decideJoin(admin, body, async () => ((ahead = 60_000), true), () => Date.now() + ahead)).toEqual({ outcome: "refused", reason: "the invite has expired" });
    expect(admin.roster.devices.map((d) => d.name)).not.toContain("newbox");
  });

  it.each(["expired", "was used for another device"])("signs nothing when the invite %s while it waited to sign", async (what) => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["admin"]);
    const admin = await session(devices[0]!, mesh, relay, { name: "inviter" });
    const inv = await issueInvite(admin, { ttlMs: 60_000, auto: false, now: Date.now });
    const invites = new Invites(admin.mesh, FS, Date.now);
    const body = (name: string): JoinBody => {
      const { t: _t, ...b } = createJoin(parseInvite(inv.code), name, generateDeviceKeys(), b64u.encode(new Uint8Array(32).fill(4)));
      return b;
    };
    let ahead = 0;
    const sleep = fsOps.sleep;
    let decision!: Promise<unknown>;
    try {
      await withLock(admin.mesh.rosterLock, async () => {
        const waits = new Promise<void>((resolve) => (fsOps.sleep = (ms) => (resolve(), sleep(ms))));
        decision = decideJoin(admin, body("newbox"), async () => true, () => Date.now() + ahead);
        await waits;
        if (what === "expired") ahead = 60_000;
        else await invites.markUsed(inv.inviteId);
      }, FS);
    } finally {
      fsOps.sleep = sleep;
    }
    expect(await decision).toEqual({ outcome: "refused", reason: what === "expired" ? "the invite has expired" : "the invite was already used" });
    expect(admin.roster.devices.map((d) => d.name)).not.toContain("newbox");
  });

  it("keeps the invite when the relay refuses the roster, and says so", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["admin"]);
    const admin = await session(devices[0]!, mesh, relay, { name: "inviter" });
    const inv = await issueInvite(admin, { ttlMs: 60_000, auto: false, now: Date.now });
    const { t: _t, ...body } = createJoin(parseInvite(inv.code), "newbox", generateDeviceKeys(), b64u.encode(new Uint8Array(32).fill(4)));
    relay.toRelay = (text) => (text.startsWith('{"t":"roster.publish"') ? text.replace('"newbox"', '"oldbox"') : text);
    await expect(decideJoin(admin, body, async () => true, Date.now)).rejects.toThrow(/the relay refused the roster/);
    expect((await new Invites(admin.mesh, FS, Date.now).get(inv.inviteId))!.used).toBe(false);
  });

  it("marks an invite used before another process can sign", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["admin"]);
    const admin = await session(devices[0]!, mesh, relay, { name: "inviter" });
    const inv = await issueInvite(admin, { ttlMs: 60_000, auto: false, now: Date.now });
    const { t: _t, ...body } = createJoin(parseInvite(inv.code), "newbox", generateDeviceKeys(), b64u.encode(new Uint8Array(32).fill(4)));
    const locked: boolean[] = [];
    const mark = vi.spyOn(Invites.prototype, "markUsed").mockImplementation(async () => void locked.push(await fs.stat(admin.mesh.rosterLock).then(() => true, () => false)));
    try {
      expect(await decideJoin(admin, body, async () => true, Date.now)).toMatchObject({ outcome: "admitted" });
    } finally {
      mark.mockRestore();
    }
    expect(locked).toEqual([true]);
  });

  it("does not wait for a file download to admit a device, nor makes another process wait to revoke one", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["admin", "peer", "old"]);
    const admin = await session(devices[0]!, mesh, relay, { name: "inviter", answerMs: 60_000 });
    const other = await session(devices[0]!, mesh, relay, { name: "other" });
    const peer = await session(devices[1]!, mesh, relay, { name: "peer" });
    await setDevicePolicy(admin.mesh, devices[1]!.device.id, "deliver");
    admin.config = await admin.mesh.loadConfig();
    // The relay takes its time over the file, so it stays at the head of the queue.
    let asked!: () => void;
    const downloading = new Promise<void>((resolve) => (asked = resolve));
    relay.toRelay = (text) => (text.startsWith('{"t":"blob.get"') ? void asked() : text);
    const file = join(await scratch("slow"), "f.txt");
    await fs.writeFile(file, "slow");
    await peer.sendFile("inviter@admin", file);
    await downloading;
    let queueDone = false;
    void admin.settled().then(() => (queueDone = true));
    // The request comes behind the file, and its own-device invite counts with the ordinary one.
    const joiner = await newDevice("newbox");
    const own = await issueInvite(admin, { ttlMs: 60_000, auto: false, own: true, now: Date.now });
    const ordinary = await issueInvite(admin, { ttlMs: 60_000, auto: false, now: Date.now });
    const join1 = (code: string) => joinMesh({ home: joiner.home, device: joiner.device, code, dialer: relay.dialer, now: Date.now, showSas: () => undefined }).catch(() => undefined);
    const next = () => new Promise<JoinBody>((resolve) => admin.once("join", resolve));
    let came = next();
    const joins = [join1(ordinary.code)];
    await came;
    came = next();
    joins.push(join1(own.code));
    expect(await decideJoin(admin, await came, async () => true, Date.now)).toEqual({ outcome: "admitted", name: "newbox", withheld: true });
    const after = await revokeDevice(other, "old", Date.now);
    expect(after.devices.map((d) => d.name)).toContain("newbox");
    expect(after.devices.map((d) => d.name)).not.toContain("old");
    expect(queueDone).toBe(false);
    await Promise.all(joins);
  }, 10_000);

  it("keeps a request whose name a roster frees that still waits behind a file download", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["admin", "peer", "box"]);
    // No housekeeping: it reads the roster from disk, which would free the name before the push does.
    const admin = await session(devices[0]!, mesh, relay, { name: "inviter", answerMs: 60_000, ...BY_HAND });
    const other = await session(devices[0]!, mesh, relay, { name: "other" });
    const peer = await session(devices[1]!, mesh, relay, { name: "peer" });
    await setDevicePolicy(admin.mesh, devices[1]!.device.id, "deliver");
    admin.config = await admin.mesh.loadConfig();
    const inv = await issueInvite(other, { ttlMs: 60_000, auto: false, now: Date.now });
    // The file's first piece is held back until the test lets it go.
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      relay.toClient = (text, id) => {
        if (!text.startsWith('{"t":"blob.chunk"')) return text;
        release = () => {
          relay.toClient = undefined;
          relay.relays.get(mesh)!.conns.get(id)!.socket.deliver(text);
        };
        resolve();
        return undefined;
      };
    });
    const file = join(await scratch("slow"), "f.txt");
    await fs.writeFile(file, "slow");
    await peer.sendFile("inviter@admin", file);
    await held;
    await revokeDevice(other, "box", Date.now);
    // Only the session that waits is asked: the other one knows the new roster and would keep it.
    await other.stop();
    const joiner = await newDevice("box");
    const came = new Promise<JoinBody>((resolve) => admin.once("join", resolve));
    const joined = joinMesh({ home: joiner.home, device: joiner.device, code: inv.code, dialer: relay.dialer, now: Date.now, showSas: () => undefined });
    const body = await came;
    const pending = new PendingJoins(admin.mesh, FS);
    const kept = async (): Promise<string[]> => (await pending.list(admin.roster, new Invites(admin.mesh, FS, Date.now), Date.now())).map((p) => p.id);
    await admin.joinsKept();
    expect(await kept()).toEqual([]);
    // The second look is one of the requests that an admission waits for.
    let waited = true;
    const save = PendingJoins.prototype.save;
    const saving = vi.spyOn(PendingJoins.prototype, "save").mockImplementation(async function (this: PendingJoins, ...a) {
      void admin.joinsKept().then(() => (waited = false));
      await new Promise((resolve) => setImmediate(resolve));
      expect(waited).toBe(true);
      return save.apply(this, a);
    });
    try {
      release();
      await admin.settled();
      expect(saving).toHaveBeenCalledTimes(1);
    } finally {
      saving.mockRestore();
    }
    expect(await kept()).toEqual([joiner.device.id]);
    expect(await decideJoin(admin, body, async () => true, Date.now)).toMatchObject({ outcome: "admitted" });
    await joined;
  });

  it.each([
    ["with an ordinary invite", false, false, { withheld: true }],
    ["with another own-device invite", true, false, { trusted: true }],
    ["from another device of that name", true, true, { withheld: true, namesake: true }],
  ])("counts a request %s that was refused at once and still waits behind a file download", async (_what, own, another, want) => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["admin", "peer", "box"]);
    const admin = await session(devices[0]!, mesh, relay, { name: "inviter", answerMs: 60_000, ...BY_HAND });
    const other = await session(devices[0]!, mesh, relay, { name: "other" });
    const peer = await session(devices[1]!, mesh, relay, { name: "peer" });
    await setDevicePolicy(admin.mesh, devices[1]!.device.id, "deliver");
    admin.config = await admin.mesh.loadConfig();
    const early = await issueInvite(admin, { ttlMs: 60_000, auto: false, own, now: Date.now });
    const late = await issueInvite(admin, { ttlMs: 60_000, auto: false, own: true, now: Date.now });
    // The relay never answers for the file, so the roster and the request behind it wait.
    const downloading = new Promise<void>((resolve) => (relay.toRelay = (text) => (text.startsWith('{"t":"blob.get"') ? resolve() as undefined : text)));
    const file = join(await scratch("slow"), "f.txt");
    await fs.writeFile(file, "slow");
    await peer.sendFile("inviter@admin", file);
    await downloading;
    await revokeDevice(other, "box", Date.now);
    await other.stop();
    const box = await newDevice("box");
    const first = another ? await newDevice("box") : box;
    const ask = async (d: typeof box, code: string): Promise<JoinBody> => {
      const came = new Promise<JoinBody>((resolve) => admin.once("join", resolve));
      void joinMesh({ home: d.home, device: d.device, code, dialer: relay.dialer, now: Date.now, showSas: () => undefined }).catch(() => undefined);
      return came;
    };
    await ask(first, early.code);
    await admin.joinsKept();
    const pending = new PendingJoins(admin.mesh, FS);
    const invites = new Invites(admin.mesh, FS, Date.now);
    expect(await pending.list(admin.roster, invites, Date.now())).toEqual([]);
    // The session learns of the roster from disk, as housekeeping does, and the name is free.
    await admin.book.reload();
    expect(await decideJoin(admin, await ask(box, late.code), async () => true, Date.now)).toEqual({ outcome: "admitted", name: "box", ...want });
    expect((await admin.mesh.loadConfig()).policy[box.device.id]).toBe("trusted" in want ? "deliver" : undefined);
    // Another device's request is not this one's: it goes on waiting, and its invite is not used up.
    expect((await invites.get(early.inviteId))!.used).toBe(!another);
    expect((await pending.list(admin.roster, invites, Date.now())).map((p) => p.id)).toEqual(another ? [first.device.id] : []);
  });

  it("looks no more at a refused request that passed but could not be saved: it counts as it is", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["admin"]);
    const logs: string[] = [];
    const admin = await session(devices[0]!, mesh, relay, { name: "inviter", log: (l) => logs.push(l) });
    const inv = await issueInvite(admin, { ttlMs: 60_000, auto: false, now: Date.now });
    const { t: _t, ...body } = createJoin(parseInvite(inv.code), "newbox", generateDeviceKeys(), b64u.encode(new Uint8Array(32).fill(4)));
    const refused = (admin as unknown as { openJoins: Map<JoinBody, { unread: boolean; last: boolean }> }).openJoins.set(body, { unread: false, last: false });
    const save = vi.spyOn(PendingJoins.prototype, "save").mockRejectedValueOnce(new Error("disk full"));
    try {
      await admin.recheckJoins();
      expect(logs).toContain("wim: join request not kept: disk full");
      expect(refused.size).toBe(0);
      expect([...admin.unsavedJoins.values()]).toMatchObject([{ id: body.device.id, invite: inv.inviteId, own: false }]);
      await admin.recheckJoins();
      expect(save).toHaveBeenCalledTimes(1);
    } finally {
      save.mockRestore();
    }
  });

  it("counts a request that could not be saved: the device gets no own-device trust, and its invite is used", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["admin"]);
    const logs: string[] = [];
    const admin = await session(devices[0]!, mesh, relay, { name: "inviter", log: (l) => logs.push(l) });
    const joiner = await newDevice("newbox");
    const [ordinary, used, mine] = [await issueInvite(admin, { ttlMs: 60_000, auto: false, now: Date.now }), await issueInvite(admin, { ttlMs: 60_000, auto: false, now: Date.now }), await issueInvite(admin, { ttlMs: 60_000, auto: false, own: true, now: Date.now })];
    const ask = async (code: string): Promise<JoinBody> => {
      const came = new Promise<JoinBody>((resolve) => admin.once("join", resolve));
      void joinMesh({ home: joiner.home, device: joiner.device, code, dialer: relay.dialer, now: Date.now, showSas: () => undefined }).catch(() => undefined);
      const body = await came;
      await admin.joinsKept();
      return body;
    };
    const save = vi.spyOn(PendingJoins.prototype, "save").mockRejectedValueOnce(new Error("disk full")).mockRejectedValueOnce(new Error("disk full"));
    await ask(ordinary.code);
    await ask(used.code);
    save.mockRestore();
    expect(logs.filter((l) => l === "wim: join request not kept: disk full")).toHaveLength(2);
    const invites = new Invites(admin.mesh, FS, Date.now);
    await invites.markUsed(used.inviteId);
    expect(admin.unsavedJoins.size).toBe(2);
    expect(await decideJoin(admin, await ask(mine.code), async () => true, Date.now)).toEqual({ outcome: "admitted", name: "newbox", withheld: true });
    expect((await admin.mesh.loadConfig()).policy[joiner.device.id]).toBeUndefined();
    expect((await invites.get(ordinary.inviteId))!.used).toBe(true);
  });

  /** An admin session, a joiner that asks with codes, and the read of one invite's record that `fail` says fails. */
  async function reading() {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["admin"]);
    const logs: string[] = [];
    const clock = { ahead: 0 };
    const now = (): number => Date.now() + clock.ahead;
    const admin = await session(devices[0]!, mesh, relay, { name: "inviter", log: (l) => logs.push(l), now });
    const keys = generateDeviceKeys();
    const invite = (own: boolean, ttlMs = 60_000) => issueInvite(admin, { ttlMs, auto: false, own, now: Date.now });
    const body = (code: string, name = "newbox", k = keys): JoinBody => {
      const { t: _t, ...b } = createJoin(parseInvite(code), name, k, b64u.encode(new Uint8Array(32).fill(4)));
      return b;
    };
    const inner = admin as unknown as { takeJoin: (b: JoinBody) => void; openJoins: Map<JoinBody, { unread: boolean; last: boolean }> };
    const get = Invites.prototype.get;
    let fail: (id: string) => boolean = () => false;
    vi.spyOn(Invites.prototype, "get").mockImplementation(async function (this: Invites, id) {
      if (fail(id)) throw new Error("too many open files");
      return get.call(this, id);
    });
    const decide = (code: string) => decideJoin(admin, body(code), async () => true, now);
    const policy = async () => (await admin.mesh.loadConfig()).policy[body((await invite(false)).code).device.id];
    /** Runs `during` each time this session signs a roster, before the signature is there. */
    const signing = (during: (n: number) => void): (() => number) => {
      let n = 0;
      const ring = admin.device.keyring;
      const slow = new Proxy(ring, {
        get: (o, k) => {
          const v = Reflect.get(o, k) as unknown;
          if (typeof v !== "function") return v;
          return k !== "sign" ? v.bind(o) : async (...a: unknown[]) => {
            if (a[0] === "roster") during(++n);
            return (v as (...x: unknown[]) => Promise<unknown>).apply(o, a);
          };
        },
      });
      (admin as unknown as { device: object }).device = { ...admin.device, keyring: slow };
      return () => n;
    };
    /** A request as the relay's frame brings it. */
    const arrive = (b: JoinBody): void => {
      admin.emit("join", b);
      inner.takeJoin(b);
    };
    const published = (): number => relay.sentByClients.filter((x) => x.includes('"t":"roster.publish"')).length;
    return { relay, mesh, admin, logs, clock, invite, body, inner, decide, policy, signing, arrive, published, fail: (f: typeof fail) => void (fail = f), done: () => vi.restoreAllMocks() };
  }

  it("looks again at a request whose invite could not be read at the first look, and counts it", async () => {
    const t = await reading();
    try {
      const [ordinary, own] = [await t.invite(false), await t.invite(true)];
      let once = true;
      t.fail((id) => id === ordinary.inviteId && once && !(once = false));
      t.inner.takeJoin(t.body(ordinary.code));
      await t.admin.settled();
      expect(t.logs).toContain("wim: join request not kept: too many open files");
      expect(await t.decide(own.code)).toEqual({ outcome: "admitted", name: "newbox", withheld: true });
      expect(await t.policy()).toBeUndefined();
      expect((await new Invites(t.admin.mesh, FS, Date.now).get(ordinary.inviteId))!.used).toBe(true);
      expect(t.inner.openJoins.size).toBe(0);
    } finally {
      t.done();
    }
  });

  it("counts a request that comes while the roster is signed, and signs again", async () => {
    const t = await reading();
    const [ordinary, own] = [await t.invite(false), await t.invite(true)];
    const before = t.published();
    const signed = t.signing((n) => void (n === 1 && t.arrive(t.body(ordinary.code))));
    expect(await t.decide(own.code)).toEqual({ outcome: "admitted", name: "newbox", withheld: true });
    expect([signed(), t.published() - before]).toEqual([2, 1]);
    expect(await t.policy()).toBeUndefined();
    expect((await new Invites(t.admin.mesh, FS, Date.now).get(ordinary.inviteId))!.used).toBe(true);
  });

  it("publishes nothing after three tries when a request comes during every signing", async () => {
    const t = await reading();
    const invites = [await t.invite(false), await t.invite(false), await t.invite(false)];
    const own = await t.invite(true);
    const before = t.published();
    const signed = t.signing((n) => t.arrive(t.body(invites[n - 1]!.code, `d${n}`, generateDeviceKeys())));
    await expect(t.decide(own.code)).rejects.toThrow("Join requests changed during admission. Try again.");
    expect([signed(), t.published() - before]).toEqual([3, 0]);
    expect(t.admin.roster.devices.map((d) => d.name)).not.toContain("newbox");
  });

  it.each([
    ["on an ordinary invite", { withheld: true }, true],
    ["on another own-device invite", { trusted: true }, true],
    ["that cannot be read", { withheld: true, unread: true }, false],
    ["from another device of that name", { withheld: true, namesake: true }, false],
    ["from another device of that name that cannot be read", { withheld: true, namesake: true }, false],
    ["from a device that has nothing to do with it", { trusted: true }, false],
    ["on an invite this device did not make", { trusted: true }, false],
  ])("counts a request %s that was on its way when the roster was published", async (what, want, used) => {
    const t = await reading();
    try {
      const [early, own] = [await t.invite(what.includes("own-device")), await t.invite(true)];
      const foreign = createInvite({ relay: RELAY, mesh: t.mesh, pin: rosterRef(t.admin.roster), now: Date.now() });
      const late = what.includes("did not make") ? t.body(foreign.code) : what.includes("another device") ? t.body(early.code, "newbox", generateDeviceKeys()) : what.includes("nothing") ? t.body(early.code, "elsewhere", generateDeviceKeys()) : t.body(early.code);
      // The relay sent it before it read this roster, so it comes before the answer.
      t.relay.toRelay = (text) => {
        if (text.includes('"t":"roster.publish"')) {
          if (what.includes("cannot be read")) t.fail((id) => id === early.inviteId);
          t.arrive(late);
        }
        return text;
      };
      expect(await t.decide(own.code)).toEqual({ outcome: "admitted", name: "newbox", ...want });
      t.fail(() => false);
      expect((await new Invites(t.admin.mesh, FS, Date.now).get(early.inviteId))!.used).toBe(used);
      expect(await t.policy()).toBe("trusted" in want ? "deliver" : undefined);
    } finally {
      t.done();
    }
  });

  it("counts a request that the relay hands over as the connection comes back", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["admin"]);
    const admin = await session(devices[0]!, mesh, relay, { name: "inviter" });
    const joiner = await newDevice("newbox");
    const [ordinary, own] = [await issueInvite(admin, { ttlMs: 60_000, auto: false, now: Date.now }), await issueInvite(admin, { ttlMs: 60_000, auto: false, own: true, now: Date.now })];
    const ask = (code: string) => void joinMesh({ home: joiner.home, device: joiner.device, code, dialer: relay.dialer, now: Date.now, showSas: () => undefined }).catch(() => undefined);
    // The first request does not reach this session: its connection is about to go.
    const lost = new Promise<void>((resolve) => (relay.toClient = (text) => (text.startsWith('{"t":"join.request"') ? resolve() as undefined : text)));
    ask(ordinary.code);
    await lost;
    relay.toClient = undefined;
    const came = new Promise<JoinBody>((resolve) => admin.once("join", resolve));
    ask(own.code);
    const body = await came;
    await admin.settled();
    const gone = new Promise<void>((resolve) => admin.on("connection", (state: string) => void (state !== "open" && resolve())));
    // It comes back only once the admission waits for it.
    relay.down = true;
    const ready = admin.ready.bind(admin);
    vi.spyOn(admin, "ready").mockImplementation((timeout) => ((relay.down = false), ready(timeout)));
    admin.link!.close(1000, "test");
    await gone;
    expect(await decideJoin(admin, body, async () => true, Date.now)).toEqual({ outcome: "admitted", name: "newbox", withheld: true });
    expect((await new Invites(admin.mesh, FS, Date.now).get(ordinary.inviteId))!.used).toBe(true);
  }, 20_000);

  it("keeps a request open when the frames before it are handled during a look at the old roster", async () => {
    const t = await reading();
    try {
      const ordinary = await t.invite(false);
      // Its name is still taken in the roster that this look goes by.
      const waiting = t.body(ordinary.code, "admin", generateDeviceKeys());
      const open = { unread: false, last: false };
      t.inner.openJoins.set(waiting, open);
      t.fail((id) => (id === ordinary.inviteId && (open.last = true), false));
      await t.admin.recheckJoins();
      expect(t.inner.openJoins.has(waiting)).toBe(true);
      // The look after that is the last one.
      await t.admin.recheckJoins();
      expect(t.inner.openJoins.has(waiting)).toBe(false);
    } finally {
      t.done();
    }
  });

  it("admits nobody while a saved request cannot be read, and does not delete it", async () => {
    const t = await reading();
    const [ordinary, own] = [await t.invite(false), await t.invite(true)];
    t.arrive(t.body(ordinary.code));
    await t.admin.settled();
    const real = fsOps.readFile;
    let busy = true;
    vi.spyOn(fsOps, "readFile").mockImplementation((path) => (busy && path.startsWith(join(t.admin.mesh.joinsDir, "/")) ? Promise.reject(Object.assign(new Error("too many open files"), { code: "EMFILE" })) : real(path)));
    await expect(t.decide(own.code)).rejects.toThrow("too many open files");
    // Another request that is saved meanwhile does not delete it either.
    t.arrive(t.body((await t.invite(false)).code, "other", generateDeviceKeys()));
    await t.admin.settled();
    busy = false;
    expect(await t.decide(own.code)).toEqual({ outcome: "admitted", name: "newbox", withheld: true });
  });

  it("does not drop the oldest request for newer ones whose invites have expired", async () => {
    const t = await reading();
    const invites = new Invites(t.admin.mesh, FS, Date.now);
    const [ordinary, own, short] = [await t.invite(false, 600_000), await t.invite(true, 600_000), await t.invite(false, 30_000)];
    const pending = new PendingJoins(t.admin.mesh, FS);
    const start = Date.now();
    await pending.save(t.body(ordinary.code), ordinary.exp, start);
    for (let i = 1; i < PENDING_MAX; i++) await pending.save(t.body(short.code, `d${i}`, generateDeviceKeys()), short.exp, start + i);
    const last = await t.invite(false, 600_000);
    await pending.save(t.body(last.code, "last", generateDeviceKeys()), last.exp, start + 30_000);
    expect((await pending.list(t.admin.roster, invites, start + 30_000)).map((p) => p.name)).toEqual(["newbox", "last"]);
    expect(await t.decide(own.code)).toEqual({ outcome: "admitted", name: "newbox", withheld: true });
  });

  /** `reading`, with one request saved first and then so many others that it is dropped for them. */
  async function crowded(first: (t: Awaited<ReturnType<typeof reading>>, code: string) => JoinBody, own = false) {
    const t = await reading();
    const [asked, mine, crowd] = [await t.invite(own, 600_000), await t.invite(true, 600_000), await t.invite(false, 600_000)];
    const pending = new PendingJoins(t.admin.mesh, FS);
    const start = Date.now();
    let n = 0;
    const others = async (count: number): Promise<void> => {
      for (; count > 0; count--) await pending.save(t.body(crowd.code, `d${++n}`, generateDeviceKeys()), crowd.exp, start + n);
    };
    await pending.save(first(t, asked.code), asked.exp, start);
    const invites = new Invites(t.admin.mesh, FS, Date.now);
    const names = async () => (await pending.list(t.admin.roster, invites, Date.now())).map((p) => p.name);
    const used = async () => (await invites.get(asked.inviteId))!.used;
    return { ...t, asked, mine, crowd, pending, invites, others, names, used, path: t.admin.mesh.joinsDroppedPath };
  }
  const newbox = (t: Awaited<ReturnType<typeof reading>>, code: string): JoinBody => t.body(code);

  it("counts a waiting request that was dropped for newer ones, and uses its invite", async () => {
    const t = await crowded(newbox);
    // One ordinary request, 15 others, then the own-device request itself.
    await t.others(PENDING_MAX - 1);
    t.arrive(t.body(t.mine.code));
    await t.admin.settled();
    expect((await t.names()).filter((n) => n === "newbox")).toHaveLength(1);
    expect(await t.decide(t.mine.code)).toEqual({ outcome: "admitted", name: "newbox", withheld: true });
    expect(await t.policy()).toBeUndefined();
    expect(await t.used()).toBe(true);
    // Its invite is over, and so is the note.
    await expect(fs.access(t.path)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each([
    ["on another own-device invite", newbox, true, { trusted: true }, true],
    ["from another device of that name", (t: Awaited<ReturnType<typeof reading>>, code: string) => t.body(code, "newbox", generateDeviceKeys()), false, { withheld: true, namesake: true }, false],
    ["from a device that has nothing to do with it", (t: Awaited<ReturnType<typeof reading>>, code: string) => t.body(code, "elsewhere", generateDeviceKeys()), false, { trusted: true }, false],
  ])("counts a dropped request %s like any other", async (_what, first, own, want, used) => {
    const t = await crowded(first, own);
    await t.others(PENDING_MAX);
    // Keys, comparison code and the proof are not in the note.
    expect(JSON.parse(await fs.readFile(t.path, "utf8"))).toEqual({ v: 1, notes: [{ id: expect.any(String), name: expect.any(String), invite: t.asked.inviteId, exp: t.asked.exp }] });
    expect(await t.decide(t.mine.code)).toEqual({ outcome: "admitted", name: "newbox", ...want });
    expect(await t.used()).toBe(used);
  });

  it.each(["used", "expired", "gone", "refused", "revoked"])("does not count a dropped request that is over: %s", async (end) => {
    const t = await crowded(newbox);
    await t.others(PENDING_MAX);
    const now = end === "expired" ? t.asked.exp : Date.now();
    const id = t.body(t.asked.code).device.id;
    let roster = t.admin.roster;
    if (end === "used") await t.invites.markUsed(t.asked.inviteId);
    if (end === "gone") await t.invites.remove(t.asked.inviteId);
    if (end === "refused") await t.pending.remove(t.asked.inviteId, Date.now(), id);
    if (end === "revoked") roster = { ...roster, revoked: [...roster.revoked, id] };
    expect(await t.pending.dropped(roster, t.invites, now, 0)).toEqual({ rows: [], complete: true });
    // The next request that is saved clears it away.
    if (end === "revoked" || end === "refused") return;
    await t.pending.save(t.body(t.crowd.code, "last", generateDeviceKeys()), now + 1000, now);
    expect(await fs.readFile(t.path, "utf8").catch(() => "")).not.toContain(id);
  });

  it("keeps the note of a refused request's neighbour", async () => {
    const t = await crowded(newbox);
    await t.others(PENDING_MAX);
    await t.pending.remove(t.asked.inviteId, Date.now(), "another device");
    await t.pending.remove(t.mine.inviteId, Date.now());
    expect((await t.pending.dropped(t.admin.roster, t.invites, Date.now(), 0)).rows).toHaveLength(1);
  });

  it("trusts nothing by itself while a note could not be written, and keeps the request", async () => {
    const t = await crowded(newbox, true);
    const real = fsOps.rename;
    vi.spyOn(fsOps, "rename").mockImplementation((from, to) => (to === t.path ? Promise.reject(Object.assign(new Error("disk full"), { code: "ENOSPC" })) : real(from, to)));
    await t.others(PENDING_MAX);
    expect(await t.names()).toHaveLength(PENDING_MAX + 1);
    // Every waiting invite is an own-device one here, but nobody could be sure of that.
    expect(await t.decide(t.mine.code)).toEqual({ outcome: "admitted", name: "newbox", withheld: true, unread: true });
    expect(await t.policy()).toBeUndefined();
  });

  it("trusts nothing by itself while the notes cannot be read, and does not write over them", async () => {
    const t = await crowded(newbox, true);
    await t.others(PENDING_MAX);
    const before = await fs.readFile(t.path, "utf8");
    const real = fsOps.readFile;
    const read = vi.spyOn(fsOps, "readFile").mockImplementation((path) => (path === t.path ? Promise.reject(Object.assign(new Error("too many open files"), { code: "EMFILE" })) : real(path)));
    await t.others(1);
    expect(await t.names()).toHaveLength(PENDING_MAX + 1);
    expect(await t.decide(t.mine.code)).toEqual({ outcome: "admitted", name: "newbox", withheld: true, unread: true });
    read.mockRestore();
    expect(await fs.readFile(t.path, "utf8")).toBe(before);
  });

  it.each(["{", "null", "[]", '{"v":1,"notes":[null]}', '{"v":1,"notes":[{"id":"a","name":"b","invite":"c"}]}', '{"v":1,"notes":[],"more":"x"}'])("trusts nothing by itself after the notes were damaged (%s), for as long as an invite can live", async (text) => {
    const t = await crowded(newbox, true);
    await fs.writeFile(t.path, text);
    const count = (now: number) => t.pending.dropped(t.admin.roster, t.invites, now, 0);
    expect(await count(Date.now())).toEqual({ rows: [], complete: false });
    const at = Date.now();
    await t.pending.save(t.body(t.crowd.code, "next", generateDeviceKeys()), t.crowd.exp, at);
    const week = 7 * 24 * 3600 * 1000;
    expect((await count(at + week - 1)).complete).toBe(false);
    expect((await count(at + week)).complete).toBe(true);
    expect(await t.decide(t.mine.code)).toEqual({ outcome: "admitted", name: "newbox", withheld: true, unread: true });
  });

  it("trusts nothing by itself while there were more notes than are kept, until the last one's invite is over", async () => {
    const t = await crowded(newbox, true);
    const start = Date.now();
    // The one that is over first has no note any more.
    const soon = await t.invite(false, 300_000);
    await t.pending.save(t.body(soon.code, "soon", generateDeviceKeys()), soon.exp, start);
    await t.others(DROPPED_MAX + PENDING_MAX - 1);
    const file = JSON.parse(await fs.readFile(t.path, "utf8")) as { notes: Array<{ name: string }>; more: number };
    expect(file.notes).toHaveLength(DROPPED_MAX);
    expect(file.notes.map((n) => n.name)).not.toContain("soon");
    expect(file.more).toBe(soon.exp);
    const complete = async (now: number) => (await t.pending.dropped(t.admin.roster, t.invites, now, 0)).complete;
    expect([await complete(soon.exp - 1), await complete(soon.exp)]).toEqual([false, true]);
    expect(await t.decide(t.mine.code)).toEqual({ outcome: "admitted", name: "newbox", withheld: true, unread: true });
  }, 30_000);

  it("closes a request that an admission looked at before its own first look", async () => {
    const t = await reading();
    const ordinary = await t.invite(false);
    const looked = t.admin.recheckJoins();
    t.inner.takeJoin(t.body(ordinary.code));
    await looked;
    expect(t.inner.openJoins.size).toBe(0);
    const save = vi.spyOn(PendingJoins.prototype, "save");
    await t.admin.settled();
    expect(save).not.toHaveBeenCalled();
    expect((await new PendingJoins(t.admin.mesh, FS).list(t.admin.roster, new Invites(t.admin.mesh, FS, Date.now), Date.now())).map((p) => p.invite)).toEqual([ordinary.inviteId]);
  });

  it("gives no own-device trust while a request that was refused at once cannot be read at the second look", async () => {
    const t = await reading();
    try {
      const [ordinary, own] = [await t.invite(false), await t.invite(true)];
      // Refused at once, as under an older roster, and waiting for its second look.
      const waiting = t.body(ordinary.code);
      t.inner.openJoins.set(waiting, { unread: false, last: false });
      t.fail((id) => id === ordinary.inviteId);
      expect(await t.decide(own.code)).toEqual({ outcome: "admitted", name: "newbox", withheld: true, unread: true });
      expect(await t.policy()).toBeUndefined();
      expect(t.inner.openJoins.get(waiting)).toEqual({ unread: true, last: false });
    } finally {
      t.done();
    }
  });

  it.each([
    ["from another device of that name", { withheld: true, namesake: true }, (t: Awaited<ReturnType<typeof reading>>, code: string) => t.body(code, "newbox", generateDeviceKeys())],
    ["from a device that has nothing to do with it", { trusted: true }, (t: Awaited<ReturnType<typeof reading>>, code: string) => t.body(code, "elsewhere", generateDeviceKeys())],
  ])("counts a request that cannot be read %s by its name", async (_what, want, from) => {
    const t = await reading();
    try {
      const [ordinary, own] = [await t.invite(false), await t.invite(true)];
      t.fail((id) => id === ordinary.inviteId);
      t.inner.takeJoin(from(t, ordinary.code));
      await t.admin.settled();
      expect(await t.decide(own.code)).toEqual({ outcome: "admitted", name: "newbox", ...want });
    } finally {
      t.done();
    }
  });

  it("lets a request that could not be read go once its invite is over: used, expired or gone", async () => {
    for (const end of ["used", "expired", "gone"]) {
      const t = await reading();
      try {
        const [ordinary, own] = [await t.invite(false, 60_000), await t.invite(true, 600_000)];
        t.fail((id) => id === ordinary.inviteId);
        t.inner.takeJoin(t.body(ordinary.code));
        await t.admin.settled();
        expect([...t.inner.openJoins.values()]).toEqual([{ unread: true, last: true }]);
        t.fail(() => false);
        const invites = new Invites(t.admin.mesh, FS, Date.now);
        if (end === "used") await invites.markUsed(ordinary.inviteId);
        else if (end === "gone") await invites.remove(ordinary.inviteId);
        else t.clock.ahead = 60_000;
        expect(await t.decide(own.code), end).toEqual({ outcome: "admitted", name: "newbox", trusted: true });
        expect(t.inner.openJoins.size).toBe(0);
      } finally {
        t.done();
      }
    }
  });

  it("forgets a request it could not save once its invite is over or its device is in the mesh, and not before", async () => {
    const t = await reading();
    try {
      const [used, expired, gone, joined, waits, unread] = await Promise.all([t.invite(false), t.invite(false, 30_000), t.invite(false), t.invite(false), t.invite(false), t.invite(false)]);
      const save = vi.spyOn(PendingJoins.prototype, "save").mockRejectedValue(new Error("disk full"));
      const member = generateDeviceKeys();
      const asked = [used, expired, gone, waits, unread].map((i, n) => t.body(i.code, `d${n}`, generateDeviceKeys())).concat(t.body(joined.code, "joined", member));
      for (const b of asked) t.inner.takeJoin(b);
      await t.admin.settled();
      expect(t.admin.unsavedJoins.size).toBe(6);
      const invites = new Invites(t.admin.mesh, FS, Date.now);
      await invites.markUsed(used.inviteId);
      await invites.remove(gone.inviteId);
      expect(await decideJoin(t.admin, t.body(joined.code, "joined", member), async () => true, Date.now)).toMatchObject({ outcome: "admitted" });
      t.clock.ahead = 30_000;
      t.fail((id) => id === unread.inviteId);
      // The next request that comes in is enough.
      save.mockRestore();
      t.inner.takeJoin(t.body((await t.invite(false)).code, "next", generateDeviceKeys()));
      await t.admin.settled();
      expect([...t.admin.unsavedJoins.values()].map((r) => r.invite).sort()).toEqual([waits.inviteId, unread.inviteId].sort());
    } finally {
      t.done();
    }
  });

  it("publishes nothing when the invite expires while a slow signer signs", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["admin"]);
    const admin = await session(devices[0]!, mesh, relay, { name: "inviter" });
    const inv = await issueInvite(admin, { ttlMs: 60_000, auto: false, own: true, now: Date.now });
    const { t: _t, ...body } = createJoin(parseInvite(inv.code), "newbox", generateDeviceKeys(), b64u.encode(new Uint8Array(32).fill(4)));
    let at = Date.now();
    const ring = admin.device.keyring;
    let signed = 0;
    const slow = new Proxy(ring, {
      get: (o, k) => {
        const v = Reflect.get(o, k) as unknown;
        if (typeof v !== "function") return v;
        return k !== "sign" ? v.bind(o) : async (...a: unknown[]) => {
          const out = await (v as (...x: unknown[]) => Promise<unknown>).apply(o, a);
          if (a[0] !== "roster") return out;
          signed++;
          at = inv.exp;
          return out;
        };
      },
    });
    (admin as unknown as { device: object }).device = { ...admin.device, keyring: slow };
    expect(await decideJoin(admin, body, async () => true, () => at)).toEqual({ outcome: "refused", reason: "the invite has expired" });
    expect(signed).toBe(1);
    expect(relay.sentByClients.filter((x) => x.includes('"t":"roster.publish"'))).toEqual([]);
    expect(admin.roster.devices.map((d) => d.name)).not.toContain("newbox");
  });

  it("checks the clock after the publication connection is ready", async () => {
    const t = await reading();
    try {
      const [first, second] = [await t.invite(false), await t.invite(false)];
      const ready = t.admin.ready.bind(t.admin);
      let expireAt = Infinity;
      const connection = vi.spyOn(t.admin, "ready").mockImplementation(async (timeout) => {
        const link = await ready(timeout);
        if (connection.mock.calls.length === expireAt) t.clock.ahead = 60_000;
        return link;
      });
      expect(await decideJoin(t.admin, t.body(first.code, "other", generateDeviceKeys()), async () => true, Date.now)).toMatchObject({ outcome: "admitted" });
      // The last wait for the connection is the one before the roster is published: the invite expires in it.
      expireAt = connection.mock.calls.length;
      connection.mockClear();
      expect(await t.decide(second.code)).toEqual({ outcome: "refused", reason: "the invite has expired" });
      expect(connection).toHaveBeenCalledTimes(expireAt);
      expect(t.admin.roster.devices.map((d) => d.name)).not.toContain("newbox");
    } finally {
      t.done();
    }
  });

  it("drops finished unsaved requests without reading their invite files", async () => {
    const t = await reading();
    try {
      const expired = await t.invite(false, 30_000);
      const revoked = await t.invite(false, 600_000);
      const body = t.body(revoked.code, "former", generateDeviceKeys());
      vi.spyOn(PendingJoins.prototype, "save").mockRejectedValue(new Error("disk full"));
      t.inner.takeJoin(t.body(expired.code));
      t.inner.takeJoin(body);
      await t.admin.settled();
      expect(t.admin.unsavedJoins.size).toBe(2);
      const roster = t.admin.roster;
      vi.spyOn(t.admin, "roster", "get").mockReturnValue({ ...roster, revoked: [...roster.revoked, body.device.id] });
      t.clock.ahead = 30_000;
      const get = vi.mocked(Invites.prototype.get);
      get.mockClear();
      await t.admin.recheckJoins();
      expect(t.admin.unsavedJoins.size).toBe(0);
      expect(get).not.toHaveBeenCalled();
    } finally {
      t.done();
    }
  });

  it("does not count a request as unsaved once it was saved after all, or whose invite was used", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["admin"]);
    const admin = await session(devices[0]!, mesh, relay, { name: "inviter" });
    const inner = admin as unknown as { keepJoin: (b: JoinBody) => Promise<boolean> };
    const keys = generateDeviceKeys();
    const body = (code: string, name = "newbox", k = keys): JoinBody => {
      const { t: _t, ...b } = createJoin(parseInvite(code), name, k, b64u.encode(new Uint8Array(32).fill(4)));
      return b;
    };
    const [a, b, mine] = [await issueInvite(admin, { ttlMs: 60_000, auto: false, own: true, now: Date.now }), await issueInvite(admin, { ttlMs: 60_000, auto: false, now: Date.now }), await issueInvite(admin, { ttlMs: 60_000, auto: false, own: true, now: Date.now })];
    const save = vi.spyOn(PendingJoins.prototype, "save").mockRejectedValueOnce(new Error("disk full")).mockRejectedValueOnce(new Error("disk full"));
    expect(await inner.keepJoin(body(a.code))).toBe(true);
    // Another device of that name, on an invite that is used by now.
    expect(await inner.keepJoin(body(b.code, "newbox", generateDeviceKeys()))).toBe(true);
    save.mockRestore();
    await new Invites(admin.mesh, FS, Date.now).markUsed(b.inviteId);
    expect(admin.unsavedJoins.size).toBe(2);
    expect(await inner.keepJoin(body(a.code))).toBe(true);
    expect(admin.unsavedJoins.size).toBe(1);
    expect(await decideJoin(admin, body(mine.code), async () => true, Date.now)).toEqual({ outcome: "admitted", name: "newbox", trusted: true });
  });

  it("does not wait for the notification of a request to admit it, and a stop does", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["admin"]);
    let fail!: (e: Error) => void;
    const slow = new Promise<void>((_resolve, reject) => (fail = reject));
    const notes: string[] = [];
    const logs: string[] = [];
    const admin = await session(devices[0]!, mesh, relay, { name: "inviter", notifier: { notify: async (t) => (notes.push(t), slow) }, log: (l) => logs.push(l) });
    const inv = await issueInvite(admin, { ttlMs: 60_000, auto: false, now: Date.now });
    const joiner = await newDevice("newbox");
    const came = new Promise<JoinBody>((resolve) => admin.once("join", resolve));
    const joined = joinMesh({ home: joiner.home, device: joiner.device, code: inv.code, dialer: relay.dialer, now: Date.now, showSas: () => undefined });
    expect(await decideJoin(admin, await came, async () => true, Date.now)).toMatchObject({ outcome: "admitted" });
    await joined;
    expect(notes).toHaveLength(1);
    let stopped = false;
    const stopping = admin.stop().then(() => (stopped = true));
    await admin.settled();
    await new Promise((resolve) => setImmediate(resolve));
    expect(stopped).toBe(false);
    fail(new Error("the command timed out"));
    await stopping;
    expect(logs).toContain("wim: join request not announced: the command timed out");
  });

  it("gives a stop up when a notification of a request never ends", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["admin"]);
    const logs: string[] = [];
    const admin = await session(devices[0]!, mesh, relay, { name: "inviter", notifier: { notify: () => new Promise<void>(() => undefined) }, log: (l) => logs.push(l) });
    const inv = await issueInvite(admin, { ttlMs: 60_000, auto: true, now: Date.now });
    const joiner = await newDevice("newbox");
    const came = new Promise<JoinBody>((resolve) => admin.once("join", resolve));
    const joined = joinMesh({ home: joiner.home, device: joiner.device, code: inv.code, dialer: relay.dialer, now: Date.now, showSas: () => undefined });
    await decideJoin(admin, await came, async () => true, Date.now);
    await joined;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let stopped = false;
      void admin.stop().then(() => (stopped = true));
      for (const until = Date.now() + 4000; !stopped && Date.now() < until; ) {
        vi.advanceTimersByTime(1000);
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(stopped).toBe(true);
    } finally {
      vi.useRealTimers();
    }
    expect(logs).toContain("wim: stopped waiting for join notifications");
  });

  /** An admin with an own-device request to decide and an ordinary invite, `list` run around each read of the waiting requests under the lock. */
  async function deciding(list: (rows: PendingRow[], w: { admin: MeshSession; ordinary: string; join: (code: string) => Promise<void>; reads: number }) => Promise<void>, ordinaryMs = 60_000) {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["admin"]);
    const admin = await session(devices[0]!, mesh, relay, { name: "inviter" });
    const joiner = await newDevice("newbox");
    const joins: Promise<unknown>[] = [];
    /** The joiner asks with `code`; resolves once the request is kept. */
    const join = async (code: string): Promise<void> => {
      const came = new Promise((resolve) => admin.once("join", resolve));
      joins.push(joinMesh({ home: joiner.home, device: joiner.device, code, dialer: relay.dialer, now: Date.now, showSas: () => undefined }).catch(() => undefined));
      await came;
      await admin.joinsKept();
    };
    const own = await issueInvite(admin, { ttlMs: 60_000, auto: false, own: true, now: Date.now });
    const ordinary = await issueInvite(admin, { ttlMs: ordinaryMs, auto: false, now: Date.now });
    const body = new Promise<JoinBody>((resolve) => admin.once("join", resolve));
    await join(own.code);
    const read = PendingJoins.prototype.list;
    const w = { admin, ordinary: ordinary.code, join, reads: 0 };
    const spy = vi.spyOn(PendingJoins.prototype, "list").mockImplementation(async function (this: PendingJoins, ...a) {
      const rows = await read.apply(this, a);
      w.reads++;
      await list(rows, w);
      return rows;
    });
    const decide = async (now: () => number = Date.now) => decideJoin(admin, await body, async () => true, now).finally(() => spy.mockRestore());
    return { ...w, w, ordinary, decide, done: () => Promise.all(joins) };
  }

  it("counts a request that came while the waiting ones were read", async () => {
    const t = await deciding(async (_rows, w) => void (w.reads === 1 && (await w.join(w.ordinary))));
    expect(await t.decide()).toEqual({ outcome: "admitted", name: "newbox", withheld: true });
    expect(t.w.reads).toBe(2);
    expect((await new Invites(t.admin.mesh, FS, Date.now).get(t.ordinary.inviteId))!.used).toBe(true);
    await t.done();
  });

  it("signs nothing when requests keep coming at each read", async () => {
    const t = await deciding(async (_rows, w) => {
      const inner = w.admin as unknown as { joins: Promise<void> };
      inner.joins = inner.joins.then(() => undefined);
    });
    await expect(t.decide()).rejects.toThrow("Join requests changed during admission. Try again.");
    expect(t.w.reads).toBe(3);
    expect(t.admin.roster.devices.map((d) => d.name)).not.toContain("newbox");
  });

  it("does not count another request whose invite expired while they were read", async () => {
    let ahead = 0;
    const t = await deciding(async () => void (ahead = 30_000), 20_000);
    await t.join(t.ordinary.code);
    expect(await t.decide(() => Date.now() + ahead)).toEqual({ outcome: "admitted", name: "newbox", trusted: true });
    await t.done();
  });

  it("signs nothing when the invite expires while the other requests are read", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["admin"]);
    const admin = await session(devices[0]!, mesh, relay, { name: "inviter" });
    const inv = await issueInvite(admin, { ttlMs: 60_000, auto: false, now: Date.now });
    const { t: _t, ...body } = createJoin(parseInvite(inv.code), "newbox", generateDeviceKeys(), b64u.encode(new Uint8Array(32).fill(4)));
    let at = Date.now();
    const list = PendingJoins.prototype.list;
    const read = vi.spyOn(PendingJoins.prototype, "list").mockImplementation(async function (this: PendingJoins, ...a) {
      const rows = await list.apply(this, a);
      at = inv.exp;
      return rows;
    });
    try {
      expect(await decideJoin(admin, body, async () => true, () => at)).toEqual({ outcome: "refused", reason: "the invite has expired" });
    } finally {
      read.mockRestore();
    }
    expect(admin.roster.devices.map((d) => d.name)).not.toContain("newbox");
  });

  it("checks every join request it acts on", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["admin", "taken"]);
    const admin = await session(devices[0]!, mesh, relay, { name: "inviter" });
    const now = Date.now;
    const inv = await issueInvite(admin, { ttlMs: 60_000, auto: true, now });
    const code = parseInvite(inv.code);
    const body = (name: string, keys = generateDeviceKeys()) => {
      // Built by hand, since createJoin itself refuses reserved names.
      const device = { id: deviceIdFromSignPub(keys.signPub), name, sign: b64u.encode(keys.signPub), box: b64u.encode(keys.boxPub) };
      const { t: _t, ...signed } = signObject("join", { t: "join" as const, mesh: code.mesh, invite: code.inviteId, device, nonce: b64u.encode(new Uint8Array(32).fill(4)) }, keys.signSec);
      return { ...signed, proof: joinProof(code.secret, device) };
    };
    // Not one of ours.
    const foreign = createInvite({ relay: RELAY, mesh, pin: rosterRef(admin.roster), now: now() });
    const { t: _t, ...foreignBody } = createJoin(parseInvite(foreign.code), "x", generateDeviceKeys(), b64u.encode(new Uint8Array(32).fill(4)));
    expect((await decideJoin(admin, foreignBody, async () => true, now)).outcome).toBe("ignored");
    expect((await decideJoin(admin, { ...body("ok"), proof: b64u.encode(new Uint8Array(32)) }, async () => true, now)).reason).toBe("join_bad_proof");
    expect((await decideJoin(admin, body("taken"), async () => true, now)).reason).toMatch(/is taken/);
    expect((await decideJoin(admin, body("recovery-9"), async () => true, now)).reason).toMatch(/reserved/);
    expect((await decideJoin(admin, body("again", keysOf(devices[1]!.device)), async () => true, now)).reason).toMatch(/already known/);
    expect(await decideJoin(admin, body("fresh"), async () => true, now)).toMatchObject({ outcome: "admitted" });
    expect((await decideJoin(admin, body("second"), async () => true, now)).reason).toMatch(/already used/);
    // An expired record loses its secret the first time it is read.
    const invites = new Invites(admin.mesh, FS, () => now() + 10 ** 9);
    const inv2 = await issueInvite(admin, { ttlMs: 60_000, auto: true, now });
    expect((await invites.get(inv2.inviteId))?.secret).toBeUndefined();
    expect(await invites.get("../bad")).toBeUndefined();
    // An invite expired by this device's own clock is refused even if the relay still forwards it.
    const inv3 = await issueInvite(admin, { ttlMs: 60_000, auto: true, now });
    const code3 = parseInvite(inv3.code);
    const keys = generateDeviceKeys();
    const { t: _t3, ...late } = createJoin(code3, "late", keys, b64u.encode(new Uint8Array(32).fill(4)));
    expect((await decideJoin(admin, late, async () => true, () => now() + 120_000)).reason).toMatch(/expired/);
    await invites.markUsed(ulid().slice(0, 22));
  });

  it("only admins invite, and the relay can refuse an invite", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["admin", "member"]);
    const member = await session(devices[1]!, mesh, relay, { name: "m" });
    await expect(issueInvite(member, { ttlMs: 60_000, auto: false, now: Date.now })).rejects.toThrow(/only an admin/);
    const admin = await session(devices[0]!, mesh, relay, { name: "a" });
    relay.toRelay = (text) => (text.startsWith('{"t":"invite.create"') ? text.replace(/"exp":\d+/, '"exp":1') : text);
    await expect(issueInvite(admin, { ttlMs: 60_000, auto: false, now: Date.now })).rejects.toThrow(/refused the invite/);
  });

  it("refuses a chain that does not start at the invite's pin, and a roster without this device", async () => {
    const joiner = await newDevice("j");
    const mesh = b64u.encode(new Uint8Array(16).fill(3));
    const inv = createInvite({ relay: RELAY, mesh, pin: { seq: 1, hash: b64u.encode(new Uint8Array(32)) }, now: Date.now() });
    const other = (await makeMesh(new RelayHarness(), ["x"])).devices[0]!;
    const roster = (await new MeshFiles(other.home.meshDir((await other.home.meshIds())[0]!), FS).loadRoster(1))!;
    const script = (answer: unknown): Dialer => async () => scripted((sent, push) => {
      if ((JSON.parse(sent) as { t: string }).t === "join") push(answer);
    });
    const go = (d: Dialer) => joinMesh({ home: joiner.home, device: joiner.device, code: inv.code, dialer: d, now: Date.now, showSas: () => undefined });
    await expect(go(script({ t: "joined", chain: [roster], more: false }))).rejects.toThrow(/does not start at the invite's pin/);
    await expect(go(script({ t: "error", code: "invite_used", message: "used", ref: "join" }))).rejects.toThrow(/join was refused: used/);
    const pinned = createInvite({ relay: RELAY, mesh: roster.mesh, pin: rosterRef(roster), now: Date.now() });
    await expect(joinMesh({ home: joiner.home, device: joiner.device, code: pinned.code, dialer: script({ t: "joined", chain: [roster], more: false }), now: Date.now, showSas: () => undefined })).rejects.toThrow(/not in the mesh's newest roster/);
    await expect(joinMesh({ home: joiner.home, device: joiner.device, code: "nope", dialer: script({}), now: Date.now, showSas: () => undefined })).rejects.toThrow(/invalid invite/);
  });

  it("walks a long chain after joining, authenticating with the newest verified roster", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["admin"]);
    const admin = await session(devices[0]!, mesh, relay, { name: "a" });
    const inv = await issueInvite(admin, { ttlMs: 60_000, auto: true, now: Date.now });
    // 70 more rosters after the invite's pin make the joined page say `more`.
    for (let i = 0; i < 70; i++) {
      const d = await newDevice(`d${i}`);
      await publishRoster(admin, (cur) => nextRoster(cur, { add: [makeDeviceRecord(d.device.name, keysOf(d.device), "member", Date.now())] }, { keys: keysOf(admin.device) }, Date.now()));
    }
    const joiner = await newDevice("late");
    admin.once("join", (body) => void decideJoin(admin, body, async () => true, Date.now));
    const joined = await joinMesh({ home: joiner.home, device: joiner.device, code: inv.code, dialer: relay.dialer, now: Date.now, showSas: () => undefined });
    expect(joined.roster.seq).toBe(admin.roster.seq);
    expect(joined.roster.devices.some((d) => d.id === joiner.device.id)).toBe(true);
  }, 60_000);
});

describe("roster changes", () => {
  it("revokes and promotes, under the signing lock, admins only", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["admin", "m1", "m2"]);
    const admin = await session(devices[0]!, mesh, relay, { name: "a" });
    await expect(revokeDevice(admin, "admin", Date.now)).rejects.toThrow(/cannot revoke itself/);
    await expect(revokeDevice(admin, "ghost", Date.now)).rejects.toThrow(/no device named/);
    const promoted = await promoteDevice(admin, "m1", Date.now);
    expect(promoted.devices.find((d) => d.name === "m1")!.role).toBe("admin");
    await expect(promoteDevice(admin, "m1", Date.now)).rejects.toThrow(/already an admin/);
    await expect(promoteDevice(admin, "ghost", Date.now)).rejects.toThrow(/no device named/);
    const revoked = await revokeDevice(admin, "m2", Date.now);
    expect(revoked.revoked).toContain(devices[2]!.device.id);
    const member = await session(devices[1]!, mesh, relay, { name: "m" });
    // Waited for, not slept on: the member walks to the newest roster after it connects.
    await until(() => member.roster.seq === revoked.seq);
  });

  it("reports a relay refusal of a roster and a roster that does not verify here", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["admin"]);
    const admin = await session(devices[0]!, mesh, relay, { name: "a" });
    await expect(publishRoster(admin, (cur) => ({ ...cur, seq: cur.seq + 1 }))).rejects.toThrow(/refused the roster/);
  });
});

/** A relay played by the test, one frame at a time. */
function scripted(onSend: (sent: string, push: (frame: unknown) => void, close: (code: number) => void) => void): WireSocket {
  let msg: (t: string) => void = () => undefined;
  let shut: (c: number, r: string) => void = () => undefined;
  const push = (f: unknown): void => void setImmediate(() => msg(JSON.stringify(f)));
  const close = (code: number): void => void setImmediate(() => setImmediate(() => shut(code, "")));
  setImmediate(() => push({ t: "hello", v: 1, nonce: b64u.encode(new Uint8Array(32).fill(2)), at: Date.now() }));
  return {
    send: (t) => onSend(t, push, close),
    close: () => setImmediate(() => shut(1000, "")),
    onMessage: (cb) => void (msg = cb),
    onClose: (cb) => void (shut = cb),
  };
}

describe("recovery", () => {
  async function meshWithCode() {
    const relay = new RelayHarness();
    const { mesh, devices, recoveryCode } = await makeMesh(relay, ["lost", "member"]);
    const files = new MeshFiles(devices[0]!.home.meshDir(mesh), FS);
    const chain: Roster[] = [];
    for (const seq of await rosterSeqs(files)) chain.push((await files.loadRoster(seq))!);
    return { mesh, chain, code: recoveryCode!, relay, devices };
  }

  /** The relay accepts the recovery identity here, to exercise the client side end to end. */
  function recoveryRelay(chain: Roster[], opts: { refuse?: string; publish?: "close" | "confirm" | "error" | "drop" | "silent"; after?: (published: Roster) => object } = {}) {
    let published: Roster | undefined;
    const dialer: Dialer = async () =>
      scripted((sent, push, close) => {
        const f = JSON.parse(sent) as { t: string; purpose?: string; from?: number; roster?: Roster };
        if (f.t === "auth" && f.purpose === "recover" && opts.refuse !== undefined) {
          push({ t: "error", code: "unauthorized", message: opts.refuse, ref: "auth" });
          close(4003);
        } else if (f.t === "auth" && f.purpose !== "recover" && opts.after !== undefined) push(opts.after(published!));
        else if (f.t === "auth") push({ t: "recover.ready", roster: chain.at(-1) });
        if (f.t === "roster.get") push({ t: "roster", chain: chain.slice(f.from! - 1, f.from! + 1), more: f.from! + 1 < chain.length });
        if (f.t === "roster.publish") {
          published = f.roster;
          const mode = opts.publish ?? "close";
          if (mode === "confirm") push({ t: "roster", chain: [f.roster], more: false });
          if (mode === "error") push({ t: "error", code: "roster_invalid", message: "no", ref: "roster.publish" });
          if (mode !== "silent") close(mode === "drop" ? 1006 : 4000);
        }
      });
    return { dialer, published: () => published };
  }

  it("verifies the chain from the code's genesis, asks the person, then adds this device and rotates the code", async () => {
    const { chain, code, mesh } = await meshWithCode();
    const fresh = await newDevice("phoenix");
    const fake = recoveryRelay(chain);
    let shown: { seq: number; revoked: unknown[] } | undefined;
    const done = await recoverMesh({ home: fresh.home, device: fresh.device, code, relay: RELAY, revoke: ["lost"], dialer: fake.dialer, now: Date.now, confirm: async (r) => ((shown = r), true) });
    expect(shown!.seq).toBe(chain.at(-1)!.seq);
    expect(shown!.revoked).toEqual([]);
    expect(done.mesh).toBe(mesh);
    const next = fake.published()!;
    expect(next.devices.find((d) => d.id === fresh.device.id)!.role).toBe("admin");
    expect(next.devices.some((d) => d.name === "recovery-2")).toBe(true);
    expect(next.devices.some((d) => d.name === "recovery")).toBe(false);
    expect(next.devices.some((d) => d.name === "lost")).toBe(false);
    expect(parseRecoveryCode(done.recoveryCode).genesis).toBe(hash(chain[0]));
    expect((await new MeshFiles(fresh.home.meshDir(mesh), FS).loadConfig()).pin.seq).toBe(next.seq);
    await expect(recoverMesh({ home: fresh.home, device: fresh.device, code, relay: RELAY, revoke: [], dialer: fake.dialer, now: Date.now, confirm: async () => true })).rejects.toThrow(/already in that mesh/);
  });

  it("stops when the person declines, the chain does not match, a name is unknown, or the relay refuses", async () => {
    const { chain, code } = await meshWithCode();
    const fresh = await newDevice("phoenix");
    const base = { home: fresh.home, device: fresh.device, code, relay: RELAY, revoke: [] as string[], now: Date.now };
    await expect(recoverMesh({ ...base, dialer: recoveryRelay(chain).dialer, confirm: async () => false })).rejects.toThrow(/cancelled/);
    const other = await meshWithCode();
    await expect(recoverMesh({ ...base, dialer: recoveryRelay(other.chain).dialer, confirm: async () => true })).rejects.toThrow(/does not match this recovery code/);
    await expect(recoverMesh({ ...base, revoke: ["ghost"], dialer: recoveryRelay(chain).dialer, confirm: async () => true })).rejects.toThrow(/no device named ghost/);
    await expect(recoverMesh({ ...base, dialer: recoveryRelay(chain, { refuse: "not_recovery" }).dialer, confirm: async () => true })).rejects.toThrow(/refused the recovery connection: not_recovery/);
    await expect(recoverMesh({ ...base, dialer: recoveryRelay(chain, { publish: "error" }).dialer, confirm: async () => true })).rejects.toThrow(/refused the recovery roster/);
    await expect(recoverMesh({ ...base, dialer: recoveryRelay(chain, { publish: "drop" }).dialer, answerMs: 50, confirm: async () => true })).rejects.toThrow(/closed the recovery connection \(1006\)/);
    await expect(recoverMesh({ ...base, answerMs: 50, dialer: recoveryRelay(chain, { publish: "silent" }).dialer, confirm: async () => true })).rejects.toThrow(/did not confirm/);
    await expect(recoverMesh({ ...base, revoke: ["recovery"], dialer: recoveryRelay(chain, { publish: "confirm" }).dialer, confirm: async () => true })).resolves.toBeDefined();
  });

  /** The relay stores the recovery roster, but its answer is lost and the connection drops; `later` says whether it can be dialled again. */
  function answerLost(relay: RelayHarness, later: "up" | "down" = "up"): Dialer {
    let dials = 0;
    relay.toClient = (text) => (dials === 1 && relay.sentByClients.at(-1)!.startsWith('{"t":"roster.publish"') ? undefined : text);
    return async (url, o) => {
      if (++dials > 1 && later === "down") throw new Error("connect ECONNREFUSED");
      const lost = dials === 1;
      const sock = await relay.dialer(url, o);
      return { ...sock, onClose: (cb) => sock.onClose((c, r) => cb(lost ? 1006 : c, r)) };
    };
  }

  it("asks the relay as this device when the connection is lost before the answer, and finishes when it stored the roster", async () => {
    const { code, relay, mesh, chain } = await meshWithCode();
    const fresh = await newDevice("phoenix");
    const done = await recoverMesh({ home: fresh.home, device: fresh.device, code, relay: RELAY, revoke: ["lost"], dialer: answerLost(relay), now: Date.now, confirm: async () => true });
    expect(done.roster.seq).toBe(chain.at(-1)!.seq + 1);
    const s = await openSession(fresh, mesh, relay, { name: "back" });
    open.push(s);
    expect(s.roster.devices.find((d) => d.id === fresh.device.id)!.role).toBe("admin");
    expect(s.roster.devices.map((d) => d.id)).toContain(deviceIdFromSignPub(parseRecoveryCode(done.recoveryCode).signPub));
  });

  it("gives the new code when it cannot learn whether the relay stored the roster, and that code finishes the recovery", async () => {
    const { code, relay, mesh } = await meshWithCode();
    const fresh = await newDevice("phoenix");
    const base = { home: fresh.home, device: fresh.device, relay: RELAY, revoke: [] as string[], now: Date.now, confirm: async () => true };
    const unclear = (await recoverMesh({ ...base, code, dialer: answerLost(relay, "down") }).catch((e: unknown) => e)) as RecoveryUnclear;
    expect(unclear).toBeInstanceOf(RecoveryUnclear);
    expect(unclear.message).toBe("the relay closed the recovery connection (1006)");
    expect(await fresh.home.meshIds()).toEqual([]);
    relay.toClient = undefined;
    // The old code is spent; the new one works, on the device the mesh lists already.
    await expect(recoverMesh({ ...base, code, dialer: relay.dialer })).rejects.toThrow(/refused the recovery connection/);
    const done = await recoverMesh({ ...base, code: unclear.recoveryCode, dialer: relay.dialer });
    expect(done.roster.devices.filter((d) => d.id === fresh.device.id)).toHaveLength(1);
    expect(await fresh.home.meshIds()).toEqual([mesh]);
  });

  it("refuses a code the newest roster has replaced, whatever the relay says", async () => {
    const { chain, code, mesh, relay, devices } = await meshWithCode();
    const { roster } = await rotateRecovery(await session(devices[0]!, mesh, relay, { name: "a" }), Date.now);
    const fresh = await newDevice("phoenix");
    await expect(recoverMesh({ home: fresh.home, device: fresh.device, code, relay: RELAY, revoke: [], dialer: recoveryRelay([...chain, roster]).dialer, now: Date.now, confirm: async () => true })).rejects.toMatchObject({ code: "recovery_not_admin" });
  });

  it("takes the recovery as done only when the relay accepts this device with that roster or a newer one", async () => {
    const { chain, code } = await meshWithCode();
    const go = async (after: (published: Roster) => object) => {
      const { home, device } = await newDevice("phoenix");
      return recoverMesh({ home, device, code, relay: RELAY, tls: "V".repeat(43), revoke: [], dialer: recoveryRelay(chain, { publish: "drop", after }).dialer, now: Date.now, answerMs: 1000, confirm: async () => true });
    };
    const ready = (roster: Roster) => ({ t: "ready", sid: ulid(), name: "recover", cursor: 0, roster, more: false, peers: [] });
    await expect(go(() => ({ t: "error", code: "unauthorized", message: "no", ref: "auth" }))).rejects.toBeInstanceOf(RecoveryUnclear);
    await expect(go(() => ready(chain.at(-1)!))).rejects.toBeInstanceOf(RecoveryUnclear);
    await expect(go((r) => ready(r))).resolves.toMatchObject({ roster: { seq: chain.length + 1 } });
    await expect(go((r) => ready({ ...r, seq: r.seq + 1 }))).resolves.toMatchObject({ roster: { seq: chain.length + 1 } });
  });

  it("makes a member that recovers an admin", async () => {
    const { code, relay, devices } = await meshWithCode();
    const { home } = await newDevice("elsewhere");
    const done = await recoverMesh({ home, device: devices[1]!.device, code, relay: RELAY, revoke: [], dialer: relay.dialer, now: Date.now, confirm: async () => true });
    expect(done.roster.devices.filter((d) => d.id === devices[1]!.device.id)).toMatchObject([{ name: "member", role: "admin" }]);
  });

  it("keeps the new code when the mesh cannot be saved here", async () => {
    const { mesh, code, relay } = await meshWithCode();
    const { device, home } = await newDevice("phoenix");
    const blocked = await recoverMesh({
      home, device, code, relay: RELAY, revoke: [], dialer: relay.dialer, now: Date.now,
      confirm: async () => {
        // The mesh's directory cannot be made once a file has its name.
        await fs.mkdir(join(home.meshDir(mesh), ".."), { recursive: true });
        await fs.writeFile(home.meshDir(mesh), "");
        return true;
      },
    }).catch((e: unknown) => e as RecoveryUnclear);
    expect(blocked).toBeInstanceOf(RecoveryUnclear);
    expect(blocked).toMatchObject({ code: "unsaved", message: expect.stringMatching(/^the relay has the recovery roster, but this device could not save the mesh: /), recoveryCode: expect.stringMatching(/^wimrec1_/) });
  });

  it("stops at a relay whose chain goes on without ever adding to it", async () => {
    const { chain, code } = await meshWithCode();
    const fresh = await newDevice("phoenix");
    let asked = 0;
    const dialer: Dialer = async () =>
      scripted((sent, push) => {
        const f = JSON.parse(sent) as { t: string };
        if (f.t === "auth") push({ t: "recover.ready", roster: { ...chain.at(-1)!, seq: 1_000_000 } });
        if (f.t === "roster.get" && ++asked < 50) push({ t: "roster", chain: [chain[0]], more: true });
      });
    await expect(recoverMesh({ home: fresh.home, device: fresh.device, code, relay: RELAY, revoke: [], dialer, now: Date.now, answerMs: 1000, confirm: async () => true })).rejects.toThrow(/its roster chain goes on, but serves no more of it/);
    expect(asked).toBe(2);
  });

  it("recovers through relay-core's recovery connection", async () => {
    const { code, relay, mesh, chain } = await meshWithCode();
    const fresh = await newDevice("phoenix");
    const done = await recoverMesh({ home: fresh.home, device: fresh.device, code, relay: RELAY, revoke: ["lost"], dialer: relay.dialer, now: Date.now, confirm: async () => true });
    expect(done.roster.seq).toBe(chain.at(-1)!.seq + 1);
    // The recovered device is an admin the relay now accepts: it can open a session and invite.
    const s = await openSession(fresh, mesh, relay, { name: "back" });
    open.push(s);
    expect(s.roster.devices.find((d) => d.id === fresh.device.id)!.role).toBe("admin");
    expect((await issueInvite(s, { ttlMs: 60_000, auto: true, now: Date.now })).code).toMatch(/^wim1_/);
    // The used code no longer works.
    const again = await newDevice("again");
    await expect(recoverMesh({ home: again.home, device: again.device, code, relay: RELAY, revoke: [], dialer: relay.dialer, now: Date.now, confirm: async () => true })).rejects.toThrow(/refused the recovery connection/);
  });
});
