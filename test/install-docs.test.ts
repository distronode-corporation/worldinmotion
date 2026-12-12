// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { commandUsage } from "../packages/client/src/cli.ts";
import { SETUP_COMMANDS } from "../packages/client/src/setup.ts";

// From 1.0 the VS Code extension is published as a release, so every documented install command
// is the plain one: `--pre-release` would keep a person on the pre-release track, where every
// version before 1.0 is. Each page that gives the command says how to leave that track.
const repo = join(import.meta.dirname, "..");
const pages = ["docs/install.md", "packages/vscode/README.md"];
const command = /code --install-extension distronode\.worldinmotion(@[^\s`]+)?(?<rest>[^`\n]*)/g;

describe("VS Code install commands in the docs", () => {
  for (const page of pages) {
    const text = readFileSync(join(repo, page), "utf8");
    const found = [...text.matchAll(command)];

    it(`${page} gives the command`, () => {
      expect(found.length).toBeGreaterThan(0);
    });

    it(`${page} never names the pre-release track or a version`, () => {
      for (const m of found) {
        expect(m[1]).toBeUndefined();
        expect(m.groups!["rest"]).not.toMatch(/--pre-release/);
      }
    });

    it(`${page} says how to leave the pre-release track, and no longer that it is the only one`, () => {
      expect(text).toMatch(/Switch to\s+Release Version/);
      expect(text).not.toMatch(/published as a\s+pre-release only/);
    });
  }
});

// `wim setup` (README, Quick start, and docs/first-run.md, "With `wim setup`") runs these commands
// for the person; the first run names the same ones, and every `wim` command either part names exists.
describe("the README's quick start and the first run's `wim setup` walk-through", () => {
  const readme = readFileSync(join(repo, "README.md"), "utf8");
  const text = readFileSync(join(repo, "docs/first-run.md"), "utf8");
  const between = (doc: string, from: string, to: string): string => {
    const start = doc.indexOf(from);
    return start === -1 ? "" : doc.slice(start, doc.indexOf(to, start));
  };
  const quick = between(readme, "## Quick start: `wim setup`", "## Documentation");
  const guided = between(text, "## With `wim setup`", "## By hand");
  const wimCommands = (part: string): string[] => [...part.matchAll(/`wim ([a-z-]+)/g)].map((m) => m[1]!);

  it("comes before the first run, whose manual path stays under By hand", () => {
    expect(quick.length).toBeGreaterThan(0);
    expect(guided.length).toBeGreaterThan(0);
    expect(readme).toContain("[First run](docs/first-run.md)");
    expect(text.indexOf("## With `wim setup`")).toBeLessThan(text.indexOf("## By hand"));
    expect(text.slice(text.indexOf("## By hand"))).toContain("### 2. Create the mesh, on the first machine");
  });

  it("starts with `npx worldinmotion setup`, with the global install as the alternative", () => {
    expect(/```sh\n([^\n]*)\n/.exec(quick)![1]).toBe("npx worldinmotion setup");
    expect(quick).toContain("install `wim` first ([Install](docs/install.md)");
    expect(quick).toContain("`npx worldinmotion setup <code>`");
    expect(guided).toContain("`npm install --global worldinmotion@<version>`");
  });

  it("names the commands wim setup runs, exactly", () => {
    for (const c of SETUP_COMMANDS) expect(guided.replace(/\s+/g, " ")).toContain(c);
  });

  it("names only wim commands that exist, and wim help setup and recovery show --wait give them", () => {
    expect(wimCommands(quick)).toContain("setup");
    expect(wimCommands(guided)).toContain("invite");
    for (const c of [...wimCommands(quick), ...wimCommands(guided)]) expect(commandUsage(c)).toBeDefined();
    expect(commandUsage("setup")).toBe("wim setup [<invite code>] [--name <device>] [--relay <url>] [--key-env NAME]");
    expect(commandUsage("recovery")).toContain("wim recovery show [--wait]");
    expect(text).toContain("`wim recovery show --wait`");
  });
});
