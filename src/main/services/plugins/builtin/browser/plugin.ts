import { BROWSER_TOOL_GROUP } from '@shared/ai/browserTools'
import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'

export const browserPlugin = {
  id: 'builtin.browser',
  aiSdk: ['createAutomationReplToolEntries'],
  displayName: 'Browser',
  surface: 'browser',
  group: BROWSER_TOOL_GROUP,
  preference: 'app.browser.agent_control.enabled',
  skills: ['cherry-browser'],
  runtimeOnly: true,
  mcpServers: [{ key: 'mcp', name: CHERRY_MCP_SERVER.AUTOMATION, tools: ['js', 'reset'] }]
} as const
