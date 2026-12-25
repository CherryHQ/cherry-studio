import './jobTypes'
import { application } from '@application'
import { knowledgeBaseService } from '@data/services/KnowledgeBaseService'
import { knowledgeItemService } from '@data/services/KnowledgeItemService'
import { loggerService } from '@logger'
import type { JobHandler } from '@main/core/job/types'
import type { KnowledgeItem } from '@shared/data/types/knowledge'
import type { KeyedMutex } from '@shared/utils/async'

import type { FileProcessingWaitManager } from '../ingestion/FileProcessingWaitManager'
import { purgeKnowledgeSubtreeWithinLock } from '../ingestion/subtreePurge'
import { reclaimKnowledgeIndexSpace } from '../pipeline/vectorstore/vectorCleanup'
import { knowledgeQueueName, reportKnowledgeProgress, toKnowledgeBaseId } from '../types'
import type { KnowledgeDeleteSubtreePayload } from './jobTypes'
import { cancelActiveKnowledgeJobs } from './utils/cancel'
import { assertDirectoryRebuildSafe, DirectoryRebuildBlockedError } from './utils/directoryRebuildSafety'

const logger = loggerService.withContext('Knowledge:DeleteSubtreeJobHandler')

function clearResolvedRebuildBlocks(baseId: string, deleted: KnowledgeItem[]): void {
  const cache = application.get('CacheService')
  const visited = new Set(deleted.map((item) => item.id))
  for (const item of deleted) {
    let parentId = item.groupId
    while (parentId && !visited.has(parentId)) {
      visited.add(parentId)
      const parent = knowledgeItemService.getById(parentId)
      const key = `knowledge.item.reindex_blocked.${parentId}` as const
      parentId = parent.groupId
      if (!cache.hasShared(key)) continue

      try {
        assertDirectoryRebuildSafe(parent, knowledgeItemService.getSubtreeItems(baseId, [parent.id]))
        cache.deleteShared(key)
      } catch (error) {
        if (!(error instanceof DirectoryRebuildBlockedError)) throw error
      }
    }
  }
}

export function createDeleteSubtreeJobHandler(
  knowledgeLockManager: KeyedMutex,
  fileProcessingWaits: FileProcessingWaitManager
): JobHandler<KnowledgeDeleteSubtreePayload> {
  return {
    recovery: 'retry',
    defaultQueue: (input) => knowledgeQueueName(toKnowledgeBaseId(input.baseId)),
    defaultConcurrency: 5,
    defaultRetryPolicy: {
      maxAttempts: 3,
      backoff: 'exponential',
      baseDelayMs: 2000,
      maxDelayMs: 60_000
    },
    defaultTimeoutMs: 10 * 60 * 1000,

    async execute(ctx) {
      const { baseId, rootItemIds } = ctx.input
      ctx.signal.throwIfAborted()
      logger.info('Running knowledge delete-subtree cleanup', { baseId, rootItemIds, jobId: ctx.jobId })

      const deletingSubtreeItems = knowledgeItemService
        .getSubtreeItems(baseId, rootItemIds, { includeRoots: true })
        .filter((item) => item.status === 'deleting')
      const deletingSubtreeItemIds = deletingSubtreeItems.map((item) => item.id)
      if (deletingSubtreeItemIds.length === 0) {
        reportKnowledgeProgress(ctx, 100, { stage: 'done' })
        return
      }

      // Stop active work touching deleting rows before removing vectors and rows.
      await cancelActiveKnowledgeJobs(baseId, 'knowledge-delete-subtree', {
        rootItemIds: deletingSubtreeItemIds,
        excludeJobId: ctx.jobId,
        onCancelTimeout: 'throw',
        fileProcessingWaits
      })

      // Cleanup is locked so no indexer can write vectors for rows being removed.
      await knowledgeLockManager.runExclusive(baseId, async () => {
        const base = knowledgeBaseService.getById(baseId)
        const subtreeItems = knowledgeItemService
          .getSubtreeItems(baseId, rootItemIds, { includeRoots: true })
          .filter((item) => item.status === 'deleting')
        await purgeKnowledgeSubtreeWithinLock(base, subtreeItems, { baseId, jobId: ctx.jobId })
        // The rows are already gone. Retrying deletion cannot repeat a failed cache refresh.
        try {
          clearResolvedRebuildBlocks(baseId, subtreeItems)
        } catch (error) {
          logger.warn('Failed to refresh directory rebuild warnings after deletion', { baseId, error })
        }
        // Return the freed pages to the OS (best-effort, large deletes only). Inside the
        // lock so the VACUUM never races an indexer write on this base's index.
        await reclaimKnowledgeIndexSpace(base)
      })

      reportKnowledgeProgress(ctx, 100, { stage: 'done' })
    }
  }
}
