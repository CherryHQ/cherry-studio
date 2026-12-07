import type { McpServer } from '@modelcontextprotocol/server'

export type McpToolVisibilityPredicate = (wireToolName: string) => boolean
export type AgentMcpToolVisibilityPredicate = (serverKey: string, wireToolName: string) => boolean

export function applyMcpToolVisibility(server: McpServer, isToolEnabled?: McpToolVisibilityPredicate): McpServer {
  if (!isToolEnabled) return server

  const registerTool = server.registerTool.bind(server)
  server.registerTool = (...[name, ...rest]: Parameters<McpServer['registerTool']>) => {
    const handle = registerTool(name, ...rest)
    if (!isToolEnabled(name)) handle.disable()
    return handle
  }
  return server
}
