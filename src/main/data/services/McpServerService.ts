/**
 * MCP Server Service - handles MCP server CRUD operations
 *
 * Provides business logic for:
 * - MCP server CRUD operations
 * - Listing with optional filters (isActive, type)
 */

import { createHash } from 'node:crypto'

import { and, asc, eq, getTableColumns, inArray, isNotNull, or, type SQL, sql } from 'drizzle-orm'
import { isEqual } from 'es-toolkit/compat'

import { application } from '@application'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import { mcpServerTable } from '@data/db/schemas/mcpServer'
import { type PluginComponentRow, pluginComponentTable } from '@data/db/schemas/pluginComponent'
import { pluginInstallationTable } from '@data/db/schemas/pluginInstallation'
import type { DbOrTx, DbType } from '@data/db/types'
import { agentService } from '@data/services/AgentService'
import { pluginComponentService } from '@data/services/PluginComponentService'
import { loggerService } from '@logger'
import { Emitter } from '@main/core/lifecycle'
import { defaultAppHeaders, mergeHeaders } from '@main/utils/http'
import { buildMcpToolWireId } from '@main/utils/mcpToolId'
import { buildMcpWireToolId, buildMcpWireWildcard } from '@shared/ai/tools/mcpSourcePolicy'
import { DataApiErrorFactory, ErrorCode } from '@shared/data/api/errors'
import type {
  ComponentChange,
  CreateMcpServerDto,
  InstallMcpServerPresetDto,
  ListMcpServersQuery,
  UpdateMcpServerDto
} from '@shared/data/api/schemas/mcpServers'
import { FEATURED_MCP_PRESETS, PRESET_MCP_SERVERS } from '@shared/data/presets/mcpServers'
import type { McpServer } from '@shared/data/types/mcpServer'

import { nullsToUndefined, timestampToISO } from './utils/rowMappers'

const logger = loggerService.withContext('DataApi:McpServerService')

// Project the user's choice through the package gate. Orphaned managed rows must stay inactive.
const ownerId = sql`coalesce(${pluginComponentTable.pluginId}, ${mcpServerTable.sourcePluginId})`
const effectiveActive = sql`(${mcpServerTable.isActive} and (
  (${ownerId} is null and ${mcpServerTable.installSource} is not 'plugin')
  or ${pluginInstallationTable.installState} is 'installed-enabled'
))`.mapWith(mcpServerTable.isActive)

/**
 * Convert database row to McpServer entity
 */
function rowToMcpServer(
  row: typeof mcpServerTable.$inferSelect,
  component: PluginComponentRow | null = null
): McpServer {
  const clean = nullsToUndefined(row)
  return {
    ...clean,
    sourcePluginId: component?.pluginId ?? clean.sourcePluginId,
    type: clean.type as McpServer['type'],
    installSource: clean.installSource as McpServer['installSource'],
    createdAt: timestampToISO(row.createdAt),
    updatedAt: timestampToISO(row.updatedAt)
  }
}

export interface PluginProjectedMcpServerInput {
  readonly name: string
  readonly type: 'stdio' | 'sse' | 'streamableHttp'
  readonly isActive: boolean
  readonly description?: string
  readonly logoUrl?: string
  readonly provider?: string
  readonly providerUrl?: string
  readonly tags?: readonly string[]
  readonly command?: string
  readonly args?: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  readonly cwd?: string
  readonly baseUrl?: string
  readonly headers?: Readonly<Record<string, string>>
  readonly reference?: string | null
  readonly sourcePluginId: string
}

function sanitizeClientServerDto<T extends Record<string, unknown>>(dto: T): Omit<T, 'sourcePluginId'> {
  if (!('sourcePluginId' in dto)) return dto
  const copy = { ...dto }
  delete copy.sourcePluginId
  return copy
}

const pathValue = (env: Record<string, string> | undefined) =>
  Object.entries(env ?? {})
    .filter(([key]) => key.toLowerCase() === 'path')
    .at(-1)?.[1]

function isSameConnectionConfig(server: CreateMcpServerDto, config: CreateMcpServerDto): boolean {
  const type = config.type ?? (config.baseUrl ? 'sse' : 'stdio')
  if (server.name !== config.name || server.installSource === 'builtin' || server.type === 'inMemory') return false
  if ((server.type ?? (server.baseUrl ? 'sse' : 'stdio')) !== type || (server.baseUrl ?? '') !== (config.baseUrl ?? ''))
    return false
  if (type !== 'stdio')
    return isEqual(mergeHeaders(defaultAppHeaders(), server.headers), mergeHeaders(defaultAppHeaders(), config.headers))
  return (
    (server.command ?? '').trim() === (config.command ?? '').trim() &&
    isEqual(server.args ?? [], config.args ?? []) &&
    isEqual(server.env ?? {}, config.env ?? {}) &&
    (process.platform !== 'win32' || pathValue(server.env) === pathValue(config.env)) &&
    (server.registryUrl ?? '') === (config.registryUrl ?? '') &&
    (server.dxtPath ?? '') === (config.dxtPath ?? '')
  )
}

function canonicalEntries(record: Record<string, string>) {
  return Object.keys(record)
    .sort()
    .map((key) => [key, record[key]])
}

function importedConfigKey(server: CreateMcpServerDto) {
  const type = server.type ?? (server.baseUrl ? 'sse' : 'stdio')
  const sample = server.configSample
  return JSON.stringify({
    name: server.name,
    type,
    baseUrl: server.baseUrl ?? '',
    headers: canonicalEntries(
      type === 'stdio' ? (server.headers ?? {}) : mergeHeaders(defaultAppHeaders(), server.headers)
    ),
    command: (server.command ?? '').trim(),
    args: server.args ?? [],
    env: canonicalEntries(server.env ?? {}),
    path: process.platform === 'win32' && type === 'stdio' ? pathValue(server.env) : undefined,
    cwd: server.cwd ?? '',
    registryUrl: server.registryUrl ?? '',
    dxtPath: server.dxtPath ?? '',
    timeout: server.timeout,
    longRunning: Boolean(server.longRunning),
    disabledTools: [...new Set(server.disabledTools)].sort(),
    disabledAutoApproveTools: [...new Set(server.disabledAutoApproveTools)].sort(),
    description: server.description ?? '',
    provider: server.provider ?? '',
    providerUrl: server.providerUrl ?? '',
    logoUrl: server.logoUrl ?? '',
    tags: server.tags ?? [],
    dxtVersion: server.dxtVersion ?? '',
    reference: server.reference ?? '',
    searchKey: server.searchKey ?? '',
    configSample: sample && {
      command: sample.command,
      args: sample.args,
      env: sample.env && canonicalEntries(sample.env)
    },
    shouldConfig: Boolean(server.shouldConfig)
  })
}

function isComparableImportedServer(server: CreateMcpServerDto) {
  return server.installSource !== 'builtin' && server.type !== 'inMemory'
}

type ImportReplay = {
  payloadHash: string
  servers: McpServer[]
  expiresAt: number
  timer: NodeJS.Timeout
}
const MAX_IMPORT_REPLAYS = 64
const IMPORT_REPLAY_TTL_MS = 60_000

function removeImportReplay(entries: Map<string, ImportReplay>, key: string) {
  const replay = entries.get(key)
  if (!replay) return
  clearTimeout(replay.timer)
  entries.delete(key)
}

export interface PluginMcpChanges {
  readonly createdIds: readonly string[]
  readonly updatedIds: readonly string[]
  readonly removed: readonly { server: McpServer; affectedAgentIds: readonly string[] }[]
}

export interface McpServerChange {
  readonly serverId: string
  readonly kind: 'updated' | 'projected' | 'deleted'
}

export class McpServerService {
  private readonly importReplayByDb = new WeakMap<DbType, Map<string, ImportReplay>>()
  private readonly _onChanged = new Emitter<McpServerChange>()
  readonly onChanged = this._onChanged.event

  private get db() {
    return application.get('DbService').getDb()
  }

  private selectWithComponent(dbOrTx: DbOrTx) {
    return dbOrTx
      .select({
        server: { ...getTableColumns(mcpServerTable), isActive: effectiveActive },
        component: pluginComponentTable
      })
      .from(mcpServerTable)
      .leftJoin(
        pluginComponentTable,
        and(eq(pluginComponentTable.kind, 'mcp'), eq(pluginComponentTable.targetId, mcpServerTable.id))
      )
      .leftJoin(pluginInstallationTable, eq(pluginInstallationTable.id, ownerId))
  }

  /**
   * Get an MCP server by ID
   */
  getById(id: string): McpServer {
    return this.readById(this.db, id)
  }

  private readById(db: DbOrTx, id: string): McpServer {
    const [row] = this.selectWithComponent(db).where(eq(mcpServerTable.id, id)).limit(1).all()

    if (!row) {
      throw DataApiErrorFactory.notFound('McpServer', id)
    }

    return rowToMcpServer(row.server, row.component)
  }

  /**
   * List MCP servers with optional filters
   */
  list(query: ListMcpServersQuery): { items: McpServer[]; total: number; page: number } {
    const conditions: SQL[] = []
    if (query.id !== undefined) {
      conditions.push(eq(mcpServerTable.id, query.id))
    }
    if (query.isActive !== undefined) {
      conditions.push(eq(effectiveActive, Number(query.isActive)))
    }
    if (query.type !== undefined) {
      conditions.push(eq(mcpServerTable.type, query.type))
    }

    const whereClause = conditions.length > 0 ? and(...conditions) : undefined

    const rows = this.selectWithComponent(this.db).where(whereClause).orderBy(asc(mcpServerTable.sortOrder)).all()
    return {
      items: rows.map((row) => rowToMcpServer(row.server, row.component)),
      total: rows.length,
      page: 1
    }
  }

  listBySourcePluginId(sourcePluginId: string): McpServer[] {
    return this.listBySourcePluginIdTx(this.db, sourcePluginId)
  }

  listBySourcePluginIdTx(tx: DbOrTx, sourcePluginId: string): McpServer[] {
    const targetIds = pluginComponentService.listByPluginAndKindTx(tx, sourcePluginId, 'mcp').map((c) => c.targetId)
    const predicate =
      targetIds.length > 0
        ? or(inArray(mcpServerTable.id, targetIds), eq(mcpServerTable.sourcePluginId, sourcePluginId))
        : eq(mcpServerTable.sourcePluginId, sourcePluginId)
    const rows = this.selectWithComponent(tx)
      .where(predicate)
      .orderBy(asc(mcpServerTable.sortOrder), asc(mcpServerTable.createdAt))
      .all()
    return rows.map((row) => rowToMcpServer(row.server, row.component))
  }

  listPluginServerRefs(): Array<{ id: string; reference: string | null; sourcePluginId: string }> {
    const rows = this.db
      .select({
        id: mcpServerTable.id,
        reference: mcpServerTable.reference,
        sourcePluginId: mcpServerTable.sourcePluginId
      })
      .from(mcpServerTable)
      .where(isNotNull(mcpServerTable.sourcePluginId))
      .orderBy(asc(mcpServerTable.sortOrder), asc(mcpServerTable.createdAt))
      .all()
    return rows.filter((row): row is { id: string; reference: string | null; sourcePluginId: string } =>
      Boolean(row.sourcePluginId)
    )
  }

  findByConfig(config: CreateMcpServerDto): McpServer | undefined {
    return this.findByNameTx(this.db, config.name).find((server) => isSameConnectionConfig(server, config))
  }

  private findByNameTx(tx: DbOrTx, name: string): McpServer[] {
    return this.selectWithComponent(tx)
      .where(eq(mcpServerTable.name, name))
      .orderBy(asc(mcpServerTable.createdAt), asc(mcpServerTable.id))
      .all()
      .map((row) => rowToMcpServer(row.server, row.component))
  }

  importMany(dtos: CreateMcpServerDto[], { idempotencyKey }: { idempotencyKey?: string } = {}): McpServer[] {
    const db = this.db
    const payloadHash = idempotencyKey && createHash('sha256').update(JSON.stringify(dtos)).digest('hex')
    const replays = this.importReplayByDb.get(db)
    if (idempotencyKey && replays) {
      const replay = replays.get(idempotencyKey)
      if (replay) {
        if (replay.expiresAt <= Date.now()) removeImportReplay(replays, idempotencyKey)
        else if (replay.payloadHash === payloadHash) return replay.servers
      }
    }

    const servers = application.get('DbService').withWriteTx((tx) => {
      for (const dto of dtos) this.validateName(dto.name)

      const existingByName = new Map<string, Set<string>>()
      const existingConflicts = new Set<string>()
      const seenInBatch = new Set<string>()
      const uniqueDtos: CreateMcpServerDto[] = []
      for (const dto of dtos) {
        if (!isComparableImportedServer(dto)) {
          uniqueDtos.push(dto)
          continue
        }

        const key = importedConfigKey(dto)
        if (seenInBatch.has(key)) continue
        seenInBatch.add(key)

        let existing = existingByName.get(dto.name)
        if (!existing) {
          existing = new Set(this.findByNameTx(tx, dto.name).filter(isComparableImportedServer).map(importedConfigKey))
          existingByName.set(dto.name, existing)
        }
        if (existing.has(key)) existingConflicts.add(dto.name)
        else uniqueDtos.push(dto)
      }

      if (existingConflicts.size) {
        const identifiers = [...existingConflicts]
        throw DataApiErrorFactory.create(ErrorCode.CONFLICT, `MCP server already exists: ${identifiers.join(', ')}`, {
          resource: 'McpServer',
          description: 'Duplicate MCP server configuration',
          identifiers
        })
      }

      return uniqueDtos.map((dto) => {
        const [row] = tx.insert(mcpServerTable).values(sanitizeClientServerDto(dto)).returning().all()
        return rowToMcpServer(row)
      })
    })

    // A timed-out IPC may still commit. Publish the result only after the transaction succeeds.
    if (idempotencyKey && payloadHash) {
      const entries = replays ?? new Map<string, ImportReplay>()
      removeImportReplay(entries, idempotencyKey)
      const timer = setTimeout(() => {
        if (entries.get(idempotencyKey)?.timer === timer) entries.delete(idempotencyKey)
      }, IMPORT_REPLAY_TTL_MS)
      timer.unref?.()
      entries.set(idempotencyKey, { payloadHash, servers, expiresAt: Date.now() + IMPORT_REPLAY_TTL_MS, timer })
      if (entries.size > MAX_IMPORT_REPLAYS) removeImportReplay(entries, entries.keys().next().value!)
      this.importReplayByDb.set(db, entries)
    }
    return servers
  }

  /**
   * Create a new MCP server
   */
  create(dto: CreateMcpServerDto): McpServer {
    this.validateName(dto.name)

    const { sortOrder, isActive, ...rest } = sanitizeClientServerDto(dto)

    const [row] = this.db
      .insert(mcpServerTable)
      .values({
        ...rest,
        sortOrder: sortOrder ?? 0,
        isActive: isActive ?? false
      })
      .returning()
      .all()

    logger.info('Created MCP server', { id: row.id, name: row.name })

    return row.installSource === 'plugin' ? this.getById(row.id) : rowToMcpServer(row)
  }

  installPreset({ name, activate }: InstallMcpServerPresetDto): McpServer {
    const preset = PRESET_MCP_SERVERS.find((item) => item.name === name)
    if (!preset) throw DataApiErrorFactory.notFound('McpServerPreset', name)
    if (activate && !FEATURED_MCP_PRESETS.includes(preset)) {
      throw DataApiErrorFactory.invalidOperation('Install MCP server preset', 'The preset requires manual setup')
    }

    const row = application.get('DbService').withWriteTx((tx) => {
      const existing = tx
        .select()
        .from(mcpServerTable)
        .where(and(eq(mcpServerTable.name, preset.name), eq(mcpServerTable.installSource, 'builtin')))
        .orderBy(asc(mcpServerTable.createdAt), asc(mcpServerTable.id))
        .get()
      if (existing) {
        if (!activate || existing.isActive) return existing
        return tx
          .update(mcpServerTable)
          .set({ isActive: true })
          .where(eq(mcpServerTable.id, existing.id))
          .returning()
          .all()[0]
      }

      return tx
        .insert(mcpServerTable)
        .values({ ...preset, isActive: activate || preset.isActive })
        .returning()
        .all()[0]
    })
    return rowToMcpServer(row)
  }

  createMany(dtos: CreateMcpServerDto[]): McpServer[] {
    const created = application.get('DbService').withWriteTx((tx) => {
      // Names are display labels, as in create() and update(): duplicates are accepted.
      for (const dto of dtos) this.validateName(dto.name)

      return dtos.map((dto) => {
        const { sortOrder, isActive, ...rest } = sanitizeClientServerDto(dto)
        const [row] = tx
          .insert(mcpServerTable)
          .values({
            ...rest,
            sortOrder: sortOrder ?? 0,
            isActive: isActive ?? false
          })
          .returning()
          .all()
        return row.installSource === 'plugin' ? this.readById(tx, row.id) : rowToMcpServer(row)
      })
    })

    logger.info('Created MCP servers', { count: created.length })
    return created
  }

  updateToolAccess(id: string, change: Extract<ComponentChange, { kind: 'tool' }>) {
    const result = application.get('DbService').withWriteTx((tx) => {
      const server = this.readById(tx, id)
      if (server.name !== change.server) throw DataApiErrorFactory.invalidOperation('MCP access', 'Server name changed')
      const field = change.field === 'enabled' ? 'disabledTools' : 'disabledAutoApproveTools'
      const rules = new Set(server[field])
      if (change.value !== false && rules.has(buildMcpWireWildcard(server.name)))
        throw DataApiErrorFactory.invalidOperation('MCP access', 'Server wildcard applies to all tools')
      rules.delete(buildMcpToolWireId({ serverId: id, serverName: server.name, toolName: change.name }))
      rules.delete(buildMcpWireToolId(server.name, change.name))
      if (change.value === false) rules.add(change.name)
      else rules.delete(change.name)
      tx.update(mcpServerTable)
        .set({ [field]: [...rules] })
        .where(eq(mcpServerTable.id, id))
        .run()
      return this.readById(tx, id)
    })
    this.notifyAvailabilityChanged([id], 'updated')
    return result
  }

  /**
   * Update an existing MCP server
   */
  update(id: string, dto: UpdateMcpServerDto): McpServer {
    const result = application.get('DbService').withWriteTx((tx) => {
      const [existingRow] = tx.select().from(mcpServerTable).where(eq(mcpServerTable.id, id)).limit(1).all()
      if (!existingRow) {
        throw DataApiErrorFactory.notFound('McpServer', id)
      }

      const existing = rowToMcpServer(existingRow)
      this.validateName(dto.name ?? existing.name)

      const safeDto = sanitizeClientServerDto(dto)
      const updates = Object.fromEntries(Object.entries(safeDto).filter(([, v]) => v !== undefined)) as Partial<
        typeof mcpServerTable.$inferInsert
      >
      tx.update(mcpServerTable).set(updates).where(eq(mcpServerTable.id, id)).run()
      return this.readById(tx, id)
    })

    this.notifyAvailabilityChanged([id], 'updated')
    logger.info('Updated MCP server', { id, changes: Object.keys(dto) })

    return result
  }

  /** Internal-only transaction helpers for plugin-projected MCP rows (`sourcePluginId` stays off client DTOs). */
  createPluginProjectedTx(tx: DbOrTx, input: PluginProjectedMcpServerInput): McpServer {
    this.validateName(input.name)
    const [row] = tx
      .insert(mcpServerTable)
      .values({
        name: input.name,
        type: input.type,
        isActive: input.isActive,
        description: input.description ?? null,
        logoUrl: input.logoUrl ?? null,
        provider: input.provider ?? null,
        providerUrl: input.providerUrl ?? null,
        tags: input.tags ? [...input.tags] : null,
        command: input.command ?? null,
        args: input.args ? [...input.args] : null,
        env: input.env ? { ...input.env } : null,
        cwd: input.cwd ?? null,
        baseUrl: input.baseUrl ?? null,
        headers: input.headers ? { ...input.headers } : null,
        reference: input.reference ?? null,
        installSource: 'plugin',
        sourcePluginId: input.sourcePluginId,
        sortOrder: 0
      })
      .returning()
      .all()
    return this.readById(tx, row.id)
  }

  /** Replace all package-managed fields explicitly (setting omitted ones to NULL) while keeping user settings. */
  updatePluginProjectedTx(tx: DbOrTx, id: string, input: PluginProjectedMcpServerInput): McpServer {
    this.validateName(input.name)
    const [row] = tx
      .update(mcpServerTable)
      .set({
        name: input.name,
        type: input.type,
        description: input.description ?? null,
        logoUrl: input.logoUrl ?? null,
        provider: input.provider ?? null,
        providerUrl: input.providerUrl ?? null,
        tags: input.tags ? [...input.tags] : null,
        command: input.command ?? null,
        args: input.args ? [...input.args] : null,
        env: input.env ? { ...input.env } : null,
        cwd: input.cwd ?? null,
        baseUrl: input.baseUrl ?? null,
        headers: input.headers ? { ...input.headers } : null,
        reference: input.reference ?? null,
        installSource: 'plugin',
        sourcePluginId: input.sourcePluginId,
        updatedAt: Date.now()
      })
      .where(eq(mcpServerTable.id, id))
      .returning()
      .all()
    if (!row) {
      throw DataApiErrorFactory.notFound('McpServer', id)
    }
    return this.readById(tx, id)
  }

  deleteTx(tx: DbOrTx, id: string): string[] {
    const affectedAgentIds = agentService.removeMcpFromAllAgentsTx(tx, id)
    pluginComponentService.deleteByTargetTx(tx, 'mcp', id)
    tx.delete(mcpServerTable).where(eq(mcpServerTable.id, id)).run()
    return affectedAgentIds
  }

  notifyAvailabilityChanged(ids: readonly string[], kind: 'updated' | 'projected'): void {
    if (!ids.length) return
    notifyDataApiDataChange([
      { endpoint: '/mcp-servers', kind: 'membership', entityIds: ids },
      { endpoint: '/mcp-servers', kind: 'projection', entityIds: ids },
      { endpoint: '/mcp-servers/:id', entityIds: ids }
    ])
    for (const serverId of ids) this._onChanged.fire({ serverId, kind })
  }

  notifyDeleted(id: string, affectedAgentIds: readonly string[]): void {
    const entries = this.importReplayByDb.get(this.db)
    if (entries) {
      for (const [key, replay] of entries) {
        if (replay.servers.some((server) => server.id === id)) removeImportReplay(entries, key)
      }
    }

    // Delete already committed; agent refresh is best-effort and must not reject after row removal.
    try {
      agentService.emitAgentUpdatedForIds([...affectedAgentIds], 'mcps')
    } catch (error) {
      logger.error('MCP server deleted but agent refresh failed; affected agents may retain stale tool policy', {
        mcpServerId: id,
        affectedAgentIds: [...affectedAgentIds],
        error
      })
    }

    this._onChanged.fire({ serverId: id, kind: 'deleted' })
    logger.info('Deleted MCP server', { id })
  }

  /**
   * Find an MCP server by ID or name. Returns undefined if not found, or if the
   * name is shared by several servers (names are display labels, not unique).
   */
  findByIdOrName(idOrName: string): McpServer | undefined {
    const [row] = this.selectWithComponent(this.db).where(eq(mcpServerTable.id, idOrName)).limit(1).all()

    if (row) return rowToMcpServer(row.server, row.component)

    const byName = this.selectWithComponent(this.db).where(eq(mcpServerTable.name, idOrName)).limit(2).all()

    return byName.length === 1 ? rowToMcpServer(byName[0].server, byName[0].component) : undefined
  }

  /**
   * Delete an MCP server and cascade-remove its associations from all agents.
   * Junction table rows are explicitly removed first so we can identify affected
   * agents for event emission; FK ON DELETE CASCADE is a safety net.
   */
  delete(id: string): void {
    this.getById(id)

    let affectedAgentIds: string[] = []
    application.get('DbService').withWriteTx((tx) => {
      affectedAgentIds = this.deleteTx(tx, id)
    })

    this.notifyDeleted(id, affectedAgentIds)
  }

  /**
   * Reorder MCP servers by updating sortOrder based on ordered IDs
   */
  reorder(orderedIds: string[]): void {
    this.db.transaction((tx) => {
      for (let i = 0; i < orderedIds.length; i++) {
        tx.update(mcpServerTable).set({ sortOrder: i }).where(eq(mcpServerTable.id, orderedIds[i])).run()
      }
    })

    logger.info('Reordered MCP servers', { count: orderedIds.length })
  }

  private validateName(name: string): void {
    if (!name?.trim()) {
      throw DataApiErrorFactory.validation({ name: ['Name is required'] })
    }
  }
}

export const mcpServerService = new McpServerService()
