import { and, eq, inArray, isNull } from 'drizzle-orm'

import { mcpToolTable as tools } from '@data/db/schemas/mcpTool'
import type { DbOrTx } from '@data/db/types'
import { buildMcpToolWireId } from '@main/utils/mcpToolId'
import {
  buildMcpWireWildcard,
  resolveMcpSourceToolSettings,
  type McpPolicyTool
} from '@shared/ai/tools/mcpSourcePolicy'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { ComponentChange } from '@shared/data/api/schemas/mcpServers'
import { PRESET_MCP_SERVERS } from '@shared/data/presets/mcpServers'
import type { McpServer, McpToolSettings } from '@shared/data/types/mcpServer'

type Change = Extract<ComponentChange, { kind: 'tool' }>
type Server = Pick<McpServer, 'name' | 'installSource'>
type Settings = McpToolSettings[string]

function defaults(server: Server) {
  return server.installSource === 'builtin'
    ? PRESET_MCP_SERVERS.find((p) => p.name === server.name)?.toolSettings
    : undefined
}

function resolve(settings?: Settings, preset?: Settings) {
  return {
    enabled: settings?.enabled ?? preset?.enabled ?? true,
    autoApprove: settings?.autoApprove ?? preset?.autoApprove ?? true
  }
}

// Direct calls may only have the wire name. Resolve saved ID restrictions just as discovery does.
function resolveExternal(server: McpServer, tool: McpPolicyTool) {
  if (tool.id || !server.toolSettings) return resolveMcpSourceToolSettings(server, tool)
  return resolveMcpSourceToolSettings(server, {
    name: tool.name,
    id: buildMcpToolWireId({ serverId: server.id, serverName: server.name, toolName: tool.name })
  })
}

function readTx(tx: DbOrTx, ids: string[]) {
  const result = new Map<string, McpToolSettings>()
  if (!ids.length) return result
  for (const row of tx.select().from(tools).where(inArray(tools.serverId, ids)).all()) {
    const entries: McpToolSettings = result.get(row.serverId) ?? Object.create(null)
    entries[row.toolName] = {
      ...(row.enabled !== null && { enabled: row.enabled }),
      ...(row.autoApprove !== null && { autoApprove: row.autoApprove })
    }
    result.set(row.serverId, entries)
  }
  return result
}

function hydrateTx(tx: DbOrTx, servers: McpServer[]) {
  const stored = readTx(
    tx,
    servers.map((s) => s.id)
  )
  for (const server of servers) {
    const settings: McpToolSettings = stored.get(server.id) ?? Object.create(null)
    for (const [name, preset] of Object.entries(defaults(server) ?? {}))
      settings[name] = { ...preset, ...settings[name] }
    server.toolSettings = settings
  }
  return servers
}

function patchTx(tx: DbOrTx, serverId: string, change: Change) {
  const { name, field, value } = change
  const key = and(eq(tools.serverId, serverId), eq(tools.toolName, name))
  if (value === null) {
    tx.update(tools)
      .set({ [field]: null })
      .where(key)
      .run()
    tx.delete(tools)
      .where(and(key, isNull(tools.enabled), isNull(tools.autoApprove)))
      .run()
    return
  }
  tx.insert(tools)
    .values({ serverId, toolName: name, [field]: value })
    .onConflictDoUpdate({ target: [tools.serverId, tools.toolName], set: { [field]: value } })
    .run()
}

function patchExternalTx(tx: DbOrTx, server: McpServer, change: Change) {
  const wildcard = buildMcpWireWildcard(server.name)
  if (change.value === true && server.toolSettings?.[wildcard]?.[change.field] === false)
    throw DataApiErrorFactory.invalidOperation('MCP access', 'Server wildcard applies to all tools')
  // The hashed ID belongs to one tool. Keep the lossy legacy alias for its other possible owners.
  const id = buildMcpToolWireId({ serverId: server.id, serverName: server.name, toolName: change.name })
  if (server.toolSettings?.[id]?.[change.field] !== undefined)
    patchTx(tx, server.id, { ...change, name: id, value: null })
  patchTx(tx, server.id, change)
}

function replaceTx(tx: DbOrTx, serverId: string, settings: McpToolSettings) {
  tx.delete(tools).where(eq(tools.serverId, serverId)).run()
  for (const [toolName, { enabled, autoApprove }] of Object.entries(settings)) {
    if (enabled !== undefined || autoApprove !== undefined)
      tx.insert(tools).values({ serverId, toolName, enabled, autoApprove }).run()
  }
}

export const mcpToolService = { readTx, hydrateTx, resolve, resolveExternal, patchTx, patchExternalTx, replaceTx }
