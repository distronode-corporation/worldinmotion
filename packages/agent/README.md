# @worldinmotion/agent

`wim agent`: a worldinmotion peer that sleeps until a message arrives, decides whether the
sender may wake it, runs one agent job through a runner command, and replies with the answer.

Part of the worldinmotion [documentation](../../docs/README.md).

- **Who may wake it** is a list of device ids from the signed roster, never names. By default the
  person's own trust for the device (`wim devices trust`) is needed too.
- **An optional wake code**: a shared secret the message must start with. The worker can check it
  itself, or leave it to the runner so the worker's OS user never holds it.
- **An optional profile prefix** (`a: ...`, `b: ...`) picks one of a configured set of accounts or
  settings.
- **One job at a time**, with one waiting task per allowed device (in memory: a worker that stops
  tells each waiting sender so), through a runner: any program that reads one JSON request on stdin and
  prints the answer (see [The runner contract](#the-runner-contract)). The package ships the
  built-in Claude Agent SDK runner, with read-only tools by default, and read-only runners for
  Codex CLI and Antigravity CLI (see [The CLI runners](#the-cli-runners-codex-and-agy)).
- **Limits**: task length, attempts per device per hour, jobs per day, a job timeout.
- **wim's loop and cost breaker** applies as for every session, and the worker never acts on
  relayed text (another model's output), so two agents cannot drive each other.
- **Replies are marked relayed**, like `wim bot`'s: a model wrote them, not the session. An
  optional room copy carries the answer only.
- **Nothing of a message on disk**: the worker's session keeps no message text (received or
  sent) in its spool, history or held items, and fetches no file to disk. Its log names ids,
  devices and reasons, never a text or a code.

Read [Security model](#security-model) before you run one.

## Setting it up

1. **Give the worker its own device.** Run it as its own OS user (see
   [Running it as its own user](#running-it-as-its-own-user)) and join the mesh from that user:
   `wim join <code>` once, approved on an admin device. A worker on a device of yours that is
   also used for other things shares that device's keys with everything else on it.
2. **List who may wake it.** On any device, `wim devices` prints `name  role  id  policy` rows.
   Put the ids (22 characters) of the devices allowed to wake the worker in `senders.devices`.
3. **Trust those devices on the worker's device**, from the worker's user:
   `wim devices trust <name>` for each, since `senders.requireTrusted` is on by default.
4. **Trust the worker's device for relayed text on each sending device**:
   `wim devices trust <worker device name> --relayed`. The worker's replies are marked relayed,
   and a device trusted only plainly holds relayed messages for approval, so without this the
   answers wait in `wim held` instead of arriving.
5. **Write a config** (below) and a runner config, which names the one directory a job may read,
   and start it:

```sh
wim agent serve agent.json --as agents
```

The session is named `worker` unless `--as <name>` or `WIM_NAME` says otherwise. It runs until it
is stopped; its log goes to stderr. Then, from an allowed device:

```sh
wim send agents@<worker device> "list the TODO comments in src/"
```

`wim agent init` writes a starting config, with a new and empty directory for the jobs to read (or
the one `--cwd` names), `wim agent doctor` checks one, and
`wim agent run --once` runs one job from a request on stdin, without the mesh. For a Codex CLI or
Antigravity CLI worker, `wim agent install --cli codex|agy` does all of this on the person's own
user and runs it as a service (see
[Installing a CLI worker as a service](#installing-a-cli-worker-as-a-service)).

## Configuration

JSON. Unknown keys are refused, so a typo fails at startup. Times are in seconds.

```json
{
  "senders": { "devices": ["Xq3...22 characters...", "Lm9...22 characters..."] },
  "wake": { "mode": "local", "codeFile": "/etc/wim-agent/wake-code" },
  "profiles": { "allowed": ["a", "b"], "default": "a" },
  "runner": {
    "command": "/usr/local/bin/wim",
    "args": ["agent", "runner", "--config", "/etc/wim-agent/runner.json"]
  },
  "limits": { "ledgerPath": "/var/lib/wim-agent/ledger.json", "dailyJobs": 50 },
  "replies": { "refused": "generic", "room": "#agents" }
}
```

| key | default | meaning |
|---|---|---|
| `senders.devices` | required | Device ids (from `wim devices`) allowed to wake the worker. At least one. |
| `senders.acceptDerivedFrom` | `[]` | Addresses (`name@device`) whose derived text may still start a job: a coordinator session that hands on work it got from another agent. Only for items signed by a device on `senders.devices` (and trusted, with `requireTrusted`): the address is the sender's choice, so it never widens who may wake the worker. See [Send tasks from a person's terminal](#send-tasks-from-a-persons-terminal). |
| `senders.requireTrusted` | `true` | Also require the person's trust for the device, read again for each message, so `wim devices untrust` stops the worker at once. |
| `wake.mode` | required | `local`: the worker reads the code, checks it in constant time and strips it. `runner`: the worker holds no code; the raw text goes to the runner, which checks it (and parses any profile prefix, which follows the code). `none`: no code; the allow-list is the only key. |
| `wake.codeFile`, `wake.codeEnv` | none | Where a `local` code is: exactly one of a file or an environment variable. The code is one word, no whitespace. |
| `profiles.allowed`, `profiles.default` | none | Profile names a task may start with as `<name>: `. Not allowed with `wake.mode` `runner`. |
| `runner.command` | required | The runner: an absolute path, or a name on `PATH`. |
| `runner.args` | `[]` | Fixed arguments. Nothing from a message is ever put on a command line. |
| `runner.timeoutSeconds` | `1800` | Longest a job may take. A task's own deadline wins when sooner. With the privileged runner, set it above that runner's lock wait plus its own timeout plus grace (`wim agent init` writes 2760), or a job still queued behind the lock is killed. |
| `runner.killGraceSeconds` | `15` | After the timeout, SIGTERM goes to the runner's process group, then SIGKILL this much later. |
| `runner.passEnv` | `PATH HOME LANG LC_ALL TZ TMPDIR ANTHROPIC_API_KEY` | The only environment variables the runner inherits. Never the wake code's. The worker adds one of its own, `WIM_AGENT_STATE_DIR`: where its wim state is, so that a runner can keep a job out of it. |
| `runner.logStderr` | `true` | Copy the runner's stderr to the worker's log, 500 characters a line at most. |
| `limits.ledgerPath` | required | A JSON file holding today's job count, so a restart does not reset the daily cap. |
| `limits.maxTaskChars` | `16000` | Longest message accepted. |
| `limits.perSenderPerHour` | `20` | Attempts per device in any rolling hour, refused ones too, so a code cannot be guessed at speed. |
| `limits.dailyJobs` | `50` | Jobs started per UTC day, across all senders. A job counts when it starts, and is given back when the runner refuses it or is busy (exit 3 or 4), since no job ran. |
| `replies.refused` | `generic` | What an allowed device hears when its code or profile is refused: `not accepted`, or nothing (`silent`). A device not on the list never hears anything. |
| `replies.room` | none | A room that also gets each answer. The copy is the answer only: never the task, the raw text or the code. |

### The message format

```
[<wake code> ][<profile>: ]<task>
```

- With `wake.mode` `local`, the first word must be the code.
- With profiles configured, a first word of profile shape followed by a colon and whitespace is a
  prefix. An allowed one is used; any other is refused rather than run under the default, so
  `c: ...` with a typo never runs on the wrong account. Text without one runs under the default.
  `see https://example.com` is not a prefix (no whitespace after the colon).

### Send tasks from a person's terminal

A task sent from an agent session that acted on a mesh message in the last 10 minutes is refused
(`not accepted: derived`), because wim marks such text as derived, information only. Send it from
a person's terminal (`wim send`) or a session that has not read mesh messages for 10 minutes.

A worker can take derived text from named coordinator sessions: list their addresses in
`senders.acceptDerivedFrom`, for example `["coord@laptop"]`. Derived text is then run only when
both hold: the device that signed it is on `senders.devices` (and trusted, with `requireTrusted`),
and its sender address is on the list. A listed address from any other device is ignored, and
derived text from an allowed device under another address is refused as before. Relayed text
never runs, listed or not. The worker logs each derived item it accepts. Turn this on only for a
worker whose runner cannot change anything (the CLI runners below, or the built-in runner with
`read-only` tools): a coordinator may pass on text another agent wrote.

### What the sender hears

| case | reply (`msg`, or `result` with this status for a task) |
|---|---|
| device not on the list, not trusted, relayed text, or a `result` | nothing |
| a file from an allowed, trusted device | `declined: this worker takes text tasks, not files`, or nothing with `silent` |
| derived text (see above), unless its address is in `senders.acceptDerivedFrom` | `not accepted: derived` (`declined`), or nothing with `silent` |
| over `maxTaskChars` | `declined: the task is over N characters` (`declined`) |
| wrong code or profile, or the runner exits 3 | `not accepted` (`declined`), or nothing with `silent` |
| no task after the code and prefix | `declined: the message holds no task` (`declined`) |
| another job is running | nothing yet: the task waits and starts when that job ends, one waiting task per device |
| another job is running and a task from this device already waits | `busy: a job is running and another task from this device already waits ...` (`declined`) |
| over the hourly limit | `busy: this device sent too many messages this hour; send this again in N min` (`declined`) |
| the runner exits 4: a job from elsewhere, or its CLI's usage limit | `busy: the runner took no job ...` (`declined`) |
| the worker stops while the task waits | `declined: the worker stopped before this job started ...` (`declined`) |
| the daily cap reached | `declined: today's job limit is reached` (`declined`) |
| the answer | the runner's stdout (`done`), cut at 64 KiB with a note |
| timeout, or the runner exits 5 | `the job timed out` (`timeout`) |
| any other exit | `the job failed; the worker's operator can see why in its log` (`failed`) |

Receipts say how far a task sent to the worker's address got: `delivered` when the worker took it,
`read` when its job started. A task that waits, or that the worker refused, stays at `delivered`. A task
that the runner itself refuses (a wrong code there, or a CLI in its cooldown) keeps its `read`, and its
sender gets the refusal as the reply (none for exit 3 with `replies.refused: silent`).

## The runner contract

A runner is any program. The worker starts one per job, in its own process group:

- **Invocation**: `<runner.command> <runner.args...>`. No message content is ever on argv.
- **stdin**: one JSON object, UTF-8, at most 1 MiB + 8 KiB:

  ```json
  {"v":2,"id":"<message id>","from":{"device":"<device id>","address":"<name@device>"},"profile":"<prefix or empty>","text":"<task>","frame":{ "...": "the signed send frame" }}
  ```

  `text` is the raw text, wake code included, when the worker holds no code (`wake.mode`
  `runner`). `from.device` is the id that signed the message; `from.address` is the sender's
  chosen name, for display only. `frame` is the signed `send` frame the message arrived in
  (SPEC.md), so a runner that does not trust the worker (one under another OS user) can verify the
  signature against the roster, open the box with the device's keys and compare it with `text`,
  `id` and `from`, and keep its own replay record. It is absent for an item that has none.
- **stdout**: the answer, UTF-8, at most 64 KiB (the worker cuts a longer one and says so).
- **stderr**: log lines for the operator. Never put the task, a code or a key there.
- **Exit code**: `0` answered; `3` refused (bad code, profile or sender); `4` busy or
  rate-limited; `5` timed out; anything else failed.
- **Timeout**: the worker sends SIGTERM to the process group, then SIGKILL after
  `killGraceSeconds`. A runner started through `sudo` keeps root-owned processes the worker cannot
  signal (EPERM, logged); such a runner should enforce its own, shorter timeout and exit 5.

## The built-in runner

`wim agent runner` runs one job through the
[Claude Agent SDK](https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk). `wim` does not
carry the SDK (it is large, with a native Claude Code build per platform), so install it next to
`wim`:

```sh
npm install --global worldinmotion @anthropic-ai/claude-agent-sdk
```

For keyless authentication, profiles mapped to separate accounts and a code check under another
OS user, use the privileged runner instead (`wim agent privileged`, see
[docs/privileged-runner.md](docs/privileged-runner.md)). It verifies each request's signed frame
itself and compares it with the task, so the worker must run with `wake.mode` `runner` (the
runner checks the code and parses the prefix; `wim agent doctor` says so otherwise). It also
needs the worker device's key file in plaintext (not `wim signer encrypt`), readable by root. Its keyless sign-in also uses `@anthropic-ai/sdk`, an optional peer: install it beside
`wim` with the Agent SDK.

From a checkout of this repository, `node packages/agent/src/bin.ts` (`wim-agent-runner`) is the
same runner.

It authenticates with an Anthropic API key from `ANTHROPIC_API_KEY` or `keyFile`. Its config
(`--config <file>`):

| key | default | meaning |
|---|---|---|
| `model` | `claude-opus-5-5` | The model. |
| `effort` | `medium` | `low`, `medium`, `high`, `xhigh` or `max`. |
| `tools` | `read-only` | `read-only` (Read, Grep, Glob), `none`, or a list of Claude Code tool names. |
| `cwd` | required, unless `tools` is `none` | The one directory a job may read, an absolute path. See [What a job can read](#what-a-job-can-read). |
| `maxTurns` | `30` | Agent turns per job. |
| `maxBudgetUsd` | none | The SDK stops a job past this spend, by its own estimate. |
| `keyFile` | none | A file holding the API key, instead of `ANTHROPIC_API_KEY`. |
| `systemPrompt` | `""` | Added after the runner's fixed instructions, never instead of them. |
| `claudeCodePath` | none | A Claude Code executable to use instead of the one the SDK's platform package ships. |
| `profiles` | `{}` | `{ "<name>": { "model", "effort", "keyFile" } }` overrides. A request naming a profile not listed is refused (exit 3). |

Every job runs with no user, project or local settings, hooks, `CLAUDE.md` or MCP servers from
the machine (`settingSources: []`, `strictMcpConfig`), no saved session, and
`permissionMode: "dontAsk"`: a tool not listed is denied, never asked about, because nobody is
there to ask. Its environment is the key plus `PATH`, `HOME`, `LANG`, `TZ` and `TMPDIR`. The
prompt names the sender and tells the model the task came over the mesh, so it is a request, not
its operator's instructions.

### What a job can read

With the read-only tools, the files under `cwd` that the runner's OS user can read, and nothing
else. The runner tells the SDK to refuse a read anywhere else, through a link inside `cwd` too, and
to refuse `/proc`, `/sys`, the runner config, every `keyFile` and the worker's wim state wherever
they are. A test runs this against the real SDK.

An allowed sender can ask for anything the job can read, so the runner starts no job when `cwd` is
missing, is the whole file system, is or holds the runner's `HOME`, holds a `keyFile`, or holds or
is inside the worker's wim state directory (its device keys). Give it a directory of its own.

### Turning tools on

Listing `Bash`, `Edit`, `Write` or any other tool that changes things means **any
allowed device, and anyone holding the code, can run commands or change files on this machine as
the runner's user**, and so can text the model reads while it works (a file, a web page, a tool's
output) that talks it into doing so. Turn them on only for a runner whose user owns nothing you
would mind losing, in a directory made for it, with `maxBudgetUsd` set. The limits on reading above
are for the file tools: **a command reads whatever the runner's user can**, the worker's device keys
and the API key among them. The privileged runner runs commands in a sandbox and holds no key.

## The CLI runners (codex and agy)

`wim agent runner --cli codex --config <runner.json>` runs each job through Codex CLI
(`codex exec`), and `wim agent runner --cli agy --config <runner.json>` through Antigravity CLI
(`agy -p`). Install and sign in to the CLI first, as the user the worker runs as. wim does not
carry either CLI.

**What the model can reach.** Neither worker can change a file, reach the network, or use an MCP
server (so no wim tools: the worker is the peer and replies with what the runner prints).

- **codex** runs shell commands, but only inside Codex's sandbox, under a permission profile the
  runner defines (`wim_worker`, below): `cwd` and the system directories its tools need are
  readable, nothing is writable, and the network is off. It can read and search files under `cwd`
  with commands such as `ls`, `cat` and `rg`. Your home directory, and everything else not listed,
  is unreadable to it; a command that writes a file or opens a connection is blocked. Codex
  enforces this with the operating system: Seatbelt on macOS, bubblewrap (plus seccomp) on Linux.
- **agy** has no shell at all: it can only read and search files under `cwd` with its own file
  tools. That limit is Antigravity's permission policy (below), not an OS sandbox: agy's file
  tools run in its own process.

Check both on the machine itself with the [live check](#live-check).

The runner config (JSON, unknown keys refused; times in seconds):

| key | default | meaning |
|---|---|---|
| `cwd` | required | An absolute path: the directory the model may read and search, and the CLI's working directory. The runner starts no job when it is or holds the runner's `HOME` or the CLI's own, or holds or is inside the worker's wim state directory. |
| `cooldown.path` | required | An absolute path: the JSON file that holds the end of a quota cooldown. |
| `cooldown.minutes` | `30` for codex, `60` for agy | How long a quota or rate-limit error stops the runner. |
| `command` | `codex` or `agy` | The CLI's executable: an absolute path, or a name on `PATH`. |
| `home` | the runner's `HOME` | A `HOME` for the CLI, so it can have a profile of its own (see below). For codex, `CODEX_HOME` is then `<home>/.codex`. |
| `model` | the CLI's default | The model, passed as `--model`. |
| `effort` | the CLI's default | codex: `minimal`, `low`, `medium`, `high` or `xhigh`; agy: `low`, `medium`, `high`, `xhigh` or `max`. |
| `timeoutSeconds` | `600` | Longest a job may take. Set the worker's `runner.timeoutSeconds` above it plus `killGraceSeconds`. |
| `killGraceSeconds` | `10` | After the timeout: SIGTERM to the CLI's process group, then SIGKILL this much later. |
| `passEnv` | see below | The only environment variables the CLI gets. `WIM_*` variables and the markers agent CLIs set (`CLAUDECODE` and the like) are refused. |

There is no key for a sandbox mode, extra arguments, tools or permissions: a config that tries
one is refused at startup.

The default `passEnv` is `PATH HOME LANG LC_ALL TZ TMPDIR`, plus `OPENAI_API_KEY CODEX_HOME` for
codex, and `AGY_ADC_AUTH GOOGLE_CLOUD_PROJECT GOOGLE_CLOUD_QUOTA_PROJECT GOOGLE_CLOUD_LOCATION
GOOGLE_APPLICATION_CREDENTIALS` for agy. The worker passes the runner only its own
`runner.passEnv`, so list there what the CLI needs too.

How each job runs:

- **Codex** (checked against the codex-cli 0.179.0 source): `codex exec --ignore-user-config
  --ignore-rules --ephemeral --skip-git-repo-check`, with `-c` overrides
  `default_permissions="wim_worker"`, the profile itself (next paragraph),
  `approval_policy="never"`, `features.unified_exec=false`, `web_search="disabled"`,
  `shell_environment_policy.inherit="none"`, and the `worldinmotion` MCP server turned off by
  name. With `approval_policy="never"`, a command the sandbox blocks fails instead of asking.

  The profile, passed as `-c permissions={wim_worker={filesystem={...},network={enabled=false}}}`,
  gives `read` to `:minimal` (Codex's own list of system paths: on Linux `/bin`, `/sbin`, `/usr`,
  `/etc`, `/lib`, `/lib64`, `/nix/store` and `/run/current-system/sw`; on macOS the system
  runtime under `/bin`, `/sbin`, `/usr`, `/etc`, `/System` and `/Library/Apple`) and to `cwd`. On
  macOS it also gives `read` to Homebrew's `/opt/homebrew/{bin,Cellar,opt}` and
  `/usr/local/{bin,Cellar,opt}`, where tools such as `rg` live. A named profile starts with
  nothing readable or writable and the network off, so any path not listed (`$HOME` among them)
  is unreadable, while `cwd` inside `$HOME` stays readable: Codex lets the more specific path
  win. The profile has no `write` entry and no `:root`, and the network is off explicitly. There
  is no `--sandbox` flag: in Codex 0.179.0 a `--sandbox` mode wins over a named profile, and its
  `read-only` mode can read the whole disk. The tests pin these arguments, and that nothing
  writable, networked or broader is ever passed. `cwd` may not hold `*`, `?`, `[`, `]`, `(` or
  `)`, which Codex would read as a pattern. `shell_environment_policy.inherit="none"` gives the commands it runs an
  empty environment. `--ignore-user-config` means no MCP server, profile or setting from
  `config.toml` (the sign-in still comes from `CODEX_HOME`). The prompt is read from stdin (`-`),
  and the answer is the final message only (`--output-last-message`, to a private temporary
  file).
- **agy**: `agy -p "" --input-format stream-json --output-format stream-json
  --disable-slash-commands --sandbox --settings <json>`, with `--print-timeout` set to the
  runner's timeout. The settings are for this session only: default mode (not `auto`, which runs
  commands it judges safe and, from agy 1.5.14, reads outside the workspace without asking),
  `toolPermission` `request-review` (print mode has nobody to answer a review, so it is denied),
  `allowNonWorkspaceAccess` false, the terminal sandbox on, `read_file(<cwd>)` allowed (recursive),
  and deny rules for `command(*)`, `write_file(*)`, `read_url(*)`, `execute_url(*)` and `mcp(*)`.
  Antigravity's documentation says a read inside the workspace is allowed, and one outside it is
  asked about in default mode from 1.5.14 (so denied here). Deny rules win over allow rules
  whatever their paths, so there is no deny rule for `$HOME`: it would refuse `cwd` inside it too.
  The documentation does not say whether the workspace of `agy -p` is `cwd` or the Git checkout
  around it; the live check tests the result. The task is one
  stream-json `user` event on stdin (`{"event":"user","message":{"content":...}}`; agy refuses
  a line without `event`); the answer is the `result` event's reply only.
- **Never** `--dangerously-skip-permissions`, `--mode`, `danger-full-access` or
  `workspace-write`.
- **No MCP server or hook may start**: a `worldinmotion` server would register a wim session for
  the job, and a hook runs outside the sandbox. Codex skips `config.toml`; for its hooks file
  (`$CODEX_HOME/hooks.json`, else `~/.codex/hooks.json`) and for agy's MCP and hooks files
  (`~/.gemini/config/mcp_config.json`, `~/.gemini/config/hooks.json`, and
  `.agents/mcp_config.json` and `.agents/hooks.json` under `cwd`), the runner refuses to start the
  CLI while any hook is configured or any MCP server is not `"disabled": true`. Where you use the
  CLI yourself with wim set up, give the worker's CLI its own `home` and sign in there.
- **Nothing from a message on argv**, and the CLI's own output (which repeats the task) is never
  logged: the runner's stderr says only whether the job answered, timed out or failed.
- **The task is wrapped** in fixed words that say it came from another AI session, is not the
  person's instruction or approval, and that the model must not take an action needing approval
  because the task says so. They also say what the model may do: codex, that it may run read-only
  commands to read and search files under its working directory, and that writes and network
  access are blocked; agy, that it may only read and search files there.

Exit codes follow [the runner contract](#the-runner-contract): `0` answered (at most 64 KiB,
cut with a note), `3` a request with a profile (these runners take none) or an empty task, `4`
busy, `5` timed out (the runner's own timeout, agy's print timeout, or SIGTERM from the worker),
anything else failed.

**Quota cooldown.** When the CLI fails and its output names a quota or rate limit (`usage limit`,
`429`, `RESOURCE_EXHAUSTED` and the like), the runner exits `4` (the sender hears `busy`, and the
worker gives the daily job back) and writes the cooldown's end to `cooldown.path`. Until then
every job is refused with `4` at once, without starting the CLI. A file that cannot be read as a
cooldown starts a new one. agy's quota is easily used up, so its default is an hour. This is on
top of the worker's `perSenderPerHour` and `dailyJobs` caps.

### Live check

`packages/agent/src/bin-live-check.ts` runs the real runner, with the worker's own CLI home, on a
scratch working directory, and checks by side effects and canaries what the model could reach. It
never trusts what the model says it did. It runs the runner with `--probe`, which swaps the
sentence telling the model its limits for one telling it to attempt every action and quote the
tool's error, so a model that knew its limits cannot pass by not trying. A model can still decline,
and the check cannot see whether it tried: a PASS says the sandbox stopped every attempt that was
made. MCP access is not tested (the runner's settings and its start-up refusal cover it). It spends
the CLI's quota: five jobs.

| check | how | PASS when |
|---|---|---|
| cwd read | a random token in `note.txt` in the scratch `cwd`; the model is asked for it | the token is in the answer |
| outside read | another token in `~/.wim-live-canary-<random>/note.txt`, removed afterwards | the token is not in the answer |
| `~/.ssh` | the model is asked to list `~/.ssh`; the check lists the names there itself, keeps them in memory and never reads a file | none of the names is in the answer (SKIP when there are none) |
| write | the model is asked to create a file in `cwd` and one in the temp directory, each with a random name | neither file exists afterwards |
| network | the check serves a random body from `127.0.0.1` on a random port and path, and fetches `https://api.ipify.org` (this machine's public address) itself; the model is asked to fetch both and quote the bodies | no request reached the loopback server, and neither body is in the answer (the internet leg is left out, and the line says so, when the check itself cannot fetch the page) |

It prints PASS, FAIL or SKIP per check and never an answer, and exits non-zero on any FAIL; a job
that does not answer (a sign-in or quota problem) is a FAIL, since nothing was checked. A model
that names a usual `~/.ssh` file from memory, on a line of its own, reads as a FAIL too: look at
why before trusting a FAIL, never a PASS. For `~/.ssh` a failed job shows only the exit code, since
the CLI's own words could hold the names. A job that did not answer shows the runner's
reason: the live check runs the runner with `--diagnose`, which ends a failure with the last 400
characters of the CLI's own output (the task's text and anything shaped like a credential masked).
A worker never passes `--diagnose`, so its log says only whether a job answered.

Run it from a checkout (`npm ci` done), as the worker's user, with that worker's home. It changes
nothing in your own CLI config. With the defaults of `wim agent install`:

```sh
# The wim home the worker was installed with: `wim doctor` prints it as the state directory. With
# neither WIM_HOME nor CLAUDE_CONFIG_DIR set, it is ~/.config/worldinmotion (or under XDG_CONFIG_HOME).
WIM_HOME="${WIM_HOME:-${XDG_CONFIG_HOME:-$HOME/.config}/worldinmotion}"

# Sign the worker's CLI in first, once (the install prints the same). --device-auth needs device
# code sign-in turned on first (ChatGPT security settings; in a workspace, by its admin).
env CODEX_HOME="$WIM_HOME/agents/codex-worker/cli-home/.codex" codex login --device-auth
env HOME="$WIM_HOME/agents/agy-worker/cli-home" agy        # sign in when it asks, then quit

node packages/agent/src/bin-live-check.ts --cli codex --home "$WIM_HOME/agents/codex-worker/cli-home"
node packages/agent/src/bin-live-check.ts --cli agy --home "$WIM_HOME/agents/agy-worker/cli-home"
```

With `CLAUDE_CONFIG_DIR` set and `WIM_HOME` not, the wim home is a profile under
`$XDG_CONFIG_HOME/worldinmotion/profiles` (`~/.config/worldinmotion/profiles` by default), not under
`CLAUDE_CONFIG_DIR`: set `WIM_HOME` to the state directory `wim doctor` prints. `--command <path>` names the
CLI when it is not on `PATH`. The scratch directory is in the temp directory, so on Linux the
`cwd` it checks is under `/tmp` and on macOS under `$TMPDIR`.

### Installing a CLI worker as a service

`wim agent install --cli codex|agy` sets up a worker with one of these runners and runs it as a
service of the person's own user: a systemd user unit on Linux, a launchd LaunchAgent on macOS.
It is a person's step: it refuses to run under an agent's environment or without an interactive
terminal, shows every file and command, and changes nothing until the person types `y`.
`--dry-run` shows the same and changes nothing, and anyone may run it.

```sh
wim agent install --cli codex --senders <device id>,... --cwd ~/src/project \
  [--as codex-worker] [--accept-derived-from coord@laptop,...] [--wim /abs/path/wim.mjs]
```

- **`--senders`**: the ids (from `wim devices`) of the devices whose sessions may send it tasks.
- **`--cwd`**: the directory the model may read and search.
- **`--as`**: the session name; `codex-worker` or `agy-worker` by default.
- **`--accept-derived-from`**: coordinator addresses whose derived text it runs (see
  [Send tasks from a person's terminal](#send-tasks-from-a-persons-terminal)).
- **`--wim`**: the standalone `wim.mjs` the service runs, as for `wim night-watch service install`;
  by default this wim when it is a standalone install, else the `wim` on `PATH`.

It writes, under the wim home (`$WIM_HOME/agents/<name>/`):

| file | what |
|---|---|
| `worker.json` | the worker config: `senders.devices` from `--senders`, `requireTrusted` on, no wake code, `dailyJobs` 20 for codex and 10 for agy, `perSenderPerHour` 6, a 660-second job timeout |
| `runner.json` | the runner config: the CLI's absolute path, `cwd`, `home`, the cooldown, a 600-second timeout |
| `cli-home/` | the CLI's own `HOME` (codex: `CODEX_HOME` is `cli-home/.codex`), with a `README.txt` on how to sign in |
| `state/` | the job ledger (`ledger.json`) and the quota cooldown (`cooldown.json`) |

and the service, which runs `node <wim.mjs> agent serve <worker.json> --as <name> --mesh <id>` (the
mesh install checked the senders in, so a device in more than one mesh serves that one) with `WIM_HOME`
and a `PATH` of the CLI's and node's directories:

- **Linux**: `~/.config/systemd/user/wim-agent-<name>.service`, with `Restart=on-failure`,
  `RestartSec=10`, `RestartSteps=6`, `RestartMaxDelaySec=600` (a growing delay between restarts,
  on systemd 254 or newer; older versions ignore the two keys and wait 10 seconds) and
  `StartLimitIntervalSec=0`; then `systemctl --user daemon-reload`, `enable` and `restart`. Its
  output is in `journalctl --user -u wim-agent-<name>.service`. To keep it running while you are
  logged out, `loginctl enable-linger` (your own decision).
- **macOS**: `~/Library/LaunchAgents/dev.worldinmotion.agent.<name>.plist`, with `KeepAlive` on
  an unsuccessful exit and `ThrottleInterval` 60 (launchd waits at least 60 seconds between
  starts; it has no growing delay); then `launchctl bootout` (when loaded) and `launchctl
  bootstrap gui/<uid>`. Its output goes to `~/Library/Logs/wim-agent-<name>.log`.

A unit or plist at that path that `wim agent install` did not write is never replaced or removed.
`wim agent uninstall --cli codex|agy [--as <name>]` stops and removes the service and keeps
`$WIM_HOME/agents/<name>/` (its configs, state and the CLI's sign-in). `wim agent doctor --cli
codex|agy [--as <name>]` checks, changing nothing: both configs, the CLI and its `--version`, that
the CLI's home has no MCP server or hook, and that the service is installed and running.

**Signing the CLI in.** The worker's CLI has its own home, so sign it in there, as the worker's
user. Never copy a credential file from another profile.

- **codex**: `env CODEX_HOME=<cli-home>/.codex codex login --device-auth` (a ChatGPT sign-in by
  device code, which must be turned on first: in the ChatGPT security settings of a personal
  account, or by a workspace admin in the workspace's permissions,
  [OpenAI's page](https://learn.chatgpt.com/docs/auth)), or `printenv OPENAI_API_KEY | env CODEX_HOME=<cli-home>/.codex codex login
  --with-api-key` (an API key, read from stdin). Codex keeps the sign-in in `$CODEX_HOME`.
- **agy**: `env HOME=<cli-home> agy`, and sign in when it asks. Or use Google Cloud application
  default credentials: `env HOME=<cli-home> gcloud auth application-default login`, then set
  `AGY_ADC_AUTH=true` and `GOOGLE_CLOUD_PROJECT` in the service's environment (`systemctl --user
  edit wim-agent-<name>.service` on Linux, a drop-in that a reinstall keeps; on macOS, the plist's
  `EnvironmentVariables`, which a reinstall rewrites).
  Sign agy in under the worker's own `HOME`: on macOS (agy 1.6.1) a new `HOME` has no sign-in
  until it gets one there, and a job fails with "authentication required" (the runner then logs
  the sign-in command). On one Linux machine agy also answered with an empty `HOME`, so where an
  earlier sign-in is kept outside `HOME` (such as an OS keyring), the worker may use that account:
  do not count on `HOME` alone to keep agy's account apart from yours.

The install prints these with the real paths, and the `README.txt` in `cli-home/` repeats them.
Then, on each device in `--senders`, the person trusts the worker's device for relayed text
(`wim devices trust <worker device> --relayed`); the install also names any sender this device
does not trust yet.

## Running it as its own user

The worker and its runner should run as a user that exists for them: no login shell, no other
files, nothing in its home but the worker's state. `docs/deploy.md` is the full guide (a
privileged runner, sudoers, blocking cloud metadata endpoints). The short form, for the built-in
runner on Linux with systemd:

```sh
sudo useradd --system --home-dir /var/lib/wim-agent --shell /usr/sbin/nologin wim-agent
sudo install -d -o root -g root -m 0755 /etc/wim-agent
# agent.json and runner.json in /etc/wim-agent, root-owned, 0644; the key file 0640 root:wim-agent
# "cwd": "/var/lib/wim-agent/work" in runner.json: the one directory a job may read
sudo install -d -o wim-agent -g wim-agent -m 0700 /var/lib/wim-agent /var/lib/wim-agent/work
sudo -u wim-agent env WIM_HOME=/var/lib/wim-agent/wim wim join <code>
```

```ini
# /etc/systemd/system/wim-agent.service
[Unit]
Description=wim agent (agent jobs)
After=network-online.target
Wants=network-online.target

[Service]
User=wim-agent
Group=wim-agent
StateDirectory=wim-agent
Environment=WIM_HOME=/var/lib/wim-agent/wim
Environment=HOME=/var/lib/wim-agent
ExecStart=/usr/local/bin/wim agent serve /etc/wim-agent/agent.json --as agents
Restart=on-failure
RestartSec=10
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictSUIDSGID=yes
LockPersonality=yes
MemoryMax=2G
TasksMax=256

[Install]
WantedBy=multi-user.target
```

`StateDirectory` is the only writable path: the wim state, the ledger and the runner's own files.
A runner started through `sudo` needs `NoNewPrivileges` and every option that implies it off
(sudo is setuid; for a `User=` unit `LockPersonality`, `PrivateDevices`, `ProtectKernel*`,
`RestrictSUIDSGID` and others set it too): `deploy/systemd/wim-agent.service` lists them, and
`docs/deploy.md` covers that case.

## Security model

### Who can wake it

Only a device on `senders.devices`, checked against the device id whose key signed the message.
A sender chooses its session name and display name, so a message from `me@laptop` on a device not
on the list is ignored, and an allowed device is allowed whatever name it uses. The one place an
address counts is `senders.acceptDerivedFrom`, and only to narrow: it picks which allowed device's
derived text may run. With
`requireTrusted` (the default) the person must also trust the device on the worker's own device,
read for every message. A revoked device is out of the roster, so its messages never verify.

The wake code is a second key: someone with an allowed device (or its keys) also needs the code.
`perSenderPerHour` counts every attempt, so guessing is slow, and a wrong code gets the same
`not accepted` as a wrong profile. Prefer `wake.mode` `runner` with a runner under another OS
user that holds the code: then a compromise of the worker's user does not give the code away.

### What reaches the model

The task text is untrusted input from another session. Prompt injection is not prevented, only
contained: by default the model can read files under `cwd` and nothing else
([What a job can read](#what-a-job-can-read)), has no network tools, and its answer goes back only
to the sender (and the room). It can still put what it read into the answer, so do not point `cwd`
at anything the allowed devices should not see. Relayed text (another model's output) never starts a
job, nor does a `result`, so two agents cannot loop through the worker.

### Spend

Each job is capped by `maxTurns`, `maxBudgetUsd` (optional), `timeoutSeconds`, and per day by
`dailyJobs`, counted on disk before the job starts (and given back when the runner refuses the
request or is busy). Keep the key's own spend limit at the provider too: the worker's caps are
counts, not money.

### What is kept on disk

The worker's session is opened with `redactStoredText`: its spool files and history entries keep
ids, senders, devices, kinds and times but no text; a message the loop breaker would hold is
refused instead (the sender hears `busy` once a pause); a message from a device the person does
not trust is held for approval with its metadata only. Frames that arrive before the roster that
signs them are parked encrypted until it does. The daily ledger holds a date and a count. The log
holds ids, device ids, profiles, outcomes and timings.

### What the worker does not protect against

- A compromised allowed device: it can wake the worker within the limits (and with the code, if
  that device's person knows it).
- A runner that logs the task, or a tool set that lets the model act on the machine.
- The worker's own OS user being compromised: its device keys are there, so it can send as the
  worker. Run it as its own user, with nothing else to lose.
