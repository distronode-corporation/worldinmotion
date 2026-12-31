# Docker

Three parts of worldinmotion run well in containers:

- **The relay** ([below](#the-relay-in-docker)): the release image
  `ghcr.io/distronode-corporation/worldinmotion-relay`, behind a TLS proxy.
- **The alerts receiver**: [alerts-in-docker.md](alerts-in-docker.md) runs `wim alerts` beside
  Alertmanager, with its device's keys on a volume.
- **The client itself**: any official `node` image from 22.18 on runs the npm package, as the
  [fresh install check](#check-a-fresh-install-in-a-container) below does.

The `wim agent` deployment is not a container: it runs as two Linux users under systemd, with a
privileged runner behind one sudoers line ([packages/agent/docs/deploy.md](../packages/agent/docs/deploy.md)).

## The relay in Docker

You need this only to run your own relay; the hosted relay needs nothing
([Relays](relays.md) compares them). The relay never sees message text, so the container holds no
key that can read your messages, only the mesh rosters, queues and leases.

### The image

Each release pushes the Node relay for linux/amd64 with two tags, `<major>.<minor>.<patch>` and
`<major>.<minor>`, never `latest`. It runs as the unprivileged `node` user with:

| setting | value in the image |
|---|---|
| `WIM_DB` | `/data/wim-relay.db`, on the volume `/data` |
| `WIM_HOST` | `0.0.0.0` |
| `PORT` | `8787` |
| health check | `GET /healthz` every 30 seconds |

It serves plain `ws://`, so it needs a TLS proxy in front, and because it binds every interface
it refuses to start without `WIM_RELAY_URLS`. Like every relay, it refuses to create a mesh until
you set `WIM_CREATE_KEY` or `WIM_OPEN_CREATE=1`. Every setting is in
[packages/relay-node](../packages/relay-node/README.md#settings).

Check the image before you run it:

```sh
gh attestation verify oci://ghcr.io/distronode-corporation/worldinmotion-relay:<version> \
  --repo distronode-corporation/worldinmotion \
  --signer-workflow distronode-corporation/worldinmotion/.github/workflows/release.yml \
  --source-ref refs/tags/v<version>
```

To build it yourself instead, from a checkout of the repository at a release tag:

```sh
docker build -f packages/relay-node/Dockerfile -t wim-relay .
```

### Compose: the relay behind Caddy

This stack runs the relay and [Caddy](https://caddyserver.com), which gets a certificate for
your domain and forwards WebSocket upgrades. It assumes a host with ports 80 and 443 reachable
from the internet and a DNS name, here `relay.example.com`, pointing at it.

**1. The operator key**, in an env file only you read. Only holders of this key can create a mesh
on the relay:

```sh
mkdir wim-relay && cd wim-relay
( umask 077; printf 'WIM_CREATE_KEY=%s\n' "$(openssl rand -hex 32)" > relay.env )
```

**2. `Caddyfile`:**

```text
relay.example.com {
	reverse_proxy relay:8787
}
```

**3. `compose.yaml`:**

```yaml
services:
  relay:
    # <major>.<minor> follows patch releases on `docker compose pull`; pin <major>.<minor>.<patch>
    # or a digest to choose each upgrade yourself.
    image: ghcr.io/distronode-corporation/worldinmotion-relay:2.3
    restart: unless-stopped
    read_only: true
    cap_drop: [ALL]
    security_opt: ["no-new-privileges:true"]
    environment:
      WIM_RELAY_URLS: wss://relay.example.com
      WIM_TRUST_PROXY: "1"
    env_file:
      - relay.env
    volumes:
      - relay-data:/data

  caddy:
    image: caddy:2
    restart: unless-stopped
    depends_on:
      relay:
        condition: service_healthy
    ports:
      - "80:80"
      - "443:443"
    volumes:
      - ./Caddyfile:/etc/caddy/Caddyfile:ro
      - caddy-data:/data
      - caddy-config:/config

volumes:
  relay-data:
  caddy-data:
  caddy-config:
```

- `WIM_RELAY_URLS` is the URL clients type, spelled exactly as they spell it: `wss://`, no
  trailing slash.
- `WIM_TRUST_PROXY=1` takes the client address for rate limits from the `X-Forwarded-For` entry
  Caddy appends. Set it only behind a proxy you run.
- The relay publishes no port of its own: only Caddy reaches it, on the Compose network.
- For a relay others use, add the guardrails (`WIM_MAX_MESHES`, `WIM_IDLE_MESH_DAYS`, the
  `WIM_BLOB_BYTES_*` limits, `WIM_OFFER`) and `WIM_CI=1` to take CI senders
  ([settings](../packages/relay-node/README.md#settings)).

**4. Start it and check it:**

```sh
docker compose up -d
docker compose ps                           # relay: healthy
curl -s https://relay.example.com/healthz   # {"ok":true}
curl -s https://relay.example.com/v1/info   # who may create, the limits, the offer line
```

**5. Create a mesh on it**, from a machine with `wim` installed, in your own terminal. Copy
`relay.env` there first (it holds the key, so keep it private), then:

```sh
export WIM_KEY="$(sed -n 's/^WIM_CREATE_KEY=//p' relay.env)"
wim setup --relay wss://relay.example.com --key-env WIM_KEY
```

`WIM_KEY` stays set in that shell for the commands below; `unset WIM_KEY` when you are done.
`wim init --relay wss://relay.example.com --key-env WIM_KEY` or
`wim mesh create --relay wss://relay.example.com --key-env WIM_KEY` do the same without the
guided steps. Devices that join with an invite need no key. To check the relay end to end
without touching your own devices, `wim test --relay wss://relay.example.com --key-env WIM_KEY`
creates a throwaway mesh, runs the real commands on it and deletes it.

### Logs

```sh
docker compose logs relay
```

The relay logs its start (its URLs and how it answers `create`, or a configuration problem) and
operator events as JSON lines with the mesh id. It never logs message text, which it cannot read.
A misconfigured relay refuses every `create`, prints `configuration problem: ...` at start, and
shows as unhealthy.

### Back up and restore

The volume `relay-data` holds the SQLite database: every mesh's rosters, queued messages, room
history, files and leases. A relay that loses it loses its meshes, and their devices must create
a new mesh and invite each other again. To back it up, stop the relay (it closes the database
cleanly on `SIGTERM`), copy the directory, and start it again:

```sh
docker compose stop relay
docker compose cp relay:/data ./relay-backup
docker compose start relay
```

To restore, stop the relay, copy the files back, give them to the image's `node` user, and start
it. A copied file keeps its owner from where it came, and the relay exits at start when it cannot
write its database. The service drops every capability, so the one-off `chown` adds back only
`CHOWN`:

```sh
docker compose stop relay
docker compose cp ./relay-backup/. relay:/data
docker compose run --rm --no-deps --user root --cap-add CHOWN --entrypoint chown relay -R node:node /data
docker compose start relay
docker compose ps                           # relay: healthy
```

### Upgrade

Read the release notes in [CHANGELOG.md](../CHANGELOG.md) first, then:

```sh
docker compose pull relay
docker compose up -d relay
```

The relay keeps its state across versions; there is nothing to migrate by hand. Sessions
reconnect by themselves after the restart, and messages queued for offline sessions stay queued.

### Without Compose

```sh
docker run -d --name wim-relay --restart unless-stopped -p 127.0.0.1:8787:8787 \
  -v wim-relay:/data --env-file relay.env \
  -e WIM_RELAY_URLS=wss://relay.example.com -e WIM_TRUST_PROXY=1 \
  ghcr.io/distronode-corporation/worldinmotion-relay:2.3
```

Then point the TLS proxy you already run at `127.0.0.1:8787`, forwarding WebSocket upgrades
([Behind a TLS proxy](../packages/relay-node/README.md#behind-a-tls-proxy)).

### On a LAN, without a certificate authority

The relay's LAN mode serves `wss://` with a self-signed certificate that clients pin, with no
proxy. It keeps the key and certificate next to the database, so in a container they live on the
volume. Bind the host's LAN address and set the URL to match:

```sh
docker run -d --name wim-relay --no-healthcheck -p 192.168.1.20:8787:8787 -v wim-relay:/data \
  --env-file relay.env -e WIM_HOST=0.0.0.0 -e WIM_RELAY_URLS=wss://192.168.1.20:8787 \
  ghcr.io/distronode-corporation/worldinmotion-relay:2.3 \
  node packages/relay-node/src/bin.ts --lan
docker logs wim-relay      # prints the TLS pin to pass with --tls <pin>
```

`--no-healthcheck` turns off the image's health check, which calls `/healthz` over plain HTTP and
so always fails against a LAN-mode relay. [LAN mode](../packages/relay-node/README.md#lan-mode)
says how clients use the pin.

## Check a fresh install in a container

To see the client work on a clean system, without touching your own devices or meshes:

```sh
docker run --rm -it node:22-slim sh -c 'npm install --global worldinmotion && wim --version && wim test'
```

`wim test` starts a relay inside its own process on loopback, makes throwaway devices, runs the
real commands on them (create, invite and join, trust, send, the offline queue, held messages,
rooms, a file, a lease, ask and reply, and more), prints one row per step and removes everything
at the end. It exits 0 only when every step passed.
