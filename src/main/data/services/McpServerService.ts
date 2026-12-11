/**
 * MCP Server Service - handles MCP server CRUD operations
 *
 * Provides business logic for:
 * - MCP server CRUD operations
 * - Listing with optional filters (isActive, type)
 */

import { and, asc, eq, type SQL, sql } from 'drizzle-orm'
import { isEqual } from 'es-toolkit/compat'

import { application } from '@application'
import { mcpServerTable } from '@data/db/schemas/mcpServer'
import type { DbOrTx } from '@data/db/types'
import { agentService } from '@data/services/AgentService'
import { loggerService } from '@logger'
import { Emitter } from '@main/core/lifecycle'
import { defaultAppHeaders, mergeHeaders } from '@main/utils/http'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type {
  CreateMcpServerDto,
  InstallMcpServerPresetDto,
  ListMcpServersQuery,
  UpdateMcpServerDto
} from '@shared/data/api/schemas/mcpServers'
import { FEATURED_MCP_PRESETS, PRESET_MCP_SERVERS } from '@shared/data/presets/mcpServers'
import type { McpServer } from '@shared/data/types/mcpServer'

import { nullsToUndefined, timestampToISO } from './utils/rowMappers'

const logger = loggerService.withContext('DataApi:McpServerService')

/**
 * Convert database row to McpServer entity
 */
function rowToMcpServer(row: typeof mcpServerTable.$inferSelect): McpServer {
  const clean = nullsToUndefined(row)
  return {
    ...clean,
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
  readonly command?: string
  readonly args?: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  readonly cwd?: string
  readonly baseUrl?: string
  readonly headers?: Readonly<Record<string, string>>
  readonly reference: string
  readonly sourcePluginId: string
}

function sanitizeClientServerDto<T extends Record<string, unknown>>(dto: T): Omit<T, 'sourcePluginId'> {
  if (!('sourcePluginId' in dto)) return dto
  const copy = { ...dto }
  delete copy.sourcePluginId
  return copy
}

export class McpServerService {
  private readonly _onChanged = new Emitter<string>()
  readonly onChanged = this._onChanged.event

  private get db() {
    return application.get('DbService').getDb()
  }

  /**
   * Get an MCP server by ID
   */
  getById(id: string): McpServer {
    const [row] = this.db.select().from(mcpServerTable).where(eq(mcpServerTable.id, id)).limit(1).all()

    if (!row) {
      throw DataApiErrorFactory.notFound('McpServer', id)
    }

    return rowToMcpServer(row)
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
      conditions.push(eq(mcpServerTable.isActive, query.isActive))
    }
    if (query.type !== undefined) {
      conditions.push(eq(mcpServerTable.type, query.type))
    }

    const whereClause = conditions.length > 0 ? and(...conditions) : undefined

    const rows = this.db.select().from(mcpServerTable).where(whereClause).orderBy(asc(mcpServerTable.sortOrder)).all()
    const [{ count }] = this.db
      .select({ count: sql<number>`count(*)` })
      .from(mcpServerTable)
      .where(whereClause)
      .all()

    return {
      items: rows.map(rowToMcpServer),
      total: count,
      page: 1
    }
  }

  listBySourcePluginId(sourcePluginId: string): McpServer[] {
    const rows = this.db
      .select()
      .from(mcpServerTable)
      .where(eq(mcpServerTable.sourcePluginId, sourcePluginId))
      .orderBy(asc(mcpServerTable.sortOrder), asc(mcpServerTable.createdAt))
      .all()
    return rows.map(rowToMcpServer)
  }

  findByConfig(
    config: Pick<
      CreateMcpServerDto,
      'name' | 'type' | 'command' | 'args' | 'env' | 'baseUrl' | 'headers' | 'registryUrl' | 'dxtPath'
    >
  ): McpServer | undefined {
    const type = config.type ?? (config.baseUrl ? 'sse' : 'stdio')
    const pathValue = (env: Record<string, string> | undefined) =>
      Object.entries(env ?? {})
        .filter(([key]) => key.toLowerCase() === 'path')
        .at(-1)?.[1]
    return this.db
      .select()
      .from(mcpServerTable)
      .where(eq(mcpServerTable.name, config.name))
      .orderBy(asc(mcpServerTable.createdAt), asc(mcpServerTable.id))
      .all()
      .map(rowToMcpServer)
      .find((server) => {
        if (server.installSource === 'builtin' || server.type === 'inMemory') return false
        if (
          (server.type ?? (server.baseUrl ? 'sse' : 'stdio')) !== type ||
          (server.baseUrl ?? '') !== (config.baseUrl ?? '')
        )
          return false
        if (type !== 'stdio')
          return isEqual(
            mergeHeaders(defaultAppHeaders(), server.headers),
            mergeHeaders(defaultAppHeaders(), config.headers)
          )
        return (
          (server.command ?? '').trim() === (config.command ?? '').trim() &&
          isEqual(server.args ?? [], config.args ?? []) &&
          isEqual(server.env ?? {}, config.env ?? {}) &&
          (process.platform !== 'win32' || pathValue(server.env) === pathValue(config.env)) &&
          (server.registryUrl ?? '') === (config.registryUrl ?? '') &&
          (server.dxtPath ?? '') === (config.dxtPath ?? '')
        )
      })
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

    return rowToMcpServer(row)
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
        return row
      })
    })

    logger.info('Created MCP servers', { count: created.length })
    return created.map(rowToMcpServer)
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
      const [row] = tx.update(mcpServerTable).set(updates).where(eq(mcpServerTable.id, id)).returning().all()
      return rowToMcpServer(row)
    })

    this._onChanged.fire(id)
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
        command: input.command ?? null,
        args: input.args ? [...input.args] : null,
        env: input.env ? { ...input.env } : null,
        cwd: input.cwd ?? null,
        baseUrl: input.baseUrl ?? null,
        headers: input.headers ? { ...input.headers } : null,
        reference: input.reference,
        installSource: 'plugin',
        sourcePluginId: input.sourcePluginId,
        sortOrder: 0
      })
      .returning()
      .all()
    return rowToMcpServer(row)
  }

  /** Replace all package-managed fields explicitly (setting omitted ones to NULL) while keeping user settings. */
  updatePluginProjectedTx(tx: DbOrTx, id: string, input: PluginProjectedMcpServerInput): McpServer {
    this.validateName(input.name)
    const [row] = tx
      .update(mcpServerTable)
      .set({
        name: input.name,
        type: input.type,
        isActive: input.isActive,
        command: input.command ?? null,
        args: input.args ? [...input.args] : null,
        env: input.env ? { ...input.env } : null,
        cwd: input.cwd ?? null,
        baseUrl: input.baseUrl ?? null,
        headers: input.headers ? { ...input.headers } : null,
        reference: input.reference,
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
    return rowToMcpServer(row)
  }

  restorePluginProjectedTx(tx: DbOrTx, id: string, snapshot: McpServer): McpServer {
    const [row] = tx
      .update(mcpServerTable)
      .set({
        name: snapshot.name,
        type: snapshot.type ?? null,
        isActive: snapshot.isActive,
        command: snapshot.command ?? null,
        args: snapshot.args ? [...snapshot.args] : null,
        env: snapshot.env ? { ...snapshot.env } : null,
        cwd: snapshot.cwd ?? null,
        baseUrl: snapshot.baseUrl ?? null,
        headers: snapshot.headers ? { ...snapshot.headers } : null,
        reference: snapshot.reference ?? null,
        installSource: snapshot.installSource ?? null,
        sourcePluginId: snapshot.sourcePluginId ?? null,
        updatedAt: Date.now()
      })
      .where(eq(mcpServerTable.id, id))
      .returning()
      .all()
    if (!row) {
      throw DataApiErrorFactory.notFound('McpServer', id)
    }
    return rowToMcpServer(row)
  }

  deleteTx(tx: DbOrTx, id: string): void {
    agentService.removeMcpFromAllAgentsTx(tx, id)
    tx.delete(mcpServerTable).where(eq(mcpServerTable.id, id)).run()
  }

  notifyChanged(id: string): void {
    this._onChanged.fire(id)
  }

  /**
   * Find an MCP server by ID or name. Returns undefined if not found, or if the
   * name is shared by several servers (names are display labels, not unique).
   */
  findByIdOrName(idOrName: string): McpServer | undefined {
    const [row] = this.db.select().from(mcpServerTable).where(eq(mcpServerTable.id, idOrName)).limit(1).all()

    if (row) return rowToMcpServer(row)

    const byName = this.db.select().from(mcpServerTable).where(eq(mcpServerTable.name, idOrName)).limit(2).all()

    return byName.length === 1 ? rowToMcpServer(byName[0]) : undefined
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
      affectedAgentIds = agentService.removeMcpFromAllAgentsTx(tx, id)
      tx.delete(mcpServerTable).where(eq(mcpServerTable.id, id)).run()
    })

    // The delete has already committed. `emitAgentUpdatedForIds` runs a
    // best-effort post-commit refresh (fresh reads) whose failure must NOT
    // reject delete() — the server row is already gone. Log the un-refreshed
    // agents so warm sessions can be reconciled, then swallow.
    try {
      agentService.emitAgentUpdatedForIds(affectedAgentIds, 'mcps')
    } catch (error) {
      logger.error('MCP server deleted but agent refresh failed; affected agents may retain stale tool policy', {
        mcpServerId: id,
        affectedAgentIds,
        error
      })
    }

    this._onChanged.fire(id)
    logger.info('Deleted MCP server', { id })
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
