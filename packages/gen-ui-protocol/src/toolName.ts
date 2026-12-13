export const GEN_UI_TOOL_NAME = 'render_ui'

// Agent sessions reach the tool through the in-process cherry-tools MCP server; Pi sanitizes the dash.
const CHERRY_TOOLS_SERVERS = ['cherry-tools', 'cherry_tools']

/**
 * Recognizes a `render_ui` call by its wire name: bare in Assistant topics, MCP-prefixed in Agent sessions.
 * With `server`, `name` is the unprefixed tool name of that MCP server.
 */
export function isGenUiToolName(name: string, server?: string): boolean {
  if (server !== undefined) return name === GEN_UI_TOOL_NAME && CHERRY_TOOLS_SERVERS.includes(server)
  return (
    name === GEN_UI_TOOL_NAME || CHERRY_TOOLS_SERVERS.some((prefix) => name === `mcp__${prefix}__${GEN_UI_TOOL_NAME}`)
  )
}
