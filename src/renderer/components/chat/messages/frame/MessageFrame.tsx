import dayjs from 'dayjs'
import { LoaderCircle, Target, Terminal } from 'lucide-react'
import type { FC } from 'react'
import React, { memo, useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, ScrollArea, Tooltip } from '@cherrystudio/ui'
import HorizontalScrollContainer from '@renderer/components/HorizontalScrollContainer'
import { useTimer } from '@renderer/hooks/useTimer'
import { scrollIntoView } from '@renderer/utils/dom'
import { canEditAssistantMessageParts } from '@renderer/utils/message/partsHelpers'
import { classNames, cn } from '@renderer/utils/style'
import type { BackgroundWorkTask } from '@shared/ai/agentSessionTurnOrigin'
import type { CherryMessagePart } from '@shared/data/types/message'
import { createUniqueModelId, type Model } from '@shared/data/types/model'
import { getScheduledRunReportPart } from '@shared/data/types/uiParts'

import CompactionAnchorBlock from '../blocks/CompactionAnchorBlock'
import { extractMessagePreview, IncomingAgentMessage } from '../blocks/IncomingAgentMessage'
import { McpWakeupMessageCard, parseMcpWakeupMessage } from '../blocks/McpWakeupMessageCard'
import { MessageDisclosure } from '../blocks/MessageDisclosure'
import MessageImageBlock from '../blocks/MessageImageBlock'
import { MessagePartsScopeProvider, useMessageParts } from '../blocks/MessagePartsContext'
import { getHoistedAttachments } from '../blocks/MessagePartsRenderer'
import MessageTimelineMarker from '../blocks/MessageTimelineMarker'
import { ScheduledRunReportCard } from '../blocks/ScheduledRunReportCard'
import { useScrollRuntimeNavigation } from '../list/ScrollOwnershipContext'
import SiblingNavigator from '../list/SiblingNavigator'
import {
  useMessageItemActions,
  useMessageListActions,
  useMessageListEditingId,
  useMessageListItemActivityState,
  useMessageListSelection,
  useMessageListUiSelectors,
  useMessageRenderConfig
} from '../MessageListProvider'
import { getSessionDeliveryProblem } from '../tools/agent/sessionDeliveryStatus'
import { defaultMessageRenderConfig, type MessageListItem } from '../types'
import { highlightLocatedMessage, LOCATE_HIGHLIGHT_DELAY_MS } from '../utils/dispatchLocateMessage'
import { getMessageListItemModel } from '../utils/messageListItem'
import { getScheduledRunReport } from '../utils/scheduledRunReport'
import { ContextHandoffDivider } from './ContextHandoffDivider'
import MessageAttachments from './MessageAttachments'
import MessageContent from './MessageContent'
import MessageErrorBoundary from './MessageErrorBoundary'
import MessageHeader from './MessageHeader'
import MessageMenuBar from './MessageMenuBar'
import { MessageUserLayout } from './MessageUserLayout'

const USER_MESSAGE_FOOTER_ACTIONS_CLASS =
  'absolute inset-0 flex items-center gap-2 opacity-0 transition-opacity duration-150 focus-within:opacity-100 has-[[data-slot=dropdown-menu-trigger][data-state=open]]:opacity-100 group-hover/message:opacity-100 no-hover:opacity-100'

interface Props {
  message: MessageListItem
  messageParts?: CherryMessagePart[]
  index?: number
  total?: number
  style?: React.CSSProperties
  isGrouped?: boolean
  isStreaming?: boolean
  onSelectContext?: (msgId: string) => void
  isGroupContextMessage?: boolean
  isHorizontalMultiModelLayout?: boolean
  isLatestAssistantMessage?: boolean
  aiDisclaimer?: string
  showModelIdentity?: boolean
  lockedMentionedModels?: Model[]
  messageTail?: React.ReactNode
  messageFooter?: React.ReactNode
}

const MessageItemContent: FC<Omit<Props, 'messageParts'>> = ({
  message,
  // assistant,
  index,
  isGrouped,
  onSelectContext,
  isGroupContextMessage,
  isHorizontalMultiModelLayout = false,
  isLatestAssistantMessage = false,
  aiDisclaimer,
  showModelIdentity = false,
  lockedMentionedModels,
  messageTail,
  messageFooter
}) => {
  const { t } = useTranslation()
  const actions = useMessageItemActions('frame', message)
  const renderConfig = useMessageRenderConfig() ?? defaultMessageRenderConfig
  const selection = useMessageListSelection()
  const messageUi = useMessageListUiSelectors()
  const isMultiSelectMode = selection?.isMultiSelectMode ?? false
  const isSelected = selection?.selectedMessageIds?.includes(message.id) ?? false
  // Use the message-embedded snapshot rather than re-resolving the live model
  // config: the snapshot is what the message was actually generated with.
  const model = getMessageListItemModel(message)

  const messageFont = renderConfig.messageFont
  const fontSize = renderConfig.fontSize
  const simplified = renderConfig.presentation === 'simplified'
  const messageStyle = renderConfig.messageStyle

  const messageContainerRef = useRef<HTMLDivElement>(null)
  const navigateWithScrollRuntime = useScrollRuntimeNavigation()
  const messageParts = useMessageParts(message.id)
  const [isMessageMenuOpen, setIsMessageMenuOpen] = useState(false)
  const editingMessageId = useMessageListEditingId()
  const { setTimeoutTimer } = useTimer()
  const editPolicy = actions.canEditMessage?.(message)
  const hasEditCapability = editPolicy ?? !!actions.editMessage
  const isAssistantMessage = message.role === 'assistant'
  const isUserMessage = message.role === 'user'
  const isTranslating = messageUi.isMessageTranslating?.(message.id) ?? false
  const canStartEditing =
    editPolicy ??
    (hasEditCapability && (!isAssistantMessage || (canEditAssistantMessageParts(messageParts) && !isTranslating)))
  const isEditing = editingMessageId === message.id
  const handleStartEditing = useCallback(
    (messageId: string) => {
      if (canStartEditing && messageId === message.id) {
        actions.startEditing?.(message, messageParts, {
          // Consumers apply locking only when there are multiple direct models.
          lockedMentionedModels
        })
      }
    },
    [actions, canStartEditing, lockedMentionedModels, message, messageParts]
  )

  const isLastMessage = index === 0 || !!isGrouped

  const activityState = useMessageListItemActivityState(message)
  const isProcessing = activityState.isProcessing
  const isStreamTarget = activityState.isStreamTarget
  const isApprovalAnchor = activityState.isApprovalAnchor
  const showMenuBar = !isEditing && !isStreamTarget && !isApprovalAnchor
  const isDeliveredAgentMessage = isUserMessage && Boolean(message.delivery) && !isMultiSelectMode && !isEditing
  const firstUserTextPart = isUserMessage
    ? messageParts.find((part): part is Extract<CherryMessagePart, { type: 'text' }> => part.type === 'text')
    : undefined
  const isTrustedMcpWakeup =
    message.wakeupKind === 'mcp-task' ||
    message.wakeupKind === 'mcp-events' ||
    message.delivery?.wakeupKind === 'mcp-task' ||
    message.delivery?.wakeupKind === 'mcp-events'
  const mcpWakeup =
    isUserMessage && isTrustedMcpWakeup && !isMultiSelectMode && !isEditing && firstUserTextPart?.text
      ? parseMcpWakeupMessage(firstUserTextPart.text)
      : null
  const isUserBubbleMessage =
    messageStyle === 'bubble' && isUserMessage && !isMultiSelectMode && !isDeliveredAgentMessage && !mcpWakeup
  const isAuthorHidden =
    !simplified &&
    !renderConfig.showMessageHeader &&
    messageStyle === 'bubble' &&
    (isAssistantMessage || (isUserMessage && isMultiSelectMode))
  // Side-by-side replies and selection still need the model, and deliveries their sender, to tell messages apart.
  const isHeaderHidden =
    isAuthorHidden && (isUserMessage ? !message.delivery : !isMultiSelectMode && !(isGrouped && showModelIdentity))
  const showContextMenu = simplified && !isMultiSelectMode && !isEditing && (showMenuBar || isAssistantMessage)
  const showAssistantFooterActions = showMenuBar && isAssistantMessage && message.isRunBoundary !== false && !simplified
  const showUserFooterActions =
    showMenuBar && !isAssistantMessage && !isMultiSelectMode && !isUserBubbleMessage && !simplified
  const keepAssistantFooterVisible = isLatestAssistantMessage || isMessageMenuOpen
  const assistantFooterVisibilityClass = keepAssistantFooterVisible
    ? 'opacity-100'
    : 'opacity-0 transition-opacity duration-150 focus-within:opacity-100 has-[[data-slot=dropdown-menu-trigger][data-state=open]]:opacity-100 group-hover/message:opacity-100 no-hover:opacity-100'

  const messageHighlightHandler = useCallback(
    (highlight: boolean = true) => {
      const messageContainer = messageContainerRef.current
      if (messageContainer) {
        if (!navigateWithScrollRuntime(messageContainer, 'center')) {
          scrollIntoView(messageContainer, { behavior: 'smooth', block: 'center', container: 'nearest' })
        }
        if (highlight) {
          setTimeoutTimer(
            'messageHighlightHandler',
            () => {
              if (messageContainerRef.current) highlightLocatedMessage(messageContainerRef.current)
            },
            LOCATE_HIGHLIGHT_DELAY_MS
          )
        }
      }
    },
    [navigateWithScrollRuntime, setTimeoutTimer]
  )

  useEffect(() => {
    return actions.bindMessageRuntime?.(message.id, {
      locateMessage: messageHighlightHandler,
      startEditing: () => {
        handleStartEditing(message.id)
      }
    })
  }, [actions, handleStartEditing, message.id, messageHighlightHandler])

  const handleStartNewContext = useCallback(() => {
    if (isMultiSelectMode || !actions.startNewContext) return
    actions.startNewContext?.()
  }, [actions, isMultiSelectMode])
  const canStartNewContext = !isMultiSelectMode && Boolean(actions.startNewContext)
  const handleStartNewContextKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (event.key !== 'Enter' && event.key !== ' ') return
      event.preventDefault()
      handleStartNewContext()
    },
    [handleStartNewContext]
  )

  const handleMessageSelectClick = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      if (!isMultiSelectMode) return
      if ((event.target as HTMLElement | null)?.closest('[role="checkbox"]')) return

      event.preventDefault()
      event.stopPropagation()
      actions.selectMessage?.(message.id, !isSelected)
    },
    [actions, isMultiSelectMode, isSelected, message.id]
  )

  // No checkbox is rendered past this point; useMessageSelectionController's selectableIds mirrors this exclusion.
  if (message.isContextBoundary) {
    return (
      <div
        aria-disabled={!canStartNewContext}
        className={cn('clear-context-divider flex-1', canStartNewContext ? 'cursor-pointer' : 'cursor-default')}
        onClick={handleStartNewContext}
        onKeyDown={handleStartNewContextKeyDown}
        role="button"
        tabIndex={canStartNewContext ? 0 : -1}>
        <MessageTimelineMarker
          role="presentation"
          className={cn(
            'mx-5 my-3',
            canStartNewContext && 'transition-colors duration-150 ease-out hover:text-muted-foreground'
          )}>
          <span>{t('chat.message.new.context')}</span>
        </MessageTimelineMarker>
      </div>
    )
  }

  const messageContentClassName = 'message-content-container mt-0 min-h-0 max-w-full'
  const messageContentStyle = {
    fontFamily: messageFont === 'serif' ? 'var(--font-family-serif)' : 'var(--font-family)',
    fontSize
  }
  const messageBody = (
    <MessageErrorBoundary>
      <MessageContent message={message} />
    </MessageErrorBoundary>
  )
  const scheduledRun = getScheduledRunReport(message)
  if (message.presentation === 'marker' || message.presentation === 'interrupted')
    return (
      <div data-message-id={message.id} className="message-timeline-marker w-full" style={messageContentStyle}>
        {message.presentation === 'interrupted' ? (
          <MessageTimelineMarker>{t('message.chat.completion.interrupted')}</MessageTimelineMarker>
        ) : messageParts[0]?.type === 'data-compaction-anchor' ? (
          <CompactionAnchorBlock partId={message.partIds?.[0]} data={messageParts[0].data} />
        ) : scheduledRun ? (
          <ScheduledRunReportCard
            message={message}
            delivery={message.delivery}
            scheduledRun={scheduledRun}
            reportText={getScheduledRunReportPart(messageParts)?.data.report}
            footer={<UserMessageNotice message={message} />}
          />
        ) : null}
      </div>
    )

  const plainMessageContent = (
    <>
      {isAssistantMessage && message.turnOrigin?.kind === 'goal-round' && (
        <GoalRoundLabel round={message.turnOrigin.round} />
      )}
      {isHorizontalMultiModelLayout ? (
        <ScrollArea
          data-ui="part:message-content"
          orientation={isMultiSelectMode ? 'none' : 'vertical'}
          className={messageContentClassName}
          style={messageContentStyle}
          viewportProps={{ tabIndex: 0, style: isMultiSelectMode ? undefined : { overflowY: 'auto' } }}>
          {messageBody}
        </ScrollArea>
      ) : (
        <div
          data-ui="part:message-content"
          className={cn(
            messageContentClassName,
            simplified &&
              isAssistantMessage &&
              'message-assistant-bubble w-fit rounded-3xl bg-muted/60 px-4 py-3 empty:hidden [&_.markdown>p:last-child]:mb-0!'
          )}
          style={{ ...messageContentStyle, overflowY: 'visible' }}>
          {messageBody}
        </div>
      )}
      {isAssistantMessage ? (
        <>
          {messageFooter}
          {messageTail}
        </>
      ) : (
        <UserMessageNotice message={message} />
      )}
    </>
  )

  const userFooter = showUserFooterActions ? (
    <div className="MessageFooter relative mt-1 flex min-h-6.5 max-w-full shrink-0 items-center text-xs leading-none text-foreground-tertiary">
      <div className={USER_MESSAGE_FOOTER_ACTIONS_CLASS}>
        <MessageMenuBar
          message={message}
          isLastMessage={isLastMessage}
          isAssistantMessage={false}
          isGrouped={isGrouped}
          isProcessing={isProcessing}
          messageContainerRef={messageContainerRef as React.RefObject<HTMLDivElement>}
          onStartEditing={canStartEditing ? handleStartEditing : undefined}
          onSelectContext={onSelectContext}
          variant="header"
        />
        <SiblingNavigator messageId={message.id} />
      </div>
    </div>
  ) : undefined

  const assistantFooter = showAssistantFooterActions ? (
    <div
      className={cn(
        'MessageFooter mt-1 flex min-h-6.5 shrink-0 items-center justify-between gap-1.5 text-xs leading-none',
        assistantFooterVisibilityClass
      )}>
      <HorizontalScrollContainer
        classNames={{
          // Offset the first icon's inset without shrinking its hit area or moving the trailing stats.
          container: '-ms-1.5 max-w-none',
          content: 'flex-1 flex-row items-center justify-between'
        }}>
        <MessageMenuBar
          message={message}
          isLastMessage={isLatestAssistantMessage}
          aiDisclaimer={aiDisclaimer}
          forceVisible={isMessageMenuOpen}
          isAssistantMessage={isAssistantMessage}
          isGrouped={isGrouped}
          isProcessing={isProcessing}
          messageContainerRef={messageContainerRef as React.RefObject<HTMLDivElement>}
          onStartEditing={hasEditCapability ? handleStartEditing : undefined}
          onMenuOpenChange={setIsMessageMenuOpen}
          onSelectContext={onSelectContext}
          showTime={isHeaderHidden}
        />
      </HorizontalScrollContainer>
      <SiblingNavigator messageId={message.id} />
    </div>
  ) : undefined

  const handoff = message.contextHandoff

  return (
    <>
      {handoff && (
        <ContextHandoffDivider
          state="committed"
          mode={handoff.mode}
          fromAgent={handoff.fromAgent}
          toAgent={handoff.toAgent}
          deltaMessageCount={handoff.deltaMessageCount}
        />
      )}
      <div
        key={message.id}
        className={cn(
          classNames({
            'message group/message transform-[translateZ(0)] relative flex w-full flex-col rounded-[10px] pt-2.5 pb-0 transition-colors duration-300 will-change-transform [&:hover_.menubar]:opacity-100 [&_.menubar.show]:opacity-100 [&_.menubar]:opacity-0 [&_.menubar]:transition-opacity [&_.menubar]:duration-200 [&_.menubar:focus-within]:opacity-100 no-hover:[&_.menubar]:opacity-100': true,
            'message-assistant': isAssistantMessage,
            'message-user': isUserMessage && !isDeliveredAgentMessage,
            'message-delivered': isDeliveredAgentMessage,
            'message-system': message.role === 'system',
            'pt-4 pb-1.5': simplified && isUserBubbleMessage,
            'bg-muted px-3 pb-2 opacity-70 outline-offset-[-1px] [outline:1px_solid_var(--border)]': isEditing,
            'cursor-pointer': isMultiSelectMode,
            'focus-visible:inset-ring-1 focus-visible:inset-ring-ring': showContextMenu
          })
        )}
        aria-disabled={isEditing ? true : undefined}
        tabIndex={showContextMenu ? 0 : undefined}
        ref={messageContainerRef}
        onClickCapture={handleMessageSelectClick}>
        {isAssistantMessage && message.turnOrigin?.kind === 'background-work' && (
          <BackgroundWorkDivider message={message} />
        )}
        {mcpWakeup ? (
          <div className="flex w-full flex-col items-center">
            <McpWakeupMessageCard id={message.id} wakeup={mcpWakeup} />
            <UserMessageNotice message={message} />
          </div>
        ) : isDeliveredAgentMessage && message.delivery ? (
          <DeliveredAgentMessage
            message={message}
            delivery={message.delivery}
            messageFont={messageFont}
            fontSize={fontSize}
          />
        ) : isUserBubbleMessage ? (
          <UserBubbleMessage
            simplified={simplified}
            message={message}
            isLastMessage={isLastMessage}
            isGrouped={isGrouped}
            isProcessing={isProcessing}
            messageContainerRef={messageContainerRef as React.RefObject<HTMLDivElement>}
            onStartEditing={canStartEditing ? handleStartEditing : undefined}
            onSelectContext={onSelectContext}
            messageFont={messageFont}
            fontSize={fontSize}
            isEditing={isEditing}
          />
        ) : (
          <MessageHeader
            message={message}
            model={model}
            key={model ? createUniqueModelId(model.provider, model.id) : ''}
            isGroupContextMessage={isGroupContextMessage}
            showModelIdentity={showModelIdentity || isAuthorHidden}
            showHeader={isHeaderHidden ? false : message.showHeader}
            showAuthor={!isAuthorHidden}
            contentSlot={plainMessageContent}
            footerSlot={userFooter ?? assistantFooter}
          />
        )}
        {showContextMenu && (
          <MessageMenuBar
            message={message}
            isLastMessage={isLastMessage}
            isAssistantMessage={isAssistantMessage}
            isGrouped={isGrouped}
            isProcessing={isProcessing}
            messageContainerRef={messageContainerRef as React.RefObject<HTMLDivElement>}
            onStartEditing={canStartEditing ? handleStartEditing : undefined}
            onSelectContext={onSelectContext}
            variant="context"
            contextDetailsOnly={!showMenuBar || (isAssistantMessage && message.isRunBoundary === false)}
          />
        )}
        {isUserMessage && !isMultiSelectMode && !isEditing && messageFooter}
      </div>
    </>
  )
}

const MessageItem: FC<Props> = ({ message, messageParts, ...props }) => {
  const content = <MessageItemContent message={message} {...props} />
  if (!messageParts) return content

  return (
    <MessagePartsScopeProvider messageId={message.id} parts={messageParts}>
      {content}
    </MessagePartsScopeProvider>
  )
}

export default memo(MessageItem)

/** Sits with the content because it explains a reply that has no user message above it, with or without a header. */
const GoalRoundLabel: FC<{ round: number }> = ({ round }) => {
  const { t } = useTranslation()
  return (
    <div className="mb-1 flex min-h-5 items-center gap-1 text-xs text-foreground-tertiary">
      <Target aria-hidden="true" className="size-3.5 shrink-0" />
      <span className="min-w-0 truncate">{t('agent.session_turn_origin.goal_round', { round })}</span>
    </div>
  )
}

const SIGNAL_NAMES: Record<number, string> = {
  1: 'SIGHUP',
  2: 'SIGINT',
  3: 'SIGQUIT',
  6: 'SIGABRT',
  9: 'SIGKILL',
  13: 'SIGPIPE',
  15: 'SIGTERM'
}

function signalLabel(signal: number): string {
  return SIGNAL_NAMES[signal] ?? String(signal)
}

/** Turns a task's exit code or stop reason into a short outcome phrase for the divider's detail list. */
function backgroundTaskOutcome(task: BackgroundWorkTask): { key: string; code?: number; signal?: string } | undefined {
  if (task.processKind === 'lost') return { key: 'agent.background_work.process_lost' }
  if (task.processKind) return undefined
  if (task.stopReason === 'deadline') return { key: 'agent.background_work.timed_out' }
  if (task.stopReason && task.stopReason !== 'root_exited') return { key: 'agent.background_work.stopped' }
  if (typeof task.exitCode === 'number')
    return task.exitCode === 0
      ? { key: 'agent.background_work.exit_success', code: 0 }
      : { key: 'agent.background_work.exit_failure', code: task.exitCode }
  if (typeof task.signal === 'number' && task.signal > 0)
    return { key: 'agent.background_work.signaled', signal: signalLabel(task.signal) }
  return undefined
}

function formatTaskDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000))
  if (total < 60) return `${total}s`
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  return seconds ? `${minutes}m ${seconds}s` : `${minutes}m`
}

function formatTaskClock(ts: number): string {
  const d = new Date(ts)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/** Shortens an absolute path to its last two segments, keeping the platform's separator. */
function shortTaskPath(path: string): string {
  const sep = path.includes('\\') ? '\\' : '/'
  const parts = path.split(/[\\/]+/).filter(Boolean)
  if (parts.length <= 2) return path
  return `…${sep}${parts.slice(-2).join(sep)}`
}

/**
 * Timeline divider above a reply that answers a background task completion — the same dashed-anchor
 * layout as the cross-session delivery line, so the wake-up reply reads as a new turn.
 */
const BackgroundWorkDivider: FC<{ message: MessageListItem }> = ({ message }) => {
  const { t } = useTranslation()
  const [copiedTask, setCopiedTask] = useState<string | null>(null)
  const tasks = message.turnOrigin?.kind === 'background-work' ? message.turnOrigin.tasks : undefined
  const label =
    tasks && tasks.length > 1
      ? t('agent.session_turn_origin.background_work_many', { count: tasks.length })
      : t('agent.session_turn_origin.background_work')
  const copyTask = (task: BackgroundWorkTask) => {
    if (!task.command) return
    void navigator.clipboard
      .writeText(task.command)
      .then(() => {
        setCopiedTask(task.executionId)
        window.setTimeout(() => setCopiedTask((current) => (current === task.executionId ? null : current)), 1500)
      })
      .catch(() => {})
  }
  const rule = <div aria-hidden="true" className="h-0 min-w-6 flex-1 border-t border-dashed border-border-subtle" />
  if (!tasks?.length)
    return (
      <div
        data-ui="chat.background-work-divider"
        className="my-3 flex w-full items-center gap-2 text-xs text-muted-foreground">
        {rule}
        <span className="flex min-w-0 max-w-[min(42rem,85%)] shrink-0 items-center gap-1.5">
          <Terminal aria-hidden="true" className="size-3.5 shrink-0 opacity-75" />
          <span className="min-w-0 truncate font-normal">{label}</span>
        </span>
        {rule}
      </div>
    )
  // Like the cross-session delivery line, the divider opens to show the tasks the turn continued.
  return (
    <MessageDisclosure.Root disclosureKey={`background-work:${message.id}`} messageId={message.id} expandInCapture>
      <div
        data-ui="chat.background-work-divider"
        className="my-3 flex w-full items-center gap-2 text-xs text-muted-foreground">
        {rule}
        <MessageDisclosure.Header className="min-w-0 max-w-[min(42rem,85%)] shrink-0">
          <MessageDisclosure.Trigger className="min-w-0">
            <Terminal aria-hidden="true" className="size-3.5 shrink-0 opacity-75" />
            <span className="min-w-0 truncate font-normal">{label}</span>
          </MessageDisclosure.Trigger>
        </MessageDisclosure.Header>
        {rule}
      </div>
      <MessageDisclosure.Content className="mx-auto mb-2 w-full max-w-[min(48rem,100%)] rounded-xl bg-muted/60 px-4 py-3 text-[13px] leading-5">
        <ul className="space-y-3">
          {tasks.map((task) => {
            const outcome = backgroundTaskOutcome(task)
            const outcomeValues = outcome
              ? {
                  ...(outcome.code !== undefined ? { code: outcome.code } : {}),
                  ...(outcome.signal !== undefined ? { signal: outcome.signal } : {})
                }
              : undefined
            const headline = task.command ?? task.executionId
            const meta = [
              task.durationMs !== undefined ? formatTaskDuration(task.durationMs) : undefined,
              task.completedAt !== undefined ? formatTaskClock(task.completedAt) : undefined
            ].filter((value): value is string => Boolean(value))
            return (
              <li key={task.executionId} className="flex flex-col gap-1">
                <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                  <code
                    className="min-w-0 max-w-full truncate font-mono text-xs text-foreground"
                    title={task.command ? `${task.command} (${task.executionId})` : task.executionId}>
                    {headline}
                  </code>
                  {outcome && (
                    <span className="text-xs text-muted-foreground">
                      {t(outcome.key, outcomeValues && Object.keys(outcomeValues).length ? outcomeValues : undefined)}
                    </span>
                  )}
                  {task.command && (
                    <button
                      type="button"
                      className="ml-auto shrink-0 cursor-pointer text-[11px] text-muted-foreground transition-colors hover:text-foreground"
                      onClick={() => copyTask(task)}>
                      {copiedTask === task.executionId ? t('common.copied') : t('common.copy')}
                    </button>
                  )}
                </div>
                {(meta.length > 0 || task.cwd || task.cleanup === 'confirmed') && (
                  <div className="flex flex-wrap items-center gap-x-2 text-[11px] text-muted-foreground">
                    {meta.length > 0 && <span>{meta.join(' · ')}</span>}
                    {task.cwd && (
                      <span className="min-w-0 truncate" title={task.cwd}>
                        {shortTaskPath(task.cwd)}
                      </span>
                    )}
                    {task.cleanup === 'confirmed' && (
                      <span title={t('agent.background_work.cleaned_hint')}>{t('agent.background_work.cleaned')}</span>
                    )}
                  </div>
                )}
                {task.outputTail && (
                  <ScrollArea type="auto" className="max-h-32 rounded-md bg-background/60">
                    <pre className="px-2 py-1 font-mono text-[11px] leading-4 text-muted-foreground">
                      {task.outputTail}
                    </pre>
                  </ScrollArea>
                )}
              </li>
            )
          })}
        </ul>
      </MessageDisclosure.Content>
    </MessageDisclosure.Root>
  )
}

const UserMessageNotice: FC<{ message: MessageListItem }> = ({ message }) => {
  const { t } = useTranslation()
  const { resendUnsentMessage, editUnsentMessage } = useMessageListActions('frame')
  if (message.role === 'user' && message.status !== 'paused' && message.waitingForModel)
    return (
      <div role="status" className="mt-1 flex items-center gap-1.5 text-xs text-muted-foreground">
        <LoaderCircle aria-hidden className="size-3 shrink-0 motion-safe:animate-spin" />
        {t('agent.session_delivery.waiting_for_model')}
      </div>
    )
  if (message.role !== 'user' || message.status !== 'paused' || !resendUnsentMessage || !editUnsentMessage) return null
  return (
    <div className="mt-1 flex max-w-full flex-wrap items-center gap-1 text-foreground-tertiary text-xs">
      <span>{t('agent.unsent_message.label')}</span>
      <Button variant="ghost" size="sm" onClick={() => resendUnsentMessage(message)}>
        {t('agent.unsent_message.resend')}
      </Button>
      <Button variant="ghost" size="sm" onClick={() => editUnsentMessage(message)}>
        {t('agent.unsent_message.edit')}
      </Button>
    </div>
  )
}

const DeliveredAgentMessage = ({
  message,
  delivery,
  messageFont,
  fontSize
}: {
  message: MessageListItem
  delivery: NonNullable<MessageListItem['delivery']>
  messageFont: string
  fontSize: number
}) => {
  const { t } = useTranslation()
  const actions = useMessageListActions('frame')
  const messageParts = useMessageParts(message.id)
  const hoistNonImageFiles = !!(actions.previewInputFile || actions.previewFile || actions.openFile)
  const attachments = getHoistedAttachments(messageParts, message.id, hoistNonImageFiles)

  const senderSessionLabel = delivery.senderSnapshot?.sessionName.trim() || delivery.sender.sessionId
  const senderAgentLabel = delivery.senderSnapshot?.agentName.trim() || delivery.sender.agentId
  const senderLabel = t('agent.session_delivery.from', {
    agent: senderAgentLabel,
    session: senderSessionLabel
  })
  const failureLabel = getSessionDeliveryProblem(delivery.status, delivery.outcome, t)
  const failureReason = failureLabel ? delivery.error?.message : undefined
  const label = failureLabel ? `${senderLabel} · ${failureLabel}` : senderLabel

  const firstTextPart = messageParts.find(
    (part): part is Extract<CherryMessagePart, { type: 'text' }> => part.type === 'text'
  )
  const previewText = extractMessagePreview(firstTextPart?.text)
  const messageContentStyle = {
    fontFamily: messageFont === 'serif' ? 'var(--font-family-serif)' : 'var(--font-family)',
    fontSize,
    overflowY: 'visible' as const
  }

  return (
    <div className="flex w-full gap-2.5">
      <span aria-hidden="true" className="w-[30px] shrink-0" />
      <div className="flex min-w-0 flex-1 flex-col items-start">
        <IncomingAgentMessage
          disclosureKey={`session-delivery:${message.id}`}
          messageId={message.id}
          defaultExpanded={Boolean(failureLabel) || message.status === 'paused'}
          variant="timeline"
          data-testid="delivered-agent-message"
          title={senderLabel}
          titleAction={
            actions.navigateToRoute
              ? {
                  title: t('message.tools.sessionCreate.open'),
                  ariaDescription: failureReason,
                  onClick: () =>
                    void actions.navigateToRoute?.({
                      path: '/app/agents',
                      query: { sessionId: delivery.sender.sessionId }
                    })
                }
              : undefined
          }
          previewText={previewText}
          badge={
            failureLabel ? (
              <Tooltip content={failureReason ? `${label} · ${failureReason}` : label}>
                <span className="shrink-0 text-xs text-error">{failureLabel}</span>
              </Tooltip>
            ) : undefined
          }
          footer={<UserMessageNotice message={message} />}>
          {(attachments.images.length > 0 || attachments.files.length > 0) && (
            <div className="mb-2 flex max-w-full flex-col items-start">
              {attachments.images.length > 0 && (
                <MessageImageBlock sources={attachments.images} thumbnail className="mb-2 justify-start" />
              )}
              {attachments.files.map((file) => (
                <MessageAttachments
                  key={file.key}
                  handle={file.handle}
                  inputFilePreview={file.inputFilePreview}
                  name={file.name}
                  ext={file.ext}
                  createdAt={message.createdAt}
                />
              ))}
            </div>
          )}
          <div
            data-ui="part:message-content"
            className="message-content-container mt-0 w-full max-w-full"
            style={messageContentStyle}>
            <MessageErrorBoundary>
              <MessageContent message={message} hoistAttachments />
            </MessageErrorBoundary>
          </div>
        </IncomingAgentMessage>
      </div>
    </div>
  )
}

const UserBubbleMessage = ({
  simplified,
  message,
  isLastMessage,
  isGrouped,
  isProcessing,
  messageContainerRef,
  onStartEditing,
  onSelectContext,
  messageFont,
  fontSize,
  isEditing
}: {
  simplified: boolean
  message: MessageListItem
  isLastMessage: boolean
  isGrouped?: boolean
  isProcessing: boolean
  messageContainerRef: React.RefObject<HTMLDivElement>
  onStartEditing?: (messageId: string) => void
  onSelectContext?: (msgId: string) => void
  messageFont: string
  fontSize: number
  isEditing: boolean
}) => {
  const messageParts = useMessageParts(message.id)
  const { openFile, previewFile, previewInputFile } = useMessageListActions('frame')
  const hoistNonImageFiles = !!(previewInputFile || previewFile || openFile)
  const attachments = getHoistedAttachments(messageParts, message.id, hoistNonImageFiles)

  return (
    <div className="flex w-full flex-col items-end">
      <MessageUserLayout>
        {(attachments.images.length > 0 || attachments.files.length > 0) && (
          <div className="flex max-w-full flex-col items-end">
            {attachments.images.length > 0 && (
              <MessageImageBlock sources={attachments.images} thumbnail className="mb-2 justify-end" />
            )}
            {attachments.files.map((file) => (
              <MessageAttachments
                key={file.key}
                handle={file.handle}
                inputFilePreview={file.inputFilePreview}
                name={file.name}
                ext={file.ext}
                createdAt={message.createdAt}
              />
            ))}
          </div>
        )}
        <div
          data-ui="part:message-content"
          className={cn(
            'message-content-container mt-0 max-w-full self-end rounded-[10px] bg-[var(--chat-user)] px-4 py-2.5 empty:hidden has-[.code-block]:w-full [&_.block-wrapper:last-child>*:last-child]:mb-0! [&_.markdown>p:last-child]:mb-0!',
            simplified && 'message-user-bubble-emphasized rounded-3xl text-foreground'
          )}
          style={{
            fontFamily: messageFont === 'serif' ? 'var(--font-family-serif)' : 'var(--font-family)',
            fontSize,
            overflowY: 'visible'
          }}>
          <MessageErrorBoundary>
            <MessageContent message={message} hoistAttachments />
          </MessageErrorBoundary>
        </div>
        <UserMessageNotice message={message} />
      </MessageUserLayout>
      {!isEditing && !simplified && (
        <div className="MessageFooter relative mt-1 flex min-h-6.5 w-full max-w-full items-center justify-end text-xs leading-none text-foreground-tertiary">
          <div className={cn(USER_MESSAGE_FOOTER_ACTIONS_CLASS, 'justify-end')}>
            <span className="shrink-0">{dayjs(message.updatedAt ?? message.createdAt).format('MM/DD HH:mm')}</span>
            <MessageMenuBar
              message={message}
              isLastMessage={isLastMessage}
              isAssistantMessage={false}
              isGrouped={isGrouped}
              isProcessing={isProcessing}
              messageContainerRef={messageContainerRef}
              onStartEditing={onStartEditing}
              onSelectContext={onSelectContext}
              variant="header"
            />
            <SiblingNavigator messageId={message.id} />
          </div>
        </div>
      )}
    </div>
  )
}
