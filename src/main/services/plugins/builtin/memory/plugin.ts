import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'

import { memoryInstructions } from './memoryInstructions'

export const memoryPlugin = {
  id: 'builtin.memory',
  displayName: 'Memory',
  skills: [],
  runtimeOnly: false,
  mcp: { name: CHERRY_MCP_SERVER.AGENT_MEMORY, tools: ['memory'], instructions: memoryInstructions }
} as const
