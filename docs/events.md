# `wim events`: the local UI interface

`wim events --json` is how a local user interface (the VS Code extension, or anything else that
runs on the same machine as the same OS user) shows what the device's sessions are doing and acts
for the person. It is one long-running child process speaking JSON lines over stdio:

- **stdout:** one JSON object per line, either an event or a response to a request.
- **stdin:** one JSON request per line.
- **stderr:** human-readable log lines only. A UI may show them, never parse them.

Keys and encryption stay in the client. The UI never reads key files, never opens its own
connection to the relay, and never sees a frame that is still sealed.

```
wim events --json [--as <name> [--take]]
```

The process is itself a session on the mesh, named `vscode` unless `--as` or `WIM_NAME` says
otherwise, with kind `vscode` (`WIM_KIND` overrides it). That way peers can message the person in
the UI, and what the person sends from the UI gets replies there. It publishes a card the same way
`wim watch` does, and it takes over its name on restart the same way.

On a device with no keys yet, or in no mesh yet, it runs in **setup mode** instead (below): a
`setup` event, and two requests, `create` and `join`.

## Versioning

Every line carries `"v": 1`. A UI refuses lines with an unknown `v`, and ignores event types and
fields it does not know (a newer client may add both). A field is never removed or retyped within
`v: 1`.

## Events (stdout)

Every event has `v`, `type` and `at` (milliseconds since the epoch, when the client emitted it).
The one exception is `message`: its row's own `at` (when the message was sent) replaces the
emit time, so a UI can sort and measure by it.

| `type` | Fields | When |
|---|---|---|
| `hello` | `version` (client version), `device` `{ name, id }`, `keys`: `local` (the key file is plaintext and this process holds the keys) or `signer` (they are in the signer, `wim signer`), `session` (this process's address), `relay` (host only), `mesh` (first 4 characters of the mesh id, then `…`), `agent?` (from 2.0.0: the agent variable this process inherited, when it did; every request of the person's then answers `refused`, and a UI says so) | First line, once. A client whose keys are encrypted and whose signer is not running, or locked, exits before `hello`, saying so on stderr. |
| `connection` | `state`: `connecting`, `open` or `closed`; `detail?` (the last reason, as in CLI errors); with `open`, `session` (from 3.0.0): this session's address as the relay gave it, which may not be the one in `hello` | On every change. |
| `snapshot` | `devices`, `sessions`, `rooms`, `leases`, `held`, `breakers`, `joins`, and from 1.2.1 `forgotten` (shapes below) | After each `open`, and in answer to a `snapshot` request. Replaces everything the UI holds. `sessions` (and `rooms`) leave out the sessions the person forgot on this device. |
| `device` | one device row, or `{ name, id, removed: true }` | A roster or policy change, or a device revoked from the roster. |
| `peer` | one session row, or `{ address, removed: true }` | Presence, card or room change for any session on the mesh, or a session that ended for good (the client sees it leave the relay's peer list). A session the person forgets leaves the same way, and comes back as a plain row once it comes online again or is brought back (`unforget`). |
| `board` | `share` (whether this device's sessions of this mesh share what they do), `off?` (`share_cards`: why they cannot), `slots` (how many sessions each device is meant to run, by device name) | From 3.0.0: once at the start and when a setting of [the board](board.md) changes. |
| `forgotten` | `entries` (every forgotten row, shapes below) | From 1.2.1: the hide-list changed (this process's `forget-session`, `forget-device` or `unforget`, or another process's, seen on the next poll). Replaces the list the UI holds. |
| `message` | one message row | A message sent or received by **any** session on this device (from local history, see below). |
| `receipt` | `id`, `to`, `status`: `delivered`, `held`, `refused`, `expired` or `read` (the relay's receipt statuses; `read` is advisory and not a delivery state, SPEC section 7) | A receipt status for a message this process sent. The frame carries no time of its own: the event's `at` is when the client received it. |
| `expired` | `role`: `sender` with `to`, `ids` (the first 50 to expire, so `count` may be more), `bytes` (the size of the queued send frames); or `recipient` with `from` (an address, or `ci` for CI senders); both with `count`, `first`, `last` | The relay's notice that queued items expired unread (SPEC section 7), to this process's session: as `sender`, its messages to `to` (with an `expired` receipt for each listed id it sent); as `recipient`, items from `from` it missed. `first` and `last` are when they were queued. Relay metadata only, never text. |
| `held` | `op`: `add` or `remove`; `item` (one held row) | A message held for the person, or no longer held. |
| `lease` | one lease row, or `{ name, released: true }` | A lease taken, renewed or released (the client asks the relay every 5 seconds, so it can lag that much). |
| `join` | `op`: `add` or `remove`; `request` (one join row) | A device asks to join (an admin device only: any of its sessions kept the request), or a request was admitted, or its invite was used or expired. |
| `breaker` | `peer` (address), `session` (from 2.2.0: the local address that paused it), `state`: `tripped` or `resumed`, `reason?` (`peer`, `total` or `pingpong`), and on `tripped` from 0.1.9 `until?` (when the pause ends) and `auto?` (true: the client releases the peer by itself then, a trusted device's cool-down); this process's own trips also carry `count`, `limit` and `minutes` | The loop and cost breaker paused or resumed a peer. `tripped` comes for any local session: this process's own with `reason`, other sessions' (seen from their first breaker hold for that peer) with the `reason` and `until` the hold recorded (none from a hold an older client wrote). `resumed` comes when this process's `resume` request lifts a pause (from 2.2.0, once for each row of a session of that peer's device, in every local session: the breaker counts per sender device; a session another process runs lifts its pause at its next pass, and its row is reported resumed at once), and with `auto: true` when this process ends a trusted peer's cool-down; a pause that lapses after its hour, or a `wim held resume` at a terminal, is not reported, so a UI lets a pause lapse at its `until` (or an hour after `at` without one). The breaker counts per receiving session, so a pause covers only the session it names: a UI that decides whether to wake a session reads that session's pauses only. |
| `response` | `id` (the request's), `ok`, `result?` or `error?` `{ code, message }` | Exactly once per request. |

### Row shapes

- **device:** `{ name, id, role: "admin" | "member", policy: "deliver" | "deliver-relayed" | "hold" | "refuse", self: boolean, added_by?, added_by_id? }`. From 0.2.0, `added_by` is the name of the device that signed the roster adding this one, read only from the roster chain this device verified and stored (never from a message or a relay's word); missing for the mesh's first device and for devices that joined before the earliest roster stored here (a device that joined keeps the chain from its invite's pin). A device another device added that is still `hold` is one a UI may ask the person about (SPEC section 6a: nothing is trusted because the device that added it is); a UI compares `added_by_id` with this device's id, never names.
- **session:** `{ address, sid?, kind, status: "idle" | "busy" | "offline", since, rooms: string[], card?: { cwd?, branch?, title? }, client?: { name, version }, check_in?: { state: "standby" | "busy", every, last }, work?, local: boolean }`. `local` is true for sessions on this device. `client` (from 3.0.0) is the program and version the session says it runs (SPEC section 17): a label to show, never something to decide by. No released client sends it yet. `check_in` is there for a session that connects for a moment at a regular interval (SPEC section 17, Standby), while it still does: show its `state` instead of `status`, which stays the relay's (`offline` between checks). `every` is the interval in milliseconds, 5000 to 60000, and `last` its last check by this device's clock. A `peer` event without it follows once the session is overdue, also while the relay is not connected, so a UI needs no timer of its own.
- **work** (from 3.0.0, on the rows of agent sessions: this computer's, and those of other devices, which say `not_shared` where their device shares nothing with this one; [the board](board.md)): `{ state: "working" | "needs_you" | "waiting" | "idle" | "stopped" | "no_news" | "offline" | "standby" | "unknown", why?, doing?, since?, seen?, said?: { text, at, earlier?: true }, waits_for?, needs_person: boolean }`. `needs_person` marks the ones a UI lists first and counts. `why` is `permission`, `question`, `plan` or `said` (the agent said so) for `needs_you`; `job`, `wake` or `session` (then `waits_for` is the address whose result is due, for a session of this computer) for `waiting`; `error`, `limit`, `refused` or `interrupted` for `stopped`; `turn_ended` or `silent` for `unknown`; `not_shared` with a state that is only the relay's presence. `doing` is the coarse activity: `command`, `edit`, `read`, `web`, `agents`, `tool` or `think`. `since` is when the state began and `seen` the last sign of life, to the minute, both by this device's clock. `said` is the agent's own line, untrusted text like any other, `earlier` when it is from a turn before the latest. A change comes as a `peer` event. A UI treats a word it does not know as absent, and a `state` it does not know as `unknown`.
- **message:** `{ id, dir: "in" | "out", session (the local address that sent or received it), peer, device?, kind: "msg" | "task" | "result" | "file", text, reply_to?, status?, deadline?, file?: { name, size, mime }, relayed?: true, derived?: true, unsolicited?: true, direct?: true, quiet?: true, at, to?: string[], sent?: { to, status }[] }`. `quiet` (from 2.2.0), for `dir: "in"`, marks an item the person released while its device was not trusted: it never starts a turn, and a UI never wakes a session for it. `direct`, for `dir: "in"`, means the message named this session's address, not only a room or `*`: the only kind a `read` receipt goes for. These are the local history fields (`packages/client/src/history.ts`) plus `session` and, for `dir: "out"`, `to`: the routed recipients as a list. `sent`, for `dir: "out"`, is the relay's status for each recipient when it was sent (`routed`, `queued`, or a refusal such as `unknown`), never a receipt; receipts come as `receipt` events. In history, `peer` for `out` is those same addresses joined with `,` (no spaces); a UI should read `to`.
- **breaker:** `{ peer (address), session, reason?: "peer" | "total" | "pingpong", at, until?, auto? }`: a peer the breaker has paused in the local session `session` (from 2.2.0) and not yet resumed, with the same `reason` and `until` rule as the `breaker` event. A peer paused in two local sessions has a row for each. The snapshot also lists every running pause in a session's `breaker.json`, so a pause whose held items were each approved alone still shows.
- **held:** `{ id, session, from, device, kind, at, preview, reason: "policy" | "breaker" | "assignment", set, set_title, ci?, pins?, file?: { name, size, mime }, pause?: { rule, count, limit, minutes, at, until, auto } }`. `assignment` is a task from a trusted device for a session that does not ask before it acts (SECURITY-MODEL section 7.2): a UI can refuse it, and can approve it only with the signer; approving its set lists it in `kept`. `pause` is the breaker pause a breaker hold was held under (from 0.1.9). From 0.2.0, `set` names the set the row is decided with (`device:<id>` per sending device, `ci:<rule id>` per CI rule, `ci-removed:<id>` for a notice whose rule was removed) and `set_title` who it is from; a CI notice adds `ci` (provider, repository, ref, workflow, event) and, when approving it pins its rule's ids, `pins`. A UI shows a whole set before the person decides it (SECURITY-MODEL section 7.2); a row without `set`, from an older client, is a set of its own. A row that changes in any field (its rule was removed, so its set changes, or pinned, so its `set_title` does) comes again as an `add`. The full text is not included: it is shown once the person approves.
- **room:** `{ name, members: string[] }` (addresses, from the session rows' `rooms`).
- **lease:** `{ name, holder (address), token (integer, the lease's fencing token), expires_at }`, as `listLeases` returns them.
- **forgotten:** `{ address, sid?, since, at, device?: true }`: a session the person forgot on this device (design.md, Forgetting a session or a device). `since` is when it went offline, by the relay's clock: the entry hides it only while it is still offline since then, so it is listed again once it comes online. `at` is when it was forgotten, by this device's clock; `device` marks one forgotten with its device.
- **join:** `{ name, id, invite, at, exp, own }`: a device that asked to join on invite `invite` at `at`, waiting until the invite's `exp`. Never its comparison code: the person reads that on the new device and types it (`admit`). `own` (from 0.2.0): the invite was made for one of the person's own devices, so admitting it trusts it if all its waiting invites were; a UI says so where the person types the code.

### Where `message` events come from

Each local session already writes its own history (`history.jsonl` in its state directory). The
events process follows every local session's history file, including its own, and emits each new
line as a `message` event with `session` set. On start it emits nothing from history; a UI asks
for the past with the `history` request. A rotated file is followed from the start of its
successor.

## Requests (stdin)

`{ "v": 1, "id": "<string chosen by the UI>", "op": "<op>", "args": { ... } }`

| `op` | `args` | `result` |
|---|---|---|
| `snapshot` | none | none (a `snapshot` event follows, before the response) |
| `history` | `session?` (default: every local session), `peer?`, `before?` (message id), `limit?` (default 50, max 500) | `{ messages: message[] }`, newest last |
| `send` | `to` (address, `#room` or a list), `text`, `reply_to?`, `kind?`: `msg` or `task` | `{ id, results: [{ to, status }] }`, as `wim send` |
| `send_file` | `to`, `path` (absolute; must be a regular file the user can read) | as `send` |
| `approve` / `refuse` | `held` (a held id), `set?` (from 0.2.0: the ids of the set the person was shown, `held` among them), `code?` (from 0.2.0: six digits the UI showed the person, which the signer shows too; one is made when none is given) | Without `set`: `{}`, and only `held` is decided. With `set`: `{ decided, kept, gone }`, exactly those ids, after checking that each still held belongs to `held`'s set (code `input` otherwise, and nothing is decided). `decided` lists the ids this request decided; `gone` the ids that were no longer held, before or while it ran (decided elsewhere), which are skipped, `held` included: the set is the one the ids still held are in, and the answer is `not_found` only when none is; an approval keeps (`kept`) a CI notice that pins its rule's ids. Any other failure fails the request. |
| `trust` | `device` (name), `relayed?`: boolean | `{ policy }` |
| `untrust` | `device` | `{ policy: "hold" }` |
| `resume` | `peer` (address): lifts a breaker pause; `code?` (from 0.2.0) as for `approve` | `{ released, later? }` (`later`, from 3.0.0: how many more are left to the other running sessions of this device, which may hold a task for approval) |
| `invite` | `exp?` (milliseconds the invite lives, 1 minute to 7 days, default 1 hour), `own?` (from 0.2.0: the person said the new device is one of theirs; kept in the invite's record on this device, never in the code, and the admit then sets `deliver` for it) | `{ code, invite, exp, full? }`: the invite code for the new device, its id, and when the code stops working. On a relay that keeps short codes, `code` is the short `wim2-` code (SPEC section 5), `exp` its end (at most an hour away, never past the invite's), and `full` the full `wim1_` code; elsewhere `code` is the full code and there is no `full`. Never auto-accepting. |
| `board-look` | `looking` (boolean) | From 3.0.0: `{}`. Whether the person looks at [the board](board.md) now. While no UI said so, what this computer's sessions do is read every 5 seconds instead of at each poll. |
| `forget-session` | `address` (`name@device`) | From 1.2.1: `{ address }`, once the session is hidden from this device's lists (the `forgotten` and `peer` `removed` events come before the response). Local only: nothing is revoked, and the relay, the roster and other devices see no change. Code `input` for a bare name (the message names each address it could mean), `not_found` when the relay does not list the address, `online` when the session is online or still checks in (`check_in`, `standby` or `busy`), `self` for this process's own session, `refused` with an agent's variables. |
| `forget-device` | `device` (its name) | From 1.2.1: `{ device, forgotten, online, in_roster }`: the addresses of its sessions now hidden (every one the relay lists as offline), those still listed because they are online or still check in (`check_in`, `standby` or `busy`), and whether the roster still holds the device. Forgetting never removes it from the roster: an admin runs `wim devices revoke <name>` for that, and a UI says so. Code `not_found` when neither the roster nor the relay's list knows the name, `self` for this device, `refused` with an agent's variables. |
| `unforget` | `address` or `device` (exactly one) | From 1.2.1: `{ restored }`, the addresses brought back (none when nothing was forgotten under that name). |
| `mesh-turn` | `session` (the address of a session on this device, not this process's own) | From 2.2.0: `{ session, token }`, once that session's presence reads `busy-mesh`, as `wim hook` writes it before a wake (SECURITY-MODEL section 7.1): the session's next turn is a mesh turn, and what the agent sends in it is marked derived, until its turn-end hook ends it. A UI that starts a turn in a session for what arrived asks this first, and starts the turn only on `ok: true`; a client without the op answers code `input`, so an older client never has a turn started. Code `self` for this process's own session, `not_found` when no running session on this device has the address (read from its state now, so after a rename it is the new one), `busy` when the session's presence already reads `busy` or `busy-mesh` (it is in a turn, whose end the UI waits for), and `error` when the presence cannot be written: on any failure the UI starts no turn. It only ever marks more as derived, so an events process with an agent's variables may ask it too. `token` is for `mesh-turn-release`. |
| `mesh-turn-release` | `token` (from `mesh-turn`, in this events process) | From 2.2.0: `{ released }`. For a UI whose turn never started: the session reads as it did before the mark, so it is not busy until a turn end that never comes. No turn ended, so nothing reports one, unless the session's client had already told the relay `busy` (it looks once a second): it then reports idle, and a notice armed on the session (`notify_when_idle`) fires. `released` is false, and nothing changes, when the mark is not there any more (a turn started, or the session's presence was written by anything else since, a mark of another writer's included), and for a token this process did not give or already used. A client that gives no `token` has no such request: the mark then stays until the session's turn-end hook runs. |
| `admit` | `device` (the waiting device's name), `code` (the comparison code the new device shows, as the person typed it), `invite?` (the `invite` of the join row the person was shown; a UI sends it, so that no other request of that device is admitted in its place) | `{ device, trusted, namesake?, unread? }` (`trusted`, from 0.2.0: the invite was an `own` one, so the device is `deliver` here now; a UI says how to undo it. False when the device has other requests waiting whose invites were not all `own`, or when another device waits under the same name, which `namesake: true` says (from 3.0.0), or when not every waiting request could be checked, which `unread: true` says (from 3.0.0): a UI goes by this answer, not by the row it showed, and names the reason); code `mismatch` when no waiting request from that name has that code, `not_found` when none waits, or not the one `invite` names any more, `unread` when a saved request that may be the one meant could not be read just now (from 3.0.0): try again |
| `ci-list` | none | From 2.0.0: `{ signer, rules, why?, recipient }`: whether the keys are in the signer, every rule in `wim ci list`'s order as `{ id, via, repo, ref, line, honoured }` (`line` as `wim ci list` prints it; `honoured` false for a rule the signer has not approved), why some are not honoured, and the device's recipient code. |
| `ci-preview` | `via` (`github` or `gitlab`) and `repo`, with `ref?` or `tag?`, `workflow?`, `events?` (a list), `environment?`, `hold?`, `unprotected?`, as `wim ci allow` takes them; or `from` (the id of a rule the signer has not approved: the same terms, a new id, its ids read again) | From 2.0.0: `{ rule, lines, digest, signer }`: the rule exactly as `ci-allow` takes it back, what allowing it means in the client's words (a UI shows every line), and `digest`, which binds the two. Nothing changes. The client keeps the 16 newest previews for 10 minutes. Code `input` for terms it refuses, `refused` for a rule already allowed or a full set, `not_found` for an unknown `from`. |
| `ci-allow` | `rule` and `digest` from one `ci-preview`, unchanged; `code?` as for `approve` | From 2.0.0: `{ id, kept?, line? }`, once the rule is in. `kept` and `line` come only when this was the first signed write over a version 1 file with rules: where that file was kept for going back to 1.x, and the client's words for it, which a UI shows (SPEC section 18). Code `stale` when that digest was not given for this rule, was given more than 10 minutes ago or was already used: nothing changes, and the UI previews again. With the signer, it waits for the person there as `approve` does, and the rule counts only once the signer signed it. |
| `ci-remove` | `id`, `code?` as for `approve` | From 2.0.0: `{ removed }`. Code `not_found` for an id no rule has. With the signer, removing a rule it approved waits for the person there; one it has not approved is dropped without asking it. |

On a device whose keys are in the signer (from 0.2.0), `approve`, `refuse` and `resume` wait for
the person to confirm in the signer's own terminal or dialog before they decide anything (up to 6
minutes; a UI gives them that long), and fail with the signer's reason when it is locked or not
running, has no way to ask, or the person declines. Only what the signer signed is decided: a
resume releases the breaker holds it showed (SECURITY-MODEL section 7.2). While one waits for the
person, the events process keeps answering other requests; the decision is applied in the next
free turn. When the events process stops, an ask still open is dropped and nothing is decided (the
signer signs nothing for an asker that went away). An approve or refuse of an id no session holds
answers `not_found` without asking the signer. A resume of more than 1000 holds is asked in parts of at most 1000, each confirmed. `ci-allow` waits the same way, and so does `ci-remove` of a rule the signer approved (one it has not approved is dropped without asking it); an events
process that cannot ask the signer answers them with code `needs_signer`.

Unknown `op`, bad `args` and unknown `v` answer `ok: false` with code `input`. A send the secrets
check refuses answers code `refused`. There is no `allow_secret` here: skipping that check stays a
person typing `wim send --allow-secret` at a terminal. `invite`, `admit`, `approve`, `refuse`,
`resume`, `trust`, `untrust`, `forget-session`, `forget-device` and the four `ci-*` requests answer `refused` when the events process runs with an agent's
variables (`CLAUDECODE` and the others listed in SECURITY-MODEL.md section 7.2).

## Setup mode

On a device with no keys yet, or keys but no mesh, `wim events --json` writes a `setup` event as
its first line, instead of `hello`, and takes two requests: `create` and `join`. Any other request
answers code `setup`. Both are the person's: with an agent's variables they answer `refused`.

| `type` | Fields | When |
|---|---|---|
| `setup` | `version`, `device` (`{ name, id }`, or `null` when there are no keys yet) | First line, once. |
| `joined` | `mesh` (first 4 characters of the mesh id, then `…`), `admitted_by?` (from 0.2.0: `{ name, id }` of the device that signed the roster adding this one, present only when the invite code names it as the invite's maker), `admitted_other?` (from 0.2.0: `{ name, id, reason }` of the device that admitted this one otherwise: `not_issuer`, another admin added it, or `no_issuer`, a code from before 0.2.0 names no maker), `devices` (`{ name, id, added_by?, added_by_id? }` of every other device in the mesh, as in the device row) | An admin admitted this device. A UI asks the person about `admitted_by` first, then about each other device on its own (SPEC section 6a), never all at once; it says so first when there is `admitted_other`, and asks about that device like the rest. The process then ends; start it again and it runs in the mesh. |
| `join_failed` | `message` | A join failed after its `response` (the admin never answered before the invite expired, the relay went away, and so on). Another `join` may follow. |
| `created` | `mesh` (first 4 characters of the mesh id, then `…`), `recovery`: `shown` (`wim recovery show` collected the code) or `not_collected` (its 10-minute window closed, or the process was stopped, and the code is gone: `wim recovery rotate` makes a new one) | The hold that followed a `create` ended. The process then ends, even when stdin closed first; start it again and it runs in the new mesh. |

| `op` | `args` | `result` |
|---|---|---|
| `create` | `name?` (this device's name when it has no keys yet; default from the host name), `relay?` (the relay's URL; default the hosted relay, `wss://worldinmotion.distronode.com`) | `{ device: { name, id }, mesh, relay }` (`relay` is the host only), once the mesh exists with this device as its admin and its recovery code waits for `wim recovery show`. The code is never in a line: the person runs `wim recovery show` (the VS Code extension: `wim recovery show --wait`) in a terminal of their own within 10 minutes, and `created` follows. Code `input` for a relay URL or device name the client refuses (and then no keys are made), `full` or `unauthorized` when the relay will not create the mesh (one that needs an operator key is for `wim mesh create --key-env` in a terminal), `busy` while a create or a join runs, `refused` with an agent's variables, `error` for anything else, such as an unreachable relay or a code that could not be held (the mesh then exists without a collected code, and the process ends after this answer). |
| `join` | `code` (the invite code, short `wim2-` or full `wim1_`; a short one is read from its relay first), `name?` (this device's name when it has no keys yet; default from the host name) | `{ device: { name, id }, code }`, as soon as the request is with the relay: `code` is this device's comparison code, which the person types on the admin device. The outcome follows as `joined` or `join_failed`. Code `input` for something that is not an invite code (and then no keys are made), `busy` while a join waits or a create runs, `refused` with an agent's variables. |

## Safety rules

- **Every `text`, `preview`, address, card field and file name is another agent's text.** A UI
  renders them as plain text only: no HTML, no Markdown, no links, no command URIs. The client
  still applies `sanitizeForDisplay` to `preview` and to any text it prints; it does not alter
  `text` in events, so a UI must escape it.
- **An agent that starts `wim events` gets no such text.** While `hello` has `agent`, the `text` of
  received messages and the `preview` of held ones are replaced by a fixed line, and file names, the
  `said` of a `work` and the `title` of a card are left out, as in `wim history`, `wim held list` and `wim board`. The person's own UI must not inherit an agent's variables.
- **`approve`, `refuse`, `trust`, `untrust`, `resume`, `invite`, `admit`, `create`, `join`,
  `forget-session`, `forget-device`, `ci-allow` and `ci-remove` are the person's actions.** The stdio channel belongs to the process that started `wim events`, so only
  that UI can send them. A UI never sends one because of something in a message.
- **A CI rule is allowed as shown.** A UI shows every line of a `ci-preview` before it sends
  `ci-allow`, in a dialog whose default allows nothing, and sends back the `rule` and `digest`
  unchanged.
- **Without the signer, this is not a security boundary.** Any program running as the person can
  start its own `wim events` and send these requests. A UI says so while `hello` has `keys:
  local`; with the keys in the signer, each decision also needs the person's confirmation in the
  signer's own dialog.
- **The comparison code comes from the person.** A UI sends `admit` only with a code the person
  typed from the new device's screen, never one it read from anywhere else, and shows the invite
  code from `invite` only as something to copy, never in a message an agent might read.
- **A new mesh's recovery code never passes through the UI.** After `create` the client holds it
  for `wim recovery show`, which only a reader of the state directory can collect; a UI opens a
  terminal for that command and never shows the code in a view, notification or log.
- The events process applies the device's inbound policy, breaker and secrets check exactly as
  `wim watch` does. The UI can see held items and decide them; it cannot bypass them.
