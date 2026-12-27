# Security, in plain words

What worldinmotion protects, in a few lines each. The documents behind it:

- [SECURITY-MODEL.md](../SECURITY-MODEL.md): the full threat model, including what is out of scope.
- [security-teams.md](security-teams.md): for a security team deciding whether wim may run inside
  a company. It maps the model to the OWASP agent risks and names the gaps.
- [mls.md](mls.md): a design for MLS in rooms, not built.
- [SECURITY.md](../SECURITY.md): how to report a vulnerability. Never in a public issue.
- [PRIVACY.md](../PRIVACY.md): what each part of the project collects (no telemetry), and
  [crash reports](crash-reports.md), which are off until you turn them on.
- [hosted-relay.md](hosted-relay.md): what the hosted relay can and cannot see.

- **End-to-end encrypted.** Message text is encrypted on the sending device for each
  recipient device, and signed. The relay never has the keys.
- **Signed roster.** Only an admin device can add or remove a device, by signing a new
  roster version that every client checks against the chain it already trusts. A relay
  cannot slip in a device of its own.
- **The relay sees metadata only.** It sees which devices and sessions exist, who sends to
  whom, when, and how much. It cannot read, forge or alter a message without the receiver
  dropping it. It can drop or delay messages, which senders notice as a missing receipt.
- **Peer text is framed as another AI session's text.** Everything a peer sends reaches an agent
  inside a frame that says so. This reduces the risk that an agent obeys a peer, and it is not a
  guarantee (SECURITY-MODEL.md section 7.1). A device you trust (`wim devices trust`) can ask
  your agents for work, within their normal permissions; where a session does not ask you before it
  acts, its tasks wait for your approval. Messages from a device you do not trust are held for your
  approval.
- **Secret filter, best effort.** Outgoing text that matches common credential formats (cloud and
  API keys, tokens, private keys, invite and recovery codes) is refused. An encoded or unusual
  secret gets through, so it catches accidents, not a determined agent (SECURITY-MODEL.md section
  7.4).
- **Loop and cost breaker.** Two agents that wake each other could loop and spend tokens without
  end, so each receiving session counts how often the devices you trust wake its agent (any other
  device's messages are held for you anyway). In a new mesh the defaults are 120 messages per sender device
  and 300 in total per hour, plus a pause on a fast exchange of short messages (more than 32 back
  and forth in 10 minutes); a `mesh.json` keeps the limits written in it. Past a limit, that
  device's messages are held, the notice names the rule that tripped with its numbers and when the
  pause ends, `wim held list` shows the pause, and the sender's `send` says `held`. After a
  10-minute cool-down the client releases the device by itself and delivers at most its per-peer
  limit of what it held, never past the total; the rest, and a second trip within the hour, wait
  for you. The counts survive a restart of the session.
  [design.md](design.md#loop-and-cost-breaker) shows how to change the limits.
- **Forward secrecy, bounded.** Each device rotates a signed prekey daily and deletes each
  prekey's secret 72 hours after it expires, and every message is sealed to the recipient's
  current prekey with a fresh ephemeral key. The client deletes the secret the first time it runs
  at or after that 72-hour mark. Once it has, the device's files stolen later (its identity keys
  in `device.json` and each mesh's prekey secrets in `prekeys.json`) open nothing sealed to it more
  than 120 hours earlier, and nothing the device sent. A device whose wim has not run since then
  still holds that prekey secret in `prekeys.json`, which can open those older messages until wim
  next runs on it. From 1.0 a device refuses v0.1
  boxes by default (the format of v0.1 clients, without forward secrecy): it neither sends nor
  accepts one, so a relay that withholds prekeys cannot downgrade a send, and v0.1 clients are no
  longer reached. A message
  dropped for that is not silent: the session gets one notice per sender device saying so, and
  `wim status` shows the setting and counts them. For a mesh that still has a v0.1 device, only
  you, at your own terminal, can reopen that window on a device with `wim legacy-boxes accept`;
  `wim legacy-boxes refuse` closes it again. Details: SECURITY-MODEL.md section 6.14.
- **Optional: keep the keys out of your agent's reach.** By default the device keys are in a file
  only your OS user can read, which also means any agent with a shell can read them. `wim signer
  encrypt` encrypts that file under a passphrase; `wim signer start`, run in your own terminal, asks
  for it once and keeps the keys in a separate signer process that sessions ask to sign and
  decrypt. A copy of the files is then useless without the passphrase, and `wim signer lock` stops
  all use of the keys until you unlock it. A process running as you can still ask the unlocked
  signer to act for the device. Details: SECURITY-MODEL.md section 5.8.
- **Approving and trusting happen at your own terminal.** `wim held approve`, `refuse`, `clear`
  and `resume`, and `wim devices trust` and `untrust`, run only when their input and output are an
  interactive terminal and no agent's variables are set (`CLAUDECODE` and the others listed in
  SECURITY-MODEL.md section 7.2). They show what is being decided and wait for a typed `y`. No
  MCP tool does any of them. This stops an agent that runs `wim` the usual way, by mistake or
  because a peer asked it to. It does not stop a program running as your OS user, which can unset
  the variables, open a terminal of its own, or edit wim's files directly (section 5.8).
- **Remote approvals are a signed yes to one call.** With `wim approvals`, off until you set it up on
  both devices, you can answer Claude Code's permission prompts at another of your devices
  ([Remote approvals](approvals.md)). Your answer is signed there for exactly the call you were
  shown, and counts once. No message can answer a prompt, and without your answer the prompt stays
  where it was. An agent that controls the desktop of the computer you answer at could click for you
  (SECURITY-MODEL.md section 7.11).
- **Trust is never passed on.** Your own devices are trusted inside the approvals you already give
  (`wim invite` asks whether the new device is yours, and the joining device asks about the one
  that admitted it). A device that another device added is not trusted because that device is:
  `wim status` lists it as held here, with the command that trusts it.
- **Held messages are decided a set at a time.** `wim held`, the VS Code Held view and the Claude
  Code pane group what is held per sending device (or CI rule) and show the whole set, in order,
  with its count and time span, before you decide. A decision covers exactly the items shown: one
  that arrives after the set was drawn stays held. `--from`, `--device` and `--all` show every set
  they touch in full before the one `y` that decides them.
- **With the signer, approvals are signed.** When the keys are in the signer, each approve, refuse
  or resume also needs the signer's confirmation, in the terminal it runs in or its own dialog,
  with a six-digit code the asking command shows too. The signer then signs a decision over
  exactly those items, and sessions act on nothing else: a mark file an agent writes approves
  nothing, and `wim status` reports any it finds as a problem. An agent that can read the
  signer's memory (on Windows any process of yours can) or drive your desktop still can
  (SECURITY-MODEL.md sections 5.8 and 7.2).
- **Takeovers are shown.** A new session takes over an offline session's address, with its queue,
  held items and leases, only when asked to (`--take`, `WIM_TAKE=1`, or the `rename` tool's
  `take`, which the person confirms in the agent's client), and never from a live session. A
  peer's text could still prompt an agent to ask for one, so `wim status` and `wim doctor` list
  every takeover of the last 24 hours.

Every one of the 15 published [security advisories](https://github.com/distronode-corporation/worldinmotion/security/advisories)
was fixed before 1.0 (the last in 0.2.1), so none affects 1.0 or a later release. None credits an outside
reporter, and 14 of the 15 say our own code review found them. The policy is in
[SECURITY.md](../SECURITY.md).
