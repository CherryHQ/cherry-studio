import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'

export const mcpManagerPlugin = {
  id: 'builtin.mcp-manager',
  displayName: 'MCP Manager',
  skills: [],
  runtimeOnly: false,
  mcp: { promptTools: ['install_mcp_server'], name: CHERRY_MCP_SERVER.MCP_MANAGER, tools: ['install_mcp_server'] }
} as const
