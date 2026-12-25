import { McpServer } from '@modelcontextprotocol/server'

import { registerAssistantFileTools } from '@main/ai/mcp/servers/AssistantFileToolsServer'
import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'

export function createTestFileServer(context: Parameters<typeof registerAssistantFileTools>[1]) {
  const server = new McpServer({ name: CHERRY_MCP_SERVER.FILES, version: '1.0.0' })
  registerAssistantFileTools(server, context)
  return server
}
