// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// The vitest globalSetup that gives the client tests one scratch directory per run (#315).
// helpers.ts `scratch()` makes each test's directories inside it, and the teardown removes it
// once every test file has finished, so repeated runs no longer fill the temp directory, and
// two runs at once never share a parent. WIM_KEEP_SCRATCH=1 keeps it, to look at after a failure.

import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

declare module "vitest" {
  export interface ProvidedContext {
    /** This run's scratch directory, made by scratch-setup.ts. */
    wimClientScratch: string;
  }
}

/** What the setup uses of vitest's TestProject. */
export type Provider = { provide(key: "wimClientScratch", value: string): void };

/** What the setup reads and does beside the project; vitest passes none, and tests pass their own. */
export type SetupDeps = { env: NodeJS.ProcessEnv; say: (line: string) => void; remove: (dir: string) => Promise<void> };

const REAL: SetupDeps = { env: process.env, say: console.warn, remove: (dir) => rm(dir, { recursive: true, force: true }) };

export default async function setup(project: Provider, deps: SetupDeps = REAL): Promise<() => Promise<void>> {
  const { env, say, remove } = deps;
  // A short name: a socket under it (secretout.ts puts one in a wim home) must stay under the
  // 104-byte path limit of macOS, whose temp directory is already long.
  // WIM_TEST_TMP may name a directory that does not exist yet: it is made first.
  const root = env["WIM_TEST_TMP"] || tmpdir();
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, "wim-ct-"));
  project.provide("wimClientScratch", dir);
  return async () => {
    if (env["WIM_KEEP_SCRATCH"] === "1") {
      say(`the client tests' scratch directories are kept in ${dir} (WIM_KEEP_SCRATCH=1)`);
      return;
    }
    // A directory that cannot be removed (a file still open on Windows, say) is reported, not
    // failed on: every test has finished by now, and it is only left behind as before.
    await remove(dir).catch((error: unknown) => say(`could not remove the client tests' scratch directory ${dir}: ${(error as Error).message}`));
  };
}
