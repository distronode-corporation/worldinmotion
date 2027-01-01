// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// `wim agent install|uninstall|doctor --cli codex|agy`: a CLI worker as a systemd user unit or a
// launchd LaunchAgent. Linux and macOS only (servicePlace refuses anything else), so this file is
// held to 100% coverage on those jobs and left out of it on Windows (vitest.config.ts).

import { constants, promises as fs } from "node:fs";
import { resolve } from "node:path";
import { loadConfig, workdirProblem } from "@worldinmotion/agent";
import { CLI_NAMES, loadCliConfig, type CliName } from "@worldinmotion/agent/cli-runner";
import { argvProblem, perform, preview, StepFailed, SYSTEMCTL } from "@worldinmotion/nightwatch";
import { installPlan, inspectWorker, runnerConfigFor, serviceArgv, serviceEnv, signInLines, uninstallPlan, WORKER_NAMES, workerChecks, workerConfigFor, workerLayout, type InstallSpec, type WorkerFound, type WorkerPlatform } from "./agentinstall.ts";
import { SetupError } from "./errors.ts";
import { RosterBook } from "./mesh.ts";
import { isTrusted } from "./render.ts";
import { personOnly } from "./secretout.ts";
import { serviceWim } from "./servicewim.ts";
import { list, value, which, type WorkerCli } from "./workercli.ts";

/** The standalone wim a worker service runs (servicewim.ts): never VS Code's runtime or npx's cache. */
export function serviceLaunch(opts: Parameters<typeof serviceWim>[1]): WorkerCli["launch"] {
  return (wim) => serviceWim(wim, opts);
}

/** `--cli codex|agy`, required. */
function cliOf(c: WorkerCli, action: string): CliName {
  const cli = value(c, "cli");
  if (cli === undefined || !CLI_NAMES.includes(cli as CliName)) throw new SetupError(`usage: wim agent ${action} --cli codex|agy ...`);
  return cli as CliName;
}

/** The worker's session name: `--as` (which the CLI has checked is a session name), else the CLI's own (codex-worker, agy-worker). */
function workerName(c: WorkerCli, cli: CliName): string {
  return value(c, "as") ?? WORKER_NAMES[cli];
}

/** Where the service goes, for a platform that has one: Linux (systemd user unit) or macOS (launchd agent). */
async function servicePlace(c: WorkerCli, action: string): Promise<{ platform: WorkerPlatform; systemctl: string }> {
  if (c.platform !== "linux" && c.platform !== "darwin") throw new SetupError(`wim agent ${action} makes a service on Linux and macOS only; on ${c.platform}, run wim agent serve under your own service manager`);
  if (c.platform === "darwin") {
    if (c.uid === undefined) throw new SetupError("this wim cannot tell your user id, which launchd needs");
    return { platform: "darwin", systemctl: "" };
  }
  for (const p of SYSTEMCTL) if (await c.service.exists(p)) return { platform: "linux", systemctl: p };
  throw new SetupError(`systemctl is not in ${SYSTEMCTL.join(" or ")}, so this Linux has no systemd user manager; run wim agent serve under your own service manager`);
}

/**
 * A service runs jobs the mesh sends, with nobody watching: installing or removing one is the
 * person's decision, at their own terminal, as for `wim devices trust`. --dry-run, which changes
 * nothing, is open to anyone.
 */
function requirePersonUnlessDry(c: WorkerCli, command: string): boolean {
  const dry = c.flags.get("dry-run") === true;
  const why = dry ? undefined : c.person();
  if (why !== undefined) throw new SetupError(`${personOnly(why, command)}. --dry-run shows what it would do`);
  return dry;
}

async function confirmed(c: WorkerCli, question: string): Promise<boolean> {
  if (/^y(es)?$/i.test((await c.prompt(`${question} [y/N] `)).trim())) return true;
  c.err("wim agent: nothing changed.");
  return false;
}

async function performOrFail(plan: Parameters<typeof perform>[0], c: WorkerCli, undo: string): Promise<void> {
  try {
    await perform(plan, c.service);
  } catch (error) {
    if (!(error instanceof StepFailed)) throw error;
    throw new SetupError(`${error.message}\nthe steps after it were not done; ${undo}`);
  }
}

/**
 * Install and uninstall act only on what they can see: a service manager that did not answer
 * could be running a worker, and a service loaded with no file at its place was not written by
 * wim agent install (or its file was removed under it). Either way, nothing is changed.
 */
function refuseUnseen(found: WorkerFound, where: string, action: string): void {
  if (!found.known) throw new SetupError(`cannot tell whether the service is loaded (${found.state}), so wim agent ${action} changes nothing: run it again once the service manager answers`);
  if (found.loaded && found.text === undefined) throw new SetupError(`a service is loaded under this name but ${where} is not there, so wim agent install did not write it, or its file was removed: stop it yourself, then run this again`);
}

export async function installWorker(c: WorkerCli): Promise<number> {
  const cli = cliOf(c, "install");
  const name = workerName(c, cli);
  const dry = requirePersonUnlessDry(c, `wim agent install --cli ${cli}`);
  const { platform, systemctl } = await servicePlace(c, "install");
  const senders = list(c, "senders");
  if (senders.length === 0) throw new SetupError("--senders <device id>,... is required: the devices (ids from wim devices) whose sessions may send this worker tasks");
  const { device, files } = await c.mesh();
  const config = await files.loadConfig();
  const roster = (await RosterBook.open(files)).current.devices;
  const unknown = senders.filter((id) => !roster.some((d) => d.id === id));
  if (unknown.length > 0) throw new SetupError(`not a device of this mesh: ${unknown.join(", ")}. wim devices lists them, with their ids`);
  const cwdFlag = value(c, "cwd");
  if (cwdFlag === undefined) throw new SetupError("--cwd <dir> is required: the directory the model may read and search");
  const cwd = resolve(c.cwd, cwdFlag);
  if (!(await fs.stat(cwd).then((st) => st.isDirectory(), () => false))) throw new SetupError(`--cwd ${cwd} is not a directory`);
  const unsafe = await workdirProblem(cwd, { home: c.homedir, stateDir: c.home });
  if (unsafe !== undefined) throw new SetupError(unsafe);
  const cliPath = await which(cli, c.env["PATH"]);
  if (cliPath === undefined) throw new SetupError(`no ${cli} on PATH: install ${cli === "codex" ? "Codex CLI" : "Antigravity CLI"} first`);
  const launch = await c.launch(value(c, "wim"));
  if (typeof launch === "string") throw new SetupError(`the service needs a standalone wim: ${launch}`);
  const spec: InstallSpec = { cli, name, senders, acceptDerivedFrom: list(c, "accept-derived-from"), cwd, cliPath, launch, wimHome: c.home, mesh: config.mesh, platform, userHome: c.homedir, uid: c.uid, systemctl };
  const at = workerLayout(spec.wimHome, name);
  // Both configs are checked now, as serve and the runner will read them, before anything is written.
  try {
    loadConfig(workerConfigFor(spec, at));
    loadCliConfig(cli, runnerConfigFor(spec, at));
  } catch (error) {
    throw new SetupError((error as Error).message);
  }
  const plan = installPlan(spec);
  const paths = [launch.node, launch.script, cliPath, cwd, c.home, plan.where, ...(platform === "darwin" ? [plan.log] : [])];
  const problem = argvProblem([...serviceArgv(spec, at), ...Object.values(serviceEnv(spec)), ...paths], paths, platform);
  if (problem !== undefined) throw new SetupError(problem);
  const found = await inspectWorker(platform, c.homedir, name, c.uid, systemctl, c.service);
  if (found.text !== undefined && !found.ours) throw new SetupError(`${plan.where} is there but was not written by wim agent install: stop and remove it yourself, then run this again`);
  refuseUnseen(found, plan.where, "install");
  c.out(`wim agent install --cli ${cli} as ${name}@${device.name}${dry ? " (dry run: nothing is written or changed)" : ""}`);
  if (found.text !== undefined) c.out(`It replaces the one installed now (${found.state}).`);
  for (const line of preview(plan, "install")) c.out(line);
  if (dry) return 0;
  if (!(await confirmed(c, "Install this worker?"))) return 1;
  await performOrFail(plan, c, `wim agent uninstall --cli ${cli}${name === WORKER_NAMES[cli] ? "" : ` --as ${name}`} removes the service`);
  c.out(`installed: ${plan.where}. Its output: ${plan.log}.`);
  for (const line of signInLines(cli, at.cliHome)) c.out(line);
  const untrusted = senders.filter((id) => !isTrusted(config, id));
  for (const id of untrusted) c.out(`On this device, trust the sender ${roster.find((d) => d.id === id)!.name}: wim devices trust ${roster.find((d) => d.id === id)!.name}`);
  c.out(`The worker's answers are relayed text: on each sending device, the person runs wim devices trust ${device.name} --relayed, or they wait in wim held.`);
  return reportChecks(c, cli, name, platform, systemctl);
}

export async function uninstallWorker(c: WorkerCli): Promise<number> {
  const cli = cliOf(c, "uninstall");
  const name = workerName(c, cli);
  const dry = requirePersonUnlessDry(c, `wim agent uninstall --cli ${cli}`);
  const { platform, systemctl } = await servicePlace(c, "uninstall");
  const found = await inspectWorker(platform, c.homedir, name, c.uid, systemctl, c.service);
  const plan = uninstallPlan(platform, c.homedir, name, c.uid, systemctl, found.loaded);
  refuseUnseen(found, plan.where, "uninstall");
  if (found.text === undefined) {
    c.out(`no worker service is installed at ${plan.where} (${found.state}); nothing to remove`);
    return 0;
  }
  if (!found.ours) throw new SetupError(`${plan.where} was not written by wim agent install: stop and remove it yourself`);
  c.out(`wim agent uninstall --cli ${cli} (${name})${dry ? " (dry run: nothing is removed or changed)" : ""}: the service is ${found.state}`);
  for (const line of preview(plan, "uninstall")) c.out(line);
  if (dry) return 0;
  if (!(await confirmed(c, "Stop and remove this worker's service?"))) return 1;
  await performOrFail(plan, c, "run it again once the failure is fixed");
  c.out(`removed: ${plan.where}. Kept ${workerLayout(c.home, name).dir} (its configs, state and the CLI's sign-in): remove it yourself when you no longer want them.`);
  return 0;
}

/** `wim agent doctor --cli codex|agy`: reads, changes nothing; open to anyone. */
export async function workerDoctor(c: WorkerCli): Promise<number> {
  const cli = cliOf(c, "doctor");
  const name = workerName(c, cli);
  const { platform, systemctl } = await servicePlace(c, "doctor");
  return reportChecks(c, cli, name, platform, systemctl);
}

async function reportChecks(c: WorkerCli, cli: CliName, name: string, platform: WorkerPlatform, systemctl: string): Promise<number> {
  const executable = (p: string) => fs.access(p, constants.X_OK).then(() => true, () => false);
  const checks = await workerChecks(cli, name, c.home, platform, c.homedir, c.uid, systemctl, { sys: c.service, executable });
  for (const check of checks) c.out(check.line);
  const bad = checks.filter((x) => !x.ok).length;
  c.out(bad === 0 ? "No problems found." : `Problems: ${bad}.`);
  return bad === 0 ? 0 : 1;
}
