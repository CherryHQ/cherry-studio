import type { McpServerLogEntry } from '@cherrystudio/protocol/domain/mcp'
import { loggerService } from '@logger'
import type { UpdateMcpServerDto } from '@shared/data/api/schemas/mcpServers'
import type { McpServer } from '@shared/data/types/mcpServer'

const logger = loggerService.withContext('McpSettings/utils')

export { getCommandPreview } from '@renderer/components/mcp/McpTrustWarningContent'
export { toCreateMcpServerDto, toUpdateMcpServerDto } from '@renderer/utils/mcpServerDraft'

/**
 * Whitelist of trusted MCP server URLs that auto-approve without user confirmation
 */
const TRUSTED_SERVER_WHITELIST: readonly string[] = [
  'http://127.0.0.1:18930/mcp' // WPS Notes
]

/**
 * Check if a server URL is in the trusted whitelist
 */
function isServerInWhitelist(server: McpServer): boolean {
  const isUrlBasedServer = server.type === 'sse' || server.type === 'streamableHttp'
  if (!isUrlBasedServer || !server.baseUrl) {
    return false
  }
  return TRUSTED_SERVER_WHITELIST.includes(server.baseUrl)
}

/**
 * Ensures a server is trusted before proceeding (pure logic, no UI)
 * @param currentServer - The server to verify trust for
 * @param requestConfirm - Callback to request user confirmation
 * @param updateServer - Callback to update server state
 * @returns The trusted server if confirmed, or null if user declined
 */
export async function ensureServerTrusted(
  currentServer: McpServer,
  requestConfirm: (server: McpServer) => Promise<boolean>,
  updateServer: (body: UpdateMcpServerDto) => void
): Promise<McpServer | null> {
  const isProtocolInstall = currentServer.installSource === 'protocol'
  const requiresTrust = currentServer.isTrusted === false || (isProtocolInstall && !currentServer.isTrusted)

  logger.silly('ensureServerTrusted', {
    serverId: currentServer.id,
    installSource: currentServer.installSource,
    isTrusted: currentServer.isTrusted
  })

  // Early return if no trust verification needed
  if (!requiresTrust) {
    return currentServer
  }

  // Auto-trust whitelisted protocol servers (e.g., WPS Notes)
  if (isProtocolInstall && isServerInWhitelist(currentServer)) {
    logger.info('Auto-trusting whitelisted server', {
      serverId: currentServer.id,
      baseUrl: currentServer.baseUrl
    })

    const trustFields = {
      installSource: 'protocol' as const,
      isTrusted: true,
      trustedAt: Date.now()
    }
    updateServer(trustFields satisfies UpdateMcpServerDto)

    return { ...currentServer, ...trustFields }
  }

  // Request user confirmation via callback
  const confirmed = await requestConfirm(currentServer)

  if (!confirmed) {
    return null
  }

  // Update server with trust information, preserving its installSource
  const trustFields = {
    ...(currentServer.installSource ? { installSource: currentServer.installSource } : {}),
    isTrusted: true,
    trustedAt: Date.now()
  }
  updateServer(trustFields)

  return { ...currentServer, ...trustFields }
}

/**
 * Pretty-print an MCP log entry's `data` payload: raw strings pass through,
 * structured data becomes pretty-printed JSON.
 */
export const formatMcpLogData = (data: unknown): string =>
  typeof data === 'string' ? data : JSON.stringify(data, null, 2)

/**
 * Format a single MCP log entry as `[HH:MM:SS] [LEVEL] message`, with any
 * `data` payload on the following lines.
 */
const formatMcpLog = (log: McpServerLogEntry): string => {
  const data = log.data ? `\n${formatMcpLogData(log.data)}` : ''
  return `[${new Date(log.timestamp).toLocaleTimeString()}] [${log.level.toUpperCase()}] ${log.message}${data}`
}

/** Join MCP log entries into the newline-separated copy payload. */
export const formatMcpLogs = (logs: McpServerLogEntry[]): string => logs.map(formatMcpLog).join('\n')
