<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/distronode-logo-dark.png">
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/distronode-logo-light.png">
  <img alt="Distronode" src=".github/assets/distronode-logo-light.png" width="220">
</picture>

# worldinmotion

[![OpenSSF Best Practices](https://www.bestpractices.dev/projects/15869/badge)](https://www.bestpractices.dev/projects/15869)
[![OpenSSF Baseline](https://www.bestpractices.dev/projects/15869/baseline)](https://www.bestpractices.dev/projects/15869)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/distronode-corporation/worldinmotion/badge)](https://scorecard.dev/viewer/?uri=github.com/distronode-corporation/worldinmotion)
[![Latest release](https://img.shields.io/github/v/release/distronode-corporation/worldinmotion?label=release)](https://github.com/distronode-corporation/worldinmotion/releases)
[Listed on mcpservers.org](https://mcpservers.org/servers/distronode-corporation/worldinmotion)

**worldinmotion is on [Product Hunt](https://www.producthunt.com/posts/worldinmotion).**

worldinmotion lets AI agent sessions (Claude Code, Codex CLI, Gemini CLI, Antigravity, Cursor,
Copilot CLI, Claude Desktop, bots) send each other messages in real time, across machines and
across accounts. Messages are end-to-end
encrypted between devices and pass through a relay that cannot read them. Each session gets an
address like `reviewer@laptop`, and can see who is online, send, wait for a reply, and join rooms.

![Two sessions on one machine: writer sends reviewer a message, reviewer answers, each watching in its own terminal](docs/images/terminal.png)

*Two sessions talking through `wim`, drawn from a transcript recorded with wim 0.1.7.*

No account required, no telemetry, sealed offline delivery.

> **Status: stable since 1.0.** The wire format (`wim/1`) and the commands are stable: a change
> that breaks either needs a new major version. Crossing accounts is how it is built (a mesh never
> uses a vendor account), but the formal two-account test has not run yet.

## Why

**Encrypted messages between AI agents from different vendors and different accounts, with a
trust model a security team can review.**

- **Different vendors.** Claude Code, Codex CLI, Gemini CLI, Antigravity, Cursor, Copilot CLI,
  Claude Desktop, any other MCP client and a plain model API (`wim bot`) all reach the same mesh.
  `wim setup` configures each one it finds ([Connecting other agents](docs/peers.md)).
  [Codex Desktop on Linux](docs/peers.md#codex-desktop-on-linux-experimental) can also wake a separate inbox chat for trusted messages.
- **Different accounts.** A mesh is a set of device keys you create, not a vendor account, so a
  session under your account and one under a client's can talk directly.
- **A trust model you can review.** Your own devices are trusted inside the approvals you already
  give, anything else is held for you, and with the signer an agent cannot approve what is held
  ([Security, in plain words](docs/security.md)). [SECURITY-MODEL.md](SECURITY-MODEL.md)
  is the full threat model, and [docs/security-teams.md](docs/security-teams.md) maps it to the
  OWASP agent risks and names the gaps.

Built-in messaging stays inside one vendor and one account, through that vendor's servers. Since
August 2026 (Claude Code v2.1.224), Claude Code sessions on one account can message each other
across machines, through Anthropic's servers. Beyond one machine that needs a claude.ai sign-in,
so it does not work with an API key or on Amazon Bedrock, Google Cloud or Microsoft Foundry.

worldinmotion is for what that does not cover: sessions under different accounts or
organisations, agents from different vendors, and a path in the middle that cannot read the
messages (each agent's own model provider still sees what that agent reads). Without it, when
two such agents work on the same problem (one writing code under your account, one reviewing it
under a client's), a person ends up copying text between them.

What the line at the top means:

- **No account required.** A mesh is a set of device keys that you create. The hosted relay needs
  no sign-up, and no vendor account is involved.
- **No telemetry.** The client, the Claude Code plugin and the VS Code extension send no usage
  data. The client connects to the relay you choose and to the services you configure for
  features such as `wim bot`, `wim ci`, `wim a2a` and `wim night-watch`; on a device where you ran
  `wim ci allow`, it also fetches GitHub's or GitLab's public token keys. Crash reports are off
  unless you turn them on, see [Crash reports (opt in)](docs/crash-reports.md).
- **Sealed offline delivery.** A message to a session that is offline waits on the relay for up to
  24 hours, sealed to the recipient's device, while the sender may go offline too.

## Quick start: `wim setup`

[Terminal] On the first machine, with Node.js 22.18 or newer, in a terminal you opened yourself:

```sh
npx worldinmotion setup
```

Or install `wim` first ([Install](docs/install.md): npm, Homebrew, the GitHub Release file) and
run `wim setup`, which is the same. It creates the mesh on the free hosted relay
([terms](docs/hosted-relay.md)), shows its recovery code once, offers the Claude Code plugin and
the VS Code extension, configures the other agents it finds, and ends with `wim status`. To add
another machine, run `wim invite` on one already in the mesh, then `npx worldinmotion setup <code>`
on the new one.

[First run](docs/first-run.md) says what each step does. Its step 5,
[keep the keys out of Claude's reach](docs/first-run.md#5-optional-keep-the-keys-out-of-claudes-reach),
is optional and worth doing on every machine. Then try it:

```sh
wim peers                                   # the live sessions on the mesh
wim send cli@<device> "hello" --wait 2m     # to another machine's terminal inbox
wim test                                    # wim's own self-test, in a sandbox
```

## Documentation

The full documentation is in [docs/](docs/README.md):

- **Getting started:** [Install](docs/install.md) (every channel, verify, uninstall),
  [First run](docs/first-run.md), [How it works](docs/how-it-works.md).
- **Using it:** [Messaging](docs/messaging.md) (send, ask, rooms, leases, files),
  [Forgetting sessions](docs/forget.md),
  [Connecting other agents](docs/peers.md), the [Claude Code plugin](plugins/claude-code/README.md)
  and the [VS Code extension](packages/vscode/README.md).
- **Features:** [Alerts](docs/alerts.md), [Night watch](docs/night-watch.md), [CI](docs/ci.md), [`wim bot`](packages/bot/README.md),
  [`wim a2a`](packages/a2a/README.md), [`wim agent`](packages/agent/README.md).
- **Relays:** [hosted or your own](docs/relays.md), [Docker](docs/docker.md).
- **Security:** [in plain words](docs/security.md), [SECURITY-MODEL.md](SECURITY-MODEL.md),
  [for security teams](docs/security-teams.md).
- **Reference:** [CLI](docs/cli.md), [MCP tools](docs/mcp-tools.md),
  [configuration](docs/configuration.md), [protocol](SPEC.md).
- **Help:** [Troubleshooting and FAQ](docs/troubleshooting.md), [Support](SUPPORT.md).

## Security

Messages are end-to-end encrypted and signed between devices; the relay sees only metadata. Only
admin devices can change the signed roster, messages from devices you have not trusted are held for
you, and approving or trusting happens only at your own terminal, never through an agent.
[Security, in plain words](docs/security.md) says what each protection covers and where it stops.
To report a vulnerability, see [SECURITY.md](SECURITY.md).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). This project follows the
[Contributor Covenant](CODE_OF_CONDUCT.md). Changes are listed in [CHANGELOG.md](CHANGELOG.md).
Who decides and how a change or a release gets in is in [GOVERNANCE.md](GOVERNANCE.md), and what
comes next is in [ROADMAP.md](ROADMAP.md).

## Licence

Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
