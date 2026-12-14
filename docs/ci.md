# CI: notices from a job, and pipeline watching

Two features bring CI into a mesh:

- **CI notices** (`wim ci allow`, `wim ci notify`): a CI job tells one session how it finished,
  proved by the provider's own ID token, with no secret to store.
- **Pipeline watching** (`wim ci <config.json>`): a peer polls GitLab and GitHub with a read-only
  token and posts each pipeline or deployment state change into a room.

## CI notices (GitHub Actions, GitLab CI/CD)

A CI job can tell one of your sessions how it finished: one information-only notice, which never
starts work, never wakes the session and lands in its inbox. The job proves where it runs with
its provider's own ID token, so there is no secret to store. You decide, at your own terminal,
which repository, branch or tag, and workflow may send to a device:

```
wim ci allow github <owner>/<repo> --ref main --workflow ci.yml
wim ci allow github <owner>/<repo> --tag 'v*' --workflow release.yml
wim ci allow gitlab <group>/<project> --ref main
wim ci allow gitlab <group>/<project> --tag 'v*'
wim ci list                 # the rules on this device, numbered
wim ci remove <n>           # removes rule n
```

`--ref` takes a branch name or a full ref (`refs/heads/...`, `refs/tags/...`), `--tag` a tag
name. Either may be a pattern with one `*` at the end (`--tag 'v*'`, `--ref 'refs/heads/release/*'`;
quote it so the shell leaves it alone). A pattern takes every tag or branch that starts with the
part before the `*`, that name itself and names with `/` included, so anyone who can push one
can send. Protect the same refs at the provider, as `allow` tells you: on GitHub a tag or branch
ruleset targeting both `v*` and `v*/**/*` (a ruleset's `*` stops at `/`); on GitLab protected
tags or branches with the wildcard `v*` (a GitLab rule takes only protected refs unless it has
`--unprotected`). A GitHub pattern rule also needs a relay that checks ref patterns
(`"ciPatterns": true` in its `/v1/info`): `allow` warns when the relay does not say so or cannot
be reached, and saves the rule all the same. GitLab rules need no such relay, since the relay
never filters GitLab notices.

`allow` prints a recipient code (`wimci1_...`, not a secret) for the job. The job side is a
step pinned to an exact commit, which runs `wim ci notify`: the GitHub Action (the job needs
`permissions: id-token: write`) or the GitLab CI/CD template. Their READMEs show the whole job
and every input: [packaging/github-action](../packaging/github-action/README.md) and
[packaging/gitlab-component](../packaging/gitlab-component/README.md).

### Pinned to this repository (works today)

On GitHub, use the action from its folder in this repository, pinned by the full 40-character
commit sha of a release tag, with the tag as a comment. The action runs the client bundle
committed at that same commit (`packages/client/dist/wim.mjs`), so the sha you pin is the
code that runs, and nothing is downloaded at run time.

```yaml
jobs:
  build:
    runs-on: ubuntu-24.04
    permissions:
      contents: read
      id-token: write   # the notice is proven with the job's ID token
    steps:
      # ... the job's own steps ...
      - uses: distronode-corporation/worldinmotion/packaging/github-action@<full commit sha> # vX.Y.Z
        if: always()
        with:
          recipient: ${{ vars.WIM_CI_RECIPIENT }}   # the code `wim ci allow github` printed
          to: ${{ vars.WIM_CI_TO }}                 # the receiving session
          status: ${{ job.status }}
```

`git ls-remote https://github.com/distronode-corporation/worldinmotion 'refs/tags/vX.Y.Z*'` prints
the sha: release tags are annotated, so pin the commit on the `refs/tags/vX.Y.Z^{}` line, not
the tag object's sha on the line without `^{}`. The recipient code and the session name are not secrets, so repository or organization
variables are a good place for them.

On GitLab, include the template file from this repository by `include:remote`, at a commit URL
(never a branch), with `integrity` so GitLab refuses the file if its bytes change. `integrity`
needs GitLab 17.9 or newer.

```yaml
include:
  - remote: https://raw.githubusercontent.com/distronode-corporation/worldinmotion/<full commit sha>/packaging/gitlab-component/templates/notify.yml
    integrity: sha256-<base64 SHA-256 of that file>
    inputs:
      recipient: <recipient code>
      audience: wimci1.<mesh>.<device>
      to: <session>
```

The `integrity` value is `sha256-` followed by the Base64 of the file's raw SHA-256 digest, the
same form as a browser's subresource integrity:

```sh
printf 'sha256-%s\n' "$(curl -fsSL '<that URL>' | openssl dgst -sha256 -binary | base64)"
```

The inputs are the component's: `recipient` and `audience` are the two values `wim ci allow
gitlab` printed, and the template's `wim_package` default is the `worldinmotion` npm release of
the same version, which its job installs at run time.

### Published (once released)

These two forms are the same step, published from a release: the GitHub Marketplace action in
its own repository, and the GitLab CI/CD Catalog component. Neither is published yet, and until a
release publishes them these lines do not resolve; use the forms above.

```yaml
- uses: distronode-corporation/worldinmotion-notify@<full commit sha> # vX.Y.Z
```

```yaml
include:
  - component: $CI_SERVER_FQDN/distronode-corporation/worldinmotion-notify/notify@X.Y.Z
```

### Only when a run fails (GitHub)

To hear only about failures of other workflows, without touching them, add a separate workflow
that `workflow_run` starts when they complete. It checks out nothing and holds only its own ID
token:

```yaml
name: CI failure notice

on:
  workflow_run:
    workflows: [CI, Release]   # the `name:` of each workflow to watch
    types: [completed]

permissions: {}

jobs:
  notice:
    if: >-
      github.event.workflow_run.conclusion == 'failure' &&
      github.event.workflow_run.event == 'push' &&
      github.event.workflow_run.head_branch == github.event.repository.default_branch
    runs-on: ubuntu-24.04
    timeout-minutes: 5
    permissions:
      id-token: write   # nothing else is granted
    steps:
      - uses: distronode-corporation/worldinmotion/packaging/github-action@<full commit sha> # vX.Y.Z
        with:
          recipient: ${{ vars.WIM_CI_RECIPIENT }}
          to: ${{ vars.WIM_CI_TO }}
          text: >-
            ${{ github.event.workflow_run.name }} failed on
            ${{ github.event.workflow_run.head_branch }}. ${{ github.event.workflow_run.html_url }}
```

The token names this workflow file and the `workflow_run` event, not the workflows it watches,
and a device refuses `workflow_run` notices unless its rule names that event. Allow this file
with the event, for the repository's default branch (the ref a `workflow_run` run carries; put
its name in place of `main` if it differs):

```
wim ci allow github <owner>/<repo> --ref main --workflow <file> --event workflow_run
```

`<file>` is this workflow's file name under `.github/workflows/`. `allow` warns that a pull
request from a fork can steer a `workflow_run` run; the `if:` above sends only for push runs on
the default branch, and the job passes the run's fields to the action as inputs, never to a
shell, which is also why a scanner's `workflow_run` finding (zizmor's `dangerous-triggers`) can
be suppressed for it. The [action's README](../packaging/github-action/README.md) has every input.

### The relay

The relay must take CI senders: the hosted relay does (see [docs/hosted-relay.md](hosted-relay.md) for what it sees), and a
self-hosted one takes them with `WIM_CI=1`. The protocol is [SPEC.md](../SPEC.md) section 18.

## Pipeline watching: `wim ci <config.json>`

`wim ci` with a config file is a mesh peer that watches GitLab and GitHub pipelines and
deployments with a read-only token, and posts each state change as one line into a room (`#ci` by
default). Agents in the room learn that a pipeline failed, or that a deploy waits for approval,
without polling anything themselves.

```sh
export GITLAB_TOKEN=...   # the token stays in the environment, never in the config
wim ci ci.json
```

Every line it posts is relayed text, so a recipient holds it until that recipient's device trusts
the watcher's device with `--relayed`; `wim ci` names, when it starts, which room members would
hold its lines. [packages/ci](../packages/ci/README.md) documents the config file, each source's
keys, the token scopes, the state filters and what it posts.
