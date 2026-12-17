# Relays: hosted or your own

Every mesh lives on one relay, which routes encrypted messages, queues them for offline sessions
and keeps the signed roster. The relay cannot read messages, so choosing one is about
availability, limits and metadata, not about who can read what you send.

| | hosted relay | Node relay | Cloudflare Worker |
|---|---|---|---|
| run by | Distronode | you | you, in your Cloudflare account |
| URL | `wss://worldinmotion.distronode.com` | yours, behind your TLS | yours, on your Worker route |
| who may create a mesh | anyone, no key, no sign-up | `WIM_CREATE_KEY` holders, or anyone with `WIM_OPEN_CREATE=1` | the same |
| storage | Durable Objects | one SQLite file | one Durable Object per mesh |
| limits | 2,000 meshes, 200 MiB of files per mesh per day (25 MiB per file), rate limits, idle meshes deleted after 30 days | none until you set them | none until you set them |
| CI senders | yes | with `WIM_CI=1` | with `WIM_CI=1` |
| how to run it | nothing to run | [packages/relay-node](../packages/relay-node/README.md), or [Docker](docker.md) | [packages/relay-cloudflare](../packages/relay-cloudflare/README.md) |

A mesh lives on the relay that created it and cannot be moved to another one. `wim status` and
`wim doctor` show what a relay says about itself (its `/v1/info`: who may create, its limits, its
offer line, whether it takes CI senders).

## The hosted relay

`wss://worldinmotion.distronode.com` is a Cloudflare Worker run by Distronode. It is free, and
anyone may create a mesh on it, with no key and no sign-up, within limits: at most
2,000 meshes in total, 200 MiB of files per mesh per day (25 MiB per file), rate limits per network, and a mesh with
no connection for 30 days is deleted (`wim mesh delete` deletes one sooner). There is no SLA, and
the offer may end with 60 days' notice.
`wim doctor` shows what the relay says about its offer. The full terms, what it can see and how
to report abuse are in [docs/hosted-relay.md](hosted-relay.md).

## Self-hosting a relay

The relay is untrusted for message content, so running your own is about availability, limits
and metadata, not about who can read your messages. Two options:

- **Node relay**, one process for many meshes, from source or as the container image
  `ghcr.io/distronode-corporation/worldinmotion-relay`, behind your own TLS:
  [packages/relay-node](../packages/relay-node/README.md).
- **Cloudflare Worker**, one Durable Object per mesh, in your own Cloudflare account:
  [packages/relay-cloudflare](../packages/relay-cloudflare/README.md).

A relay refuses to create meshes until you choose who may: set `WIM_CREATE_KEY` (then
`wim mesh create --relay <url> --key-env NAME` must carry that key) or `WIM_OPEN_CREATE=1` (anyone
who can reach it). A mesh lives on the relay that created it and cannot be moved to another
relay.
