import { CRON_TOOL_NAME } from '@shared/ai/builtinTools'
import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'

export const schedulesMcp = {
  key: 'mcp',
  register: 'registerSchedules',
  name: CHERRY_MCP_SERVER.CHERRY_TOOLS,
  tools: [CRON_TOOL_NAME],
  instructions:
    'Use cron only when the user asks for scheduled or recurring work. Put notification conditions in the job message. Each run delivers its own result, so do not add a second delivery step.'
} as const

export const schedules = {
  id: 'builtin.schedules',
  displayName: 'Schedules',
  skills: ['cherry-schedules'],
  runtimeOnly: true,
  mcpServers: [schedulesMcp]
} as const
