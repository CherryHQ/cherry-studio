/**
 * Group Service - handles group CRUD and scoped reorder operations
 *
 * Groups are user-managed flat containers keyed by `entityType`. Ordering within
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

import { and, asc, eq } from 'drizzle-orm'
import { isEqual } from 'es-toolkit/compat'

import { application } from '@application'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { assistantTable } from '@data/db/schemas/assistant'
import { groupTable } from '@data/db/schemas/group'
import { topicTable } from '@data/db/schemas/topic'
import { defaultHandlersFor, withSqliteErrors } from '@data/db/sqliteErrors'
import type { DbOrTx, DbType } from '@data/db/types'
import {
  discardLocalAssistantGroupReferences,
  enqueueSyncRecord,
  isGroupOrderSyncRecord,
  isGroupSyncRecord,
  isSyncEntityTracked,
  type PreferenceSyncState,
  readPreferenceSyncState,
  type SyncGroup,
  syncGroup,
  syncGroupOrder,
  writePreferenceSyncState
} from '@data/preferenceSyncState'
import { loggerService } from '@logger'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { OrderRequest } from '@shared/data/api/schemas/_endpointHelpers'
import type {
  CreateGroupDto,
  GroupRecovery,
  GroupRecoveryItem,
  RestoreGroupDto,
  UpdateGroupDto
} from '@shared/data/api/schemas/groups'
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
    orderKey: row.orderKey,
    createdAt: timestampToISO(row.createdAt),
    updatedAt: timestampToISO(row.updatedAt)
  }
}

/**
 * The broadcast effects a group mutation produces, so a caller composing a composite write can publish
 * the group and its sibling entities in one post-commit notification instead of two.
 */
export function groupChangeEffects(
  kind: 'membership' | 'projection' | 'order',
  groupIds: readonly string[]
): DataApiDataChangeEffect[] {
  const uniqueIds = [...new Set(groupIds)]
  return [
    kind === 'order'
      ? { endpoint: '/groups', kind: 'order', dimension: 'orderKey', entityIds: uniqueIds }
      : { endpoint: '/groups', kind, entityIds: uniqueIds },
    { endpoint: '/groups/:id', entityIds: uniqueIds }
  ]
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
  const effects: DataApiDataChangeEffect[] = groupChangeEffects(kind, uniqueIds)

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
      effects.push({ endpoint: '/assistants', kind: 'projection' })
    }
  }

  notifyDataApiDataChange(effects)
}

export class GroupService {
  private syncBinding?: string

  bindGroupSync(binding: string): () => void {
    if (this.syncBinding) throw new Error('Group sync is already bound')
    this.syncBinding = binding
    return () => {
      this.syncBinding = undefined
    }
  }

  private createGroupTx(tx: DbOrTx, entityType: EntityType, name: string, syncId?: string): GroupRow {
    const row = insertWithOrderKey(
      tx,
      groupTable,
      { id: syncId, entityType, name },
      {
        pkColumn: groupTable.id,
        scope: eq(groupTable.entityType, entityType)
      }
    ) as GroupRow
    if (!syncId) this.enqueueGroupSyncTx(tx, row, false)
    return row
  }

  private enqueueGroupSyncTx(tx: DbOrTx, row: GroupRow, updating: boolean): void {
    if (!this.syncBinding || row.entityType !== 'assistant') return
    const record = syncGroup.safeParse({
      key: `group/${row.id}`,
      value: { entityType: row.entityType, name: row.name }
    })
    if (!record.success) return
    const state = readPreferenceSyncState(tx, this.syncBinding)
    const { key, value } = record.data
    const previous = state.assistantGroups[key]
    if (
      updating ? !isSyncEntityTracked(previous?.status) || previous?.value.name === value.name : previous !== undefined
    )
      return
    state.assistantGroups[key] = { status: previous?.status ?? 'linked', value }
    const remote = state.conflicts[key]?.remote
    if (remote && isGroupSyncRecord(remote) && remote.value.name === value.name) {
      delete state.conflicts[key]
    } else {
      enqueueSyncRecord(state, record.data)
    }
    writePreferenceSyncState(tx, state)
  }

  listGroupImportCandidatesTx(tx: DbOrTx, state: PreferenceSyncState): SyncGroup[] {
    return tx
      .select()
      .from(groupTable)
      .where(eq(groupTable.entityType, 'assistant'))
      .orderBy(asc(groupTable.orderKey))
      .all()
      .flatMap(({ id, name }) => {
        const key = `group/${id}` as const
        if (state.assistantGroups[key] || state.revisions[key]) return []
        const parsed = syncGroup.safeParse({ key, value: { entityType: 'assistant', name } })
        return parsed.success ? [parsed.data] : []
      })
  }

  applyGroupSyncTx(tx: DbOrTx, state: PreferenceSyncState, { key, value }: SyncGroup): string | undefined {
    const id = key.slice('group/'.length)
    const previous = state.assistantGroups[key]
    const existing = this.findByIdTx(tx, id)
    const definition = { entityType: value.entityType, name: value.name }
    if (
      previous?.status === 'blocked' ||
      (existing && (previous?.status !== 'linked' || existing.entityType !== 'assistant'))
    ) {
      state.assistantGroups[key] = { status: 'blocked', value: definition }
      return
    }
    if (value.deleted) {
      if (existing) {
        this.rememberGroupMembersTx(tx, state, id)
        tx.delete(groupTable).where(eq(groupTable.id, id)).run()
      }
      this.removePendingGroupOrderId(state, id)
      state.assistantGroups[key] = { status: 'removed', value: definition }
      return id
    }
    if (!existing) {
      const local = state.conflicts[key]?.local
      const staleDelete = local && isGroupSyncRecord(local) && local.value.deleted
      if (previous && value.restoreRevision === undefined && !staleDelete) return
      this.createGroupTx(tx, 'assistant', value.name, id)
    } else if (existing.name !== value.name) {
      tx.update(groupTable).set({ name: value.name }).where(eq(groupTable.id, id)).run()
    }
    state.assistantGroups[key] = { status: 'linked', value: definition }
    return id
  }

  notifySyncedGroupsChanged(ids: readonly string[], removed: boolean): void {
    notifyGroupChange('assistant', ids, 'membership', removed)
    if (ids.length) this.notifyGroupRecoveryChange(ids)
  }

  getGroupRecovery(id: string): GroupRecovery {
    if (!this.syncBinding) throw DataApiErrorFactory.notFound('Group recovery', id)
    return this.requireGroupRecovery(this.db, readPreferenceSyncState(this.db, this.syncBinding), id)
  }

  listGroupRecoveries(): GroupRecoveryItem[] {
    if (!this.syncBinding) return []
    const db = this.db
    const state = readPreferenceSyncState(db, this.syncBinding)
    const keys = Object.keys(state.deletedAssistantGroups) as SyncGroup['key'][]
    if (keys.length === 0) return []
    const occupiedIds = new Set(
      db
        .select({ id: groupTable.id })
        .from(groupTable)
        .all()
        .map(({ id }) => id)
    )
    return keys.flatMap((key) => {
      const id = key.slice('group/'.length)
      const recovery = this.getRecoveryFromState(state, key)
      if (!recovery || occupiedIds.has(id)) return []
      const queued = this.getQueuedGroupRestore(state, key)
      return [{ ...recovery, id, pending: queued?.value.restoreRevision === recovery.deletedRevision }]
    })
  }

  private getRecoveryFromState(state: PreferenceSyncState, key: SyncGroup['key']): GroupRecovery | undefined {
    const group = state.assistantGroups[key]
    const deletedRevision = state.deletedAssistantGroups[key]
    if (group?.status !== 'removed' || deletedRevision === undefined) return
    const draft = state.conflicts[key]?.local
    const alternateName =
      draft && isGroupSyncRecord(draft) && !draft.value.deleted && draft.value.name !== group.value.name
        ? draft.value.name
        : undefined
    return { name: group.value.name, deletedRevision, ...(alternateName === undefined ? {} : { alternateName }) }
  }

  private requireGroupRecovery(tx: DbOrTx, state: PreferenceSyncState, id: string): GroupRecovery {
    const recovery = this.getRecoveryFromState(state, `group/${id}`)
    if (!recovery || this.findByIdTx(tx, id)) throw DataApiErrorFactory.notFound('Group recovery', id)
    return recovery
  }

  private getQueuedGroupRestore(state: PreferenceSyncState, key: SyncGroup['key']): SyncGroup | undefined {
    const frozen = state.frozen?.preference
    const record = frozen?.key === key ? frozen : state.pending[key]?.preference
    return record && isGroupSyncRecord(record) && record.value.restoreRevision !== undefined ? record : undefined
  }

  private notifyGroupRecoveryChange(ids: readonly string[]): void {
    const entityIds = [...new Set(ids)]
    notifyDataApiDataChange([
      { endpoint: '/groups/recovery', kind: 'membership', entityIds },
      { endpoint: '/groups/:id/recovery', entityIds }
    ])
  }

  restoreGroup(id: string, dto: RestoreGroupDto): void {
    const binding = this.syncBinding
    if (!binding) throw DataApiErrorFactory.notFound('Group recovery', id)
    application.get('DbService').withWriteTx((tx) => {
      const state = readPreferenceSyncState(tx, binding)
      const recovery = this.requireGroupRecovery(tx, state, id)
      if (recovery.deletedRevision !== dto.deletedRevision)
        throw DataApiErrorFactory.conflict('The group deletion has changed', 'Group')
      const key = `group/${id}` as const
      const record = syncGroup.parse({
        key,
        value: { entityType: 'assistant', name: dto.name ?? recovery.name, restoreRevision: dto.deletedRevision }
      })
      const queued = this.getQueuedGroupRestore(state, key)
      if (queued) {
        if (isEqual(queued, record)) return
        throw DataApiErrorFactory.conflict('Another restore request is awaiting confirmation', 'Group')
      }
      // Keep the group hidden until the server confirms this exact deletion was restored.
      state.pending[key] = { baseRevision: dto.deletedRevision, preference: record }
      writePreferenceSyncState(tx, state)
    })
    this.notifyGroupRecoveryChange([id])
  }

  private rememberGroupMembersTx(tx: DbOrTx, state: PreferenceSyncState, id: string): void {
    const members = tx
      .select({ id: assistantTable.id })
      .from(assistantTable)
      .where(eq(assistantTable.groupId, id))
      .all()
    for (const member of members) {
      const key = `assistant/${member.id}` as const
      if (!Object.hasOwn(state.deferredAssistantGroups, key)) state.deferredAssistantGroups[key] = id
    }
  }

  private removePendingGroupOrderId(state: PreferenceSyncState, id: string): void {
    const key = 'group_order/assistant'
    const order = state.pending[key]
    if (!order || !isGroupOrderSyncRecord(order.preference)) return
    const remaining = order.preference.value.filter((groupId) => groupId !== id)
    if (remaining.length < 2) delete state.pending[key]
    else order.preference.value = remaining
  }

  applySyncedGroupOrderTx(tx: DbOrTx, state: PreferenceSyncState): string[] {
    if (state.assistantGroupOrder.length < 2) return []
    const ids = new Set(state.assistantGroupOrder)
    const slots = this.listGroupRows(tx, 'assistant').filter(
      ({ id }) => ids.has(id) && state.assistantGroups[`group/${id}`]?.status === 'linked'
    )
    const rowsById = new Map(slots.map((row) => [row.id, row]))
    const ordered = state.assistantGroupOrder.flatMap((id) => rowsById.get(id) ?? [])
    const changed: string[] = []
    for (const [index, row] of ordered.entries()) {
      const orderKey = slots[index].orderKey
      if (row.orderKey === orderKey) continue
      tx.update(groupTable).set({ orderKey }).where(eq(groupTable.id, row.id)).run()
      changed.push(row.id)
    }
    return changed
  }

  private get db() {
    return application.get('DbService').getDb()
  }

  /**
   * List groups for a given entityType, ordered by orderKey ASC.
   */
  listByEntityType(entityType: EntityType): Group[] {
    return this.listGroupRows(this.db, entityType).map(rowToGroup)
  }

  private listGroupRows(tx: DbOrTx, entityType: EntityType): GroupRow[] {
    return tx
      .select()
      .from(groupTable)
      .where(eq(groupTable.entityType, entityType))
      .orderBy(asc(groupTable.orderKey), asc(groupTable.id))
      .all()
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
      .where(and(eq(groupTable.entityType, entityType), eq(groupTable.name, name)))
      .orderBy(asc(groupTable.orderKey), asc(groupTable.id))
      .limit(1)
      .all()

    if (existing) {
      return rowToGroup(existing)
    }

    return rowToGroup(this.createGroupTx(tx, entityType, name))
  }

  /**
   * Create a new group. The new row is appended to the end of its entityType
   * bucket with a fresh fractional-indexing orderKey.
   */
  create(dto: CreateGroupDto): Group {
    const row = withSqliteErrors(
      () => application.get('DbService').withWriteTx((tx) => this.createGroupTx(tx, dto.entityType, dto.name)),
      defaultHandlersFor('Group', dto.name)
    )

    const mapped = rowToGroup(row)
    notifyGroupChange(mapped.entityType, [mapped.id], 'membership')
    logger.info('Created group', { id: mapped.id, entityType: mapped.entityType })
    return mapped
  }

  /**
   * Insert a group with a caller-supplied id inside the caller's write transaction.
   *
   * Publication belongs to the outer operation: a composite write composes the group effects with its
   * own and broadcasts once after commit.
   */
  insertWithIdTx(tx: DbOrTx, dto: { id: string; entityType: EntityType; name: string }): Group {
    const inserted = insertWithOrderKey(
      tx,
      groupTable,
      { id: dto.id, entityType: dto.entityType, name: dto.name },
      { pkColumn: groupTable.id, scope: eq(groupTable.entityType, dto.entityType) }
    )
    return rowToGroup(inserted as GroupRow)
  }

  /**
   * Rename a group inside the caller's write transaction and return the stored row, so the caller sees
   * the persisted name and updatedAt. Publication belongs to the outer operation.
   */
  renameTx(tx: DbOrTx, id: string, name: string): Group {
    const [row] = tx.update(groupTable).set({ name }).where(eq(groupTable.id, id)).returning().all()
    if (!row) throw DataApiErrorFactory.notFound('Group', id)
    return rowToGroup(row)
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

    const row = withSqliteErrors(
      () =>
        application.get('DbService').withWriteTx((tx) => {
          const [updated] = tx.update(groupTable).set(updates).where(eq(groupTable.id, id)).returning().all()
          if (updated) this.enqueueGroupSyncTx(tx, updated, true)
          return updated
        }),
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

  /**
   * Delete a group.
   */
  delete(id: string): void {
    const { group, affectedMemberIds } = application.get('DbService').withWriteTx((tx) => {
      const existing = this.findByIdTx(tx, id)
      if (!existing) throw DataApiErrorFactory.notFound('Group', id)
      let memberIds: string[] = []
      if (existing.entityType === 'knowledge') {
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
      if (this.syncBinding && existing.entityType === 'assistant') {
        const state = readPreferenceSyncState(tx, this.syncBinding)
        const key = `group/${id}` as const
        const group = state.assistantGroups[key]
        if (group && isSyncEntityTracked(group.status)) {
          const revision = state.revisions[key] ?? 0
          state.assistantGroups[key] = { ...group, status: 'removed' }
          if (revision || state.frozen?.preference.key === key) {
            const record = syncGroup.parse({ key, value: { ...group.value, deleted: true } })
            state.pending[key] = { baseRevision: revision, preference: record }
            this.rememberGroupMembersTx(tx, state, id)
          } else {
            delete state.pending[key]
            discardLocalAssistantGroupReferences(state, id)
            state.assistantGroupOrder = state.assistantGroupOrder.filter((groupId) => groupId !== id)
          }
          this.removePendingGroupOrderId(state, id)
          writePreferenceSyncState(tx, state)
        }
      }
      tx.delete(groupTable).where(eq(groupTable.id, id)).run()
      return { group: existing, affectedMemberIds: memberIds }
    })

    notifyGroupChange(group.entityType, [id], 'membership', true, affectedMemberIds)
    logger.info('Deleted group', { id })
  }

  /**
   * Move a single group relative to an anchor. Scope (entityType) is inferred
   * from the target row — callers do not pass scope.
   */
  reorder(id: string, anchor: OrderRequest): void {
    this.reorderBatch([{ id, anchor }])
  }

  /**
   * Apply a batch of moves atomically. `applyScopedMoves` rejects batches that
   * span multiple entityTypes with a VALIDATION_ERROR.
   */
  reorderBatch(moves: Array<{ id: string; anchor: OrderRequest }>): void {
    if (moves.length === 0) return
    const entityType = application.get('DbService').withWriteTx((tx) => {
      const type = this.findByIdTx(tx, moves[0].id)?.entityType
      const state = type === 'assistant' && this.syncBinding ? readPreferenceSyncState(tx, this.syncBinding) : undefined
      const before = state ? this.linkedGroupIds(tx, state) : []
      applyScopedMoves(tx, groupTable, moves, {
        pkColumn: groupTable.id,
        scopeColumn: groupTable.entityType
      })
      if (state) {
        const after = this.linkedGroupIds(tx, state)
        const record = syncGroupOrder.safeParse({ key: 'group_order/assistant', value: after })
        if (record.success && !isEqual(before, after)) {
          state.assistantGroupOrder = record.data.value
          delete state.conflicts[record.data.key]
          enqueueSyncRecord(state, record.data)
          writePreferenceSyncState(tx, state)
        }
      }
      return type
    })
    notifyGroupChange(
      entityType,
      moves.map((move) => move.id),
      'order'
    )
  }

  private linkedGroupIds(tx: DbOrTx, state: PreferenceSyncState): string[] {
    return this.listGroupRows(tx, 'assistant')
      .filter(({ id }) => state.assistantGroups[`group/${id}`]?.status === 'linked')
      .map(({ id }) => id)
  }
}

export const groupService = new GroupService()
