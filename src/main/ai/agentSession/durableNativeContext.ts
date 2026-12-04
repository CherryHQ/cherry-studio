import { linkSync, lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs'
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

/** Publish only an initialized backend; existing stores remain exclusive and strictly validated. */
export async function createDurableBackend(backendId: string) {
  const { openNodeSqliteStorage, createSession, backendDocument, nativeContext } = await loadDurableStorage()
  const store = contexts.durableStore(backendId)
  if (store.state !== 'creating') throw new Error('Native backend is already initialized')
  const path = durablePath(store)
  let staging: string | undefined
  let stagedPath: string | undefined
  let quarantinePath: string | undefined
  let operation = 'mkdir'
  let attempt: 'initial' | 'retry' = 'initial'
  let initialCollision: unknown
  try {
    mkdirSync(dirname(path), { recursive: true })
    operation = 'staging'
    staging = mkdtempSync(application.getPath('feature.agents.durable.stores', `.${store.id}-`))
    stagedPath = join(staging, 'store.sqlite')
    operation = 'initialize'
    const storage = await openNodeSqliteStorage(stagedPath)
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
    // Native close checkpoints the WAL; linking publishes the complete store without replacing an existing one.
    operation = 'link'
    try {
      linkSync(stagedPath, path)
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException
      if (code !== 'EEXIST' && code !== 'EISDIR') throw error
      initialCollision = error
      operation = 'inspect'
      const occupant = lstatSync(path)
      if (occupant.isSymbolicLink() || !occupant.isDirectory()) {
        operation = 'link'
        throw error
      }
      operation = 'quarantine'
      const quarantine = mkdtempSync(application.getPath('feature.agents.durable.stores', `.quarantine-${store.id}-`))
      quarantinePath = join(quarantine, 'occupant')
      operation = 'rename'
      renameSync(path, quarantinePath)
      logger.warn('Moved durable store directory aside', { backendId, code, quarantinePath })
      operation = 'link'
      attempt = 'retry'
      linkSync(stagedPath, path)
    }
  } catch (error) {
    const { code, errno, syscall } = error as NodeJS.ErrnoException
    if (operation !== 'link' || code !== 'EEXIST') {
      Object.assign(error as Error, { i18nKey: DURABLE_STORAGE_ERROR_I18N_KEY })
      logger.error('Failed to publish durable store', {
        backendId,
        operation,
        attempt,
        code,
        errno,
        syscall,
        sourcePath: stagedPath,
        destinationPath: path,
        quarantinePath,
        error,
        initialCollision
      })
    }
    throw error
  } finally {
    if (staging) {
      // The staging copy's removal races the last writes reaching the
      // directory: it can still be ENOTEMPTY after the store is published,
      // on filesystems whose deletions lag behind an open file (#26420).
      // The removal is best-effort — the store is already linked, the
      // staging copy holds nothing the store does not — so a few short
      // retries are made and one that never empties is left for a later
      // run rather than failing the turn that just published its store.
      let removed = false
      let lastError: unknown
      for (let i = 0; i < 3; i++) {
        try {
          rmSync(staging, { recursive: true, force: true })
          removed = true
          break
        } catch (error) {
          lastError = error
          if ((error as NodeJS.ErrnoException).code !== 'ENOTEMPTY' || i === 2) break
          await new Promise((resolve) => setTimeout(resolve, 50 * (i + 1)))
        }
      }
      if (!removed) {
        const error = lastError
        Object.assign(error as Error, { i18nKey: DURABLE_STORAGE_ERROR_I18N_KEY })
        logger.error('Failed to clean up durable store staging', {
          backendId,
          operation: 'cleanup',
          attempt,
          code: (error as NodeJS.ErrnoException).code,
          errno: (error as NodeJS.ErrnoException).errno,
          syscall: (error as NodeJS.ErrnoException).syscall,
          sourcePath: stagedPath,
          destinationPath: path,
          quarantinePath,
          error,
          initialCollision
        })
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
    storage = await SqliteStorage.openExisting(
      mode === 'ro'
        ? await openNodeSqliteDatabase(path, { mode: 'read-only' })
        : new NodeSqliteDatabase(new DatabaseSync(uri, { timeout: 5000 }))
    )
  } catch (error) {
    throw Object.assign(error as Error, { i18nKey: DURABLE_STORAGE_ERROR_I18N_KEY })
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
  return doc?.version === 1 && doc.value.contextId === contextId
}

/** Recover the native identity from the same commit that created the root conversation. */
export async function prepareDurableRoot(contextId: string) {
  const context = contexts.context(contextId)
  if (!context.durableStoreId) throw new Error('Pi Durable context requires durableStoreId')
  const store = contexts.durableStore(context.durableStoreId)
  try {
    if (store.state === 'bound' && !lstatSync(durablePath(store), { throwIfNoEntry: false }))
      return unavailableNativeContext(context, 'Durable store is missing')
  } catch (error) {
    throw Object.assign(error as Error, { i18nKey: DURABLE_STORAGE_ERROR_I18N_KEY })
  }
  if (store.state === 'creating') {
    try {
      await createDurableBackend(store.id)
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code !== 'EEXIST' ||
        (error as { i18nKey?: string }).i18nKey === DURABLE_STORAGE_ERROR_I18N_KEY
      )
        throw error
    }
  }
  const storage = await reconcileDurableBackend(store.id)
  const { nativeContext } = await loadDurableStorage()
  const identity = await durableContextIdentity()
  try {
    const expected = context.nativeThreadId ?? undefined
    let nativeId = expected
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
    throw error
  }
}
