import dayjs from 'dayjs'
import type { FC } from 'react'
import { memo, useCallback, useMemo } from 'react'
import { useTranslation } from 'react-i18next'

import { menuEntries } from '@renderer/components/chat/actions/bindMenu'
import { useCommandView } from '@renderer/components/chat/actions/useCommandView'
import { OverflowTitle } from '@renderer/components/OverflowTitle'
import { useTemporaryValue } from '@renderer/hooks/useTemporaryValue'
import { commandService } from '@renderer/services/command'
import type { MessageExportView } from '@renderer/types/messageExport'
import { getComposerTextFromParts } from '@renderer/utils/message/composerTokens'
import {
  getAssistantMessageEditUnavailableReason,
  hasTextParts,
  hasTranslationParts
} from '@renderer/utils/message/partsHelpers'
import { classNames } from '@renderer/utils/style'
import { isAgentSessionTopic, extractAgentSessionId } from '@shared/ai/agentSessionTopic'

import { useMessageParts } from '../blocks/MessagePartsContext'
import { useOptionalMessageMountLease } from '../list/MessageMountLeaseContext'
import {
  useMessageItemActions,
  useMessageListSelection,
  useMessageListUi,
  useMessagePriorCitationParts,
  useMessageRenderConfig
} from '../MessageListProvider'
import { defaultMessageMenuConfig, type MessageListItem } from '../types'
import { createMessageExportView, isFailedAssistantMessage } from '../utils/messageListItem'
import {
  messageCommandIds,
  resolveMessageInvocation,
  hasMessageMenuBarMenuActions,
  hasMessageMenuBarTranslationItems,
  type MessageMenuBarActionContext,
  type MessageMenuBarResolvedAction,
  resolveMessageMenuBarMenuActions,
  resolveMessageMenuBarToolbarActions,
  resolveMessageMenuBarTranslationItems
} from './messageMenuBarActions'
import { MessageMenuBarToolbarAction } from './MessageMenuBarToolbar'
import MessageTokens from './MessageTokens'

interface Props {
  message: MessageListItem
  isGrouped?: boolean
  isLastMessage: boolean
  aiDisclaimer?: string
  forceVisible?: boolean
  isAssistantMessage: boolean
  isProcessing: boolean
  messageContainerRef: React.RefObject<HTMLDivElement>
  onStartEditing?: (messageId: string) => void
  onMenuOpenChange?: (open: boolean) => void
  onSelectContext?: (msgId: string) => void
  /** Shows the message time after the actions, for messages whose header does not carry it. */
  showTime?: boolean
  variant?: 'footer' | 'header'
}

const MessageMenuBar: FC<Props> = (props) => {
  const {
    message,
    isGrouped,
    isLastMessage,
    aiDisclaimer,
    forceVisible = false,
    isAssistantMessage,
    isProcessing,
    messageContainerRef,
    onStartEditing,
    onMenuOpenChange,
    onSelectContext,
    showTime = false,
    variant = 'footer'
  } = props
  const { t } = useTranslation()
  const actions = useMessageItemActions('menu', message)
  const selection = useMessageListSelection()
  const messageUi = useMessageListUi()
  const renderConfig = useMessageRenderConfig()
  const messageMountLease = useOptionalMessageMountLease()
  const menuConfig = messageUi.menuConfig ?? defaultMessageMenuConfig
  const [copied, setCopied] = useTemporaryValue(false, 2000)
  const translateLanguages = useMemo(() => messageUi.translationLanguages ?? [], [messageUi.translationLanguages])
  const isBubbleStyle = renderConfig.messageStyle === 'bubble'

  const isUserMessage = message.role === 'user'
  const isFailedAssistant = isFailedAssistantMessage(message) && !!actions.retryFailedMessage

  const messageParts = useMessageParts(message.id)
  const priorCitationParts = useMessagePriorCitationParts(message.id)

  const isTranslating = messageUi.isMessageTranslating?.(message.id) ?? false

  const editUnavailableReason =
    isAssistantMessage && !actions.canEditMessage ? getAssistantMessageEditUnavailableReason(messageParts) : undefined
  const isEditable =
    actions.canEditMessage?.(message) ??
    (isAssistantMessage ? editUnavailableReason === undefined : hasTextParts(messageParts))

  const hasTranslationBlocks = hasTranslationParts(messageParts)
  const isSelectedForContext = !!message.isActiveBranch

  const softHoverBg = isBubbleStyle && !isLastMessage
  const showMessageTokens = variant === 'footer' && (!isBubbleStyle || isAssistantMessage)
  const isUserBubbleStyleMessage = variant === 'footer' && isBubbleStyle && isUserMessage

  const actionContext = useMemo<MessageMenuBarActionContext>(() => {
    let cachedMessageForExport: MessageExportView | undefined
    let cachedMainTextContent: string | undefined

    return {
      actions: actions.canDeleteMessage?.(message) === false ? { ...actions, deleteMessage: undefined } : actions,
      message,
      messageParts,
      get messageForExport() {
        cachedMessageForExport ??= createMessageExportView(message, messageParts, priorCitationParts)
        return cachedMessageForExport
      },
      messageContainerRef,
      acquireMessageCaptureLease: messageMountLease?.acquireMessageMountLease,
      getRenderedMessageElement: messageMountLease?.getRenderedMessageElement,
      get mainTextContent() {
        cachedMainTextContent ??= getComposerTextFromParts(messageParts)
        return cachedMainTextContent
      },
      selection,
      menuConfig,
      copied,
      setCopied,
      isAssistantMessage,
      isGrouped,
      isLastMessage,
      isProcessing,
      isTranslating,
      hasTranslationBlocks,
      isUserMessage,
      isSelectedForContext,
      editUnavailableReason,
      isEditable,
      translateLanguages,
      translationLanguagesStatus: messageUi.translationLanguagesStatus,
      getTranslationLanguageLabel: messageUi.getTranslationLanguageLabel,
      startEditingMessage: onStartEditing,
      onSelectContext,
      t
    }
  }, [
    actions,
    copied,
    hasTranslationBlocks,
    isAssistantMessage,
    editUnavailableReason,
    isEditable,
    isGrouped,
    isLastMessage,
    isProcessing,
    isTranslating,
    isSelectedForContext,
    isUserMessage,
    menuConfig,
    message,
    messageContainerRef,
    messageMountLease,
    messageParts,
    messageUi.getTranslationLanguageLabel,
    messageUi.translationLanguagesStatus,
    onStartEditing,
    onSelectContext,
    priorCitationParts,
    selection,
    setCopied,
    t,
    translateLanguages
  ])

  const hasMenuActions = useMemo(() => hasMessageMenuBarMenuActions(actionContext), [actionContext])
  const getMenuActions = useCallback(() => resolveMessageMenuBarMenuActions(actionContext), [actionContext])
  const toolbarActions = useMemo(() => resolveMessageMenuBarToolbarActions(actionContext), [actionContext])
  const hasTranslationItems = useMemo(() => hasMessageMenuBarTranslationItems(actionContext), [actionContext])
  const getTranslationItems = useCallback(() => resolveMessageMenuBarTranslationItems(actionContext), [actionContext])

  const fork = useMemo(() => actions.forkSession?.menu?.(message), [actions.forkSession, message])
  const sessionId =
    message.topicId && isAgentSessionTopic(message.topicId) ? extractAgentSessionId(message.topicId) : undefined
  const location = actions.forkSession || sessionId ? 'agent.message.footer' : 'chat.message.context'
  const target = useCommandView(
    fork?.target ?? { messageId: message.sourceMessageId ?? message.id, topicId: message.topicId, sessionId },
    messageCommandIds,
    (id, args, origin) => {
      if (id === fork?.command) return { run: () => fork.run(origin, args) }
      return resolveMessageInvocation(actionContext, id, args)
    }
  )
  const menu = menuEntries(
    location,
    target,
    fork ? () => getMenuActions().filter((item) => item.id !== 'fork-session') : getMenuActions,
    fork,
    { 'row.selected': selection?.selectedMessageIds?.includes(message.id) ?? false }
  )
  const executeAction = async (action: MessageMenuBarResolvedAction) => {
    if (action.commandId) await commandService.execute(action.commandId, target, action.id)
  }

  const actionBar = (
    <div
      data-ui="part:message-actions"
      className={classNames(
        'menubar flex select-none flex-row items-center justify-end gap-1.5 @max-[19rem]/message-footer:gap-0',
        isUserBubbleStyleMessage && 'user-bubble-style mt-[5px]',
        (isLastMessage || forceVisible || isFailedAssistant) && 'show'
      )}>
      {toolbarActions.map((action) => (
        <MessageMenuBarToolbarAction
          key={action.id}
          action={action}
          actionContext={{
            t,
            message,
            messageParts,
            isTranslating,
            actions: {
              requestTranslationLanguages: actions.requestTranslationLanguages,
              renderRegenerateModelPicker: actions.renderRegenerateModelPicker
            }
          }}
          executeAction={executeAction}
          hasMenuActions={hasMenuActions}
          menu={menu}
          onMenuOpenChange={onMenuOpenChange}
          softHoverBg={softHoverBg}
          hasTranslationItems={hasTranslationItems}
          getTranslationItems={getTranslationItems}
        />
      ))}
    </div>
  )
  const toolbar = showTime ? (
    <div className="flex shrink-0 items-center gap-1.5">
      {actionBar}
      <span className="shrink-0 text-xs leading-5 text-foreground-tertiary">
        {dayjs(message.updatedAt ?? message.createdAt).format('MM/DD HH:mm')}
      </span>
    </div>
  ) : (
    actionBar
  )
  const tokens = showMessageTokens && <MessageTokens message={message} />

  if (aiDisclaimer) {
    return (
      <div className="@container/message-footer flex w-full min-w-0 items-center gap-1.5">
        {toolbar}
        <div className="@container/message-meta flex min-w-12 flex-1 items-center justify-end text-xs leading-5 whitespace-nowrap text-muted-foreground">
          <OverflowTitle title={aiDisclaimer}>
            <span className="truncate">{aiDisclaimer}</span>
          </OverflowTitle>
          <span
            aria-hidden
            className="mx-1.5 h-3 w-px shrink-0 bg-border-strong last:hidden @[15rem]/message-meta:mx-2"
          />
          {tokens}
        </div>
      </div>
    )
  }

  return (
    <>
      {toolbar}
      {tokens}
    </>
  )
}

export default memo(MessageMenuBar)
