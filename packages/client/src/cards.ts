// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// Peer cards (revision 3b, section 17): a session's working directory and git branch, sealed to
// every device and shown next to its peer row. Read from files only; no git subprocess.

import { cardSchema, sanitizeForDisplay, type Card, type ClientInfo } from "@worldinmotion/protocol";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { readText } from "./fsx.ts";
import { sameWork } from "./work.ts";

export type { Card, ClientInfo };

/** The card field limits, as the protocol's card schema states them (SPEC section 17). */
const limit = (field: "cwd" | "branch" | "title"): number => cardSchema.shape[field].unwrap().maxLength!;
export const CARD_LIMITS = { cwd: limit("cwd"), branch: limit("branch"), title: limit("title") } as const;

/** The first `max` characters, none of them cut in half: a card with half a character in it cannot be sent. */
const cut = (text: string, max: number): string => [...text].slice(0, max).join("");

/** The branch checked out at `cwd`, from `.git/HEAD` in it or the nearest parent, or undefined. */
export async function readBranch(cwd: string): Promise<string | undefined> {
  let dir = resolve(cwd);
  for (;;) {
    const dotGit = join(dir, ".git");
    let head = await readText(join(dotGit, "HEAD")).catch(() => undefined);
    if (head === undefined) {
      // A worktree or submodule has a `.git` file naming the real git directory.
      const pointer = await readText(dotGit).catch(() => undefined);
      const m = pointer === undefined ? null : /^gitdir: (.+)$/m.exec(pointer);
      const named = m?.[1]!.trim();
      // Only a path on this computer is read.
      if (named !== undefined && !/^[\\/]{2}/.test(named)) {
        const gitdir = isAbsolute(named) ? named : join(dir, named);
        head = await readText(join(gitdir, "HEAD")).catch(() => undefined);
      }
    }
    if (head !== undefined) {
      const text = head.trim();
      const ref = /^ref: refs\/heads\/(.+)$/.exec(text);
      if (ref !== null) return cut(ref[1]!, CARD_LIMITS.branch);
      return /^[0-9a-f]{7,64}$/.test(text) ? `detached ${text.slice(0, 12)}` : undefined;
    }
    const up = dirname(dir);
    if (up === dir) return undefined;
    dir = up;
  }
}

/**
 * This session's card: its working directory (the base name, or the whole path when the mesh
 * shares cards in `full`) and branch, cut to the protocol limits. A session started in the home
 * directory shows no directory: its base name is usually the OS user name.
 */
export async function cardFor(cwd: string, full: boolean, home: string): Promise<Card> {
  const branch = await readBranch(cwd);
  const shown = full ? cwd : basename(resolve(cwd));
  return { ...(resolve(cwd) === resolve(home) ? {} : { cwd: cut(shown, CARD_LIMITS.cwd) }), ...(branch === undefined ? {} : { branch }) };
}

export function sameCard(a: Card | undefined, b: Card): boolean {
  return a !== undefined && a.cwd === b.cwd && a.branch === b.branch && a.title === b.title && a.poll?.every === b.poll?.every && a.poll?.busy === b.poll?.busy && a.client?.name === b.client?.name && a.client?.version === b.client?.version && sameWork(a.work, b.work);
}

/** The client a peer says it runs, for display beside its row: sanitized, a label only; nothing for an older client. */
export function clientLabel(client: ClientInfo | undefined): string {
  return client === undefined ? "" : `client=${sanitizeForDisplay(`${client.name}/${client.version}`).replace(/\s/g, "_")}`;
}

/** A card's fields for display in a peer row: sanitized, never trusted. */
export function cardLabel(card: Card | undefined): string {
  if (card === undefined) return "";
  const parts: string[] = [];
  if (card.cwd !== undefined) parts.push(`cwd=${sanitizeForDisplay(card.cwd).replace(/\s/g, "_")}`);
  if (card.branch !== undefined) parts.push(`branch=${sanitizeForDisplay(card.branch).replace(/\s/g, "_")}`);
  if (card.title !== undefined) parts.push(`title=${JSON.stringify(sanitizeForDisplay(card.title))}`);
  return parts.join(" ");
}
