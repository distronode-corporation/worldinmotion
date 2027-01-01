// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// The `wim` command line. Every person-facing decision lives here: confirming a joiner's SAS,
// trusting devices, approving held messages, and the one-send `--allow-secret` override. Each one
// is taken only from a person at an interactive terminal with no agent's variables (canConfirm).

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { runGateway } from "./run-a2a.ts";
import { loadConfig as loadGatewayConfig } from "@worldinmotion/a2a";
import { loadConfig as loadBotConfig, runBot } from "@worldinmotion/bot";
import { checkEnvName, checkTestUrl, DEFAULT_LISTEN, parseListen, parseSeverity, readSecret, readTls, requireTlsBeyondLoopback, sendTestPair, startAlerts, type AlertsConfig } from "@worldinmotion/alerts";
import { abortableSleep, nightWatch, NIGHT_WATCH_USAGE, realServiceSystem, watchDir, type LocalSession, type RunProgram, type ServiceSystem } from "@worldinmotion/nightwatch";
import { loadConfig as loadCiConfig, runCi } from "@worldinmotion/ci";
import { b64u, deviceIdFromSignPub, isName, isRecoveryName, isRoom, isUlid, parseJson, sanitizeForDisplay, sessionAddressSchema, ulid, type Poll, type Roster } from "@worldinmotion/protocol";
import { promises as fs } from "node:fs";
import { basename, join as pathJoin, resolve as pathResolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import { admitPending, createMesh, decideJoin, deleteMesh, forgetMesh, issueInvite, joinMesh, promoteDevice, recoverMesh, RecoveryUnclear, revokeDevice, rotateRecovery, type JoinPrompt } from "./admin.ts";
import { Invites, PendingJoins, sameCode } from "./joins.ts";
import { alertsIO, botIO, ciIO } from "./adapters.ts";
import { ciTrustLines, relayTrustLines } from "./ciwarn.ts";
import { accepted, armRefusedWhy, ClientError, heldSendLine, MeshSession, pauseFrom, prekeyNote, refusedForGood, type HeldBreaker, type Inbound, type PeerRow, type SendRow, type SessionOptions, type Standby, type WatchEnd } from "./client.ts";
import { fsOps, LockTimeout, readJson, readText, takeUnder, tryRemove, tryTake, whileBusy, writeAtomic, type FsEnv } from "./fsx.ts";
import { deviceDirs, Home, SetupError, NotReadyYet, type Device } from "./home.ts";
import { heldText } from "./held.ts";
import { History, NOT_FOR_AGENTS, renderForPerson, withoutText } from "./history.ts";
import { decider, decisionCode, decisionFor, decisionsFor, idChunks, MAX_DECISION_IDS, requestCiChange, requestDecision, requestPinning, type CiChangeRequest, type DecideRequest, type SignedRules, type Decision } from "./decisions.ts";
import { runEvents, runSetupEvents } from "./events.ts";
import { WimMcp, type Retried } from "./mcp.ts";
import { HOOK_AGENTS, hookAnswer, readInput } from "./hook.ts";
import type { Ancestor, SignerChecks } from "./ancestry.ts";
import { addersOf, heldFeedLimits, joinApproval, MeshFiles, RosterBook, setDevicePolicy, trustLevel, type MeshConfig, type Policy } from "./mesh.ts";
import { loadNotifier, quiet, type Notifier } from "./notify.ts";
import { ASSIGNMENT_WHERE, decideHeld, expireOffline, listAllHeld, needsItsSession, resumeEverywhere, unsignedMarks } from "./offline.ts";
import { expiredFeedLines, expiryText, policyNow, sessionOf } from "./feeds.ts";
import { approvableIds, ciText, countText, groupHeld, pinText, setKey, setOf, setTitle, spanText, type HeldSet } from "./heldsets.ts";
import { pauseEnd, pauseRule } from "./breaker.ts";
import { listAllPauses, PausedBy } from "./pauses.ts";
import { homeChoice, type Platform } from "./platform.ts";
import { asksFirst, isStalePeer, peerLine, policyLevel } from "./render.ts";
import { checkingIn, standbyNote } from "./standby.ts";
import { deviceForgotLines, deviceToForget, ForgottenList, isForgotten, sessionForgotLines, sessionToForget } from "./forgotten.ts";
import { PING, pingReport, PROBE, probeReport, probeTargets } from "./ping.ts";
import { foreignHolders, listSessions, recentTakeovers, SessionFiles, SessionKeys, type SessionState } from "./session.ts";
import { Spool, type SpoolItem } from "./spool.ts";
import { LIMITS } from "@worldinmotion/protocol";
import { BOARD_USAGE, boardCommand, readBoardSettings, sharesWork } from "./board.ts";
import { agentEnv, canConfirm, cannotConfirm, canShowSecret, confirmTyped, fetchHeldCode, holdForShow, notAPerson, personOnly, requirePerson, showPaths, SHOW_WINDOW_MINUTES, type ShowKind } from "./secretout.ts";
import { checkDialable, Link, UNKNOWN_MESH, WireError, wsDialer, type Dialer } from "./wire.ts";
import { describeInfo, fetchRelayInfo } from "./relayinfo.ts";
import { resolveInvite } from "./shortcode.ts";
import { agentCommand, SIGNER_USAGE, wimCommand } from "./agentcli.ts";
import type { Programs, Run } from "./autostart.ts";
import { sessionName } from "./approvals.ts";
import { APPROVALS_USAGE, approvalsCommand } from "./approvalscli.ts";
import { arrivalsFor } from "./checkins.ts";
import { CI_ACTIONS, ciCommand, type SignerRef } from "./cicli.ts";
import { agentRoute, signerRenamed, WORKER_USAGE, workerCommand } from "./workercli.ts";
import { CODEX_USAGE, codexCommand, codexName } from "./codexcli.ts";
import type { DoctorDeps } from "@worldinmotion/agent";
import { RECOVERY_TITLE, runSetup, STORED_PROMPT, type ToolRun } from "./setup.ts";
import { ACP_AGENTS, acpAgent, findLaunch, onPath, setupAgents, whichPath } from "./agentsetup.ts";
import { serviceWim } from "./servicewim.ts";
import { serviceLaunch } from "./workerservice.ts";
import { delay, runHosted, startAcpAgent, type AgentProcess } from "./run.ts";
import { npxSetup, type Relaunch } from "./npxsetup.ts";
import { allRules, loadCiRules, pinRule, readCiRulesFile, signedBase, updateCiRules, writeSignedChange, type CiPins, type CiRule } from "./cirules.ts";
import { bakedDsn, CRASH_REPORTS_FILE, CrashReporter, forcedOff, readConsent } from "./crash.ts";
import { droppedCount, droppedLine, droppedPath, LEGACY_BOXES_FILE, legacyBoxesLine, refusesLegacy, setLegacyBoxes } from "./legacyboxes.ts";
import { EXPIRED_COUNT_FILE, expiredCounts, expiredStatusLine } from "./expired.ts";
import { selfTest } from "./selftest.ts";

export const VERSION = "3.0.0";

/** Everything the CLI touches outside itself, so tests can run every command in-process. */
export type CliIO = {
  out: (line: string) => void;
  /**
   * Writes one line to stdout and resolves once stdout took it: false when it could not (the
   * reader went away, as `| head` does, or stdout is closed). `out` where this is not given.
   */
  print?: (line: string) => Promise<boolean>;
  /** Why stdout first refused a line of `print`, if it did. */
  outputError?: () => Error | undefined;
  err: (line: string) => void;
  /** Asks the person a question and returns the answer line. */
  prompt: (question: string) => Promise<string>;
  /** Aborted when the person stops a long-running command (Ctrl-C). */
  signal: AbortSignal;
  cwd: string;
  homedir: string;
  hostname: string;
  platform: Platform;
  uid: number | undefined;
  pid: number;
  now: () => number;
  dialer?: Dialer;
  stdin: Readable;
  stdout: Writable;
  /** Whether stdout is an interactive terminal (recovery codes are shown only there). */
  isTTY: boolean;
  /** Whether stdin is one too: a confirmation is taken only from a person typing (canConfirm). */
  inputIsTTY: boolean;
  /** How long `wim send` waits for a running `wim watch` to take a handed-over send (15 s). */
  handoverMs?: number;
  /** How long a command waits to be connected to the relay (15 s). */
  connectMs?: number;
  /** Asks for a passphrase without echoing it (an interactive terminal only). */
  promptSecret?: (question: string) => Promise<string>;
  /** Starts `wim signer serve` detached, hands it the passphrase, and returns its first line. */
  startAgent?: (passphrase: string) => Promise<string>;
  /** Starts `wim approvals serve` for `mesh` detached, its errors appended to `log`, and returns its first line. */
  startApprovals?: (mesh: string, log: string) => Promise<string>;
  /** scrypt cost for `wim signer encrypt` (tests pass a small one; default 2^17). */
  agentKdfN?: number;
  /**
   * Ids in one signer decision at the command line (tests pass a small one, so a decision in parts
   * needs a few held files rather than a thousand; default MAX_DECISION_IDS, the most the signer takes).
   */
  decisionIds?: number;
  /** Runs another program (the login item and passphrase prompts of `wim signer`), and wim's own command line. */
  programs?: Programs;
  /** Runs `claude` and `code` for `wim setup` (setup.ts `execRunner`); without it, neither is found. */
  tools?: ToolRun;
  /** Runs `wim setup` again from the copy it installed, in this terminal (npxsetup.ts). */
  relaunch?: Relaunch;
  /** The command line that runs this wim, written into `wim agent init`'s config (default: this process's). */
  wim?: () => string[];
  /** Replaces `wim agent doctor`'s view of this machine (tests). */
  workerDoctor?: Partial<DoctorDeps>;
  /** Where `wim agent init --kit` looks for the deployment kit (tests). */
  workerKit?: readonly string[];
  /** Replaces the service manager and files `wim night-watch service` uses (tests). */
  nightWatchService?: ServiceSystem;
  /** Replaces the service manager and files `wim agent install|uninstall|doctor --cli` use (tests). */
  workerService?: ServiceSystem;
  /** HTTP for `wim ci`, `wim a2a` and crash reports. */
  fetch: typeof fetch;
  /**
   * Hands `listener` every rejection no code was waiting for (processIo's `unhandledRejection`),
   * which a crash report may then send.
   */
  onUnexpected?: (listener: (reason: unknown) => void) => void;
  /** True once the process that started this one is gone (`wim mcp` then ends its session). */
  parentGone: () => boolean;
  /** The processes above this one, nearest first, at most `levels` (`wim mcp` and `wim hook`); undefined: not read. */
  ancestry?: (levels: number) => Promise<Ancestor[]>;
  /** Whether the agent above this process was started for one print-mode run (`wim mcp`); undefined: not read. */
  oneShotAbove?: () => Promise<boolean>;
  /** What the signer checks about the processes above it before it asks the person (`wim signer`). */
  signerChecks?: SignerChecks;
  /** How often `wim mcp` checks its parent (default 5 s) and how long a clean end may take (3 s). */
  parentPollMs?: number;
  /** How often `wim mcp` asks again while the device is not ready yet (default 5 s). */
  retryMs?: number;
  closeMs?: number;
  /** Starts the agent a hosted session runs (`wim run`; run.ts startAcpAgent). */
  spawnAcp?: (file: string, args: readonly string[], o: { env: Record<string, string | undefined>; cwd: string; platform: Platform }) => AgentProcess;
  /** The timer `wim run` waits with (run.ts delay). */
  delay?: (ms: number) => Promise<void>;
  /** The Codex app-server control socket `wim codex` uses, instead of the one under `$CODEX_HOME` (tests). */
  codexSocket?: string;
  /** Checks the state directory instead of Windows PowerShell (a test that plays Windows on another system). */
  secureWindowsState?: NonNullable<FsEnv["secureWindowsState"]>;
  /** Runs the programs `wim codex desktop-wake` uses, instead of the real ones (tests: no app is started). */
  codexRun?: Run;
};

type Args = { positional: string[]; flags: Map<string, string | true> };

const BOOLEAN_FLAGS = new Set(["auto", "full", "allow-secret", "no-recovery", "relayed", "help", "version", "all", "json", "foreground", "passphrase-stdin", "ask-gui", "keyring", "allow-agent-passphrase", "peek", "mark-read", "hold", "unprotected", "take", "person", "once", "worker", "any", "wait-idle", "dry-run", "launchd", "systemd", "probe", "watch"]);
/** Value flags whose value may be left out, as the last word or before another flag: `wim recovery show --wait`. */
const OPTIONAL_VALUE_FLAGS = new Set(["wait"]);
const VALUE_FLAGS = new Set(["as", "thread", "from", "budget", "exp", "key-env", "limit", "mesh", "name", "peer", "relay", "revoke", "session", "timeout", "tls", "wait", "ref", "tag", "workflow", "event", "environment", "recipient", "to", "text", "via", "device", "mode", "allow", "profiles", "room", "auth", "wake-file", "peer-user", "privileged-config", "sudoers", "config", "kit", "service", "prompt", "kind", "listen", "min-severity", "token-env", "tls-cert", "tls-key", "url", "sentry-secret-env", "attempts", "summary", "alerts", "wim", "until", "for", "cli", "senders", "accept-derived-from", "cwd", "codex", "codex-home", "language"]);

/** Flags every command takes. */
const COMMON_FLAGS = ["mesh", "help"];

/** The flags each command takes (USAGE lists them); any other flag is refused. */
const COMMAND_FLAGS: Record<string, readonly string[]> = {
  setup: ["name", "relay", "key-env"],
  init: ["name", "relay", "key-env", "tls", "no-recovery"],
  mesh: ["relay", "key-env", "tls", "no-recovery"],
  invite: ["exp", "auto", "full"],
  join: ["name"],
  devices: ["relayed", "all"],
  peers: ["all", "as", "take", "device", "probe", "timeout", "json"],
  board: ["watch", "json", "language"],
  send: ["allow-secret", "as", "take", "wait", "wait-idle", "timeout"],
  "wait-idle": ["any", "json", "timeout", "as", "take"],
  ping: ["all", "timeout"],
  watch: ["as", "take"],
  inbox: ["peek", "mark-read", "as", "take"],
  events: ["json", "as", "take"],
  approvals: [],
  history: ["session", "peer", "limit"],
  held: ["from", "all", "device", "yes"],
  bot: ["as", "take"],
  ci: ["as", "take", "ref", "tag", "workflow", "event", "environment", "hold", "unprotected", "recipient", "to", "text", "via"],
  a2a: ["as", "take"],
  alerts: ["as", "take", "to", "listen", "min-severity", "token-env", "tls-cert", "tls-key", "url", "sentry-secret-env"],
  "night-watch": ["dry-run", "attempts", "summary", "once", "json", "alerts", "launchd", "systemd", "session", "wim", "until", "for"],
  recover: ["relay", "tls", "revoke", "name"],
  recovery: ["wait"],
  signer: ["foreground", "passphrase-stdin", "ask-gui", "keyring", "allow-agent-passphrase"],
  // The worker, and the signer's words under their old name for one release (agentRoute).
  agent: ["foreground", "passphrase-stdin", "ask-gui", "keyring", "allow-agent-passphrase", "as", "take", "mode", "allow", "profiles", "room", "auth", "wake-file", "peer-user", "privileged-config", "sudoers", "once", "config", "worker", "kit", "service", "cli", "senders", "accept-derived-from", "cwd", "dry-run", "wim"],
  run: ["prompt"],
  codex: ["as", "once", "launchd", "systemd", "codex", "thread", "mode", "cwd", "codex-home"],
  mcp: ["kind"],
  "crash-reports": [],
  "legacy-boxes": [],
  test: ["json", "full", "relay", "key-env", "person", "budget"],
};

/**
 * `--name value`, `--name=value` and boolean `--flag` (`-h` is `--help`); everything else is
 * positional. A flag this CLI does not know takes no value, so it never swallows the next word;
 * `main` then refuses it.
 */
export function parseArgs(argv: readonly string[]): Args {
  const positional: string[] = [];
  const flags = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (a === "-h") {
      flags.set("help", true);
      continue;
    }
    if (!a.startsWith("--")) {
      positional.push(a);
      continue;
    }
    const eq = a.indexOf("=");
    const name = a.slice(2, eq === -1 ? undefined : eq);
    // The last one would win, past a rule that allows a command by its first words (docs/peers.md, answering with no panel open).
    if ((name === "as" || name === "mesh") && flags.has(name)) throw new SetupError(`--${name} is given twice`);
    if (eq !== -1 && BOOLEAN_FLAGS.has(name)) throw new SetupError(`--${name} takes no value`);
    if (eq !== -1) flags.set(name, a.slice(eq + 1));
    else if (!VALUE_FLAGS.has(name)) flags.set(name, true);
    // A missing value is never taken from the flag after it (`--summary --dry-run` is not a summary),
    // nor from -h or the -- terminator: such a value is given as --name=value.
    else if (i + 1 < argv.length && !boundary(argv[i + 1]!, OPTIONAL_VALUE_FLAGS.has(name))) flags.set(name, argv[++i]!);
    else if (OPTIONAL_VALUE_FLAGS.has(name)) flags.set(name, true);
    else throw new SetupError(`--${name} needs a value${i + 1 < argv.length ? ` (to give one that starts with -, write --${name}=<value>)` : ""}`);
  }
  return { positional, flags };
}

/**
 * Whether the argument after a value flag ends it rather than being its value: -h, the --
 * terminator, a flag this CLI knows (`--name` or `--name=value`), or, after a flag whose value is
 * optional, anything that starts with --.
 */
function boundary(a: string, optional: boolean): boolean {
  if (a === "-h" || a === "--") return true;
  if (!a.startsWith("--")) return false;
  const name = a.slice(2).split("=")[0]!;
  return optional || BOOLEAN_FLAGS.has(name) || VALUE_FLAGS.has(name);
}

/** The first flag `command` does not take, as an error line with the closest one it does take. */
function unknownFlag(command: string | undefined, flags: ReadonlyMap<string, string | true>): string | undefined {
  const allowed = [...COMMON_FLAGS, ...(command === undefined ? [] : (COMMAND_FLAGS[command] ?? []))];
  const bad = [...flags.keys()].find((f) => !allowed.includes(f));
  if (bad === undefined) return undefined;
  const near = allowed.filter((f) => distance(f, bad) <= 2).sort((x, y) => distance(x, bad) - distance(y, bad))[0];
  const where = command === undefined ? "" : ` for wim ${command}`;
  return `unknown flag --${sanitizeForDisplay(bad)}${where}${near === undefined ? "" : ` (did you mean --${near}?)`}`;
}

const flag = (a: Args, name: string): string | undefined => {
  const v = a.flags.get(name);
  return typeof v === "string" ? v : undefined;
};

/** A name in the protocol's alphabet made from free text (a host name, a directory name). */
export function toName(text: string, fallback: string): string {
  const name = text
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, 32)
    .replace(/-+$/, "");
  return isName(name) ? name : fallback;
}

/** `30m`, `1h`, `2d` or plain milliseconds. */
export function parseDuration(text: string): number {
  const m = /^(\d+)(ms|s|m|h|d)?$/.exec(text.trim());
  if (m === null) throw new SetupError(`not a duration: ${text} (use 30m, 1h, 2d)`);
  const unit = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] ?? "ms"]!;
  return Number(m[1]) * unit;
}

export const USAGE = `wim ${VERSION}: end-to-end encrypted messages between AI agent sessions

  wim setup [<invite code>] [--name <device>] [--relay <url>] [--key-env NAME]
  wim init [--name <device>] [--relay <url> [--key-env NAME] [--tls <pin>] [--no-recovery]]
  wim mesh create --relay <url> [--key-env NAME] [--tls <pin>] [--no-recovery] | wim mesh delete
  wim invite [--exp 1h] [--auto] [--full] | wim invite show
  wim join <code> [--name <device>]
  wim devices [list | trust <name>|--all [--relayed] | untrust <name>|--all | revoke <name> | promote <name>]
  wim devices pending | wim devices admit <name> <code>
  wim peers [--all] [--probe [--timeout 5s] [--json]] | wim peers forget <name@device> | wim peers forget --device <name> | wim peers unforget <name@device | device>
  ${BOARD_USAGE}
  wim send <to> <text...> [--allow-secret] [--as <name> [--take]] [--wait <30s> | --wait-idle [--timeout 12h]]
  wim wait-idle <address,...> [--any] [--timeout 12h] [--json] [--as <name> [--take]]
  wim ping <address,...> | --all [--timeout 5s]
  wim watch [--as <name> [--take]]
  wim inbox [--peek | --mark-read] [--as <name> [--take]]
  wim events --json [--as <name> [--take]]
  wim held [list | approve <id> | refuse <id> | resume <peer>]
  wim held approve|refuse --from <session@device | device> | --all
  wim held clear --all | --device <device id | name>
  ${APPROVALS_USAGE}
  wim history [--session <name>] [--peer <address>] [--limit N]
  wim mcp [--kind <agent>]
  wim hook gemini|antigravity|codex|cursor|copilot [start]
  wim run ${ACP_AGENTS.map((a) => a.name).join("|")} [--prompt <text>]
  ${CODEX_USAGE}
  wim bot <config.json> | wim ci <config.json> | wim a2a <config.json>
  wim ci allow github <owner/repo> (--ref <branch or full ref> | --tag <tag>) --workflow <file.yml> [--event <name,...>] [--environment <name>] [--hold]
  wim ci allow gitlab <group/project> (--ref <branch or full ref> | --tag <tag>) [--unprotected] [--environment <name>] [--hold]
  wim ci allow ... --tag 'v*' | --ref 'release/*': a pattern, one * at the end, quoted
  wim ci list | wim ci remove <n> | wim ci approve <n> (with the signer: approve again a rule it has not approved)
  wim ci notify --to <session> --text <text> [--recipient <wimci1_...>] [--via github|gitlab]
  wim alerts serve --to <session@device | #room> [--listen ${DEFAULT_LISTEN}] [--min-severity info|warning|error|critical] [--token-env WIM_ALERTS_TOKEN] [--sentry-secret-env NAME] [--tls-cert <pem> --tls-key <pem>] [--as <name>]
  wim alerts test [--url http://${DEFAULT_LISTEN}] [--token-env WIM_ALERTS_TOKEN]
  ${NIGHT_WATCH_USAGE}
  wim recover <code> --relay <url> [--tls <pin>] [--revoke <name,...>]
  wim recovery show [--wait] | wim recovery rotate
  wim status | wim doctor
  wim notify-test
  wim crash-reports [status | on | off]
  wim legacy-boxes [status | refuse | accept]
  wim test [--full] [--relay <url> [--key-env NAME]] [--person] [--budget <seconds>] [--json]
  ${SIGNER_USAGE}
  ${WORKER_USAGE}

Common: --mesh <id> (or WIM_MESH) when this device is in more than one mesh.`;

export const SHORT_USAGE = `wim ${VERSION}: end-to-end encrypted messages between AI agent sessions

Commands: setup, init, mesh create, mesh delete, invite, join, devices, peers, board, send, wait-idle, ping, watch, held, approvals,
history, mcp, hook, run, codex, bot, ci, alerts, night-watch, a2a, recover, recovery show, recovery rotate, status, doctor, notify-test,
crash-reports, legacy-boxes, test, signer, agent.
Run \`wim help\` for all of them, or \`wim help <command>\` for one.`;

/** The usage lines for one command, or undefined when there is no such command. */
export function commandUsage(command: string): string | undefined {
  if (!/^[a-z][a-z0-9-]*$/.test(command)) return undefined;
  // A usage line names the command at its start or after "| " (an alternative form). Plain string
  // tests, so the command is never compiled into a regular expression.
  const needle = `wim ${command}`;
  const names = (form: string) => form === needle || form.startsWith(`${needle} `);
  const lines = USAGE.split("\n").filter((l) => l.trim().split("| ").some(names));
  return lines.length === 0 ? undefined : lines.map((l) => l.trim()).join("\n");
}

/** How long `wim board` waits for the relay before it shows this computer alone. */
const BOARD_CONNECT_MS = 5000;

/** Shared context for the commands. */
class Ctx {
  readonly home: Home;
  readonly env: Record<string, string | undefined>;
  readonly io: CliIO;
  readonly args: Args;
  readonly fsEnv: FsEnv;
  /** Why this state directory, and the config directory whose default and profiles hold devices. */
  readonly homeWhy: string;
  readonly homeBase: string;

  constructor(env: Record<string, string | undefined>, io: CliIO, args: Args) {
    this.env = env;
    this.io = io;
    this.args = args;
    this.fsEnv = { platform: io.platform, pid: io.pid, ...(io.secureWindowsState === undefined ? {} : { secureWindowsState: io.secureWindowsState }) };
    const choice = homeChoice(env, io.platform, io.homedir);
    this.homeWhy = choice.why;
    this.homeBase = choice.base;
    this.home = new Home(choice.root, { ...this.fsEnv, uid: io.uid, requireSigner: env["WIM_REQUIRE_SIGNER"] === "1" });
  }

  get dialer(): Dialer {
    return this.io.dialer ?? wsDialer;
  }

  /** The device and a mesh: `meshId` when given, else the one `--mesh`, `WIM_MESH` or the only mesh names. */
  async mesh(meshId?: string): Promise<{ device: Device; files: MeshFiles }> {
    const device = await this.home.requireDevice();
    let id: string;
    try {
      id = meshId ?? (await this.pickMesh());
    } catch (error) {
      // No mesh to use the device in: let go of its signer connection, which `wim mcp` would
      // otherwise open again on every retry.
      device.keyring.close();
      throw error;
    }
    return { device, files: new MeshFiles(this.home.meshDir(id), this.fsEnv) };
  }

  /** The mesh `--mesh` or `WIM_MESH` names, or the only one. */
  pickMesh(): Promise<string> {
    return this.home.pickMesh(flag(this.args, "mesh") ?? this.env["WIM_MESH"]);
  }

  async notifier(): Promise<Notifier | undefined> {
    await this.home.usable();
    const n = await loadNotifier(this.home.root, this.io.now);
    return n === undefined ? undefined : quiet(n, this.io.err);
  }

  /** `verbose` sends every log line to stderr (for `wim mcp`, whose stderr is the host's MCP log). */
  async sessionOptions(name: string, kind: string, verbose = false, meshId?: string): Promise<Omit<SessionOptions, "sessionKey">> {
    const { device, files } = await this.mesh(meshId);
    const notifier = await this.notifier();
    return {
      device,
      mesh: files,
      name,
      kind,
      dialer: this.dialer,
      // A session of the person's own terminal, UI or bridge feeds no agent of this device: what it
      // shows is theirs to act on, and a bridge passes on what they configured it to.
      // Run under an agent's variables it does, and `wim mcp` says for itself what its agent does.
      ...(agentEnv(this.env) === undefined ? { asks: () => true } : {}),
      env: this.fsEnv,
      now: this.io.now,
      log: (line) => (verbose || this.env["WIM_DEBUG"] === "1" ? this.io.err(line) : undefined),
      debug: this.env["WIM_DEBUG"] === "1",
      cwd: this.io.cwd,
      ...(notifier === undefined ? {} : { notifier }),
      legacyBoxesPath: pathJoin(this.home.root, LEGACY_BOXES_FILE),
      expiredCountPath: pathJoin(this.home.root, EXPIRED_COUNT_FILE),
      sharesWork: () => sharesWork(files, true),
      // A claim of an offline session's name is only ever asked for (design.md, taking a session back).
      ...(this.args.flags.get("take") === true || (this.env["WIM_TAKE"] === "1" && this.env["WIM_NAME"] === name) ? { take: true } : {}),
    };
  }

  /**
   * A session for one command. CLI sessions keep their queue under `cli:<name>`, so the next
   * command with that name (or one taking over an earlier one's name) reads what arrived. Only
   * `wim watch` publishes a card and takes handed-over sends. With `own`, a name another live
   * command holds is refused (NameBusy): what waits there is in that session, not in a throwaway one
   * or a `<name>-2`. With `sends`, the command goes on in a session that is kept (beside), as peers
   * may answer to its address.
   */
  async session(name: string, opts: { keyed?: boolean; own?: boolean; sends?: boolean; card?: boolean; handover?: boolean; mesh?: string; agent?: boolean; poll?: Poll; turnEnded?: boolean; polled?: (() => void) | undefined; connectMs?: number } = {}): Promise<MeshSession> {
    name = sessionName(name, "cli");
    const base = await this.sessionOptions(name, "cli", false, opts.mesh);
    // `agent`: an agent reads this session (the Codex panel's), so it is not the person's own.
    if (opts.agent === true) delete base.asks;
    if (opts.card !== true) delete base.cwd;
    base.ownName = true;
    // A session of its own, ended when the command is done: never one that it took over, with its mail.
    if (opts.keyed === false) delete base.take;
    const keys = new SessionKeys(base.mesh, this.fsEnv, this.io.now);
    const asked = opts.keyed === false ? "free" : await this.askAgain(base, name, opts.own === true);
    if (asked instanceof MeshSession) return this.saysFatal(asked);
    const heard = heardFrom(base.log!);
    const o: SessionOptions = { ...base, ...(opts.handover === true ? { handover: true } : {}), log: heard.log };
    const poll = opts.poll === undefined ? {} : { poll: opts.poll, turnEnded: opts.turnEnded === true, ...(opts.polled === undefined ? {} : { polled: opts.polled }) };
    const kept =
      opts.keyed === false || asked === "busy"
        ? undefined
        : await whenFree(base.mesh, name, this.fsEnv, async () => {
            await adoptByName(base.mesh, name, this.fsEnv, this.io.now);
            return MeshSession.open({ ...o, ...poll, sessionKey: `cli:${name}`, keyOnly: true });
          });
    if (kept === undefined && opts.own === true) throw new NameBusy(name);
    // While another live command holds this name (a `wim watch`), a command that only looks takes a
    // throwaway session instead of a `cli-N` that would linger: it ends for good when done. It is
    // not the one that checks in: `polled` is not called then. `--take` is refused here, or takes
    // the name's own session when that is free by now, which is no throwaway one.
    const s = kept ?? (opts.sends !== true ? await MeshSession.open(o) : ((o.take === true ? await MeshSession.claim(o) : undefined) ?? (await this.beside(o, name))));
    if (kept === undefined && opts.keyed !== false && opts.sends !== true && s.isNew) this.ephemeral.add(s);
    return orStop(s, async () => {
      await this.connect(s, heard, opts.connectMs);
      if (opts.keyed !== false) await checkName(s, kept !== undefined, base.mesh, name, opts.own === true, keys, this.fsEnv);
      return this.saysFatal(s);
    }, opts.keyed === false);
  }

  /** Says a refusal for good later, while a long command runs. */
  private saysFatal(s: MeshSession): MeshSession {
    return s.on("fatal", (reason: string) => this.io.err(`wim: ${reason}`));
  }

  /**
   * A session to send from while `name` is in use here. A peer may answer to its address at any
   * time, also just as the command ends, so it is never ended: it stays offline under its own name,
   * and the next such send uses it again. Nothing in it is read or marked by that. There is one key
   * for each that is in use at once, and the first free one is taken: no send waits for another
   * (a `wim send --wait` can last an hour), and no more stay than ever ran at once. It asks for
   * the first free `<name>-N` itself, never for `name`, which it would get while the relay does not
   * know the holder; short enough that the relay can number that one again without cutting it, and
   * never the start of `name`, so that cannot make `name` of it either.
   */
  private async beside({ take: _, ...o }: SessionOptions, name: string): Promise<MeshSession> {
    const keys = new SessionKeys(o.mesh, this.fsEnv, this.io.now);
    const first = async (): Promise<MeshSession> => {
      for (let n = 1; ; n++) {
        const sessionKey = sendKey(name, n);
        const known = await keys.lookup(sessionKey);
        const saved = known === undefined ? undefined : (await new SessionFiles(o.mesh, known.sid, this.fsEnv).toOpen())?.state;
        if (saved === undefined || saved.ended === true) {
          let own: string;
          let i = n;
          do own = `${name.slice(0, 28 - `${++i}`.length)}-${i}`;
          while (name.startsWith(own) || (await savedAs(o.mesh, own, this.fsEnv)) !== undefined);
          return MeshSession.open({ ...o, name: own, sessionKey });
        }
        const s = await MeshSession.reopen({ ...o, sessionKey }, known!.sid);
        if (s !== undefined) return s;
      }
    };
    // A lock of its own: a command that hangs as it opens `name` stops no send. Never done without it,
    // or two would make a session for one key. It is held for a few file calls only.
    const lock = o.mesh.sendLock(name);
    return takeUnder(lock, first, unopen, this.fsEnv, CHECK_WAIT_MS).catch((error: unknown) => {
      if (error instanceof LockTimeout && error.path === lock) throw new SetupError(`nothing was sent: another wim command on this device is getting a session to send from as ${name}, and has not finished in ${CHECK_WAIT_MS / 1000} seconds. Try again, or use --as <name>`);
      throw error;
    });
  }

  /** Where answers to a command that did not run as `name` go, said once it is over. */
  async sayWhere(s: MeshSession, name: string): Promise<void> {
    const as = s.address.slice(0, s.address.indexOf("@"));
    if (as === sessionName(name, "cli")) return;
    // The command is done and said how: a count that cannot be had changes nothing of that.
    const waiting = await waitingHere(s.spool);
    this.io.err(`wim: this ran as ${s.address}, as ${name} is in use. Answers to it are kept there, not under ${name}: \`wim inbox --as ${as}\` shows them${waiting === undefined ? "" : ` (${waiting} waiting now)`}.`);
  }

  /**
   * Says how many messages wait in the sessions kept for `name` (beside, putAside): those that are on
   * this device already, as the files say. What the relay still keeps for an offline one is not known
   * here. Nothing is marked, and what cannot be read is left out.
   */
  async sayKept(name: string, files: MeshFiles): Promise<void> {
    const keys = new SessionKeys(files, this.fsEnv, this.io.now);
    const found = new Map<string, number>();
    const look = async (key: string): Promise<boolean> => {
      const known = await keys.lookup(key);
      if (known === undefined) return false;
      const s = new SessionFiles(files, known.sid, this.fsEnv);
      const saved = await s.load().catch(() => undefined);
      if (saved === undefined || saved.ended === true) return true;
      const waiting = (await waitingHere(new Spool(s.spoolDir, this.fsEnv, saved.spool))) ?? 0;
      if (waiting > 0) found.set(saved.name, waiting);
      return true;
    };
    await look(asideKey(name)).catch(() => false);
    for (let n = 1; await look(sendKey(name, n)).catch(() => false); n++);
    this.sayFound(name, found);
  }

  /** The part of sayKept after its awaits, kept synchronous (see printEach). */
  private sayFound(name: string, found: ReadonlyMap<string, number>): void {
    if (found.size === 0) return;
    const each = [...found].map(([as, n]) => `\`wim inbox --as ${as}\` shows ${n}`).join(", ");
    this.io.err(`wim: messages also wait in ${found.size === 1 ? "a session" : "sessions"} that ran beside ${name}: ${each}. Only those already on this device are counted; the relay may keep more.`);
  }

  /** Connects a session, or says why it cannot. */
  private async connect(s: MeshSession, heard: { last: string }, connectMs?: number): Promise<void> {
    s.start();
    try {
      await s.ready(connectMs ?? this.io.connectMs ?? 15_000);
    } catch (error) {
      // A refusal for good already says why, once.
      if (error instanceof WireError && error.code === "fatal") throw new SetupError(error.message);
      // Otherwise say what the connection last reported (a close code, a failure).
      throw new SetupError(`${(error as Error).message} (${heard.last})`);
    }
    if (s.lostSaid !== undefined) this.io.err(`wim: ${s.lostSaid}`);
  }

  /**
   * Asks with the session put aside for `name` whether the name is still taken, and refuses the
   * command if it is. Without this, each try would leave one more `<name>-N`, and the waker tries
   * every few seconds. Nothing of that session is read here: what came for it waits under its own
   * name. So it is asked with that very session or not at all, and it is only stopped, never ended.
   * A command that needs not be `name` itself (`own` is false) goes on in it beside another terminal
   * session, and is refused only for a session of another kind. `busy`: another command reads it now.
   */
  private async askAgain(base: Omit<SessionOptions, "sessionKey">, name: string, own: boolean): Promise<MeshSession | "busy" | "free"> {
    const { mesh } = base;
    const keys = new SessionKeys(mesh, this.fsEnv, this.io.now);
    const known = await keys.lookup(`cli:${name}`);
    const under = known === undefined ? undefined : await new SessionFiles(mesh, known.sid, this.fsEnv).load();
    // Left by a command that died before it put the session aside: it would answer for `name` here.
    if (under !== undefined && under.name !== name && under.asked === under.name) await putAside(keys, name, known!);
    const aside = await keys.lookup(asideKey(name));
    if (aside === undefined) return "free";
    const saved = (await new SessionFiles(mesh, aside.sid, this.fsEnv).toOpen())?.state;
    // The same, when it died half way.
    await keys.forget(`cli:${name}`, aside.sid);
    if (saved !== undefined && saved.ended !== true && (await savedAs(mesh, name, this.fsEnv)) === undefined) {
      const heard = heardFrom(base.log!);
      const s = await MeshSession.reopen({ ...base, log: heard.log, sessionKey: asideKey(name) }, aside.sid);
      if (s === undefined) {
        // No other session may ask in its place.
        if (own) throw new NameBusy(name);
        return "busy";
      }
      const goesOn = await orStop(s, async () => {
        await this.connect(s, heard);
        const holder = holderOf(s, name);
        if (holder !== undefined && (own || holder.kind !== "cli")) throw await nameTaken(mesh, name, holder, this.fsEnv);
        return holder !== undefined;
      });
      if (goesOn) return s;
      await s.stop();
    }
    // The key stays, for what waits in that session (sayKept), and to ask with it again should `name` be lost again.
    return "free";
  }

  private readonly ephemeral = new WeakSet<MeshSession>();

  /** Ends a command's session: a throwaway one for good (`bye { ended: true }`), else offline. */
  finish(s: MeshSession): Promise<void> {
    return s.stop({ ended: this.ephemeral.has(s) });
  }

  /** Waits until the person stops the command, or `signal` does. */
  untilStopped(signal = this.io.signal): Promise<void> {
    if (signal.aborted) return Promise.resolve();
    return new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
  }
}

/** `log`, and what a session's connection last said in it (Ctx.connect); it says "connecting" before anything else. */
function heardFrom(log: (line: string) => void): { log: (line: string) => void; last: string } {
  const heard = {
    last: "",
    log: (line: string): void => {
      if (/^wim: (connection|not reconnecting|connecting)/.test(line)) heard.last = line.slice(5);
      log(line);
    },
  };
  return heard;
}

/** The name for this command's session: `--as`, else `WIM_NAME`, else the command's default. */
function nameFor(ctx: Ctx, fallback: string): string {
  const as = flag(ctx.args, "as");
  if (as !== undefined && !isName(as)) throw new SetupError(`invalid name ${JSON.stringify(as)}: use 1 to 32 of a-z, 0-9 and -`);
  const env = ctx.env["WIM_NAME"];
  return as ?? (isName(env) ? env : fallback);
}

/**
 * Points `cli:<name>` at the local CLI session that holds that name, when the map does not
 * already: a later command can then take over a name an earlier one-off got (`cli-2`).
 */
async function adoptByName(mesh: MeshFiles, name: string, env: FsEnv, now: () => number): Promise<void> {
  const keys = new SessionKeys(mesh, env, now);
  const known = await keys.lookup(`cli:${name}`);
  if (known !== undefined && (await new SessionFiles(mesh, known.sid, env).load())?.name === name) return;
  const state = await savedAs(mesh, name, env);
  if (state !== undefined) await keys.remember(`cli:${name}`, state.sid, state.resume);
}

/** The CLI session that goes by `name` in this state directory and did not end, if any. */
async function savedAs(mesh: MeshFiles, name: string, env: FsEnv): Promise<SessionState | undefined> {
  for (const sid of await listSessions(mesh)) {
    const state = await new SessionFiles(mesh, sid, env).load();
    if (state?.name === name && state.kind === "cli" && state.ended !== true) return state;
  }
  return undefined;
}

/**
 * A CLI session under `name` that another live process runs now (a `wim watch`, a `wim send
 * --wait`, any command while it lasts) and, with `watch`, only one that takes handed-over sends:
 * a `wim watch`.
 */
async function liveHolder(mesh: MeshFiles, name: string, env: FsEnv, watch = false): Promise<SessionFiles | undefined> {
  for (const sid of await listSessions(mesh)) {
    const files = new SessionFiles(mesh, sid, env);
    const state = await files.load();
    if (state?.name === name && state.kind === "cli" && (await (watch ? files.takesHandoverElsewhere() : files.isLiveElsewhere()))) return files;
  }
  return undefined;
}

/**
 * How long a command waits for the name, before it calls it busy: for a check of the panel waker to
 * end, and for another command that is just opening it.
 */
const CHECK_WAIT_MS = 5000;

/**
 * Opens the CLI session `name` with `open`, or gives undefined while another live process holds it.
 * A check of the panel waker (`wim codex panel-wake`) is waited out: it lasts about a second and
 * comes while a turn runs too, whose own `wim inbox` and `wim send` need the name.
 *
 * The look and the open are one step under a lock for the name: between them another command could
 * take the session, or make one of this name too, and this one would get a second session,
 * `<name>-2`, while the mail waits in the first (issue #486). All waits here share one limit. An earlier version takes no such lock, so an open that
 * finds the session taken after all (`key_live`) looks again.
 */
async function whenFree(mesh: MeshFiles, name: string, env: FsEnv, open: () => Promise<MeshSession>): Promise<MeshSession | undefined> {
  const until = performance.now() + CHECK_WAIT_MS;
  const lock = mesh.openLock(name);
  for (;;) {
    const got = await takeUnder(
      lock,
      async () => {
        const holder = await liveHolder(mesh, name, env);
        if (holder === undefined) {
          return open().catch((error: unknown) => {
            if (error instanceof ClientError && error.code === "key_live") return "again" as const;
            throw error;
          });
        }
        // Not a check, or one that ended since the look above: looking again tells which.
        return (await checkingIn(holder, env)) || (await liveHolder(mesh, name, env)) === undefined ? ("again" as const) : undefined;
      },
      unopen,
      env,
      until - performance.now(),
    ).catch((error: unknown) => {
      // This lock only: one that `open` waited for in vain is a failure of its own.
      if (error instanceof LockTimeout && error.path === lock) return undefined;
      throw error;
    });
    if (got !== "again") return got;
    if (performance.now() > until) return undefined;
    await fsOps.sleep(50);
  }
}

/** The key of the session that was put aside when `name` was taken (checkName, askAgain). */
const asideKey = (name: string): string => `aside:${name}`;

/** The key of the `n`th session that `wim send` used beside another command of `name` (Ctx.beside). */
const sendKey = (name: string, n: number): string => `send:${name}:${n}`;

/** Makes the session the one that was put aside for `name`, and no longer the one its key stands for. */
async function putAside(keys: SessionKeys, name: string, s: { sid: string; resume: string }): Promise<void> {
  await keys.remember(asideKey(name), s.sid, s.resume);
  await keys.forget(`cli:${name}`, s.sid);
}

/**
 * Ends a command's own session for good, and removes its directory when nothing was given to it and it sent
 * nothing: no later command goes on with it, and each one left is read by every command that looks through
 * them all. One that has something, or of which that cannot be told, stays as it is, ended.
 */
async function endOwn(s: MeshSession): Promise<void> {
  await s.stop({ ended: true });
  // Asked once it is stopped: nothing comes after that.
  if (s.isNew && s.state.cursor === 0 && (await s.holdsNothing().catch(() => false))) await fs.rm(s.files.dir, { recursive: true, force: true }).catch(() => undefined);
}

/**
 * What `use` gives; when it fails, `s` is stopped, so that it is not left busy in a process that lives on
 * (the waker). Ended only when it is `its` own, a session of one command (endOwn).
 */
async function orStop<T>(s: MeshSession, use: () => Promise<T>, its = false): Promise<T> {
  try {
    return await use();
  } catch (error) {
    await (its ? endOwn(s) : s.stop()).catch(() => undefined);
    throw error;
  }
}

/** Stops what was opened under a lock that cannot be let go of (never ended): nobody gets it. */
const unopen = async (opened: unknown): Promise<void> => (opened instanceof MeshSession ? opened.stop() : undefined);

/** How many items wait unread in a spool on this device, the client's own notices left out; undefined when that cannot be told now. */
function waitingHere(spool: Spool): Promise<number | undefined> {
  return spool.unreadNow().then(({ items, whole }) => (whole ? items.filter((i) => i.kind !== "notice").length : undefined), () => undefined);
}

/** The other session of this device that has `name` at the relay, as `s` sees it. */
const holderOf = (s: MeshSession, name: string): PeerRow | undefined => s.knownPeers().find((p) => p.address === `${name}${s.address.slice(s.address.indexOf("@"))}`);

/**
 * Looks at the name the relay gave a terminal command's session. A session belongs to the name it was
 * given (SessionOptions.ownName). So one under the key of `name` (`asked`) that got `<name>-2`, as
 * another session of this device has the name there, is put aside. The command is then refused when
 * - a session of another kind has the name (a Claude Code tab, say): its messages go to that one; or
 * - the command needs the session `name` itself (`own`). A client of an earlier version can have made
 *   the other at the same moment (it takes no `openLock`), so the mail waits in that one.
 * Otherwise it goes on in it. One that an earlier version left under another name, beside a terminal
 * one, is left as it is: no session here goes by `name`, so nothing is missed.
 */
async function checkName(s: MeshSession, asked: boolean, mesh: MeshFiles, name: string, own: boolean, keys: SessionKeys, env: FsEnv): Promise<void> {
  if (s.address.startsWith(`${name}@`)) return;
  const holder = holderOf(s, name);
  const otherKind = holder !== undefined && holder.kind !== "cli";
  if (!otherKind && !(asked && s.state.asked === s.state.name)) return;
  if (asked) await putAside(keys, name, s.state);
  if (otherKind || own) throw await nameTaken(mesh, name, holder, env);
}

/** Why `name` cannot be had. */
async function nameTaken(mesh: MeshFiles, name: string, holder: PeerRow | undefined, env: FsEnv): Promise<SetupError> {
  if (holder !== undefined && holder.kind !== "cli") {
    return new SetupError(
      `${holder.address} is a ${holder.kind} session on this device (${holder.status}): its messages go to that session, not to a terminal. \`wim history --session ${name}\` shows what it received; for a terminal session of your own, pick another name with --as <name>.`,
    );
  }
  if (holder?.status !== "offline" || (await savedAs(mesh, name, env)) !== undefined) return new NameBusy(name);
  // Nobody here can open it: its files are gone, or belong to another state directory. So trying again soon does not help.
  return new SetupError(
    `${holder.address} belongs to an offline session of this device whose files are not in this state directory (${mesh.dir}), so what waits for it cannot be read here. The relay frees the name once that session was offline for 24 hours and nothing waits for it. Until then, use another name with --as <name>.`,
  );
}

/** A `wim watch` running now on this device under `name`, if any. */
function liveWatcher(mesh: MeshFiles, name: string, env: FsEnv): Promise<SessionFiles | undefined> {
  return liveHolder(mesh, name, env, true);
}

/** Said when another command, not a watch, holds the name. */
const busyName = (name: string): string => `${name} is busy with another wim command on this device (a \`wim send --wait\`, say): try again when it ends, or use --as <name>`;

/** Another live command on this device holds the session this one needs for itself. */
class NameBusy extends SetupError {
  constructor(name: string) {
    super(busyName(name));
  }
}

/** Edit distance, for suggesting an address that exists. */
function distance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length]!;
}

/** The closest live address on the same device as `to`, if there is one. */
export function closestAddress(to: string, live: readonly string[]): string | undefined {
  const at = to.indexOf("@");
  if (at < 0) return undefined;
  const same = live.filter((a) => a.slice(a.indexOf("@")) === to.slice(at));
  return same.sort((x, y) => distance(x, to) - distance(y, to))[0];
}

/** `wim ci notify`'s answer to a command line it cannot read: one line, and exit 0. */
function notifyRefused(io: CliIO, why: string): number {
  io.err(`wim ci notify: not sent: ${sanitizeForDisplay(why)}.`);
  return 0;
}

/** Runs one `wim` command. Returns the process exit code. */
export async function main(argv: readonly string[], env: Record<string, string | undefined>, io: CliIO): Promise<number> {
  // An agent's turn-end hook: never an error, never exit 2 (which some agents read as "continue").
  if (argv[0] === "hook") return hook(argv.slice(1), env, io);
  // `wim ci notify` never fails the CI job it runs in, not even on a bad flag (SPEC section 18).
  const notifying = argv[0] === "ci" && argv[1] === "notify";
  let args: Args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    if (notifying) return notifyRefused(io, (error as Error).message);
    io.err((error as Error).message);
    return 2;
  }
  const [command, ...rest] = args.positional;
  if (command === undefined && args.flags.get("version") === true) {
    io.out(VERSION);
    return 0;
  }
  if (command === "help" || args.flags.get("help") === true) {
    const topic = command === "help" ? rest[0] : command;
    if (topic === undefined) {
      io.out(USAGE);
      return 0;
    }
    const usage = commandUsage(topic);
    if (usage === undefined) {
      io.err(`no command ${JSON.stringify(topic)}\n\n${SHORT_USAGE}`);
      return 2;
    }
    io.out(usage);
    return 0;
  }
  const badFlag = unknownFlag(command, args.flags);
  if (badFlag !== undefined && notifying) return notifyRefused(io, badFlag);
  if (badFlag !== undefined) {
    io.err(`wim: ${badFlag}\n\n${(command === undefined ? undefined : commandUsage(command)) ?? SHORT_USAGE}`);
    return 2;
  }
  // Before this device's state directory is even worked out: the self-test never uses it.
  if (command === "test") {
    if (rest.length > 0 || args.flags.has("mesh")) {
      io.err(`wim: usage: ${commandUsage("test")!}`);
      return 2;
    }
    const relay = flag(args, "relay");
    const keyEnv = flag(args, "key-env");
    const budget = flag(args, "budget");
    // Whole seconds, up to a day: a program that runs `wim test` under a time limit of its own passes one under it.
    if (budget !== undefined && !(/^[1-9]\d{0,4}$/.test(budget) && Number(budget) <= 86_400)) {
      io.err("wim: --budget takes whole seconds, from 1 to 86400");
      return 2;
    }
    const flags = { json: args.flags.get("json") === true, full: args.flags.get("full") === true, person: args.flags.get("person") === true };
    return selfTest({ main, env, io, ...flags, ...(relay === undefined ? {} : { relay }), ...(keyEnv === undefined ? {} : { keyEnv }), ...(budget === undefined ? {} : { budgetMs: Number(budget) * 1000 }) });
  }
  const ctx = new Ctx(env, io, { positional: rest, flags: args.flags });
  const crash = new CrashReporter({
    dsn: bakedDsn(globalThis.__WIM_SENTRY_DSN__),
    file: pathJoin(ctx.home.root, CRASH_REPORTS_FILE),
    usable: () => ctx.home.mayUse(),
    env,
    release: `worldinmotion@${VERSION}`,
    command: command ?? "",
    platform: io.platform,
    known: { homedir: io.homedir, hostname: io.hostname },
    fetch: io.fetch,
  });
  io.onUnexpected?.((reason) => void crash.report(reason, "unhandledRejection"));
  try {
    const signer = (): Promise<number> => agentCommand({ home: ctx.home, io, env, args: rest, flags: args.flags, ...(io.agentKdfN === undefined ? {} : { kdfN: io.agentKdfN }) });
    switch (command) {
      case undefined:
        io.out(SHORT_USAGE);
        return 2;
      case "version":
        io.out(VERSION);
        return 0;
      case "setup":
        return await setup(ctx);
      case "init":
        return await init(ctx);
      case "mesh":
        if (rest[0] === "delete") return await meshDelete(ctx);
        if (rest[0] !== "create") throw new SetupError("usage: wim mesh create --relay <url> | wim mesh delete");
        return await meshCreate(ctx);
      case "invite":
        return await invite(ctx);
      case "join":
        return await join(ctx);
      case "devices":
        return await devices(ctx);
      case "peers":
        return await peers(ctx);
      case "board":
        return await boardCommand({
          root: ctx.home.root,
          positional: rest,
          flags: args.flags,
          mesh: async () => {
            // Only files are read, so no key: the signer may be locked or not running (Home.publicDevice).
            const { name, id } = await ctx.home.publicDevice();
            return { files: new MeshFiles(ctx.home.meshDir(await ctx.pickMesh()), ctx.fsEnv), device: name, id };
          },
          devices: async (files) => (await RosterBook.open(files)).current.devices.filter((x) => !isRecoveryName(x.name)),
          others: async () => {
            // A name of its own, as `wim ping` has: a watch runs for long, and what comes for `cli` is for `wim inbox`.
            const s = await ctx.session("board", { keyed: false, connectMs: Math.min(io.connectMs ?? BOARD_CONNECT_MS, BOARD_CONNECT_MS) });
            // An agent that runs this sees the cards of trusted devices only, as in its own peer list.
            const forPane = agentEnv(env) === undefined;
            const stop = (): Promise<void> => endOwn(s);
            await s.listPeers().catch(async (error: unknown) => {
              await stop();
              throw error;
            });
            return { rows: () => s.knownPeers({ forPane }), isOpen: () => s.link?.isOpen === true, stop };
          },
          confirm: (lines, question) => confirmed(ctx, lines, question),
          fsEnv: ctx.fsEnv,
          homedir: io.homedir,
          now: io.now,
          out: io.out,
          ...(io.isTTY ? { clear: () => void io.stdout.write("\u001b[H\u001b[2J") } : {}),
          signal: io.signal,
          columns: () => (io.isTTY ? (io.stdout as { columns?: number }).columns : undefined),
          pause: async (ms) => {
            // The listener goes with the look it is for: a board left open for a day makes thousands of looks.
            const over = new AbortController();
            const stopped = new Promise<void>((resolve) => io.signal.addEventListener("abort", () => resolve(), { once: true, signal: over.signal }));
            if (!io.signal.aborted) await Promise.race([(io.delay ?? delay)(ms), stopped]);
            over.abort();
          },
          agent: agentEnv(ctx.env) !== undefined,
          person: (command) => personHere(ctx, command),
          usable: () => ctx.home.usable(true),
        });
      case "send":
        return await send(ctx);
      case "wait-idle":
        return await waitIdle(ctx);
      case "ping":
        return await ping(ctx);
      case "watch":
        return await watch(ctx);
      case "inbox":
        return await inbox(ctx);
      case "events":
        return await events(ctx);
      case "held":
        return await held(ctx);
      case "approvals":
        return await approvalsCommand({
          env,
          io,
          positional: rest,
          root: ctx.home.root,
          fsEnv: ctx.fsEnv,
          files: async () => new MeshFiles(ctx.home.meshDir(await ctx.home.pickMesh(flag(args, "mesh") ?? env["WIM_MESH"])), ctx.fsEnv),
          signer: () => signerRef(ctx),
          options: () => ctx.sessionOptions("approvals", "approvals"),
          sync: async () => (await ctx.session(nameFor(ctx, "cli"), { keyed: false })).stop({ ended: true }),
          ping: async (address) => {
            const s = await ctx.session(nameFor(ctx, "cli"), { keyed: false });
            try {
              const kind = (await s.listPeers()).find((p) => p.address === address)?.kind;
              return { kind, ms: (await s.ping(address, PING.waitMs))[0]!.ms };
            } finally {
              await s.stop({ ended: true });
            }
          },
        });
      case "history":
        return await history(ctx);
      case "mcp":
        return await mcp(ctx);
      case "run":
        return await hosted(ctx);
      case "codex":
        return await codexCommand({
          env,
          homedir: io.homedir,
          wimHome: ctx.home.root,
          version: VERSION,
          positional: rest,
          flags: args.flags,
          name: () => nameFor(ctx, codexName(rest[0], args.flags.get("mode"))),
          mesh: async () => (await ctx.mesh()).files,
          drain: async (name, poll, turnEnded, polled) => {
            const s = await ctx.session(name, { agent: true, own: true, ...(poll === undefined ? {} : { poll, turnEnded: turnEnded === true, polled }) });
            try {
              await s.listPeers();
              await s.settled();
              return s.files;
            } finally {
              await ctx.finish(s);
            }
          },
          tell: async (name, ids, text) => {
            // The session itself: only it holds the messages to answer, and a throwaway one would be ended.
            const s = await ctx.session(name, { agent: true, own: true });
            try {
              // One that cannot be answered does not keep the others from being told.
              const answer = async (id: string): Promise<void> => {
                const status = (await s.reply(id, "failed", text)).results.map((r) => r.status);
                if (!status.some(accepted)) throw new Error(`the relay did not take the answer to ${id} (${status.join(", ")})`);
              };
              const failed = (await Promise.allSettled(ids.map(answer))).find((r) => r.status === "rejected");
              if (failed !== undefined) throw failed.reason;
            } finally {
              await ctx.finish(s);
            }
          },
          fsEnv: ctx.fsEnv,
          wim: io.wim?.() ?? wimCommand(),
          stdin: io.stdin,
          stdout: io.stdout,
          out: io.out,
          err: io.err,
          now: io.now,
          signal: io.signal,
          ...(io.codexSocket === undefined ? {} : { sock: io.codexSocket }),
          ...(io.codexRun === undefined ? {} : { run: io.codexRun }),
        });
      case "ci":
        if (CI_ACTIONS.includes(rest[0] ?? "")) return await ciCommand({ env, io, positional: rest, flags: args.flags, mesh: () => ctx.mesh(), signer: () => signerRef(ctx) });
        return await service(ctx, command);
      case "bot":
      case "a2a":
        return await service(ctx, command);
      case "alerts":
        return await alerts(ctx);
      case "night-watch":
        return await nightWatchCommand(ctx);
      case "recover":
        return await recover(ctx);
      case "recovery":
        return await recovery(ctx);
      case "status":
        return await status(ctx);
      case "doctor":
        return await doctor(ctx);
      case "notify-test":
        return await notifyTest(ctx);
      case "crash-reports":
        return await crashReports(ctx, crash);
      case "legacy-boxes":
        return await legacyBoxes(ctx);
      case "signer":
        return await signer();
      case "agent": {
        if (agentRoute(rest, args.flags) === "signer") {
          // The signer's old name, kept for one release: old login items and habits still work.
          io.err(signerRenamed(rest[0]!));
          return await signer();
        }
        return await workerCommand({
          env,
          out: io.out,
          err: io.err,
          stdin: io.stdin,
          stdout: io.stdout,
          cwd: io.cwd,
          now: io.now,
          uid: io.uid,
          signal: io.signal,
          fsEnv: ctx.fsEnv,
          positional: rest,
          flags: args.flags,
          wim: io.wim?.() ?? wimCommand(),
          mesh: () => ctx.mesh(),
          // No message text on disk: a wake code or a task never lands in this session's files. The
          // signed frames ride along in memory, for a runner that verifies the sender itself.
          // Its agent runs in mode dontAsk, whatever the shell that started it: what its config does not allow is refused.
          session: async (name) => MeshSession.open({ ...(await ctx.sessionOptions(name, "worker")), asks: () => asksFirst("dontAsk"), sessionKey: `worker:${name}`, redactStoredText: true, withFrame: true }),
          name: nameFor(ctx, "worker"),
          home: ctx.home.root,
          untilStopped: (signal) => ctx.untilStopped(signal),
          ...(io.workerDoctor === undefined ? {} : { doctor: io.workerDoctor }),
          person: () => cannotConfirm(env, io),
          prompt: io.prompt,
          platform: io.platform,
          homedir: io.homedir,
          service: io.workerService ?? realServiceSystem(io.platform, io.uid, io.programs?.run ?? NO_PROGRAMS),
          launch: serviceLaunch({ platform: io.platform, env, running: io.programs?.wim, electron: process.versions.electron !== undefined }),
          ...(io.workerKit === undefined ? {} : { kitFrom: io.workerKit }),
        });
      }
      default:
        io.err(`unknown command ${JSON.stringify(command)}\n\n${USAGE}`);
        return 2;
    }
  } catch (error) {
    // Errors can quote files and the relay: shown with controls made visible.
    io.err(`wim: ${sanitizeForDisplay((error as Error).message)}`);
    if (await crash.report(error, "command")) io.err(CRASH_SENT);
    return 1;
  }
}

/** Said after a report went out, so a person reading the error knows. */
export const CRASH_SENT = "wim: sent a crash report (the error's type, the stack and the message with paths, ids, quoted text and capitalised words removed). `wim crash-reports off` stops them.";

/** What a person turning crash reports on is told before saying yes. */
export const CRASH_REPORT_TERMS = [
  "Crash reports go to Distronode's Sentry organisation in the European Union (de.sentry.io), from",
  "any bundled wim (npm, the GitHub release, the VS Code extension, the Claude Code plugin) that uses",
  "this state directory, and only when a bug ends a command or goes uncaught, at most 5 a process. A",
  "report holds the error's type, its message with quoted text, paths, URLs, addresses, ids, keys,",
  "long numbers and capitalised words removed (lowercase words the code wrote into it stay), the",
  "stack's function and file names and line numbers, the wim version, the command name, the OS family",
  "and the Node version. It is never given your messages, files, keys, the mesh, device or session",
  "ids, or the working directory, and your user and host name are removed from it. `wim crash-reports",
  "off` stops them at once.",
];

/** `wim crash-reports`: shows, turns on (a person only, asked first) or turns off crash reports. */
async function crashReports(ctx: Ctx, crash: CrashReporter): Promise<number> {
  const action = ctx.args.positional[0] ?? "status";
  const file = pathJoin(ctx.home.root, CRASH_REPORTS_FILE);
  await ctx.home.usable();
  if (action === "off") {
    await ctx.home.usable(true);
    await writeAtomic(file, "off\n", ctx.fsEnv);
    ctx.io.out("Crash reports are off.");
    return 0;
  }
  if (action === "on") {
    requirePerson(ctx.env, ctx.io, "wim crash-reports on");
    if (!(await confirmTyped(ctx.io, CRASH_REPORT_TERMS, "Send crash reports?"))) return 1;
    await ctx.home.usable(true);
    await writeAtomic(file, "on\n", ctx.fsEnv);
    ctx.io.out("Crash reports are on. `wim crash-reports off` turns them off.");
  } else if (action !== "status") {
    throw new SetupError("usage: wim crash-reports [status | on | off]");
  } else {
    ctx.io.out(`Crash reports are ${(await readConsent(file)) === "on" ? "on" : "off"}.`);
  }
  const allowed = await crash.allowed();
  if (!allowed.ok && allowed.why === "no-address") ctx.io.out("This build of wim sends none: it runs from source, and only the bundled builds (npm, the GitHub release, the VS Code extension, the Claude Code plugin) carry the address reports go to.");
  // Named whatever else holds, so a person who set it sees that it is read.
  const off = forcedOff(ctx.env);
  if (off !== undefined) ctx.io.out(`${off} is set, so none are sent from here.`);
  return 0;
}

/** What a person turning v0.1 boxes back on is told before saying yes. */
export const LEGACY_ACCEPT_TERMS = [
  "This reopens the migration window on this device, which 1.0 closed (SPEC section 6b). A relay",
  "that withholds a device's prekey can then make your sends to it go without forward secrecy, and",
  "this device again reads messages sent without it. Messages to and from v0.1 clients reach them",
  "again. `wim legacy-boxes refuse` closes it again at any time.",
];

/**
 * `wim legacy-boxes`: shows the setting, refuses v0.1 boxes (anyone: it only makes the device
 * stricter), or accepts them again (a person only, asked first, since it weakens the device).
 */
async function legacyBoxes(ctx: Ctx): Promise<number> {
  const action = ctx.args.positional[0] ?? "status";
  const file = pathJoin(ctx.home.root, LEGACY_BOXES_FILE);
  await ctx.home.usable();
  if (action === "refuse") {
    await ctx.home.usable(true);
    await setLegacyBoxes(file, true, ctx.fsEnv);
  } else if (action === "accept") {
    requirePerson(ctx.env, ctx.io, "wim legacy-boxes accept");
    if (!(await confirmTyped(ctx.io, LEGACY_ACCEPT_TERMS, "Accept v0.1 boxes again?"))) return 1;
    await ctx.home.usable(true);
    await setLegacyBoxes(file, false, ctx.fsEnv);
  } else if (action !== "status") {
    throw new SetupError("usage: wim legacy-boxes [status | refuse | accept]");
  }
  const now = await refusesLegacy(file);
  ctx.io.out(`${legacyBoxesLine(now.refuse)}.`);
  if (now.problem !== undefined) ctx.io.out(`${now.problem}.`);
  return 0;
}

async function init(ctx: Ctx): Promise<number> {
  const name = flag(ctx.args, "name") ?? toName(ctx.io.hostname, "device");
  const device = await ctx.home.createDevice(name);
  ctx.io.out(`This device is ${device.name} (id ${device.id}). Keys are in ${ctx.home.devicePath}.`);
  if (flag(ctx.args, "relay") !== undefined) return meshCreate(ctx);
  ctx.io.out("Next: `wim mesh create --relay <url>` for a new mesh, or `wim join <code>` with an invite.");
  return 0;
}

async function meshCreate(ctx: Ctx): Promise<number> {
  const relay = flag(ctx.args, "relay");
  if (relay === undefined) throw new SetupError("--relay <url> is required");
  // The mesh's id is printed as soon as the relay has made it, before this device signs in to it:
  // a sign-in the relay then refuses leaves a mesh there, and `wim test --relay` deletes the
  // meshes its commands printed.
  const made = await createHere(ctx, relay, ctx.args.flags.get("no-recovery") !== true, undefined, (mesh) => ctx.io.out(`Created mesh ${mesh} on ${relay}.`));
  ctx.io.out("This device is its admin.");
  ctx.io.out("Next: `wim invite` to add another device.");
  if (made.recoveryCode !== undefined) await showRecoveryCode(ctx, made.recoveryCode);
  // After the recovery code, which exists only in memory: a slow relay here must not delay it.
  // A person who stopped the command (Ctrl-C while the code waited) gets no new connection.
  if (!ctx.io.signal.aborted) await registerCli(ctx, made.mesh);
  ctx.io.out(STATUS_LINE);
  return ctx.io.signal.aborted ? STOPPED : 0;
}

/**
 * Creates a mesh on `relay` with this device as its admin, for `wim mesh create` and `wim setup`,
 * with `--key-env` and `--tls` from the command line. With `name`, a device that does not exist
 * yet is made first (after the key is checked, so a missing one leaves nothing behind).
 */
async function createHere(ctx: Ctx, relay: string, recovery: boolean, name?: string, onCreated?: (mesh: string) => void): Promise<{ mesh: string; recoveryCode?: string }> {
  const keyEnv = flag(ctx.args, "key-env");
  const key = keyEnv === undefined ? undefined : ctx.env[keyEnv];
  if (keyEnv !== undefined && (key === undefined || key === "")) throw new SetupError(`${keyEnv} is not set`);
  const tls = flag(ctx.args, "tls");
  const device = name === undefined ? await ctx.home.requireDevice() : ((await ctx.home.loadDevice()) ?? (await ctx.home.createDevice(name)));
  return createMesh({
    home: ctx.home,
    device,
    relay,
    dialer: ctx.dialer,
    now: ctx.io.now,
    ...(key === undefined ? {} : { key }),
    ...(tls === undefined ? {} : { tls }),
    ...(onCreated === undefined ? {} : { onCreated }),
    recovery,
  }).catch(async (error: unknown) => {
    if (!(error instanceof ClientError)) throw error;
    // In this client's words; the relay's own text is not repeated.
    if (error.code === "full") throw new ClientError(`${CREATE_REFUSED}: this relay has reached its limit of new meshes; run your own relay (packages/relay-node) or try another`, "full");
    if (error.code !== "unauthorized") throw error;
    throw new ClientError(`${CREATE_REFUSED}: ${await withoutKey(ctx, relay, keyEnv, tls)}`, "unauthorized");
  });
}

/** `wim setup` (setup.ts), with the parts of this file it uses. */
function setup(ctx: Ctx): Promise<number> {
  const name = flag(ctx.args, "name");
  const relay = flag(ctx.args, "relay");
  return runSetup({
    io: ctx.io,
    env: ctx.env,
    home: ctx.home,
    homeWhy: ctx.homeWhy,
    positional: ctx.args.positional,
    ...(name === undefined ? {} : { name }),
    ...(relay === undefined ? {} : { relay }),
    ...(ctx.io.tools === undefined ? {} : { run: ctx.io.tools }),
    toName: (text) => toName(text, "device"),
    create: (at, device) => createHere(ctx, at, true, device),
    join: (code) => joinWith(ctx, code, false),
    register: (mesh) => registerCli(ctx, mesh),
    status: () => status(ctx),
    npx: () =>
      npxSetup({
        io: ctx.io,
        env: ctx.env,
        platform: ctx.io.platform,
        homedir: ctx.io.homedir,
        version: VERSION,
        wim: ctx.io.programs?.wim,
        // Every flag `wim setup` takes has a value; the code goes after `--`, so it is never read as a flag.
        argv: ["setup", ...[...ctx.args.flags].map(([k, v]) => `--${k}=${String(v)}`), "--", ...ctx.args.positional],
        run: ctx.io.tools,
        relaunch: ctx.io.relaunch,
      }),
    agents: async () =>
      setupAgents({
        io: ctx.io,
        env: ctx.env,
        platform: ctx.io.platform,
        homedir: ctx.io.homedir,
        wimHome: ctx.home.root,
        launch: await findLaunch(ctx.io.programs?.wim),
        onPath: (command) => onPath(command, ctx.env, ctx.io.platform),
        now: ctx.io.now,
      }),
  });
}

/** The exit code of a command a signal stopped (Ctrl-C, a kill, the terminal closing): 128 + SIGINT, what a shell reports for Ctrl-C. */
const STOPPED = 130;

const CREATE_REFUSED = "the relay refused to create the mesh";

/** The last line of `wim init`, `wim mesh create` and `wim join`. */
const STATUS_LINE = "Check this device and its mesh at any time with `wim status`.";

/**
 * `wim mesh delete`: an admin deletes the mesh at the relay, for every device in it, and then this
 * device's copy. Only the person, at their own terminal, after reading what goes and typing yes
 * (the rule of `wim devices trust`): no MCP tool, events request or message reaches this. When the
 * relay no longer holds the mesh (an admin deleted it, or it went unused for the relay's idle
 * time), any device removes its own copy the same way.
 */
async function meshDelete(ctx: Ctx): Promise<number> {
  const extra = ["relay", "key-env", "tls", "no-recovery"].some((f) => ctx.args.flags.has(f));
  if (ctx.args.positional.length > 1 || extra) throw new SetupError("usage: wim mesh delete [--mesh <id>]");
  personHere(ctx, "wim mesh delete");
  const { files } = await ctx.mesh();
  const config = await files.loadConfig();
  const copy = `This device's copy goes too: its rosters, sessions and message history in ${files.dir}. The device keys stay.`;
  let s: MeshSession;
  try {
    s = await ctx.session("admin", { keyed: false, mesh: config.mesh });
  } catch (error) {
    if (!(error instanceof SetupError) || !error.message.includes(UNKNOWN_MESH)) throw error;
    const lines = [`The relay ${config.relay} does not hold mesh ${config.mesh}: an admin deleted it, or it went unused for the relay's idle time, or this device has the wrong relay URL.`, copy];
    if (!(await confirmed(ctx, lines, `Remove this device's copy of mesh ${config.mesh}?`))) return 1;
    await forgetMesh(ctx.home, config.mesh);
    ctx.io.out(`Removed this device's copy of mesh ${config.mesh}.`);
    return 0;
  }
  try {
    const roster = s.roster;
    if (roster.devices.find((d) => d.id === s.device.id)!.role !== "admin") throw new SetupError("only an admin device can delete the mesh, and this device is a member: ask an admin, or wait for the relay to remove the mesh once it goes unused");
    const lines = [
      `Deleting mesh ${config.mesh} on ${config.relay}, for every device in it:`,
      ...roster.devices.filter((d) => !isRecoveryName(d.name)).map((d) => `  ${d.name}  ${d.role}  ${d.id}${d.id === s.device.id ? "  this device" : ""}`),
      "The relay deletes the roster, every queued message, room history, file and lease, and closes every session. Every other device is told the mesh is gone when it next connects. There is no undo: the devices would need a new mesh and new invites.",
      copy,
    ];
    if (!(await confirmed(ctx, lines, `Delete mesh ${config.mesh}?`))) return 1;
    await deleteMesh(s);
    // Stopped at once, before the relay's close arrives, so this command does not report it.
    await s.stop();
  } finally {
    await s.stop({ ended: true });
  }
  await forgetMesh(ctx.home, config.mesh);
  ctx.io.out(`Deleted mesh ${config.mesh} at the relay, and this device's copy. On each other device, \`wim mesh delete\` removes its copy.`);
  return 0;
}

/**
 * Why a relay refused `create` for lack of an accepted key, from what its `/v1/info` says: it may
 * not be accepting new meshes at all, or it wants an operator key. Without info, both.
 */
async function withoutKey(ctx: Ctx, relay: string, keyEnv: string | undefined, tlsPin: string | undefined): Promise<string> {
  const info = await fetchRelayInfo(relay, ctx.io.fetch, { tlsPin });
  if (info?.create === "closed") return "this relay is not accepting new meshes";
  const keyHint = keyEnv === undefined ? "it needs an operator key: pass it with --key-env NAME, naming the environment variable that holds the key" : `the key in $${keyEnv} was not accepted`;
  if (info?.create === "key") return keyHint;
  return `it is not accepting new meshes, or ${keyHint}`;
}

/**
 * Shows a recovery code once, only to a person at an interactive terminal (revision 4, H2).
 * Otherwise it waits in memory for `wim recovery show`, for at most LIMITS.recoveryShowWindowMs.
 */
async function showRecoveryCode(ctx: Ctx, code: string): Promise<void> {
  if (canShowSecret(ctx.env, ctx.io.isTTY)) {
    ctx.io.out("");
    ctx.io.out(RECOVERY_TITLE);
    ctx.io.out(`  ${code}`);
    ctx.io.out("");
    return;
  }
  // Not undefined: canShowSecret said no.
  const why = notAPerson(ctx.env, ctx.io.isTTY)!;
  const handed = await holdForShow(showPaths(ctx.home.root, ctx.io.platform), code, {
    ms: LIMITS.recoveryShowWindowMs,
    signal: ctx.io.signal,
    platform: ctx.io.platform,
    onListening: () => {
      ctx.io.out(`The recovery code is not shown here: ${why}.`);
      ctx.io.out(`Open a terminal yourself (VS Code: Terminal > New Terminal) and run \`wim recovery show\` there within ${SHOW_WINDOW_MINUTES} minutes to see it once. It is kept in memory only; keep it out of any agent's chat.`);
      ctx.io.out(`This command keeps running, for up to ${SHOW_WINDOW_MINUTES} minutes, until the code is collected: only this process holds it. If it is stopped before then, the code is gone; run \`wim recovery rotate\` on this device, in your own terminal, for a new one.`);
      ctx.io.out("(A scripted `wim mesh create` that needs no recovery code can pass --no-recovery.)");
    },
  });
  ctx.io.out(handed ? "The recovery code was shown." : "The recovery code was not collected and is gone; make a new one from an admin device with `wim recovery rotate`.");
}

async function recovery(ctx: Ctx): Promise<number> {
  const action = ctx.args.positional[0];
  const wait = ctx.args.flags.get("wait");
  // `--wait` takes no value, and only `show` waits.
  if (wait !== undefined && (action !== "show" || wait !== true)) throw new SetupError(`usage: ${commandUsage("recovery")!}`);
  if (action === "rotate") return recoveryRotate(ctx);
  if (action !== "show") throw new SetupError(`usage: ${commandUsage("recovery")!}`);
  return showHeld(ctx, "recovery", [RECOVERY_TITLE], [], wait === true);
}

/**
 * `wim recovery show` and `wim invite show`: the person, in a terminal of their own, collects a
 * code that a command run elsewhere (by an agent, or with its output piped) holds for them. With
 * `wait` (`wim recovery show --wait`) it then waits for Enter, so a terminal that closes when its
 * command ends (VS Code's) keeps the code on screen until the person has stored it.
 */
async function showHeld(ctx: Ctx, kind: ShowKind, before: string[], after: string[] = [], wait = false): Promise<number> {
  const notHere = notAPerson(ctx.env, ctx.io.isTTY);
  if (notHere !== undefined) throw new SetupError(personOnly(notHere, `wim ${kind} show`));
  await ctx.home.usable();
  const code = await fetchHeldCode(showPaths(ctx.home.root, ctx.io.platform, kind));
  for (const line of [...before, `  ${code}`, ...after]) ctx.io.out(line);
  if (wait) await ctx.io.prompt(STORED_PROMPT);
  return 0;
}

/** `wim recovery rotate`: an admin device replaces the recovery code; the old one stops working. */
async function recoveryRotate(ctx: Ctx): Promise<number> {
  const s = await ctx.session("admin", { keyed: false });
  try {
    const done = await rotateRecovery(s, ctx.io.now);
    ctx.io.out(`Replaced the recovery code (roster seq ${done.roster.seq}). The old code no longer works.`);
    await showRecoveryCode(ctx, done.recoveryCode);
    return 0;
  } finally {
    await s.stop({ ended: true });
  }
}

/** The person guard (`requirePerson`), shared with `wim ci allow|list|remove`. */
function personHere(ctx: Ctx, command: string): void {
  requirePerson(ctx.env, ctx.io, command);
}

/** Shows the person what they are deciding, then asks; only a typed yes is a yes (`confirmTyped`). */
function confirmed(ctx: Ctx, lines: readonly string[], question: string): Promise<boolean> {
  return confirmTyped(ctx.io, lines, question);
}

/** Why a confirmation cannot be taken here, for the error that refuses it. */
function noPerson(ctx: Ctx): string {
  return agentEnv(ctx.env) === undefined ? "this is not an interactive terminal" : "an agent is running this command";
}

/**
 * Asks the person for the comparison code the new device shows (SPEC section 5) and compares it
 * with this request's, so a person cannot confirm without reading the other screen. Three tries;
 * an empty answer refuses.
 */
async function typedCode(ctx: Ctx, p: JoinPrompt): Promise<boolean> {
  ctx.io.out(`A device named ${p.name} (id ${p.id}) asks to join.`);
  if (p.own) ctx.io.out(ownAdmitLine(p.name));
  for (let tries = 0; tries < 3; tries++) {
    const typed = (await ctx.io.prompt("Type the comparison code the new device shows (Enter to refuse): ")).trim();
    if (typed === "") return false;
    if (sameCode(typed, p.sas)) return true;
    ctx.io.err("wim: that is not this request's code. Read it again on the new device.");
  }
  return false;
}

/** Said with every invite: its code names its maker (`by`, SPEC section 5), which 0.1.10 and older refuse. */
export const OLDER_CANNOT_JOIN = "A device on wim 0.1.10 or older cannot read this code: upgrade it to 0.2.0 before it joins.";

/** What a person reads above an invite code, wherever it is shown. */
const INVITE_CODE_TITLE = "Invite code (single use; give it to the other device over a channel you trust, never through an agent):";
const INVITE_JOIN_LINE = "On the new device, in a terminal: `wim join <code>`";

async function invite(ctx: Ctx): Promise<number> {
  if (ctx.args.positional[0] === "show") return showHeld(ctx, "invite", [INVITE_CODE_TITLE], [INVITE_JOIN_LINE]);
  if (ctx.args.positional.length > 0) throw new SetupError(`usage: ${commandUsage("invite")!}`);
  const ttl = parseDuration(flag(ctx.args, "exp") ?? "1h");
  const auto = ctx.args.flags.get("auto") === true;
  // Refused before an invite exists: its code would otherwise land where no person can admit with it.
  if (!auto && !canConfirm(ctx.env, ctx.io)) {
    throw new SetupError(`run \`wim invite\` in your own terminal: it asks you to type the code the new device shows, and ${noPerson(ctx)}. For an unattended device you control, \`wim invite --auto\` admits the first device that uses the code, and shows that code only in a terminal of your own`);
  }
  // Asked before the code exists, so the answer is in the invite's record when the device joins;
  // never in the code (SPEC section 5). `--auto` never trusts: nobody approves that join.
  const own = !auto && /^y(es)?$/i.test((await ctx.io.prompt(OWN_QUESTION)).trim());
  const s = await ctx.session("invite", { keyed: false });
  // Ends the offer of a held code when this command ends, however it ends.
  const offerEnds = new AbortController();
  let offering: Promise<void> | undefined;
  try {
    const joins: unknown[] = [];
    let otherSaid = false;
    let unreadSaid = false;
    let wake: (() => void) | undefined;
    s.on("join", (body: unknown) => {
      joins.push(body);
      wake?.();
    });
    const full = ctx.args.flags.get("full") === true;
    const made = await issueInvite(s, { ttlMs: ttl, auto, own, now: ctx.io.now, short: !full });
    const until = new Date(made.exp).toISOString();
    // Why the invite cannot be used any more, once the person can no longer collect its code.
    let unusable: string | undefined;
    const code = made.short?.code ?? made.code;
    if (canShowSecret(ctx.env, ctx.io.isTTY)) {
      ctx.io.out(INVITE_CODE_TITLE);
      ctx.io.out(`  ${code}`);
      ctx.io.out(INVITE_JOIN_LINE);
    } else {
      // Only `--auto` gets here (the confirming invite needs a person): the code is a bearer
      // credential that admits a device with nobody asked, so it never goes to an agent's output.
      // It is held for the person, as a recovery code is, while the invite waits.
      const why = notAPerson(ctx.env, ctx.io.isTTY)!;
      const ms = Math.min(LIMITS.recoveryShowWindowMs, made.exp - ctx.io.now());
      offering = holdForShow(showPaths(ctx.home.root, ctx.io.platform, "invite"), code, {
        ms,
        signal: AbortSignal.any([ctx.io.signal, offerEnds.signal]),
        platform: ctx.io.platform,
        onListening: () => {
          ctx.io.out(`The invite code is not shown here: ${why}.`);
          ctx.io.out(`Open a terminal yourself (VS Code: Terminal > New Terminal) and run \`wim invite show\` there before ${new Date(ctx.io.now() + ms).toISOString()} to see it once. It is kept in memory only; give it to the new device over a channel you trust, never through an agent.`);
        },
      }).then(
        (handed) => {
          if (handed) ctx.io.out("The invite code was shown.");
          else unusable = "the invite code was not collected and is gone, so the invite cannot be used: make a new one";
        },
        (error: unknown) => {
          unusable = `the invite code could not be offered for \`wim invite show\` (${(error as Error).message}): make a new invite`;
        },
      ).then(() => wake?.());
    }
    // A short code lives at most an hour at the relay; the invite itself may live longer.
    if (made.short !== undefined && made.short.exp < made.exp) ctx.io.out(`The short code works until ${new Date(made.short.exp).toISOString()}.`);
    if (made.shortRefused !== undefined) ctx.io.out(`This is the full code: no short code, because ${made.shortRefused}.`);
    ctx.io.out(OLDER_CANNOT_JOIN);
    ctx.io.out(`It expires at ${until}. Waiting for the device to join (Ctrl-C to stop)...`);
    // Said once, and only of a request that passed the checks and is kept; nothing it wrote is shown.
    const tellOthers = async (): Promise<void> => {
      if (otherSaid) return;
      // Only for the requests to be kept: the whole queue can hold a file download.
      await s.joinsKept();
      const kept = new PendingJoins(s.mesh, ctx.fsEnv);
      const rows = await kept.list(s.roster, new Invites(s.mesh, ctx.fsEnv, ctx.io.now), ctx.io.now());
      otherSaid = rows.some((p) => p.invite !== made.inviteId);
      if (otherSaid) ctx.io.out("Another device waits to join with another invite. `wim devices pending` shows it.");
      else if (!unreadSaid && kept.skipped.some((k) => !k.startsWith(`${made.inviteId}/`))) {
        unreadSaid = true;
        ctx.io.out("A saved request to join with another invite could not be read just now. Run `wim devices pending` in a moment to see it.");
      }
    };
    // What the relay had queued came before this command listened.
    await tellOthers();
    let asked = false;
    for (;;) {
      if (ctx.io.signal.aborted || ctx.io.now() >= made.exp) {
        ctx.io.err(
          ctx.io.signal.aborted
            ? `wim: stopped waiting. The invite stays valid until ${until}: \`wim devices pending\` lists a device that asks to join, and \`wim devices admit <name> <code>\` admits it.`
            : asked || joins.some((b) => (b as { invite: string }).invite === made.inviteId)
              ? "wim: the invite expired."
              : "wim: the invite expired, and no request reached this computer before that. A device already in the mesh can have used it: `wim devices` lists them.",
        );
        return 1;
      }
      if (unusable !== undefined) {
        ctx.io.err(`wim: ${unusable}.`);
        return 1;
      }
      const body = joins.shift();
      if (body === undefined) {
        await new Promise<void>((resolve) => {
          const t = setTimeout(done, Math.max(0, Math.min(1000, made.exp - ctx.io.now())));
          function done(): void {
            clearTimeout(t);
            wake = undefined;
            ctx.io.signal.removeEventListener("abort", done);
            resolve();
          }
          wake = done;
          ctx.io.signal.addEventListener("abort", done, { once: true });
        });
        continue;
      }
      const request = body as Parameters<typeof decideJoin>[1];
      // A request on another invite is kept for `wim devices admit`: this command's person is asked about this one.
      if (request.invite !== made.inviteId) {
        await tellOthers();
        continue;
      }
      asked = true;
      const decision = await decideJoin(s, request, (p) => typedCode(ctx, p), ctx.io.now);
      if (decision.outcome === "admitted") {
        ctx.io.out(`Admitted ${decision.name}.`);
        ctx.io.out(admittedTrust(decision));
        return 0;
      }
      ctx.io.err(`wim: refused the join: ${decision.reason}.`);
      if (decision.reason === "the person did not confirm") {
        // Kept nowhere: a request whose code the person would not confirm is never admitted later.
        // This session keeps requests too, after the frames before them: those go first.
        const refused = body as { invite: string; device: { id: string } };
        await s.settled();
        await new PendingJoins(s.mesh, ctx.fsEnv).remove(refused.invite, ctx.io.now(), refused.device.id);
        ctx.io.err("wim: if the new device showed another code, someone else used the invite: make a new one.");
        return 1;
      }
    }
  } finally {
    offerEnds.abort();
    await offering;
    await s.stop({ ended: true });
  }
}

/** Asked by `wim invite` before it shows the code (SPEC section 6a). */
export const OWN_QUESTION = "Is the new device one of yours? Its messages will then be trusted here when it joins, if all its waiting invites were for your own devices. [y/N] ";

/** Said before the person admits on an own-device invite, so the trust is not a surprise. */
export function ownAdmitLine(name: string): string {
  return `This invite was for your own device. Admitting ${name} trusts its messages here only if all its waiting invites were for your own devices.`;
}

/** Every automatic trust says how to undo it. */
export function trustedLine(name: string): string {
  return `Trusted ${name}. wim devices untrust ${name} undoes it.`;
}

/** What an admit did to the new device's policy: trusted by an own-device invite, or held. */
function admittedTrust(decision: { name?: string; trusted?: boolean; withheld?: boolean; namesake?: boolean; unread?: boolean }): string {
  const name = decision.name!;
  if (decision.unread === true) return `${name} is not trusted, because not every waiting request could be checked. If it is your own: wim devices trust ${name}`;
  if (decision.namesake === true) return `${name} is not trusted, because another device waits to join under the same name. If it is your own: wim devices trust ${name}`;
  if (decision.withheld === true) return `${name} is not trusted, because it also asked with an invite that was not for one of your own devices. If it is your own: wim devices trust ${name}`;
  return decision.trusted === true ? trustedLine(name) : `Messages from ${name} are held for your approval. If it is your own: wim devices trust ${name}`;
}

/**
 * The joining side (SPEC section 6a): first the device that made the invite, when it is also the
 * one that admitted this device (the only one whose approval this join was), then each other
 * device on its own, naming who added it. A device that admitted this one without having made
 * the invite (another admin; or any admitter, for a code from before 0.2.0 that names no maker)
 * is said so first, and asked about like any other device. A yes trusts that one device (policy
 * `deliver`); nothing is trusted because another device was. Asked only of a person at the
 * terminal (canConfirm); everyone else is told the commands.
 */
async function askJoinTrust(ctx: Ctx, files: MeshFiles, roster: Roster, me: string, issuer: string | undefined): Promise<void> {
  const adders = await addersOf(files, roster);
  const { admitter, approver } = joinApproval(adders, me, issuer);
  if (admitter !== undefined && approver === undefined) {
    ctx.io.out(
      issuer === undefined
        ? `This invite code does not say which device made it (it is from wim 0.1.x), so ${admitter.name}, which admitted this device, is asked about like any other device.`
        : `Warning: ${admitter.name} admitted this device, but the invite was made by another device (id ${issuer}). If you did not expect ${admitter.name} to admit it, it may be someone else's: it is asked about like any other device.`,
    );
  }
  const others = roster.devices.filter((d) => d.id !== me && d.id !== approver?.id && !isRecoveryName(d.name));
  const ask = canConfirm(ctx.env, ctx.io);
  const held: string[] = [];
  const one = async (d: { name: string; id: string }, question: string): Promise<void> => {
    if (ask && /^y(es)?$/i.test((await ctx.io.prompt(question)).trim())) {
      await setDevicePolicy(files, d.id, "deliver");
      ctx.io.out(trustedLine(d.name));
    } else held.push(d.name);
  };
  if (approver !== undefined) await one(approver, `${approver.name} admitted this device. Is ${approver.name} your own device? [y/N] `);
  for (const d of others) {
    const by = adders.get(d.id);
    await one(d, `The mesh also has ${d.name}${by === undefined ? "" : ` (added by ${by.name})`}. Is ${d.name} your own device? [y/N] `);
  }
  for (const name of held) ctx.io.out(`Messages from ${name} are held for your approval. If it is your own: wim devices trust ${name}`);
}

async function join(ctx: Ctx): Promise<number> {
  const typed = ctx.args.positional[0];
  if (typed === undefined) throw new SetupError("usage: wim join <code>");
  await joinWith(ctx, typed, true);
  return 0;
}

/** `wim join <code>`, and `wim setup <code>` (which ends with its own status summary instead of the hint). */
async function joinWith(ctx: Ctx, typed: string, hint: boolean): Promise<void> {
  // A short code is resolved through its relay first, so a mistyped one leaves no device behind.
  const code = await resolveInvite(typed, ctx.io.fetch);
  const device = (await ctx.home.loadDevice()) ?? (await ctx.home.createDevice(flag(ctx.args, "name") ?? toName(ctx.io.hostname, "device")));
  const joined = await joinMesh({
    home: ctx.home,
    device,
    code,
    dialer: ctx.dialer,
    now: ctx.io.now,
    showSas: (sas) => {
      ctx.io.out(`This device is ${device.name} (id ${device.id}).`);
      ctx.io.out(`Its comparison code is ${sas}. Type it on the admin device, where \`wim invite\` asks for it, or run \`wim devices admit ${device.name} ${sas}\` there.`);
      ctx.io.out("Waiting for an admin to admit this device...");
    },
  });
  ctx.io.out(`Joined mesh ${joined.mesh}.`);
  await askJoinTrust(ctx, new MeshFiles(ctx.home.meshDir(joined.mesh), ctx.fsEnv), joined.roster, device.id, joined.issuer);
  await registerCli(ctx, joined.mesh);
  if (hint) ctx.io.out(STATUS_LINE);
}

/**
 * Connects this device's default CLI session (`cli`, or `WIM_NAME`) to a mesh it just created or
 * joined, then leaves it offline, not ended. A relay knows a session only once it has connected,
 * so without this a first `wim send cli@<this device>` from another device answers `unknown`
 * until this device runs `wim inbox` or `wim watch`. Now it answers `queued`, and the next
 * `wim inbox` here reads it. Like any offline session, the relay forgets it after 24 hours with
 * an empty queue. The mesh is already set up when this runs, so a failure only warns.
 */
async function registerCli(ctx: Ctx, mesh: string): Promise<void> {
  const name = nameFor(ctx, "cli");
  try {
    await ctx.finish(await ctx.session(name, { mesh }));
  } catch (error) {
    ctx.io.err(`wim: could not register ${name} with the relay (${(error as Error).message}). Until \`wim inbox\` or \`wim watch\` runs on this device, sends to ${name} here answer \`unknown\`.`);
  }
}

function deviceRows(r: Roster, config: { device: string; policy: Record<string, string> }): string[] {
  return r.devices.map((d) => {
    // This device always delivers to its own sessions; what it says is whether the text they relay is delivered too.
    const policy = d.id === config.device ? `this device (relayed text ${config.policy[d.id] === "deliver-relayed" ? "delivered" : "held"})` : (config.policy[d.id] ?? "hold");
    return `${d.name}  ${d.role}  ${d.id}  ${policy}`;
  });
}

const DEVICE_ACTIONS = ["list", "trust", "untrust", "revoke", "promote", "pending", "admit"];

async function devices(ctx: Ctx): Promise<number> {
  const [action = "list", name, code] = ctx.args.positional;
  if (!DEVICE_ACTIONS.includes(action)) throw new SetupError(`unknown devices action ${JSON.stringify(action)}\n${commandUsage("devices")!}`);
  if (action === "pending") return pending(ctx);
  if (action === "admit") return admit(ctx, name, code);
  const { files } = await ctx.mesh();
  const book = await RosterBook.open(files);
  const config = await files.loadConfig();
  if (action === "list") {
    for (const line of deviceRows(book.current, config)) ctx.io.out(line);
    const recovery = book.current.devices.filter((d) => isRecoveryName(d.name)).map((d) => d.name);
    if (recovery.length > 0) ctx.io.out(`(${recovery.join(", ")}: not a machine. It is the mesh's recovery code, an admin record that never connects, so nothing ever comes from it and its policy reads hold. Keep the code offline; \`wim recovery rotate\` replaces it.)`);
    return 0;
  }
  const trusting = action === "trust" || action === "untrust";
  const all = ctx.args.flags.get("all") === true;
  if (all && trusting && name === undefined) return trustAll(ctx, files, book.current, config, action);
  if (name === undefined || all) throw new SetupError(`usage: wim devices ${action} <name>${trusting ? " | --all" : ""}`);
  const target = book.current.devices.find((d) => d.name === name);
  if (target === undefined) throw new SetupError(`no device named ${name}`);
  if (trusting) {
    const relayed = ctx.args.flags.get("relayed") === true;
    const self = target.id === config.device;
    const level = trustLevel(action, relayed, self);
    personHere(ctx, `wim devices ${action} ${name}${relayed ? " --relayed" : ""}`);
    const lines = [...trustChange([target], config, level), ...(await releaseLines(ctx, files, book.current, config, [target], level))];
    if (!(await confirmed(ctx, lines, `${action === "trust" ? "Trust" : "Untrust"} ${name}?`))) return 1;
    ctx.io.out(self ? selfTrustLine(await setDevicePolicy(files, target.id, level)) : trustLine(name, await setDevicePolicy(files, target.id, level), relayed));
    return 0;
  }
  const s = await ctx.session("admin", { keyed: false });
  try {
    if (action === "revoke") {
      const r = await revokeDevice(s, name, ctx.io.now);
      ctx.io.out(`Revoked ${name}. The roster is now at seq ${r.seq}.`);
    } else {
      const r = await promoteDevice(s, name, ctx.io.now);
      ctx.io.out(`Promoted ${name} to admin. The roster is now at seq ${r.seq}.`);
    }
    return 0;
  } finally {
    await s.stop({ ended: true });
  }
}

/** What a trust change of this device itself did: only the text its own sessions relay changes. */
function selfTrustLine(level: Policy): string {
  return level === "deliver-relayed"
    ? "Sessions on this device now deliver to each other the text they relay (wim ci, wim bot, wim a2a, a worker's room posts here), as information only."
    : "Sessions on this device deliver each other's own messages, as always; text they relay is held again.";
}

/**
 * How many held items the new policy delivers, for the person reading the change: each session on
 * this device does it itself within seconds while it runs, and one no process runs when it next
 * starts (MeshSession reviewHeld). Nothing when it delivers nothing held.
 */
async function releaseLines(ctx: Ctx, files: MeshFiles, roster: Roster, config: MeshConfig, targets: ReadonlyArray<Roster["devices"][number]>, level: Policy): Promise<string[]> {
  const after: MeshConfig = { ...config, policy: { ...config.policy, ...Object.fromEntries(targets.map((d) => [d.id, level])) } };
  const inRoster = (id: string): boolean => roster.devices.some((d) => d.id === id);
  const rows = await listAllHeld(files, ctx.fsEnv);
  // A feed line past its bound is dropped by the same review, never delivered: left out of the count.
  const limits = heldFeedLimits(config);
  const expired = new Set([...new Set(rows.map((r) => r.sid))].flatMap((sid) => expiredFeedLines(rows.filter((r) => r.sid === sid), limits, ctx.io.now()).map((r) => `${sid} ${r.id}`)));
  const delivered = new Set(rows.filter((r) => !expired.has(`${r.sid} ${r.id}`) && policyNow(r, config, inRoster) !== "deliver" && policyNow(r, after, inRoster) === "deliver").map((r) => r.id)).size;
  return delivered === 0 ? [] : [`${delivered} message${delivered === 1 ? "" : "s"} held from ${targets.length === 1 ? "it" : "them"} now ${delivered === 1 ? "is" : "are"} then delivered too, by each session here as it runs (the breaker's hourly limits apply).`];
}

function trustLine(name: string, level: string, relayed: boolean): string {
  if (level === "hold") return `Messages from ${name} are held for approval.`;
  return relayed ? `Messages from ${name} are delivered, including text it relays from others (bots, CI, external agents).` : `Messages from ${name} are delivered; text it relays from others is still held.`;
}

/** What a policy level means for the agents here, for the person deciding it. */
const LEVEL_MEANS: Readonly<Record<string, string>> = {
  deliver: "delivered to your agents as work from a device you trust; text it relays from others is still held",
  "deliver-relayed": "delivered to your agents as work from a device you trust, including text it relays from others (bots, CI, external agents)",
  hold: "held until you approve each one",
};

/**
 * The lines a person reads before a trust change: each device's name, id and role, and its policy
 * now and after. The id is the one the device itself prints as `this device` in `wim devices list`
 * (and when it joined), so the person can check it on that device's own screen.
 */
function trustChange(targets: ReadonlyArray<Roster["devices"][number]>, config: MeshConfig, level: Policy): string[] {
  const lines = targets.map((d) => `  ${d.name}  ${d.role}  id ${d.id}  policy ${policyLevel(config, d.id)} -> ${level}`);
  if (targets.length === 1 && targets[0]!.id === config.device) {
    // Only `wim devices trust|untrust <this device>` gets here: `--all` leaves this device out.
    return [
      "Changing the inbound policy of this device itself:",
      ...lines,
      "Its own sessions always deliver to each other. This decides only the text they relay: what wim ci, wim bot, wim a2a and a worker's room posts forward from elsewhere (CI providers, a model, external agents).",
      `With ${level}, that text is ${level === "deliver-relayed" ? "delivered to the other sessions here, always as information only: it never assigns work and never starts a turn" : "held for your approval, as from any device"}.`,
    ];
  }
  return [
    `Changing the inbound policy of ${targets.length === 1 ? "this device" : `these ${targets.length} devices`}:`,
    ...lines,
    `Its messages are then ${LEVEL_MEANS[level]!}.`,
    "Check each id against `wim devices list` on that device (its line says `this device`).",
    ...(level === "hold" ? [] : ["Trust only devices you would let type into your own terminal; another person's device stays at hold."]),
  ];
}

/** `wim devices trust --all` and `untrust --all`: every device but this one (recovery records never act). */
async function trustAll(ctx: Ctx, files: MeshFiles, roster: Roster, config: MeshConfig, action: "trust" | "untrust"): Promise<number> {
  const relayed = ctx.args.flags.get("relayed") === true;
  const others = roster.devices.filter((d) => d.id !== config.device && !isRecoveryName(d.name));
  if (others.length === 0) {
    ctx.io.out("No other devices in the mesh.");
    return 0;
  }
  const level = trustLevel(action, relayed);
  personHere(ctx, `wim devices ${action} --all${relayed ? " --relayed" : ""}`);
  const lines = [...trustChange(others, config, level), ...(await releaseLines(ctx, files, roster, config, others, level))];
  if (!(await confirmed(ctx, lines, `${action === "trust" ? "Trust" : "Untrust"} all ${others.length}?`))) return 1;
  for (const d of others) ctx.io.out(trustLine(d.name, await setDevicePolicy(files, d.id, level), relayed));
  return 0;
}

/**
 * A short session as this device, so the relay hands over the join requests it queued while no
 * admin session was online; once the frames before an answer are handled, they are on disk.
 */
async function joinsSession(ctx: Ctx): Promise<MeshSession> {
  const s = await ctx.session("admin", { keyed: false });
  await s.listPeers();
  await s.settled();
  return s;
}

/** `wim devices pending`: the devices waiting to join, without their codes (the person types those). */
async function pending(ctx: Ctx): Promise<number> {
  const s = await joinsSession(ctx);
  try {
    const kept = new PendingJoins(s.mesh, ctx.fsEnv);
    const rows = await kept.list(s.roster, new Invites(s.mesh, ctx.fsEnv, ctx.io.now), ctx.io.now());
    if (s.roster.devices.find((d) => d.id === s.device.id)!.role !== "admin") ctx.io.out("This device is not an admin, so no join requests come here.");
    else if (kept.skipped.length > 0) ctx.io.out(`Saved requests that could not be read just now, and are not listed: ${kept.skipped.length}. Run this again in a moment.`);
    else if (rows.length === 0) ctx.io.out("No device is waiting to join.");
    for (const r of rows) ctx.io.out(`${r.name}  ${r.id}  asked ${new Date(r.at).toISOString()}  invite expires ${new Date(r.exp).toISOString()}${r.own ? `  (${ownAdmitLine(r.name)})` : ""}`);
    if (rows.length > 0) ctx.io.out("In your own terminal, admit one with the comparison code it shows: wim devices admit <name> <code>");
    return 0;
  } finally {
    await s.stop({ ended: true });
  }
}

/** `wim devices admit <name> <code>`: the person admits a waiting device by the code it shows. */
async function admit(ctx: Ctx, name: string | undefined, code: string | undefined): Promise<number> {
  if (name === undefined || code === undefined) throw new SetupError("usage: wim devices admit <name> <code>");
  if (!canConfirm(ctx.env, ctx.io)) throw new SetupError(`run \`wim devices admit\` in your own terminal: admitting a device is the person's decision, and ${noPerson(ctx)}`);
  const s = await joinsSession(ctx);
  try {
    const decision = await admitPending(s, name, code, ctx.io.now);
    if (decision.outcome !== "admitted") throw new SetupError(`could not admit ${name}: ${decision.reason!}`);
    ctx.io.out(`Admitted ${name}. The new device finishes joining when \`wim join\` runs there (it may be waiting already).`);
    ctx.io.out(admittedTrust(decision));
    return 0;
  } finally {
    await s.stop({ ended: true });
  }
}

const PEER_ACTIONS = ["list", "forget", "unforget"];

async function peers(ctx: Ctx): Promise<number> {
  const [action = "list", target, extra] = ctx.args.positional;
  const device = flag(ctx.args, "device");
  const usage = (): SetupError => new SetupError(`usage: ${commandUsage("peers")!}`);
  if (!PEER_ACTIONS.includes(action) || extra !== undefined) throw usage();
  const probe = ctx.args.flags.get("probe") === true;
  if (!probe && (flag(ctx.args, "timeout") !== undefined || ctx.args.flags.get("json") === true)) throw new SetupError("--timeout and --json go with --probe");
  if (probe && action !== "list") throw usage();
  if (action === "unforget") {
    if (target === undefined || device !== undefined) throw usage();
    return unforget(ctx, target);
  }
  if (action === "forget") {
    if ((target === undefined) === (device === undefined)) throw usage();
    // An agent could hide a peer from the person: forgetting is the person's (design.md).
    const agent = agentEnv(ctx.env);
    if (agent !== undefined) throw new SetupError(personOnly(`${agent} is set: forgetting a session hides it from the person's lists, so it is the person's`, `wim peers forget ${target ?? `--device ${device!}`}`));
  } else if (target !== undefined || device !== undefined) throw usage();
  const waitMs = probe ? probeWait(ctx) : 0;
  const s = await ctx.session(nameFor(ctx, "cli"));
  try {
    const all = await s.listPeers({ lines: agentEnv(ctx.env) === undefined });
    const list = new ForgottenList(s.mesh.forgottenPath, s.mesh.env, ctx.io.now);
    if (action === "forget") return await forget(ctx, s, list, all, target, device);
    const forgotten = await list.read();
    const everything = ctx.args.flags.get("all") === true;
    const rows = everything ? all : all.filter((p) => !isStalePeer(p, ctx.io.now()) && !isForgotten(p, forgotten));
    if (probe) return await printRollCall(ctx, s, rows.filter((p) => p.address !== s.address), waitMs);
    if (rows.length === 0) ctx.io.out("No other sessions.");
    for (const p of rows) ctx.io.out(isForgotten(p, forgotten) ? `${peerLine(p)}  forgotten` : peerLine(p));
    const gone = all.filter((p) => isForgotten(p, forgotten)).length;
    const stale = all.length - rows.length - (everything ? 0 : gone);
    if (stale > 0) ctx.io.out(`(${stale} long-offline session(s) without a card hidden; --all shows them)`);
    if (!everything && gone > 0) ctx.io.out(`(${gone} forgotten session(s) hidden; --all shows them, wim peers unforget <name@device | device> brings one back)`);
    return 0;
  } finally {
    await ctx.finish(s);
  }
}

/** The wait of a probe or a ping: --timeout, PROBE.minS to PROBE.cliMaxS seconds, PING.waitMs by default. */
function probeWait(ctx: Ctx): number {
  const ms = parseDuration(flag(ctx.args, "timeout") ?? `${PING.waitMs}`);
  if (ms < PROBE.minS * 1000 || ms > PROBE.cliMaxS * 1000) throw new SetupError(`--timeout takes ${PROBE.minS}s to ${PROBE.cliMaxS}s`);
  return ms;
}

/**
 * `wim peers --probe`: pings every listed session in one send and prints each one answered,
 * silent or unknown (ping.ts), or the same rows as JSON. Exit 0 when every one answered.
 */
async function printRollCall(ctx: Ctx, s: MeshSession, peers: readonly PeerRow[], waitMs: number): Promise<number> {
  const rows = await s.rollCall(probeTargets(peers), waitMs);
  if (ctx.args.flags.get("json") === true) ctx.io.out(JSON.stringify({ v: 1, from: s.address, timeout_ms: waitMs, rows }));
  else if (rows.length === 0) ctx.io.out("No other sessions to probe.");
  else for (const line of probeReport(rows, s.address, waitMs)) ctx.io.out(line);
  return rows.every((r) => r.state === "answered") ? 0 : 1;
}

/** `wim peers forget <name@device>` or `--device <name>`: hides offline sessions from this device's lists (forgotten.ts). */
async function forget(ctx: Ctx, s: MeshSession, list: ForgottenList, all: PeerRow[], target: string | undefined, device: string | undefined): Promise<number> {
  if (target !== undefined) {
    const row = sessionToForget(all, target, s.address);
    await list.forget([row], all);
    for (const line of sessionForgotLines(row.address)) ctx.io.out(line);
    return 0;
  }
  const me = s.roster.devices.find((d) => d.id === s.device.id)!.name;
  const plan = deviceToForget(all, device!, s.roster.devices.map((d) => d.name), me);
  await list.forget(plan.offline, all, true);
  for (const line of deviceForgotLines(device!, plan)) ctx.io.out(line);
  return 0;
}

/** `wim peers unforget <name@device | device>`: lists them again. Needs no relay: it only changes this device's file. */
async function unforget(ctx: Ctx, target: string): Promise<number> {
  const { files } = await ctx.mesh();
  const back = await new ForgottenList(files.forgottenPath, files.env, ctx.io.now).unforget(target);
  ctx.io.out(back.length === 0 ? `Nothing forgotten under ${sanitizeForDisplay(target)}.` : `Listed again: ${back.join(", ")}.`);
  return 0;
}

/** What `routed` and `queued` mean, said where a send's statuses are shown. Neither means read. */
export const SENT_MEANING: Readonly<Record<string, string>> = {
  routed: "handed to a live session; not yet taken or read",
  queued: "that session is offline; the relay keeps it 24 h",
  held: "that session's loop breaker holds this device's messages for now; the line below says until when",
};

/** The longest `wim send --wait`. */
export const WAIT_MAX_MS = 3_600_000;

/** One recipient's receipt for a person: what its client did with the message. `read` is advisory, never proof that a person read it. */
export function receiptLine(to: string, status: string, id: string): string {
  switch (status) {
    case "delivered":
      return `${to}: delivered (the session took it; that does not mean anyone read it)`;
    case "held":
      return `${to}: held for the approval of that device's person. It is not delivered until they approve it there: ${approveThere(id)}`;
    case "refused":
      return `${to}: refused by that device's inbound policy`;
    case "expired":
      return `${to}: expired (no session took it within 24 hours)`;
    case "read":
      return `${to}: read (put in front of that session's agent; advisory, not proof that anyone acted on it)`;
    default:
      return `${to}: ${sanitizeForDisplay(status)}`;
  }
}

/** Where the person on the receiving device approves a held message. */
const approveThere = (id: string): string => `/wim in Claude Code, the Held view in VS Code, or \`wim held approve ${id}\``;

/**
 * A `held` receipt in `wim send --wait`. With a running `pause` from that session, the hold is its
 * loop breaker's, and the line is the one a `held` send row prints (heldSendLine): a trusted
 * device's cool-down delivers by itself at its end, any other pause waits for the person. With
 * none, the message waits for the person there (an inbound policy hold).
 */
export function heldWaitLine(to: string, id: string, b: HeldBreaker | undefined): string {
  if (b === undefined) return receiptLine(to, "held", id);
  return `${heldSendLine(to, b)} Its person can approve it sooner: ${approveThere(id)}`;
}

/**
 * How long `--wait` gives a `pause` to follow a `held` receipt before it reads the hold as one
 * that waits for the person: the receiving client sends the receipt as it holds the message, and
 * the `pause` after it.
 */
export const PAUSE_GRACE_MS = 2000;

/** The receipt each address has, its last one counting (a `held` one can be followed by `delivered`). */
function lastReceipts(receipts: ReadonlyArray<{ to: string; status: string }>): Map<string, string> {
  return new Map(receipts.map((r) => [r.to, r.status]));
}

/** A receipt nothing follows. `held` is not one: the person there may approve it, and `delivered` comes then. */
const isFinal = (status: string | undefined): boolean => status !== undefined && status !== "held";

/**
 * Waits until every address in `wanted` has a final receipt, `ms` passes or the person stops the
 * command; returns the last receipt of each address that has one. `onHeld` hears of each address
 * once, the first time it is held, so the person sees why the wait goes on.
 */
async function waitForReceipts(
  ctx: Ctx,
  read: () => Promise<ReadonlyArray<{ to: string; status: string }>>,
  wanted: readonly string[],
  ms: number,
  pause: (to: string) => Promise<HeldBreaker | undefined>,
  onHeld: (to: string, b: HeldBreaker | undefined) => void,
): Promise<Map<string, string>> {
  // By a clock that setting the time does not move, as every wait here.
  const until = performance.now() + ms;
  const told = new Set<string>();
  const heldAt = new Map<string, number>();
  for (;;) {
    const got = lastReceipts(await read());
    for (const to of wanted.filter((a) => got.get(a) === "held" && !told.has(a))) {
      if (!heldAt.has(to)) heldAt.set(to, performance.now());
      const b = await pause(to);
      // Said once the pause is known, or once it has had time to come.
      if (b === undefined && performance.now() - heldAt.get(to)! < PAUSE_GRACE_MS) continue;
      told.add(to);
      onHeld(to, b);
    }
    if (waitedEnough(got, wanted, until, ctx.io.signal)) return got;
    await new Promise((r) => setTimeout(r, 100));
  }
}

function waitedEnough(got: ReadonlyMap<string, string>, wanted: readonly string[], until: number, signal: AbortSignal): boolean {
  return wanted.every((to) => isFinal(got.get(to))) || performance.now() > until || signal.aborted;
}

async function send(ctx: Ctx): Promise<number> {
  const [to, ...words] = ctx.args.positional;
  if (to === undefined || words.length === 0) throw new SetupError("usage: wim send <to> <text...>");
  const name = nameFor(ctx, "cli");
  const text = words.join(" ");
  if (ctx.args.flags.get("wait") === true) throw new SetupError("--wait needs a value: a duration such as 30s");
  const waitText = flag(ctx.args, "wait");
  const waitMs = waitText === undefined ? undefined : parseDuration(waitText);
  if (waitMs !== undefined && (waitMs === 0 || waitMs > WAIT_MAX_MS)) throw new SetupError("--wait takes a duration from 1ms to 1h, such as 30s");
  const waitsIdle = ctx.args.flags.get("wait-idle") === true;
  if (waitsIdle && waitMs !== undefined) throw new SetupError("--wait waits for receipts and --wait-idle for the sessions to finish: use one");
  if (!waitsIdle && ctx.args.flags.has("timeout")) throw new SetupError("--timeout goes with --wait-idle");
  const idle = waitsIdle ? idleOptions(ctx, to) : undefined;
  // The one place the secrets check can be skipped: a person, at this command line, for one send.
  // Not an agent, and not a pipe: the same rule as showing a recovery code (SECURITY-MODEL 7.4).
  const allowSecrets = ctx.args.flags.get("allow-secret") === true;
  const notHere = allowSecrets ? notAPerson(ctx.env, ctx.io.isTTY) : undefined;
  if (notHere !== undefined) {
    throw new SetupError(`--allow-secret is only for a person at their own terminal: ${personOnly(notHere, `wim send ${to} <text> --allow-secret`)}`);
  }
  const { files } = await ctx.mesh();
  // The override is never handed over: it would travel in a file any process of this user can write.
  const watcher = allowSecrets ? undefined : await liveWatcher(files, name, ctx.fsEnv);
  // The notice comes to the session that armed it, so the wait needs this one to itself.
  if (idle !== undefined && watcher !== undefined) {
    throw new SetupError(`a \`wim watch\` is reading as ${name} on this device, and --wait-idle needs a session of its own to hear the notice: use --as <name>`);
  }
  // Offline after the command, not ended: replies queue for the next `wim watch` or `wim inbox` with this name.
  const s = watcher === undefined ? await ctx.session(name, { sends: true }) : undefined;
  const waiter = idle === undefined ? undefined : new IdleWait(ctx, s!, idle);
  try {
    // Armed before the message goes, so a session that finishes at once is not missed; a watch
    // that cannot be armed (this session's own address, the limit) sends nothing.
    const refused = await waiter?.arm();
    if (refused !== undefined) return refused;
    let out: SendAnswer;
    let receipts: () => Promise<ReadonlyArray<{ to: string; status: string }>>;
    if (watcher !== undefined) {
      // A `wim watch` holds this name: it sends, so replies come back to where the person reads.
      // Its receipts are recorded in its history: only what is written there after this point is read.
      const h = new History(watcher.historyPath, ctx.io.now);
      const from = await h.size();
      const answered = await handOver(ctx, watcher, { to, text });
      if (answered === undefined) {
        // Not a failure: the message may have gone out. Saying so keeps the person from resending it.
        ctx.io.out(`The running \`wim watch\` took the send but did not report back in time, so whether it went out is unknown. Check \`wim history --session ${name}\` before sending it again.`);
        return 3;
      }
      out = answered;
      receipts = () => h.receiptsFrom(answered.id, from);
    } else {
      const sent = await s!.send(to, text, allowSecrets ? { allowSecrets: true } : {});
      const live = [...s!.peers.values()].filter((p) => p.status !== "offline");
      out = { ...sent, live: live.map((p) => p.address), claude: live.filter((p) => p.kind === "claude-code").map((p) => p.address) };
      receipts = async () => s!.receipts.get(sent.id) ?? [];
    }
    for (const r of out.results) {
      const hint = r.status === "unknown" ? closestAddress(r.to, out.live) : undefined;
      const meaning = SENT_MEANING[r.status];
      ctx.io.out(`${r.to}: ${r.status}${meaning === undefined ? "" : ` (${meaning})`}${hint === undefined ? "" : ` (did you mean ${hint}?)`}`);
      if (r.status === "held") ctx.io.out(`  ${heldSendLine(r.to, r.breaker)}`);
      const checks = out.standby?.find((x) => x.to === r.to);
      if (checks !== undefined) ctx.io.out(`  ${standbyNote(checks.to, checks.every)}`);
      // Queued for a terminal inbox (cli@X) that nobody reads now, while a Claude tab on X is live:
      // the person most likely meant the tab, whose address is <folder>@X.
      if (r.status === "queued") {
        const device = r.to.slice(r.to.indexOf("@") + 1);
        const tabs = (out.claude ?? []).filter((a) => a !== r.to && a.endsWith(`@${device}`));
        if (tabs.length > 0) ctx.io.out(`  live on ${device} now: ${tabs.map((a) => `${a} (claude-code)`).join(", ")}`);
      }
    }
    // A device with no current prekey (SPEC section 6b) made the whole send v0.1 (the window), or
    // was skipped (this device refuses v0.1 boxes).
    const note = prekeyNote(out);
    if (note !== undefined) ctx.io.out(note);
    ctx.io.out(`id ${out.id}`);
    const took = out.results.filter((r) => accepted(r.status)).map((r) => r.to);
    const code = took.length === out.results.length ? 0 : 1;
    if (took.length === 0) return code;
    if (waiter !== undefined) {
      // The send's own failure (a recipient not taken) stands when every watch still finished.
      return Math.max(code, await waiter.wait());
    }
    if (waitMs === undefined) {
      ctx.io.out("Neither routed nor queued means it was read. `wim send --wait 30s` waits for each recipient's receipt.");
      return code;
    }
    ctx.io.out(`Waiting up to ${waitText!} for receipts (Ctrl-C stops waiting; the message stays sent)...`);
    // The pauses this device was told of, by any of its sessions (a watch's included).
    const paused = new PausedBy(files.pausedByPath, ctx.fsEnv, ctx.io.now);
    const pause = async (a: string): Promise<HeldBreaker | undefined> => pauseFrom(await paused.active(), a);
    const got = await waitForReceipts(ctx, receipts, took, waitMs, pause, (a, b) => ctx.io.out(`${heldWaitLine(a, out.id, b)}. Still waiting for it to be delivered...`));
    return reportReceipts(ctx, out, took, got, code, await pausesOf(took, got, pause));
  } finally {
    waiter?.close();
    if (s !== undefined) {
      await ctx.finish(s);
      await ctx.sayWhere(s, name);
    }
  }
}

/** The running pause of each waited-for recipient still held. */
async function pausesOf(took: readonly string[], got: ReadonlyMap<string, string>, pause: (to: string) => Promise<HeldBreaker | undefined>): Promise<Map<string, HeldBreaker>> {
  const out = new Map<string, HeldBreaker>();
  for (const to of took.filter((a) => got.get(a) === "held")) {
    const b = await pause(to);
    if (b !== undefined) out.set(to, b);
  }
  return out;
}

/**
 * Prints each waited-for recipient's receipt, or what is known without one. The exit code is the
 * send's (0 when every recipient was routed or queued), or 1 when a receipt says refused or
 * expired. Still held when the wait ends is not a failure: the message waits for a person there.
 */
function reportReceipts(ctx: Ctx, out: SendAnswer, took: readonly string[], got: ReadonlyMap<string, string>, code: number, pauses: ReadonlyMap<string, HeldBreaker>): number {
  const statusOf = new Map(out.results.map((r) => [r.to, r.status]));
  for (const to of took) {
    const status = got.get(to);
    const b = pauses.get(to);
    if (status === "held" && b !== undefined) ctx.io.out(`${heldSendLine(to, b)} The wait ended first, so it is not delivered yet.`);
    else if (status === "held") ctx.io.out(`${to}: still held for the approval of that device's person when the wait ended, so not delivered yet`);
    else if (status !== undefined) ctx.io.out(receiptLine(to, status, out.id));
    else ctx.io.out(`${to}: no receipt yet (still ${statusOf.get(to)}: ${SENT_MEANING[statusOf.get(to)!]})`);
  }
  return [...got.values()].some((st) => st === "refused" || st === "expired") ? 1 : code;
}

/** Exit codes of `wim wait-idle` and `wim send --wait-idle` (docs/peers.md, scripts). */
export const WAIT_IDLE_EXIT = { finished: 0, refused: 1, timeout: 2 } as const;

/** What a `wim wait-idle` waits for: session addresses, all of them or any one, for how long. */
type IdleOptions = { addresses: string[]; any: boolean; json: boolean; timeoutMs: number; timeoutText: string };

/** Reads `<address,...>`, `--any`, `--json` and `--timeout` (at most 12 hours, the life of a watch). */
function idleOptions(ctx: Ctx, list: string): IdleOptions {
  const addresses = MeshSession.parseTo(list);
  const bad = addresses.filter((a) => !sessionAddressSchema.safeParse(a).success);
  if (bad.length > 0) throw new SetupError(`a session's finished notice is for name@device addresses only, not ${bad.join(", ")}`);
  const timeoutText = flag(ctx.args, "timeout") ?? "12h";
  const timeoutMs = parseDuration(timeoutText);
  if (timeoutMs === 0 || timeoutMs > LIMITS.idleNoticeLifetimeMs) throw new SetupError("--timeout takes a duration from 1ms to 12h (a watch lapses 12 hours after it is armed), such as 30m");
  return { addresses, any: ctx.args.flags.get("any") === true, json: ctx.args.flags.get("json") === true, timeoutMs, timeoutText };
}

/** What a finished notice's `why` says, in words. */
const IDLE_WHY: Readonly<Record<string, string>> = {
  idle: "it reported the end of a turn",
  ended: "it ended",
  offline: "it has been offline for 60 seconds",
};

/**
 * One wait for finished notices in a CLI session (design section 2.4): it listens before it arms,
 * so no notice is missed, then prints one line per notice. The session reconnects by itself, and
 * the client re-sends an arm not yet at the relay at the next `ready` (a relay keeps a notice that
 * fired while this session was offline for that `ready`), so a dropped connection does not end
 * the wait. Any notice for an armed address ends its wait, a quiet one too (one that may not start
 * an agent turn): the line says it was quiet. Notices also stay in the session's inbox.
 */
class IdleWait {
  private readonly ends: WatchEnd[] = [];
  private readonly pending = new Set<string>();
  /** When each of this wait's watches lapses: an idle notice that closed another watch is an older wait's. */
  private readonly until = new Map<string, number>();
  private readonly onEnd = (e: WatchEnd): void => void this.ends.push(e);

  private readonly ctx: Ctx;
  private readonly s: MeshSession;
  private readonly o: IdleOptions;

  constructor(ctx: Ctx, s: MeshSession, o: IdleOptions) {
    this.ctx = ctx;
    this.s = s;
    this.o = o;
    s.on("watch", this.onEnd);
  }

  close(): void {
    this.s.off("watch", this.onEnd);
  }

  private line(text: string, json: Record<string, unknown>): void {
    this.ctx.io.out(this.o.json ? JSON.stringify(json) : text);
  }

  /**
   * Arms every address: undefined when the wait goes on (every address armed, or, with --any, at
   * least one), else the exit code once each refusal is said. Without --any, its own address
   * refuses the whole wait before anything is armed.
   */
  async arm(): Promise<number | undefined> {
    const me = this.s.address;
    if (this.o.addresses.includes(me)) {
      this.line(`${me}: not watched: this command runs as ${me}, and a session never watches itself. Run it as another session with --as <name>.`, { of: me, end: "refused", code: "self" });
      if (!this.o.any) return WAIT_IDLE_EXIT.refused;
    }
    const wanted = this.o.addresses.filter((a) => a !== me);
    if (wanted.length === 0) return WAIT_IDLE_EXIT.refused;
    // A notice the relay kept for an older arm of this session comes right after `ready`. One
    // answer from the relay first, so that notice closes the older watch before this wait renews
    // it (the `until` check in wait() then passes it over). Offline, the wait arms all the same.
    await this.s.listPeers().catch(() => undefined);
    const armed = await this.s.notifyWhenIdle(wanted);
    for (const w of armed.watching) {
      this.pending.add(w.to);
      this.until.set(w.to, w.until);
    }
    const missed = wanted.filter((a) => !this.pending.has(a));
    for (const of of missed) this.line(`${of}: not watched: ${armed.note!}`, { of, end: "refused", code: "local", note: armed.note });
    return missed.length === 0 || (this.o.any && this.pending.size > 0) ? undefined : WAIT_IDLE_EXIT.refused;
  }

  /** Waits for the notices: 0 when every address (or one, with --any) has one, 1 on a refusal, 2 on the timeout. */
  async wait(): Promise<number> {
    const { ctx, o } = this;
    const all = o.any ? "any of" : "each of";
    if (!o.json) ctx.io.out(`Waiting up to ${o.timeoutText} for ${all} ${[...this.pending].join(", ")} to finish (Ctrl-C stops waiting). A finished notice is the relay's word that a turn ended, not proof the work is done.`);
    // By both clocks, whichever gets there first: the time may be set back, and the steady one may
    // stand still while the machine sleeps.
    const deadline = ctx.io.now() + o.timeoutMs;
    const until = performance.now() + o.timeoutMs;
    let unnamed = 0;
    for (;;) {
      for (const e of this.ends.splice(0)) {
        // An address of an older wait of this session, which the client armed again at `ready`.
        // An idle notice that closed a watch this wait did not arm (an older wait's, kept by the
        // relay while this session was offline) says nothing about the turn this wait is for, nor does a
        // lapse of one.
        if (e.of !== undefined && !this.pending.has(e.of)) continue;
        if (e.end !== "refused" && e.until !== this.until.get(e.of!)) continue;
        if (e.end === "lapsed") {
          // No notice comes for it any more: the clock was set on, or the machine slept.
          if (!o.any || this.pending.size === 1) return this.timedOut();
          this.pending.delete(e.of!);
          continue;
        }
        if (e.end === "idle") {
          const why = e.why === undefined ? "it is idle or has ended" : IDLE_WHY[e.why]!;
          const quiet = e.quiet ? " (a quiet notice: it would not start an agent turn, as that device is not trusted, is paused, or is past the loop breaker's limits)" : "";
          this.line(`${e.of!}: finished: ${why}${quiet}`, { of: e.of, end: "idle", ...(e.why === undefined ? {} : { why: e.why }), quiet: e.quiet });
          this.pending.delete(e.of!);
          if (o.any || this.pending.size === 0) return WAIT_IDLE_EXIT.finished;
          continue;
        }
        const why = armRefusedWhy(e.code!);
        if (e.of === undefined) {
          // An older relay that does not say which arm it refused.
          this.line(`one of ${[...this.pending].join(", ")}: not watched: ${why} (the relay did not say which)`, { end: "refused", code: e.code });
          unnamed += 1;
        } else {
          this.line(`${e.of}: not watched: ${why}`, { of: e.of, end: "refused", code: e.code });
          this.pending.delete(e.of);
        }
        if (!o.any || unnamed >= this.pending.size) return WAIT_IDLE_EXIT.refused;
      }
      if (ctx.io.signal.aborted) return STOPPED;
      if (ctx.io.now() >= deadline || performance.now() >= until) return this.timedOut();
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  private timedOut(): number {
    this.line(`no finished notice within ${this.o.timeoutText} for ${[...this.pending].join(", ")}`, { end: "timeout", waiting: [...this.pending] });
    return WAIT_IDLE_EXIT.timeout;
  }
}

/**
 * `wim wait-idle`: arms a finished notice for each address in a session of its own, and waits
 * (design section 2.4). `wim wait-idle --now`, which answers at once from presence, comes with
 * the client half of the relay change (N4), not here.
 */
async function waitIdle(ctx: Ctx): Promise<number> {
  const [list, ...extra] = ctx.args.positional;
  if (list === undefined || extra.length > 0) throw new SetupError(`usage: ${commandUsage("wait-idle")!}`);
  const o = idleOptions(ctx, list);
  const name = nameFor(ctx, "cli");
  const s = await ctx.session(name, { sends: true });
  const waiter = new IdleWait(ctx, s, o);
  try {
    return (await waiter.arm()) ?? (await waiter.wait());
  } finally {
    waiter.close();
    await ctx.finish(s);
    await ctx.sayWhere(s, name);
  }
}

/**
 * `wim ping`: pings sessions, each answered by the client on the other end with a pong (SPEC
 * section 12), and prints one row per session (answered, silent or unknown, as `wim peers --probe`)
 * and one per device. A pong proves both directions, encryption included. `--all` pings every
 * session the relay lists as connected; one it does not is never pinged, so no ping waits in a queue.
 */
async function ping(ctx: Ctx): Promise<number> {
  const all = ctx.args.flags.get("all") === true;
  const named = ctx.args.positional[0];
  if (all === (named !== undefined)) throw new SetupError("usage: wim ping <address,...> | --all");
  const waitMs = probeWait(ctx);
  const s = await ctx.session("ping", { keyed: false });
  try {
    const live = (await s.listPeers()).filter((p) => p.address !== s.address);
    const listed = probeTargets(live);
    const targets = all ? listed.filter((t) => t.connected) : MeshSession.parseTo(named!).map((a) => listed.find((t) => t.address === a) ?? { address: a, connected: true });
    if (targets.length === 0) {
      ctx.io.out("No other connected sessions to ping.");
      return 0;
    }
    const rows = await s.rollCall(targets, waitMs);
    for (const line of pingReport(rows, s.address, waitMs)) ctx.io.out(line);
    return rows.every((r) => r.state === "answered") ? 0 : 1;
  } finally {
    await s.stop({ ended: true });
  }
}

/** What a send reports: `live` addresses suggest one for an unknown address; `claude` are the live Claude Code tabs. */
type SendAnswer = { id: string; results: SendRow[]; live: string[]; claude?: string[]; unprotected?: string[]; no_prekey?: string[]; standby?: Standby[] };

/**
 * Hands a send to the live watcher through its control directory and waits for its answer.
 * Undefined when the watch took the request but did not answer in time: the outcome is unknown.
 */
async function handOver(
  ctx: Ctx,
  watcher: SessionFiles,
  request: { to: string; text: string },
): Promise<SendAnswer | undefined> {
  const id = ulid(ctx.io.now());
  await writeAtomic(pathJoin(watcher.controlDir, `send-${id}.json`), JSON.stringify(request), ctx.fsEnv);
  const answerPath = pathJoin(watcher.controlDir, `send-${id}.done.json`);
  const until = performance.now() + (ctx.io.handoverMs ?? 15_000);
  for (;;) {
    const answer = (await whileBusy(() => readJson(answerPath), ctx.fsEnv.platform)) as
      | (SendAnswer & { ok: boolean; error?: string })
      | undefined;
    if (answer !== undefined) {
      // Left for the watch to clear later if it cannot go now.
      await tryRemove(answerPath, ctx.fsEnv);
      if (!answer.ok) throw new ClientError(answer.error!, "refused");
      // A watch from before `claude` existed names no live tabs.
      return { id: answer.id, results: answer.results, live: answer.live, claude: answer.claude, unprotected: answer.unprotected, no_prekey: answer.no_prekey, standby: answer.standby };
    }
    if (performance.now() > until) {
      const requestPath = pathJoin(watcher.controlDir, `send-${id}.json`);
      // The watch removes the request as it takes it, so a request still there was never taken.
      // Withdrawn by removing it; one that cannot be removed was taken, or is being taken just now.
      if (await tryTake(requestPath, ctx.fsEnv)) {
        throw new SetupError(
          "the running `wim watch` did not take the send. Is it still connected? Restart it if it is stuck.",
        );
      }
      return undefined;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** `print`, or `out` where the terminal has none: that one says nothing of a refused line. */
const printer = (io: CliIO): NonNullable<CliIO["print"]> => io.print ?? ((line) => (io.out(line), Promise.resolve(true)));

/** How long a command that ends waits for the line it is still writing. */
const LAST_LINE_MS = 500;

/**
 * What a command that writes until it is stopped needs: it stops too once stdout refuses a line.
 * `settled` waits for the last line, but not for long: a stopped output may never take it.
 */
function lineWriter(io: CliIO): { write: (line: string) => Promise<boolean>; signal: AbortSignal; settled: () => Promise<void> } {
  const print = printer(io);
  const refused = new AbortController();
  let last: Promise<unknown> = Promise.resolve();
  return {
    write: (line) => {
      const taken = print(line).then((took) => (took || refused.abort(), took));
      last = taken;
      return taken;
    },
    signal: AbortSignal.any([io.signal, refused.signal]),
    settled: () =>
      new Promise((resolve) => {
        const timer = setTimeout(resolve, LAST_LINE_MS);
        void last.then(() => (clearTimeout(timer), resolve()));
      }),
  };
}

/** What a write fails with once nobody reads the output any more. */
const READER_GONE = new Set(["EPIPE", "EOF", "ECONNRESET"]);

/** The exit code of a command that stopped writing: 1, and the reason, unless its reader just went away. */
function outputResult(io: CliIO): number {
  const error = io.outputError?.() as NodeJS.ErrnoException | undefined;
  if (error === undefined || READER_GONE.has(String(error.code))) return 0;
  io.err(`wim: the output could not be written: ${error.message}`);
  return 1;
}

async function watch(ctx: Ctx): Promise<number> {
  const name = nameFor(ctx, "cli");
  const { files } = await ctx.mesh();
  if ((await liveWatcher(files, name, ctx.fsEnv)) !== undefined) {
    throw new SetupError(`a \`wim watch\` is already reading as ${name} on this device; use --as <name> for another`);
  }
  if ((await liveHolder(files, name, ctx.fsEnv)) !== undefined) throw new SetupError(busyName(name));
  const s = await ctx.session(name, { own: true, card: true, handover: true });
  const { write, signal, settled } = lineWriter(ctx.io);
  // One line at a time: what waited first, then what arrives. Each is read once stdout took it, so
  // what a closed or stopped output did not show stays unread, and nothing later passes it.
  let marking: Promise<unknown> = Promise.resolve();
  let over = false;
  const mark = (item: SpoolItem): void => {
    const marked = s.markRead([item]);
    marking = Promise.allSettled([marking, marked]).then(() => undefined);
    // Nobody handles this one, so a mark that fails is reported as any stray rejection is.
    void marked.then(() => undefined);
  };
  const show = (line: string, item?: SpoolItem): Promise<void> =>
    signal.aborted ? Promise.resolve() : write(line).then((took) => void (took && !over && item !== undefined && mark(item)));
  let waited = 0;
  let queue = s.inbox(true).then(async (items) => {
    // An item that arrives during this read comes as an event too.
    waited = Math.max(0, ...items.map((i) => i.cursor));
    for (const item of items) await show(sanitizeForDisplay(item.rendered), item);
  });
  const live = (line: string, item: SpoolItem): void => {
    queue = queue.then(() => (item.cursor <= waited ? undefined : show(line, item)));
  };
  const watching = (queue = queue.then(() => show(`Watching as ${s.address} (Ctrl-C to stop).`)));
  // A message comes as its item first, in the same turn.
  let arrived: SpoolItem;
  s.on("item", (item: SpoolItem) => {
    arrived = item;
    if (item.kind === "notice") live(sanitizeForDisplay(item.rendered), item);
  });
  // An agent that runs this reads each message in its frame, as from its inbox, never bare text.
  const agent = agentEnv(ctx.env) !== undefined;
  s.on("message", (m: Inbound) => live(agent ? sanitizeForDisplay(arrived.rendered) : renderForPerson(m), arrived));
  try {
    // Stopping waits for the line being written only so long: the output may take nothing more. A
    // line it takes after that is not marked, since the session is closing, and is shown again.
    const stopped = ctx.untilStopped(signal);
    await Promise.race([watching, stopped]);
    await stopped;
    await settled();
    over = true;
    await marking;
    return outputResult(ctx.io);
  } finally {
    await s.stop();
  }
}

/**
 * `wim events --json`: JSON lines for a local UI (docs/events.md). The process is a session of
 * its own, like `wim watch`: a card and its name back on restart. It takes no handed-over sends:
 * those are for `wim watch`, and the UI sends through its own requests.
 */
async function events(ctx: Ctx): Promise<number> {
  if (ctx.args.flags.get("json") !== true) throw new SetupError("usage: wim events --json [--as <name>]");
  const name = nameFor(ctx, "vscode");
  const envKind = ctx.env["WIM_KIND"];
  const agent = agentEnv(ctx.env);
  const { settled, ...out } = lineWriter(ctx.io);
  // A device in no mesh yet: the UI can join one (setup mode); any other problem is said as usual.
  if ((await ctx.home.loadDevice()) === undefined || (await ctx.home.meshIds()).length === 0) {
    const io = ctx.io;
    await runSetupEvents({ home: ctx.home, defaultName: toName(io.hostname, "device"), dialer: ctx.dialer, version: VERSION, ...out, input: io.stdin, now: io.now, fetch: io.fetch, platform: io.platform, ...(agent === undefined ? {} : { agent }) });
    await settled();
    return outputResult(io);
  }
  const o = await ctx.sessionOptions(name, isName(envKind) ? envKind : "vscode", true);
  const s = await MeshSession.open({ ...o, sessionKey: `events:${name}` });
  try {
    const signer = { root: ctx.home.root, env: ctx.home.env, signPub: o.device.keyring.signPub };
    const decide = decider(signer);
    const ciChange = (req: CiChangeRequest, stop?: AbortSignal): Promise<SignedRules> => requestCiChange(signer, req, stop);
    await runEvents({ session: s, mesh: o.mesh, env: ctx.fsEnv, device: o.device, version: VERSION, ...out, input: ctx.io.stdin, now: ctx.io.now, decide, ciChange, fetch: ctx.io.fetch, board: () => readBoardSettings(ctx.home.root), ...(agent === undefined ? {} : { agent }) });
    await settled();
    return outputResult(ctx.io);
  } finally {
    await s.stop();
  }
}

/**
 * `wim inbox`: what arrived for this CLI session while nothing was watching. At a terminal each
 * item is marked read once stdout took it, so what a closed output cut off stays unread. When
 * stdout is not a terminal (a pipe or a file) nothing is marked, as with `--peek`: a pipe's buffer
 * hides how much the reader took, so `wim inbox | head` could cut an item part-way and still have
 * it count as read (issue #33). `--mark-read` marks what was printed anyway.
 */
async function inbox(ctx: Ctx): Promise<number> {
  if (ctx.args.flags.get("peek") === true && ctx.args.flags.get("mark-read") === true) {
    throw new SetupError("--peek marks nothing and --mark-read marks what is printed: use one");
  }
  // As Ctx.session names it, so that what was kept beside it is found too.
  const name = sessionName(nameFor(ctx, "cli"), "cli");
  const { files } = await ctx.mesh();
  try {
    return await readInbox(ctx, name, files);
  } finally {
    await ctx.sayKept(name, files);
  }
}

async function readInbox(ctx: Ctx, name: string, files: MeshFiles): Promise<number> {
  if ((await liveWatcher(files, name, ctx.fsEnv)) !== undefined) {
    ctx.io.out(`A \`wim watch\` is reading as ${name} on this device: its output shows what arrives.`);
    return 0;
  }
  const s = await ctx.session(name, { own: true }).catch((error: unknown) => {
    if (error instanceof NameBusy) return undefined;
    throw error;
  });
  if (s === undefined) {
    ctx.io.out(`${busyName(name)}.`);
    return 3;
  }
  try {
    // A round trip makes the relay hand over its queue first; then let it be processed.
    await s.listPeers();
    await s.settled();
    return await showInbox(ctx, s, await s.inbox(true));
  } finally {
    await ctx.finish(s);
  }
}

/** The part of `wim inbox` after its awaits, kept synchronous (see printEach). */
function showInbox(ctx: Ctx, s: MeshSession, items: readonly SpoolItem[]): Promise<number> {
  if (items.length === 0) ctx.io.out(`Nothing new for ${s.address}.`);
  const print = printer(ctx.io);
  const peek = ctx.args.flags.get("peek") === true;
  // Not a terminal and not asked to mark: the reader's take is unknowable, so nothing is marked.
  const unmarked = !peek && !ctx.io.isTTY && ctx.args.flags.get("mark-read") !== true;
  const mark = peek || unmarked ? () => Promise.resolve() : (item: SpoolItem) => s.markRead([item]);
  return printEach(items, print, mark).then((shown) => {
    if (unmarked && items.length > 0) ctx.io.err(unmarkedLine(items.length));
    else if (shown < items.length) ctx.io.err(`wim: the output closed after ${shown} of ${items.length} items; the other ${items.length - shown} stay unread.`);
    return outputResult(ctx.io);
  });
}

/** Said when `wim inbox` wrote to something other than a terminal and so marked nothing. */
function unmarkedLine(n: number): string {
  const [items, them] = n === 1 ? ["this item stays", "it"] : [`these ${n} items stay`, "them"];
  return `wim: stdout is not a terminal, so ${items} unread (a pipe such as \`| head\` can cut one off part-way). Run \`wim inbox\` in a terminal to read and mark ${them}, or add --mark-read to mark what this run printed.`;
}

/**
 * Prints items in order, each handed to `mark` once stdout took it, and stops at the first that
 * stdout refused. Resolves to how many were printed. Kept synchronous, the branches in callbacks:
 * V8 counts a branch that follows an await in an async function by subtraction (see
 * MeshSession.publishCard).
 */
function printEach(items: readonly SpoolItem[], print: (line: string) => Promise<boolean>, mark: (item: SpoolItem) => Promise<void>): Promise<number> {
  const [first, ...rest] = items;
  if (first === undefined) return Promise.resolve(0);
  return print(sanitizeForDisplay(first.rendered)).then((took) =>
    took
      ? mark(first)
          .then(() => printEach(rest, print, mark))
          .then((n) => n + 1)
      : 0,
  );
}

async function held(ctx: Ctx): Promise<number> {
  const [action = "list", arg] = ctx.args.positional;
  const { files } = await ctx.mesh();
  // No flag stands in for the person's typed yes (SECURITY-MODEL.md section 7.2): an agent could
  // pass one as easily as the person, so `--yes` is refused on every held command, not ignored.
  if (ctx.args.flags.has("yes")) throw new SetupError(`usage: wim held ${sanitizeForDisplay(action)} takes no --yes: no flag stands in for your typed yes at the prompt (SECURITY-MODEL.md section 7.2)`);
  if (action === "clear") return clearHeld(ctx, files, arg);
  if (ctx.args.flags.has("device")) throw new SetupError(CLEAR_USAGE);
  const from = flag(ctx.args, "from");
  const bulk = from !== undefined || ctx.args.flags.get("all") === true;
  if (bulk && (action !== "approve" && action !== "refuse")) throw new SetupError("usage: wim held approve|refuse --from <session@device | device> | --all");
  if (action === "list") {
    // Feed lines past their bound go first, in the sessions no process runs (the running ones drop their own).
    const expired = await expireOffline(files, ctx.fsEnv, ctx.io.now());
    if (expired > 0) ctx.io.out(`Dropped ${expired} held feed line${expired === 1 ? "" : "s"} that expired (${expiryText(heldFeedLimits(await files.loadConfig()))}).`);
    const rows = await listAllHeld(files, ctx.fsEnv);
    const agent = agentEnv(ctx.env);
    // The breaker's running pauses come first: a pause holds what comes next, even when nothing is held yet.
    const pauses = await listAllPauses(files, ctx.fsEnv, ctx.io.now());
    if (rows.length === 0 && pauses.length === 0) ctx.io.out("Nothing is held.");
    for (const p of pauses) ctx.io.out(`paused  ${sanitizeForDisplay(p.from)}'s device -> ${p.session}  breaker: ${pauseRule(sanitizeForDisplay(p.from), p)}; ${pauseEnd(p)}`);
    // One set per sending device (or CI rule), decided together: `wim held approve` any of its ids.
    const rules = await heldRules(files);
    for (const set of groupHeld(rows, rules)) {
      ctx.io.out(`held from ${setTitle(set.rows[0]!, rules)}: ${countText(set)}, ${spanText(set)}`);
      for (const r of set.rows) ctx.io.out(`  ${heldLine(agent === undefined ? r : { ...r, preview: NOT_FOR_AGENTS })}`);
    }
    if (agent !== undefined && rows.length > 0) ctx.io.err(notForAgents(agent, "it reaches the agent once the person approves it"));
    return 0;
  }
  if (bulk) {
    if (arg !== undefined || (from !== undefined && ctx.args.flags.get("all") === true)) throw new SetupError(`usage: wim held ${action} <id> | --from <session@device | device> | --all`);
    personHere(ctx, `wim held ${action} ${from === undefined ? "--all" : `--from ${from}`}`);
    return decideBulk(ctx, files, action as "approve" | "refuse", from === undefined ? undefined : { label: from, filter: await fromFilter(files, from) });
  }
  if (arg === undefined) throw new SetupError(`usage: wim held ${action} <${action === "resume" ? "peer" : "id"}>`);
  if (action === "approve" || action === "refuse") {
    personHere(ctx, `wim held ${action} ${arg}`);
    const all = await listAllHeld(files, ctx.fsEnv);
    const rules = await heldRules(files);
    const set = setOf(all, rules, arg);
    // Refusing what is no longer held is done already: a shell loop over `wim held list` goes on
    // after a set was refused at its first id, or an id two sessions held was listed twice.
    if (set === undefined && action === "refuse" && isUlid(arg)) {
      ctx.io.out(`${arg} is not held here now (decided already, perhaps with the rest of its set, or expired): nothing to refuse.`);
      return 0;
    }
    if (set === undefined) throw new SetupError(`no held message ${arg}`);
    if (set.ids.length === 1) return decideOne(ctx, files, action, arg, all);
    return decideSet(ctx, files, action, arg, set, rules);
  }
  if (action === "resume") {
    if (!sessionAddressSchema.safeParse(arg).success) throw new SetupError("usage: wim held resume <name@device>");
    personHere(ctx, `wim held resume ${arg}`);
    const device = arg.split("@")[1];
    const rows = await listAllHeld(files, ctx.fsEnv);
    const paused = rows.filter((r) => r.reason === "breaker" && r.from.split("@")[1] === device);
    const lines = [`Resuming ${arg} lifts the loop breaker's pause on device ${device} and releases what it held from there (${paused.length} now on disk):`, ...paused.flatMap((r) => [`  ${heldLine(r)}`, ...textLines(r, "           text  ")])];
    if (!(await confirmed(ctx, lines, `Resume ${arg}?`))) return 1;
    ctx.io.out(`Resumed ${arg}; ${await resumeSigned(ctx, files, arg, paused.map((r) => r.id))}`);
    // A policy hold can arrive while the confirmation or signer prompt is open, so count
    // what is still held now, not the snapshot taken before the prompts.
    const policy = (await listAllHeld(files, ctx.fsEnv)).filter((r) => r.reason === "policy" && r.from.split("@")[1] === device);
    if (policy.length > 0) {
      const one = policy.length === 1;
      ctx.io.out(
        `${policy.length} other item${one ? "" : "s"} from this device ${one ? "is a policy hold" : "are policy holds"}, which resume does not release: wim held approve <id> or wim held refuse <id> decides each one.`,
      );
    }
    return 0;
  }
  throw new SetupError(`unknown held action ${action}`);
}

/** This device's signer, when its keys are in it; undefined for a plaintext key file or none. */
async function signerRef(ctx: Ctx): Promise<SignerRef | undefined> {
  const file = await ctx.home.readKeyFile();
  if (file === undefined || "plain" in file) return undefined;
  return { root: ctx.home.root, env: ctx.home.env, signPub: b64u.decode(file.sealed.signPub) };
}

/**
 * The signer's decisions when this device's keys are in it: the person confirms them once more, in
 * the signer's own terminal or dialog, and only what the signer signs is decided. More ids than one
 * decision takes are asked in chunks, each confirmed. Undefined with a plaintext key file: then the
 * answer typed here is the decision, as before.
 */
async function signerDecision(ctx: Ctx, files: MeshFiles, req: Omit<DecideRequest, "mesh" | "code">): Promise<Decision[] | undefined> {
  const file = await ctx.home.readKeyFile();
  if (file === undefined || "plain" in file) return undefined;
  const size = ctx.io.decisionIds ?? MAX_DECISION_IDS;
  const chunks = idChunks(req.ids, size).length;
  const code = decisionCode();
  ctx.io.out(chunks === 1 ? "Confirm it in the signer too: its dialog, or the terminal it runs in." : `Confirm it in the signer too, in ${chunks} parts (at most ${size} each): its dialog, or the terminal it runs in.`);
  ctx.io.out(`The signer shows the code ${code}: confirm only if it does.`);
  const { mesh } = await files.loadConfig();
  const o = { root: ctx.home.root, env: ctx.home.env, signPub: b64u.decode(file.sealed.signPub) };
  return decisionsFor((ids) => requestDecision(o, { mesh, ...req, ids, code }), req.ids, size);
}

/** A resume of `peer` over the breaker holds `ids`: one per signed decision, or one without a signer. Gives the line that says what was released. */
async function resumeSigned(ctx: Ctx, files: MeshFiles, peer: string, ids: readonly string[]): Promise<string> {
  let released = 0;
  let left = 0;
  for (const decision of (await signerDecision(ctx, files, { verdict: "resume", ids: [...new Set(ids)], peer })) ?? [undefined]) {
    released += await resumeEverywhere(files, peer, ctx.fsEnv, ctx.io.now, undefined, decision, (n) => void (left += n));
  }
  const more = left === 0 ? "" : ` ${left} more queued for the running sessions to review. Tasks may still require approval.`;
  return `released ${released} held by the breaker.${more}`;
}

/**
 * The CI rules as they are, for grouping: an unreadable rules file groups every notice on its
 * own (none is decided along with another), and a session then allows nothing anyway.
 */
function heldRules(files: MeshFiles): Promise<CiRule[]> {
  return loadCiRules(files.ciRulesPath).catch(() => []);
}

/** One held item decided on its own: the only item of its set, or the person's explicit `one`. */
async function decideOne(ctx: Ctx, files: MeshFiles, action: "approve" | "refuse", arg: string, all: HeldRows): Promise<number> {
  const rows = all.filter((r) => r.id === arg);
  // Decided elsewhere while the set's prompt was open (`one` reads the held list again).
  if (rows.length === 0) throw new SetupError(`no held message ${arg}`);
  const question = action === "approve" ? `Approve it, delivering it to ${heldFor(rows)}?` : "Refuse it? It is dropped, never delivered.";
  // A CI notice held because its rule had no ids yet: approving it pins them (SPEC section 18).
  const pins = action === "approve" ? rows[0]!.ci?.pins : undefined;
  // Refused before the prompt when it cannot pin, and pinned after it on the rules as they are
  // then (another terminal may have removed or pinned the rule meanwhile). With the keys in the
  // signer, only the rules it signed can be pinned: the signer refuses any other.
  if (action === "approve" && rows.some(needsItsSession) && (await signerRef(ctx)) === undefined) throw new SetupError(ASSIGNMENT_WHERE(arg));
  const signer = pins === undefined ? undefined : await signerRef(ctx);
  const file = pins === undefined ? undefined : await readCiRulesFile(files.ciRulesPath);
  const rules = pins === undefined ? undefined : signer === undefined ? allRules(file) : signedBase(file, { signPub: signer.signPub, device: deviceIdFromSignPub(signer.signPub), mesh: (await files.loadConfig()).mesh }).signed;
  const ruleId = rows[0]!.ci?.rule;
  if (signer !== undefined && !rules!.some((r) => r.id === ruleId) && allRules(file).some((r) => r.id === ruleId)) {
    throw new SetupError(`held CI notice ${arg}: its rule is not approved in the signer yet, so approving this notice cannot pin its ids. Refuse it (wim held refuse ${arg}) and approve the rule again (wim ci list, then wim ci approve <n>): the next notice comes under the approved rule.`);
  }
  const refusal = rules === undefined ? undefined : pinRefusal(rules, ruleId!, pins!);
  if (refusal !== undefined) throw refusal;
  const details = heldDetails(rows, await files.loadConfig(), all, rules);
  // A peer's breaker hold also offers to resume its device: approving one item leaves the pause on.
  const resumable = action === "approve" && rows[0]!.reason === "breaker" && rows[0]!.ci === undefined;
  if (resumable) return approveOrResume(ctx, files, rows, all, details, question);
  if (!(await confirmed(ctx, details, question))) return 1;
  // With the keys in the signer, the pin is a change to the signed rules: the signer shows it with
  // the decision and signs both, and the rules it signed are written before the notice goes.
  if (signer !== undefined) {
    const code = decisionCode();
    ctx.io.out("Confirm it in the signer too: its dialog, or the terminal it runs in.");
    ctx.io.out(`The signer shows the code ${code}: confirm only if it does.`);
    const { decision, rules } = await requestPinning(signer, { mesh: (await files.loadConfig()).mesh, verdict: "approve", ids: [arg], code });
    // No 1.x copy is kept here: the signer pins only a rule of its signed set, so the text it read,
    // the only text this writes over, is a version 2 file already.
    await writeSignedChange(files.ciRulesPath, files.env, rules);
    const n = await decideHeld(files, arg, action, ctx.fsEnv, ctx.io.now, undefined, decision);
    if (n === 0) throw new SetupError(`no held message ${arg}`);
    ctx.io.out(`Approved ${arg}.`);
    return 0;
  }
  // Before the pin: a decision the signer is refused leaves the rule as it was.
  const decision = decisionFor(await signerDecision(ctx, files, { verdict: action, ids: [arg] }), arg);
  if (pins !== undefined) await updateCiRules(files.ciRulesPath, files.env, (now) => pinRule(now, rows[0]!.ci!.rule, pins));
  const n = await decideHeld(files, arg, action, ctx.fsEnv, ctx.io.now, undefined, decision);
  if (n === 0) throw new SetupError(`no held message ${arg}`);
  ctx.io.out(`${action === "approve" ? "Approved" : "Refused"} ${arg}.`);
  return 0;
}

/** The ids among `rows` this command cannot approve: held assignments, unless the signer signs for them. */
async function approvedElsewhere(ctx: Ctx, action: "approve" | "refuse", rows: HeldRows): Promise<string[]> {
  if (action === "refuse" || (await signerRef(ctx)) !== undefined) return [];
  return [...new Set(rows.filter(needsItsSession).map((r) => r.id))];
}

/**
 * Every item held from one device (or under one CI rule), shown together before the person
 * decides, and the decision covers exactly the ids shown: an item that arrives after the list
 * was drawn stays held for the next look. `one` decides only the item named, after the whole set
 * was shown, through the same prompt as a set of one.
 */
async function decideSet(ctx: Ctx, files: MeshFiles, action: "approve" | "refuse", arg: string, set: HeldSet<HeldRows[number]>, rules: readonly CiRule[]): Promise<number> {
  const elsewhere = await approvedElsewhere(ctx, action, set.rows);
  const covered = (action === "approve" ? approvableIds(set) : set.ids).filter((id) => !elsewhere.includes(id));
  const verb = action === "approve" ? "approve" : "refuse";
  for (const line of setView(set, rules, await files.loadConfig())) ctx.io.out(line);
  const all = covered.length === set.ids.length ? `all ${covered.length}` : elsewhere.length === 0 ? `the ${covered.length} that do not pin ids` : `the ${covered.length} that can be approved here`;
  const options = covered.length === 0 ? `Type one to ${verb} only ${arg}` : `Type all to ${verb} ${all}, or one to ${verb} only ${arg}`;
  const choices = `[${covered.length === 0 ? "" : "all/"}one/N] `;
  let typed = (await ctx.io.prompt(`${options} ${choices}`)).trim();
  // A set is decided by `all` or `one`, never a bare yes: asked once more, so a yes typed by habit
  // (in a loop over ids, say) is not taken as no without a word.
  if (/^y(es)?$/i.test(typed)) typed = (await ctx.io.prompt(`y is not an answer to a set. ${options} ${choices}`)).trim();
  if (/^one$/i.test(typed)) return decideOne(ctx, files, action, arg, await listAllHeld(files, ctx.fsEnv));
  if (!/^all$/i.test(typed) || covered.length === 0) {
    ctx.io.err("wim: nothing changed.");
    return 1;
  }
  const decisions = await signerDecision(ctx, files, { verdict: action, ids: covered });
  const done: string[] = [];
  for (const id of covered) if ((await decideHeld(files, id, action, ctx.fsEnv, ctx.io.now, undefined, decisionFor(decisions, id))) > 0) done.push(id);
  const title = setTitle(set.rows[0]!, rules);
  ctx.io.out(`${action === "approve" ? "Approved" : "Refused"} ${done.length} held from ${title}: ${done.join(" ")}.`);
  if (done.length < covered.length) ctx.io.out(`${covered.length - done.length} of the ${covered.length} shown had been decided elsewhere meanwhile.`);
  for (const id of elsewhere) ctx.io.out(`Not approved: ${ASSIGNMENT_WHERE(id)}`);
  for (const id of set.ids.filter((x) => !covered.includes(x) && !elsewhere.includes(x))) ctx.io.out(`Still held: ${id} pins its rule's ids, so it is approved only on its own: wim held approve ${id}`);
  const paused = set.rows.find((r) => r.reason === "breaker" && r.ci === undefined);
  if (action === "approve" && paused !== undefined) ctx.io.out(`The breaker still pauses ${sanitizeForDisplay(paused.from)}: \`wim held resume ${paused.from}\` lifts it.`);
  ctx.io.out("Anything held after this list was drawn stays held: wim held list shows it.");
  return 0;
}

/**
 * `wim held approve|refuse --from <peer>` and `--all`: every set that holds something from that
 * session (`name@device`) or device (`device`), or every set, is shown in full, with the count,
 * before one typed yes decides exactly the ids shown. Approving never covers a CI notice that pins
 * its rule's ids (each is approved on its own); `--from` names a device in the roster, so CI
 * notices, which come from no device, are only in `--all`. The person rule is checked first.
 */
async function decideBulk(ctx: Ctx, files: MeshFiles, action: "approve" | "refuse", pick: HeldPick | undefined): Promise<number> {
  const rules = await heldRules(files);
  const all = await listAllHeld(files, ctx.fsEnv);
  const rows = pick === undefined ? all : all.filter(pick.filter);
  const source = pick === undefined ? "" : ` from ${sanitizeForDisplay(pick.label)}`;
  // Every set it touches is shown whole, as for one id: `--from` one session of a device shows
  // that device's whole set, and decides only that session's items in it.
  const keys = new Set(rows.map((r) => setKey(r, rules)));
  const sets = groupHeld(all.filter((r) => keys.has(setKey(r, rules))), rules);
  if (sets.length === 0) {
    ctx.io.out(`Nothing is held${source}.`);
    return 0;
  }
  const config = await files.loadConfig();
  for (const set of sets) for (const line of setView(set, rules, config)) ctx.io.out(line);
  const picked = new Set(rows.map((r) => r.id));
  const elsewhere = await approvedElsewhere(ctx, action, rows);
  const ids = sets.flatMap((set) => set.ids);
  const covered = sets.flatMap((set) => (action === "approve" ? approvableIds(set) : set.ids)).filter((id) => picked.has(id) && !elsewhere.includes(id));
  for (const id of elsewhere) ctx.io.out(`Not in this approval: ${ASSIGNMENT_WHERE(id)}`);
  for (const id of [...picked].filter((x) => !covered.includes(x) && !elsewhere.includes(x))) ctx.io.out(`Not in this approval: ${id} pins its rule's ids, so it is approved only on its own: wim held approve ${id}`);
  if (covered.length === 0) return 1;
  const verb = action === "approve" ? "Approve" : "Refuse";
  const what = `${covered.length === ids.length ? `all ${ids.length} held${source}` : `${covered.length} of the ${ids.length} shown${source === "" ? "" : ` (those${source})`}`}, in ${sets.length} set${sets.length === 1 ? "" : "s"}`;
  const means = action === "approve" ? "they are delivered" : "they are dropped, never delivered";
  if (!(await confirmed(ctx, [], `${verb} ${what}? (${means})`))) return 1;
  const decisions = await signerDecision(ctx, files, { verdict: action, ids: covered });
  let done = 0;
  for (const id of covered) if ((await decideHeld(files, id, action, ctx.fsEnv, ctx.io.now, undefined, decisionFor(decisions, id))) > 0) done++;
  ctx.io.out(`${action === "approve" ? "Approved" : "Refused"} ${done} held${source}.`);
  if (done < covered.length) ctx.io.out(`${covered.length - done} of the ${covered.length} shown had been decided elsewhere meanwhile.`);
  const paused = rows.find((r) => r.reason === "breaker" && r.ci === undefined);
  if (action === "approve" && paused !== undefined) ctx.io.out(`The breaker still pauses what it paused: \`wim held resume ${paused.from}\` lifts it (wim held list shows each pause).`);
  ctx.io.out("Anything held after this list was drawn stays held: wim held list shows it.");
  return 0;
}

/** What `wim held clear` takes, for each usage error it gives. */
const CLEAR_USAGE = "usage: wim held clear --all | --device <device id | name>";

/**
 * `wim held clear --all | --device <device id | name>`: drops held items without delivering them.
 * It is `wim held refuse --all` or `--from <device>` under another name (decideBulk), so every set
 * it touches is shown whole, the person rule is checked first, one typed yes refuses exactly the
 * ids shown, the signer signs it when it holds the keys, and what was decided elsewhere meanwhile
 * is counted the same way. It never approves.
 */
async function clearHeld(ctx: Ctx, files: MeshFiles, arg: string | undefined): Promise<number> {
  const all = ctx.args.flags.get("all") === true;
  const device = flag(ctx.args, "device");
  if (arg !== undefined || ctx.args.flags.has("from") || all === (device !== undefined)) throw new SetupError(CLEAR_USAGE);
  personHere(ctx, `wim held clear ${device === undefined ? "--all" : `--device ${sanitizeForDisplay(device)}`}`);
  if (device === undefined) return decideBulk(ctx, files, "refuse", undefined);
  // One roster read decides both the name shown and the rows taken, by device id: read twice, a
  // successor roster could give the name to another device between the reads.
  const found = await rosterDevice(files, device);
  return decideBulk(ctx, files, "refuse", { label: found.name, filter: (row) => row.ci === undefined && row.device === found.id });
}

/** The held rows a bulk decision takes, and how its lines name where they came from. */
type HeldPick = { label: string; filter: (row: HeldRows[number]) => boolean };

/**
 * The roster device `text` names, by its device id or by its name. An unknown device
 * is refused, so a typo never reads as "nothing held", and so is text that is one device's id and
 * another's name, so neither is cleared by mistake.
 */
async function rosterDevice(files: MeshFiles, text: string): Promise<{ id: string; name: string }> {
  const found = (await RosterBook.open(files)).current.devices.filter((d) => d.id === text || d.name === text);
  if (found.length === 0) throw new SetupError(`no device ${sanitizeForDisplay(text)} in this mesh, by id or name (wim devices list)`);
  if (found.length > 1) throw new SetupError(`${sanitizeForDisplay(text)} is one device's id and another's name: give the device id of the one to clear (wim devices list)`);
  return found[0]!;
}

/**
 * The held rows `--from` names, by the device id the roster gives the name: `name@device` is that
 * session on that device, a bare device name every session on it. An unknown device is refused,
 * so a typo never reads as "nothing held".
 */
async function fromFilter(files: MeshFiles, from: string): Promise<(row: HeldRows[number]) => boolean> {
  const at = from.lastIndexOf("@");
  const name = from.slice(at + 1);
  const device = (await RosterBook.open(files)).current.devices.find((d) => d.name === name);
  if (device === undefined) throw new SetupError(`no device named ${sanitizeForDisplay(name)} in this mesh (wim devices list)`);
  const session = at === -1 ? undefined : from.slice(0, at);
  return (row) => row.ci === undefined && row.device === device.id && (session === undefined || sessionOf(row.from) === session);
}

/** A set as the person reads it before deciding: who, how many, when, then each item in order. */
function setView(set: HeldSet<HeldRows[number]>, rules: readonly CiRule[], config: MeshConfig): string[] {
  const n = set.ids.length;
  const lines = [`Held from ${setTitle(set.rows[0]!, rules)}: ${countText(set)}, ${spanText(set)}. Read them together: they are decided as one.`];
  set.ids.forEach((id, i) => {
    const rows = set.rows.filter((r) => r.id === id);
    const r = rows[0]!;
    const why = r.reason === "breaker" ? "the loop breaker paused it" : r.reason === "assignment" ? ASSIGNMENT_WHY : r.ci === undefined ? policyWhy(config, r) : "its CI rule holds it";
    lines.push(`  ${i + 1} of ${n}  ${id}  ${sanitizeForDisplay(r.from)} -> ${heldFor(rows)}  ${r.kind}  ${new Date(r.at).toISOString()}  held because ${why}`);
    if (r.ci !== undefined) lines.push(`           ci    ${ciText(r.entry)}`);
    if (r.fileInfo !== undefined) lines.push(`           file  ${sanitizeForDisplay(r.fileInfo.name)} (${r.fileInfo.size} bytes, fetched once approved)`);
    lines.push(...textLines(r, "           text  "));
    if (r.ci?.pins !== undefined) lines.push(`           approve on its own: it pins ${pinText(r.ci.pins)}`);
  });
  if (set.rows.some((r) => r.reason === "breaker" && r.ci === undefined)) {
    lines.push("  Approving them releases these and keeps the loop breaker's pause on; `wim held resume <address>` lifts it.");
  }
  return lines;
}

type HeldRows = Awaited<ReturnType<typeof listAllHeld>>;

/**
 * The prompt for an item the loop breaker held: approve it alone (`y`), or approve it and resume
 * its device (`resume`), which lifts the pause and releases everything else it held from there.
 * Only a typed answer acts, as for every decision here.
 */
async function approveOrResume(ctx: Ctx, files: MeshFiles, rows: HeldRows, all: HeldRows, details: readonly string[], question: string): Promise<number> {
  const r = rows[0]!;
  const device = r.from.split("@")[1]!;
  const rest = all.filter((o) => o.reason === "breaker" && o.id !== r.id && o.from.split("@")[1] === device);
  const others = rest.length;
  for (const line of details) ctx.io.out(line);
  if (others > 0) ctx.io.out("  Resuming releases these too:");
  for (const o of rest) for (const line of [`  ${heldLine(o)}`, ...textLines(o, "           text  ")]) ctx.io.out(line);
  const typed = (await ctx.io.prompt(`${question} Type y to approve it, or resume to approve it and resume ${sanitizeForDisplay(r.from)} (lifting the pause on device ${device} and releasing the ${others} other${others === 1 ? "" : "s"} held from it) [y/resume/N] `)).trim();
  if (/^resume$/i.test(typed)) {
    const ids = [r.id, ...rest.map((o) => o.id)];
    ctx.io.out(`Approved ${r.id} and resumed ${sanitizeForDisplay(r.from)}; ${await resumeSigned(ctx, files, r.from, ids)}`);
    return 0;
  }
  if (!/^y(es)?$/i.test(typed)) {
    ctx.io.err("wim: nothing changed.");
    return 1;
  }
  const decision = decisionFor(await signerDecision(ctx, files, { verdict: "approve", ids: [r.id] }), r.id);
  if ((await decideHeld(files, r.id, "approve", ctx.fsEnv, ctx.io.now, undefined, decision)) === 0) throw new SetupError(`no held message ${r.id}`);
  ctx.io.out(`Approved ${r.id}. The breaker still pauses ${sanitizeForDisplay(r.from)}: \`wim held resume ${r.from}\` lifts it.`);
  return 0;
}

/**
 * Why a peer's message waits under policy: its device's level here, and for relayed text from a
 * device that delivers its own messages, the one command that delivers relayed text too.
 */
function policyWhy(config: MeshConfig, r: Pick<HeldRows[number], "device" | "from" | "entry">): string {
  const level = policyLevel(config, r.device);
  if (level !== "deliver" || r.entry.relayed !== true) return `its device's policy here is ${level}`;
  return `it is relayed text, and its device's policy here is deliver, which holds relayed text (\`wim devices trust ${sanitizeForDisplay(r.from.slice(r.from.lastIndexOf("@") + 1))} --relayed\` delivers it)`;
}

/** Why a held assignment waits. */
const ASSIGNMENT_WHY = "it is a task from a device you trust, for a session that does not ask you before it acts";

/** One held item on one line, as `wim held list` shows it. */
function heldLine(r: HeldRows[number]): string {
  const why = r.pause === undefined ? r.reason : `${r.reason} (${pauseRule(sanitizeForDisplay(r.from), r.pause)})`;
  return `${r.id}  ${sanitizeForDisplay(r.from)} -> ${r.session}  ${r.kind}  ${why}  ${new Date(r.at).toISOString()}: ${r.preview}`;
}

/** The sessions on this device that hold one item (a room message can be held by several). */
function heldFor(rows: HeldRows): string {
  return rows.map((r) => r.session).join(", ");
}

/**
 * Why `pinRule` refuses to pin, or undefined when it can. Thrown by the caller as its own
 * statement: a call that throws inside an expression leaves the coverage counter unable to
 * count the branch that follows it.
 */
function pinRefusal(rules: readonly CiRule[], ruleId: string, pins: CiPins): unknown {
  try {
    pinRule(rules, ruleId, pins);
    return undefined;
  } catch (error) {
    return error;
  }
}

/**
 * A held item's text under `label`, in lines that fit a terminal: every one after the first is
 * indented past the labels, so none of it reads as a line of this command's own. A cut is said.
 */
function textLines(r: HeldRows[number], label: string): string[] {
  const { lines, cut } = heldText(r);
  const pad = " ".repeat(label.length);
  const rows = lines.flatMap((line) => line.match(/.{1,60}(?=\s|$)\s?|.{60}/gu) ?? [""]);
  return [...rows.map((line, i) => `${i === 0 ? label : pad}${line}`), ...(cut > 0 ? [`${pad}(not all of it: ${cut} more characters are not shown; approve only if you know the rest)`] : [])];
}

/** What the person reads before approving or refusing a held item: who sent it, why it waits, its text. */
function heldDetails(rows: HeldRows, config: MeshConfig, all: HeldRows, rules: readonly CiRule[] | undefined): string[] {
  const r = rows[0]!;
  const why =
    r.reason === "breaker"
      ? `the loop breaker paused that peer${r.pause === undefined ? "" : ` on ${pauseRule(sanitizeForDisplay(r.from), r.pause)}; the pause runs ${pauseEnd(r.pause)}`}`
      : r.reason === "assignment"
      ? ASSIGNMENT_WHY
      : r.ci === undefined
        ? policyWhy(config, r)
        : r.ci.pins === undefined
          ? "its CI rule holds every notice"
          : `its CI rule has no repository ids yet; approving it pins ${Object.entries(r.ci.pins).map(([k, v]) => `${k}=${v}`).join(" ")}, and only that repository can send under the rule from then on`;
  return [
    `Held message ${r.id}:`,
    r.ci === undefined ? `  from     ${sanitizeForDisplay(r.from)} (device id ${r.device})` : `  from     ${sanitizeForDisplay(r.from)} (a CI job, information only)`,
    `  for      ${heldFor(rows)} on this device`,
    `  kind     ${r.kind}, sent ${new Date(r.at).toISOString()}`,
    `  held     because ${why}`,
    ...textLines(r, "  text     "),
    ...(r.fileInfo === undefined ? [] : [`  file     ${sanitizeForDisplay(r.fileInfo.name)} (${r.fileInfo.size} bytes, fetched once approved)`]),
    ...pinCheck(r, all, rules),
  ];
}

/**
 * For a CI notice whose approval pins its rule: every other held notice under the same rule with
 * the ids it carries, a warning when they differ (one of them is another repository that had the
 * same name), and how to read the real repository's ids from the provider.
 */
function pinCheck(r: HeldRows[number], all: HeldRows, rules: readonly CiRule[] | undefined): string[] {
  // `rules` is read only for an approval that pins, which pinRule has checked the rule exists for.
  if (rules === undefined) return [];
  const mine = pinText(r.ci!.pins!);
  // A CI notice is for one session, so each is held once.
  const others = all.filter((o) => o.id !== r.id && o.ci?.rule === r.ci!.rule && o.ci.pins !== undefined);
  const lines = others.map((o) => `  also     ${o.id} under this rule carries ${pinText(o.ci!.pins!)}`);
  const rule = rules.find((x) => x.id === r.ci!.rule)!;
  const check =
    rule.via === "github"
      ? `gh api repos/${rule.repo} --jq '.id, .owner.id'`
      : `glab api projects/${encodeURIComponent(rule.repo)} (its id and namespace.id)`;
  const differ = others.some((o) => pinText(o.ci!.pins!) !== mine);
  return [
    ...lines,
    ...(differ ? ["  WARNING  held notices under this rule carry different ids: at most one is the repository you meant, and approving pins this one's for good."] : []),
    `  check    the repository's real ids before you approve: ${check}`,
  ];
}

function notForAgents(variable: string, where: string): string {
  return `wim: ${variable} is set, so an agent reads this, and what other sessions wrote is left out: ${where}.`;
}

async function history(ctx: Ctx): Promise<number> {
  const { files } = await ctx.mesh();
  const wanted = flag(ctx.args, "session");
  const peer = flag(ctx.args, "peer");
  const limitText = flag(ctx.args, "limit") ?? "20";
  if (!/^[1-9]\d{0,5}$/.test(limitText)) throw new SetupError("--limit must be a positive whole number");
  const limit = Number(limitText);
  const agent = agentEnv(ctx.env);
  let shown = 0;
  for (const sid of await listSessions(files)) {
    const sf = new SessionFiles(files, sid, ctx.fsEnv);
    const state = await sf.load();
    if (state === undefined || (wanted !== undefined && state.name !== wanted)) continue;
    const entries = await new History(sf.historyPath, ctx.io.now).query({ limit, receipts: true, ...(peer === undefined ? {} : { peer }) });
    if (entries.length === 0) continue;
    ctx.io.out(`== ${state.address ?? state.name} (${sid})`);
    for (const e of entries) ctx.io.out(renderForPerson(agent === undefined ? e : withoutText(e)));
    shown += entries.length;
  }
  if (agent !== undefined && shown > 0) ctx.io.err(notForAgents(agent, "the history and inbox tools and `wim inbox` show it with where it came from"));
  if (shown === 0) ctx.io.out("No history.");
  return 0;
}

/**
 * `wim hook <agent>`: the agent's turn-end hook (hook.ts). Prints the agent's continuation when
 * trusted messages wait for this agent session, else what lets it stop; always exits 0.
 * `wim hook <agent> start` is its turn-start hook: it marks the session busy and prints only what
 * lets the turn go on. `WIM_DEBUG=1` says why on stderr.
 */
async function hook(rest: readonly string[], env: Record<string, string | undefined>, io: CliIO): Promise<number> {
  const start = rest.length === 2 && rest[1] === "start";
  const agent = rest.length === 1 || start ? rest[0]! : "";
  const input = Object.hasOwn(HOOK_AGENTS, agent) ? await readInput(io.stdin) : undefined;
  const answer = await hookAnswer({ agent, input, env, platform: io.platform, homedir: io.homedir, uid: io.uid, pid: io.pid, now: io.now, ...(start ? { event: "start" as const } : {}), ...(io.ancestry === undefined ? {} : { ancestry: io.ancestry }) });
  if (answer.out !== "") io.out(answer.out);
  if (env["WIM_DEBUG"] === "1") io.err(`wim hook: ${answer.why}`);
  return 0;
}

/** `wim mcp`: the stdio MCP server. Starts even when the device is not set up, to say so. */
async function mcp(ctx: Ctx): Promise<number> {
  // `--kind` beats WIM_KIND: a host that starts the server from a fixed command line (the Claude
  // Code plugin's .mcp.json) names the agent there, with no environment variable of its own.
  const flagKind = flag(ctx.args, "kind");
  if (flagKind !== undefined && !isName(flagKind)) throw new SetupError("--kind takes a name (1 to 32 of a-z, 0-9 and -)");
  const envKind = ctx.env["WIM_KIND"];
  const envName = ctx.env["WIM_NAME"];
  const kind = flagKind ?? (isName(envKind) ? envKind : "mcp");
  const name = isName(envName) ? envName : toName(basename(ctx.io.cwd), "agent");
  // A signer that is not running or is locked, or a device the person is still setting up, clears
  // without a new session: the server asks again (every tool call, and every 5 s) instead of
  // answering "no signer is running" until the agent restarts. Any other problem stands.
  const attempt = async (): Promise<Retried> => {
    try {
      return { session: await ctx.sessionOptions(name, kind, true) };
    } catch (error) {
      return { problem: (error as Error).message, again: error instanceof NotReadyYet };
    }
  };
  const first = await attempt();
  const key = ctx.env["WIM_SESSION_KEY"];
  const board = await readBoardSettings(ctx.home.root);
  const server = new WimMcp({
    ...("session" in first ? { session: first.session } : { setupProblem: first.problem, ...(first.again ? { retry: attempt } : {}) }),
    stateDir: { path: ctx.home.root, why: ctx.homeWhy, usable: () => ctx.home.mayUse(true) },
    ...(ctx.io.retryMs === undefined ? {} : { retryMs: ctx.io.retryMs }),
    ...(key === undefined || key === "" ? {} : { sessionKey: key }),
    channel: ctx.env["WIM_CHANNEL"] === "1",
    internalTools: kind === "claude-code",
    // Where they really are, moved or not: a call that names one is never put to another device.
    permits: { guarded: { dirs: [ctx.home.root, pathJoin(ctx.io.homedir, ".claude"), ctx.env["CLAUDE_CONFIG_DIR"] ?? ""].filter((d) => d !== ""), home: ctx.io.homedir } },
    // `wim run` hands its agent this server with WIM_HOSTED=1 (run.ts).
    hosted: ctx.env["WIM_HOSTED"] === "1",
    // Read once: a session offers the tool, or not, for as long as it runs (`wim board on`).
    ...(board.lines ? { board: board.language === undefined ? {} : { language: board.language } } : {}),
    version: VERSION,
    ...(ctx.io.ancestry === undefined ? {} : { ancestry: ctx.io.ancestry }),
  });
  // Read now: at the end the agent may be gone already.
  const oneShot = ctx.io.oneShotAbove?.().catch(() => false);
  const stdin = ctx.io.stdin;
  // The agent closing its end of stdin is how an MCP client says it is gone.
  const closed = new Promise<void>((resolve) => stdin.once("end", resolve));
  // An agent killed outright closes nothing; its child notices the parent is gone.
  let poll: NodeJS.Timeout | undefined;
  const orphaned = new Promise<void>((resolve) => {
    poll = setInterval(() => (ctx.io.parentGone() ? resolve() : undefined), ctx.io.parentPollMs ?? 5000);
  });
  await server.server.connect(new StdioServerTransport(stdin, ctx.io.stdout));
  await server.start()?.catch((error: unknown) => ctx.io.err(`wim: ${(error as Error).message}`));
  await Promise.race([closed, orphaned, ctx.untilStopped()]);
  clearInterval(poll);
  // Offline, not ended (issue #37): a closed tab can be resumed (`claude --continue`), so the
  // relay keeps queueing for its name for 24 hours, as for any offline session, and the resumed
  // conversation takes the session back by its key with what arrived meanwhile. A print-mode run
  // (`claude -p`, `agy -p`) is over for good, so its session ends when nothing waits in it, and
  // leaves no card behind (#393); one the launcher gave a session key or a name may be taken up
  // again, under whatever name it has by now. It gets a few seconds; the process exits either way.
  let timer: NodeJS.Timeout | undefined;
  const close = async (): Promise<void> => server.close({ oneShot: (await oneShot) === true && !isName(envName) && (key === undefined || key === "") });
  await Promise.race([close(), new Promise<void>((resolve) => (timer = setTimeout(resolve, ctx.io.closeMs ?? 3000)))]);
  clearTimeout(timer);
  return 0;
}

/**
 * `wim run <agent>`: a hosted session over ACP (run.ts). Only a person starts one, at their own
 * terminal with no agent's variables: an agent cannot use wim to start a worker that
 * the mesh feeds.
 */
async function hosted(ctx: Ctx): Promise<number> {
  const [name, ...extra] = ctx.args.positional;
  const agent = name === undefined ? undefined : acpAgent(name);
  if (agent === undefined || extra.length > 0) throw new SetupError(`usage: ${commandUsage("run")!}`);
  personHere(ctx, `wim run ${agent.name}`);
  const prompt = flag(ctx.args, "prompt");
  if (prompt !== undefined && prompt.trim() === "") throw new SetupError("--prompt needs the text of the first turn");
  const meshId = await ctx.home.pickMesh(flag(ctx.args, "mesh") ?? ctx.env["WIM_MESH"]);
  const [command, ...args] = agent.command;
  const file = await whichPath(command!, ctx.env, ctx.io.platform);
  if (file === undefined) throw new SetupError(`\`${command!}\` is not on PATH: install ${agent.title}, or check that \`${agent.command.join(" ")}\` runs in this terminal`);
  const spawnAcp = ctx.io.spawnAcp ?? startAcpAgent;
  return runHosted({
    agent,
    start: (server) => spawnAcp(file, [...args, ...(agent.only?.(server) ?? [])], { env: ctx.env, cwd: ctx.io.cwd, platform: ctx.io.platform }),
    mesh: new MeshFiles(ctx.home.meshDir(meshId), ctx.fsEnv),
    meshId,
    home: ctx.home.root,
    wim: ctx.io.wim?.() ?? wimCommand(),
    fsEnv: ctx.fsEnv,
    cwd: ctx.io.cwd,
    ...(prompt === undefined ? {} : { prompt }),
    now: ctx.io.now,
    delay: ctx.io.delay ?? delay,
    signal: ctx.io.signal,
    out: ctx.io.out,
    err: ctx.io.err,
    debug: ctx.env["WIM_DEBUG"] === "1",
    version: VERSION,
  });
}

async function readConfig(path: string | undefined): Promise<unknown> {
  if (path === undefined) throw new SetupError("a config file path is required");
  const parsed = parseJson(await fs.readFile(path, "utf8"));
  if (!parsed.ok) throw new SetupError(`${path}: not valid JSON (${parsed.reason})`);
  return parsed.value;
}

/** `wim bot`, `wim ci` and `wim a2a`: a long-running peer on its own session. */
async function service(ctx: Ctx, which: "bot" | "ci" | "a2a"): Promise<number> {
  const raw = await readConfig(ctx.args.positional[0]);
  // Checked before connecting: a config with a typo must not announce a peer that never runs.
  const config = which === "bot" ? loadBotConfig(raw) : which === "ci" ? loadCiConfig(raw) : loadGatewayConfig(raw);
  const name = nameFor(ctx, which);
  const o = await ctx.sessionOptions(name, which === "a2a" ? "a2a" : which);
  const s = await MeshSession.open({ ...o, sessionKey: `${which}:${name}` });
  const refused = refusedForGood(s);
  const ended = AbortSignal.any([ctx.io.signal, refused]);
  let gw: Awaited<ReturnType<typeof runGateway>> | undefined;
  try {
    // They listen before they connect: the relay sends what waited at once, each item comes up once, and
    // nobody would hear it while a ledger or a certificate is still being read.
    if (which === "bot") await runBot(config as ReturnType<typeof loadBotConfig>, botIO(s), { log: ctx.io.err });
    if (which === "a2a") gw = await runGateway(config as ReturnType<typeof loadGatewayConfig>, s, ctx.env, ctx.io.err, ctx.io.fetch);
    s.start();
    await s.ready(15_000);
    ctx.io.out(`${which} running as ${s.address} (Ctrl-C to stop).`);
    if (which === "ci") {
      const ci = config as ReturnType<typeof loadCiConfig>;
      const mesh = await o.mesh.loadConfig();
      // The warning is advice: a relay that does not answer the peer list must not stop the watcher.
      const peers = await s.listPeers().catch((error: unknown) => {
        ctx.io.err(`wim: warning: could not list the rooms' members (${(error as Error).message}), so wim ci cannot say who would hold its lines; wim held list on each device shows them`);
        return [];
      });
      for (const line of ciTrustLines(s.address, ci.sources.map((x) => x.room), peers, mesh, heldFeedLimits(mesh))) ctx.io.err(line);
      await runCi(config as ReturnType<typeof loadCiConfig>, ciIO(s, ctx.io.err), { signal: ended, env: ctx.env, fetch: ctx.io.fetch });
    } else {
      if (gw !== undefined) ctx.io.out(gw.url === undefined ? "a2a outbound bridge running." : `a2a gateway listening on ${gw.url}`);
      await ctx.untilStopped(ended);
    }
    refused.throwIfAborted();
    return 0;
  } finally {
    await gw?.close();
    await s.stop();
  }
}

/** The environment variable `wim alerts` reads its bearer token from, unless `--token-env` names another. */
export const ALERTS_TOKEN_ENV = "WIM_ALERTS_TOKEN";

/** `wim alerts serve` and `wim alerts test` (README, Alerts). */
async function alerts(ctx: Ctx): Promise<number> {
  const action = ctx.args.positional[0];
  if (action === "test") return await alertsTest(ctx);
  if (action !== "serve" || ctx.args.positional.length > 1) throw new SetupError("usage: wim alerts serve --to <session@device | #room> | wim alerts test");
  const to = flag(ctx.args, "to");
  if (to === undefined || !(isRoom(to) || sessionAddressSchema.safeParse(to).success)) {
    throw new SetupError("wim alerts serve needs --to <session@device | #room>: where the alerts go");
  }
  const certPath = flag(ctx.args, "tls-cert");
  const keyPath = flag(ctx.args, "tls-key");
  if ((certPath === undefined) !== (keyPath === undefined)) throw new SetupError("--tls-cert and --tls-key go together");
  const sentryEnv = flag(ctx.args, "sentry-secret-env");
  let config: AlertsConfig;
  try {
    config = {
      listen: parseListen(flag(ctx.args, "listen") ?? DEFAULT_LISTEN),
      minSeverity: parseSeverity(flag(ctx.args, "min-severity") ?? "info"),
      tokenEnv: checkEnvName(flag(ctx.args, "token-env") ?? ALERTS_TOKEN_ENV),
      ...(certPath === undefined ? {} : { tls: { certPath, keyPath: keyPath! } }),
      ...(sentryEnv === undefined ? {} : { sentrySecretEnv: checkEnvName(sentryEnv) }),
    };
    if (config.sentrySecretEnv === config.tokenEnv) throw new Error("--sentry-secret-env must name another variable than --token-env");
    // Read before connecting: a missing token or secret, or a bad certificate, must not announce a peer that never runs.
    readSecret(ctx.env, config.tokenEnv);
    if (config.sentrySecretEnv !== undefined) readSecret(ctx.env, config.sentrySecretEnv);
    requireTlsBeyondLoopback(config.listen.host, config.tls !== undefined);
    if (config.tls !== undefined) await readTls(config.tls);
  } catch (error) {
    throw new SetupError((error as Error).message);
  }
  const name = nameFor(ctx, "alerts");
  const o = await ctx.sessionOptions(name, "alerts");
  const s = await MeshSession.open({ ...o, sessionKey: `alerts:${name}` });
  const refused = refusedForGood(s);
  s.start();
  try {
    await s.ready(15_000);
    const mesh = await o.mesh.loadConfig();
    // The warning is advice: a relay that does not answer the peer list must not stop the receiver.
    const peers = await s.listPeers().catch((error: unknown) => {
      ctx.io.err(`wim: warning: could not list the peers (${(error as Error).message}), so wim alerts cannot say who would hold its alerts; wim held list on each device shows them`);
      return [];
    });
    for (const line of relayTrustLines({ command: "wim alerts", source: "the alert sources" }, s.address, [to], peers, mesh, heldFeedLimits(mesh))) ctx.io.err(line);
    const running = await startAlerts(config, alertsIO(s, to, ctx.io.err), ctx.env);
    ctx.io.out(`alerts running as ${s.address}, listening on ${running.url}, delivering to ${to} (Ctrl-C to stop).`);
    await ctx.untilStopped(AbortSignal.any([ctx.io.signal, refused]));
    await running.close();
    refused.throwIfAborted();
    return 0;
  } finally {
    await s.stop();
  }
}

/** `wim alerts test`: a synthetic firing alert and its resolution, through the running receiver. */
async function alertsTest(ctx: Ctx): Promise<number> {
  if (ctx.args.positional.length > 1) throw new SetupError("usage: wim alerts test [--url <receiver url>] [--token-env NAME]");
  const url = flag(ctx.args, "url") ?? `http://${DEFAULT_LISTEN}`;
  let token: string;
  try {
    token = readSecret(ctx.env, checkEnvName(flag(ctx.args, "token-env") ?? ALERTS_TOKEN_ENV));
    checkTestUrl(url);
  } catch (error) {
    throw new SetupError((error as Error).message);
  }
  ctx.io.out(`wim alerts test: a synthetic firing alert, then its resolution, to ${sanitizeForDisplay(url)}`);
  const result = await sendTestPair(url, token, { fetch: ctx.io.fetch, now: ctx.io.now });
  for (const line of result.lines) ctx.io.out(sanitizeForDisplay(line));
  ctx.io.out("A recipient sees them only if its device delivers relayed text from this device; wim held list on that device shows any it holds.");
  return result.ok ? 0 : 1;
}

/** A program runner for when this process was given none: every program reads as not installed. */
const NO_PROGRAMS: RunProgram = () => Promise.reject(new Error("no program runner"));

/** `wim night-watch` (docs/night-watch.md): the watcher, its decisions and grant, and the phone path on its own. */
async function nightWatchCommand(ctx: Ctx): Promise<number> {
  const attempts = flag(ctx.args, "attempts");
  const summary = flag(ctx.args, "summary");
  const alerts = flag(ctx.args, "alerts");
  const session = flag(ctx.args, "session");
  const wim = flag(ctx.args, "wim");
  const until = flag(ctx.args, "until");
  const forLength = flag(ctx.args, "for");
  const mesh = flag(ctx.args, "mesh") ?? ctx.env["WIM_MESH"];
  const on = (name: string): boolean => ctx.args.flags.get(name) === true;
  // The grant directory of a session on this device: per session name, in the mesh's directory.
  const local = async (address: string): Promise<LocalSession> => {
    const { device, files } = await ctx.mesh();
    const at = address.indexOf("@");
    if (address.slice(at + 1) !== device.name) return { problem: `is not a session on this device (${device.name})` };
    const name = address.slice(0, at);
    return { dir: watchDir(files.dir, name), name, arrivals: () => arrivalsFor(files, name, ctx.fsEnv, ctx.io.now) };
  };
  // What the provider and the config say is shown with controls made visible, like every error.
  return await nightWatch(
    ctx.args.positional,
    {
      dryRun: on("dry-run"),
      once: on("once"),
      json: on("json"),
      launchd: on("launchd"),
      systemd: on("systemd"),
      ...(attempts === undefined ? {} : { attempts }),
      ...(summary === undefined ? {} : { summary }),
      ...(alerts === undefined ? {} : { alerts }),
      ...(session === undefined ? {} : { session }),
      ...(wim === undefined ? {} : { wim }),
      ...(until === undefined ? {} : { until }),
      ...(forLength === undefined ? {} : { for: forLength }),
    },
    {
      env: ctx.env,
      out: (line) => ctx.io.out(sanitizeForDisplay(line)),
      err: (line) => ctx.io.err(sanitizeForDisplay(line)),
      fetch: ctx.io.fetch,
      now: ctx.io.now,
      steady: () => performance.now(),
      sleep: abortableSleep(ctx.io.signal),
      run: ctx.io.programs?.run ?? NO_PROGRAMS,
      readFile: (path) => fs.readFile(pathResolve(ctx.io.cwd, path), "utf8"),
      signal: ctx.io.signal,
      absolute: (path) => pathResolve(ctx.io.cwd, path),
      notPerson: () => cannotConfirm(ctx.env, ctx.io),
      local,
      home: ctx.io.homedir,
      ...(ctx.io.programs === undefined ? {} : { wimArgv: ctx.io.programs.wim }),
      ...(mesh === undefined || mesh === "" ? {} : { mesh }),
      // `service install` writes a standalone wim into the service, never VS Code's runtime.
      launch: (w) => serviceWim(w, { platform: ctx.io.platform, env: ctx.env, running: ctx.io.programs?.wim, electron: process.versions.electron !== undefined }),
      service: ctx.io.nightWatchService ?? realServiceSystem(ctx.io.platform, ctx.io.uid, ctx.io.programs?.run ?? NO_PROGRAMS),
      prompt: ctx.io.prompt,
      // A service starts without this shell's WIM_HOME, CLAUDE_CONFIG_DIR and XDG_CONFIG_HOME
      // (Windows gives a task the person's APPDATA), so it uses the default home.
      wimHomes: { now: ctx.home.root, service: homeChoice({ APPDATA: ctx.env["APPDATA"] }, ctx.io.platform, ctx.io.homedir).root },
    },
  );
}

async function recover(ctx: Ctx): Promise<number> {
  const code = ctx.args.positional[0];
  const relay = flag(ctx.args, "relay");
  if (code === undefined || relay === undefined) throw new SetupError("usage: wim recover <code> --relay <url>");
  const device = (await ctx.home.loadDevice()) ?? (await ctx.home.createDevice(flag(ctx.args, "name") ?? toName(ctx.io.hostname, "device")));
  const tls = flag(ctx.args, "tls");
  const revoke = (flag(ctx.args, "revoke") ?? "").split(",").map((x) => x.trim()).filter((x) => x !== "");
  const done = await recoverMesh({
    home: ctx.home,
    device,
    code,
    relay,
    revoke,
    dialer: ctx.dialer,
    now: ctx.io.now,
    ...(tls === undefined ? {} : { tls }),
    confirm: async (newest) => {
      ctx.io.out(`The mesh's newest roster is seq ${newest.seq}, signed ${new Date(newest.at).toISOString()}, with these devices:`);
      for (const d of newest.devices) ctx.io.out(`  ${d.name}  ${d.role}  ${d.id}`);
      ctx.io.out(newest.revoked.length === 0 ? "No device was revoked since genesis." : "Revoked since genesis:");
      // The chain runs from genesis, so every revoked id has a name in it.
      for (const d of newest.revoked) ctx.io.out(`  ${d.name}  ${d.id}`);
      ctx.io.out("If another member of the mesh is reachable, check this list with them before you sign.");
      ctx.io.out(`This will add ${device.name} as an admin${revoke.length > 0 ? `, revoke ${revoke.join(", ")}` : ""}, and replace the recovery code.`);
      return /^y(es)?$/i.test((await ctx.io.prompt("Sign this recovery roster? [y/N] ")).trim());
    },
  }).catch(async (error: unknown) => {
    if (error instanceof RecoveryUnclear) {
      ctx.io.err(`wim: ${error.message}.`);
      ctx.io.out(
        error.code === "unsaved"
          ? "The recovery worked at the relay: this device is an admin there, and the old recovery code no longer works. Only saving it on this device failed. Keep the new code below, repair the disk (its free space, or who may write there), then run `wim recover <new code> --relay <url>` again, without --revoke: that is done."
          : "Whether the relay stored the new roster is not known here. If it did, the old recovery code no longer works and the new one below does; if not, only the old one works. Keep both codes. Then run `wim recover <code> --relay <url>` again, with the new code first and without --revoke (if the new code works, that is done).",
      );
      await showRecoveryCode(ctx, error.recoveryCode);
      return undefined;
    }
    throw error;
  });
  if (done === undefined) return 1;
  ctx.io.out(`Recovered mesh ${done.mesh}: ${device.name} is now an admin (roster seq ${done.roster.seq}). The old recovery code no longer works.`);
  await showRecoveryCode(ctx, done.recoveryCode);
  return 0;
}

/**
 * How decisions on held messages are taken here. With the keys in the signer, each needs its
 * confirmation, and any unsigned decision file found is a problem: nothing acts on it, and
 * something of the user's wrote it. Without, the advice to run the signer (SECURITY-MODEL 7.2).
 */
async function decisionChecks(ctx: Ctx, emit: (c: Check) => void): Promise<void> {
  const file = await ctx.home.readKeyFile().catch(() => undefined);
  if (file === undefined) return;
  if ("plain" in file) {
    emit({ level: "info", line: "held messages: approved or refused by mark files that any process of yours can write, agents included; with the signer (`wim signer encrypt`, then `wim signer start`) each decision needs its confirmation too (SECURITY-MODEL 7.2)" });
    return;
  }
  const found: string[] = [];
  for (const id of await ctx.home.meshIds()) {
    for (const path of await unsignedMarks(new MeshFiles(ctx.home.meshDir(id), ctx.fsEnv), ctx.fsEnv)) found.push(`mesh ${id}: ${path}`);
  }
  if (found.length === 0) emit({ level: "ok", line: "held messages: each decision needs the signer's confirmation" });
  else emit({ level: "problem", line: `held messages: ${found.length} unsigned decision file${found.length === 1 ? "" : "s"}, refused while the keys are in the signer (${found.join("; ")}). Nothing acts on them: something of yours wrote them, so find what, then delete them` });
}

/** One line of `wim doctor`: a check that passed, a fact, or a problem to fix. */
type Check = { level: "ok" | "info" | "problem"; line: string };

/** What `wim status` sums up for one mesh, from the checks `wim doctor` runs. */
type MeshSummary = { id: string; relay: string; takeovers: string[]; seq?: number; devices?: number; admin?: boolean; online?: number; idleDays?: number | null; heldHere?: string[] };

/**
 * The devices another device added that this one still holds (SPEC section 6a: nothing is
 * trusted because a trusted device added it), each with the command that trusts it. A device this
 * one admitted was decided at its invite, and one older than this device's roster chain has no
 * adder to name.
 */
async function heldHere(files: MeshFiles, roster: Roster, config: MeshConfig): Promise<string[]> {
  const adders = await addersOf(files, roster);
  return roster.devices.flatMap((d) => {
    const by = adders.get(d.id);
    if (by === undefined || by.id === config.device || d.id === config.device || isRecoveryName(d.name) || policyLevel(config, d.id) !== "hold") return [];
    return [`held here, added by ${by.name}: ${d.name} (wim devices trust ${d.name})`];
  });
}

/**
 * The checks of `wim doctor`, in order, each handed to `emit` as it is made: the state directory,
 * the device keys, and for each mesh the relay, its published limits, the clock and the roster.
 * `meshes` holds what `wim status` reports of each mesh.
 */
async function checkup(ctx: Ctx, emit: (c: Check) => void): Promise<{ device?: Device; meshes: MeshSummary[] }> {
  const meshes: MeshSummary[] = [];
  const ok = (line: string): void => emit({ level: "ok", line });
  const info = (line: string): void => emit({ level: "info", line });
  const bad = (line: string): void => emit({ level: "problem", line });
  // A terminal and an agent are the same device only when they resolve the same directory.
  info(`state directory ${ctx.home.root}: ${ctx.homeWhy}`);
  for (const dir of await deviceDirs(ctx.homeBase)) {
    if (dir !== ctx.home.root) info(`another device on this machine: ${dir} (its own keys and signer; a shell or agent that resolves it is not this device)`);
  }
  let device: Device | undefined;
  try {
    device = await ctx.home.loadDevice();
    if (device === undefined) bad(`not set up yet, no device keys at ${ctx.home.devicePath}: run \`wim init\`, or \`wim join <code>\` with an invite`);
    else ok(`device ${device.name} (${device.id}); ${device.keyring.kind === "signer" ? "keys held by the signer (wim signer)" : "key file permissions are private"}`);
  } catch (error) {
    bad((error as Error).message);
  }
  // A directory that does not exist yet is the device not set up, the problem above.
  const rootProblem = await ctx.home.rootProblem();
  if (rootProblem === undefined) ok(`state directory ${ctx.home.root}`);
  else if (rootProblem !== null) bad(`state directory ${ctx.home.root}: ${rootProblem}`);
  await decisionChecks(ctx, emit);
  if (device === undefined) return { meshes };
  const legacy = await refusesLegacy(pathJoin(ctx.home.root, LEGACY_BOXES_FILE));
  info(legacyBoxesLine(legacy.refuse));
  if (legacy.problem !== undefined) bad(legacy.problem);
  const me = device.id;
  for (const id of await ctx.home.meshIds()) {
    const files = new MeshFiles(ctx.home.meshDir(id), ctx.fsEnv);
    const config = await files.loadConfig();
    const summary: MeshSummary = { id, relay: config.relay, takeovers: await recentTakeovers(files, ctx.fsEnv, ctx.io.now()) };
    meshes.push(summary);
    for (const line of [...summary.takeovers, ...(await foreignHolders(files, ctx.fsEnv))]) info(`mesh ${id}: ${line}`);
    try {
      checkDialable(config.relay, config.tls);
      const { link, hello } = await Link.open(ctx.dialer, `${config.relay}/v1/${id}`, config.tls === undefined ? {} : { tlsPin: config.tls });
      link.close();
      const skew = hello.at - ctx.io.now();
      ok(`mesh ${id}: relay ${config.relay} answers`);
      const published = await fetchRelayInfo(config.relay, ctx.io.fetch, { tlsPin: config.tls });
      if (published !== undefined) summary.idleDays = published.limits.idle_mesh_days;
      for (const line of published === undefined ? ["this relay does not publish /v1/info"] : describeInfo(published)) info(`mesh ${id}: ${line}`);
      if (Math.abs(skew) > 60_000) bad(`mesh ${id}: this clock is ${Math.round(skew / 1000)} s off the relay's (auth allows 300 s; messages 600 s ahead)`);
      else ok(`mesh ${id}: clock within ${Math.round(Math.abs(skew) / 1000)} s of the relay`);
    } catch (error) {
      bad(`mesh ${id}: relay ${config.relay}: ${(error as Error).message}`);
      continue;
    }
    const before = config.pin.seq;
    try {
      // This mesh's id: with no id the session needs WIM_MESH or the only mesh, and a device in
      // several would have every one refused.
      const s = await MeshSession.open({ ...(await ctx.sessionOptions("doctor", "cli", false, id)), mesh: files });
      s.start();
      try {
        await s.ready(15_000);
        ok(`mesh ${id}: authenticated; roster seq ${s.roster.seq}${s.roster.seq > before ? ` (caught up from ${before})` : ""}`);
        if (s.book.fork !== undefined) bad(`mesh ${id}: the roster forked at seq ${s.book.fork.seq}`);
        summary.seq = s.roster.seq;
        summary.devices = s.roster.devices.filter((d) => !isRecoveryName(d.name)).length;
        summary.admin = s.roster.devices.some((d) => d.id === me && d.role === "admin");
        summary.online = s.knownPeers().filter((p) => p.status !== "offline").length;
        summary.heldHere = await heldHere(files, s.roster, s.config);
      } finally {
        await s.stop({ ended: true });
      }
    } catch (error) {
      bad(`mesh ${id}: ${(error as Error).message}`);
    }
  }
  return { device, meshes };
}

async function doctor(ctx: Ctx): Promise<number> {
  let problems = 0;
  // Each line as it is checked, so what was found before a check that throws is still shown.
  await checkup(ctx, (c) => {
    if (c.level === "problem") problems++;
    ctx.io.out(`${c.level.padEnd(8)} ${c.line}`);
  });
  // No device keys is always one of the problems.
  return problems === 0 ? 0 : 1;
}

/**
 * `wim status`: the summary of `wim doctor`, for a person checking a new setup. Problems first, in
 * full, then the device and each mesh in a few lines, with the next step where there is one.
 */
async function status(ctx: Ctx): Promise<number> {
  const problems: Check[] = [];
  const { device, meshes } = await checkup(ctx, (c) => void (c.level === "problem" && problems.push(c)));
  for (const c of problems) ctx.io.out(`problem  ${c.line}`);
  if (device !== undefined) {
    ctx.io.out(`This device is ${device.name} (id ${device.id}).`);
    const setting = pathJoin(ctx.home.root, LEGACY_BOXES_FILE);
    const refuse = (await refusesLegacy(setting)).refuse;
    ctx.io.out(`${legacyBoxesLine(refuse)}.`);
    // Shown once there is a count to show: refusing is the default from 1.0, and a count of none is no news.
    const dropped = await droppedCount(droppedPath(setting));
    if (dropped > 0) ctx.io.out(droppedLine(dropped));
    const expired = expiredStatusLine(await expiredCounts(pathJoin(ctx.home.root, EXPIRED_COUNT_FILE)));
    if (expired !== undefined) ctx.io.out(expired);
    if (meshes.length === 0) ctx.io.out("It is in no mesh yet: `wim mesh create --relay <url>` makes one, or `wim join <code>` joins one with an invite.");
    for (const m of meshes) for (const line of meshStatus(m)) ctx.io.out(line);
  }
  ctx.io.out(problems.length === 0 ? "Everything checks out. `wim doctor` shows each check." : `Problems: ${problems.length}, above. \`wim doctor\` shows each check.`);
  return problems.length === 0 ? 0 : 1;
}

/** The lines `wim status` prints for one mesh. */
function meshStatus(m: MeshSummary): string[] {
  const head = `Mesh ${m.id} on ${m.relay}:`;
  // Shown whatever the relay says: each comes from this device's own state.
  const takeovers = m.takeovers.map((line) => `  ${line}.`);
  if (m.seq === undefined) return [head, ...takeovers, "  not connected: the problem above says why."];
  const others = m.devices! - 1;
  return [
    head,
    `  connected as ${m.admin! ? "an admin" : "a member"}; roster seq ${m.seq}; other devices: ${others}; other sessions online now: ${m.online!}.`,
    ...(others === 0 ? ["  Next: `wim invite` adds another device. Until one joins, `wim peers` shows no other sessions, which is expected."] : []),
    ...m.heldHere!.map((line) => `  ${line}`),
    `  ${idleLine(m.idleDays)} An admin can delete it sooner: \`wim mesh delete\`.`,
    ...takeovers,
  ];
}

/** What the relay's `/v1/info` says about meshes nobody uses. */
function idleLine(days: number | null | undefined): string {
  if (days === undefined) return "The relay does not say how long it keeps a mesh nobody uses.";
  return days === null ? "The relay keeps a mesh nobody uses." : `The relay deletes it after ${days} days with no device connected.`;
}

async function notifyTest(ctx: Ctx): Promise<number> {
  await ctx.home.usable();
  const n = await loadNotifier(ctx.home.root, ctx.io.now);
  if (n === undefined) throw new SetupError(`no notifier: write ${ctx.home.root}/notify.json as {"provider":"command","command":["<program>","<args>..."]}`);
  await n.notify("worldinmotion: test notification", true);
  ctx.io.out("Sent a test notification.");
  return 0;
}
