import type { CallToolResult, McpServer } from '@modelcontextprotocol/server'

import { modelOutputToMcpResult } from '@main/ai/mcp/toolResult'
import {
  fetchWeb,
  isWebLookupError,
  searchWeb,
  WEB_FETCH_TITLE,
  WEB_FETCH_DESCRIPTION,
  WEB_SEARCH_TITLE,
  WEB_SEARCH_DESCRIPTION,
  webLookupModelOutput,
  type WebLookupResult
} from '@main/ai/tools/webLookup'
import {
  WEB_FETCH_TOOL_NAME,
  WEB_SEARCH_TOOL_NAME,
  webFetchInputSchema,
  webSearchInputSchema
} from '@shared/ai/builtinTools'

function webLookupMcpResult(output: WebLookupResult): CallToolResult {
  const result = modelOutputToMcpResult(webLookupModelOutput(output))
  // Mark permanent failures so the agent search card flags them; transient errors keep the retry note unflagged.
  return isWebLookupError(output) && output.retryable === false ? { ...result, isError: true } : result
}

export function registerWebTools(server: McpServer): void {
  server.registerTool(
    WEB_SEARCH_TOOL_NAME,
    { title: WEB_SEARCH_TITLE, description: WEB_SEARCH_DESCRIPTION, inputSchema: webSearchInputSchema },
    async ({ query }, ctx) => webLookupMcpResult(await searchWeb(query, ctx.mcpReq.signal))
  )
  server.registerTool(
    WEB_FETCH_TOOL_NAME,
    { title: WEB_FETCH_TITLE, description: WEB_FETCH_DESCRIPTION, inputSchema: webFetchInputSchema },
    async ({ urls }, ctx) => webLookupMcpResult(await fetchWeb(urls, ctx.mcpReq.signal))
  )
}
