import { McpServer } from '@modelcontextprotocol/server'

import { TasksServerExtension } from '@main/ai/mcp/extensions/tasks'
import { getCherryBuiltinTaskStore } from '@main/ai/mcp/servers/builtinTaskStore'
import { registerImageTool } from '@main/services/plugins/builtin/imageGeneration/mcp'
import { imagePlugin } from '@main/services/plugins/builtin/imageGeneration/plugin'
import { withComponentPreferences } from '@main/services/plugins/builtin/mcpPreferences'
import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'

export interface ImageGenerationServerOptions {
  allowedTools?: ReadonlySet<string>
  resolvedGuidance?: string
}

export function createImageGenerationServer(options: ImageGenerationServerOptions = {}): McpServer {
  const tasksExtension = new TasksServerExtension(getCherryBuiltinTaskStore())
  const instructions =
    [imagePlugin.mcpServers[0].instructions, options.resolvedGuidance].filter(Boolean).join('\n\n') || undefined
  const server = new McpServer(
    { name: CHERRY_MCP_SERVER.IMAGE_GENERATION, version: '1.0.0' },
    { instructions, extensions: [tasksExtension] }
  )
  registerImageTool(server, tasksExtension)
  return withComponentPreferences(server, CHERRY_MCP_SERVER.IMAGE_GENERATION, {
    scope: (tool) => !options.allowedTools || options.allowedTools.has(tool)
  })
}
