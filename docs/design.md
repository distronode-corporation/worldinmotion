# Design: client, tools and the Claude Code plugin

SPEC.md defines the wire. This document defines the pieces on one machine: where state lives, the
MCP tools every agent sees, and the file contract between the client and the Claude Code plugin.
Packages are written against it; change it here first.

## Packages

| package | what it is |
|---|---|
| `packages/protocol` | encodings, crypto, schemas, rosters, invites, sealing (no I/O) |
| `packages/relay-core` | the per-mesh relay state machine behind a storage interface (no I/O) |
| `packages/relay-node` | a self-hosted relay: `ws` + `node:sqlite`, one process for many meshes, Dockerfile |
| `packages/relay-cloudflare` | the relay as a Worker with one Durable Object per mesh (WebSocket Hibernation, DO SQLite) |
| `packages/client` | the `wim` CLI and library: device keys, the connection, inbox, policy, and the MCP server (`wim mcp`) |
| `packages/bot` | `wim bot`: a model API (Bedrock, Vertex Gemini, Ollama) as a peer with no tools, capped by tokens and cost |
| `packages/ci` | `wim ci`: watches GitLab and GitHub pipelines and deployments with a read-only token and posts state changes into a room |
| `packages/a2a` | `wim a2a`: a gateway between the mesh and Agent2Agent (A2A) agents, in both directions |
| `packages/alerts` | `wim alerts`: receives Alertmanager, Grafana and Sentry alert webhooks on a local port and delivers each alert or alert group to a session or room as a relayed message |
| `packages/agent` | `wim agent`: a worker that runs one job per allowed message through a runner (a model SDK, or Codex CLI or Antigravity CLI in its sandbox), with a daily cap and a per-device hourly cap, and for the two CLI runners a quota cooldown; `wim agent install --cli` makes it a user service |
| `packages/nightwatch` | `wim night-watch`: polls or receives alerts, sorts them by rules, phones the person (Twilio) for a wake, and hands agent-confirm alerts to a session on the same device through the local `watch` turn-start |
| `packages/vscode` | the VS Code extension: the mesh, rooms, leases, held messages and live activity, through `wim events` ([events.md](events.md)) |
| `plugins/claude-code` | the Claude Code plugin: a mod, `.mcp.json` running the client from npm (`npx -y worldinmotion@<version> mcp --kind claude-code`, pinned to the release), a skill |

## State on disk

`WIM_HOME` defaults to `$XDG_CONFIG_HOME/worldinmotion` (`~/.config/worldinmotion`), or
`%APPDATA%\worldinmotion` on Windows. When `CLAUDE_CONFIG_DIR` is set and `WIM_HOME` is not, the
default is `<that base>/profiles/<first 12 chars of b64u(H(CLAUDE_CONFIG_DIR))>`, so two Claude
accounts on one OS user are two devices. `wim doctor` says which directory it uses and why, and
lists the other device directories it finds under the default one (each is a different device,
with its own keys and signer); `/wim status` in a Claude Code tab shows the plugin's.

```
$WIM_HOME/
  device.json            0600  device keys (protocol encodeKeys) + device name; or, after
                               `wim signer encrypt`, version 2: the public keys and name in the
                               clear and the secret keys and a data key encrypted (scrypt,
                               ChaCha20-Poly1305) under the passphrase, with `approve:
                               "passphrase"` beside them when a yes to a tool call takes it
  crash-reports          0600  `on` or `off`, written by `wim crash-reports`: no file, or anything else,
                               is off (crash-reports.md)
  relay-expired                two counts, `<sent> <received>`: queued items that expired unread
                               that the relay told this device's sessions of, as sender and as
                               recipient (SPEC section 7), which `wim status` shows; counts only,
                               no address or id, added to under `relay-expired.lock`
  codex-panel-wake.off         the kill switch for `wim codex panel-wake` and `desktop-wake`: while this file exists, no
                               panel wake starts (an empty file; the person creates and removes it).
                               The waker looks at the start of each check, after the session
                               drains, and last just before it asks Codex for the turn; a file
                               created after that last look does not stop the turn already asked for
  (a Codex home of its own, named with `--codex-home`, not under $WIM_HOME)
    wim-headless.json    0600  the chat `wim codex panel-wake --mode headless` keeps: its thread id, session,
                               when it was made, its turns so far, and the turn under way (its
                               chat, its id when Codex gave one, until when it may run, and the ids of
                               the messages whose senders hear when it gives no answer; no text). A turn
                               counts once Codex took it, and its record goes only when no loaded chat
                               runs one and those senders were seen to: until then nothing else
                               starts. A chat is left for a new one
                               after 7 days or 50 turns, or when Codex no longer has it or does not
                               confirm its permissions. While the file cannot be read, nothing starts
                               and it stays as it is
    wim-headless.lock          held from before a check looks at Codex to the end of the turn it
                               started: one at a time for that home
  agent/                 0700  the signer (`wim signer`), when one was ever started here
    sock                 0600  its Unix socket (Windows: a named pipe `\\.\pipe\wim-agent-<token>`)
    pipe                 0600  Windows only: the pipe's random token
    config.json          0600  `require_signer`: refuse a plaintext key file
    log.jsonl            0600  one line per request: operation, type, mesh, peer device, outcome
    autostart.log              what the login item (`wim signer autostart`) prints, errors included
    approvals.log              the same for `wim approvals autostart`
  links/<random>.json  0600  a `wim mcp` whose plugin handshake came before a session could open
                               (the signer not up yet) writes the link here once it opens; the
                               plugin reads it (removed when that server ends)
  meshes/<mesh>/
    mesh.json            0600  relay URL, pinned roster {seq, hash}, my device id, policy
    rosters/<seq>.json         every verified roster
    invites/<inviteId>.json 0600  issued invites: secret, exp, auto-accept flag, `own` (the person
                               said the new device is theirs: its admit sets `deliver`, unless
                               the device also asked with an invite that is not; never with
                               auto-accept, never in the code), used
    codex-desktop-wake-<name>.lock  the process id of the `wim codex desktop-wake` that runs for the session
                               <name>: only one does, and a lock whose process is gone is taken over
    joins.lock                 held while a session saves a join request, so only one tells the person of it
    joins-dropped.json   0600  notes of requests dropped for newer ones (at most 16 are kept) while their
                               invite was open: invite, device id, name, expiry; at most 64. An admission
                               counts them; when they cannot be read, or were too many, it gives no
                               own-device trust. A note goes once its invite is over
    codex-headless-<name>.json  the Codex home whose `wim codex panel-wake --mode headless` answers for the
                               session <name>, written by the first check and compared at each one; the
                               person deletes it to move the session
    seen.json                  dedupe ids with expiry (H3), per device, shared by sessions (locked writes),
                               keyed by id and receiving session id, never the relay-assigned address
    seq.json                   SeqTracker state (M3), per receiving session id
    prekeys.json         0600  this device's prekeys and their secrets: rotated daily, each secret
                               deleted at until + 72 h (SPEC section 6b), shared by sessions (locked writes);
                               each secret in the clear (`secret`) or, with the signer, sealed under the
                               key file's data key (`sealed`), which only the signer opens
    approvals.json             who answers this device's Claude Code permission prompts and whose it
                               answers (`wim approvals`): `{ v: 1, records: [{ v: 1, device, mesh, role:
                               "approver" | "asker", on, peer: { id, name }, roster: { seq, hash }, at, n,
                               sig }] }` (`roster`: the one the choice was made with), each record
                               signed by this device's key over `wim-agent/2 approvals\n` and its
                               canonical JSON; the newest record about a device counts, `on: false`
                               ends its choice, and one that does not verify counts for nothing
    peer-prekeys.json          the newest verified prekey of each peer device (public, a cache)
    forgotten.json             sessions the person forgot on this device: a local hide-list, never a
                               revocation (Forgetting a session or a device)
    ci-rules.json        0600  the person's CI sender rules (SPEC section 18): `{ v: 1, rules }`, or,
                               written by the signer, `{ v: 2, rules, signed, unsigned? }`, whose
                               `rules` the device key signed once the person confirmed the change in
                               the signer; with the keys in the signer only those count. Locked writes
    ci-rules.1x-backup.json 0600  the version 1 file as it was when the first signed write replaced it,
                               kept for going back to 1.x; no client reads it. Never written over:
                               a later one is ci-rules.1x-backup-1.json, and so on (SPEC section 18)
    ci-jwks.json         0600  the CI providers' public keys this device fetched, with when (a cache)
    sessions/<sid>/
      session.json             name, kind, resume secret (0600), cursor, rooms
      session.copy.json        a second copy of the whole of it (0600), for when it is lost: written
                               first, when more than a counter changed (When session.json is lost)
      session.json.damaged     a session.json that could not be used, as it was found
      spool/                   inbound items for the agent (see below)
      spool/cursor             last item name the agent has taken
      relayed/                 relayed items, beside the spool: shown to the person, never a turn
      pushed/                  one empty file for each spool item pushed as a channel notification, so
                               one that stays unread is not pushed again; removed with the item
      presence                 "busy", "busy-mesh" or "idle", written by the plugin; or written by
                               `wim hook`: "busy" at a turn start (never over "busy-mesh"),
                               "busy-mesh" before a wake, and "idle <n>" (a new turn mark) at
                               each turn end that lets the agent stop; or by `wim run` (hosted
                               sessions): "busy" for the person's first turn, "busy-mesh" before
                               a wake, "idle <n>" at each turn end; or by `wim codex panel-wake`:
                               "busy-mesh" before a wake, and "idle <n>" when the turn it started
                               completes (a turn that may still run keeps "busy-mesh"), or what
                               it read before when a wake is given back (over a busy one, a new
                               "idle <n>"); or by `wim codex desktop-wake`: "busy-mesh" before a wake,
                               and "idle <n>" at a check at least 30 minutes after it first saw the
                               announced mail read; or by
                               `wim events` for a local UI (`mesh-turn`):
                               "busy-mesh" before the UI starts a turn, and what it read before
                               when that turn could not be started
                               (`mesh-turn-release`), only while the file still is that very write
      work.json                what the session does, for the board (The board, below): written by the
                               plugin, `wim hook` and `wim run`, and by `wim mcp` as it opens the
                               session (state `unknown`: nothing reported yet)
      said.json                the line its agent wrote with the `board` tool, and when: written by
                               `wim mcp`
      hook-announced.json      the newest item each wake announced, per agent session (`wim hook`,
                               `wim run`, `wim codex panel-wake`, and `wim codex desktop-wake` for each
                               chat), so an unread item is not
                               announced twice; locked writes, an entry unused for 7 days lapses,
                               and only the 64 newest are kept.
                               When a wake of the last two never starts (Codex refuses the resume or
                               the turn or the notice, or the waker stops first), its entry is given back: put
                               back as it was before that wake, or removed when there was none,
                               unless a later announcement already replaced it
      codex-desktop-wake.json  the last notice `wim codex desktop-wake` queued: its chat, the newest item
                               it announced, when, whether the wake link was opened after it, and when
                               the chat was first seen to have read what it announced. One
                               whose link was not opened gets it at the next check, and no second notice.
                               `codex-desktop-wake.json.lock` is held while one is made
      codex-panel-wakes.json   the times of the wakes started in the last hour (`wim codex panel-wake`
                               and `desktop-wake`, at most 12 together), locked writes; a wake whose
                               turn or notice never starts is taken out again
      held/                    messages held for the person's approval (and approve/refuse marks)
      dismiss/                 dismiss marks for relayed items
      files/                   received files (safe names)
      poll.json                kept by a `wim codex panel-wake` that stays, at each check, also while
                               another command holds the session: `every` (its interval), `busy`
                               while a turn runs in Codex, `ended` (when a turn was first
                               seen to be over) until the relay heard of it, `at` and the waker's `pid`; locked writes. What opens
                               the session puts the first two in its card, and one that holds it
                               for longer reports them as presence instead of the marks in
                               `presence`. It counts for three intervals after `at`
      live.lock                the pid of the process running the session now
      offline.lock             held by a command that edits these files while no process runs the session
      handover                 the same pid while that process takes handed-over sends (`wim watch`)
      control/                 sends handed to that watch by one-off `wim send`s, and its answers
    roster.lock                admin signing lock (H1)
    claude.lock                held while a mapping in claude/ is written or removed
    open-<name>.lock           held while a command looks for the CLI session <name> and opens it
    send-<name>.lock           held while a send beside another command of <name> gets its session
  agents/<name>/         0700  a CLI worker made by `wim agent install --cli` (its service is
                               `wim-agent-<name>` under systemd, `dev.worldinmotion.agent.<name>`
                               under launchd); written by the install; uninstall removes the
                               service and keeps this directory, which the person removes
    worker.json          0600  the worker's config (senders, senders.acceptDerivedFrom, limits, runner),
                               read by `wim agent serve`
    runner.json          0600  the runner's config (CLI path, cwd, CLI home, timeouts, cooldown
                               path), read by `wim agent runner --cli` for each job
    cli-home/            0700  the CLI's own HOME (and `.codex/` as CODEX_HOME): its sign-in,
                               written by the CLI when the person signs it in, never by wim
    state/ledger.json    0600  today's job count, written by the worker before each job starts
    state/cooldown.json  0600  `{"until": <epoch ms>}`, written by the runner when the CLI reports a
                               quota or rate limit; read by the runner, which refuses jobs until then
```

A worker's policy, in the order it checks: the item is a message or task (a file gets no job); its
device is on `senders.devices` and, with `requireTrusted`, trusted now; it is not relayed; if it is
derived, its address is on `senders.acceptDerivedFrom` (an address is the sender's choice, so the
list only narrows which allowed device's derived text runs); then the per-device hourly cap, which
counts attempts, and the daily cap. `acceptDerivedFrom` does not combine with `wake.mode runner`:
the privileged runner checks the signed frame itself and never runs derived text, so the config is
refused.

All writes are atomic (write a temp file in the same directory, fsync, rename). Directories are
0700. The exceptions are a worker's `state/ledger.json` and `state/cooldown.json`: written to a
temp file and renamed, with no fsync. A power loss can lose the last count (one more job that day)
or a cooldown (the CLI's next quota error starts it again), and neither is worth an fsync per job. A client that finds `device.json` readable by group or others refuses to start.

**Taking a session back.** A new session reuses an earlier session's sid and resume secret, so
the relay hands over its name, queue and rooms by proof, in two cases only: the agent names it
through a stable key (the Claude Code session id from the `_internal` op `hello`, or `WIM_SESSION_KEY`, mapped in
`meshes/<mesh>/claude/`, 7 days), or the earlier session on this device has the same name, the
same kind and the same working directory in its `session.json`, did not end (`bye { ended: true }`),
and no live process holds its liveness lock. A session from another directory or of another kind
keeps its name, and the new one gets `name-N`: a window reload takes every agent of a folder offline
at once, so the name and the folder alone do not say whose session it was. The client saves the name a session asked for (`asked` in `session.json`) beside the
one the relay assigned, so the same-project rule also takes back a session that got `name-N` and
asks for `name` again; an offline session that holds `name` itself is preferred, since the relay
would give the other one `name-N` again while it holds the name. A rename also saves the name the
session had before its first rename (`origin`), because a client with no stable key (a Codex or
Antigravity panel) asks for the folder's default name again after a reload. When nothing matches
by name and the open has no session key, the rule takes back the one offline session of the same kind, from the same directory and
not ended, whose `origin` is the name asked for, keeping its renamed address, and the agent gets one
notice that names that address and counts the unread messages, held items and leases that came with
it. With two or more such sessions it takes none, and the new session's first notice names each
with its unread count on this device and points at `rename` with `take`. It does so in two more cases: a
process still held the renamed session as this one started (a panel's old
one, as it shut down) and let go of it before the relay answered, or the offline session of the name
itself was taken back, which may have been another panel's. It names only sessions that mail can
wait for: those the relay still lists, or with something unread on this device. The look runs once, at
the first `ready`, for at most a second. A live session is never
taken this way, and the scan runs under `meshes/<mesh>/renamed.lock`, so two panels reloading at
once cannot each take one of a pair.

**A print-mode run's session** (`claude -p`, `agy -p`, `codex exec`) ends with the run instead of
going offline, so it leaves no card. Only one this run made, while connected, with nothing unread,
held, boxed, parked or left at the relay, no room and no lease; never one given a session key or a
valid `WIM_NAME`, whatever its name is by then. It lets a housekeeping pass under way finish (for up
to 2 seconds), takes in no more messages, writes the ones it has, looks, and only then says goodbye.
When any of that is in doubt it goes offline as any other session does.

Every way to take a session back (its session key, the two rules above, a claim) goes by the state read once the session's lock is held,
never by the read that found it: its last holder can have sent one more message since, and a message
number used twice makes the receiver drop the second message. A state file whose read fails opens
nothing. One that is damaged (not JSON, or not this session's state) counts as none, so it stops no
command that looks through the sessions.

**When session.json is lost,** gone or damaged, whoever opens the session goes on from
`session.copy.json`, by its key, its folder, a rename or a claim alike. It is the same session: its
id, secret, directory, queue, rooms, address and leases stay its own. A damaged file is kept as
`session.json.damaged`, and one line says what happened. Three rules hold for the two files:

- **The copy is the whole state, never a choice of fields.** One function writes both, each atomically:
  the copy first, and only when something other than `seq`, `cursor`, `spool` or `derivedUntil` changed since
  this process wrote one (each open writes one), then session.json. So a message costs no second write.
  A session that goes on from the copy is marked as derived for the full window, whatever the copy says.
- **session.json is what counts while it is whole,** but for an `ended` in the copy, also when the copy is newer (a stop between the two
  writes) or older (a run of an earlier version of wim, which writes no copy). A copy left by such a run
  is used only when session.json is lost too, and then says what was so before that run.
- **Only who holds `live.lock` goes on from the copy.** Commands that look may read it, but never write a
  state from it. The opener writes both files, with the raised count, before anything is sent.

Either file with a version field (`v`) above this version's was written by a newer one: the open is
refused, as is a decision on what that session holds, and nothing is touched. When the copy is lost too, a new session takes the key, with a secret of its
own: with the old secret the relay would hand it mail for addresses that the earlier one gave up, which it knows
nothing of, and that would be acknowledged unread. What waits for the earlier session stays at the relay until it runs out; the
new session's first notice names that address, if the relay still lists it.

What each field of session.json is after a loss, and after a stop between the two writes:

| Field | session.json lost | Stop between the copy and session.json |
|---|---|---|
| `v`, `sid`, `resume` | the copy's, always the same | the same in both |
| `name`, `asked`, `origin`, `address`, `formerly` | the copy's; the relay gives `name` and `address` again at `ready` | the older ones, as after a stop before both writes; `ready` corrects `name` and `address`. A rename is written as asked for first, in `formerly` |
| `kind`, `cwd` | the copy's; the opener's own where it gives one | set again at the next open |
| `rooms` | the copy's | the older list. A join is written before the relay is asked and a leave after its answer, so the list has every room the relay has this session in |
| `leases`, `leaseUntil` | the copy's | the older ones, checked with the relay at `ready` |
| `claims` | the copy's | that claim is not in `wim status` |
| `ended` | the copy's: a new session | ended, by the copy alone when its `resume` is the same: an end is for good |
| `restored` (said at the next `ready`) | set by the opener | the copy is used again, and it is set again |
| `seq` | the time in ms, or 2^32 above the copy's if that is higher | raised once more, which receivers accept |
| `cursor` | the copy's older one; the higher of it and the relay's at `ready` | what comes again is dropped by the seen records (`seen.json` of the mesh) |
| `spool` | the highest of the copy's, `spool/cursor`, and the items in `spool/` and `relayed/` | the same |

`seq` needs only to be higher than every one used, as receivers take any higher one. The time in ms is above any
count from 1. 2^32 is more messages than a session sends between two opens. A copy whose count is within
2 x 2^32 of the largest safe integer is not used: that is after about a million losses.

No other file in the directory depends on session.json, so a loss of that leaves them as they are. Each is written
on its own, so a stop leaves it as before or as after:

| File | After a stop between it and the next write |
|---|---|
| `spool/<n>`, `spool/cursor`, `relayed/`, `pushed/` | an item is written before its record in `seen.json` and its `ack`, so after a stop between those it comes again and can be there twice, but is never lost; no number is used twice; a mark without its item is removed at the next open |
| `held/`, `dismiss/` | an item is in the spool before it leaves `held/`: the next pass finds it there and delivers it once; a mark that was not carried out is carried out then |
| `history.jsonl` | may lack the last line of what the spool has |
| `watches.json`, `tasks.json`, `sent-tasks.json`, `ci-parked.json`, `breaker.json` | read at the next open, and compared with the relay or the clock there |
| `behind/` | messages that wait for a newer roster, acknowledged once they are here; looked at again at each `ready` |
| `read/`, `presence`, `work.json`, `said.json`, `poll.json`, `hook-announced.json`, `codex-*.json` | hints: the next writer puts them right, at worst one wake or line more |
| `files/` | a file without its item is a leftover |
| `control/`, `handover` | a request whose answer is missing is reported as of unknown outcome |
| `live.lock`, `offline.lock` | the next process finds its owner dead and takes it over |

**A claim** takes over an offline name from any directory, and only when asked for: `--take` beside
`--as <name>`, `WIM_TAKE=1` beside `WIM_NAME` (for `wim mcp`, too), or the MCP `rename` tool's
`take` parameter, which the person confirms first. Without it, `rename` to a name an offline
session holds is still refused with `name_taken`, with a hint that names `take`: a session never
falls into another role's queue by accident. Once the relay has forgotten that session (after 24
hours with nothing queued) the name is free there, but its unread and held items are still on this
device, so `rename` without `take` is refused the same way while any are left, and with `take` it
is a claim of that session, which brings them. A claim finds the session on this device whose saved
name is that name, not ended, of the same kind (the rule for terminal commands below holds for
claims too) and with a free liveness lock, and reconnects with its sid and resume secret, so the relay hands over its queue, rooms,
leases (same fencing token), cards and receipts by proof, and its held items, breaker state,
history and tasks come with its directory. The lock is the gate: while a live process holds the
name, or only a session of another kind has it, the claim is refused with the reason, never
answered with `name-N` and never by replacing a live connection; of two processes that race for
one name, exactly one takes its lock and the other is refused. A claim comes before a session key,
which is then mapped to the session taken over. The session the claim replaces (the `rename`
tool's, or one `hello` would give up) ends for good when it holds nothing (nothing sent, unread or
held, no room, no lease), else it stays offline like any other. After a claim the session gets one
notice: the address taken over and how many unread messages, held items and leases came with it.
The count waits on a `lease.list` request sent after `ready`: this relies on the relay answering a
request only after it has flushed the queue it sends on `ready` (both relays do), so every
queued message is spooled before it is counted; the answer also gives the lease count.
Held items stay the person's to approve or refuse. Because a peer's text can prompt an agent to
claim, the `rename` tool's `take` asks the person, through the agent's client and not the model
(an MCP elicitation form, five minutes to answer): only a yes there goes on, and a client that
cannot ask gets a refusal that names `WIM_NAME` and `WIM_TAKE=1`. Every claim is
recorded in the taken-over session's `session.json` (`claims`: when, the address, and the
claiming process's working directory, kept 24 hours); `wim status` and `wim doctor` list the
takeovers of the last 24 hours per mesh ("release@laptop was taken over 12 min ago by a session in
/src/app"). A name the state directory has no record of
(another `WIM_HOME`) cannot be claimed. A role that moves between machines needs more than a claim,
since names are per device: by convention its holder joins a room (`#release`) and takes a lease
(`role:release`), and senders address the room. A room gives no exclusivity (every member gets
the work, and every member's session sends its own receipts), a lease is advisory and lapses at
its TTL, and a send to a room with no members is not delivered live (room history keeps it, and
history is never a task to act on). Whenever the relay assigns a session another address than the one it had (or, for a
new session, asked for), the client writes it one `notice` for the agent: "this session's address
is distronode-2@laptop, not distronode@laptop: another session on this device holds that name. Give
peers distronode-2@laptop; messages sent to distronode@laptop do not reach this session." `/wim
status` shows the current address. A terminal command (`wim inbox`, `wim send`, `wim watch`) never takes a `name-N`
that way when the name belongs to a session of another kind on this device (a Claude Code tab,
say): it refuses, naming that session, since the name's messages go to it. The session it made
stays offline under the name it got, as [History](#history) says for a name another terminal session has. `wim mcp` takes its session offline (`bye { ended: false }`, not `ended: true`) when stdin closes,
on SIGINT, SIGTERM or SIGHUP, and when its parent process goes away (checked every 5 seconds). A
closed Claude Code tab can be resumed (`claude --continue`, `claude --resume`), so its session is
kept like any offline one:

- For 24 hours after the tab closed (longer only while messages sent within 24 hours are still
  queued) the relay holds its name: sends to it answer `queued`, not `ended`, and other sessions
  on the device that ask for the name get `name-2`.
- The resumed conversation takes the session back through its Claude session id, with its name,
  the queued messages, its rooms and its history.
- A new conversation opened in the same folder under the same name takes it over by the
  same-project rule above, queue included, so what was sent to the closed tab reaches the new
  one. If the old conversation is resumed while the new one holds the session, it gets
  `name-2` and a notice saying so.
- Leases the closed tab held are not released at close; they lapse at their TTL.
- After 24 hours with nothing queued the relay forgets the session, and the name is free.

## The signer (`wim signer`)

Optional, and off until `wim signer encrypt`. The ssh-agent model: one process per device holds the
device keys and the data key that seals prekey secrets, and sessions ask it for every operation
that needs a secret key. What it does and does not protect is SECURITY-MODEL section 5.8.

- `wim signer encrypt` encrypts `device.json` (version 2), seals every mesh's prekey secrets and sets
  `require_signer`. A session already running keeps the plaintext keys it read; once it reads a
  sealed prekey it cannot open, it acknowledges nothing more on that connection and says once that
  it needs a restart, and the relay delivers those messages again to the restarted session. The
  prekey files are all read first, so one that cannot be read changes nothing. Then the key file is
  replaced by one atomic rename, before any prekey is sealed: it holds the key they are sealed with, so
  none is ever sealed with a key that is not on disk. After an interruption a second encrypt with the
  same passphrase finishes it; until then a prekey left in the clear still works, and the signer seals
  it on the next schedule. A session that read sealed
  prekeys before a `decrypt` and a new `encrypt` (a new data key) reads the file again when a box
  does not open, and opens it then.
  `wim signer decrypt` (signer stopped) reads every prekey file and opens every sealed prekey before it
  writes one, and writes the key file last, so a second decrypt finishes one that was interrupted. A
  secret that does not open, of a prekey still in its time, is dropped only after a yes: the command
  says how many, and without an answer it changes nothing. It also clears `require_signer`.
  An encrypt, a decrypt and the last steps of a signer start run one at a time, under `agent/start.lock`,
  and read the key file once they hold it. A second encrypt then says that the device is already
  encrypted, a second decrypt that it is not encrypted, and one that waited 10 seconds that another
  command is using the keys. A signer whose key file changed while it was starting does not run.
- `wim signer start` asks for the passphrase and starts `wim signer serve` detached from the
  terminal; the child reads the passphrase on stdin and prints `ready <pid> <endpoint>` or
  `error <why>`. Detached, it keeps running after the terminal or VS Code closes, and ends at log
  out, restart or `wim signer stop`; the command says so, and `wim signer status` says where to
  start one when none runs. The passphrase comes from the person's interactive terminal (no
  agent's variable set), or from `--passphrase-stdin` (a service manager, CI), `--ask-gui` (a
  native dialog: osascript, zenity or kdialog, the Windows PowerShell credential dialog; `start`
  asks again up to three times while it does not open the key file) or `--keyring` (opt-in, below).
  Under an agent's variables those three are refused unless `--allow-agent-passphrase` is given,
  which warns on stderr and proceeds: an agent that can read the passphrase's source can decrypt
  the keys (SECURITY-MODEL 5.8). It checks for a running signer and binds under `agent/start.lock`, so two starts
  never both bind. On Windows each start writes a new pipe token to `agent/pipe` and a clean stop
  removes it. Every command checks that what answers proves itself (a locked signer does too), and
  `start` takes the place of something that cannot.
  `--foreground` runs it in the command itself, for systemd, launchd or CI. Nothing starts it
  unless the person sets that up: the passphrase needs the person, and a signer started from an
  agent's session would be that agent's descendant, which an OS may let it debug.
- `wim signer autostart enable` installs a login item for the state directory (pinned as
  `WIM_HOME`) that runs `wim signer start --foreground --ask-gui` at each log in: a launchd agent
  (`~/Library/LaunchAgents/worldinmotion.signer.<id>.plist`), an XDG autostart entry
  (`$XDG_CONFIG_HOME/autostart/worldinmotion-signer-<id>.desktop`; XDG rather than a systemd user
  unit, because the dialog needs the desktop session's display), or a Windows logon task
  (`worldinmotion signer <id>`, created by `schtasks` from a task definition, no time limit, run
  through a hidden Windows PowerShell). `<id>` is 16 hex characters of the state directory's
  SHA-256. What the item prints, errors included, is appended to `agent/autostart.log` (launchd's
  `StandardOutPath` and `StandardErrorPath`; `sh` in the XDG entry; PowerShell's `*>>` in the
  task), so a start that fails before the signer runs says why. The person types the passphrase
  into a dialog the login session started. It installs
  only; `wim signer start` starts one now. `disable`, and `enable` without `--keyring`, remove any
  stored passphrase (`disable` the item too);
  `status` says whether one is installed and where it gets the passphrase.
  `enable --keyring` (only at the person's own terminal) stores the passphrase, checked against
  the key file and hex-encoded, in the macOS login keychain (an item trusting no application, so
  every read prompts) or libsecret (`secret-tool`, after a warning and a typed `yes`: any process
  of the user can read it while the keyring is unlocked), and the item then runs `--keyring`
  instead of `--ask-gui`. Not offered on Windows. SECURITY-MODEL 5.8 has the trade-offs.
- `wim signer status`, `lock` and `stop` talk to the running signer. A lock is for good: `wim signer
  unlock` reads the passphrase, checks it against the key file, asks the locked signer to stop
  and starts a new one (`--foreground` as for `start`). The passphrase never goes over the socket,
  and the command sends nothing more to something that still answers after `stop`.
- A session's device: a plaintext key file gives a keyring in the process, as before (refused when
  `require_signer` is set or `WIM_REQUIRE_SIGNER=1`). An encrypted one gives a keyring that calls
  the signer; with no signer, or a locked one, the command says which `wim signer` command to run.
- The socket speaks JSON lines: `{ "i", "op", "a" }`, answered `{ "i", "r" }` or
  `{ "i", "e": { "code", "message" } }`.
- `hello`: the client sends a nonce and an X25519 key. The signer, locked or not, answers with
  what it is (`id`, `name`, `signPub`, `boxPub`, `locked`, `pid`), its own X25519 key, its run
  key's certificate, and the run key's signature over `wim-agent/2 hello\n`, the nonce, both
  X25519 keys and those fields in canonical JSON: nothing the client acts on travels unsigned.
  The certificate is the device key's signature over `wim-agent/2 signer\n` and the canonical
  `{ pub, locked, issued, expires, pid }`; it holds for 24 hours. An unlocked signer issues a new
  run key at 12 hours, or at once when its certificate is from the clock's future (a clock set
  back); `lock` issues a locked one before the device key goes, and a locked signer
  stops when that runs out. The client checks the certificate against the key file's public part,
  that it is current and matches the hello's `locked` and `pid`, and the signature; it sends
  nothing more to what fails. From then on each line on that connection is `{ "x" }`, the JSON
  sealed with ChaCha20-Poly1305 under keys both sides derive with HKDF from the exchange, a
  counter as nonce each way. A connection to a signer that proved it is locked carries only
  `status`, `lock` and `stop`.
- The other operations: `status`, `sign` (auth, send, roster, join; only objects that name this
  device; `auth` and `send` only with an `at` within 5 minutes of the signer's clock; never a
  prekey), `seal`, `open` (scheme 1), `open2` (scheme 2, with the sealed prekey entry; refused past
  its deletion time), `prekey` (makes one, dated within 5 minutes of the signer's clock: public
  half and sealed secret), `adopt` (seals a clear prekey secret of this device's), `decide` (from 0.2.0: `{ mesh, verdict:
  "approve" | "refuse" | "resume", ids (at most 1000; a client asks for more in parts), peer? (a session address whose device is in the roster), code (six digits the asking process shows) }`; the signer reads those held items from the state
  directory, shows them and the code to the person in its own terminal or dialog, one request at a time, and on
  a yes answers `{ decision }`, signed with the device key over `wim-agent/2 held-decision\n` and
  the canonical `{ v: 1, device, mesh, verdict, peer?, items: [{ id, digest }], at, n }`, each
  digest the SHA-256 of the item's canonical JSON as read; refused when the person declines, when
  none is held, when another decision is being asked, or when the signer has no way to ask:
  SECURITY-MODEL 7.2; with verdict `approver` or `asker` and a device's name as `peer` it answers
  `{ approval }`, a record of `approvals.json`; with `passphrase-on` or `passphrase-off` the signer
  asks for the passphrase, writes `device.json` anew with or without `approve`, and answers
  `{ passphrase }`), `permit` (`{ request }`, another device's tool call
  as SPEC section 12 defines a permit request; requests wait in order, one is shown at a time, and
  the answer is `{ verdict: "allow" | "deny", decision }`, the signed decision, or `{ verdict:
  "later" }`: SECURITY-MODEL 7.11), `approvals` (`{ mesh }`: who counts in `approvals.json`, `{ approver?,
  askers, passphrase }`, with no record older than one the signer has seen, and whether a yes here takes
  the passphrase), `withdraw` (`{ mesh, role, id }`: signs the
  end of one of those choices, without asking), `lock` (answers
  `{ was }`, whether it was locked already, sealed: `wim signer lock` reports that, never the
  hello's flag), `stop` (the signer stops listening before it answers, then closes every connection
  without waiting for its client). Before answering any request, and every 2 seconds, the signer
  checks that its endpoint still names its own socket (device and inode); if not, it locks and
  stops. Key operations are rate limited (100 a second, burst 1000). Requests on one connection
  are answered in order, and a client keeps each connection's calls to itself, so a connection
  that closes late fails only its own.
- A signer that is locked or gone makes a send fail with the reason. A delivered message that
  cannot be handled is not acknowledged, and nothing later on that connection is acknowledged (acks are
  cumulative) or taken (a later message of the same sender would make the redelivered one look like a repeat); a frame is only ever acked on the connection it came on.
  - The signer could not answer (locked, gone, slow), or what answers is not the signer: the
    session drops the connection at once; the next one authenticates once the signer answers,
    and the relay delivers everything after the last ack again. Never given up on.
  - A local fault (`ENOSPC`, `EDQUOT`, `EIO`, `EROFS`, `EACCES`, `EPERM`, `EBUSY`, `EMFILE`,
    `ENFILE`, `EAGAIN`, `ENOTDIR`, `EISDIR`, `ENOENT`, `ELOOP`): the session drops the connection after a backoff (1 s, doubling to 5
    minutes, back to 1 s at the next ack), so the frame comes again. Never given up on.
  - Anything else, the frame's own (including the signer's `refused` or `bad_request` for it):
    the same backoff, and on its third failure the frame is let go with a log line, so one bad
    frame cannot stall the cursor for good.
  - A parked message that fails when retried stays parked for the next retry (each ready, each
    roster change, and each housekeeping pass after a local fault). A failure of its own never counts
    against another frame. A new message is checked only once every parked one was looked at under the
    newest roster, whatever ended the last retry. A retry takes the oldest first, and those of one sender session by their `seq`,
    as an id may be older than its place. It judges them all under one roster: when a newer one comes
    meanwhile, it starts again from the oldest, four times at most, and it asks the relay once for all. So a local fault ends the retry there, and a new message meets it too (not
    acknowledged, delivered again): taken first, it would have the parked ones of its sender refused
    for a `seq` that is not new.
- **Mail from before a rename.** The relay answers a rename at once, while mail for the old name may still be
  queued, on its way or waiting here to be checked. So the session keeps the addresses it had
  (`formerly` in `session.json`, at most 16, each for as long as a message can still be fresh) and takes a
  message, or a CI notice, that names one and was sent before the address was given up. The same holds
  when a `ready` gives it another name. An address it asked for in a rename is one of them from before the
  relay is asked until that refuses it (a seventeenth, if need be): with no answer, the relay may have done it. The next `ready` says
  which name the session has. A 2.x relay then gives the old one back; mail it took for the other still arrives.
- **A join, a leave, a rename or a question for the session's own row that is not answered in time** ends the
  connection at once. The relay's answers do not say which request they are for, so a late one would be taken
  for the next one's. The next connection comes at once, and after that later each time, as for a relay that cannot be reached.
- **A file whose reads fail** (or the folder of the parked messages) is never taken as an empty one. In the spool, the list of unread items ends
  before it, so nothing is taken past it, and it is neither deleted nor receipted; a parked one ends the
  retry. Housekeeping looks again at each pass. After 10 minutes in which every read failed it is given
  up, once, so it does not hold back later mail for ever. The time counts from the first failed read, on a
  clock that setting the time does not move, and is kept in the process: a restart starts it again, and a
  read that works ends it.
  - The session's log (stderr of `wim mcp`, `wim watch`) then has one line that starts with "wim: gave up
    on" and names the file. Nothing else tells the person.
  - A signed decision waits in the same way while a held message it covers cannot be read. Given up, it is
    carried out for the others; that message stays held, to be decided again.
  - While a spool file cannot be read, it may be a held item that was delivered just before a stop. So nothing
    held is released, the log says so once, and a signed approval or resume, a mark, a resume another command left
    and the release after a cool-down all wait for it unused. An item that the spool, the relayed box or its mark
    shows as delivered is taken out of `held/`, by its name, also when its own file cannot be read.
  - An unread item is moved to the relayed box. `inbox` returns it from there if it can be read later; it
    starts no turn, and its sender gets no `delivered`.
  - A parked message stays where it is. Once a later message of the same sender is taken, it is refused if
    it can ever be read, for its `seq`. This is the one case left in which an acknowledged message is lost
    to a failed read.

## The MCP server (`wim mcp`)

One process per agent session, started by the agent over stdio. It connects to the mesh named by
`WIM_MESH` (or the only mesh), with session name `WIM_NAME` or the working directory's base name,
and `kind` from `--kind`, else `WIM_KIND` (default `mcp`; the Claude Code plugin passes
`--kind claude-code`).

Tools (few and short, to keep the per-request cost down):

| tool | input | does |
|---|---|---|
| `peers` | `{ all?, probe?, timeout_s? }` | lists the other sessions: address, kind, status (`idle`, `busy`, `offline`, or `standby` for one that checks in at a regular interval, SPEC section 17), rooms. One line each, after a first line with this session's own address, which the relay leaves out of the list (marked not confirmed until the relay has given it; also when the list cannot be read). Long-offline sessions without a card, and sessions the person forgot on this device, are left out unless `all` (which marks a forgotten one `forgotten`). With `probe`, a roll call (SPEC section 12): each listed session answered (with the round trip), silent (did not answer within `timeout_s`, 1 to 15, default 5) or unknown (with why); one send, at most one probe every 10 s, and no turn starts. `timeout_s` goes with `probe`. |
| `send` | `{ to, text?, reply_to?, notify_when_idle? }` | sends a message. `to` is an address, `#room`, `*`, or a list. Returns the per-recipient status, and `standby_note` when a `queued` recipient checks in at a regular interval: which one and how often. With `notify_when_idle`, also arms one idle notice per `name@device` (SPEC section 8) and returns `watching: [{ to, until }]`, with `watch_note` for what was not armed (a room, `*`, past 16 open watches, or a watch that could not be recorded); with no `text` (or empty text) it only arms. `text` is required otherwise. |
| `ask` | `{ to, task, timeout_s? }` | sends a `task` and waits (up to `timeout_s`, default 110, max 300) for its `result`; returns the result, or `pending` with the task id so the agent can pick the result up later from `inbox`. The result is framed as `inbox` would frame it (relayed or derived text says so and only informs, and then starts the derived window). |
| `reply` | `{ task_id, status?, text }` | answers a task, message or file you received, by its id. For a task it sends the `result`, and `status` (`done`, `failed`, `declined` or `timeout`) is required; for a message or file it sends a message with `reply_to` set to that id, and ignores `status`. Any other id is refused. |
| `inbox` | `{ peek? }` | returns unread items (messages, tasks, results, files) and marks them read unless `peek`. For agents without push delivery. |
| `wait` | `{ timeout_s? }` | blocks until the next item arrives (default 110 s, at most 300 s), then returns it, sending MCP progress notifications while it waits. |
| `rooms` | `{ action: "join" \| "leave" \| "list" \| "history", room?, limit? }` | room membership and history. |
| `lease` | `{ action: "acquire" \| "renew" \| "release" \| "list", name?, ttl_s?, wait? }` | advisory locks. `name` is the plain lease name; the client hashes it. |
| `send_file` | `{ to, path, caption? }` | encrypts and uploads a file (at most 25 MiB), then sends the `file` message. |
| `history` | `{ peer?, limit?, before? }` | past items, newest last (see History). |
| `rename` | `{ name }` | changes this session's name. |

Waits default to 110 seconds because agents treat long tool calls differently: Claude Code moves
an MCP call still running after 120 seconds into a background task, and Antigravity ends one at
180 seconds unless its configuration raises `timeoutSeconds`. Clients that can be woken another
way (the Claude Code plugin, channels) never need `wait`.

In Claude Code, a tab's subagents and teammates reach the client through the tab's own server,
under the tab's address, so whatever they take is gone from the main conversation the plugin
delivers to. The plugin's mod therefore refuses `wait`, and `inbox` without `peek: true`, on any
call that carries an `agentId` (a subagent's or teammate's loop); the other tools, `ask` among
them, run there as usual (#282).

Every item the agent reads is rendered with `frameForAgent` (SPEC section 6a). Outbound text goes
through `findSecrets` first; a match refuses the send and names the pattern, never the value,
and says that only the person can send it anyway, by running `wim send <to> <text...>
--allow-secret` themselves in a terminal they opened (SECURITY-MODEL 7.4).

`send` returns `{ id, results: [{ to, status }] }` (the relay's `sent` statuses), or an error result
naming the reason when the secrets check or a limit refuses it. `peers` returns one line per peer,
address first.

The plugin's own calls go through one internal tool, `_internal { op, args?, token? }`, described
as "Internal to the worldinmotion plugin. Do not call." and offered only with kind `claude-code`
(Claude Code cannot hide a tool from the model, so there is one, and the plugin's `tool.check`
refuses it to the model). `hello` returns a random `token`, once per process; every other op but
`status` and `permit` must carry it, and a second `hello` must carry it too. `status` answers without it, because
a tab whose handshake failed has no token and `status` is what says why; it reads only facts the
person may see (addresses, states, paths). Each op answers JSON (structuredContent, or one text
block of JSON):

| op | args | output |
|---|---|---|
| `hello` | `{ claudeSessionId, mode? }` (`mode`: the permission mode, left out when Claude Code serves none) | `{ spool, sid, address, token, held, dismiss }`, where `held` and `dismiss` are the absolute paths of the session's mark directories (below). While no session can open yet for a reason that clears on its own (the signer is not running or is locked, or the device has no keys or no mesh yet), `{ pending: true, problem, link, token }`: the server keeps asking every 5 s, and once a session opens it maps this Claude session to it and writes `link` (an absolute path under `<state dir>/links/`) with the same fields as a linked answer; if the problem turns into one that stands, or the session fails to open (the next call tries again), it writes `{ problem }` there instead. A repeat `hello` carries the token of the pending answer. Any other problem is an error result |
| `mode` | `{ mode }` | `{ ok: true }`: the permission mode, told at each turn's start and when the person changes it |
| `peers` | `{ forPane? }` | `{ peers: [{ address, kind, status, rooms, cwd?, branch?, client? }] }` (card fields and `client` of untrusted devices only with `forPane`; sessions the person forgot are left out) |
| `route` | `{ to }` | `{ mesh, policy }`: whether `to` is a mesh address, and its device's policy (`deliver` for a room only when every device is) |
| `held` | `{}` | `{ held: [{ id, from, kind, at, preview }] }` |
| `confirm` | `{ ids }` | `{ approved: [id] }`: has Claude Code ask the person, in its own form, whether to approve these held items, and approves on a yes those that did not change meanwhile. The form has each item's text, at most 4,000 characters of it with the cut said, and items that do not fit one form together are asked about in several. Refused when the keys are in the signer, whose decision it takes then. For a task held because the session does not ask (SECURITY-MODEL section 7.2); the model cannot answer the form |
| `leases` | `{}` | `{ leases: [{ name, holder, expires_at }] }` (`expires_at` in ms; `name` is the plain name when this device knows it, else the key) |
| `board` | `{ columns? }` (how many a row's words get) | `{ need, rows: [{ address, device, kind, state, says, words, needs_person, folder?, branch? }], devices: [{ device, busy }], scope }`: the board in finished words, from the same function and in the same order as `wim board`, for the pane, which only draws it. It reads files and what the session already knows of its peers, and asks the relay nothing |
| `status` | `{}` | `{ address, device, mesh, relay, signer, held, state_dir, state_dir_why }` for an open session (`relay` is `connected` or `connecting`; `signer` says whether the keys are in the signer), else `{ problem, state_dir, state_dir_why }`. `/wim status` prints it |
| `permit` | `{ tool, input, cwd }` (`input`: the tool's input as JSON text) | the output of a `PermissionRequest` hook: `{ hookSpecificOutput: { hookEventName, decision } }` once the person decided at the device they chose, else `{}`, which decides nothing. Called by the plugin's hook in `hooks.json`, not by the mod, so it carries no token; it answers only about the call it is given |
| `permit-done` | `{ tool, input }` | `{ ok: true }`: that call was decided here, so the open request for it is closed at the other device; of several same calls, none is before all of them were decided |
| (no op) | | Every other decision of the person is never an op: the plugin's pane writes an empty mark file, and the session applies it on its next housekeeping pass: `<held>/<id>.approve` releases the item, `<held>/<id>.refuse` drops it, `<held>/<id>.resume` releases it and lifts the breaker's pause on its device with what that pause held, and `<dismiss>/<id>.dismiss` is done with a relayed item. None of them releases a task held because the session does not ask. Only regular files named exactly `<ULID>` and one of these suffixes count; links are ignored |

## Inbound policy

Per sender device id: `deliver`, `hold` or `refuse`, stored in `mesh.json`. Defaults: a device the
person trusts (`wim devices trust <name>`) is `deliver`; any other device is `hold`.
A held item waits in `held/` with a receipt `held`; the person approves (the pane, `wim held
approve <id>`, or many at once with `--from <session@device>`, `--from <device>` or `--all`) and it
moves to the spool. A task from a trusted device is held too (reason `assignment`) when the session's
agent does not ask before it acts, or the client does not know whether it does (no mode, or one it
does not know, was reported); that one takes the person's yes in the form Claude Code
shows after Approve in the pane (the `confirm` op) or, with the keys in the signer, a decision the
signer signed, never a mark file (SECURITY-MODEL section 7.2). No message can change policy. A
session looks again at its policy holds when it starts, whenever `mesh.json`'s policy changes, and every minute (`MeshSession` `reviewHeld`): what
the policy now delivers goes to the spool, through the breaker's hourly limits, and what it now
refuses is dropped. Held feed lines (relayed `msg`s that answer nothing, held by policy or by the
loop breaker) are dropped once older than
`heldFeeds.maxAgeHours` (24) or once `heldFeeds.keep` (20) newer ones of the same sender session
wait (`feeds.ts`); `wim held list` does the same for sessions no process runs (`expireOffline`).
This device's own policy is `deliver` for its sessions' own messages whatever is written; only
`deliver-relayed` (`wim devices trust <this device> --relayed`) changes it, delivering the text
they relay too.

## The board

`wim board`, the `work` object of `wim events` and the Board group in VS Code show what each agent
session on this computer does ([board.md](board.md)). `work.ts` holds the files and the one function
that turns them into what is shown, so every view says the same.

- **Two files, one writer each.** `work.json` is the agent's hooks' (the plugin, `wim hook`, `wim run`),
  `said.json` is the `board` tool's (`wim mcp`). Neither needs a lock, and no writer can undo the
  other's. Both are 0600 in the session's directory, and `wim mcp` makes `work.json` when it opens the
  session, so a session with that file is an agent's, and one of a terminal, a bot or a UI is not a row.
- **What `work.json` holds:** `{ v: 1, state, why?, doing?, since, seen, turn?, person?, beats? }`. `state` is
  `working`, `needs_you`, `waiting`, `idle`, `stopped` or `unknown`; `why` is one word of a fixed list
  (a permission, a question, a plan; a job, a wake; an error, a limit, a refusal, an interruption);
  `doing` one of `command`, `edit`, `read`, `web`, `agents`, `tool`, `think`; the rest are times: since
  when, the last sign of life, when the latest turn began, and when the person's latest turn began.
  `beats` says that the writer reports signs of life during a turn. Never a command, a path, a tool's
  name, a prompt or any text of the conversation. A file that does not read as exactly this counts as
  none. `wim mcp` and the plugin carry the two turn times over when a session is taken back, so a line the
  person answered stays answered, and one they did not still asks.
- **What `said.json` holds:** `{ v: 1, text, at, needs_you? }`, the text at most 120 characters on one line,
  after the secret filter a message goes through.
- **When it is written.** A change of state at once; a sign of life in between at most every 10 seconds.
- **What is worked out when it is read**, by the reader's clock: `offline` when no live process holds the
  session; `no_news` for a turn with `beats` that gave no sign of life for 10 minutes, 30 while a command
  runs; `unknown` for one without `beats` after 10 minutes, since silence says nothing there;
  `waiting` for another session while a `task` this session sent in the last 2 hours has no
  result (`sent-tasks.json`, where the result's arrival is noted as `answered`); `needs_you` while the
  agent's line says so and the person has started no turn since; and `earlier` for a line older than
  the latest turn.
- **The agent's words are marked as its own.** Every view writes `Agent says "..."`, with quotes in the line
  escaped, so a line cannot pass for a reason the board worked out. `wim board` cuts the quoted part to the
  terminal's width and keeps the age, or leaves it out where fewer than 10 columns remain for it; `--json` has it whole.
- **The record of sent tasks** has one writer at a time (`changeSentTasks`): a task goes out while
  another's result comes in. A task the relay refused, or that no session took, leaves it, unless the
  connection dropped and it was sent again: the first try may have arrived. A record that cannot be read
  is never written over: a new task is refused before it leaves, and one that left is not reported as failed.
  A single damaged entry is left out and goes with the next change; its result is marked as unsolicited.
- **`wim events` reads only the sessions the relay lists**, since a directory is kept for every session
  this computer ever had, and after everything else in a pass. A UI says with `board-look` whether the
  person sees the board; while none does, the files are read every 5 seconds instead of at each pass.
- **No guess.** An agent with a turn-end hook only (Antigravity), or one whose turn-start entry is not
  installed, is `unknown` after a turn end too: nothing would say that the next turn began.
- **Asking for the line** is one setting of the person's, `board.json` in the state directory
  (`{ v: 1, lines, language?, slots? }`, locked writes; `wim board on` and `off`, refused in an agent's shell). `wim mcp` reads it
  once, as it starts, and offers `board` only then. A file it cannot read counts as off. The
  reminder after 5 minutes of a turn is a fixed text the plugin adds to a tool's result (`tool.call`
  `context`): it reaches the model inside that turn or not at all, and can start none.
- **Events of Claude Code.** The plugin uses only events its oldest supported Claude Code (2.1.321) has: a
  release that lacks an event does not load a mod whose source names it, not even behind a check of
  the version. `classic.Stop` says what is still due after a turn, and `classic.StopFailure` that a
  limit ended it; both are in 2.1.321. `tool.run`, which says that an approved call begins, is not:
  so a prompt about a helper agent's call shows as open until that call ends.

**Other devices.** Sharing is a decision for one mesh, since the question names that mesh's devices: it is in
`board-share.json` in the mesh's directory (`{ v: 1, share }`; `wim board share on|off`, the person's, asked first).
`board.json` holds `slots` by device id. A session reads its mesh's file before each card
(`SessionOptions.sharesWork`), then `mesh.json` again: where the sharing file cannot be read or understood, no card goes out at all
(the one without sharing is for every device, with folder and branch), the next pass tries again, and the person is
told once. With sharing on and `share_cards` not `false`, `cardWork` puts the line in the card's `title` and the state in `work` (SPEC section 17),
and the card gets boxes for this device and those whose policy is `deliver` alone. `deliver-relayed` is not among
them: such a device passes on text from bots and CI, and the requirement names `deliver`.
A card is compared without its last sign of life and activity; those alone send it again every 5 minutes of a
turn. The reader (`theirWork`) goes by the relay's presence first, also for `idle` after a card that still says
`unknown` with no reason, when the session reported that itself since (`presence`), and `MeshSession` drops what an older
card said when a newer one, verified, cannot be opened. An awaited session's address is not put in the
card. A line's `earlier` is known to a reader only while a turn runs, since the card has no field for
when the latest turn began.

`wim board` opens a session for that only when the mesh has another device, waits at most 5 seconds for the
relay, and ends the session for good afterwards. With `--watch` it reads the mesh's devices again once a minute, asks
the relay again if that failed, and
leaves the other devices' rows out while the connection is down, since they are of the past. An agent that
runs it, or `wim events`, sees the cards of trusted devices only, as with the `peers` tool.

## What peers see of a session

Every session publishes a peer card (SPEC section 17) that every mesh member sees in its peer
listings: by default the working directory's base name and the git branch, for example
`cwd=billing branch=fix-refunds`. Cards are end-to-end encrypted to the mesh's devices, so the
relay cannot read them, but every member can. `share_cards` in `mesh.json` sets what is shared:
`true` (the default, base name and branch), `"full"` (the whole path) or `false` (a card with no
labels). One-off CLI commands publish no labels either. Every session still sends a card, because
its header carries the device's current prekey (SPEC section 6b); a card with no labels shows
nothing in listings. A card can also name the client that runs the session (`client`: program and
version). This release reads and shows it and no command sends it, since clients up to 2.3 drop the
labels of a card that carries it: `SessionOptions.client` is the switch, and a later release sets
it. Logs keep less: connection lines on stderr name the relay
host and only the first four characters of the mesh id (the full URL with `WIM_DEBUG=1`).

A session also tells the sender of a direct message (`name@device`, never a room or `*`) when the
message's text was put in front of its agent: a `read` receipt (SPEC section 7), after its
`delivered`, once per message. That reveals when the agent looked. `"read_receipts": false` in
`mesh.json` stops this device's sessions sending any; to senders it then looks like an older
client. The Claude Code plugin tells the client which items it handed into a turn with an empty
`<id>.read` file in the session's `read` directory (named in the link the client hands it); the
`inbox` and `wait` tools count as reads themselves. The mark also says that a relayed item or a
quiet notice was shown, so `inbox` does not return it a second time, whether or not the device
sends receipts.

## Forgetting a session or a device

The relay lists an offline session until it forgets it (after 24 hours with nothing queued, or
later when nothing makes room for others), and a retired device's sessions can linger in every
listing for days. The person can forget one on this device: `wim peers forget <name@device>` or
`wim peers forget --device <name>`, the `forget-session` and `forget-device` requests of `wim
events` ([events.md](events.md)), and Forget Session and Forget Device in the VS Code Mesh view.
Forgetting is a hide-list on this device, in `meshes/<mesh>/forgotten.json`:

- **It is never a revocation, and nothing about it leaves the device.** No frame is sent: the relay
  keeps the session (its name, queue and rooms), the roster keeps the device, its inbound policy is
  unchanged, and other devices see nothing. A send to a forgotten session is still queued or
  routed, and what it sends arrives and is held or delivered by policy as before. History is kept:
  forgetting removes no message. Removing a device from the mesh is an admin's roster change
  (`wim devices revoke <name>`); everything that forgets a device says so, in those words.
- **A forgotten session that comes back online is listed again.** An entry holds the session's
  address, its sid when the relay gave one, and the `since` of the offline row it hid (when the
  session went offline, by the relay's clock). It hides a row only while that row is offline, with
  the same address (and the same sid, compared only when both have one), and a `since` no later
  than the entry's: the one offline period it was
  forgotten in. A session that reconnects is listed at once, and when it goes offline again it has
  a newer `since`, so it stays listed until the person forgets it again. No clock of this device is
  compared with the relay's. A session on standby (SPEC section 17) counts as online here: it would
  be listed again at its next check, so forgetting it is refused.
- **Forgetting a device** forgets each of its sessions the relay lists as offline now (those
  entries carry `device: true`), and works for a device no longer in the roster whose sessions the
  relay still lists. Its online sessions stay listed, and the answer names them. A device in the
  roster keeps its row (with its policy and role); a device that is not, and has no listed session
  left, drops out of the VS Code tree.
- **Refused:** an address the relay does not list (`not_found`), a session that is online
  (`online`), the asking process's own session (`self`), a bare name without `@device` (`input`,
  naming each address it could mean when more than one device carries it), this device or a device
  the roster and the relay's list both do not know (`self`, `not_found`). Forgetting is the
  person's: with an agent's variables (SECURITY-MODEL section 7.2's list) the CLI and the events
  request refuse it (`refused`), since an agent could hide a peer from the person. Bringing one
  back is not: `wim peers unforget <name@device | device>`, the events `unforget` request, and
  VS Code's Bring Back Forgotten Sessions... only show more.
- **Where it hides:** `wim peers`, the MCP `peers` tool, the `_internal` `peers` op (the plugin
  pane and ListAgents), and the events `snapshot` and `peer` events (a forgotten session leaves as
  `{ address, removed: true }` and comes back as a plain row). `wim peers --all` and `peers { all:
  true }` list forgotten sessions too, marked `forgotten`. Nothing that sends or routes reads the
  list: it is a view, not a block list.
- **The file.** Written atomically under a lock beside it (`forgotten.json.lock`), so the CLI,
  sessions and the events process never lose each other's changes. A forget also drops entries the
  peer list it read proves spent: another session holds the address now, or the session went
  offline again since (its `since` is newer, and a `since` only moves forward). That list may be
  one the events process cached while disconnected, so an entry whose session it lacks is not
  taken as forgotten by the relay; it is dropped once it is 30 days old. Readers read it on every listing (the events
  process on each poll, and it emits a `forgotten` event when the list changes). A damaged file
  reads as empty, everything shown, and a forget never writes over it: it fails, naming the file.

## Loop and cost breaker

Two agents that each wake on the other's message can loop forever, and every wake costs tokens.
The client counts automatic deliveries per sender device in a sliding hour (SECURITY-MODEL section
7.3). Only a device the person trusts (policy `deliver` or `deliver-relayed`, and this device's own
sessions) is counted: an item from any other device is held by inbound policy and already waits for
the person. Defaults for a new mesh: 120 wakes per peer per hour and 300 in total. A ping-pong
detector also pauses a peer early: more than 32 alternating exchanges (by default) in 10 minutes in
which every message is under 200 characters.

Past a limit, new items from that peer go to `held/` instead of the spool, each with the pause it
was held under. A `notice` tells the person which rule tripped, what it counted, its limit and when
the pause ends ("worldinmotion paused <peer>: the per-peer limit: 121 messages from <peer> in 60
minutes, limit 120; until <time>, when the client releases it and delivers up to its per-peer limit
of what it held (a trusted device's cool-down). /wim to approve, or to approve and resume it now").
The session itself gets one `notice` per pause, without a `held` count so that it reaches the agent:
the peer is paused, its messages are held and not delivered, when the pause ends, that only the
person can release them earlier (`wim held resume <peer>` in a terminal they opened themselves, or
the pane), and that the peer has not gone silent. Later holds from the paused peer raise no further
turn, so the pause cannot itself become a loop. A hold whose write fails leaves the notices for the
next hold.

Each session keeps its own breaker: the limits hold per receiving session (a device with several
sessions a peer writes to counts in each). Each writes its pauses to `breaker.json` in its
directory, with the sessions it told, the automatic releases of the last hour, the lifts still to
send, and each peer's deliveries of the last hour, so the hour's limits hold across a restart. `wim held list` shows the running
ones, `wim events` lists them in its snapshot, and a later process of the same session takes back
each pause that still holds something (one that holds nothing any more is dropped and its sessions
hear it lifted), bounded again by the clock, so a pause keeps its end and a cool-down still
releases. A cool-down that ended while no process ran is released by the next one.

The sender gets the receipt `held` for each held message, and each sending session gets one
`pause` per pause (SPEC section 12), a session that sent to a room or to `*` included; one that
cannot be sent is tried again with that session's next held message. The sending device keeps the
sessions its sessions sent to in the last hour in the mesh's `sent-to.json` (so a session that
restarted still takes a `pause`), and what a `pause` said in `paused-by.json`, for every session of
the device. When the receiving device is one its person trusts, it tells its agent once (at most
every 10 minutes per device) which rule holds its messages there, with the numbers, and until when;
for any other device the `held` row is all, so a device it holds cannot wake its agent. A `paused`
whose `until` has passed when it arrives is dropped. Until the pause ends or the peer says it was
lifted, `send`, `ask`, `reply`, `send_file` and `wim send` report that session as `held` rather than
`routed` or `queued`, with `relay` (the relay's own status) and `breaker` (the rule, `count`,
`limit`, `minutes`, `until`, `auto`); the MCP `send` result adds a `held_note`, which like the pause it comes from says what that client
reported, never that the message was not delivered (SPEC section 12). A row for a room or
`*` keeps the relay's status: one member's pause does not hold the room, and the agent hears of it
from its notice. A `lifted` is taken from any session, since it can only clear a label. Recording
the sessions sent to is bookkeeping: a failure there is logged and never fails a send the relay took.

A pause ends:

- when its cool-down ends (`cooldownMinutes`, 10 by default): the client lifts it and delivers,
  oldest first, what it held under that pause: at most `perPeerPerHour`, and no more than is left
  under `totalPerHour`, each counted as a delivery (the peer's earlier deliveries of the hour stay
  counted). The rest waits for the person, as in 0.1.8; one that cannot be delivered (a full disk)
  stays held. Nothing is delivered for a device the person stopped trusting meanwhile or one revoked
  from the mesh. The session is told how many of each. A peer that trips again within the hour of
  such a release (a restart does not reset that) is paused for the hour and waits for the person.
  So a looping peer gets at most about twice `perPeerPerHour` an hour, and all peers together at
  most `totalPerHour`;
- whenever the person resumes the peer: `wim held resume <peer>`, Resume in VS Code, or
  "Approve and resume this device" on a held item in the pane (it writes `<held>/<id>.resume`),
  or `resume` at the prompt of `wim held approve <id>` for a breaker hold. Each approves the item
  and releases everything else the breaker held from that device, in every session of this device.
  The sessions told about the pause get a `pause` saying it was lifted at the session's next pass
  (from its next process when it was resumed while not running).

The release, the person's decisions and every received message run one at a time on the session's
inbound queue, so none interleaves with another; the housekeeping pass only puts them there and
never waits on a slow frame. An item the person or a release delivered is recorded as seen, so a
copy the relay brings again (its frame was not acknowledged) is dropped. Stopping a session waits
for the pass under way and the last `breaker.json` write. A decision given while no process
runs the session (`wim held approve`, `refuse`, `resume`, the clean-up of `wim held list`) takes the session's liveness lock
while it edits its files, inside `offline.lock`, under which such commands take turns. Of two
terminals that approve one message at once, the second waits for the first and then says that it is
not held. A session that opens meanwhile waits too. While a process runs the session, the command leaves the
decision for it as a mark, as long as the message is still held. An approval stops, and the message
stays held, while a file in the spool cannot be read: it may be that message, delivered already.

`wim held list` shows each running pause first (`paused  <peer>'s device -> <session>  breaker:
<rule with its numbers>; until <time>...`), then the held items, a breaker hold with its rule.

### The `breaker` settings in mesh.json

The limits live in `mesh.json` as `breaker`, and no message can change them. The client reads
the file again for every received message, so an edit applies without a restart. This is what a
device writes when it creates, joins or recovers a mesh, and what a file with no `breaker` reads
as:

```
"breaker": { "perPeerPerHour": 120, "totalPerHour": 300, "pingPong": true, "pingPongExchanges": 32, "cooldownMinutes": 10 }
```

| field | meaning |
|---|---|
| `perPeerPerHour` | wakes from one sender device in a sliding hour before it is paused; also the most a cool-down's release delivers (and never past `totalPerHour`) |
| `totalPerHour` | wakes from all sender devices together in a sliding hour |
| `pingPong` | `false` turns the ping-pong rule off |
| `pingPongExchanges` | alternating short messages in 10 minutes past which a peer is paused |
| `cooldownMinutes` | how long a pause lasts before the client releases the peer by itself, 1 to 60 |

Every number is a positive whole number. A field missing or invalid in a written `breaker` reads as
the value every mesh.json was written with before 0.1.8 (20, 60, 8), never as the higher new
default, and a missing `cooldownMinutes` as 10; one over 60 reads as 60. A mesh.json keeps the
limits written in it, lower ones included: a file written before 0.1.8 keeps 20, 60 and 8, and the
workaround some meshes carry, `{ "perPeerPerHour": 120, "totalPerHour": 300, "pingPong": false }`,
keeps 120, 300 and no ping-pong. A file written before 0.1.9 gets only the cool-down. A key the client does not know is ignored, never refused; a `trusted` object (which drafts of
0.1.9 wrote) counts only where it is stricter, so a lowered limit in it still holds. To raise the
limits, edit `breaker` in that mesh's `mesh.json` on the receiving device, for example:

```
"breaker": { "perPeerPerHour": 300, "totalPerHour": 600, "pingPong": true, "pingPongExchanges": 64, "cooldownMinutes": 5 }
```

Each device keeps its own limits, so set them on every device whose agents should accept more.

## History

Every item delivered or sent is appended to `sessions/<sid>/history.jsonl` (0600, one JSON object
a line: direction, from or to, id, kind, at, text). Files rotate at 10 MiB and are kept 30 days.
The `history` tool (`{ peer?, limit? (default 20, max 200), before? }`) returns past items,
rendered with `frameForAgent`, so an agent can re-read a conversation after its context was
compacted. History is local only and never leaves the machine.

Receipts for what a session sent are recorded there too, as lines of their own (`{ "t": "receipt",
id, to, status, at }`, which older readers skip), when they reach the session. The relay forwards a
receipt only to a sending session that is online and drops it otherwise (SPEC section 7), so a
command that sends and goes offline (`wim send`) learns nothing unless it waits: `wim send --wait
30s` stays connected that long and prints each recipient's receipt. `held` is not the end: the
command says the message is held and keeps waiting, since the person there may approve it
(`delivered` follows) or refuse it (`refused`). It returns once every recipient has a receipt other
than `held`, or when the wait ends, saying for each what is known: a receipt, "still held", or "no
receipt yet". Exit codes: 0 when every recipient was routed or queued and no receipt says
`refused` or `expired` (still held or no receipt yet included); 1 when a recipient was not
accepted (`unknown`, say) or a receipt says `refused` or `expired`; 3 when a running `wim watch`
took the send but did not report back. While it waits it holds the
CLI session's name like any running command: only a session whose `handover` file names the
process holding `live.lock` counts as a `wim watch`, so a second `wim send` or `wim
wait-idle` meanwhile runs in a session of its own, `name-N`, instead of handing over. A peer may
answer that one at any time, so it is never ended: it stays offline under its key `send:<name>:1`, and
the next such command uses it again without reading what waits there. That key never expires, and it is
given under a lock of its own (`send-<name>.lock`): a send that cannot have it in 5 seconds fails and sends nothing. Several at once take
`send:<name>:2` and so on, so none waits for another, and no more sessions stay than ever ran at
once. The command says on stderr which address it had and how many messages wait there; `wim inbox
--as name-N` reads them, and `wim inbox` under the name itself does not: it says on stderr how many wait there, from this
device's files alone (what the relay still keeps for that offline session is not counted). `wim peers` only looks, and
ends its session when done. Meanwhile `wim watch` and `wim inbox` say the name
is busy (try again, or `--as` another name). A command looks for a live holder of its name and opens
the session in one step, under `meshes/<mesh>/open-<name>.lock`, so two that start together never make two
sessions of one name. It waits at most 5 seconds in all, for that lock and for a check of
`wim codex panel-wake`. A client before 3.0 takes no such lock, so `wim inbox`, `wim watch` and the
waker also compare the name the relay gave. A terminal command's session belongs to the name it is
given: `asked` is that name then, so no later open takes it for another one. What waits for it is for
the address it had, where the person was told to look. So one they asked `name` for that got `name-N` stays
offline under that name, since a peer may have written to it: the relay drops it after a day with
nothing queued. It is never taken for the name asked for, and the next try only asks with it whether
the name is still taken (`wim send` goes on in it, beside a terminal session), so there is one at most. While another command reads that one, the answer is
"busy", and nothing connects. The command says that the name is busy, or that
the files of the session that has it are not in this state directory. `wim history` and the
`history` tool show, for each recipient of a sent item, its furthest known state: the newest
receipt, else the relay's status when it was sent (recorded with the item as `sent`, a list of `{
to, status }`; items written by a client that predates `sent` have none and list their receipts alone).

What each status means, as the CLI, the `send` tool and the plugin word it: `routed`, handed to a
live session; `queued`, that session is offline and the relay keeps it 24 hours. Neither means
delivered or read. "Live" is the relay's view: a session whose process is frozen but whose
connection is still open stays `busy` or `idle` and gets `routed` until the relay closes the socket
(up to about 6 minutes on the Cloudflare relay; SPEC section 8, keepalives and liveness), and it
receives the message when it runs again. Receipts: `delivered`, the recipient session took the item (its client's spool
sweep, or a waiting `ask`); `held`, it waits for the approval of that device's person (`/wim` in
Claude Code, the Held view in VS Code, or `wim held approve <id>`); `refused`, that device's inbound
policy; `expired`, nothing took it within 24 hours. None means a person or an agent read it. A
`held` receipt also becomes a notice in the sending session's spool (with `heldBy`), which the
Claude Code plugin shows as a toast instead of a turn. Because the agent would otherwise go on
believing its `routed` message arrived, the first `held` receipt from a recipient also writes a
notice for the agent ("<to> is holding your message <id> for its person's approval: it is not
delivered until they approve it on that device. Tell your person; resending will not get it
through."). Later holds from that recipient say nothing more to the agent until a `delivered`
receipt from it arrives.

## Distribution

- `wim` is bundled with esbuild into one file, `wim.mjs` (Node >= 22.18), published to npm as
  `worldinmotion` (`npm install --global worldinmotion` installs it as `wim`), attached to every
  GitHub Release with its SHA-256, and the same bytes are committed as
  `packages/client/dist/wim.mjs`, which the GitHub Action runs. The Claude Code plugin carries no
  copy: it runs the npm package at exactly its own version. Every copy carries the committed crash-report address (`packages/client/crash-report-dsn.txt`) in
  place of `globalThis.__WIM_SENTRY_DSN__`, which `scripts/bundle.mjs` checks. The VS
  Code extension is `distronode.worldinmotion` on the Visual Studio Marketplace and Open VSX.
- Platforms: Linux, macOS and Windows. Platform differences (key-file permissions, which on Windows
  are ACLs and not mode bits; paths; file locking) live in one module that takes the platform as a
  parameter, so its tests cover every platform on any machine.

## The plugin contract (spool)

- On `session.start` the mod calls `_internal { op: "hello", args: { claudeSessionId } }`. The
  server answers `{ spool, sid, address, token, held, dismiss }`: the absolute spool path for this
  session, the token every later op carries, and the mark directories (see the op table above).
- The mod's own MCP calls raise no permission prompt from Claude Code 2.1.321 on (a mod's
  `$.mcp.call` is its own grant; deny rules and organisation policy still apply), and the mod's
  `tool.check` never answers `allow`: it only refuses the internal tools to the model and passes
  everything else on. The mod still makes MCP calls only inside a hook dispatch: before 2.1.321 a
  call from a timer asked the person to allow `_internal` (seen live in 2.1.312), and the timers
  read files only. So a tab never retries `hello` from a timer:
  when `hello` answers `pending`, the mod keeps the token and reads the `link` file every 250 ms
  (a file read, no MCP), and links when the server writes it. A tab that is not linked, waiting
  or not, tries `hello` again at the person's next prompt (`turn.start`, a dispatch): its server
  may have restarted, and a new one never writes the file the old one named. Every `hello` carries the last
  token the server issued the tab, kept even after a wait that ended with `{ problem }`: a server
  that issued one refuses a `hello` without it. An internal op refused for
  its token (the server restarted, so it has issued none yet) runs `hello` again and the op once
  more.
- The server writes each inbound item as `spool/<cursor zero-padded to 12 digits>.json`:
  `{ "cursor": 42, "kind": "msg" | "task" | "result" | "file" | "notice", "from": "<address>",
  "device": "<device id>", "id": "<ULID>", "at": <ms>, "rendered": "<frameForAgent output>" }`,
  with five optional fields. A `notice` is the client's own line, rendered with `frameNotice`
  instead: the line after a fixed heading, between `<<<wim-notice B>>>` and `<<<wim-end B>>>`, with
  `B` drawn at random for each. A `notice` item carries `held: <count>` when it reports messages
  waiting for approval, or `heldBy: "<address>"` when a message this session sent is held for the
  approval of that address's person (a `held` receipt); the plugin shows either as a toast and
  does not pass it to the model. A notice with none of the three flags is for the model, as
  information: the client spools every notice of its own `quiet`.
  `forPerson: true` marks a notice only the person can act on (this session must be restarted
  to use the signer): the plugin shows it as a toast and on its status line, never as a turn.
  `relayed: true` marks text the sender passed on from a bot, CI or gateway: it never starts a
  turn. An idle notice this session armed carries `watched: "<device id>"`, the device its armed
  address names, and `quiet: true` when it may not start a turn (that device is not trusted, is
  paused, or is past the breaker's limits; SECURITY-MODEL section 7.3): a quiet notice waits for
  `inbox`, `wait` or a running turn. So does the notice that a watch lapsed or was refused. Only a
  message, task, result or file, a night watch `watch` item, or a notice with `watched`, and none
  with `quiet`, may start a
  turn: the plugin, like `wim hook`, treats every other item (a notice from an older client, a kind
  it does not know or none) as quiet, as it does a relayed item: appended
  to a running turn, otherwise listed in its pane (under quiet notices), never submitted; any
  `quiet` but `false` counts. Like a relayed item, a quiet notice for the agent the cursor passed
  unread (a later item was pushed), and a notice from an older client that names no watch, is kept
  in the `relayed/` box beside the spool until `inbox` returns it; one for the person (`held`,
  `heldBy`, `forPerson`) is not. A held sender's message the person approves is spooled `quiet`. `informs: true` marks an item framed as information only; handing it to the agent starts
  the client's `derived` window, during which what the session sends is marked as derived from it. The mod hands
  each item to the session once: it claims an item (in `$.state`) before handing it over and gives
  the claim back only when that failed, so neither a failure later in a pass nor a pass still running
  from before a reload hands an item over twice. The rendered frame carries the message id.
- The mod polls `spool/` every 250 ms with `$.fs`, delivers items in order (`$.session.append`
  while the session is busy, `$.prompt.submit` while idle, after writing `busy-mesh` to the
  presence file, and not at all when that write fails: what it carried is kept, and the next
  idle poll tries again), and writes the newest delivered name to
  `spool/cursor`, never back. It starts after its own cursor or after `spool/cursor`, whichever is
  further on, so items the server's `inbox` or `wait` tool (or a channel push) already handed to the
  session are not delivered again. The server deletes items at or below the cursor and only then
  sends the receipt `delivered`.
- A turn the engine drops is not a delivery. After the person stops a turn (Esc, Stop), Claude Code
  refuses new work until their next input: `$.prompt.submit` resolves `{ drop }` and queues
  nothing, and a prompt already queued behind the running turn is dropped too. The mod keeps each
  item of a dropped turn (in `$.state`, with its message id), and `spool/cursor` stops before the
  first kept item, so the server sends no `delivered` for it or anything after it. An item that
  arrives behind a kept one waits with it, in order: the cursor cannot pass the kept one, so
  `inbox` or `wait` would hand anything past it over again. A relayed one stays in the spool,
  out of the pane, until the kept ones go (and behind an idle batch of the same pass, which may be
  dropped), because the server boxes a relayed item only once the
  cursor passes it, and a dismiss mark that arrives earlier finds nothing to remove. On
  `turn.complete` the mod hands the kept items over as one turn, as the mods API docs say to retry a
  dropped submit. A turn end before the person's next input (the interrupted turn's own) is refused
  again and the items stay kept. Each item is kept once and marked while its submit is under way,
  so two turn ends never both hand it over; one the session already took through `inbox` or `wait`
  (the server's cursor is past it) is not handed over again. A turn a hook refuses is kept the same
  way and tried once at each turn end, never from the timer.
- An item appended after the turn's last model request began is in the conversation, but no
  request of that turn read it. On `turn.complete` the mod starts a turn with `$.prompt.submit`
  that names such items by sender and id, without repeating their text (the mod tracks them in
  `$.state`), so the text reaches the session once.
- The mod writes `presence` from `turn.start`/`turn.complete` on the main loop: `idle`, `busy`, or
  `busy-mesh` for a turn a mesh item started. The server watches it, sends `presence` frames
  (`busy-mesh` is `busy` to the relay; a new `idle <n>` mark from `wim hook` is sent as `idle` even
  when the session was idle already), and marks what the session sends during a `busy-mesh` turn as
  derived. The relay fires `notify_when_idle` notices on each `idle` frame (SPEC section 8).

## Claude Code integration

- **SendMessage bridge.** A `tool.call` hook on `SendMessage` (the tool validates `to` before
  `session.send` runs, so only `tool.call` sees a `name@device` recipient; see spikes S7) takes any send whose `to` starts with `#`, or
  contains `@` and is not a local teammate (`$.agent.list()`; Claude Code teammates are addressed
  `name@team` too), sends it through the client (inside the hook, via MCP, a mod's own call, with no prompt),
  and answers `{ isDelivered }` with the relay's status. Other sends pass to the engine.
- **ListAgents.** A `tool.call` hook on `ListAgents` appends the mesh's peers to the result, marked
  `kind: worldinmotion`.
- **Pane.** `/wim` opens a pane: the board (the `board` op), the held queue with approve and refuse
  right after the sessions that need the person, the last messages, and folded: offline sessions, relayed and
  quiet items, leases, other peers. While it is open, a timer asks for the board every 3 seconds and gives an answer up after 2. A
  failed, late or old answer is never left standing: the pane says that the board cannot be read.
- **Remote approvals.** `hooks.json` has a `PermissionRequest` hook of type `mcp_tool` that calls
  `_internal` `permit`. Claude Code runs it beside its own dialog and takes the first answer; when
  the person answers here it aborts the hook on a plain no or Escape, and on neither a yes nor a no with
  words. So the mod reports every call it asked about, aborted or not, once: it sends `permit-done`
  when the call's row is drawn as running (`ui.render`; `tool.run` came only with 2.1.326), or at the
  latest when the call ends. The client (`permitask.ts`) puts the call to the session `approvals` on the chosen
  device, which `wim approvals serve` runs, and checks the signed answer. The mod's `tool.check` lets
  this one call of `_internal` through only when it has the engine's own origin for such a hook, no
  tool use id, and the tool, input and folder of a call the person is being asked about at that moment
  (`permit.ts`), which the mod takes from the engine's own `classic.PermissionRequest` event. The engine gives
  a hook's call no id, so of two prompts open at once it cannot say which one a hook runs for.
  Claude Code fills `${tool_input}` in as JSON text and does not read it again: `$&`, `${cwd}` and the
  like in a command arrive as they are. The hook's 1860 s limit is a minute longer than a request lasts.
- **Push via channels (opt-in).** With `WIM_CHANNEL=1` and Claude Code started with the
  development-channels flag, the server declares the `claude/channel` capability and pushes each
  item as a channel notification instead of using the spool.

## Hosted sessions (`wim run`)

`wim run <agent>` (`packages/client/src/run.ts`) starts an agent as an Agent Client Protocol
server and is its client, to give an idle session a turn. The agent table in `agentsetup.ts`
carries each agent's ACP command (`gemini --acp`, `agy acp`, `agent acp`, `copilot --acp
--stdio`, `codex-acp`) next to what `wim setup` writes for it.

- **The protocol layer** (`acp.ts`) is a small JSON-RPC 2.0 peer over newline-delimited stdio, with
  zod shapes for the few ACP fields the runner acts on. The ACP TypeScript SDK is not used: it is
  about 9 MB unpacked, wants a newer MCP server package than this client's as a peer dependency,
  and implements the file system and terminal methods a hosted session never offers. The peer
  reads CRLF line ends, UTF-8 split across chunks, and drops lines over 8 MiB; a line that is not
  JSON-RPC is skipped. ACP version 1 only (version 2 is still a draft upstream).
- **Setup.** `initialize` with no client capability; `session/new` with the session's working
  directory and one MCP server, named `worldinmotion<10 random hex digits>` for this run, this
  wim's `mcp` with `WIM_HOME`, `WIM_MESH`, `WIM_KIND` and `WIM_SESSION_KEY=run:<16 random bytes>`.
  An agent whose table entry has `only` (Gemini CLI: `--allowed-mcp-server-names`) is started with
  words that limit it to that server. The runner opens no relay session of its own: the
  agent's `wim mcp` does, and the runner reads that session's files.
- **Finding the session.** By the key's mapping (`claude/<hash>.json`, which `wim mcp` writes when
  it opens a keyed session), only while a live process holds the session's lock. No process
  matching, unlike the hook.
- **Waking.** The predicate, the announce record and the turn mark are shared with `wim hook` in
  `wake.ts` (`waitingIn`, `announce`, `markIdle`), so both wake for the same items, once each,
  under the same `busy-mesh`-first rule. The runner checks once a second while no prompt is in
  flight, and again at once when a turn ends. One `session/prompt` at a time; each carries only
  `wakeText`.
- **Permission requests** are answered from the request and the tool calls before it: `ownTool`
  finds a request for `inbox`, `send`, `reply` or `peers` on this run's server (Gemini CLI's
  `_meta["gemini-cli"].mcp` in the request, and the name `mcp_<server>_<tool>` in the request or
  its earlier `tool_call`; at least one claim, and every claim present agreeing, an unreadable
  name counting as a claim of something else), which is
  allowed with `allow_once`; anything else gets the `reject_once` option, else `session/cancel` and
  `cancelled`. Tool names for the person's notice come from the request or
  from the `tool_call` updates before it (at most 1024 kept), and only when they are plain
  identifiers.
- **The process.** The agent's command is looked up on `PATH` (with `PATHEXT` on Windows, where an
  npm `.cmd` shim runs through the shell with wim's fixed arguments). On POSIX it gets its own
  process group, so the terminal's Ctrl-C reaches only wim, which sends `session/cancel`, closes
  the agent's stdin, and kills it after 3 seconds (a cancelled turn gets 5). Its stderr is always
  read, so a full pipe never stalls it; the last 20 lines are shown when it exits on its own.
- **Tests** replay ACP sessions from `test/fixtures/acp/<agent>/` through an in-process fake agent,
  with a clock the test advances by hand; one test runs a real child process over real pipes.

## Other peers
- **Any MCP client** (Gemini CLI, Antigravity, Claude Desktop, Codex, Cursor): add `wim mcp` as a
  stdio MCP server; the agent uses `inbox` and `wait`. `docs/peers.md` has tested configuration for
  each.
- **`wim bot`:** see [`packages/bot`](../packages/bot/README.md).
- **CI and deploy bot:** `wim ci` polls a GitLab or GitHub project's pipelines and deployments
  with a read-only token and posts state changes into a room (default `#ci`).
- **Phone notifications:** the client sends a short, content-free line ("1 message held for
  approval") through a configured provider. The one provider is `command`, set in
  `$WIM_HOME/notify.json` as `{ "provider": "command", "command": ["<program>", "<args>..."] }`: it
  runs the program without a shell, with the text as its last argument, at most once a minute by
  default. `wim notify-test` sends a test line.
- **Alerts:** `wim alerts serve` listens (on loopback by default; beyond it only with TLS) for
  Alertmanager and Grafana webhooks (a bearer token) and Sentry's (a body signature), and sends
  each alert or alert group as one relayed message to a session or room;
  `wim alerts test` sends a synthetic pair through it. See
  [`packages/alerts`](../packages/alerts/README.md) and SECURITY-MODEL.md section 7.9.
- **Night watch:** `wim night-watch run` polls Prometheus or a JSON API, or receives Alertmanager
  and Grafana webhooks, sorts each alert by label rules, phones the person through Twilio for a
  wake (press star to acknowledge), and hands agent-confirm alerts to one session on the same
  device as a local `watch` spool item (never a wire kind), MAC'd with a key from the person's
  `wim night-watch enable`. That session's client checks and rate-limits it, then may start a
  turn. See [docs/night-watch.md](night-watch.md) and SECURITY-MODEL.md section 7.10.
  Its state directory holds `state.json`, the incidents by alert (a `held` one carries
  `heldUntil`, and a `paging` one still waiting behind another page is marked `queued`, so a
  restart exempts from a pause or snooze only a page that had started), `checkin-state.json`, the
  check-ins' record, apart so that an older watcher still reads `state.json`, and `pause.json` and
  `snoozes.json`, which only `wim night-watch pause` and `snooze` (and `resume`, `unsnooze`) write
  and the watcher only reads.
  `wim night-watch service install <config>` makes it a service of the person's own user, never
  of the system: a launch agent, `~/Library/LaunchAgents/dev.worldinmotion.night-watch.plist`
  (its output in `~/Library/Logs/wim-night-watch.log`); a systemd user unit,
  `~/.config/systemd/user/wim-night-watch.service`; or a logon scheduled task, `worldinmotion
  night watch (<user>@<domain>)` (just `(<user>)` without a `USERDOMAIN`), whose XML is written to `<stateDir>/service-task-<random>.xml`
  only while `schtasks` reads it. Each records the absolute Node.js and `wim.mjs` it runs in a mark (`wim-night-watch-service
  v1` and the command as base64 JSON) that `service status` reads back and `service uninstall`
  requires before it stops the service and removes the file or task; nothing else is kept.
- **A2A gateway:** `wim a2a` exposes mesh peers as Agent2Agent agents on a local port (agent cards
  and JSON-RPC `message/send`), and relays A2A tasks as `task` messages.
