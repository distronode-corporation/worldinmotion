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
//
// The text is another device's, and the signer reads it on its one thread, so every pattern takes
// time in proportion to it: a run that a match can start anywhere inside has a bound, and what
// reads across a command (a program, then its option) is looked for in steps (`inOrder`,
// `gitConfig`), never with one pattern that starts over at each program. permits.test.ts holds
// each to that.

import { findSecrets, sanitizeForDisplay, type PermitRequest } from "@worldinmotion/protocol";
import { posix } from "node:path";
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

/**
 * Names that keep a call at its local prompt, wherever they stand as a whole path part: they change
 * what the person is asked next, or who can sign in. One that starts at the root (`/etc/profile`)
 * counts below any other directory too: a resolved path has the same file under `/private` or
 * `/System/Volumes/Data` (macOS), `/usr`, a mounted disk or another process's root.
 */
const GUARDED: ReadonlyArray<readonly [what: string, names: readonly string[]]> = [
  ["Claude Code's settings", [".claude", ".claude.json", ".mcp.json", "managed-settings.json", "managed-settings.d", "managed-mcp.json", "/etc/claude-code", "application support/claudecode", "program files/claudecode", "programdata/claudecode", "claude_config_dir"]],
  ["worldinmotion's own state", [".config/worldinmotion", "wim_home"]],
  ["a credential store", [...CREDENTIAL_DIRS.map((d) => d.replaceAll("\\", "/").toLowerCase()), ...CREDENTIAL_FILES, "authorized_keys"]],
  [
    "what runs when a shell or a session starts",
    [
      ...[".bashrc", ".bash_profile", ".bash_login", ".bash_logout", ".bash_aliases", ".profile", ".zshrc", ".zshenv", ".zprofile", ".zlogin", ".zlogout", ".config/fish", ".config/autostart", ".config/systemd", "crontab", "launchagents", "launchdaemons"],
      ...["profile", "bashrc", "bash.bashrc", "bash_logout", "bash.bash_logout", "bash_completion.d", "zshrc", "zshenv", "zprofile", "zlogin", "zlogout", "zsh", "fish", "csh.cshrc", "csh.login", "environment", "environment.d", "xdg/autostart"].map((n) => `/etc/${n}`),
      ...["cron", "cron.d", "anacrontab", "periodic", "systemd", "init.d", "rc.local", "rc.common", "launchd.conf", "ld.so.preload"].map((n) => `/etc/${n}`),
      ...["/lib/systemd", "/run/systemd", "/var/spool/cron", "/var/at", "/usr/lib/cron"],
    ],
  ],
  ["who can sign in or act as an administrator", ["sudoers", "sudoers.d", "sudo.conf", "doas.conf", "pam.d", "pam.conf", "passwd", "master.passwd", "shadow", "gshadow", "group", "ssh", "polkit-1", "authorization"].map((n) => `/etc/${n}`)],
  ["Git's settings or hooks", ["/etc/gitconfig", ".gitconfig", ".config/git", ".git/hooks", ".git/config", "core.hookspath", ".husky"]],
];

const escaped = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** A pattern for a name as a whole path part, or for a path from the root wherever it stands. */
const named = (name: string, before: string): string => `${name.startsWith("/") ? "" : `(?<![${before}])`}${escaped(name)}(?![a-z0-9_-])`;
const GUARDS = GUARDED.map(([what, names]) => ({ what, re: new RegExp(names.map((n) => named(n, "a-z0-9_-")).join("|")) }));

/** Where the guarded names are for the person whose home is `home`, or for a folder that may be a project's, for a caller that looks which file each is. Not all are there. */
export function guardedPlaces(home: string): string[] {
  // At the root nothing is added: two slashes at the start are another computer on Windows.
  return GUARDED.flatMap(([, names]) => names.map((n) => (n.startsWith("/") ? n : `${home.replace(/[\\/]$/, "")}/${n}`)));
}

/** Commands and flags that change the same things without naming a file. Looked for only where text runs: a shell's or an MCP tool's. */
const COMMANDS: ReadonlyArray<readonly [what: string, re: RegExp]> = [
  ["a worldinmotion command", /(?<![a-z0-9_.-])(?:wim|worldinmotion)(?:\.mjs|\.cmd|\.exe|\.ps1)?(?:@[^\s"']{1,300})?["']?\s+["']?[a-z-]/],
  ["Claude Code itself", /(?<![a-z0-9_.-])claude(?:\.cmd|\.exe)?["']?\s+["']?(?:-|(?:mcp|config|plugins?|settings|auth|login|logout|setup-token|install|update|migrate-installer)\b)/],
  ["a permission bypass", /--(?:allow-)?dangerously-|bypasspermissions|--permission-mode|--allowed-?tools/],
];

/** Whether a command runs `git config`, whatever options stand between the two. Word by word, once through. */
function gitConfig(text: string): boolean {
  // Where the words since a `git` leave it: its options go on (one may take the next word as its value), or it is over.
  let at: "over" | "options" | "value" = "over";
  for (const word of text.split(/\s+/)) {
    if (at !== "over" && /^config(?![a-z0-9_/.-])/.test(word)) return true;
    if (/(?<![a-z0-9_-])git(?:\.exe)?$/.test(word)) at = "options";
    else if (at !== "over") at = /^-./.test(word) ? "value" : at === "value" ? "options" : "over";
  }
  return false;
}

/** Every string in a tool's input with the name it stands under, keys included. */
export function strings(input: unknown): { name: string; text: string }[] {
  const out: { name: string; text: string }[] = [];
  // A list of what is left, not a call within a call: another device chooses how deep it nests.
  const left: { name: string; value: unknown }[] = [{ name: "", value: input }];
  for (let next = left.pop(); next !== undefined; next = left.pop()) {
    const { name, value } = next;
    if (typeof value === "string") out.push({ name, text: value });
    else if (Array.isArray(value)) for (const v of value) left.push({ name, value: v });
    else if (typeof value === "object" && value !== null) {
      for (const [k, v] of Object.entries(value)) {
        out.push({ name: "", text: k });
        left.push({ name: k, value: v });
      }
    }
  }
  return out;
}

const SECRET_NAME = /(?:pass(?:word|wd|phrase)?|pswd|secret|token|api[-_]?key|access[-_]?key|private[-_]?key|credentials?|authorization|cookie)$/i;
const SECRET_TEXT: readonly RegExp[] = [
  /(?:pass(?:word|wd|phrase)|pswd|secret|token|api[-_]?key|access[-_]?key|private[-_]?key)=(?!["']?[$`(<{%])["']?[^\s"'$]{4}/i,
  /(?:pass(?:word|wd|phrase)|pswd|secret|token|api[-_]?key|access[-_]?key|private[-_]?key)["']?\s*[=:]\s*["']?(?=[^\s"'$({<]{0,200}\d)(?=[^\s"'$({<]{0,200}[a-z])[^\s"'$({<]{8}/i,
  /(?<![a-z])pass=(?!["']?[$`(<{%])["']?[^\s"'$]{3}/i,
  /(?<=[a-z0-9]_)pwd=(?!["']?[$`(<{%/.])["']?[^\s"'$]{3}/i,
  // In quotes, a password may hold spaces.
  /(?:(?<![a-z])pass|(?<=[a-z0-9]_)pwd|pass(?:word|wd|phrase)|pswd|secret)=["'](?![$`(<{%])[^"'\n$]{4}/i,
  /--(?:password|passphrase|secret|token|api-key)\s+(?!["']?[$`(<{])\S{4}/i,
  /--(?:password|passphrase)-(?:stdin|fd)|(?<![a-z0-9_.-])chpasswd(?![a-z0-9_-])/,
  // An Authorization header with any scheme, or with none, and one of a site's own (`X-Auth: ...`).
  /authorization["']?\s*[:=]\s*["']?(?:token|bearer|basic|digest|apikey|key|bot)\s+(?!\$)[^\s"'$]{6}/i,
  /authorization["']?\s*[:=]\s*["']?(?!\$)[^\s"'$]{12}/i,
  /(?<![a-z0-9-])x-[a-z0-9-]{0,40}(?:auth|key|token|secret|signature|session)[a-z0-9-]{0,40}\s*:\s*(?=[^\s"'$]{0,200}\d)[^\s"'$]{12}/i,
  // Keys known by how they start, beyond those no message may hold (findSecrets): a test key opens an account too.
  /(?<![a-z0-9])(?:[sr]k_test_|whsec_)[a-z0-9+/=]{10}/i,
  // A webhook's address is all it takes to post there.
  /hooks\.slack\.com\/(?:services|workflows|triggers)\/\w|discord(?:app)?\.com\/api\/webhooks\/\w|\.webhook\.office\.com\/\w/i,
  /\bbearer\s+(?!\$)[a-z0-9._~+/=-]{12}/i,
  /\bbasic\s+(?!\$)[a-z0-9+/=]{12}/i,
  /:\/\/[^/\s:@]+:(?!\$)[^/\s@]+@/,
];

/** A program's name where a command can stand, then a space: `names` is a pattern of its own. */
const program = (names: string): RegExp => new RegExp(`(?<![a-z0-9_.-])(?:${names})(?:\\.exe)?(?=\\s)`, "gi");
/** What stands for a value given as it is, not taken from a variable or a command. */
const GIVEN = `(?!["']?[$\`(])["']?[^\\s"']`;

/**
 * A password as an option's value, by the programs that take one there, and programs that read one
 * from what is piped in (it stands in the command that pipes it). Each is a list of what stands in
 * one command, in this order.
 */
const SECRET_OPTIONS: ReadonlyArray<readonly RegExp[]> = [
  [program("mysql[a-z]{0,20}|mariadb[a-z-]{0,20}"), new RegExp(`(?<=\\s)-p${GIVEN}`, "g")],
  [program("sshpass"), new RegExp(`(?<=\\s)-p\\s*${GIVEN}`, "g")],
  [program("redis-cli"), new RegExp(`(?<=\\s)(?:-a|--pass)[\\s=]+${GIVEN}`, "gi")],
  [program("docker|podman|nerdctl|buildah|skopeo|helm|oras|crane"), /\blogin\b/g, new RegExp(`(?<=\\s)-p\\s*${GIVEN}`, "g")],
  [program("curl|wget|https?|xh"), /(?<=\s)(?:-u|--user|-U|--proxy-user)[\s=]*["']?[^\s"':$=][^\s"':$]*:(?!\$)[^\s"']/g],
  [program("openssl"), new RegExp(`(?<=\\s)(?:-[kK]\\s+${GIVEN}|-pass(?:in|out)?\\s+["']?pass:(?!["']?[$\`(])[^\\s"'])`, "g")],
  [program("sudo"), /(?<=\s)(?:-[a-z]*S|--stdin)(?![a-z])/g],
  [program("passwd"), /--stdin/g],
];

/** Whether `text` holds a match of each of `steps`, one after the other. Each step goes on where the last ended, so none is tried twice. */
function inOrder(text: string, steps: readonly RegExp[]): boolean {
  let at = 0;
  return steps.every((step) => {
    step.lastIndex = at;
    const found = step.test(text);
    at = step.lastIndex;
    return found;
  });
}

const secretOption = (text: string): boolean => text.split(/[\n;|&]/).some((command) => SECRET_OPTIONS.some((steps) => inOrder(command, steps)));

/** Whether an input looks like it holds a secret, which would leave the machine and be shown on another screen. Patterns: it can miss one. */
function holdsSecret(parts: ReadonlyArray<{ name: string; text: string }>): boolean {
  return parts.some(({ name, text }) => (text !== "" && SECRET_NAME.test(name)) || findSecrets(text).length > 0 || SECRET_TEXT.some((re) => re.test(text)) || secretOption(text));
}

/** An environment file, which holds secrets by custom: any name that starts with `.env`. */
const ENV_FILE = /(?<![a-z0-9_-])\.env(?:rc|\.[a-z0-9_.-]+)?(?![a-z0-9_-])/;

/** A path or a text as the patterns read it: lower case, with `/` between path parts. */
const plain = (text: string): string => text.replaceAll("\\", "/").toLowerCase();

/** Whether `text` names one of `roots`, or something under one. */
function names(text: string, roots: readonly string[]): boolean {
  return roots.some((root) => new RegExp(named(plain(root).replace(/\/+$/, ""), "a-z0-9_.-")).test(text));
}

const REMOVERS = new Set(["rm", "rmdir", "unlink", "del", "erase", "rd", "remove-item", "ri"]);

/** Whether the last part of a path stands for all there is in the directory before it: none, `.`, `*`, `.*`, `{*,.*}`. */
const isAll = (part: string): boolean => {
  const p = part.replace(/\[[^\][]*\]/g, "*");
  return p === "" || p === "." || (/[*?{]/.test(p) && !/[a-z0-9_]/i.test(p));
};

/** The directory a path empties or removes: `~/*` is what is in `~`. */
function withoutEnd(path: string): string {
  const parts = path.split("/");
  while (parts.length > 1 && isAll(parts.at(-1)!)) parts.pop();
  return parts.length === 1 && parts[0] !== "" && isAll(parts[0]!) ? "." : parts.join("/");
}

/** What the removing commands in `command` name, each without what stands for all in it. Quotes are taken off, once with what is in them as one word. */
export function removals(command: string): string[] {
  return command.split(/[;&|()\n`]+/).flatMap((part) =>
    [part.split(/\s+/).map((w) => w.replace(/["']/g, "").replaceAll("\\", "/")), [...part.matchAll(/(?:\\.|"[^"]*"|'[^']*'|[^\s"'\\])+/g)].map(([w]) => w.replace(/["']/g, "").replace(/\\(.)/g, "$1"))].flatMap((all) => {
      const at = all.findIndex((w) => REMOVERS.has(w.slice(w.lastIndexOf("/") + 1).toLowerCase()));
      return at === -1 ? [] : all.slice(at + 1).flatMap((w) => (w === "" || w.startsWith("-") ? [] : [withoutEnd(w)]));
    }),
  );
}

/**
 * Whether `path` is a whole disk, a top-level directory, a home, or the directory the command runs
 * in or one above it, by how it is written. A path from the root is read as what it stands for when
 * it goes through `/private`, `/System/Volumes/Data` or a process's own root.
 */
export function isTop(path: string): boolean {
  const to = posix.normalize(plain(path) || "/").replace(/(?<=.)\/$/, "");
  const from = to.replace(/^(?:\/private(?=\/|$)|\/system\/volumes\/data(?=\/|$)|\/proc\/[^/]+\/root(?=\/|$))+/, "");
  return (
    /^(?:~[^/]*|\$home|\$\{home\}|\$pwd|\$\{pwd\}|\$env:(?:userprofile|home)|%userprofile%|\.|(?:\.\.\/)*\.\.|\*|[a-z]:)$/.test(to) ||
    [to, from].some((p) => /^(?:[a-z]:|\/mnt\/[a-z])?(?:\/[^/]*)?$/.test(p) || /^(?:[a-z]:|(?:\/mnt|\/cygdrive)?\/[a-z]|\/var|\/usr|\/export)?\/(?:home|users)\/[^/]+$/.test(p) || /^\/(?:mnt|volumes|media|run\/media\/[^/]+|media\/[^/]+|system\/volumes)\/[^/]+$/.test(p))
  );
}

/** Whether a command removes one of those. */
const removesTooMuch = (command: string): boolean => removals(command).some(isTop);

/** More marks on one letter than any living script's usual writing needs (Vietnamese, Thai, Arabic and Hebrew take up to three): more stack up over the lines above. */
const STACKED = /\p{M}{4}/u;

/** Whether a tool runs what its input says: a shell's or an MCP server's. */
export const runs = (tool: string): boolean => mcpTool(tool) !== undefined || tool === "Bash" || tool === "PowerShell";

/**
 * Why a call is not put to another device, or undefined when it may be. Only the asking device knows
 * the rest (permitask.ts). `paths`: where the call's paths lead once resolved through links.
 * `roots`: each spelling of the directories its Claude Code and its worldinmotion really keep their
 * state in. `spoken`: where paths lead that only stand in text the call writes or looks for.
 */
export function permitRefusal(call: { tool: string; input: string; cwd: string }, paths: readonly string[] = [], roots: readonly string[] = [], spoken: readonly string[] = []): string | undefined {
  const mcp = mcpTool(call.tool);
  if (mcp === undefined && !PERMIT_TOOLS.has(call.tool)) return `${call.tool} is not a tool another device is asked about`;
  if (mcp !== undefined && /worldinmotion|(?:^|_)wim(?:_|$)/i.test(mcp.server)) return "it is one of worldinmotion's own tools";
  const parts = [...strings(JSON.parse(call.input)), { name: "", text: call.cwd }];
  if (parts.some((p) => /\p{Surrogate}/u.test(p.text) || sanitizeForDisplay(p.text) !== p.text)) return "it holds hidden or control characters";
  if (parts.some((p) => STACKED.test(p.text.normalize("NFD")))) return "it holds letters with more marks than can be shown";
  if (holdsSecret(parts)) return "it looks like it holds a secret";
  const run = runs(call.tool);
  if (run && parts.some((p) => p.name === "" && p.text.toLowerCase() === "dangerouslydisablesandbox")) return "it asks to leave the sandbox";
  // What an edit writes may well speak of a `.env`; what a command or a path names is one.
  if ([...parts.filter((p) => run || /path$/.test(p.name)).map((p) => p.text), ...paths].some((t) => ENV_FILE.test(plain(t)))) return "it touches an environment file, which may hold secrets";
  for (const text of [...parts.map((p) => p.text), ...paths, ...spoken]) {
    // Once as written, once without the quotes and backslashes a shell drops.
    for (const t of [plain(text), text.replace(/["'\\]/g, "").toLowerCase()]) {
      if (names(t, roots)) return "it touches the directory Claude Code or worldinmotion keeps its state in";
      const guard = GUARDS.find((g) => g.re.test(t)) ?? (run ? COMMANDS.map(([what, re]) => ({ what, re })).find((c) => c.re.test(t)) : undefined);
      if (guard !== undefined) return `it touches ${guard.what}`;
      if (run && gitConfig(t)) return "it touches Git's settings or hooks";
    }
    if (run && removesTooMuch(text)) return "it removes a whole directory tree at the top of a disk or a home";
  }
  return undefined;
}

/** How a tab is shown: a mark and spaces, so it is neither lost nor as wide as the dialog pleases. */
const TAB = "\u21e5   ";

/** Text wider than one of these a character can stand for (a phrase, a long dash, an old sign), which nothing in the character says. */
const VAST = /[\ufdfd\u2e3a\u2e3b\u{12000}-\u{1254f}]/u;

/**
 * The most columns a character may take in a dialog. Anything but plain ASCII and the mark of a tab
 * counts as two (East Asian characters and emoji are that wide), and one that stands for several
 * letters as that many. Too many only cuts a line sooner; too few would let a line wrap by itself,
 * and its rest stand without a mark.
 */
export function columns(c: string): number {
  if (VAST.test(c)) return 18;
  return /[\x20-\x7e\u21e5]/.test(c) ? 1 : Math.max(2, [...c.normalize("NFKC")].length);
}

/**
 * How wide a character is in a dialog's own font, where 1 is a digit: a W takes nearly two, an l
 * about half. About the most that common dialog fonts give it (measured: Liberation Sans, which has
 * Helvetica's widths, DejaVu Sans, Ubuntu Sans and every sans Noto font). Outside ASCII it goes by
 * block, as wide as the widest there: Chinese, Japanese and Korean, then Latin to Armenian, then
 * signs and emoji. Any other script counts as five, since a few of its letters are that wide.
 */
function breadth(c: string): number {
  if (/[WMm@%]/.test(c)) return 1.9;
  if (/[A-HJ-Zw&+<=>~#^]/.test(c)) return 1.5;
  if (/[ ijlI.,:;'!()[\]/\\ft-]/.test(c)) return 0.65;
  if (c === TAB[0]) return 2;
  if (/[\x20-\x7e\u3040-\u30ff\u3400-\u9fff\uac00-\ud7a3\uf900-\ufaff\uff01-\uff60]/.test(c)) return columns(c);
  const most = /[\u00a0-\u058f\u1e00-\u1fff]/.test(c) ? 2.6 : /[\u2000-\u2bff\u{1f000}-\u{1faff}]/u.test(c) ? 3.2 : 5;
  return Math.max(most, columns(c));
}

/** `text` in pieces that each fit one line of the dialog: no more columns than it has, for a font where all are alike, and no wider than so many digits, for one where they are not. */
function pieces(text: string): string[] {
  const out = [""];
  let used = 0;
  let wide = 0;
  for (const c of text) {
    used += columns(c);
    wide += breadth(c);
    if (used > VIEW.width || wide > VIEW.width) {
      out.push("");
      used = columns(c);
      wide = breadth(c);
    }
    out[out.length - 1] += c;
  }
  return out;
}

/** One value, cut into lines no wider than the dialog shows, each marked so none reads as the signer's own words. */
function valueLines(text: string): string[] {
  return text.split("\n").flatMap((line) => pieces(line.replaceAll("\t", TAB)).map((l, i) => `${i === 0 ? "  | " : "  + "}${l}`));
}

/** A word in a script written from right to left (the blocks Unicode gives those). */
const RIGHT_TO_LEFT = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefe\u{10800}-\u{10fff}\u{1e800}-\u{1efff}][\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefe\u{10800}-\u{10fff}\u{1e800}-\u{1efff}\p{M}]*/gu;
/** Left-to-right mark: it has no width, and a window takes it for a letter written from left to right. */
const LRM = "\u200e";

/**
 * A line that a window shows in the order it is in. Without the marks, the signs and words between
 * two right-to-left words would trade places, so a command would not read in the order it runs in
 * and a comment could seem to hold what runs. Each such word itself still reads from the right.
 */
function leftToRight(line: string): string {
  const marked = line.replace(RIGHT_TO_LEFT, `$&${LRM}`);
  return marked === line ? line : LRM + marked;
}

/**
 * The whole request as the signer shows it: who asks, where, the tool and every argument, each value
 * marked line by line. `cannot`: it does not fit, and part of a call is never shown for the whole.
 */
export function permitView(r: PermitRequest, device: string): { lines: string[] } | { cannot: string } {
  const mcp = mcpTool(r.tool);
  const args = Object.entries(JSON.parse(r.input) as Record<string, unknown>);
  const labels = args.map(([name, value]) => `${JSON.stringify(name)} (${typeof value === "string" ? "text" : "JSON"}${name === "description" && mcp === undefined ? ", the agent's words, not checked" : ""}):`);
  const values = args.flatMap(([, value], i) => [labels[i]!, ...valueLines(typeof value === "string" ? value : JSON.stringify(value))]);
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
  // An argument's name stands in the signer's own line, unmarked, so one whose line would wrap is not shown.
  if (labels.some((l) => pieces(l).length > 1) || lines.length > VIEW.lines || lines.join("\n").length > VIEW.chars) return { cannot: "it is too long to show whole" };
  return { lines: lines.map(leftToRight) };
}
