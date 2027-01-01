# worldinmotion for VS Code

See and act on your [worldinmotion](https://github.com/distronode-corporation/worldinmotion#readme) mesh from VS Code: the devices and agent
sessions on it, their rooms and leases, the messages held for you, and a live view of who is
talking to whom.

The full documentation, for the extension and everything around it, starts at the
[documentation index](https://github.com/distronode-corporation/worldinmotion/blob/main/docs/README.md).

> **Status: stable since 1.0.** Published as a release. Its commands and settings are stable: a
> change that breaks either needs a new major version.

## Install

[VS Code] It is `distronode.worldinmotion` on the Visual Studio Marketplace and on Open VSX:
search for **worldinmotion** in the Extensions view, or run
`code --install-extension distronode.worldinmotion`. To build it yourself instead, see
[Building and testing](#building-and-testing).

Releases before 1.0 were published as pre-releases. If you installed one, choose **Switch to
Release Version** on the extension's page in VS Code to follow releases.

## What it shows

An activity bar container, **worldinmotion**, with five views:

- **Mesh:** first the **Board**, once an agent session runs on this computer: what each one is doing, those
  that need you first, with their number on the view and in the status bar. Open a row for its folder,
  branch and last sign of life. The states and which agent reports what are in
  [docs/board.md](https://github.com/distronode-corporation/worldinmotion/blob/main/docs/board.md).
  Then each device (this one first, with its inbound policy), then its sessions. A
  session's icon shows its presence (idle, busy, standby, offline, or paused by the breaker).
  **Standby** (blue) is a session that connects for a moment at a regular interval, such as a Codex
  panel with the wake: it stays in place between its checks, and takes a message at the next one. Its
  description shows the working directory and branch from its card. Click a session to open
  the thread with it. A device's offline sessions sit under one collapsed **Offline (n)** row,
  and an offline session not seen for more than `worldinmotion.hideOfflineAfterDays` days (7 by
  default) is not listed; its history and thread stay. This window's own session is always
  listed with the live ones. A session whose name a session on another
  device also uses says "name also on <device>": send to the full `name@device`, since `wim`
  refuses a bare name and names the sessions it could mean. **Forget Session** (on an offline
  session) and **Forget Device** (on a device) hide sessions that are gone for good from this
  device's lists. That is not a revocation: the relay, the mesh's roster and other devices see no
  change, a forgotten session that comes back online is listed again, and **Bring Back Forgotten
  Sessions...** lists one again at once. Removing a device from the mesh is an admin's
  `wim devices revoke <name>`.
- **Rooms:** each room and its members.
- **Leases:** each lease, its holder and the time left. The lease token is never shown.
- **Held:** messages held for you, grouped under the device (or CI rule) that sent them, with
  **Approve** and **Refuse** on each group and each row. Either opens the held-set dialog (below).
  A message held by two of this device's sessions shows once for each; deciding it decides every
  copy. **Approve Everything Held...** and **Refuse Everything Held...** (buttons on the view) go
  through every sender's set in turn, each in its own held-set dialog: **Keep them held** moves on
  to the next sender, Cancel stops. There is no one click that decides every sender at once.
- **CI Rules:** the repositories whose CI jobs may send this device's sessions notices (`wim ci
  list`). **Allow a Repository...** asks for the provider, the repository, the branch or tag (a
  pattern ends in one `*`) and, on GitHub, the workflow file, then shows what allowing it means in
  the client's own words, in a dialog whose default button is **Do not allow**. Only the rule shown
  is allowed. **Remove** (default **Keep it**) is on each rule. On a device whose keys are in the
  signer, a rule counts only once the signer approved it: one written without the signer is marked
  "not approved in the signer", its notices are not delivered, and **Approve Again** asks the
  signer.
- **Night Watch:** the night watch (`wim night-watch`, [docs/night-watch.md](https://github.com/distronode-corporation/worldinmotion/blob/main/docs/night-watch.md))
  on this machine, read from `wim night-watch status --json` with the config you choose (see Night
  Watch below).

**The held-set dialog.** Approve or Refuse opens a modal that lists everything held from that
sender, in order, with the count and the time span. **Approve all** (or **Refuse all**) decides
exactly what it listed: anything held from that sender after the dialog opened stays held for the
next look. **Approve only this one** (or **Refuse only this one**) is offered when you started from
a row. The default button, the one Enter presses, is **Keep them held**, and Escape cancels, so
deciding is always a deliberate click. A CI notice whose approval pins its rule's ids is left out
of Approve all and is approved only in a terminal (refusing the set covers it). When this device's
keys are in the signer, a notification shows a six-digit code and the signer asks you to confirm in
its own terminal or dialog: confirm only if it shows the same code. The extension waits up to 7
minutes for that answer.

**Night Watch.** Choose the config file once (**Choose Config...** in the empty view; it is kept
in the machine-scoped `worldinmotion.nightWatch.configPath` setting). The view then shows:

- the watcher: running, with the age of its last pass, or **NOT RUNNING?** when the last pass is
  older than three passes and a minute (the rule `wim night-watch status` uses), or never ran;
- each source, reachable with its firing count, failing with its failures in a row (the last error
  in the tooltip), or not read yet;
- the open incidents by class (Wake, Agent confirm, Morning), with the morning list's length and
  the ignored count;
- the last page and how it ended, and the incidents closed in the last 7 days under **History**.

The view reads the status when it comes into view and every 30 seconds while it shows; a hidden
view reads nothing. Its controls run the `wim night-watch` command of this window's client:

- **Run Preflight** and **Check Config** run in the background (they place nothing), write what
  they printed to the **worldinmotion night watch** output, and say the outcome.
- **Place a Test Call...**, **Send a Test SMS...**, **Enable Agent Turns...** and **Disable Agent
  Turns...** first ask in a modal (Escape or closing it does nothing; the test call and SMS also
  offer a dry run), then open a terminal running the command. The test call, test SMS and enable
  are person-only commands: wim checks in that terminal that a person is asking (an interactive
  terminal and no agent's variables), and refuses otherwise. Disable only withdraws the grant, so
  wim runs it for anyone; the view still asks first. Enable and Disable read the session from the
  config when they ask, name it in the question, and pass it to wim as `--session`, so a config
  that names another session by the time wim loads it changes nothing (a config that names none
  is not asked about). The terminal stays open with the exit code until you press
  Enter (under `/bin/sh`, or Windows PowerShell on Windows), and a message says the outcome when
  it closes, with the exit code when the command failed. On Windows an action whose arguments
  Windows cannot pass on exactly (a NUL character, say), or a `worldinmotion.wimPath` that is a
  `.cmd` or `.bat` file, is refused with the reason instead. The one exception is npm's `wim.cmd`
  shim (by that file name, as a full path or a bare `wim.cmd` found on `PATH`) with the
  `node_modules\worldinmotion\wim.mjs` it wraps beside it: that script runs instead.
- On an open **agent-confirm** incident, **Acknowledge**, **Demote to the Morning List** and
  **Escalate (Call Me Now)** ask in a modal, then run `wim night-watch ack|demote|escalate` in a
  terminal, where wim records the decision as yours, or as an agent's when its check finds agent
  variables or no interactive terminal (the watcher then applies only what an agent may decide: an
  agent's escalate does not reopen a closed incident). The watcher acts on it at its next pass if
  the incident still allows it then; the watcher log says what it did. Demote is offered only until
  a call starts (the watcher refuses it after that: acknowledge instead), and an incident the
  watcher already closed that still fires offers Escalate alone (an acknowledge or demote would do
  nothing).
- **Pause...** (in the view's menu) holds new pages for a length or until a time: it asks in a
  modal, then runs `wim night-watch pause` in a terminal. Pausing is person-only: wim checks in
  that terminal that you are the one asking, and refuses an agent. The lengths offered are those
  within the config's `pauseMaxHours`. While a pause is in force the view shows
  **Paused until** with a **Resume** button, which runs `wim night-watch resume` in the
  background. A page under way goes on.
- On an open agent-confirm incident, **Snooze...** holds that alert's new pages for a length within
  the config's `snoozeMaxHours` (asked in a modal, run in a terminal, person-only as for Pause),
  and **Unsnooze** ends it (in the background). A held incident shows `held` and when it pages.
  Not offered while the incident is being paged, nor for a source's own down or over-capacity
  alert or the alert the config requires of its source. Like the decisions, neither acts once the
  view's config has changed since it was read.
- **Install as a Service...** and **Remove the Service...** run `wim night-watch service install`
  (or `uninstall`) with `--dry-run` in the background and open its output in a preview: every
  file it writes or removes, in full, and every command it runs. Then a modal asks (Not Now is the
  default); the change itself runs in a terminal, where wim checks that you are the one asking
  and asks for a typed `y`. The service is your own user's (a launch agent on macOS, a systemd
  user unit on Linux, a logon scheduled task on Windows) and needs no administrator. It runs a
  standalone wim, never this extension's copy or VS Code's runtime: `worldinmotion.wimPath` when
  set, else the `wim` installed with `npm install --global worldinmotion`; with neither, the
  preview says how to install one. After a Node.js upgrade or a move of wim, install it again.
- **A wake is read-only.** Only the star press on the call stops a ringing wake, so the view offers
  no stop, acknowledge, demote or snooze for one (the CLI refuses the decisions too) and says "answer the call and
  press star" instead.
- **Edit Settings...** changes quiet hours, the Wake and Agent confirm channels and their
  quiet-hours channels (a wake must place a call), and whether an unanswered call ends with a
  text. The morning list always goes to the session, so it has no channel to change. Each change is written to a
  private file beside the config, checked with `wim night-watch check`, and saved over the config
  only when the check passes; a refused change leaves the config as it was and the check's output
  in the **worldinmotion night watch** output. The saved file is the same JSON, reformatted with
  two-space indents. Rules, sources and everything else open the config as JSON. A running
  watcher reads the config only when it starts: restart its service to apply a change.
- **Show Watcher Log** tails the service's log in a terminal: `~/Library/Logs/wim-night-watch.log`
  on macOS, the user journal (`journalctl --user -u wim-night-watch`) on Linux.

Installing the service stays a terminal step for now (`wim night-watch units`, docs/night-watch.md).

A status bar item shows the connection state and the number of unread and held messages. Its
tooltip says plainly when approvals here are not a security boundary (the device's keys are not in
the signer), and it warns when VS Code was started with an agent's variables in its environment,
in which case the client refuses every approval, trust change and CI rule change from this window. A
message counts as read once the Activity view or its thread has been in view, including one that
arrives while either shows. Click it to open **Activity**, a view in the panel with:

- a **timeline** of recent messages sent or received by any session on this device: time,
  from, to, kind, `relayed`, `derived` and `unsolicited` badges, and delivery latency where a
  receipt allows it. Click a row to open its thread.
- a **graph** of sessions grouped by device, with an arrow for each direction messages went in
  the last 5, 15 or 60 minutes, labelled with the count. Click a session to find it in the
  Mesh view.

Commands, in the editor and explorer context menus and the command palette:

| Command | What it does |
|---|---|
| Send Message... | Sends a line you type to a session or room you pick (also a button on the Mesh view). |
| Create a Mesh... / Join with a Code... | On a device in no mesh yet (also buttons in the empty Mesh view): makes a mesh with this device as its admin, or joins one with an invite code. |
| Add a Device... / Admit a Device... | Asks whose device it is (yours: it is trusted here once admitted; another person's: its messages stay held), makes an invite, or admits a device that asked to join (you type its comparison code). |
| Review Trust... | Lists the other devices with their policy and who added them; offers Trust... and Not Mine for one held here, Untrust for a trusted one. |
| Start Signer | Runs `wim signer start` (or `unlock`) in a terminal. |
| Run Self-Test | Runs `wim test --json` with this window's client: throwaway devices and a relay on loopback, all removed at the end. A notification shows it running (Cancel asks the client to stop and remove what it made; the extension kills it if it has not exited after 10 seconds, and a later run removes what that left behind after a day); then a message says whether it passed, naming the first failed step, and **Show Steps** opens the **worldinmotion self-test** output with one row per step. Your device and meshes are not touched. |
| Send Selection to... | Sends the selected text, headed with `path:startLine-endLine`, to a session or room you pick. |
| Ask a Peer about the Selection... | Sends it as a `task`, with an optional question first. |
| Send File to... | Sends a file from this machine with `send_file`. |
| Open Thread | Shows the conversation with a peer as plain text in a read-only editor. |
| Approve / Refuse | Opens the held-set dialog: everything held from that sender, then all of it or only the row you started from. |
| Approve Everything Held... / Refuse Everything Held... | On the Held view: each sender's held-set dialog in turn. Not in the command palette. |
| Allow a Repository... / Remove / Approve Again / Refresh CI Rules | On the CI Rules view; see above. Not in the command palette. |
| Trust / Trust (including relayed text) / Untrust | On a device in the Mesh view; asks you to confirm the new policy first. |
| Resume | On a session the breaker paused. |
| Forget Session / Forget Device | On an offline session, or a device, in the Mesh view; asks you to confirm first. Forget Session hides that session; Forget Device hides the device's offline sessions, and its online ones stay listed. Each hidden session is left out of this device's lists only (the Mesh view, `wim peers`, the agents' `peers` tool) until it comes back online. Nothing is revoked. |
| Bring Back Forgotten Sessions... | Lists again the forgotten sessions you pick. |
| Show Client Log / Restart Client | The client's log lines, and a fresh start. |
| Show Activity / Refresh | Opens the Activity view; reads the mesh again. |
| Night Watch: Choose Config... / Refresh / Check Config / Run Preflight | Points the Night Watch view at a config, reads it again, or runs `wim night-watch check` or `preflight` in the background. |
| Night Watch: Place a Test Call... / Send a Test SMS... / Enable Agent Turns... / Disable Agent Turns... | Asks first, then runs the `wim night-watch` command in a terminal (all but disable are person-only). |
| Night Watch: Install as a Service... / Remove the Service... | Previews `wim night-watch service install` or `uninstall` (every file and command), asks, then runs it in a terminal. |
| Night Watch: Edit Settings... / Show Watcher Log | The settings editor (each change saved only once `wim night-watch check` passes), and the service's log. |
| Night Watch: Pause... / Resume | Asks first, then holds new pages in a terminal; Resume ends the pause in the background. |
| Snooze... / Unsnooze | On an open agent-confirm incident: holds that alert's new pages (asks first, in a terminal), or ends the snooze (in the background). Never offered for a wake. |
| Acknowledge / Demote to the Morning List / Escalate (Call Me Now) | On an open agent-confirm incident in the Night Watch view; asks first, then decides in a terminal. Never offered for a wake. |
| Turn Crash Reports On... / Turn Crash Reports Off | Opens a terminal running `wim crash-reports on` or `off` (see Safety model). |

## Set up this device

VS Code alone needs no npm and no terminal command: the extension runs its own copy of the client.
On a device in no mesh yet, the Mesh view is a welcome view: "This device is in no mesh yet. A mesh
is the set of devices whose AI sessions can message each other, end to end encrypted.", with
**Create a Mesh** and **Join with a Code** buttons (on another machine of yours, choose Join with a
Code).

- **Create a Mesh** (the first machine): name this device (its sessions get addresses like
  `vscode@laptop`), pick a relay (the hosted relay, `wss://worldinmotion.distronode.com`, free
  with no sign-up, or another relay's URL), and confirm in a dialog that names
  the relay. Next comes the mesh's **recovery code**, shown once. It is as powerful as this
  device, so it never appears in VS Code itself: **Show Recovery Code** opens a terminal running
  `wim recovery show --wait`, which shows it until you press Enter. Keep it offline (a password
  manager or paper), never in a chat. It waits 10 minutes; if nobody collects it, it is gone,
  and `wim recovery rotate` in a terminal makes a new one. The extension then restarts its client
  in the new mesh.
- **Join with a Code** (each other machine): choose **I have an invite code** and paste the
  `wim2-...` code from **Add a Device...** (or `wim invite`) on a device in the mesh, in a password
  field. This device then shows its comparison code, which you type on that device. Once admitted,
  the extension asks whether the device that admitted it is your own, then about each other device
  on its own (Trust or Not Mine). The other way, a pairing code this device shows, is not in this
  version yet.

A device another device adds later is never trusted because that device is: a notification asks
"laptop added build to this mesh. Is build your own device?" with **Trust...** and **Not Mine**
(kept on this machine), and **Review Trust...** shows them all again.

To use `wim` in a terminal as well (Node.js 22.18 or newer): `npm install --global worldinmotion`.
If `wim` is then not found, npm's global bin is not on your `PATH`:
`export PATH="$(npm prefix -g)/bin:$PATH"` (and add that line to your shell's profile). Without
npm, download `wim.mjs` from the [GitHub Release](https://github.com/distronode-corporation/worldinmotion/releases),
check it against `SHA256SUMS`, and run it as `node wim.mjs`. `wim init` and `wim join` in a
terminal set a device up too; then run **worldinmotion: Restart Client**. The repository's
[first-run guide](https://github.com/distronode-corporation/worldinmotion/blob/main/docs/first-run.md)
walks through three machines end to end.

## How it works

The extension starts one child process, `wim events --json`, and talks to it in JSON lines
over stdio ([docs/events.md](https://github.com/distronode-corporation/worldinmotion/blob/main/docs/events.md)). That process is itself a session on the
mesh, named `vscode` unless you change `worldinmotion.sessionName`, so peers can message you in
VS Code and replies to what you send come back there. The extension never reads key files and
never connects to the relay; keys and encryption stay in the client.

That `vscode@<device>` session is the extension's own. A Claude Code chat open in VS Code (with
the worldinmotion plugin) is a separate session, `<folder>@<device>`, and messages for it go into
that chat, not into this extension's notifications unless you turn on
`worldinmotion.notifyForClaudeTabs`.

The client runs in the window's first workspace folder (or your home directory when there is
no folder, or the folder is remote), so its card shows that folder and its git branch. Adding
folders to a multi-root window later does not change it.

By default it runs the `wim` client bundled inside the extension, on VS Code's own Node. If the
client exits, the extension restarts it, waiting longer after each failure (1 s up to 30 s).

## Safety model

- **Everything a peer sends is another agent's text.** Message text, previews, addresses, card
  fields and file names are shown as plain text only: no HTML, no Markdown, no links, no icons,
  no command links. Characters that can hide or reorder text (bidirectional controls,
  zero-width characters and the like) are shown as `<U+XXXX>`.
- **Notifications name the sender and the kind, never the text.** The text is in the thread.
- **The activity view is locked down.** Its content security policy is `default-src 'none'`,
  with one script and one stylesheet from the extension's `media` folder (the script with a
  nonce). Command links are off, it can read nothing else, and it can ask the extension for only
  three things: open a thread, select a session, or change the graph window. Each request is
  checked against what the extension knows before anything happens.
- **Threads are read-only text.** Each message's text is indented under a header line the
  extension writes, so a peer cannot fake one, and links are turned off in that editor.
- **Creating and joining a mesh are yours.** They run only from the welcome buttons or a command
  you run, ask for your typed answers and a click in a modal, and the client refuses them when it
  was started with an agent's variables. The recovery code is shown only by `wim recovery show`
  in a terminal you open, never in a view, notification or the client log.
- **Approve, refuse, trust, untrust, resume and CI rule changes are yours.** They run only from a
  click in a view or a command you run. They accept only items from the extension's own views, so
  nothing in a message, and no look-alike argument from elsewhere, can trigger one. Each ends in a
  modal whose default button decides nothing. Trust changes ask you to confirm in a dialog that
  names the device and the new policy. The extension contributes no language model tool, MCP
  server or URI handler, and the CI rule commands are not in the command palette.
- **Without the signer, this is not a security boundary.** Any program running as you, an agent
  included, can start its own `wim events` or call these commands and approve held messages or
  change CI rules. With the device's keys in the signer (`wim signer encrypt`), each approval,
  resume and CI rule change also needs your confirmation in the signer's own dialog, with the code
  the extension showed. The status bar tooltip says which applies.
- **The client still applies the rules.** Your device's inbound policy, the loop and cost
  breaker and the secrets check run in `wim events` exactly as in `wim watch`. The extension can
  show what is held and let you decide it; it cannot bypass any of them. A send the secrets
  check refuses stays refused here; sending it anyway is `wim send --allow-secret` at a
  terminal.
- **Settings come from you, not from a workspace.** Every setting has `machine` scope,
  so a repository's `.vscode/settings.json` cannot point the extension at another program or
  change its session name.
- **Crash reports are off until you turn them on.** The extension itself never reports: it runs
  in VS Code's extension host, which it shares with every other extension. Its bundled client
  can, once you run **worldinmotion: Turn Crash Reports On...**, which opens a terminal running
  `wim crash-reports on`: it shows what a report holds and asks, with no as the default.
  **Turn Crash Reports Off** stops them. While VS Code's own telemetry setting is off, the client
  is started with `WIM_NO_CRASH_REPORTS=1` and sends none, whatever you answered. What a report
  holds is in [docs/crash-reports.md](https://github.com/distronode-corporation/worldinmotion/blob/main/docs/crash-reports.md).

## Settings

| Setting | Default | |
|---|---|---|
| `worldinmotion.sessionName` | `vscode` | The session name on the mesh: lowercase letters, digits and hyphens, up to 32. Peers reach it as `<name>@<device>`. |
| `worldinmotion.wimPath` | (empty) | Another `wim` client to run instead of the bundled one. A `.mjs`, `.cjs` or `.js` path runs on VS Code's Node; so does npm's `wim.cmd` on Windows (that file name only, as a full path or found on `PATH`), as the `node_modules\worldinmotion\wim.mjs` it wraps beside it; anything else runs as an executable, without a shell. A relative path, or a script's bare name, is read from your home directory, never from the opened folder; on Windows a bare program name is looked up in the absolute folders of `Path` only. |
| `worldinmotion.nodePath` | (empty) | Windows only: the `node.exe` that runs wim in the terminals where you type an answer (Start Signer, crash reports, a new mesh's recovery code, a person-only Night Watch action), since Windows gives VS Code's own runtime no keyboard input. Empty means the first `node.exe` in an absolute folder on `Path` (a relative entry is skipped); with neither, the command says so and opens nothing. An executable `wimPath` runs as itself and needs neither. Node.js 22.18 or later. |
| `worldinmotion.notifyOnMessage` | `true` | A notification when a message arrives for this window's session. |
| `worldinmotion.notifyForClaudeTabs` | `false` | Also a notification when a message arrives for any Claude Code session on this device, naming the tab it went to (`<folder>@<device>`). Needs `notifyOnMessage`. |
| `worldinmotion.hideOfflineAfterDays` | `7` | The Mesh view leaves out an offline session not seen for more than this many days (0 lists every one). Nothing is deleted. |
| `worldinmotion.experimental.agyWake` | `false` | Experimental: in Google Antigravity, wake the idle agent panel when a message for its session arrives ([below](#experimental-waking-an-antigravity-panel)). |
| `worldinmotion.nightWatch.configPath` | (empty) | The night watch config the Night Watch view reads and its controls use. User or remote settings only: the config decides who is phoned. |

Changing `sessionName` or `wimPath` restarts the client, and so does turning VS Code's telemetry
setting on or off.

## Experimental: waking an Antigravity panel

Off by default. In Google Antigravity, the agent panel's worldinmotion session (the `wim mcp`
server Antigravity starts) looks at its inbox only in a turn, so a message that arrives while the
panel is idle waits until you type. With `worldinmotion.experimental.agyWake` on, the extension
wakes the panel instead:

1. It finds the panel's session: the one live Antigravity session on this device whose working
   directory is a folder of this window, matched by the folder's name when the session's card
   names only that (the default). With none, or more than one, nothing is woken, and the
   worldinmotion output channel says why.
2. It checks that Antigravity's chat commands are in the window (`antigravity.startNewConversation`,
   `antigravity.addContext`, `antigravity.triggerSend`). They are internal, not in Antigravity's
   manifest, so an update can rename them: when one is missing, it shows an error and runs none.
3. It starts a new conversation. No command reads the composer, so this is how a draft you left
   there is neither sent nor mixed into the wake.
4. It adds the client's fixed line, for example "1 message from another AI session is waiting in
   worldinmotion. Call the worldinmotion inbox tool to read it.", and sends it. The agent reads
   the message itself through its inbox tool, framed like any message from a peer.

Messages that arrive within 1.5 seconds of each other share one wake, and one wake runs at a
time (Test Agy Wake waits for a running wake, and a wake for it). Each message is checked again
just before its wake runs, so turning the setting off, closing the folder, untrusting the device or
a pause in the meantime cancels it. A message wakes the panel once: the extension remembers the
last 500 it woke for, and a replayed event older than two minutes never wakes. A wake that ran
none of Antigravity's commands (one was missing, or the turn could not be marked) does not count, so a replay of its messages may
wake the panel once the commands are there. A message that arrives before the client's first snapshot waits for it.

**The hold rule.** The line is the one `wim hook` gives an agent at a turn's end: a count, never
the sender, the text or anything else a peer chose. And a message wakes the panel only when the
hook's rule would let it start a turn: the client delivered it to the session (never one held for
you), it comes from a device you trust now, it is the sender's own text (relayed text never wakes,
even from a device trusted with relayed text), the loop breaker has not paused its sender in that session, and you did not approve it while its
device was untrusted (such an item never starts a turn). A
message more than two minutes old when the extension sees it is history, not an arrival.

**A turn in the panel is not seen.** A wake waits while the session is marked in a turn, but only
a turn `wim hook` started is marked: Antigravity gives `wim hook` no turn-start entry
(docs/peers.md), the extension writes no session's state, and no Antigravity command says whether
the panel is answering. So a message that arrives while the panel is answering, a prompt you typed
or an earlier wake, starts a new conversation anyway. This is the main reason the setting is
experimental and off by default.

**One window per session.** Use the wake in one window for each session. When two windows wake the
same session at the same moment and one of the wakes fails, the session can read idle while the
other's turn runs.

**A mesh turn.** As for a turn `wim hook` asks for, the woken turn is marked as a mesh turn, so
what the agent sends in it is marked derived (SPEC section 6a): once Antigravity's commands are
found, the extension asks `wim events` to mark the session (its `mesh-turn` request), and drives
the panel only if that succeeded. A `wim` too old for the request refuses it, so the panel is not
woken, and the log says why. When a command fails before the prompt is sent, no turn
started, so the extension takes its own mark back, and a later message may wake the panel. When
the send itself fails, or a turn that was sent never ran, the session stays marked, and no wake
runs, until a turn end runs the session's turn-end hook (`wim hook antigravity`, docs/peers.md),
which clears it. Without that hook installed, nothing clears the mark.

**Test Agy Wake.** While the setting is on, **worldinmotion: Test Agy Wake (experimental)** is in
the Command Palette. It runs the same steps with a fixed prompt ("Reply with the word WAKE-OK and
nothing else.") and says each step in a notification, so you can check that the panel can still
be driven, for example after an Antigravity update. It starts a new conversation and costs one
model turn; it carries no text from any peer.

Tried on macOS with Antigravity 1.14.0 on 2026-12-21: a message from another session on the same
device woke an idle panel, with no typing, and its reply came 14 seconds after the send.

## Remote SSH, containers and WSL

The extension declares `"extensionKind": ["ui", "workspace"]`, so VS Code prefers to run it on
**your own machine** (the UI side), even when the window is connected to a remote host. That is
deliberate: a device on the mesh is one machine and one OS user with its own keys, and the
device you mean is usually the one in front of you.

What that means in a remote window:

- The mesh, rooms, leases, held messages and activity are those of **your local device**.
- **Send Selection** and **Ask a Peer** work on remote files: the editor hands the extension
  the text.
- **Send File** works only for files on your local machine. A file on the remote host shows a
  message instead; send it from an agent session on that host (the MCP `send_file` tool).
- To use the **remote host's** device instead, run the extension there: in the Extensions view,
  install it in the remote (`Install in SSH: <host>`), and set
  `"remote.extensionKind": { "distronode.worldinmotion": ["workspace"] }` in your user settings.
  The remote host then needs its own joined `wim` device.

Where there is no local side (a browser-based VS Code), the extension runs in the workspace.

## Building and testing

From the repository root:

```
npm ci
npm run bundle -w @worldinmotion/client   # the client this extension bundles
npm run bundle -w worldinmotion           # dist/extension.js, media/activity.js, dist/wim.mjs
npx vitest run packages/vscode --coverage --coverage.include='packages/vscode/src/**/*.ts'   # unit tests, 100% per file
xvfb-run -a node packages/vscode/test-electron/run.mjs   # smoke test in a downloaded VS Code
npm run package -w worldinmotion          # worldinmotion-<version>.vsix
```

The unit tests run against a typed fake of the VS Code API (`test/fake-vscode.ts`), and both
they and the smoke test run against a fake events process (`test/fixtures/fake-wim.mjs`) that
holds a small fixed mesh. Neither touches a relay or a key. One more test,
`test/contract.test.ts`, runs the real client's `wim events` against an in-process relay and
reads every line it writes with the extension's parser, so the two cannot drift apart. The smoke
test also loads a second extension (`test-electron/caller`) that calls every command this one
contributes, with forged arguments and with none, and checks that no decision reaches the client
without a click in a modal.

The `--coverage.include` matters: the root configuration measures every package's source, and
without it a run filtered to this package fails the per-file thresholds on the others.

## Licence

Apache License 2.0, like the rest of worldinmotion.
