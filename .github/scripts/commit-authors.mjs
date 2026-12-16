// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// Every commit a pull request brings is attributed to the project's shared address, a GitHub
// noreply address, or an outside contributor's own address; never to a personal address at the
// organization's domain. When a pull request is squash-merged, GitHub makes each distinct author
// of its commits a `Co-authored-by` of the squash commit, and a commit on a release branch that was
// itself a squash merge is authored by whoever opened that pull request. So a personal address
// that reached a release branch that way lands in main's history, which is public, the moment the
// release pull request merges. ci.yml's `commit-authors` job runs this on each pull request, so the
// release pull request cannot merge while one is on it.
//
// Usage: node .github/scripts/commit-authors.mjs <base-sha> <head-sha>

import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

/** The organization's domain, and the one address at it that commits may carry. */
export const ORG_DOMAIN = "distronode.com";
export const SHARED_ADDRESS = `opensource@${ORG_DOMAIN}`;

/** Whether `email` is an address a commit may carry. */
export function allowed(email) {
  const e = email.trim().toLowerCase();
  return !e.endsWith(`@${ORG_DOMAIN}`) || e === SHARED_ADDRESS;
}

const TRAILER = /^co-authored-by:.*<([^>]*)>\s*$/gim;

/**
 * The problems in `commits`, one line each, naming the commit and the field, never the address.
 * @param {{ sha: string, authorEmail: string, committerEmail: string, message: string }[]} commits
 */
export function authorErrors(commits) {
  const out = [];
  for (const c of commits) {
    const short = c.sha.slice(0, 7);
    if (!allowed(c.authorEmail)) out.push(`${short}: its author is a personal address at ${ORG_DOMAIN}`);
    if (!allowed(c.committerEmail)) out.push(`${short}: its committer is a personal address at ${ORG_DOMAIN}`);
    for (const m of c.message.matchAll(TRAILER)) if (!allowed(m[1])) out.push(`${short}: a Co-authored-by trailer names a personal address at ${ORG_DOMAIN}`);
  }
  return out;
}

/** Commits per `git log` call, and the most output one git call may give (Node's default is 1 MiB). */
export const BATCH = 100;
const MAX_BUFFER = 64 * 1024 * 1024;

/**
 * The commits in `base..head`, read with git. Fields and commits are both separated by NUL, the
 * one character a commit message cannot hold, so no message can shift a field. The messages are
 * read `BATCH` commits per call: one `git log` of a whole release range outgrows any fixed buffer,
 * and execFileSync throws ENOBUFS past it, while the list of hashes stays small (41 bytes each).
 */
export function readCommits(base, head, git = (args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: MAX_BUFFER })) {
  const shas = git(["rev-list", `${base}..${head}`]).split("\n").filter((s) => s !== "");
  const out = [];
  for (let b = 0; b < shas.length; b += BATCH) {
    const fields = git(["log", "--no-walk=unsorted", "-z", "--format=%H%x00%ae%x00%ce%x00%B", ...shas.slice(b, b + BATCH)]).split("\0");
    for (let i = 0; i + 3 < fields.length; i += 4) {
      const [sha, authorEmail, committerEmail, message] = fields.slice(i, i + 4);
      out.push({ sha, authorEmail, committerEmail, message });
    }
  }
  return out;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [base, head] = process.argv.slice(2);
  if (!base || !head) {
    console.error("usage: node .github/scripts/commit-authors.mjs <base-sha> <head-sha>");
    process.exit(2);
  }
  const commits = readCommits(base, head);
  const errors = authorErrors(commits);
  for (const e of errors) console.error(e);
  if (errors.length > 0) {
    console.error(`Rewrite only what is named above: a personal address at ${ORG_DOMAIN} as author or committer becomes ${SHARED_ADDRESS}, and a Co-authored-by trailer naming one is removed or changed (an amend, or a rebase); other addresses stay as they are. Then push the branch again.`);
    process.exit(1);
  }
  console.log(`${commits.length} commit(s) checked: every author, committer and Co-authored-by address is allowed.`);
}
