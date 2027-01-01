# CLI reference

Every `wim` command, as `wim help <command>` prints it, and every flag. `wim help` lists them all,
and `wim --version` prints the version. Both parts below are generated from the CLI itself, and a
test fails when they drift from it.

A word in angle brackets is yours to fill in; `[...]` is optional; `a | b` is one or the other.
Durations take `ms`, `s`, `m`, `h` or `d` (`30s`, `2h`). A flag takes its value as
`--name value` or `--name=value`, and `-h` is `--help`.

Some commands run only for a person at their own terminal, never under an agent: they decide
trust, approve or refuse held messages, show a secret, ask for a passphrase or delete a mesh. Run
anywhere else (an agent's shell, a pipe), they refuse and say why
([Security](security.md)).

## Commands

<!-- generated:commands (WIM_UPDATE_DOCS=1 npx vitest run test/docs.test.ts) -->
### `wim setup`

```text
wim setup [<invite code>] [--name <device>] [--relay <url>] [--key-env NAME]
```

### `wim init`

```text
wim init [--name <device>] [--relay <url> [--key-env NAME] [--tls <pin>] [--no-recovery]]
```

### `wim mesh`

```text
wim mesh create --relay <url> [--key-env NAME] [--tls <pin>] [--no-recovery] | wim mesh delete
```

### `wim invite`

```text
wim invite [--exp 1h] [--auto] [--full] | wim invite show
```

### `wim join`

```text
wim join <code> [--name <device>]
```

### `wim devices`

```text
wim devices [list | trust <name>|--all [--relayed] | untrust <name>|--all | revoke <name> | promote <name>]
wim devices pending | wim devices admit <name> <code>
```

### `wim peers`

```text
wim peers [--all] [--probe [--timeout 5s] [--json]] | wim peers forget <name@device> | wim peers forget --device <name> | wim peers unforget <name@device | device>
```

### `wim board`

```text
wim board [--watch] [--json] | wim board on [--language <language>] | wim board off | wim board share on|off | wim board slots <device> <n>
```

### `wim send`

```text
wim send <to> <text...> [--allow-secret] [--as <name> [--take]] [--wait <30s> | --wait-idle [--timeout 12h]]
```

### `wim wait-idle`

```text
wim wait-idle <address,...> [--any] [--timeout 12h] [--json] [--as <name> [--take]]
```

### `wim ping`

```text
wim ping <address,...> | --all [--timeout 5s]
```

### `wim watch`

```text
wim watch [--as <name> [--take]]
```

### `wim inbox`

```text
wim inbox [--peek | --mark-read] [--as <name> [--take]]
```

### `wim events`

```text
wim events --json [--as <name> [--take]]
```

### `wim held`

```text
wim held [list | approve <id> | refuse <id> | resume <peer>]
wim held approve|refuse --from <session@device | device> | --all
wim held clear --all | --device <device id | name>
```

### `wim approvals`

```text
wim approvals use <device> | wim approvals off (where Claude Code asks)
wim approvals accept <device> | wim approvals remove <device> | wim approvals serve (where you answer)
wim approvals passphrase on | wim approvals passphrase off (whether Approve once also asks for your passphrase)
wim approvals autostart enable | wim approvals autostart disable | wim approvals autostart status
wim approvals status
```

### `wim history`

```text
wim history [--session <name>] [--peer <address>] [--limit N]
```

### `wim mcp`

```text
wim mcp [--kind <agent>]
```

### `wim hook`

```text
wim hook gemini|antigravity|codex|cursor|copilot [start]
```

### `wim run`

```text
wim run codex|gemini|antigravity|cursor|copilot [--prompt <text>]
```

### `wim codex`

```text
wim codex panel-wake [--as <name>] [--once] | wim codex panel-wake units --launchd [server|wake] [--as <name>] (experimental)
wim codex panel-wake --mode headless --codex-home <dir> --cwd <dir> [--as <name>] [--once] | wim codex panel-wake units --launchd [config|rules|server|wake] --mode headless --codex-home <dir> --cwd <dir> [--as <name>] [--codex <path>] (experimental: answers with no panel open)
wim codex panel-bridge [--codex <path>] -- <codex arguments> (experimental: the Codex panel's chatgpt.cliExecutable runs it)
wim codex desktop-wake --thread <chat id> [--as <name>] [--codex <path>] [--once] | wim codex desktop-wake unit --launchd|--systemd --thread <chat id> [--as <name>] [--codex <path>] (experimental)
```

### `wim bot`

```text
wim bot <config.json> | wim ci <config.json> | wim a2a <config.json>
```

### `wim ci`

```text
wim bot <config.json> | wim ci <config.json> | wim a2a <config.json>
wim ci allow github <owner/repo> (--ref <branch or full ref> | --tag <tag>) --workflow <file.yml> [--event <name,...>] [--environment <name>] [--hold]
wim ci allow gitlab <group/project> (--ref <branch or full ref> | --tag <tag>) [--unprotected] [--environment <name>] [--hold]
wim ci allow ... --tag 'v*' | --ref 'release/*': a pattern, one * at the end, quoted
wim ci list | wim ci remove <n> | wim ci approve <n> (with the signer: approve again a rule it has not approved)
wim ci notify --to <session> --text <text> [--recipient <wimci1_...>] [--via github|gitlab]
```

### `wim a2a`

```text
wim bot <config.json> | wim ci <config.json> | wim a2a <config.json>
```

### `wim alerts`

```text
wim alerts serve --to <session@device | #room> [--listen 127.0.0.1:9095] [--min-severity info|warning|error|critical] [--token-env WIM_ALERTS_TOKEN] [--sentry-secret-env NAME] [--tls-cert <pem> --tls-key <pem>] [--as <name>]
wim alerts test [--url http://127.0.0.1:9095] [--token-env WIM_ALERTS_TOKEN]
```

### `wim night-watch`

```text
wim night-watch run <config.json> [--once] [--dry-run]
wim night-watch check <config.json> [--alerts <file.json>]
wim night-watch status <config.json> [--json]
wim night-watch escalate|demote|ack <config.json> <id>
wim night-watch pause <config.json> --for <duration>|--until <HH:MM>
wim night-watch resume <config.json>
wim night-watch snooze <config.json> <id> --for <duration>
wim night-watch unsnooze <config.json> <id>
wim night-watch enable|disable <config.json> [--session <name@device>]
wim night-watch units <config.json> --launchd|--systemd
wim night-watch service install <config.json> [--dry-run] [--wim <path>]
wim night-watch service uninstall [--dry-run]
wim night-watch service status [--json]
wim night-watch preflight <config.json>
wim night-watch test-call <config.json> [--dry-run] [--attempts N] [--summary <text>]
wim night-watch test-sms <config.json> [--dry-run] [--summary <text>]
```

### `wim recover`

```text
wim recover <code> --relay <url> [--tls <pin>] [--revoke <name,...>]
```

### `wim recovery`

```text
wim recovery show [--wait] | wim recovery rotate
```

### `wim status`

```text
wim status | wim doctor
```

### `wim doctor`

```text
wim status | wim doctor
```

### `wim notify-test`

```text
wim notify-test
```

### `wim crash-reports`

```text
wim crash-reports [status | on | off]
```

### `wim legacy-boxes`

```text
wim legacy-boxes [status | refuse | accept]
```

### `wim test`

```text
wim test [--full] [--relay <url> [--key-env NAME]] [--person] [--budget <seconds>] [--json]
```

### `wim signer`

```text
wim signer start [--foreground] [--passphrase-stdin | --ask-gui | --keyring] [--allow-agent-passphrase]
wim signer status | wim signer lock | wim signer unlock [--foreground] [--passphrase-stdin | --ask-gui | --keyring] | wim signer stop
wim signer encrypt [--passphrase-stdin] | wim signer decrypt [--passphrase-stdin]
wim signer autostart enable [--keyring] | wim signer autostart disable | wim signer autostart status
```

### `wim agent`

```text
wim agent init <config> [--mode direct|privileged] [--allow <device id>,...] [--profiles <name>,...] [--room <#room>] [--auth api-key|wif] [--wake-file <path>] [--cwd <dir>] [--kit <dir>] | wim agent init --kit <dir>
wim agent doctor <config> [--peer-user <name>] [--privileged-config <path>] [--sudoers <path>] [--service <unit>]
wim agent run --once <config> (one runner request, as JSON, on stdin)
wim agent serve <config> [--as <name>] [--take]
wim agent runner --config <runner.json> | wim agent runner --cli codex|agy --config <runner.json> | wim agent privileged (the built-in runners; a runner request on stdin)
wim agent install --cli codex|agy --senders <device id>,... --cwd <dir> [--as <name>] [--accept-derived-from <name@device>,...] [--wim <path>] [--dry-run]
wim agent uninstall --cli codex|agy [--as <name>] [--dry-run] | wim agent doctor --cli codex|agy [--as <name>]
```
<!-- /generated:commands -->

## Flags

<!-- generated:flags (WIM_UPDATE_DOCS=1 npx vitest run test/docs.test.ts) -->
| flag | commands | meaning |
|---|---|---|
| `--accept-derived-from` | agent | agent install: session addresses (`name@device`) whose derived text the worker runs when the item is signed by one of its allowed (and trusted) devices, whatever device the address names |
| `--alerts` | night-watch | night-watch check: a JSON list of sample alerts to classify by the config's rules |
| `--all` | devices, held, peers, ping | devices: trust or untrust every device; held: decide every held set; peers: include long-offline sessions; ping: every session the relay lists as connected |
| `--allow` | agent | agent init: the device ids allowed to wake the agent, comma-separated |
| `--allow-agent-passphrase` | agent, signer | signer: accept a passphrase from an agent's shell (refused by default) |
| `--allow-secret` | send | send this one message even though it looks like a credential; only for a person at their own terminal |
| `--any` | wait-idle | end the wait when any one address finishes, not all |
| `--as` | a2a, agent, alerts, bot, ci, codex, events, inbox, peers, send, wait-idle, watch | run as this session name instead of the command's default (`cli`, `bot`, `ci`, `alerts`, `a2a`, ...); agent install, uninstall, doctor --cli: the worker's name (default `codex-worker` or `agy-worker`); codex panel-wake: the session the Codex panel reads as (default `codex-panel`); codex desktop-wake: the session the chat reads and answers as (default `codex-desktop`) |
| `--ask-gui` | agent, signer | signer: ask for the passphrase in a dialog of its own |
| `--attempts` | night-watch | night-watch test-call: how many calls to place before the final SMS (default 2, 1 to 60) |
| `--auth` | agent | agent init: how the privileged runner signs in to Anthropic, `api-key` or `wif` (Workload Identity Federation) |
| `--auto` | invite | invite: admit the first device that uses the code, with no comparison code (for an unattended machine you control); never trusts it |
| `--budget` | test | test: a time limit for the whole run, in whole seconds (1 to 86400) |
| `--cli` | agent | agent runner: run the job through Codex CLI (`codex`) or Antigravity CLI (`agy`), read-only, instead of the Agent SDK; agent install, uninstall, doctor: the worker for that CLI |
| `--codex` | codex | codex panel-bridge: the real codex binary to run for every command that is not the panel's own app-server (default: the newest VS Code Codex extension's); codex panel-wake units `--mode headless`: the same, for the printed app-server; codex desktop-wake: the codex inside the ChatGPT app, when that is installed elsewhere |
| `--codex-home` | codex | codex panel-wake `--mode headless`: the Codex home made for that chat only, never your own |
| `--config` | agent | agent runner: the runner's own config file |
| `--cwd` | agent, codex | agent init (direct): the one directory a job may read (default a new, empty `work` beside the config); agent install: the directory the worker's model may read and search; codex panel-wake `--mode headless`: the directory Codex works in |
| `--device` | held, peers | held clear: the sending device, by id or name; peers forget: forget every offline session of this device |
| `--dry-run` | agent, night-watch | night-watch test-call, test-sms: resolve the secrets and print what would be sent; no call, no SMS, no provider request; night-watch run: log each page instead of placing it; night-watch service install, uninstall, agent install, uninstall: print every file and command, change nothing |
| `--environment` | ci | ci allow: take only notices from jobs in this deployment environment (on GitLab, a protected one) |
| `--event` | ci | ci allow (GitHub): the events a rule takes, comma-separated; `pull_request_target` and `workflow_run` are refused unless named |
| `--exp` | invite | invite: how long the code stays valid (default 1h) |
| `--for` | night-watch | night-watch pause, snooze: how long to hold new pages, as `90m`, `2h` or `1h30m` (at most the config's `pauseMaxHours` or `snoozeMaxHours`) |
| `--foreground` | agent, signer | signer: run in this terminal instead of the background |
| `--from` | held | held approve or refuse: every held item from this session or device |
| `--full` | invite, test | invite: print the long invite code instead of the short one; test: add the signer and a CI notice to the run |
| `--help` | every command | print the command's usage lines |
| `--hold` | ci | ci allow: hold every notice the rule matches for you instead of delivering it |
| `--json` | board, events, night-watch, peers, test, wait-idle | one JSON object per line, for scripts (peers `--probe`: one object, `{v, from, timeout_ms, rows}`; board: one object, `{v, at, scope, devices, sessions}`); night-watch status: the state file as JSON; night-watch service status: the service as JSON |
| `--key-env` | init, mesh, setup, test | the variable holding the relay's operator key (`WIM_CREATE_KEY`), for a relay that needs one to create a mesh |
| `--keyring` | agent, signer | signer: keep the passphrase in the macOS keychain or libsecret (read SECURITY-MODEL.md section 5.8 first) |
| `--kind` | mcp | mcp: the label other peers see for this session (never `claude-code`) |
| `--kit` | agent | agent init: write the deployment kit (systemd units, sudoers line, launcher) into this new or empty directory |
| `--language` | board | on: the language agents write their line in (without it, the one you use in that session) |
| `--launchd` | codex, night-watch | night-watch units: print a launchd agent for `run`; codex panel-wake units: print the shared app-server's and the waker's launchd agents; codex desktop-wake unit: print the waker's launchd agent; none installs anything |
| `--limit` | history | history: how many items, at most 200 |
| `--listen` | alerts | alerts serve: the `host:port` to listen on (default `127.0.0.1:9095`); beyond loopback it needs `--tls-cert` and `--tls-key` |
| `--mark-read` | inbox | inbox: mark what was printed as read, even into a pipe or file |
| `--mesh` | every command | which mesh, when this device is in more than one (or `WIM_MESH`) |
| `--min-severity` | alerts | alerts serve: skip alerts below `info`, `warning`, `error` or `critical` |
| `--mode` | agent, codex | agent init: `direct` (the built-in runner) or `privileged` (a root runner behind one sudoers line); codex panel-wake: `headless` answers in a chat of its own, with no panel open |
| `--name` | init, join, recover, setup | the device name (default: the host name) |
| `--no-recovery` | init, mesh | create the mesh with no recovery code |
| `--once` | agent, codex, night-watch | agent run: run one job from a runner request on stdin, without the mesh; night-watch run: one pass, then exit; codex panel-wake, desktop-wake: one check, then exit |
| `--passphrase-stdin` | agent, signer | signer: read the passphrase from standard input |
| `--peek` | inbox | inbox: print without marking anything read |
| `--peer` | history | history: only items with this address |
| `--peer-user` | agent | agent: the Unix user the agent runs as (default `wim-agent`) |
| `--person` | test | test: you type the steps that need a person, instead of the test playing them |
| `--privileged-config` | agent | agent doctor: the privileged runner's config file to check |
| `--probe` | peers | peers: ask each listed session's client to answer, and print each one answered, silent or unknown |
| `--profiles` | agent | agent init: the profile names a task may start with, comma-separated |
| `--prompt` | run | run: the first prompt the hosted agent gets |
| `--recipient` | ci | ci notify: the recipient code `wim ci allow` printed (or `WIM_CI_RECIPIENT`) |
| `--ref` | ci | ci allow: the branch or full ref a rule takes; a pattern may end in one `*` |
| `--relay` | init, mesh, recover, setup, test | the relay URL: `wss://` with no trailing slash (`ws://` only to loopback) |
| `--relayed` | devices | devices trust: also deliver relayed text (from `wim ci`, `wim alerts`, `wim bot`, `wim a2a`) from that device |
| `--revoke` | recover | recover: devices to revoke while recovering, comma-separated |
| `--room` | agent | agent init: a room that also gets a copy of each answer (`replies.room`) |
| `--senders` | agent | agent install: the ids (from `wim devices`) of the devices whose sessions may send the worker tasks |
| `--sentry-secret-env` | alerts | alerts serve: the variable holding the Sentry integration's client secret; turns on `/sentry` |
| `--service` | agent | agent doctor: the systemd unit to check (default `wim-agent.service`) |
| `--session` | history, night-watch | history: only this session's items; night-watch enable (the person's alone) and disable (anyone's, as it only withdraws the grant): the session confirmed, so nothing changes unless the config names it |
| `--sudoers` | agent | agent doctor: the sudoers file to check |
| `--summary` | night-watch | night-watch test-call, test-sms: the line said or texted after the opening message |
| `--systemd` | codex, night-watch | night-watch units: print a systemd user service for `run`; codex desktop-wake unit: print the waker's systemd user service; neither installs it |
| `--tag` | ci | ci allow: the tag a rule takes; a pattern may end in one `*` |
| `--take` | a2a, agent, alerts, bot, ci, events, inbox, peers, send, wait-idle, watch | with `--as`: take over an offline session of this device that holds the name, with its queue, held items and leases |
| `--text` | ci | ci notify: the notice's text |
| `--thread` | codex | codex desktop-wake: the id of the chat in the ChatGPT app to wake, from its **Copy deeplink** link |
| `--timeout` | peers, ping, send, wait-idle | how long to wait: wait-idle and send `--wait-idle` (default and most 12h), peers `--probe` and ping (1s to 30s, default 5s) |
| `--tls` | init, mesh, recover | the relay's TLS pin (SPKI SHA-256), for a LAN-mode relay with a self-signed certificate |
| `--tls-cert` | alerts | alerts serve: the PEM certificate for listening beyond loopback |
| `--tls-key` | alerts | alerts serve: the PEM key for listening beyond loopback |
| `--to` | alerts, ci | alerts serve: the session (`name@device`) or `#room` that gets the alerts; ci notify: the session that gets the notice |
| `--token-env` | alerts | alerts: the variable holding the bearer token (default `WIM_ALERTS_TOKEN`) |
| `--unprotected` | ci | ci allow (GitLab): also take notices from unprotected refs |
| `--until` | night-watch | night-watch pause: hold new pages until the next time the wall clock reads `HH:MM`, in the config's quiet-hours time zone, else this computer's |
| `--url` | alerts | alerts test: the receiver to test (default `http://127.0.0.1:9095`) |
| `--via` | ci | ci notify: the provider, `github` or `gitlab` (found from the CI environment when left out) |
| `--wait` | recovery, send | send: wait this long for the delivery receipt (up to 1h); recovery show: keep the code on screen until Enter |
| `--wait-idle` | send | send: wait until each recipient finishes its turn |
| `--wake-file` | agent | agent init: a file holding the wake code a message must start with |
| `--watch` | board | keep printing the board as it changes, until you stop it |
| `--wim` | agent, night-watch | night-watch service install, agent install: the standalone wim the service runs (an absolute path to wim.mjs, or the wim command npm installed); default: this wim, else the wim on PATH |
| `--worker` | agent | agent privileged: the job child the root launcher starts itself (internal) |
| `--workflow` | ci | ci allow (GitHub): the workflow file a rule takes, such as `ci.yml` |
| `--yes` | held | held: refused with an explanation; no flag stands in for your typed `y` (SECURITY-MODEL.md section 7.2) |
<!-- /generated:flags -->

## Exit codes

Most commands exit `0` on success, `1` when they fail or find a problem (`wim status`, `wim doctor`), `2` for a
usage error (an unknown flag or command), and `130` when stopped with Ctrl-C. `wim wait-idle` and
`wim send --wait-idle` exit `2` at their timeout ([Waiting from a
script](peers.md#waiting-from-a-script-wim-wait-idle)), and `wim ci notify` always exits `0`, so a
notice never fails the CI job it runs in.
