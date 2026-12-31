import type { SharedV3ProviderMetadata } from '@ai-sdk/provider'
import { isToolUIPart, type UIMessage } from 'ai'

import { ENDPOINT_TYPE, type EndpointType, type RuntimeModel, UniqueModelIdSchema } from '../types/model'
import { isDeepSeekModel, isGemini3Model, isGemini4Model } from '../types/modelPredicates'
import { SystemProviderIds } from '../types/systemProviderId'
import { hasAnthropicThinkingCredential } from './anthropicThinking'
import { resolveAihubmixChatRoute, resolveAihubmixEndpointType, resolveDmxapiChatRoute } from './gatewayChatRouting'
import { geminiSignatures, hasGeminiSignature, hasGeminiThought, omitGeminiSignature } from './geminiTextSignature'
import type { AssistantPart, ReplayContract } from './replayTypes'
import { sha256Hex } from './sha256'

export function usesAnthropicMessagesSdk(
  providerId: string,
  route?: { endpointType: EndpointType | undefined; sdkConfig: { modelId: string } }
): boolean {
  if (providerId === SystemProviderIds.aihubmix && route) {
    return resolveAihubmixEndpointType(route.sdkConfig.modelId) === ENDPOINT_TYPE.ANTHROPIC_MESSAGES
  }
  return (
    ['anthropic', 'azure-anthropic', 'google-vertex-anthropic'].includes(providerId) ||
    (providerId === SystemProviderIds.cherryin && route?.endpointType === ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
  )
}

export function legacyGeminiHistory(messages: UIMessage[], targetModelId: string): (part: AssistantPart) => boolean {
  const foreign = new Map<string, boolean>()
  for (const message of messages) {
    if (message.role !== 'assistant') continue
    const metadata = message.metadata
    const source = UniqueModelIdSchema.safeParse(
      metadata && typeof metadata === 'object' && 'modelId' in metadata ? metadata.modelId : undefined
    )
    const isForeign = source.success && source.data !== targetModelId
    for (const part of message.parts) {
      if (isToolUIPart(part)) {
        const key = `tool:${part.toolCallId}`
        foreign.set(key, isForeign && !foreign.has(key))
      } else if (part.type === 'text' || part.type === 'file') {
        for (const [, signature] of geminiSignatures(part.providerMetadata)) {
          const key = `${part.type}:${signature}`
          foreign.set(key, isForeign && foreign.get(key) !== false)
        }
      }
    }
  }
  return (part) => {
    if (part.type === 'text' || part.type === 'file') {
      return geminiSignatures(part.providerOptions).some(([, signature]) => foreign.get(`${part.type}:${signature}`))
    }
    return part.type === 'tool-call' && foreign.get(`tool:${part.toolCallId}`) === true
  }
}

export function getReplayEndpoint(
  endpoint: EndpointType | undefined,
  config: { readonly providerId: string; readonly modelId: string }
): EndpointType | undefined {
  if (config.providerId === 'aihubmix') return resolveAihubmixChatRoute(config.modelId).endpointType
  if (config.providerId === 'dmxapi') return resolveDmxapiChatRoute(config.modelId).endpointType
  if (config.providerId === 'google-vertex-maas') return ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
  return endpoint
}

export function needsPlainToolReasoning(
  endpoint: EndpointType | undefined,
  model: Pick<RuntimeModel, 'id' | 'apiModelId' | 'providerId' | 'name'>,
  provider?: { id?: string; presetProviderId?: string | null }
): boolean {
  return (
    (endpoint === ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS || endpoint === ENDPOINT_TYPE.OPENAI_RESPONSES) &&
    isDeepSeekModel(model, provider)
  )
}

function tryParseUrl(rawUrl: string): URL | null {
  try {
    return new URL(rawUrl)
  } catch {
    return null
  }
}

export function getReplayRouteId(
  connectionId: string,
  endpoint: EndpointType | undefined,
  config: {
    readonly providerId: string
    readonly modelId: string
    readonly providerSettings: object
  }
): string {
  const endpointType = getReplayEndpoint(endpoint, config)
  const settings = config.providerSettings as Record<string, unknown>
  const geminiUrl =
    endpointType === ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT && 'geminiBaseURL' in settings
      ? settings.geminiBaseURL
      : undefined
  const anthropicUrl =
    endpointType === ENDPOINT_TYPE.ANTHROPIC_MESSAGES && 'anthropicBaseURL' in settings
      ? settings.anthropicBaseURL
      : undefined
  const endpointUrl =
    endpointType &&
    'endpointBaseURLs' in settings &&
    typeof settings.endpointBaseURLs === 'object' &&
    settings.endpointBaseURLs !== null
      ? (settings.endpointBaseURLs as Record<string, unknown>)[endpointType]
      : undefined
  const configuredUrl =
    geminiUrl ||
    anthropicUrl ||
    endpointUrl ||
    ('baseURL' in settings ? settings.baseURL : undefined) ||
    ('url' in settings ? settings.url : undefined)
  const url = typeof configuredUrl === 'string' ? tryParseUrl(configuredUrl) : null
  const route = [
    connectionId,
    endpointType,
    config.providerId,
    config.modelId,
    url?.origin,
    url?.pathname.replace(/\/+$/, ''),
    url?.searchParams.get('api-version') ?? ('apiVersion' in settings ? settings.apiVersion : undefined),
    'project' in settings ? settings.project : undefined,
    'location' in settings ? settings.location : undefined
  ]
  return sha256Hex(JSON.stringify(route))
}

export interface ReplayContractScope {
  model: Pick<RuntimeModel, 'id' | 'apiModelId' | 'providerId' | 'name'>
  provider?: { id?: string; presetProviderId?: string | null }
  endpointType: EndpointType | undefined
  sdkConfig: {
    readonly providerId: string
    readonly providerOptionsKey: string
    readonly modelId: string
  }
  request: {
    contextOwner?: string
    replayProviderState?: boolean
    messages?: UIMessage[]
  }
}

export function isGeminiCompatibleChat(
  { model }: Pick<ReplayContractScope, 'model'>,
  endpoint: EndpointType | (string & {}) | undefined
): boolean {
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
