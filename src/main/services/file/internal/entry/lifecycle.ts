/**
 * Entry lifecycle — trash / restore / delete actions + batch variants.
 *
 * `trash` / `restore` are internal-only and state-conditional: only an active
 * internal entry can be trashed, and only a trashed internal entry can be restored.
 *
 * The general `permanentDelete` operation crosses DB and FS:
 * - DB row removal is mandatory.
 * - For internal origin, the physical file is best-effort unlinked. Failure
 *   to unlink (already missing, permission denied, etc.) is logged but does
 *   not block DB deletion — the architecture doc prefers DB-FS convergence
 *   to "both gone" over "DB still has dangling row".
 * - For external origin, the user's file is **never** modified.
 *
 * Renderer-backed delete actions use narrower contracts:
 * - `permanentDeleteFromTrash` accepts only unreferenced trashed internal rows.
 * - `removeExternalFromLibrary` preserves user-owned paths and protects
 *   referenced rows, except missing originals with only optional translation refs.
 */

import { hasPendingRestore } from '@data/db/restore/restoreJournal'
import type { DbOrTx } from '@data/db/types'
import { loggerService } from '@logger'
import { remove as fsRemove, getPathStatus } from '@main/utils/file'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { ExternalFileEntry, FileEntry, FileEntryId } from '@shared/data/types/file'
import type { BatchMutationResult } from '@shared/types/file'

import { runPathMutationExclusive } from '../../pathMutationLock'
import { resolvePhysicalPath } from '../../utils/pathResolver'
import type { FileManagerDeps } from '../deps'

const logger = loggerService.withContext('internal/entry/lifecycle')

function trashTx(deps: FileManagerDeps, tx: DbOrTx, id: FileEntryId): void {
  const entry = deps.fileEntryService.getByIdTx(tx, id)
  if (entry.origin !== 'internal' || entry.deletedAt != null) {
    throw DataApiErrorFactory.notFound('FileEntry', id)
  }
  deps.fileEntryService.updateTx(tx, id, { deletedAt: Date.now() })
}

export function trash(deps: FileManagerDeps, id: FileEntryId): void {
  deps.fileEntryService.withWriteTx((tx) => trashTx(deps, tx, id))
}

function restoreTx(deps: FileManagerDeps, tx: DbOrTx, id: FileEntryId): FileEntry {
  const entry = deps.fileEntryService.getByIdTx(tx, id)
  if (entry.origin !== 'internal' || entry.deletedAt == null) {
    throw DataApiErrorFactory.notFound('FileEntry', id)
  }
  return deps.fileEntryService.updateTx(tx, id, { deletedAt: null })
}

export async function restore(deps: FileManagerDeps, id: FileEntryId): Promise<FileEntry> {
  return deps.fileEntryService.withWriteTx((tx) => restoreTx(deps, tx, id))
}

function permanentDeleteTx(deps: FileManagerDeps, tx: DbOrTx, id: FileEntryId): FileEntry {
  const entry = deps.fileEntryService.getByIdTx(tx, id)
  deps.fileEntryService.deleteTx(tx, id)
  return entry
}

export async function cleanupDeletedEntry(deps: FileManagerDeps, entry: FileEntry): Promise<{ unlinkFailed: boolean }> {
  const physical = entry.origin === 'internal' ? resolvePhysicalPath(entry) : undefined
  deps.versionCache.invalidate(entry.id)
  if (entry.origin === 'external') {
    deps.danglingCache.removeEntry(entry.id, entry.externalPath)
  }
  if (physical !== undefined) {
    try {
      await fsRemove(physical)
    } catch (err) {
      logger.warn('permanentDelete: failed to unlink internal physical file (DB row already removed)', {
        id: entry.id,
        code: (err as NodeJS.ErrnoException)?.code ?? 'UNKNOWN'
      })
      return { unlinkFailed: true }
    }
  }
  return { unlinkFailed: false }
}

export async function permanentDelete(deps: FileManagerDeps, id: FileEntryId): Promise<void> {
  return deps.contentWriteLock.runExclusive(id, () => runPathMutationExclusive(() => permanentDeleteLocked(deps, id)))
}

async function permanentDeleteLocked(deps: FileManagerDeps, id: FileEntryId): Promise<void> {
  const entry = deps.fileEntryService.withWriteTx((tx) => permanentDeleteTx(deps, tx, id))
  await cleanupDeletedEntry(deps, entry)
}

/** Compensate a newly created entry without deleting an attached or pinned result. */
export async function discardUnreferencedEntry(deps: FileManagerDeps, id: FileEntryId): Promise<void> {
  if (hasPendingRestore()) return
  const entry = deps.fileEntryService.withWriteTx((tx) => {
    const row = deps.fileEntryService.findByIdTx(tx, id)
    if (!row || row.origin !== 'internal' || row.cleanupPolicy !== 'delete_when_unreferenced') return null
    if (deps.fileRefService.countPersistentRefsByEntryIdTx(tx, id) > 0) return null
    deps.fileEntryService.deleteTx(tx, id)
    return row
  })
  if (entry) await cleanupDeletedEntry(deps, entry)
}

/** Promote a complete delivery atomically; never downgrade an existing manual entry. */
export function retainEntries(deps: FileManagerDeps, ids: readonly FileEntryId[]): FileEntry[] {
  return deps.fileEntryService.withWriteTx((tx) =>
    ids.map((id) => {
      const entry = deps.fileEntryService.getByIdTx(tx, id)
      if (entry.origin !== 'internal' || entry.deletedAt !== undefined) {
        throw DataApiErrorFactory.invalidOperation('retain entries', `File entry ${id} is not an active internal entry`)
      }
      return entry.cleanupPolicy === 'manual'
        ? entry
        : deps.fileEntryService.updateTx(tx, id, { cleanupPolicy: 'manual' })
    })
  )
}

export async function deleteUnreferencedInternalEntry(deps: FileManagerDeps, id: FileEntryId): Promise<boolean> {
  return deps.contentWriteLock.runExclusive(id, () =>
    runPathMutationExclusive(() => deleteUnreferencedInternalEntryLocked(deps, id))
  )
}

async function deleteUnreferencedInternalEntryLocked(deps: FileManagerDeps, id: FileEntryId): Promise<boolean> {
  const entry = deps.fileEntryService.withWriteTx((tx) => {
    const current = deps.fileEntryService.findByIdTx(tx, id)
    if (!current || current.origin !== 'internal' || deps.fileRefService.countPersistentRefsByEntryIdTx(tx, id) > 0) {
      return null
    }
    deps.fileEntryService.deleteTx(tx, id)
    return current
  })
  if (!entry) return false
  await cleanupDeletedEntry(deps, entry)
  return true
}

export async function deleteInternalTemporaryEntry(deps: FileManagerDeps, id: FileEntryId): Promise<void> {
  return deps.contentWriteLock.runExclusive(id, () =>
    runPathMutationExclusive(() => deleteInternalTemporaryEntryLocked(deps, id))
  )
}

async function deleteInternalTemporaryEntryLocked(deps: FileManagerDeps, id: FileEntryId): Promise<void> {
  const entry = deps.fileEntryService.getById(id)
  if (entry.origin !== 'internal' || entry.cleanupPolicy !== 'delete_when_unreferenced') {
    throw DataApiErrorFactory.invalidOperation(
      'delete retained temporary file',
      `File entry ${id} must be an automatic internal entry`
    )
  }
  await fsRemove(resolvePhysicalPath(entry))
  deps.versionCache.invalidate(entry.id)
  deps.fileEntryService.withWriteTx((tx) => permanentDeleteTx(deps, tx, id))
}

function assertUnreferenced(deps: FileManagerDeps, tx: DbOrTx, id: FileEntryId, operation: string): void {
  if (deps.fileRefService.countPersistentRefsByEntryIdTx(tx, id) > 0) {
    throw DataApiErrorFactory.invalidOperation(operation, `File entry ${id} is still referenced`)
  }
}

function permanentDeleteFromTrashTx(deps: FileManagerDeps, tx: DbOrTx, id: FileEntryId): FileEntry {
  const entry = deps.fileEntryService.getByIdTx(tx, id)
  if (entry.origin !== 'internal' || entry.deletedAt == null) {
    throw DataApiErrorFactory.invalidOperation(
      'permanently delete file from Trash',
      `File entry ${id} must be an internal file in the Recycle Bin`
    )
  }
  assertUnreferenced(deps, tx, id, 'permanently delete file from Trash')
  deps.fileEntryService.deleteTx(tx, id)
  return entry
}

export async function permanentDeleteFromTrash(deps: FileManagerDeps, id: FileEntryId): Promise<void> {
  return deps.contentWriteLock.runExclusive(id, () =>
    runPathMutationExclusive(() => permanentDeleteFromTrashLocked(deps, id))
  )
}

async function permanentDeleteFromTrashLocked(deps: FileManagerDeps, id: FileEntryId): Promise<void> {
  const entry = deps.fileEntryService.withWriteTx((tx) => permanentDeleteFromTrashTx(deps, tx, id))
  await cleanupDeletedEntry(deps, entry)
}

export async function removeExternalFromLibrary(deps: FileManagerDeps, id: FileEntryId): Promise<void> {
  return deps.contentWriteLock.runExclusive(id, async () => {
    const pending = await runPathMutationExclusive(() => removeExternalFromLibraryIfAllowed(deps, id))
    if (!pending) return

    const status = await getPathStatus(pending.externalPath)
    if (status.ok || status.reason !== 'missing') {
      throw DataApiErrorFactory.invalidOperation('remove file from library', `File entry ${id} is still referenced`)
    }
    await runPathMutationExclusive(() => removeExternalFromLibraryIfAllowed(deps, id, pending.externalPath))
  })
}

async function removeExternalFromLibraryIfAllowed(
  deps: FileManagerDeps,
  id: FileEntryId,
  missingPath?: ExternalFileEntry['externalPath']
): Promise<ExternalFileEntry | undefined> {
  const result = deps.fileEntryService.withWriteTx((tx) => {
    const entry = deps.fileEntryService.getByIdTx(tx, id)
    const operation = 'remove file from library'
    if (entry.origin !== 'external') {
      throw DataApiErrorFactory.invalidOperation(operation, `File entry ${id} must be an external file`)
    }
    if (missingPath !== undefined && entry.externalPath !== missingPath) {
      throw DataApiErrorFactory.invalidOperation(operation, `File entry ${id} changed during removal`)
    }
    if (missingPath !== undefined || deps.fileRefService.countPersistentRefsByEntryIdTx(tx, id) > 0) {
      if (deps.fileRefService.hasProtectedRefsForMissingExternalEntryTx(tx, id)) {
        throw DataApiErrorFactory.invalidOperation(operation, `File entry ${id} is still referenced`)
      }
      if (missingPath === undefined) return { kind: 'check-path' as const, entry }
    }
    deps.fileEntryService.deleteTx(tx, id)
    return { kind: 'removed' as const, entry }
  })
  if (result.kind === 'check-path') return result.entry
  await cleanupDeletedEntry(deps, result.entry)
  return undefined
}

function aggregateWriteTx<T>(
  deps: FileManagerDeps,
  ids: readonly FileEntryId[],
  op: (tx: DbOrTx, id: FileEntryId) => T
): BatchMutationResult {
  const succeeded: FileEntryId[] = []
  const failed: BatchMutationResult['failed'] = []
  deps.fileEntryService.withWriteTx((tx) => {
    for (const id of ids) {
      try {
        op(tx, id)
        succeeded.push(id)
      } catch (err) {
        // Wire format only carries `.message` (string), so the stack is lost in
        // BatchMutationResult. Side-channel through the logger keeps it
        // available for postmortem without changing the consumer-facing shape.
        logger.warn('batch op item failed', { id, err })
        failed.push({ id, error: (err as Error).message })
      }
    }
  })
  return { succeeded, failed }
}

export function batchTrash(deps: FileManagerDeps, ids: readonly FileEntryId[]): BatchMutationResult {
  return aggregateWriteTx(deps, ids, (tx, id) => trashTx(deps, tx, id))
}

export function batchRestore(deps: FileManagerDeps, ids: readonly FileEntryId[]): BatchMutationResult {
  return aggregateWriteTx(deps, ids, (tx, id) => restoreTx(deps, tx, id))
}

async function aggregatePerEntry(
  ids: readonly FileEntryId[],
  op: (id: FileEntryId) => Promise<void>
): Promise<BatchMutationResult> {
  const succeeded: FileEntryId[] = []
  const failed: BatchMutationResult['failed'] = []
  for (const id of ids) {
    try {
      await op(id)
      succeeded.push(id)
    } catch (err) {
      logger.warn('batch op item failed', { id, err })
      failed.push({ id, error: (err as Error).message })
    }
  }
  return { succeeded, failed }
}

export function batchPermanentDeleteFromTrash(
  deps: FileManagerDeps,
  ids: readonly FileEntryId[]
): Promise<BatchMutationResult> {
  return aggregatePerEntry(ids, (id) => permanentDeleteFromTrash(deps, id))
}

export function batchRemoveFromLibrary(
  deps: FileManagerDeps,
  ids: readonly FileEntryId[]
): Promise<BatchMutationResult> {
  return aggregatePerEntry(ids, (id) => removeExternalFromLibrary(deps, id))
}
