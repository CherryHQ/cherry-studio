import dayjs from 'dayjs'
import { PinIcon } from 'lucide-react'
import type { MouseEvent } from 'react'
import { memo, useCallback, useEffect, useMemo } from 'react'
import { useTranslation } from 'react-i18next'

import { Kbd, Tooltip } from '@cherrystudio/ui'
import { menuEntries } from '@renderer/components/chat/actions/bindMenu'
import { ResourceListActionContextMenu } from '@renderer/components/chat/actions/ResourceListActionContextMenu'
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
import { useOptionalRightPanelActions, useOptionalRightPanelState } from '@renderer/components/chat/panes/Shell'
import {
  CONVERSATION_ROW_STATUS_TITLE_CLASS,
  ConversationRowStatus,
  renderAgentEntityIcon,
  ResourceList,
  useResourceListActions,
  useResourceListRowState
} from '@renderer/components/chat/resourceList/base'
import { SessionHoverPreview } from '@renderer/components/chat/resourceList/SessionHoverPreview'
import { WorkspaceIcon } from '@renderer/components/resourceCatalog/WorkspaceIcon'
import { useAgentSessionStreamTopic } from '@renderer/hooks/agent/useAgentSessionStreamTopic'
import type { TaskConversation } from '@renderer/hooks/agent/useTaskRuns'
import { useTopicRenameState } from '@renderer/hooks/chat/useTopicRenameState'
import { useTopicStreamStatus } from '@renderer/hooks/useTopicStreamStatus'
import { getChannelTypeIcon } from '@renderer/utils/agentSession'
import { getPrimarySessionWorkdir } from '@renderer/utils/chat/sessionListHelpers'
import { cn } from '@renderer/utils/style'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import { classifyTurn } from '@shared/ai/transport'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import type { AssistantIconType, TopicTabPosition } from '@shared/data/preference/preferenceTypes'

import { useForkTargets } from '../../contributions/forkTargets'
import { TaskConversationStatus } from '../ScheduledTaskConversation'

const SESSION_AGENT_ICON_SIZE = 16

interface SessionItemProps {
  shortcutHint?: string
  active?: boolean
  agent?: Parameters<typeof renderAgentEntityIcon>[1]
  agentIconType?: AssistantIconType
  channelType?: string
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
  onTogglePin?: (id: string) => void | Promise<unknown>
  onToggleSidebar?: (session: AgentSessionEntity) => void
  panePosition?: TopicTabPosition
  pinned?: boolean
  reserveLeadingIconSlot?: boolean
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
  onTogglePin,
  onToggleSidebar,
  pinned = false,
  reserveLeadingIconSlot = true,
  sidebarPinned = false,
  session,
  sessionMenuActions,
  shortcutHint,
  taskConversations
}: SessionItemProps) => {
  const { t } = useTranslation()
  const rightPanelState = useOptionalRightPanelState()
  const rightPanelActions = useOptionalRightPanelActions()
  const actions = useResourceListActions()
  const rowState = useResourceListRowState(session.id)
  const topicId = useMemo(() => buildAgentSessionTopicId(session.id), [session.id])
  const { isRenaming, isNewlyRenamed } = useTopicRenameState(topicId)
  const {
    status,
    awaitingApprovalAnchors,
    isFulfilled: isStreamFulfilled,
    isPending: isStreamPending,
    markSeen
  } = useTopicStreamStatus(useAgentSessionStreamTopic(session.id))
  const channelIcon = getChannelTypeIcon(channelType)
  const isActive = rowState.selected
  const canOpenInNewTab = Boolean(onOpenInNewTab && !active)
  const sessionName = !session.isNameManuallyEdited && !session.name.trim() ? t('agent.session.new') : session.name
  const nameAnimationClassName = isRenaming ? 'animation-shimmer' : isNewlyRenamed ? 'animation-reveal' : ''
  // The row truncates its title, so the hover card carries the full name, when the session
  // was last active, and the workspace it runs in (absent for system workspaces).
  const workspacePath = session.workspace?.path
  const primaryWorkdir = getPrimarySessionWorkdir(session)
  const lastActivity = dayjs(session.lastActivityAt || null)
  const hoverCard = (
    <div className="flex max-w-72 flex-col gap-0.5 text-left">
      <span className="font-medium">{sessionName}</span>
      <span className="text-muted-foreground">
        {t('agent.session.hover.last_activity', {
          time: lastActivity.isValid() ? lastActivity.format('YYYY-MM-DD HH:mm') : t('common.unknown')
        })}
      </span>
      {workspacePath && (
        <span className="text-muted-foreground flex items-center gap-1">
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
  const showAwaitingApprovalBadge = awaitingApprovalAnchors.length > 0 || classifyTurn(status).isAwaitingApproval
  const isStreamErrored = status === 'error'
  // The status overlay (spinner / red / green dot) sits at ONE fixed spot
  // (right-1.5) on every row so the indicators line up. Running (spinner) and
  // errored (red) are ongoing states that stay on the selected row too — only
  // the completion dot (green) is a read-receipt that clears once the row is
  // opened (`!isActive`). It yields to hover actions. While awaiting approval
  // the pill alone is shown — no spinner: a paused turn is blocked, not
  // running, so a spinner would send the opposite signal ("wait" vs "act").
  const conversationRowStatus = showAwaitingApprovalBadge
    ? 'approval'
    : isStreamPending
      ? 'pending'
      : isStreamErrored
        ? 'error'
        : !isActive && isStreamFulfilled
          ? 'done'
          : null
  // A bound task's status keeps the row end while the conversation is merely unread; it shows the unread dot.
  const showTaskStatus =
    !shortcutHint && !!taskConversations?.length && (conversationRowStatus === null || conversationRowStatus === 'done')
  const showStreamIndicator =
    !shortcutHint && !showTaskStatus && conversationRowStatus !== null && conversationRowStatus !== 'approval'
  const showPinAction = !rowState.renaming && !!onTogglePin
  const agentIcon =
    !channelIcon && agent && agentIconType
      ? renderAgentEntityIcon(agentIconType, agent, defaultModelId, SESSION_AGENT_ICON_SIZE)
      : undefined
  const showLeadingSlot = reserveLeadingIconSlot || !!channelIcon || !!agentIcon
  const startInlineEdit = useCallback(() => actions.startRename(session.id), [actions, session.id])
  const handleTogglePin = useCallback(() => {
    void onTogglePin?.(session.id)
  }, [onTogglePin, session.id])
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
    panePosition,
    pinned,
    sidebarPinned,
    canCreateCustomGroup: !!onCreateCustomGroup,
    canMoveToCustomGroup: !!onMoveToCustomGroup,
    canDeletePermanently: !!onDeletePermanently,
    canOpenInNewTab: !!onOpenInNewTab,
    canOpenInNewWindow: !!onOpenInNewWindow,
    canSetPanePosition: !!onSetPanePosition,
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
  const handlePress = useCallback(
    (event: MouseEvent) => {
      // ⌘/Ctrl-click opens the session in a new tab (browser-style), matching the hover action.
      if ((event.metaKey || event.ctrlKey) && onOpenInNewTab && !active) {
        handleOpenInNewTab()
        return
      }
      if (rightPanelState?.maximized) rightPanelActions?.minimize()
      onPress(session.id)
    },
    [active, handleOpenInNewTab, onOpenInNewTab, onPress, rightPanelActions, rightPanelState?.maximized, session.id]
  )

  // Cancel the press only on rows that open a new tab so Windows middle-click autoscroll works elsewhere.
  const handleMiddleMouseDown = useCallback(
    (event: MouseEvent) => {
      if (event.button !== 1 || !canOpenInNewTab || rowState.renaming) return
      event.preventDefault()
    },
    [canOpenInNewTab, rowState.renaming]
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
      // Middle-click opens in a new tab.
      if (event.button !== 1 || !canOpenInNewTab || rowState.renaming) return
      event.preventDefault()
      handleOpenInNewTab()
    },
    [canOpenInNewTab, handleOpenInNewTab, rowState.renaming]
  )

  const handleTogglePinClick = useCallback(
    (event: MouseEvent) => {
      event.stopPropagation()
      handleTogglePin()
    },
    [handleTogglePin]
  )

  useEffect(() => {
    if (!isActive || !isStreamFulfilled) return
    markSeen()
  }, [isActive, isStreamFulfilled, markSeen])

  const row = (
    <ResourceList.Item
      item={session}
      data-testid="agent-session-row"
      // Keep compact 16px session-row emoji icons at the standard 32px row height.
      className="relative has-[[data-slot=emoji-icon]]:h-8"
      style={{ cursor: 'pointer' }}
      onClick={handlePress}
      onMouseDown={handleMiddleMouseDown}
      onMouseUp={handleMiddleMouseUp}
      onAuxClick={handleAuxClick}>
      {showLeadingSlot && (
        <ResourceList.ItemLeadingSlot
          className={cn(
            'relative',
            !rowState.renaming && channelIcon && 'rounded-sm',
            !rowState.renaming && agentIcon && '[&_[data-slot=emoji-icon]]:p-0!'
          )}>
          {!rowState.renaming && channelIcon ? (
            <img
              src={channelIcon}
              alt=""
              className="pointer-events-none absolute inset-0 m-auto size-3.5 rounded-[2px] object-contain transition-opacity duration-150 group-focus-within:opacity-0 group-hover:opacity-0"
            />
          ) : !rowState.renaming && agentIcon ? (
            <span
              data-testid="agent-session-agent-icon"
              aria-hidden="true"
              className="pointer-events-none inline-flex size-4 shrink-0 items-center justify-center">
              {agentIcon}
            </span>
          ) : null}
        </ResourceList.ItemLeadingSlot>
      )}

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
            className={cn(
              nameAnimationClassName,
              // The stream indicator is an absolute overlay (keeps no flex space),
              // so the title needs a standing yield for its dot zone; on hover the
              // overlay fades out, the standing yield closes, and the in-flow action rail expands. The
              // awaiting-approval pill (mutually exclusive with the overlay) is an
              // in-flow sibling the title simply fades against — no standing margin.
              showStreamIndicator && CONVERSATION_ROW_STATUS_TITLE_CLASS
            )}
            onDoubleClick={(event) => {
              event.stopPropagation()
              startInlineEdit()
            }}>
            {sessionName}
          </ResourceList.ItemTitle>
        </SessionHoverPreview>
      )}

      {!rowState.renaming && (showStreamIndicator || showAwaitingApprovalBadge) && (
        <ConversationRowStatus
          status={conversationRowStatus}
          testId={
            conversationRowStatus === 'approval'
              ? 'agent-session-awaiting-approval-badge'
              : 'agent-session-stream-indicator'
          }
        />
      )}

      {!rowState.renaming && showTaskStatus && taskConversations && (
        <TaskConversationStatus bindings={taskConversations} unread={conversationRowStatus === 'done'} />
      )}

      {!rowState.renaming && shortcutHint && (
        <Kbd className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-muted-foreground">{shortcutHint}</Kbd>
      )}
      <ResourceList.ItemActions>
        {showPinAction && (
          <Tooltip title={pinned ? t('agent.session.unpin.title') : t('agent.session.pin.title')} delay={500}>
            <ResourceList.ItemAction
              aria-label={pinned ? t('agent.session.unpin.title') : t('agent.session.pin.title')}
              aria-pressed={pinned}
              className={cn(pinned && 'text-foreground')}
              onClick={handleTogglePinClick}>
              <PinIcon size={14} className={cn('size-3.5!', pinned && 'fill-current')} />
            </ResourceList.ItemAction>
          </Tooltip>
        )}
      </ResourceList.ItemActions>
    </ResourceList.Item>
  )

  return (
    <ResourceListActionContextMenu
      item={session}
      binding={menuEntries('agent.session.context', target, () => resolveSessionMenuActions(state), commands, {
        'row.selected': isActive
      })}>
      {row}
    </ResourceListActionContextMenu>
  )
}

export default memo(SessionItem)
