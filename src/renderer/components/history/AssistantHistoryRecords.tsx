import { Bot } from 'lucide-react'
import { type ReactElement, type ReactNode, useCallback, useLayoutEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { cacheService } from '@data/CacheService'
import { loggerService } from '@logger'
import { AssistantAvatarImage } from '@renderer/components/Avatar/AssistantAvatarImage'
import type { ResolvedAction } from '@renderer/components/chat/actions/menuPresentation'
import { useTopicMenuPreset } from '@renderer/components/chat/actions/useTopicMenuActions'
import { permanentDeletePopup } from '@renderer/components/chat/DeleteConversationOwnerConfirmDialog'
import { renderAssistantEntityIcon } from '@renderer/components/chat/resourceList/base'
import { AssistantSelector } from '@renderer/components/resourceCatalog/selectors'
import { dataApiService } from '@renderer/data/DataApiService'
import { useSharedCacheValue } from '@renderer/data/hooks/useCache'
import { usePreference } from '@renderer/data/hooks/usePreference'
import { useClearTopicMessages } from '@renderer/hooks/chat/useClearTopicMessages'
import { useConversationExportMenuOptions } from '@renderer/hooks/chat/useConversationExportMenuOptions'
import { useTopicRenameState } from '@renderer/hooks/chat/useTopicRenameState'
import { useResolvedCommand } from '@renderer/hooks/command'
import { useAssistantTopicsSource } from '@renderer/hooks/resourceViewSources'
import { useAssistants } from '@renderer/hooks/useAssistant'
import { useConversationNavigation } from '@renderer/hooks/useConversationNavigation'
import { useCurrentDayStart } from '@renderer/hooks/useCurrentDayStart'
import { useNotesSettings } from '@renderer/hooks/useNotesSettings'
import { useOptimisticResourceName } from '@renderer/hooks/useOptimisticResourceName'
import { usePins } from '@renderer/hooks/usePins'
import {
  cancelTopicRenaming,
  finishTopicRenaming,
  getTopicMessages,
  mapApiTopicToRendererTopic,
  startTopicRenaming,
  useTopicMutations
} from '@renderer/hooks/useTopic'
import {
  restoreRecycleBinItem,
  restoreRecycleBinItems,
  showRecycleBinBatchUndo,
  showRecycleBinUndo
} from '@renderer/services/recycleBinFeedback'
import { toast } from '@renderer/services/toast'
import type { Topic as RendererTopic } from '@renderer/types/topic'
import { fetchMessagesSummary } from '@renderer/utils/aiGeneration'
import { sortTopicsForDisplayGroups } from '@renderer/utils/chat/topicsHelpers'
import { getErrorMessage } from '@renderer/utils/error'
import { matchesSearchText } from '@renderer/utils/pinyin'
import { pickNeighbourAfterRemoval } from '@renderer/utils/resourceEntity'
import { classifyTurn } from '@shared/ai/transport'
import { DEFAULT_ASSISTANT_EMOJI } from '@shared/data/presets/defaultAssistant'
import type { Topic as ApiTopic } from '@shared/data/types/topic'
import { isTrashTargetNotFoundError, isTrashTopicBusyError } from '@shared/ipc/errors/trash'

import { HistoryRecordsContent } from './components/HistoryRecordsContent'
import { HistorySourceFilterField } from './components/HistorySourceFilter'
import type { HistoryBulkDeleteResult, HistoryRecordDescriptor, HistoryRowState } from './historyRecordsDescriptor'
import {
  ALL_SOURCE_ID,
  buildAssistantSources,
  findAdjacentHistoryRecordAfterBulkDelete,
  getTopicSourceId
} from './historyRecordsHelpers'
import type { HistoryBulkMoveTarget } from './historyRecordsTypes'
import { useHistoryRecordsController } from './useHistoryRecordsController'

const logger = loggerService.withContext('AssistantHistoryRecords')

const getTopicStreamStatusCacheKey = (topicId: string) => `topic.stream.statuses.${topicId}` as const

function isHistoryTopicPermanentDeleteBusy(topicId: string): boolean {
  const entry = cacheService.getShared(getTopicStreamStatusCacheKey(topicId))
  const flags = classifyTurn(entry?.status)
  return flags.isStreamLive || flags.isAwaitingApproval || (entry?.awaitingApprovalAnchors.length ?? 0) > 0
}

function survivingHistoryNeighbor<T extends { id: string }>(
  orderedBeforeDelete: readonly T[],
  refreshed: readonly T[],
  deletedId: string,
  neighborBeforeDelete: T | undefined
): T | undefined {
  const remaining = refreshed.filter((item) => item.id !== deletedId)
  if (neighborBeforeDelete) {
    const stillThere = remaining.find((item) => item.id === neighborBeforeDelete.id)
    if (stillThere) return stillThere
  }
  if (remaining.length === 0) return undefined

  const remainingIds = new Set(remaining.map((item) => item.id))
  const fallback = orderedBeforeDelete.find((item) => item.id !== deletedId && remainingIds.has(item.id))
  return fallback ? remaining.find((item) => item.id === fallback.id) : remaining[0]
}

function historyPermanentDeleteFailureMessage(err: unknown, translate: (key: string) => string): string {
  if (isTrashTargetNotFoundError(err)) return translate('recycle_bin.delete.stale')
  if (isTrashTopicBusyError(err)) return translate('recycle_bin.delete.busy')
  if (err instanceof Error && err.message) return err.message
  return translate('chat.topics.manage.delete.error')
}

type HistoryTopicItem = ApiTopic & { assistantId: string | undefined; pinned: boolean }

function AssistantHistoryRowState({
  topicId,
  children
}: {
  topicId: string
  children: (state: HistoryRowState) => ReactElement
}) {
  const { isRenaming } = useTopicRenameState(topicId)
  useSharedCacheValue(`topic.stream.statuses.${topicId}` as const)
  return children({ isRenaming })
}

const getHistoryTopicId = (topic: HistoryTopicItem) => topic.id

interface AssistantHistoryActionsDeps {
  activeRecordId: string | null | undefined
  batchUpdateTopics: ReturnType<typeof useTopicMutations>['batchUpdateTopics']
  clearTopicMessages: ReturnType<typeof useClearTopicMessages>
  conversationNav: ReturnType<typeof useConversationNavigation>
  deleteTopicById: ReturnType<typeof useTopicMutations>['deleteTopic']
  deleteTopics: ReturnType<typeof useTopicMutations>['deleteTopics']
  getRendererTopic: (topic: ApiTopic) => RendererTopic
  onActiveTopicChange: ((topic: RendererTopic | null) => void) | undefined
  onClose: () => void
  onLocalPermanentDeletePendingChange: ((id: string | null) => void) | undefined
  onRecordSelect: ((topic: RendererTopic) => void) | undefined
  patchTopic: ReturnType<typeof useTopicMutations>['updateTopic']
  refetch: ReturnType<typeof useAssistantTopicsSource>['refetch']
  renameTopicOptimistically: ReturnType<typeof useOptimisticResourceName<ApiTopic>>['rename']
  restoreTopic: ReturnType<typeof useTopicMutations>['restoreTopic']
  t: (key: string, options?: Record<string, unknown>) => string
  timeSortedTopics: HistoryTopicItem[]
  toggleTopicPin: ReturnType<typeof usePins>['togglePin']
  topics: HistoryTopicItem[]
}

function createAssistantHistoryActions(depsRef: { current: AssistantHistoryActionsDeps }) {
  let permanentDeleteLock = false

  const handleTopicSelect = (topic: ApiTopic) => {
    const { conversationNav, getRendererTopic, onClose, onRecordSelect, t } = depsRef.current
    const title = topic.name || t('chat.default.topic.name')
    if (conversationNav.navigateToConversation(topic.id, title)) return

    onRecordSelect?.(getRendererTopic(topic))
    onClose()
  }

  const updateTopic = (topic: Pick<RendererTopic, 'id' | 'isNameManuallyEdited' | 'name'>) =>
    depsRef.current.patchTopic(topic.id, { name: topic.name, isNameManuallyEdited: topic.isNameManuallyEdited })

  const handlePinTopic = async (topic: Pick<RendererTopic, 'id'>) => {
    try {
      await depsRef.current.toggleTopicPin(topic.id)
      return true
    } catch (err) {
      logger.error('Failed to toggle topic pin from history records', { topicId: topic.id, err })
      return false
    }
  }

  const handleDeleteTopicFromMenu = async (topic: RendererTopic) => {
    if (topic.pinned) return
    const {
      activeRecordId,
      deleteTopicById,
      getRendererTopic,
      onActiveTopicChange,
      refetch,
      restoreTopic,
      t,
      timeSortedTopics
    } = depsRef.current

    try {
      await deleteTopicById(topic.id)
    } catch (err) {
      logger.error('Failed to delete topic from history records', { topicId: topic.id, err })
      if (isTrashTargetNotFoundError(err)) toast.info(t('recycle_bin.already_moved'))
      else if (isTrashTopicBusyError(err)) toast.info(t('recycle_bin.move.blocked_generation'))
      else toast.error(err instanceof Error ? err.message : t('recycle_bin.move_failed'))
      return
    }

    if (topic.id === activeRecordId) {
      const nextTopic = findAdjacentHistoryRecordAfterBulkDelete(
        timeSortedTopics,
        [topic.id],
        topic.id,
        (candidate) => candidate.id
      )
      onActiveTopicChange?.(nextTopic ? getRendererTopic(nextTopic) : null)
    }

    showRecycleBinUndo({
      itemName: topic.name || t('chat.default.topic.name'),
      onUndo: () =>
        restoreRecycleBinItem({
          id: topic.id,
          restore: restoreTopic,
          getActive: (id) => dataApiService.get(`/topics/${id}`),
          refresh: refetch
        })
    })
  }

  const handlePermanentDeleteTopic = async (topic: RendererTopic) => {
    if (permanentDeleteLock) return
    permanentDeleteLock = true
    const { deleteTopicById, onActiveTopicChange, onLocalPermanentDeletePendingChange, refetch, t } = depsRef.current
    try {
      await permanentDeletePopup.show({
        kind: 'conversation',
        target: 'topic',
        name: topic.name.trim() || t('chat.default.topic.name'),
        action: async () => {
          const liveTopic = depsRef.current.topics.find((candidate) => candidate.id === topic.id)
          if (liveTopic?.pinned) {
            throw new Error(t('recycle_bin.delete.pinned'))
          }
          if (isHistoryTopicPermanentDeleteBusy(topic.id)) {
            throw new Error(t('recycle_bin.delete.busy'))
          }

          const orderedBeforeDelete = depsRef.current.timeSortedTopics
          const neighborBeforeDelete = pickNeighbourAfterRemoval(orderedBeforeDelete, topic.id)
          onLocalPermanentDeletePendingChange?.(topic.id)
          try {
            let outcome
            try {
              outcome = await deleteTopicById(topic.id, { permanent: true, targetState: 'active' })
            } catch (err) {
              logger.error('Failed to permanently delete topic from history records', { topicId: topic.id, err })
              await refetch().catch((refreshError) => {
                logger.warn('Failed to refresh topics after permanent delete failed', refreshError as Error, {
                  topicId: topic.id
                })
              })
              throw new Error(historyPermanentDeleteFailureMessage(err, t))
            }

            if (!outcome.deletedIds.includes(topic.id)) {
              await refetch().catch((refreshError) => {
                logger.warn('Failed to refresh topics after stale permanent delete', refreshError as Error, {
                  topicId: topic.id
                })
              })
              throw new Error(t('recycle_bin.delete.stale'))
            }

            if (depsRef.current.activeRecordId !== topic.id) return

            const nextTopic = survivingHistoryNeighbor(
              orderedBeforeDelete,
              depsRef.current.timeSortedTopics,
              topic.id,
              neighborBeforeDelete
            )
            onActiveTopicChange?.(nextTopic ? depsRef.current.getRendererTopic(nextTopic) : null)
          } finally {
            onLocalPermanentDeletePendingChange?.(null)
          }
        }
      })
    } finally {
      permanentDeleteLock = false
    }
  }

  const handleBulkDeleteTopics = async (ids: string[]): Promise<HistoryBulkDeleteResult> => {
    const { deleteTopics, refetch, restoreTopic, t } = depsRef.current
    try {
      const archived = await deleteTopics(ids)
      const deletedIds = [...archived.deletedIds]
      showRecycleBinBatchUndo({
        itemCount: deletedIds.length,
        onUndo: () =>
          restoreRecycleBinItems({
            ids: deletedIds,
            restore: restoreTopic,
            getActive: (id) => dataApiService.get(`/topics/${id}`),
            refresh: refetch
          })
      })
      return { succeeded: deletedIds, failed: [] }
    } catch (error) {
      logger.error('Failed to bulk delete topics from history records', { ids, error })
      await refetch().catch((refreshError) => {
        logger.warn('Failed to refresh topics after bulk delete', refreshError as Error, { ids })
      })
      if (isTrashTargetNotFoundError(error)) toast.info(t('recycle_bin.already_moved'))
      else if (isTrashTopicBusyError(error)) toast.info(t('recycle_bin.move.blocked_generation'))
      else toast.error(t('recycle_bin.move_failed'))
      return { succeeded: [], failed: ids.map((id) => ({ id, error: getErrorMessage(error) })) }
    }
  }

  const handleBulkMoveTopics = async (
    targetAssistantId: string,
    ids: string[]
  ): Promise<readonly string[] | undefined> => {
    const { batchUpdateTopics, t } = depsRef.current
    try {
      const results = await batchUpdateTopics(ids.map((id) => ({ id, dto: { assistantId: targetAssistantId } })))
      const movedIds = ids.filter((_, index) => results[index]?.status === 'fulfilled')
      const failedResults = results.filter((result) => result.status === 'rejected')

      if (failedResults.length === 0) {
        toast.success(t('history.records.bulkMoveTopics.success', { count: ids.length }))
        return movedIds
      }

      logger.error('Failed to bulk move topics from history records', { ids, targetAssistantId, failedResults })
      if (movedIds.length > 0) {
        toast.warning(
          t('history.records.bulkMoveTopics.partialSuccess', {
            failed: failedResults.length,
            moved: movedIds.length,
            total: ids.length
          })
        )
        return movedIds
      }

      const firstReason = failedResults[0]?.reason
      const message = firstReason instanceof Error ? firstReason.message : t('history.records.bulkMoveTopics.error')
      toast.error(message)
      return movedIds
    } catch (err) {
      logger.error('Failed to bulk move topics from history records', { ids, targetAssistantId, err })
      const message = err instanceof Error ? err.message : t('history.records.bulkMoveTopics.error')
      toast.error(message)
      return undefined
    }
  }

  const handleClearMessages = (topic: RendererTopic) => depsRef.current.clearTopicMessages(topic.id)

  const handleAutoRename = async (topic: RendererTopic) => {
    const { t } = depsRef.current
    const messages = await getTopicMessages(topic.id)
    if (messages.length < 2) return

    startTopicRenaming(topic.id)
    let didPersistRename = false
    try {
      const { text: summaryText, error: summaryError } = await fetchMessagesSummary({ messages })
      if (summaryText) {
        try {
          await updateTopic({ ...topic, name: summaryText, isNameManuallyEdited: false })
          didPersistRename = true
        } catch (err) {
          logger.error('Failed to save automatically renamed topic from history records', { topicId: topic.id, err })
          const message = err instanceof Error ? err.message : t('common.save_failed')
          toast.error(message)
        }
      } else if (summaryError) {
        const title = t('message.error.fetchTopicName')
        if (typeof summaryError === 'string') toast.error(`${title}: ${summaryError}`)
        else toast.errorFromException(summaryError, { title })
      }
    } finally {
      if (didPersistRename) {
        finishTopicRenaming(topic.id)
      } else {
        cancelTopicRenaming(topic.id)
      }
    }
  }

  const handleRenameTopic = async (topicId: string, name: string) => {
    const { renameTopicOptimistically, t, topics } = depsRef.current
    const topic = topics.find((candidate) => candidate.id === topicId)
    const trimmedName = name.trim()
    if (!topic || !trimmedName || trimmedName === topic.name) return

    try {
      await renameTopicOptimistically(topic, trimmedName, async () => {
        await updateTopic({ id: topic.id, name: trimmedName, isNameManuallyEdited: true })
        return true
      })
      toast.success(t('common.saved'))
    } catch (err) {
      logger.error('Failed to rename topic from history records', { topicId, err })
      const message = err instanceof Error ? err.message : t('common.save_failed')
      toast.error(message)
    }
  }

  const onActiveRecordChange = (topic: HistoryTopicItem | null) => {
    const { getRendererTopic, onActiveTopicChange } = depsRef.current
    onActiveTopicChange?.(topic ? getRendererTopic(topic) : null)
  }

  return {
    handleTopicSelect,
    handlePinTopic,
    handleDeleteTopicFromMenu,
    handlePermanentDeleteTopic,
    handleBulkDeleteTopics,
    handleBulkMoveTopics,
    handleClearMessages,
    handleAutoRename,
    handleRenameTopic,
    onActiveRecordChange
  }
}

interface AssistantHistoryRecordsProps {
  activeRecordId?: string | null
  onClose: () => void
  onRecordSelect?: (topic: RendererTopic) => void
  onActiveRecordChange?: (topic: RendererTopic | null) => void
  /** Active while this list is permanently deleting `id`; `null` when that attempt settles. */
  onLocalPermanentDeletePendingChange?: (id: string | null) => void
  toolbarLeading?: ReactNode
}

const AssistantHistoryRecords = ({
  activeRecordId,
  onClose,
  onRecordSelect,
  onActiveRecordChange: onActiveTopicChange,
  onLocalPermanentDeletePendingChange,
  toolbarLeading
}: AssistantHistoryRecordsProps) => {
  const { t } = useTranslation()
  const { shortcutLabel: permanentDeleteShortcut } = useResolvedCommand('resource.delete_permanently')
  const clearTopicMessages = useClearTopicMessages()
  const groupNow = useCurrentDayStart()
  const conversationNav = useConversationNavigation('assistants')

  const { topics: rawTopics, rendererTopics, isLoadingAll: isTopicsLoading, refetch } = useAssistantTopicsSource()
  const { assistants } = useAssistants()
  const [assistantIconType] = usePreference('assistant.icon_type')
  const [defaultModelId] = usePreference('chat.default_model_id')
  const { notesPath } = useNotesSettings()
  const {
    updateTopic: patchTopic,
    deleteTopic: deleteTopicById,
    deleteTopics,
    restoreTopic,
    batchUpdateTopics
  } = useTopicMutations()
  const exportMenuOptions = useConversationExportMenuOptions()
  const { pinnedIds: topicPinnedIds, togglePin: toggleTopicPin } = usePins('topic')
  const { items: optimisticTopics, rename: renameTopicOptimistically } = useOptimisticResourceName(rawTopics)

  const topicPinnedIdSet = useMemo(() => new Set(topicPinnedIds), [topicPinnedIds])
  const isTopicPinned = useCallback((topicId: string) => topicPinnedIdSet.has(topicId), [topicPinnedIdSet])
  const topics = useMemo<HistoryTopicItem[]>(
    () =>
      optimisticTopics.map((topic) => ({ ...topic, assistantId: topic.assistantId, pinned: isTopicPinned(topic.id) })),
    [isTopicPinned, optimisticTopics]
  )
  const assistantById = useMemo(() => new Map(assistants.map((assistant) => [assistant.id, assistant])), [assistants])
  const assistantRankById = useMemo(
    () => new Map(assistants.map((assistant, index) => [assistant.id, index])),
    [assistants]
  )
  const unlinkedAssistantLabel = t('history.records.filter.unlinkedAssistant')

  const timeSortedTopics = useMemo(
    () => sortTopicsForDisplayGroups(topics, { mode: 'time', now: groupNow }),
    [groupNow, topics]
  )
  const assistantSortedTopics = useMemo(
    () => sortTopicsForDisplayGroups(topics, { assistantRankById, mode: 'assistant', now: groupNow }),
    [assistantRankById, groupNow, topics]
  )

  const optimisticTopicById = useMemo(
    () => new Map(optimisticTopics.map((topic) => [topic.id, topic])),
    [optimisticTopics]
  )
  // The shared mapped list carries `pinned: false`; copy only rows with an optimistic name or pin override.
  const rendererTopicById = useMemo(
    () =>
      new Map(
        rendererTopics.map((topic) => {
          const optimisticName = optimisticTopicById.get(topic.id)?.name
          const pinned = isTopicPinned(topic.id)
          return [
            topic.id,
            optimisticName !== topic.name || pinned ? { ...topic, name: optimisticName ?? topic.name, pinned } : topic
          ]
        })
      ),
    [isTopicPinned, optimisticTopicById, rendererTopics]
  )
  const getRendererTopic = useCallback(
    (topic: ApiTopic): RendererTopic =>
      rendererTopicById.get(topic.id) ?? { ...mapApiTopicToRendererTopic(topic), pinned: isTopicPinned(topic.id) },
    [isTopicPinned, rendererTopicById]
  )

  const assistantSources = useMemo(
    () => buildAssistantSources(topics, assistantById, assistantRankById, unlinkedAssistantLabel, t),
    [assistantById, assistantRankById, t, topics, unlinkedAssistantLabel]
  )
  const additionalAssistantSourceItems = useMemo(
    () =>
      assistantSources
        .filter((source) => source.id !== ALL_SOURCE_ID && !assistantById.has(source.id))
        .map((source) => ({
          id: source.id,
          name: source.label,
          editDisabled: true,
          pinDisabled: true
        })),
    [assistantById, assistantSources]
  )
  const bulkMoveTargets = useMemo<HistoryBulkMoveTarget[]>(
    () =>
      assistants.map((assistant) => ({
        id: assistant.id,
        label: assistant.name || t('common.unnamed'),
        icon: assistant.emoji ? (
          <AssistantAvatarImage
            src={assistant.avatarSrc}
            alt=""
            size={16}
            animated={false}
            fallback={assistant.emoji}
          />
        ) : (
          <Bot size={14} />
        )
      })),
    [assistants, t]
  )

  const [depsRef] = useState<{ current: AssistantHistoryActionsDeps }>(() => ({
    current: {
      activeRecordId,
      batchUpdateTopics,
      clearTopicMessages,
      conversationNav,
      deleteTopicById,
      deleteTopics,
      getRendererTopic,
      onActiveTopicChange,
      onClose,
      onLocalPermanentDeletePendingChange,
      onRecordSelect,
      patchTopic,
      refetch,
      renameTopicOptimistically,
      restoreTopic,
      t,
      timeSortedTopics,
      toggleTopicPin,
      topics
    }
  }))
  useLayoutEffect(() => {
    depsRef.current = {
      activeRecordId,
      batchUpdateTopics,
      clearTopicMessages,
      conversationNav,
      deleteTopicById,
      deleteTopics,
      getRendererTopic,
      onActiveTopicChange,
      onClose,
      onLocalPermanentDeletePendingChange,
      onRecordSelect,
      patchTopic,
      refetch,
      renameTopicOptimistically,
      restoreTopic,
      t,
      timeSortedTopics,
      toggleTopicPin,
      topics
    }
  }, [
    activeRecordId,
    batchUpdateTopics,
    clearTopicMessages,
    conversationNav,
    deleteTopicById,
    deleteTopics,
    depsRef,
    getRendererTopic,
    onActiveTopicChange,
    onClose,
    onLocalPermanentDeletePendingChange,
    onRecordSelect,
    patchTopic,
    refetch,
    renameTopicOptimistically,
    restoreTopic,
    t,
    timeSortedTopics,
    toggleTopicPin,
    topics
  ])
  const [actions] = useState(() => createAssistantHistoryActions(depsRef))

  const getTopicActionContext = useCallback(
    (apiTopic: ApiTopic) => {
      const topic = getRendererTopic(apiTopic)

      return {
        state: {
          exportMenuOptions,
          isArchiveBlocked: isHistoryTopicPermanentDeleteBusy(topic.id),
          isRenaming: false,
          canDeletePermanently: true,
          permanentDeleteShortcut,
          notesPath,
          t,
          topic,
          topicsLength: topics.length,
          assistantMoveTargets: []
        },
        dispatch: async (command: string) => {
          switch (command) {
            case 'topic.auto-rename':
              await actions.handleAutoRename(topic)
              return
            case 'topic.clear-messages':
              await actions.handleClearMessages(topic)
              return
            case 'topic.delete':
              await actions.handleDeleteTopicFromMenu(topic)
              return
            case 'topic.delete-permanently':
              await actions.handlePermanentDeleteTopic(topic)
              return
            case 'topic.pin':
              await actions.handlePinTopic(topic)
              return
          }
        }
      }
    },
    [actions, exportMenuOptions, getRendererTopic, notesPath, permanentDeleteShortcut, t, topics.length]
  )
  const topicMenuPreset = useTopicMenuPreset<ApiTopic>({ getActionContext: getTopicActionContext })

  const getSourceId = useCallback((topic: HistoryTopicItem) => getTopicSourceId(topic, assistantById), [assistantById])
  const matchesSearch = useCallback(
    (topic: HistoryTopicItem, keywords: string) =>
      matchesSearchText(topic.name || t('chat.default.topic.name'), keywords),
    [t]
  )
  const rowDescriptor = useMemo(
    () => ({
      getName: (topic: HistoryTopicItem) => topic.name || t('chat.default.topic.name'),
      getUpdatedAt: (topic: HistoryTopicItem) => topic.lastActivityAt,
      getSourceLabel: (topic: HistoryTopicItem) =>
        (topic.assistantId ? assistantById.get(topic.assistantId)?.name : undefined) ?? unlinkedAssistantLabel,
      renderAvatar: (topic: HistoryTopicItem) => {
        const assistant = topic.assistantId ? assistantById.get(topic.assistantId) : undefined
        return (
          renderAssistantEntityIcon(
            assistantIconType,
            {
              emoji: assistant?.emoji ?? DEFAULT_ASSISTANT_EMOJI,
              modelId: assistant?.modelId ?? defaultModelId,
              modelName: assistant?.modelName
            },
            defaultModelId
          ) ?? <Bot size={14} />
        )
      },
      rowHeight: 32,
      getSelectLabel: (topic: HistoryTopicItem) =>
        `${t('common.select')} ${topic.name || t('chat.default.topic.name')}`,
      renderRowState: (topic: HistoryTopicItem, render: (state: HistoryRowState) => ReactElement) => (
        <AssistantHistoryRowState topicId={topic.id}>{render}</AssistantHistoryRowState>
      ),
      getRowActions: (
        topic: HistoryTopicItem,
        openRename: (id: string, name: string) => void,
        { isRenaming }: { isRenaming: boolean }
      ) => {
        const contextOverride = { isRenaming, onStartRename: () => openRename(topic.id, topic.name ?? '') }
        const actionsList = topicMenuPreset.getActions(topic, contextOverride)
        return {
          target: { topicId: topic.id, assistantId: topic.assistantId ?? undefined },
          actions: actionsList,
          onAction: (action: ResolvedAction) => topicMenuPreset.onAction(topic, action, contextOverride)
        }
      },
      onOpen: actions.handleTopicSelect,
      onTogglePin: actions.handlePinTopic
    }),
    [actions, assistantById, assistantIconType, defaultModelId, t, topicMenuPreset, unlinkedAssistantLabel]
  )

  const descriptor: HistoryRecordDescriptor<HistoryTopicItem> = {
    mode: 'assistant',
    getId: getHistoryTopicId,
    isPinned: isTopicPinned,
    getSourceId,
    matchesSearch,
    onBulkDelete: actions.handleBulkDeleteTopics,
    onActiveRecordChange: actions.onActiveRecordChange,
    ...rowDescriptor,
    sources: assistantSources,
    renderSourceFilter: (selectedId, onSelect) => {
      const source = selectedId ? assistantSources.find((candidate) => candidate.id === selectedId) : undefined
      const assistant = selectedId ? assistantById.get(selectedId) : undefined
      return (
        <HistorySourceFilterField
          label={
            selectedId
              ? source?.label || assistant?.name || t('common.unnamed')
              : t('history.records.filter.selectAssistant')
          }
          hasValue={!!selectedId}
          clearLabel={t('common.clear')}
          onClear={() => onSelect(null)}
          icon={
            selectedId ? (
              source?.icon ? (
                source.icon
              ) : assistant?.emoji ? (
                <AssistantAvatarImage
                  src={assistant.avatarSrc}
                  alt=""
                  size={16}
                  animated={false}
                  fallback={assistant.emoji}
                />
              ) : (
                <Bot size={14} />
              )
            ) : undefined
          }
          selector={(trigger) => (
            <AssistantSelector
              multi={false}
              value={selectedId}
              onChange={onSelect}
              trigger={trigger}
              additionalItems={additionalAssistantSourceItems}
            />
          )}
        />
      )
    },
    bulkMoveTargets,
    onBulkMove: actions.handleBulkMoveTopics,
    onRename: actions.handleRenameTopic,
    strings: {
      sourceLabel: t('common.assistant'),
      searchPlaceholder: t('history.records.searchTopic'),
      titleColumnLabel: t('history.records.table.conversation'),
      emptyTitle: t('history.records.empty.title'),
      emptyDescription: t('history.records.empty.description'),
      loadingTitle: t('history.records.loading.title'),
      loadingDescription: t('history.records.loading.description'),
      pinLabel: t('chat.topics.pin'),
      unpinLabel: t('chat.topics.unpin'),
      deleteLabel: t('common.archive'),
      renameDialogTitle: t('chat.topics.edit.title')
    }
  }

  const controller = useHistoryRecordsController({
    descriptor,
    timeSorted: timeSortedTopics,
    sourceSorted: assistantSortedTopics,
    activeRecordId
  })

  return (
    <HistoryRecordsContent
      descriptor={descriptor}
      controller={controller}
      isLoading={isTopicsLoading}
      toolbarLeading={toolbarLeading}
    />
  )
}

export default AssistantHistoryRecords
