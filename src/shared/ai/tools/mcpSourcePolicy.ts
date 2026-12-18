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

export function buildMcpWireToolId(serverName: string, toolName: string): string {
  return buildFunctionCallToolName(serverName, toolName)
}

export function buildMcpWireWildcard(serverName: string): string {
  return `mcp__${toCamelCase(serverName)}__*`
}

function hasRestriction(server: McpServer, tool: McpPolicyTool, field: 'enabled' | 'autoApprove') {
  const settings = server.toolSettings
  if (!settings) return false
  return (
    settings[tool.name]?.[field] === false ||
    (tool.id !== undefined && settings[tool.id]?.[field] === false) ||
    settings[buildMcpWireToolId(server.name, tool.name)]?.[field] === false ||
    settings[buildMcpWireWildcard(server.name)]?.[field] === false
  )
}

export function isMcpToolDisabledBySource(server: McpServer, tool: McpPolicyTool): boolean {
  return hasRestriction(server, tool, 'enabled')
}

export function isMcpToolForcePromptBySource(server: McpServer, tool: McpPolicyTool): boolean {
  return hasRestriction(server, tool, 'autoApprove')
}

export function resolveMcpSourceToolAccess(server: McpServer, tool: McpPolicyTool): McpSourceToolAccess {
  if (isMcpToolDisabledBySource(server, tool)) {
    return { enabled: false, approval: 'prompt' }
  }
  if (isMcpToolForcePromptBySource(server, tool)) {
    return { enabled: true, approval: 'prompt' }
  }
  return { enabled: true, approval: 'auto' }
}
