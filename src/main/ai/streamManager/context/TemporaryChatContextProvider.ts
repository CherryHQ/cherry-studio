/**
 * In-memory temporary topics — append-only, no tree, no siblings.
 * Routing is state-based (`hasTopic`): after `persist()`, the topic
 * moves out of the in-memory map and the persistent provider takes over.
 */

import { v7 as uuidv7 } from 'uuid'

import { application } from '@application'
import { agentService } from '@data/services/AgentService'
import { assistantDataService } from '@data/services/AssistantService'
import { loggerService } from '@logger'
import { resolveGlobalContextSettings } from '@main/ai/contextBuild/resolveRequestContextSettings'
import { resolveAgentInferenceOverrides } from '@main/ai/runtime/agentConfigurationRuntime'
import { getEffectiveAgentLanguage, getEffectiveAssistantLanguage } from '@main/ai/utils/agentLanguage'
import { temporaryChatService } from '@main/data/services/TemporaryChatService'
import { isAgentSessionTopic } from '@shared/ai/agentSessionTopic'
import type { AgentEntity } from '@shared/data/api/schemas/agents'
import type { Assistant } from '@shared/data/types/assistant'
import { toContentRole } from '@shared/data/types/message'
import { parseUniqueModelId, type UniqueModelId } from '@shared/data/types/model'
import { getKnowledgeBaseIdsFromParts } from '@shared/data/types/uiParts'
import { resolveEffectiveContextSettings } from '@shared/utils/contextSettings'

import type { AiStreamRequest } from '../../types'
import { PersistenceListener } from '../listeners/PersistenceListener'
import { TemporaryChatBackend } from '../persistence/backends/TemporaryChatBackend'
import type { CherryUIMessage, StreamListener } from '../types'
import type { ChatContextProvider, DispatchContext, PreparedDispatch } from './ChatContextProvider'
import type { MainDispatchRequest } from './dispatch'
import { resolveAssistantModelId, resolveModels } from './modelResolution'

function canUseEphemeralPiDurableForAgent(
  agent: AgentEntity,
  opts: { knowledgeBaseIds?: readonly string[]; oneShot: boolean; genUiEnabled: boolean }
): boolean {
  if (opts.knowledgeBaseIds?.length) return false
  if ((agent.knowledgeBaseIds?.length ?? 0) > 0) return false
  if ((agent.mcps?.length ?? 0) > 0 || agent.configuration?.mcp_mode === 'auto') return false
  return opts.oneShot || !opts.genUiEnabled
}

function resolveTemporaryAgentModelId(agent: AgentEntity): UniqueModelId {
  if (agent.model) return agent.model
  const defaultModelId = application.get('PreferenceService').get('chat.default_model_id') as UniqueModelId | null
  if (!defaultModelId) throw new Error(`No model configured for agent ${agent.id}`)
  return defaultModelId
}

function canUseEphemeralPiDurable(
  assistant: Pick<Assistant, 'mcpServerIds' | 'knowledgeBaseIds' | 'settings'> | undefined,
  opts: { knowledgeBaseIds?: readonly string[]; oneShot: boolean; genUiEnabled: boolean }
): boolean {
  if (opts.knowledgeBaseIds?.length) return false
  if (!assistant) return opts.oneShot || !opts.genUiEnabled
  if (!assistant.settings) return false
  if (assistant.knowledgeBaseIds.length > 0) return false
  if (assistant.mcpServerIds.length > 0 || assistant.settings.mcpMode === 'auto') return false
  if (
    assistant.settings.enableWebSearch ||
    assistant.settings.enableGenerateImage ||
    assistant.settings.enableBrowser
  ) {
    return false
  }
  return opts.oneShot || !opts.genUiEnabled
}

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
      throw new Error('continue-conversation is not supported for temporary chats (immutable append-only)')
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

    const agent = topic.assistantId ? agentService.getAgent(topic.assistantId) : null
    const selectedModelId = req.mentionedModelIds?.[0]
    const { assistantId, defaultModelId } = agent
      ? {
          assistantId: agent.id,
          defaultModelId: selectedModelId ?? resolveTemporaryAgentModelId(agent)
        }
      : !topic.assistantId && selectedModelId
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
    // The author entity (agent or legacy assistant) owns the model — snapshot it onto the reply.
    const assistant = !agent && assistantId ? assistantDataService.getById(assistantId) : undefined
    const messageSnapshot = agent
      ? {
          id: agent.id,
          name: agent.name,
          ...(agent.configuration?.avatar ? { emoji: agent.configuration.avatar } : {}),
          ...(agent.avatarFileId ? { avatarFileId: agent.avatarFileId } : {}),
          model: modelSnap
        }
      : assistant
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
    const contextSettings = resolveEffectiveContextSettings(
      resolveGlobalContextSettings(),
      agent ? agent.configuration?.context_settings : assistant?.settings?.contextSettings
    )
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

    const partKnowledgeBaseIds = getKnowledgeBaseIdsFromParts(req.userMessageParts)
    const oneShot = req.trigger === 'submit-message' && req.oneShot === true
    const genUiEnabled = application.get('PreferenceService').get('chat.gen_ui.enabled')

    let streamRequest: AiStreamRequest
    if (agent) {
      const agentOverrides = resolveAgentInferenceOverrides(agent.configuration)
      const agentCallOverrides = {
        ...(agentOverrides.temperature !== undefined && { temperature: agentOverrides.temperature }),
        ...(agentOverrides.topP !== undefined && { topP: agentOverrides.topP }),
        ...(agentOverrides.maxOutputTokens !== undefined && { maxOutputTokens: agentOverrides.maxOutputTokens })
      }
      const useEphemeralPiDurable = canUseEphemeralPiDurableForAgent(agent, {
        knowledgeBaseIds: partKnowledgeBaseIds,
        oneShot,
        genUiEnabled
      })
      const effectiveLanguage = getEffectiveAgentLanguage(agent)
      const effectiveKnowledgeBaseIds = partKnowledgeBaseIds?.length
        ? partKnowledgeBaseIds
        : (agent.knowledgeBaseIds ?? [])

      streamRequest = {
        conversation: { id: req.topicId, topicId: req.topicId },
        trigger: 'submit-message',
        assistantId,
        uniqueModelId: model.id,
        messageId,
        messages: history,
        knowledgeBaseIds: useEphemeralPiDurable ? partKnowledgeBaseIds : effectiveKnowledgeBaseIds,
        reasoningEffort:
          (req.trigger === 'submit-message' ? req.reasoningEffort : undefined) ?? agent.configuration?.reasoning_effort,
        serviceTier:
          (req.trigger === 'submit-message' ? req.serviceTier : undefined) ?? agent.configuration?.service_tier,
        ...(req.trigger === 'submit-message' && req.fastMode ? { fastMode: true } : {}),
        ...(oneShot ? { oneShot: true } : {}),
        ...(useEphemeralPiDurable
          ? {
              runtime: {
                kind: 'ephemeral-pi-durable',
                ...(agent.instructions ? { instructions: agent.instructions } : {}),
                ...agentOverrides,
                ...(effectiveLanguage !== null ? { effectiveLanguage } : {})
              }
            }
          : {
              ...(agent.mcps?.length ? { mcpToolIds: agent.mcps } : {}),
              ...(Object.keys(agentCallOverrides).length ? { callOverrides: agentCallOverrides } : {})
            })
      }
    } else {
      const settings = assistant?.settings
      const assistantOverrides = settings
        ? {
            ...(settings.enableTemperature && Number.isFinite(settings.temperature)
              ? { temperature: settings.temperature }
              : {}),
            ...(settings.enableTopP && Number.isFinite(settings.topP) ? { topP: settings.topP } : {}),
            ...(settings.enableMaxTokens && Number.isInteger(settings.maxTokens) && settings.maxTokens >= 1
              ? { maxOutputTokens: settings.maxTokens }
              : {}),
            ...(settings.reasoning_summary !== undefined && { reasoningSummary: settings.reasoning_summary })
          }
        : undefined
      const useEphemeralPiDurable = canUseEphemeralPiDurable(assistant, {
        knowledgeBaseIds: partKnowledgeBaseIds,
        oneShot,
        genUiEnabled
      })
      const effectiveLanguage = assistant?.settings
        ? getEffectiveAssistantLanguage({ settings: assistant.settings })
        : null

      streamRequest = {
        conversation: { id: req.topicId, topicId: req.topicId },
        trigger: 'submit-message',
        assistantId,
        uniqueModelId: model.id,
        messageId,
        messages: history,
        knowledgeBaseIds: partKnowledgeBaseIds,
        reasoningEffort:
          (req.trigger === 'submit-message' ? req.reasoningEffort : undefined) ?? assistant?.settings?.reasoning_effort,
        serviceTier:
          (req.trigger === 'submit-message' ? req.serviceTier : undefined) ?? assistant?.settings?.service_tier,
        ...(req.trigger === 'submit-message' && req.fastMode ? { fastMode: true } : {}),
        ...(oneShot ? { oneShot: true } : {}),
        ...(useEphemeralPiDurable
          ? {
              runtime: {
                kind: 'ephemeral-pi-durable',
                ...(assistant?.prompt ? { instructions: assistant.prompt } : {}),
                ...assistantOverrides,
                ...(effectiveLanguage !== null ? { effectiveLanguage } : {})
              }
            }
          : {})
      }
    }

    temporaryChatService.retainAvatar(req.topicId, messageSnapshot?.avatarFileId)
    return {
      topicId: req.topicId,
      models: [{ modelId: model.id, request: streamRequest }],
      listeners
    }
  }
}

export const temporaryChatContextProvider = new TemporaryChatContextProvider()
