import dayjs from 'dayjs'
import { Archive, Folder, PinIcon } from 'lucide-react'
import type { MouseEvent } from 'react'
import { memo, useCallback, useEffect, useMemo } from 'react'
import { useTranslation } from 'react-i18next'

import { Kbd, Tooltip } from '@cherrystudio/ui'
import { ResourceListActionContextMenu } from '@renderer/components/chat/actions/ResourceListActionContextMenu'
import type {
  SessionActionContext,
  SessionCustomGroupTarget,
  SessionExportMenuOptions
} from '@renderer/components/chat/actions/sessionItemActions'
import { useSessionMenuActions } from '@renderer/components/chat/actions/useSessionMenuActions'
import { useOptionalRightPanelActions, useOptionalRightPanelState } from '@renderer/components/chat/panes/Shell'
import {
  CONVERSATION_ROW_STATUS_TITLE_CLASS,
  ConversationRowStatus,
  ResourceList,
  useResourceListActions,
  useResourceListRowState
} from '@renderer/components/chat/resourceList/base'
import { SessionHoverPreview } from '@renderer/components/chat/resourceList/SessionHoverPreview'
import { useAgentSessionBackgroundTasks } from '@renderer/hooks/agent/useAgentSessionBackgroundTasks'
import { useAgentSessionStreamTopic } from '@renderer/hooks/agent/useAgentSessionStreamTopic'
import { useTopicRenameState } from '@renderer/hooks/chat/useTopicRenameState'
import { useTopicStreamStatus } from '@renderer/hooks/useTopicStreamStatus'
import { getChannelTypeIcon } from '@renderer/utils/agentSession'
import { getPrimarySessionWorkdir } from '@renderer/utils/chat/sessionListHelpers'
import { cn } from '@renderer/utils/style'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import { classifyTurn } from '@shared/ai/transport'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import type { TopicTabPosition } from '@shared/data/preference/preferenceTypes'

interface SessionItemProps {
  shortcutHint?: string
  active?: boolean
  channelType?: string
  customGroupTargets?: readonly SessionCustomGroupTarget[]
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
}

export interface SessionItemMenuActions {
  exportMenuOptions: SessionExportMenuOptions
  onAutoRename: (session: AgentSessionEntity) => void | Promise<void>
  onCopyId: (session: AgentSessionEntity) => void | Promise<void>
  onCopyImage: (session: AgentSessionEntity) => void | Promise<void>
  onCopyMarkdown: (session: AgentSessionEntity) => void | Promise<void>
  onCopyPlainText: (session: AgentSessionEntity) => void | Promise<void>
  onCopyTitle: (session: AgentSessionEntity) => void | Promise<void>
  onCopyWorkspacePath: (session: AgentSessionEntity) => void | Promise<void>
  onExportImage: (session: AgentSessionEntity) => void | Promise<void>
  onExportJoplin: (session: AgentSessionEntity) => void | Promise<void>
  onExportMarkdown: (session: AgentSessionEntity) => void | Promise<void>
  onExportMarkdownReason: (session: AgentSessionEntity) => void | Promise<void>
  onExportNotion: (session: AgentSessionEntity) => void | Promise<void>
  onExportObsidian: (session: AgentSessionEntity) => void | Promise<void>
  onExportSiyuan: (session: AgentSessionEntity) => void | Promise<void>
  onExportWord: (session: AgentSessionEntity) => void | Promise<void>
  onExportYuque: (session: AgentSessionEntity) => void | Promise<void>
  onSaveToKnowledge: (session: AgentSessionEntity) => void | Promise<void>
  onSaveToNotes: (session: AgentSessionEntity) => void | Promise<void>
}

const SessionItem = ({
  active = false,
  channelType,
  customGroupTargets,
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
  shortcutHint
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
  const hasBackgroundTasks = useAgentSessionBackgroundTasks(session.id).length > 0
  const channelIcon = getChannelTypeIcon(channelType)
  const isActive = rowState.selected
  const canOpenInNewTab = Boolean(onOpenInNewTab && !active)
  const sessionName = !session.isNameManuallyEdited && !session.name.trim() ? t('agent.session.new') : session.name
  const nameAnimationClassName = isRenaming ? 'animation-shimmer' : isNewlyRenamed ? 'animation-reveal' : ''
  // The row truncates its title, so the hover card carries the full name, when the session
  // was last active, and the workspace it runs in (absent for system workspaces).
  const workspacePath = session.workspace?.path
  const primaryWorkdir = getPrimarySessionWorkdir(session)
  const hoverCard = (
    <div className="flex max-w-72 flex-col gap-0.5 text-left">
      <span className="font-medium">{sessionName}</span>
      <span className="text-muted-foreground">
        {t('agent.session.hover.last_activity', {
          time: dayjs(session.lastActivityAt).format('YYYY-MM-DD HH:mm')
        })}
      </span>
      {workspacePath && (
        <span className="text-muted-foreground flex items-center gap-1">
          <Folder aria-hidden="true" size={12} className="shrink-0" />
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
  // Background tasks outlive their settled reply, so they keep the spinner too.
  const conversationRowStatus = showAwaitingApprovalBadge
    ? 'approval'
    : isStreamPending || hasBackgroundTasks
      ? 'pending'
      : isStreamErrored
        ? 'error'
        : !isActive && isStreamFulfilled
          ? 'done'
          : null
  const showStreamIndicator = !shortcutHint && conversationRowStatus !== null && conversationRowStatus !== 'approval'
  const showPinAction = !rowState.renaming && !!onTogglePin
  const showLeadingSlot = reserveLeadingIconSlot || !!channelIcon
  const startInlineEdit = useCallback(() => actions.startRename(session.id), [actions, session.id])
  const startMenuEdit = useCallback(() => onOpenRenameDialog(session), [onOpenRenameDialog, session])
  const handleDelete = useCallback(() => onDelete(session.id), [onDelete, session.id])
  const handleDeletePermanently = useMemo(
    () => (onDeletePermanently ? () => onDeletePermanently(session.id) : undefined),
    [onDeletePermanently, session.id]
  )
  const handleTogglePin = useCallback(() => {
    void onTogglePin?.(session.id)
  }, [onTogglePin, session.id])
  const handleToggleSidebar = useCallback(() => {
    onToggleSidebar?.(session)
  }, [onToggleSidebar, session])
  const handleOpenInNewTab = useCallback(() => {
    onOpenInNewTab?.(session)
  }, [onOpenInNewTab, session])
  const handleOpenInNewWindow = useCallback(() => {
    onOpenInNewWindow?.(session)
  }, [onOpenInNewWindow, session])
  const handleCreateCustomGroup = useCallback(() => {
    onCreateCustomGroup?.(session)
  }, [onCreateCustomGroup, session])
  const handleMoveToCustomGroup = useCallback(
    (groupId: string | null) => onMoveToCustomGroup?.(session, groupId),
    [onMoveToCustomGroup, session]
  )

  const actionContext = useMemo<SessionActionContext>(
    () => ({
      currentGroupId: session.groupId ?? null,
      customGroupTargets,
      exportMenuOptions: sessionMenuActions.exportMenuOptions,
      isActiveInCurrentTab: active,
      isRenaming,
      onAutoRename: () => sessionMenuActions.onAutoRename(session),
      onCreateCustomGroup: onCreateCustomGroup ? handleCreateCustomGroup : undefined,
      onMoveToCustomGroup: onMoveToCustomGroup ? handleMoveToCustomGroup : undefined,
      onCopyId: () => sessionMenuActions.onCopyId(session),
      onCopyImage: () => sessionMenuActions.onCopyImage(session),
      onCopyMarkdown: () => sessionMenuActions.onCopyMarkdown(session),
      onCopyPlainText: () => sessionMenuActions.onCopyPlainText(session),
      onCopyTitle: () => sessionMenuActions.onCopyTitle(session),
      onCopyWorkspacePath: primaryWorkdir ? () => sessionMenuActions.onCopyWorkspacePath(session) : undefined,
      onDelete: handleDelete,
      onDeletePermanently: handleDeletePermanently,
      permanentDeleteShortcut,
      isDeleting,
      isBusy: isStreamPending || showAwaitingApprovalBadge,
      onExportImage: () => sessionMenuActions.onExportImage(session),
      onExportJoplin: () => sessionMenuActions.onExportJoplin(session),
      onExportMarkdown: () => sessionMenuActions.onExportMarkdown(session),
      onExportMarkdownReason: () => sessionMenuActions.onExportMarkdownReason(session),
      onExportNotion: () => sessionMenuActions.onExportNotion(session),
      onExportObsidian: () => sessionMenuActions.onExportObsidian(session),
      onExportSiyuan: () => sessionMenuActions.onExportSiyuan(session),
      onExportWord: () => sessionMenuActions.onExportWord(session),
      onExportYuque: () => sessionMenuActions.onExportYuque(session),
      onOpenInNewTab: onOpenInNewTab ? handleOpenInNewTab : undefined,
      onOpenInNewWindow: onOpenInNewWindow ? handleOpenInNewWindow : undefined,
      onSaveToKnowledge: () => sessionMenuActions.onSaveToKnowledge(session),
      onSaveToNotes: () => sessionMenuActions.onSaveToNotes(session),
      onSetPanePosition,
      onTogglePin: onTogglePin ? handleTogglePin : undefined,
      onToggleSidebar: onToggleSidebar ? handleToggleSidebar : undefined,
      panePosition,
      pinned,
      sidebarPinned,
      sessionName,
      startEdit: startMenuEdit,
      t
    }),
    [
      handleDelete,
      handleDeletePermanently,
      permanentDeleteShortcut,
      isDeleting,
      isStreamPending,
      showAwaitingApprovalBadge,
      handleCreateCustomGroup,
      handleMoveToCustomGroup,
      handleOpenInNewTab,
      handleOpenInNewWindow,
      handleTogglePin,
      handleToggleSidebar,
      active,
      customGroupTargets,
      isRenaming,
      onCreateCustomGroup,
      onMoveToCustomGroup,
      onOpenInNewTab,
      onOpenInNewWindow,
      onSetPanePosition,
      onTogglePin,
      onToggleSidebar,
      panePosition,
      pinned,
      primaryWorkdir,
      sidebarPinned,
      session,
      sessionMenuActions,
      sessionName,
      startMenuEdit,
      t
    ]
  )

  const { getActions: getMenuActions, handleMenuAction } = useSessionMenuActions(actionContext)
  const isDeleteDisabled = isStreamPending || showAwaitingApprovalBadge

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
      className="relative"
      style={{ cursor: 'pointer' }}
      onClick={handlePress}
      onMouseDown={handleMiddleMouseDown}
      onMouseUp={handleMiddleMouseUp}
      onAuxClick={handleAuxClick}>
      {showLeadingSlot && (
        <ResourceList.ItemLeadingSlot className={cn('relative', !rowState.renaming && channelIcon && 'rounded-sm')}>
          {!rowState.renaming && channelIcon ? (
            <img
              src={channelIcon}
              alt=""
              className="pointer-events-none absolute inset-0 m-auto size-3.5 rounded-[2px] object-contain transition-opacity duration-150 group-focus-within:opacity-0 group-hover:opacity-0"
            />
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
        <Tooltip title={t('common.archive')} delay={500}>
          <ResourceList.ItemAction
            aria-label={t('common.archive')}
            disabled={isDeleteDisabled}
            onClick={(event) => {
              event.stopPropagation()
              const deleteAction = getMenuActions().find((action) => action.id === 'session.delete')
              if (deleteAction) void handleMenuAction(deleteAction)
            }}>
            <Archive size={14} className="size-3.5!" />
          </ResourceList.ItemAction>
        </Tooltip>
      </ResourceList.ItemActions>
    </ResourceList.Item>
  )

  return (
    <ResourceListActionContextMenu item={session} getActions={getMenuActions} onAction={handleMenuAction}>
      {row}
    </ResourceListActionContextMenu>
  )
}

export default memo(SessionItem)
