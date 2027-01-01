# @worldinmotion/relay-core

The worldinmotion relay as a transport-agnostic, per-mesh state machine, behind a
synchronous storage interface. One `MeshRelay` serves one mesh: it checks client
frames, keeps the roster, sessions, queues, rooms, leases and blob chunks, and
answers through the host. It has no network and no runtime of its own. No sockets,
no timers, no clock. The host presents connections, passes `now` (for example to
`tick`), and owns the storage.

Part of the worldinmotion [documentation](../../docs/README.md).

Messages are end-to-end encrypted between devices; the relay only routes and
queues them, so running a relay is about availability and metadata, not about who
can read messages.

## Layout

- `src/relay.ts`: `MeshRelay`, the state machine itself, plus the types the host
  and the relay agree on: `Conn` and `ConnState` (one client connection as the host
  presents it), `RelayConfig` (mesh id, relay URLs, create key/refusal, limits, CI)
  and `RelayHost` (what the host provides: the store, the clock, the open
  connections and their state, logging, rate limiting, the mesh cap, rendezvous and
  mesh deletion). `RETENTION_MS` is the longest the relay keeps a room history
  entry, a queued message or a blob chunk (72 hours). A mesh exists once it has a
  genesis roster; until then the relay writes nothing to the store except the
  `create` that makes it and, when the host gives no `allowSource`, the per-source
  rate-limit bucket a `create` or `join` spends (both shipped hosts give one).
- `src/store.ts`: `MeshStore`, the synchronous storage interface the relay works
  against, and the row types it stores: rosters, invites, joins, sessions, queues,
  messages, rooms, history, leases, waiters, watches and blob chunks.
- `src/memory-store.ts`: `MemoryStore`, an in-memory `MeshStore`, used in tests
  and for meshes that do not exist yet.
- `src/sql-store.ts`: `SqlStore`, the SQLite-backed `MeshStore`, with `migrate`
  and `SCHEMA_VERSION` for its schema, plus `meshCount` and `dropMesh`, and
  `repair` for a database an older relay-node stopped in the middle of an event on. `SqlDb`
  is the minimal database interface the store needs (`exec`, `transaction`, `all`,
  `one`).
- `src/host.ts`: the transport-independent HTTP helpers both hosts share:
  parsing dial, CI and rendezvous paths (`parseDialPath`, `parseCiPath`,
  `parseRdvPath`), `healthz`, what `/v1/info` reports (`relayInfo`,
  `relaySettings`), the rules for who may create a mesh (`createRule`,
  `CREATE_CLOSED`, `CREATE_MISCONFIGURED`), relay URL parsing
  (`parseRelayUrls`), source keys for rate limits (`sourceKey`, `sourceBucket`)
  and `RELAY_VERSION`.
- `src/rdv.ts`: `Rendezvous`, the relay-wide store behind short invite codes
  (SPEC section 5). It keeps its boxes in the `SqlDb` the host gives it, creating
  its tables when constructed, and has no clock of its own: the host passes
  `now`. A box lives until its `exp` (at most an hour) and is deleted with its
  last allowed fetch.
- `src/index.ts`: the package's public surface, which re-exports everything above
  except some of the store's row types (`RoomRow`, `HistoryRow`, `LeaseRow`,
  `WaiterRow`, `WatchRow` and `ChunkRow`).

## Who uses it

- [`packages/relay-node`](../relay-node/README.md): the self-hosted relay, one
  Node process serving many meshes, with `node:http`, `ws` and `node:sqlite`.
- [`packages/relay-cloudflare`](../relay-cloudflare/README.md): the relay as a
  Cloudflare Worker, with one Durable Object per mesh.

Both hosts build on this package and behave the same on the wire. The wire
protocol itself is in [`SPEC.md`](../../SPEC.md); the frame schemas, crypto and
roster chain live in `@worldinmotion/protocol`.

## Tests

From the repository root:

```sh
npx vitest run packages/relay-core
```

Tests need no network and no relay: anything that talks to a socket is tested
against an in-process fake or an in-process relay. With coverage, limited to this
package's sources (the thresholds are per file):

```sh
npx vitest run packages/relay-core --coverage --coverage.include='packages/relay-core/src/**/*.ts'
```

See [CONTRIBUTING.md](../../CONTRIBUTING.md) for the full setup (`npm ci`,
`npx tsc -b`, `npm test`).
