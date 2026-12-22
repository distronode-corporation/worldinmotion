// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// Experimental: wakes an open Google Antigravity ("agy") chat panel when a message its wim session
// would take arrives. The panel's session is the `wim mcp` server Antigravity started, which waits
// for a turn: its turn-end hook wakes it only at the end of a turn, so an idle panel never sees a
// message until the person types. This starts a new conversation in the panel, adds the client's
// fixed wake line (`wakeText`, packages/client/src/wake.ts) to its composer and sends it, so the
// agent calls its inbox tool and reads the message there, framed by the client.
//
// Nothing a peer wrote or chose reaches the composer: the line holds only a count, as the hook's
// does (SECURITY-MODEL section 7.1). And only what the client delivered wakes the panel: a message
// event is a line of the session's history, which the client writes only once it delivered the
// item, never for one it holds (section 7.2). The client's wake rule (wakeKind) is applied on top:
// relayed text never starts a turn, and neither does an item from a device the person does not
// trust (one the person approved by hand), from a peer the loop breaker paused in that session,
// or an item the person released while its device was not trusted (`quiet`). The trust is
// the client's: the policy its device rows carry. No `vscode` import: the caller hands in the parts of the API it uses.
//
// Antigravity's commands are internal (not in its manifest) and an update can rename them, so
// each run looks them up first and refuses, calling none, when any is missing. Its composer may
// hold the person's draft, which `addContext` appends to and `triggerSend` would send; no command
// reads the draft, so a wake always starts a new conversation first.
//
// The woken turn is a mesh turn, as one `wim hook` asks for: once Antigravity's commands are
// found, the events process marks the session `busy-mesh` (its `mesh-turn` request), and the
// panel is driven only if that succeeded, so what the agent sends in the turn is marked derived.
// A client without that request refuses it, so it never wakes the panel. When the panel could not
// be driven as far as the send, the mark is taken back (`mesh-turn-release`), so the session does not
// stay busy for a turn that never started; the client clears only the mark this wake made.

import { notice, oneLine } from "./display.ts";
import type { MessageRow, SessionRow } from "./protocol.ts";
import { heldKey, type Store } from "./state.ts";

export const AGY_NEW_CONVERSATION = "antigravity.startNewConversation";
export const AGY_ADD_CONTEXT = "antigravity.addContext";
export const AGY_TRIGGER_SEND = "antigravity.triggerSend";
/** Every command a wake runs, in the order it runs them. */
export const AGY_COMMANDS = [AGY_NEW_CONVERSATION, AGY_ADD_CONTEXT, AGY_TRIGGER_SEND] as const;

/** The session kinds an Antigravity `wim mcp` reports (`wim agent install agy` sets `antigravity`). */
export const AGY_KINDS: readonly string[] = ["antigravity", "agy"];

/** What worldinmotion: Test Agy Wake sends. */
export const TEST_PROMPT = "Reply with the word WAKE-OK and nothing else.";
/**
 * A message older than this when its event comes is not a new arrival: the client reads a history
 * file it sees first from its beginning, which replays what that session took long ago.
 */
export const FRESH_MS = 2 * 60_000;
/** Messages that arrive this close together are woken for once. */
export const GATHER_MS = 1500;
/** Why a message wakes nothing when no session is the panel's. */
const NO_TARGET = "not exactly one live Antigravity session in this window's folders";
/** How many woken message ids are remembered, so a replayed event never wakes twice. */
const SEEN_MAX = 500;

/** The client's wake line (wakeText in packages/client/src/wake.ts; a test holds the two equal). */
export function wakeText(messages: number): string {
  const one = messages === 1;
  return `${messages} ${one ? "message from another AI session" : "messages from other AI sessions"} ${one ? "is" : "are"} waiting in worldinmotion. Call the worldinmotion inbox tool to read ${one ? "it" : "them"}.`;
}

/** The parts of `vscode.commands` a wake uses. */
export type Commands = {
  getCommands(filterInternal?: boolean): Thenable<string[]>;
  executeCommand(id: string, ...args: unknown[]): Thenable<unknown>;
};

/** The parts of `vscode.window` a wake uses. */
export type Window = {
  showInformationMessage(message: string): Thenable<unknown>;
  showErrorMessage(message: string): Thenable<unknown>;
};

/** Whether `worldinmotion.experimental.agyWake` is on; a hand-edited value of the wrong type counts as off. */
export function agyWakeOn(get: (key: string) => unknown): boolean {
  return get("experimental.agyWake") === true;
}

/** Antigravity's commands that are missing in this window, in run order; empty when all are there. */
export async function missingCommands(commands: Commands): Promise<string[]> {
  const have = new Set(await commands.getCommands(true));
  return AGY_COMMANDS.filter((id) => !have.has(id));
}

/** The paths of the window's folders on this machine's disk (a remote folder's cards name another machine's paths). */
export function localFolders(folders: readonly { uri: { scheme: string; fsPath: string } }[] | undefined): string[] {
  return (folders ?? []).filter((f) => f.uri.scheme === "file").map((f) => f.uri.fsPath);
}

/**
 * Whether a card's `cwd` is `folder` or inside it. A card names only the folder's last part unless
 * its session shares full paths (cardFor in packages/client/src/cards.ts), so a bare name matches
 * the last part of `folder`; a full path must be `folder` or under it.
 */
function within(cwd: string, folder: string): boolean {
  const base = folder.replace(/[\\/]+$/, "");
  if (!/[\\/]/.test(cwd)) return cwd !== "" && cwd === base.slice(Math.max(base.lastIndexOf("/"), base.lastIndexOf("\\")) + 1);
  return cwd === base || cwd.startsWith(`${base}/`) || cwd.startsWith(`${base}\\`);
}

/**
 * The agy panel's session on this device: the one live Antigravity session whose working directory
 * is in a folder of this window (by its last part when the card names only that, as cards do by
 * default). Undefined when there is none, or more than one could be meant.
 */
export function agySession(store: Store, folders: readonly string[]): SessionRow | undefined {
  const found = [...store.sessions.values()].filter((s) => s.local && AGY_KINDS.includes(s.kind) && s.status !== "offline" && s.card?.cwd !== undefined && folders.some((f) => within(s.card!.cwd!, f)));
  return found.length === 1 ? found[0] : undefined;
}

/**
 * Why `m` does not wake `target`, or undefined when it does: the client delivered it (it is in the
 * session's history, and not held) and the client's wake rule counts it.
 */
export function whyNotWoken(store: Store, m: MessageRow, target: SessionRow, now: number): string | undefined {
  if (m.dir !== "in" || m.session !== target.address) return "not a message to the agy session";
  // Every kind a message event carries (msg, task, result, file: protocol.ts) is one the wake rule counts.
  if (m.relayed === true) return "relayed text never starts a turn";
  if (m.quiet === true) return "released while its device was not trusted: it never starts a turn";
  if (now - m.at > FRESH_MS) return "not a new arrival";
  if (store.held.has(heldKey(m))) return "held for the person";
  const device = [...store.devices.values()].find((d) => d.id === m.device);
  if (device === undefined || (device.policy !== "deliver" && device.policy !== "deliver-relayed")) return "its device is not one the person trusts";
  if (store.pause(m.peer, now, target.address) !== undefined) return "the loop breaker paused its sender";
  if (target.status === "busy") return "the session is in a turn, whose end wakes it";
  return undefined;
}

export type AgyWakeDeps = {
  commands: Commands;
  window: Window;
  log: (line: string) => void;
  setTimeout: (fn: () => void, ms: number) => unknown;
};

/** Takes back the mark of a turn that never started; whether it was still there. */
export type Unmark = () => Promise<boolean>;

/**
 * Asks the events process to mark `session`'s next turn a mesh turn; rejects when it did not. What
 * takes the mark back comes with it, or undefined from a client that gave no token for that.
 */
export async function markTurn(request: (op: string, args: Record<string, unknown>) => Promise<unknown>, session: string): Promise<Unmark | undefined> {
  const { token } = (await request("mesh-turn", { session })) as { token?: unknown };
  if (typeof token !== "string") return undefined;
  return async () => ((await request("mesh-turn-release", { token })) as { released?: unknown }).released === true;
}

/** Says each step of a run: in a message for the test command, in the log for a wake. */
type Say = (line: string) => void;

/**
 * How a run ended: every step ran (`sent`), it stopped before calling any of Antigravity's
 * commands (`none`), or one of them failed after the run had started (`failed`).
 */
export type WakeRun = "sent" | "none" | "failed";

/**
 * Runs the wake in the panel: checks Antigravity's commands, then `mark` (a wake's: the turn is a
 * mesh turn), starts a new conversation, adds `text` and sends it. On a failure, says it as an
 * error and stops; when `mark` fails, no command runs, and when a command before the send fails, the
 * mark is taken back. A send that failed may still have started the turn, so its mark stays.
 */
export async function runWake(deps: AgyWakeDeps, text: string, say: Say, mark?: () => Promise<Unmark | undefined>): Promise<WakeRun> {
  const failed = <R extends WakeRun>(what: string, run: R): R => {
    deps.log(`agy wake: ${what}`);
    void deps.window.showErrorMessage(notice(`worldinmotion: agy wake: ${what}`));
    return run;
  };
  let missing: string[];
  try {
    missing = await missingCommands(deps.commands);
  } catch (e) {
    return failed(`could not list VS Code's commands: ${oneLine((e as Error).message, 200)}`, "none");
  }
  if (missing.length > 0) return failed(`Antigravity's chat commands are not in this window (missing ${missing.join(", ")}), so nothing was sent. This needs Antigravity with its agent panel.`, "none");
  say("Antigravity's chat commands found.");
  let unmark: Unmark | undefined;
  if (mark !== undefined) {
    try {
      unmark = await mark();
    } catch (e) {
      return failed(`could not mark the turn a mesh turn, so nothing was sent: ${oneLine((e as Error).message, 200)}`, "none");
    }
    say("The turn is marked a mesh turn.");
  }
  const steps: [id: string, args: unknown[], done: string][] = [
    [AGY_NEW_CONVERSATION, [], "a new conversation started."],
    [AGY_ADD_CONTEXT, [text], "the prompt was added."],
    [AGY_TRIGGER_SEND, [], "the prompt was sent."],
  ];
  for (const [id, args, done] of steps) {
    try {
      await deps.commands.executeCommand(id, ...args);
    } catch (e) {
      if (id !== AGY_TRIGGER_SEND && unmark !== undefined) {
        const released = await unmark().catch(() => false);
        deps.log(`agy wake: ${released ? "no turn started, so the session is no longer marked in a mesh turn" : "the session stays marked in a mesh turn until its turn-end hook runs"}`);
      }
      return failed(`${id} failed: ${oneLine((e as Error).message, 200)}`, "failed");
    }
    say(done.charAt(0).toUpperCase() + done.slice(1));
  }
  return "sent";
}

/**
 * What a waker reads each time it decides: the store, the setting, the window's folders and the
 * clock; and `meshTurn`, which marks a session's next turn a mesh turn (markTurn).
 */
export type WakerDeps = AgyWakeDeps & {
  meshTurn: (session: string) => Promise<Unmark | undefined>;
  store: Store;
  on: () => boolean;
  folders: () => readonly string[];
  now: () => number;
};

/**
 * Wakes the panel for what arrives: gathered, one run at a time (the test command's included),
 * each message at most once, unless its run called none of Antigravity's commands. Each
 * message is judged when it arrives, to log why one does not wake, and again just before the run,
 * since the setting, the folders, the device's trust, a pause or the session's turn can change
 * while it waits. Before the events process's first snapshot the store holds no sessions or
 * devices, so a message then is only kept, and judged once one came.
 */
export class AgyWaker {
  private readonly deps: WakerDeps;
  private readonly seen = new Set<string>();
  private pending: MessageRow[] = [];
  private timer: unknown;
  /** Runs (wakes and the test command's) going or waiting their turn. */
  private runs = 0;
  /** The runs in order: each starts once the one before it ended. */
  private queue: Promise<unknown> = Promise.resolve();
  private stopped = false;

  constructor(deps: WakerDeps) {
    this.deps = deps;
  }

  /** An event's message. */
  arrived(m: MessageRow): void {
    if (!this.deps.on() || m.dir !== "in") return;
    const key = heldKey(m);
    if (this.seen.has(key) || this.pending.some((p) => heldKey(p) === key)) return;
    if (this.deps.store.synced) {
      const target = agySession(this.deps.store, this.deps.folders());
      // Said only for a message to an Antigravity session, so other sessions' traffic logs nothing.
      if (target === undefined) {
        if (AGY_KINDS.includes(this.deps.store.sessions.get(m.session)?.kind ?? "")) this.deps.log(`agy wake: ${m.id} to ${m.session} wakes nothing: ${NO_TARGET}`);
        return;
      }
      if (m.session !== target.address) return;
      const why = whyNotWoken(this.deps.store, m, target, this.deps.now());
      if (why !== undefined) return this.deps.log(`agy wake: ${m.id} to ${target.address} does not wake the panel: ${why}`);
    }
    this.pending.push(m);
    this.timer ??= this.deps.setTimeout(() => this.flush(), GATHER_MS);
  }

  /** The extension is going away: a gathered wake does not run. */
  stop(): void {
    this.stopped = true;
  }

  private flush(): void {
    this.timer = undefined;
    if (this.stopped) return;
    // One run at a time, and none before the first snapshot: what is gathered waits for the next pass.
    if (this.runs > 0 || (!this.deps.store.synced && this.pending.some((m) => this.deps.now() - m.at <= FRESH_MS))) return void (this.timer = this.deps.setTimeout(() => this.flush(), GATHER_MS));
    const { store } = this.deps;
    const on = this.deps.on();
    const target = on ? agySession(store, this.deps.folders()) : undefined;
    const wake: MessageRow[] = [];
    for (const m of this.pending.splice(0)) {
      // Kept before the snapshot, a message to another session is not this waker's business.
      if (target !== undefined && m.session !== target.address) continue;
      const why = !on ? "the setting was turned off" : target === undefined ? NO_TARGET : whyNotWoken(store, m, target, this.deps.now());
      if (why === undefined) wake.push(m);
      else if (AGY_KINDS.includes(store.sessions.get(m.session)?.kind ?? "")) this.deps.log(`agy wake: ${m.id} to ${m.session} does not wake the panel: ${why}`);
    }
    if (wake.length === 0) return;
    for (const m of wake) this.seen.add(heldKey(m));
    while (this.seen.size > SEEN_MAX) this.seen.delete(this.seen.values().next().value!);
    const n = wake.length;
    // Every message woken for is to the target (judged against it above).
    const session = wake[0]!.session;
    this.deps.log(`agy wake: waking the panel for ${n} message${n === 1 ? "" : "s"}`);
    void this.exclusive(() => runWake(this.deps, wakeText(n), (line) => this.deps.log(`agy wake: ${line}`), () => this.deps.meshTurn(session))).then((run) => {
      // A run that called no command woke nothing, so a replay may still wake. Once one ran, a
      // replay would start another conversation, so the ids stay.
      if (run === "none") for (const m of wake) this.seen.delete(heldKey(m));
    });
  }

  /** worldinmotion: Test Agy Wake: the same run with a fixed prompt, each step said in a message. */
  async test(): Promise<boolean> {
    return (await this.exclusive(() => runWake(this.deps, TEST_PROMPT, (line) => void this.deps.window.showInformationMessage(`worldinmotion: agy wake test: ${line}`)))) === "sent";
  }

  /** Runs `run` once every run before it ended, so two never drive the panel at once. */
  private exclusive<T>(run: () => Promise<T>): Promise<T> {
    this.runs += 1;
    const go = (): Promise<T> => run();
    // A run that threw does not stop the next one: it starts either way.
    const next = this.queue.then(go, go).finally(() => {
      this.runs -= 1;
    });
    this.queue = next;
    return next;
  }
}
