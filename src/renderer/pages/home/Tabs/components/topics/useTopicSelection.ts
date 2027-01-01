import type { TFunction } from 'i18next'
import { useCallback, useRef, useState } from 'react'

import { dataApiService } from '@data/DataApiService'
import { loggerService } from '@logger'
import { restoreRecycleBinItems, showRecycleBinBatchUndo } from '@renderer/services/recycleBinFeedback'
import { toast } from '@renderer/services/toast'
import type { Topic } from '@renderer/types/topic'
import { findLatestActive } from '@renderer/utils/resourceEntity'
import { isTrashTargetNotFoundError, isTrashTopicBusyError } from '@shared/ipc/errors/trash'

const logger = loggerService.withContext('Topics')

/** What the topic selection cluster needs from the list it sits above. */
export interface TopicSelectionDeps {
  activeTopicIdRef: { current: string }
  clearActiveTopic: () => void
  deleteTopicsByIds: (ids: string[]) => Promise<{ deletedIds: string[] }>
  refreshTopics: () => Promise<unknown>
  restoreTopic: (id: string) => Promise<unknown>
  setActiveTopic: (topic: Topic) => void
  t: TFunction
  topicsRef: { current: readonly Topic[] }
}

/**
 * Multi-select and batch archive for the topic list, kept out of Topics.tsx so the component stays
 * inside its renderer perf budget.
 */
export function useTopicSelection(deps: TopicSelectionDeps) {
  const {
    activeTopicIdRef,
    clearActiveTopic,
    deleteTopicsByIds,
    refreshTopics,
    restoreTopic,
    setActiveTopic,
    t,
    topicsRef
  } = deps

  const bulkArchivingTopicsRef = useRef(false)
  const [isTopicSelectionMode, setIsTopicSelectionMode] = useState(false)
  const [selectedTopicIds, setSelectedTopicIds] = useState<Set<string>>(new Set())
  const [isBulkArchivingTopics, setIsBulkArchivingTopics] = useState(false)

  const handleToggleTopicSelection = useCallback((topicId: string, selected: boolean) => {
    setSelectedTopicIds((current) => {
      const next = new Set(current)
      if (selected) next.add(topicId)
      else next.delete(topicId)
      return next
    })
  }, [])

  const handleSelectAllFilteredTopics = useCallback((filteredItems: readonly Topic[]) => {
    setSelectedTopicIds((current) => {
      const next = new Set(current)
      for (const topic of filteredItems) {
        if (!topic.pinned) next.add(topic.id)
      }
      return next
    })
  }, [])

  const handleCancelTopicSelection = useCallback(() => {
    setSelectedTopicIds(new Set())
    setIsTopicSelectionMode(false)
  }, [])

  const handleArchiveSelectedTopics = useCallback(async () => {
    if (bulkArchivingTopicsRef.current) return

    const topicsToArchive = topicsRef.current.filter((topic) => selectedTopicIds.has(topic.id) && !topic.pinned)
    if (topicsToArchive.length === 0) return

    bulkArchivingTopicsRef.current = true
    setIsBulkArchivingTopics(true)
    const topicIds = topicsToArchive.map((topic) => topic.id)
    const topicIdSet = new Set(topicIds)
    const activeTopicId = activeTopicIdRef.current
    const replacement = topicIdSet.has(activeTopicId)
      ? findLatestActive(topicsRef.current.filter((topic) => !topicIdSet.has(topic.id)))
      : undefined

    try {
      const result = await deleteTopicsByIds(topicIds)
      const deletedIds = [...result.deletedIds]
      if (deletedIds.length === 0) {
        await refreshTopics().catch((err) => {
          logger.warn('Failed to refresh after stale topic batch archive', { err })
        })
        toast.info(t('recycle_bin.already_moved'))
        return
      }

      showRecycleBinBatchUndo({
        itemCount: deletedIds.length,
        onUndo: () =>
          restoreRecycleBinItems({
            ids: deletedIds,
            restore: restoreTopic,
            getActive: (id) => dataApiService.get(`/topics/${id}`),
            refresh: refreshTopics
          })
      })

      await refreshTopics().catch((err) => {
        logger.warn('Failed to refresh topics after batch archive', { err })
      })

      const deletedIdSet = new Set(deletedIds)
      const currentActiveTopicId = activeTopicIdRef.current
      if (deletedIdSet.has(activeTopicId) && (!currentActiveTopicId || deletedIdSet.has(currentActiveTopicId))) {
        if (replacement) setActiveTopic(replacement)
        else clearActiveTopic()
      }
      handleCancelTopicSelection()
    } catch (err) {
      logger.error('Failed to batch archive topics', { topicIds, err })
      if (isTrashTargetNotFoundError(err)) toast.info(t('recycle_bin.already_moved'))
      else if (isTrashTopicBusyError(err)) toast.info(t('recycle_bin.move.blocked_generation'))
      else toast.error(t('recycle_bin.move_failed'))
    } finally {
      bulkArchivingTopicsRef.current = false
      setIsBulkArchivingTopics(false)
    }
  }, [
    activeTopicIdRef,
    clearActiveTopic,
    deleteTopicsByIds,
    handleCancelTopicSelection,
    refreshTopics,
    restoreTopic,
    selectedTopicIds,
    setActiveTopic,
    t,
    topicsRef
  ])
  return {
    isTopicSelectionMode,
    setIsTopicSelectionMode,
    selectedTopicIds,
    isBulkArchivingTopics,
    handleToggleTopicSelection,
    handleSelectAllFilteredTopics,
    handleCancelTopicSelection,
    handleArchiveSelectedTopics
  }
}
