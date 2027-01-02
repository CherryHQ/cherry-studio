import dayjs from 'dayjs'
import { Info } from 'lucide-react'
import type { FC } from 'react'
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { menuEntries } from '@renderer/components/chat/actions/bindMenu'
import { useCommandView } from '@renderer/components/chat/actions/useCommandView'
import type { MenuAction } from '@renderer/components/command'
import { OverflowTitle } from '@renderer/components/OverflowTitle'
import ConfirmActionPopup from '@renderer/components/popups/ConfirmActionPopup'
import { bindSelectionContextMenuItems } from '@renderer/components/selection/selectionContextMenuItems'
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
import {
  createMessageExportView,
  getMessageListItemModel,
  isInPlaceRetryableAssistantMessage
} from '../utils/messageListItem'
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
  variant?: 'footer' | 'header' | 'context'
  contextDetailsOnly?: boolean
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
    variant = 'footer',
    contextDetailsOnly = false
  } = props
  const { t } = useTranslation()
  const actions = useMessageItemActions('menu', message)
  const selection = useMessageListSelection()
  const messageUi = useMessageListUi()
  const { getMessageSiblings } = messageUi
  const renderConfig = useMessageRenderConfig()
  const messageMountLease = useOptionalMessageMountLease()
  const menuConfig = messageUi.menuConfig ?? defaultMessageMenuConfig
  const [copied, setCopied] = useTemporaryValue(false, 2000)
  const regeneratePending = useRef(false)
  const [isRegenerating, setIsRegenerating] = useState(false)
  const translateLanguages = useMemo(() => messageUi.translationLanguages ?? [], [messageUi.translationLanguages])
  const isBubbleStyle = renderConfig.messageStyle === 'bubble'

  const isUserMessage = message.role === 'user'
  const messageParts = useMessageParts(message.id)
  const isRetryableAssistant = isInPlaceRetryableAssistantMessage(message, messageParts) && !!actions.retryFailedMessage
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
      actions,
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
      isRegenerating,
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
    isRegenerating,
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
  const executeAction = useCallback(
    async (action: MessageMenuBarResolvedAction) => {
      if (!action.commandId) return
      if (action.commandId !== 'message.regenerate') {
        await commandService.execute(action.commandId, target, action.id)
        return
      }
      // A second dispatch can arrive before React commits the disabled button.
      if (regeneratePending.current) return
      regeneratePending.current = true
      setIsRegenerating(true)
      try {
        await commandService.execute(action.commandId, target, action.id)
      } finally {
        regeneratePending.current = false
        setIsRegenerating(false)
      }
    },
    [target]
  )

  useEffect(() => {
    const frame = messageContainerRef.current
    if (variant !== 'context' || !frame) return

    return bindSelectionContextMenuItems(frame, () => {
      let details: MenuAction | undefined
      if (isAssistantMessage && renderConfig.presentation === 'simplified') {
        const model = getMessageListItemModel(message)
        const time = dayjs(message.updatedAt ?? message.createdAt)
        const unknown = t('common.unknown')
        details = {
          type: 'submenu',
          id: 'message.details',
          label: t('common.detail'),
          icon: <Info size={15} />,
          children: [
            {
              type: 'command',
              id: 'message.time',
              label: `${t('chat.topics.display.time')} · ${time.isValid() ? time.format('YYYY-MM-DD HH:mm') : unknown}`,
              enabled: false,
              run: () => undefined
            },
            {
              type: 'command',
              id: 'message.model',
              label: `${t('common.model')} · ${model?.name || model?.id || unknown}`,
              enabled: false,
              run: () => undefined
            }
          ]
        }
      }
      if (contextDetailsOnly) return details ? [details] : []

      const run = (action: MessageMenuBarResolvedAction) => {
        if (!action.availability.enabled) return
        if (action.confirm) {
          void ConfirmActionPopup.show({
            title: action.confirm.title,
            content: action.confirm.description ?? action.confirm.content,
            okText: action.confirm.confirmText,
            cancelText: action.confirm.cancelText,
            danger: action.confirm.destructive,
            action: () => executeAction(action)
          })
        } else {
          void executeAction(action)
        }
      }
      const primary = toolbarActions.filter(
        (action) => action.commandId && action.id !== 'delete' && (action.id !== 'translate' || isTranslating)
      )
      const more = toolbarActions.some((action) => action.id === 'more-menu') ? getMenuActions() : []
      const toMenuAction = (action: MessageMenuBarResolvedAction): MenuAction => {
        const { id, label, icon, children, availability, danger, shortcut } = action
        const presentation = { id, label, icon, enabled: availability.enabled, description: availability.reason }
        return children.length > 0
          ? {
              ...presentation,
              type: 'submenu',
              children: children.filter((child) => child.availability.visible).map(toMenuAction)
            }
          : { ...presentation, type: 'command', destructive: danger, shortcutLabel: shortcut, run: () => run(action) }
      }
      const items = [...primary, ...more].filter((action) => action.availability.visible).map(toMenuAction)

      const translate = toolbarActions.find((action) => action.id === 'translate')
      const translationItems = translate && !isTranslating ? getTranslationItems() : []
      if (translate && translationItems.length > 0) {
        actions.requestTranslationLanguages?.()
        items.push({
          type: 'submenu',
          id: translate.id,
          label: t('chat.translate'),
          icon: translate.icon,
          children: translationItems.map((item) =>
            'type' in item
              ? { type: 'separator' }
              : { type: 'command', id: item.key, label: item.label, enabled: item.enabled, run: item.onSelect }
          )
        })
      }

      const siblings = getMessageSiblings?.(message.id)
      if (siblings && actions.setActiveBranch) {
        items.push({
          type: 'submenu',
          id: 'message.branches',
          label: t('chat.message.branches'),
          children: siblings.group.map((item, index) => ({
            type: 'command',
            id: item.id,
            label: item.preview || `${index + 1}/${siblings.group.length}`,
            enabled: index !== siblings.activeIndex,
            run: async () => {
              try {
                await actions.setActiveBranch?.(item.id)
              } catch (error) {
                actions.notifyError?.(error instanceof Error ? error.message : String(error))
              }
            }
          }))
        })
      }

      if (details) {
        const saveIndex = items.findIndex((item) => item.type === 'submenu' && item.id === 'save')
        items.splice(saveIndex < 0 ? items.length : saveIndex, 0, details)
      }
      const remove = toolbarActions.find((action) => action.id === 'delete')
      if (remove) items.push({ type: 'separator' }, toMenuAction({ ...remove, danger: true }))
      return items
    })
  }, [
    actions,
    contextDetailsOnly,
    executeAction,
    getMenuActions,
    getMessageSiblings,
    getTranslationItems,
    isAssistantMessage,
    isTranslating,
    message,
    messageContainerRef,
    renderConfig.presentation,
    t,
    toolbarActions,
    variant
  ])

  const actionBar = (
    <div
      data-ui="part:message-actions"
      className={classNames(
        'menubar flex select-none flex-row items-center justify-end gap-1.5 @max-[19rem]/message-footer:gap-0',
        isUserBubbleStyleMessage && 'user-bubble-style mt-[5px]',
        (isLastMessage || forceVisible || isRetryableAssistant) && 'show'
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

  if (variant === 'context') return null

  return (
    <>
      {toolbar}
      {tokens}
    </>
  )
}

export default memo(MessageMenuBar)
