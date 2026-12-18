import { NOTIFY_TOOL_NAME } from '@shared/ai/builtinTools'
import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'

export const notificationsPlugin = {
  id: 'builtin.notifications',
  displayName: 'Notifications',
  skills: ['cherry-notifications'],
  runtimeOnly: true,
  mcp: {
    register: 'registerNotifications',
    name: CHERRY_MCP_SERVER.CHERRY_TOOLS,
    tools: [NOTIFY_TOOL_NAME],
    instructions:
      'Use notify only for requested delivery to recipients granted for this turn. Check cherry-notifications before sending files.'
  }
} as const
