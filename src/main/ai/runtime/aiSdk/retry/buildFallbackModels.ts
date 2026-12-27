/**
 * Builds the user-configured fallback models for chat retry.
 *
 * Each fallback is shaped through the SAME `buildAgentParams` pipeline as the
 * primary, so it carries its own feature middleware (applied by
 * `resolveLanguageModel(plugins)`) and its own call-option overrides (sampling /
 * providerOptions / headers) — not the primary's. Fallbacks that are the active
 * model, were deleted, or can't support the request shape (native media/tools)
 * are skipped with diagnostics. Unexpected resolution errors still fail the
 * request. Returns `[]` when retry is disabled or unconfigured.
 *
 * Note: the primary's tools + system are kept (the agent loop is built around
 * them and ai-retry can't re-shape them mid-call); the capability gate ensures a
 * skipped fallback never receives a native request shape it can't handle.
 * Exception: GPT-6.2+ Responses fallbacks carry the prompt in `input`, so their
 * leading system turn is rewritten to the fallback's own assembled prompt.
 */
import type { LanguageModelV3, LanguageModelV3Prompt } from '@ai-sdk/provider'
import { wrapLanguageModel } from 'ai'

import { type AiPlugin, resolveLanguageModel } from '@cherrystudio/ai-core'
import { loggerService } from '@logger'
import type { ServingCredentialReceipt } from '@main/ai/provider/credential'
import { needsPlainToolReasoning } from '@main/ai/replay/routePolicy'
import { modelRouterRegistry } from '@main/ai/routing'
import { modelService } from '@main/data/services/ModelService'
import { providerService } from '@main/data/services/ProviderService'
import { isAbortError } from '@main/utils/error'
import { openAIResponsesAudioRejection, unsupportedOpenAIChatAudio } from '@shared/ai/nativeAudio'
import { ErrorCode, isDataApiError } from '@shared/data/api/errors'
import type { Assistant } from '@shared/data/types/assistant'
import {
  ENDPOINT_TYPE,
  isUniqueModelId,
  type Model,
  parseUniqueModelId,
  type UniqueModelId
} from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import { isAudioModel, isFunctionCallingModel, isVideoModel, isVisionModel } from '@shared/utils/model'

import type { AiChatRequest, AppProviderSettingsMap } from '../../../types'
import type { PromptProgressSink } from '../../../utils/promptProgressFetch'
import type { AgentOptions } from '../loop/types'
import { buildAgentParams } from '../params/buildAgentParams'
import type { RequestFeature } from '../params/feature'
import { type RequiredNativeFileSupport, supportsOpenAIResponsesMedia } from '../params/nativeFileSupport'
import { canRepairAutoToolChoice } from './chatAutoToolChoiceRetry'
import type { FallbackCallOptions, FallbackResolver, RetryFallback } from './createRetryableWrap'
import type { RetryPolicy } from './retryPolicy'

const logger = loggerService.withContext('ModelRetry')

export interface BuildFallbackModelsArgs {
  // Base request shape accepted by `buildAgentParams`; kept `messages`-agnostic so
  // both streamText (UIMessage[]) and generateText (ModelMessage[]) requests fit.
  request: AiChatRequest & { messageId?: string }
  assistant: Assistant | undefined
  signal: AbortSignal | undefined
  /** Primary model's stored UniqueModelId — fallbacks equal to it are dropped. */
  primaryUniqueModelId: UniqueModelId
  /** Whether the active request resolved tools (gates non-function-calling fallbacks). */
  primaryHasTools: boolean
  /** Native attachment shapes preserved for the primary and replayed to fallbacks. */
  requiredNativeFileSupport: RequiredNativeFileSupport
  promptProgressSink?: PromptProgressSink
  extraFeatures: readonly RequestFeature[]
  retryPolicy: RetryPolicy
  createUsagePlugin: (input: {
    provider: Provider
    model: Model
    sdkModelId: string
    credentialReceipt: ServingCredentialReceipt
  }) => AiPlugin
}

const FALLBACK_CALL_OPTION_KEYS = [
  'temperature',
  'topP',
  'topK',
  'maxOutputTokens',
  'stopSequences',
  'seed',
  'frequencyPenalty',
  'presencePenalty',
  'providerOptions',
  'headers'
] as const satisfies readonly (keyof AgentOptions & keyof FallbackCallOptions)[]

/** Lifts the per-fallback call-option overrides from a fallback's resolved `AgentOptions`. */
function pickFallbackCallOptions(options: AgentOptions, stripStopSequences = false): FallbackCallOptions {
  return {
    ...Object.fromEntries(
      FALLBACK_CALL_OPTION_KEYS.map((key) => [
        key,
        stripStopSequences && key === 'stopSequences' ? undefined : options[key]
      ])
    ),
    providerOptions: options.providerOptions ?? {}
  }
}

/** Replaces the primary's leading system turn with the fallback's assembled prompt when the fallback sends it in `input`. */
function withFallbackSystemPrompt(model: LanguageModelV3, system: string, providerOptionsKey: string): LanguageModelV3 {
  return wrapLanguageModel({
    model,
    middleware: {
      specificationVersion: 'v3',
      transformParams: async ({ params }) => {
        if (params.providerOptions?.[providerOptionsKey]?.instructions != null) return params
        const [first, ...rest] = params.prompt
        const prompt: LanguageModelV3Prompt =
          first?.role === 'system'
            ? [{ role: 'system', content: system }, ...rest]
            : [{ role: 'system', content: system }, ...params.prompt]
        return { ...params, prompt }
      }
    }
  })
}

export function buildFallbackModels(args: BuildFallbackModelsArgs): FallbackResolver[] {
  if (!args.retryPolicy.enabled) return []

  const seen = new Set<UniqueModelId>()
  const resolvers: FallbackResolver[] = []
  for (const configuredId of args.retryPolicy.fallbackModelIds) {
    if (!isUniqueModelId(configuredId)) {
      logger.warn('skipping invalid fallback model id', { configuredId })
      continue
    }
    if (configuredId === args.primaryUniqueModelId) {
      logger.info('skipping fallback equal to the active model', { uniqueModelId: configuredId })
      continue
    }
    // A routed model has no model of its own to call; only its router turns it into real models.
    if (modelRouterRegistry.get(configuredId)) {
      logger.info('skipping a routed model as a fallback', { uniqueModelId: configuredId })
      continue
    }
    if (seen.has(configuredId)) {
      logger.info('skipping duplicate fallback model', { uniqueModelId: configuredId })
      continue
    }
    seen.add(configuredId)
    resolvers.push(() => resolveFallback(configuredId, args))
  }
  return resolvers
}

function resolveConfiguredFallback(uniqueModelId: UniqueModelId) {
  const { providerId, modelId } = parseUniqueModelId(uniqueModelId)
  try {
    const provider = providerService.getByProviderId(providerId)
    const model = modelService.getByKey(providerId, modelId)
    return { provider, model }
  } catch (error) {
    if (isAbortError(error)) throw error
    if (isDataApiError(error) && error.code === ErrorCode.NOT_FOUND) {
      logger.error('skipping fallback whose provider or model no longer exists', error, { uniqueModelId })
      return null
    }
    throw error
  }
}

async function resolveFallback(
  uniqueModelId: UniqueModelId,
  args: BuildFallbackModelsArgs
): Promise<RetryFallback | null> {
  const configured = resolveConfiguredFallback(uniqueModelId)
  if (!configured) return null
  const { provider, model } = configured
  if (model.supportsChat === false) return null

  // The API gateway refuses a disabled provider's models, so routing here only
  // buys an opaque 404 instead of advancing to the next fallback (issue #20547).
  if (!provider.isEnabled) {
    logger.info('skipping fallback whose provider is disabled', { uniqueModelId })
    return null
  }

  const required = args.requiredNativeFileSupport
  if (required.image && !isVisionModel(model)) {
    logger.info('skipping fallback without vision for an image request', { uniqueModelId })
    return null
  }
  if (required.video && !isVideoModel(model)) {
    logger.info('skipping fallback without video input for a video request', { uniqueModelId })
    return null
  }
  if (required.audio && !isAudioModel(model)) {
    logger.info('skipping fallback without audio input for an audio request', { uniqueModelId })
    return null
  }
  if (args.primaryHasTools && !isFunctionCallingModel(model)) {
    logger.info('skipping non-function-calling fallback for a tool request', { uniqueModelId })
    return null
  }

  const repairUsagePlugins: { current?: AiPlugin[] } = {}
  const { sdkConfig, replayRouteId, endpointType, credentialReceipt, plugins, system, options, nativeFileSupport } =
    await buildAgentParams({
      request: args.request,
      signal: args.signal,
      provider,
      model,
      assistant: args.assistant,
      extraFeatures: args.extraFeatures,
      promptProgressSink: args.promptProgressSink,
      getRepairUsagePlugins: () => repairUsagePlugins.current ?? []
    })
  const unsupportedNativeType = (['image', 'pdf', 'audio', 'video'] as const).find(
    (type) => required[type] && !nativeFileSupport[type]
  )
  if (unsupportedNativeType) {
    logger.info('skipping fallback without required native file support', {
      uniqueModelId,
      fileType: unsupportedNativeType
    })
    return null
  }
  if (required.image && required.imageMimeTypes && nativeFileSupport.imageMimeTypes) {
    const unsupportedMime = [...required.imageMimeTypes].find(
      (mimeType) => !nativeFileSupport.imageMimeTypes!.has(mimeType)
    )
    if (unsupportedMime) {
      logger.info('skipping fallback without required native image MIME support', {
        uniqueModelId,
        mediaType: unsupportedMime
      })
      return null
    }
  }

  // A fallback reuses the primary's native parts without running attachment routing again.
  if (
    required.audioInputs?.some(({ mediaType, encodedBytes, role }) => {
      // Only verified converters may replay assistant audio without dropping it.
      if (role === 'assistant' && !nativeFileSupport.assistantAudio) return true
      if (nativeFileSupport.audioInputPolicy === 'openai-chat') return unsupportedOpenAIChatAudio(mediaType)
      if (nativeFileSupport.audioInputPolicy === 'openai-responses')
        return openAIResponsesAudioRejection(mediaType, encodedBytes)
      return false
    })
  ) {
    logger.info('skipping fallback with unsupported audio', { uniqueModelId })
    return null
  }

  // Retry keeps primary tools, so it cannot install Astra's required hosted video tool.
  if (
    required.video &&
    supportsOpenAIResponsesMedia(provider, model, {
      aiSdkProviderId: sdkConfig.providerId,
      runtimeProviderId: sdkConfig.providerId,
      endpointType
    })
  ) {
    logger.info('skipping Astra video fallback requiring different tools', { uniqueModelId })
    return null
  }

  const usagePlugin = args.createUsagePlugin({ provider, model, sdkModelId: sdkConfig.modelId, credentialReceipt })
  repairUsagePlugins.current = [usagePlugin]
  const resolved = await resolveLanguageModel<AppProviderSettingsMap>(
    sdkConfig.providerId,
    sdkConfig.providerSettings,
    sdkConfig.modelId,
    [...plugins, usagePlugin]
  )
  const responsesNamespace = options.providerOptions?.[sdkConfig.providerOptionsKey]
  const fallbackModel =
    args.request.contextOwner !== 'caller' &&
    endpointType === ENDPOINT_TYPE.OPENAI_RESPONSES &&
    system &&
    responsesNamespace?.systemMessageMode === 'developer' &&
    responsesNamespace.instructions == null
      ? withFallbackSystemPrompt(resolved, system, sdkConfig.providerOptionsKey)
      : resolved
  return {
    model: fallbackModel,
    providerId: provider.id,
    modelId: model.apiModelId ?? model.id,
    uniqueModelId,
    replayRouteId,
    requiresPlainReasoning: needsPlainToolReasoning(endpointType, model, provider),
    repairUnsupportedAutoToolChoice: canRepairAutoToolChoice(endpointType, model),
    options: pickFallbackCallOptions(
      options,
      args.request.allowCallerFallbacks === true && endpointType === ENDPOINT_TYPE.OPENAI_RESPONSES
    ),
    repairToolCall: options.repairToolCall
  }
}
