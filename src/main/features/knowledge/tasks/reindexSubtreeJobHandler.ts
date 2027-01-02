import './jobTypes'
import { application } from '@application'
import { knowledgeBaseService } from '@data/services/KnowledgeBaseService'
import { knowledgeItemService } from '@data/services/KnowledgeItemService'
import { loggerService } from '@logger'
import type { JobContext, JobHandler, JobSettledEvent } from '@main/core/job/types'
import { t } from '@main/i18n'
import { ACTIVE_JOB_STATUSES, type JobSnapshot } from '@shared/data/api/schemas/jobs'
import {
  KNOWLEDGE_ITEM_ERROR_INDEXING_INTERRUPTED,
  type KnowledgeItem,
  type KnowledgeItemStatus
} from '@shared/data/types/knowledge'
import type { KeyedMutex } from '@shared/utils/async'

import type { FileProcessingWaitManager } from '../ingestion/FileProcessingWaitManager'
import type { KnowledgeItemScheduler } from '../ingestion/KnowledgeIngestionService'
import { canKnowledgeItemReacquireSource, isContainerKnowledgeItem, isIndexableKnowledgeItem } from '../items'
import { deleteKnowledgeItemFilesBestEffort } from '../pathStorage'
import {
  type KnowledgeReacquireProducer,
  type KnowledgeReacquireWrite,
  resolveKnowledgeReacquireProducer
} from '../pipeline/sources/reacquire'
import { deleteKnowledgeItemVectors } from '../pipeline/vectorstore/vectorCleanup'
import { knowledgeQueueName, reportKnowledgeProgress, toKnowledgeBaseId, toKnowledgeItemId } from '../types'
import type { KnowledgeReindexSubtreePayload } from './jobTypes'
import { directoryCopyProgressCacheKey } from './utils/directoryCopyProgress'
import { assertReindexDirectorySafe } from './utils/directoryRebuildSafety'
import { narrowKnowledgeJobInput } from './utils/jobInput'
import { resolveLiveKnowledgeRoots } from './utils/liveItem'

const logger = loggerService.withContext('Knowledge:ReindexSubtreeJobHandler')
const REINDEX_RECOVERY_ACTIVE_STATUSES = new Set<KnowledgeItemStatus>(['preparing', 'processing'])

export function createReindexSubtreeJobHandler(
  knowledgeLockManager: KeyedMutex,
  ingestionService: KnowledgeItemScheduler,
  fileProcessingWaits: FileProcessingWaitManager
): JobHandler<KnowledgeReindexSubtreePayload> {
  return {
    // Don't auto-resume on restart — a deliberate app quit must not re-spend the
    // embedding API; the item is parked at `failed` and reindexed on demand.
    recovery: 'abandon',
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
      const { baseId, rootItemIds, force = false } = ctx.input
      const cacheService = application.get('CacheService')
      ctx.signal.throwIfAborted()
      logger.info('Running knowledge reindex-subtree reset', { baseId, rootItemIds, force, jobId: ctx.jobId })

      // Reindex is admitted only for completed/failed subtrees, but delete may win after enqueue.
      // Every check is per root: a delete owns the roots it marked, not a container whose child it is.
      const liveRoots = resolveLiveKnowledgeRoots(baseId, rootItemIds)
      if (liveRoots.length === 0) {
        logger.info('Skipping reindex-subtree for deleting roots', { baseId, rootItemIds, jobId: ctx.jobId })
        reportKnowledgeProgress(ctx, 100, { stage: 'deleting' })
        return
      }

      // Re-acquire each leaf root from its real source (a file re-copies the user's original, a url
      // re-fetches, a note rewrites its snapshot from data.content) before the reset touches
      // anything. Producers (url fetch, note check) run here; the writes they hand back overwrite
      // the items' pinned raw/ paths once the roots are activated below.
      const reacquireWrites = await produceReacquireWrites(ctx, baseId, liveRoots)

      // Activate the roots under the lock; the slow byte writes then run off it.
      const activation = await knowledgeLockManager.runExclusive(baseId, async () => {
        // Re-acquisition and the wait for this lock are the long stretches; a cancel landing in
        // either must not still activate anything. Once a root is activated recovery covers it.
        ctx.signal.throwIfAborted()
        // Re-check under the mutation lock so reindex cannot turn a just-deleted
        // root back into preparing/processing during cleanup/reset.
        const selectedRoots = resolveLiveKnowledgeRoots(baseId, rootItemIds)
        if (selectedRoots.length === 0) {
          logger.info('Skipping reindex-subtree reset for deleting roots', { baseId, rootItemIds, jobId: ctx.jobId })
          return { roots: [], skippedDeleting: true, skippedMissingSource: 0 }
        }
        // Admission (assertSubtreesCanReindex) already rejected roots whose source is gone, but the
        // source can vanish between admission and acquiring this lock. Re-check before activating:
        // a root that can no longer rebuild keeps its existing vectors (stays completed/searchable)
        // instead of being wiped with nothing to re-read from.
        const rebuildableRoots: typeof selectedRoots = []
        const missingSourceRootIds: string[] = []
        for (const root of selectedRoots) {
          if (await canKnowledgeItemReacquireSource(root)) {
            rebuildableRoots.push(root)
          } else {
            missingSourceRootIds.push(root.id)
          }
        }
        if (missingSourceRootIds.length > 0) {
          logger.warn('Skipping reindex for roots whose source could not be read before the mutation lock', {
            baseId,
            missingSourceRootIds,
            jobId: ctx.jobId
          })
        }
        if (rebuildableRoots.length === 0) {
          return { roots: [], skippedDeleting: false, skippedMissingSource: missingSourceRootIds.length }
        }

        for (const root of rebuildableRoots) {
          assertReindexDirectorySafe(root, knowledgeItemService.getSubtreeItems(baseId, [root.id]))
        }

        // Activate every root before anything destructive runs. `completed` is the one status no
        // recovery path revisits — not `onSettled`, not the boot sweep — so a root left there while
        // its bytes are replaced or its vectors deleted would keep claiming an index it no longer has.
        for (const root of rebuildableRoots) {
          if (root.type === 'directory') {
            cacheService.deleteShared(directoryCopyProgressCacheKey(root.id))
          }
          knowledgeItemService.updateStatus(root.id, root.type === 'directory' ? 'preparing' : 'processing')
        }
        return { roots: rebuildableRoots, skippedDeleting: false, skippedMissingSource: missingSourceRootIds.length }
      })
      if (activation.roots.length === 0) {
        reportKnowledgeProgress(ctx, 100, {
          stage: activation.skippedDeleting ? 'deleting' : 'done',
          totalFiles: 0,
          ...(activation.skippedMissingSource > 0 ? { skippedMissingSource: activation.skippedMissingSource } : {})
        })
        return
      }

      // Land the re-acquired bytes on the pinned raw/ paths before the index is reset. No lock:
      // an active root is invisible to search and reads (query/visibility.ts), and each write
      // commits via tmp+rename, so a failure here leaves the previous bytes and index intact.
      for (const root of activation.roots) {
        await reacquireWrites.get(root.id)?.(ctx.signal)
      }

      // Reset stale index entries and expanded children as one base-level mutation.
      const resetResult = await knowledgeLockManager.runExclusive(baseId, async () => {
        ctx.signal.throwIfAborted()
        const base = knowledgeBaseService.getById(baseId)
        // A delete may have landed while the bytes were written; its cleanup owns a root it marked. A
        // live root is already active, so a delete of one of its children must not strand it here.
        const liveRootIds = new Set(resolveLiveKnowledgeRoots(baseId, rootItemIds).map((item) => item.id))
        const rebuildableRoots = activation.roots.filter((root) => liveRootIds.has(root.id))
        if (rebuildableRoots.length === 0) {
          logger.info('Skipping reindex-subtree reset for roots deleted during re-acquisition', {
            baseId,
            rootItemIds,
            jobId: ctx.jobId
          })
          return { roots: [], skippedDeleting: true, skippedMissingSource: 0 }
        }

        // Recheck under the reset lock: an add may have landed after activation.
        for (const root of rebuildableRoots) {
          assertReindexDirectorySafe(root, knowledgeItemService.getSubtreeItems(baseId, [root.id]))
        }

        // A leaf root keeps its index: `rebuildMaterial` replaces it atomically, and deleting it here
        // would discard the vectors the index job reuses for unchanged chunks. (A file dropping its
        // processed artifact deletes its index atomically when `scheduleItem` unpins the artifact.)
        const indexResetRootIds = rebuildableRoots
          .filter((root) => force || isContainerKnowledgeItem(root))
          .map((root) => root.id)
        // A crawl owner is a leaf, so an ordinary reindex leaves its index alone and the index job
        // reuses the unchanged chunks. Only a forced reindex drops the owner's vectors.
        const indexResetItemIds = [
          ...new Set([
            ...knowledgeItemService
              .getSubtreeItems(baseId, indexResetRootIds, { includeRoots: true, leafOnly: true })
              .filter((item) => {
                // A URL refresh rebuilds its own readable material, not its independently indexed children.
                return !rebuildableRoots.some(
                  (root) => root.type === 'url' && root.id !== item.id && item.groupId === root.id
                )
              })
              .map((item) => item.id),
            ...rebuildableRoots.filter((root) => force && root.type === 'url' && root.data.crawl).map((root) => root.id)
          ])
        ]

        await deleteKnowledgeItemVectors(base, indexResetItemIds)

        const containerRootIds = rebuildableRoots
          .filter((item) => isContainerKnowledgeItem(item))
          .map((item) => item.id)
        if (containerRootIds.length > 0) {
          // Container roots are rescanned from source, so their previous expansion must be removed.
          const descendantItems = knowledgeItemService.getSubtreeItems(baseId, containerRootIds)
          // Best-effort: a file-removal failure must not abort the row deletion below.
          await deleteKnowledgeItemFilesBestEffort(baseId, descendantItems, { baseId, jobId: ctx.jobId })
          knowledgeItemService.deleteItemsByIds(
            baseId,
            descendantItems.map((item) => item.id)
          )
        }

        return {
          roots: rebuildableRoots,
          skippedDeleting: false,
          skippedMissingSource: activation.skippedMissingSource
        }
      })
      if (resetResult.roots.length === 0) {
        reportKnowledgeProgress(ctx, 100, {
          stage: resetResult.skippedDeleting ? 'deleting' : 'done',
          totalFiles: 0,
          ...(resetResult.skippedMissingSource > 0 ? { skippedMissingSource: resetResult.skippedMissingSource } : {})
        })
        return
      }

      // Re-enqueue only the selected roots; container children will be recreated by prepare-root.
      const completedSchedulingRootIds = new Set<string>()
      try {
        for (const item of resetResult.roots) {
          ctx.signal.throwIfAborted()
          // The re-acquired bytes made any pinned processed artifact stale, so a file that runs
          // through the processor must run through it again rather than index the old .md.
          await ingestionService.scheduleItem(toKnowledgeBaseId(baseId), toKnowledgeItemId(item.id), ctx.jobId, {
            forceFileReprocess: true
          })
          completedSchedulingRootIds.add(item.id)
        }
      } catch (error) {
        // Roots are already visible as active after reset. If scheduling the durable
        // follow-up job fails, flip them to failed so the UI does not show stuck work.
        // Only the rebuildable roots were reset/activated — missing-source roots were left
        // untouched (still completed on their existing vectors), so they must not be failed here.
        const message = error instanceof Error ? error.message : String(error)
        const unscheduledRootIds = resetResult.roots
          .map((item) => item.id)
          .filter((rootItemId) => !completedSchedulingRootIds.has(rootItemId))
        if (unscheduledRootIds.length > 0) {
          // A shutdown abort (deliberate quit) lands here when `throwIfAborted` fires in the
          // scheduling loop. Store the localized `indexing_interrupted` code instead of a raw
          // `…: JobManager shutdown` string the tooltip would pass through verbatim; a genuine
          // scheduling failure keeps its diagnostic message.
          const failError = ctx.signal.aborted
            ? KNOWLEDGE_ITEM_ERROR_INDEXING_INTERRUPTED
            : t('knowledge.reindex.schedule_failed', { message })
          failSelectedRoots(
            baseId,
            resetResult.roots.filter((root) => unscheduledRootIds.includes(root.id)),
            failError
          )
        }
        throw error
      }

      reportKnowledgeProgress(ctx, 100, {
        stage: 'done',
        totalFiles: resetResult.roots.length,
        ...(resetResult.skippedMissingSource > 0 ? { skippedMissingSource: resetResult.skippedMissingSource } : {})
      })
    },

    async onSettled(event) {
      await markReindexSubtreeFailedOnSettled(event, fileProcessingWaits)
    }
  }
}

/**
 * Run every selected leaf root's re-acquisition producer (url fetch, note content check) off the
 * base mutation lock, keyed by item id for the writes to be applied under it. Producers run
 * concurrently: serialized, a bulk refresh costs the sum of every page's fetch latency against a
 * retryable job timeout, and `fetchKnowledgeWebPage`'s own queue bounds the request rate either way.
 *
 * A genuine failure fails the job loudly — but first flips that root to `failed`, because it is
 * still `completed`/`failed` here and `markReindexSubtreeFailedOnSettled` only picks up roots the
 * reset already activated; without this a refresh click would appear to do nothing. Each root is
 * recorded as its own producer settles, so a dead page keeps its diagnosis instead of inheriting
 * whatever a sibling did, and an abort — which touches nothing — leaves every root `completed` on
 * its intact index rather than dropping it out of search (`query/visibility.ts`).
 */
async function produceReacquireWrites(
  ctx: JobContext<KnowledgeReindexSubtreePayload>,
  baseId: string,
  roots: KnowledgeItem[]
): Promise<Map<string, KnowledgeReacquireWrite>> {
  const producers = roots
    .filter(isIndexableKnowledgeItem)
    .map((item) => ({ itemId: item.id, produce: resolveKnowledgeReacquireProducer(item) }))
    .filter((entry): entry is { itemId: string; produce: KnowledgeReacquireProducer } => entry.produce !== null)

  ctx.signal.throwIfAborted()
  const settled = await Promise.allSettled(
    producers.map(async ({ itemId, produce }) => {
      try {
        return { itemId, write: await produce(ctx.signal) }
      } catch (error) {
        if (!ctx.signal.aborted) {
          failSelectedRoots(
            baseId,
            roots.filter((root) => root.id === itemId),
            error instanceof Error ? error.message : String(error)
          )
        }
        throw error
      }
    })
  )

  const writes = new Map<string, KnowledgeReacquireWrite>()
  const failures: unknown[] = []
  for (const result of settled) {
    if (result.status === 'fulfilled') {
      writes.set(result.value.itemId, result.value.write)
    } else {
      failures.push(result.reason)
    }
  }
  if (failures.length > 0) {
    // Only one reason reaches the job record, so log the whole batch: a single dead link and an
    // expired provider key are indistinguishable from that one message alone.
    logger.error(
      `Knowledge re-acquisition failed for ${failures.length}/${producers.length} roots`,
      failures[0] instanceof Error ? failures[0] : new Error(String(failures[0])),
      {
        baseId,
        jobId: ctx.jobId,
        reasons: failures.map((reason) => (reason instanceof Error ? reason.message : String(reason)))
      }
    )
    throw failures[0]
  }
  return writes
}

async function markReindexSubtreeFailedOnSettled(
  event: JobSettledEvent<KnowledgeReindexSubtreePayload>,
  fileProcessingWaits: FileProcessingWaitManager
): Promise<void> {
  if (event.status === 'completed') return

  const { baseId, rootItemIds } = event.input
  if (rootItemIds.length === 0) return

  const reason = event.error?.message?.trim() || `Job ${event.status}`
  try {
    const jobManager = application.get('JobManager')
    const activeJobs = await jobManager.list({
      queue: knowledgeQueueName(toKnowledgeBaseId(baseId)),
      status: [...ACTIVE_JOB_STATUSES],
      parentId: event.jobId
    })
    const rootsWithFollowUpJobs = getRootsWithFollowUpJobs(activeJobs, rootItemIds)
    const rootItems = knowledgeItemService.getSubtreeItems(baseId, rootItemIds, {
      includeRoots: true
    })
    const rootsToFail = rootItems
      .filter((item) => rootItemIds.includes(item.id))
      .filter((item) => REINDEX_RECOVERY_ACTIVE_STATUSES.has(item.status))
      .filter((item) => !rootsWithFollowUpJobs.has(item.id))
      // A root waiting on file processing gets its next knowledge job only once that job settles.
      .filter((item) => !fileProcessingWaits.has(item.id))
      .map((item) => item.id)

    if (rootsToFail.length === 0) return

    // A cancelled reindex job was aborted by an app quit (knowledge has no per-item user
    // cancel), so store the localized `indexing_interrupted` code instead of a raw English
    // string the tooltip would pass through verbatim. Mirrors settled.ts; other terminal
    // states keep their diagnostic `Reindex job …` message.
    const error =
      event.status === 'cancelled'
        ? KNOWLEDGE_ITEM_ERROR_INDEXING_INTERRUPTED
        : `Reindex job ${event.status}: ${reason}`
    failSelectedRoots(
      baseId,
      rootItems.filter((root) => rootsToFail.includes(root.id)),
      error
    )
  } catch (error) {
    logger.error(
      'Failed to flip reindex-subtree targets to failed in onSettled',
      error instanceof Error ? error : new Error(String(error)),
      {
        jobId: event.jobId,
        baseId,
        rootItemIds
      }
    )
  }
}

function getRootsWithFollowUpJobs(activeJobs: JobSnapshot[], rootItemIds: string[]): Set<string> {
  const rootItemIdSet = new Set(rootItemIds)
  const rootsWithFollowUpJobs = new Set<string>()
  for (const job of activeJobs) {
    const narrowed = narrowKnowledgeJobInput(job)
    if (narrowed && 'itemId' in narrowed.input && rootItemIdSet.has(narrowed.input.itemId)) {
      rootsWithFollowUpJobs.add(narrowed.input.itemId)
    }
  }
  return rootsWithFollowUpJobs
}

function failSelectedRoots(baseId: string, roots: KnowledgeItem[], error: string): void {
  const subtreeIds = roots.filter((root) => root.type !== 'url').map((root) => root.id)
  if (subtreeIds.length > 0) knowledgeItemService.setSubtreeStatus(baseId, subtreeIds, 'failed', { error })
  for (const root of roots.filter((item) => item.type === 'url')) {
    knowledgeItemService.updateStatus(root.id, 'failed', { error })
  }
}
