# Changelog


All notable changes to this project are documented in this file.


The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this
project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).


Release workflow note: `.github/workflows/release.yml` extracts the section for a tag out
of this file and uses it verbatim as the GitHub Release body. The extraction is
index-based on the `## [x.y.z]` heading and stops at the next such heading or at the first
line beginning with `[`, so keep the link definitions at the bottom and do not start a
body line with a bracket.


## [Unreleased]


### Changed


- **The VS Code extension's Mesh view** lists each device's offline sessions under one collapsed
  **Offline (n)** row, so the live ones stand out, and leaves out an offline session not seen for
  more than `worldinmotion.hideOfflineAfterDays` days (default 7, 0 keeps every one); this
  window's own session is always listed. Nothing is deleted: Open Thread still shows its history. A session's hover says when it was last seen
  (#276).
- **A session name used on two devices** is flagged in the Mesh view ("name also on <device>")
  when the view lists both sessions,
  and a send to a bare name, which `wim` has always refused, now names the session it could mean,
  or every session that carries the name when there are several (#276).


### Fixed


- **The Claude Code plugin** no longer says "submitted turns never started" for mesh messages the
  engine delivered into the running turn (or into its own turn, reworded by a hook): such a submit
  is logged as delivered, and the warning is kept for a submit after which no turn ran at all
  (#276).
- **The VS Code extension's unread count** clears for a message that arrives while the Activity
  view, or a thread with its sender, is showing; before, it stayed until the view was hidden and
  shown again (#276).
- `wim alerts` no longer renders `<untitled>` for a Sentry issue alert whose event has no
  title: the line falls back to the culprit, then to the exception or message from the
  event's metadata, then to `(no title)` (#273).


### Documentation


- Run wim alerts in Docker ([docs/alerts-in-docker.md](docs/alerts-in-docker.md)): a container
  beside a containerised Alertmanager, with TLS on the Compose network, the device join, the
  Alertmanager route (and the catch-all route it needs), Sentry's internal integration and a
  reverse proxy that exposes only the Sentry path.


## [1.2.0] - 2026-12-08


1.2.0 brings alerts into the mesh. `wim alerts` receives the alert webhooks that Prometheus
Alertmanager, Grafana and Sentry already send, and delivers each alert to an agent session or
room within seconds, end-to-end encrypted and marked as relayed external text, so an agent can
check an alert and fix it or raise it to a person without anyone writing glue.


### Added


- **`wim alerts serve`** receives Alertmanager's webhook (version 4) on `/alertmanager` and
  Grafana's webhook contact point on `/grafana`, and sends each alert group to a session or room as
  one message: its firing and resolved alerts, each with its name, severity, key labels, summary,
  description, times and link, at most 20 alerts and 16 KiB. `--min-severity` filters per alert,
  and an alert whose severity it does not know always passes. Every Alertmanager and Grafana
  request needs a bearer token, compared in constant time and never logged, and the receiver
  listens on loopback unless it has a TLS certificate. Alert text is relayed external content:
  information only, never an instruction, and text that matches common credential formats is
  withheld (best effort, like the secret filter on sends). A message no recipient accepted is
  answered `502`, so Alertmanager and Grafana retry it. `wim alerts test` sends a synthetic firing
  alert and its resolution through the running receiver, and `serve` names at start each recipient
