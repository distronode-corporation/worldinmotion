// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { agentAncestor, ancestry, controllingTerminal, oneShotAbove, oneShotLine, parseChain, POINTER_LEVELS, processFacts, procStat, psTable, realAncestryDeps, realSignerChecks, sameProcess, type AncestryDeps } from "../src/ancestry.ts";
import { processIo, type Proc } from "../src/io.ts";

/** `/proc/<pid>/stat` for a process: the name in parentheses, then the fields, starttime 22nd. */
const stat = (pid: number, name: string, ppid: number, start: number): string =>
  `${pid} (${name}) S ${ppid} ${Array.from({ length: 17 }, () => "0").join(" ")} ${start} 0 0\n`;

function linux(table: Record<number, string>): AncestryDeps {
  return {
    platform: "linux",
    pid: 10,
    ppid: 9,
    readFile: async (path) => {
      const pid = Number(/^\/proc\/(\d+)\/stat$/.exec(path)![1]);
      if (table[pid] === undefined) throw new Error("ENOENT");
      return table[pid]!;
    },
    execFile: async () => {
      throw new Error("not on linux");
    },
  };
}

describe("ancestry", () => {
  it("reads a /proc stat line, whatever the command name holds", () => {
    expect(procStat(stat(5, "node", 4, 123))).toEqual({ ppid: 4, start: "123" });
    expect(procStat(stat(5, "a ) b (", 4, 77))).toEqual({ ppid: 4, start: "77" });
    expect(procStat("garbage")).toBeUndefined();
    expect(procStat("5 (x) S notanumber")).toBeUndefined();
    expect(procStat("5 (x) S 4 0")).toBeUndefined();
  });

  it("walks /proc on Linux, nearest first, up to the level asked for", async () => {
    const d = linux({ 10: stat(10, "hook", 9, 100), 9: stat(9, "sh", 8, 90), 8: stat(8, "agent", 1, 80), 1: stat(1, "init", 0, 1) });
    expect(await ancestry(d, 8)).toEqual([
      { pid: 9, start: "90" },
      { pid: 8, start: "80" },
      { pid: 1, start: "1" },
    ]);
    expect(await ancestry(d, 2)).toEqual([
      { pid: 9, start: "90" },
      { pid: 8, start: "80" },
    ]);
    // A parent that cannot be read ends the chain there; so does this process itself.
    expect(await ancestry(linux({ 10: stat(10, "hook", 9, 100) }), 8)).toEqual([]);
    expect(await ancestry(linux({}), 8)).toEqual([]);
  });

  it("asks ps once on macOS, with a fixed locale and time zone", async () => {
    const calls: Array<[string, readonly string[], Record<string, string>]> = [];
    const out = ["   10     9 Thu Nov  6 21:00:03 2026", "    9     8 Thu Nov  6 21:00:02 2026", "    8     1 Thu Nov  6 21:00:01 2026", "not a row", "    1     0 Thu Nov  6 08:00:00 2026", ""].join("\n");
    const d: AncestryDeps = {
      platform: "darwin",
      pid: 10,
      ppid: 9,
      readFile: async () => "",
      execFile: async (file, args, env) => {
        calls.push([file, args, env]);
        return out;
      },
    };
    expect(await ancestry(d, 3)).toEqual([
      { pid: 9, start: "Thu Nov  6 21:00:02 2026" },
      { pid: 8, start: "Thu Nov  6 21:00:01 2026" },
      { pid: 1, start: "Thu Nov  6 08:00:00 2026" },
    ]);
    expect(calls).toEqual([["/bin/ps", ["-A", "-o", "pid=,ppid=,lstart="], { LC_ALL: "C", TZ: "UTC" }]]);
    // ps that fails gives no chain.
    expect(await ancestry({ ...d, execFile: async () => Promise.reject(new Error("no ps")) }, 3)).toEqual([]);
    expect(psTable("  5  4 x")).toEqual(new Map([[5, { ppid: 4, start: "x" }]]));
  });

  it("knows only the direct parent elsewhere, with no start time", async () => {
    const d: AncestryDeps = { platform: "win32", pid: 10, ppid: 9, readFile: async () => "", execFile: async () => "" };
    expect(await ancestry(d, 3)).toEqual([{ pid: 9, start: "" }]);
    expect(await ancestry({ ...d, ppid: 0 }, 3)).toEqual([]);
    expect(await ancestry(d, 0)).toEqual([]);
  });

  it("reads this machine for real", async () => {
    const d = realAncestryDeps(process.platform);
    expect(d.pid).toBe(process.pid);
    expect(d.ppid).toBe(process.ppid);
    expect(await d.readFile(import.meta.filename)).toContain("reads this machine for real");
    expect(await d.execFile(process.execPath, ["-e", "process.stdout.write(process.env.W1_ANC ?? '')"], { W1_ANC: "seen" })).toBe("seen");
    await expect(d.execFile(process.execPath, ["-e", "process.exit(3)"], {})).rejects.toThrow();
    const chain = await ancestry(d, 2);
    // On Linux and macOS the real parent comes first; elsewhere it is the parent alone.
    expect(chain[0]?.pid).toBe(process.ppid);
  });

  it("gives the CLI its own process's chain", async () => {
    const proc = { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), platform: "win32", pid: 7, ppid: 50, cwd: () => "/", once: () => undefined, on: () => undefined } as unknown as Proc;
    const io = processIo(proc, { homedir: () => "/h", hostname: () => "h", kill: () => undefined, wim: () => [] });
    expect(await io.ancestry!(3)).toEqual([{ pid: 50, start: "" }]);
    expect(await io.oneShotAbove!()).toBe(false);
  });

  it("compares processes by pid and start time, and reads a chain back strictly", () => {
    expect(sameProcess({ pid: 1, start: "a" }, { pid: 1, start: "a" })).toBe(true);
    expect(sameProcess({ pid: 1, start: "a" }, { pid: 1, start: "b" })).toBe(false);
    expect(sameProcess({ pid: 1, start: "a" }, { pid: 2, start: "a" })).toBe(false);
    expect(parseChain([{ pid: 3, start: "x", extra: 1 }])).toEqual([{ pid: 3, start: "x" }]);
    expect(parseChain([])).toEqual([]);
    expect(parseChain("no")).toBeUndefined();
    expect(parseChain(Array.from({ length: POINTER_LEVELS + 1 }, (_, i) => ({ pid: i + 1, start: "" })))).toBeUndefined();
    for (const bad of [null, 5, { pid: 0, start: "" }, { pid: 1.5, start: "" }, { pid: 1 }, { pid: 1, start: "x".repeat(65) }]) expect(parseChain([bad])).toBeUndefined();
  });
});

/** A Linux machine of `procs`: each pid's parent, command line and environment; `unreadable` environs fail. */
function procs(table: Record<number, { ppid: number; argv?: string[]; env?: string[] }>, unreadable: number[] = []): AncestryDeps {
  return {
    platform: "linux",
    pid: 10,
    ppid: 9,
    readFile: async (path) => {
      const m = /^\/proc\/(\d+|self)\/(stat|cmdline|environ)$/.exec(path)!;
      const pid = m[1] === "self" ? 10 : Number(m[1]);
      const p = table[pid];
      if (p === undefined || (m[2] === "environ" && unreadable.includes(pid)) || (m[2] === "cmdline" && p.argv === undefined)) throw new Error("EACCES");
      if (m[2] === "stat") return stat(pid, "x", p.ppid, pid);
      return `${(m[2] === "cmdline" ? p.argv! : (p.env ?? [])).join("\0")}\0`;
    },
    execFile: async () => {
      throw new Error("not on linux");
    },
  };
}

describe("a print-mode run above wim mcp (#393)", () => {
  it("is told from its command line, up to the prompt", () => {
    const yes = ["claude -p hi", "claude --print", "/usr/bin/claude --model opus -p hi", "node /opt/claude -p hi there -x", "agy -p hi", "agy --prompt hi", "agy -p=Reply with exactly OK", "agy --print=hi", "agy --prompt=hi", "agy -print=hi", "agy --print=false", "agy --model=x -p=hi", "antigravity --print", "codex exec hi", "codex exec -c a=b --model gpt hi", "codex -c a=b exec hi", "claude --model=opus --verbose -p hi", "claude --permission-prompt-tool mcp__a__b -p hi", "node /opt/codex.js -m gpt e hi", "codex exec --json hi"];
    const no = ["claude", "claude hi", "claude run mkdir -p x", "claude --model opus run mkdir -p x", "claude -c -p hi", "claude -p --resume abc hi", "claude -p --session-id=1 hi", "claude --prompt hi", "agy", "agy -p --conversation 1 hi", "agy -p=hi --conversation=1", "agy -conversation=1 -p=hi", "agy --print-timeout=5s", "agy --prompt-interactive=hi", "claude -p=hi", "claude --print=hi", "claude --print=false", "codex", "codex exec resume 1", "codex fix exec", "codex exec -c a=b resume 1", "claude --verbose explain -p", "claude -p --system-prompt-file p.txt --session-id 1 hi", "claude -p hi --resume 1", "claude -p --tools a b --session-id 1", "claude --unknown value -p hi", "gemini -p hi", "node /opt/aider.js -p"];
    for (const line of yes) expect(oneShotLine(line.split(" ")), line).toBe(true);
    for (const line of no) expect(oneShotLine(line.split(" ")), line).toBe(false);
    for (const line of ["", "bash -c claude", "python agent.py -p x", "constructor -p"]) expect(oneShotLine(line.split(" ").filter((w) => w !== "")), line).toBeUndefined();
  });

  it("is the nearest agent's, through a launcher, and none where no command line can be read", async () => {
    const npx = { ppid: 8, argv: ["npm", "exec", "worldinmotion"] };
    expect(await oneShotAbove(procs({ 10: { ppid: 9 }, 9: npx, 8: { ppid: 7, argv: ["claude", "-p", "hi"] }, 7: { ppid: 0 } }))).toBe(true);
    // One argument on Linux, spaces and all.
    for (const [argv, one] of [[["agy", "-p=Reply with exactly OK"], true], [["agy", "--print=hi -c"], true], [["claude", "-p=hi"], false]] as const) {
      expect(await oneShotAbove(procs({ 10: { ppid: 9 }, 9: { ppid: 8, argv: [...argv] }, 8: { ppid: 0 } })), argv[1]).toBe(one);
    }
    // An interactive agent inside a print-mode one's shell is interactive.
    expect(await oneShotAbove(procs({ 10: { ppid: 9 }, 9: { ppid: 8, argv: ["claude"] }, 8: { ppid: 7, argv: ["claude", "-p", "hi"] }, 7: { ppid: 0 } }))).toBe(false);
    // So is one whose print mode is not known here: the outer agent's options say nothing of it.
    expect(await oneShotAbove(procs({ 10: { ppid: 9 }, 9: { ppid: 8, argv: ["gemini"] }, 8: { ppid: 7, argv: ["claude", "-p", "hi"] }, 7: { ppid: 0 } }))).toBe(false);
    expect(await oneShotAbove(procs({ 10: { ppid: 9 }, 9: { ppid: 0 } }))).toBe(false);
    expect(await oneShotAbove({ ...procs({}), platform: "win32" })).toBe(false);
  });
});

/** A Mac as `ps` prints it (simulated): one agent of `command` above, started with `environment`; `both` is what `-E` prints. */
const macWith = (command: string, environment: string, both = `${command} ${environment}`): AncestryDeps => ({
  platform: "darwin",
  pid: 10,
  ppid: 9,
  readFile: async () => "",
  execFile: async (_f, args) => (args[0] === "-A" ? "10 9 Mon Jan 1 00:00:00 2026\n9 1 Mon Jan 1 00:00:00 2026\n" : args.at(-1) !== "9" ? "" : args[0] === "-E" ? `${both}\n` : `${command}\n`),
});

describe("a command line read from ps on macOS", () => {
  it("holds no word of the environment, and keeps the words with `=`", async () => {
    const env = "TERM=xterm LESS=-R -p HOME=/h";
    expect(await processFacts(macWith("claude", env), 9)).toEqual({ argv: ["claude"], env: { TERM: "xterm", LESS: "-R", HOME: "/h" } });
    for (const [line, one] of [
      ["claude", false],
      ["claude -p hi", true],
      ["claude -p --mcp-config a=b.json --resume abc hi", false],
      ["claude -p --mcp-config a=b.json hi", true],
      ["codex -c model=x exec hi", true],
      ["agy -p=Reply with exactly OK", true],
      ["agy --print=hi", true],
      ["claude -p=hi", false],
    ] as const) expect(await oneShotAbove(macWith(line, env)), line).toBe(one);
  });

  it("is none's to judge when the two outputs do not agree, though an agent is still named", async () => {
    // `ps -E` failed, `ps` failed, or the program changed its title in between.
    for (const mac of [macWith("claude -p hi", "", ""), macWith("", "", "claude -p hi TERM=xterm"), macWith("claude -p hi", "", "claude -print TERM=xterm")]) {
      expect(await oneShotAbove(mac)).toBe(false);
      expect(await agentAncestor(mac)).toMatch(/ runs claude$/);
    }
    // A program started with no environment, and a variable that is only an argument.
    expect(await processFacts(macWith("claude -p hi", "", "claude -p hi"), 9)).toEqual({ argv: ["claude", "-p", "hi"], env: {} });
    expect(await processFacts(macWith("env2 A=1", "B=2"), 9)).toEqual({ argv: ["env2", "A=1"], env: { B: "2" } });
  });

  it("still names an agent's program an interpreter runs past an option with a value", async () => {
    expect(await agentAncestor(macWith("node --max-old-space-size=4096 /opt/claude.js", "TERM=xterm"))).toMatch(/ runs claude$/);
    expect(await agentAncestor(macWith("/opt/a=b/claude", "TERM=xterm"))).toMatch(/ runs claude$/);
    for (const [line, name] of [["node --import ./b.js /opt/claude.js", "claude"], ["node --inspect -r ./a.js /opt/codex.js", "codex"], ["python3 -m aider", "aider"]] as const) {
      expect(await agentAncestor(macWith(line, "TERM=xterm")), line).toMatch(new RegExp(` runs ${name}$`));
    }
    // A word after the program, or after another program's option, is none.
    for (const line of ["node --inspect app.js claude", "node --inspect", "bash -c claude", "make MODE=dev claude"]) expect(await agentAncestor(macWith(line, "TERM=xterm")), line).toBeUndefined();
    expect(oneShotLine(["node", "--max-old-space-size=4096", "/opt/claude.js", "-p", "hi"])).toBe(true);
  });
});

describe("an agent above the signer", () => {
  it("is one started with an agent's variables, or running an agent's program, anywhere up the chain", async () => {
    const shell = { ppid: 8, argv: ["bash"], env: ["HOME=/h", "CLAUDECODE=1", "junk"] };
    expect(await agentAncestor(procs({ 10: { ppid: 9 }, 9: { ppid: 8, argv: ["script", "-qc", "wim  agent\tstart"], env: [] }, 8: shell, 7: { ppid: 0 } }))).toBe("process 8 above this signer (bash) has CLAUDECODE set");
    expect(await agentAncestor(procs({ 10: { ppid: 9 }, 9: { ppid: 8, argv: ["/usr/bin/node", "/opt/lib/codex.js"] }, 8: { ppid: 0 } }))).toBe("process 9 above this signer (/usr/bin/node /opt/lib/codex.js) runs codex");
    expect(await agentAncestor(procs({ 10: { ppid: 9 }, 9: { ppid: 8, argv: ["C:\\bin\\claude.exe"] }, 8: { ppid: 0 } }))).toMatch(/runs claude$/);
    // Antigravity's CLI is `agy`.
    expect(await agentAncestor(procs({ 10: { ppid: 9 }, 9: { ppid: 8, argv: ["/home/me/.local/bin/agy"] }, 8: { ppid: 0 } }))).toBe("process 9 above this signer (/home/me/.local/bin/agy) runs agy");
    // A parent whose command line cannot be read is passed over; an environment that cannot be read is none.
    expect(await agentAncestor(procs({ 10: { ppid: 9 }, 9: { ppid: 8 }, 8: { ppid: 7, argv: ["sshd"], env: ["CLAUDECODE=1"] }, 7: { ppid: 0 } }, [8]))).toBeUndefined();
    expect(await agentAncestor(procs({ 10: { ppid: 9 }, 9: { ppid: 8, argv: ["bash"], env: ["TERM=xterm"] }, 8: { ppid: 0, argv: ["systemd"] } }))).toBeUndefined();
  });

  it("is read from ps on macOS, and not at all elsewhere", async () => {
    const calls: Array<readonly string[]> = [];
    const mac: AncestryDeps = {
      platform: "darwin",
      pid: 10,
      ppid: 9,
      readFile: async () => "",
      execFile: async (_f, args) => {
        calls.push(args);
        if (args[0] === "-A") return "10 9 Mon Jan 1 00:00:00 2026\n9 1 Mon Jan 1 00:00:00 2026\n";
        return args.at(-1) === "9" ? `/bin/zsh -l${args[0] === "-E" ? " TERM=xterm GEMINI_CLI=1" : ""}\n` : "";
      },
    };
    expect(await processFacts(mac, 9)).toEqual({ argv: ["/bin/zsh", "-l"], env: { TERM: "xterm", GEMINI_CLI: "1" } });
    expect(await processFacts(mac, 5)).toBeUndefined();
    expect(await processFacts({ ...mac, execFile: async () => Promise.reject(new Error("no ps")) }, 9)).toBeUndefined();
    expect(calls).toContainEqual(["-E", "-ww", "-o", "command=", "-p", "9"]);
    expect(calls).toContainEqual(["-ww", "-o", "command=", "-p", "9"]);
    expect(await agentAncestor(mac)).toBe("process 9 above this signer (/bin/zsh -l) has GEMINI_CLI set");
    expect(await processFacts({ ...mac, platform: "win32" }, 9)).toBeUndefined();
    expect(await agentAncestor({ ...mac, platform: "win32" })).toBeUndefined();
  });

  it("checks the signer's input is its controlling terminal, and names its parent", async () => {
    const line = (tty: number): string => `10 (wim) S 9 10 10 ${tty} 10 0\n`;
    expect(controllingTerminal(line(34816), 34816)).toBeUndefined();
    expect(controllingTerminal(line(34816), 34817)).toBe("this signer's input is not its controlling terminal");
    expect(controllingTerminal(line(0), 0)).toBe("this signer has no controlling terminal");
    expect(controllingTerminal("garbage", 0)).toBe("this signer has no controlling terminal");
    const d = procs({ 10: { ppid: 9 }, 9: { ppid: 0, argv: ["gnome-terminal", "--", "wim"] } });
    const checks = realSignerChecks({ ...d, readFile: async (p) => (p === "/proc/self/stat" ? line(5) : d.readFile(p)) }, () => 5);
    expect(await checks.terminal()).toBeUndefined();
    expect(await checks.askedBy()).toBe("gnome-terminal -- wim");
    expect(await checks.agentAncestor()).toBeUndefined();
    expect(await realSignerChecks({ ...d, readFile: async () => Promise.reject(new Error("no proc")) }, () => 5).terminal()).toBe("this signer has no controlling terminal");
    const mac = realSignerChecks({ ...d, platform: "darwin", execFile: async () => "" }, () => 5);
    expect(await mac.terminal()).toBeUndefined();
    expect(await mac.askedBy()).toBeUndefined();
  });

  it("is checked for this process by the CLI", async () => {
    const proc = { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), platform: "win32", pid: 7, ppid: 50, cwd: () => "/", once: () => undefined, on: () => undefined } as unknown as Proc;
    const io = processIo(proc, { homedir: () => "/h", hostname: () => "h", kill: () => undefined, wim: () => [] });
    expect(await io.signerChecks!.agentAncestor()).toBeUndefined();
    expect(await io.signerChecks!.terminal()).toBeUndefined();
    expect(await io.signerChecks!.askedBy()).toBeUndefined();
    // On Linux it reads this process's own stat and standard input.
    const linuxIo = processIo({ ...proc, platform: "linux" } as Proc, { homedir: () => "/h", hostname: () => "h", kill: () => undefined, wim: () => [] });
    expect(["string", "undefined"]).toContain(typeof (await linuxIo.signerChecks!.terminal()));
  });
});
