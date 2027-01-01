# The board: what each session is doing

With several agent sessions open, the board says what each one is doing, so you do not have to open
its window or ask it. `wim board` prints it in any terminal, also over SSH:

```
SESSIONS  2 need you
! api@desktop    Waiting for you, 6 min  asks to run a command
! tests@desktop  Stopped, 9 min          usage limit reached
  web@desktop    Working                 Agent says "Fixing the login test" (3 min ago)
  docs@desktop   Idle, 25 min            Agent says "Wrote the upgrade guide" (25 min ago)

This computer only.
```

Sessions that need you come first, the longest wait at the top. In VS Code the same list is the
**Board** group at the top of the Mesh view, with the number that need you on the view's icon and in
the status bar. Open a row there for what fits no line: folder, branch, since when, and the last sign of
life.

- `wim board --watch` keeps the table current until you press Ctrl-C.
- With encrypted device keys it needs no signer: it also works while the signer is locked or not running.
- `wim board --json` prints the same as one JSON object for scripts (with `--watch`, one line for each
  change).
- It reads files on this computer only. It needs no connection to the relay and no model, and
  nothing in it leaves the computer.

## What the states mean

| state | meaning |
|---|---|
| Working | a turn runs, and there was a sign of life not long ago |
| Waiting for you | a permission prompt, a question or a plan is open, or the agent said that it needs you |
| Waiting | the turn ended, but a background job, a scheduled wake or another session's result is still due |
| Idle | the turn ended, and nothing is known to be due |
| Stopped | the last turn ended in an error, at a usage limit, with a refusal, or because you interrupted it |
| No news | a turn runs, but nothing was heard for 10 minutes, or for 30 while a command runs |
| Offline | the session is not running; it stays on the list for a day |
| Unknown | this agent does not report enough to say |

Waiting for you, Stopped and No news count as needing you. A session you interrupted yourself does not.
The board never shows what a prompt asks about beyond its kind ("asks to run a command"), and it
answers none: that stays in the session's own window.

A session waits for another one while a `task` it sent in the last 2 hours has no result.

## Which agent reports what

The state comes from the agent's own hooks. What they do not report is Unknown, never a guess.

| agent | Working | Waiting for you | Waiting | Idle | Stopped | No news |
|---|---|---|---|---|---|---|
| Claude Code, with the plugin | yes | permission, question, plan | job, wake, session | yes | error, limit, refusal, interruption | yes |
| Gemini CLI, Codex CLI, Copilot CLI, with both `wim hook` entries | for 10 minutes, then Unknown | only when the agent says so | session | yes | no | no |
| Cursor, with both `wim hook` entries | for 10 minutes, then Unknown | only when the agent says so | session | yes | error, interruption | no |
| Hosted sessions (`wim run`) | for 10 minutes, then Unknown | no | session | yes | error, refusal, interruption | no |
| Antigravity CLI | no | only when the agent says so | no | no | no | no |
| Any other agent with `wim mcp`, Claude Desktop included | no | only when the agent says so | no | no | no | no |

- These agents' hooks say when a turn starts and ends and nothing in between. So after 10 minutes the board
  says Unknown, since it cannot tell a long turn from one that stopped without a word.
- Antigravity has no hook for a turn's start. After a turn ends, the board says so and nothing more,
  since the next turn would begin unseen. The same holds for an agent where only the turn-end entry is
  set up.
- Codex CLI, Cursor and Copilot CLI entries follow those agents' documentation and were not run
  ([Waking at turn end](peers.md#waking-at-turn-end-wim-hook)).
- In Claude Code, a prompt about a helper agent's call shows as open until that call ends, and other
  dialogs (an MCP server's form, a sandbox request) are not reported. A version that does not tell its
  hooks about background jobs shows such a session as Idle.

`wim setup` adds the hook entries ([what it writes](peers.md#what-wim-setup-writes)).

## A line from the agent

By default agents are asked for nothing, and the board shows the coarse activity ("editing files").
Turn the line on in a terminal you opened yourself:

```sh
wim board on
wim board on --language German
wim board off
```

Agents of sessions you start after that get one more tool, `board`, and are asked to write one short
line in plain words when their work changes ("Fixing the login test"). Without `--language` they write it in
the language you use in that session. The board quotes the line and names it as
the agent's (`Agent says "..."`), so it cannot pass for the board's own words, and cuts it to fit your terminal. In a very narrow one it leaves the line out. It always shows
the line's age, and "earlier" when it
is from an earlier turn. A line can also say that the agent needs you; that ends when you start its
next turn. In Claude Code, a turn that has run 5 minutes with no new line is reminded once.

`wim board off` turns it off. While it is off the tool is not offered, so it costs no tokens. The states
show either way. Both commands are yours: they are refused in an agent's shell.

Where an agent's config lists the tools it may use, add `board` to that list yourself: `wim setup` writes
only the read-only tools ([tools](mcp-tools.md)). In Claude Code, allow
`mcp__plugin_worldinmotion_worldinmotion__board` if you do not want to be asked. A hosted session (`wim run`) is
not offered it.

## What is kept, and where

Two small files in the session's own directory, readable by you alone: the state, the reason, the kind
of activity and times in one, the agent's line and its time in the other. They never hold a command, a
path, a prompt or any part of the conversation. The line goes through the same check for passwords
and keys as a message, and one that fails is refused with no way around it. That check cannot
recognise every private detail, a customer's name for example.
