/**
 * Knowledge Base Service (DataApi v2).
 *
 * Handles CRUD operations for knowledge bases stored in SQLite.
 */

import { and, asc, count as sqlCount, desc, eq, gte, inArray, isNull, ne, notInArray, type SQL, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/sqlite-core'
import * as z from 'zod'

import { application } from '@application'
import { knowledgeBaseTable, knowledgeItemTable } from '@data/db/schemas/knowledge'
import type { DbOrTx, DbType } from '@data/db/types'
import { agentService } from '@data/services/AgentService'
import { loggerService } from '@logger'
import { DataApiErrorFactory, toDataApiError } from '@shared/data/api/errors'
import type {
  KnowledgeBaseListItem,
  KnowledgeBaseListResponse,
  ListKnowledgeBasesQuery,
  ReorderKnowledgeBaseDto,
  UpdateKnowledgeBaseDto
} from '@shared/data/api/schemas/knowledges'
import type { EntitySearchItem } from '@shared/data/api/schemas/search'
import type { CursorPaginationResponse, OffsetPaginationResponse } from '@shared/data/api/types'
import {
  type CreateKnowledgeBaseDto,
  DEFAULT_KNOWLEDGE_BASE_CHUNK_OVERLAP,
  DEFAULT_KNOWLEDGE_BASE_CHUNK_SIZE,
  DEFAULT_KNOWLEDGE_BASE_STATUS,
  DEFAULT_KNOWLEDGE_CHUNK_SEPARATOR,
  DEFAULT_KNOWLEDGE_CHUNK_STRATEGY,
  type KnowledgeBase,
  KnowledgeBaseIdSchema,
  KnowledgeBaseSchema,
  KnowledgeBaseWriteSchema
} from '@shared/data/types/knowledge'

import { registerDataService } from './dataServiceRegistry'
import { groupService } from './GroupService'
import { pluginStorageService } from './PluginStorageService'
import { asNumericKey, asStringKey, decodeListCursor, encodeCursor, keysetOrdering } from './utils/keysetCursor'
import { applyMoves, insertWithOrderKey } from './utils/orderKey'
import { nullsToUndefined, timestampToISO } from './utils/rowMappers'

const logger = loggerService.withContext('DataApi:KnowledgeBaseService')
const SQLITE_INARRAY_CHUNK = 500

type KnowledgeBaseRow = typeof knowledgeBaseTable.$inferSelect
type KnowledgeBaseEntitySearchItem = Extract<EntitySearchItem, { type: 'knowledge-base' }>
type KnowledgeBaseListSortBy = NonNullable<ListKnowledgeBasesQuery['sortBy']>
type KnowledgeBaseOffsetListQuery = Omit<ListKnowledgeBasesQuery, 'cursor'> & { page: number }
type KnowledgeBaseDiscoveryQuery = {
  limit: number
  cursor?: string
  query?: string
  groupId?: string
  restrictedIds?: readonly [string, ...string[]]
}
type KnowledgeBaseDiscoveryPage = CursorPaginationResponse<KnowledgeBase> & { total: number }
type KnowledgeBaseListFilters = {
  groupId?: string
  ids?: readonly string[]
  includeItemSourcesInSearch?: boolean
}

const sourceItemTable = alias(knowledgeItemTable, 'source_item')
const KnowledgeBaseProjectionSchema = z.object(KnowledgeBaseSchema.shape)

function validateKnowledgeBaseGroupTx(tx: Pick<DbType, 'select'>, groupId: string | null | undefined): void {
  if (groupId == null) return

  const group = groupService.findByIdTx(tx, groupId)
  if (!group) {
    throw DataApiErrorFactory.validation({
      groupId: [`Knowledge base group not found: ${groupId}`]
    })
  }
  if (group.entityType !== 'knowledge') {
    throw DataApiErrorFactory.validation({
      groupId: [`Knowledge base group must have entityType 'knowledge': ${groupId}`]
    })
  }
}

function rowToKnowledgeBase(row: KnowledgeBaseRow): KnowledgeBase {
  const clean = nullsToUndefined(row)
  return KnowledgeBaseSchema.parse({
    ...clean,
    groupId: row.groupId,
    dimensions: row.dimensions,
    embeddingModelId: row.embeddingModelId,
    error: row.error,
    rerankModelId: row.rerankModelId,
    fileProcessorId: row.fileProcessorId,
    createdAt: timestampToISO(row.createdAt),
    updatedAt: timestampToISO(row.updatedAt)
  })
}

function buildSearchPredicate(search: string | undefined, includeItemSources = false): SQL | undefined {
  const trimmed = search?.trim()
  if (!trimmed) return undefined

  const pattern = `%${trimmed.replace(/[\\%_]/g, '\\$&')}%`
  const nameMatch = sql`${knowledgeBaseTable.name} LIKE ${pattern} ESCAPE '\\'`
  if (!includeItemSources) return nameMatch

  const itemSourceMatch = sql`EXISTS (
    SELECT 1
    FROM ${knowledgeItemTable} AS ${sql.identifier('source_item')}
    WHERE ${sourceItemTable.baseId} = ${knowledgeBaseTable.id}
      AND ${sourceItemTable.groupId} IS NULL
      AND ${sourceItemTable.status} = 'completed'
      AND (
        json_extract(${sourceItemTable.data}, '$.source') LIKE ${pattern} ESCAPE '\\'
        OR json_extract(${sourceItemTable.data}, '$.url') LIKE ${pattern} ESCAPE '\\'
        OR json_extract(${sourceItemTable.data}, '$.relativePath') LIKE ${pattern} ESCAPE '\\'
        OR json_extract(${sourceItemTable.data}, '$.file.origin_name') LIKE ${pattern} ESCAPE '\\'
        OR json_extract(${sourceItemTable.data}, '$.file.name') LIKE ${pattern} ESCAPE '\\'
        OR json_extract(${sourceItemTable.data}, '$.content') LIKE ${pattern} ESCAPE '\\'
      )
  )`

  return sql`(${nameMatch} OR (${knowledgeBaseTable.status} = 'completed' AND ${itemSourceMatch}))`
}

function buildListFilterConditions(
  query: Pick<ListKnowledgeBasesQuery, 'ids' | 'search' | 'updatedAtFrom'>,
  filters: KnowledgeBaseListFilters = {}
): SQL[] {
  const conditions: SQL[] = []
  const search = buildSearchPredicate(query.search, filters.includeItemSourcesInSearch)
  if (search) conditions.push(search)
  if (query.updatedAtFrom !== undefined) {
    conditions.push(gte(knowledgeBaseTable.updatedAt, Date.parse(query.updatedAtFrom)))
  }
  if (query.ids !== undefined) {
    conditions.push(inArray(knowledgeBaseTable.id, query.ids))
  }
  if (filters.groupId !== undefined) {
    conditions.push(eq(knowledgeBaseTable.groupId, filters.groupId))
  }
  if (filters.ids !== undefined) {
    conditions.push(filters.ids.length > 0 ? inArray(knowledgeBaseTable.id, [...filters.ids]) : sql`0`)
  }
  return conditions
}

function getListSortColumn(sortBy: KnowledgeBaseListSortBy) {
  return {
    createdAt: knowledgeBaseTable.createdAt,
    updatedAt: knowledgeBaseTable.updatedAt,
    name: knowledgeBaseTable.name,
    orderKey: knowledgeBaseTable.orderKey
  }[sortBy]
}

function getListSortValue(row: KnowledgeBaseRow, sortBy: KnowledgeBaseListSortBy): string | number {
  return row[sortBy]
}

function rowToKnowledgeBaseListItem(row: { base: KnowledgeBaseRow; itemCount: number }): KnowledgeBaseListItem {
  return {
    ...rowToKnowledgeBase(row.base),
    itemCount: row.itemCount
  }
}

function knowledgeBaseListItemToBase(item: KnowledgeBaseListItem): KnowledgeBase {
  return KnowledgeBaseSchema.parse(KnowledgeBaseProjectionSchema.parse(item))
}

export class KnowledgeBaseService {
  private readonly embeddingModelsBeingRemoved = new Set<string>()

  private get db() {
    return application.get('DbService').getDb()
  }

  /** Prevents a reference from being added while an owner asynchronously removes a model's weights. */
  acquireEmbeddingModelRemovalGuard(modelId: string): (() => void) | undefined {
    if (this.embeddingModelsBeingRemoved.has(modelId)) {
      return undefined
    }

    this.embeddingModelsBeingRemoved.add(modelId)
    try {
      const [inUse] = this.db
        .select({ id: knowledgeBaseTable.id })
        .from(knowledgeBaseTable)
        .where(eq(knowledgeBaseTable.embeddingModelId, modelId))
        .limit(1)
        .all()
      if (inUse) {
        this.embeddingModelsBeingRemoved.delete(modelId)
        return undefined
      }
    } catch (error) {
      this.embeddingModelsBeingRemoved.delete(modelId)
      throw error
    }

    let released = false
    return () => {
      if (released) return
      released = true
      this.embeddingModelsBeingRemoved.delete(modelId)
    }
  }

  private assertEmbeddingModelIsNotBeingRemoved(modelId: string | null): void {
    if (modelId !== null && this.embeddingModelsBeingRemoved.has(modelId)) {
      throw DataApiErrorFactory.resourceLocked('EmbeddingModel', modelId, 'model weight removal')
    }
  }

  search(query: { q: string; limit: number; updatedAtFrom?: number }): KnowledgeBaseEntitySearchItem[] {
    const conditions: SQL[] = []
    const search = buildSearchPredicate(query.q)
    if (search) conditions.push(search)
    if (query.updatedAtFrom !== undefined) {
      conditions.push(gte(knowledgeBaseTable.updatedAt, query.updatedAtFrom))
    }

    const rows = this.db
      .select({
        id: knowledgeBaseTable.id,
        name: knowledgeBaseTable.name,
        orderKey: knowledgeBaseTable.orderKey,
        updatedAt: knowledgeBaseTable.updatedAt
      })
      .from(knowledgeBaseTable)
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(desc(knowledgeBaseTable.updatedAt), asc(knowledgeBaseTable.id))
      .limit(query.limit)
      .all()

    return rows.map((row) => ({
      type: 'knowledge-base',
      id: row.id,
      title: row.name,
      updatedAt: timestampToISO(row.updatedAt),
      target: { knowledgeBaseId: row.id }
    }))
  }

  listAllIds(): Set<string> {
    return new Set(
      this.db
        .select({ id: knowledgeBaseTable.id })
        .from(knowledgeBaseTable)
        .all()
        .map(({ id }) => id)
    )
  }

  private getItemCountsByBaseIds(baseIds: readonly string[]): Map<string, number> {
    const counts = new Map<string, number>()
    if (baseIds.length === 0) return counts
    for (let i = 0; i < baseIds.length; i += SQLITE_INARRAY_CHUNK) {
      const chunk = baseIds.slice(i, i + SQLITE_INARRAY_CHUNK)
      const rows = this.db
        .select({
          baseId: knowledgeItemTable.baseId,
          itemCount: sql<number>`count(*)`
        })
        .from(knowledgeItemTable)
        .where(and(inArray(knowledgeItemTable.baseId, chunk), ne(knowledgeItemTable.status, 'deleting')))
        .groupBy(knowledgeItemTable.baseId)
        .all()
      for (const row of rows) {
        counts.set(row.baseId, row.itemCount)
      }
    }
    return counts
  }

  private validIdentifierConditions(): SQL[] {
    const invalidIds = this.db
      .select({ id: knowledgeBaseTable.id })
      .from(knowledgeBaseTable)
      .all()
      .filter(({ id }) => !KnowledgeBaseIdSchema.safeParse(id).success)
      .map(({ id }) => id)
    if (invalidIds.length === 0) return []
    logger.warn('Excluded knowledge bases with invalid UUID identifiers from list', { count: invalidIds.length })
    return [notInArray(knowledgeBaseTable.id, invalidIds)]
  }

  list(query: KnowledgeBaseOffsetListQuery): OffsetPaginationResponse<KnowledgeBaseListItem> {
    const { page, limit } = query
    const offset = (page - 1) * limit
    const conditions = [...buildListFilterConditions(query), ...this.validIdentifierConditions()]
    const whereClause = conditions.length > 0 ? and(...conditions) : undefined
    const sortBy = query.sortBy ?? 'createdAt'
    const sortOrder = query.sortOrder ?? (sortBy === 'orderKey' ? 'asc' : 'desc')
    const orderFn = sortOrder === 'asc' ? asc : desc
    const sortColumn = getListSortColumn(sortBy)
    const rows = this.db
      .select()
      .from(knowledgeBaseTable)
      .where(whereClause)
      .orderBy(orderFn(sortColumn), orderFn(knowledgeBaseTable.id))
      .limit(limit)
      .offset(offset)
      .all()
    const [{ count }] = this.db
      .select({ count: sql<number>`count(*)` })
      .from(knowledgeBaseTable)
      .where(whereClause)
      .all()
    const itemCounts = this.getItemCountsByBaseIds(rows.map((row) => row.id))

    return {
      items: rows.map((base) => rowToKnowledgeBaseListItem({ base, itemCount: itemCounts.get(base.id) ?? 0 })),
      total: count,
      page
    }
  }

  listCursor(query: ListKnowledgeBasesQuery): KnowledgeBaseListResponse {
    return this.listCursorWithFilters(query)
  }

  listForDiscovery(query: KnowledgeBaseDiscoveryQuery): KnowledgeBaseDiscoveryPage {
    const page = this.listCursorWithFilters(
      {
        limit: query.limit,
        ...(query.cursor ? { cursor: query.cursor } : {}),
        ...(query.query ? { search: query.query } : {})
      },
      {
        ...(query.groupId ? { groupId: query.groupId } : {}),
        ...(query.restrictedIds ? { ids: query.restrictedIds } : {}),
        includeItemSourcesInSearch: true
      }
    )

    return {
      items: page.items.map(knowledgeBaseListItemToBase),
      total: page.total,
      ...(page.nextCursor ? { nextCursor: page.nextCursor } : {})
    }
  }

  private listCursorWithFilters(
    query: ListKnowledgeBasesQuery,
    filters: KnowledgeBaseListFilters = {}
  ): KnowledgeBaseListResponse {
    const { limit } = query
    const filterConditions = [...buildListFilterConditions(query, filters), ...this.validIdentifierConditions()]
    const sortBy = query.sortBy ?? 'createdAt'
    const sortOrder = query.sortOrder ?? (sortBy === 'orderKey' ? 'asc' : 'desc')
    const sortColumn = getListSortColumn(sortBy)
    const ordering = keysetOrdering(sortColumn, knowledgeBaseTable.id, { major: sortOrder, tie: sortOrder })
    const cursor =
      sortBy === 'name' || sortBy === 'orderKey'
        ? decodeListCursor(query.cursor, asStringKey, 'knowledge-base')
        : decodeListCursor(query.cursor, asNumericKey, 'knowledge-base')
    const conditions = [...filterConditions]
    if (cursor) conditions.push(ordering.where(cursor))

    const whereClause = conditions.length > 0 ? and(...conditions) : undefined
    const filterWhereClause = filterConditions.length > 0 ? and(...filterConditions) : undefined
    const rows = this.db
      .select()
      .from(knowledgeBaseTable)
      .where(whereClause)
      .orderBy(...ordering.orderBy)
      .limit(limit + 1)
      .all()
    const [{ count }] = this.db
      .select({ count: sql<number>`count(*)` })
      .from(knowledgeBaseTable)
      .where(filterWhereClause)
      .all()
    const pageRows = rows.slice(0, limit)
    const tail = pageRows.at(-1)
    const itemCounts = this.getItemCountsByBaseIds(pageRows.map((row) => row.id))

    return {
      items: pageRows.map((base) => rowToKnowledgeBaseListItem({ base, itemCount: itemCounts.get(base.id) ?? 0 })),
      total: count,
      nextCursor: rows.length > limit && tail ? encodeCursor(getListSortValue(tail, sortBy), tail.id) : undefined
    }
  }

  getById(id: string): KnowledgeBase {
    return this.getByIdTx(this.db, id)
  }

  private getByIdTx(tx: DbOrTx, id: string): KnowledgeBase {
    const [row] = tx.select().from(knowledgeBaseTable).where(eq(knowledgeBaseTable.id, id)).limit(1).all()

    if (!row) {
      throw DataApiErrorFactory.notFound('KnowledgeBase', id)
    }

    return rowToKnowledgeBase(row)
  }

  create(dto: CreateKnowledgeBaseDto): KnowledgeBase {
    // An embedding model is optional. Without one the base is BM25-only: it stores
    // no dimensions and is forced to lexical search regardless of any requested mode.
    const embeddingModelId = dto.embeddingModelId?.trim() || null
    const usesEmbeddings = embeddingModelId !== null
    const createConfig = {
      chunkSize: dto.chunkSize ?? DEFAULT_KNOWLEDGE_BASE_CHUNK_SIZE,
      chunkOverlap: dto.chunkOverlap ?? DEFAULT_KNOWLEDGE_BASE_CHUNK_OVERLAP,
      chunkStrategy: dto.chunkStrategy ?? DEFAULT_KNOWLEDGE_CHUNK_STRATEGY,
      chunkSeparator: dto.chunkSeparator ?? DEFAULT_KNOWLEDGE_CHUNK_SEPARATOR
    }
    const createValues: Omit<typeof knowledgeBaseTable.$inferInsert, 'id' | 'orderKey' | 'createdAt' | 'updatedAt'> = {
      name: dto.name.trim(),
      groupId: dto.groupId ?? null,
      dimensions: usesEmbeddings ? (dto.dimensions ?? null) : null,
      embeddingModelId,
      status: DEFAULT_KNOWLEDGE_BASE_STATUS,
      error: null,
      rerankModelId: dto.rerankModelId ?? null,
      fileProcessorId: dto.fileProcessorId ?? null,
      chunkSize: createConfig.chunkSize,
      chunkOverlap: createConfig.chunkOverlap,
      chunkStrategy: createConfig.chunkStrategy,
      chunkSeparator: createConfig.chunkSeparator,
      threshold: dto.threshold ?? null,
      documentCount: dto.documentCount ?? null
    }

    // threshold/documentCount are nullable in the insert values but optional in the
    // write schema, so nulls become undefined for validation.
    const createCandidate = {
      ...createValues,
      threshold: createValues.threshold ?? undefined,
      documentCount: createValues.documentCount ?? undefined
    }
    const createValidation = KnowledgeBaseWriteSchema.safeParse(createCandidate)
    if (!createValidation.success) {
      throw toDataApiError(createValidation.error, 'create knowledge base')
    }

    this.assertEmbeddingModelIsNotBeingRemoved(embeddingModelId)

    const row = application.get('DbService').withWriteTx((tx) => {
      validateKnowledgeBaseGroupTx(tx, dto.groupId)
      return insertWithOrderKey(tx, knowledgeBaseTable, createValues, {
        pkColumn: knowledgeBaseTable.id,
        position: 'first',
        scope: dto.groupId ? eq(knowledgeBaseTable.groupId, dto.groupId) : isNull(knowledgeBaseTable.groupId)
      }) as KnowledgeBaseRow
    })

    logger.info('Created knowledge base', { id: row.id, name: row.name })
    return rowToKnowledgeBase(row)
  }

  update(id: string, dto: UpdateKnowledgeBaseDto, options?: { allowEmbeddingModelBackfill?: boolean }): KnowledgeBase {
    return application.get('DbService').withWriteTx((tx) => this.updateTx(tx, id, dto, options))
  }

  /** {@link update} on the caller's transaction, so it can commit together with other writes. */
  updateTx(
    tx: DbOrTx,
    id: string,
    dto: UpdateKnowledgeBaseDto,
    options?: { allowEmbeddingModelBackfill?: boolean }
  ): KnowledgeBase {
    const existing = this.getByIdTx(tx, id)

    const nextEmbeddingModelId =
      dto.embeddingModelId !== undefined ? dto.embeddingModelId?.trim() || null : existing.embeddingModelId
    const nextDimensions = dto.dimensions !== undefined ? dto.dimensions : existing.dimensions
    const embeddingModelChanged = nextEmbeddingModelId !== existing.embeddingModelId
    const dimensionsChanged = nextDimensions !== existing.dimensions

    // Changing the embedding model or its vector width invalidates any vectors
    // already written for this base's items, so it is only allowed while the base
    // is still empty — a base with items must go through restore-into-a-new-base
    // instead (see the mutable fields comment in UpdateKnowledgeBaseSchema).
    //
    // The one exception is `allowEmbeddingModelBackfill`: a BM25-only base (no model
    // configured yet) has no vectors to invalidate, so its caller (KnowledgeService.
    // enableEmbeddingModel) may set a model in place and backfill embeddings for the
    // existing items instead of routing through restore-into-a-new-base. This flag is
    // internal-only — the public update route never passes it — and it never forgives
    // switching an already-configured model, only the null-to-a-model transition.
    if (embeddingModelChanged || dimensionsChanged) {
      const isFirstTimeEmbeddingSetup = existing.embeddingModelId === null && nextEmbeddingModelId !== null
      const skipItemCountGuard = options?.allowEmbeddingModelBackfill === true && isFirstTimeEmbeddingSetup

      if (!skipItemCountGuard) {
        const [{ count: itemCount }] = tx
          .select({ count: sqlCount(knowledgeItemTable.id) })
          .from(knowledgeItemTable)
          .where(and(eq(knowledgeItemTable.baseId, id), ne(knowledgeItemTable.status, 'deleting')))
          .all()

        if (itemCount > 0) {
          throw DataApiErrorFactory.validation({
            embeddingModelId: ['Cannot change the embedding model of a knowledge base that already has items']
          })
        }
      }
    }

    const nextConfig: {
      chunkSize: number
      chunkOverlap: number
      chunkStrategy: KnowledgeBase['chunkStrategy']
      chunkSeparator: KnowledgeBase['chunkSeparator']
    } = {
      chunkSize: dto.chunkSize !== undefined ? dto.chunkSize : existing.chunkSize,
      chunkOverlap: dto.chunkOverlap !== undefined ? dto.chunkOverlap : existing.chunkOverlap,
      chunkStrategy: dto.chunkStrategy !== undefined ? dto.chunkStrategy : existing.chunkStrategy,
      chunkSeparator: dto.chunkSeparator !== undefined ? dto.chunkSeparator : existing.chunkSeparator
    }

    // Validate the merged next-state (existing row + this PATCH) against the same
    // invariants as the read schema — a failed base's leftover-incompatible pairing
    // isn't governed by these invariants until it goes through restore, so
    // metadata-only updates (rename, move group) must not be blocked by them; that
    // gating lives inside `refineKnowledgeBaseInvariants` itself (only enforced
    // when `status === 'completed'`).
    const { orderKey: _orderKey, id: _id, createdAt: _createdAt, updatedAt: _updatedAt, ...existingConfig } = existing
    void _id // Intentionally unused - excluding id/createdAt/updatedAt from the write candidate
    void _orderKey
    void _createdAt
    void _updatedAt
    const updateCandidate = {
      ...existingConfig,
      embeddingModelId: nextEmbeddingModelId,
      dimensions: nextDimensions,
      chunkSize: nextConfig.chunkSize,
      chunkOverlap: nextConfig.chunkOverlap,
      chunkStrategy: nextConfig.chunkStrategy,
      chunkSeparator: nextConfig.chunkSeparator
    }
    const updateValidation = KnowledgeBaseWriteSchema.safeParse(updateCandidate)
    if (!updateValidation.success) {
      throw toDataApiError(updateValidation.error, 'update knowledge base')
    }

    const updates: Partial<typeof knowledgeBaseTable.$inferInsert> = {}
    if (dto.name !== undefined) {
      const nextName = dto.name.trim()
      if (nextName !== existing.name) updates.name = nextName
    }
    if (dto.groupId !== undefined && dto.groupId !== existing.groupId) {
      updates.groupId = dto.groupId
    }
    if (embeddingModelChanged) {
      updates.embeddingModelId = nextEmbeddingModelId
    }
    if (dimensionsChanged) {
      updates.dimensions = nextDimensions
    }
    if (dto.rerankModelId !== undefined && dto.rerankModelId !== existing.rerankModelId) {
      updates.rerankModelId = dto.rerankModelId
    }
    if (dto.fileProcessorId !== undefined && dto.fileProcessorId !== existing.fileProcessorId) {
      updates.fileProcessorId = dto.fileProcessorId
    }
    if (nextConfig.chunkSize !== existing.chunkSize) {
      updates.chunkSize = nextConfig.chunkSize
    }
    if (nextConfig.chunkOverlap !== existing.chunkOverlap) {
      updates.chunkOverlap = nextConfig.chunkOverlap
    }
    if (nextConfig.chunkStrategy !== existing.chunkStrategy) {
      updates.chunkStrategy = nextConfig.chunkStrategy
    }
    if (nextConfig.chunkSeparator !== existing.chunkSeparator) {
      updates.chunkSeparator = nextConfig.chunkSeparator
    }
    if (dto.threshold !== undefined && dto.threshold !== existing.threshold) {
      updates.threshold = dto.threshold
    }
    if (dto.documentCount !== undefined && dto.documentCount !== existing.documentCount) {
      updates.documentCount = dto.documentCount
    }

    if (Object.keys(updates).length === 0) {
      return existing
    }

    if (embeddingModelChanged) {
      this.assertEmbeddingModelIsNotBeingRemoved(nextEmbeddingModelId)
    }

    if (dto.groupId !== undefined) {
      validateKnowledgeBaseGroupTx(tx, dto.groupId)
    }
    let [updated] = tx.update(knowledgeBaseTable).set(updates).where(eq(knowledgeBaseTable.id, id)).returning().all()
    if (updated && dto.groupId !== undefined && dto.groupId !== existing.groupId) {
      applyMoves(tx, knowledgeBaseTable, [{ id, anchor: { position: 'last' } }], {
        pkColumn: knowledgeBaseTable.id,
        scope: dto.groupId === null ? isNull(knowledgeBaseTable.groupId) : eq(knowledgeBaseTable.groupId, dto.groupId)
      })
      updated = tx.select().from(knowledgeBaseTable).where(eq(knowledgeBaseTable.id, id)).get()!
    }
    if (!updated) {
      throw DataApiErrorFactory.notFound('KnowledgeBase', id)
    }

    logger.info('Updated knowledge base', { id, changes: Object.keys(dto) })
    return rowToKnowledgeBase(updated)
  }

  ungroupTx(tx: DbOrTx, groupId: string): void {
    const rows = tx
      .select({ id: knowledgeBaseTable.id })
      .from(knowledgeBaseTable)
      .where(eq(knowledgeBaseTable.groupId, groupId))
      .orderBy(asc(knowledgeBaseTable.orderKey), asc(knowledgeBaseTable.id))
      .all()
    for (const { id } of rows) {
      tx.update(knowledgeBaseTable).set({ groupId: null }).where(eq(knowledgeBaseTable.id, id)).run()
      applyMoves(tx, knowledgeBaseTable, [{ id, anchor: { position: 'last' } }], {
        pkColumn: knowledgeBaseTable.id,
        scope: isNull(knowledgeBaseTable.groupId)
      })
    }
  }

  reorder(id: string, { anchor, groupId }: ReorderKnowledgeBaseDto): void {
    application.get('DbService').withWriteTx((tx) => {
      const existing = tx.select().from(knowledgeBaseTable).where(eq(knowledgeBaseTable.id, id)).get()
      if (!existing) throw DataApiErrorFactory.notFound('KnowledgeBase', id)
      const targetGroupId = groupId === undefined ? existing.groupId : groupId
      validateKnowledgeBaseGroupTx(tx, targetGroupId)
      if (targetGroupId !== existing.groupId) {
        tx.update(knowledgeBaseTable).set({ groupId: targetGroupId }).where(eq(knowledgeBaseTable.id, id)).run()
      }
      applyMoves(tx, knowledgeBaseTable, [{ id, anchor }], {
        pkColumn: knowledgeBaseTable.id,
        scope:
          targetGroupId === null ? isNull(knowledgeBaseTable.groupId) : eq(knowledgeBaseTable.groupId, targetGroupId)
      })
    })
  }

  delete(id: string): void {
    // Verify knowledge base exists
    this.getById(id)

    let affectedAgentIds: string[] = []
    application.get('DbService').withWriteTx((tx) => {
      affectedAgentIds = agentService.removeKnowledgeBaseFromAllAgentsTx(tx, id)
      pluginStorageService.purgeForEntityTx(tx, 'knowledge', id)
      tx.delete(knowledgeBaseTable).where(eq(knowledgeBaseTable.id, id)).run()
    })

    try {
      agentService.emitAgentUpdatedForIds(affectedAgentIds, 'knowledgeBaseIds')
    } catch (error) {
      logger.error('Knowledge base deleted but agent refresh failed; affected agents may retain stale tool scope', {
        knowledgeBaseId: id,
        affectedAgentIds,
        error
      })
    }

    logger.info('Deleted knowledge base', { id })
  }
}

export const knowledgeBaseService = new KnowledgeBaseService()
registerDataService('KnowledgeBaseService', knowledgeBaseService)
