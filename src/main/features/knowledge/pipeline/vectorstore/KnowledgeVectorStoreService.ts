import fs from 'node:fs'

import { and, eq, ne, sql } from 'drizzle-orm'

import { application } from '@application'
import { knowledgeBaseTable, knowledgeItemTable } from '@data/db/schemas/knowledge'
import { loggerService } from '@logger'
import { BaseService, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { CompletedKnowledgeBase, KnowledgeBase } from '@shared/data/types/knowledge'
import { isCompletedKnowledgeBase } from '@shared/data/types/knowledge'

import { deleteKnowledgeBaseDir, getKnowledgeVectorStoreFilePathSync } from '../../pathStorage'
import { openReadonlyBetterSqlite3IndexDriver } from './indexStore/BetterSqlite3Driver'
import { createKnowledgeIndexStoreAtPath } from './indexStore/createIndexStore'
import { assertIndexOwnership, readIndexSchemaVersion } from './indexStore/indexMeta'
import { queryDuplicateContentGroups } from './indexStore/KnowledgeIndexStore'
import type { KnowledgeIndexStore } from './indexStore/KnowledgeIndexStore'
import type { KnowledgeDuplicateGroup } from './indexStore/KnowledgeIndexStore'
import { KNOWLEDGE_INDEX_SCHEMA_VERSION } from './indexStore/schema'

const logger = loggerService.withContext('KnowledgeVectorStoreService')

function assertVectorStoreReadyBase(base: KnowledgeBase): asserts base is CompletedKnowledgeBase {
  if (isCompletedKnowledgeBase(base)) {
    return
  }

  throw DataApiErrorFactory.invalidOperation(
    'openKnowledgeIndexStore',
    `Knowledge base '${base.id}' is not ready for vector store operations`
  )
}

/**
 * Owns the per-base {@link KnowledgeIndexStore} instances (each backed by that
 * base's `.cherry/index.sqlite`), caching one per base id and closing them on
 * shutdown. The cache key is the base id alone: store-shaping config (embedding
 * model / dimensions) is immutable for an existing base — to change it, callers
 * migrate into a new base rather than mutating in place.
 */
@Injectable('KnowledgeVectorStoreService')
@ServicePhase(Phase.WhenReady)
export class KnowledgeVectorStoreService extends BaseService {
  // Opening a store (better-sqlite3 connect + schema + meta) is fully synchronous
  // (see openIndexStore), so getIndexStore/getIndexStoreIfExists are plain sync
  // methods that run to completion in one JS turn — no concurrent call for the
  // same base can ever observe an in-flight open, and a failed open never gets
  // cached (the throw happens before .set() below runs).
  private instanceCache = new Map<string, KnowledgeIndexStore>()
  private readonly pendingDeletions = new Set<Promise<void>>()

  /** Open (or reuse) the base's index store, ensuring its schema exists. */
  getIndexStore(base: KnowledgeBase): KnowledgeIndexStore {
    assertVectorStoreReadyBase(base)

    const cached = this.instanceCache.get(base.id)
    if (cached) {
      logger.debug('Reusing cached knowledge index store', { baseId: base.id })
      return cached
    }

    const store = this.openIndexStore(base)
    this.instanceCache.set(base.id, store)
    logger.info('Opened knowledge index store', { baseId: base.id, cacheSize: this.instanceCache.size })
    return store
  }

  /** Reuse or open the store only if its file already exists on disk; used by cleanup paths that must not create one. */
  getIndexStoreIfExists(base: KnowledgeBase): KnowledgeIndexStore | undefined {
    // No readiness assert here: cleanup must keep working on failed bases (see
    // operation-guards.md — deleteItems intentionally skips the guard, so its
    // delete-subtree job lands here for any base). A failed base never has a
    // store file or cache entry, so it falls through to `undefined` and cleanup
    // proceeds; if a file unexpectedly exists, getIndexStore still asserts.
    const cached = this.instanceCache.get(base.id)
    if (cached) {
      return cached
    }

    if (!this.storeFileExists(base.id)) {
      logger.debug('Knowledge index store does not exist on disk', { baseId: base.id })
      return undefined
    }

    return this.getIndexStore(base)
  }

  /**
   * Non-mutating duplicate-content inspection for the health scan (PR #31422 review F1).
   * Unlike getIndexStore/getIndexStoreIfExists (which route a file-present open through the
   * writable initialization path that RESETS a version-mismatched index), this never
   * creates files, directories or schema, and never resets anything: it reuses a cached
   * store when one is already open, otherwise queries the existing file through a strictly
   * read-only connection. Returns undefined when the base has no index file, and an empty
   * list when a legacy version-mismatched index cannot answer the query — silence over
   * guessing, and the runtime open path still rebuilds it later. An index whose `meta`
   * identity row names another base is refused (PR #31422 review round 2), so the health
   * scan fails loudly instead of answering from foreign content and overwriting the
   * baseline. Unexpected failures
   * (lock contention, corruption) propagate on purpose so the caller can fail the scan
   * loudly instead of persisting a partial baseline (review F5).
   */
  listDuplicateContentGroupsReadOnly(base: KnowledgeBase): KnowledgeDuplicateGroup[] | undefined {
    const cached = this.instanceCache.get(base.id)
    if (cached) {
      return cached.listDuplicateContentGroups()
    }

    if (!this.storeFileExists(base.id)) {
      logger.debug('Knowledge index store does not exist on disk', { baseId: base.id })
      return undefined
    }

    const driver = openReadonlyBetterSqlite3IndexDriver(getKnowledgeVectorStoreFilePathSync(base.id))
    try {
      const storedVersion = readIndexSchemaVersion(driver)
      if (storedVersion !== null && storedVersion !== KNOWLEDGE_INDEX_SCHEMA_VERSION) {
        logger.warn(
          'Knowledge index schema version mismatch — skipping duplicate inspection without touching the file',
          {
            baseId: base.id,
            storedVersion,
            expectedVersion: KNOWLEDGE_INDEX_SCHEMA_VERSION
          }
        )
        return []
      }
      // Read-only twin of the writable open's identity check: refuse a foreign owner
      // before touching its material rows.
      assertIndexOwnership(driver, base.id)
      return queryDuplicateContentGroups(driver)
    } finally {
      driver.close()
    }
  }

  /**
   * Close the cached store and remove the base's entire on-disk footprint
   * (`feature.knowledgebase.data/{baseId}`) — source files, processed artifacts
   * and `index.sqlite` alike. Only safe when deleting the whole base.
   */
  deleteStore(baseId: string): Promise<void> {
    const store = this.instanceCache.get(baseId)

    try {
      this.closeStoreInstance(store)
    } finally {
      this.instanceCache.delete(baseId)
    }

    const deletion = deleteKnowledgeBaseDir(baseId).then(() => {
      logger.info('Deleted knowledge index store', { baseId, hadCachedStore: Boolean(store) })
    })
    this.pendingDeletions.add(deletion)
    void deletion.then(
      () => this.pendingDeletions.delete(deletion),
      () => this.pendingDeletions.delete(deletion)
    )
    return deletion
  }

  protected async onStop(): Promise<void> {
    const storeCount = this.instanceCache.size
    logger.info('Stopping knowledge index stores', { storeCount })

    try {
      for (const [baseId, store] of this.instanceCache.entries()) {
        try {
          this.closeStoreInstance(store)
        } catch (error) {
          logger.error('Failed to close knowledge index store', error as Error, { baseId })
        }
      }
      await Promise.allSettled(this.pendingDeletions)
    } finally {
      this.instanceCache.clear()
      logger.info('Stopped knowledge index stores', { storeCount })
    }
  }

  private openIndexStore(base: CompletedKnowledgeBase): KnowledgeIndexStore {
    // The canonical open sequence (driver → version-aware schema → meta → store) lives in
    // createKnowledgeIndexStoreAtPath, shared with the v1→v2 vector migrator. The empty-index
    // diagnostic runs through the factory's `afterOpen` hook — INSIDE its close-on-throw region
    // and BEFORE the store is returned — so a throwing probe still closes the driver (a leaked
    // index.sqlite handle would later block deleting the base dir on Windows). Keeping this fully
    // synchronous (the factory and the probe are sync) preserves the single-flight open invariant
    // getIndexStore relies on: no `await` runs between its cache-miss and cache-set.
    return createKnowledgeIndexStoreAtPath(getKnowledgeVectorStoreFilePathSync(base.id), {
      baseId: base.id,
      afterOpen: (store) => this.reportInvisibleIndexContents(store, base.id)
    })
  }

  /**
   * Loud-failure guard for an index that mounts cleanly but holds no readable
   * vectors. A freshly migrated or indexed base mounts populated, so an index
   * that holds zero materials while the base still has completed items means the
   * `index.sqlite` was deleted, blanked or replaced — log an error so the
   * silent-empty symptom is diagnosable.
   *
   * Probe failures propagate and fail the open on purpose: swallowing them here
   * would re-silence the deleted-base race this guard exists to expose (an open
   * racing a base deletion recreates an empty file, and the item lookup's
   * NOT_FOUND is what turns that into a loud failure instead of a cached
   * forever-empty store).
   */
  private reportInvisibleIndexContents(store: KnowledgeIndexStore, baseId: string): void {
    if (store.hasAnyMaterial()) {
      return
    }

    const db = application.get('DbService').getDb()
    // Check base existence first so an open racing deleteBase fails loudly with NOT_FOUND.
    const baseRow = db
      .select({ id: knowledgeBaseTable.id })
      .from(knowledgeBaseTable)
      .where(eq(knowledgeBaseTable.id, baseId))
      .limit(1)
      .get()
    if (!baseRow) {
      throw DataApiErrorFactory.notFound('KnowledgeBase', baseId)
    }

    const completedItem = db
      .select({ one: sql<number>`1` })
      .from(knowledgeItemTable)
      .where(
        and(
          eq(knowledgeItemTable.baseId, baseId),
          ne(knowledgeItemTable.type, 'directory'),
          eq(knowledgeItemTable.status, 'completed')
        )
      )
      .limit(1)
      .get()
    if (completedItem) {
      logger.error(
        'Index store mounted with zero materials while the base has completed items — the index file was deleted, blanked or replaced; search will return empty results until the base is reindexed',
        { baseId }
      )
    }
  }

  private storeFileExists(baseId: string): boolean {
    try {
      return fs.statSync(getKnowledgeVectorStoreFilePathSync(baseId)).isFile()
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return false
      }
      throw error
    }
  }

  private closeStoreInstance(store: KnowledgeIndexStore | undefined): void {
    if (!store) {
      return
    }
    store.close()
  }
}
