import type { McpServer } from '@modelcontextprotocol/server'

import type { TasksServerExtension } from '@main/ai/mcp/extensions/tasks'
import { registerAgentCollaboration } from '@main/ai/mcp/servers/agentCollaboration'
import { registerAgentManagement } from '@main/ai/mcp/servers/agentManagement'
import type { AutonomyToolsContext } from '@main/ai/mcp/servers/cherryAutonomyTools'
import { registerMcpEvents } from '@main/ai/mcp/servers/mcpEvents'
import { registerNotifications } from '@main/ai/mcp/servers/notifications'

import { sessionMcpPlugins } from '../builtinAgentPlugins'
import { registerGenUiTool } from './genUi/mcp'
import { registerSchedules } from './schedules/mcp'

export function registerSessionMcpTools(server: McpServer, ctx: AutonomyToolsContext, tasks?: TasksServerExtension) {
  const providers = {
    registerSchedules,
    registerGenUiTool,
    registerMcpEvents,
    registerNotifications,
    registerAgentManagement,
    registerAgentCollaboration
  }
  // Onboarding and management contribute different actions to one config tool.
  const plugins = sessionMcpPlugins(ctx.disabledTools, ctx.genUiEnabled, ctx.trustedNotifyChannels.length > 0)
  for (const key of new Set(plugins.map(({ mcp }) => mcp.register))) providers[key](server, ctx, tasks)
}
