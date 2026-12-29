import type { SharedV3ProviderMetadata } from '@ai-sdk/provider'
import type { UIMessage } from 'ai'

import { hasAnthropicThinkingCredential, usesAnthropicMessagesSdk } from '@main/ai/messages/anthropicThinking'
import {
  hasGeminiSignature,
  hasGeminiThought,
  legacyGeminiHistory,
  omitGeminiSignature
} from '@main/ai/messages/geminiTextSignature'
import { ENDPOINT_TYPE, type EndpointType, type Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import { isGemini3Model, isGemini4Model } from '@shared/utils/model'
import { SystemProviderIds } from '@shared/utils/systemProviderId'

import type { SdkConfig } from '../provider/sdkConfig'
import { getReplayEndpoint, needsPlainToolReasoning } from './routePolicy'
import type { AssistantPart, ReplayContract } from './types'

export interface ReplayContractScope {
  model: Model
  provider?: Pick<Provider, 'id' | 'presetProviderId'>
  endpointType: EndpointType | undefined
  sdkConfig: Pick<SdkConfig, 'providerId' | 'providerOptionsKey' | 'modelId'>
  request: {
    contextOwner?: string
    replayProviderState?: boolean
    messages?: UIMessage[]
  }
}

export function isGeminiCompatibleChat(
  { model }: Pick<ReplayContractScope, 'model'>,
  endpoint: EndpointType | undefined
) {
  return (
    (endpoint === ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS || endpoint === undefined) &&
    (isGemini3Model(model) || isGemini4Model(model))
  )
}

function hasOpenRouterReasoningDetails(metadata: SharedV3ProviderMetadata | undefined): boolean {
  const details = metadata?.openrouter?.reasoning_details
  return Array.isArray(details) && details.length > 0
}

function omitBridgeState(part: Exclude<AssistantPart, { type: 'reasoning' }>, stripGemini: boolean): AssistantPart {
  const cacheControl = part.providerOptions?.anthropic?.cacheControl
  const retained = {
    ...part,
    providerOptions: cacheControl ? { anthropic: { cacheControl } } : undefined
  }
  return stripGemini ? omitGeminiSignature(retained) : retained
}

/** Resolve the single provider-state replay contract for an AI SDK request scope. */
export function resolveReplayContract(scope: ReplayContractScope): ReplayContract | undefined {
  const bridge = scope.request.replayProviderState === true
  if (!bridge && scope.request.contextOwner === 'caller') return undefined

  const { model, request, sdkConfig } = scope
  const endpoint = getReplayEndpoint(scope.endpointType, sdkConfig)
  const isOpenRouter = sdkConfig.providerId === SystemProviderIds.openrouter
  const isAnthropic =
    endpoint === ENDPOINT_TYPE.ANTHROPIC_MESSAGES || usesAnthropicMessagesSdk(sdkConfig.providerId, scope)

  if (!bridge && isAnthropic) {
    return {
      endpoint,
      hasOpaqueState: hasAnthropicThinkingCredential,
      tracksPlainReasoning: false,
      requiresPlainToolReasoning: false,
      filterCurrentTurn: false
    }
  }

  if (!bridge && isOpenRouter) {
    return {
      endpoint,
      hasOpaqueState: hasOpenRouterReasoningDetails,
      omitOpaqueState: (part) => {
        const openrouter = { ...part.providerOptions?.openrouter }
        delete openrouter.reasoning_details
        return { ...part, providerOptions: { ...part.providerOptions, openrouter } }
      },
      tracksPlainReasoning: false,
      requiresPlainToolReasoning: false,
      filterCurrentTurn: false
    }
  }

  const isResponses = endpoint === ENDPOINT_TYPE.OPENAI_RESPONSES
  const isNativeGemini = endpoint === ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT
  const isStandardEndpoint =
    bridge ||
    endpoint === undefined ||
    isResponses ||
    endpoint === ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS ||
    isNativeGemini ||
    endpoint === ENDPOINT_TYPE.OLLAMA_CHAT

  if (!isStandardEndpoint) return undefined

  const isCompatibleGemini = (bridge || !isOpenRouter) && isGeminiCompatibleChat(scope, endpoint)
  const needsLegacyGeminiReplay =
    isCompatibleGemini || (isNativeGemini && (isGemini3Model(model) || isGemini4Model(model)))
  const namespaces = [...new Set(['openai', 'xai', sdkConfig.providerOptionsKey])]

  return {
    endpoint,
    tracksPlainReasoning: !isNativeGemini,
    requiresPlainToolReasoning: needsPlainToolReasoning(endpoint, model, scope.provider),
    ...(isResponses && { responsesOptionsKey: sdkConfig.providerOptionsKey }),
    filterCurrentTurn: bridge,
    ...(needsLegacyGeminiReplay &&
      !bridge && {
        isLegacyForeign: legacyGeminiHistory(request.messages ?? [], model.id)
      }),
    hasOpaqueState: (metadata) =>
      hasGeminiSignature(metadata) ||
      (isNativeGemini && hasGeminiThought(metadata)) ||
      (bridge && (hasAnthropicThinkingCredential(metadata) || hasOpenRouterReasoningDetails(metadata))) ||
      typeof metadata?.openaiCompatible?.reasoningEncryptedContent === 'string' ||
      (isResponses &&
        namespaces.some(
          (key) =>
            typeof metadata?.[key]?.itemId === 'string' ||
            typeof metadata?.[key]?.reasoningEncryptedContent === 'string' ||
            metadata?.[key]?.rawReasoningContent === true
        )),
    omitOpaqueState: (part) => {
      if (bridge) return omitBridgeState(part, isNativeGemini || isCompatibleGemini)
      const retained =
        isNativeGemini || isCompatibleGemini || hasGeminiSignature(part.providerOptions)
          ? omitGeminiSignature(part)
          : part
      if (!isResponses) return retained
      const providerOptions = { ...retained.providerOptions }
      for (const key of namespaces) {
        if (!providerOptions[key]) continue
        const options = { ...providerOptions[key] }
        delete options.itemId
        delete options.reasoningEncryptedContent
        providerOptions[key] = options
      }
      return { ...retained, providerOptions }
    }
  }
}
