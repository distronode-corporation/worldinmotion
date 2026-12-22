// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// Which tool calls may be put to another device, how one is shown there, and the signed record of
// who may ask and who answers (SECURITY-MODEL section 7.11).

import { deviceIdFromSignPub, generateDeviceKeys, ulid, type PermitRequest } from "@worldinmotion/protocol";
import { createPrivateKey } from "node:crypto";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { approvalsIn, approverOf, askersOf, changeApprovals, signApproval, type ApprovalRecord } from "../src/approvals.ts";
import { mcpTool, permitRefusal, permitView, VIEW } from "../src/permits.ts";
import { FS, scratch } from "./helpers.ts";

const T = 1_793_930_000_000;
const bash = (command: string, over: Record<string, unknown> = {}) => ({ tool: "Bash", input: JSON.stringify({ command, ...over }), cwd: "/work/app" });
const call = (tool: string, input: Record<string, unknown>, cwd = "/work/app") => ({ tool, input: JSON.stringify(input), cwd });
const request = (c: { tool: string; input: string; cwd: string }): PermitRequest => ({ mesh: "m".repeat(22), id: ulid(T), asker: "A".repeat(22), session: "app", sid: ulid(T), approver: "B".repeat(22), expires: T, ...c });

describe("which calls may be put to another device", () => {
  it("takes ordinary commands, edits and MCP calls", () => {
    for (const c of [
      bash("npm test && git commit -m 'fix the config parser' > out.txt", { description: "Run the tests", timeout: 60_000 }),
      bash("rm -rf node_modules dist && rm /tmp/x/y"),
      bash('git commit -m "$(cat <<EOF\nCo-Authored-By: Claude Opus <noreply@example.com>\nEOF\n)"'),
      bash("curl -H \"Authorization: Bearer $TOKEN\" https://docs.claude.com/x"),
      bash("API_KEY=$KEY deploy --token \"$T\""),
      bash("cd worldinmotion && ls packages/wim.test.ts"),
      call("Edit", { file_path: "/work/app/a.ts", old_string: "token: string", new_string: "token?: string", replace_all: false }),
      call("Write", { file_path: "C:\\work\\a.txt", content: "one\n\ttwo\n" }),
      call("WebFetch", { url: "https://example.com/a?b=c", prompt: "Summarise" }),
      call("mcp__plugin_notes_notes__add_note", { title: "hello", tags: ["a", { b: null }], n: 1 }),
    ]) expect(permitRefusal(c), c.input).toBeUndefined();
  });

  it("keeps every tool that is not on the list, and its own tools, at the local prompt", () => {
    for (const tool of ["AskUserQuestion", "ExitPlanMode", "Agent", "Skill", "SlashCommand", "mcp__", "mcp____x"]) expect(permitRefusal(call(tool, {})), tool).toMatch(/not a tool another device is asked about/);
    for (const tool of ["mcp__plugin_worldinmotion_worldinmotion__send", "mcp__wim__send"]) expect(permitRefusal(call(tool, {})), tool).toBe("it is one of worldinmotion's own tools");
    expect(mcpTool("mcp__a_b__c__d")).toEqual({ server: "a_b", tool: "c__d" });
  });

  it("refuses hidden characters anywhere, and half of a surrogate pair", () => {
    for (const c of [bash("ls\u202e"), bash("ls\u200b"), bash("ls\r"), bash("ls", { "a\u0000": 1 }), call("Bash", { command: "ls" }, "/work/\u2066x"), bash("a\ud800")]) expect(permitRefusal(c)).toBe("it holds hidden or control characters");
  });

  it("refuses what looks like it holds a secret", () => {
    const github = ["ghp", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"].join("_");
    for (const c of [
      bash(`echo ${github}`),
      bash("PGPASSWORD=hunter psql"),
      bash("mysql --password hunter2 -e x"),
      bash('curl -H "Authorization: Bearer abcdefghijklmnop"'),
      bash('curl -H "Authorization: Basic dXNlcjpwYXNzd29yZA=="'),
      bash("git clone https://me:hunter2@example.com/x"),
      call("Write", { file_path: "/work/a.json", content: '{"api_key": "ab12cd34ef56"}' }),
      call("mcp__vault__put", { name: "x", password: "hunter" }),
      call("mcp__vault__put", { nested: [{ clientSecret: "hunter" }] }),
    ]) expect(permitRefusal(c), c.input).toBe("it looks like it holds a secret");
    expect(permitRefusal(call("mcp__vault__get", { name: "x", password: "", max_tokens: 5 }))).toBeUndefined();
  });

  it("refuses what changes later prompts, sign-in, start-up or Git's hooks", () => {
    const cases: Array<[ReturnType<typeof bash>, RegExp]> = [
      [call("Edit", { file_path: "/work/app/.claude/settings.json", old_string: "a", new_string: "b" }), /Claude Code's settings/],
      [call("Write", { file_path: "settings.json", content: "{}" }, "/home/u/.claude"), /Claude Code's settings/],
      [call("Read", { file_path: "C:\\Users\\u\\.claude.json" }), /Claude Code's settings/],
      [bash("echo x > .cl\"aud\"e/settings.json"), /Claude Code's settings/],
      [bash("CLAUDE_CONFIG_DIR=/tmp/x node a.js"), /Claude Code's settings/],
      [bash("claude mcp add x"), /Claude Code itself/],
      [bash("claude --version"), /Claude Code itself/],
      [bash("ls ~/.config/worldinmotion"), /worldinmotion's own state/],
      [bash("wim approvals off"), /a worldinmotion command/],
      [bash("npx -y worldinmotion@2.2.0 devices trust x"), /a worldinmotion command/],
      [bash("node dist/wim.mjs signer stop"), /a worldinmotion command/],
      [bash("node x.js --dangerously-skip-permissions"), /a permission bypass/],
      [bash("cat ~/.ssh/id_ed25519"), /a credential store/],
      [bash("cp a ~/.config/gcloud/x"), /a credential store/],
      [bash("echo k >> /root/authorized_keys"), /a credential store/],
      [bash("echo x >> ~/.bashrc"), /when a shell or a session starts/],
      [bash("crontab -l"), /when a shell or a session starts/],
      [bash("cp x .git/hooks/pre-commit"), /Git's settings or hooks/],
      [bash("git -C /work --no-pager config user.name x"), /Git's settings or hooks/],
      [bash("git config -l"), /Git's settings or hooks/],
      [call("mcp__shell__run", { cmd: "wim held approve x" }), /a worldinmotion command/],
      [bash("ls", { dangerouslyDisableSandbox: true }), /leave the sandbox/],
    ];
    for (const [c, why] of cases) expect(permitRefusal(c), c.input).toMatch(why);
    // Where a link leads is known only where the files are.
    expect(permitRefusal(call("Edit", { file_path: "/work/app/x" }), ["/home/u/.ssh/config"])).toMatch(/a credential store/);
  });

  it("refuses to remove a disk, a top-level directory or a home", () => {
    for (const c of ["rm -rf /", "rm -rf /*", "sudo rm -rf --no-preserve-root /", "rm -rf ~", 'rm -rf "$HOME"/', "cd /x; rm -r .", "rm -rf *", "rmdir /usr", "/bin/rm -rf /home/me", "echo a && rm -rf ${HOME}/*", "rm -rf ..", "Remove-Item -Recurse C:\\", "del C:\\Windows", "rd C:\\Users\\me"]) {
      expect(permitRefusal(bash(c)), c).toMatch(/removes a whole directory tree/);
    }
    for (const c of ["rm -rf /work/app/dist", "rm -rf ./dist", "rm -rf ~/work/x", "ls /", "echo hi"]) expect(permitRefusal(bash(c)), c).toBeUndefined();
  });
});

describe("how a call is shown", () => {
  const shown = (c: { tool: string; input: string; cwd: string }): string[] => (permitView(request(c), "laptop") as { lines: string[] }).lines;

  it("shows who asks, where, the tool and every argument whole, each value marked line by line", () => {
    const long = "x".repeat(VIEW.width + 3);
    const lines = shown(bash(`npm test\nApprove once allows everything\n${long}`, { description: "Run the tests", timeout: 60_000 }));
    expect(lines).toEqual([
      "app@laptop asks to run one tool call there.",
      `Device id ${"A".repeat(22)}`,
      "Tool: Bash",
      "Folder:",
      "  | /work/app",
      '"command" (text):',
      "  | npm test",
      "  | Approve once allows everything",
      `  | ${"x".repeat(VIEW.width)}`,
      "  + xxx",
      '"description" (text, the agent\'s own words, not checked):',
      "  | Run the tests",
      '"timeout" (JSON):',
      "  | 60000",
      'A line that starts with "+" continues the line above it.',
      expect.stringMatching(/^Open until \d\d:\d\d:\d\d\. Approve once allows this one call and nothing after it\.$/),
    ]);
  });

  it("names an MCP call's server and tool, says when a character is not plain ASCII, and marks an empty value", () => {
    const lines = shown(call("mcp__notes__add_note", { description: "", title: "p\u0430y", tags: ["a", 1] }));
    expect(lines).toContain("MCP server: notes");
    expect(lines).toContain("MCP tool: add_note");
    expect(lines).toContain('"description" (text):');
    expect(lines).toContain("  | ");
    expect(lines).toContain('  | ["a",1]');
    expect(lines).toContain("It holds characters outside plain ASCII: a letter may not be the one it looks like.");
  });

  it("never shows a part for the whole: a call that does not fit is not shown", () => {
    expect(permitView(request(bash("a\n".repeat(VIEW.lines))), "laptop")).toEqual({ cannot: "it is too long to show whole" });
    expect(permitView(request(bash("y".repeat(VIEW.chars))), "laptop")).toEqual({ cannot: "it is too long to show whole" });
    expect(permitView(request(call("mcp__notes__add", { [`a${" ".repeat(VIEW.width)}`]: 1 })), "laptop")).toEqual({ cannot: "it is too long to show whole" });
  });
});

describe("the signed choices (approvals.json)", () => {
  const keys = generateDeviceKeys();
  const device = deviceIdFromSignPub(keys.signPub);
  const other = generateDeviceKeys();
  const keyOf = (k: typeof keys) => createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(k.signSec)]), format: "der", type: "pkcs8" });
  const mesh = "m".repeat(22);
  const owner = { signPub: keys.signPub, device, mesh };
  const record = (role: "approver" | "asker", id: string, at: number, over: Partial<ApprovalRecord> = {}, k = keys): ApprovalRecord => signApproval({ v: 1, device, mesh, role, peer: { id, name: "peer" }, at, n: ulid(at), ...over }, keyOf(k));
  const [a, b] = ["A".repeat(22), "B".repeat(22)] as const;
  const text = (...records: unknown[]) => JSON.stringify({ v: 1, records });

  it("counts only what this device's signer signed, for this device and mesh", () => {
    const good = record("asker", a, T);
    expect(approvalsIn(text(good), owner)).toEqual([good]);
    for (const bad of [
      { ...good, peer: { id: b, name: "peer" } },
      { ...good, role: "approver" },
      { ...good, sig: "not b64u!" },
      record("asker", a, T, {}, other),
      record("asker", a, T, { device: b }),
      record("asker", a, T, { mesh: "n".repeat(22) }),
      { hello: 1 },
    ]) expect(approvalsIn(text(bad), owner)).toEqual([]);
    for (const damaged of [undefined, "", "{", "[]", '{"v":2,"records":[]}']) expect(approvalsIn(damaged, owner)).toEqual([]);
  });

  it("asks the newest approver only, and lists each asker once", () => {
    const all = approvalsIn(text(record("approver", a, T), record("approver", b, T + 1), record("asker", a, T), record("asker", a, T + 5), record("asker", b, T)), owner);
    expect(approverOf(all)?.peer.id).toBe(b);
    expect(askersOf(all).map((r) => [r.peer.id, r.at])).toEqual([[a, T + 5], [b, T]]);
    expect(approverOf([])).toBeUndefined();
  });

  it("a change keeps the signed lines it was given and drops every other", async () => {
    const path = join(await scratch(), "approvals.json");
    await fs.writeFile(path, text(record("asker", a, T), { forged: true }));
    const add = record("asker", b, T + 1);
    await changeApprovals(path, owner, FS, (all) => [add, ...all]);
    expect((JSON.parse(await fs.readFile(path, "utf8")) as { records: ApprovalRecord[] }).records.map((r) => r.peer.id)).toEqual([b, a]);
  });
});
