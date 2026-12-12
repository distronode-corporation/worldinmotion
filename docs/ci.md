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
published step pinned to a release, which runs `wim ci notify`: the GitHub Action (the job needs
`permissions: id-token: write`) or the GitLab CI/CD component.

```yaml
- uses: distronode-corporation/worldinmotion-notify@<full commit sha> # vX.Y.Z
```

```yaml
include:
  - component: $CI_SERVER_FQDN/distronode-corporation/worldinmotion-notify/notify@X.Y.Z
```

Their READMEs show the whole job and every input:
[packaging/github-action](../packaging/github-action/README.md) and
[packaging/gitlab-component](../packaging/gitlab-component/README.md). Neither is published yet:
the GitHub Marketplace and the GitLab CI/CD Catalog get them from a coming release, and until
then these two lines do not resolve. The relay must take CI senders:
the hosted relay does (see [docs/hosted-relay.md](hosted-relay.md) for what it sees), and a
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
