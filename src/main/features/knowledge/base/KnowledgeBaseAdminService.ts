import { application } from '@application'
import { knowledgeBaseService } from '@data/services/KnowledgeBaseService'
import { knowledgeItemService } from '@data/services/KnowledgeItemService'
import { loggerService } from '@logger'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import {
  type CreateKnowledgeBaseDto,
  type KnowledgeAddItemInput,
  KnowledgeAddItemInputSchema,
  KnowledgeRestoreUrlItemInputSchema,
  type KnowledgeBase,
  type KnowledgeItem,
  type RestoreKnowledgeBaseDto,
  type RestoreKnowledgeBaseResult
} from '@shared/data/types/knowledge'
import type { KeyedMutex } from '@shared/utils/async'

import type { FileProcessingWaitManager } from '../ingestion/FileProcessingWaitManager'
import type { KnowledgeIngestionService } from '../ingestion/KnowledgeIngestionService'
import { classifyKnowledgeItemRestoreSource } from '../items'
import { getKnowledgeBaseFilePath } from '../pathStorage'
import { cancelActiveKnowledgeJobs } from '../tasks/utils/cancel'
import { isIndependentDirectoryDocument } from '../tasks/utils/directoryRebuildSafety'
import { inspectOrphanBaseArtifacts, type OrphanBaseArtifactsInspection } from './orphanBaseArtifacts'

const logger = loggerService.withContext('Knowledge:BaseAdmin')

/** Knowledge base lifecycle: create (with rollback), delete, and restore — everything about the base row + its on-disk artifacts, not about items. */
export class KnowledgeBaseAdminService {
  constructor(
    private readonly knowledgeLockManager: KeyedMutex,
    private readonly ingestionService: KnowledgeIngestionService,
    private readonly fileProcessingWaits: FileProcessingWaitManager
  ) {}

  async createBase(dto: CreateKnowledgeBaseDto): Promise<KnowledgeBase> {
    const base = knowledgeBaseService.create(dto)
    return await this.knowledgeLockManager.runExclusive(base.id, async () => {
      const vectorStoreService = application.get('KnowledgeVectorStoreService')

      try {
        vectorStoreService.getIndexStore(base)
      } catch (error) {
        await this.rollbackFailedBaseCreation(base.id)
        throw error
      }

      return base
    })
  }

  /**
   * Undo a half-created base after its index store failed to open: remove the
   * orphaned `.cherry/` directory `getIndexStore` left on disk and drop the DB
   * row. Both steps are best-effort and logged — a cleanup failure must never
   * mask the original open error the caller needs to see.
   */
  private async rollbackFailedBaseCreation(baseId: string): Promise<void> {
    const vectorStoreService = application.get('KnowledgeVectorStoreService')
    try {
      await vectorStoreService.deleteStore(baseId)
    } catch (cleanupError) {
      logger.warn('Failed to remove index store dir during createBase rollback', cleanupError as Error, { baseId })
    }
    try {
      knowledgeBaseService.delete(baseId)
    } catch (cleanupError) {
      logger.warn('Failed to delete knowledge base row during createBase rollback', cleanupError as Error, { baseId })
    }
  }

  async deleteBase(baseId: string): Promise<void> {
    await cancelActiveKnowledgeJobs(baseId, 'delete-base', {
      onCancelTimeout: 'proceed',
      fileProcessingWaits: this.fileProcessingWaits
    })

    await this.knowledgeLockManager.runExclusive(baseId, async () => {
      let artifactCleanup: Promise<void>
      try {
        const vectorStoreService = application.get('KnowledgeVectorStoreService')
        artifactCleanup = vectorStoreService.deleteStore(baseId)
      } catch (error) {
        const normalizedError = error instanceof Error ? error : new Error(String(error))
        logger.error('Failed to delete knowledge base vector artifacts', normalizedError, { baseId })
        throw error
      }

      void artifactCleanup.catch((error) => {
        const normalizedError = error instanceof Error ? error : new Error(String(error))
        logger.error('Failed to delete knowledge base vector artifacts', normalizedError, { baseId })
      })

      try {
        knowledgeBaseService.delete(baseId)
      } catch (error) {
        const normalizedError = error instanceof Error ? error : new Error(String(error))
        logger.error('Failed to delete knowledge base SQLite row after artifact cleanup started', normalizedError, {
          baseId
        })
        throw DataApiErrorFactory.invalidOperation(
          'deleteBase',
          `Vector artifact cleanup started, but SQLite knowledge base cleanup failed: ${normalizedError.message}`
        )
      }
    })
  }

  /** Remove vector artifacts only when the base is still absent while holding its lifecycle lock. */
  async removeOrphanBaseArtifacts(baseId: string): Promise<boolean> {
    return await this.knowledgeLockManager.runExclusive(baseId, async () => {
      if (knowledgeBaseService.listAllIds().has(baseId)) return false

      const vectorStoreService = application.get('KnowledgeVectorStoreService')
      await vectorStoreService.deleteStore(baseId)
      return true
    })
  }

  inspectOrphanBaseArtifacts(): Promise<OrphanBaseArtifactsInspection> {
    return inspectOrphanBaseArtifacts()
  }

  async restoreBase(dto: RestoreKnowledgeBaseDto): Promise<RestoreKnowledgeBaseResult> {
    const sourceBase = knowledgeBaseService.getById(dto.sourceBaseId)

    const createDto: CreateKnowledgeBaseDto = {
      name: dto.name?.trim() ?? sourceBase.name,
      dimensions: dto.dimensions,
      embeddingModelId: dto.embeddingModelId,
      rerankModelId: sourceBase.rerankModelId,
      fileProcessorId: sourceBase.fileProcessorId,
      chunkSize: sourceBase.chunkSize,
      chunkOverlap: sourceBase.chunkOverlap,
      chunkStrategy: sourceBase.chunkStrategy,
      chunkSeparator: sourceBase.chunkSeparator,
      threshold: sourceBase.threshold,
      documentCount: sourceBase.documentCount,
      groupId: sourceBase.groupId ?? undefined
    }

    const sources = knowledgeItemService.getRootItemsByBaseId(sourceBase.id)
    const folderIds = sources.filter((item) => item.type === 'directory').map((item) => item.id)
    // A rescan only recreates disk entries. Restore independent documents at the new base's root
    // because folder IDs are assigned later by the background scan, which may never run.
    for (const item of knowledgeItemService.getSubtreeItems(sourceBase.id, folderIds)) {
      if (item.status !== 'deleting' && isIndependentDirectoryDocument(item)) sources.push(item)
    }

    // Skip only confirmed missing sources. An unverifiable source still gets a restore attempt.
    const restorableRootItems: KnowledgeItem[] = []
    for (const item of sources) {
      if ((await classifyKnowledgeItemRestoreSource(sourceBase.id, item)) === 'missing') {
        logger.warn('Skipping knowledge item with a missing source during restore', {
          sourceBaseId: sourceBase.id,
          itemId: item.id,
          type: item.type
        })
        continue
      }
      restorableRootItems.push(item)
    }
    const skippedMissingSourceCount = sources.length - restorableRootItems.length
    if (skippedMissingSourceCount > 0) {
      logger.info('Restore skipped knowledge items whose source no longer exists', {
        sourceBaseId: sourceBase.id,
        skippedMissingSourceCount,
        restorableCount: restorableRootItems.length
      })
    }

    const inputs = restorableRootItems.map((item) => this.toRestoreRuntimeInput(sourceBase.id, item))
    const restoredBase = await this.createBase(createDto)
    try {
      await this.ingestionService.addItems(restoredBase.id, inputs, undefined, { copyInline: true })
    } catch (error) {
      try {
        await this.deleteBase(restoredBase.id)
      } catch (cleanupError) {
        const cleanupMessage = cleanupError instanceof Error ? cleanupError.message : String(cleanupError)
        logger.error(
          'Failed to delete restored knowledge base after item restoration failed',
          cleanupError instanceof Error ? cleanupError : new Error(cleanupMessage),
          {
            sourceBaseId: sourceBase.id,
            restoredBaseId: restoredBase.id
          }
        )
        throw DataApiErrorFactory.invalidOperation(
          'restoreBase',
          `Failed to restore knowledge items: ${
            error instanceof Error ? error.message : String(error)
          }. Restored knowledge base '${restoredBase.id}' could not be cleaned up automatically: ${cleanupMessage}. Please delete it manually.`
        )
      }
      throw DataApiErrorFactory.invalidOperation(
        'restoreBase',
        `Failed to restore knowledge items: ${error instanceof Error ? error.message : String(error)}`
      )
    }

    return { base: restoredBase, skippedMissingSourceCount }
  }

  /** Whether the user has any knowledge base at all — a cheap count (not a full list) for tool-availability gating. */
  hasAnyBase(): boolean {
    const { total } = knowledgeBaseService.list({ page: 1, limit: 1 })
    return total > 0
  }

  private toRestoreRuntimeInput(sourceBaseId: string, item: KnowledgeItem): KnowledgeAddItemInput {
    try {
      if (item.type === 'file') {
        return KnowledgeAddItemInputSchema.parse({
          type: 'file',
          data: {
            source: item.data.source,
            // An `idle` (queued, awaiting copy) or `preparing` (copy running)
            // file has not been copied into the source base yet, so copy its
            // original. `idle` bypasses the old `preparing`-only rule — without
            // this, restore would point at the empty `raw/` path and omit a
            // file whose original is still readable.
            path:
              item.status === 'idle' || item.status === 'preparing'
                ? item.data.source
                : getKnowledgeBaseFilePath(sourceBaseId, item.data.relativePath),
            // Carry the processed artifact across so the new base indexes from it
            // instead of re-running the (slow, paid) file processor.
            ...(item.data.indexedRelativePath
              ? { indexedPath: getKnowledgeBaseFilePath(sourceBaseId, item.data.indexedRelativePath) }
              : {})
          }
        })
      }

      if (item.type === 'url') {
        // Restore carries previously saved records verbatim: the persisted URL
        // schema allows any non-empty string, so the strict add-time URL rule must
        // not reject them here (one malformed record would abort the whole base).
        return KnowledgeRestoreUrlItemInputSchema.parse({
          type: 'url',
          data: {
            source: item.data.source,
            url: item.data.url,
            // Carry the captured snapshot across so the restored URL indexes offline
            // instead of re-fetching the live page (which may have changed or died).
            // If the source never captured one, omit it and let the first index capture.
            ...(item.data.relativePath
              ? { snapshotPath: getKnowledgeBaseFilePath(sourceBaseId, item.data.relativePath) }
              : {})
          }
        })
      }

      if (item.type === 'note') {
        return KnowledgeAddItemInputSchema.parse({
          type: 'note',
          // The snapshot relativePath is intentionally dropped: the content is the
          // source of truth and re-capturing it into the new base on first index is
          // free and deterministic, so there is no snapshot file to carry across.
          data: { source: item.data.source, content: item.data.content }
        })
      }

      return KnowledgeAddItemInputSchema.parse({
        type: item.type,
        data: item.data
      })
    } catch (error) {
      throw DataApiErrorFactory.invalidOperation(
        'restoreBase',
        `Cannot restore knowledge item '${item.id}' (${item.type}): ${
          error instanceof Error ? error.message : String(error)
        }`
      )
    }
  }
}
