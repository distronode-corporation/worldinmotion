// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// The worker: sleeps until a message arrives, decides whether its sender may wake it, runs one
// job through the runner, and replies. Log lines name message ids, devices and reasons, never a
// message's text or a wake code.

import type { WorkerConfig } from "./config.ts";
import { parseProfile, stripCode } from "./gate.ts";
import { DailyLedger, RateLimit } from "./limits.ts";
import { STATE_DIR_ENV } from "./workdir.ts";
import { RUNNER_MAX_BYTES, runJob, runnerEnv, type RunDeps, type RunnerOutcome, type RunnerRequest, type RunnerSpec } from "./runner.ts";

/** One verified inbound item, as the mesh client hands it over. */
export interface WorkerItem {
  kind: "msg" | "task" | "result" | "file";
  id: string;
  /** The sender's address (`name@device`): chosen by the sender, so only ever a reply address. */
  from: string;
  /** The device id whose key signed the item, from the roster. */
  device: string | undefined;
  text: string;
  /** The sender marked the text as not its own (another model's output, CI logs). */
  relayed: boolean;
  /** Written while its sender handled another agent's message: never a job, unless `senders.acceptDerivedFrom` lists its address. */
  derived?: boolean;
  /** Whether the person trusts the sender device right now (`wim devices trust`). */
  trusted: boolean;
  /** Epoch milliseconds after which a task's answer is no longer wanted. */
  deadline?: number;
  /** Sent to this session by its own address, not to a room or `*`: only its sender hears it was read. */
  direct?: boolean;
  /** The signed frame it came in, when the session keeps frames: passed to the runner untouched. */
  frame?: unknown;
}

export type ReplyStatus = "done" | "failed" | "declined" | "timeout";

/** The mesh connection, behind an interface so the worker can be tested without a relay. */
export interface WorkerIO {
  onItem(cb: (item: WorkerItem) => void): void;
  /** A job starts for this item: its sender is told it was read, where receipts allow that. */
  started(item: WorkerItem): void;
  /** A reply to one item. Always sent marked relayed: a model wrote it, not the session. */
  send(to: string, text: string, opts: { reply_to: string; kind: "msg" | "result"; status?: ReplyStatus }): Promise<void>;
  /** A copy to a room, also marked relayed. */
  post(room: string, text: string): Promise<void>;
  /** Whether the person trusts a device now: asked again when a task that waited is about to start. */
  trusted(device: string): Promise<boolean>;
}

export const NOT_ACCEPTED = "not accepted";
/** To an allowed device whose message was written while it handled another agent's item. */
export const NOT_ACCEPTED_DERIVED = "not accepted: derived";
/** The runner took no job: it is busy with one from elsewhere, or its CLI's usage limit is reached. */
export const BUSY = "busy: the runner took no job (another one is running, or its usage limit is reached); try again later";
/** To a device whose earlier task already waits for the running job. */
export const WAITING = "busy: a job is running and another task from this device already waits for it; send this again once that one is answered";
/** To a device over its hourly limit. */
export const rateLimited = (retryMs: number): string => `busy: this device sent too many messages this hour; send this again in ${Math.ceil(retryMs / 60_000)} min`;
/** To the device of each task still waiting when the worker stops. */
export const STOPPING = "declined: the worker stopped before this job started; send it again later";
export const DAILY_CAP = "declined: today's job limit is reached";
export const FAILED = "the job failed; the worker's operator can see why in its log";
export const TIMED_OUT = "the job timed out";
export const NO_TASK = "declined: the message holds no task";
/** To an allowed device that sent a file. */
export const NO_FILES = "declined: this worker takes text tasks, not files";
export const TRUNCATED_NOTE = `\n\n[answer cut at ${RUNNER_MAX_BYTES / 1024} KiB]`;

export interface WorkerOptions {
  config: WorkerConfig;
  io: WorkerIO;
  ledger: DailyLedger;
  /** The wake code when `wake.mode` is `local`. */
  code?: string;
  /** The worker's own environment, from which the runner gets only `runner.passEnv` and STATE_DIR_ENV. */
  env: Readonly<Record<string, string | undefined>>;
  now: () => number;
  log: (line: string) => void;
  /** Replaces how the runner is run (tests). */
  run?: (spec: RunnerSpec, req: RunnerRequest, deps: RunDeps) => Promise<RunnerOutcome>;
  runDeps?: Omit<RunDeps, "log" | "stderr">;
}

type Refusal = "kind" | "no_device" | "not_allowed" | "untrusted" | "relayed" | "derived" | "rate" | "too_long" | "code" | "profile" | "empty" | "waiting" | "stopping" | "daily";

/** A task waiting for the running job, and how it learns whether to go on. */
interface Waiting {
  item: WorkerItem;
  go: (start: boolean) => void;
}

export class Worker {
  private readonly o: WorkerOptions;
  private readonly rate: RateLimit;
  private readonly allowed: ReadonlySet<string>;
  private readonly derivedFrom: ReadonlySet<string>;
  private running = false;
  private stopped = false;
  /** Settled once the task whose turn came last has a running job or its answer. */
  private starting: Promise<void> = Promise.resolve();
  /** Tasks waiting for the running job, oldest first: at most one per allowed device. */
  private readonly queue: Waiting[] = [];
  private readonly inflight = new Set<Promise<void>>();

  constructor(options: WorkerOptions) {
    if (options.config.wake.mode === "local" && (options.code === undefined || options.code === "")) {
      throw new Error("wake.mode local needs the wake code");
    }
    this.o = options;
    this.rate = new RateLimit(options.config.limits.perSenderPerHour, options.now);
    this.allowed = new Set(options.config.senders.devices);
    this.derivedFrom = new Set(options.config.senders.acceptDerivedFrom);
  }

  start(): void {
    this.o.io.onItem((item) => void this.handle(item));
  }

  /** Handles one item; never rejects, so one failure cannot stop the next item. */
  handle(item: WorkerItem): Promise<void> {
    const p = this.process(item).catch((err: unknown) => this.o.log(`worker: ${item.id}: ${(err as Error).message}`));
    this.inflight.add(p);
    void p.finally(() => this.inflight.delete(p));
    return p;
  }

  /** Resolves once every item handed over so far is fully handled. */
  async idle(): Promise<void> {
    while (this.inflight.size > 0) await Promise.all(this.inflight);
  }

  /**
   * Starts no further job, and tells each waiting sender so. The running job is not waited for: the
   * process is about to end it.
   */
  async stop(): Promise<void> {
    this.stopped = true;
    await Promise.all(
      this.queue.splice(0).map(({ item, go }) => {
        go(false);
        this.refused(item, "stopping");
        return this.reply(item, STOPPING, "declined");
      }),
    );
    // One whose turn had come but whose job had not started is told the same (runOne).
    await this.starting;
  }

  private refused(item: WorkerItem, why: Refusal): void {
    this.o.log(`worker: not running ${item.kind} ${item.id} from device ${item.device ?? "-"}: ${why}`);
  }

  private async process(item: WorkerItem): Promise<void> {
    const c = this.o.config;
    // A result never wakes the worker: answering results is how two peers loop.
    if (item.kind === "result") return this.refused(item, "kind");
    // Silent from here until the sender is known to be allowed: a stranger learns nothing.
    if (item.device === undefined) return this.refused(item, "no_device");
    if (!this.allowed.has(item.device)) return this.refused(item, "not_allowed");
    if (c.senders.requireTrusted && !item.trusted) return this.refused(item, "untrusted");
    // Another model's output must not drive a job, or two agents could drive each other.
    if (item.relayed) return this.refused(item, "relayed");
    // A file is never read, only answered: its sender would otherwise wait for a job that never
    // starts. It counts as an attempt, so a stream of files draws no more replies than one of tasks.
    if (item.kind === "file") {
      const within = this.rate.take(item.device);
      this.refused(item, within ? "kind" : "rate");
      if (c.replies.refused === "generic") await this.reply(item, within ? NO_FILES : rateLimited(this.rate.retryIn(item.device)), "declined");
      return;
    }
    // Nor text a session wrote while it handled another agent's message (information only),
    // unless its address is a coordinator the config names. The device checks above still hold:
    // the address is the sender's choice, so it only narrows which allowed device's derived text runs.
    if (item.derived === true) {
      if (!this.derivedFrom.has(item.from)) {
        this.refused(item, "derived");
        if (this.o.config.replies.refused === "generic") await this.reply(item, NOT_ACCEPTED_DERIVED, "declined");
        return;
      }
      this.o.log(`worker: accepting derived ${item.kind} ${item.id} from device ${item.device}: its address is in senders.acceptDerivedFrom`);
    }

    // Every attempt counts, accepted or not, so a wake code cannot be guessed at speed.
    if (!this.rate.take(item.device)) {
      this.refused(item, "rate");
      return this.reply(item, rateLimited(this.rate.retryIn(item.device)), "declined");
    }
    if (item.text.length > c.limits.maxTaskChars) {
      this.refused(item, "too_long");
      return this.reply(item, `declined: the task is over ${c.limits.maxTaskChars} characters`, "declined");
    }

    let text = item.text;
    if (c.wake.mode === "local") {
      const stripped = stripCode(text, this.o.code!);
      if (!stripped.ok) return this.refuse(item, "code");
      text = stripped.rest;
    }
    let profile = "";
    if (c.profiles !== undefined) {
      const parsed = parseProfile(text, c.profiles.allowed, c.profiles.default);
      if (!parsed.ok) return this.refuse(item, "profile");
      profile = parsed.profile;
      text = parsed.task;
    }
    // With the code at the runner, an empty-looking text may still be a code and a task.
    if (c.wake.mode !== "runner" && text.trim() === "") {
      this.refused(item, "empty");
      return this.reply(item, NO_TASK, "declined");
    }

    // One job at a time. Claimed before anything is awaited, so two messages cannot both start. A
    // task that finds a job running waits for it, one per device, so no device fills the queue.
    if (this.stopped) {
      this.refused(item, "stopping");
      return this.reply(item, STOPPING, "declined");
    }
    const waits = this.running;
    if (waits) {
      if (this.queue.some((w) => w.item.device === item.device)) {
        this.refused(item, "waiting");
        return this.reply(item, WAITING, "declined");
      }
      this.o.log(`worker: ${item.kind} ${item.id} from device ${item.device} waits for the running job`);
      if (!(await new Promise<boolean>((go) => this.queue.push({ item, go })))) return;
    }
    // A job that ends hands its claim straight to the next waiting task, so none can overtake it.
    this.running = true;
    let begun!: () => void;
    this.starting = new Promise((resolve) => (begun = resolve));
    try {
      // Trust taken away while it waited: as silent as a message from an untrusted device.
      if (waits && c.senders.requireTrusted && !(await this.o.io.trusted(item.device))) return this.refused(item, "untrusted");
      await this.runOne(item, profile, text, begun);
    } finally {
      begun();
      const next = this.queue.shift();
      if (next === undefined) this.running = false;
      else next.go(true);
    }
  }

  private async runOne(item: WorkerItem, profile: string, text: string, begun: () => void): Promise<void> {
    const c = this.o.config;
    const left = (): number => (item.kind === "task" && item.deadline !== undefined ? item.deadline - this.o.now() : Infinity);
    const late = (): Promise<void> => {
      this.o.log(`worker: task ${item.id} is past its deadline`);
      return this.reply(item, "deadline passed before the job started", "timeout");
    };
    if (left() <= 0) return late();
    if (!(await this.o.ledger.take())) {
      this.refused(item, "daily");
      return this.reply(item, DAILY_CAP, "declined");
    }
    // Stopped, or the deadline passed, while the trust or the allowance was looked up: nothing is
    // awaited from here to the start.
    const time = left();
    if (this.stopped || time <= 0) {
      await this.o.ledger.giveBack().catch((err: unknown) => this.o.log(`worker: allowance of ${item.id} not given back: ${(err as Error).message}`));
      if (!this.stopped) return late();
      this.refused(item, "stopping");
      return this.reply(item, STOPPING, "declined");
    }

    const spec: RunnerSpec = {
      command: c.runner.command,
      args: c.runner.args,
      timeoutMs: Math.min(c.runner.timeoutSeconds * 1000, time),
      killGraceMs: c.runner.killGraceSeconds * 1000,
      env: runnerEnv(this.o.env, [...c.runner.passEnv, STATE_DIR_ENV]),
    };
    const req: RunnerRequest = { v: 2, id: item.id, from: { device: item.device!, address: item.from }, profile, text, ...(item.frame === undefined ? {} : { frame: item.frame }) };
    const started = this.o.now();
    this.o.log(`worker: job ${item.id} start from device ${item.device} profile ${profile === "" ? "-" : profile}`);
    this.o.io.started(item);
    begun();
    const run = this.o.run ?? runJob;
    const out = await run(spec, req, {
      ...this.o.runDeps,
      log: this.o.log,
      ...(c.runner.logStderr ? { stderr: (line: string) => this.o.log(`runner: ${line}`) } : {}),
    });
    this.o.log(`worker: job ${item.id} ${out.kind} ms=${this.o.now() - started}${out.kind === "failed" ? ` code=${out.code} signal=${out.signal}` : ""}`);

    switch (out.kind) {
      case "answered": {
        const answer = out.answer.trim() === "" ? "(empty answer)" : out.answer;
        await this.reply(item, out.truncated ? `${answer}${TRUNCATED_NOTE}` : answer, "done");
        if (c.replies.room !== undefined) {
          // The answer only: never the task, the raw text or the code.
          await this.o.io.post(c.replies.room, answer).catch((err: unknown) => this.o.log(`worker: room copy of ${item.id} not sent: ${(err as Error).message}`));
        }
        return;
      }
      // The runner ran no job, so today's allowance is not spent on it (#134).
      case "refused":
        await this.o.ledger.giveBack();
        return this.refuse(item, "code");
      case "busy":
        await this.o.ledger.giveBack();
        return this.reply(item, BUSY, "declined");
      case "timeout":
        return this.reply(item, TIMED_OUT, "timeout");
      case "failed":
        return this.reply(item, FAILED, "failed");
    }
  }

  /** A refusal an allowed device hears about (or not, with `replies.refused: silent`). */
  private async refuse(item: WorkerItem, why: "code" | "profile"): Promise<void> {
    this.refused(item, why);
    if (this.o.config.replies.refused === "generic") await this.reply(item, NOT_ACCEPTED, "declined");
  }

  /** A task is answered with a `result`; a message with a `msg` threaded to it. */
  private async reply(item: WorkerItem, text: string, status: ReplyStatus): Promise<void> {
    const opts = item.kind === "task" ? { reply_to: item.id, kind: "result" as const, status } : { reply_to: item.id, kind: "msg" as const };
    await this.o.io.send(item.from, text, opts).catch((err: unknown) => this.o.log(`worker: reply to ${item.id} not sent: ${(err as Error).message}`));
  }
}

/** Reads the wake code from its file or variable: trimmed, and never empty. */
export async function readCode(
  wake: WorkerConfig["wake"],
  env: Readonly<Record<string, string | undefined>>,
  readFile: (path: string) => Promise<string>,
): Promise<string | undefined> {
  if (wake.mode !== "local") return undefined;
  const raw = wake.codeFile !== undefined ? await readFile(wake.codeFile) : env[wake.codeEnv!];
  const code = (raw ?? "").trim();
  if (code === "" || /\s/.test(code)) {
    throw new Error(`the wake code (${wake.codeFile ?? wake.codeEnv}) is empty or holds whitespace`);
  }
  return code;
}

export interface RunWorkerDeps {
  now?: () => number;
  log?: (line: string) => void;
  env?: Readonly<Record<string, string | undefined>>;
  readFile?: (path: string) => Promise<string>;
  run?: WorkerOptions["run"];
  runDeps?: WorkerOptions["runDeps"];
}

/** Wires a validated config to a mesh connection and starts listening. */
export async function runWorker(config: WorkerConfig, io: WorkerIO, deps: RunWorkerDeps = {}): Promise<Worker> {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((line: string) => void process.stderr.write(`${line}\n`));
  const env = deps.env ?? process.env;
  const read = deps.readFile ?? (async (path: string) => (await import("node:fs/promises")).readFile(path, "utf8"));
  const code = await readCode(config.wake, env, read);
  const ledger = await DailyLedger.open(config.limits.ledgerPath, config.limits.dailyJobs, now);
  const worker = new Worker({
    config,
    io,
    ledger,
    ...(code === undefined ? {} : { code }),
    env,
    now,
    log,
    ...(deps.run === undefined ? {} : { run: deps.run }),
    ...(deps.runDeps === undefined ? {} : { runDeps: deps.runDeps }),
  });
  worker.start();
  log(`worker: listening; ${config.senders.devices.length} allowed device(s), wake code ${config.wake.mode}, ${ledger.used} of ${config.limits.dailyJobs} jobs used today`);
  return worker;
}
