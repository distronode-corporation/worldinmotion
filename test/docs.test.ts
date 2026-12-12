// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { describe, expect, it } from "vitest";
import { commandUsage, USAGE } from "../packages/client/src/cli.ts";
import { HOSTED_TOOLS, PUBLIC_TOOLS } from "../packages/client/src/mcp.ts";

// The documentation set (docs/README.md is its index) against the code it describes, so a page
// cannot drift from the build it ships with:
//
// - every relative link in the repository's Markdown names a file that exists, and every #anchor
//   a heading in it;
// - docs/cli.md holds `wim help <command>` for every command, and a row for every flag the CLI
//   takes, naming exactly the commands that take it;
// - docs/mcp-tools.md holds every MCP tool with its description and parameters, as the server
//   advertises them;
// - docs/configuration.md names every WIM_* variable the code reads, and no other.
//
// The generated parts are written, not typed: after changing the CLI or a tool, run
//   WIM_UPDATE_DOCS=1 npx vitest run test/docs.test.ts
// and fill in the meaning of any new flag row it marks TODO.
const root = join(import.meta.dirname, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const update = process.env["WIM_UPDATE_DOCS"] === "1";

/** The text between a generated block's markers, written in place when updating. */
function generated(path: string, name: string, want: string): { have: string; want: string } {
  const open = `<!-- generated:${name} (WIM_UPDATE_DOCS=1 npx vitest run test/docs.test.ts) -->\n`;
  const close = `<!-- /generated:${name} -->`;
  const text = read(path);
  const start = text.indexOf(open);
  const end = text.indexOf(close);
  if (start === -1 || end < start) throw new Error(`${path}: no generated:${name} block`);
  const have = text.slice(start + open.length, end);
  if (update && have !== want) writeFileSync(join(root, path), text.slice(0, start + open.length) + want + text.slice(end));
  return { have: update ? want : have, want };
}

describe("relative links in the repository's Markdown", () => {
  const tracked = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "*.md"], { cwd: root, encoding: "utf8" })
    .split("\0")
    .filter((f) => f !== "" && existsSync(join(root, f)))
    // The changelog keeps each release's links as they were.
    .filter((f) => f !== "CHANGELOG.md" && !f.includes("node_modules/"));

  /** GitHub's anchor for each heading of a Markdown file, outside code blocks. */
  const anchors = (path: string): Set<string> => {
    const seen = new Map<string, number>();
    const out = new Set<string>();
    let fenced = false;
    for (const line of readFileSync(join(root, path), "utf8").split("\n")) {
      if (line.startsWith("```")) fenced = !fenced;
      const m = fenced ? null : /^#{1,6} (.*)$/.exec(line);
      if (m === null) continue;
      const slug = m[1]!.trim().toLowerCase().replace(/[^\p{L}\p{N}_\- ]/gu, "").replace(/ /g, "-");
      const n = seen.get(slug) ?? 0;
      seen.set(slug, n + 1);
      out.add(n === 0 ? slug : `${slug}-${n}`);
    }
    return out;
  };

  it("covers the docs and every README", () => {
    expect(tracked).toContain("docs/README.md");
    expect(tracked).toContain("README.md");
    expect(tracked.length).toBeGreaterThan(30);
  });

  for (const file of tracked) {
    it(`${file} links only to files and headings that exist`, () => {
      const text = read(file).replace(/```[\s\S]*?```/g, "").replace(/`[^`\n]*`/g, "");
      const broken: string[] = [];
      for (const [, link] of text.matchAll(/\]\(([^)\s]+)\)/g)) {
        if (/^[a-z][a-z0-9+.-]*:/i.test(link!)) continue;
        const [path, anchor] = link!.split("#") as [string, string | undefined];
        const target = path === "" ? file : normalize(join(dirname(file), path));
        if (!existsSync(join(root, target))) broken.push(`${link}: no such file`);
        else if (anchor !== undefined && target.endsWith(".md") && !anchors(target).has(anchor)) broken.push(`${link}: no such heading`);
      }
      expect(broken).toEqual([]);
    });
  }
});

describe("docs/cli.md", () => {
  const source = read("packages/client/src/cli.ts");
  /** COMMAND_FLAGS and COMMON_FLAGS as cli.ts declares them: the flags each command takes. */
  const table = source.slice(source.indexOf("const COMMAND_FLAGS"), source.indexOf("\n};", source.indexOf("const COMMAND_FLAGS")));
  const takes = new Map([...table.matchAll(/^ {2}"?([a-z0-9-]+)"?: \[([^\]]*)\]/gm)].map((m) => [m[1]!, [...m[2]!.matchAll(/"([a-z-]+)"/g)].map((f) => f[1]!)]));
  const common = [.../const COMMON_FLAGS = \[([^\]]*)\]/.exec(source)![1]!.matchAll(/"([a-z-]+)"/g)].map((f) => f[1]!);
  /** Every command USAGE names, in its order: the word after `wim ` at a line's start or after `| `. */
  const commands = [...new Set(USAGE.split("\n").flatMap((l) => l.trim().split("| ").flatMap((form) => (/^wim ([a-z][a-z0-9-]*)/.exec(form) ?? []).slice(1))))];

  /**
   * The usage lines for one command, as `commandUsage` in cli.ts builds them. cli.ts refuses names
   * with digits, so `wim help a2a` answers "no command"; this copy accepts them so `a2a` is listed.
   */
  const usageOf = (command: string): string | undefined => {
    const needle = `wim ${command}`;
    const lines = USAGE.split("\n").filter((l) => l.trim().split("| ").some((form) => form === needle || form.startsWith(`${needle} `)));
    return lines.length === 0 ? undefined : lines.map((l) => l.trim()).join("\n");
  };

  it("finds the CLI's commands and flags", () => {
    expect(commands).toContain("setup");
    expect(commands).toContain("a2a");
    expect(takes.get("a2a")).toEqual(["as", "take"]);
    for (const c of commands) expect(usageOf(c), c).toBeDefined();
    for (const c of commands.filter((c) => /^[a-z-]+$/.test(c))) expect(usageOf(c)).toBe(commandUsage(c));
    expect(commands).toContain("agent");
    expect(takes.get("send")).toContain("wait-idle");
    expect(common).toEqual(["mesh", "help"]);
  });

  it("holds `wim help <command>` for every command", () => {
    const want = commands.map((c) => `### \`wim ${c}\`\n\n\`\`\`text\n${usageOf(c)!}\n\`\`\`\n`).join("\n");
    const block = generated("docs/cli.md", "commands", want);
    expect(block.have).toBe(block.want);
  });

  it("has one row for every flag, naming exactly the commands that take it, and a meaning for each", () => {
    const flags = new Map<string, string>();
    for (const f of common) flags.set(f, "every command");
    for (const [command, list] of takes) for (const f of list) if (!common.includes(f)) flags.set(f, [...(flags.get(f)?.split(", ") ?? []), command].sort().join(", "));
    const path = "docs/cli.md";
    const rows = (text: string) => new Map([...text.matchAll(/^\| `--([a-z-]+)` \| ([^|]+) \| (.*) \|$/gm)].map((m) => [m[1]!, { commands: m[2]!.trim(), meaning: m[3]!.trim() }]));
    const have = rows(read(path));
    const want = [...flags.keys()]
      .sort()
      .map((f) => `| \`--${f}\` | ${flags.get(f)!} | ${have.get(f)?.meaning ?? "TODO"} |`)
      .join("\n");
    const block = generated(path, "flags", `| flag | commands | meaning |\n|---|---|---|\n${want}\n`);
    expect(block.have).toBe(block.want);
    expect(block.have).not.toContain("| TODO |");
  });
});

describe("docs/mcp-tools.md", () => {
  type Schema = { type?: string; enum?: string[]; anyOf?: Schema[]; items?: Schema; minimum?: number; maximum?: number; minLength?: number; maxLength?: number; minItems?: number; description?: string };
  const type = (s: Schema): string => {
    if (s.anyOf !== undefined) return s.anyOf.map(type).join(", or ");
    if (s.enum !== undefined) return s.enum.map((v) => `\`${v}\``).join(" \\| ");
    if (s.type === "array") return `list of ${type(s.items!)}${s.minItems === undefined ? "" : ` (at least ${s.minItems})`}`;
    const range = s.minimum !== undefined && s.maximum !== undefined ? ` ${s.minimum} to ${s.maximum}` : s.minimum !== undefined ? ` from ${s.minimum}` : "";
    const length = s.maxLength !== undefined ? ` (${s.minLength ?? 0} to ${s.maxLength} characters)` : s.minLength !== undefined ? " (not empty)" : "";
    return `${s.type!}${range}${length}`;
  };

  it("holds every tool the MCP server offers, with its description and parameters", () => {
    const want = PUBLIC_TOOLS.map((t) => {
      const schema = t.inputSchema as { properties: Record<string, Schema>; required?: string[] };
      const params = Object.entries(schema.properties).map(([name, s]) => `| \`${name}\` | ${type(s)} | ${schema.required?.includes(name) === true ? "yes" : "no"} | ${s.description ?? ""} |`);
      return `### \`${t.name}\`\n\n${t.description}\n\n| parameter | type | required | notes |\n|---|---|---|---|\n${params.join("\n")}\n`;
    }).join("\n");
    const hosted = `A hosted session (\`wim run\`) is offered only ${HOSTED_TOOLS.map((t) => `\`${t}\``).join(", ")}.\n`;
    const block = generated("docs/mcp-tools.md", "tools", `${want}\n${hosted}`);
    expect(block.have).toBe(block.want);
  });
});

describe("docs/configuration.md", () => {
  /** Every file under a directory, as repository paths. */
  const walk = (dir: string): string[] =>
    readdirSync(join(root, dir), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]));
  const names = (text: string) => new Set([...text.matchAll(/\bWIM_[A-Z0-9_]+\b/g)].map((m) => m[0]).filter((n) => !n.endsWith("_")));
  const code = [
    ...readdirSync(join(root, "packages")).flatMap((p) => (existsSync(join(root, "packages", p, "src")) ? walk(join("packages", p, "src")) : [])),
    ...walk("packaging").filter((f) => !f.endsWith(".md")),
  ];
  const read_ = new Set(code.flatMap((f) => [...names(read(f))]));
  const doc = read("docs/configuration.md");
  const documented = new Set([...doc.matchAll(/`(WIM_[A-Z0-9_]+)`/g)].map((m) => m[1]!));

  it("finds the variables the code reads", () => {
    for (const n of ["WIM_HOME", "WIM_NAME", "WIM_RELAY_URLS", "WIM_ALERTS_TOKEN", "WIM_CI_RECIPIENT"]) expect(read_).toContain(n);
  });

  it("names every WIM_ variable the code and the CI senders read", () => {
    expect([...read_].filter((n) => !documented.has(n)).sort()).toEqual([]);
  });

  it("names none the code does not read", () => {
    expect([...documented].filter((n) => !read_.has(n)).sort()).toEqual([]);
  });
});
