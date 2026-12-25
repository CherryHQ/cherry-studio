import { mcpServerService } from '@data/services/McpServerService'
import { mcpToolService } from '@data/services/McpToolService'
import { builtinToolAccess } from '@main/services/plugins/builtinAgentPlugins'
import { builtinPluginState } from '@main/services/plugins/builtinPluginState'
import { MCP_TASK_TOOL_NAMES } from '@shared/ai/builtinTools'
import { CHERRY_MCP_SERVER, requiresBuiltinToolApproval } from '@shared/ai/tools/cherryToolIdentity'
import {
  remoteSkillTools,
  resolveMcpSourceSkillAccess,
  toMcpToolAccess,
  type McpPolicyTool
} from '@shared/ai/tools/mcpSourcePolicy'
import type { AgentPermissionMode } from '@shared/data/api/schemas/agents'
import type { McpServer } from '@shared/data/types/mcpServer'

import type { McpAccess } from './toolDecision'

export const unavailableMcpTool: McpAccess = { enabled: false, approval: 'prompt' }

export function externalToolAccess(server: McpServer, tool: McpPolicyTool): McpAccess {
  return server.isActive ? toMcpToolAccess(mcpToolService.resolveExternal(server, tool)) : unavailableMcpTool
}

type HeadlessTask = { mode: AgentPermissionMode; autoApproveHeadlessTools?: boolean }

// A mounted name can outlive a deleted server. Never transfer its grant to a namesake.
export function liveExternalToolAccess(serverId: string, tool: McpPolicyTool, task?: HeadlessTask): McpAccess {
  // A tool preference cannot extend an unattended task's scope.
  if (task && !task.autoApproveHeadlessTools && task.mode !== 'auto' && task.mode !== 'bypassPermissions')
    return unavailableMcpTool
  try {
    const server = mcpServerService.getById(serverId)
    if (server.id !== serverId) return unavailableMcpTool
    return externalToolAccess(server, tool)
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
  if (server === CHERRY_MCP_SERVER.EXTENSIONS) {
    if (MCP_TASK_TOOL_NAMES.some((tool) => tool === name)) return { enabled: true, approval: 'auto' }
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
  const access = builtinToolAccess(server, name)
  if (!access) return undefined
  const policy = { ...toMcpToolAccess(access), interactiveOnly: access.interactiveOnly, readOnly: access.readOnly }
  // A global privacy change needs a fresh local decision even in Full Access.
  return requiresBuiltinToolApproval(server, name) ? { ...policy, alwaysAsk: true } : policy
}

// A later re-enable cannot revive a request that lost its source while waiting.
export function watchMcpRevocation(
  externalId: string | undefined,
  sourceId: unknown,
  enabled: () => boolean,
  revoke: () => void
) {
  const check = () => {
    if (!enabled()) revoke()
  }
  const plugin = !externalId ? builtinPluginState.onChanged(check) : undefined
  const id = externalId ?? sourceId
  const server =
    typeof id === 'string'
      ? mcpServerService.onChanged(({ serverId, kind }) => {
          if (serverId !== id) return
          if (kind === 'deleted') revoke()
          else check()
        })
      : undefined
  return () => {
    server?.dispose()
    plugin?.dispose()
  }
}
