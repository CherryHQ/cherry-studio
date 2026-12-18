import { mcpServerService } from '@data/services/McpServerService'
import { mcpToolService } from '@data/services/McpToolService'
import { toMcpToolAccess } from '@shared/ai/tools/mcpSourcePolicy'
import type { McpServer } from '@shared/data/types/mcpServer'

import { decideMcpApproval } from './toolDecision'

/** A connection can outlive a server. Never fall back to a snapshot or a server with the same name. */
export function activeMcpServer(serverId: string): McpServer | undefined {
  try {
    const server = mcpServerService.getById(serverId)
    return server?.isActive && server.id === serverId ? server : undefined
  } catch {
    return undefined
  }
}

export function decideChatMcpTool(server: McpServer, tool: { id?: string; name: string }) {
  return decideMcpApproval(
    toMcpToolAccess(mcpToolService.resolveExternal(server, tool)),
    'default',
    {
      currentTurn: 'interactive',
      userResponse: 'stream'
    },
    { sessionAllows: true }
  )
}
