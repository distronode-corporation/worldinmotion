# @worldinmotion/client

`wim` itself: the command line, the MCP server that agent sessions run, and the client library
that both use. A client holds the device's keys (or asks the signer for them), keeps one
connection per session to the relay, seals and opens every message, checks what arrives against
the person's policy, and keeps its state in files on this machine.

Part of the worldinmotion [documentation](../../docs/README.md).

Every command and flag is in [docs/cli.md](../../docs/cli.md), and every MCP tool in
[docs/mcp-tools.md](../../docs/mcp-tools.md). The files on disk and the reasons behind the design
are in [docs/design.md](../../docs/design.md).

## Layout

The main files in `src/`; each one starts with a comment that says what it does.

- **Entry points.** `bin.ts` starts the CLI, `cli.ts` holds the commands, and `io.ts` is the real
  terminal and process as the CLI sees them. `index.ts` is the library's public surface.
- **For agents and UIs.** `mcp.ts` is the MCP server (`wim mcp`), `events.ts` the JSON lines a
  local UI reads (`wim events --json`), `hook.ts` an agent's turn-end hook (`wim hook`), and
  `run.ts` a hosted agent session (`wim run`).
- **A session on a mesh.** `client.ts` is `MeshSession`: the connection, the checks on what
  arrives, and sending. `wire.ts` is the socket to the relay, `session.ts` one session's files,
  `spool.ts` the items waiting for the agent, and `history.ts` what was sent and received.
- **The device and its meshes.** `home.ts` is the device and its key file, `mesh.ts` one mesh's
  settings and verified roster, `admin.ts` creating a mesh and admitting devices, and `setup.ts`
  the guided first run (`wim setup`).
- **Keys.** `keyring.ts` signs, seals and opens, `vault.ts` is the key file at rest, `agent.ts` the
  signer that holds the keys in a process of its own (`wim signer`), and `signer.ts` the session's
  side of it.
- **What waits for the person.** `held.ts` keeps held messages, `offline.ts` decides them from the
  command line, `breaker.ts` is the loop breaker, and `approvals.ts` keeps which devices may
  approve this one's tool calls.
- **CI notices.** `cisend.ts` sends one from a pipeline, `cireceive.ts` checks one that arrives,
  and `cirules.ts` holds the person's rules for who may send.
- **Other packages.** `adapters.ts` connects a session to `wim bot`, `wim ci`, `wim alerts`,
  `wim a2a` and `wim agent`.
- **Files and platforms.** `fsx.ts` has the atomic writes and locks, and `platform.ts` what differs
  between Linux, macOS and Windows.

## The bundle

`dist/wim.mjs` is `wim` in one file, built from `src/` by `scripts/bundle.mjs`. It is committed
because the GitHub Action runs it from this repository at a tag, and CI checks that it equals a
fresh build. After a change to the client, or to a package it bundles, rebuild it and commit it
with the change:

```sh
npm run bundle --workspace=@worldinmotion/client
```

## Tests

From the repository root, with coverage limited to this package's sources (the thresholds are per
file):

```sh
npx vitest run packages/client --coverage --coverage.include='packages/client/src/**/*.ts'
```

See [CONTRIBUTING.md](../../CONTRIBUTING.md) for the full setup.
