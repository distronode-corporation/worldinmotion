// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

/**
 * Runs the smoke test's passes in order and returns the runner's exit status: each pass only once
 * every one before it exited 0, and the first that exits otherwise or rejects stops the run. A
 * rejection is a failure (1) whatever an earlier pass returned, so a later pass that cannot start
 * or crashes never leaves the run green.
 *
 * @param {ReadonlyArray<() => Promise<number>>} passes
 * @param {(line: string) => void} [log]
 * @returns {Promise<number>}
 */
export async function runPasses(passes, log = (line) => console.error(line)) {
  let code = 0;
  try {
    for (const pass of passes) {
      code = await pass();
      if (code !== 0) return code;
    }
  } catch (e) {
    log(`smoke test failed: ${e instanceof Error ? e.message : String(e)}`);
    code = 1;
  }
  return code;
}
