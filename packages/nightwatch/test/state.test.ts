// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { emptyState, expandHome, logSalt, pidAlive, readConfigFile, stateDirProblem, readDecisions, readState, releaseLock, removeDecisions, takeLock, writeDecision, writeState } from "../src/state.ts";
import { readRegular } from "../src/files.ts";
import { scratch } from "./helpers.ts";

describe("state file", () => {
  it("starts empty, round-trips, and replaces one that does not parse", async () => {
    const dir = scratch();
    expect(await readState(dir)).toEqual({ state: emptyState() });
    const s = { ...emptyState(), heartbeat: 5, schedules: { m: "2026-01-01" } };
    await writeState(dir, s);
    expect(await readState(dir)).toEqual({ state: s });
    for (const text of ["{", JSON.stringify({ v: 2 })]) {
      writeFileSync(join(dir, "state.json"), text);
      expect(await readState(dir)).toEqual({ state: emptyState(), problem: `${join(dir, "state.json")} does not parse; starting from an empty state` });
    }
  });

  it("keeps the check-ins' record in a file of its own, so a watcher from before it still reads the state", async () => {
    const dir = scratch();
    const s = { ...emptyState(), heartbeat: 5, checkin: { mark: 7, pending: { id: "a", turn: { mark: 8 }, quiet: { mark: 9 } } } };
    await writeState(dir, s);
    expect(JSON.parse(readFileSync(join(dir, "state.json"), "utf8"))).toEqual({ ...emptyState(), heartbeat: 5 });
    expect(await readState(dir)).toEqual({ state: s });
    // That watcher writes the state and leaves the record alone.
    writeFileSync(join(dir, "state.json"), JSON.stringify({ ...emptyState(), heartbeat: 6 }));
    expect(await readState(dir)).toEqual({ state: { ...s, heartbeat: 6 } });
    const anew = `${join(dir, "checkin-state.json")} does not parse; the check-ins start anew`;
    writeFileSync(join(dir, "checkin-state.json"), "{}");
    expect(await readState(dir)).toEqual({ state: { ...emptyState(), heartbeat: 6 }, problem: anew });
    writeFileSync(join(dir, "state.json"), "{");
    expect(await readState(dir)).toEqual({ state: emptyState(), problem: `${join(dir, "state.json")} does not parse; starting from an empty state; ${anew}` });
  });

  it("expands a leading ~ only", () => {
    expect(expandHome("~", "/h")).toBe("/h");
    expect(expandHome("~/s", "/h")).toBe(join("/h", "s"));
    expect(expandHome("/a/~", "/h")).toBe("/a/~");
    expect(expandHome("~x", "/h")).toBe("~x");
  });
});

describe("logSalt", () => {
  it("makes 32 random bytes once, private, keeps them across runs, and replaces one that does not read", async () => {
    const dir = join(scratch(), "s");
    const salt = await logSalt(dir, (n) => Buffer.alloc(n, 3));
    expect(salt).toEqual(Buffer.alloc(32, 3));
    if (process.platform !== "win32") expect(statSync(join(dir, "log-salt")).mode & 0o777).toBe(0o600);
    expect(await logSalt(dir, (n) => Buffer.alloc(n, 4))).toEqual(salt);
    writeFileSync(join(dir, "log-salt"), "short\n");
    expect(await logSalt(dir, (n) => Buffer.alloc(n, 5))).toEqual(Buffer.alloc(32, 5));
    expect((await logSalt(join(scratch(), "t"))).length).toBe(32);
  });

  it("uses the salt another command published first, never its own", async () => {
    const dir = join(scratch(), "s");
    const other = Buffer.alloc(32, 9);
    // The other command publishes between this one's read and its own publication.
    const salt = await logSalt(dir, (n) => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "log-salt"), `${other.toString("base64")}\n`);
      return Buffer.alloc(n, 4);
    });
    expect(salt).toEqual(other);
    expect(await logSalt(dir)).toEqual(other);
    expect(readdirSync(dir)).toEqual(["log-salt"]);
  });
});

describe("readConfigFile", () => {
  /** A fake open file that records what was done to it, in order. */
  const fake = (st: { file?: boolean; uid?: number; mode?: number }) => {
    const calls: string[] = [];
    const handle = {
      stat: () => (calls.push("stat"), Promise.resolve({ isFile: () => st.file ?? true, uid: st.uid ?? 501, mode: st.mode ?? 0o100600 })),
      readFile: () => (calls.push("readFile"), Promise.resolve("{}")),
      close: () => (calls.push("close"), Promise.resolve()),
    } as unknown as FileHandle;
    return { calls, open: () => Promise.resolve(handle) };
  };
  const notLink = () => Promise.resolve({ isSymbolicLink: () => false });

  it("checks the opened file and reads the text from that same file, only once it passes", async () => {
    const ok = fake({});
    expect(await readConfigFile("c.json", 501, ok.open, notLink)).toEqual({ text: "{}" });
    expect(ok.calls).toEqual(["stat", "readFile", "close"]);
    // The path looks fine; the file actually opened is another user's: refused, and never read.
    const theirs = fake({ uid: 502 });
    expect(await readConfigFile("c.json", 501, theirs.open, notLink)).toEqual({ problem: "it is owned by uid 502, not by you (501)" });
    expect(theirs.calls).toEqual(["stat", "close"]);
  });

  it("refuses a link, anything but a regular file, another owner, and a file group or others can write", async () => {
    const link = () => Promise.resolve({ isSymbolicLink: () => true });
    expect(await readConfigFile("c.json", 501, fake({}).open, link)).toEqual({ problem: "it is a symbolic link; name the file itself" });
    // A name that becomes a link after the path's check is refused when opened.
    const loop = () => Promise.reject(Object.assign(new Error("loop"), { code: "ELOOP" }));
    expect(await readConfigFile("c.json", 501, loop, notLink)).toEqual({ problem: "it is a symbolic link; name the file itself" });
    expect(await readConfigFile("c.json", 501, fake({ file: false }).open, notLink)).toEqual({ problem: "it is not a regular file" });
    expect(await readConfigFile("c.json", 501, fake({ mode: 0o100644 }).open, notLink)).toEqual({ text: "{}" });
    expect(await readConfigFile("c.json", 501, fake({ mode: 0o100664 }).open, notLink)).toEqual({ problem: "group or others can write it (mode 664): run chmod go-w on it" });
    expect(await readConfigFile("c.json", 501, fake({ mode: 0o100602 }).open, notLink)).toEqual({ problem: "group or others can write it (mode 602): run chmod go-w on it" });
    // Where modes are not access control (no uid), owner and mode are not checked.
    expect(await readConfigFile("c.json", undefined, fake({ uid: 0, mode: 0o100666 }).open, notLink)).toEqual({ text: "{}" });
    // Anything else that stops the open is thrown, for the caller to report.
    const gone = () => Promise.reject(Object.assign(new Error("gone"), { code: "ENOENT" }));
    await expect(readConfigFile("c.json", 501, gone, notLink)).rejects.toThrow("gone");
  });

  it("reads a real file, and refuses a real link and a missing file", async () => {
    const dir = scratch();
    const path = join(dir, "c.json");
    writeFileSync(path, '{"a":1}', { mode: 0o600 });
    expect(await readConfigFile(path, undefined)).toEqual({ text: '{"a":1}' });
    if (process.platform !== "win32") {
      expect(await readConfigFile(path, statSync(path).uid)).toEqual({ text: '{"a":1}' });
      symlinkSync(path, join(dir, "l.json"));
      expect(await readConfigFile(join(dir, "l.json"), undefined)).toEqual({ problem: "it is a symbolic link; name the file itself" });
    }
    await expect(readConfigFile(join(dir, "none.json"), undefined)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describe("stateDirProblem", () => {
  it("creates a missing directory private, and refuses a link, a file, another owner or open modes", async () => {
    const dir = join(scratch(), "s");
    const real = process.getuid?.();
    expect(await stateDirProblem(dir, real)).toBeUndefined();
    const st = (over: { dir?: boolean; uid?: number; mode?: number }) => () => Promise.resolve({ isDirectory: () => over.dir ?? true, uid: over.uid ?? 501, mode: over.mode ?? 0o40700 });
    expect(await stateDirProblem(dir, 501, st({}))).toBeUndefined();
    expect(await stateDirProblem(dir, 502, st({}))).toBe("it is owned by uid 501, not by you (502)");
    expect(await stateDirProblem(dir, 501, st({ mode: 0o40750 }))).toBe("its mode is 750: run chmod 700 on it");
    expect(await stateDirProblem(dir, 501, st({ dir: false }))).toBe("it is not a directory (a link is refused too)");
    // Where modes are not access control, only the kind is checked.
    expect(await stateDirProblem(dir, undefined, st({ uid: 0, mode: 0o40777 }))).toBeUndefined();
    expect(await stateDirProblem(dir, undefined, st({ dir: false }))).toBe("it is not a directory (a link is refused too)");
  });

  it("refuses a regular file at the path rather than failing to create a directory there", async () => {
    const file = join(scratch(), "f");
    writeFileSync(file, "x");
    expect(await stateDirProblem(file, process.getuid?.())).toBe("it is not a directory (a link is refused too)");
    // Any other failure to read the path is not a refusal: it goes up as it is.
    const denied = Object.assign(new Error("denied"), { code: "EACCES" });
    await expect(stateDirProblem(file, 501, () => Promise.reject(denied))).rejects.toBe(denied);
  });

  it.skipIf(process.platform === "win32")("refuses a real link and a real open mode", async () => {
    const uid = process.getuid!();
    const dir = join(scratch(), "s");
    mkdirSync(dir, { mode: 0o755 });
    chmodSync(dir, 0o755);
    expect(await stateDirProblem(dir, uid)).toBe("its mode is 755: run chmod 700 on it");
    const link = join(scratch(), "l");
    symlinkSync(dir, link);
    expect(await stateDirProblem(link, uid)).toBe("it is not a directory (a link is refused too)");
  });
});

describe("run.lock", () => {
  it("is taken once, refused while its holder lives, taken over when it is stale", async () => {
    const dir = join(scratch(), "state");
    expect(await takeLock(dir, 100, () => true)).toBeUndefined();
    expect(readFileSync(join(dir, "run.lock"), "utf8")).toBe("100\n");
    // Linked into place from a temp file that is gone afterwards, so it never exists empty.
    expect(readdirSync(dir).filter((n) => n.startsWith("run.lock"))).toEqual(["run.lock"]);
    expect(await takeLock(dir, 200, () => true)).toBe(100);
    expect(await takeLock(dir, 200, () => false)).toBeUndefined();
    expect(readFileSync(join(dir, "run.lock"), "utf8")).toBe("200\n");
    // Its own pid (a restart that reused it) and a lock that holds no pid are stale.
    expect(await takeLock(dir, 200, () => true)).toBeUndefined();
    writeFileSync(join(dir, "run.lock"), "junk");
    expect(await takeLock(dir, 300, () => true)).toBeUndefined();
    // Read bounded: a planted lock past 32 bytes is not a pid, even one that starts with a live pid.
    writeFileSync(join(dir, "run.lock"), `300${" ".repeat(40)}\n`);
    expect(await takeLock(dir, 400, () => true)).toBeUndefined();
    expect(readFileSync(join(dir, "run.lock"), "utf8")).toBe("400\n");
    await releaseLock(dir);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("reports a failure other than a lock already there", async () => {
    const dir = scratch();
    // A directory where the lock file belongs: neither create can succeed.
    mkdirSync(join(dir, "run.lock", "x"), { recursive: true });
    await expect(takeLock(dir, 1, () => false)).rejects.toThrow();
  });

  it("pidAlive knows this process, and a pid nobody has", () => {
    expect(pidAlive(process.pid)).toBe(true);
    const refused = (code: string) => () => {
      throw Object.assign(new Error(code), { code });
    };
    // Another user's process: signalling it is refused, and it is alive.
    expect(pidAlive(1, refused("EPERM"))).toBe(true);
    expect(pidAlive(1, refused("ESRCH"))).toBe(false);
    expect(pidAlive(2 ** 22 + 12345)).toBe(false);
  });
});

describe("decisions", () => {
  it("are written for the watcher and read oldest first, none removed; a bad one is reported and marked spent", async () => {
    const dir = scratch();
    expect(await readDecisions(dir)).toEqual({ decisions: [], problems: [], stuck: [], spent: [] });
    await writeDecision(dir, { v: 1, action: "ack", id: "0123456789", by: "agent", at: 20 });
    await writeDecision(dir, { v: 1, action: "escalate", id: "0123456789", by: "person", at: 10 });
    writeFileSync(join(dir, "decisions", "zzz.json"), "{");
    writeFileSync(join(dir, "decisions", "partial.tmp"), "x");
    const got = await readDecisions(dir);
    expect(got.decisions.map((d) => d.decision.action)).toEqual(["escalate", "ack"]);
    expect(got.problems).toEqual(["decision zzz.json does not parse; removing it"]);
    expect(got.spent).toEqual([join(dir, "decisions", "zzz.json")]);
    // Nothing is removed until the caller says so.
    expect(readdirSync(join(dir, "decisions"))).toHaveLength(4);
    expect(await removeDecisions([...got.decisions.map((d) => d.file), ...got.spent])).toEqual([]);
    expect(readdirSync(join(dir, "decisions"))).toEqual(["partial.tmp"]);
  });

  it("reads past an entry that is not a small plain file, and leaves it", async () => {
    const dir = scratch();
    await writeDecision(dir, { v: 1, action: "ack", id: "0123456789", by: "agent", at: 10 });
    // Sorted between the two decisions, so the one after it proves the pass goes on.
    const stuck = `${"0".repeat(13)}15-stuck.json`;
    mkdirSync(join(dir, "decisions", stuck));
    await writeDecision(dir, { v: 1, action: "demote", id: "0123456789", by: "agent", at: 20 });
    const got = await readDecisions(dir);
    expect(got.decisions.map((d) => d.decision.action)).toEqual(["ack", "demote"]);
    expect(got.problems).toEqual([]);
    expect(got.stuck).toEqual([`decision ${stuck} is not a small plain file; left as it is`]);
    // A directory under a decision's name cannot be removed either: said, and left.
    const left = await removeDecisions([join(dir, "decisions", stuck)]);
    expect(left).toHaveLength(1);
    expect(left[0]).toMatch(new RegExp(`^decision ${stuck.replace(".", "\\.")} could not be removed \\(.+\\); left as it is$`));
  });

  it("reads past a decision whose read fails part way, and leaves it", async () => {
    const dir = scratch();
    await writeDecision(dir, { v: 1, action: "ack", id: "0123456789", by: "agent", at: 10 });
    await writeDecision(dir, { v: 1, action: "demote", id: "0123456789", by: "agent", at: 20 });
    const [first] = readdirSync(join(dir, "decisions")).sort();
    const read = (path: string, max: number) => (path.endsWith(first!) ? Promise.reject(new Error("EIO: i/o error")) : readRegular(path, max));
    const got = await readDecisions(dir, read);
    expect(got.decisions.map((d) => d.decision.action)).toEqual(["demote"]);
    expect(got.stuck).toEqual([`decision ${first} could not be read (EIO: i/o error); left as it is`]);
  });

  // A FIFO and a link are POSIX things here (mkfifo; links need privileges on Windows).
  it.skipIf(process.platform === "win32")("never waits on a FIFO nor follows a link under a decision's name", async () => {
    const dir = scratch();
    await writeDecision(dir, { v: 1, action: "ack", id: "0123456789", by: "agent", at: 10 });
    execFileSync("mkfifo", [join(dir, "decisions", "fifo.json")]);
    writeFileSync(join(dir, "elsewhere.json"), JSON.stringify({ v: 1, action: "demote", id: "0123456789", by: "agent", at: 5 }));
    symlinkSync(join(dir, "elsewhere.json"), join(dir, "decisions", "link.json"));
    const got = await readDecisions(dir);
    expect(got.decisions.map((d) => d.decision.action)).toEqual(["ack"]);
    expect(got.stuck.sort()).toEqual(["decision fifo.json is not a small plain file; left as it is", "decision link.json is not a small plain file; left as it is"]);
  });
});
