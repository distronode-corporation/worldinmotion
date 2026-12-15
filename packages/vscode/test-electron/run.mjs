// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// Integration smoke test: launches a downloaded VS Code with this extension, pointed at the fake
// events process (test/fixtures/fake-wim.mjs), and runs suite.cjs inside it, then callers.cjs with
// a second extension (test-electron/caller) calling every command, then setup.cjs on a device in
// no mesh yet. Build first (`npm run bundle -w worldinmotion`); on Linux without a
// display, run under `xvfb-run -a`.
//
//   WIM_VSCODE_TEST_CACHE  where VS Code is downloaded (default: <package>/.vscode-test)
//   WIM_VSCODE_VERSION     the VS Code version to test against (default below)
//   WIM_VSCODE_ARGS        more VS Code arguments, space separated (say --ozone-platform=x11)

import { runTests } from "@vscode/test-electron";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Run from a terminal inside VS Code, the environment carries that window's variables:
// ELECTRON_RUN_AS_NODE would start the test build as plain Node, and VSCODE_IPC_HOOK and the
// other VSCODE_* variables point at the running instance. The test instance gets none of them.
for (const key of Object.keys(process.env)) {
  if (key === "ELECTRON_RUN_AS_NODE" || key.startsWith("VSCODE_")) delete process.env[key];
}

const here = dirname(fileURLToPath(import.meta.url));
const pkg = join(here, "..");
const fixture = join(pkg, "test", "fixtures", "fake-wim.mjs");
const work = mkdtempSync(join(tmpdir(), "wim-vscode-smoke-"));
const user = join(work, "user");
mkdirSync(join(user, "User"), { recursive: true });
// User settings: the extension runs the fake instead of the bundled client.
writeFileSync(join(user, "User", "settings.json"), JSON.stringify({ "worldinmotion.wimPath": fixture, "worldinmotion.notifyOnMessage": false, "security.workspace.trust.enabled": false }));
// A folder to open, so the client's card should carry it as its working directory.
const folder = join(work, "project");
mkdirSync(folder);

/** One VS Code run of `suite` against the fake client in `scenario`, with a request log of its own; `also`: more extensions to load beside this one. */
async function pass(suite, scenario, also = []) {
  const log = join(work, `requests-${scenario}.log`);
  writeFileSync(log, "");
  return runTests({
    version: process.env.WIM_VSCODE_VERSION ?? "1.144.1",
    cachePath: process.env.WIM_VSCODE_TEST_CACHE ?? join(pkg, ".vscode-test"),
    extensionDevelopmentPath: also.length === 0 ? pkg : [pkg, ...also],
    extensionTestsPath: join(here, suite),
    extensionTestsEnv: { WIM_FAKE_LOG: log, WIM_SMOKE_FOLDER: folder, WIM_FAKE_SCENARIO: scenario },
    launchArgs: [folder, "--user-data-dir", user, "--extensions-dir", join(work, "extensions"), "--disable-extensions", "--skip-welcome", "--skip-release-notes", "--disable-gpu", ...(process.env.WIM_VSCODE_ARGS ?? "").split(" ").filter((a) => a !== "")],
  });
}

let code = 1;
try {
  code = await pass("suite.cjs", "default");
  if (code === 0) code = await pass("callers.cjs", "default", [join(here, "caller")]);
  if (code === 0) code = await pass("setup.cjs", "setup");
} catch (e) {
  console.error(`smoke test failed: ${e instanceof Error ? e.message : String(e)}`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
process.exit(code);
