import { application } from '@application'
import { mcpServerService, type PluginProjectedMcpServerInput } from '@data/services/McpServerService'
import { loggerService } from '@logger'
import type { McpServer } from '@shared/data/types/mcpServer'

import type { ParsedPluginMcpServer } from '../package/parser'

const logger = loggerService.withContext('PluginMcpProjector')

export interface SyncPluginMcpResult {
  readonly serverIds: readonly string[]
  readonly count: number
}

export interface PreparedPluginMcpProjection extends SyncPluginMcpResult {
  commit(): Promise<void>
  rollback(): Promise<void>
}

function makePluginServerRef(pluginId: string, serverKey: string): string {
  return `plugin:${pluginId}:${serverKey}`
}

function toProjectedInput(
  pluginId: string,
  server: ParsedPluginMcpServer,
  enabled: boolean
): PluginProjectedMcpServerInput {
  return {
    name: server.name,
    type: server.type,
    isActive: enabled,
    command: server.command,
    args: server.args,
    env: server.env,
    cwd: server.cwd,
    baseUrl: server.baseUrl,
    headers: server.headers,
    reference: makePluginServerRef(pluginId, server.key),
    sourcePluginId: pluginId
  }
}

/**
 * Stage plugin-projected `mcp_server` writes inside a single synchronous SQLite transaction,
 * returning explicit `commit()` and `rollback()` handles so install failures leave zero
 * orphan or mutated MCP rows behind.
 */
export function preparePluginMcpProjection(
  pluginId: string,
  servers: readonly ParsedPluginMcpServer[],
  enabled: boolean
): PreparedPluginMcpProjection {
  const existing = mcpServerService.listBySourcePluginId(pluginId)
  const existingByRef = new Map(existing.map((row) => [row.reference ?? row.name, row]))
  const desiredIds = new Set<string>()
  const serverIds: string[] = []
  const createdIds: string[] = []
  const updatedSnapshots: Array<{ id: string; previous: McpServer }> = []

  application.get('DbService').withWriteTx((tx) => {
    for (const server of servers) {
      const ref = makePluginServerRef(pluginId, server.key)
      const prev = existingByRef.get(ref)
      const input = toProjectedInput(pluginId, server, enabled)

      if (prev) {
        desiredIds.add(prev.id)
        updatedSnapshots.push({ id: prev.id, previous: prev })
        mcpServerService.updatePluginProjectedTx(tx, prev.id, input)
        serverIds.push(prev.id)
      } else {
        const created = mcpServerService.createPluginProjectedTx(tx, input)
        createdIds.push(created.id)
        desiredIds.add(created.id)
        serverIds.push(created.id)
      }
    }
  })

  const staleServers = existing.filter((row) => !desiredIds.has(row.id))
  let settled = false

  return {
    serverIds,
    count: serverIds.length,
    commit: async () => {
      if (settled) return
      settled = true

      const runtime = application.get('McpRuntimeService')
      const catalog = application.get('McpCatalogService')

      for (const { id } of updatedSnapshots) {
        mcpServerService.notifyChanged(id)
        if (!enabled) {
          await runtime.stopServer(id).catch((error) => {
            logger.warn('Failed to stop updated disabled plugin MCP server', { pluginId, serverId: id, error })
          })
        } else {
          try {
            catalog.clearSharedToolsCache(id)
          } catch (error) {
            logger.warn('Failed to clear shared tools cache for plugin MCP server', { pluginId, serverId: id, error })
          }
        }
      }

      for (const stale of staleServers) {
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
      }

      logger.info('Synced plugin MCP servers', { pluginId, count: serverIds.length, enabled })
    },
    rollback: async () => {
      if (settled) return
      settled = true

      try {
        application.get('DbService').withWriteTx((tx) => {
          for (const createdId of createdIds) {
            mcpServerService.deleteTx(tx, createdId)
          }
          for (const { id, previous } of updatedSnapshots) {
            mcpServerService.restorePluginProjectedTx(tx, id, previous)
          }
        })
        for (const { id } of updatedSnapshots) {
          mcpServerService.notifyChanged(id)
        }
      } catch (error) {
        logger.warn('Failed to roll back plugin MCP projection', { pluginId, error })
      }
    }
  }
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
  const prepared = preparePluginMcpProjection(pluginId, servers, enabled)
  try {
    await prepared.commit()
    return { serverIds: prepared.serverIds, count: prepared.count }
  } catch (error) {
    await prepared.rollback()
    throw error
  }
}

export async function setPluginMcpProjectionEnabled(pluginId: string, enabled: boolean): Promise<void> {
  const servers = mcpServerService.listBySourcePluginId(pluginId)
  const runtime = application.get('McpRuntimeService')

  for (const server of servers) {
    mcpServerService.update(server.id, { isActive: enabled })
    if (!enabled) {
      await runtime.stopServer(server.id).catch((error) => {
        logger.warn('Failed to stop disabled plugin MCP server', { pluginId, serverId: server.id, error })
      })
    }
  }
  logger.info('Updated plugin MCP servers enabled state', { pluginId, count: servers.length, enabled })
}

export async function removePluginMcpProjection(pluginId: string): Promise<void> {
  const servers = mcpServerService.listBySourcePluginId(pluginId)
  const runtime = application.get('McpRuntimeService')

  for (const server of servers) {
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
  }
  logger.info('Removed plugin MCP servers', { pluginId, count: servers.length })
}
