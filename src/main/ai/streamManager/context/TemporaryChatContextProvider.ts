/**
 * In-memory temporary topics — append-only, no tree, no siblings.
 * Routing is state-based (`hasTopic`): after `persist()`, the topic
 * moves out of the in-memory map and the persistent provider takes over.
 */

import { v7 as uuidv7 } from 'uuid'

import { assistantDataService } from '@data/services/AssistantService'
import { loggerService } from '@logger'
import { resolveContextSettings } from '@main/ai/contextBuild/resolveContextSettings'
import { resolveGlobalContextSettings } from '@main/ai/contextBuild/resolveRequestContextSettings'
import { temporaryChatService } from '@main/data/services/TemporaryChatService'
import { isAgentSessionTopic } from '@shared/ai/agentSessionTopic'
import { toContentRole } from '@shared/data/types/message'
import { parseUniqueModelId, type UniqueModelId } from '@shared/data/types/model'
import { getKnowledgeBaseIdsFromParts } from '@shared/data/types/uiParts'

import type { AiStreamRequest } from '../../types'
import { PersistenceListener } from '../listeners/PersistenceListener'
import { TemporaryChatBackend } from '../persistence/backends/TemporaryChatBackend'
import type { CherryUIMessage, StreamListener } from '../types'
import type { ChatContextProvider, DispatchContext, PreparedDispatch } from './ChatContextProvider'
import type { MainContinueConversationRequest, MainDispatchRequest } from './dispatch'
import { resolveAssistantModelId, resolveModels } from './modelResolution'

const logger = loggerService.withContext('TemporaryChatContextProvider')

export class TemporaryChatContextProvider implements ChatContextProvider {
  readonly name = 'temporary'
  readonly isPersistentConversation = false

  canHandle(topicId: string): boolean {
    // Defensive — agent-session prefix is never temporary regardless of `hasTopic`.
    if (isAgentSessionTopic(topicId)) return false
    return temporaryChatService.hasTopic(topicId)
  }

  async prepareDispatch(
    subscriber: StreamListener,
    req: MainDispatchRequest,
    ctx: DispatchContext
  ): Promise<PreparedDispatch> {
    if (req.trigger === 'edit-agent-message') throw new Error('Agent editing requires an Agent session')
    if (req.trigger === 'regenerate-message') {
      throw new Error('regenerate-message is not supported for temporary chats (immutable append-only)')
    }
    if (req.trigger === 'continue-conversation') {
      // Tool-approval resume: the paused assistant reply lives in the
      // in-memory store (the DB path cannot see it), so the continuation is
      // prepared from that store and terminalizes by replacing the paused
      // row in place. This is what lets task-confirm approval cards work in
      // temporary chats instead of exempting them from confirmation.
      return this.prepareContinueDispatch(subscriber, req, ctx)
    }
    if (req.trigger === 'steer-continuation') {
      // Never reached: steers are only enqueued for persistent topics (provider-gated in dispatch).
      throw new Error('steer-continuation is not supported for temporary chats')
    }
    // Temporary chats have no steer queue, so a busy submit can't be absorbed. Refuse it here rather
    // than letting `send()` take the inject branch and silently discard the models (the message would
    // be persisted to the in-memory history, acked as success, and never answered). The renderer
    // disables input while busy; main holds its own line. Mirrors the trigger guards above.
    if (ctx.hasLiveStream) {
      throw new Error('Cannot submit to a temporary chat while a turn is in flight')
    }

    const topic = temporaryChatService.getTopic(req.topicId)
    if (!topic) throw new Error(`Temporary topic not found: ${req.topicId}`)

    const selectedModelId = req.mentionedModelIds?.[0]
    const { assistantId, defaultModelId } =
      !topic.assistantId && selectedModelId
        ? { assistantId: undefined, defaultModelId: selectedModelId }
        : resolveAssistantModelId(topic.assistantId)

    let resolveWith: UniqueModelId[] | undefined
    if (req.mentionedModelIds?.length) {
      if (req.mentionedModelIds.length > 1) {
        logger.warn('Temporary chat received multiple mentionedModelIds — only the first is used', {
          topicId: req.topicId,
          mentioned: req.mentionedModelIds
        })
      }
      resolveWith = [req.mentionedModelIds[0]]
    }
    const models = resolveModels(resolveWith, defaultModelId)
    const model = models[0]
    const { modelId: rawModelId, providerId } = parseUniqueModelId(model.id)
    const modelSnap = { id: model.apiModelId ?? rawModelId, name: model.name, provider: providerId }
    // The assistant owns the model — snapshot it (model nested) onto the assistant reply.
    const assistant = assistantId ? assistantDataService.getById(assistantId) : undefined
    const messageSnapshot = assistant
      ? {
          id: assistant.id,
          name: assistant.name,
          emoji: assistant.emoji,
          ...(assistant.avatarFileId ? { avatarFileId: assistant.avatarFileId } : {}),
          model: modelSnap
        }
      : undefined

    // Append user first so `history` (listMessages) includes it. User rows carry only `modelId`.
    temporaryChatService.appendMessage(req.topicId, {
      role: 'user',
      data: { parts: req.userMessageParts },
      status: 'success',
      modelId: model.id
    })

    // Same scope rule as the persistent provider, and likewise independent of
    // the `enabled` kill-switch, which owns the overflow policy instead.
    const contextSettings = resolveContextSettings({
      globals: resolveGlobalContextSettings(),
      assistant: assistant?.settings?.contextSettings
    })
    const history: CherryUIMessage[] = temporaryChatService
      .listMessages(req.topicId, contextSettings.maxMessages)
      .map((m) => ({
        id: m.id,
        role: toContentRole(m.role),
        parts: m.data.parts ?? []
      }))

    const messageId = uuidv7()
    const listeners: StreamListener[] = [
      subscriber,
      new PersistenceListener({
        topicId: req.topicId,
        modelId: model.id,
        backend: new TemporaryChatBackend({ topicId: req.topicId, messageId, modelId: model.id, messageSnapshot }),
        onPersistFailed: (error) =>
          void subscriber.onError({ error, status: 'error', modelId: model.id, isTopicDone: true })
      })
    ]

    const streamRequest: AiStreamRequest = {
      conversation: { id: req.topicId, topicId: req.topicId },
      trigger: 'submit-message',
      assistantId,
      uniqueModelId: model.id,
      messageId,
      messages: history,
      knowledgeBaseIds: getKnowledgeBaseIdsFromParts(req.userMessageParts),
      reasoningEffort: req.trigger === 'submit-message' ? req.reasoningEffort : undefined,
      serviceTier: req.trigger === 'submit-message' ? req.serviceTier : undefined,
      ...(req.trigger === 'submit-message' && req.fastMode ? { fastMode: true } : {}),
      ...(req.trigger === 'submit-message' && req.oneShot ? { oneShot: true } : {})
    }

    temporaryChatService.retainAvatar(req.topicId, messageSnapshot?.avatarFileId)
    return {
      topicId: req.topicId,
      models: [{ modelId: model.id, request: streamRequest }],
      listeners
    }
  }

  /**
   * Resume a reply paused on tool approval. Mirrors the persistent
   * provider's continue path against the in-memory store: decisions are
   * applied to the anchor's parts, the anchor (with its answered parts)
   * trails the served history so the SDK accumulator seeds from it, and
   * the terminal write replaces the paused row under the same id. A live
   * stream here would make `send()` inject and silently discard the
   * prepared continuation, so it is refused like a busy submit.
   */
  private prepareContinueDispatch(
    subscriber: StreamListener,
    req: MainContinueConversationRequest,
    ctx: DispatchContext
  ): PreparedDispatch {
    if (ctx.hasLiveStream) {
      throw new Error('Cannot continue a temporary chat while a turn is in flight')
    }
    const topic = temporaryChatService.getTopic(req.topicId)
    if (!topic) throw new Error(`Temporary topic not found: ${req.topicId}`)
    const anchor = temporaryChatService.getMessage(req.topicId, req.parentAnchorId)
    if (!anchor || anchor.role !== 'assistant') {
      throw new Error(`'continue-conversation' anchor must be an assistant message in the temporary topic`)
    }
    const applied = temporaryChatService.applyToolApprovalDecisions(req.topicId, anchor.id, req.approvalDecisions)
    if (!applied) {
      throw new Error(`'continue-conversation' anchor could not apply approval decisions`)
    }

    const { assistantId, defaultModelId } = resolveAssistantModelId(topic.assistantId)
    const continueModelId = (anchor.modelId ?? defaultModelId) as UniqueModelId
    const [model] = resolveModels([continueModelId], defaultModelId)
    const assistant = assistantId ? assistantDataService.getById(assistantId) : undefined
    const messageSnapshot = anchor.messageSnapshot ?? undefined

    const contextSettings = resolveContextSettings({
      globals: resolveGlobalContextSettings(),
      assistant: assistant?.settings?.contextSettings
    })
    const history: CherryUIMessage[] = temporaryChatService
      .listMessages(req.topicId, contextSettings.maxMessages)
      .map((m) => ({
        id: m.id,
        role: toContentRole(m.role),
        parts: m.id === anchor.id ? applied.parts : (m.data.parts ?? [])
      }))
    const anchorIndex = history.findIndex((m) => m.id === anchor.id)
    const precedingUser = [...history.slice(0, anchorIndex < 0 ? undefined : anchorIndex)]
      .reverse()
      .find((m) => m.role === 'user')

    const listeners: StreamListener[] = [
      subscriber,
      new PersistenceListener({
        topicId: req.topicId,
        modelId: model.id,
        backend: new TemporaryChatBackend({
          topicId: req.topicId,
          messageId: anchor.id,
          modelId: model.id,
          messageSnapshot
        }),
        onPersistFailed: (error) =>
          void subscriber.onError({ error, status: 'error', modelId: model.id, isTopicDone: true })
      })
    ]

    const streamRequest: AiStreamRequest = {
      conversation: { id: req.topicId, topicId: req.topicId },
      // Mirrors the persistent provider's builder, which normalizes every
      // internal request to `submit-message`; continuation is still detected
      // downstream from the trailing approval-responded anchor.
      trigger: 'submit-message',
      assistantId,
      uniqueModelId: model.id,
      messageId: anchor.id,
      messages: history,
      knowledgeBaseIds: getKnowledgeBaseIdsFromParts(precedingUser?.parts ?? [])
    }

    temporaryChatService.retainAvatar(req.topicId, messageSnapshot?.avatarFileId)
    return {
      topicId: req.topicId,
      models: [
        {
          modelId: model.id,
          request: streamRequest,
          runtimeTimingSeed: anchor.stats?.runtimeTiming
        }
      ],
      listeners
    }
  }
}

export const temporaryChatContextProvider = new TemporaryChatContextProvider()
