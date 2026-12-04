import { application } from '@application'
import { mcpServerService } from '@data/services/McpServerService'
import { loggerService } from '@logger'

import type { ParsedPluginMcpServer } from '../package/parser'

const logger = loggerService.withContext('PluginMcpProjector')

export interface SyncPluginMcpResult {
  readonly serverIds: readonly string[]
  readonly count: number
}

function makePluginServerRef(pluginId: string, serverKey: string): string {
  return `plugin:${pluginId}:${serverKey}`
}

/**
 * Projects a plugin package's normalized MCP servers into `mcp_server` rows
 * (`installSource: 'plugin'`, `sourcePluginId: pluginId`), updating existing rows
 * in-place on upgrade and removing stale servers no longer declared by the package.
 */
export async function syncPluginMcpProjection(
  pluginId: string,
  servers: readonly ParsedPluginMcpServer[],
  enabled: boolean
): Promise<SyncPluginMcpResult> {
  const existing = mcpServerService.listBySourcePluginId(pluginId)
  const existingByRef = new Map(existing.map((row) => [row.reference ?? row.name, row]))
  const desiredIds = new Set<string>()
  const serverIds: string[] = []

  const runtime = application.getOptional('McpRuntimeService')
  const catalog = application.getOptional('McpCatalogService')

  for (const server of servers) {
    const ref = makePluginServerRef(pluginId, server.key)
    const prev = existingByRef.get(ref)

    if (prev) {
      desiredIds.add(prev.id)
      mcpServerService.update(prev.id, {
        name: server.name,
        type: server.type,
        isActive: enabled,
        command: server.command,
        args: server.args ? [...server.args] : undefined,
        env: server.env ? { ...server.env } : undefined,
        cwd: server.cwd,
        baseUrl: server.baseUrl,
        headers: server.headers ? { ...server.headers } : undefined,
        reference: ref,
        installSource: 'plugin',
        sourcePluginId: pluginId
      })
      if (!enabled && runtime) {
        await runtime.stopServer(prev.id).catch((error) => {
          logger.warn('Failed to stop updated disabled plugin MCP server', { pluginId, serverId: prev.id, error })
        })
      } else if (catalog) {
        catalog.clearSharedToolsCache(prev.id)
      }
      serverIds.push(prev.id)
    } else {
      const created = mcpServerService.create({
        name: server.name,
        type: server.type,
        isActive: enabled,
        command: server.command,
        args: server.args ? [...server.args] : undefined,
        env: server.env ? { ...server.env } : undefined,
        cwd: server.cwd,
        baseUrl: server.baseUrl,
        headers: server.headers ? { ...server.headers } : undefined,
        reference: ref,
        installSource: 'plugin',
        sourcePluginId: pluginId
      })
      desiredIds.add(created.id)
      serverIds.push(created.id)
    }
  }

  for (const stale of existing) {
    if (desiredIds.has(stale.id)) continue
    if (runtime) {
      await runtime.removeServer(stale.id).catch((error) => {
        logger.warn('Failed to remove stale plugin MCP server via runtime; deleting DB row directly', {
          pluginId,
          serverId: stale.id,
          error
        })
        try {
          mcpServerService.delete(stale.id)
        } catch {
          // Already deleted
        }
      })
    } else {
      mcpServerService.delete(stale.id)
    }
  }

  logger.info('Synced plugin MCP servers', { pluginId, count: serverIds.length, enabled })
  return { serverIds, count: serverIds.length }
}

export async function setPluginMcpProjectionEnabled(pluginId: string, enabled: boolean): Promise<void> {
  const servers = mcpServerService.listBySourcePluginId(pluginId)
  const runtime = application.getOptional('McpRuntimeService')

  for (const server of servers) {
    mcpServerService.update(server.id, { isActive: enabled })
    if (!enabled && runtime) {
      await runtime.stopServer(server.id).catch((error) => {
        logger.warn('Failed to stop disabled plugin MCP server', { pluginId, serverId: server.id, error })
      })
    }
  }
  logger.info('Updated plugin MCP servers enabled state', { pluginId, count: servers.length, enabled })
}

export async function removePluginMcpProjection(pluginId: string): Promise<void> {
  const servers = mcpServerService.listBySourcePluginId(pluginId)
  const runtime = application.getOptional('McpRuntimeService')

  for (const server of servers) {
    if (runtime) {
      await runtime.removeServer(server.id).catch((error) => {
        logger.warn('Failed to remove plugin MCP server via runtime; deleting DB row directly', {
          pluginId,
          serverId: server.id,
          error
        })
        try {
          mcpServerService.delete(server.id)
        } catch {
          // Already deleted
        }
      })
    } else {
      mcpServerService.delete(server.id)
    }
  }
  logger.info('Removed plugin MCP servers', { pluginId, count: servers.length })
}
