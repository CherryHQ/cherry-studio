import { McpServer } from '@modelcontextprotocol/server'

import type { AutonomyToolsContext } from '@main/ai/mcp/servers/cherryAutonomyTools'
import { registerNotifications } from '@main/ai/mcp/servers/notifications'
import { withComponentPreferences } from '@main/services/plugins/builtin/mcpPreferences'
import { registerSchedules } from '@main/services/plugins/builtin/schedules/mcp'
import { schedulesMcp } from '@main/services/plugins/builtin/schedules/plugin'
import { CRON_TOOL_NAME, NOTIFY_TOOL_NAME } from '@shared/ai/builtinTools'
import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'

export interface SchedulesServerOptions extends AutonomyToolsContext {
  allowedTools?: ReadonlySet<string>
  resolvedGuidance?: string
}

export function createSchedulesServer(options: SchedulesServerOptions): McpServer {
  const hasRecipients = options.trustedNotifyChannels.length > 0
  const allowed = (tool: string) =>
    (tool !== NOTIFY_TOOL_NAME || hasRecipients) && (!options.allowedTools || options.allowedTools.has(tool))
  const instructions =
    [schedulesMcp.instructions(allowed), options.resolvedGuidance].filter(Boolean).join('\n\n') || undefined
  const server = new McpServer({ name: CHERRY_MCP_SERVER.SCHEDULES, version: '1.0.0' }, { instructions })
  if (allowed(CRON_TOOL_NAME)) registerSchedules(server, options)
  if (allowed(NOTIFY_TOOL_NAME)) registerNotifications(server, options)
  return withComponentPreferences(server, CHERRY_MCP_SERVER.SCHEDULES, { scope: allowed })
}
