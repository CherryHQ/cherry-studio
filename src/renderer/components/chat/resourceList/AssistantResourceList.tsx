import type { TFunction } from 'i18next'
import { Archive, BrushCleaning, Edit3, PinIcon, PinOffIcon, Plus, Smile, Tags, Trash2 } from 'lucide-react'
import { type Dispatch, type SetStateAction, useCallback, useLayoutEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { usePersistCache } from '@data/hooks/useCache'
import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import type { ResolvedAction } from '@renderer/components/chat/actions/menuPresentation'
import {
  deleteConversationOwnerPopup,
  permanentDeletePopup
} from '@renderer/components/chat/DeleteConversationOwnerConfirmDialog'
import NewConversationIcon from '@renderer/components/icons/NewConversationIcon'
import SidebarShortcutIcon from '@renderer/components/icons/SidebarShortcutIcon'
import {
  ResourceEditDialogHost,
  type ResourceEditDialogTarget
} from '@renderer/components/resourceCatalog/dialogs/edit'
import { dataApiService } from '@renderer/data/DataApiService'
import { useMutation } from '@renderer/data/hooks/useDataApi'
import { useResolvedCommand } from '@renderer/hooks/command'
import type { AssistantTopicsSource } from '@renderer/hooks/resourceViewSources'
import { useCloseConversationTabs } from '@renderer/hooks/tab'
import { useAssistantMutations, useAssistantsApi } from '@renderer/hooks/useAssistant'
import { useGroupReorder, useGroups } from '@renderer/hooks/useGroups'
import { usePins } from '@renderer/hooks/usePins'
import { useSidebarAvailable } from '@renderer/hooks/useSidebarAvailable'
import { useSidebarShortcuts } from '@renderer/hooks/useSidebarShortcuts'
import { mapApiTopicToRendererTopic, useTopicMutations } from '@renderer/hooks/useTopic'
import {
  restoreRecycleBinItems,
  restoreRecycleBinUndoGroup,
  showRecycleBinBatchUndo,
  showRecycleBinUndo
} from '@renderer/services/recycleBinFeedback'
import { toast } from '@renderer/services/toast'
import type { Topic } from '@renderer/types/topic'
import { formatErrorMessageWithPrefix } from '@renderer/utils/error'
import {
  createSidebarShortcutTarget,
  getSidebarShortcutResourceIds,
  SIDEBAR_SHORTCUT_PROVIDER_IDS
} from '@renderer/utils/sidebar'
import type { AssistantIconType } from '@shared/data/preference/preferenceTypes'
import { isTrashTargetNotFoundError, isTrashTopicBusyError } from '@shared/ipc/errors/trash'

import {
  buildResolvedIconTypeMenuAction,
  buildResolvedResourceEntityMenuAction,
  renderAssistantEntityIcon,
  ResourceList,
  TopicListOptionsMenu
} from './base'
import { ResourceEntityRail, type ResourceEntityRailItem } from './ResourceEntityRail'
import { type ResourceEntityRailReorderAnchor, useResourceEntityRail } from './useResourceEntityRail'

const logger = loggerService.withContext('AssistantResourceList')

const ASSISTANT_ENTITY_EDIT_ACTION_ID = 'assistant-entity.edit'
const ASSISTANT_ENTITY_TOGGLE_PIN_ACTION_ID = 'assistant-entity.toggle-pin'
const ASSISTANT_ENTITY_CLEAR_TOPICS_ACTION_ID = 'assistant-entity.clear-topics'
const ASSISTANT_ENTITY_TOGGLE_GROUPING_ACTION_ID = 'assistant-entity.toggle-grouping'
const ASSISTANT_ENTITY_ICON_TYPE_ACTION_ID = 'assistant-entity.icon-type'
const ASSISTANT_ENTITY_ARCHIVE_ACTION_ID = 'assistant-entity.archive'
const ASSISTANT_ENTITY_PERMANENT_DELETE_ACTION_ID = 'assistant-entity.delete-permanently'
const ASSISTANT_ENTITY_TOGGLE_SIDEBAR_ACTION_ID = 'assistant-entity.toggle-sidebar'
const UNLINKED_ASSISTANT_ENTITY_ID = 'assistant-entity:unlinked'

type AssistantResourceListProps = {
  activeAssistantId?: string | null
  activeTopicId?: string | null
  dataEnabled?: boolean
  historyRecordsActive?: boolean
  manageAssistantsActive?: boolean
  assistantTopicsSource: AssistantTopicsSource
  onAddAssistant?: () => void | Promise<void>
  onOpenHistoryRecords?: () => void
  onManageAssistants?: () => void | Promise<void>
  onSelectTopic: (topic: Topic) => void | boolean
  onClearActiveTopic: () => void
  onSelectedAssistantClick?: () => void | Promise<void>
  onCreateTopic: (assistantId: string | null) => Promise<Topic | null>
  /**
   * Called after the currently-active assistant is deleted so the classic-layout page
   * can settle (select the latest remaining topic / fall back). This is the old
   * layout's reset and is distinct from `onCreateTopic`.
   */
  onActiveAssistantDeleted?: (assistantId: string) => void | Promise<void>
}

function resolveAssistantEntityId(
  assistantId: string | null | undefined,
  hasAssistantsLoaded: boolean,
  assistantIdSet: ReadonlySet<string>
) {
  return assistantId && (!hasAssistantsLoaded || assistantIdSet.has(assistantId))
    ? assistantId
    : UNLINKED_ASSISTANT_ENTITY_ID
}

interface AssistantResourceListDeps {
  activeAssistantId?: string | null
  activeTopicId?: string | null
  assistants: ReturnType<typeof useAssistantsApi>['assistants']
  clearingTopicsAssistantId: string | null
  closeConversationTabs: ReturnType<typeof useCloseConversationTabs>
  deleteAssistant: ReturnType<typeof useAssistantMutations>['deleteAssistant']
  deleteTopicsByAssistantId: ReturnType<typeof useTopicMutations>['deleteTopicsByAssistantId']
  deletingAssistantId: string | null
  isAssistantPinActionDisabled: boolean
  isGroupGrouping: boolean
  loadLatestTopic: AssistantTopicsSource['loadLatestTopic']
  onActiveAssistantDeleted?: (assistantId: string) => void | Promise<void>
  onClearActiveTopic: () => void
  onCreateTopic: (assistantId: string | null) => Promise<Topic | null>
  onSelectTopic: (topic: Topic) => void | boolean
  refreshAssistants: () => Promise<unknown>
  refreshTopics: ReturnType<typeof useTopicMutations>['refreshTopics']
  removeSidebarShortcut: ReturnType<typeof useSidebarShortcuts>['remove']
  reorderAssistantGroup: ReturnType<typeof useGroupReorder>['reorderGroup']
  reorderAssistantOrder: (payload: {
    params: { id: string }
    body: ResourceEntityRailReorderAnchor
  }) => Promise<unknown>
  restoreAssistant: ReturnType<typeof useAssistantMutations>['restoreAssistant']
  restoreTopic: ReturnType<typeof useTopicMutations>['restoreTopic']
  setAssistantIconType: (value: AssistantIconType) => void | Promise<void>
  setAssistantSortType: (value: 'list' | 'tags') => void | Promise<void>
  setClearingTopicsAssistantId: Dispatch<SetStateAction<string | null>>
  setDeletingAssistantId: Dispatch<SetStateAction<string | null>>
  setEditDialogTarget: Dispatch<SetStateAction<ResourceEditDialogTarget | null>>
  setSidebarShortcutPinned: ReturnType<typeof useSidebarShortcuts>['setPinned']
  sidebarAssistantFavoriteIdSet: ReadonlySet<string>
  t: TFunction
  toggleAssistantPin: (assistantId: string) => Promise<unknown>
  topics: Topic[]
}

function createAssistantResourceListActions(depsRef: { current: AssistantResourceListDeps }) {
  let deleteAssistantPromptLock = false

  const createTopicForAssistant = (assistantId: string) => {
    if (assistantId === UNLINKED_ASSISTANT_ENTITY_ID) return Promise.resolve(null)
    return depsRef.current.onCreateTopic(assistantId)
  }

  const handleActivationError = (error: unknown) => {
    logger.error('Failed to activate assistant resource from classic-layout rail', { error })
    toast.error(formatErrorMessageWithPrefix(error, depsRef.current.t('common.error')))
  }

  const handleCreateTopic = async (assistantId: string) => {
    try {
      const topic = await createTopicForAssistant(assistantId)
      if (topic) depsRef.current.onSelectTopic(topic)
    } catch (error) {
      handleActivationError(error)
    }
  }

  const loadLatestTopicForAssistant = async (assistantId: string) => {
    const topic = await depsRef.current.loadLatestTopic(
      assistantId === UNLINKED_ASSISTANT_ENTITY_ID ? null : assistantId
    )
    return topic ? mapApiTopicToRendererTopic(topic) : null
  }

  const reorderAssistant = async (assistantId: string, anchor: ResourceEntityRailReorderAnchor) => {
    if (assistantId === UNLINKED_ASSISTANT_ENTITY_ID) return
    await depsRef.current.reorderAssistantOrder({ params: { id: assistantId }, body: anchor })
  }

  const handleReorderError = (error: unknown) => {
    logger.error('Failed to reorder assistant classic-layout rail', { error })
    toast.error(formatErrorMessageWithPrefix(error, depsRef.current.t('assistants.reorder.error.failed')))
  }

  const handleGroupReorder = async (groupId: string, anchor: ResourceEntityRailReorderAnchor) => {
    const { reorderAssistantGroup, t } = depsRef.current
    try {
      await reorderAssistantGroup(groupId, anchor)
    } catch (error) {
      logger.error('Failed to reorder assistant groups in classic-layout rail', { groupId, error })
      toast.error(formatErrorMessageWithPrefix(error, t('assistants.reorder.error.failed')))
    }
  }

  const openAssistantEditor = (assistantId: string) => {
    depsRef.current.setEditDialogTarget({ kind: 'assistant', id: assistantId })
  }

  const handleToggleAssistantPin = async (assistantId: string) => {
    const { isAssistantPinActionDisabled, refreshAssistants, t, toggleAssistantPin } = depsRef.current
    if (isAssistantPinActionDisabled) return

    try {
      await toggleAssistantPin(assistantId)
      await refreshAssistants()
    } catch (err) {
      logger.error('Failed to toggle assistant pin from classic-layout rail', { assistantId, err })
      toast.error(t('common.error'))
    }
  }

  const handleClearAssistantTopics = async (assistantId: string) => {
    const {
      activeAssistantId,
      clearingTopicsAssistantId,
      deleteTopicsByAssistantId,
      deletingAssistantId,
      loadLatestTopic,
      onClearActiveTopic,
      onSelectTopic,
      refreshTopics,
      restoreTopic,
      setClearingTopicsAssistantId,
      t,
      topics
    } = depsRef.current
    if (clearingTopicsAssistantId || deletingAssistantId) return

    const targetTopics = topics.filter((topic) => topic.assistantId === assistantId)
    if (targetTopics.length === 0) return

    setClearingTopicsAssistantId(assistantId)
    try {
      const result = await deleteTopicsByAssistantId(assistantId)
      if (result.deletedIds.length === 0) {
        await refreshTopics().catch((err) => {
          logger.warn('Failed to refresh Topics after stale clear from classic-layout rail', { assistantId, err })
        })
        toast.info(t('recycle_bin.already_moved'))
        return
      }

      const deletedIds = [...result.deletedIds]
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

      try {
        await refreshTopics()
      } catch (err) {
        logger.warn('Failed to refresh Topics after clear from classic-layout rail', { assistantId, err })
      }
      if (activeAssistantId === assistantId) {
        try {
          const nextTopic = await loadLatestTopic()
          if (nextTopic) onSelectTopic(mapApiTopicToRendererTopic(nextTopic))
          else onClearActiveTopic()
        } catch (err) {
          logger.warn('Failed to reconcile active Topic after clear from classic-layout rail', { assistantId, err })
        }
      }
    } catch (err) {
      logger.error('Failed to clear assistant topics from classic-layout rail', { assistantId, err })
      if (isTrashTopicBusyError(err)) toast.info(t('recycle_bin.move.blocked_generation'))
      else if (isTrashTargetNotFoundError(err)) toast.info(t('recycle_bin.already_moved'))
      else toast.error(t('chat.topics.manage.delete.error'))
    } finally {
      setClearingTopicsAssistantId(null)
    }
  }

  const refreshAfterRestore = async () => {
    const { refreshAssistants, refreshTopics } = depsRef.current
    const outcomes = await Promise.allSettled([refreshAssistants(), refreshTopics()])
    for (const outcome of outcomes) {
      if (outcome.status === 'rejected') {
        logger.warn('Failed to refresh Assistant resources after restore from classic-layout rail', {
          err: outcome.reason
        })
      }
    }
  }

  const handleDeleteAssistant = async (assistantId: string, mode: 'archive' | 'permanent' = 'archive') => {
    const {
      assistants,
      closeConversationTabs,
      deleteAssistant,
      deletingAssistantId,
      onActiveAssistantDeleted,
      refreshAssistants,
      refreshTopics,
      restoreAssistant,
      restoreTopic,
      setDeletingAssistantId,
      t
    } = depsRef.current
    if (deleteAssistantPromptLock || deletingAssistantId) return
    const permanent = mode === 'permanent'
    if (
      permanent &&
      (assistantId === UNLINKED_ASSISTANT_ENTITY_ID || !assistants.some((assistant) => assistant.id === assistantId))
    ) {
      return
    }

    const assistantName = assistants.find((assistant) => assistant.id === assistantId)?.name ?? t('common.unnamed')
    const performDelete = async (deleteTopics: boolean) => {
      if (permanent) {
        const liveAssistant = depsRef.current.assistants.find((assistant) => assistant.id === assistantId)
        if (!liveAssistant || assistantId === UNLINKED_ASSISTANT_ENTITY_ID) {
          await Promise.allSettled([refreshAssistants(), refreshTopics()])
          toast.info(t('recycle_bin.delete.stale'))
          return
        }
      }

      const activeTopicIdWhenMutationStarted = depsRef.current.activeTopicId
      setDeletingAssistantId(assistantId)
      let deleted = false
      try {
        let result
        try {
          result = await deleteAssistant(assistantId, permanent ? { deleteTopics, permanent: true } : { deleteTopics })
        } catch (err) {
          if (permanent) {
            await Promise.allSettled([refreshAssistants(), refreshTopics()])
            if (isTrashTargetNotFoundError(err)) {
              toast.info(t('recycle_bin.delete.stale'))
              return
            }
            if (isTrashTopicBusyError(err)) throw new Error(t('recycle_bin.delete.busy'))
            throw err
          }
          if (!isTrashTargetNotFoundError(err)) throw err
          await Promise.allSettled([refreshAssistants(), refreshTopics()])
          toast.info(t('recycle_bin.already_moved'))
          return
        }
        if (!result.deleted) {
          await Promise.allSettled([refreshAssistants(), refreshTopics()])
          toast.info(permanent ? t('recycle_bin.delete.stale') : t('recycle_bin.already_moved'))
          return
        }
        deleted = true
        const deletedTopicIds = result.deletedTopicIds ?? []
        const activeTopicIdNow = depsRef.current.activeTopicId
        const currentTopicWasDeleted = !!activeTopicIdNow && deletedTopicIds.includes(activeTopicIdNow)
        // Empty selection only reconciles when the topic active at mutation start was deleted.
        const closedTargetRace =
          !activeTopicIdNow &&
          !!activeTopicIdWhenMutationStarted &&
          deletedTopicIds.includes(activeTopicIdWhenMutationStarted)
        if (deletedTopicIds.length > 0) closeConversationTabs('assistants', deletedTopicIds)
        if (currentTopicWasDeleted || closedTargetRace) {
          try {
            await onActiveAssistantDeleted?.(assistantId)
          } catch (err) {
            logger.warn('Failed to reconcile active Assistant after deletion from classic-layout rail', {
              assistantId,
              err
            })
          }
        }

        try {
          await refreshAssistants()
        } catch (err) {
          logger.warn('Failed to refresh Assistants after deletion from classic-layout rail', { assistantId, err })
        }
        try {
          await refreshTopics()
        } catch (err) {
          logger.warn('Failed to refresh Topics after Assistant deletion from classic-layout rail', {
            assistantId,
            err
          })
        }
        if (!permanent) {
          showRecycleBinUndo({
            itemName: assistantName,
            onUndo: () =>
              restoreRecycleBinUndoGroup({
                primary: {
                  id: assistantId,
                  restore: restoreAssistant,
                  getActive: (id) => dataApiService.get(`/assistants/${id}`)
                },
                related: {
                  ids: deletedTopicIds,
                  restore: restoreTopic,
                  getActive: (id) => dataApiService.get(`/topics/${id}`)
                },
                refresh: refreshAfterRestore
              })
          })
        }
      } catch (err) {
        if (deleted) {
          logger.warn('Assistant deletion succeeded but a follow-up failed from classic-layout rail', {
            assistantId,
            err
          })
          return
        }
        logger.error('Failed to delete assistant from classic-layout rail', { assistantId, err })
        if (!permanent && isTrashTopicBusyError(err)) {
          toast.info(t('recycle_bin.move.blocked_generation'))
          return
        }
        throw err
      } finally {
        setDeletingAssistantId(null)
      }
    }

    deleteAssistantPromptLock = true
    try {
      if (permanent) {
        await permanentDeletePopup.show({
          kind: 'owner',
          type: 'assistant',
          name: assistantName,
          action: performDelete
        })
      } else {
        await deleteConversationOwnerPopup.show({ type: 'assistant', action: performDelete })
      }
    } finally {
      deleteAssistantPromptLock = false
    }
  }

  const handleContextMenuAction = (item: ResourceEntityRailItem, action: ResolvedAction) => {
    const {
      isGroupGrouping,
      removeSidebarShortcut,
      setAssistantIconType,
      setAssistantSortType,
      setSidebarShortcutPinned,
      sidebarAssistantFavoriteIdSet
    } = depsRef.current

    if (action.id === ASSISTANT_ENTITY_EDIT_ACTION_ID) {
      openAssistantEditor(item.id)
      return
    }
    if (action.id === ASSISTANT_ENTITY_TOGGLE_PIN_ACTION_ID) {
      void handleToggleAssistantPin(item.id)
      return
    }
    if (action.id === ASSISTANT_ENTITY_TOGGLE_SIDEBAR_ACTION_ID) {
      const target = createSidebarShortcutTarget(SIDEBAR_SHORTCUT_PROVIDER_IDS.ASSISTANT, item.id)
      if (sidebarAssistantFavoriteIdSet.has(item.id)) removeSidebarShortcut(target)
      else setSidebarShortcutPinned(target, true, item.name)
      return
    }
    if (action.id === ASSISTANT_ENTITY_CLEAR_TOPICS_ACTION_ID) {
      void handleClearAssistantTopics(item.id)
      return
    }
    if (action.id === ASSISTANT_ENTITY_TOGGLE_GROUPING_ACTION_ID) {
      void setAssistantSortType(isGroupGrouping ? 'list' : 'tags')
      return
    }
    if (action.id.startsWith(`${ASSISTANT_ENTITY_ICON_TYPE_ACTION_ID}.`)) {
      void setAssistantIconType(action.id.slice(ASSISTANT_ENTITY_ICON_TYPE_ACTION_ID.length + 1) as AssistantIconType)
      return
    }
    if (action.id === ASSISTANT_ENTITY_ARCHIVE_ACTION_ID) {
      void handleDeleteAssistant(item.id)
      return
    }
    if (action.id === ASSISTANT_ENTITY_PERMANENT_DELETE_ACTION_ID) {
      void handleDeleteAssistant(item.id, 'permanent')
    }
  }

  const isPermanentDeleteEligible = (item: ResourceEntityRailItem) =>
    !deleteAssistantPromptLock &&
    item.id !== UNLINKED_ASSISTANT_ENTITY_ID &&
    depsRef.current.assistants.some((assistant) => assistant.id === item.id)

  return {
    createTopicForAssistant,
    handleActivationError,
    handleCreateTopic,
    loadLatestTopicForAssistant,
    reorderAssistant,
    handleReorderError,
    handleGroupReorder,
    handleDeleteAssistant,
    handleContextMenuAction,
    isPermanentDeleteEligible
  }
}

export function AssistantResourceList({
  activeAssistantId,
  activeTopicId,
  dataEnabled = true,
  historyRecordsActive = false,
  manageAssistantsActive = false,
  assistantTopicsSource,
  onAddAssistant,
  onOpenHistoryRecords,
  onManageAssistants,
  onSelectTopic,
  onClearActiveTopic,
  onSelectedAssistantClick,
  onCreateTopic,
  onActiveAssistantDeleted
}: AssistantResourceListProps) {
  const sidebarAvailable = useSidebarAvailable()
  const { t } = useTranslation()
  const permanentDeleteShortcut = useResolvedCommand('resource.delete_permanently').shortcutLabel
  const [assistantSortType, setAssistantSortType] = usePreference('assistant.tab.sort_type')
  const [assistantIconType, setAssistantIconType] = usePreference('assistant.icon_type')
  const [defaultModelId] = usePreference('chat.default_model_id')
  const [topicDisplayMode, setTopicDisplayMode] = usePreference('topic.tab.display_mode')
  const [collapsedGroupIds, setCollapsedGroupIds] = usePersistCache('ui.assistant.entity_rail.expansion')
  // Keep the persisted legacy token (`tags`) for preference compatibility; runtime grouping uses Group rows.
  const isGroupGrouping = assistantSortType === 'tags'
  const {
    assistants,
    hasLoaded: hasAssistantsLoaded,
    isLoading: isAssistantsLoading,
    error: assistantsError,
    refetch: refreshAssistants
  } = useAssistantsApi()
  const {
    groups: assistantGroups,
    isLoading: isAssistantGroupsLoading,
    error: assistantGroupsError
  } = useGroups('assistant', { enabled: dataEnabled && isGroupGrouping })
  const { reorderGroup: reorderAssistantGroup } = useGroupReorder()
  const {
    topics: apiTopics,
    rendererTopics,
    isLoadingAll: isTopicsLoadingAll,
    isFullyLoaded: isTopicsFullyLoaded,
    isRefreshing: isTopicsRefreshing,
    error: topicsError,
    loadLatestTopic
  } = assistantTopicsSource
  const { isLoading: isTopicPinsLoading, pinnedIds: topicPinnedIds } = usePins('topic', { enabled: dataEnabled })
  const {
    isLoading: isAssistantPinsLoading,
    isMutating: isAssistantPinsMutating,
    isRefreshing: isAssistantPinsRefreshing,
    pinnedIds: assistantPinnedIds,
    togglePin: toggleAssistantPin
  } = usePins('assistant', { enabled: dataEnabled })
  const closeConversationTabs = useCloseConversationTabs()
  const { deleteAssistant, restoreAssistant } = useAssistantMutations()
  const { deleteTopicsByAssistantId, refreshTopics, restoreTopic } = useTopicMutations()
  const topicPinnedIdSet = useMemo(() => new Set(topicPinnedIds), [topicPinnedIds])
  const [deletingAssistantId, setDeletingAssistantId] = useState<string | null>(null)
  const [clearingTopicsAssistantId, setClearingTopicsAssistantId] = useState<string | null>(null)
  const [editDialogTarget, setEditDialogTarget] = useState<ResourceEditDialogTarget | null>(null)
  const assistantPinnedIdSet = useMemo(() => new Set(assistantPinnedIds), [assistantPinnedIds])
  const assistantIdSet = useMemo(() => new Set(assistants.map((assistant) => assistant.id)), [assistants])
  const {
    shortcuts: sidebarShortcuts,
    setPinned: setSidebarShortcutPinned,
    remove: removeSidebarShortcut
  } = useSidebarShortcuts()
  const sidebarAssistantFavoriteIdSet = useMemo(
    () => getSidebarShortcutResourceIds(sidebarShortcuts, SIDEBAR_SHORTCUT_PROVIDER_IDS.ASSISTANT),
    [sidebarShortcuts]
  )
  const assistantGroupById = useMemo(
    () => new Map(assistantGroups.map((group) => [group.id, group] as const)),
    [assistantGroups]
  )
  const isAssistantPinActionDisabled = isAssistantPinsLoading || isAssistantPinsRefreshing || isAssistantPinsMutating
  // The shared mapped list carries `pinned: false`, so only pinned rows need a copy.
  const topics = useMemo(
    () => rendererTopics.map((topic) => (topicPinnedIdSet.has(topic.id) ? { ...topic, pinned: true } : topic)),
    [rendererTopics, topicPinnedIdSet]
  )
  const { trigger: reorderAssistantOrder } = useMutation('PATCH', '/assistants/:id/order', { refresh: ['/assistants'] })

  const [depsRef] = useState<{ current: AssistantResourceListDeps }>(() => ({
    current: {
      activeAssistantId,
      activeTopicId,
      assistants,
      clearingTopicsAssistantId,
      closeConversationTabs,
      deleteAssistant,
      deleteTopicsByAssistantId,
      deletingAssistantId,
      isAssistantPinActionDisabled,
      isGroupGrouping,
      loadLatestTopic,
      onActiveAssistantDeleted,
      onClearActiveTopic,
      onCreateTopic,
      onSelectTopic,
      refreshAssistants,
      refreshTopics,
      removeSidebarShortcut,
      reorderAssistantGroup,
      reorderAssistantOrder,
      restoreAssistant,
      restoreTopic,
      setAssistantIconType,
      setAssistantSortType,
      setClearingTopicsAssistantId,
      setDeletingAssistantId,
      setEditDialogTarget,
      setSidebarShortcutPinned,
      sidebarAssistantFavoriteIdSet,
      t,
      toggleAssistantPin,
      topics
    }
  }))
  useLayoutEffect(() => {
    depsRef.current = {
      activeAssistantId,
      activeTopicId,
      assistants,
      clearingTopicsAssistantId,
      closeConversationTabs,
      deleteAssistant,
      deleteTopicsByAssistantId,
      deletingAssistantId,
      isAssistantPinActionDisabled,
      isGroupGrouping,
      loadLatestTopic,
      onActiveAssistantDeleted,
      onClearActiveTopic,
      onCreateTopic,
      onSelectTopic,
      refreshAssistants,
      refreshTopics,
      removeSidebarShortcut,
      reorderAssistantGroup,
      reorderAssistantOrder,
      restoreAssistant,
      restoreTopic,
      setAssistantIconType,
      setAssistantSortType,
      setClearingTopicsAssistantId,
      setDeletingAssistantId,
      setEditDialogTarget,
      setSidebarShortcutPinned,
      sidebarAssistantFavoriteIdSet,
      t,
      toggleAssistantPin,
      topics
    }
  }, [
    activeAssistantId,
    activeTopicId,
    assistants,
    clearingTopicsAssistantId,
    closeConversationTabs,
    deleteAssistant,
    deleteTopicsByAssistantId,
    deletingAssistantId,
    depsRef,
    isAssistantPinActionDisabled,
    isGroupGrouping,
    loadLatestTopic,
    onActiveAssistantDeleted,
    onClearActiveTopic,
    onCreateTopic,
    onSelectTopic,
    refreshAssistants,
    refreshTopics,
    removeSidebarShortcut,
    reorderAssistantGroup,
    reorderAssistantOrder,
    restoreAssistant,
    restoreTopic,
    setAssistantIconType,
    setAssistantSortType,
    setSidebarShortcutPinned,
    sidebarAssistantFavoriteIdSet,
    t,
    toggleAssistantPin,
    topics
  ])
  const [actions] = useState(() => createAssistantResourceListActions(depsRef))

  const hasUnlinkedAssistantTopics = useMemo(
    () =>
      apiTopics.some(
        (topic) =>
          resolveAssistantEntityId(topic.assistantId, hasAssistantsLoaded, assistantIdSet) ===
          UNLINKED_ASSISTANT_ENTITY_ID
      ),
    [apiTopics, assistantIdSet, hasAssistantsLoaded]
  )
  const entities = useMemo<ResourceEntityRailItem[]>(() => {
    const unlinkedAssistantEntity: ResourceEntityRailItem[] = hasUnlinkedAssistantTopics
      ? [
          {
            id: UNLINKED_ASSISTANT_ENTITY_ID,
            name: t('chat.topics.group.unknown_assistant'),
            tooltip: t('chat.topics.group.unknown_assistant_tip'),
            reorderable: false
            // No "new topic" action: this is only a display bucket for topics whose
            // assistant is absent or no longer available.
          }
        ]
      : []

    return [
      ...assistants.map((assistant) => {
        const group = assistant.groupId ? assistantGroupById.get(assistant.groupId) : undefined
        const icon = renderAssistantEntityIcon(
          assistantIconType,
          {
            emoji: assistant.emoji,
            avatarSrc: assistant.avatarSrc,
            modelId: assistant.modelId,
            modelName: assistant.modelName
          },
          defaultModelId
        )

        return {
          id: assistant.id,
          name: assistant.name,
          orderKey: assistant.orderKey,
          pinned: assistantPinnedIdSet.has(assistant.id),
          groupId: group?.id,
          groupName: group?.name,
          groupOrderKey: group?.orderKey,
          icon,
          trailingAction: (
            <ResourceList.GroupHeaderActionButton
              type="button"
              aria-label={t('chat.conversation.new')}
              onClick={() => {
                void actions.handleCreateTopic(assistant.id)
              }}>
              <NewConversationIcon className="block" />
            </ResourceList.GroupHeaderActionButton>
          )
        }
      }),
      ...unlinkedAssistantEntity
    ]
  }, [
    actions,
    assistantGroupById,
    assistantIconType,
    assistants,
    assistantPinnedIdSet,
    defaultModelId,
    hasUnlinkedAssistantTopics,
    t
  ])

  const entityIdsWithTopics = useMemo(
    () =>
      new Set(topics.map((topic) => resolveAssistantEntityId(topic.assistantId, hasAssistantsLoaded, assistantIdSet))),
    [assistantIdSet, hasAssistantsLoaded, topics]
  )
  const visibleEntities = useMemo(
    () => entities.filter((entity) => entityIdsWithTopics.has(entity.id)),
    [entities, entityIdsWithTopics]
  )
  const activeAssistantEntityId = resolveAssistantEntityId(activeAssistantId, hasAssistantsLoaded, assistantIdSet)

  const { items, listStatus, selectedId, handleSelect, handleReorder } = useResourceEntityRail({
    entities: visibleEntities,
    activeEntityId: activeAssistantEntityId,
    isLoading:
      isAssistantsLoading ||
      (isGroupGrouping && isAssistantGroupsLoading) ||
      isTopicsLoadingAll ||
      !isTopicsFullyLoaded ||
      isTopicPinsLoading,
    isError: !!(assistantsError || (isGroupGrouping && assistantGroupsError) || topicsError),
    onPickResource: onSelectTopic,
    loadResourceForEntity: actions.loadLatestTopicForAssistant,
    onCreateResource: actions.createTopicForAssistant,
    onActivationError: actions.handleActivationError,
    reorder: actions.reorderAssistant,
    refetchEntities: refreshAssistants,
    onReorderError: actions.handleReorderError
  })

  const getContextMenuActions = useCallback(
    (item: ResourceEntityRailItem): ResolvedAction[] => {
      if (item.id === UNLINKED_ASSISTANT_ENTITY_ID) return []

      const pinned = assistantPinnedIdSet.has(item.id)
      const sidebarPinned = sidebarAssistantFavoriteIdSet.has(item.id)

      return [
        buildResolvedResourceEntityMenuAction({
          id: ASSISTANT_ENTITY_EDIT_ACTION_ID,
          label: t('assistants.edit.title'),
          icon: <Edit3 size={14} />,
          order: 10
        }),
        buildResolvedResourceEntityMenuAction({
          id: ASSISTANT_ENTITY_TOGGLE_PIN_ACTION_ID,
          label: pinned ? t('assistants.unpin.title') : t('assistants.pin.title'),
          icon: pinned ? <PinOffIcon size={14} /> : <PinIcon size={14} />,
          order: 20,
          availability: { visible: true, enabled: !isAssistantPinActionDisabled }
        }),
        buildResolvedResourceEntityMenuAction({
          id: ASSISTANT_ENTITY_TOGGLE_SIDEBAR_ACTION_ID,
          availability: { visible: sidebarAvailable, enabled: sidebarAvailable },
          label: sidebarPinned ? t('launchpad.unpin_from_sidebar') : t('launchpad.pin_to_sidebar'),
          icon: <SidebarShortcutIcon size={14} pinned={sidebarPinned} />,
          order: 22
        }),
        buildResolvedResourceEntityMenuAction({
          id: ASSISTANT_ENTITY_CLEAR_TOPICS_ACTION_ID,
          label: t('assistants.clear.menu_title'),
          icon: <BrushCleaning size={14} />,
          order: 25,
          availability: { visible: true, enabled: !clearingTopicsAssistantId && !deletingAssistantId }
        }),
        buildResolvedIconTypeMenuAction(
          ASSISTANT_ENTITY_ICON_TYPE_ACTION_ID,
          t('assistants.icon.type'),
          <Smile size={14} />,
          30,
          assistantIconType,
          t
        ),
        buildResolvedResourceEntityMenuAction({
          id: ASSISTANT_ENTITY_TOGGLE_GROUPING_ACTION_ID,
          label: isGroupGrouping ? t('assistants.groups.ungroup') : t('assistants.groups.group_by'),
          icon: <Tags size={14} />,
          order: 35
        }),
        buildResolvedResourceEntityMenuAction({
          id: ASSISTANT_ENTITY_ARCHIVE_ACTION_ID,
          label: t('common.archive'),
          icon: <Archive size={14} />,
          group: 'danger',
          order: 30,
          availability: { visible: true, enabled: deletingAssistantId === null }
        }),
        buildResolvedResourceEntityMenuAction({
          id: ASSISTANT_ENTITY_PERMANENT_DELETE_ACTION_ID,
          label: t('common.delete_permanently'),
          icon: <Trash2 size={14} />,
          danger: true,
          group: 'danger',
          order: 32,
          ...(permanentDeleteShortcut ? { shortcut: permanentDeleteShortcut } : {}),
          availability: { visible: true, enabled: deletingAssistantId === null }
        })
      ]
    },
    [
      assistantIconType,
      assistantPinnedIdSet,
      clearingTopicsAssistantId,
      deletingAssistantId,
      isAssistantPinActionDisabled,
      isGroupGrouping,
      sidebarAvailable,
      permanentDeleteShortcut,
      sidebarAssistantFavoriteIdSet,
      t
    ]
  )

  return (
    <>
      <ResourceEntityRail
        active={dataEnabled}
        variant="assistant"
        items={items}
        selectedId={selectedId}
        selectedClickId={manageAssistantsActive ? null : activeAssistantEntityId}
        selectionSuppressed={manageAssistantsActive || historyRecordsActive}
        status={listStatus}
        ariaLabel={t('assistants.abbr')}
        defaultGroupLabel={t('assistants.abbr')}
        groupByGroup={isGroupGrouping}
        collapsedState={collapsedGroupIds}
        addIcon={<Plus />}
        addLabel={t('chat.add.assistant.title')}
        onAdd={onAddAssistant ?? (() => actions.handleCreateTopic(UNLINKED_ASSISTANT_ENTITY_ID))}
        headerActions={
          <TopicListOptionsMenu
            historyRecordsActive={historyRecordsActive}
            manageAssistantsActive={manageAssistantsActive}
            mode={topicDisplayMode}
            onChange={(nextMode) => void setTopicDisplayMode(nextMode)}
            onManageAssistants={onManageAssistants}
            onOpenHistoryRecords={onOpenHistoryRecords}
          />
        }
        permanentDelete={{
          isItemEligible: actions.isPermanentDeleteEligible,
          onDelete: (item) => actions.handleDeleteAssistant(item.id, 'permanent')
        }}
        onSelect={handleSelect}
        onSelectedClick={() => void onSelectedAssistantClick?.()}
        onCollapsedStateChange={setCollapsedGroupIds}
        onReorder={isGroupGrouping ? undefined : handleReorder}
        onGroupReorder={isGroupGrouping ? actions.handleGroupReorder : undefined}
        reorderEnabled={isTopicsFullyLoaded && !isTopicsLoadingAll && !isTopicsRefreshing}
        getContextMenuActions={getContextMenuActions}
        onContextMenuAction={actions.handleContextMenuAction}
      />
      <ResourceEditDialogHost
        target={editDialogTarget}
        onOpenChange={(open) => {
          if (!open) setEditDialogTarget(null)
        }}
      />
    </>
  )
}
