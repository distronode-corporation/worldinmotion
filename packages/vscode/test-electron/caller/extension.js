// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// Test-only: a second extension, as any other installed extension could be. It calls the
// worldinmotion commands it is given through VS Code's command API, the one way another extension
// can reach them, with whatever arguments it likes. test-electron/callers.cjs drives it.

const vscode = require("vscode");

exports.activate = () => ({
  /** Runs `command` with `args`; a command that throws is reported, not fatal. */
  async call(command, ...args) {
    try {
      await vscode.commands.executeCommand(command, ...args);
      return "ok";
    } catch (e) {
      return `threw: ${e instanceof Error ? e.message : String(e)}`;
    }
  },
});
