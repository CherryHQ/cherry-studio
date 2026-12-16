import dayjs from 'dayjs'
import { LoaderCircle } from 'lucide-react'
import type { FC } from 'react'
import React, { memo, useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Badge, Button, ScrollArea, Tooltip } from '@cherrystudio/ui'
import HorizontalScrollContainer from '@renderer/components/HorizontalScrollContainer'
import { useTimer } from '@renderer/hooks/useTimer'
import { scrollIntoView } from '@renderer/utils/dom'
import { canEditAssistantMessageParts } from '@renderer/utils/message/partsHelpers'
import { classNames, cn } from '@renderer/utils/style'
import type { AgentSessionScheduledRun } from '@shared/ai/agentSessionDelivery'
import type { CherryMessagePart } from '@shared/data/types/message'
import { createUniqueModelId, type Model } from '@shared/data/types/model'

import CompactionAnchorBlock from '../blocks/CompactionAnchorBlock'
import { extractMessagePreview, IncomingAgentMessage } from '../blocks/IncomingAgentMessage'
import { McpWakeupMessageCard, parseMcpWakeupMessage } from '../blocks/McpWakeupMessageCard'
import MessageImageBlock from '../blocks/MessageImageBlock'
import { MessagePartsScopeProvider, useMessageParts } from '../blocks/MessagePartsContext'
import { getHoistedAttachments } from '../blocks/MessagePartsRenderer'
import MessageTimelineMarker from '../blocks/MessageTimelineMarker'
import { useScrollRuntimeNavigation } from '../list/ScrollOwnershipContext'
import SiblingNavigator from '../list/SiblingNavigator'
import {
  useMessageListActions,
  useMessageListEditingId,
  useMessageListItemActivityState,
  useMessageListSelection,
  useMessageListUiSelectors,
  useMessageRenderConfig
} from '../MessageListProvider'
import { defaultMessageRenderConfig, type MessageListItem } from '../types'
import { getMessageListItemModel } from '../utils/messageListItem'
import { formatScheduledRunReportLabel, getScheduledRunReport } from '../utils/scheduledRunReport'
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
  hideMenuBar?: boolean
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
  hideMenuBar = false,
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
  const actions = useMessageListActions()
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
  const messageStyle = renderConfig.messageStyle

  const messageContainerRef = useRef<HTMLDivElement>(null)
  const navigateWithScrollRuntime = useScrollRuntimeNavigation()
  const messageParts = useMessageParts(message.id)
  const [isMessageMenuOpen, setIsMessageMenuOpen] = useState(false)
  const editingMessageId = useMessageListEditingId()
  const { setTimeoutTimer } = useTimer()
  const canEditMessage = !!actions.editMessage
  const isAssistantMessage = message.role === 'assistant'
  const isUserMessage = message.role === 'user'
  const isTranslating = messageUi.isMessageTranslating?.(message.id) ?? false
  const canStartEditing =
    actions.canEditMessage?.(message) ??
    (canEditMessage && (!isAssistantMessage || (canEditAssistantMessageParts(messageParts) && !isTranslating)))
  const isEditing = editingMessageId === message.id
  const handleStartEditing = useCallback(
    (messageId: string) => {
      if (canStartEditing && messageId === message.id) {
        actions.startEditing?.(message, messageParts, { lockedMentionedModels })
      }
    },
    [actions, canStartEditing, lockedMentionedModels, message, messageParts]
  )

  const isLastMessage = index === 0 || !!isGrouped

  const activityState = useMessageListItemActivityState(message)
  const isProcessing = activityState.isProcessing
  const isStreamTarget = activityState.isStreamTarget
  const isApprovalAnchor = activityState.isApprovalAnchor
  const showMenuBar = !hideMenuBar && !isEditing && !isStreamTarget && !isApprovalAnchor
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
  // Every mode keeps the marker, so no layout falls back to showing the report text.
  const scheduledRun = getScheduledRunReport(message)
  const isUserBubbleMessage =
    messageStyle === 'bubble' &&
    isUserMessage &&
    !isMultiSelectMode &&
    !isDeliveredAgentMessage &&
    !mcpWakeup &&
    !scheduledRun
  const showAssistantFooterActions = showMenuBar && isAssistantMessage && message.isRunBoundary !== false
  const showUserFooterActions = showMenuBar && !isAssistantMessage && !isMultiSelectMode && !isUserBubbleMessage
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
              const classList = messageContainerRef.current?.classList
              classList?.add('animation-locate-highlight')

              const handleAnimationEnd = () => {
                classList?.remove('animation-locate-highlight')
                messageContainerRef.current?.removeEventListener('animationend', handleAnimationEnd)
              }

              messageContainerRef.current?.addEventListener('animationend', handleAnimationEnd)
            },
            500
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
        <div className="mx-5 my-4 flex items-center gap-2 text-sm text-foreground-tertiary">
          <hr className="flex-1 border-dashed border-border" />
          <span>{t('chat.message.new.context')}</span>
          <hr className="flex-1 border-dashed border-border" />
        </div>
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
  if (message.presentation === 'marker' || message.presentation === 'interrupted')
    return (
      <div data-message-id={message.id} className="message-timeline-marker w-full" style={messageContentStyle}>
        {message.presentation === 'interrupted' ? (
          <MessageTimelineMarker>{t('message.chat.completion.interrupted')}</MessageTimelineMarker>
        ) : messageParts[0]?.type === 'data-compaction-anchor' ? (
          <CompactionAnchorBlock partId={message.partIds?.[0]} data={messageParts[0].data} />
        ) : null}
      </div>
    )

  const plainMessageContent = (
    <>
      {isHorizontalMultiModelLayout ? (
        <ScrollArea
          data-ui="part:message-content"
          className={messageContentClassName}
          style={messageContentStyle}
          viewportProps={{ tabIndex: 0, style: { overflowY: 'auto' } }}>
          {messageBody}
        </ScrollArea>
      ) : (
        <div
          data-ui="part:message-content"
          className={messageContentClassName}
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
          onStartEditing={canStartEditing ? handleStartEditing : undefined}
          onMenuOpenChange={setIsMessageMenuOpen}
          onSelectContext={onSelectContext}
        />
      </HorizontalScrollContainer>
      <SiblingNavigator messageId={message.id} />
    </div>
  ) : hideMenuBar && aiDisclaimer ? (
    <div className="mt-1 text-end text-xs leading-5 text-muted-foreground">{aiDisclaimer}</div>
  ) : undefined

  return (
    <div
      key={message.id}
      className={cn(
        classNames({
          'message group/message transform-[translateZ(0)] relative flex w-full flex-col rounded-[10px] pt-2.5 pb-0 transition-colors duration-300 will-change-transform [&:hover_.menubar]:opacity-100 [&_.menubar.show]:opacity-100 [&_.menubar]:opacity-0 [&_.menubar]:transition-opacity [&_.menubar]:duration-200 [&_.menubar:focus-within]:opacity-100 no-hover:[&_.menubar]:opacity-100': true,
          'message-assistant': isAssistantMessage,
          'message-user': isUserMessage && !isDeliveredAgentMessage,
          'message-delivered': isDeliveredAgentMessage,
          'message-system': message.role === 'system',
          'bg-muted px-3 pb-2 opacity-70 outline-offset-[-1px] [outline:1px_solid_var(--border)]': isEditing,
          'cursor-pointer': isMultiSelectMode
        })
      )}
      aria-disabled={isEditing ? true : undefined}
      ref={messageContainerRef}
      onClickCapture={handleMessageSelectClick}>
      {scheduledRun ? (
        <ScheduledRunReportMarker message={message} delivery={message.delivery} scheduledRun={scheduledRun} />
      ) : mcpWakeup ? (
        <div className="flex w-full flex-col items-center">
          <McpWakeupMessageCard id={message.id} wakeup={mcpWakeup} />
          <UserMessageNotice message={message} />
        </div>
      ) : isDeliveredAgentMessage && message.delivery ? (
        <DeliveredAgentMessage
          message={message}
          delivery={message.delivery}
          isLastMessage={isLastMessage}
          isGrouped={isGrouped}
          isProcessing={isProcessing}
          showFooterActions={showUserFooterActions}
          messageContainerRef={messageContainerRef as React.RefObject<HTMLDivElement>}
          onStartEditing={canStartEditing ? handleStartEditing : undefined}
          onSelectContext={onSelectContext}
          messageFont={messageFont}
          fontSize={fontSize}
        />
      ) : isUserBubbleMessage ? (
        <UserBubbleMessage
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
          showModelIdentity={showModelIdentity}
          showHeader={message.showHeader}
          contentSlot={plainMessageContent}
          footerSlot={userFooter ?? assistantFooter}
        />
      )}
    </div>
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

const UserMessageNotice: FC<{ message: MessageListItem }> = ({ message }) => {
  const { t } = useTranslation()
  const { resendUnsentMessage, editUnsentMessage } = useMessageListActions()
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

/** A task run's report is written for the Agent, so the user sees only this marker and the relay reply. */
const ScheduledRunReportMarker: FC<{
  message: MessageListItem
  /** Absent on a forked copy, which keeps only the report's run. */
  delivery: MessageListItem['delivery']
  scheduledRun: AgentSessionScheduledRun
}> = ({ message, delivery, scheduledRun }) => {
  const { t } = useTranslation()
  const { navigateToRoute } = useMessageListActions()
  const failed = delivery?.status === 'failed' || delivery?.outcome === 'failed'
  const label = formatScheduledRunReportLabel(t, scheduledRun, delivery?.senderSnapshot?.sessionName)
  return (
    <div data-testid="scheduled-run-report-marker" className="my-1 flex w-full flex-col items-center">
      <div className="flex w-full min-w-0 items-center gap-2 text-xs text-muted-foreground">
        <span aria-hidden className="h-0 min-w-6 flex-1 border-t border-dashed border-border-subtle" />
        <span className="min-w-0 truncate">{label}</span>
        {failed && (
          <Tooltip content={delivery?.error?.message ?? label}>
            <Badge
              variant="outline"
              className="h-5 shrink-0 border-error-border bg-error-subtle px-1.5 text-error-subtle-foreground">
              {t('agent.session_delivery.status.failed')}
            </Badge>
          </Tooltip>
        )}
        {navigateToRoute && (
          <Button
            variant="ghost"
            size="sm"
            className="shrink-0"
            onClick={() =>
              void navigateToRoute({
                path: '/app/scheduled-tasks',
                query: { taskId: scheduledRun.taskId, runId: scheduledRun.runId }
              })
            }>
            {t('agent.session_delivery.scheduled_run.open')}
          </Button>
        )}
        <span aria-hidden className="h-0 min-w-6 flex-1 border-t border-dashed border-border-subtle" />
      </div>
      <UserMessageNotice message={message} />
    </div>
  )
}

const DeliveredAgentMessage = ({
  message,
  delivery,
  isLastMessage,
  isGrouped,
  isProcessing,
  showFooterActions,
  messageContainerRef,
  onStartEditing,
  onSelectContext,
  messageFont,
  fontSize
}: {
  message: MessageListItem
  delivery: NonNullable<MessageListItem['delivery']>
  isLastMessage: boolean
  isGrouped?: boolean
  isProcessing: boolean
  showFooterActions: boolean
  messageContainerRef: React.RefObject<HTMLDivElement>
  onStartEditing?: (messageId: string) => void
  onSelectContext?: (msgId: string) => void
  messageFont: string
  fontSize: number
}) => {
  const { t } = useTranslation()
  const actions = useMessageListActions()
  const messageParts = useMessageParts(message.id)
  const hoistNonImageFiles = !!(actions.previewInputFile || actions.previewFile || actions.openFile)
  const attachments = getHoistedAttachments(messageParts, message.id, hoistNonImageFiles)

  const senderSessionLabel = delivery.senderSnapshot?.sessionName.trim() || delivery.sender.sessionId
  const senderAgentLabel = delivery.senderSnapshot?.agentName.trim() || delivery.sender.agentId
  const senderLabel = t('agent.session_delivery.from', {
    agent: senderAgentLabel,
    session: senderSessionLabel
  })
  const failed = delivery.status === 'failed' || delivery.outcome === 'failed'
  const failureLabel = failed ? t('agent.session_delivery.status.failed') : undefined
  const failureReason = failed ? delivery.error?.message : undefined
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
    <div className="flex w-full flex-col items-start">
      <IncomingAgentMessage
        disclosureKey={`session-delivery:${message.id}`}
        messageId={message.id}
        defaultExpanded={failed || Boolean(message.waitingForModel) || message.status === 'paused'}
        data-testid="delivered-agent-message"
        title={senderLabel}
        previewText={previewText}
        badge={
          failureLabel ? (
            <Tooltip content={failureReason ? `${label} · ${failureReason}` : label}>
              <Badge
                variant="outline"
                className="h-5 shrink-0 border-error-border bg-error-subtle px-1.5 text-error-subtle-foreground">
                {failureLabel}
              </Badge>
            </Tooltip>
          ) : undefined
        }
        action={
          actions.navigateToRoute
            ? {
                label: t('message.tools.sessionCreate.open'),
                ariaDescription: failureReason,
                onClick: () =>
                  void actions.navigateToRoute?.({
                    path: '/app/agents',
                    query: { sessionId: delivery.sender.sessionId }
                  })
              }
            : undefined
        }
        footer={
          <>
            <UserMessageNotice message={message} />
            {showFooterActions && (
              <div className="MessageFooter relative mt-1 flex min-h-6.5 max-w-full shrink-0 items-center text-xs leading-none text-foreground-tertiary">
                <div className={USER_MESSAGE_FOOTER_ACTIONS_CLASS}>
                  <span className="shrink-0">
                    {dayjs(message.updatedAt ?? message.createdAt).format('MM/DD HH:mm')}
                  </span>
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
          </>
        }>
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
          className="message-content-container mt-0 max-w-full"
          style={messageContentStyle}>
          <MessageErrorBoundary>
            <MessageContent message={message} hoistAttachments />
          </MessageErrorBoundary>
        </div>
      </IncomingAgentMessage>
    </div>
  )
}

const UserBubbleMessage = ({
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
  const { openFile, previewFile, previewInputFile } = useMessageListActions()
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
          className="message-content-container mt-0 max-w-full self-end rounded-[10px] bg-[var(--chat-user)] px-4 py-2.5 empty:hidden has-[.code-block]:w-full [&_.block-wrapper:last-child>*:last-child]:mb-0! [&_.markdown>p:last-child]:mb-0!"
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
      {!isEditing && (
        <div className="MessageFooter relative mt-1 mr-[30px] flex min-h-6.5 w-[calc(100%-30px)] max-w-full items-center justify-end text-xs leading-none text-foreground-tertiary">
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
