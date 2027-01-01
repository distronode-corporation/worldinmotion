// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { promises as fs } from "node:fs";
import { basename, dirname, join } from "node:path";
import { ulid, ulidTime } from "@worldinmotion/protocol";
import { describe, expect, it } from "vitest";
import { Breaker, clock, pauseNotice, pauseNoticeForAgent, releasedNotice, type Pause } from "../src/breaker.ts";
import { CARD_LIMITS, cardFor, cardLabel, readBranch, sameCard } from "../src/cards.ts";
import { credentialDirsFrom, mimeFor, safeFileName, saveReceived, secretsInFile, unsendable, wireFileName } from "../src/files.ts";
import { frameEntry, History, renderForAgent, renderForPerson, type HistoryEntry } from "../src/history.ts";
import { DEFAULT_BREAKER, type MeshConfig } from "../src/mesh.ts";
import { CommandNotifier, loadNotifier, quiet } from "../src/notify.ts";
import { NOTICE_HEAD, noticeText, peerLine, policyFor, policyLevel } from "../src/render.ts";
import { POSIX, scratch, unframed } from "./helpers.ts";

const DEV = "A".repeat(22);
/** The breaker every mesh.json written before 0.1.8 holds, read back. */
const BEFORE_018 = { perPeerPerHour: 20, totalPerHour: 60, pingPong: true, pingPongExchanges: 8 };

describe("Breaker", () => {
  it("pauses a peer past its hourly limit and resumes after the hour or on request", () => {
    let now = 0;
    const limits = { perPeerPerHour: 3, totalPerHour: 100, pingPong: false, pingPongExchanges: 8 };
    const b = new Breaker(() => limits, () => now);
    for (let i = 0; i < 3; i++) expect(b.admit("dev1", 500)).toEqual({ ok: true });
    const tripped = b.admit("dev1", 500);
    expect(tripped).toEqual({
      ok: false,
      reason: "peer",
      newly: true,
      pause: { peer: "dev1", rule: "peer", count: 4, limit: 3, minutes: 60, at: 0, until: 3_600_000, auto: false },
    });
    expect(b.admit("dev1", 500)).toMatchObject({ ok: false, reason: "paused", newly: false, pause: { rule: "peer" } });
    expect(b.pauses()).toHaveLength(1);
    // A pause without a cool-down is never released by the client: it only lapses.
    now = 3_600_000;
    expect(b.takeDue()).toEqual([]);
    expect(b.pauses()).toEqual([]);
    now += 1;
    expect(b.admit("dev1", 500)).toEqual({ ok: true });
    for (let i = 0; i < 2; i++) b.admit("dev1", 500);
    expect(b.admit("dev1", 500).ok).toBe(false);
    b.resume("dev1");
    expect(b.admit("dev1", 500)).toEqual({ ok: true });
  });

  it("pauses everyone past the total", () => {
    const b = new Breaker(() => ({ perPeerPerHour: 100, totalPerHour: 2, pingPong: false, pingPongExchanges: 8 }), () => 0);
    b.admit("a", 1);
    b.admit("b", 1);
    expect(b.admit("c", 1)).toMatchObject({ ok: false, reason: "total", pause: { count: 3, limit: 2 } });
  });

  it("pauses a fast ping-pong of short messages, not long or one-way ones", () => {
    let now = 0;
    const b = new Breaker(() => BEFORE_018, () => now);
    for (let i = 0; i < 5; i++) {
      now += 1000;
      expect(b.admit("p", 10).ok).toBe(true);
      b.noteSent("p", 10);
    }
    now += 1000;
    expect(b.admit("p", 10)).toMatchObject({ ok: false, reason: "pingpong", newly: true, pause: { count: 10, limit: 8, minutes: 10 } });
    const c = new Breaker(() => BEFORE_018, () => now);
    for (let i = 0; i < 6; i++) {
      now += 1000;
      expect(c.admit("q", 500).ok).toBe(true);
      c.noteSent("q", 10);
    }
    for (let i = 0; i < 6; i++) expect(c.admit("r", 10).ok).toBe(true);
  });

  it("counts ping-pong exchanges against the configured threshold", () => {
    let now = 0;
    // The default for new meshes, 32: 17 incoming short messages answered in turn make 32
    // alternating exchanges and pass; the 18th makes 34 and trips it.
    const b = new Breaker(() => DEFAULT_BREAKER, () => now);
    for (let i = 0; i < 16; i++) {
      now += 1000;
      expect(b.admit("p", 10, true).ok).toBe(true);
      b.noteSent("p", 10);
    }
    now += 1000;
    expect(b.admit("p", 10, true).ok).toBe(true);
    b.noteSent("p", 10);
    now += 1000;
    expect(b.admit("p", 10, true)).toMatchObject({ ok: false, reason: "pingpong", newly: true, pause: { count: 34, limit: 32, auto: true } });
    // A breaker that turns ping-pong off never trips on it, whatever the threshold.
    const off = new Breaker(() => ({ ...DEFAULT_BREAKER, pingPong: false, pingPongExchanges: 1 }), () => now);
    for (let i = 0; i < 40; i++) {
      now += 1000;
      expect(off.admit("q", 10, true).ok).toBe(true);
      off.noteSent("q", 10);
    }
  });

  it("gives a trusted peer a cool-down the client ends, once an hour", () => {
    let now = 0;
    const limits = { perPeerPerHour: 3, totalPerHour: 100, pingPong: false, pingPongExchanges: 8, cooldownMinutes: 5 };
    const b = new Breaker(() => limits, () => now);
    for (let i = 0; i < 3; i++) expect(b.admit("own", 10, true)).toEqual({ ok: true });
    const first = b.admit("own", 10, true);
    expect(first).toMatchObject({ ok: false, reason: "peer", pause: { count: 4, limit: 3, until: 5 * 60_000, auto: true } });
    now = 5 * 60_000 - 1;
    expect(b.takeDue()).toEqual([]);
    now = 5 * 60_000;
    // Ended but not taken yet: it still holds what comes, which its release then decides on.
    expect(b.admit("own", 10, true)).toMatchObject({ ok: false, reason: "paused", newly: false });
    expect(b.kept()).toHaveLength(1);
    // Due once: taking it lifts the pause, so a second caller gets nothing. Its 3 deliveries of the
    // hour stay counted, toward the total too: a release may deliver the per-peer limit (3), and no
    // more than is left under the total (97 here).
    expect(b.takeDue()).toEqual([(first as { pause: unknown }).pause]);
    expect(b.takeDue()).toEqual([]);
    expect(b.pauses()).toEqual([]);
    expect(b.releases()).toEqual({ own: 5 * 60_000 });
    expect(b.counts()).toEqual({ own: [0, 0, 0] });
    expect(b.allowance()).toBe(3);
    // What the release delivers counts too, so the next message trips again: a second trip within
    // the hour of that release, which waits the hour for the person.
    b.count("own", 2);
    expect(b.counts()).toEqual({ own: [0, 0, 0, 5 * 60_000, 5 * 60_000] });
    expect(b.admit("own", 10, true)).toMatchObject({ ok: false, pause: { auto: false, until: 5 * 60_000 + 3_600_000 } });
    now += 3_600_000;
    expect(b.takeDue()).toEqual([]);
    expect(b.releases()).toEqual({});
    // The person's resume starts the allowance over: the next trip is a cool-down again.
    b.resume("own");
    for (let i = 0; i < 3; i++) b.admit("own", 10, true);
    expect(b.admit("own", 10, true)).toMatchObject({ ok: false, pause: { auto: true } });
    // An hour after an automatic release, a trip is a cool-down again too.
    now += 5 * 60_000;
    expect(b.takeDue()).toHaveLength(1);
    now += 3_600_000;
    for (let i = 0; i < 3; i++) b.admit("own", 10, true);
    expect(b.admit("own", 10, true)).toMatchObject({ ok: false, pause: { auto: true } });
  });

  it("lets a release deliver no more than is left under the total, and keeps the hour's counts across a restart", () => {
    let now = 0;
    const b = new Breaker(() => ({ perPeerPerHour: 5, totalPerHour: 7, pingPong: false, pingPongExchanges: 8, cooldownMinutes: 1 }), () => now);
    for (let i = 0; i < 4; i++) b.admit("x", 1, true);
    for (let i = 0; i < 2; i++) b.admit("y", 1, true);
    expect(b.allowance()).toBe(1);
    b.count("z", 1);
    expect(b.allowance()).toBe(0);
    // A later process takes the counts back (one dated ahead of the clock counts as now), and
    // anything older than an hour falls away.
    const later = new Breaker(() => ({ perPeerPerHour: 5, totalPerHour: 7, pingPong: false, pingPongExchanges: 8 }), () => now);
    now = 3_600_010;
    later.restoreCounts("x", [1, 2, 3_600_000, 9_000_000]);
    expect(later.counts()).toEqual({ x: [3_600_000, 3_600_010] });
    later.restoreCounts("y", [0]);
    expect(later.counts()).toEqual({ x: [3_600_000, 3_600_010] });
  });

  it("has no cool-down without one in its limits (the CI bucket), or for a device not trusted", () => {
    const b = new Breaker(() => ({ perPeerPerHour: 1, totalPerHour: 10, pingPong: false, pingPongExchanges: 8 }), () => 0);
    expect(b.admit("x", 1, true)).toEqual({ ok: true });
    expect(b.admit("x", 1, true)).toMatchObject({ ok: false, pause: { auto: false } });
    const c = new Breaker(() => ({ ...DEFAULT_BREAKER, perPeerPerHour: 1 }), () => 0);
    c.admit("y", 1);
    expect(c.admit("y", 1)).toMatchObject({ ok: false, pause: { auto: false } });
  });

  it("lists running pauses oldest first", () => {
    let now = 0;
    const b = new Breaker(() => ({ perPeerPerHour: 1, totalPerHour: 10, pingPong: false, pingPongExchanges: 8 }), () => now);
    for (const peer of ["x", "y"]) {
      b.admit(peer, 1);
      now += 1;
      b.admit(peer, 1);
    }
    expect(b.pauses().map((p) => [p.peer, p.at])).toEqual([["x", 1], ["y", 2]]);
    expect(b.kept().map((p) => p.peer)).toEqual(["x", "y"]);
  });

  it("keeps a trusted peer's ended cool-down until it is taken, and lets an untrusted pause go", () => {
    let now = 0;
    const b = new Breaker(() => ({ perPeerPerHour: 1, totalPerHour: 10, pingPong: false, pingPongExchanges: 8, cooldownMinutes: 1 }), () => now);
    for (const [peer, trusted] of [["own", true], ["other", false]] as const) {
      b.admit(peer, 1, trusted);
      now += 1;
      b.admit(peer, 1, trusted);
    }
    expect(b.kept().map((p) => p.peer)).toEqual(["own", "other"]);
    now += 3_600_000;
    expect(b.pauses()).toEqual([]);
    expect(b.kept().map((p) => p.peer)).toEqual(["own"]);
    expect(b.takeDue().map((p) => p.peer)).toEqual(["own"]);
    expect(b.kept()).toEqual([]);
  });

  it("bounds a pause by the clock: taken back, or after the clock moved back", () => {
    let now = 10 * 3_600_000;
    const b = new Breaker(() => ({ perPeerPerHour: 1, totalPerHour: 10, pingPong: false, pingPongExchanges: 8, cooldownMinutes: 1 }), () => now);
    const p: Pause = { peer: "x", rule: "peer", count: 2, limit: 1, minutes: 60, at: now, until: now + 60_000, auto: true };
    // As written: it started in the past and ends within the hour.
    b.restore(p);
    expect(b.pauses()).toEqual([p]);
    // Written while the clock ran 5 hours ahead: it runs its minute from now, and keeps its \`at\`
    // (what the items held under it name it by).
    b.restore({ ...p, at: now + 5 * 3_600_000, until: now + 5 * 3_600_000 + 60_000 });
    expect(b.pauses()).toEqual([{ ...p, at: now + 5 * 3_600_000, until: now + 60_000 }]);
    // Once bounded, it is not moved again.
    now += 30_000;
    expect(b.admit("x", 1, true)).toMatchObject({ ok: false, reason: "paused", pause: { until: now + 30_000 } });
    now -= 30_000;
    // Ending more than an hour out (a damaged file): at most an hour from now.
    b.restore({ ...p, at: 0, until: Number.MAX_SAFE_INTEGER });
    expect(b.pauses()[0]!.until).toBe(now + 3_600_000);
    // Inside one process: the clock moves back 5 hours under a running pause.
    b.restore(p);
    now -= 5 * 3_600_000;
    expect(b.admit("x", 1, true)).toMatchObject({ ok: false, reason: "paused", pause: { at: p.at, until: now + 60_000 } });
    // A release taken back keeps a second trip waiting for the person, for the hour only.
    b.restoreRelease("y", now - 1_000);
    b.restoreRelease("z", now - 3_600_000);
    b.restoreRelease("w", now + 5_000);
    expect(b.releases()).toEqual({ y: now - 1_000, w: now });
  });

  it("words its notices with the rule that tripped, its numbers and how the pause ends", () => {
    const peer: Pause = { peer: "d", rule: "peer", count: 21, limit: 20, minutes: 60, at: 0, until: 3_600_000, auto: false };
    expect(pauseNotice("a@x", peer)).toBe(
      "worldinmotion paused a@x: the per-peer limit: 21 messages from a@x in 60 minutes, limit 20; until 1970-01-01T01:00:00Z; what it held waits for the person. /wim to approve, or to approve and resume it now",
    );
    const total: Pause = { ...peer, rule: "total", count: 301, limit: 300, until: 600_000, auto: true };
    expect(pauseNotice("a@x", total)).toBe(
      "worldinmotion paused a@x: the total limit: 301 messages from all peers in 60 minutes, limit 300; until 1970-01-01T00:10:00Z, when the client releases it and delivers up to its per-peer limit of what it held (a trusted device's cool-down). /wim to approve, or to approve and resume it now",
    );
    const ping: Pause = { ...peer, rule: "pingpong", count: 10, limit: 8, minutes: 10 };
    expect(pauseNotice("a@x", ping)).toMatch(/the ping-pong rule: 10 alternating short messages with a@x in 10 minutes, limit 8/);
    expect(pauseNoticeForAgent("a@x", ping)).toMatch(/^this device's loop breaker paused a@x \(the ping-pong rule: 10 alternating .*until your person releases them\. .*The pause lifts at 1970-01-01T01:00:00Z; what was held stays held until the person decides\./);
    expect(pauseNoticeForAgent("a@x", total)).toMatch(/until the cool-down ends or your person releases them\. .*The client releases a@x by itself at 1970-01-01T00:10:00Z and delivers up to its per-peer limit of what it held then; the rest waits for your person/);
    expect(releasedNotice("a@x", total, 2, 0, "limit")).toMatch(/^the loop breaker's cool-down for a@x ended at 1970-01-01T00:10:00Z \(it tripped on the total limit: .*\): its messages are delivered again, and 2 messages it held are delivered now\. If it trips again within the hour, it waits for your person\.$/);
    expect(releasedNotice("a@x", total, 1, 1, "limit")).toMatch(/1 message it held is delivered now; 1 message more stays held for the person \(a release delivers at most the per-peer limit, and no more than is left under the total\)/);
    expect(releasedNotice("a@x", total, 1, 3, "limit")).toMatch(/3 messages more stay held for the person/);
    expect(releasedNotice("a@x", total, 0, 1, "untrusted")).toMatch(/nothing it held is delivered; its device is no longer trusted here or no longer in the mesh, so the 1 message it held stays held for the person/);
    expect(releasedNotice("a@x", total, 0, 2, "untrusted")).toMatch(/so the 2 messages it held stay held for the person/);
    expect(clock(1_000)).toBe("1970-01-01T00:00:01Z");
  });
});

describe("cards", () => {
  it("reads the branch from .git/HEAD, a worktree pointer, or a detached head", async () => {
    const root = await scratch("git");
    expect(await readBranch(root)).toBeUndefined();
    await fs.mkdir(join(root, "repo", ".git"), { recursive: true });
    await fs.writeFile(join(root, "repo", ".git", "HEAD"), "ref: refs/heads/feature/x\n");
    await fs.mkdir(join(root, "repo", "sub"), { recursive: true });
    expect(await readBranch(join(root, "repo", "sub"))).toBe("feature/x");
    // Cut between characters, never inside one: half of one makes the whole card unsendable.
    const long = `${"b".repeat(CARD_LIMITS.branch - 1)}😀`;
    await fs.writeFile(join(root, "repo", ".git", "HEAD"), `ref: refs/heads/${long}more\n`);
    expect(await readBranch(join(root, "repo"))).toBe(long);
    const deep = join(root, `${"b".repeat(CARD_LIMITS.cwd - root.length - 2)}😀`);
    expect((await cardFor(`${deep}more`, true, "/none")).cwd).toBe(deep);
    await fs.writeFile(join(root, "repo", ".git", "HEAD"), "0123456789abcdef0123\n");
    expect(await readBranch(join(root, "repo"))).toBe("detached 0123456789ab");
    await fs.writeFile(join(root, "repo", ".git", "HEAD"), "garbage\n");
    expect(await readBranch(join(root, "repo"))).toBeUndefined();
    await fs.mkdir(join(root, "wt"), { recursive: true });
    await fs.mkdir(join(root, "gitdirs", "wt"), { recursive: true });
    await fs.writeFile(join(root, "gitdirs", "wt", "HEAD"), "ref: refs/heads/wt-branch\n");
    await fs.writeFile(join(root, "wt", ".git"), "gitdir: ../gitdirs/wt\n");
    expect(await readBranch(join(root, "wt"))).toBe("wt-branch");
    await fs.writeFile(join(root, "wt", ".git"), `gitdir: ${join(root, "gitdirs", "wt")}\n`);
    expect(await readBranch(join(root, "wt"))).toBe("wt-branch");
    // A pointer to a network path is not followed: on Windows, reading it would contact that host.
    for (const slashes of ["//", "\\\\"]) {
      await fs.writeFile(join(root, "wt", ".git"), `gitdir: ${slashes}${join(root, "gitdirs", "wt").replace(/^[\\/]+/, "")}\n`);
      expect(await readBranch(join(root, "wt"))).toBeUndefined();
    }
    await fs.mkdir(join(root, "odd"), { recursive: true });
    await fs.writeFile(join(root, "odd", ".git"), "nothing useful");
    await fs.mkdir(join(root, "odd2", ".git"), { recursive: true });
    expect(await readBranch(join(root, "odd2"))).toBeUndefined();
    // A HEAD that cannot be read (a directory, which fails to read on every OS) is no branch.
    await fs.mkdir(join(root, "dirhead", ".git", "HEAD"), { recursive: true });
    expect(await readBranch(join(root, "dirhead"))).toBeUndefined();
    await fs.mkdir(join(root, "gitdirs", "dirhead", "HEAD"), { recursive: true });
    await fs.mkdir(join(root, "wt2"), { recursive: true });
    await fs.writeFile(join(root, "wt2", ".git"), "gitdir: ../gitdirs/dirhead\n");
    expect(await readBranch(join(root, "wt2"))).toBeUndefined();
  });

  it("makes cards with the base name or the full path, and labels them safely", async () => {
    const root = await scratch("card");
    const card = await cardFor(root, false, "/elsewhere");
    expect(card.cwd).toBe(basename(root));
    expect((await cardFor(root, true, "/elsewhere")).cwd).toBe(root);
    // A session in the home directory shows no directory: its name is usually the OS user name.
    expect(await cardFor(root, false, root)).toEqual({});
    expect(sameCard(undefined, card)).toBe(false);
    expect(sameCard(card, { ...card })).toBe(true);
    expect(cardLabel(undefined)).toBe("");
    expect(cardLabel({ cwd: "my dir", branch: "b‮x", title: "T" })).toBe('cwd=my_dir branch=b<U+202E>x title="T"');
  });
});

describe("files", () => {
  it("names saved files safely and never replaces one", async () => {
    expect(safeFileName("ID", "../../etc/passwd")).toBe("ID-etc_passwd");
    expect(safeFileName("ID", "...")).toBe("ID-file");
    const dir = await scratch("files");
    const path = await saveReceived(join(dir, "f"), "ID", "a.sh", new Uint8Array([1]));
    // Windows has no POSIX mode bits to check.
    if (POSIX) expect((await fs.stat(path)).mode & 0o777).toBe(0o600);
    await expect(saveReceived(join(dir, "f"), "ID", "a.sh", new Uint8Array([1]))).rejects.toThrow();
  });

  it("saves a received file under a name with no invisible, control or composed character, whatever the sender named it", async () => {
    const dir = join(await scratch("files"), "f");
    const id = ulid(1);
    const hostile = {
      "zero-width": "a​‌‍⁠b.txt",
      bom: "﻿report.txt",
      bidi: "invoice‮txt.exe‬⁦⁧⁨⁩‎‏؜.pdf",
      c0: "a\u0000\u0001\u0009\u000A\u000D\u001Bb.txt",
      c1: "a\u007F\u0080\u0085\u009B\u009Fb.txt",
      nfc: "café.txt",
      nfd: "café.txt",
      tag: "a\u{E0041}\u{E007F}b.txt",
      surrogate: "lone\uD800.txt",
    };
    const saved: string[] = [];
    for (const [i, name] of Object.values(hostile).entries()) {
      const path = await saveReceived(dir, `${id.slice(0, 25)}${i}`, name, new Uint8Array([1]));
      expect(dirname(path)).toBe(dir);
      saved.push(basename(path));
    }
    // The names on disk, as the file system lists them: the id, then only [A-Za-z0-9._-].
    expect((await fs.readdir(dir)).sort()).toEqual([...saved].sort());
    for (const name of saved) {
      expect(name).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}-[A-Za-z0-9._-]+$/);
      expect(name.normalize("NFC")).toBe(name);
      expect(name.normalize("NFD")).toBe(name);
    }
    expect(saved.map((n) => n.slice(27))).toEqual(["a_b.txt", "report.txt", "invoice_txt.exe_.pdf", "a_b.txt", "a_b.txt", "caf_.txt", "cafe_.txt", "a_b.txt", "lone_.txt"]);
  });

  it("labels MIME types and wire names", () => {
    expect(mimeFor("a.TXT")).toBe("text/plain");
    expect(mimeFor("a.bin")).toBe("application/octet-stream");
    expect(wireFileName("a\u0001b")).toBe("a_b");
    const invisible = "\u200B\u200C\u200D\uFEFF\u200E\u200F\u202A\u202B\u202C\u202D\u202E\u2066\u2067\u2068\u2069\u2028\u2029\u061C\u00AD\u2060\u2061\u2062\u2063\u2064\u206A\u206B\u206C\u206D\u206E\u206F\u115F\u3164\uFFA0\uFE00\uFE0F\u{E0041}";
    expect(wireFileName(`a${invisible}b`)).toBe(`a${"_".repeat([...invisible].length)}b`);
    expect(wireFileName("lone\uD800surrogate")).toBe("lone_surrogate");
    expect(wireFileName("café.txt")).toBe("café.txt");
    expect(wireFileName("日本.md")).toBe("日本.md");
    expect(wireFileName("")).toBe("file");
    expect(wireFileName("..")).toBe("file");
  });

  it("refuses credential paths and finds secrets in text files", () => {
    const h = "/home/u";
    expect(unsendable("/home/u/.config/worldinmotion/device.json", "/home/u/.config/worldinmotion", h)).toMatch(/state directory/);
    expect(unsendable("/home/u/.ssh/config", "/w", h)).toMatch(/\.ssh/);
    expect(unsendable("/home/u/.config/gcloud/creds.db", "/w", h)).toMatch(/gcloud/);
    expect(unsendable("/p/.env", "/w", h)).toMatch(/environment/);
    expect(unsendable("/p/.env.local", "/w", h)).toMatch(/environment/);
    expect(unsendable("/p/server.pem", "/w", h)).toMatch(/key or certificate/);
    expect(unsendable("/p/id_ed25519", "/w", h)).toMatch(/SSH key/);
    expect(unsendable("/p/id_rsa.pub", "/w", h)).toMatch(/SSH key/);
    for (const dir of [".azure", ".config/glab-cli", "Library/Application Support/glab-cli", ".config/mcp", ".terraform.d"]) expect(unsendable(`${h}/${dir}/x`, "/w", h), dir).toMatch(/which holds credentials/);
    for (const name of [".netrc", "_netrc", ".npmrc", ".pypirc", ".git-credentials", ".pgpass", "pgpass.conf", ".claude.json", "credentials.json", "Credentials.JSON", "application_default_credentials.json", ".terraformrc", ".vault-token"]) {
      expect(unsendable(`/p/${name}`, "/w", h), name).toMatch(/files hold credentials$/);
    }
    expect(unsendable("/p/prod.env", "/w", h)).toMatch(/environment/);
    for (const name of ["notes.md", "environment.ts", "credentials.md", "npmrc.md", "package.json", "claude.json"]) expect(unsendable(`/p/${name}`, "/w", h), name).toBeUndefined();
    expect(secretsInFile(new TextEncoder().encode("token ghp_" + "a".repeat(36)))).toEqual(["github_token"]);
    expect(secretsInFile(new Uint8Array([0, 1, 2]))).toEqual([]);
  });
});

describe("credential directories named by the environment", () => {
  it("refuses the tools' directories under %APPDATA%, and wherever the environment moves them", () => {
    const appdata = join("/u", "AppData", "Roaming");
    const dirs = credentialDirsFrom({ APPDATA: appdata, XDG_CONFIG_HOME: "/xdg", CLOUDSDK_CONFIG: join("/cfg", "gcloud"), GH_CONFIG_DIR: join("/cfg", "gh"), GLAB_CONFIG_DIR: join("/cfg", "glab"), AZURE_CONFIG_DIR: join("/cfg", "azure") });
    expect(dirs).toEqual([
      { dir: join(appdata, "gcloud"), label: "%APPDATA%\\gcloud" },
      { dir: join(appdata, "GitHub CLI"), label: "%APPDATA%\\GitHub CLI" },
      { dir: join(appdata, "glab-cli"), label: "%APPDATA%\\glab-cli" },
      { dir: join(appdata, "terraform.d"), label: "%APPDATA%\\terraform.d" },
      { dir: join("/xdg", "gh"), label: "$XDG_CONFIG_HOME/gh" },
      { dir: join("/xdg", "glab-cli"), label: "$XDG_CONFIG_HOME/glab-cli" },
      { dir: join("/cfg", "gcloud"), label: "$CLOUDSDK_CONFIG" },
      { dir: join("/cfg", "gh"), label: "$GH_CONFIG_DIR" },
      { dir: join("/cfg", "glab"), label: "$GLAB_CONFIG_DIR" },
      { dir: join("/cfg", "azure"), label: "$AZURE_CONFIG_DIR" },
    ]);
    const h = "/home/u";
    expect(unsendable(join(appdata, "gcloud", "credentials.db"), "/w", h, dirs)).toBe("it is under %APPDATA%\\gcloud, which holds credentials");
    expect(unsendable(join(appdata, "GitHub CLI", "hosts.yml"), "/w", h, dirs)).toBe("it is under %APPDATA%\\GitHub CLI, which holds credentials");
    expect(unsendable(join("/cfg", "gcloud", "access_tokens.db"), "/w", h, dirs)).toBe("it is under $CLOUDSDK_CONFIG, which holds credentials");
    expect(unsendable(join("/cfg", "gh", "hosts.yml"), "/w", h, dirs)).toBe("it is under $GH_CONFIG_DIR, which holds credentials");
    expect(unsendable(join(appdata, "notes.md"), "/w", h, dirs)).toBeUndefined();
    // Unset, empty or relative names nothing (a relative one would name a directory under wherever wim runs).
    expect(credentialDirsFrom({ APPDATA: "", CLOUDSDK_CONFIG: "gcloud" })).toEqual([]);
  });
});

describe("History", () => {
  const entry = (i: number, extra: Partial<HistoryEntry> = {}): HistoryEntry => ({ dir: "in", peer: "a@x", device: DEV, id: ulid(i), kind: "msg", at: i, text: `m${i}`, ...extra });

  it("appends, queries newest last, filters, and rotates", async () => {
    const dir = await scratch("hist");
    let now = 1_000;
    const h = new History(join(dir, "history.jsonl"), () => now, 200);
    expect(await h.query()).toEqual([]);
    for (let i = 1; i <= 6; i++) await h.append(entry(i, i % 2 === 0 ? { peer: "b@x" } : {}));
    await h.append({ ...entry(7), dir: "out", peer: "a@x,b@x" });
    await fs.appendFile(join(dir, "history.jsonl"), "not json\n");
    const all = await h.query({ limit: 500 });
    expect(all.map((e) => e.at)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect((await h.query({ limit: 2 })).map((e) => e.at)).toEqual([6, 7]);
    expect((await h.query({ peer: "b@x" })).map((e) => e.at)).toEqual([2, 4, 6, 7]);
    expect((await h.query({ before: 3 })).map((e) => e.at)).toEqual([1, 2]);
    expect((await h.query({ limit: 0 })).length).toBe(1);
    expect((await fs.readdir(dir)).filter((n) => n.startsWith("history-")).length).toBeGreaterThan(0);
    // Rotated files older than 30 days go.
    now += 31 * 24 * 3600 * 1000;
    for (let i = 8; i <= 12; i++) await h.append(entry(i));
    await fs.writeFile(join(dir, "history-junk.jsonl"), "");
    await h.append(entry(13));
    for (let i = 14; i <= 20; i++) await h.append(entry(i));
    const left = (await fs.readdir(dir)).filter((n) => n.startsWith("history-"));
    expect(left.every((n) => ulidTime(n.slice(8, -6)) >= now - 1000)).toBe(true);
  });

  it("renders for the agent and for a person", () => {
    const e = entry(5, { text: "hi‮" });
    expect(renderForAgent(e)).toMatch(/^\(history: received earlier/);
    expect(renderForAgent({ ...e, kind: "result", reply_to: ulid(1), status: "done" })).toContain("result");
    expect(renderForAgent({ ...e, kind: "task", deadline: 99 })).toContain("Deadline");
    expect(renderForAgent({ ...e, kind: "file", file: { name: "a.txt", size: 1, mime: "text/plain" } })).toContain("(not saved)");
    expect(renderForAgent({ ...e, kind: "file", file: { name: "a.txt", size: 1, mime: "text/plain" }, savedTo: "/x" })).toContain("/x");
    expect(renderForAgent({ ...e, device: undefined })).toMatch(/unreadable entry/);
    expect(renderForAgent({ ...e, dir: "out" })).toMatch(/you sent a msg to a@x/);
    expect(renderForAgent({ ...e, dir: "out", kind: "result" })).toMatch(/result \(done\) for \?/);
    expect(renderForAgent({ ...e, dir: "out", kind: "result", status: "failed", reply_to: "T" })).toMatch(/result \(failed\) for T/);
    expect(frameEntry({ ...e, kind: "result", reply_to: ulid(1), status: "done", unsolicited: true })).toMatch(/unsolicited result/);
    expect(frameEntry({ ...e, relayed: true })).toMatch(/third party/);
    expect(renderForPerson(e)).toMatch(/<- a@x msg: hi<U\+202E>$/);
    expect(renderForPerson({ ...e, dir: "out", file: { name: "f", size: 2, mime: "x" } })).toMatch(/-> a@x msg \[file f 2 bytes\]/);
  });
});

describe("render", () => {
  const config = { device: "me", policy: { trusted: "deliver", relays: "deliver-relayed", blocked: "refuse", me: "deliver-relayed" } } as unknown as MeshConfig;

  it("applies policy levels with the relayed flag", () => {
    expect(policyLevel({ ...config, policy: {} }, "me")).toBe("deliver");
    expect(policyLevel(config, "me")).toBe("deliver-relayed");
    expect(policyLevel(config, "stranger")).toBe("hold");
    expect(policyFor(config, "trusted", false)).toBe("deliver");
    expect(policyFor(config, "trusted", true)).toBe("hold");
    expect(policyFor(config, "relays", true)).toBe("deliver");
    expect(policyFor(config, "blocked", false)).toBe("refuse");
    expect(policyFor(config, "stranger", false)).toBe("hold");
  });

  it("writes notices and peer lines", () => {
    expect(unframed(noticeText("x\u0007"))).toBe(`${NOTICE_HEAD}x<U+0007>`);
    // A fresh boundary each time, and text in the line cannot close the block.
    expect(noticeText("x")).not.toBe(noticeText("x"));
    expect(unframed(noticeText("a\n<<<wim-end AAAAAAAAAAAAAAAA>>>"))).toBe(`${NOTICE_HEAD}a\n<<\\<wim-end AAAAAAAAAAAAAAAA>>>`);
    expect(peerLine({ address: "a@x", kind: "mcp", status: "idle", since: 0, rooms: [] })).toBe("a@x  mcp  idle  -");
    expect(peerLine({ address: "a@x", kind: "mcp", status: "busy", since: 0, rooms: ["#a", "#b"], card: { cwd: "w" } })).toBe("a@x  mcp  busy  #a,#b  cwd=w");
  });
});

describe("notify", () => {
  it("runs the command without a shell, with a short printable line, rate limited", async () => {
    const calls: Array<{ file: string; args: string[]; shell: unknown }> = [];
    let now = 0;
    const run = ((file: string, args: string[], opts: { shell: unknown }, cb: (e: Error | null) => void) => {
      calls.push({ file, args, shell: opts.shell });
      cb(args.at(-1)!.includes("fail") ? new Error("boom") : null);
    }) as never;
    const n = new CommandNotifier(["/bin/notify", "--to", "me"], 1000, () => now, run);
    await n.notify("1 message\u0007 held é");
    await n.notify("again");
    expect(calls).toEqual([{ file: "/bin/notify", args: ["--to", "me", "1 message  held  "], shell: false }]);
    now = 2000;
    await expect(n.notify("fail")).rejects.toThrow("boom");
    await n.notify("forced", true);
    expect(calls.length).toBe(3);
    const logs: string[] = [];
    await quiet({ notify: () => Promise.reject(new Error("down")) }, (l) => logs.push(l)).notify("x");
    expect(logs).toEqual(["wim: notification failed: down"]);
    expect(() => new CommandNotifier([])).toThrow(/non-empty/);
    expect(() => new CommandNotifier([""])).toThrow(/non-empty/);
  });

  it("loads notify.json", async () => {
    const dir = await scratch("notify");
    expect(await loadNotifier(dir)).toBeUndefined();
    await fs.writeFile(join(dir, "notify.json"), JSON.stringify({ provider: "email" }));
    await expect(loadNotifier(dir)).rejects.toThrow(/provider must be/);
    await fs.writeFile(join(dir, "notify.json"), JSON.stringify({ provider: "command", command: ["/bin/true"] }));
    expect(await loadNotifier(dir)).toBeInstanceOf(CommandNotifier);
    await fs.writeFile(join(dir, "notify.json"), JSON.stringify({ provider: "command", command: ["/bin/true"], minIntervalMs: 5 }));
    expect(await loadNotifier(dir)).toBeInstanceOf(CommandNotifier);
  });

  it("really runs a program", async () => {
    await new CommandNotifier(["true"]).notify("x");
  });
});
