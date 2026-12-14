# @worldinmotion/nightwatch

`wim night-watch`: alert-driven wake calls and texts for worldinmotion. This package holds the
phone path: a strict JSON config, secrets by name, a provider-independent wake loop and Twilio as
the first provider. The `wim` CLI wires it in.

```
wim night-watch preflight <config.json>                 # resolve the secrets, check the numbers; no call, no SMS
wim night-watch test-call <config.json> [--dry-run] [--attempts N] [--summary <text>]
wim night-watch test-sms  <config.json> [--dry-run] [--summary <text>]
```

Exit codes: 0 done (acknowledged, accepted, or preflight passed), 1 the provider refused or no
attempt was acknowledged, 2 a usage, config or secret problem found before any provider request,
130 interrupted (the live call is hung up first).

## Config

```json
{
  "v": 1,
  "secrets": [{ "source": "env" }, { "source": "gsm", "project": "my-project" }],
  "phone": {
    "provider": "twilio",
    "toSecret": "ONCALL_PHONE",
    "from": "+15555550199",
    "credentials": { "accountSid": "TWILIO_ACCOUNT_SID", "keySid": "TWILIO_API_KEY_SID", "keySecret": "TWILIO_API_KEY_SECRET" },
    "message": "Night watch alert. Get to a computer.",
    "call": { "attempts": 20, "intervalSeconds": 120, "ringSeconds": 45, "pressWindowSeconds": 120, "amdTimeoutSeconds": 15, "finalSms": true }
  },
  "classes": {
    "wake": { "channel": "both" },
    "agent-confirm": { "channel": "sms", "quietChannel": "call", "ackWindowMinutes": 10 },
    "morning": { "channel": "session" }
  }
}
```

The file names secrets; it never holds them. Each name is looked up in the `secrets` sources in
order: `env` reads the environment variable of that name (or `prefix` + name), and `gsm` runs
`gcloud secrets versions access latest` for it, so your own gcloud login decides access. A value
is never printed: logs show its length and a sha256 prefix. The destination number is a secret
too, because a phone number is personal data.

An unknown key, a value out of range or a missing block is refused, every problem listed by path,
before any secret is read.

## How a call works

Each attempt posts inline TwiML with synchronous answering machine detection, so no webhook
server is needed. A machine answer is hung up at once. A person hears the message and the summary
twice, then "press star to acknowledge". Star leaves a one-person conference and the call goes
on. A conference reading `completed` while its call is still up is the acknowledgement. Hanging up
inside the conference ends both at once, so it never counts. Attempts start every
`intervalSeconds`. A refusal that cannot succeed on retry (a 4xx other than 429) stops the
redials. When no attempt was acknowledged, a final SMS goes out unless `finalSms` is false.

Press-to-acknowledge uses star, not a digit: a `<Gather>` posts digits only to an absolute
`action` URL, which needs a server. `<Dial hangupOnStar="true">` continues to the next verb with
no URL.
