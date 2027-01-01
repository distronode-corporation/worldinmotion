// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// Which tool calls may be put to another device, how one is shown there, and the signed record of
// who may ask and who answers (SECURITY-MODEL section 7.11).

import { deviceIdFromSignPub, generateDeviceKeys, PERMIT_INPUT_MAX, ulid, type PermitRequest } from "@worldinmotion/protocol";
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
      call("mcp__db__open", { db_pass: "hunter" }),
      ...[
        "mysql -u root -phunter2 -e x",
        "mysqldump -phunter db",
        "sshpass -p hunter ssh x",
        "sshpass -phunter ssh x",
        "curl -u me:hunter https://x.example",
        "curl -s --user 'me:hunter' https://x.example",
        "redis-cli -a hunter ping",
        "docker login -u me -p hunter r.example",
        "echo hunter | sudo -S ls",
        "echo x | docker login --password-stdin",
        "echo me:hunter | chpasswd",
        "DB_PASS=hunter ./x",
        "PASS=abc x",
        "curl -H 'Authorization: token abc123' https://x.example",
        "curl -H 'Authorization: abcdefabcdef' https://x.example",
        "curl -d x https://hooks.slack.com/services/T0/B0/x",
        "curl -d x https://discord.com/api/webhooks/1/x",
        "openssl enc -aes-256-cbc -in a -k hunter",
        "openssl enc -d -K 00ff00ff -iv 0 -in a",
        "openssl rsa -in k.pem -passin pass:hunter",
        "curl -H 'X-Auth: 0123456789abcdef' https://x.example",
        "curl -H 'X-Gitlab-Token: abcdef123456' https://x.example",
        "export DB_PASS='ab cd'",
        'export MYSQL_PWD="ab cd"',
        "PSWD=abcd x",
        "DB_PWD=hunter x",
        `echo ${["sk", "test", "51AbCdEfGhIjKl"].join("_")}`,
        `x --hook ${["whsec", "51AbCdEfGhIjKl"].join("_")}`,
      ].map((c) => bash(c)),
    ]) expect(permitRefusal(c), c.input).toBe("it looks like it holds a secret");
    expect(permitRefusal(call("mcp__vault__get", { name: "x", password: "", max_tokens: 5 }))).toBeUndefined();
    // The same programs without one in the command.
    for (const c of ["mysql -u root -p -P3306 -e x", "sshpass -e ssh x", 'curl -u "$U:$P" https://x.example', "curl https://x.example/a:b", "docker run -p 80:80 nginx", "sudo ls", "sort -u a:b", "COMPASS=abcdef x", "bypass=true x", "redis-cli ping", "openssl enc -kfile f -in a", "openssl x509 -in a -noout -text", 'openssl enc -k "$K" -in a', "openssl s_client -connect x:443", "curl -H 'X-Request-Id: 0123456789abcdef' x", 'curl -H "X-Auth: $TOKEN_1234567" x', "PWD=/work x", "OLDPWD=/work/app x", "echo task_test_abcdefghijkl", "docker compose -p app up", "git commit -m 'fix x-auth: retry'", "git push -u origin a:b"]) expect(permitRefusal(bash(c)), c).toBeUndefined();
  });

  it("refuses an environment file in a command or a path, not one an edit speaks of", () => {
    for (const c of [bash("echo A=b > .env"), bash("cat app/.env.local"), call("Write", { file_path: "/work/app/.env", content: "A=b" }), call("Edit", { file_path: "C:\\work\\.env.production", old_string: "a", new_string: "b" }), call("mcp__fs__read", { file: ".envrc" })]) expect(permitRefusal(c), c.input).toMatch(/an environment file/);
    expect(permitRefusal(call("Read", { file_path: "/work/app/x" }), ["/work/app/.env"])).toMatch(/an environment file/);
    for (const c of [call("Edit", { file_path: "/work/app/README.md", old_string: "a", new_string: "copy .env.example to .env" }), bash("node -e 'process.env.X'"), bash("ls .environment src/app.env.ts")]) expect(permitRefusal(c), c.input).toBeUndefined();
  });

  it("refuses the directories Claude Code and worldinmotion really use, wherever they were moved", () => {
    const roots = ["/data/Claude-Work", "~/state/wim", "cfg"];
    for (const c of [
      call("Write", { file_path: "/data/claude-work/settings.json", content: "{}" }),
      call("Edit", { file_path: "settings.json", old_string: "a", new_string: "b" }, "/data/Claude-Work"),
      bash("echo x > /data/Claude-Work/settings.json"),
      bash("cp x \"/data/Claude\"-Work"),
      bash("rm ~/state/wim/device.json"),
      bash("tee cfg/settings.json"),
      call("mcp__fs__write", { to: "/data/Claude-Work/x" }),
    ]) expect(permitRefusal(c, [], roots), c.input).toBe("it touches the directory Claude Code or worldinmotion keeps its state in");
    for (const c of [bash("ls /data/claude-workshop"), bash("ls /mnt/data/claude-work2"), bash("ls mycfg cfg2")]) expect(permitRefusal(c, [], roots), c.input).toBeUndefined();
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

  it("refuses a file of the system's by any path a link or a second mount gives it", () => {
    const files: Array<[string, RegExp]> = [
      ...["profile", "profile.d/x.sh", "bashrc", "bash.bashrc", "zshrc", "zshenv", "zprofile", "zlogin", "zlogout", "zsh/zshrc", "fish/config.fish", "environment", "xdg/autostart/x.desktop", "crontab", "cron.d/x", "cron.daily/x", "periodic/daily/x", "systemd/system/x.service", "init.d/x", "rc.local", "rc.common", "ld.so.preload"].map((f): [string, RegExp] => [`/etc/${f}`, /a shell or a session starts/]),
      ...["/lib/systemd/system/x.service", "/var/spool/cron/root", "/var/at/tabs/root"].map((f): [string, RegExp] => [f, /a shell or a session starts/]),
      ...["sudoers", "sudoers.d/x", "pam.d/sudo", "passwd", "master.passwd", "shadow", "ssh/sshd_config"].map((f): [string, RegExp] => [`/etc/${f}`, /who can sign in/]),
      ["/etc/gitconfig", /Git's settings/],
      ["/etc/claude-code/managed-settings.d/x.json", /Claude Code's settings/],
      ["/Library/Application Support/ClaudeCode/managed-settings.d/x.json", /Claude Code's settings/],
    ];
    for (const [file, why] of files) {
      for (const under of ["", "/private", "/System/Volumes/Data", "/System/Volumes/Data/private", "/usr", "/proc/1/root", "/mnt/disk"]) {
        for (const c of [bash(`tee "${under}${file}"`), call("Edit", { file_path: `${under}${file}`, old_string: "a", new_string: "b" })]) expect(permitRefusal(c), c.input).toMatch(why);
        // `tee etcl/x`, where a link leads: only the resolved path says it.
        expect(permitRefusal(bash("tee etcl/x"), [`${under}${file}`]), under + file).toMatch(why);
      }
    }
    for (const c of ["cat /etc/hosts", "ls /etc/profiles", "cat etc/profile.md", "ls /private/tmp/x /private/var/folders/a", "ls /usr/lib", "cat /work/etc/my-sudoers"]) expect(permitRefusal(bash(c)), c).toBeUndefined();
    // The state directories, moved anywhere, the same.
    for (const c of ["tee /System/Volumes/Data/work/cfg/x", "tee /private/work/cfg/x", "tee /proc/self/root/work/cfg/x"]) expect(permitRefusal(bash(c), [], ["/work/cfg"]), c).toMatch(/keeps its state in/);
  });

  it("refuses letters with more marks than writing needs, not the languages that use some", () => {
    // Vietnamese, Thai, Arabic with every vowel sign, pointed Hebrew, Hindi, polytonic Greek, emoji: composed and taken apart.
    for (const text of ["Tiếng Việt: Nguyễn, ưỡn, ẫm", "ภาษาไทย ที่นี่ น้ำผึ้ง กู้ ผู้", "بِسْمِ ٱللَّٰهِ ٱلرَّحْمَٰنِ مُحَمَّدٌ", "שָׁלוֹם בְּרֵאשִׁית בָּרָא שַׁבָּת", "हिन्दी में क्यों ज़्यादा", "ᾂ ᾯ ΐ", "1️⃣ ❤️ 👍🏽", "a\u0300\u0301\u0302"]) {
      for (const t of [text, text.normalize("NFD"), text.normalize("NFC")]) expect(permitRefusal(bash(`echo '${t}'`)), t).toBeUndefined();
    }
    const tall = "\u0300\u0301\u0302\u0303";
    for (const c of [bash(`echo a${tall}`), bash(`echo a${"\u0336".repeat(20)}`), bash("echo \u1f82\u0300"), bash("ls", { [`k${tall}`]: 1 }), call("Bash", { command: "ls" }, `/w${tall}`)]) expect(permitRefusal(c), c.input).toMatch(/more marks than can be shown/);
  });

  it("marks each right-to-left word, so that a window shows a line in the order it is in", () => {
    const lines = (permitView({ ...request(bash("\u05d0=1; touch marker; \u05d1\u0301\u05d2=2 # list")), cwd: "/work/\u0627\u0661" }, "laptop") as { lines: string[] }).lines;
    expect(lines).toContain("\u200e  | \u05d0\u200e=1; touch marker; \u05d1\u0301\u05d2\u200e=2 # list");
    expect(lines).toContain("\u200e  | /work/\u0627\u0661\u200e");
    expect(lines.filter((l) => l.includes("\u200e"))).toHaveLength(2);
  });

  it("refuses to remove a disk, a top-level directory or a home", () => {
    for (const c of ["rm -rf /", "rm -rf /*", "sudo rm -rf --no-preserve-root /", "rm -rf ~", 'rm -rf "$HOME"/', "cd /x; rm -r .", "rm -rf *", "rmdir /usr", "/bin/rm -rf /home/me", "echo a && rm -rf ${HOME}/*", "rm -rf ..", "Remove-Item -Recurse C:\\", "rm -rf ~/.", "rm -rf ~/.*", "rm -rf ~/{*,.*}", "rm -rf ~/.[!.]*", "rm -rf ~/[a-z]*", "rm -rf ~//*/", "rm -rf ~/x/..", "rm -rf ~bob", "rm -rf ~+", "rm -rf ./*", "rm -rf ../../*", "rm -rf a/..", "rm -rf $PWD", "rm -rf /work/../home/me/*", "rm -rf /private/etc", "rm -rf /private", "rm -rf /System/Volumes/Data", "rm -rf /System/Volumes/Data/Users/me/", "rm -rf /System/Volumes/Data/private/var/*", "rm -rf /proc/self/root/usr", "rm -rf /Volumes/Disk", "rm -rf /media/me/disk", "rm -rf /mnt/c/Users/me", "rm -rf /c/Users/me", "rm -rf /var/home/me", "rm -rf '/Users/me'", "del C:\\Windows", "rd C:\\Users\\me"]) {
      expect(permitRefusal(bash(c)), c).toMatch(/removes a whole directory tree/);
    }
    for (const c of ["rm -rf /work/app/dist", "rm -rf ./dist", "rm -rf ~/work/x", "rm -rf ~/work/*", "rm -rf /private/tmp/x", "rm -rf /var/folders/a/b", "rm -rf dist/", "rm -rf node_modules/.cache", "rm -f *.log", "rm -rf ''", "rm -rf ../x", "ls /", "echo hi"]) expect(permitRefusal(bash(c)), c).toBeUndefined();
  });
});

describe("the time the patterns take", () => {
  /** The least of a few runs: what the machine does besides only adds. */
  const least = (f: () => unknown): number =>
    Math.min(
      ...Array.from({ length: 5 }, () => {
        const at = performance.now();
        f();
        return performance.now() - at;
      }),
    );
  const fill = (start: string, part: string, size: number): string => start + part.repeat(Math.ceil(size / part.length)).slice(0, size);

  // What each pattern starts on, or repeats, again and again, and never a whole match, which would end it early.
  const PARTS: ReadonlyArray<readonly [what: string, start: string, part: string]> = [
    ["login, then -p", "", "docker login "],
    ["a program and no option", "", "mysql mariadb sshpass redis-cli curl openssl sudo passwd "],
    ["an option and no value", "curl mysql redis-cli sshpass openssl ", "-p -a -u -k -pass "],
    ["one long value after -u", "curl -u", "="],
    ["-u, again and again", "curl ", "-u=a "],
    ["a name and a value with no digit", "", "token:"],
    ["a name, then spaces", "token", " "],
    ["names in one run", "", "api_key=token=a"],
    ["a header's name", "", "x-auth-key"],
    ["an authorization with nothing in it", "", "authorization: bearer "],
    ["addresses", "", "://a"],
    ["git, and options with values", "", "git -c "],
    ["wim, and no version's end", "", "wim@"],
    ["claude", "", "claude "],
    ["slashes at the end of what is removed", "rm ", "/"],
    ["slashes and stars, then a letter", "rm ", "/*/a"],
    ["brackets at the end of what is removed", "rm a/", "["],
    ["roots, one in the other", "rm ", "/private/system/volumes/data"],
    ["marks", "a", "\u0300\u0301\u0302b"],
    ["environment files", "", ".env."],
    ["a key's name and a quote", "", 'KEY="a'],
    ["groups of a short code", "", "wim2-abcd "],
    ["a recovery code's start", "", "wimrec1_a-"],
    ["a token's start", "", "eyJaaaaaaaaaaa-"],
    ["a private key's start", "", "-----BEGIN A "],
    ["dots", "", "../"],
    ["wide characters", "", "\u6f22\ufdfa"],
  ];

  it.each(PARTS)("grows with the text and no faster: %s", (_what, start, part) => {
    const size = PERMIT_INPUT_MAX - 100;
    for (const end of ["", "!", " \ud83d\ude00"]) {
      const at = (n: number) => {
        const c = bash(fill(start, part, n) + end);
        return least(() => (permitRefusal(c, [], ["/data/claude-work"]), permitView(request(c), "laptop")));
      };
      // First a text so short that only a pattern which doubles its work with each character takes long.
      expect(at(30), JSON.stringify(end)).toBeLessThan(1_000);
      // Eight times the text: eight times the time, where a square takes 64 times and a cube 512.
      // The milliseconds are for the clock's own noise, at texts this short.
      expect(at(size), JSON.stringify(end)).toBeLessThan(24 * at(size / 8) + 12);
    }
  });

  it("reads a value nested as deep as a request can hold", () => {
    // Written as text: `JSON.stringify` of such a value needs more stack than some systems give a test.
    const deep = (n: number) => ({ tool: "mcp__notes__add", input: `{"a":${"[".repeat(n)}${"]".repeat(n)}}`, cwd: "/work/app" });
    expect(permitRefusal(deep((PERMIT_INPUT_MAX - 6) / 2))).toBeUndefined();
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
      '"description" (text, the agent\'s words, not checked):',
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

  it("counts columns, so no line wraps without its mark: wide characters, letters in one, and tabs", () => {
    const wide = "\u6f22".repeat(VIEW.width / 2);
    expect(shown(bash(`${wide}\u5b57`))).toEqual(expect.arrayContaining([`  | ${wide}`, "  + \u5b57"]));
    expect(shown(bash(`${"x".repeat(VIEW.width - 1)}\u{1f600}`))).toEqual(expect.arrayContaining([`  | ${"x".repeat(VIEW.width - 1)}`, "  + \u{1f600}"]));
    // One character as wide as eighteen.
    for (const c of ["\ufdfa", "\ufdfd"]) expect(shown(bash(c.repeat(4)))).toEqual(expect.arrayContaining([`\u200e  | ${c.repeat(3)}\u200e`, `\u200e  + ${c}\u200e`]));
    // A tab in a dialog may be wide or narrow: here it is a mark and three spaces, and counted so.
    const tabs = shown(bash(`a\tb\n${"\t".repeat(VIEW.width / 4)}rm x`));
    expect(tabs).toEqual(expect.arrayContaining(["  | a\u21e5   b", `  | ${"\u21e5   ".repeat(VIEW.width / 4)}`, "  + rm x", "\u21e5 stands for a tab."]));
    expect(tabs.join("\n")).not.toContain("\t");
    expect(shown(bash("a", { n: ["\t"] })).join("\n")).not.toContain("stands for a tab");
  });

  it("counts letters of other scripts by the widest of them, so a line of those does not wrap either", () => {
    // Measured in digits: a letter of each kind of script at its widest in a common font.
    for (const [c, digits] of [["\u4e00", 1.88], ["\u304b", 1.8], ["\uac00", 1.8], ["\u01c4", 2.56], ["\u052a", 2.52], ["\u1faa", 2.41], ["\u2031", 3.12], ["\u20e2", 3.17], ["\u{1f634}", 2.88], ["\u3299", 2.24], ["\u0bf5", 4], ["\u0d78", 3.92], ["\u102a", 4.41], ["\ufd6e", 4.18], ["\u{11310}", 4.98]] as const) {
      const lines = shown(bash(c.repeat(40))).filter((l) => l.includes(c));
      expect(lines.length, c).toBeGreaterThan(1);
      for (const l of lines) expect([...l.slice(4)].length * digits, c).toBeLessThanOrEqual(VIEW.width);
    }
  });

  it("counts the widest letters of a dialog's font, so a line of them does not wrap, and leaves ordinary commands as they are", () => {
    const wide = shown(bash("W".repeat(VIEW.width)));
    const first = wide.find((l) => /^ {2}\| W/.test(l))!;
    expect(first.length - 4).toBe(29);
    expect(wide.filter((l) => /^ {2}[|+] W/.test(l)).join("").replace(/[^W]/g, "")).toHaveLength(VIEW.width);
    // 29 W are 27.4 em in Helvetica's widths, where the 56 digits a line was made for are 31.1.
    expect(29 * 0.944).toBeLessThan(VIEW.width * 0.556);
    for (const command of ["npm test -- --run packages/client/test/permits.test.ts", "git commit -m 'Make each pattern linear' --no-edit", "find . -name '*.ts' -not -path './dist/*' | wc -l"]) {
      expect(command.length).toBeLessThanOrEqual(VIEW.width + 1);
      expect(shown(bash(command)), command).toContain(`  | ${command}`);
    }
    // A name of an argument that would wrap is not shown at all.
    expect(permitView(request(call("mcp__notes__add", { ["W".repeat(40)]: 1 })), "laptop")).toEqual({ cannot: "it is too long to show whole" });
    expect(shown(bash("\u2e3b".repeat(4)))).toContain("  | \u2e3b\u2e3b\u2e3b");
  });

  it("never shows a part for the whole: a call that does not fit is not shown", () => {
    expect(permitView(request(bash("a\n".repeat(VIEW.lines))), "laptop")).toEqual({ cannot: "it is too long to show whole" });
    expect(permitView(request(bash("y".repeat(VIEW.chars))), "laptop")).toEqual({ cannot: "it is too long to show whole" });
    expect(permitView(request(call("mcp__notes__add", { [`a${" ".repeat(VIEW.width)}`]: 1 })), "laptop")).toEqual({ cannot: "it is too long to show whole" });
    // The line an argument's name stands in is measured as it is shown: quoted, escaped, and with what it is.
    const line = (name: string): number => `${JSON.stringify(name)} (text):`.length;
    for (const [fits, wraps] of [["a".repeat(46), "a".repeat(47)], ['"'.repeat(23), '"'.repeat(24)]] as const) {
      expect([line(fits) <= VIEW.width, line(wraps) > VIEW.width]).toEqual([true, true]);
      expect(shown(call("mcp__notes__add", { [fits]: "v" }))).toContain(`${JSON.stringify(fits)} (text):`);
      expect(permitView(request(call("mcp__notes__add", { [wraps]: "v" })), "laptop")).toEqual({ cannot: "it is too long to show whole" });
    }
    // Also the longest thing said beside a name: a call with a description is shown, and its line does not wrap.
    for (const description of ["Run the tests", { a: 1 }]) {
      const label = shown(bash("npm test", { description })).find((l) => l.startsWith('"description"'))!;
      expect(label).toContain("the agent's words, not checked");
      expect(label.length).toBeLessThanOrEqual(VIEW.width);
    }
  });
});

describe("the signed choices (approvals.json)", () => {
  const keys = generateDeviceKeys();
  const device = deviceIdFromSignPub(keys.signPub);
  const other = generateDeviceKeys();
  const keyOf = (k: typeof keys) => createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(k.signSec)]), format: "der", type: "pkcs8" });
  const mesh = "m".repeat(22);
  const owner = { signPub: keys.signPub, device, mesh };
  const record = (role: "approver" | "asker", id: string, at: number, over: Partial<ApprovalRecord> = {}, k = keys): ApprovalRecord => signApproval({ v: 1, device, mesh, role, on: true, peer: { id, name: "peer" }, roster: { seq: 1, hash: "h" }, at, n: ulid(at), ...over }, keyOf(k));
  const [a, b] = ["A".repeat(22), "B".repeat(22)] as const;
  const text = (...records: unknown[]) => JSON.stringify({ v: 1, records });

  it("counts only what this device's signer signed, for this device and mesh", () => {
    const good = record("asker", a, T);
    expect(approvalsIn(text(good), owner)).toEqual([good]);
    for (const bad of [
      { ...good, peer: { id: b, name: "peer" } },
      { ...good, role: "approver" },
      { ...good, roster: { seq: 2, hash: "h" } },
      (({ roster: _roster, ...rest }) => rest)(good),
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
    // The newest line about a device counts, and its end is one; made in the same millisecond, the later id is.
    const ended = approvalsIn(text(record("approver", b, T), record("approver", b, T + 1, { on: false }), record("asker", a, T, { n: `${ulid(T).slice(0, 10)}${"0".repeat(16)}` }), record("asker", a, T, { on: false, n: `${ulid(T).slice(0, 10)}${"Z".repeat(16)}` }), record("asker", b, T)), owner);
    expect(approverOf(ended)).toBeUndefined();
    expect(askersOf(ended).map((r) => r.peer.id)).toEqual([b]);
  });

  it("a change keeps the signed lines it was given and drops every other", async () => {
    const path = join(await scratch(), "approvals.json");
    await fs.writeFile(path, text(record("asker", a, T), { forged: true }));
    const add = record("asker", b, T + 1);
    await changeApprovals(path, owner, FS, (all) => [add, ...all]);
    expect((JSON.parse(await fs.readFile(path, "utf8")) as { records: ApprovalRecord[] }).records.map((r) => r.peer.id)).toEqual([b, a]);
  });
});
