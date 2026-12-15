# @worldinmotion/nightwatch

`wim night-watch`: your AI agents keep the night watch. It reads your alerts, sorts them by your
rules, lets an agent session judge the ones you want judged, and phones you (a real call you press
a key to acknowledge) only when it matters. The `wim` CLI wires this package in; the full guide is
[docs/night-watch.md](../../docs/night-watch.md).

```
wim night-watch run <config.json> [--once] [--dry-run]       the watcher
wim night-watch check <config.json> [--alerts <file.json>]   validate; classify sample alerts
wim night-watch status <config.json> [--json]                sources, open incidents, last page
wim night-watch escalate|demote|ack <config.json> <id>       decide an incident
wim night-watch pause <config.json> --for <length>|--until <HH:MM>   hold new pages (person only); resume ends it
wim night-watch snooze <config.json> <id> --for <length>     hold one alert's new pages (person only); unsnooze ends it
wim night-watch enable <config.json> [--session <address>]   grant the session its turn-start (person only)
wim night-watch disable <config.json> [--session <address>]  withdraw the grant (anyone)
wim night-watch units <config.json> --launchd|--systemd      print a service definition; never installs
wim night-watch service install|uninstall|status ...          install it as your own service (docs/night-watch.md)
wim night-watch preflight <config.json>                      resolve the secrets, check the numbers; no call, no SMS
wim night-watch test-call <config.json> [--dry-run] [--attempts N] [--summary <text>]
wim night-watch test-sms  <config.json> [--dry-run] [--summary <text>]
```

Exit codes: 0 done, 1 the provider refused, nobody acknowledged, or the incident is unknown, 2 a
usage, config or secret problem found before any provider request, 3 another `run` holds the
state directory's lock, 130 interrupted (a live call is hung up first).

## What is in the package

| file | what |
|---|---|
| `config.ts` | the strict JSON config: unknown keys, values out of range and bad matchers refused, every problem listed |
| `matchers.ts` | Prometheus label matchers and the first-match rules |
| `sources.ts` | Prometheus `/api/v1/alerts`, any JSON API by pointer, and an Alertmanager or Grafana webhook listener |
| `watch.ts` | the watcher: classes, dedupe, deadlines, decisions, schedules, the health ping |
| `escalate.ts` | the provider-independent wake loop: a provider's machine verdict, press window, redials, final SMS |
| `twilio.ts` | Twilio over REST, `fetch` injected |
| `local.ts` | the trusted local turn-start: the grant, the MAC'd drop, the session-side checks and the frame |
| `state.ts`, `files.ts`, `clock.ts`, `units.ts`, `secrets.ts` | state and lock, atomic files, time zones, service units, secret sources |
| `service.ts` | `service install\|uninstall\|status`: the user-level launch agent, systemd user unit or logon task, its plans, preview and escaping writers |

## How a call works

Each attempt posts inline TwiML, so no webhook server is needed, and asks for no answering
machine detection: synchronous detection holds the TwiML until it decides, so the person hears
silence, and it read people answering as machines (`machine_start`), whose calls were then hung up
unheard. Speech starts the moment the call is answered. A voicemail that answers may miss the
message or keep only its end: speech starts during the greeting, before recording does. The press
window ends that call. A person hears the message and the summary
twice (by design: the first time often lands while the phone is still on its way to an ear), then
"press star to acknowledge". Star leaves a one-person conference and the call goes on. A
conference reading `completed` while its call is still up is the acknowledgement. Hanging up
inside the conference ends both at once, so it never counts. Attempts start every
`intervalSeconds`. A refusal that cannot succeed on retry (a 4xx other than 429) stops the
redials. When no attempt was acknowledged, a final SMS goes out unless `finalSms` is false.

Press-to-acknowledge uses star, not a digit: a `<Gather>` posts digits only to an absolute
`action` URL, which needs a server. `<Dial hangupOnStar="true">` continues to the next verb with
no URL.

## Proving the phone path

Run these from a terminal before anything depends on night watch, with the real secrets:

1. `wim night-watch preflight <config>`: every secret resolves (shown by length and a salted HMAC prefix
   only), the credentials are accepted, the caller id and the SMS sender are on the account.
2. `wim night-watch test-call <config>`: answer, hang up without pressing star (the outcome is
   `hung-up` and it redials), then answer the second attempt and press star: `ACKNOWLEDGED`.
3. `wim night-watch test-sms <config>`: accepted is not delivered, so check the phone.
4. Answer a test call and say nothing: the message must start at once, with no silence first.

In some countries a text sender must be registered with the carriers first (in the US, an
unregistered long code is refused with Twilio error 30034); `test-sms` is where that shows.
