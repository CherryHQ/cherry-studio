/**
 * Prompt Service - handles prompt CRUD and ordering
 *
 * Invariants maintained by this service:
 * - Visibility: global prompts are available to every target; restricted prompts
 *   are available only through an explicit binding.
 * - Ordering: the prompt row owns catalog/global order; each binding owns its
 *   target-specific order. Callers never touch `orderKey` directly.
 */

import { createHash, randomUUID } from 'node:crypto'

import { and, asc, desc, eq, inArray, isNull, or, type SQL, sql } from 'drizzle-orm'
import { isEqual } from 'es-toolkit/compat'

import { application } from '@application'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import { agentTable } from '@data/db/schemas/agent'
import { appStateTable } from '@data/db/schemas/appState'
import { assistantTable } from '@data/db/schemas/assistant'
import {
  archivedPromptBindingTable,
  archivedPromptTable,
  promptBindingTable,
  promptTable
} from '@data/db/schemas/prompt'
import type { DbOrTx, DbType } from '@data/db/types'
import {
  discardPendingPromptBindingImports,
  enqueueSyncRecord,
  getSyncDefinitionLocalId,
  getSyncDefinitionWireId,
  getSyncPromptBindingIdentity,
  getSyncPromptTargetStatus,
  findFrozenSyncEdit,
  isPromptBindingSyncRecord,
  isPromptLifecycleSyncRecord,
  isPromptOrderSyncRecord,
  isPromptSyncRecord,
  isSyncEntityTracked,
  isSyncPromptBindingBlocked,
  type PreferenceSyncState,
  readPreferenceSyncState,
  type SyncPrompt,
  type SyncPromptBinding,
  type SyncPromptLifecycle,
  type SyncPromptOrder,
  syncPrompt,
  syncPromptBinding,
  syncPromptLifecycle,
  syncPromptOrder,
  writePreferenceSyncState
} from '@data/preferenceSyncState'
import { loggerService } from '@logger'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { OrderRequest } from '@shared/data/api/schemas/_endpointHelpers'
import type {
  ArchivedPromptSummary,
  CreatePromptDto,
  ListPromptsQuery,
  UpdatePromptDto
} from '@shared/data/api/schemas/prompts'
import type { DataApiDataChangeEffect } from '@shared/data/api/types'
import type {
  Prompt,
  PromptBindingRelation,
  PromptBindingTarget,
  PromptBindingTargetType
} from '@shared/data/types/prompt'
import { PromptContentSchema, PromptIdSchema, PromptTitleSchema } from '@shared/data/types/prompt'
import { IpcError } from '@shared/ipc/errors/IpcError'
import { preferenceSyncErrorCodes } from '@shared/ipc/errors/preferenceSync'
import type {
  PromptOrderSyncConflict,
  PromptSyncConflict,
  ResolvePromptOrderSyncConflict,
  ResolvePromptSyncConflict
} from '@shared/ipc/schemas/preferenceSync'

import { applyMoves, computeNewOrderKey, insertManyWithOrderKey, insertWithOrderKey } from './utils/orderKey'
import { nullsToUndefined, timestampToISO } from './utils/rowMappers'

const logger = loggerService.withContext('DataApi:PromptService')

type PromptRow = typeof promptTable.$inferSelect
type PromptBindingRow = typeof promptBindingTable.$inferSelect

function promptSyncRecord({ id, title, content, visibility }: PromptRow): SyncPrompt {
  return { key: `prompt/${id}`, value: { title, content, visibility } }
}

function pendingPromptPurge(state: PreferenceSyncState, key: SyncPrompt['key']): boolean {
  const record = state.pending[key]?.preference ?? findFrozenSyncEdit(state, key)?.preference
  return record !== undefined && isPromptLifecycleSyncRecord(record) && record.action === 'purge'
}

function promptBindingSyncKey(promptId: string, target: PromptBindingTarget): SyncPromptBinding['key'] {
  return `prompt_binding/${promptId}/${target.type}/${target.id}`
}

function promptOrderTarget(key: SyncPromptOrder['key']): PromptBindingTarget | undefined {
  if (key === 'prompt_order/catalog') return
  const [, type, id] = key.split('/') as [string, PromptBindingTarget['type'], string]
  return { type, id }
}

function localPromptTarget(state: PreferenceSyncState, target: PromptBindingTarget): PromptBindingTarget {
  return { ...target, id: getSyncDefinitionLocalId(state, target.type, target.id) }
}

function wirePromptTarget(state: PreferenceSyncState, target: PromptBindingTarget): PromptBindingTarget | undefined {
  const id = getSyncDefinitionWireId(state, target.type, target.id)
  return id ? { ...target, id } : undefined
}

function discardPendingBindingAdds(
  state: PreferenceSyncState,
  matches: (identity: ReturnType<typeof getSyncPromptBindingIdentity>) => boolean
): boolean {
  let changed = false
  for (const { preference } of Object.values(state.pending).filter((entry) => entry !== undefined)) {
    if (
      !isPromptBindingSyncRecord(preference) ||
      preference.value === null ||
      !matches(getSyncPromptBindingIdentity(preference.key))
    )
      continue
    delete state.pending[preference.key]
    changed = true
  }
  for (const binding of Object.values(state.deferredPromptBindings)) {
    if (
      !binding ||
      isSyncPromptBindingBlocked(state, binding.key) ||
      !matches(getSyncPromptBindingIdentity(binding.key))
    )
      continue
    delete state.deferredPromptBindings[binding.key]
    changed = true
  }
  return changed
}

function rowToPrompt(row: PromptRow): Prompt {
  const clean = nullsToUndefined(row)
  return {
    ...clean,
    createdAt: timestampToISO(row.createdAt),
    updatedAt: timestampToISO(row.updatedAt)
  }
}

/**
 * Extract any `before`/`after` id referenced by a set of anchors. Reorder
 * callers feed these into the existence pre-check so that a missing anchor
 * surfaces as `NOT_FOUND` from the handler, not a 500 from `applyMoves`.
 */
function collectAnchorIds(anchors: OrderRequest[]): string[] {
  const ids: string[] = []
  for (const anchor of anchors) {
    if ('before' in anchor) ids.push(anchor.before)
    if ('after' in anchor) ids.push(anchor.after)
  }
  return ids
}

function bindingTargetCondition(target: PromptBindingTarget): SQL {
  return and(eq(promptBindingTable.targetType, target.type), eq(promptBindingTable.targetId, target.id))!
}

function bindingTargetKey(target: PromptBindingTarget): string {
  return `${target.type}:${target.id}`
}

function bindingMembershipEffects(promptIds?: readonly string[], includePromptList = true): DataApiDataChangeEffect[] {
  const effects: DataApiDataChangeEffect[] = [
    { endpoint: '/prompt-bindings', kind: 'membership', entityIds: promptIds },
    { endpoint: '/prompt-bindings/:targetType/:targetId', kind: 'membership', entityIds: promptIds },
    { endpoint: '/prompts/:id/bindings', kind: 'membership' }
  ]
  if (includePromptList) {
    effects.unshift({ endpoint: '/prompts', kind: 'membership', entityIds: promptIds })
  }
  return effects
}

export class PromptService {
  private syncBinding?: string

  bindPromptSync(binding: string): () => void {
    if (this.syncBinding) throw new Error('Prompt sync is already bound')
    this.syncBinding = binding
    return () => {
      this.syncBinding = undefined
    }
  }

  private sharedOrderSlots(tx: DbOrTx, state: PreferenceSyncState, target?: PromptBindingTarget) {
    const hasSharedIdentity = (id: string) => {
      const key = `prompt/${id}` as const
      return (
        isSyncEntityTracked(state.prompts[key]) && (state.revisions[key] !== undefined || !state.localOnlyPrompts[key])
      )
    }
    if (!target) {
      return tx
        .select({ id: promptTable.id, orderKey: promptTable.orderKey, updatedAt: promptTable.updatedAt })
        .from(promptTable)
        .orderBy(asc(promptTable.orderKey), asc(promptTable.id))
        .all()
        .filter(({ id }) => hasSharedIdentity(id))
    }
    if (
      !isSyncEntityTracked(getSyncPromptTargetStatus(state, target.type, target.id)) ||
      !this.findBindingTargetTx(tx, localPromptTarget(state, target))
    )
      return []
    return tx
      .select({
        id: promptBindingTable.promptId,
        orderKey: promptBindingTable.orderKey,
        updatedAt: promptBindingTable.updatedAt
      })
      .from(promptBindingTable)
      .where(bindingTargetCondition(localPromptTarget(state, target)))
      .orderBy(asc(promptBindingTable.orderKey), asc(promptBindingTable.promptId))
      .all()
      .filter(({ id }) => {
        const key = promptBindingSyncKey(id, target)
        return hasSharedIdentity(id) && Boolean(state.linkedPromptBindings[key]) && !state.localPromptBindings[key]
      })
  }

  private captureOrderTx(tx: DbOrTx, apply: () => void, target?: PromptBindingTarget): void {
    if (!this.syncBinding) {
      apply()
      return
    }
    const state = readPreferenceSyncState(tx, this.syncBinding)
    const sharedTarget = target && wirePromptTarget(state, target)
    if (target && !sharedTarget) {
      apply()
      return
    }
    const before = this.sharedOrderSlots(tx, state, sharedTarget).map(({ id }) => id)
    apply()
    if (before.length < 2) return
    const value = this.sharedOrderSlots(tx, state, sharedTarget).map(({ id }) => id)
    if (isEqual(before, value)) return
    const record = syncPromptOrder.safeParse({
      key: sharedTarget ? `prompt_order/${sharedTarget.type}/${sharedTarget.id}` : 'prompt_order/catalog',
      value
    })
    if (!record.success) return
    delete state.conflicts[record.data.key]
    enqueueSyncRecord(state, record.data)
    writePreferenceSyncState(tx, state)
  }

  preparePromptOrderTx(tx: DbOrTx, state: PreferenceSyncState, record: SyncPromptOrder): SyncPromptOrder | undefined {
    const target = promptOrderTarget(record.key)
    const eligible = new Set(this.sharedOrderSlots(tx, state, target).map(({ id }) => id))
    const value = record.value.filter((id) => eligible.has(id))
    if (
      value.some((id) => {
        if (!state.revisions[`prompt/${id}`]) return true
        return target && !state.confirmedPromptBindings[promptBindingSyncKey(id, target)]
      })
    )
      return
    return { key: record.key, value }
  }

  applySyncedPromptOrdersTx(tx: DbOrTx, state: PreferenceSyncState) {
    const prompts: string[] = []
    const bindings: string[] = []
    for (const record of Object.values(state.promptOrders)) {
      if (!record || state.pending[record.key] || findFrozenSyncEdit(state, record.key)) continue
      const changed = this.applyPromptOrderTx(tx, state, record)
      prompts.push(...changed.prompts)
      bindings.push(...changed.bindings)
    }
    return { prompts, bindings }
  }

  private applyPromptOrderTx(tx: DbOrTx, state: PreferenceSyncState, record: SyncPromptOrder) {
    const target = promptOrderTarget(record.key)
    const prompts: string[] = []
    const bindings: string[] = []
    if (target && getSyncPromptTargetStatus(state, target.type, target.id) !== 'linked') return { prompts, bindings }
    const ids = new Set(record.value)
    const slots = this.sharedOrderSlots(tx, state, target).filter(
      ({ id }) =>
        ids.has(id) &&
        state.prompts[`prompt/${id}`] === 'linked' &&
        (!target || state.linkedPromptBindings[promptBindingSyncKey(id, target)] === true)
    )
    const byId = new Map(slots.map((row) => [row.id, row]))
    const ordered = record.value.flatMap((id) => byId.get(id) ?? [])
    for (const [index, row] of ordered.entries()) {
      const orderKey = slots[index].orderKey
      if (row.orderKey === orderKey) continue
      if (target) {
        tx.update(promptBindingTable)
          .set({ orderKey, updatedAt: row.updatedAt })
          .where(and(eq(promptBindingTable.promptId, row.id), bindingTargetCondition(localPromptTarget(state, target))))
          .run()
        bindings.push(row.id)
      } else {
        tx.update(promptTable).set({ orderKey, updatedAt: row.updatedAt }).where(eq(promptTable.id, row.id)).run()
        prompts.push(row.id)
      }
    }
    return { prompts, bindings }
  }

  private enqueueBindingAddsTx(tx: DbOrTx, rows: readonly PromptBindingRow[]): void {
    if (!this.syncBinding) return
    const state = readPreferenceSyncState(tx, this.syncBinding)
    let changed = false
    for (const { promptId, targetType, targetId, orderKey } of rows) {
      const target = wirePromptTarget(state, { type: targetType, id: targetId })
      if (!target) continue
      const promptStatus = state.prompts[`prompt/${promptId}`]
      const targetStatus = getSyncPromptTargetStatus(state, target.type, target.id)
      if (!isSyncEntityTracked(promptStatus) || !isSyncEntityTracked(targetStatus)) continue
      const record = syncPromptBinding.safeParse({
        key: promptBindingSyncKey(promptId, target),
        value: { prompt_id: promptId, target_type: targetType, target_id: target.id, order_key: orderKey }
      })
      if (!record.success) continue
      const { key } = record.data
      // A deliberate rebind resolves a retained detach conflict on this device.
      delete state.conflicts[key]
      delete state.deferredPromptBindings[key]
      delete state.localPromptBindings[key]
      state.linkedPromptBindings[key] ??=
        promptStatus === 'importing' || targetStatus === 'importing' ? 'importing' : true
      enqueueSyncRecord(state, record.data)
      changed = true
    }
    if (changed) writePreferenceSyncState(tx, state)
  }

  private enqueueBindingDetachesTx(
    tx: DbOrTx,
    promptId: string,
    targets: readonly PromptBindingTarget[],
    retainPrompt = false
  ): void {
    if (!this.syncBinding || targets.length === 0) return
    const state = readPreferenceSyncState(tx, this.syncBinding)
    let changed = false
    for (const local of targets) {
      const target = wirePromptTarget(state, local)
      if (!target) continue
      const key = promptBindingSyncKey(promptId, target)
      if (
        state.linkedPromptBindings[key] === 'importing' &&
        discardPendingPromptBindingImports(
          state,
          (identity) =>
            identity.promptId === promptId && identity.targetId === target.id && identity.targetType === target.type,
          retainPrompt
        )
      ) {
        changed = true
        continue
      }
      if (!state.linkedPromptBindings[key]) {
        if (
          state.prompts[`prompt/${promptId}`] === 'linked' &&
          getSyncPromptTargetStatus(state, target.type, target.id) === 'linked'
        ) {
          state.localPromptBindings[key] = true
          delete state.deferredPromptBindings[key]
          changed = true
        }
        continue
      }
      const frozen = state.frozen?.preference.key === key ? state.frozen.preference : undefined
      delete state.conflicts[key]
      delete state.deferredPromptBindings[key]
      if (state.confirmedPromptBindings[key] || (frozen && frozen.value !== null)) {
        enqueueSyncRecord(state, { key, value: null })
      } else {
        // An attach that never left this device needs no remote tombstone.
        delete state.pending[key]
      }
      changed = true
    }
    if (changed) writePreferenceSyncState(tx, state)
  }

  applyPromptBindingSyncTx(tx: DbOrTx, state: PreferenceSyncState, record: SyncPromptBinding): string | undefined {
    const { key, value } = record
    const { promptId, targetType, targetId } = getSyncPromptBindingIdentity(key)
    const target = localPromptTarget(state, { type: targetType, id: targetId })
    const scope = bindingTargetCondition(target)
    const condition = and(eq(promptBindingTable.promptId, promptId), scope)
    const promptStatus = state.prompts[`prompt/${promptId}`]
    if (promptStatus !== 'removed' && isSyncPromptBindingBlocked(state, key)) {
      if (value) state.deferredPromptBindings[key] = record
      else delete state.deferredPromptBindings[key]
      return
    }
    if (state.localPromptBindings[key]) {
      delete state.deferredPromptBindings[key]
      return
    }
    if (value === null) {
      delete state.deferredPromptBindings[key]
      if (state.linkedPromptBindings[key] !== true) return
      const active = tx.delete(promptBindingTable).where(condition).run().changes
      const archived = tx
        .delete(archivedPromptBindingTable)
        .where(
          and(
            eq(archivedPromptBindingTable.promptId, promptId),
            eq(archivedPromptBindingTable.targetType, targetType),
            eq(archivedPromptBindingTable.targetId, target.id)
          )
        )
        .run().changes
      return active || archived ? promptId : undefined
    }

    const targetStatus = getSyncPromptTargetStatus(state, targetType, targetId)
    if (promptStatus === 'removed') {
      delete state.deferredPromptBindings[key]
      return
    }
    if (!promptStatus || !targetStatus || promptStatus === 'importing' || targetStatus === 'importing') {
      state.deferredPromptBindings[key] = record
      return
    }
    if (state.deletedPrompts[`prompt/${promptId}`] !== undefined) {
      state.deferredPromptBindings[key] = record
      return
    }

    const prompt = tx
      .select({ visibility: promptTable.visibility })
      .from(promptTable)
      .where(eq(promptTable.id, promptId))
      .get()
    if (!prompt || !this.findBindingTargetTx(tx, target)) {
      delete state.deferredPromptBindings[key]
      return
    }
    if (prompt.visibility !== 'restricted') {
      state.deferredPromptBindings[key] = record
      return
    }
    delete state.deferredPromptBindings[key]
    const existing = tx.select({ id: promptBindingTable.promptId }).from(promptBindingTable).where(condition).get()
    if (existing) {
      if (!state.linkedPromptBindings[key]) state.localPromptBindings[key] = true
      return
    }
    insertWithOrderKey(
      tx,
      promptBindingTable,
      { promptId, targetType, targetId: target.id },
      {
        pkColumn: promptBindingTable.promptId,
        scope
      }
    )
    state.linkedPromptBindings[key] = true
    return promptId
  }

  projectAliasedDefinitionBindingsTx(
    tx: DbOrTx,
    state: PreferenceSyncState,
    kind: 'agent' | 'assistant',
    wireId: string
  ) {
    const changed: string[] = []
    for (const [key, attached] of Object.entries(state.confirmedPromptBindings) as [
      SyncPromptBinding['key'],
      boolean
    ][]) {
      const { promptId, targetType, targetId } = getSyncPromptBindingIdentity(key)
      if (targetType !== kind || targetId !== wireId) continue
      delete state.localPromptBindings[key]
      if (!attached || !state.revisions[key]) continue
      // Older readers retained the membership even when dropping the deferred binding payload.
      const record = state.deferredPromptBindings[key] ?? {
        key,
        value: { prompt_id: promptId, target_type: targetType, target_id: targetId, order_key: 'a0' }
      }
      const id = this.applyPromptBindingSyncTx(tx, state, record)
      if (id) changed.push(id)
    }
    return changed
  }

  canPublishPromptBindingTx(tx: DbOrTx, state: PreferenceSyncState, record: SyncPromptBinding): boolean {
    if (record.value === null) return true
    const { prompt_id: promptId, target_type: type, target_id: id } = record.value
    const promptKey = `prompt/${promptId}` as const
    return Boolean(
      state.revisions[promptKey] &&
      state.prompts[promptKey] === 'linked' &&
      state.deletedPrompts[promptKey] === undefined &&
      !state.conflicts[promptKey] &&
      !state.localOnlyPrompts[promptKey] &&
      this.isPromptBindingTargetReadyTx(tx, state, promptId, { type, id })
    )
  }

  hasReadyPromptImportTargetTx(tx: DbOrTx, state: PreferenceSyncState, prompt: SyncPrompt): boolean {
    const promptId = prompt.key.slice('prompt/'.length)
    return Object.values(state.pending).some((entry) => {
      const record = entry?.preference
      if (!record || !isPromptBindingSyncRecord(record) || record.value?.prompt_id !== promptId) return false
      return this.isPromptBindingTargetReadyTx(tx, state, promptId, {
        type: record.value.target_type,
        id: record.value.target_id
      })
    })
  }

  private isPromptBindingTargetReadyTx(
    tx: DbOrTx,
    state: PreferenceSyncState,
    promptId: string,
    target: PromptBindingTarget
  ): boolean {
    const { type, id } = target
    const targetKey = `${type}/${id}` as const
    return Boolean(
      state.revisions[targetKey] &&
      getSyncPromptTargetStatus(state, target.type, target.id) === 'linked' &&
      !state.conflicts[targetKey] &&
      this.findBindingTargetTx(tx, localPromptTarget(state, target)) &&
      tx
        .select({ id: promptBindingTable.promptId })
        .from(promptBindingTable)
        .innerJoin(promptTable, eq(promptTable.id, promptBindingTable.promptId))
        .where(
          and(
            eq(promptBindingTable.promptId, promptId),
            bindingTargetCondition(localPromptTarget(state, target)),
            eq(promptTable.visibility, 'restricted')
          )
        )
        .get()
    )
  }

  listPromptImportCandidatesTx(tx: DbOrTx, state: PreferenceSyncState, targetsToImport: ReadonlySet<string>) {
    const newPrompts = tx
      .select()
      .from(promptTable)
      .orderBy(asc(promptTable.orderKey))
      .all()
      .flatMap((row) => {
        const record = promptSyncRecord(row)
        return !state.prompts[record.key] && !state.revisions[record.key] && syncPrompt.safeParse(record).success
          ? [record]
          : []
      })
    const restricted = new Set(
      newPrompts.filter(({ value }) => value.visibility === 'restricted').map(({ key }) => key)
    )
    const bindings = tx
      .select({
        promptId: promptBindingTable.promptId,
        targetType: promptBindingTable.targetType,
        targetId: promptBindingTable.targetId,
        orderKey: promptBindingTable.orderKey
      })
      .from(promptBindingTable)
      .innerJoin(promptTable, eq(promptTable.id, promptBindingTable.promptId))
      .where(eq(promptTable.visibility, 'restricted'))
      .orderBy(asc(promptBindingTable.orderKey))
      .all()
      .flatMap(({ promptId, targetType, targetId, orderKey }) => {
        const promptKey = `prompt/${promptId}` as const
        const target = wirePromptTarget(state, { type: targetType, id: targetId })
        if (!target) return []
        const targetKey = `${targetType}/${target.id}` as const
        const key = promptBindingSyncKey(promptId, target)
        if (state.revisions[key] || state.linkedPromptBindings[key] || state.localPromptBindings[key]) return []
        if (
          state.conflicts[promptKey] ||
          state.conflicts[targetKey] ||
          state.localOnlyPrompts[promptKey] ||
          (!restricted.has(promptKey) && !isSyncEntityTracked(state.prompts[promptKey]))
        )
          return []
        if (
          !targetsToImport.has(targetKey) &&
          (!isSyncEntityTracked(getSyncPromptTargetStatus(state, target.type, target.id)) ||
            !this.findBindingTargetTx(tx, localPromptTarget(state, target)))
        )
          return []
        const record = syncPromptBinding.safeParse({
          key,
          value: { prompt_id: promptId, target_type: targetType, target_id: target.id, order_key: orderKey }
        })
        return record.success ? [record.data] : []
      })
    const bound = new Set(bindings.flatMap(({ value }) => (value ? [`prompt/${value.prompt_id}`] : [])))
    return { prompts: newPrompts.filter(({ key, value }) => value.visibility === 'global' || bound.has(key)), bindings }
  }

  enqueuePromptImport(
    state: PreferenceSyncState,
    candidates: ReturnType<PromptService['listPromptImportCandidatesTx']>
  ): void {
    for (const prompt of candidates.prompts) {
      state.prompts[prompt.key] = 'importing'
      enqueueSyncRecord(state, prompt)
    }
    for (const binding of candidates.bindings) {
      state.linkedPromptBindings[binding.key] = 'importing'
      enqueueSyncRecord(state, binding)
    }
  }

  notifySyncedPromptBindingsChanged(ids: readonly string[]): void {
    if (ids.length > 0) notifyDataApiDataChange(bindingMembershipEffects([...new Set(ids)]))
  }

  private enqueuePromptsSyncTx(tx: DbOrTx, rows: readonly PromptRow[], updating = false): void {
    if (!this.syncBinding) return
    const state = readPreferenceSyncState(tx, this.syncBinding)
    let changed = false
    for (const row of rows) {
      if (!PromptIdSchema.safeParse(row.id).success) continue
      const record = promptSyncRecord(row)
      const { key, value } = record
      const collision = state.conflicts[key]
      if (updating && state.prompts[key] === 'blocked' && collision) {
        state.conflicts[key] = { ...collision, local: record }
        changed = true
        continue
      }
      if (updating ? !isSyncEntityTracked(state.prompts[key]) : state.prompts[key] !== undefined) continue
      state.prompts[key] ??= 'linked'
      changed = true
      const conflict = state.conflicts[key]
      const deleted = state.deletedPrompts[key]
      if (deleted !== undefined) {
        state.localOnlyPrompts[key] = record
        const restore = syncPromptLifecycle.safeParse({ key, value, action: 'restore', restoreRevision: deleted })
        if (restore.success && !findFrozenSyncEdit(state, key))
          state.pending[key] = { preference: restore.data, baseRevision: deleted }
        continue
      }
      if (!syncPrompt.safeParse(record).success) {
        // Keep the latest local text even if it cannot fit in a sync envelope.
        state.localOnlyPrompts[key] = record
        delete state.pending[key]
        if (conflict) state.conflicts[key] = { ...conflict, local: record }
      } else {
        delete state.localOnlyPrompts[key]
        if (conflict && isEqual(conflict.remote.value, value)) {
          delete state.conflicts[key]
        } else {
          // Publish queued detaches before widening this prompt's visibility.
          if (value.visibility === 'global') delete state.pending[key]
          enqueueSyncRecord(state, record)
        }
      }
    }
    if (changed) writePreferenceSyncState(tx, state)
  }

  applyPromptSyncTx(tx: DbOrTx, state: PreferenceSyncState, record: SyncPrompt): string | undefined {
    const { key, value } = record
    if (state.prompts[key] === 'removed') return
    const id = key.slice('prompt/'.length)
    const existing = tx.select().from(promptTable).where(eq(promptTable.id, id)).get()
    const membership = state.prompts[key]
    if (!existing) {
      const archived = tx.select().from(archivedPromptTable).where(eq(archivedPromptTable.id, id)).get()
      if (archived && membership !== 'linked') {
        state.prompts[key] = 'blocked'
        state.conflicts[key] = { local: promptSyncRecord(archived), remote: record }
        return
      }
      if (membership || archived) return
      insertWithOrderKey(tx, promptTable, { id, ...value }, { pkColumn: promptTable.id })
      state.prompts[key] = 'linked'
      return id
    }

    // A visibility change cannot discard target associations on this device.
    const hasLocalBindings =
      existing.visibility === 'restricted' &&
      value.visibility === 'global' &&
      tx
        .select({ id: promptBindingTable.promptId })
        .from(promptBindingTable)
        .where(eq(promptBindingTable.promptId, id))
        .get()
    if (membership !== 'linked' || hasLocalBindings) {
      if (membership !== 'linked') state.prompts[key] = 'blocked'
      state.conflicts[key] = { local: promptSyncRecord(existing), remote: record }
      return
    }
    tx.update(promptTable).set(value).where(eq(promptTable.id, id)).run()
    return id
  }

  applyPromptLifecycleSyncTx(tx: DbOrTx, state: PreferenceSyncState, record: SyncPromptLifecycle): string | undefined {
    const id = record.key.slice('prompt/'.length)
    if (record.action === 'purge') {
      const draft = state.localOnlyPrompts[record.key]
      delete state.localOnlyPrompts[record.key]
      if (draft) this.keepPromptDraftTx(tx, id, draft, true)
      this.purgePromptRowsTx(tx, id)
      return id
    }
    if (record.action === 'delete') {
      if (state.prompts[record.key] !== 'linked') return
      const row = tx.select().from(promptTable).where(eq(promptTable.id, id)).get()
      if (!row) return
      this.archivePromptTx(tx, row)
      return id
    }
    if (state.prompts[record.key] !== 'linked')
      return this.applyPromptSyncTx(tx, state, { key: record.key, value: record.value })

    const archived = tx.select().from(archivedPromptTable).where(eq(archivedPromptTable.id, id)).get()
    const existing = tx.select().from(promptTable).where(eq(promptTable.id, id)).get()
    const pending = state.pending[record.key]?.preference
    const local = state.conflicts[record.key]?.local ?? pending
    if (archived && !existing) {
      if (
        archived.visibility === 'restricted' &&
        record.value.visibility === 'global' &&
        tx
          .select({ id: archivedPromptBindingTable.promptId })
          .from(archivedPromptBindingTable)
          .where(eq(archivedPromptBindingTable.promptId, id))
          .get()
      ) {
        state.conflicts[record.key] = {
          local: promptSyncRecord(archived),
          remote: { key: record.key, value: record.value }
        }
      }
      const preserved = state.conflicts[record.key]?.local ?? pending
      this.restorePromptTx(tx, archived, preserved && isPromptSyncRecord(preserved) ? preserved.value : record.value)
    } else if (existing) {
      if (local && isPromptSyncRecord(local)) return id
      return this.applyPromptSyncTx(tx, state, { key: record.key, value: record.value })
    } else {
      insertWithOrderKey(tx, promptTable, { id, ...record.value }, { pkColumn: promptTable.id })
    }
    state.prompts[record.key] = 'linked'
    return id
  }

  notifySyncedPromptsChanged(ids: readonly string[]): void {
    if (ids.length === 0) return
    const entityIds = [...new Set(ids)]
    notifyDataApiDataChange([
      ...bindingMembershipEffects(entityIds),
      { endpoint: '/prompts/:id', entityIds },
      { endpoint: '/prompts/archived', kind: 'membership', entityIds }
    ])
  }

  private get db() {
    return application.get('DbService').getDb()
  }

  list(query: ListPromptsQuery = {}): Prompt[] {
    // Canonical API order follows the persisted fractional order keys.
    const conditions: SQL[] = []
    if (query.search) {
      const pattern = `%${query.search.replace(/[\\%_]/g, '\\$&')}%`
      const titleMatch = sql`${promptTable.title} LIKE ${pattern} ESCAPE '\\'`
      const contentMatch = sql`${promptTable.content} LIKE ${pattern} ESCAPE '\\'`
      const searchClause = or(titleMatch, contentMatch)
      if (searchClause) conditions.push(searchClause)
    }
    if ('visibility' in query && query.visibility) {
      conditions.push(eq(promptTable.visibility, query.visibility))
    }

    if ('targetType' in query) {
      const target = { type: query.targetType, id: query.targetId }
      const boundPrompts = this.listBoundToTargetMatching(target, conditions)
      if (!query.includeGlobal) return boundPrompts

      const globalRows = this.db
        .select()
        .from(promptTable)
        .where(and(...conditions, eq(promptTable.visibility, 'global')))
        .orderBy(asc(promptTable.orderKey))
        .all()
      return [...boundPrompts, ...globalRows.map(rowToPrompt)]
    }

    const whereClause = conditions.length > 0 ? and(...conditions) : undefined
    const rows = this.db.select().from(promptTable).where(whereClause).orderBy(asc(promptTable.orderKey)).all()
    return rows.map(rowToPrompt)
  }

  listBindingRelations(): PromptBindingRelation[] {
    return this.db
      .select({
        promptId: promptBindingTable.promptId,
        targetType: promptBindingTable.targetType,
        targetId: promptBindingTable.targetId
      })
      .from(promptBindingTable)
      .orderBy(asc(promptBindingTable.targetType), asc(promptBindingTable.targetId), asc(promptBindingTable.promptId))
      .all()
  }

  listBoundToTarget(target: PromptBindingTarget): Prompt[] {
    return this.listBoundToTargetMatching(target, [])
  }

  private listBoundToTargetMatching(target: PromptBindingTarget, conditions: SQL[]): Prompt[] {
    const rows = this.db
      .select({ prompt: promptTable })
      .from(promptBindingTable)
      .innerJoin(promptTable, eq(promptBindingTable.promptId, promptTable.id))
      .where(and(...conditions, eq(promptTable.visibility, 'restricted'), bindingTargetCondition(target)))
      .orderBy(asc(promptBindingTable.orderKey))
      .all()
    return rows.map((row) => rowToPrompt(row.prompt))
  }

  listBindings(promptId: string): PromptBindingTarget[] {
    this.getById(promptId)
    return this.listBindingsTx(this.db, promptId)
  }

  private listBindingsTx(tx: Pick<DbType, 'select'>, promptId: string): PromptBindingTarget[] {
    const rows = tx
      .select({ type: promptBindingTable.targetType, id: promptBindingTable.targetId })
      .from(promptBindingTable)
      .where(eq(promptBindingTable.promptId, promptId))
      .orderBy(asc(promptBindingTable.targetType), asc(promptBindingTable.targetId))
      .all()
    return rows.map((row) =>
      row.type === 'assistant' ? { type: 'assistant', id: row.id } : { type: 'agent', id: row.id }
    )
  }

  createRestrictedForTargetTx(
    tx: DbOrTx,
    target: PromptBindingTarget,
    phrases: ReadonlyArray<{ title: string; content: string }>
  ): string[] {
    if (phrases.length === 0) return []
    this.assertBindingTargetExistsTx(tx, target)

    const promptValues = phrases.map((phrase) => ({
      title: PromptTitleSchema.parse(phrase.title),
      content: PromptContentSchema.parse(phrase.content),
      visibility: 'restricted' as const
    }))
    const prompts = insertManyWithOrderKey(tx, promptTable, promptValues, { pkColumn: promptTable.id }) as Array<
      typeof promptTable.$inferSelect
    >
    const bindings = insertManyWithOrderKey(
      tx,
      promptBindingTable,
      prompts.map((prompt) => ({ promptId: prompt.id, targetType: target.type, targetId: target.id })),
      { pkColumn: promptBindingTable.promptId, scope: bindingTargetCondition(target) }
    ) as PromptBindingRow[]
    this.enqueuePromptsSyncTx(tx, prompts)
    this.enqueueBindingAddsTx(tx, bindings)
    return prompts.map((prompt) => prompt.id)
  }

  cloneBindingsForTargetTx(tx: DbOrTx, source: PromptBindingTarget, target: PromptBindingTarget): string[] {
    const bindings = tx
      .select({ promptId: promptBindingTable.promptId })
      .from(promptBindingTable)
      .where(bindingTargetCondition(source))
      .orderBy(asc(promptBindingTable.orderKey))
      .all()
    if (bindings.length === 0) return []

    this.assertBindingTargetExistsTx(tx, target)
    const cloned = insertManyWithOrderKey(
      tx,
      promptBindingTable,
      bindings.map((binding) => ({
        promptId: binding.promptId,
        targetType: target.type,
        targetId: target.id
      })),
      { pkColumn: promptBindingTable.promptId, scope: bindingTargetCondition(target) }
    ) as PromptBindingRow[]
    this.enqueueBindingAddsTx(tx, cloned)
    return bindings.map((binding) => binding.promptId)
  }

  getById(id: string): Prompt {
    const [row] = this.db.select().from(promptTable).where(eq(promptTable.id, id)).limit(1).all()
    if (!row) {
      throw DataApiErrorFactory.notFound('Prompt', id)
    }
    return rowToPrompt(row)
  }

  create(dto: CreatePromptDto): Prompt {
    const prompt = application.get('DbService').withWriteTx((tx) => {
      if (dto.bindingTarget) {
        if (dto.visibility !== 'restricted') {
          throw DataApiErrorFactory.invalidOperation(
            'create prompt binding',
            'global prompts are already available to every target'
          )
        }
        this.assertBindingTargetExistsTx(tx, dto.bindingTarget)
      }

      const inserted = insertWithOrderKey(
        tx,
        promptTable,
        {
          title: dto.title,
          content: dto.content,
          visibility: dto.visibility
        },
        { pkColumn: promptTable.id }
      )
      const row = inserted as typeof promptTable.$inferSelect
      this.enqueuePromptsSyncTx(tx, [row])

      if (dto.bindingTarget) {
        const binding = insertWithOrderKey(
          tx,
          promptBindingTable,
          {
            promptId: row.id,
            targetType: dto.bindingTarget.type,
            targetId: dto.bindingTarget.id
          },
          {
            pkColumn: promptBindingTable.promptId,
            scope: bindingTargetCondition(dto.bindingTarget)
          }
        ) as PromptBindingRow
        this.enqueueBindingAddsTx(tx, [binding])
      }

      logger.info('Created prompt', { id: row.id, bindingTarget: dto.bindingTarget })
      return rowToPrompt(row)
    })
    const effects: DataApiDataChangeEffect[] = [
      { endpoint: '/prompts', kind: 'membership', entityIds: [prompt.id] },
      { endpoint: '/prompts/:id', entityIds: [prompt.id] }
    ]
    if (dto.bindingTarget) effects.push(...bindingMembershipEffects([prompt.id], false))
    notifyDataApiDataChange(effects)
    return prompt
  }

  bindToTarget(promptId: string, target: PromptBindingTarget): void {
    const changed = application.get('DbService').withWriteTx((tx) => {
      this.assertPromptIsRestrictedTx(tx, promptId, 'bind prompt')
      this.assertBindingTargetExistsTx(tx, target)
      const targetScope = bindingTargetCondition(target)
      const existing = tx
        .select({ promptId: promptBindingTable.promptId })
        .from(promptBindingTable)
        .where(and(eq(promptBindingTable.promptId, promptId), targetScope))
        .limit(1)
        .get()
      if (existing) return false

      const row = insertWithOrderKey(
        tx,
        promptBindingTable,
        { promptId, targetType: target.type, targetId: target.id },
        { pkColumn: promptBindingTable.promptId, scope: targetScope }
      ) as PromptBindingRow
      this.enqueueBindingAddsTx(tx, [row])
      return true
    })
    if (!changed) return
    logger.info('Bound prompt to target', { promptId, target })
    notifyDataApiDataChange(bindingMembershipEffects([promptId]))
  }

  unbindFromTarget(promptId: string, target: PromptBindingTarget): void {
    const changed = application.get('DbService').withWriteTx((tx) => {
      this.assertPromptIsRestrictedTx(tx, promptId, 'unbind prompt')
      const result = tx
        .delete(promptBindingTable)
        .where(
          and(
            eq(promptBindingTable.promptId, promptId),
            eq(promptBindingTable.targetType, target.type),
            eq(promptBindingTable.targetId, target.id)
          )
        )
        .run()
      if (result.changes) this.enqueueBindingDetachesTx(tx, promptId, [target])
      return result.changes > 0
    })
    if (!changed) return
    logger.info('Unbound prompt from target', { promptId, target })
    notifyDataApiDataChange(bindingMembershipEffects([promptId]))
  }

  purgeForTargetTx(tx: DbOrTx, targetType: PromptBindingTargetType, targetId: string): void {
    this.purgeForTargetsTx(tx, targetType, [targetId])
  }

  /** Bulk form for retention purges — bindings are polymorphic, so no FK reclaims them. */
  purgeForTargetsTx(tx: DbOrTx, targetType: PromptBindingTargetType, targetIds: string[]): void {
    if (targetIds.length === 0) return
    tx.delete(promptBindingTable)
      .where(and(eq(promptBindingTable.targetType, targetType), inArray(promptBindingTable.targetId, targetIds)))
      .run()
    tx.delete(archivedPromptBindingTable)
      .where(
        and(
          eq(archivedPromptBindingTable.targetType, targetType),
          inArray(archivedPromptBindingTable.targetId, targetIds)
        )
      )
      .run()
    if (this.syncBinding) {
      const state = readPreferenceSyncState(tx, this.syncBinding)
      const targets = new Set(
        targetIds.flatMap((id) => {
          const wireId = getSyncDefinitionWireId(state, targetType, id)
          return wireId ? [wireId] : []
        })
      )
      const matches = (identity: ReturnType<typeof getSyncPromptBindingIdentity>) =>
        identity.targetType === targetType && targets.has(identity.targetId)
      const importsDiscarded = discardPendingPromptBindingImports(state, matches)
      if (discardPendingBindingAdds(state, matches) || importsDiscarded) writePreferenceSyncState(tx, state)
    }
    logger.info('Purged prompt bindings for targets', { targetType, count: targetIds.length })
  }

  update(id: string, dto: UpdatePromptDto): Prompt {
    const { prompt, clearedBindings } = application.get('DbService').withWriteTx((tx) => {
      const existing = tx.select().from(promptTable).where(eq(promptTable.id, id)).limit(1).get()
      if (!existing) {
        throw DataApiErrorFactory.notFound('Prompt', id)
      }

      const isMakingGlobal = existing.visibility === 'restricted' && dto.visibility === 'global'
      if (isMakingGlobal) {
        const actualBindings = this.listBindingsTx(tx, id)
        const expectedKeys = dto.expectedBindings?.map(bindingTargetKey).sort()
        const actualKeys = actualBindings.map(bindingTargetKey).sort()
        const hasExactSnapshot =
          expectedKeys !== undefined &&
          expectedKeys.length === actualKeys.length &&
          expectedKeys.every((key, index) => key === actualKeys[index])

        if (
          (actualKeys.length > 0 && expectedKeys === undefined) ||
          (expectedKeys !== undefined && !hasExactSnapshot)
        ) {
          throw DataApiErrorFactory.concurrentModification('Prompt bindings', id)
        }
      }

      const updates: Partial<typeof promptTable.$inferInsert> = {}
      if (dto.title !== undefined) updates.title = dto.title
      if (dto.content !== undefined) updates.content = dto.content
      if (dto.visibility !== undefined) updates.visibility = dto.visibility

      tx.update(promptTable).set(updates).where(eq(promptTable.id, id)).run()
      let clearedBindings = false
      if (isMakingGlobal) {
        this.enqueueBindingDetachesTx(tx, id, this.listBindingsTx(tx, id), true)
        clearedBindings = tx.delete(promptBindingTable).where(eq(promptBindingTable.promptId, id)).run().changes > 0
      }

      const [row] = tx.select().from(promptTable).where(eq(promptTable.id, id)).limit(1).all()
      if (!row) {
        throw DataApiErrorFactory.notFound('Prompt', id)
      }

      if (existing.title !== row.title || existing.content !== row.content || existing.visibility !== row.visibility)
        this.enqueuePromptsSyncTx(tx, [row], true)
      logger.info('Updated prompt', { id, changes: Object.keys(dto) })
      return { prompt: rowToPrompt(row), clearedBindings }
    })
    const effects: DataApiDataChangeEffect[] = [
      { endpoint: '/prompts', kind: 'projection', entityIds: [id] },
      { endpoint: '/prompts', kind: 'membership', entityIds: [id] },
      { endpoint: '/prompts/:id', entityIds: [id] },
      { endpoint: '/prompt-bindings/:targetType/:targetId', kind: 'projection', entityIds: [id] }
    ]
    if (clearedBindings) effects.push(...bindingMembershipEffects([id], false))
    notifyDataApiDataChange(effects)
    return prompt
  }

  /** Move a single prompt relative to an anchor. */
  reorder(id: string, anchor: OrderRequest): void {
    this.reorderBatch([{ id, anchor }])
  }

  /** Apply a batch of moves atomically. */
  reorderBatch(moves: Array<{ id: string; anchor: OrderRequest }>): void {
    if (moves.length === 0) return
    application.get('DbService').withWriteTx((tx) => {
      this.assertPromptsExistTx(tx, [...moves.map((m) => m.id), ...collectAnchorIds(moves.map((m) => m.anchor))])
      this.captureOrderTx(tx, () => {
        applyMoves(tx, promptTable, moves, { pkColumn: promptTable.id })
      })
    })
    notifyDataApiDataChange([
      { endpoint: '/prompts', kind: 'order', dimension: 'orderKey', entityIds: moves.map((move) => move.id) }
    ])
  }

  reorderBinding(target: PromptBindingTarget, promptId: string, anchor: OrderRequest): void {
    this.reorderBindings(target, [{ id: promptId, anchor }])
  }

  reorderBindings(target: PromptBindingTarget, moves: Array<{ id: string; anchor: OrderRequest }>): void {
    if (moves.length === 0) return
    application.get('DbService').withWriteTx((tx) => {
      this.assertBindingTargetExistsTx(tx, target)
      this.captureOrderTx(
        tx,
        () => {
          applyMoves(tx, promptBindingTable, moves, {
            pkColumn: promptBindingTable.promptId,
            scope: bindingTargetCondition(target)
          })
        },
        target
      )
    })
    const promptIds = moves.map((move) => move.id)
    notifyDataApiDataChange([
      { endpoint: '/prompts', kind: 'order', dimension: 'orderKey', entityIds: promptIds },
      {
        endpoint: '/prompt-bindings/:targetType/:targetId',
        kind: 'order',
        dimension: 'orderKey',
        entityIds: promptIds
      }
    ])
  }

  notifyTargetBindingsChanged(): void {
    notifyDataApiDataChange(bindingMembershipEffects())
  }

  /** Pre-check that every id in a reorder exists; convert to NOT_FOUND otherwise. */
  private assertPromptsExistTx(tx: Pick<DbType, 'select'>, ids: string[]): void {
    const uniqueIds = Array.from(new Set(ids))
    const rows = tx
      .select({ id: promptTable.id })
      .from(promptTable)
      .where(inArray(promptTable.id, uniqueIds))
      .all() as Array<{ id: string }>
    if (rows.length === uniqueIds.length) return
    const found = new Set(rows.map((r) => r.id))
    const missing = uniqueIds.find((id) => !found.has(id)) ?? uniqueIds[0]
    throw DataApiErrorFactory.notFound('Prompt', missing)
  }

  private assertPromptIsRestrictedTx(tx: Pick<DbType, 'select'>, id: string, operation: string): void {
    const row = tx
      .select({ id: promptTable.id, visibility: promptTable.visibility })
      .from(promptTable)
      .where(eq(promptTable.id, id))
      .limit(1)
      .get()
    if (!row) {
      throw DataApiErrorFactory.notFound('Prompt', id)
    }
    if (row.visibility !== 'restricted') {
      throw DataApiErrorFactory.invalidOperation(operation, 'global prompts are already available to every target')
    }
  }

  private findBindingTargetTx(tx: Pick<DbType, 'select'>, target: PromptBindingTarget, includeArchived = false) {
    const table = target.type === 'assistant' ? assistantTable : agentTable
    return tx
      .select({ id: table.id, name: table.name })
      .from(table)
      .where(and(eq(table.id, target.id), includeArchived ? undefined : isNull(table.deletedAt)))
      .limit(1)
      .get()
  }

  private assertBindingTargetExistsTx(tx: Pick<DbType, 'select'>, target: PromptBindingTarget): void {
    if (!this.findBindingTargetTx(tx, target)) {
      throw DataApiErrorFactory.notFound(target.type === 'assistant' ? 'Assistant' : 'Agent', target.id)
    }
  }

  listSyncConflicts(state: PreferenceSyncState) {
    return Object.values(state.conflicts).flatMap((conflict) => {
      if (!conflict || !isPromptSyncRecord(conflict.local) || !isPromptSyncRecord(conflict.remote)) return []
      const status = state.prompts[conflict.local.key]
      if ((status !== 'linked' && status !== 'blocked') || state.deletedPrompts[conflict.local.key]) return []
      return [{ id: conflict.local.key.slice('prompt/'.length), title: conflict.local.value.title }]
    })
  }

  getSyncConflict(id: string): PromptSyncConflict | null {
    if (!this.syncBinding) return null
    return this.readSyncConflict(this.db, this.syncBinding, id)?.review ?? null
  }

  private readSyncConflict(tx: DbOrTx, binding: string, id: string) {
    const state = readPreferenceSyncState(tx, binding)
    const key = `prompt/${id}` as const
    const conflict = state.conflicts[key]
    const collision = state.prompts[key] === 'blocked'
    const revision = state.revisions[key]
    if (
      !revision ||
      !conflict ||
      (!collision && state.prompts[key] !== 'linked') ||
      state.deletedPrompts[key] ||
      state.pending[key] ||
      findFrozenSyncEdit(state, key) ||
      !isPromptSyncRecord(conflict.local) ||
      !isPromptSyncRecord(conflict.remote) ||
      conflict.local.key !== key ||
      conflict.remote.key !== key
    )
      return
    const active = tx.select().from(promptTable).where(eq(promptTable.id, id)).get()
    const archived = collision && tx.select().from(archivedPromptTable).where(eq(archivedPromptTable.id, id)).get()
    if (active && archived) return
    const row = active || archived
    if (!row) return
    const projected = promptSyncRecord(row).value
    const local = collision ? promptSyncRecord(row) : conflict.local
    const { remote } = conflict
    const localIsCurrent = isEqual(projected, local.value)
    if (!localIsCurrent && !isEqual(projected, remote.value)) return

    const bindings = archived
      ? tx
          .select()
          .from(archivedPromptBindingTable)
          .where(eq(archivedPromptBindingTable.promptId, id))
          .orderBy(asc(archivedPromptBindingTable.targetType), asc(archivedPromptBindingTable.targetId))
          .all()
          .map(({ targetType, targetId }) => ({ type: targetType, id: targetId }))
      : this.listBindingsTx(tx, id)
    const mayWiden =
      projected.visibility === 'restricted' &&
      (local.value.visibility === 'global' || remote.value.visibility === 'global')
    const clearsBindings = mayWiden && bindings.length > 0
    const frozenBindings = [state.frozen, ...Object.values(state.deferredBatches)]
    if (
      (mayWiden || collision) &&
      frozenBindings.some((edit) => {
        const record = edit?.preference
        return (
          record &&
          ((isPromptBindingSyncRecord(record) && getSyncPromptBindingIdentity(record.key).promptId === id) ||
            (collision && isPromptOrderSyncRecord(record) && record.value.includes(id)))
        )
      })
    )
      return

    const peerBindings = collision
      ? Object.entries(state.deferredPromptBindings)
          .filter(([, record]) => record?.value?.prompt_id === id)
          .sort(([a], [b]) => a.localeCompare(b))
      : []
    const version = createHash('sha256')
      .update(
        JSON.stringify([
          binding,
          key,
          revision,
          local.value,
          remote.value,
          localIsCurrent,
          bindings,
          collision,
          archived && archived.archiveId,
          peerBindings
        ])
      )
      .digest('hex')
    const review = {
      id,
      version,
      local: local.value,
      remote: remote.value,
      canPublishLocal: !collision && syncPrompt.safeParse(local).success,
      clearsBindings: !collision && clearsBindings,
      ...(collision ? { collision: true as const } : {})
    } satisfies PromptSyncConflict
    return { state, key, review, bindings, localIsCurrent }
  }

  resolveSyncConflict({ id, version, choice }: ResolvePromptSyncConflict): void {
    const binding = this.syncBinding
    if (!binding) throw new IpcError(preferenceSyncErrorCodes.CONFLICT_CHANGED, 'The reviewed prompt has changed')
    const changed = application.get('DbService').withWriteTx((tx) => {
      const current = this.readSyncConflict(tx, binding, id)
      if (
        current?.review.version !== version ||
        (choice === 'both') !== Boolean(current.review.collision) ||
        (choice === 'local' && !current.review.canPublishLocal)
      )
        throw new IpcError(preferenceSyncErrorCodes.CONFLICT_CHANGED, 'The reviewed prompt has changed')

      if (choice === 'both') return this.splitSyncCollisionTx(tx, current.state, current.key, current.review.remote)

      const { key, review, bindings, localIsCurrent } = current
      let state = current.state
      const useRemote = choice === 'remote'
      const selected = review[choice]
      const archived = this.keepPromptDraftTx(
        tx,
        id,
        { key, value: useRemote ? review.local : review.remote },
        useRemote === localIsCurrent
      )
      if (selected.visibility === 'global') {
        if (!useRemote && bindings.length) {
          this.enqueueBindingDetachesTx(tx, id, bindings, true)
          state = readPreferenceSyncState(tx, binding)
        }
        tx.delete(promptBindingTable).where(eq(promptBindingTable.promptId, id)).run()
        for (const edit of Object.values(state.pending)) {
          const record = edit?.preference
          if (record && isPromptBindingSyncRecord(record) && record.value?.prompt_id === id)
            delete state.pending[record.key]
        }
      }
      tx.update(promptTable).set(selected).where(eq(promptTable.id, id)).run()
      delete state.conflicts[key]
      delete state.localOnlyPrompts[key]
      if (!useRemote) enqueueSyncRecord(state, { key, value: selected })
      writePreferenceSyncState(tx, state)
      return [id, archived]
    })
    this.notifySyncedPromptsChanged(changed)
  }

  private splitSyncCollisionTx(
    tx: DbOrTx,
    state: PreferenceSyncState,
    key: SyncPrompt['key'],
    remote: SyncPrompt['value']
  ) {
    const id = key.slice('prompt/'.length)
    const copy = randomUUID()
    const active = tx.select().from(promptTable).where(eq(promptTable.id, id)).get()
    if (active) {
      const bindings = tx.select().from(promptBindingTable).where(eq(promptBindingTable.promptId, id)).all()
      tx.delete(promptTable).where(eq(promptTable.id, id)).run()
      tx.insert(promptTable)
        .values({ ...active, id: copy })
        .run()
      if (bindings.length)
        tx.insert(promptBindingTable)
          .values(bindings.map((binding) => ({ ...binding, promptId: copy })))
          .run()
    } else {
      const archived = tx.select().from(archivedPromptTable).where(eq(archivedPromptTable.id, id)).get()
      if (!archived) throw new IpcError(preferenceSyncErrorCodes.CONFLICT_CHANGED, 'The reviewed prompt has changed')
      const bindings = tx
        .select()
        .from(archivedPromptBindingTable)
        .where(eq(archivedPromptBindingTable.promptId, id))
        .all()
      tx.delete(archivedPromptTable).where(eq(archivedPromptTable.id, id)).run()
      tx.insert(archivedPromptTable)
        .values({ ...archived, id: copy, archiveId: randomUUID() })
        .run()
      if (bindings.length)
        tx.insert(archivedPromptBindingTable)
          .values(bindings.map((binding) => ({ ...binding, promptId: copy })))
          .run()
    }

    const prefix = `prompt_binding/${id}/`
    for (const map of [state.localPromptBindings, state.linkedPromptBindings, state.pending, state.conflicts]) {
      for (const binding of Object.keys(map)) {
        if (binding.startsWith(prefix)) delete map[binding as SyncPromptBinding['key']]
      }
    }
    for (const edit of Object.values(state.pending)) {
      if (edit && isPromptOrderSyncRecord(edit.preference))
        edit.preference.value = edit.preference.value.filter((promptId) => promptId !== id)
    }
    for (const conflict of Object.values(state.conflicts)) {
      if (conflict && isPromptOrderSyncRecord(conflict.local))
        conflict.local.value = conflict.local.value.filter((promptId) => promptId !== id)
    }
    delete state.conflicts[key]
    delete state.localOnlyPrompts[key]
    state.prompts[key] = 'linked'
    insertWithOrderKey(tx, promptTable, { id, ...remote }, { pkColumn: promptTable.id })
    for (const record of Object.values(state.deferredPromptBindings)) {
      if (record?.value?.prompt_id === id) this.applyPromptBindingSyncTx(tx, state, record)
    }
    const reordered = this.applySyncedPromptOrdersTx(tx, state)
    writePreferenceSyncState(tx, state)
    return [id, copy, ...reordered.prompts, ...reordered.bindings]
  }

  listSyncOrderConflicts(db: DbOrTx, state: PreferenceSyncState) {
    return Object.values(state.conflicts).flatMap((conflict) => {
      if (!conflict || !isPromptOrderSyncRecord(conflict.local) || !isPromptOrderSyncRecord(conflict.remote)) return []
      const { key } = conflict.local
      const targetName = this.getSyncOrderTargetName(db, state, key)
      return targetName === null ? [] : [{ key, targetName }]
    })
  }

  private getSyncOrderTargetName(db: DbOrTx, state: PreferenceSyncState, key: SyncPromptOrder['key']) {
    const target = promptOrderTarget(key)
    if (!target) return undefined
    if (getSyncPromptTargetStatus(state, target.type, target.id) !== 'linked') return null
    return this.findBindingTargetTx(db, localPromptTarget(state, target))?.name ?? null
  }

  getSyncOrderConflict(key: SyncPromptOrder['key']): PromptOrderSyncConflict | null {
    if (!this.syncBinding) return null
    return this.readSyncOrderConflict(this.db, this.syncBinding, key)?.review ?? null
  }

  private readSyncOrderConflict(db: DbOrTx, binding: string, key: SyncPromptOrder['key']) {
    const state = readPreferenceSyncState(db, binding)
    const conflict = state.conflicts[key]
    const revision = state.revisions[key]
    if (
      !revision ||
      !conflict ||
      state.pending[key] ||
      findFrozenSyncEdit(state, key) ||
      !isPromptOrderSyncRecord(conflict.local) ||
      !isPromptOrderSyncRecord(conflict.remote) ||
      conflict.local.key !== key ||
      conflict.remote.key !== key
    )
      return

    const targetName = this.getSyncOrderTargetName(db, state, key)
    if (targetName === null) return
    const target = promptOrderTarget(key)
    const members = this.sharedOrderSlots(db, state, target)
      .map(({ id }) => id)
      .filter(
        (id) =>
          state.prompts[`prompt/${id}`] === 'linked' &&
          (!target || state.confirmedPromptBindings[promptBindingSyncKey(id, target)] === true)
      )
    const candidates = new Set([...conflict.local.value, ...conflict.remote.value])
    const reviewed = members.filter((id) => candidates.has(id))
    const ids = reviewed.length
      ? db
          .select({ id: promptTable.id, title: promptTable.title })
          .from(promptTable)
          .where(inArray(promptTable.id, reviewed))
          .all()
      : []
    const byId = new Map(ids.map((entry) => [entry.id, entry]))
    const project = (order: SyncPromptOrder) => order.value.flatMap((id) => byId.get(id) ?? [])
    const local = project(conflict.local)
    const remote = project(conflict.remote)
    const version = createHash('sha256')
      .update(
        JSON.stringify([binding, revision, key, targetName, members, conflict.local, conflict.remote, local, remote])
      )
      .digest('hex')
    const review = { key, targetName, local, remote, version } satisfies PromptOrderSyncConflict
    return { state, review, localOrder: conflict.local, remoteOrder: conflict.remote }
  }

  resolveSyncOrderConflict({ key, version, choice }: ResolvePromptOrderSyncConflict): void {
    const binding = this.syncBinding
    if (!binding) throw new IpcError(preferenceSyncErrorCodes.CONFLICT_CHANGED, 'The reviewed prompt order has changed')
    const changed = application.get('DbService').withWriteTx((tx) => {
      const current = this.readSyncOrderConflict(tx, binding, key)
      if (current?.review.version !== version || (choice === 'local' && current.review.local.length < 2))
        throw new IpcError(preferenceSyncErrorCodes.CONFLICT_CHANGED, 'The reviewed prompt order has changed')

      const { state, review, localOrder, remoteOrder } = current
      const local = review.local.map(({ id }) => id)
      const remote = review.remote.map(({ id }) => id)
      const publish = choice === 'local' && !isEqual(local, remote)
      const record = { key, value: publish ? local : remoteOrder.value }
      tx.insert(appStateTable)
        .values({
          key: `sync.prompt-order-conflict-recovery.v1.${version}`,
          value: {
            binding,
            key,
            revision: state.revisions[key],
            local: localOrder.value,
            remote: remoteOrder.value
          }
        })
        .onConflictDoNothing()
        .run()
      delete state.conflicts[key]
      state.promptOrders[key] = record
      const changed = this.applyPromptOrderTx(tx, state, { key, value: publish ? local : remote })
      if (publish) enqueueSyncRecord(state, record)
      writePreferenceSyncState(tx, state)
      return changed
    })
    this.notifySyncedPromptsChanged(changed.prompts)
    this.notifySyncedPromptBindingsChanged(changed.bindings)
  }

  listArchived(): ArchivedPromptSummary[] {
    const { id, archiveId, title, archivedAt } = archivedPromptTable
    const archived = this.db
      .select({ id, archiveId, title, archivedAt })
      .from(archivedPromptTable)
      .orderBy(desc(archivedAt), asc(id))
      .all()
    if (!this.syncBinding || archived.length === 0) return archived
    const state = readPreferenceSyncState(this.db, this.syncBinding)
    return archived.map((row) => (pendingPromptPurge(state, `prompt/${row.id}`) ? { ...row, purgePending: true } : row))
  }

  permanentlyDelete(id: string, archiveId: string): void {
    application.get('DbService').withWriteTx((tx) => {
      const archived = tx.select().from(archivedPromptTable).where(eq(archivedPromptTable.id, id)).get()
      if (!archived) throw DataApiErrorFactory.notFound('Archived prompt', id)
      if (archived.archiveId !== archiveId) throw DataApiErrorFactory.concurrentModification('Archived prompt', id)
      if (this.syncBinding) {
        const state = readPreferenceSyncState(tx, this.syncBinding)
        const key = `prompt/${id}` as const
        if (state.prompts[key] === 'linked') {
          if (pendingPromptPurge(state, key)) return
          const deleted = state.deletedPrompts[key]
          if (!deleted || deleted !== state.revisions[key] || findFrozenSyncEdit(state, key))
            throw DataApiErrorFactory.invalidOperation(
              'Permanently delete prompt',
              'The archive is awaiting sync confirmation'
            )
          state.pending[key] = { baseRevision: deleted, preference: { key, action: 'purge', value: null } }
          writePreferenceSyncState(tx, state)
          return
        }
        if (state.prompts[key] === 'blocked') {
          state.prompts[key] = 'removed'
          delete state.conflicts[key]
          delete state.localOnlyPrompts[key]
          for (const record of Object.values(state.deferredPromptBindings)) {
            if (record?.value?.prompt_id === id) delete state.deferredPromptBindings[record.key]
          }
          writePreferenceSyncState(tx, state)
        }
      }
      tx.delete(archivedPromptTable).where(eq(archivedPromptTable.id, id)).run()
    })
    this.notifyArchiveChanged(id)
  }

  restore(id: string, archiveId: string): Prompt {
    const prompt = application.get('DbService').withWriteTx((tx) => {
      const archived = tx.select().from(archivedPromptTable).where(eq(archivedPromptTable.id, id)).get()
      if (!archived) throw DataApiErrorFactory.notFound('Archived prompt', id)
      if (
        archived.archiveId !== archiveId ||
        tx.select({ id: promptTable.id }).from(promptTable).where(eq(promptTable.id, id)).get()
      )
        throw DataApiErrorFactory.concurrentModification('Archived prompt', id)
      if (this.syncBinding) {
        const state = readPreferenceSyncState(tx, this.syncBinding)
        const { key, value } = promptSyncRecord(archived)
        if (pendingPromptPurge(state, key)) throw DataApiErrorFactory.concurrentModification('Archived prompt', id)
        if (state.prompts[key] === 'linked') {
          const frozen = findFrozenSyncEdit(state, key)
          if (frozen && isPromptLifecycleSyncRecord(frozen.preference) && frozen.preference.action === 'delete')
            throw DataApiErrorFactory.invalidOperation('Restore prompt', 'The archive is awaiting sync confirmation')
          const deleted = state.deletedPrompts[key]
          const draft = { key, value }
          if (deleted !== undefined) {
            const restore = syncPromptLifecycle.safeParse({
              key,
              value: state.promptRestoreBases[key]?.value ?? value,
              action: 'restore',
              restoreRevision: deleted
            })
            if (restore.success) state.pending[key] = { preference: restore.data, baseRevision: deleted }
            else state.localOnlyPrompts[key] = draft
          } else {
            delete state.pending[key]
            delete state.promptRestoreBases[key]
            if (state.localOnlyPrompts[key] && syncPrompt.safeParse(draft).success) {
              delete state.localOnlyPrompts[key]
              enqueueSyncRecord(state, draft)
            }
          }
          writePreferenceSyncState(tx, state)
        }
      }
      return rowToPrompt(this.restorePromptTx(tx, archived))
    })
    this.notifyArchiveChanged(id)
    return prompt
  }

  private restorePromptTx(
    tx: DbOrTx,
    archived: typeof archivedPromptTable.$inferSelect,
    value: SyncPrompt['value'] = archived
  ): PromptRow {
    const { id, orderKey, createdAt, updatedAt } = archived
    const { title, content, visibility } = value
    const restored = { id, title, content, visibility, orderKey, createdAt, updatedAt }
    const occupied = tx
      .select({ id: promptTable.id })
      .from(promptTable)
      .where(eq(promptTable.orderKey, restored.orderKey))
      .limit(1)
      .get()
    if (occupied) {
      restored.orderKey = computeNewOrderKey(tx, promptTable, { before: occupied.id }, { pkColumn: promptTable.id })
    }
    tx.insert(promptTable).values(restored).run()
    const bindings = tx
      .select()
      .from(archivedPromptBindingTable)
      .where(eq(archivedPromptBindingTable.promptId, id))
      .all()
    for (const binding of bindings) {
      if (visibility === 'global') break
      const target = { type: binding.targetType, id: binding.targetId }
      if (!this.findBindingTargetTx(tx, target, true)) continue
      const scope = bindingTargetCondition(target)
      const occupied = tx
        .select({ id: promptBindingTable.promptId })
        .from(promptBindingTable)
        .where(and(scope, eq(promptBindingTable.orderKey, binding.orderKey)))
        .limit(1)
        .get()
      if (occupied) {
        binding.orderKey = computeNewOrderKey(
          tx,
          promptBindingTable,
          { before: occupied.id },
          {
            pkColumn: promptBindingTable.promptId,
            scope
          }
        )
      }
      tx.insert(promptBindingTable).values(binding).run()
    }
    tx.delete(archivedPromptTable).where(eq(archivedPromptTable.id, id)).run()
    return restored
  }

  private archivePromptTx(tx: DbOrTx, row: PromptRow): void {
    const { id } = row
    const bindings = tx.select().from(promptBindingTable).where(eq(promptBindingTable.promptId, id)).all()
    tx.insert(archivedPromptTable)
      .values({ ...row, archiveId: randomUUID(), archivedAt: Date.now() })
      .run()
    if (bindings.length) tx.insert(archivedPromptBindingTable).values(bindings).run()
    tx.delete(promptTable).where(eq(promptTable.id, id)).run()
  }

  archiveRestoredPromptsTx(tx: DbOrTx, ids: readonly string[]): void {
    for (const id of ids) {
      const row = tx.select().from(promptTable).where(eq(promptTable.id, id)).get()
      if (row) this.archivePromptTx(tx, row)
    }
  }

  purgePromptRowsTx(tx: DbOrTx, id: string): void {
    tx.delete(archivedPromptTable).where(eq(archivedPromptTable.id, id)).run()
    tx.delete(promptTable).where(eq(promptTable.id, id)).run()
  }

  private keepPromptDraftTx(tx: DbOrTx, id: string, draft: SyncPrompt, copyBindings: boolean): string {
    const archived = tx.select().from(archivedPromptTable).where(eq(archivedPromptTable.id, id)).get()
    const source = archived ?? tx.select().from(promptTable).where(eq(promptTable.id, id)).get()
    const copyId = randomUUID()
    tx.insert(archivedPromptTable)
      .values({
        ...source,
        ...draft.value,
        id: copyId,
        archiveId: randomUUID(),
        archivedAt: Date.now(),
        orderKey: source?.orderKey ?? 'a0'
      })
      .run()
    if (copyBindings && draft.value.visibility === 'restricted') {
      const bindings = archived
        ? tx.select().from(archivedPromptBindingTable).where(eq(archivedPromptBindingTable.promptId, id)).all()
        : tx.select().from(promptBindingTable).where(eq(promptBindingTable.promptId, id)).all()
      if (bindings.length) {
        tx.insert(archivedPromptBindingTable)
          .values(bindings.map((binding) => ({ ...binding, promptId: copyId })))
          .run()
      }
    }
    return copyId
  }

  delete(id: string): void {
    application.get('DbService').withWriteTx((tx) => {
      const row = tx.select().from(promptTable).where(eq(promptTable.id, id)).get()
      if (!row) throw DataApiErrorFactory.notFound('Prompt', id)
      this.archivePromptTx(tx, row)
      if (this.syncBinding) {
        const state = readPreferenceSyncState(tx, this.syncBinding)
        const key = `prompt/${id}` as const
        const current = state.pending[key]?.preference
        const frozen = findFrozenSyncEdit(state, key)
        if (state.prompts[key] === 'linked' && (state.revisions[key] || frozen)) {
          if (state.deletedPrompts[key] !== undefined) {
            if (frozen && isPromptLifecycleSyncRecord(frozen.preference))
              throw DataApiErrorFactory.invalidOperation('Archive prompt', 'The restore is awaiting sync confirmation')
            delete state.pending[key]
          } else {
            if (current || state.conflicts[key] || frozen) state.localOnlyPrompts[key] = promptSyncRecord(row)
            state.pending[key] = {
              preference: { key, value: null, action: 'delete' },
              baseRevision: state.revisions[key] ?? 0
            }
          }
          writePreferenceSyncState(tx, state)
        } else if (state.prompts[key] && state.prompts[key] !== 'blocked') {
          state.prompts[key] = 'removed'
          delete state.pending[key]
          delete state.localOnlyPrompts[key]
          discardPendingPromptBindingImports(state, (identity) => identity.promptId === id)
          discardPendingBindingAdds(state, (identity) => identity.promptId === id)
          writePreferenceSyncState(tx, state)
        }
      }
    })
    logger.info('Archived prompt', { id })
    this.notifyArchiveChanged(id)
  }

  private notifyArchiveChanged(id: string): void {
    notifyDataApiDataChange([
      ...bindingMembershipEffects([id]),
      { endpoint: '/prompts/:id', entityIds: [id] },
      { endpoint: '/prompts/archived', kind: 'membership', entityIds: [id] }
    ])
  }
}

export const promptService = new PromptService()
