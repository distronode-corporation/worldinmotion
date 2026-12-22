# Answering permission prompts from another computer

When Claude Code asks "Do you want to run this?" on one of your computers, `wim approvals` can open
the same question on another one: the whole request, with **Approve once** and **Reject**. It opens
there by itself. The two computers can use different Claude accounts or organisations; they only
need to be devices of the same mesh.

It is off until you set it up on both computers. It works with Claude Code only.

The prompt on the first computer stays open too, and the first answer counts. If the other computer
is off, asleep or does not answer in 30 minutes, nothing is approved and that prompt is still there.

## What you need

- Both computers in one mesh ([first run](first-run.md)), with a `wim` that has this command
  (`wim help approvals`).
- The Claude Code plugin of the same release on each computer that asks.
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
request is one click.

For more computers, run `use` on each one and `accept` for each on the iMac. Requests from several
computers wait their turn and open one at a time.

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
  computer stays.

When you answer at the first computer, the window closes by itself.

You cannot answer a question of Claude's, approve a plan, change the mode, edit a command or add an
"always allow" rule from there. Do that at the computer that asks.

## What always stays at the first computer

Some calls are never sent, so only the local prompt shows:

- a call too long to show whole, or with hidden characters;
- one that looks like it holds a password, key or token;
- one that touches Claude Code's settings, `wim` itself, stored credentials, shell start files, or
  Git's settings and hooks;
- one that asks to leave the sandbox, or that removes a disk, a top-level folder or your home.

This list matches text. A script can still do what its command line does not say, so read what you
approve.

## Claude Code without a person (`claude -p`)

A run that would be refused because nobody is there to ask waits for your answer first, for up to 30
minutes. With no answer it is refused as before. If the other computer is known but away, it waits
too. For a script that must not wait, give Claude Code the rules it needs, or use a state directory
of its own where `wim approvals use` was never run.

## Turn it off

| Where | Command | What it does |
|---|---|---|
| the computer that asks | `wim approvals off` | asks no other computer; open requests end too |
| the computer that answers | `wim approvals remove laptop` | takes no more requests from that one |
| the computer that answers | `wim approvals autostart disable` | removes the login item |

## When nothing opens

- `wim approvals status` on the computer that asks says "does not answer now": nothing shows requests
  on the other one. Run `wim approvals autostart enable` there.
- The signer there is locked or stopped: `wim signer status`.
- The request is one that always stays local (above).
- The login item writes what goes wrong to `agent/approvals.log` in the state directory.
- On Linux the window needs `zenity` or `kdialog` and a desktop session. A signer started with
  `wim signer start --foreground` asks in its terminal.

How it is protected, and what it does not stop: [SECURITY-MODEL.md](../SECURITY-MODEL.md) section
7.11. The format on the wire: [SPEC.md](../SPEC.md) section 12.
