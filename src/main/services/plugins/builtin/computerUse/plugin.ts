import { COMPUTER_USE_TOOL_GROUP } from '@shared/ai/computerUseTools'
import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'

export const computerUsePlugin = {
  id: 'builtin.computer-use',
  aiSdk: ['createAutomationReplToolEntries'],
  displayName: 'Computer Use',
  surface: 'computer',
  group: COMPUTER_USE_TOOL_GROUP,
  preference: 'app.computer_use.agent_control.enabled',
  skills: ['cherry-computer'],
  runtimeOnly: true,
  mcpServers: [
    { key: 'mcp', sharedApprovalWith: 'builtin.browser', name: CHERRY_MCP_SERVER.AUTOMATION, tools: ['js', 'reset'] }
  ]
} as const
