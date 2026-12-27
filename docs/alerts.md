# Alerts (Alertmanager, Grafana, Sentry)

`wim alerts` receives alert webhooks from Prometheus Alertmanager, Grafana and Sentry and
delivers each alert group to a session or room as one end-to-end encrypted message (only the
alerts that pass its optional severity filter), so an agent sees an alert within seconds. Run it
as its own device on the machine that runs Alertmanager or Grafana, or on one that Sentry can
reach over HTTPS:

```
# One shell: the receiver, which runs until Ctrl-C.
export WIM_ALERTS_TOKEN="$(cat ~/.wim-alerts-token)" # the bearer token the sender presents
wim alerts serve --to '#alerts'                     # add --min-severity warning to skip info

# Another shell: a synthetic firing alert and its resolution, through that receiver.
export WIM_ALERTS_TOKEN="$(cat ~/.wim-alerts-token)"
wim alerts test
```

The token is made once and kept in a file only you can read ([packages/alerts](../packages/alerts/README.md)
shows how). The receiver listens on `127.0.0.1:9095`: `/alertmanager` and `/grafana` need the
bearer token, and `/sentry` (with `--sentry-secret-env`) checks Sentry's signature on every
request. It sends alert text as relayed external content, information only and never an
instruction, and withholds text that matches common credential formats (best effort, like the
[secret filter](security.md) on sends). Relayed text is held unless the
recipient's device trusts this one with `--relayed`; `wim alerts serve` names each recipient that
would hold its alerts when it starts. Configuration snippets for Alertmanager, Grafana and Sentry
are in [packages/alerts](../packages/alerts/README.md), and [docs/alerts-in-docker.md](alerts-in-docker.md)
runs it as a container beside Alertmanager.

## Reference

[packages/alerts](../packages/alerts/README.md) is the full reference:

- [Running it](../packages/alerts/README.md#running-it): the token file, and every flag of
  `wim alerts serve`.
- [Endpoints](../packages/alerts/README.md#endpoints): what each path takes and answers.
- [Alertmanager](../packages/alerts/README.md#alertmanager),
  [Grafana](../packages/alerts/README.md#grafana) and [Sentry](../packages/alerts/README.md#sentry):
  the sender's configuration.
- [What a message looks like](../packages/alerts/README.md#what-a-message-looks-like),
  [Severity](../packages/alerts/README.md#severity) and [Safety](../packages/alerts/README.md#safety).
- [Checking delivery](../packages/alerts/README.md#checking-delivery).

[alerts-in-docker.md](alerts-in-docker.md) runs the receiver as a container beside Alertmanager,
with a reverse proxy that exposes only the Sentry path.
