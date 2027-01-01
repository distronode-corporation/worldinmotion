// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// The worldinmotion mod: delivers mesh messages into the session, bridges
// SendMessage and ListAgents to the mesh, and draws the /wim pane.
//
// The local client (the plugin's MCP server) does the crypto and the relay.
// The mod talks to it two ways: MCP calls made inside hook dispatches, and plain
// files, read from a timer. A mod's own MCP call raises no permission prompt
// from Claude Code 2.1.321 on, so tool.check never allows anything here. Before
// that, a call from a timer prompted the person (seen live in 2.1.312), and the
// timers still make none: a tab whose client could not open a session yet (its
// signer not up) does not retry the handshake from a timer; the client names a
// link file in its answer and writes it once the session opens, and the timer
// reads that file.

import { atom, read, update } from 'claude-code'
import type { EngineInterface, McpToolResult, Register } from 'claude-code'

import type { WimBoardRow, WimBoardSeen, WimItem, WimKept, WimLate, WimLink, WimPanel, WimPeerRow, WimRelayed } from '../types'
import type { RoutePolicy, SpoolItem } from './parse'
import {
  firstLine,
  ITEM_NAME,
  markPath,
  newNames,
  noticeLine,
  parseBoard,
  parseConfirmed,
  heldSets,
  isOlderRelease,
  parseHeld,
  parsePaused,
  setCount,
  parseItem,
  parseLeases,
  parseLink,
  signedNote,
  parsePending,
  parseStanding,
  parseRoute,
  parsePeers,
  parseSent,
  parseWatchNote,
  parseWatching,
  describeMessage,
  peerLine,
  sessionDir,
  shorten,
  statusLines,
  testArgs,
  testReport,
  toolJson,
  toolText,
} from './parse'
import { isPermitHook, type AskedCall } from './permit'
import { ASKING, dueOf, saidAt, WorkTracker } from './work'

const SERVER = 'worldinmotion'
const TOOL_PREFIX = 'mcp__plugin_worldinmotion_worldinmotion__'
// The client's one internal tool: every plugin-only operation goes through it.
const INTERNAL = '_internal'
// A plugin's own calls carry this prefix; a model's never do.
const PLUGIN_CALL = 'toolu_plugin_'
const PANE = 'wim'
/**
 * The two files this mod writes that the `wim` client acts on (`work.json` beside them is only shown), both in the session directory the
 * client named at the handshake: `<state dir>/meshes/<mesh>/sessions/<sid>/presence` (busy,
 * busy-mesh or idle: whether a message may wake this session, and whether what it sends is
 * derived) and `<state dir>/meshes/<mesh>/sessions/<sid>/spool/cursor` (how far delivery got: the
 * client sends `delivered` for what it passes and deletes it). The state directory is
 * `~/.config/worldinmotion` or `WIM_HOME` (README, Files on disk). The person's pane presses write
 * the third kind, empty mark files `<id>.approve|refuse|resume|dismiss` (writeMark).
 */
const PRESENCE_FILE = 'presence'
const CURSOR_FILE = 'cursor'
/** What this session does, for the person's board (work.ts), and the client's file with the agent's own line. */
const WORK_FILE = 'work.json'
const SAID_FILE = 'said.json'
const RECENT_MAX = 20
// Only file reads per tick, so a short period costs little and keeps delivery prompt.
const POLL_MS = 250
// Refreshing the status line (held count) from disk.
const STATUS_MS = 5000
// While the pane shows, its board and counts are read this often, and a board that has not come after
// BOARD_WAIT_MS is given up. Together they are the age no board is drawn beyond.
const PANE_MS = 3000
const BOARD_WAIT_MS = 2000
const BOARD_OLD_MS = PANE_MS + BOARD_WAIT_MS
// A question given up stays open at the client, and the plugin cannot end it. With this many open no
// other is asked until one ends, or a client that hangs would collect one every PANE_MS.
const BOARD_OPEN_MAX = 3
// From this width on a board row is one line; below it, the words go under the name.
const WIDE = 84
const NAME_ROOM = 22
const STATE_ROOM = 26
// What the client answers an internal op whose token is not the one it issued:
// its server restarted (a reconnect in /mcp, a crash) and has issued none yet.
const TOKEN_REFUSED = 'internal operations need the token from hello'
/**
 * How to set the device up, added to the client's own reason when the reason
 * is that it is not set up. The commands are the person's, in a terminal they
 * opened themselves: never the chat box, never `!`.
 */
const SETUP_LINE =
  'Set it up in a terminal you opened yourself (not this chat): `npm install --global worldinmotion` (if `wim` is then not found: `export PATH="$(npm prefix -g)/bin:$PATH"`), then `wim init --relay <url>` for a new mesh, or `wim join <invite>` to join one. Then start a new Claude Code session.'
const INTERNAL_DESCRIPTION = 'Internal to the worldinmotion plugin. Do not call.'
/** The first Claude Code release that runs a mod's own MCP calls with no permission prompt. */
const PROMPTLESS_FROM = [2, 1, 321] as const
const PEERS_HEADING = 'worldinmotion peers (other machines; address with name@device)'

const EMPTY_PANEL: WimPanel = {
  peers: [],
  held: [],
  paused: [],
  leases: [],
  note: '',
  waiting: 0,
  heldMore: 0,
}

// Change a shape tag when that value's fields change: a reload keeps what the
// previous code stored, and the tag makes new code read an old value as initial.
const link = atom({ plugin: 'worldinmotion', key: 'link' } as const, null, { shape: 'link-4' })
const cursor = atom({ plugin: 'worldinmotion', key: 'cursor' } as const, '', { shape: 'cursor-1' })
const busy = atom({ plugin: 'worldinmotion', key: 'busy' } as const, false)
// True while the running main-loop turn is one the plugin started with a mesh item.
const meshTurn = atom({ plugin: 'worldinmotion', key: 'meshTurn' } as const, false)
// Mesh submits not yet seen to start their turn, by text, with when each was submitted and
// whether a main-loop turn ran at or after that (hasTurn): one did, so the text reached the session.
const pendingSubmits = atom({ plugin: 'worldinmotion', key: 'pendingSubmits' } as const, [], {
  shape: 'pending-4',
})
// When the last main-loop turn ended (0 before any did this load).
const idleSince = atom({ plugin: 'worldinmotion', key: 'idleSince' } as const, 0)
// How long the session must stand idle, with no turn started since the last
// one ended and since the newest submit, before the pending submits are
// forgotten: a queued prompt starts as soon as the turn before it ends, so
// nothing is queued by then (a hook reworded the submit, or the engine merged it).
const PENDING_IDLE_MS = 30_000
// Why the tab is not linked, in the client's words; '' once it is.
const problem = atom({ plugin: 'worldinmotion', key: 'problem' } as const, '', { shape: 'problem-1' })
// Notices the client meant for the person (a restart it needs), newest last.
const alerts = atom({ plugin: 'worldinmotion', key: 'alerts' } as const, [], { shape: 'alerts-1' })
// The status line last shown, so the 5 second refresh sets only a changed one.
const statusShown = atom({ plugin: 'worldinmotion', key: 'statusShown' } as const, '', { shape: 'status-1' })
// A handshake the client kept while it could not open a session yet: the link
// file it writes once it can, and the token it issued.
const pendingLink = atom({ plugin: 'worldinmotion', key: 'pendingLink' } as const, null, { shape: 'pending-link-1' })
// The last token the client issued this tab, kept when a wait ends without a
// link: the client accepts a repeat handshake only with it.
const issuedToken = atom({ plugin: 'worldinmotion', key: 'issuedToken' } as const, '', { shape: 'issued-token-1' })
const late = atom({ plugin: 'worldinmotion', key: 'late' } as const, [], { shape: 'late-2' })
// Spool items a delivery pass claimed: being handed over now, or handed over
// with the cursor not past them yet (an item before them is still to come).
// A claimed item is never handed over again.
const handed = atom({ plugin: 'worldinmotion', key: 'handed' } as const, [], { shape: 'handed-1' })
// Spool items whose turn the engine dropped: claimed, so no pass hands them
// over again, and the cursor stays before them until a turn end hands them over.
const kept = atom({ plugin: 'worldinmotion', key: 'kept' } as const, [], { shape: 'kept-1' })
const recent = atom({ plugin: 'worldinmotion', key: 'recent' } as const, [], { shape: 'recent-1' })
const relayed = atom({ plugin: 'worldinmotion', key: 'relayed' } as const, [], { shape: 'relayed-2' })
// True once this session was told its Claude Code is older than PROMPTLESS_FROM.
const engineWarned = atom({ plugin: 'worldinmotion', key: 'engineWarned' } as const, false)
const teammates = atom({ plugin: 'worldinmotion', key: 'teammates' } as const, [], { shape: 'teammates-1' })
const boardSeen = atom({ plugin: 'worldinmotion', key: 'boardSeen' } as const, null, { shape: 'board-1' })
const unfolded = atom({ plugin: 'worldinmotion', key: 'unfolded' } as const, [], { shape: 'unfolded-1' })
const panel = atom({ plugin: 'worldinmotion', key: 'panel' } as const, EMPTY_PANEL, {
  shape: 'panel-4',
})

// Guards one delivery pass at a time. A reload drops the timer with it.
/** The failure tick() logged last, until a pass works again: one that lasts is not logged at every poll. */
let saidFailure = ''
let isTicking = false
// A submit found presence unwritable and kept what it carried: the idle tick
// retries the hand-over, so delivery does not wait for a turn end that may never
// come. A turn the engine dropped (a Stop stands) is not retried from the timer.
let isPresenceStalled = false

// The tool calls the engine put to the person, by tool use id, until each is decided. The client may
// have put one to their other device too (hooks.json, `wim approvals`): a yes here tells the hook
// nothing, so the client hears it from `tellDecided`. A reload forgets them, and the request there
// then ends by its time limit.
const asked = new Map<string, Omit<AskedCall, 'cwd'>>()

// What this session does, for the board. A reload starts a new one, which goes on from the file.
const work = new WorkTracker()
// The person entered a prompt whose turn has not started yet.
let isPersonNext = false
// Writes of it, one after the other, so an older one never lands last.
let workWritten: Promise<unknown> = Promise.resolve()

// The calls whose PermissionRequest hooks run now, as the engine gave them to those hooks: only one
// of these may be put to the person's other device (isPermitHook).
const prompts = new Set<AskedCall>()

// The width the pane was last drawn in, which says how many columns the words get, and whether a board
// was asked for that has neither come nor been given up.
let paneColumns = 60
let isBoardAsked = false
// The board questions that the client took and has not answered, given up or not, and whose client it
// is, by its token: another one in its place has none of them.
let boardOpen: { token: string | undefined; count: number } = { token: undefined, count: 0 }

// Every op only reads: the person's decisions are mark files, written by `writeMark` below, so the
// model cannot make one even when this plugin's hooks are not loaded.
type InternalOp = 'hello' | 'mode' | 'peers' | 'route' | 'held' | 'confirm' | 'leases' | 'board' | 'status' | 'permit-done'

/** A sentence from the engine, ended with one full stop. */
const sentence = (text: string): string => text.trim().replace(/\.?$/, '.')

/** What one pass handed over: the items' pane lines, the idle batch, relayed items and quiet notices left for the pane. */
type Pass = { seen: WimItem[]; batch: Omit<WimKept, 'isSending'>[]; relaysWaiting: number; quietWaiting: number }

/**
 * The kinds of item that may start a turn, as wakeKind lists them: nothing else does. `watch` is
 * a night watch item the client verified against the person's grant; it is local, never a wire kind.
 */
const WAKING_KINDS: readonly string[] = ['msg', 'task', 'result', 'file', 'watch']

const FAILED = 'worldinmotion: the send failed in the plugin.'
// What a send's statuses mean, said with them so no one is told "delivered" for a queued send.
const SENT_MEANING =
  'routed: handed to a live session; queued: that session is offline and the relay keeps it 24 h. Neither means delivered or read, so say "sent".'

type SendOutcome = { isSent: boolean; text: string }

type Route = { policy: RoutePolicy }

const WIM_USAGE = 'Usage: /wim (the pane), /wim status (this tab: address, device, relay, signer, state directory), /wim name <name> (rename this tab), /wim test [--full] [--relay <url>] (the self-test).'

/** How long `/wim test` lets the self-test run: the host stops a process after 10 minutes. */
const TEST_TIMEOUT_MS = 600_000

/**
 * The self-test's own total time budget (`wim test --budget`), well under TEST_TIMEOUT_MS: past
 * it the client skips the steps left, and the rest is the time it has to stop what still runs,
 * delete a live run's meshes, remove its sandbox and report. A run normally takes seconds.
 */
const TEST_BUDGET_SECONDS = 480

/**
 * The client this plugin runs: the `worldinmotion` package from npm at exactly this version, the
 * same command as the MCP server's in .mcp.json. The release's version check holds both to the
 * release version (.github/scripts/check-versions.mjs).
 */
const CLIENT = ['npx', '-y', 'worldinmotion@3.0.0']

/**
 * Warns once a session, never blocks, when Claude Code is older than 2.1.321: the plugin's own
 * calls to its client then go through the permission prompt (its tool.check allows nothing).
 * A version it cannot read warns nothing.
 */
async function warnOldEngine($: EngineInterface): Promise<void> {
  if (await read($, engineWarned)) return
  const engine = await $.session.version().catch(() => undefined)
  if (!isOlderRelease(engine?.base, PROMPTLESS_FROM)) return
  await update($, engineWarned, () => true)
  const line = `worldinmotion: this Claude Code is ${engine!.version}. From ${PROMPTLESS_FROM.join('.')} on, the plugin's own calls to its client raise no permission prompt; before it, you may be asked to allow ${TOOL_PREFIX}${INTERNAL}. Update Claude Code (claude update).`
  $.ui.toast(line)
  $.ui.log(line)
}

/** One call to the plugin's own server, or undefined when it is not connected. */
async function callTool(
  $: EngineInterface,
  tool: string,
  args: Record<string, unknown>,
): Promise<McpToolResult | undefined> {
  const server = await $.mcp.connect(SERVER)
  if (!server.isConnected) return undefined
  return $.mcp.call(server.server, tool, args)
}

/** One operation of `_internal` with the token `hello` handed out, if any. */
async function callInternalOnce(
  $: EngineInterface,
  op: InternalOp,
  args: Record<string, unknown>,
): Promise<McpToolResult | undefined> {
  // While a handshake waits on its link file, the token it was issued is the one;
  // after a wait that ended without a link, the last one issued.
  const token = (await read($, link))?.token ?? (await read($, pendingLink))?.token ?? ((await read($, issuedToken)) || undefined)
  return callTool($, INTERNAL, { op, args, ...(token ? { token } : {}) })
}

/**
 * One operation of `_internal` other than `hello`, carrying the token `hello`
 * handed out, or undefined when the client is not connected. A refused token
 * means the client's server restarted and issued none yet: the handshake runs
 * again and the op is tried once more. `hello` itself goes through
 * callInternalOnce (linkHandshake), so no helper calls itself through another.
 */
async function callInternal(
  $: EngineInterface,
  op: Exclude<InternalOp, 'hello'>,
  args: Record<string, unknown>,
): Promise<McpToolResult | undefined> {
  const answer = await callInternalOnce($, op, args)
  if (answer?.isError !== true || !toolText(answer).includes(TOKEN_REFUSED)) return answer
  return (await linkHandshake($)) ? callInternalOnce($, op, args) : answer
}

/**
 * Applies one change to what the board shows of this session and writes the file when it is due: a
 * change of state at once, a sign of life at most every 10 seconds. It is only shown, so a failed
 * write is dropped: the next one carries the same.
 */
async function board($: EngineInterface, change: (now: number) => boolean): Promise<void> {
  const now = await $.clock.now()
  const text = work.pending(now, change(now))
  const linked = await read($, link)
  if (text === undefined || linked === null) return
  workWritten = workWritten.then(() => $.fs.write(`${sessionDir(linked.spool)}/${WORK_FILE}`, text)).catch(() => undefined)
  await workWritten
}

/** Where a prompt of the person's comes from: this terminal, their other Claude app, or a program that runs Claude Code for them. */
const PERSON_ORIGINS: readonly string[] = ['composer', 'bridge', 'sdk']

/** One file of the session's directory, or undefined. */
async function sessionFile($: EngineInterface, name: string): Promise<string | undefined> {
  const linked = await read($, link)
  const text = linked === null ? undefined : await $.fs.read(`${sessionDir(linked.spool)}/${name}`).catch(() => undefined)
  return typeof text === 'string' ? text : undefined
}

/**
 * The reminder for a turn that has run long with no line on the board, or undefined. It goes out
 * only as context of a tool's result, so the running turn reads it: it starts none.
 */
async function lineReminder($: EngineInterface): Promise<string | undefined> {
  const now = await $.clock.now()
  if ((await read($, link))?.isAskedForLines !== true || !work.mayRemind(now)) return undefined
  return work.remind(saidAt(await sessionFile($, SAID_FILE)), now)
}

/** The key of a prompt about one call: the call itself, since the engine gives a prompt no id. */
const promptKey = (tool: string, input: string): string => `${tool}\n${input}`

/**
 * A tool call the person was asked about was decided: it runs, or it is over. Any request for it at
 * their other device is closed. Not awaited by the hooks that call it, so the tool waits for nothing.
 */
async function tellDecided($: EngineInterface, id: string | undefined): Promise<void> {
  const call = id === undefined ? undefined : asked.get(id)
  if (call === undefined) return
  asked.delete(id!)
  await board($, now => work.promptClosed(promptKey(call.tool, call.input), now)).catch(() => undefined)
  await callInternal($, 'permit-done', call).catch(() => undefined)
}

/** One `_internal` op's JSON answer, or undefined when it failed or the client is not connected. */
async function internalJson($: EngineInterface, op: Exclude<InternalOp, 'hello'>, args: Record<string, unknown>): Promise<unknown> {
  const answer = await callInternal($, op, args).catch(() => undefined)
  return answer === undefined ? undefined : toolJson(answer)
}

/** Sets the status line, unless it already says that. */
async function setStatusLine($: EngineInterface, text: string): Promise<void> {
  if ((await read($, statusShown)) === text) return
  await update($, statusShown, () => text)
  $.ui.status(text)
}

/**
 * Why the tab is not linked, as the status line and /wim status show it. The
 * engine heads a plugin's status line and command output with its name, so
 * neither repeats "worldinmotion:".
 */
async function unlinked($: EngineInterface, why: string): Promise<void> {
  const reason = /not set up|in no mesh/.test(why) ? `${why} ${SETUP_LINE}` : why
  await update($, problem, () => reason)
  await setStatusLine($, reason)
}

/** The held messages waiting for this session, counted on disk. */
async function heldCount($: EngineInterface): Promise<number> {
  const linked = await read($, link)
  if (linked === null) return 0
  const held = await $.fs.list(linked.held ?? `${sessionDir(linked.spool)}/held`).catch(() => [])
  return held.filter(entry => entry.name.endsWith('.json')).length
}

/** The permanent status line of a linked tab: its address, what is held, any notice for the person. */
async function linkedStatus($: EngineInterface): Promise<void> {
  const linked = await read($, link)
  if (linked === null) return
  const n = (await read($, alerts)).length
  const notices = n === 0 ? '' : `, ${n} notice${n === 1 ? '' : 's'} (/wim status)`
  await setStatusLine($, `${linked.address}, ${await heldCount($)} held${notices}`)
}

/**
 * `busy-mesh` marks a turn a mesh item started, so the client flags what the
 * session sends in it as derived (work is assigned one hop, no further). True
 * once written; false when the tab is not linked or the write failed.
 */
async function writePresence($: EngineInterface, state: 'busy' | 'busy-mesh' | 'idle'): Promise<boolean> {
  const linked = await read($, link)
  if (linked === null) return false
  return $.fs.write(`${sessionDir(linked.spool)}/${PRESENCE_FILE}`, state).then(
    () => true,
    () => false,
  )
}

/**
 * Writes the presence that stands now: the running turn's busy or busy-mesh,
 * else idle. While a submit is pending it is busy-mesh, idle or not: the turn
 * that starts next, or the one running, may be it.
 */
async function writePresenceNow($: EngineInterface): Promise<boolean> {
  const isMesh = (await read($, meshTurn)) || (await read($, pendingSubmits)).length > 0
  return writePresence($, isMesh ? 'busy-mesh' : (await read($, busy)) ? 'busy' : 'idle')
}

/** Takes the late list and empties it in one versioned write. */
async function takeLate($: EngineInterface): Promise<WimLate[]> {
  let taken: WimLate[] = []
  await update($, late, list => {
    taken = list
    return []
  })
  return taken
}

/**
 * Every submit of the plugin's carries a mesh item: its turn is a mesh turn.
 * Presence reads `busy-mesh` before the submit, so whatever the turn sends is
 * derived from its first step; when that cannot be written, nothing is
 * submitted (fail closed), as `wim hook` and the channel push do.
 * False when nothing entered: the presence write failed, or the engine dropped
 * it (after the person pressed Stop it refuses new work until their next
 * input, and drops a prompt still queued). Nothing queues or repeats it, so the
 * caller keeps what it carried for a turn end, or, when presence was the cause,
 * for the idle timer too (isPresenceStalled).
 */
async function submitTurn($: EngineInterface, text: string): Promise<boolean> {
  if (!(await writePresence($, 'busy-mesh'))) {
    $.ui.log('worldinmotion: a delivery waits: this session could not be marked busy-mesh (its presence file), so no turn was started')
    isPresenceStalled = true
    return false
  }
  const at = await $.clock.now()
  // Made during a turn: the engine has that turn to put it in, if it does not start one of its own.
  const hasTurn = await read($, busy)
  await update($, pendingSubmits, list => [...list, { text, at, hasTurn }])
  const sent = await $.prompt.submit({ text }).catch(async error => {
    await forgetSubmit($, text)
    await writePresenceNow($)
    throw error
  })
  if (sent.drop === undefined) return true
  await forgetSubmit($, text)
  await writePresenceNow($)
  $.ui.log(`worldinmotion: a delivery was dropped: ${sent.drop}`)
  return false
}

async function forgetSubmit($: EngineInterface, text: string): Promise<void> {
  await update($, pendingSubmits, list => withoutText(list, text))
}

/** The list without the oldest entry of `text`, or the list itself when it has none. */
function withoutText<T extends { text: string }>(list: T[], text: string): T[] {
  const at = list.findIndex(one => one.text === text)
  return at < 0 ? list : [...list.slice(0, at), ...list.slice(at + 1)]
}

/**
 * Whether the main-loop turn now starting may be one of the plugin's submits:
 * true while any is pending. Only an exact text match consumes one. A turn
 * that matches none (the person's prompt queued ahead of a submit, or a submit
 * a hook reworded) is still marked mesh, and the entries stay: consuming one
 * would let the submit's own turn start later as plain busy, not derived.
 * The engine names no submit in the turn it starts, so entries are matched by
 * text alone, and forgotten only once the session has stood idle with nothing
 * queued (forgetIdlePending). Misreading a person's turn as mesh only marks
 * more sends as derived.
 */
async function takeSubmit($: EngineInterface, text: string): Promise<boolean> {
  let isMesh = false
  await update($, pendingSubmits, list => {
    isMesh = list.length > 0
    // Every submit still pending has this turn after it: what it carried reaches the session.
    return withoutText(list, text).map(one => ({ ...one, hasTurn: true }))
  })
  return isMesh
}

/**
 * From the timer: forgets the pending submits once the session has stood idle
 * for PENDING_IDLE_MS since its last turn ended and since the newest of them,
 * and puts presence back to idle. Before that, presence stays busy-mesh.
 */
async function forgetIdlePending($: EngineInterface): Promise<void> {
  const list = await read($, pendingSubmits)
  if (list.length === 0 || (await read($, busy))) return
  const now = await $.clock.now()
  const since = Math.max(await read($, idleSince), ...list.map(one => one.at))
  if (now - since < PENDING_IDLE_MS) return
  await update($, pendingSubmits, () => [])
  const notice = pendingNotice(list)
  if (notice.delivered !== '') $.ui.log(notice.delivered)
  if (notice.lost !== '') $.ui.log(notice.lost)
  await writePresenceNow($)
}

/**
 * What the forgotten submits were, in words. One a turn ran at or after reached the session in
 * that turn (the engine merged it into the running turn, or a hook reworded the turn it started:
 * the plugin cannot tell which), so it is delivered, not lost. Only one with no turn after it may not have reached the
 * session. Empty for a kind there is none of.
 */
function pendingNotice(list: readonly { hasTurn: boolean }[]): { delivered: string; lost: string } {
  const delivered = list.filter(one => one.hasTurn).length
  const lost = list.length - delivered
  const many = (n: number) => (n === 1 ? '' : 's')
  return {
    delivered:
      delivered === 0
        ? ''
        : `worldinmotion: ${delivered} message${many(delivered)} delivered into a turn that ran after ${delivered === 1 ? 'it was' : 'they were'} submitted (the running one, or ${delivered === 1 ? 'its' : 'their'} own reworded by a hook)`,
    lost:
      lost === 0
        ? ''
        : `worldinmotion: ${lost} submitted turn${many(lost)} never started, and no turn ran after ${lost === 1 ? 'it' : 'them'}: ${lost === 1 ? 'its' : 'their'} text may not have reached the session; no longer awaited`,
  }
}

/**
 * What starts a turn for items appended after the last request began. Their
 * text is already in the conversation, so it is named, not repeated: a
 * message reaches the session once.
 */
function lateLine(items: readonly WimLate[]): string {
  const one = items.length === 1
  const which = items.map(item => `${item.from} (id ${item.id})`).join(', ')
  return `(worldinmotion: ${one ? 'a message' : `${items.length} messages`} from ${which} arrived as your last turn ended. ${one ? 'It is' : 'They are'} in the conversation above, not repeated here.)`
}

/**
 * Starts a turn for the late items, if any, with `text` after the line that
 * names them. False when the engine dropped the turn.
 */
async function tellLate($: EngineInterface, text: string): Promise<boolean> {
  const pending = await takeLate($)
  if (pending.length === 0) return text === '' || submitTurn($, text)
  // Not told: kept for the next turn's end.
  const keepLate = () => update($, late, list => [...pending, ...list])
  const entered = await submitTurn($, text === '' ? lateLine(pending) : `${lateLine(pending)}\n\n${text}`).catch(async error => {
    await keepLate()
    throw error
  })
  if (!entered) await keepLate()
  return entered
}

/** Keeps the items of a dropped turn for a turn end, one entry an item. */
async function keep($: EngineInterface, items: readonly Omit<WimKept, 'isSending'>[]): Promise<void> {
  const n = items.length
  $.ui.log(`worldinmotion: ${n} message${n === 1 ? '' : 's'} kept for the next turn end`)
  await update($, kept, list => [
    ...list,
    ...items.filter(one => !list.some(other => other.name === one.name)).map(one => ({ ...one, isSending: false })),
  ])
}

/**
 * At a turn end: hands over, as one turn, the kept items the session has not
 * taken by itself since (its `inbox` or `wait` moved the client's cursor past
 * them, and the client sent their receipts). Each is marked as being sent
 * first, so a second turn end at the same time takes none of them. Handed
 * over, they are no longer kept and the next pass moves the cursor past them;
 * dropped again (the interrupted turn's own end comes before the person's next
 * input), they wait for the next turn end.
 */
async function handOverKept($: EngineInterface): Promise<void> {
  const linked = await read($, link)
  const taken = linked === null ? '' : await startCursor($, linked.spool)
  let taking: WimKept[] = []
  await update($, kept, list => {
    const left = list.filter(one => one.name > taken)
    taking = left.filter(one => !one.isSending).sort((a, b) => (a.name < b.name ? -1 : 1))
    return left.map(one => (taking.includes(one) ? { ...one, isSending: true } : one))
  })
  const names = taking.map(one => one.name)
  const settle = async (isEntered: boolean) => {
    if (names.length === 0) return
    if (!isEntered) {
      await update($, kept, list => list.map(one => (names.includes(one.name) ? { ...one, isSending: false } : one)))
      return
    }
    await update($, kept, list => list.filter(one => !names.includes(one.name)))
    await update($, recent, list => [...list, ...taking.map(one => one.item)].slice(-RECENT_MAX))
    await markRead($, taking.map(one => one.id))
  }
  const entered = await tellLate($, taking.map(one => one.text).join('\n\n')).catch(async error => {
    await settle(false)
    throw error
  })
  await settle(entered)
}

/**
 * This session's permission mode, or undefined on an engine that does not say. The client holds a
 * trusted device's tasks for the person unless the mode is one that asks, so not known is the safe side.
 */
async function permissionMode($: EngineInterface): Promise<string | undefined> {
  const { value } = await $.state.get({ plugin: 'engine', key: 'mode' } as const).catch(() => ({ value: undefined }))
  return typeof value === 'string' ? value : undefined
}

/**
 * Tells the client the permission mode: when it changes, and at every turn's start whether or not it
 * did, so a report that failed, or a client that restarted and knows none, is put right by then.
 */
async function tellMode($: EngineInterface): Promise<void> {
  const mode = await permissionMode($)
  if (mode === undefined) return
  const answer = await callInternal($, 'mode', { mode }).catch(() => undefined)
  if (answer === undefined || answer.isError === true) $.ui.log('worldinmotion: could not tell the client the permission mode; tried again when the next turn starts')
}

/** The desktop app starts a new session's servers with its first message, and turn.start links it then. Until then connect() says it is parked. */
const isParked = (message: string): boolean => /\bparked until\b/.test(message)
const NOT_STARTED = 'this session has not started yet. Send a first message, and it links by itself.'

/** Inside a hook dispatch only: an MCP call from a timer raises a permission prompt. */
async function linkHandshake($: EngineInterface): Promise<boolean> {
  let server = await $.mcp.connect(SERVER)
  // After an IDE reload the MCP process can take longer than the first connect allows.
  // This happens before hello, so there is no pending link file for the timer to read.
  if (!server.isConnected && /\bCONNECT_TIMEOUT\b/.test(server.message)) {
    server = await $.mcp.connect(SERVER)
  }
  if (!server.isConnected && isParked(server.message)) {
    await unlinked($, NOT_STARTED)
    return false
  }
  if (!server.isConnected) {
    await unlinked($, `the plugin's client (its MCP server) is not running: ${sentence(server.message)} Node.js 22.18 or newer must be on the PATH; /mcp shows the server.`)
    return false
  }
  const claudeSessionId = await $.session.id()
  const mode = await permissionMode($)
  // A repeat hello carries the token too (callInternalOnce).
  const hello = await callInternalOnce($, 'hello', { claudeSessionId, ...(mode === undefined ? {} : { mode }) })
  const json = hello === undefined ? undefined : toolJson(hello)
  const answered = parseLink(json)
  if (answered !== undefined) return adoptLink($, answered)
  const waiting = parsePending(json)
  if (waiting !== undefined) {
    // The client keeps the handshake and writes the link file once it can open a session.
    await update($, pendingLink, () => ({ file: waiting.file, token: waiting.token }))
    await update($, issuedToken, () => waiting.token)
    await update($, link, () => null)
    await unlinked($, `${sentence(waiting.problem)} This tab tries to link by itself. If it stays unlinked, /wim status shows the reason.`)
    return false
  }
  // The client's own words: not set up, the key file refused, more than one mesh.
  const said = hello === undefined ? '' : toolText(hello).trim()
  await unlinked($, said === '' ? 'the local client did not answer the handshake.' : said)
  return false
}

/** Links the tab to the session the client named, by handshake or by its link file. */
async function adoptLink($: EngineInterface, answered: WimLink): Promise<boolean> {
  const prior = await read($, link)
  await update($, link, () => answered)
  await update($, pendingLink, () => null)
  if (answered.token !== undefined) await update($, issuedToken, () => answered.token!)
  if (prior?.spool !== answered.spool) {
    // A new spool: start from what the client last saw taken, not from our old value.
    const onDisk = await $.fs.read(`${answered.spool}/${CURSOR_FILE}`).catch(() => '')
    const text = typeof onDisk === 'string' ? onDisk.trim() : ''
    await update($, cursor, () => (ITEM_NAME.test(text) ? text : ''))
    await update($, handed, () => [])
    await update($, kept, () => [])
  }
  await update($, problem, () => '')
  await linkedStatus($)
  await writePresenceNow($)
  const before = await sessionFile($, WORK_FILE)
  const isBusy = await read($, busy)
  await board($, now => work.resume(before, isBusy, now))
  return true
}

/** From a timer: links the tab once the client has written the link file it named. Reads a file only. */
async function linkFromFile($: EngineInterface): Promise<void> {
  const waiting = await read($, pendingLink)
  if (waiting === null || (await read($, link)) !== null) return
  const text = await $.fs.read(waiting.file).catch(() => undefined)
  if (typeof text !== 'string') return
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return
  }
  const answered = parseLink(value)
  if (answered !== undefined) {
    await adoptLink($, { ...answered, token: answered.token ?? waiting.token })
    return
  }
  // The client stopped waiting: the problem now stands (more than one mesh, a
  // refused key file). The next prompt tries the handshake again.
  const stands = parseStanding(value)
  if (stands === undefined) return
  await update($, pendingLink, () => null)
  await unlinked($, stands)
}

/**
 * Where delivery starts: after our cursor, or after the client's `spool/cursor`
 * when that is further on (its `inbox` or `wait` tool, or a channel push, took
 * the items up to it), so nothing the session already has comes again.
 */
async function startCursor($: EngineInterface, spool: string): Promise<string> {
  const ours = await read($, cursor)
  const onDisk = await $.fs.read(`${spool}/${CURSOR_FILE}`).catch(() => '')
  const theirs = typeof onDisk === 'string' ? onDisk.trim() : ''
  return ITEM_NAME.test(theirs) && theirs > ours ? theirs : ours
}

/**
 * Claims a spool item for this pass, false when another pass has it (one still
 * running from before a reload) or handed it over already.
 */
async function claim($: EngineInterface, name: string): Promise<boolean> {
  let isOurs = false
  await update($, handed, list => {
    isOurs = !list.includes(name)
    return isOurs ? [...list, name] : list
  })
  return isOurs
}

/** Gives back claims whose items were not handed over, for a later pass to take. */
async function unclaim($: EngineInterface, names: readonly string[]): Promise<void> {
  await update($, handed, list => list.filter(name => !names.includes(name)))
}

/**
 * One poll of the spool: hands every new item over in order, exactly once.
 * Each item is claimed in `handed` before it is handed over, and the claim is
 * given back only when it was not, so neither a failure later in the pass nor
 * a second pass hands an item over again; the cursor then moves past every
 * claimed item but a kept one (its turn was dropped: the session never read it).
 */
async function deliverSpool($: EngineInterface): Promise<void> {
  const linked = await read($, link)
  if (linked === null) return
  const after = await startCursor($, linked.spool)
  const entries = await $.fs.list(linked.spool).catch(() => [])
  const fresh = newNames(entries.filter(entry => entry.kind === 'file').map(entry => entry.name), after)
  if (fresh.length === 0) return
  const pass: Pass = { seen: [], batch: [], relaysWaiting: 0, quietWaiting: 0 }
  const claimed: string[] = []
  const done = new Set<string>()
  try {
    for (const name of fresh) {
      if (!(await claim($, name))) continue
      claimed.push(name)
      const text = await $.fs.read(`${linked.spool}/${name}`).catch(() => undefined)
      // Unreadable now (the client may be replacing it): stop here, keep the order.
      if (typeof text !== 'string') break
      if (await handOne($, name, text, pass)) done.add(name)
    }
    if (pass.relaysWaiting > 0) {
      const n = pass.relaysWaiting
      $.ui.toast(`worldinmotion: ${n} relayed item${n === 1 ? '' : 's'} in the inbox (/wim)`)
    }
    if (pass.quietWaiting > 0) {
      const n = pass.quietWaiting
      $.ui.toast(`worldinmotion: ${n} notice${n === 1 ? '' : 's'} in the inbox, not started as a turn (/wim)`)
    }
    // Only a pass that handed something over: a kept item stays fresh, and a
    // relayed one behind it is claimed and given back each tick, so a timer that
    // told late items on every pass would be dropped each tick while a Stop stands.
    const isHanding = pass.batch.length > 0 || claimed.some(name => done.has(name))
    if (isHanding) {
      if (await sendBatch($, pass.batch)) await markRead($, pass.batch.map(one => one.id))
      else await keep($, pass.batch)
    }
    for (const one of pass.batch) done.add(one.name)
  } finally {
    await unclaim($, claimed.filter(name => !done.has(name)))
    await moveCursor($, linked.spool, fresh, after, pass.seen)
  }
}

/**
 * The items a pass found while idle, as one turn. Idle still (the turn may have
 * ended while the pass appended), the turn is headed by the line that names any
 * item appended too late for the last request. False when the engine dropped it.
 */
async function sendBatch($: EngineInterface, batch: Pass['batch']): Promise<boolean> {
  const text = batch.map(one => one.text).join('\n\n')
  if (!(await read($, busy))) return tellLate($, text)
  return text === '' || submitTurn($, text)
}

/**
 * Whether a spool item may start a turn, as the client's `wim hook` decides (wakeKind): a
 * message, task, result or file, a night watch item, or an idle notice this session armed (`watched`), and nothing
 * the client made quiet. Every other item (a notice in a format from before `watched`, a kind
 * missing or unknown) is quiet: an allow-list, so what the plugin does not know never starts a
 * turn. Trust is the client's: it spools a held sender's released item quiet.
 */
function mayWake(item: SpoolItem): boolean {
  if (item.quiet === true) return false
  return WAKING_KINDS.includes(item.kind) || (item.kind === 'notice' && item.watched !== undefined)
}

/**
 * Hands one claimed spool item over: true once it is, false when it waits in
 * the pass's idle batch (sent as one turn at the end of the pass).
 */
async function handOne($: EngineInterface, name: string, text: string, pass: Pass): Promise<boolean> {
  const item = parseItem(text)
  if (item === undefined) {
    $.ui.log(`worldinmotion: skipped ${name}, not a spool item`)
    return true
  }
  const seen: WimItem = { name, kind: item.kind, from: item.from, line: firstLine(item.rendered), at: item.at }
  pass.seen.push(seen)
  const isQuiet = !mayWake(item)
  if (item.kind === 'notice' && item.held !== undefined) {
    // For the person, not the model: spending a turn on it would only relay it.
    const n = item.held
    $.ui.toast(`worldinmotion: ${n} message${n === 1 ? '' : 's'} held for your approval (/wim)`)
  } else if (item.kind === 'notice' && item.heldBy !== undefined) {
    // A message this session sent waits for the recipient device's person: theirs to approve.
    $.ui.toast(`worldinmotion: ${item.heldBy} is holding your message; it is not delivered now (its person may approve it there, or its loop breaker release it after a cool-down)`)
  } else if (item.kind === 'notice' && item.forPerson) {
    // Something only the person can do (restart this session): a toast, and
    // kept for the status line and /wim status until the session ends.
    const line = noticeLine(item.rendered)
    $.ui.toast(`worldinmotion: ${line}`)
    await update($, alerts, list => [...list, line].slice(-RECENT_MAX))
  } else if ((item.relayed || isQuiet) && (pass.batch.length > 0 || (await read($, kept)).length > 0)) {
    // Behind a kept item, or one of this pass's idle batch (which may be
    // dropped and kept): left in the spool, unclaimed, for a later pass. In the
    // pane now, a dismiss could reach the client before the cursor let it box
    // the item, and be lost (the item would come back).
    return false
  } else if (item.relayed || isQuiet) {
    // Neither starts a turn: a relayed item's text is not its device's own, and
    // a quiet notice is one the client says may not wake this session (its
    // device not trusted, paused or past the breaker's limit; a lapse; a
    // refusal). Added to a running turn, else left in the pane; the client keeps
    // both for `inbox` once the cursor passes them.
    const one: WimRelayed = {
      name,
      id: item.id,
      from: item.from,
      line: isQuiet ? noticeLine(item.rendered) : firstLine(item.rendered),
      at: item.at,
      text: item.rendered,
      isShown: false,
      isDismissed: false,
      ...(isQuiet ? { isQuiet: true as const } : {}),
    }
    if (!(await keepRelayed($, one))) {
      if (one.isQuiet) pass.quietWaiting++
      else pass.relaysWaiting++
    }
  } else if ((await read($, kept)).length > 0) {
    // Behind a kept item: the cursor cannot pass it, so anything handed over
    // now would still be unread to `inbox` and `wait`, and come again. It waits
    // with the kept ones, in order, for the turn end.
    await keep($, [{ name, id: item.id, text: item.rendered, item: seen }])
  } else if (!(await read($, busy))) {
    // Idle: one turn for everything the pass finds (sendBatch).
    pass.batch.push({ name, id: item.id, text: item.rendered, item: seen })
    return false
  } else {
    const appended = await $.session.append({ message: { type: 'user', content: [{ type: 'text', text: item.rendered }] } })
    // Refused as a row: a turn of its own instead. Appended: if the turn's last
    // request had already begun, the turn's end names it (tellLate), once.
    if (appended.deny !== undefined) {
      if (await submitTurn($, item.rendered)) await markRead($, [item.id])
      else await keep($, [{ name, id: item.id, text: item.rendered, item: seen }])
    } else {
      await markRead($, [item.id])
      await update($, late, list => [...list, { name, from: item.from, id: item.id }])
    }
  }
  return true
}

/**
 * Moves the cursor past every fresh item claimed without a gap, never back,
 * and drops the claims it passed. Claims beyond a gap stay, so the next pass
 * skips them. A kept item is a gap: the client sends `delivered` for every
 * item the cursor passes, and the session has not read that one.
 */
async function moveCursor($: EngineInterface, spool: string, fresh: readonly string[], after: string, seen: readonly WimItem[]): Promise<void> {
  const waiting = new Set((await read($, kept)).map(one => one.name))
  const claimed = new Set((await read($, handed)).filter(name => !waiting.has(name)))
  let last = after
  for (const name of fresh) {
    if (!claimed.has(name)) break
    last = name
  }
  // What this pass handed over (its claims stand), for the pane's Recent list.
  const shown = seen.filter(item => claimed.has(item.name))
  if (shown.length > 0) await update($, recent, list => [...list, ...shown].slice(-RECENT_MAX))
  // The file first: when it cannot be written, the claims stand and the next pass tries again. Were
  // they let go, the client would hand the same items out again through its `inbox`.
  if (last > (await read($, cursor))) {
    await $.fs.write(`${spool}/${CURSOR_FILE}`, last)
    await update($, cursor, value => (last > value ? last : value))
  }
  await update($, handed, list => list.filter(name => name > last))
}

/**
 * Relayed items and quiet notices reach the model only inside a turn that is
 * already running: a bot or gateway must not be able to start one, and the
 * client said a quiet notice may not. The rest wait in the pane. True when it
 * was shown to the model.
 */
async function keepRelayed($: EngineInterface, one: WimRelayed): Promise<boolean> {
  let isShown = false
  if (await read($, busy)) {
    const appended = await $.session.append({
      message: { type: 'user', content: [{ type: 'text', text: one.text }] },
    })
    isShown = appended.deny === undefined
  }
  if (isShown) await markRead($, [one.id])
  await update($, relayed, list => [...list, { ...one, isShown }].slice(-RECENT_MAX))
  return isShown
}

/** The person's press hands a relayed item to the session, as their own act. */
async function handOver($: EngineInterface, name: string): Promise<void> {
  const one = (await read($, relayed)).find(item => item.name === name)
  if (one === undefined) return
  await update($, relayed, list => list.map(item => (item.name === name ? { ...item, isShown: true } : item)))
  const settle = async (isTaken: boolean) => {
    if (isTaken) {
      await markRead($, [one.id])
      return dismissInClient($, one)
    }
    // Refused or dropped (a Stop stands): the button comes back for the person to press again.
    await update($, relayed, list => list.map(item => (item.name === name ? { ...item, isShown: false } : item)))
  }
  if (await read($, busy)) {
    const isTaken = await $.session.append({ message: { type: 'user', content: [{ type: 'text', text: one.text }] } }).then(
      row => row.deny === undefined,
      () => false,
    )
    await settle(isTaken)
  } else {
    // Not waited for: the engine answers once the turn has started.
    void submitTurn($, one.text).then(settle, () => settle(false)).catch(() => undefined)
  }
}

/**
 * Tells the client that these items' text is now in front of the model (the engine took the
 * submit, or accepted the appended row): a `<id>.read` mark each, in the directory the client
 * named, which it turns into read receipts (SPEC section 7) and, for a relayed or quiet item, into
 * one `inbox` does not return again. Nothing when it named none (an older client). A mark that
 * cannot be written is logged only: the worst is that such an item comes once more.
 */
async function markRead($: EngineInterface, ids: readonly string[]): Promise<void> {
  const dir = (await read($, link))?.read
  for (const id of ids) {
    const path = markPath(dir, id, 'read')
    if (path === undefined) continue
    await $.fs.write(path, '').catch(() => $.ui.log(`worldinmotion: could not mark ${id} read`))
  }
}

/**
 * Writes the mark file that carries one of the person's decisions to the client, which acts on
 * it at its next pass. Only a press in the pane calls this. False when the client named no
 * directory for it or the write failed.
 */
async function writeMark($: EngineInterface, id: string, verdict: 'approve' | 'refuse' | 'resume' | 'dismiss'): Promise<boolean> {
  const linked = await read($, link)
  const path = markPath(verdict === 'dismiss' ? linked?.dismiss : linked?.held, id, verdict)
  if (path === undefined) return false
  return $.fs.write(path, '').then(
    () => true,
    () => false,
  )
}

/** Tells the client, once, that the person is done with a relayed item. */
async function dismissInClient($: EngineInterface, one: WimRelayed): Promise<void> {
  if (one.id === '' || one.isDismissed) return
  await update($, relayed, list => list.map(item => (item.name === one.name ? { ...item, isDismissed: true } : item)))
  if (!(await writeMark($, one.id, 'dismiss'))) $.ui.log(`worldinmotion: could not mark ${one.id} dismissed`)
}

async function dismissRelayed($: EngineInterface, name: string): Promise<void> {
  const one = (await read($, relayed)).find(item => item.name === name)
  await update($, relayed, list => list.filter(item => item.name !== name))
  if (one !== undefined) await dismissInClient($, one)
}

async function tick($: EngineInterface): Promise<void> {
  if (isTicking) return
  isTicking = true
  try {
    await linkFromFile($)
    await forgetIdlePending($)
    // Idle, with items kept because presence could not be written: tried again
    // first, so they still go before anything newer.
    if (isPresenceStalled && !(await read($, busy))) {
      isPresenceStalled = false
      await handOverKept($)
    }
    await deliverSpool($)
    saidFailure = ''
  } catch (error) {
    const failure = String(error)
    if (failure !== saidFailure) $.ui.log(`worldinmotion: delivery failed: ${failure}`)
    saidFailure = failure
  } finally {
    isTicking = false
  }
}

/**
 * What an open pane keeps current: the board from the client, the counts from disk. Nothing while it
 * is closed. The engine runs the plugin's own call with nobody asked, outside the conversation.
 */
async function paneTick($: EngineInterface): Promise<void> {
  const panes = await $.ui.panes().catch(() => [])
  if (!panes.some(pane => pane.id === PANE && pane.isPlaced)) {
    // Forgotten, so it is never taken for a new one when the pane opens again, whatever the clock says.
    if ((await read($, boardSeen)) !== null) await update($, boardSeen, () => null)
    return
  }
  const linked = await read($, link)
  if (linked === null) return
  void readBoard($).catch(() => undefined)
  const spool = await $.fs.list(linked.spool).catch(() => [])
  const waiting = newNames(spool.map(entry => entry.name), await read($, cursor)).length
  const files = (await $.fs.list(linked.held ?? `${sessionDir(linked.spool)}/held`).catch(() => [])).map(entry => entry.name)
  // Not listed yet. One with a mark is decided: the client takes it at its next pass.
  const more = files.filter(name => name.endsWith('.json')).map(name => name.slice(0, -5)).filter(id => !['approve', 'refuse', 'resume'].some(verdict => files.includes(`${id}.${verdict}`)))
  const now = await read($, panel)
  const heldMore = more.filter(id => !now.held.some(one => one.id === id)).length
  if (now.waiting === waiting && now.heldMore === heldMore) return
  await update($, panel, value => ({ ...value, waiting, heldMore }))
}

const BOARD_LATE = 'the client has not answered yet'

/**
 * Asks the client for the board. What it says replaces what was shown, a failure too: an old board is
 * never left standing as the current one. An answer that does not come in time is given up, and what it
 * still says later is ignored; a client with BOARD_OPEN_MAX of those is asked no more until it ends one.
 */
async function readBoard($: EngineInterface): Promise<void> {
  const now = await $.clock.now()
  const say = (seen: Omit<WimBoardSeen, 'at'>) => update($, boardSeen, () => ({ at: now, ...seen }))
  // Such a Claude Code asks the person about each call of the plugin's own.
  if (await read($, engineWarned)) return void (await say({ why: `it needs Claude Code ${PROMPTLESS_FROM.join('.')} or later` }))
  const token = (await read($, link))?.token
  if (isBoardAsked) return
  if (boardOpen.token !== token) boardOpen = { token, count: 0 }
  const open = boardOpen
  if (open.count >= BOARD_OPEN_MAX) return void (await say({ why: BOARD_LATE }))
  isBoardAsked = true
  open.count++
  let timer: { cancel: () => void } | undefined
  const late = new Promise<never>((_, reject) => {
    timer = $.clock.after(BOARD_WAIT_MS, () => reject(new Error(BOARD_LATE)))
  })
  try {
    const asked = callInternal($, 'board', { columns: paneColumns >= WIDE ? paneColumns - NAME_ROOM - STATE_ROOM - 4 : paneColumns - 4 }).finally(() => open.count--)
    const answer = await Promise.race([asked, late])
    if (answer === undefined) return void (await say({ why: "the plugin's client is not running" }))
    if (answer.isError === true) return void (await say({ why: firstLine(toolText(answer)).replace(/\.$/, '') }))
    const shown = parseBoard(toolJson(answer))
    await say(shown === undefined ? { why: 'the client answered something else' } : { board: shown })
  } catch (error) {
    await say({ why: error instanceof Error ? error.message : String(error) })
  } finally {
    timer?.cancel()
    isBoardAsked = false
  }
}

/** Opens or closes one fold or board row of the pane. */
async function toggle($: EngineInterface, key: string): Promise<void> {
  await update($, unfolded, list => (list.includes(key) ? list.filter(one => one !== key) : [...list, key].slice(-50)))
}

/** A state's color. The words beside it say the state, so a color missing here loses nothing. */
const STATE_COLOR: Readonly<Record<string, 'warning' | 'error' | 'success'>> = { needs_you: 'warning', no_news: 'warning', stopped: 'error', working: 'success' }

/** Peers, held queue and leases, from `_internal`: only inside a hook. */
async function refreshPanel($: EngineInterface, note: string): Promise<void> {
  const server = await $.mcp.connect(SERVER)
  if (!server.isConnected) {
    await update($, panel, value => ({ ...value, note: isParked(server.message) ? '' : `The plugin's client (its MCP server) is not running: ${sentence(server.message)}` }))
    return
  }
  // forPane: card fields of untrusted devices are for the person's eyes only.
  const [peers, held, leases] = await Promise.all([
    internalJson($, 'peers', { forPane: true }),
    internalJson($, 'held', {}),
    internalJson($, 'leases', {}),
  ])
  await update($, panel, value => ({
    ...value,
    peers: parsePeers(peers),
    held: parseHeld(held),
    paused: parsePaused(held),
    leases: parseLeases(leases),
    heldMore: 0,
    note,
  }))
}

/**
 * Passes one press on to the client, for the ids it covers; returns those taken. A held assignment
 * (a task for a session that does not ask before it acts) takes no mark file, which any program
 * here could write: the client asks the person itself, in a form of Claude Code's, and approves on
 * their yes. Everything else is a mark. Only a press calls this.
 */
async function decideInClient($: EngineInterface, ids: readonly string[], op: 'approve' | 'resume' | 'refuse'): Promise<string[]> {
  const listed = (await read($, panel)).held
  const asked = op === 'approve' ? ids.filter(id => listed.some(one => one.id === id && one.isAssignment)) : []
  const done: string[] = []
  for (const id of ids) if (!asked.includes(id) && (await writeMark($, id, op))) done.push(id)
  if (asked.length === 0) return done
  const approved = parseConfirmed(await internalJson($, 'confirm', { ids: asked }))
  return [...done, ...asked.filter(id => approved.includes(id))]
}

/**
 * The person's Approve, Approve and resume (the item's device: the breaker's pause lifts and
 * everything it held from there is released) or Refuse: a mark file the client acts on at its
 * next pass. Only a press in the pane calls this.
 */
async function decide($: EngineInterface, op: 'approve' | 'resume' | 'refuse', id: string): Promise<void> {
  const verb = op === 'approve' ? 'approved' : op === 'resume' ? 'approved and its device resumed' : 'refused'
  if ((await read($, link))?.isSigned === true) {
    await update($, panel, value => ({ ...value, note: signedNote(id) }))
    return
  }
  const waits = op === 'approve' && (await read($, panel)).held.some(one => one.id === id && one.isAssignment)
  if ((await decideInClient($, [id], op)).length === 0) {
    await update($, panel, value => ({ ...value, note: waits ? `Message ${id} stays held: it is approved only by your yes in the form the client shows.` : `Could not mark ${id} ${verb}.` }))
    return
  }
  // The client takes the mark within a second; until then `_held` still lists the item.
  await update($, panel, value => ({
    ...value,
    held: value.held.filter(one => one.id !== id),
    note: `Message ${id} marked ${verb}. Press Refresh to see the queue as the client has it.`,
  }))
}

/**
 * The person's Approve all or Refuse all on a set the pane shows whole: one mark per id shown, so
 * an item that arrives after the pane drew the set is not in it and stays held. Approve all never
 * covers a notice that pins its rule's ids (the caller leaves it out). Only a press calls this.
 */
async function decideSet($: EngineInterface, op: 'approve' | 'refuse', ids: readonly string[]): Promise<void> {
  if ((await read($, link))?.isSigned === true) {
    await update($, panel, value => ({ ...value, note: signedNote(ids[0] ?? '<id>') }))
    return
  }
  const listed = (await read($, panel)).held
  const done = await decideInClient($, ids, op)
  const failed = ids.filter(id => !done.includes(id))
  const waits = op === 'approve' && listed.some(one => one.isAssignment && failed.includes(one.id))
  const verb = op === 'approve' ? 'approved' : 'refused'
  await update($, panel, value => ({
    ...value,
    held: value.held.filter(one => !done.includes(one.id)),
    note:
      failed.length === 0
        ? `${done.length} marked ${verb}. Anything held after the pane drew them stays held. Press Refresh to see the queue as the client has it.`
        : `Could not mark ${failed.join(' ')} ${verb}; ${done.length} marked.${waits ? ' A task this session would act on unasked is approved only by your yes in the form the client shows.' : ''}`,
  }))
}

/**
 * The mesh peers for ListAgents: structured from the `peers` op (so cwd and branch
 * pass through), else the public `peers` text, one address-led line each.
 */
async function peerRows($: EngineInterface): Promise<{ lines: string[]; rows: WimPeerRow[] } | undefined> {
  const structured = await callInternal($, 'peers', {}).catch(() => undefined)
  const json = structured === undefined ? undefined : toolJson(structured)
  if (json !== undefined) {
    const peers = parsePeers(json)
    return {
      lines: peers.map(peerLine),
      rows: peers.map(peer => ({
        name: peer.address,
        type: peer.kind === '' ? 'worldinmotion' : peer.kind,
        ...(peer.status === '' ? {} : { status: peer.status }),
        ...(peer.cwd === undefined ? {} : { cwd: peer.cwd }),
        ...(peer.branch === undefined ? {} : { branch: peer.branch }),
      })),
    }
  }
  const text = await callTool($, 'peers', {}).catch(() => undefined)
  if (text === undefined || text.isError) return undefined
  const lines = toolText(text).split(/\r?\n/).map(line => line.trim()).filter(line => line !== '')
  return { lines, rows: lines.map(line => ({ name: line.split(/\s+/, 1)[0] ?? line, type: 'worldinmotion' })) }
}

/** A room, or exactly one name@device: the only recipients the bridge considers. */
function isMeshShaped(to: string): boolean {
  return to.startsWith('#') || /^[^@\s]+@[^@\s]+$/.test(to)
}

/**
 * Sends `text` to `to` over the mesh, or answers undefined when `to` is not a
 * mesh route (the engine's own delivery then takes it). The person confirms
 * every send another plugin makes, and any send whose route is not `deliver`
 * (for a room: unless every device in the roster is).
 */
async function bridgeSend(
  $: EngineInterface,
  to: string,
  text: string,
  notifyWhenIdle: true | undefined,
  byPlugin: string | undefined,
): Promise<SendOutcome | undefined> {
  const route = await meshRoute($, to)
  if (route === undefined) return undefined
  if (byPlugin !== undefined || route.policy !== 'deliver') {
    if (!(await confirmSend($, to, sendReason(to, route.policy, byPlugin), text))) {
      return { isSent: false, text: `worldinmotion: the person did not confirm the send to ${to}.` }
    }
  }
  const args = { to, text, ...(notifyWhenIdle ? { notify_when_idle: true } : {}) }
  const answer = await callTool($, 'send', args)
  if (answer === undefined) return { isSent: false, text: `worldinmotion: the plugin's client is not connected. ${(await read($, problem)) || 'See /wim status.'}` }
  if (answer.isError) return { isSent: false, text: `worldinmotion refused the send: ${toolText(answer)}` }
  const sent = toolJson(answer)
  const statuses = parseSent(sent)
  if (statuses === undefined || statuses.length === 0) {
    return { isSent: false, text: 'worldinmotion: the client answered no recipient status.' }
  }
  const named = statuses.map(one => `${one.to}: ${one.status}`).join(', ')
  const isSent = statuses.every(one => one.status === 'routed' || one.status === 'queued')
  // The send stands either way; the model hears that it will not be told when the recipient finishes.
  const watchNote = parseWatchNote(sent)
  const watch = watchNote === undefined ? '' : ` worldinmotion: ${sentence(watchNote)}`
  return isSent
    ? { isSent: true, text: `Sent through worldinmotion (${named}). ${SENT_MEANING}${watch}` }
    : { isSent: false, text: `worldinmotion: not sent (${named}).${watch}` }
}

/**
 * SendMessage with `notify_when_idle` and no message: arms the watch only, as the client's `send`
 * does with no text, so no empty message goes out. Undefined when `to` is not a mesh route.
 * Nothing is sent to `to`, so nothing asks the person, whoever calls: no text leaves the device,
 * and whether the notice may start a turn is the client's to decide when it comes (`quiet`). Another
 * plugin gains nothing it lacks: it can submit a prompt of its own.
 */
async function bridgeArm($: EngineInterface, to: string): Promise<SendOutcome | undefined> {
  if ((await meshRoute($, to)) === undefined) return undefined
  const answer = await callTool($, 'send', { to, notify_when_idle: true })
  if (answer === undefined) return { isSent: false, text: `worldinmotion: the plugin's client is not connected. ${(await read($, problem)) || 'See /wim status.'}` }
  if (answer.isError) return { isSent: false, text: `worldinmotion refused the watch: ${toolText(answer)}` }
  const said = toolJson(answer)
  const armed = (parseWatching(said) ?? []).find(one => one.to === to)
  const watchNote = parseWatchNote(said)
  const note = watchNote === undefined ? '' : ` worldinmotion: ${sentence(watchNote)}`
  if (armed === undefined) return { isSent: false, text: `worldinmotion: no idle notice armed for ${to}; nothing was sent.${note}` }
  const until = armed.until === '' ? '' : ` If none comes by ${armed.until}, the watch lapses and this session is told.`
  return { isSent: true, text: `worldinmotion will tell this session when ${to} finishes. No message was sent.${until}${note}` }
}

/** Records every local agent name and address seen, so none is ever bridged. */
async function noteTeammates($: EngineInterface): Promise<string[]> {
  const agents = await $.agent.list().catch(() => [])
  const names = agents.flatMap(agent => [agent.name, agent.teammateId].filter((n): n is string => n !== undefined))
  const known = await read($, teammates)
  if (names.every(name => known.includes(name))) return known
  return update($, teammates, list => [...new Set([...list, ...names])])
}

/**
 * The mesh route for a SendMessage recipient, or undefined to leave it to the
 * engine: a room, or name@device where device is in the current roster and
 * the whole address was never a local teammate's this session.
 */
async function meshRoute($: EngineInterface, to: string): Promise<Route | undefined> {
  if (!isMeshShaped(to)) return undefined
  if (!to.startsWith('#') && (await noteTeammates($)).includes(to)) return undefined
  const answer = await callInternal($, 'route', { to }).catch(() => undefined)
  const route = answer === undefined ? undefined : parseRoute(toolJson(answer))
  if (route === undefined || !route.mesh) return undefined
  return { policy: route.policy }
}

/** Asks the person before sending to a device they have not marked as their own. */
function sendReason(to: string, policy: Route['policy'], byPlugin: string | undefined): string {
  if (byPlugin !== undefined) return `the plugin ${byPlugin} is sending it`
  if (to.startsWith('#')) return 'not every device in this room is one you trust'
  return `that device's policy here is ${policy ?? 'unknown'}, not one you trust`
}

/** Asks the person, showing what would go: all of it when short, else its outline. */
async function confirmSend($: EngineInterface, to: string, reason: string, text: string): Promise<boolean> {
  const question = `${describeMessage(to, text)}\n\nSend it (${reason})?`
  const answer = await $.ui.ask(question, { options: ['Send', 'Do not send'], header: 'wim send' }).catch(() => '')
  return answer === 'Send'
}

function age(at: number, now: number): string {
  const s = Math.max(0, Math.round((now - at) / 1000))
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.round(s / 60)}m`
  return `${Math.round(s / 3600)}h`
}

/**
 * /wim test: the client's self-test (`wim test`), run through the same pinned client as the MCP
 * server: throwaway devices and, unless the person typed `--relay`, a relay on loopback, all
 * removed at the end.
 */
async function selfTest($: EngineInterface, words: string[]): Promise<string> {
  const flags = testArgs(words)
  if (flags === undefined) return 'Usage: /wim test [--full] [--relay <url>]'
  try {
    const ran = await $.process.run([...CLIENT, 'test', '--json', '--budget', String(TEST_BUDGET_SECONDS), ...flags], { timeoutMs: TEST_TIMEOUT_MS })
    return testReport(ran.stdout, ran.stderr)
  } catch (error) {
    return `The self-test did not finish: ${error instanceof Error ? error.message : String(error)}`
  }
}

/** /wim status: what the client says about this tab, or why there is no client to ask. */
async function statusText($: EngineInterface): Promise<string> {
  const server = await $.mcp.connect(SERVER)
  if (!server.isConnected && isParked(server.message)) return `T${NOT_STARTED.slice(1)}`
  if (!server.isConnected) return `The plugin's client (its MCP server) is not running: ${sentence(server.message)}`
  if ((await read($, link)) === null) await linkHandshake($)
  const linked = await read($, link)
  // Answered without the token too, so a tab that cannot link still learns why.
  const answer = await callInternal($, 'status', {}).catch(() => undefined)
  const said = answer === undefined ? undefined : toolJson(answer)
  const lines = said === undefined ? [`The client did not answer: ${answer === undefined ? 'no reply' : toolText(answer)}`] : statusLines(said)
  const notices = await read($, alerts)
  return [
    `This tab is ${linked === null ? 'not linked' : `linked as ${linked.address}`}.`,
    ...lines.map(line => `  ${line}`),
    ...notices.map(line => `  notice: ${line}`),
  ].join('\n')
}

/** /wim name <name>: renames this tab's session, then links again for its new address. */
async function renameTab($: EngineInterface, name: string): Promise<string> {
  if (name === '') return 'Usage: /wim name <name> (1 to 32 of a-z, 0-9 and -).'
  if ((await read($, link)) === null) return `This tab is not linked, so it has no name to change. ${(await read($, problem)) || 'See /wim status.'}`
  const answer = await callTool($, 'rename', { name })
  if (answer === undefined) return "The plugin's client is not connected."
  if (answer.isError) return toolText(answer)
  await linkHandshake($)
  return toolText(answer)
}

/** Why a subagent's `wait`, or `inbox` without `peek`, is refused (#282). */
function subagentTakes(name: 'wait' | 'inbox'): string {
  return `worldinmotion: ${name} is refused in a subagent or teammate. This tab's subagents and teammates share its address, so an item ${name === 'wait' ? 'it' : 'a marking inbox'} took would never reach the main conversation, which gets each item delivered. Use inbox with peek: true to look without marking anything, history to read past items, or ask to send a task and wait for its result.`
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await $.command.register({
      name: 'wim',
      description: 'worldinmotion: the pane; /wim status for this tab; /wim name <name> to rename it; /wim test for the self-test',
    })
    // A reload keeps the atoms; the line is set afresh.
    await update($, statusShown, () => '')
    // A turn end's submit that was under way when the module reloaded: counted
    // as handed over, as a claim from before a reload is, so it never goes twice.
    await update($, kept, list => list.filter(one => !one.isSending))
    await warnOldEngine($).catch(() => undefined)
    await linkHandshake($).catch(error =>
      unlinked($, `could not reach the plugin's client (${String(error)}).`),
    )
    // Started linked or not: delivery reads nothing until a link exists. The
    // timers read files only (the link file a waiting client writes, the
    // spool, the held count): an MCP call from a timer would prompt the person.
    $.clock.every(POLL_MS, () => void tick($))
    $.clock.every(STATUS_MS, () => void linkedStatus($).catch(() => undefined))
    // The last sign of life of a burst, which came too soon after the one before to be written then.
    $.clock.every(STATUS_MS, () => void board($, () => false).catch(() => undefined))
    $.clock.every(PANE_MS, () => void paneTick($).catch(() => undefined))
    return started
  })

  // The person switched the permission mode (shift+tab, /permissions): the client
  // is told at once, over its own pipe and never through a file.
  on('state.set', { plugin: 'engine', key: 'mode' }, async ($, e, next) => {
    const done = await next(e)
    await tellMode($)
    return done
  })

  // The engine raises this around the hooks of each permission prompt, ours in hooks.json among them.
  on('classic.PermissionRequest', async ($, e, next) => {
    if (next.origin.plugin !== 'engine') return next(e)
    const call = { tool: e.tool_name, input: JSON.stringify(e.tool_input), cwd: e.cwd }
    prompts.add(call)
    await board($, now => work.promptOpened(promptKey(call.tool, call.input), call.tool, now)).catch(() => undefined)
    try {
      return await next(e)
    } finally {
      prompts.delete(call)
    }
  }).catch(($, e, next) => next(e))

  // Refuses the model the internal tools. `_internal` is the plugin's alone: the
  // model gets no op of it, read-only or not, since every op it needs has a
  // public tool. The mod's own calls ($.mcp.call) are left to the engine, which
  // runs them without a prompt (the plugin's call is the grant), so this hook
  // never allows anything for them. The model's calls to the public tools take
  // the normal permission flow.
  on('tool.check', async ($, e, next) => {
    // The normal permission flow. A call the person is asked about is kept until it is decided (tellDecided).
    const check = async () => {
      const answer = await next(e)
      if (answer.decision === 'ask' && e.tool_use_id !== undefined) asked.set(e.tool_use_id, { tool: e.tool, input: JSON.stringify(e.input) })
      return answer
    }
    if (!e.tool.startsWith(TOOL_PREFIX)) return check()
    // A PermissionRequest hook's call (hooks.json), for a call the person is being asked about now.
    // It decides nothing by itself: the client answers it with the person's signed decision.
    if (isPermitHook(e, next.origin.plugin, prompts)) return next(e)
    const name = e.tool.slice(TOOL_PREFIX.length)
    const byPlugin = (e.tool_use_id ?? '').startsWith(PLUGIN_CALL)
    // Another plugin's call carries the prefix too: only ours passes the internal tools' refusal.
    const isOurs = next.origin.plugin === $.plugin.name || next.origin.plugin === 'engine'
    if (byPlugin && isOurs) return next(e)
    if (name.startsWith('_')) {
      return { decision: 'deny', reason: `worldinmotion: ${name} is internal to the plugin. Do not call it.` }
    }
    // Public tools only from here on, the read-only ones included.
    return check()
  }).catch(($, e, next) =>
    e.tool.startsWith(`${TOOL_PREFIX}_`) && !isPermitHook(e, next.origin.plugin, prompts) ? { decision: 'deny' } : next(e),
  )

  // The call runs, so it was decided: here, or at the other device (then nothing is open any more).
  // Read from how its row is drawn: the event for it, `tool.run`, came with Claude Code 2.1.326, and
  // a mod that names an event its Claude Code lacks is not loaded at all. Where no row is drawn (a
  // subagent's call), the request ends with the call, below.
  on('ui.render', { component: 'ToolUse' }, ($, e, next) => {
    if (e.props.isRunning) void tellDecided($, e.props.tool_use_id)
    return next(e)
  }).catch(($, e, next) => next(e))
  on('ui.render', { component: 'ToolGroup' }, ($, e, next) => {
    for (const call of e.props.calls) if (call.isRunning) void tellDecided($, call.tool_use_id)
    return next(e)
  }).catch(($, e, next) => next(e))

  // A subagent or a teammate reaches the client through this tab's server, under this tab's
  // address, so what its `wait` or marking `inbox` took was read for good, and the main
  // conversation, which the plugin delivers each item to, never got it (#282). Only the main
  // loop takes items; a subagent may look without taking, and its own `ask` still waits for
  // the result of the task it sent.
  on('tool.call', async ($, e, next) => {
    if (!e.tool.startsWith(TOOL_PREFIX)) {
      const id = (e as { tool_use_id?: string }).tool_use_id
      const key = id ?? ''
      // A question or a plan is put to the person by the call itself.
      const isQuestion = e.agentId === undefined && Object.hasOwn(ASKING, e.tool)
      await board($, now => (isQuestion ? work.promptOpened(key, e.tool, now) : work.callStarted(key, e.tool, now, e.agentId === undefined))).catch(() => undefined)
      try {
        const ran = await next(e)
        const line = e.agentId === undefined && ran.deny === undefined ? await lineReminder($).catch(() => undefined) : undefined
        return line === undefined ? ran : ({ ...ran, context: [...(ran.context ?? []), line] } as typeof ran)
      } finally {
        // Over, and perhaps without having run: refused here, or stopped (tellDecided).
        void tellDecided($, id)
        await board($, now => (isQuestion ? work.promptClosed(key, now) : work.callEnded(key, now, e.agentId === undefined))).catch(() => undefined)
      }
    }
    const name = e.tool.slice(TOOL_PREFIX.length)
    const peek = (e as { peek?: unknown }).peek === true
    if (e.agentId !== undefined && (name === 'wait' || (name === 'inbox' && !peek))) return { deny: subagentTakes(name) }
    try {
      return await next(e)
    } finally {
      // As above: the person may have been asked about this one too, and may have said no.
      void tellDecided($, (e as { tool_use_id?: string }).tool_use_id)
    }
  }).catch(($, e, next) => next(e))

  // A mod cannot remove a tool from the model's list, so the internal ones
  // cost as little as they can there: behind ToolSearch, a few words each.
  on('tool.describe', ($, e, next) =>
    e.tool.startsWith(`${TOOL_PREFIX}_`) ? { description: INTERNAL_DESCRIPTION, isDeferred: true } : next(e),
  )

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      // Inside a dispatch, so allowed: a tab that is not linked tries again,
      // waiting on a link file or not. Its client may have restarted since,
      // and a new one never writes the file the old one named.
      if ((await read($, link)) === null) {
        await linkHandshake($).catch(error => unlinked($, `could not reach the plugin's client (${String(error)}).`))
      } else {
        await tellMode($)
      }
      const isMesh = await takeSubmit($, e.text)
      await update($, busy, () => true)
      await update($, meshTurn, () => isMesh)
      // The turn runs either way: a presence it could not write is tried once
      // more, then logged, as the client reads a stale one (idle) from then on.
      if (!(await writePresence($, isMesh ? 'busy-mesh' : 'busy')) && !(await writePresence($, isMesh ? 'busy-mesh' : 'busy'))) {
        $.ui.log(`worldinmotion: could not mark this session ${isMesh ? 'busy-mesh' : 'busy'} (its presence file) for the turn now starting`)
      }
      await noteTeammates($)
      const isPerson = isPersonNext && !isMesh
      isPersonNext = false
      await board($, now => work.turnStarted(isPerson, now)).catch(() => undefined)
    }
    return next(e)
  })

  // Each main-loop request carries every row appended before it, so the late
  // list restarts at each request's start.
  on('turn.step', async function* ($, e, next) {
    if (e.agentId === undefined) await update($, late, () => [])
    await board($, now => (e.agentId === undefined ? work.stepped(now) : work.beat(now, false))).catch(() => undefined)
    return yield* next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if (e.agentId !== undefined) return next(e)
    await update($, busy, () => false)
    await update($, meshTurn, () => false)
    const endedAt = await $.clock.now()
    await update($, idleSince, () => endedAt)
    // Idle, unless a submit is pending: its turn starts next, so presence stays busy-mesh.
    await writePresenceNow($)
    await board($, now => work.turnEnded(e.reason, now)).catch(() => undefined)
    // Not awaited: the submitted turn starts only after this one has ended.
    // Kept items go with the late line, as the mods API docs say to retry a dropped submit.
    void handOverKept($).catch(error => $.ui.log(`worldinmotion: ${String(error)}`))
    return next(e)
  })

  // Whose prompt the next turn is: a scheduled wake or a background job's report is not the person's.
  on('prompt.submit', ($, e, next) => {
    if (PERSON_ORIGINS.includes(e.origin.kind)) isPersonNext = true
    return next(e)
  }).catch(($, e, next) => next(e))

  // What is still due after a turn, and that a limit ended one: `turn.complete` says neither. The main
  // loop's alone: a subagent's end is SubagentStop. Only the board reads them.
  on('classic.Stop', async ($, e, next) => {
    await board($, now => work.stopSaid(dueOf(e), now))
    return next(e)
  }).catch(($, e, next) => next(e))
  on('classic.StopFailure', async ($, e, next) => {
    await board($, now => work.failed(e.error, now))
    return next(e)
  }).catch(($, e, next) => next(e))

  // The model's SendMessage: the tool refuses name@device before any
  // session.send hook runs, so the bridge takes the call here.
  on('tool.call', { tool: 'SendMessage' }, async ($, e, next) => {
    const to = typeof e.to === 'string' ? e.to : undefined
    if (to === undefined) return next(e)
    const notifyWhenIdle = e.notify_when_idle === true ? true : undefined
    // Another plugin's call of the tool is confirmed like its $.session.send.
    const origin = next.origin.plugin
    const byPlugin = origin === 'engine' || origin === $.plugin.name ? undefined : origin
    const message = typeof e.message === 'string' ? e.message : ''
    // Arm only: an empty or missing message with notify_when_idle sends nothing.
    const outcome = notifyWhenIdle && message.trim() === '' ? await bridgeArm($, to) : await bridgeSend($, to, message, notifyWhenIdle, byPlugin)
    if (outcome === undefined) return next(e)
    if (outcome.isSent) return { result: { success: true, message: outcome.text }, text: outcome.text }
    return { isError: true, result: { success: false, error: outcome.text }, text: outcome.text }
  }).catch(($, e, next) =>
    next.called || typeof e.to !== 'string' || !isMeshShaped(e.to)
      ? next(e)
      : { isError: true, result: { success: false, error: FAILED }, text: FAILED },
  )

  // Other plugins' $.session.send: the same routing.
  on('session.send', async ($, e, next) => {
    const byPlugin = e.origin.kind === 'plugin' ? e.origin.name : undefined
    const outcome = await bridgeSend($, e.to, e.text, undefined, byPlugin)
    if (outcome === undefined) return next(e)
    return outcome.isSent ? { isDelivered: true } : { isDelivered: false, reason: outcome.text }
  }).catch(($, e, next) =>
    next.called || !isMeshShaped(e.to) ? next(e) : { isDelivered: false, reason: FAILED },
  )

  // The model's rename: the address changes, and with `take` the client swaps its session for
  // the one it took over, with its own spool. The tab links again, as /wim name does.
  on('tool.call', { tool: `${TOOL_PREFIX}rename` }, async ($, e, next) => {
    const ran = await next(e)
    // The mod's own call (/wim name) links again by itself.
    if (e.tool_use_id.startsWith(PLUGIN_CALL) || ran.deny !== undefined || ran.isError === true) return ran
    await linkHandshake($).catch(error => unlinked($, `could not reach the plugin's client (${String(error)}).`))
    return ran
  })

  on('tool.call', { tool: 'ListAgents' }, async ($, e, next) => {
    const ran = await next(e)
    // The mod's own calls raise this hook too; leave them as they are.
    if (e.tool_use_id.startsWith(PLUGIN_CALL)) return ran
    if (ran.deny !== undefined || ran.isError === true) return ran
    const found = await peerRows($)
    if (found === undefined || found.lines.length === 0) return ran
    const listed = ran.result
    return {
      result: {
        ...listed,
        listing: `${listed.listing}\n\n${PEERS_HEADING}\n${found.lines.join('\n')}`,
        sections: [
          ...(listed.sections ?? []),
          { kind: 'worldinmotion', total: found.rows.length, rows: found.rows },
        ],
      },
      ...(ran.context === undefined ? {} : { context: ran.context }),
    }
  }).catch(($, e, next) => next(e))

  on('command.run', { command: 'wim' }, async ($, e) => {
    const [sub = '', ...rest] = e.args.trim().split(/\s+/)
    if (sub === 'status') return { text: await statusText($) }
    if (sub === 'name') return { text: await renameTab($, rest.join(' ')) }
    if (sub === 'test') return { text: await selfTest($, rest.filter(word => word !== '')) }
    if (sub !== '') return { text: WIM_USAGE }
    await refreshPanel($, '')
    const opened = await $.ui.open({ id: PANE, title: 'worldinmotion' })
    void readBoard($).catch(() => undefined)
    return { text: opened.isPlaced ? 'worldinmotion pane opened.' : `worldinmotion pane waits: ${opened.reason}` }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Button, Text } = $.ui.resolve(e)
    const linked = await read($, link)
    const why = await read($, problem)
    const shown = await read($, panel)
    const items = await read($, recent)
    const boxed = await read($, relayed)
    const relays = boxed.filter(one => !one.isQuiet)
    const quiet = boxed.filter(one => one.isQuiet)
    const now = await $.clock.now()
    const boxRow = (one: WimRelayed) => (
      <Box flexDirection="column">
        <Text>{`${one.from}  ${age(one.at, now)}: ${one.line}${one.isShown ? '  (shown)' : ''}`}</Text>
        <Box flexDirection="row">
          {!one.isShown && (
            <Button key={`deliver:${one.name}`} label="Give to Claude" onPress={() => handOver($, one.name)} />
          )}
          <Button key={`dismiss:${one.name}`} label="Dismiss" onPress={() => dismissRelayed($, one.name)} />
        </Box>
      </Box>
    )

    const seen = await read($, boardSeen)
    const open = await read($, unfolded)
    const isWide = e.props.bodyColumns >= WIDE
    paneColumns = e.props.bodyColumns
    const board = linked !== null && seen !== null && now >= seen.at && now - seen.at <= BOARD_OLD_MS ? seen.board : undefined
    const needs = board?.rows.filter(row => row.needsPerson) ?? []
    const offline = board?.rows.filter(row => row.state === 'offline') ?? []
    const others = board?.rows.filter(row => !row.needsPerson && row.state !== 'offline') ?? []
    const unlisted = shown.peers.filter(peer => !board?.rows.some(row => row.address === peer.address))

    /** One session: its name, which opens its details, its state in words, and what it does. */
    const boardRow = (row: WimBoardRow) => {
      const says = <Text color={STATE_COLOR[row.state]} bold={row.needsPerson} wrap="end">{row.says}</Text>
      const words = row.words !== '' && <Text dimColor wrap="end">{row.words}</Text>
      const name = (
        <Box width={isWide ? NAME_ROOM : undefined} flexShrink={0}>
          <Text color="warning" bold>{row.needsPerson ? '! ' : '  '}</Text>
          <Button key={`row:${row.address}`} plain label={shorten(row.address, isWide ? NAME_ROOM - 2 : Math.max(12, paneColumns - row.says.length - 5))} onPress={() => toggle($, `row:${row.address}`)} />
        </Box>
      )
      const more = [`program ${row.kind}`, ...(row.folder === undefined ? [] : [`folder ${row.folder}`]), ...(row.branch === undefined ? [] : [`branch ${row.branch}`])].join(', ')
      return (
        <Box flexDirection="column">
          {isWide ? (
            <Box gap={2}>
              {name}
              <Box width={STATE_ROOM} flexShrink={0}>{says}</Box>
              {words}
            </Box>
          ) : (
            <Box gap={2}>
              {name}
              {says}
            </Box>
          )}
          {!isWide && words !== false && <Box paddingLeft={4}>{words}</Box>}
          {open.includes(`row:${row.address}`) && <Box paddingLeft={4}><Text dimColor>{more}</Text></Box>}
        </Box>
      )
    }
    /** One line with a number, which a press opens. */
    const fold = (key: string, label: string, inside: () => unknown) => (
      <Box flexDirection="column">
        <Button key={`fold:${key}`} plain dimColor label={`${open.includes(key) ? '▾' : '▸'} ${label}`} onPress={() => toggle($, key)} />
        {open.includes(key) && <Box flexDirection="column" paddingLeft={2}>{inside() as never}</Box>}
      </Box>
    )
    const top = (
      <Box flexDirection="column">
        {linked === null && <Text bold>Not linked</Text>}
        {linked === null && <Text dimColor>{why === '' ? 'Linking to the local client...' : why}</Text>}
        {linked !== null && board === undefined && (
          <Text color={seen?.why === undefined ? undefined : 'warning'}>{seen?.why === undefined ? 'Reading the board...' : `The board cannot be read: ${seen.why}.`}</Text>
        )}
        {board !== undefined && <Text bold color={needs.length > 0 ? 'warning' : undefined}>{board.rows.length === 0 ? 'No agent session.' : needs.length > 0 ? board.need : 'No session needs you'}</Text>}
        {needs.map(boardRow)}
      </Box>
    )
    const scope = board !== undefined && board.scope !== '' && <Text color="warning">{board.scope}</Text>
    // The small form of a minimized pane, where a press may not arrive. The oldest Claude Code knows no such seat.
    if ((e.props.placement as string) === 'widget') return <Box flexDirection="column">{top}{scope}</Box>
    const several = (board?.devices.length ?? 0) > 1

    return (
      <Box flexDirection="column" gap={1}>
        {top}
        {shown.note !== '' && <Text dimColor>{shown.note}</Text>}

        {(shown.held.length > 0 || shown.heldMore > 0 || shown.paused.length > 0) && (
          <Box flexDirection="column">
            <Text bold>{`Held for your approval (${shown.held.length + shown.heldMore})`}</Text>
            {shown.heldMore > 0 && (
              <Text color="warning">{`${shown.heldMore} more ${shown.heldMore === 1 ? 'waits: press Refresh to list it' : 'wait: press Refresh to list them'}.`}</Text>
            )}
            {shown.paused.map(one => (
              <Text>{`Paused by the loop breaker: ${one.from} (${one.why}), ${one.ends}`}</Text>
            ))}
            {heldSets(shown.held).map(set => {
              const approvable = set.items.filter(one => one.pins === undefined).map(one => one.id)
              return (
                <Box flexDirection="column">
                  <Text bold>{`From ${set.title}: ${setCount(set)}, ${set.first === set.last ? `${age(set.first, now)} ago` : `${age(set.first, now)} to ${age(set.last, now)} ago`}. Read them together: they are decided as one.`}</Text>
                  {set.items.map((one, i) => (
                    <Box flexDirection="column">
                      <Text>{`${i + 1} of ${set.items.length}  ${one.from}  ${one.kind}  ${age(one.at, now)} ago: ${one.preview}`}</Text>
                      {one.isAssignment && <Text dimColor>A task from a device you trust. This session does not ask you before it acts, so it waits for you here.</Text>}
                      {one.ci !== undefined && <Text dimColor>{`CI: ${one.ci}`}</Text>}
                      {one.pins !== undefined && <Text dimColor>{`Approve on its own, in a terminal: it pins ${one.pins} (wim held approve ${one.id})`}</Text>}
                      <Box flexDirection="row">
                        {one.pins === undefined && (
                          <Button key={`approve:${one.id}`} label="Approve only this one" onPress={() => decide($, 'approve', one.id)} />
                        )}
                        {one.isBreaker && (
                          <Button key={`resume:${one.id}`} label="Approve this one and resume this device" onPress={() => decide($, 'resume', one.id)} />
                        )}
                        <Button key={`refuse:${one.id}`} label="Refuse only this one" onPress={() => decide($, 'refuse', one.id)} />
                      </Box>
                    </Box>
                  ))}
                  {set.items.some(one => one.isBreaker) && (
                    <Text dimColor>The loop breaker's pause stays on after Approve all; Approve this one and resume this device, or wim held resume, lifts it.</Text>
                  )}
                  <Box flexDirection="row">
                    {approvable.length > 0 && (
                      <Button key={`approveSet:${set.key}`} label={`Approve all ${approvable.length}`} onPress={() => decideSet($, 'approve', approvable)} />
                    )}
                    <Button key={`refuseSet:${set.key}`} label={`Refuse all ${set.items.length}`} onPress={() => decideSet($, 'refuse', set.items.map(one => one.id))} />
                  </Box>
                </Box>
              )
            })}
          </Box>
        )}

        {several
          ? board!.devices.map(one => {
              const rows = others.filter(row => row.device === one.device)
              return rows.length > 0 && (
                <Box flexDirection="column">
                  <Text bold>{`${one.device}  ${one.busy}`}</Text>
                  {rows.map(boardRow)}
                </Box>
              )
            })
          : others.length > 0 && <Box flexDirection="column">{others.map(boardRow)}</Box>}
        {scope}

        {(items.length > 0 || shown.waiting > 0) && (
          <Box flexDirection="column">
            <Text bold>Recent</Text>
            {[...items].reverse().map(item => (
              <Text wrap="end">{`${item.from}  ${item.kind}  ${age(item.at, now)}: ${item.line}`}</Text>
            ))}
            {shown.waiting > 0 && <Text dimColor>{`${shown.waiting} waiting to be delivered.`}</Text>}
          </Box>
        )}

        <Box flexDirection="column">
          {offline.length > 0 && fold('offline', `${offline.length} offline`, () => offline.map(boardRow))}
          {relays.length > 0 && fold('relayed', `Relayed by bots and gateways (${relays.filter(one => !one.isShown).length} not shown to Claude)`, () => [...relays].reverse().map(boxRow))}
          {quiet.length > 0 && fold('quiet', `Quiet notices: they start no turn (${quiet.filter(one => !one.isShown).length} not shown to Claude)`, () => [...quiet].reverse().map(boxRow))}
          {shown.leases.length > 0 && fold('leases', `Leases (${shown.leases.length})`, () => shown.leases.map(lease => <Text>{`${lease.name}  ${lease.holder}  ${age(now, lease.expiresAt)} left`}</Text>))}
          {unlisted.length > 0 && fold('peers', `Other peers (${unlisted.length})`, () => unlisted.map(peer => <Text>{peerLine(peer)}</Text>))}
        </Box>

        <Box gap={2}>
          <Button key="refresh" label="Refresh" onPress={() => Promise.all([refreshPanel($, ''), readBoard($)]).then(() => undefined)} />
          {linked !== null && <Text dimColor wrap="end">{`This session: ${linked.address}`}</Text>}
        </Box>
      </Box>
    )
  })
}
