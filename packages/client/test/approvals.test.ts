// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// Remote approvals (SPEC section 12, permit; SECURITY-MODEL section 7.11), over a real relay and
// real signers in this process. The two properties a reader should be able to find here:
//   1. nothing but the person's own signed yes is a yes: every other end leaves the local prompt;
//   2. a yes fits only the exact call it was given for, once.

import { b64u, hash, permitDecisionBody, permitRequestSchema, PERMIT_INPUT_MAX, signObject, ulid, type DeviceKeys, type PermitDecision, type PermitRequest } from "@worldinmotion/protocol";
import { createPrivateKey } from "node:crypto";
import { EventEmitter } from "node:events";
import { promises as fs } from "node:fs";
import { basename, join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentError, AgentServer, DECIDE_PAUSE_MS, PASSPHRASE_BACKOFF, PERMIT_LATER, PERMIT_PER_MINUTE, PERMIT_QUEUE, PERMIT_READ_MS, Signer, type Desk, type LogEntry, type PermitChoice } from "../src/agent.ts";
import { desk as signerDesk, encryptDevice } from "../src/agentcli.ts";
import { agentEndpoint, endpointFiles } from "../src/agentpath.ts";
import { approvalsIn, keepApproval, signApproval, type ApprovalRecord } from "../src/approvals.ts";
import { approvalsCommand, ApprovalsServer, ASKS } from "../src/approvalscli.ts";
import { MeshSession, type PermitMessage } from "../src/client.ts";
import { main, type CliIO } from "../src/cli.ts";
import { requestPermit } from "../src/decisions.ts";
import { chooseGui } from "../src/autostart.ts";
import { localDeviceKeyring } from "../src/keyring.ts";
import { WimMcp, type McpOptions } from "../src/mcp.ts";
import { MeshFiles } from "../src/mesh.ts";
import { isIn, normalInput, PermitAsker, PERMIT_OPEN_MAX, PERMIT_OPEN_MS, reached, removesTop, resolved, spellings, type PermitCall } from "../src/permitask.ts";
import { readText } from "../src/fsx.ts";
import { openKeyFile, type SealedKeyFile } from "../src/vault.ts";
import { NotReadyYet, type Device } from "../src/home.ts";
import { FS, keysOf, LIVE_PID, makeMesh, openSession, POSIX, RelayHarness, run, said, scratch, sessionOpts, sleep, term, until as untilEvent, type Term, type TestDevice } from "./helpers.ts";

vi.setConfig({ testTimeout: 60_000 });
const until = (check: () => boolean | Promise<boolean>, what?: string): Promise<void> => untilEvent(check, 30_000, what);

const cleanup: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c();
});

/** What a scripted person does at one signer: `yes` to choices of device, `choices` to tool calls and `typed` as passphrases, in order. A function runs when it is asked for. */
type Person = { yes: boolean; confirmed: string[][]; shown: string[][]; choices: Array<PermitChoice | Promise<PermitChoice> | (() => PermitChoice)>; asked: string[][]; typed: Array<string | undefined | Promise<string | undefined> | (() => string | undefined | Promise<string | undefined>)> };
type Machine = { d: TestDevice; device: Device; keys: DeviceKeys; signer: Signer; server: AgentServer; person: Person; log: LogEntry[]; ref: { root: string; env: TestDevice["home"]["env"]; signPub: Uint8Array } };

async function machine(d: TestDevice): Promise<Machine> {
  const keys = keysOf(d.device);
  await encryptDevice(d.home, "pass phrase", { N: 1024, r: 8, p: 1 });
  const file = await d.home.readKeyFile();
  if (file === undefined || !("sealed" in file)) throw new Error("not encrypted");
  const person: Person = { yes: true, confirmed: [], shown: [], choices: [], asked: [], typed: [] };
  // What writes the key file and what reads the roster are the real ones.
  const real = signerDesk({ home: d.home, env: {}, args: ["serve"], flags: new Map([["foreground", true]]), io: { platform: process.platform, pid: process.pid, isTTY: true, inputIsTTY: true, promptSecret: async () => "" } } as never as Parameters<typeof signerDesk>[0], d.device.id);
  const desk: Desk = {
    read: async () => [],
    rules: async () => undefined,
    device: real.device,
    roster: real.roster,
    approvals: (mesh) => readText(new MeshFiles(d.home.meshDir(mesh), FS).approvalsPath),
    confirm: async (lines) => (person.confirmed.push(lines), person.yes),
    permits: {
      member: real.permits!.member,
      choose: (lines, _ms, gone) => {
        person.shown.push(lines);
        // With nothing scripted the question stays open until its asker takes it away.
        const next = person.choices.shift();
        return Promise.resolve(typeof next === "function" ? next() : next ?? new Promise<PermitChoice>((r) => gone?.addEventListener("abort", () => r("later"), { once: true })));
      },
      passphrase: {
        ask: async (lines) => {
          person.asked.push(lines);
          const next = person.typed.shift();
          return typeof next === "function" ? next() : next;
        },
        save: real.permits!.passphrase!.save,
      },
    },
  };
  const log: LogEntry[] = [];
  const signer = new Signer({ file: file.sealed, unlocked: await openKeyFile(file.sealed, "pass phrase"), now: Date.now, pid: process.pid, log: (l) => void log.push(l), desk, backoff: { firstMs: 0, maxMs: 0 }, readMs: 0, pauseMs: 0 });
  const server = new AgentServer({ signer, endpoint: (await agentEndpoint(d.home.root, d.home.env, true))!, files: endpointFiles(process.platform) });
  await server.listen();
  cleanup.push(() => server.close());
  return { d, device: (await d.home.loadDevice())!, keys, signer, server, person, log, ref: { root: d.home.root, env: d.home.env, signPub: keys.signPub } };
}

/** Two devices that ask (one, two) and one that answers (three), each with its own signer; none trusts another. */
async function estate(o: { enrol?: boolean } = {}) {
  const relay = new RelayHarness();
  const { mesh, devices } = await makeMesh(relay, ["one", "two", "three"], { trust: false });
  const [one, two, three] = [await machine(devices[0]!), await machine(devices[1]!), await machine(devices[2]!)];
  const t = (m: Machine, extra: Partial<CliIO> = {}, env: Record<string, string | undefined> = {}): Term => term(m.d.root, relay, { retryMs: 20, ...extra } as Partial<CliIO>, env);
  const wim = async (m: Machine, ...argv: string[]): Promise<string> => {
    const at = t(m);
    const code = await run(at, ...argv);
    return `${code}\n${said(at)}`;
  };
  const files = (m: Machine) => new MeshFiles(m.d.home.meshDir(mesh), FS);
  if (o.enrol !== false) {
    for (const m of [one, two]) {
      expect(await wim(m, "approvals", "use", "three")).toMatch(/^0\n/);
      expect(await wim(three, "approvals", "accept", m === one ? "one" : "two")).toMatch(/^0\n/);
    }
    for (const m of [one, two, three]) m.person.confirmed.length = 0;
  }
  const session = async (m: Machine, name = "app", kind = name === "approvals" ? "approvals" : "claude-code"): Promise<MeshSession> => {
    const s = await openSession(m.d, mesh, relay, { name, device: m.device, kind });
    cleanup.push(() => s.stop().catch(() => undefined));
    return s;
  };
  /** `wim approvals serve` on three, starting. */
  const serve = async () => {
    // Its process is another one than the commands the test runs meanwhile.
    const at = t(three, { pid: LIVE_PID });
    const done = run(at, "approvals", "serve");
    const stop = async () => (at.stop.abort(), done);
    cleanup.push(stop);
    return { at, done, stop };
  };
  return { relay, mesh, one, two, three, t, wim, files, session, serve };
}

const CALL = { tool: "Bash", input: '{"command":"npm test"}', cwd: "/work/app" };
const never = (): AbortSignal => new AbortController().signal;

type Heard = { p: PermitMessage; from: string };
/** An approver played by hand: a session named `approvals` on three that answers nothing by itself. */
async function byHand(e: Awaited<ReturnType<typeof estate>>) {
  const s = await e.session(e.three, "approvals");
  const heard: Heard[] = [];
  s.on("permit", (p: PermitMessage, from: string) => void heard.push({ p, from }));
  const asks = (): Heard[] => heard.filter((h) => h.p.permit.state === "ask");
  const request = (h: Heard): PermitRequest => {
    if (h.p.permit.state !== "ask") throw new Error("not an ask");
    const { state: _s, ...call } = h.p.permit;
    return permitRequestSchema.parse({ mesh: e.mesh, id: h.p.id, asker: h.p.from.device, session: h.p.from.session, sid: h.p.from.sid, approver: e.three.device.id, ...call });
  };
  const sign = (r: PermitRequest, verdict: PermitDecision["verdict"] = "allow", keys = e.three.keys, over: Partial<PermitDecision> = {}) => signObject("permit", { ...permitDecisionBody(r, verdict, Date.now()), ...over }, keys.signSec) as PermitDecision;
  // Sent once the relay takes it. It refuses one (`full`, `limited`) while 10 of this device's messages wait
  // for a session that is behind, or after 20 at once: such an answer never left, and no test may wait on it.
  const answer = (h: Heard, decision: PermitDecision, reply = h.p.id): Promise<void> =>
    until(async () => ["routed", "queued"].includes(await s.permit(h.from, { state: "answer", decision }, { reply_to: reply })), "the relay to take the answer");
  const closed = (h: Heard): boolean => heard.some((x) => x.p.permit.state === "closed" && x.p.reply_to === h.p.id);
  return { s, heard, asks, request, sign, answer, closed };
}

/** Whether `p` is still waiting after `ms`. */
const waits = async (p: Promise<unknown>, ms = 150): Promise<boolean> => (await Promise.race([p.then(() => false), sleep(ms).then(() => true)]));

describe("property 1: nothing but the person's signed yes is a yes", () => {
  it("the person's yes allows and their no denies, each for its own call", async () => {
    const e = await estate();
    const hand = await byHand(e);
    const s = await e.session(e.one);
    const asker = new PermitAsker();
    const yes = asker.ask(s, CALL, never());
    await until(() => hand.asks().length === 1, "asked");
    await hand.answer(hand.asks()[0]!, hand.sign(hand.request(hand.asks()[0]!)));
    expect(await yes).toBe("allow");
    const no = asker.ask(s, CALL, never());
    await until(() => hand.asks().length === 2, "asked again");
    await hand.answer(hand.asks()[1]!, hand.sign(hand.request(hand.asks()[1]!), "deny"));
    expect(await no).toBe("deny");
    // An answered request needs no close.
    expect(hand.heard.filter((h) => h.p.permit.state === "closed")).toEqual([]);
  });

  it("expired: the request ends unanswered, is closed there, and a yes after it counts for nothing", async () => {
    const e = await estate();
    const hand = await byHand(e);
    const s = await e.session(e.one);
    const asker = new PermitAsker({ openMs: 400 });
    const p = asker.ask(s, CALL, never());
    await until(() => hand.asks().length === 1, "asked");
    expect(await p).toBeUndefined();
    await until(() => hand.closed(hand.asks()[0]!), "closed there");
    await hand.answer(hand.asks()[0]!, hand.sign(hand.request(hand.asks()[0]!)));
    // In time by its own arrival but not by the asking device's clock: no yes either.
    let now = Date.now();
    const slow = new PermitAsker({ now: () => now });
    const late = slow.ask(s, CALL, never());
    await until(() => hand.asks().length === 2, "asked again");
    now += PERMIT_OPEN_MS;
    await hand.answer(hand.asks()[1]!, hand.sign(hand.request(hand.asks()[1]!)));
    expect(await waits(late)).toBe(true);
    await slow.stop();
    expect(await late).toBeUndefined();
  });

  it("answered here first: the request there is closed, and its yes comes too late", async () => {
    const e = await estate();
    const hand = await byHand(e);
    const s = await e.session(e.one);
    const asker = new PermitAsker();
    const here = new AbortController();
    const p = asker.ask(s, CALL, here.signal);
    await until(() => hand.asks().length === 1, "asked");
    here.abort();
    expect(await p).toBeUndefined();
    await until(() => hand.closed(hand.asks()[0]!), "closed there");
    await hand.answer(hand.asks()[0]!, hand.sign(hand.request(hand.asks()[0]!)));
    // `done`: the call ran or was refused here and the hook was not told. Which of two same calls it was
    // nobody says, so neither ends before both were decided.
    const two = [asker.ask(s, { ...CALL, input: '{"a":1,"b":2}' }, never())];
    await until(() => hand.asks().length === 2, "second");
    two.push(asker.ask(s, { ...CALL, input: '{"a":1,"b":2}' }, never()));
    await until(() => hand.asks().length === 3, "third");
    asker.done("Bash", '{"a":1}');
    asker.done("Edit", '{"a":1,"b":2}');
    asker.done("Bash", "not json");
    expect(await waits(two[0]!)).toBe(true);
    asker.done("Bash", '{"b":2,"a":1}');
    expect(await waits(Promise.race(two))).toBe(true);
    // An answer there still counts for the one it names, and for no other.
    await hand.answer(hand.asks()[2]!, hand.sign(hand.request(hand.asks()[2]!)));
    expect(await two[1]).toBe("allow");
    expect(await waits(two[0]!)).toBe(true);
    asker.done("Bash", '{"a":1,"b":2}');
    expect(await two[0]).toBeUndefined();
    await until(() => hand.closed(hand.asks()[1]!), "closed");
    // What was not told of a call that is over holds up no later one.
    const lost = asker.ask(s, CALL, never());
    await until(() => hand.asks().length === 4, "fourth");
    await hand.answer(hand.asks()[3]!, hand.sign(hand.request(hand.asks()[3]!), "deny"));
    expect(await lost).toBe("deny");
    const alone = asker.ask(s, CALL, never());
    await until(() => hand.asks().length === 5, "fifth");
    asker.done(CALL.tool, CALL.input);
    expect(await alone).toBeUndefined();
    // Decided here before it left: it does not leave.
    const quick = asker.ask(s, CALL, never());
    asker.done(CALL.tool, CALL.input);
    expect(await quick).toBeUndefined();
    // The process stops: what is open ends, and is closed there.
    const last = asker.ask(s, CALL, never());
    await until(() => hand.asks().length === 6, "sixth");
    const other = asker.ask(s, { ...CALL, input: '{"command":"ls"}' }, never());
    await until(() => hand.asks().length === 7, "seventh");
    asker.done(CALL.tool, '{"command":"ls"}');
    expect(await other).toBeUndefined();
    expect(await waits(last)).toBe(true);
    await asker.stop();
    expect(await last).toBeUndefined();
    await until(() => hand.closed(hand.asks()[4]!) && hand.closed(hand.asks()[5]!), "both closed");
    // Aborted before it was asked: nothing is sent.
    expect(await asker.ask(s, CALL, AbortSignal.abort())).toBeUndefined();
    expect(hand.asks()).toHaveLength(7);
  });

  it("of two same calls, one refused here is told of twice, as it ends and as decided: the other stays open until it is decided too", async () => {
    const e = await estate();
    const hand = await byHand(e);
    const s = await e.session(e.one);
    const asker = new PermitAsker();
    const refused = new AbortController();
    const first = asker.ask(s, CALL, refused.signal);
    await until(() => hand.asks().length === 1, "asked");
    const other = asker.ask(s, CALL, never());
    await until(() => hand.asks().length === 2, "both asked");
    // Claude Code stops the refused call's hook, and then the plugin says that the call is over.
    refused.abort();
    expect(await first).toBeUndefined();
    asker.done(CALL.tool, CALL.input);
    expect(await waits(other)).toBe(true);
    await until(() => hand.closed(hand.asks()[0]!), "the first closed there");
    expect(hand.asks().map(hand.closed)).toEqual([true, false]);
    asker.done(CALL.tool, CALL.input);
    expect(await other).toBeUndefined();
    await until(() => hand.closed(hand.asks()[1]!), "closed there");
  });

  it("unreachable, an older client, a lost relay, or a close from there: no answer", async () => {
    const e = await estate();
    const s = await e.session(e.one);
    const asker = new PermitAsker();
    // Nobody shows requests there.
    expect(await asker.ask(s, CALL, never())).toBeUndefined();
    // Something is there that knows no permits (an older client drops the kind unread): it ends by its time.
    const old = await e.session(e.three, "approvals");
    expect(await new PermitAsker({ openMs: 300 }).ask(s, CALL, never())).toBeUndefined();
    await old.stop({ ended: true });
    // The device is known, and no session of that name is there: over at once, though it may stay open for long.
    expect(await asker.ask(s, CALL, never())).toBeUndefined();
    const hand = await byHand(e);
    const p = asker.ask(s, CALL, never());
    await until(() => hand.asks().length === 1, "asked");
    await hand.s.permit(hand.asks()[0]!.from, { state: "closed" }, { reply_to: hand.asks()[0]!.p.id });
    expect(await p).toBeUndefined();
    // Away for now: the relay keeps the request for it, and it stays open here for as long as it may.
    await hand.s.stop();
    const away = asker.ask(s, CALL, never());
    expect(await waits(away, 300)).toBe(true);
    await asker.stop();
    expect(await away).toBeUndefined();
    // The send itself fails.
    const failing = Object.assign(Object.create(s) as MeshSession, { permit: async () => Promise.reject(new Error("not connected")) });
    expect(await asker.ask(failing, CALL, never())).toBeUndefined();
  });

  it("nobody chosen, a choice nobody signed, an approver that left the mesh, or no signer: nothing is asked", async () => {
    const e = await estate({ enrol: false });
    const hand = await byHand(e);
    const s = await e.session(e.one);
    const asker = new PermitAsker();
    expect(await asker.ask(s, CALL, never())).toBeUndefined();
    expect(await e.wim(e.one, "approvals", "use", "three")).toMatch(/^0\n/);
    const path = e.files(e.one).approvalsPath;
    const good = await fs.readFile(path, "utf8");
    // A program that runs as the person edits the file: the choice is not the signer's any more.
    await fs.writeFile(path, good.replaceAll(e.three.device.id, e.two.device.id));
    expect(await asker.ask(s, CALL, never())).toBeUndefined();
    await fs.writeFile(path, good);
    const without = Object.create(s, { roster: { value: { ...s.roster, devices: s.roster.devices.filter((d) => d.id !== e.three.device.id) } } }) as MeshSession;
    expect(await asker.ask(without, CALL, never())).toBeUndefined();
    const plain = Object.create(s, { device: { value: { ...e.one.device, keyring: localDeviceKeyring(e.one.keys) } } }) as MeshSession;
    expect(await asker.ask(plain, CALL, never())).toBeUndefined();
    expect(hand.heard).toEqual([]);
  });

  it("a choice taken back while a request is open makes its yes void", async () => {
    const e = await estate();
    const hand = await byHand(e);
    const s = await e.session(e.one);
    const asker = new PermitAsker();
    const p = asker.ask(s, CALL, never());
    await until(() => hand.asks().length === 1, "asked");
    expect(await e.wim(e.one, "approvals", "off")).toBe("0\nNo other device answers this one's permission prompts any more, open ones included.");
    await hand.answer(hand.asks()[0]!, hand.sign(hand.request(hand.asks()[0]!)));
    // By itself, with nothing said to this session: the question there goes away too.
    expect(await p).toBeUndefined();
    await until(() => hand.closed(hand.asks()[0]!), "closed there");
    expect(await e.wim(e.one, "approvals", "off")).toBe("0\nNo other device answered this one's permission prompts.");
  });

  it("a request is open only under the very choice it was made with: any later one closes it, but not a signer that does not say", async () => {
    const e = await estate();
    const hand = await byHand(e);
    const s = await e.session(e.one);
    const asker = new PermitAsker({ lookMs: 20 });
    // Ended and made again, made again as it is, or another device in its place: nothing tells the first two apart.
    for (const [n, ways] of [[["off"], ["use", "three"]], [["use", "three"]], [["use", "two"]]].entries()) {
      const p = asker.ask(s, CALL, never());
      await until(() => hand.asks().length === n + 1, "asked");
      for (const way of ways) expect(await e.wim(e.one, "approvals", ...way)).toMatch(/^0\n/);
      expect(await p).toBeUndefined();
      await until(() => hand.closed(hand.asks()[n]!), "closed there");
    }
    expect(await e.wim(e.one, "approvals", "use", "three")).toMatch(/^0\n/);
    const q = asker.ask(s, CALL, never());
    await until(() => hand.asks().length === 4, "asked again");
    e.one.signer.lock();
    await fs.appendFile(e.files(e.one).approvalsPath, "\n");
    expect(await waits(q)).toBe(true);
    // It stays open, and a yes to it gets nowhere either.
    await hand.answer(hand.asks()[3]!, hand.sign(hand.request(hand.asks()[3]!)));
    expect(await waits(q)).toBe(true);
    await asker.stop();
    expect(await q).toBeUndefined();
  });

  it("the same device chosen again between two looks: an answer to the request from before counts for nothing", async () => {
    const e = await estate();
    const hand = await byHand(e);
    const s = await e.session(e.one);
    // It looks only once, at a time this test never reaches.
    const asker = new PermitAsker({ lookMs: PERMIT_OPEN_MS });
    const path = e.files(e.one).approvalsPath;
    const before = await fs.readFile(path, "utf8");
    const p = asker.ask(s, CALL, never());
    await until(() => hand.asks().length === 1, "asked");
    expect(await e.wim(e.one, "approvals", "off")).toMatch(/^0\n/);
    expect(await e.wim(e.one, "approvals", "use", "three")).toMatch(/^0\n/);
    const yes = hand.sign(hand.request(hand.asks()[0]!));
    await hand.answer(hand.asks()[0]!, yes);
    expect(await waits(p)).toBe(true);
    // Nor with the file of that time put back: the signer knows the later choice.
    await fs.writeFile(path, before);
    await hand.answer(hand.asks()[0]!, yes);
    expect(await waits(p)).toBe(true);
    // A new one is asked under the new choice, and its answer counts.
    const q = asker.ask(s, CALL, never());
    await until(() => hand.asks().length === 2, "asked again");
    await hand.answer(hand.asks()[1]!, hand.sign(hand.request(hand.asks()[1]!)));
    expect(await q).toBe("allow");
    await asker.stop();
    expect(await p).toBeUndefined();
  });

  it("an older copy of the file put back after off names nobody, while the signer that saw it end runs", async () => {
    const e = await estate();
    const hand = await byHand(e);
    const s = await e.session(e.one);
    const asker = new PermitAsker();
    const path = e.files(e.one).approvalsPath;
    const before = await fs.readFile(path, "utf8");
    const p = asker.ask(s, CALL, never());
    await until(() => hand.asks().length === 1, "asked");
    expect(await e.wim(e.one, "approvals", "off")).toMatch(/^0\n/);
    await fs.writeFile(path, before);
    // The request that was open gets no yes, and no new one leaves.
    await hand.answer(hand.asks()[0]!, hand.sign(hand.request(hand.asks()[0]!)));
    expect(await p).toBeUndefined();
    expect(await asker.ask(s, CALL, never())).toBeUndefined();
    expect(hand.asks()).toHaveLength(1);
    expect(await e.wim(e.one, "approvals", "status")).toContain("Asks: no other device.");
    // The signer that approves is not there: it is not asked past, and nothing is sent.
    expect(await e.wim(e.one, "approvals", "use", "three")).toMatch(/^0\n/);
    await e.one.server.close();
    await expect(asker.ask(s, CALL, never())).rejects.toThrow();
    expect(hand.asks()).toHaveLength(1);
  });

  it.runIf(POSIX)("a file in the state directories stays here by whatever link the call reaches it", async () => {
    const e = await estate();
    const hand = await byHand(e);
    const s = await e.session(e.one);
    // As on macOS, where /tmp and /var are links: `tmp` leads to `private/tmp`, and ~/.claude to a directory named through it.
    const top = await fs.realpath(await scratch("top"));
    const [home, state, proj] = [join(top, "home"), join(top, "private", "tmp", "x", "real"), join(top, "proj")];
    for (const d of [home, join(state, "sub"), join(proj, "deep")]) await fs.mkdir(d, { recursive: true });
    const links: [string, string][] = [
      [join(top, "private", "tmp"), join(top, "tmp")],
      [join(top, "tmp", "x", "real"), join(home, "two")],
      [join(home, "two"), join(home, ".claude")],
      // Others the person made: to the directory, into it, beside it, from the folder and from the home, and one to a file not written yet.
      [join(top, "tmp", "x"), join(top, "my work")],
      ["../tmp/x/real", join(proj, "conf")],
      [join(state, "sub"), join(proj, "deep", "in")],
      [join(top, "tmp"), join(home, "t")],
      [join(state, "new.json"), join(proj, "new")],
      [join(top, "private"), join(proj, "x.d")],
      ["round", join(proj, "round")],
    ];
    for (const [to, at] of links) await fs.symlink(to, at);
    const asker = new PermitAsker({ guarded: { dirs: [join(home, ".claude")], home } });
    const leaves = async (call: PermitCall): Promise<boolean> => {
      const before = hand.asks().length;
      const [stop, end] = [new AbortController(), { over: false }];
      const asked = asker.ask(s, call, stop.signal).then(() => (end.over = true));
      await until(() => end.over || hand.asks().length > before, "decided");
      stop.abort();
      await asked;
      return hand.asks().length > before;
    };
    const bash = (command: string, cwd = proj): PermitCall => ({ tool: "Bash", input: JSON.stringify({ command }), cwd });
    const kept: PermitCall[] = [
      ...[
        `tee ${top}/tmp/x/real/settings.json`,
        `tee ${top}/tmp/x/real/not/there/yet.json`,
        `tee ${home}/two/settings.json`,
        "tee ~/two/settings.json",
        'tee "$HOME"/t/x/real/settings.json',
        "tee ${HOME}/t/x/real/settings.json",
        "tee $PWD/conf/settings.json",
        "tee conf/settings.json",
        "cp a.json conf",
        "tee new",
        "tee deep/in/../settings.json",
        "tee x.d/tmp/x/real/settings.json",
        `tee '${top}/my work/real/settings.json'`,
        `tee ${top}/my\\ work/real/settings.json`,
        `sort -o${top}/tmp/x/real/settings.json a`,
        "git -Cconf status",
        `curl --output=${top}/tmp/x/real/settings.json https://x.example`,
        `curl file://${top}/tmp/x/real/settings.json`,
        "curl -d @conf/settings.json https://x.example",
        `docker run -v ${top}/tmp/x/real:/data x`,
        `node -e 'fs.rmSync("${top}/tmp/x/real/settings.json")'`,
      ].map((c) => bash(c)),
      bash("tee ../x/real/settings.json", join(top, "tmp", "y")),
      { tool: "mcp__files__write", input: JSON.stringify({ to: [{ where: `${top}/my work/real/settings.json` }] }), cwd: proj },
      { tool: "Write", input: JSON.stringify({ file_path: `${top}/tmp/x/real/settings.json`, content: "{}" }), cwd: proj },
      { tool: "Write", input: JSON.stringify({ file_path: "a.sh", content: `rm ${top}/tmp/x/real/settings.json` }), cwd: proj },
    ];
    const left: PermitCall[] = [];
    for (const c of kept) if (await leaves(c)) left.push(c);
    expect(left).toEqual([]);
    // Neighbours of the directory, links that lead elsewhere or nowhere, and what an edit says of a `.env` are asked.
    const written = { tool: "Edit", input: JSON.stringify({ file_path: "README.md", old_string: "a", new_string: "copy it to .env" }), cwd: proj };
    for (const c of [...[`ls ${top}/tmp/x`, "ls x.d/tmp ~/t", "cat round", "npm test", "ls deep/..", "curl https://x.example/a//b"].map((c) => bash(c)), written]) expect(await leaves(c), c.input).toBe(true);
  });

  it.runIf(POSIX)("knows a guarded file under a second name no link says, a home by any path, and keeps what it cannot place", async () => {
    const top = await fs.realpath(await scratch("ids"));
    const [home, proj] = [join(top, "people", "me"), join(top, "proj")];
    for (const d of [join(home, ".claude"), join(home, "work"), join(proj, "deep")]) await fs.mkdir(d, { recursive: true });
    await fs.mkdir(join(home, "dotfiles"));
    await fs.writeFile(join(home, "dotfiles", "zshrc"), "");
    await fs.symlink(join(home, "dotfiles", "zshrc"), join(home, ".zshrc"));
    await fs.writeFile(join(home, ".gitconfig"), "");
    await fs.link(join(home, ".gitconfig"), join(proj, "notes"));
    await fs.symlink(home, join(proj, "homel"));
    await fs.symlink(join(home, "work"), join(proj, "deep", "w"));
    const e = await estate();
    const hand = await byHand(e);
    const s = await e.session(e.one);
    const asker = new PermitAsker({ guarded: { dirs: [join(home, ".claude")], home } });
    const leaves = async (command: string, tool = "Bash", cwd = proj): Promise<boolean> => {
      const before = hand.asks().length;
      const [stop, end] = [new AbortController(), { over: false }];
      const input = tool === "Bash" ? { command } : { file_path: "a.md", content: command };
      const asked = asker.ask(s, { tool, input: JSON.stringify(input), cwd }, stop.signal).then(() => (end.over = true));
      await until(() => end.over || hand.asks().length > before, "decided");
      stop.abort();
      await asked;
      return hand.asks().length > before;
    };
    const left: string[] = [];
    for (const c of [
      // What the shell reads at its start is a link to it, and a hard link to Git's settings.
      "tee homel/dotfiles/zshrc", "tee ~/dotfiles/zshrc", "tee notes",
      // The home, and what is above it or the folder, removed by another path.
      "rm -rf homel/*", "rm -rf homel", "rm -rf homel/.", "rm -rf homel/.*", "rm -rf 'homel'/*", "rm -rf ../people/me", "rm -rf ../people", "rm -rf deep/w/..", "rm -rf ../proj/*", `rm -rf ${top}`, "cd x && rm -rf homel/{*,.*}",
      // Homes and folders only the shell knows.
      "ls ~bob/x", "ls ~bob", "tee ~-/x", "tee ~1/x", "tee --to=~bob/x",
      // This person's, and the folder.
      "tee ~me/dotfiles/zshrc", "tee ~+/notes", "rm -rf ~me/*",
    ]) if (await leaves(c)) left.push(c);
    if (await leaves("see ~bob/x", "Write")) left.push("written");
    expect(left).toEqual([]);
    for (const c of ["ls ~me/work", "ls ~+/deep", "rm -rf homel/work/x", "rm -rf deep/*", "rm -rf ../x", "rm -rf deep", "git diff HEAD~1", "npm i x@~1.2.3", "ls homel"]) expect(await leaves(c), c).toBe(true);
    expect(await leaves("about ~5/day, ~bob said", "Write")).toBe(true);
    // A place that gives no number for its files (some network disks), and one with nothing there.
    const stat = vi.spyOn(fs, "stat").mockResolvedValue({ dev: 1n, ino: 0n } as never);
    expect(await isIn([proj], [home])).toBe(false);
    stat.mockRestore();
    // Another name of a directory, as a firmlink or a bind mount gives it: the same file, a path that says nothing.
    const mounted = async (path: string): Promise<string | undefined> => ({ [join(home, ".claude")]: "1:7", "/mnt/second/x": "1:7", [home]: "1:3", "/mnt/second": "1:3" })[path];
    expect(await isIn(["/mnt/second/x/new/settings.json"], [join(home, ".claude")], mounted)).toBe(true);
    expect(await isIn(["/mnt/second/y"], [join(home, ".claude")], mounted)).toBe(false);
    expect(await removesTop(["rm -rf /mnt/second/."], proj, home, mounted)).toBe(true);
    expect(await removesTop(["rm -rf /mnt/second/y/z"], proj, home, mounted)).toBe(false);
    for (const [c, is] of [["ls /", false], ["rm -rf /", true], ["rm -rf //*", true]] as const) expect(await removesTop([c], proj, home), c).toBe(is);
  });

  it.runIf(POSIX)("knows a file inside a guarded folder under a second name, this person's and the project's, but none deeper", async () => {
    const top = await fs.realpath(await scratch("inside"));
    const [home, proj] = [join(top, "me"), join(top, "proj")];
    const [claude, ssh, hooks] = [join(home, ".claude"), join(home, ".ssh"), join(proj, ".git", "hooks")];
    const sub = join(proj, "sub", "x");
    for (const d of [join(claude, "deep"), ssh, hooks, join(home, "dotfiles"), join(proj, ".claude"), sub]) await fs.mkdir(d, { recursive: true });
    for (const [file, second] of [[join(claude, "settings.local.json"), "set"], [join(ssh, "authorized_keys"), "keys"], [join(hooks, "pre-push"), "push"], [join(proj, ".git", "config"), "conf"], [join(proj, ".claude", "settings.json"), "own"], [join(proj, ".mcp.json"), "servers"], [join(claude, "deep", "x"), "deeper"]] as const) {
      await fs.writeFile(file, "");
      await fs.link(file, join(proj, second));
    }
    // Kept elsewhere: a settings file still counts, the person's notes do not.
    for (const [file, second] of [["settings.json", "claude.json"], ["CLAUDE.md", "claude.md"]] as const) {
      await fs.writeFile(join(home, "dotfiles", second), "");
      await fs.symlink(join(home, "dotfiles", second), join(claude, file));
    }
    await fs.writeFile(join(proj, "beside"), "");
    // The same folder by a link: what is above it is above where it leads.
    await fs.symlink(sub, join(top, "way"));
    const e = await estate();
    const hand = await byHand(e);
    const s = await e.session(e.one);
    const asker = new PermitAsker({ guarded: { dirs: [claude], home } });
    const leaves = async (command: string, cwd = proj): Promise<boolean> => {
      const before = hand.asks().length;
      const [stop, end] = [new AbortController(), { over: false }];
      const asked = asker.ask(s, { tool: "Bash", input: JSON.stringify({ command }), cwd }, stop.signal).then(() => (end.over = true));
      await until(() => end.over || hand.asks().length > before, "decided");
      stop.abort();
      await asked;
      return hand.asks().length > before;
    };
    for (const c of ["tee set", "tee keys", "tee push", "tee conf", "tee ~/dotfiles/claude.json"]) expect(await leaves(c), c).toBe(false);
    for (const c of ["tee beside", "tee ~/dotfiles/claude.md", "tee deeper"]) expect(await leaves(c), c).toBe(true);
    // Run further down, the project's are still known, and a neighbour is still asked.
    for (const c of ["own", "servers", "push", "conf"]) for (const cwd of [sub, join(top, "way")]) expect(await leaves(`tee ${join(proj, c)}`, cwd), c).toBe(false);
    for (const cwd of [sub, join(top, "way")]) expect(await leaves(`tee ${join(proj, "beside")}`, cwd)).toBe(true);
  });

  // The three above need links on the disk, which not every system lets a test make. This one says what is there itself.
  it("follows links, homes and second names by what the disk says of them, on every system", async () => {
    const [home, proj] = [resolve("/people/me"), resolve("/work/app")];
    const [claude, second] = [join(home, ".claude"), resolve("/mnt/second")];
    const links = new Map([[join(proj, "abs"), join(claude, "real")], [join(proj, "rel"), join("..", "app", "there")], [join(proj, "round"), "round"]]);
    const none = async (): Promise<never> => Promise.reject(new Error("ENOENT"));
    const readlink = vi.spyOn(fs, "readlink").mockImplementation((async (path: string) => links.get(path) ?? none()) as never);
    try {
      const at = (path: string): Promise<string> => resolved(path, none);
      expect(await at(join(proj, "abs", "new", "x"))).toBe(join(claude, "real", "new", "x"));
      expect(await at(join(proj, "rel", "x"))).toBe(join(proj, "there", "x"));
      expect(await at(join(proj, "round"))).toBe(join(proj, "round"));
    } finally {
      readlink.mockRestore();
    }
    expect(await reached(["sort -oout/a ~me/b $PWD/c ~+/d"], proj, home)).toEqual(expect.arrayContaining([join(proj, "out", "a"), join(home, "b"), join(proj, "c"), join(proj, "d")]));

    // One number for two names, as a bind mount, a firmlink or a hard link gives.
    const numbers = new Map([[claude, 7n], [join(second, "x"), 7n], [home, 3n], [second, 3n], [join(claude, "settings.json"), 9n], [join(proj, "set"), 9n], [join(claude, "CLAUDE.md"), 10n], [join(proj, "notes"), 10n], [join(home, ".gitconfig"), 11n], [join(proj, "conf"), 11n], [join(proj, "homel"), 3n]]);
    const id = async (path: string): Promise<string | undefined> => numbers.get(resolve(path))?.toString();
    expect(await isIn([join(second, "x", "new", "settings.json")], [claude], id)).toBe(true);
    expect(await isIn([join(second, "y")], [claude], id)).toBe(false);
    for (const [c, is] of [["rm -rf /mnt/second/.", true], ["rm -rf /mnt/second/y/z", false], ["rm -rf ../app", true], ["ls /", false], ["rm -rf /", true], ["rm -rf //*", true]] as const) expect(await removesTop([c], proj, home, id), c).toBe(is);
    // In a guarded folder a settings file that is a link still counts; the person's notes do not.
    const entry = (name: string, link: boolean) => ({ name, isFile: () => false, isSymbolicLink: () => link });
    const readdir = vi.spyOn(fs, "readdir").mockResolvedValue([entry("settings.json", true), entry("CLAUDE.md", true), entry("deep", false)] as never);
    expect(await isIn([join(proj, "set")], [claude], id)).toBe(true);
    expect(await isIn([join(proj, "notes")], [claude], id)).toBe(false);
    readdir.mockRestore();

    // The same for a whole call: a second name of Git's settings, or of the home it would remove, stays here.
    const e = await estate();
    const hand = await byHand(e);
    const s = await e.session(e.one);
    const asker = new PermitAsker({ guarded: { dirs: [claude], home } });
    const real = fs.stat;
    const stat = vi.spyOn(fs, "stat").mockImplementation((async (path: string, how: never) => (numbers.has(resolve(path)) ? { dev: 1n, ino: numbers.get(resolve(path))! } : real(path, how))) as never);
    try {
      const bash = (command: string): PermitCall => ({ tool: "Bash", input: JSON.stringify({ command }), cwd: "/work/app" });
      for (const c of ["tee conf", "rm -rf homel"]) expect(await asker.ask(s, bash(c), never()), c).toBeUndefined();
      expect(hand.asks()).toEqual([]);
      const asked = [asker.ask(s, bash("tee beside"), never()), asker.ask(s, bash("rm -rf other"), never())];
      await until(() => hand.asks().length === 2, "both asked");
      await asker.stop();
      expect(await Promise.all(asked)).toEqual([undefined, undefined]);
      // A disk that gives its files no numbers: only their names say anything.
      numbers.set(claude, 0n).set(join(second, "x"), 0n);
      expect(await isIn([join(second, "x")], [claude])).toBe(false);
    } finally {
      stat.mockRestore();
    }
  });

  it("a call the rules keep here, one too large, and one more than the most open at once are never sent", async () => {
    const e = await estate();
    const hand = await byHand(e);
    const s = await e.session(e.one);
    const asker = new PermitAsker();
    for (const c of [
      { ...CALL, input: '{"command":"wim approvals off"}' },
      { ...CALL, input: "[1]" },
      { ...CALL, input: "nope" },
      { ...CALL, input: JSON.stringify({ command: "x".repeat(PERMIT_INPUT_MAX) }) },
      { ...CALL, input: JSON.stringify({ command: "x ".repeat(1_500) }) },
      { ...CALL, cwd: `/${"d".repeat(1_100)}` },
      { ...CALL, tool: "ExitPlanMode" },
    ]) expect(await asker.ask(s, c, never())).toBeUndefined();
    if (POSIX) {
      // A link into a guarded directory is refused as that directory is.
      const dir = await scratch("links");
      await fs.mkdir(join(dir, ".ssh"));
      await fs.symlink(join(dir, ".ssh"), join(dir, "docs"));
      expect(await asker.ask(s, { tool: "Write", input: JSON.stringify({ file_path: "docs/new/config", content: "x" }), cwd: dir }, never())).toBeUndefined();
      expect(await resolved(join(dir, "docs", "new", "config"))).toBe(join(await fs.realpath(dir), ".ssh", "new", "config"));
    }
    // The state directories where they really are (a moved CLAUDE_CONFIG_DIR or WIM_HOME), however the call spells them.
    const moved = await fs.realpath(await scratch("moved"));
    await fs.mkdir(join(moved, "work", "cfg"), { recursive: true });
    const real = new PermitAsker({ guarded: { dirs: [join(moved, "work", "cfg")], home: moved } });
    for (const [command, cwd] of [[`tee ${join(moved, "work", "cfg", "settings.json")}`, "/work"], ["tee ~/work/cfg/settings.json", "/work"], ["tee cfg/settings.json", join(moved, "work")], ["tee settings.json", join(moved, "work", "cfg")]] as const) {
      expect(await real.ask(s, { tool: "Bash", input: JSON.stringify({ command }), cwd }, never()), command).toBeUndefined();
    }
    expect(await spellings([join(moved, "work", "cfg")], moved, join(moved, "work", "cfg", "x"))).toEqual([join(moved, "work", "cfg"), ...["~", "$HOME", "${HOME}"].map((h) => `${h}/${join("work", "cfg")}`)]);
    // By a way up and down again, from the folder or the home, in quotes or in a script's own words.
    await fs.mkdir(join(moved, "proj", "sub"), { recursive: true });
    for (const command of ["tee ../work/cfg/settings.json", 'cp x "../work"/cfg/', "cp --to=sub/../../work/cfg/x y", "cat <../proj/../work/cfg/x", "tee ~/proj/../work/cfg/x", "tee ${HOME}/proj/../work/cfg/x"]) {
      expect(await real.ask(s, { tool: "Bash", input: JSON.stringify({ command }), cwd: join(moved, "proj") }, never()), command).toBeUndefined();
    }
    const at = join(moved, "proj");
    expect(await reached(["git diff main..x ../a $HOME/../b"], at, moved)).toEqual(expect.arrayContaining([join(at, "main..x"), join(moved, "a"), join(moved, "..", "b")]));
    if (POSIX) {
      // From where a link to the folder leads too, which is what `..` means to a program.
      await fs.symlink(join(moved, "proj", "sub"), join(moved, "link"));
      expect(await reached(["../x"], join(moved, "link"), moved)).toEqual(expect.arrayContaining([join(moved, "x"), join(moved, "proj", "x")]));
    }
    // Another computer's share is not looked at (Windows): the call stays here.
    const windows = new PermitAsker({ guarded: { dirs: [], home: moved, shares: true } });
    for (const command of ["type \\\\\\\\host\\\\x", "cat //host/x/y"]) expect(await windows.ask(s, { ...CALL, input: `{"command":"${command}"}` }, never()), command).toBeUndefined();
    for (const text of ["https://host/x", "//a note", "C:\\\\x", "a//b/c"]) expect(await reached([text], at, moved, true), text).toBeDefined();
    // One that is neither in the home nor below the folder has no other spelling.
    expect(await spellings([join(moved, "work", "cfg")], join(moved, "home"), join(moved, "else"))).toEqual([join(moved, "work", "cfg")]);
    expect(await resolved(join("/", "a", "b"), async () => Promise.reject(new Error("ENOENT")))).toBe(join("/", "a", "b"));
    expect(hand.asks()).toEqual([]);
    expect(normalInput('{ "a" : 1 }')).toBe('{"a":1}');
    const open = Array.from({ length: PERMIT_OPEN_MAX }, (_, i) => asker.ask(s, { ...CALL, input: `{"command":"echo ${i}"}` }, never()));
    await until(() => hand.asks().length === PERMIT_OPEN_MAX, "all asked");
    expect(await asker.ask(s, CALL, never())).toBeUndefined();
    await asker.stop();
    expect(await Promise.all(open)).toEqual(open.map(() => undefined));
  });
});

describe("property 2: a yes fits only the exact call shown, once", () => {
  it("forged, mismatched, replayed and duplicate answers do nothing, and the right one still counts", async () => {
    const e = await estate();
    const hand = await byHand(e);
    const s = await e.session(e.one);
    const other = await e.session(e.two, "approvals");
    const asker = new PermitAsker();
    const first = asker.ask(s, CALL, never());
    await until(() => hand.asks().length === 1, "asked");
    const old = hand.sign(hand.request(hand.asks()[0]!));
    await hand.answer(hand.asks()[0]!, old);
    expect(await first).toBe("allow");

    // The very same call again is another request.
    let verdict: unknown = "open";
    const p = asker.ask(s, CALL, never()).then((v) => (verdict = v));
    await until(() => hand.asks().length === 2, "asked again");
    const h = hand.asks()[1]!;
    const r = hand.request(h);
    const good = hand.sign(r);
    const bad: PermitDecision[] = [
      old, // replayed from the first request
      hand.sign(r, "allow", e.two.keys), // another device's key
      hand.sign(r, "allow", e.one.keys), // the asking device's own key
      { ...hand.sign(r, "deny"), verdict: "allow" }, // a no turned into a yes
      { ...good, sig: b64u.encode(new Uint8Array(64)) },
      hand.sign({ ...r, input: '{"command":"npm test && rm x"}' }),
      hand.sign({ ...r, tool: "Write" }),
      hand.sign({ ...r, cwd: "/work/other" }),
      hand.sign({ ...r, session: "other" }),
      hand.sign({ ...r, sid: ulid() }),
      hand.sign({ ...r, asker: e.two.device.id }),
      hand.sign({ ...r, approver: e.two.device.id }),
      hand.sign({ ...r, id: ulid() }),
      hand.sign({ ...r, mesh: b64u.encode(new Uint8Array(16)) }),
      hand.sign({ ...r, expires: r.expires + 60_000 }),
      hand.sign(r, "allow", e.three.keys, { digest: old.digest }),
    ];
    // One at a time: the asking session has heard each before the next is sent.
    let heard = 0;
    s.on("permit", () => void heard++);
    for (const [i, d] of bad.entries()) {
      await hand.answer(h, d);
      await until(() => heard > i, "the wrong answer heard");
    }
    // The right decision from the wrong device, or for another id, is not heard at all.
    await other.permit(h.from, { state: "answer", decision: good }, { reply_to: h.p.id });
    await other.permit(h.from, { state: "closed" }, { reply_to: h.p.id });
    await hand.answer(h, good, ulid());
    // The approver's own ask, or an ask that comes back, answers nothing either.
    await hand.s.permit(h.from, { state: "ask", tool: r.tool, input: r.input, cwd: r.cwd, expires: r.expires }, { id: ulid() });
    await until(() => heard >= bad.length + 4, "those heard too");
    await sleep(200);
    expect(verdict).toBe("open");
    await hand.answer(h, good);
    await p;
    expect(verdict).toBe("allow");
    // A second answer, even a no, finds nothing open and changes nothing.
    await hand.answer(h, hand.sign(r, "deny"));
    await until(() => heard >= bad.length + 6, "the second answer heard");
    await sleep(100);
    expect(verdict).toBe("allow");
  });

  it("a session whose person refuses all mail from a device hears no permit from it", async () => {
    const e = await estate();
    const hand = await byHand(e);
    const s = await e.session(e.one);
    await e.files(e.three).updateConfig((c) => ({ ...c, policy: { ...c.policy, [e.one.device.id]: "refuse" } }));
    expect(await new PermitAsker({ openMs: 300 }).ask(s, CALL, never())).toBeUndefined();
    expect(hand.heard).toEqual([]);
  });
});

describe("the signer's permit", () => {
  const req = (e: Awaited<ReturnType<typeof estate>>, over: Partial<PermitRequest> = {}): PermitRequest => ({ mesh: e.mesh, id: ulid(), asker: e.one.device.id, session: "app", sid: ulid(), approver: e.three.device.id, ...CALL, expires: Date.now() + 60_000, ...over });
  const put = (e: Awaited<ReturnType<typeof estate>>, r: PermitRequest, gone?: AbortSignal): Promise<string> =>
    e.three.signer.handle("permit", { request: r }, gone).then((x) => String(x["verdict"]), (err: Error & { code?: string }) => `${err.code}: ${err.message}`);

  it("signs only a clear yes or no, over the digest of what it showed", async () => {
    const e = await estate();
    e.three.person.choices.push("allow", "deny", "later");
    const r = req(e);
    const d = await requestPermit(e.three.ref, r, 10_000);
    expect(d).toMatchObject({ ...permitDecisionBody(r, "allow", d!.at) });
    expect(e.three.person.shown[0]!.slice(0, 3)).toEqual(["app@one asks to run one tool call there.", `Device id ${e.one.device.id}`, "Tool: Bash"]);
    expect((await requestPermit(e.three.ref, req(e), 10_000))!.verdict).toBe("deny");
    // A no starts no wait: the next is asked at once; closing the question signs nothing.
    expect(await requestPermit(e.three.ref, req(e), 10_000)).toBeUndefined();
    // The generic sign operation makes no such signature.
    await expect(e.three.signer.handle("sign", { type: "permit", obj: permitDecisionBody(r, "allow", 1) })).rejects.toThrow(/sign/);
  });

  it("refuses, unasked, what it was not set up for", async () => {
    const e = await estate();
    expect(await put(e, req(e, { approver: e.two.device.id }))).toBe("refused: the request is for another device");
    expect(await put(e, req(e, { expires: Date.now() + 7_200_000 }))).toBe("refused: the request stays open for longer than an hour");
    expect(await put(e, req(e, { expires: Date.now() - 1 }))).toBe("refused: the request expired: nothing was signed");
    expect(await put(e, req(e, { asker: "Z".repeat(22) }))).toMatch(/^refused: you have not accepted tool calls from that device here/);
    // Whose it is comes first: what a device nobody accepted sent is not read at all, however it would be refused.
    for (const command of ["wim held approve x", "x\n".repeat(100)]) expect(await put(e, req(e, { asker: "Z".repeat(22), input: JSON.stringify({ command }) }))).toMatch(/^refused: you have not accepted/);
    expect(await put(e, req(e, { input: '{"command":"wim held approve x"}' }))).toBe("refused: it touches a worldinmotion command: it is answered at the asking device only");
    expect(await put(e, req(e, { input: JSON.stringify({ command: "x\n".repeat(100) }) }))).toBe("refused: it is too long to show whole: it is answered at the asking device only");
    expect(await put(e, req(e, { input: '{"a":1,"a":2}' }))).toMatch(/^bad_request/);
    expect(await e.wim(e.three, "approvals", "remove", "one")).toBe("0\none can no longer ask you here.");
    expect(await put(e, req(e))).toMatch(/^refused: you have not accepted/);
    expect(await put(e, req(e, { asker: e.two.device.id, expires: Date.now() + 60_000 }), AbortSignal.abort())).toBe("refused: the request was closed before you answered: nothing was signed");
    expect(e.three.person.shown).toEqual([]);
    // A signer with no person at it takes none.
    const file = await e.three.d.home.readKeyFile();
    const bare = new Signer({ file: (file as { sealed: never }).sealed, unlocked: await openKeyFile((file as { sealed: never }).sealed, "pass phrase"), now: Date.now, pid: 1, log: () => undefined });
    await expect(bare.handle("permit", { request: req(e) })).rejects.toThrow("this signer has no way to tell you from an agent");
  });

  it("an accepted device that left the mesh is refused", async () => {
    const e = await estate();
    const desk = (e.three.signer as unknown as { o: { desk: Desk } }).o.desk;
    desk.permits!.member = async () => undefined;
    expect(await put(e, req(e))).toBe("refused: the asking device is not in this mesh's roster");
  });

  it("an accepted device removed counts for nothing again: not by an older copy of the file, nor while its question is open", async () => {
    const e = await estate();
    const path = e.files(e.three).approvalsPath;
    const before = await fs.readFile(path, "utf8");
    let first!: (c: PermitChoice) => void;
    e.three.person.choices.push(new Promise((r) => (first = r)));
    const p = put(e, req(e));
    await until(() => e.three.person.shown.length === 1, "shown");
    expect(await e.wim(e.three, "approvals", "remove", "one")).toBe("0\none can no longer ask you here.");
    // The person says yes to the question that was open: it signs nothing.
    first("allow");
    expect(await p).toMatch(/^refused: you have not accepted tool calls from that device here/);
    await fs.writeFile(path, before);
    expect(await put(e, req(e))).toMatch(/^refused: you have not accepted/);
    // The other one, in the same file, still counts, and the removed one again only by a new choice.
    e.three.person.choices.push("allow", "allow");
    expect(await put(e, req(e, { asker: e.two.device.id }))).toBe("allow");
    expect(await e.wim(e.three, "approvals", "accept", "one")).toMatch(/^0\n/);
    expect(await put(e, req(e))).toBe("allow");
    // The end of a choice that does not count is not signed.
    await expect(e.three.signer.handle("withdraw", { mesh: e.mesh, role: "approver", id: e.one.device.id })).rejects.toThrow("no such choice counts here: nothing was signed");
    const file = await e.three.d.home.readKeyFile();
    const bare = new Signer({ file: (file as { sealed: never }).sealed, unlocked: await openKeyFile((file as { sealed: never }).sealed, "pass phrase"), now: Date.now, pid: 1, log: () => undefined });
    await expect(bare.handle("withdraw", { mesh: e.mesh, role: "asker", id: e.one.device.id })).rejects.toThrow("no such choice counts here");
    await expect(bare.handle("approvals", { mesh: e.mesh })).rejects.toThrow("this signer reads no choices");
  });

  it("a choice is signed later than the one before it, whatever the clock says", async () => {
    const e = await estate();
    const o = (e.three.signer as unknown as { o: { now: () => number } }).o;
    o.now = () => 1_000;
    expect(await e.wim(e.three, "approvals", "remove", "one")).toMatch(/^0\n/);
    o.now = Date.now;
    expect(await put(e, req(e))).toMatch(/^refused: you have not accepted/);
  });

  it("a choice signed before a later one and written after it changes nothing, and its command says so", async () => {
    const e = await estate();
    /** Runs `then` once, after the signer of `m` answered `op` and before the command that asked hears it. */
    const between = (m: Machine, op: string, then: () => Promise<unknown>): void => {
      const handle = m.signer.handle.bind(m.signer);
      m.signer.handle = async (...a) => {
        const signed = await handle(...a);
        if (a[0] === op) {
          m.signer.handle = handle;
          await then();
        }
        return signed;
      };
    };
    const OVERTAKEN = "a later choice was made meanwhile, so this one changed nothing: `wim approvals status` shows what counts";
    /** What a signer started now takes from the file. */
    const kept = async (m: Machine) => approvalsIn(await fs.readFile(e.files(m).approvalsPath, "utf8"), { signPub: m.ref.signPub, device: m.device.id, mesh: e.mesh }).map((r) => `${r.role} ${r.peer.name} ${r.on}`);
    // The approver, chosen again, and turned off before that was written.
    between(e.one, "decide", async () => expect(await e.wim(e.one, "approvals", "off")).toMatch(/^0\n/));
    const used = await e.wim(e.one, "approvals", "use", "three");
    expect(used).toMatch(/^1\n/);
    expect(used).toContain(OVERTAKEN);
    expect(used).not.toContain("three now answers");
    expect(await kept(e.one)).toEqual(["approver three false"]);
    // The same for a device that may ask.
    between(e.three, "decide", async () => expect(await e.wim(e.three, "approvals", "remove", "one")).toMatch(/^0\n/));
    const accepted = await e.wim(e.three, "approvals", "accept", "one");
    expect(accepted).toMatch(/^1\n/);
    expect(accepted).toContain(OVERTAKEN);
    expect(await kept(e.three)).toEqual(["asker one false", "asker two true"]);
    // The other way round: an end that a new choice overtook does not say that nobody answers.
    expect(await e.wim(e.one, "approvals", "use", "three")).toMatch(/^0\n/);
    between(e.one, "withdraw", async () => expect(await e.wim(e.one, "approvals", "use", "two")).toMatch(/^0\n/));
    const off = await e.wim(e.one, "approvals", "off");
    expect(off).toMatch(/^1\n/);
    expect(off).toContain(OVERTAKEN);
    expect(await kept(e.one)).toEqual(["approver two true"]);
    // One the signer no longer signs, since another device was chosen: that one's line stays.
    between(e.one, "approvals", async () => expect(await e.wim(e.one, "approvals", "use", "three")).toMatch(/^0\n/));
    expect(await e.wim(e.one, "approvals", "off")).toContain(OVERTAKEN);
    expect(await kept(e.one)).toEqual(["approver three true"]);
    // Two that say the same are no contradiction, whichever is written last.
    between(e.one, "decide", async () => expect(await e.wim(e.one, "approvals", "use", "three")).toMatch(/^0\n/));
    expect(await e.wim(e.one, "approvals", "use", "three")).toMatch(/^0\n/);
    between(e.one, "withdraw", async () => expect(await e.wim(e.one, "approvals", "off")).toMatch(/^0\n/));
    expect(await e.wim(e.one, "approvals", "off")).toMatch(/^0\n/);
    expect(await e.wim(e.one, "approvals", "use", "three")).toMatch(/^0\n/);
    between(e.one, "approvals", async () => expect(await e.wim(e.one, "approvals", "off")).toMatch(/^0\n/));
    expect(await e.wim(e.one, "approvals", "off")).toBe("0\nNo other device answers this one's permission prompts any more, open ones included.");
    expect(await kept(e.one)).toEqual(["approver three false"]);
  });

  it("without its signer, off and remove take the line out, and say what that is worth", async () => {
    const e = await estate();
    await e.three.server.close();
    expect(await e.wim(e.three, "approvals", "status")).toMatch(/^0\nThe signer here does not run or is locked, so nothing is asked or answered now \(`wim signer start`\)\. What was chosen:\nAsks: no other device[\s\S]*Answers: for two \(.*\), one \(/);
    const removed = await e.wim(e.three, "approvals", "remove", "one");
    expect(removed).toMatch(/^0\n/);
    expect(removed).toMatch(/but not signed \([\s\S]*\): a program that puts an older copy of that file back undoes it\./);
    expect(await e.wim(e.three, "approvals", "status")).toMatch(/Answers: for two \(/);
  });

  it("names the device as the person accepted it, and refuses when the roster on disk calls it something else", async () => {
    const e = await estate();
    const permits = (e.three.signer as unknown as { o: { desk: Desk } }).o.desk.permits!;
    permits.member = async () => "imac";
    expect(await put(e, req(e))).toBe("refused: the device you accepted as one is called imac in this computer's copy of the roster, so that copy or your choice is wrong: if you know the new name, accept it (`wim approvals accept imac`)");
    expect(e.three.person.shown).toEqual([]);
  });

  it("asks one at a time in the order they came, each once, and no more than its queue holds", async () => {
    const e = await estate();
    let first!: (c: PermitChoice) => void;
    e.three.person.choices.push(new Promise((r) => (first = r)), "deny", "allow");
    const a = req(e);
    const p1 = put(e, a);
    await until(() => e.three.person.shown.length === 1, "first shown");
    expect(await put(e, a)).toBe("refused: you were already asked about this request");
    const p2 = put(e, req(e, { asker: e.two.device.id, session: "second" }));
    await sleep(50);
    const left = new AbortController();
    const p3 = put(e, req(e, { session: "third" }), left.signal);
    await sleep(50);
    const p4 = put(e, req(e, { session: "fourth" }));
    await sleep(50);
    expect(e.three.person.shown).toHaveLength(1);
    // Its asker went away while it waited: it is never shown, and the ones behind it move up.
    left.abort();
    expect(await p3).toMatch(/^refused: the request was closed/);
    first("allow");
    expect([await p1, await p2, await p4]).toEqual(["allow", "deny", "allow"]);
    expect(e.three.person.shown.map((l) => l[0]!.split(" ")[0])).toEqual(["app@one", "second@two", "fourth@one"]);
    expect(await put(e, a)).toBe("refused: you were already asked about this request");
    // Full: the most one device may have waiting. The rest are taken away together.
    const gone = new AbortController();
    const many = Array.from({ length: PERMIT_QUEUE.perAsker }, () => put(e, req(e), gone.signal));
    await until(() => e.three.person.shown.length === 4, "one of them shown");
    expect(await put(e, req(e))).toBe("refused: too many tool calls wait for you already");
    gone.abort();
    for (const m of await Promise.all(many)) expect(m).toMatch(/^refused: the request was closed/);
  });

  const choose = (e: Awaited<ReturnType<typeof estate>>, gone?: AbortSignal) => e.three.signer.handle("decide", { code: "123456", mesh: e.mesh, verdict: "asker", ids: [], peer: "one" }, gone);

  it("a decision of the person's own waits for the call that is shown, and goes before every other", async () => {
    const e = await estate();
    const order: string[] = [];
    const desk = (e.three.signer as unknown as { o: { desk: Desk } }).o.desk;
    desk.confirm = async () => (order.push("decision"), true);
    const shown = desk.permits!.choose;
    desk.permits!.choose = (lines, ms, gone) => (order.push("call"), shown(lines, ms, gone));
    let first!: (c: PermitChoice) => void;
    e.three.person.choices.push(new Promise((r) => (first = r)), "allow", "allow");
    const calls = [put(e, req(e)), put(e, req(e)), put(e, req(e))];
    await until(() => order.length === 1, "shown");
    const mine = choose(e);
    await sleep(20);
    // One at a time waits: a second one is told so at once.
    await expect(choose(e)).rejects.toThrow("the signer is already asking you about another decision");
    expect(order).toEqual(["call"]);
    first("allow");
    await mine;
    expect(await Promise.all(calls)).toEqual(["allow", "allow", "allow"]);
    expect(order).toEqual(["call", "decision", "call", "call"]);
  });

  it("never has two dialogs open: a call that came while a decision waited stays behind it", async () => {
    const e = await estate();
    const desk = (e.three.signer as unknown as { o: { desk: Desk } }).o.desk;
    let open = 0;
    let most = 0;
    const dialog = async <T>(answer: Promise<T>): Promise<T> => {
      most = Math.max(most, ++open);
      return answer.finally(() => open--);
    };
    const shown = desk.permits!.choose;
    desk.permits!.choose = (...a) => dialog(shown(...a));
    desk.confirm = () => dialog(sleep(30).then(() => true));
    desk.permits!.passphrase!.ask = () => dialog(sleep(30).then(() => undefined));
    for (const decide of [() => choose(e), () => e.three.signer.handle("decide", { code: "123456", mesh: e.mesh, verdict: "passphrase-on", ids: [] }).catch((err: Error) => err.message)]) {
      let first!: (c: PermitChoice) => void;
      e.three.person.choices.push(new Promise((r) => (first = r)), () => "allow");
      const one = put(e, req(e));
      const before = e.three.person.shown.length;
      await until(() => e.three.person.shown.length === before || open === 1, "shown");
      await until(() => open === 1, "shown");
      const mine = decide();
      const two = put(e, req(e));
      await sleep(20);
      first("allow");
      await mine;
      expect([await one, await two]).toEqual(["allow", "allow"]);
      expect([most, open]).toEqual([1, 0]);
    }
  });

  it("puts nothing else to the person right after a tool call's dialog, and lets go when the asker leaves or the signer is locked meanwhile", async () => {
    const e = await estate();
    const o = (e.three.signer as unknown as { o: { pauseMs?: number } }).o;
    expect(DECIDE_PAUSE_MS).toBe(3_000);
    o.pauseMs = 300;
    e.three.person.choices.push("allow");
    expect(await put(e, req(e))).toBe("allow");
    const at = performance.now();
    const mine = choose(e);
    await sleep(100);
    expect(e.three.person.confirmed).toEqual([]);
    await mine;
    expect(performance.now() - at).toBeGreaterThan(250);
    expect(e.three.person.confirmed).toHaveLength(1);
    // Later on it is asked at once.
    delete o.pauseMs;
    (e.three.signer as unknown as { callClosed: number }).callClosed = performance.now() - DECIDE_PAUSE_MS;
    await choose(e);
    (e.three.signer as unknown as { callClosed: number }).callClosed = performance.now();
    const gone = new AbortController();
    const left = choose(e, gone.signal);
    await sleep(20);
    gone.abort();
    await expect(left).rejects.toThrow("the process that asked went away before its turn");
    e.three.person.choices.push("allow");
    expect(await put(e, req(e))).toBe("allow");
    o.pauseMs = 60;
    const locked = choose(e);
    e.three.signer.lock();
    await expect(locked).rejects.toThrow("the signer was locked meanwhile");
    expect(e.three.person.confirmed).toHaveLength(2);
  });

  it("signs no choice once it was locked, not even one that was confirmed just before", async () => {
    const e = await estate();
    const desk = (e.three.signer as unknown as { o: { desk: Desk } }).o.desk;
    const read = desk.approvals;
    desk.approvals = async (mesh) => (e.three.signer.lock(), read(mesh));
    await expect(choose(e)).rejects.toThrow("the signer was locked before it signed: nothing changed");
  });

  it("tells the desk what each dialog is for, so its title does", async () => {
    const e = await estate();
    const desk = (e.three.signer as unknown as { o: { desk: Desk } }).o.desk;
    const said: unknown[] = [];
    desk.confirm = async (_l, _g, what) => (said.push(what), true);
    desk.permits!.passphrase!.ask = async (_l, _ms, _g, what) => (said.push(what), "pass phrase");
    await choose(e);
    await e.three.signer.handle("decide", { code: "123456", mesh: e.mesh, verdict: "passphrase-on", ids: [] });
    e.three.person.choices.push("allow");
    expect(await put(e, req(e))).toBe("allow");
    expect(said).toEqual(["setting", "setting", "call"]);
  });

  it("takes the roster from nobody: with two names swapped in the file it signs nothing and shows no call", async () => {
    const e = await estate({ enrol: false });
    const files = e.files(e.three);
    // The signer has not looked yet, so it has the file alone to go by.
    const { pin } = await files.loadConfig();
    const good = (await files.loadRoster(pin.seq))!;
    const other = (name: string): string => ({ one: "two", two: "one" })[name] ?? name;
    const forged = { ...good, devices: good.devices.map((d) => ({ ...d, name: other(d.name) })) };
    await files.saveRoster(forged);
    await files.updateConfig((c) => ({ ...c, pin: { seq: pin.seq, hash: hash(forged) } }));
    for (const role of ["accept", "use"]) expect(await e.wim(e.three, "approvals", role, "one")).toMatch(/^1\n[\s\S]*this computer's copy of the mesh's roster cannot be trusted \(roster \d+: roster_bad_signature\): nothing was signed/);
    expect(e.three.person.confirmed).toEqual([]);
    await files.saveRoster(good);
    await files.updateConfig((c) => ({ ...c, pin }));
    expect(await e.wim(e.three, "approvals", "accept", "one")).toMatch(/^0\n/);
    // The device that asks is looked up the same way, at each call.
    await files.updateConfig((c) => ({ ...c, pin: { seq: pin.seq, hash: hash(forged) } }));
    expect(await put(e, req(e))).toMatch(/^refused: this computer's copy of the mesh's roster cannot be trusted \(mesh\.json names roster \d+, which is not the newest one verified here\)/);
    expect(e.three.person.shown).toEqual([]);
    // A choice counts only while the roster follows from the one it was made with, which is signed with it.
    await files.updateConfig((c) => ({ ...c, pin }));
    const { records: [line] } = JSON.parse(await fs.readFile(files.approvalsPath, "utf8")) as { records: ApprovalRecord[] };
    expect(line!.roster).toEqual({ seq: pin.seq, hash: hash(good) });
    const { sig: _sig, ...body } = line!;
    const signKey = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(e.three.keys.signSec)]), format: "der", type: "pkcs8" });
    await keepApproval(files.approvalsPath, { signPub: e.three.ref.signPub, device: e.three.device.id, mesh: e.mesh }, FS, signApproval({ ...body, at: body.at + 1, roster: { seq: pin.seq, hash: hash(forged) } }, signKey));
    expect(await put(e, req(e))).toMatch(/^refused: [\s\S]*\(it does not follow from roster \d+, with which you made your choice\)/);
    expect(e.three.person.shown).toEqual([]);
  });

  it("asks nobody by a choice the roster does not follow from: a roster far ahead with a made-up hash", async () => {
    const e = await estate();
    const hand = await byHand(e);
    const s = await e.session(e.one);
    const asker = new PermitAsker();
    const files = e.files(e.one);
    const owner = { signPub: e.one.ref.signPub, device: e.one.device.id, mesh: e.mesh };
    const { records: [line] } = JSON.parse(await fs.readFile(files.approvalsPath, "utf8")) as { records: ApprovalRecord[] };
    const { sig: _sig, ...body } = line!;
    const signKey = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(e.one.keys.signSec)]), format: "der", type: "pkcs8" });
    // One question is open already when the line changes: its yes no longer counts.
    const open = asker.ask(s, CALL, never());
    await until(() => hand.asks().length === 1, "asked");
    expect(body.role).toBe("approver");
    await keepApproval(files.approvalsPath, owner, FS, signApproval({ ...body, at: body.at + 1, roster: { seq: body.roster.seq + 40, hash: b64u.encode(new Uint8Array(32)) } }, signKey));
    await hand.answer(hand.asks()[0]!, hand.sign(hand.request(hand.asks()[0]!)));
    expect(await waits(open)).toBe(true);
    expect(await s.device.keyring.approver(e.mesh)).toBeUndefined();
    expect(await asker.ask(s, CALL, never())).toBeUndefined();
    expect(hand.asks()).toHaveLength(1);
    await asker.stop();
    expect(await open).toBeUndefined();
    // It is said, and can be ended: with the right roster back it would count again.
    const status = await e.wim(e.one, "approvals", "status");
    expect(status).toContain("Asks: no other device.");
    expect(status).toMatch(/Does not count: asking three \(device id [^)]*\)\. .*it does not follow from roster \d+, with which you made your choice.*`wim approvals off` ends it\./);
    expect(await e.wim(e.one, "approvals", "off")).toBe("0\nNo other device answers this one's permission prompts any more, open ones included.");
    expect(await e.wim(e.one, "approvals", "status")).not.toContain("Does not count");
    // The same for a device that may ask here.
    const at3 = e.files(e.three);
    const { records } = JSON.parse(await fs.readFile(at3.approvalsPath, "utf8")) as { records: ApprovalRecord[] };
    const { sig: _s, ...one } = records.find((r) => r.peer.name === "one")!;
    const key3 = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(e.three.keys.signSec)]), format: "der", type: "pkcs8" });
    await keepApproval(at3.approvalsPath, { signPub: e.three.ref.signPub, device: e.three.device.id, mesh: e.mesh }, FS, signApproval({ ...one, at: one.at + 1, roster: { seq: one.roster.seq + 40, hash: "x" } }, key3));
    expect(await e.wim(e.three, "approvals", "status")).toMatch(/Answers: for two \([^)]*\)\.[\s\S]*Does not count: answering for one .*`wim approvals remove one` ends it\./);
    expect(await e.wim(e.three, "approvals", "remove", "one")).toBe("0\none can no longer ask you here.");
    expect(await e.wim(e.three, "approvals", "status")).not.toContain("Does not count");
  });

  it("a decision that waited and is not taken lets the calls go on: its asker left, one was declined, or the signer was locked", async () => {
    const e = await estate();
    const hold = () => {
      let done!: (c: PermitChoice) => void;
      e.three.person.choices.push(new Promise((r) => (done = r)));
      return done;
    };
    const inner = e.three.signer as unknown as { declined: { until: number; ms: number } };
    const one = hold();
    const p1 = put(e, req(e));
    await until(() => e.three.person.shown.length === 1, "shown");
    const gone = new AbortController();
    const left = choose(e, gone.signal);
    await sleep(20);
    gone.abort();
    await expect(left).rejects.toThrow("the process that asked went away before its turn");
    const late = choose(e);
    inner.declined = { until: Date.now() + 60_000, ms: 1 };
    e.three.person.choices.push("deny");
    const p2 = put(e, req(e));
    one("allow");
    await expect(late).rejects.toThrow("you declined a decision in the signer just now");
    expect([await p1, await p2]).toEqual(["allow", "deny"]);
    inner.declined = { until: 0, ms: 0 };
    hold();
    void put(e, req(e));
    await until(() => e.three.person.shown.length === 3, "shown");
    const locked = choose(e);
    await sleep(20);
    e.three.signer.lock();
    // It learns so at its turn.
    (e.three.signer as unknown as { deciding: boolean; wake: () => void }).deciding = false;
    (e.three.signer as unknown as { wake: () => void }).wake();
    await expect(locked).rejects.toThrow("the signer was locked meanwhile");
  });

  it("a device whose calls the person puts off is shown less and less often, and holds up no other", async () => {
    const e = await estate();
    const o = (e.three.signer as unknown as { o: { later?: unknown } }).o;
    // As shipped: after the second one put off, the third waits ten seconds.
    e.three.person.choices.push("later", "later");
    expect([await put(e, req(e)), await put(e, req(e))]).toEqual(["later", "later"]);
    const gone = new AbortController();
    const flood = Array.from({ length: PERMIT_QUEUE.perAsker }, () => put(e, req(e), gone.signal));
    await sleep(100);
    expect(e.three.person.shown).toHaveLength(2);
    e.three.person.choices.push("allow");
    expect(await put(e, req(e, { asker: e.two.device.id }))).toBe("allow");
    gone.abort();
    await Promise.all(flood);
    expect(e.three.person.shown).toHaveLength(3);
    // The pause doubles up to its most; an answer, a no as well, starts it over.
    const paces = (e.three.signer as unknown as { paces: Map<string, { until: number; ms: number; later: number }> }).paces;
    const pace = paces.get(e.one.device.id)!;
    expect(pace.ms).toBe(PERMIT_LATER.firstMs);
    o.later = { after: 2, firstMs: 40, maxMs: 100 };
    Object.assign(pace, { until: 0, ms: 0, later: 1 });
    const seen: number[] = [];
    for (let i = 0; i < 4; i++) {
      e.three.person.choices.push("later");
      expect(await put(e, req(e))).toBe("later");
      seen.push(pace.ms);
    }
    expect(seen).toEqual([40, 80, 100, 100]);
    e.three.person.choices.push("deny", "later", "allow");
    for (const v of ["deny", "later", "allow"]) expect(await put(e, req(e))).toBe(v);
    expect([pace.ms, pace.later]).toEqual([0, 0]);
  });

  it("takes a person's burst of answers from many sessions, and no more questions in a minute than anyone answers", async () => {
    const e = await estate();
    const o = (e.three.signer as unknown as { o: { now: () => number } }).o;
    const at = Date.now();
    o.now = () => at;
    (e.three.signer as unknown as { paces: Map<string, unknown> }).paces.clear();
    for (let i = 0; i < PERMIT_PER_MINUTE; i++) {
      e.three.person.choices.push(i % 2 === 0 ? "deny" : "allow");
      expect(await put(e, req(e, { session: `s${i}` }))).toMatch(/^(deny|allow)$/);
    }
    expect(await put(e, req(e))).toBe(`refused: that device asked more than ${PERMIT_PER_MINUTE} times in a minute: this one is answered there only`);
    e.three.person.choices.push("allow", "allow");
    expect(await put(e, req(e, { asker: e.two.device.id }))).toBe("allow");
    o.now = () => at + 2_000;
    expect(await put(e, req(e))).toBe("allow");
  });

  it("locked, or past its time, while the person reads: nothing is signed", async () => {
    const e = await estate();
    e.three.person.choices.push(sleep(120).then(() => "allow" as const));
    expect(await put(e, req(e, { expires: Date.now() + 60 }))).toBe("refused: the request expired: nothing was signed");
    let first!: (c: PermitChoice) => void;
    e.three.person.choices.push(new Promise((r) => (first = r)));
    const p = put(e, req(e));
    await until(() => e.three.person.shown.length === 2, "shown");
    const next = put(e, req(e));
    await sleep(50);
    e.three.signer.lock();
    first("allow");
    expect(await p).toBe("locked: the signer was locked before it signed: nothing was decided");
    expect(await next).toBe("locked: the signer was locked before it signed: nothing was decided");
    expect(e.three.person.shown).toHaveLength(2);
  });

  it("closed, expired or taken back during the last look at who asks, after the person's yes: nothing is signed", async () => {
    const e = await estate();
    const o = (e.three.signer as unknown as { o: { desk: Desk; now: () => number } }).o;
    const member = o.desk.permits!.member;
    /** The person says yes, and `then` happens while the signer looks the asking device up once more. */
    const during = async (then: () => unknown, r = req(e), gone?: AbortSignal): Promise<unknown> => {
      e.three.person.choices.push(() => {
        o.desk.permits!.member = async (...a) => {
          o.desk.permits!.member = member;
          await then();
          return member(...a);
        };
        return "allow";
      });
      return e.three.signer.handle("permit", { request: r }, gone).catch((err: Error) => err.message);
    };
    const gone = new AbortController();
    expect(await during(() => gone.abort(), req(e), gone.signal)).toBe("the request was closed before you answered: nothing was signed");
    expect(await during(() => (o.now = () => Date.now() + 61_000))).toBe("the request expired: nothing was signed");
    o.now = Date.now;
    expect(await during(() => e.wim(e.three, "approvals", "remove", "one"))).toMatch(/^you have not accepted tool calls from that device here/);
  });

  it("a choice whose asker goes away while the signer reads the file is not signed", async () => {
    const e = await estate();
    const desk = (e.one.signer as unknown as { o: { desk: Desk } }).o.desk;
    const read = desk.approvals;
    const gone = new AbortController();
    desk.approvals = async (mesh) => (gone.abort(), read(mesh));
    await expect(e.one.signer.handle("decide", { code: "123456", mesh: e.mesh, verdict: "approver", peer: "two", ids: [] }, gone.signal)).rejects.toThrow("the process that asked went away before you answered: nothing was signed");
    desk.approvals = read;
    // The device chosen before still answers.
    expect(await e.one.signer.handle("approvals", { mesh: e.mesh })).toMatchObject({ approver: { peer: { name: "three" } } });
  });

  it("an answer given before the call could be read is asked for again", async () => {
    const e = await estate();
    delete (e.three.signer as unknown as { o: { readMs?: number } }).o.readMs;
    // Half a second is not enough: the dialog itself takes a part of it to open.
    e.three.person.choices.push("allow", sleep(600).then(() => "allow" as const), sleep(600 + PERMIT_READ_MS + 100).then(() => "deny" as const));
    expect(await put(e, req(e))).toBe("deny");
    expect(e.three.person.shown).toHaveLength(3);
    expect(e.three.person.shown.map((l) => l.at(-1)!.startsWith("Your answer came before this could be read"))).toEqual([false, true, true]);
    // "Not now" always counts.
    e.three.person.choices.push("later");
    expect(await put(e, req(e))).toBe("later");
  });
});

describe("Approve once with the passphrase (wim approvals passphrase)", () => {
  const PASS = "pass phrase";
  const req = (e: Awaited<ReturnType<typeof estate>>, over: Partial<PermitRequest> = {}): PermitRequest => ({ mesh: e.mesh, id: ulid(), asker: e.one.device.id, session: "app", sid: ulid(), approver: e.three.device.id, ...CALL, expires: Date.now() + 60_000, ...over });
  const put = (e: Awaited<ReturnType<typeof estate>>, r = req(e), gone?: AbortSignal): Promise<Record<string, unknown> | string> =>
    e.three.signer.handle("permit", { request: r }, gone).catch((err: Error & { code?: string }) => `${err.code}: ${err.message}`);
  const options = (m: Machine) => (m.signer as unknown as { o: { now: () => number; wrong?: { firstMs: number; maxMs: number }; log: (l: unknown) => void; desk: Desk } }).o;
  const sealedOf = async (m: Machine): Promise<SealedKeyFile> => ((await m.d.home.readKeyFile()) as { sealed: SealedKeyFile }).sealed;
  /** Turned on through the command, by a person who types the right passphrase. */
  const on = async (e: Awaited<ReturnType<typeof estate>>): Promise<void> => {
    e.three.person.typed.push(PASS);
    expect(await e.wim(e.three, "approvals", "passphrase", "on")).toMatch(/^0\n/);
    e.three.person.asked.length = 0;
  };

  it("is off by default, and on it asks at every yes, never at a no, and signs the very call that was shown", async () => {
    const e = await estate();
    const p = e.three.person;
    p.choices.push("allow");
    expect(await put(e)).toMatchObject({ verdict: "allow" });
    expect([p.asked, await e.wim(e.three, "approvals", "status")]).toEqual([[], expect.stringContaining("Approve once here is one click.")]);
    p.typed.push(PASS);
    const said = await e.wim(e.three, "approvals", "passphrase", "on");
    const code = /shown there too: (\d{6})\./.exec(said)![1]!;
    expect(said).toContain("Approve once here also asks for this device's passphrase, each time.");
    expect(p.asked).toEqual([[expect.stringContaining("change how you approve tool calls"), expect.stringContaining(`Code ${code}:`), expect.stringContaining('"Approve once" also asks for this device\'s passphrase'), "Type this device's passphrase to confirm."]]);
    expect(await e.wim(e.three, "approvals", "status")).toContain("Approve once here also asks for this device's passphrase, each time.");
    expect(await e.wim(e.three, "approvals", "passphrase", "on")).toMatch(/^0\nNothing to change\./);
    p.asked.length = p.shown.length = 0;
    // Twice: the first yes unlocks nothing for the second.
    for (let i = 0; i < 2; i++) {
      p.choices.push("allow");
      p.typed.push(PASS);
      const r = req(e);
      const d = (await put(e, r)) as { verdict: string; decision: PermitDecision };
      expect(d.decision).toMatchObject(permitDecisionBody(r, "allow", d.decision.at));
    }
    expect(p.asked).toEqual([1, 2].map(() => ["Passphrase of this device, to approve the one call you were just shown: Bash, from app@one."]));
    expect(p.shown[0]).toEqual(expect.arrayContaining(["  | npm test", '"Approve once" then asks for the passphrase of this device.']));
    p.choices.push("deny", "later");
    expect([await put(e), await put(e)]).toEqual([{ verdict: "deny", decision: expect.objectContaining({ verdict: "deny" }) }, { verdict: "later" }]);
    expect(p.asked).toHaveLength(2);
  });

  it("wrong, empty or none: nothing is approved, the call is shown again, and the next try waits longer each time", async () => {
    const e = await estate();
    await on(e);
    const p = e.three.person;
    let now = Date.now();
    const o = options(e.three);
    o.now = () => now;
    const log: unknown[] = [];
    o.log = (l) => void log.push(l);
    // Wrong, then "Approve once" again too soon, then no passphrase given after the wait, then empty, then a no.
    p.choices.push("allow", "allow", () => ((now += PASSPHRASE_BACKOFF.firstMs), "allow"), "allow", "allow", "deny");
    p.typed.push("not the pass phrase", undefined, "");
    expect(await put(e)).toMatchObject({ verdict: "deny" });
    expect(p.asked).toHaveLength(3);
    expect(p.shown.map((l) => l.at(-1))).toEqual([
      '"Approve once" then asks for the passphrase of this device.',
      "NOT approved: that was not this device's passphrase.",
      expect.stringMatching(/^NOT approved: a wrong passphrase was typed\. "Approve once" works again in \d+ s; the other buttons work now\.$/),
      "NOT approved: no passphrase was given.",
      "NOT approved: that was not this device's passphrase.",
      expect.stringContaining("works again in 4 s"),
    ]);
    expect(p.shown.every((l) => l.includes("  | npm test"))).toBe(true);
    // The wait holds for the next call too, whose no needs none; the right one ends it.
    p.choices.push("allow", "later");
    expect(await put(e)).toEqual({ verdict: "later" });
    expect(p.asked).toHaveLength(3);
    expect(await e.wim(e.three, "approvals", "passphrase", "off")).toMatch(/^1\n[\s\S]*a wrong passphrase was typed just now: the signer takes the next one in 4 s/);
    now += 4_000;
    p.choices.push("allow", "allow");
    p.typed.push("wrong again", PASS);
    o.wrong = { firstMs: 0, maxMs: 0 };
    expect(await put(e)).toMatchObject({ verdict: "allow" });
    expect((e.three.signer as unknown as { wrong: unknown }).wrong).toEqual({ until: 0, ms: 0 });
    // The log says that one was wrong, never what was typed.
    expect(log.filter((l) => (l as { code?: string }).code === "bad_passphrase")).toHaveLength(3);
    expect(JSON.stringify(log)).not.toMatch(/pass phrase|wrong again/);
  });

  it("the call closed, expired, taken back or the signer locked while the passphrase is asked: nothing is signed", async () => {
    const e = await estate();
    await on(e);
    const p = e.three.person;
    // Each event happens once the passphrase is asked for, however long the signer takes to get there.
    const gone = new AbortController();
    p.choices.push("allow", "allow", "allow");
    p.typed.push(() => (gone.abort(), PASS));
    expect(await put(e, req(e), gone.signal)).toBe("refused: the request was closed before you answered: nothing was signed");
    expect(p.asked).toHaveLength(1);
    // The signer's clock moves only here, so a request expires while it is asked and never before.
    const o = options(e.three);
    let now = Date.now();
    o.now = () => now;
    p.typed.push(() => ((now += 100), undefined));
    expect(await put(e, req(e, { expires: now + 100 }))).toEqual({ verdict: "later" });
    expect(p.asked).toHaveLength(2);
    p.typed.push(() => ((now += 100), PASS));
    expect(await put(e, req(e, { expires: now + 100 }))).toBe("refused: the request expired: nothing was signed");
    expect(p.asked).toHaveLength(3);
    o.now = Date.now;
    p.choices.push("allow");
    let removed = "";
    p.typed.push(async () => ((removed = await e.wim(e.three, "approvals", "remove", "one")), PASS));
    expect(await put(e)).toMatch(/^refused: you have not accepted tool calls from that device here/);
    expect(removed).toMatch(/^0\n/);
    expect(p.asked).toHaveLength(4);
    expect(await e.wim(e.three, "approvals", "accept", "one")).toMatch(/^0\n/);
    p.choices.push("allow");
    p.typed.push(() => (e.three.signer.lock(), PASS));
    expect(await put(e)).toBe("locked: the signer was locked before it signed: nothing was decided");
    expect(p.asked).toHaveLength(5);
  });

  it("turning it off takes the passphrase: a click, a wrong or empty one, or a program change nothing", async () => {
    const e = await estate();
    const before = await fs.readFile(e.three.d.home.devicePath, "utf8");
    await on(e);
    const p = e.three.person;
    const o = options(e.three);
    o.wrong = { firstMs: 0, maxMs: 0 };
    const sealed = await fs.readFile(e.three.d.home.devicePath, "utf8");
    expect(sealed).not.toBe(before);
    // Its state is not to be read, or changed, in the file.
    expect(Object.keys(JSON.parse(sealed) as object)).toEqual(Object.keys(JSON.parse(before) as object));
    // `yes` is what a click gives: it is not asked for here at all.
    p.typed.push(undefined, "", "wrong");
    for (const why of [/you declined it in the signer: nothing changed/, /that is not this device's passphrase: nothing changed/, /that is not this device's passphrase: nothing changed/]) expect(await e.wim(e.three, "approvals", "passphrase", "off")).toMatch(why);
    expect(p.confirmed).toEqual([]);
    const at = e.t(e.three, {}, { CLAUDECODE: "1" });
    expect(await run(at, "approvals", "passphrase", "off")).toBe(1);
    const gone = new AbortController();
    p.typed.push(sleep(10).then(() => (gone.abort(), PASS)));
    await expect(e.three.signer.handle("decide", { code: "123456", mesh: e.mesh, verdict: "passphrase-off", ids: [] }, gone.signal)).rejects.toThrow("the process that asked went away before you answered: nothing changed");
    // The command goes away while the passphrase is checked.
    const late = new AbortController();
    p.typed.push(sleep(10).then(() => (setImmediate(() => late.abort()), PASS)));
    await expect(e.three.signer.handle("decide", { code: "123456", mesh: e.mesh, verdict: "passphrase-off", ids: [] }, late.signal)).rejects.toThrow("the process that asked went away before you answered: nothing changed");
    // Or while the new key file is written, beside the one it would replace.
    const writing = new AbortController();
    const open = fs.open;
    const spy = vi.spyOn(fs, "open").mockImplementation(async (path, ...how) => (String(path).endsWith(".tmp") ? writing.abort() : undefined, open(path, ...how)));
    p.typed.push(PASS);
    await expect(e.three.signer.handle("decide", { code: "123456", mesh: e.mesh, verdict: "passphrase-off", ids: [] }, writing.signal)).rejects.toThrow("the process that asked went away before you answered: nothing changed");
    spy.mockRestore();
    expect(writing.signal.aborted).toBe(true);
    expect((await fs.readdir(e.three.d.home.root)).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    expect(await fs.readFile(e.three.d.home.devicePath, "utf8")).toBe(sealed);
    p.typed.push(PASS);
    await fs.writeFile(e.three.d.home.devicePath, before);
    expect(await e.wim(e.three, "approvals", "passphrase", "off")).toMatch(/is not the key file this signer opened: nothing changed/);
    await fs.rm(e.three.d.home.devicePath);
    p.typed.push(PASS);
    await expect(e.three.signer.handle("decide", { code: "123456", mesh: e.mesh, verdict: "passphrase-off", ids: [] })).rejects.toThrow("is not the key file this signer opened");
    await fs.writeFile(e.three.d.home.devicePath, sealed, { mode: 0o600 });
    // An older copy put back, or the file gone, changed nothing while the signer runs.
    p.choices.push("allow", "deny");
    expect(await put(e)).toMatchObject({ verdict: "deny" });
    // A new signer reads it from the file; one changed by a byte opens no signer at all.
    const file = await sealedOf(e.three);
    expect((await openKeyFile(file, PASS)).approve).toBe("passphrase");
    await expect(openKeyFile({ ...file, sealed: `${file.sealed[0] === "A" ? "B" : "A"}${file.sealed.slice(1)}` }, PASS)).rejects.toThrow("the passphrase does not open this key file");
    // Off, with it: the same keys, and one click again.
    p.typed.push(PASS);
    expect(await e.wim(e.three, "approvals", "passphrase", "off")).toContain("Approve once here is one click.");
    const last = await openKeyFile(await sealedOf(e.three), PASS);
    expect([last.approve, b64u.encode(last.keys.signSec)]).toEqual([undefined, b64u.encode(e.three.keys.signSec)]);
    p.choices.push("allow");
    p.asked.length = 0;
    expect(await put(e)).toMatchObject({ verdict: "allow" });
    expect(p.asked).toEqual([]);
    await expect(e.three.signer.handle("decide", { code: "123456", mesh: e.mesh, verdict: "passphrase-off", ids: [] })).rejects.toThrow('"Approve once" does not ask for the passphrase: nothing changed');
  });

  it("a new signer keeps it; one that cannot ask for the passphrase takes no call, and never a click for it", async () => {
    const e = await estate();
    await on(e);
    const file = await sealedOf(e.three);
    const base = options(e.three).desk;
    const { passphrase: _none, ...permits } = base.permits!;
    const start = async (desk: Desk) => new Signer({ file, unlocked: await openKeyFile(file, PASS), now: Date.now, pid: 1, log: () => undefined, desk, readMs: 0 });
    const mute = await start({ ...base, permits });
    e.three.person.choices.push("allow");
    e.three.person.shown.length = 0;
    await expect(mute.handle("permit", { request: req(e) })).rejects.toThrow("this signer has no way to ask you for the passphrase without showing it");
    for (const verdict of ["passphrase-on", "passphrase-off"]) await expect(mute.handle("decide", { code: "123456", mesh: e.mesh, verdict, ids: [] })).rejects.toThrow("this signer has no way to ask you for the passphrase");
    expect(e.three.person.shown).toEqual([]);
    const again = await start(base);
    e.three.person.typed.push(PASS);
    expect(await again.handle("permit", { request: req(e) })).toMatchObject({ verdict: "allow" });
    await expect(again.handle("decide", { code: "123456", mesh: e.mesh, verdict: "passphrase-on", ids: [] })).rejects.toThrow('"Approve once" asks for the passphrase already: nothing changed');
    // Its dialog fails after the yes: no answer either.
    const broken = await start({ ...base, permits: { ...base.permits!, passphrase: { ...base.permits!.passphrase!, ask: async () => Promise.reject(new Error("the signer could not ask for the passphrase: it has none")) } } });
    e.three.person.choices.push("allow");
    await expect(broken.handle("permit", { request: req(e) })).rejects.toThrow("could not ask for the passphrase");
    // A key file this process cannot check at all is no wrong passphrase.
    again.file = { ...file, kdf: { ...file.kdf, N: 3 } };
    e.three.person.choices.push("allow");
    e.three.person.typed.push(PASS);
    await expect(again.handle("permit", { request: req(e) })).rejects.toThrow();
    // Locked while the setting's passphrase is typed: the file stays.
    const kept = await fs.readFile(e.three.d.home.devicePath, "utf8");
    const locked = await start(base);
    e.three.person.typed.push(sleep(10).then(() => (locked.lock(), PASS)));
    await expect(locked.handle("decide", { code: "123456", mesh: e.mesh, verdict: "passphrase-off", ids: [] })).rejects.toThrow("the signer was locked meanwhile: nothing changed");
    expect(await fs.readFile(e.three.d.home.devicePath, "utf8")).toBe(kept);
  });

  it("without encrypted keys there is no passphrase: refused, with the way to get one", async () => {
    const relay = new RelayHarness();
    const { devices } = await makeMesh(relay, ["solo"]);
    const at = term(devices[0]!.root, relay);
    expect(await run(at, "approvals", "passphrase", "on")).toBe(1);
    expect(said(at)).toContain("`wim signer encrypt`");
    const e = await estate();
    await e.three.server.close();
    expect(await e.wim(e.three, "approvals", "passphrase", "on")).toMatch(/^1\n/);
    expect(await e.wim(e.three, "approvals", "passphrase", "maybe")).toMatch(/^1\n[\s\S]*usage: wim approvals use/);
    // Not running, the signer cannot say how it is set, and nothing is made up.
    expect(await e.wim(e.three, "approvals", "status")).not.toContain("Approve once");
  });
});

describe("the MCP server's permit (the plugin's PermissionRequest hook)", () => {
  type Out = { structuredContent?: Record<string, unknown>; isError?: boolean };
  async function hooked(e: Awaited<ReturnType<typeof estate>>, o: Partial<McpOptions> = {}) {
    const server = new WimMcp({ channel: false, internalTools: true, version: "test", session: { ...sessionOpts(e.one.d, e.mesh, e.relay, { name: "app", kind: "claude-code", device: e.one.device }) }, ...o });
    cleanup.push(() => server.close());
    await server.start();
    const op = (name: string, args: Record<string, unknown>, token?: string, signal?: AbortSignal) => server.call("_internal", { op: name, args, ...(token === undefined ? {} : { token }) }, undefined, async () => undefined, signal) as Promise<Out>;
    const token = (await op("hello", { claudeSessionId: "c1", mode: "default" })).structuredContent!["token"] as string;
    return { server, op, token };
  }

  it("answers the hook with the person's signed yes or no, and with nothing for every other end", async () => {
    const e = await estate();
    const hand = await byHand(e);
    const { op } = await hooked(e);
    const yes = op("permit", CALL);
    await until(() => hand.asks().length === 1, "asked");
    await hand.answer(hand.asks()[0]!, hand.sign(hand.request(hand.asks()[0]!)));
    expect((await yes).structuredContent).toEqual({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } });
    const no = op("permit", CALL);
    await until(() => hand.asks().length === 2, "asked again");
    await hand.answer(hand.asks()[1]!, hand.sign(hand.request(hand.asks()[1]!), "deny"));
    expect((await no).structuredContent).toEqual({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny", message: "The person rejected this tool call from their other device." } } });
    // Escape here: Claude Code aborts the hook's call.
    const here = new AbortController();
    const gone = op("permit", CALL, undefined, here.signal);
    await until(() => hand.asks().length === 3, "asked a third time");
    here.abort();
    expect((await gone).structuredContent).toEqual({});
    // A call kept here is no error either: a failed hook must not read as an answer.
    expect((await op("permit", { ...CALL, input: "nope" })).structuredContent).toEqual({});
    const unset = new WimMcp({ channel: false, internalTools: true, version: "test", setupProblem: "not set up" });
    expect((await unset.call("_internal", { op: "permit", args: CALL }, undefined, async () => undefined) as Out).structuredContent).toEqual({});
  });

  it("permit-done, which needs the token, closes the request there once the call was decided here", async () => {
    const e = await estate();
    const hand = await byHand(e);
    const { op, token, server } = await hooked(e);
    const p = op("permit", CALL);
    await until(() => hand.asks().length === 1, "asked");
    expect((await op("permit-done", { tool: CALL.tool, input: CALL.input })).isError).toBe(true);
    expect((await op("permit-done", { tool: CALL.tool, input: CALL.input }, "wrong")).isError).toBe(true);
    expect(await waits(p)).toBe(true);
    expect((await op("permit-done", { tool: CALL.tool, input: CALL.input }, token)).structuredContent).toEqual({ ok: true });
    expect((await p).structuredContent).toEqual({});
    await until(() => hand.closed(hand.asks()[0]!), "closed there");
    // The tab ends while one is open: its close is sent before the session goes.
    const last = op("permit", CALL);
    await until(() => hand.asks().length === 2, "asked again");
    await server.close();
    expect((await last).structuredContent).toEqual({});
    await until(() => hand.closed(hand.asks()[1]!), "closed there too");
  });
});

describe("wim mcp, as Claude Code starts it", () => {
  it("keeps a call that names its own state or Claude Code's here, wherever they were moved to", async () => {
    const e = await estate();
    const hand = await byHand(e);
    const home = await scratch("home");
    const claude = await scratch("moved-claude");
    const linked = await scratch("linked");
    if (POSIX) await fs.symlink(linked, join(home, ".claude"));
    const [stdin, stdout] = [new PassThrough(), new PassThrough()];
    const answers = new Map<number, { structuredContent?: unknown }>();
    let text = "";
    stdout.on("data", (d: Buffer) => {
      const lines = (text += d.toString()).split("\n");
      text = lines.pop()!;
      for (const m of lines.map((l) => JSON.parse(l) as { id?: number; result?: { structuredContent?: unknown } })) if (m.id !== undefined) answers.set(m.id, m.result!);
    });
    const at = e.t(e.one, { stdin, stdout, homedir: home, pid: LIVE_PID }, { CLAUDE_CONFIG_DIR: claude, WIM_KIND: "claude-code", WIM_NAME: "tab", WIM_SESSION_KEY: "tab" });
    const serving = main(["mcp"], at.env, at.io);
    let id = 0;
    const rpc = (method: string, params: object): number => (stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params })}\n`), id);
    const permit = (command: string): number => rpc("tools/call", { name: "_internal", arguments: { op: "permit", args: { tool: "Bash", input: JSON.stringify({ command }), cwd: home } } });
    rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    await until(() => answers.has(1), "started");
    // The ordinary call shows that requests do leave.
    permit("npm test");
    await until(() => hand.asks().length === 1, "asked");
    for (const dir of [e.one.d.root, claude, `~/../${basename(claude)}`, ...(POSIX ? [linked] : [])]) {
      const n = permit(`tee ${dir}/settings.json`);
      await until(() => answers.has(n) || hand.asks().length > 1, "decided");
      expect(answers.get(n)?.structuredContent, dir).toEqual({});
    }
    expect(hand.asks()).toHaveLength(1);
    stdin.end();
    expect(await serving).toBe(0);
  });
});

describe("wim approvals", () => {
  it("takes over no session of the person's, which it would end, under WIM_TAKE", async () => {
    const e = await estate({ enrol: false });
    const mine = await openSession(e.one.d, e.mesh, e.relay, { name: "x", kind: "cli", sessionKey: "cli:x" });
    await mine.stop();
    expect(await run(e.t(e.one, {}, { WIM_NAME: "x", WIM_TAKE: "1" }), "approvals", "use", "three")).toBe(0);
    expect((await mine.files.load())!.ended).toBeUndefined();
  }, 30_000);

  it("is a choice of its own on each side, confirmed in that device's signer, and trusts nobody", async () => {
    const e = await estate({ enrol: false });
    const used = await e.wim(e.one, "approvals", "use", "three");
    const code = /shows this code: (\d{6})\./.exec(used)![1]!;
    expect(used).toContain("three now answers Claude Code's permission prompts");
    expect(e.one.person.confirmed).toEqual([[
      "worldinmotion signer: a process on this computer asks you to change who approves tool calls.",
      `Code ${code}: confirm only if you just asked for this yourself (wim approvals) and it showed you this code. If not, choose Cancel.`,
      "Let three answer this device's Claude Code permission prompts.",
      "Its person sees each tool call whole and can allow that one call or refuse it. The prompt here stays open too, and the first answer counts.",
      "It replaces any device chosen before.",
      `device id ${e.three.device.id}`,
      `mesh ${e.mesh}`,
    ]]);
    const accepted = await e.wim(e.three, "approvals", "accept", "one");
    expect(accepted).toContain("one may now ask you here.");
    expect(e.three.person.confirmed[0]![2]).toBe("Let one ask you here to approve its Claude Code tool calls.");
    expect((await e.files(e.one).loadConfig()).policy).toEqual({});
    // Another approver takes the first one's place; a second asker joins the first.
    expect(await e.wim(e.one, "approvals", "use", "two")).toMatch(/^0\n/);
    expect(await e.wim(e.three, "approvals", "accept", "two")).toMatch(/^0\n/);
    expect(await e.wim(e.three, "approvals", "accept", "one")).toMatch(/^0\n/);
    const kept = async (m: Machine) => (JSON.parse(await fs.readFile(e.files(m).approvalsPath, "utf8")) as { records: Array<{ role: string; peer: { name: string } }> }).records.map((r) => `${r.role} ${r.peer.name}`);
    expect(await kept(e.one)).toEqual(["approver two"]);
    expect(await kept(e.three)).toEqual(["asker one", "asker two"]);
    expect(await e.wim(e.three, "approvals", "status")).toBe(`0\nAsks: no other device. \`wim approvals use <device>\` chooses one.\nAnswers: for one (device id ${e.one.device.id}), two (device id ${e.two.device.id}).\nRequests are NOT shown here now: \`wim approvals autostart enable\`, or \`wim approvals serve\` in a terminal.\nApprove once here is one click. \`wim approvals passphrase on\` makes it ask for this device's passphrase too.`);
    expect(await e.wim(e.one, "approvals", "status")).toMatch(/Asks: two \(device id .*\), which does not answer now: .*\nAnswers: for no other device/);
  });

  it("changes nothing on a no, for an unknown or its own device, under an agent, or without a signer", async () => {
    const e = await estate({ enrol: false });
    e.one.person.yes = false;
    expect(await e.wim(e.one, "approvals", "use", "three")).toMatch(/^1\n[\s\S]*you declined it in the signer/);
    e.one.person.yes = true;
    expect(await e.wim(e.one, "approvals", "use", "nobody")).toMatch(/^1\n[\s\S]*no device named nobody is in this mesh's roster: nothing was signed/);
    expect(await e.wim(e.one, "approvals", "use", "one")).toMatch(/^1\n[\s\S]*a device does not approve its own tool calls/);
    await expect(e.one.signer.handle("decide", { code: "123456", mesh: e.mesh, verdict: "approver", ids: [] })).rejects.toThrow("decide: an approver names its device");
    for (const argv of [["use", "three"], ["accept", "three"], ["remove", "three"], ["off"], ["serve"], ["autostart", "enable"]]) {
      const at = e.t(e.one, { programs: {} as never }, { CLAUDECODE: "1" });
      expect(await run(at, "approvals", ...argv), argv.join(" ")).toBe(1);
      expect(said(at)).toMatch(/CLAUDECODE/);
    }
    await expect(fs.readFile(e.files(e.one).approvalsPath)).rejects.toThrow(/ENOENT/);
    for (const argv of [[], ["use"], ["off", "x"], ["use", "a", "b"], ["what"], ["autostart"]]) expect(await e.wim(e.one, "approvals", ...argv)).toMatch(/^1\n[\s\S]*usage: wim approvals use/);
    expect(await e.wim(e.three, "approvals", "remove", "one")).toMatch(/^1\n[\s\S]*one is not accepted here/);
    expect(await e.wim(e.three, "approvals", "serve")).toMatch(/^1\n[\s\S]*no device is accepted here yet/);
    const relay = new RelayHarness();
    const { devices } = await makeMesh(relay, ["solo"]);
    const at = term(devices[0]!.root, relay);
    expect(await run(at, "approvals", "status")).toBe(1);
    expect(said(at)).toMatch(/approvals need the signer on this device/);
  });

  it("serve shows each request in the signer and sends back what was signed, two devices in turn", async () => {
    const e = await estate();
    const s = await e.serve();
    const [a, b] = [await e.session(e.one), await e.session(e.two)];
    await until(async () => (await a.ping("approvals@three", 1_000))[0]!.ms !== undefined, "serving");
    expect(said(s.at)).toBe("Showing the accepted devices' requests here, once the signer is unlocked.");
    let first!: (c: PermitChoice) => void;
    e.three.person.choices.push(new Promise((r) => (first = r)), "deny", "later");
    const asker = new PermitAsker();
    const p1 = asker.ask(a, CALL, never());
    await until(() => e.three.person.shown.length === 1, "shown");
    const p2 = asker.ask(b, CALL, never());
    expect(await waits(p2)).toBe(true);
    first("allow");
    expect([await p1, await p2]).toEqual(["allow", "deny"]);
    expect(e.three.person.shown.map((l) => l[0]!.split(" ")[0])).toEqual(["app@one", "app@two"]);
    // Not now: closed at once there, so the asking device waits for nothing.
    expect(await asker.ask(a, CALL, never())).toBeUndefined();
    // Answered at the asking device: the question here goes away.
    const here = new AbortController();
    const p4 = asker.ask(a, CALL, here.signal);
    await until(() => e.three.person.shown.length === 4, "shown");
    here.abort();
    expect(await p4).toBeUndefined();
    await until(async () => (await e.three.signer.handle("status", {}), (e.three.signer as unknown as { waiting: unknown[] }).waiting.length === 0), "taken away");
    // A device no longer accepted: said here, and closed there.
    expect(await e.wim(e.three, "approvals", "remove", "two")).toMatch(/^0\n/);
    expect(await asker.ask(b, CALL, never())).toBeUndefined();
    expect(said(s.at)).toContain("wim: a request of app@two was not answered: you have not accepted tool calls from that device here (`wim approvals accept`). Said once for each device.");
    // The same one twice is put to the person once, and a close of nothing closes nothing.
    await a.permit("approvals@three", { state: "closed" }, { reply_to: ulid() });
    const id = ulid();
    for (let i = 0; i < 2; i++) await a.permit("approvals@three", { state: "ask", ...CALL, expires: Date.now() + 60_000 }, { id });
    await until(() => e.three.person.shown.length === 5, "shown once");
    // Running, it says so, and no second one starts.
    expect(await e.wim(e.three, "approvals", "status")).toContain("\nRequests are shown here.\n");
    expect(await e.wim(e.one, "approvals", "status")).toMatch(/^0\nAsks: three \(device id .*\), which answers \(\d+ ms\)\./);
    expect(await e.wim(e.three, "approvals", "serve")).toMatch(/^1\n[\s\S]*requests are already shown on this device/);
    // Stopped: open questions are taken away.
    expect(await s.stop()).toBe(0);
    expect(e.three.person.shown).toHaveLength(5);
  });

  it("gives a device nobody accepted no work of the signer's and one line in the log, and looks at no more than so many requests of any", async () => {
    const e = await estate();
    expect(await e.wim(e.three, "approvals", "remove", "two")).toMatch(/^0\n/);
    const s = new EventEmitter() as EventEmitter & { permit: MeshSession["permit"] };
    const sent: string[] = [];
    s.permit = async (_to, permit) => (sent.push(permit.state), "routed");
    const said: string[] = [];
    let now = Date.now();
    const signer = { root: e.three.ref.root, env: e.three.ref.env, signPub: e.three.ref.signPub };
    const server = new ApprovalsServer(s as never, { path: e.files(e.three).approvalsPath, owner: { signPub: signer.signPub, device: e.three.device.id, mesh: e.mesh }, signer }, { err: (l) => void said.push(l), now: () => now });
    const handled = vi.spyOn(e.three.signer, "handle");
    const ask = (m: Machine, name: string) => s.emit("permit", { kind: "permit", id: ulid(), from: { device: m.device.id, session: "app", sid: ulid() }, permit: { state: "ask", ...CALL, expires: Date.now() + 60_000 } }, `app@${name}`);
    const many = async (n: number) => {
      for (let i = 0; i < n; i++) {
        ask(e.two, "two");
        // One after the other, so only the count over a minute can stop them.
        if (i % 8 === 7) await until(() => sent.length >= Math.min(i + 1, ASKS.perMinute), "answered");
      }
      await sleep(50);
    };
    await many(ASKS.perMinute + 20);
    expect(sent).toEqual(Array.from({ length: ASKS.perMinute }, () => "closed"));
    expect(handled).not.toHaveBeenCalled();
    expect(said).toEqual(["wim: a request of app@two was not answered: you have not accepted tool calls from that device here (`wim approvals accept`). Said once for each device."]);
    now += 2_000;
    for (let i = 0; i < 5; i++) ask(e.two, "two");
    await until(() => sent.length === ASKS.perMinute + 2, "two more");
    // An accepted device: so many at the same time, and the other's flood took nothing from it.
    for (let i = 0; i < ASKS.open + 5; i++) ask(e.one, "one");
    const permits = () => handled.mock.calls.filter(([op]) => op === "permit").length;
    // The signer refuses those that its own queue has no place for; each answer takes its own time.
    const refused = ASKS.perMinute + 2 + ASKS.open - PERMIT_QUEUE.perAsker;
    await until(() => permits() === ASKS.open && sent.length === refused, "at the signer, and what it has no place for refused");
    await sleep(50);
    expect([permits(), sent.length]).toEqual([ASKS.open, refused]);
    handled.mockRestore();
    await server.stop();
  });

  it("says a dialog that cannot be shown or read at all three places, with when and what to do, until one is again", async () => {
    const e = await estate();
    const s = await e.serve();
    const a = await e.session(e.one);
    await until(async () => (await a.ping("approvals@three", 1_000))[0]!.ms !== undefined, "serving");
    const status = () => e.wim(e.three, "approvals", "status");
    expect(await status()).not.toContain("Last failure");
    // The real chooser over a program that ran and gave no answer; what it printed holds the call.
    const broken = () => chooseGui("darwin", async () => ({ code: 1, stdout: "npm test", stderr: "execution error: npm test: The variable result is not defined. (-2753)\n" }), ["npm test"], 1_000, async () => "ok");
    const failing = broken();
    failing.catch(() => undefined);
    e.three.person.choices.push(failing);
    expect(await new PermitAsker().ask(a, CALL, never())).toBeUndefined();
    const why = "the signer could not show its dialog or read its answer: /usr/bin/osascript: exit 1, error -2753";
    const time = "[A-Z][a-z]{2} [A-Z][a-z]{2} \\d\\d \\d{4} \\d\\d:\\d\\d:\\d\\d";
    const todo = "If a window was shown, a click in it did nothing. The prompt at the other computer is still open: answer it there. To answer in a terminal here instead: `wim signer stop`, then `wim signer start --foreground`.";
    const kept = await fs.readFile(join(e.three.d.home.root, "agent", "approvals.log"), "utf8");
    const printed = said(s.at).split("\n").filter((l) => l.startsWith("wim: "));
    expect(kept).toBe(`${printed.join("\n")}\n`);
    expect(printed).toEqual([expect.stringMatching(new RegExp(`^wim: ${time}, a request of app@one was not answered: `))]);
    expect(printed[0]).toContain(`${why}. ${todo}`);
    const line = (await status()).split("\n").find((l) => l.startsWith("Last failure: "));
    expect(line).toMatch(new RegExp(`^Last failure: ${time}, a request was not answered here\\. `));
    expect(line).toContain(`${why}. ${todo}`);
    expect(e.three.log.filter((l) => l.op === "permit").map((l) => l.code)).toEqual(["no_dialog"]);
    for (const text of [kept, line, JSON.stringify(e.three.log)]) expect(text).not.toMatch(/npm test|not defined/);
    // Shown and answered again: nothing is wrong now.
    e.three.person.choices.push("deny");
    expect(await new PermitAsker().ask(a, CALL, never())).toBe("deny");
    expect(await status()).not.toContain("Last failure");
    await s.stop();
  });

  it("as a login item, serve writes a failure once: its errors go to the log by themselves", async () => {
    const e = await estate();
    const at = e.t(e.three, { pid: LIVE_PID, isTTY: false });
    const done = run(at, "approvals", "serve");
    cleanup.push(async () => (at.stop.abort(), done));
    const a = await e.session(e.one);
    await until(async () => (await a.ping("approvals@three", 1_000))[0]!.ms !== undefined, "serving");
    // Whatever the signer's error is, one of its own is passed on as it is.
    const refused = Promise.reject(new AgentError("refused", "an agent is above"));
    refused.catch(() => undefined);
    e.three.person.choices.push(refused);
    expect(await new PermitAsker().ask(a, CALL, never())).toBeUndefined();
    expect(said(at)).toMatch(/was not answered: .*an agent is above$/m);
    await expect(fs.readFile(join(e.three.d.home.root, "agent", "approvals.log"))).rejects.toThrow("ENOENT");
    // A log that cannot be written stops nothing.
    const err: string[] = [];
    const s = new EventEmitter() as EventEmitter & { permit: MeshSession["permit"] };
    s.permit = async () => "routed";
    const signer = { root: e.three.ref.root, env: e.three.ref.env, signPub: e.three.ref.signPub };
    const server = new ApprovalsServer(s as never, { path: e.files(e.three).approvalsPath, owner: { signPub: signer.signPub, device: e.three.device.id, mesh: e.mesh }, signer }, { err: (l) => void err.push(l), now: Date.now }, async () => Promise.reject(new Error("disk full")));
    const again = Promise.reject(new Error("no window"));
    again.catch(() => undefined);
    e.three.person.choices.push(again);
    s.emit("permit", { kind: "permit", id: ulid(), from: { device: e.one.device.id, session: "app", sid: ulid() }, permit: { state: "ask", ...CALL, expires: Date.now() + 60_000 } }, "app@one");
    await until(() => err.length === 1, "said");
    expect(err[0]).toContain("no window. If a window was shown");
    await server.stop();
  });

  it("serve says when an answer cannot be sent, waits for a signer that is not there yet, and ends when its name is taken", async () => {
    const e = await estate();
    const s = await e.serve();
    const a = await e.session(e.one);
    await until(async () => (await a.ping("approvals@three", 1_000))[0]!.ms !== undefined, "serving");
    let first!: (c: PermitChoice) => void;
    e.three.person.choices.push(new Promise((r) => (first = r)));
    const asker = new PermitAsker({ openMs: 3_000 });
    const p = asker.ask(a, CALL, never());
    await until(() => e.three.person.shown.length === 1, "shown");
    const permit = vi.spyOn(Object.getPrototypeOf(a) as MeshSession, "permit").mockRejectedValueOnce(new Error("not connected"));
    first("allow");
    await until(() => said(s.at).includes("wim: the answer to app@one was not sent: not connected"), "said");
    permit.mockRestore();
    // The yes was lost, so there is none.
    expect(await p).toBeUndefined();
    await s.stop();

    await e.three.server.close();
    const waiting = e.t(e.three);
    const done = run(waiting, "approvals", "serve");
    await until(() => said(waiting).includes("wim: waiting: "), "waiting");
    await sleep(60);
    waiting.stop.abort();
    expect(await done).toBe(0);
    expect(said(waiting).match(/wim: waiting: /g)).toHaveLength(1);
    const stopped = e.t(e.three);
    stopped.stop.abort();
    expect(await run(stopped, "approvals", "serve")).toBe(0);
  });

  it("serve hands the signer nothing that expired on the way", async () => {
    const s = new EventEmitter() as MeshSession;
    const put = vi.fn();
    s.permit = put;
    const err: string[] = [];
    new ApprovalsServer(s, { path: "/nowhere", owner: { signPub: new Uint8Array(32), device: "B".repeat(22), mesh: "m".repeat(22) }, signer: {} as never }, { err: (l) => void err.push(l), now: () => 1_000 });
    s.emit("permit", { from: { device: "A".repeat(22) }, id: ulid(), permit: { state: "ask", ...CALL, expires: 1_000 } }, "app@one");
    s.emit("permit", { from: { device: "A".repeat(22) }, id: ulid(), reply_to: ulid(), permit: { state: "answer" } }, "app@one");
    await sleep(20);
    expect([err, put.mock.calls]).toEqual([[], []]);
  });

  it("serve ends when its session cannot open or the mesh is gone, and looks again for its signer until it is stopped", async () => {
    const e = await estate();
    const base = { env: {}, positional: ["serve"], root: e.three.d.root, fsEnv: FS, files: async () => e.files(e.three), signer: async () => e.three.ref, sync: async () => undefined, ping: async () => ({}) };
    const io = (signal: AbortSignal) => ({ out: () => undefined, err: () => undefined, isTTY: true, inputIsTTY: true, now: Date.now, signal, homedir: "/nowhere" });
    await expect(approvalsCommand({ ...base, io: io(never()), options: async () => Promise.reject(new Error("disk full")) })).rejects.toThrow("disk full");
    // Choosing needs no relay: offline, the roster this device has is the one used.
    const off = { ...base, positional: ["use", "two"], sync: async () => Promise.reject(new Error("offline")), options: async () => Promise.reject(new Error("unused")) };
    expect(await approvalsCommand({ ...off, io: io(never()) })).toBe(0);
    // Without a time of the test's own it looks again every 5 s, and stops at once when told to.
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 50);
    expect(await approvalsCommand({ ...base, io: io(stop.signal), options: async () => Promise.reject(new NotReadyYet("locked")) })).toBe(0);
    // Stopped while it was looking.
    const during = new AbortController();
    expect(await approvalsCommand({ ...base, io: io(during.signal), options: async () => (during.abort(), Promise.reject(new NotReadyYet("locked"))) })).toBe(0);
    const opening = new AbortController();
    expect(await approvalsCommand({ ...base, io: io(opening.signal), options: async () => (opening.abort(), sessionOpts(e.three.d, e.mesh, e.relay, { device: e.three.device })) })).toBe(0);
    const s = await e.serve();
    await until(async () => (await e.wim(e.three, "approvals", "status")).includes("Requests are shown here."), "serving");
    const admin = e.t(e.one);
    admin.answers.push("y");
    expect(await run(admin, "mesh", "delete"), said(admin)).toBe(0);
    expect(await s.done).toBe(1);
    expect(said(s.at)).toContain("wim: an admin deleted this mesh at the relay");
  });

  it("its session's name is for it alone: no other session takes it, by its folder's name or a rename", async () => {
    const e = await estate();
    const s = await e.session(e.three, "approvals", "claude-code");
    expect(s.address).toBe("approvals-1@three");
    await expect(s.rename("approvals")).rejects.toThrow("the name approvals is kept for `wim approvals serve`");
    expect(await s.rename("other")).toBe("other@three");
    // A client that does not know this has the name all the same: status says it is not the one asked.
    const old = await MeshSession.open(sessionOpts(e.three.d, e.mesh, e.relay, { name: "old", kind: "claude-code", device: e.three.device, sessionKey: "k" }));
    (old as unknown as { state: { name: string } }).state.name = "approvals";
    old.start();
    cleanup.push(() => old.stop());
    await until(() => old.address === "approvals@three", "taken");
    expect(await e.wim(e.one, "approvals", "status")).toContain("where another session (claude-code) has the name approvals: requests are not shown there until it is closed or renamed");
    await old.stop();
    // Opened again by a client that knows, the saved session gives the name back.
    const now = await MeshSession.open(sessionOpts(e.three.d, e.mesh, e.relay, { name: "old", kind: "claude-code", device: e.three.device, sessionKey: "k" }));
    cleanup.push(() => now.stop());
    now.start();
    await until(() => now.link?.isOpen === true && now.address !== "approvals@three", "open");
    expect([now.address, now.sid]).toEqual(["approvals-1@three", old.sid]);
  });

  it("serve ends when another session on the device has its name", async () => {
    const e = await estate();
    await e.session(e.three, "approvals");
    expect(await e.wim(e.three, "approvals", "serve")).toMatch(/^1\n[\s\S]*another session on this device already has the name approvals/);
  });

  it("its login item: only once a device is accepted, started at once when none runs", async () => {
    const e = await estate({ enrol: false });
    const home = await scratch("login");
    const programs = { platform: "linux" as const, run: async () => ({ code: 0, stdout: "", stderr: "" }), wim: ["/usr/bin/node", "/opt/wim.mjs"], trust: async () => "ok" as const };
    const at = async (m: Machine, extra: Partial<CliIO>, ...argv: string[]) => {
      const t = e.t(m, { homedir: home, programs, ...extra } as Partial<CliIO>);
      return `${await run(t, "approvals", "autostart", ...argv)}\n${said(t)}`;
    };
    expect(await at(e.three, { programs: undefined } as never, "enable")).toMatch(/this program cannot install a login item/);
    expect(await at(e.three, {}, "status")).toBe("3\nautostart: off. `wim approvals autostart enable` shows requests at each log in.");
    expect(await at(e.three, {}, "enable")).toMatch(/^1\n[\s\S]*no device is accepted here yet/);
    expect(await at(e.three, {}, "often")).toMatch(/^1\n[\s\S]*usage: /);
    expect(await at(e.three, {}, "disable")).toBe("0\nNo login item shows requests here.");
    await e.wim(e.three, "approvals", "accept", "one");
    expect(await at(e.three, {}, "enable")).toMatch(/^0\nInstalled a login item: .*worldinmotion-approvals-[0-9a-f]{16}\.desktop\. What it prints is appended to .*approvals\.log\.\nThe signer shows them, so it must be unlocked/);
    const item = (await fs.readdir(join(home, ".config", "autostart")))[0]!;
    const text = await fs.readFile(join(home, ".config", "autostart", item), "utf8");
    expect(text).toContain(`/opt/wim.mjs approvals serve --mesh=${e.mesh}\n`);
    expect(text).toContain("Comment=Shows other devices' approval requests\n");
    const started: string[] = [];
    const again = await at(e.three, { startApprovals: async (mesh: string) => (started.push(mesh), "Started.") } as never, "enable");
    expect(again).toContain("\nStarted.\n");
    expect(again).not.toContain("replaces");
    expect(started).toEqual([e.mesh]);
    expect(await at(e.three, {}, "status")).toMatch(/^0\nautostart: on: /);
    expect(await at(e.three, { programs: { ...programs, wim: ["/elsewhere"] } } as never, "status")).toContain("autostart: on, for another mesh or command line (`wim approvals autostart enable` writes it again)");
    // One from before the item named its mesh, or for another one, is replaced, and that is said.
    await fs.writeFile(join(home, ".config", "autostart", item), text.replace(` --mesh=${e.mesh}`, ""));
    expect(await at(e.three, {}, "status")).toContain("for another mesh or command line");
    expect(await at(e.three, {}, "enable")).toContain("\nIt replaces one for another mesh or command line: one login item shows the requests of one mesh.\n");
    expect(await fs.readFile(join(home, ".config", "autostart", item), "utf8")).toBe(text);
    // An item that cannot be read (Windows) keeps no new one from being written.
    const windows = { ...programs, platform: "win32" as const, run: async (_c: string, args: readonly string[]) => ({ code: args[0] === "/Create" ? 0 : 1, stdout: "", stderr: "no" }) };
    const t = e.t(e.three, { homedir: home, programs: windows } as never, { USERNAME: "u" });
    expect([await run(t, "approvals", "autostart", "enable"), said(t)]).toEqual([0, expect.stringMatching(/^Installed a login item: worldinmotion approvals [0-9a-f]{16}\./)]);
    // On a device in two meshes it is the one that was chosen, and the command asks which.
    const twice = async (...argv: string[]) => {
      const t = e.t(e.three, { homedir: home, programs, startApprovals: async (mesh: string) => (started.push(mesh), "Started.") } as never);
      return `${await run(t, "approvals", "autostart", ...argv)}\n${said(t)}`;
    };
    const second = e.three.d.home.meshDir("0".repeat(22));
    await fs.cp(e.three.d.home.meshDir(e.mesh), second, { recursive: true });
    expect(await twice("enable")).toMatch(/^1\n[\s\S]*this device is in 2 meshes: set WIM_MESH or pass --mesh/);
    expect(await twice("enable", "--mesh", e.mesh)).toContain("\nStarted.\n");
    expect(started).toEqual([e.mesh, e.mesh]);
    expect(await fs.readFile(join(home, ".config", "autostart", item), "utf8")).toBe(text);
    await fs.rm(second, { recursive: true });
    const s = await e.serve();
    await until(async () => (await e.wim(e.three, "approvals", "status")).includes("Requests are shown here."), "serving");
    expect(await at(e.three, {}, "enable")).toContain("Requests are already shown here.");
    expect(await at(e.three, {}, "disable")).toMatch(/^0\nRemoved the login item/);
    await s.stop();
  });
});
