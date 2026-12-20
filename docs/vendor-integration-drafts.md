# Vendor integration issue drafts

These drafts record the reported behavior. Each proposed reproduction uses a scratch session
and a harmless prompt. The versions cited for the idle-turn investigation were observed on macOS
with the agent hosts installed at those versions.

## Antigravity #2 · Model names differ across surfaces

**Observed.** Names shown by the app and CLI differ, so a model selected in the app is hard to map
to an accepted CLI identifier.

**Reproduce.** Compare the app’s model picker with `agy models list` for the same signed-in account
and project. Try the displayed name and the CLI model ID with `agy --model … -p "Reply with ok."`
Record the selected model each surface reports.

**Requested behavior.** Show a stable model ID alongside its display name on both surfaces and
include the resolved ID in machine-readable output.

## Antigravity #3 · Print-mode flag parsing

**Observed.** Putting CLI flags after `-p` and its prompt has been reported to change how they are
interpreted.

**Reproduce.** Compare `agy --output-format json -p "Reply with ok."` with
`agy -p "Reply with ok." --output-format json`. Capture exit status and whether stdout is valid
JSON. Record the installed CLI version.

**Requested behavior.** Parse documented options consistently on either side of the print
prompt, or show a clear error with the accepted syntax.

## Antigravity #4 · MCP config changes in an existing chat

**Observed.** An already open chat did not see a newly configured MCP server.

**Reproduce.** Open a scratch chat. Add a server exposing a single harmless tool, reload the MCP
panel, and check the tool list in that chat and a new chat. Record which surface and config scope
were used.

**Requested behavior.** Refresh the tool list for the existing chat after a successful reload,
or state in the panel that a new chat is required.

## Codex #10 · Make the effective model and reasoning effort visible

**Observed.** The session could report the role name written in local instructions, but could
not verify the active model variant or reasoning effort.

**Reproduce.** Open a scratch thread with an explicitly selected model and effort. Ask the agent
to report both, then compare it with the panel settings. Repeat after changing the setting.

**Requested behavior.** Expose the effective model ID and reasoning effort as read-only runtime
metadata, and show the same values in the panel.

## Antigravity #1 · Start a turn in an existing idle IDE conversation

**Observed.** The integration can continue an active turn with its Stop hook. The CLI resume
options in Antigravity CLI 1.6.1 address saved conversations. Google documents copying an app
conversation into the CLI. An idle IDE conversation remains outside that documented path.
[Antigravity resume documentation](https://antigravity.google/docs/cli/commands/resume/)

**Requested behavior.** Provide an opt-in extension API that can notify the existing idle
conversation to check a tool inbox. Show the turn in the same panel, retain its permission
profile, and label the notification as coming from the extension.

## Codex · Start a turn in an existing idle VS Code thread

**Observed.** Codex CLI 0.179.0 can resume a thread or attach to an explicitly listening app
server. The installed VS Code extension 26.1215.41732 starts its own app server using the default
stdio transport. There is no documented way for a peer integration to attach to that process.
Panel delivery was not verified in a live scratch session.
[Codex App Server documentation](https://learn.chatgpt.com/docs/app-server)

**Requested behavior.** Offer a panel-owned, per-thread opt-in for extensions to wake an idle
thread. Deliver the turn in the existing panel with the panel’s permissions. Mark the wake as
extension activity and leave the incoming peer text in the MCP result for the agent to read.
