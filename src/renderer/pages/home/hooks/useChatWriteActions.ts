import type { ChatRequestOptions } from 'ai'
import { useCallback, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { dataApiService } from '@data/DataApiService'
import { loggerService } from '@logger'
import type { ChatWriteActions } from '@renderer/hooks/chat/ChatWriteContext'
import { ipcApi } from '@renderer/ipc'
import { getStreamBlockedError } from '@renderer/services/aiTransport'
import { invalidateCachedMessageUiStates } from '@renderer/services/messageUiStateCache'
import { toast } from '@renderer/services/toast'
import type { Assistant } from '@renderer/types/assistant'
import type { Topic } from '@renderer/types/topic'
import { resolveResendModelIds } from '@renderer/utils/chat/resendModelIds'
import { sharedMessageToUIMessage } from '@renderer/utils/message/messageProjection'
import { resolveUniqueModelId } from '@renderer/utils/message/modelIdentity'
import { aiStreamAdmissionReasons, type AiStreamOpenResponse } from '@shared/ai/transport'
import { DataApiError, ErrorCode } from '@shared/data/api/errors'
import type {
  AssistantTurnOptions,
  BranchMessagesResponse,
  CherryUIMessage,
  Message as DbMessage,
  ModelPromptPair
} from '@shared/data/types/message'
import { type UniqueModelId } from '@shared/data/types/model'
import { createClearContextPart, hasClearContextPart, withTranslationPart } from '@shared/data/types/uiParts'
import { aiStreamAdmissionReason } from '@shared/ipc/errors/ai'

import type { useTopicMessagesCache } from './useTopicMessagesCache'

const logger = loggerService.withContext('useChatWriteActions')

function getDirectAssistantModelIds(messages: CherryUIMessage[], userMessageId: string): UniqueModelId[] {
  const modelIds = new Set<UniqueModelId>()

  for (const message of messages) {
    if (message.role !== 'assistant') continue
    if (message.metadata?.parentId !== userMessageId) continue

    const snapshot = message.metadata?.messageSnapshot
    const model = snapshot?.model
    const modelId = resolveUniqueModelId(message.metadata?.modelId, model)
    if (modelId) modelIds.add(modelId)
  }

  return Array.from(modelIds)
}

function getInheritedTurnOptions(
  messages: CherryUIMessage[],
  target: CherryUIMessage | undefined
): AssistantTurnOptions | undefined {
  if (!target) return undefined
  if (target.role === 'assistant') return target.metadata?.turnOptions

  const directAssistants = messages.filter(
    (message) => message.role === 'assistant' && message.metadata?.parentId === target.id
  )
  const source = directAssistants.find((message) => message.metadata?.isActiveBranch) ?? directAssistants.at(-1)
  const turnOptions = source?.metadata?.turnOptions
  if (!turnOptions) return turnOptions

  // Regenerating one model narrows that reply's stored modelPrompts to the
  // regenerated model. Merge the pairs every direct reply stored so a later
  // edit-and-resend still supplies the full comparison map; the active
  // branch's entries win because they carry the latest reviewed prompts.
  if (turnOptions.modelPrompts === undefined) return turnOptions
  const merged = new Map<string, ModelPromptPair>()
  for (const reply of directAssistants) {
    if (reply === source) continue
    for (const pair of reply.metadata?.turnOptions?.modelPrompts ?? []) {
      if (!merged.has(pair.modelId)) merged.set(pair.modelId, pair)
    }
  }
  for (const pair of turnOptions.modelPrompts) {
    merged.set(pair.modelId, pair)
  }
  return { ...turnOptions, modelPrompts: [...merged.values()] }
}

function turnOptionsRequestFields(turnOptions: AssistantTurnOptions | undefined): AssistantTurnOptions {
  return {
    ...(turnOptions?.modelPrompts !== undefined && { modelPrompts: turnOptions.modelPrompts }),
    ...(turnOptions?.reasoningEffort !== undefined && { reasoningEffort: turnOptions.reasoningEffort }),
    ...(turnOptions?.serviceTier !== undefined && { serviceTier: turnOptions.serviceTier }),
    ...(turnOptions?.fastMode !== undefined && { fastMode: turnOptions.fastMode })
  }
}

export type ReservedMessageSeedOptions = Pick<
  Exclude<AiStreamOpenResponse, { mode: 'blocked' }>,
  'activeExecutions' | 'preserveActiveNode'
>

interface Params {
  topic: Topic
  uiMessages: CherryUIMessage[]
  activeNodeId: string | null
  regenerate: (options?: ChatRequestOptions) => Promise<void>
  stop: () => Promise<void>
  refresh: () => Promise<void>
  cache: ReturnType<typeof useTopicMessagesCache>
  seedReservedMessages: (messages: CherryUIMessage[], options?: ReservedMessageSeedOptions) => Promise<void>
  scrollToBottom: () => void
  startNewContextBlocked: boolean
  assistant?: Assistant
  composerModelId?: UniqueModelId
  composerTurnOptions?: AssistantTurnOptions
}

interface Result {
  actions: ChatWriteActions
  retryFailedMessage: (message: CherryUIMessage, modelId: UniqueModelId) => Promise<void>
  /** Capability flags the send path needs to mirror — exposed so
   *  `handleSend` builds the same body shape. */
  capabilityBody: Record<string, unknown>
}

export function useChatWriteActions(params: Params): Result {
  const {
    topic,
    uiMessages,
    activeNodeId,
    regenerate,
    stop,
    refresh,
    cache,
    seedReservedMessages,
    scrollToBottom,
    startNewContextBlocked,
    assistant,
    composerModelId,
    composerTurnOptions
  } = params
  const {
    branchWithoutIds,
    seedOptimisticBranch,
    seedReservedMessages: seedMessagesCache,
    rollbackBranch,
    deleteMessageTrigger,
    deleteMessageGroupTrigger,
    patchMessageTrigger,
    createSiblingTrigger,
    createMessageTrigger,
    setActiveNodeTrigger
  } = cache
  const { t } = useTranslation()
  const currentTopicIdRef = useRef(topic.id)
  currentTopicIdRef.current = topic.id
  const pendingRetries = useRef(new Set<string>())
  const startNewContextPromisesRef = useRef(new Map<string, Promise<void>>())
  const [startingNewContextTopicIds, setStartingNewContextTopicIds] = useState<ReadonlySet<string>>(() => new Set())
  const isStartingNewContext = startingNewContextTopicIds.has(topic.id)

  const scrollToBottomIfTopicCurrent = useCallback(
    (expectedTopicId: string) => {
      if (currentTopicIdRef.current === expectedTopicId) {
        scrollToBottom()
      }
    },
    [scrollToBottom]
  )

  const handleStartNewContext = useCallback<ChatWriteActions['startNewContext']>(() => {
    const actionTopicId = topic.id
    const inFlight = startNewContextPromisesRef.current.get(actionTopicId)
    if (inFlight) {
      return inFlight
    }
    if (!activeNodeId || startNewContextBlocked) {
      return Promise.resolve()
    }

    setStartingNewContextTopicIds((prev) => {
      const next = new Set(prev)
      next.add(actionTopicId)
      return next
    })
    const operation = (async () => {
      const activeMessage = uiMessages.find((message) => message.id === activeNodeId)
      if (hasClearContextPart(activeMessage?.parts)) {
        await seedOptimisticBranch((items) => branchWithoutIds(items, new Set([activeNodeId])))
        try {
          await deleteMessageTrigger({ params: { id: activeNodeId }, query: { cascade: false } })
          logger.info('Removed context boundary', { messageId: activeNodeId, topicId: actionTopicId })
        } catch (error) {
          await rollbackBranch()
          throw error
        }
      } else {
        try {
          const message = await createMessageTrigger({
            params: { topicId: actionTopicId },
            body: {
              parentId: activeNodeId,
              role: 'user',
              status: 'success',
              data: { parts: [createClearContextPart()] }
            }
          })
          await seedMessagesCache([sharedMessageToUIMessage(message)])
          logger.info('Created context boundary', { messageId: message.id, topicId: actionTopicId })
        } catch (error) {
          await rollbackBranch()
          throw error
        }
      }

      scrollToBottomIfTopicCurrent(actionTopicId)
    })()

    const trackedOperation = operation.finally(() => {
      if (startNewContextPromisesRef.current.get(actionTopicId) === trackedOperation) {
        startNewContextPromisesRef.current.delete(actionTopicId)
        setStartingNewContextTopicIds((prev) => {
          if (!prev.has(actionTopicId)) return prev
          const next = new Set(prev)
          next.delete(actionTopicId)
          return next
        })
      }
    })
    startNewContextPromisesRef.current.set(actionTopicId, trackedOperation)
    return trackedOperation
  }, [
    activeNodeId,
    branchWithoutIds,
    createMessageTrigger,
    deleteMessageTrigger,
    rollbackBranch,
    scrollToBottomIfTopicCurrent,
    seedMessagesCache,
    seedOptimisticBranch,
    startNewContextBlocked,
    topic.id,
    uiMessages
  ])
  const canStartNewContext = Boolean(activeNodeId) && !startNewContextBlocked && !isStartingNewContext

  const getMessageDeleteAvailability = useCallback<ChatWriteActions['getMessageDeleteAvailability']>(
    (id: string) => {
      const message = uiMessages.find((item) => item.id === id)
      if (!message) return { enabled: false, reason: 'not-loaded' }
      if (message.role === 'assistant' && message.metadata?.status === 'pending') {
        return { enabled: false, reason: 'generating' }
      }
      return { enabled: true }
    },
    [uiMessages]
  )

  const handleDeleteMessage = useCallback<ChatWriteActions['deleteMessage']>(
    async (id, options) => {
      // Reject unloaded targets before the first optimistic or persistent write. First-turn
      // messages follow the same splice path as every other message; the backend reparents their
      // children onto the topic's virtual root.
      const selectionContainsUnavailableMessage = options?.selectedMessageIds?.some((messageId) => {
        return !getMessageDeleteAvailability(messageId).enabled
      })
      if (!getMessageDeleteAvailability(id).enabled || selectionContainsUnavailableMessage) {
        throw new Error('Message deletion is unavailable')
      }

      // Main owns context inheritance and reparenting; wait for its authoritative
      // refresh to preserve the surviving replies in the group.
      try {
        await deleteMessageTrigger({ params: { id }, query: { cascade: false } })
        invalidateCachedMessageUiStates([id])
      } catch (err: unknown) {
        await rollbackBranch()
        throw err
      }
      logger.info('Deleted message', { id })
    },
    [deleteMessageTrigger, getMessageDeleteAvailability, rollbackBranch]
  )

  const handleDeleteMessageGroup = useCallback<ChatWriteActions['deleteMessageGroup']>(
    async (messageIds) => {
      const uniqueMessageIds = Array.from(new Set(messageIds))
      if (
        uniqueMessageIds.length === 0 ||
        uniqueMessageIds.some((messageId) => !getMessageDeleteAvailability(messageId).enabled)
      ) {
        throw new Error('Message group deletion is unavailable')
      }
      // Optimistically remove only the rendered representatives. The service resolves the
      // complete sibling group inside its transaction and returns the authoritative ids.
      await seedOptimisticBranch((prev) => branchWithoutIds(prev, new Set(uniqueMessageIds)))
      try {
        const result = await deleteMessageGroupTrigger({ params: { id: uniqueMessageIds[0] } })
        await seedOptimisticBranch((prev) => branchWithoutIds(prev, new Set(result.deletedIds)))
        invalidateCachedMessageUiStates(result.deletedIds)
        logger.info('Deleted message group', { count: result.deletedIds.length })
      } catch (err) {
        await rollbackBranch()
        throw err
      }
    },
    [branchWithoutIds, deleteMessageGroupTrigger, getMessageDeleteAvailability, rollbackBranch, seedOptimisticBranch]
  )

  const handleEditMessage = useCallback<ChatWriteActions['editMessage']>(
    async (messageId, edit) => {
      await seedOptimisticBranch((items) => {
        const patch = (msg: BranchMessagesResponse['items'][number]['message']) => {
          if (msg.id !== messageId) return msg
          const parts = Array.isArray(edit) ? edit : withTranslationPart(msg.data.parts, edit.translation)
          return { ...msg, data: { ...msg.data, parts } }
        }
        return items.map((item) => ({
          ...item,
          message: patch(item.message),
          siblingsGroup: item.siblingsGroup?.map(patch)
        }))
      })
      try {
        await patchMessageTrigger({
          params: { id: messageId },
          body: Array.isArray(edit) ? { data: { parts: edit } } : edit
        })
        logger.info('Edited message', { messageId, partCount: Array.isArray(edit) ? edit.length : undefined })
      } catch (err) {
        await rollbackBranch()
        throw err
      }
    },
    [patchMessageTrigger, rollbackBranch, seedOptimisticBranch]
  )

  const capabilityBody = useMemo<Record<string, unknown>>(
    () => ({
      enableWebSearch: assistant?.settings.enableWebSearch
    }),
    [assistant?.settings.enableWebSearch]
  )

  /** Regenerate with capability body + target-driven anchor/model. */
  const regenerateWithCapabilities = useCallback(
    async (
      messageId?: string,
      options?: { modelId?: UniqueModelId; turnOptions?: AssistantTurnOptions; sourceMessage?: CherryUIMessage }
    ) => {
      const target = options?.sourceMessage ?? (messageId ? uiMessages.find((m) => m.id === messageId) : undefined)
      const parentAnchorId = target
        ? target.role === 'user'
          ? target.id
          : (target.metadata?.parentId ?? undefined)
        : undefined
      const targetStatus = target?.metadata?.status
      const isFailedAssistant =
        target?.role === 'assistant' &&
        targetStatus !== 'pending' &&
        (targetStatus === 'error' || targetStatus === 'paused' || (target.parts?.length ?? 0) === 0)
      // Pending replies are not a regeneration target; otherwise use the current composer selection.
      const regenerateModelId = options?.modelId ?? (targetStatus === 'pending' ? undefined : composerModelId)
      const retryModelId =
        target?.role === 'assistant'
          ? (regenerateModelId ?? (target.metadata?.modelId as UniqueModelId | undefined))
          : regenerateModelId
      // Only a persisted explicit selection pins the model; sibling history cannot establish intent.
      const effectiveRegenerateModelId =
        target?.metadata?.modelSelection === 'explicit' ? retryModelId : regenerateModelId
      const turnOptions = options?.turnOptions ?? composerTurnOptions ?? getInheritedTurnOptions(uiMessages, target)
      const canRetryInPlace =
        isFailedAssistant &&
        parentAnchorId !== undefined &&
        retryModelId !== undefined &&
        (regenerateModelId === undefined || regenerateModelId === target.metadata?.modelId)

      if (canRetryInPlace) {
        if (pendingRetries.current.has(target.id)) return
        pendingRetries.current.add(target.id)
        try {
          const ack = await ipcApi.request('ai.stream.open', {
            trigger: 'regenerate-message',
            topicId: topic.id,
            parentAnchorId,
            retryMessageId: target.id,
            mentionedModelIds: [retryModelId],
            ...turnOptionsRequestFields(turnOptions)
          })
          if (ack.mode === 'blocked') throw getStreamBlockedError(ack)
          await seedReservedMessages(ack.reservedMessages ?? [], {
            activeExecutions: ack.activeExecutions,
            preserveActiveNode: ack.preserveActiveNode
          })
        } finally {
          pendingRetries.current.delete(target.id)
        }
        return
      }

      // Main decides atomically whether the chosen model can join a still-live reply group.
      if (target?.role === 'assistant' && parentAnchorId && effectiveRegenerateModelId) {
        const ack = await ipcApi.request('ai.stream.open', {
          trigger: 'regenerate-message',
          topicId: topic.id,
          parentAnchorId,
          appendToLiveGroupMessageId: target.id,
          mentionedModelIds: [effectiveRegenerateModelId],
          ...turnOptionsRequestFields(turnOptions)
        })
        if (ack.mode === 'blocked') throw getStreamBlockedError(ack)
        await seedReservedMessages(ack.reservedMessages ?? [], {
          activeExecutions: ack.activeExecutions,
          preserveActiveNode: ack.preserveActiveNode
        })
        return
      }

      await regenerate({
        body: {
          ...capabilityBody,
          ...(parentAnchorId && { parentAnchorId }),
          ...(regenerateModelId && { mentionedModels: [regenerateModelId] }),
          ...turnOptionsRequestFields(turnOptions)
        }
      })
    },
    [regenerate, capabilityBody, uiMessages, seedReservedMessages, topic.id, composerModelId, composerTurnOptions]
  )

  const handleForkAndResend = useCallback<ChatWriteActions['forkAndResend']>(
    async (messageId, editedParts, turnOptions) => {
      const inheritedModelIds = getDirectAssistantModelIds(uiMessages, messageId)
      const sourceMessage = uiMessages.find((message) => message.id === messageId)
      const inheritedOptions = getInheritedTurnOptions(uiMessages, sourceMessage)
      const effectiveTurnOptions = { ...inheritedOptions, ...turnOptions, modelPrompts: inheritedOptions?.modelPrompts }
      const newMessage = await createSiblingTrigger({
        params: { id: messageId },
        body: { parts: editedParts }
      })
      await seedReservedMessages([
        {
          id: newMessage.id,
          role: 'user',
          parts: editedParts,
          metadata: {
            parentId: newMessage.parentId,
            siblingsGroupId: newMessage.siblingsGroupId ?? undefined,
            status: newMessage.status,
            createdAt: newMessage.createdAt
          }
        }
      ])
      await refresh()
      logger.info('Forked user message', { sourceId: messageId, newId: newMessage.id })
      const resendModelIds = resolveResendModelIds(inheritedModelIds, Boolean(topic.assistantId))

      // Bypass `regenerateWithCapabilities` here: its `uiMessages`
      // closure is still the pre-fork snapshot in this microtask (the
      // outer ChatContent hasn't re-rendered with the refreshed SWR
      // data yet), so the anchor lookup would miss the new user. We
      // already know the anchor is the new user's own id.
      let ack: AiStreamOpenResponse
      try {
        ack = await ipcApi.request('ai.stream.open', {
          trigger: 'regenerate-message',
          topicId: topic.id,
          parentAnchorId: newMessage.id,
          ...(resendModelIds.length > 0 && { mentionedModelIds: resendModelIds }),
          ...turnOptionsRequestFields(effectiveTurnOptions)
        })
      } catch (error) {
        if (aiStreamAdmissionReason(error) === aiStreamAdmissionReasons.PROVIDER_DISABLED) {
          // Provider was disabled in the race window between `createSibling` and `ai.stream.open`;
          // roll back the orphaned fork and restore the prior active branch before surfacing the error.
          try {
            await deleteMessageTrigger({ params: { id: newMessage.id } })
            if (activeNodeId) {
              await setActiveNodeTrigger({ params: { id: topic.id }, body: { nodeId: activeNodeId } })
            }
            await refresh()
          } catch (rollbackError) {
            logger.warn('Failed to roll back orphaned sibling after disabled-provider rejection', {
              topicId: topic.id,
              newId: newMessage.id,
              error: rollbackError
            })
          }
        }
        throw error
      }

      if (ack.mode === 'blocked') {
        throw getStreamBlockedError(ack)
      }

      await seedReservedMessages(ack.reservedMessages ?? [], {
        activeExecutions: ack.activeExecutions,
        preserveActiveNode: ack.preserveActiveNode
      })
      scrollToBottomIfTopicCurrent(topic.id)
    },
    [
      createSiblingTrigger,
      deleteMessageTrigger,
      setActiveNodeTrigger,
      seedReservedMessages,
      scrollToBottomIfTopicCurrent,
      refresh,
      activeNodeId,
      topic.id,
      topic.assistantId,
      uiMessages
    ]
  )

  const handleResend = useCallback<ChatWriteActions['resend']>(
    async (messageId) => {
      const target = messageId ? uiMessages.find((m) => m.id === messageId) : undefined
      const parentAnchorId = target
        ? target.role === 'user'
          ? target.id
          : (target.metadata?.parentId ?? undefined)
        : undefined

      if (!parentAnchorId) {
        await regenerateWithCapabilities(messageId)
        return
      }

      const modelId = target?.role === 'assistant' ? (target.metadata?.modelId as UniqueModelId | undefined) : undefined
      const turnOptions = getInheritedTurnOptions(uiMessages, target)
      const ack = await ipcApi.request('ai.stream.open', {
        trigger: 'regenerate-message',
        topicId: topic.id,
        parentAnchorId,
        ...(modelId && { mentionedModelIds: [modelId] }),
        ...turnOptionsRequestFields(turnOptions)
      })

      if (ack.mode === 'blocked') {
        throw getStreamBlockedError(ack)
      }

      await seedReservedMessages(ack.reservedMessages ?? [], {
        activeExecutions: ack.activeExecutions,
        preserveActiveNode: ack.preserveActiveNode
      })
      scrollToBottomIfTopicCurrent(topic.id)
    },
    [regenerateWithCapabilities, seedReservedMessages, scrollToBottomIfTopicCurrent, topic.id, uiMessages]
  )

  const handleSetActiveNode = useCallback<ChatWriteActions['setActiveNode']>(
    async (messageId) => {
      try {
        await setActiveNodeTrigger({
          params: { id: topic.id },
          body: { nodeId: messageId }
        })
      } catch (err) {
        if (err instanceof DataApiError && err.code === ErrorCode.NOT_FOUND) {
          logger.warn('setActiveNode on unpersisted message', { messageId, topicId: topic.id })
          toast.warning(t('message.error.still_syncing'))
          return
        }
        throw err
      }
    },
    [setActiveNodeTrigger, t, topic.id]
  )

  const handleSetActiveBranch = useCallback<ChatWriteActions['setActiveBranch']>(
    async (throughNodeId) => {
      let leafId = throughNodeId
      try {
        const path = (await dataApiService.get(`/topics/${topic.id}/path`, {
          query: { nodeId: throughNodeId }
        })) as DbMessage[]
        if (path.length > 0) {
          leafId = path[path.length - 1].id
        }
      } catch (err) {
        if (err instanceof DataApiError && err.code === ErrorCode.NOT_FOUND) {
          logger.warn('setActiveBranch on unpersisted message', { throughNodeId, topicId: topic.id })
          toast.warning(t('message.error.still_syncing'))
          return
        }
        throw err
      }
      try {
        await setActiveNodeTrigger({ params: { id: topic.id }, body: { nodeId: leafId } })
      } catch (err) {
        if (err instanceof DataApiError && err.code === ErrorCode.NOT_FOUND) {
          logger.warn('setActiveBranch leaf vanished mid-flight', { leafId, topicId: topic.id })
          return
        }
        throw err
      }
    },
    [setActiveNodeTrigger, t, topic.id]
  )

  const handlePause = useCallback<ChatWriteActions['pause']>(() => {
    void stop().catch((error) => {
      logger.error('Failed to pause chat stream', { topicId: topic.id, error })
    })
  }, [stop, topic.id])

  const getLiveDirectAssistantModelIds = useCallback(
    (userMessageId: string) => getDirectAssistantModelIds(uiMessages, userMessageId),
    [uiMessages]
  )

  const actions = useMemo<ChatWriteActions>(
    () => ({
      canStartNewContext,
      startNewContext: handleStartNewContext,
      regenerate: async (messageId, options) => regenerateWithCapabilities(messageId, options),
      resend: handleResend,
      getMessageDeleteAvailability,
      getDirectAssistantModelIds: getLiveDirectAssistantModelIds,
      deleteMessage: handleDeleteMessage,
      deleteMessageGroup: handleDeleteMessageGroup,
      pause: handlePause,
      editMessage: handleEditMessage,
      forkAndResend: handleForkAndResend,
      setActiveNode: handleSetActiveNode,
      setActiveBranch: handleSetActiveBranch,
      refresh
    }),
    [
      canStartNewContext,
      regenerateWithCapabilities,
      handleStartNewContext,
      handleResend,
      getMessageDeleteAvailability,
      getLiveDirectAssistantModelIds,
      handleDeleteMessage,
      handleDeleteMessageGroup,
      handlePause,
      handleEditMessage,
      handleForkAndResend,
      handleSetActiveNode,
      handleSetActiveBranch,
      refresh
    ]
  )

  const retryFailedMessage = useCallback(
    (message: CherryUIMessage, modelId: UniqueModelId) =>
      regenerateWithCapabilities(message.id, {
        modelId,
        turnOptions: message.metadata?.turnOptions,
        sourceMessage: { ...message, metadata: { ...message.metadata, status: 'error' } }
      }),
    [regenerateWithCapabilities]
  )

  return { actions, capabilityBody, retryFailedMessage }
}
