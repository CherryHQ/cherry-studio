import '../tasks/jobTypes'
import { application } from '@application'
import { knowledgeBaseService } from '@data/services/KnowledgeBaseService'
import { knowledgeItemService } from '@data/services/KnowledgeItemService'
import { loggerService } from '@logger'
import type { FileProcessingTaskId, StartedFileProcessingTask } from '@main/features/fileProcessing'
import { t } from '@main/i18n'
import { getFileExt } from '@main/utils/legacyFile'
import { DataApiError, DataApiErrorFactory, ErrorCode } from '@shared/data/api/errors'
import { ACTIVE_JOB_STATUSES } from '@shared/data/api/schemas/jobs'
import type { UpdateKnowledgeBaseDto } from '@shared/data/api/schemas/knowledges'
import { FileProcessorIdSchema } from '@shared/data/presets/fileProcessing'
import { FILE_PROCESSING_ERROR_LOCAL_OCR_MODEL_NOT_DOWNLOADED } from '@shared/data/types/fileProcessing'
import {
  type CreateKnowledgeItemDto,
  DEFAULT_KNOWLEDGE_ADD_CONFLICT_STRATEGY,
  KNOWLEDGE_ITEM_ERROR_INDEXING_INTERRUPTED,
  KNOWLEDGE_ITEM_ERROR_LOCAL_OCR_MODEL_NOT_DOWNLOADED,
  type KnowledgeAddConflictStrategy,
  type KnowledgeAddItemInput,
  type KnowledgeAddItemsResult,
  type KnowledgeBase,
  type KnowledgeItem,
  type KnowledgeItemStatus
} from '@shared/data/types/knowledge'
import type { KeyedMutex } from '@shared/utils/async'
import { knowledgeSupportedFileExts } from '@shared/utils/file'

import { assertBaseCanRunRuntimeOperation } from '../base/baseGuards'
import { classifyKnowledgeItemReacquireSource } from '../items'
import {
  assertKnowledgeFileTargetAvailable,
  collectKnowledgeReservedRelativePaths,
  copyFileIntoKnowledgeBaseAt,
  deleteKnowledgeItemFilesBestEffort,
  getKnowledgeBaseFilePath,
  getKnowledgeSourceRelativePath,
  getProcessedMarkdownRelativePath,
  needsProcessedArtifactReservation,
  reserveImportedFileRelativePath
} from '../pathStorage'
import {
  type KnowledgeSourcePlan,
  type KnowledgeSourcePlanOptions,
  planKnowledgeItemSource
} from '../pipeline/sources/sourcePlanning'
import { deleteKnowledgeItemVectors } from '../pipeline/vectorstore/vectorCleanup'
import type { KnowledgeSourceCopy } from '../tasks/jobTypes'
import { cancelActiveKnowledgeJobs } from '../tasks/utils/cancel'
import { assertReindexDirectorySafe, DirectoryRebuildBlockedError } from '../tasks/utils/directoryRebuildSafety'
import { narrowKnowledgeJobInput } from '../tasks/utils/jobInput'
import {
  type KnowledgeBaseId,
  KNOWLEDGE_ACTIVE_JOB_LIMIT,
  knowledgeCopySourcesIdempotencyKey,
  knowledgeDeleteSubtreeIdempotencyKey,
  knowledgeFileProcessingCheckIdempotencyKey,
  knowledgeIndexIdempotencyKey,
  type KnowledgeItemId,
  knowledgePrepareIdempotencyKey,
  knowledgeQueueName,
  knowledgeReindexSubtreeIdempotencyKey,
  toKnowledgeBaseId,
  toKnowledgeItemId,
  toKnowledgeItemIds
} from '../types'
import { resolveKnowledgeAddConflicts } from './addConflicts'
import type { FileProcessingWaitManager } from './FileProcessingWaitManager'
import { markUnscheduledKnowledgeItemsFailed } from './statusCleanup'
import { purgeKnowledgeSubtreeWithinLock } from './subtreePurge'

const logger = loggerService.withContext('Knowledge:IngestionService')
const KNOWLEDGE_SUPPORTED_FILE_EXT_SET = new Set<string>(knowledgeSupportedFileExts)
const REINDEX_ALLOWED_STATUSES = new Set<KnowledgeItemStatus>(['completed', 'failed'])
const DELETE_RECOVERY_ROOT_CHUNK_SIZE = 500

/**
 * Structured capacity data carried in a `VALIDATION_ERROR`'s `details` so the
 * renderer can render the rejection through i18next instead of showing the
 * English fallback message. `kind` selects the i18n key:
 * - `batch_too_large`: the single batch exceeds the absolute limit.
 * - `no_slots`: the batch does not fit in the remaining slots.
 */
export interface KnowledgeCapacityErrorDetails {
  requested: number
  active: number
  remaining: number
  limit: number
  kind: 'batch_too_large' | 'no_slots'
}

const throwKnowledgeCapacityError = (details: KnowledgeCapacityErrorDetails, fallbackMessage: string): never => {
  const fieldMessage =
    details.kind === 'batch_too_large'
      ? `Knowledge import batch of ${details.requested} items exceeds the processing capacity of ${details.limit} active jobs`
      : `Knowledge base has ${details.active} active jobs; ${details.remaining} slots remain for ${details.requested} new items`
  throw new DataApiError(ErrorCode.VALIDATION_ERROR, fallbackMessage, 422, {
    fieldErrors: { base: [fieldMessage] },
    capacity: details
  } as unknown as { fieldErrors: Record<string, string[]> })
}

/**
 * The workflow re-entry seam job handlers call back into (workflow-architecture.md): expand a
 * container or index a leaf. Handlers depend on exactly this surface, not the full
 * `KnowledgeIngestionService`.
 */
export interface KnowledgeItemScheduler {
  scheduleItem(
    baseId: KnowledgeBaseId,
    itemId: KnowledgeItemId,
    parentJobId?: string | null,
    options?: KnowledgeSourcePlanOptions
  ): Promise<void>
  scheduleIndexing(baseId: KnowledgeBaseId, itemId: KnowledgeItemId, parentJobId?: string | null): Promise<void>
}

export interface KnowledgeReindexOptions {
  /** Embed again instead of reusing stored vectors, for when the provider returned bad ones. */
  force?: boolean
}

export class KnowledgeReindexPendingError extends Error {}

/** Write-side orchestration: admission checks, item creation, conflict handling, and job enqueueing for the add/delete/reindex flows. */
export class KnowledgeIngestionService implements KnowledgeItemScheduler {
  constructor(
    private readonly knowledgeLockManager: KeyedMutex,
    private readonly fileProcessingWaits: FileProcessingWaitManager
  ) {}

  /**
   * Rows created under the admission lock but whose follow-up jobs are not yet
   * enqueued (the scheduling loop runs off the lock). A competing admission
   * that only takes `max(dbActive, queueActive)` would miss them: with 4,990
   * queued reindexes on terminal rows, a 10-URL import creates 10 rows then
   * enqueues one job at a time — a one-file check reading the queue before the
   * last URL is enqueued would see a free slot and over-admit to 5,001.
   * Tracking the unqueued remainder lets the locked check admit against
   * `max(dbActive, queueActive + pending)` without double-counting rows that
   * already have jobs.
   */
  private readonly pendingEnqueues = new Map<string, Set<string>>()

  private addPendingEnqueues(baseId: string, itemIds: string[]): void {
    if (itemIds.length === 0) {
      return
    }
    let pending = this.pendingEnqueues.get(baseId)
    if (!pending) {
      pending = new Set<string>()
      this.pendingEnqueues.set(baseId, pending)
    }
    for (const itemId of itemIds) {
      pending.add(itemId)
    }
  }

  private removePendingEnqueue(baseId: string, itemId: string): void {
    const pending = this.pendingEnqueues.get(baseId)
    if (!pending) {
      return
    }
    pending.delete(itemId)
    if (pending.size === 0) {
      this.pendingEnqueues.delete(baseId)
    }
  }

  private removePendingEnqueues(baseId: string, itemIds: string[]): void {
    const pending = this.pendingEnqueues.get(baseId)
    if (!pending) {
      return
    }
    for (const itemId of itemIds) {
      pending.delete(itemId)
    }
    if (pending.size === 0) {
      this.pendingEnqueues.delete(baseId)
    }
  }

  /**
   * Unqueued reservations exclude rows whose jobs are already visible in the
   * live queue. The scheduling loop enqueues off the lock one item at a time:
   * after `scheduleItem` enqueues but before its pending entry is removed, the
   * same row appears in both the queue snapshot and the pending set. Counting
   * both would over-count by one per in-flight handoff and reject an import
   * that still fits (e.g. 4,997 reindexes + a 2-item Replace mid-handoff + a
   * 1-item waiter = 5,000 distinct, not 5,001). Reconciling by visible job
   * identity keeps `queue + unqueued` exact across the handoff.
   *
   * The caller snapshots `pendingEnqueues` before `JobManager.list`: the
   * scheduling loop clears entries off the lock while `list` is in flight, so
   * reconciling against the live map could miss a reservation whose job has
   * not yet appeared in the stale queue snapshot and admit job 5,001. A
   * pre-list copy keeps `queue snapshot + unqueued snapshot` exact.
   */
  private getUnqueuedPendingCount(
    pendingSnapshot: Set<string>,
    activeJobs: Array<{ type: string; input: unknown }>
  ): number {
    if (pendingSnapshot.size === 0) {
      return 0
    }
    const queuedItemIds = new Set<string>()
    for (const job of activeJobs) {
      const narrowed = narrowKnowledgeJobInput({ type: job.type, input: job.input })
      if (!narrowed) {
        continue
      }
      if ('itemId' in narrowed.input) {
        queuedItemIds.add(narrowed.input.itemId)
      }
      if ('rootItemIds' in narrowed.input) {
        for (const rootItemId of narrowed.input.rootItemIds) {
          if (pendingSnapshot.has(rootItemId)) {
            queuedItemIds.add(rootItemId)
          }
        }
      }
    }
    let unqueued = 0
    for (const itemId of pendingSnapshot) {
      if (!queuedItemIds.has(itemId)) {
        unqueued += 1
      }
    }
    return unqueued
  }

  /** Count queued jobs touching any of `itemIds` (directly, or as a subtree root). */
  private countActiveJobsTouchingItemIds(
    activeJobs: Array<{ type: string; input: unknown }>,
    itemIds: Set<string>
  ): number {
    let count = 0
    for (const job of activeJobs) {
      const narrowed = narrowKnowledgeJobInput({ type: job.type, input: job.input })
      if (!narrowed) {
        continue
      }
      if ('itemId' in narrowed.input && itemIds.has(narrowed.input.itemId)) {
        count += 1
      } else if ('rootItemIds' in narrowed.input && narrowed.input.rootItemIds.some((id) => itemIds.has(id))) {
        count += 1
      }
    }
    return count
  }

  /**
   * Accept a batch: resolve conflicts, reserve `raw/` names, and create the rows under the base
   * lock, then resolve. Source bytes are copied afterwards by one `knowledge.copy-sources` job per
   * item, off the lock.
   *
   * @param options.copyInline - Copy the bytes inside this call instead, so a failure rolls back
   *   the whole batch. Restore uses it: its target base is brand new, so holding the lock blocks
   *   nothing, and restore relies on all-or-nothing.
   */
  async addItems(
    baseId: string,
    inputs: KnowledgeAddItemInput[],
    conflictStrategy: KnowledgeAddConflictStrategy = DEFAULT_KNOWLEDGE_ADD_CONFLICT_STRATEGY,
    options: { copyInline?: boolean } = {}
  ): Promise<KnowledgeAddItemsResult> {
    const base = assertBaseCanRunRuntimeOperation(baseId, 'addItems')

    if (inputs.length === 0) {
      return { status: 'added' }
    }

    // Resolve conflicts before any capacity check: `detect` reports conflicts without
    // admitting, and `replace` capacity is projected from the kept inputs minus the
    // conflicting subtrees' reclaimable slots — checking the raw selection first would
    // reject a capacity-neutral replacement at a full queue.
    //
    // rename (the default, and every internal caller — restore/migrator): keep all,
    // auto-rename on collision. detect/replace first resolve same-name conflicts
    // against the existing root items and earlier items in the same batch.
    let itemsToAdd = inputs
    let conflictingExistingRootIds: string[] = []
    if (conflictStrategy !== 'rename') {
      const existingRoots = knowledgeItemService.getRootItemsByBaseId(base.id)
      const resolution = resolveKnowledgeAddConflicts(inputs, existingRoots)
      if (conflictStrategy === 'detect') {
        if (resolution.conflicts.length > 0) {
          // Report and add nothing — the UI asks the user how to resolve.
          return { status: 'conflicts', conflicts: resolution.conflicts }
        }
      } else {
        // replace: incoming sources win; drop earlier same-name batch items (last wins).
        itemsToAdd = resolution.keptInputs
        conflictingExistingRootIds = resolution.conflictingExistingRootIds
      }
    }

    // Admission capacity guard: processing stays bounded via the per-base
    // JobManager queue (concurrency 5), but the queue itself is finite
    // (`KNOWLEDGE_ACTIVE_JOB_LIMIT`). Reject an over-capacity batch upfront with
    // the remaining capacity so the UI can explain it instead of silently
    // dropping files or hanging the queue. Restore (`copyInline`) bypasses the
    // guard: its target base is brand new and the whole-base copy must stay
    // all-or-nothing with rollback — the dialog offers no way to split it and
    // the merge base admits it.
    if (!options.copyInline && itemsToAdd.length > KNOWLEDGE_ACTIVE_JOB_LIMIT) {
      throwKnowledgeCapacityError(
        {
          requested: itemsToAdd.length,
          active: itemsToAdd.length,
          remaining: KNOWLEDGE_ACTIVE_JOB_LIMIT - itemsToAdd.length,
          limit: KNOWLEDGE_ACTIVE_JOB_LIMIT,
          kind: 'batch_too_large'
        },
        `This import (${itemsToAdd.length} items) exceeds the processing capacity of ${KNOWLEDGE_ACTIVE_JOB_LIMIT} active jobs; split it into smaller batches`
      )
    }

    // Replace frees the conflicting subtrees' slots before admitting the kept inputs, so
    // both projections subtract them: active rows (for the reservation size below) and the
    // queued jobs touching those subtrees (for the queue-based fast path).
    const conflictingSubtreeStatuses =
      conflictStrategy === 'replace' && conflictingExistingRootIds.length > 0 && !options.copyInline
        ? knowledgeItemService.getSubtreeItemStatuses(base.id, conflictingExistingRootIds)
        : []
    const reclaimableActiveCount = conflictingSubtreeStatuses.filter(
      (item) => item.status !== 'completed' && item.status !== 'failed'
    ).length
    const conflictingItemIds = new Set(conflictingSubtreeStatuses.map((item) => item.id))

    if (!options.copyInline) {
      let projectedActiveCount: number | undefined
      try {
        // Snapshot pending before the queue read: the off-lock scheduling loop
        // can enqueue and clear a reservation while `list` is in flight. The
        // stale queue snapshot would then miss both the job and its
        // reservation, under-counting by one and over-admitting.
        const pendingSnapshot = new Set(this.pendingEnqueues.get(base.id) ?? [])
        const activeJobs = await application.get('JobManager').list({
          queue: knowledgeQueueName(toKnowledgeBaseId(base.id)),
          status: [...ACTIVE_JOB_STATUSES],
          limit: KNOWLEDGE_ACTIVE_JOB_LIMIT
        })
        // Include rows created by prior admissions that have not yet enqueued
        // their jobs (see pendingEnqueues): they are in the DB but not yet in
        // the queue, so the queue count alone would undercount. Reconcile by
        // visible job identity so a row enqueued mid-handoff is not counted
        // in both the queue and the pending set. Jobs on the conflicting
        // subtrees are about to be cancelled, so they free their slots here.
        const queuedActive =
          activeJobs.length +
          this.getUnqueuedPendingCount(pendingSnapshot, activeJobs) -
          (conflictingItemIds.size > 0 ? this.countActiveJobsTouchingItemIds(activeJobs, conflictingItemIds) : 0)
        projectedActiveCount = queuedActive
      } catch (error) {
        // A list failure must not block admission — fall through and let
        // scheduling surface per-file states instead.
        logger.warn('Failed to check knowledge queue capacity; proceeding with admission', error as Error, {
          baseId
        })
      }
      if (projectedActiveCount !== undefined) {
        const remainingCapacity = KNOWLEDGE_ACTIVE_JOB_LIMIT - projectedActiveCount
        if (itemsToAdd.length > remainingCapacity) {
          throwKnowledgeCapacityError(
            {
              requested: itemsToAdd.length,
              active: projectedActiveCount,
              remaining: remainingCapacity,
              limit: KNOWLEDGE_ACTIVE_JOB_LIMIT,
              kind: 'no_slots'
            },
            `This base has ${projectedActiveCount} jobs still processing; ${remainingCapacity} slots remain for ${itemsToAdd.length} new items. Wait for processing to finish or split the batch`
          )
        }
      }
    }

    // Replace cancels in-flight jobs on the conflicting subtrees BEFORE taking the lock —
    // cancel awaits handler settlement and the index/prepare handlers take this same base
    // lock, so cancelling while holding it would deadlock. Cancellation is destructive (the
    // settled jobs flip their items to `failed`), so hold a capacity reservation for the
    // net new slots across the cancel->lock gap: competing admissions count it in their
    // `queue + pending` check and cannot take the slots this replacement is about to claim,
    // which would otherwise make the authoritative locked check reject an already-cancelled
    // replacement. The reservation is released inside the lock, where competing locked
    // checks are serialized behind this admission's own rows/reservations.
    let capacityReservationIds: string[] = []
    let capacityReservationHeld = false
    const releaseCapacityReservation = (): void => {
      if (!capacityReservationHeld) {
        return
      }
      capacityReservationHeld = false
      this.removePendingEnqueues(base.id, capacityReservationIds)
    }
    if (conflictStrategy === 'replace' && conflictingExistingRootIds.length > 0) {
      if (!options.copyInline) {
        const netNewSlots = Math.max(0, itemsToAdd.length - reclaimableActiveCount)
        capacityReservationIds = Array.from(
          { length: netNewSlots },
          () => `capacity-reservation:${crypto.randomUUID()}`
        )
        this.addPendingEnqueues(base.id, capacityReservationIds)
        capacityReservationHeld = capacityReservationIds.length > 0
      }
      try {
        await cancelActiveKnowledgeJobs(base.id, 'knowledge-add-replace', {
          rootItemIds: conflictingExistingRootIds,
          onCancelTimeout: 'throw',
          fileProcessingWaits: this.fileProcessingWaits
        })
      } catch (error) {
        releaseCapacityReservation()
        throw error
      }
    }

    const acceptedItems: Array<{ item: KnowledgeItem; pendingCopies: KnowledgeSourceCopy[] }> = []
    const copiedFileItems: Array<Pick<CreateKnowledgeItemDto, 'type' | 'data'>> = []

    await this.knowledgeLockManager
      .runExclusive(base.id, async () => {
        // The cross-cancel reservation held competing admissions off these slots; release
        // it now that this lock serializes competing checks behind the rows created below.
        releaseCapacityReservation()
        try {
          // Re-resolve replace conflicts inside the lock: a concurrent admission
          // in the cancel->lock gap may have added a colliding root. The same
          // IDs drive both the capacity projection and the purge below, so a
          // rejection preserves the old items (no purge yet) and an admission
          // purges exactly what was reserved.
          let replaceConflictingRootIds: string[] = []
          if (conflictStrategy === 'replace') {
            const currentRoots = knowledgeItemService.getRootItemsByBaseId(base.id)
            replaceConflictingRootIds = resolveKnowledgeAddConflicts(
              itemsToAdd,
              currentRoots
            ).conflictingExistingRootIds
          }

          // Authoritative capacity check inside the admission lock: the pre-lock
          // JobManager list is a fast-path that races (two overlapping one-file
          // imports can both observe the last slot), so reserve atomically here
          // against the DB rows this lock serializes. Restore bypasses it (see above).
          //
          // Replace validates against the projected post-replacement state
          // BEFORE purging: purging first would delete the existing item and
          // then reject the replacement, losing data the merge base kept. The
          // reclaimable count is the active rows inside the conflicting
          // subtrees (a completed conflict frees no slot; an active one does).
          //
          // Queued reindex jobs are invisible to the DB check (their roots are
          // still terminal until activation), so also take the live JobManager
          // count plus unqueued reservations from prior admissions that created
          // rows but have not yet enqueued their jobs (the scheduling loop runs
          // off the lock). Admit against `max(db, queue + pending)`: `max` (not
          // sum) avoids double-counting jobs whose rows are already active, and
          // adding `pending` closes the post-lock scheduling window where a
          // competing check would otherwise see a free slot and over-admit.
          if (!options.copyInline) {
            // Lightweight SQL counts only: materializing and validating every item here (and
            // again for path reservation below) would extend this serialized lock window on
            // large bases, so the DB side is a `COUNT` plus a subtree status scan.
            const existingActiveCount = knowledgeItemService.countActiveItemsByBaseId(base.id)
            let lockedReclaimableActiveCount = 0
            if (replaceConflictingRootIds.length > 0) {
              lockedReclaimableActiveCount = knowledgeItemService
                .getSubtreeItemStatuses(base.id, replaceConflictingRootIds)
                .filter((item) => item.status !== 'completed' && item.status !== 'failed').length
            }
            const dbEffectiveActive = existingActiveCount - lockedReclaimableActiveCount
            // The conflicting jobs were cancelled before the lock, so the live
            // queue already excludes them — no second subtraction. A cancel
            // settlement race can only over-count here, which fails safe (reject
            // without purging) rather than over-admitting.
            let effectiveActive = dbEffectiveActive
            try {
              // Snapshot pending before the queue read (see pre-lock fast-path):
              // a competing admission can enqueue its last job and clear its
              // reservation between the `list` return and the count, which would
              // hide one active job from both the stale queue snapshot and the
              // live pending map.
              const pendingSnapshot = new Set(this.pendingEnqueues.get(base.id) ?? [])
              const activeJobs = await application.get('JobManager').list({
                queue: knowledgeQueueName(toKnowledgeBaseId(base.id)),
                status: [...ACTIVE_JOB_STATUSES],
                limit: KNOWLEDGE_ACTIVE_JOB_LIMIT
              })
              const unqueuedPending = this.getUnqueuedPendingCount(pendingSnapshot, activeJobs)
              effectiveActive = Math.max(dbEffectiveActive, activeJobs.length + unqueuedPending)
            } catch (error) {
              logger.warn(
                'Failed to check knowledge queue capacity inside admission lock; using DB rows only',
                error as Error,
                {
                  baseId: base.id
                }
              )
            }
            if (effectiveActive + itemsToAdd.length > KNOWLEDGE_ACTIVE_JOB_LIMIT) {
              const remainingCapacity = KNOWLEDGE_ACTIVE_JOB_LIMIT - effectiveActive
              throwKnowledgeCapacityError(
                {
                  requested: itemsToAdd.length,
                  active: effectiveActive,
                  remaining: remainingCapacity,
                  limit: KNOWLEDGE_ACTIVE_JOB_LIMIT,
                  kind: 'no_slots'
                },
                `This base has ${effectiveActive} jobs still processing; ${remainingCapacity} slots remain for ${itemsToAdd.length} new items. Wait for processing to finish or split the batch`
              )
            }
          }

          if (conflictStrategy === 'replace') {
            // Purge the conflicting existing items synchronously inside the lock and
            // BEFORE reserving paths, so the freed name is claimed by the incoming
            // source instead of being auto-renamed with a numeric suffix.
            await this.purgeConflictingExistingItems(base, itemsToAdd, replaceConflictingRootIds)
          }

          // Reserve every existing on-disk path up front, then let each new file
          // claim a collision-free name (auto-renaming with a numeric suffix)
          // against the same growing set, so a same-named batch add no longer
          // throws — earlier inputs are visible when deduping later ones. Path
          // payloads come from a SQL projection, not a second full-item read.
          const reservedPaths = collectKnowledgeReservedRelativePaths(
            knowledgeItemService.getItemPathDataByBaseId(base.id),
            {
              fileProcessorId: base.fileProcessorId
            }
          )
          for (const input of itemsToAdd) {
            const { createInput, copies } = this.planRuntimeAddItemInput(base.fileProcessorId, input, reservedPaths)
            if (options.copyInline) {
              for (const copy of copies) {
                await copyFileIntoKnowledgeBaseAt(base.id, copy.from, copy.relativePath)
              }
              // A url restore copies its snapshot to raw/{relativePath} under type 'url',
              // so track it for rollback too — otherwise a mid-batch failure orphans the
              // snapshot and a same-titled re-restore later hard-fails on the leftover file
              // (the add-side twin of the delete-side leak fixed in deleteKnowledgeItemFiles).
              if (copies.length > 0) {
                copiedFileItems.push(createInput)
              }
            }
            const pendingCopies = options.copyInline ? [] : copies
            // Only files wait in `preparing`; a url only owes a copy when restored with a snapshot,
            // which restore copies inline.
            const createdItem = knowledgeItemService.createActive(base.id, createInput, {
              awaitingCopy: createInput.type === 'file' && pendingCopies.length > 0
            })
            acceptedItems.push({ item: createdItem, pendingCopies })
          }
          // Reserve the unqueued remainder for competing admissions: rows exist now
          // but their jobs enqueue off the lock one at a time (see pendingEnqueues).
          // Restore also reserves — its target is brand new, but a concurrent
          // interactive add to the same new base must still see the unqueued rows.
          this.addPendingEnqueues(
            base.id,
            acceptedItems.map(({ item }) => item.id)
          )
        } catch (error) {
          this.rollbackAcceptedItems(
            base.id,
            acceptedItems.map(({ item }) => item),
            error
          )
          // Best-effort cleanup so a failed delete (EACCES/EBUSY/...) cannot
          // mask the original error that triggered the rollback.
          await deleteKnowledgeItemFilesBestEffort(base.id, copiedFileItems, {
            baseId: base.id,
            addError: error instanceof Error ? error.message : String(error)
          })
          throw error
        }
      })
      .catch((error: unknown) => {
        // Covers a lock-acquisition failure before the body could release the reservation.
        releaseCapacityReservation()
        throw error
      })

    const completedSchedulingItemIds = new Set<string>()
    try {
      for (const { item, pendingCopies } of acceptedItems) {
        if (pendingCopies.length > 0) {
          this.scheduleSourceCopy(toKnowledgeBaseId(item.baseId), toKnowledgeItemId(item.id), pendingCopies)
        } else {
          await this.scheduleItem(toKnowledgeBaseId(item.baseId), toKnowledgeItemId(item.id))
        }
        completedSchedulingItemIds.add(item.id)
        // This row now has a job: it is no longer an unqueued reservation.
        // Remove by identity so a competing admission reading
        // `queue + unqueuedPending` mid-loop sees the true distinct count.
        // Identity reconciliation in getUnqueuedPendingCount covers the
        // enqueue-then-remove gap where the row is briefly in both sets.
        this.removePendingEnqueue(base.id, item.id)
      }
    } catch (error) {
      // The failing item and every later item never got a job: clear their
      // reservations (they are marked failed below) so the set cannot leak.
      const remainingUnqueuedIds = acceptedItems
        .map(({ item }) => item.id)
        .filter((itemId) => !completedSchedulingItemIds.has(itemId))
      this.removePendingEnqueues(base.id, remainingUnqueuedIds)
      this.markUnscheduledAcceptedItemsFailed(
        base.id,
        acceptedItems.map(({ item }) => item),
        completedSchedulingItemIds,
        error
      )
      throw error
    }

    return { status: 'added' }
  }

  /** Enqueue the off-lock byte copy for an accepted item; the copy job schedules its next stage. */
  private scheduleSourceCopy(baseId: KnowledgeBaseId, itemId: KnowledgeItemId, copies: KnowledgeSourceCopy[]): void {
    application.get('JobManager').enqueue(
      'knowledge.copy-sources',
      { baseId, itemId, copies },
      {
        idempotencyKey: knowledgeCopySourcesIdempotencyKey(baseId, itemId),
        queue: knowledgeQueueName(baseId)
      }
    )
  }

  /**
   * Remove the existing root items (and their subtrees) whose name an incoming
   * source collides with, for the `replace` strategy. MUST run inside the base
   * mutation lock. When the caller already resolved the conflicts inside this
   * same lock (for the capacity projection), it passes those IDs so the purge
   * removes exactly what was reserved; otherwise re-resolve against the
   * current roots so a change in the cancel->lock gap is honored. The
   * in-flight jobs were already cancelled by the caller outside the lock.
   */
  private async purgeConflictingExistingItems(
    base: KnowledgeBase,
    itemsToAdd: KnowledgeAddItemInput[],
    conflictingExistingRootIds?: string[]
  ): Promise<void> {
    const conflictingIds =
      conflictingExistingRootIds ??
      (() => {
        const currentRoots = knowledgeItemService.getRootItemsByBaseId(base.id)
        return resolveKnowledgeAddConflicts(itemsToAdd, currentRoots).conflictingExistingRootIds
      })()
    if (conflictingIds.length === 0) {
      return
    }
    const subtreeItems = knowledgeItemService.getSubtreeItems(base.id, conflictingIds, {
      includeRoots: true
    })
    await purgeKnowledgeSubtreeWithinLock(base, subtreeItems, { baseId: base.id, reason: 'knowledge-add-replace' })
  }

  async deleteItems(baseId: string, itemIds: string[]): Promise<void> {
    const rootItemIds = knowledgeItemService.getOutermostSelectedItemIds(baseId, itemIds)
    if (rootItemIds.length === 0) {
      return
    }

    knowledgeBaseService.getById(baseId)
    // Deduplicate against live cleanup jobs so a bulk retry can rescue orphaned
    // `deleting` rows (whose job exhausted retries and is gone) while roots
    // already under live cleanup are left to their existing job. Only skip a
    // requested root that is itself covered by a live job (the root equals or
    // descends from a live root). A requested ancestor of a live child must
    // still enqueue: the live child job removes only its own subtree, so
    // dropping the parent would leave the folder and its other contents.
    // Enqueueing the parent alongside the live child is safe — the parent
    // handler cancels the overlapped child when it runs, and the child handler
    // cannot cancel the parent (the parent root is not in the child's subtree).
    // Re-enqueueing a live root together with an unrelated root would cancel
    // the combined job on overlap and strand the unrelated row as `deleting` —
    // the saturated-queue bulk-delete case. Filtering here (not only in the
    // renderer) lets the service retry orphans: the renderer now submits every
    // selected id.
    let deleteRootIds = rootItemIds
    try {
      const liveJobs = await application.get('JobManager').list({
        queue: knowledgeQueueName(toKnowledgeBaseId(baseId)),
        type: 'knowledge.delete-subtree',
        status: [...ACTIVE_JOB_STATUSES],
        limit: KNOWLEDGE_ACTIVE_JOB_LIMIT
      })
      const liveRootIds: string[] = []
      for (const job of liveJobs) {
        const narrowed = narrowKnowledgeJobInput({ type: job.type, input: job.input })
        if (narrowed?.type === 'knowledge.delete-subtree' && narrowed.input.baseId === baseId) {
          liveRootIds.push(...narrowed.input.rootItemIds)
        }
      }
      if (liveRootIds.length > 0) {
        let liveCovered = new Set<string>(liveRootIds)
        try {
          const liveSubtree = knowledgeItemService.getSubtreeItems(baseId, [...new Set(liveRootIds)], {
            includeRoots: true
          })
          liveCovered = new Set([...liveRootIds, ...liveSubtree.map((item) => item.id)])
        } catch (error) {
          logger.warn('Failed to expand live delete-subtree roots; falling back to root ids only', error as Error, {
            baseId
          })
        }
        const filtered: string[] = []
        for (const rootId of rootItemIds) {
          if (liveCovered.has(rootId)) {
            logger.info('Skipping delete for root already under live cleanup', { baseId, rootItemId: rootId })
          } else {
            filtered.push(rootId)
          }
        }
        if (filtered.length === 0) {
          return
        }
        deleteRootIds = filtered
      }
    } catch (error) {
      // A list failure must not block deletion — fall through with the full
      // root set (the pre-dedup behavior) and let enqueue surface any failure.
      logger.warn('Failed to check live delete-subtree jobs; proceeding without dedup', error as Error, {
        baseId
      })
    }

    const knowledgeBaseId = toKnowledgeBaseId(baseId)
    const knowledgeRootItemIds = toKnowledgeItemIds(deleteRootIds)
    await this.knowledgeLockManager.runExclusive(baseId, () =>
      application.get('DbService').withWriteTx((tx) => {
        knowledgeItemService.setSubtreeStatusTx(tx, baseId, deleteRootIds, 'deleting')
        application.get('JobManager').enqueueTx(
          tx,
          'knowledge.delete-subtree',
          { baseId, rootItemIds: deleteRootIds },
          {
            idempotencyKey: knowledgeDeleteSubtreeIdempotencyKey(knowledgeBaseId, knowledgeRootItemIds),
            queue: knowledgeQueueName(knowledgeBaseId)
          }
        )
      })
    )
  }

  async reindexItems(baseId: string, itemIds: string[], options: KnowledgeReindexOptions = {}): Promise<void> {
    assertBaseCanRunRuntimeOperation(baseId, 'reindexItems')
    const rootItemIds = knowledgeItemService.getOutermostSelectedItemIds(baseId, itemIds)
    if (rootItemIds.length === 0) {
      return
    }

    await this.assertSubtreesCanReindex(baseId, rootItemIds)

    knowledgeBaseService.getById(baseId)
    const knowledgeBaseId = toKnowledgeBaseId(baseId)
    const jobManager = application.get('JobManager')
    // Re-check statuses under the base lock: a backfill may have activated these items during the
    // source check, and it looks for this reindex's jobs under the same lock.
    await this.knowledgeLockManager.runExclusive(baseId, async () => {
      const subtreeItems = knowledgeItemService.getSubtreeItems(baseId, rootItemIds, { includeRoots: true })
      // The per-root idempotency key would merge a forced reindex into a pending regular one and lose `force`.
      if (options.force) {
        await this.assertNoConflictingReindexPending(baseId, rootItemIds, subtreeItems)
      }
      this.assertSubtreesSettled(subtreeItems)
      const roots = new Set(rootItemIds)
      let firstBlocked: DirectoryRebuildBlockedError | undefined
      for (const item of subtreeItems) {
        if (item.type !== 'directory' || !roots.has(item.id)) continue
        try {
          assertReindexDirectorySafe(item, knowledgeItemService.getSubtreeItems(baseId, [item.id]))
        } catch (error) {
          if (!(error instanceof DirectoryRebuildBlockedError)) throw error
          // Let every protected root publish its reason before rejecting the whole batch.
          firstBlocked ??= error
        }
      }
      if (firstBlocked) throw firstBlocked

      // One job per root: a delete or replace cancels every job touching its subtree, so roots
      // sharing a job would all be interrupted with it.
      const cacheService = application.get('CacheService')
      for (const rootItemId of toKnowledgeItemIds(rootItemIds)) {
        cacheService.deleteShared(`knowledge.item.reindex_blocked.${rootItemId}`)
        jobManager.enqueue(
          'knowledge.reindex-subtree',
          { baseId, rootItemIds: [rootItemId], ...(options.force ? { force: true } : {}) },
          {
            idempotencyKey: knowledgeReindexSubtreeIdempotencyKey(knowledgeBaseId, [rootItemId]),
            queue: knowledgeQueueName(knowledgeBaseId)
          }
        )
      }
    })
  }

  /**
   * Configures an embedding model on a base that has never had one (BM25-only), then
   * backfills embeddings for its existing items in place — no restore-into-a-new-base
   * needed, since a BM25-only base has no vectors to invalidate. `knowledgeBaseService.
   * update` still rejects switching an already-configured model this way; that case
   * keeps going through `restoreBase` because it does invalidate existing vectors.
   *
   * The model and every `completed` leaf's move back to `processing` commit in one transaction, so
   * no leaf reads as `completed` without vectors, even after a quit. Each leaf is then indexed by
   * its own regular job from the base's own copy; nothing is re-acquired from the originals.
   * `failed` leaves are left alone: they are not searchable, and any later reindex embeds them.
   */
  async enableEmbeddingModel(baseId: string, patch: UpdateKnowledgeBaseDto): Promise<KnowledgeBase> {
    const { updatedBase, leafItemIds } = await this.knowledgeLockManager.runExclusive(baseId, async () => {
      // Read statuses under the lock: an add that ran while this call waited for it may have
      // started an item against the BM25-only configuration.
      const rootItems = knowledgeItemService.getRootItemsByBaseId(baseId).filter((item) => item.status !== 'deleting')
      const rootItemIds = rootItems.map((item) => item.id)
      if (rootItemIds.length > 0) {
        assertBaseCanRunRuntimeOperation(baseId, 'enableEmbeddingModel')
        this.assertSubtreesSettled(knowledgeItemService.getSubtreeItems(baseId, rootItemIds, { includeRoots: true }))
      }
      await this.assertNoReindexPending(baseId)
      return application.get('DbService').withWriteTx((tx) => ({
        updatedBase: knowledgeBaseService.updateTx(tx, baseId, patch, { allowEmbeddingModelBackfill: true }),
        leafItemIds: knowledgeItemService.activateCompletedLeavesTx(tx, baseId)
      }))
    })

    await this.scheduleBackfillLeaves(baseId, leafItemIds)
    return updatedBase
  }

  /**
   * A queued or still-copying reindex leaves its items `completed`, so only its job shows it is
   * pending; a backfill admitted next to it would index the old copy over the refreshed one.
   */
  private async assertNoReindexPending(baseId: string): Promise<void> {
    const [reindexJob] = await application.get('JobManager').list({
      queue: knowledgeQueueName(toKnowledgeBaseId(baseId)),
      type: 'knowledge.reindex-subtree',
      status: [...ACTIVE_JOB_STATUSES],
      limit: 1
    })
    if (reindexJob) {
      throw DataApiErrorFactory.validation(
        { base: [`Knowledge base '${baseId}' has a reindex in progress`] },
        'Cannot enable an embedding model until the reindex finishes'
      )
    }
  }

  /**
   * Reject a forced reindex when an active reindex job overlaps any requested root's subtree or
   * ancestor chain; unrelated items have independent per-root idempotency keys and do not collide.
   */
  private async assertNoConflictingReindexPending(
    baseId: string,
    rootItemIds: string[],
    subtreeItems: KnowledgeItem[]
  ): Promise<void> {
    const activeReindexJobs = await application.get('JobManager').list({
      queue: knowledgeQueueName(toKnowledgeBaseId(baseId)),
      type: 'knowledge.reindex-subtree',
      status: [...ACTIVE_JOB_STATUSES]
    })
    if (activeReindexJobs.length === 0) {
      return
    }

    const relatedItemIds = new Set<string>(subtreeItems.map((item) => item.id))
    const itemById = new Map(subtreeItems.map((item) => [item.id, item]))
    for (const rootItemId of rootItemIds) {
      let currentGroupId = itemById.get(rootItemId)?.groupId ?? null
      while (currentGroupId && !relatedItemIds.has(currentGroupId)) {
        relatedItemIds.add(currentGroupId)
        currentGroupId = knowledgeItemService.getById(currentGroupId).groupId ?? null
      }
    }

    const hasConflict = activeReindexJobs.some((job) => {
      const narrowed = narrowKnowledgeJobInput(job)
      if (!narrowed || narrowed.type !== 'knowledge.reindex-subtree') {
        // Conservatively treat an unparseable reindex snapshot on this base as conflicting.
        return true
      }
      return narrowed.input.rootItemIds.some((jobRootId) => relatedItemIds.has(jobRootId))
    })

    if (hasConflict) {
      throw new KnowledgeReindexPendingError(
        `Knowledge base '${baseId}' already has a reindex in progress for one or more selected items`
      )
    }
  }

  /** Give each activated leaf its own indexing job; a leaf that cannot be scheduled fails on its own. */
  private async scheduleBackfillLeaves(baseId: string, leafItemIds: string[]): Promise<void> {
    for (const itemId of leafItemIds) {
      try {
        await this.scheduleItem(toKnowledgeBaseId(baseId), toKnowledgeItemId(itemId))
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        logger.error(
          'Failed to schedule embedding backfill for knowledge item',
          error instanceof Error ? error : new Error(message),
          {
            baseId,
            itemId
          }
        )
        knowledgeItemService.setSubtreeStatus(baseId, [itemId], 'failed', {
          error: `Failed to schedule knowledge item job: ${message}`
        })
      }
    }
  }

  async scheduleItem(
    baseId: KnowledgeBaseId,
    itemId: KnowledgeItemId,
    parentJobId: string | null = null,
    options: KnowledgeSourcePlanOptions = {}
  ): Promise<void> {
    const resolved = await this.resolveSchedulePlan(baseId, itemId, options)
    if (!resolved) {
      return
    }
    const { base, item, plan } = resolved

    const jobManager = application.get('JobManager')
    if (plan.kind === 'prepare-root') {
      jobManager.enqueue(
        'knowledge.prepare-root',
        { baseId, itemId },
        {
          idempotencyKey: knowledgePrepareIdempotencyKey(baseId, itemId),
          queue: knowledgeQueueName(baseId),
          parentId: parentJobId ?? undefined
        }
      )
      return
    }

    if (plan.kind === 'needsFileProcessing') {
      if (item.type !== 'file') {
        throw new Error(`File processing source plan produced for non-file item: ${item.id}`)
      }
      const processorId = FileProcessorIdSchema.parse(base.fileProcessorId)
      const fileProcessing = application.get('FileProcessingService')
      const sourcePath = getKnowledgeBaseFilePath(baseId, item.data.relativePath)
      const processedRelativePath = getProcessedMarkdownRelativePath(item.data.relativePath)
      if (item.data.indexedRelativePath !== processedRelativePath) {
        this.assertKnowledgeRelativePathNotReserved(baseId, base.fileProcessorId, item.id, processedRelativePath)
        await assertKnowledgeFileTargetAvailable(baseId, processedRelativePath)
      }
      const processedPath = getKnowledgeBaseFilePath(baseId, processedRelativePath)
      let started: StartedFileProcessingTask
      try {
        started = await fileProcessing.startTask({
          feature: 'document_to_markdown',
          file: { kind: 'path', path: sourcePath },
          output: { kind: 'path', path: processedPath },
          context: { dataId: item.id },
          processorId
        })
      } catch (error) {
        const isMissingLocalOcrModel =
          error instanceof Error &&
          'code' in error &&
          error.code === FILE_PROCESSING_ERROR_LOCAL_OCR_MODEL_NOT_DOWNLOADED
        if (!isMissingLocalOcrModel) throw error
        knowledgeItemService.updateStatus(itemId, 'failed', {
          error: KNOWLEDGE_ITEM_ERROR_LOCAL_OCR_MODEL_NOT_DOWNLOADED
        })
        return
      }
      const { task, done } = started
      this.fileProcessingWaits.add(baseId, itemId, task.id)
      done
        .then(() => {
          this.fileProcessingWaits.delete(itemId)
          this.scheduleFileProcessingCheck(baseId, itemId, task.id, { parentJobId, processedRelativePath })
        })
        .catch((error: unknown) => {
          logger.error('Failed to schedule the file-processing result check', error as Error, {
            baseId,
            itemId,
            fileProcessingTaskId: task.id
          })
        })
      return
    }

    await this.scheduleIndexing(baseId, itemId, parentJobId)
  }

  private async resolveSchedulePlan(
    baseId: KnowledgeBaseId,
    itemId: KnowledgeItemId,
    options: KnowledgeSourcePlanOptions
  ): Promise<{ base: KnowledgeBase; item: KnowledgeItem; plan: KnowledgeSourcePlan } | null> {
    const resolve = async (): Promise<{
      base: KnowledgeBase
      item: KnowledgeItem
      plan: KnowledgeSourcePlan
    } | null> => {
      const base = knowledgeBaseService.getById(baseId)
      const item = knowledgeItemService.getById(itemId)
      if (item.baseId !== baseId) {
        throw new Error(`Knowledge item '${itemId}' does not belong to base '${baseId}'`)
      }
      if (item.status === 'deleting') {
        return null
      }

      const plan = planKnowledgeItemSource(base, item, options)
      if (plan.kind === 'invalid') {
        knowledgeItemService.updateStatus(itemId, 'failed', { error: plan.reason })
        return null
      }

      // A reindex just replaced this file's bytes. When the plan will not regenerate its processed
      // artifact, drop its index entry, unpin the path, and reclaim the bytes together under the
      // base lock so `material.relative_path` cannot outlive the unpinned artifact.
      if (options.forceFileReprocess && plan.kind === 'index-documents' && item.type === 'file') {
        const staleRelativePath = item.data.indexedRelativePath
        if (staleRelativePath) {
          await deleteKnowledgeItemVectors(base, [itemId])
          knowledgeItemService.clearIndexedRelativePath(itemId)
          await deleteKnowledgeItemFilesBestEffort(
            baseId,
            [{ type: 'file', data: { relativePath: staleRelativePath } }],
            {
              baseId,
              itemId,
              staleRelativePath
            }
          )
        }
      }

      return { base, item, plan }
    }

    // Reindex scheduling observes `base.fileProcessorId` alongside index cleanup and artifact unpinning.
    return options.forceFileReprocess ? this.knowledgeLockManager.runExclusive(baseId, resolve) : resolve()
  }

  /** Enqueue the job that reads a settled file-processing task's result and hands the item on. */
  private scheduleFileProcessingCheck(
    baseId: KnowledgeBaseId,
    itemId: KnowledgeItemId,
    fileProcessingTaskId: FileProcessingTaskId,
    options: { parentJobId: string | null; processedRelativePath: string }
  ): void {
    const { parentJobId, processedRelativePath } = options
    application.get('JobManager').enqueue(
      'knowledge.check-file-processing-result',
      { baseId, itemId, fileProcessingTaskId, processedRelativePath },
      {
        idempotencyKey: knowledgeFileProcessingCheckIdempotencyKey(baseId, itemId, fileProcessingTaskId),
        queue: knowledgeQueueName(baseId),
        parentId: parentJobId ?? undefined
      }
    )
  }

  /**
   * Enqueue the index-documents job for an item. The single point that builds
   * this job's idempotency key, queue, and parent id — shared by `scheduleItem`
   * and the file-processing check handler so the enqueue stays identical.
   */
  async scheduleIndexing(
    baseId: KnowledgeBaseId,
    itemId: KnowledgeItemId,
    parentJobId: string | null = null
  ): Promise<void> {
    const jobManager = application.get('JobManager')
    jobManager.enqueue(
      'knowledge.index-documents',
      { baseId, itemId },
      {
        idempotencyKey: knowledgeIndexIdempotencyKey(baseId, itemId, parentJobId),
        queue: knowledgeQueueName(baseId),
        parentId: parentJobId ?? undefined
      }
    )
  }

  /**
   * Park items stranded mid-indexing by an app quit / restart at `failed`.
   *
   * Indexing handlers declare `recovery: 'abandon'`, so an interrupted job is
   * cancelled rather than silently resumed on the next launch — a deliberate
   * quit must not auto-spend the (paid) embedding API. The job side is handled
   * by JobManager's startup recovery; this closes the item side. The common case
   * (handler settled the abort as cancelled) is already flipped to `failed` by
   * the job's onSettled; this is the boot-time safety net for the stragglers
   * onSettled lost the race to write (process exited first) or never ran (hard
   * kill / crash). Marking them `failed` clears the perpetual spinner and makes
   * them reindexable so the user can finish them on demand.
   */
  recoverInterruptedItems(): void {
    try {
      const failedCount = knowledgeItemService.failInterruptedItems(KNOWLEDGE_ITEM_ERROR_INDEXING_INTERRUPTED)
      if (failedCount > 0) {
        logger.info('Recovered interrupted knowledge items', { count: failedCount })
      }
    } catch (error) {
      logger.error('Failed to recover interrupted knowledge items', error as Error)
    }
  }

  recoverDeletingItems(): void {
    let deletingRootGroups: Awaited<ReturnType<typeof knowledgeItemService.getDeletingRootGroups>>
    try {
      deletingRootGroups = knowledgeItemService.getDeletingRootGroups()
    } catch (error) {
      logger.error('Failed to scan deleting knowledge items for recovery', error as Error)
      return
    }

    if (deletingRootGroups.length === 0) {
      return
    }

    const jobManager = application.get('JobManager')
    for (const { baseId, rootItemIds } of deletingRootGroups) {
      for (let i = 0; i < rootItemIds.length; i += DELETE_RECOVERY_ROOT_CHUNK_SIZE) {
        const rootItemIdChunk = rootItemIds.slice(i, i + DELETE_RECOVERY_ROOT_CHUNK_SIZE)
        try {
          jobManager.enqueue(
            'knowledge.delete-subtree',
            { baseId, rootItemIds: rootItemIdChunk },
            {
              idempotencyKey: knowledgeDeleteSubtreeIdempotencyKey(
                toKnowledgeBaseId(baseId),
                toKnowledgeItemIds(rootItemIdChunk)
              ),
              queue: knowledgeQueueName(toKnowledgeBaseId(baseId))
            }
          )
        } catch (error) {
          logger.error('Failed to enqueue recovered knowledge delete cleanup', error as Error, {
            baseId,
            rootItemIds: rootItemIdChunk
          })
        }
      }
    }
  }

  private async assertSubtreesCanReindex(baseId: string, rootItemIds: string[]): Promise<void> {
    // rootItemIds comes from getOutermostSelectedItemIds, which guarantees the roots are mutually
    // non-descendant (disjoint subtrees), so one batched query's union equals the per-root sum.
    const subtreeItems = knowledgeItemService.getSubtreeItems(baseId, rootItemIds, { includeRoots: true })
    const rootIdSet = new Set(rootItemIds)
    const roots = subtreeItems.filter((item) => rootIdSet.has(item.id))

    // Reindex re-acquires from the real source and then resets or replaces the subtree's index
    // (reindexSubtreeJobHandler), so a root whose source is gone would leave search with nothing
    // to rebuild from — reject up front. Only the root's own source matters: a directory is rescanned
    // from data.source and its children recreated, a file leaf re-copies its own data.source, and
    // note/url re-acquire from the DB / network. A v1-migrated folder child reindexed on its own is a
    // file root pointing at a path outside any base, so this rejects it too. Distinguish a genuinely
    // missing source (delete-and-re-add) from one we could not verify (transient/permission error,
    // which should retry rather than be destroyed).
    const sourceStates = await Promise.all(roots.map((root) => classifyKnowledgeItemReacquireSource(root)))

    const missingSourceItemIds: string[] = []
    const unverifiableSourceItemIds: string[] = []
    roots.forEach((root, index) => {
      if (sourceStates[index] === 'missing') {
        missingSourceItemIds.push(root.id)
      } else if (sourceStates[index] === 'unverifiable') {
        unverifiableSourceItemIds.push(root.id)
      }
    })

    if (missingSourceItemIds.length > 0) {
      throw DataApiErrorFactory.validation(
        {
          item: [`Knowledge item source no longer exists on disk for ${missingSourceItemIds.length} item(s)`]
        },
        'Cannot reindex a knowledge item whose source file or folder no longer exists; delete it and add it again to rebuild'
      )
    }

    if (unverifiableSourceItemIds.length > 0) {
      throw DataApiErrorFactory.validation(
        {
          item: [`Could not verify the knowledge item source on disk for ${unverifiableSourceItemIds.length} item(s)`]
        },
        'Could not verify the knowledge item source (it may be temporarily unavailable); please try again'
      )
    }
  }

  /** Reject while any item of the given subtrees is still running or being deleted. */
  private assertSubtreesSettled(subtreeItems: KnowledgeItem[]): void {
    const blockingStatusCounts = new Map<KnowledgeItemStatus, number>()
    for (const item of subtreeItems) {
      if (REINDEX_ALLOWED_STATUSES.has(item.status)) {
        continue
      }
      blockingStatusCounts.set(item.status, (blockingStatusCounts.get(item.status) ?? 0) + 1)
    }

    if (blockingStatusCounts.size === 0) {
      return
    }

    const statusSummary = [...blockingStatusCounts.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([status, count]) => `${status}=${count}`)
      .join(', ')

    throw DataApiErrorFactory.validation(
      {
        item: [`Knowledge item subtree is still running or being deleted: ${statusSummary}`]
      },
      'Cannot reindex knowledge item until the entire subtree is completed or failed'
    )
  }

  private rollbackAcceptedItems(baseId: string, items: KnowledgeItem[], originalError: unknown): void {
    for (const item of items) {
      try {
        knowledgeItemService.delete(item.id)
      } catch (cleanupError) {
        logger.error(
          'Failed to rollback accepted knowledge item after addItems failure',
          cleanupError instanceof Error ? cleanupError : new Error(String(cleanupError)),
          {
            baseId,
            itemId: item.id,
            addError: originalError instanceof Error ? originalError.message : String(originalError)
          }
        )
      }
    }
  }

  /** Reserve an input's `raw/` names and return the row to create plus the byte copies it is owed. */
  private planRuntimeAddItemInput(
    fileProcessorId: string | null | undefined,
    input: KnowledgeAddItemInput,
    reservedPaths: Set<string>
  ): { createInput: CreateKnowledgeItemDto; copies: KnowledgeSourceCopy[] } {
    if (input.type === 'url') {
      if (!input.data.snapshotPath) {
        return { createInput: input, copies: [] }
      }
      // Restore: copy the captured snapshot markdown into this base under a
      // collision-free name and pin the item to it, so the first index reads the
      // snapshot offline (see ensureSnapshot) instead of re-fetching the page.
      const snapshotName = getKnowledgeSourceRelativePath(input.data.snapshotPath)
      const relativePath = reserveImportedFileRelativePath(snapshotName, false, reservedPaths)
      return {
        createInput: {
          groupId: input.groupId,
          type: 'url',
          data: { source: input.data.source, url: input.data.url, relativePath }
        },
        copies: [{ from: input.data.snapshotPath, relativePath }]
      }
    }

    if (input.type !== 'file') {
      return { createInput: input, copies: [] }
    }

    assertSupportedKnowledgeFilePath(input.data.path)
    const fileName = getKnowledgeSourceRelativePath(input.data.path)
    // A restore that carries a processed artifact reserves the artifact slot too, even if
    // the destination base has no processor configured, so the copied `.md` cannot collide.
    const reserveArtifact =
      needsProcessedArtifactReservation(fileProcessorId, fileName) || Boolean(input.data.indexedPath)
    const relativePath = reserveImportedFileRelativePath(fileName, reserveArtifact, reservedPaths)
    const sourceCopy: KnowledgeSourceCopy = { from: input.data.path, relativePath }

    if (input.data.indexedPath) {
      // Copy the already-processed artifact next to the source under the reserved name
      // and pin the item to it, so indexing skips the file processor (see needsFileProcessing).
      const indexedRelativePath = getProcessedMarkdownRelativePath(relativePath)
      return {
        createInput: {
          groupId: input.groupId,
          type: 'file',
          data: { source: input.data.source, relativePath, indexedRelativePath }
        },
        copies: [sourceCopy, { from: input.data.indexedPath, relativePath: indexedRelativePath }]
      }
    }

    return {
      createInput: {
        groupId: input.groupId,
        type: 'file',
        data: {
          source: input.data.source,
          relativePath
        }
      },
      copies: [sourceCopy]
    }
  }

  private assertKnowledgeRelativePathNotReserved(
    baseId: string,
    fileProcessorId: string | null | undefined,
    itemId: string,
    relativePath: string
  ): void {
    // A deleting row's pending cleanup still unlinks its paths, so the processed output must not claim them.
    // The path projection includes deleting rows, matching the previous full read.
    const reserved = collectKnowledgeReservedRelativePaths(knowledgeItemService.getItemPathDataByBaseId(baseId), {
      fileProcessorId,
      excludeItemId: itemId
    })
    if (reserved.has(relativePath)) {
      throw new Error(t('knowledge.file.already_exists', { path: relativePath }))
    }
  }

  private markUnscheduledAcceptedItemsFailed(
    baseId: string,
    items: KnowledgeItem[],
    completedSchedulingItemIds: Set<string>,
    originalError: unknown
  ): void {
    const message = originalError instanceof Error ? originalError.message : String(originalError)
    markUnscheduledKnowledgeItemsFailed({
      baseId,
      items,
      completedItemIds: completedSchedulingItemIds,
      errorMessage: message,
      failedStatusError: `Failed to schedule knowledge item job: ${message}`,
      logger,
      logMessage: 'Failed to mark unscheduled knowledge item after addItems scheduling failure'
    })
  }
}

function assertSupportedKnowledgeFilePath(filePath: string): void {
  if (!KNOWLEDGE_SUPPORTED_FILE_EXT_SET.has(getFileExt(filePath).toLowerCase())) {
    throw new Error(`Unsupported knowledge file type: ${filePath}`)
  }
}
