// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// Which tool calls may be put to the person at another device, and how the signer there shows one
// (SPEC section 12, permit; SECURITY-MODEL section 7.11). Both devices apply these rules: the
// asking one so a call they refuse never leaves it, the approving one's signer so it signs nothing
// it would not show whole. A call refused here keeps its local prompt.
//
// Matching text is a seat belt, not a wall: a script can do what its command line does not say.

import { findSecrets, sanitizeForDisplay, type PermitRequest } from "@worldinmotion/protocol";
import { CREDENTIAL_DIRS, CREDENTIAL_FILES } from "./files.ts";

/** The built-in tools a request may be for. Questions, plans and modes are not calls to approve, and any other tool stays local. */
export const PERMIT_TOOLS: ReadonlySet<string> = new Set(["Bash", "PowerShell", "Edit", "Write", "NotebookEdit", "Read", "Glob", "Grep", "WebFetch", "WebSearch"]);

/** An MCP tool as Claude Code names it: `mcp__<server>__<tool>`; the server's name may hold single underscores. */
export function mcpTool(tool: string): { server: string; tool: string } | undefined {
  const m = /^mcp__(.+?)__(.+)$/.exec(tool);
  return m === null ? undefined : { server: m[1]!, tool: m[2]! };
}

/** The most lines, characters per line and characters a dialog shows. A call that needs more stays at the local prompt. */
export const VIEW = { lines: 36, width: 56, chars: 2_600 };

/** Names no remote yes covers, wherever they stand as a whole path part: they change what the person is asked next, or who can sign in. */
const GUARDED: ReadonlyArray<readonly [what: string, names: readonly string[]]> = [
  ["Claude Code's settings", [".claude", ".claude.json", ".mcp.json", "managed-settings.json", "managed-mcp.json", "claude_config_dir"]],
  ["worldinmotion's own state", [".config/worldinmotion", "wim_home"]],
  ["a credential store", [...CREDENTIAL_DIRS.map((d) => d.replaceAll("\\", "/").toLowerCase()), ...CREDENTIAL_FILES, "authorized_keys"]],
  [
    "what runs when a shell or a session starts",
    [".bashrc", ".bash_profile", ".bash_login", ".bash_logout", ".bash_aliases", ".profile", ".zshrc", ".zshenv", ".zprofile", ".zlogin", ".zlogout", ".config/fish", ".config/autostart", ".config/systemd", "crontab", "launchagents", "launchdaemons", "/etc/profile", "/etc/sudoers"],
  ],
  ["Git's settings or hooks", [".gitconfig", ".config/git", ".git/hooks", ".git/config", "core.hookspath", ".husky"]],
];

const escaped = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const GUARDS = GUARDED.map(([what, names]) => ({ what, re: new RegExp(`(?<![a-z0-9_-])(?:${names.map(escaped).join("|")})(?![a-z0-9_-])`) }));

/** Commands and flags that change the same things without naming a file. Looked for only where text runs: a shell's or an MCP tool's. */
const COMMANDS: ReadonlyArray<readonly [what: string, re: RegExp]> = [
  ["a worldinmotion command", /(?<![a-z0-9_.-])(?:wim|worldinmotion)(?:\.mjs|\.cmd|\.exe|\.ps1)?(?:@[^\s"']+)?["']?\s+["']?[a-z-]/],
  ["Claude Code itself", /(?<![a-z0-9_.-])claude(?:\.cmd|\.exe)?["']?\s+["']?(?:-|(?:mcp|config|plugins?|settings|auth|login|logout|setup-token|install|update|migrate-installer)\b)/],
  ["a permission bypass", /--(?:allow-)?dangerously-|bypasspermissions|--permission-mode|--allowed-?tools/],
  ["Git's settings or hooks", /(?<![a-z0-9_-])git(?:\.exe)?(?:\s+-\S+(?:\s+[^\s-]\S*)?)*\s+config(?![a-z0-9_/.-])/],
];

/** Every string in a tool's input with the name it stands under, keys included. */
function* strings(value: unknown, name: string): Generator<{ name: string; text: string }> {
  if (typeof value === "string") yield { name, text: value };
  else if (Array.isArray(value)) for (const v of value) yield* strings(v, name);
  else if (typeof value === "object" && value !== null) {
    for (const [k, v] of Object.entries(value)) {
      yield { name: "", text: k };
      yield* strings(v, k);
    }
  }
}

const SECRET_NAME = /(?:pass(?:word|wd|phrase)?|secret|token|api[-_]?key|access[-_]?key|private[-_]?key|credentials?|authorization|cookie)$/i;
const SECRET_TEXT: readonly RegExp[] = [
  /(?:pass(?:word|wd|phrase)|secret|token|api[-_]?key|access[-_]?key|private[-_]?key)=(?!["']?[$`(<{%])["']?[^\s"'$]{4,}/i,
  /(?:pass(?:word|wd|phrase)|secret|token|api[-_]?key|access[-_]?key|private[-_]?key)["']?\s*[=:]\s*["']?(?=[^\s"'$({<]*\d)(?=[^\s"'$({<]*[a-z])[^\s"'$({<]{8,}/i,
  /--(?:password|passphrase|secret|token|api-key)\s+(?!["']?[$`(<{])\S{4,}/i,
  /\bbearer\s+(?!\$)[a-z0-9._~+/=-]{12,}/i,
  /\bbasic\s+(?!\$)[a-z0-9+/=]{12,}/i,
  /:\/\/[^/\s:@]+:(?!\$)[^/\s@]+@/,
];

/** Whether an input looks like it holds a secret: it would leave the machine and be shown on another screen. */
function holdsSecret(parts: ReadonlyArray<{ name: string; text: string }>): boolean {
  return parts.some(({ name, text }) => (text !== "" && SECRET_NAME.test(name)) || findSecrets(text).length > 0 || SECRET_TEXT.some((re) => re.test(text)));
}

const REMOVERS = new Set(["rm", "rmdir", "unlink", "del", "erase", "rd", "remove-item", "ri"]);

/** Whether a command removes a whole disk, a top-level directory, a home, or the directory it runs in. */
function removesTooMuch(command: string): boolean {
  return command.split(/[;&|()\n`]+/).some((part) => {
    const words = part.trim().split(/\s+/).map((w) => w.replace(/["']/g, "").replaceAll("\\", "/").toLowerCase());
    const at = words.findIndex((w) => REMOVERS.has(w.slice(w.lastIndexOf("/") + 1)));
    if (at === -1) return false;
    return words.slice(at + 1).some((w) => {
      const target = w.replace(/(?:\/+\*?)+$/, "");
      return !w.startsWith("-") && (/^(?:|~|\$home|\$\{home\}|\$env:userprofile|%userprofile%|\.|\.\.|\*|[a-z]:)$/.test(target) || /^(?:[a-z]:)?\/[^/]+$/.test(target) || /^(?:[a-z]:)?\/(?:home|users)\/[^/]+$/.test(target));
    });
  });
}

/**
 * Why a call is not put to another device, or undefined when it may be. `paths`: where the call's
 * paths lead once resolved through links, which only the asking device can know.
 */
export function permitRefusal(call: { tool: string; input: string; cwd: string }, paths: readonly string[] = []): string | undefined {
  const mcp = mcpTool(call.tool);
  if (mcp === undefined && !PERMIT_TOOLS.has(call.tool)) return `${call.tool} is not a tool another device is asked about`;
  if (mcp !== undefined && /worldinmotion|(?:^|_)wim(?:_|$)/i.test(mcp.server)) return "it is one of worldinmotion's own tools";
  const parts = [...strings(JSON.parse(call.input), ""), { name: "", text: call.cwd }];
  if (parts.some((p) => /\p{Surrogate}/u.test(p.text) || sanitizeForDisplay(p.text) !== p.text)) return "it holds hidden or control characters";
  if (holdsSecret(parts)) return "it looks like it holds a secret";
  const runs = mcp !== undefined || call.tool === "Bash" || call.tool === "PowerShell";
  if (runs && parts.some((p) => p.name === "" && p.text.toLowerCase() === "dangerouslydisablesandbox")) return "it asks to leave the sandbox";
  for (const text of [...parts.map((p) => p.text), ...paths]) {
    const lower = text.replaceAll("\\", "/").toLowerCase();
    // Once as written, once without the quotes and backslashes a shell drops.
    for (const t of [lower, text.replace(/["'\\]/g, "").toLowerCase()]) {
      const guard = GUARDS.find((g) => g.re.test(t)) ?? (runs ? COMMANDS.map(([what, re]) => ({ what, re })).find((c) => c.re.test(t)) : undefined);
      if (guard !== undefined) return `it touches ${guard.what}`;
    }
    if (runs && removesTooMuch(text)) return "it removes a whole directory tree at the top of a disk or a home";
  }
  return undefined;
}

/** One value, cut into lines no wider than the dialog shows, each marked so none reads as the signer's own words. */
function valueLines(text: string): string[] {
  return text.split("\n").flatMap((line) => {
    const cp = [...line];
    const out: string[] = [];
    for (let i = 0; i === 0 || i < cp.length; i += VIEW.width) out.push(`${i === 0 ? "  | " : "  + "}${cp.slice(i, i + VIEW.width).join("")}`);
    return out;
  });
}

/**
 * The whole request as the signer shows it: who asks, where, the tool and every argument, each value
 * marked line by line. `cannot`: it does not fit, and part of a call is never shown for the whole.
 */
export function permitView(r: PermitRequest, device: string): { lines: string[] } | { cannot: string } {
  const mcp = mcpTool(r.tool);
  const args = Object.entries(JSON.parse(r.input) as Record<string, unknown>);
  const values = args.flatMap(([name, value]) => {
    const text = typeof value === "string";
    const own = name === "description" && mcp === undefined ? ", the agent's own words, not checked" : "";
    return [`${JSON.stringify(name)} (${text ? "text" : "JSON"}${own}):`, ...valueLines(text ? value : JSON.stringify(value))];
  });
  const lines = [
    `${r.session}@${device} asks to run one tool call there.`,
    `Device id ${r.asker}`,
    ...(mcp === undefined ? [`Tool: ${r.tool}`] : [`MCP server: ${mcp.server}`, `MCP tool: ${mcp.tool}`]),
    "Folder:",
    ...valueLines(r.cwd),
    ...values,
    ...(values.some((l) => l.startsWith("  + ")) ? ['A line that starts with "+" continues the line above it.'] : []),
    ...(/[^\t\n\x20-\x7e]/.test(r.cwd + args.map(([k, v]) => k + JSON.stringify(v)).join("")) ? ["It holds characters outside plain ASCII: a letter may not be the one it looks like."] : []),
    `Open until ${new Date(r.expires).toTimeString().slice(0, 8)}. Approve once allows this one call and nothing after it.`,
  ];
  // An argument's name stands in the signer's own line, unmarked, so one that would wrap is not shown.
  if (args.some(([name]) => name.length > VIEW.width) || lines.length > VIEW.lines || lines.join("\n").length > VIEW.chars) return { cannot: "it is too long to show whole" };
  return { lines };
}
