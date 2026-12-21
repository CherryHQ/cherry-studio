import { type RefObject, useCallback, useLayoutEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'

import type { AgentSessionSidebarBadgeSlotContribution } from '@cherrystudio/plugin-sdk/ui/agent'
import { Button } from '@cherrystudio/ui'
import type { SessionCustomGroupTarget } from '@renderer/components/chat/actions/sessionItemActions'
import { ResourceList, useResourceListActions, useResourceListView } from '@renderer/components/chat/resourceList/base'
import { useConversationListShortcuts } from '@renderer/components/chat/resourceList/useConversationListShortcuts'
import { useTaskConversations } from '@renderer/hooks/agent/useTaskRuns'
import type { RegisteredExtension } from '@renderer/services/plugins/uiContributions'
import {
  type AgentSessionDisplayMode,
  isSystemWorkspaceSession,
  type SessionListItem
} from '@renderer/utils/chat/sessionListHelpers'
import { type EffectiveSessionShow, resolveSessionDisplayModelLabel } from '@renderer/utils/chat/sessionShowHelpers'
import { formatErrorMessage } from '@renderer/utils/error'
import { pickNeighbourAfterRemoval } from '@renderer/utils/resourceEntity'
import type { AgentEntity } from '@shared/data/api/schemas/agents'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import type { AssistantIconType, TopicTabPosition } from '@shared/data/preference/preferenceTypes'
import type { ConversationListSortBy } from '@shared/data/types/conversationList'

import SessionItem, { type SessionItemMenuActions } from './SessionItem'

interface SessionListBodyProps {
  activeSessionId: string | null
  agentById?: ReadonlyMap<string, AgentEntity>
  agentIconType?: AssistantIconType
  channelTypeMap: Record<string, string>
  customGroupTargets?: readonly SessionCustomGroupTarget[]
  defaultModelId?: string | null
  displayMode: AgentSessionDisplayMode
  effectiveShow?: EffectiveSessionShow
  enabledSidebarBadgeEntries?: readonly RegisteredExtension<AgentSessionSidebarBadgeSlotContribution>[]
  error?: unknown
  isDraggable: boolean
  isValidating: boolean
  listRef: RefObject<HTMLDivElement | null>
  modelNameById?: ReadonlyMap<string, string>
  onCreateCustomGroup?: (session: AgentSessionEntity) => void
  onMoveToCustomGroup?: (session: AgentSessionEntity, groupId: string | null) => void | Promise<void>
  onDeleteSession: (id: string) => Promise<void>
  onDeletePermanently: (id: string) => Promise<void>
  permanentDeleteShortcut: string
  deletingSessionId: string | null
  onOpenInNewTab?: (session: AgentSessionEntity) => void
  onOpenInNewWindow?: (session: AgentSessionEntity) => void
  onOpenRenameDialog: (session: AgentSessionEntity) => void
  onRetry: () => Promise<unknown>
  onSetPanePosition?: (position: TopicTabPosition) => void | Promise<void>
  onToggleDone?: (session: AgentSessionEntity, completed: boolean) => Promise<AgentSessionEntity | undefined>
  onTogglePin: (id: string) => void | Promise<unknown>
  onToggleSidebar: (session: AgentSessionEntity) => void
  panePosition?: TopicTabPosition
  sidebarSessionFavoriteIdSet: ReadonlySet<string>
  sessionMenuActions: SessionItemMenuActions
  setActiveSessionId: (id: string | null) => void
  sortBy?: ConversationListSortBy
}

export function SessionListBody({
  activeSessionId,
  agentById,
  agentIconType,
  channelTypeMap,
  customGroupTargets,
  defaultModelId,
  displayMode,
  effectiveShow,
  enabledSidebarBadgeEntries,
  error,
  isDraggable,
  isValidating,
  listRef,
  modelNameById,
  onCreateCustomGroup,
  onMoveToCustomGroup,
  onDeleteSession,
  onDeletePermanently,
  permanentDeleteShortcut,
  deletingSessionId,
  onOpenInNewTab,
  onOpenInNewWindow,
  onOpenRenameDialog,
  onRetry,
  onSetPanePosition,
  onToggleDone,
  onTogglePin,
  onToggleSidebar,
  panePosition,
  sidebarSessionFavoriteIdSet,
  sessionMenuActions,
  setActiveSessionId,
  sortBy
}: SessionListBodyProps) {
  const { t } = useTranslation()
  const actions = useResourceListActions()
  const { visibleItems } = useResourceListView<SessionListItem>()
  const visibleItemsRef = useRef(visibleItems)
  const completionFocus = useRef<{ session: AgentSessionEntity; items: SessionListItem[] } | null>(null)

  const toggleDone = useCallback(
    async (session: AgentSessionEntity, completed: boolean) => {
      const pending =
        displayMode === 'status' && listRef.current?.contains(document.activeElement)
          ? { session, items: visibleItemsRef.current }
          : null
      completionFocus.current = pending
      if (!(await onToggleDone?.(session, completed)) && completionFocus.current === pending) {
        completionFocus.current = null
      }
    },
    [displayMode, listRef, onToggleDone]
  )

  useLayoutEffect(() => {
    visibleItemsRef.current = visibleItems
    const pending = completionFocus.current
    const listbox = listRef.current
    if (!pending || !listbox) return
    const { id, completedAt } = pending.session
    const visibleSession = visibleItems.find((item) => item.id === id)
    if (visibleSession && visibleSession.completedAt === completedAt) return
    completionFocus.current = null
    if (visibleSession || (document.activeElement !== document.body && document.activeElement !== listbox)) return

    // The menu restored focus to the row that just disappeared. Resume navigation from its neighbor.
    const visibleIds = new Set(visibleItems.map((item) => item.id))
    const neighbors = pending.items.filter((item) => item.id === id || visibleIds.has(item.id))
    const next = pickNeighbourAfterRemoval(neighbors, id) ?? visibleItems[0]
    actions.setActiveItem(next?.id ?? null)
    listbox.focus()
  }, [actions, listRef, visibleItems])

  const openSession = useCallback((session: SessionListItem) => setActiveSessionId(session.id), [setActiveSessionId])
  const shortcutHints = useConversationListShortcuts(openSession)
  const taskConversations = useTaskConversations()
  const showAgentAvatar = effectiveShow ? effectiveShow.agentAvatar : displayMode !== 'agent'
  const showTime = effectiveShow?.time ?? false
  const showProject = effectiveShow?.project ?? false
  const showModel = effectiveShow?.model ?? false

  const renderItem = useCallback(
    (session: SessionListItem) => {
      const agent = session.agentId ? agentById?.get(session.agentId) : undefined
      const modelLabel = showModel
        ? resolveSessionDisplayModelLabel(session, agent, modelNameById, defaultModelId)
        : null
      const timeValue = showTime ? (sortBy === 'createdAt' ? session.createdAt : session.lastActivityAt) : undefined

      return (
        <SessionItem
          key={session.id}
          session={session}
          agent={showAgentAvatar ? agent : undefined}
          agentIconType={showAgentAvatar ? agentIconType : undefined}
          defaultModelId={showAgentAvatar ? defaultModelId : undefined}
          showAgentAvatar={showAgentAvatar}
          showProject={showProject}
          showTime={showTime}
          showModel={showModel}
          modelLabel={modelLabel}
          timeValue={timeValue}
          sidebarBadgeEntries={enabledSidebarBadgeEntries}
          shortcutHint={shortcutHints.get(session.id)}
          active={session.id === activeSessionId}
          channelType={channelTypeMap[session.id]}
          customGroupTargets={customGroupTargets}
          pinned={session.pinned}
          reserveLeadingIconSlot={
            !session.pinned &&
            !session.groupId &&
            (displayMode === 'agent' || (displayMode === 'workdir' && !isSystemWorkspaceSession(session)))
          }
          onCreateCustomGroup={onCreateCustomGroup}
          onMoveToCustomGroup={onMoveToCustomGroup}
          onToggleDone={onToggleDone && toggleDone}
          onTogglePin={onTogglePin}
          onToggleSidebar={onToggleSidebar}
          onDelete={onDeleteSession}
          onDeletePermanently={onDeletePermanently}
          permanentDeleteShortcut={permanentDeleteShortcut}
          isDeleting={deletingSessionId === session.id}
          onOpenInNewTab={onOpenInNewTab}
          onOpenInNewWindow={onOpenInNewWindow}
          onOpenRenameDialog={onOpenRenameDialog}
          onSetPanePosition={onSetPanePosition}
          panePosition={panePosition}
          sidebarPinned={sidebarSessionFavoriteIdSet.has(session.id)}
          onPress={setActiveSessionId}
          sessionMenuActions={sessionMenuActions}
          taskConversations={taskConversations.get(session.id)}
        />
      )
    },
    [
      activeSessionId,
      agentById,
      agentIconType,
      channelTypeMap,
      customGroupTargets,
      defaultModelId,
      deletingSessionId,
      displayMode,
      enabledSidebarBadgeEntries,
      modelNameById,
      onCreateCustomGroup,
      onDeletePermanently,
      onDeleteSession,
      onMoveToCustomGroup,
      permanentDeleteShortcut,
      onOpenInNewTab,
      onOpenInNewWindow,
      onOpenRenameDialog,
      onSetPanePosition,
      onToggleDone,
      onTogglePin,
      onToggleSidebar,
      panePosition,
      showAgentAvatar,
      showModel,
      showProject,
      showTime,
      sidebarSessionFavoriteIdSet,
      sessionMenuActions,
      setActiveSessionId,
      shortcutHints,
      sortBy,
      taskConversations,
      toggleDone
    ]
  )

  return (
    <ResourceList.Body<SessionListItem>
      listRef={listRef}
      draggable={isDraggable}
      errorFallback={
        <ResourceList.ErrorState>
          <div className="flex flex-col gap-2">
            <div className="font-medium text-destructive">{t('agent.session.get.error.failed')}</div>
            <div className="text-muted-foreground">{formatErrorMessage(error)}</div>
            <Button
              size="sm"
              variant="outline"
              className="w-fit"
              onClick={() => void onRetry()}
              disabled={isValidating}>
              {t('common.retry')}
            </Button>
          </div>
        </ResourceList.ErrorState>
      }
      emptyFallback={
        <div className="text-muted-foreground mx-auto flex h-full w-full max-w-sm items-center justify-center px-5 py-10 text-center text-xs break-words">
          {t('agent.session.empty.title')}
        </div>
      }
      renderItem={renderItem}
    />
  )
}
