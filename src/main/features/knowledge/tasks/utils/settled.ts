import { knowledgeItemService } from '@data/services/KnowledgeItemService'
import type { JobSettledEvent } from '@main/core/job/types'
import type { LoggerService } from '@main/core/logger/LoggerService'
import { isDataApiNotFoundError } from '@shared/data/api/errors'
import { JOB_ERROR_CODES } from '@shared/data/api/schemas/jobs'
import {
  KNOWLEDGE_ITEM_ERROR_INDEXING_INTERRUPTED,
  KNOWLEDGE_ITEM_ERROR_INDEXING_TIMED_OUT
} from '@shared/data/types/knowledge'

export async function markKnowledgeItemFailedOnSettled(
  event: JobSettledEvent<{ itemId: string }>,
  logger: LoggerService,
  logMessage: string
): Promise<void> {
  if (event.status === 'completed') return

  const { itemId } = event.input

  // Map aborted/timed-out indexing jobs to stable error codes so the UI shows
  // localized guidance instead of raw internal abort or timeout strings.
  const reason =
    event.status === 'cancelled'
      ? KNOWLEDGE_ITEM_ERROR_INDEXING_INTERRUPTED
      : event.error?.code === JOB_ERROR_CODES.HANDLER_TIMEOUT
        ? KNOWLEDGE_ITEM_ERROR_INDEXING_TIMED_OUT
        : event.error?.message?.trim() || `Job ${event.status}`
  try {
    const item = knowledgeItemService.getById(itemId)
    if (item.status === 'deleting') return

    knowledgeItemService.updateStatus(itemId, 'failed', { error: reason })
  } catch (error) {
    if (isDataApiNotFoundError(error)) return
    logger.error(logMessage, error instanceof Error ? error : new Error(String(error)), {
      jobId: event.jobId,
      itemId
    })
  }
}
