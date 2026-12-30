import type { TFunction } from 'i18next'
import {
  type Dispatch,
  type SetStateAction,
  use,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react'
import { useTranslation } from 'react-i18next'

import { dataApiService } from '@data/DataApiService'
import { useMutation } from '@data/hooks/useDataApi'
import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import { useMessageEditing } from '@renderer/components/chat/editing/MessageEditingContext'
import { resolvePartFromParts } from '@renderer/components/chat/messages/blocks/MessagePartsContext'
import { useMessageAuthorAvatarSources } from '@renderer/components/chat/messages/hooks/useMessageAuthorAvatarSources'
import { useMessageListAdapterCapabilities } from '@renderer/components/chat/messages/hooks/useMessageListAdapterCapabilities'
import {
  pickMessageHeaderActions,
  pickMessageLeafActions,
  pickMessageLeafState
} from '@renderer/components/chat/messages/messageListProviderBuilder'
import {
  DEFAULT_MESSAGE_LIST_CONFIG,
  type MessageGroupRuntime,
  type MessageListActions,
  type MessageListItem,
  type MessageListMeta,
  type MessageListProviderValue,
  type MessageListRuntime,
  type MessageListSelectAllPagination,
  type MessageListState,
  type MessageRuntime,
  type MessageStreamingLayers
} from '@renderer/components/chat/messages/types'
import {
  bindCaptureMessageImageRuntime,
  flushPendingMessageImageActions,
  runMessageImageAction
} from '@renderer/components/chat/messages/utils/messageImageRuntimeActions'
import { getMessageListItemModel, toMessageListItem } from '@renderer/components/chat/messages/utils/messageListItem'
import { useProfilePaneToggle } from '@renderer/components/chat/panes/profile'
import { useOptionalRightPanelActions } from '@renderer/components/chat/panes/Shell'
import { CherryCloudModelSelector as ModelSelector } from '@renderer/components/cherryCloud/CherryCloudModelSelector'
import { type ModelSelectorFilter } from '@renderer/components/ModelSelector'
import { useChatWrite } from '@renderer/hooks/chat/ChatWriteContext'
import { useCommandHandler } from '@renderer/hooks/command'
import { SiblingsContext } from '@renderer/hooks/SiblingsContext'
import { useLanguages } from '@renderer/hooks/translate'
import { ipcApi } from '@renderer/ipc'
import { topicBrowserRuntimeService } from '@renderer/services/AgentBrowserRuntimeService'
import { EVENT_NAMES, EventEmitter } from '@renderer/services/EventService'
import { openRoute } from '@renderer/services/mainWindowNavigation'
import { popup } from '@renderer/services/popup'
import { toast } from '@renderer/services/toast'
import type { Assistant } from '@renderer/types/assistant'
import type { ExportMessagesToObsidian } from '@renderer/types/messageExport'
import type { Topic } from '@renderer/types/topic'
import { formatErrorMessageWithPrefix, isAbortError } from '@renderer/utils/error'
import { createComposerRichClipboardContentFromParts } from '@renderer/utils/message/composerClipboard'
import { getComposerTextFromParts } from '@renderer/utils/message/composerTokens'
import { type MessagePartRows, messagePartsAt } from '@renderer/utils/message/messagePartRows'
import { translateText } from '@renderer/utils/translate'
import type { TranslateLangCode } from '@shared/data/preference/preferenceTypes'
import type { CherryUIMessage } from '@shared/data/types/message'
import { createUniqueModelId, type Model as SharedModel, type UniqueModelId } from '@shared/data/types/model'
import type { DoctorSubjectRef } from '@shared/types/doctor'
import { resolveSafeExternalUrl } from '@shared/utils/externalUrlSafety'
import { isNonChatModel, isVisionModel } from '@shared/utils/model'

import {
  consumePendingTopicImageActions,
  rejectPendingTopicImageActions,
  settleTopicImageActionRequest,
  type TopicImageActionRequest,
  type TopicImageActionType
} from './topicImageActionBus'

const exportToObsidian: ExportMessagesToObsidian = async (title, messages) => {
  const { default: popup } = await import('@renderer/components/ObsidianExportPopup')
  return popup.show({ title, messages, processingMethod: '1' })
}

const logger = loggerService.withContext('HomeMessageListAdapter')

function getDoctorSubject(message: MessageListItem): DoctorSubjectRef | undefined {
  const model = getMessageListItemModel(message)
  return model ? { kind: 'chat', providerId: model.provider, modelId: model.id } : undefined
}

function openPath(path: string) {
  return ipcApi.request('system.shell.open_path', path)
}

const navigateToRoute: NonNullable<MessageListActions['navigateToRoute']> = ({ path, query }) => openRoute(path, query)

function requireChatWriteForTopic(
  chatWrite: ReturnType<typeof useChatWrite>,
  actionName: string,
  topicId: string,
  t: TFunction
) {
  if (chatWrite) return chatWrite

  logger.warn('Chat write action unavailable', {
    actionName,
    topicId
  })
  throw new Error(t('message.error.operation_unavailable'))
}

interface HomeMessageListActionsDeps {
  canStartNewContext: boolean
  chatWrite: ReturnType<typeof useChatWrite>
  copyBranchToNewTopicTrigger: (payload: { params: { id: string }; body: { nodeId: string } }) => Promise<unknown>
  imageActionConsumer?: 'capture'
  leafCapabilitiesOpenExternalUrl?: MessageListActions['openExternalUrl']
  messageItems: MessageListItem[]
  normalInteractionsEnabled: boolean
  onBindRuntime?: MessageListActions['bindRuntime']
  onStartBranchDraft?: MessageListActions['startMessageBranch']
  openChatLinksInRightPanel: boolean
  panelActions: ReturnType<typeof useOptionalRightPanelActions>
  partsByMessageId: MessagePartRows
  refetchTranslationLanguages: () => Promise<unknown>
  setTranslatingMessageIds: Dispatch<SetStateAction<ReadonlySet<string>>>
  setTranslationLanguagesRequested: Dispatch<SetStateAction<boolean>>
  t: TFunction
  topicId: string
}

function createHomeMessageListActions(depsRef: { current: HomeMessageListActionsDeps }) {
  let listRuntime: MessageListRuntime | null = null
  const translationAbortControllers = new Map<string, AbortController>()

  const setMessageTranslating = (messageId: string, isTranslating: boolean) => {
    depsRef.current.setTranslatingMessageIds((current) => {
      if (current.has(messageId) === isTranslating) return current

      const next = new Set(current)
      if (isTranslating) {
        next.add(messageId)
      } else {
        next.delete(messageId)
      }
      return next
    })
  }

  const requestTranslationLanguages = () => {
    depsRef.current.setTranslationLanguagesRequested(true)
  }

  const retryTranslationLanguages = () => {
    void depsRef.current.refetchTranslationLanguages()
  }

  const requireChatWrite = (actionName: string) => {
    const { chatWrite, t, topicId } = depsRef.current
    return requireChatWriteForTopic(chatWrite, actionName, topicId, t)
  }

  const deleteMessage: NonNullable<MessageListActions['deleteMessage']> = (messageId, traceOptions) =>
    requireChatWrite('deleteMessage').deleteMessage(messageId, traceOptions)

  const consumeTopicImageAction = (runtime: MessageListRuntime, type: TopicImageActionType, data?: Topic) => {
    const { topicId } = depsRef.current
    if (data && data.id !== topicId) return

    const requests = consumePendingTopicImageActions(topicId, type)
    if (requests.length === 0) {
      void runMessageImageAction(runtime, type)
      return
    }

    for (const request of requests) {
      settleTopicImageActionRequest(request, runMessageImageAction(runtime, type))
    }
  }

  const flushPendingTopicImageActions = (runtime: MessageListRuntime) => {
    flushPendingMessageImageActions({
      consumePendingActions: consumePendingTopicImageActions,
      runtime,
      settleActionRequest: settleTopicImageActionRequest,
      targetId: depsRef.current.topicId
    })
  }

  const bindRuntime = (
    runtime: MessageListRuntime,
    topicId: string,
    imageActionConsumer: 'capture' | undefined,
    onBindRuntime: MessageListActions['bindRuntime']
  ) => {
    listRuntime = runtime
    const clearBoundRuntime = () => {
      if (listRuntime === runtime) listRuntime = null
    }
    const unbindExternalRuntime = onBindRuntime?.(runtime)
    if (imageActionConsumer === 'capture') {
      const unbindCaptureRuntime = bindCaptureMessageImageRuntime({
        cancelMessage: 'Topic image export was cancelled',
        consumePendingActions: consumePendingTopicImageActions,
        rejectPendingActions: rejectPendingTopicImageActions,
        runtime,
        settleActionRequest: settleTopicImageActionRequest,
        targetId: topicId
      })
      return () => {
        unbindCaptureRuntime()
        clearBoundRuntime()
        if (typeof unbindExternalRuntime === 'function') {
          unbindExternalRuntime()
        }
      }
    }

    flushPendingTopicImageActions(runtime)

    const unsubscribes = [
      EventEmitter.on(EVENT_NAMES.COPY_TOPIC_IMAGE, (data?: TopicImageActionRequest['topic']) =>
        consumeTopicImageAction(runtime, 'copy', data)
      ),
      EventEmitter.on(EVENT_NAMES.EXPORT_TOPIC_IMAGE, (data?: TopicImageActionRequest['topic']) =>
        consumeTopicImageAction(runtime, 'export', data)
      )
    ]

    return () => {
      unsubscribes.forEach((unsub) => unsub())
      clearBoundRuntime()
      if (typeof unbindExternalRuntime === 'function') {
        unbindExternalRuntime()
      }
    }
  }

  const bindMessageRuntime = (messageId: string, runtime: MessageRuntime, normalInteractionsEnabled: boolean) => {
    if (!normalInteractionsEnabled) return () => {}

    const unsubscribes = [
      EventEmitter.on(EVENT_NAMES.LOCATE_MESSAGE + ':' + messageId, runtime.locateMessage),
      EventEmitter.on(EVENT_NAMES.EDIT_MESSAGE, (targetId: string) => {
        if (targetId === messageId) {
          runtime.startEditing()
        }
      })
    ]

    return () => unsubscribes.forEach((unsub) => unsub())
  }

  const bindMessageGroupRuntime = (
    messageIds: string[],
    runtime: MessageGroupRuntime,
    normalInteractionsEnabled: boolean
  ) => {
    if (!normalInteractionsEnabled) return () => {}

    const unsubscribes = messageIds.map((messageId) =>
      EventEmitter.on(EVENT_NAMES.LOCATE_MESSAGE + ':' + messageId, () => runtime.locateMessage(messageId))
    )

    return () => unsubscribes.forEach((unsub) => unsub())
  }

  const locateMessage = (messageId: string, highlight?: boolean) => {
    const runtime = listRuntime
    if (!runtime) {
      void EventEmitter.emit(EVENT_NAMES.LOCATE_MESSAGE + ':' + messageId, highlight)
      return
    }

    runtime.locateMessage(messageId)
    window.requestAnimationFrame(() => {
      void EventEmitter.emit(EVENT_NAMES.LOCATE_MESSAGE + ':' + messageId, highlight)
    })
  }

  const startNewContext = () => {
    const { canStartNewContext, t, topicId } = depsRef.current
    if (!canStartNewContext) return

    void requireChatWrite('startNewContext')
      .startNewContext()
      .then(() => {
        void EventEmitter.emit(EVENT_NAMES.FOCUS_CHAT_COMPOSER, { topicId })
      })
      .catch((error) => {
        logger.error('Failed to update context boundary:', error as Error)
        toast.error(formatErrorMessageWithPrefix(error, t('message.error.unknown')))
      })
  }

  const saveCodeBlock = async (data: { msgBlockId: string; originalContent: string; newContent: string }) => {
    const { msgBlockId, originalContent, newContent } = data
    const { t } = depsRef.current

    try {
      const resolved = resolvePartFromParts(depsRef.current.partsByMessageId, msgBlockId)
      if (resolved && resolved.part.type === 'text') {
        const textPart = resolved.part as { text?: string }
        const { updateCodeBlock } = await import('@renderer/utils/markdown')
        const updatedText = updateCodeBlock(textPart.text || '', originalContent, newContent)
        if (updatedText === null) {
          logger.warn(`Failed to save code block to message block ${msgBlockId}: no unique matching code block`)
          toast.error(t('code_block.edit.save.failed.label'))
          return
        }
        const allParts = [...(messagePartsAt(depsRef.current.partsByMessageId, resolved.messageId) || [])]
        allParts[resolved.index] = {
          ...resolved.part,
          text: updatedText
        }
        await requireChatWrite('saveCodeBlock').editMessage(resolved.messageId, allParts)
        toast.success(t('code_block.edit.save.success'))
        return
      }

      logger.error(`Failed to save code block content to message block ${msgBlockId}: unable to resolve part`)
      toast.error(t('code_block.edit.save.failed.label'))
    } catch (error) {
      logger.error(`Failed to save code block content to message block ${msgBlockId}:`, error as Error)
      toast.error(formatErrorMessageWithPrefix(error, t('code_block.edit.save.failed.label')))
    }
  }

  const abortTool = (toolId: string) => {
    // Scope must match the registration in mcpTools.ts — provider call ids can
    // collide across topics, and an unscoped abort must not hit another topic's call.
    return ipcApi.request('mcp.tool.abort_call', { callId: toolId, scope: depsRef.current.topicId })
  }

  const removeMessageErrorPart: NonNullable<MessageListActions['removeMessageErrorPart']> = async ({
    messageId,
    partId
  }) => {
    try {
      const persistedMessage = await dataApiService.get(`/messages/${messageId}`)
      const persistedParts = persistedMessage.data.parts ?? []
      const resolved = resolvePartFromParts({ [messageId]: persistedParts }, partId)
      if (!resolved || resolved.messageId !== messageId || (resolved.part.type as string) !== 'data-error') return

      await requireChatWrite('removeMessageErrorPart').editMessage(
        messageId,
        persistedParts.filter((_, index) => index !== resolved.index)
      )
    } catch (error) {
      logger.error('Failed to remove error part:', error as Error)
      throw error
    }
  }

  const createTranslationUpdater = async (
    messageId: string,
    targetLanguage: TranslateLangCode,
    controller: AbortController,
    sourceLanguage?: TranslateLangCode
  ): Promise<{
    onResponse: (accumulatedText: string) => void
    waitForPendingUpdates: () => Promise<void>
    hasPersistedText: () => boolean
  } | null> => {
    if (!depsRef.current.topicId) return null
    const write = requireChatWrite('translateMessage')
    const isCurrentTranslation = () => translationAbortControllers.get(messageId) === controller

    const currentParts = messagePartsAt(depsRef.current.partsByMessageId, messageId)
    if (!currentParts) {
      logger.error(`[createTranslationUpdater] cannot find parts for message: ${messageId}`)
      return null
    }

    const baseParts = currentParts.filter((part) => part.type !== 'data-translation')
    const loadingPart = {
      type: 'data-translation' as const,
      data: {
        content: '',
        targetLanguage,
        ...(sourceLanguage && { sourceLanguage })
      }
    }
    await write.editMessage(messageId, [...baseParts, loadingPart])
    if (!isCurrentTranslation()) return null

    let pendingUpdate = Promise.resolve()
    let persistedText = false

    const onResponse = (accumulatedText: string) => {
      if (!isCurrentTranslation()) return

      const translationPart = {
        type: 'data-translation' as const,
        data: {
          content: accumulatedText,
          targetLanguage,
          ...(sourceLanguage && { sourceLanguage })
        }
      }

      pendingUpdate = pendingUpdate
        .then(async () => {
          if (!isCurrentTranslation()) return
          await write.editMessage(messageId, [...baseParts, translationPart])
          persistedText = accumulatedText.trim().length > 0
        })
        .catch((error) => {
          logger.error('Failed to update message translation:', error as Error, { messageId })
        })
    }

    return {
      onResponse,
      waitForPendingUpdates: () => pendingUpdate,
      hasPersistedText: () => persistedText
    }
  }

  const translateMessage: NonNullable<MessageListActions['translateMessage']> = async (
    messageId,
    language,
    sourceText
  ) => {
    if (!sourceText.trim()) return
    const { t } = depsRef.current

    const controller = new AbortController()
    let translationUpdater: Awaited<ReturnType<typeof createTranslationUpdater>> = null
    try {
      translationAbortControllers.get(messageId)?.abort()
      translationAbortControllers.set(messageId, controller)
      setMessageTranslating(messageId, true)

      translationUpdater = await createTranslationUpdater(messageId, language.langCode, controller)
      if (!translationUpdater) {
        if (translationAbortControllers.get(messageId) === controller) {
          toast.error(t('message.error.unknown'))
        }
        return
      }

      await translateText(sourceText, language, translationUpdater.onResponse, controller.signal)
      await translationUpdater.waitForPendingUpdates()
    } catch (error) {
      await translationUpdater?.waitForPendingUpdates()

      const wasAborted = isAbortError(error)
      if (!wasAborted) {
        logger.error('Message translation failed', error as Error)
        const message =
          error instanceof Error && error.message === 'translate.error.not_configured'
            ? `${t('translate.error.failed')}: ${t('translate.error.not_configured')}`
            : formatErrorMessageWithPrefix(error, t('translate.error.failed'))
        toast.error(message)
      }
      // Keep already persisted text on Stop, even if the message query has not refreshed yet.
      if (
        translationAbortControllers.get(messageId) === controller &&
        !(wasAborted && translationUpdater?.hasPersistedText())
      ) {
        const currentParts = messagePartsAt(depsRef.current.partsByMessageId, messageId)
        if (currentParts) {
          const baseParts = currentParts.filter((part) => part.type !== 'data-translation')
          if (translationUpdater || baseParts.length !== currentParts.length) {
            try {
              await requireChatWrite('removeMessageTranslation').editMessage(messageId, baseParts)
            } catch (cleanupError) {
              logger.error('Failed to clean up translation loading part:', cleanupError as Error, { messageId })
            }
          }
        }
      }
    } finally {
      if (translationAbortControllers.get(messageId) === controller) {
        translationAbortControllers.delete(messageId)
        setMessageTranslating(messageId, false)
      }
    }
  }

  const abortMessageTranslation: NonNullable<MessageListActions['abortMessageTranslation']> = (messageId) => {
    translationAbortControllers.get(messageId)?.abort()
  }

  const removeMessageTranslation: NonNullable<MessageListActions['removeMessageTranslation']> = async (messageId) => {
    const currentParts = messagePartsAt(depsRef.current.partsByMessageId, messageId)
    if (!currentParts) return
    const baseParts = currentParts.filter((part) => part.type !== 'data-translation')
    if (baseParts.length === currentParts.length) return
    await requireChatWrite('removeMessageTranslation').editMessage(messageId, baseParts)
  }

  const editMessage: NonNullable<MessageListActions['editMessage']> = (messageId, parts) =>
    requireChatWrite('editMessage').editMessage(messageId, parts)

  const startMessageBranch: NonNullable<MessageListActions['startMessageBranch']> = (messageId) => {
    const { onStartBranchDraft } = depsRef.current
    if (onStartBranchDraft) {
      return onStartBranchDraft(messageId)
    }
    return requireChatWrite('startMessageBranch').setActiveNode(messageId)
  }

  const copyBranchToNewTopic: NonNullable<MessageListActions['copyBranchToNewTopic']> = async (messageId) => {
    const { copyBranchToNewTopicTrigger, topicId } = depsRef.current
    await copyBranchToNewTopicTrigger({
      params: { id: topicId },
      body: { nodeId: messageId }
    })
  }

  const setActiveBranch: NonNullable<MessageListActions['setActiveBranch']> = (messageId) =>
    requireChatWrite('setActiveBranch').setActiveBranch(messageId)

  const deleteMessageGroup: NonNullable<MessageListActions['deleteMessageGroup']> = (messageIds) =>
    requireChatWrite('deleteMessageGroup').deleteMessageGroup(messageIds)

  const deleteMessageGroupWithConfirm: NonNullable<MessageListActions['deleteMessageGroupWithConfirm']> = async (
    messageIds
  ) => {
    const { t } = depsRef.current
    const confirmed = await popup.confirm({
      title: t('message.group.delete.title'),
      content: t('message.group.delete.content'),
      centered: true,
      okButtonProps: {
        danger: true
      },
      okText: t('common.delete')
    })
    if (!confirmed) return

    try {
      await deleteMessageGroup(messageIds)
    } catch (error) {
      logger.error('Failed to delete message group:', error as Error)
      toast.error(formatErrorMessageWithPrefix(error, t('message.delete.failed')))
    }
  }

  const regenerateMessage: NonNullable<MessageListActions['regenerateMessage']> = (messageId) =>
    requireChatWrite('regenerateMessage').regenerate(messageId)

  const regenerateMessageUsingModel = (messageId: string, modelId: UniqueModelId) =>
    requireChatWrite('regenerateMessageUsingModel').regenerate(messageId, { modelId })

  const openMcpApp: NonNullable<MessageListActions['openMcpApp']> = (messageId, toolCallId, requestId) =>
    ipcApi.request('mcp.app.open', { topicId: depsRef.current.topicId, messageId, toolCallId, requestId })

  const openExternalUrl: NonNullable<MessageListActions['openExternalUrl']> = (url, options) => {
    const {
      leafCapabilitiesOpenExternalUrl,
      normalInteractionsEnabled,
      openChatLinksInRightPanel,
      panelActions,
      topicId
    } = depsRef.current
    const safeUrl = resolveSafeExternalUrl(url)
    let parsedUrl: URL | null = null
    if (safeUrl?.protocol === 'http:' || safeUrl?.protocol === 'https:') {
      try {
        parsedUrl = new URL(safeUrl.url)
      } catch {
        parsedUrl = null
      }
    }
    if (
      openChatLinksInRightPanel &&
      !options?.preserveDefaultRouting &&
      normalInteractionsEnabled &&
      topicId &&
      panelActions?.isPresentationEnabled?.() &&
      panelActions.canOpen('browser') &&
      parsedUrl &&
      !parsedUrl.username &&
      !parsedUrl.password &&
      !/^http:\/\/file\//i.test(url)
    ) {
      const pageId = topicBrowserRuntimeService.openPage(topicId, parsedUrl.href)
      if (pageId && panelActions.tryOpen('browser', { userInitiated: true, dock: true })) {
        return
      }
    }
    return leafCapabilitiesOpenExternalUrl?.(url)
  }

  return {
    requestTranslationLanguages,
    retryTranslationLanguages,
    deleteMessage,
    bindRuntime,
    bindMessageRuntime,
    bindMessageGroupRuntime,
    locateMessage,
    startNewContext,
    saveCodeBlock,
    abortTool,
    removeMessageErrorPart,
    translateMessage,
    abortMessageTranslation,
    removeMessageTranslation,
    editMessage,
    startMessageBranch,
    copyBranchToNewTopic,
    setActiveBranch,
    deleteMessageGroup,
    deleteMessageGroupWithConfirm,
    regenerateMessage,
    regenerateMessageUsingModel,
    openMcpApp,
    openExternalUrl
  }
}

interface HomeMessageListParams {
  topic: Topic
  assistant?: Assistant
  messages: CherryUIMessage[]
  partsByMessageId: MessagePartRows
  streamingLayers?: MessageStreamingLayers
  isInitialLoading?: boolean
  isMessagesStale?: boolean
  loadOlder?: () => void
  hasOlder?: boolean
  selectAllPagination?: MessageListSelectAllPagination
  openCitationsPanel?: MessageListActions['openCitationsPanel']
  addGeneratedImageToComposer?: MessageListActions['addGeneratedImageToComposer']
  sendMessage?: MessageListActions['sendMessage']
  imageActionConsumer?: 'capture'
  onBindRuntime?: MessageListActions['bindRuntime']
  onStartBranchDraft?: MessageListActions['startMessageBranch']
  messageHead?: MessageListState['messageHead']
  afterMessages?: MessageListState['afterMessages']
  onComponentUpdate?(): void
  onFirstUpdate?(): void
}

export function useHomeMessageListProviderValue({
  topic,
  assistant,
  messages,
  partsByMessageId,
  streamingLayers,
  isInitialLoading = false,
  isMessagesStale = false,
  loadOlder,
  hasOlder = false,
  selectAllPagination,
  openCitationsPanel,
  addGeneratedImageToComposer,
  sendMessage,
  imageActionConsumer,
  onBindRuntime,
  onStartBranchDraft,
  messageHead,
  afterMessages,
  onComponentUpdate,
  onFirstUpdate
}: HomeMessageListParams): MessageListProviderValue {
  const topicId = topic.id
  const assistantId = topic.assistantId
  const { trigger: copyBranchToNewTopicTrigger } = useMutation('POST', '/topics/:id/duplicate', {
    refresh: ['/topics']
  })
  const [messageNavigation] = usePreference('chat.message.navigation_mode')
  const [openChatLinksInRightPanel] = usePreference('app.browser.open_chat_links_in_right_panel')
  const panelActions = useOptionalRightPanelActions()
  const { t } = useTranslation()
  const normalInteractionsEnabled = imageActionConsumer !== 'capture'
  const [translationLanguagesRequested, setTranslationLanguagesRequested] = useState(false)
  const {
    languages: translationLanguages,
    getLabel: getTranslationLanguageLabel,
    status: translationLanguagesStatus,
    refetch: refetchTranslationLanguages
  } = useLanguages({
    enabled: normalInteractionsEnabled && translationLanguagesRequested
  })
  const chatWrite = useChatWrite()
  const siblingsContext = use(SiblingsContext)
  const { editingMessage, editingMessageId, startEditing } = useMessageEditing()
  const canStartNewContext =
    normalInteractionsEnabled && Boolean(chatWrite?.canStartNewContext) && editingMessage?.message.topicId !== topicId
  const resolvedAssistantId = assistant?.id ?? assistantId
  const messageItemCacheRef = useRef(
    new WeakMap<
      CherryUIMessage,
      {
        assistantId?: string
        item: MessageListItem
        topicId: string
      }
    >()
  )

  const messageItems = useMemo(() => {
    return messages.map((message) => {
      const cached = messageItemCacheRef.current.get(message)
      if (cached && cached.assistantId === resolvedAssistantId && cached.topicId === topicId) {
        return cached.item
      }

      const item = toMessageListItem(message, {
        assistantId: resolvedAssistantId,
        topicId
      })
      messageItemCacheRef.current.set(message, {
        assistantId: resolvedAssistantId,
        item,
        topicId
      })
      return item
    })
  }, [messages, resolvedAssistantId, topicId])

  const [translatingMessageIds, setTranslatingMessageIds] = useState<ReadonlySet<string>>(() => new Set())

  const [depsRef] = useState<{ current: HomeMessageListActionsDeps }>(() => ({
    current: {
      canStartNewContext,
      chatWrite,
      copyBranchToNewTopicTrigger,
      imageActionConsumer,
      leafCapabilitiesOpenExternalUrl: undefined,
      messageItems,
      normalInteractionsEnabled,
      onBindRuntime,
      onStartBranchDraft,
      openChatLinksInRightPanel,
      panelActions,
      partsByMessageId,
      refetchTranslationLanguages,
      setTranslatingMessageIds,
      setTranslationLanguagesRequested,
      t,
      topicId
    }
  }))
  const [adapterActions] = useState(() => createHomeMessageListActions(depsRef))

  const isMessageTranslating = useCallback(
    (messageId: string) => translatingMessageIds.has(messageId),
    [translatingMessageIds]
  )

  const diagnosticReport = useMemo(
    () => (normalInteractionsEnabled ? { location: 'home' } : undefined),
    [normalInteractionsEnabled]
  )

  const {
    errorActions,
    exportActions,
    getMessageActivityState,
    messageActivityStore,
    headerCapabilities,
    leafCapabilities,
    menuConfig,
    messageUiStateCache,
    renderConfig,
    selectionController,
    updateRenderConfig
  } = useMessageListAdapterCapabilities({
    exportToObsidian,
    topicId,
    topicName: topic.name,
    messages: messageItems,
    partsByMessageId,
    streamingLayers,
    deleteMessage: normalInteractionsEnabled ? adapterActions.deleteMessage : undefined,
    diagnosticReport,
    getDoctorSubject,
    selectAllPagination
  })
  // The conversation's current Assistant / Agent, not the snapshot each message header shows.
  const toggleAuthorProfile = useProfilePaneToggle()?.toggle

  useLayoutEffect(() => {
    depsRef.current = {
      canStartNewContext,
      chatWrite,
      copyBranchToNewTopicTrigger,
      imageActionConsumer,
      leafCapabilitiesOpenExternalUrl: leafCapabilities.openExternalUrl,
      messageItems,
      normalInteractionsEnabled,
      onBindRuntime,
      onStartBranchDraft,
      openChatLinksInRightPanel,
      panelActions,
      partsByMessageId,
      refetchTranslationLanguages,
      setTranslatingMessageIds,
      setTranslationLanguagesRequested,
      t,
      topicId
    }
  }, [
    canStartNewContext,
    chatWrite,
    copyBranchToNewTopicTrigger,
    depsRef,
    imageActionConsumer,
    leafCapabilities.openExternalUrl,
    messageItems,
    normalInteractionsEnabled,
    onBindRuntime,
    onStartBranchDraft,
    openChatLinksInRightPanel,
    panelActions,
    partsByMessageId,
    refetchTranslationLanguages,
    t,
    topicId
  ])

  useEffect(() => {
    if (!assistant) return
    onFirstUpdate?.()
  }, [assistant, messageItems, onFirstUpdate])

  useEffect(() => {
    const handle = requestAnimationFrame(() => onComponentUpdate?.())
    return () => cancelAnimationFrame(handle)
  }, [onComponentUpdate])

  useCommandHandler(
    'chat.message.copy_last',
    () => {
      const lastMessage = messageItems.findLast((message) => !message.isContextBoundary)
      if (lastMessage) {
        const parts = messagePartsAt(depsRef.current.partsByMessageId, lastMessage.id) ?? []
        const richContent = leafCapabilities.copyRichContent ? createComposerRichClipboardContentFromParts(parts) : null
        const text = getComposerTextFromParts(parts)
        const copyTask = richContent
          ? leafCapabilities.copyRichContent?.(richContent, { successMessage: t('message.copy.success') })
          : navigator.clipboard.writeText(text)
        void Promise.resolve(copyTask)
          .then(() => {
            if (!richContent) toast.success(t('message.copy.success'))
          })
          .catch((error) => {
            logger.error('Failed to copy last message:', error as Error)
            toast.error(formatErrorMessageWithPrefix(error, t('common.copy_failed')))
          })
      }
    },
    { enabled: normalInteractionsEnabled }
  )

  useCommandHandler(
    'chat.message.edit_last_user',
    () => {
      const lastUserMessage = depsRef.current.messageItems.findLast((m) => m.role === 'user' && !m.isContextBoundary)
      if (lastUserMessage) {
        void EventEmitter.emit(EVENT_NAMES.EDIT_MESSAGE, lastUserMessage.id)
      }
    },
    { enabled: normalInteractionsEnabled }
  )

  useEffect(() => {
    const currentTopicId = topic.id
    return () => rejectPendingTopicImageActions(currentTopicId, new Error('Topic image export was cancelled'))
  }, [topic.id])

  const bindRuntime = useCallback(
    (runtime: MessageListRuntime) => adapterActions.bindRuntime(runtime, topic.id, imageActionConsumer, onBindRuntime),
    [adapterActions, imageActionConsumer, onBindRuntime, topic.id]
  )

  const bindMessageRuntime = useCallback(
    (messageId: string, runtime: MessageRuntime) =>
      adapterActions.bindMessageRuntime(messageId, runtime, normalInteractionsEnabled),
    [adapterActions, normalInteractionsEnabled]
  )

  const bindMessageGroupRuntime = useCallback(
    (messageIds: string[], runtime: MessageGroupRuntime) =>
      adapterActions.bindMessageGroupRuntime(messageIds, runtime, normalInteractionsEnabled),
    [adapterActions, normalInteractionsEnabled]
  )

  const getMessageSiblings = useCallback(
    (messageId: string) => {
      const group = siblingsContext?.siblingsMap[messageId]
      if (!group || group.length < 2) return null

      const activeIndex = group.findIndex((message) => message.id === messageId)
      return {
        group: group.map((message) => ({
          id: message.id,
          preview: getComposerTextFromParts(message.data.parts ?? [])
            .replace(/\s+/g, ' ')
            .trim()
        })),
        activeIndex: activeIndex >= 0 ? activeIndex : 0
      }
    },
    [siblingsContext]
  )

  const getMessageDeleteAvailability = useCallback<NonNullable<MessageListActions['getMessageDeleteAvailability']>>(
    (messageId) =>
      requireChatWriteForTopic(chatWrite, 'getMessageDeleteAvailability', topic.id, t).getMessageDeleteAvailability(
        messageId
      ),
    [chatWrite, t, topic.id]
  )

  const renderRegenerateModelPicker = useCallback<NonNullable<MessageListActions['renderRegenerateModelPicker']>>(
    ({ message, messageParts, trigger, onOpenChange }) => {
      const messageModel = getMessageListItemModel(message)
      const currentMentionModel = messageModel
        ? ({
            id: createUniqueModelId(messageModel.provider, messageModel.id),
            providerId: messageModel.provider,
            name: messageModel.name,
            group: messageModel.group
          } as SharedModel)
        : undefined

      const mentionModelFilter: ModelSelectorFilter = (model) => {
        if (isNonChatModel(model)) return false
        const needsVision = messageParts.some((part) => part.type === 'file' && part.mediaType?.startsWith('image/'))
        if (needsVision && !isVisionModel(model)) return false
        return true
      }

      const onSelectMentionModel = async (selected: SharedModel | undefined) => {
        if (!selected) return
        try {
          await adapterActions.regenerateMessageUsingModel(message.id, selected.id)
        } catch (error) {
          logger.error('Failed to regenerate message using selected model:', error as Error)
          toast.error(formatErrorMessageWithPrefix(error, t('message.error.unknown')))
        }
      }

      return (
        <ModelSelector
          multiple={false}
          value={currentMentionModel}
          filter={mentionModelFilter}
          offerFilter={(offer) =>
            !messageParts.some((part) => part.type === 'file' && part.mediaType?.startsWith('image/')) ||
            Boolean(offer.capabilities?.includes('image-recognition'))
          }
          onSelect={onSelectMentionModel}
          trigger={trigger}
          onOpenChange={onOpenChange}
        />
      )
    },
    [adapterActions, t]
  )

  const state = useMemo<MessageListState>(
    () => ({
      topic,
      messages: messageItems,
      partsByMessageId,
      streamingLayers,
      isInitialLoading,
      isMessagesStale,
      hasOlder,
      messageNavigation,
      messageHead: normalInteractionsEnabled ? messageHead : undefined,
      afterMessages: normalInteractionsEnabled ? afterMessages : undefined,
      ...DEFAULT_MESSAGE_LIST_CONFIG,
      listKey: resolvedAssistantId,
      renderConfig,
      menuConfig,
      selection: selectionController.selection,
      editingMessageId,
      translationLanguages,
      translationLanguagesStatus,
      getMessageUiState: messageUiStateCache.getMessageUiState,
      getMessageSiblings,
      messageActivityStore,
      getMessageActivityState,
      isMessageTranslating,
      ...pickMessageLeafState(leafCapabilities),
      getTranslationLanguageLabel
    }),
    [
      editingMessageId,
      getMessageActivityState,
      getMessageSiblings,
      isMessageTranslating,
      getTranslationLanguageLabel,
      hasOlder,
      isInitialLoading,
      isMessagesStale,
      leafCapabilities,
      menuConfig,
      messageUiStateCache.getMessageUiState,
      messageItems,
      messageActivityStore,
      afterMessages,
      messageHead,
      messageNavigation,
      normalInteractionsEnabled,
      partsByMessageId,
      renderConfig,
      resolvedAssistantId,
      selectionController.selection,
      streamingLayers,
      topic,
      translationLanguages,
      translationLanguagesStatus
    ]
  )

  const actions = useMemo<MessageListActions>(
    () => ({
      loadOlder,
      bindRuntime,
      bindMessageRuntime,
      bindMessageGroupRuntime,
      locateMessage: adapterActions.locateMessage,
      addGeneratedImageToComposer: normalInteractionsEnabled ? addGeneratedImageToComposer : undefined,
      sendMessage: normalInteractionsEnabled ? sendMessage : undefined,
      ...(canStartNewContext && { startNewContext: adapterActions.startNewContext }),
      saveCodeBlock: adapterActions.saveCodeBlock,
      ...exportActions,
      ...errorActions,
      ...pickMessageLeafActions(leafCapabilities),
      openExternalUrl: adapterActions.openExternalUrl,
      navigateToRoute,
      ...pickMessageHeaderActions({ ...headerCapabilities, toggleAuthorProfile }),
      removeMessageErrorPart: adapterActions.removeMessageErrorPart,
      openPath,
      openCitationsPanel,
      abortTool: adapterActions.abortTool,
      openMcpApp: normalInteractionsEnabled ? adapterActions.openMcpApp : undefined,
      ...selectionController.actions,
      updateMessageUiState: messageUiStateCache.updateMessageUiState,
      updateRenderConfig,
      editMessage: adapterActions.editMessage,
      startEditing,
      getMessageDeleteAvailability: normalInteractionsEnabled ? getMessageDeleteAvailability : undefined,
      deleteMessage: normalInteractionsEnabled ? adapterActions.deleteMessage : undefined,
      startMessageBranch: adapterActions.startMessageBranch,
      copyBranchToNewTopic: normalInteractionsEnabled ? adapterActions.copyBranchToNewTopic : undefined,
      setActiveBranch: adapterActions.setActiveBranch,
      deleteMessageGroup: adapterActions.deleteMessageGroup,
      deleteMessageGroupWithConfirm: adapterActions.deleteMessageGroupWithConfirm,
      regenerateMessage: adapterActions.regenerateMessage,
      regenerateMessageUsingModel: adapterActions.regenerateMessageUsingModel,
      requestTranslationLanguages: normalInteractionsEnabled ? adapterActions.requestTranslationLanguages : undefined,
      retryTranslationLanguages: normalInteractionsEnabled ? adapterActions.retryTranslationLanguages : undefined,
      translateMessage: adapterActions.translateMessage,
      abortMessageTranslation: adapterActions.abortMessageTranslation,
      removeMessageTranslation: adapterActions.removeMessageTranslation,
      renderRegenerateModelPicker
    }),
    [
      adapterActions,
      addGeneratedImageToComposer,
      bindMessageGroupRuntime,
      bindMessageRuntime,
      bindRuntime,
      canStartNewContext,
      errorActions,
      exportActions,
      getMessageDeleteAvailability,
      headerCapabilities,
      leafCapabilities,
      loadOlder,
      messageUiStateCache.updateMessageUiState,
      normalInteractionsEnabled,
      openCitationsPanel,
      renderRegenerateModelPicker,
      selectionController.actions,
      sendMessage,
      startEditing,
      toggleAuthorProfile,
      updateRenderConfig
    ]
  )

  const assistantAvatarSources = useMessageAuthorAvatarSources(messageItems, topic.id)
  const meta = useMemo<MessageListMeta>(
    () => ({
      selectionLayer: true,
      userProfile: headerCapabilities.userProfile,
      assistantProfile: assistant
        ? { id: assistant.id, name: assistant.name, avatar: assistant.avatarSrc ?? assistant.emoji }
        : undefined,
      assistantAvatarSources,
      imageExportFileName: topic.name
    }),
    [assistant, assistantAvatarSources, headerCapabilities.userProfile, topic.name]
  )

  return useMemo(() => ({ state, actions, meta }), [actions, meta, state])
}
