import { CRON_TOOL_NAME } from '@shared/ai/builtinTools'
import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'

export const schedules = {
  id: 'builtin.schedules' as const,
  displayName: 'Schedules',
  skills: ['cherry-schedules'],
  runtimeOnly: true,
  mcp: {
    register: 'registerSchedules' as const,
    name: CHERRY_MCP_SERVER.CHERRY_TOOLS,
    tools: [CRON_TOOL_NAME] as const,
    instructions:
      'Use cron only when the user asks for scheduled or recurring work, such as "每周五下午 5 点整理周报". Do not create an Agent for a schedule. Put notification conditions in the job message. Each run delivers its own result, so do not add a second delivery step.'
  }
}
