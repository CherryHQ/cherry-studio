import dayjs from 'dayjs'
import { Info } from 'lucide-react'
import type { FC } from 'react'
import { memo, useCallback, useEffect, useMemo } from 'react'
import { useTranslation } from 'react-i18next'

import { actionsToCommandMenuExtraItems } from '@renderer/components/chat/actions/actionMenuItems'
import type { CommandContextMenuExtraItem } from '@renderer/components/command'
import ConfirmActionPopup from '@renderer/components/popups/ConfirmActionPopup'
import { bindSelectionContextMenuItems } from '@renderer/components/selection/selectionContextMenuItems'
import { useTemporaryValue } from '@renderer/hooks/useTemporaryValue'
import type { MessageExportView } from '@renderer/types/messageExport'
import { getComposerTextFromParts } from '@renderer/utils/message/composerTokens'
import { canEditAssistantMessageParts, hasTextParts, hasTranslationParts } from '@renderer/utils/message/partsHelpers'
import { classNames } from '@renderer/utils/style'

import { useMessageParts } from '../blocks/MessagePartsContext'
import { useOptionalMessageMountLease } from '../list/MessageMountLeaseContext'
import {
  useMessageListActions,
  useMessageListSelection,
  useMessageListUi,
  useMessagePriorCitationParts,
  useMessageRenderConfig
} from '../MessageListProvider'
import { defaultMessageMenuConfig, type MessageListItem } from '../types'
import { createMessageExportView, getMessageListItemModel } from '../utils/messageListItem'
import {
  executeMessageMenuBarAction,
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
  forceVisible?: boolean
  isAssistantMessage: boolean
  isProcessing: boolean
  messageContainerRef: React.RefObject<HTMLDivElement>
  onStartEditing?: (messageId: string) => void
  onMenuOpenChange?: (open: boolean) => void
  onSelectContext?: (msgId: string) => void
  variant?: 'footer' | 'header' | 'context'
  contextDetailsOnly?: boolean
}

const MessageMenuBar: FC<Props> = (props) => {
  const {
    message,
    isGrouped,
    isLastMessage,
    forceVisible = false,
    isAssistantMessage,
    isProcessing,
    messageContainerRef,
    onStartEditing,
    onMenuOpenChange,
    onSelectContext,
    variant = 'footer',
    contextDetailsOnly = false
  } = props
  const { t } = useTranslation()
  const actions = useMessageListActions()
  const selection = useMessageListSelection()
  const messageUi = useMessageListUi()
  const { getMessageSiblings } = messageUi
  const renderConfig = useMessageRenderConfig()
  const messageMountLease = useOptionalMessageMountLease()
  const menuConfig = messageUi.menuConfig ?? defaultMessageMenuConfig
  const [copied, setCopied] = useTemporaryValue(false, 2000)
  const translateLanguages = useMemo(() => messageUi.translationLanguages ?? [], [messageUi.translationLanguages])
  const isBubbleStyle = renderConfig.messageStyle === 'bubble'

  const isUserMessage = message.role === 'user'

  const messageParts = useMessageParts(message.id)
  const priorCitationParts = useMessagePriorCitationParts(message.id)

  const isTranslating = messageUi.isMessageTranslating?.(message.id) ?? false

  const isEditable =
    actions.canEditMessage?.(message) ??
    (isAssistantMessage ? canEditAssistantMessageParts(messageParts) : hasTextParts(messageParts))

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

  const executeAction = useCallback(
    async (action: MessageMenuBarResolvedAction) => {
      await executeMessageMenuBarAction(action.id, actionContext)
    },
    [actionContext]
  )

  useEffect(() => {
    const frame = messageContainerRef.current
    if (variant !== 'context' || !frame) return

    return bindSelectionContextMenuItems(frame, () => {
      let details: CommandContextMenuExtraItem | undefined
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
              type: 'item',
              id: 'message.time',
              label: `${t('chat.topics.display.time')} · ${time.isValid() ? time.format('YYYY-MM-DD HH:mm') : unknown}`,
              enabled: false,
              onSelect: () => undefined
            },
            {
              type: 'item',
              id: 'message.model',
              label: `${t('common.model')} · ${model?.name || model?.id || unknown}`,
              enabled: false,
              onSelect: () => undefined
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
      const items = actionsToCommandMenuExtraItems([...primary, ...more], run)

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
              : { type: 'item', id: item.key, label: item.label, enabled: item.enabled, onSelect: item.onSelect }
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
            type: 'item',
            id: item.id,
            label: item.preview || `${index + 1}/${siblings.group.length}`,
            enabled: index !== siblings.activeIndex,
            onSelect: async () => {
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
      if (remove)
        items.push({ type: 'separator' }, ...actionsToCommandMenuExtraItems([{ ...remove, danger: true }], run))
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

  if (variant === 'context') return null

  return (
    <>
      <div
        data-ui="part:message-actions"
        className={classNames(
          'menubar flex select-none flex-row items-center justify-end gap-1.5',
          isUserBubbleStyleMessage && 'user-bubble-style mt-[5px]',
          (isLastMessage || forceVisible) && 'show'
        )}>
        {toolbarActions.map((action) => (
          <MessageMenuBarToolbarAction
            key={action.id}
            action={action}
            actionContext={actionContext}
            executeAction={executeAction}
            hasMenuActions={hasMenuActions}
            getMenuActions={getMenuActions}
            onMenuOpenChange={onMenuOpenChange}
            softHoverBg={softHoverBg}
            hasTranslationItems={hasTranslationItems}
            getTranslationItems={getTranslationItems}
          />
        ))}
      </div>
      {showMessageTokens && <MessageTokens message={message} />}
    </>
  )
}

export default memo(MessageMenuBar)
