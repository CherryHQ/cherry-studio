import { existsSync } from 'node:fs'
import { chmod, mkdir, open, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import Database from 'better-sqlite3'
import { eq, like } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/better-sqlite3'

import { application } from '@application'
import { appStateTable } from '@data/db/schemas/appState'
import { archivedPromptTable, promptTable } from '@data/db/schemas/prompt'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import type { DbType } from '@data/db/types'
import {
  getSyncModelLocalId,
  getSyncModelWireId,
  getSyncProviderLocalId,
  getSyncProviderWireId,
  isModelLifecycleSyncRecord,
  isProviderLifecycleSyncRecord,
  preferenceSyncStateKey,
  readPreferenceSyncCaptureBinding,
  readPreferenceSyncState,
  type PreferenceSyncState,
  type SyncRecord
} from '@data/preferenceSyncState'
import { createUniqueModelId, parseUniqueModelId, UniqueModelIdSchema } from '@shared/data/types/model'
import { PromptIdSchema } from '@shared/data/types/prompt'

import { checkpointTruncateAssert } from './checkpoint'

const syncRows = 'sync.%'
const sqliteChunk = 400

function placeholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(', ')
}

function chunks<T>(values: readonly T[]): T[][] {
  const result: T[][] = []
  for (let i = 0; i < values.length; i += sqliteChunk) result.push(values.slice(i, i + sqliteChunk))
  return result
}

function hasColumn(sqlite: Database.Database, table: string, column: string): boolean {
  const columns = sqlite.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
  return columns.some((entry) => entry.name === column)
}

function applyLifecycleTombstones(
  sqlite: Database.Database,
  lifecycle: {
    deletedProviders: Partial<Record<string, number>>
    purgedProviders: Partial<Record<string, number>>
    needsRebindProviders: Partial<Record<string, true>>
    deletedModels: Partial<Record<string, number>>
    purgedModels: Partial<Record<string, number>>
    needsRebindModels: Partial<Record<string, true>>
    removedProviders: string[]
    removedModels: string[]
  },
  liveAliases: PreferenceSyncState['providerAliases'],
  archivedAliases: PreferenceSyncState['providerAliases']
): void {
  // A backup before the mapping can contain the private record at the wire ID.
  const providerId = (id: string) => archivedAliases[id] ?? (liveAliases[id] ? undefined : id)
  const modelId = (id: string) => {
    const parsed = UniqueModelIdSchema.safeParse(id)
    if (!parsed.success) return
    const parts = parseUniqueModelId(parsed.data)
    const localProviderId = providerId(parts.providerId)
    return localProviderId ? createUniqueModelId(localProviderId, parts.modelId) : undefined
  }
  const purgedProviders = Object.keys(lifecycle.purgedProviders).flatMap((key) => providerId(key.slice(9)) ?? [])
  const purgedModels = new Set<string>(
    Object.keys(lifecycle.purgedModels).flatMap((key) => modelId(key.slice(6)) ?? [])
  )
  if (purgedProviders.length > 0) {
    for (const chunk of chunks(purgedProviders)) {
      const rows = sqlite
        .prepare(`SELECT id FROM user_model WHERE provider_id IN (${placeholders(chunk.length)})`)
        .all(...chunk) as Array<{ id: string }>
      for (const row of rows) purgedModels.add(row.id)
    }
  }
  if (purgedModels.size > 0) {
    const ids = [...purgedModels]
    for (const chunk of chunks(ids)) {
      const marks = placeholders(chunk.length)
      sqlite.prepare(`DELETE FROM pin WHERE entity_type = 'model' AND entity_id IN (${marks})`).run(...chunk)
      sqlite
        .prepare(`DELETE FROM plugin_entity_state WHERE entity_type = 'model' AND entity_id IN (${marks})`)
        .run(...chunk)
      sqlite.prepare(`UPDATE agent_session SET model = NULL WHERE model IN (${marks})`).run(...chunk)
      sqlite
        .prepare(
          `UPDATE agent_session SET local_model = NULL
           WHERE local_model IS NOT NULL AND json_valid(local_model) AND
             json_extract(local_model, '$.kind') = 'cherry' AND
             json_extract(local_model, '$.modelId') IN (${marks})`
        )
        .run(...chunk)
      sqlite.prepare(`DELETE FROM user_model WHERE id IN (${marks})`).run(...chunk)
    }
  }
  for (const chunk of chunks(purgedProviders)) {
    const marks = placeholders(chunk.length)
    sqlite.prepare(`DELETE FROM provider_logo_file_ref WHERE source_id IN (${marks})`).run(...chunk)
    sqlite.prepare(`DELETE FROM user_model WHERE provider_id IN (${marks})`).run(...chunk)
    sqlite.prepare(`DELETE FROM user_provider WHERE provider_id IN (${marks})`).run(...chunk)
  }

  if (!hasColumn(sqlite, 'user_provider', 'deleted_at')) return
  const now = Date.now()
  for (const wireId of lifecycle.removedProviders) {
    const id = providerId(wireId)
    if (!id) continue
    sqlite
      .prepare(
        `UPDATE user_provider
         SET deleted_at = coalesce(deleted_at, ?), needs_rebind = 0, is_enabled = 0,
             updated_at = max(updated_at, ?)
         WHERE provider_id = ?`
      )
      .run(now, now, id)
  }
  for (const [key, revision] of Object.entries(lifecycle.deletedProviders)) {
    if (revision === undefined) continue
    const id = providerId(key.slice(9))
    if (!id) continue
    sqlite
      .prepare(
        `UPDATE user_provider
         SET deleted_at = coalesce(deleted_at, ?), deleted_revision = ?, needs_rebind = 0, is_enabled = 0,
             updated_at = max(updated_at, ?)
         WHERE provider_id = ?`
      )
      .run(now, revision, now, id)
  }
  for (const key of Object.keys(lifecycle.needsRebindProviders)) {
    const id = providerId(key.slice(9))
    if (!id) continue
    sqlite
      .prepare(
        `UPDATE user_provider SET needs_rebind = 1, is_enabled = 0, updated_at = max(updated_at, ?)
         WHERE provider_id = ?`
      )
      .run(now, id)
  }
  if (!hasColumn(sqlite, 'user_model', 'deleted_at')) return
  for (const wireId of lifecycle.removedModels) {
    const id = modelId(wireId)
    if (!id) continue
    sqlite
      .prepare(
        `UPDATE user_model
         SET deleted_at = coalesce(deleted_at, ?), needs_rebind = 0, is_enabled = 0,
             updated_at = max(updated_at, ?)
         WHERE id = ?`
      )
      .run(now, now, id)
  }
  for (const [key, revision] of Object.entries(lifecycle.deletedModels)) {
    if (revision === undefined) continue
    const id = modelId(key.slice(6))
    if (!id) continue
    sqlite
      .prepare(
        `UPDATE user_model
         SET deleted_at = coalesce(deleted_at, ?), deleted_revision = ?, needs_rebind = 0, is_enabled = 0,
             updated_at = max(updated_at, ?)
         WHERE id = ?`
      )
      .run(now, revision, now, id)
  }
  for (const key of Object.keys(lifecycle.needsRebindModels)) {
    const id = modelId(key.slice(6))
    if (!id) continue
    sqlite
      .prepare(
        `UPDATE user_model SET needs_rebind = 1, is_enabled = 0, updated_at = max(updated_at, ?)
         WHERE id = ?`
      )
      .run(now, id)
  }
}

export function preRestoreSyncDatabasePath(recoveryId: string): string {
  const root = application.getPath('feature.preference_sync.recovery')
  return join(root, `before-backup-restore-${recoveryId}`, 'cherrystudio.sqlite')
}

export function readPreRestoreSyncState(recoveryId: string, binding: string, accountId?: string) {
  const sqlite = new Database(preRestoreSyncDatabasePath(recoveryId), { readonly: true, fileMustExist: true })
  try {
    const db = drizzle({ client: sqlite, casing: 'snake_case' })
    const capture = readPreferenceSyncCaptureBinding(db)
    if (
      capture?.binding !== binding ||
      capture.backupRestore ||
      capture.officialCaptureAccountId !== accountId ||
      (!accountId && !capture.selfHostedCapture)
    )
      throw new Error('Pre-restore copy belongs to a different sync profile')
    return readPreferenceSyncState(db, binding)
  } finally {
    sqlite.close()
  }
}

async function flushRecoveryPath(path: string, directory = false): Promise<void> {
  if (directory && process.platform === 'win32') return
  const file = await open(path, process.platform === 'win32' ? 'r+' : 'r')
  try {
    await file.sync()
  } finally {
    await file.close()
  }
}

async function retainLiveSyncDatabase(recoveryId: string): Promise<void> {
  const root = application.getPath('feature.preference_sync.recovery')
  const directory = join(root, `before-backup-restore-${recoveryId}`)
  const snapshot = preRestoreSyncDatabasePath(recoveryId)
  await mkdir(root, { recursive: true, mode: 0o700 })
  await chmod(root, 0o700)
  await mkdir(directory, { mode: 0o700 })
  try {
    application.get('DbService').createSnapshot(snapshot)
    await chmod(snapshot, 0o600)
    await flushRecoveryPath(snapshot)
    await flushRecoveryPath(directory, true)
    await flushRecoveryPath(root, true)
    await flushRecoveryPath(dirname(root), true)
  } catch (error) {
    await rm(directory, { recursive: true, force: true })
    throw error
  }
}

function collectRestoreLifecycle(liveState: PreferenceSyncState | undefined, live: DbType) {
  const providersAtSchema14 = { ...liveState?.providersAtSchema14 }
  const modelsAtSchema14 = { ...liveState?.modelsAtSchema14 }
  const deletedProviders = { ...liveState?.deletedProviders }
  const purgedProviders = { ...liveState?.purgedProviders }
  const needsRebindProviders = { ...liveState?.needsRebindProviders }
  const deletedModels = { ...liveState?.deletedModels }
  const purgedModels = { ...liveState?.purgedModels }
  const needsRebindModels = { ...liveState?.needsRebindModels }
  const revisions = liveState?.revisions ?? {}
  const noteRecord = (record: SyncRecord | undefined, baseRevision = 0) => {
    if (!record) return
    if (isProviderLifecycleSyncRecord(record)) {
      const key = record.key
      const revision = Math.max(1, revisions[key] ?? baseRevision)
      if (record.action === 'delete') deletedProviders[key] ??= revision
      else if (record.action === 'purge') {
        purgedProviders[key] ??= revision
        delete deletedProviders[key]
      }
    } else if (isModelLifecycleSyncRecord(record)) {
      const key = record.key
      const revision = Math.max(1, revisions[key] ?? baseRevision)
      if (record.action === 'delete') deletedModels[key] ??= revision
      else if (record.action === 'purge') {
        purgedModels[key] ??= revision
        delete deletedModels[key]
      }
    }
  }
  for (const edit of Object.values(liveState?.pending ?? {})) {
    if (edit) noteRecord(edit.preference, edit.baseRevision)
  }
  if (liveState?.frozen) noteRecord(liveState.frozen.preference, liveState.frozen.baseRevision)
  for (const conflict of Object.values(liveState?.conflicts ?? {})) {
    if (conflict) noteRecord(conflict.local)
  }
  for (const key of Object.keys(liveState?.purgeFollowUps ?? {})) {
    const revision = Math.max(1, revisions[key] ?? 1)
    if (key.startsWith('provider/')) {
      purgedProviders[key as keyof typeof purgedProviders] ??= revision
      delete deletedProviders[key as keyof typeof deletedProviders]
    } else if (key.startsWith('model/')) {
      purgedModels[key as keyof typeof purgedModels] ??= revision
      delete deletedModels[key as keyof typeof deletedModels]
    }
  }
  const removedProviders: string[] = []
  const removedModels: string[] = []
  const protectedProviderKeys = new Set<string>()
  const protectedModelKeys = new Set<string>()
  if (liveState) {
    const providerRows = new Map(
      live
        .select({ providerId: userProviderTable.providerId, deletedAt: userProviderTable.deletedAt })
        .from(userProviderTable)
        .all()
        .map((row) => [row.providerId, row.deletedAt])
    )
    const modelRows = new Map(
      live
        .select({ id: userModelTable.id, deletedAt: userModelTable.deletedAt })
        .from(userModelTable)
        .all()
        .map((row) => [row.id, row.deletedAt])
    )
    for (const [key, membership] of Object.entries(liveState.providers)) {
      if (membership !== 'removed' || purgedProviders[key as keyof typeof purgedProviders]) continue
      if (deletedProviders[key as keyof typeof deletedProviders]) continue
      const providerId = key.slice('provider/'.length)
      if (providerRows.get(getSyncProviderLocalId(liveState, providerId)) != null) removedProviders.push(providerId)
      else
        purgedProviders[key as keyof typeof purgedProviders] = Math.max(
          1,
          revisions[key as keyof typeof revisions] ?? 1
        )
    }
    for (const [key, membership] of Object.entries(liveState.models)) {
      if (membership !== 'removed' || purgedModels[key as keyof typeof purgedModels]) continue
      if (deletedModels[key as keyof typeof deletedModels]) continue
      const id = key.slice('model/'.length)
      if (modelRows.get(getSyncModelLocalId(liveState, id)) != null) removedModels.push(id)
      else purgedModels[key as keyof typeof purgedModels] = Math.max(1, revisions[key as keyof typeof revisions] ?? 1)
    }
    for (const providerId of providerRows.keys()) {
      const wireId = getSyncProviderWireId(liveState, providerId)
      if (!wireId) continue
      const key = `provider/${wireId}`
      const membership = liveState.providers[key as keyof typeof liveState.providers]
      if (membership !== 'linked' && membership !== 'removed') protectedProviderKeys.add(key)
    }
    for (const id of modelRows.keys()) {
      const wireId = getSyncModelWireId(liveState, id)
      if (!wireId) continue
      const key = `model/${wireId}`
      const membership = liveState.models[key as keyof typeof liveState.models]
      if (membership !== 'linked' && membership !== 'removed') protectedModelKeys.add(key)
    }
    for (const key of Object.keys(liveState.heldProviders)) protectedProviderKeys.add(key)
    for (const key of Object.keys(liveState.heldModels)) protectedModelKeys.add(key)
  }
  const isProtectedModelKey = (key: string) => {
    if (protectedModelKeys.has(key)) return true
    if (!key.startsWith('model/')) return false
    const id = key.slice('model/'.length)
    const separator = id.indexOf('::')
    return separator > 0 && protectedProviderKeys.has(`provider/${id.slice(0, separator)}`)
  }
  for (const key of Object.keys(deletedProviders)) {
    if (protectedProviderKeys.has(key)) delete deletedProviders[key as keyof typeof deletedProviders]
  }
  for (const key of Object.keys(purgedProviders)) {
    if (protectedProviderKeys.has(key)) delete purgedProviders[key as keyof typeof purgedProviders]
  }
  for (const key of Object.keys(needsRebindProviders)) {
    if (protectedProviderKeys.has(key)) delete needsRebindProviders[key as keyof typeof needsRebindProviders]
  }
  for (const key of Object.keys(deletedModels)) {
    if (isProtectedModelKey(key)) delete deletedModels[key as keyof typeof deletedModels]
  }
  for (const key of Object.keys(purgedModels)) {
    if (isProtectedModelKey(key)) delete purgedModels[key as keyof typeof purgedModels]
  }
  for (const key of Object.keys(needsRebindModels)) {
    if (isProtectedModelKey(key)) delete needsRebindModels[key as keyof typeof needsRebindModels]
  }
  const restoreFollowUps = { ...liveState?.restoreFollowUps }
  for (const key of Object.keys(restoreFollowUps)) {
    if (protectedProviderKeys.has(key) || isProtectedModelKey(key)) {
      delete restoreFollowUps[key as keyof typeof restoreFollowUps]
    }
  }
  const purgeFollowUps = { ...liveState?.purgeFollowUps }
  for (const key of Object.keys(purgeFollowUps)) {
    if (protectedProviderKeys.has(key) || isProtectedModelKey(key)) {
      delete purgeFollowUps[key as keyof typeof purgeFollowUps]
    }
  }
  return {
    providersAtSchema14,
    modelsAtSchema14,
    deletedProviders,
    purgedProviders,
    needsRebindProviders,
    deletedModels,
    purgedModels,
    needsRebindModels,
    restoreFollowUps,
    purgeFollowUps,
    removedProviders,
    removedModels
  }
}

/** Isolate restored business data from both the archived journal and the live connection. */
export async function preparePreferenceSyncDatabaseRestore(
  stagedDatabasePath: string,
  restoreId: string
): Promise<boolean> {
  const live = application.get('DbService').getDb()
  const hasLiveSync =
    Boolean(
      live.select({ key: appStateTable.key }).from(appStateTable).where(like(appStateTable.key, syncRows)).get()
    ) || existsSync(application.getPath('feature.preference_sync.credentials_file'))
  const staged = new Database(stagedDatabasePath, { fileMustExist: true })
  try {
    const hasArchivedSync = Boolean(staged.prepare('SELECT 1 FROM app_state WHERE key LIKE ? LIMIT 1').get(syncRows))
    if (!hasLiveSync && !hasArchivedSync) return false

    const source = readPreferenceSyncCaptureBinding(live)
    if (hasLiveSync) await retainLiveSyncDatabase(restoreId)
    const journalRecoveryId = source?.backupRestore?.journalRecoveryId ?? source?.backupRestore?.recoveryId
    const liveState = source?.binding ? readPreferenceSyncState(live, source.binding) : undefined
    const lifecycle = collectRestoreLifecycle(liveState, live)
    const archived = drizzle({ client: staged, casing: 'snake_case' })
    const archivedCapture = readPreferenceSyncCaptureBinding(archived)
    const archivedAliases =
      archivedCapture && !archivedCapture.backupRestore && liveState?.binding === archivedCapture.binding
        ? readPreferenceSyncState(archived, archivedCapture.binding).providerAliases
        : {}
    const pendingPromptArchives =
      liveState && liveState.binding === archivedCapture?.binding
        ? live
            .select({ id: archivedPromptTable.id })
            .from(archivedPromptTable)
            .all()
            .flatMap(({ id }) =>
              liveState.prompts[`prompt/${id}`] && PromptIdSchema.safeParse(id).success ? [id] : []
            )
        : []
    const pendingPromptPurges =
      liveState && liveState.binding === archivedCapture?.binding
        ? Object.keys(liveState.purgedPrompts).flatMap((key) => {
            if (!key.startsWith('prompt/')) return []
            const id = key.slice('prompt/'.length)
            if (liveState.prompts[`prompt/${id}`] !== 'removed' || !PromptIdSchema.safeParse(id).success) return []
            if (
              live.select({ id: promptTable.id }).from(promptTable).where(eq(promptTable.id, id)).get() ||
              live
                .select({ id: archivedPromptTable.id })
                .from(archivedPromptTable)
                .where(eq(archivedPromptTable.id, id))
                .get()
            )
              return []
            return [id]
          })
        : []
    const hold = {
      binding: 'backup-restore',
      cursor: 0,
      checkpoint: '',
      revisions: {},
      pending: {},
      frozen: null,
      conflicts: {},
      providerAliases: liveState?.providerAliases,
      providersAtSchema14: lifecycle.providersAtSchema14,
      modelsAtSchema14: lifecycle.modelsAtSchema14,
      deletedProviders: lifecycle.deletedProviders,
      purgedProviders: lifecycle.purgedProviders,
      needsRebindProviders: lifecycle.needsRebindProviders,
      deletedModels: lifecycle.deletedModels,
      purgedModels: lifecycle.purgedModels,
      needsRebindModels: lifecycle.needsRebindModels,
      restoreFollowUps: lifecycle.restoreFollowUps,
      purgeFollowUps: lifecycle.purgeFollowUps,
      officialCaptureAccountId: source?.officialCaptureAccountId,
      backupRestore: hasLiveSync
        ? {
            recoveryId: restoreId,
            journalRecoveryId,
            ...(pendingPromptArchives.length ? { pendingPromptArchives } : {}),
            ...(pendingPromptPurges.length ? { pendingPromptPurges } : {})
          }
        : {}
    }
    staged.pragma('foreign_keys = ON')
    staged
      .transaction(() => {
        applyLifecycleTombstones(staged, lifecycle, liveState?.providerAliases ?? {}, archivedAliases)
        staged.prepare('DELETE FROM app_state WHERE key LIKE ?').run(syncRows)
        const now = Date.now()
        staged
          .prepare('INSERT INTO app_state (key, value, created_at, updated_at) VALUES (?, ?, ?, ?)')
          .run(preferenceSyncStateKey, JSON.stringify(hold), now, now)
      })
      .immediate()
    checkpointTruncateAssert(staged)
    return true
  } finally {
    staged.close()
  }
}
