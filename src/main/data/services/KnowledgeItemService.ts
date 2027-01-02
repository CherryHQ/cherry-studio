/**
 * Knowledge Item Service (DataApi v2).
 *
 * Handles CRUD operations for knowledge items stored in SQLite.
 */

import { and, asc, desc, eq, gt, inArray, isNull, lt, ne, or, type SQL, sql } from 'drizzle-orm'

import { application } from '@application'
import { knowledgeItemTable } from '@data/db/schemas/knowledge'
import { type SqliteErrorHandlers, withSqliteErrors } from '@data/db/sqliteErrors'
import type { DbOrTx, DbType } from '@data/db/types'
import { loggerService } from '@logger'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { KnowledgeItemListResponse, ListKnowledgeItemsQuery } from '@shared/data/api/schemas/knowledges'
import {
  type CreateKnowledgeItemDto,
  type KnowledgeItem,
  type KnowledgeItemData,
  KnowledgeItemSchema,
  type KnowledgeItemStatus,
  KNOWLEDGE_URL_CRAWL_MAX_ITEMS,
  type KnowledgeItemType
} from '@shared/data/types/knowledge'

import { knowledgeBaseService } from './KnowledgeBaseService'
import { keysetOrdering } from './utils/keysetCursor'
import { timestampToISO } from './utils/rowMappers'

const logger = loggerService.withContext('DataApi:KnowledgeItemService')
const CONTAINER_CHILD_FAILURE_ERROR = 'One or more child items failed'
/**
 * Item statuses that mean "indexing is in progress" — the item is being driven
 * by a job and is neither finished (completed/failed) nor being deleted. Used to
 * find items stranded by an interrupted job on boot.
 */
const KNOWLEDGE_ITEM_IN_FLIGHT_STATUSES = [
  'preparing',
  'processing',
  'reading',
  'embedding'
] as const satisfies readonly KnowledgeItemStatus[]

type KnowledgeItemRow = typeof knowledgeItemTable.$inferSelect
type KnowledgeItemRowLike = Omit<KnowledgeItemRow, 'data'> & {
  data: KnowledgeItemData | string | null
}

type FailedKnowledgeItemStatusUpdate = {
  error: string
}

type KnowledgeItemListCursor = {
  directoryRank: number
  createdAt: number
  id: string
}

type SortedKnowledgeItemCursor = {
  sortBy: NonNullable<ListKnowledgeItemsQuery['sortBy']>
  sortOrder: 'asc' | 'desc'
  key: string | number
  blockedIds?: string[]
  id: string
}

function decodeSortedKnowledgeItemCursor(
  raw: string | undefined,
  sortBy: SortedKnowledgeItemCursor['sortBy'],
  sortOrder: SortedKnowledgeItemCursor['sortOrder']
): SortedKnowledgeItemCursor | null {
  if (!raw) return null
  try {
    const value = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as SortedKnowledgeItemCursor
    if (
      value.sortBy !== sortBy ||
      value.sortOrder !== sortOrder ||
      (value.blockedIds !== undefined &&
        (!Array.isArray(value.blockedIds) || !value.blockedIds.every((id) => typeof id === 'string'))) ||
      !value.id ||
      typeof value.id !== 'string' ||
      (sortBy === 'name' ? typeof value.key !== 'string' : typeof value.key !== 'number' || !Number.isFinite(value.key))
    ) {
      throw new Error('Invalid knowledge item sort cursor')
    }
    return value
  } catch {
    logger.warn('Knowledge item sort cursor is unparseable; falling back to the first page', { cursor: raw })
    return null
  }
}

type KnowledgeItemsByBaseOptions = {
  groupId?: string | null
  includeDeleting?: boolean
}

type GetSubtreeItemsOptions = {
  includeRoots?: boolean
  leafOnly?: boolean
}

export type DeletingKnowledgeItemRootGroup = {
  baseId: string
  rootItemIds: string[]
}

function rowToKnowledgeItem(row: KnowledgeItemRowLike): KnowledgeItem {
  const data = typeof row.data === 'string' ? (JSON.parse(row.data) as KnowledgeItemData) : row.data

  return KnowledgeItemSchema.parse({
    id: row.id,
    baseId: row.baseId,
    groupId: row.groupId,
    type: row.type,
    data,
    status: row.status,
    error: row.error,
    createdAt: timestampToISO(row.createdAt),
    updatedAt: timestampToISO(row.updatedAt)
  })
}

function tryRowToKnowledgeItem(row: KnowledgeItemRowLike): KnowledgeItem | null {
  try {
    return rowToKnowledgeItem(row)
  } catch (error) {
    logger.warn('Skipping knowledge item row with unparseable or invalid data', {
      id: row.id,
      baseId: row.baseId,
      type: row.type,
      error: error instanceof Error ? error.message : String(error)
    })
    return null
  }
}

function encodeKnowledgeItemListCursor(cursor: KnowledgeItemListCursor | SortedKnowledgeItemCursor): string {
  return Buffer.from(JSON.stringify(cursor)).toString('base64url')
}

function decodeKnowledgeItemListCursor(raw: string | undefined): KnowledgeItemListCursor | null {
  if (!raw) return null
  try {
    const value = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Partial<KnowledgeItemListCursor>
    if (
      (value.directoryRank !== 0 && value.directoryRank !== 1) ||
      !Number.isFinite(value.createdAt) ||
      typeof value.id !== 'string' ||
      value.id.length === 0
    ) {
      throw new Error('Invalid knowledge item cursor fields')
    }
    return value as KnowledgeItemListCursor
  } catch {
    logger.warn('Knowledge item cursor is unparseable; falling back to the first page', { cursor: raw })
    return null
  }
}

// Bind a whole selection as one parameter to stay within SQLite's variable limit.
function itemIdSubquery(ids: string[]): SQL {
  return sql`SELECT value FROM json_each(${JSON.stringify(ids)})`
}

export class KnowledgeItemService {
  private get db() {
    const dbService = application.get('DbService')
    return dbService.getDb()
  }

  private blockedDirectoryIds(filters: SQL[]) {
    const cache = application.get('CacheService')
    return this.db
      .select({ id: knowledgeItemTable.id })
      .from(knowledgeItemTable)
      .where(and(...filters, eq(knowledgeItemTable.type, 'directory')))
      .all()
      .filter(({ id }) => cache.getShared(`knowledge.item.reindex_blocked.${id}`))
      .map(({ id }) => id)
  }

  private statusSortColumn(blockedIds: string[]) {
    // Match the temporary Error badge without changing the indexed item's stored status.
    const status = blockedIds.length
      ? sql`case when ${knowledgeItemTable.id} in (select value from json_each(${JSON.stringify(blockedIds)})) then 'failed' else ${knowledgeItemTable.status} end`
      : knowledgeItemTable.status
    return sql<number>`case ${status} when 'idle' then 0 when 'preparing' then 1 when 'processing' then 2 when 'reading' then 3 when 'embedding' then 4 when 'completed' then 5 else 6 end`
  }

  list(baseId: string, query: ListKnowledgeItemsQuery): KnowledgeItemListResponse {
    knowledgeBaseService.getById(baseId)
    const { limit, type, groupId, sortBy } = query
    const sortOrder = query.sortOrder ?? (sortBy === 'updatedAt' ? 'desc' : 'asc')

    const filterConditions: SQL[] = [
      eq(knowledgeItemTable.baseId, baseId),
      ne(knowledgeItemTable.status, 'deleting'),
      sql`CASE WHEN json_valid(${knowledgeItemTable.data}) THEN json_type(${knowledgeItemTable.data}) = 'object' ELSE 0 END`
    ]

    if (type !== undefined) {
      filterConditions.push(eq(knowledgeItemTable.type, type))
    }
    if (groupId !== undefined) {
      filterConditions.push(
        groupId === null ? isNull(knowledgeItemTable.groupId) : eq(knowledgeItemTable.groupId, groupId)
      )
    }

    // Keep directory rows in one leading band, then preserve the existing newest-first order
    // within directories and non-directories. The cursor carries all three sort components so
    // pagination cannot surface a later-page directory after an earlier-page file.
    const directoryRank = sql<number>`case when ${knowledgeItemTable.type} = 'directory' then 0 else 1 end`
    const conditions = [...filterConditions]
    const sortedCursor = sortBy ? decodeSortedKnowledgeItemCursor(query.cursor, sortBy, sortOrder) : null
    // Freeze temporary blocks across pages so a cache change cannot move a row across the cursor.
    const blockedIds =
      sortBy === 'status' ? (sortedCursor?.blockedIds ?? this.blockedDirectoryIds(filterConditions)) : undefined
    const sortColumn =
      sortBy === 'name'
        ? sql<string>`knowledge_item_name(${knowledgeItemTable.type}, ${knowledgeItemTable.data})`
        : sortBy === 'type'
          ? sql<number>`case ${knowledgeItemTable.type} when 'directory' then 0 when 'file' then 1 when 'note' then 2 else 3 end`
          : blockedIds
            ? this.statusSortColumn(blockedIds)
            : knowledgeItemTable.updatedAt
    const ordering = keysetOrdering(sortColumn, knowledgeItemTable.id, { major: sortOrder, tie: 'asc' })
    if (sortedCursor) conditions.push(ordering.where(sortedCursor))
    const cursor = sortBy ? null : decodeKnowledgeItemListCursor(query.cursor)
    if (cursor) {
      conditions.push(
        or(
          gt(directoryRank, cursor.directoryRank),
          and(eq(directoryRank, cursor.directoryRank), lt(knowledgeItemTable.createdAt, cursor.createdAt)),
          and(
            eq(directoryRank, cursor.directoryRank),
            eq(knowledgeItemTable.createdAt, cursor.createdAt),
            gt(knowledgeItemTable.id, cursor.id)
          )
        )!
      )
    }

    const rows = this.db
      .select({ item: knowledgeItemTable, sortValue: sortColumn })
      .from(knowledgeItemTable)
      .where(and(...conditions))
      .orderBy(
        ...(sortBy
          ? ordering.orderBy
          : [asc(directoryRank), desc(knowledgeItemTable.createdAt), asc(knowledgeItemTable.id)])
      )
      .limit(limit + 1)
      .all()
    const [{ count }] = this.db
      .select({ count: sql<number>`count(*)` })
      .from(knowledgeItemTable)
      .where(and(...filterConditions))
      .all()

    const pageRows = rows.slice(0, limit)

    return {
      items: pageRows.flatMap((row) => {
        const item = tryRowToKnowledgeItem(row.item)
        return item ? [item] : []
      }),
      total: count,
      nextCursor:
        rows.length > limit
          ? sortBy
            ? encodeKnowledgeItemListCursor({
                sortBy,
                sortOrder,
                blockedIds,
                key: pageRows[pageRows.length - 1].sortValue,
                id: pageRows[pageRows.length - 1].item.id
              })
            : encodeKnowledgeItemListCursor({
                directoryRank: pageRows[pageRows.length - 1].item.type === 'directory' ? 0 : 1,
                createdAt: pageRows[pageRows.length - 1].item.createdAt,
                id: pageRows[pageRows.length - 1].item.id
              })
          : undefined
    }
  }

  getItemsByBaseId(baseId: string, options: KnowledgeItemsByBaseOptions = {}): KnowledgeItem[] {
    knowledgeBaseService.getById(baseId)

    const conditions = [eq(knowledgeItemTable.baseId, baseId)]
    if (!options.includeDeleting) {
      conditions.push(ne(knowledgeItemTable.status, 'deleting'))
    }

    if (options.groupId !== undefined) {
      conditions.push(
        options.groupId === null ? isNull(knowledgeItemTable.groupId) : eq(knowledgeItemTable.groupId, options.groupId)
      )
    }

    const where = and(...conditions)
    const rows = this.db
      .select()
      .from(knowledgeItemTable)
      .where(where)
      .orderBy(knowledgeItemTable.createdAt, knowledgeItemTable.id)
      .all()

    return rows.map((row) => rowToKnowledgeItem(row))
  }

  getRootItemsByBaseId(baseId: string): KnowledgeItem[] {
    return this.getItemsByBaseId(baseId, { groupId: null })
  }

  getOutermostSelectedItemIds(
    baseId: string,
    itemIds: string[],
    options: { preserveUrlChildren?: boolean } = {}
  ): string[] {
    const selectedIds = [...new Set(itemIds)]
    if (selectedIds.length === 0) {
      return []
    }

    const selected = itemIdSubquery(selectedIds)
    const baseIdByItemId = new Map(
      this.db
        .select({ id: knowledgeItemTable.id, baseId: knowledgeItemTable.baseId })
        .from(knowledgeItemTable)
        .where(sql`${knowledgeItemTable.id} IN (${selected})`)
        .all()
        .map((row) => [row.id, row.baseId])
    )
    const missingItemId = selectedIds.find((itemId) => !baseIdByItemId.has(itemId))
    if (missingItemId) {
      throw DataApiErrorFactory.notFound('KnowledgeItem', missingItemId)
    }

    const invalidItemId = selectedIds.find((itemId) => baseIdByItemId.get(itemId) !== baseId)
    if (invalidItemId) {
      throw new Error(`Knowledge item '${invalidItemId}' does not belong to base '${baseId}'`)
    }

    // CROSS JOIN keeps the walk on primary-key lookups; adding a base_id / group_id
    // predicate here lets SQLite without ANALYZE stats switch to a group-index range scan.
    const ancestorRows = this.db.all<{ selectedId: string; ancestorId: string }>(sql`
      WITH RECURSIVE ancestor(selected_id, id) AS (
        SELECT id, group_id
        FROM knowledge_item
        WHERE id IN (${selected})

        UNION

        SELECT ancestor.selected_id, parent.group_id
        FROM ancestor
        CROSS JOIN knowledge_item parent ON parent.id = ancestor.id
      )
      SELECT selected_id AS "selectedId", id AS "ancestorId"
      FROM ancestor
      WHERE id IS NOT NULL
    `)
    const selectedIdSet = new Set(selectedIds)
    const nestedIdSet = new Set(
      ancestorRows
        .filter(
          (row) =>
            selectedIdSet.has(row.ancestorId) &&
            (!options.preserveUrlChildren || this.getById(row.ancestorId).type !== 'url')
        )
        .map((row) => row.selectedId)
    )

    return selectedIds.filter((itemId) => !nestedIdSet.has(itemId))
  }

  getDeletingRootGroups(): DeletingKnowledgeItemRootGroup[] {
    const rows = this.db.all<{ baseId: string; id: string }>(sql`
      SELECT child.base_id AS "baseId", child.id AS id
      FROM knowledge_item child
      LEFT JOIN knowledge_item parent
        ON parent.base_id = child.base_id
       AND parent.id = child.group_id
      WHERE child.status != 'completed'
        AND child.status = 'deleting'
        AND (
          child.group_id IS NULL
          OR parent.id IS NULL
          OR parent.status != 'deleting'
        )
      ORDER BY child.base_id, child.id
    `)

    const rootIdsByBase = new Map<string, string[]>()
    for (const row of rows) {
      const rootItemIds = rootIdsByBase.get(row.baseId) ?? []
      rootItemIds.push(row.id)
      rootIdsByBase.set(row.baseId, rootItemIds)
    }

    return [...rootIdsByBase.entries()].map(([baseId, rootItemIds]) => ({ baseId, rootItemIds }))
  }

  /**
   * Mark every item stranded in an in-flight status as `failed`. Called once on
   * boot: an indexing job abandoned by an app quit / restart leaves its item in
   * `preparing`/`processing`/`reading`/`embedding` with nothing left to drive
   * it, so without this the item would spin forever and could not be reindexed
   * (reindex only accepts completed/failed).
   *
   * A single UPDATE covers leaves and their ancestor containers together: a
   * container with an in-flight descendant is itself in-flight
   * (`reconcileContainers` keeps it `processing` while any child is active), so
   * failing every in-flight row preserves ordinary container status. URL-owner progress
   * is reconciled in the same transaction so interruption cannot strand an active count.
   *
   * @returns the number of items marked failed.
   */
  failInterruptedItems(error: string): number {
    const reason = error.trim()
    if (!reason) {
      throw DataApiErrorFactory.validation({
        error: ['Interrupted-item failure reason must be non-empty']
      })
    }

    const updatedRows = application.get('DbService').withWriteTx((tx) => {
      const rows = tx
        .update(knowledgeItemTable)
        .set({ status: 'failed', error: reason })
        .where(
          and(
            sql`${knowledgeItemTable.status} != 'completed'`,
            inArray(knowledgeItemTable.status, [...KNOWLEDGE_ITEM_IN_FLIGHT_STATUSES])
          )
        )
        .returning({
          id: knowledgeItemTable.id,
          baseId: knowledgeItemTable.baseId,
          groupId: knowledgeItemTable.groupId
        })
        .all()
      for (const row of rows) {
        if (!row.groupId) continue
        const parent = tx
          .select({ type: knowledgeItemTable.type })
          .from(knowledgeItemTable)
          .where(eq(knowledgeItemTable.id, row.groupId))
          .get()
        if (parent?.type === 'url') this.reconcileContainersTx(tx, row.baseId, [row.groupId])
      }
      return rows
    })

    if (updatedRows.length > 0) {
      logger.info('Marked interrupted knowledge items as failed', { count: updatedRows.length })
    }
    return updatedRows.length
  }

  /**
   * Create an item already in its active status (`preparing` for a directory container or a file
   * whose bytes are still to be copied in, `processing` for any other leaf) and reconcile its parent
   * container so an add into an already-completed directory pulls it back into an active status.
   *
   * @param options.awaitingCopy - The item's `raw/` bytes land later (`knowledge.copy-sources`).
   */
  createActive(baseId: string, item: CreateKnowledgeItemDto, options: { awaitingCopy?: boolean } = {}): KnowledgeItem {
    const status: KnowledgeItemStatus = item.type === 'directory' || options.awaitingCopy ? 'preparing' : 'processing'
    const dbService = application.get('DbService')
    const row = dbService.withWriteTx((tx) => {
      this.validateGroupOwnerTx(tx, baseId, item.groupId, item)

      const [insertedRow] = withSqliteErrors(
        () =>
          tx
            .insert(knowledgeItemTable)
            .values({
              baseId,
              groupId: item.groupId ?? null,
              type: item.type,
              data: item.data,
              status,
              error: null
            })
            .returning()
            .all(),
        {
          foreignKey: () =>
            item.groupId
              ? DataApiErrorFactory.validation({
                  groupId: [`Knowledge item group owner not found in base '${baseId}': ${item.groupId}`]
                })
              : DataApiErrorFactory.notFound('KnowledgeBase', baseId),
          check: (constraintName) =>
            DataApiErrorFactory.validation({
              _root: [
                constraintName
                  ? `Knowledge item failed CHECK constraint '${constraintName}'`
                  : 'Knowledge item failed a CHECK constraint'
              ]
            })
        } satisfies SqliteErrorHandlers
      )

      if (!insertedRow) {
        throw DataApiErrorFactory.dataInconsistent('KnowledgeItem', 'Knowledge item create result missing')
      }

      // Roll the new child up into its ancestor containers in the SAME transaction
      // as the INSERT: an add into an already-completed directory must atomically
      // pull it back to an active status. Splitting these into two transactions
      // could leave a committed active child the caller never observed — its
      // rollback would miss the row while still deleting the source file it just
      // copied, stranding a DB record that points at a nonexistent file.
      this.reconcileContainersTx(tx, baseId, [insertedRow.id, insertedRow.groupId])

      return insertedRow
    })

    logger.info('Created active knowledge item', { baseId, id: row.id, type: row.type, status })
    return rowToKnowledgeItem(row)
  }

  private validateGroupOwnerTx(
    db: Pick<DbType, 'select'>,
    baseId: string,
    groupId: string | null | undefined,
    child: CreateKnowledgeItemDto
  ): void {
    if (groupId == null) {
      return
    }

    if (groupId.trim().length === 0) {
      throw DataApiErrorFactory.validation({
        groupId: ['Knowledge item group owner id is required when groupId is provided']
      })
    }

    const [owner] = db
      .select({
        type: knowledgeItemTable.type,
        data: knowledgeItemTable.data,
        status: knowledgeItemTable.status
      })
      .from(knowledgeItemTable)
      .where(and(eq(knowledgeItemTable.baseId, baseId), eq(knowledgeItemTable.id, groupId)))
      .limit(1)
      .all()

    if (!owner) {
      throw DataApiErrorFactory.validation({
        groupId: [`Knowledge item group owner not found in base '${baseId}': ${groupId}`]
      })
    }

    const crawlOwner = owner.type === 'url' && !!owner.data && 'crawl' in owner.data && owner.data.crawl === true
    if (owner.type !== 'directory' && !crawlOwner) {
      throw DataApiErrorFactory.validation({
        groupId: [`Knowledge item group owner must be a directory or opt-in URL: ${groupId}`]
      })
    }

    if (owner.status === 'deleting') {
      throw DataApiErrorFactory.validation({
        groupId: [`Knowledge item group owner is being deleted: ${groupId}`]
      })
    }
    if (crawlOwner) {
      const children = db
        .select({ data: knowledgeItemTable.data })
        .from(knowledgeItemTable)
        .where(and(eq(knowledgeItemTable.baseId, baseId), eq(knowledgeItemTable.groupId, groupId)))
        .all()
      let valid = false
      try {
        if (child.type === 'url' && !child.data?.crawl && owner.data && 'url' in owner.data) {
          const url = new URL(child.data.url)
          const root = new URL(owner.data.url)
          url.hash = root.hash = ''
          valid =
            ['http:', 'https:'].includes(url.protocol) &&
            url.origin === root.origin &&
            !url.username &&
            !url.password &&
            url.href !== root.href &&
            !children.some(({ data }) => {
              if (!data || !('url' in data)) return false
              try {
                const existing = new URL(data.url)
                existing.hash = ''
                return existing.href === url.href
              } catch {
                return false
              }
            })
        }
      } catch {
        /* Invalid URL ownership is rejected below. */
      }
      if (!valid || children.length >= KNOWLEDGE_URL_CRAWL_MAX_ITEMS - 1)
        throw DataApiErrorFactory.validation({
          groupId: ['Crawl children must be unique same-origin URLs within the upload limit']
        })
    }
  }

  prepareUrlCrawl(baseId: string, id: string, urls: string[]): KnowledgeItem[] {
    return application.get('DbService').withWriteTx((tx) => {
      const owner = this.getById(id)
      if (owner.baseId !== baseId || owner.type !== 'url' || !owner.data.crawl || owner.status === 'deleting')
        throw DataApiErrorFactory.invalidOperation('crawl URL', 'Crawl owner is unavailable')
      if (owner.data.crawlExpanded) return []
      const root = new URL(owner.data.url)
      root.hash = ''
      const existingChildren = tx
        .select({ data: knowledgeItemTable.data })
        .from(knowledgeItemTable)
        .where(and(eq(knowledgeItemTable.baseId, baseId), eq(knowledgeItemTable.groupId, id)))
        .all()
      const seen = new Set([root.href])
      for (const { data } of existingChildren) {
        if (data && 'url' in data) {
          try {
            const url = new URL(data.url)
            url.hash = ''
            seen.add(url.href)
          } catch {
            /* Preserve legacy rows without crawling them. */
          }
        }
      }
      const children: KnowledgeItem[] = []
      for (const value of urls) {
        const url = new URL(value)
        url.hash = ''
        if (
          !['http:', 'https:'].includes(url.protocol) ||
          url.origin !== root.origin ||
          url.username ||
          url.password ||
          seen.has(url.href)
        )
          continue
        if (children.length + existingChildren.length >= KNOWLEDGE_URL_CRAWL_MAX_ITEMS - 1) break
        seen.add(url.href)
        children.push(
          this.createActive(baseId, { groupId: id, type: 'url', data: { source: url.href, url: url.href } })
        )
      }
      const latest = this.getById(id)
      tx.update(knowledgeItemTable)
        .set({ data: { ...latest.data, crawlExpanded: true } })
        .where(eq(knowledgeItemTable.id, id))
        .run()
      this.reconcileContainersTx(tx, baseId, [id])
      return children
    })
  }

  getById(id: string): KnowledgeItem {
    const [row] = this.db.select().from(knowledgeItemTable).where(eq(knowledgeItemTable.id, id)).limit(1).all()

    if (!row) {
      throw DataApiErrorFactory.notFound('KnowledgeItem', id)
    }

    return rowToKnowledgeItem(row)
  }

  setSubtreeStatus(baseId: string, rootIds: string[], status: 'deleting', update?: never): string[]
  setSubtreeStatus(
    baseId: string,
    rootIds: string[],
    status: 'failed',
    update: FailedKnowledgeItemStatusUpdate
  ): string[]
  setSubtreeStatus(
    baseId: string,
    rootIds: string[],
    status: 'deleting' | 'failed',
    update?: FailedKnowledgeItemStatusUpdate
  ): string[] {
    if (status === 'failed') {
      return this.applySubtreeStatusTx(this.db, baseId, rootIds, status, update)
    }
    return this.applySubtreeStatusTx(this.db, baseId, rootIds, status)
  }

  /**
   * Move every `completed` leaf of a base back to `processing` on the caller's transaction and roll
   * their containers up, so the leaves read as unfinished until each is indexed again.
   *
   * @returns The activated leaf ids, oldest first.
   */
  activateCompletedLeavesTx(tx: DbOrTx, baseId: string): string[] {
    const rows = tx
      .update(knowledgeItemTable)
      .set({ status: 'processing' })
      .where(
        and(
          eq(knowledgeItemTable.baseId, baseId),
          ne(knowledgeItemTable.type, 'directory'),
          eq(knowledgeItemTable.status, 'completed')
        )
      )
      .returning({
        id: knowledgeItemTable.id,
        groupId: knowledgeItemTable.groupId,
        createdAt: knowledgeItemTable.createdAt
      })
      .all()
    this.reconcileContainersTx(
      tx,
      baseId,
      rows.map((row) => row.groupId)
    )
    return rows
      .sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id))
      .map((row) => row.id)
  }

  setSubtreeStatusTx(tx: DbOrTx, baseId: string, rootIds: string[], status: 'deleting'): string[] {
    return this.applySubtreeStatusTx(tx, baseId, rootIds, status)
  }

  private applySubtreeStatusTx(
    tx: DbOrTx,
    baseId: string,
    rootIds: string[],
    status: 'deleting' | 'failed',
    update?: FailedKnowledgeItemStatusUpdate
  ): string[] {
    const error = status === 'failed' ? update?.error.trim() : null

    if (status === 'failed' && !error) {
      throw DataApiErrorFactory.validation({
        error: ['Failed knowledge items must include a non-empty error']
      })
    }

    const uniqueRootIds = [...new Set(rootIds)]
    if (uniqueRootIds.length === 0) {
      return []
    }

    // CROSS JOIN keeps each recursive step on the (base_id, group_id) index instead of a
    // whole-base scan, which SQLite picks without ANALYZE stats.
    const updatedRows = tx.all<{ id: string; groupId: string | null }>(sql`
        WITH RECURSIVE subtree AS (
          SELECT id
          FROM knowledge_item
          WHERE base_id = ${baseId}
            AND id IN (${sql.join(
              uniqueRootIds.map((id) => sql`${id}`),
              sql`, `
            )})

          UNION ALL

          SELECT child.id
          FROM subtree parent
          CROSS JOIN knowledge_item child ON child.base_id = ${baseId} AND child.group_id = parent.id
        )
        UPDATE knowledge_item
        SET status = ${status},
            error = ${error}
        WHERE base_id = ${baseId}
          AND id IN (SELECT DISTINCT id FROM subtree)
          ${status === 'failed' ? sql`AND status != 'deleting'` : sql``}
        RETURNING id, group_id AS "groupId"
      `)

    const updatedIdSet = new Set(updatedRows.map((row) => row.id))
    const updatedIds = updatedRows.map((row) => row.id)

    if (status === 'failed') {
      this.reconcileContainers(
        baseId,
        updatedRows.map((row) => row.groupId).filter((groupId) => !updatedIdSet.has(groupId ?? ''))
      )
    }

    logger.info('Updated knowledge item subtree status', { baseId, rootIds, status, count: updatedIds.length })
    return updatedIds
  }

  deleteItemsByIds(baseId: string, itemIds: string[]): void {
    const uniqueItemIds = [...new Set(itemIds)]
    if (uniqueItemIds.length === 0) {
      return
    }

    const dbService = application.get('DbService')
    const rowsAffected = dbService.withWriteTx((tx) => {
      const target = and(
        eq(knowledgeItemTable.baseId, baseId),
        sql`${knowledgeItemTable.id} IN (${itemIdSubquery(uniqueItemIds)})`
      )
      const targetRows = tx.select({ groupId: knowledgeItemTable.groupId }).from(knowledgeItemTable).where(target).all()
      tx.delete(knowledgeItemTable).where(target).run()
      this.reconcileContainersTx(
        tx,
        baseId,
        targetRows.map((row) => row.groupId)
      )
      return targetRows.length
    })

    logger.info('Deleted knowledge items by ids', { baseId, count: rowsAffected })
  }

  getSubtreeItems(baseId: string, rootIds: string[], options: GetSubtreeItemsOptions = {}): KnowledgeItem[] {
    const uniqueRootIds = [...new Set(rootIds)]
    if (uniqueRootIds.length === 0) {
      return []
    }

    const roots = itemIdSubquery(uniqueRootIds)
    const leafFilter = options.leafOnly ? sql`AND item.type IN ('file', 'url', 'note')` : sql``
    const rootFilter = options.includeRoots === true ? sql`` : sql`AND item.id NOT IN (${roots})`

    // CROSS JOIN pins both joins to subtree-first index lookups; without ANALYZE stats
    // SQLite otherwise scans the whole base per recursive step.
    const rows = this.db.all<KnowledgeItemRowLike>(sql`
      WITH RECURSIVE subtree AS (
        SELECT id, type
        FROM knowledge_item
        WHERE base_id = ${baseId}
          AND id IN (${roots})

        UNION ALL

        SELECT child.id, child.type
        FROM subtree parent
        CROSS JOIN knowledge_item child ON child.base_id = ${baseId} AND child.group_id = parent.id
      )
      SELECT DISTINCT
        item.id AS id,
        item.base_id AS "baseId",
        item.group_id AS "groupId",
        item.type AS type,
        item.data AS data,
        item.status AS status,
        item.error AS error,
        item.created_at AS "createdAt",
        item.updated_at AS "updatedAt"
      FROM subtree
      CROSS JOIN knowledge_item item
        ON item.id = subtree.id
        AND item.base_id = ${baseId}
      WHERE 1 = 1
        ${rootFilter}
        ${leafFilter}
    `)

    return rows.map((row) => rowToKnowledgeItem(row))
  }

  updateStatus(id: string, status: Exclude<KnowledgeItemStatus, 'failed'>, update?: never): KnowledgeItem
  updateStatus(id: string, status: 'failed', update: FailedKnowledgeItemStatusUpdate): KnowledgeItem
  updateStatus(id: string, status: KnowledgeItemStatus, update?: FailedKnowledgeItemStatusUpdate): KnowledgeItem {
    // Per-type status legality is enforced by the DB CHECK constraint.
    const error = status === 'failed' ? update?.error.trim() : null

    if (status === 'failed' && !error) {
      throw DataApiErrorFactory.validation({
        error: ['Failed knowledge items must include a non-empty error']
      })
    }

    const dbService = application.get('DbService')
    const { item, startContainerIds, blocked } = dbService.withWriteTx((tx) => {
      const [existingRow] = tx.select().from(knowledgeItemTable).where(eq(knowledgeItemTable.id, id)).limit(1).all()

      if (!existingRow) {
        throw DataApiErrorFactory.notFound('KnowledgeItem', id)
      }

      if (existingRow.status === 'deleting' && status !== 'deleting') {
        return {
          item: rowToKnowledgeItem(existingRow),
          startContainerIds: [],
          blocked: true
        }
      }

      const [updatedRow] = tx
        .update(knowledgeItemTable)
        .set({ status, error })
        .where(eq(knowledgeItemTable.id, id))
        .returning()
        .all()

      if (!updatedRow) {
        throw DataApiErrorFactory.dataInconsistent(
          'KnowledgeItem',
          `Knowledge item status update result missing for id '${id}'`
        )
      }

      return {
        item: rowToKnowledgeItem(updatedRow),
        startContainerIds:
          status === 'failed' && updatedRow.type === 'directory'
            ? [existingRow.groupId]
            : [updatedRow.id, existingRow.groupId],
        blocked: false
      }
    })

    if (blocked) {
      logger.warn('Skipped status update for deleting item', { id, attemptedStatus: status })
    } else {
      this.reconcileContainers(item.baseId, startContainerIds)
      logger.info('Updated knowledge item status', { id, status })
    }
    return item
  }

  /**
   * Merge a partial `data` patch onto a knowledge item, guarding the item type so
   * a path is never written onto the wrong kind. Shared by the relative-path
   * setters below; `label` names the patched field for the validation / log
   * messages. Runs in a single write transaction.
   *
   * `patch` is a concrete key union, not `Partial<KnowledgeItemData>`: the latter
   * keeps only keys common to every item type and would drop the file-only
   * `indexedRelativePath`. The merged `data` is cast to `KnowledgeItemData`, which
   * cannot statically prove the patched key belongs to the resolved item type —
   * `allowedTypes` is the runtime guard that makes the cast sound, so the two are
   * load-bearing together and must be kept in sync.
   *
   * A `null` patch value removes the key rather than storing a sentinel, because the
   * optional path fields are read by absence (`toMaterialRelativePath`'s `??`).
   */
  private patchItemData(
    id: string,
    allowedTypes: KnowledgeItemType[],
    patch: { indexedRelativePath: string | null } | { relativePath: string },
    label: string
  ): KnowledgeItem {
    const dbService = application.get('DbService')
    const row = dbService.withWriteTx((tx) => {
      const [existingRow] = tx.select().from(knowledgeItemTable).where(eq(knowledgeItemTable.id, id)).limit(1).all()

      if (!existingRow) {
        throw DataApiErrorFactory.notFound('KnowledgeItem', id)
      }

      const existingItem = rowToKnowledgeItem(existingRow)
      if (!allowedTypes.includes(existingItem.type)) {
        throw DataApiErrorFactory.validation({
          type: [`Knowledge item ${id} must be of type ${allowedTypes.join(' or ')} to store its ${label}`]
        })
      }

      const nextData: Record<string, unknown> = { ...existingItem.data, ...patch }
      for (const [key, value] of Object.entries(patch)) {
        if (value === null) {
          delete nextData[key]
        }
      }

      const [updatedRow] = tx
        .update(knowledgeItemTable)
        .set({
          // Runtime guards above narrow the item kind; Drizzle cannot carry that correlation through the spread.
          // oxlint-disable-next-line typescript/no-unnecessary-type-assertion
          data: nextData as KnowledgeItemData
        })
        .where(eq(knowledgeItemTable.id, id))
        .returning()
        .all()

      if (!updatedRow) {
        throw DataApiErrorFactory.dataInconsistent(
          'KnowledgeItem',
          `Knowledge item ${label} update result missing for id '${id}'`
        )
      }

      return updatedRow
    })

    logger.info(`Updated knowledge item ${label}`, { id, ...patch })
    return rowToKnowledgeItem(row)
  }

  updateIndexedRelativePath(id: string, indexedRelativePath: string): KnowledgeItem {
    return this.patchItemData(id, ['file'], { indexedRelativePath }, 'indexed relative path')
  }

  /**
   * Unpin a file item from its processed artifact so it indexes from its own bytes again.
   * Used when a reindex refreshed the source but the base will not regenerate the artifact,
   * which would otherwise keep describing content the file no longer has.
   */
  clearIndexedRelativePath(id: string): KnowledgeItem {
    return this.patchItemData(id, ['file'], { indexedRelativePath: null }, 'indexed relative path')
  }

  /**
   * Pin a captured url/note snapshot's base-relative path onto the item's `data`.
   * url and note store the snapshot identically — the `type` guards the call site
   * against writing the path onto the wrong item kind.
   */
  updateSnapshotRelativePath(id: string, type: 'url' | 'note', relativePath: string): KnowledgeItem {
    return this.patchItemData(id, [type], { relativePath }, `${type} snapshot relative path`)
  }

  /**
   * Pin the deduped `raw/` directory prefix chosen during expansion onto a directory
   * container's `data.relativePath` (e.g. `docs` or `docs_2`). The original folder stays
   * in `data.source`; this prefix is what the UI shows and what delete removes the shell by.
   */
  updateDirectoryRelativePath(id: string, relativePath: string): KnowledgeItem {
    return this.patchItemData(id, ['directory'], { relativePath }, 'directory relative path')
  }

  private reconcileContainers(baseId: string, startContainerIds: Array<string | null | undefined>): void {
    application.get('DbService').withWriteTx((tx) => this.reconcileContainersTx(tx, baseId, startContainerIds))
  }

  /**
   * Ancestor container rollup on a caller-supplied transaction, so it can commit
   * atomically with the write that changed a child's status (see `createActive`).
   * Walks up from each start container, recomputing its status from its immediate
   * children.
   */
  private reconcileContainersTx(tx: DbOrTx, baseId: string, startContainerIds: Array<string | null | undefined>): void {
    const queue = [...new Set(startContainerIds.filter((id): id is string => Boolean(id)))]
    const visited = new Set<string>()

    while (queue.length > 0) {
      const containerId = queue.shift()
      if (!containerId || visited.has(containerId)) {
        continue
      }
      visited.add(containerId)

      const [containerRow] = tx
        .select({
          id: knowledgeItemTable.id,
          type: knowledgeItemTable.type,
          status: knowledgeItemTable.status,
          data: knowledgeItemTable.data,
          error: knowledgeItemTable.error,
          groupId: knowledgeItemTable.groupId
        })
        .from(knowledgeItemTable)
        .where(and(eq(knowledgeItemTable.baseId, baseId), eq(knowledgeItemTable.id, containerId)))
        .limit(1)
        .all()

      if (!containerRow || containerRow.status === 'deleting') continue
      if (
        containerRow.type === 'url' &&
        !!containerRow.data &&
        'crawl' in containerRow.data &&
        containerRow.data.crawl === true
      ) {
        const children = tx
          .select({ status: knowledgeItemTable.status })
          .from(knowledgeItemTable)
          .where(and(eq(knowledgeItemTable.baseId, baseId), eq(knowledgeItemTable.groupId, containerId)))
          .all()
          .filter((child) => child.status !== 'deleting')
        const completed = children.filter((child) => child.status === 'completed').length
        const failed = children.filter((child) => child.status === 'failed').length
        tx.update(knowledgeItemTable)
          .set({
            data: {
              ...containerRow.data,
              crawlProgress: { total: children.length, completed, failed, active: children.length - completed - failed }
            }
          })
          .where(eq(knowledgeItemTable.id, containerId))
          .run()
        if (containerRow.groupId) queue.push(containerRow.groupId)
        continue
      }
      if (containerRow.type !== 'directory') continue

      if (containerRow.status === 'preparing') {
        if (containerRow.groupId) {
          queue.push(containerRow.groupId)
        }
        continue
      }

      const [stats] = tx
        .select({
          activeCount: sql<number>`sum(case when ${knowledgeItemTable.status} not in ('completed', 'failed', 'deleting') or (${knowledgeItemTable.type} = 'url' and ${knowledgeItemTable.status} != 'deleting' and coalesce(json_extract(${knowledgeItemTable.data}, '$.crawlProgress.active'), 0) > 0) then 1 else 0 end)`,
          failedCount: sql<number>`sum(case when ${knowledgeItemTable.status} = 'failed' or (${knowledgeItemTable.type} = 'url' and ${knowledgeItemTable.status} != 'deleting' and coalesce(json_extract(${knowledgeItemTable.data}, '$.crawlProgress.failed'), 0) > 0) then 1 else 0 end)`
        })
        .from(knowledgeItemTable)
        .where(and(eq(knowledgeItemTable.baseId, baseId), eq(knowledgeItemTable.groupId, containerId)))
        .all()

      const nextStatus: KnowledgeItemStatus =
        Number(stats?.activeCount ?? 0) > 0
          ? 'processing'
          : Number(stats?.failedCount ?? 0) > 0
            ? 'failed'
            : 'completed'
      const nextError = nextStatus === 'failed' ? CONTAINER_CHILD_FAILURE_ERROR : null

      tx.update(knowledgeItemTable)
        .set({ status: nextStatus, error: nextError })
        .where(and(eq(knowledgeItemTable.baseId, baseId), eq(knowledgeItemTable.id, containerId)))
        .run()

      if (containerRow.groupId) {
        queue.push(containerRow.groupId)
      }
    }
  }

  delete(id: string): void {
    const dbService = application.get('DbService')
    dbService.withWriteTx((tx) => {
      const [existingRow] = tx.select().from(knowledgeItemTable).where(eq(knowledgeItemTable.id, id)).limit(1).all()

      if (!existingRow) {
        throw DataApiErrorFactory.notFound('KnowledgeItem', id)
      }

      const [row] = tx
        .delete(knowledgeItemTable)
        .where(eq(knowledgeItemTable.id, id))
        .returning({
          id: knowledgeItemTable.id
        })
        .all()

      if (!row) {
        throw DataApiErrorFactory.notFound('KnowledgeItem', id)
      }

      this.reconcileContainersTx(tx, existingRow.baseId, [existingRow.groupId])
    })

    logger.info('Deleted knowledge item', { id })
  }
}

export const knowledgeItemService = new KnowledgeItemService()
