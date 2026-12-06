# @worldinmotion/relay-core


The worldinmotion relay as a transport-agnostic, per-mesh state machine, behind a
synchronous storage interface. One `MeshRelay` serves one mesh: it checks client
frames, keeps the roster, sessions, queues, rooms, leases and blob chunks, and
answers through the host. It has no network and no runtime of its own. No sockets,
no timers, no clock. The host presents connections, passes `now` (for example to
`tick`), and owns the storage.


Messages are end-to-end encrypted between devices; the relay only routes and
queues them, so running a relay is about availability and metadata, not about who
can read messages.


## Layout


- `src/relay.ts` — `MeshRelay`, the state machine itself, plus the types the host
  and the relay agree on: `Conn` and `ConnState` (one client connection as the host
  presents it), `RelayConfig` (mesh id, relay URLs, create key/refusal, limits, CI)
  and `RelayHost` (what the host provides: the store, the clock, the open
  connections and their state, logging, rate limiting, the mesh cap, rendezvous and
  mesh deletion). `RETENTION_MS` is the longest the relay keeps a room history
  entry, a queued message or a blob chunk (72 hours). A mesh exists once it has a
  genesis roster; until then the relay writes nothing to the store except the
  `create` that makes it.
- `src/store.ts` — `MeshStore`, the synchronous storage interface the relay works
  against, and the row types it stores: rosters, invites, joins, sessions, queues,
  messages, rooms, history, leases, waiters, watches and blob chunks.
- `src/memory-store.ts` — `MemoryStore`, an in-memory `MeshStore`, used in tests
  and for meshes that do not exist yet.
- `src/sql-store.ts` — `SqlStore`, the SQLite-backed `MeshStore`, with `migrate`
  and `SCHEMA_VERSION` for its schema, plus `meshCount` and `dropMesh`. `SqlDb`
  is the minimal database interface the store needs (`exec`, `transaction`, `all`,
  `one`).
- `src/host.ts` — the transport-independent HTTP helpers both hosts share:
  parsing dial, CI and rendezvous paths (`parseDialPath`, `parseCiPath`,
  `parseRdvPath`), `healthz`, what `/v1/info` reports (`relayInfo`,
  `relaySettings`), the rules for who may create a mesh (`createRule`,
