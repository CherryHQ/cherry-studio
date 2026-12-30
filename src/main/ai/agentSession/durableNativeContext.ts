import { lstatSync, mkdirSync, rmSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'

import type { Context } from '@earendil-works/chord/context'
import type { Storage, Tx, ConversationId } from '@earendil-works/pi-durable'

import { application } from '@application'
import type { LookupInput } from '@cherrystudio/agent-runtime'
import type { AgentDurableStoreRow } from '@data/db/schemas/agentDurableStore'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'
import { loggerService } from '@logger'
import { unavailableNativeContext } from '@main/ai/runtime/types'

import {
  DurableStoreIdentityMismatchError,
  DurableStoreMigrationRequiredError,
  inspectDurableStoreSchema,
  migrateDurableStoreIfNeeded,
  type DurableStoreMigrationPolicy
} from './durableStoreMigration'

export { DurableStoreMigrationRequiredError, type DurableStoreMigrationPolicy }

const PRODUCT_CONTEXT_KIND = 'cherry.product-context'
const DURABLE_STORAGE_ERROR_I18N_KEY = 'durable_storage_failed'
const DURABLE_DATABASE_ERROR_I18N_KEY = 'durable_database_failed'
const DURABLE_SQLITE_ERROR_I18N_KEY = 'durable_sqlite_failed'
// SQLite primary codes for PERM, BUSY, LOCKED, READONLY, IOERR, FULL and CANTOPEN.
const SQLITE_ACCESS_CODES = new Set([3, 5, 6, 8, 10, 13, 14])
const DEFAULT_BUSY_TIMEOUT_MS = 5_000
const STORE_DEFECT_MESSAGE_RE =
  /database disk image is malformed|file is not a database|no such table:|Durable SQLite schema requires explicit migration|Durable SQLite metadata is (?:invalid|missing)|Native backend identity does not match|Durable context identity does not match|Document .* (?:is missing a required base|crosses a stored version boundary without a base)|Fork source document .* (?:cannot be read|does not match the copied record)|unresolvable path:|unsafe path segment:/i
const logger = loggerService.withContext('durableNativeContext')

export async function durableContextIdentity() {
  const { defineDoc } = await import('@earendil-works/pi-durable')
  return defineDoc({
    kind: PRODUCT_CONTEXT_KIND,
    version: 1,
    scope: 'conversation',
    history: 'latest',
    fork: 'initial',
    checkpointWhen: () => false,
    initial: () => ({ contextId: '' })
  })
}

async function loadDurableStorage() {
  const [native, sqlite, node, { BACKGROUND_CONTEXT }, { apply }] = await Promise.all([
    import('@earendil-works/pi-durable'),
    import('@earendil-works/pi-durable/storage/sqlite'),
    import('@earendil-works/pi-durable/storage/sqlite/node'),
    import('@earendil-works/chord/context'),
    import('@earendil-works/chord/delta')
  ])
  const backendDocument = native.defineDoc({
    kind: 'cherry.runtime-backend',
    version: 1,
    scope: 'session',
    checkpointWhen: () => false,
    initial: () => ({ backendId: '' })
  })
  return { ...native, ...sqlite, ...node, nativeContext: BACKGROUND_CONTEXT, applyDelta: apply, backendDocument }
}

function durablePath(store: AgentDurableStoreRow): string {
  return application.getPath('feature.agents.durable.stores', store.fileName)
}

function isDocumentValue(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

export type DurableStoreFileState = 'present' | 'missing' | 'non-file' | 'inaccessible'

export function probeDurableStoreFile(store: AgentDurableStoreRow): DurableStoreFileState {
  try {
    const stat = lstatSync(durablePath(store), { throwIfNoEntry: false })
    if (!stat) return 'missing'
    return !stat.isSymbolicLink() && stat.isFile() ? 'present' : 'non-file'
  } catch {
    return 'inaccessible'
  }
}

function hasDurableSidecars(path: string): boolean {
  return ['-wal', '-shm', '-journal'].some((suffix) =>
    Boolean(lstatSync(`${path}${suffix}`, { throwIfNoEntry: false }))
  )
}

function hasDurableTargetOrSidecar(path: string): boolean {
  return Boolean(lstatSync(path, { throwIfNoEntry: false })) || hasDurableSidecars(path)
}

function durableStorageError(message: string, cause: unknown): Error {
  const detail = cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : ''
  const fullMessage = detail && !message.includes(detail) ? `${message}: ${detail}` : message
  return Object.assign(new Error(fullMessage, { cause }), { i18nKey: resolveDurableErrorI18nKey(cause) })
}

function matchesStoreDefect(candidate: unknown): boolean {
  if (!candidate || typeof candidate !== 'object') return false
  const { errcode, message } = candidate as { errcode?: unknown; message?: unknown }
  if (errcode === 11 || errcode === 26) return true
  return typeof message === 'string' && STORE_DEFECT_MESSAGE_RE.test(message)
}

function isStoreDefectError(error: unknown): boolean {
  if (matchesStoreDefect(error)) return true
  if (error && typeof error === 'object' && 'cause' in error) {
    return matchesStoreDefect((error as { cause?: unknown }).cause)
  }
  return false
}

/** Whether an error proves the durable SQLite file is unreadable as native history. */
export function isDurableStoreDefect(error: unknown): boolean {
  if (isStoreDefectError(error)) return true
  for (let depth = 0; error instanceof Error && depth < 4; depth += 1) {
    if ((error as Error & { i18nKey?: unknown }).i18nKey === DURABLE_DATABASE_ERROR_I18N_KEY) return true
    error = error.cause
  }
  return false
}

function resolveDurableErrorI18nKey(cause: unknown): string {
  if (isStoreDefectError(cause)) return DURABLE_DATABASE_ERROR_I18N_KEY
  let databaseError = false
  for (let depth = 0; cause instanceof Error && depth < 5; depth++, cause = cause.cause) {
    const { code, errcode } = cause as NodeJS.ErrnoException & { errcode?: number }
    if (
      (errcode !== undefined && SQLITE_ACCESS_CODES.has(errcode & 0xff)) ||
      /^(EACCES|EPERM|ENOSPC|EROFS|EBUSY|EMFILE|ENFILE|SQLITE_(CANTOPEN|FULL|READONLY|IOERR|PERM|BUSY|LOCKED)(_|$))/.test(
        code ?? ''
      ) ||
      /unable to open database file|database or disk is full|readonly database|disk I\/O error|database is locked/i.test(
        cause.message
      )
    )
      return DURABLE_STORAGE_ERROR_I18N_KEY
    if (matchesStoreDefect(cause)) return DURABLE_DATABASE_ERROR_I18N_KEY
    if (code === 'ERR_SQLITE_ERROR' || code?.startsWith('SQLITE_')) databaseError = true
  }
  return databaseError ? DURABLE_SQLITE_ERROR_I18N_KEY : DURABLE_STORAGE_ERROR_I18N_KEY
}

function collectDurableInitDiagnostics(path: string) {
  const diagnostics: Record<string, unknown> = {}
  try {
    const file = lstatSync(path, { throwIfNoEntry: false })
    diagnostics.files = {
      database: file?.size ?? null,
      wal: lstatSync(path + '-wal', { throwIfNoEntry: false })?.size ?? null,
      shm: lstatSync(path + '-shm', { throwIfNoEntry: false })?.size ?? null,
      journal: lstatSync(path + '-journal', { throwIfNoEntry: false })?.size ?? null
    }
    if (file?.isFile()) {
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        diagnostics.journalMode = db.prepare('PRAGMA journal_mode').get()?.journal_mode
        const tables = db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all()
          .map((row) => row.name)
        diagnostics.tables = tables
        if (tables.includes('durable_schema')) {
          diagnostics.schemaVersion = db
            .prepare('SELECT version FROM durable_schema WHERE singleton = 1')
            .get()?.version
        }
      } finally {
        db.close()
      }
    }
  } catch (error) {
    diagnostics.error = String(error)
  }
  return diagnostics
}

/** Initialize a durable backend database directly at its unique target path without overwriting residues. */
export async function createDurableBackend(backendId: string) {
  const { openNodeSqliteStorage, createSession, backendDocument, nativeContext } = await loadDurableStorage()
  const store = contexts.durableStore(backendId)
  if (store.state !== 'creating') throw new Error('Native backend is already initialized')
  const path = durablePath(store)
  let created = false
  let initialized = false
  try {
    if (hasDurableTargetOrSidecar(path)) {
      throw Object.assign(new Error(`EEXIST: durable store path or sidecar already exists at "${path}"`), {
        code: 'EEXIST',
        path
      })
    }
    mkdirSync(dirname(path), { recursive: true })
    created = true
    const storage = await openNodeSqliteStorage(path)
    const session = createSession(storage)
    try {
      const { recoveryIndex } = await import('@cherrystudio/agent-runtime-pi-durable')
      await session.commit(async (tx) => {
        ;(await tx.doc(recoveryIndex)).initialized = true
        const marker = await tx.doc(backendDocument)
        marker.backendId = store.id
      }, nativeContext)
    } finally {
      await session.close(nativeContext)
    }
    initialized = true
  } catch (cause) {
    const diagnostics = isStoreDefectError(cause) ? collectDurableInitDiagnostics(path) : undefined
    logger.error('Failed to initialize durable store', { backendId, path, diagnostics, error: cause })
    throw durableStorageError(`Could not initialize the work session database at "${path}"`, cause)
  } finally {
    if (created && !initialized) {
      for (const candidate of [path, `${path}-wal`, `${path}-shm`, `${path}-journal`]) {
        try {
          rmSync(candidate, { force: true })
        } catch (error) {
          logger.warn('Failed to clean up durable store file', { backendId, path: candidate, error })
        }
      }
    }
  }
  contexts.bindDurableStore(store.id)
  return contexts.durableStore(store.id)
}

export interface OpenDurableStorageOptions {
  /**
   * Controls whether an owned legacy SQLite store (`1 <= version < CURRENT_SQLITE_SCHEMA_VERSION`)
   * may be migrated via `durableStoreMigration.ts` before opening. Pass `'forbid'` for strict
   * zero-write probes such as closed-store compaction.
   */
  readonly migration?: DurableStoreMigrationPolicy
}

export async function openDurableStorage(
  store: AgentDurableStoreRow,
  mode: 'ro' | 'rw' = 'rw',
  options?: OpenDurableStorageOptions
): Promise<Storage> {
  const {
    SqliteStorage,
    CURRENT_SQLITE_SCHEMA_VERSION,
    NodeSqliteDatabase,
    openNodeSqliteDatabase,
    applyDelta,
    backendDocument,
    nativeContext
  } = await loadDurableStorage()
  const path = durablePath(store)
  const openRawDb = () => {
    if (mode === 'ro') return openNodeSqliteDatabase(path, { mode: 'read-only' })
    const uri = pathToFileURL(path)
    uri.searchParams.set('mode', 'rw')
    return Promise.resolve(new NodeSqliteDatabase(new DatabaseSync(uri, { timeout: DEFAULT_BUSY_TIMEOUT_MS })))
  }
  let storage: Storage
  try {
    let db = await openRawDb()
    let inspection: Awaited<ReturnType<typeof inspectDurableStoreSchema>>
    try {
      inspection = await inspectDurableStoreSchema(db, CURRENT_SQLITE_SCHEMA_VERSION)
    } catch (error) {
      await db.close().catch(() => undefined)
      throw error
    }
    if (inspection.status === 'migratable') {
      await db.close().catch(() => undefined)
      await migrateDurableStoreIfNeeded({
        path,
        expectedBackendId: store.id,
        inspection,
        policy: options?.migration ?? 'allow',
        deps: {
          SqliteStorage,
          currentSchemaVersion: CURRENT_SQLITE_SCHEMA_VERSION,
          NodeSqliteDatabase,
          openNodeSqliteDatabase,
          applyDelta,
          backendKind: backendDocument.definition.kind,
          nativeContext,
          busyTimeoutMs: DEFAULT_BUSY_TIMEOUT_MS
        }
      })
      db = await openRawDb()
    }
    storage = await SqliteStorage.openExisting(db)
  } catch (cause) {
    if (cause instanceof DurableStoreIdentityMismatchError || cause instanceof DurableStoreMigrationRequiredError) {
      throw cause
    }
    throw durableStorageError(`Could not open the work session database at "${path}"`, cause)
  }
  try {
    const marker = await storage.findDocument(
      {
        kind: backendDocument.definition.kind,
        scope: { kind: 'session' }
      },
      'current',
      nativeContext
    )
    const doc = marker && (await storage.document(marker.id, 'current', nativeContext))
    const value = doc?.value
    if (doc?.version !== 1 || !isDocumentValue(value) || value.backendId !== store.id)
      throw new Error('Native backend identity does not match')
    return storage
  } catch (error) {
    await storage.close(nativeContext)
    throw error
  }
}

export const lookupStoredDurableInput: LookupInput = async (thread, inputId, legacyId) => {
  const [{ readDurableInput }, { BACKGROUND_CONTEXT }] = await Promise.all([
    import('@cherrystudio/agent-runtime-pi-durable'),
    import('@earendil-works/chord/context')
  ])
  const storage = await openDurableStorage(contexts.durableStore(thread.backendId), 'ro')
  try {
    return await readDurableInput(storage, thread, inputId, legacyId)
  } finally {
    await storage.close(BACKGROUND_CONTEXT)
  }
}

export async function reconcileDurableBackend(backendId: string): Promise<Storage> {
  const store = contexts.durableStore(backendId)
  const storage = await openDurableStorage(store)
  try {
    if (store.state === 'creating') contexts.bindDurableStore(store.id)
    return storage
  } catch (error) {
    const { nativeContext } = await loadDurableStorage()
    await storage.close(nativeContext)
    throw error
  }
}

export async function matchesDurableContext(
  storage: Storage,
  id: ConversationId,
  contextId: string,
  ctx: Context
): Promise<boolean> {
  const address = await storage.findDocument(
    { kind: PRODUCT_CONTEXT_KIND, scope: { kind: 'conversation', conversationId: id } },
    'current',
    ctx
  )
  const doc = address && (await storage.document(address.id, 'current', ctx))
  const value = doc?.value
  return doc?.version === 1 && isDocumentValue(value) && value.contextId === contextId
}

/** Recover the native identity from the same commit that created the root conversation. */
export async function prepareDurableRoot(contextId: string) {
  const context = contexts.context(contextId)
  if (!context.durableStoreId) throw new Error('Pi Durable context requires durableStoreId')
  const store = contexts.durableStore(context.durableStoreId)
  const path = durablePath(store)
  let stat: ReturnType<typeof lstatSync>
  let hasSidecars: boolean
  try {
    stat = lstatSync(path, { throwIfNoEntry: false })
    hasSidecars = hasDurableSidecars(path)
  } catch (cause) {
    throw durableStorageError(`Could not access the work session database at "${path}"`, cause)
  }
  if (stat && (stat.isSymbolicLink() || !stat.isFile())) {
    logger.warn('Durable store path is not a regular file; rebuilding context with a new store', {
      contextId,
      durableStoreId: store.id,
      path
    })
    return unavailableNativeContext(context, 'Durable store path is not a regular file')
  }
  if (store.state === 'bound' && !stat) return unavailableNativeContext(context, 'Durable store is missing')

  let storage: Storage
  if (store.state === 'creating' && (stat || hasSidecars)) {
    if (stat?.isFile()) {
      try {
        storage = await openDurableStorage(store)
      } catch (error) {
        if (!isStoreDefectError(error)) throw error
        logger.warn('Durable store path has unusable uncommitted residue; rebuilding context with a new store', {
          contextId,
          durableStoreId: store.id,
          path,
          diagnostics: collectDurableInitDiagnostics(path),
          error
        })
        return unavailableNativeContext(context, 'Durable store path has unusable residue', error)
      }
      try {
        contexts.bindDurableStore(store.id)
      } catch (error) {
        const { nativeContext } = await loadDurableStorage()
        await storage.close(nativeContext)
        throw error
      }
    } else {
      logger.warn('Durable store path has stale sidecars; rebuilding context with a new store', {
        contextId,
        durableStoreId: store.id,
        path
      })
      return unavailableNativeContext(context, 'Durable store path has stale sidecars')
    }
  } else {
    if (store.state === 'creating') {
      try {
        await createDurableBackend(store.id)
      } catch (error) {
        const cause = error instanceof Error ? (error.cause as NodeJS.ErrnoException | undefined) : undefined
        if (cause?.code !== 'EEXIST' || cause.path !== path) throw error
        logger.warn('Durable store path became occupied', { contextId, durableStoreId: store.id, path, error })
        return unavailableNativeContext(context, 'Durable store path became occupied', error)
      }
    }
    try {
      storage = await reconcileDurableBackend(store.id)
    } catch (error) {
      if (isStoreDefectError(error)) {
        logger.warn('Durable store is corrupted or invalid; marking context unavailable for rebuild', {
          contextId,
          durableStoreId: store.id,
          path,
          diagnostics: collectDurableInitDiagnostics(path),
          error
        })
        return unavailableNativeContext(context, 'Durable store is corrupted or invalid', error)
      }
      throw error
    }
  }
  const { nativeContext } = await loadDurableStorage()
  const identity = await durableContextIdentity()
  let nativeId: string | undefined
  try {
    const expected = context.nativeThreadId ?? undefined
    nativeId = expected
    if (nativeId) {
      const id = Number(nativeId) as ConversationId
      if (!(await matchesDurableContext(storage, id, contextId, nativeContext))) {
        if (await storage.conversation(id, nativeContext)) throw new Error('Durable context identity does not match')
        nativeId = undefined
      }
    }
    if (!nativeId) {
      let cursor: Parameters<Storage['scanConversations']>[2]
      do {
        const page = await storage.scanConversations({}, 256, cursor, nativeContext)
        for (const conversation of page.items) {
          if (!(await matchesDurableContext(storage, conversation.id, contextId, nativeContext))) continue
          if (nativeId) throw new Error('Durable context identity does not match')
          nativeId = String(conversation.id)
        }
        cursor = page.next
      } while (cursor)
      if (expected) {
        if (nativeId) throw new Error('Durable context identity does not match')
        return storage
          .close(nativeContext)
          .then(() => unavailableNativeContext(context, 'Durable conversation is missing'))
      }
    }
  } catch (error) {
    await storage.close(nativeContext)
    if (store.state === 'bound' && isStoreDefectError(error)) {
      logger.warn('Durable context is corrupted or mismatched; marking context unavailable for rebuild', {
        contextId,
        durableStoreId: store.id,
        path,
        diagnostics: collectDurableInitDiagnostics(path),
        error
      })
      return unavailableNativeContext(context, 'Durable context is corrupted or mismatched', error)
    }
    throw error
  }
  if (nativeId && (context.status === 'pending' || !context.nativeThreadId)) {
    try {
      contexts.bindContext(contextId, nativeId)
    } catch (error) {
      await storage.close(nativeContext)
      throw error
    }
  }
  return {
    storage,
    nativeId,
    init: async (tx: Tx, id: ConversationId) => {
      const doc = await tx.doc(identity, id)
      doc.contextId = contextId
    }
  }
}
