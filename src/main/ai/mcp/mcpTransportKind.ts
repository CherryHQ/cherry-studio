import type { McpServer } from '@shared/data/types/mcpServer'
import { isHostedMcpServer } from '@shared/utils/mcp'

import { hasInMemoryImplementation } from './servers/factory'

/** Discriminated transport target narrowed from the flat persisted `McpServer` DTO. */
export type McpTransportTarget =
  | { readonly kind: 'hosted'; readonly pluginId: string; readonly serverId: string }
  | { readonly kind: 'inMemory'; readonly name: string }
  | {
      readonly kind: 'url'
      readonly baseUrl: string
      readonly headers?: Readonly<Record<string, string>>
    }
  | {
      readonly kind: 'stdio'
      readonly command: string
      readonly args: readonly string[]
      readonly cwd?: string
      readonly env?: Readonly<Record<string, string>>
    }
  | { readonly kind: 'invalid' }

export function resolveMcpTransportTarget(server: McpServer): McpTransportTarget {
  if (isHostedMcpServer(server)) {
    return server.sourcePluginId && server.installSource === 'plugin'
      ? { kind: 'hosted', pluginId: server.sourcePluginId, serverId: server.id }
      : { kind: 'invalid' }
  }
  if (server.type === 'inMemory' && hasInMemoryImplementation(server.name)) {
    return { kind: 'inMemory', name: server.name }
  }
  if (server.baseUrl) {
    return {
      kind: 'url',
      baseUrl: server.baseUrl,
      ...(server.headers ? { headers: server.headers } : {})
    }
  }
  if (server.command) {
    return {
      kind: 'stdio',
      command: server.command,
      args: server.args ?? [],
      ...(server.cwd ? { cwd: server.cwd } : {}),
      ...(server.env ? { env: server.env } : {})
    }
  }
  return { kind: 'invalid' }
}

export function mcpTransportKind(server: McpServer): McpTransportTarget['kind'] {
  return resolveMcpTransportTarget(server).kind
}
