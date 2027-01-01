import { PRESET_TOOL_ACCESS_POLICIES } from '../../data/presets/mcpServers'
import type { McpServer } from '../../data/types/mcpServer'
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

function isRestrictedBySource(server: McpServer, tool: McpPolicyTool, field: 'enabled' | 'autoApprove'): boolean {
  if (hasRestriction(server, tool, field)) return true
  if (server.installSource !== 'builtin') return false
  const policy = Object.entries(PRESET_TOOL_ACCESS_POLICIES).find(([name]) => name === server.name)?.[1]
  if (!policy) return false
  const settings = server.toolSettings
  const legacy = buildFunctionCallToolName(server.name, tool.name)
  const explicit =
    (tool.id ? settings?.[tool.id]?.[field] : undefined) ??
    settings?.[tool.name]?.[field] ??
    settings?.[legacy]?.[field]
  return !(explicit ?? policy.enabledTools.has(tool.name))
}

export function isMcpToolDisabledBySource(server: McpServer, tool: McpPolicyTool): boolean {
  return isRestrictedBySource(server, tool, 'enabled')
}

export function isMcpToolForcePromptBySource(server: McpServer, tool: McpPolicyTool): boolean {
  return isRestrictedBySource(server, tool, 'autoApprove')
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
