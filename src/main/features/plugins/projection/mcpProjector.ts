import { application } from '@application'
import type { DbOrTx } from '@data/db/types'
import { mcpServerService, type PluginProjectedMcpServerInput } from '@data/services/McpServerService'
import { pluginComponentService, type UpsertPluginComponentInput } from '@data/services/PluginComponentService'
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
  readonly createdIds: readonly string[]
  readonly updatedIds: readonly string[]
  readonly deletedStaleServers: readonly DeletedProjectedMcpServer[]
}

function makeLegacyPluginServerRef(pluginId: string, serverKey: string): string {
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
    description: server.description,
    logoUrl: server.logoUrl,
    provider: server.provider,
    providerUrl: server.providerUrl,
    tags: server.tags,
    command: server.command,
    args: server.args,
    env: server.env,
    cwd: server.cwd,
    baseUrl: server.baseUrl,
    headers: server.headers,
    reference: null,
    sourcePluginId: pluginId
  }
}

/**
 * Apply plugin-projected `mcp_server` creates, in-place updates, `plugin_component` anchor sync,
 * and stale-server deletions synchronously inside the caller's SQLite transaction so installation
 * and MCP projection rows commit or roll back atomically.
 */
export function applyPluginMcpProjectionTx(
  tx: DbOrTx,
  pluginId: string,
  servers: readonly ParsedPluginMcpServer[],
  enabled: boolean,
  options?: { readonly preserveServerKeys?: readonly string[] }
): StagedPluginMcpProjection {
  const existing = mcpServerService.listBySourcePluginIdTx(tx, pluginId)
  const existingById = new Map(existing.map((row) => [row.id, row]))
  const existingComponents = pluginComponentService.listByPluginAndKindTx(tx, pluginId, 'mcp')
  const existingByComponentKey = new Map<string, McpServer>()
  const componentByTargetId = new Map(existingComponents.map((comp) => [comp.targetId, comp]))
  for (const comp of existingComponents) {
    const matched = existingById.get(comp.targetId)
    if (matched) existingByComponentKey.set(comp.componentKey, matched)
  }
  const existingByLegacyRef = new Map(existing.filter((row) => row.reference).map((row) => [row.reference!, row]))

  const preservedKeys = new Set(options?.preserveServerKeys ?? [])
  const preservedTargetIds = new Set<string>()
  for (const key of preservedKeys) {
    const matched = existingByComponentKey.get(key) ?? existingByLegacyRef.get(makeLegacyPluginServerRef(pluginId, key))
    if (matched) preservedTargetIds.add(matched.id)
  }

  const desiredIds = new Set<string>()
  const serverIds: string[] = []
  const createdIds: string[] = []
  const updatedIds: string[] = []
  const componentEntries: Array<Omit<UpsertPluginComponentInput, 'pluginId' | 'kind'>> = []

  for (const server of servers) {
    const prev =
      existingByComponentKey.get(server.key) ?? existingByLegacyRef.get(makeLegacyPluginServerRef(pluginId, server.key))
    const input = toProjectedInput(pluginId, server, enabled)
    let targetId: string

    if (prev) {
      desiredIds.add(prev.id)
      mcpServerService.updatePluginProjectedTx(tx, prev.id, input)
      updatedIds.push(prev.id)
      serverIds.push(prev.id)
      targetId = prev.id
    } else {
      const created = mcpServerService.createPluginProjectedTx(tx, input)
      desiredIds.add(created.id)
      createdIds.push(created.id)
      serverIds.push(created.id)
      targetId = created.id
    }

    componentEntries.push({
      componentKey: server.key,
      targetId,
      relativePath: server.relativeDir ?? null
    })
  }

  for (const preservedId of preservedTargetIds) {
    if (desiredIds.has(preservedId)) continue
    const prevComp = componentByTargetId.get(preservedId)
    if (prevComp) {
      componentEntries.push({
        componentKey: prevComp.componentKey,
        targetId: prevComp.targetId,
        relativePath: prevComp.relativePath
      })
    }
  }

  const deletedStaleServers: DeletedProjectedMcpServer[] = []
  for (const stale of existing) {
    if (desiredIds.has(stale.id) || preservedTargetIds.has(stale.id)) continue
    const affectedAgentIds = mcpServerService.deleteTx(tx, stale.id)
    deletedStaleServers.push({ server: stale, affectedAgentIds })
  }

  pluginComponentService.syncKindTx(tx, pluginId, 'mcp', componentEntries)

  return {
    serverIds,
    count: serverIds.length,
    createdIds,
    updatedIds,
    deletedStaleServers
  }
}

function triggerServerToolsRefresh(
  catalog: ReturnType<typeof application.get<'McpCatalogService'>>,
  pluginId: string,
  serverId: string
): void {
  try {
    void catalog.refreshTools(serverId).catch((error) => {
      logger.warn('Failed to refresh tools for plugin MCP server', { pluginId, serverId, error })
    })
  } catch (error) {
    logger.warn('Failed to schedule tools refresh for plugin MCP server', { pluginId, serverId, error })
  }
}

async function stopInactiveServer(pluginId: string, serverId: string): Promise<void> {
  const runtime = application.get('McpRuntimeService')
  // Revoke cached tools before asynchronous shutdown, even if the transport never closes.
  application.get('McpCatalogService').clearSharedToolsCache(serverId)
  try {
    await runtime.stopServer(serverId)
  } catch (error) {
    logger.warn('Failed to stop inactive MCP server, retrying', { pluginId, serverId, error })
    if (mcpServerService.getById(serverId).isActive) return
    await runtime.stopServer(serverId).catch((retryError) => {
      logger.warn('MCP stop still pending after retry', { pluginId, serverId, error: retryError })
    })
  }
}

/**
 * Perform post-commit event emission, cache invalidation, and live runtime
 * stop/cleanup after `applyPluginMcpProjectionTx` has committed.
 */
export async function finalizePluginMcpProjection(pluginId: string, staged: StagedPluginMcpProjection): Promise<void> {
  const runtime = application.get('McpRuntimeService')
  const catalog = application.get('McpCatalogService')

  mcpServerService.notifyAvailabilityChanged(staged.serverIds)
  for (const id of staged.createdIds) {
    if (mcpServerService.getById(id).isActive) {
      triggerServerToolsRefresh(catalog, pluginId, id)
    }
  }

  for (const id of staged.updatedIds) {
    if (!mcpServerService.getById(id).isActive) {
      await stopInactiveServer(pluginId, id)
    } else {
      // The package dir path is version-independent, so the launch config (and connection key) is unchanged;
      // without an explicit restart the runtime keeps the process that loaded the old package files.
      void runtime.restartServer(id, null).catch((error) => {
        logger.warn('Failed to restart upgraded plugin MCP server', { pluginId, serverId: id, error })
      })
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

  logger.info('Synced plugin MCP servers', { pluginId, count: staged.count })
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
  await finalizePluginMcpProjection(pluginId, staged)
  return { serverIds: staged.serverIds, count: staged.count }
}

export async function reconcilePluginMcpServers(pluginId: string): Promise<void> {
  const servers = mcpServerService.listBySourcePluginId(pluginId)
  mcpServerService.notifyAvailabilityChanged(servers.map((server) => server.id))
  const catalog = application.get('McpCatalogService')
  await Promise.all(
    servers.map(async (server) => {
      if (server.isActive) triggerServerToolsRefresh(catalog, pluginId, server.id)
      else await stopInactiveServer(pluginId, server.id)
    })
  )
}

export async function removePluginMcpProjection(pluginId: string): Promise<void> {
  const servers = mcpServerService.listBySourcePluginId(pluginId)
  const runtime = application.get('McpRuntimeService')

  for (const server of servers) {
    await runtime.removeServer(server.id, { allowPluginManaged: true }).catch((error) => {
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
