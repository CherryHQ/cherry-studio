import type { McpServer } from '@modelcontextprotocol/server'

import type { TasksServerExtension } from '@main/ai/mcp/extensions/tasks'
import { registerAgentCollaboration } from '@main/ai/mcp/servers/agentCollaboration'
import { registerAgentManagement } from '@main/ai/mcp/servers/agentManagement'
import type { AutonomyToolsContext } from '@main/ai/mcp/servers/cherryAutonomyTools'
import { registerMcpEvents } from '@main/ai/mcp/servers/mcpEvents'
import { registerNotifications } from '@main/ai/mcp/servers/notifications'

import { resolveCherryMcp } from '../builtinAgentPlugins'
import { registerGenUiTool } from './genUi/mcp'
import { registerSchedules } from './schedules/mcp'

export function registerSessionMcpTools(
  server: McpServer,
  ctx: AutonomyToolsContext,
  tasks?: TasksServerExtension,
  keys = resolveCherryMcp(ctx, false, ctx.trustedNotifyChannels.length > 0).sessionProviders
) {
  const providers = {
    registerSchedules,
    registerGenUiTool,
    registerMcpEvents,
    registerNotifications,
    registerAgentManagement,
    registerAgentCollaboration
  }
  // Onboarding and management contribute different actions to one config tool.
  for (const key of keys) providers[key](server, ctx, tasks)
}
