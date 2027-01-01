// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { createGenesisRoster, generateDeviceKeys, hash, makeDeviceRecord, nextRoster, rosterRef, type Roster } from "@worldinmotion/protocol";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { fsOps } from "../src/fsx.ts";
import { addersOf, DEFAULT_BREAKER, MeshFiles, parseMeshConfig, RosterBook, VerifiedRosters, type MeshConfig } from "../src/mesh.ts";
import { FS, RELAY, scratch, rosterSeqs } from "./helpers.ts";

const T = 1_760_000_000_000;

function chain(n: number) {
  const admin = generateDeviceKeys();
  const rosters: Roster[] = [createGenesisRoster({ name: "admin", keys: admin, now: T })];
  for (let i = 2; i <= n; i++) {
    rosters.push(nextRoster(rosters.at(-1)!, { add: [makeDeviceRecord(`d${i}`, generateDeviceKeys(), "member", T)] }, { keys: admin }, T + i));
  }
  return { admin, rosters };
}

function config(r: Roster, extra: Partial<MeshConfig> = {}): MeshConfig {
  return { v: 1, mesh: r.mesh, relay: RELAY, device: r.devices[0]!.id, pin: rosterRef(r), policy: {}, breaker: DEFAULT_BREAKER, share_cards: true, ...extra };
}

async function files(): Promise<MeshFiles> {
  return new MeshFiles(await scratch("mesh"), FS);
}

describe("parseMeshConfig", () => {
  const { rosters } = chain(1);
  const good = config(rosters[0]!);
  it("accepts a good file and fills defaults", () => {
    const c = parseMeshConfig({ ...good, breaker: undefined, policy: { a: "deliver", b: "nonsense", c: "deliver-relayed" }, share_cards: "full", tls: "A".repeat(43) }, "p");
    expect(c.breaker).toEqual(DEFAULT_BREAKER);
    expect(c.policy).toEqual({ a: "deliver", c: "deliver-relayed" });
    expect(c.share_cards).toBe("full");
    expect(c.tls).toBe("A".repeat(43));
    expect(parseMeshConfig({ ...good, share_cards: false, policy: undefined }, "p").share_cards).toBe(false);
    expect(parseMeshConfig({ ...good, fork: { seq: 2, a: "x", b: "y", base: [], at: 1 } }, "p").fork?.seq).toBe(2);
    const b = parseMeshConfig({ ...good, breaker: { perPeerPerHour: 0, totalPerHour: 5, pingPong: false } }, "p").breaker;
    expect(b).toEqual({ perPeerPerHour: 20, totalPerHour: 5, pingPong: false, pingPongExchanges: 8, cooldownMinutes: 10 });
  });
  it("reads the breaker: absent is the new default, a written one is honoured as written", () => {
    // New meshes (and a file with no breaker at all): the limits of 0.1.8 and a 10-minute cool-down.
    expect(DEFAULT_BREAKER).toEqual({ perPeerPerHour: 120, totalPerHour: 300, pingPong: true, pingPongExchanges: 32, cooldownMinutes: 10 });
    expect(parseMeshConfig({ ...good, breaker: undefined }, "p").breaker).toEqual(DEFAULT_BREAKER);
    // The default every earlier version wrote stays in force as written, threshold included (it
    // had none written), and lower limits are never raised (#59 review, F2): only the cool-down is new.
    expect(parseMeshConfig({ ...good, breaker: { perPeerPerHour: 20, totalPerHour: 60, pingPong: true } }, "p").breaker).toEqual({
      perPeerPerHour: 20,
      totalPerHour: 60,
      pingPong: true,
      pingPongExchanges: 8,
      cooldownMinutes: 10,
    });
    expect(parseMeshConfig({ ...good, breaker: { perPeerPerHour: 2, totalPerHour: 60, pingPong: true } }, "p").breaker.perPeerPerHour).toBe(2);
    // A hand-tuned one, as the person wrote it (the #59 workaround among them).
    expect(parseMeshConfig({ ...good, breaker: { perPeerPerHour: 120, totalPerHour: 300, pingPong: false } }, "p").breaker).toEqual({
      perPeerPerHour: 120,
      totalPerHour: 300,
      pingPong: false,
      pingPongExchanges: 8,
      cooldownMinutes: 10,
    });
    expect(parseMeshConfig({ ...good, breaker: { perPeerPerHour: 50, totalPerHour: 90, pingPong: true, pingPongExchanges: 16, cooldownMinutes: 5 } }, "p").breaker).toEqual({
      perPeerPerHour: 50,
      totalPerHour: 90,
      pingPong: true,
      pingPongExchanges: 16,
      cooldownMinutes: 5,
    });
    // A cool-down is at most an hour.
    expect(parseMeshConfig({ ...good, breaker: { cooldownMinutes: 90 } }, "p").breaker.cooldownMinutes).toBe(60);
    // Anything in a written breaker that is missing or not a positive whole number reads as the
    // value files were written with before 0.1.8, never as the higher new default.
    for (const bad of [0, -1, 1.5, "32", Number.MAX_SAFE_INTEGER + 1, null]) {
      expect(parseMeshConfig({ ...good, breaker: { perPeerPerHour: bad, totalPerHour: bad, pingPong: true, pingPongExchanges: bad, cooldownMinutes: bad } }, "p").breaker).toEqual({
        perPeerPerHour: 20,
        totalPerHour: 60,
        pingPong: true,
        pingPongExchanges: 8,
        cooldownMinutes: 10,
      });
    }
    for (const written of [{}, null, "fast", 7]) {
      expect(parseMeshConfig({ ...good, breaker: written }, "p").breaker).toEqual({ perPeerPerHour: 20, totalPerHour: 60, pingPong: true, pingPongExchanges: 8, cooldownMinutes: 10 });
    }
  });
  it("ignores old and unknown breaker keys, never refuses them, and never raises a written limit", () => {
    // A 0.1.9 draft wrote a `trusted` block (its tier for the devices the person trusts, the only
    // ones the breaker counts). It loads; where it is stricter, it is honoured.
    const draft = { perPeerPerHour: 120, totalPerHour: 300, pingPong: true, pingPongExchanges: 32, trusted: { perPeerPerHour: 5, totalPerHour: 400, pingPong: false, pingPongExchanges: 4, cooldownMinutes: 3 } };
    expect(parseMeshConfig({ ...good, breaker: draft }, "p").breaker).toEqual({ perPeerPerHour: 5, totalPerHour: 300, pingPong: true, pingPongExchanges: 4, cooldownMinutes: 3 });
    // A lowered top-level limit stays lowered whatever `trusted` says.
    expect(parseMeshConfig({ ...good, breaker: { perPeerPerHour: 2, totalPerHour: 60, trusted: { perPeerPerHour: 120, totalPerHour: 300 } } }, "p").breaker).toMatchObject({ perPeerPerHour: 2, totalPerHour: 60 });
    // A top-level cool-down wins over one in `trusted`.
    expect(parseMeshConfig({ ...good, breaker: { cooldownMinutes: 7, trusted: { cooldownMinutes: 3 } } }, "p").breaker.cooldownMinutes).toBe(7);
    // A `trusted` that is not an object, or holds nothing usable, changes nothing.
    for (const trusted of ["fast", 7, null, [], { perPeerPerHour: -1, totalPerHour: "5", pingPongExchanges: 1.5, cooldownMinutes: 0 }]) {
      expect(parseMeshConfig({ ...good, breaker: { perPeerPerHour: 20, totalPerHour: 60, pingPong: true, pingPongExchanges: 8, trusted } }, "p").breaker).toEqual({
        perPeerPerHour: 20,
        totalPerHour: 60,
        pingPong: true,
        pingPongExchanges: 8,
        cooldownMinutes: 10,
      });
    }
    // Keys it does not know (a typo, a later version's) are ignored.
    expect(parseMeshConfig({ ...good, breaker: { perPeerPerHour: 3, perPeerPerMinute: 1, autoRelease: false, tiers: { a: 1 } } }, "p").breaker).toEqual({
      perPeerPerHour: 3,
      totalPerHour: 60,
      pingPong: true,
      pingPongExchanges: 8,
      cooldownMinutes: 10,
    });
  });
  it("refuses broken files", () => {
    expect(() => parseMeshConfig(null, "p")).toThrow(/not a mesh file/);
    expect(() => parseMeshConfig({ ...good, v: 2 }, "p")).toThrow(/not a mesh file/);
    expect(() => parseMeshConfig({ ...good, mesh: 1 }, "p")).toThrow(/mesh or device/);
    expect(() => parseMeshConfig({ ...good, relay: "ws://example.com" }, "p")).toThrow(/relay/);
    expect(() => parseMeshConfig({ ...good, pin: undefined }, "p")).toThrow(/pin/);
    expect(() => parseMeshConfig({ ...good, tls: "short" }, "p")).toThrow(/tls/);
  });
});

describe("MeshFiles", () => {
  it("stores rosters and config, and reports missing ones", async () => {
    const f = await files();
    await expect(f.loadConfig()).rejects.toThrow(/does not exist/);
    const { rosters } = chain(2);
    await f.createConfig(config(rosters[1]!), rosters);
    expect(await rosterSeqs(f)).toEqual([1, 2]);
    expect(await f.loadRoster(3)).toBeUndefined();
    await fs.writeFile(join(f.rostersDir, "3.json"), "{}");
    await expect(f.loadRoster(3)).rejects.toThrow(/not a roster/);
    const c = await f.updateConfig((x) => ({ ...x, policy: { z: "refuse" } }));
    expect(c.policy).toEqual({ z: "refuse" });
    for (const p of [f.invitesDir, f.seenPath, f.seqPath, f.leaseNamesPath, f.keysDir, f.rosterLock]) expect(p.startsWith(f.dir)).toBe(true);
  });
});

describe("RosterBook", () => {
  it("opens at the pin and refuses a pin that does not match", async () => {
    const f = await files();
    const { rosters } = chain(2);
    await f.createConfig(config(rosters[0]!), rosters.slice(0, 1));
    const book = await RosterBook.open(f);
    expect(book.current.seq).toBe(1);
    expect(book.ref.hash).toBe(hash(rosters[0]));
    expect(book.fork).toBeUndefined();
    await f.updateConfig((c) => ({ ...c, pin: { seq: 1, hash: "x" } }));
    await expect(RosterBook.open(f)).rejects.toThrow(/does not match/);
    await f.updateConfig((c) => ({ ...c, pin: { seq: 5, hash: "x" } }));
    await expect(RosterBook.open(f)).rejects.toThrow(/missing/);
  });

  it("walks forward, ignores what it has, refuses gaps, bad successors and mismatches", async () => {
    const f = await files();
    const { rosters, admin } = chain(4);
    await f.createConfig(config(rosters[0]!), rosters.slice(0, 1));
    const book = await RosterBook.open(f);
    expect(await book.accept([rosters[2]!])).toEqual({ ok: false, reason: "gap" });
    expect(await book.accept(rosters.slice(0, 2))).toEqual({ ok: true, advanced: true });
    expect((await f.loadConfig()).pin.seq).toBe(2);
    expect(await book.accept(rosters.slice(0, 2))).toEqual({ ok: true, advanced: false });
    const other = chain(1).rosters[0]!;
    expect(await book.accept([{ ...rosters[2]!, sig: other.sig }])).toMatchObject({ ok: false, reason: "roster_bad_signature" });
    // A different roster 1 that is not valid proves nothing.
    expect(await book.accept([{ ...rosters[0]!, at: 5 }])).toEqual({ ok: false, reason: "roster_mismatch" });
    // An older entry this device never stored is skipped.
    await fs.rm(join(f.rostersDir, "1.json"));
    expect(await book.accept([rosters[0]!, rosters[1]!, rosters[2]!])).toEqual({ ok: true, advanced: true });
    // The pin in mesh.json never moves back.
    await f.updateConfig((c) => ({ ...c, pin: rosterRef(rosters[3]!) }));
    await f.saveRoster(rosters[3]!);
    await book.accept([rosters[2]!]);
    expect((await f.loadConfig()).pin.seq).toBe(4);
    void admin;
  });

  it("catches up from rosters other processes pinned", async () => {
    const f = await files();
    const { rosters } = chain(3);
    await f.createConfig(config(rosters[0]!), rosters.slice(0, 1));
    const book = await RosterBook.open(f);
    await book.reload();
    expect(book.current.seq).toBe(1);
    await f.saveRoster(rosters[1]!);
    await f.updateConfig((c) => ({ ...c, pin: rosterRef(rosters[2]!) }));
    await book.reload();
    expect(book.current.seq).toBe(2);
    await f.saveRoster(rosters[2]!);
    await book.reload();
    expect(book.current.seq).toBe(3);
  });

  it("detects a fork, records evidence, and accepts nothing more", async () => {
    const f = await files();
    const { rosters, admin } = chain(2);
    await f.createConfig(config(rosters[1]!), rosters);
    const book = await RosterBook.open(f);
    const rival = nextRoster(rosters[0]!, { add: [makeDeviceRecord("rival", generateDeviceKeys(), "member", T)] }, { keys: admin }, T + 9);
    const result = await book.accept([rival]);
    expect(result).toMatchObject({ ok: false, reason: "forked" });
    expect(book.fork?.seq).toBe(2);
    expect(book.fork?.base).toEqual([rosters[0]!.devices[0]!.id]);
    expect((await f.loadConfig()).fork?.seq).toBe(2);
    expect(await fs.readFile(join(f.rostersDir, "fork-2.json"), "utf8")).toContain("rival");
    expect(await book.accept([rosters[1]!])).toEqual({ ok: false, reason: "forked" });
    await book.reload();
    expect(book.fork?.seq).toBe(2);
  });

  it("detects a fork at genesis and in an older stored roster", async () => {
    const f = await files();
    const { rosters, admin } = chain(3);
    await f.createConfig(config(rosters[2]!), rosters);
    const book = await RosterBook.open(f);
    const rival = nextRoster(rosters[0]!, { add: [makeDeviceRecord("rival", generateDeviceKeys(), "member", T)] }, { keys: admin }, T + 9);
    expect(await book.accept([rival])).toMatchObject({ ok: false, reason: "forked" });

    const g = await files();
    await g.createConfig(config(rosters[0]!), rosters.slice(0, 1));
    const gbook = await RosterBook.open(g);
    const otherGenesis = createGenesisRoster({ name: "admin", keys: admin, now: T + 1, meshId: rosters[0]!.mesh });
    expect(await gbook.accept([otherGenesis])).toMatchObject({ ok: false, reason: "forked" });
  });

  it("never moves its head back when a slower accept of an older roster finishes last (#114)", async () => {
    const f = await files();
    const { rosters, admin } = chain(3);
    await f.createConfig(config(rosters[0]!), rosters.slice(0, 1));
    const book = await RosterBook.open(f);
    // Writes stay in memory, so everything but the stalled one settles within one turn; the first
    // write of roster 2 (a relay push, say) stalls until released.
    let pin = rosterRef(rosters[0]!);
    f.updateConfig = async (change) => {
      const next = change({ ...config(rosters[0]!), pin });
      pin = next.pin;
      return next;
    };
    let release!: () => void;
    const stalled = new Promise<void>((r) => (release = r));
    let first = true;
    f.saveRoster = async () => {
      if (!first) return;
      first = false;
      await stalled;
    };
    const slow = book.accept([rosters[1]!]);
    // Meanwhile the same roster and its successor arrive another way (the publisher's own accept).
    const fast = book.accept([rosters[1]!]).then(() => book.accept([rosters[2]!]));
    await new Promise((r) => setImmediate(r));
    release();
    expect(await slow).toEqual({ ok: true, advanced: true });
    expect(await fast).toEqual({ ok: true, advanced: true });
    expect(book.current.seq).toBe(3);
    expect(pin.seq).toBe(3);
    // A roster made from that head is the next one, never a gap.
    const next = nextRoster(book.current, { add: [makeDeviceRecord("d4", generateDeviceKeys(), "member", T)] }, { keys: admin }, T + 9);
    expect(await book.accept([next])).toEqual({ ok: true, advanced: true });
  });

  it("proves a fork, and keeps the roster stored first, when another session of this device took a different one", async () => {
    const f = await files();
    const { rosters, admin } = chain(2);
    await f.createConfig(config(rosters[0]!), rosters.slice(0, 1));
    const [one, two] = [await RosterBook.open(f), await RosterBook.open(f)];
    const rival = nextRoster(rosters[0]!, { add: [makeDeviceRecord("rival", generateDeviceKeys(), "member", T)] }, { keys: admin }, T + 9);
    // At once: whichever comes second finds the other's roster.
    const results = await Promise.all([one.accept([rosters[1]!]), two.accept([rival])]);
    expect(results.map((r) => r.ok).sort()).toEqual([false, true]);
    expect(results.find((r) => !r.ok)).toMatchObject({ reason: "forked", fork: { a: { seq: 2 }, b: { seq: 2 } } });
    const again = await RosterBook.open(f);
    expect(again.current).toEqual(results[0]!.ok ? rosters[1] : rival);
    expect(again.fork?.seq).toBe(2);
  });

  it("replaces a stored next roster that does not read or does not follow, which no session took", async () => {
    for (const left of ["{", undefined]) {
      const f = await files();
      const { rosters } = chain(2);
      await f.createConfig(config(rosters[0]!), rosters.slice(0, 1));
      if (left === undefined) await f.saveRoster({ ...rosters[1]!, at: 5 });
      else await fs.writeFile(join(f.rostersDir, "2.json"), left);
      expect(await (await RosterBook.open(f)).accept([rosters[1]!])).toEqual({ ok: true, advanced: true });
      expect(await f.loadRoster(2)).toEqual(rosters[1]);
    }
  });

  it("writes nothing over a stored roster it could not read just now, and finds the fork once it can", async () => {
    for (const code of ["EIO", "EACCES", "EBUSY"]) {
      const f = await files();
      const { rosters, admin } = chain(2);
      await f.createConfig(config(rosters[0]!), rosters.slice(0, 1));
      const book = await RosterBook.open(f);
      const path = join(f.rostersDir, "2.json");
      await f.saveRoster(rosters[1]!);
      const before = await fs.readFile(path);
      const rival = nextRoster(rosters[0]!, { add: [makeDeviceRecord("rival", generateDeviceKeys(), "member", T)] }, { keys: admin }, T + 9);
      const readFile = fsOps.readFile;
      let failed = 0;
      fsOps.readFile = async (p) => {
        if (p !== path || failed > 0) return readFile(p);
        failed++;
        throw Object.assign(new Error(`${code}: read`), { code });
      };
      try {
        await expect(book.accept([rival]), code).rejects.toThrow(code);
        expect(failed, code).toBe(1);
        expect(await fs.readFile(path), code).toEqual(before);
        expect(book.current, code).toEqual(rosters[0]);
        expect(await book.accept([rival]), code).toMatchObject({ ok: false, reason: "forked" });
        expect(await fs.readFile(path), code).toEqual(before);
      } finally {
        fsOps.readFile = readFile;
      }
    }
  });

  it("cannot prove a fork without the predecessor", async () => {
    const f = await files();
    const { rosters, admin } = chain(2);
    await f.createConfig(config(rosters[1]!), rosters.slice(1));
    const book = await RosterBook.open(f);
    const rival = nextRoster(rosters[0]!, { add: [makeDeviceRecord("rival", generateDeviceKeys(), "member", T)] }, { keys: admin }, T + 9);
    expect(await book.accept([rival])).toEqual({ ok: false, reason: "roster_mismatch" });
  });
});

describe("VerifiedRosters", () => {
  const ME = "S".repeat(22);
  const kept = async (rosters: Roster[], pin = rosters.at(-1)!) => {
    const f = await files();
    await f.createConfig(config(pin), rosters);
    return f;
  };

  it("checks every roster kept against the one before it, from the mesh's own or the invite's on", async () => {
    const { rosters } = chain(4);
    const mesh = rosters[0]!.mesh;
    const f = await kept(rosters.slice(0, 3));
    const v = new VerifiedRosters(() => f, ME);
    expect(await v.current(mesh)).toEqual(rosters[2]);
    // It goes on from what it verified: the older ones are not needed again.
    await fs.rm(join(f.rostersDir, "1.json"));
    await f.saveRoster(rosters[3]!);
    await f.updateConfig((c) => ({ ...c, pin: rosterRef(rosters[3]!) }));
    expect(await v.current(mesh)).toEqual(rosters[3]);
    // Never back to an older one, and never another mesh's.
    await f.updateConfig((c) => ({ ...c, pin: rosterRef(rosters[2]!) }));
    await expect(v.current(mesh)).rejects.toThrow("mesh.json names roster 3, which is not the newest one verified here");
    await expect(new VerifiedRosters(() => f, ME).current("another")).rejects.toThrow("which is not the newest one verified here");
    // A device that joined keeps them from its invite's on, which it is not in yet.
    const joined = await kept(rosters.slice(1));
    expect(await new VerifiedRosters(() => joined, rosters[2]!.devices.at(-1)!.id).current(mesh)).toEqual(rosters[3]);
  });

  it("refuses a roster nobody of the mesh signed, a missing one, and a first one that hides where it came from", async () => {
    const { rosters } = chain(3);
    const mesh = rosters[0]!.mesh;
    const swapped = (r: Roster): Roster => ({ ...r, devices: r.devices.map((d) => ({ ...d, name: d.name === "d2" ? "d3" : d.name === "d3" ? "d2" : d.name })) });
    const forged = swapped(rosters[2]!);
    const me = rosters[1]!.devices.at(-1)!.id;
    const why = async (f: MeshFiles, id = me) => new VerifiedRosters(() => f, id).current(mesh).then(() => "taken", (e: Error) => e.message);
    expect(await why(await kept([rosters[0]!, rosters[1]!, forged]))).toBe("roster 3: roster_bad_signature");
    // Taking away what would show it proves nothing better: a first roster this device is in is no invite's.
    expect(await why(await kept([forged]))).toBe("roster 3: genesis_not_first");
    expect(await why(await kept([swapped(rosters[1]!)]))).toBe("roster 2: genesis_not_first");
    expect(await why(await kept([{ ...rosters[0]!, at: 1 }]))).toBe("roster 1: roster_bad_signature");
    expect(await why(await kept([rosters[0]!, rosters[1]!], rosters[2]!))).toBe("roster 3 is missing");
  });

  it("takes no gap in the rosters it keeps, which no change made while the device was offline leaves", async () => {
    const { rosters } = chain(7);
    const mesh = rosters[0]!.mesh;
    const joined = rosters[2]!.devices.at(-1)!.id;
    const newest = async (f: MeshFiles) => new VerifiedRosters(() => f, joined).current(mesh).then((r) => r.seq, (e: Error) => e.message);
    const f = await kept(rosters.slice(1, 3));
    expect(await newest(f)).toBe(3);
    // Offline through four changes: the relay's page brings each of them, and all are kept.
    const book = await RosterBook.open(f);
    expect(await book.accept(rosters.slice(2))).toEqual({ ok: true, advanced: true });
    expect(await newest(f)).toBe(7);
    // One taken out leaves older ones beside a first that proves nothing.
    await fs.rm(join(f.rostersDir, "4.json"));
    expect(await newest(f)).toBe("roster 4 is missing");
    expect(await newest(await kept([rosters[0]!, rosters[2]!]))).toBe("roster 2 is missing");
    // A join that was cut short left some and no mesh.json: joining again starts clean, and anything else beside them is no roster.
    const again = await files();
    await again.saveRoster(rosters[0]!);
    await again.createConfig(config(rosters[3]!), rosters.slice(1, 4));
    await fs.writeFile(join(again.rostersDir, "fork-1.json"), "{}");
    expect(await newest(again)).toBe(4);
    // The rosters of a mesh this device is in are left alone.
    await again.createConfig(config(rosters[3]!), [rosters[3]!]);
    expect(await newest(again)).toBe(4);
  });

  it("takes only a roster that follows from the one a choice was made with", async () => {
    const { rosters } = chain(4);
    const mesh = rosters[0]!.mesh;
    const f = await kept(rosters);
    const v = new VerifiedRosters(() => f, ME);
    for (const r of rosters) expect(await v.current(mesh, rosterRef(r))).toEqual(rosters[3]);
    for (const since of [{ seq: 2, hash: hash(rosters[2]!) }, { seq: 9, hash: hash(rosters[3]!) }]) {
      await expect(v.current(mesh, since)).rejects.toThrow(`it does not follow from roster ${since.seq}, with which you made your choice`);
    }
    // Older ones put back from before the choice, seen by a new signer.
    const back = await kept(rosters.slice(0, 2));
    await expect(new VerifiedRosters(() => back, ME).current(mesh, rosterRef(rosters[2]!))).rejects.toThrow("it does not follow from roster 3");
  });

  it("learns nothing from rosters it then refuses", async () => {
    const { rosters } = chain(4);
    const mesh = rosters[0]!.mesh;
    const f = await kept(rosters.slice(0, 2));
    const v = new VerifiedRosters(() => f, ME);
    expect(await v.current(mesh)).toEqual(rosters[1]);
    // Both are signed, and mesh.json names another roster than the last of them.
    await f.saveRoster(rosters[2]!);
    await f.updateConfig((c) => ({ ...c, pin: { seq: 3, hash: hash(rosters[3]!) } }));
    await expect(v.current(mesh)).rejects.toThrow("mesh.json names roster 3");
    await f.updateConfig((c) => ({ ...c, pin: rosterRef(rosters[1]!) }));
    await expect(v.current(mesh, rosterRef(rosters[2]!))).rejects.toThrow("it does not follow from roster 3");
  });

  it("takes one look at a mesh at a time, so a slower one never takes it back, and one that fails holds up none", async () => {
    const { rosters } = chain(4);
    const mesh = rosters[0]!.mesh;
    const f = await kept(rosters.slice(0, 2));
    // `looks` counts those that began; the first is held up in its first read of a roster.
    let looks = 0;
    let entered!: () => void;
    let release!: () => void;
    const inside = new Promise<void>((r) => (entered = r));
    const held = new Promise<void>((r) => (release = r));
    const load = f.loadRoster.bind(f);
    f.loadRoster = async (seq) => (entered(), await held, load(seq));
    const v = new VerifiedRosters(() => (looks++, f), ME);
    const first = v.current(mesh);
    await inside;
    // It read roster 2 as the newest; the second would find two more.
    for (const r of rosters.slice(2)) await f.saveRoster(r);
    await f.updateConfig((c) => ({ ...c, pin: rosterRef(rosters[3]!) }));
    const second = v.current(mesh);
    // Past every callback that is due: a look that did not wait for the first would have begun.
    await new Promise((r) => setImmediate(r));
    expect(looks).toBe(1);
    release();
    expect([(await first).seq, (await second).seq]).toEqual([2, 4]);
    // Not back to the one the slower look found.
    await f.updateConfig((c) => ({ ...c, pin: rosterRef(rosters[1]!) }));
    const [failed, again] = [v.current(mesh), v.current(mesh)];
    await expect(failed).rejects.toThrow("mesh.json names roster 2, which is not the newest one verified here");
    await expect(again).rejects.toThrow("mesh.json names roster 2");
    await f.updateConfig((c) => ({ ...c, pin: rosterRef(rosters[3]!) }));
    expect(await v.current(mesh)).toEqual(rosters[3]);
  });
});

describe("addersOf", () => {
  /** admin adds d2 and d3, promotes d2, which adds d5; d3 is revoked by then. */
  function mixed() {
    const { admin, rosters } = chain(3);
    const d2 = generateDeviceKeys();
    const r2 = nextRoster(rosters[0]!, { add: [makeDeviceRecord("d2", d2, "member", T)] }, { keys: admin }, T + 2);
    const r3 = nextRoster(r2, { add: [makeDeviceRecord("d3", generateDeviceKeys(), "member", T)] }, { keys: admin }, T + 3);
    const id2 = r2.devices[1]!.id;
    const id3 = r3.devices[2]!.id;
    const r4 = nextRoster(r3, { promote: [id2], revoke: [id3] }, { keys: admin }, T + 4);
    const r5 = nextRoster(r4, { add: [makeDeviceRecord("d5", generateDeviceKeys(), "member", T)] }, { keys: d2 }, T + 5);
    return { all: [rosters[0]!, r2, r3, r4, r5], id2, id5: r5.devices.at(-1)!.id, adminId: rosters[0]!.devices[0]!.id };
  }

  it("names the signer of the roster that added each device, never one for the genesis's", async () => {
    const { all, id2, id5, adminId } = mixed();
    const f = await files();
    for (const r of all) await f.saveRoster(r);
    const map = await addersOf(f, all.at(-1)!);
    expect(map.get(id2)).toEqual({ id: adminId, name: "admin" });
    expect(map.get(id5)).toEqual({ id: id2, name: "d2" });
    expect(map.has(adminId)).toBe(false);
    expect(await addersOf(f, all[0]!)).toEqual(new Map());
  });

  it("stops at a roster that is missing, unreadable, or not the one the next follows", async () => {
    const { all, id2, id5 } = mixed();
    const head = all.at(-1)!;
    const save = async (skip: (seq: number) => Roster | "missing" | "junk" | undefined) => {
      const f = await files();
      for (const r of all) {
        const instead = skip(r.seq);
        if (instead === "missing") continue;
        if (instead === "junk") await fs.mkdir(f.rostersDir, { recursive: true }).then(() => fs.writeFile(join(f.rostersDir, `${r.seq}.json`), "{}"));
        else await f.saveRoster(instead ?? r);
      }
      return addersOf(f, head);
    };
    // Only the chain from the pin on: d2 was added before it, d5 after.
    const missing = await save((seq) => (seq < 4 ? "missing" : undefined));
    expect([missing.has(id2), missing.get(id5)?.name]).toEqual([false, "d2"]);
    expect((await save((seq) => (seq === 4 ? "junk" : undefined))).size).toBe(0);
    // Another roster at seq 4 (not the one seq 5 follows, by its hash): the walk ends there.
    expect((await save((seq) => (seq === 4 ? { ...all[3]!, at: T + 99 } : undefined))).size).toBe(0);
  });
});
