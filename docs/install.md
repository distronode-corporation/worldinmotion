# Install

The client is one command, `wim`, which is also the MCP server every agent runs. It needs
Node.js 22.18 or newer, on Linux, macOS or Windows. Every channel below carries the same build: the
`wim.mjs` that the release workflow builds from the tag and signs.

After installing, go on with the [quick start](../README.md#quick-start-wim-setup) or the
[first run](first-run.md).

## Channels

| channel | what you run | published |
|---|---|---|
| [npm](#npm) | `npx worldinmotion setup`, `npm install --global worldinmotion` | yes, with provenance |
| [Homebrew](#homebrew) | `brew install distronode-corporation/tap/worldinmotion` | the tap follows npm after a reviewed bump, so it can lag a release |
| [GitHub Release](#the-github-release-file-without-npm) | `wim.mjs`, `SHA256SUMS`, `wim.mjs.sigstore.json` | yes, attested |
| [Claude Code plugin](#claude-code-plugin) | `/plugin install worldinmotion@worldinmotion` | yes, pinned to the release tag |
| [VS Code extension](#vs-code-extension) | `distronode.worldinmotion` on the Visual Studio Marketplace and Open VSX | yes |
| [MCP Registry](#mcp-registry) | `io.github.distronode-corporation/worldinmotion`, which runs `npx worldinmotion mcp` | yes |
| [Relay container image](#relay-container-image) | `ghcr.io/distronode-corporation/worldinmotion-relay:<version>` | yes, linux/amd64, attested |
| [GitHub Action and GitLab CI/CD template](#ci-senders-github-action-and-gitlab-template) | this repository, pinned to a release tag's commit | not published to a registry: used from this repository; the GitLab form needs GitLab 17.9 or newer |

[packaging/README.md](../packaging/README.md) says how a release reaches each channel.

## npm

```sh
npx worldinmotion setup              # the guided first run
npm install --global worldinmotion   # or install `wim` yourself, then run `wim setup`
wim --version
```

Run through `npx`, `wim setup` first offers to install this same version with
`npm install --global worldinmotion@<version>` (after a typed `y`), because npx's cache is pruned
and agent configs need a path that stays. When npm's global prefix is not writable it offers
`~/.npm-global` instead; it never uses `sudo`.

If the shell says `wim: command not found` after a global install, npm's global bin directory is
not on your `PATH`. Fix it for this shell, and add the same line to `~/.bashrc` or `~/.zshrc`:

```sh
export PATH="$(npm prefix -g)/bin:$PATH"
```

To pin a version, name it: `npm install --global worldinmotion@<version>`.

## Homebrew

On macOS or Linux, with [Homebrew](https://brew.sh), which also installs Homebrew's Node.js:

```sh
brew install distronode-corporation/tap/worldinmotion
wim --version
```

The tap installs the npm package and takes a new version only after checking its npm provenance
and GitHub attestation, through a pull request a person merges, so it can be a release behind npm
for a while. After `brew upgrade` (of `worldinmotion` or of `node`), run `wim setup` again: it
offers the new paths to each agent config as an update.

## The GitHub Release file, without npm

Download `wim.mjs` and `SHA256SUMS` from the latest
[GitHub Release](https://github.com/distronode-corporation/worldinmotion/releases), check the file
and install it:

On macOS and Linux:

```sh
sha256sum -c SHA256SUMS          # macOS: shasum -a 256 -c SHA256SUMS
mkdir -p ~/.local/bin
install -m 755 wim.mjs ~/.local/bin/wim
```

`~/.local/bin` must be on your `PATH` (`echo "$PATH"`); if it is not, add
`export PATH="$HOME/.local/bin:$PATH"` to your shell's start-up file and open a new terminal.

On Windows, in PowerShell, compare `(Get-FileHash wim.mjs -Algorithm SHA256).Hash` with the
`wim.mjs` line in `SHA256SUMS` (the case of the letters aside), keep the file in a folder of your
choice and run it as `node <folder>\wim.mjs`.

Or run `node wim.mjs` wherever these docs say `wim`. [Verify a download](#verify-a-download)
checks its signature too.

## Claude Code plugin

[Claude chat] At the Claude Code prompt:

```
/plugin marketplace add distronode-corporation/worldinmotion
/plugin install worldinmotion@worldinmotion
```

Or from a terminal: `claude plugin marketplace add distronode-corporation/worldinmotion`, then
`claude plugin install worldinmotion@worldinmotion` (`wim setup` offers to run these two for you).
A Claude Code session that was already open does not get the plugin: start new ones. The plugin
needs Claude Code 2.1.321 or later and Node.js 22.18 or newer with `npx` on the `PATH`: its MCP
server runs the npm package at exactly the release version. Its
[README](../plugins/claude-code/README.md) covers the `/wim` pane, the status line and what the
plugin does on your machine.

## VS Code extension

[VS Code] It is `distronode.worldinmotion` on the Visual Studio Marketplace and on Open VSX (for
Cursor, VSCodium and other editors). Search for **worldinmotion** in the Extensions view, or run:

```sh
code --install-extension distronode.worldinmotion
```

It carries its own client, so it needs neither npm nor a terminal. Releases before 1.0 were
published as pre-releases: if you installed one, choose **Switch to Release Version** on the
extension's page in VS Code to follow releases. Its [README](../packages/vscode/README.md) says what it
shows.

## MCP Registry

The official MCP Registry lists the client as `io.github.distronode-corporation/worldinmotion`. A
client that installs from the registry runs `npx worldinmotion@<version> mcp` over stdio, with the
optional variables `WIM_NAME` and `WIM_HOME` ([Configuration](configuration.md)). Set the device
up first (`wim setup` in a terminal), as [Connecting other agents](peers.md) describes.

## Relay container image

Only for running your own relay; the hosted relay needs nothing installed. Each release pushes the
Node relay as `ghcr.io/distronode-corporation/worldinmotion-relay` with the tags `<major>.<minor>.<patch>`
and `<major>.<minor>` (never `latest`), for linux/amd64. [Docker](docker.md) runs it.

## CI senders: GitHub Action and GitLab template

A CI job sends a notice to a session through a step that runs `wim ci notify`, used straight from
this repository and pinned to the commit a release tag points to: the GitHub Action
([packaging/github-action](../packaging/github-action/README.md)) and the GitLab CI/CD template
([packaging/gitlab-component](../packaging/gitlab-component/README.md)). The GitHub Action
downloads nothing at run time; the GitLab jobs install the `worldinmotion` npm release of the same
version, and their `include:remote` with `integrity` needs GitLab 17.9 or newer. [CI](ci.md)
covers the rest.

## Upgrade

- **npm:** `npm install --global worldinmotion@<version>`, then `wim setup` if the path to
  `wim.mjs` or to node changed (it offers the new paths to each agent config).
- **Homebrew:** `brew upgrade worldinmotion`, then `wim setup`.
- **Claude Code plugin:** `claude plugin marketplace update worldinmotion`, then
  `claude plugin update worldinmotion@worldinmotion`, then start new sessions.
- **VS Code:** the extension updates itself unless you turned that off.

Restart long-running processes (`wim watch`, `wim alerts serve`, `wim agent serve`, `wim bot`,
`wim ci`, `wim a2a`, a running signer) so they run the new version.

## Verify a download

Every release is built from its tag by [release.yml](../.github/workflows/release.yml), which signs
the npm package, `wim.mjs` and the relay image with Sigstore. No long-lived key of Distronode's
signs them: each signature is made with a short-lived certificate issued to that workflow in this
repository, and that identity is what the commands below check.

- **npm** (`npm install`, `npx worldinmotion`, and the Claude Code plugin, which runs the npm
  package): in a project that installs `worldinmotion`, `npm audit signatures` reports a verified
  registry signature and a verified attestation for it. The attestation is the package's npm
  provenance, which names the commit and the workflow run that built it; the registry's public
  keys are at <https://registry.npmjs.org/-/npm/v1/keys>.
- **GitHub Release** (`wim.mjs`), with the [GitHub CLI](https://cli.github.com):

  ```sh
  sha256sum -c SHA256SUMS
  gh attestation verify wim.mjs --repo distronode-corporation/worldinmotion \
    --signer-workflow distronode-corporation/worldinmotion/.github/workflows/release.yml \
    --source-ref refs/tags/v<version>
  ```

  The second command fails for any file but the one `release.yml` built at that release's tag.
  The release also carries that attestation's Sigstore bundle, `wim.mjs.sigstore.json`; add
  `--bundle wim.mjs.sigstore.json` to verify against it instead of fetching the attestation
  from GitHub.
- **Relay image:**

  ```sh
  gh attestation verify oci://ghcr.io/distronode-corporation/worldinmotion-relay:<version> \
    --repo distronode-corporation/worldinmotion \
    --signer-workflow distronode-corporation/worldinmotion/.github/workflows/release.yml \
    --source-ref refs/tags/v<version>
  ```

- **Homebrew:** `brew` refuses a download whose SHA-256 differs from the formula's, and the tap
  takes that SHA-256 only from a release whose npm provenance and GitHub attestation it has
  verified first ([packaging/README.md](../packaging/README.md)).

## Uninstall

[Terminal] On each machine:

1. Run `wim doctor` and note the state directory it names, and any other device directories it
   lists under it. That directory holds this device's keys, and each other device directory (a
   Claude Code profile has its own) is a separate device to take out in step 2.
2. Take the device out of its mesh. If the mesh is only yours, `wim mesh delete` on an admin device
   deletes all of it at the relay ([first run, step 12](first-run.md#12-deleting-a-mesh)). For a mesh that stays, run
   `wim devices revoke <name> --mesh <mesh>` on an admin device for every device this machine
   holds, in every mesh it is in (`wim status` on each device lists its meshes); revocation is
   permanent. Only then delete the directories.
3. If you used the signer, `wim signer autostart disable` removes its login item and any passphrase
   it kept in the keyring, and `wim signer stop` stops a signer that is running.
4. Remove the agent integrations:
   - Claude Code: `claude plugin uninstall worldinmotion@worldinmotion`, then
     `claude plugin marketplace remove worldinmotion`.
   - VS Code: `code --uninstall-extension distronode.worldinmotion`.
   - Codex CLI, Gemini CLI, Antigravity CLI, Cursor, Copilot CLI and Claude Desktop: delete the
     `worldinmotion` MCP server entry, and any `wim hook` entries, from each config file `wim
     setup` changed. It kept each original beside the file as `<file>.wim-backup-<time>`, so
     putting that copy back also works if nothing else changed the file since.
5. Remove the command: `npm uninstall --global worldinmotion`, or `brew uninstall worldinmotion`,
   or delete the `wim` you installed from a GitHub Release (`~/.local/bin/wim` if you followed
   [the GitHub Release](#the-github-release-file-without-npm)). A copy that `npx` ran stays in npm's cache until npm
   prunes it.
6. Delete the state directory that `wim doctor` named: by default `~/.config/worldinmotion`
   (`$XDG_CONFIG_HOME/worldinmotion` when that is set), or `%APPDATA%\worldinmotion` on Windows,
   or wherever `WIM_HOME` pointed. Deleting the default one also deletes each Claude profile's
   device under its `profiles/`.
