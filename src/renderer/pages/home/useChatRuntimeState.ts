import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { useInvalidateCache } from '@data/hooks/useDataApi'
import { loggerService } from '@logger'
// oxlint-disable-next-line barrel/closed -- Bypass the flow barrel so chat startup does not touch TopicMessageFlowCanvas.
import {
  buildTopicMessageFlowLiveState,
  type TopicMessageFlowLiveState
} from '@renderer/components/chat/flow/topicMessageFlowLiveTree'
import type { MessageListRuntime } from '@renderer/components/chat/messages/types'
import { dispatchLocateMessage } from '@renderer/components/chat/messages/utils/dispatchLocateMessage'
import type { ComposerContextValue } from '@renderer/components/composer/ComposerContext'
import { useToolApprovalComposerOverrides } from '@renderer/components/composer/useToolApprovalComposerOverrides'
import { usePreference } from '@renderer/data/hooks/usePreference'
import { useChatWithHistory } from '@renderer/hooks/useChatWithHistory'
import { useConversationErrorToasts } from '@renderer/hooks/useConversationErrorToasts'
import { useConversationTurnController } from '@renderer/hooks/useConversationTurnController'
import { useHistoryReplies } from '@renderer/hooks/useHistoryReplies'
import type { ReplyHistory } from '@renderer/hooks/useHistoryRowUpdates'
import { useStableStringArray } from '@renderer/hooks/useStableStringArray'
import { useTopicCompletion } from '@renderer/hooks/useTopicCompletion'
import { useTopicSpeech } from '@renderer/hooks/useTopicSpeech'
import { useTopicAwaitingApproval, useTopicStreamStatus } from '@renderer/hooks/useTopicStreamStatus'
import { openSettingsTab } from '@renderer/services/mainWindowNavigation'
import { toast } from '@renderer/services/toast'
import { autoReadService } from '@renderer/services/voice'
import type { Assistant } from '@renderer/types/assistant'
import type { ExecutionFinishEvent } from '@renderer/types/message'
import type { Topic } from '@renderer/types/topic'
import { createPartsByMessageId } from '@renderer/utils/message/exportView'
import { mergeLiveReplies, mergeMessagesById } from '@renderer/utils/message/mergeMessagesById'
import { activeReplyIds, replyParts } from '@renderer/utils/message/messagePartRows'
import { isRenderableConversationMessage } from '@renderer/utils/message/messageProjection'
import { type ActiveExecution, aiStreamAdmissionReasons, type ComposerChatTarget } from '@shared/ai/transport'
import type { CherryMessagePart, CherryUIMessage } from '@shared/data/types/message'
import {
  isUniqueModelId,
  parseUniqueModelId,
  type ServiceTierSelection,
  type UniqueModelId
} from '@shared/data/types/model'
import { hasClearContextPart } from '@shared/data/types/uiParts'
import { aiStreamAdmissionDetail, aiStreamAdmissionReason } from '@shared/ipc/errors/ai'
import type { ReasoningEffortOption } from '@shared/types/aiSdk'

import { type ReservedMessageSeedOptions, useChatWriteActions } from './hooks/useChatWriteActions'
import { useToolApprovalBridge } from './hooks/useToolApprovalBridge'
import { useTopicMessagesCache, type UseTopicMessagesCacheParams } from './hooks/useTopicMessagesCache'

const logger = loggerService.withContext('useChatRuntimeState')
const EMPTY_LIVE_MESSAGES: CherryUIMessage[] = []
const EMPTY_LIVE_EXECUTIONS: ActiveExecution[] = []

export interface ChatTurnInput {
  text: string
  options?: {
    mentionedModels?: UniqueModelId[]
    userMessageParts?: CherryMessagePart[]
    reasoningEffort?: ReasoningEffortOption
    serviceTier?: ServiceTierSelection
    fastMode?: boolean
    chatTarget?: ComposerChatTarget
  }
}

interface UseChatRuntimeStateParams {
  topic: Topic
  isHistoryLoading: boolean
  replyHistory: ReplyHistory
  displayIndex(id: string): number | undefined
  uiMessages: CherryUIMessage[]
  refresh: () => Promise<void>
  activeNodeId: string | null
  messagesCacheMutate: UseTopicMessagesCacheParams['mutate']
  messagesCacheWrite?: UseTopicMessagesCacheParams['writeCache']
  assistant?: Assistant
  composerModelId?: UniqueModelId
  onBranchLiveStateChange?: (state: TopicMessageFlowLiveState | null) => void
}

function mergeActiveExecutions(...sources: ReadonlyArray<readonly ActiveExecution[]>): ActiveExecution[] {
  const order: string[] = []
  const byId = new Map<string, ActiveExecution>()

  for (const executions of sources) {
    for (const execution of executions) {
      const slot = JSON.stringify([execution.executionId, execution.anchorMessageId ?? null])
      const existing = byId.get(slot)
      if (!existing) order.push(slot)
      if (existing && existing.attemptId > execution.attemptId) continue
      byId.set(slot, {
        ...existing,
        ...execution,
        anchorMessageId: execution.anchorMessageId ?? existing?.anchorMessageId
      })
    }
  }

  return order.flatMap((slot) => {
    const execution = byId.get(slot)
    return execution ? [execution] : []
  })
}

function projectBranchFlowMessages(
  optimisticReservations: CherryUIMessage[],
  persistedMessages: CherryUIMessage[],
  liveMessages: CherryUIMessage[]
): CherryUIMessage[] {
  return mergeMessagesById(optimisticReservations, persistedMessages, liveMessages)
}

function executionAttemptKey(execution: ActiveExecution): number {
  return execution.attemptId
}

export function useChatRuntimeState({
  topic,
  isHistoryLoading,
  replyHistory,
  displayIndex,
  uiMessages,
  refresh,
  activeNodeId,
  messagesCacheMutate,
  messagesCacheWrite,
  assistant,
  composerModelId,
  onBranchLiveStateChange
}: UseChatRuntimeStateParams) {
  const { t } = useTranslation()
  const [scrollToBottomOnSend] = usePreference('chat.message.scroll_to_bottom_on_send')
  const [autoReadEnabled] = usePreference('feature.voice.auto_read.enabled')
  const { regenerate, stop, activeExecutions, projection } = useChatWithHistory(topic.id, refresh)
  const { status: streamStatus, isPending: isTopicStreamPending } = useTopicStreamStatus(topic.id)
  const isTopicAwaitingApproval = useTopicAwaitingApproval(topic.id)
  const messages = uiMessages
  const invalidateCache = useInvalidateCache()
  const errorToastsRef = useRef<ReturnType<typeof useConversationErrorToasts> | null>(null)
  const messageListRuntimeRef = useRef<MessageListRuntime | null>(null)
  const bindMessageListRuntime = useCallback((runtime: MessageListRuntime) => {
    messageListRuntimeRef.current = runtime
    return () => {
      if (messageListRuntimeRef.current === runtime) {
        messageListRuntimeRef.current = null
      }
    }
  }, [])
  const scrollToBottom = useCallback(() => {
    requestAnimationFrame(() => messageListRuntimeRef.current?.scrollToBottom())
  }, [])
  const locateMessage = useCallback((messageId: string | null, highlight?: boolean) => {
    if (messageId === null) messageListRuntimeRef.current?.scrollToBottom()
    else dispatchLocateMessage(messageListRuntimeRef.current, messageId, highlight)
  }, [])

  const currentTopicIdRef = useRef(topic.id)
  currentTopicIdRef.current = topic.id
  const [branchLiveState, setBranchLiveState] = useState<{
    topicId: string
    messages: CherryUIMessage[]
    executions: ActiveExecution[]
    activeNodeOverride: { previousActiveNodeId: string | null; activeNodeId: string } | null
  }>(() => ({
    topicId: topic.id,
    messages: EMPTY_LIVE_MESSAGES,
    executions: EMPTY_LIVE_EXECUTIONS,
    activeNodeOverride: null
  }))
  const branchLiveMessages = branchLiveState.topicId === topic.id ? branchLiveState.messages : EMPTY_LIVE_MESSAGES
  const branchLiveExecutions = branchLiveState.topicId === topic.id ? branchLiveState.executions : EMPTY_LIVE_EXECUTIONS
  const branchLiveActiveNodeOverride = branchLiveState.topicId === topic.id ? branchLiveState.activeNodeOverride : null
  const finishedBranchExecutionKeysRef = useRef<Set<number>>(new Set())
  const runtimeBranchLiveStatePublishedRef = useRef(false)
  const branchLiveResetTopicIdRef = useRef(topic.id)
  useEffect(() => {
    if (branchLiveResetTopicIdRef.current === topic.id) return
    branchLiveResetTopicIdRef.current = topic.id
    finishedBranchExecutionKeysRef.current.clear()
  }, [topic.id])
  useEffect(() => {
    setBranchLiveState((current) =>
      current.topicId === topic.id &&
      current.activeNodeOverride &&
      current.activeNodeOverride.previousActiveNodeId !== activeNodeId
        ? { ...current, activeNodeOverride: null }
        : current
    )
  }, [activeNodeId, topic.id])
  const branchActiveExecutions = useMemo(
    () => mergeActiveExecutions([...activeExecutions], branchLiveExecutions),
    [activeExecutions, branchLiveExecutions]
  )
  const branchActiveExecutionsRef = useRef(branchActiveExecutions)
  branchActiveExecutionsRef.current = branchActiveExecutions
  useEffect(() => {
    const activeKeys = new Set(branchActiveExecutions.map(executionAttemptKey))
    for (const key of finishedBranchExecutionKeysRef.current) {
      if (!activeKeys.has(key)) {
        finishedBranchExecutionKeysRef.current.delete(key)
      }
    }
  }, [branchActiveExecutions])

  const finishRef = useRef<((executionId: string, event: ExecutionFinishEvent) => void) | undefined>(undefined)
  const liveAssistants = useHistoryReplies(projection, branchActiveExecutions, replyHistory, streamStatus)
  useTopicSpeech(topic.id, branchActiveExecutions, autoReadEnabled, (_executionId, event) =>
    autoReadService.update({
      ...event,
      enabled: autoReadEnabled,
      scope: topic.id,
      eligible: (event.type === 'snapshot' ? event.message.id : event.messageId) === branchFlowActiveNodeIdRef.current
    })
  )
  useTopicCompletion(topic.id, branchActiveExecutions, (executionId, event) => {
    errorToastsRef.current?.onFinish(executionId, event)
    finishRef.current?.(executionId, event)
  })

  const persistedPartsByMessageId = useMemo(() => createPartsByMessageId(messages), [messages])
  const partsByMessageId = useMemo(
    () => replyParts(persistedPartsByMessageId, liveAssistants),
    [persistedPartsByMessageId, liveAssistants]
  )
  const liveMessageIds = useStableStringArray(activeReplyIds(branchActiveExecutions, liveAssistants))
  const streamingLayers = useMemo(
    () => ({ historyPartsByMessageId: persistedPartsByMessageId, liveMessageIds }),
    [persistedPartsByMessageId, liveMessageIds]
  )
  const activeAwaitingInputMessageId = useMemo(() => {
    const index = activeNodeId ? displayIndex(activeNodeId) : undefined
    const active = index === undefined ? undefined : messages[index]
    return active && !isRenderableConversationMessage(active) ? active.id : null
  }, [activeNodeId, displayIndex, messages])
  const composerChatTarget = useMemo<ComposerChatTarget>(
    () => ({
      parentAnchorId: activeNodeId,
      mode: activeAwaitingInputMessageId ? 'reserved-branch' : 'active-path'
    }),
    [activeAwaitingInputMessageId, activeNodeId]
  )
  const visibleHistory = useMemo(() => {
    if (messages.every(isRenderableConversationMessage)) return { messages, displayIndex }
    const visible = messages.filter(isRenderableConversationMessage)
    const positions = new Map(visible.map((message, index) => [message.id, index]))
    return { messages: visible, displayIndex: (id: string) => positions.get(id) }
  }, [messages, displayIndex])
  const displayMessages = useMemo(
    () => mergeLiveReplies(visibleHistory.messages, liveAssistants, visibleHistory.displayIndex, 'append'),
    [visibleHistory, liveAssistants]
  )

  // Tool-approval card surface. Awaiting-approval tools render `null` inline
  // (see MessageMcpTool / AgentExecutionTimeline), so the composer override is
  // the only approve/deny UI. The bridge delivers each queue-head decision to
  // main; MessageService publishes every committed change so the next card
  // comes from refreshed DB state, then Main starts the continuation after
  // every approval settles.
  const respondToolApproval = useToolApprovalBridge(topic.id)
  const toolApprovalComposerOverrides = useToolApprovalComposerOverrides({
    topicId: topic.id,
    partsByMessageId,
    persistedPartsByMessageId,
    streamingLayers,
    onRespond: respondToolApproval
  })
  const composerContext = useMemo<ComposerContextValue>(
    () => ({ overrides: toolApprovalComposerOverrides }),
    [toolApprovalComposerOverrides]
  )

  const cache = useTopicMessagesCache({
    topicId: topic.id,
    mutate: messagesCacheMutate,
    writeCache: messagesCacheWrite
  })
  const seedMessagesCache = cache.seedReservedMessages
  const seedReservedMessages = useCallback(
    async (reservedMessages: CherryUIMessage[], options: ReservedMessageSeedOptions = {}) => {
      const seedTopicId = topic.id
      const { activeExecutions: openedExecutions, preserveActiveNode } = options
      if (currentTopicIdRef.current === seedTopicId) {
        errorToastsRef.current?.track(openedExecutions, reservedMessages)
      }
      if (reservedMessages.length > 0 && currentTopicIdRef.current === seedTopicId) {
        const reservedExecutions = openedExecutions ?? []
        if (reservedExecutions.length > 0) {
          for (const execution of reservedExecutions) {
            finishedBranchExecutionKeysRef.current.delete(executionAttemptKey(execution))
          }
        }
        setBranchLiveState((current) => {
          const base =
            current.topicId === seedTopicId
              ? current
              : {
                  topicId: seedTopicId,
                  messages: EMPTY_LIVE_MESSAGES,
                  executions: EMPTY_LIVE_EXECUTIONS,
                  activeNodeOverride: null
                }
          const reservedActiveNodeId = !preserveActiveNode ? reservedMessages.at(-1)?.id : undefined
          return {
            topicId: seedTopicId,
            messages: mergeMessagesById(base.messages, reservedMessages),
            executions:
              reservedExecutions.length > 0
                ? mergeActiveExecutions(base.executions, reservedExecutions)
                : base.executions,
            activeNodeOverride: reservedActiveNodeId
              ? { previousActiveNodeId: activeNodeId, activeNodeId: reservedActiveNodeId }
              : base.activeNodeOverride
          }
        })
      }
      await seedMessagesCache(reservedMessages, { preserveActiveNode })
    },
    [activeNodeId, seedMessagesCache, topic.id]
  )
  const ensureConversation = useCallback(
    async ({ options }: ChatTurnInput) => {
      if (isHistoryLoading) return null

      return {
        topicId: topic.id,
        parentAnchorId: options?.chatTarget ? options.chatTarget.parentAnchorId : (activeNodeId ?? null)
      }
    },
    [activeNodeId, isHistoryLoading, topic.id]
  )
  const buildStreamRequest = useCallback(
    ({ text, options }: ChatTurnInput, conversation: { topicId: string; parentAnchorId: string | null }) => {
      const requestOptions = {
        topicId: conversation.topicId,
        mentionedModelIds: options?.mentionedModels,
        reasoningEffort: options?.reasoningEffort,
        serviceTier: options?.serviceTier,
        ...(options?.fastMode ? { fastMode: true as const } : {})
      }

      return {
        ...requestOptions,
        trigger: 'submit-message' as const,
        parentAnchorId: conversation.parentAnchorId ?? undefined,
        userMessageParts: options?.userMessageParts ?? [{ type: 'text' as const, text }],
        ...(options?.chatTarget ? { targetMode: options.chatTarget.mode } : {})
      }
    },
    []
  )
  const refreshMetadata = useCallback(
    ({ topicId }: { topicId: string }) => invalidateCache(['/topics', `/topics/${topicId}`]),
    [invalidateCache]
  )
  const { phase: turnPhase, send } = useConversationTurnController<
    ChatTurnInput,
    { topicId: string; parentAnchorId: string | null }
  >({
    scopeKey: topic.id,
    onRollback: cache.rollbackBranch,
    ensureConversation,
    buildStreamRequest,
    refreshMetadata,
    onAccepted: (ack) => {
      if (!ack.reservedMessages?.length) {
        errorToastsRef.current?.track(ack.activeExecutions, ack.reservedMessages)
        return
      }
      return seedReservedMessages(ack.reservedMessages, ack)
    },
    onError: (error, input) => {
      const targetModelId =
        input.options?.mentionedModels?.length === 1
          ? input.options.mentionedModels[0]
          : (composerModelId ?? assistant?.modelId ?? undefined)
      if (aiStreamAdmissionReason(error) === aiStreamAdmissionReasons.PROVIDER_DISABLED) {
        const detail = aiStreamAdmissionDetail(error)
        const rejectedModelId = detail?.modelId ?? targetModelId
        const selected =
          rejectedModelId && isUniqueModelId(rejectedModelId) ? parseUniqueModelId(rejectedModelId) : undefined
        const disabledProviderId = detail?.providerId ?? selected?.providerId
        toast.warning({
          title: t('error.provider_disabled'),
          description: selected?.modelId,
          action: {
            label: t('toast.error.configure'),
            onClick: () =>
              openSettingsTab(
                disabledProviderId
                  ? `/settings/provider?id=${encodeURIComponent(disabledProviderId)}`
                  : '/settings/provider'
              )
          }
        })
        return
      }
      void errorToastsRef.current?.report(error, targetModelId)
    }
  })

  const activeStreamingMessageIds = useMemo(() => new Set(liveMessageIds), [liveMessageIds])
  const activeAnchorMessages = useMemo(
    () =>
      liveMessageIds
        .flatMap((id) => displayIndex(id) ?? [])
        .sort((a, b) => a - b)
        .map((index) => messages[index]),
    [displayIndex, liveMessageIds, messages]
  )
  const branchFlowLiveMessages = useMemo(
    () => projectBranchFlowMessages(branchLiveMessages, activeAnchorMessages, liveAssistants),
    [activeAnchorMessages, branchLiveMessages, liveAssistants]
  )
  const branchFlowActiveNodeId =
    branchLiveActiveNodeOverride?.previousActiveNodeId === activeNodeId
      ? branchLiveActiveNodeOverride.activeNodeId
      : activeNodeId
  const branchFlowActiveNodeIdRef = useRef(branchFlowActiveNodeId)
  branchFlowActiveNodeIdRef.current = branchFlowActiveNodeId

  useEffect(() => {
    if (!onBranchLiveStateChange) return

    if (branchActiveExecutions.length === 0 && branchFlowLiveMessages.length === 0) {
      if (runtimeBranchLiveStatePublishedRef.current) {
        runtimeBranchLiveStatePublishedRef.current = false
        onBranchLiveStateChange(null)
      }
      return
    }

    const liveState = buildTopicMessageFlowLiveState({
      topicId: topic.id,
      messages: branchFlowLiveMessages,
      partsByMessageId,
      // Ordinary reservations optimistically activate their persisted branch before the cache
      // catches up. In-place retry/live-group append do not create this override, and a persisted
      // or user-selected active node immediately supersedes it.
      activeNodeId: branchFlowActiveNodeId,
      streamingMessageIds: activeStreamingMessageIds
    })

    if (!liveState) {
      if (runtimeBranchLiveStatePublishedRef.current) {
        runtimeBranchLiveStatePublishedRef.current = false
        onBranchLiveStateChange(null)
      }
      return
    }

    runtimeBranchLiveStatePublishedRef.current = true
    onBranchLiveStateChange(liveState)
  }, [
    branchFlowActiveNodeId,
    branchActiveExecutions.length,
    activeStreamingMessageIds,
    branchFlowLiveMessages,
    onBranchLiveStateChange,
    partsByMessageId,
    topic.id
  ])

  const handleExecutionFinish = useCallback(
    (executionId: string, { attemptId, message, isAbort, isError }: ExecutionFinishEvent) => {
      const finishTopicId = topic.id
      void autoReadService.consume({
        enabled: autoReadEnabled,
        message,
        attemptId,
        isAbort,
        isError,
        eligible: currentTopicIdRef.current === finishTopicId && message.id === branchFlowActiveNodeIdRef.current
      })
      const finishedKey = attemptId
      const treeCachePath = `/topics/${finishTopicId}/tree`
      void (async () => {
        try {
          await invalidateCache(treeCachePath)
        } catch (err) {
          logger.warn('failed to reconcile topic branch flow after execution finish', err as Error)
        }
        if (currentTopicIdRef.current !== finishTopicId) return
        finishedBranchExecutionKeysRef.current.add(finishedKey)
        const replacementIsLive = branchActiveExecutionsRef.current.some(
          (execution) =>
            execution.executionId === executionId &&
            execution.anchorMessageId === message.id &&
            executionAttemptKey(execution) !== finishedKey
        )
        const hasRemainingExecutions =
          !replacementIsLive &&
          branchActiveExecutionsRef.current.some(
            (execution) => !finishedBranchExecutionKeysRef.current.has(executionAttemptKey(execution))
          )
        setBranchLiveState((current) => {
          if (current.topicId !== finishTopicId) return current
          const nextExecutions = current.executions.filter(
            (execution) => executionAttemptKey(execution) !== finishedKey
          )
          if (replacementIsLive) {
            return { ...current, executions: nextExecutions }
          }
          if (hasRemainingExecutions) {
            return {
              ...current,
              executions: nextExecutions,
              messages: current.messages.filter((item) => item.id !== message.id)
            }
          }
          return {
            topicId: finishTopicId,
            executions: nextExecutions,
            messages: EMPTY_LIVE_MESSAGES,
            activeNodeOverride: null
          }
        })
        if (!replacementIsLive && !hasRemainingExecutions) {
          runtimeBranchLiveStatePublishedRef.current = false
          onBranchLiveStateChange?.(null)
        }
      })()
    },
    [autoReadEnabled, invalidateCache, onBranchLiveStateChange, topic.id]
  )
  finishRef.current = handleExecutionFinish

  const shouldRenderHomeComposer = false
  const isTurnBusy =
    isTopicStreamPending || isTopicAwaitingApproval || turnPhase === 'persisting' || turnPhase === 'opening'

  const { actions: chatWriteActions, retryFailedMessage } = useChatWriteActions({
    topic,
    uiMessages: messages,
    activeNodeId,
    regenerate,
    stop,
    refresh,
    cache,
    seedReservedMessages,
    scrollToBottom,
    startNewContextBlocked: isHistoryLoading || isTurnBusy,
    assistant,
    composerModelId
  })
  const errorToasts = useConversationErrorToasts(topic.id, {
    retry: retryFailedMessage,
    trimContext: async () => {
      if (!chatWriteActions.canStartNewContext || isTopicStreamPending) return false
      const activeMessage = messages.find((message) => message.id === activeNodeId)
      if (hasClearContextPart(activeMessage?.parts)) return false
      await chatWriteActions.startNewContext()
      return true
    }
  })
  errorToastsRef.current = errorToasts

  const sendMessage = useCallback(
    async (text: string, options?: ChatTurnInput['options']) => {
      try {
        const sent = await send({ text, options })
        if (sent && scrollToBottomOnSend) scrollToBottom()
        return sent
      } catch (err) {
        logger.warn('failed to open conversation turn', err as Error)
        throw err
      }
    },
    [scrollToBottom, scrollToBottomOnSend, send]
  )

  return {
    messages: displayMessages,
    activeLiveReply: liveAssistants.find((reply) => reply.id === activeNodeId),
    partsByMessageId,
    streamingLayers,
    isTurnBusy,
    shouldRenderHomeComposer,
    chatWriteActions,
    bindMessageListRuntime,
    locateMessage,
    sendMessage,
    composerChatTarget,
    composerContext
  }
}
