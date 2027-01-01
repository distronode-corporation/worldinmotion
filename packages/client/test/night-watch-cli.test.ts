// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

import { promises as fs } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { RELAYED_LINE } from "@worldinmotion/alerts";
import { NIGHT_WATCH_USAGE, readCapability, realServiceSystem, watchDir } from "@worldinmotion/nightwatch";
import type { Programs } from "../src/autostart.ts";
import { commandUsage } from "../src/cli.ts";
import { MeshFiles, setDevicePolicy } from "../src/mesh.ts";
import { mayStartTurn } from "../src/spool.ts";
import { FS, makeMesh, openSession, RelayHarness, run, scratch, spooled, term } from "./helpers.ts";

// `wim night-watch` is wired to the nightwatch package (whose own tests cover the phone path);
// these prove the wiring: flags, the config path from the working directory, the secret sources'
// program runner, and that no request leaves the machine on a dry run.

const SECRETS = {
  ONCALL_PHONE: "+15555550100",
  TWILIO_ACCOUNT_SID: `AC${"a".repeat(32)}`,
  TWILIO_API_KEY_SID: `SK${"b".repeat(32)}`,
  TWILIO_API_KEY_SECRET: `k-${Math.random().toString(36).slice(2)}`,
};

async function home(extra: Record<string, unknown> = {}, root?: string): Promise<string> {
  root ??= await scratch("night-watch");
  const config = {
    ...extra,
    v: 1,
    secrets: [{ source: "env" }, { source: "gsm", project: "my-project" }],
    phone: {
      provider: "twilio",
      toSecret: "ONCALL_PHONE",
      from: "+15555550199",
      credentials: { accountSid: "TWILIO_ACCOUNT_SID", keySid: "TWILIO_API_KEY_SID", keySecret: "TWILIO_API_KEY_SECRET" },
    },
    classes: { wake: { channel: "both" }, "agent-confirm": { channel: "sms" }, morning: { channel: "session" } },
    ...extra,
  };
  // Mode 600 whatever the umask: a config group or others can write is refused.
  await fs.writeFile(join(root, "nw.json"), JSON.stringify(config), { mode: 0o600 });
  return root;
}

describe("wim night-watch", () => {
  it("is in the usage, with its flags", () => {
    expect(commandUsage("night-watch")).toBe(NIGHT_WATCH_USAGE.split("\n").map((l) => l.trim()).join("\n"));
  });

  it("dry-runs a test call from a config named relative to the working directory, with no request made", async () => {
    // The person's own terminal: a test call is theirs to start.
    const t = term(await home(), new RelayHarness(), { isTTY: true, inputIsTTY: true }, SECRETS);
    expect(await run(t, "night-watch", "test-call", "nw.json", "--dry-run", "--attempts", "3", "--summary", "Hello")).toBe(0);
    expect(t.out.some((l) => l.endsWith("night-watch: dry run: 3 attempts, one every 120s (start to start), ring 45s, no answering machine detection, star within 120s of the answer"))).toBe(true);
    expect(t.out.some((l) => l.includes("Night watch alert. Get to a computer. Hello"))).toBe(true);
    expect(t.out.at(-1)).toMatch(/night-watch: dry run: no call placed, no provider request made$/);
    expect([...t.out, ...t.err].join("\n")).not.toContain(SECRETS.TWILIO_API_KEY_SECRET);
  });

  it("passes --for and --until to pause", async () => {
    const root = await scratch("night-watch");
    // A zone with no daylight saving: every 07:00 is within the 24 hours, whatever the host's zone.
    await home({ stateDir: join(root, "state"), pauseMaxHours: 24, quietHours: { timezone: "UTC", start: "23:00", end: "07:00" } }, root);
    const t = term(root, new RelayHarness(), { isTTY: true, inputIsTTY: true }, SECRETS);
    expect(await run(t, "night-watch", "pause", "nw.json", "--for", "90m")).toBe(0);
    const paused = JSON.parse(await fs.readFile(join(root, "state", "pause.json"), "utf8")) as { at: number; until: number };
    expect(paused.until - paused.at).toBe(90 * 60_000);
    expect(await run(t, "night-watch", "pause", "nw.json", "--until", "07:00")).toBe(0);
    expect(t.out.at(-2)).toMatch(/^night watch paused until \S+ \(07:00 in /);
  });

  it("dry-runs a test SMS with no flags but --dry-run", async () => {
    const t = term(await home(), new RelayHarness(), { isTTY: true, inputIsTTY: true }, SECRETS);
    expect(await run(t, "night-watch", "test-sms", "nw.json", "--dry-run")).toBe(0);
    expect(t.out.at(-1)).toMatch(/night-watch: dry run: no SMS sent, no provider request made$/);
    // Not from an agent's shell, nor from input that is not a terminal.
    const agent = term(await home(), new RelayHarness(), { isTTY: true, inputIsTTY: true }, { ...SECRETS, CLAUDECODE: "1" });
    expect(await run(agent, "night-watch", "test-sms", "nw.json", "--dry-run")).toBe(2);
    expect(agent.err[0]).toMatch(/^wim night-watch: only the person can run test-sms, at a terminal: CLAUDECODE is set/);
    const piped = term(await home(), new RelayHarness(), { isTTY: true, inputIsTTY: false }, SECRETS);
    expect(await run(piped, "night-watch", "test-call", "nw.json", "--dry-run")).toBe(2);
  });

  it("asks gcloud through the process's program runner, and without one says gcloud could not be started", async () => {
    const asked: string[][] = [];
    const programs = {
      run: (cmd: string, args: readonly string[]) => {
        asked.push([cmd, ...args]);
        return Promise.resolve({ code: 1, stdout: "", stderr: "" });
      },
    } as unknown as Programs;
    const withRunner = term(await home(), new RelayHarness(), { programs }, {});
    expect(await run(withRunner, "night-watch", "preflight", "nw.json")).toBe(2);
    expect(asked).toEqual([["gcloud", "secrets", "versions", "access", "latest", "--secret=ONCALL_PHONE", "--project=my-project"]]);
    expect(withRunner.err).toEqual(["wim night-watch: no source holds the secret ONCALL_PHONE (tried: env, gsm project my-project (could not read: gcloud exited 1))"]);

    const without = term(await home(), new RelayHarness(), {}, {});
    expect(await run(without, "night-watch", "preflight", "nw.json")).toBe(2);
    expect(without.err).toEqual([
      "wim night-watch: no source holds the secret ONCALL_PHONE (tried: env, gsm project my-project (could not read: gcloud could not be started (unknown error)))",
    ]);
  });

  it("refuses a bad usage, with controls in it made visible", async () => {
    const t = term(await home(), new RelayHarness(), {}, SECRETS);
    expect(await run(t, "night-watch", "test-call")).toBe(2);
    expect(t.err).toEqual(`wim night-watch: usage: ${NIGHT_WATCH_USAGE}`.split("\n"));
    const bad = term(await home(), new RelayHarness(), {}, SECRETS);
    expect(await run(bad, "night-watch", "preflight", "no\u001bsuch.json")).toBe(2);
    expect(bad.err).toEqual(["wim night-watch: cannot read the config no<U+001B>such.json: ENOENT"]);
  });

  it("checks in with a session at once for a critical alert that waits, with a count and none of its text", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one", "two"]);
    const root = devices[0]!.root;
    await setDevicePolicy(new MeshFiles(devices[0]!.home.meshDir(mesh), FS), devices[1]!.device.id, "deliver-relayed");
    const s = await openSession(devices[0]!, mesh, relay, { name: "oncall" });
    const alerts = await openSession(devices[1]!, mesh, relay, { name: "alerts" });
    try {
      await alerts.send("oncall@one", `${RELAYED_LINE}\n[FIRING:1] Alertmanager alert, receiver wim\n- FIRING DiskFull (critical)`, { relayed: true });
      const alert = await spooled(s, (i) => i.relayed === true);
      expect(mayStartTurn(alert)).toBe(false);
      await home({ stateDir: join(root, "nw-state"), session: { to: "oncall@one" }, quietHours: { timezone: "UTC", start: "22:00", end: "07:00" }, checkin: { immediateAt: "critical" } }, root);
      const t = term(root, relay, {}, SECRETS);
      expect(await run(t, "night-watch", "enable", "nw.json")).toBe(0);
      expect(await run(t, "night-watch", "run", "nw.json", "--once")).toBe(0);
      expect(t.out.join("\n")).toContain("check-in: 1 new item(s)");
      const woke = await spooled(s, (i) => i.kind === "watch");
      expect(mayStartTurn(woke)).toBe(true);
      expect(woke.rendered).toContain("New since the last one: 1 alert.");
      expect(woke.rendered).not.toContain("DiskFull");
    } finally {
      await alerts.stop();
      await s.stop();
    }
  }, 20_000);

  it("enables and disables the turn-start for a session on this device, person only", async () => {
    const relay = new RelayHarness();
    const { mesh, devices } = await makeMesh(relay, ["one"]);
    const root = devices[0]!.root;
    await home({ session: { to: "oncall@one" } }, root);
    const t = term(root, relay, {}, SECRETS);
    expect(await run(t, "night-watch", "enable", "nw.json")).toBe(0);
    expect(t.out).toEqual(["night watch may now start turns in oncall@one: at most 6 an hour and 30 a day; any earlier grant is replaced"]);
    expect((await readCapability(watchDir(devices[0]!.home.meshDir(mesh), "oncall")))?.session).toBe("oncall");
    const agent = term(root, relay, {}, { ...SECRETS, CLAUDECODE: "1" });
    expect(await run(agent, "night-watch", "enable", "nw.json")).toBe(2);
    expect(agent.err[0]).toMatch(/^wim night-watch: only the person can enable night watch, at a terminal: CLAUDECODE is set/);
    expect(await run(t, "night-watch", "disable", "nw.json")).toBe(0);
    expect(t.out.at(-1)).toBe("night watch can no longer start turns in oncall@one");
    // --session must be the session the config names.
    expect(await run(t, "night-watch", "enable", "nw.json", "--session", "else@one")).toBe(2);
    expect(t.err.at(-1)).toBe("wim night-watch: the config names the session oncall@one, not else@one as confirmed: nothing was changed");
    expect(await run(t, "night-watch", "enable", "nw.json", "--session", "oncall@one")).toBe(0);
    expect(await run(t, "night-watch", "disable", "nw.json", "--session=oncall@one")).toBe(0);
    expect(t.out.at(-1)).toBe("night watch can no longer start turns in oncall@one");
    await home({ session: { to: "oncall@two" } }, root);
    expect(await run(t, "night-watch", "enable", "nw.json")).toBe(2);
    expect(t.err.at(-1)).toBe("wim night-watch: session oncall@two: is not a session on this device (one)");
  });

  it("runs one dry pass, shows status, classifies samples and prints units, with its flags", async () => {
    const root = await home({ stateDir: "~/nw-state" });
    const t = term(root, new RelayHarness(), {}, SECRETS);
    expect(await run(t, "night-watch", "run", "nw.json", "--once", "--dry-run")).toBe(0);
    expect(t.out.at(-1)).toMatch(/night-watch: one pass done$/);
    // A dry run saves no state: a real run never reads a rehearsal's.
    await expect(fs.readFile(join(root, "nw-state", "state.json"), "utf8")).rejects.toThrow(/ENOENT/);
    expect(await run(t, "night-watch", "status", "nw.json", "--json")).toBe(0);
    expect(JSON.parse(t.out.at(-1)!).v).toBe(1);
    await fs.writeFile(join(root, "a.json"), JSON.stringify([{ labels: { alertname: "X" } }]));
    expect(await run(t, "night-watch", "check", "nw.json", "--alerts", "a.json")).toBe(0);
    expect(t.out.at(-1)).toBe("0: sample/X -> ignore (no rule matches)");
    expect(await run(t, "night-watch", "units", "nw.json", "--systemd")).toBe(0);
    // systemd reads `\` in a quoted word as an escape, so a Windows-style path prints doubled.
    expect(t.out.at(-1)).toContain(`ExecStart="wim" "night-watch" "run" "${join(root, "nw.json").replace(/\\/g, "\\\\")}"`);
    const programs = { run: () => Promise.resolve({ code: 1, stdout: "", stderr: "" }), wim: ["/usr/bin/node", "/opt/wim.mjs"] } as unknown as Programs;
    const p = term(root, new RelayHarness(), { programs }, SECRETS);
    expect(await run(p, "night-watch", "units", "nw.json", "--launchd")).toBe(0);
    expect(p.out[0]).toContain("<string>/opt/wim.mjs</string>");
    // The mesh goes into the service's arguments as given, once it is a mesh id; anything else is refused.
    const other = Buffer.alloc(16, 9).toString("base64url");
    expect(await run(t, "night-watch", "units", "nw.json", "--systemd", "--mesh", other)).toBe(0);
    expect(t.out.at(-1)).toContain(`"--mesh" "${other}"\n`);
    expect(await run(t, "night-watch", "units", "nw.json", "--systemd", "--mesh", "m-other")).toBe(2);
  });

  it("previews the service with the standalone wim from --wim, on any platform, and lets only the person install it", async () => {
    const root = await home();
    const script = join(root, "lib", "node_modules", "worldinmotion", "wim.mjs");
    await fs.mkdir(join(root, "lib", "node_modules", "worldinmotion"), { recursive: true });
    await fs.writeFile(script, "");
    // A service manager that has nothing installed: every query fails (launchctl print with its
    // "could not find service", 113), and the task list is empty.
    const manager = (_cmd: string, args: readonly string[]) => Promise.resolve({ code: args.includes("/FO") ? 0 : args[0] === "print" ? 113 : 1, stdout: "", stderr: "" });
    const programs = { platform: process.platform, run: manager, wim: [process.execPath, script] } as unknown as Programs;
    // This machine's files, but a systemctl wherever the host has none: the preview needs no systemd.
    const real = realServiceSystem(process.platform, process.getuid?.(), manager);
    const nightWatchService = { ...real, exists: (p: string) => (p.endsWith("systemctl") ? Promise.resolve(true) : real.exists(p)) };
    const t = term(root, new RelayHarness(), { programs, nightWatchService }, { ...SECRETS, USERNAME: "me" });
    expect(await run(t, "night-watch", "service", "install", "nw.json", "--dry-run", "--wim", script)).toBe(0);
    expect(t.out[0]).toBe("wim night-watch service install (dry run: nothing is written or changed)");
    // The resolved wim.mjs and the config's absolute path (shown JSON-quoted where a word is not plain).
    expect(t.out[1]).toMatch(/^The service runs: .+node_modules.+worldinmotion.+wim\.mjs"? night-watch run .+nw\.json"?$/);
    expect(await run(t, "night-watch", "service", "status", "--json")).toBe(0);
    expect(JSON.parse(t.out.at(-1)!).installed).toBe(false);
    const agent = term(root, new RelayHarness(), { programs }, { ...SECRETS, CLAUDECODE: "1" });
    expect(await run(agent, "night-watch", "service", "install", "nw.json")).toBe(2);
    expect(agent.err[0]).toMatch(/^wim night-watch: only the person can install the night watch service, at a terminal: CLAUDECODE is set/);
  });

  it("refuses its flags on other commands", async () => {
    const t = term(await home(), new RelayHarness(), {}, SECRETS);
    expect(await run(t, "status", "--dry-run")).toBe(2);
    for (const f of ["--launchd", "--systemd"]) expect(await run(term(await home(), new RelayHarness(), {}, SECRETS), "status", f)).toBe(2);
  });
});
