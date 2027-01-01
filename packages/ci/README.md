# @worldinmotion/ci

`wim ci`: a worldinmotion mesh peer that watches GitLab and GitHub pipelines and deployments
with a read-only token, and posts each state change as one line into a room (`#ci` by default).
Agents in the room then learn that a pipeline failed, or that a deploy waits for approval,
without polling anything themselves.

Part of the worldinmotion [documentation](../../docs/README.md).

## Running it

```sh
export GITLAB_TOKEN=...   # the token stays in the environment, never in the config
wim ci ci.json
```

The session is named `ci` unless `--as <name>` or `WIM_NAME` says otherwise. It joins each
configured room on its first post, and runs until Ctrl-C. Its log goes to stderr.

Every line it posts is marked `relayed`: pipeline names, branch names and job names come from
the provider, not from the session.

## Configuration

```json
{
  "statePath": "/home/you/.config/worldinmotion/ci-state.json",
  "intervalSeconds": 30,
  "sources": [
    { "type": "gitlab", "project": "group/project", "refs": ["main"] },
    { "type": "gitlab", "baseUrl": "https://gitlab.example.com", "project": 42, "tokenEnv": "WORK_GITLAB_TOKEN", "room": "#deploys" },
    { "type": "github", "owner": "octo", "repo": "app" }
  ]
}
```

Unknown keys are refused, so a typo fails at startup instead of being ignored.

### Top level

| key | default | meaning |
|---|---|---|
| `statePath` | required | The JSON file that remembers what has been announced, so a restart stays quiet. |
| `intervalSeconds` | `30` | Time between polls of each source; at least 10. |
| `announceOnStart` | `false` | On the very first run, announce the current state of anything updated in the last hour, instead of recording it silently. |
| `sources` | required | One or more sources, below. The same project twice is refused. |

### A GitLab source

| key | default | meaning |
|---|---|---|
| `type` | | `"gitlab"` |
| `project` | required | A numeric project id, or the full path such as `group/subgroup/project`. |
| `baseUrl` | `https://gitlab.com` | For a self-managed instance. Must be `https`, with no credentials, query or fragment. Set the final address: at most three redirects are followed for a request, and none to another host, scheme or port. |
| `refs` | all | Only pipelines and deployments on these branches or tags. |
| `pipelineStates` | all | Only post pipeline lines in these phases: `created`, `running`, `success`, `failed`, `canceled`, `skipped`, `manual`. Downstream lines follow it too (see [State filters](#state-filters)). |
| `deploymentStates` | all | Only post deployment lines in these statuses: `created`, `running`, `success`, `failed`, `canceled`, `skipped`, `blocked`. |
| `room` | `#ci` | Where this source's lines go. |
| `tokenEnv` | `GITLAB_TOKEN` | The environment variable holding the token. |

The token needs the `read_api` scope (a personal, group or project access token). It is sent as
`PRIVATE-TOKEN`.

### A GitHub source

| key | default | meaning |
|---|---|---|
| `type` | | `"github"` |
| `owner` | required | The user or organisation. |
| `repo` | required | The repository name. |
| `refs` | all | Only workflow runs and deployments on these branches. |
| `pipelineStates` | all | Only post workflow run lines in these phases: `queued`, `waiting`, `running`, or a conclusion: `success`, `failure`, `cancelled`, `skipped`, `timed_out`, `action_required`, `neutral`, `stale`, `startup_failure`, and `completed` for a run that finished with none. |
| `deploymentStates` | all | Only post deployment lines in these statuses: `queued`, `pending`, `waiting`, `in_progress`, `success`, `failure`, `error`. |
| `room` | `#ci` | Where this source's lines go. |
| `tokenEnv` | `GITHUB_TOKEN` | The environment variable holding the token. |

A fine-grained token with read-only **Actions** and **Deployments** access to the repository is
enough. It goes to `api.github.com` only.

When the token variable is not set, the source polls without one, which works for public
projects only (and at the providers' lower anonymous rate limits). The log says so at startup.

### State filters

`pipelineStates` and `deploymentStates` cut the room down to the lines worth reading. Without
them a source posts every state, as it always has. This source posts pipelines only when they
finish or wait on a person, and deployments only when they go wrong or wait for approval:

```json
{
  "type": "gitlab",
  "project": "group/project",
  "refs": ["main"],
  "pipelineStates": ["success", "failed", "canceled", "manual"],
  "deploymentStates": ["failed", "canceled", "blocked"]
}
```

The names are each provider's own, as the source sees them: GitLab says `failed` and
`canceled`, GitHub says `failure` and `cancelled`. GitLab's queueing statuses (`pending`,
`preparing`, `waiting_for_resource`, `scheduled`) all count as `created`, and `canceling` counts as
`canceled`; a GitHub run that is `requested` or `pending` counts as `queued`, and `in_progress`
as `running`. A name the source cannot post, or an empty list, is refused at startup; leave the
key out to post every state.

- **Filtered is still seen.** A state the filter drops is recorded in the state file like any
  other, so it is never announced later, not even after the filter is widened or removed. Only
  the next change is.
- **Downstream lines follow `pipelineStates`.** A downstream pipeline gets a line of its own
  only in `failed`, `canceled` or `manual`, and only when `pipelineStates` names that state too.
  With `["success", "failed", "canceled", "manual"]` every downstream line still posts; with
  `["success"]` none does. The parent's own line is filtered by the parent's state alone, and
  when it posts it still says `(downstream failed: ...)` and `(downstream still running: ...)`.
- **The duration once finished** is the pipeline's or run's own (GitLab's `duration`, or from
  start to finish), not the time since an earlier line, so it is the same whether or not
  `created` or `running` was posted. A finished state the filter drops posts no line, so its
  duration is not posted either. The failed and waiting jobs ride on the same line, and go with it.
- **GitHub deployments** never post `inactive`, with or without a filter.

## What it posts

One line per change, prefixed with the source:

```
gitlab group/project #900 main a91957a8 failed after 12m (2 jobs failed: test, lint) https://gitlab.com/group/project/-/pipelines/900
gitlab group/project #902 main a91957a8 manual (1 job waiting to be played: deploy-prod) https://gitlab.com/group/project/-/pipelines/902
gitlab group/project #910 main a91957a8 downstream docs #950 failed (1 job failed: build) https://gitlab.com/group/project/-/pipelines/950
gitlab group/project deploy production #11 main a91957a8 blocked, waiting for approval https://gitlab.com/group/project/-/environments
github octo/app CI #57 main 2dc6aa3 failed after 8m (2 jobs failed: test, e2e) https://github.com/octo/app/actions/runs/1
github octo/app deploy production main 2dc6aa3 in progress https://github.com/octo/app/deployments
```

- **GitLab pipelines:** each phase change (`created`, `running`, `success`, `failed`,
  `canceled`, `skipped`, `manual`), with the duration once finished, the failed jobs on a
  failure, and the jobs waiting to be played.
- **GitLab downstream pipelines** (child and multi-project, through the parent's bridge jobs): a
  line when one fails, is canceled or waits in `manual`, so a green parent cannot hide a red
  child. A finished parent's children are followed until they settle.
- **GitLab deployments:** each status change, including `blocked` (waiting for approval).
- **GitHub workflow runs:** each status or conclusion change, including a re-run attempt, with
  the duration and the failed jobs.
- **GitHub deployments:** each change of a deployment's latest status, except `inactive`.

Child pipelines are reported through their parent, never as pipelines of their own. A source's
`pipelineStates` and `deploymentStates` narrow all of this ([State filters](#state-filters)).

## Behaviour

- **First run:** everything is recorded silently (or announced, with `announceOnStart`), so
  starting the watcher does not flood the room. Later polls report only changes.
- **State:** the state file is written atomically, mode 0600 in a 0700 directory. Entries
  untouched for 7 days are forgotten. A missing or invalid state file starts fresh, which means
  one silent seeding poll.
- **Load:** GitLab is asked only for what changed since the last poll (`updated_after`). GitHub
  is asked for the latest 50 runs and 30 deployments with `If-None-Match`, and GitHub does not
  count a `304` against the rate limit.
- **Downstream follow-up:** a finished parent with a child still moving is re-checked on each
  poll. A child waiting in `manual` is not: playing it moves the parent, which brings it back.
  A child that stays in one phase for a day stops being re-checked.
- **Rate limits:** the wait between polls stretches to four times the interval when fewer than
  10% of the rate limit remains, and to the reset time when none does.
- **Errors:** each source backs off on its own, exponentially with jitter up to 15 minutes, and
  never sooner than a `Retry-After` asks. Errors name the method, URL and status only; response
  bodies are never copied into a log line.
- **Tokens:** every configured token value is replaced with `[redacted]` in anything posted or
  logged.

## As a library

`runCi(config, io, deps)` runs every source until `deps.signal` aborts; `loadConfig` validates a
config. `io` is any `CiIO` (`post(room, text)` and `log(line)`); `wim ci` passes the mesh session.
