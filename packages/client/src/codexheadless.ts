// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// The chat `wim codex panel-wake --mode headless|auto` keeps for a session (docs/peers.md, answering
// with no panel open; SECURITY-MODEL section 7.8a). Nobody is at it, so its permissions are set here
// and never taken from another chat, and Codex's answer must say they hold before a turn starts. The
// wake itself, with its guards, is codexwake.ts's.

import { join } from "node:path";
import { CodexRpcError, TURN_MS, type CodexConnection, type Headless } from "./codexwake.ts";
import { readJson, writeJson, type FsEnv } from "./fsx.ts";
import type { SessionFiles } from "./session.ts";

/** In the session directory: the chat, and the turn the waker started in it. */
export const CHAT_FILE = "codex-headless.json";
/** A chat this old, or with this many turns, is left for a new one, so its context does not grow for ever. */
export const CHAT_MAX_MS = 7 * 24 * 3_600_000;
export const CHAT_MAX_TURNS = 50;

/** The sandboxes the person may choose, and what the app-server calls each in a turn and an answer. */
export const SANDBOXES = { "read-only": "readOnly", "workspace-write": "workspaceWrite" } as const;
export type Sandbox = keyof typeof SANDBOXES;

export type HeadlessSettings = { auto: boolean; cwd: string; sandbox: Sandbox; model?: string; effort?: string };

type Chat = { thread: string; made: number; turns: number; turn?: { id?: string; until: number }; left?: string };

const read = async (files: SessionFiles): Promise<({ v?: unknown } & Partial<Chat>) | undefined> => (await readJson(join(files.dir, CHAT_FILE)).catch(() => undefined)) as ({ v?: unknown } & Partial<Chat>) | undefined;

/** The last chat that was left for a new one, or undefined. */
async function leftChat(files: SessionFiles): Promise<{ left?: string }> {
  const left = (await read(files))?.left;
  return typeof left === "string" ? { left } : {};
}

/** The chat the file holds, or undefined when it holds none wim can read. */
async function readChat(files: SessionFiles): Promise<Chat | undefined> {
  const raw = await read(files);
  if (raw?.v !== 1 || typeof raw.thread !== "string" || !Number.isSafeInteger(raw.made) || !Number.isSafeInteger(raw.turns)) return undefined;
  const turn = Number.isSafeInteger(raw.turn?.until) ? { until: raw.turn!.until, ...(typeof raw.turn!.id === "string" ? { id: raw.turn!.id } : {}) } : undefined;
  return { thread: raw.thread, made: raw.made!, turns: raw.turns!, ...(turn === undefined ? {} : { turn }), ...(typeof raw.left === "string" ? { left: raw.left } : {}) };
}

const saveChat = (files: SessionFiles, chat: Chat | { left: string }, env: FsEnv): Promise<void> => writeJson(join(files.dir, CHAT_FILE), { v: 1, ...chat }, env);

/** Whether an answer to `thread/start` or `thread/resume` says the chat has the permissions asked for: anything else, silence included, is no. */
function confirmed(answer: unknown, sandbox: Sandbox): boolean {
  const a = answer as { approvalPolicy?: unknown; sandbox?: { type?: unknown; networkAccess?: unknown } | null } | null;
  return a?.approvalPolicy === "never" && a.sandbox?.type === SANDBOXES[sandbox] && a.sandbox.networkAccess !== true;
}

export function headlessChat(s: HeadlessSettings, env: FsEnv, now: () => number, tell: Headless["tell"]): Headless {
  /** What `thread/start` and `thread/resume` take. */
  const permissions = { cwd: s.cwd, sandbox: s.sandbox, approvalPolicy: "never" };
  const change = async (files: SessionFiles, fn: (chat: Chat) => Chat): Promise<void> => {
    const chat = await readChat(files);
    if (chat !== undefined) await saveChat(files, fn(chat), env);
  };
  return {
    auto: s.auto,
    what: `answers ${s.auto ? "in an open idle chat, else " : ""}in a chat of its own, in ${s.cwd}, sandbox ${s.sandbox}`,
    turn: {
      cwd: s.cwd,
      approvalPolicy: "never",
      sandboxPolicy: s.sandbox === "read-only" ? { type: SANDBOXES[s.sandbox], networkAccess: false } : { type: SANDBOXES[s.sandbox], writableRoots: [], networkAccess: false },
      ...(s.model === undefined ? {} : { model: s.model }),
      ...(s.effort === undefined ? {} : { effort: s.effort }),
    },
    tell,

    async find(c, files, active, log) {
      const chat = await readChat(files);
      if (chat === undefined) return leftChat(files);
      const { turn, ...rest } = chat;
      const own = { thread: chat.thread, ...(chat.left === undefined ? {} : { left: chat.left }) };
      if (turn === undefined) return own;
      if (!active(chat.thread)) {
        await saveChat(files, rest, env);
        return own;
      }
      if (now() < turn.until) return own;
      // This waker or an earlier one lost sight of the turn, and it may wait for an answer nobody
      // gives. The chat is left whether or not Codex stops the turn, so it blocks nothing.
      if (turn.id !== undefined) await c.request("turn/interrupt", { threadId: chat.thread, turnId: turn.id }).catch(() => undefined);
      await saveChat(files, { left: chat.thread }, env);
      log(`left the headless chat ${chat.thread}: its last turn did not end in time`);
      return { left: chat.thread };
    },

    async open(c: CodexConnection, files, log) {
      const chat = await readChat(files);
      let why = "the session has none yet";
      if (chat !== undefined && chat.turns >= CHAT_MAX_TURNS) why = `the last one had ${CHAT_MAX_TURNS} turns`;
      else if (chat !== undefined && now() - chat.made >= CHAT_MAX_MS) why = "the last one is 7 days old";
      else if (chat !== undefined) {
        // An error answer means Codex has no such chat to go on with; no answer at all is not that, and ends this check.
        const answer = await c.request("thread/resume", { threadId: chat.thread, ...permissions }).catch((error: unknown) => {
          if (error instanceof CodexRpcError) return error;
          throw error;
        });
        if (confirmed(answer, s.sandbox)) return chat.thread;
        why = answer instanceof CodexRpcError ? `Codex could not resume the last one (${answer.message})` : "the last one no longer has the permissions wim gave it";
      }
      const answer = (await c.request("thread/start", permissions)) as { thread?: { id?: unknown } } | null;
      const id = answer?.thread?.id;
      if (typeof id !== "string") throw new Error("Codex made no new chat");
      if (!confirmed(answer, s.sandbox)) throw new Error(`Codex did not confirm that the headless chat has the sandbox ${s.sandbox} without network and asks for no approval, so no turn starts`);
      await saveChat(files, { thread: id, made: now(), turns: 0, ...(chat === undefined ? await leftChat(files) : { left: chat.thread }) }, env);
      log(`started the headless chat ${id}: ${why}`);
      return id;
    },

    starting: (files) => change(files, (chat) => ({ ...chat, turns: chat.turns + 1, turn: { until: now() + TURN_MS } })),
    started: (files, id) => change(files, (chat) => ({ ...chat, turn: { id, until: now() + TURN_MS } })),
    over: (files, ended) => change(files, ({ turn, ...chat }) => (ended || turn === undefined ? chat : { ...chat, turn: { ...turn, until: now() } })),
  };
}
