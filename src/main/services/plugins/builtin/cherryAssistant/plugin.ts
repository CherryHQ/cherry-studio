import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'

export const assistantPlugin = {
  id: 'builtin.cherry-assistant',
  displayName: 'Cherry Assistant',
  skills: [],
  runtimeOnly: true,
  roleSkills: ['cherry-assistant-guide', 'faq-collector', 'claude-automation-recommender'],
  mcpServers: [
    {
      key: 'mcp',
      promptTools: ['apply_setting'],
      name: CHERRY_MCP_SERVER.ASSISTANT,
      tools: ['navigate', 'product_info', 'apply_setting']
    }
  ]
} as const
