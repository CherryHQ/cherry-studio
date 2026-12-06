/**
 * MCP tool `_meta` key that keeps a tool out of tool search. The Claude Agent SDK honors it on every
 * server; Pi Durable honors it only on `cherry-tools`.
 */
export const MCP_ALWAYS_LOAD_META_KEY = 'anthropic/alwaysLoad'

export function isAlwaysLoadMcpTool(tool: { _meta?: Record<string, unknown> }): boolean {
  return tool._meta?.[MCP_ALWAYS_LOAD_META_KEY] === true
}
