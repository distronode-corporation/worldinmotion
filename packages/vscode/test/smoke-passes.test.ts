// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// The VS Code smoke test's pass sequencing (test-electron/passes.mjs): CI gates on the runner's
// exit status, so a pass that rejects must fail the run even after an earlier pass exited 0.

import { describe, expect, it } from "vitest";

type RunPasses = (passes: ReadonlyArray<() => Promise<number>>, log?: (line: string) => void) => Promise<number>;
const passesUrl: string = new URL("../test-electron/passes.mjs", import.meta.url).href;
const { runPasses } = (await import(passesUrl)) as { runPasses: RunPasses };

describe("the smoke test's passes", () => {
  it("exit 0 only when every pass exited 0, in order", async () => {
    const ran: string[] = [];
    const ok = (name: string) => async () => (ran.push(name), 0);
    expect(await runPasses([ok("suite"), ok("callers"), ok("setup")])).toBe(0);
    expect(ran).toEqual(["suite", "callers", "setup"]);
  });

  it("stop at the first pass that exits otherwise, with its status", async () => {
    const ran: string[] = [];
    expect(await runPasses([async () => (ran.push("suite"), 0), async () => (ran.push("callers"), 3), async () => (ran.push("setup"), 0)])).toBe(3);
    expect(ran).toEqual(["suite", "callers"]);
  });

  it("fail the run when a later pass rejects after an earlier one exited 0, and say why", async () => {
    const lines: string[] = [];
    const ran: string[] = [];
    const code = await runPasses(
      [
        async () => (ran.push("suite"), 0),
        async () => {
          ran.push("callers");
          throw new Error("Test run failed with code 1");
        },
        async () => (ran.push("setup"), 0),
      ],
      (line) => lines.push(line),
    );
    expect(code).toBe(1);
    expect(ran).toEqual(["suite", "callers"]);
    expect(lines).toEqual(["smoke test failed: Test run failed with code 1"]);
    expect(await runPasses([() => Promise.reject("no VS Code")], (line) => lines.push(line))).toBe(1);
    expect(lines.at(-1)).toBe("smoke test failed: no VS Code");
  });
});
