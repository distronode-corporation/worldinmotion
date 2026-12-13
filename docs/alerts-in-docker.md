# Run wim alerts in Docker

This guide runs [`wim alerts`](../packages/alerts/README.md) as a container next to
Prometheus Alertmanager in a Docker Compose stack, with Sentry's alerts coming in through a
reverse proxy. Each alert group arrives at one agent session or room as one end-to-end
encrypted message, marked as relayed text (information only, never an instruction).

It assumes you already have a mesh (`wim setup` on your own machine) and a Compose stack that
runs Alertmanager. Every name below (`wim-alerts`, `ops@laptop`, `alerts.example.com`, the
paths) is an example: use your own.

## Why a container, and why TLS

`wim alerts serve` listens on `127.0.0.1:9095` by default. That works when Alertmanager runs on
the same host, but not when Alertmanager is itself a container: the host's loopback is not
reachable from inside another container. So the receiver runs as a service on the Compose
network, where Alertmanager reaches it by its service name.

Listening beyond loopback needs TLS: `wim alerts serve` refuses a non-loopback `--listen`
without `--tls-cert` and `--tls-key`, because the bearer token would otherwise cross the
network in the clear. A self-signed certificate made once on the host is enough: Alertmanager
(and your reverse proxy, for Sentry) trust exactly that certificate.

## 1. Files on the host

Make these once, on the host that runs the stack, as root. Run `docker compose` as root too
(or as an account that can read these files): Compose reads `env_file` on the host, as the
account that runs it, before the container starts.

**The wim release.** The npm package `worldinmotion` is one self-contained file with no
dependencies. Fetch the tarball, check it against the integrity value you pinned, and unpack it:

```sh
V=1.2.1
# Pinned in your configuration, not fetched now: `npm view worldinmotion@1.2.1 dist.integrity`
# once, when you choose the version (or the release's npm page), pasted here in place of the
# placeholder. Until then the check below fails, as it should.
WANT='<the dist.integrity value of worldinmotion@1.2.1>'
curl -fsSLo /tmp/wim.tgz "https://registry.npmjs.org/worldinmotion/-/worldinmotion-$V.tgz"
HAVE="sha512-$(openssl dgst -sha512 -binary /tmp/wim.tgz | openssl base64 -A)"
[ "$HAVE" = "$WANT" ] || { echo "the tarball does not match the pinned integrity"; exit 1; }
install -d -m 0755 /opt/wim-alerts/wim
tar -xzf /tmp/wim.tgz -C /opt/wim-alerts/wim      # gives /opt/wim-alerts/wim/package/wim.mjs
```

Keep the version and the integrity value together in your own configuration, so an upgrade is
a change you make on purpose. Taking `WANT` from the registry at install time would check the
download against the same source that served it.

**The TLS pair.** A P-256 certificate whose name is the service name (`wim-alerts`), and
`127.0.0.1` for `wim alerts test` from inside the container. The key is readable by the
container's user only (uid 1000, the `node` user of the official Node image):

```sh
install -d -m 0755 /opt/wim-alerts/tls
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 825 \
  -subj /CN=wim-alerts -addext subjectAltName=DNS:wim-alerts,IP:127.0.0.1 \
  -addext basicConstraints=critical,CA:TRUE \
  -keyout /opt/wim-alerts/tls/key.pem -out /opt/wim-alerts/tls/cert.pem
chown 1000:1000 /opt/wim-alerts/tls/key.pem && chmod 0400 /opt/wim-alerts/tls/key.pem
chmod 0444 /opt/wim-alerts/tls/cert.pem
```

Make a new pair before it expires (`openssl x509 -checkend 2592000 -noout -in /opt/wim-alerts/tls/cert.pem` fails
when under 30 days remain), then recreate wim-alerts, Alertmanager and the proxy.

**The secrets.** The bearer token Alertmanager presents, in an env file only root reads, plus
Alertmanager's own copy of it as a file with no newline. The Sentry integration's client secret
joins the env file in step 5. The block makes a token only when there is none, so running it
again never changes a token Alertmanager already holds, and a failed `openssl` writes nothing:

```sh
install -d -m 0700 /opt/wim-alerts/secrets
[ -e /opt/wim-alerts/secrets/env ] || ( set -e; umask 077
  t="$(openssl rand -hex 32)"; [ "${#t}" = 64 ]
  printf 'WIM_ALERTS_TOKEN=%s\n' "$t" >/opt/wim-alerts/secrets/env.new
  printf '%s' "$t" >/opt/wim-alerts/secrets/alertmanager-token.new
  mv /opt/wim-alerts/secrets/alertmanager-token.new /opt/wim-alerts/secrets/alertmanager-token
  mv /opt/wim-alerts/secrets/env.new /opt/wim-alerts/secrets/env )
# Alertmanager reads its copy as its own user (65534, nobody, in the official image).
chown 65534 /opt/wim-alerts/secrets/alertmanager-token
```

Never print, echo or paste either value; they are never needed on a command line.

**The entrypoint** (`/opt/wim-alerts/run.sh`). Until the device has joined the mesh there is
nothing to serve, so it says so and waits instead of crash-looping under a restart policy. Every
flag is here, so this file is the record of what runs:

```sh
#!/bin/sh
set -eu
# A mesh counts once its mesh.json exists, as wim itself counts it: an interrupted join can
# leave meshes/<id>/ without one, which `alerts serve` would refuse on every restart.
set -- "$WIM_HOME"/meshes/*/mesh.json
if [ ! -f "$1" ]; then
  echo "wim-alerts: not joined yet; join the device, then restart this container"
  exec sleep infinity
fi
exec node /opt/wim/package/wim.mjs alerts serve \
  --to ops@laptop \
  --as alerts \
  --listen 0.0.0.0:9095 \
  --min-severity warning \
  --token-env WIM_ALERTS_TOKEN \
  --sentry-secret-env SENTRY_CLIENT_SECRET \
  --tls-cert /run/tls/cert.pem \
  --tls-key /run/tls/key.pem
```

`--to` is a session (`name@device`) or a room (`#alerts`). `wim alerts serve` refuses to start
when a variable it names is missing, so leave the `--sentry-secret-env` line out until step 5
has put `SENTRY_CLIENT_SECRET` in the env file (and for good if you do not use Sentry).

## 2. The Compose service

```yaml
services:
  wim-alerts:
    # Pin the image by digest (this is node:24.22.3-slim's multi-arch index); a moving tag
    # would change the image that holds the device's keys without you choosing it.
    image: node:24.22.3-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530
    restart: unless-stopped
    user: "1000:1000"
    read_only: true
    cap_drop: [ALL]
    security_opt: ["no-new-privileges:true"]
    command: [sh, /opt/wim-run/run.sh]
    environment:
      WIM_HOME: /home/node/wim
    env_file:
      - /opt/wim-alerts/secrets/env
    tmpfs:
      - /tmp
    volumes:
      - /opt/wim-alerts/wim:/opt/wim:ro
      - /opt/wim-alerts/run.sh:/opt/wim-run/run.sh:ro
      - /opt/wim-alerts/tls:/run/tls:ro
      - wim-alerts-home:/home/node      # the device's keys: keep this volume

volumes:
  wim-alerts-home:
```

- Node 22.18 or later is required; any official `node:*-slim` image from 22.18 on works. Read
  a new digest with `docker buildx imagetools inspect node:<tag>` when you move the pin.
- The `wim-alerts-home` volume holds the device's private keys. Losing it means joining again
  as a new device (and revoking the old one). Back it up like any other credential, or accept a
  re-join.
- The container needs outbound HTTPS to your relay and nothing else. It publishes no port:
  Alertmanager reaches it on the Compose network, and Sentry through your reverse proxy.
- If the host gives containers a cloud metadata endpoint (an instance identity), nothing here
  needs it: block it for this container like any other that does not.

## 3. Join the device

The receiver is its own device in the mesh, so that alert text never comes from one of your
agents' devices. With the stack up (the container logs `not joined yet`):

1. **On an admin device, in your own terminal:** `wim invite` (add `--exp 3h` if the next steps
   will take a while). Answer `y` to "Is the new device one of yours?" if it is. Move the code
   to the host yourself, never through an agent.
2. **On the host:** run the join in a one-off container of the same service, so the keys land
   in the same volume:

   ```sh
   docker compose run --rm --entrypoint node wim-alerts \
     /opt/wim/package/wim.mjs join <code> --name alerts-host
   ```

   It prints a comparison code and waits.
3. **On the admin device:** type the comparison code where `wim invite` asks for it, or, if
   `wim invite` is no longer running, `wim devices admit alerts-host <comparison code>`.
4. **On each recipient's device** (the device of the `--to` session, or of every member of the
   room): `wim devices trust alerts-host --relayed`. Without it the alerts are held there
   (`wim held list` shows them). This step is the person's, in their own terminal.
5. **On the host:** `docker compose restart wim-alerts`. Its log now starts with `alerts
   running as ...`, and names every recipient that would still hold its alerts, with the command
   to run there.

## 4. Alertmanager

Mount the token file and the certificate into Alertmanager:

```yaml
  alertmanager:
    volumes:
      - /opt/wim-alerts/secrets/alertmanager-token:/run/secrets/wim-token:ro
      - /opt/wim-alerts/tls/cert.pem:/run/secrets/wim-ca.pem:ro
```

and add a receiver and a route:

```yaml
route:
  receiver: email            # your existing default
  routes:
    # FIRST, with continue: true, so every route below still matches as before.
    - matchers: ['alertname!="Watchdog"']
      receiver: wim
      continue: true
    # ... your existing routes, unchanged ...
    # The catch-all: LAST. See the warning below.
    - receiver: email

receivers:
  - name: wim
    webhook_configs:
      - url: https://wim-alerts:9095/alertmanager
        send_resolved: true
        max_alerts: 20
        http_config:
          authorization:
            type: Bearer
            credentials_file: /run/secrets/wim-token
          tls_config:
            ca_file: /run/secrets/wim-ca.pem
            server_name: wim-alerts
```

> **Warning: the catch-all route is not optional.** Alertmanager sends an alert to the root
> route's receiver only when *no* child route matched it. The `wim` route above matches almost
> everything, so once you add it, every alert that used to reach your default receiver through
> the root goes to `wim` only, and your email (or pager) silently stops for those alerts. The
> last child route, `- receiver: <your default>` with no matchers, restores it. Check it
> before you reload, with your Alertmanager image's own `amtool`:
>
> ```sh
> amtool config routes test --config.file=alertmanager.yml alertname=Anything
> # want: wim,email      (without the catch-all: wim)
> ```
>
> The catch-all also matches anything that reaches it, including an alert an earlier route
> with its own `continue: true` already sent somewhere. If your routes use `continue: true`
> already, test those alerts too, and give the catch-all matchers (or move those routes) so
> they do not gain an extra notification.

Exclude your dead man's switch (`Watchdog` above) and any staging or silenced-by-design alerts
from the `wim` route. Leave severity filtering to `--min-severity`: an alert with no `severity`
label, or one wim does not recognise, is always sent, so a typo in a rule cannot make it go
quiet. Keep Alertmanager's own grouping and timing: wim adds no deduplication of its own.

A wim receiver that is down shows up as failed notifications for the `webhook` integration
(`alertmanager_notifications_failed_total`); alert on it through a path that does not depend on
wim.

## 5. Sentry

Sentry cannot send a bearer token; it signs each webhook body instead, and wim checks the
signature.

1. In Sentry: **Settings, Developer Settings, Custom Integrations, Create New Integration,
   Internal Integration.** Name it (for example "wim alerts"). Webhook URL: the public URL of
   your reverse proxy's Sentry path (step 6), for example
   `https://alerts.example.com/wim/sentry`. Turn on **Alert Action**. No permissions and no
   webhook subscriptions are needed.
2. Add the integration's **client secret** to the env file as `SENTRY_CLIENT_SECRET=...`
   (append it from your clipboard or password manager, never on a command line), add the
   `--sentry-secret-env SENTRY_CLIENT_SECRET` line to `run.sh`, then `docker compose up -d
   --force-recreate wim-alerts`. It is the HMAC-SHA256 key for the
   `Sentry-Hook-Signature` header: wim compares it in constant time before it parses the body
   and answers `401` to anything unsigned or wrongly signed. It must be a different value from
   the bearer token.
3. In **Alerts**, for each project: create an issue alert (a workflow in newer Sentry) with
   - trigger: **A new issue is created** OR **The issue changes state from resolved to
     unresolved** (first seen or regression),
   - environment: your production environment,
   - action: **Send a notification via** the integration from step 1,
   - action interval: as your existing "new issue" alerts (for example 30 minutes).

   Add the action to your existing rules instead if you prefer; a separate rule keeps your
   current notifications exactly as they are, and is removed on its own.
4. Use the rule's **Send Test Notification**: the recipient gets a message within seconds.

Sentry does not retry a webhook to an internal integration. wim keeps a Sentry alert the mesh
did not take and retries it every 30 seconds for up to a day, in memory (a restart loses it). A
replay of the same signed body is answered `alerts.duplicate` and not sent, within limits: the
memory holds at most 10,000 bodies for 24 hours, oldest dropped first, in the process only, so
a restart or that many newer alerts forgets a body, and a replay after that is delivered again.

## 6. The reverse proxy: expose only the Sentry path

Sentry posts from the internet, so one path needs to be public. **Only `/sentry`.** The
`/alertmanager` and `/grafana` paths accept the bearer token, and nothing outside the stack
needs them; keep them on the Compose network. Proxy one exact path, rewrite it to `/sentry`,
pass the headers through, and trust only the receiver's own certificate.

Caddy (mount the certificate at `/etc/caddy/wim-ca.pem`):

```caddyfile
alerts.example.com {
	handle /wim/sentry {
		request_body {
			max_size 4MB
		}
		rewrite * /sentry
		reverse_proxy https://wim-alerts:9095 {
			transport http {
				tls_trust_pool file /etc/caddy/wim-ca.pem
				tls_server_name wim-alerts
			}
		}
	}
	# ... everything else on this site ...
}
```

nginx:

```nginx
location = /wim/sentry {
    client_max_body_size 4m;
    proxy_pass https://wim-alerts:9095/sentry;
    proxy_ssl_trusted_certificate /etc/nginx/wim-ca.pem;
    proxy_ssl_verify on;
    proxy_ssl_name wim-alerts;
}
```

Use an exact match (`handle /wim/sentry`, `location =`), not a prefix, so no other path reaches
the receiver. The path is not a secret: the signature is the check. The public side needs TLS
of its own (Sentry posts over HTTPS only).

From outside, an unsigned request must get `401` from wim:

```sh
curl -s -o /dev/null -w '%{http_code}\n' -X POST -H 'Content-Type: application/json' \
  --data '{}' https://alerts.example.com/wim/sentry          # want: 401
```

## 7. Check it

From the host, through the receiver itself:

```sh
docker compose exec -e NODE_EXTRA_CA_CERTS=/run/tls/cert.pem wim-alerts \
  node /opt/wim/package/wim.mjs alerts test --url https://127.0.0.1:9095
```

It sends a synthetic firing alert (`WimAlertsTest`, critical, so it passes any filter) and its
resolution, and prints what the mesh said about each. `wim alerts test` sends the token only
over `https`, or `http` to a loopback address, so it never crosses the network in the clear: both should say `delivered`. If a
recipient holds them, `wim held list` on its device shows them, and step 3.4 is missing there.

Then fire a real Alertmanager alert (or use `amtool alert add` against a test route) and a
Sentry test notification, and read the messages at the recipient.

## Rotating and removing

- **Token:** follow [packages/alerts, rotation](../packages/alerts/README.md#running-it): stop
  wim-alerts, write the new value to both files, then RECREATE both containers (`docker compose
  up -d --force-recreate wim-alerts alertmanager`). A `restart` keeps the environment the
  container was created with, so wim-alerts would still hold the old token and answer
  Alertmanager's new one with `401`.
- **Sentry secret:** rotate it in the integration's settings, update the env file, recreate
  wim-alerts. Requests signed with the old secret get `401` from then on.
- **Removing:** drop the `wim` route and receiver (keep the catch-all if your routes need it),
  the proxy path and the Sentry rules or actions; stop the service; revoke the device from an
  admin device (`wim devices revoke alerts-host`); delete the volume and both secrets.
