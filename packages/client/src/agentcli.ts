// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// `wim signer`: start, stop, lock and unlock the signer, show its status, start it at each log in,
// and move the key file between plaintext and encrypted. The passphrase is asked for at the
// person's own interactive terminal, or comes from stdin (--passphrase-stdin, for a service manager
// or CI), a native dialog (--ask-gui) or the OS keyring (--keyring); none of those three is taken
// from a command an agent runs unless the person says so (--allow-agent-passphrase).

import { b64u, encodeKeys, prekeyDeleteAt, prekeySchema, randomBytes, rosterRef, sanitizeForDisplay, type DeviceKeys, type Prekey, type Roster, type RosterRef } from "@worldinmotion/protocol";
import { spawn as nodeSpawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { join } from "node:path";
import { AgentError, AgentLog, AgentServer, answers, Signer, type Desk, type PermitChoice, type PermitDesk } from "./agent.ts";
import { agentDir, agentEndpoint, agentLogPath, endpointFiles, readAgentSettings, retireEndpoint, startLockPath, writeAgentSettings } from "./agentpath.ts";
import type { CliIO } from "./cli.ts";
import { SetupError } from "./errors.ts";
import { ensureDir, readText, readUndamaged, withLock, writeAtomic, writeJson } from "./fsx.ts";
import type { Home } from "./home.ts";
import { agentEnv, cannotConfirm, notAPerson, personOnly, requirePerson } from "./secretout.ts";
import { askGui, chooseGui, CONFIRM_SECONDS, confirmGui, passphraseGui, autostartStatus, disableAutostart, enableAutostart, GUI_AGAIN, GUI_ASK, KEYRING_WARNING, keyringAccount, keyringClear, keyringKind, keyringRead, keyringStore, NO_KEYRING, PERMIT_PASSPHRASE_TITLE, SETTING_TITLE, type AutostartOptions, type Programs } from "./autostart.ts";
import { MeshFiles, VerifiedRosters } from "./mesh.ts";
import { listAllHeld } from "./offline.ts";
import { SignerClient } from "./signer.ts";
import { BadPassphrase, openKeyFile, openPrekeySecret, sealKeyFile, sealPrekeySecret, wipe, type SealedKeyFile } from "./vault.ts";

export const SIGNER_USAGE = `wim signer start [--foreground] [--passphrase-stdin | --ask-gui | --keyring] [--allow-agent-passphrase]
  wim signer status | wim signer lock | wim signer unlock [--foreground] [--passphrase-stdin | --ask-gui | --keyring] | wim signer stop
  wim signer encrypt [--passphrase-stdin] | wim signer decrypt [--passphrase-stdin]
  wim signer autostart enable [--keyring] | wim signer autostart disable | wim signer autostart status`;

/** What `wim signer` needs from the CLI. */
export type AgentCtx = {
  home: Home;
  io: CliIO;
  env: Record<string, string | undefined>;
  args: string[];
  flags: ReadonlyMap<string, string | true>;
  /** scrypt cost for `encrypt` (tests pass a small one). */
  kdfN?: number;
};

const MIN_PASSPHRASE = 8;
const PROMPT = "Passphrase for this device's keys: ";

/** The command line of `wim` itself, to start the signer as a detached child. */
export function wimCommand(): string[] {
  return [process.execPath, ...process.execArgv, process.argv[1]!];
}

/**
 * Starts `command` detached from this terminal and this process (its own session on POSIX, no
 * console window on Windows), writes `input` to its stdin, and resolves with the first line it
 * prints. The child keeps running after this process exits. `log`: the file its errors are
 * appended to; without one they are dropped.
 */
export function spawnDetached(command: string[], input: string, spawn: typeof nodeSpawn = nodeSpawn, log?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const errors = log === undefined ? undefined : openSync(log, "a", 0o600);
    const child = spawn(command[0]!, command.slice(1), { detached: true, stdio: ["pipe", "pipe", errors ?? "ignore"], windowsHide: true });
    // The child has its own copy.
    if (errors !== undefined) closeSync(errors);
    let out = "";
    child.once("error", reject);
    // `close`, not `exit`: it comes after the child's stdout is drained, so a line the child wrote
    // just before exiting (`error <why>`) is read first rather than lost to a race.
    child.once("close", (code) => reject(new Error(`${log === undefined ? "the signer" : "it"} exited before it was ready (code ${code})${log === undefined ? "" : `: ${log} says why`}`)));
    child.stdout!.setEncoding("utf8");
    child.stdout!.on("data", (chunk: string) => {
      out += chunk;
      const nl = out.indexOf("\n");
      if (nl === -1) return;
      child.removeAllListeners("close");
      child.stdout!.destroy();
      child.unref();
      resolve(out.slice(0, nl));
    });
    // A child that exits before reading its stdin makes the write fail (EPIPE).
    child.stdin!.on("error", reject);
    child.stdin!.end(`${input}\n`);
  });
}

/** The passphrase sources other than the person's terminal, and the commands each is for. */
const SOURCES = { "passphrase-stdin": ["start", "unlock", "encrypt", "decrypt"], "ask-gui": ["start", "unlock"], keyring: ["start", "unlock", "autostart"] } as const;
type Source = keyof typeof SOURCES;

/** How many times the dialog asks again when what was typed does not open the keys. */
const GUI_TRIES = 3;

/**
 * The passphrase source a command was given other than the terminal, if any. Under an agent's
 * variables each is refused unless the person opted in with --allow-agent-passphrase: whatever
 * the agent can run can read that source too (SECURITY-MODEL 5.8). Service managers and login
 * items set no agent variable.
 */
function otherSource(ctx: AgentCtx): Source | undefined {
  const given = (Object.keys(SOURCES) as Source[]).filter((s) => ctx.flags.get(s) === true);
  if (given.length > 1) throw new SetupError(`use one of --${given.join(", --")}, not several`);
  const from = given[0];
  const agent = agentEnv(ctx.env);
  if (from === undefined || agent === undefined) return from;
  if (ctx.flags.get("allow-agent-passphrase") !== true) {
    throw new SetupError(
      `${agent} is set, so an agent is running this command, and --${from} is refused there: an agent that can reach the passphrase's source can read it and decrypt the keys, which defeats the signer. Start the signer in your own terminal, or, if you mean the agent to, add --allow-agent-passphrase (SECURITY-MODEL 5.8)`,
    );
  }
  ctx.io.err(`wim: warning: --allow-agent-passphrase: ${agent} is set, so an agent runs this command; whatever can read the passphrase's source can decrypt this device's keys, which defeats the signer's protection against agents (SECURITY-MODEL 5.8)`);
  return from;
}

function programs(ctx: AgentCtx): Programs {
  if (ctx.io.programs === undefined) throw new SetupError("this program cannot run a passphrase dialog, a keyring or a login item");
  return ctx.io.programs;
}

/** Asks in the native dialog, again (up to GUI_TRIES) while what was typed does not pass `opens`. */
async function askUntilOpens(ctx: AgentCtx, opens: ((passphrase: string) => Promise<boolean>) | undefined): Promise<string> {
  const { platform, run, trust } = programs(ctx);
  // The dialog names the process that started the signer: one the person did not start is not theirs to answer.
  const by = await ctx.io.signerChecks?.askedBy();
  const asked = by === undefined ? "" : `\n\nAsked by: ${by}\nIf you did not just start the signer yourself, choose Cancel.`;
  for (let i = 0; i < GUI_TRIES; i++) {
    const passphrase = await askGui(platform, run, `${i === 0 ? GUI_ASK : GUI_AGAIN}${asked}`, trust);
    if (opens === undefined || (await opens(passphrase))) return passphrase;
  }
  throw new SetupError(`the passphrase did not open this device's keys in ${GUI_TRIES} tries`);
}

function fromSource(ctx: AgentCtx, from: Source, opens: ((passphrase: string) => Promise<boolean>) | undefined): Promise<string> {
  if (from === "passphrase-stdin") return ctx.io.prompt("");
  if (from === "ask-gui") return askUntilOpens(ctx, opens);
  const p = programs(ctx);
  return keyringRead(p.platform, p.run, p.trust, keyringAccount(ctx.home.root));
}

/** Whether `passphrase` opens the key file (the copies made to check are wiped). */
function opensFile(file: SealedKeyFile): (passphrase: string) => Promise<boolean> {
  return (passphrase) =>
    openKeyFile(file, passphrase).then(
      (u) => {
        wipe(u);
        return true;
      },
      () => false,
    );
}

async function readPassphrase(ctx: AgentCtx, question: string, opens?: (passphrase: string) => Promise<boolean>): Promise<string> {
  let passphrase: string;
  const from = otherSource(ctx);
  if (from !== undefined) passphrase = await fromSource(ctx, from, opens);
  else {
    const why = notAPerson(ctx.env, ctx.io.isTTY) ?? (ctx.io.promptSecret === undefined ? "this program cannot ask for a passphrase without showing it" : undefined);
    if (why !== undefined) {
      // The passphrase is asked for only by a person at their own terminal. A service manager can pass --passphrase-stdin.
      throw new SetupError(`${personOnly(why, `wim signer ${ctx.args[0]!}`)} (a service manager can pass --passphrase-stdin instead)`);
    }
    passphrase = await ctx.io.promptSecret!(question);
  }
  if (passphrase === "") throw new SetupError("no passphrase given");
  return passphrase;
}

async function sealedFile(ctx: AgentCtx): Promise<SealedKeyFile> {
  const file = await ctx.home.readKeyFile();
  if (file === undefined) throw new SetupError(`no device keys at ${ctx.home.devicePath}: run \`wim init\` first`);
  if ("plain" in file) throw new SetupError(`${ctx.home.devicePath} is not encrypted: run \`wim signer encrypt\` first`);
  return file.sealed;
}

async function endpoint(ctx: AgentCtx, create: boolean): Promise<string | undefined> {
  return agentEndpoint(ctx.home.root, ctx.home.env, create);
}

/** A client for the running signer, or undefined when none answers. */
async function running(ctx: AgentCtx): Promise<SignerClient | undefined> {
  // The endpoint's name is read from a file in the state directory.
  if (!(await ctx.home.usable())) return undefined;
  const at = await endpoint(ctx, false);
  if (at === undefined || !(await answers(at))) return undefined;
  const file = await ctx.home.readKeyFile();
  const expect = file !== undefined && "sealed" in file ? b64u.decode(file.sealed.signPub) : undefined;
  return new SignerClient({ endpoint: at, ...(expect === undefined ? {} : { expect }) });
}

export async function agentCommand(ctx: AgentCtx): Promise<number> {
  const [action] = ctx.args;
  for (const s of Object.keys(SOURCES) as Source[]) {
    if (ctx.flags.get(s) === true && !(SOURCES[s] as readonly string[]).includes(action ?? "")) throw new SetupError(`--${s} is for wim signer ${SOURCES[s].join(", ")}`);
  }
  switch (action) {
    case "start":
      return start(ctx);
    case "serve":
      return serve(ctx);
    case "status":
      return status(ctx);
    case "lock":
    case "stop":
      return simple(ctx, action);
    case "unlock":
      return unlock(ctx);
    case "encrypt":
      return encrypt(ctx);
    case "decrypt":
      return decrypt(ctx);
    case "autostart":
      return autostart(ctx);
    default:
      throw new SetupError(`usage: ${SIGNER_USAGE}`);
  }
}

/**
 * Runs the signer in this process until `stop`, Ctrl-C, a kill or its endpoint being taken. `ready`
 * is told once it listens (`ready <pid> <endpoint>`) or why it could not start. Checking for a
 * running signer and binding happen under the start lock, so two starts never both bind (the
 * second would remove the first's socket and leave it unreachable).
 */
async function runSigner(ctx: AgentCtx, passphrase: string, ready: (line: string) => void): Promise<number> {
  const file = await sealedFile(ctx);
  let unlocked;
  try {
    unlocked = await openKeyFile(file, passphrase);
  } catch (error) {
    ready(`error ${(error as Error).message}`);
    return 1;
  }
  const { root, env } = ctx.home;
  const log = new AgentLog(agentLogPath(root));
  const mine = desk(ctx, file.id);
  const signer = new Signer({ file, unlocked, now: ctx.io.now, pid: ctx.io.pid, log: (e) => log.write(e), desk: mine });
  // The rosters as they are now, before it says it runs: what a program changes after that is noticed.
  await Promise.allSettled([(async () => Promise.allSettled((await ctx.home.meshIds()).map((mesh) => mine.device(mesh, file.name))))()]);
  let bound: { server: AgentServer; at: string };
  try {
    await ensureDir(agentDir(root));
    bound = await withLock(
      startLockPath(root),
      async () => {
        // An encrypt or decrypt holds this lock too, and may have written another key file since it was read.
        if (JSON.stringify(await sealedFile(ctx)) !== JSON.stringify(file)) throw new SetupError("the key file changed while the signer was starting: start it again");
        const before = await agentEndpoint(root, env, false);
        if (before !== undefined && (await answers(before))) {
          if ((await proven(before, b64u.decode(file.signPub))) !== undefined) throw new SetupError(`a signer is already running at ${before}`);
          // Not this device's signer (a squatter on a name left by a crash, or a process of the
          // user): it does not block the start. A POSIX socket file is replaced; on Windows the
          // signer takes a fresh pipe name below.
          await endpointFiles(env.platform).clear(before);
        }
        const at = (await agentEndpoint(root, env, true))!;
        const server = new AgentServer({ signer, endpoint: at, files: endpointFiles(env.platform) });
        await server.listen();
        return { server, at };
      },
      env,
    );
  } catch (error) {
    signer.lock();
    ready(`error ${(error as Error).message}`);
    return 1;
  }
  log.write({ at: ctx.io.now(), op: "start", ok: true });
  ready(`ready ${ctx.io.pid} ${bound.at}`);
  const onAbort = (): void => void bound.server.close();
  ctx.io.signal.addEventListener("abort", onAbort, { once: true });
  // Ctrl-C or a kill that came while it was starting: the event has passed, so it stops now.
  if (ctx.io.signal.aborted) onAbort();
  await bound.server.stopped;
  ctx.io.signal.removeEventListener("abort", onAbort);
  await retireEndpoint(root, env, bound.at);
  log.write({ at: ctx.io.now(), op: "exit", ok: true });
  await log.flushed();
  return 0;
}

/**
 * How this signer takes decisions on held messages: it reads the held items from this state
 * directory itself, and asks in the terminal it runs in (`--foreground` at an interactive
 * terminal), else in a native dialog. A signer started under an agent's variables asks nobody: it
 * cannot tell the person from the agent, so it refuses every decision. So does one with an agent
 * among the processes above it (an agent that cleared its variables, `env -i`, and gave the signer
 * a terminal of its own), checked when it starts; in the foreground its input must be its own
 * controlling terminal too. Every ask ends after CONFIRM_SECONDS, or when the asker goes away.
 */
export function desk(ctx: AgentCtx, id: string): Desk {
  const fsEnv = { platform: ctx.io.platform, pid: ctx.io.pid };
  const read: Desk["read"] = async (mesh, ids) => {
    const rows = await listAllHeld(new MeshFiles(ctx.home.meshDir(mesh), fsEnv), fsEnv);
    return rows.filter((r) => ids.includes(r.id)).map(({ sid: _sid, session, ...item }) => ({ item, session }));
  };
  const rules: Desk["rules"] = (mesh) => readText(new MeshFiles(ctx.home.meshDir(mesh), fsEnv).ciRulesPath);
  const rosters = new VerifiedRosters((mesh) => new MeshFiles(ctx.home.meshDir(mesh), fsEnv), id);
  const newest = async (mesh: string, since?: RosterRef): Promise<Roster> => {
    try {
      return await rosters.current(mesh, since);
    } catch (error) {
      throw new AgentError("refused", `this computer's copy of the mesh's roster cannot be trusted (${sanitizeForDisplay((error as Error).message)}): nothing was signed`);
    }
  };
  const device: Desk["device"] = async (mesh, name) => (await newest(mesh)).devices.find((d) => d.name === name)?.id;
  const roster: Desk["roster"] = async (mesh, since) => rosterRef(await newest(mesh, since));
  const approvals: Desk["approvals"] = (mesh) => readText(new MeshFiles(ctx.home.meshDir(mesh), fsEnv).approvalsPath);
  const permits: Omit<PermitDesk, "choose"> = {
    member: async (mesh, id, since) => (await newest(mesh, since)).devices.find((d) => d.id === id)?.name,
  };
  // The signer writes its key file anew only over the very one it opened.
  const save = async (next: SealedKeyFile, was: SealedKeyFile, still: () => void): Promise<void> => {
    const now = await ctx.home.readKeyFile();
    if (now === undefined || !("sealed" in now) || JSON.stringify(now.sealed) !== JSON.stringify(was)) {
      throw new AgentError("refused", `${ctx.home.devicePath} is not the key file this signer opened: nothing changed. Restart the signer (\`wim signer stop\`, then \`wim signer start\`)`);
    }
    await writeAtomic(ctx.home.devicePath, `${JSON.stringify(next, null, 1)}\n`, ctx.home.env, 0o600, async () => still());
  };
  const agent = agentEnv(ctx.env);
  if (agent !== undefined) {
    return {
      read,
      rules,
      device,
      roster,
      approvals,
      confirm: {
        cannot: `${agent} was set where this signer started, so it runs in an agent's environment and cannot tell you from the agent: a decision on held messages needs a signer you started yourself (\`wim signer start\` in your own terminal, or at log in)`,
      },
    };
  }
  const checks = ctx.io.signerChecks;
  // Read now, while the processes that started it are still there; a failed read refuses.
  const above = checks === undefined ? Promise.resolve(undefined) : checks.agentAncestor().catch((e: unknown) => `the processes above this signer could not be read (${(e as Error).message})`);
  const guard = async (terminal: boolean): Promise<void> => {
    const why = (await above) ?? (terminal ? await checks?.terminal() : undefined);
    if (why !== undefined) throw new AgentError("refused", `${why}, so this signer cannot tell you from an agent: a decision needs a signer you started yourself (\`wim signer start\` in your own terminal, or at log in)`);
  };
  if (ctx.flags.get("foreground") === true && cannotConfirm(ctx.env, ctx.io) === undefined) {
    const question = "Type y to sign this decision; anything else declines it [y/N] ";
    // A question nobody answered in time is still being read. What is typed there answers nothing:
    // it is taken and dropped, and only then is the next decision asked, so a yes meant for one
    // decision never signs another, and the terminal never has two readers.
    let stale: Promise<string> | undefined;
    const typed = async (lines: readonly string[], q: string, ms: number, gone: AbortSignal | undefined, secret?: (q: string) => Promise<string>): Promise<string | undefined> => {
      await guard(true);
      const show = (): void => lines.forEach((line) => ctx.io.out(line));
      // A passphrase typed at the earlier question would be shown: this one is not put before that is over.
      if (secret === undefined || stale === undefined) show();
      if (stale !== undefined) ctx.io.out(`An earlier question is still open and counts for nothing: press Enter, then answer ${secret === undefined ? "this one" : "the next one"}.`);
      const read = (): Promise<string> => (secret ?? ctx.io.prompt)(q);
      const answer = stale === undefined ? read() : stale.then(() => (secret === undefined ? undefined : show(), read()));
      const text = await within(answer, ms, gone);
      if (text === undefined) {
        stale = answer;
        void answer.then(() => (stale = stale === answer ? undefined : stale));
      }
      return text;
    };
    const secret = ctx.io.promptSecret;
    return {
      read,
      rules,
      device,
      roster,
      approvals,
      confirm: async (lines, gone) => {
        const text = await typed(lines, question, CONFIRM_SECONDS * 1000, gone);
        if (text === undefined) ctx.io.out("No answer in time, or the process that asked went away: declined.");
        return /^y(es)?$/i.test(text?.trim() ?? "");
      },
      permits: {
        ...permits,
        choose: async (lines, ms, gone): Promise<PermitChoice> => {
          const text = await typed(lines, "Type a to approve this one call, r to reject it; anything else is not now [a/r/N] ", ms, gone);
          if (text === undefined) ctx.io.out("The request was closed, or its time ran out: nothing was signed.");
          return /^a$/i.test(text?.trim() ?? "") ? "allow" : /^r$/i.test(text?.trim() ?? "") ? "deny" : "later";
        },
        ...(secret === undefined
          ? {}
          : {
              passphrase: {
                ask: async (lines, ms, gone, what) => {
                  const setting = what === "setting";
                  const text = await typed([...(setting ? [SETTING_TITLE] : []), ...lines, "What you type is not shown."], setting ? "Passphrase, to change the setting: " : "Passphrase: ", ms, gone, secret);
                  if (text === undefined) ctx.io.out("The request was closed, or its time ran out: nothing was approved or changed.");
                  return text;
                },
                save,
              },
            }),
      },
    };
  }
  const p = ctx.io.programs;
  if (p === undefined) return { read, rules, device, roster, approvals, confirm: { cannot: "this signer has no terminal or dialog to ask you in: start it with `wim signer start --foreground` in your own terminal" } };
  return {
    read,
    rules,
    device,
    roster,
    approvals,
    confirm: async (lines, gone, what) => {
      await guard(false);
      return confirmGui(p.platform, p.run, lines, p.trust, gone, what === "setting" ? SETTING_TITLE : undefined);
    },
    permits: {
      ...permits,
      choose: async (lines, ms, gone) => {
        await guard(false);
        return chooseGui(p.platform, p.run, lines, ms, p.trust, gone);
      },
      passphrase: {
        ask: async (lines, ms, gone, what) => {
          await guard(false);
          return passphraseGui(p.platform, p.run, lines, ms, p.trust, gone, what === "setting" ? SETTING_TITLE : PERMIT_PASSPHRASE_TITLE);
        },
        save,
      },
    },
  };
}

/** What `answer` gives within `ms`, or undefined when the time runs out or `gone` aborts first. */
export function within(answer: Promise<string>, ms: number, gone?: AbortSignal): Promise<string | undefined> {
  return new Promise((resolve) => {
    const settle = (value: string | undefined): void => {
      clearTimeout(timer);
      gone?.removeEventListener("abort", end);
      resolve(value);
    };
    const end = (): void => settle(undefined);
    const timer = setTimeout(end, ms);
    gone?.addEventListener("abort", end, { once: true });
    if (gone?.aborted === true) end();
    void answer.then(settle);
  });
}

/**
 * Whether what answers at `at` proves it is this device's signer (by its run key, which the device
 * key certified), and if so whether it is locked; undefined for anything that cannot.
 */
async function proven(at: string, expect: Uint8Array): Promise<{ locked: boolean } | undefined> {
  const client = new SignerClient({ endpoint: at, expect });
  try {
    return { locked: (await client.hello()).locked };
  } catch {
    return undefined;
  } finally {
    client.close();
  }
}

async function start(ctx: AgentCtx): Promise<number> {
  const file = await sealedFile(ctx);
  const at = await endpoint(ctx, false);
  if (at !== undefined && (await answers(at))) {
    const found = await proven(at, b64u.decode(file.signPub));
    if (found !== undefined) {
      ctx.io.out(found.locked ? `A signer is already running at ${at}, locked (verified): \`wim signer unlock\` restarts it.` : `A signer is already running at ${at} (verified: it proved it is this device's signer).`);
      return 0;
    }
    ctx.io.err(`wim: something answers at ${at} but cannot prove it is this device's signer; starting a signer in its place`);
  }
  return launch(ctx, await readPassphrase(ctx, PROMPT, opensFile(file)));
}

/** Starts the signer: in this process with --foreground, else detached. */
async function launch(ctx: AgentCtx, passphrase: string): Promise<number> {
  if (ctx.flags.get("foreground") === true) {
    let failed: string | undefined;
    const code = await runSigner(ctx, passphrase, (line) => {
      if (line.startsWith("error ")) failed = line.slice(6);
      else ctx.io.out(`Signer running in the foreground (pid ${ctx.io.pid}) at ${line.split(" ").slice(2).join(" ")}. Ctrl-C or \`wim signer stop\` stops it.`);
    });
    if (failed !== undefined) throw new SetupError(failed);
    ctx.io.out("Signer stopped.");
    return code;
  }
  if (ctx.io.startAgent === undefined) throw new SetupError("this program cannot start a background signer: use --foreground");
  const line = await ctx.io.startAgent(passphrase);
  if (!line.startsWith("ready ")) throw new SetupError(line.replace(/^error /, ""));
  const [, pid, ...at] = line.split(" ");
  ctx.io.out(`Signer started (pid ${pid}) at ${at.join(" ")}. Sessions now sign and open through it.`);
  ctx.io.out("It keeps running after you close this terminal or VS Code; it stops at log out, restart or `wim signer stop`.");
  ctx.io.out("`wim signer lock` wipes the keys from its memory. `wim signer autostart enable` starts it at each log in.");
  return 0;
}

/** The detached child of `wim signer start`: the passphrase comes on stdin, the first stdout line says how it went. */
async function serve(ctx: AgentCtx): Promise<number> {
  const passphrase = await ctx.io.prompt("");
  return runSigner(ctx, passphrase, (line) => ctx.io.out(line));
}

async function status(ctx: AgentCtx): Promise<number> {
  const file = await ctx.home.readKeyFile();
  const settings = await readAgentSettings(ctx.home.root);
  const kind = file === undefined ? "no key file" : "plain" in file ? "plaintext" : "encrypted";
  ctx.io.out(`key file: ${ctx.home.devicePath} (${kind})${settings.require_signer === true ? "; the signer is required" : ""}`);
  const client = await running(ctx);
  if (client === undefined) {
    ctx.io.out(`signer: not running. Start it with \`wim signer start\` in a terminal you opened yourself (not one an agent runs), or have it start at each log in: \`wim signer autostart enable\`.`);
    return 3;
  }
  try {
    // The answer comes sealed on the channel of a signer that proved itself; anything else fails here.
    const s = await client.call("status");
    const ops = Object.entries(s["ops"] as Record<string, number>).map(([op, n]) => `${op} ${n}`);
    ctx.io.out(`signer: running (pid ${String(s["pid"])}), ${s["locked"] === true ? "locked" : "unlocked"} (verified), device ${String(s["name"])} (${String(s["id"])})`);
    ctx.io.out(`since ${new Date(s["started"] as number).toISOString()}: ${ops.length === 0 ? "no operations" : ops.join(", ")}; refused ${String(s["refused"])}, rate limited ${String(s["limited"])}`);
    ctx.io.out(`log: ${agentLogPath(ctx.home.root)}`);
    return 0;
  } finally {
    client.close();
  }
}

/**
 * `lock` and `stop` go only to a signer that proved itself, over its channel; anything else fails
 * the command (the hello throws). `stop` is checked afterwards: the endpoint must have stopped
 * answering.
 */
async function simple(ctx: AgentCtx, action: "lock" | "stop"): Promise<number> {
  const client = await running(ctx);
  if (client === undefined) {
    ctx.io.out("No signer is running.");
    return action === "stop" ? 0 : 3;
  }
  let answer: Record<string, unknown>;
  try {
    // Always sent: the hello's own `locked` is not what this command reports.
    answer = await client.call(action);
  } finally {
    client.close();
  }
  if (action === "stop" && (await answers(client.endpoint))) {
    throw new SetupError(`something at ${client.endpoint} still answers after it was asked to stop, so it is not a signer this command trusts. End that process`);
  }
  if (action === "stop") ctx.io.out("Signer stopped.");
  else ctx.io.out(answer["was"] === true ? "The signer was locked already (verified)." : "Signer locked: the keys are wiped from its memory. `wim signer unlock` starts it again with the passphrase.");
  return 0;
}

/**
 * Unlocking is a restart. The passphrase is read here and checked against the key file in this
 * process; then the locked signer is asked to stop, and a new one is started from this command,
 * which hands the passphrase only to the signer it starts. The passphrase never goes over the
 * socket, so nothing posing as a locked signer at the endpoint can collect it, and something that
 * still answers there after `stop` is sent nothing more.
 */
async function unlock(ctx: AgentCtx): Promise<number> {
  const client = await running(ctx);
  if (client === undefined) throw new SetupError("no signer is running: `wim signer start` starts one");
  let passphrase: string;
  try {
    if (!(await client.hello()).locked) {
      ctx.io.out("The signer is not locked.");
      return 0;
    }
    const file = await sealedFile(ctx);
    passphrase = await readPassphrase(ctx, PROMPT);
    const checked = await openKeyFile(file, passphrase).catch((error: unknown) => {
      throw new SetupError((error as Error).message);
    });
    wipe(checked);
    await client.call("stop");
  } finally {
    client.close();
  }
  // A signer stops listening before it answers `stop`.
  if (await answers(client.endpoint)) {
    throw new SetupError(`something at ${client.endpoint} still answers after it was asked to stop, so it is not a signer this command trusts; nothing was sent to it. End that process, then run \`wim signer start\``);
  }
  return launch(ctx, passphrase);
}

/** One mesh's `prekeys.json`: its path and its entries. */
type PrekeyFile = { path: string; keys: Array<Record<string, unknown> & { prekey: Prekey }> };

/**
 * Runs `then` with every mesh's prekeys, all read before anything is written and each held under its
 * lock until `then` is done, so no session rotates one meanwhile. Rejects when one cannot be read. A
 * damaged file, or one of another version, is left out: the prekey store finds nothing in it either.
 */
async function withPrekeyFiles<T>(home: Home, then: (files: PrekeyFile[]) => Promise<T>, meshes?: string[], files: PrekeyFile[] = []): Promise<T> {
  const [mesh, ...rest] = meshes ?? (await home.meshIds());
  if (mesh === undefined) return then(files);
  const path = join(home.meshDir(mesh), "prekeys.json");
  return withLock(`${path}.lock`, async () => {
    const raw = (await readUndamaged(path)) as { v?: unknown; keys?: unknown } | undefined;
    if (raw?.v !== 1 || !Array.isArray(raw.keys)) return withPrekeyFiles(home, then, rest, files);
    // An entry that is not a prekey is dropped, as the prekey store would.
    const keys = (raw.keys as unknown[]).flatMap((e) => {
      const prekey = prekeySchema.safeParse((e as { prekey?: unknown } | null)?.prekey);
      return prekey.success ? [{ ...(e as Record<string, unknown>), prekey: prekey.data }] : [];
    });
    return withPrekeyFiles(home, then, rest, [...files, { path, keys }]);
  }, home.env);
}

const isClear = (e: PrekeyFile["keys"][number]): boolean => typeof e["secret"] === "string";

type KeyFile = NonNullable<Awaited<ReturnType<Home["readKeyFile"]>>>;

/**
 * Runs `then` with the device's key file as it is once no other encrypt, decrypt or signer start is at
 * work: read before, it could be one that another has replaced since, along with the key that the
 * prekeys are sealed with. Each takes this lock first and the prekeys' after it, and whoever holds a
 * prekey lock never waits for this one, so they cannot block each other.
 */
async function withKeyFile<T>(home: Home, then: (file: KeyFile) => Promise<T>): Promise<T> {
  const read = async (): Promise<KeyFile> => {
    const file = await home.readKeyFile();
    if (file === undefined) throw new SetupError(`no device keys at ${home.devicePath}: run \`wim init\` first`);
    return file;
  };
  // Before the lock too, whose folder would be made on a device that is not set up.
  await read();
  let held = false;
  const run = async (): Promise<T> => ((held = true), then(await read()));
  return withLock(startLockPath(home.root), run, home.env).catch((error: unknown) => {
    throw held ? error : new SetupError(`another \`wim signer\` command is using this device's keys, so nothing was changed: try again once it is done (${(error as Error).message})`);
  });
}

/** Whether an encrypt ended before its last write: the key file is encrypted, and something it does after that is not done. */
function encryptUnfinished(home: Home): Promise<boolean> {
  return withPrekeyFiles(home, async (files) => (await readAgentSettings(home.root)).require_signer !== true || files.some((f) => f.keys.some(isClear)));
}

/**
 * Encrypts the key file under a passphrase, and seals every prekey secret this device holds. Every
 * file is read first, so one that cannot be changes nothing. The key file is written first, in one
 * atomic rename: it holds the key the prekeys are sealed with, so at no moment is one sealed with a
 * key that is not on disk. What an interruption leaves in the clear still works (the signer seals it
 * on its next rotation), and a second encrypt with the same passphrase finishes it.
 */
export async function encryptDevice(home: Home, passphrase: string, kdf?: { N: number; r: number; p: number }): Promise<SealedKeyFile> {
  return withKeyFile(home, (file) => encryptFrom(home, file, passphrase, kdf));
}

async function encryptFrom(home: Home, file: KeyFile, passphrase: string, kdf: { N: number; r: number; p: number } | undefined): Promise<SealedKeyFile> {
  if (!("plain" in file) && !(await encryptUnfinished(home))) throw new SetupError(`${home.devicePath} is already encrypted`);
  return withPrekeyFiles(home, async (files) => {
    let sealed: SealedKeyFile;
    let data: Uint8Array;
    let keys: DeviceKeys;
    if ("plain" in file) {
      keys = file.plain.keys;
      data = randomBytes(32);
      sealed = await sealKeyFile({ name: file.plain.name, keys, passphrase, data, ...(kdf === undefined ? {} : { kdf }) });
      await writeAtomic(home.devicePath, `${JSON.stringify(sealed, null, 1)}\n`, home.env);
    } else {
      sealed = file.sealed;
      ({ keys, data } = await unlocked(sealed, passphrase));
    }
    await writeAgentSettings(home.root, { require_signer: true }, home.env);
    for (const f of files) {
      const next = f.keys.map((e) => (isClear(e) ? { prekey: e.prekey, sealed: sealPrekeySecret(data, e.prekey, b64u.decode(e["secret"] as string)) } : e));
      await writeJson(f.path, { v: 1, keys: next }, home.env);
    }
    keys.signSec.fill(0);
    keys.boxSec.fill(0);
    data.fill(0);
    return sealed;
  });
}

/** openKeyFile, with a wrong passphrase said as the other problems are. */
async function unlocked(sealed: SealedKeyFile, passphrase: string): ReturnType<typeof openKeyFile> {
  return openKeyFile(sealed, passphrase).catch((error: unknown) => {
    throw error instanceof BadPassphrase ? new SetupError(error.message) : error;
  });
}

/**
 * The way back: the key file in the clear again (version 1), with the same keys, and every sealed
 * prekey secret opened. Refused while a signer is running: stop it first. Every file is read and every
 * secret opened before anything is written, and the key file, which holds the key that opens them,
 * goes last: until then a second decrypt finishes one that was interrupted.
 *
 * A secret that does not open, of a prekey that a message on its way may still be sealed to, is dropped
 * only when `drop` says so, told how many there are; otherwise nothing is changed. It is asked with no
 * lock held, since a person may take their time, and again should there be more by then.
 */
export async function decryptDevice(home: Home, passphrase: string, o: { drop?: (n: number) => Promise<boolean>; now?: number } = {}): Promise<void> {
  for (let allowed = 0; ; ) {
    const lost = await withKeyFile(home, (file) => decryptFrom(home, file, passphrase, allowed, o.now ?? Date.now()));
    if (lost === 0) return;
    if ((await o.drop?.(lost)) !== true) {
      throw new SetupError(`${unopened(lost)} and a message on its way may still need ${lost === 1 ? "it" : "them"}, so nothing was changed`);
    }
    allowed = lost;
  }
}

/** One try of decryptDevice: 0 when it is done, else how many secrets do not open, more than `allowed`, with nothing changed. */
async function decryptFrom(home: Home, file: KeyFile, passphrase: string, allowed: number, now: number): Promise<number> {
  if ("plain" in file) throw new SetupError(`${home.devicePath} is not encrypted`);
  const at = await agentEndpoint(home.root, home.env, false);
  if (at !== undefined && (await answers(at))) throw new SetupError("a signer is running: `wim signer stop` first");
  const { keys, data } = await unlocked(file.sealed, passphrase);
  const left = await withPrekeyFiles(home, async (files) => {
    const next = files.map(({ path, keys: entries }) => ({
      path,
      keys: entries.flatMap((e) => {
        if (typeof e["sealed"] !== "string") return [e];
        const secret = openPrekeySecret(data, e.prekey, e["sealed"]);
        return secret === undefined ? [] : [{ prekey: e.prekey, secret: b64u.encode(secret) }];
      }),
    }));
    // Each mesh's prekeys still in their time of which no entry has the secret any more.
    const lost = files.reduce((n, f, i) => n + new Set(f.keys.filter((e) => prekeyDeleteAt(e.prekey) > now && !next[i]!.keys.some((k) => k.prekey.id === e.prekey.id)).map((e) => e.prekey.id)).size, 0);
    if (lost > allowed) return lost;
    for (const f of next) await writeJson(f.path, { v: 1, keys: f.keys }, home.env);
    await writeAgentSettings(home.root, { require_signer: false }, home.env);
    const encoded = JSON.parse(encodeKeys(keys)) as Record<string, unknown>;
    await writeAtomic(home.devicePath, `${JSON.stringify({ ...encoded, name: file.sealed.name })}\n`, home.env);
    return 0;
  });
  keys.signSec.fill(0);
  keys.boxSec.fill(0);
  data.fill(0);
  return left;
}

const unopened = (n: number): string => `${n} prekey secret${n === 1 ? "" : "s"} of this device ${n === 1 ? "does" : "do"} not open with its key (damaged, or left from an earlier encrypt),`;

async function encrypt(ctx: AgentCtx): Promise<number> {
  const file = await ctx.home.readKeyFile();
  if (file !== undefined && !("plain" in file)) {
    if (!(await encryptUnfinished(ctx.home))) throw new SetupError(`${ctx.home.devicePath} is already encrypted`);
    await encryptDevice(ctx.home, await readPassphrase(ctx, PROMPT));
    ctx.io.out("Finished an earlier `wim signer encrypt` that was interrupted: every prekey secret is encrypted now.");
    return 0;
  }
  const passphrase = await readPassphrase(ctx, "New passphrase for this device's keys: ");
  if (passphrase.length < MIN_PASSPHRASE) throw new SetupError(`use a passphrase of at least ${MIN_PASSPHRASE} characters`);
  if (ctx.flags.get("passphrase-stdin") !== true && (await readPassphrase(ctx, "Again: ")) !== passphrase) throw new SetupError("the two passphrases differ; nothing was changed");
  await encryptDevice(ctx.home, passphrase, ctx.kdfN === undefined ? undefined : { N: ctx.kdfN, r: 8, p: 1 });
  ctx.io.out(`Encrypted ${ctx.home.devicePath}. Sessions now need the signer: run \`wim signer start\`.`);
  ctx.io.out("Without the passphrase this device's keys are gone: it would have to join its meshes again as a new device.");
  ctx.io.out("Restart running sessions so they use the signer. `wim signer decrypt` undoes this.");
  return 0;
}

async function decrypt(ctx: AgentCtx): Promise<number> {
  await sealedFile(ctx);
  const passphrase = await readPassphrase(ctx, PROMPT);
  const drop = async (n: number): Promise<boolean> =>
    (await ctx.io.prompt(`${unopened(n)} so a message still on its way that needs such a secret can never be read. Type yes to decrypt all the same: `)).trim() === "yes";
  await decryptDevice(ctx.home, passphrase, { drop, now: ctx.io.now() });
  ctx.io.out(`Decrypted ${ctx.home.devicePath}: the keys are in the clear again, and sessions read them without a signer.`);
  return 0;
}

/** `wim signer autostart enable | disable | status`: the login item that starts the signer at each log in. */
async function autostart(ctx: AgentCtx): Promise<number> {
  const what = ctx.args[1];
  const p = programs(ctx);
  const o: AutostartOptions = { platform: p.platform, homedir: ctx.io.homedir, env: ctx.env, root: ctx.home.root, programs: p, fsEnv: { platform: ctx.io.platform, pid: ctx.io.pid } };
  if (what === "enable") return autostartEnable(ctx, o);
  if (what === "disable") {
    const removed = await disableAutostart(o);
    await keyringClear(o.platform, o.programs.run, o.programs.trust, keyringAccount(o.root));
    ctx.io.out(removed ? "Removed the login item, and any passphrase it kept in the keyring. A signer running now keeps running until `wim signer stop`." : "No login item starts the signer here.");
    return 0;
  }
  if (what !== "status") throw new SetupError("usage: wim signer autostart enable [--keyring] | wim signer autostart disable | wim signer autostart status");
  const found = await autostartStatus(o);
  if (found === undefined) {
    ctx.io.out("autostart: off. `wim signer autostart enable` starts the signer at each log in.");
    return 3;
  }
  if (found.stale) {
    // An older wim's login item (`wim agent start`), or one for a wim that has moved: rewritten
    // for this one, with the same passphrase source. A stored keyring passphrase stays as it is.
    await ctx.home.usable(true);
    await enableAutostart(o, found.source);
    ctx.io.out(`autostart: rewrote ${found.where}, which ran an older command line, to run \`wim signer start\` from this wim.`);
  }
  ctx.io.out(`autostart: on (${found.source === "keyring" ? "the passphrase comes from the keyring" : "it asks for the passphrase in a dialog"}): ${found.where}`);
  ctx.io.out(`log: ${found.log}`);
  return 0;
}

/**
 * Installs the login item. By default it asks for the passphrase in a native dialog at each log
 * in: the person types it into a process the login session started, not an agent's descendant.
 * With --keyring the passphrase is stored now, typed at this terminal, after the warning for the
 * platform's keyring; libsecret's needs a typed "yes".
 */
async function autostartEnable(ctx: AgentCtx, o: AutostartOptions): Promise<number> {
  // The person's alone, as SKILL.md and SECURITY-MODEL 7.2 say: a login item an agent installs
  // would start a signer at every log in that the person never chose to run.
  const keyring = ctx.flags.get("keyring") === true;
  requirePerson(ctx.env, ctx.io, keyring ? "wim signer autostart enable --keyring" : "wim signer autostart enable");
  const file = await sealedFile(ctx);
  // Without --keyring, a passphrase an earlier `enable --keyring` stored is removed: the login
  // item no longer reads it, and kept there it would stay readable (by any process, in libsecret).
  if (keyring) await storeInKeyring(ctx, o, file);
  else await keyringClear(o.platform, o.programs.run, o.programs.trust, keyringAccount(o.root));
  const item = await enableAutostart(o, keyring ? "keyring" : "ask-gui");
  ctx.io.out(`Installed a login item: ${item.where}`);
  ctx.io.out(
    keyring
      ? "At each log in it starts the signer with the passphrase from the keyring."
      : "At each log in it starts the signer, which asks for the passphrase in a dialog of its own: typed there, it never passes through a terminal or an agent. Any passphrase kept in the keyring for it before is removed.",
  );
  ctx.io.out(`What it prints, errors included, is appended to ${item.log}.`);
  ctx.io.out("It does not start a signer now (`wim signer start` does). `wim signer autostart disable` removes it.");
  return 0;
}

async function storeInKeyring(ctx: AgentCtx, o: AutostartOptions, file: SealedKeyFile): Promise<void> {
  const kind = keyringKind(o.platform);
  if (kind === undefined) throw new SetupError(NO_KEYRING);
  // An agent's variables and a terminal that is not one were refused already (autostartEnable's requirePerson).
  if (ctx.io.promptSecret === undefined) throw new SetupError(`the passphrase goes into the keyring only from your own terminal: ${personOnly("this program cannot ask for a passphrase without showing it", "wim signer autostart enable --keyring")}`);
  for (const line of KEYRING_WARNING[kind]) ctx.io.out(line);
  if (kind === "libsecret" && (await ctx.io.prompt("Type yes to store it anyway: ")).trim() !== "yes") throw new SetupError("nothing was stored or installed");
  const passphrase = await ctx.io.promptSecret!(PROMPT);
  if (!(await opensFile(file)(passphrase))) throw new SetupError("that passphrase does not open this device's keys; nothing was stored or installed");
  await keyringStore(o.platform, o.programs.run, o.programs.trust, keyringAccount(o.root), passphrase);
  ctx.io.out("Stored the passphrase in the keyring.");
}
