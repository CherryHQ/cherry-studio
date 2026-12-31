import type { McpServer } from '@modelcontextprotocol/server'

import type { AutonomyToolsContext } from '@main/ai/mcp/servers/cherryAutonomyTools'
import { getNotifyChannelAccess } from '@main/ai/mcp/servers/notifications'
import { registerScheduleTools } from '@main/ai/mcp/servers/schedules'

export function registerSchedules(server: McpServer, ctx: AutonomyToolsContext) {
  registerScheduleTools(server, {
    agentId: ctx.agentId,
    sessionId: ctx.sessionId,
    contextId: ctx.contextId,
    workspaceSource: ctx.workspaceSource,
    workspacePath: ctx.workspacePath,
    trustedNotifyChannels: ctx.trustedNotifyChannels,
    channelAccess: (id) => getNotifyChannelAccess(ctx, id)
  })
}
