import dayjs from 'dayjs'
import type { TFunction } from 'i18next'
import {
  AtSign,
  Check,
  CirclePause,
  CopyPlus,
  FilePenLine,
  Languages,
  ListChecks,
  Menu,
  NotebookPen,
  Save,
  Split,
  ThumbsUp,
  Upload,
  Volume2
} from 'lucide-react'
import type { ReactNode, RefObject } from 'react'

import { loggerService } from '@logger'
import {
  DEFAULT_MESSAGE_MENUBAR_BUTTON_IDS,
  type MessageMenuBarButtonId,
  STREAMING_DISABLED_BUTTON_IDS
} from '@renderer/components/chat/messages/frame/messageMenuBarConfig'
import { CHAT_CAPTURE_BACKDROP_VARIABLE } from '@renderer/components/chat/messages/types'
import { getMessageDeleteUnavailableText } from '@renderer/components/chat/messages/utils/messageDeleteAvailability'
import CopyIcon from '@renderer/components/icons/CopyIcon'
import DeleteIcon from '@renderer/components/icons/DeleteIcon'
import EditIcon from '@renderer/components/icons/EditIcon'
import RefreshIcon from '@renderer/components/icons/RefreshIcon'
import { messageProjectionService } from '@renderer/services/aiTransport'
import { readMessageAloud } from '@renderer/services/voice'
import type { MessageExportView } from '@renderer/types/messageExport'
import { formatErrorMessageWithPrefix } from '@renderer/utils/error'
import { removeSpecialCharactersForFileName } from '@renderer/utils/file'
import { removeTrailingDoubleSpaces } from '@renderer/utils/markdownLight'
import { createComposerRichClipboardContentFromParts } from '@renderer/utils/message/composerClipboard'
import { getComposerTextFromParts } from '@renderer/utils/message/composerTokens'
import { getTranslationFromParts, hasTextParts, hasTranslationParts } from '@renderer/utils/message/partsHelpers'
import type { CherryMessagePart } from '@shared/data/types/message'
import type { TranslateLanguage } from '@shared/data/types/translate'

import { createActionRegistry } from '../../actions/actionRegistry'
import type { ActionAvailabilityInput, ActionDescriptor, ResolvedAction } from '../../actions/actionTypes'
import { messageExportTargets } from '../messageExportTargets'
import type { MessageListActions, MessageListItem, MessageListSelectionState } from '../types'
import type { MessageMenuConfig } from '../types'
import { getMessageListItemModelName } from '../utils/messageListItem'
import {
  renderDeleteToolbarAction,
  renderModelPickerToolbarAction,
  renderMoreMenuToolbarAction,
  renderTranslateToolbarAction
} from './MessageMenuBarToolbarRenderers'

export interface MessageMenuBarActionContext {
  actions: MessageListActions
  message: MessageListItem
  messageParts: CherryMessagePart[]
  messageForExport: MessageExportView
  messageContainerRef: RefObject<HTMLDivElement>
  acquireMessageCaptureLease?: (messageId: string) => () => void
  getRenderedMessageElement?: (messageId: string) => HTMLElement | null
  mainTextContent: string
  singleDollarMath?: boolean
  selection?: MessageListSelectionState
  menuConfig: MessageMenuConfig
  copied: boolean
  setCopied: (value: boolean) => void
  isAssistantMessage: boolean
  isGrouped?: boolean
  isLastMessage: boolean
  isProcessing: boolean
  isTranslating: boolean
  hasTranslationBlocks: boolean
  isUserMessage: boolean
  isSelectedForContext: boolean
  isEditable: boolean
  translateLanguages: TranslateLanguage[]
  translationLanguagesStatus?: 'loading' | 'error' | 'ready'
  getTranslationLanguageLabel?: (language: TranslateLanguage, withEmoji?: boolean) => string | undefined
  startEditingMessage?: (messageId: string) => void
  onSelectContext?: (messageId: string) => void
  t: TFunction
}

export type MessageMenuBarResolvedAction = ResolvedAction<MessageMenuBarActionContext>

export interface MessageMenuBarToolbarRenderContext {
  action: MessageMenuBarResolvedAction
  actionContext: MessageMenuBarActionContext
  executeAction: (action: MessageMenuBarResolvedAction) => void | Promise<void>
  hasMenuActions: boolean
  getMenuActions: () => MessageMenuBarResolvedAction[]
  onMenuOpenChange?: (open: boolean) => void
  softHoverBg: boolean
  hasTranslationItems: boolean
  getTranslationItems: () => MessageMenuBarTranslationItem[]
}

export type MessageMenuBarToolbarRenderer = (context: MessageMenuBarToolbarRenderContext) => ReactNode

export type MessageMenuBarResolvedToolbarAction = MessageMenuBarResolvedAction & {
  renderToolbar?: MessageMenuBarToolbarRenderer
}

export type MessageMenuBarTranslationItem =
  | {
      key: string
      label: string
      enabled?: boolean
      onSelect: () => void | Promise<void>
    }
  | {
      key: string
      type: 'divider'
    }

const toolbarOrder = new Map(DEFAULT_MESSAGE_MENUBAR_BUTTON_IDS.map((id, index) => [id, index * 10]))
const toolbarRenderers = new Map<string, MessageMenuBarToolbarRenderer>()

const messageMenuBarActionRegistry = createActionRegistry<MessageMenuBarActionContext>()
const logger = loggerService.withContext('MessageMenuBarActions')

function toolbarAvailability(
  id: MessageMenuBarButtonId,
  isVisible: (context: MessageMenuBarActionContext) => boolean = () => true
) {
  return (context: MessageMenuBarActionContext): ActionAvailabilityInput => {
    const visible = isVisible(context)
    return {
      visible,
      enabled: visible && !(context.isProcessing && STREAMING_DISABLED_BUTTON_IDS.has(id))
    }
  }
}

function canStartEditing({
  actions,
  message,
  isTranslating,
  startEditingMessage
}: MessageMenuBarActionContext): boolean {
  return !isTranslating && !!startEditingMessage && (actions.canEditMessage?.(message) ?? !!actions.editMessage)
}

function notifyCommandError(id: string, context: MessageMenuBarActionContext, error: unknown) {
  logger.error(`Message menu action failed: ${id}`, error as Error)
  context.actions.notifyError?.(formatErrorMessageWithPrefix(error, context.t('message.error.unknown')))
}

function registerCommand(id: string, run: (context: MessageMenuBarActionContext) => void | Promise<void>) {
  messageMenuBarActionRegistry.registerCommand({ id, run })
}

function registerAction(descriptor: ActionDescriptor<MessageMenuBarActionContext>) {
  messageMenuBarActionRegistry.registerAction(descriptor)
}

function registerToolbarAction(
  descriptor: Omit<ActionDescriptor<MessageMenuBarActionContext>, 'order' | 'surface'> & {
    id: MessageMenuBarButtonId
    renderToolbar?: MessageMenuBarToolbarRenderer
  }
) {
  const { renderToolbar, ...actionDescriptor } = descriptor
  if (renderToolbar) {
    toolbarRenderers.set(actionDescriptor.id, renderToolbar)
  }
  registerAction({
    ...actionDescriptor,
    order: toolbarOrder.get(actionDescriptor.id) ?? 0,
    surface: 'toolbar'
  })
}

function getMessageCaptureRef(context: MessageMenuBarActionContext): RefObject<HTMLElement | null> {
  const getRenderedMessageElement = context.getRenderedMessageElement
  if (!getRenderedMessageElement) return context.messageContainerRef

  return {
    get current() {
      const element = getRenderedMessageElement(context.message.id)
      if (!element) {
        throw new Error('Message is no longer available for image capture')
      }
      return element
    }
  }
}

async function withMessageCaptureLease<T>(context: MessageMenuBarActionContext, capture: () => Promise<T>): Promise<T> {
  const release = context.acquireMessageCaptureLease?.(context.message.id)
  try {
    return await capture()
  } finally {
    release?.()
  }
}

function readLiveParts(parts: CherryMessagePart[]): CherryMessagePart[] {
  if (messageProjectionService.ownsRowParts(parts)) {
    return messageProjectionService.readParts(parts)
  }
  let resolved: CherryMessagePart[] | undefined
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index]
    const live = messageProjectionService.getPart(part)
    if (live && live !== part) {
      resolved ??= [...parts]
      resolved[index] = live
    }
  }
  return resolved ?? parts
}

function withLiveMessageParts(context: MessageMenuBarActionContext): MessageMenuBarActionContext {
  const liveParts = readLiveParts(context.messageParts)
  const liveExportParts =
    context.messageForExport.parts === context.messageParts ? liveParts : readLiveParts(context.messageForExport.parts)
  if (liveParts === context.messageParts && liveExportParts === context.messageForExport.parts) {
    return context
  }
  return {
    ...context,
    messageParts: liveParts,
    messageForExport:
      liveExportParts === context.messageForExport.parts
        ? context.messageForExport
        : { ...context.messageForExport, parts: liveExportParts },
    ...(liveParts !== context.messageParts && {
      mainTextContent: getComposerTextFromParts(liveParts),
      hasTranslationBlocks: hasTranslationParts(liveParts)
    })
  }
}

registerCommand('message.copy', async ({ actions, messageParts, setCopied, t }) => {
  const richContent = actions.copyRichContent ? createComposerRichClipboardContentFromParts(messageParts) : null
  if (richContent) {
    // Match the plain copy path's text/plain normalization; the private fragment
    // keeps the original text so paste restoration stays lossless.
    const plainText = removeTrailingDoubleSpaces(richContent.plainText.trimStart())
    await actions.copyRichContent?.(
      { ...richContent, plainText },
      {
        successMessage: t('message.copied')
      }
    )
  } else {
    await actions.copyText?.(removeTrailingDoubleSpaces(getComposerTextFromParts(messageParts).trimStart()), {
      successMessage: t('message.copied')
    })
  }
  setCopied(true)
})

registerCommand('message.readAloud', async ({ message, messageParts }) => {
  const activeElement = document.activeElement instanceof HTMLElement ? document.activeElement : undefined

  await readMessageAloud({
    messageId: message.id,
    parts: messageParts,
    ...(activeElement && {
      focusOnClose: () => {
        if (activeElement.isConnected) activeElement.focus()
      }
    })
  })
})

registerCommand('message.edit', ({ message, startEditingMessage }) => {
  startEditingMessage?.(message.id)
})

registerCommand('message.regenerate', async ({ actions, message }) => {
  await actions.regenerateMessage?.(message.id)
})

registerCommand('message.delete', async ({ actions, message }) => {
  await actions.abortMessageTranslation?.(message.id)
  await actions.deleteMessage?.(message.id, {
    modelName: getMessageListItemModelName(message) || undefined
  })
})

registerCommand('message.abortTranslation', async ({ actions, message }) => {
  await actions.abortMessageTranslation?.(message.id)
})

registerCommand('message.newBranch', async ({ actions, message, t }) => {
  await actions.startMessageBranch?.(message.id)
  actions.notifySuccess?.(t('chat.message.new.branch.created'))
})
registerCommand('message.forkSession', async ({ actions, message }) => {
  await actions.forkSession?.run(message.id)
})

registerCommand('message.copyToNewTopic', async ({ actions, message, t }) => {
  await actions.copyBranchToNewTopic?.(message.id)
  actions.notifySuccess?.(t('chat.message.flow.copy_topic.created'))
})

registerCommand('message.multiSelect', ({ actions }) => {
  actions.toggleMultiSelectMode?.(true)
})

registerCommand('message.saveFile', async ({ actions, mainTextContent, message }) => {
  const fileName = dayjs(message.createdAt).format('YYYYMMDDHHmm') + '.md'
  await actions.saveTextFile?.(fileName, mainTextContent)
})

registerCommand('message.saveKnowledge', async ({ actions, messageForExport }) => {
  await actions.saveToKnowledge?.(messageForExport)
})

registerCommand('message.exportNotes', async ({ actions, messageForExport }) => {
  await actions.exportToNotes?.(messageForExport)
})

registerCommand('message.copyPlainText', async ({ actions, messageForExport, t }) => {
  const { messageToPlainText } = await import('@renderer/utils/export')
  await actions.copyText?.(await messageToPlainText(messageForExport), {
    successMessage: t('message.copy.success')
  })
})

registerCommand('message.copyImage', async (context) => {
  await withMessageCaptureLease(context, async () => {
    const { exportService } = await import('@renderer/services/ExportService')
    const messageContainerRef = getMessageCaptureRef(context)
    await exportService.captureScrollableAsBlob(
      messageContainerRef,
      async (blob) => {
        if (blob) {
          await context.actions.copyImage?.(blob)
        }
      },
      CHAT_CAPTURE_BACKDROP_VARIABLE
    )
  })
})

registerCommand('message.exportImage', async (context) => {
  await withMessageCaptureLease(context, async () => {
    const { exportService, getMessageTitle } = await import('@renderer/services/ExportService')
    const imageData = await exportService.captureScrollableAsDataUrl(
      getMessageCaptureRef(context),
      CHAT_CAPTURE_BACKDROP_VARIABLE
    )
    const title = await getMessageTitle(context.messageForExport)
    if (!title || !imageData || !context.actions.saveImage) {
      context.actions.notifyError?.(context.t('message.error.unknown'))
      return
    }

    // The title derives from message content (e.g. leading `**bold**` markup);
    // an unsanitized name pre-fills the save dialog with Windows-reserved
    // characters and disables its Save button. Mirrors the topic image export.
    const success = await context.actions.saveImage(removeSpecialCharactersForFileName(title), imageData)
    if (success) {
      context.actions.notifySuccess?.(context.t('chat.topics.export.image_saved'))
    } else {
      context.actions.notifyError?.(context.t('message.error.unknown'))
    }
  })
})

registerCommand(
  'message.exportShareImage',
  async ({ actions, mainTextContent, singleDollarMath, messageForExport, t }) => {
    const { captureMessageShareImage } = await import('./captureMessageShareImage')
    const imageData = await captureMessageShareImage(mainTextContent, singleDollarMath ?? true, messageForExport)
    if (!imageData) {
      actions.notifyError?.(t('message.error.unknown'))
      return
    }
    try {
      if (await actions.saveImage?.('share-image', imageData, { rejectOnFailure: true })) {
        actions.notifySuccess?.(t('chat.topics.export.image_saved'))
      }
    } catch {
      actions.notifyError?.(t('common.save_failed'))
    }
  }
)

registerCommand('message.exportMarkdown', async ({ actions, messageForExport }) => {
  await actions.exportMessageAsMarkdown?.(messageForExport)
})

registerCommand('message.exportMarkdownReason', async ({ actions, messageForExport }) => {
  await actions.exportMessageAsMarkdown?.(messageForExport, true)
})

registerCommand('message.exportWord', async ({ actions, messageForExport }) => {
  const { getMessageTitle, messageToMarkdown } = await import('@renderer/services/ExportService')
  const markdown = await messageToMarkdown(messageForExport)
  const title = await getMessageTitle(messageForExport)
  await actions.exportToWord?.(markdown, title)
})

registerCommand('message.exportNotion', async ({ actions, messageForExport }) => {
  await actions.exportToNotion?.(messageForExport)
})

registerCommand('message.exportYuque', async ({ actions, messageForExport }) => {
  await actions.exportToYuque?.(messageForExport)
})

registerCommand('message.exportObsidian', async ({ actions, messageForExport }) => {
  await actions.exportToObsidian?.(messageForExport)
})

registerCommand('message.exportJoplin', async ({ actions, messageForExport }) => {
  await actions.exportToJoplin?.(messageForExport)
})

registerCommand('message.exportSiyuan', async ({ actions, messageForExport }) => {
  await actions.exportToSiyuan?.(messageForExport)
})

registerCommand('message.useful', ({ message, onSelectContext }) => {
  onSelectContext?.(message.id)
})

registerToolbarAction({
  id: 'user-edit',
  commandId: 'message.edit',
  label: ({ t, actions }) => actions.editLabel ?? t('common.edit'),
  icon: <EditIcon size={15} />,
  availability: toolbarAvailability('user-edit', (context) => context.isUserMessage && canStartEditing(context))
})

registerToolbarAction({
  id: 'copy',
  commandId: 'message.copy',
  label: ({ t }) => t('common.copy'),
  icon: ({ copied }) => (copied ? <Check size={15} color="var(--primary)" /> : <CopyIcon size={15} />),
  availability: toolbarAvailability('copy', ({ actions }) => !!actions.copyText)
})

registerToolbarAction({
  id: 'read-aloud',
  commandId: 'message.readAloud',
  label: ({ t }) => t('chat.message.read_aloud.label'),
  icon: <Volume2 className="size-4.5" strokeWidth={1.75} />,
  availability: ({ isAssistantMessage, isProcessing, message, messageParts }) => {
    const visible =
      isAssistantMessage && message.status === 'success' && !isProcessing && hasTextParts(readLiveParts(messageParts))
    return { visible, enabled: visible }
  }
})

registerToolbarAction({
  id: 'assistant-regenerate',
  commandId: 'message.regenerate',
  label: ({ t }) => t('common.regenerate'),
  icon: <RefreshIcon size={15} />,
  availability: toolbarAvailability(
    'assistant-regenerate',
    ({ actions, isAssistantMessage, isUserMessage }) =>
      (isAssistantMessage || isUserMessage) && !!actions.regenerateMessage
  )
})

registerToolbarAction({
  id: 'assistant-mention-model',
  renderToolbar: renderModelPickerToolbarAction,
  label: ({ t }) => t('message.mention.title'),
  icon: <AtSign size={15} />,
  availability: toolbarAvailability(
    'assistant-mention-model',
    ({ actions, isAssistantMessage }) => isAssistantMessage && !!actions.renderRegenerateModelPicker
  )
})

registerToolbarAction({
  id: 'translate',
  renderToolbar: renderTranslateToolbarAction,
  commandId: 'message.abortTranslation',
  label: ({ t }) => t('chat.translate'),
  icon: ({ isTranslating }) => (isTranslating ? <CirclePause size={15} /> : <Languages size={15} />),
  availability: (context) => {
    const canTranslate =
      !!context.actions.translateMessage &&
      (context.translateLanguages.length > 0 || !!context.actions.requestTranslationLanguages)
    const canCopyTranslation = context.hasTranslationBlocks && !!context.actions.copyText
    const canRemoveTranslation = context.hasTranslationBlocks && !!context.actions.removeMessageTranslation
    const canAbortTranslation = context.isTranslating && !!context.actions.abortMessageTranslation
    const visible =
      !context.isUserMessage && (canTranslate || canCopyTranslation || canRemoveTranslation || canAbortTranslation)

    return {
      visible,
      enabled:
        visible &&
        (context.isTranslating ? canAbortTranslation : canTranslate || canCopyTranslation || canRemoveTranslation)
    }
  }
})

registerToolbarAction({
  id: 'useful',
  commandId: 'message.useful',
  label: ({ t }) => t('chat.message.useful.label'),
  icon: ({ isSelectedForContext }) =>
    isSelectedForContext ? <ThumbsUp size={17.5} fill="var(--primary)" strokeWidth={0} /> : <ThumbsUp size={15} />,
  availability: toolbarAvailability(
    'useful',
    ({ actions, isAssistantMessage, isGrouped }) => isAssistantMessage && !!isGrouped && !!actions.setActiveBranch
  )
})

registerToolbarAction({
  id: 'notes',
  commandId: 'message.exportNotes',
  label: ({ t }) => t('notes.save'),
  icon: <NotebookPen size={15} />,
  availability: toolbarAvailability(
    'notes',
    ({ actions, isAssistantMessage }) => isAssistantMessage && !!actions.exportToNotes
  )
})

registerToolbarAction({
  id: 'delete',
  renderToolbar: renderDeleteToolbarAction,
  commandId: 'message.delete',
  label: ({ t }) => t('common.delete'),
  icon: <DeleteIcon size={15} />,
  confirm: ({ menuConfig, t }) =>
    menuConfig.confirmDeleteMessage
      ? {
          title: t('message.message.delete.content'),
          confirmText: t('common.delete'),
          destructive: true
        }
      : undefined,
  availability: ({ actions, isProcessing, message, t }) => {
    const visible = !!actions.deleteMessage
    const deleteAvailability = actions.getMessageDeleteAvailability?.(message.id) ?? { enabled: true }
    const reason = getMessageDeleteUnavailableText(
      deleteAvailability.enabled ? (isProcessing ? 'generating' : undefined) : deleteAvailability.reason,
      t
    )
    return {
      visible,
      enabled: visible && !isProcessing && deleteAvailability.enabled,
      reason
    }
  }
})

registerToolbarAction({
  id: 'more-menu',
  renderToolbar: renderMoreMenuToolbarAction,
  label: ({ t }) => t('chat.message.more'),
  icon: <Menu size={19} />,
  availability: toolbarAvailability('more-menu', ({ isUserMessage }) => !isUserMessage)
})

registerAction({
  id: 'edit',
  commandId: 'message.edit',
  label: ({ t, actions }) => actions.editLabel ?? t('common.edit'),
  icon: <FilePenLine size={15} />,
  group: 'write',
  order: 10,
  surface: 'menu',
  availability: (context) =>
    context.isEditable && (context.isUserMessage || context.isAssistantMessage) && canStartEditing(context)
})

registerAction({
  id: 'new-branch',
  commandId: 'message.newBranch',
  label: ({ t }) => t('chat.message.new.branch.label'),
  icon: <Split size={15} />,
  group: 'write',
  order: 20,
  surface: 'menu',
  availability: ({ actions, isAssistantMessage }) => {
    if (!actions.startMessageBranch || !isAssistantMessage) return false
    return true
  }
})

registerAction({
  id: 'fork-session',
  commandId: 'message.forkSession',
  label: ({ actions }) => actions.forkSession?.label ?? '',
  icon: <Split size={15} />,
  group: 'write',
  order: 22,
  surface: 'menu',
  availability: ({ actions, message }) => actions.forkSession?.availability(message) ?? false
})

registerAction({
  id: 'copy-to-new-topic',
  commandId: 'message.copyToNewTopic',
  label: ({ t }) => t('chat.message.flow.copy_topic.label'),
  icon: <CopyPlus size={15} />,
  group: 'write',
  order: 25,
  surface: 'menu',
  availability: ({ actions, isAssistantMessage }) => !!actions.copyBranchToNewTopic && isAssistantMessage
})

registerAction({
  id: 'multi-select',
  commandId: 'message.multiSelect',
  label: ({ t }) => t('chat.multiple.select.label'),
  icon: <ListChecks size={15} />,
  group: 'write',
  order: 30,
  surface: 'menu',
  availability: ({ actions, isProcessing, selection }) => ({
    visible: !!selection?.enabled && !!actions.toggleMultiSelectMode,
    enabled: !isProcessing
  })
})

registerAction({
  id: 'save',
  label: ({ t }) => t('chat.save.label'),
  icon: <Save size={15} />,
  group: 'save',
  order: 100,
  surface: 'menu',
  children: [
    {
      id: 'save.file',
      commandId: 'message.saveFile',
      label: ({ t }) => t('chat.save.file.title'),
      order: 10,
      availability: ({ actions }) => !!actions.saveTextFile
    },
    {
      id: 'save.notes',
      commandId: 'message.exportNotes',
      label: ({ t }) => t('notes.save'),
      order: 20,
      availability: ({ actions, isAssistantMessage }) => isAssistantMessage && !!actions.exportToNotes
    },
    {
      id: 'save.knowledge',
      commandId: 'message.saveKnowledge',
      label: ({ t }) => t('chat.save.knowledge.title'),
      order: 30,
      availability: ({ actions }) => !!actions.saveToKnowledge
    }
  ]
})

registerAction({
  id: 'export',
  label: ({ t }) => t('chat.topics.export.title'),
  icon: <Upload size={15} />,
  group: 'export',
  order: 200,
  surface: 'menu',
  children: [
    {
      id: 'export.image',
      commandId: 'message.exportImage',
      label: ({ t }) => t('chat.topics.export.image'),
      group: 'file',
      order: 10,
      availability: ({ actions, menuConfig }) => menuConfig.exportMenuOptions.image && !!actions.saveImage
    },
    {
      id: 'export.share-image',
      commandId: 'message.exportShareImage',
      label: ({ t }) => t('chat.topics.export.share_image'),
      group: 'file',
      order: 15,
      availability: ({ actions, menuConfig, message, mainTextContent }) =>
        menuConfig.exportMenuOptions.image &&
        !!actions.saveImage &&
        message.role === 'assistant' &&
        message.status === 'success' &&
        !!mainTextContent.trim()
    },
    ...messageExportTargets.map(({ target, commandId, labelKey, group, option, action }, index) => ({
      id: `export.${target}`,
      commandId,
      label: ({ t }: MessageMenuBarActionContext) => t(labelKey),
      group,
      order: (index + 2) * 10,
      availability: ({ actions, menuConfig }: MessageMenuBarActionContext) =>
        menuConfig.exportMenuOptions[option] && !!actions[action]
    })),
    {
      id: 'export.copy-plain-text',
      commandId: 'message.copyPlainText',
      label: ({ t }) => t('chat.topics.copy.plain_text'),
      group: 'copy',
      order: 100,
      availability: ({ actions, menuConfig }) => menuConfig.exportMenuOptions.plain_text && !!actions.copyText
    },
    {
      id: 'export.copy-image',
      commandId: 'message.copyImage',
      label: ({ t }) => t('chat.topics.copy.image'),
      group: 'copy',
      order: 110,
      availability: ({ actions, menuConfig }) => menuConfig.exportMenuOptions.image && !!actions.copyImage
    }
  ]
})

export function resolveMessageMenuBarTranslationItems(
  context: MessageMenuBarActionContext
): MessageMenuBarTranslationItem[] {
  const resolvedContext = withLiveMessageParts(context)
  const { actions, getTranslationLanguageLabel, hasTranslationBlocks, mainTextContent, message, messageParts, t } =
    resolvedContext

  const items: MessageMenuBarTranslationItem[] = actions.translateMessage
    ? resolvedContext.translateLanguages.map((language) => ({
        label: getTranslationLanguageLabel?.(language) ?? language.langCode,
        key: language.langCode,
        onSelect: async () => {
          try {
            await actions.translateMessage?.(message.id, language, mainTextContent)
          } catch (error) {
            notifyCommandError('message.translate', resolvedContext, error)
          }
        }
      }))
    : []

  if (items.length === 0 && actions.translateMessage && actions.requestTranslationLanguages) {
    const retryTranslationLanguages = actions.retryTranslationLanguages
    if (resolvedContext.translationLanguagesStatus === 'error' && retryTranslationLanguages) {
      items.push({
        key: 'translate-retry',
        label: t('common.retry'),
        onSelect: () => retryTranslationLanguages()
      })
    } else {
      items.push({
        key: 'translate-loading',
        label: t('common.loading'),
        enabled: false,
        onSelect: () => undefined
      })
    }
  }

  if (!hasTranslationBlocks) return items

  const trailingItems: MessageMenuBarTranslationItem[] = []

  if (actions.copyText) {
    trailingItems.push({
      label: '📋 ' + t('common.copy'),
      key: 'translate-copy',
      onSelect: async () => {
        const translationContent = getTranslationFromParts(messageParts)
          .map((item) => item.content || '')
          .join('\n\n')
          .trim()

        if (translationContent) {
          try {
            await actions.copyText?.(translationContent, {
              successMessage: t('translate.copied')
            })
          } catch (error) {
            notifyCommandError('message.copyTranslation', context, error)
          }
        } else {
          actions.notifyWarning?.(t('translate.empty'))
        }
      }
    })
  }

  if (actions.removeMessageTranslation) {
    trailingItems.push({
      label: '✖ ' + t('translate.close'),
      key: 'translate-close',
      onSelect: async () => {
        try {
          await actions.removeMessageTranslation?.(message.id)
          actions.notifySuccess?.(t('translate.closed'))
        } catch (error) {
          notifyCommandError('message.removeTranslation', context, error)
        }
      }
    })
  }

  if (trailingItems.length === 0) return items

  return [
    ...items,
    ...(items.length > 0 ? [{ type: 'divider' as const, key: 'translate-divider' }] : []),
    ...trailingItems
  ]
}

function matchesMenuSurface(descriptor: ActionDescriptor<MessageMenuBarActionContext>): boolean {
  if (!descriptor.surface) return true
  return Array.isArray(descriptor.surface) ? descriptor.surface.includes('menu') : descriptor.surface === 'menu'
}

function isDescriptorAvailabilityVisible(
  availability: ActionDescriptor<MessageMenuBarActionContext>['availability'],
  context: MessageMenuBarActionContext
): boolean {
  if (!availability) return true
  const resolved = typeof availability === 'function' ? availability(context) : availability
  if (resolved === false) return false
  if (resolved === true || resolved === undefined) return true
  return resolved.visible ?? true
}

function isMenuDescriptorVisible(
  descriptor: ActionDescriptor<MessageMenuBarActionContext>,
  context: MessageMenuBarActionContext
): boolean {
  if (!matchesMenuSurface(descriptor) || !isDescriptorAvailabilityVisible(descriptor.availability, context)) {
    return false
  }
  if (descriptor.commandId) return true
  const children =
    typeof descriptor.children === 'function' ? descriptor.children(context) : (descriptor.children ?? [])
  return children.some((child) => isMenuDescriptorVisible(child, context))
}

export function hasMessageMenuBarMenuActions(context: MessageMenuBarActionContext): boolean {
  return messageMenuBarActionRegistry.listActions().some((descriptor) => isMenuDescriptorVisible(descriptor, context))
}

export function hasMessageMenuBarTranslationItems(context: MessageMenuBarActionContext): boolean {
  if (
    context.actions.translateMessage &&
    (context.translateLanguages.length > 0 || Boolean(context.actions.requestTranslationLanguages))
  ) {
    return true
  }
  const hasTranslation = context.hasTranslationBlocks || hasTranslationParts(readLiveParts(context.messageParts))
  return hasTranslation && Boolean(context.actions.copyText || context.actions.removeMessageTranslation)
}

export function resolveMessageMenuBarToolbarActions(
  context: MessageMenuBarActionContext
): MessageMenuBarResolvedToolbarAction[] {
  return messageMenuBarActionRegistry.resolve(context, 'toolbar').map((action) => {
    const renderToolbar = toolbarRenderers.get(action.id)
    return renderToolbar ? { ...action, renderToolbar } : action
  })
}

export function resolveMessageMenuBarMenuActions(context: MessageMenuBarActionContext): MessageMenuBarResolvedAction[] {
  return messageMenuBarActionRegistry
    .resolve(context, 'menu')
    .filter((action) => !!action.commandId || action.children.length > 0)
}

export async function executeMessageMenuBarAction(
  actionId: string,
  context: MessageMenuBarActionContext
): Promise<boolean> {
  try {
    return await messageMenuBarActionRegistry.execute(actionId, withLiveMessageParts(context))
  } catch (error) {
    notifyCommandError(actionId, context, error)
    return false
  }
}
