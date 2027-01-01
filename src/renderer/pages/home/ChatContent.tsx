import { ContactRound } from 'lucide-react'
import type { ComponentProps, FC } from 'react'
import { Activity, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  MessageEditingProvider,
  MessageEditingSlotBoundary
} from '@renderer/components/chat/editing/MessageEditingContext'
import type { TopicMessageFlowLiveState } from '@renderer/components/chat/flow'
import type { MessageListActions, MessageListSelectAllPagination } from '@renderer/components/chat/messages/types'
import { PROFILE_PANE_ID } from '@renderer/components/chat/panes/profile'
import { RightPanelShortcut } from '@renderer/components/chat/panes/Shell'
import { ConversationGreeting } from '@renderer/components/chat/shell/ConversationGreeting'
import { ConversationHandoff } from '@renderer/components/chat/shell/ConversationHandoff'
import ConversationStageCenter from '@renderer/components/chat/shell/ConversationStageCenter'
import { ConversationTopBarPortal } from '@renderer/components/chat/shell/ConversationTopBarPortal'
import { shouldSuggestSubscriptionModel } from '@renderer/components/composer/subscriptionModelSuggestion'
import {
  type ChatComposerState,
  ChatComposerStateProvider
} from '@renderer/components/composer/variants/chat/ChatComposerStateContext'
import type {
  ChatComposerResolvedContext,
  ChatContextUsageSource,
  ChatConversationControlsChangeHandler
} from '@renderer/components/composer/variants/ChatComposer'
import { ResourceEditDialogEventHost } from '@renderer/components/resourceCatalog/dialogs/ResourceEditDialogEventHost'
import { dataApiService } from '@renderer/data/DataApiService'
import { useDataChange, useQuery } from '@renderer/data/hooks/useDataApi'
import { usePreference } from '@renderer/data/hooks/usePreference'
import { type ChatWriteActions, ChatWriteProvider } from '@renderer/hooks/chat/ChatWriteContext'
import { SiblingsProvider } from '@renderer/hooks/SiblingsContext'
import { useModelById, useModels } from '@renderer/hooks/useModel'
import { useTopicMessages } from '@renderer/hooks/useTopicMessages'
import { EVENT_NAMES, EventEmitter } from '@renderer/services/EventService'
import type { Topic } from '@renderer/types/topic'
import { endsWithProviderQuotaError } from '@renderer/utils/message/providerQuotaError'
import { isDataApiNotFoundError } from '@shared/data/api/errors'
import type { AssistantTurnOptions, CherryUIMessage, Message as SharedMessage } from '@shared/data/types/message'
import { isUniqueModelId, type Model, type UniqueModelId } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import { hasClearContextPart } from '@shared/data/types/uiParts'
import { normalizeMaxMessages, resolveMaxMessages } from '@shared/utils/contextSettings'

import ChatComposerSlot from './ChatComposerSlot'
import ChatMain from './ChatMain'
import { useTopicBranchActions } from './hooks/useTopicBranchActions'
import { findContextWindowBoundary } from './messages/contextWindowBoundary'
import { ContextWindowDivider } from './messages/ContextWindowDivider'
import type { AddNewTopicPayload } from './types'
import { useChatRuntimeState } from './useChatRuntimeState'

const WARM_TOPIC_CAPACITY = 3
const EMPTY_UI_MESSAGES: CherryUIMessage[] = []
const EMPTY_PARTS_BY_MESSAGE_ID = {}
const EMPTY_STREAMING_LAYERS = { historyPartsByMessageId: EMPTY_PARTS_BY_MESSAGE_ID, liveMessageIds: [] as string[] }
type ChatMainProps = ComponentProps<typeof ChatMain>

function getHandoffContextPercentage(
  messages: CherryUIMessage[],
  activeNodeId: string | null,
  candidates: Model[] | undefined,
  fallbackModel: Pick<Model, 'id' | 'contextWindow'> | undefined
): number | null {
  const active = messages.find((message) => message.id === activeNodeId)
  if (active?.role !== 'assistant') return null

  const groupId = active.metadata?.siblingsGroupId
  const group =
    typeof groupId === 'number' && groupId > 0
      ? messages.filter(
          (message) =>
            message.role === 'assistant' &&
            message.metadata?.siblingsGroupId === groupId &&
            message.metadata?.parentId === active.metadata?.parentId
        )
      : [active]
  const contextWindows = new Map<UniqueModelId, number | undefined>()
  for (const candidate of candidates ?? []) contextWindows.set(candidate.id, candidate.contextWindow)
  if (fallbackModel?.contextWindow) contextWindows.set(fallbackModel.id, fallbackModel.contextWindow)

  let highest: number | null = null
  for (const message of group) {
    const modelId = message.metadata?.modelId
    const contextTokens = message.metadata?.stats?.contextTokens
    if (
      !isUniqueModelId(modelId) ||
      typeof contextTokens !== 'number' ||
      !Number.isFinite(contextTokens) ||
      contextTokens < 0
    )
      continue
    const contextWindow = contextWindows.get(modelId)
    if (typeof contextWindow !== 'number' || !Number.isFinite(contextWindow) || contextWindow <= 0) continue
    const percentage = (contextTokens / contextWindow) * 100
    highest = highest === null ? percentage : Math.max(highest, percentage)
  }
  return highest
}

interface WarmTopicSlotSnapshot {
  chatMainProps: ChatMainProps
  chatWriteActions: ChatWriteActions
  siblingsContextValue: {
    siblingsMap: Record<string, SharedMessage[]>
    activeNodeId: string | null
  }
}

interface Props {
  topic: Topic
  onOpenCitationsPanel?: MessageListActions['openCitationsPanel']
  onNewTopic?: (payload?: AddNewTopicPayload) => void | Promise<void>
  onCreateEmptyTopic?: (payload?: AddNewTopicPayload) => void | Promise<void>
  locateMessageId?: string
  locateToEnd?: boolean
  onLocateMessageHandled?: () => void
  onBranchLiveStateChange?: (state: TopicMessageFlowLiveState | null) => void
  assistantContext?: ChatComposerResolvedContext
  providers?: Provider[]
  onConversationControlsChange?: ChatConversationControlsChangeHandler
  composerModelId?: UniqueModelId
  composerModelCandidates?: Model[]
}

/**
 * Home chat content.
 *
 * Outer shell — mounts the frame immediately; the shared message list owns the
 * initial-loading view so the composer doesn't disappear during topic switches.
 *
 * `useChatRuntimeState` owns message runtime concerns — stream handoff,
 * execution overlays, and write actions. This page keeps the provider/frame
 * composition visible.
 */
const ChatContent: FC<Props> = ({
  topic,
  onOpenCitationsPanel,
  onNewTopic,
  onCreateEmptyTopic,
  locateMessageId,
  locateToEnd,
  onLocateMessageHandled,
  onBranchLiveStateChange,
  assistantContext,
  providers,
  onConversationControlsChange,
  composerModelId,
  composerModelCandidates
}) => {
  const {
    uiMessages,
    displayIndex,
    siblingsMap,
    pathMessages,
    replyHistory,
    isLoading: isHistoryLoading,
    isStale: isHistoryStale,
    pagesBelongToTopic,
    refresh,
    activeNodeId,
    loadOlder,
    hasOlder,
    selectAllPagination,
    mutate: messagesCacheMutate,
    writeCache: messagesCacheWrite
  } = useTopicMessages(topic.id)

  return (
    <ChatContentInner
      topic={topic}
      onOpenCitationsPanel={onOpenCitationsPanel}
      onNewTopic={onNewTopic}
      onCreateEmptyTopic={onCreateEmptyTopic}
      locateMessageId={locateMessageId}
      locateToEnd={locateToEnd}
      onLocateMessageHandled={onLocateMessageHandled}
      onBranchLiveStateChange={onBranchLiveStateChange}
      assistantContext={assistantContext}
      providers={providers}
      onConversationControlsChange={onConversationControlsChange}
      composerModelId={composerModelId}
      composerModelCandidates={composerModelCandidates}
      isHistoryLoading={isHistoryLoading}
      isHistoryStale={isHistoryStale}
      pagesBelongToTopic={pagesBelongToTopic ?? !isHistoryStale}
      displayIndex={displayIndex}
      uiMessages={uiMessages}
      siblingsMap={siblingsMap}
      pathMessages={pathMessages}
      replyHistory={replyHistory}
      refresh={refresh}
      activeNodeId={activeNodeId}
      loadOlder={loadOlder}
      hasOlder={hasOlder}
      selectAllPagination={selectAllPagination}
      messagesCacheMutate={messagesCacheMutate}
      messagesCacheWrite={messagesCacheWrite}
    />
  )
}

// ============================================================================
// Inner — keeps composer mounted while history loads
// ============================================================================

interface InnerProps extends Props {
  isHistoryLoading: boolean
  isHistoryStale: boolean
  pagesBelongToTopic: boolean
  onBranchLiveStateChange?: (state: TopicMessageFlowLiveState | null) => void
  /** Live DB-backed message list; reactive to SWR refreshes. */
  uiMessages: CherryUIMessage[]
  displayIndex: ReturnType<typeof useTopicMessages>['displayIndex']
  siblingsMap: ReturnType<typeof useTopicMessages>['siblingsMap']
  pathMessages: ReturnType<typeof useTopicMessages>['pathMessages']
  replyHistory: ReturnType<typeof useTopicMessages>['replyHistory']
  refresh: () => Promise<void>
  activeNodeId: string | null
  loadOlder: () => void
  hasOlder: boolean
  selectAllPagination: MessageListSelectAllPagination
  messagesCacheMutate: ReturnType<typeof useTopicMessages>['mutate']
  messagesCacheWrite?: ReturnType<typeof useTopicMessages>['writeCache']
}

const ChatContentInner: FC<InnerProps> = ({
  topic,
  onOpenCitationsPanel,
  onNewTopic,
  onCreateEmptyTopic,
  locateMessageId,
  locateToEnd,
  onLocateMessageHandled,
  onBranchLiveStateChange,
  assistantContext,
  providers,
  onConversationControlsChange,
  composerModelId,
  composerModelCandidates,
  isHistoryLoading,
  isHistoryStale,
  pagesBelongToTopic,
  uiMessages,
  displayIndex,
  siblingsMap,
  pathMessages,
  replyHistory,
  refresh,
  activeNodeId,
  loadOlder,
  hasOlder,
  selectAllPagination,
  messagesCacheMutate,
  messagesCacheWrite
}) => {
  const { t } = useTranslation()
  const [supportsImageInput, setSupportsImageInput] = useState(false)
  const [composerTurnOptionsState, setComposerTurnOptionsState] = useState<{
    scopeKey: string
    turnOptions?: AssistantTurnOptions
  } | null>(null)
  const composerTurnOptions =
    composerTurnOptionsState?.scopeKey === topic.id ? composerTurnOptionsState.turnOptions : undefined
  const { reserveBranch } = useTopicBranchActions(topic.id)
  const assistant = assistantContext?.assistant
  const locateLoadRequestRef = useRef<string | undefined>(undefined)
  const scopedUiMessages = pagesBelongToTopic ? uiMessages : EMPTY_UI_MESSAGES
  const scopedActiveNodeId = pagesBelongToTopic ? activeNodeId : null
  const runtime = useChatRuntimeState({
    topic,
    isHistoryLoading,
    replyHistory,
    uiMessages: scopedUiMessages,
    displayIndex,
    refresh,
    activeNodeId: scopedActiveNodeId,
    messagesCacheMutate,
    messagesCacheWrite,
    assistant,
    composerModelId,
    composerTurnOptions,
    onBranchLiveStateChange
  })
  const locateRuntimeMessage = runtime.locateMessage
  const composerModelIdsRef = useRef<UniqueModelId[]>([])
  const handleConversationControlsChange = useCallback<ChatConversationControlsChangeHandler>(
    (snapshot) => {
      setSupportsImageInput(snapshot?.supportsImageInput ?? false)
      setComposerTurnOptionsState((prev) => {
        if (!snapshot) return prev === null ? prev : null
        const nextTurnOptions = snapshot.turnOptions
        if (
          prev &&
          prev.scopeKey === snapshot.scopeKey &&
          Boolean(prev.turnOptions) === Boolean(nextTurnOptions) &&
          prev.turnOptions?.reasoningEffort === nextTurnOptions?.reasoningEffort &&
          prev.turnOptions?.serviceTier === nextTurnOptions?.serviceTier &&
          prev.turnOptions?.fastMode === nextTurnOptions?.fastMode
        ) {
          return prev
        }
        return { scopeKey: snapshot.scopeKey, turnOptions: nextTurnOptions }
      })
      composerModelIdsRef.current = snapshot?.submittedMentionedModels.map((model) => model.id) ?? []
      onConversationControlsChange?.(snapshot)
    },
    [onConversationControlsChange]
  )
  // An inline UI Button sends with the models the top bar has selected, like a typed message.
  const sendRuntimeMessage = runtime.sendMessage
  const sendListMessage = useCallback<NonNullable<MessageListActions['sendMessage']>>(
    (text) => {
      const mentionedModels = composerModelIdsRef.current
      return sendRuntimeMessage(text, mentionedModels.length > 0 ? { mentionedModels } : undefined)
    },
    [sendRuntimeMessage]
  )
  const addGeneratedImageToComposer = useCallback<NonNullable<MessageListActions['addGeneratedImageToComposer']>>(
    (image) =>
      EventEmitter.emit(EVENT_NAMES.ADD_CHAT_COMPOSER_IMAGE_REFERENCE, {
        topicId: topic.id,
        ...image
      }),
    [topic.id]
  )
  const [globalMaxMessages] = usePreference('chat.context_settings.max_messages')
  const maxMessages = normalizeMaxMessages(
    resolveMaxMessages(topic.assistantId ? assistant?.settings?.contextSettings : undefined, globalMaxMessages)
  )
  const nextTurnFillsActiveNode = runtime.composerChatTarget.mode === 'reserved-branch'
  const canPreviewContextWindow =
    !isHistoryLoading &&
    !isHistoryStale &&
    !runtime.isTurnBusy &&
    (!topic.assistantId || assistant?.id === topic.assistantId)
  const precedingMessageId = hasOlder ? (pathMessages[0]?.parentId ?? undefined) : undefined
  const boundary = useMemo(
    () =>
      canPreviewContextWindow
        ? findContextWindowBoundary(pathMessages, maxMessages, { nextTurnFillsActiveNode, precedingMessageId })
        : null,
    [canPreviewContextWindow, maxMessages, nextTurnFillsActiveNode, pathMessages, precedingMessageId]
  )
  const pageEdgeMessageId = boundary?.precedingMessageId
  const { data: pageEdgeMessage } = useQuery('/messages/:id', {
    enabled: Boolean(pageEdgeMessageId),
    params: { id: pageEdgeMessageId ?? '' }
  })
  const pageEdgeHasEarlierHistory =
    pageEdgeMessage !== undefined &&
    pageEdgeMessage.id === pageEdgeMessageId &&
    pageEdgeMessage.role !== 'root' &&
    !hasClearContextPart(pageEdgeMessage.data.parts)
  const contextWindowSlots = useMemo(() => {
    if (maxMessages === null || !boundary || (pageEdgeMessageId && !pageEdgeHasEarlierHistory)) return {}
    const divider = <ContextWindowDivider limit={maxMessages} />
    return boundary.kind === 'before'
      ? { messageHead: { messageId: boundary.messageId, content: divider } }
      : { afterMessages: divider }
  }, [boundary, maxMessages, pageEdgeHasEarlierHistory, pageEdgeMessageId])
  const siblingsContextValue = useMemo(() => ({ siblingsMap, activeNodeId }), [siblingsMap, activeNodeId])
  const [warmTopicIds, setWarmTopicIds] = useState<string[]>(() => [topic.id])
  const lruOrderRef = useRef<string[]>([topic.id])
  const warmSlotsRef = useRef(new Map<string, WarmTopicSlotSnapshot>())
  useDataChange('/topics', (effects) => {
    if (!effects.some((effect) => effect.kind === 'membership')) return
    for (const candidateId of [...lruOrderRef.current]) {
      if (candidateId === topic.id) continue
      void dataApiService.get(`/topics/${candidateId}`).catch((error) => {
        if (!isDataApiNotFoundError(error)) return
        warmSlotsRef.current.delete(candidateId)
        lruOrderRef.current = lruOrderRef.current.filter((id) => id !== candidateId)
        setWarmTopicIds((prev) => (prev.includes(candidateId) ? prev.filter((id) => id !== candidateId) : prev))
      })
    }
  })

  const savedReply = useMemo(
    () => (scopedActiveNodeId ? uiMessages.find((message) => message.id === scopedActiveNodeId) : undefined),
    [scopedActiveNodeId, uiMessages]
  )
  // A live step can report usage before persistence. Only the model identity may come from its placeholder.
  const activeReply = isHistoryStale ? undefined : (runtime.activeLiveReply ?? savedReply)
  const contextTokens = activeReply?.metadata?.stats?.contextTokens
  const usageModelId =
    activeReply?.metadata?.modelId ??
    (savedReply?.metadata?.status === 'pending' ? savedReply.metadata.modelId : undefined)
  const awaitingUsage =
    !isHistoryStale && !!scopedActiveNodeId && runtime.streamingLayers.liveMessageIds.includes(scopedActiveNodeId)
  const contextUsage = useMemo<ChatContextUsageSource | null>(() => {
    if (activeReply?.role !== 'assistant' || !isUniqueModelId(usageModelId)) return null
    if (typeof contextTokens !== 'number' || !Number.isSafeInteger(contextTokens) || contextTokens <= 0) {
      return awaitingUsage ? { contextTokens: 'pending', modelId: usageModelId } : null
    }
    return { contextTokens, modelId: usageModelId }
  }, [activeReply?.role, awaitingUsage, contextTokens, usageModelId])
  const suggestSubscriptionModel = useMemo(
    () => !isHistoryStale && shouldSuggestSubscriptionModel(runtime.messages, runtime.partsByMessageId),
    [isHistoryStale, runtime.messages, runtime.partsByMessageId]
  )
  const providerQuotaExhausted = useMemo(
    () => !isHistoryStale && endsWithProviderQuotaError(uiMessages, activeNodeId),
    [activeNodeId, isHistoryStale, uiMessages]
  )

  // Generation targets the current composer selection, not the previous reply's
  // model: forwarding the reply's provider after a composer switch would send the
  // stored transcript and tool results to that provider. The usage display keeps
  // the reply's model because its context window matches the token count.
  const { models: availableModels } = useModels()
  const { model: handoffModel } = useModelById(composerModelId)
  const { model: handoffUsageModel } = useModelById(contextUsage?.modelId ?? composerModelId)
  const lastUsedModelId = useMemo<UniqueModelId | null>(() => {
    for (let index = uiMessages.length - 1; index >= 0; index--) {
      const message = uiMessages[index]
      const modelId = message.metadata?.modelId
      if (message.role === 'assistant' && message.parts.length > 0 && isUniqueModelId(modelId)) return modelId
    }
    return null
  }, [uiMessages])

  useEffect(() => {
    if (!locateMessageId && !locateToEnd) {
      locateLoadRequestRef.current = undefined
      return
    }
    if (isHistoryLoading || isHistoryStale) return
    const targetLoaded = uiMessages.some((message) => message.id === locateMessageId)
    if (!targetLoaded && !locateToEnd && hasOlder) {
      const requestKey = `${topic.id}:${locateMessageId}:${uiMessages.length}`
      if (locateLoadRequestRef.current !== requestKey) {
        locateLoadRequestRef.current = requestKey
        loadOlder()
      }
      return
    }
    locateLoadRequestRef.current = undefined
    // Claim scroll ownership before the list's pending initial-restore frame.
    if (locateToEnd || !targetLoaded) locateRuntimeMessage(null)
    else if (locateMessageId) locateRuntimeMessage(locateMessageId, true)
    onLocateMessageHandled?.()
  }, [
    hasOlder,
    isHistoryLoading,
    isHistoryStale,
    loadOlder,
    locateMessageId,
    locateToEnd,
    locateRuntimeMessage,
    onLocateMessageHandled,
    topic.id,
    uiMessages
  ])

  let renderedTopicIds = warmTopicIds
  if (!warmTopicIds.includes(topic.id)) {
    if (warmTopicIds.length < WARM_TOPIC_CAPACITY) {
      renderedTopicIds = [...warmTopicIds, topic.id]
    } else {
      const evictedId =
        lruOrderRef.current.find((id) => id !== topic.id && warmTopicIds.includes(id)) ?? warmTopicIds[0]
      renderedTopicIds = [...warmTopicIds.filter((id) => id !== evictedId), topic.id]
    }
    setWarmTopicIds(renderedTopicIds)
  }

  const cachedActiveSlot = warmSlotsRef.current.get(topic.id)
  const hasWarmTopicHistory = Boolean(cachedActiveSlot && cachedActiveSlot.chatMainProps.messages.length > 0)
  const activeChatMainProps: ChatMainProps = {
    topic,
    assistant,
    messages: pagesBelongToTopic ? runtime.messages : EMPTY_UI_MESSAGES,
    partsByMessageId: pagesBelongToTopic ? runtime.partsByMessageId : EMPTY_PARTS_BY_MESSAGE_ID,
    streamingLayers: pagesBelongToTopic ? runtime.streamingLayers : EMPTY_STREAMING_LAYERS,
    onBindRuntime: runtime.bindMessageListRuntime,
    isInitialLoading: isHistoryLoading && !hasWarmTopicHistory && runtime.messages.length === 0,
    isMessagesStale: !pagesBelongToTopic,
    loadOlder,
    hasOlder,
    selectAllPagination,
    openCitationsPanel: onOpenCitationsPanel,
    addGeneratedImageToComposer: supportsImageInput ? addGeneratedImageToComposer : undefined,
    sendMessage: sendListMessage,
    onStartBranchDraft: reserveBranch,
    messageHead: pagesBelongToTopic ? contextWindowSlots.messageHead : undefined,
    afterMessages: pagesBelongToTopic ? contextWindowSlots.afterMessages : undefined
  }

  const activeSlotSnapshot: WarmTopicSlotSnapshot =
    !pagesBelongToTopic && cachedActiveSlot
      ? {
          ...cachedActiveSlot,
          chatMainProps: {
            ...cachedActiveSlot.chatMainProps,
            topic,
            assistant
          },
          chatWriteActions: runtime.chatWriteActions
        }
      : {
          chatMainProps: activeChatMainProps,
          chatWriteActions: runtime.chatWriteActions,
          siblingsContextValue
        }

  if (pagesBelongToTopic) {
    warmSlotsRef.current.set(topic.id, activeSlotSnapshot)
  }

  useLayoutEffect(() => {
    const activeSet = new Set(renderedTopicIds)
    lruOrderRef.current = [...lruOrderRef.current.filter((id) => id !== topic.id && activeSet.has(id)), topic.id]
    for (const cachedId of warmSlotsRef.current.keys()) {
      if (!activeSet.has(cachedId)) {
        warmSlotsRef.current.delete(cachedId)
      }
    }
  }, [renderedTopicIds, topic.id])

  const activeDisplayMessages = activeSlotSnapshot.chatMainProps.messages
  const isEmptyConversation = !activeSlotSnapshot.chatMainProps.isInitialLoading && activeDisplayMessages.length === 0
  // Keep the profile reachable before a reply avatar is available.
  const needsProfileShortcut =
    isEmptyConversation ||
    (activeDisplayMessages.length > 0 && !activeDisplayMessages.some((message) => message.role === 'assistant'))
  const main = (
    <div className="relative flex h-full min-h-0 flex-1 flex-col overflow-hidden">
      {needsProfileShortcut && assistant?.name && (
        <ConversationTopBarPortal>
          <RightPanelShortcut
            tab={PROFILE_PANE_ID}
            label={t('chat.profile_pane.open', { name: assistant.name })}
            icon={<ContactRound />}
          />
        </ConversationTopBarPortal>
      )}
      {isEmptyConversation && (
        <ConversationGreeting
          avatar={assistant?.avatarSrc ?? assistant?.emoji}
          fallbackEmoji={assistant?.emoji}
          title={t('chat.home.welcome_title')}
        />
      )}
      {renderedTopicIds.map((slotTopicId) => {
        const isSlotActive = slotTopicId === topic.id
        const slotSnapshot = isSlotActive ? activeSlotSnapshot : warmSlotsRef.current.get(slotTopicId)
        if (!slotSnapshot) return null
        return (
          <Activity key={slotTopicId} mode={isSlotActive ? 'visible' : 'hidden'}>
            <ChatWriteProvider value={slotSnapshot.chatWriteActions}>
              <SiblingsProvider value={slotSnapshot.siblingsContextValue}>
                <MessageEditingSlotBoundary active={isSlotActive}>
                  <ChatMain {...slotSnapshot.chatMainProps} />
                </MessageEditingSlotBoundary>
              </SiblingsProvider>
            </ChatWriteProvider>
          </Activity>
        )
      })}
    </div>
  )
  const composerState = useMemo<ChatComposerState>(
    () => ({
      contextUsage,
      lastUsedModelId,
      lastUsedModelPending: isHistoryLoading || isHistoryStale,
      providerQuotaExhausted,
      suggestSubscriptionModel,
      chatTarget: runtime.composerChatTarget,
      assistantContext,
      providers
    }),
    [
      assistantContext,
      contextUsage,
      isHistoryLoading,
      isHistoryStale,
      lastUsedModelId,
      providerQuotaExhausted,
      providers,
      runtime.composerChatTarget,
      suggestSubscriptionModel
    ]
  )
  const composer = (
    <ChatComposerStateProvider topicId={topic.id} value={composerState}>
      {runtime.shouldRenderHomeComposer ? (
        <ChatComposerSlot
          placement="home"
          topicId={topic.id}
          assistantId={topic.assistantId}
          onSend={runtime.sendMessage}
          onNewTopic={onNewTopic}
          composerContext={runtime.composerContext}
          onConversationControlsChange={handleConversationControlsChange}
        />
      ) : (
        <ChatComposerSlot
          placement="docked"
          topicId={topic.id}
          assistantId={topic.assistantId}
          onSend={runtime.sendMessage}
          onNewTopic={onNewTopic}
          onCreateEmptyTopic={onCreateEmptyTopic}
          sendDisabled={isHistoryLoading && !hasWarmTopicHistory}
          composerContext={runtime.composerContext}
          onConversationControlsChange={handleConversationControlsChange}
        />
      )}
    </ChatComposerStateProvider>
  )
  const placement = runtime.shouldRenderHomeComposer ? 'home' : 'docked'

  return (
    <ChatWriteProvider value={runtime.chatWriteActions}>
      <MessageEditingProvider scopeKey={topic.id}>
        <div className="flex h-full min-h-0 flex-col">
          <ConversationHandoff
            key={topic.id}
            sessionId={topic.id}
            assistantId={topic.assistantId}
            onNewTopic={onCreateEmptyTopic ?? onNewTopic}
            modelId={handoffModel?.id ?? composerModelId}
            modelCandidates={composerModelCandidates}
            hasMessages={Boolean(topic.activeNodeId)}
            percentage={
              !isHistoryStale
                ? getHandoffContextPercentage(
                    uiMessages,
                    activeNodeId,
                    [...availableModels, ...(composerModelCandidates ?? [])],
                    handoffUsageModel
                  )
                : null
            }
          />
          <ConversationStageCenter placement={placement} main={main} composer={composer} />
        </div>
        <ResourceEditDialogEventHost />
      </MessageEditingProvider>
    </ChatWriteProvider>
  )
}

export default ChatContent
