// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// The chats `wim codex panel-wake --mode headless|auto` keeps (docs/peers.md, answering with no panel
// open; SECURITY-MODEL section 7.8a). Nobody is at them, so their permissions are set here and never
// taken from another chat, and Codex's answer must say they hold before a turn starts. The wake itself,
// with its guards, is codexwake.ts's.
//
// One file in the wim home owns every such chat's life, for all sessions, since they can share an
// app-server and `auto` must not take one of them for a chat a person opened: made, a turn running,
// the turn seen to end, retired. A chat with a turn that is not seen to end is never replaced.

import { join } from "node:path";
import { CodexRpcError, loadedRows, TURN_MS, type CodexConnection, type Headless } from "./codexwake.ts";
import { readJson, withLock, writeJson, type FsEnv } from "./fsx.ts";

/** In the wim home: the chats, by thread id. */
export const CHATS_FILE = "codex-headless.json";
/** A chat this old, or with this many turns, is retired for a new one, so its context does not grow for ever. */
export const CHAT_MAX_MS = 7 * 24 * 3_600_000;
export const CHAT_MAX_TURNS = 50;
/** How long the file's lock is waited for: longer than the two requests its holder may wait for. */
const FILE_WAIT_MS = 25_000;

/** The sandboxes the person may choose, and what the app-server calls each in a turn and an answer. */
export const SANDBOXES = { "read-only": "readOnly", "workspace-write": "workspaceWrite" } as const;
export type Sandbox = keyof typeof SANDBOXES;

export type HeadlessSettings = { auto: boolean; cwd: string; sandbox: Sandbox; model?: string; effort?: string };

/** Which session's chats these are, and where. */
export type HeadlessPlace = {
  /** The wim home. */
  home: string;
  /** The app-server's control socket: a thread id means nothing at another one. */
  sock: string;
  /** The mesh id and the session's name. */
  session: string;
  env: FsEnv;
  now: () => number;
};

/** One chat: whose, where, when made, its turns so far, the turn under way and until when it may run; `retired`: no turn goes to it any more. */
type Chat = { session: string; sock: string; made: number; turns: number; turn?: { id?: string; until: number }; retired?: true };
type Chats = Record<string, Chat>;

const isChat = (x: unknown): x is Chat => {
  const c = x as Partial<Chat> | null;
  return typeof c === "object" && c !== null && typeof c.session === "string" && typeof c.sock === "string" && Number.isSafeInteger(c.made) && Number.isSafeInteger(c.turns) && (c.turn === undefined || Number.isSafeInteger(c.turn?.until));
};

/** Whether an answer to `thread/start` or `thread/resume` says the chat has the permissions asked for: anything else, silence included, is no. */
function confirmed(answer: unknown, sandbox: Sandbox): boolean {
  const a = answer as { approvalPolicy?: unknown; sandbox?: { type?: unknown; networkAccess?: unknown } | null } | null;
  return a?.approvalPolicy === "never" && a.sandbox?.type === SANDBOXES[sandbox] && a.sandbox.networkAccess !== true;
}

export function headlessChat(s: HeadlessSettings, at: HeadlessPlace, tell: Headless["tell"]): Headless {
  const { env, now } = at;
  const path = join(at.home, CHATS_FILE);
  /** What `thread/start` and `thread/resume` take. */
  const permissions = { cwd: s.cwd, sandbox: s.sandbox, approvalPolicy: "never" };

  /** Runs `fn` on the chats the file holds (a damaged file, or entry, holds none), alone, and writes back what it changed. */
  const update = <T>(fn: (chats: Chats, save: () => Promise<void>) => Promise<T>): Promise<T> =>
    withLock(`${path}.lock`, async () => {
      const raw = (await readJson(path).catch(() => undefined)) as { v?: unknown; chats?: unknown } | null | undefined;
      const chats: Chats = Object.fromEntries(Object.entries(raw?.v === 1 && typeof raw.chats === "object" ? (raw.chats ?? {}) : {}).filter((e): e is [string, Chat] => isChat(e[1])));
      const before = JSON.stringify(chats);
      const save = async (): Promise<void> => {
        if (JSON.stringify(chats) !== before) await writeJson(path, { v: 1, chats }, env);
      };
      const out = await fn(chats, save);
      await save();
      return out;
    }, env, FILE_WAIT_MS);

  const here = (c: Chat): boolean => c.sock === at.sock;
  /** This session's chat: the one not retired. */
  const own = (chats: Chats): [string, Chat] | undefined => Object.entries(chats).find(([, c]) => here(c) && c.session === at.session && c.retired !== true);
  const change = (fn: (chat: Chat) => void): Promise<void> =>
    update(async (chats) => {
      const mine = own(chats);
      if (mine !== undefined) fn(mine[1]);
    });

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

    look: (c) =>
      update(async (chats) => {
        // Listed inside the lock, and each new chat is made and written down inside it: one that is
        // listed and not in the file is a person's.
        const loaded = await loadedRows(c);
        for (const [id, chat] of Object.entries(chats)) if (here(chat) && chat.retired === true && !loaded.some((r) => r.id === id)) delete chats[id];
        const mine = own(chats);
        const rows = loaded.filter((r) => r.id === mine?.[0] || (s.auto && chats[r.id] === undefined));
        if (mine === undefined) return { rows, busy: false };
        const [thread, chat] = mine;
        const active = rows.some((r) => r.id === thread && r.status === "active");
        const late = active && chat.turn !== undefined && now() >= chat.turn.until;
        if (!active) delete chat.turn;
        // This waker or an earlier one lost sight of the turn. It keeps the chat until it is seen to
        // end: asked to stop at every check, and nothing else starts meanwhile.
        else if (late && chat.turn!.id !== undefined) await c.request("turn/interrupt", { threadId: thread, turnId: chat.turn!.id }).catch(() => undefined);
        return { rows, own: thread, busy: active, ...(late ? { late } : {}) };
      }),

    open: (c: CodexConnection, log) =>
      update(async (chats, save) => {
        const mine = own(chats);
        let why = "the session has none yet";
        if (mine !== undefined) {
          const [thread, chat] = mine;
          if (chat.turns >= CHAT_MAX_TURNS) why = `the last one had ${CHAT_MAX_TURNS} turns`;
          else if (now() - chat.made >= CHAT_MAX_MS) why = "the last one is 7 days old";
          else {
            // An error answer means Codex has no such chat to go on with; no answer at all is not that, and ends this check.
            const answer = await c.request("thread/resume", { threadId: thread, ...permissions }).catch((error: unknown) => {
              if (error instanceof CodexRpcError) return error;
              throw error;
            });
            if (confirmed(answer, s.sandbox)) return thread;
            why = answer instanceof CodexRpcError ? `Codex could not resume the last one (${answer.message})` : "the last one no longer has the permissions wim gave it";
          }
        }
        const answer = (await c.request("thread/start", permissions)) as { thread?: { id?: unknown } } | null;
        const id = answer?.thread?.id;
        if (typeof id !== "string") throw new Error("Codex made no new chat");
        const ok = confirmed(answer, s.sandbox);
        chats[id] = { session: at.session, sock: at.sock, made: now(), turns: 0, ...(ok ? {} : { retired: true }) };
        if (ok && mine !== undefined) mine[1].retired = true;
        await save();
        if (!ok) throw new Error(`Codex did not confirm that the headless chat has the sandbox ${s.sandbox} without network and asks for no approval, so no turn starts`);
        log(`started the headless chat ${id}: ${why}`);
        return id;
      }),

    starting: () => change((chat) => void (chat.turn = { until: now() + TURN_MS })),
    started: (id) =>
      change((chat) => {
        chat.turns++;
        chat.turn = { until: now() + TURN_MS, ...(id === undefined ? {} : { id }) };
      }),
    ended: () => change((chat) => void delete chat.turn),
    overdue: () => change((chat) => void (chat.turn = { ...chat.turn, until: now() })),
  };
}
