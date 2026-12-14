// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";
import { LAUNCHD_LABEL, launchdPlist, systemdUnit, systemdWord } from "../src/units.ts";

describe("units", () => {
  it("writes a launchd plist with every argument escaped", () => {
    const p = launchdPlist(["/usr/bin/node", "/a b/wim.mjs", "night-watch", "run", "/c/<&\">.json"], "/l/x.log");
    expect(p).toContain(`<key>Label</key><string>${LAUNCHD_LABEL}</string>`);
    expect(p).toContain("<string>/a b/wim.mjs</string>");
    expect(p).toContain("<string>/c/&lt;&amp;&quot;&gt;.json</string>");
    expect(p).toContain("<key>StandardOutPath</key><string>/l/x.log</string>");
    expect(p).toContain("<key>KeepAlive</key><true/>");
  });

  it("writes a systemd user service with each argument one quoted word", () => {
    expect(systemdWord('a "b" \\ 50% $HOME')).toBe('"a \\"b\\" \\\\ 50%% $$HOME"');
    const u = systemdUnit(["/usr/bin/node", "/w/wim.mjs", "night-watch", "run", "/c/nw.json"]);
    expect(u).toContain('ExecStart="/usr/bin/node" "/w/wim.mjs" "night-watch" "run" "/c/nw.json"');
    expect(u).toContain("Restart=always");
    expect(u).toContain("WantedBy=default.target");
  });
});
