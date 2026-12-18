import type { McpServer } from '@modelcontextprotocol/server'

import { modelOutputToMcpResult } from '@main/ai/mcp/toolResult'
import {
  fetchWeb,
  searchWeb,
  WEB_FETCH_TITLE,
  WEB_FETCH_DESCRIPTION,
  WEB_SEARCH_TITLE,
  WEB_SEARCH_DESCRIPTION,
  webLookupModelOutput
} from '@main/ai/tools/webLookup'
import { assertPluginEnabled, webPlugin } from '@main/services/plugins/builtinAgentPlugins'
import {
  WEB_FETCH_TOOL_NAME,
  WEB_SEARCH_TOOL_NAME,
  webFetchInputSchema,
  webSearchInputSchema
} from '@shared/ai/builtinTools'

export function registerWebTools(server: McpServer): void {
  server.registerTool(
    WEB_SEARCH_TOOL_NAME,
    { title: WEB_SEARCH_TITLE, description: WEB_SEARCH_DESCRIPTION, inputSchema: webSearchInputSchema },
    async ({ query }, ctx) => {
      assertPluginEnabled(webPlugin)
      return modelOutputToMcpResult(webLookupModelOutput(await searchWeb(query, ctx.mcpReq.signal)))
    }
  )
  server.registerTool(
    WEB_FETCH_TOOL_NAME,
    { title: WEB_FETCH_TITLE, description: WEB_FETCH_DESCRIPTION, inputSchema: webFetchInputSchema },
    async ({ urls }, ctx) => {
      assertPluginEnabled(webPlugin)
      return modelOutputToMcpResult(webLookupModelOutput(await fetchWeb(urls, ctx.mcpReq.signal)))
    }
  )
}
