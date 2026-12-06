/** MCP tool `_meta` key that keeps a tool out of tool search: the Claude Agent SDK reads it natively, Pi via this module. */
export const MCP_ALWAYS_LOAD_META_KEY = 'anthropic/alwaysLoad'

export function isAlwaysLoadMcpTool(tool: { _meta?: Record<string, unknown> }): boolean {
  return tool._meta?.[MCP_ALWAYS_LOAD_META_KEY] === true
}
