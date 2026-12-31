# Packaging

How a release reaches each install channel. Every channel carries the same client build: the
`wim.mjs` that `release.yml` builds from the tag, compares with the committed bundle in a separate
job (`verify-client`), and attests. A job that downloads the client checks the digest `verify-client`
accepted. The two extension marketplaces' jobs check the digest of the whole `.vsix` instead, from
`verify-vsix`, which also compares the client inside it with the committed bundle.
For users, [docs/install.md](../docs/install.md) shows how to install from each one.

| Channel | What users run | Built from | Published by |
|---|---|---|---|
| GitHub Release | `wim.mjs` + `SHA256SUMS` + `wim.mjs.sigstore.json` (the attestation bundle) | `release.yml` `client`, `verify-client` | `release.yml` `draft`, `publish` |
| npm | `npx worldinmotion`, `npm install --global worldinmotion` | `packaging/npm` + `wim.mjs` | `release.yml` `npm` (gated) |
| Homebrew | `brew install distronode-corporation/tap/worldinmotion` | the npm tarball | the tap's `bump-worldinmotion.yml`, in [homebrew-tap](https://github.com/distronode-corporation/homebrew-tap) |
| VS Code Marketplace | the extension `distronode.worldinmotion` | `packages/vscode` | `release.yml` `marketplace` (gated) |
| Open VSX | the same extension, for Cursor, VSCodium and others | `packages/vscode` | `release.yml` `openvsx` (gated) |
| CI notice, GitHub | the action `packaging/github-action`, used from this repository at a release tag's commit | `packaging/github-action` + the committed `packages/client/dist/wim.mjs` | nothing: the tag itself (see CI senders below) |
| CI notice, GitLab | the template `packaging/gitlab-component/templates/notify.yml`, by `include:remote` at a release tag's commit | `packaging/gitlab-component` | no publish of its own; its jobs install the `worldinmotion` npm release of the same version (the npm row) |
| Claude Code plugin | `/plugin marketplace add distronode-corporation/worldinmotion`, then `/plugin install worldinmotion@worldinmotion`; the plugin runs the npm package at the release version (`npx -y worldinmotion@X.Y.Z mcp --kind claude-code`) | `plugins/claude-code` | the plugin pin pull request after each tag (CONTRIBUTING.md, Releasing) |

## npm: `packaging/npm`

The package `worldinmotion` is `wim.mjs` and its licence files, with one bin, `wim`, and no
dependencies. With a single bin, `npx worldinmotion <command>` runs it, and a global install
puts `wim` on the `PATH`. `npx worldinmotion setup` is `wim setup`: run from npx's cache, it
installs this same version globally (`npm install --global worldinmotion@<version>`, after a typed
`y`) and runs `wim setup` again from `<prefix>/lib/node_modules/worldinmotion/wim.mjs`
(`<prefix>\node_modules\worldinmotion\wim.mjs` on Windows), the path agent configs then name.

It is not a workspace package, for two reasons:

- The name `worldinmotion` is already the VS Code extension's workspace name, which is also its
  Marketplace identity (`distronode.worldinmotion`), so it cannot change. npm workspaces need
  unique names. The extension stays `"private": true`, which keeps it off npm.
- The workspace packages (`@worldinmotion/client` and the rest) export their TypeScript sources.
  Node strips types only outside `node_modules` (inside it, it fails with
  `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`), so they would not run from npm as they are.
  The bundle has no such problem, and needs none of their runtime dependencies.

So every workspace package is `"private": true` (test/npm-package.test.ts holds them to it), and
npm will not publish one (`npm publish --workspaces` skips it as private): their `bin` entries (`wim-relay`,
`wim-agent-runner`, `wim-agent-privileged-runner`) point at TypeScript sources and would not start
from a registry install. The `@worldinmotion` scope is reserved on npm for library packages,
which would first need a build that emits JavaScript.

To see what the npm job would publish, from the repository root:

```sh
npm run bundle -w @worldinmotion/client
cp packages/client/dist/wim.mjs LICENSE NOTICE packaging/npm/
(cd packaging/npm && npm pack --dry-run)
```

`packaging/npm/package.json` carries the release version like every other manifest;
`.github/scripts/check-versions.mjs` checks it against the tag.

## Homebrew: the tap

The formula lives in [distronode-corporation/homebrew-tap](https://github.com/distronode-corporation/homebrew-tap)
as `Formula/worldinmotion.rb`, not here. It installs the npm tarball with Homebrew's
`std_npm_args` and depends on Homebrew's `node`. It uses the tarball rather than the release's
bare `wim.mjs` because the tarball also carries `agent-kit/`, and because every release before 1.0
was a GitHub pre-release, which `brew audit --online` refuses as a formula URL. The tarball's
`wim.mjs` is the release's file, byte for byte. Its `test do` runs `wim --version`, writes the
deployment kit, and runs `wim test`.

Nothing in `release.yml` touches the tap, and it holds no credential for it: the tap updates
itself. Its `bump-worldinmotion.yml` runs daily and follows npm's `latest` `worldinmotion`.
Before it changes the formula's `url` and `sha256` it checks:

- that the GitHub Release `v<version>` is published;
- that the tarball's SHA-512 equals the registry's `dist.integrity`;
- that the tarball's npm provenance attestation verifies (`gh attestation verify --bundle`
  against this repository's `release.yml` at that tag, on a GitHub-hosted runner);
- that the tarball's `wim.mjs` matches the release's `SHA256SUMS` and asset digest;
- that the release's build provenance attestation verifies.

It refuses a version older than the formula's. It pushes a `bump/worldinmotion-<version>` branch
for a person to open as a pull request, and the tap's CI installs and tests the formula on Linux
and macOS. A release reaches Homebrew when that pull request is merged, after the bump's next
daily run (or a run by hand) once the release is on npm.

## CI senders: `packaging/github-action` and `packaging/gitlab-component`

The two ways a CI job sends a notice (SPEC section 18). Both are used straight from this
repository, pinned to the commit a release tag points to, so a release needs no publish step of
their own (the GitLab template's jobs install the npm release, above): the GitHub Action by `uses: distronode-corporation/worldinmotion/packaging/github-action@<sha>`,
and the GitLab template by `include:remote` of its raw file at that commit, with `integrity`.
[docs/ci.md](../docs/ci.md) and each folder's README show the job. `.github/workflows/ci-notice-staging.yml`
runs the action from this repository by hand against a relay.

- **The action** is a JavaScript action on GitHub's Node.js 24. `main.mjs` (through `notify.mjs`)
  runs `wim ci notify` from the committed client bundle `packages/client/dist/wim.mjs`, which CI
  checks against a fresh build, so the pinned commit is the code that runs and nothing is
  downloaded.
- **The template** runs `npm exec` of `worldinmotion` at the exact version in its `wim_package`
  default, which `check-versions.mjs` holds to the release version.

`release.yml` still holds the `notify-github` and `notify-gitlab` jobs, built by
`.github/scripts/notify-trees.mjs` and checked by `test/notify-trees.test.ts`, which would copy
each folder into a repository of its own. They are off (their repository variables are not set),
and no such repository exists.

`test/ci-integrations.test.ts` holds both to the contract of `wim ci notify`.

## Extension registries

`release.yml`'s header says what each gated job needs before its repository variable is
turned on. The publishing CLIs are pinned by `.github/publish/package-lock.json`, apart from
the workspaces.
