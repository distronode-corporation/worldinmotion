// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// The worker service install (agentinstall.ts), rendered and planned only: no systemctl or
// launchctl runs, and nothing is installed. The command around it is in worker-cli.test.ts.

import { loadConfig } from "@worldinmotion/agent";
import { loadCliConfig } from "@worldinmotion/agent/cli-runner";
import type { ServiceSystem } from "@worldinmotion/nightwatch";
import { describe, expect, it } from "vitest";
import {
  installPlan,
  inspectWorker,
  readmeText,
  runnerConfigFor,
  serviceArgv,
  serviceEnv,
  serviceNames,
  serviceWhere,
  signInLines,
  systemdAssignment,
  uninstallPlan,
  workerChecks,
  workerConfigFor,
  workerLayout,
  workerPlist,
  workerUnit,
  WORKER_DAILY_JOBS,
  WORKER_PER_SENDER_PER_HOUR,
  WORKER_SERVICE_MARK,
  WORKER_TIMEOUT_S,
  type InstallSpec,
} from "../src/agentinstall.ts";

const SENDER = "AAAAAAAAAAAAAAAAAAAAAA";

function spec(over: Partial<InstallSpec> = {}): InstallSpec {
  return {
    cli: "codex",
    name: "codex-worker",
    senders: [SENDER],
    acceptDerivedFrom: ["coord@laptop"],
    cwd: "/home/p/src/repo",
    cliPath: "/home/p/.npm-global/bin/codex",
    launch: { node: "/usr/local/bin/node", script: "/usr/local/lib/node_modules/worldinmotion/wim.mjs" },
    wimHome: "/home/p/.config/wim",
    mesh: "MESHID",
    platform: "linux",
    userHome: "/home/p",
    uid: 1000,
    systemctl: "/usr/bin/systemctl",
    ...over,
  };
}

type Ran = { cmd: string; args: readonly string[] };

/** A service system in memory: files in a map, and each program's answer from `answer`. */
function fakeSys(files: Record<string, string> = {}, answer: (cmd: string, args: readonly string[]) => { code: number | null; stdout: string; stderr: string } | Error = () => ({ code: 0, stdout: "", stderr: "" })) {
  const map = new Map(Object.entries(files));
  const runs: Ran[] = [];
  const sys: ServiceSystem = {
    platform: "linux",
    uid: 1000,
    run: async (cmd, args) => {
      runs.push({ cmd, args });
      const a = answer(cmd, args);
      if (a instanceof Error) throw a;
      return a;
    },
    exists: async (p) => map.has(p),
    read: async (p) => {
      if (p.includes("/unreadable/")) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      if (p.includes("/nocode/")) throw new Error("odd");
      return map.get(p);
    },
    write: async (p, t) => void map.set(p, t),
    writeTask: async () => undefined,
    remove: async (p) => void map.delete(p),
  };
  return { sys, map, runs };
}

describe("the files a worker install writes", () => {
  it("lays out everything under the wim home", () => {
    expect(workerLayout("/w", "agy-worker")).toEqual({
      dir: "/w/agents/agy-worker",
      worker: "/w/agents/agy-worker/worker.json",
      runner: "/w/agents/agy-worker/runner.json",
      cliHome: "/w/agents/agy-worker/cli-home",
      readme: "/w/agents/agy-worker/cli-home/README.txt",
      ledger: "/w/agents/agy-worker/state/ledger.json",
      cooldown: "/w/agents/agy-worker/state/cooldown.json",
    });
    expect(serviceNames("codex-worker")).toEqual({ unit: "wim-agent-codex-worker.service", label: "dev.worldinmotion.agent.codex-worker" });
  });

  it("writes a worker config that serve accepts, with the conservative limits", () => {
    const s = spec();
    const at = workerLayout(s.wimHome, s.name);
    const c = loadConfig(workerConfigFor(s, at));
    expect(c.senders).toEqual({ devices: [SENDER], requireTrusted: true, acceptDerivedFrom: ["coord@laptop"] });
    expect(c.wake.mode).toBe("none");
    expect(c.runner.command).toBe("/usr/local/bin/node");
    expect(c.runner.args).toEqual([s.launch.script, "agent", "runner", "--cli", "codex", "--config", at.runner]);
    expect(c.runner.timeoutSeconds).toBe(WORKER_TIMEOUT_S);
    expect(c.runner.passEnv).not.toContain("WIM_HOME");
    expect(c.limits).toMatchObject({ ledgerPath: at.ledger, dailyJobs: 20, perSenderPerHour: WORKER_PER_SENDER_PER_HOUR });
    expect(loadConfig(workerConfigFor(spec({ cli: "agy", name: "agy-worker" }), at)).limits.dailyJobs).toBe(WORKER_DAILY_JOBS.agy);
    expect(WORKER_DAILY_JOBS).toEqual({ codex: 20, agy: 10 });
    expect(WORKER_PER_SENDER_PER_HOUR).toBe(6);
  });

  it("writes a runner config the CLI runner accepts: the CLI in its own home, read-only under cwd", () => {
    const s = spec();
    const at = workerLayout(s.wimHome, s.name);
    const r = loadCliConfig("codex", runnerConfigFor(s, at));
    expect(r).toMatchObject({ command: s.cliPath, cwd: s.cwd, home: at.cliHome, cooldown: { path: at.cooldown, minutes: 30 }, timeoutSeconds: 600, killGraceSeconds: 10 });
    expect(WORKER_TIMEOUT_S).toBeGreaterThan(600 + 10);
  });

  it("runs serve with the config and name, with the wim home and a PATH that finds the CLI and node", () => {
    const s = spec();
    expect(serviceArgv(s, workerLayout(s.wimHome, s.name))).toEqual([s.launch.node, s.launch.script, "agent", "serve", "/home/p/.config/wim/agents/codex-worker/worker.json", "--as", "codex-worker", "--mesh", "MESHID"]);
    expect(serviceEnv(s)).toEqual({ WIM_HOME: s.wimHome, PATH: "/home/p/.npm-global/bin:/usr/local/bin:/usr/bin:/bin" });
  });

  it("says how to sign each CLI in, in its own home, without copying a credential", () => {
    expect(signInLines("codex", "/h").join("\n")).toContain("env CODEX_HOME=/h/.codex codex login --device-auth");
    // For a workspace, the person cannot turn it on themselves (#395).
    expect(signInLines("codex", "/h").join("\n")).toContain("or have the workspace admin do it");
    expect(signInLines("codex", "/h").join("\n")).toContain("codex login --with-api-key");
    expect(signInLines("codex", "/h").join("\n")).toContain("Do not copy auth.json");
    expect(signInLines("agy", "/h").join("\n")).toContain("env HOME=/h agy");
    // A home with a space or a quote is one shell word in each command.
    expect(signInLines("codex", "/tmp/worker home").join("\n")).toContain("env CODEX_HOME='/tmp/worker home/.codex' codex login --device-auth");
    expect(signInLines("agy", "/tmp/it's").join("\n")).toContain("env HOME='/tmp/it'\\''s' agy");
    expect(signInLines("agy", "/tmp/it's").join("\n")).toContain("env HOME='/tmp/it'\\''s' gcloud auth application-default login");
    expect(signInLines("agy", "/h").join("\n")).toContain("gcloud auth application-default login");
    expect(readmeText(spec())).toContain("/home/p/.config/wim/agents/codex-worker/cli-home/.codex");
  });
});

describe("the service files", () => {
  const s = spec({ wimHome: "/home/p/wim 100%", cwd: '/x"y' });
  const argv = serviceArgv(s, workerLayout(s.wimHome, s.name));
  const env = serviceEnv(s);

  it("systemd: a user unit with its mark, the environment, restart on failure with backoff", () => {
    const u = workerUnit(s, argv, env);
    expect(u.split("\n")[0]).toBe(`# ${WORKER_SERVICE_MARK} codex-worker`);
    expect(u).toContain('ExecStart="/usr/local/bin/node" "/usr/local/lib/node_modules/worldinmotion/wim.mjs" "agent" "serve" "/home/p/wim 100%%/agents/codex-worker/worker.json" "--as" "codex-worker"');
    expect(u).toContain(`Environment="WIM_HOME=/home/p/wim 100%%" "PATH=/home/p/.npm-global/bin:/usr/local/bin:/usr/bin:/bin"`);
    for (const line of ["Restart=on-failure", "RestartSec=10", "RestartSteps=6", "RestartMaxDelaySec=600", "StartLimitIntervalSec=0", "NoNewPrivileges=yes", "WantedBy=default.target"]) expect(u).toContain(line);
    expect(u).toContain("Description=wim agent codex-worker (Codex CLI, read-only)");
    expect(workerUnit(spec({ cli: "agy" }), argv, env)).toContain("(Antigravity CLI, read-only)");
    expect(systemdAssignment("A", 'b\\c"d%e$f')).toBe('"A=b\\\\c\\"d%%e$f"');
  });

  it("launchd: an agent with its mark, the environment, restarted after a failed exit", () => {
    const p = workerPlist(spec({ name: "w<1>" }), ["/n", "a&b"], { WIM_HOME: "/h", PATH: "/p" }, "/home/p/Library/Logs/x.log");
    expect(p).toContain(`<!-- ${WORKER_SERVICE_MARK} w<1> -->`);
    expect(p).toContain("<key>Label</key><string>dev.worldinmotion.agent.w<1></string>");
    expect(p).toContain("<string>a&amp;b</string>");
    expect(p).toContain("<key>WIM_HOME</key><string>/h</string>");
    expect(p).toContain("<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>");
    expect(p).toContain("<key>ThrottleInterval</key><integer>60</integer>");
    expect(p).toContain("<key>StandardErrorPath</key><string>/home/p/Library/Logs/x.log</string>");
  });

  it("puts each in the person's own directories", () => {
    expect(serviceWhere("linux", "/home/p", "codex-worker")).toEqual({ where: "/home/p/.config/systemd/user/wim-agent-codex-worker.service", log: "journalctl --user -u wim-agent-codex-worker.service" });
    expect(serviceWhere("darwin", "/Users/p", "agy-worker")).toEqual({ where: "/Users/p/Library/LaunchAgents/dev.worldinmotion.agent.agy-worker.plist", log: "/Users/p/Library/Logs/wim-agent-agy-worker.log" });
  });
});

describe("the plans", () => {
  it("Linux: the files, then daemon-reload, enable and restart of the user unit", () => {
    const plan = installPlan(spec());
    expect(plan.kind).toBe("systemd");
    const steps = plan.steps.map((st) => ("write" in st ? `write ${st.write}` : "run" in st ? `run ${[st.run.cmd, ...st.run.args].join(" ")}` : `remove ${st.remove}`));
    expect(steps).toEqual([
      "write /home/p/.config/wim/agents/codex-worker/runner.json",
      "write /home/p/.config/wim/agents/codex-worker/worker.json",
      "write /home/p/.config/wim/agents/codex-worker/cli-home/README.txt",
      // Makes CODEX_HOME, which codex refuses to sign in to when it does not exist.
      "write /home/p/.config/wim/agents/codex-worker/cli-home/.codex/README.txt",
      "write /home/p/.config/systemd/user/wim-agent-codex-worker.service",
      "run /usr/bin/systemctl --user daemon-reload",
      "run /usr/bin/systemctl --user enable wim-agent-codex-worker.service",
      "run /usr/bin/systemctl --user restart wim-agent-codex-worker.service",
    ]);
    // agy's home is the cli-home itself: no .codex.
    expect(installPlan(spec({ cli: "agy", name: "agy-worker" })).steps.some((st) => "write" in st && st.write.includes(".codex"))).toBe(false);
    expect(uninstallPlan("linux", "/home/p", "codex-worker", 1000, "/bin/systemctl", true).steps).toEqual([
      { run: { cmd: "/bin/systemctl", args: ["--user", "disable", "--now", "wim-agent-codex-worker.service"] } },
      { remove: "/home/p/.config/systemd/user/wim-agent-codex-worker.service" },
      { run: { cmd: "/bin/systemctl", args: ["--user", "daemon-reload"] } },
    ]);
  });

  it("macOS: the files, then bootout (a failure is fine) and bootstrap into the GUI domain", () => {
    const plan = installPlan(spec({ platform: "darwin", userHome: "/Users/p", uid: 501 }));
    expect(plan.kind).toBe("launchd");
    expect(plan.steps.slice(5)).toEqual([
      { run: { cmd: "/bin/launchctl", args: ["bootout", "gui/501/dev.worldinmotion.agent.codex-worker"], tolerate: "it fails when no earlier copy is loaded" } },
      { run: { cmd: "/bin/launchctl", args: ["bootstrap", "gui/501", "/Users/p/Library/LaunchAgents/dev.worldinmotion.agent.codex-worker.plist"] } },
    ]);
    expect(uninstallPlan("darwin", "/Users/p", "codex-worker", 501, "", true).steps).toEqual([{ run: { cmd: "/bin/launchctl", args: ["bootout", "gui/501/dev.worldinmotion.agent.codex-worker"] } }, { remove: "/Users/p/Library/LaunchAgents/dev.worldinmotion.agent.codex-worker.plist" }]);
    expect(uninstallPlan("darwin", "/Users/p", "codex-worker", 501, "", false).steps).toEqual([{ remove: "/Users/p/Library/LaunchAgents/dev.worldinmotion.agent.codex-worker.plist" }]);
  });
});

describe("inspectWorker", () => {
  const unit = "/home/p/.config/systemd/user/wim-agent-codex-worker.service";
  const plist = "/Users/p/Library/LaunchAgents/dev.worldinmotion.agent.codex-worker.plist";

  it("Linux: reads the unit and what the user manager says", async () => {
    const show = "LoadState=loaded\nActiveState=active\nSubState=running";
    const ours = fakeSys({ [unit]: `# ${WORKER_SERVICE_MARK} codex-worker\n` }, () => ({ code: 0, stdout: show, stderr: "" }));
    expect(await inspectWorker("linux", "/home/p", "codex-worker", 1000, "/usr/bin/systemctl", ours.sys)).toEqual({ text: `# ${WORKER_SERVICE_MARK} codex-worker\n`, ours: true, loaded: true, known: true, state: "active (running)" });
    expect(ours.runs).toEqual([{ cmd: "/usr/bin/systemctl", args: ["--user", "show", "wim-agent-codex-worker.service", "--property=LoadState,ActiveState,SubState"] }]);
    const other = fakeSys({ [unit]: "[Unit]\n" }, () => ({ code: 0, stdout: "LoadState=not-found", stderr: "" }));
    expect(await inspectWorker("linux", "/home/p", "codex-worker", 1000, "/usr/bin/systemctl", other.sys)).toEqual({ text: "[Unit]\n", ours: false, loaded: false, known: true, state: "not-found" });
    const down = fakeSys({}, () => new Error("no bus"));
    expect(await inspectWorker("linux", "/home/p", "codex-worker", 1000, "/usr/bin/systemctl", down.sys)).toEqual({ text: undefined, ours: false, loaded: false, known: false, state: "the user manager did not answer: no bus" });
    const odd = fakeSys({}, () => ({ code: 0, stdout: "", stderr: "" }));
    expect((await inspectWorker("linux", "/home/p", "codex-worker", 1000, "/usr/bin/systemctl", odd.sys)).state).toBe("the user manager did not answer: exit code 0");
  });

  it("macOS: reads the plist and what launchctl says", async () => {
    const run = (code: number, stdout = "") => fakeSys({ [plist]: `<!-- ${WORKER_SERVICE_MARK} codex-worker -->` }, () => ({ code, stdout, stderr: "" })).sys;
    expect(await inspectWorker("darwin", "/Users/p", "codex-worker", 501, "", run(0, "\tstate = running\n"))).toMatchObject({ ours: true, loaded: true, state: "running" });
    expect(await inspectWorker("darwin", "/Users/p", "codex-worker", 501, "", run(0, "nothing"))).toMatchObject({ loaded: true, state: "loaded" });
    expect(await inspectWorker("darwin", "/Users/p", "codex-worker", 501, "", run(113))).toMatchObject({ loaded: false, known: true, state: "not loaded" });
    expect(await inspectWorker("darwin", "/Users/p", "codex-worker", 501, "", run(5, "odd"))).toMatchObject({ loaded: false, known: false, state: "launchctl did not say: odd" });
  });
});

describe("workerChecks", () => {
  const s = spec();
  const at = workerLayout(s.wimHome, s.name);
  const unit = "/home/p/.config/systemd/user/wim-agent-codex-worker.service";
  const good = (): Record<string, string> => ({
    [at.worker]: JSON.stringify(workerConfigFor(s, at)),
    [at.runner]: JSON.stringify(runnerConfigFor(s, at)),
    [unit]: `# ${WORKER_SERVICE_MARK} codex-worker\n`,
  });
  const answer = (show = "LoadState=loaded\nActiveState=active\nSubState=running", version: { code: number | null; stdout: string; stderr: string } | Error = { code: 0, stdout: "codex-cli 0.200.0\n", stderr: "" }) => (cmd: string, args: readonly string[]) =>
    args[0] === "--version" ? version : { code: 0, stdout: show, stderr: "" };
  const check = (files: Record<string, string>, ans = answer(), executable = true, cli: "codex" | "agy" = "codex", name = "codex-worker") =>
    workerChecks(cli, name, s.wimHome, "linux", "/home/p", 1000, "/usr/bin/systemctl", { sys: fakeSys(files, ans).sys, executable: async () => executable });

  it("passes a healthy install, naming the CLI's version", async () => {
    const out = await check(good());
    expect(out.every((c) => c.ok)).toBe(true);
    expect(out.map((c) => c.line)).toEqual([
      `ok      ${at.worker}`,
      `ok      ${at.runner}`,
      "ok      codex codex-cli 0.200.0 (/home/p/.npm-global/bin/codex)",
      `ok      no MCP server or hook for codex in ${at.cliHome}`,
      "ok      the service is active (running)",
    ]);
  });

  it("says what is missing", async () => {
    const out = await check({});
    expect(out.map((c) => c.line)).toEqual([`MISSING ${at.worker}: run wim agent install --cli codex`, `MISSING ${at.runner}`, `MISSING the service ${unit}`]);
    const named = await check({}, answer(), true, "agy", "other");
    expect(named[0]!.line).toBe("MISSING /home/p/.config/wim/agents/other/worker.json: run wim agent install --cli agy --as other");
  });

  it("says what is wrong: bad configs, no CLI, a failing --version, a service not ours or not running", async () => {
    const bad = await check({ ...good(), [at.worker]: "{", [at.runner]: JSON.stringify({ cwd: "rel" }) });
    expect(bad[0]!.line).toMatch(/^PROBLEM .*worker\.json: /);
    expect(bad[1]!.line).toMatch(/^PROBLEM .*runner\.json: invalid codex runner config/);
    const invalid = await check({ ...good(), [at.worker]: JSON.stringify({ senders: {} }) });
    expect(invalid[0]!.line).toContain("invalid worker config:; ");
    expect((await check(good(), answer(), false))[2]!.line).toBe("MISSING the codex CLI at /home/p/.npm-global/bin/codex: install it, or run wim agent install again");
    expect((await check(good(), answer(undefined, { code: 1, stdout: "", stderr: "boom" })))[2]!.line).toBe("PROBLEM /home/p/.npm-global/bin/codex --version: boom");
    expect((await check(good(), answer(undefined, { code: 0, stdout: "", stderr: "" })))[2]!.line).toBe("PROBLEM /home/p/.npm-global/bin/codex --version: exit code 0");
    expect((await check(good(), answer(undefined, new Error("spawn EACCES"))))[2]!.line).toBe("PROBLEM /home/p/.npm-global/bin/codex --version: spawn EACCES");
    expect((await check({ ...good(), [unit]: "[Unit]\n" })).at(-1)!.line).toBe(`PROBLEM ${unit} was not written by wim agent install`);
    expect((await check(good(), answer("LoadState=loaded\nActiveState=failed\nSubState=failed"))).at(-1)!.line).toBe("PROBLEM the service is not running: failed (failed)");
    expect((await check(good(), answer("LoadState=masked"))).at(-1)!.line).toBe("PROBLEM the service is not running: masked");
  });

  it("finds an MCP server or hook in the CLI's home, or a file it cannot read", async () => {
    const hooks = await check({ ...good(), [`${at.cliHome}/.codex/hooks.json`]: JSON.stringify({ hooks: { Stop: [{ command: "wim hook codex" }] } }) });
    expect(hooks[3]!.line).toBe(`PROBLEM ${at.cliHome}/.codex/hooks.json: hooks configured; the runner will not start codex until it is gone`);
    const empty = await check({ ...good(), [`${at.cliHome}/.codex/hooks.json`]: "  " });
    expect(empty[3]!.ok).toBe(true);
    const none = await check({ ...good(), [`${at.cliHome}/.codex/hooks.json`]: '{"hooks":{"Stop":[]}}' });
    expect(none[3]!.ok).toBe(true);
    const broken = await check({ ...good(), [`${at.cliHome}/.codex/hooks.json`]: "{" });
    expect(broken[3]!.line).toContain("hooks.json: not valid JSON");
    const a = spec({ cli: "agy", name: "agy-worker", cwd: "/w/repo" });
    const aat = workerLayout(a.wimHome, a.name);
    const agyFiles = {
      [aat.worker]: JSON.stringify(workerConfigFor(a, aat)),
      [aat.runner]: JSON.stringify({ ...runnerConfigFor(a, aat), home: undefined, cwd: "/w/repo" }),
      [`/home/p/.gemini/config/mcp_config.json`]: JSON.stringify({ mcpServers: { worldinmotion: { command: "node" } } }),
      ["/w/repo/.agents/hooks.json"]: JSON.stringify({ x: { Stop: [{}] } }),
    };
    const out = await workerChecks("agy", "agy-worker", a.wimHome, "linux", "/home/p", 1000, "/usr/bin/systemctl", { sys: fakeSys(agyFiles, answer()).sys, executable: async () => true });
    expect(out.map((c) => c.line).filter((l) => l.startsWith("PROBLEM /"))).toEqual([
      "PROBLEM /home/p/.gemini/config/mcp_config.json: MCP servers enabled: worldinmotion; the runner will not start agy until it is gone",
      "PROBLEM /w/repo/.agents/hooks.json: hooks configured; the runner will not start agy until it is gone",
    ]);
    const clean = await workerChecks("agy", "agy-worker", a.wimHome, "linux", "/home/p", 1000, "/usr/bin/systemctl", { sys: fakeSys({ [aat.runner]: JSON.stringify(runnerConfigFor(a, aat)) }, answer()).sys, executable: async () => true });
    expect(clean.find((c) => c.line.includes("no MCP server"))!.line).toBe(`ok      no MCP server or hook for agy in ${aat.cliHome} or /w/repo/.agents`);
    for (const [home, why] of [
      ["/x/unreadable", "EACCES"],
      ["/x/nocode", "error"],
    ] as const) {
      const out = await workerChecks("codex", "codex-worker", s.wimHome, "linux", "/home/p", 1000, "/usr/bin/systemctl", {
        sys: fakeSys({ [at.runner]: JSON.stringify({ ...runnerConfigFor(s, at), home }) }, answer()).sys,
        executable: async () => true,
      });
      expect(out.find((c) => c.line.includes("hooks.json"))!.line).toBe(`PROBLEM ${home}/.codex/hooks.json: not read (${why}); the runner will not start codex until it is gone`);
    }
  });

  it("macOS: a running launchd agent passes", async () => {
    const plist = "/Users/p/Library/LaunchAgents/dev.worldinmotion.agent.codex-worker.plist";
    const sys = fakeSys({ [plist]: `<!-- ${WORKER_SERVICE_MARK} codex-worker -->` }, () => ({ code: 0, stdout: "state = running", stderr: "" })).sys;
    const out = await workerChecks("codex", "codex-worker", "/w", "darwin", "/Users/p", 501, "", { sys, executable: async () => true });
    expect(out.at(-1)!.line).toBe("ok      the service is running");
  });
});
