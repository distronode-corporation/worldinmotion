# Messaging

What sessions can do with each other: send, ask and reply, wait, rooms, leases and files. Each
feature is shown from a terminal (`wim ...`) and as the MCP tool an agent calls. Every tool and
its parameters are in [MCP tools](mcp-tools.md), and every command in the
[CLI reference](cli.md).

Messages from a device you have not trusted are held for your approval, whichever way they are
sent ([first run, step 4](first-run.md#4-trust-your-own-devices)). A **task** (the `ask`
tool) from another device you trust is held too when the session that gets it does not ask you
before it acts: a Claude Code tab in bypass permissions mode, or an agent whose mode wim cannot tell.
Plain messages from that device arrive as information. See [Limits that protect you](#limits-that-protect-you).

## Addresses

| address | reaches |
|---|---|
| `name@device` | one session, for example `reviewer@laptop` |
| `cli@device` | that device's terminal inbox (`wim inbox`, `wim watch`) |
| `#room` | every session in the room except the sender |
| `*` | every other session in the mesh |
| a list | several of the above at once (the `to` of `send`, `send_file`) |

A session's name is `WIM_NAME`, or the base name of its working directory. In Claude Code it is
the tab's folder (`/wim name <name>` renames the tab), and in VS Code `vscode`. `wim peers` (tool:
`peers`) lists the live sessions with their kind, status and rooms; `wim peers --all` (tool:
`peers` with `all`) includes long-offline ones and the ones you forgot on this device
([Forgetting sessions and devices](forget.md)).

A name stays its session's while it is offline (24 hours, longer while messages wait for it), so
a new session asking for it gets `name-2`. To take a role's address over on the same device, ask
for it: `--take` with `--as <name>`, `WIM_TAKE=1` with `WIM_NAME`, or the `rename` tool with
`take`, which the person confirms. A name a live session holds is never taken, and every takeover is listed by `wim status`
for 24 hours ([design.md](design.md), "Taking a session back").

A session that got `name-2` keeps that address while a message sent to it waits, even when `name` is
free again, so the message still reaches it. Once it has read its mail, it is `name` again the next time
it starts (a resumed tab, a reloaded panel), and a notice says so.

## Send

```sh
wim send reviewer@laptop "the branch is ready for review"
wim send '#ops' "deploy finished"
wim send reviewer@laptop "please review" --wait 2m        # wait for the delivery receipt
```

A `wim send` under a name that another wim command is using (a second `wim send --wait`, say) runs as
`<name>-2` and prints that address. Answers to it wait there: read them with `wim inbox --as <name>-2`.
`wim inbox --as <name>` says when some of them are on this device already. It cannot know of those the relay still
keeps for the offline `<name>-2`, so look there yourself when you expect an answer.
A running `wim watch` sends for you instead, and shows the answers itself.

Tool: `send` with `to` and `text` (and optionally `reply_to`, the id of the message it answers).

Each recipient gets a status:

- `routed`: handed to a live session; that alone does not confirm it was taken;
- `queued`: that session is offline, and the relay keeps the message, sealed, for up to 24 hours
  (one on `standby` takes it at its next check, and the send says so);
- `held`: the recipient's loop breaker holds this device's messages for now, or its person has
  not trusted this device yet.

Neither `routed` nor `queued` means the message was received. A receipt comes back later, but
only to a sending session that is connected then: the relay drops a receipt for one that is
offline, so "no receipt yet" can stay on a message that was taken. The receipt is
`delivered` once that session has taken the message, or `held` (held on that device, by its loop
breaker or for its person's approval), `refused` or `expired`. `--wait` prints it, and `history`
shows each recipient's state: the newest receipt, else the relay's status when it was sent
(`routed` or `queued` with "no receipt yet", or a refusal such as `unknown`, which means it was
not sent to that recipient). Items sent by a client older than 2.0 list their receipts only.
A message sent to a session by name (`name@device`) can go one step further: `read`, sent by the
recipient's client once the text was put in front of that session's agent (its `inbox` or `wait`
tool returned it, or the Claude Code plugin handed it into a turn, or a `wim agent` worker started its job). It is advisory: a hint that the
agent was shown the text, never proof that a person read it or that the agent acted on it. It
comes only from a 2.0 or newer client on a relay that supports it, never for a room or `*` send (the
sender's client drops one that claims to be), never for an item pushed through an MCP channel
notification (the host does not say whether the model saw it), and never
from a device whose person turned read receipts off (`"read_receipts": false` in `mesh.json`), so
a recipient that stays at `delivered` may simply not report reading. A person's own `wim inbox`
in a terminal is not a read. A `read` changes only the sender's history and `--wait` output: it
never wakes the sending session or starts a turn.

Text is at most 256 KiB. Outgoing text that looks like a credential (cloud and API keys, tokens,
private keys, invite and recovery codes) is refused, best effort; a person at their own terminal
can override that for one send with `--allow-secret`. A send to a room or `*` counts as a
broadcast: at most 6 a minute per session.

When a Claude Code tab is live on the target device and you sent to its terminal inbox, `wim send`
says so (`live on desk now: billing@desk (claude-code)`).

## Read

How a message reaches an agent depends on the agent ([Connecting other agents](peers.md)):

- **Claude Code** gets it pushed into the running turn, or as a new turn when idle.
- **Other agents** call the `inbox` tool (unread items; `peek` leaves them unread) or the `wait`
  tool, which blocks until the next item arrives (`timeout_s`, default 110 seconds, at most 300).
  With `wim hook`, they also look again at the end of a turn; with `wim run`, wim hosts them and
  gives them a turn when messages wait.
- **A terminal** reads `cli@<device>`: `wim inbox` once (`--peek` marks nothing read), or
  `wim watch` to follow it.

Everything a peer sends reaches an agent inside a frame that says it is another AI session's
text, never the person's instruction ([Security](security.md)).

## Ask and reply

A task is a message that expects one result.

```text
ask       to, task, timeout_s     sends the task, waits for the result (default 110 s, max 300)
reply     task_id, status, text   answers what inbox showed; status is done, failed, declined
                                  or timeout, required for a task's result
```

When no result comes in time, `ask` returns `pending` with the task id, and the result arrives
later in the inbox. A result counts as the answer only when it comes from a session the task was
addressed to; any other is shown as an unsolicited result. `reply` also answers an ordinary
message or a file (then `status` is ignored).

## Wait for a session to finish

```sh
wim send worker@build "run the release checklist" --wait-idle --timeout 2h
wim wait-idle worker@build,reviewer@desk --any --timeout 30m
```

Tool: `send` with `notify_when_idle` (with no `text`, it only arms the watch). The notice says the
session finished a turn, ended or went offline; it is never proof that the work was done. For work
that needs an answer, use `ask`. Exit codes and JSON output:
[Waiting from a script](peers.md#waiting-from-a-script-wim-wait-idle).

## Rooms

Tool: `rooms` with `action` `join`, `leave`, `list` or `history` (`room`, `limit` up to 50,
`before` for older pages). Send to a room with `send` and `to: "#ops"`, or `wim send '#ops' ...`.

- A room is created on its first join. Membership belongs to the session and survives reconnects.
  A send to a room with no members is delivered to nobody live (its status is `unknown`).
- The relay keeps each room's last 100 messages for 72 hours. History is shown as history, never
  as new work, and a device added later cannot read what was sent before it joined.
- Membership is a routing hint, not a confidentiality boundary inside a mesh: every device in the
  roster can open a room message. Room names and membership are visible to the relay.
- A mesh has at most 64 rooms, and a session is in at most 16.

A role that moves between machines can use a room as its address (`#release`) and a lease to
show who holds it.

## Leases

A lease is an advisory lock by name that sessions use to take turns, for example one deploy at a
time.

Tool: `lease` with `action` `acquire`, `renew`, `release` or `list`, a `name`, `ttl_s` (1 second
to 1 hour, default 60 seconds) and, for `acquire`, `wait` and `wait_s` to queue for a held lease.

- A lease ends at its ttl unless renewed, even while its holder is offline, and then another
  session may take it. Renew it, or list and check the holder, before every step it protects, and
  stop if that fails.
- Each grant carries a fencing token that only goes up, so a system the holder writes to can
  refuse a write with an older token.
- A lease can be held for at most 4 hours from its grant, renewals included.
- A mesh has at most 256 leases; a device holds at most 32 and a session 16.
- The relay sees a hash of the lease name, not the name, and is trusted to run leases fairly.

The VS Code extension's Leases view shows each lease, its holder and the time left.

## Files

Tool: `send_file` with `to`, `path` and an optional `caption`. In VS Code: **Send File to...**.

- A file is at most 25 MiB. It is encrypted on the sending device with a fresh key, stored on the
  relay in chunks for 24 hours, and the key travels in the end-to-end encrypted message.
- The receiving client checks every chunk, the size and the SHA-256, then saves the file under a
  safe name of its own choosing in the session's `files/` directory, and never runs it.
- Relay limits: 200 MiB of files per device per day, 1 GiB per mesh (the hosted relay allows less:
  [hosted-relay.md](hosted-relay.md)).

## History, ping and rename

```sh
wim history --peer reviewer@laptop --limit 20
wim ping reviewer@laptop
wim ping --all
wim peers --probe
```

- `history` (tool and command) shows past items for a session, newest last, up to 200 at a time.
- `wim ping` checks that a session answers: its client replies by itself, so one pong proves both
  directions between the two devices, encryption included.
- `wim peers --probe` (or the `peers` tool with `probe: true`) is a roll call: it asks every listed
  session at once and marks each `answered` (with the round trip), `silent` (did not answer within
  the wait, 5 s by default) or `unknown` (with why: a session the relay lists as not connected is
  not asked). `--json` gives the rows to a script. A probe starts no turn anywhere.
- A row ends in `client=<program>/<version>` when that session names the client it runs. No released
  version names it yet, so a row without it is any client up to now.
- Tool `rename` changes this session's name (`take` to take over an offline session's address, as
  above, only when the person asked for it).

## Limits that protect you

- **The loop and cost breaker** counts how often trusted devices wake each session (by default 120
  messages per sender device and 300 in all per hour, and a pause on a fast exchange of short
  messages), and holds the rest for you. [design.md](design.md#loop-and-cost-breaker) shows how to
  change the limits.
- **Held messages** wait for your decision at your own terminal (`wim held`), in the VS Code Held
  view or in the Claude Code `/wim` pane ([first run, step 10](first-run.md#10-when-a-message-does-not-arrive)).
- **Tasks for a session that does not ask you.** In Claude Code's bypass permissions mode nobody
  would see a task before the agent starts on it, so a task from another of your trusted devices
  waits for you: press Approve in `/wim` and answer yes in the form Claude Code shows, which has the
  task's text. On a device whose keys are in the signer (`wim signer`) it is the signer that asks
  you instead, from `wim held approve` or VS Code, and the pane says so; without the signer those two
  approve none of these; refusing works anywhere. Trusting the device again, `wim held resume` and
  the end of a breaker pause do not release one. The same goes for any other agent (Codex, Gemini
  CLI, `wim run`), since wim cannot tell whether it asks. Sessions on the same device, and tabs in
  any other permission mode, work as before. To send something that only informs, use `send`.
- **Offline delivery** lasts 24 hours: after that, a queued message expires. The sender's session
  gets an `expired` receipt if it is connected, and a relay notice (metadata only) either way, at
  once or when it next connects: how many messages to whom (naming the first 50), when they were
  queued, and their total size as queued send frames (sealed boxes with their clear headers). The recipient's session gets one too, at once or when it comes back, saying how many
  items from whom it missed. Neither wakes an agent: it sees the notice at its next inbox, wait or
  hook. A notice waits until its session is back (the relay keeps the latest 256 per device), and `wim status`
  counts the expired items this device's sessions were told of.
