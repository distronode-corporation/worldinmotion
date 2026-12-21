// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    // The VS Code extension imports `vscode`, which only exists inside VS Code; its tests run
    // against a typed fake of the parts it uses.
    alias: [{ find: /^vscode$/, replacement: fileURLToPath(new URL("./packages/vscode/test/fake-vscode.ts", import.meta.url)) }],
  },
  test: {
    include: ["packages/*/test/**/*.test.ts", "test/**/*.test.ts"],
    // The Cloudflare relay's tests run inside the Workers runtime with their own config.
    exclude: ["**/node_modules/**", "packages/relay-cloudflare/**"],
    // One scratch directory per run for the client tests' scratch(), removed when the run ends.
    globalSetup: ["packages/client/test/scratch-setup.ts"],
    // The client's writes skip the flush to disk in tests (see the file).
    setupFiles: ["packages/client/test/fast-flush.ts"],
    // windows-2025 runners are slower at file and socket work (antivirus scans each new file), and
    // different relay and client tests ran past the 5 s default from run to run there.
    testTimeout: process.platform === "win32" ? 20_000 : 5_000,
    coverage: {
      provider: "v8",
      include: ["packages/*/src/**/*.ts"],
      // A bin.ts (or bin-<name>.ts) only wires process.env and signals to a tested entry point;
      // test/bin-files.test.ts keeps each one that small, so excluding them hides no logic.
      exclude: [
        "packages/relay-cloudflare/**",
        "packages/*/src/bin.ts",
        "packages/*/src/bin-*.ts",
        // The privileged runner's system layer runs only as root on Linux (systemd scopes, /proc): its
        // system-facing files are tested, and held to 100%, on the Linux jobs only.
        ...(process.platform === "linux" ? [] : ["packages/agent/src/privileged/system.ts", "packages/agent/src/privileged/jobscope.ts"]),
        // The CLI runner and its live check start a CLI in its own process group and stop it with
        // POSIX signals; `wim agent install` refuses Windows. Their real process layer is tested,
        // and held to 100%, on Linux and macOS; their logic is tested on Windows too.
        // `wim agent install --cli` makes a service on Linux and macOS only (workerservice.ts).
        ...(process.platform === "win32" ? ["packages/agent/src/cli-runner.ts", "packages/agent/src/live-check.ts", "packages/client/src/workerservice.ts"] : []),
      ],
      reporter: ["text", "json-summary"],
      // Every package is held to 100% on all four metrics, per file: each line and branch is
      // exercised by a test, and unreachable code is deleted rather than excluded.
      thresholds: {
        perFile: true,
        lines: 100,
        branches: 100,
        functions: 100,
        statements: 100,
      },
    },
  },
});
