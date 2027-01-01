# Deploying the wim agent on a Linux host

This guide takes a fresh Linux machine to a running agent: a wim session that sleeps until one of
your devices messages it, runs one Claude Agent SDK job, and replies. Everything is configuration:
the files you install come with `wim` itself (the npm package carries this kit), and nothing
needs editing beyond the values marked `REPLACE_...` and the paths you choose to change.

## What runs, and as whom

| Piece | User | Holds | Can reach |
|---|---|---|---|
| the peer, `wim agent serve` (`wim-agent.service`) | `wim-agent` | its wim device keys | the relay; one root program through sudo |
| the privileged runner (`wim agent privileged`, through `/usr/local/sbin/wim-agent-privileged-runner`) | root, per job | the model credential or the means to mint one; the wake code | the cloud metadata service |
| the worker (the Agent SDK job) | `wim-agent-worker` | no credential: a loopback proxy address and a key that works only there, for one job | the model API through that proxy; read-only tools in its own directory |
| scheduled jobs (`wim-agent-job@<job>`) | root, then the worker | whatever `collect` and `post` need | as their scripts decide |

The split is the security model (README, SECURITY-MODEL section). In short:

- **The peer reads the network, so it holds nothing worth stealing.** No cloud credential (the
  metadata service is blocked for its uid), no model key, and no wake code: with `wake.mode`
  `"runner"` the raw text goes to the privileged runner, which checks the code itself.
- **The peer may run exactly one root program, with no arguments** (`deploy/sudoers/wim-agent`).
  The request travels on stdin as one JSON object (the runner contract), so nothing from a message
  ever reaches a command line, and the runner re-checks the sender, the code, the profile and the
  limits on its own.
- **The worker runs the model, so it gets the least**: its own user, read-only tools by default,
  no metadata service, and no credential at all ("The job's credential", below).
- **All of it shares one capped slice** (`wim-agent.slice`), so a runaway job cannot starve the
  host, and one job lock, so a message and a scheduled job never run at once.

A simpler layout, one user and an API key with no privileged runner, is at the end
("Variant: no privileged runner"). Use it on a machine of your own where no cloud identity is at
stake.

## Requirements

- Linux with systemd, `sudo`, util-linux `flock` and `runuser`, and `nft` (nftables) or `iptables`.
- Node.js 22.18 or later, installed for every user (for example in `/usr/local/bin` or `/usr/bin`).
- At least 1.5 GB of memory free for the agent (the slice caps it at 1200 MB; the runner refuses
  to start a job when less than 900 MB is available).
- A wim mesh you already use on your own devices, and a terminal on one of them for the join.

Run every command below as root unless it says otherwise.

## 1. Install wim and the kit

`wim` is the one npm package, `worldinmotion`; the Agent SDK installs beside it, since `wim` does
not carry it. Install both root-owned, so neither agent user can change the code root runs:

```sh
npm install --global --prefix /usr/local worldinmotion@3.0.0 @anthropic-ai/claude-agent-sdk@0.3.353
find "$(npm root --global --prefix /usr/local)" -perm /022 -not -type l   # must print nothing
```

The npm package carries the kit, the same files as `packages/agent/deploy/` in the repository at
that release, with their modes:

```sh
KIT="$(npm root --global --prefix /usr/local)/worldinmotion/agent-kit/deploy"
ls "$KIT"
```

`wim agent init <config> --kit <dir>` writes the same tree into a directory of your choice
instead (it never overwrites), if you would rather review or keep the files elsewhere.

## 2. Create the two users

```sh
useradd --system --home-dir /var/lib/wim-agent --no-create-home --shell /usr/sbin/nologin wim-agent
useradd --system --home-dir /var/lib/wim-agent-worker --create-home --shell /usr/sbin/nologin wim-agent-worker
install -d -o wim-agent -g wim-agent -m 0700 /var/lib/wim-agent /var/lib/wim-agent/wim
install -d -o wim-agent-worker -g wim-agent-worker -m 0750 /var/lib/wim-agent-worker/work
install -d -o root -g wim-agent-worker -m 0750 /var/lib/wim-agent-in
install -d -o root -g root -m 0700 /var/lib/wim-agent-privileged
```

Neither user may be in any other group, and neither gets a login shell or a password.

`/var/lib/wim-agent-in` is where root puts a scheduled job's inputs. It is outside the worker's home
on purpose: only root may change it or a directory above it.

## 3. Close the metadata service to both users

On a cloud VM, any process that can reach the metadata address (169.254.169.254 on AWS, GCP and
Azure) can ask it for the instance's credentials. Only root needs it, for the runner to sign in
for each job, so the peer and the worker are blocked by uid:

```sh
install -o root -g root -m 0755 "$KIT/wim-agent-imds-block" /usr/local/sbin/wim-agent-imds-block
wim-agent-imds-block apply wim-agent wim-agent-worker
wim-agent-imds-block verify wim-agent wim-agent-worker
```

`apply` uses nftables when `nft` exists (one table, `inet wim_agent_imds`) and iptables
otherwise. Besides 169.254.169.254 it blocks the other places a cloud hands out credentials: the
AWS container and EKS Pod Identity endpoints and the AWS and GCP IPv6 metadata addresses (the
script's header lists them). Add any other address with `--also <address>`. `verify` checks that the rule is in place and that a connection as each user
fails, then tries the address as root as a control: on a cloud VM it prints `control root reaches`;
if root cannot reach it either, the host has no metadata service and only the rule check means
anything.

The rules do not survive a reboot or a firewall reload by themselves, so both units run `apply`
again before they start (`ExecStartPre=`). You can check by hand at any time:

```sh
nft list table inet wim_agent_imds            # or: iptables -S OUTPUT | grep -- '--uid-owner'
runuser -u wim-agent -- curl -sS -m 3 -o /dev/null http://169.254.169.254/ && echo OPEN || echo blocked
```

Why not `IPAddressDeny=` in the unit: the root runner that sudo starts lives in the peer's cgroup
and needs the metadata service, so a cgroup rule would block it too. The uid match blocks exactly
the two users and nobody else.

## 4. Join the mesh as the peer

The peer is a device in your mesh, so it joins like any other: an invite on one of your own
devices, the join here, the comparison code typed on your device. Run both in terminals you opened
yourself.

On one of your own devices:

```sh
wim invite
```

Here, in your own terminal, as the peer user:

```sh
runuser -u wim-agent -- env HOME=/var/lib/wim-agent WIM_HOME=/var/lib/wim-agent/wim wim join <code> --name <device-name>
```

When it asks whether the device that admitted it, and then each other device, is "your own
device", answer **yes only for the devices that should be able to wake the agent**: the peer acts
only on devices it trusts (step 5), so this is the first half of the allow-list.

## 5. Choose who may wake it

List the devices, with their ids, from the peer:

```sh
runuser -u wim-agent -- env HOME=/var/lib/wim-agent WIM_HOME=/var/lib/wim-agent/wim wim devices list
```

The allow-list takes **device ids**, the 22-character keys from that list, never names: a session
or device name is chosen by whoever runs it. With `senders.requireTrusted` (the default) a device
must also be trusted by the peer itself (`wim devices trust`) at the moment its message arrives, so
untrusting a device stops it at once without a config change. To trust one you skipped in step 4,
or untrust one:

```sh
runuser -u wim-agent -- env HOME=/var/lib/wim-agent WIM_HOME=/var/lib/wim-agent/wim wim devices trust <device-name>
runuser -u wim-agent -- env HOME=/var/lib/wim-agent WIM_HOME=/var/lib/wim-agent/wim wim devices untrust <device-name>
```

On each device that will send to the agent, trust the agent's device for relayed text. Its
replies are marked relayed, and a device trusted only plainly holds relayed messages for approval,
so without this the answers wait in `wim held`:

```sh
wim devices trust <device-name> --relayed
```

## 6. Configure the peer

```sh
install -d -o root -g root -m 0755 /etc/wim-agent
install -o root -g root -m 0644 "$KIT/config/agent.json" /etc/wim-agent/agent.json
```

Edit `/etc/wim-agent/agent.json`: put the device ids in `senders.devices`. The example is the
privileged layout:

- `wake.mode` `"runner"`: the peer never holds the code; the runner checks it.
- `runner.command` `/usr/bin/sudo`, `runner.args` `["-n", "/usr/local/sbin/wim-agent-privileged-runner"]`:
  exactly the program the sudoers line allows, with no further arguments.
- `runner.passEnv` `["PATH", "LANG"]`: sudo resets the environment anyway.
- `runner.timeoutSeconds` a little above the runner's own `timeoutSeconds`, so the runner's
  timeout fires first and the sender hears "timed out" rather than a kill.
- `limits`: the task length, the per-sender attempts per hour (wrong codes count), and the jobs
  per UTC day. The ledger keeps the count across restarts.
- `replies.room`: optional, a room such as `#agents` that also gets each answer. A room copy
  carries the answer only, never the task or the code.

The file holds no secret in this layout, so it may be world-readable; it must not be writable by
either agent user.

## 7. Configure the privileged runner

```sh
install -o root -g root -m 0600 "$KIT/config/privileged.json" /etc/wim-agent/privileged.json
```

Edit `/etc/wim-agent/privileged.json`. The runner refuses the file when it is group- or
other-writable or has a key it does not know. The parts to fill:

- `senders` and `recipient`: who may wake a job, by device id with that device's two public keys
  pinned here, and the peer's own session, which the runner needs to open each message. The
  runner checks every message's signature against the pinned keys itself, so even a compromised
  peer cannot pass a message off as one of yours. Do not type these: `wim agent init` writes them
  from the signed roster. Run it as the peer user, then install its output over the example:

  ```sh
  install -d -o wim-agent -g wim-agent -m 0700 /var/lib/wim-agent/init
  runuser -u wim-agent -- env HOME=/var/lib/wim-agent WIM_HOME=/var/lib/wim-agent/wim \
    wim agent init /var/lib/wim-agent/init/agent.json --mode privileged \
      --allow <device id>,<device id> --peer-user wim-agent --as agents
  install -o root -g root -m 0600 /var/lib/wim-agent/init/privileged.json /etc/wim-agent/privileged.json
  ```

  It fills `senders` (each allowed id with its sign and box keys) and `recipient` (`home` the
  peer's `WIM_HOME`, the mesh id, `address` `agents@<device-name>`, and `user` `wim-agent`, who
  must own the key files there). A sender's id must be the one its sign key names, or the file is
  refused. Then edit the rest of the file as below.
- `wakeCode.file`: the wake code, if you want one (recommended). Make it long and random, and
  keep it only here and in your own password manager:

  ```sh
  umask 077; openssl rand -base64 24 | tr -d '\n' > /etc/wim-agent/wake-code
  ```

  A message must then start with the code. Remove the `wakeCode` key to rely on the allow-list
  alone.
- `profiles`: one per account or model setup a message may pick with a `<name>:` prefix, and
  `defaultProfile` for messages with none. Each profile's `auth` is one of:
  - `{"type": "api-key", "keyFile": "/etc/wim-agent/anthropic-key"}`: a key in a root-only file
    (`0600`). Only the runner reads it.
  - `{"type": "wif", ...}`: keyless Workload Identity Federation. The runner mints a short-lived
    identity token from the machine's own cloud identity and exchanges it for a short-lived
    model token itself, so no API key exists anywhere. `identity` is one of
    `{"type": "aws-sts", "region": "<region>"}`, `{"type": "gcp-metadata"}`,
    `{"type": "gcp-impersonate", "serviceAccount": "<email>"}` or `{"type": "file", "path": "<token file>"}`.
    Fill in `organizationId`, `federationRuleId`, `serviceAccountId` and `workspaceId` from your
    Claude Console's workload identity page (ids, not secrets).
- `tools`: `["Read", "Grep", "Glob"]` is read-only and the default. Any other tool also needs
  `"unsafeTools": true` in the same profile, or the file is refused. Adding `Bash`, `Edit`,
  `Write` or a network tool lets anyone who can wake the agent run that tool as the worker user,
  on this host, steered by text they wrote or by any file or page the job reads (prompt
  injection). Keep the worker's directories free of anything it should not see before you do.
- `allowLocal`: `true` only if you install scheduled jobs (step 10).

### The job's credential

The job holds none. For each job the runner signs in itself, keeps the credential in its own
memory, and starts a proxy on `127.0.0.1` with a random key for that job. The job gets only
`ANTHROPIC_BASE_URL` (the proxy) and `ANTHROPIC_API_KEY` (that key). No token file is written
anywhere: nothing on disk is worth reading.

The job can read its own key (it is in its environment), and so can anything a prompt talks it
into. That is acceptable because the key is worth nothing elsewhere: the proxy accepts it only
from this host, only for the two calls the Agent SDK makes, only for the profile's model and
token ceiling, only for as many model requests as the job is allowed (counting tokens, the second
call, is not part of that allowance), and only until the job ends, when the proxy closes. Leaking
it gives an attacker less than the job already had.

### The root launcher

Install the root program the peer calls:

```sh
install -o root -g root -m 0755 "$KIT/wim-agent-privileged-runner" /usr/local/sbin/wim-agent-privileged-runner
```

It refuses any argument and runs `wim agent privileged` by absolute paths with a fixed
environment, keeping only sudo's `SUDO_*` variables, which the runner uses to tell the peer from
a local job. Two lines in it name your install, and both must be right:

- `NODE`: node's absolute path (`readlink -f "$(command -v node)"`), never a name looked up on
  `PATH`;
- `WIM_MJS`: the bundled `wim.mjs` of the global install,
  `$(npm root --global --prefix /usr/local)/worldinmotion/wim.mjs`. Never point it at the
  package's TypeScript sources: Node does not strip types under `node_modules`.

As root the runner refuses to start unless node, the bundle and every directory above each of
them is owned by root and writable by nobody else: a code tree the peer could change would let it
change what root runs. Check both paths before the first start; every line `namei` prints must
show `root root` and no group or other `w`:

```sh
namei -l "$(readlink -f /usr/bin/node)" "$(npm root --global --prefix /usr/local)/worldinmotion/wim.mjs"
```

Keep sudo's `secure_path` set (the default on most distributions; `sudo -V` as root shows it), so
nothing the peer controls is on the `PATH` sudo itself uses. The launcher sets its own `PATH`
anyway.

## 8. Allow the one sudo command

```sh
install -o root -g root -m 0440 "$KIT/sudoers/wim-agent" /etc/sudoers.d/wim-agent
visudo -cf /etc/sudoers.d/wim-agent
sudo -l -U wim-agent
```

`sudo -l` must list exactly one command,
`(root) NOPASSWD: /usr/local/sbin/wim-agent-privileged-runner ""`. The `""` forbids arguments.

## 9. Install the units and start

```sh
install -o root -g root -m 0644 "$KIT/systemd/wim-agent.slice" "$KIT/systemd/wim-agent.service" /etc/systemd/system/
install -o root -g root -m 0644 "$KIT/tmpfiles/wim-agent.conf" /etc/tmpfiles.d/wim-agent.conf
systemd-tmpfiles --create /etc/tmpfiles.d/wim-agent.conf
systemctl daemon-reload
systemctl enable --now wim-agent.service
journalctl -u wim-agent -f
```

Under systemd, the runner puts each job in its own transient scope (`systemd-run --scope`) inside
the peer's slice, and ending the job kills the whole scope, so nothing a job starts can outlive it,
even a process that left the job's process group. `systemd-cgls` shows a running job as
`wim-agent-job-<pid>-<n>.scope`. Without systemd it falls back to the process group.

The unit deliberately leaves out `NoNewPrivileges=yes` and every option that implies it for a
`User=` unit (`LockPersonality=`, `RestrictRealtime=`, `ProtectKernelTunables=`,
`SystemCallFilter=` and the others listed in the unit): each would stop sudo. Adjust the slice's
`MemoryMax=` and `CPUQuota=` to the machine.

## 10. Check it end to end

- `grep NoNewPrivs /proc/$(systemctl show -p MainPID --value wim-agent)/status` prints `0`.
- `wim-agent-imds-block verify wim-agent wim-agent-worker` passes.
- From an allowed device: `wim send agents@<device-name> "<code> what is in the work directory?" --wait 20m`
  gets an answer marked as relayed, within the timeout (`agents` is the unit's `--as` name).
- From an allowed device with a wrong code: "not accepted" (or nothing with `replies.refused`
  `"silent"`), and it counts against that device's hourly attempts.
- From a device not on the list: nothing at all, and the journal says only that a sender was
  refused. Log lines never contain the message text or the code.

## Scheduled jobs (optional)

A scheduled job collects inputs as root, has the worker analyse them through the same privileged
runner (same user, tools, limits, lock and daily cap), and posts the answer as root. The model
never sees the credentials `collect` and `post` use. `deploy/examples/jobs/repo-digest/` is a
complete example: a daily review of a repository's commits.

Before starting the scheduled service, set `"allowLocal": true` in
`/etc/wim-agent/privileged.json` and include `/var/lib/wim-agent-in` (step 2 made it) in
`worker.additionalDirectories`. The file generated by `wim agent init --mode privileged` does not
include that directory. Preserve any other directories already listed.

The wrapper sends from the `local` sender, which the runner accepts only from root outside sudo.
Start a job with `systemctl start`, never from a shell, even a root one: the runner accepts `local`
only when sudo set no `SUDO_UID` and every process above it runs as root, which a root shell reached
through `sudo` or `su` does not meet.

```sh
install -o root -g root -m 0755 "$KIT/wim-agent-job" /usr/local/sbin/wim-agent-job
install -o root -g root -m 0644 "$KIT/systemd/wim-agent-job@.service" "$KIT/systemd/wim-agent-job@.timer" /etc/systemd/system/
install -d -o root -g root -m 0755 /etc/wim-agent/jobs
cp -r "$KIT/examples/jobs/repo-digest" /etc/wim-agent/jobs/
chown -R root:root /etc/wim-agent/jobs; chmod -R go-w /etc/wim-agent/jobs
echo /srv/clones/project > /etc/wim-agent/jobs/repo-digest/repo   # a clone root keeps
systemctl daemon-reload
systemctl start wim-agent-job@repo-digest.service                  # one run now
systemctl enable --now wim-agent-job@repo-digest.timer
```

Each job is a directory, `/etc/wim-agent/jobs/<job>/`, with `job.conf` (`enabled=yes|no`, the
per-job kill switch, and `profile=`, one of `profiles` in `privileged.json`), `prompt.md`, and optional executable `collect`
and `post`.
`collect` exiting 3 means "nothing new", and no model call is made. The wrapper refuses any of
those files when it is not owned by root or is group- or other-writable. A busy runner (the lock,
the memory floor or the daily cap) exits 75, which the unit counts as success; the next tick
retries. Give a job its own schedule with `systemctl edit wim-agent-job@<job>.timer`
(`[Timer]`, `OnCalendar=` to clear the default, then your own `OnCalendar=`). systemd ends a job after
an hour (`TimeoutStartSec` in the service), which covers the limits of the kit's `privileged.json`; if
you raise `timeoutSeconds` or `lock.waitSeconds` there, raise it by as much.

The wrapper never holds the job lock itself: the runner takes it, so a message and a scheduled
job queue behind each other.

## Variant: no privileged runner

On a machine of your own with no cloud identity, the peer can run the package's built-in runner
directly, as one user with an API key:

- skip the worker user, the privileged runner, `privileged.json` and the sudoers file;
- in `agent.json`: `"runner": {"command": "/usr/local/bin/wim", "args": ["agent", "runner", "--config", "/etc/wim-agent/runner.json"]}`
  (the built-in runner; its `runner.json` is in the package README),
  `"wake": {"mode": "local", "codeFile": "/etc/wim-agent/wake-code"}` with the code file owned by
  `wim-agent` and `0400`, and `profiles` if you want a prefix;
- put the key in a file only `wim-agent` can read (`0400`), and name it as `keyFile` in
  `runner.json`;
- make the one directory a job may read, `install -d -o wim-agent -g wim-agent -m 0700
  /var/lib/wim-agent/work`, and name it as `cwd` in `runner.json`:
  `{"cwd": "/var/lib/wim-agent/work", "keyFile": "/etc/wim-agent/anthropic-key"}`. Without `cwd` the
  runner refuses every job, and it refuses one that holds the key, `/var/lib/wim-agent` or
  `/var/lib/wim-agent/wim`;
- in the unit, with `systemctl edit wim-agent.service`, turn on the sandboxing that sudo ruled out:

  ```ini
  [Service]
  NoNewPrivileges=yes
  ProtectSystem=strict
  ReadWritePaths=/var/lib/wim-agent
  LockPersonality=yes
  RestrictRealtime=yes
  ProtectKernelTunables=yes
  ProtectKernelModules=yes
  ```

Here the peer does hold the key and the code, so a compromise of the peer process is a
compromise of both. Keep the metadata block (step 3) for `wim-agent` all the same.

## Stopping it

- One sender: untrust its device on the peer, or take its id out of `senders.devices` in
  `agent.json` and out of `senders` in `privileged.json`.
- Everyone: `systemctl stop wim-agent.service`. Scheduled jobs: `enabled=no` in a job's
  `job.conf`, or `systemctl disable --now wim-agent-job@<job>.timer`.
- Spend: the daily cap in both configs, and the spend limit on the model workspace the profiles
  use, which holds whatever happens on this host. With workload identity, archiving the
  federation rule in the Console stops new tokens; issued ones expire within minutes.

## Upgrading

```sh
OLD="$(mktemp -d)"; cp -a "$KIT/." "$OLD/"
npm install --global --prefix /usr/local worldinmotion@<version>
diff -ru "$OLD" "$KIT"
```

Read the release notes and that diff, re-install the kit files that changed, then
`systemctl daemon-reload && systemctl restart wim-agent.service`.

**From 2.3.0 or older, with scheduled jobs:** their inputs move out of
`/var/lib/wim-agent-worker/in`. Make the new directory (the `wim-agent-in`
line of step 2), name it in `worker.additionalDirectories` in `/etc/wim-agent/privileged.json`
instead of the old one, re-install `wim-agent-job`, and remove the old directory. The new
`wim-agent-job` refuses to run on the old one, and `wim agent doctor` points it out.
