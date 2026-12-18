import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'

export const mcpManagerMcp = {
  key: 'mcp',
  promptTools: ['install_mcp_server'],
  name: CHERRY_MCP_SERVER.MCP_MANAGER,
  tools: ['install_mcp_server']
} as const

export const mcpManagerPlugin = {
  id: 'builtin.mcp-manager',
  displayName: 'MCP Manager',
  skills: [],
  runtimeOnly: false,
  mcpServers: [mcpManagerMcp]
} as const
