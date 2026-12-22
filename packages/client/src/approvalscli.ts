// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// `wim approvals` (SECURITY-MODEL section 7.11): answering another device's Claude Code permission
// prompts at this one. `use` and `off` are for the device that asks, `accept`, `remove`, `serve` and
// `autostart` for the one that answers. Every change is the person's, at their own terminal, and
// each choice is signed by this device's signer once they confirmed it there too.
//
// `serve` is a session of its own that only carries: it hands each request to the signer, which
// shows it and signs the person's answer, and sends that back. It decides nothing.

import { deviceIdFromSignPub, type PermitDecision, type PermitRequest } from "@worldinmotion/protocol";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { TokenBucket } from "./agent.ts";
import { agentDir } from "./agentpath.ts";
import { APPROVALS_SESSION, approvalsIn, approverOf, askersOf, changeApprovals, keepApproval, newer, slotOf, type ApprovalOwner, type ApprovalRecord, type ApprovalRole } from "./approvals.ts";
import { autostartStatus, disableAutostart, enableAutostart, type AutostartOptions, type Programs } from "./autostart.ts";
import type { SignerRef } from "./cicli.ts";
import { MeshSession, type PermitMessage, type SessionOptions } from "./client.ts";
import { decisionCode, requestApproval, requestPassphrase, requestPermit, requestStanding, requestWithdraw, type Standing } from "./decisions.ts";
import { NotReadyYet, SetupError } from "./errors.ts";
import { readText, type FsEnv } from "./fsx.ts";
import type { MeshFiles } from "./mesh.ts";
import { agentEnv, requirePerson } from "./secretout.ts";
import { listSessions, SessionFiles } from "./session.ts";
import type { SignerError } from "./signer.ts";

export const APPROVALS_USAGE = `wim approvals use <device> | wim approvals off (where Claude Code asks)
  wim approvals accept <device> | wim approvals remove <device> | wim approvals serve (where you answer)
  wim approvals passphrase on | wim approvals passphrase off (whether Approve once also asks for your passphrase)
  wim approvals autostart enable | wim approvals autostart disable | wim approvals autostart status
  wim approvals status`;

/** What `wim approvals` needs from the CLI. */
export type ApprovalsCli = {
  env: Record<string, string | undefined>;
  io: {
    out: (line: string) => void;
    err: (line: string) => void;
    isTTY: boolean;
    inputIsTTY: boolean;
    now: () => number;
    signal: AbortSignal;
    homedir: string;
    programs?: Programs;
    /** Starts `wim approvals serve` for `mesh` detached, its errors appended to `log`, and returns its first line. */
    startApprovals?: (mesh: string, log: string) => Promise<string>;
    /** How often `serve` looks whether the signer is there yet (default 5 s). */
    retryMs?: number;
  };
  positional: readonly string[];
  /** The state directory this device's keys are in. */
  root: string;
  fsEnv: FsEnv;
  /** The mesh the flags name, or the only one. Its files alone: the signer may not run yet. */
  files: () => Promise<MeshFiles>;
  signer: () => Promise<SignerRef | undefined>;
  /** How `serve` opens its session; NotReadyYet while the signer is not there. */
  options: () => Promise<Omit<SessionOptions, "sessionKey">>;
  /** Connects a throwaway session for a moment, which brings this device's roster up to date. */
  sync: () => Promise<void>;
  /** Pings one session from a throwaway one of this command: its kind, and its round trip or undefined. */
  ping: (address: string) => Promise<{ kind?: string | undefined; ms?: number | undefined }>;
};

/** Runs `wim approvals <action>`. */
export async function approvalsCommand(c: ApprovalsCli): Promise<number> {
  const [action, name, ...extra] = c.positional;
  if (extra.length === 0) {
    if (action === "use" && name !== undefined) return choose(c, "approver", name);
    if (action === "accept" && name !== undefined) return choose(c, "asker", name);
    if (action === "remove" && name !== undefined) return remove(c, name);
    if (action === "autostart" && name !== undefined) return autostart(c, name);
    if (action === "passphrase" && (name === "on" || name === "off")) return passphrase(c, name === "on");
    if (action === "off" && name === undefined) return off(c);
    if (action === "serve" && name === undefined) return serve(c);
    if (action === "status" && name === undefined) return status(c);
  }
  throw new SetupError(`usage: ${APPROVALS_USAGE}`);
}

/** This device's choices: where they are kept, whose signature they need, and the signer. */
type Mine = { path: string; owner: ApprovalOwner; signer: SignerRef };

async function mine(c: ApprovalsCli): Promise<Mine> {
  const signer = await c.signer();
  if (signer === undefined) {
    throw new SetupError("approvals need the signer on this device: `wim signer encrypt`, then `wim signer start`, both in your own terminal. Without it a program that runs as you could answer or ask in your name");
  }
  const files = await c.files();
  return { path: files.approvalsPath, owner: { signPub: signer.signPub, device: deviceIdFromSignPub(signer.signPub), mesh: (await files.loadConfig()).mesh }, signer };
}

/** The choices that count, as the signer says; when it does not run or is locked (`live` false), as the file does. */
async function standing(m: Mine): Promise<{ approver?: ApprovalRecord | undefined; askers: ApprovalRecord[]; uncounted?: Standing["uncounted"]; failed?: Standing["failed"]; passphrase?: boolean; live: boolean }> {
  try {
    return { ...(await requestStanding(m.signer, m.owner.mesh)), live: true };
  } catch {
    const all = approvalsIn(await readText(m.path), m.owner);
    return { approver: approverOf(all), askers: askersOf(all), live: false };
  }
}

/** What a command says whose choice another one, signed later, overtook. */
const OVERTAKEN = "a later choice was made meanwhile, so this one changed nothing: `wim approvals status` shows what counts";

/**
 * Ends one choice, signed, so an older copy of the file cannot bring it back while this signer
 * runs. Without a signer that signs, its line only goes, and why that is less is said.
 */
async function end(c: ApprovalsCli, m: Mine, r: ApprovalRecord): Promise<void> {
  let signed: ApprovalRecord;
  try {
    signed = await requestWithdraw(m.signer, { mesh: m.owner.mesh, role: r.role, id: r.peer.id });
  } catch (error) {
    const kept = await changeApprovals(m.path, m.owner, c.fsEnv, (all) => all.filter((x) => slotOf(x) !== slotOf(r) || newer(x, r)));
    const later = kept.find((x) => slotOf(x) === slotOf(r));
    if (later?.on === true) throw new SetupError(OVERTAKEN);
    if (later === undefined) c.io.err(`wim: it was taken out of ${m.path}, but not signed (${(error as Error).message}): a program that puts an older copy of that file back undoes it.`);
    return;
  }
  if ((await keepApproval(m.path, m.owner, c.fsEnv, signed)).on) throw new SetupError(OVERTAKEN);
}

/** `use` and `accept`: confirmed in the signer, which looks the device up in the roster and signs its id. */
async function choose(c: ApprovalsCli, role: ApprovalRole, name: string): Promise<number> {
  requirePerson(c.env, c.io, `wim approvals ${role === "approver" ? "use" : "accept"} ${name}`);
  const m = await mine(c);
  // A device that joined while this one was away is then in the roster the signer reads. Offline, the roster here has to do.
  await c.sync().catch(() => undefined);
  const code = decisionCode();
  c.io.out(`Confirm it in the signer too, if it shows this code: ${code}. Its dialog, or the terminal it runs in.`);
  const record = await requestApproval(m.signer, { mesh: m.owner.mesh, verdict: role, peer: name, code }, c.io.signal);
  const stands = await keepApproval(m.path, m.owner, c.fsEnv, record);
  if (!stands.on || stands.peer.id !== record.peer.id) throw new SetupError(OVERTAKEN);
  if (role === "approver") {
    c.io.out(`${name} now answers Claude Code's permission prompts for the sessions that use this state directory (${c.root}). The prompt here stays open too: the first answer counts.`);
    c.io.out(`On ${name}, accept this device: \`wim approvals accept <this device's name>\`. \`wim approvals off\` ends it.`);
  } else {
    c.io.out(`${name} may now ask you here. \`wim approvals autostart enable\` shows its requests from now on and after each log in; \`wim approvals serve\` does in this terminal.`);
    c.io.out(`\`wim approvals remove ${name}\` ends it.`);
  }
  return 0;
}

async function off(c: ApprovalsCli): Promise<number> {
  requirePerson(c.env, c.io, "wim approvals off");
  const m = await mine(c);
  const now = await standing(m);
  // One that does not count now would again with the roster it was made with, so it is ended too.
  const approver = now.approver ?? now.uncounted?.find((u) => u.choice.role === "approver")?.choice;
  if (approver !== undefined) await end(c, m, approver);
  c.io.out(approver !== undefined ? "No other device answers this one's permission prompts any more, open ones included." : "No other device answered this one's permission prompts.");
  return 0;
}

async function remove(c: ApprovalsCli, name: string): Promise<number> {
  requirePerson(c.env, c.io, `wim approvals remove ${name}`);
  const m = await mine(c);
  const now = await standing(m);
  const gone = [...now.askers, ...(now.uncounted ?? []).map((u) => u.choice).filter((r) => r.role === "asker")].find((r) => r.peer.name === name || r.peer.id === name);
  if (gone === undefined) throw new SetupError(`${name} is not accepted here (\`wim approvals status\` lists them)`);
  await end(c, m, gone);
  c.io.out(`${name} can no longer ask you here.`);
  return 0;
}

/** `passphrase on` and `off`: confirmed in the signer with the passphrase itself, which this command never sees. */
async function passphrase(c: ApprovalsCli, on: boolean): Promise<number> {
  requirePerson(c.env, c.io, `wim approvals passphrase ${on ? "on" : "off"}`);
  const m = await mine(c);
  const now = await requestStanding(m.signer, m.owner.mesh);
  if (now.passphrase === on) {
    c.io.out(`Nothing to change. ${yesTakes(on)}`);
    return 0;
  }
  const code = decisionCode();
  c.io.out(`The signer asks for this device's passphrase now, in its dialog or the terminal it runs in. Type it only if this code is shown there too: ${code}.`);
  await requestPassphrase(m.signer, { mesh: m.owner.mesh, on, code }, c.io.signal);
  c.io.out(yesTakes(on));
  return 0;
}

/** What "Approve once" takes on this device. */
function yesTakes(passphrase: boolean): string {
  return passphrase ? "Approve once here also asks for this device's passphrase, each time. `wim approvals passphrase off` ends that, with the passphrase." : "Approve once here is one click. `wim approvals passphrase on` makes it ask for this device's passphrase too.";
}

async function status(c: ApprovalsCli): Promise<number> {
  const m = await mine(c);
  const { approver: to, askers, uncounted = [], failed, passphrase: asks, live } = await standing(m);
  if (!live) c.io.out("The signer here does not run or is locked, so nothing is asked or answered now (`wim signer start`). What was chosen:");
  if (to === undefined) c.io.out("Asks: no other device. `wim approvals use <device>` chooses one.");
  else {
    // A device that was never seen, or not for long, cannot be sent anything: it does not answer either.
    const { kind, ms } = await c.ping(`${APPROVALS_SESSION}@${to.peer.name}`).catch(() => ({ kind: undefined, ms: undefined }));
    // The name alone proves nothing: a session of an older client, or a program's own, can have it.
    const how =
      kind !== undefined && kind !== APPROVALS_SESSION
        ? `where another session (${kind}) has the name ${APPROVALS_SESSION}: requests are not shown there until it is closed or renamed and \`wim approvals serve\` runs`
        : ms === undefined
          ? "which does not answer now: only the prompts here are shown (is `wim approvals serve` running there?)"
          : `which answers (${ms} ms)`;
    c.io.out(`Asks: ${to.peer.name} (device id ${to.peer.id}), ${how}.`);
  }
  if (askers.length === 0) c.io.out("Answers: for no other device. `wim approvals accept <device>` accepts one.");
  else {
    c.io.out(`Answers: for ${askers.map((r) => `${r.peer.name} (device id ${r.peer.id})`).join(", ")}.`);
    c.io.out((await serving(c)) ? "Requests are shown here." : "Requests are NOT shown here now: `wim approvals autostart enable`, or `wim approvals serve` in a terminal.");
  }
  for (const { choice, why } of uncounted) {
    c.io.out(`Does not count: ${choice.role === "approver" ? "asking" : "answering for"} ${choice.peer.name} (device id ${choice.peer.id}). ${why}. If you know the reason, choose it again; \`wim approvals ${choice.role === "approver" ? "off" : `remove ${choice.peer.name}`}\` ends it.`);
  }
  if (failed !== undefined) c.io.out(`Last failure: ${when(failed.at)}, a request was not answered here. ${failed.why}. ${NO_DIALOG_HELP}`);
  // Only the signer knows: the choice is sealed with its keys.
  if (asks !== undefined && (asks || askers.length > 0)) c.io.out(yesTakes(asks));
  return 0;
}

/** What to do about a request whose dialog failed. */
const NO_DIALOG_HELP = "If a window was shown, a click in it did nothing. The prompt at the other computer is still open: answer it there. To answer in a terminal here instead: `wim signer stop`, then `wim signer start --foreground`.";

/** A time as the person reads one. */
function when(at: number): string {
  const d = new Date(at);
  return `${d.toDateString()} ${d.toTimeString().slice(0, 8)}`;
}

/** Whether a `wim approvals serve` runs on this device. */
async function serving(c: ApprovalsCli): Promise<boolean> {
  const files = await c.files();
  for (const sid of await listSessions(files)) {
    const s = new SessionFiles(files, sid, c.fsEnv);
    if ((await s.load())?.kind === APPROVALS_SESSION && (await s.isLiveElsewhere())) return true;
  }
  return false;
}

async function autostart(c: ApprovalsCli, what: string): Promise<number> {
  const p = c.io.programs;
  if (p === undefined) throw new SetupError("this program cannot install a login item");
  const o: AutostartOptions = { platform: p.platform, homedir: c.io.homedir, env: c.env, root: c.root, programs: p, fsEnv: c.fsEnv, job: "approvals" };
  if (what === "status") {
    const found = await autostartStatus({ ...o, mesh: (await (await c.files()).loadConfig()).mesh });
    c.io.out(found === undefined ? "autostart: off. `wim approvals autostart enable` shows requests at each log in." : `autostart: on${found.stale ? ", for another mesh or command line (`wim approvals autostart enable` writes it again)" : ""}: ${found.where}\nlog: ${found.log}`);
    return found === undefined ? 3 : 0;
  }
  if (what !== "enable" && what !== "disable") throw new SetupError(`usage: ${APPROVALS_USAGE}`);
  requirePerson(c.env, c.io, `wim approvals autostart ${what}`);
  if (what === "disable") {
    c.io.out((await disableAutostart(o)) ? "Removed the login item. A `wim approvals serve` running now keeps running until it is stopped." : "No login item shows requests here.");
    return 0;
  }
  const m = await mine(c);
  if ((await standing(m)).askers.length === 0) throw new SetupError(NOBODY);
  const one = { ...o, mesh: m.owner.mesh };
  const before = await autostartStatus(one).catch(() => undefined);
  const item = await enableAutostart(one, "ask-gui");
  c.io.out(`Installed a login item: ${item.where}. What it prints is appended to ${item.log}.`);
  if (before?.stale === true) c.io.out("It replaces one for another mesh or command line: one login item shows the requests of one mesh.");
  if (await serving(c)) c.io.out("Requests are already shown here.");
  else if (c.io.startApprovals !== undefined) c.io.out(await c.io.startApprovals(m.owner.mesh, item.log));
  c.io.out("The signer shows them, so it must be unlocked: `wim signer autostart enable` starts it at each log in and asks for the passphrase then, once.");
  return 0;
}

const NOBODY = "no device is accepted here yet: `wim approvals accept <device>` first";

/** Waits `ms`, or until `signal` aborts. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
    if (signal.aborted) done();
  });
}

/** The options once the signer is there: at log in it may still wait for its passphrase. Undefined when stopped first. */
async function whenReady(c: ApprovalsCli): Promise<Omit<SessionOptions, "sessionKey"> | undefined> {
  for (let told = false; !c.io.signal.aborted; ) {
    try {
      return await c.options();
    } catch (error) {
      if (!(error instanceof NotReadyYet)) throw error;
      if (!told) c.io.err(`wim: waiting: ${error.message}`);
      told = true;
      await pause(c.io.retryMs ?? 5_000, c.io.signal);
    }
  }
  return undefined;
}

/**
 * Shows the accepted devices' requests at this one until it is stopped. Its first line, on stdout,
 * says it runs; whatever happens later goes to stderr, since a detached one has no stdout.
 */
async function serve(c: ApprovalsCli): Promise<number> {
  const agent = agentEnv(c.env);
  if (agent !== undefined) throw new SetupError(`${agent} is set, so an agent is running this command: start it in your own terminal, or at log in (\`wim approvals autostart enable\`)`);
  const m = await mine(c);
  if ((await standing(m)).askers.length === 0) throw new SetupError(NOBODY);
  if (await serving(c)) throw new SetupError("requests are already shown on this device (another `wim approvals serve` runs)");
  c.io.out("Showing the accepted devices' requests here, once the signer is unlocked.");
  const options = await whenReady(c);
  if (options === undefined) return 0;
  // Its card says nothing of where it runs.
  delete options.cwd;
  const s = await MeshSession.open({ ...options, name: APPROVALS_SESSION, kind: APPROVALS_SESSION, sessionKey: "approvals:serve" });
  // As a login item its errors go to that file by themselves.
  const log = join(agentDir(c.root), "approvals.log");
  const server = new ApprovalsServer(s, m, c.io, c.io.isTTY ? (line) => fs.appendFile(log, line, { mode: 0o600 }) : undefined);
  let ended: string | undefined;
  const over = new Promise<void>((resolve) => {
    const end = (why?: string): void => {
      ended ??= why;
      resolve();
    };
    c.io.signal.addEventListener("abort", () => end(), { once: true });
    if (c.io.signal.aborted) end();
    s.on("fatal", (why: string) => end(why));
    // Requests are sent to this one name: a session that got another would never see one.
    s.on("ready", (address: string) => (address.startsWith(`${APPROVALS_SESSION}@`) ? undefined : end(`another session on this device already has the name ${APPROVALS_SESSION}`)));
  });
  s.start();
  await over;
  await server.stop();
  await s.stop();
  if (ended !== undefined) throw new SetupError(ended);
  return 0;
}

/** The most one device's requests are looked at: in a minute, and at the same time. More than the signer shows or queues of one (PERMIT_PER_MINUTE, PERMIT_QUEUE). */
export const ASKS = { perMinute: 60, open: 16 };

/** Carries requests between the mesh and the signer (`serve`). */
export class ApprovalsServer {
  private readonly s: MeshSession;
  private readonly m: Mine;
  private readonly io: { err: (line: string) => void; now: () => number };
  private readonly log: ((line: string) => Promise<void>) | undefined;
  /** Each request at the signer now, by its device and id: what its asker closes is aborted there. */
  private readonly open = new Map<string, { stop: AbortController; done: Promise<void> }>();
  /** How many requests each device may still send (ASKS), and whether it was said that one is not accepted. */
  private readonly asks = new Map<string, { left: TokenBucket; told: boolean }>();

  /** `log`: where a request that was not answered is said besides `io.err`, when that is a terminal. */
  constructor(s: MeshSession, m: Mine, io: { err: (line: string) => void; now: () => number }, log?: (line: string) => Promise<void>) {
    this.log = log;
    this.s = s;
    this.m = m;
    this.io = io;
    s.on("permit", (p: PermitMessage, from: string) => this.heard(p, from));
  }

  private heard(p: PermitMessage, from: string): void {
    // Keyed by the device the frame proves it came from, so no other can close its request.
    if (p.permit.state === "closed") return this.open.get(`${p.from.device} ${p.reply_to!}`)?.stop.abort();
    const key = `${p.from.device} ${p.id}`;
    if (p.permit.state !== "ask" || p.permit.expires <= this.io.now() || this.open.has(key)) return;
    // Any device of the mesh can send these. One that sends more than a person could ever look at
    // is not even answered: its own prompts stay open, and this device has other work.
    const asks = this.asks.get(p.from.device) ?? { left: new TokenBucket(ASKS.perMinute / 60, ASKS.perMinute, this.io.now), told: false };
    this.asks.set(p.from.device, asks);
    if (!asks.left.take() || [...this.open.keys()].filter((k) => k.startsWith(`${p.from.device} `)).length >= ASKS.open) return;
    const { state: _state, ...call } = p.permit;
    const request: PermitRequest = { mesh: this.m.owner.mesh, id: p.id, asker: p.from.device, session: p.from.session, sid: p.from.sid, approver: this.m.owner.device, ...call };
    const stop = new AbortController();
    this.open.set(key, { stop, done: this.put(request, from, stop.signal).finally(() => this.open.delete(key)) });
  }

  private async say(line: string): Promise<void> {
    this.io.err(line);
    await this.log?.(`${line}\n`).catch(() => undefined);
  }

  /** Puts one request to the signer and sends back what it signed, or that no answer comes. */
  private async put(request: PermitRequest, from: string, stop: AbortSignal): Promise<void> {
    let decision: PermitDecision | undefined;
    try {
      if (await this.accepted(request.asker, from)) decision = await requestPermit(this.m.signer, request, request.expires - this.io.now(), stop);
    } catch (error) {
      if (!stop.aborted) await this.say(`wim: ${when(this.io.now())}, a request of ${from} was not answered: ${(error as Error).message}${((error as Error).cause as SignerError | undefined)?.code === "no_dialog" ? `. ${NO_DIALOG_HELP}` : ""}`);
    }
    // Closed by its asker: there is nobody to answer.
    if (stop.aborted) return;
    await this.s.permit(from, decision === undefined ? { state: "closed" } : { state: "answer", decision }, { reply_to: request.id }).catch((error: unknown) => this.io.err(`wim: the answer to ${from} was not sent: ${(error as Error).message}`));
  }

  /**
   * Whether the person accepted the device, as the file says: read here first, so any other device
   * costs the signer nothing, and one line in the log. The signer checks it again, and only that counts.
   */
  private async accepted(asker: string, from: string): Promise<boolean> {
    if (askersOf(approvalsIn(await readText(this.m.path), this.m.owner)).some((r) => r.peer.id === asker)) return true;
    const asks = this.asks.get(asker)!;
    if (!asks.told) this.io.err(`wim: a request of ${from} was not answered: you have not accepted tool calls from that device here (\`wim approvals accept\`). Said once for each device.`);
    asks.told = true;
    return false;
  }

  /** Takes every open question away. */
  async stop(): Promise<void> {
    const all = [...this.open.values()];
    for (const o of all) o.stop.abort();
    await Promise.all(all.map((o) => o.done));
  }
}
