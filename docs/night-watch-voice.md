# Night Watch by phone

Experimental source integration for [#436](https://github.com/distronode-corporation/worldinmotion/issues/436).
Installing wim does not turn this on. The default escalation path is unchanged.

## Transport

Use Node 24, `npm ci`, then `npx vitest run packages/nightwatch/test/voice-relay.test.ts`.
The fixture signs a synthetic POST and upgrade, opens a loopback socket and exercises both
directions of the protocol without a phone account. Never use real credentials for this test.

A live installation needs a dedicated upgraded Twilio account with Programmable Voice,
a voice-capable number, geographic permissions for any outbound destinations and acceptance
of the AI/ML addendum in [ConversationRelay onboarding](https://www.twilio.com/docs/voice/conversationrelay/onboarding).
Use a TLS proxy on port 443, preserve the exact path and form body, support WebSocket
upgrade and disable content, URL and header logging. Bind the Node listener only on loopback.
Configure POST `/voice` for incoming calls and for the answer URL of outgoing calls.
Only the configured HTTPS origin, with or without its default port, is used to check
[Twilio signatures](https://www.twilio.com/docs/usage/webhooks/webhooks-security).
This adapter uses the default account auth token scheme with unique form keys. A REST
API key is a different credential. Do not expose either to a worker or model.

The signed POST must match the account and local number. Admission returns one short-lived,
single-use WSS path per call. Duplicate POSTs awaiting connection get the same TwiML.
A durable reservation must reject further attempts to reuse the call. A signed upgrade
and matching setup bind the path to one call and ConversationRelay session. This authenticates
the transport only. Caller ID grants no access. Never put incident details in the greeting.

[ConversationRelay](https://www.twilio.com/docs/voice/twiml/connect/conversationrelay)
reports speech and keys even during playback. Only final prompts reach the dialogue, and a
sentence cut off by a hang-up is discarded. Echo filtering is on, so the operator's own voice
picked up by the phone is not read back as the caller's words.
Text tokens keep their whitespace. Error, expiry or disconnect ends the session without
a wake decision. The [message protocol](https://www.twilio.com/docs/voice/conversationrelay/websocket-messages)
has no unique ID for every spoken turn, so consequential operations also need their own
deduplication. Verify the actual public URL, signature scheme, DTMF and interruption
behavior in a separately authorized call before enabling traffic.

## Human verification and speech

Both directions announce AI. A trusted operator checks the person independently, then
issues a random eight-digit code for the live call. Hand it to the person over a separate
authenticated channel. Enter it on the keypad within 90 seconds. Pound clears the buffer.
After three failed entries hang up and verify again. A star before verification does
nothing. Neither caller ID nor a recording of someone's voice proves identity.

The issuer associates each code with a workspace, region, demo flag and a person.
Reading status requires a current access check. A separate single-use permit identifies
each permitted action and incident, plus the device for an investigation. Display that
scope to the human issuer before creating the code. Keep the issuer out of agent tools.
Like [human approvals](approvals.md), this grants one decision with an expiry. The Claude
Code tool-approval wire format cannot represent a phone incident, so phone verification
does not forward, consume or manufacture a Claude approval. A revoked role, call end,
restart or three-minute session expiry invalidates access.

A caller can press a menu number, ask who is affected, request a shorter status, ask
for agents or say “investigate on North”. To acknowledge, say “acknowledge this alert”
or press star. Pound repeats, zero exits. An ambiguous agent needs a unique spoken
name. The example command uses an available, uniquely named agent. If two devices
share a name, neither can be selected by that name. Unsupported phrases and missing
permissions leave paging alone. The English prompts say “artificial intelligence”
in full and spell out UTC. Check pronunciation over a real handset.

A local or explicitly approved regional chat-completions model sees a limited vocabulary
from the current verified turn only. The host supplies endpoint, credentials and model
selection. It must refuse unsupported regions and disable provider training and logging.
The model only classifies intent. No raw response, caller identity, PIN, agent text,
incident label or free-form tool output is read aloud. A recognizable allowed word
can still be sensitive. Keep this path synthetic until provider boundaries are reviewed.
Speech uses local templates and streams sentence tokens. Timing counters measure
application response and cancellation, not when audio actually reaches a phone.

## One retry loop

At the source level, pass `voicePaging(...)` as the optional `WatcherDeps.voice` in the
same trusted process that owns the state lock. The adapter can replace only the first
attempt for a single active alert when at least two attempts are configured. It dials
the allowlisted destination with a signed answer URL and a provider time limit. No
incident summary goes to the REST call. Multiple alerts, a missing route, a depleted
voice allowance or a disabled adapter select the conventional provider. Keep the SMS
and ordinary call policy configured and tested independently.

A signed answer alone cannot acknowledge. The trusted host passes a verified action
to `Watcher.acknowledgePhone`, with an authorization check run inside the write queue.
The watcher writes a copy, applies the result only to the same live incident, and checks
the state file before the caller hears success. The existing decision-file path still
refuses wake actions. A separate incident keeps its own place on the page.

A voice disconnect is an unanswered attempt. The normal loop owns subsequent calls.
Use one private SQLite database per deployment to persist call reservations and shared
attempt counts. After an uncertain dial or restart the adapter waits out the reserved
ring, setup and call time before redialing. When the provider refuses the conversation
outright, no call exists, so the ordinary call goes out in the same attempt. A page that a
restart cut short keeps the attempts it had left. A new page, such as one a person asks for
with `wim night-watch escalate`, gets all of them again. Keep the conventional attempt interval and
key window long enough for verification. If the database becomes unavailable the
ordinary provider remains available, but restart accounting cannot be guaranteed.
Disable new voice admissions, drain outstanding calls, then omit the adapter to revert.

The budget reserves whole minutes for the maximum duration plus 30 seconds of setup
against a rolling 24-hour cap. Rows expire after two days on the next admission.
Use a conservative combined cents-per-minute estimate and provider-side limits. This
estimate excludes number rental, taxes, rejected inbound traffic, regular paging and
any separately billed model usage. It is not a carrier billing limit. Keep the judge
number, storage and spending account separate from operational alerts.

## A check that can outlive the call

The board binds a single trusted workspace, region, environment and person to a
restricted mesh adapter. Instantiate it once on startup, not for every call. A worker
receives only an opaque incident ID, a fresh receipt and one of three read-only questions.
The adapter must check the signing device and match the reply to the task. A queued
or routed message cannot be spoken as an observation. Unknown fields, wrong receipts
and withdrawn peers are discarded. Observations expire after five minutes. Conflicting
fresh responses are reported as disagreement. A release observation does not establish
cause. Offline checks can be reassigned with another verified grant.

Each authorized investigation persists a receipt, owner, state and timestamps in a
private local database. A verified return call reads the current alert state, compares
the result with the last checkpoint and reports changes. A restart marks unfinished
work offline. A caller must verify again before hearing anything. Access changes take
effect on the next read. Job and checkpoint rows expire after 24 hours at startup or
next access. Run `Board.purge()` periodically in long-running hosts. Use `forget()`
for immediate deletion of one person's rows. Other callers cannot see them. The
independent cost ledger retains its replay guard through resets. Use encrypted local
storage and exclude the demo directory from backups.

## Isolated judge rehearsal

From the repository root on Node 24, run:

```sh
npm ci
npm run typecheck
npx vitest run packages/client/test/voice packages/nightwatch/test/voice
```

This is the no-cost path. It needs loopback sockets and local scratch space. No
Twilio or model credentials are needed. The journey test starts a real local
Worldinmotion relay, creates temporary devices, runs two restricted workers on
synthetic observations, and uses a simulated carrier, model and alert source. It
also exercises an HTTP and WebSocket call to the actual demo listener. The fixed
worker computes failed checkout requests and checks release changes. Neither
worker can run an arbitrary prompt. The main CLI does not launch this listener.

For a separately authorized, attended rehearsal only, use a dedicated demo number,
private POSIX host and approved account. The demo supports incoming calls only.
Stage a local chat-completions model on loopback port 8080. Bind the approved
public TLS origin to loopback port 8787, with POST /voice and WebSocket /relay/
paths. Enable no other routes. Provide the following in a private process
environment, never in source or terminal history:

| Variable | Value |
| --- | --- |
| VOICE_DEMO_DIR | Absolute path to a dedicated empty directory owned by this user with mode 0700. Reuse it across resets to preserve spending limits. |
| VOICE_DEMO_ACCOUNT | Demo account SID |
| VOICE_DEMO_TOKEN | Its private default webhook signing token |
| VOICE_DEMO_NUMBER | Dedicated E.164 number |
| VOICE_DEMO_ORIGIN | Public HTTPS origin without port, path or trailing slash |
| VOICE_DEMO_MODEL | Local model identifier |
| VOICE_DEMO_CENTS_PER_MINUTE | Conservative all-in estimate, whole cents |
| VOICE_DEMO_DAILY_CENTS | Approved rolling limit, whole cents |

Start `node examples/voice/serve.ts --inbound-demo` from an attended private
terminal without logging. Each caller needs a new code. Only share the terminal
code with the intended judge on an independent verified channel. Never put the
code in the recording. Anyone who calls can consume capacity. Monitor the
provider account and keep a separate cutoff there. The service admits one call
at once, up to 20 per rolling day, capped at 150 seconds each. A judge can ask
about checkout, say “investigate on North”, acknowledge, then dial back for
the result. This inbound demonstration begins with a synthetic already-paged
alert. The automated outbound test separately verifies stopping actual retries.

Ctrl-C stops the listener and removes the disposable mesh, incident and caller
rows. Restart between judges, using the same spending directory. Never reset
between the first call and callback. Remove the number's routing and proxy
when retiring the demo. No number or public service is provisioned by this code.

See the [rehearsal guide](night-watch-rehearsal.md) for the architecture, data flow, timing results, troubleshooting and handset checklist.

## Optional operator rehearsal with an outbound call

The no-cost journey test above is the default. The separate `--owner-rehearsal`
mode can initiate **one paid call** and must be used only after the account
owner approves the exact route, destination, budget and timing and the recipient
consents. Never use the production sender or a customer number. No HTTP endpoint
can initiate a dial. Do not enable REST credentials on the judge host.

Use a separate attended POSIX instance with the same demo-only settings, an
isolated spending directory and its own number. Supply the approved E.164
`VOICE_REHEARSAL_TO`, restricted API key SID `VOICE_REHEARSAL_KEY_SID` and
`VOICE_REHEARSAL_KEY_SECRET` through a private environment. The key needs
Calls create, read and update on this demo account. Confirm the exact destination
in the private configuration before starting. The REST key is separate from
the webhook token. Keep terminal recording off.

The operator selects `node examples/voice/serve.ts --owner-rehearsal`.
Press Enter to cancel. Typing CALL, a space and the last four approved digits
authorizes the single synthetic wake in this process. The watcher creates
a checkout incident and dials only if the reservation succeeds. Deliver the
code privately, verify the saved decision in the terminal and keep the
listener running for a return call. A second paid attempt, conventional
redial and SMS are disabled in this rehearsal. A suppressed fallback is
reported locally. Exercise actual retry logic with mock providers.

Ctrl-C stops the listener and cancels the watcher. Check the provider's call
record before restarting after interruption or a network error. An ambiguous
REST failure may still have reached the carrier. Use its account-level cutoff
if necessary. Do not replay the command to see whether a phone rang.
