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
