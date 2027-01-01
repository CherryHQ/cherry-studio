import { Clock3 } from 'lucide-react'
import type { MouseEvent } from 'react'
import { memo, useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import type { AgentSessionScope } from '@cherrystudio/protocol/domain/agent-session'
import { Checkbox, Kbd, Tooltip } from '@cherrystudio/ui'
import { menuEntries } from '@renderer/components/chat/actions/bindMenu'
import {
  CONVERSATION_ROW_MENU_CLASS_NAME,
  ConversationRowPopupMenu,
  ResourceListActionContextMenu
} from '@renderer/components/chat/actions/ResourceListActionContextMenu'
import type {
  SessionActionContext,
  SessionCustomGroupTarget,
  SessionItemMenuActions
} from '@renderer/components/chat/actions/sessionItemActions'
import {
  resolveSessionCommand,
  resolveSessionMenuActions,
  sessionCommandIds
} from '@renderer/components/chat/actions/sessionItemActions'
import { useCommandView } from '@renderer/components/chat/actions/useCommandView'
import {
  ConversationRowStatus,
  renderAgentEntityIcon,
  ResourceList,
  supportsAgentAvatarState,
  useResourceListActions,
  useResourceListRowState
} from '@renderer/components/chat/resourceList/base'
import { SessionHoverPreview } from '@renderer/components/chat/resourceList/SessionHoverPreview'
import { OverflowTitle } from '@renderer/components/OverflowTitle'
import { AgentSessionSidebarBadgeSlots } from '@renderer/components/plugins/AgentSessionSidebarBadgeSlots'
import { WorkspaceIcon } from '@renderer/components/resourceCatalog/WorkspaceIcon'
import { useAgentSessionBackgroundTasks } from '@renderer/hooks/agent/useAgentSessionBackgroundTasks'
import { useAgentSessionReadiness } from '@renderer/hooks/agent/useAgentSessionReadiness'
import { useAgentSessionStreamTopic } from '@renderer/hooks/agent/useAgentSessionStreamTopic'
import type { TaskConversation } from '@renderer/hooks/agent/useTaskRuns'
import { useTopicRenameState } from '@renderer/hooks/chat/useTopicRenameState'
import { useTopicStreamStatus } from '@renderer/hooks/useTopicStreamStatus'
import type { RegisteredExtension } from '@renderer/services/plugins/uiContributions'
import { getAgentColorStyle } from '@renderer/utils/agentColor'
import type { AgentSessionSidebarBadgeSlotContribution } from '@renderer/utils/agentPluginSlots'
import { getChannelTypeIcon } from '@renderer/utils/agentSession'
import { getPrimarySessionWorkdir, isSystemWorkspaceSession } from '@renderer/utils/chat/sessionListHelpers'
import { cn } from '@renderer/utils/style'
import { formatRelativeTime } from '@renderer/utils/time'
import { getAgentBackgroundActivity } from '@shared/ai/agentSessionBackgroundTasks'
import { isPendingApprovalReadiness } from '@shared/ai/agentSessionReadiness'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import { classifyTurn } from '@shared/ai/transport'
import { type AgentSessionEntity, getSessionWorkingDirectory } from '@shared/data/api/schemas/agentSessions'
import type { AssistantIconType, TopicTabPosition } from '@shared/data/preference/preferenceTypes'

import { useForkTargets } from '../../contributions/forkTargets'
import { resolvePluginWorkspaceScope } from '../../pluginWorkspaceScope'
import { TaskConversationStatus } from '../ScheduledTaskConversation'

const SESSION_AGENT_ICON_SIZE = 16
const EMPTY_SIDEBAR_BADGE_ENTRIES: readonly RegisteredExtension<AgentSessionSidebarBadgeSlotContribution>[] = []
const HIDE_FOR_ROW_ACTIONS_CLASS =
  'group-hover:hidden group-has-[[data-slot=hover-card-trigger][data-state=open]]:hidden group-has-[[data-resource-list-item-actions]:focus-within]:hidden group-has-[[data-resource-list-item-actions][data-active=true]]:hidden no-hover:flex!'

function getWorkspacePathLabel(workspacePath: string): string {
  const trimmed = workspacePath.replace(/[\\/]+$/, '')
  const parts = trimmed.split(/[\\/]/)
  return parts[parts.length - 1] || workspacePath
}

function formatSessionTime(value: string, language: string, today?: number): string {
  const date = new Date(value)
  const reference = today === undefined ? undefined : new Date(today)
  const showDate = date.toDateString() !== reference?.toDateString()
  return date.toLocaleString(language, {
    year: date.getFullYear() !== reference?.getFullYear() ? 'numeric' : undefined,
    month: showDate ? 'numeric' : undefined,
    day: showDate ? 'numeric' : undefined,
    hour: 'numeric',
    minute: '2-digit'
  })
}

interface SessionItemProps {
  shortcutHint?: string
  active?: boolean
  agent?: Parameters<typeof renderAgentEntityIcon>[1]
  agentIconType?: AssistantIconType
  channelType?: string
  /** Selection affordances are opt-in: a row rendered outside a selecting list has neither. */
  isSelected?: boolean
  isSelectionMode?: boolean
  customGroupTargets?: readonly SessionCustomGroupTarget[]
  defaultModelId?: string | null
  onCreateCustomGroup?: (session: AgentSessionEntity) => void
  onMoveToCustomGroup?: (session: AgentSessionEntity, groupId: string | null) => void | Promise<void>
  onDelete: (id: string) => void | Promise<void>
  onDeletePermanently?: (id: string) => void | Promise<void>
  permanentDeleteShortcut?: string
  isDeleting?: boolean
  onOpenInNewTab?: (session: AgentSessionEntity) => void
  onOpenInNewWindow?: (session: AgentSessionEntity) => void
  onOpenRenameDialog: (session: AgentSessionEntity) => void
  onPress: (id: string) => void
  onSetPanePosition?: (position: TopicTabPosition) => void | Promise<void>
  onToggleDone?: (session: AgentSessionEntity, completed: boolean) => void | Promise<void>
  onTogglePin?: (id: string) => void | Promise<unknown>
  onToggleSelection?: (sessionId: string, selected: boolean) => void
  onToggleSidebar?: (session: AgentSessionEntity) => void
  panePosition?: TopicTabPosition
  pinned?: boolean
  reserveLeadingIconSlot?: boolean
  showAgentAvatar?: boolean
  showProject?: boolean
  showTime?: boolean
  timeGroupDay?: number
  showModel?: boolean
  modelLabel?: string | null
  timeValue?: string
  sidebarBadgeEntries?: readonly RegisteredExtension<AgentSessionSidebarBadgeSlotContribution>[]
  sidebarPinned?: boolean
  session: AgentSessionEntity
  sessionMenuActions: SessionItemMenuActions
  /** The scheduled tasks bound to this conversation, if any. */
  taskConversations?: readonly TaskConversation[]
}

export type { SessionItemMenuActions }

const SessionItem = ({
  active = false,
  agent,
  agentIconType,
  channelType,
  isSelected = false,
  isSelectionMode = false,
  customGroupTargets,
  defaultModelId,
  onCreateCustomGroup,
  onDelete,
  onDeletePermanently,
  onMoveToCustomGroup,
  permanentDeleteShortcut,
  isDeleting = false,
  onOpenInNewTab,
  onOpenInNewWindow,
  onOpenRenameDialog,
  onPress,
  onSetPanePosition,
  panePosition,
  onToggleDone,
  onTogglePin,
  onToggleSelection = () => {},
  onToggleSidebar,
  pinned = false,
  reserveLeadingIconSlot = true,
  showAgentAvatar = true,
  showProject = false,
  showTime = false,
  timeGroupDay,
  showModel = false,
  modelLabel = null,
  timeValue,
  sidebarBadgeEntries = EMPTY_SIDEBAR_BADGE_ENTRIES,
  sidebarPinned = false,
  session,
  sessionMenuActions,
  shortcutHint,
  taskConversations
}: SessionItemProps) => {
  const { i18n, t } = useTranslation()
  const actions = useResourceListActions()
  const rowState = useResourceListRowState(session.id)
  const [menuOpen, setMenuOpen] = useState(false)
  const topicId = useMemo(() => buildAgentSessionTopicId(session.id), [session.id])
  const { isRenaming, isNewlyRenamed } = useTopicRenameState(topicId)
  const {
    status,
    awaitingApprovalAnchors,
    isFulfilled: isStreamFulfilled,
    isPending: isStreamPending,
    markSeen
  } = useTopicStreamStatus(useAgentSessionStreamTopic(session.id))
  const readiness = useAgentSessionReadiness(session.id)
  const channelIcon = getChannelTypeIcon(channelType)
  const isActive = rowState.selected
  const canOpenInNewTab = Boolean(onOpenInNewTab && !active)
  const sessionName = !session.isNameManuallyEdited && !session.name.trim() ? t('agent.session.new') : session.name
  const nameAnimationClassName = isRenaming ? 'animation-shimmer' : isNewlyRenamed ? 'animation-reveal' : ''
  // The row truncates its title, so the hover card carries the full name, when the session
  // was last active, and the workspace it runs in (absent for system workspaces).
  const workspacePath = session.workspace?.path
  const primaryWorkdir = getPrimarySessionWorkdir(session)
  const lastActivityLabel = useMemo(
    () => formatSessionTime(session.lastActivityAt, i18n.language),
    [session.lastActivityAt, i18n.language]
  )
  const hoverCard = (
    <div className="flex max-w-72 flex-col gap-0.5 text-left">
      <span className="font-medium">{sessionName}</span>
      <span className="text-muted-foreground">
        {t('agent.session.hover.last_activity', {
          time: lastActivityLabel
        })}
      </span>
      {workspacePath && (
        <span className="flex items-center gap-1 text-muted-foreground">
          <WorkspaceIcon icon={session.workspace.icon} size={12} />
          <span className="truncate">{session.workspace.name || workspacePath}</span>
        </span>
      )}
    </div>
  )
  // A live stream can pause for tool approval without a status transition
  // (anchors set mid-stream), while the MCP needsApproval path ends the stream
  // with the terminal 'awaiting-approval' status — the badge must cover both.
  // Unlike the completion dot, awaiting-approval is an ongoing state, so it
  // stays on the selected row too (it only yields to hover actions).
  const showAwaitingApprovalBadge =
    isPendingApprovalReadiness(readiness) ||
    awaitingApprovalAnchors.length > 0 ||
    classifyTurn(status).isAwaitingApproval
  const backgroundTasks = useAgentSessionBackgroundTasks(session.id)
  const background = getAgentBackgroundActivity(backgroundTasks)
  const showAttention = showAwaitingApprovalBadge || background === 'attention'
  const showBackgroundClock = background === 'monitoring' && !showAttention && !isStreamPending
  const isStreamErrored = status === 'error'
  // Only the unread dot clears when the session is opened. Approval takes priority over running work.
  const isCompleted = session.completedAt != null
  const conversationRowStatus = showAwaitingApprovalBadge
    ? 'approval'
    : background === 'attention'
      ? 'attention'
      : isStreamPending || background === 'working'
        ? 'pending'
        : isCompleted
          ? null
          : isStreamErrored
            ? 'error'
            : !isActive && isStreamFulfilled
              ? 'done'
              : null
  // A bound task's status keeps the row end while the conversation is merely unread; it shows the unread dot.
  const showTaskStatus =
    !shortcutHint && !!taskConversations?.length && (conversationRowStatus === null || conversationRowStatus === 'done')
  const showStreamIndicator = !shortcutHint && !showTaskStatus && conversationRowStatus !== null && !showAttention
  const showInlineStatus = showStreamIndicator || showAttention
  const showStatusCluster = showInlineStatus || showBackgroundClock
  const canAnimateAvatar =
    showAgentAvatar &&
    !!agent &&
    !!agentIconType &&
    agentIconType !== 'none' &&
    supportsAgentAvatarState(agentIconType, agent, defaultModelId)
  const showAvatarStatus = canAnimateAvatar && showStatusCluster
  const avatarCherryState = showAvatarStatus
    ? conversationRowStatus === 'approval' || conversationRowStatus === 'attention'
      ? 'paused'
      : conversationRowStatus === 'pending'
        ? 'running'
        : conversationRowStatus === 'error'
          ? 'error'
          : conversationRowStatus === 'done'
            ? 'success'
            : showBackgroundClock
              ? 'thinking'
              : undefined
    : undefined
  const avatarStatusLabel = showAvatarStatus
    ? conversationRowStatus === 'approval'
      ? t('agent.toolPermission.pendingBadge')
      : conversationRowStatus === 'attention'
        ? t('agent.session.group.status.needs_you')
        : conversationRowStatus === 'pending'
          ? t('message.tools.status.running')
          : conversationRowStatus === 'error'
            ? t('message.tools.status.error')
            : conversationRowStatus === 'done'
              ? t('message.tools.status.done')
              : t('agent.composer.background_running', { count: backgroundTasks.length })
    : undefined
  const avatarStatusTestId =
    conversationRowStatus === 'approval'
      ? 'agent-session-awaiting-approval-badge'
      : conversationRowStatus !== null
        ? 'agent-session-stream-indicator'
        : undefined
  const agentIcon =
    showAgentAvatar && agent && agentIconType && agentIconType !== 'none'
      ? renderAgentEntityIcon(agentIconType, agent, defaultModelId, SESSION_AGENT_ICON_SIZE, {
          cherryState: avatarCherryState,
          animated: Boolean(avatarCherryState)
        })
      : undefined
  const showSlotStreamStatus =
    !agentIcon &&
    !showBackgroundClock &&
    showStreamIndicator &&
    conversationRowStatus !== null &&
    conversationRowStatus !== 'error'
  const showSlotBackgroundClock = !agentIcon && showBackgroundClock && !showInlineStatus
  const showInlineStatusFallback =
    !showAvatarStatus && showStatusCluster && !showSlotStreamStatus && !showSlotBackgroundClock
  const showLeadingSlot = reserveLeadingIconSlot || !!channelIcon
  const isSystemSession = isSystemWorkspaceSession(session)
  const showProjectChip = showProject && !isSystemSession && Boolean(session.workspace?.path)
  const showTimeChip = showTime && Boolean(timeValue)
  const showModelChip = showModel && Boolean(modelLabel)
  const hasBuiltinMeta = showProjectChip || showTimeChip || showModelChip
  const hasPluginBadges = sidebarBadgeEntries.length > 0
  const shouldRenderMetaRow = !rowState.renaming && (hasBuiltinMeta || hasPluginBadges)
  const pluginSessionScope = useMemo<AgentSessionScope | null>(() => {
    if (!hasPluginBadges) return null
    return {
      sessionId: session.id,
      ...resolvePluginWorkspaceScope({
        workspaceType: session.workspace?.type,
        workspaceId: session.workspaceId,
        workspacePath: isSystemSession ? undefined : getSessionWorkingDirectory(session),
        environment: session.environment
      }),
      isStreaming: isStreamPending
    }
  }, [hasPluginBadges, isStreamPending, isSystemSession, session])
  const startInlineEdit = useCallback(() => actions.startRename(session.id), [actions, session.id])
  const handleOpenInNewTab = useCallback(() => {
    onOpenInNewTab?.(session)
  }, [onOpenInNewTab, session])

  const isBusy = isStreamPending || showAwaitingApprovalBadge
  const forkTargets = useForkTargets(t, session)
  const commands = forkTargets(
    undefined,
    !isBusy && !isDeleting,
    isBusy ? t('agent_session_fork.not_turn_boundary') : undefined
  )!
  const state: SessionActionContext = {
    t,
    currentGroupId: session.groupId,
    customGroupTargets,
    exportMenuOptions: sessionMenuActions.exportMenuOptions,
    supported: sessionMenuActions.supported,
    hasWorkspacePath: !!primaryWorkdir,
    isRenaming,
    permanentDeleteShortcut,
    isDeleting,
    isBusy,
    completed: isCompleted,
    panePosition,
    pinned,
    sidebarPinned,
    canCreateCustomGroup: !!onCreateCustomGroup,
    canMoveToCustomGroup: !!onMoveToCustomGroup,
    canDeletePermanently: !!onDeletePermanently,
    canOpenInNewTab: !!onOpenInNewTab,
    canOpenInNewWindow: !!onOpenInNewWindow,
    canSetPanePosition: !!onSetPanePosition,
    canToggleDone: !!onToggleDone,
    canTogglePin: !!onTogglePin,
    canToggleSidebar: !!onToggleSidebar
  }
  const target = useCommandView(commands.target, sessionCommandIds, (id, args, origin) => {
    if (id === commands.command) return { run: () => commands.run(origin, args) }
    const action = resolveSessionCommand(state, typeof args === 'string' ? args : id)
    if (!action || action.command !== id) return
    return {
      run: async () => {
        switch (id) {
          case 'session.rename':
            return onOpenRenameDialog(session)
          case 'session.delete':
            return onDelete(session.id)
          case 'session.delete-permanently':
            return onDeletePermanently?.(session.id)
          case 'session.toggle-done':
            return onToggleDone?.(session, !isCompleted)
          case 'session.toggle-pin':
            return onTogglePin?.(session.id)
          case 'session.toggle-sidebar':
            return onToggleSidebar?.(session)
          case 'session.open-in-new-tab':
            return onOpenInNewTab?.(session)
          case 'session.open-in-new-window':
            return onOpenInNewWindow?.(session)
          case 'session.position-left':
            return onSetPanePosition?.('left')
          case 'session.position-right':
            return onSetPanePosition?.('right')
          case 'session.move-to-group.create':
            return onCreateCustomGroup?.(session)
          case 'session.move-to-group.remove':
            return onMoveToCustomGroup?.(session, null)
          case 'session.move-to-group':
            if (action.destination) return onMoveToCustomGroup?.(session, action.destination)
            return
          default:
            return sessionMenuActions.execute(id, session)
        }
      }
    }
  })
  const selectSession = useCallback(() => onPress(session.id), [onPress, session.id])
  const handlePress = useCallback(
    (event: MouseEvent) => {
      if (isSelectionMode && !pinned) {
        onToggleSelection(session.id, !isSelected)
        return
      }
      // ⌘/Ctrl-click opens the session in a new tab (browser-style), matching the hover action.
      if ((event.metaKey || event.ctrlKey) && onOpenInNewTab && !active) {
        handleOpenInNewTab()
        return
      }
      selectSession()
    },
    [
      active,
      handleOpenInNewTab,
      isSelected,
      isSelectionMode,
      onOpenInNewTab,
      onToggleSelection,
      pinned,
      selectSession,
      session.id
    ]
  )

  // Cancel the press only on rows that open a new tab so Windows middle-click autoscroll works elsewhere.
  const handleMiddleMouseDown = useCallback(
    (event: MouseEvent) => {
      if (isSelectionMode && event.button === 1) {
        event.preventDefault()
        return
      }
      if (event.button !== 1 || !canOpenInNewTab || rowState.renaming) return
      event.preventDefault()
    },
    [canOpenInNewTab, isSelectionMode, rowState.renaming]
  )

  // Cancel the release to stop Blink's Linux PRIMARY-selection paste.
  const handleMiddleMouseUp = useCallback(
    (event: MouseEvent) => {
      if (event.button !== 1 || rowState.renaming) return
      event.preventDefault()
    },
    [rowState.renaming]
  )

  const handleAuxClick = useCallback(
    (event: MouseEvent) => {
      // Middle-click opens in a new tab, except in selection mode where the gesture toggles selection.
      if (event.button !== 1 || isSelectionMode || !canOpenInNewTab || rowState.renaming) return
      event.preventDefault()
      handleOpenInNewTab()
    },
    [canOpenInNewTab, handleOpenInNewTab, isSelectionMode, rowState.renaming]
  )

  useEffect(() => {
    if (!isActive || !isStreamFulfilled) return
    markSeen()
  }, [isActive, isStreamFulfilled, markSeen])

  const slotBase = showAvatarStatus ? (
    <Tooltip content={avatarStatusLabel} asChild>
      <span data-testid="agent-session-avatar-slot" className="relative inline-flex size-4 items-center justify-center">
        <span
          data-testid="agent-session-agent-icon"
          aria-hidden="true"
          className="pointer-events-none inline-flex size-4 items-center justify-center [&_[data-slot=emoji-icon]]:p-0!">
          {agentIcon}
        </span>
        {avatarStatusLabel && (
          <span data-testid={avatarStatusTestId} role="img" aria-label={avatarStatusLabel} className="sr-only">
            {avatarStatusLabel}
          </span>
        )}
      </span>
    </Tooltip>
  ) : agentIcon ? (
    <span
      data-testid="agent-session-agent-icon"
      aria-hidden="true"
      className="pointer-events-none inline-flex size-4 items-center justify-center [&_[data-slot=emoji-icon]]:p-0!">
      {agentIcon}
    </span>
  ) : showSlotBackgroundClock ? (
    <Tooltip content={t('agent.composer.background_running', { count: backgroundTasks.length })} asChild>
      <Clock3
        role="img"
        aria-label={t('agent.composer.background_running', { count: backgroundTasks.length })}
        className="size-3.5 shrink-0 text-foreground-tertiary"
      />
    </Tooltip>
  ) : showSlotStreamStatus ? (
    <ConversationRowStatus inline status={conversationRowStatus} testId="agent-session-stream-indicator" />
  ) : null

  const menuBinding = menuEntries('agent.session.context', target, () => resolveSessionMenuActions(state), commands, {
    'row.selected': isActive
  })

  const row = (
    <ResourceList.Item
      item={session}
      data-testid="agent-session-row"
      // Keep compact single-line rows at 32px; expand and top-align only when a non-empty meta row renders.
      className={cn(
        'relative has-[[data-slot=emoji-icon]]:h-8',
        shouldRenderMetaRow &&
          'min-h-8 has-[[data-testid=agent-session-meta-row]:not(:empty)]:h-auto! has-[[data-testid=agent-session-meta-row]:not(:empty)]:items-start has-[[data-testid=agent-session-meta-row]:not(:empty)]:py-1.5 has-[[data-testid=agent-session-meta-row]:not(:empty)]:has-[[data-slot=emoji-icon]]:h-auto!'
      )}
      style={{ cursor: 'pointer', ...getAgentColorStyle(session.agentId) }}
      onClick={handlePress}
      onMouseDown={handleMiddleMouseDown}
      onMouseUp={handleMiddleMouseUp}
      onAuxClick={handleAuxClick}>
      {(showLeadingSlot || isSelectionMode) && (
        <ResourceList.ItemLeadingSlot
          className={cn(
            'relative',
            shouldRenderMetaRow && 'mt-0.5',
            !rowState.renaming && channelIcon && 'rounded-sm'
          )}>
          {isSelectionMode ? (
            <Checkbox
              size="sm"
              aria-label={`${t('common.select')}: ${sessionName}`}
              checked={isSelected}
              disabled={pinned}
              onClick={(event) => event.stopPropagation()}
              onCheckedChange={(checked) => onToggleSelection(session.id, checked === true)}
            />
          ) : !rowState.renaming && channelIcon ? (
            <img
              src={channelIcon}
              alt=""
              className="pointer-events-none absolute inset-0 m-auto size-3.5 rounded-[2px] object-contain transition-opacity duration-150 group-focus-within:opacity-0 group-hover:opacity-0"
            />
          ) : null}
        </ResourceList.ItemLeadingSlot>
      )}

      <div
        className={cn(
          'flex min-w-0 flex-1 flex-col',
          shouldRenderMetaRow && 'has-[[data-testid=agent-session-meta-row]:not(:empty)]:gap-0.5'
        )}>
        <div className="relative flex min-w-0 items-center gap-1.5">
          <ResourceList.RenameField
            item={session}
            aria-label={t('agent.session.edit.title')}
            autoFocus
            onClick={(event) => event.stopPropagation()}
          />

          {!rowState.renaming && (
            <SessionHoverPreview id={session.id} content={hoverCard}>
              <ResourceList.ItemTitle
                fade
                className={nameAnimationClassName}
                onDoubleClick={(event) => {
                  event.stopPropagation()
                  if (!isSelectionMode) startInlineEdit()
                }}>
                {sessionName}
              </ResourceList.ItemTitle>
            </SessionHoverPreview>
          )}

          {!rowState.renaming && showTaskStatus && taskConversations && (
            <TaskConversationStatus bindings={taskConversations} unread={conversationRowStatus === 'done'} />
          )}

          {!rowState.renaming && showInlineStatusFallback && (
            <span
              className={cn(
                'flex shrink-0 items-center justify-end gap-1',
                !showBackgroundClock && HIDE_FOR_ROW_ACTIONS_CLASS
              )}>
              {showBackgroundClock && (
                <Tooltip content={t('agent.composer.background_running', { count: backgroundTasks.length })} asChild>
                  <Clock3
                    role="img"
                    aria-label={t('agent.composer.background_running', { count: backgroundTasks.length })}
                    className="size-3.5 shrink-0 text-foreground-tertiary"
                  />
                </Tooltip>
              )}
              {showInlineStatus && (
                <ConversationRowStatus
                  inline
                  status={conversationRowStatus}
                  testId={
                    conversationRowStatus === 'approval'
                      ? 'agent-session-awaiting-approval-badge'
                      : 'agent-session-stream-indicator'
                  }
                />
              )}
            </span>
          )}

          {!rowState.renaming && (
            <ResourceList.ItemTrailingSlot
              active={menuOpen}
              baseHoverPriority={Boolean(agentIcon || showSlotBackgroundClock)}
              hint={
                !menuOpen && shortcutHint ? (
                  <Kbd className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-muted-foreground">{shortcutHint}</Kbd>
                ) : undefined
              }
              actions={
                <ConversationRowPopupMenu
                  binding={menuBinding}
                  itemId={session.id}
                  active={menuOpen}
                  onOpenChange={setMenuOpen}
                />
              }>
              {slotBase}
            </ResourceList.ItemTrailingSlot>
          )}
        </div>

        {shouldRenderMetaRow && (
          <div
            data-testid="agent-session-meta-row"
            className="flex min-w-0 items-center gap-1 text-[11px] leading-4 text-muted-foreground empty:hidden">
            {showProjectChip && (
              <span
                data-testid="agent-session-meta-project"
                title={session.workspace.name || session.workspace.path}
                className="inline-flex max-w-max min-w-3 flex-1 items-center gap-1">
                <WorkspaceIcon icon={session.workspace.icon} size={11} className="shrink-0" />
                <span className="max-w-24 truncate">
                  {session.workspace.name || getWorkspacePathLabel(session.workspace.path)}
                </span>
              </span>
            )}
            {showTimeChip && timeValue && (
              <span
                data-testid="agent-session-meta-time"
                title={
                  timeValue === session.lastActivityAt ? lastActivityLabel : formatSessionTime(timeValue, i18n.language)
                }
                className="max-w-max min-w-0 flex-1 truncate tabular-nums">
                {timeGroupDay !== undefined
                  ? formatSessionTime(timeValue, i18n.language, timeGroupDay)
                  : formatRelativeTime(timeValue, i18n.language)}
              </span>
            )}
            {showModelChip && modelLabel && (
              <OverflowTitle title={modelLabel}>
                <span
                  data-testid="agent-session-meta-model"
                  className="max-w-[calc-size(max-content,min(size,7rem))] min-w-0 flex-1 truncate">
                  {modelLabel}
                </span>
              </OverflowTitle>
            )}
            {hasPluginBadges && pluginSessionScope && (
              <AgentSessionSidebarBadgeSlots
                entries={sidebarBadgeEntries}
                scope={pluginSessionScope}
                onSelectSession={selectSession}
              />
            )}
          </div>
        )}
      </div>
    </ResourceList.Item>
  )

  return (
    <ResourceListActionContextMenu
      item={session}
      binding={menuBinding}
      contentClassName={CONVERSATION_ROW_MENU_CLASS_NAME}
      onOpenChange={setMenuOpen}>
      {row}
    </ResourceListActionContextMenu>
  )
}

export default memo(SessionItem)
