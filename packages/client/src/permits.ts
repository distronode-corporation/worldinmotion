// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// Which tool calls may be put to the person at another device, and how the signer there shows one
// (SPEC section 12, permit; SECURITY-MODEL section 7.11). Both devices apply these rules: the
// asking one so a call they refuse never leaves it, the approving one's signer so it signs nothing
// it would not show whole. A call refused here keeps its local prompt.
//
// Matching text is a net against accidents, not a wall: a script can do what its command line does
// not say, and a command can be written so that no pattern here sees what it does. A person who
// approves reads the call; these patterns only keep the plain cases from being asked at all.

import { findSecrets, sanitizeForDisplay, type PermitRequest } from "@worldinmotion/protocol";
import { CREDENTIAL_DIRS, CREDENTIAL_FILES } from "./files.ts";

/** The built-in tools a request may be for. Questions, plans and modes are not calls to approve, and any other tool stays local. */
export const PERMIT_TOOLS: ReadonlySet<string> = new Set(["Bash", "PowerShell", "Edit", "Write", "NotebookEdit", "Read", "Glob", "Grep", "WebFetch", "WebSearch"]);

/** An MCP tool as Claude Code names it: `mcp__<server>__<tool>`; the server's name may hold single underscores. */
export function mcpTool(tool: string): { server: string; tool: string } | undefined {
  const m = /^mcp__(.+?)__(.+)$/.exec(tool);
  return m === null ? undefined : { server: m[1]!, tool: m[2]! };
}

/** The most lines, columns per line and characters a dialog shows. A call that needs more stays at the local prompt. */
export const VIEW = { lines: 36, width: 56, chars: 2_600 };

/** Names that keep a call at its local prompt, wherever they stand as a whole path part: they change what the person is asked next, or who can sign in. */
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
  /(?<![a-z])(?:pass|mysql_pwd)=(?!["']?[$`(<{%])["']?[^\s"'$]{3,}/i,
  /--(?:password|passphrase|secret|token|api-key)\s+(?!["']?[$`(<{])\S{4,}/i,
  // A password as an option's value, by the programs that take one there.
  /(?<![a-z0-9_.-])(?:mysql[a-z]*|mariadb[a-z-]*)(?:\.exe)?\s(?:[^\n;|&]*\s)?-p(?!["']?[$`(])["']?[^\s"']/,
  /(?<![a-z0-9_.-])sshpass\s(?:[^\n;|&]*\s)?-p\s*(?!["']?[$`(])["']?[^\s"']/,
  /(?<![a-z0-9_.-])redis-cli\s(?:[^\n;|&]*\s)?(?:-a|--pass)[\s=]+(?!["']?[$`(])["']?[^\s"']/i,
  /(?<![a-z0-9_.-])(?:docker|podman|nerdctl|buildah|skopeo|helm|oras|crane)\s[^\n;|&]*\blogin\b[^\n;|&]*\s-p\s*(?!["']?[$`(])["']?[^\s"']/,
  /(?<![a-z0-9_.-])(?:curl|wget|https?|xh)(?:\.exe)?\s(?:[^\n;|&]*\s)?(?:-u|--user|-U|--proxy-user)[\s=]*["']?[^\s"':$]+:(?!\$)[^\s"']/i,
  // Programs that read a password from what is piped in: it stands in the command that pipes it.
  /(?<![a-z0-9_.-])sudo\s(?:[^\n;|&]*\s)?(?:-[a-z]*S|--stdin)(?![a-z])|(?<![a-z0-9_.-])chpasswd(?![a-z0-9_-])|--(?:password|passphrase)-(?:stdin|fd)|(?<![a-z0-9_.-])passwd\s[^\n;|&]*--stdin/,
  // An Authorization header with any scheme, or with none.
  /authorization["']?\s*[:=]\s*["']?(?:token|bearer|basic|digest|apikey|key|bot)\s+(?!\$)[^\s"'$]{6,}/i,
  /authorization["']?\s*[:=]\s*["']?(?!\$)[^\s"'$]{12,}/i,
  // A webhook's address is all it takes to post there.
  /hooks\.slack\.com\/(?:services|workflows|triggers)\/\w|discord(?:app)?\.com\/api\/webhooks\/\w|\.webhook\.office\.com\/\w/i,
  /\bbearer\s+(?!\$)[a-z0-9._~+/=-]{12,}/i,
  /\bbasic\s+(?!\$)[a-z0-9+/=]{12,}/i,
  /:\/\/[^/\s:@]+:(?!\$)[^/\s@]+@/,
];

/** Whether an input looks like it holds a secret, which would leave the machine and be shown on another screen. Patterns: it can miss one. */
function holdsSecret(parts: ReadonlyArray<{ name: string; text: string }>): boolean {
  return parts.some(({ name, text }) => (text !== "" && SECRET_NAME.test(name)) || findSecrets(text).length > 0 || SECRET_TEXT.some((re) => re.test(text)));
}

/** An environment file, which holds secrets by custom: any name that starts with `.env`. */
const ENV_FILE = /(?<![a-z0-9_-])\.env(?:rc|\.[a-z0-9_.-]+)?(?![a-z0-9_-])/;

/** A path or a text as the patterns read it: lower case, with `/` between path parts. */
const plain = (text: string): string => text.replaceAll("\\", "/").toLowerCase();

/** Whether `text` names one of `roots`, or something under one. */
function names(text: string, roots: readonly string[]): boolean {
  return roots.some((root) => new RegExp(`(?<![a-z0-9_.-])${escaped(plain(root).replace(/\/+$/, ""))}(?![a-z0-9_-])`).test(text));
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
 * paths lead once resolved through links, and `roots`: each spelling of the directories its Claude
 * Code and its worldinmotion really keep their state in (permitask.ts); only the asking device knows
 * either.
 */
export function permitRefusal(call: { tool: string; input: string; cwd: string }, paths: readonly string[] = [], roots: readonly string[] = []): string | undefined {
  const mcp = mcpTool(call.tool);
  if (mcp === undefined && !PERMIT_TOOLS.has(call.tool)) return `${call.tool} is not a tool another device is asked about`;
  if (mcp !== undefined && /worldinmotion|(?:^|_)wim(?:_|$)/i.test(mcp.server)) return "it is one of worldinmotion's own tools";
  const parts = [...strings(JSON.parse(call.input), ""), { name: "", text: call.cwd }];
  if (parts.some((p) => /\p{Surrogate}/u.test(p.text) || sanitizeForDisplay(p.text) !== p.text)) return "it holds hidden or control characters";
  if (holdsSecret(parts)) return "it looks like it holds a secret";
  const runs = mcp !== undefined || call.tool === "Bash" || call.tool === "PowerShell";
  if (runs && parts.some((p) => p.name === "" && p.text.toLowerCase() === "dangerouslydisablesandbox")) return "it asks to leave the sandbox";
  // What an edit writes may well speak of a `.env`; what a command or a path names is one.
  if ([...parts.filter((p) => runs || /path$/.test(p.name)).map((p) => p.text), ...paths].some((t) => ENV_FILE.test(plain(t)))) return "it touches an environment file, which may hold secrets";
  for (const text of [...parts.map((p) => p.text), ...paths]) {
    // Once as written, once without the quotes and backslashes a shell drops.
    for (const t of [plain(text), text.replace(/["'\\]/g, "").toLowerCase()]) {
      if (names(t, roots)) return "it touches the directory Claude Code or worldinmotion keeps its state in";
      const guard = GUARDS.find((g) => g.re.test(t)) ?? (runs ? COMMANDS.map(([what, re]) => ({ what, re })).find((c) => c.re.test(t)) : undefined);
      if (guard !== undefined) return `it touches ${guard.what}`;
    }
    if (runs && removesTooMuch(text)) return "it removes a whole directory tree at the top of a disk or a home";
  }
  return undefined;
}

/** How a tab is shown: a mark and spaces, so it is neither lost nor as wide as the dialog pleases. */
const TAB = "\u21e5   ";

/**
 * The most columns a character may take in a dialog. Anything but plain ASCII and the mark of a tab
 * counts as two (East Asian characters and emoji are that wide), and one that stands for several
 * letters as that many (U+FDFD, a whole phrase, says so nowhere). Too many only cuts a line sooner; too few would let a line wrap by itself,
 * and its rest stand without a mark.
 */
function columns(c: string): number {
  if (c === "\ufdfd") return 18;
  return /[\x20-\x7e\u21e5]/.test(c) ? 1 : Math.max(2, [...c.normalize("NFKC")].length);
}

/** One value, cut into lines no wider than the dialog shows, each marked so none reads as the signer's own words. */
function valueLines(text: string): string[] {
  return text.split("\n").flatMap((line) => {
    const out = [""];
    let used = 0;
    for (const c of line.replaceAll("\t", TAB)) {
      used += columns(c);
      if (used > VIEW.width) {
        out.push("");
        used = columns(c);
      }
      out[out.length - 1] += c;
    }
    return out.map((l, i) => `${i === 0 ? "  | " : "  + "}${l}`);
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
    ...([r.cwd, ...args.flatMap(([, v]) => (typeof v === "string" ? [v] : []))].some((t) => t.includes("\t")) ? [`${TAB[0]!} stands for a tab.`] : []),
    ...(/[^\t\n\x20-\x7e]/.test(r.cwd + args.map(([k, v]) => k + JSON.stringify(v)).join("")) ? ["It holds characters outside plain ASCII: a letter may not be the one it looks like."] : []),
    `Open until ${new Date(r.expires).toTimeString().slice(0, 8)}. Approve once allows this one call and nothing after it.`,
  ];
  // An argument's name stands in the signer's own line, unmarked, so one that would wrap is not shown.
  if (args.some(([name]) => name.length > VIEW.width) || lines.length > VIEW.lines || lines.join("\n").length > VIEW.chars) return { cannot: "it is too long to show whole" };
  return { lines };
}
