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
  RotateCcw,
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
import { getAnswerPartsForCopy, getComposerTextFromParts } from '@renderer/utils/message/composerTokens'
import {
  type AssistantMessageEditUnavailableReason,
  getAssistantMessageEditUnavailableReason,
  getTranslationFromParts,
  hasTextParts,
  hasTranslationParts
} from '@renderer/utils/message/partsHelpers'
import type { CherryMessagePart } from '@shared/data/types/message'
import type { TranslateLanguage } from '@shared/data/types/translate'

import type { menuEntries } from '../../actions/bindMenu'
import {
  projectMenu,
  indexMenuItems,
  type ActionAvailabilityInput,
  type ActionDescriptor,
  type ResolvedAction
} from '../../actions/menuPresentation'
import { messageExportTargets } from '../messageExportTargets'
import { isGenUiResultPart, projectGenUiPartForCopy } from '../tools/genUi/genUiToolParts'
import type { MessageListActions, MessageListItem, MessageListSelectionState } from '../types'
import type { MessageMenuConfig } from '../types'
import { getMessageListItemModelName, isInPlaceRetryableAssistantMessage } from '../utils/messageListItem'
import {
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
  selection?: MessageListSelectionState
  menuConfig: MessageMenuConfig
  copied: boolean
  setCopied: (value: boolean) => void
  isAssistantMessage: boolean
  isGrouped?: boolean
  isLastMessage: boolean
  isProcessing: boolean
  isRegenerating: boolean
  isTranslating: boolean
  hasTranslationBlocks: boolean
  isUserMessage: boolean
  isSelectedForContext: boolean
  isEditable: boolean
  editUnavailableReason?: AssistantMessageEditUnavailableReason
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
  actionContext: Pick<MessageMenuBarActionContext, 'message' | 'messageParts' | 'isTranslating' | 't'> & {
    actions: Pick<MessageListActions, 'renderRegenerateModelPicker' | 'requestTranslationLanguages'>
  }
  executeAction: (action: MessageMenuBarResolvedAction) => void | Promise<void>
  hasMenuActions: boolean
  menu?: ReturnType<typeof menuEntries>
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

const logger = loggerService.withContext('MessageMenuBarActions')

type MessageMenuState = ReturnType<typeof messageMenuState>

function getAssistantMessageEditUnavailableText(
  reason: AssistantMessageEditUnavailableReason | undefined,
  t: TFunction
): string {
  if (reason === 'no-text') return t('chat.message.edit.unavailable.no_text')
  if (reason === 'misplaced-file') return t('chat.message.edit.unavailable.misplaced_file')
  return t('chat.message.edit.unavailable.generic')
}

function messageMenuState(context: MessageMenuBarActionContext) {
  const { message, actions, isTranslating, startEditingMessage } = context
  return {
    message,
    messageParts: context.messageParts,
    isTranslating,
    copied: context.copied,
    isAssistantMessage: context.isAssistantMessage,
    isRetryableAssistant: isInPlaceRetryableAssistantMessage(message, readLiveParts(context.messageParts)),
    isGrouped: context.isGrouped,
    isUserMessage: context.isUserMessage,
    isProcessing: context.isProcessing,
    isRegenerating: context.isRegenerating,
    isEditable: context.isEditable,
    editUnavailableReason: context.editUnavailableReason,
    hasTranslationBlocks: context.hasTranslationBlocks,
    isSelectedForContext: context.isSelectedForContext,
    translateLanguages: context.translateLanguages,
    menuConfig: context.menuConfig,
    selectionEnabled: context.selection?.enabled,
    t: context.t,
    canEdit: !isTranslating && !!startEditingMessage && (actions.canEditMessage?.(message) ?? !!actions.editMessage),
    editLabel: actions.editLabel,
    get deleteAvailability() {
      return actions.getMessageDeleteAvailability?.(message.id) ?? { enabled: true as const }
    },
    get forkAvailability() {
      return actions.forkSession?.availability(message) ?? false
    },
    forkLabel: actions.forkSession?.label,
    has: (key: keyof MessageListActions) => Boolean(actions[key])
  }
}

function toolbarAvailability(
  id: MessageMenuBarButtonId,
  isVisible: (context: MessageMenuState) => boolean = () => true
) {
  return (context: MessageMenuState): ActionAvailabilityInput => {
    const visible = isVisible(context)
    return {
      visible,
      enabled:
        visible &&
        !(id === 'assistant-regenerate' && context.isRegenerating) &&
        !(context.isProcessing && STREAMING_DISABLED_BUTTON_IDS.has(id))
    }
  }
}

function notifyCommandError(id: string, context: MessageMenuBarActionContext, error: unknown) {
  logger.error(`Message menu action failed: ${id}`, error as Error)
  context.actions.notifyError?.(formatErrorMessageWithPrefix(error, context.t('message.error.unknown')))
}

function toolbarItem(
  descriptor: Omit<ActionDescriptor<MessageMenuState>, 'order' | 'surface'> & {
    id: MessageMenuBarButtonId
    renderToolbar?: MessageMenuBarToolbarRenderer
  }
) {
  const { renderToolbar, ...actionDescriptor } = descriptor
  if (renderToolbar) {
    toolbarRenderers.set(actionDescriptor.id, renderToolbar)
  }
  return {
    ...actionDescriptor,
    order: toolbarOrder.get(actionDescriptor.id) ?? 0,
    surface: 'toolbar' as const
  }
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
  const refreshEdit =
    liveParts !== context.messageParts && context.isAssistantMessage && !context.actions.canEditMessage
  const editUnavailableReason = refreshEdit ? getAssistantMessageEditUnavailableReason(liveParts) : undefined
  return {
    ...context,
    messageParts: liveParts,
    ...(refreshEdit && { editUnavailableReason, isEditable: editUnavailableReason === undefined }),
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

const handlers: Record<string, (context: MessageMenuBarActionContext) => void | Promise<void>> = {
  'message.copy': async ({ actions, messageParts, setCopied, t }) => {
    const copyParts = getAnswerPartsForCopy(messageParts.map(projectGenUiPartForCopy))
    const richContent = actions.copyRichContent ? createComposerRichClipboardContentFromParts(copyParts) : null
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
      const plainText = removeTrailingDoubleSpaces(getComposerTextFromParts(copyParts).trimStart())
      if (!plainText && messageParts.some(isGenUiResultPart)) return
      await actions.copyText?.(plainText, {
        successMessage: t('message.copied')
      })
    }
    setCopied(true)
  },
  'message.readAloud': async ({ message, messageParts }) => {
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
  },
  'message.edit': ({ message, startEditingMessage }) => {
    startEditingMessage?.(message.id)
  },
  'message.regenerate': async ({ actions, message, messageParts }) => {
    // An error reply without partial output retries in place with its recorded model; regenerate
    // branches with the composer model. Paused replies, partial-output errors, and replies
    // without a persisted model stay on ordinary regenerate so a model switch preserves them.
    if (isInPlaceRetryableAssistantMessage(message, messageParts) && actions.retryFailedMessage) {
      await actions.retryFailedMessage(message.id)
      return
    }
    await actions.regenerateMessage?.(message.id)
  },
  'message.delete': async ({ actions, message }) => {
    await actions.abortMessageTranslation?.(message.id)
    await actions.deleteMessage?.(message.id, {
      modelName: getMessageListItemModelName(message) || undefined
    })
  },
  'message.abortTranslation': async ({ actions, message }) => {
    await actions.abortMessageTranslation?.(message.id)
  },
  'message.newBranch': async ({ actions, message, t }) => {
    await actions.startMessageBranch?.(message.id)
    actions.notifySuccess?.(t('chat.message.new.branch.created'))
  },
  'message.forkSession': async ({ actions, message }) => {
    await actions.forkSession?.run(message.id)
  },
  'message.copyToNewTopic': async ({ actions, message, t }) => {
    await actions.copyBranchToNewTopic?.(message.id)
    actions.notifySuccess?.(t('chat.message.flow.copy_topic.created'))
  },
  'message.multiSelect': ({ actions }) => {
    actions.toggleMultiSelectMode?.(true)
  },
  'message.saveFile': async ({ actions, mainTextContent, message }) => {
    const fileName = dayjs(message.createdAt).format('YYYYMMDDHHmm') + '.md'
    await actions.saveTextFile?.(fileName, mainTextContent)
  },
  'message.saveKnowledge': async ({ actions, messageForExport }) => {
    await actions.saveToKnowledge?.(messageForExport)
  },
  'message.exportNotes': async ({ actions, messageForExport }) => {
    await actions.exportToNotes?.(messageForExport)
  },
  'message.copyPlainText': async ({ actions, messageForExport, t }) => {
    const { messageToPlainText } = await import('@renderer/utils/export')
    await actions.copyText?.(await messageToPlainText(messageForExport), {
      successMessage: t('message.copy.success')
    })
  },
  'message.copyImage': async (context) => {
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
  },
  'message.exportImage': async (context) => {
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
  },
  'message.exportMarkdown': async ({ actions, messageForExport }) => {
    await actions.exportMessageAsMarkdown?.(messageForExport)
  },
  'message.exportMarkdownReason': async ({ actions, messageForExport }) => {
    await actions.exportMessageAsMarkdown?.(messageForExport, true)
  },
  'message.exportWord': async ({ actions, messageForExport }) => {
    const { getMessageTitle, messageToMarkdown } = await import('@renderer/services/ExportService')
    const markdown = await messageToMarkdown(messageForExport)
    const title = await getMessageTitle(messageForExport)
    await actions.exportToWord?.(markdown, title)
  },
  'message.exportNotion': async ({ actions, messageForExport }) => {
    await actions.exportToNotion?.(messageForExport)
  },
  'message.exportYuque': async ({ actions, messageForExport }) => {
    await actions.exportToYuque?.(messageForExport)
  },
  'message.exportObsidian': async ({ actions, messageForExport }) => {
    await actions.exportToObsidian?.(messageForExport)
  },
  'message.exportJoplin': async ({ actions, messageForExport }) => {
    await actions.exportToJoplin?.(messageForExport)
  },
  'message.exportSiyuan': async ({ actions, messageForExport }) => {
    await actions.exportToSiyuan?.(messageForExport)
  },
  'message.useful': ({ message, onSelectContext }) => {
    onSelectContext?.(message.id)
  }
}
export const messageCommandIds = [...Object.keys(handlers), 'agent.session.fork']
const items: ActionDescriptor<MessageMenuState>[] = [
  toolbarItem({
    id: 'user-edit',
    commandId: 'message.edit',
    label: ({ t, editLabel }) => editLabel ?? t('common.edit'),
    icon: <EditIcon size={15} />,
    availability: toolbarAvailability('user-edit', (context) => context.isUserMessage && context.canEdit)
  }),
  toolbarItem({
    id: 'user-fork-session',
    commandId: 'message.forkSession',
    label: ({ forkLabel }) => forkLabel ?? '',
    icon: <Split size={15} />,
    availability: ({ forkAvailability, isUserMessage }) => (isUserMessage ? forkAvailability : false)
  }),
  toolbarItem({
    id: 'copy',
    commandId: 'message.copy',
    label: ({ t }) => t('common.copy'),
    icon: ({ copied }) => (copied ? <Check size={15} color="var(--primary)" /> : <CopyIcon size={15} />),
    availability: toolbarAvailability('copy', ({ has }) => has('copyText'))
  }),
  toolbarItem({
    id: 'read-aloud',
    commandId: 'message.readAloud',
    label: ({ t }) => t('chat.message.read_aloud.label'),
    icon: <Volume2 className="size-4.5" strokeWidth={1.75} />,
    availability: ({ isAssistantMessage, isProcessing, message, messageParts }) => {
      const visible =
        isAssistantMessage && message.status === 'success' && !isProcessing && hasTextParts(readLiveParts(messageParts))
      return { visible, enabled: visible }
    }
  }),
  toolbarItem({
    id: 'assistant-regenerate',
    commandId: 'message.regenerate',
    label: ({ t, has, isRetryableAssistant }) =>
      t(isRetryableAssistant && has('retryFailedMessage') ? 'common.retry' : 'common.regenerate'),
    // Retry keeps the group-retry glyph so it stays visually distinct from regenerate.
    icon: ({ has, isRetryableAssistant }) =>
      isRetryableAssistant && has('retryFailedMessage') ? <RotateCcw size={15} /> : <RefreshIcon size={15} />,
    availability: toolbarAvailability(
      'assistant-regenerate',
      ({ has, isAssistantMessage, isUserMessage, isRetryableAssistant }) =>
        (isAssistantMessage || isUserMessage) &&
        (has('regenerateMessage') || (isRetryableAssistant && has('retryFailedMessage')))
    )
  }),
  toolbarItem({
    id: 'assistant-mention-model',
    renderToolbar: renderModelPickerToolbarAction,
    label: ({ t }) => t('message.mention.title'),
    icon: <AtSign size={15} />,
    availability: toolbarAvailability(
      'assistant-mention-model',
      ({ has, isAssistantMessage }) => isAssistantMessage && has('renderRegenerateModelPicker')
    )
  }),
  toolbarItem({
    id: 'translate',
    renderToolbar: renderTranslateToolbarAction,
    commandId: 'message.abortTranslation',
    label: ({ t }) => t('chat.translate'),
    icon: ({ isTranslating }) => (isTranslating ? <CirclePause size={15} /> : <Languages size={15} />),
    availability: (context) => {
      const canTranslate =
        context.has('translateMessage') &&
        (context.translateLanguages.length > 0 || context.has('requestTranslationLanguages'))
      const canCopyTranslation = context.hasTranslationBlocks && context.has('copyText')
      const canRemoveTranslation = context.hasTranslationBlocks && context.has('removeMessageTranslation')
      const canAbortTranslation = context.isTranslating && context.has('abortMessageTranslation')
      const visible =
        !context.isUserMessage && (canTranslate || canCopyTranslation || canRemoveTranslation || canAbortTranslation)

      return {
        visible,
        enabled:
          visible &&
          (context.isTranslating ? canAbortTranslation : canTranslate || canCopyTranslation || canRemoveTranslation)
      }
    }
  }),
  toolbarItem({
    id: 'useful',
    commandId: 'message.useful',
    label: ({ t }) => t('chat.message.useful.label'),
    icon: ({ isSelectedForContext }) =>
      isSelectedForContext ? <ThumbsUp size={17.5} fill="var(--primary)" strokeWidth={0} /> : <ThumbsUp size={15} />,
    availability: toolbarAvailability(
      'useful',
      ({ has, isAssistantMessage, isGrouped }) => isAssistantMessage && !!isGrouped && has('setActiveBranch')
    )
  }),
  toolbarItem({
    id: 'notes',
    commandId: 'message.exportNotes',
    label: ({ t }) => t('notes.save'),
    icon: <NotebookPen size={15} />,
    availability: toolbarAvailability(
      'notes',
      ({ has, isAssistantMessage }) => isAssistantMessage && has('exportToNotes')
    )
  }),
  toolbarItem({
    id: 'delete',
    commandId: 'message.delete',
    label: ({ t }) => t('common.delete'),
    icon: <DeleteIcon size={15} />,
    availability: ({ has, isProcessing, deleteAvailability, t }) => {
      const visible = has('deleteMessage')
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
  }),
  toolbarItem({
    id: 'more-menu',
    renderToolbar: renderMoreMenuToolbarAction,
    label: ({ t }) => t('chat.message.more'),
    icon: <Menu size={19} />,
    availability: toolbarAvailability('more-menu', ({ isUserMessage }) => !isUserMessage)
  }),
  {
    id: 'edit',
    commandId: 'message.edit',
    label: ({ t, editLabel }) => editLabel ?? t('common.edit'),
    icon: <FilePenLine size={15} />,
    group: 'write',
    order: 10,
    surface: 'menu',
    availability: (context) => {
      if (!context.canEdit || !(context.isUserMessage || context.isAssistantMessage)) return false
      if (context.isEditable) return true
      if (!context.isAssistantMessage) return false

      const reason = context.editUnavailableReason ?? getAssistantMessageEditUnavailableReason(context.messageParts)
      return { visible: true, enabled: false, reason: getAssistantMessageEditUnavailableText(reason, context.t) }
    }
  },
  {
    id: 'new-branch',
    commandId: 'message.newBranch',
    label: ({ t }) => t('chat.message.new.branch.label'),
    icon: <Split size={15} />,
    group: 'write',
    order: 20,
    surface: 'menu',
    availability: ({ has, isAssistantMessage }) => {
      if (!has('startMessageBranch') || !isAssistantMessage) return false
      return true
    }
  },
  {
    id: 'fork-session',
    commandId: 'message.forkSession',
    label: ({ forkLabel }) => forkLabel ?? '',
    icon: <Split size={15} />,
    group: 'write',
    order: 22,
    surface: 'menu',
    availability: ({ forkAvailability }) => forkAvailability
  },
  {
    id: 'copy-to-new-topic',
    commandId: 'message.copyToNewTopic',
    label: ({ t }) => t('chat.message.flow.copy_topic.label'),
    icon: <CopyPlus size={15} />,
    group: 'write',
    order: 25,
    surface: 'menu',
    availability: ({ has, isAssistantMessage }) => has('copyBranchToNewTopic') && isAssistantMessage
  },
  {
    id: 'multi-select',
    commandId: 'message.multiSelect',
    label: ({ t }) => t('chat.multiple.select.label'),
    icon: <ListChecks size={15} />,
    group: 'write',
    order: 30,
    surface: 'menu',
    availability: ({ has, isProcessing, selectionEnabled }) => ({
      visible: !!selectionEnabled && has('toggleMultiSelectMode'),
      enabled: !isProcessing
    })
  },
  {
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
        availability: ({ has }) => has('saveTextFile')
      },
      {
        id: 'save.notes',
        commandId: 'message.exportNotes',
        label: ({ t }) => t('notes.save'),
        order: 20,
        availability: ({ has, isAssistantMessage }) => isAssistantMessage && has('exportToNotes')
      },
      {
        id: 'save.knowledge',
        commandId: 'message.saveKnowledge',
        label: ({ t }) => t('chat.save.knowledge.title'),
        order: 30,
        availability: ({ has }) => has('saveToKnowledge')
      }
    ]
  },
  {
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
        availability: ({ has, menuConfig }) => menuConfig.exportMenuOptions.image && has('saveImage')
      },
      ...messageExportTargets.map(({ target, commandId, labelKey, group, option, action }, index) => ({
        id: `export.${target}`,
        commandId,
        label: ({ t }: MessageMenuState) => t(labelKey),
        group,
        order: (index + 2) * 10,
        availability: ({ has, menuConfig }: MessageMenuState) => menuConfig.exportMenuOptions[option] && has(action)
      })),
      {
        id: 'export.copy-plain-text',
        commandId: 'message.copyPlainText',
        label: ({ t }) => t('chat.topics.copy.plain_text'),
        group: 'copy',
        order: 100,
        availability: ({ has, menuConfig }) => menuConfig.exportMenuOptions.plain_text && has('copyText')
      },
      {
        id: 'export.copy-image',
        commandId: 'message.copyImage',
        label: ({ t }) => t('chat.topics.copy.image'),
        group: 'copy',
        order: 110,
        availability: ({ has, menuConfig }) => menuConfig.exportMenuOptions.image && has('copyImage')
      }
    ]
  }
]

const allowedCommand = indexMenuItems(items)

export function resolveMessageInvocation(context: MessageMenuBarActionContext, id: string, args: unknown) {
  if (typeof args !== 'string' || allowedCommand(args, messageMenuState(context)) !== id) return
  const { actions, menuConfig, message, t } = context
  const deleteDescription =
    id === 'message.delete' ? actions.getDeleteMessageConfirmationDescription?.(message) : undefined
  const confirm =
    id === 'message.delete' && (menuConfig.confirmDeleteMessage || deleteDescription !== undefined)
      ? {
          title: t('message.message.delete.content'),
          description: deleteDescription,
          confirmText: t('common.delete'),
          cancelText: t('common.cancel'),
          destructive: true
        }
      : undefined
  return { confirm, run: () => executeMessageMenuBarAction(args, context) }
}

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

function matchesMenuSurface(descriptor: ActionDescriptor<MessageMenuState>): boolean {
  if (!descriptor.surface) return true
  return Array.isArray(descriptor.surface) ? descriptor.surface.includes('menu') : descriptor.surface === 'menu'
}

function isDescriptorAvailabilityVisible(
  availability: ActionDescriptor<MessageMenuState>['availability'],
  context: MessageMenuState
): boolean {
  if (!availability) return true
  const resolved = typeof availability === 'function' ? availability(context) : availability
  if (resolved === false) return false
  if (resolved === true || resolved === undefined) return true
  return resolved.visible ?? true
}

function isMenuDescriptorVisible(descriptor: ActionDescriptor<MessageMenuState>, context: MessageMenuState): boolean {
  if (!matchesMenuSurface(descriptor) || !isDescriptorAvailabilityVisible(descriptor.availability, context)) {
    return false
  }
  if (descriptor.commandId) return true
  const children =
    typeof descriptor.children === 'function' ? descriptor.children(context) : (descriptor.children ?? [])
  return children.some((child) => isMenuDescriptorVisible(child, context))
}

export function hasMessageMenuBarMenuActions(context: MessageMenuBarActionContext): boolean {
  const state = messageMenuState(context)
  return items.some((descriptor) => isMenuDescriptorVisible(descriptor, state))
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
  return projectMenu(items, messageMenuState(context), 'toolbar').map((action) => {
    const renderToolbar = toolbarRenderers.get(action.id)
    return renderToolbar ? { ...action, renderToolbar } : action
  })
}

export function resolveMessageMenuBarMenuActions(context: MessageMenuBarActionContext): MessageMenuBarResolvedAction[] {
  return projectMenu(items, messageMenuState(context), 'menu').filter(
    (action) => !!action.commandId || action.children.length > 0
  )
}

export async function executeMessageMenuBarAction(
  actionId: string,
  context: MessageMenuBarActionContext
): Promise<boolean> {
  try {
    const live = withLiveMessageParts(context)
    const command = allowedCommand(actionId, messageMenuState(live))
    if (!command || !Object.hasOwn(handlers, command)) return false
    await handlers[command](live)
    return true
  } catch (error) {
    notifyCommandError(actionId, context, error)
    return false
  }
}
