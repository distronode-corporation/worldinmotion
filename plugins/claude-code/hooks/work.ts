// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// What this session does, for the person's board (`wim board`; docs/design.md, The board). It turns the
// engine's events into the client's `work.json`: words of fixed lists and times, never a command, a
// path, a prompt or a tool's name. packages/vscode/test/contract.test.ts holds it to the client's
// own reading of the file (packages/client/src/work.ts).

export type Why = 'permission' | 'question' | 'plan' | 'job' | 'wake' | 'error' | 'limit' | 'refused' | 'interrupted'
export type Doing = 'command' | 'edit' | 'read' | 'web' | 'agents' | 'tool' | 'think'

/** `work.json`, as the client reads it. */
export type WorkFile = {
  v: 1
  state: 'working' | 'needs_you' | 'waiting' | 'idle' | 'stopped' | 'unknown'
  why?: Why
  doing?: Doing
  since: number
  seen: number
  turn?: number
  person?: number
  beats: true
}

/** Signs of life in between two changes are written at most this often. */
export const BEAT_MS = 10_000
/** A turn this long without a new line is reminded, once. */
export const REMIND_MS = 5 * 60_000

export const REMINDER =
  'worldinmotion: this turn has run for over 5 minutes with no new line on the person\'s board. Call the worldinmotion board tool with action say: one line in plain words about what you work on now, at most 120 characters. Then go on with the work.'

const DOING: Record<string, Doing> = {
  Bash: 'command',
  PowerShell: 'command',
  Edit: 'edit',
  Write: 'edit',
  NotebookEdit: 'edit',
  Read: 'read',
  Glob: 'read',
  Grep: 'read',
  WebFetch: 'web',
  WebSearch: 'web',
  Agent: 'agents',
  Task: 'agents',
}

/** The coarse activity a tool's call is; a tool this list does not name is only "a tool". */
export function doingOf(tool: string): Doing {
  return Object.hasOwn(DOING, tool) ? DOING[tool]! : 'tool'
}

/** The tools whose call is itself a question to the person, and what each asks. */
export const ASKING: Readonly<Record<string, Why>> = { AskUserQuestion: 'question', ExitPlanMode: 'plan' }

/** The errors of `StopFailure` that mean a limit of the account, not a fault. */
const LIMITS: readonly string[] = ['rate_limit', 'billing_error']

/** What is still due after a turn, from the `Stop` hook's input; undefined when nothing is. */
export function dueOf(e: { background_tasks?: readonly unknown[]; session_crons?: readonly unknown[] }): 'job' | 'wake' | undefined {
  if ((e.background_tasks ?? []).length > 0) return 'job'
  return (e.session_crons ?? []).length > 0 ? 'wake' : undefined
}

/** How a turn ended, as `turn.complete` says it. */
export type Ending = 'answer' | 'aborted' | 'refusal' | 'error'

/**
 * The state of one session, kept in the module: a hot reload starts a new one, which goes on from
 * the file (`resume`). Every method that changes the state says so with true: it is written at once.
 */
export class WorkTracker {
  private file: WorkFile | undefined
  /** The running tool calls of every loop, by id. */
  private readonly calls = new Map<string, Doing>()
  /** The open prompts, by the call they are about. */
  private readonly prompts = new Map<string, { why: Why; doing: Doing }>()
  private due: 'job' | 'wake' | undefined
  private failure: 'error' | 'limit' = 'error'
  private writtenAt = -Infinity
  private isDirty = false
  private isReminded = false

  /** The file to write now, or undefined when the last write is less than BEAT_MS ago or nothing is new. */
  pending(now: number, isChange: boolean): string | undefined {
    if (this.file === undefined || (!isChange && (!this.isDirty || now - this.writtenAt < BEAT_MS))) return undefined
    this.writtenAt = now
    this.isDirty = false
    return JSON.stringify(this.file)
  }

  /** The tab is linked: goes on from what the file said, else from whether a turn runs. */
  resume(text: string | undefined, isBusy: boolean, now: number): true {
    const was = readWork(text)
    if (this.file === undefined && was !== undefined && (was.state === 'working' || was.state === 'needs_you') === isBusy) this.file = was
    this.file ??= { v: 1, state: isBusy ? 'working' : 'idle', since: now, seen: now, ...lastTimes(text), ...(isBusy ? { turn: now } : {}), beats: true }
    return true
  }

  turnStarted(isPerson: boolean, now: number): true {
    this.calls.clear()
    this.prompts.clear()
    this.due = undefined
    this.failure = 'error'
    this.isReminded = false
    const person = isPerson ? now : this.file?.person
    this.file = { v: 1, state: 'working', doing: 'think', since: now, seen: now, turn: now, ...(person === undefined ? {} : { person }), beats: true }
    return true
  }

  /**
   * A sign of life in a running turn. One of the main conversation (`isMain`) also ends a `needs_you`
   * with no prompt known here: one that was open while the module reloaded, whose answer nothing here
   * would hear. A helper agent works on beside an open prompt, so its sign says nothing about that.
   */
  beat(now: number, isMain: boolean): boolean {
    if (isMain && this.file?.state === 'needs_you' && this.prompts.size === 0) {
      this.file = this.worksAgain(this.file, now)
      return true
    }
    if (this.file?.state === 'working' || this.file?.state === 'needs_you') {
      this.file = { ...this.file, seen: now }
      this.isDirty = true
    }
    return false
  }

  /** What `file` says once nothing is asked any more. */
  private worksAgain({ why: _why, ...rest }: WorkFile, now: number): WorkFile {
    return { ...rest, state: 'working', doing: this.current(), since: rest.turn ?? now, seen: now }
  }

  /** A request to the model: whatever the last answer was due to wait for, the turn goes on. */
  stepped(now: number): boolean {
    this.due = undefined
    return this.beat(now, true)
  }

  callStarted(id: string, tool: string, now: number, isMain: boolean): boolean {
    this.calls.set(id, doingOf(tool))
    return this.nowDoing(now, isMain)
  }

  callEnded(id: string, now: number, isMain: boolean): boolean {
    this.calls.delete(id)
    return this.nowDoing(now, isMain)
  }

  /** The activity is a running command first (it may be silent for longest), else the call started last. */
  private nowDoing(now: number, isMain: boolean): boolean {
    const isChange = this.beat(now, isMain)
    if (this.file?.state === 'working') this.file = { ...this.file, doing: this.current() }
    return isChange
  }

  private current(): Doing {
    const running = [...this.calls.values()]
    return running.includes('command') ? 'command' : (running.at(-1) ?? 'think')
  }

  promptOpened(key: string, tool: string, now: number): boolean {
    if (this.file === undefined) return false
    const prompt = { why: Object.hasOwn(ASKING, tool) ? ASKING[tool]! : ('permission' as const), doing: doingOf(tool) }
    this.prompts.set(key, prompt)
    if (this.file.state === 'needs_you') return this.beat(now, false)
    this.file = { ...this.file, state: 'needs_you', ...prompt, since: now, seen: now }
    return true
  }

  promptClosed(key: string, now: number): boolean {
    if (!this.prompts.delete(key) || this.file?.state !== 'needs_you') return false
    const next = [...this.prompts.values()][0]
    this.file = next === undefined ? this.worksAgain(this.file, now) : { ...this.file, ...next, seen: now }
    return true
  }

  /** `Stop` ran: what it says is still due. It may come before or after `turn.complete`. */
  stopSaid(due: 'job' | 'wake' | undefined, now: number): boolean {
    this.due = due
    if (due === undefined || this.file?.state !== 'idle') return false
    this.file = { ...this.file, state: 'waiting', why: due, seen: now }
    return true
  }

  /** `StopFailure` ran: which error ended the turn. It may come before or after `turn.complete`. */
  failed(error: string, now: number): boolean {
    this.failure = LIMITS.includes(error) ? 'limit' : 'error'
    if (this.file?.state !== 'stopped' || this.file.why !== 'error') return false
    this.file = { ...this.file, why: this.failure, seen: now }
    return true
  }

  turnEnded(how: Ending, now: number): true {
    this.calls.clear()
    this.prompts.clear()
    const { why: _why, doing: _doing, ...rest } = this.file ?? { v: 1 as const, since: now, beats: true as const }
    const end: Pick<WorkFile, 'state' | 'why'> =
      how === 'answer'
        ? this.due === undefined
          ? { state: 'idle' }
          : { state: 'waiting', why: this.due }
        : { state: 'stopped', why: how === 'aborted' ? 'interrupted' : how === 'refusal' ? 'refused' : this.failure }
    this.file = { ...rest, ...end, since: now, seen: now }
    return true
  }

  /** Whether the running turn is due its one reminder, unless a line written at `said` is new enough. */
  mayRemind(now: number): boolean {
    return !this.isReminded && this.file?.state === 'working' && now - (this.file.turn ?? now) >= REMIND_MS
  }

  /** The reminder, once a turn, when the last line is older than REMIND_MS too. */
  remind(said: number | undefined, now: number): string | undefined {
    if (now - (said ?? 0) < REMIND_MS) return undefined
    this.isReminded = true
    return REMINDER
  }
}

/** The file as this module last wrote it, or undefined for any other. */
function readWork(text: string | undefined): WorkFile | undefined {
  const value = parse(text)
  if (value === undefined || value.v !== 1 || value.beats !== true || typeof value.state !== 'string' || typeof value.since !== 'number' || typeof value.seen !== 'number') return undefined
  return value.state === 'unknown' ? undefined : (value as WorkFile)
}

/** When the last turn began and the person last spoke, from any file of this version: a line they answered stays answered. */
function lastTimes(text: string | undefined): Pick<WorkFile, 'turn' | 'person'> {
  const value = parse(text)
  if (value?.v !== 1) return {}
  return { ...(typeof value.turn === 'number' ? { turn: value.turn } : {}), ...(typeof value.person === 'number' ? { person: value.person } : {}) }
}

/** When the agent last wrote a line, from the client's `said.json`; undefined for none. */
export function saidAt(text: string | undefined): number | undefined {
  const at = parse(text)?.at
  return typeof at === 'number' ? at : undefined
}

function parse(text: string | undefined): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text ?? '')
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}
