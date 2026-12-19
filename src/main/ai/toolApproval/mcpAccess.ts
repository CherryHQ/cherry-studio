import { mcpServerService } from '@data/services/McpServerService'
import { buildMcpToolWireId } from '@main/ai/mcp/mcpToolId'
import type { Tool } from '@shared/ai/tool'
import {
  resolveMcpSourceSkillAccess,
  resolveMcpSourceToolAccess,
  type McpSourceToolAccess
} from '@shared/ai/tools/mcpSourcePolicy'
import type { AgentPermissionMode } from '@shared/data/api/schemas/agents'
import type { McpServer } from '@shared/data/types/mcpServer'

import { isRemoteSkill } from './builtinToolPolicy'
import { decideMcpApproval } from './toolDecision'
import type { ToolGuardInteractionState } from './toolGuards'

/** A connection can outlive a server. Never fall back to a snapshot or a server with the same name. */
export function activeMcpServer(serverId: string): McpServer | undefined {
  try {
    const server = mcpServerService.getById(serverId)
    return server?.isActive && server.id === serverId ? server : undefined
  } catch {
    return undefined
  }
}

export function readMcpAccess(serverId: string, name: string): McpSourceToolAccess {
  const server = activeMcpServer(serverId)
  if (!server) return { enabled: false, approval: 'prompt' }
  const id = buildMcpToolWireId({ serverId, serverName: server.name, toolName: name })
  return resolveMcpSourceToolAccess(server, { id, name })
}

export function resolveMcpSkillToolAccess(runtimeName: string, input: Readonly<Record<string, unknown>>) {
  if (!isRemoteSkill(runtimeName, input)) return undefined
  const server = activeMcpServer(input.server_id)
  const access = server
    ? resolveMcpSourceSkillAccess(server, input.skill_uri)
    : { enabled: false, approval: 'prompt' as const }
  return { ...access, sourceId: input.server_id }
}

/** Only the exact runtime identifier may inherit a mounted server's access. */
export function decideCatalogTool(
  tool: Tool | undefined,
  runtimeName: string,
  input: Readonly<Record<string, unknown>>,
  mode: AgentPermissionMode | undefined,
  interaction: ToolGuardInteractionState,
  explicitAsk = false
) {
  const skill = resolveMcpSkillToolAccess(runtimeName, input)
  if (skill)
    return {
      ...decideMcpApproval(skill, mode, interaction, { sessionAllows: true, readOnly: true, explicitAsk }),
      sourceId: skill.sourceId
    }
  if (tool?.origin !== 'mcp' || !tool.sourceId || tool.id !== runtimeName) return undefined
  return {
    ...decideMcpApproval(readMcpAccess(tool.sourceId, tool.name), mode, interaction, {
      sessionAllows: interaction.currentTurn === 'headless',
      explicitAsk
    }),
    sourceId: tool.sourceId
  }
}

export function decideChatMcpTool(server: McpServer, tool: { id?: string; name: string }) {
  return decideMcpApproval(
    resolveMcpSourceToolAccess(server, tool),
    'default',
    {
      currentTurn: 'interactive',
      userResponse: 'stream'
    },
    { sessionAllows: true }
  )
}
