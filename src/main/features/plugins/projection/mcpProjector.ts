import type { DbOrTx } from '@data/db/types'
import {
  mcpServerService,
  type PluginMcpChanges,
  type PluginProjectedMcpServerInput
} from '@data/services/McpServerService'
import { pluginComponentService, type UpsertPluginComponentInput } from '@data/services/PluginComponentService'
import type { McpServer } from '@shared/data/types/mcpServer'

import type { ParsedPluginMcpServer } from '../package/parser'

type Projection = Omit<ParsedPluginMcpServer, 'type' | 'sourceFile'> & Pick<PluginProjectedMcpServerInput, 'type'>

function makeLegacyPluginServerRef(pluginId: string, serverKey: string): string {
  return `plugin:${pluginId}:${serverKey}`
}

function toProjectedInput(server: Projection, enabled: boolean): PluginProjectedMcpServerInput {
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
    reference: null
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
  servers: readonly Projection[],
  enabled: boolean,
  options?: { readonly preserveServerKeys?: readonly string[] }
): PluginMcpChanges {
  const existing = mcpServerService.listBySourcePluginIdTx(tx, pluginId)
  const existingById = new Map(existing.map((row) => [row.id, row]))
  const existingComponents = pluginComponentService.listByPluginAndKindTx(tx, pluginId, 'mcp')
  const existingByComponentKey = new Map<string, McpServer>()
  const componentByTargetId = new Map<string, (typeof existingComponents)[number]>()
  for (const comp of existingComponents) {
    if (!comp.targetId) continue
    componentByTargetId.set(comp.targetId, comp)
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
  const createdIds: string[] = []
  const updatedIds: string[] = []
  const componentEntries: Array<Omit<UpsertPluginComponentInput, 'pluginId' | 'kind'>> = []

  for (const server of servers) {
    const prev =
      existingByComponentKey.get(server.key) ??
      (server.type !== 'inMemory'
        ? existingByLegacyRef.get(makeLegacyPluginServerRef(pluginId, server.key))
        : undefined)
    const input = toProjectedInput(server, enabled)
    let targetId: string

    if (prev) {
      desiredIds.add(prev.id)
      mcpServerService.updatePluginProjectedTx(tx, prev.id, input)
      updatedIds.push(prev.id)
      targetId = prev.id
    } else {
      const created = mcpServerService.createPluginProjectedTx(tx, input)
      desiredIds.add(created.id)
      createdIds.push(created.id)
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
    if (prevComp?.targetId) {
      componentEntries.push({
        componentKey: prevComp.componentKey,
        targetId: prevComp.targetId,
        relativePath: prevComp.relativePath
      })
    }
  }

  const removed = existing
    .filter((server) => !desiredIds.has(server.id) && !preservedTargetIds.has(server.id))
    .map((server) => ({
      server: server.baseUrl
        ? { ...server, baseUrl: mcpServerService.getByIdWithSecretsTx(tx, server.id).baseUrl }
        : server,
      affectedAgentIds: mcpServerService.deleteTx(tx, server.id)
    }))

  pluginComponentService.syncKindTx(tx, pluginId, 'mcp', componentEntries)

  return { createdIds, updatedIds, removed }
}
