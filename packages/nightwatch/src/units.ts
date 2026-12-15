// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// Service definitions for `wim night-watch run`: printed by `units` for the person to review and
// install, and written by `service install` (service.ts) with its mark.

export const LAUNCHD_LABEL = "dev.worldinmotion.night-watch";

const xml = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** A launchd agent (~/Library/LaunchAgents/<label>.plist): started at login, restarted when it exits. */
export function launchdPlist(argv: readonly string[], logPath: string, mark?: string): string {
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">`,
    `<plist version="1.0">`,
    ...(mark === undefined ? [] : [`<!-- ${mark} -->`]),
    `<!-- On macOS, list the keychain source first in the config's secrets. A launch agent's PATH`,
    `     (/usr/bin:/bin:/usr/sbin:/sbin) has no gcloud, so a gsm source needs "gcloud" set to its`,
    `     absolute path, and a gcloud login that expires overnight fails every read when it counts. -->`,
    `<dict>`,
    `  <key>Label</key><string>${LAUNCHD_LABEL}</string>`,
    `  <key>ProgramArguments</key>`,
    `  <array>`,
    ...argv.map((a) => `    <string>${xml(a)}</string>`),
    `  </array>`,
    `  <key>RunAtLoad</key><true/>`,
    `  <key>KeepAlive</key><true/>`,
    `  <key>ThrottleInterval</key><integer>30</integer>`,
    `  <key>StandardOutPath</key><string>${xml(logPath)}</string>`,
    `  <key>StandardErrorPath</key><string>${xml(logPath)}</string>`,
    `</dict>`,
    `</plist>`,
  ].join("\n");
}

/** A word systemd's ExecStart reads as one argument: quoted, with `\`, `"`, `%` and `$` escaped. */
export const systemdWord = (a: string): string => `"${a.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%").replace(/\$/g, "$$$$")}"`;

/** A systemd user service (~/.config/systemd/user/wim-night-watch.service). */
export function systemdUnit(argv: readonly string[], mark?: string): string {
  return [
    ...(mark === undefined ? [] : [`# ${mark}`]),
    "[Unit]",
    "Description=wim night watch",
    "After=network-online.target",
    "Wants=network-online.target",
    "",
    "[Service]",
    `ExecStart=${argv.map(systemdWord).join(" ")}`,
    "Restart=always",
    "RestartSec=30",
    // The installed one (marked) runs in the default wim home install checked, whatever the user
    // manager's environment; a printed one is for a person to give their own (Environment=).
    ...(mark === undefined ? [] : ["UnsetEnvironment=WIM_HOME CLAUDE_CONFIG_DIR XDG_CONFIG_HOME"]),
    "",
    "[Install]",
    "WantedBy=default.target",
  ].join("\n");
}
