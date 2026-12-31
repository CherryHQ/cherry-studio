import { McpServer } from '@modelcontextprotocol/server'

import {
  hasKnowledgeAccess,
  type KnowledgeToolsContext,
  registerKnowledgeTools
} from '@main/ai/mcp/servers/cherryKnowledgeTools'
import { knowledgeMcp } from '@main/services/plugins/builtin/knowledge/plugin'
import { withComponentPreferences } from '@main/services/plugins/builtin/mcpPreferences'
import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'

export interface KnowledgeServerOptions extends KnowledgeToolsContext {
  allowedTools?: ReadonlySet<string>
  resolvedGuidance?: string
}

export function createKnowledgeServer(options: KnowledgeServerOptions): McpServer {
  const knowledgeAvailable = hasKnowledgeAccess(options.getKnowledgeAccess())
  const allowedTools = options.allowedTools
  const instructions =
    [
      knowledgeAvailable ? knowledgeMcp.instructions((name) => !allowedTools || allowedTools.has(name)) : undefined,
      options.resolvedGuidance
    ]
      .filter(Boolean)
      .join('\n\n') || undefined
  const server = new McpServer({ name: CHERRY_MCP_SERVER.KNOWLEDGE, version: '1.0.0' }, { instructions })
  registerKnowledgeTools(server, options)
  return withComponentPreferences(server, CHERRY_MCP_SERVER.KNOWLEDGE, {
    scope: (tool) => knowledgeAvailable && (!allowedTools || allowedTools.has(tool))
  })
}
