# Forgetting sessions and devices

The relay lists an offline session until it forgets it (after 24 hours with nothing queued, or
later), and a retired machine's sessions can linger in every list for days. Forgetting hides them
from **this device's** lists. It is a local hide-list, never a revocation.

## Forget and bring back

[Terminal]

```sh
wim peers forget reviewer@old-laptop        # one offline session
wim peers forget --device old-laptop        # every offline session of a device
wim peers --all                             # lists everything, forgotten ones marked `forgotten`
wim peers unforget reviewer@old-laptop      # list it again (or name the device)
```

In VS Code, **Forget Session** (on an offline session) and **Forget Device** (on a device) in the
Mesh view do the same after a confirmation, and **Bring Back Forgotten Sessions...** lists the
ones you pick again ([the extension](../packages/vscode/README.md)).

## What it changes

- **Only this device's lists.** A forgotten session is left out of `wim peers`, the MCP `peers`
  tool (`all` lists it, marked `forgotten`), the Claude Code `/wim` pane and ListAgents, and the
  VS Code Mesh view.
- **Nothing else.** No message is sent. The relay keeps the session (its name, queue and rooms),
  the roster keeps the device, its trust policy is unchanged, other devices see nothing, and
  history is kept. A send to a forgotten session is still routed or queued, and what it sends
  arrives as before. It is a view, not a block list.
- **A session that comes back online is listed again** at once, and stays listed until you forget
  it again. One that is on standby (it connects at a regular interval) counts as online.
- **Forgetting a device** hides each of its sessions that is offline now; its online sessions stay
  listed, and the command names them. It also works for a device no longer in the roster whose
  sessions the relay still lists.

To remove a device from the mesh, an admin revokes it: `wim devices revoke <name>`. That changes
the signed roster for every device, and is permanent.

## Refusals

- an address the relay does not list, a session that is online, or this session itself;
- a bare name without `@device` (the message names each address it could mean);
- this device, or a device neither the roster nor the relay knows.

Forgetting is the person's: under an agent's variables (`CLAUDECODE` and the others in
SECURITY-MODEL.md section 7.2) `wim peers forget` and the extension's events process refuse it,
since an agent could otherwise hide a peer from you. Bringing one back is allowed anywhere: it
only shows more.

The list lives in `meshes/<mesh>/forgotten.json` in the state directory
([design.md](design.md#forgetting-a-session-or-a-device) has the details).
