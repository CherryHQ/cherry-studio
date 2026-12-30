import type { TFunction } from 'i18next'
import { Plus, Unlink } from 'lucide-react'
import {
  type Dispatch,
  lazy,
  type RefObject,
  type SetStateAction,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react'
import { useTranslation } from 'react-i18next'

import { cacheService } from '@data/CacheService'
import { dataApiService } from '@data/DataApiService'
import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import type { TopicMoveAssistantTarget } from '@renderer/components/chat/actions/topicContextMenuActions'
import {
  deleteConversationOwnerPopup,
  permanentDeletePopup
} from '@renderer/components/chat/DeleteConversationOwnerConfirmDialog'
import {
  renderAssistantEntityIcon,
  resolveDefaultCollapsedGroupIds,
  ResourceList,
  type ResourceListGroupHeaderKind,
  type ResourceListGroupSeed,
  type ResourceListItemReorderPayload,
  type ResourceListPresentation,
  type ResourceListReorderPayload,
  type ResourceListRevealRequest,
  type ResourceListSection,
  TopicListOptionsMenu,
  useResourceListPinnedState
} from '@renderer/components/chat/resourceList/base'
import {
  buildCustomGroupMenuItems,
  CustomGroupHeaderMoreMenu,
  type CustomGroupMenuTarget
} from '@renderer/components/chat/resourceList/CustomGroupHeaderMenu'
import { ResourceRefreshErrorBanner } from '@renderer/components/chat/resourceList/ResourceRefreshErrorBanner'
import { SessionHoverPreviewGroup } from '@renderer/components/chat/resourceList/SessionHoverPreview'
import { TopicResourceList } from '@renderer/components/chat/resourceList/TopicResourceList'
import { CreateGroupDialog } from '@renderer/components/CreateGroupDialog'
import EditNameDialog from '@renderer/components/EditNameDialog'
import NewConversationIcon from '@renderer/components/icons/NewConversationIcon'
import ConfirmActionPopup from '@renderer/components/popups/ConfirmActionPopup'
import type { ResourceEditDialogTarget } from '@renderer/components/resourceCatalog/dialogs/edit'
import { useClearTopicMessages } from '@renderer/hooks/chat/useClearTopicMessages'
import { useConversationExportMenuOptions } from '@renderer/hooks/chat/useConversationExportMenuOptions'
import { useResolvedCommand } from '@renderer/hooks/command'
import type { AssistantTopicsSource } from '@renderer/hooks/resourceViewSources'
import { useCloseConversationTabs, useOptionalTabsContext } from '@renderer/hooks/tab'
import { useAssistantMutations, useAssistantsApi } from '@renderer/hooks/useAssistant'
import { useConversationNavigation } from '@renderer/hooks/useConversationNavigation'
import { useCurrentDayStart } from '@renderer/hooks/useCurrentDayStart'
import { useGroupMutations, useGroupReorder, useGroups } from '@renderer/hooks/useGroups'
import { useImageCaptureTargets } from '@renderer/hooks/useImageCaptureTargets'
import { useNotesSettings } from '@renderer/hooks/useNotesSettings'
import { useOptimisticResourceName } from '@renderer/hooks/useOptimisticResourceName'
import { usePins } from '@renderer/hooks/usePins'
import { useSidebarAvailable } from '@renderer/hooks/useSidebarAvailable'
import { useSidebarShortcuts } from '@renderer/hooks/useSidebarShortcuts'
import {
  cancelTopicRenaming,
  finishTopicRenaming,
  getTopicMessages,
  startTopicRenaming,
  useTopicMutations
} from '@renderer/hooks/useTopic'
import { useTopicStreamStatus } from '@renderer/hooks/useTopicStreamStatus'
import { useWindowFrame } from '@renderer/hooks/useWindowFrame'
import { useWindowScopedPersistCache } from '@renderer/hooks/useWindowScopedPersistCache'
import { showImageActionFeedback } from '@renderer/services/imageActionFeedback'
import {
  restoreRecycleBinItem,
  restoreRecycleBinItems,
  restoreRecycleBinUndoGroup,
  showRecycleBinBatchUndo,
  showRecycleBinUndo
} from '@renderer/services/recycleBinFeedback'
import { toast } from '@renderer/services/toast'
import type { Topic } from '@renderer/types/topic'
import { fetchMessagesSummary } from '@renderer/utils/aiGeneration'
import { getConversationListSortLocale } from '@renderer/utils/chat/conversationListSort'
import {
  buildResourceListGroupDropAnchor,
  moveResourceListStringGroupAfterDrop,
  withSoleGroupLabelHidden
} from '@renderer/utils/chat/resourceListBase'
import {
  applyOptimisticTopicDisplayMove,
  buildAssistantGroupDropAnchor,
  buildTopicDropAnchor,
  createTopicDisplayGroupResolver,
  getAssistantIdFromTopicGroupId,
  getCustomGroupIdFromTopicGroupId,
  getTopicAssistantDisplayGroupId,
  getTopicAssistantGroupId,
  getTopicCustomGroupId,
  isTopicCustomGroupId,
  moveAssistantGroupAfterDrop,
  normalizeTopicDropPayload,
  sortTopicsForDisplayGroups,
  TOPIC_ASSISTANT_SECTION_ID,
  TOPIC_CUSTOM_SECTION_ID,
  TOPIC_PINNED_GROUP_ID,
  TOPIC_PINNED_SECTION_ID,
  TOPIC_UNLINKED_ASSISTANT_GROUP_ID,
  type TopicDisplayMode
} from '@renderer/utils/chat/topicsHelpers'
import { formatErrorMessageWithPrefix } from '@renderer/utils/error'
import { applyOptimisticOrder, findLatestActive, pickNeighbourAfterRemoval } from '@renderer/utils/resourceEntity'
import {
  createSidebarShortcutTarget,
  getSidebarShortcutResourceIds,
  SIDEBAR_SHORTCUT_PROVIDER_IDS
} from '@renderer/utils/sidebar'
import { classifyTurn } from '@shared/ai/transport'
import type { TopicTabPosition } from '@shared/data/preference/preferenceTypes'
import { GROUP_NAME_MAX_LENGTH } from '@shared/data/types/group'
import { isTrashTargetNotFoundError, isTrashTopicBusyError } from '@shared/ipc/errors/trash'

import {
  rejectPendingTopicImageActions,
  requestTopicImageAction,
  type TopicImageActionType
} from '../../../messages/topicImageActionBus'
import TopicImageCaptureHost from '../../../messages/TopicImageCaptureHost'
import type { AddNewTopicPayload } from '../../../types'
import { type AssistantGroupActionContext, assistantGroupMenu } from './assistantGroupActions'
import { AssistantGroupMoreMenu } from './AssistantGroupMoreMenu'
import { TopicListBody } from './TopicListBody'
import { EMPTY_TOPIC_LIST_ITEM_RECONCILIATION, reconcileTopicListItems } from './topicListItemSharing'

const logger = loggerService.withContext('Topics')

function isTopicPermanentDeleteBusy(topicId: string): boolean {
  const entry = cacheService.getShared(`topic.stream.statuses.${topicId}` as const)
  const flags = classifyTurn(entry?.status)
  return flags.isStreamLive || flags.isAwaitingApproval || (entry?.awaitingApprovalAnchors.length ?? 0) > 0
}

function permanentDeleteFailureMessage(err: unknown, translate: (key: string) => string): string {
  if (isTrashTargetNotFoundError(err)) return translate('recycle_bin.delete.stale')
  if (isTrashTopicBusyError(err)) return translate('recycle_bin.delete.busy')
  if (err instanceof Error && err.message) return err.message
  return translate('chat.topics.manage.delete.error')
}
const ResourceEditDialogHost = lazy(() =>
  import('@renderer/components/resourceCatalog/dialogs/edit').then((module) => ({
    default: module.ResourceEditDialogHost
  }))
)
// Let the context menu close before mounting the heavier offscreen message list.
const IMAGE_CAPTURE_START_DELAY_MS = 160

const EMPTY_COLLAPSED_TOPIC_STATE: readonly string[] = []
const DEFAULT_TOPIC_GROUP_VISIBLE_COUNT = 5
const LEFT_PANEL_TIME_TOPIC_GROUP_VISIBLE_COUNT = 50
const TOPIC_ASSISTANT_GROUP_SECTION_PREFIX = 'topic:section:assistant-group:'
const TOPIC_ASSISTANT_UNGROUPED_SECTION_ID = `${TOPIC_ASSISTANT_GROUP_SECTION_PREFIX}ungrouped`
const EMPTY_TOPIC_CUSTOM_GROUP_TARGETS: readonly { id: string; name: string }[] = []

interface Props {
  className?: string
  activeTopic?: Topic
  assistantTopicsSource: AssistantTopicsSource
  assistantIdFilter?: string | null
  dataEnabled?: boolean
  historyRecordsActive?: boolean
  manageAssistantsActive?: boolean
  onActiveAssistantDeleted?: (assistantId: string) => void | Promise<void>
  onAddAssistant?: () => void | Promise<void>
  clearActiveTopic: () => void
  onNewTopic?: (payload?: AddNewTopicPayload) => void | Promise<void>
  onOpenHistoryRecords?: () => void
  onLocalPermanentDeletePendingChange?: (id: string | null) => void
  onManageAssistants?: () => void | Promise<void>
  onSetPanePosition?: (position: TopicTabPosition) => void | Promise<void>
  panePosition?: TopicTabPosition
  presentation?: ResourceListPresentation
  revealRequest?: ResourceListRevealRequest
  setActiveTopic: (topic: Topic) => void
}

function matchesAssistantFilter(topic: Topic, assistantIdFilter: string | null | undefined) {
  if (assistantIdFilter === undefined) return false
  if (assistantIdFilter === null) return !topic.assistantId
  return topic.assistantId === assistantIdFilter
}

function resolveAssistantIdForTopicGroup(
  groupId: string,
  assistantById: ReadonlyMap<string, unknown>
): string | null | undefined {
  const assistantId = getAssistantIdFromTopicGroupId(groupId)
  if (!assistantId || !assistantById.has(assistantId)) {
    return undefined
  }

  return assistantId
}

function getAssistantGroupIdFromTopicSectionId(sectionId: string) {
  if (!sectionId.startsWith(TOPIC_ASSISTANT_GROUP_SECTION_PREFIX)) return null

  const groupId = sectionId.slice(TOPIC_ASSISTANT_GROUP_SECTION_PREFIX.length)
  return groupId && groupId !== 'ungrouped' ? groupId : null
}

// See Sessions: assistants are entities; pinned, custom, time and unlinked groups only gather
// rows, so they use the recessed bucket voice while staying on the shared row rhythm.
function getTopicGroupHeaderKind(group: { id: string }): ResourceListGroupHeaderKind {
  return group.id === TOPIC_UNLINKED_ASSISTANT_GROUP_ID ||
    group.id === TOPIC_PINNED_GROUP_ID ||
    isTopicCustomGroupId(group.id) ||
    group.id.startsWith('topic:time:')
    ? 'bucket'
    : 'entity'
}

interface TopicsActionsDeps {
  activeTopic?: Topic
  assistantById: ReadonlyMap<string, ReturnType<typeof useAssistantsApi>['assistants'][number]>
  assistantGroupById: ReadonlyMap<string, ReturnType<typeof useGroups>['groups'][number]>
  assistants: ReturnType<typeof useAssistantsApi>['assistants']
  clearActiveTopic: () => void
  clearTopicMessages: ReturnType<typeof useClearTopicMessages>
  closeConversationTabs: ReturnType<typeof useCloseConversationTabs>
  conversationNav: ReturnType<typeof useConversationNavigation>
  createTopicGroup: ReturnType<typeof useGroupMutations>['createGroup']
  deleteAssistant: ReturnType<typeof useAssistantMutations>['deleteAssistant']
  deleteTopicById: ReturnType<typeof useTopicMutations>['deleteTopic']
  deleteTopicGroup: ReturnType<typeof useGroupMutations>['deleteGroup']
  deleteTopicsByAssistantId: ReturnType<typeof useTopicMutations>['deleteTopicsByAssistantId']
  deletingAssistantId: string | null
  editDialogTriggerRef: RefObject<HTMLButtonElement | null>
  error: unknown
  filteredTopics: Topic[]
  historyRecordsActive?: boolean
  isAssistantDisplayMode: boolean
  isAssistantPinActionDisabled: boolean
  isGroupGrouping: boolean
  isRightPanel: boolean
  listRef: RefObject<HTMLDivElement | null>
  moveTopic: ReturnType<typeof useTopicMutations>['moveTopic']
  onActiveAssistantDeleted?: (assistantId: string) => void | Promise<void>
  onLocalPermanentDeletePendingChange?: (id: string | null) => void
  orderedAssistants: ReturnType<typeof useAssistantsApi>['assistants']
  orderedTopicGroups: ReturnType<typeof useGroups>['groups']
  patchTopic: ReturnType<typeof useTopicMutations>['updateTopic']
  pendingGroupTopicId: string | null
  queueImageCaptureTarget: ReturnType<typeof useImageCaptureTargets<Topic>>['queueTarget']
  refetchTopicGroups: () => Promise<unknown>
  refetchTopics: () => Promise<unknown>
  refreshAssistants: () => Promise<unknown>
  refreshError: unknown
  refreshTopics: ReturnType<typeof useTopicMutations>['refreshTopics']
  renameTopicOptimistically: ReturnType<typeof useOptimisticResourceName<Topic>>['rename']
  renamingTopicGroup: CustomGroupMenuTarget | null
  reorderGroupOrder: ReturnType<typeof useGroupReorder>['reorderGroup']
  reorderTopicPin: ReturnType<typeof usePins>['reorderPin']
  restoreAssistant: ReturnType<typeof useAssistantMutations>['restoreAssistant']
  restoreTopic: ReturnType<typeof useTopicMutations>['restoreTopic']
  setActiveTopic: (topic: Topic) => void
  setCreateGroupDialogOpen: Dispatch<SetStateAction<boolean>>
  setDeletingAssistantGroupId: Dispatch<SetStateAction<string | null>>
  setDeletingAssistantId: Dispatch<SetStateAction<string | null>>
  setEditDialogTarget: Dispatch<SetStateAction<ResourceEditDialogTarget | null>>
  setOptimisticAssistantOrderIds: Dispatch<SetStateAction<readonly string[] | null>>
  setOptimisticMove: Dispatch<
    SetStateAction<{
      payload: ResourceListItemReorderPayload
      targetAssistantId: string | null
      targetGroupId?: string | null
    } | null>
  >
  setOptimisticTopicGroupOrderIds: Dispatch<SetStateAction<readonly string[] | null>>
  setPendingGroupTopicId: Dispatch<SetStateAction<string | null>>
  setSidebarShortcutPinned: ReturnType<typeof useSidebarShortcuts>['setPinned']
  setTopicDisplayMode: (mode: TopicDisplayMode) => void | Promise<void>
  setTopicExpansionAssistant: (ids: string[]) => void
  setTopicExpansionTime: (ids: string[]) => void
  sidebarAssistantFavoriteIdSet: ReadonlySet<string>
  sidebarTopicFavoriteIdSet: ReadonlySet<string>
  t: TFunction
  toggleAssistantPin: (assistantId: string) => Promise<unknown>
  toggleTopicPinned: (topicId: string) => Promise<unknown>
  topicExpansionAssistant: readonly string[] | null | undefined
  topicGroupBy: ReturnType<typeof createTopicDisplayGroupResolver<Topic>>
  topicGroupById: ReadonlyMap<string, ReturnType<typeof useGroups>['groups'][number]>
  topicGroupsError: unknown
  topicPinIdByEntityId: ReadonlyMap<string, string>
  topicSortBy: string
  topics: readonly Topic[]
  updateTopicGroup: ReturnType<typeof useGroupMutations>['updateGroup']
}

function createTopicsActions(depsRef: { current: TopicsActionsDeps }) {
  let deletingAssistantGroupId: string | null = null
  let permanentDeleteLock = false
  let assistantPermanentDeleteLock = false

  const handleToggleAssistantSidebar = (assistantId: string) => {
    const { assistants, setSidebarShortcutPinned, sidebarAssistantFavoriteIdSet } = depsRef.current
    const target = createSidebarShortcutTarget(SIDEBAR_SHORTCUT_PROVIDER_IDS.ASSISTANT, assistantId)
    setSidebarShortcutPinned(
      target,
      !sidebarAssistantFavoriteIdSet.has(assistantId),
      assistants.find((assistant) => assistant.id === assistantId)?.name
    )
  }

  const handleToggleTopicSidebar = (topic: Topic) => {
    const { setSidebarShortcutPinned, sidebarTopicFavoriteIdSet, t } = depsRef.current
    const target = createSidebarShortcutTarget(SIDEBAR_SHORTCUT_PROVIDER_IDS.TOPIC, topic.id)
    setSidebarShortcutPinned(
      target,
      !sidebarTopicFavoriteIdSet.has(topic.id),
      topic.name.trim() || t('chat.conversation.new')
    )
  }

  const handleTopicImageAction = (type: TopicImageActionType, topic: Topic) => {
    const { queueImageCaptureTarget, t } = depsRef.current
    const request = requestTopicImageAction(type, topic, { emit: false })
    showImageActionFeedback(type, request, 'topic-image-export', t)
    queueImageCaptureTarget(request, topic)
  }

  const updateTopic = (topic: Topic) =>
    depsRef.current.patchTopic(topic.id, {
      name: topic.name,
      isNameManuallyEdited: topic.isNameManuallyEdited
    })

  const handleRenameTopic = (topicId: string, name: string) => {
    const { renameTopicOptimistically, t, topics } = depsRef.current
    const topic = topics.find((candidate) => candidate.id === topicId)
    const trimmedName = name.trim()
    if (!topic || !trimmedName || trimmedName === topic.name) {
      return
    }

    void renameTopicOptimistically(topic, trimmedName, async () => {
      await updateTopic({ ...topic, name: trimmedName, isNameManuallyEdited: true })
      return true
    }).then(
      () => toast.success(t('common.saved')),
      (err) => {
        logger.error('Failed to rename topic', { err, topicId })
        toast.error(formatErrorMessageWithPrefix(err, t('common.error')))
      }
    )
  }

  const handlePinTopic = async (topic: Topic) => {
    const { listRef, toggleTopicPinned } = depsRef.current
    const nextPinned = !topic.pinned
    if (nextPinned) {
      setTimeout(() => listRef.current?.scrollTo?.({ top: 0, behavior: 'smooth' }), 50)
    }

    try {
      await toggleTopicPinned(topic.id)
    } catch (err) {
      logger.error('Failed to toggle topic pin', { topicId: topic.id, err })
    }
  }

  const handleMoveTopicToAssistant = async (topic: Topic, assistantId: string) => {
    if (topic.assistantId === assistantId) return
    const { patchTopic, setActiveTopic, t } = depsRef.current

    try {
      await patchTopic(topic.id, { assistantId })
      const currentActiveTopic = depsRef.current.activeTopic
      if (currentActiveTopic?.id === topic.id) {
        setActiveTopic({ ...currentActiveTopic, assistantId })
      }
      toast.success(t('chat.topics.manage.move.success', { count: 1 }))
    } catch (err) {
      logger.error('Failed to move topic to assistant', { assistantId, err, topicId: topic.id })
      toast.error(formatErrorMessageWithPrefix(err, t('common.error')))
    }
  }

  const handleOpenCreateGroupDialog = (topic?: Topic) => {
    const { setCreateGroupDialogOpen, setPendingGroupTopicId } = depsRef.current
    setPendingGroupTopicId(topic?.id ?? null)
    setCreateGroupDialogOpen(true)
  }

  const handleCreateTopicGroup = async (name: string) => {
    const { createTopicGroup, patchTopic, pendingGroupTopicId, setActiveTopic, setPendingGroupTopicId, t } =
      depsRef.current
    const created = await createTopicGroup(name)
    const targetTopicId = pendingGroupTopicId
    setPendingGroupTopicId(null)
    if (targetTopicId) {
      try {
        await patchTopic(targetTopicId, { groupId: created.id })
        const currentActiveTopic = depsRef.current.activeTopic
        if (currentActiveTopic?.id === targetTopicId) {
          setActiveTopic({ ...currentActiveTopic, groupId: created.id })
        }
      } catch (err) {
        logger.error('Failed to assign topic to newly created group', { err, groupId: created.id, targetTopicId })
        toast.warning(t('chat.list.custom_groups.error.assign_failed_after_create', { name: created.name }))
        return created
      }
    }
    toast.success(t('common.saved'))
    return created
  }

  const handleRenameTopicGroup = async (name: string) => {
    const { renamingTopicGroup, t, updateTopicGroup } = depsRef.current
    const target = renamingTopicGroup
    const trimmedName = name.trim()
    if (!target || !trimmedName || trimmedName === target.name) return

    try {
      await updateTopicGroup(target.id, { name: trimmedName })
      toast.success(t('common.saved'))
      return true
    } catch (err) {
      logger.error('Failed to rename topic custom group', { err, groupId: target.id })
      toast.error(t('chat.list.custom_groups.error.rename_failed'))
      return false
    }
  }

  const handleDeleteTopicGroup = async (group: CustomGroupMenuTarget) => {
    const { deleteTopicGroup, setActiveTopic, t } = depsRef.current
    await ConfirmActionPopup.show({
      title: t('chat.list.custom_groups.delete_confirm_title'),
      content: t('chat.list.custom_groups.delete_confirm_description', { name: group.name }),
      okText: t('common.delete'),
      cancelText: t('common.cancel'),
      danger: true,
      action: async () => {
        try {
          await deleteTopicGroup(group.id)
          const currentActiveTopic = depsRef.current.activeTopic
          if (currentActiveTopic?.groupId === group.id) {
            setActiveTopic({ ...currentActiveTopic, groupId: undefined })
          }
          toast.success(t('common.delete_success'))
        } catch (err) {
          logger.error('Failed to delete topic custom group', { err, groupId: group.id })
          toast.error(formatErrorMessageWithPrefix(err, t('chat.list.custom_groups.error.delete_failed')))
        }
      }
    })
  }

  const handleMoveTopicToCustomGroup = async (topic: Topic, groupId: string | null) => {
    if ((topic.groupId ?? null) === groupId) return
    const { patchTopic, setActiveTopic, t } = depsRef.current

    try {
      await patchTopic(topic.id, { groupId })
      const currentActiveTopic = depsRef.current.activeTopic
      if (currentActiveTopic?.id === topic.id) {
        setActiveTopic({ ...currentActiveTopic, groupId: groupId ?? undefined })
      }
      toast.success(t('common.saved'))
    } catch (err) {
      logger.error('Failed to move topic to custom group', { err, groupId, topicId: topic.id })
      toast.error(formatErrorMessageWithPrefix(err, t('common.error')))
    }
  }

  const handleDeleteTopicFromMenu = async (topic: Topic) => {
    const { clearActiveTopic, deleteTopicById, refreshTopics, restoreTopic, setActiveTopic, t } = depsRef.current
    const activeTopicIdAtStart = depsRef.current.activeTopic?.id ?? ''
    const wasActiveAtStart = topic.id === activeTopicIdAtStart
    const assistantTopicsBeforeDelete = depsRef.current.topics.filter(
      (candidate) => candidate.assistantId === topic.assistantId
    )
    const replacement =
      pickNeighbourAfterRemoval(assistantTopicsBeforeDelete, topic.id) ??
      findLatestActive(depsRef.current.topics.filter((candidate) => candidate.id !== topic.id))

    try {
      await deleteTopicById(topic.id)
    } catch (err) {
      logger.error('Failed to delete topic', { topicId: topic.id, err })
      if (isTrashTargetNotFoundError(err)) toast.info(t('recycle_bin.already_moved'))
      else if (isTrashTopicBusyError(err)) toast.info(t('recycle_bin.move.blocked_generation'))
      else toast.error(err instanceof Error ? err.message : t('chat.topics.manage.delete.error'))
      return
    }

    // A mid-delete switch to another topic must win. An empty ('') mirror only reselects
    // when the deleted topic was active at delete start (#19583 race collapse); deleting
    // with no selection at all stays a no-op.
    const currentActiveTopicId = depsRef.current.activeTopic?.id ?? ''
    const shouldReplaceSelection = (!currentActiveTopicId && wasActiveAtStart) || currentActiveTopicId === topic.id
    if (shouldReplaceSelection) {
      if (replacement) setActiveTopic(replacement)
      else clearActiveTopic()
    }

    showRecycleBinUndo({
      itemName: topic.name.trim() || t('chat.conversation.new'),
      title: t('common.archived', { name: topic.name.trim() || t('chat.conversation.new') }),
      onUndo: () =>
        restoreRecycleBinItem({
          id: topic.id,
          restore: restoreTopic,
          getActive: (id) => dataApiService.get(`/topics/${id}`),
          refresh: refreshTopics
        })
    })
  }

  const handlePermanentDeleteTopic = async (topic: Topic) => {
    if (permanentDeleteLock) return
    permanentDeleteLock = true
    const { clearActiveTopic, deleteTopicById, onLocalPermanentDeletePendingChange, setActiveTopic, t } =
      depsRef.current
    try {
      await permanentDeletePopup.show({
        kind: 'conversation',
        target: 'topic',
        name: topic.name.trim() || t('chat.conversation.new'),
        action: async () => {
          const liveTopic = depsRef.current.topics.find((candidate) => candidate.id === topic.id)
          if (liveTopic?.pinned) {
            throw new Error(t('recycle_bin.delete.pinned'))
          }
          if (isTopicPermanentDeleteBusy(topic.id)) {
            throw new Error(t('recycle_bin.delete.busy'))
          }

          const activeTopicIdAtStart = depsRef.current.activeTopic?.id ?? ''
          const wasActiveAtStart = topic.id === activeTopicIdAtStart
          const assistantTopicsBeforeDelete = depsRef.current.topics.filter(
            (candidate) => candidate.assistantId === (liveTopic?.assistantId ?? topic.assistantId)
          )
          const replacement =
            pickNeighbourAfterRemoval(assistantTopicsBeforeDelete, topic.id) ??
            findLatestActive(depsRef.current.topics.filter((candidate) => candidate.id !== topic.id))

          onLocalPermanentDeletePendingChange?.(topic.id)
          try {
            let outcome
            try {
              outcome = await deleteTopicById(topic.id, { permanent: true, targetState: 'active' })
            } catch (err) {
              logger.error('Failed to permanently delete topic', { topicId: topic.id, err })
              throw new Error(permanentDeleteFailureMessage(err, t))
            }

            if (!outcome.deletedIds.includes(topic.id)) {
              toast.info(t('recycle_bin.delete.stale'))
              return
            }

            const currentActiveTopicId = depsRef.current.activeTopic?.id ?? ''
            const shouldReplaceSelection =
              (!currentActiveTopicId && wasActiveAtStart) || currentActiveTopicId === topic.id
            if (shouldReplaceSelection) {
              if (replacement) setActiveTopic(replacement)
              else clearActiveTopic()
            }
          } finally {
            onLocalPermanentDeletePendingChange?.(null)
          }
        }
      })
    } finally {
      permanentDeleteLock = false
    }
  }

  const handleClearMessages = (topic: Topic) => depsRef.current.clearTopicMessages(topic.id)

  const handleAutoRename = async (topic: Topic) => {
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
          logger.error('Failed to save automatically renamed topic', { topicId: topic.id, err })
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

  const handleGroupHeaderSelectTopic = (topicId: string) => {
    const { activeTopic, filteredTopics, historyRecordsActive, setActiveTopic } = depsRef.current
    const topic = filteredTopics.find((candidate) => candidate.id === topicId)
    if (topic && (historyRecordsActive || topic.id !== (activeTopic?.id ?? ''))) {
      setActiveTopic(topic)
    }
  }

  const openAssistantEditor = (assistantId: string, trigger: HTMLButtonElement | null = null) => {
    const { editDialogTriggerRef, setEditDialogTarget } = depsRef.current
    editDialogTriggerRef.current = trigger
    setEditDialogTarget({ kind: 'assistant', id: assistantId })
  }

  const openTopicInNewTab = (topic: Topic) => {
    depsRef.current.conversationNav.openConversationTab(topic.id, topic.name, { forceNew: true })
  }

  const openTopicInNewWindow = (topic: Topic) => {
    depsRef.current.conversationNav.openConversationWindow(topic.id, topic.name)
  }

  const handleToggleAssistantPin = async (assistantId: string) => {
    const { isAssistantPinActionDisabled, refreshAssistants, t, toggleAssistantPin } = depsRef.current
    if (isAssistantPinActionDisabled) return

    try {
      await toggleAssistantPin(assistantId)
      await refreshAssistants()
    } catch (err) {
      logger.error('Failed to toggle assistant pin from topic group', { assistantId, err })
      toast.error(t('common.error'))
    }
  }

  const handleDeleteAssistantTopics = async (assistantId: string) => {
    if (deletingAssistantGroupId) return
    const {
      clearActiveTopic,
      deleteTopicsByAssistantId,
      refreshTopics,
      restoreTopic,
      setActiveTopic,
      setDeletingAssistantGroupId,
      t
    } = depsRef.current

    const targetTopics = depsRef.current.topics.filter((topic) => topic.assistantId === assistantId)
    if (targetTopics.length === 0) return

    deletingAssistantGroupId = assistantId
    setDeletingAssistantGroupId(assistantId)

    try {
      const latestTargetTopicIds = new Set(
        depsRef.current.topics.filter((topic) => topic.assistantId === assistantId).map((topic) => topic.id)
      )
      if (latestTargetTopicIds.size === 0) return
      const activeTopicId = depsRef.current.activeTopic?.id ?? ''
      const deletedActiveTopicId = latestTargetTopicIds.has(activeTopicId) ? activeTopicId : null
      const replacement = deletedActiveTopicId
        ? findLatestActive(depsRef.current.topics.filter((topic) => !latestTargetTopicIds.has(topic.id)))
        : undefined

      const result = await deleteTopicsByAssistantId(assistantId)
      if (result.deletedIds.length === 0) {
        await refreshTopics().catch((err) => {
          logger.warn('Failed to refresh after stale Assistant Topic deletion', { assistantId, err })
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
        logger.warn('Failed to refresh after Assistant Topic deletion', { assistantId, err })
      }
      // Reselect while the current selection is dead — empty, or switched mid-delete to
      // another topic of the same deleted set (it strands otherwise, #19583).
      const currentActiveTopicId = depsRef.current.activeTopic?.id ?? ''
      if (deletedActiveTopicId && (!currentActiveTopicId || latestTargetTopicIds.has(currentActiveTopicId))) {
        if (replacement) setActiveTopic(replacement)
        else clearActiveTopic()
      }
    } catch (err) {
      logger.error('Failed to delete assistant topics', { assistantId, err })
      if (isTrashTopicBusyError(err)) toast.info(t('recycle_bin.move.blocked_generation'))
      else if (isTrashTargetNotFoundError(err)) toast.info(t('recycle_bin.already_moved'))
      else toast.error(t('chat.topics.manage.delete.error'))
    } finally {
      deletingAssistantGroupId = null
      setDeletingAssistantGroupId(null)
    }
  }

  const refreshAssistantResources = async () => {
    const { refreshAssistants, refreshTopics } = depsRef.current
    const outcomes = await Promise.allSettled([refreshAssistants(), refreshTopics()])
    for (const outcome of outcomes) {
      if (outcome.status === 'rejected') {
        logger.warn('Failed to refresh Assistant resources from topic group', { err: outcome.reason })
      }
    }
  }

  const handleDeleteAssistant = async (assistantId: string, mode: 'archive' | 'permanent' = 'archive') => {
    if (mode === 'permanent') {
      if (assistantPermanentDeleteLock) return
      assistantPermanentDeleteLock = true
    }

    const {
      assistantById,
      closeConversationTabs,
      deleteAssistant,
      deletingAssistantId,
      onActiveAssistantDeleted,
      restoreAssistant,
      restoreTopic,
      setDeletingAssistantId,
      t
    } = depsRef.current

    try {
      if (deletingAssistantId) return

      const assistantName = assistantById.get(assistantId)?.name ?? t('common.unnamed')
      const performDelete = async (deleteTopics: boolean) => {
        if (mode === 'permanent') {
          const liveAssistant = depsRef.current.assistantById.get(assistantId)
          const childTopics = depsRef.current.topics.filter((topic) => topic.assistantId === assistantId)
          if (!liveAssistant) {
            await refreshAssistantResources()
            throw new Error(t('recycle_bin.delete.stale'))
          }
          if (childTopics.some((topic) => isTopicPermanentDeleteBusy(topic.id))) {
            throw new Error(t('recycle_bin.delete.busy'))
          }
        }

        const activeTopicIdAtStart = depsRef.current.activeTopic?.id ?? ''
        setDeletingAssistantId(assistantId)
        try {
          let result
          try {
            result = await deleteAssistant(
              assistantId,
              mode === 'permanent' ? { deleteTopics, permanent: true } : { deleteTopics }
            )
          } catch (err) {
            if (mode === 'permanent') {
              await refreshAssistantResources()
              throw new Error(permanentDeleteFailureMessage(err, t))
            }
            if (!isTrashTargetNotFoundError(err)) throw err
            await refreshAssistantResources()
            toast.info(t('recycle_bin.already_moved'))
            return
          }
          if (!result.deleted) {
            await refreshAssistantResources()
            if (mode === 'permanent') throw new Error(t('recycle_bin.delete.stale'))
            toast.info(t('recycle_bin.already_moved'))
            return
          }

          const deletedTopicIds = result.deletedTopicIds ?? []
          if (mode === 'archive') {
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
                  refresh: refreshAssistantResources
                })
            })
          }
          const latestActiveTopicId = depsRef.current.activeTopic?.id ?? ''
          if (deletedTopicIds.length > 0) closeConversationTabs('assistants', deletedTopicIds)
          const stillOnDeletedChild =
            (latestActiveTopicId !== '' && deletedTopicIds.includes(latestActiveTopicId)) ||
            (latestActiveTopicId === '' &&
              activeTopicIdAtStart !== '' &&
              deletedTopicIds.includes(activeTopicIdAtStart))
          if (stillOnDeletedChild) {
            try {
              await onActiveAssistantDeleted?.(assistantId)
            } catch (err) {
              logger.warn('Failed to reconcile active Assistant after deletion from topic group', {
                assistantId,
                err
              })
            }
          }

          await refreshAssistantResources()
        } catch (err) {
          if (mode === 'permanent') throw err
          logger.error('Failed to delete assistant from topic group', { assistantId, err })
          if (isTrashTopicBusyError(err)) {
            toast.info(t('recycle_bin.move.blocked_generation'))
            return
          }
          throw err
        } finally {
          setDeletingAssistantId(null)
        }
      }

      if (mode === 'permanent') {
        await permanentDeletePopup.show({
          kind: 'owner',
          type: 'assistant',
          name: assistantName,
          action: (deleteChildren) => performDelete(deleteChildren)
        })
        return
      }

      await deleteConversationOwnerPopup.show({
        type: 'assistant',
        action: performDelete
      })
    } finally {
      if (mode === 'permanent') assistantPermanentDeleteLock = false
    }
  }

  const handlePermanentDeleteAssistant = (assistantId: string) => handleDeleteAssistant(assistantId, 'permanent')

  const deleteAssistantGroupPermanently = (group: { id: string }) => {
    const assistantId = getAssistantIdFromTopicGroupId(group.id)
    if (!assistantId || !depsRef.current.assistantById.has(assistantId)) return
    return handlePermanentDeleteAssistant(assistantId)
  }

  const isAssistantGroupPermanentDeleteEligible = (group: { id: string }) => {
    if (assistantPermanentDeleteLock || depsRef.current.deletingAssistantId !== null) return false
    const assistantId = getAssistantIdFromTopicGroupId(group.id)
    return Boolean(assistantId && depsRef.current.assistantById.has(assistantId))
  }

  const handleTopicCollapsedStateChange = (nextCollapsedIds: string[]) => {
    const { isAssistantDisplayMode, isRightPanel, setTopicExpansionAssistant, setTopicExpansionTime } = depsRef.current
    if (isRightPanel) return

    if (isAssistantDisplayMode) setTopicExpansionAssistant(nextCollapsedIds)
    else setTopicExpansionTime(nextCollapsedIds)
  }

  const handleRetryTopics = async () => {
    const { error, refetchTopicGroups, refetchTopics, refreshError, topicGroupsError } = depsRef.current
    const tasks: Promise<unknown>[] = []
    if (refreshError || error || !topicGroupsError) tasks.push(refetchTopics())
    if (topicGroupsError) tasks.push(refetchTopicGroups())
    await Promise.all(tasks)
  }

  const handleTopicDisplayModeChange = (nextMode: TopicDisplayMode) => {
    const {
      activeTopic,
      filteredTopics,
      setTopicDisplayMode,
      setTopicExpansionAssistant,
      topicExpansionAssistant,
      topicGroupById
    } = depsRef.current
    if (nextMode === 'assistant') {
      const activeAssistantGroupId = activeTopic ? getTopicAssistantDisplayGroupId(activeTopic) : undefined
      const preservedCustomGroupIds = (topicExpansionAssistant ?? []).filter((groupId) => {
        const customGroupId = getCustomGroupIdFromTopicGroupId(groupId)
        return customGroupId ? topicGroupById.has(customGroupId) : false
      })
      const collapsedAssistantGroupIds = Array.from(
        new Set([
          ...preservedCustomGroupIds,
          ...filteredTopics
            .filter((topic) => !topic.pinned && !(topic.groupId && topicGroupById.has(topic.groupId)))
            .map(getTopicAssistantDisplayGroupId)
            .filter((groupId) => groupId !== activeAssistantGroupId)
        ])
      )
      setTopicExpansionAssistant(collapsedAssistantGroupIds)
    }
    void setTopicDisplayMode(nextMode)
  }

  const handleTopicReorder = async (payload: ResourceListReorderPayload) => {
    const {
      assistantById,
      assistantGroupById,
      isAssistantDisplayMode,
      isGroupGrouping,
      moveTopic,
      orderedAssistants,
      orderedTopicGroups,
      refreshAssistants,
      reorderGroupOrder,
      reorderTopicPin,
      setOptimisticAssistantOrderIds,
      setOptimisticMove,
      setOptimisticTopicGroupOrderIds,
      t,
      topicGroupBy,
      topicGroupById,
      topicPinIdByEntityId,
      topicSortBy,
      topics
    } = depsRef.current

    if (payload.type === 'group') {
      const activeCustomGroupId = getCustomGroupIdFromTopicGroupId(payload.activeGroupId)
      const overCustomGroupId = getCustomGroupIdFromTopicGroupId(payload.overGroupId)
      if (activeCustomGroupId || overCustomGroupId) {
        if (
          !activeCustomGroupId ||
          !overCustomGroupId ||
          activeCustomGroupId === overCustomGroupId ||
          !topicGroupById.has(activeCustomGroupId) ||
          !topicGroupById.has(overCustomGroupId)
        ) {
          return
        }

        const currentIds = orderedTopicGroups.map((group) => group.id)
        const nextIds = moveResourceListStringGroupAfterDrop(
          currentIds,
          activeCustomGroupId,
          overCustomGroupId,
          payload
        )
        setOptimisticTopicGroupOrderIds(nextIds)

        try {
          await reorderGroupOrder(activeCustomGroupId, buildResourceListGroupDropAnchor(payload, overCustomGroupId))
        } catch (err) {
          setOptimisticTopicGroupOrderIds(null)
          logger.error('Failed to reorder topic custom group', { activeCustomGroupId, err, overCustomGroupId })
          toast.error(formatErrorMessageWithPrefix(err, t('common.error')))
        }

        return
      }

      if (!isAssistantDisplayMode) return

      const activeGroupId = getAssistantGroupIdFromTopicSectionId(payload.activeGroupId)
      const overGroupId = getAssistantGroupIdFromTopicSectionId(payload.overGroupId)

      if (activeGroupId || overGroupId) {
        if (
          !isGroupGrouping ||
          !activeGroupId ||
          !overGroupId ||
          !assistantGroupById.has(activeGroupId) ||
          !assistantGroupById.has(overGroupId)
        ) {
          return
        }

        try {
          await reorderGroupOrder(activeGroupId, buildResourceListGroupDropAnchor(payload, overGroupId))
        } catch (err) {
          logger.error('Failed to reorder assistant group section', { activeGroupId, err, overGroupId })
          toast.error(formatErrorMessageWithPrefix(err, t('assistants.reorder.error.failed')))
        }

        return
      }

      const activeAssistantId = getAssistantIdFromTopicGroupId(payload.activeGroupId)
      const overAssistantId = getAssistantIdFromTopicGroupId(payload.overGroupId)

      if (
        !activeAssistantId ||
        !overAssistantId ||
        !assistantById.has(activeAssistantId) ||
        !assistantById.has(overAssistantId)
      ) {
        return
      }

      const assistantIds = orderedAssistants.map((assistant) => assistant.id)
      const nextAssistantIds = moveAssistantGroupAfterDrop(assistantIds, activeAssistantId, overAssistantId, payload)
      const anchor = buildAssistantGroupDropAnchor(payload, overAssistantId)

      setOptimisticAssistantOrderIds(nextAssistantIds)

      try {
        await dataApiService.patch(`/assistants/${activeAssistantId}/order`, {
          body: anchor
        })
        await refreshAssistants()
      } catch (err) {
        setOptimisticAssistantOrderIds(null)
        logger.error('Failed to reorder assistant topic group', { activeAssistantId, err, overAssistantId })
        toast.error(formatErrorMessageWithPrefix(err, t('assistants.reorder.error.failed')))

        try {
          await refreshAssistants()
        } catch (refreshErr) {
          logger.error('Failed to refresh assistants after group reorder failure', {
            activeAssistantId,
            refreshErr
          })
        }
      }

      return
    }

    const sourceIsPinned = payload.sourceGroupId === TOPIC_PINNED_GROUP_ID
    const targetIsPinned = payload.targetGroupId === TOPIC_PINNED_GROUP_ID
    const topic = topics.find((candidate) => candidate.id === payload.activeId)
    if (!topic) return

    if (sourceIsPinned || targetIsPinned) {
      if (!sourceIsPinned || !targetIsPinned || !topic.pinned) return
      const overTopic =
        payload.overType === 'item' ? topics.find((candidate) => candidate.id === payload.overId) : undefined
      if (overTopic && !overTopic.pinned) return

      const activePinId = topicPinIdByEntityId.get(payload.activeId)
      if (!activePinId) return
      const overPinId = payload.overType === 'item' ? topicPinIdByEntityId.get(payload.overId) : undefined
      const pinAnchor =
        payload.overType === 'item' && overPinId
          ? payload.position === 'before'
            ? { before: overPinId }
            : { after: overPinId }
          : ({ position: 'last' } as const)

      const normalizedPayload = normalizeTopicDropPayload(payload)
      setOptimisticMove({ payload: normalizedPayload, targetAssistantId: topic.assistantId ?? null })

      try {
        await reorderTopicPin(payload.activeId, pinAnchor)
      } catch (err) {
        setOptimisticMove(null)
        logger.error('Failed to reorder pinned topic', { err, topicId: payload.activeId })
        toast.error(formatErrorMessageWithPrefix(err, t('common.error')))
      }
      return
    }

    if (topic.pinned) return
    const overTopic =
      payload.overType === 'item' ? topics.find((candidate) => candidate.id === payload.overId) : undefined
    if (overTopic?.pinned) return

    const sourceCustomGroupId = getCustomGroupIdFromTopicGroupId(payload.sourceGroupId)
    const targetCustomGroupId = getCustomGroupIdFromTopicGroupId(payload.targetGroupId)
    if (!sourceCustomGroupId && !targetCustomGroupId && topicSortBy !== 'orderKey') return
    if (targetCustomGroupId && !topicGroupById.has(targetCustomGroupId)) return
    if (!targetCustomGroupId && payload.targetGroupId === TOPIC_UNLINKED_ASSISTANT_GROUP_ID && !sourceCustomGroupId) {
      return
    }
    if (
      sourceCustomGroupId &&
      !targetCustomGroupId &&
      !isAssistantDisplayMode &&
      topicGroupBy({ ...topic, groupId: undefined })?.id !== payload.targetGroupId
    ) {
      return
    }

    const nextGroupId: string | null | undefined = targetCustomGroupId
      ? targetCustomGroupId
      : sourceCustomGroupId
        ? null
        : undefined

    let targetAssistantId: string | null | undefined
    if (targetCustomGroupId || !isAssistantDisplayMode) {
      targetAssistantId = topic.assistantId ?? null
    } else if (payload.targetGroupId === TOPIC_UNLINKED_ASSISTANT_GROUP_ID) {
      if (topic.assistantId) return
      targetAssistantId = null
    } else {
      targetAssistantId = resolveAssistantIdForTopicGroup(payload.targetGroupId, assistantById)
    }
    if (targetAssistantId === undefined) return

    const normalizedPayload = normalizeTopicDropPayload(payload)
    const anchor = buildTopicDropAnchor(normalizedPayload)
    const currentAssistantId = topic.assistantId ?? null
    const currentGroupId = topic.groupId ?? null
    const assistantChanged = targetAssistantId !== currentAssistantId
    const groupChanged = nextGroupId !== undefined && nextGroupId !== currentGroupId

    setOptimisticMove({
      payload: normalizedPayload,
      targetAssistantId,
      ...(nextGroupId !== undefined ? { targetGroupId: nextGroupId } : {})
    })

    try {
      // `moveTopic` owns the atomic write and cache orchestration so the open conversation
      // follows the new assistant/group and the optimistic overlay settles at the final position.
      await moveTopic(payload.activeId, {
        assistantId: assistantChanged ? targetAssistantId : undefined,
        ...(groupChanged ? { groupId: nextGroupId } : {}),
        anchor
      })
    } catch (err) {
      setOptimisticMove(null)
      logger.error('Failed to reorder topic', { err, topicId: payload.activeId })
    }
  }

  return {
    handleToggleAssistantSidebar,
    handleToggleTopicSidebar,
    handleTopicImageAction,
    handleRenameTopic,
    handlePinTopic,
    handleMoveTopicToAssistant,
    handleOpenCreateGroupDialog,
    handleCreateTopicGroup,
    handleRenameTopicGroup,
    handleDeleteTopicGroup,
    handleMoveTopicToCustomGroup,
    handleDeleteTopicFromMenu,
    handlePermanentDeleteTopic,
    handleClearMessages,
    handleAutoRename,
    handleGroupHeaderSelectTopic,
    openAssistantEditor,
    openTopicInNewTab,
    openTopicInNewWindow,
    handleToggleAssistantPin,
    handleDeleteAssistantTopics,
    handleDeleteAssistant,
    handlePermanentDeleteAssistant,
    deleteAssistantGroupPermanently,
    isAssistantGroupPermanentDeleteEligible,
    handleTopicCollapsedStateChange,
    handleRetryTopics,
    handleTopicDisplayModeChange,
    handleTopicReorder
  }
}

export function Topics({
  className,
  activeTopic,
  assistantTopicsSource,
  assistantIdFilter,
  dataEnabled = true,
  historyRecordsActive,
  manageAssistantsActive = false,
  onActiveAssistantDeleted,
  onAddAssistant,
  clearActiveTopic,
  onNewTopic,
  onOpenHistoryRecords,
  onLocalPermanentDeletePendingChange,
  onManageAssistants,
  onSetPanePosition,
  panePosition,
  presentation = 'left-panel',
  revealRequest,
  setActiveTopic
}: Props) {
  const { t } = useTranslation()
  const clearTopicMessages = useClearTopicMessages()
  const isRightPanel = presentation === 'right-panel'
  const tabs = useOptionalTabsContext()
  const conversationNav = useConversationNavigation('assistants')
  const isWindowFrame = useWindowFrame().mode === 'window'
  const groupNow = useCurrentDayStart()

  const { notesPath } = useNotesSettings()
  const {
    updateTopic: patchTopic,
    deleteTopic: deleteTopicById,
    deleteTopicsByAssistantId,
    moveTopic,
    refreshTopics,
    restoreTopic
  } = useTopicMutations()
  const permanentDeleteShortcut = useResolvedCommand('resource.delete_permanently').shortcutLabel
  const [topicDisplayMode, setTopicDisplayMode] = usePreference('topic.tab.display_mode')
  const [storedPanePosition, setStoredPanePosition] = usePreference('topic.tab.position')
  const [assistantIconType, setAssistantIconType] = usePreference('assistant.icon_type')
  const [assistantSortType, setAssistantSortType] = usePreference('assistant.tab.sort_type')
  const sortLocale = getConversationListSortLocale()
  const [topicSort] = usePreference('chat.topics.sort')
  const [defaultModelId] = usePreference('chat.default_model_id')
  const resolvedPanePosition = panePosition ?? storedPanePosition
  const setResolvedPanePosition =
    panePosition === undefined ? (onSetPanePosition ?? setStoredPanePosition) : onSetPanePosition
  // Keep the legacy preference token (`tags`) while grouping by canonical Group rows.
  const isGroupGrouping = assistantSortType === 'tags'
  const [topicExpansionTime, setTopicExpansionTime] = useWindowScopedPersistCache(
    'ui.topic.expansion.time',
    'ui.window.chat.topic.expansion.time'
  )
  const [topicExpansionAssistant, setTopicExpansionAssistant] = useWindowScopedPersistCache(
    'ui.topic.expansion.assistant',
    'ui.window.chat.topic.expansion.assistant'
  )
  const { queueTarget: queueImageCaptureTarget, targets: imageCaptureTargets } = useImageCaptureTargets<Topic>({
    cancelMessage: 'Topic image export was cancelled',
    delayMs: IMAGE_CAPTURE_START_DELAY_MS,
    rejectPendingActions: rejectPendingTopicImageActions
  })
  const exportMenuOptions = useConversationExportMenuOptions()
  const displayMode = isRightPanel ? 'time' : (topicDisplayMode ?? 'time')
  const defaultGroupVisibleCount = isRightPanel
    ? Number.POSITIVE_INFINITY
    : displayMode === 'time'
      ? LEFT_PANEL_TIME_TOPIC_GROUP_VISIBLE_COUNT
      : DEFAULT_TOPIC_GROUP_VISIBLE_COUNT
  const isAssistantDisplayMode = displayMode === 'assistant'
  const topicExpansion = isAssistantDisplayMode ? topicExpansionAssistant : topicExpansionTime

  const {
    isLoading: isTopicPinsLoading,
    isMutating: isPinsMutating,
    isRefreshing: isPinsRefreshing,
    pinnedIds: topicPinnedIds,
    pinIdByEntityId: topicPinIdByEntityId,
    reorderPin: reorderTopicPin,
    togglePin: toggleTopicPin
  } = usePins('topic', { enabled: dataEnabled })
  const topicPinState = useResourceListPinnedState({
    disabled: isPinsRefreshing || isPinsMutating,
    pinnedIds: topicPinnedIds,
    onTogglePin: toggleTopicPin
  })
  const { isPinned: isTopicPinned, togglePinned: toggleTopicPinned } = topicPinState
  const {
    isLoading: isAssistantPinsLoading,
    isMutating: isAssistantPinsMutating,
    isRefreshing: isAssistantPinsRefreshing,
    pinnedIds: assistantPinnedIds,
    togglePin: toggleAssistantPin
  } = usePins('assistant', { enabled: dataEnabled })
  const assistantPinnedIdSet = useMemo(() => new Set(assistantPinnedIds), [assistantPinnedIds])
  const isAssistantPinActionDisabled = isAssistantPinsLoading || isAssistantPinsRefreshing || isAssistantPinsMutating
  const {
    assistants,
    isLoading: isAssistantsLoading,
    error: assistantsError,
    refetch: refreshAssistants
  } = useAssistantsApi()
  const { shortcuts: sidebarShortcuts, setPinned: setSidebarShortcutPinned } = useSidebarShortcuts()
  const sidebarAssistantFavoriteIdSet = useMemo(
    () => getSidebarShortcutResourceIds(sidebarShortcuts, SIDEBAR_SHORTCUT_PROVIDER_IDS.ASSISTANT),
    [sidebarShortcuts]
  )
  const sidebarTopicFavoriteIdSet = useMemo(
    () => getSidebarShortcutResourceIds(sidebarShortcuts, SIDEBAR_SHORTCUT_PROVIDER_IDS.TOPIC),
    [sidebarShortcuts]
  )
  const {
    topics: apiTopics,
    orderSignature,
    isLoadingAll,
    isFullyLoaded,
    isRefreshing,
    error,
    refreshError,
    refetch: refetchTopics
  } = assistantTopicsSource
  const {
    groups: assistantGroups,
    isLoading: isAssistantGroupsLoading,
    error: assistantGroupsError
  } = useGroups('assistant', { enabled: dataEnabled && isGroupGrouping })
  const {
    groups: topicGroups,
    isLoading: isTopicGroupsLoading,
    error: topicGroupsError,
    refetch: refetchTopicGroups
  } = useGroups('topic', { enabled: dataEnabled })
  const {
    createGroup: createTopicGroup,
    updateGroup: updateTopicGroup,
    deleteGroup: deleteTopicGroup,
    isCreating: isCreatingTopicGroup
  } = useGroupMutations('topic', { refreshOnDelete: ['/topics'] })
  const { reorderGroup: reorderGroupOrder } = useGroupReorder()
  const sidebarAvailable = useSidebarAvailable()
  const closeConversationTabs = useCloseConversationTabs()
  const { deleteAssistant, restoreAssistant } = useAssistantMutations()
  const listRef = useRef<HTMLDivElement>(null)
  const [deletingAssistantGroupId, setDeletingAssistantGroupId] = useState<string | null>(null)
  const [deletingAssistantId, setDeletingAssistantId] = useState<string | null>(null)
  const [editDialogTarget, setEditDialogTarget] = useState<ResourceEditDialogTarget | null>(null)
  const editDialogTriggerRef = useRef<HTMLButtonElement | null>(null)
  const [createGroupDialogOpen, setCreateGroupDialogOpen] = useState(false)
  const [pendingGroupTopicId, setPendingGroupTopicId] = useState<string | null>(null)
  const [renamingTopicGroup, setRenamingTopicGroup] = useState<CustomGroupMenuTarget | null>(null)

  const topicItemsReconciliationRef = useRef(EMPTY_TOPIC_LIST_ITEM_RECONCILIATION)
  const apiBackedTopics = useMemo(() => {
    const reconciliation = reconcileTopicListItems(apiTopics, isTopicPinned, topicItemsReconciliationRef.current)
    topicItemsReconciliationRef.current = reconciliation
    return reconciliation.items
  }, [apiTopics, isTopicPinned])
  const { items: topics, rename: renameTopicOptimistically } = useOptimisticResourceName(apiBackedTopics)
  const [optimisticMove, setOptimisticMove] = useState<{
    payload: ResourceListItemReorderPayload
    targetAssistantId: string | null
    targetGroupId?: string | null
  } | null>(null)
  const apiTopicOrderSignature = useMemo(
    () => `${orderSignature}#${topicPinnedIds.join(',')}`,
    [orderSignature, topicPinnedIds]
  )

  useEffect(() => {
    setOptimisticMove(null)
  }, [apiTopicOrderSignature])

  const [optimisticAssistantOrderIds, setOptimisticAssistantOrderIds] = useState<readonly string[] | null>(null)
  const assistantOrderSignature = useMemo(
    () => assistants.map((assistant) => `${assistant.id}:${assistant.orderKey ?? ''}`).join('|'),
    [assistants]
  )

  useEffect(() => {
    setOptimisticAssistantOrderIds(null)
  }, [assistantOrderSignature])

  const [optimisticTopicGroupOrderIds, setOptimisticTopicGroupOrderIds] = useState<readonly string[] | null>(null)
  const topicGroupOrderSignature = useMemo(
    () => topicGroups.map((group) => `${group.id}:${group.orderKey}`).join('|'),
    [topicGroups]
  )

  useEffect(() => {
    setOptimisticTopicGroupOrderIds(null)
  }, [topicGroupOrderSignature])

  const orderedTopicGroups = useMemo(
    () =>
      optimisticTopicGroupOrderIds ? applyOptimisticOrder(topicGroups, optimisticTopicGroupOrderIds) : topicGroups,
    [optimisticTopicGroupOrderIds, topicGroups]
  )
  const topicGroupById = useMemo(
    () => new Map(orderedTopicGroups.map((group) => [group.id, group] as const)),
    [orderedTopicGroups]
  )
  const topicGroupRankById = useMemo(
    () => new Map(orderedTopicGroups.map((group, index) => [group.id, index] as const)),
    [orderedTopicGroups]
  )
  const customGroupTargets = useMemo(
    () =>
      orderedTopicGroups.length === 0
        ? EMPTY_TOPIC_CUSTOM_GROUP_TARGETS
        : orderedTopicGroups.map((group) => ({ id: group.id, name: group.name })),
    [orderedTopicGroups]
  )

  const orderedAssistants = useMemo(
    () => (optimisticAssistantOrderIds ? applyOptimisticOrder(assistants, optimisticAssistantOrderIds) : assistants),
    [assistants, optimisticAssistantOrderIds]
  )
  // Move destinations intentionally include only persisted assistants. The
  // unlinked assistant group is a display fallback for orphaned data,
  // not a user-selectable target that clears topic ownership.
  const assistantMoveTargets = useMemo<TopicMoveAssistantTarget[]>(() => {
    const targets = orderedAssistants.map((assistant) => ({
      id: assistant.id,
      name: assistant.name,
      icon: renderAssistantEntityIcon(
        assistantIconType,
        {
          emoji: assistant.emoji,
          avatarSrc: assistant.avatarSrc,
          modelId: assistant.modelId,
          modelName: assistant.modelName
        },
        defaultModelId
      )
    }))

    return [
      ...targets.filter((assistant) => assistantPinnedIdSet.has(assistant.id)),
      ...targets.filter((assistant) => !assistantPinnedIdSet.has(assistant.id))
    ]
  }, [assistantIconType, assistantPinnedIdSet, defaultModelId, orderedAssistants])
  const assistantById = useMemo(
    () => new Map(orderedAssistants.map((assistant) => [assistant.id, assistant])),
    [orderedAssistants]
  )
  const assistantGroupById = useMemo(
    () => new Map(assistantGroups.map((group) => [group.id, group] as const)),
    [assistantGroups]
  )
  const groupRankById = useMemo(
    () => new Map(assistantGroups.map((group, index) => [group.id, index] as const)),
    [assistantGroups]
  )
  const assistantsForDisplayOrder = useMemo(() => {
    if (!isGroupGrouping) return orderedAssistants

    return orderedAssistants
      .map((assistant, index) => ({ assistant, index }))
      .sort((a, b) => {
        const aPinned = assistantPinnedIdSet.has(a.assistant.id)
        const bPinned = assistantPinnedIdSet.has(b.assistant.id)
        if (aPinned !== bPinned) return aPinned ? -1 : 1
        if (aPinned) return a.index - b.index

        const aGroupRank = a.assistant.groupId ? groupRankById.get(a.assistant.groupId) : undefined
        const bGroupRank = b.assistant.groupId ? groupRankById.get(b.assistant.groupId) : undefined
        const aRank = aGroupRank === undefined ? 0 : aGroupRank + 1
        const bRank = bGroupRank === undefined ? 0 : bGroupRank + 1
        return aRank - bRank || a.index - b.index
      })
      .map(({ assistant }) => assistant)
  }, [assistantPinnedIdSet, groupRankById, isGroupGrouping, orderedAssistants])
  const assistantRankById = useMemo(
    () => new Map(assistantsForDisplayOrder.map((assistant, index) => [assistant.id, index])),
    [assistantsForDisplayOrder]
  )

  const { isFulfilled: isActiveTopicStreamFulfilled, markSeen: markActiveTopicStreamSeen } = useTopicStreamStatus(
    activeTopic?.id ?? ''
  )

  useEffect(() => {
    if (isActiveTopicStreamFulfilled) {
      markActiveTopicStreamSeen()
    }
  }, [isActiveTopicStreamFulfilled, markActiveTopicStreamSeen])

  const topicGroupBy = useMemo(
    () =>
      createTopicDisplayGroupResolver<Topic>({
        assistantById,
        customGroupById: topicGroupById,
        mode: displayMode,
        pinnedAsSection: isAssistantDisplayMode,
        labels: {
          pinned: t('selector.common.pinned_title'),
          time: {
            today: t('chat.topics.group.today'),
            yesterday: t('chat.topics.group.yesterday'),
            'this-week': t('chat.topics.group.this_week'),
            earlier: t('chat.topics.group.earlier')
          },
          assistant: {
            unlinked: t('chat.topics.group.unknown_assistant')
          }
        },
        now: groupNow
      }),
    [assistantById, displayMode, groupNow, isAssistantDisplayMode, t, topicGroupById]
  )

  const topicSectionBy = useMemo(() => {
    if (!isAssistantDisplayMode) return undefined

    return (topic: Topic): ResourceListSection => {
      if (topic.pinned) {
        return { id: TOPIC_PINNED_SECTION_ID, label: t('selector.common.pinned_title') }
      }

      if (topic.groupId && topicGroupById.has(topic.groupId)) {
        return { id: TOPIC_CUSTOM_SECTION_ID, label: t('chat.list.custom_groups.section_title') }
      }

      if (isGroupGrouping) {
        const assistant = topic.assistantId ? assistantById.get(topic.assistantId) : undefined
        const group = assistant?.groupId ? assistantGroupById.get(assistant.groupId) : undefined

        return group
          ? { id: `${TOPIC_ASSISTANT_GROUP_SECTION_PREFIX}${group.id}`, label: group.name }
          : { id: TOPIC_ASSISTANT_UNGROUPED_SECTION_ID, label: t('assistants.groups.ungrouped') }
      }

      return { id: TOPIC_ASSISTANT_SECTION_ID, label: t('chat.topics.display.assistant') }
    }
  }, [assistantById, assistantGroupById, isAssistantDisplayMode, isGroupGrouping, t, topicGroupById])

  const baseGroupedTopics = useMemo(
    () =>
      sortTopicsForDisplayGroups(topics, {
        assistantRankById,
        customGroupRankById: topicGroupRankById,
        sort: topicSort,
        sortLocale,
        mode: displayMode,
        now: groupNow
      }),
    [assistantRankById, displayMode, groupNow, sortLocale, topicGroupRankById, topicSort, topics]
  )

  const groupedTopics = useMemo(
    () =>
      optimisticMove
        ? applyOptimisticTopicDisplayMove(
            baseGroupedTopics,
            optimisticMove.payload,
            optimisticMove.targetAssistantId,
            topicGroupBy,
            optimisticMove.targetGroupId
          )
        : baseGroupedTopics,
    [baseGroupedTopics, optimisticMove, topicGroupBy]
  )

  const filteredTopics = useMemo(() => {
    if (!isRightPanel) return groupedTopics
    return groupedTopics.filter((topic) => matchesAssistantFilter(topic, assistantIdFilter))
  }, [assistantIdFilter, groupedTopics, isRightPanel])
  const hasPinnedTopics = useMemo(() => filteredTopics.some((topic) => topic.pinned === true), [filteredTopics])
  const showEmptyCustomGroups = !isRightPanel || filteredTopics.length > 0
  const topicGroupSeeds = useMemo<ResourceListGroupSeed[]>(() => {
    const customSeeds = showEmptyCustomGroups
      ? orderedTopicGroups.map((group) => ({
          id: getTopicCustomGroupId(group.id),
          label: group.name,
          ...(isAssistantDisplayMode
            ? { section: { id: TOPIC_CUSTOM_SECTION_ID, label: t('chat.list.custom_groups.section_title') } }
            : {})
        }))
      : []

    if (!isAssistantDisplayMode) {
      return [
        ...(hasPinnedTopics ? [{ id: TOPIC_PINNED_GROUP_ID, label: t('selector.common.pinned_title') }] : []),
        ...customSeeds
      ]
    }

    const assistantSeeds = assistantsForDisplayOrder.map((assistant) => {
      const assistantGroup = assistant.groupId ? assistantGroupById.get(assistant.groupId) : undefined
      const section = isGroupGrouping
        ? assistantGroup
          ? { id: `${TOPIC_ASSISTANT_GROUP_SECTION_PREFIX}${assistantGroup.id}`, label: assistantGroup.name }
          : { id: TOPIC_ASSISTANT_UNGROUPED_SECTION_ID, label: t('assistants.groups.ungrouped') }
        : { id: TOPIC_ASSISTANT_SECTION_ID, label: t('chat.topics.display.assistant') }

      return {
        id: getTopicAssistantGroupId(assistant.id),
        label: assistant.name,
        section
      }
    })

    return [
      ...(hasPinnedTopics
        ? [
            {
              id: TOPIC_PINNED_GROUP_ID,
              label: '',
              section: { id: TOPIC_PINNED_SECTION_ID, label: t('selector.common.pinned_title') }
            }
          ]
        : []),
      ...customSeeds,
      ...assistantSeeds
    ]
  }, [
    assistantGroupById,
    assistantsForDisplayOrder,
    hasPinnedTopics,
    isAssistantDisplayMode,
    isGroupGrouping,
    orderedTopicGroups,
    showEmptyCustomGroups,
    t
  ])
  // Time mode only: "Earlier" above a list with nothing newer restates the list itself.
  const topicGroupByForDisplay = useMemo(
    () =>
      displayMode === 'time' && orderedTopicGroups.length === 0
        ? withSoleGroupLabelHidden<Topic>(topicGroupBy, filteredTopics, { ignoreGroupIds: [TOPIC_PINNED_GROUP_ID] })
        : topicGroupBy,
    [displayMode, filteredTopics, orderedTopicGroups.length, topicGroupBy]
  )
  const assistantIdsWithTopics = useMemo(() => {
    const assistantIds = new Set<string>()

    for (const topic of apiTopics) {
      if (topic.assistantId) assistantIds.add(topic.assistantId)
    }

    return assistantIds
  }, [apiTopics])
  const headerCreateTopicPayload = useMemo(
    () => (isRightPanel ? { assistantId: assistantIdFilter ?? null } : undefined),
    [assistantIdFilter, isRightPanel]
  )
  const headerCreateLabel = isAssistantDisplayMode ? t('chat.add.assistant.title') : t('chat.conversation.new')
  const handleHeaderCreate = isAssistantDisplayMode
    ? () => void onAddAssistant?.()
    : () => void onNewTopic?.(headerCreateTopicPayload)
  const showHeaderCreateItem = !(isAssistantDisplayMode && resolvedPanePosition === 'right')
  const [depsRef] = useState<{ current: TopicsActionsDeps }>(() => ({
    current: {
      activeTopic,
      assistantById,
      assistantGroupById,
      assistants,
      clearActiveTopic,
      clearTopicMessages,
      closeConversationTabs,
      conversationNav,
      createTopicGroup,
      deleteAssistant,
      deleteTopicById,
      deleteTopicGroup,
      deleteTopicsByAssistantId,
      deletingAssistantId,
      editDialogTriggerRef,
      error,
      filteredTopics,
      historyRecordsActive,
      isAssistantDisplayMode,
      isAssistantPinActionDisabled,
      isGroupGrouping,
      isRightPanel,
      listRef,
      moveTopic,
      onActiveAssistantDeleted,
      onLocalPermanentDeletePendingChange,
      orderedAssistants,
      orderedTopicGroups,
      patchTopic,
      pendingGroupTopicId,
      queueImageCaptureTarget,
      refetchTopicGroups,
      refetchTopics,
      refreshAssistants,
      refreshError,
      refreshTopics,
      renameTopicOptimistically,
      renamingTopicGroup,
      reorderGroupOrder,
      reorderTopicPin,
      restoreAssistant,
      restoreTopic,
      setActiveTopic,
      setCreateGroupDialogOpen,
      setDeletingAssistantGroupId,
      setDeletingAssistantId,
      setEditDialogTarget,
      setOptimisticAssistantOrderIds,
      setOptimisticMove,
      setOptimisticTopicGroupOrderIds,
      setPendingGroupTopicId,
      setSidebarShortcutPinned,
      setTopicDisplayMode,
      setTopicExpansionAssistant,
      setTopicExpansionTime,
      sidebarAssistantFavoriteIdSet,
      sidebarTopicFavoriteIdSet,
      t,
      toggleAssistantPin,
      toggleTopicPinned,
      topicExpansionAssistant,
      topicGroupBy,
      topicGroupById,
      topicGroupsError,
      topicPinIdByEntityId,
      topicSortBy: topicSort.by,
      topics,
      updateTopicGroup
    }
  }))
  useLayoutEffect(() => {
    depsRef.current = {
      activeTopic,
      assistantById,
      assistantGroupById,
      assistants,
      clearActiveTopic,
      clearTopicMessages,
      closeConversationTabs,
      conversationNav,
      createTopicGroup,
      deleteAssistant,
      deleteTopicById,
      deleteTopicGroup,
      deleteTopicsByAssistantId,
      deletingAssistantId,
      editDialogTriggerRef,
      error,
      filteredTopics,
      historyRecordsActive,
      isAssistantDisplayMode,
      isAssistantPinActionDisabled,
      isGroupGrouping,
      isRightPanel,
      listRef,
      moveTopic,
      onActiveAssistantDeleted,
      onLocalPermanentDeletePendingChange,
      orderedAssistants,
      orderedTopicGroups,
      patchTopic,
      pendingGroupTopicId,
      queueImageCaptureTarget,
      refetchTopicGroups,
      refetchTopics,
      refreshAssistants,
      refreshError,
      refreshTopics,
      renameTopicOptimistically,
      renamingTopicGroup,
      reorderGroupOrder,
      reorderTopicPin,
      restoreAssistant,
      restoreTopic,
      setActiveTopic,
      setCreateGroupDialogOpen,
      setDeletingAssistantGroupId,
      setDeletingAssistantId,
      setEditDialogTarget,
      setOptimisticAssistantOrderIds,
      setOptimisticMove,
      setOptimisticTopicGroupOrderIds,
      setPendingGroupTopicId,
      setSidebarShortcutPinned,
      setTopicDisplayMode,
      setTopicExpansionAssistant,
      setTopicExpansionTime,
      sidebarAssistantFavoriteIdSet,
      sidebarTopicFavoriteIdSet,
      t,
      toggleAssistantPin,
      toggleTopicPinned,
      topicExpansionAssistant,
      topicGroupBy,
      topicGroupById,
      topicGroupsError,
      topicPinIdByEntityId,
      topicSortBy: topicSort.by,
      topics,
      updateTopicGroup
    }
  }, [
    activeTopic,
    assistantById,
    assistantGroupById,
    assistants,
    clearActiveTopic,
    clearTopicMessages,
    closeConversationTabs,
    conversationNav,
    createTopicGroup,
    deleteAssistant,
    deleteTopicById,
    deleteTopicGroup,
    deleteTopicsByAssistantId,
    deletingAssistantId,
    depsRef,
    error,
    filteredTopics,
    historyRecordsActive,
    isAssistantDisplayMode,
    isAssistantPinActionDisabled,
    isGroupGrouping,
    isRightPanel,
    moveTopic,
    onActiveAssistantDeleted,
    onLocalPermanentDeletePendingChange,
    orderedAssistants,
    orderedTopicGroups,
    patchTopic,
    pendingGroupTopicId,
    queueImageCaptureTarget,
    refetchTopicGroups,
    refetchTopics,
    refreshAssistants,
    refreshError,
    refreshTopics,
    renameTopicOptimistically,
    renamingTopicGroup,
    reorderGroupOrder,
    reorderTopicPin,
    restoreAssistant,
    restoreTopic,
    setActiveTopic,
    setSidebarShortcutPinned,
    setTopicDisplayMode,
    setTopicExpansionAssistant,
    setTopicExpansionTime,
    sidebarAssistantFavoriteIdSet,
    sidebarTopicFavoriteIdSet,
    t,
    toggleAssistantPin,
    toggleTopicPinned,
    topicExpansionAssistant,
    topicGroupBy,
    topicGroupById,
    topicGroupsError,
    topicPinIdByEntityId,
    topicSort.by,
    topics,
    updateTopicGroup
  ])
  const [actions] = useState(() => createTopicsActions(depsRef))

  const getGroupHeaderClickBehavior = useCallback(
    (group: { id: string }) => {
      if (isRightPanel) return 'none'
      if (isTopicCustomGroupId(group.id)) return 'toggle'

      return displayMode === 'assistant' && group.id !== TOPIC_PINNED_GROUP_ID ? 'select-first-then-toggle' : 'toggle'
    },
    [displayMode, isRightPanel]
  )
  const listError =
    error ||
    (isAssistantDisplayMode ? (assistantsError ?? (isGroupGrouping ? assistantGroupsError : undefined)) : undefined)
  const historyLoading = isLoadingAll || !isFullyLoaded
  const metadataLoading =
    isTopicPinsLoading ||
    isTopicGroupsLoading ||
    (isAssistantDisplayMode &&
      (isAssistantsLoading || (isGroupGrouping && isAssistantGroupsLoading) || isAssistantPinsLoading))
  const listLoading = historyLoading || metadataLoading
  const visibleFilteredTopics = useMemo(
    () => (metadataLoading ? [] : filteredTopics),
    [filteredTopics, metadataLoading]
  )
  const listStatus = listError
    ? 'error'
    : listLoading && visibleFilteredTopics.length === 0
      ? 'loading'
      : visibleFilteredTopics.length === 0 && (isRightPanel || orderedTopicGroups.length === 0)
        ? 'empty'
        : 'idle'
  const dragReady = isFullyLoaded && !isLoadingAll && !isRefreshing
  const hasActiveCenterSurface = manageAssistantsActive || historyRecordsActive

  const getGroupHeaderAction = useCallback(
    (group: { id: string }) => {
      let assistantGroupId: string | undefined

      if (group.id === TOPIC_PINNED_GROUP_ID) return null

      const customGroupId = getCustomGroupIdFromTopicGroupId(group.id)
      if (customGroupId) {
        const customGroup = topicGroupById.get(customGroupId)
        if (!customGroup) return null

        return (
          <CustomGroupHeaderMoreMenu
            group={{ id: customGroup.id, name: customGroup.name }}
            onDelete={actions.handleDeleteTopicGroup}
            onRename={setRenamingTopicGroup}
            t={t}
          />
        )
      }

      if (displayMode === 'time') return null

      const assistantId = getAssistantIdFromTopicGroupId(group.id)
      if (assistantId && assistantById.has(assistantId)) {
        assistantGroupId = assistantId
      }

      if (!assistantGroupId) return null

      return (
        <>
          {assistantGroupId && (
            <AssistantGroupMoreMenu
              assistantId={assistantGroupId}
              assistantIconType={assistantIconType}
              deleteAssistantDisabled={deletingAssistantId !== null}
              deleteTopicsDisabled={
                deletingAssistantGroupId !== null ||
                deletingAssistantId !== null ||
                !assistantIdsWithTopics.has(assistantGroupId)
              }
              disabled={isAssistantPinActionDisabled}
              isGroupGrouping={isGroupGrouping}
              onDeleteAssistant={actions.handleDeleteAssistant}
              onPermanentDeleteAssistant={actions.handlePermanentDeleteAssistant}
              permanentDeleteShortcut={permanentDeleteShortcut}
              pinned={assistantPinnedIdSet.has(assistantGroupId)}
              onDeleteAllTopics={actions.handleDeleteAssistantTopics}
              onEdit={actions.openAssistantEditor}
              onSetAssistantIconType={setAssistantIconType}
              onToggleGrouping={() => setAssistantSortType(isGroupGrouping ? 'list' : 'tags')}
              onTogglePin={actions.handleToggleAssistantPin}
              onToggleSidebar={actions.handleToggleAssistantSidebar}
              sidebarPinned={sidebarAssistantFavoriteIdSet.has(assistantGroupId)}
            />
          )}
          <ResourceList.GroupHeaderActionButton
            data-ui="chat.topic-list.action.create"
            type="button"
            aria-label={t('chat.conversation.new')}
            onClick={(event) => {
              event.stopPropagation()
              void onNewTopic?.({ assistantId: assistantGroupId })
            }}>
            <NewConversationIcon className="block" />
          </ResourceList.GroupHeaderActionButton>
        </>
      )
    },
    [
      actions,
      assistantById,
      assistantIdsWithTopics,
      assistantPinnedIdSet,
      assistantIconType,
      deletingAssistantId,
      deletingAssistantGroupId,
      displayMode,
      permanentDeleteShortcut,
      isAssistantPinActionDisabled,
      isGroupGrouping,
      onNewTopic,
      setAssistantIconType,
      setAssistantSortType,
      sidebarAssistantFavoriteIdSet,
      t,
      topicGroupById
    ]
  )

  const hasGroupHeaderContextMenu = useCallback(
    (group: { id: string }) => {
      const customGroupId = getCustomGroupIdFromTopicGroupId(group.id)
      if (customGroupId) return topicGroupById.has(customGroupId)
      if (displayMode !== 'assistant') return false
      const assistantId = getAssistantIdFromTopicGroupId(group.id)
      return Boolean(assistantId && assistantById.has(assistantId))
    },
    [assistantById, displayMode, topicGroupById]
  )

  const getGroupHeaderContextMenu = useCallback(
    (group: { id: string }) => {
      const customGroupId = getCustomGroupIdFromTopicGroupId(group.id)
      if (customGroupId) {
        const customGroup = topicGroupById.get(customGroupId)
        if (!customGroup) return null
        return buildCustomGroupMenuItems({
          group: { id: customGroup.id, name: customGroup.name },
          onDelete: actions.handleDeleteTopicGroup,
          onRename: setRenamingTopicGroup,
          t
        })
      }

      if (displayMode !== 'assistant') return null

      const assistantId = getAssistantIdFromTopicGroupId(group.id)
      if (!assistantId || !assistantById.has(assistantId)) return null

      const actionContext: AssistantGroupActionContext = {
        assistantId,
        assistantIconType,
        deleteAssistantDisabled: deletingAssistantId !== null,
        deleteTopicsDisabled:
          deletingAssistantGroupId !== null || deletingAssistantId !== null || !assistantIdsWithTopics.has(assistantId),
        disabled: isAssistantPinActionDisabled,
        isGroupGrouping,
        onDeleteAssistant: actions.handleDeleteAssistant,
        onDeleteAllTopics: actions.handleDeleteAssistantTopics,
        onPermanentDeleteAssistant: actions.handlePermanentDeleteAssistant,
        permanentDeleteShortcut,
        onEdit: actions.openAssistantEditor,
        onSetAssistantIconType: setAssistantIconType,
        onToggleGrouping: () => setAssistantSortType(isGroupGrouping ? 'list' : 'tags'),
        onTogglePin: actions.handleToggleAssistantPin,
        onToggleSidebar: sidebarAvailable ? actions.handleToggleAssistantSidebar : undefined,
        pinned: assistantPinnedIdSet.has(assistantId),
        sidebarPinned: sidebarAssistantFavoriteIdSet.has(assistantId),
        t
      }
      return assistantGroupMenu(actionContext)
    },
    [
      actions,
      assistantById,
      assistantIdsWithTopics,
      assistantIconType,
      assistantPinnedIdSet,
      deletingAssistantId,
      deletingAssistantGroupId,
      displayMode,
      permanentDeleteShortcut,
      isAssistantPinActionDisabled,
      isGroupGrouping,
      setAssistantIconType,
      setAssistantSortType,
      sidebarAvailable,
      sidebarAssistantFavoriteIdSet,
      t,
      topicGroupById
    ]
  )

  const getGroupHeaderIcon = useCallback(
    (group: { id: string; label: string }) => {
      if (isTopicCustomGroupId(group.id)) return undefined
      if (!isAssistantDisplayMode || group.id === TOPIC_PINNED_GROUP_ID) return undefined
      if (group.id === TOPIC_UNLINKED_ASSISTANT_GROUP_ID) {
        if (assistantIconType === 'none') return undefined

        return (
          <span className="flex size-6 items-center justify-center rounded-full bg-background-subtle text-muted-foreground">
            <Unlink aria-hidden="true" />
          </span>
        )
      }

      const assistantId = getAssistantIdFromTopicGroupId(group.id)
      const assistant = assistantId ? assistantById.get(assistantId) : undefined
      if (!assistant) return undefined

      return renderAssistantEntityIcon(assistantIconType, {
        emoji: assistant.emoji,
        avatarSrc: assistant.avatarSrc,
        modelId: assistant.modelId ?? defaultModelId,
        modelName: assistant.modelName
      })
    },
    [assistantById, assistantIconType, defaultModelId, isAssistantDisplayMode]
  )

  const getGroupHeaderTooltip = useCallback(
    (group: { id: string }) =>
      group.id === TOPIC_UNLINKED_ASSISTANT_GROUP_ID ? t('chat.topics.group.unknown_assistant_tip') : undefined,
    [t]
  )
  const isGroupHeaderIconVisible = useCallback(
    (group: { id: string; label: string }) => {
      if (isTopicCustomGroupId(group.id)) return false
      if (!isAssistantDisplayMode || assistantIconType === 'none' || group.id === TOPIC_PINNED_GROUP_ID) return false
      if (group.id === TOPIC_UNLINKED_ASSISTANT_GROUP_ID) return true

      const assistantId = getAssistantIdFromTopicGroupId(group.id)
      return !!assistantId && assistantById.has(assistantId)
    },
    [assistantById, assistantIconType, isAssistantDisplayMode]
  )

  const collapsedTopicState = useMemo(
    () =>
      isRightPanel
        ? EMPTY_COLLAPSED_TOPIC_STATE
        : resolveDefaultCollapsedGroupIds({
            collapsedIds: topicExpansion,
            groupBy: topicGroupBy,
            items: filteredTopics
          }),
    [filteredTopics, isRightPanel, topicExpansion, topicGroupBy]
  )
  const topicAssistantSectionIds = useMemo(() => {
    const customSectionIds = orderedTopicGroups.length > 0 ? [TOPIC_CUSTOM_SECTION_ID] : []
    return isGroupGrouping
      ? [
          ...customSectionIds,
          TOPIC_ASSISTANT_UNGROUPED_SECTION_ID,
          ...assistantGroups.map((group) => `${TOPIC_ASSISTANT_GROUP_SECTION_PREFIX}${group.id}`)
        ]
      : [...customSectionIds, TOPIC_ASSISTANT_SECTION_ID]
  }, [assistantGroups, isGroupGrouping, orderedTopicGroups.length])

  const canDragTopicItem = useCallback(
    ({ group, item }: { group: { id: string }; item: Topic }) =>
      Boolean(
        item.pinned || isTopicCustomGroupId(group.id) || topicSort.by === 'orderKey' || orderedTopicGroups.length > 0
      ),
    [orderedTopicGroups.length, topicSort.by]
  )

  const canDropTopicItem = useCallback(
    ({
      activeItem,
      overItem,
      sourceGroupId,
      targetGroupId
    }: {
      activeItem: Topic
      overItem?: Topic
      sourceGroupId: string
      targetGroupId: string
    }) => {
      if (activeItem.pinned || overItem?.pinned || targetGroupId === TOPIC_PINNED_GROUP_ID) {
        return (
          activeItem.pinned === true &&
          (overItem ? overItem.pinned === true : true) &&
          sourceGroupId === TOPIC_PINNED_GROUP_ID &&
          targetGroupId === TOPIC_PINNED_GROUP_ID
        )
      }

      const targetCustomGroupId = getCustomGroupIdFromTopicGroupId(targetGroupId)
      if (targetCustomGroupId) {
        return topicGroupById.has(targetCustomGroupId)
      }

      const sourceCustomGroupId = getCustomGroupIdFromTopicGroupId(sourceGroupId)
      if (sourceCustomGroupId) {
        if (!isAssistantDisplayMode) {
          return topicGroupBy({ ...activeItem, groupId: undefined })?.id === targetGroupId
        }
        if (targetGroupId === TOPIC_UNLINKED_ASSISTANT_GROUP_ID) {
          return !activeItem.assistantId
        }
        return resolveAssistantIdForTopicGroup(targetGroupId, assistantById) !== undefined
      }

      if (topicSort.by !== 'orderKey') return false
      // The right panel only reorders inside one time group; groups themselves are derived from activity.
      if (!isAssistantDisplayMode) return sourceGroupId === targetGroupId
      return (
        isAssistantDisplayMode &&
        targetGroupId !== TOPIC_UNLINKED_ASSISTANT_GROUP_ID &&
        resolveAssistantIdForTopicGroup(targetGroupId, assistantById) !== undefined
      )
    },
    [assistantById, isAssistantDisplayMode, topicGroupBy, topicGroupById, topicSort.by]
  )

  const canDragTopicGroup = useCallback(
    (group: { id: string }) => {
      const customGroupId = getCustomGroupIdFromTopicGroupId(group.id)
      if (customGroupId) {
        return topicGroupById.has(customGroupId)
      }

      if (!isAssistantDisplayMode) return false

      const assistantGroupId = getAssistantGroupIdFromTopicSectionId(group.id)
      if (assistantGroupId) {
        return isGroupGrouping && assistantGroupById.has(assistantGroupId)
      }

      const assistantId = getAssistantIdFromTopicGroupId(group.id)
      return !!assistantId && assistantById.has(assistantId)
    },
    [assistantById, assistantGroupById, isAssistantDisplayMode, isGroupGrouping, topicGroupById]
  )

  const canDropTopicGroup = useCallback(
    ({
      activeGroupId,
      overGroupId
    }: {
      activeGroupId: string
      overGroupId: string
      overType: 'group' | 'item'
      sourceIndex: number
      targetIndex: number
    }) => {
      const activeCustomGroupId = getCustomGroupIdFromTopicGroupId(activeGroupId)
      const overCustomGroupId = getCustomGroupIdFromTopicGroupId(overGroupId)
      if (activeCustomGroupId || overCustomGroupId) {
        return (
          !!activeCustomGroupId &&
          !!overCustomGroupId &&
          activeCustomGroupId !== overCustomGroupId &&
          topicGroupById.has(activeCustomGroupId) &&
          topicGroupById.has(overCustomGroupId)
        )
      }

      if (!isAssistantDisplayMode) return false

      const activeAssistantGroupId = getAssistantGroupIdFromTopicSectionId(activeGroupId)
      const overAssistantGroupId = getAssistantGroupIdFromTopicSectionId(overGroupId)
      if (activeAssistantGroupId || overAssistantGroupId) {
        return (
          isGroupGrouping &&
          !!activeAssistantGroupId &&
          !!overAssistantGroupId &&
          assistantGroupById.has(activeAssistantGroupId) &&
          assistantGroupById.has(overAssistantGroupId)
        )
      }

      const activeAssistantId = getAssistantIdFromTopicGroupId(activeGroupId)
      const overAssistantId = getAssistantIdFromTopicGroupId(overGroupId)

      if (!activeAssistantId || !overAssistantId) return false

      const activeAssistant = assistantById.get(activeAssistantId)
      const overAssistant = assistantById.get(overAssistantId)
      if (!activeAssistant || !overAssistant) return false

      return !isGroupGrouping || (activeAssistant.groupId ?? null) === (overAssistant.groupId ?? null)
    },
    [assistantById, assistantGroupById, isAssistantDisplayMode, isGroupGrouping, topicGroupById]
  )

  const canSetPanePosition = isAssistantDisplayMode || isRightPanel

  return (
    <>
      <TopicResourceList<Topic>
        className={className}
        active={dataEnabled}

        key={isRightPanel ? `topic-resource-panel:${assistantIdFilter ?? 'blank'}` : 'topic-resource-left-panel'}
        permanentDelete={{
          isItemEligible: (item) => !item.pinned && !isTopicPermanentDeleteBusy(item.id),
          onDelete: actions.handlePermanentDeleteTopic
        }}
        onGroupHeaderDeletePermanently={actions.deleteAssistantGroupPermanently}
        isGroupHeaderPermanentDeleteEligible={actions.isAssistantGroupPermanentDeleteEligible}
        presentation={presentation}
        items={visibleFilteredTopics}
        status={listStatus}
        selectedId={hasActiveCenterSurface ? null : activeTopic?.id}
        groupBy={topicGroupByForDisplay}
        groupSeeds={topicGroupSeeds}
        sectionBy={topicSectionBy}
        collapsedState={collapsedTopicState}
        revealRequest={revealRequest}
        defaultGroupVisibleCount={defaultGroupVisibleCount}
        groupLoadStep={Number.POSITIVE_INFINITY}
        getGroupHeaderAction={getGroupHeaderAction}
        hasGroupHeaderContextMenu={hasGroupHeaderContextMenu}
        getGroupHeaderMenu={getGroupHeaderContextMenu}
        getGroupHeaderIcon={getGroupHeaderIcon}
        getGroupHeaderTooltip={getGroupHeaderTooltip}
        isGroupHeaderIconVisible={isGroupHeaderIconVisible}
        getGroupHeaderKind={getTopicGroupHeaderKind}
        groupHeaderClickBehavior={getGroupHeaderClickBehavior}
        dragCapabilities={{
          groups: dragReady && (isAssistantDisplayMode || orderedTopicGroups.length > 0),
          items: dragReady && (topicSort.by === 'orderKey' || hasPinnedTopics || orderedTopicGroups.length > 0),
          itemSameGroup: dragReady && (topicSort.by === 'orderKey' || hasPinnedTopics || orderedTopicGroups.length > 0),
          itemOwnGroupHeaderNoop: dragReady && (isAssistantDisplayMode || orderedTopicGroups.length > 0),
          itemCrossGroup:
            dragReady && ((topicSort.by === 'orderKey' && isAssistantDisplayMode) || orderedTopicGroups.length > 0)
        }}
        canDragGroup={canDragTopicGroup}
        canDropGroup={canDropTopicGroup}
        canDragItem={canDragTopicItem}
        canDropItem={canDropTopicItem}
        groupEmptyLabel={t('chat.topics.empty.title')}
        groupShowMoreLabel={isRightPanel ? undefined : t('chat.topics.group.show_more')}
        groupCollapseLabel={isRightPanel ? undefined : t('chat.topics.group.collapse')}
        onRenameItem={actions.handleRenameTopic}
        onGroupHeaderSelectItem={actions.handleGroupHeaderSelectTopic}
        onReorder={actions.handleTopicReorder}
        onCollapsedStateChange={actions.handleTopicCollapsedStateChange}>
        <ResourceList.Header>
          {isRightPanel ? (
            <ResourceList.Search
              aria-label={t('chat.topics.search.title')}
              placeholder={t('chat.topics.search.placeholder')}
            />
          ) : showHeaderCreateItem && isAssistantDisplayMode ? (
            <ResourceList.HeaderItem
              type="button"
              aria-label={headerCreateLabel}
              disabled={!onAddAssistant}
              icon={<Plus />}
              label={headerCreateLabel}
              onClick={handleHeaderCreate}
              actions={
                <TopicListOptionsMenu
                  historyRecordsActive={historyRecordsActive}
                  manageAssistantsActive={manageAssistantsActive}
                  mode={displayMode}
                  onChange={actions.handleTopicDisplayModeChange}
                  onCreateGroup={() => actions.handleOpenCreateGroupDialog()}
                  onManageAssistants={onManageAssistants}
                  onOpenHistoryRecords={onOpenHistoryRecords}
                  sectionIds={topicAssistantSectionIds}
                />
              }
            />
          ) : showHeaderCreateItem ? (
            <ResourceList.HeaderItem
              data-ui="chat.topic-list.action.create"
              type="button"
              command="topic.create"
              aria-label={headerCreateLabel}
              icon={<NewConversationIcon />}
              label={headerCreateLabel}
              onClick={handleHeaderCreate}
              actions={
                <TopicListOptionsMenu
                  historyRecordsActive={historyRecordsActive}
                  manageAssistantsActive={manageAssistantsActive}
                  mode={displayMode}
                  onChange={actions.handleTopicDisplayModeChange}
                  onCreateGroup={() => actions.handleOpenCreateGroupDialog()}
                  onManageAssistants={onManageAssistants}
                  onOpenHistoryRecords={onOpenHistoryRecords}
                />
              }
            />
          ) : (
            <TopicListOptionsMenu
              historyRecordsActive={historyRecordsActive}
              manageAssistantsActive={manageAssistantsActive}
              mode={displayMode}
              onChange={actions.handleTopicDisplayModeChange}
              onCreateGroup={() => actions.handleOpenCreateGroupDialog()}
              onManageAssistants={onManageAssistants}
              onOpenHistoryRecords={onOpenHistoryRecords}
              sectionIds={isAssistantDisplayMode ? topicAssistantSectionIds : undefined}
            />
          )}
        </ResourceList.Header>

        {(refreshError || topicGroupsError) && (
          <ResourceRefreshErrorBanner
            onRetry={actions.handleRetryTopics}
            retrying={isRefreshing || isTopicGroupsLoading}
          />
        )}
        <SessionHoverPreviewGroup enabled={dataEnabled}>
          <TopicListBody
            activeTopic={activeTopic}
            assistantMoveTargets={assistantMoveTargets}
            customGroupTargets={customGroupTargets}
            displayMode={displayMode}
            exportMenuOptions={exportMenuOptions}
            listRef={listRef}
            notesPath={notesPath}
            onAutoRename={actions.handleAutoRename}
            onClearMessages={actions.handleClearMessages}
            onCreateCustomGroup={actions.handleOpenCreateGroupDialog}
            onDeleteFromMenu={actions.handleDeleteTopicFromMenu}
            onDeletePermanently={actions.handlePermanentDeleteTopic}
            permanentDeleteShortcut={permanentDeleteShortcut}
            onOpenInNewTab={tabs && !isWindowFrame ? actions.openTopicInNewTab : undefined}
            onOpenInNewWindow={tabs ? actions.openTopicInNewWindow : undefined}
            onMoveToAssistant={actions.handleMoveTopicToAssistant}
            onMoveToCustomGroup={actions.handleMoveTopicToCustomGroup}
            onPinTopic={actions.handlePinTopic}
            onToggleSidebar={actions.handleToggleTopicSidebar}
            onRequestTopicImageAction={actions.handleTopicImageAction}
            onSetPanePosition={canSetPanePosition ? setResolvedPanePosition : undefined}
            onSwitchTopic={setActiveTopic}
            panePosition={canSetPanePosition ? resolvedPanePosition : undefined}
            sidebarTopicFavoriteIdSet={sidebarTopicFavoriteIdSet}
            topicsLength={topics.length}
            variant={
              isAssistantDisplayMode ||
              isRightPanel ||
              topicSort.by === 'orderKey' ||
              hasPinnedTopics ||
              orderedTopicGroups.length > 0
                ? 'draggable'
                : 'plain'
            }
          />
        </SessionHoverPreviewGroup>

        {historyLoading && visibleFilteredTopics.length > 0 && (
          <div className="shrink-0 px-3 py-2 text-center text-[11px] text-foreground-tertiary">
            {t('common.loading')}
          </div>
        )}
      </TopicResourceList>

      {editDialogTarget ? (
        <Suspense fallback={null}>
          <ResourceEditDialogHost
            target={editDialogTarget}
            onOpenChange={(open) => {
              if (open) return
              setEditDialogTarget(null)
              const trigger = editDialogTriggerRef.current
              editDialogTriggerRef.current = null
              if (trigger?.isConnected) trigger.focus()
            }}
          />
        </Suspense>
      ) : null}
      {imageCaptureTargets.map(({ requestId, target: topic }) => (
        <TopicImageCaptureHost key={requestId} topic={topic} />
      ))}
      <CreateGroupDialog
        open={createGroupDialogOpen}
        isSubmitting={isCreatingTopicGroup}
        onCreate={actions.handleCreateTopicGroup}
        onOpenChange={(open) => {
          setCreateGroupDialogOpen(open)
          if (!open) setPendingGroupTopicId(null)
        }}
      />
      <EditNameDialog
        open={!!renamingTopicGroup}
        title={t('chat.list.custom_groups.rename_title')}
        initialName={renamingTopicGroup?.name ?? ''}
        onSubmit={actions.handleRenameTopicGroup}
        validateName={(trimmedName) =>
          trimmedName.length > GROUP_NAME_MAX_LENGTH
            ? t('common.group.name_max_length', { max: GROUP_NAME_MAX_LENGTH })
            : null
        }
        onOpenChange={(open) => {
          if (!open) setRenamingTopicGroup(null)
        }}
      />
    </>
  )
}
