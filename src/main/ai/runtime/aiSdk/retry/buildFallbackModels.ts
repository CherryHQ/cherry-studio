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
 */
import { type AiPlugin, definePlugin, resolveLanguageModel } from '@cherrystudio/ai-core'
import { loggerService } from '@logger'
import { isFallbackCallWithinWindow } from '@main/ai/messages/attachmentBudget'
import type { ServingCredentialReceipt } from '@main/ai/provider/credential'
import { resolveAiSdkProviderId, resolveEffectiveEndpoint } from '@main/ai/provider/endpoint'
import { needsPlainToolReasoning } from '@main/ai/replay/routePolicy'
import { isFallbackEligibleForRequestShape } from '@main/ai/utils/fallbackEligibility'
import { modelService } from '@main/data/services/ModelService'
import { providerService } from '@main/data/services/ProviderService'
import { isAbortError } from '@main/utils/error'
import type { OllamaNumCtxRequestSnapshot } from '@shared/ai/ollamaNumCtx'
import { ErrorCode, isDataApiError } from '@shared/data/api/errors'
import type { Assistant } from '@shared/data/types/assistant'
import { isUniqueModelId, type Model, parseUniqueModelId, type UniqueModelId } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

import type { RequestContext } from '../../../tools/adapters/aiSdk/context'
import type { AiChatRequest, AppProviderSettingsMap } from '../../../types'
import type { AgentOptions } from '../loop/types'
import { buildAgentParams } from '../params/buildAgentParams'
import { composeHooks } from '../params/composeHooks'
import type { RequestFeature } from '../params/feature'
import { resolveFallbackNativeFileSupport, type NativeFileSupport } from '../params/nativeFileSupport'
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
  requiredNativeFileSupport: NativeFileSupport
  extraFeatures: readonly RequestFeature[]
  retryPolicy: RetryPolicy
  /** Frozen when attachments were budgeted; avoids re-sampling Ollama RAM on activation. */
  fallbackOllamaSnapshots?: ReadonlyMap<UniqueModelId, OllamaNumCtxRequestSnapshot>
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
function pickFallbackCallOptions(options: AgentOptions): FallbackCallOptions | undefined {
  const entries = FALLBACK_CALL_OPTION_KEYS.flatMap((key) =>
    options[key] === undefined ? [] : ([[key, options[key]]] as const)
  )
  return entries.length > 0 ? Object.fromEntries(entries) : undefined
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

  // The API gateway refuses a disabled provider's models, so routing here only
  // buys an opaque 404 instead of advancing to the next fallback (issue #20547).
  if (!provider.isEnabled) {
    logger.info('skipping fallback whose provider is disabled', { uniqueModelId })
    return null
  }

  // The routing `buildAgentParams` derives, so the shape gate resolves native-PDF
  // support the same way here and at attachment-budget time (attachmentBudget).
  const endpoint = resolveEffectiveEndpoint(provider, model)
  const aiSdkProviderId = resolveAiSdkProviderId(provider, endpoint.endpointType)

  if (
    !isFallbackEligibleForRequestShape({
      fallbackModel: model,
      fallbackNativeFileSupport: resolveFallbackNativeFileSupport(provider, model, {
        endpointType: endpoint.endpointType,
        aiSdkProviderId
      }),
      primaryHasTools: args.primaryHasTools,
      requiredNativeFileSupport: args.requiredNativeFileSupport
    })
  ) {
    logger.info('skipping fallback incompatible with request media or tools', { uniqueModelId })
    return null
  }

  const repairUsagePlugins: { current?: AiPlugin[] } = {}
  const { sdkConfig, replayRouteId, endpointType, credentialReceipt, plugins, options, nativeFileSupport, hookParts } =
    await buildAgentParams({
      request: args.request,
      signal: args.signal,
      provider,
      model,
      assistant: args.assistant,
      extraFeatures: args.extraFeatures,
      getRepairUsagePlugins: () => repairUsagePlugins.current ?? [],
      frozenOllamaNumCtx: args.fallbackOllamaSnapshots?.get(uniqueModelId)
    })
  const required = args.requiredNativeFileSupport
  const unsupportedNativeType = (Object.keys(required) as Array<keyof NativeFileSupport>).find(
    (type) => required[type] && !nativeFileSupport[type]
  )
  if (unsupportedNativeType) {
    logger.info('skipping fallback without required native file support', {
      uniqueModelId,
      fileType: unsupportedNativeType
    })
    return null
  }

  const requestContext = options.context as RequestContext | undefined
  const usagePlugin = args.createUsagePlugin({ provider, model, sdkModelId: sdkConfig.modelId, credentialReceipt })
  repairUsagePlugins.current = [usagePlugin]
  // Price only the final transformed prompt. The context middleware may trim a
  // tool result that could not fit before its own rewrite. A post plugin keeps
  // this check inside that rewrite without running middleware twice.
  const capacityGuard = definePlugin({
    name: 'fallback-capacity-guard',
    enforce: 'post',
    configureContext: (context) => {
      context.middlewares = [
        ...(context.middlewares ?? []),
        {
          specificationVersion: 'v3',
          transformParams: async ({ params }) => {
            const fits = await isFallbackCallWithinWindow({
              call: params,
              fallbackProvider: provider,
              fallbackModel: model,
              fallbackEndpointType: endpoint.endpointType,
              fallbackRuntimeProviderId: sdkConfig.providerId,
              fallbackOllamaNumCtx: requestContext?.ollamaNumCtx ?? null
            })
            if (!fits) throw new Error('Fallback prompt exceeds its effective context window after transformation')
            return params
          }
        }
      ]
    }
  })
  const resolved = await resolveLanguageModel<AppProviderSettingsMap>(
    sdkConfig.providerId,
    sdkConfig.providerSettings,
    sdkConfig.modelId,
    [...plugins, usagePlugin, capacityGuard]
  )
  const fallbackHooks = composeHooks(hookParts)
  return {
    model: resolved,
    replayRouteId,
    requiresPlainReasoning: needsPlainToolReasoning(endpointType, model),
    options: pickFallbackCallOptions(options),
    repairToolCall: options.repairToolCall,
    streamErrorSerialization: requestContext?.ollamaNumCtx ? { ollamaNumCtx: requestContext.ollamaNumCtx } : null,
    prepareStep: fallbackHooks.prepareStep
  }
}
