import { mcpServerService } from '@data/services/McpServerService'
import { mcpToolService } from '@data/services/McpToolService'
import { builtinToolAccess } from '@main/services/plugins/builtinAgentPlugins'
import { MCP_TASK_TOOL_NAMES } from '@shared/ai/builtinTools'
import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'
import {
  remoteSkillTools,
  resolveMcpSourceSkillAccess,
  toMcpToolAccess,
  type McpPolicyTool
} from '@shared/ai/tools/mcpSourcePolicy'
import type { McpServer } from '@shared/data/types/mcpServer'

import { decideMcpApproval, type McpAccess } from './toolDecision'

export const unavailableMcpTool: McpAccess = { enabled: false, approval: 'prompt' }

export function externalToolAccess(server: McpServer, tool: McpPolicyTool): McpAccess {
  return server.isActive ? toMcpToolAccess(mcpToolService.resolveExternal(server, tool)) : unavailableMcpTool
}

// A mounted name can outlive a deleted server. Never transfer its grant to a namesake.
export function liveExternalToolAccess(serverId: string, tool: McpPolicyTool): McpAccess {
  try {
    const server = mcpServerService.getById(serverId)
    if (server.id !== serverId) return unavailableMcpTool
    return { ...externalToolAccess(server, tool), requiresSessionGrant: true }
  } catch {
    return unavailableMcpTool
  }
}

// Host tasks and remote skill reads have no owning plugin. Reads are scoped to a URI.
export function sessionToolAccess(
  server: string,
  name: string,
  input?: Readonly<Record<string, unknown>>
): McpAccess | undefined {
  if (server === CHERRY_MCP_SERVER.SKILLS) {
    if (name === remoteSkillTools.list) return { enabled: true, approval: 'auto', readOnly: true }
    if (name === remoteSkillTools.load || name === remoteSkillTools.read) {
      if (typeof input?.server_id !== 'string' || typeof input.skill_uri !== 'string')
        return { enabled: true, approval: 'prompt' }
      const source = mcpServerService.findByIdOrName(input.server_id)
      return source?.id === input.server_id && source.isActive
        ? { ...resolveMcpSourceSkillAccess(source, input.skill_uri), readOnly: true }
        : { enabled: false, approval: 'prompt' }
    }
  }
  if (server === CHERRY_MCP_SERVER.CHERRY_TOOLS && MCP_TASK_TOOL_NAMES.some((tool) => tool === name))
    return { enabled: true, approval: 'auto' }
  const access = builtinToolAccess(server, name)
  return access && { ...toMcpToolAccess(access), interactiveOnly: access.interactiveOnly, readOnly: access.readOnly }
}

// Chat has a responder and no Agent permission mode. Stale automatic handles cannot grant consent.
export function chatMcpDecision(access: McpAccess) {
  return decideMcpApproval(
    access,
    'default',
    { currentTurn: 'interactive', userResponse: 'stream' },
    { sessionAllows: true }
  ).kind
}

export function checkChatMcpCall(access: McpAccess, asked: boolean) {
  const decision = chatMcpDecision(access)
  if (decision === 'block' || (decision === 'ask' && !asked)) throw new Error('Tool disabled or requires new approval')
}
