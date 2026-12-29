import type { McpServer } from '@shared/data/types/mcpServer'

export type McpStartupMode = 'eager' | 'lazy'

export type McpStartupModeResolver = () => McpStartupMode

export const DEFAULT_MCP_STARTUP_MODE: McpStartupMode = 'eager'

/**
 * Decides whether a server should be prewarmed on startup.
 * Takes the full server record so future per-server always-on policies keep this signature.
 */
export function shouldPrewarmMcpServer(server: McpServer, mode: McpStartupMode): boolean {
  if (!server.isActive) return false
  return mode === 'eager'
}
