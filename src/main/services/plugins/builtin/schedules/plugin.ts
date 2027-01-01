import { SCHEDULES_PLUGIN_SKILL_TOOLS } from '@shared/ai/builtinPluginTools'
import { CRON_TOOL_NAME, NOTIFY_TOOL_NAME } from '@shared/ai/builtinTools'
import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'

export const schedulesMcp = {
  key: 'mcp',
  name: CHERRY_MCP_SERVER.SCHEDULES,
  tools: [CRON_TOOL_NAME, NOTIFY_TOOL_NAME],
  instructions: (has: (name: string) => boolean) =>
    [
      has(CRON_TOOL_NAME) &&
        'Use cron only when the user asks for scheduled or recurring work. Put notification conditions in the job message. Each run delivers its own result, so do not add a second delivery step.',
      has(NOTIFY_TOOL_NAME) && 'Use notify only for requested delivery to recipients granted for this turn.'
    ]
      .filter(Boolean)
      .join(' ')
} as const

export const schedulesPlugin = {
  id: 'builtin.schedules',
  displayName: 'Schedules',
  skills: ['cherry-schedules', 'cherry-notifications'],
  skillTools: SCHEDULES_PLUGIN_SKILL_TOOLS,
  runtimeOnly: true,
  mcpServers: [schedulesMcp]
} as const
