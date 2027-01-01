# The board: what each session is doing

With several agent sessions open, the board says what each one is doing, so you do not have to open
its window or ask it. `wim board` prints it in any terminal, also over SSH:

```
SESSIONS  2 need you
! api@desktop    Waiting for you, 6 min  asks to run a command
! tests@desktop  Stopped, 9 min          usage limit reached
  web@desktop    Working                 Agent says "Fixing the login test" (3 min ago)
  docs@desktop   Idle, 25 min            Agent says "Wrote the upgrade guide" (25 min ago)

This computer only: no other device is in the mesh.
```

Sessions that need you come first, the longest wait at the top. In VS Code the same list is the
**Board** group at the top of the Mesh view, with the number that need you on the view's icon and in
the status bar. Open a row there for what fits no line: folder, branch, since when, and the last sign of
life.

- `wim board --watch` keeps the table current until you press Ctrl-C.
- With encrypted device keys it needs no signer: it also works while the signer is locked or not running.
- `wim board --json` prints the same as one JSON object for scripts (with `--watch`, one line for each
  change).
- For this computer it reads files here only: it needs no connection to the relay and no model. When
  your mesh has other devices it asks the relay for those too, and says so when it cannot reach it.
- Nothing about your sessions leaves the computer until you turn sharing on (below).

## In Claude Code: the `/wim` pane

`/wim` opens the plugin's pane with the board at the top. It works in the terminal and in local
sessions of the Code tab of the Claude Desktop app, docked beside the conversation or above the prompt. The
app's ordinary chat loads no such plugin, so there is no pane there.

```
2 need you
! api@desktop           Waiting for you, 6 min      asks to run a command
! tests@desktop         No news for 14 min

Held for your approval (1)
From device build: 1 message, 2 min ago. Read them together: they are decided as one.
1 of 1  ci@build  msg  2 min ago: the nightly build is red
[ Approve only this one ][ Refuse only this one ]
[ Approve all 1 ][ Refuse all 1 ]

  web@desktop           Working                     Agent says "Fixing the login test" (3 min ago)
  docs@desktop          Idle, 25 min

▸ 50 offline
▸ Leases (1)

[ Refresh ]  This session: web@desktop
```

In a narrow pane the words go under the name:

```
2 need you
! api@desktop  Waiting for you, 6 min
    asks to run a command
! tests@desktop  No news for 14 min

  web@desktop  Working
    Agent says "Fixing the login test" (3 min ago)
```

- What needs you comes first, then messages held for your approval, then everything else. Sessions of several
  devices stand under their device.
- A press on a name shows its program, folder and branch. A press on a line with `▸` opens it.
- While the pane is open, the board is never older than 5 seconds. Reading it starts no turn and puts
  nothing into the conversation. While the pane is closed, nothing is read for it.
- When the board cannot be read, or the client does not answer within 2 seconds, the pane says so instead of
  showing an old one, and asks again.
- While the connection to the relay is down, every form of the pane says that it shows this computer only.
- A message held after the pane listed the queue is counted in the heading. Refresh lists it; until then no
  button covers it.
- Nothing in the board approves, answers or starts anything.

## What the states mean

| state | meaning |
|---|---|
| Working | a turn runs, and there was a sign of life not long ago |
| Waiting for you | a permission prompt, a question or a plan is open, or the agent said that it needs you |
| Waiting | the turn ended, but a background job, a scheduled wake or another session's result is still due |
| Idle | the turn ended, and nothing is known to be due |
| Stopped | the last turn ended in an error, at a usage limit, with a refusal, or because you interrupted it |
| No news | a turn runs, but nothing was heard for 10 minutes, or for 30 while a command runs |
| Offline | the session is not running; it stays on the list for a day, and one of another device that shares with you keeps its last line for as long as the relay lists it |
| Standby | another device's session that connects for a moment at a regular interval |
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

## Your other devices

To see the sessions of all your devices in one list, turn sharing on once on each device whose
sessions you want to see:

```sh
wim board share on
```

In VS Code, click **Share with your other devices...** at the end of the Board group. Either way a terminal shows
what is shared and with whom, and asks first. `wim board share off` turns it off. Then the board groups by
device:

```
SESSIONS  2 need you
laptop  2 of 2 busy
  web@laptop      Working                 Agent says "Fixing the login test" (3 min ago)
  docs@laptop     Working                 Agent says "Writing the upgrade guide" (1 min ago)
desktop  1 of 4 busy
! api@desktop     Waiting for you, 6 min  asks to run a command
! tests@desktop   No news for 14 min      Agent says "Running the slow tests" (31 min ago)
server
  build@server    Offline, 2 h            Agent says "Building the installer" (2 h ago)
```

- **One mesh at a time.** Sharing is on for the mesh whose devices the question named, and for no other. A
  device in two meshes has a setting for each: `wim board share on --mesh <id>`.
- **Who sees it.** Only devices you trust from there with the policy `deliver` (`wim devices trust`). A
  device trusted with `--relayed` is not among them. The other devices of the mesh see less than
  before: not even the folder and branch.
- **How fast.** A change shows on your other devices within about a minute, and at once on the same one. While
  a session works, its last sign of life is sent every 5 minutes at most.
- **Older versions.** A device with wim 2.3 or older lists such a session with no folder, branch or line.
  Everything else works.
- **Not shared.** A session that shares nothing with this device is listed with its presence and "not shared".
- **If the file with this setting cannot be read** (`board-share.json` in the mesh's directory), your sessions send
  nothing new about themselves to any device until it can, and say once which file it is.
  `wim board share on` or `off` writes it again.
- **If `share_cards` is `false`** in `mesh.json`, sharing stays off, and the command says so.
- **Without the relay** the board shows this computer only, and says why. With `--watch` it tries again once a
  minute, and shows your other devices again when the connection is back. It also finds a device you add meanwhile
  within a minute.
- **Slots.** `wim board slots desktop 4` makes the heading count of 4 instead of the sessions that run; `0` goes
  back. It limits nothing, and only the device where you set it knows it.

The states, and the kind of activity, are the other device's own word: they are shown and decide nothing.
The relay cannot read them. It sees when a card changes and which devices it is for
([PRIVACY.md](../PRIVACY.md)).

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
show either way. Both commands are yours: they are refused in an agent's shell. An agent that runs
`wim board` sees the states, never the lines other agents wrote.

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

With sharing on, the same facts are also in the session's peer card, encrypted for the devices you trust.
The relay keeps a session's newest card for as long as it lists the session, about a day after it went.
