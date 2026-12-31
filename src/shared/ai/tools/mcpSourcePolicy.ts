import { famulorReadOnlyTools } from '../../data/presets/famulorMcpTools'
import type { McpServer } from '../../data/types/mcpServer'
import { BuiltinMcpServerNames } from '../../utils/mcp'
import { buildFunctionCallToolName, toCamelCase } from './mcpToolName'

export type McpPolicyTool = {
  id?: string
  name: string
}

export type McpSourceToolAccess = {
  enabled: boolean
  approval: 'auto' | 'prompt'
}

export const remoteSkillTools = {
  list: 'list_mcp_skills',
  load: 'load_mcp_skill',
  read: 'read_mcp_skill_file'
} as const

export function resolveMcpSourceSkillAccess(server: McpServer, skillUri: string): McpSourceToolAccess {
  const permission = server.skillPermissions?.[skillUri] ?? 'prompt'
  return { enabled: permission !== 'disabled', approval: permission === 'auto' ? 'auto' : 'prompt' }
}

export function buildMcpWireWildcard(serverName: string): string {
  return `mcp__${toCamelCase(serverName)}__*`
}

function hasRestriction(server: McpServer, tool: McpPolicyTool, field: 'enabled' | 'autoApprove') {
  const settings = server.toolSettings
  if (!settings) return false
  if (settings[buildMcpWireWildcard(server.name)]?.[field] === false) return true
  const legacy = buildFunctionCallToolName(server.name, tool.name)
  if (tool.id && tool.id !== legacy && settings[tool.id]?.[field] === false) return true
  // Several raw names can share the same legacy spelling. An exact choice only overrides that fallback.
  return (settings[tool.name]?.[field] ?? settings[legacy]?.[field]) === false
}

export function isMcpToolDisabledBySource(server: McpServer, tool: McpPolicyTool): boolean {
  if (hasRestriction(server, tool, 'enabled')) return true
  if (server.installSource !== 'builtin' || server.name !== BuiltinMcpServerNames.famulor) return false
  if (famulorReadOnlyTools.has(tool.name)) return false
  // Famulor exposes hundreds of write tools. Approval-gated tools are always sent
  // inline, so only expose the ones the user explicitly selected in MCP Settings.
  const settings = server.toolSettings
  const legacy = buildFunctionCallToolName(server.name, tool.name)
  const enabled =
    (tool.id ? settings?.[tool.id]?.enabled : undefined) ??
    settings?.[tool.name]?.enabled ??
    settings?.[legacy]?.enabled
  if (enabled !== undefined) return !enabled
  // Preserve an earlier explicit choice to auto-approve this specific tool.
  const autoApprove =
    (tool.id ? settings?.[tool.id]?.autoApprove : undefined) ??
    settings?.[tool.name]?.autoApprove ??
    settings?.[legacy]?.autoApprove
  return autoApprove !== true
}

export function isMcpToolForcePromptBySource(server: McpServer, tool: McpPolicyTool): boolean {
  if (hasRestriction(server, tool, 'autoApprove')) return true
  if (server.installSource !== 'builtin' || server.name !== BuiltinMcpServerNames.famulor) return false
  if (famulorReadOnlyTools.has(tool.name)) return false
  const settings = server.toolSettings
  const legacy = buildFunctionCallToolName(server.name, tool.name)
  const explicit =
    (tool.id ? settings?.[tool.id]?.autoApprove : undefined) ??
    settings?.[tool.name]?.autoApprove ??
    settings?.[legacy]?.autoApprove
  return explicit !== true
}

export function resolveMcpSourceToolSettings(server: McpServer, tool: McpPolicyTool) {
  return {
    enabled: !isMcpToolDisabledBySource(server, tool),
    autoApprove: !isMcpToolForcePromptBySource(server, tool)
  }
}

export function toMcpToolAccess({
  enabled,
  autoApprove
}: {
  enabled: boolean
  autoApprove: boolean
}): McpSourceToolAccess {
  return { enabled, approval: enabled && autoApprove ? 'auto' : 'prompt' }
}

export function resolveMcpSourceToolAccess(server: McpServer, tool: McpPolicyTool): McpSourceToolAccess {
  return toMcpToolAccess(resolveMcpSourceToolSettings(server, tool))
}
