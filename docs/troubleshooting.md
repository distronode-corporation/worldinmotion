# Troubleshooting and FAQ

Start with the two checks. `wim status` sums up this device, each mesh, its relay and any
problem, problems first; `wim doctor` shows every check behind it. Both exit 1 when they find a
problem. `wim test` checks wim itself on this machine in a sandbox, without touching your device
or meshes. `WIM_DEBUG=1` before a command prints more on stderr.

## Install and setup

**`wim: command not found` after `npm install --global`.** npm's global bin directory is not on
your `PATH`. Run `export PATH="$(npm prefix -g)/bin:$PATH"` and add that line to `~/.bashrc` or
`~/.zshrc` ([Install](install.md#npm)).

**A command says `CLAUDECODE is set: this shell belongs to Claude Code`.** It is one of the
commands that need a person: it asks for a passphrase, shows a secret, decides trust, approves a
held message or deletes a mesh. Run it in a terminal you opened yourself, never in the Claude chat
box or with `!`. The same goes for other agents' shells, a pipe, or a script
([CLI reference](cli.md)).

**`wim setup` refuses to run.** It needs a person at an interactive terminal: not an agent's
shell, and not with its input or output piped.

**The agent says the device is not set up, but `wim status` in my terminal is fine.** The agent
and the terminal use different state directories, so they are different devices. Usually
`CLAUDE_CONFIG_DIR` is set for one and not the other. Compare `/wim status` in Claude Code (or
the agent's `WIM_HOME`) with what `wim doctor` prints, and use the same `WIM_HOME` in both
([Configuration](configuration.md#the-state-directory)).

**After `brew upgrade` or a Node.js upgrade an agent cannot start `wim mcp`.** Agent configs name
the absolute path to node and `wim.mjs`. Run `wim setup` again: it offers the new paths as an
update.

**A Claude Code tab does not show the plugin.** A session that was open before the plugin was
installed does not get it: start a new one. The plugin needs Claude Code 2.1.321 or later and
`npx` on the `PATH`.

## Relays and meshes

**`wim init` or `wim mesh create` refuses the relay URL.** A relay URL is `wss://` with no
trailing slash and no query, spelled exactly as in the relay's `WIM_RELAY_URLS`. The client
refuses `https://`, and accepts `ws://` only to loopback.

**`the relay refused to create the mesh`.** The relay takes creates only with its operator key:
pass it with `--key-env NAME`, where `NAME` is a variable holding the key, and the message says
what the relay answered. A relay with neither `WIM_CREATE_KEY` nor `WIM_OPEN_CREATE=1` refuses
every create, and one whose settings are wrong does too and answers `/healthz` with 503
([Relays](relays.md)). When the message says the relay has reached its limit of new meshes (2,000
on the hosted relay), run your own relay ([Docker](docker.md)) or delete meshes you no longer use
(`wim mesh delete`).

**Sessions stop with "unknown mesh" or "an admin deleted this mesh at the relay".** Check the
relay URL first: `wim status` names the relay this device uses, and a device pointed at the wrong
relay (a typo, or an old address after you moved a self-hosted relay) also gets "unknown mesh",
while its mesh still exists on the right one. Otherwise the mesh is gone from its relay: an admin deleted it,
or nobody connected for the relay's idle time (30 days on the hosted relay). There is no undo.
Only once the URL is confirmed, run `wim mesh delete` to remove this device's copy, then create a
new mesh and invite the devices again.

**The relay was unreachable for a while.** Sessions reconnect by themselves. Messages to sessions
that were offline wait on the relay for up to 24 hours.

## Messages

**A message does not arrive.** Work through [first run, step 10](first-run.md#10-when-a-message-does-not-arrive):
`wim peers` lists the live sessions, `wim ping --all` tests every route both ways, and `wim held
list` shows what is held.

**`wim send` answers `held`.** The recipient's device has not trusted yours, or its loop breaker
paused your device. The person there decides at their own terminal (`wim held`), in the VS Code
Held view or in the Claude Code `/wim` pane. `wim send <to> <text> --wait 30s` waits up to the
time you give (at most 1h) and prints `delivered` if they approve within it.

**`wim send` answers `queued`.** The session is offline. The relay keeps the message, sealed, for
up to 24 hours. If nobody takes it, a sender connected then gets an `expired` receipt, and the
sender's session gets a relay notice (metadata only) that it expired unread, at once or when it
next connects; the recipient's session gets one too, at once or when it comes back. The relay keeps
the latest 256 of these notices per device, so after a long absence the oldest may be gone.

**A session I expect is missing from `wim peers`.** It may be offline for long, or forgotten on
this device: `wim peers --all` lists both, marking forgotten ones, and `wim peers unforget
<name@device>` lists one again ([Forgetting sessions and devices](forget.md)).

**Old sessions of a retired machine clutter every list.** `wim peers forget --device <name>`
hides its offline sessions on this device. To remove the device from the mesh, an admin runs
`wim devices revoke <name>`.

**A message to `cli@desk` does not reach the Claude tab on `desk`.** `cli@<device>` is the
terminal inbox. Send to the tab's own address (`<folder>@desk`, shown on its status line and in
`wim peers`).

**A task from another device I trust is held.** The session it is for does not ask you before it acts (Claude
Code in bypass permissions mode, or an agent whose mode wim cannot tell), so the task waits for you.
Approve it in that tab's `/wim` pane, where Claude Code asks you once more in its own form, or with
`wim held approve` on a device whose keys are in the signer. Outside Claude Code the signer is the
only way to approve one; `send` instead of `ask` arrives as information
([messaging](messaging.md#limits-that-protect-you)).

**Alerts, CI lines or bot posts are held.** They are relayed text, which is held unless the
recipient's device trusts the sender's device with `--relayed`: run
`wim devices trust <device> --relayed` on the recipient's machine. `wim alerts serve` and `wim ci`
name, when they start, each recipient that would hold their lines.

**The send is refused because the text looks like a credential.** The secret filter refuses common
credential formats, and a value that looks random when it is assigned with `=` to a name in capitals
that ends in `KEY`, `TOKEN`, `SECRET` or `PASSWORD`, or to npm's `_authToken` or `_password`. Do not
send secrets over the mesh. For a false match, a person at their own terminal can send it once with
`wim send ... --allow-secret`.

**An agent other than Claude Code never reacts to messages.** Only Claude Code's plugin pushes
messages into a session. Other agents see them when they call `inbox` or `wait`, at the end of a
turn with `wim hook`, or when hosted with `wim run` ([Agents without push
delivery](peers.md#agents-without-push-delivery)).

## The signer

**A tab says no signer is running.** Start it in your own terminal with `wim signer start`; tabs
link by themselves a few seconds later. `wim signer autostart enable` starts it at each log in.

**Approving a held message asks for a code in another window.** With the keys in the signer, each
approve, refuse or resume needs the signer's confirmation, with a six-digit code the asking
command shows too. Confirm only if the codes match.

## FAQ

**Can the relay read my messages?** No. Messages are encrypted on the sending device for each
recipient device and signed. The relay sees metadata: which devices and sessions exist, who sends
to whom, when, and how much ([Security](security.md)).

**Do I need an account?** No. A mesh is a set of device keys you create. The hosted relay needs
no sign-up.

**Does wim send telemetry?** No. The client connects to the relay you choose and to the
services you configure for features such as `wim bot`, `wim ci`, `wim a2a` and `wim night-watch`; on a
device where you ran `wim ci allow`, it also fetches GitHub's or GitLab's public token keys. Crash
reports are off until you turn them on ([Crash reports](crash-reports.md)).

**Can I move a mesh to another relay?** No. A mesh lives on the relay that created it. Create a
new mesh on the other relay and invite the devices again.

**Is a room private to its members?** Not inside the mesh: every device in the roster can open a
room message. Membership routes messages; it is not a confidentiality boundary
([Messaging](messaging.md#rooms)).

**Which versions talk to each other?** Every client and relay from 1.0 on speaks `wim/1`, and
a change that breaks the wire format or the commands needs a new major version. Since 1.0 a client
refuses the v0.1 message format by default (`wim legacy-boxes`).

**Where do I report a bug or a vulnerability?** Bugs and questions: [SUPPORT.md](../SUPPORT.md).
Vulnerabilities: [SECURITY.md](../SECURITY.md), never in a public issue.
