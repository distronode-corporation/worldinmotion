// SPDX-FileCopyrightText: Distronode Corporation
//
// SPDX-License-Identifier: Apache-2.0

// Which call of the client's `_internal` `permit` is a PermissionRequest hook (hooks.json) at work
// on a call the person is asked about. Pure, so a test can give it an origin only the engine can.

/** The client's internal tool, as the engine names it. */
const INTERNAL_TOOL = 'mcp__plugin_worldinmotion_worldinmotion___internal'
/** The engine's own name for any plugin's PermissionRequest hook calling an MCP tool. */
const PERMIT_HOOK = 'hook:PermissionRequest'

/** A tool call the person is being asked about: its tool, its input as JSON text, and the folder it runs in. */
export type AskedCall = { tool: string; input: string; cwd: string }

/** One spelling of a JSON value, whatever order its keys were written in. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (typeof value !== 'object' || value === null) return JSON.stringify(value)
  const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1))
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`
}

/** Whether two JSON texts say the same; text that is not JSON says nothing. */
function same(a: string, b: string): boolean {
  try {
    return canonical(JSON.parse(a)) === canonical(JSON.parse(b))
  } catch {
    return false
  }
}

/**
 * Whether a check is of a PermissionRequest hook asking the client about a call the person is
 * asked about right now. The engine gives every plugin's such hook the same origin, so the origin
 * alone would let another plugin show the person at the other device a call of its own making; the
 * call itself, folder included, has to be one of `asked`.
 *
 * With two calls open at once this cannot tell which of them the hook runs for: the engine names a
 * hook's call by no id. Another plugin's hook could so have the person shown the one while it is
 * run for the other. It gains nothing by it: a PermissionRequest hook may answer its own call yes
 * without asking anybody (docs/approvals.md).
 */
export function isPermitHook(e: { tool: string; tool_use_id?: string; input?: unknown }, origin: string, asked: Iterable<AskedCall>): boolean {
  const input = e.input as { op?: unknown; args?: { tool?: unknown; input?: unknown; cwd?: unknown } } | undefined
  if (e.tool !== INTERNAL_TOOL || e.tool_use_id !== undefined || origin !== PERMIT_HOOK || input?.op !== 'permit') return false
  const { tool, input: text, cwd } = input.args ?? {}
  return typeof text === 'string' && [...asked].some(a => a.tool === tool && a.cwd === cwd && same(a.input, text))
}
