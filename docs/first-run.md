# First run: three machines, one person

This guide sets up one person's three machines (here `laptop`, `desk` and `build`) on one mesh,
using the hosted relay at `wss://worldinmotion.distronode.com`, which is free. Read its
[terms](hosted-relay.md) first. To run your own relay instead, see
[Relays](relays.md).

Every step says where it happens:

- **[Terminal]** a terminal you opened yourself (in VS Code: Terminal > New Terminal). Never the
  Claude chat box, and never `!` in Claude Code: both run the command inside Claude's session,
  where `wim` refuses the steps that ask for a passphrase, show a secret, decide trust, approve
  a held message or delete a mesh (it says so: `CLAUDECODE is set: this shell belongs to Claude
  Code`).
- **[Claude chat]** the Claude Code prompt.
- **[VS Code]** the VS Code window itself (Extensions view, command palette).

`wim setup` does steps 1 to 4 for you. [By hand](#by-hand) does the same with `wim init`, `wim
join` and `wim invite`, which stay as they are for scripts and unattended machines. Steps 5 to 12
apply either way.

## With `wim setup`

### The first machine

[Terminal on `laptop`]

```sh
npx worldinmotion setup
```

Run through `npx`, it first says that it runs from npx's cache, which npm prunes, and offers to
install this same version with `npm install --global worldinmotion@<version>` once you type
`y`. When npm's global prefix is not writable, it offers `~/.npm-global` instead and says how
to put its `bin` on `PATH`; it never uses `sudo`. It then runs `wim setup` again from the
installed copy, so every agent config points at a path that stays. If you answer `n`, it prints
the install command and stops, changing nothing. With `wim` installed already, run `wim setup`.

It asks for what it needs and says what each step does before it takes it:

1. Choose 1 to create a new mesh here. It offers this machine's host name as the device name and
   the hosted relay, `wss://worldinmotion.distronode.com` ([terms](hosted-relay.md)), shows
   what the relay says it offers, and creates the mesh only after you type `y`.
2. It shows the **recovery code** once and waits until you press Enter. Keep it offline (a
   password manager, or paper): it is as powerful as an admin device. Never paste it into a
   Claude chat or send it over the mesh.
3. When it finds the `claude` command, it offers the Claude Code plugin and shows the two commands
   it runs, `claude plugin marketplace add distronode-corporation/worldinmotion` and
   `claude plugin install worldinmotion@worldinmotion`. When it finds `code`, it offers the VS
   Code extension, `code --install-extension distronode.worldinmotion`. Each waits
   for a `y`. It prints the state directory and why it is that one, and warns when
   `CLAUDE_CONFIG_DIR` is set, since a Claude Code tab without it is another device.
4. For each other agent it finds (Codex CLI, Gemini CLI, Antigravity CLI, Cursor, Copilot CLI,
   Claude Desktop), it shows the change to that agent's config as a diff: the worldinmotion MCP
   server with the read-only tools, and the `wim hook` entries ([Connecting other agents](peers.md)).
   Each file waits for a `y`, and the original is kept beside it.
5. It ends with `wim status`, problems first.

Run it again whenever you like: on a machine that is set up, it skips what is done and repeats
its steps 3 to 5. In an agent's shell, or with its input or output piped, it refuses and says why.
It never asks about crash reports, and it does not start the signer
([step 5](#5-optional-keep-the-keys-out-of-claudes-reach) below).

### Each other machine: `wim setup <invite code>`

Do this once for `desk` and once for `build`, with a new invite each time.

[Terminal on `laptop`]

```sh
wim invite
```

It asks "Is the new device one of yours?": answer `y` for your own, and `laptop` trusts it once it
is admitted. It then prints a single-use invite code, `wim2-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX`, and
waits. Move the code to the other machine yourself (a password manager, AirDrop, a USB stick, or
read it out), never through Claude or another agent, and not over the mesh.

[Terminal on `desk`]

```sh
npx worldinmotion setup <code>
```

(or `wim setup <code>` with `wim` installed). It joins as `wim join` does, naming the device after
the host name unless you add `--name desk`. `desk` shows a comparison code like `7KQ2M-X4D9P`:
type it on `laptop`, where `wim invite` asks for it. It then asks whether `laptop`, the device
that admitted it, is your own, and then about each other device on its own (step 4 says what that
trust means). After that it offers its steps 3 to 5, as on the first machine.

From here, go on with [step 5](#5-optional-keep-the-keys-out-of-claudes-reach) (optional) and the
checks from step 6.

## By hand

Steps 1 to 4 do by hand what `wim setup` does.

### 1. Install, on each machine

You need Node.js 22.18 or newer.

[Terminal] Install the `wim` command, then check it:

```sh
npm install --global worldinmotion
wim --version
```

[Claude chat] Install the Claude Code plugin, then start new sessions (one that was already open
does not get it):

```
/plugin marketplace add distronode-corporation/worldinmotion
/plugin install worldinmotion@worldinmotion
```

[VS Code] Optional: `code --install-extension distronode.worldinmotion`.

[Install](install.md) covers every channel (Homebrew, the GitHub Release file without npm, the
VS Code extension on Open VSX), what to do when `wim` is not found, how to verify a download and
how to uninstall.

### 2. Create the mesh, on the first machine

[Terminal on `laptop`]

```sh
wim init --name laptop --relay wss://worldinmotion.distronode.com
```

This makes the device's keys, creates a new mesh on the relay with this device as its admin, and
shows a **recovery code** once. Keep it offline (a password manager, or paper): it is as powerful
as an admin device. Never paste it into a Claude chat or send it over the mesh.

Run anywhere it cannot be shown, such as through an agent or a pipe, `wim init` says why, offers
the code to `wim recovery show` run in your own terminal, and **keeps running until you collect
it, for up to 10 minutes**: only that process holds the code. If it is stopped before then (Ctrl-C,
or an agent giving up on it), it exits 130, the code is gone and the mesh has none; run `wim
recovery rotate` on this machine, in your own terminal, for a new one. `wim recovery show --wait`
keeps the code on screen until you press Enter, for a terminal that closes as soon as its command
ends.

`wim devices` lists that code as a second admin named `recovery`, marked `hold`. It is not a
machine: it is an admin record that never connects, so nothing ever comes from it.

`wim init` ends by pointing to `wim status`, which checks the device, the relay and the mesh in a
few lines (step 6). Right after `init`, `wim peers` says "No other sessions.": that is expected
until another device joins.

### 3. Add the other two machines

Do this once for `desk` and once for `build`, with a new invite each time.

[Terminal on `laptop`]

```sh
wim invite
```

It prints a single-use short invite code, `wim2-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX`, and waits. Move
the code to the other machine yourself: a password manager, AirDrop, a file on a USB stick, or
read it out. Never through Claude or another agent, and not over the mesh. (A machine on wim
0.1.10 or older cannot read it: upgrade it to 0.2.0 before it joins.)

[Terminal on `desk`]

```sh
wim join <code> --name desk
```

`desk` shows a comparison code like `7KQ2M-X4D9P`. Type it on `laptop`, where `wim invite` asks
for it: `laptop` never shows its own copy, so typing it is the check that the request came from
`desk` and not from someone else who saw the invite. A code that does not match is refused: make
a new invite. Both commands ask for a person at the terminal, so run them in a terminal you
opened yourself, not through an agent.

`wim join` makes the device's keys too, so a new machine needs no `wim init`. If `wim invite` was
no longer running when `desk` asked to join, `wim devices pending` on `laptop` lists it, and
`wim devices admit desk <comparison code>` admits it. When an invite expires, `wim invite` says whether
a request reached this computer. It cannot tell that nobody used the invite: a device already in the mesh
can have, and `wim devices` lists those.

For an unattended machine you control (a bot or a build box), `wim invite --auto` admits the first
device that uses the code, with no comparison code to type. Because that code alone admits a
device, it is printed only in a terminal you opened yourself. Run through an agent or with its
output piped, `wim invite --auto` keeps the code in memory and asks you to run `wim invite show`
in your own terminal, within 10 minutes and before the invite expires, to see it once.

### 4. Trust your own devices

Until you trust a device, its messages are held for your approval. Trust is set inside the
approvals you already give, between the two devices of each one, and never passed on:

- `wim invite` asks "Is the new device one of yours?" before it shows the code. Answer `y` for
  your own, and `laptop` trusts `desk` when it admits it (`wim invite --auto` never trusts).
- `wim join` (or `wim setup <code>`) on `desk` asks "laptop admitted this device. Is laptop your
  own device?", then about each other device on its own.
- A device added later by another device is not trusted because that device is: `wim status`
  lists it ("held here, added by laptop: build"), and VS Code asks about it.

Each automatic trust prints its undo, `wim devices untrust <name>`. In a mesh with someone else's
devices, answer no for theirs. Any you skipped, or a mesh made before 0.2.0, on each machine:

[Terminal on `laptop`, `desk` and `build`]

```sh
wim devices trust --all
```

`wim devices trust <name>` trusts one device, and `wim devices` lists the devices and what this
one does with each one's messages. Both trust commands list each device with its id and wait for
your `y`; the id should match the line marked `this device` in `wim devices list` on that machine.

## Either way, on every machine

### 5. Optional: keep the keys out of Claude's reach

By default the device keys are in a file your OS user can read, and so can any agent with a
shell. The signer keeps them in a separate process instead.

[Terminal] Once per machine:

```sh
wim signer encrypt   # once: encrypts the key file under a passphrase you choose
wim signer start     # asks for the passphrase and starts the signer in the background
```

The signer keeps running after you close the terminal or VS Code, and stops when you log out,
restart or run `wim signer stop`. To have it start at each log in, run
`wim signer autostart enable` once: a login item starts it and asks for the passphrase in a dialog
of its own (`--keyring` keeps the passphrase in the macOS keychain or libsecret instead; read
SECURITY-MODEL.md section 5.8 first). Without autostart, run `wim signer start` again after each
restart.

Start it before you open Claude when you can. A Claude tab opened earlier says on its status line
that no signer is running, and links by itself a few seconds after the signer starts.
`wim signer status` only reads, so Claude may run it for you; `wim signer lock` wipes the keys from
the signer's memory until `wim signer unlock`.

With the keys in the signer, approving or refusing a held message also needs the signer's own
confirmation, so an agent cannot approve one by writing a file (step 10).

The signer used to be `wim agent`. The old `wim agent start`, `stop`, `status`, `lock`, `unlock`,
`encrypt`, `decrypt` and `autostart` still run it, with a note that names the new command, and
`wim signer autostart status` updates a login item written for the old name.

### 6. Check each machine

[Terminal] `wim status` sums it up: this device, whether it refuses v0.1 boxes (`wim legacy-boxes`),
each mesh with its relay, whether this device is an admin, how many other devices and live
sessions there are, any device another device added that is still held here, how long the relay
keeps a mesh nobody uses, every takeover of a session's address in the last 24 hours, and any
problem in full. `wim doctor` shows every check behind it: the keys, the
state directory (and why it is the one: `WIM_HOME`, `CLAUDE_CONFIG_DIR` or the default), how held
messages are decided here, the relay, the clock and the roster, and any other device directory on
the machine. Both check every
mesh the device is in, and on a machine not set up yet they say so and name `wim init` and `wim
join`. Either exits 1 when it finds a problem.

[Claude chat] In a new Claude Code tab, `/wim status` shows the same for that tab: its address,
the relay connection, the signer and the state directory.

[Terminal] `wim test` checks wim itself on this machine, without touching your device or your
meshes. It starts a relay inside its own process on `127.0.0.1`, makes throwaway devices in a new
temporary directory, and runs the real commands on them: create, invite and join with the
comparison code, trust, ping, send with receipts, the offline queue, held messages approved and
refused, rooms, a file, a lease, ask and reply, rename, the loop breaker, `wim status` and `wim
doctor`, and `wim mesh delete`. It plays the person for the steps that need one, on its own
devices only, and removes everything at the end. It prints one row per step and exits 0 only when
every step passed; `wim test --json` prints the same as JSON. `wim test --full` adds the signer
(encrypt, start, lock, unlock, stop) and a CI notice from a test issuer that exists only inside
the sandbox. `wim test --relay wss://<relay>` runs the same steps on a real relay instead, with a
throwaway mesh it deletes at the end (`--key-env NAME` for a relay that needs an operator key to
create one); a step that relay does not offer is skipped, which does not fail the run.
`--person` has you type the steps that need a person. In VS Code, **worldinmotion: Run
Self-Test** runs the same in the sandbox and shows the rows in an output channel; in Claude Code,
`/wim test` does, taking `--full` and `--relay` only when you type them (a relay that needs an
operator key is tested from a terminal). SECURITY-MODEL section 7.6 says what it
can and cannot touch.

### 7. Addresses

| address | what it is |
|---|---|
| `cli@<device>` | the device's terminal inbox: `wim inbox` reads it once (`--peek` to look without marking anything read; a pipe or file marks nothing unless `--mark-read`), `wim watch` follows it. Registered when the device creates or joins the mesh; the relay forgets it after 24 hours offline with nothing queued, and the next `wim inbox` or `wim watch` there registers it again |
| `<folder>@<device>` | a Claude Code tab: its working directory's base name, for example `billing@laptop`. The tab's status line shows it; `/wim name <name>` renames it |
| `vscode@<device>` | the VS Code extension |

A name a session holds stays its own while it is offline (24 hours, longer while messages wait),
so a new session that asks for it gets `name-2`. To take a role's address over on the same device,
ask for it: `--take` with `--as <name>`, `WIM_TAKE=1` with `WIM_NAME`, or the `rename` tool with
`take`, which the person confirms. The new session then gets that address with its queue, held items and leases, and a notice
that counts them; a name a live session holds is never taken ([design](design.md), "Taking a session
back").

A message to `cli@desk` waits in desk's terminal inbox; it does not reach a Claude tab on `desk`.
When a Claude tab is live there, `wim send` says so: `live on desk now: billing@desk (claude-code)`.

### 8. Terminal test: all six routes

[Terminal on each machine] Leave `wim watch` running in one terminal, so each machine has a live
session. Then, in another terminal on each machine:

```sh
wim ping --all
```

It pings every session the relay lists as connected, and each device's client answers with a pong
by itself (no agent, no inbox); each row reads `answered`, `silent` or `unknown`. A pong proves both directions between the two devices, encryption included, so three
machines that each print `both directions ok` for the other two have tested all six routes.

To test real messages as well, send to the other two from each machine and wait for the
receipts:

```sh
# on laptop
wim send cli@desk "hello from laptop" --wait 2m
wim send cli@build "hello from laptop" --wait 2m
# on desk, then on build: the same to the other two
```

Each send answers `routed` (handed to a live session; that alone does not confirm it was taken) while a `wim watch` reads
there, else `queued`. The `wim watch` on the other machine prints the message, and the waiting
`wim send` prints `delivered` once that session has taken it. Answer each one to test the way
back, for example on `desk`: `wim send cli@laptop "reply from desk" --wait 2m`. Without a
`wim watch`, `wim inbox` reads the terminal inbox once and, at a terminal, marks each item read
once it is printed. When its output is not a terminal (a pipe or a file) it marks nothing, since a
pipe such as `| head` can cut an item off part-way without the writer knowing, and it says so on
stderr; `--mark-read` marks what it printed anyway. `wim inbox --peek` prints it all and marks
nothing. A message from a device you did not trust prints `held` with how to approve
it there (`wim held approve <id>`, in a terminal on that machine: it shows everything held from
that device together, with the count and the time span, and approves exactly those on a typed
`all`, or only that one on `one`). A `wim send --wait` keeps waiting through `held` and prints `delivered`
once the person there approves it, or `refused` if they refuse it. When that device's loop
breaker holds it for a trusted device's cool-down, it says when the cool-down ends, and prints
`delivered` when that device's client delivers it then.

### 9. Claude-to-Claude test

[Claude chat on `desk`] Open a Claude Code tab in a folder, say `~/src/demo`. Its status line shows
`demo@desk`. Leave it idle.

[Claude chat on `laptop`] In a Claude Code tab (say `notes@laptop`), ask:

> Send demo@desk this message: "Please reply to notes@laptop with the word pong."

Without anything typed on `desk`, the `demo@desk` tab starts a turn for the message and replies
with SendMessage, and the reply arrives in the `notes@laptop` tab as a new turn. To a device you
trusted, SendMessage asks nothing; to any other device Claude asks you first.

### 10. When a message does not arrive

- `wim peers` lists the live sessions; a Claude tab shows as kind `claude-code`. A tab missing
  there was opened before the plugin was installed (start a new one), or its status line says
  why it is not linked. A session forgotten on this device (`wim peers forget`) is not listed
  while it stays offline: `wim peers --all` shows it, and `wim peers unforget <name@device>`
  lists it again.
- A tab that names a different state directory than your terminal (`/wim status` against
  `wim doctor`) is a different device: usually `CLAUDE_CONFIG_DIR` is set for one and not the
  other. Use the same `WIM_HOME` in both, or set up that directory as its own device.
- Held messages: `wim held list`, or `/wim` in Claude Code. Both show them a set per sending device
  (or per CI rule), decided together. With the signer running (`wim signer`), each approve, refuse
  or resume also asks you in the signer's own terminal or dialog, with a code the asking command
  shows, so a mark file an agent writes approves nothing. An agent that can read the signer's
  memory (on Windows any process of yours can) or drive your desktop still can (SECURITY-MODEL 5.8
  and 7.2); the Claude Code pane then sends you to `wim held` or VS Code.
- Many held at once: `wim held refuse --from <session@device>` (or `--from <device>`, or `--all`)
  shows every set it touches and decides that session's items on one typed `y`; `wim held approve`
  takes the same flags. Both are for you at your own terminal, like the rest of `wim held`: with
  input piped in (`... | xargs wim held refuse`) or under an agent's variables they refuse.
  `wim held refuse <id>` for an id that is no longer held (its set was refused already) says so and
  succeeds, so a loop over `wim held list` runs to the end.
- Clearing a backlog: `wim held clear --all`, or `wim held clear --device <device id | name>` for
  one sending device, drops what is held without delivering it. It is `wim held refuse --all` or
  `--from <device>` under another name: it shows every set it touches, then one typed `y` refuses
  exactly the items shown, never approving any. There is no `--yes`: no flag stands in for your
  typed `y`, since an agent could pass one as easily as you (SECURITY-MODEL.md section 7.2). In VS
  Code, Refuse on a sender's row in the Held view clears that whole set the same way.
- Relayed text (what `wim ci`, `wim alerts`, `wim bot`, `wim a2a` and a worker's room posts
  forward from elsewhere) is held unless its device is trusted with `--relayed`, and that includes
  this device's own: `wim devices list` says `this device (relayed text held)`. `wim devices trust <this device>
  --relayed` delivers it to the other sessions here, as information only; on another machine,
  `wim devices trust <that device> --relayed`. `wim ci` prints, when it starts, which members of
  its rooms would hold its lines and the command for each device. Changing trust delivers what was
  held under the old policy (each session does it within seconds while it runs, or when it next
  starts, within the loop breaker's hourly limits), and a policy of `refuse` drops it.
- Held feed lines expire by themselves: a relayed message that answers nothing (a `wim ci` line, a
  bot's room post), held by policy or by the loop breaker on a busy CI hour, is dropped once it is
  24 hours old, or once 20 newer lines from the same session wait. Set `"heldFeeds": {
  "maxAgeHours": 24, "keep": 20 }` in the mesh's `mesh.json` to change either. Tasks, results,
  files, replies, CI notices and messages that are not relayed never expire this way
  (SECURITY-MODEL 7.2).

### 11. Optional: a ping when a message is held

A held message waits until you approve it, which is easy to miss when you are away from the
machine. The client can run a program of your choice each time a message is held. It passes one
short line with no message content, such as `worldinmotion: 2 messages held for approval`, and
never the text or the sender. (The same ping also fires when a device asks to join, naming that
device, and when the roster forks.) You still approve at the machine: the ping cannot approve
anything.

[Terminal] Write `notify.json` in the state directory that `wim doctor` names (by default
`~/.config/worldinmotion/notify.json`). This one posts to an [ntfy](https://ntfy.sh) topic with
curl:

```json
{ "provider": "command", "command": ["curl", "-fsS", "-H", "Title: worldinmotion", "https://ntfy.sh/<your-topic>", "-d"] }
```

The client runs the program without a shell and adds the line as its last argument, so this runs
`curl ... -d "<line>"`. It pings at most once a minute (`"minIntervalMs"` changes that). Anyone
who knows a public ntfy topic name can read it, so pick a long random one, or use your own ntfy
server. Sessions read `notify.json` when they start: restart them after a change. `wim notify-test`
sends a test line.

### 12. Deleting a mesh

A mesh lives on its relay until it is deleted. The hosted relay deletes a mesh that no device has
connected to for 30 days (another relay says what it does in `/v1/info`, which `wim status`
shows), and every mesh counts against the hosted relay's limit of 2,000 until then.

[Terminal on an admin device] To delete one sooner, such as a test mesh:

```sh
wim mesh delete
```

It lists the mesh's devices, says what goes, and waits for your `y`. The relay then deletes the
mesh for every device in it (its roster, queued messages, room history, files and leases), closes
every session, and this machine's copy is removed. There is no undo: the devices need a new mesh
and new invites. Like trusting a device, it runs only in a terminal you opened yourself, never
through an agent, and no MCP tool or VS Code request can do it. Any admin can delete the mesh, for
other people's devices too.

[Terminal on each other device] Its sessions stop with "an admin deleted this mesh at the relay".
`wim mesh delete` there removes that machine's copy, also after a `y`. It does the same on any
device whose mesh the relay removed after its idle time.
