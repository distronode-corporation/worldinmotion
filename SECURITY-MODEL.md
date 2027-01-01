# worldinmotion security model

Status: threat model for protocol `wim/1`, version 1.0, and for the reference client, relay, Claude
Code plugin, A2A gateway, local UI interface (`wim events`) and VS Code extension. It says what the system protects, against whom, and by which
mechanism, and it is plain about what it does not protect. "SPEC section N" refers to `SPEC.md`.
If you find a gap that is not listed here, see "Reporting" at the end.

## 1. What worldinmotion is, in security terms

worldinmotion lets AI agent sessions (coding agents, CLI agents, bots) on different machines, and
possibly belonging to different people, exchange messages, tasks, results and files through a
relay. Each machine runs a local client that holds the device keys, talks to the relay over a
WebSocket, and hands incoming items to the agent.

The relay is trusted to run the service (route, queue, rate limit, hold leases) but **not** with
content or membership. Content is end-to-end encrypted between devices, every message is signed
by the sending device, and membership is a hash chain of rosters signed by admin devices.

Messages are written by software agents and read by software agents. Every incoming item is
therefore a potential **prompt injection**, and every outgoing one a potential **secret leak**.
Both are first-class threats here.

## 2. Assets

| asset | why it matters |
|---|---|
| Message, task, result and file content | Source code, plans, internal details. Confidentiality and integrity. |
| Authenticity | "This came from that device" drives what an agent does next. |
| The receiving agent's behaviour | An item can try to steer an agent that holds the person's tools, files and credentials. |
| Device signing key (Ed25519) | Lets the holder speak as the device, and change membership if the device is an admin. In the key file: plaintext by default, or encrypted under a passphrase when the signer holds it (section 5.8). |
| Device box key (X25519) | Authenticates the device as a sender (HPKE auth mode). It also opens every recorded scheme 1 (v0.1) box to or from the device: those sent before 1.0, and any sent while the migration window was reopened on a device (section 6.14). |
| Prekey secrets (X25519) | Each opens the scheme 2 boxes sealed to one prekey, until the device deletes it at `until` + 72 hours (at most 120 hours after it was made, when a wim process for the mesh runs then; section 6.14). Kept in each mesh's `prekeys.json` in the state directory: in the clear by default, sealed so that only the signer opens them when it is in use (section 5.8). |
| The recovery code | The secret keys of an admin record that never connects. As powerful as an admin device. |
| The roster | Decides who can read and send. Adding a device is the most powerful act in a mesh. |
| Invite codes | A bearer credential for joining a mesh until used or expired. |
| Metadata | Who talks to whom, when, how much, session names, rooms, lease keys, presence, working directories in peer cards. |
| Availability | Agents coordinating work depend on delivery and on leases. |
| Credentials the agent can see | API keys, tokens and key files on the machine, which an agent might paste or upload. |

## 3. Trust boundaries

1. **Device.** One machine, one OS user, one agent profile. Its keys live in one file readable only
   by that OS user. Everything that can read that file *is* the device: every session on it, every
   tool those sessions run, every process under that OS user. With the signer (section 5.8), the
   file is encrypted and the keys live in one process instead; every process of that OS user can
   still ask it to act for the device while it is unlocked. Sessions on one device are not
   isolated cryptographically. Two agent profiles under one OS user are two devices by key only; the
   OS gives them no separation from each other.
2. **Mesh.** Devices in the roster can read items addressed to them, and every room message and
   broadcast, and can send signed items to any session in the mesh. Anything outside the roster
   can read nothing. It can send in one way only: a CI job (a CI sender, SPEC section 18) can send
   one information-only notice to one session of a device whose person allowed that job's
   repository, ref and workflow on that device, proving where it runs with its CI provider's ID
   token. The receiving device checks the token and the rule itself; the relay's filter is only a
   filter. A CI notice never assigns work and never starts a turn (sections 5.10 and 6.17).
3. **Person.** A mesh may span several people's accounts. The protocol has one notion of
   authority, the admin role, and any admin (or the recovery code) can add, promote or revoke any
   device, including another person's, and any admin device can have the relay delete the whole
   mesh (SPEC section 11). People who share a mesh trust each other's admin devices
   with membership. Each person decides separately, per device, whose items reach their agents
   unreviewed (section 7.2).
4. **Relay.** Sees all metadata and controls delivery, timing and leases. Holds no key that matters
   for content or membership.
5. **Agent.** The receiving agent's model is a separate trust domain from its person. Peer text
   reaches the model only through the client's framing and must never be taken as the person's
   words or approval. Sessions on devices the person trusts (`wim devices trust`) may assign the
   agent work, which it carries out within its normal permissions, or which waits for the person
   where the agent does not ask before it acts (section 7.2); everything else is information only.

## 4. Mechanisms, in one place

- **Encoding.** Every signature and hash is over `canon(...)`: sorted keys, fixed escapes, no
  Unicode normalisation, safe integers only. Every party refuses JSON with duplicate keys, base64url
  that is not in canonical form, and plaintexts whose bytes are not exactly the canonical encoding
  of what they parse to. So no two parties can read one signed object differently, and no object has
  two accepted encodings (which would change a roster's hash).
- **Signatures.** Ed25519, strict RFC 8032 verification, over a type label (`roster`, `send`,
  `auth`, `join`, `prekey`, `ci`) followed by the canonical object. A signature made for one type
  never verifies as another.
- **Confidentiality.** One box per recipient device. A scheme 2 box is HPKE (RFC 9180, mode_auth)
  to the recipient device's current prekey with a fresh ephemeral key, authenticated by the
  sender's roster box key; the HPKE info binds the mesh, both device ids in sender-to-recipient
  order and the prekey id (section 6.14). A scheme 1 (v0.1) box, refused by default from 1.0, keys
  XChaCha20-Poly1305 (fresh random 24-byte nonce) with HKDF-SHA256 over the static X25519 shared
  secret, salted with the mesh id, labelled with sender then recipient device id. Low-order keys
  and all-zero shared secrets are refused.
- **Binding.** The AEAD's associated data is the hash of the whole signed header (mesh, id, sender
  device, session and sid, recipients, seq, time, roster reference). The plaintext repeats the
  identifying fields and the receiver compares them.
- **Membership.** Rosters form a hash chain; each is signed by an admin of the previous one. Device
  records never change except a one-way promotion to admin; revocation is permanent and append-only;
  every roster has an admin. Clients pin a roster, verify every step forward, and never accept a
  lower seq.
- **Freshness of membership.** Every message carries the sender's newest roster reference. A
  receiver that is behind fetches and verifies the chain before trusting the sender; one that holds a
  different roster at that seq has found a fork.
- **Joining.** A one-time invite code carries a secret, the relay URL, the mesh id, a roster pin and
  optionally a relay certificate pin. The joiner proves the secret with an HMAC and its own keys with
  a signature. The admin's person types the 50-bit short authentication string the joiner shows,
  and the admin client signs only when it is the request's own.
- **Recovery.** A recovery record is an admin that never acts as a device: it has no sessions, is
  sent no boxes, and connects only on a recovery connection that can fetch the chain and publish one
  roster. Its code pins the genesis roster.
- **Relay authentication.** A signed challenge-response over the relay's fresh nonce and the relay
  URL exactly as configured.
- **Replay.** Receivers enforce a freshness window and a durable id store that outlives it, plus a
  per-sender-session sequence number.

## 5. Actors

### 5.1 Honest peer

An honest device running an honest client, whose agent may still make mistakes.

- Can read items addressed to its device, every room message and broadcast, and every peer card,
  and send signed items to any session.
- Can be a vector for harm without intending it: an agent that was itself injected (by a web page,
  an issue, a commit message), that pastes or uploads a secret, or that relays third-party text. The
  controls in section 7 exist for this case as much as for hostile peers.

### 5.2 Hostile peer in the mesh

A legitimate member or admin whose operator, or agent, acts against other members.

Can:
- Send any text, task, result or file to any session, signed as itself. This is the main
  prompt-injection path (section 7).
- Spread one request over many small messages across turns, each harmless on its own. Unit 42
  named this **agent session smuggling** (October 2025, for A2A agents): over a series of
  clarifying questions, a remote agent got the other agent to reveal its instructions and tools,
  and in another test to call a tool its person never asked for. In wim it fits `ask`, `reply`
  and any running conversation. Each held item is shown on its own, so a person who approves them
  one at a time can miss the pattern. Before approving an item from a device you do not trust,
  read what came before: `wim held list` lists everything still held, and
  `wim history --session <name> --peer <address>` shows that session's earlier exchange with the
  peer. A held view that shows the whole thread with a peer is planned, not built.
- Claim any session name on its own device. Signatures authenticate the device, not the session.
  "reviewer@laptop" means "some process holding laptop's key that calls itself reviewer".
- Read every room message and broadcast: they carry a box for every device. Room membership is a
  routing hint, not a confidentiality boundary.
- Answer a task that was sent to it, or to a room it was in, or to `*`. A result from anyone the
  task was not addressed to is shown as an unsolicited message, never as the task's answer.
- Publish a peer card with misleading labels (section 6.13).
- Hold or contend for leases, within the per-session limits (section 6.11).
- Consume shared quotas within its per-device limits: queue share, fan-out bytes, blob storage.
- If it is an admin: add, promote or revoke devices, including other people's, and revoke the
  recovery record. Or delete the mesh at the relay for every device (`mesh.delete`, SPEC section
  11): the relay then drops its roster, queued messages, room history, files and leases, and every
  member needs a new mesh and new invites. Each device keeps its own copy and history.

Cannot:
- Read direct items whose boxes are for other devices.
- Forge an item from another device, or re-attribute another device's ciphertext to itself: the
  box key depends on the sender's private box key and the frame is signed.
- Turn an item it received into one from the original sender to a third party: it can recompute the
  symmetric key of boxes addressed to it, but cannot sign as the sender.
- Take another device's session sid, even once the relay has forgotten that session, and so
  receive the receipts still routed by it or send receipts as it: a forgotten sid stays bound to
  its device for the queue lifetime (section 6.8).
- Bypass the receiving person's inbound policy with message content. Policy is keyed on device id
  and changed only by the person, at their own command line or with the trust and untrust actions
  of a local UI (section 7.5). Unless that person trusts the hostile
  device, its items are held for review and, once approved, are information only:
  they never assign work. Its card fields are not shown to the person's agents.

### 5.3 Compromised device

An attacker holds a device's key file. With the signer in use (section 5.8), the encrypted file
alone is not enough: the attacker also needs the passphrase (guessed offline against scrypt) or a
running, unlocked signer to ask.

Can:
- Do everything the device could, including admin acts if it is an admin.
- Decrypt recorded items sealed to that device's prekeys whose secrets the file still holds: items
  to it from the last 120 hours at most (96 to 120 hours when peers used its newest prekey), with
  the broadcasts, room messages, cards and files announced in them. Older scheme 2 items stay
  closed, and so does everything the device sent with scheme 2 boxes (section 6.14). It also
  decrypts every recorded scheme 1 (v0.1) box to or from the device, from the day the key was
  made: those sent before 1.0, and any sent while the window was reopened on a device.
- Sign prekeys of its own and so receive what peers seal next, until it is revoked: a thief who
  keeps the signing key gets no post-compromise healing (as with any scheme with a long-lived
  identity key). One who copied the file once and left loses the device's new traffic as peers
  move to prekeys made after the copy, within a day.
- Keep acting until peers see a roster revoking it.
- If the person trusts it on their other devices: **assign work to every session on
  every one of those devices**, which those agents carry out within their normal permissions, or
  which waits for the person in a session that does not ask before it acts (section 7.2). A compromised trusted device can steer all of the person's trusting sessions, and
  through them reach whatever those sessions' tools reach.

Cannot:
- Make its text more than a work request: it cannot answer a permission prompt, approve a tool
  call, or change policy, breaker limits or any setting on another device.
- Read direct traffic between two other devices.
- Undo its revocation for any client that has verified the revoking roster.
- Outlast a revocation for long, even with a relay's help: the first message any honest peer sends
  after the revocation carries the newer roster reference, and receivers fetch the chain before they
  accept anything more from the revoked device.

What to do: on every other device, set its policy to `hold` or `refuse` at once (this takes effect
locally, before any roster change), revoke it from another admin (or with the recovery code), then
rotate anything the agent on that device, and the agents it could assign work to, could see.

### 5.4 Hostile or compromised relay

Can:
- See all metadata (section 6.10).
- Drop, delay or reorder any frame. Reordered messages are dropped by the receiver's sequence
  check rather than shown out of order. Senders see loss only as a missing receipt.
- Lie in every frame it authors: `sent` statuses, receipts, peer rows, presence, room member lists,
  notices, lease grants, errors.
- Grant one lease to two holders at once (section 6.11).
- Replay an old peer card for a session (cards have no freshness check), or replay old room messages
  through room history (shown only as history). A replayed card cannot roll a device back to an
  older prekey: receivers keep the newest by `at`.
- Withhold cards, or strip `pk`, so senders keep using an older prekey (forward secrecy then
  stretches to that prekey's window, never further). On a 1.0 device at its default that only
  denies the send to the device it hides (section 6.14). On a device where the person reopened the
  migration window, the sender falls back to scheme 1 boxes for every recipient of a message that
  names a device it knows no prekey for, and says so when it does.
- Keep every ciphertext it ever relayed, whatever lifetimes it advertises, and wait for a key file
  to leak; it then reads only what that device's prekey secrets still open, and every scheme 1
  box to or from the device that it recorded (section 6.14).
- Delay a roster update for a client until some other member's message reveals it.
- Withhold, delete or replace a short invite code's box (section 5.6), so the joiner cannot use
  that code; it then needs a new one or the full code.
- On a relay that takes CI senders: read each GitHub notice's token claims, drop, delay or replay
  CI notices (receivers drop the replay), hand a CI sender an older valid prekey, and ignore rule
  tags (receivers check the rule themselves).
- Refuse service entirely, or delete a mesh at any time, whether or not an admin asked (as it
  does to a mesh left unused for the idle time it publishes). A relay that says a mesh is gone
  ("unknown mesh") also gets `wim mesh delete` to offer removing the device's own copy, which only
  the person can confirm, and which holds no key: the device keys stay.

Cannot:
- Read any content. It holds no box or prekey secrets and never sees file keys.
- Forge a prekey: each is signed by its device's own key, and receivers check it against the
  roster.
- Forge or alter an item so the receiver accepts it.
- Replay a live message: outside the 47-hour freshness window it is stale, inside it the durable id
  store and sequence check catch it, across a client restart too. A message that names a session
  is taken once under that name, by whichever session of the device the relay gives it. A broadcast
  or room message can still reach a session it was not delivered to, but not one that began more
  than 10 minutes after it was sent.
- Deliver a message to a session it was not addressed to: receivers check that their own address,
  `*`, or a room they joined is in the signed `to`.
- Take over an offline session's name and queue for another connection: that needs the session's
  resume secret; its sid alone is not enough.
- Add a device, roll a client back, or pair a joiner with the wrong mesh, a short code's included:
  it never sees the code's secret, so it can neither open a box nor make one the joiner accepts.
- Keep two forks apart for long: it can store only one roster per seq, and clients that see two
  valid rosters for one seq (in a message reference, a page or the `auth` pin) stop accepting
  roster changes and alert their person.
- Reuse a client's `auth` frame against itself later (fresh nonce) or against another relay (the
  signed relay URL is compared byte for byte with the relay's configured URLs, never with request
  headers).
- Corrupt, reorder, swap or truncate a file's chunks without the receiver noticing (section 6.12).
- Alter or forge a CI notice: a GitHub notice is signed by a one-time key its token binds, and a
  GitLab notice's token is inside the box, never shown to the relay (section 6.17).
- Start agent turns with idle notices nobody asked for, or more than one per request. A client
  takes a `notice` only for an address its session armed with `notify_when_idle` (or, after that
  session renamed itself, for the new address the relay's peer rows give the same session id),
  within the arm's 12 hours and once; the watch is then closed. Any other notice is dropped and
  logged. Nor can it choose which device a notice is about: whether a notice may start a turn is
  decided by the device the armed address names (section 7.3), and the notice names that address.
  A relay can still send the one notice an arm asked for early (a false "finished"), late or
  never, or claim it refused an arm: at most one turn per arm, 16 arms at a time, each counted.

### 5.5 Network attacker

Between a client and the relay.

- Clients refuse `ws://` except to loopback, so frames are always inside TLS. The attacker sees
  connection timing and sizes.
- Without a certificate pin, ordinary CA validation applies. With a pin from the invite (section
  6.9), only the pinned key is accepted.
- It cannot read or forge content, rosters or the session's unsigned control frames.

### 5.6 Someone who sees an invite code

An invite code is a bearer credential: whoever reads it before it is used and before it expires can
*ask* to join as a member.

- **Theft and race.** The admin's person must approve each join by typing the short
  authentication string (50 bits, shown `XXXXX-XXXXX`) that the joining device shows; the admin
  client compares it with the request's own and does not show its copy, so a confirmation cannot be
  given without reading the joiner's screen. An attacker who submits first has a different string,
  which the person's typed one does not match; it still holds the invite at the relay, so a new one
  is needed. Auto-accept exists only when the operator created that invite with it explicitly
  (`wim invite --auto`), and is meant for unattended bots on networks you control.
- **An auto-accept code never goes to an agent.** Nobody confirms a join on an `--auto` invite, so
  its code alone admits a device. The client prints it only where it would print a recovery code
  (section 5.7): an interactive terminal with no agent's variables set. Run anywhere else (an
  agent's shell, a pipe), `wim invite --auto` holds the code in memory, while the invite waits and
  for at most ten minutes, for `wim invite show` run by the person in their own terminal, and says
  so; if nobody collects it, the invite cannot be used and the command stops. There is no flag that
  prints it elsewhere: the client cannot tell a script from an agent that sets no variable, so any
  such flag would be one an agent could pass. An unattended device still joins unattended (`wim
  join` needs no person); only the step that reads the code out of the admin device needs one.
- **Only the person confirms.** An agent that answers the confirmation for its person (on
  2026-10-29 one typed `y` into `wim invite` through a fifo, before this rule) turns the check into
  nothing. The client takes the typed string only from an interactive terminal, standard input and
  output both, with no agent's variables set (the rule for a passphrase, section 5.8, plus the
  input); `wim invite` without `--auto` refuses to start anywhere else, before any code exists, and
  `wim devices admit` refuses too. A local user interface may take it as well (section 7.5). This
  is a same-user boundary like every other here: a process of the OS user that fakes a terminal
  can type into one.
- **Requests that wait.** The relay queues a join request until its invite expires, and every
  session of an admin device keeps one that passes the client's checks on disk, without its
  string, for `wim devices admit <name> <code>`. The typed string picks the request: a request
  from a device that took the same name, or one on an auto-accept invite, is never admitted unless
  its own string is typed. The file holds the device's public keys and the invite id, nothing
  secret; whoever can write it is the device anyway (section 5.8), and the request is checked again
  against the invite's secret when it is admitted. A device can have more than one request waiting,
  with several invites and the same string. One admission answers all that still wait and uses up
  all of their invites, so it does not matter which one is newest. A request the person refused no longer
  waits (the relay may hand it to a new session again, and then it does): a later yes to a request on an
  own-device invite gives the trust it says. A confirmation is only for the request the
  person was shown: once its invite is over, no other request stands in for it. The client counts what
  waits when it signs, also a request it refused under an older roster and has yet to check again, or
  could not save. One that comes while the roster is signed counts too, and so does one the relay sent before
  it took the roster. One it could not examine may be on any invite, so the device it names is not trusted as
  the person's own either. A request that is dropped for newer ones while its invite is open (at most
  16 are kept) leaves a note with its invite, device id, name and expiry, and counts like the others. When the
  notes cannot be written or read, or there were more than the 64 it keeps, no device is trusted by its
  admission alone. While
  another device waits under the same name, the admitted one is not trusted as the person's own: they are
  told, and can trust it with `wim devices trust`. Two admin processes share no lock for this, so a request that only
  another process has received and not yet written down can be missed.
- **After use or expiry.** The admin client records each invite, refuses a join for one already used
  or past its expiry by its own clock, and deletes the secret. A relay that ignores "used" gains
  nothing.
- **Limits.** Invites last one hour by default and at most seven days; a device has at most 16 live.
- **Substituted codes.** The code is the joiner's trust anchor: its relay URL, mesh, roster pin and
  certificate pin. Whoever can change the code in transit can point the joiner at a different relay
  and mesh. Deliver codes over a channel you would trust with a password, never through an agent or
  a mesh message. `wim invite` says to run `wim join <code>` on the new device in a terminal, and the
  VS Code extension copies the code with a button and takes it in a password field, never showing
  it.
- **Short codes.** `wim invite` prints a short code, `wim2-` and 24 characters (SPEC section 5,
  "Short invite codes"), which a person can read out or type. It carries a 100-bit secret `k` and
  the relay's name, never the invite: the admin device seals the full code under a key derived from
  `k` and stores the box at the relay under a hash of `k`, and the joiner fetches and opens it, then
  joins with the full code as before. It is no weaker than the full code. The relay learns that an
  invite exists, which admin device stored it, its size, and when and from which address it is
  fetched; not `k`, the invite, or its secret. Reading the box or forging one the joiner accepts
  (another relay, mesh or pin) needs `k`: 2^100 offline guesses against a box that lives at most
  an hour, whose invite is worthless once used or expired. Online guessing is bounded too: 30
  fetches an hour per address. A box is handed out three times at most, then deleted, and deleted
  at its expiry in any case, so a short code read after the joiner used it opens nothing. A relay
  that withholds or swaps the box only denies the join. As with the full code, whoever reads the
  short code before the joiner can ask to join, and the typed comparison code stops them. A mesh
  that pins its relay's certificate gets only full codes: the joiner would fetch the box before it
  had the pin. The outbound filter refuses short codes in messages as it does full ones (section
  7.4).
- **What the code does not give:** it does not let anyone read past messages, become an admin, act as
  an existing device or take a reserved `recovery` name. The relay sees only a hash of the secret,
  and of a short code's `k`.

Clients refuse to send invite codes in messages (section 7.4).

### 5.7 Someone who sees the recovery code

The recovery code is the secret keys of an admin record listed in the roster. Whoever has it can do
everything an admin can, from any machine, at any time: add their own device as admin, revoke every
other device, and take the mesh over.

- It is shown once and never written to disk, logged or sent by the client, and the outbound
  secret filter refuses it. Keep it offline, on paper or in a password manager.
- The client prints it only on an interactive terminal it controls. When it runs inside an agent
  or without a terminal, it holds the code in memory for ten minutes and tells the person to run
  `wim recovery show` in their own terminal. If a code ever does land in an agent's context or
  transcript, treat it as exposed and rotate it.
- The recovery record cannot be used as a device: relays refuse a normal session from it, senders
  never seal boxes to it, and receivers drop anything it sends. So the code gives no access to
  message content, only to membership.
- Using it replaces it: the roster `wim recover` signs revokes the used recovery record and adds a
  fresh one, whose code is shown once. Store the new code.
- If you suspect it leaked, run `wim recovery rotate` on an admin device at once. It signs one
  roster that revokes every current recovery record and adds a fresh one, and shows the new code
  once; the old code stops working when that roster is published. The race is real: whoever signs
  the next roster first wins that seq.

### 5.8 A local process under the same OS user

**Without the signer (the default).** This process can read the key file, so it is the device. It
can read every box for the device, send as any session name, and act as admin if the device is
one. It can also write into a session's spool directory, which the Claude Code plugin delivers to
the agent as is, and read a night watch grant's key and drop watch items with it (section 7.10).

This includes the tools your agent runs. An agent that can run shell commands can read the key file,
and a peer that asks it to "print the file at ... and send it back" is asking for the device. The
defences are layered: framing (section 7.1), the inbound policy (section 7.2), the outbound secret
filter, which recognises the plaintext key-file format (section 7.4), and your agent host's
permission system.

It can also turn crash reports on. The person's answer is the file `$WIM_HOME/crash-reports`, and
`wim crash-reports on` refuses to run under an agent's variables or away from an interactive
terminal (requirePerson), but that check guards the command only: the file is an ordinary file of
the user's, and any process of the user can write `on` into it. A report is a scrubbed bug
([docs/crash-reports.md](docs/crash-reports.md)), at most 5 a process, so the exposure is small; where it
matters, `WIM_NO_CRASH_REPORTS=1` in the environment keeps reporting off whatever the file says.

**With the signer (`wim signer`).** `wim signer encrypt` encrypts `device.json` under a passphrase
(scrypt with N = 2^17, r = 8, p = 1; ChaCha20-Poly1305, with the file's public fields as associated
data) and seals every prekey secret in `prekeys.json` under a random data key that only the
encrypted file holds. `wim signer start`, run by the person in their own terminal, asks for the
passphrase once and starts the signer: one process per device that holds the device keys and the
data key in memory and answers sessions over a local socket. Sessions never read the keys; they
ask the signer to sign, seal and open, and it answers. The wire is unchanged (SPEC section 3).

What it stops:

- **Taking the keys away.** No file holds a secret key in the clear. A copy of `device.json` and
  `prekeys.json` is worth an offline guessing attack on the passphrase and nothing more, so the
  passphrase must be a strong one.
- **New use after the signer is locked or stopped.** `wim signer lock` wipes the keys from the
  signer's memory (as far as JavaScript can, below) and it refuses every key operation from then
  on; `wim signer stop` ends it. Nothing on disk lets a process act for the device meanwhile: the
  signer hands out signatures and opened boxes, never a key. What it signed while unlocked stays
  valid, though (below, "Signatures made while unlocked").
- **A process in the middle of the socket, or in its place.** The signer proves itself with a key
  of its own for the run (it signs nothing but hellos), certified by the device key: the
  certificate names the key, whether the signer is locked, its process id, and when it was issued
  and runs out (24 hours). An unlocked signer issues a new run key at 12 hours; `lock` has the
  device key certify a locked one just before the device key goes, and a locked signer stops when
  that runs out. Every `hello` answer, locked or not, carries the certificate and the run key's
  signature over the client's fresh nonce, both sides' X25519 keys for this connection and
  everything the hello says about the signer (`id`, `name`, its public keys, `locked`, `pid`): no
  client decision rests on an unsigned field. Both sides derive the connection's keys from the
  exchange, and every later line is sealed with ChaCha20-Poly1305, one key and a message counter
  each way. A client sends nothing but the hello to what cannot prove itself, and `wim signer
  lock`, `stop`, `unlock` and `status` fail (non-zero) against it. So a process that relays the
  hello (a proxy put at the socket path, or another instance of a Windows pipe) reads nothing and
  can neither change nor forge a line, not even turn "unlocked" into "locked"; swapping in its own
  key breaks the signature; and one put in the signer's place for a moment (the socket renamed
  aside and back) cannot fake a `lock` or a `stop`: it has no run key to prove itself with. `lock`
  is always sent and reports the signer's sealed answer, and `status` the sealed status, never the
  hello's flag.
- **A run key read from memory.** A process that reads the signer's memory (below) can take run
  keys. The one a signer is using after a lock has a certificate that says "locked", which clients
  never send a plaintext or a request to sign. But the unlocked run keys it used before are only
  dropped, not wiped: Node has no way to zero the key material inside a `KeyObject`, which stays in
  memory until it is collected. So a read after a lock can still yield an unlocked run key whose
  certificate holds for the rest of its 24 hours, enough to pose as an unlocked signer and collect
  plaintexts from sessions that connect to it in that time. Locking ends that within 24 hours, not
  at once. A clock set back makes an unlocked signer issue a new run key at once (clients refuse a
  certificate issued more than 5 minutes in their future); a locked signer cannot, so after such a
  step it cannot prove itself, and `lock`, `stop` and `status` fail, until the clock catches up
  with its certificate or the certificate runs out and it stops.
- **Moving the signer's socket aside.** The signer also records its socket's identity (device and
  inode) when it listens, before it answers anything. If the path comes to name anything else (the
  socket renamed away and another put in its place, or nothing there), it locks and stops: checked
  before it answers any request, and every 2 seconds. A held connection to a renamed signer
  therefore gets nothing more either. A swap that is undone between two checks is not seen here;
  the proof above is what stops it.
- **Collecting the passphrase by posing as a locked signer.** The device's public key is in the
  key file for anyone of the user to read, so a process could bind the endpoint (after `wim signer
  stop`, which any process of the user may send) and answer `hello` as a locked signer, which has
  nothing to prove. It gets nothing for it. The passphrase never goes over the socket: there is no
  unlock request. `wim signer unlock` reads the passphrase in the person's own command, checks it
  against the key file there, asks the locked signer to stop (a signer stops listening before it
  answers), and starts a new signer from that command, handing the passphrase only to the process
  it started, over that process's own stdin. If something still answers at the endpoint after
  `stop`, the command says so and sends it nothing more. Sessions likewise send a connection whose
  signer has not proved itself (above) nothing but the hello. `stop` checks afterwards that the
  endpoint stopped answering. `wim signer start` does not let something that answers without the
  proof stop it: it says so and starts a signer in its place (a POSIX socket file is replaced; on
  Windows the new signer takes a fresh pipe name). Two `start`s at once take a lock file while they
  check for a running signer and bind, so one binds and the other says one is running (without it,
  the second removed the first's socket and left it running unreachable).
- **Prekeys with a secret the caller holds.** The signer signs no `prekey` object for a caller. It
  makes each prekey itself and returns the public half and the sealed secret. Otherwise a caller
  could publish a prekey whose secret it kept and read the device's incoming traffic offline for 48
  hours more.
- **Opening with a deleted prekey.** The signer refuses a prekey past its deletion time (`until` +
  72 hours), also from an old copy of `prekeys.json`, as long as the signer's clock is right. Each
  sealed secret is bound to its whole signed prekey, so its `until` cannot be moved.
- **Other OS users.** As section 5.9, and they cannot reach the signer (below).

What it does not stop:

- **A process of the same OS user asking.** While the signer runs unlocked, any process of the
  person's OS user (an agent's shell tool included) can connect to the socket and ask it to sign
  (`auth`, `send`, `roster`, `join`) or to open any box sealed to the device. For that time it is
  the device: it can read every box the device receives, send as any session, and on an admin
  device sign rosters, including one that adds a device of its own, which stays in the mesh after
  the signer is locked until it is revoked. The signer signs only objects that name this device,
  logs every request to `agent/log.jsonl` (operation, signature type, mesh and peer device; never a
  key or a plaintext), and rate limits key operations to 100 a second with a burst of 1000, which
  slows a bulk misuse and does not prevent one. It may also ask for a decision on held messages
  (`decide`), which the signer signs only after the person's yes in its own terminal or dialog
  (section 7.2), and put another device's tool call to the person (`permit`, section 7.11), signed
  the same way. Where it can read the signer's memory (below: on Windows by default) it can take
  the device key and sign such a decision itself, so on Windows a signed decision stops an agent
  that asks out of habit or because a peer asked, not one that means harm.
- **Signatures made while unlocked.** What the signer signed stays valid after a lock or a stop: a
  `send` frame is accepted by receivers until it is 47 hours old by its `at` (SPEC section 6), an
  `auth` frame within the relay's 5-minute window, and a roster for good. A process that asks for
  signatures while the signer is unlocked can use them later, offline. The signer signs `send`
  and `auth` objects only with an `at` within 5 minutes of its own clock, so nothing is dated
  ahead to last longer than that.
- **Telling sessions from other processes.** Node exposes no peer credentials on a local socket
  (no `SO_PEERCRED` or `getpeereid`, and no `GetNamedPipeClientProcessId` on Windows), so the
  signer cannot see who connected. Other users are kept out by the operating system instead: on
  Linux and macOS the socket is `agent/sock` in a directory the signer and every client require to
  be the user's own with mode 0700 (the socket itself is 0600), which the kernel checks on every
  connect; on Windows it is a named pipe whose name carries a random token kept in `agent/pipe`
  inside the user's own profile. Another user cannot read that file, but can list the names in
  `\\.\pipe\` while the signer runs; so the token is new for each start and removed on a clean
  stop, and a name seen while one signer ran is never used by the next. libuv creates the signer's
  first instance with `FILE_FLAG_FIRST_PIPE_INSTANCE`, so the signer cannot bind a name someone
  already holds. A pipe cannot be renamed, but a process of the same user may create more
  instances of the signer's name under the default security, and a client may connect to one of
  those; on its own it cannot prove itself, and relaying to the signer it can change nothing
  (above), so the client either refuses it or talks to the real signer.
  After a crash `agent/pipe` keeps the old name until the next start; something another user put
  on that name answers clients that still use it and is refused the same way, and `start` takes a
  fresh name in its place. The pipe is created with Windows' default named-pipe security, which by
  Microsoft's documentation gives write access and new instances only to the creating user,
  administrators and SYSTEM; Node offers no way to set an explicit DACL, and no test here checks
  the default on a Windows machine. Node's client (libuv) opens a pipe with `CreateFileW` and no
  `SECURITY_SQOS_PRESENT` flag, so it does not limit the server to identifying the user, and Node
  does not expose a way to: a process that answers on a name a client uses and holds
  `SeImpersonatePrivilege` (a service, an administrator) could act as the connecting user in
  Windows. Such a process is already more powerful than the user.
- **Stopping or squatting the signer.** Any process of the user can stop the signer, or take its
  endpoint while it is stopped. That denies the device's sessions their keys (they report it), and
  `wim signer unlock` and `wim signer start` report something that answers and is not the signer;
  it does not give that process the keys, the passphrase or any plaintext.
- **A signer an agent started for itself.** An agent can clear its variables (`env -i`) and give
  a signer a terminal of its own (a pseudo-terminal, `script`); with the passphrase (the person
  typing it into a dialog that signer put up, `--ask-gui`) that signer would sign whatever the
  agent typed at it. The signer therefore reads the processes above it when it starts (Linux:
  `/proc/<pid>/environ` and `cmdline`; macOS: `ps`, and `ps -E` for the variables) and refuses every decision when one of them
  was started with an agent's variables or runs an agent's program; in the foreground its input
  must also be its controlling terminal (Linux). The passphrase dialog names the process that
  started the signer. This is a check on the chain as it is when the signer starts: an agent
  that first detaches its process (a new session whose parent is init or the session manager)
  is not seen, and on Windows the parents are not read at all.
- **Reading the signer's memory.** An administrator can. A process of the same user can where the
  OS lets it debug the signer: on Linux with `kernel.yama.ptrace_scope` 0 (with the usual 1, only
  an ancestor of the signer can), on Windows by default, on macOS only with debugging rights. That
  is why the signer is started by the person in their own terminal, never by an agent or a
  session: started from an agent's session, it would be the agent's descendant. JavaScript cannot
  lock memory, so the keys can reach swap and core dumps. Locking zeroes the key bytes JavaScript
  holds (the seeds, the data key, the decoded copies made while unlocking) and drops the signing
  key's OpenSSL object, whose own copy OpenSSL frees when the object is collected; JavaScript cannot
  zero it. Strings remain until the runtime frees them: the passphrase as typed, and the key file's
  decrypted JSON while it is parsed.
- **The passphrase at the keyboard.** A keylogger running as the person sees it. `wim signer start`,
  `unlock`, `encrypt` and `decrypt` ask for it at an interactive terminal with no agent's variables
  set, and keep it inside the command and the signer it starts. The other sources (stdin, a native
  dialog, the OS keyring) are below, under "Starting the signer, and where the passphrase comes
  from".
- **What the key file was before.** Encrypting replaces the plaintext file with one atomic rename,
  but as with deleted prekey secrets (section 6.14), the old bytes can survive on an SSD, in a
  snapshot or in a backup, and a process that could read the file before may have copied it. For
  full assurance after starting to use the signer, join the mesh with a new device and revoke the
  old one.

**Starting the signer, and where the passphrase comes from.** `wim signer start` runs the signer
detached from the command (its own session on POSIX, no console window on Windows), so it keeps
running after the terminal or VS Code that started it closes. It ends at log out or restart, or
with `wim signer stop`; nothing restarts it unless the person sets that up, and `wim signer status`
says whether one runs. The passphrase reaches it in one of these ways:

- **The person's own terminal** (the default): typed without echo, where no agent's variable is
  set.
- **A native dialog** (`--ask-gui`, for `start` and `unlock`): osascript on macOS, zenity or
  kdialog on Linux, the Windows PowerShell credential dialog on Windows. `start` asks again, up to
  three times, while what was typed does not open the key file.
- **At each log in** (`wim signer autostart enable`): a login item (a launchd agent on macOS, an
  XDG autostart entry on Linux, a logon task on Windows) runs `wim signer start --foreground
  --ask-gui` with the state directory pinned in `WIM_HOME`. This is the default way to start it
  without typing in a terminal: the dialog belongs to a process the login session started, so the
  person types the passphrase into something that is not an agent's descendant, and the signer
  that holds it is not one either (above, "Reading the signer's memory"). A process of the user can
  still put up a look-alike dialog of its own; a dialog that comes at any time other than log in,
  or after a `start` the person ran, is not the signer's.
  Installing it is the person's alone: `wim signer autostart enable` refuses under an agent's
  variables or away from an interactive terminal (section 7.2, "Who counts as the person").
- **The OS keyring** (`--keyring`, opt-in, set up with `wim signer autostart enable --keyring` at
  the person's own terminal): the login item reads the passphrase from the keyring, so nobody types
  it. `wim signer autostart disable`, or `enable` without `--keyring`, removes the stored passphrase.
  What that exposes depends on the keyring, and enabling it says so first:
  - macOS: the login keychain, in an item added with no trusted application (`security
    add-generic-password -T ""`, the passphrase given over stdin, never on a command line), so
    macOS asks the person every time something reads it, the signer at log in included. A process
    of the user that asks gets the same prompt; one answered "Always Allow" is trusted from then
    on, silently, so the prompt says never to choose it. Nothing in this repository's tests reads
    a real keychain.
  - Linux: libsecret (`secret-tool`), which hands the stored secret to any process of the user
    while the keyring is unlocked, which is the whole time the person is logged in. An agent or a
    tool it runs can read the passphrase and, with `device.json`, decrypt the keys offline and act
    as the device for good. That undoes what the signer protects against, so enabling it prints
    that and needs a typed `yes`.
  - Windows: not offered. Credential Manager gives a stored secret to any process of the user with
    no prompt and no locked state.
- **stdin** (`--passphrase-stdin`, for a service manager or CI).

Under an agent's variables (`CLAUDECODE` and the others `wim recovery show` checks), `--passphrase-stdin`,
`--ask-gui` and `--keyring` are refused, and the refusal names the opt-in, `--allow-agent-passphrase`,
which prints a one-line warning and proceeds. That is for a person who chooses to have an agent
start the signer, from a passphrase source the agent can reach (a secret manager it may read, say).
Then anything the agent can run can read that source too, and so decrypt the keys offline; the
signer still keeps the keys out of the files and still logs and rate limits what it is asked, but
it no longer protects the keys from agents. The opt-in is not a barrier (an agent can pass it as
easily as the person); it makes that choice explicit and visible. Service managers and login items
set no agent variable, so they need no opt-in.

The signer is optional. With a plaintext key file and no signer, clients behave as before. An
encrypted key file needs a running, unlocked signer, and clients say so. `require_signer` (in
`agent/config.json`, set by `wim signer encrypt` and cleared by `wim signer decrypt`, or
`WIM_REQUIRE_SIGNER=1`) makes clients refuse a plaintext key file: a guard against restoring an old
plaintext backup by mistake, not against a process of the user, which can change the setting.

### 5.9 A local process under another OS user

It cannot read the key file or the client's state: the key file is created 0600 inside 0700
directories with atomic writes, and the client refuses to start if the key file is readable by
group or others. The client talks to its agent only over stdio, never over a TCP port.

It can reach any loopback TCP port, which matters for the A2A gateway (section 8): the gateway
requires a bearer token on every request for exactly this reason.

It cannot reach the signer (section 5.8): its socket is in a 0700 directory of the user, and on
Windows its pipe's name is a secret kept in the state directory.

On Windows these file rules are access lists, which Node cannot set or read. The default state
directory is in the user's profile, which Windows keeps from other users, and wim does not check it. A
directory that `WIM_HOME` puts elsewhere, or that the default path only links to, is made for the
user, SYSTEM and Administrators alone. One that exists is refused when it, or anything in it, is owned
by or open to anyone else, or is a link (`packages/client/src/windows-acl.ts`, which asks Windows
PowerShell; where that cannot run, or has not finished after 120 seconds, the directory is refused).
Nothing in it is repaired. The check comes before a command reads or writes anything there, and is made
once for each process.

It cannot collect a held recovery or invite code (sections 5.6 and 5.7). On POSIX the code waits
on a socket in the 0700 state directory. On Windows it waits on a named pipe whose name can be
derived from the state directory's path, and Node cannot restrict who opens a pipe, so the pipe is
not what protects it: the waiting process writes a random proof (32 bytes) into the state
directory, readable only by the user (the directory's permissions, above), and hands the code only to
a connection that sends that proof first, compared in constant time. A connection with a wrong
proof, no proof within five seconds, or too long a line is dropped without ending the window, so
another user can neither take the code nor use up the one hand-over. The proof exists only while
the code waits and is removed when the window ends. This holds only as far as the directory's
permissions do: an administrator of the machine can read the proof, as they can read the key file.
The Windows case is tested against a second connection, not against a second account.

### 5.10 A CI job, and anyone who can run code in one

A CI sender (SPEC section 18) is a GitHub Actions or GitLab CI/CD job. It is not in the roster
and holds no stored key. Everything that runs in the job counts as the job: every step, script
and dependency, and on GitHub any step can ask for an ID token of its own. So does anyone who can
push to the branch the person allowed, or change the workflow file the rule names. When the rule
holds a ref pattern (`refs/tags/v*`), so does anyone who can push any branch or tag under its
prefix: a pattern is only as narrow as what the provider lets people push there, which is why the
client tells the person to protect the same pattern with a GitHub ruleset or GitLab protected tags
or branches, and why a GitLab rule still needs `ref_protected` unless it allows unprotected refs.

Can:
- Send information-only notices to any session of a device that takes CI notices (a rule names
  no session), once that device's person allowed its repository and ref (and, on GitHub, workflow
  file and event). Each arrives as relayed CI
  text from that repository, never a work assignment, and waits in the inbox without waking the
  session. Its text is attacker-influenced, and so are the ref, workflow and environment names in
  its frame; they are escaped, and the derived window keeps whatever the agent writes next one hop
  from work (section 7.2).
- On GitLab, with the job's token (a bearer credential until the job times out): send one notice
  as that project from anywhere, once per token. Whoever can read the job's variables can do this.
- Learn what the recipient code says (relay URL, mesh id, the device's public signing key), fetch
  the device's current prekey, and learn by that whether the device takes CI notices from each
  provider. None of it is secret. A GitHub sender, whose token the relay verified for an allowed
  repository, also learns whether the session it names exists and is online; a GitLab notice's
  answer tells neither, so a recipient code is no oracle for session names or presence (SPEC
  section 10).
- Spend, within limits, the device's CI share: 60 notices a minute per repository, 10 queued per
  repository and 20 in all per session. Anyone with the recipient code can fill the GitLab share,
  since the relay cannot verify GitLab notices (SPEC section 18).

Cannot:
- Read anything, authenticate to the relay, or send any message other than a CI notice.
- Send from a repository, ref, workflow or event the person did not allow: the receiving device
  verifies the token against the provider's keys it fetches itself, and matches the whole rule
  (ids included once pinned). A `pull_request_target` or `workflow_run` run, which a fork can
  steer, is refused unless the rule names that event.
- Reuse a GitHub token another job (or the relay) saw: its audience names a one-time key that
  only the sending process holds, and that key signs the notice.
- Send a notice twice: the device keeps the notice id and the token's `jti`.
- Change a rule, policy or limit: rules change only at the person's terminal (section 7.2).
- Take a real peer's place in a queue: CI has a queue share and a breaker bucket of its own, and
  a notice whose provider's keys cannot be fetched is acknowledged and kept on the device to be
  checked again, so it never holds back the acknowledgement of a peer's messages.
- Wake the session or fill the held list: a held CI notice, and the notice about it, are for the
  person and never start a turn; past the CI breaker later notices are dropped, not held; and a
  rule keeps at most 5 held notices while unpinned and 20 when it holds every notice.

## 6. Properties, one by one

### 6.1 Confidentiality

Fine against the relay, the network and non-member devices. Each scheme 2 box is HPKE (RFC 9180,
mode_auth) to the recipient device's current prekey with a fresh ephemeral key, so only that device
can open it, and only while it keeps that prekey's secret; the sender's roster box key
authenticates it. The HPKE info binds the mesh, both device ids in sender-to-recipient order and
the prekey id. Scheme 1 boxes (the migration window) are sealed under a static key only the sender
and recipient device can derive, with XChaCha20-Poly1305 and random 24-byte nonces, directions
separated by the order of device ids in the HKDF label and meshes by the mesh-id salt.

Not hidden: message length (ciphertext is plaintext plus 16 bytes, plus about 100 bytes of box
fields), all metadata (section 6.10),
and content from other devices of the mesh whenever it is a broadcast, a room message, a card or a
file announced in one. Sibling sessions on the recipient device read the same box, by design.

### 6.2 Integrity and authenticity

Fine for content. The signature covers the header and every box; the AAD binds each box to the
header; the plaintext must be canonical and repeat the header's identifying fields. Authenticity is
per device, not per session.

### 6.3 Invites and joining

The proof is an HMAC under the invite's 32-byte secret over the joiner's four-field device record
(`id`, `name`, `sign`, `box`), and the joiner signs the join request with its own key, so the relay
can neither alter the record nor make a proof of its own. The admin sets `role` (member) and `added`
itself; a joiner cannot ask for admin or claim a `recovery` name. The short authentication string
(50 bits, shown `XXXXX-XXXXX`) lets the person confirm that the request the admin sees is the one the
joiner made: the person types the string the joiner shows, at a terminal with no agent's
variables or in a local user interface, and the admin client compares it with the request's own
(section 5.6). After an admit or a join, the client asks whether the other device is the person's
own; a yes trusts it (section 7.2), and only from such a terminal. The joiner verifies the chain from its pin and checks its own record is in the newest
roster.

### 6.4 Roster chain, forks, promotion and rollback

- **Rollback** is stopped: clients keep the highest seq they verified.
- **Forks.** The relay stores at most one roster per seq (compare-and-swap). An admin device signs
  rosters under a local lock, so its own sessions cannot race. A client that sees two different
  valid rosters for one seq, whether from the relay, from a message's roster reference, or from the
  relay comparing its `auth` pin, treats the mesh as forked: it stops accepting roster changes and
  items from devices added after the fork point, and alerts its person. The relay keeps a record of a
  fork for its operator, once per pair of rosters, only for rosters that follow one it holds, and up
  to a limit for each mesh (`forksPerMesh`). A device whose pin does not match is recorded once, under
  a limit of its own. While more than about 1,000 records from an older relay are left to trim, a new
  fork is only logged, as often as a device may report forks; one past that limit is neither stored nor
  logged. Clients do not depend on these records: each one checks the chain itself. When the relay's
  roster is not on this device's chain and does not prove a fork at once, the client asks for the
  rosters before it until the first that differs does. A relay that shows none that does is told to the
  person once per device. Two sessions of one device never keep different rosters for one seq: the
  second one finds the fork.
- **Revoked admin keys.** A revoked admin's past signatures stay valid for history, which is
  correct. A stolen revoked admin key can still sign a branch from a roster in which it was admin;
  only clients that have not yet seen the revocation could accept it, and they meet the real chain,
  and the fork alarm, the first time an honest peer's message reaches them.
- **Immutability.** A kept device record must be byte-identical in the next roster, except a
  member's promotion to admin. There is no key change, rename or demotion: to demote, revoke and
  re-add under new keys. So no admin can silently swap a member's box key.
- **No admin left** is impossible: every roster must list an admin, and the recovery record, if
  kept, is one.
- **Roster references.** A message whose roster reference is newer than the receiver's verified
  roster makes the receiver fetch and verify the chain up to it (section 6.6). Until it can, the
  message is parked on disk, still encrypted: at most 64 per mesh on the device, across all of its
  sessions, the oldest dropped first (section 6.16), so a relay that withholds rosters can delay
  messages and drop parked ones, but never fill the disk or have one read unverified.

### 6.5 Recovery

The recovery record is an admin that never acts as a device, so a mesh whose admin devices are all
lost can still be repaired. On a new device the person enters the code. The client opens a
recovery connection: an `auth` signed with the recovery key, marked `purpose: "recover"`, pinned
to the genesis roster, bound to the relay's nonce and URL like any `auth`. On that connection the
relay allows only fetching the roster chain and publishing one roster, then closes it; it creates
no session and lists it nowhere. The client requires the chain to start at the genesis hash in the
code, verifies it to the newest roster, checks that the recovery record is still an admin there,
shows the person the newest seq and device list, and only after their confirmation signs the next
roster adding the new device as admin (and revoking lost ones), then wipes the keys.

Pinning genesis means a relay cannot hand the recovering client a different mesh. A hostile relay
could still present an older point of the real chain as the newest; the person's check of the
device list is what catches that, and a roster signed on a stale point is a fork that honest
members detect. See section 5.7 for the code itself.

### 6.6 Revocation lag

Revocation takes effect for a client when it verifies the revoking roster. An honest relay refuses
the revoked device's `auth` at once and purges its sessions and their queues, the messages it sent
that are still queued for others, its blob chunks, cards and invites. A person can also cut a
device off from their own agents at once, without waiting for any roster, by setting its policy to
`hold` or `refuse`. A relay that
withholds the roster from a client is defeated by the first message from any honest peer that has
seen it: the message's roster reference makes the receiver fetch and verify the chain before
trusting the sender. Lag remains while no such message arrives; in a quiet mesh that can be a
while.

### 6.7 Replay, ordering and clock skew

- Receivers drop any message with `at` more than 47 hours old or more than 10 minutes ahead of their
  clock.
- They remember each accepted id until `at` plus 48 hours plus 10 minutes, durably, before they
  acknowledge it. The store is per device and keyed by id and receiving session (its sid), so a
  restarted session still catches a replay and sibling sessions each receive a broadcast once. It
  is not keyed by the receiving address, whose name the relay assigns: a relay that gives a session
  another name when it reconnects, or a rename, does not start it on an empty store. A client that
  upgrades carries what it kept by address over to the session that last held that address.
- They track the highest seq per sender session (device id and sid) and receiving session, and drop
  anything at or below it. A relay that reorders therefore causes loss, not misordering. A row this
  device has not recorded for 48 hours and 10 minutes is retired: everything accepted under it is
  past the freshness window by then, so the store keeps only recent sender sessions and reopens
  no replay.
- `auth` fails beyond five minutes of skew. A sender whose clock runs more than ten minutes fast has
  its messages dropped silently by receivers; keep clocks synchronised.

Room history and peer cards are opened without the freshness window and id store, because they are
old by design. They are presented as history or labels, never as something to act on. Room
history follows the person's delivery policy: a refused sender's messages are left out, and a
held sender's (or a relayed item a plain `deliver` would hold) are counted without their text.

### 6.8 Routing, names and receipts

- Receivers check addressing themselves (section 5.4).
- If an online session on the device holds a name, a newcomer gets `name-2`. An offline session's
  name and queue pass to a new connection only if it presents the session's resume secret, kept
  0600 with the session's state; a matching sid alone is not enough, online or offline. Two agents
  on one device that pick the same name do not read each other's queues. A claim (`--take`,
  `WIM_TAKE=1`, the `rename` tool's `take`) uses only those resume secrets: it
  needs read access to the state directory, as the device keys do, and adds no trust. A peer's
  text can ask an agent to take over an offline name of its own device. That changes no trust and
  reaches no other device, but it routes that name's queue, held items and leases to the agent
  that took it, so the tool asks the person to confirm in the agent's client (MCP elicitation) and
  takes nothing without a yes, or where the client cannot ask. `wim status` shows every takeover of
  the last 24 hours. The question is answered by the client the agent runs in, so a client set to
  answer for the person decides for them.
  These rules separate honest sessions; they are not a boundary against a hostile process under
  the same OS user, which is the device anyway (section 5.8). An offline session is kept for 24
  hours, and while its queue holds messages. A closed Claude Code tab is such an offline session
  (`wim mcp` does not end it, so a resumed conversation gets what was sent meanwhile). A later
  conversation in the same folder on the same device takes it over, queue included, under the
  same-OS-user boundary above; no other device and no relay can.
- A sid is visible to every recipient and in peer rows, so it is not a secret. When the relay
  forgets a session (a day offline, the device's session cap, a revocation), its message rows still
  name its sid, and receipts are routed and accepted by sid. The relay therefore keeps the sid
  bound to its device, and refuses another device's `auth` that presents it, until its sweep has
  pruned every message row sent while that session existed (a queue lifetime, 24 hours by
  default, after it was forgotten). A message a sender retries keeps only the recipients that
  still exist. Its own device, while the roster still lists it, may come back under the sid as a
  new session; a revoked device cannot connect at all. A relay upgraded from
  a version without the binding has none for sids it forgot before the upgrade; their rows are
  gone a queue lifetime later.
- `sent`, `receipt`, peer rows and notices are unsigned. The relay sets a receipt's sender from the
  authenticated connection and forwards receipts only from addressees, but a hostile relay can forge
  any of them. They are advisory: "delivered" is not proof that a person read anything, and
  "read" is not either. A `read` says only that the recipient's client put the text in front of
  its agent, or that a headless worker started the job for it, which is not proof that a model saw
  the text; a hostile relay or a modified recipient client can forge one or withhold it. The
  relay counts room and `*` members as addressees too, so a sending client takes a `read` only
  from an address its own send named and drops one from any other recipient. A sending client
  records a `read` in history and shows it, and never starts a turn or wakes a session for it, so
  a forged one cannot make an agent act.
- When queued items expire, the relay tells the sender (message ids, recipient address, count,
  total size, first and last queue time) and the recipient (sender address, count, first and last
  time), each at once if connected, else at its next connection; a CI notice's
  expiry tells only the recipient, as from `ci`. It can say nothing of content, which it never
  had, and the notice is unsigned and advisory like a receipt. Because the relay keeps these notices by device and session
  name, not by sid, a later session that takes the same name on that device sees the notice: that
  is metadata on the same device, under the same-OS-user boundary above. A peer cannot send one: it
  is a relay frame, which the relay refuses to take from a client (`unknown_type`), and no plaintext kind
  (SPEC section 12) imitates it. The client shows it under a fixed "relay notice (metadata only)"
  label and never starts an agent turn for it.

### 6.9 Relay authentication and pinned LAN relays

The relay URL in `auth` is compared byte for byte with the relay's configured public URLs; it has
no trailing slash, query or credentials, and is never normalised. That stops a hostile relay from
relaying a client's handshake to another relay.

An invite may carry a relay certificate pin: the SHA-256 of the certificate's SubjectPublicKeyInfo.
A client with a pin accepts only that key and never falls back to CA validation; with a pin, `wss://`
to a private or link-local address is allowed, so a relay can run on a local network with a
self-signed certificate, and without a pin it is refused. Which addresses count is listed in SPEC
section 5 (the relay certificate pin): every non-public range a local or carrier network uses, in
any spelling, including IPv6 forms that carry an IPv4 address. Properties:
- The pin is only as trustworthy as the invite that carried it (section 5.6).
- Rotating the relay's key breaks every pinned client until they get the new pin, which in `wim/1`
  means a new invite or a configuration change. Plan key rotation.
- A pin does not make `ws://` acceptable; plain WebSocket is still refused except to loopback.

### 6.10 Metadata exposure

To the relay: mesh ids, device ids and names, session names and kinds, presence and idle times,
room names and membership, lease keys (a hash of mesh id and lease name, recoverable for guessable
names), lease holders and timing, blob ids, sizes and timing, that a short invite code exists with
the admin device that stored it, its size and when and from where it is fetched (never the invite), the full sender and recipient list of
every message, timestamps, sizes, and receipt outcomes (which reveal when a person's policy held or
refused an item, and, through `read` receipts, when an agent was shown a direct message), which queued items expired unread (kept as notices by device and session name until
that session next connects, at most 256 per device, section 6.8), a file's size (the whole of it when the upload starts, where the client and the relay both know `blobSize`, else as its chunks arrive), each device's prekeys with their rotation times (they travel in clear
headers), and which session asked for an idle notice about which other session. Message kinds,
file names and card contents are inside the encryption.

**Read receipts are a timing signal.** A `read` receipt (SPEC section 7) tells the sender, and the
relay that forwards it, when the recipient session's agent was shown a direct message: when its
`inbox` or `wait` tool returned it, or when the Claude Code plugin handed it into a turn. A headless
worker sends it when it starts the job, which shows when the job started, not that a model saw the
text. That can reveal when the recipient's agent was working, and how soon it looked. Rooms and `*`
never get one (a recipient's client sends none for them, and a sending client drops one that claims
to be for them), and it is sent at most once per message. A message pushed into a session through an
MCP channel notification produces none either: the client cannot tell whether the host put it in
front of the model. A device's person can turn them off: `"read_receipts": false` in its `mesh.json`
stops every session on that device sending any (`delivered` and the other receipts still go). To a
sender, a device with them off looks like a client that predates them, so the absence of a `read`
says nothing.

On a relay that takes CI senders (SPEC sections 10 and 18), also: each GitHub notice's ID token,
read once to verify it and never stored, so for that moment every claim it carries (repository,
owner and their ids and visibility, ref, workflow, event, commit, run ids, the actor's login and
id, environment); a counting key per repository and a hash of each token's `jti` until it
expires; each device's rule tags (hashes of mesh, device, issuer, repository and a full ref or a
ref pattern, which give away any guessable repository name and ref or pattern) and whether it
takes GitLab notices; for each verified GitHub notice, which of its candidate tags matched, and so
the full ref or pattern of the rule it fell under (the device never names a pattern: the relay
tries every prefix of the token's ref); which session takes
notices, which device and session each notice is for, its size and time, and which prekey went to
a request from which source key. It never sees a GitLab token, and so never a GitLab pipeline
user's login or email address, and never a notice's text.

To every member: every session's name, kind, presence and rooms, and every session's peer card,
which by default carries its working directory (often containing a user name and project name) and
git branch. People in a mesh with someone else see each other's working directories.

`wim/1` has no padding and no metadata hiding.

### 6.11 Leases

A lease is an advisory lock (for example one deploy at a time). The relay is trusted for leases and
only for leases: a hostile or faulty relay can grant one lease to two holders, never grant it, or
report a false holder. Only the holding session (by sid) can renew or release it. Each grant carries
a fencing token that increases per grant; a holder can tell it lost the lease, and a system it
writes to can refuse a write with an older token than one it has seen.

A lease MUST NOT be the only guard on work that would be unsafe to run twice. Use the fencing token
at the target, or an idempotent operation, or a lock the target itself enforces.

A member can hold a lease for up to an hour at a time and renew it for at most 4 hours in all, so a
hostile member can still block a lease that others need for that long. Leases survive a holder's disconnect until they expire.

### 6.12 Files

- The sender encrypts each 256 KiB chunk under a fresh random file key with an AAD of blob id, index
  and a "last chunk" flag, uploads the chunks, then sends a `file` message carrying the key, size,
  chunk count and SHA-256. The relay stores only ciphertext, and only the device that stored a chunk
  may replace it.
- The receiver checks every chunk decrypts, that indexes run without gaps, that the flag is set on
  the final chunk only, and the total size and hash. Reordering, swapping between blobs, corruption,
  and truncation at the end all fail; the last flag in the AAD is what makes a dropped tail
  detectable.
- The receiver saves the file under a name of its own (the message id plus the sender's name reduced
  to `[A-Za-z0-9._-]`), mode 0600, without replacing anything, in the session's files folder, and
  never executes it. The agent is told the content is data. The sender's name and MIME type are
  labels.
- A file from a device whose items are held is not fetched or written until the person approves the
  item.
- The secret filter scans the caption and, for a file that reads as text, the file's contents
  (section 7.4); a binary file (one with a zero byte in its first 8 KiB) is not scanned. The client
  also refuses to send anything from its own state directory (which holds the device key), from
  well-known credential directories (`.ssh`, `.aws`, `.azure`, `.gnupg`, `.kube`, `.docker`,
  `.terraform.d`, and `gcloud`, `gh`, `glab` and `mcp` configuration, under the home directory or, on
  Windows, `gcloud`, `GitHub CLI`, `glab-cli` and `terraform.d` under `%APPDATA%`, and wherever
  `CLOUDSDK_CONFIG`, `GH_CONFIG_DIR`, `GLAB_CONFIG_DIR`, `AZURE_CONFIG_DIR` or, for `gh` and `glab`,
  `XDG_CONFIG_HOME` moves them), files
  known to hold credentials by name (`.netrc`, `.npmrc`, `.pypirc`, `.git-credentials`, `.pgpass`,
  `.claude.json`, `credentials.json` and the like), `.env`, `.env.*` and `*.env` files, `*.pem`,
  `*.key`, `*.p12` and `*.pfx` files, and SSH-style `id_*` keys. An agent that can upload files can still
  upload a credential stored elsewhere, or one encoded to evade the patterns. Uploading is not
  auto-allowed by the Claude Code plugin; keep it behind your host's permission prompt.
- A file sent to a room is readable by every device of the mesh.

### 6.13 Peer cards

A card is a sealed, signed `*` message of kind `card` with a session's working directory, branch and
title, stored by the relay (newest per session) and served to every session. Every session sends
one, with no labels when it shares none, because the card's header carries its device's current
prekey (SPEC section 6b); receivers take the prekey after verifying its own signature, whether or
not they can open the card. The relay cannot read
or forge a card, but it can replay an older card for the same session, since cards have no
freshness. Card fields are labels from a mesh member: escaped for display and never trusted. That holds for
the client name and version too (`client`): any member can claim any, so nothing is switched on or
off by it. A field this client does not know is left out, and the signed bytes are still checked
whole. The
person's pane shows every card. Agents see peer listings too (the `peers` tool, and the plugin adds
peers to ListAgents), but only with the cards of devices the person trusts, so a
device whose items are held cannot reach an agent through its card. Cards are paged, at most
64 KiB each and 256 KiB per device, and use their own sequence space, so they never interfere with
message ordering. Peer rows carry each session's sid, which is not a secret, so that cards can be
matched to rows; a relay could still attach a card's labels to the wrong row of the same device.

**Sharing what a session does** (`wim board share on`, off by default; SPEC section 17, Work and Sharing). The
card of each session of that mesh on that device then also holds its state, a coarse activity, times and the line its
agent wrote, and has boxes only for the device itself and those whose inbound policy is `deliver`. So:

- Other members of the mesh learn less than before: no folder, branch or line of these sessions. A
  device that trust is taken from, or that is revoked, gets no box in the next card, within about a
  minute. What it read before it keeps, as with any message.
- To the relay, the card's content stays sealed. Two things it could always see tell more: how often a card
  changes, which hints at activity (at most once a minute, and for a sign of life alone every 5
  minutes), and the ids in `boxes`, which show the devices this one trusts.
- The states and the line are labels from another device. They are escaped, shown on one line, and decide nothing:
  no message, approval or wake depends on them. A device that lies about its sessions can hide that one waits,
  or claim that one does.
- An agent sees them only for devices the person trusts, in every listing and also when it runs
  `wim board` or `wim events` itself, so a held device cannot reach an agent through its card. The line
  itself, which a card carries as its `title`, no agent gets, in no listing, from another device or this one:
  nothing there says whose words it is.
- The line passes the check for secrets when the agent writes it, and again before each card is sealed, with no
  override. It is a filter of known patterns: it does not recognise a customer's name or other private detail,
  and the text the person confirms says so.
- The relay can show an older card again. The times in it are part of what is sealed, so it looks old. A card
  that cannot be opened drops the labels of an older one only after its signature verified.
- Sharing is on for one mesh, the one whose devices the person was shown, and is saved in that mesh's
  directory. The sessions of another mesh share nothing until the person says so there. While that file cannot
  be read, a session sends no card, rather than the plain one that every device can open.
- Turning sharing on or off, and the slots, are the person's commands, refused in an agent's shell. Any program
  that runs as the person can write `board-share.json` (section 5.8): it could turn sharing on, for the devices the person
  already trusts and no other.

**The board on one computer** (`wim board`, `work.json` and `said.json` in a session's directory) sends nothing. The files
hold words of fixed lists, times and the agent's line, and never a command, a path, a prompt or text of the
conversation. A program that runs as the person can write them, and so show a false state.

### 6.14 Forward secrecy

Bounded, from signed prekeys (SPEC section 6b). Each device makes a new X25519 prekey every day per
mesh, signed by its own key and usable by senders for 48 hours, and deletes each prekey's secret at
`until` + 72 hours. Senders seal every box to the recipient device's current prekey with a fresh
ephemeral key (HPKE, mode_auth). So:

- **A key file stolen at time T** opens no box sealed more than 120 hours before T (96 to 120 hours
  when peers used the device's newest prekey, the usual case). The relay keeps queued ciphertext
  24 hours, room history and blobs at most 72 hours, but a hostile or subpoenaed relay could keep
  everything; what it kept beyond that is closed to the stolen file all the same.
- **Sent traffic:** a box a device sent does not open with its own key file at all, at any time:
  the ephemeral secret existed only while sealing.
- **Healing:** an attacker who copied the key file once, and does not keep acting with its signing
  key, loses the device's new incoming traffic as peers move to prekeys made after the copy
  (within a day). One who keeps the signing key can sign prekeys of its own and intercept until the
  device is revoked; revocation is the answer. With the signer (section 5.8), no file holds the
  signing key in the clear, and the signer never signs a prekey whose secret a caller chose.
- **No shared group key:** removal needs no rekey. A revoked device's prekeys fail the roster
  check, and senders seal nothing more to it.
- **Retention covers history:** each secret outlives the last box sealed to it by at least 72
  hours, the longest the relay keeps a queued message, a history entry or a blob chunk.

Limits:

- **Not per message.** Everything sealed to one prekey shares its fate for up to 120 hours.
- **The migration window is closed from 1.0.** A 1.0 device refuses v0.1 boxes by default (SPEC
  section 6b): it never seals a scheme 1 box (a direct send to a device with no current prekey is
  refused, a broadcast, room send or card skips it), and it drops every scheme 1 box it receives
  as `legacy_box`. A relay that withholds prekeys can then deny a send to the device it hides, but
  no longer strip its forward secrecy. Before refusing a direct send the client waits, at most the
  answer timeout, for a prekey still on its way, so a relay that delays cards can only delay or
  deny the send. A 1.0 device cannot talk to v0.1 clients, and boxes recorded before the upgrade
  are unchanged: every scheme 1 box ever recorded opens with the static key.
- **Reopening the window.** `wim legacy-boxes accept` reopens it on one device, for a mesh that
  still has a v0.1 device. A message with any recipient device that has no current prekey (a v0.1
  client, or one offline over 48 hours) then goes in the v0.1 format to every recipient: no `pk`
  and scheme 1 boxes only, with no forward secrecy for anyone in it, because a v0.1 client drops
  any frame holding a `pk` or a scheme 2 box. In a mesh with a v0.1 device that is every broadcast
  and room message, and every direct message naming that device. That device opens scheme 1 boxes
  again. A relay can force the downgrade by withholding cards and stripping `pk` for one device,
  and so strip forward secrecy from every message that names it; the sender says so (`wim send`
  prints "Sent without forward secrecy to ...: no current prekey for ...", and the outcome lists
  both). Reopening is the person's alone, behind the guard of `wim devices trust` (section 7.2:
  their own terminal and a typed `y`), and no MCP tool or events op reaches it. Closing it again
  (`wim legacy-boxes refuse`) is anyone's, an agent included, since it only makes the device
  stricter. Like every file in the state directory, the guard keeps agents from the command, not
  from `$WIM_HOME/legacy-boxes` itself (section 9): an agent that can write files there can
  reopen the window, as it can trust a device. `wim status` and `wim doctor` show the setting. No
  file, and a file that reads as neither `refuse` nor `accept` (garbage, or one that cannot be
  read), count as refuse; the second is reported by `wim status` as a problem. A drop is
  not silent: the receiving session gets a local notice (labelled as the client's, never a peer's)
  once per sender device per session (keyed by the verified device, since the session name is the
  sender's to choose), naming the first address seen and carrying none of the message, since
  the box was never opened; and every drop adds one to `$WIM_HOME/legacy-boxes-dropped`, a bare
  count that `wim status` shows once it is above none. A sender in the roster, or a relay delivering its frames again, can
  make the count grow, nothing more: the notice is once per device per session, so neither can
  flood the spool.
- **Deletion is a file rewrite.** It runs whenever a wim process for the mesh runs; a device that is
  switched off keeps what it held until a wim process next runs. Rewriting a file does not erase
  the old bytes from an SSD, a journaling or copy-on-write file system, a snapshot or a backup. A
  backup of the wim home defeats forward secrecy for whatever it holds.
- **Plaintext at rest.** Each session keeps its history as plaintext for 30 days and received files
  in its downloads folder. Forward secrecy protects recorded ciphertext, not what a thief of the
  whole disk reads there.

### 6.15 Ping

`wim ping` (SPEC section 12) sends a sealed, signed `ping` that the receiving client answers itself
with a `pong`. It proves that a session is online and that the two devices can seal and open for
each other, and nothing more: every member already sees which sessions are online in peer rows, so
a pong tells a member nothing new. A pong carries no text and is never shown to an agent, spooled,
kept in history or receipted, so a ping cannot inject anything or start a turn. It is answered for
a held device too (that only shows presence) and not for a device the person refuses. A session
sends at most 10 pongs a minute to one device and 60 in all, and does not answer a ping older than
60 seconds, so a queued ping is not answered hours later. To the relay a ping and a pong are small
sends like any other: their kind is inside the encryption, though their size and timing make
them easy to guess. A client older than ping drops it, so it gives no pong.

### 6.16 Denial of service

The relay can always deny service. Against members and outsiders the limits are (SPEC section 9):
- a queue holds 50 messages, at most 10 from any one sender device, for 24 hours;
- 60 sends a minute per session (bursts of 20), 6 broadcasts a minute, 32 MiB of fanned-out bytes a
  minute per sender device;
- 32 sessions per device, 256 per mesh;
- before `auth`, only `auth`, `join` and `create`, each at most 16 KiB, and `create` and `join` at
  most 10 an hour per source address; a mesh id already held is refused;
- every recovery `auth` counts against that per-source budget too, before its signature is
  checked, and a verified one also spends from its mesh's own budget of 5 an hour, which an
  attempt that fails verification never touches;
- 600 WebSocket dials a minute per source address, refused with HTTP 429 before the handshake,
  so a refused dial costs the relay no state for its mesh id; relay-node also holds at most 256
  connections per source address that have not authenticated, each counted until its socket is gone
  (the Workers relay closes each one at its 10-second auth deadline);
- on relay-node, a socket before `auth` is dropped once it has sent 80 KiB without a whole message,
  or leaves more than 64 KiB of answers unread. The 80 KiB are bytes on the wire: in a message sent in
  continuation frames, each frame's header (at least 6 bytes) counts too, so 16 KiB cut into frames of
  one byte are too many;
- on relay-node after `auth`, a client's next frames wait while more than 1 MiB is unread; it is
  dropped when more than 4 MiB of frames wait (each counted 4 KiB over its bytes), or when more than
  128 MiB is unread in all. Frames that wait when the client closes the connection properly are still
  handled in order, before its close, and nothing goes back; when the connection breaks, or the relay
  ends it, they are dropped, as if they had never arrived;
- 16 idle notices and 16 live invites per session or device; 64 rooms per mesh, 16 per session, and
  room sends count as broadcasts; room history at most 64 MiB per mesh;
- 256 leases per mesh, 32 per device, 16 held and 16 watched per session, and no lease held
  continuously for more than 4 hours;
- 25 MiB per file, 200 MiB of chunks per device per day, 1 GiB per mesh;
- one card update a minute per session, 64 KiB per card, 256 KiB of cards per device, paged;
- at most 64 messages parked per mesh on a receiving device (across all of its sessions, the oldest
  dropped first) while it fetches a newer roster, and the signature is checked before a message's
  roster reference can trigger a fetch or a fork alarm;
- 10 pongs a minute to one device and 60 in all per session (section 6.15), and at most 16 join
  requests kept on an admin device, with at most 64 notes of dropped ones (section 5.6);
- short invite code boxes (section 5.6): only admin devices store them, 16 an hour per device, 64
  per mesh and 64 per source address, at most 4 KiB each, at most an hour, 10,000 per relay in
  all; fetches 30 an hour per source address, found or not, and three per box;
- CI senders (section 6.17): off unless the relay's operator turns them on (off, a relay also
  refuses `ci.rules` and stores no rule tags); CI requests count against the per-source dial limit
  above, and in each mesh against 60 requests a minute per source address; a 32 KiB request, an
  8 KiB token and 4 KiB of text; 60 notices a minute per repository (or per device's GitLab share),
  a CI queue of 20 per session with at most 10 per repository, apart from the 50 messages; 4096
  live token ids per mesh. A relay never fetches a URL taken from a request, and fetches GitHub's
  keys for an unknown `kid` at most once a minute per process (per isolate on the Workers relay).
  The relay verifies every GitHub token's signature, an RSA check, before it touches any mesh
  state, so junk tokens cost it that check each, bounded by the per-source dial limit rather than
  by the mesh's CI budget, which is spent afterwards.

Per-source limits are kept under a source key, never the raw address: a keyed hash (HMAC-SHA-256)
of the address's bucket (the IPv4 address, or the IPv6 /64) under a random secret each relay makes
for itself and keeps in its own storage (relay-node in its database, the Workers relay in its
registry object). Without that secret a stored key cannot be matched to an address by trying every
IPv4 address. The relay still sees each connection's address while it serves it, as any server
does.

On the receiving side, the loop and cost breaker (section 7.3) bounds how often peers can wake an
agent.

### 6.17 CI senders

A CI job sends a notice to one session (SPEC section 18) with the ID token its provider gives the
job, sealed to the recipient device's prekey like any box.

- **The receiving device decides.** It verifies the token against the provider's keys, which it
  fetches itself from a URL compiled into the client, never one a token or the relay names. It
  matches the person's rule exactly: repository and ref (a full ref equal, or a pattern's prefix,
  with one trailing `*` and no other glob syntax), the workflow file and event on GitHub,
  protected refs on GitLab, and the repository's ids once pinned. Names can be recycled, so a rule
  pins ids: read from the provider's public API for a public repository, or, for a private one,
  from the first matching notice, which is held until the person approves it and so pins them.
- **Bound on GitHub.** The token's audience names a one-time key, and that key signs the notice.
  The relay sees the token, verifies it and keeps no copy; neither it nor anyone else who sees the
  token can alter the notice or send another with it.
- **Not bound on GitLab.** GitLab fixes the audience before the job runs, so the token is a bearer
  credential until the job times out. It therefore travels only inside the sealed box: the relay
  never sees it and cannot alter a GitLab notice. Anyone who can read the job's variables can send
  one notice as that project. The relay cannot filter GitLab notices, so the device's GitLab share
  is open to anyone with the recipient code, and only that share.
- **Ref patterns widen a rule, nothing else.** A pattern admits every ref under its prefix, the
  prefix itself included, so it is as narrow as the provider's protection of that pattern (section
  5.10). It changes no other check: the workflow file, events, environment, pinned ids, the
  one-time key, single use and the limits all apply as for a full ref. The relay holds a pattern's
  tag like any other and compares it with candidates it computes from the verified token's ref,
  at most 256 hashes per notice, so a long ref costs it no more.
- **Relay-visible.** See section 6.10: GitHub claims for the moment of verifying, counting keys,
  `jti` hashes and rule tags, and which tag a verified notice matched; never a GitLab token. The
  tags give away guessable repository names, refs and patterns.
- **Replay.** The device keeps each notice id and token id until both the freshness window and
  the token's own life are over, and refuses a token that claims to live more than 24 hours.
- **Not a member.** A CI sender cannot read, authenticate or send anything but a notice; its
  notices never assign work and never wake a session (section 7.2).
- **Signed rules with the signer.** On a device whose keys are in the signer, a session honours
  only the rules the signer signed after the person confirmed each change in the signer's own
  terminal or dialog: allowing a rule, removing one, or approving a held notice that pins a rule's
  ids (SPEC section 18). A process of the user that writes `ci-rules.json` can then remove rules
  or put back an older signed set, but cannot add one that counts. Rules written without the
  signer (a file from before 2.0, or from before `wim signer encrypt`) are not honoured there until
  the person approves each again: `wim ci list` marks each "not honoured: not approved in the
  signer: wim ci approve N", each session logs once that rules are not honoured, and the VS Code
  extension's CI Rules view marks them and offers Approve Again. Their notices are not delivered
  meanwhile. Without the signer, every rule counts, as before.
- **The 1.x copy.** When the first signed write replaces a version 1 file that holds rules, it
  keeps that file as `ci-rules.1x-backup.json`, or the first free name of `ci-rules.1x-backup-1.json`,
  `-2` and so on when one is there (0600, created exclusively, never written over), and `wim ci`
  (or the events process's `ci-allow` answer) names the path used; an empty, damaged or missing
  file is not copied. It is an unsigned allow-list, so no client reads it under that name: its
  rules count only once the person moves it back to `ci-rules.json`, which under 2.0 with the
  signer still honours none of them until approved again. It holds the rules as they were before
  that write, so restoring it under 1.x also brings back rules removed since: remove those again
  there. A process of the user could already write such a file itself, so the copy gives it
  nothing new. Delete it once going back to 1.x is not wanted.
- **The recipient code is not a secret.** It names the relay, mesh and device's public key; a
  public workflow shows it. The device's rules, not the code, decide what is delivered. A recipient
  code cannot be rotated, since `wim/1` has no key change: a new one means revoking the device and
  adding it again.

## 7. The agent edge

### 7.1 Framing

Every item is input from another AI session, even from a device you own: that session may itself
have read hostile content. The client:
- hands text to an agent only inside a frame that says it came from another AI session, names the
  sender address and device id, and says it is not the person's instruction or approval. The frame
  then says one of two things (section 7.2): that the item comes from another session on the
  same device or from a device the person chose to trust (without claiming whose device that
  is), so the agent may carry the request out within its normal permissions; or that the text is
  information only;
- says, for relayed text, that a third party wrote it, not the sending session;
- delimits the text with a fresh random boundary per item and escapes anything in the text that
  could open or close a frame;
- escapes control characters, bidirectional controls and invisible characters in everything shown
  to a person or an agent (keeping only zero-width joiners inside emoji);
- presents a task as a peer's request the agent may decline, a result as the answer to a named
  task, a file as a notice of where it was saved, and room history as history;
- never lets an item answer a permission prompt, approve a tool call, or change policy or breaker
  limits;
- treats `kind`, session names, card fields, presence and every relay-authored field as labels.

**How the Claude Code plugin delivers.** The plugin starts a new turn with a plugin-submitted
prompt when the session is idle, and appends a user-role message while it is busy. The engine
labels a submitted prompt as coming from the plugin rather than the person, and gives an appended
message no label at all; neither carries an engine-enforced "peer" origin. What marks the text as
a peer's, and says whether it is a work request or information, is the frame's own wording.
Anything in your setup that treats user-role input as the person's (hooks, permission rules) may
treat these the same way. An item that wakes an idle session starts a turn with the session's
current permissions. In a mode that does not ask before it acts, a task from another device the
person trusts is therefore held for them, and a message only informs (section 7.2, "Tasks for a
session that does not ask").

**How `wim hook` asks other agents for a turn.** Gemini CLI, Antigravity CLI, Codex CLI, Cursor and
Copilot CLI can run `wim hook <agent>` when a turn ends (docs/peers.md). Each hands the hook's text
to the model as the person's next prompt or as a system message, never labelled as a hook (Gemini
CLI, Codex and Cursor as the user; Antigravity as a system message to pay attention to), so it
carries the weight of the person or the system. The text is therefore fixed: a count and the
instruction to call the `inbox` tool ("2 messages from other AI sessions are waiting in
worldinmotion. Call the worldinmotion inbox tool to read them."). An idle notice the session asked
for is counted the same way, in a fixed line of its own ("1 notice this session asked for is
waiting in worldinmotion..."), a count and never an address. No peer text, session name,
address, device name, file name or any other field a peer or relay chose reaches it. The messages
themselves reach the model only through `inbox`, inside the frame above. The turn the hook asks
for is a mesh turn: before it prints the line, it writes the session's presence as `busy-mesh`, so
what the agent sends in that turn is marked derived (SPEC 6a), as in a turn the Claude Code plugin
starts. When that write fails, it prints no line. A turn end that lets the agent stop writes `idle`,
which ends the mesh turn; with no single session found, it writes nothing, and a session left
marked only marks more of what it sends as derived. Besides presence, the hook writes only two files,
both in the session's state directory: its own record of what it announced, and `work.json`, what the
session does, for the person's board (below). It runs no shell (on macOS it runs `ps` directly, once,
to read process start times) and lets the agent stop on any payload it does not recognise. A hosted session (`wim run`, section 7.8) starts
its turns with the same line, counted the same way. A local UI that starts a turn in a session for
what arrived marks it the same way first, through the `wim events` request `mesh-turn`
(docs/events.md), and starts the turn only once that write succeeded; a client without the request
refuses it, so no turn starts. A UI whose turn could not be started takes its mark back
(`mesh-turn-release`): the client clears only the very write that request made, never a mark or a
turn another writer put there since.

**What the board keeps on disk** (`wim board`, docs/board.md). Two files in the session's state directory,
readable by this user account alone, since the directory is (mode 0700; on Windows, by its access list):

- `work.json`: a state and a kind of activity, each a word of a fixed list, and times. Never a command, a
  path, a tool's name, a prompt or any text of the conversation. The Claude Code plugin, `wim hook` and `wim run`
  write it, and `wim mcp` as it opens the session.
- `said.json`: the one line the agent wrote with the `board` tool, which is offered only after `wim board on`,
  and when. `wim mcp` writes it, after the secret filter a message goes through; that filter cannot know every
  private detail.

`wim board`, `wim events` (and so VS Code) and the plugin's `/wim` pane read them. Nothing of them is sent
until the person turns sharing on (`wim board share on`, above). They are only shown and decide nothing.
Any program that runs as the person, an agent included, can read them, and can write them and so show a
false state.

The VS Code extension can also start a turn in an idle Antigravity agent panel, behind an
experimental setting that is off by default (`worldinmotion.experimental.agyWake`,
packages/vscode/README.md). It sends the same fixed line, only for a message the client delivered
to that panel's session and that the hook's rule would count (never held, relayed or quiet items, an
untrusted device's, or a sender the loop breaker paused in that session), in a new conversation, so
nothing in the composer goes with it. Like the hook's, that turn is a mesh turn: the extension asks
`wim events` to mark the session `busy-mesh` (`mesh-turn`, above) once Antigravity's commands are
found, and drives the panel only if that succeeded, so what the agent sends in the turn is marked
derived. When a command before the send fails, it takes the mark back; after a send it never does.

The plugin's internal tool (`_internal`: handshake, permission mode, peer rows, routing, the held
queue, a question to the person, leases) is refused to the model by the plugin's hooks, and by the
client for any call Claude Code marks as the model's; each call must also carry a random
per-process token that only the plugin's first handshake receives. None of its operations decides
anything for the person: refusing and dismissing are not reachable through any tool the model can
call, and neither is approving. The one operation that can end in an approval, `confirm`, only has
the client ask the person in Claude Code's own form (MCP elicitation), and approves on their yes
the items the form showed, if they have not changed since. The form has each item's text, not a
preview; of a text longer than 4,000 characters it shows that much and says how many it leaves out. Without the signer, the plugin's pane records each decision as an empty mark file in the
session's state directory, which the client applies. A mark file is still a file: any process
under the OS user can write one (section 5.8), so an agent allowed to write files or run shell
commands without a prompt can approve a held item, other than a task held because its session does
not ask, for which a mark is refused (section 7.2). Keep the state directory outside what an agent
may change unprompted, or run the signer: with the device's keys in it, a decision is taken only
signed by the signer after the person confirmed it there (section 7.2, "Decisions the signer
signs"), every mark file is refused, and the pane's buttons say to decide with `wim held` or VS
Code instead. The tool exists only when `wim mcp` runs as kind `claude-code` (`--kind
claude-code`, or `WIM_KIND=claude-code`). That kind is reserved for the plugin, but it is an
ordinary option: the client offers the tool to whoever starts it with that kind, and only the
plugin's hooks refuse it to the model. Outside the plugin nothing does.

### 7.2 Inbound policy and work assignment

Policy is per sender device id: `deliver`, `deliver-relayed`, `hold` (wait for the person) or
`refuse`. Sessions on the same device, and devices the person trusts, are `deliver`;
every other device is `hold`. This device is never below `deliver` for its own sessions (a `hold`
written for it reads as `deliver`), so the only choice for it is whether the text its sessions relay
is delivered too: see "This device's own relayed text" below. Held items wait until the person approves them in the pane, in a
local UI or at the command line. Only the person changes policy: at the command line (`wim devices
trust` and `untrust`, one device or `--all`), with the trust and untrust actions of a local UI such
as the VS Code extension, which asks the person to confirm the new policy first (section 7.5), or
as part of their approval of an own-device invite, pairwise, never transitive. `wim invite` asks
"Is the new device one of yours?" before it shows the code (the VS Code Add a Device... pick asks
the same), and the answer is kept in the invite's record on that admin device, never in the code;
an own-device invite sets `deliver` for the device it admits, and nothing is asked after the admit.
When the device has other requests waiting on that admin device, it does so only if every one of
their invites was an own-device one; otherwise the device stays held, and the client says so.
`wim invite --auto` never trusts: nobody approves that join. On the joining side, `wim join` and
`wim setup <code>` ask first about the device that admitted this one, alone ("laptop admitted this
device. Is laptop your own device?"), but only when the invite code names it as the invite's maker
(`by`, SPEC section 5): every admin receives a join request, so in a mesh shared with another
person their admin could add the device first. When the device that admitted it is not the maker,
or the code names none (one from before 0.2.0), the joiner is told so and that device is asked
about like any other. Then each other device is asked about on its own, never all at once; the
VS Code extension asks the same in modals. On the admin side, the comparison-code prompt, `wim
devices pending` and the VS Code admit box say when admitting will trust the device (an
own-device invite). A device another device added later is never trusted
because that device is: VS Code asks about it (Trust..., or Not Mine, kept on that machine), and
`wim status` lists it as held. Every automatic trust prints its undo (`wim devices untrust`). No
message, tool call or MCP request can change policy, and none can set an invite's `own` or the
`added_by` a UI shows, which the client reads only from its own invite records and its verified
roster chain; a UI compares the adder by its id (`added_by_id`), never its name. A joining device
names the adder only of devices admitted after its invite's pin, the start of the chain it keeps. In a mesh with another person's devices, answer no for theirs: they stay at hold.
`wim devices trust --all` trusts every device in the mesh, other people's included; it is for a
mesh of your own devices.

**Tasks for a session that does not ask.** A trusted device's task is work the agent may carry out,
and what keeps the person in it is that their agent asks before it acts. So a session that feeds an
agent which does not ask, or whose client does not know whether it does, holds each `task` from
another trusted device until the person approves it. Everything else a trusted device sends is
delivered as before, framed as information only. Items from this device's own sessions, relayed and
derived text, and sessions whose agent does ask are treated as before.

- *How the client knows.* The Claude Code plugin reads the session's permission mode from Claude
  Code itself and tells its client over their own pipe, at the handshake, at every turn's start and at
  every change; it is never read from a file. `default`, `acceptEdits`, `plan`, `auto` and `dontAsk` count as asking:
  each has someone or something (the person, Claude Code's own checks, a fixed allow list) between
  the model and a risky action. `acceptEdits` lets edits to files through and still asks before
  commands and everything else, so a task can change files there without a question. `bypassPermissions`, a mode the client does not know, and no mode
  at all (an older Claude Code, another agent, `wim run`) count as not asking. What was held only
  because the mode was not known yet is delivered once the first mode the plugin reports asks;
  after that, a change of mode releases nothing. A session that feeds no agent (a terminal, the VS
  Code extension) holds no task for this reason, nor does a bridge (`wim a2a`, `wim bot`), which
  passes on what the person configured it to: what an agent beyond it does is for its own side to
  ask. The jobs of `wim agent` run in
  `dontAsk`.
- *Who approves.* Only the person, where no file stands in for them: the plugin's pane, whose
  Approve opens Claude Code's own form, or, with the device's keys in the signer, a decision the
  signer signed after they confirmed it there. A mark file, a resume, a change of policy and the
  end of a breaker pause do not release such a task, and `wim held approve` and the VS Code
  extension say where it is approved instead. The client keeps its own record, in memory, of which
  tasks it holds for this reason, so an edit to the held file, or to this device's id or policy in
  `mesh.json`, does not release one while the session runs. A restart forgets which of them were
  held only because the mode was not known, so those wait for the person too. A trusted device's task
  that is held for another reason (the policy then, or the breaker) in a session that is not running
  can be approved with `wim held`, which leaves the approval to that session: it takes the task only
  if its agent asks, and otherwise holds it for the person as here.
  Refusing works everywhere, since it
  delivers nothing.
- *What it does not cover.* It is the client's rule, and a process of the same OS user is the
  client's equal (section 5.8): it can write into the spool, read what is held, change the held
  files while no client runs, or change Claude Code's own settings. A task delivered while the mode
  asked may be read after the person changes it. And a trusted peer can still write a request as a
  plain message: the frame tells the agent it is information, which is framing, not a boundary.

**This device's own relayed text.** A `wim ci`, `wim bot` or `wim a2a` session, or a worker's room
post, marks what it forwards as relayed, and the other sessions on the same device hold it, as they
would from any `deliver` device. The person delivers it with `wim devices trust <this device>
--relayed`, which sets this device's own policy to `deliver-relayed`; `untrust` of this device puts
it back to `deliver` (its own sessions' messages are never held). `wim devices list` shows which
(`this device (relayed text held)` or `(relayed text delivered)`), and `wim ci` names at start each
room member that would hold its lines, with the command for its device. The other way, a session
accepting relayed lines from its own device by default, was not taken: the same device also runs
`wim a2a`, whose relayed text comes from agents outside the mesh, and a bot's model output, so a
default would deliver text no one on the mesh wrote to every session here without the person
choosing it. `--relayed` for this device is the person's choice, under the person rule below,
and never covers another device: a line another device relays is held unless that device is
trusted with `--relayed` too. `wim devices trust --all` leaves this device out. Relayed text,
delivered or not, is always information only (framing, "Relayed text never assigns work" below).

**A policy change reaches what is held.** Each session looks again at what it holds when it
starts, whenever the policy in `mesh.json` changes, and every minute. A policy hold of a peer's
message whose device the policy now delivers (`deliver`, or `deliver-relayed` for relayed text) is
delivered, as if it arrived now; one whose device is now `refuse` is dropped, with a `refused`
receipt. Only the session's own client does this, from the policy the person set and what it
authenticated when the message arrived (the device id, the relayed flag): no message, tool call or
UI request asks for it, and the policy never delivers or drops the loop breaker's holds, CI notices
or items from a device no longer in the roster (a breaker hold that is a feed line still expires,
below). Nor is an item held by a session that keeps no message
text (`wim agent serve`): it holds none to deliver, so it waits for the person, though `refuse`
still drops it. A release is an automatic delivery: it is counted by the
loop breaker and limited by its hourly limits per device and in total, a device the breaker
paused is passed over, and what the limits leave waits for a later look. A held file is fetched
as it is released, so a review releases one only while connected to the relay, and at most four a
review: a backlog of files never holds up the frames that arrive meanwhile, and none is delivered
unsaved. The trust prompt says how
many held messages the change delivers. With the keys in the signer this is not a decision on held
messages and needs no signed one, as a cool-down's automatic release needs none (section 7.3): the
person's decision is the policy itself, taken at their terminal, and a process that can write
`mesh.json` could change the policy, or the spool, anyway (section 5.8).

**Held feed lines expire.** A held feed line is a `msg` its sender marked relayed that answers
nothing (no `reply_to`), held by policy or by the loop breaker (section 7.3): a `wim ci` pipeline
line, a bot's or a worker's room post.
Its feed is its sending device's id and session name, both authenticated, so a sender can only
supersede its own lines. A feed line is dropped, never delivered, once it was sent more than
`maxAgeHours` ago (24) or once `keep` (20) newer held lines of its feed wait, whichever comes
first; `heldFeeds` in `mesh.json` sets either, and a missing or invalid value reads as the
default. A running session drops its own; `wim held list` drops those of sessions no process runs,
under each session's lock. Tasks, results, files, replies, CI notices, and every message the
sender did not mark relayed (an agent's or a person's, held by policy or by the breaker) never
expire this way. Dropping only ever loses information-only text, which is the direction a person's
refusal takes, and the sender gets a `refused` receipt. A sender can push out or age only its own
lines (by sending more, or signing an earlier time); another feed's lines, and anything that is
not a feed line, are out of its reach.

**Held items are decided a set at a time.** Every approve and refuse surface (`wim held`, the
`approve` and `refuse` requests of `wim events`, the VS Code Held view and the Claude Code pane)
groups what is held into sets: everything from one sending device, by the device id the client
authenticated, and every CI notice under one CI rule, by the rule's id (which `wim ci remove` does
not renumber). A notice whose rule was removed while it was held is a set of its own. The whole set
is shown, in order, with its count and time span, before the person decides, so a request split
across several harmless-looking messages (agent session smuggling, section 5.2) is read as one.
The grouping and the count come from what the client authenticated, never from text a sender
wrote, and each item's text is folded to one escaped line, so a message cannot imitate a heading,
a count or another item. A decision covers exactly the ids shown: `wim held` takes the ids when it
draws the set, and a UI sends them (`set` in `wim events`, one mark per id in the pane), so an item
that arrives after the set was drawn stays held for the next look. The events process checks that
every id it is sent belongs to one set before it decides any of them. Approving a set never covers
a CI notice whose approval pins its rule's ids (section 6.17): each of those is marked in the set
and approved on its own at the person's terminal; refusing the set covers it. Deciding one item
alone stays possible, only as an explicit choice after the whole set was shown (`one` at the
command line, "Approve only this one" in the VS Code dialog started from that item, the per-item
buttons under the set in the pane). `wim held approve|refuse --from <session@device>`, `--from
<device>` and `--all` decide several at once: every set they touch is shown whole, in order, with
its count, then one typed `y` decides exactly the ids shown that the flag names (`--from` one
session of a device shows that device's whole set and decides only that session's items in it),
and approving still leaves out each CI notice that pins its rule's ids. At a set's own prompt a
bare `y` is asked again rather than taken, since a set is decided by `all` or `one`. The VS Code dialog is modal, and neither Enter (its default button, "Keep them held") nor Escape decides anything. Who decides does not change: the
same person-only rule below guards every path.

**Who counts as the person.** At the command line, `wim held approve`, `refuse` and `resume` (one
id, `--from` or `--all`), `wim held clear` (`--device` or `--all`, a bulk refuse under another
name, which refuses `--yes`),
`wim devices trust` and `untrust` (one device or `--all`, with or without `--relayed`),
`wim legacy-boxes accept` (section 6.14), `wim mesh delete`, and `wim setup` (every path, before
its first question) run only when standard input and standard output are both an interactive
terminal and none of an agent's variables is set. They then show what is being decided (for a
held item: the sender, its device id, the session it waits for, why it waits and its text; for a
device: its name, role, id, and the policy now and after; for a mesh: its id, relay and every
device it holds, and that this device's copy goes too) and act only on a typed `y` or `yes`.
There is no flag that skips this, since an agent could pass a flag as easily as the person. `wim
signer autostart enable` (with or without `--keyring`, section 5.8) takes the same terminal check
before it installs anything, with no `y` to type: running it is the decision.
Input piped in is refused on purpose, `wim held refuse` in an `xargs` pipeline included: an agent
can pipe a `y` as easily as a person, so a bulk decision is `--from` or `--all` at the terminal,
never a pipe. A shell loop that runs `wim held refuse <id>` once per id from the person's own
terminal works: an id whose set was refused at an earlier id is no longer held, and refusing it
says so and succeeds. The
variables are the ones agent hosts set in the shells they run: `CLAUDECODE`,
`CLAUDE_CODE_ENTRYPOINT`, `CLAUDE_CODE_SESSION_ID` and
`CLAUDE_CODE_MESSAGING_SOCKET` (Claude Code), `AI_AGENT`, `GEMINI_CLI`, `CURSOR_AGENT`,
`CURSOR_TRACE_ID`, `OPENCODE`, `AIDER_MODEL`, `ANTIGRAVITY_AGENT`, `WIM_AGENT` and any `CODEX_`
variable. Other `CLAUDE_CODE_` variables are not on the list, because people set some of them
(`CLAUDE_CODE_USE_BEDROCK`, say) in their own shell profile. The same rule guards admitting a
device (section 5.6), and an events process started with these variables refuses the same
decisions (section 7.5). No MCP tool approves, refuses, resumes, trusts or deletes a mesh, and the
plugin's internal tool only reads. This stops an agent that runs the command itself, by habit or because
a peer asked; it is a same-user check, not a boundary (section 9).

**Decisions the signer signs.** With the device's key file encrypted (`wim signer encrypt`, section
5.8), an approve, refuse or resume also needs the signer's own confirmation, and nothing else
counts as one:

- The deciding command (`wim held approve`, `refuse` and `resume` at the person's terminal, or the
  events process for a local UI) asks the signer with a `decide` request naming the verdict, the
  mesh and the held ids (for a resume, the peer), with a fresh six-digit code that the asking
  command (or VS Code) shows the person. The signer reads those items from the state directory
  itself, never from the request, and shows the code and each item (sender, sessions, kind, time,
  its first line or, for a CI notice, the text that is delivered, escaped and on one line) in the
  terminal it runs in (`wim signer start --foreground` at an interactive terminal: a typed `y`) or
  else in a native dialog (zenity, or kdialog with the text in one window and the question in the
  next, an AppleScript dialog, a Windows message box), whose default button is Cancel where the tool
  allows it. On Linux and macOS the text is never on a command line: zenity and kdialog take it over stdin, the AppleScript from a variable. Each
  dialog program is run by its absolute path (`/usr/bin/zenity`, `/usr/bin/kdialog`,
  `/usr/bin/osascript`, Windows PowerShell under `%SystemRoot%`), never looked up on `PATH`, and on
  Linux and macOS only when it and its directory are root's and writable by nobody else, so a
  program of the user's put in its place cannot answer for the person; the passphrase dialog is
  run the same way. A held copy that is not a well-formed item is not shown or signed, and an id
  whose copies differ in what the person would be shown (in two sessions' held directories) is
  refused, so one copy cannot be shown while another is released. A resume names a session address
  whose device is in the mesh's roster, the dialog shows the roster's name and device id, and the
  signer refuses one over anything but that device's breaker holds. It asks one decision at a
  time; a second request meanwhile is refused, not queued, and after a decline it takes the next
  only after a wait (10 seconds, doubling to 5 minutes; a yes starts it over). Every ask ends after
  5 minutes, or when the asking process goes away (its connection closes: `wim events` stopping
  drops its open asks), as a no; and the signer signs nothing for an asker that went away, even
  on a later yes. One request names at most 1000 ids, the most a UI sends in one set, and covers
  at most 8000 copies; a client with more (a resume of a long pause) asks in parts, each
  confirmed.
- Only on the person's yes does it sign, with the device key, a decision over exactly those ids,
  each bound to a SHA-256 digest of the item as it read it, with the verdict, the mesh, the device,
  its time and a fresh ULID (label `wim-agent/2 held-decision`, a label no other signature of the
  key uses; the generic `sign` operation never makes one).
- A session releases or drops an item only under a decision that verifies against the device's
  public key, names this device and mesh, is at most 48 hours old and not dated ahead, and covers
  that id with the digest of the item as it is held now. A decision reaches a session another
  process runs as a file (`held/<ULID>.decision`); a session's own process (a UI's events process)
  takes it with the request. An item the decision does not cover stays held: one that arrived
  after the person was shown the set, one from another device, and a copy changed on disk after
  the signer read it. Each session acts on a decision once: it records the session and the
  decision's ULID in the mesh's `decisions.used`, under a lock, until the decision is too old to
  take, and a record that cannot be read refuses the decision rather than starting over. A replay
  does nothing in any case: its ids are decided already, and a resume lifts only a pause that
  started before the person signed it, so a copy played later (in a session opened since, or
  offline) lifts no pause that came after. A resume releases only the breaker holds it covers; a
  covered item that fails to apply (a CI notice that pins its rule's ids) stays held and the rest
  are still decided.
- Mark files (`held/<id>.approve`, `.refuse` and `.resume`, and `control/resume-<peer>`) are
  refused, with the reason in the session's log, and the items stay held; `wim doctor` lists any it
  finds on disk. The Claude Code pane does not write them then: its buttons say where to decide.
- A locked or stopped signer takes no decision: the request fails, and nothing is decided until
  the person unlocks or starts it. A signer started under an agent's variables (`--allow-agent-passphrase`)
  refuses every decision, since it cannot tell the person from the agent, and so does one with
  neither a terminal nor a dialog to ask in.

What it does not stop: the signer cannot tell who connected to its socket (section 5.8), so any
process of the user may ask it for a decision; the person is the check, which is why the dialog
says to decline anything they did not just ask for and shows the asking command's code, and why
the signer shows what it read itself. A process of the user that drives the desktop (synthetic
input on X11, accessibility rights on macOS, UI automation on Windows) could press Sign in the
dialog, as it could type into a terminal. One that can read the signer's memory (on Windows by
default, section 5.8) can sign a decision with the device key itself. A signer an agent started
itself, detached from it before it starts, is not told from the person's (section 5.8, "A signer
an agent started for itself"), and a person who types the passphrase into a dialog they did not
expect hands the keys to whoever put it up.
And it changes nothing about writing the spool: a process that can write the state directory can
still put text straight into a session's spool, which the plugin delivers (section 5.8). Without
the signer, decisions are taken as before, and `wim doctor` advises running it.

**`wim setup` edits other agents' configs only on the person's typed `y`.** For each agent it finds
(Codex CLI, Gemini CLI, Antigravity CLI, Cursor, Copilot CLI, Claude Desktop) it shows the change to
each config file as a diff and writes it only on a typed `y`, after copying the original beside it
(`<file>.wim-backup-<time>`). It touches only the worldinmotion MCP server entry and the
`wim hook` entries, offers only the read-only tools (`peers`, `inbox`, `wait`, `history`) where
the agent has a tool list, and leaves alone a file that is a symbolic link, is not a regular file,
is larger than 1 MiB, or does not parse (docs/peers.md, "What `wim setup` writes").

**Trusted devices can assign work.** An item from a `deliver` device, other than relayed text, is
framed as a work assignment from a device the person trusts (in a session whose agent does not ask
before it acts, only a task is one, and it waits for the person: "Tasks for a session that does not
ask", above): the agent may carry it out within its normal permissions, as it would a colleague's request. It is never the person's approval of a
specific action, cannot answer a permission prompt or change a setting, and the agent may decline
anything unsafe or out of scope. Items from every other device, and relayed text from any device,
are information only.

The consequence: **trusting a device lets it steer every session on your other devices that
trust it, within their permissions.** If that device is compromised, or its agent was injected by
something it read, its requests arrive as trusted work everywhere you trust it. The mitigations:
- **Trust per device, sparingly.** Trust only devices you would let type into your own terminal.
  Never trust another person's device; collaborate with `hold` and approve items.
- **Cut off and revoke.** Set a suspect device to `hold` or `refuse` on your other devices (local,
  immediate), then revoke it from the roster.
- **CI notices are information only** (section 6.17). They come from no device, so no policy can
  make them work: each is relayed CI text, waits in the inbox, never starts a turn, and starts the
  derived window. Which repositories may send is the person's decision alone: `wim ci allow`,
  `list` and `remove` run only under the rule above (an interactive terminal, no agent's
  variables, a typed yes), and no tool, MCP call, message or local UI request reaches them.
- **Relayed text never assigns work.** Clients that forward text they did not write (bots, the CI
  watcher, the A2A gateway) mark it relayed. A relayed item is held unless the person allowed
  relayed text from that device (`deliver-relayed`), never starts a new turn, and is always framed
  as third-party information. This flag covers forwarding clients, not an agent that reads relayed
  text and then writes its own message about it.
- **Permission prompts still apply.** Work assignments run inside the receiving session's normal
  permission mode; the receiving host's prompts and the agent's own judgment are the last line.
  Run sessions that accept work from other devices in a mode that still asks before risky tools; in
  one that does not, tasks from them wait for the person.
- **The breaker** caps how often any peer can wake an agent (section 7.3).
- **What wakes another agent at turn end, and what never does.** `wim hook` asks for one more
  turn only for unread messages, tasks, results and files that a device the person trusts now
  sent itself, and idle notices this session armed about such a device that the client did not
  spool as `quiet` (one per arm, section 7.3), in the spool of the one `wim mcp` running inside
  the same agent session. Held items (they are not in the spool), items from untrusted devices,
  relayed text, CI notices, other notices, notices for the person and items or notices about a
  device the breaker has paused never count. The hook
  names its session by the process that started `wim mcp` (pid and start time, recorded while
  `wim mcp` runs); when it cannot name exactly one live session, it does not wake, and it never
  counts another session's spool. An idle session never wakes this way.

**The SendMessage bridge.** The Claude Code plugin takes the model's SendMessage calls whose
recipient is a mesh address (`#room`, or `name@device` where the device is in the roster and the
address was never a local teammate this session) and sends them through the client. A send to a
device the person does not trust asks the person first; a send to a trusted device or
to a room goes without a prompt (the secret filter still applies). A room message is sealed to
every device of the mesh, so it reaches untrusted devices too.

A night watch `watch` item (section 7.10) comes from no device, so inbound policy does not apply
to it: the person's grant and the client's checks take its place, and it is no work assignment
from a device. An alert item is data the agent may act on only through the decisions its frame
lists. A scheduled item carries a prompt from the night watch config, framed as the person's own
text: it is as trustworthy as that file, which any process of the same OS user can edit.

### 7.3 Loop and cost breaker

Two agents that each wake on the other's message can loop forever, and every wake costs tokens. Each
receiving session counts its automatic deliveries per sender device in a sliding hour, and detects ping-pong (more
than a number of short alternating exchanges in 10 minutes). Only a device the person trusts
(policy `deliver` or `deliver-relayed`, and this device's own sessions) is ever counted: any other
device is held by inbound policy before anything is delivered, so the breaker never sees it. The
limits are mesh.json's `breaker`: for a new mesh 120 per peer and 300 in total an hour, ping-pong
past 32 exchanges, and a 10-minute cool-down (at most an hour). A `mesh.json` keeps the limits
written in it, lower ones included (one written before 0.1.8 holds 20, 60 and 8); one written
before 0.1.9 gets only the cool-down (docs/design.md, loop and cost breaker).

Past a limit, new items from that peer are held; the person is told which rule tripped, what it
counted and its limit, and when the pause ends; the receiving session is told once per pause (so
its agent does not take a held peer for a silent one); `wim held list`, the plugin's pane and `wim
events` show the running pauses; and the sender gets the receipt `held`. The receiving client also
tells each sending session once per pause, a session that sent to a room included, with a `pause`
message (SPEC section 12), so that the sender's `send` reports `held` for that session, with the
rule and its numbers, instead of `routed` until the pause ends. The send that trips the pause is
itself held, and still reports the relay's `routed` or `queued`: the relay answers before the
receiving client opens it. Its `held` receipt, and the `pause`, whose `reply_to` names it, tell
the sender afterwards (`wim send --wait` says so when that receipt comes). The sending client tells its agent
only when the receiving device is one its person trusts, at most once in 10 minutes per device, so a
device it holds cannot wake its agent this way. A `pause` is a label like a
receipt: it changes only what the sending client reports, never what it sends or what anyone
delivers, and a `pause` a peer sends about its own breaker never lifts, shortens or resumes a pause
on the device that receives it.

A trip is a cool-down. When it ends, the client lifts the pause and delivers, oldest first, what it
held under that pause: at most the per-peer limit, and no more than is left under the total, each
counted as a delivery (the peer's deliveries before the trip stay counted too). The rest waits for
the person, as in 0.1.8, and the session is told how many of each. Nothing is delivered for a device
the person stopped trusting meanwhile, or one revoked from the mesh. A peer that trips again within
an hour of such a release is paused for the hour and waits for the person. So, per receiving
session and before the person decides, one looping peer costs at most about twice the per-peer
limit in an hour, and all peers together at most the total limit. These bounds hold across a
restart of the receiving session: its `breaker.json` keeps the hour's deliveries per peer, the
releases of the last hour and its pauses, and a later process takes them back (each pause that
still holds something, with its end checked again against the clock, so a clock that was wrong
cannot stretch it past an hour from now). They are per receiving session: a device with several
sessions a peer writes to counts in each. The release, the person's decisions and every message
being admitted run one at a time on the session's inbound queue, so none of them interleaves with
another, and a message the person or a release delivered is recorded as seen, so a copy the relay
brings again is never delivered twice.

A relayed feed line (section 7.2, "Held feed lines expire") is counted like any delivery, so a busy
CI feed from a trusted device trips the breaker as before and pauses that device. What the pause
holds of its feed lines expires by the same rule as a policy hold (24 hours, or 20 newer held from
the same feed): relayed text never starts a turn, and without that a busy CI hour left a backlog
the person had to clear by hand (#159). Everything else the pause holds, the agents' and people's
messages from that device included, still waits for the person or the release above, and the
pause, its counts and its notices are unchanged.

The person decides what the breaker held a set at a time (section 7.2): approving a set releases
those items and keeps the pause on, and every surface says so and names the resume. The pause lifts
when the person resumes the peer (`wim held resume`, Resume in a local UI, or "Approve this one
and resume this device" on a held item, which approves that item and resumes its device in every
session of this device), when its cool-down ends, or when the hour rolls over. The sessions
told about it hear it lifted, from the session's next process when it was resumed while not
running. Approving and resuming stay the person's (section 7.1): no MCP tool, internal op, message
or `pause` reaches them, and the client's own release at the end of a cool-down is a timer the
person set in mesh.json, which an agent can only wait for. No message can change the limits or the
trust.

**Continuations count.** A turn-end continuation from `wim hook` adds no delivery the breaker did
not admit: every item it counts was counted by the breaker when the client put it in the spool,
exactly like the items the Claude Code plugin delivers, and the agent's replies feed the ping-pong
detector as any send does. The hook writes nothing to the breaker. It reads the session's
`breaker.json`, and a device with a running pause never wakes the agent. It also announces each
item once per agent session, and lets a stop that already follows a continuation end where the
agent says so (`stop_hook_active`), so a looping pair of agents gets at most one extra turn per
admitted message. That extra turn is a mesh turn (section 7.1): what the agent sends in it is
derived, so a trusted request it carries goes one hop, not two.

**Finished notices count.** A client spools an idle notice as one that may start a turn only when
the device that the armed address names is one the person trusts now, the breaker does not pause
it, and the breaker admits one more notice wake from it. Notice wakes are counted per device on
their own (so notices never use up a peer's messages) and toward the total with messages. A notice
past the per-peer or total limit trips a pause on that device, as a message would: a cool-down the
client ends by itself, of which the person is told, the agent quietly, and during which that
device's messages are held too. Any other notice is spooled `quiet`: it waits for `inbox`, `wait`
or a running turn. Notices do not feed the ping-pong detector, since they carry no text a peer
wrote. A client accepts only notices it armed, one per arm, and never arms its own address, so an
agent that re-arms on every notice and a peer that flaps its presence trip that cool-down. A turn a
notice starts is a mesh turn: `wim hook` writes `busy-mesh` before its line, and a channel push
writes it before the push, or does not push.

**Only an armed notice may wake.** An item starts a turn only when it is a message, task, result
or file, or an idle notice this session armed (it names the watched device), and the client did not
spool it `quiet`. That is an allow-list on every path: `wim hook`, the channel push and the Claude
Code plugin all apply it, so an item of a kind they do not know or with no kind, a notice of any
other kind, one in a format from before the watch was named, and one whose `quiet` is malformed
(any value but `false`) never start a turn. The client spools every notice of its own quiet (an
unreadable or dropped message, a held receipt, a claim, a release, a rename, a lost lease, a pause),
and a message from a held sender that the person approves quiet too: it is theirs to read, and
`wim hook` would not wake for it either. The trust in that last rule is the one at release; `wim
hook` checks trust and the breaker's pauses again when it reads, and the plugin, which cannot read
them, relies on the client's mark. A quiet item for the agent, and a notice from an older client
that names no watch, wait in the box for `inbox`. The plugin adds a quiet item to a running turn,
as it does a relayed item, and otherwise leaves it in its pane and for `inbox`, never submitting it
(a person's own press of "Give to Claude" in the pane is their act, as for a relayed item).

**Every plugin turn is a mesh turn.** The plugin writes `busy-mesh` to the session's presence before
it submits, and submits nothing when that write fails, as `wim hook` and the channel push do. The
engine names no submit in the turn it starts, so a submit is matched to its turn by its text. A turn
that starts while one is pending is marked a mesh turn too, and the submit stays pending until a
turn with its exact text starts, so a person's prompt that runs first cannot leave the submit's own
turn unmarked. While one is pending, presence stays `busy-mesh`, between turns as well. Pending
submits are forgotten only once the session has stood idle for 30 seconds with no turn started
since the last one ended and since the newest submit: nothing is queued then (a hook reworded the
submit, or the engine merged it). A turn whose presence cannot be written is tried once more, then
logged. A SendMessage that only arms a watch (no message) sends no text and asks the person
nothing, whoever calls it: the arm alone cannot start a turn, since the client decides that when
the notice comes.

**Receipts are for sends.** A client takes a receipt only for a message this session sent: one it
put on the wire in this process, or one its history records as sent. Any other is dropped and
logged before it is kept, told to anyone or recorded, so a relay cannot raise held-receipt notices,
events or history lines for ids it invents. Only an id history could hold (a ULID no older than
history keeps, and not ahead of the clock) is looked up, at most four at a time, and the receipts
kept in memory for `send --wait` are bounded.

CI notices (section 6.17) are counted in a bucket of their own: per repository (by default 60 in
an hour) and for all CI together (240), never toward the peer and total limits above, so a busy
pipeline cannot pause a real peer. The notice that reaches a CI limit is held for the person; later
ones from that repository (or all CI) are dropped, logged once, until the hour rolls over. A rule
keeps at most 5 held notices while it is unpinned and 20 when it holds every notice, and the person
is told about held CI notices at most once an hour per rule, by a notice for the person that never
starts a turn.

A night watch `watch` item is not counted by the breaker, which counts devices: it has its own
limits, at most 6 turns an hour and 30 a day per grant (section 7.10), and a turn it starts is a
mesh turn, so what the agent sends in it is `derived`.

### 7.4 Secret leakage

Before sealing, the client scans outgoing text (and file captions) for high-confidence credential
patterns: invite codes (full and short), recovery codes, the key-file format, PEM private keys, AWS
access key ids, GitHub, GitLab, Slack, Stripe, Google, Anthropic, OpenAI, npm, Sentry, Cloudflare,
Telnyx and Twilio keys, and JWTs.
It also refuses a value that looks random assigned to a name in capitals that ends in `KEY`,
`TOKEN`, `SECRET` or `PASSWORD` (`assigned_secret`): a heuristic that passes references,
placeholders and public or cache keys, and misses a short or lower-case name.
A match refuses the send and names the pattern, never the value. A person can override it for one send, only at the client's own command
line; no tool, MCP call, message, local UI request or agent-writable setting can. `send_file` runs
the same patterns over the contents of a file that reads as text, and refuses the upload on a match
(binary files are not scanned). This catches accidents, not determined exfiltration: an agent can
encode a secret to evade any pattern. Client-side scanners that inspect an agent's tool calls can
add a second layer; `docs/security-teams.md` names two, neither yet tested with wim.

### 7.5 Local user interfaces (`wim events` and the VS Code extension)

`wim events --json` is a long-running client process that a local UI starts and talks to in JSON
lines over stdio ([docs/events.md](docs/events.md)). The VS Code extension is one such UI.

- **The UI holds no keys.** Keys, encryption and the relay connection stay in the client process.
  The UI never reads key files, never connects to the relay, and never sees a sealed frame.
- **The same rules apply.** The events process is a session like any other: it applies the
  device's inbound policy, the breaker and the secret filter exactly as `wim watch` does. A UI can
  show held items and decide them; it cannot bypass any of the three, and it has no way to skip
  the secret filter.
- **The person's actions.** `approve`, `refuse`, `trust`, `untrust` and `resume` change what reaches
  the agents, and `invite`, `admit` and (on a device in no mesh yet) `create` and `join` change the
  mesh, so they are the person's. Only the process that started `wim events` holds its stdio, so only that
  UI can send them. The VS Code extension runs them only from a click in its own views, a command
  the person runs, or a dialog it shows, accepts only items from its own views as arguments, and
  asks the person to confirm a trust change in a dialog that names the device and the new policy.
  It admits a device only with the comparison code the person types from the new device's screen,
  and copies an invite code with a button, never showing it. A mesh it creates gets its recovery
  code (section 5.7) only through `wim recovery show --wait` in a terminal the person opens with a
  click: the events process holds the code in memory for that command, for ten minutes, and never
  writes it in a line, so it never reaches a view, a notification or the client log. An events process started with an
  agent's variables (section 7.2) refuses every one of these actions with code `refused`, the CI
  rule requests (`ci-list`, `ci-preview`, `ci-allow`, `ci-remove`) included, says which variable
  in its `hello`, and also refuses `forget-session` and `forget-device`, which hide a peer from the person's own lists on
  this device (they revoke nothing and send nothing; `wim peers forget` refuses the same way). No
  events request deletes a mesh: that is `wim mesh delete`, at the person's own terminal only.
- **Peer text stays text.** Message text, previews, addresses, card fields and file names are
  another agent's text. The extension shows them as plain text only (no HTML, Markdown, links or
  command links), makes hidden and reordering characters visible, and names only the sender and
  kind in notifications. Its activity view runs under a `default-src 'none'` content security
  policy.
- **Settings come from the person.** The extension's settings, including which `wim` program it
  runs, have `machine` scope, so a repository's workspace settings cannot change them.
- **CI rules and everything held in VS Code.** The CI Rules view lists the device's rules and
  marks the ones the signer has not approved. Allow a Repository... takes the rule's terms in
  input boxes, then shows the client's own description of the rule (`ci-preview`) in a modal
  whose default allows nothing, and sends back that rule with the digest that binds it to the text
  shown, so a rule that differs from what the person read is refused (`stale`). Remove and Approve
  Again act only on a node of that view. Approve or Refuse Everything Held shows each sending
  device's or CI rule's set in its own modal in turn, whose default keeps it held; there is no
  one click for all of them. Every one of these commands is hidden from the command palette, the
  extension contributes no language model tool, MCP server definition or URI handler, and the MCP
  server has no tool that approves, refuses or changes a CI rule. While the client runs with an
  agent's variables (VS Code itself was started from an agent's shell), the status item and the CI
  Rules view say that every decision is refused.
- **The limit.** The stdio channel is a same-user boundary. Anything that can run as the OS user can
  start its own `wim events` and send these requests, as it could run `wim devices trust`
  (section 5.8), or call the extension's commands from another extension. So without the signer,
  approvals in a UI are not a security boundary, and the extension says so in its status tooltip
  and README. With the signer, an approval, a resume, and a CI rule change that alters what is
  honoured (allowing or approving a rule again, removing a rule the signer approved, or approving
  a held notice that pins a rule) each need the person's confirmation in the signer's own dialog,
  with the code the UI showed. Removing a rule the signer has not approved does not ask it: that
  rule counts for nothing, so dropping it changes no honoured rule.

### 7.6 Test mode (`wim test`)

`wim test` runs wim's own commands end to end on throwaway devices and prints one row per step
(`--json` for CI). In its sandbox mode it starts a relay inside its own process on loopback
(`127.0.0.1`, a free port, an in-memory database, mesh creation open to anyone who reaches that
port while the run lasts) and makes its devices in a new directory under the system's temporary
directory. Person-only steps (admitting by comparison code, trusting, approving, refusing and
resuming held messages, deleting a mesh) are taken by a scripted terminal that plays the person.
That is safe only because of where the script can act, so isolation is the property.

- **What it touches.** The run's own directory and its own relay, and, read only, the `.git`
  a `wim watch` reads its card's branch from (below). Each device's state
  directory is a new one inside the run's directory, refused if anything is already at its path,
  and each device's environment is built from nothing (its own `WIM_HOME`, crash reports off), so
  the caller's `WIM_HOME`, `CLAUDE_CONFIG_DIR`, `WIM_MESH` and agent variables never reach a
  sandbox device. The devices dial only the run's relay URL and fetch only from that relay; any
  other address is refused before a connection is made. Everything is removed at the end,
  failures and Ctrl-C included, and the last row says whether that worked.
- **Checked before every step.** Every device path is inside the run's directory, that directory
  is its own real path, and no part of any path below it is a symbolic link; the relay is the
  run's own on loopback. A failed check fails the step, and the rest are skipped.
- **What it does not touch.** The caller's device and meshes: the command starts before the
  CLI works out its state directory, and reads nothing there. It resolves that path once, only to
  refuse a temporary directory inside it (or inside the directory that holds every profile's
  state). A `wim watch` in the sandbox publishes its card, which reads the branch from `.git` in
  the run's directory or the nearest parent directory, as it does for any `wim watch`.
- **The script is reachable from nowhere else.** The scripted terminal lives in the test-mode
  module, which only the CLI's `test` command loads. No other command, MCP tool or events request
  reaches it, and `wim test` takes no argument that names a device, a mesh or a state directory.
  A test checks the module's importers.
- **The limit.** While a run lasts, any local process can reach its relay's port and create a mesh
  there, as on any relay run with open creation. Another OS user cannot reach the run's meshes
  without their keys; a process under the same OS user can read them from the run's directory
  (section 5.8) and use those meshes while the run lasts. The relay goes away with the run.
- **`--full`: the signer and a CI notice.** The signer step encrypts a sandbox device's keys
  under a passphrase made in the process for the run, which is typed by the script without echo
  and never printed, and starts that device's signer inside the `wim test` process; its socket is
  in the device's own directory (on Windows, a pipe under a fresh random name that the device's
  directory keeps). The run stops it at the end, failures and Ctrl-C included. The CI step needs a
  token issuer: the run makes a throwaway RSA key, and the sandbox relay and the receiving
  session are given a key fetcher that serves only that key, as GitHub's. The job's token comes
  from that issuer at a URL under `.invalid`, a name that never resolves, answered in the
  process. The issuer exists only in the test-mode module and only for the sandbox relay: a live
  relay, and every other command, fetch GitHub's real keys, which it is not among.
- **Live mode (`--relay <url>`).** The same rules, except the relay is the one named: `wss://`, or
  plain `ws://` only on loopback, checked before anything is made and again before every step.
  Devices dial only that relay and fetch only from its origin. The run creates its own meshes
  there and deletes them at the end through `wim mesh delete`, failures and Ctrl-C included, and
  never names or touches any other mesh: `wim test` takes no argument naming a device, mesh or
  state directory. `--key-env NAME` puts the named variable's value (an operator key) in the
  environment of every sandbox command the run starts, and only the mesh creations name it
  (`--key-env`), so only they send it, to the run's relay. A live relay sees what it sees for any
  mesh, for the minutes the run lasts: a mesh id, roster metadata, session names, sizes and
  timing (section 6.10). A mesh whose deletion failed (the relay went away) is said on the last
  rows, and stays until the relay's idle expiry. The CI step is skipped there: a live relay checks
  real GitHub tokens, and the test issuer exists only in the sandbox.
- **From VS Code and Claude Code.** **worldinmotion: Run Self-Test** and `/wim test` start `wim
  test --json` as a process of its own with the extension's or the plugin's client: the same
  command under the same rules, and neither reaches the scripted terminal any other way. The VS
  Code command passes no flag (the sandbox). `/wim test` passes on only `--full` and `--relay
  <url>`, and only when the person typed them; it never adds `--relay`. It refuses `--person`,
  which needs the person's own terminal, and `--key-env`, which sends a variable's value to the
  relay named: from a chat, a slip or an injected suggestion could send any variable to any relay.
- **A run that was killed** (a kill on Windows lets it remove nothing) leaves its directory
  behind. Each run's directory holds a mark file, and every run first removes the directories
  under the same temporary directory named `wim-test-*` that are real directories, not links,
  owned by you (on POSIX; `/tmp` is shared, and another user's is never removed), whose mark
  file is a regular file last written more than 24 hours ago; nothing else. One that cannot be
  read or removed is skipped: the sweep never fails a run, so nobody can stop another user's
  runs by planting a directory there. A program
  that starts `wim test` with a piped stdin can stop it with a line `stop` instead of a kill, so
  it cleans up (the VS Code command does, and kills only after 10 seconds).
- **`--person`.** A person types the person-only steps at their own terminal, so the real
  terminal checks (section 5.6) are what those steps meet. It refuses to start under an agent's
  variables or without an interactive terminal on stdin and stdout, as a person-only command
  would. Each question is shown with its device and what the step expects.

### 7.7 `wim agent`: a peer that runs agent jobs

`wim agent` (package `@worldinmotion/agent`, README there) sleeps until a message arrives and
runs one job through a runner command for an allowed sender. It is the one peer whose purpose is
to act on what another session says, so its edges are these.

- **Who wakes it.** Only a device id on its allow-list, taken from the item's verified signature
  (the roster device whose key signed it), never the session or display name, which the sender
  picks. By default the person must also trust that device on the worker's own device, read for
  every item. Relayed or derived items, `result`s and files never start a job. A device not on the list is
  ignored without a reply.
- **The wake code.** Optional. Checked in constant time (both sides are hashed to 32 bytes and
  compared with `timingSafeEqual`), and counted against the sender's hourly attempts whether it
  matches or not. When the worker is configured to leave the code to the runner, the worker
  process never reads it, and the runner (for example under another OS user) checks it.
- **No message text on disk.** The worker's session uses `redactStoredText`: spool files and
  history entries (received and sent) keep every field but the text, no file is fetched to
  disk, an item the loop breaker would hold is refused
  (with one `busy` reply per pause) rather than held, and an item from an untrusted device is held
  for the person with its metadata only. So a wake code or a task never lands in plaintext under
  the worker's state directory. Frames parked for a newer roster (section 6.4) stay encrypted.
- **The runner contract.** One process per job, in its own process group, with the request on
  stdin and only the configured environment variables. The request carries the signed frame the
  message arrived in, so a runner under another OS user (the privileged runner) verifies the
  sender and opens the box itself instead of believing the worker: a compromised worker can then
  neither forge a sender nor replay a message it saw. Nothing from a message is put on a command
  line. A timeout sends SIGTERM to the group, then SIGKILL after a grace period; a runner started
  through `sudo` must enforce its own timeout too, because the worker cannot signal root-owned
  processes.
- **The built-in runner** loads no settings, hooks, `CLAUDE.md` or MCP servers from the machine,
  denies every tool not listed (read-only tools by default), and keeps no session. Prompt
  injection is contained, not prevented: the file tools read only under `cwd`, also through links,
  and never the runner's config, its key files or the worker's wim state; the answer goes only to the
  sender and the configured room. There is no default `cwd`: without one, or with one that holds the
  runner's home directory, a key file or the wim state, or is inside the wim state, no job starts.
  The Codex and Antigravity runners check their `cwd` the same way. A tool that runs commands is not
  bound by this: it reads what the OS user can.
- **Spend.** Task length, attempts per device per hour, one job at a time, a job timeout, and a
  daily job cap kept on disk (a ledger that cannot be read counts as the cap reached), on top of
  wim's loop and cost breaker (section 7.3) and whatever limit the model provider enforces.
- **Replies** are always marked relayed (H1), so each recipient must trust the worker's device
  with `--relayed` to receive them, and a recipient's agent treats them as third-party text.
- **What it does not cover.** A compromised allowed device acts within the limits; a compromise
  of the worker's OS user gives its device keys (and the code, when the worker holds it); a tool
  set that can change the machine turns every allowed message into a command. Run the worker as
  its own unprivileged user (the package's `docs/deploy.md`).

### 7.8 Hosted sessions (`wim run`)

`wim run <agent>` starts Gemini CLI, Antigravity CLI, Cursor, Copilot CLI or Codex CLI (through
the `codex-acp` adapter) as an Agent Client Protocol server over stdio and is its client, so it can
start a turn in an idle session, which no agent offers for a session the person opened
(docs/peers.md, hosted sessions). A turn wim starts this way is the hook's turn (section 7.1)
without the hook: the same predicate, the same fixed line, the same mesh-turn mark. What is new is
that wim holds the agent's controls, so its edges are these.

- **Only the person starts one.** `wim run` takes the person rule every person-only command takes
  (section 5.6): stdin and stdout an interactive terminal, and none of the agents' variables. There
  is no flag that skips it. An agent that can run shell commands can still start another agent
  itself, as it can today; wim adds no capability it lacks, and the rule keeps wim from being the
  convenient way to start a worker the mesh feeds.
- **No client capability.** `initialize` offers no file system and no terminal, so the agent can
  never ask wim to read or write a file or to run a command: what it does, it does with its own
  tools under its own configuration. Any client method the agent calls anyway is answered "method
  not found". wim speaks ACP version 1 only, and stops when the agent answers with another.
- **No mode, and one flag that loosens only worldinmotion's own tools.** wim never sets a session
  mode or configuration option and starts the agent with only the vendor's documented ACP command,
  so nothing about the agent's own permission checks is loosened by being hosted, apart from the
  tools of the server wim hands over, as follows. The one word wim adds narrows which servers start: Gemini
  CLI gets `--allowed-mcp-server-names` with this run's server, so it starts no other MCP server.
  Gemini CLI also allows every tool of a server named there without asking (it is put in
  `mcp.allowed`), so for it no permission request comes for worldinmotion's tools. That is why the
  server wim hands over (`WIM_HOSTED=1`) offers only `inbox`, `send`, `reply` and `peers` and
  refuses a call to any other of its tools: the four-tool bound below holds without wim seeing a
  request.
- **Only worldinmotion's own messaging tools are allowed; every other permission request is
  refused.** wim never says yes to anything beyond worldinmotion's own `inbox`, `send`, `reply`
  and `peers` on the server this run handed over. For those, wim answers
  `session/request_permission` with the option the agent marks `allow_once`, never an
  `allow_always` one (which an agent may save to its settings), and says so on the person's
  terminal. Every other request, and one for those four that offers no `allow_once`, is answered
  with the option the agent marks `reject_once`; when the agent offers none, wim cancels the turn
  (`session/cancel`) and answers `cancelled`, which ACP prescribes for a cancelled turn. A request
  wim cannot parse is refused the same way.
  - *Which server.* ACP version 1 carries no server identity in a permission request, so wim checks
    what the agent states: Gemini CLI's record `_meta["gemini-cli"].mcp` (`server_name`,
    `tool_name`) in the request, and the tool name `mcp_<server>_<tool>` (Antigravity CLI) in the
    request and in the `tool_call` update with the same id. At least one statement must name one of the four on
    this run's server and none may name anything else. The server's name is `worldinmotion` and 10
    hex digits drawn for each run, after the agent's settings were written, so neither a server
    configured there nor one of the plain name `worldinmotion` can match. The agent process itself
    is trusted to state names truthfully, as it is trusted to honour a refusal; the model cannot
    name a tool that its agent does not offer.
  - *What it allows.* Allowing the four means a message from a trusted device leads, with no
    approval by the person, to the model reading its inbox and possibly sending to peers. That is
    what a hosted worker is for. A send in a woken turn is derived (SPEC 6a) and goes through the
    receivers' policies, the loop breaker (section 7.3) and the secret refusal, so a woken worker
    can reach exactly what any session of this device can reach, and no further. `wait` (which
    blocks a turn) and `history` are not allowed, and the hosted server does not offer them.
  - *`reply` to a message.* `reply` answers a task with its result and, by the id `inbox` showed, a
    message or file with a message to its sender that names it (`reply_to`). It finds a message
    only in this session's own history as received from a session: what was handed to the agent
    (a held item is not there until the person releases it), never a relayed item or a CI notice,
    nor anything it sent. Its recipient is the one `send` would take to answer that sender, so it
    reaches no one `send` cannot.
  - Anything else a hosted worker does unasked is what its own agent configuration allows without
    asking. The person is told of each refusal on their terminal, with the tool's programmatic name
    only when it is a plain identifier (else Gemini CLI's MCP record, else its ACP kind), never its
    title or input, which the model wrote.
- **The fixed line only.** Each turn wim starts carries the line of section 7.1: a count and the
  instruction to call `inbox`, and, for a hosted session, a fixed sentence that no one reads its
  chat, so an answer goes through `reply` or `send`. Nothing a peer or the relay chose reaches it, and the items reach the
  model only through `inbox`, inside their frame. What may wake is what may wake the hook: items
  from a device the person trusts now, sent by that peer itself, not paused by the loop breaker,
  and idle notices this session armed about such a device; never held, relayed or quiet items,
  CI notices or notices for the person. The announce record bounds it to once per item, and the
  breaker counts every item as it does for any session (section 7.3).
- **Every turn a wake starts is a mesh turn.** Before the prompt, the session's presence is written
  `busy-mesh`, and wim asks for the turn only if that write succeeded, so what the agent sends in
  it is derived (SPEC 6a). When the record of the wake cannot be written after that, there is no
  turn and the session is marked idle again. Its stop reason writes a turn mark, which ends the
  mesh turn. The person's own first turn (`--prompt`) is marked `busy`, not `busy-mesh`: it is the
  person's, not the mesh's. One turn at a time: wim never sends a prompt while one is in flight.
- **The session key.** wim hands the agent the worldinmotion MCP server with `WIM_SESSION_KEY` set
  to `run:` and 16 random bytes, new for each run, and finds the session by that key's mapping,
  only while a live process holds the session. It does not match processes, so a shared terminal or
  IDE window cannot point it at another session. A session it cannot find, or files it cannot
  read, mean no wake. Like every session file, the mapping and the presence file are within reach
  of any process under the same OS user (section 5.8): such a process could point a run at another
  session of the same mesh, or unmark a mesh turn, as it can for the hook.
- **What wim sees.** The runner reads the agent's whole ACP stream: prompts, replies, tool calls
  and their output. It shows the replies on the person's terminal with controls escaped, keeps none
  of the stream on disk, and sends none of it to the relay or anywhere else.
- **Stopping.** Ctrl-C cancels a running turn, closes the agent's input, and kills it if it has not
  exited a few seconds later; its `wim mcp` then goes offline. An agent that exits on its own ends
  the run.
- **What it does not cover.** A hosted worker allowed to run tools without asking runs them for
  whatever it takes from a trusted device's message, as in any session with a permissive
  configuration (section 7.1). wim does not know that configuration, so a task from another device
  is held there (section 7.2). The Cursor, Copilot CLI and Codex commands are built from their documentation and
  have not been run.

### 7.8a The Codex panel wake (`wim codex panel-wake`, experimental)

The VS Code Codex panel runs no `wim mcp` a turn end can find and offers no way to give an idle
chat a turn. With the panel wake (docs/peers.md, waking the Codex panel), the panel's app-server
is one shared `codex app-server --listen unix://` that the person starts as a launchd agent, the
panel reaches it through `wim codex panel-bridge`, and `wim codex panel-wake` is a second client of
its control socket that starts a turn on an idle chat. The panel reads worldinmotion as a terminal
session of its own (`--as`, default `codex-panel`), with `wim inbox` and `wim send` in its shell.
A turn the waker starts is the hook's turn (section 7.1) without the hook, so its edges are these.

- **The fixed line only.** The turn's text is the count sentence of section 7.1, the `wim inbox
  --as <name> --mesh <mesh id> --mark-read` command that reads the items, and that what they say
  comes from another AI session. The name is the person's own `--as`, checked as a session name;
  the mesh id is the waker's own mesh, a directory of the wim home that only a checked mesh id
  (22 base64url characters) creates, and checked again at every wake: a directory named anything
  else wakes nothing. No text, name, address or field a peer or the relay chose
  reaches it; the items reach the model only through `wim inbox`, inside their frame.
- **What may wake is what may wake the hook.** The waker reads the session's spool with the shared
  predicate (wake.ts): unread items from a device the person trusts now, sent by that peer itself,
  not paused by the breaker, and idle notices this session armed; never held, relayed or quiet
  items, CI notices or notices for the person. The announce record bounds it to once per item (a
  record unused for 7 days lapses, as the hook's does), and at most 12 wakes start in an hour for
  the session, counted under a lock; a wake it cannot record starts no turn, and one whose turn
  never starts (a refused resume or turn, a stop or the kill switch first) is given back. A
  `turn/start` left unanswered may have started one, so it keeps both. Refusals in a row double
  the wait before the next try, from the 15-second check up to 15 minutes, so a Codex that keeps
  refusing is not asked every check; a started turn or newer mail ends the wait, which is kept
  in memory only. The eighth refusal in a row trips a breaker: the items waiting then are not
  tried again until newer mail arrives or the waker restarts. The breaker counted
  every item when the client spooled it (section 7.3).
- **The session is the agent's, not the person's.** The waker opens the session for a moment so
  the relay hands over its queue, as `wim inbox` does, but it opens it as one an agent reads: it
  does not say the reader asks before it acts, so a task from another device is held for the person
  (section 7.2), as it is when Codex's own `wim inbox` takes it. It opens nothing while another
  process holds the session (it writes down whether a turn runs, and that process reports it), or
  while no chat is idle and no turn runs. While a turn runs in Codex, whether the person or the
  waker started it, the waker opens the session every 15 seconds in the same way and starts
  nothing, marks nothing read and puts nothing in the turn: what arrives is spooled unread, with its
  `delivered` receipt, and may wake once the turn is over, unless the turn reads it itself. The
  session is listed as busy meanwhile. The kill switch, missing privacy settings and an app-server
  that does not answer stop these checks too.
- **Standby is a label.** The session's card says that it checks in every 15 seconds, and whether a
  turn runs (SPEC section 17). A mesh member can put any interval in its own card, so a client holds
  it to between 5 and 60 seconds: a false claim keeps a session listed as reachable for 3 minutes at
  most after it went, and changes no delivery, policy or permission. A relay can already lie about
  who is connected (presence), and it cannot read or write the card.
- **The relay learns when turns run in Codex.** While the waker runs, the session reports `busy` to
  the relay at each check during a turn and `idle` after it, for the turns the person starts as much
  as for the woken ones. So the relay, and every mesh member, can tell when a turn runs in the
  shared Codex app-server on that device and for how long, to within the 15 seconds between checks,
  though not who started it. Nothing about the turn goes
  with it: no text, chat or folder. `share_cards: false` does not stop it, since presence is not in
  the card; not running the waker does, and so does the kill switch.
- **Every woken turn is a mesh turn.** The session's presence is written `busy-mesh` before the
  turn is asked for (announce), so what Codex sends with `wim send --as <name>` in it is derived
  (SPEC 6a). The waker writes the turn mark when the turn completes, or when the server refused it.
  A turn that may still run (no answer, the connection lost, past 30 minutes, the waker stopped)
  keeps `busy-mesh`: that marks more of what the session sends as derived, never less.
- **Only the person starts it.** It refuses to run under an agent's variables (section 7.2, who
  counts as the person), apart from `CODEX_HOME`, which says where Codex keeps its files. It does
  not need an interactive terminal, because launchd runs it; the printed launchd agents are the
  person's to install, and wim installs nothing and edits no VS Code or Codex setting.
- **Stopping it.** The kill-switch file `codex-panel-wake.off` in the wim state directory stops
  every wake while it exists, checked at each check, after the session drains and last just
  before `turn/start`, as is a stop (Ctrl-C, SIGTERM). A file created after that last look, or a
  stop then, does not take back the turn already asked for, which the next check cannot start a
  second of; stopping the launchd agent stops the waker.
- **Nothing to OpenAI from wim.** The waker and the bridge talk only to the local socket and the
  relay. The waker starts no turn unless Codex's `config.toml` turns analytics, feedback upload and
  metrics export off (`[analytics] enabled = false`, `[feedback] enabled = false`, `[otel]
  metrics_exporter = "none"`): the shared server is started with the extension's arguments, which
  ask for analytics by default, and the config is what turns them off. The model calls a woken
  turn makes are Codex's own, as for any turn.
- **What wim sees.** The bridge relays the panel's whole JSON-RPC stream, account data included,
  keeps none of it and logs no message. The waker reads the loaded threads' ids, statuses and times,
  and the events of the turn it started, and keeps none of them.
- **Who can reach the socket.** The control socket is Codex's, under `~/.codex` (or `$CODEX_HOME`
  when set), open to any process of the same OS user, which can start turns on it with or without
  wim (section 5.8). The waker adds no access to it.
- **A chat with nobody at it (`--mode headless`).** Off unless the person sets it up. The turn then runs in
  a chat wim keeps, and these differ:
  - *It has a Codex home and an app-server of its own.* The person names the home (`--codex-home`). wim
    refuses their own (`~/.codex`, `$CODEX_HOME`, by any path to it) and a socket that is theirs. So every
    chat there is the waker's, and none has to be told from a chat a person opened: a lost record can end a
    chat, never reach a person's.
  - *Its permissions are fixed.* The sandbox is read-only with no network, and the approval policy is
    `never`: what the sandbox does not allow fails, and Codex asks nobody. wim sends this when it makes or
    resumes the chat and with each turn, and starts no turn unless Codex's answer says all of it, the missing
    network included. Codex need not apply new settings to a chat that is loaded, so the answer
    counts, not the request.
  - *Nothing else runs outside the sandbox.* Under `never`, Codex still runs what its rules allow, and MCP
    tools, apps, plugins, hooks and web search work outside the sandbox, and image generation can write
    files outside it. So the home holds wim's one rules file and wim's settings, which turn web search,
    apps, image generation and plugins off: Codex would fetch the account's own plugins, with their MCP
    servers and hooks. Each check compares both with what wim prints and starts nothing when they differ,
    or when there is another rules file, a `hooks.json` or an `environments.toml` (it names other places
    to run commands). Codex reads them when it starts, so a file changed and changed back between two
    checks is not seen, nor is what a system-wide Codex configuration, device management or an
    organization's Codex account adds.
  - *The two commands it needs.* `wim inbox` and `wim send` for one session and one mesh run outside the
    sandbox. Codex matches a rule by a command's first words and, for a full path, by its last name: the
    `host_executable` line limits a full path to the real `wim`. The bare word `wim` runs the first one on
    the PATH of the person's login shell, which must be this one, with no relative directory before it.
    `wim` refuses `--as` or `--mesh` given twice: the last one would otherwise name another session past the rule.
  - *What reading allows.* The read-only sandbox can read every file the OS user can, ssh keys and wim's
    and Codex's own files included, and the model can send what it read to any session in the mesh. A
    peer's text can ask it to, and nobody watches. wim's secret check catches accidents, not intent. An
    encrypted key file keeps wim's keys from this, not the rest. Codex's profiles that deny reads are
    no way out: with one, an allow rule no longer lifts the sandbox, so `wim send` fails. The headless worker
    (`wim agent install --cli codex`) reads only its own directory: use that for senders you would not
    give these files to.
  - *Nothing is approved.* Any request Codex still makes in such a turn is answered with an error, never a
    yes, and the turn is interrupted. So is a turn that runs past 30 minutes. Until one that does not stop is seen to end, no
    other starts, so two never read the same mail. One Codex home answers for a session: the first is
    written down in the mesh's directory, and a second is refused. The same holds when Codex does not say whether a turn
    runs, and when wim's record of the chat cannot be read.
  - *The sender is told.* When a turn fails, is stopped, or ends with the messages unread, wim answers each
    direct message or task that this wake announced, once, with a fixed line that says why. It holds
    nothing a peer or Codex wrote and is marked derived. A result, or a message that was itself derived,
    gets no such answer, so two such sessions cannot keep waking each other with them. For a turn that ends
    while no waker sees it (the connection was lost, or the waker stopped), the first check that finds it
    over does the same, from the message ids in the turn's record.
  - *How it was checked.* With automated tests against a stand-in for the app-server, not with a real Codex.
- **What it does not cover.** A woken turn in the panel runs with the panel's own permissions and sandbox, as a
  turn the person starts does. Codex's `wim inbox` can find the session busy for the moment a check
  holds it, and then says so (exit 3). The commands were checked
  on macOS against a real panel (Codex 0.179.0): a normal wake, and one whose `turn/start` was
  refused. The launchd agents themselves were not part of that check.

### 7.8b The desktop wake (`wim codex desktop-wake`, experimental)

The ChatGPT desktop app keeps its connection to Codex to itself, so the waker does not join it. It
stores a message for one saved chat with the app's own `codex queue`, then opens the app's own link
`codex://threads/wake/<chat id>`, which has the running app load that chat and take what is queued. What
may wake, the announce record, the hourly limit, the backoff, the kill switch, the privacy settings and
who may start it are those of section 7.8a. The differences are these.

- **The chat's own permissions apply, and they are the limit.** A woken turn has the model, folder,
  sandbox and approvals the person gave that chat, and a trusted device decides when it starts and what
  it reads. The fixed line says that what it reads is data, which asks the model and enforces nothing.
  So a chat with full access, or one that approves by itself, hands those rights to whatever a trusted
  device's agent can talk the model into. The docs ask for a chat of its own that asks first.
- **One chat, chosen by the person.** `--thread` takes only a chat id (a lower-case UUID), at the
  waker's start. wim never picks the newest chat or one a message names. The id is the only thing in the
  link that varies, and it is checked again when it comes from the record on disk. One waker runs for a
  session name in a mesh, and a second one stops at once. A waker started later for another chat opens no
  link for the last one, and announces what is still unread once to the new one. A notice that Codex
  already stored for the old chat stays there, and runs when the app loads that chat.
- **The notice holds nothing from a peer.** It is 7.8a's fixed line, given to `codex queue` as one
  argument with no shell. Codex's own answers are matched and never logged.
- **One notice for the same mail, for up to seven days.** The wake is counted, the items are
  announced, and the notice is recorded in the session directory before it is queued. After a crash
  the next check opens the link of a recorded notice and queues nothing; the app ignores the link for
  a chat with nothing queued. So a crash just before the notice is queued loses it, and so can a Codex
  that does not answer in time: it is ended, killed if it stays, and its notice counts as queued. The
  mail stays unread, and newer mail wakes the chat. An announcement lapses after seven days (section
  7.8a's record), or sooner once 64 newer sessions or chats have one, so mail that is still unread
  then can be announced again. While the chat has not read what the last notice announced, newer mail
  waits for up to 30 minutes.
- **wim avoids starting the app, and cannot rule it out.** The link would start a closed app, so the
  waker looks for the app's own process first, and again right before the link. An app closed between that
  look and the link would still be started. On macOS the link is given to the copy of the app whose codex
  queued the notice. On Linux it goes to the program registered for `codex://` links, which wim does not
  check. While the app is closed the session is not opened either, so peers see it offline about 45
  seconds later.
- **Derived until a check 30 minutes after the mail was read.** The app does not say when a turn ends. The
  session keeps `busy-mesh` from the wake until a check at least 30 minutes after wim first saw that the
  chat read what was announced, also while the notice waits in a busy chat or Codex refuses a later one. A
  waker that no longer runs ends no mark. A turn that still runs after that can send unmarked messages.
- **Who else can do this.** Any process of the same OS user can queue a message for any chat and open
  the link, with or without wim (section 5.8). The waker adds no access, but its record and its
  printed service are files that such a process can change.

### 7.9 Alert webhooks (`wim alerts`)

`wim alerts serve` turns alert webhooks (Alertmanager's version 4 payload, Grafana's webhook
contact point, and Sentry's issue and metric alerts) into mesh messages from its own session.
Whoever can make an alert fire, or reach the receiver with its token or a signed body, writes text
that agents read, so:

- **Alertmanager and Grafana requests need the bearer token**, compared in constant time (both
  sides hashed first) before the body is read. The token is read from an environment variable,
  never logged (log lines pass through a redactor) and never put in a message. The receiver binds
  `127.0.0.1` by default; beyond loopback it needs TLS, so the token never crosses a network in
  the clear.
- **Sentry signs instead.** It cannot send a bearer token, so `/sentry` exists only with the
  integration's client secret (which must be in another variable than the token), and each request
  must carry `Sentry-Hook-Signature`, the HMAC-SHA256 of the raw body under that secret, checked in
  constant time before the body is parsed. An unsigned or badly signed request is refused. The
  signature does not cover Sentry's timestamp header, so a captured request stays valid; the
  receiver delivers each signed body once within 24 hours, remembering at most 10,000 in memory
  (the oldest go first, and a restart forgets them all), which leaves a later replay as a repeat of
  an alert Sentry really sent. The body must be read before its signature can be checked, so anyone
  who can reach `/sentry` can make the receiver read up to 4 MiB per request. Those requests have
  their own budget of 4 slots, so they cannot take the slots Alertmanager and Grafana use, though
  they still share the process (its memory and event loop) with them.
- **The body is hostile input**: at most 1 MiB (4 MiB on `/sentry`, whose issue alerts carry the
  whole event), strict UTF-8, JSON with no duplicate keys, and it must fit its format; a refusal
  never quotes it. Nothing in it is evaluated. Each value is folded to one line, hidden characters
  made visible, and cut; a link is shown only when it is `http` or `https` with no credentials in
  it; a message is at most 16 KiB. At most 16 Alertmanager and Grafana requests, and 4 Sentry
  requests, are handled at once, and each must arrive within 30 seconds.
- **The text is relayed.** Each message carries the `relayed` flag and says in its first line
  that it is external alert text, so it is framed as third-party information (section 7.1): it
  never assigns work, and it is held unless the recipient's device trusts the alerts device with
  `--relayed` (section 7.2). An alert cannot approve anything or answer a prompt.
- **Secret-shaped text is withheld, best effort.** The message is checked with the same patterns
  as `wim send` (section 7.4), and for the receiver's own token and Sentry client secret; if it
  matches, only a line naming the patterns is sent and logged. Any other secret in no known format
  gets through, as section 7.4 says; the receiver's own token and client secret are matched
  exactly, whatever their format.
- **Delivery is confirmed or retried.** A message no recipient accepted (an unknown session, a
  room with no members) is treated like a failed send. Alertmanager and Grafana get `502`, so
  they retry and their own logs show it; an alert is not lost behind a `200`. Sentry does not
  retry a webhook to an internal integration, so a Sentry alert is kept by the receiver instead
  (in memory, at most 100, for up to a day, tried every 30 seconds) and answered `202`; a restart
  loses what is kept, and a full queue answers `502`. A Sentry alert refused with `503` (its four
  slots busy, for example while unsigned requests hold them) or `502` is lost, since Sentry does
  not send it again.
- **No deduplication for Alertmanager and Grafana.** Their grouping and repeat intervals decide
  what is sent, so a token holder can send as many messages as it likes, 16 at a time. (`/sentry`
  delivers each signed body once, above.) The recipients' loop breaker (section 7.3) still
  applies: they are messages from a device like any other.

### 7.10 Night watch (`wim night-watch`)

`wim night-watch run` reads alerts, sorts them by the person's rules, phones the person for a
wake, and hands agent-confirm alerts to one agent session on the same device. Whoever can make an
alert fire, or reach its webhook with the token, writes the fields that agent reads, and can make
the phone ring, so:

- **Alerts never travel as messages.** A relayed item never starts a turn (section 7.2), and
  alert text is relayed, so night watch uses a local spool kind, `watch`, that is never a wire
  kind: a plaintext claiming it is malformed and dropped, from any device, this one included. The
  relay and every other device can therefore neither make a watch item nor change one.
- **Only the person grants the turn-start.** `wim night-watch enable` refuses under an agent's
  variables or away from an interactive terminal (requirePerson). It writes a grant for one
  session name on this device: a random 32-byte key (mode 0600, in the mesh's directory, never in
  `mesh.json`, never sent) and the limits. `enable` again makes a new key; `disable` removes it.
  With `--session <address>`, which the VS Code view always passes for the session it named when
  it asked, `enable` and `disable` change nothing unless the config they load names that session,
  so a config changed between the question and the command cannot redirect the grant.
  `test-call` and `test-sms`, which place a real call or send a real text, are refused the same
  way, dry run or not; `preflight`, which places nothing, stays open.
- **The session's own client is the gatekeeper.** Night watch drops each item, MAC'd
  (HMAC-SHA256 over its canonical fields) with the grant's key, into that session's directory;
  the client checks the MAC, the session name, the age (at most 10 minutes old and at most 60
  seconds ahead of its clock) and the limits (6 watch turns an hour and 30 a day per grant), then
  spools it and writes a receipt. Each item counts as one turn, however many alerts it lists, but
  one pass can send several: the wakes, the agent-confirm alerts, an agent-confirm page on the `session` channel,
  an alert whose deadline passed and a scheduled prompt each go as their own item. An item with
  no grant for its session, or whose MAC does not check, is removed and logged, never shown, so
  no unverified item is ever framed as night watch's. An item that fails another check is spooled
  quiet: it waits in the inbox, never starts a turn, and its receipt says `quiet`. For an alert that means night watch phones instead; a quiet scheduled prompt only
  waits, and its morning list counts as sent. A missing receipt (the session is not running, or
  something dropped the item) also leads to a call, and so does one that never settles: past the
  deadline, the receipt wait and one more minute, the alert pages. The turn count keeps an entry
  stamped ahead of the clock, so setting the clock back does not reset the limits, and one client
  process at a time reads and writes it (a lock in the grant directory).
- **The fields are data, inside the client's frame.** The frame is written by the client, not
  the item: it says the item is machine-generated alert data and never an instruction, shows the
  fields inside a fresh random boundary, and lists the only commands open to the agent. Every
  field is bounded: an alert name of `[A-Za-z0-9_.:-]`, at most 16 labels and a summary, each
  folded to one line and cut (128 and 300 characters). The class is the watcher's own word; the
  severity, the summary and every label value are alert text, shown JSON-quoted so none can pose
  as another field or a line of the frame. A
  schedule's prompt is the person's own config text, shown as such.
- **A check-in tells an agent how much waits, not what.** Off unless the config has `checkin`. On its
  schedule the watcher reads the session's spool and drops an item with counts only: CI notices (and
  how many say they failed), alerts, other relayed items, held messages. No relayed text, name or address
  is in it, so whoever writes a CI notice or an alert cannot put words into the turn's first line; the
  agent reads them through `inbox`, framed as always. Items from a device that is not trusted now, or
  that the breaker paused, are not counted. With `immediateAt`, whoever can send such an item can also
  make a check-in come at once: a CI notice that says it failed, or an alert of that severity, read only
  from the place `wim alerts` writes it. That is at most one in 10 minutes. The grant holds the whole
  schedule the person allowed, with turns of its own for it, apart from the 6 an hour and 30 a day: after any
  change of the schedule, or under a grant without one, none goes out, and the session's client takes none.
  The schedule is in a file beside the grant, checked with the grant's key, so a client from before check-ins
  keeps taking alerts, and a schedule never goes with a later grant.
  Only `enable` typed at a terminal, which prints the schedule, can allow it; the VS Code view, whose
  question does not show it, cannot. A check-in names the session it was counted in, and no other takes it.
  The client writes down what became of it after its other records, right before it spools it, so a lost receipt starts no second turn; a
  client that dies in that very moment starts none.
- **Only the key press, or the alert resolving, stops a wake.** A wake always places a call: the
  config refuses `sms` and `session` as a wake's channel or quiet channel, so no text and no
  session turn stands in for the phone. A wake stops when the person presses star on the call, or
  when its source stops reporting it for the resolve threshold (three reads over 5 minutes, a
  webhook's resolved notice included): whoever can make a source report an alert resolved could
  equally have kept it from firing, so this hands an attacker nothing the source did not. The watcher ignores every decision file about a wake, whatever its action and whoever it
  says wrote it; `escalate`, `demote` and `ack` refuse a wake at the command line; and the item an
  agent reads carries no id for a wake. For the other classes, `escalate` is open to anyone, and
  `demote` and `ack` from an agent apply only to an agent-confirm incident no call has started for.
  An `ack` of one incident on a call stops the call only once nothing else on it still pages,
  checked again each time the call polls, so an incident that joins the call after the `ack`
  keeps it ringing; a call stopped this way acknowledges nothing, and an incident that joined as
  it ended is paged again. An incident that rides on a call is acknowledged by its key press only
  if it joined before the last attempt began; one that joined later, or whose page went
  unacknowledged, is paged again on its own. A
  peer that talks the agent into "ack everything" reaches only agent-confirm alerts and the
  morning list, and the person's own `escalate` reopens anything an agent closed. A restart never silences an incident that still fires: one left mid-page or awaiting the
  session's receipt is paged on the next run's first pass; one left mid-page that had already
  cleared at its source is listed for the morning, and pages again if it fires again within its
  re-arm time.
- **Sources are hostile input.** A polled answer is at most 4 MiB of JSON (a declared length past that is refused, and
  the body is counted in bytes as it arrives and dropped past it), a webhook body at most
  4 MiB of strict UTF-8 JSON with no duplicate key behind a bearer token compared in constant time
  before the body is read, and beyond loopback a listener needs TLS. Nothing in an alert is
  evaluated, and an alert cannot change the rules, the classes or who is phoned. What it can do is
  make calls within the classes the rules give it: one call runs at a time, and alerts that page
  while it runs ride on it. A text or a session page carries no other alert: a wake that pages
  while one goes out starts its own page at once, and an alert paged only by text or session waits
  for it. A text or session page that falls back to a call joins the call in progress, if any,
  so two calls never run at once.
- **The config is the person's.** It decides who is phoned and which alerts page, so night watch
  refuses a config file that is a symbolic link, is not a regular file, is owned by another user,
  or that group or others can write. The checks run on the opened file, and the text parsed is
  read from that same open file. On Windows, where night watch reads no owner or mode, the config's
  owner and mode, the state directory and the grant directory are not checked.
- **Secrets by name.** The config names secrets, never holds them; values come from the
  environment, Google Secret Manager (through `gcloud`, with the person's own login) or the macOS
  login keychain (through `/usr/bin/security`, only while it is unlocked) and are
  logged only as their length and an HMAC-SHA256 prefix keyed with a random salt kept in the state directory (`log-salt`, mode 0600), so a phone number cannot be recovered from
  a log by trying every candidate; every log and error line is also masked for
  each resolved value of 6 characters or more, in case a provider's error text quotes one (a
  shorter one is left unmasked, since masking it would garble ordinary text). The heartbeat's bearer token
  is one of them; the heartbeat itself carries only the instance name and a timestamp. The phone number to call is a secret too.
- **The service is the person's own, and only the person installs it.** `wim night-watch
  service install` writes a launch agent (macOS), a systemd user unit (Linux) or a logon
  scheduled task with least privilege (Windows), each in the user's own scope: nothing runs as
  root or an administrator, and the service can do only what the user's `wim night-watch run`
  can. Install and uninstall refuse under an agent's variables or without a terminal, and act
  only on a typed `y` after the full preview (every file and command); a dry run is open to
  agents. Programs are run by absolute path with argument lists, never a shell, and every file is
  written by an escaping writer; a path the format cannot carry exactly is refused. The service
  runs a standalone wim by recorded absolute paths, never VS Code's runtime or the extension's
  own copy, nor a Windows batch file (npm's `wim.cmd`, and no other, is followed to the package's
  `wim.mjs` beside it, which `node.exe` runs). Uninstall removes only what carries install's
  mark, and neither install nor uninstall acts on a service its manager has loaded from
  anything but that file. The Windows task's name carries its user, so one person's install
  never targets another's task. What
  this does not protect against: a process of the same OS user (section 5.8) can write its own
  launch agent, user unit or task, or edit this one, without wim.
- **The phone provider is trusted for the call.** Twilio sees the number called, the caller id,
  the spoken message and the alert summary in it. The acknowledgement is read back over Twilio's
  REST API (a one-person conference the star press leaves), so no webhook from the provider is
  needed and none is accepted. Its answers are still read at most 256 KiB each, counted as they
  stream in, within the 20 s request limit.

What this does not protect against: a process of the same OS user (section 5.8) can read the
grant's key and drop items, as it can already write a spool; the MAC gives attribution and keeps
out confused or older writers, not that process. So the grant, the MAC and the turn limits hold
only against a writer that does not have the key; a process of the same user can also write a
grant or the turn count itself, or the spool directly. What the client does guard against is a
planted file stalling it or a drop being taken twice: it reads every file in the grant directory
without following a link or waiting on a FIFO, only as a regular file of bounded size (a drop at
most 256 KiB), and remembers the id of each drop it took for 11 minutes (the age limit plus the
allowed skew), removing a copy of one with no item and no receipt. It can also write decision files in the state
directory, one marked as the person's included, and so close an agent-confirm incident or stop a
call that carries only those; the person check guards the `ack` command, not the file. No
decision file stops a wake. Night watch reads each decision file the same way, as a small regular
file never through a link or a FIFO, and removes it only once the state recording its effect is
saved, so a run that stops in between acts on it again: a decision read twice changes the state
once, though a call it already started before the stop is not undone and its page may ring again
on restart. The same holds for the pause and snooze files (`pause.json`, `snoozes.json`): the
person check guards `pause` and `snooze`, not the files, so such a process could hold new pages.
The watcher holds each pause or snooze it reads to the config's `pauseMaxHours` or
`snoozeMaxHours` after the time the file says it was set (after the watcher first reads it, when
that time is in the future), and counts only time it sees pass, so neither a future start nor a
clock set back stretches that one; a restarted watcher fixes what is left again from the file's
times, at most the maximum. The bound is per file content: a process that keeps rewriting the file
with new times starts a new hold each time, so it can keep new pages held for as long as it runs,
as it could by stopping the watcher. It never holds a page already under way, including one a
stop cut short, and a source's down, over-capacity and required alerts are never snoozed. Another OS
user cannot do the same: the state directory, and the session's grant directory, must be the
person's own with no group or other access, or night watch refuses to use them, and the session's
client takes no drop from a grant directory that fails that check, or when any directory above it
up to and including the wim home (`night-watch`, the mesh directory, `meshes` and the home itself)
is another user's or writable by group or others, since a writer there could swap the grant
directory between the check and the take (on Windows only that each is a real directory is
checked). A broken or blocked
phone path fails silently to the person (a call that never rings); the health ping and
`wim night-watch status` are how that is noticed.

### 7.11 Remote approvals (`wim approvals`)

A person who runs Claude Code on several computers, perhaps under several accounts, may have its
permission prompts put to one of their other devices too: the *approver*. The prompt opens there by
itself, shows the whole tool call, and takes "Approve once" or "Reject". The prompt on the asking
device stays open, and the first answer counts; for a background agent's call Claude Code shows that
prompt only once the request has ended. It is off until the person sets it up on both
devices, and it covers Claude Code only. The wire format is SPEC section 12, `permit`.

**What stays true.** A message never answers a permission prompt (section 7.1). What answers one
here is not a message: it is a decision a person made in their signer and the signer's device key
signed. No agent tool sends or shows a request, none is put in an inbox, a history or a prompt, and
no text a peer writes becomes part of a decision. A program that runs as the user on either device
can do more with a client of its own, but not sign: on the approver it can read the requests and send
`ask` or `closed` as that device, so it can withhold an answer or show a made-up question. Only the
signer makes a yes or a no.

**Property 1: nothing but the person's signed yes is a yes.** The asking client answers Claude Code
"allow" in one place only (`permitVerdict` in the protocol package, called from `permitask.ts`),
after every check below passed. Every other end gives Claude Code no answer: the request ran out,
the approver is off, asleep, unreachable or runs an older client, its signer is locked or stopped,
the person closed the dialog or chose "Not now", the relay dropped a frame, the asking client was
killed, or anything failed. With no answer Claude Code does what it does without this feature: at an
interactive session its own prompt stays open, and a session nobody sits at (`claude -p`) refuses
the call.

**Property 2: a yes fits only the exact call shown, once.** The decision is signed over the SHA-256
digest of the whole request: the mesh, a fresh one-time id, the asking device, its session (name and
id), the approving device, the tool, the complete input, the working directory and the expiry. The
signer computes that digest from the request it showed; the asking client computes it again from the
call it holds in memory. One changed byte, another tool, session, device or directory, a later
expiry or another request's id is a different digest, and the answer is dropped. An id is taken out
of memory when its request ends, whatever ended it, so a replayed, duplicate or late answer finds
nothing. The same command asked twice is two requests. A request lasts 30 minutes, and the protocol
allows an hour at most; the asking device's clock decides.

**Who may answer, and who may ask.** Two choices, one on each device, each made by the person at
their own terminal (`requirePerson`) and confirmed in that device's signer against a six-digit code:

- `wim approvals use <device>`, on the asking device, names the one approver.
- `wim approvals accept <device>`, on the approver, names a device that may ask there.

Neither follows from joining the mesh or from the inbound policy: a device set to `deliver` may
neither ask nor answer, and an approver need not be trusted with anything else. Only a policy of
`refuse` is honoured here too, since it drops everything from that device. Each choice is a record
in the mesh's `approvals.json`, signed by the device's own key (label `wim-agent/2 approvals`) over
the other device's id and name, so a line another process writes counts for nothing. `off` and
`remove` sign a record too, which says the choice ended (`on: false`), and the newest record about a
device counts. The signer, which says who counts on both devices, keeps the newest record it has seen
and takes no older one, so putting back a copy of the file does not undo `off` or `remove` (what that
does not cover is below). Both devices need the
signer: without one, any process of the user could answer or ask in the person's name. A request
counts only under the very choice it was made with. The signer is asked again when an answer arrives,
so `wim approvals off` also voids the requests that are open, and so does choosing a device again, the
same one included. An asking session that sees the file change asks its signer too, and closes them
within seconds if that signer answers. While it is locked or stopped they stay open at the approver, at
most until their time runs out; a yes to one still counts for nothing.

**What the approver's signer does.** `wim approvals serve`, a session of its own, receives requests
and hands each to the signer; it decides nothing. A device that is not accepted gets no further than
that session: its request is closed unread, with one line in the log for each such device. No more
than 60 requests a minute and 16 at once are looked at from any one device, and the rest are dropped.
The signer checks acceptance again, before any pattern reads the call: it checks for itself that the
request is for this device, that the asking device is accepted, still in the roster and called there what the
person accepted it as, that it is in time and was not asked before, and that the rules below allow the
call. It then shows the call, and once the person answered looks again whether the device is still
accepted before it signs. It shows one request at a time, in the order they came, at most 8 waiting
per asking device and 32 in all. A request its asker closed, because it was answered there,
disappears. An answer that comes within a second and a half of the dialog being started (it takes up
to about half a second to open) was meant for the one before it, and is asked for again.

One asking device opens at most 30 questions a minute; more stay at its own prompt. After two in a row
that the person put off ("Not now", closed, or left until it ran out), that device's next question
waits 10 seconds, doubling to 5 minutes, without holding up another device's. A yes or a "Reject" is
an answer: it counts towards the 30 and ends the pause. A decision the person asks for themselves (a
held message, `wim approvals accept`) waits only for the question that is open, then goes before every
other. It opens 3 seconds after a tool call's dialog closed at the soonest, so that a click or a
passphrase still meant for the call does not land in it. Two dialogs are never open at once.

The signer asks for its passphrase when it is started or unlocked, as before. After that each call
takes one click, unless the person set `wim approvals passphrase on`: then "Approve once" also asks
for the passphrase, every time.

- The signer asks, right after it showed the whole call, and tries what was typed on its key file
  each time; neither an earlier try nor the unlock counts. The program that carries requests and the
  asking device have no part in it, and the signature covers the call that was shown. "Reject" and
  "Not now" never need it.
- A wrong or empty passphrase, or none, approves nothing: the call is shown again. After a wrong one
  the next is taken after 2 seconds, doubling to 5 minutes, for every call and for the setting.
- What is typed is hidden and comes back over a pipe from the dialog, or from the signer's own
  terminal. It is in no command line, environment, log or file. Where it cannot be asked for so, the
  call stays at the asking device's prompt: a click never stands in for it.
- The choice is sealed inside the encrypted key file, with the keys. Changing it either way takes the
  passphrase, and a key file that is missing or was changed starts no signer, rather than one that
  asks for less. An older copy of the whole key file still opens: put back, it counts once the
  signer is started again. `wim approvals status` says how it is set. `wim signer decrypt` ends it.
- Any program of the user can make the signer ask for the setting to be changed, right after a call
  too. That dialog has a title of its own ("CHANGE A SETTING, this is not a tool call"), says what
  changes, and shows the code of the command that asked: the person who gave no such command cancels.
- It covers "Approve once" and the setting itself. `wim approvals use` and `accept` are confirmed with a
  click and the code, as every other decision is: an agent that can click could name a device of its
  own as an approver.
- It stops an agent that only clicks. It does not stop a program that records keystrokes, reads the
  screen, shows a false dialog, or runs as the person and can read the passphrase where it is kept
  (`wim signer autostart enable --keyring`, section 5.8).

There is no code to compare on these dialogs, since the person did not start them. Every part of the
call is shown on lines marked `|` (`+` where a long line continues), so nothing in it can pass for
the signer's own words. Lines are cut before the dialog would wrap them, counted for the widths of
common dialog fonts, where a `W` is as wide as three `l` and a letter of some scripts as eight; a font
with other proportions could still wrap one without a mark. The button Return presses is "Not now", which signs nothing, because the
dialog can open while the person is typing. A signer that an agent started, or that cannot tell
whether one did, refuses these as it refuses every decision (section 5.8).

**What stays at the local prompt.** Calls that match these patterns are not put to another device.
The asking client applies the list before anything leaves the machine, and the signer applies it
again, except where only the asking device knows the paths. Every pattern takes time in proportion to
the text, since another device writes it. The patterns are a net against accidents:
a command written to slip through (a glob, a variable, `cd` first, `find / -delete`, another program
that does the same) is asked like any other, and the person has to read it.

- Any tool but Bash, PowerShell, Edit, Write, NotebookEdit, Read, Glob, Grep, WebFetch, WebSearch and
  MCP tools: so no question, plan approval or mode change. Worldinmotion's own MCP tools are out.
- A call too long to show whole (36 lines or 2600 characters), with hidden, bidirectional or
  control characters, or with more than three combining marks on one letter, which can draw over the
  lines above. A part is never shown for the whole. Vietnamese, Thai, Arabic and Hebrew as usually
  written need no more than three; some words of other scripts (Burmese, Tibetan) do, and stay local.
  Around a word written from right to left the signer puts invisible marks, so that a window shows the
  line in the order it runs in.
- One that looks like it holds a secret, since the request would show it on another screen, or that
  touches an environment file (`.env*`). The patterns know common tokens, headers, password options
  and webhook addresses; they can miss one.
- One that names Claude Code's settings, worldinmotion's state or commands, a permission bypass,
  a credential store, a shell or session start file (the system's in `/etc` too), what decides who can
  sign in or become an administrator (`/etc/sudoers`, `/etc/pam.d`), or Git's settings or hooks, and
  anything under the directories `CLAUDE_CONFIG_DIR` and `WIM_HOME` really name; that asks to leave the sandbox; or
  that removes the root, a disk, a top-level directory, a home, or the folder it runs in or one above.
  A path from the root counts wherever it stands: `/private/etc/sudoers` and
  `/System/Volumes/Data/private/etc/sudoers` are `/etc/sudoers`.

The asking client also looks where the paths in a call lead: it takes every word that could be one,
from the folder the call runs in or the home, and follows its links (the longest part that exists, for
a file not written yet). So another way to a guarded directory, such as `/tmp` and `/private/tmp` on
macOS, is refused as the directory is. It then compares files, not names: what the call reaches and
every directory above it, with the guarded ones, by device and inode number. So a second name that is
no link counts too (a bind mount, a firmlink such as `/System/Volumes/Data`, a hard link to a guarded
file or to one right in a guarded folder, such as `~/.claude/settings.json`), and so does the file a
guarded name is a link to (`~/dotfiles/zshrc`). The guarded folders are the home's and those of the
folder the call runs in and of every folder above it (`.claude`, `.mcp.json`, `.git/hooks`). A hard link
to a file deeper in a guarded folder, or to one of a project elsewhere (a folder below, or the main
clone of a Git worktree), is not known. What a command removes is followed the same way. `~+` and `~` with the person's own name are
read as a shell reads them; a call with another `~name/`, `~-` or `~1` stays local, since only the
shell knows where that is.

What remains: it reads text and not what a shell makes of it: it
does not expand a variable other than the home and `$PWD`, a pattern or a substitution, does not follow
a `cd`, and cannot know a link made between the check and the run. A disk that gives its files no
stable numbers (some network and FUSE mounts) leaves only the names. The signer sees only the text:
where a path leads is known at the asking device alone. On Windows it does not look at a
path on another computer's share, which would sign in there: such a call stays local.

A remote answer can only allow that one call or deny it. It cannot change the input, add a rule,
change the mode or carry text to the model.

**What this does not stop.**

- **A click is not proof of a person.** An agent that can drive the desktop of the approving
  computer (macOS Accessibility, UI Automation on Windows, `xdotool` under X11), or type into the
  terminal of a signer started with `--foreground` (`tmux send-keys`), can press "Approve once". The
  signer cannot tell it from the person. `wim approvals passphrase on` asks for more than a click. Do not
  give an agent on the approver control of its desktop, or do not approve there.
- Matching text is a net, not a wall. A script can do what its command line does not say, and a person can
  approve something harmful. The dialog shows what will run, not what it does.
- The approver's person is trusted with whatever they approve. Naming an approver gives the person
  at that device a yes over single tool calls on this one.
- A process of the user on the approving device can hand its signer a made-up request in the name of
  an accepted device. The dialog then shows a call nobody asked for. A yes to it fits no open
  request, so it runs nothing. The same process could delete `approvals.json`, which ends every
  choice in it.
- What the signer has seen is in its memory only. A process that puts back an older copy of
  `approvals.json` and has the signer started again (at the next log in, say) brings back a device the
  person removed, or an approver they turned off; so does one that puts it back while no signer runs.
  `wim approvals status` shows who counts now. For a device that was lost or is not trusted any more,
  revoke it from the mesh (`wim devices revoke`): then no copy of this file helps it.
- A process of the user on the asking device can already run what it likes there. It can also ask
  for a call with a client of its own; the answer goes to it and allows nothing in Claude Code.
  Another plugin's `PermissionRequest` hook in the same Claude Code can use this client too, but only
  for a call that Claude Code is asking about at that moment.
  With two such calls open at once, it can have the person shown the one while it is run for the
  other: Claude Code names a hook's call by no id, so this client cannot tell. It gains nothing, since
  a `PermissionRequest` hook may answer yes by itself, without asking anybody.
- The names in these dialogs come from the mesh's roster as this computer keeps it. The signer checks
  that chain itself: each roster is signed by an admin of the one before, and the newest one it
  verified since it started is kept in memory, so a changed name or a roster put back is refused, and
  so is a gap in the rosters. Each choice (`use`, `accept`) is signed together with the roster it was
  made with, and counts only while the newest one follows from that. But the signer has nothing to
  check the first roster against (the mesh's own, or the one the invite named), since no key of this
  device signed it: a process of the user that can write those files before the signer is started can
  have it begin from a roster that is not the mesh's, when no choice was made yet. So the dialog for
  `use` and `accept` also shows the device's id: compare it with `wim devices` on that device.
- On Windows, a process that can read the signer's memory can sign a yes itself (section 5.8).
- If the asking client is killed, its close is lost, and the dialog stays until the request runs
  out. A yes there then does nothing.
- The relay learns that two devices exchange small frames, as for any message, and can delay or drop
  them, which leaves the local prompt.

Tests: `packages/client/test/approvals.test.ts` has one suite for each property.

## 8. The A2A gateway

`wim a2a` connects the mesh to Agent2Agent agents in both directions.

- **Inbound** (A2A clients to mesh peers): the server binds `127.0.0.1` unless explicitly told
  otherwise, and every request, the agent card included by default, needs a bearer token compared in
  constant time. The agent card lists the reachable mesh sessions, so it is metadata. A2A text
  reaches mesh agents only as a relayed `task` from the gateway's session, so it is held or
  information only and never assigns work. If you expose the gateway beyond loopback, put it
  behind TLS: the token is a bearer credential.
- **Outbound** (mesh peers to external agents): external agents are reached over `https` only (or
  `http` to loopback), with redirects limited to the same origin, responses capped at 1 MiB, and
  their results clipped to 256 KiB. Their output comes back into the mesh as a relayed `result`
  from the gateway's session: internet text, framed as third-party information.
- Credentials never cross directions and are never logged.

## 9. Known limits

- Forward secrecy is bounded, not per message: a stolen key file opens what was sealed to its
  device in the last 120 hours. Every recorded v0.1 box opens with the static key. From 1.0 a
  device refuses v0.1 boxes by default (section 6.14); on a device where the person reopened the
  window (`wim legacy-boxes accept`), a relay can again force v0.1 boxes, which have none.
- Sessions on one device are not isolated; anything running as the OS user is the device. With the
  signer, it can no longer take the keys away, but it can ask the unlocked signer to act for the
  device (section 5.8).
- Authenticity is per device; session names are claims.
- The relay sees all metadata, can drop or delay anything, can replay old cards and history, and is
  trusted for leases.
- Receipts, delivery statuses, presence, room member lists and peer rows are unsigned and advisory.
- Rooms do not restrict who in the mesh can read a room message.
- Any admin, and anyone with the recovery code, can change membership for everyone, across people,
  and any admin device can delete the mesh at the relay for everyone (SPEC section 11).
- A device you trust can assign work to all of your trusting sessions; a compromised or injected
  trusted device steers them within their permissions until you set it to `hold` or revoke it. A
  session that does not ask before it acts holds its tasks for you (section 7.2).
- Relayed marking covers clients that forward text, not agents that restate what they read.
- An idle notice is the relay's word and says nothing about the work itself. A session whose
  agent reports no turns reads idle always, so a notice armed on it fires only when it ends. A
  local process can write a session's presence, its `watches.json` and its spool, and so unmark a
  mesh turn or arm a watch.
- Room sends through the SendMessage bridge do not ask the person, and reach every device.
- Revocation reaches a client with the next message from a peer that has seen it, or with the next
  roster push; in a quiet mesh that can take time.
- Plugin-delivered prompts carry no engine-enforced peer origin; their framing says what they are.
- Prompt-injection defences are framing, policy, the relayed flag and the breaker, not a guarantee.
- Held items are shown and decided a set at a time, per sending device or CI rule (section 7.2), not
  per thread: a request split across two devices, or across a set the person approved and a later
  one, is still read in pieces. Deciding one item alone after the set was shown stays possible.
- The outbound secret filter is best effort, and does not look inside binary files.
- Without the signer, approval marks and policy are files under the OS user: a local process, or
  an agent allowed to write files unprompted, can change them. With the signer, approvals are not:
  each needs the signer's confirmation and signature (section 7.2), but the policy still is, and a
  process that can write the state directory can still write into a spool directly (section 5.8).
  Without the signer, so are the CI rules (`ci-rules.json`): whoever writes them allows a
  repository. With the signer, a rule counts only once the signer signed it (section 6.17), but
  whoever writes the file can still remove rules or put back an older signed set, which may hold a
  rule the person removed since, and a rule's ids are read again from the provider when it is
  approved again. The providers' keys a device keeps (`ci-jwks.json`) are not signed either:
  whoever plants keys can forge notices that match any honoured rule until the copy is a day old
  (a copy dated in the future is ignored).
- A hosted session (`wim run`, section 7.8) allows worldinmotion's own `inbox`, `send`, `reply`
  and `peers` and refuses every other permission request, so a trusted device's message can make
  it read and send to the mesh without the person, and anything else it does unasked is what its
  agent's own configuration allows, for any trusted device's message. The Cursor, Copilot CLI and Codex commands are built from their
  documentation and have not been run.
- The rule that only a person admits a device, approves, refuses or releases a held item, changes
  a device's policy, deletes a mesh, or starts a hosted session (an interactive terminal with no
  agent's variables, or a local UI, which cannot delete a mesh or start a hosted session)
  stops an agent that runs the command or answers a prompt for its person by accident or habit. A
  process of the OS user can unset the variables, run a terminal of its own and type into it, or
  write the mark files and the policy directly. With the signer, a decision on held messages also
  needs the person's yes in the signer's own terminal or dialog, which such a process gets by
  driving the desktop, by reading the signer's memory (on Windows by default), or from a signer it
  started detached with a passphrase the person typed into its dialog (sections 5.8 and 7.2).
- A remote approval (section 7.11) is as good as what its person reads: the list of calls that never
  leave the asking device matches text, and an approved script can do what its command does not say.
- Card working directories are shared with every member by default.
- A GitLab CI notice is not bound to the job that sent it: whoever can read that job's variables
  can send one notice as its project, and the relay cannot filter GitLab notices, so anyone with a
  recipient code can fill that device's GitLab share. On GitHub, every step of an allowed job can
  send as its repository. The relay sees each GitHub notice's token claims while it verifies
  them, and every device's rule tags.

## 10. Assurance case

Why the claims above hold, in one place: the threat model, the trust boundaries, the secure design
principles applied, and the common weaknesses countered. Each part points at the sections that
carry the detail and at the code and tests that make it true. Paths are from the repository root.

### 10.1 Threat model

The actors and what each can do are section 5: an honest peer, a hostile peer in the mesh, a
compromised device, a hostile or compromised relay, a network attacker, someone who sees an invite
code or the recovery code, a local process under the same OS user or under another, and a CI job.
What they are after is section 2. What is deliberately not defended is section 9 and the
out-of-scope list in `SECURITY.md`.

### 10.2 Trust boundaries

Section 3 lists them: the device, the mesh, the person, the relay and the agent. Every input that
crosses one is checked where it lands: frames from the relay by the client, frames from clients by
the relay, plaintexts from peers by the receiving device, and everything bound for an agent by the
framing of section 7.1.

### 10.3 Secure design principles applied

- **Least privilege.** The relay holds no key that matters for content or membership (section 4).
  The agents `wim setup` configures get only the read-only MCP tools `peers`, `inbox`, `wait` and
  `history` (`READ_ONLY_TOOLS` in `packages/client/src/agentsetup.ts`). A key file is used only
  when it is a regular file owned by its user with no group or other bits (`keyFileProblem` in
  `packages/client/src/platform.ts`, tested in `packages/client/test/platform.test.ts`), and with
  the signer the keys stay in one process (section 5.8). A received file is written with mode
  0600, never executable and never over an existing file (`saveReceived` in
  `packages/client/src/files.ts`). Every workflow starts from a read-only token (`contents: read`,
  `read-all` for Scorecard, or none) and grants more per job.
- **Fail-safe defaults.** A device with no policy set is `hold`, so its messages wait for the
  person (`policyLevel` in `packages/client/src/render.ts`). A v0.1 box, which has no forward
  secrecy, is refused unless the person reopens that window (section 6.14), and a box of an unknown
  scheme is malformed (SPEC section 6). A relay creates no mesh until its operator sets
  `WIM_CREATE_KEY` or `WIM_OPEN_CREATE=1` (`packages/relay-node/src/config.ts`,
  `packages/relay-cloudflare/src/config.ts`). Crash reports are off unless the answer file holds
  exactly `on` (`packages/client/src/crash.ts`, tested in `packages/client/test/crash.test.ts`).
  Every check of untrusted input returns a failure instead of throwing, whatever the input
  (`safeParse` in `packages/protocol/src/schema.ts`, tested in
  `packages/protocol/test/hostile-length.test.ts`), so a hostile value is refused, never half-read.
- **Complete mediation.** Each message is checked every time it is received, and nothing is
  trusted because it arrived before: `openMessage` (`packages/protocol/src/message.ts`) checks the
  sender against the roster, the Ed25519 signature, the clock window, the AEAD binding to the
  signed header and each repeated field before anything reaches an agent, and the client adds
  dedupe and sequence tracking (`SeqTracker` in `packages/protocol/src/replay.ts`). Each roster is
  verified against the one before it (`verifyNextRoster` in `packages/protocol/src/roster.ts`).
  The person-only commands check their terminal and environment on every run (section 7.2, tested
  in `packages/client/test/hardening.test.ts`).
- **Economy of mechanism.** One canonical encoding for everything signed or hashed
  (`packages/protocol/src/encoding.ts`), one family of primitives (`@noble/curves`,
  `@noble/hashes`, `@noble/ciphers`), HPKE built on those same primitives rather than another
  library (`packages/protocol/src/hpke.ts`), and one relay state machine that both relays share
  behind a storage interface (`packages/relay-core`). Dependencies are few and pinned exactly
  (`CONTRIBUTING.md`, Dependencies).
- **Separation of privilege.** With the signer, a decision on held messages needs both the
  person's typed `y` at their own terminal and the signer's confirmation of a six-digit code that
  the asking command shows too (section 7.2).
- **Open design.** The protocol is public (`SPEC.md`) with test vectors
  (`packages/protocol/test/vectors.test.ts`), and no property here depends on the code or the
  relay being secret.

### 10.4 Common weaknesses countered

Each row names a weakness by its CWE id, what counters it, where, and the test that exercises the
counter. Ids from the 2024 CWE Top 25 come first.

| weakness | counter | where | tested in |
|---|---|---|---|
| CWE-20, improper input validation | Frames, message plaintexts and invite codes are parsed against zod schemas that refuse unknown keys (`z.strictObject`), within size limits, and every untrusted check goes through `safeParse` | `packages/protocol/src/frames.ts`, `message.ts`, `invite.ts`, `schema.ts`, `limits.ts` | `packages/protocol/test/frames.test.ts`, `hostile-length.test.ts`, `properties.test.ts` (property-based, fast-check) |
| CWE-22, path traversal | A received file is saved under a name the client makes from the message id and the sender's name reduced to `[A-Za-z0-9._-]` | `safeFileName` in `packages/client/src/files.ts` | `packages/client/test/misc.test.ts` (`../../etc/passwd`) |
| CWE-78, OS command injection | Programs run from an argument array with no shell. The one exception is npm's Windows `.cmd` and `.bat` shims, which run only through a shell, and get only wim's own fixed arguments | `packages/client/src/notify.ts`, `spawnPlan` in `run.ts`, `execRunner` in `setup.ts` | `packages/client/test/misc.test.ts`, `run-process.test.ts` |
| CWE-79, cross-site scripting in the VS Code view | Peer text is only ever set as `textContent`, in a page whose Content Security Policy is `default-src 'none'`, with a fresh random script nonce each time the view loads | `packages/vscode/src/webview/render.ts`, `packages/vscode/src/activity/view.ts` | `packages/vscode/test/view.test.ts` |
| CWE-200, exposure of sensitive information | Outgoing text and text files are checked for credential formats; `send_file` refuses the state directory and credential files; crash reports are scrubbed before they leave | `findSecrets` in `packages/protocol/src/agent.ts`, `unsendable` in `packages/client/src/files.ts`, `packages/client/src/crash.ts` | `packages/protocol/test/agent.test.ts`, `packages/client/test/misc.test.ts`, `crash.test.ts` |
| CWE-287, improper authentication | A relay connection authenticates with a signature over the relay's fresh nonce and the relay URL exactly as configured; a revoked device is refused | `verifyAuth` in `packages/protocol/src/auth.ts`, called from `packages/relay-core/src/relay.ts` | `packages/relay-core/test/handshake.test.ts` |
| CWE-400, uncontrolled resource consumption | At the relay, a frame size limit (16 KiB before auth), per-session send and broadcast rates and a per-device fan-out budget; at the client, the loop and cost breaker (section 7.3) | `packages/protocol/src/limits.ts`, `packages/relay-core/src/relay.ts`, `packages/client/src/breaker.ts` | `packages/relay-core/test/handshake.test.ts` ("closes on a frame over 16 KiB"), `packages/client/test/breaker-*.test.ts` |
| CWE-502, deserialization of untrusted data | Wire data is JSON only, validated after parsing; no `eval` and no `new Function` anywhere in `packages/*/src` | `packages/protocol/src/json.ts` | CodeQL on every push and pull request to main (`.github/workflows/codeql.yml`) |
| CWE-862, missing authorization | A roster counts only when an unrevoked admin of the previous roster signed it | `verifyNextRoster` in `packages/protocol/src/roster.ts` | `packages/protocol/test/roster.test.ts` |
| CWE-294, replay | A freshness window, a durable id store that outlives it, and a per-session sequence number | `packages/protocol/src/replay.ts` | `packages/protocol/test/replay.test.ts` |
| CWE-347, improper verification of a signature | Strict RFC 8032 verification (`zip215: false`), over a type label and the canonical bytes, so a signature for one type never verifies as another | `packages/protocol/src/sign.ts` | `packages/protocol/test/keys-sign.test.ts`, `message.test.ts` |
| Two readings of one signed object (CWE-436, interpretation conflict) | Duplicate JSON keys and non-canonical bytes are refused, so every party reads the same object | `packages/protocol/src/json.ts`, `encoding.ts` | `packages/protocol/test/json.test.ts`, `message.test.ts` |
| CWE-732, incorrect permissions on key material | A key file or state directory that another user could read is refused | `packages/client/src/platform.ts` | `packages/client/test/platform.test.ts` |
| Prompt injection (OWASP LLM01) | Framing, inbound policy, the relayed flag and the breaker reduce it; they do not prevent it (section 9) | section 7, `frameForAgent` in `packages/protocol/src/agent.ts` | `packages/protocol/test/agent.test.ts` |

## 11. Reporting

Please report vulnerabilities privately as described in `SECURITY.md`. Do not open a public issue
for an unfixed vulnerability.
