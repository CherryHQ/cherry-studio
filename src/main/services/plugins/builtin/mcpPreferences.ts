import { type McpServer, ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server'

import { sessionToolAccess } from '@main/ai/toolApproval/mcpAccess'

// Recheck calls as well as discovery. A client can keep a tool handle after its owner changes preferences.
export function withComponentPreferences(
  server: McpServer,
  name: string,
  allowed = (tool: string) => sessionToolAccess(name, tool)?.enabled
) {
  server.server.use('tools/list', async (request, ctx, next) => {
    const result = await next(request, ctx)
    if (!Array.isArray(result.tools)) return result
    return { ...result, tools: result.tools.filter((tool) => allowed(tool.name)) }
  })
  server.server.use('tools/call', (request, ctx, next) => {
    const tool = request.params?.name
    const enabled = typeof tool === 'string' ? allowed(tool) : undefined
    if (enabled === undefined) throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Unknown tool: ' + tool)
    if (!enabled)
      return { isError: true, content: [{ type: 'text', text: 'Tool disabled in plugin settings: ' + tool }] }
    return next(request, ctx)
  })
  return server
}
