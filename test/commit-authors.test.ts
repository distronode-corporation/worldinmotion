// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { execFileSync, type ExecFileSyncOptionsWithStringEncoding, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { allowed, authorErrors, BATCH, ORG_DOMAIN, readCommits, SHARED_ADDRESS } from "../.github/scripts/commit-authors.mjs";

// A personal address at the organization's domain, assembled here so that no such address is
// written out in the repository's text.
const PERSONAL = `person@${ORG_DOMAIN}`;

// Windows can still hold a file of a temporary repository for a moment after git exits (EPERM).
const REMOVE = { recursive: true, force: true, maxRetries: 10, retryDelay: 100 };

const commit = (o: Partial<{ sha: string; authorEmail: string; committerEmail: string; message: string }>) => ({
  sha: "0123456789abcdef0123456789abcdef01234567",
  authorEmail: SHARED_ADDRESS,
  committerEmail: "noreply@github.com",
  message: "subject\n",
  ...o,
});

describe("the commit author check", () => {
  it("allows the shared address, noreply addresses and outside contributors", () => {
    for (const e of [SHARED_ADDRESS, SHARED_ADDRESS.toUpperCase(), "noreply@github.com", "1234+someone@users.noreply.github.com", "noreply@anthropic.com", "someone@example.org", `x@${ORG_DOMAIN}.example`]) expect(allowed(e), e).toBe(true);
    for (const e of [PERSONAL, ` ${PERSONAL.toUpperCase()} `]) expect(allowed(e), e).toBe(false);
  });

  it("names the commit and the field for a personal org address, never the address itself", () => {
    const errors = authorErrors([
      commit({}),
      commit({ sha: "aaaaaaa" + "0".repeat(33), authorEmail: PERSONAL }),
      commit({ sha: "bbbbbbb" + "0".repeat(33), committerEmail: PERSONAL }),
      commit({ sha: "ccccccc" + "0".repeat(33), message: `s\n\nCo-authored-by: Claude <noreply@anthropic.com>\nco-authored-by: P <${PERSONAL}>\n` }),
    ]);
    expect(errors).toEqual([
      `aaaaaaa: its author is a personal address at ${ORG_DOMAIN}`,
      `bbbbbbb: its committer is a personal address at ${ORG_DOMAIN}`,
      `ccccccc: a Co-authored-by trailer names a personal address at ${ORG_DOMAIN}`,
    ]);
    expect(errors.join("\n")).not.toContain(PERSONAL);
  });

  it("reads each commit's addresses and whole message from git", () => {
    const dir = mkdtempSync(join(tmpdir(), "wim-authors-"));
    try {
      const git = (args: string[], env: Record<string, string> = {}) =>
        execFileSync("git", args, { cwd: dir, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", ...env } });
      const as = (name: string, email: string) => ({ GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: "c", GIT_COMMITTER_EMAIL: "noreply@github.com" });
      git(["init", "-q"]);
      writeFileSync(join(dir, "f"), "1");
      git(["add", "f"]);
      git(["commit", "-q", "-m", "base"], as("a", SHARED_ADDRESS));
      const base = git(["rev-parse", "HEAD"]).trim();
      writeFileSync(join(dir, "f"), "2");
      git(["commit", "-q", "-am", `one\n\nCo-authored-by: P <${PERSONAL}>`], as("p", PERSONAL));
      writeFileSync(join(dir, "f"), "3");
      // A message holding the unit and record separators (and a newline after them) cannot shift a
      // field: the trailer after them is still read, and still refused.
      const hostile = `two\u001f\u001e\n\nCo-authored-by: P <${PERSONAL}>`;
      git(["commit", "-q", "-am", hostile], as("a", SHARED_ADDRESS));
      const commits = readCommits(base, "HEAD", (args) => git(args));
      expect(commits.map((c) => [c.authorEmail, c.committerEmail, c.message.trim()])).toEqual([
        [SHARED_ADDRESS, "noreply@github.com", hostile],
        [PERSONAL, "noreply@github.com", `one\n\nCo-authored-by: P <${PERSONAL}>`],
      ]);
      expect(authorErrors(commits)).toHaveLength(3);
    } finally {
      rmSync(dir, REMOVE);
    }
  });

  it("reads a range whose whole log is past Node's default 1 MiB buffer, every commit of it", () => {
    const dir = mkdtempSync(join(tmpdir(), "wim-authors-"));
    try {
      // Node's own default maxBuffer (1 MiB) unless a test passes one, so a single `git log` of the
      // range fails here as it did in CI. An undefined maxBuffer would mean no limit at all.
      const opts: ExecFileSyncOptionsWithStringEncoding = { cwd: dir, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } };
      const git = (args: string[], input?: string, maxBuffer = 1024 * 1024) => execFileSync("git", args, { ...opts, input, maxBuffer });
      git(["init", "-q"]);
      // 2.5 batches of commits with 8 KiB messages, about 2.1 MiB of log, written by one fast-import.
      const count = Math.floor(BATCH * 2.5);
      const body = "x".repeat(8 * 1024);
      let stream = "";
      for (let n = 0; n <= count; n++) {
        // The oldest commit after the base lands in the last batch; its trailer must still be read.
        const message = n === 1 ? `c${n}\n\n${body}\n\nCo-authored-by: P <${PERSONAL}>\n` : `c${n}\n\n${body}\n`;
        stream += `commit refs/heads/main\nmark :${n + 1}\nauthor a <${SHARED_ADDRESS}> ${n} +0000\ncommitter c <noreply@github.com> ${n} +0000\ndata ${Buffer.byteLength(message)}\n${message}${n > 0 ? `from :${n}\n` : ""}\n`;
      }
      git(["fast-import", "--quiet"], stream);
      const base = git(["rev-parse", `main~${count}`]).trim();
      expect(() => git(["log", "-z", "--format=%H%x00%ae%x00%ce%x00%B", `${base}..main`])).toThrow(expect.objectContaining({ code: "ENOBUFS" }));
      const commits = readCommits(base, "main", (args) => git(args));
      expect(commits).toHaveLength(count);
      expect(commits.map((c) => c.message.split("\n")[0])).toEqual(Array.from({ length: count }, (_, i) => `c${count - i}`));
      expect(commits.every((c) => c.message.includes(body))).toBe(true);
      expect(authorErrors(commits)).toEqual([`${commits[count - 1].sha.slice(0, 7)}: a Co-authored-by trailer names a personal address at ${ORG_DOMAIN}`]);

      // A batch whose messages outgrow the buffer (100 commits of 8 KiB against 64 KiB) is read
      // again in halves until each call fits, with the same commits in the same order.
      const calls: string[][] = [];
      const small = readCommits(base, "main", (args) => (calls.push(args), git(args, undefined, 64 * 1024)));
      expect(small).toEqual(commits);
      expect(calls.filter((a) => a[0] === "log").length).toBeGreaterThan(Math.ceil(count / BATCH));
      // One commit past the buffer cannot be split, so the error reaches the caller.
      expect(() => readCommits(base, "main", (args) => git(args, undefined, 4 * 1024))).toThrow(expect.objectContaining({ code: "ENOBUFS" }));
    } finally {
      rmSync(dir, REMOVE);
    }
  });

  // 64 MiB of message is written and read here, so it gets more than the default 5 s.
  it("as a command, exits 2 when git cannot be read, without printing what git returned", { timeout: 60_000 }, () => {
    const dir = mkdtempSync(join(tmpdir(), "wim-authors-"));
    try {
      const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
      const git = (args: string[], input?: string) => execFileSync("git", args, { cwd: dir, encoding: "utf8", env, input, maxBuffer: 1024 * 1024 });
      const script = fileURLToPath(new URL("../.github/scripts/commit-authors.mjs", import.meta.url));
      const run = (base: string) => spawnSync(process.execPath, [script, base, "main"], { cwd: dir, encoding: "utf8", env });
      git(["init", "-q"]);
      // One commit whose message alone is past the command's 64 MiB buffer, so no batch can hold
      // it; the address and the message start are what an uncaught error would print.
      const address = "leak-marker@example.org";
      const message = `leak-marker subject\n\n${"x".repeat(65 * 1024 * 1024)}\n`;
      git(["fast-import", "--quiet"], `commit refs/heads/main\nmark :1\nauthor a <${SHARED_ADDRESS}> 0 +0000\ncommitter c <noreply@github.com> 0 +0000\ndata 5\nbase\n\ncommit refs/heads/main\nmark :2\nauthor a <${address}> 1 +0000\ncommitter c <noreply@github.com> 1 +0000\ndata ${Buffer.byteLength(message)}\n${message}from :1\n\n`);
      const big = run("main~1");
      expect(big.status).toBe(2);
      expect(big.stdout).toBe("");
      expect(big.stderr).toBe("could not read main~1..main with git: spawnSync git ENOBUFS\n");
      expect(big.stderr).not.toContain(address);
      expect(big.stderr).not.toContain("leak-marker subject");
      // A base git does not know fails the same way, on one line of ours after git's own.
      const unknown = run("no-such-ref");
      expect(unknown.status).toBe(2);
      expect(unknown.stderr.trimEnd().split("\n").at(-1)).toBe("could not read no-such-ref..main with git: Command failed: git rev-list no-such-ref..main");
    } finally {
      rmSync(dir, REMOVE);
    }
  });
});
