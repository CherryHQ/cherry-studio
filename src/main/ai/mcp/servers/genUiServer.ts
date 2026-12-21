import { McpServer } from '@modelcontextprotocol/server'

import { registerGenUiTool } from '@main/services/plugins/builtin/genUi/mcp'
import { withComponentPreferences } from '@main/services/plugins/builtin/mcpPreferences'
import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'

export interface GenUiServerOptions {
  allowedTools?: ReadonlySet<string>
  resolvedGuidance?: string
}

export function createGenUiServer(options: GenUiServerOptions = {}): McpServer {
  const server = new McpServer(
    { name: CHERRY_MCP_SERVER.GEN_UI, version: '1.0.0' },
    { instructions: options.resolvedGuidance || undefined }
  )
  registerGenUiTool(server)
  return withComponentPreferences(server, CHERRY_MCP_SERVER.GEN_UI, {
    scope: (tool) => !options.allowedTools || options.allowedTools.has(tool)
  })
}
