import { loggerService } from '@logger'
import type { Assistant } from '@shared/data/types/assistant'
import { DEFAULT_MCP_MODE } from '@shared/data/types/assistant'
import type { McpServer } from '@shared/data/types/mcpServer'
import { isBrowserMcpServer } from '@shared/utils/mcp'

const logger = loggerService.withContext('utils:mcp')

/**
 * 从npm readme中提取 npx mcp config
 * @param {string} readme readme字符串
 * @returns {Record<string, any> | null} mcp config sample
 */
export function getMcpConfigSampleFromReadme(readme: string): Record<string, any> | null {
  if (!readme) return null

  // Single-char `[^{}]` inside the repeated groups: `[^{}]*` there backtracks exponentially on unmatched blocks.
  const regex = /"mcpServers"\s*:\s*({(?:[^{}]|{(?:[^{}]|{[^{}]*})*})*})/g
  for (const match of readme.matchAll(regex)) {
    // One malformed or empty block must not hide the valid samples after it.
    try {
      const parsed = JSON.parse(match[1])
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
      for (const server of Object.values(parsed)) {
        if (server && typeof server === 'object' && (server as Record<string, any>).command === 'npx') {
          return server as Record<string, any>
        }
      }
    } catch (e) {
      logger.error('getMcpConfigSampleFromReadme', e as Error)
    }
  }
  return null
}

/**
 * Whether the assistant can contribute MCP function tools to a request. Main resolves Manual mode with
 * no linked servers to an empty set, so it is not a tool signal (same as disabled). Main also only
 * serves active, non-browser servers, so pass `activeServers` (all active servers) once loaded to
 * match it: Auto with none, or Manual with none of its links active, is no signal. Omit it while
 * loading to stay conservative (assume tools).
 */
export function hasMcpToolSignals(
  assistant: Pick<Assistant, 'settings' | 'mcpServerIds'>,
  activeServers?: ReadonlyArray<Pick<McpServer, 'id' | 'type' | 'name'>>
): boolean {
  const mode = assistant.settings?.mcpMode ?? DEFAULT_MCP_MODE
  if (mode === 'disabled') return false
  const linked = mode === 'manual' ? new Set(assistant.mcpServerIds ?? []) : null
  if (linked && linked.size === 0) return false
  if (!activeServers) return true
  return activeServers.some((server) => !isBrowserMcpServer(server) && (!linked || linked.has(server.id)))
}
