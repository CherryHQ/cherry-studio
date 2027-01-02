/**
 * Resolve a Cherry-side compression-model selector (`<providerId>::<modelId>`
 * UniqueModelId) into a `LanguageModelV3` via the SAME path the agent uses:
 * Provider+Model rows (DataApi) → `resolveSdkConfig` → `createExecutor`.
 * Resolve through the plugin chain when this destination requires redaction.
 *
 * Returns `null` (never throws) on any failure — the compress feature treats
 * null as "compression off" so a misconfigured model never breaks the chat.
 */
import type { LanguageModelV3 } from '@ai-sdk/provider'
import { defaultSettingsMiddleware, wrapLanguageModel } from 'ai'

import { createExecutor } from '@cherrystudio/ai-core'
import { loggerService } from '@logger'
import { buildConversationHeaders } from '@main/ai/provider/conversationHeader'
import { resolveEffectiveEndpoint } from '@main/ai/provider/endpoint'
import { resolveSdkConfig } from '@main/ai/provider/sdkConfig'
import { redactionService } from '@main/ai/redaction/RedactionService'
import { modelService } from '@main/data/services/ModelService'
import { providerService } from '@main/data/services/ProviderService'
import { isUniqueModelId, parseUniqueModelId } from '@shared/data/types/model'
import { isGenerateAudioModel, isNonChatModel } from '@shared/utils/model'

import type { AppProviderSettingsMap, ConversationRef } from '../types'
import { resolveContextWindow } from './resolveContextWindow'

const logger = loggerService.withContext('resolveCompressionModel')

/**
 * The compression model plus the window its OWN requests must fit.
 *
 * The two windows are genuinely different: chat-history trigger / keep budgets
 * belong to the request model, but the summarize call is issued against the
 * compressor, so its input+output budget must come from the compressor's
 * window. Chatting on a 128k model while compressing with an 8k one used to
 * hand the summarize call a 128k-derived budget and overflow it — durable then
 * fell back to un-compacted history, and in-loop failed the turn.
 *
 * `contextWindow` is `null` when the compressor row declares none.
 */
export interface CompressionModelDescriptor {
  readonly languageModel: LanguageModelV3
  readonly stream?: boolean
  readonly contextWindow: number | null
  readonly maxOutputTokens?: number
}

export async function resolveCompressionModel(
  modelIdRaw: string,
  conversation: ConversationRef
): Promise<CompressionModelDescriptor | null> {
  if (!modelIdRaw || !isUniqueModelId(modelIdRaw)) {
    logger.warn('compression modelId is not a valid UniqueModelId', { modelIdRaw })
    return null
  }

  const { providerId, modelId } = parseUniqueModelId(modelIdRaw)

  let provider
  let model
  try {
    provider = providerService.getByProviderId(providerId)
    model = modelService.getByKey(providerId, modelId)
  } catch (error) {
    logger.warn('compression provider/model lookup failed', {
      providerId,
      modelId,
      error: (error as Error).message
    })
    return null
  }

  if (isNonChatModel(model)) {
    logger.warn('compression requires a chat model', { providerId, modelId })
    return null
  }

  try {
    const { sdkConfig } = await resolveSdkConfig(provider, model, resolveEffectiveEndpoint(provider, model))
    // The SDK barrel imports this resolver via buildAgentParams. Load it only when redaction is enabled.
    const redaction = redactionService.isEnabled()
      ? (await import('@main/ai/runtime/aiSdk')).maybeCreatePrivacyRedactionPlugin({
          provider,
          model,
          sdkConfig,
          request: { conversation }
        })
      : undefined
    const executor = await createExecutor<AppProviderSettingsMap>(
      sdkConfig.providerId,
      sdkConfig.providerSettings,
      redaction ? [redaction] : undefined
    )
    const languageModel = redaction
      ? await executor.resolveLanguageModel(sdkConfig.modelId)
      : await executor.languageModel(sdkConfig.modelId)
    return {
      languageModel: sdkConfig.conversationHeader
        ? wrapLanguageModel({
            model: languageModel,
            middleware: defaultSettingsMiddleware({
              settings: { headers: buildConversationHeaders(sdkConfig.conversationHeader, conversation.id) }
            })
          })
        : languageModel,
      // Omni chat endpoints can require streaming even for text-only summaries.
      stream: model.supportsStreaming && isGenerateAudioModel(model),
      contextWindow: resolveContextWindow(model.contextWindow),
      maxOutputTokens: model.maxOutputTokens
    }
  } catch (error) {
    logger.warn('compression model resolution failed', {
      providerId,
      modelId,
      error: (error as Error).message
    })
    return null
  }
}
