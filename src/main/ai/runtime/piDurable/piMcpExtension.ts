import { createHash } from 'node:crypto'

import { CHERRY_MCP_SERVER, toCherryBuiltinRuntimeName } from '@main/ai/toolApproval/builtinToolPolicy'
import { KB_LIST_TOOL_NAME, KB_READ_TOOL_NAME, KB_SEARCH_TOOL_NAME } from '@shared/ai/builtinTools'
import { buildFunctionCallToolName } from '@shared/ai/tools/mcpToolName'

/** Match Pi's native MCP identifiers for policy and stored disabled-tool lookups. */
export function buildPiMcpToolName(serverName: string, toolName: string, collides = false): string {
  const name = `mcp__${serverName}__${toolName}`.replace(/[^A-Za-z0-9_]/g, '_')
  if (name.length <= 64 && !collides) return name
  const hash = createHash('sha256').update(`${serverName}\0${toolName}`).digest('hex').slice(0, 8)
  return `${name.slice(0, 55)}_${hash}`
}

export function isPiToolDisabled(
  disabledTools: ReadonlySet<string>,
  runtimeName: string,
  tool?: { serverName: string; name: string; serverId?: string }
): boolean {
  if (disabledTools.has(runtimeName)) return true
  if (!tool) return false
  const serverId = tool.serverId ?? tool.serverName
  return (
    disabledTools.has(buildFunctionCallToolName(tool.serverName, tool.name)) ||
    disabledTools.has(`mcp__${serverId}__${tool.name}`) ||
    (serverId === CHERRY_MCP_SERVER.CHERRY_TOOLS &&
      (tool.name === KB_LIST_TOOL_NAME || tool.name === KB_READ_TOOL_NAME) &&
      disabledTools.has(toCherryBuiltinRuntimeName(KB_SEARCH_TOOL_NAME)))
  )
}
