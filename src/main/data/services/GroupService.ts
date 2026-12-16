/**
 * Group Service - handles group CRUD and scoped reorder operations
 *
 * Groups are user-managed containers keyed by `entityType`. Only assistant groups may nest. Ordering within
 * an entityType bucket is preserved via a fractional-indexing `orderKey`.
 *
 * USAGE GUIDANCE:
 * - `listByEntityType` is the canonical read path; `entityType` is always required.
 * - `findByIdTx` is the cross-service lookup for relation validation inside a
 *   caller-owned write transaction; the caller owns its expected entityType.
 * - `findOrCreateByNameTx` supports legacy imports that must resolve a named
 *   group and create their entity in one caller-owned transaction.
 * - `create` auto-assigns `orderKey` via `insertWithOrderKey` (scope=entityType)
 *   so consumers never touch the column directly.
 * - `reorder` / `reorderBatch` delegate to `applyScopedMoves`, which performs
 *   scope inference and enforces "batch stays within one entityType".
 */

import { and, asc, eq, isNull } from 'drizzle-orm'

import { application } from '@application'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { assistantTable } from '@data/db/schemas/assistant'
import { groupTable } from '@data/db/schemas/group'
import { topicTable } from '@data/db/schemas/topic'
import { defaultHandlersFor, withSqliteErrors } from '@data/db/sqliteErrors'
import type { DbOrTx, DbType } from '@data/db/types'
import { loggerService } from '@logger'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { OrderRequest } from '@shared/data/api/schemas/_endpointHelpers'
import type { CreateGroupDto, MoveAssistantGroupDto, UpdateGroupDto } from '@shared/data/api/schemas/groups'
import type { DataApiDataChangeEffect } from '@shared/data/api/types'
import type { EntityType } from '@shared/data/types/entityType'
import type { Group } from '@shared/data/types/group'

import { getDataService } from './dataServiceRegistry'
import { applyScopedMoves, insertWithOrderKey } from './utils/orderKey'
import { timestampToISO } from './utils/rowMappers'

const logger = loggerService.withContext('DataApi:GroupService')

type GroupRow = typeof groupTable.$inferSelect

function rowToGroup(row: GroupRow): Group {
  return {
    id: row.id,
    entityType: row.entityType as EntityType,
    name: row.name,
    parentId: row.parentId,
    orderKey: row.orderKey,
    createdAt: timestampToISO(row.createdAt),
    updatedAt: timestampToISO(row.updatedAt)
  }
}

function notifyGroupChange(
  entityType: EntityType | undefined,
  groupIds: readonly string[],
  kind: 'membership' | 'projection' | 'order',
  deleted = false,
  affectedMemberIds: readonly string[] = []
): void {
  if (groupIds.length === 0) return

  const uniqueIds = [...new Set(groupIds)]
  const effects: DataApiDataChangeEffect[] = [
    kind === 'order'
      ? { endpoint: '/groups', kind: 'order', dimension: 'orderKey', entityIds: uniqueIds }
      : { endpoint: '/groups', kind, entityIds: uniqueIds },
    { endpoint: '/groups/:id', entityIds: uniqueIds }
  ]

  if (deleted) {
    const memberIds = [...new Set(affectedMemberIds)]
    if (entityType === 'topic') {
      effects.push(
        memberIds.length > 0
          ? { endpoint: '/topics', kind: 'projection', entityIds: memberIds }
          : { endpoint: '/topics', kind: 'projection' }
      )
      if (memberIds.length > 0) {
        effects.push({ endpoint: '/topics/:id', entityIds: memberIds })
      }
    } else if (entityType === 'session') {
      effects.push(
        memberIds.length > 0
          ? { endpoint: '/agent-sessions', kind: 'projection', entityIds: memberIds }
          : { endpoint: '/agent-sessions', kind: 'projection' }
      )
      if (memberIds.length > 0) {
        effects.push({ endpoint: '/agent-sessions/:sessionId', entityIds: memberIds })
      }
    } else if (entityType === 'assistant') {
      effects.push(
        memberIds.length > 0
          ? { endpoint: '/assistants', kind: 'projection', entityIds: memberIds }
          : { endpoint: '/assistants', kind: 'projection' }
      )
      if (memberIds.length > 0) effects.push({ endpoint: '/assistants/:id', entityIds: memberIds })
    }
  }

  notifyDataApiDataChange(effects)
}

export class GroupService {
  private get db() {
    return application.get('DbService').getDb()
  }

  /**
   * List groups for a given entityType, ordered by orderKey ASC.
   */
  listByEntityType(entityType: EntityType): Group[] {
    const rows = this.db
      .select()
      .from(groupTable)
      .where(eq(groupTable.entityType, entityType))
      .orderBy(asc(groupTable.orderKey))
      .all()
    return rows.map(rowToGroup)
  }

  /**
   * Get a group by ID.
   */
  getById(id: string): Group {
    const group = this.findByIdTx(this.db, id)

    if (!group) {
      throw DataApiErrorFactory.notFound('Group', id)
    }

    return group
  }

  /**
   * Nullable lookup for services composing Group validation inside their own
   * write transaction. The caller owns its domain-specific entityType and
   * validation error contract.
   */
  findByIdTx(tx: Pick<DbType, 'select'>, id: string): Group | null {
    const [row] = tx.select().from(groupTable).where(eq(groupTable.id, id)).limit(1).all()
    return row ? rowToGroup(row) : null
  }

  /**
   * Resolve an exact group name inside a caller-owned write transaction,
   * creating the group when no match exists.
   *
   * Names intentionally remain non-unique for normal group management. If
   * historical data already contains duplicates, imports consistently reuse
   * the first group in display order.
   */
  findOrCreateByNameTx(tx: DbOrTx, entityType: EntityType, name: string): Group {
    const [existing] = tx
      .select()
      .from(groupTable)
      .where(and(eq(groupTable.entityType, entityType), eq(groupTable.name, name), isNull(groupTable.parentId)))
      .orderBy(asc(groupTable.orderKey), asc(groupTable.id))
      .limit(1)
      .all()

    if (existing) {
      return rowToGroup(existing)
    }

    const inserted = insertWithOrderKey(
      tx,
      groupTable,
      { entityType, name },
      {
        pkColumn: groupTable.id,
        scope: eq(groupTable.entityType, entityType)
      }
    )

    return rowToGroup(inserted as GroupRow)
  }

  /**
   * Create a new group. The new row is appended to the end of its entityType
   * bucket with a fresh fractional-indexing orderKey.
   */
  create(dto: CreateGroupDto): Group {
    const row = withSqliteErrors(
      () =>
        this.db.transaction((tx) => {
          const parentId = dto.parentId ?? null
          if (parentId !== null) this.validateAssistantParent(tx, dto.entityType, parentId)
          return insertWithOrderKey(
            tx,
            groupTable,
            { entityType: dto.entityType, name: dto.name, parentId },
            {
              pkColumn: groupTable.id,
              scope: eq(groupTable.entityType, dto.entityType)
            }
          )
        }),
      defaultHandlersFor('Group', dto.name)
    )

    const mapped = rowToGroup(row as GroupRow)
    notifyGroupChange(mapped.entityType, [mapped.id], 'membership')
    logger.info('Created group', { id: mapped.id, entityType: mapped.entityType })
    return mapped
  }

  /**
   * Update an existing group. `entityType` is immutable — only `name` can change.
   */
  update(id: string, dto: UpdateGroupDto): Group {
    const updates: Partial<typeof groupTable.$inferInsert> = {}
    if (dto.name !== undefined) updates.name = dto.name

    if (Object.keys(updates).length === 0) {
      return this.getById(id)
    }

    const [row] = withSqliteErrors(
      () => this.db.update(groupTable).set(updates).where(eq(groupTable.id, id)).returning().all(),
      defaultHandlersFor('Group', dto.name ?? id)
    )

    if (!row) {
      throw DataApiErrorFactory.notFound('Group', id)
    }

    const mapped = rowToGroup(row)
    notifyGroupChange(mapped.entityType, [id], 'projection')
    logger.info('Updated group', { id, changes: Object.keys(dto) })
    return mapped
  }

  private validateAssistantParent(tx: DbOrTx, entityType: EntityType, parentId: string | null, movingId?: string) {
    if (entityType !== 'assistant') {
      throw DataApiErrorFactory.validation({ parentId: ['Only assistant groups support nesting'] })
    }
    const seen = new Set<string>(movingId ? [movingId] : [])
    let candidateId = parentId
    while (candidateId !== null) {
      if (seen.has(candidateId)) {
        throw DataApiErrorFactory.validation({ parentId: ['An assistant group cannot be nested within itself'] })
      }
      seen.add(candidateId)
      const candidate = this.findByIdTx(tx, candidateId)
      if (!candidate || candidate.entityType !== 'assistant') {
        throw DataApiErrorFactory.validation({ parentId: ['Parent must be an existing assistant group'] })
      }
      candidateId = candidate.parentId ?? null
    }
  }

  private validateAssistantAnchor(tx: DbOrTx, parentId: string | null, anchor: OrderRequest) {
    if ('position' in anchor) return
    const anchorId = 'before' in anchor ? anchor.before : anchor.after
    const target = this.findByIdTx(tx, anchorId)
    if (target?.entityType === 'assistant' && (target.parentId ?? null) !== parentId) {
      throw DataApiErrorFactory.validation({ anchor: ['Order anchor must be in the destination folder'] })
    }
  }

  moveAssistantGroup(id: string, dto: MoveAssistantGroupDto): Group {
    const moved = application.get('DbService').withWriteTx((tx) => {
      const current = this.findByIdTx(tx, id)
      if (!current) throw DataApiErrorFactory.notFound('Group', id)
      this.validateAssistantParent(tx, current.entityType, dto.parentId, id)
      const anchor = dto.anchor ?? { position: 'last' }
      this.validateAssistantAnchor(tx, dto.parentId, anchor)
      tx.update(groupTable).set({ parentId: dto.parentId }).where(eq(groupTable.id, id)).run()
      applyScopedMoves(tx, groupTable, [{ id, anchor }], {
        pkColumn: groupTable.id,
        scopeColumn: groupTable.entityType
      })
      const result = this.findByIdTx(tx, id)
      if (!result) throw DataApiErrorFactory.notFound('Group', id)
      return result
    })
    notifyGroupChange('assistant', [id], 'projection')
    return moved
  }

  /**
   * Delete a group.
   */
  delete(id: string): void {
    const { group, affectedMemberIds, childIds } = application.get('DbService').withWriteTx((tx) => {
      const existing = this.findByIdTx(tx, id)
      if (!existing) throw DataApiErrorFactory.notFound('Group', id)
      let memberIds: string[] = []
      let childIds: string[] = []
      if (existing.entityType === 'assistant') {
        const parentId = existing.parentId ?? null
        childIds = tx
          .update(groupTable)
          .set({ parentId })
          .where(eq(groupTable.parentId, id))
          .returning({ id: groupTable.id })
          .all()
          .map((row) => row.id)
        memberIds = tx
          .update(assistantTable)
          .set({ groupId: parentId })
          .where(eq(assistantTable.groupId, id))
          .returning({ id: assistantTable.id })
          .all()
          .map((row) => row.id)
      } else if (existing.entityType === 'knowledge') {
        getDataService('KnowledgeBaseService').ungroupTx(tx, id)
      } else if (existing.entityType === 'topic') {
        // Explicit clear satisfies the ALTER TABLE FK constraint and ungroups all topics cleanly.
        memberIds = tx
          .update(topicTable)
          .set({ groupId: null })
          .where(eq(topicTable.groupId, id))
          .returning({ id: topicTable.id })
          .all()
          .map((row) => row.id)
      } else if (existing.entityType === 'session') {
        memberIds = tx
          .update(agentSessionTable)
          .set({ groupId: null })
          .where(eq(agentSessionTable.groupId, id))
          .returning({ id: agentSessionTable.id })
          .all()
          .map((row) => row.id)
      }
      tx.delete(groupTable).where(eq(groupTable.id, id)).run()
      return { group: existing, affectedMemberIds: memberIds, childIds }
    })

    notifyGroupChange(group.entityType, [id, ...childIds], 'membership', true, affectedMemberIds)
    logger.info('Deleted group', { id })
  }

  /**
   * Move a single group relative to an anchor. Scope (entityType) is inferred
   * from the target row — callers do not pass scope.
   */
  reorder(id: string, anchor: OrderRequest): void {
    const entityType = this.db.transaction((tx) => {
      const source = this.findByIdTx(tx, id)
      if (source?.entityType === 'assistant') this.validateAssistantAnchor(tx, source.parentId ?? null, anchor)
      applyScopedMoves(tx, groupTable, [{ id, anchor }], {
        pkColumn: groupTable.id,
        scopeColumn: groupTable.entityType
      })
      return source?.entityType
    })
    notifyGroupChange(entityType, [id], 'order')
  }

  /**
   * Apply a batch of moves atomically. `applyScopedMoves` rejects batches that
   * span multiple entityTypes with a VALIDATION_ERROR.
   */
  reorderBatch(moves: Array<{ id: string; anchor: OrderRequest }>): void {
    if (moves.length === 0) return
    const entityType = this.db.transaction((tx) => {
      const parents = new Set<string | null>()
      for (const { id, anchor } of moves) {
        const source = this.findByIdTx(tx, id)
        if (source?.entityType !== 'assistant') continue
        const parentId = source.parentId ?? null
        parents.add(parentId)
        this.validateAssistantAnchor(tx, parentId, anchor)
      }
      if (parents.size > 1) {
        throw DataApiErrorFactory.validation({ _root: ['Assistant group order batch must use one parent'] })
      }
      applyScopedMoves(tx, groupTable, moves, {
        pkColumn: groupTable.id,
        scopeColumn: groupTable.entityType
      })
      return this.findByIdTx(tx, moves[0].id)?.entityType
    })
    notifyGroupChange(
      entityType,
      moves.map((move) => move.id),
      'order'
    )
  }
}

export const groupService = new GroupService()
