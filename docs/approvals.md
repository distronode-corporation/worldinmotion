# Answering permission prompts from another computer

When Claude Code asks "Do you want to run this?" on one of your computers, `wim approvals` can open
the same question on another one: the whole request, with **Approve once** and **Reject**. It opens
there by itself. The two computers can use different Claude accounts or organisations; they only
need to be devices of the same mesh.

It is off until you set it up on both computers. It works with Claude Code only.

The prompt on the first computer stays open too, and the first answer counts. If the other computer
is off, asleep or does not answer in 30 minutes, nothing is approved and that prompt is still there.

A background agent's call is different: Claude Code (seen with 2.1.321 and 2.1.355) shows no prompt for
it on the first computer while the other one is asked. It comes once that request ends, so if nobody
answers there, such a call can wait up to 30 minutes. `wim approvals off` ends the wait.

## What you need

- Both computers in one mesh ([first run](first-run.md)), with a `wim` that has this command
  (`wim help approvals`).
- The Claude Code plugin of the same release on each computer that asks.
  If your organisation allows only managed hooks there, install it as a managed plugin
  ([why](../plugins/claude-code/README.md)); otherwise no request is sent.
- The [signer](first-run.md) on both: `wim signer encrypt`, then `wim signer start`, in a terminal
  you opened yourself. Without it, any program that runs as you could answer in your name.

## Set it up

Below, `imac` is the computer you want to answer at, and `laptop` one that asks.

1. On the laptop, in your own terminal:

   ```
   wim approvals use imac
   ```

2. On the iMac, in your own terminal:

   ```
   wim approvals accept laptop
   wim approvals autostart enable
   wim signer autostart enable
   ```

Both `use` and `accept` show a six-digit code and ask you to confirm in that computer's signer.
Confirm only if the signer shows the same code.

`wim approvals autostart enable` starts showing requests now and after each log in. Without a login
item, `wim approvals serve` shows them for as long as it runs in a terminal. `wim signer autostart
enable` starts the signer at log in too, which asks for your passphrase then, once. After that each
request is one click, or a click and the passphrase if you want that ([below](#who-can-click)).

For more computers, run `use` on each one and `accept` for each on the iMac. Requests from several
computers wait their turn and open one at a time.

A computer in more than one mesh needs `--mesh <id>` with these commands. `autostart enable` starts
`serve` for that mesh, now and at log in: there is one login item for each state directory, so
enabling it for another mesh replaces it. For a second mesh run `wim approvals serve --mesh <id>`.

`wim approvals status`, on either computer, says who asks whom and whether the other one answers.

**Several Claude accounts on one computer.** With `CLAUDE_CONFIG_DIR` set, each account has its own
wim state directory, and so is its own device with its own name. Run `use` once for each, with the
same `CLAUDE_CONFIG_DIR`. `/wim status` in a Claude Code tab shows which directory it uses.

## What the window shows

Who asks (session, device name and id), the folder, the tool, and every argument in full. An MCP
tool shows its server and tool name. Lines of the request start with `|`, or `+` where a long line
continues.

- **Approve once** runs that one call.
- **Reject** refuses it, and Claude is told that you did.
- **Not now**, Return, Escape or closing the window answers nothing. The prompt on the other
  computer stays. After two in a row, that computer's next question waits a while: 10 seconds, then
  longer each time, up to 5 minutes. A yes or a no ends that.

An answer in the first second and a half counts for nothing and the window opens again, so a second
click meant for the last request approves nothing. One computer can open at most 30 questions a
minute.

When you answer at the first computer, the window closes by itself. When Claude Code asks about two
identical calls at once, their windows stay until you have answered both: Claude Code does not say
which of the two it was. An answer to the one already decided does nothing.

You cannot answer a question of Claude's, approve a plan, change the mode, edit a command or add an
"always allow" rule from there. Do that at the computer that asks.

## What stays at the first computer

Calls that match these patterns are not sent, so only the local prompt shows:

- a call too long to show whole, with hidden characters, or with letters under a pile of accents;
- one that looks like it holds a password, key or token, or that touches a `.env` file;
- one that touches Claude Code's settings (also where `CLAUDE_CONFIG_DIR` moved them), `wim` itself,
  stored credentials, shell start files, the system's sign-in files (`/etc/sudoers`), or Git's settings
  and hooks, also by another path to the same file;
- one that names another person's home as `~name`;
- one that asks to leave the sandbox, or that removes a disk, a top-level folder, your home, or the
  folder it runs in.

The patterns catch accidents, not tricks. They read the text of a command, which can be spelled in
more ways than any check knows (a variable, a `*`, a `cd` first). They can miss a secret or a harmful
command, and a script can do what its command line does not say. So read what you approve.

## Who can click

Whoever controls the desktop of the computer you answer at can click **Approve once**: a person who
sits there, and also an agent you let control the mouse and keyboard (macOS Accessibility, UI
Automation, `xdotool`), or one that can type into the terminal of a signer started with
`--foreground`. `wim` cannot tell such a click from yours. Answer on a computer where no agent
controls the desktop, or ask for more than a click:

```
wim approvals passphrase on
```

Run it on the computer that answers, in your own terminal. The signer shows the same six-digit code
and asks for your passphrase, the one from `wim signer encrypt`. From then on **Approve once** also
asks for it, each time; what you type is not shown. **Reject** and **Not now** never do.

- A wrong or empty passphrase approves nothing. The request opens again, and the next try works
  after 2 seconds, then longer each time, up to 5 minutes. The right one ends the wait.
- `wim approvals passphrase off` goes back to one click. It asks for the passphrase too.
- `wim approvals status` says which of the two it is.
- The window that changes the setting has the title "CHANGE A SETTING, this is not a tool call". If you
  did not run one of these commands, choose Cancel: some program on the computer asked for it.
- `wim approvals use` and `accept` are still confirmed with a click and the code, not with the
  passphrase.
- A computer whose keys are not encrypted has no passphrase: run `wim signer encrypt` first.

This stops an agent that only clicks. It does not stop a program that records what you type, reads
your screen or runs as you. A passphrase kept in the keyring (`wim signer autostart enable
--keyring`) can be read by such a program. And one that kept an older copy of `wim`'s key file can
put it back: once the signer starts again, the setting is as it was then.

## Claude Code without a person (`claude -p`)

A run that would be refused because nobody is there to ask waits for your answer first, for up to 30
minutes. With no answer it is refused as before. If the other computer is known but away, it waits
too. For a script that must not wait, give Claude Code the rules it needs, or use a state directory
of its own where `wim approvals use` was never run.

## Turn it off

| Where | Command | What it does |
|---|---|---|
| the computer that asks | `wim approvals off` | asks no other computer; an answer to an open request counts for nothing |
| the computer that answers | `wim approvals remove laptop` | takes no more requests from that one |
| the computer that answers | `wim approvals autostart disable` | removes the login item |

After `off`, or `use` run again, a window that is still open on the other computer closes within
seconds, if the signer on the computer that asks answers. While that one is locked or stopped, the window
can stay until the request's 30 minutes are over; an answer in it still counts for nothing.

Run `off` and `remove` while the signer runs, so that it signs them. A program on that computer that
kept an older copy of `wim`'s files could otherwise undo it, and it still can once the signer starts
again. If a computer is lost or you no longer trust it, take it out of the mesh:
`wim devices revoke <device>`.

## When nothing opens

- `wim approvals status` on the computer that asks says "does not answer now": nothing shows requests
  on the other one. Run `wim approvals autostart enable` there.
- The signer there is locked or stopped: `wim signer status`.
- The request is one that stays local (above), or that computer asked more than 30 times in a minute.
- `status` says another session has the name `approvals` there: close it or rename it.
- `agent/approvals.log` says the device "is called" something else: the list of devices on that
  computer was changed. If you know the new name, `wim approvals accept` it.
- "this computer's copy of the mesh's roster cannot be trusted": a file under `rosters` or `mesh.json`
  in the state directory was changed or removed. Put both back as they were, from a backup. When it
  says "does not follow from roster", they are older than your choice, or not the ones you made it with: once
  `wim devices` shows the devices you know, `wim approvals accept` (or `use`) the device again.
- `status` says "Does not count": that choice was made with a list of devices this computer no longer
  has, so it names nobody. Once `wim devices` shows the devices you know, choose the device again.
- The login item writes what goes wrong to `agent/approvals.log` in the state directory.
- A click did nothing, or no window came: `wim approvals status` on the computer that answers then has
  a "Last failure" line, with when and why, until the next request is answered there. The same is in
  what `wim approvals serve` prints and in `agent/approvals.log`; the signer's own log has it as
  `no_dialog`.
  Nothing was approved, and the prompt at the other computer is still open. "could not ask for the
  passphrase" is the same for the window of `wim approvals passphrase on`.
- On Linux the window needs `zenity` or `kdialog` and a desktop session. A signer started with
  `wim signer start --foreground` asks in its terminal. When a question was answered or closed
  elsewhere while it was open there, press Enter once more, then answer the next one.

How it is protected, and what it does not stop: [SECURITY-MODEL.md](../SECURITY-MODEL.md) section
7.11. The format on the wire: [SPEC.md](../SPEC.md) section 12.
