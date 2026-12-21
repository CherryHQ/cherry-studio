import { McpServer } from '@modelcontextprotocol/server'

import { withComponentPreferences } from '@main/services/plugins/builtin/mcpPreferences'
import { registerWebTools } from '@main/services/plugins/builtin/webSearch/mcp'
import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'

export interface WebSearchServerOptions {
  allowedTools?: ReadonlySet<string>
  resolvedGuidance?: string
}

export function createWebSearchServer(options: WebSearchServerOptions = {}): McpServer {
  const server = new McpServer(
    { name: CHERRY_MCP_SERVER.WEB_SEARCH, version: '1.0.0' },
    { instructions: options.resolvedGuidance || undefined }
  )
  registerWebTools(server)
  return withComponentPreferences(server, CHERRY_MCP_SERVER.WEB_SEARCH, {
    scope: (tool) => !options.allowedTools || options.allowedTools.has(tool)
  })
}
