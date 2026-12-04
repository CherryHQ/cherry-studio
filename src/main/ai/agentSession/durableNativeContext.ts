import { lstatSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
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

const PRODUCT_CONTEXT_KIND = 'cherry.product-context'
const DURABLE_STORAGE_ERROR_I18N_KEY = 'durable_storage_failed'
const DEFAULT_WAL_AUTO_CHECKPOINT_PAGES = 1_000
const DEFAULT_BUSY_TIMEOUT_MS = 5_000
const NATIVE_STORE_DEFECT = Symbol('native-store-defect')
const NATIVE_SQLITE_METHODS = new Set<PropertyKey>(['exec', 'run', 'runCounted', 'get', 'all', 'transaction'])
const STORE_DEFECT_MESSAGE_RE =
  /database disk image is malformed|file is not a database|no such table:|Durable SQLite schema requires explicit migration|Durable SQLite metadata is invalid|Native backend identity does not match|Durable context identity does not match/i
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
  const [native, sqlite, node, { BACKGROUND_CONTEXT }] = await Promise.all([
    import('@earendil-works/pi-durable'),
    import('@earendil-works/pi-durable/storage/sqlite'),
    import('@earendil-works/pi-durable/storage/sqlite/node'),
    import('@earendil-works/chord/context')
  ])
  const backendDocument = native.defineDoc({
    kind: 'cherry.runtime-backend',
    version: 1,
    scope: 'session',
    checkpointWhen: () => false,
    initial: () => ({ backendId: '' })
  })
  return { ...native, ...sqlite, ...node, nativeContext: BACKGROUND_CONTEXT, backendDocument }
}

function durablePath(store: AgentDurableStoreRow): string {
  return application.getPath('feature.agents.durable.stores', store.fileName)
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
  return Object.assign(new Error(message, { cause }), { i18nKey: DURABLE_STORAGE_ERROR_I18N_KEY })
}

function matchesStoreDefect(candidate: unknown): boolean {
  if (!candidate || typeof candidate !== 'object') return false
  const { errcode, message } = candidate as { errcode?: unknown; message?: unknown }
  if (errcode === 11 || errcode === 26) return true
  return typeof message === 'string' && STORE_DEFECT_MESSAGE_RE.test(message)
}

export function isStoreDefectError(error: unknown): boolean {
  if (matchesStoreDefect(error)) return true
  if (error && typeof error === 'object' && 'cause' in error) {
    return matchesStoreDefect((error as { cause?: unknown }).cause)
  }
  return false
}

export function markNativeStoreDefect<T>(error: T): T {
  if (error && typeof error === 'object') {
    ;(error as Record<symbol, unknown>)[NATIVE_STORE_DEFECT] = true
  }
  return error
}

export function isNativeStoreDefectError(error: unknown): boolean {
  if (error && typeof error === 'object') {
    if ((error as Record<symbol, unknown>)[NATIVE_STORE_DEFECT] === true) return true
    if ('cause' in error) {
      const { cause } = error as { cause?: unknown }
      if (cause && typeof cause === 'object' && (cause as Record<symbol, unknown>)[NATIVE_STORE_DEFECT] === true) {
        return true
      }
    }
  }
  return false
}

function tagNativeStorageDefects<T extends object>(db: T): T {
  return new Proxy(db, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target)
      if (typeof value !== 'function') return value
      if (!NATIVE_SQLITE_METHODS.has(prop)) return value.bind(target)
      return (...args: unknown[]) => {
        try {
          const result = (value as (...args: unknown[]) => unknown).apply(target, args)
          if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
            return (result as Promise<unknown>).catch((error: unknown) => {
              if (isStoreDefectError(error)) markNativeStoreDefect(error)
              throw error
            })
          }
          return result
        } catch (error) {
          if (isStoreDefectError(error)) markNativeStoreDefect(error)
          throw error
        }
      }
    }
  })
}

/** Publish an initialized backend atomically via a sibling temp file and rename without overwriting residues. */
export async function createDurableBackend(backendId: string) {
  const { openNodeSqliteStorage, createSession, backendDocument, nativeContext } = await loadDurableStorage()
  const store = contexts.durableStore(backendId)
  if (store.state !== 'creating') throw new Error('Native backend is already initialized')
  const path = durablePath(store)
  const tempPath = join(
    dirname(path),
    `.${store.id}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.tmp`
  )
  let published = false
  const refuseExistingTarget = () => {
    if (!hasDurableTargetOrSidecar(path)) return
    throw Object.assign(new Error(`EEXIST: durable store path or sidecar already exists at "${path}"`), {
      code: 'EEXIST',
      path
    })
  }
  try {
    refuseExistingTarget()
    mkdirSync(dirname(path), { recursive: true })
    const storage = await openNodeSqliteStorage(tempPath)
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
    refuseExistingTarget()
    // Native close checkpoints the WAL; renaming publishes the complete store atomically.
    renameSync(tempPath, path)
    published = true
  } catch (cause) {
    logger.error('Failed to publish durable store', { backendId, path, tempPath, error: cause })
    throw durableStorageError(`Could not initialize the work session database at "${path}"`, cause)
  } finally {
    if (!published) {
      for (const candidate of [tempPath, `${tempPath}-wal`, `${tempPath}-shm`]) {
        try {
          rmSync(candidate, { force: true })
        } catch (error) {
          logger.warn('Failed to clean up durable store temp file', { backendId, tempPath: candidate, error })
        }
      }
    }
  }
  contexts.bindDurableStore(store.id)
  return contexts.durableStore(store.id)
}

export async function openDurableStorage(store: AgentDurableStoreRow, mode: 'ro' | 'rw' = 'rw'): Promise<Storage> {
  const { SqliteStorage, NodeSqliteDatabase, openNodeSqliteDatabase, backendDocument, nativeContext } =
    await loadDurableStorage()
  const path = durablePath(store)
  const uri = pathToFileURL(path)
  uri.searchParams.set('mode', mode)
  let storage: Storage
  try {
    let db: InstanceType<typeof NodeSqliteDatabase>
    if (mode === 'ro') {
      db = await openNodeSqliteDatabase(path, { mode: 'read-only' })
    } else {
      db = new NodeSqliteDatabase(new DatabaseSync(uri, { timeout: DEFAULT_BUSY_TIMEOUT_MS }))
      try {
        await db.exec('PRAGMA synchronous = NORMAL')
        await db.exec(`PRAGMA wal_autocheckpoint = ${DEFAULT_WAL_AUTO_CHECKPOINT_PAGES}`)
      } catch (error) {
        await db.close().catch(() => undefined)
        throw error
      }
    }
    storage = await SqliteStorage.openExisting(tagNativeStorageDefects(db))
  } catch (cause) {
    const err = durableStorageError(`Could not open the work session database at "${path}"`, cause)
    if (isNativeStoreDefectError(cause) || isStoreDefectError(cause)) markNativeStoreDefect(err)
    throw err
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
    if (doc?.version !== 1 || doc.value.backendId !== store.id)
      throw markNativeStoreDefect(new Error('Native backend identity does not match'))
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
  return doc?.version === 1 && doc.value.contextId === contextId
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
  if (store.state === 'creating') {
    if (stat?.isFile()) {
      try {
        storage = await reconcileDurableBackend(store.id)
      } catch (error) {
        if (!isNativeStoreDefectError(error)) throw error
        logger.warn('Durable store path has unusable uncommitted residue; rebuilding context with a new store', {
          contextId,
          durableStoreId: store.id,
          path,
          error
        })
        return unavailableNativeContext(context, 'Durable store path has unusable residue')
      }
    } else if (hasSidecars) {
      logger.warn('Durable store path has stale sidecars; rebuilding context with a new store', {
        contextId,
        durableStoreId: store.id,
        path
      })
      return unavailableNativeContext(context, 'Durable store path has stale sidecars')
    } else {
      await createDurableBackend(store.id)
      storage = await reconcileDurableBackend(store.id)
    }
  } else {
    try {
      storage = await reconcileDurableBackend(store.id)
    } catch (error) {
      if (isNativeStoreDefectError(error)) {
        logger.warn('Durable store is corrupted or invalid; marking context unavailable for rebuild', {
          contextId,
          durableStoreId: store.id,
          path,
          error
        })
        return unavailableNativeContext(context, 'Durable store is corrupted or invalid')
      }
      throw error
    }
  }
  const { nativeContext } = await loadDurableStorage()
  const identity = await durableContextIdentity()
  try {
    const expected = context.nativeThreadId ?? undefined
    let nativeId = expected
    if (nativeId) {
      const id = Number(nativeId) as ConversationId
      if (!(await matchesDurableContext(storage, id, contextId, nativeContext))) {
        if (await storage.conversation(id, nativeContext))
          throw markNativeStoreDefect(new Error('Durable context identity does not match'))
        nativeId = undefined
      }
    }
    if (!nativeId) {
      let cursor: Parameters<Storage['scanConversations']>[2]
      do {
        const page = await storage.scanConversations({}, 256, cursor, nativeContext)
        for (const conversation of page.items) {
          if (!(await matchesDurableContext(storage, conversation.id, contextId, nativeContext))) continue
          if (nativeId) throw markNativeStoreDefect(new Error('Durable context identity does not match'))
          nativeId = String(conversation.id)
        }
        cursor = page.next
      } while (cursor)
      if (expected) {
        if (nativeId) throw markNativeStoreDefect(new Error('Durable context identity does not match'))
        return storage
          .close(nativeContext)
          .then(() => unavailableNativeContext(context, 'Durable conversation is missing'))
      }
    }
    if (nativeId && (context.status === 'pending' || !context.nativeThreadId)) {
      contexts.bindContext(contextId, nativeId)
    }
    return {
      storage,
      nativeId,
      init: async (tx: Tx, id: ConversationId) => {
        const doc = await tx.doc(identity, id)
        doc.contextId = contextId
      }
    }
  } catch (error) {
    await storage.close(nativeContext)
    if (store.state === 'bound' && isNativeStoreDefectError(error)) {
      logger.warn('Durable context is corrupted or mismatched; marking context unavailable for rebuild', {
        contextId,
        durableStoreId: store.id,
        path,
        error
      })
      return unavailableNativeContext(context, 'Durable context is corrupted or mismatched')
    }
    throw error
  }
}
