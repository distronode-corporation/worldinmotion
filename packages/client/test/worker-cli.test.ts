// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// `wim agent init|doctor|run|runner|privileged` through the CLI, on real files and a real mesh on
// the in-process relay. The serve path and the jobs themselves are in worker-e2e.test.ts.

import { promises as fs } from "node:fs";
import { delimiter, dirname, join, sep } from "node:path";
import type { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import { PLACEHOLDER, type DoctorDeps } from "@worldinmotion/agent";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { ServiceSystem } from "@worldinmotion/nightwatch";
import { kindOf, kitCandidates, sdkFrom, statOf, which } from "../src/workercli.ts";
import { makeMesh, newDevice, RelayHarness, run, said, scratch, term, type TestDevice } from "./helpers.ts";

const POSIX = process.platform !== "win32";
let relay: RelayHarness;
let sender: TestDevice;
let worker: TestDevice;
let dir: string;
let stub: string;
let meshId: string;

beforeAll(async () => {
  relay = new RelayHarness();
  const made = await makeMesh(relay, ["laptop", "worker"]);
  [sender, worker] = made.devices as [TestDevice, TestDevice];
  meshId = made.mesh;
  dir = await scratch("worker-cli");
  stub = join(dir, "stub.mjs");
  await fs.writeFile(stub, `let s = ""; process.stdin.on("data", (c) => (s += c)); process.stdin.on("end", () => process.stdout.write("ok " + JSON.parse(s).id));`);
}, 60_000);

/** A terminal on the worker device whose "wim" is the stub runner, and doctor probes that answer no. */
function wt(extra: Parameters<typeof term>[2] = {}, env: Record<string, string | undefined> = {}) {
  const doctor: Partial<DoctorDeps> = { probe: async () => "no" };
  return term(worker.root, relay, { wim: () => [process.execPath, stub], workerDoctor: doctor, ...extra }, env);
}

/** What the command reads on stdin. */
const feed = (t: ReturnType<typeof wt>, text: string): void => void (t.io.stdin as PassThrough).end(text);

async function fresh(name: string): Promise<string> {
  const d = join(dir, name);
  await fs.mkdir(d);
  return join(d, "worker.json");
}

describe("wim agent", () => {
  it("names its actions, and needs a config path", async () => {
    const t = wt();
    expect(await run(t, "agent")).toBe(1);
    expect(t.err.join("\n")).toContain("wim agent init <config>");
    const u = wt();
    expect(await run(u, "agent", "doctor")).toBe(1);
    expect(u.err.join("\n")).toContain("a worker config path is required");
    expect(await run(wt(), "agent", "fly", "x")).toBe(1);
  });

  it("is in wim help, and refuses another command's flags", async () => {
    const t = wt();
    expect(await run(t, "help", "agent")).toBe(0);
    expect(said(t)).toContain("wim agent serve <config>");
    const u = wt();
    expect(await run(u, "agent", "doctor", "x", "--relay", "ws://x")).toBe(2);
  });

  // The rest of `--cli` is tested on Linux and macOS (below); this part runs on every OS.
  it("install, uninstall and doctor --cli make a service on Linux and macOS only", async () => {
    for (const action of ["install", "uninstall", "doctor"]) {
      const t = wt({ platform: "win32" });
      expect(await run(t, "agent", action, "--cli", "codex")).toBe(1);
      expect(said(t)).toContain(`wim agent ${action} makes a service on Linux and macOS only`);
    }
  });
});

describe("wim agent init", () => {
  it("writes a valid direct config from roster ids, private to its owner, and lists the devices by id", async () => {
    const cfg = await fresh("direct");
    const t = wt();
    expect(await run(t, "agent", "init", cfg, "--allow", sender.device.id, "--wake-file", "wake", "--room", "#agents")).toBe(0);
    const c = JSON.parse(await fs.readFile(cfg, "utf8")) as Record<string, Record<string, unknown>>;
    expect(c["senders"]!["devices"]).toEqual([sender.device.id]);
    expect(c["runner"]).toMatchObject({ command: process.execPath, args: [stub, "agent", "runner", "--config", join(dir, "direct", "runner.json")] });
    // A new, empty directory is all a job can read.
    const work = join(dir, "direct", "work");
    expect(JSON.parse(await fs.readFile(join(dir, "direct", "runner.json"), "utf8"))).toEqual({ cwd: work });
    expect(await fs.readdir(work)).toEqual([]);
    if (POSIX) expect((await fs.stat(work)).mode & 0o777).toBe(0o700);
    expect(said(t)).toContain(`A job can read the files under ${work} and nothing else`);
    // A relative --wake-file is taken from the working directory (the device's home here).
    expect(c["wake"]).toEqual({ mode: "local", codeFile: join(worker.root, "wake") });
    expect(c["replies"]!["room"]).toBe("#agents");
    if (POSIX) expect((await fs.stat(cfg)).mode & 0o777).toBe(0o600);
    expect(said(t)).toContain(`  ${sender.device.id}  laptop`);
    expect(said(t)).not.toContain(`  ${worker.device.id}  worker`);
    expect(said(t)).not.toContain("Still to fill in");
  });

  it("with profiles, writes the runner config that lists them", async () => {
    const cfg = await fresh("profiles");
    const t = wt();
    expect(await run(t, "agent", "init", cfg, "--allow", sender.device.id, "--profiles", "a, b")).toBe(0);
    const runner = join(dir, "profiles", "runner.json");
    expect(JSON.parse(await fs.readFile(runner, "utf8"))).toEqual({ cwd: join(dir, "profiles", "work"), profiles: { a: {}, b: {} } });
    expect(JSON.parse(await fs.readFile(cfg, "utf8")).runner.args).toEqual([stub, "agent", "runner", "--config", runner]);
    expect(said(t)).toContain(`Also wrote ${runner}.`);
    // A runner config already there is never overwritten.
    await fs.rm(cfg);
    const u = wt();
    expect(await run(u, "agent", "init", cfg, "--allow", sender.device.id, "--profiles", "a")).toBe(1);
    expect(u.err.join("\n")).toContain(`${runner} exists`);
  });

  it("takes the jobs' directory from --cwd, and never one with keys in it or one it did not make itself", async () => {
    const cfg = await fresh("cwd");
    const at = (...more: string[]) => {
      const t = wt();
      return run(t, "agent", "init", cfg, "--allow", sender.device.id, ...more).then((code) => ({ code, err: t.err.join("\n") }));
    };
    // The home directory and wim's state are one directory here (the test terminal's).
    for (const cwd of [worker.root, join(worker.root, "meshes"), join(worker.root, "..")]) expect((await at("--cwd", cwd)).err, cwd).toMatch(/(holds the home directory|one inside the other).* name it with --cwd <dir>/);
    const work = join(dir, "cwd", "work");
    await fs.mkdir(work);
    expect((await at()).err).toContain(`${work} exists: if every allowed device may read what is in it, name it with --cwd ${work}`);
    expect((await at("--mode", "privileged", "--cwd", work)).err).toContain("--cwd is for --mode direct");
    // Nothing was written by any of these.
    expect(await fs.readdir(join(dir, "cwd"))).toEqual(["work"]);
    expect((await at("--cwd", work)).code).toBe(0);
    expect(JSON.parse(await fs.readFile(join(dir, "cwd", "runner.json"), "utf8"))).toEqual({ cwd: work });
  });

  it("never replaces a file made after it looked for it", async () => {
    for (const [name, ...more] of [["worker.json"], ["runner.json"], ["privileged.json", "--mode", "privileged"]] as const) {
      const cfg = await fresh(`between-${name}`);
      const at = join(dirname(cfg), name);
      const real = fs.lstat.bind(fs);
      const look = vi.spyOn(fs, "lstat").mockImplementation((async (p: string) => {
        if (p === at) await fs.writeFile(at, '{"custom":true}\n', { flag: "wx" });
        return p === at ? Promise.reject(Object.assign(new Error("ENOENT: lstat"), { code: "ENOENT" })) : real(p);
      }) as unknown as typeof fs.lstat);
      const t = wt();
      try {
        expect(await run(t, "agent", "init", cfg, "--allow", sender.device.id, ...more), name).toBe(1);
      } finally {
        look.mockRestore();
      }
      expect(await fs.readFile(at, "utf8"), name).toBe('{"custom":true}\n');
      const err = t.err.join("\n");
      expect(err, name).toContain(`${at} exists: edit it, or remove it first`);
      // The worker's own config is the last one: what was made before it is named.
      const runner = join(dirname(cfg), "runner.json");
      expect(err.includes(`${runner} was written just now: remove it before you run this again`), name).toBe(name === "worker.json");
      expect((await fs.readdir(dirname(cfg))).filter((n) => n !== "work").sort(), name).toEqual(name === "worker.json" ? ["runner.json", "worker.json"] : [name]);
    }
    // Any other failure to write is told as it is.
    const cfg = await fresh("unwritable");
    const write = vi.spyOn(fs, "writeFile").mockRejectedValue(Object.assign(new Error("ENOSPC: write"), { code: "ENOSPC" }));
    const t = wt();
    try {
      expect(await run(t, "agent", "init", cfg, "--allow", sender.device.id)).toBe(1);
    } finally {
      write.mockRestore();
    }
    expect(t.err.join("\n")).toContain("ENOSPC: write");
  });

  it("makes and replaces nothing when it cannot tell whether a file is there", async () => {
    for (const code of ["EIO", "EACCES", "EBUSY"]) {
      for (const [name, ...more] of [["worker.json"], ["runner.json"], ["work"], ["privileged.json", "--mode", "privileged"]] as const) {
        const cfg = await fresh(`look-${code}-${name}`);
        const at = join(dirname(cfg), name);
        if (name === "work") await fs.mkdir(at);
        else await fs.writeFile(at, '{"custom":true}\n');
        const real = fs.lstat.bind(fs);
        const look = vi.spyOn(fs, "lstat").mockImplementation((async (p: string) => (p === at ? Promise.reject(Object.assign(new Error(`${code}: lstat`), { code })) : real(p))) as unknown as typeof fs.lstat);
        const t = wt();
        try {
          expect(await run(t, "agent", "init", cfg, "--allow", sender.device.id, ...more), at).toBe(1);
        } finally {
          look.mockRestore();
        }
        expect(t.err.join("\n"), at).toContain(`${code}: lstat`);
        expect(await fs.readdir(dirname(cfg)), at).toEqual([name]);
        if (name !== "work") expect(await fs.readFile(at, "utf8"), at).toBe('{"custom":true}\n');
      }
    }
    // Nothing can be below a file, so nothing is there: making it fails, and says so.
    const file = await fresh("below");
    await fs.writeFile(file, "x");
    const t = wt();
    expect(await run(t, "agent", "init", join(file, "worker.json"), "--allow", sender.device.id)).toBe(1);
    expect(t.err.join("\n")).toMatch(/ENOTDIR|EEXIST|ENOENT/);
  });

  it("refuses a --cwd that is one of the files it makes, or under one, before anything is made", async () => {
    const at = dirname(await fresh("cwd-file"));
    for (const name of ["runner.json", "worker-ledger.json", "agent.json", "Runner.JSON", join("worker-ledger.json", "sub")]) {
      const t = wt();
      expect(await run(t, "agent", "init", join(at, "agent.json"), "--allow", sender.device.id, "--cwd", join(at, name)), name).toBe(1);
      expect(t.err.join("\n")).toContain("reserved for a generated file");
      expect(await fs.readdir(at), name).toEqual([]);
    }
  });

  it("refuses a config path that is one of the files it makes itself, before anything is made", async () => {
    const at = dirname(await fresh("own"));
    for (const [name, ...more] of [["runner.json"], ["worker-ledger.json"], ["Runner.JSON"], ["work"], ["mine", "--cwd", join(at, "mine")], ["privileged.json", "--mode", "privileged"], ["worker-ledger.json", "--mode", "privileged"]] as const) {
      const t = wt();
      expect(await run(t, "agent", "init", join(at, name), "--allow", sender.device.id, ...more), name).toBe(1);
      expect(t.err.join("\n")).toContain(`${join(at, name)} is reserved for a generated file; name the worker config agent.json`);
      expect(await fs.readdir(at), name).toEqual([]);
    }
    // The other mode's file is no conflict.
    expect(await run(wt(), "agent", "init", join(at, "privileged.json"), "--allow", sender.device.id)).toBe(0);
  });

  it("privileged: sudo -n on the launcher, and a runner config for root to install", async () => {
    const cfg = await fresh("priv");
    const t = wt();
    expect(await run(t, "agent", "init", cfg, "--mode", "privileged", "--auth", "wif", "--allow", sender.device.id)).toBe(0);
    const c = JSON.parse(await fs.readFile(cfg, "utf8")) as { runner: { command: string; args: string[] }; wake: unknown };
    expect(c.runner.command).toBe("sudo");
    expect(c.runner.args[0]).toBe("-n");
    expect(c.wake).toEqual({ mode: "runner" });
    const priv = await fs.readFile(join(dir, "priv", "privileged.json"), "utf8");
    expect(priv).toContain(PLACEHOLDER);
    expect(said(t)).toMatch(/As root, install it as \S+ \(owner root, mode 600\)/);
    await fs.rm(cfg);
    expect(await run(wt(), "agent", "init", cfg, "--mode", "privileged")).toBe(1);
  });

  it("without --allow, leaves a placeholder and says so", async () => {
    const cfg = await fresh("empty");
    const t = wt();
    expect(await run(t, "agent", "init", cfg)).toBe(0);
    expect(said(t)).toContain("Still to fill in: senders.devices[0].");
    // serve and run refuse it before doing anything.
    const u = wt();
    expect(await run(u, "agent", "serve", cfg)).toBe(1);
    expect(u.err.join("\n")).toContain("still to fill in: senders.devices[0]");
  });

  it("refuses a device name, a bad mode or auth, and an existing file", async () => {
    const cfg = await fresh("refuse");
    const t = wt();
    expect(await run(t, "agent", "init", cfg, "--allow", "laptop")).toBe(1);
    expect(t.err.join("\n")).toContain(`use ${sender.device.id}`);
    expect(await run(wt(), "agent", "init", cfg, "--mode", "root")).toBe(1);
    expect(await run(wt(), "agent", "init", cfg, "--auth", "password")).toBe(1);
    await fs.writeFile(cfg, "{}");
    const u = wt();
    expect(await run(u, "agent", "init", cfg)).toBe(1);
    expect(u.err.join("\n")).toContain("exists: edit it, or remove it first");
  });
});

describe("wim agent init --kit", () => {
  it("writes the deployment kit alone, or with a config, and never over a directory that holds files", async () => {
    const out = join(dir, "kit-only");
    const t = wt();
    expect(await run(t, "agent", "init", "--kit", out)).toBe(0);
    expect(said(t)).toMatch(/Wrote the deployment kit to \S+kit-only \(\d+ files\)\. Its guide is \S+deploy\.md\./);
    expect(await fs.readdir(join(out, "deploy"))).toContain("wim-agent-privileged-runner");
    const u = wt();
    expect(await run(u, "agent", "init", "--kit", out)).toBe(1);
    expect(u.err.join("\n")).toContain("is not empty");
    const cfg = await fresh("kit-and-config");
    const v = wt();
    expect(await run(v, "agent", "init", cfg, "--allow", sender.device.id, "--kit", join(dir, "kit-and-config", "kit"))).toBe(0);
    expect(said(v)).toContain("Wrote the deployment kit");
    expect(said(v)).toContain(`Wrote ${cfg}.`);
  });

  it("says so when this wim carries no kit", async () => {
    const t = wt({ workerKit: [join(dir, "no-kit-here")] });
    expect(await run(t, "agent", "init", "--kit", join(dir, "kit-none"))).toBe(1);
    expect(t.err.join("\n")).toContain("this wim carries no deployment kit");
  });

  it("looks beside the published wim.mjs first, then in the repository", () => {
    const [published, repo] = kitCandidates(pathToFileURL(join(dir, "pkg", "wim.mjs")).href);
    expect(published).toBe(join(dir, "pkg", "agent-kit") + sep);
    expect(repo).toBe(join(dir, "..", "agent") + sep);
  });
});

describe("wim agent run --once", () => {
  it("sends one request through the configured runner", async () => {
    const cfg = await fresh("once");
    expect(await run(wt(), "agent", "init", cfg, "--allow", sender.device.id)).toBe(0);
    const t = wt();
    const out: string[] = [];
    t.io.stdout.on("data", (c: Buffer) => void out.push(c.toString()));
    feed(t, JSON.stringify({ v: 2, id: "m-once", from: { device: sender.device.id, address: "a@laptop" }, profile: "", text: "hi" }));
    expect(await run(t, "agent", "run", "--once", cfg)).toBe(0);
    expect(out.join("")).toBe("ok m-once");
  });

  it("needs --once, and a config that is JSON", async () => {
    const t = wt();
    expect(await run(t, "agent", "run", "x.json")).toBe(1);
    expect(t.err.join("\n")).toContain("usage: wim agent run --once");
    const bad = join(dir, "bad.json");
    await fs.writeFile(bad, "{");
    const u = wt();
    expect(await run(u, "agent", "run", "--once", bad)).toBe(1);
    expect(u.err.join("\n")).toContain("not valid JSON");
  });
});

describe("wim agent runner", () => {
  it("is the built-in SDK runner: it reads the request and refuses to start with no key", async () => {
    const t = wt({}, { ANTHROPIC_API_KEY: undefined });
    feed(t, JSON.stringify({ v: 2, id: "m-r", from: { device: sender.device.id, address: "a@laptop" }, profile: "", text: "hi" }));
    const config = join(dir, "sdk-runner.json");
    await fs.writeFile(config, JSON.stringify({ cwd: join(dir, "sdk-work") }));
    expect(await run(t, "agent", "runner", "--config", config)).toBe(1);
    expect(t.err.join("\n")).toContain("no API key");
    // Started by hand, it knows this wim's own state directory, and takes no job on it.
    await fs.writeFile(config, JSON.stringify({ cwd: join(worker.root, "meshes") }));
    const u = wt({}, { ANTHROPIC_API_KEY: undefined, HOME: join(dir, "someone") });
    feed(u, "{}");
    expect(await run(u, "agent", "runner", "--config", config)).toBe(1);
    expect(u.err.join("\n")).toContain("wim's state directory");
  });

  it("with --cli is the Codex or Antigravity CLI runner, which needs its own config", async () => {
    const t = wt();
    feed(t, "{}");
    expect(await run(t, "agent", "runner", "--cli", "codex")).toBe(1);
    expect(t.err.join("\n")).toContain("--cli codex needs --config <runner.json>");
    const u = wt();
    feed(u, "{}");
    expect(await run(u, "agent", "runner", "--cli", "agy", "--config", join(dir, "no-such-runner.json"))).toBe(1);
    expect(u.err.join("\n")).toContain("ENOENT");
  });

  it("without --config has no directory a job may read, and says so", async () => {
    const t = wt();
    feed(t, "{}");
    expect(await run(t, "agent", "runner")).toBe(1);
    expect(t.err.join("\n")).toContain("the config names no cwd");
  });

  it("hands --config to the runner", async () => {
    const t = wt();
    feed(t, "{}");
    expect(await run(t, "agent", "runner", "--config", join(dir, "no-such-runner.json"))).toBe(1);
    expect(t.err.join("\n")).toContain("config not read");
  });
});

describe("wim agent privileged", () => {
  it("is the privileged runner's entry: no arguments but --worker, and the job child needs its job", async () => {
    // The job child (`--worker`) is started by the runner with its job in WIM_AGENT_JOB; without
    // one it refuses before reading anything.
    const t = wt({}, { WIM_AGENT_JOB: undefined });
    feed(t, "");
    // Windows has no uid to refuse root by, so the job child fails there in another way.
    const code = await run(t, "agent", "privileged", "--worker");
    if (POSIX) expect(code).toBe(2);
    else expect(code).not.toBe(0);
    // Any other argument is refused by the CLI before the runner sees it.
    expect(await run(wt(), "agent", "privileged", "--config", "x")).toBe(2);
    expect(await run(wt(), "agent", "privileged", "extra")).toBe(2);
    // With no arguments it is the runner itself; here, with no config of its own, it refuses.
    const r = wt();
    feed(r, "");
    expect(await run(r, "agent", "privileged")).not.toBe(0);
  });
});

describe("wim agent doctor", () => {
  it("checks a fresh direct install, with this machine's real view but the probes", async () => {
    const cfg = await fresh("doctor");
    expect(await run(wt(), "agent", "init", cfg, "--allow", sender.device.id)).toBe(0);
    const t = wt({}, { PATH: process.env["PATH"], ANTHROPIC_API_KEY: "test-key-not-real" });
    const code = await run(t, "agent", "doctor", cfg);
    const text = said(t);
    expect(text).toMatch(/ok +Node \S+ is supported/);
    expect(text).toContain(`allowed sender laptop (${sender.device.id}) is in the roster and trusted here`);
    expect(text).toContain("wim devices trust worker --relayed");
    expect(text).toMatch(/ok +runner \S+ is /);
    expect(text).toMatch(/Claude Agent SDK \S+ is installed/);
    expect(text).not.toContain("test-key-not-real");
    // Run as root the peer user is root, which doctor reports, and Windows has no id(1) to find
    // the user; as anyone else on Linux or macOS this is clean.
    if (POSIX) expect(code).toBe(process.getuid!() === 0 ? 1 : 0);
    expect(said(t)).toMatch(code === 0 ? /No problems found\./ : /Problems: \d+\./);
  });

  it("reads the runner config it names, probes for real, and runs without a uid (Windows)", async () => {
    const cfg = join(dir, "profiles", "worker.json");
    await fs.rm(cfg, { force: true });
    await fs.rm(join(dir, "profiles", "runner.json"), { force: true });
    await fs.rm(join(dir, "profiles", "work"), { recursive: true, force: true });
    expect(await run(wt(), "agent", "init", cfg, "--allow", sender.device.id, "--profiles", "a")).toBe(0);
    // No probe stand-in: the metadata endpoint is really dialled (2 s at most per address).
    const t = term(worker.root, relay, {}, { PATH: process.env["PATH"] });
    await run(t, "agent", "doctor", cfg);
    expect(said(t)).toContain(`profile a is in the runner config ${join(dir, "profiles", "runner.json")}`);
    expect(said(t)).toMatch(/(ok|problem|skip) +job user \S+ (cannot reach|can reach|reaching) the (cloud )?metadata endpoint 169\.254\.169\.254:80/);
    // With no uid (Windows), no user's view can be probed: those checks are skipped.
    const u = term(worker.root, relay, { uid: undefined }, { PATH: process.env["PATH"] });
    await run(u, "agent", "doctor", cfg);
    expect(said(u)).toMatch(/skip +job user \S+ reaching the metadata endpoint/);
  }, 30_000);

  it("a missing config, and a device in no mesh", async () => {
    const lonely = await newDevice("lonely");
    const t = term(lonely.root, relay, { workerDoctor: { probe: async () => "no" } });
    expect(await run(t, "agent", "doctor", join(dir, "nope.json"))).toBe(1);
    expect(said(t)).toMatch(/nope\.json: cannot be read \(ENOENT\)/);
    const cfg = join(dir, "lonely.json");
    await fs.writeFile(cfg, JSON.stringify({ senders: { devices: [sender.device.id] }, wake: { mode: "none" }, runner: { command: "/bin/sh" }, limits: { ledgerPath: join(dir, "l.json") } }));
    const u = term(lonely.root, relay, { workerDoctor: { probe: async () => "no" } });
    await run(u, "agent", "doctor", cfg);
    expect(said(u)).toMatch(/skip +allowed senders against the roster:/);
  });

  it("a privileged config: the root-only parts say so when not root", async () => {
    const cfg = await fresh("doctor-priv");
    expect(await run(wt(), "agent", "init", cfg, "--mode", "privileged", "--allow", sender.device.id)).toBe(0);
    const t = wt();
    expect(await run(t, "agent", "doctor", cfg, "--peer-user", "nobody", "--privileged-config", join(dir, "doctor-priv", "privileged.json"), "--sudoers", join(dir, "sudoers"))).toBe(1);
    expect(said(t)).toMatch(/privileged runner \S+: ENOENT|privileged runner \S+ is root's/);
    // The template init wrote is one the privileged runner's own parser accepts (its paths are
    // POSIX paths, so a Windows home is refused there, which is right).
    if (POSIX) expect(said(t)).toMatch(/ok +\S+privileged\.json is a valid privileged runner config/);
  });
});

describe("which, statOf and sdkFrom", () => {
  it("which: an absolute executable, a PATH match, and nothing else", async () => {
    const exe = join(dir, "tool");
    await fs.writeFile(exe, "#!/bin/sh\n", { mode: 0o755 });
    const plain = join(dir, "plain");
    await fs.writeFile(plain, "", { mode: 0o644 });
    expect(await which(exe, undefined)).toBe(exe);
    // Windows has no execute bit: there every file that exists is "executable".
    if (POSIX) expect(await which(plain, undefined)).toBeUndefined();
    expect(await which(join(dir, "absent"), undefined)).toBeUndefined();
    expect(await which("tool", `${join(dir, "nonexistent")}${delimiter}${dir}`)).toBe(exe);
    expect(await which("tool", "")).toBeUndefined();
    expect(await which("tool", undefined)).toBeUndefined();
    expect(await which("./tool", dir)).toBeUndefined();
  });

  it("statOf and kindOf name files, directories, sockets and the rest", async () => {
    const f = join(dir, "f");
    await fs.writeFile(f, "x");
    expect((await statOf(f)).kind).toBe("file");
    expect((await statOf(dir)).kind).toBe("dir");
    const kind = (file: boolean, d: boolean, sock: boolean) => kindOf({ isFile: () => file, isDirectory: () => d, isSocket: () => sock });
    expect(kind(false, false, true)).toBe("socket");
    expect(kind(false, false, false)).toBe("other");
  });

  it("sdkFrom resolves the SDK beside a global wim.mjs, as the dynamic import would", async () => {
    // <prefix>/lib/node_modules/worldinmotion/wim.mjs next to <prefix>/lib/node_modules/@anthropic-ai/claude-agent-sdk.
    const lib = join(dir, "prefix", "lib", "node_modules");
    const wim = join(lib, "worldinmotion", "wim.mjs");
    const sdk = join(lib, "@anthropic-ai", "claude-agent-sdk");
    await fs.mkdir(join(lib, "worldinmotion"), { recursive: true });
    await fs.writeFile(wim, "");
    // Not installed beside it (a separate prefix, since Node caches lookups it has made).
    const bare = join(dir, "bare", "lib", "node_modules", "worldinmotion", "wim.mjs");
    await fs.mkdir(join(bare, ".."), { recursive: true });
    await fs.writeFile(bare, "");
    expect(sdkFrom(pathToFileURL(bare).href)).toBeUndefined();
    await fs.mkdir(sdk, { recursive: true });
    await fs.writeFile(join(sdk, "package.json"), JSON.stringify({ name: "@anthropic-ai/claude-agent-sdk", version: "9.9.9", type: "module", exports: { ".": { default: "./sdk.mjs" } } }));
    await fs.writeFile(join(sdk, "sdk.mjs"), "export const query = () => undefined;\n");
    expect(sdkFrom(pathToFileURL(wim).href)).toEqual({ version: "9.9.9" });
    // The same resolution Node's import makes from there.
    const resolved = await import(pathToFileURL(join(sdk, "sdk.mjs")).href);
    expect(typeof resolved.query).toBe("function");
    await fs.writeFile(join(sdk, "package.json"), JSON.stringify({ name: "@anthropic-ai/claude-agent-sdk", exports: { ".": { default: "./sdk.mjs" } } }));
    expect(sdkFrom(pathToFileURL(wim).href)).toEqual({ version: "(unknown version)" });
  });
});

// `wim agent install|uninstall|doctor --cli`: the unit or plist is rendered into a fake service
// system that records each systemctl or launchctl call, so nothing is loaded on this machine.
describe.runIf(POSIX)("wim agent install --cli", () => {
  type Ran = { cmd: string; args: readonly string[] };
  let bin: string;
  let wimMjs: string;
  let work: string;
  let unit: string;
  let plist: string;

  beforeAll(async () => {
    bin = join(dir, "cli-bin");
    await fs.mkdir(bin);
    await fs.writeFile(join(bin, "codex"), "#!/bin/sh\necho codex-cli 0.179.0\n", { mode: 0o755 });
    await fs.symlink(process.execPath, join(bin, "node"));
    await fs.mkdir(join(dir, "standalone"));
    wimMjs = join(dir, "standalone", "wim.mjs");
    await fs.writeFile(wimMjs, "");
    // The service runs the resolved path (on macOS the temp directory is under /private/var).
    wimMjs = await fs.realpath(wimMjs);
    work = join(dir, "work");
    await fs.mkdir(work);
    unit = join(worker.root, ".config", "systemd", "user", "wim-agent-codex-worker.service");
    plist = join(worker.root, "Library", "LaunchAgents", "dev.worldinmotion.agent.codex-worker.plist");
  });

  /**
   * A service system that keeps files in a map and answers like a user manager: the unit shows as
   * loaded and running once it is restarted (or bootstrapped), not after it is disabled (or booted
   * out), and the CLI prints its version.
   */
  function fakeSys(files: Record<string, string> = {}, fail?: (r: Ran) => Error | { code: number; stdout: string; stderr: string } | undefined) {
    const map = new Map(Object.entries({ "/usr/bin/systemctl": "", ...files }));
    const runs: Ran[] = [];
    let up = false;
    const sys: ServiceSystem = {
      platform: "linux",
      uid: 1000,
      run: async (cmd, args) => {
        runs.push({ cmd, args });
        const f = fail?.({ cmd, args });
        if (f instanceof Error) throw f;
        if (f !== undefined) return f;
        if (args[0] === "--version") return { code: 0, stdout: "codex-cli 0.179.0\n", stderr: "" };
        if (args.includes("restart") || args[0] === "bootstrap") up = true;
        if (args.includes("disable") || args[0] === "bootout") up = false;
        if (args[0] === "print") return up ? { code: 0, stdout: "\tstate = running\n", stderr: "" } : { code: 113, stdout: "", stderr: "" };
        if (args.includes("show")) return { code: 0, stdout: up ? "LoadState=loaded\nActiveState=active\nSubState=running" : "LoadState=not-found\nActiveState=inactive\nSubState=dead", stderr: "" };
        return { code: 0, stdout: "", stderr: "" };
      },
      exists: async (p) => map.has(p),
      read: async (p) => map.get(p),
      write: async (p, t) => void map.set(p, t),
      writeTask: async () => undefined,
      remove: async (p) => void map.delete(p),
    };
    return { sys, map, runs };
  }

  const PATH_ENV = () => ({ PATH: bin });
  const it_ = (s: ReturnType<typeof fakeSys>, extra: Parameters<typeof term>[2] = {}, env: Record<string, string | undefined> = {}) => wt({ workerService: s.sys, platform: "linux", ...extra }, { ...PATH_ENV(), ...env });
  const install = (t: ReturnType<typeof wt>, ...more: string[]) => run(t, "agent", "install", "--cli", "codex", "--senders", sender.device.id, "--cwd", work, "--wim", wimMjs, ...more);
  const shown = (r: Ran) => [r.cmd, ...r.args].join(" ");

  it("refuses a --cwd that holds the home directory or wim's state, before anything is written", async () => {
    const s = fakeSys();
    for (const cwd of [worker.root, join(worker.root, "meshes")]) {
      const t = it_(s);
      expect(await run(t, "agent", "install", "--cli", "codex", "--senders", sender.device.id, "--cwd", cwd, "--wim", wimMjs)).toBe(1);
      expect(t.err.join("\n")).toMatch(/holds the home directory|wim's state directory/);
    }
    expect(s.runs).toEqual([]);
  });

  it("installs a codex worker as a systemd user unit, after the person says yes", async () => {
    const s = fakeSys();
    const t = it_(s);
    t.answers.push("y");
    expect(await install(t, "--accept-derived-from", "coord@laptop")).toBe(0);
    const at = join(worker.root, "agents", "codex-worker");
    const w = JSON.parse(s.map.get(join(at, "worker.json"))!) as Record<string, Record<string, unknown>>;
    expect(w["senders"]).toMatchObject({ devices: [sender.device.id], acceptDerivedFrom: ["coord@laptop"] });
    expect(w["runner"]).toMatchObject({ command: await fs.realpath(process.execPath), args: [wimMjs, "agent", "runner", "--cli", "codex", "--config", join(at, "runner.json")] });
    const r = JSON.parse(s.map.get(join(at, "runner.json"))!) as Record<string, unknown>;
    expect(r).toMatchObject({ command: join(bin, "codex"), cwd: work, home: join(at, "cli-home") });
    const text = s.map.get(unit)!;
    expect(text).toContain(`ExecStart="${await fs.realpath(process.execPath)}" "${wimMjs}" "agent" "serve" "${join(at, "worker.json")}" "--as" "codex-worker" "--mesh" "${meshId}"`);
    expect(text).toContain("Restart=on-failure");
    expect(s.runs.map(shown)).toEqual([
      "/usr/bin/systemctl --user show wim-agent-codex-worker.service --property=LoadState,ActiveState,SubState",
      "/usr/bin/systemctl --user daemon-reload",
      "/usr/bin/systemctl --user enable wim-agent-codex-worker.service",
      "/usr/bin/systemctl --user restart wim-agent-codex-worker.service",
      `${join(bin, "codex")} --version`,
      "/usr/bin/systemctl --user show wim-agent-codex-worker.service --property=LoadState,ActiveState,SubState",
    ]);
    const out = said(t);
    expect(out).toContain("Install this worker? [y/N]");
    expect(out).toContain(`codex login --device-auth`);
    expect(out).toContain(`wim devices trust worker --relayed`);
    expect(out).not.toContain("trust the sender");
    expect(out).toContain("ok      codex codex-cli 0.179.0");
    expect(out).toContain("ok      the service is active (running)");
    expect(out).toContain("No problems found.");

    // doctor --cli reads the same, and changes nothing.
    const before = s.runs.length;
    const d = it_(s);
    expect(await run(d, "agent", "doctor", "--cli", "codex")).toBe(0);
    expect(said(d)).toContain("No problems found.");
    expect(s.runs.slice(before).map(shown).every((x) => x.endsWith("--version") || x.includes(" show "))).toBe(true);

    // A second install replaces it, saying what is there now.
    const again = it_(s);
    again.answers.push("y");
    expect(await install(again)).toBe(0);
    expect(said(again)).toContain("It replaces the one installed now (active (running)).");

    // uninstall: the dry run changes nothing; a no keeps it; a yes removes the unit and keeps the configs.
    const dry = it_(s, {}, { CLAUDECODE: "1" });
    expect(await run(dry, "agent", "uninstall", "--cli", "codex", "--dry-run")).toBe(0);
    expect(said(dry)).toContain("dry run: nothing is removed or changed");
    expect(s.map.has(unit)).toBe(true);
    const no = it_(s);
    no.answers.push("n");
    expect(await run(no, "agent", "uninstall", "--cli", "codex")).toBe(1);
    expect(said(no)).toContain("nothing changed");
    const yes = it_(s);
    yes.answers.push("y");
    expect(await run(yes, "agent", "uninstall", "--cli", "codex")).toBe(0);
    expect(s.map.has(unit)).toBe(false);
    expect(s.map.has(join(at, "worker.json"))).toBe(true);
    expect(said(yes)).toContain(`Kept ${at}`);
    const gone = it_(s);
    expect(await run(gone, "agent", "uninstall", "--cli", "codex")).toBe(0);
    expect(said(gone)).toContain("nothing to remove");
    // The CLI gone from where the runner config says: doctor names it.
    const runnerJson = join(at, "runner.json");
    s.map.set(runnerJson, JSON.stringify({ ...JSON.parse(s.map.get(runnerJson)!), command: join(bin, "gone", "codex") }));
    const doc = it_(s);
    expect(await run(doc, "agent", "doctor", "--cli", "codex")).toBe(1);
    expect(said(doc)).toContain(`MISSING the service ${unit}`);
    expect(said(doc)).toContain(`MISSING the codex CLI at ${join(bin, "gone", "codex")}`);
  });

  it("macOS: writes a LaunchAgent and bootstraps it in the person's GUI domain", async () => {
    const s = fakeSys();
    const t = it_(s, { platform: "darwin", uid: process.getuid!() });
    t.answers.push("yes");
    expect(await install(t, "--as", "mac-worker"), said(t)).toBe(0);
    const p = join(worker.root, "Library", "LaunchAgents", "dev.worldinmotion.agent.mac-worker.plist");
    expect(s.map.get(p)).toContain("<string>dev.worldinmotion.agent.mac-worker</string>");
    expect(s.runs.map(shown)).toContain(`/bin/launchctl bootstrap gui/${process.getuid!()} ${p}`);
    expect(said(t)).toContain("ok      the service is running");
    expect(plist).not.toBe(p);
    const u = it_(s, { platform: "darwin", uid: undefined });
    expect(await install(u)).toBe(1);
    expect(said(u)).toContain("cannot tell your user id");
    const n = it_(s, { platform: "darwin", uid: process.getuid!() });
    n.answers.push("y");
    expect(await run(n, "agent", "uninstall", "--cli", "codex", "--as", "mac-worker")).toBe(0);
    expect(s.map.has(p)).toBe(false);
  });

  it("refuses an agent, a piped terminal, and a platform or machine with no service manager", async () => {
    const s = fakeSys();
    const a = it_(s, {}, { CLAUDECODE: "1" });
    expect(await install(a)).toBe(1);
    expect(said(a)).toContain("--dry-run shows what it would do");
    const p = it_(s, { inputIsTTY: false });
    expect(await install(p)).toBe(1);
    expect(said(p)).toContain("not an interactive terminal");
    // A dry run is open to anyone, and writes nothing.
    const d = it_(s, {}, { CLAUDECODE: "1" });
    expect(await install(d, "--dry-run")).toBe(0);
    expect(said(d)).toContain("dry run: nothing is written or changed");
    expect(s.map.has(unit)).toBe(false);
    const w = it_(s, { platform: "win32" });
    expect(await install(w)).toBe(1);
    expect(said(w)).toContain("on Linux and macOS only");
    const none = fakeSys();
    none.map.delete("/usr/bin/systemctl");
    const l = it_(none);
    expect(await install(l)).toBe(1);
    expect(said(l)).toContain("no systemd user manager");
    expect(s.runs.filter((r) => !r.args.includes("show"))).toEqual([]);
  });

  it("refuses bad flags before anything changes", async () => {
    const s = fakeSys();
    const go = async (env: Record<string, string | undefined>, ...argv: string[]) => {
      const t = it_(s, {}, env);
      expect(await run(t, "agent", ...argv)).toBe(1);
      return said(t);
    };
    expect(await go({}, "install")).toContain("usage: wim agent install --cli codex|agy");
    expect(await go({}, "install", "--cli", "claude")).toContain("usage: wim agent install --cli codex|agy");
    expect(await go({}, "install", "--cli", "codex")).toContain("--senders <device id>,... is required");
    expect(await go({}, "install", "--cli", "codex", "--senders", "nosuchdevice")).toContain("not a device of this mesh: nosuchdevice");
    expect(await go({}, "install", "--cli", "codex", "--senders", sender.device.id)).toContain("--cwd <dir> is required");
    expect(await go({}, "install", "--cli", "codex", "--senders", sender.device.id, "--cwd", join(work, "missing"))).toContain("is not a directory");
    expect(await go({ PATH: join(dir, "nothing-here") }, "install", "--cli", "codex", "--senders", sender.device.id, "--cwd", work)).toContain("no codex on PATH: install Codex CLI first");
    expect(await go({ PATH: join(dir, "nothing-here") }, "install", "--cli", "agy", "--senders", sender.device.id, "--cwd", work)).toContain("no agy on PATH: install Antigravity CLI first");
    expect(await go({}, "install", "--cli", "codex", "--senders", sender.device.id, "--cwd", work, "--wim", "wim.mjs")).toContain("the service needs a standalone wim: --wim takes an absolute path");
    expect(await go({}, "install", "--cli", "codex", "--senders", sender.device.id, "--cwd", work, "--wim", wimMjs, "--accept-derived-from", "NOT AN ADDRESS")).toContain("acceptDerivedFrom");
    const odd = join(dir, "work\tdir");
    await fs.mkdir(odd);
    expect(await go({}, "install", "--cli", "codex", "--senders", sender.device.id, "--cwd", odd, "--wim", wimMjs)).toContain("control or invisible character");
    expect(await go({}, "uninstall")).toContain("usage: wim agent uninstall --cli codex|agy");
    expect(await go({}, "doctor", "--cli", "x")).toContain("usage: wim agent doctor --cli codex|agy");
    expect(s.map.size).toBe(1);
  });

  it("never replaces or removes a unit it did not write, and says when a step fails", async () => {
    const theirs = fakeSys({ [unit]: "[Unit]\nDescription=someone else's\n" });
    const t = it_(theirs);
    expect(await install(t)).toBe(1);
    expect(said(t)).toContain("was not written by wim agent install");
    const u = it_(theirs);
    expect(await run(u, "agent", "uninstall", "--cli", "codex")).toBe(1);
    expect(said(u)).toContain("was not written by wim agent install: stop and remove it yourself");
    expect(theirs.map.get(unit)).toContain("someone else's");

    const no = fakeSys();
    const n = it_(no);
    n.answers.push("n");
    expect(await install(n)).toBe(1);
    expect(said(n)).toContain("nothing changed");
    expect(no.map.has(unit)).toBe(false);

    const failing = fakeSys({}, (r) => (r.args.includes("enable") ? { code: 1, stdout: "", stderr: "Failed to enable unit" } : undefined));
    const f = it_(failing);
    f.answers.push("y");
    expect(await install(f)).toBe(1);
    expect(said(f)).toContain("the steps after it were not done; wim agent uninstall --cli codex removes the service");
    const named = it_(failing);
    named.answers.push("y");
    expect(await install(named, "--as", "other-worker")).toBe(1);
    expect(said(named)).toContain("wim agent uninstall --cli codex --as other-worker removes the service");
    // Only a step's own failure is explained; anything else is reported as the error it is.
    const unfailing = fakeSys();
    unfailing.sys.write = async () => {
      throw new Error("disk full");
    };
    const g = it_(unfailing);
    g.answers.push("y");
    expect(await install(g)).toBe(1);
    expect(said(g)).toContain("disk full");
    expect(said(g)).not.toContain("the steps after it were not done");
    const ufail = fakeSys({ [unit]: `# wim-agent-worker-service v1 codex-worker\n` }, (r) => (r.args.includes("disable") ? { code: 1, stdout: "", stderr: "no" } : undefined));
    const h = it_(ufail);
    h.answers.push("y");
    expect(await run(h, "agent", "uninstall", "--cli", "codex")).toBe(1);
    expect(said(h)).toContain("run it again once the failure is fixed");
  });

  it("changes nothing when the service manager does not answer, or runs a service with no file", async () => {
    const show = (r: Ran) => r.args.includes("show");
    const silent = fakeSys({}, (r) => (show(r) ? { code: 1, stdout: "", stderr: "no bus" } : undefined));
    const t = it_(silent);
    t.answers.push("y");
    expect(await install(t)).toBe(1);
    expect(said(t)).toContain("cannot tell whether the service is loaded (the user manager did not answer: no bus), so wim agent install changes nothing");
    const u = it_(silent);
    u.answers.push("y");
    expect(await run(u, "agent", "uninstall", "--cli", "codex")).toBe(1);
    expect(said(u)).toContain("so wim agent uninstall changes nothing");
    expect(silent.runs.filter((r) => !show(r) && r.args[0] !== "--version")).toEqual([]);
    expect(silent.map.has(unit)).toBe(false);

    const stray = fakeSys({}, (r) => (show(r) ? { code: 0, stdout: "LoadState=loaded\nActiveState=active\nSubState=running", stderr: "" } : undefined));
    const i = it_(stray);
    i.answers.push("y");
    expect(await install(i)).toBe(1);
    expect(said(i)).toContain("a service is loaded under this name but");
    const v = it_(stray);
    v.answers.push("y");
    expect(await run(v, "agent", "uninstall", "--cli", "codex")).toBe(1);
    expect(said(v)).toContain("stop it yourself, then run this again");
    expect(stray.runs.filter((r) => !show(r) && r.args[0] !== "--version")).toEqual([]);
    expect(stray.map.has(unit)).toBe(false);
  });

  it("tells the person to trust a sender this device does not trust yet", async () => {
    const t0 = wt();
    t0.answers.push("y");
    expect(await run(t0, "devices", "untrust", "laptop")).toBe(0);
    try {
      const s = fakeSys();
      const t = it_(s);
      t.answers.push("y");
      expect(await install(t)).toBe(0);
      expect(said(t)).toContain("On this device, trust the sender laptop: wim devices trust laptop");
    } finally {
      const t1 = wt();
      t1.answers.push("y");
      expect(await run(t1, "devices", "trust", "laptop")).toBe(0);
    }
  });
});
