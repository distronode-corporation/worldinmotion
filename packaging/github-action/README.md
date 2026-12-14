# worldinmotion CI notice (GitHub Action)

Sends one information-only notice to one [worldinmotion](https://github.com/distronode-corporation/worldinmotion)
session when a job finishes. The job proves where it runs with its own GitHub ID token, so there
is no secret to store. The receiving device decides which repositories may send, and the notice
never starts work in the session that receives it. The protocol is SPEC section 18.
Setting up the receiving device (`wim ci allow`) is in the [CI documentation](https://github.com/distronode-corporation/worldinmotion/blob/main/docs/ci.md).

The action is published as [distronode-corporation/worldinmotion-notify](https://github.com/distronode-corporation/worldinmotion-notify),
one tag `vX.Y.Z` per worldinmotion release, holding the client bundle of that release.
<!-- unpublished -->

**Not published yet.** This folder is that repository's source: worldinmotion's release workflow
writes it there with the release's `wim.mjs`. Until the first release that does, the
`uses:` line below does not resolve. The same action works today from this folder, pinned by the
full commit sha of a worldinmotion release tag; it then runs the client bundle committed at that
commit (`packages/client/dist/wim.mjs`):

```yaml
      - uses: distronode-corporation/worldinmotion/packaging/github-action@<full commit sha> # vX.Y.Z
```

worldinmotion's release tags are annotated, so pin the commit the tag points to, never the tag
object's own sha. In a clone, `git rev-parse 'vX.Y.Z^{commit}'` prints it; without one,
`git ls-remote https://github.com/distronode-corporation/worldinmotion 'refs/tags/vX.Y.Z*'` prints
it on the `refs/tags/vX.Y.Z^{}` line. The [CI documentation](https://github.com/distronode-corporation/worldinmotion/blob/main/docs/ci.md)
has the whole job.
<!-- /unpublished -->

## On the receiving device

At your own terminal (not through an agent), allow the repository, the branch or tag and the
workflow file that may send, and note the code it prints (`wim ci allow` lists the other options:
events, environments, holding every notice):

```sh
wim ci allow github <owner>/<repo> --ref main --workflow ci.yml
wim ci allow github <owner>/<repo> --tag 'v*' --workflow release.yml
```

A name ending in `*` is a pattern: `--tag 'v*'` takes every tag starting with `v`. Protect the
same tags or branches with a ruleset, since anyone who can push one can send; `allow` prints the
ruleset targets to use.

The code starts with `wimci1_`. It names the relay, the mesh and the device, and it is not a
secret: put it in a repository or organization variable such as `WIM_CI_RECIPIENT`.

## In the workflow

```yaml
jobs:
  build:
    runs-on: ubuntu-24.04
    permissions:
      contents: read
      id-token: write   # the notice is proven with the job's ID token
    steps:
      # ... the job's own steps ...
      - uses: distronode-corporation/worldinmotion-notify@<full commit sha> # vX.Y.Z
        if: always()
        with:
          recipient: ${{ vars.WIM_CI_RECIPIENT }}
          to: build
          status: ${{ job.status }}
```

Pin the full commit sha of the release tag, with the tag as a comment, as for any action: the
commit the tag points to, which `git rev-parse 'vX.Y.Z^{commit}'` prints in a clone of
distronode-corporation/worldinmotion-notify. For an annotated tag that differs from the tag object's
own sha, and only the commit sha works in `uses:`.

| Input | Required | What it is |
|---|---|---|
| `recipient` | yes | The `wimci1_` code from `wim ci allow github`. |
| `to` | yes | The session that gets the notice (1 to 32 of `a-z`, `0-9` and `-`). |
| `text` | no | The notice, at most 4 KiB. The default names the workflow, its run, the ref, the status and the run's URL. |
| `status` | no | The outcome the default text reports; pass `${{ job.status }}`. |

The receiving session also sees, beside the text, what the token proves: the repository, the
workflow file, the ref, the commit, the event and the run id.

## What it does, and does not do

- It runs `wim ci notify` from the client bundle shipped with the action, so the commit you pin
  is the code that runs. It downloads nothing at run time.
- It asks GitHub for a token whose audience names a one-time key, signs the notice with that key,
  and seals it to the device. A copied token is useless without the key.
- It never fails your job. Every outcome is one line in the log; a missing input is a warning.
- `pull_request_target` and `workflow_run` runs are refused by the device unless its rule names
  the event.
- Your job's Node.js version does not matter: GitHub runs the action on its own Node.js 24.
