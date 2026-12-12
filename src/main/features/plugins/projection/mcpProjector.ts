import { application } from '@application'
import type { DbOrTx } from '@data/db/types'
import { mcpServerService, type PluginProjectedMcpServerInput } from '@data/services/McpServerService'
import { loggerService } from '@logger'
import type { McpServer } from '@shared/data/types/mcpServer'

import type { ParsedPluginMcpServer } from '../package/parser'

const logger = loggerService.withContext('PluginMcpProjector')

export interface SyncPluginMcpResult {
  readonly serverIds: readonly string[]
  readonly count: number
}

export interface DeletedProjectedMcpServer {
  readonly server: McpServer
  readonly affectedAgentIds: readonly string[]
}

export interface StagedPluginMcpProjection extends SyncPluginMcpResult {
  readonly updatedIds: readonly string[]
  readonly deletedStaleServers: readonly DeletedProjectedMcpServer[]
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
 * Apply plugin-projected `mcp_server` creates, in-place updates, and stale-server
 * deletions synchronously inside the caller's SQLite transaction so installation and
 * MCP projection rows commit or roll back atomically.
 */
export function applyPluginMcpProjectionTx(
  tx: DbOrTx,
  pluginId: string,
  servers: readonly ParsedPluginMcpServer[],
  enabled: boolean
): StagedPluginMcpProjection {
  const existing = mcpServerService.listBySourcePluginIdTx(tx, pluginId)
  const existingByRef = new Map(existing.map((row) => [row.reference ?? row.name, row]))
  const desiredIds = new Set<string>()
  const serverIds: string[] = []
  const updatedIds: string[] = []

  for (const server of servers) {
    const ref = makePluginServerRef(pluginId, server.key)
    const prev = existingByRef.get(ref)
    const input = toProjectedInput(pluginId, server, enabled)

    if (prev) {
      desiredIds.add(prev.id)
      mcpServerService.updatePluginProjectedTx(tx, prev.id, input)
      updatedIds.push(prev.id)
      serverIds.push(prev.id)
    } else {
      const created = mcpServerService.createPluginProjectedTx(tx, input)
      desiredIds.add(created.id)
      serverIds.push(created.id)
    }
  }

  const deletedStaleServers: DeletedProjectedMcpServer[] = []
  for (const stale of existing) {
    if (desiredIds.has(stale.id)) continue
    const affectedAgentIds = mcpServerService.deleteTx(tx, stale.id)
    deletedStaleServers.push({ server: stale, affectedAgentIds })
  }

  return {
    serverIds,
    count: serverIds.length,
    updatedIds,
    deletedStaleServers
  }
}

/**
 * Perform post-commit event emission, cache invalidation, and live runtime
 * stop/cleanup after `applyPluginMcpProjectionTx` has committed.
 */
export async function finalizePluginMcpProjection(
  pluginId: string,
  staged: StagedPluginMcpProjection,
  enabled: boolean
): Promise<void> {
  const runtime = application.get('McpRuntimeService')
  const catalog = application.get('McpCatalogService')

  for (const id of staged.updatedIds) {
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

  for (const { server, affectedAgentIds } of staged.deletedStaleServers) {
    mcpServerService.notifyDeleted(server.id, affectedAgentIds)
    await runtime.cleanupRemovedServer(server).catch((error) => {
      logger.warn('Failed to clean up removed stale plugin MCP server runtime state', {
        pluginId,
        serverId: server.id,
        error
      })
    })
  }

  logger.info('Synced plugin MCP servers', { pluginId, count: staged.count, enabled })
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
  const staged = application
    .get('DbService')
    .withWriteTx((tx) => applyPluginMcpProjectionTx(tx, pluginId, servers, enabled))
  await finalizePluginMcpProjection(pluginId, staged, enabled)
  return { serverIds: staged.serverIds, count: staged.count }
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
