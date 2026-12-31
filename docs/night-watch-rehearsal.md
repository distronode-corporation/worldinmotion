# Rehearse Night Watch by phone

A checkout alert wakes the engineer at 3 AM. Can they find out who is affected, get
a second device to check a release, and stop retries for just that alert before going
back to sleep? The caller should be able to return and hear what changed.

Follow [setup and shutdown](night-watch-voice.md) first. No live or paid action is
required for the automated tests. Live rehearsal is a separate owner decision.

## What runs where

```mermaid
flowchart LR
  P[Caller] <-->|audio and keypad| T[Twilio ConversationRelay]
  T <-->|signed POST and WSS| H[Private voice host]
  O[Trusted human channel] -->|single use grants| H
  H <-->|filtered words and intent| M[Regional classifier]
  H <-->|one incident and persisted receipt| W[Night Watch]
  H <-->|fixed checks and observations| S[Isolated WIM sender]
  S <-->|encrypted tasks| R[Loopback relay]
  R <-->|signed results| A[North and South]
  H --> D[(Local receipts and checkpoints)]
  W --> F[Conventional fallback]
```

| Component | What it receives | Retention and boundaries |
| --- | --- | --- |
| Carrier and speech providers | Audio, numbers, DTMF, speech and synthesized replies | The app requests no recording. Verify provider logs, geography, retention, notices and deletion separately. Phone audio is outside the encrypted mesh. |
| Proxy and voice host | Signed forms, socket events and transient caller input | Disable request logs, tracing and body capture. No audio files or transcript history. PIN validity is 90 seconds. |
| Classifier | Allowed words in one final verified prompt | Use the loopback endpoint with retention disabled. No phone number, credentials, worker output or raw incident fields. |
| Night Watch | Its own alert state and a verified decision for one ID | Existing private state directory. The watcher owns its lifecycle. The judge host creates and removes its own temporary incident. |
| Local board | Person and scope, incident, decision, task receipt, owner, state and time | Purge after 24 hours or on reset. Separate cost records persist for replay protection. |
| Mesh | The task ID, question, opaque incident and a structured fact | Two disposable devices plus a coordinator. The relay sees routing metadata. Temporary device homes can contain task history until shutdown. |
| Metrics | Durations only | The benchmark prints aggregate values. The judge launcher discards metrics. Do not log caller words or worker responses. |

The example is for synthetic data only. A region string cannot prove a provider's
processing location. Deny unsupported routes, never silently switch providers, and
keep customer traffic on its existing path. Obtain separate approval for speech
processing and any new geography.

## Reproduce a known run

Use [revision e78c73c](https://github.com/distronode-corporation/worldinmotion/tree/e78c73c90e469e0e345fb363e44a7fbbbd7fcdf2)
as a source snapshot for this rehearsal. Use a clean directory. No global wim pairing
is involved.

```sh
git clone https://github.com/distronode-corporation/worldinmotion.git voice-check
cd voice-check
git switch --detach e78c73c90e469e0e345fb363e44a7fbbbd7fcdf2
npm ci
npm run typecheck
npx vitest run packages/nightwatch/test/voice packages/client/test/voice
node examples/voice/measure.ts
```

The synthetic journey in `packages/client/test/voice-journey.test.ts` verifies
the outbound alert, input during speech, a signed task and the watcher state on
disk. It rejects an old code on callback, then retrieves the completed result.
An invalid webhook must leave the second, conventional attempt eligible. The
inbound exercise uses a real HTTP and WebSocket listener on loopback. The tests
use synthetic identity, telemetry, model and telephony. Never infer real audio
quality or provider access from them.

### Timing

Targets for the rehearsal are p95 below 1.5 seconds from the final prompt to the
first application text, 1.8 seconds for a live evidence request, and 250 ms from
barge-in to audible silence on a handset. Measure that last target during the
authorized call. Keep end-of-speech to first audible reply separately.

On 2026-12-30, Linux x64, Node 24.19.0, one warm-up followed by ten paced impact
questions, two actual local workers, simulated classifier and no PSTN or audio,
the application measured the following milliseconds. Nearest-rank p95 is the
maximum with ten observations. Other repository tests were running on the host.

| Interval | Median | p95 |
| --- | ---: | ---: |
| Final prompt to first reply token | 313.963 | 492.951 |
| Two-worker evidence wait | 313.755 | 492.447 |
| Stub classifier | 0.112 | 0.241 |
| Local interrupt handling | 0.138 | 0.251 |

The last row measures local cancellation only. The script emits a synthetic
interrupt after each answer. Separate tests interrupt pending model work and
speech output. The measurements overlap, so do not add them. A rapid stress
run lost fresh evidence at turn 11, and an extended paced run at turn 16. Keep
normal relay and loop protections enabled. An unavailable check must be reported
as missing, never as a healthy service. Use the bounded scenario and reset
between judges.

### Synthetic speech check

The first rehearsal used an offline US English voice. It read the standalone
letter A in the introduction as an article. Both greetings now say “artificial
intelligence” in full. The agent menu gives a complete command using a unique
name, for example “investigate on North”.

For a timing check, render both greetings, the checkout summary, the impact,
agent list, task, decision and return-call exchanges, and goodbye. Use eSpeak NG
1.52.0, en-us at 155 words per minute. Filter at 300 and 3400 Hz, resample to
8 kHz mono and round-trip through G.711 μ-law. Fifteen synthetic utterances
including caller questions took about 61 seconds, with each greeting under
nine seconds. Allow separate time for dialing, private verification, pauses
and tool waits. A local fixed-phrase recognizer missed some turns, including
the spoken acknowledgment. Confirm intelligibility with people on the actual
route, and always try the star key after verification. Never send test audio
to the live decision path.

## Attended handset checklist

1. Confirm a dedicated demo account route, signed webhook, verified TLS origin,
   Console permissions, speech-provider settings and independent budget cutoff.
   Check consent for any recording. Keep private access details out of the video.
2. Confirm English (US) and the configured ConversationRelay default voice on a
   real phone. Note the actual voice and provider for the frozen build. Listen
   for a clear AI disclosure, “U T C”, “North”, “South” and severity. Try background
   noise, silence and a quick correction. Repeat, shorter summary and pound should
   recover a missed turn. A misunderstood key must leave the page active.
3. First try a wrong code and an early star. Neither should reveal the incident.
   Supply a fresh private code. Ask about impact while the introduction finishes.
   Ask for North. Check the receipt and eventual signed result separately.
4. Say “acknowledge this alert” or press star. Confirm one persisted
   acknowledgment. For an authorized outbound rehearsal, keep a second alert
   open and verify it still pages. Cut the connection during confirmation,
   check storage, then dial back with a new code. Do not claim retries stopped
   from a transfer, queued job or ended call.
5. Exercise the unavailable model and offline worker separately. Confirm the
   conventional retry in a mock provider first. Keep any live fallback scoped to
   a separately authorized destination. Never point the judge server at a pager.
6. Record the source SHA, provider configuration versions, outcomes, elapsed
   minutes, redacted receipt status, p50/p95 and actual billed amount privately.
   Teardown, repeat from a fresh judge, and verify the budget survives reset.

For a two-call budget example, 75 seconds and 45 seconds round up to three billed
minutes at a whole-minute rate. At a synthetic 20 cents per minute that is 60 cents.
The sample admission policy reserves two lots of three minutes, or 120 cents, before
provider extras. Replace both numbers with estimates approved for the actual route.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| HTTP 403 or immediate socket close | Confirm the exact public origin, port 443, POST form type, configured account and local number. Check the signing token and forwarding of the upgrade header. Regenerate an expired ticket with a new call. |
| No private details | Verify the operator issued a fresh code for this call and that workspace and region access remain enabled. |
| Only a short status | Check the loopback classifier, available workers and evidence age. A stale or conflicting response is not confirmation. |
| No confirmation | Read persisted state before retrying. Check the watcher lock and private directory. Never insert a decision file for a wake. |
| Immediate hang-up | Inspect the owner stop switch, concurrency, daily reservations and last attempt. Keep limits in place. |
| Local demo fails to bind | Check loopback support, port 8787, the private TTY and directory permissions. No phone credentials are needed for the automated suite. |

## What changed

The [pre-contest source](https://github.com/distronode-corporation/worldinmotion/tree/30d147fb89389e9a1377cd90b516b370dd2d0b22)
already contained the mesh, relay and agent packages. Subsequent work included
[ordinary Night Watch](night-watch.md), [workers](https://github.com/distronode-corporation/worldinmotion/pull/372)
and [human approvals](approvals.md). The voice work starts at
[the December 27 baseline](https://github.com/distronode-corporation/worldinmotion/tree/a6be740661d0b9af0aeff2596268b38dbb3ba307).
The new work adds ConversationRelay, an intent classifier, call-specific grants,
interruptible speech, a one-incident watcher commit, durable worker evidence,
callback, budget limits and a disposable judge mesh. Compare those changes against
the exact final submission SHA. The [Apache-2.0 license](../LICENSE) and [notice](../NOTICE)
are in the repository. No third-party audio, footage or model weights are included.
