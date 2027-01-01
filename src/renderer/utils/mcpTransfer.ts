import { safeValidateMcpConfig } from '@renderer/types/mcp'
import { vaultMask, isCredentialPlaceholder } from '@renderer/utils/vaultCredentials'
import type { McpOAuthConfig, McpServer } from '@shared/data/types/mcpServer'
import { isBuiltinMcpServerName } from '@shared/utils/mcp'

const USER_INSTALL_SOURCES = new Set<McpServer['installSource']>(['manual', 'protocol', 'ai_assisted'])

function sanitizeOAuthForExport(oauth: McpOAuthConfig | undefined): Omit<McpOAuthConfig, 'clientSecret'> | undefined {
  if (!oauth) return undefined
  const cleaned = Object.fromEntries(
    Object.entries(oauth).filter(([key, value]) => key !== 'clientSecret' && value !== undefined)
  )
  return Object.keys(cleaned).length > 0 ? cleaned : undefined
}

export function isExportableMcpServer(server: McpServer): boolean {
  return (
    server.type !== 'inMemory' &&
    server.installSource !== 'builtin' &&
    server.installSource !== 'plugin' &&
    !server.sourcePluginId &&
    (USER_INSTALL_SOURCES.has(server.installSource) ||
      !isBuiltinMcpServerName(server.name) ||
      // Older ModelScope installs did not record an install source.
      (server.provider === 'ModelScope' && (server.type === 'streamableHttp' || server.type === 'sse')))
  )
}

export function serializeMcpServersForExport(servers: readonly McpServer[]): string {
  const eligible = servers.filter(isExportableMcpServer)
  if (eligible.length === 0) throw new Error('no_exportable_mcp_servers')

  if (eligible.some((server) => server.name === '__proto__')) throw new Error('unsupported_mcp_server_name')

  const names = new Set(eligible.map((server) => server.name))
  const usedKeys = new Set<string>()
  const exportKey = (name: string) => {
    let key = name
    // A generated key must not take the name of another exported server.
    for (let n = 2; usedKeys.has(key) || (key !== name && names.has(key)); n++) key = `${name}-${n}`
    usedKeys.add(key)
    return key
  }

  const payload = {
    mcpServers: Object.fromEntries(
      eligible.map((server) => [
        exportKey(server.name),
        Object.fromEntries(
          Object.entries({
            name: server.name,
            type: server.type ?? (server.baseUrl ? 'sse' : 'stdio'),
            description: server.description,
            url:
              server.baseUrl && (isCredentialPlaceholder(server.baseUrl) || server.baseUrl.includes(vaultMask))
                ? 'https://example.invalid/'
                : server.baseUrl,
            command: server.command,
            cwd: server.cwd,
            registryUrl: server.registryUrl,
            args: server.args,
            env: server.env,
            headers: server.headers,
            oauth: sanitizeOAuthForExport(server.oauth),
            provider: server.provider,
            providerUrl: server.providerUrl,
            logoUrl: server.logoUrl,
            tags: server.tags,
            longRunning: server.longRunning,
            timeout: server.timeout,
            dxtVersion: server.dxtVersion,
            dxtPath: server.dxtPath,
            reference: server.reference,
            searchKey: server.searchKey,
            configSample: server.configSample,
            toolSettings: server.toolSettings,
            shouldConfig: server.shouldConfig
          }).filter(([, value]) => value !== undefined)
        )
      ])
    )
  }
  const parsed = safeValidateMcpConfig(payload)
  if (!parsed.success || Object.keys(parsed.data.mcpServers).length !== eligible.length) {
    throw new Error('invalid_mcp_export')
  }
  return JSON.stringify(
    payload,
    (_, value) => (typeof value === 'string' && isCredentialPlaceholder(value) ? '' : value),
    2
  )
}
