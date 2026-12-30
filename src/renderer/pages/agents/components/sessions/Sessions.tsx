import { Monitor, Plus } from 'lucide-react'
import { lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { loggerService } from '@logger'
import { archiveAgentSessionsPopup } from '@renderer/components/chat/archiveAgentSessionsPopup'
import {
  deleteConversationOwnerPopup,
  permanentDeletePopup
} from '@renderer/components/chat/DeleteConversationOwnerConfirmDialog'
import {
  estimateResourceListDefaultRowSize,
  renderAgentEntityIcon,
  ResourceList,
  type ResourceListGroup,
  type ResourceListGroupHeaderKind,
  type ResourceListItemReorderPayload,
  type ResourceListPresentation,
  type ResourceListReorderPayload,
  type ResourceListRevealRequest,
  type ResourceListSection,
  SessionListOptionsMenu
} from '@renderer/components/chat/resourceList/base'
import {
  buildCustomGroupMenuItems,
  CustomGroupHeaderMoreMenu,
  type CustomGroupMenuTarget
} from '@renderer/components/chat/resourceList/CustomGroupHeaderMenu'
import { ResourceRefreshErrorBanner } from '@renderer/components/chat/resourceList/ResourceRefreshErrorBanner'
import { SessionHoverPreviewGroup } from '@renderer/components/chat/resourceList/SessionHoverPreview'
import { SessionResourceList } from '@renderer/components/chat/resourceList/SessionResourceList'
import { CreateGroupDialog } from '@renderer/components/CreateGroupDialog'
import EditNameDialog from '@renderer/components/EditNameDialog'
import NewConversationIcon from '@renderer/components/icons/NewConversationIcon'
import { useAgentSessionSidebarBadgeContributions } from '@renderer/components/plugins/AgentSessionSidebarBadgeSlots'
import ConfirmActionPopup from '@renderer/components/popups/ConfirmActionPopup'
import {
  ResourceEditDialogHost,
  type ResourceEditDialogTarget
} from '@renderer/components/resourceCatalog/dialogs/edit'
import {
  WorkspaceCreateDialog,
  WorkspaceDeleteConfirmDialog,
  WorkspaceEditDialog
} from '@renderer/components/resourceCatalog/dialogs/workspace'
import { WorkspaceIcon } from '@renderer/components/resourceCatalog/WorkspaceIcon'
import { boundConversationArchivePopup } from '@renderer/components/ScheduledTask/BoundConversationDelete'
import { dataApiService } from '@renderer/data/DataApiService'
import { useDataChange, useInvalidateCache, useMutation, useQuery } from '@renderer/data/hooks/useDataApi'
import { usePreference } from '@renderer/data/hooks/usePreference'
import { useAgents } from '@renderer/hooks/agent/useAgent'
import { useAgentSessionStreamStatuses } from '@renderer/hooks/agent/useAgentSessionStreamStatuses'
import { useUpdateSession } from '@renderer/hooks/agent/useSession'
import { useBoundTasks } from '@renderer/hooks/agent/useTaskRuns'
import { useDeleteTask } from '@renderer/hooks/agent/useTasks'
import { useResolvedCommand } from '@renderer/hooks/command'
import type { AgentSessionsSource } from '@renderer/hooks/resourceViewSources'
import { useCloseConversationTabs } from '@renderer/hooks/tab'
import { useConversationNavigation } from '@renderer/hooks/useConversationNavigation'
import { useCurrentDayStart } from '@renderer/hooks/useCurrentDayStart'
import { useGroupMutations, useGroupReorder, useGroups } from '@renderer/hooks/useGroups'
import { useImageCaptureTargets } from '@renderer/hooks/useImageCaptureTargets'
import { useModels } from '@renderer/hooks/useModel'
import { useOptimisticResourceName } from '@renderer/hooks/useOptimisticResourceName'
import { usePins } from '@renderer/hooks/usePins'
import { useSidebarAvailable } from '@renderer/hooks/useSidebarAvailable'
import { useSidebarShortcuts } from '@renderer/hooks/useSidebarShortcuts'
import { useWindowFrame } from '@renderer/hooks/useWindowFrame'
import { useRetainWorkspaceEnvironmentCatalogs } from '@renderer/hooks/useWorkspaceEnvironmentCatalog'
import { ipcApi } from '@renderer/ipc'
import type { AgentSessionExportOptions } from '@renderer/services/agentSessionExport'
import { isAgentSessionBusy } from '@renderer/services/agentTurns'
import {
  restoreRecycleBinItem,
  restoreRecycleBinItems,
  restoreRecycleBinUndoGroup,
  showRecycleBinBatchUndo,
  showRecycleBinUndo
} from '@renderer/services/recycleBinFeedback'
import { toast } from '@renderer/services/toast'
import { getAgentModelFallbackSnapshot } from '@renderer/utils/agent'
import { buildAgentFileWorkspaceKey } from '@renderer/utils/agentSession'
import { getConversationListSortLocale } from '@renderer/utils/chat/conversationListSort'
import {
  buildResourceListGroupDropAnchor,
  moveResourceListStringGroupAfterDrop,
  withSoleGroupLabelHidden
} from '@renderer/utils/chat/resourceListBase'
import {
  type AgentSessionDisplayMode,
  buildSessionAgentGroupDropAnchor,
  buildSessionDropAnchor,
  buildSessionWorkdirGroupDropAnchor,
  canDropSessionItemInDisplayGroup,
  deriveSessionListView,
  getAgentIdFromSessionGroupId,
  getCustomGroupIdFromSessionGroupId,
  getSessionAgentGroupId,
  getWorkdirPathFromSessionGroupId,
  getWorkspaceSessionGroupId,
  hasSessionStatusFilter,
  isSessionCustomGroupId,
  moveSessionAgentGroupAfterDrop,
  moveSessionWorkdirGroupAfterDrop,
  normalizeSessionDropPayload,
  SESSION_AGENT_SECTION_ID,
  SESSION_CUSTOM_SECTION_ID,
  SESSION_NO_PROJECT_GROUP_ID,
  SESSION_NO_PROJECT_SECTION_ID,
  SESSION_NO_WORKDIR_GROUP_ID,
  SESSION_PINNED_GROUP_ID,
  SESSION_UNKNOWN_AGENT_GROUP_ID,
  SESSION_WORKDIR_SECTION_ID,
  type SessionListItem,
  type SessionListViewOptions,
  type SessionOptimisticMove
} from '@renderer/utils/chat/sessionListHelpers'
import {
  getSidebarBadgeSlotPreferenceKey,
  isSessionShowSlotEnabled,
  normalizeAgentSessionShowConfig,
  resolveEffectiveSessionShow
} from '@renderer/utils/chat/sessionShowHelpers'
import { formatErrorMessageWithPrefix } from '@renderer/utils/error'
import { applyOptimisticOrder, findLatestActive, pickNeighbourAfterRemoval } from '@renderer/utils/resourceEntity'
import {
  createSidebarShortcutTarget,
  getSidebarShortcutResourceIds,
  SIDEBAR_SHORTCUT_PROVIDER_IDS
} from '@renderer/utils/sidebar'
import { isProtectedBuiltinAgentRole } from '@shared/ai/builtinAgent'
import { isBaseLocalAgent } from '@shared/ai/localAgent'
import type { OrderRequest } from '@shared/data/api/schemas/_endpointHelpers'
import type { ScheduledTaskEntity } from '@shared/data/api/schemas/agents'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import { AGENT_WORKSPACE_TYPE, type AgentWorkspaceEntity } from '@shared/data/api/schemas/agentWorkspaces'
import type { TopicTabPosition } from '@shared/data/preference/preferenceTypes'
import { GROUP_NAME_MAX_LENGTH } from '@shared/data/types/group'
import {
  isAgentNotFoundError,
  isAgentSessionArchiveBusyError,
  isAgentSessionNotFoundError
} from '@shared/ipc/errors/ai'

import { rejectPendingAgentSessionImageActions } from '../../messages/agentSessionImageActionBus'
import type { CreateAgentSessionDefaults } from '../../types'
import { useOptionalAgentFileNavigation } from '../AgentRightPane'
import { type AgentGroupActionContext, agentGroupMenu } from './agentGroupActions'
import { buildCreateSessionSeedIndex } from './createSessionSeed'
import { AgentGroupMoreMenu, WorkdirGroupMoreMenu } from './groupMoreMenus'
import { SessionListBody } from './SessionListBody'
import { EMPTY_SESSION_LIST_ITEM_RECONCILIATION, reconcileSessionListItems } from './sessionListItemSharing'
import { useSessionCreation } from './useSessionCreation'
import { useSessionExpansion } from './useSessionExpansion'
import { useSessionGroupStructure } from './useSessionGroupStructure'
import { useSessionItemMenuActions } from './useSessionItemMenuActions'
import { useSessionRename } from './useSessionRename'
import { useWorkdirGroupHandlers } from './useWorkdirGroupHandlers'
import { workdirGroupMenu, type WorkdirGroupActionContext } from './workdirGroupActions'

const AgentSessionImageCaptureHost = lazy(() => import('../../messages/AgentSessionImageCaptureHost'))

type SessionsBaseProps = {
  className?: string
  agentSessionsSource: AgentSessionsSource
  agentIdFilter?: string | null
  dataEnabled?: boolean
  historyRecordsActive?: boolean
  onActiveAgentDeleted?: (agentId: string) => void | Promise<void>
  onAddAgent?: () => void | Promise<void>
  onOpenHistoryRecords?: () => void
  onSetPanePosition?: (position: TopicTabPosition) => void | Promise<void>
  onCreateSession?: (
    defaults: CreateAgentSessionDefaults
  ) => AgentSessionEntity | null | void | Promise<AgentSessionEntity | null | void>
  onShowMissingAgentSelection?: () => void | Promise<void>
  /** Active while this list is permanently deleting `id`; `null` when that attempt settles. */
  onLocalPermanentDeletePendingChange?: (id: string | null) => void
  panePosition?: TopicTabPosition
  presentation?: ResourceListPresentation
  revealRequest?: ResourceListRevealRequest
}

type ControlledSessionsProps = SessionsBaseProps & {
  activeSessionId: string | null
  setActiveSessionId: (id: string | null, session?: AgentSessionEntity | null) => void
}

type SessionsProps = ControlledSessionsProps

const EMPTY_CUSTOM_GROUP_TARGETS: readonly { id: string; name: string }[] = []

const logger = loggerService.withContext('AgentSessions')

function permanentAgentDeleteError(err: unknown, message: (key: string) => string): Error {
  if (isAgentNotFoundError(err)) return new Error(message('recycle_bin.delete.stale'))
  if (isAgentSessionArchiveBusyError(err)) return new Error(message('recycle_bin.delete.busy'))
  if (err instanceof Error) return err
  return new Error(message('agent.delete.error.failed'))
}

const EMPTY_WORKSPACE_ROWS: AgentWorkspaceEntity[] = []
const EMPTY_SESSION_IDS: string[] = []
// Let the context menu close before mounting the heavier offscreen message list.
const IMAGE_CAPTURE_START_DELAY_MS = 160
const DEFAULT_SESSION_GROUP_VISIBLE_COUNT = 5
const LEFT_PANEL_TIME_SESSION_GROUP_VISIBLE_COUNT = 50
const estimateSessionTwoLineRowSize = () => 56

// Which headers name a task's owner (an agent, a folder) and which merely gather rows. Declared by
// id rather than inferred from "does this header happen to have buttons": a group that is still
// loading, or one that legitimately has no actions, is not thereby a bucket.
// Pinned, custom, time, status, missing-owner and no-workspace groups all use the recessed bucket voice
// while staying on the shared row rhythm.
function getSessionGroupHeaderKind(group: ResourceListGroup): ResourceListGroupHeaderKind {
  return group.id === SESSION_UNKNOWN_AGENT_GROUP_ID ||
    group.id === SESSION_PINNED_GROUP_ID ||
    group.id === SESSION_NO_PROJECT_GROUP_ID ||
    group.id === SESSION_NO_WORKDIR_GROUP_ID ||
    isSessionCustomGroupId(group.id) ||
    group.id.startsWith('session:time:') ||
    group.id.startsWith('session:status:')
    ? 'bucket'
    : 'entity'
}

function checkAgentGroupPermanentDeleteEligible(
  agentId: string | undefined,
  deletingAgentId: string | null,
  agentPermanentDeleteLocked: boolean,
  agentById: ReadonlyMap<string, ReturnType<typeof useAgents>['agents'][number]>
): boolean {
  if (!agentId || deletingAgentId !== null || agentPermanentDeleteLocked) return false
  const agent = agentById.get(agentId)
  if (!agent || isProtectedBuiltinAgentRole(agent.configuration?.builtin_role)) return false
  return true
}

interface SessionsActionDeps {
  readonly activeSessionIdRef: React.RefObject<string | null>
  readonly agentById: ReadonlyMap<string, ReturnType<typeof useAgents>['agents'][number]>
  readonly agentByIdRef: React.RefObject<ReadonlyMap<string, ReturnType<typeof useAgents>['agents'][number]>>
  readonly agentDragReady: boolean
  readonly agentPermanentDeleteLockRef: React.RefObject<boolean>
  readonly agentPinnedIdSet: ReadonlySet<string>
  readonly agents: ReturnType<typeof useAgents>['agents']
  readonly agentsForDisplay: ReturnType<typeof useAgents>['agents']
  readonly assistantIconType: ReturnType<typeof usePreference<'agent.icon_type'>>[0]
  readonly boundTasks: ReturnType<typeof useBoundTasks>
  readonly closeConversationTabs: ReturnType<typeof useCloseConversationTabs>
  readonly conversationNav: ReturnType<typeof useConversationNavigation>
  readonly createSessionGroup: ReturnType<typeof useGroupMutations>['createGroup']
  readonly customGroupDragReady: boolean
  readonly deleteSession: AgentSessionsSource['deleteSession']
  readonly deleteSessionGroup: ReturnType<typeof useGroupMutations>['deleteGroup']
  readonly deleteSessionWithOutcome: AgentSessionsSource['deleteSessionWithOutcome']
  readonly deleteTask: ReturnType<typeof useDeleteTask>['deleteTask']
  readonly deletingAgentId: string | null
  readonly deletingWorkspace: ReturnType<typeof useWorkdirGroupHandlers>['deletingWorkspace']
  readonly displayMode: AgentSessionDisplayMode
  readonly handleDeleteWorkdirGroup: ReturnType<typeof useWorkdirGroupHandlers>['handleDeleteWorkdirGroup']
  readonly handleOpenWorkdirGroup: ReturnType<typeof useWorkdirGroupHandlers>['handleOpenWorkdirGroup']
  readonly handleStartEditWorkdirGroup: ReturnType<typeof useWorkdirGroupHandlers>['handleStartEditWorkdirGroup']
  readonly headerCreateSessionSeed: { agentId?: string | null }
  readonly invalidate: ReturnType<typeof useInvalidateCache>
  readonly isAgentPinActionDisabled: boolean
  readonly isFullyLoaded: boolean
  readonly isUpdatingWorkspace: boolean
  readonly isWorkspacePinActionDisabled: boolean
  readonly modeDragReady: boolean
  readonly moveSession: AgentSessionsSource['moveSession']
  readonly onActiveAgentDeleted: SessionsProps['onActiveAgentDeleted']
  readonly onLocalPermanentDeletePendingChange: SessionsProps['onLocalPermanentDeletePendingChange']
  readonly optimisticMove: SessionOptimisticMove | null
  readonly orderedSessionGroups: ReturnType<typeof useGroups>['groups']
  readonly pendingGroupSessionId: string | null
  readonly permanentDeleteLockRef: React.RefObject<boolean>
  readonly permanentDeleteShortcut: string | undefined
  readonly pinIdBySessionId: AgentSessionsSource['pinIdBySessionId']
  readonly pinnedGroupIds: ReadonlySet<string>
  readonly readSessionListItems: AgentSessionsSource['readSessionListItems']
  readonly refetchAgents: ReturnType<typeof useAgents>['refetch']
  readonly refetchSessionGroups: ReturnType<typeof useGroups>['refetch']
  readonly refetchWorkspaces: () => Promise<unknown>
  readonly regularItemDragReady: boolean
  readonly reload: AgentSessionsSource['reload']
  readonly renamingSessionGroup: CustomGroupMenuTarget | null
  readonly reorderAgent: (args: { params: { id: string }; body: OrderRequest }) => Promise<unknown>
  readonly reorderPin: (args: { params: { id: string }; body: OrderRequest }) => Promise<unknown>
  readonly reorderSession: AgentSessionsSource['reorderSession']
  readonly reorderSessionGroup: ReturnType<typeof useGroupReorder>['reorderGroup']
  readonly reorderWorkspace: (args: { params: { id: string }; body: OrderRequest }) => Promise<unknown>
  readonly requestCreateSessionFromSeed: ReturnType<typeof useSessionCreation>['requestCreateSessionFromSeed']
  readonly requestFileNavigation: ReturnType<typeof useOptionalAgentFileNavigation>
  readonly restoreSession: AgentSessionsSource['restoreSession']
  readonly sessionGroupBy: ReturnType<typeof deriveSessionListView>['groupBy']
  readonly sessionGroupById: ReadonlyMap<string, ReturnType<typeof useGroups>['groups'][number]>
  readonly sessionItems: readonly SessionListItem[]
  readonly sessionItemsRef: React.RefObject<readonly SessionListItem[]>
  readonly sessionListViewOptions: SessionListViewOptions
  readonly setActiveSessionId: (id: string | null) => void
  readonly setAssistantIconType: ReturnType<typeof usePreference<'agent.icon_type'>>[1]
  readonly setControlledActiveSessionId: SessionsProps['setActiveSessionId']
  readonly setCreateGroupDialogOpen: React.Dispatch<React.SetStateAction<boolean>>
  readonly setDeletingAgentId: React.Dispatch<React.SetStateAction<string | null>>
  readonly setDeletingSessionId: React.Dispatch<React.SetStateAction<string | null>>
  readonly setEditDialogTarget: React.Dispatch<React.SetStateAction<ResourceEditDialogTarget | null>>
  readonly setOptimisticAgentOrderIds: React.Dispatch<React.SetStateAction<string[] | null>>
  readonly setOptimisticMove: React.Dispatch<React.SetStateAction<SessionOptimisticMove | null>>
  readonly setOptimisticSessionGroupOrderIds: React.Dispatch<React.SetStateAction<string[] | null>>
  readonly setOptimisticWorkspaceOrderIds: React.Dispatch<React.SetStateAction<string[] | null>>
  readonly setPendingGroupSessionId: React.Dispatch<React.SetStateAction<string | null>>
  readonly setRenamingSessionGroup: React.Dispatch<React.SetStateAction<CustomGroupMenuTarget | null>>
  readonly setSidebarShortcutPinned: ReturnType<typeof useSidebarShortcuts>['setPinned']
  readonly sidebarAgentFavoriteIdSet: ReadonlySet<string>
  readonly sidebarAvailable: boolean
  readonly sidebarSessionFavoriteIdSet: ReadonlySet<string>
  readonly t: ReturnType<typeof useTranslation>['t']
  readonly toggleAgentPin: ReturnType<typeof usePins>['togglePin']
  readonly togglePinRef: React.RefObject<AgentSessionsSource['togglePin']>
  readonly toggleWorkspacePin: ReturnType<typeof usePins>['togglePin']
  readonly updateSession: ReturnType<typeof useUpdateSession>['updateSession']
  readonly updateSessionGroup: ReturnType<typeof useGroupMutations>['updateGroup']
  readonly withOptimisticNames: ReturnType<typeof useOptimisticResourceName<SessionListItem>>['withOptimisticNames']
  readonly workdirDisplay: ReturnType<typeof deriveSessionListView>['workdirDisplay']
  readonly workdirDragReady: boolean
  readonly workspaceRowsForDisplay: readonly AgentWorkspaceEntity[]
}

function createSessionsActions(depsRef: { readonly current: SessionsActionDeps }) {
  const handleToggleSessionPin = (id: string) => depsRef.current.togglePinRef.current(id)

  const setTrackedActiveSessionId = (id: string | null, session?: AgentSessionEntity | null) => {
    depsRef.current.activeSessionIdRef.current = id
    depsRef.current.setControlledActiveSessionId(id, session)
  }

  const handleToggleSessionSidebar = (session: AgentSessionEntity) => {
    const { setSidebarShortcutPinned, sidebarSessionFavoriteIdSet, t } = depsRef.current
    const target = createSidebarShortcutTarget(SIDEBAR_SHORTCUT_PROVIDER_IDS.AGENT_SESSION, session.id)
    setSidebarShortcutPinned(
      target,
      !sidebarSessionFavoriteIdSet.has(session.id),
      session.name.trim() || t('agent.session.new')
    )
  }

  const planSessionRemoval = (id: string) => {
    const { activeSessionIdRef, optimisticMove, readSessionListItems, sessionListViewOptions, withOptimisticNames } =
      depsRef.current
    const allSessions = withOptimisticNames(readSessionListItems())
    const { groupBy, items: listedSessions } = deriveSessionListView(
      allSessions,
      sessionListViewOptions,
      optimisticMove
    )
    const deletedSession = allSessions.find((session) => session.id === id)

    const deletedAgentId = deletedSession?.agentId
    const deletedGroupId = deletedSession ? groupBy(deletedSession)?.id : undefined
    const sameScopeSessions = listedSessions.filter(
      (session) =>
        (!deletedGroupId || groupBy(session)?.id === deletedGroupId) &&
        (!deletedAgentId || session.agentId === deletedAgentId)
    )
    const sameGroupNext = pickNeighbourAfterRemoval(sameScopeSessions, id)
    const replacement =
      sameGroupNext ??
      (deletedAgentId
        ? findLatestActive(
            allSessions.filter((candidate) => candidate.id !== id && candidate.agentId === deletedAgentId)
          )
        : undefined) ??
      findLatestActive(allSessions.filter((candidate) => candidate.id !== id))
    const wasActive = activeSessionIdRef.current === id
    const activeSession = allSessions.find((session) => session.id === activeSessionIdRef.current)
    const preservesFileWorkspace = Boolean(
      activeSession &&
      replacement &&
      buildAgentFileWorkspaceKey(activeSession.workspaceId, activeSession.workspace?.path) ===
        buildAgentFileWorkspaceKey(replacement.workspaceId, replacement.workspace?.path)
    )
    return { deletedSession, replacement, wasActive, preservesFileWorkspace }
  }

  const handleDeleteSession = async (id: string) => {
    const {
      activeSessionIdRef,
      boundTasks,
      deleteSession,
      deleteTask,
      reload,
      requestFileNavigation,
      restoreSession,
      sessionItemsRef,
      setActiveSessionId,
      t
    } = depsRef.current
    const tasks = boundTasks.get(id) ?? []
    let tasksToDelete: readonly ScheduledTaskEntity[] = []
    if (tasks.length > 0) {
      const choice = await boundConversationArchivePopup.show({
        conversationName: sessionItemsRef.current.find((session) => session.id === id)?.name || t('common.unnamed'),
        taskNames: tasks.map((task) => task.name)
      })
      if (!choice) return
      if (choice.deleteTask) tasksToDelete = tasks
    }
    const { deletedSession, replacement, wasActive, preservesFileWorkspace } = planSessionRemoval(id)

    const performDelete = async () => {
      const success = await deleteSession(id)
      if (!success) {
        if (replacement && wasActive && activeSessionIdRef.current === replacement.id) setActiveSessionId(id)
        return
      }

      if (wasActive && !replacement) setTrackedActiveSessionId(null, null)

      showRecycleBinUndo({
        itemName: deletedSession?.name || t('common.unnamed'),
        title: t('common.archived', { name: deletedSession?.name || t('common.unnamed') }),
        onUndo: () =>
          restoreRecycleBinItem({
            id,
            restore: restoreSession,
            getActive: (sessionId) => dataApiService.get(`/agent-sessions/${sessionId}`),
            isNotFound: isAgentSessionNotFoundError,
            refresh: reload
          })
      })
      for (const task of tasksToDelete) await deleteTask(task.agentId, task.id)
    }

    // Switch away from the URL-bound session before deletion so its invalidation cannot trigger
    // missing-route recovery. Cross-workspace switches and deletion stay under the same file guard.
    if (replacement && wasActive) {
      const transition = () => {
        setTrackedActiveSessionId(replacement.id, replacement)
        void performDelete()
      }
      if (!preservesFileWorkspace && requestFileNavigation) {
        requestFileNavigation(transition)
        return
      }
      transition()
      return
    }

    await performDelete()
  }

  const runPermanentDelete = async (id: string, tasksToDelete: readonly ScheduledTaskEntity[] = []) => {
    const {
      activeSessionIdRef,
      deleteSessionWithOutcome,
      deleteTask,
      onLocalPermanentDeletePendingChange,
      reload,
      sessionItemsRef,
      t
    } = depsRef.current
    const latest = sessionItemsRef.current.find((session) => session.id === id)
    if (!latest) {
      await reload().catch(() => undefined)
      throw new Error(t('recycle_bin.delete.stale'))
    }
    if (latest.pinned) throw new Error(t('recycle_bin.delete.pinned'))
    if (isAgentSessionBusy(id)) throw new Error(t('recycle_bin.delete.busy'))

    const { replacement, wasActive } = planSessionRemoval(id)
    // Hold missing-session recovery until this attempt settles. The by-id NOT_FOUND
    // notification can arrive before the IPC reply, which is not user navigation.
    onLocalPermanentDeletePendingChange?.(id)
    try {
      const outcome = await deleteSessionWithOutcome(id, { permanent: true, showFeedback: false })
      if (outcome.status === 'failed') {
        await reload().catch(() => undefined)
        throw new Error(outcome.error || t('agent.session.delete.error.failed'))
      }
      if (outcome.status !== 'succeeded') {
        await reload().catch(() => undefined)
        throw new Error(t('recycle_bin.delete.stale'))
      }
      for (const task of tasksToDelete) await deleteTask(task.agentId, task.id)
      // Tabs close inside deleteSessionWithOutcome only when this id was actually deleted.
      // Invalidation can clear the current id while the user is still on the deleted session.
      const current = activeSessionIdRef.current
      if (current !== id && !(current === null && wasActive)) return
      if (replacement) {
        setTrackedActiveSessionId(replacement.id, replacement)
        return
      }
      setTrackedActiveSessionId(null, null)
    } finally {
      onLocalPermanentDeletePendingChange?.(null)
    }
  }

  const openPermanentDelete = async (id: string) => {
    const { boundTasks, permanentDeleteLockRef, sessionItemsRef, setDeletingSessionId, t } = depsRef.current
    if (permanentDeleteLockRef.current) return
    permanentDeleteLockRef.current = true
    setDeletingSessionId(id)
    const current = sessionItemsRef.current.find((session) => session.id === id)
    try {
      const tasks = boundTasks.get(id) ?? []
      await permanentDeletePopup.show({
        kind: 'conversation',
        target: 'session',
        workspace: current?.workspace,
        environment: current?.environment,
        sessionId: id,
        boundTaskNames: tasks.map((task) => task.name),
        name: current
          ? !current.isNameManuallyEdited && !current.name.trim()
            ? t('agent.session.new')
            : current.name
          : t('common.unnamed'),
        action: (deleteBoundTask) => runPermanentDelete(id, deleteBoundTask ? tasks : [])
      })
    } finally {
      permanentDeleteLockRef.current = false
      setDeletingSessionId((currentId) => (currentId === id ? null : currentId))
    }
  }

  const handleOpenCreateGroupDialog = (session?: AgentSessionEntity) => {
    depsRef.current.setPendingGroupSessionId(session?.id ?? null)
    depsRef.current.setCreateGroupDialogOpen(true)
  }

  const handleCreateSessionGroup = async (name: string) => {
    const { createSessionGroup, pendingGroupSessionId, setPendingGroupSessionId, t, updateSession } = depsRef.current
    const created = await createSessionGroup(name)
    const targetSessionId = pendingGroupSessionId
    setPendingGroupSessionId(null)
    if (targetSessionId) {
      const updated = await updateSession({ id: targetSessionId, groupId: created.id }, { showSuccessToast: false })
      if (!updated) {
        toast.warning(t('chat.list.custom_groups.error.assign_failed_after_create', { name: created.name }))
        return created
      }
    }
    toast.success(t('common.saved'))
    return created
  }

  const handleRenameSessionGroup = async (name: string) => {
    const { renamingSessionGroup, t, updateSessionGroup } = depsRef.current
    const target = renamingSessionGroup
    const trimmedName = name.trim()
    if (!target || !trimmedName || trimmedName === target.name) return

    try {
      await updateSessionGroup(target.id, { name: trimmedName })
      toast.success(t('common.saved'))
      return true
    } catch (err) {
      logger.error('Failed to rename session custom group', { err, groupId: target.id })
      toast.error(t('chat.list.custom_groups.error.rename_failed'))
      return false
    }
  }

  const handleDeleteSessionGroup = async (group: CustomGroupMenuTarget) => {
    const { deleteSessionGroup, t } = depsRef.current
    await ConfirmActionPopup.show({
      title: t('chat.list.custom_groups.delete_confirm_title'),
      content: t('agent.session.custom_groups.delete_confirm_description', { name: group.name }),
      okText: t('common.delete'),
      cancelText: t('common.cancel'),
      danger: true,
      action: async () => {
        try {
          await deleteSessionGroup(group.id)
          toast.success(t('common.delete_success'))
        } catch (err) {
          logger.error('Failed to delete session custom group', { err, groupId: group.id })
          toast.error(formatErrorMessageWithPrefix(err, t('chat.list.custom_groups.error.delete_failed')))
        }
      }
    })
  }

  const handleToggleSessionDone = async (session: AgentSessionEntity, completed: boolean) => {
    await depsRef.current.updateSession({ id: session.id, completed }, { showSuccessToast: false })
  }

  const handleMoveSessionToCustomGroup = async (session: AgentSessionEntity, groupId: string | null) => {
    if ((session.groupId ?? null) === groupId) return
    await depsRef.current.updateSession({ id: session.id, groupId }, { showSuccessToast: true })
  }

  const handleToggleAgentSidebar = (agentId: string) => {
    const { agents, setSidebarShortcutPinned, sidebarAgentFavoriteIdSet } = depsRef.current
    const target = createSidebarShortcutTarget(SIDEBAR_SHORTCUT_PROVIDER_IDS.AGENT, agentId)
    setSidebarShortcutPinned(
      target,
      !sidebarAgentFavoriteIdSet.has(agentId),
      agents.find((agent) => agent.id === agentId)?.name
    )
  }

  const restoreAgent = (agentId: string) => ipcApi.request('ai.agent.restore', { agentId })

  const refreshAgentResources = async () => {
    const { refetchAgents, reload } = depsRef.current
    const outcomes = await Promise.allSettled([refetchAgents(), reload()])
    for (const outcome of outcomes) {
      if (outcome.status === 'rejected') {
        logger.warn('Failed to refresh Agent resources from session group', { err: outcome.reason })
      }
    }
  }

  const handleDeleteAgent = async (agentId: string, mode: 'archive' | 'archive-sessions' | 'permanent' = 'archive') => {
    const {
      activeSessionIdRef,
      agentById,
      agentByIdRef,
      agentPermanentDeleteLockRef,
      closeConversationTabs,
      deletingAgentId,
      invalidate,
      isFullyLoaded,
      onActiveAgentDeleted,
      refetchAgents,
      refetchWorkspaces,
      reload,
      restoreSession,
      sessionItemsRef,
      setActiveSessionId,
      setDeletingAgentId,
      t
    } = depsRef.current
    const permanent = mode === 'permanent'
    const deleteSessionsOnly = mode === 'archive-sessions'
    if (deletingAgentId) return
    if (permanent && agentPermanentDeleteLockRef.current) return

    const agent = agentById.get(agentId)
    if (
      permanent &&
      (!agent ||
        isProtectedBuiltinAgentRole(agent.configuration?.builtin_role) ||
        agentId === SESSION_UNKNOWN_AGENT_GROUP_ID)
    ) {
      return
    }

    const performDelete = async (deleteSessions: boolean) => {
      if (permanent) {
        const liveAgent = agentByIdRef.current.get(agentId)
        if (!liveAgent || isProtectedBuiltinAgentRole(liveAgent.configuration?.builtin_role)) {
          await refreshAgentResources()
          throw new Error(t('recycle_bin.delete.stale'))
        }
        if (
          deleteSessions &&
          sessionItemsRef.current.some((session) => session.agentId === agentId && isAgentSessionBusy(session.id))
        ) {
          throw new Error(t('recycle_bin.delete.busy'))
        }
      }

      const activeSessionIdAtStart = activeSessionIdRef.current
      setDeletingAgentId(agentId)
      let deletionCommitted = false
      try {
        let deletedSessionIds: string[] = []
        let deletionChangedState = false
        try {
          if (deleteSessionsOnly) {
            const result = await ipcApi.request('ai.agent.sessions.delete', { agentId })
            deletedSessionIds = result.deletedIds
            deletionChangedState = deletedSessionIds.length > 0
          } else if (permanent) {
            const result = await ipcApi.request('ai.agent.delete_permanently', {
              agentId,
              deleteSessions
            })
            deletionChangedState = result.deleted
            deletedSessionIds = result.deletedSessionIds ?? []
          } else {
            const result = await ipcApi.request('ai.agent.delete', {
              agentId,
              deleteSessions
            })
            deletionChangedState = result.deleted
            deletedSessionIds = result.deletedSessionIds ?? []
          }
        } catch (err) {
          if (!permanent) throw err
          await refreshAgentResources()
          throw permanentAgentDeleteError(err, t)
        }
        if (permanent && deletionChangedState) deletionCommitted = true
        if (deletedSessionIds.length > 0) closeConversationTabs('agents', deletedSessionIds)

        const invalidateOutcomes = await Promise.allSettled(
          ['/agents', '/agent-sessions', '/agent-workspaces', '/pins', '/agent-channels'].map((key) => invalidate(key))
        )
        if (invalidateOutcomes.some((outcome) => outcome.status === 'rejected')) {
          logger.warn('Failed to refresh after deleting Agent from session group', { agentId })
        }

        const reloadResources = async () => {
          try {
            await Promise.all([...(deleteSessionsOnly ? [] : [refetchAgents()]), reload(), refetchWorkspaces()])
          } catch (err) {
            logger.warn('Failed to reload resources after deleting Agent from session group', { agentId, err })
          }
        }
        if (!deletionChangedState) {
          await reloadResources()
          if (permanent) throw new Error(t('recycle_bin.delete.stale'))
          toast.info(t('recycle_bin.already_moved'))
          return
        }

        const latestActiveSessionId = activeSessionIdRef.current
        const deletedSetHas = (sessionId: string | null) => !!sessionId && deletedSessionIds.includes(sessionId)
        const userSwitchedAway =
          latestActiveSessionId !== null &&
          latestActiveSessionId !== activeSessionIdAtStart &&
          !deletedSetHas(latestActiveSessionId)
        const stillOnDeleted =
          !userSwitchedAway &&
          (deletedSetHas(latestActiveSessionId) ||
            (latestActiveSessionId === null && deletedSetHas(activeSessionIdAtStart)))
        if (stillOnDeleted) {
          try {
            if (onActiveAgentDeleted) {
              await onActiveAgentDeleted(agentId)
            } else {
              const deletedSessionIdSet = new Set(deletedSessionIds)
              const remaining = findLatestActive(
                sessionItemsRef.current.filter((session) => !deletedSessionIdSet.has(session.id))
              )
              setActiveSessionId(remaining?.id ?? null)
            }
          } catch (err) {
            logger.warn('Failed to reconcile active Agent after deletion from session group', { agentId, err })
          }
        }

        await reloadResources()
        if (permanent) return
        if (deleteSessionsOnly) {
          if (deletedSessionIds.length > 0) {
            const restoredIds = [...deletedSessionIds]
            showRecycleBinBatchUndo({
              itemCount: restoredIds.length,
              onUndo: () =>
                restoreRecycleBinItems({
                  ids: restoredIds,
                  restore: restoreSession,
                  getActive: (sessionId) => dataApiService.get(`/agent-sessions/${sessionId}`),
                  isNotFound: isAgentSessionNotFoundError,
                  refresh: reload
                })
            })
          }
        } else {
          showRecycleBinUndo({
            itemName: agent?.name || t('common.unnamed'),
            title: t('common.archived', { name: agent?.name || t('common.unnamed') }),
            description: t('agent.archive.related_resources'),
            onUndo: () =>
              restoreRecycleBinUndoGroup({
                primary: {
                  id: agentId,
                  restore: (id) => restoreAgent(id),
                  isNotFound: isAgentNotFoundError,
                  getActive: (id) => dataApiService.get(`/agents/${id}`)
                },
                related: {
                  ids: deletedSessionIds,
                  restore: restoreSession,
                  getActive: (id) => dataApiService.get(`/agent-sessions/${id}`),
                  isNotFound: isAgentSessionNotFoundError
                },
                refresh: refreshAgentResources
              })
          })
        }
      } catch (err) {
        if (deletionCommitted) {
          logger.warn('Agent deletion succeeded but a follow-up failed from session group', { agentId, err })
          return
        }
        logger.error('Failed to delete agent from session group', { agentId, err })
        throw err
      } finally {
        setDeletingAgentId(null)
      }
    }

    if (deleteSessionsOnly) {
      await archiveAgentSessionsPopup.show({
        agentName: agent?.name || t('common.unnamed'),
        sessionCount: isFullyLoaded
          ? sessionItemsRef.current.filter((session) => session.agentId === agentId).length
          : undefined,
        t,
        action: () => performDelete(true)
      })
      return
    }

    if (permanent) {
      agentPermanentDeleteLockRef.current = true
      try {
        await permanentDeletePopup.show({
          kind: 'owner',
          type: 'agent',
          name: agent?.name || t('common.unnamed'),
          action: performDelete
        })
      } finally {
        agentPermanentDeleteLockRef.current = false
      }
      return
    }

    await deleteConversationOwnerPopup.show({ type: 'agent', action: performDelete })
  }

  const handleArchiveSessions = (agentId: string) => handleDeleteAgent(agentId, 'archive-sessions')

  const handlePermanentDeleteAgent = (agentId: string) => handleDeleteAgent(agentId, 'permanent')

  const handleToggleWorkspacePin = async (group: ResourceListGroup) => {
    const { isWorkspacePinActionDisabled, t, toggleWorkspacePin, workdirDisplay } = depsRef.current
    const workspaceId = workdirDisplay.workspaceIdByGroupId.get(group.id)
    if (!workspaceId || isWorkspacePinActionDisabled) return
    try {
      await toggleWorkspacePin(workspaceId)
    } catch (err) {
      logger.error('Failed to toggle workspace pin', { workspaceId, err })
      toast.error(t('common.error'))
    }
  }

  const handleToggleAgentPin = async (agentId: string) => {
    const { isAgentPinActionDisabled, refetchAgents, t, toggleAgentPin } = depsRef.current
    if (isAgentPinActionDisabled) return

    try {
      await toggleAgentPin(agentId)
    } catch (err) {
      logger.error('Failed to toggle agent pin from session group', { agentId, err })
      toast.error(t('common.error'))
      return
    }

    try {
      await refetchAgents()
    } catch (err) {
      logger.warn('Failed to refresh agents after toggling pin from session group', { agentId, err })
    }
  }

  const canDropSessionItem = ({
    activeItem,
    overItem,
    sourceGroupId,
    targetGroupId
  }: {
    activeItem: SessionListItem
    overItem?: SessionListItem
    sourceGroupId: string
    targetGroupId: string
  }) => {
    const { displayMode, modeDragReady, regularItemDragReady, sessionGroupBy, sessionGroupById } = depsRef.current
    if (activeItem.pinned || overItem?.pinned || targetGroupId === SESSION_PINNED_GROUP_ID) {
      return (
        modeDragReady &&
        activeItem.pinned === true &&
        (overItem ? overItem.pinned === true : true) &&
        sourceGroupId === SESSION_PINNED_GROUP_ID &&
        targetGroupId === SESSION_PINNED_GROUP_ID
      )
    }

    const targetCustomGroupId = getCustomGroupIdFromSessionGroupId(targetGroupId)
    if (targetCustomGroupId) {
      return modeDragReady && sessionGroupById.has(targetCustomGroupId)
    }

    if (isSessionCustomGroupId(sourceGroupId)) {
      return modeDragReady && sessionGroupBy({ ...activeItem, groupId: null })?.id === targetGroupId
    }

    return (
      regularItemDragReady &&
      canDropSessionItemInDisplayGroup({ mode: displayMode, manualOrder: true, sourceGroupId, targetGroupId })
    )
  }

  const canDropSessionGroup = ({ activeGroupId, overGroupId }: { activeGroupId: string; overGroupId: string }) => {
    const {
      agentById,
      agentDragReady,
      customGroupDragReady,
      displayMode,
      pinnedGroupIds,
      sessionGroupById,
      workdirDisplay,
      workdirDragReady
    } = depsRef.current
    const activeCustomGroupId = getCustomGroupIdFromSessionGroupId(activeGroupId)
    const overCustomGroupId = getCustomGroupIdFromSessionGroupId(overGroupId)
    if (activeCustomGroupId || overCustomGroupId) {
      return (
        customGroupDragReady &&
        !!activeCustomGroupId &&
        !!overCustomGroupId &&
        activeCustomGroupId !== overCustomGroupId &&
        sessionGroupById.has(activeCustomGroupId) &&
        sessionGroupById.has(overCustomGroupId)
      )
    }

    if (pinnedGroupIds.has(activeGroupId) !== pinnedGroupIds.has(overGroupId)) return false
    if (displayMode === 'agent') {
      const activeAgentId = getAgentIdFromSessionGroupId(activeGroupId)
      const overAgentId = getAgentIdFromSessionGroupId(overGroupId)

      return (
        agentDragReady &&
        !!activeAgentId &&
        !!overAgentId &&
        activeAgentId !== overAgentId &&
        agentById.has(activeAgentId) &&
        agentById.has(overAgentId)
      )
    }

    const activeWorkspaceId = workdirDisplay.workspaceIdByGroupId.get(activeGroupId)
    const overWorkspaceId = workdirDisplay.workspaceIdByGroupId.get(overGroupId)

    return workdirDragReady && !!activeWorkspaceId && !!overWorkspaceId && activeWorkspaceId !== overWorkspaceId
  }

  // Pinned order is stored on the pin row, and `applyScopedMoves` resolves both
  // the moved row and the before/after anchor by `pin.id` — so both session ids
  // have to be translated before the move is sent.
  const reorderPinnedSession = async (payload: ResourceListItemReorderPayload) => {
    const { pinIdBySessionId, reorderPin, setOptimisticMove, t } = depsRef.current
    const activePinId = pinIdBySessionId.get(payload.activeId)
    if (!activePinId) return

    const overPinId = pinIdBySessionId.get(payload.overId)
    const anchor: OrderRequest =
      payload.overType === 'item' && overPinId
        ? payload.position === 'before'
          ? { before: overPinId }
          : { after: overPinId }
        : { position: 'last' }

    try {
      await reorderPin({ params: { id: activePinId }, body: anchor })
    } catch (err) {
      setOptimisticMove(null)
      logger.error('Failed to reorder pinned session', { activePinId, err })
      toast.error(formatErrorMessageWithPrefix(err, t('agent.session.reorder.error.failed')))
    }
  }

  const handleSessionReorder = async (payload: ResourceListReorderPayload) => {
    const {
      agentById,
      agentDragReady,
      agentsForDisplay,
      customGroupDragReady,
      displayMode,
      modeDragReady,
      moveSession,
      orderedSessionGroups,
      refetchAgents,
      refetchWorkspaces,
      regularItemDragReady,
      reorderAgent,
      reorderSession,
      reorderSessionGroup,
      reorderWorkspace,
      sessionGroupBy,
      sessionGroupById,
      sessionItems,
      setOptimisticAgentOrderIds,
      setOptimisticMove,
      setOptimisticSessionGroupOrderIds,
      setOptimisticWorkspaceOrderIds,
      t,
      workdirDisplay,
      workdirDragReady,
      workspaceRowsForDisplay
    } = depsRef.current
    if (payload.type === 'group') {
      const activeCustomGroupId = getCustomGroupIdFromSessionGroupId(payload.activeGroupId)
      const overCustomGroupId = getCustomGroupIdFromSessionGroupId(payload.overGroupId)
      if (activeCustomGroupId || overCustomGroupId) {
        if (
          !customGroupDragReady ||
          !activeCustomGroupId ||
          !overCustomGroupId ||
          activeCustomGroupId === overCustomGroupId ||
          !sessionGroupById.has(activeCustomGroupId) ||
          !sessionGroupById.has(overCustomGroupId)
        ) {
          return
        }

        const currentIds = orderedSessionGroups.map((group) => group.id)
        const nextIds = moveResourceListStringGroupAfterDrop(
          currentIds,
          activeCustomGroupId,
          overCustomGroupId,
          payload
        )
        setOptimisticSessionGroupOrderIds(nextIds)

        try {
          await reorderSessionGroup(activeCustomGroupId, buildResourceListGroupDropAnchor(payload, overCustomGroupId))
        } catch (err) {
          setOptimisticSessionGroupOrderIds(null)
          logger.error('Failed to reorder session custom group', { activeCustomGroupId, err, overCustomGroupId })
          toast.error(formatErrorMessageWithPrefix(err, t('agent.session.reorder.error.failed')))
        }

        return
      }

      if (displayMode === 'agent') {
        if (!agentDragReady) return

        const activeAgentId = getAgentIdFromSessionGroupId(payload.activeGroupId)
        const overAgentId = getAgentIdFromSessionGroupId(payload.overGroupId)

        if (
          !activeAgentId ||
          !overAgentId ||
          activeAgentId === overAgentId ||
          !agentById.has(activeAgentId) ||
          !agentById.has(overAgentId)
        ) {
          return
        }

        const agentIds = agentsForDisplay.map((agent) => agent.id)
        const nextAgentIds = moveSessionAgentGroupAfterDrop(agentIds, activeAgentId, overAgentId, payload)
        const anchor = buildSessionAgentGroupDropAnchor(payload, overAgentId)

        setOptimisticAgentOrderIds(nextAgentIds)

        try {
          await reorderAgent({ params: { id: activeAgentId }, body: anchor })
          await refetchAgents()
          setOptimisticAgentOrderIds(null)
        } catch (err) {
          setOptimisticAgentOrderIds(null)
          logger.error('Failed to reorder agent session group', { activeAgentId, err, overAgentId })
          toast.error(formatErrorMessageWithPrefix(err, t('agent.session.reorder.error.failed')))

          try {
            await refetchAgents()
          } catch (refreshErr) {
            logger.error('Failed to refresh agents after group reorder failure', {
              activeAgentId,
              refreshErr
            })
          }
        }

        return
      }

      if (!workdirDragReady) return

      const activeWorkspaceId = workdirDisplay.workspaceIdByGroupId.get(payload.activeGroupId)
      const overWorkspaceId = workdirDisplay.workspaceIdByGroupId.get(payload.overGroupId)

      if (!activeWorkspaceId || !overWorkspaceId || activeWorkspaceId === overWorkspaceId) return

      const nextWorkspaceRows = moveSessionWorkdirGroupAfterDrop(
        workspaceRowsForDisplay,
        activeWorkspaceId,
        overWorkspaceId,
        payload
      )
      const anchor = buildSessionWorkdirGroupDropAnchor(payload, overWorkspaceId)

      setOptimisticWorkspaceOrderIds(nextWorkspaceRows.map((workspace) => workspace.id))

      try {
        await reorderWorkspace({ params: { id: activeWorkspaceId }, body: anchor })
        await refetchWorkspaces()
        setOptimisticWorkspaceOrderIds(null)
      } catch (err) {
        setOptimisticWorkspaceOrderIds(null)
        logger.error('Failed to reorder workspace group', {
          activeWorkspaceId,
          err,
          overWorkspaceId
        })
        toast.error(formatErrorMessageWithPrefix(err, t('agent.session.reorder.error.failed')))

        try {
          await refetchWorkspaces()
        } catch (refreshErr) {
          logger.error('Failed to refresh workspaces after group reorder failure', {
            activeWorkspaceId,
            refreshErr
          })
        }
      }

      return
    }

    if (!modeDragReady) return

    const session = sessionItems.find((candidate) => candidate.id === payload.activeId)
    if (!session) return

    const sourceIsPinned = payload.sourceGroupId === SESSION_PINNED_GROUP_ID
    const targetIsPinned = payload.targetGroupId === SESSION_PINNED_GROUP_ID
    if (sourceIsPinned || targetIsPinned) {
      if (!sourceIsPinned || !targetIsPinned || !session.pinned) return
      const overSession =
        payload.overType === 'item' ? sessionItems.find((candidate) => candidate.id === payload.overId) : undefined
      if (overSession && !overSession.pinned) return

      const normalizedPayload = normalizeSessionDropPayload(payload)
      setOptimisticMove(normalizedPayload)
      await reorderPinnedSession(normalizedPayload)
      return
    }

    if (session.pinned) return

    const sourceCustomGroupId = getCustomGroupIdFromSessionGroupId(payload.sourceGroupId)
    const targetCustomGroupId = getCustomGroupIdFromSessionGroupId(payload.targetGroupId)
    if (!sourceCustomGroupId && !targetCustomGroupId) {
      if (
        !regularItemDragReady ||
        !canDropSessionItemInDisplayGroup({
          mode: displayMode,
          manualOrder: true,
          sourceGroupId: payload.sourceGroupId,
          targetGroupId: payload.targetGroupId
        })
      ) {
        return
      }
    }
    if (targetCustomGroupId && !sessionGroupById.has(targetCustomGroupId)) return
    if (
      sourceCustomGroupId &&
      !targetCustomGroupId &&
      sessionGroupBy({ ...session, groupId: null })?.id !== payload.targetGroupId
    ) {
      return
    }

    const nextCustomGroupId: string | null | undefined = targetCustomGroupId
      ? targetCustomGroupId
      : sourceCustomGroupId
        ? null
        : undefined
    const currentGroupId = session.groupId ?? null
    const groupChanged = nextCustomGroupId !== undefined && nextCustomGroupId !== currentGroupId

    const normalizedPayload = normalizeSessionDropPayload(payload)
    setOptimisticMove(
      nextCustomGroupId !== undefined
        ? { payload: normalizedPayload, targetCustomGroupId: nextCustomGroupId }
        : normalizedPayload
    )

    const anchor = buildSessionDropAnchor(normalizedPayload)
    const reordered = groupChanged
      ? await moveSession(payload.activeId, { groupId: nextCustomGroupId, anchor })
      : await reorderSession(payload.activeId, anchor)
    if (!reordered) {
      setOptimisticMove(null)
    }
  }

  const handleHeaderCreateSession = () => {
    depsRef.current.requestCreateSessionFromSeed(depsRef.current.headerCreateSessionSeed)
  }

  const handleRetry = async () => {
    const { displayMode, refetchSessionGroups, refetchWorkspaces, reload } = depsRef.current
    await Promise.all([reload(), refetchSessionGroups(), ...(displayMode === 'workdir' ? [refetchWorkspaces()] : [])])
  }

  const openAgentEditor = (agentId: string) => {
    depsRef.current.setEditDialogTarget({ kind: 'agent', id: agentId })
  }

  const openSessionInNewTab = (session: AgentSessionEntity) => {
    const { conversationNav, t } = depsRef.current
    conversationNav.openConversationTab(session.id, session.name || t('common.unnamed'), { forceNew: true })
  }

  const openSessionInNewWindow = (session: AgentSessionEntity) => {
    const { conversationNav, t } = depsRef.current
    conversationNav.openConversationWindow(session.id, session.name || t('common.unnamed'))
  }

  const handleSelectSession = (id: string | null) => {
    depsRef.current.setActiveSessionId(id)
  }

  const getGroupHeaderContextMenu = (group: ResourceListGroup) => {
    const {
      agentById,
      agentPermanentDeleteLockRef,
      agentPinnedIdSet,
      assistantIconType,
      deletingAgentId,
      deletingWorkspace,
      displayMode,
      handleDeleteWorkdirGroup,
      handleOpenWorkdirGroup,
      handleStartEditWorkdirGroup,
      isAgentPinActionDisabled,
      isUpdatingWorkspace,
      isWorkspacePinActionDisabled,
      permanentDeleteShortcut,
      pinnedGroupIds,
      sessionGroupById,
      setAssistantIconType,
      setRenamingSessionGroup,
      sidebarAgentFavoriteIdSet,
      sidebarAvailable,
      t,
      workdirDisplay
    } = depsRef.current
    if (group.id === SESSION_PINNED_GROUP_ID) return null
    const customGroupId = getCustomGroupIdFromSessionGroupId(group.id)
    if (customGroupId) {
      const customGroup = sessionGroupById.get(customGroupId)
      if (!customGroup) return null
      return buildCustomGroupMenuItems({
        group: { id: customGroup.id, name: customGroup.name },
        onDelete: handleDeleteSessionGroup,
        onRename: setRenamingSessionGroup,
        t
      })
    }

    if (displayMode === 'agent') {
      const agentId = getAgentIdFromSessionGroupId(group.id)
      if (!agentId || !agentById.has(agentId)) return null

      const actionContext: AgentGroupActionContext = {
        agentId,
        isLocalAgent: isBaseLocalAgent(agentById.get(agentId)),
        assistantIconType,
        deleteAgentDisabled: deletingAgentId !== null,
        deleteSessionsOnly: isProtectedBuiltinAgentRole(agentById.get(agentId)?.configuration?.builtin_role),
        onArchiveSessions: handleArchiveSessions,
        onDeleteAgent: handleDeleteAgent,
        onPermanentDeleteAgent: checkAgentGroupPermanentDeleteEligible(
          agentId,
          deletingAgentId,
          agentPermanentDeleteLockRef.current,
          agentById
        )
          ? handlePermanentDeleteAgent
          : undefined,
        permanentDeleteShortcut,
        onEdit: openAgentEditor,
        onSetAgentIconType: setAssistantIconType,
        onTogglePin: handleToggleAgentPin,
        onToggleSidebar: sidebarAvailable ? handleToggleAgentSidebar : undefined,
        pinDisabled: isAgentPinActionDisabled,
        pinned: agentPinnedIdSet.has(agentId),
        sidebarPinned: sidebarAgentFavoriteIdSet.has(agentId),
        t
      }
      return agentGroupMenu(actionContext)
    }

    if (displayMode !== 'workdir') return null

    const workspaceId = workdirDisplay.workspaceIdByGroupId.get(group.id)
    const workdirPath = workdirDisplay.pathByGroupId.get(group.id) ?? getWorkdirPathFromSessionGroupId(group.id)
    if (!workdirPath) return null
    const actionContext: WorkdirGroupActionContext = {
      canPin: !!workspaceId,
      pinned: pinnedGroupIds.has(group.id),
      pinDisabled: isWorkspacePinActionDisabled,
      onTogglePin: handleToggleWorkspacePin,
      canDelete: !!workspaceId,
      canRename: !!workspaceId,
      deleteDisabled: !!deletingWorkspace,
      group,
      onDelete: handleDeleteWorkdirGroup,
      onOpen: handleOpenWorkdirGroup,
      onRename: handleStartEditWorkdirGroup,
      renameDisabled: isUpdatingWorkspace,
      t,
      workdirPath
    }
    return workdirGroupMenu(actionContext)
  }

  return {
    canDropSessionGroup,
    canDropSessionItem,
    getGroupHeaderContextMenu,
    handleArchiveSessions,
    handleCreateSessionGroup,
    handleDeleteAgent,
    handleDeleteSession,
    handleDeleteSessionGroup,
    handleHeaderCreateSession,
    handleMoveSessionToCustomGroup,
    handleOpenCreateGroupDialog,
    handlePermanentDeleteAgent,
    handleRenameSessionGroup,
    handleRetry,
    handleSelectSession,
    handleSessionReorder,
    handleToggleAgentPin,
    handleToggleAgentSidebar,
    handleToggleSessionDone,
    handleToggleSessionPin,
    handleToggleSessionSidebar,
    handleToggleWorkspacePin,
    openAgentEditor,
    openPermanentDelete,
    openSessionInNewTab,
    openSessionInNewWindow
  }
}

const Sessions = ({
  className,
  agentSessionsSource,
  activeSessionId,
  agentIdFilter,
  dataEnabled = true,
  historyRecordsActive,
  onActiveAgentDeleted,
  onAddAgent,
  onOpenHistoryRecords,
  onSetPanePosition,
  onCreateSession,
  onShowMissingAgentSelection,
  onLocalPermanentDeletePendingChange,
  panePosition,
  presentation = 'left-panel',
  revealRequest,
  setActiveSessionId: setControlledActiveSessionId
}: SessionsProps) => {
  const { t } = useTranslation()
  const sidebarAvailable = useSidebarAvailable()

  const isRightPanel = presentation === 'right-panel'
  const conversationNav = useConversationNavigation('agents')
  const isWindowFrame = useWindowFrame().mode === 'window'
  const groupNow = useCurrentDayStart()

  const [sessionDisplayMode, setSessionDisplayMode] = usePreference('agent.session.display_mode')
  const sortLocale = getConversationListSortLocale()
  const [hiddenFilters] = usePreference(
    isRightPanel ? 'agent.session.panel_hidden_filters' : 'agent.session.hidden_filters'
  )
  const [sessionSort] = usePreference('agent.session.sort')
  const [rawSessionShow] = usePreference('agent.session.show')
  const sidebarBadgeContributions = useAgentSessionSidebarBadgeContributions()
  const sessionShowConfig = useMemo(() => normalizeAgentSessionShowConfig(rawSessionShow), [rawSessionShow])
  const [storedPanePosition, setStoredPanePosition] = usePreference('agent.session.position')
  // Agent session icon style is stored under its own key so it no longer mutates the assistant's.
  const [assistantIconType, setAssistantIconType] = usePreference('agent.icon_type')
  const resolvedPanePosition = panePosition ?? storedPanePosition
  const setResolvedPanePosition =
    panePosition === undefined ? (onSetPanePosition ?? setStoredPanePosition) : onSetPanePosition
  const {
    sessions,
    pinIdBySessionId,
    isLoading,
    isLoadingAll,
    isFullyLoaded,
    isPinsLoading: isSessionPinsLoading,
    error,
    refreshError,
    deleteSession,
    deleteSessionWithOutcome,
    readSessionListItems,
    hasMore,
    isLoadingMore,
    isValidating,
    reload,
    moveSession,
    reorderSession,
    restoreSession,
    togglePin
  } = agentSessionsSource
  const { agents, error: agentsError, isLoading: isAgentsLoading, refetch: refetchAgents } = useAgents()
  const { deleteTask } = useDeleteTask()
  const boundTasks = useBoundTasks()
  const {
    groups: sessionGroups,
    isLoading: isSessionGroupsLoading,
    error: sessionGroupsError,
    refetch: refetchSessionGroups
  } = useGroups('session', { enabled: dataEnabled })
  const {
    createGroup: createSessionGroup,
    updateGroup: updateSessionGroup,
    deleteGroup: deleteSessionGroup,
    isCreating: isCreatingSessionGroup
  } = useGroupMutations('session', { refreshOnDelete: ['/agent-sessions'] })
  const { reorderGroup: reorderSessionGroup } = useGroupReorder()
  const listRef = useRef<HTMLDivElement>(null)
  const [optimisticMove, setOptimisticMove] = useState<SessionOptimisticMove | null>(null)
  const [optimisticAgentOrderIds, setOptimisticAgentOrderIds] = useState<string[] | null>(null)
  const [optimisticWorkspaceOrderIds, setOptimisticWorkspaceOrderIds] = useState<string[] | null>(null)
  const [optimisticSessionGroupOrderIds, setOptimisticSessionGroupOrderIds] = useState<string[] | null>(null)
  const [editDialogTarget, setEditDialogTarget] = useState<ResourceEditDialogTarget | null>(null)
  const [createGroupDialogOpen, setCreateGroupDialogOpen] = useState(false)
  const [createWorkspaceDialogOpen, setCreateWorkspaceDialogOpen] = useState(false)
  const [pendingGroupSessionId, setPendingGroupSessionId] = useState<string | null>(null)
  const [renamingSessionGroup, setRenamingSessionGroup] = useState<CustomGroupMenuTarget | null>(null)
  const { queueTarget: queueImageCaptureTarget, targets: imageCaptureTargets } =
    useImageCaptureTargets<AgentSessionEntity>({
      cancelMessage: 'Agent session image export was cancelled',
      delayMs: IMAGE_CAPTURE_START_DELAY_MS,
      rejectPendingActions: rejectPendingAgentSessionImageActions
    })

  const { data: channels, refetch: refetchChannels } = useQuery('/agent-channels', { enabled: dataEnabled })
  useDataChange(dataEnabled ? '/agent-channels' : [], () => void refetchChannels())
  const channelTypeMap = useMemo(() => {
    const map: Record<string, string> = {}
    for (const ch of channels ?? []) {
      if (ch.sessionId) map[ch.sessionId] = ch.type
    }
    return map
  }, [channels])

  const displayMode: AgentSessionDisplayMode = isRightPanel
    ? 'time'
    : sessionDisplayMode === 'workdir' || sessionDisplayMode === 'agent' || sessionDisplayMode === 'status'
      ? sessionDisplayMode
      : 'time'
  const effectiveShow = useMemo(
    () =>
      resolveEffectiveSessionShow(sessionShowConfig, displayMode, {
        hasAgentFilter: Boolean(agentIdFilter)
      }),
    [agentIdFilter, displayMode, sessionShowConfig]
  )
  const enabledSidebarBadgeEntries = useMemo(
    () =>
      sidebarBadgeContributions.filter((entry) =>
        isSessionShowSlotEnabled(
          sessionShowConfig,
          getSidebarBadgeSlotPreferenceKey(entry.pluginId, entry.contribution.id),
          entry.contribution.defaultVisible ?? false
        )
      ),
    [sessionShowConfig, sidebarBadgeContributions]
  )
  const hasSessionMetaRow =
    effectiveShow.time || effectiveShow.project || effectiveShow.model || enabledSidebarBadgeEntries.length > 0
  const { models: catalogModels } = useModels(undefined, { fetchEnabled: dataEnabled && effectiveShow.model })
  const modelNameById = useMemo(() => {
    if (!effectiveShow.model || !catalogModels?.length) return undefined
    return new Map(catalogModels.map((model) => [model.id, model.name] as const))
  }, [catalogModels, effectiveShow.model])
  const sessionGroupOrderSignature = useMemo(
    () => sessionGroups.map((group) => `${group.id}:${group.orderKey}`).join('|'),
    [sessionGroups]
  )

  useEffect(() => {
    setOptimisticSessionGroupOrderIds(null)
  }, [sessionGroupOrderSignature])

  const orderedSessionGroups = useMemo(
    () =>
      optimisticSessionGroupOrderIds
        ? applyOptimisticOrder(sessionGroups, optimisticSessionGroupOrderIds)
        : sessionGroups,
    [optimisticSessionGroupOrderIds, sessionGroups]
  )
  const sessionGroupById = useMemo(
    () => new Map(orderedSessionGroups.map((group) => [group.id, group] as const)),
    [orderedSessionGroups]
  )
  const customGroupTargets = useMemo(
    () =>
      orderedSessionGroups.length === 0
        ? EMPTY_CUSTOM_GROUP_TARGETS
        : orderedSessionGroups.map((group) => ({ id: group.id, name: group.name })),
    [orderedSessionGroups]
  )

  const defaultGroupVisibleCount = isRightPanel
    ? Number.POSITIVE_INFINITY
    : displayMode === 'time' || displayMode === 'status'
      ? LEFT_PANEL_TIME_SESSION_GROUP_VISIBLE_COUNT
      : DEFAULT_SESSION_GROUP_VISIBLE_COUNT
  const baseDragReady = isFullyLoaded && !isLoadingAll && !isLoadingMore && !isValidating && !isLoading
  const {
    isLoading: isAgentPinsLoading,
    isRefreshing: isAgentPinsRefreshing,
    isMutating: isAgentPinsMutating,
    pinnedIds: agentPinnedIds,
    togglePin: toggleAgentPin
  } = usePins('agent', { enabled: dataEnabled && displayMode === 'agent' })
  const isAgentPinActionDisabled = isAgentPinsLoading || isAgentPinsRefreshing || isAgentPinsMutating
  const {
    isLoading: isWorkspacePinsLoading,
    isRefreshing: isWorkspacePinsRefreshing,
    isMutating: isWorkspacePinsMutating,
    pinnedIds: workspacePinnedIds,
    togglePin: toggleWorkspacePin
  } = usePins('workspace', { enabled: dataEnabled && displayMode === 'workdir' })
  const isWorkspacePinActionDisabled = isWorkspacePinsLoading || isWorkspacePinsRefreshing || isWorkspacePinsMutating
  const pinnedGroupIds = useMemo(
    () =>
      new Set(
        displayMode === 'agent'
          ? agentPinnedIds.map(getSessionAgentGroupId)
          : displayMode === 'workdir'
            ? workspacePinnedIds.map(getWorkspaceSessionGroupId)
            : []
      ),
    [agentPinnedIds, displayMode, workspacePinnedIds]
  )

  const sessionItemsReconciliationRef = useRef(EMPTY_SESSION_LIST_ITEM_RECONCILIATION)
  const apiBackedSessionItems = useMemo(() => {
    const reconciliation = reconcileSessionListItems(sessions, pinIdBySessionId, sessionItemsReconciliationRef.current)
    sessionItemsReconciliationRef.current = reconciliation
    return reconciliation.items
  }, [pinIdBySessionId, sessions])
  const {
    items: sessionItems,
    rename: renameSessionOptimistically,
    withOptimisticNames
  } = useOptimisticResourceName(apiBackedSessionItems)
  const sessionItemsRef = useRef(sessionItems)
  const activeSessionIdRef = useRef(activeSessionId)
  const togglePinRef = useRef(togglePin)
  const requestFileNavigation = useOptionalAgentFileNavigation()
  const [deletingSessionId, setDeletingSessionId] = useState<string | null>(null)
  const permanentDeleteLockRef = useRef(false)
  const agentPermanentDeleteLockRef = useRef(false)
  const { shortcutLabel: permanentDeleteShortcut } = useResolvedCommand('resource.delete_permanently')

  useEffect(() => {
    sessionItemsRef.current = sessionItems
  }, [sessionItems])

  useEffect(() => {
    activeSessionIdRef.current = activeSessionId
  }, [activeSessionId])

  useEffect(() => {
    togglePinRef.current = togglePin
  }, [togglePin])

  const setActiveSessionId = useCallback(
    (id: string | null) => {
      const session = id ? (sessionItemsRef.current.find((candidate) => candidate.id === id) ?? null) : null
      const transition = () => {
        activeSessionIdRef.current = id
        setControlledActiveSessionId(id, session)
      }
      const activeSession = activeSessionIdRef.current
        ? sessionItemsRef.current.find((candidate) => candidate.id === activeSessionIdRef.current)
        : null
      const preservesFileWorkspace =
        activeSession &&
        session &&
        buildAgentFileWorkspaceKey(activeSession.workspaceId, activeSession.workspace?.path) ===
          buildAgentFileWorkspaceKey(session.workspaceId, session.workspace?.path)
      if (id === activeSessionIdRef.current || preservesFileWorkspace) {
        transition()
        return
      }
      if (requestFileNavigation) {
        requestFileNavigation(transition)
        return
      }
      transition()
    },
    [requestFileNavigation, setControlledActiveSessionId]
  )

  const { updateSession } = useUpdateSession()

  const agentPinnedIdSet = useMemo(() => new Set(agentPinnedIds), [agentPinnedIds])
  const { shortcuts: sidebarShortcuts, setPinned: setSidebarShortcutPinned } = useSidebarShortcuts()
  const sidebarAgentFavoriteIdSet = useMemo(
    () => getSidebarShortcutResourceIds(sidebarShortcuts, SIDEBAR_SHORTCUT_PROVIDER_IDS.AGENT),
    [sidebarShortcuts]
  )
  const sidebarSessionFavoriteIdSet = useMemo(
    () => getSidebarShortcutResourceIds(sidebarShortcuts, SIDEBAR_SHORTCUT_PROVIDER_IDS.AGENT_SESSION),
    [sidebarShortcuts]
  )
  const agentsForDisplay = useMemo(
    () => (optimisticAgentOrderIds ? applyOptimisticOrder(agents, optimisticAgentOrderIds) : agents),
    [agents, optimisticAgentOrderIds]
  )
  const agentById = useMemo(() => new Map(agentsForDisplay.map((agent) => [agent.id, agent])), [agentsForDisplay])
  const agentByIdRef = useRef(agentById)
  useEffect(() => {
    agentByIdRef.current = agentById
  }, [agentById])
  const getSessionExportOptions = useCallback(
    (session: AgentSessionEntity): AgentSessionExportOptions => ({
      modelFallback: getAgentModelFallbackSnapshot(session.agentId ? agentById.get(session.agentId) : undefined)
    }),
    [agentById]
  )
  const agentRankById = useMemo(
    () => new Map(agentsForDisplay.map((agent, index) => [agent.id, index])),
    [agentsForDisplay]
  )
  const {
    data: workspaces,
    error: workspacesError,
    isLoading: isWorkspacesLoading,
    isRefreshing: isWorkspacesRefreshing,
    refetch: refetchWorkspaces
  } = useQuery('/agent-workspaces', { enabled: displayMode === 'workdir' })
  useDataChange(displayMode === 'workdir' ? '/agent-workspaces' : [], () => void refetchWorkspaces())
  const workspaceRows = workspaces ?? EMPTY_WORKSPACE_ROWS
  const isWorkdirMetadataLoading = displayMode === 'workdir' && isWorkspacesLoading
  const isWorkdirMetadataRefreshing = displayMode === 'workdir' && isWorkspacesRefreshing
  const hasPinnedSessions = useMemo(() => sessionItems.some((session) => session.pinned === true), [sessionItems])
  const isDraggableMode =
    (displayMode !== 'time' && displayMode !== 'status') ||
    sessionSort.by === 'orderKey' ||
    orderedSessionGroups.length > 0 ||
    hasPinnedSessions
  const dragReady = isDraggableMode && baseDragReady
  const modeDragReady =
    displayMode === 'workdir'
      ? dragReady && !isWorkdirMetadataLoading && !isWorkdirMetadataRefreshing
      : displayMode === 'agent'
        ? dragReady && !isAgentsLoading
        : dragReady
  const workdirDragReady =
    displayMode === 'workdir' && dragReady && !isWorkdirMetadataLoading && !isWorkdirMetadataRefreshing
  const agentDragReady = displayMode === 'agent' && dragReady && !isAgentsLoading
  const customGroupDragReady = baseDragReady && !isSessionGroupsLoading && orderedSessionGroups.length > 0
  const regularItemDragReady = sessionSort.by === 'orderKey' && modeDragReady
  const itemDragReady =
    modeDragReady && (sessionSort.by === 'orderKey' || orderedSessionGroups.length > 0 || hasPinnedSessions)
  const workspaceRowsForDisplay = useMemo(
    () =>
      optimisticWorkspaceOrderIds ? applyOptimisticOrder(workspaceRows, optimisticWorkspaceOrderIds) : workspaceRows,
    [optimisticWorkspaceOrderIds, workspaceRows]
  )
  const workspaceOrderSignature = useMemo(
    () => workspaceRows.map((workspace) => `${workspace.id}:${workspace.orderKey}`).join('|'),
    [workspaceRows]
  )
  const agentOrderSignature = useMemo(
    () => agents.map((agent) => `${agent.id}:${agent.orderKey ?? ''}`).join('|'),
    [agents]
  )

  const needsStatus = displayMode === 'status' || hasSessionStatusFilter(hiddenFilters)
  const statusSubscriptionSessionIds = useMemo(
    () => (needsStatus ? sessionItems.map((session) => session.id) : EMPTY_SESSION_IDS),
    [needsStatus, sessionItems]
  )
  const streamStateBySessionId = useAgentSessionStreamStatuses(statusSubscriptionSessionIds)

  const sessionListViewOptions = useMemo<SessionListViewOptions>(
    () => ({
      agentById,
      agentRankById,
      customGroups: orderedSessionGroups,
      labels: {
        pinned: t('selector.common.pinned_title'),
        time: {
          today: t('agent.session.group.today'),
          yesterday: t('agent.session.group.yesterday'),
          'this-week': t('agent.session.group.this_week'),
          earlier: t('agent.session.group.earlier')
        },
        agent: {
          unknown: t('agent.session.group.unknown_agent')
        },
        workdir: {
          none: t('agent.session.group.no_workdir')
        },
        status: {
          'needs-you': t('agent.session.group.status.needs_you'),
          active: t('agent.session.group.status.active'),
          idle: t('agent.session.group.status.idle'),
          done: t('agent.session.group.status.done')
        }
      },
      mode: displayMode,
      now: groupNow,
      sort: sessionSort,
      sortLocale,
      hiddenFilters,
      streamStateBySessionId: needsStatus ? streamStateBySessionId : undefined,
      visibleAgentId: isRightPanel ? (agentIdFilter ?? null) : undefined,
      workspaces: workspaceRowsForDisplay
    }),
    [
      agentById,
      agentIdFilter,
      agentRankById,
      displayMode,
      groupNow,
      hiddenFilters,
      needsStatus,
      isRightPanel,
      orderedSessionGroups,
      sessionSort,
      sortLocale,
      streamStateBySessionId,
      t,
      workspaceRowsForDisplay
    ]
  )

  const {
    groupBy: sessionGroupBy,
    items: filteredGroupedSessions,
    workdirDisplay
  } = useMemo(
    () => deriveSessionListView(sessionItems, sessionListViewOptions, optimisticMove),
    [optimisticMove, sessionItems, sessionListViewOptions]
  )

  const sessionOrderSignature = useMemo(
    () =>
      sessionItems
        .map(
          (session) =>
            `${session.id}:${session.agentId ?? ''}:${session.groupId ?? ''}:${session.orderKey}:${session.pinned ? '1' : '0'}`
        )
        .join('|'),
    [sessionItems]
  )

  useEffect(() => {
    setOptimisticMove(null)
  }, [sessionOrderSignature])

  useEffect(() => {
    setOptimisticWorkspaceOrderIds(null)
  }, [workspaceOrderSignature])

  useEffect(() => {
    setOptimisticAgentOrderIds(null)
  }, [agentOrderSignature])

  // Time mode only: "Earlier" above a list with nothing newer restates the list itself.
  const sessionGroupByForDisplay = useMemo(
    () =>
      displayMode === 'time' && orderedSessionGroups.length === 0
        ? withSoleGroupLabelHidden(sessionGroupBy, filteredGroupedSessions, {
            ignoreGroupIds: [SESSION_PINNED_GROUP_ID]
          })
        : sessionGroupBy,
    [displayMode, filteredGroupedSessions, orderedSessionGroups.length, sessionGroupBy]
  )
  const createSessionSeedIndex = useMemo(
    () => buildCreateSessionSeedIndex(filteredGroupedSessions, (session) => sessionGroupBy(session)?.id),
    [filteredGroupedSessions, sessionGroupBy]
  )
  const headerCreateSessionSeed = useMemo(
    () => ({ agentId: isRightPanel ? agentIdFilter : createSessionSeedIndex.latest?.agentId }),
    [agentIdFilter, createSessionSeedIndex.latest, isRightPanel]
  )

  const visibleHasPinnedSessions = useMemo(
    () => filteredGroupedSessions.some((session) => session.pinned === true),
    [filteredGroupedSessions]
  )

  const { sessionGroupSeeds, sessionSectionBy, sessionSectionSeeds } = useSessionGroupStructure({
    pinnedGroupIds,
    sessionGroupBy,
    agentsForDisplay,
    customGroups: orderedSessionGroups,
    displayMode,
    filteredGroupedSessions,
    hasPinnedSessions: visibleHasPinnedSessions,
    isRightPanel,
    workdirDisplay,
    workspaceRowsForDisplay
  })
  const { collapsedSessionState, handleSessionCollapsedStateChange } = useSessionExpansion({
    agentIdFilter,
    displayMode,
    filteredGroupedSessions,
    isRightPanel,
    sessionGroupBy,
    workdirDisplay
  })

  const {
    handleOpenRenameSessionDialog,
    handleRenameSession,
    handleRenameSessionFromDialog,
    renamingSession,
    setRenamingSessionId
  } = useSessionRename({ renameSessionOptimistically, sessionItems, sessionItemsRef, updateSession })

  const sessionMenuActions = useSessionItemMenuActions({
    getSessionExportOptions,
    queueImageCaptureTarget,
    updateSession
  })

  const { creatingSession, requestCreateSessionFromSeed } = useSessionCreation({
    activeSessionIdRef,
    agentById,
    agentsForDisplay,
    onCreateSession,
    onShowMissingAgentSelection,
    requestFileNavigation,
    sessionItemsRef
  })
  const {
    deletingWorkspace,
    handleWorkspaceDeleted,
    setDeletingWorkspace,
    editingWorkspaceGroup,
    handleDeleteWorkdirGroup,
    handleOpenWorkdirGroup,
    handleStartEditWorkdirGroup,
    handleUpdateWorkdirGroup,
    isUpdatingWorkspace,
    setEditingWorkspaceGroup
  } = useWorkdirGroupHandlers({
    activeSessionId,
    refetchWorkspaces,
    reload,
    sessionItems,
    setActiveSessionId,
    workdirDisplay,
    workspaces: workspaceRows
  })
  const closeConversationTabs = useCloseConversationTabs()
  const invalidate = useInvalidateCache()
  const [deletingAgentId, setDeletingAgentId] = useState<string | null>(null)
  const { trigger: reorderWorkspace } = useMutation('PATCH', '/agent-workspaces/:id/order')
  const { trigger: reorderAgent } = useMutation('PATCH', '/agents/:id/order', { refresh: ['/agents'] })
  // Pinned order lives in `pin.orderKey`, not on the session row, so a pinned move
  // goes through `/pins` — and the server's two-section cursor means it also
  // reshuffles `/agent-sessions` pages.
  const { trigger: reorderPin } = useMutation('PATCH', '/pins/:id/order', {
    refresh: ['/pins', '/agent-sessions']
  })

  const [depsRef] = useState<{ current: SessionsActionDeps }>(() => ({
    current: {
      activeSessionIdRef,
      agentById,
      agentByIdRef,
      agentDragReady,
      agentPermanentDeleteLockRef,
      agentPinnedIdSet,
      agents,
      agentsForDisplay,
      assistantIconType,
      boundTasks,
      closeConversationTabs,
      conversationNav,
      createSessionGroup,
      customGroupDragReady,
      deleteSession,
      deleteSessionGroup,
      deleteSessionWithOutcome,
      deleteTask,
      deletingAgentId,
      deletingWorkspace,
      displayMode,
      handleDeleteWorkdirGroup,
      handleOpenWorkdirGroup,
      handleStartEditWorkdirGroup,
      headerCreateSessionSeed,
      invalidate,
      isAgentPinActionDisabled,
      isFullyLoaded,
      isUpdatingWorkspace,
      isWorkspacePinActionDisabled,
      modeDragReady,
      moveSession,
      onActiveAgentDeleted,
      onLocalPermanentDeletePendingChange,
      optimisticMove,
      orderedSessionGroups,
      pendingGroupSessionId,
      permanentDeleteLockRef,
      permanentDeleteShortcut,
      pinIdBySessionId,
      pinnedGroupIds,
      readSessionListItems,
      refetchAgents,
      refetchSessionGroups,
      refetchWorkspaces,
      regularItemDragReady,
      reload,
      renamingSessionGroup,
      reorderAgent,
      reorderPin,
      reorderSession,
      reorderSessionGroup,
      reorderWorkspace,
      requestCreateSessionFromSeed,
      requestFileNavigation,
      restoreSession,
      sessionGroupBy,
      sessionGroupById,
      sessionItems,
      sessionItemsRef,
      sessionListViewOptions,
      setActiveSessionId,
      setAssistantIconType,
      setControlledActiveSessionId,
      setCreateGroupDialogOpen,
      setDeletingAgentId,
      setDeletingSessionId,
      setEditDialogTarget,
      setOptimisticAgentOrderIds,
      setOptimisticMove,
      setOptimisticSessionGroupOrderIds,
      setOptimisticWorkspaceOrderIds,
      setPendingGroupSessionId,
      setRenamingSessionGroup,
      setSidebarShortcutPinned,
      sidebarAgentFavoriteIdSet,
      sidebarAvailable,
      sidebarSessionFavoriteIdSet,
      t,
      toggleAgentPin,
      togglePinRef,
      toggleWorkspacePin,
      updateSession,
      updateSessionGroup,
      withOptimisticNames,
      workdirDisplay,
      workdirDragReady,
      workspaceRowsForDisplay
    }
  }))
  useLayoutEffect(() => {
    depsRef.current = {
      activeSessionIdRef,
      agentById,
      agentByIdRef,
      agentDragReady,
      agentPermanentDeleteLockRef,
      agentPinnedIdSet,
      agents,
      agentsForDisplay,
      assistantIconType,
      boundTasks,
      closeConversationTabs,
      conversationNav,
      createSessionGroup,
      customGroupDragReady,
      deleteSession,
      deleteSessionGroup,
      deleteSessionWithOutcome,
      deleteTask,
      deletingAgentId,
      deletingWorkspace,
      displayMode,
      handleDeleteWorkdirGroup,
      handleOpenWorkdirGroup,
      handleStartEditWorkdirGroup,
      headerCreateSessionSeed,
      invalidate,
      isAgentPinActionDisabled,
      isFullyLoaded,
      isUpdatingWorkspace,
      isWorkspacePinActionDisabled,
      modeDragReady,
      moveSession,
      onActiveAgentDeleted,
      onLocalPermanentDeletePendingChange,
      optimisticMove,
      orderedSessionGroups,
      pendingGroupSessionId,
      permanentDeleteLockRef,
      permanentDeleteShortcut,
      pinIdBySessionId,
      pinnedGroupIds,
      readSessionListItems,
      refetchAgents,
      refetchSessionGroups,
      refetchWorkspaces,
      regularItemDragReady,
      reload,
      renamingSessionGroup,
      reorderAgent,
      reorderPin,
      reorderSession,
      reorderSessionGroup,
      reorderWorkspace,
      requestCreateSessionFromSeed,
      requestFileNavigation,
      restoreSession,
      sessionGroupBy,
      sessionGroupById,
      sessionItems,
      sessionItemsRef,
      sessionListViewOptions,
      setActiveSessionId,
      setAssistantIconType,
      setControlledActiveSessionId,
      setCreateGroupDialogOpen,
      setDeletingAgentId,
      setDeletingSessionId,
      setEditDialogTarget,
      setOptimisticAgentOrderIds,
      setOptimisticMove,
      setOptimisticSessionGroupOrderIds,
      setOptimisticWorkspaceOrderIds,
      setPendingGroupSessionId,
      setRenamingSessionGroup,
      setSidebarShortcutPinned,
      sidebarAgentFavoriteIdSet,
      sidebarAvailable,
      sidebarSessionFavoriteIdSet,
      t,
      toggleAgentPin,
      togglePinRef,
      toggleWorkspacePin,
      updateSession,
      updateSessionGroup,
      withOptimisticNames,
      workdirDisplay,
      workdirDragReady,
      workspaceRowsForDisplay
    }
  }, [
    depsRef,
    agentById,
    agentDragReady,
    agentPinnedIdSet,
    agents,
    agentsForDisplay,
    assistantIconType,
    boundTasks,
    closeConversationTabs,
    conversationNav,
    createSessionGroup,
    customGroupDragReady,
    deleteSession,
    deleteSessionGroup,
    deleteSessionWithOutcome,
    deleteTask,
    deletingAgentId,
    deletingWorkspace,
    displayMode,
    handleDeleteWorkdirGroup,
    handleOpenWorkdirGroup,
    handleStartEditWorkdirGroup,
    headerCreateSessionSeed,
    invalidate,
    isAgentPinActionDisabled,
    isFullyLoaded,
    isUpdatingWorkspace,
    isWorkspacePinActionDisabled,
    modeDragReady,
    moveSession,
    onActiveAgentDeleted,
    onLocalPermanentDeletePendingChange,
    optimisticMove,
    orderedSessionGroups,
    pendingGroupSessionId,
    permanentDeleteShortcut,
    pinIdBySessionId,
    pinnedGroupIds,
    readSessionListItems,
    refetchAgents,
    refetchSessionGroups,
    refetchWorkspaces,
    regularItemDragReady,
    reload,
    renamingSessionGroup,
    reorderAgent,
    reorderPin,
    reorderSession,
    reorderSessionGroup,
    reorderWorkspace,
    requestCreateSessionFromSeed,
    requestFileNavigation,
    restoreSession,
    sessionGroupBy,
    sessionGroupById,
    sessionItems,
    sessionListViewOptions,
    setActiveSessionId,
    setAssistantIconType,
    setControlledActiveSessionId,
    setSidebarShortcutPinned,
    sidebarAgentFavoriteIdSet,
    sidebarAvailable,
    sidebarSessionFavoriteIdSet,
    t,
    toggleAgentPin,
    toggleWorkspacePin,
    updateSession,
    updateSessionGroup,
    withOptimisticNames,
    workdirDisplay,
    workdirDragReady,
    workspaceRowsForDisplay
  ])
  const [actions] = useState(() => createSessionsActions(depsRef))
  const {
    canDropSessionGroup,
    canDropSessionItem,
    getGroupHeaderContextMenu,
    handleArchiveSessions,
    handleCreateSessionGroup,
    handleDeleteAgent,
    handleDeleteSession,
    handleDeleteSessionGroup,
    handleHeaderCreateSession,
    handleMoveSessionToCustomGroup,
    handleOpenCreateGroupDialog,
    handlePermanentDeleteAgent,
    handleRenameSessionGroup,
    handleRetry,
    handleSelectSession,
    handleSessionReorder,
    handleToggleAgentPin,
    handleToggleAgentSidebar,
    handleToggleSessionDone,
    handleToggleSessionPin,
    handleToggleSessionSidebar,
    handleToggleWorkspacePin,
    openAgentEditor,
    openPermanentDelete,
    openSessionInNewTab,
    openSessionInNewWindow
  } = actions

  // Pinned rows now drag: a pinned task's position is the one thing a user could
  // not choose before. They stay inside the pinned set — crossing the pinned
  // boundary would silently pin or unpin, which only the star button should do.
  const canDragSessionItem = useCallback(
    ({ group, item }: { group: ResourceListGroup; item: SessionListItem }) =>
      item.pinned
        ? modeDragReady
        : isSessionCustomGroupId(group.id) || orderedSessionGroups.length > 0
          ? modeDragReady
          : regularItemDragReady,
    [modeDragReady, orderedSessionGroups.length, regularItemDragReady]
  )

  const canDragSessionGroup = useCallback(
    (group: ResourceListGroup) => {
      const customGroupId = getCustomGroupIdFromSessionGroupId(group.id)
      if (customGroupId) {
        return customGroupDragReady && sessionGroupById.has(customGroupId)
      }

      if (displayMode === 'agent') {
        const agentId = getAgentIdFromSessionGroupId(group.id)
        return agentDragReady && !!agentId && agentById.has(agentId)
      }

      return workdirDragReady && workdirDisplay.workspaceIdByGroupId.has(group.id)
    },
    [agentById, agentDragReady, customGroupDragReady, displayMode, sessionGroupById, workdirDragReady, workdirDisplay]
  )

  const getGroupHeaderClickBehavior = useCallback(
    (group: ResourceListGroup) => {
      if (isSessionCustomGroupId(group.id)) return 'toggle'
      return displayMode === 'agent' && group.id !== SESSION_PINNED_GROUP_ID ? 'select-first-then-toggle' : 'toggle'
    },
    [displayMode]
  )
  const [defaultModelId] = usePreference('chat.default_model_id')
  const getGroupHeaderAction = useCallback(
    (group: ResourceListGroup) => {
      if (group.id === SESSION_PINNED_GROUP_ID) return null

      const customGroupId = getCustomGroupIdFromSessionGroupId(group.id)
      if (customGroupId) {
        const customGroup = sessionGroupById.get(customGroupId)
        if (!customGroup) return null
        return (
          <CustomGroupHeaderMoreMenu
            group={{ id: customGroup.id, name: customGroup.name }}
            onDelete={handleDeleteSessionGroup}
            onRename={setRenamingSessionGroup}
            t={t}
          />
        )
      }

      if (displayMode === 'time' || displayMode === 'status') return null

      const agentGroupId = displayMode === 'agent' ? getAgentIdFromSessionGroupId(group.id) : undefined
      const workspaceId = displayMode === 'workdir' ? workdirDisplay.workspaceIdByGroupId.get(group.id) : undefined
      const workdirPath =
        displayMode === 'workdir'
          ? (workdirDisplay.pathByGroupId.get(group.id) ?? getWorkdirPathFromSessionGroupId(group.id))
          : undefined
      const createSessionSeed = agentGroupId
        ? { agentId: agentGroupId }
        : (createSessionSeedIndex.byGroupId.get(group.id) ??
          (workspaceId
            ? {
                agentId: agentsForDisplay[0]?.id ?? null,
                workspace: { type: AGENT_WORKSPACE_TYPE.USER, workspaceId }
              }
            : null))
      const canCreateSession =
        group.id !== SESSION_UNKNOWN_AGENT_GROUP_ID &&
        createSessionSeed !== null &&
        !!(onCreateSession || onShowMissingAgentSelection)
      const canManageAgentGroup = !!agentGroupId && agentById.has(agentGroupId)

      if (!canCreateSession && !workdirPath && !canManageAgentGroup) return null

      return (
        <>
          {canManageAgentGroup && agentGroupId && (
            <AgentGroupMoreMenu
              agentId={agentGroupId}
              isLocalAgent={isBaseLocalAgent(agentById.get(agentGroupId))}
              assistantIconType={assistantIconType}
              deleteAgentDisabled={deletingAgentId !== null}
              deleteSessionsOnly={isProtectedBuiltinAgentRole(agentById.get(agentGroupId)?.configuration?.builtin_role)}
              pinDisabled={isAgentPinActionDisabled}
              pinned={agentPinnedIdSet.has(agentGroupId)}
              onArchiveSessions={handleArchiveSessions}
              onDeleteAgent={handleDeleteAgent}
              onPermanentDeleteAgent={
                checkAgentGroupPermanentDeleteEligible(
                  agentGroupId,
                  deletingAgentId,
                  agentPermanentDeleteLockRef.current,
                  agentById
                )
                  ? handlePermanentDeleteAgent
                  : undefined
              }
              permanentDeleteShortcut={permanentDeleteShortcut}
              onEdit={openAgentEditor}
              onSetAgentIconType={setAssistantIconType}
              onTogglePin={handleToggleAgentPin}
              onToggleSidebar={handleToggleAgentSidebar}
              sidebarPinned={sidebarAgentFavoriteIdSet.has(agentGroupId)}
            />
          )}
          {workdirPath && (
            <WorkdirGroupMoreMenu
              canPin={!!workspaceId}
              pinned={pinnedGroupIds.has(group.id)}
              pinDisabled={isWorkspacePinActionDisabled}
              onTogglePin={handleToggleWorkspacePin}
              canDelete={!!workspaceId}
              canRename={!!workspaceId}
              deleteDisabled={!!deletingWorkspace}
              group={group}
              renameDisabled={isUpdatingWorkspace}
              workdirPath={workdirPath}
              onDelete={handleDeleteWorkdirGroup}
              onOpen={handleOpenWorkdirGroup}
              onRename={handleStartEditWorkdirGroup}
            />
          )}
          {canCreateSession && (
            <ResourceList.GroupHeaderActionButton
              type="button"
              aria-label={t('agent.session.new')}
              disabled={creatingSession}
              onClick={(event) => {
                event.stopPropagation()
                requestCreateSessionFromSeed(createSessionSeed)
              }}>
              <NewConversationIcon className="block" />
            </ResourceList.GroupHeaderActionButton>
          )}
        </>
      )
    },
    [
      agentById,
      agentPinnedIdSet,
      agentsForDisplay,
      assistantIconType,
      creatingSession,
      deletingAgentId,
      deletingWorkspace,
      displayMode,
      createSessionSeedIndex,
      handleArchiveSessions,
      handleDeleteAgent,
      handleDeleteSessionGroup,
      handlePermanentDeleteAgent,
      handleToggleAgentPin,
      handleToggleAgentSidebar,
      handleDeleteWorkdirGroup,
      handleOpenWorkdirGroup,
      handleStartEditWorkdirGroup,
      handleToggleWorkspacePin,
      isWorkspacePinActionDisabled,
      pinnedGroupIds,
      isAgentPinActionDisabled,
      isUpdatingWorkspace,
      openAgentEditor,
      onCreateSession,
      onShowMissingAgentSelection,
      permanentDeleteShortcut,
      requestCreateSessionFromSeed,
      sessionGroupById,
      setAssistantIconType,
      sidebarAgentFavoriteIdSet,
      t,
      workdirDisplay
    ]
  )

  const getSectionHeaderAction = useCallback(
    (section: ResourceListSection) => {
      if (section.id === SESSION_WORKDIR_SECTION_ID) {
        return (
          <ResourceList.GroupHeaderActionButton
            type="button"
            aria-label={t('agent.workspace.create.title')}
            onClick={(event) => {
              event.stopPropagation()
              setCreateWorkspaceDialogOpen(true)
            }}>
            <Plus />
          </ResourceList.GroupHeaderActionButton>
        )
      }

      if (section.id !== SESSION_NO_PROJECT_SECTION_ID) return null

      const createSessionSeed = createSessionSeedIndex.byGroupId.get(SESSION_NO_PROJECT_GROUP_ID) ?? null
      const canCreateSession = !!createSessionSeed?.agentId && agentById.has(createSessionSeed.agentId)
      if (!canCreateSession) return null

      return (
        <ResourceList.GroupHeaderActionButton
          type="button"
          aria-label={t('agent.session.new')}
          disabled={creatingSession}
          onClick={(event) => {
            event.stopPropagation()
            requestCreateSessionFromSeed(createSessionSeed)
          }}>
          <NewConversationIcon className="block" />
        </ResourceList.GroupHeaderActionButton>
      )
    },
    [agentById, createSessionSeedIndex, creatingSession, requestCreateSessionFromSeed, t]
  )

  const getGroupHeaderLabelSuffix = useCallback(
    (group: ResourceListGroup) => {
      if (displayMode !== 'agent') return null
      const agentId = getAgentIdFromSessionGroupId(group.id)
      if (!agentId || agentById.get(agentId)?.type !== 'local') return null
      return (
        <Monitor
          size={12}
          className="shrink-0 text-foreground-tertiary"
          role="img"
          aria-label={t('local_agents.badge')}
        />
      )
    },
    [agentById, displayMode, t]
  )

  const getGroupHeaderIcon = useCallback(
    (group: ResourceListGroup, context: { collapsed: boolean }) => {
      if (group.id === SESSION_PINNED_GROUP_ID || isSessionCustomGroupId(group.id)) return undefined

      if (displayMode === 'workdir') {
        if (group.id === SESSION_NO_WORKDIR_GROUP_ID || group.id === SESSION_NO_PROJECT_GROUP_ID) return null
        // Open vs closed is the group's state, not a hover affordance — swapping it under the pointer
        // said "expanded" about a collapsed folder. The chevron is what answers "can I open this".
        return <WorkspaceIcon icon={workdirDisplay.iconByGroupId.get(group.id)} open={!context.collapsed} size={16} />
      }

      if (displayMode !== 'agent') return undefined
      if (group.id === SESSION_UNKNOWN_AGENT_GROUP_ID) return null

      const agentId = getAgentIdFromSessionGroupId(group.id)
      const agent = agentId ? agentById.get(agentId) : undefined
      return renderAgentEntityIcon(assistantIconType, agent, defaultModelId)
    },
    [agentById, assistantIconType, defaultModelId, displayMode, workdirDisplay.iconByGroupId]
  )

  const isGroupHeaderIconVisible = useCallback(
    (group: ResourceListGroup) => {
      if (group.id === SESSION_PINNED_GROUP_ID || isSessionCustomGroupId(group.id)) return false

      if (displayMode === 'workdir') {
        return group.id !== SESSION_NO_WORKDIR_GROUP_ID && group.id !== SESSION_NO_PROJECT_GROUP_ID
      }

      return displayMode === 'agent' && group.id !== SESSION_UNKNOWN_AGENT_GROUP_ID && assistantIconType !== 'none'
    },
    [assistantIconType, displayMode]
  )

  // Only the pseudo-group gets a tooltip: it needs explaining. Real agent rows don't — a hint about
  // dragging fired on every hover, covering the row next to it to say something you find by trying.
  const getGroupHeaderTooltip = useCallback(
    (group: ResourceListGroup) => {
      if (displayMode !== 'agent') return undefined
      return group.id === SESSION_UNKNOWN_AGENT_GROUP_ID ? t('agent.session.group.unknown_agent_tip') : undefined
    },
    [displayMode, t]
  )

  const hasGroupHeaderContextMenu = useCallback(
    (group: ResourceListGroup) => {
      if (group.id === SESSION_PINNED_GROUP_ID) return false
      const customGroupId = getCustomGroupIdFromSessionGroupId(group.id)
      if (customGroupId) return sessionGroupById.has(customGroupId)
      if (displayMode === 'agent') {
        const agentId = getAgentIdFromSessionGroupId(group.id)
        return Boolean(agentId && agentById.has(agentId))
      }
      if (displayMode !== 'workdir') return false
      const workdirPath = workdirDisplay.pathByGroupId.get(group.id) ?? getWorkdirPathFromSessionGroupId(group.id)
      return Boolean(workdirPath)
    },
    [agentById, displayMode, sessionGroupById, workdirDisplay]
  )

  const listError =
    error ?? (displayMode === 'agent' ? agentsError : displayMode === 'workdir' ? workspacesError : undefined)
  const historyLoading = isLoadingAll || !isFullyLoaded
  const metadataLoading =
    isSessionPinsLoading ||
    isSessionGroupsLoading ||
    isWorkdirMetadataLoading ||
    (displayMode === 'agent' && isAgentsLoading)
  const listLoading = historyLoading || metadataLoading
  const listValidating = isValidating || isWorkdirMetadataRefreshing
  const visibleGroupedSessions = useMemo(
    () => (metadataLoading ? [] : filteredGroupedSessions),
    [filteredGroupedSessions, metadataLoading]
  )
  const workspaceIds = useMemo(
    () =>
      new Set(
        visibleGroupedSessions
          .filter((session) => session.workspace?.type === 'user')
          .map((session) => session.workspaceId)
      ),
    [visibleGroupedSessions]
  )
  useRetainWorkspaceEnvironmentCatalogs(workspaceIds)
  const listStatus = listError
    ? 'error'
    : listLoading && visibleGroupedSessions.length === 0
      ? 'loading'
      : visibleGroupedSessions.length === 0 && (isRightPanel || orderedSessionGroups.length === 0)
        ? 'empty'
        : 'idle'
  const headerCreateLabel = displayMode === 'agent' ? t('agent.add.title') : t('agent.session.new')
  const headerCreateDisabled =
    displayMode === 'agent' ? !onAddAgent : creatingSession || (!onCreateSession && !onShowMissingAgentSelection)
  const handleHeaderCreate = displayMode === 'agent' ? () => void onAddAgent?.() : handleHeaderCreateSession
  const canSetPanePosition = displayMode === 'agent' || isRightPanel

  return (
    <SessionResourceList<SessionListItem>
      className={className}
      active={dataEnabled}

      key={isRightPanel ? `session-resource-panel:${agentIdFilter ?? 'blank'}` : 'session-resource-left-panel'}
      presentation={presentation}
      items={visibleGroupedSessions}
      status={listStatus}
      selectedId={historyRecordsActive ? null : activeSessionId}
      groupBy={sessionGroupByForDisplay}
      groupSeeds={sessionGroupSeeds}
      sectionBy={sessionSectionBy}
      sectionSeeds={sessionSectionSeeds}
      collapsedState={collapsedSessionState}
      estimateItemSize={hasSessionMetaRow ? estimateSessionTwoLineRowSize : estimateResourceListDefaultRowSize}
      revealRequest={revealRequest}
      defaultGroupVisibleCount={defaultGroupVisibleCount}
      groupLoadStep={Number.POSITIVE_INFINITY}
      getSectionHeaderAction={getSectionHeaderAction}
      getGroupHeaderAction={getGroupHeaderAction}
      hasGroupHeaderContextMenu={hasGroupHeaderContextMenu}
      getGroupHeaderMenu={getGroupHeaderContextMenu}
      getGroupHeaderLabelSuffix={getGroupHeaderLabelSuffix}
      getGroupHeaderIcon={getGroupHeaderIcon}
      isGroupHeaderIconVisible={isGroupHeaderIconVisible}
      getGroupHeaderTooltip={getGroupHeaderTooltip}
      getGroupHeaderKind={getSessionGroupHeaderKind}
      groupHeaderClickBehavior={getGroupHeaderClickBehavior}
      dragCapabilities={{
        groups: (displayMode === 'agent' ? agentDragReady : workdirDragReady) || customGroupDragReady,
        items: itemDragReady,
        itemSameGroup: itemDragReady,
        itemOwnGroupHeaderNoop: itemDragReady && orderedSessionGroups.length > 0,
        itemCrossGroup: itemDragReady && orderedSessionGroups.length > 0
      }}
      canDragGroup={canDragSessionGroup}
      canDropGroup={canDropSessionGroup}
      canDragItem={canDragSessionItem}
      canDropItem={canDropSessionItem}
      groupEmptyLabel={t('agent.session.empty.title')}
      groupShowMoreLabel={isRightPanel ? undefined : t('agent.session.group.show_more')}
      groupCollapseLabel={isRightPanel ? undefined : t('agent.session.group.collapse')}
      onRenameItem={handleRenameSession}
      onGroupHeaderSelectItem={handleSelectSession}
      onReorder={handleSessionReorder}
      onCollapsedStateChange={handleSessionCollapsedStateChange}
      onDeletePermanently={(item) => openPermanentDelete(item.id)}
      isPermanentDeleteEligible={(item) =>
        !item.pinned && item.id !== deletingSessionId && !isAgentSessionBusy(item.id)
      }
      onGroupHeaderDeletePermanently={(group) => {
        const agentId = getAgentIdFromSessionGroupId(group.id)
        if (
          !agentId ||
          !checkAgentGroupPermanentDeleteEligible(
            agentId,
            deletingAgentId,
            agentPermanentDeleteLockRef.current,
            agentById
          )
        )
          return
        return handlePermanentDeleteAgent(agentId)
      }}
      isGroupHeaderPermanentDeleteEligible={(group) =>
        checkAgentGroupPermanentDeleteEligible(
          getAgentIdFromSessionGroupId(group.id),
          deletingAgentId,
          agentPermanentDeleteLockRef.current,
          agentById
        )
      }>
      <ResourceList.Header>
        {isRightPanel ? (
          <div className="flex items-center gap-1 pt-1">
            <ResourceList.Search
              wrapperClassName="min-w-0 flex-1 pt-0"
              aria-label={t('agent.session.search.title')}
              placeholder={t('agent.session.search.placeholder')}
            />
            <SessionListOptionsMenu
              placement="right-panel"
              mode={displayMode}
              hasAgentFilter={Boolean(agentIdFilter)}
            />
          </div>
        ) : (
          <>
            <ResourceList.HeaderItem
              type="button"
              command={displayMode === 'agent' ? undefined : 'topic.create'}
              aria-label={headerCreateLabel}
              disabled={headerCreateDisabled}
              icon={displayMode === 'agent' ? <Plus /> : <NewConversationIcon />}
              label={headerCreateLabel}
              onClick={handleHeaderCreate}
              actions={
                <SessionListOptionsMenu
                  historyRecordsActive={historyRecordsActive}
                  mode={displayMode}
                  onChange={(nextMode) => void setSessionDisplayMode(nextMode)}
                  onCreateGroup={() => handleOpenCreateGroupDialog()}
                  onOpenHistoryRecords={onOpenHistoryRecords}
                  sectionIds={
                    displayMode === 'agent'
                      ? [
                          ...(orderedSessionGroups.length > 0 ? [SESSION_CUSTOM_SECTION_ID] : []),
                          SESSION_AGENT_SECTION_ID
                        ]
                      : displayMode === 'workdir'
                        ? [
                            ...(orderedSessionGroups.length > 0 ? [SESSION_CUSTOM_SECTION_ID] : []),
                            SESSION_WORKDIR_SECTION_ID
                          ]
                        : undefined
                  }
                />
              }
            />
          </>
        )}
      </ResourceList.Header>
      {(refreshError || sessionGroupsError) && (
        <ResourceRefreshErrorBanner onRetry={handleRetry} retrying={listValidating || isSessionGroupsLoading} />
      )}
      <SessionHoverPreviewGroup enabled={dataEnabled}>
        <SessionListBody
          activeSessionId={activeSessionId}
          agentById={agentById}
          agentIconType={assistantIconType}
          channelTypeMap={channelTypeMap}
          customGroupTargets={customGroupTargets}
          defaultModelId={defaultModelId}
          displayMode={displayMode}
          effectiveShow={effectiveShow}
          groupNow={groupNow}
          enabledSidebarBadgeEntries={enabledSidebarBadgeEntries}
          error={listError}
          isDraggable={isDraggableMode}
          isValidating={listValidating}
          listRef={listRef}
          modelNameById={modelNameById}
          onCreateCustomGroup={handleOpenCreateGroupDialog}
          onMoveToCustomGroup={handleMoveSessionToCustomGroup}
          onDeleteSession={handleDeleteSession}
          onDeletePermanently={openPermanentDelete}
          permanentDeleteShortcut={permanentDeleteShortcut}
          deletingSessionId={deletingSessionId}
          onOpenInNewTab={isWindowFrame ? undefined : openSessionInNewTab}
          onOpenInNewWindow={openSessionInNewWindow}
          onOpenRenameDialog={handleOpenRenameSessionDialog}
          onRetry={handleRetry}
          onSetPanePosition={canSetPanePosition ? setResolvedPanePosition : undefined}
          onToggleDone={handleToggleSessionDone}
          onTogglePin={handleToggleSessionPin}
          onToggleSidebar={handleToggleSessionSidebar}
          panePosition={canSetPanePosition ? resolvedPanePosition : undefined}
          sidebarSessionFavoriteIdSet={sidebarSessionFavoriteIdSet}
          sessionMenuActions={sessionMenuActions}
          setActiveSessionId={handleSelectSession}
          sortBy={sessionSort.by}
        />
      </SessionHoverPreviewGroup>
      {(historyLoading || isLoadingMore || hasMore) && visibleGroupedSessions.length > 0 && (
        <div className="shrink-0 px-3 py-2 text-center text-[11px] text-foreground-tertiary">{t('common.loading')}</div>
      )}
      <EditNameDialog
        open={!!renamingSession}
        title={t('agent.session.edit.title')}
        initialName={renamingSession?.name ?? ''}
        onSubmit={handleRenameSessionFromDialog}
        onOpenChange={(open) => {
          if (!open) setRenamingSessionId(null)
        }}
      />
      <WorkspaceCreateDialog
        open={createWorkspaceDialogOpen}
        onOpenChange={setCreateWorkspaceDialogOpen}
        onCreated={async () => {
          await refetchWorkspaces()
        }}
      />
      {deletingWorkspace && (
        <WorkspaceDeleteConfirmDialog
          workspace={deletingWorkspace}
          onDeleted={handleWorkspaceDeleted}
          onClose={() => setDeletingWorkspace(null)}
        />
      )}
      <WorkspaceEditDialog
        open={!!editingWorkspaceGroup}
        initialName={editingWorkspaceGroup?.name ?? ''}
        initialIcon={editingWorkspaceGroup?.icon ?? null}
        workspaceId={editingWorkspaceGroup?.workspaceId}
        workspacePath={editingWorkspaceGroup?.path ?? ''}
        onSubmit={handleUpdateWorkdirGroup}
        onOpenPath={handleOpenWorkdirGroup}
        onOpenChange={(open) => {
          if (!open) setEditingWorkspaceGroup(null)
        }}
      />
      <CreateGroupDialog
        open={createGroupDialogOpen}
        isSubmitting={isCreatingSessionGroup}
        onCreate={handleCreateSessionGroup}
        onOpenChange={(open) => {
          setCreateGroupDialogOpen(open)
          if (!open) setPendingGroupSessionId(null)
        }}
      />
      <EditNameDialog
        open={!!renamingSessionGroup}
        title={t('chat.list.custom_groups.rename_title')}
        initialName={renamingSessionGroup?.name ?? ''}
        onSubmit={handleRenameSessionGroup}
        validateName={(trimmedName) =>
          trimmedName.length > GROUP_NAME_MAX_LENGTH
            ? t('common.group.name_max_length', { max: GROUP_NAME_MAX_LENGTH })
            : null
        }
        onOpenChange={(open) => {
          if (!open) setRenamingSessionGroup(null)
        }}
      />
      <ResourceEditDialogHost
        target={editDialogTarget}
        onOpenChange={(open) => {
          if (!open) setEditDialogTarget(null)
        }}
      />
      <Suspense>
        {imageCaptureTargets.map(({ requestId, target: session }) => {
          const activeAgent = session.agentId ? agentById.get(session.agentId) : undefined
          return (
            <AgentSessionImageCaptureHost
              key={requestId}
              activeAgent={activeAgent}
              modelFallback={getAgentModelFallbackSnapshot(activeAgent)}
              session={session}
            />
          )
        })}
      </Suspense>
    </SessionResourceList>
  )
}

export default memo(Sessions)
