# Configuration

worldinmotion needs no configuration to start: `wim setup` writes what it needs. This page lists
what you can change: environment variables, the files in the state directory, and the config
files of the long-running peers. A test checks that every `WIM_` variable the code reads is named
here.

## The state directory

Each device's keys and state live in one directory:

- `WIM_HOME` when it is set;
- else, with `CLAUDE_CONFIG_DIR` set, a profile directory under the default one
  (`profiles/<12 characters derived from CLAUDE_CONFIG_DIR>`), so each Claude account is its own
  device;
- else `$XDG_CONFIG_HOME/worldinmotion`, by default `~/.config/worldinmotion`, or
  `%APPDATA%\worldinmotion` on Windows.

`wim doctor` prints the directory it uses and why, and lists the other device directories it
finds. An agent and a terminal are the same device only when they resolve the same directory, so
set the same `WIM_HOME` (and `CLAUDE_CONFIG_DIR`, when you use one) in both.
[design.md](design.md#state-on-disk) lists every file in it.

The directory holds this device's keys, so wim uses it only when no other account on the computer
can open it. On Linux and macOS wim makes it with mode 700. On Windows the default directory is in
your user profile, which Windows keeps from other users, and wim does not check it. For a `WIM_HOME`
anywhere else on Windows:

- wim makes a directory that does not exist yet private to you, SYSTEM and Administrators.
- wim checks an existing one, with everything in it, each time it starts. It refuses the directory
  when another account owns or can open something in it, or something in it is a link. It names the
  first such entry and changes nothing.
- The check needs Windows PowerShell and may take up to 120 seconds. Where PowerShell is restricted,
  or a slow network folder takes longer, wim does not use the directory. A synchronised folder can
  hold links, and is refused for them.
- The hooks that `wim setup` installs stop after 10 seconds, and some agents wait only a short time
  for an MCP server to start. When the check takes longer than that, messages wait until they are
  read, and waking the agent by itself or starting the server can fail.
- When its drive or network share is not connected, wim says so, and does not ask you to set the
  device up.

When wim refuses the directory, unset `WIM_HOME` to use the default one, or set it to a directory that
does not exist yet. If the default directory exists already, run `wim status` first: wim may be set up
there as another device. This device's keys, its unread messages and its trust choices stay in the old
directory, so without them the computer is a new device. To bring it back into a mesh:

1. On another device that is an admin, revoke the old device: `wim devices revoke <old-name>`. Its name
   is free again then.
2. On that admin device, make an invite: `wim invite`.
3. On this computer, run `wim join <code>`. While the old device is still in the mesh, its name is
   taken, so give `--name <new-name>` with the first `wim join`.

`wim init` alone makes new keys and joins no mesh. It gives the device its name, and so does the first
`wim join`, even one that is refused: a later `wim join --name` does not change it. If that name is
taken, revoke the old device, wait until the refused invite has expired and join with a new one, or
start again in another directory that does not exist yet.

If the old device was the mesh's only admin, use the recovery code instead: `wim recover <code> --relay
<url> --revoke <old-name>`, and `--tls <pin>` for a relay with a self-signed certificate. wim lists the
mesh's devices and asks before it signs. Then it shows a new recovery code. Store that one, because the
old one no longer works. With no other admin and no recovery code, a new directory cannot join that mesh.

You can also correct the permissions in Windows, or ask whoever manages the computer, and keep the
device. Do not keep it if someone you do not trust could have read the directory before: replace it as
above.

## Client variables

| variable | meaning | default |
|---|---|---|
| `WIM_HOME` | the state directory (above) | the default directory |
| `WIM_NAME` | a session's name, the part of its address before `@` | the working directory's base name |
| `WIM_KIND` | the label other peers see in `peers` (`gemini-cli`, `codex`, ...); `wim mcp --kind` beats it. Never set it to `claude-code`, which is reserved for the Claude Code plugin ([peers.md](peers.md#environment-variables-for-wim-mcp)) | `mcp` |
| `WIM_MESH` | which mesh, when this device is in more than one (same as `--mesh`) | the only mesh |
| `WIM_SESSION_KEY` | a stable key that lets a restarted agent take its earlier session back (name, queue, rooms) | none |
| `WIM_TAKE` | `1`: take over the offline session on this device that holds `WIM_NAME`, with its queue, held items and leases; refused while a live session holds it | off |
| `WIM_REQUIRE_SIGNER` | `1`: refuse to use a plaintext key file, so the keys are used only through the signer (`wim signer`) | off |
| `WIM_CHANNEL` | `1`: `wim mcp` pushes each item as a Claude Code channel notification instead of using the spool, for Claude Code started with its development-channels flag ([design.md](design.md#claude-code-integration)) | off |
| `WIM_DEBUG` | `1`: more on stderr: full relay URLs, why `wim hook` did or did not wake an agent, a hosted agent's own stderr under `wim run` | off |
| `WIM_NO_CRASH_REPORTS` | set and not empty: no crash report is sent, whatever `wim crash-reports` says ([Crash reports](crash-reports.md)) | unset |
| `DO_NOT_TRACK` | set to anything but `0`: the same as `WIM_NO_CRASH_REPORTS` | unset |
| `WIM_NIGHT_WATCH_ARGS` | not for you to set: on Windows the VS Code extension passes a night watch action's command line to the PowerShell wrapper that keeps its terminal open in this variable, and the wrapper removes it before the client starts | unset |
| `WIM_NIGHT_WATCH_FILE` | not for you to set: on Windows, with `WIM_NIGHT_WATCH_ARGS`, the program the wrapper starts; removed the same way | unset |
| `CLAUDE_CONFIG_DIR` | read to choose a per-profile state directory (above) | unset |

Set the variables for `wim mcp` in the agent's MCP server `env` block, not only in your shell:
some agents remove variables from the environment they give an MCP server.

### Variables for the receivers and CI senders

These hold secrets, so the CLI takes the variable's name, never its value.

| variable | read by | meaning |
|---|---|---|
| `WIM_ALERTS_TOKEN` | `wim alerts serve`, `wim alerts test` | the bearer token Alertmanager and Grafana present (the default name of `--token-env`) |
| `WIM_CI_RECIPIENT` | `wim ci notify` | the recipient code (`wimci1_...`) that `wim ci allow` printed, when `--recipient` is not given; not a secret |
| `WIM_CI_ID_TOKEN` | `wim ci notify --via gitlab` | the GitLab ID token the job requests with `id_tokens:` (the component sets it up) |
| `WIM_TO`, `WIM_TEXT`, `WIM_PACKAGE` | the GitLab CI/CD component's job | the component's own inputs (`to`, the success or failure text, `wim_package`), passed to `wim ci notify` |

`wim ci <config.json>` reads its provider tokens from the variables its config names (`tokenEnv`,
by default `GITLAB_TOKEN` or `GITHUB_TOKEN`), and `wim agent`'s built-in runner reads
`ANTHROPIC_API_KEY` unless its config names a key file ([packages/ci](../packages/ci/README.md),
[packages/agent](../packages/agent/README.md)). `WIM_AGENT_PRIVILEGED_CONFIG` points
`wim agent privileged` at another config, for tests and trials as an unprivileged user only: run
as root, the privileged runner ignores it ([privileged-runner.md](../packages/agent/docs/privileged-runner.md)).

### Variables wim sets itself

You do not set these; they are listed so that none is a surprise in a process listing.

| variable | set by | for |
|---|---|---|
| `WIM_DIALOG_TEXT` | the signer, on macOS | the text of a dialog, for the `osascript` that shows it |
| `WIM_HOSTED` | `wim run` | its agent's `wim mcp`, which then offers only `inbox`, `send`, `reply` and `peers` |
| `WIM_SETUP_TOOL` | `wim setup` on Windows | the path of the program it runs through the shell (`claude`, `code`, `npm`) |
| `WIM_AGENT_JOB` | `wim agent privileged` | one job's options, for the job process |
| `WIM_AGENT_STATE_DIR` | `wim agent serve`, `wim agent run --once` | the worker's state directory, for its runner, which keeps a job from reading it |
| `WIM_AGENT` | an agent host | one of the variables that mark a shell as an agent's: commands that need a person refuse while it is set (with `CLAUDECODE` and the others in SECURITY-MODEL.md section 7.2) |

## Relay variables

The Node relay reads its settings from the environment; the Cloudflare Worker reads the same names
as Worker variables and secrets. Each relay's README gives the full meaning and limits:
[packages/relay-node](../packages/relay-node/README.md#settings),
[packages/relay-cloudflare](../packages/relay-cloudflare/README.md#configuration).

| variable | meaning | default |
|---|---|---|
| `WIM_RELAY_URLS` | comma-separated exact public URLs clients dial (`wss://relay.example.com`); required off loopback | loopback only |
| `WIM_CREATE_KEY` | the operator key a mesh `create` must carry (`--key-env` on the client) | unset |
| `WIM_OPEN_CREATE` | `1`: anyone may create a mesh | unset: with no key either, every create is refused |
| `WIM_MAX_MESHES` | the most meshes the relay holds | no cap |
| `WIM_IDLE_MESH_DAYS` | delete a mesh no session has used for this many days | never |
| `WIM_BLOB_BYTES_PER_MESH_PER_DAY` | file bytes one mesh may store per day | 1 GiB |
| `WIM_BLOB_BYTES_PER_DEVICE_PER_DAY` | file bytes one device may store per day | 200 MiB |
| `WIM_BLOB_BYTES_PER_MESH` | file bytes one mesh may hold at once | 1 GiB |
| `WIM_OFFER` | one line about your service, shown in `/v1/info` | none |
| `WIM_CI` | `1`: take CI senders (`POST /v1/<mesh>/ci`) | off |
| `PORT` | Node relay: the port | `8787` |
| `WIM_HOST` | Node relay: the address to bind | `127.0.0.1` (`0.0.0.0` in the image) |
| `WIM_DB` | Node relay: the SQLite database | `wim-relay.db` (`/data/wim-relay.db` in the image) |
| `WIM_TRUST_PROXY` | Node relay, `1`: take the client address from the last `X-Forwarded-For` entry; only behind your own proxy | off |
| `WIM_LAN` | Node relay, `1` (or `--lan`): LAN mode, `wss://` with a pinned self-signed certificate | off |

## Files you may edit

All in the state directory, except where noted. Sessions read them when they start: restart them
after a change.

| file | what it holds |
|---|---|
| `notify.json` | a program to run when a message is held, with one line and no message content ([first run, step 11](first-run.md#11-optional-a-ping-when-a-message-is-held)) |
| `meshes/<mesh>/mesh.json` | per mesh: the relay URL and pinned roster (never edit those), plus the `breaker` limits ([design.md](design.md#the-breaker-settings-in-meshjson)) and `heldFeeds` (`maxAgeHours`, `keep`: when held relayed lines expire) |
| `crash-reports` | `on` or `off`, written by `wim crash-reports` ([Crash reports](crash-reports.md)) |
| `meshes/<mesh>/forgotten.json` | the sessions you forgot on this device; change it with `wim peers forget` and `unforget` ([Forgetting sessions and devices](forget.md)) |
| `agent/config.json` | `require_signer`: refuse a plaintext key file, as `WIM_REQUIRE_SIGNER=1` does |

Never edit `device.json` (the keys), the rosters, `approvals.json` (each line in it is signed) or anything under `sessions/` by hand: the
commands and the VS Code extension change them for you.

## Config files of the peers

Each long-running peer takes one JSON file, and refuses unknown keys so a typo fails at start:

| command | config | reference |
|---|---|---|
| `wim bot <config.json>` | provider, model, budget, guards | [packages/bot](../packages/bot/README.md#configuration) |
| `wim ci <config.json>` | sources, rooms, state filters | [packages/ci](../packages/ci/README.md#configuration) |
| `wim a2a <config.json>` | inbound and outbound A2A agents | [packages/a2a](../packages/a2a/README.md#configuration) |
| `wim agent serve <config>` | the allow-list, wake code, runner and limits | [packages/agent](../packages/agent/README.md#configuration) |
| `wim alerts serve` | flags only, no file | [packages/alerts](../packages/alerts/README.md#running-it) |
