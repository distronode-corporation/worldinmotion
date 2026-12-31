# Contributing to worldinmotion

Thanks for helping. This file says how the repository is laid out, how to run what CI
runs, and the few rules that are not negotiable because the project is a security
boundary between agents.

New here? Issues labelled [good first issue](https://github.com/distronode-corporation/worldinmotion/issues?q=is%3Aissue%20is%3Aopen%20label%3A%22good%20first%20issue%22) are small, well scoped and need no access beyond this repository.
Issues labelled [help wanted](https://github.com/distronode-corporation/worldinmotion/issues?q=is%3Aissue%20is%3Aopen%20label%3A%22help%20wanted%22)
are bigger but well defined. Comment on an issue before you start, so two people do not do the
same work; a maintainer will assign it to you.

## What to expect

A maintainer gives a first reply to a new issue or pull request within 5 calendar days, and
reviews a pull request again within 5 calendar days of each push that answers the review. Our
target for both is 2 business days. If you have heard nothing after 5 days, a comment on the
thread is welcome. Security reports follow the separate times in [SECURITY.md](SECURITY.md).


## Layout

```
SPEC.md                    The wire protocol (`wim/1`): the contract between clients and
                           relays. Code follows the spec, not the other way round.
SECURITY-MODEL.md          What the system protects against, and what it does not.
docs/design.md             The pieces on one machine: state on disk, MCP tools, the plugin
                           contract. Change it before the code that follows it.
packages/protocol/         Canonical encoding, crypto, roster chain and frame schemas.
                           Everything else depends on it.
packages/relay-core/       The per-mesh relay state machine, behind a storage interface.
packages/relay-node/       The self-hosted relay (node:http, ws, node:sqlite) and its Dockerfile.
packages/relay-cloudflare/ The relay as a Cloudflare Worker, one Durable Object per mesh.
packages/client/           `wim`: the CLI, the client library and the MCP server. Its
                           `dist/wim.mjs` is the client bundle, committed, because the GitHub
                           Action runs it from this repository at a tag.
packages/bot/              `wim bot`: a model API as a mesh peer.
packages/agent/            `wim agent`: a peer that sleeps until a message arrives, then runs one agent job.
packages/ci/               `wim ci`: GitLab and GitHub pipeline and deployment watcher.
packages/alerts/           `wim alerts`: the Alertmanager, Grafana and Sentry webhook receiver.
packages/nightwatch/       `wim night-watch`: alert rules, wake calls and texts, the agent-confirm path.
packages/a2a/              `wim a2a`: the Agent2Agent gateway.
packages/vscode/           The VS Code extension.
plugins/claude-code/       The Claude Code plugin, installed from the repo at the release tag
                           that `.claude-plugin/marketplace.json` pins. It carries no client:
                           its MCP server and `/wim test` run `npx -y worldinmotion@<version>`,
                           pinned to the release version.
packaging/                 The npm package `worldinmotion` (the bundled `wim`) and the CI
                           senders. packaging/README.md lists every install channel,
                           Homebrew's formula (in homebrew-tap) among them.
test/                      Repository-wide tests.
```

It is an npm workspaces monorepo written in TypeScript, tested with vitest.

## Setup

You need Node.js 22.18 or newer (`.nvmrc` names 24, which is what CI uses) and npm.

```
npm ci          # install exactly what package-lock.json says
npx tsc -b      # type-check every project in the build graph
npm test        # the vitest suite
```

`npx vitest run <file>` runs one test file. Tests need no network and no relay: anything
that talks to a socket is tested against an in-process fake or an in-process relay.

## Running each package's tests

The root vitest config runs every package except `relay-cloudflare`, so `npx vitest run
--coverage` covers them all. To run one package, filter by path and limit coverage to that
package's sources (the thresholds are per file, so an unfiltered coverage report fails on every
package you did not run):

```
npx vitest run packages/client --coverage --coverage.include='packages/client/src/**/*.ts'
```

The same works for `protocol`, `relay-core`, `relay-node`, `bot`, `agent` (on Linux, not as root: some of
its tests run only there), `ci`, `alerts`, `nightwatch`, `a2a` and `vscode`. The others have their own
commands:

| what | command |
|---|---|
| `packages/relay-cloudflare` (inside workerd) | `npm run test:coverage --workspace=@worldinmotion/relay-cloudflare` |
| `packages/vscode`, smoke test in a real VS Code | `npm run bundle --workspace=@worldinmotion/client`, `npm run bundle --workspace=worldinmotion`, then `xvfb-run -a node packages/vscode/test-electron/run.mjs` (drop `xvfb-run -a` on a desktop) |
| `plugins/claude-code` | `claude plugin test plugins/claude-code` (needs the Claude Code CLI, no login) |

## The whole local gate

This is every job in `.github/workflows/ci.yml`. All of it must be green on a pull request, and
`release.yml` runs the same workflow again on a tagged commit.

```
npm ci
npx tsc -b                                                         # test projects included
npx vitest run --coverage                                          # every package but relay-cloudflare
npm run test:coverage --workspace=@worldinmotion/relay-cloudflare  # the Workers relay, in workerd
npm run bundle --workspace=@worldinmotion/client                   # packages/client/dist/wim.mjs
npm run bundle --workspace=worldinmotion                           # the VS Code extension
git diff --exit-code --stat packages/client/dist/wim.mjs           # the committed bundle equals the build
xvfb-run -a node packages/vscode/test-electron/run.mjs             # the extension's smoke test
(cd packages/vscode && npx vsce package --no-dependencies)  # the .vsix packages
claude plugin test plugins/claude-code                             # the plugin's own tests
claude plugin validate --strict plugins/claude-code                # the manifest, and the directory checks
docker build --file packages/relay-node/Dockerfile --tag wim-relay:ci .
node .github/scripts/check-versions.mjs                            # every version string agrees, and the plugin pin
node .github/scripts/commit-authors.mjs "origin/${BASE:-main}" HEAD # no personal organization address on a commit
./mcp-publisher validate server.json                               # the MCP Registry entry (below)
```

`check-versions.mjs` reads the release tags with git, so run it in a clone with the tags
(`git fetch --tags`), not a shallow one. `commit-authors.mjs` reads the commits the pull request
brings, as CI does, so for a pull request into a branch other than `main` (a release branch), set
`BASE` to that branch first (`BASE=$(gh pr view --json baseRefName -q .baseRefName)`); unset, it
is `main`. `origin` must be this repository, fetched.

`mcp-publisher` is not an npm dependency. Download the release that `ci.yml`'s `server-json` job
pins, checked against the same SHA-256 (`MCP_PUBLISHER_VERSION` and `MCP_PUBLISHER_SHA256` there;
this is the Linux x64 build, and the release page has the others). Both files are in `.gitignore`:

```
curl -fsSL -o mcp-publisher.tar.gz \
  https://github.com/modelcontextprotocol/registry/releases/download/v1.8.7/mcp-publisher_linux_amd64.tar.gz
echo "00b21004149a4ce66f0782508ae4a2bce67d1bea395a8da0bd8028159fb59579  mcp-publisher.tar.gz" | sha256sum -c -
tar -xzf mcp-publisher.tar.gz mcp-publisher && ./mcp-publisher --version
```

CI runs the `vitest` step on Linux, macOS and Windows, on the Node version in `.nvmrc` and on
22.18. Platform-specific code takes the platform as a parameter, so its tests cover every
platform's branches on any one machine; keep it that way. If you change the client, commit the rebuilt
`packages/client/dist/wim.mjs` with it.

The supply-chain checks on pull requests (dependency review, and zizmor on the workflows) are in
`.github/workflows/supply-chain.yml`.

## Style

The coding standard is TypeScript's strict mode plus the stricter checks in `tsconfig.base.json`
(`noUncheckedIndexedAccess`, `noImplicitOverride`, `noFallthroughCasesInSwitch`,
`erasableSyntaxOnly`, `verbatimModuleSyntax`), which every package and test project builds with.
`npx tsc -b` enforces it in the required `test` jobs of `ci.yml`, and the compiler has no warning
level: every finding is an error, so a pull request that does not type-check does not merge. Shell files are
linted too: every file in the deploy kit must pass `shellcheck`
(`packages/agent/test/deploy.test.ts`, required on Linux). There is no formatter, so match the code
around your change, and write comments that say why, not what. The workflows are held to zizmor's rules, which fail a pull request on a
finding (`supply-chain.yml`).

## Tests

A pull request that adds or changes functionality adds tests for it to the automated suite, in the
same pull request, and a bug fix adds a test that fails without the fix. For the code under
`packages/*/src` the coverage floor below makes the first half mechanical: new code without tests
fails CI.

The packages' test helpers put scratch directories under `WIM_TEST_TMP` when it is set, else the
system temp directory. So do the VS Code extension's contract tests
(`packages/vscode/test/contract.test.ts`), through the client's `scratch()`; its other tests, its
smoke test and the crash-report test use the system temp directory (`TMPDIR`) whatever
`WIM_TEST_TMP` says.
The client tests' ones (`scratch()` in `packages/client/test/helpers.ts`) share one `wim-ct-*`
directory per run, removed when the run ends; set `WIM_KEEP_SCRATCH=1` to keep it for a look after
a failure (the run prints where it is).

## Coverage is 100 percent

Every package is held at 100 percent line, branch, function and statement coverage, per file:
by the thresholds in the root `vitest.config.ts` for everything under `packages/*/src`, and by
`packages/relay-cloudflare/vitest.config.ts` for the Workers relay. The only excluded files are
the `bin.ts` entry points, which only wire the environment and signals to a tested function
(`test/bin-files.test.ts` keeps them that small). The rules that go with it:

- A reachable branch gets a test. Guards and parsers get hostile input, not just the
  happy path.
- An unreachable branch is dead code: delete it, with a one-line comment if the reason is
  not obvious. Do not add it to a coverage exclude.
- No `v8 ignore`, `istanbul ignore` or `c8 ignore` comments.
- Do not mock a dependency into a state it cannot produce. A test that passes only against
  an impossible mock proves nothing.
- If coverage is reached only on some runs (timers, socket races, test order), make the
  test deterministic rather than re-running until it passes.

## Dependencies

Every dependency is a piece of code that runs next to private keys, so:

- **Pinned exactly.** `"1.2.3"`, never `^1.2.3` or `~1.2.3`. `package-lock.json` is
  committed and CI installs with `npm ci`.
- **At least 7 days old.** A new dependency, or a new version of an existing one, must have
  been published at least seven days before the pull request adds it. A compromised release
  is usually caught and pulled within days; the wait keeps it out of this tree. Dependabot
  applies the same 7-day cooldown to its routine updates. A security update is the one
  exception: Dependabot opens it without the wait, once a fixed version exists, since
  waiting would keep a known vulnerability in the tree, and a person reviews it like any
  other change.
- **Few.** Prefer the standard library and the existing dependencies. Say in the pull
  request why a new dependency is worth its weight, and check its licence is compatible
  with Apache-2.0.

Dependabot proposes npm, Docker and GitHub Actions updates weekly, and `audit.yml` runs `npm audit`
and OSV-Scanner on every committed npm lockfile: the root `package-lock.json` and the two CI
tools' own (`.github/claude-code/` and `.github/publish/`). `supply-chain.yml` runs GitHub's
dependency review on pull requests. Choosing, pinning and tracking a dependency follows the
organization's
[dependency policy](https://github.com/distronode-corporation/.github/blob/main/GOVERNANCE.md#dependencies).

## Crash reports

The crash-report address (a Sentry DSN) is committed, at `packages/client/crash-report-dsn.txt`.
That is an exception: Distronode's other repositories never commit a DSN, so that a fork's build
or one compiled from source never sends to Distronode. The reason it is different here is that the
GitHub Action runs committed source: it runs `packages/client/dist/wim.mjs` from this repository
at a tag, so that bundle can only carry the address if the repository does, and every bundle
(npm, which the Claude Code plugin runs, the GitHub Release, the extension, the Action) is then
the same bytes. A DSN only lets a program submit events, never read them, and the published
packages carry it anyway. What keeps the exception safe:

- Nothing is sent until a person runs `wim crash-reports on` (docs/crash-reports.md).
- `wim` run from source has no address: it reaches only the bundle, by `scripts/bundle.mjs`, and
  is not a TypeScript constant.
- CI sets `WIM_NO_CRASH_REPORTS=1` for every job (`test/crash-reports.test.ts`), so no run sends.
- A process sends at most 5 reports, and the project's key is rate limited.
- A fork that ships its own `wim` should put its own address in this file, or its users' reports,
  once they say yes, come to Distronode. Changing the address is a change to this file only;
  `bundle.mjs` refuses anything that is not one https DSN.

## The protocol specification

`SPEC.md` is versioned along with the code. A pull request that changes it must:

- Say in the change itself what changed, as a short version note under the status line
  at the top of `SPEC.md` (for example "0.1.1: `receipt` gains the `expired` status").
- Say whether the change is compatible with existing clients and relays. A change that an
  existing peer would reject, or would accept and misread, is a new protocol version
  (`wim/2`), not an edit to `wim/1`.
- Change the code and its tests in the same pull request, so the spec never describes
  behaviour the code does not have.
- Update `SECURITY-MODEL.md` if the change affects what a relay or a peer can see or do.

## Releasing

A release is a `vX.Y.Z` tag on main, and `.github/workflows/release.yml` builds and publishes
everything from it. Each release takes three steps, in this order:

1. **The version bump**, as a pull request. It bumps every version string
   (`node .github/scripts/check-versions.mjs X.Y.Z` passes), commits the rebuilt
   `packages/client/dist/wim.mjs` (and with it the plugin's pinned `worldinmotion@X.Y.Z`, which
   the check holds to the version), sets both versions in `server.json` (the server's and its
   npm package's, which the check holds too), and moves the CHANGELOG's Unreleased section to
   `[X.Y.Z]`, with its link at the bottom.
2. **The tag**, on the bump's merge commit. A release is never re-tagged: a bad one gets a new
   patch version. After npm has the version, the workflow's `registry` job publishes
   `server.json` to the [MCP Registry](https://registry.modelcontextprotocol.io) as
   `io.github.distronode-corporation/worldinmotion`. The registry accepts it only because the
   published npm manifest (`packaging/npm/package.json`) carries the same name as `mcpName`, and
   it holds each version once, so a failed listing is re-run, never re-tagged.
3. **The plugin pin**, as a pull request right after the tag. The Claude Code marketplace
   installs the plugin from the release that `.claude-plugin/marketplace.json` pins, not from
   main, so code merged for the next release never reaches new installs before it is released.
   The pull request sets the plugin entry's `source.ref` to `vX.Y.Z` and `source.sha` to the
   tagged commit's full 40-character sha (`git rev-parse 'vX.Y.Z^{commit}'`), and changes
   nothing else. Claude Code checks out the sha, so the sha is what decides what installs.

Until the pin moves, the `versions` job fails on every pull request and on main: it checks that
the pin names the latest release tag before the commit it runs on, and that tag's commit. On the
tagged commit itself, the pin still names the release before, which is what the check expects
there.

## Commits and pull requests

Conventional Commits are not required. What is required is that the message says **why**,
not just what. The diff already says what. A good message names the thing that was wrong,
the evidence, and what would have caught it.

By opening a pull request you agree that your contribution is licensed under the Apache License,
Version 2.0, as section 5 of that licence describes.

Every commit carries a [Developer Certificate of Origin](https://developercertificate.org/)
sign-off: a `Signed-off-by:` line that matches the commit author's name and email exactly, apart
from letter case. A plain `git commit -s` writes one from your git `user.name` and `user.email`,
so it matches when those are the author's; when they differ, the `dco` check fails. A commit
someone else wrote needs their sign-off, not yours. It certifies that you wrote the change, or
otherwise have the right to submit it under the project's licence. The `dco` check fails a pull
request with a commit that lacks one; to fix your own commits, set `user.name` and `user.email`
to yours and run `git commit --amend --no-edit --allow-empty -s --reset-author` for the last
commit, when it is the only one without a sign-off, or, when every commit on the branch is yours
and none is a merge, fix them all, where `<base>` is the base commit the failed check prints:
run `git fetch https://github.com/distronode-corporation/worldinmotion.git <base>` (with
`--unshallow` after `fetch` if your clone is shallow), then
`git rebase --reapply-cherry-picks --empty=keep --exec 'git commit --amend --no-edit --allow-empty -s --reset-author' <base>`
(it keeps a commit even when its patch is already upstream, resets the author of every commit it
replays, and drops merge commits with any change made inside one), then
`git push --force-with-lease`. Dependabot's commits in its own pull requests are exempt, and so
is a merge commit that only joins its parents, as GitHub's "Update branch" makes. The
organization's
[CONTRIBUTING.md](https://github.com/distronode-corporation/.github/blob/main/CONTRIBUTING.md#sign-off-developer-certificate-of-origin)
has the details.

Keep pull requests focused: one change, with its tests and docs. If you change behaviour
the README or `docs/` describes, change those pages in the same pull request
(`docs/README.md` is the index; `test/docs.test.ts` regenerates the CLI and MCP references).

## Reporting bugs

Open an issue with what you ran, what happened and what you expected, plus your Node
version and OS. Never paste a device key file, an invite code or an operator key.

For anything security-relevant, do not open an issue. See [SECURITY.md](SECURITY.md).

## Code of conduct

This project follows the [Contributor Covenant](CODE_OF_CONDUCT.md).
