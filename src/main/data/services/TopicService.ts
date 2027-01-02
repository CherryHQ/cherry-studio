// Topic CRUD, branch switching, ordering.

import { randomBytes } from 'node:crypto'

import type { SQL } from 'drizzle-orm'
import { and, asc, desc, eq, gt, gte, inArray, isNotNull, isNull, lt, notInArray, or, sql } from 'drizzle-orm'
import { v4 as uuidv4 } from 'uuid'

import { application } from '@application'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import { assistantTable } from '@data/db/schemas/assistant'
import { chatMessageFileRefTable } from '@data/db/schemas/fileRelations'
import { messageTable } from '@data/db/schemas/message'
import { pinTable } from '@data/db/schemas/pin'
import { topicTable } from '@data/db/schemas/topic'
import type { DbOrTx } from '@data/db/types'
import { loggerService } from '@logger'
import { Emitter } from '@main/core/lifecycle'
import { getAppLanguage } from '@main/i18n'
import { parseJsonSortKey, selectNamePage } from '@main/utils/listOrdering'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { OrderRequest } from '@shared/data/api/schemas/_endpointHelpers'
import type { EntitySearchItem } from '@shared/data/api/schemas/search'
import type {
  CreateTopicDto,
  CreateTopicGroupDto,
  CreateTopicGroupResult,
  DeleteTopicsResult,
  DuplicateTopicDto,
  LatestTopicQuery,
  ListTopicsQuery,
  MoveTopicDto,
  ReusableTopicPlaceholderResponse,
  ReuseOrCreateTopicDto,
  UpdateTopicDto
} from '@shared/data/api/schemas/topics'
import type { CursorPaginationResponse, DataApiDataChangeEffect } from '@shared/data/api/types'
import type { Topic } from '@shared/data/types/topic'
import { createNameComparator } from '@shared/utils/nameOrdering'

import { getDataService, registerDataService } from './dataServiceRegistry'
import { groupChangeEffects, groupService } from './GroupService'
import { pinService } from './PinService'
import { pluginStorageService } from './PluginStorageService'
import { tagService } from './TagService'
import { decodeListCursor, keysetOrdering } from './utils/keysetCursor'
import { applyMoves, insertWithOrderKey } from './utils/orderKey'
import {
  decodePinnedListCursor,
  encodeEntityCursor,
  encodeEntitySectionStart,
  encodePinCursor
} from './utils/pinnedListCursor'
import { nullsToUndefined, timestampToISO } from './utils/rowMappers'

const logger = loggerService.withContext('DataApi:TopicService')

const DEFAULT_LIMIT = 50
const MAX_LIMIT = 200
const SQLITE_INARRAY_CHUNK = 500
const SQLITE_INSERT_CHUNK = 100

type TopicRow = typeof topicTable.$inferSelect
type TopicEntitySearchItem = Extract<EntitySearchItem, { type: 'topic' }>

function rowToTopic(row: TopicRow): Topic {
  // DB NULL ↔ domain `undefined` boundary — all of Topic's nullable columns are
  // `.optional()` (no `T | null`), so the `{...nullsToUndefined(row)}` skeleton
  // from data-api-in-main.md applies cleanly.
  const clean = nullsToUndefined(row)
  return {
    ...clean,
    lastActivityAt: timestampToISO(row.lastActivityAt),
    createdAt: timestampToISO(row.createdAt),
    updatedAt: timestampToISO(row.updatedAt),
    deletedAt: row.deletedAt != null ? timestampToISO(row.deletedAt) : undefined
  }
}

function copyChatMessageFileRefsBySourceIdMapTx(tx: DbOrTx, sourceIdMap: ReadonlyMap<string, string>): void {
  if (sourceIdMap.size === 0) return
  const sourceIds = [...sourceIdMap.keys()]
  const now = Date.now()

  for (let i = 0; i < sourceIds.length; i += SQLITE_INARRAY_CHUNK) {
    const chunk = sourceIds.slice(i, i + SQLITE_INARRAY_CHUNK)
    const sourceRefs = tx
      .select()
      .from(chatMessageFileRefTable)
      .where(inArray(chatMessageFileRefTable.sourceId, chunk))
      .all()
    const values = sourceRefs.flatMap((ref) => {
      const copiedSourceId = sourceIdMap.get(ref.sourceId)
      if (!copiedSourceId) return []
      return [
        {
          id: uuidv4(),
          fileEntryId: ref.fileEntryId,
          sourceId: copiedSourceId,
          role: ref.role,
          createdAt: now,
          updatedAt: now
        }
      ]
    })
    for (let j = 0; j < values.length; j += SQLITE_INSERT_CHUNK) {
      tx.insert(chatMessageFileRefTable)
        .values(values.slice(j, j + SQLITE_INSERT_CHUNK))
        .run()
    }
  }
}

function buildSearchPredicate(q: string | undefined): SQL | undefined {
  const trimmed = q?.trim()
  if (!trimmed) return undefined
  const escaped = trimmed.replace(/[\\%_]/g, '\\$&')
  const pattern = `%${escaped}%`
  return sql`${topicTable.name} LIKE ${pattern} ESCAPE '\\'`
}

function assertActiveAssistantTx(tx: Pick<DbOrTx, 'select'>, assistantId: string): void {
  const [assistant] = tx
    .select({ id: assistantTable.id })
    .from(assistantTable)
    .where(and(eq(assistantTable.id, assistantId), isNull(assistantTable.deletedAt)))
    .limit(1)
    .all()
  if (!assistant) throw DataApiErrorFactory.notFound('Assistant', assistantId)
}

function validateTopicGroupTx(tx: Pick<DbOrTx, 'select'>, groupId: string | null | undefined): void {
  if (groupId == null) return

  const group = groupService.findByIdTx(tx, groupId)
  if (!group) {
    const message = `Topic group not found: ${groupId}`
    throw DataApiErrorFactory.validation({ groupId: [message] }, message)
  }

  if (group.entityType !== 'topic') {
    const message = `Topic group must have entityType 'topic': ${groupId}`
    throw DataApiErrorFactory.validation({ groupId: [message] }, message)
  }
}

export class TopicService {
  private readonly changed = new Emitter<readonly string[]>()
  readonly onChanged = this.changed.event

  /** The broadcast effects a topic mutation produces, so a composite write can publish them once. */
  private topicChangeEffects(
    entityIds: readonly string[],
    kind: 'membership' | 'projection',
    options: { deleted?: boolean; artifactAssistantIds?: readonly (string | null)[] } = {}
  ): DataApiDataChangeEffect[] {
    // A terminal single delete scopes its by-id effect to that exact id; batches keep
    // one broadcast-wide entry per the shared data-change contract (batch = one entry,
    // and one entry can carry only one routeParams).
    const byIdEffects: DataApiDataChangeEffect[] =
      options.deleted && entityIds.length === 1
        ? [{ endpoint: '/topics/:id', routeParams: { id: entityIds[0] }, entityIds }]
        : [{ endpoint: '/topics/:id', entityIds }]
    const artifactEffects = [...new Set(options.artifactAssistantIds)].flatMap((id): DataApiDataChangeEffect[] =>
      id ? [{ endpoint: '/assistants/:id/artifacts', kind: 'membership', routeParams: { id } }] : []
    )
    return [
      { endpoint: '/topics', kind, entityIds },
      { endpoint: '/topics', kind: 'order', dimension: 'lastActivityAt', entityIds },
      ...byIdEffects,
      { endpoint: '/topics/latest' },
      ...artifactEffects
    ]
  }

  notifyReadModelChange(
    topicIds: readonly string[],
    kind: 'membership' | 'projection',
    options: { deleted?: boolean; artifactAssistantIds?: readonly (string | null)[] } = {}
  ): void {
    if (topicIds.length === 0) return
    const entityIds = [...new Set(topicIds)]
    this.changed.fire(entityIds)
    notifyDataApiDataChange(this.topicChangeEffects(entityIds, kind, options))
  }

  notifyPurged(topicIds: readonly string[]): void {
    if (topicIds.length === 0) return
    this.notifyReadModelChange(topicIds, 'membership')
    notifyDataApiDataChange([
      { endpoint: '/topics/:topicId/messages', kind: 'membership' },
      { endpoint: '/topics/:topicId/tree' },
      { endpoint: '/messages/:id' }
    ])
  }

  getById(id: string): Topic {
    const db = application.get('DbService').getDb()

    const [row] = db
      .select()
      .from(topicTable)
      .where(and(eq(topicTable.id, id), isNull(topicTable.deletedAt)))
      .limit(1)
      .all()

    if (!row) {
      throw DataApiErrorFactory.notFound('Topic', id)
    }

    return rowToTopic(row)
  }

  /**
   * The single most-recently-active non-deleted topic across all assistants, or
   * `null` when the library is empty.
   *
   * First-entry restore resumes the last-touched conversation. It cannot read the
   * regular first page of `listByCursor` for this: that page is pinned-first then
   * unpinned-by-`orderKey` (manual/creation order), so the globally latest-active
   * topic is not guaranteed to be on it. This `lastActivityAt DESC LIMIT 1` proves global
   * latest independent of how the rail happens to page.
   *
   * An optional `assistantId` narrows the scan to one assistant's topics — used by
   * per-assistant sidebar entries to resume that assistant's last conversation.
   */
  getLatestActive(query: LatestTopicQuery = {}): Topic | null {
    const db = application.get('DbService').getDb()
    const ownerFilter =
      query.assistantId === 'unlinked'
        ? isNull(assistantTable.id)
        : query.assistantId
          ? eq(assistantTable.id, query.assistantId)
          : undefined

    const [row] = db
      .select({ topic: topicTable })
      .from(topicTable)
      .leftJoin(assistantTable, and(eq(topicTable.assistantId, assistantTable.id), isNull(assistantTable.deletedAt)))
      .where(and(isNull(topicTable.deletedAt), ownerFilter))
      .orderBy(desc(topicTable.lastActivityAt), asc(topicTable.id))
      .limit(1)
      .all()

    return row ? rowToTopic(row.topic) : null
  }

  /** Reuse or create one exact empty placeholder under a serialized write transaction. */
  reuseOrCreatePlaceholder(dto: ReuseOrCreateTopicDto): ReusableTopicPlaceholderResponse {
    const result = application.get('DbService').withWriteTx((tx) => {
      if (dto.assistantId) assertActiveAssistantTx(tx, dto.assistantId)

      const [reusable] = tx
        .select({ topic: topicTable })
        .from(topicTable)
        .leftJoin(assistantTable, and(eq(topicTable.assistantId, assistantTable.id), isNull(assistantTable.deletedAt)))
        .where(
          and(
            isNull(topicTable.deletedAt),
            dto.assistantId ? eq(assistantTable.id, dto.assistantId) : isNull(topicTable.assistantId),
            dto.excludeTopicId ? notInArray(topicTable.id, [dto.excludeTopicId]) : undefined,
            isNull(topicTable.activeNodeId),
            eq(topicTable.isNameManuallyEdited, false),
            sql`trim(${topicTable.name}) = ''`
          )
        )
        .orderBy(desc(topicTable.updatedAt), asc(topicTable.id))
        .limit(1)
        .all()

      if (reusable) return { row: reusable.topic, created: false }
      return {
        row: this.createTx(tx, { assistantId: dto.assistantId ?? undefined }),
        created: true
      }
    })

    if (result.created) {
      this.notifyReadModelChange([result.row.id], 'membership')
      logger.info('Created empty topic', { id: result.row.id })
    }

    return { topic: rowToTopic(result.row), created: result.created }
  }

  /** Monotonically advance a topic's activity time within the caller's write transaction. */
  advanceLastActivityAtTx(tx: DbOrTx, topicId: string, timestamp: number): void {
    const updated = tx
      .update(topicTable)
      .set({
        lastActivityAt: sql`max(${topicTable.lastActivityAt}, ${timestamp})`,
        updatedAt: sql`max(${topicTable.updatedAt}, ${timestamp})`
      })
      .where(and(eq(topicTable.id, topicId), isNull(topicTable.deletedAt)))
      .returning({ id: topicTable.id })
      .all()
    if (updated.length !== 1) throw DataApiErrorFactory.notFound('Topic', topicId)
  }

  ensureTraceId(topicId: string): string {
    return application.get('DbService').withWriteTx((tx) => {
      const [row] = tx
        .select({ traceId: topicTable.traceId })
        .from(topicTable)
        .where(and(eq(topicTable.id, topicId), isNull(topicTable.deletedAt)))
        .limit(1)
        .all()

      if (!row) {
        throw DataApiErrorFactory.notFound('Topic', topicId)
      }
      if (row.traceId) {
        return row.traceId
      }

      const traceId = randomBytes(16).toString('hex')
      tx.update(topicTable).set({ traceId }).where(eq(topicTable.id, topicId)).run()
      return traceId
    })
  }

  create(dto: CreateTopicDto): Topic {
    const row = application.get('DbService').withWriteTx((tx) => this.createTx(tx, dto))
    this.notifyReadModelChange([row.id], 'membership')

    logger.info('Created empty topic', { id: row.id })

    return rowToTopic(row)
  }

  private createTx(tx: DbOrTx, dto: CreateTopicDto): TopicRow {
    if (dto.groupId !== undefined) validateTopicGroupTx(tx, dto.groupId)
    const createdAt = dto.createdAt ? Date.parse(dto.createdAt) : Date.now()
    const topicRow = insertWithOrderKey(
      tx,
      topicTable,
      {
        name: dto.name,
        assistantId: dto.assistantId,
        groupId: dto.groupId ?? null,
        activeNodeId: null,
        lastActivityAt: dto.lastActivityAt ? Math.max(createdAt, Date.parse(dto.lastActivityAt)) : createdAt,
        createdAt,
        updatedAt: createdAt
      },
      {
        pkColumn: topicTable.id,
        position: 'first',
        scope: isNull(topicTable.deletedAt)
      }
    ) as TopicRow
    getDataService('MessageService').createRootMessageTx(tx, topicRow.id)
    return topicRow
  }

  duplicate(sourceTopicId: string, dto: DuplicateTopicDto): Topic {
    const dbService = application.get('DbService')
    const messageService = getDataService('MessageService')

    const copiedTopic = dbService.withWriteTx((tx) => {
      const [sourceTopic] = tx
        .select()
        .from(topicTable)
        .where(and(eq(topicTable.id, sourceTopicId), isNull(topicTable.deletedAt)))
        .limit(1)
        .all()
      if (!sourceTopic) throw DataApiErrorFactory.notFound('Topic', sourceTopicId)

      const sourcePathRows = messageService.getPathRowsToNodeTx(tx, dto.nodeId, { topicId: sourceTopicId })

      const newTopicRow = insertWithOrderKey(
        tx,
        topicTable,
        {
          name: dto.name ?? sourceTopic.name,
          isNameManuallyEdited: dto.name !== undefined ? true : sourceTopic.isNameManuallyEdited,
          assistantId: sourceTopic.assistantId,
          activeNodeId: null
        },
        {
          pkColumn: topicTable.id,
          // Keep duplicated conversations aligned with newly created agent sessions: newest active work appears first.
          position: 'first',
          scope: isNull(topicTable.deletedAt)
        }
      ) as TopicRow

      // New topic is a creation path → create its virtual root before copying the path
      // (copyPathRowsTx reparents the copied head onto it).
      messageService.createRootMessageTx(tx, newTopicRow.id)

      const { copiedMessageIds, copiedActiveNodeId } = messageService.copyPathRowsTx(tx, sourcePathRows, {
        topicId: newTopicRow.id
      })

      // Intentionally copies only topic metadata, root-to-node messages, and chat-message file refs.
      // Pins, tags, trace links, and pruned siblings/descendants stay with their original rows.
      copyChatMessageFileRefsBySourceIdMapTx(tx, copiedMessageIds)

      const [updatedTopicRow] = tx
        .update(topicTable)
        .set({ activeNodeId: copiedActiveNodeId })
        .where(eq(topicTable.id, newTopicRow.id))
        .returning()
        .all()

      return rowToTopic(updatedTopicRow)
    })
    this.notifyReadModelChange([copiedTopic.id], 'membership')

    logger.info('Duplicated topic path into new topic', {
      sourceTopicId,
      nodeId: dto.nodeId,
      newTopicId: copiedTopic.id,
      activeNodeId: copiedTopic.activeNodeId
    })

    return copiedTopic
  }

  /** Pin state and ordering go through `/pins` and `/topics/:id/order` — not this DTO. */
  update(id: string, dto: UpdateTopicDto): Topic {
    const dbService = application.get('DbService')

    const { row, previousAssistantId } = dbService.withWriteTx((tx) => {
      const [existing] = tx
        .select({ assistantId: topicTable.assistantId })
        .from(topicTable)
        .where(and(eq(topicTable.id, id), isNull(topicTable.deletedAt)))
        .limit(1)
        .all()
      if (!existing) throw DataApiErrorFactory.notFound('Topic', id)

      const updates: Partial<typeof topicTable.$inferInsert> = {}
      if (dto.name !== undefined) {
        updates.name = dto.name
        // Name-only patches are user/manual renames. Auto-namers must opt out explicitly.
        updates.isNameManuallyEdited = dto.isNameManuallyEdited ?? true
      } else if (dto.isNameManuallyEdited !== undefined) {
        // Keep flag-only patches for repair/migration paths that need to adjust metadata.
        updates.isNameManuallyEdited = dto.isNameManuallyEdited
      }
      if (dto.assistantId !== undefined) {
        if (dto.assistantId !== null) {
          assertActiveAssistantTx(tx, dto.assistantId)
        }
        updates.assistantId = dto.assistantId
      }
      if (dto.groupId !== undefined) {
        validateTopicGroupTx(tx, dto.groupId)
        updates.groupId = dto.groupId
      }

      const [row] = tx.update(topicTable).set(updates).where(eq(topicTable.id, id)).returning().all()
      if (!row) throw DataApiErrorFactory.notFound('Topic', id)

      return { row, previousAssistantId: existing.assistantId }
    })
    this.notifyReadModelChange([id], 'projection', {
      artifactAssistantIds: previousAssistantId === row.assistantId ? [] : [previousAssistantId, row.assistantId]
    })

    logger.info('Updated topic', { id, changes: Object.keys(dto) })

    return rowToTopic(row)
  }

  /**
   * Create a topic group and move the topic into it in one transaction, then publish once after commit.
   * The caller supplies `groupId`, so a replay after a lost reply finds the committed group and
   * (re)applies the assignment instead of creating a second group.
   */
  createGroupAndAssign(id: string, dto: CreateTopicGroupDto): CreateTopicGroupResult {
    const dbService = application.get('DbService')
    let created = false
    let renamed = false

    const result = dbService.withWriteTx((tx) => {
      const [existing] = tx
        .select({ id: topicTable.id })
        .from(topicTable)
        .where(and(eq(topicTable.id, id), isNull(topicTable.deletedAt)))
        .limit(1)
        .all()
      if (!existing) throw DataApiErrorFactory.notFound('Topic', id)

      let group = groupService.findByIdTx(tx, dto.groupId)
      if (group) {
        if (group.entityType !== 'topic') {
          throw DataApiErrorFactory.validation({ groupId: [`Group id already in use: ${dto.groupId}`] })
        }
        // The id is a per-draft UUID, so an existing topic group is this draft's earlier commit. A replay
        // with an edited name (the first reply was lost) renames it instead of leaving the dialog stuck.
        if (group.name !== dto.name) {
          group = groupService.renameTx(tx, group.id, dto.name)
          renamed = true
        }
      } else {
        group = groupService.insertWithIdTx(tx, { id: dto.groupId, entityType: 'topic', name: dto.name })
        created = true
      }
      if (!group) throw DataApiErrorFactory.notFound('Group', dto.groupId)

      const [row] = tx.update(topicTable).set({ groupId: group.id }).where(eq(topicTable.id, id)).returning().all()
      if (!row) throw DataApiErrorFactory.notFound('Topic', id)
      return { group, topic: rowToTopic(row) }
    })

    // The group and the topic row changed in one transaction, so they are published in one broadcast:
    // two notifications would make the renderer process the same write twice, and the group's by-id
    // effect belongs with its collection effect.
    const groupEffects =
      created || renamed ? groupChangeEffects(created ? 'membership' : 'projection', [result.group.id]) : []
    this.changed.fire([id])
    notifyDataApiDataChange([...groupEffects, ...this.topicChangeEffects([id], 'projection')])
    logger.info('Created topic group and assigned topic', { id, groupId: result.group.id, replay: !created })
    return result
  }

  /** Atomically update a topic's assistant, custom group, and/or global order. */
  move(id: string, dto: MoveTopicDto): Topic {
    const { row, previousAssistantId } = application.get('DbService').withWriteTx((tx) => {
      const [target] = tx
        .select({ assistantId: topicTable.assistantId })
        .from(topicTable)
        .where(and(eq(topicTable.id, id), isNull(topicTable.deletedAt)))
        .limit(1)
        .all()
      if (!target) throw DataApiErrorFactory.notFound('Topic', id)

      if (dto.assistantId !== undefined) {
        assertActiveAssistantTx(tx, dto.assistantId)
      }
      if (dto.groupId !== undefined) {
        validateTopicGroupTx(tx, dto.groupId)
      }

      if ('before' in dto.order || 'after' in dto.order) {
        const anchorId = 'before' in dto.order ? dto.order.before : dto.order.after
        if (anchorId === id) {
          const message = 'move: anchor topic must differ from the moved topic'
          throw DataApiErrorFactory.validation({ order: [message] }, message)
        }

        const [anchor] = tx
          .select({ assistantId: topicTable.assistantId, groupId: topicTable.groupId })
          .from(topicTable)
          .where(and(eq(topicTable.id, anchorId), isNull(topicTable.deletedAt)))
          .limit(1)
          .all()
        if (!anchor) throw DataApiErrorFactory.notFound('Topic', anchorId)
        if (typeof dto.groupId === 'string') {
          if (anchor.groupId !== dto.groupId) {
            const message = 'move: anchor topic must belong to the target group'
            throw DataApiErrorFactory.validation({ order: [message] }, message)
          }
        } else if (dto.assistantId !== undefined && dto.groupId === undefined) {
          if (anchor.assistantId !== dto.assistantId) {
            const message = 'move: anchor topic must belong to the target assistant'
            throw DataApiErrorFactory.validation({ order: [message] }, message)
          }
        } else if (dto.groupId === null && dto.assistantId !== undefined) {
          if (anchor.groupId !== null || anchor.assistantId !== dto.assistantId) {
            const message = 'move: anchor topic must belong to the target assistant'
            throw DataApiErrorFactory.validation({ order: [message] }, message)
          }
        } else if (dto.groupId === null) {
          if (anchor.groupId !== null) {
            const message = 'move: anchor topic must not belong to a custom group'
            throw DataApiErrorFactory.validation({ order: [message] }, message)
          }
        }
      }

      const moveUpdates: Partial<typeof topicTable.$inferInsert> = {}
      if (dto.assistantId !== undefined) moveUpdates.assistantId = dto.assistantId
      if (dto.groupId !== undefined) moveUpdates.groupId = dto.groupId
      if (Object.keys(moveUpdates).length > 0) {
        tx.update(topicTable).set(moveUpdates).where(eq(topicTable.id, id)).run()
      }
      applyMoves(tx, topicTable, [{ id, anchor: dto.order }], {
        pkColumn: topicTable.id,
        scope: isNull(topicTable.deletedAt)
      })

      const [row] = tx.select().from(topicTable).where(eq(topicTable.id, id)).limit(1).all()
      if (!row) throw DataApiErrorFactory.notFound('Topic', id)
      return { row, previousAssistantId: target.assistantId }
    })
    this.notifyReadModelChange([id], 'projection', {
      artifactAssistantIds: previousAssistantId === row.assistantId ? [] : [previousAssistantId, row.assistantId]
    })
    return rowToTopic(row)
  }

  /** Move an active topic to the Recycle Bin by default; permanently remove only a topic already there. */
  delete(id: string, options: { permanent?: boolean } = {}): void {
    const dbService = application.get('DbService')
    const deletedIds = dbService.withWriteTx((tx) =>
      options.permanent === true
        ? this.purgeManyByIdsTx(tx, [id], { requireAll: true })
        : this.trashManyByIdsTx(tx, [id], { requireAll: true })
    )
    this.notifyReadModelChange(deletedIds, 'membership', { deleted: true })
    pinService.notifyPurged()

    logger.info(options.permanent === true ? 'Permanently deleted topic' : 'Moved topic to Recycle Bin', { id })
  }

  deleteByIds(
    ids: string[],
    options: { permanent?: boolean; targetState?: 'active' | 'trashed' } = {}
  ): DeleteTopicsResult {
    const dbService = application.get('DbService')
    const deletedIds = dbService.withWriteTx((tx) =>
      options.permanent === true
        ? this.purgeManyByIdsTx(tx, ids, {
            requireAll: true,
            targetState: options.targetState,
            ...(options.targetState === 'active' ? { protectPinned: true } : {})
          })
        : this.trashManyByIdsTx(tx, ids, { requireAll: true })
    )
    this.notifyReadModelChange(deletedIds, 'membership', { deleted: true })
    if (deletedIds.length > 0) pinService.notifyPurged()

    logger.info(options.permanent === true ? 'Permanently deleted topics' : 'Moved topics to Recycle Bin', {
      count: deletedIds.length
    })

    return { deletedIds, deletedCount: deletedIds.length }
  }

  private trashManyByIdsTx(
    tx: DbOrTx,
    ids: string[],
    options: { requireAll?: boolean; deletedAt?: number } = {}
  ): string[] {
    const uniqueIds = Array.from(new Set(ids))
    if (uniqueIds.length === 0) return []

    const rows = tx
      .select({ id: topicTable.id })
      .from(topicTable)
      .where(and(inArray(topicTable.id, uniqueIds), isNull(topicTable.deletedAt)))
      .all()
    const trashedIds = rows.map((row) => row.id)

    if (options.requireAll && trashedIds.length !== uniqueIds.length) {
      const foundIds = new Set(trashedIds)
      const missingId = uniqueIds.find((candidate) => !foundIds.has(candidate)) ?? uniqueIds[0]
      throw DataApiErrorFactory.notFound('Topic', missingId)
    }
    if (trashedIds.length === 0) return []

    const deletedAt = options.deletedAt ?? Date.now()
    for (let i = 0; i < trashedIds.length; i += SQLITE_INARRAY_CHUNK) {
      tx.update(topicTable)
        .set({ deletedAt })
        .where(inArray(topicTable.id, trashedIds.slice(i, i + SQLITE_INARRAY_CHUNK)))
        .run()
    }
    tagService.purgeForEntitiesTx(tx, 'topic', trashedIds)
    pinService.purgeForEntitiesTx(tx, 'topic', trashedIds)

    return trashedIds
  }

  private purgeManyByIdsTx(
    tx: DbOrTx,
    ids: string[],
    options: { requireAll?: boolean; targetState?: 'active' | 'trashed'; protectPinned?: boolean } = {}
  ): string[] {
    const uniqueIds = Array.from(new Set(ids))
    if (uniqueIds.length === 0) return []

    const deletedIds: string[] = []
    for (let i = 0; i < uniqueIds.length; i += SQLITE_INARRAY_CHUNK) {
      const rows = tx
        .select({ id: topicTable.id })
        .from(topicTable)
        .where(
          and(
            inArray(topicTable.id, uniqueIds.slice(i, i + SQLITE_INARRAY_CHUNK)),
            options.targetState === 'active' ? isNull(topicTable.deletedAt) : isNotNull(topicTable.deletedAt)
          )
        )
        .all()
      deletedIds.push(...rows.map((row) => row.id))
    }

    if (options.requireAll && deletedIds.length !== uniqueIds.length) {
      const foundIds = new Set(deletedIds)
      const missingId = uniqueIds.find((candidate) => !foundIds.has(candidate)) ?? uniqueIds[0]
      throw DataApiErrorFactory.notFound('Topic', missingId)
    }
    if (deletedIds.length === 0) return []

    if (options.protectPinned) {
      const pinnedIds: string[] = []
      for (let i = 0; i < deletedIds.length; i += SQLITE_INARRAY_CHUNK) {
        const rows = tx
          .select({ entityId: pinTable.entityId })
          .from(pinTable)
          .where(
            and(
              eq(pinTable.entityType, 'topic'),
              inArray(pinTable.entityId, deletedIds.slice(i, i + SQLITE_INARRAY_CHUNK))
            )
          )
          .all()
        pinnedIds.push(...rows.map((row) => row.entityId))
      }
      if (pinnedIds.length > 0) {
        throw DataApiErrorFactory.invalidOperation('delete pinned topic', pinnedIds.sort().join(','))
      }
    }

    const messageService = getDataService('MessageService')
    for (let i = 0; i < deletedIds.length; i += SQLITE_INARRAY_CHUNK) {
      const chunk = deletedIds.slice(i, i + SQLITE_INARRAY_CHUNK)
      messageService.purgeByTopicIdsTx(tx, chunk)
      tagService.purgeForEntitiesTx(tx, 'topic', chunk)
      pinService.purgeForEntitiesTx(tx, 'topic', chunk)
      pluginStorageService.purgeForEntitiesTx(tx, 'topic', chunk)
      tx.delete(topicTable).where(inArray(topicTable.id, chunk)).run()
    }

    return deletedIds
  }

  restore(id: string): Topic {
    const [row] = application
      .get('DbService')
      .getDb()
      .update(topicTable)
      .set({ deletedAt: null })
      .where(and(eq(topicTable.id, id), isNotNull(topicTable.deletedAt)))
      .returning()
      .all()
    if (!row) throw DataApiErrorFactory.notFound('Topic', id)

    this.notifyReadModelChange([id], 'membership', { artifactAssistantIds: [row.assistantId] })
    logger.info('Restored topic', { id })
    return rowToTopic(row)
  }

  purgeExpiredTx(tx: DbOrTx, cutoffMs: number, limit: number): string[] {
    const rows = tx
      .select({ id: topicTable.id })
      .from(topicTable)
      .where(and(isNotNull(topicTable.deletedAt), lt(topicTable.deletedAt, cutoffMs)))
      .limit(limit)
      .all()
    return this.purgeManyByIdsTx(
      tx,
      rows.map((row) => row.id)
    )
  }

  setActiveNode(topicId: string, nodeId: string): { activeNodeId: string } {
    application.get('DbService').withWriteTx((tx) => this.setActiveNodeTx(tx, topicId, nodeId))
    notifyDataApiDataChange([
      {
        endpoint: '/topics/:topicId/messages',
        kind: 'membership',
        routeParams: { topicId },
        entityIds: [nodeId]
      },
      { endpoint: '/topics/:topicId/tree', routeParams: { topicId }, entityIds: [nodeId] },
      { endpoint: '/topics', kind: 'projection', entityIds: [topicId] },
      { endpoint: '/topics/:id', routeParams: { id: topicId }, entityIds: [topicId] }
    ])
    logger.info('Set active node', { topicId, activeNodeId: nodeId })
    return { activeNodeId: nodeId }
  }

  /**
   * Tx-aware variant — composes inside a caller's transaction (e.g.
   * MessageService.create / fork). Validates the topic is not soft-deleted
   * and the message belongs to it. Skip validation by passing `assumeValid`
   * when the caller has already verified the (topicId, nodeId) pair.
   */
  setActiveNodeTx(tx: DbOrTx, topicId: string, nodeId: string, options: { assumeValid?: boolean } = {}): void {
    if (!options.assumeValid) {
      const [topic] = tx
        .select({ id: topicTable.id })
        .from(topicTable)
        .where(and(eq(topicTable.id, topicId), isNull(topicTable.deletedAt)))
        .limit(1)
        .all()
      if (!topic) throw DataApiErrorFactory.notFound('Topic', topicId)

      const [message] = tx
        .select({ topicId: messageTable.topicId, role: messageTable.role })
        .from(messageTable)
        .where(and(eq(messageTable.id, nodeId), isNull(messageTable.deletedAt)))
        .limit(1)
        .all()
      if (!message || message.topicId !== topicId) {
        throw DataApiErrorFactory.notFound('Message', nodeId)
      }
      // The virtual root is structural and never the active node — pointing activeNodeId
      // at it would make the branch/tree reads resolve to an empty conversation.
      if (message.role === 'root') {
        throw DataApiErrorFactory.invalidOperation(
          'set active node to the virtual root',
          'the virtual root cannot be the active node'
        )
      }
    }

    const updated = tx
      .update(topicTable)
      .set({ activeNodeId: nodeId })
      .where(and(eq(topicTable.id, topicId), isNull(topicTable.deletedAt)))
      .returning({ id: topicTable.id })
      .all()
    if (updated.length !== 1) throw DataApiErrorFactory.notFound('Topic', topicId)
  }

  clearActiveNodeTx(tx: DbOrTx, topicId: string): void {
    const updated = tx
      .update(topicTable)
      .set({ activeNodeId: null })
      .where(and(eq(topicTable.id, topicId), isNull(topicTable.deletedAt)))
      .returning({ id: topicTable.id })
      .all()
    if (updated.length !== 1) throw DataApiErrorFactory.notFound('Topic', topicId)
  }

  /**
   * Two-section page: pinned topics (via `pin` JOIN, ordered by `pin.orderKey`)
   * then unpinned (query-selected sort, default `topic.orderKey ASC, id ASC` — manual/creation
   * drag order). A partial pin page spills into the unpinned section to fill
   * `limit`. This mirrors `AgentSessionService.listByCursor` so both rails share
   * one pagination contract; each selected sort applies before reading a page.
   */
  listByCursor(query: ListTopicsQuery = {}): CursorPaginationResponse<Topic> {
    const db = application.get('DbService').getDb()
    const limit = Math.min(query.limit ?? DEFAULT_LIMIT, MAX_LIMIT)
    const cursor = decodePinnedListCursor(query.cursor, 'topic')
    const sortBy = query.sortBy ?? 'orderKey'
    const direction = query.sortOrder ?? (sortBy === 'orderKey' ? 'asc' : 'desc')
    const ordering = keysetOrdering(topicTable[sortBy], topicTable.id, { major: direction, tie: 'asc' })
    const boundary =
      cursor.section === 'entity' && cursor.orderKey !== null
        ? sortBy === 'orderKey'
          ? { key: cursor.orderKey, id: cursor.id }
          : decodeListCursor(
              `${cursor.orderKey}:${cursor.id}`,
              (key) => parseJsonSortKey(key, sortBy === 'name' ? 'string' : 'number'),
              'topic'
            )
        : null
    const search = buildSearchPredicate(query.q)
    const idFilter = query.ids ? inArray(topicTable.id, query.ids) : undefined
    const inTrash = query.inTrash === true

    const items: Array<{ topic: Topic; pinOrderKey?: string }> = []

    if (!inTrash && cursor.section === 'pin') {
      const pinAfter = cursor.orderKey
        ? or(
            gt(pinTable.orderKey, cursor.orderKey),
            and(eq(pinTable.orderKey, cursor.orderKey), gt(topicTable.id, cursor.id))
          )
        : undefined
      const pinRows = db
        .select({ topic: topicTable, pinOrderKey: pinTable.orderKey })
        .from(topicTable)
        .innerJoin(pinTable, and(eq(pinTable.entityType, 'topic'), eq(pinTable.entityId, topicTable.id)))
        .where(and(isNull(topicTable.deletedAt), idFilter, pinAfter, search))
        .orderBy(asc(pinTable.orderKey), asc(topicTable.id))
        .limit(limit + 1)
        .all()

      // Stale pin cursor (anchor row deleted between requests) → 0 rows for a
      // non-empty `cursor.orderKey`. Hand back an entity-section-start cursor so
      // the next call advances cleanly instead of restarting topics from the top.
      if (pinRows.length === 0 && cursor.orderKey !== '') {
        return { items: [], nextCursor: encodeEntitySectionStart() }
      }

      const hasMoreInPin = pinRows.length > limit
      for (const row of pinRows.slice(0, limit)) {
        items.push({ topic: rowToTopic(row.topic), pinOrderKey: row.pinOrderKey })
      }

      if (hasMoreInPin) {
        const last = items[items.length - 1]
        return {
          items: items.map((i) => i.topic),
          nextCursor: encodePinCursor(last.pinOrderKey ?? '', last.topic.id)
        }
      }

      if (items.length >= limit) {
        return {
          items: items.map((i) => i.topic),
          nextCursor: encodeEntitySectionStart()
        }
      }
    }

    // The id tiebreak keeps equal sort keys distinct across pages.
    const remaining = limit - items.length
    const pinnedSubquery = db.select({ id: pinTable.entityId }).from(pinTable).where(eq(pinTable.entityType, 'topic'))

    let topicAfter: SQL | undefined
    if (cursor.section === 'entity' && cursor.orderKey !== null) {
      topicAfter = inTrash
        ? or(
            lt(topicTable.updatedAt, Number(cursor.orderKey)),
            and(eq(topicTable.updatedAt, Number(cursor.orderKey)), gt(topicTable.id, cursor.id))
          )
        : boundary
          ? ordering.where(boundary)
          : undefined
    }

    const topicFilter = and(
      inTrash ? isNotNull(topicTable.deletedAt) : isNull(topicTable.deletedAt),
      idFilter,
      notInArray(topicTable.id, pinnedSubquery),
      search
    )
    const compareNames =
      sortBy === 'name' && !inTrash ? createNameComparator(query.sortLocale ?? getAppLanguage(), direction) : undefined
    const namePage = compareNames
      ? selectNamePage({
          names: db.select({ id: topicTable.id, name: topicTable.name }).from(topicTable).where(topicFilter).all(),
          after: boundary && typeof boundary.key === 'string' ? { name: boundary.key, id: boundary.id } : undefined,
          compare: compareNames,
          limit: remaining + 1
        })
      : undefined
    const topicRows = db
      .select()
      .from(topicTable)
      .where(
        and(
          topicFilter,
          namePage
            ? inArray(
                topicTable.id,
                namePage.map((row) => row.id)
              )
            : topicAfter
        )
      )
      .orderBy(...(inTrash ? [desc(topicTable.updatedAt), asc(topicTable.id)] : ordering.orderBy))
      .limit(remaining + 1)
      .all()

    if (compareNames) topicRows.sort(compareNames)

    const hasMoreInTopic = topicRows.length > remaining
    for (const row of topicRows.slice(0, remaining)) {
      items.push({ topic: rowToTopic(row) })
    }

    let nextCursor: string | undefined
    if (hasMoreInTopic) {
      const last = topicRows[remaining - 1]
      nextCursor = inTrash
        ? encodeEntityCursor(String(last.updatedAt), last.id)
        : encodeEntityCursor(
            sortBy === 'orderKey' ? last.orderKey : encodeURIComponent(JSON.stringify(last[sortBy])),
            last.id
          )
    }

    return { items: items.map((i) => i.topic), nextCursor }
  }

  search(query: { q: string; limit: number; updatedAtFrom?: number }): TopicEntitySearchItem[] {
    const db = application.get('DbService').getDb()
    const limit = Math.min(query.limit, MAX_LIMIT)
    const filters: SQL[] = [isNull(topicTable.deletedAt)]
    const search = buildSearchPredicate(query.q)
    if (search) filters.push(search)
    if (query.updatedAtFrom !== undefined) {
      filters.push(gte(topicTable.updatedAt, query.updatedAtFrom))
    }

    const rows = db
      .select({
        id: topicTable.id,
        name: topicTable.name,
        assistantId: topicTable.assistantId,
        assistantName: assistantTable.name,
        lastActivityAt: topicTable.lastActivityAt
      })
      .from(topicTable)
      .leftJoin(assistantTable, and(eq(topicTable.assistantId, assistantTable.id), isNull(assistantTable.deletedAt)))
      .where(and(...filters))
      .orderBy(desc(topicTable.lastActivityAt), asc(topicTable.id))
      .limit(limit)
      .all()

    return rows.map((row) => ({
      type: 'topic',
      id: row.id,
      title: row.name,
      subtitle: row.assistantName ?? undefined,
      lastActivityAt: timestampToISO(row.lastActivityAt),
      target: { topicId: row.id, assistantId: row.assistantId ?? undefined }
    }))
  }

  reorder(id: string, anchor: OrderRequest): void {
    const db = application.get('DbService').getDb()
    db.transaction((tx) => {
      applyMoves(tx, topicTable, [{ id, anchor }], {
        pkColumn: topicTable.id,
        scope: isNull(topicTable.deletedAt)
      })
    })
  }

  reorderBatch(moves: Array<{ id: string; anchor: OrderRequest }>): void {
    if (moves.length === 0) return

    const db = application.get('DbService').getDb()
    db.transaction((tx) => {
      applyMoves(tx, topicTable, moves, {
        pkColumn: topicTable.id,
        scope: isNull(topicTable.deletedAt)
      })
    })
  }

  listIdsByAssistantTx(tx: DbOrTx, assistantId: string): string[] {
    return tx
      .select({ id: topicTable.id })
      .from(topicTable)
      .where(eq(topicTable.assistantId, assistantId))
      .orderBy(asc(topicTable.id))
      .all()
      .map((row) => row.id)
  }

  listActiveIdsByAssistant(assistantId: string): string[] {
    return application
      .get('DbService')
      .getDb()
      .select({ id: topicTable.id })
      .from(topicTable)
      .where(and(eq(topicTable.assistantId, assistantId), isNull(topicTable.deletedAt)))
      .orderBy(asc(topicTable.id))
      .all()
      .map((row) => row.id)
  }

  deleteByAssistantId(assistantId: string): DeleteTopicsResult {
    const dbService = application.get('DbService')
    const deletedIds = dbService.withWriteTx((tx) => this.deleteByAssistantIdTx(tx, assistantId))
    this.notifyReadModelChange(deletedIds, 'membership', { deleted: true })
    if (deletedIds.length > 0) pinService.notifyPurged()

    logger.info('Deleted assistant topics', { assistantId, count: deletedIds.length })

    return { deletedIds, deletedCount: deletedIds.length }
  }

  deleteByAssistantIdTx(
    tx: DbOrTx,
    assistantId: string,
    options: { validateAssistant?: boolean; deletedAt?: number; permanent?: boolean } = {}
  ): string[] {
    if (options.validateAssistant ?? true) {
      assertActiveAssistantTx(tx, assistantId)
    }

    const rows = tx
      .select({ id: topicTable.id })
      .from(topicTable)
      .where(and(eq(topicTable.assistantId, assistantId), options.permanent ? undefined : isNull(topicTable.deletedAt)))
      .all()

    if (options.permanent) {
      const ids = rows.map((row) => row.id)
      return [
        ...this.purgeManyByIdsTx(tx, ids, { targetState: 'active' }),
        ...this.purgeManyByIdsTx(tx, ids, { targetState: 'trashed' })
      ]
    }

    return this.trashManyByIdsTx(
      tx,
      rows.map((row) => row.id),
      { deletedAt: options.deletedAt }
    )
  }
}

export const topicService = new TopicService()

registerDataService('TopicService', topicService)
