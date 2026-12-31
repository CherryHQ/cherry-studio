import {
  ENDPOINT_TYPE,
  endpointImpliedCapability,
  type EndpointDialect,
  type EndpointType,
  MODALITY,
  type Modality,
  type ProviderReasoningFormat,
  type ServiceTierRequestControl,
  VENDOR_PATTERNS
} from '@cherrystudio/provider-registry'

import { getBaseUrl, routeToEndpoint } from '../runtime/providerHeaders'
import type { TokenDialect } from '../types/aiSdk'
import type { RuntimeModel } from '../types/model'
import { getLowerBaseModelName, getRawModelId, isGenerateImageModel } from '../types/modelPredicates'
import type { RuntimeProvider } from '../types/provider'
import {
  isAzureOpenAIProvider,
  isGeminiProvider,
  isNewApiProvider,
  isOllamaProvider,
  isVertexProvider,
  matchesPreset,
  resolveEndpointDialect
} from '../types/providerPredicates'
import { SystemProviderIds } from '../types/systemProviderId'
import {
  formatApiHost,
  formatOllamaApiHost,
  isBareVertexApiHost,
  isWithTrailingSharp,
  withoutTrailingApiVersion,
  withoutTrailingSlash
} from '../wire/apiUrl'
import { CODEX_TOPIC_HEADER } from '../wire/codex'
import { sha256Hex } from '../wire/sha256'
import { isVertexMaasModelId } from '../wire/vertex'
import { BUILTIN_ADAPTER_IDS, type BuiltinAdapterId } from './adapterCatalog'
import {
  type GatewayModelRoute,
  resolveAihubmixChatRoute,
  resolveAihubmixEndpointType,
  resolveDmxapiChatRoute,
  resolveDmxapiEndpointType,
  resolveGatewayChatRoute
} from './gatewayChatRouting'
import { resolveEndpointTokenDialect, resolveEndpointWireDialect, type WireDialect } from './wireDialect'

export interface ResolvedEndpoint {
  endpointType: EndpointType | undefined
  baseUrl: string
  providerOptionsKey?: string
}

export const ROUTE_IMAGE_EXTENSION_PRESETS = [
  SystemProviderIds.modelscope,
  SystemProviderIds.ppio,
  SystemProviderIds.silicon,
  SystemProviderIds.doubao,
  SystemProviderIds.dmxapi,
  SystemProviderIds.tokenhub,
  SystemProviderIds.qwencloud
] as const

const NO_VERSION_PROVIDERS = ['copilot', 'cherryai', 'perplexity', 'newapi', 'new-api', 'azure-openai']

const COMMAND_CODE_SESSION_HEADER = 'CommandCode-Session-Id'
const COMMAND_CODE_PROVIDER_ORIGIN = 'https://api.commandcode.ai'
const COMMAND_CODE_PROVIDER_PATH_RE = /^\/provider(?:\/|$)/

export function resolveGatewayRoute(
  provider: Pick<RuntimeProvider, 'id' | 'presetProviderId' | 'endpointConfigs'>,
  model: Pick<RuntimeModel, 'id' | 'apiModelId'>
): GatewayModelRoute | undefined {
  return resolveGatewayChatRoute(provider, model)
}

export function resolveWireModelId(
  model: Pick<RuntimeModel, 'id' | 'apiModelId'>,
  endpointType: EndpointType | undefined
): string {
  const rawId = getRawModelId(model)
  return endpointType === ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT ? rawId.replace(/^models\//, '') : rawId
}

/** Operation selecting the transport; chat defaults must not redirect other modalities. */
export type ResolveEndpointIntent = 'chat' | 'image' | 'image-edit' | 'embedding' | 'rerank'

const isImageEndpoint = (endpointType: EndpointType | undefined): boolean =>
  endpointType === ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION || endpointType === ENDPOINT_TYPE.OPENAI_IMAGE_EDIT

const isImageIntent = (intent: ResolveEndpointIntent): boolean => intent === 'image' || intent === 'image-edit'

function resolveNewApiModelEndpoint(
  provider: Pick<RuntimeProvider, 'id' | 'presetProviderId' | 'endpointConfigs'>,
  model: Pick<RuntimeModel, 'id' | 'apiModelId' | 'endpointTypes'>,
  intent: ResolveEndpointIntent
): EndpointType | undefined {
  const endpointTypes = model.endpointTypes
  if (!endpointTypes?.length || !isNewApiProvider(provider)) return endpointTypes?.[0]

  const primaryEndpoint = endpointTypes[0]
  if (isImageIntent(intent)) {
    const imageEndpoint =
      intent === 'image-edit' ? ENDPOINT_TYPE.OPENAI_IMAGE_EDIT : ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION
    return endpointTypes.includes(imageEndpoint) &&
      provider.endpointConfigs?.[imageEndpoint]?.adapterFamily === 'newapi'
      ? imageEndpoint
      : primaryEndpoint
  }

  if (endpointImpliedCapability(primaryEndpoint) !== undefined) {
    return primaryEndpoint
  }

  if (intent !== 'chat') return primaryEndpoint

  const modelId = getLowerBaseModelName(getRawModelId(model))
  const pick = (endpointType: EndpointType, matches: boolean): EndpointType | undefined =>
    matches && endpointTypes.includes(endpointType) && provider.endpointConfigs?.[endpointType]
      ? endpointType
      : undefined

  return (
    pick(ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT, VENDOR_PATTERNS.gemini.test(modelId)) ??
    pick(ENDPOINT_TYPE.ANTHROPIC_MESSAGES, VENDOR_PATTERNS.anthropic.test(modelId)) ??
    endpointTypes[0]
  )
}

function newApiImageHost(
  provider: Pick<RuntimeProvider, 'id' | 'presetProviderId' | 'endpointConfigs'>,
  model: Pick<RuntimeModel, 'endpointTypes'>,
  endpointType: EndpointType | undefined
): string | undefined {
  if (!endpointType || !isImageEndpoint(endpointType) || !isNewApiProvider(provider)) return undefined
  if (provider.endpointConfigs?.[endpointType]?.baseUrl) return undefined
  const primaryEndpoint = model.endpointTypes?.[0]
  return primaryEndpoint ? provider.endpointConfigs?.[primaryEndpoint]?.baseUrl : undefined
}

export function resolveEffectiveEndpointType(
  provider: Pick<RuntimeProvider, 'id' | 'presetProviderId' | 'defaultChatEndpoint' | 'endpointConfigs'>,
  model: Pick<RuntimeModel, 'id' | 'apiModelId' | 'endpointTypes'>,
  preferredEndpointType?: EndpointType,
  intent: ResolveEndpointIntent = 'chat'
): { endpointType: EndpointType | undefined; gatewayRoute: GatewayModelRoute | undefined } {
  const gatewayRoute = resolveGatewayRoute(provider, model)
  const preferred =
    preferredEndpointType &&
    model.endpointTypes?.includes(preferredEndpointType) &&
    provider.endpointConfigs?.[preferredEndpointType]?.baseUrl
      ? preferredEndpointType
      : undefined
  const userPreference =
    intent === 'chat' &&
    isNewApiProvider(provider) &&
    provider.defaultChatEndpoint &&
    model.endpointTypes?.includes(provider.defaultChatEndpoint) &&
    provider.endpointConfigs?.[provider.defaultChatEndpoint]
      ? provider.defaultChatEndpoint
      : undefined
  const nativeGatewayRoute =
    intent === 'chat' && gatewayRoute?.endpointType === model.endpointTypes?.[0] ? gatewayRoute : undefined
  const endpointType =
    preferred ??
    nativeGatewayRoute?.endpointType ??
    userPreference ??
    resolveNewApiModelEndpoint(provider, model, intent) ??
    gatewayRoute?.endpointType ??
    provider.defaultChatEndpoint
  return { endpointType, gatewayRoute }
}

/** Candidate protocol for enabled native search; callers retain the chat default for client-only search. */
export function resolveSearchEndpointType(
  provider: Pick<RuntimeProvider, 'id' | 'presetProviderId' | 'defaultChatEndpoint' | 'endpointConfigs'>,
  model: Pick<RuntimeModel, 'id' | 'apiModelId' | 'endpointTypes'>
): EndpointType | undefined {
  const preferred =
    (provider.presetProviderId ?? provider.id) === 'qwencloud' &&
    model.endpointTypes?.[0] === ENDPOINT_TYPE.OPENAI_RESPONSES
      ? ENDPOINT_TYPE.OPENAI_RESPONSES
      : undefined
  return resolveEffectiveEndpointType(provider, model, preferred).endpointType
}

export function resolveEffectiveEndpoint(
  provider: Pick<RuntimeProvider, 'id' | 'presetProviderId' | 'defaultChatEndpoint' | 'endpointConfigs'>,
  model: Pick<RuntimeModel, 'id' | 'apiModelId' | 'endpointTypes'>,
  preferredEndpointType?: EndpointType,
  intent: ResolveEndpointIntent = 'chat'
): ResolvedEndpoint {
  const { endpointType, gatewayRoute } = resolveEffectiveEndpointType(provider, model, preferredEndpointType, intent)
  let providerOptionsKey =
    gatewayRoute && endpointType === gatewayRoute.endpointType ? gatewayRoute.providerOptionsKey : undefined
  // An older AiHubMix row may only have a chat URL. Its adapter still sends GPT
  // models through the Responses SDK, which reads options from the OpenAI namespace.
  if (
    !providerOptionsKey &&
    endpointType === ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS &&
    provider.endpointConfigs?.[endpointType]?.adapterFamily === 'aihubmix'
  ) {
    const route = resolveAihubmixChatRoute(model.apiModelId ?? model.id)
    if (route.endpointType === ENDPOINT_TYPE.OPENAI_RESPONSES) providerOptionsKey = route.providerOptionsKey
  }
  const imageHost = isImageIntent(intent) ? newApiImageHost(provider, model, endpointType) : undefined
  return { endpointType, baseUrl: imageHost || getBaseUrl(provider, endpointType), providerOptionsKey }
}

const intentForEndpointType = (endpointType: EndpointType | undefined): ResolveEndpointIntent => {
  switch (endpointType) {
    case ENDPOINT_TYPE.OPENAI_IMAGE_EDIT:
      return 'image-edit'
    case ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION:
      return 'image'
    case ENDPOINT_TYPE.OPENAI_EMBEDDINGS:
      return 'embedding'
    case ENDPOINT_TYPE.JINA_RERANK:
      return 'rerank'
    default:
      return 'chat'
  }
}

/** A declared modality uses its own URL or the provider default, even if a different endpoint comes first. */
export function resolveModalityEndpoint(
  provider: Pick<RuntimeProvider, 'id' | 'presetProviderId' | 'defaultChatEndpoint' | 'endpointConfigs'>,
  model: Pick<RuntimeModel, 'id' | 'apiModelId' | 'endpointTypes'>,
  endpointType?: EndpointType
): ResolvedEndpoint {
  if (endpointType && model.endpointTypes?.includes(endpointType)) {
    return {
      endpointType,
      baseUrl: newApiImageHost(provider, model, endpointType) || getBaseUrl(provider, endpointType)
    }
  }
  return resolveEffectiveEndpoint(provider, model, undefined, intentForEndpointType(endpointType))
}

export function resolveEmbeddingEndpoint(
  provider: Pick<RuntimeProvider, 'id' | 'presetProviderId' | 'defaultChatEndpoint' | 'endpointConfigs'>,
  model: Pick<RuntimeModel, 'id' | 'apiModelId' | 'endpointTypes'>
): ResolvedEndpoint {
  return resolveModalityEndpoint(provider, model, ENDPOINT_TYPE.OPENAI_EMBEDDINGS)
}

export type ResolvedProviderVariantId<
  TProviderId extends string,
  TKnown extends Readonly<Record<string, string>> = typeof BUILTIN_ADAPTER_IDS
> = TProviderId | Extract<`${TProviderId}-chat` | `${TProviderId}-responses`, keyof TKnown>

export function resolveProviderVariant<
  TProviderId extends string = string,
  TKnown extends Readonly<Record<string, string>> = typeof BUILTIN_ADAPTER_IDS
>(
  baseProviderId: TProviderId,
  endpointType: EndpointType | undefined,
  knownProviderIds: TKnown = BUILTIN_ADAPTER_IDS as unknown as TKnown
): ResolvedProviderVariantId<TProviderId, TKnown> {
  if (!endpointType) return baseProviderId

  if (endpointType === ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS || endpointType === ENDPOINT_TYPE.OLLAMA_CHAT) {
    const chatVariant = `${baseProviderId}-chat`
    if (Object.hasOwn(knownProviderIds, chatVariant)) {
      return chatVariant as ResolvedProviderVariantId<TProviderId, TKnown>
    }
  }

  if (endpointType === ENDPOINT_TYPE.OPENAI_RESPONSES) {
    const responsesVariant = `${baseProviderId}-responses`
    if (Object.hasOwn(knownProviderIds, responsesVariant)) {
      return responsesVariant as ResolvedProviderVariantId<TProviderId, TKnown>
    }
  }

  return baseProviderId
}

export function resolveAiSdkProviderId<TKnown extends Readonly<Record<string, string>> = typeof BUILTIN_ADAPTER_IDS>(
  provider: Pick<RuntimeProvider, 'endpointConfigs'>,
  endpointType: EndpointType | undefined,
  knownProviderIds: TKnown = BUILTIN_ADAPTER_IDS as unknown as TKnown
): ResolvedProviderVariantId<TKnown[keyof TKnown] & string, TKnown> | 'openai' | 'openai-compatible' {
  const adapterFamily = endpointType ? provider.endpointConfigs?.[endpointType]?.adapterFamily : undefined
  if (adapterFamily && Object.hasOwn(knownProviderIds, adapterFamily)) {
    return resolveProviderVariant(
      knownProviderIds[adapterFamily] as TKnown[keyof TKnown] & string,
      endpointType,
      knownProviderIds
    )
  }
  if (endpointType === ENDPOINT_TYPE.OPENAI_RESPONSES) {
    return (knownProviderIds['open-responses'] ?? 'openai') as
      | ResolvedProviderVariantId<TKnown[keyof TKnown] & string, TKnown>
      | 'openai'
      | 'openai-compatible'
  }
  return (knownProviderIds['openai-compatible'] ?? 'openai-compatible') as
    | ResolvedProviderVariantId<TKnown[keyof TKnown] & string, TKnown>
    | 'openai'
    | 'openai-compatible'
}

export function resolveProviderOptionsKey(
  providerId: string,
  context?: {
    actualProviderId?: string
    endpointType?: EndpointType
    gatewayProviderOptionsKey?: string
  }
): string {
  if (context?.gatewayProviderOptionsKey) return context.gatewayProviderOptionsKey

  switch (providerId) {
    case 'openai':
    case 'openai-chat':
    case 'azure':
    case 'azure-responses':
    case 'huggingface':
    case 'open-responses':
      return 'openai'
    case 'anthropic':
    case 'azure-anthropic':
      return 'anthropic'
    case 'google':
      return 'google'
    case 'google-vertex':
    case 'google-vertex-anthropic':
    case 'google-vertex-maas':
      return 'vertex'
    case 'xai':
    case 'xai-responses':
      return 'xai'
    case 'bedrock':
      return 'bedrock'
    case SystemProviderIds.ollama:
      return 'ollama'
    case 'github-copilot-openai-compatible':
    case 'openai-compatible':
      return context?.actualProviderId ?? providerId
    case 'cherryin':
    case 'cherryin-chat':
    case 'newapi':
    case 'aihubmix':
    case SystemProviderIds.dmxapi:
    case SystemProviderIds.gateway:
      if (context?.endpointType === ENDPOINT_TYPE.ANTHROPIC_MESSAGES) return 'anthropic'
      if (context?.endpointType === ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT) return 'google'
      if (context?.endpointType === ENDPOINT_TYPE.OPENAI_RESPONSES) return 'openai'
      return providerId === 'cherryin-chat' ? SystemProviderIds.cherryin : providerId
    default:
      return providerId
  }
}

export function resolveEndpointProviderOptionsKey(
  provider: Pick<RuntimeProvider, 'id' | 'endpointConfigs'>,
  resolvedEndpoint: ResolvedEndpoint,
  knownProviderIds: Readonly<Record<string, string>> = BUILTIN_ADAPTER_IDS
): string {
  return resolveProviderOptionsKey(resolveAiSdkProviderId(provider, resolvedEndpoint.endpointType, knownProviderIds), {
    actualProviderId: provider.id,
    endpointType: resolvedEndpoint.endpointType,
    gatewayProviderOptionsKey: resolvedEndpoint.providerOptionsKey
  })
}

/**
 * Single source of truth for whether a serving adapter + endpoint speaks the
 * Anthropic Messages wire protocol (including relay gateways AiHubMix, DMXAPI,
 * CherryIN, and NewAPI).
 */
export function usesAnthropicMessagesSdk(
  providerId: string,
  route?: { endpointType: EndpointType | undefined; sdkConfig: { modelId: string } }
): boolean {
  if (providerId === SystemProviderIds.aihubmix && route) {
    return resolveAihubmixEndpointType(route.sdkConfig.modelId) === ENDPOINT_TYPE.ANTHROPIC_MESSAGES
  }
  if (providerId === SystemProviderIds.dmxapi && route) {
    return resolveDmxapiEndpointType(route.sdkConfig.modelId) === ENDPOINT_TYPE.ANTHROPIC_MESSAGES
  }
  return (
    ['anthropic', 'azure-anthropic', 'google-vertex-anthropic'].includes(providerId) ||
    ((providerId === SystemProviderIds.cherryin || providerId === 'newapi') &&
      route?.endpointType === ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
  )
}

export function resolveModelTokenDialect(
  provider: Pick<RuntimeProvider, 'id' | 'presetProviderId' | 'defaultChatEndpoint' | 'endpointConfigs'>,
  model: Pick<RuntimeModel, 'id' | 'apiModelId' | 'endpointTypes'>
): TokenDialect {
  const { endpointType } = resolveEffectiveEndpoint(provider, model)
  return resolveEndpointTokenDialect(endpointType)
}

function formatBaseUrlForRoute(
  baseURL: string,
  provider: Pick<RuntimeProvider, 'id' | 'presetProviderId' | 'authType'>,
  endpointType?: EndpointType
): string {
  if (!baseURL) return ''
  const appendApiVersion = !isWithTrailingSharp(baseURL)

  if (isVertexProvider(provider)) {
    return isBareVertexApiHost(baseURL) ? '' : formatApiHost(baseURL, appendApiVersion)
  }
  if (endpointType === ENDPOINT_TYPE.OLLAMA_CHAT || endpointType === ENDPOINT_TYPE.OLLAMA_GENERATE) {
    return formatOllamaApiHost(baseURL)
  }
  if (endpointType === ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT) {
    return formatApiHost(baseURL, appendApiVersion, 'v1beta')
  }
  if (
    endpointType === ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS &&
    withoutTrailingSlash(baseURL.trim()) === 'https://generativelanguage.googleapis.com/v1beta'
  ) {
    return 'https://generativelanguage.googleapis.com/v1beta/openai'
  }
  if (isOllamaProvider(provider)) return formatOllamaApiHost(baseURL)
  if (isGeminiProvider(provider)) return formatApiHost(baseURL, appendApiVersion, 'v1beta')
  if (NO_VERSION_PROVIDERS.includes(provider.id) || NO_VERSION_PROVIDERS.includes(provider.presetProviderId ?? '')) {
    return formatApiHost(baseURL, false)
  }
  return formatApiHost(baseURL, appendApiVersion)
}

function formatAzureRouteBaseUrl(baseURL: string, forAnthropic: boolean, includeApiVersion = false): string {
  const normalized = baseURL.replace(/\/v1$/, '').replace(/\/openai$/, '')
  return forAnthropic ? normalized : `${normalized}/openai${includeApiVersion ? '/v1' : ''}`
}

function isOfficialAzureHost(baseURL: string): boolean {
  const parsed = URL.parse(baseURL)
  if (!parsed) return false
  const { hostname } = parsed
  return (
    hostname.endsWith('.openai.azure.com') ||
    hostname.endsWith('.services.ai.azure.com') ||
    hostname.endsWith('.cognitiveservices.azure.com')
  )
}

function targetsCommandCodeApi(baseURL: string): boolean {
  const parsed = URL.parse(baseURL)
  return (
    parsed !== null &&
    parsed.origin === COMMAND_CODE_PROVIDER_ORIGIN &&
    COMMAND_CODE_PROVIDER_PATH_RE.test(parsed.pathname)
  )
}

function resolveRouteReplayEndpoint(
  endpointType: EndpointType | undefined,
  adapterId: string,
  wireModelId: string
): EndpointType | undefined {
  if (adapterId === 'aihubmix') return resolveAihubmixChatRoute(wireModelId).endpointType
  if (adapterId === 'dmxapi') return resolveDmxapiChatRoute(wireModelId).endpointType
  if (adapterId === 'google-vertex-maas') return ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
  return endpointType
}

function computeRouteReplayId(input: {
  connectionId: string
  endpointType: EndpointType | undefined
  adapterId: string
  wireModelId: string
  baseURL: string
  apiVersion?: string
}): string {
  const effectiveEndpoint = resolveRouteReplayEndpoint(input.endpointType, input.adapterId, input.wireModelId)
  const parsed = input.baseURL ? URL.parse(input.baseURL) : null
  return sha256Hex(
    JSON.stringify([
      input.connectionId,
      effectiveEndpoint,
      input.adapterId,
      input.wireModelId,
      parsed?.origin,
      parsed?.pathname.replace(/\/+$/, ''),
      parsed?.searchParams.get('api-version') ?? input.apiVersion,
      undefined,
      undefined
    ])
  )
}

export interface ResolveRouteIntent {
  /** Preferred endpoint type (e.g. `ENDPOINT_TYPE.OPENAI_EMBEDDINGS` or `ENDPOINT_TYPE.ANTHROPIC_MESSAGES`). */
  readonly preferredEndpoint?: EndpointType
  /** Optional modality-first endpoint hint; honored if declared on `model.endpointTypes`. */
  readonly modalityEndpoint?: EndpointType
  /** Optional pre-resolved endpoint override (e.g. when a caller already pinned one). */
  readonly resolvedEndpoint?: ResolvedEndpoint
  /** Optional custom adapter ID lookup table for host-only extensions (`comfyui`, `local-llm`, etc.). */
  readonly knownAdapterIds?: Readonly<Record<string, string>>
  /** Optional per-endpoint reasoning format projected from `@cherrystudio/provider-registry`. */
  readonly reasoningFormat?: ProviderReasoningFormat
  /** Optional service-tier control projected from `@cherrystudio/provider-registry`. */
  readonly serviceTierControl?: ServiceTierRequestControl
  /** Optional predicate for DMXAPI custom image transport gating (defaults to true when omitted). */
  readonly dmxapiUsesCustomImageTransport?: (modelId: string) => boolean
}

export interface ResolvedModelRoute {
  readonly providerId: string
  readonly modelId: string
  readonly wireModelId: string
  readonly endpointType: EndpointType | undefined
  readonly wireDialect: WireDialect
  readonly tokenDialect: TokenDialect
  readonly usesAnthropicMessages: boolean
  readonly adapterId: BuiltinAdapterId | (string & {})
  readonly baseURL: string
  readonly endpointPath: string
  readonly providerOptionsKey: string
  readonly replayRouteId: string
  readonly conversationHeader?: string
  readonly dialect: Required<EndpointDialect>
  readonly reasoningFormat?: ProviderReasoningFormat
  readonly serviceTierControl?: ServiceTierRequestControl
  readonly modalities: {
    readonly input: readonly Modality[]
    readonly output: readonly Modality[]
  }
}

/**
 * Pure, zero-SDK single source of truth for resolving a `(provider, model, intent)`
 * pair into its immutable wire route.
 */
export function resolveRoute(
  provider: Pick<
    RuntimeProvider,
    'id' | 'presetProviderId' | 'authType' | 'defaultChatEndpoint' | 'endpointConfigs' | 'settings'
  >,
  model: Pick<
    RuntimeModel,
    'id' | 'apiModelId' | 'endpointTypes' | 'capabilities' | 'inputModalities' | 'outputModalities'
  >,
  intent: ResolveRouteIntent = {}
): ResolvedModelRoute {
  const resolvedEndpoint =
    intent.resolvedEndpoint ??
    (intent.modalityEndpoint
      ? resolveModalityEndpoint(provider, model, intent.modalityEndpoint)
      : resolveEffectiveEndpoint(provider, model, intent.preferredEndpoint))

  const { endpointType, baseUrl } = resolvedEndpoint
  const wireModelId = resolveWireModelId(model, endpointType)
  const rawModelId = getRawModelId(model)
  const knownIds = intent.knownAdapterIds ? { ...BUILTIN_ADAPTER_IDS, ...intent.knownAdapterIds } : BUILTIN_ADAPTER_IDS

  const baseAdapterId = resolveAiSdkProviderId(provider, endpointType, knownIds)
  const trimmedBaseUrl = (baseUrl || '').trim()
  const hasTrailingSharp = isWithTrailingSharp(trimmedBaseUrl)
  const formattedBaseUrl = formatBaseUrlForRoute(trimmedBaseUrl, provider, endpointType)
  const routed = routeToEndpoint(
    hasTrailingSharp && formattedBaseUrl ? `${formattedBaseUrl}#` : formattedBaseUrl,
    endpointType
  )

  let adapterId: string = baseAdapterId
  let finalBaseURL = routed.baseURL
  let conversationHeader: string | undefined

  if (matchesPreset(provider, SystemProviderIds.copilot)) {
    adapterId = 'github-copilot-openai-compatible'
  } else if (provider.id === 'openai-codex' || provider.presetProviderId === 'openai-codex') {
    adapterId = 'openai'
    finalBaseURL = (
      getBaseUrl(provider, ENDPOINT_TYPE.OPENAI_RESPONSES) || 'https://chatgpt.com/backend-api/codex'
    ).replace(/\/+$/, '')
    conversationHeader = CODEX_TOPIC_HEADER
  } else if (provider.id === 'grok-cli' || provider.presetProviderId === 'grok-cli') {
    adapterId = 'openai'
    finalBaseURL = (
      getBaseUrl(provider, ENDPOINT_TYPE.OPENAI_RESPONSES) || 'https://cli-chat-proxy.grok.com/v1'
    ).replace(/\/+$/, '')
  } else if (isOllamaProvider(provider)) {
    adapterId = 'ollama'
  } else if (isAzureOpenAIProvider(provider) || baseAdapterId === 'azure' || baseAdapterId === 'azure-responses') {
    const isAnthropic = rawModelId.startsWith('claude') || endpointType === ENDPOINT_TYPE.ANTHROPIC_MESSAGES
    if (isAnthropic) {
      adapterId = 'azure-anthropic'
      finalBaseURL = formatAzureRouteBaseUrl(routed.baseURL, true)
    } else {
      const apiVersion = provider.settings?.apiVersion?.trim()
      const isResponses = baseAdapterId === 'azure-responses'
      const useDeploymentBased = Boolean(apiVersion && !isResponses)
      const useCustomGatewayV1 = Boolean(routed.baseURL) && !isOfficialAzureHost(routed.baseURL) && !useDeploymentBased
      adapterId = isResponses ? 'azure-responses' : 'azure'
      finalBaseURL = routed.baseURL ? formatAzureRouteBaseUrl(routed.baseURL, false, useCustomGatewayV1) : ''
    }
  } else if (baseAdapterId === 'google-vertex' || baseAdapterId === 'google-vertex-anthropic') {
    const isAnthropic = baseAdapterId === 'google-vertex-anthropic' || rawModelId.startsWith('claude')
    if (!isAnthropic && isVertexMaasModelId(rawModelId)) {
      adapterId = 'google-vertex-maas'
    } else {
      adapterId = isAnthropic ? 'google-vertex-anthropic' : 'google-vertex'
      if (routed.baseURL) {
        finalBaseURL = routed.baseURL + (isAnthropic ? '/publishers/anthropic/models' : '/publishers/google')
      }
    }
  } else if (matchesPreset(provider, SystemProviderIds.dashscope) && baseAdapterId === 'openai-compatible') {
    adapterId = 'dashscope'
  } else if (baseAdapterId === 'openai-compatible' && matchesPreset(provider, SystemProviderIds.moonshot)) {
    adapterId = 'moonshot'
  } else if (baseAdapterId === 'newapi') {
    const rawNewApiBase =
      endpointType === ENDPOINT_TYPE.ANTHROPIC_MESSAGES
        ? getBaseUrl(provider, endpointType) || routed.baseURL
        : routed.baseURL
    if (!hasTrailingSharp && rawNewApiBase) {
      const host = withoutTrailingApiVersion(rawNewApiBase)
      finalBaseURL =
        endpointType === ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT
          ? formatApiHost(host, true, 'v1beta')
          : formatApiHost(host, true)
    }
  } else if (baseAdapterId === 'open-responses') {
    adapterId = 'open-responses'
    finalBaseURL = `${routed.baseURL.replace(/\/+$/, '')}/responses`
  } else if (isGenerateImageModel(model)) {
    const imagePreset = ROUTE_IMAGE_EXTENSION_PRESETS.find((preset) => matchesPreset(provider, preset))
    if (
      imagePreset !== undefined &&
      (baseAdapterId === 'openai-compatible' || imagePreset === SystemProviderIds.qwencloud) &&
      (imagePreset !== SystemProviderIds.dmxapi || (intent.dmxapiUsesCustomImageTransport?.(rawModelId) ?? true))
    ) {
      adapterId = imagePreset
    } else if (
      baseAdapterId === 'openai-compatible' &&
      matchesPreset(provider, SystemProviderIds.minimax) &&
      !model.endpointTypes?.includes(ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION)
    ) {
      adapterId = 'minimax'
    }
  }

  if (!conversationHeader) {
    if (matchesPreset(provider, SystemProviderIds.opencode)) {
      const headers = provider.settings?.extraHeaders ?? {}
      if (!Object.keys(headers).some((name) => name.toLowerCase() === 'x-opencode-session')) {
        conversationHeader = 'x-opencode-session'
      }
    } else if (matchesPreset(provider, SystemProviderIds.commandcode) || targetsCommandCodeApi(finalBaseURL)) {
      const headers = provider.settings?.extraHeaders ?? {}
      const hasExplicit = Object.entries(headers).some(
        ([name, value]) =>
          name.toLowerCase() === COMMAND_CODE_SESSION_HEADER.toLowerCase() &&
          typeof value === 'string' &&
          value.trim().length > 0
      )
      if (!hasExplicit) conversationHeader = COMMAND_CODE_SESSION_HEADER
    }
  }

  const providerOptionsKey = resolveProviderOptionsKey(adapterId, {
    actualProviderId: provider.id,
    endpointType,
    gatewayProviderOptionsKey: resolvedEndpoint.providerOptionsKey
  })
  const usesAnthropicMessages = usesAnthropicMessagesSdk(adapterId, {
    endpointType,
    sdkConfig: { modelId: wireModelId }
  })
  const replayRouteId = computeRouteReplayId({
    connectionId: provider.id,
    endpointType,
    adapterId,
    wireModelId,
    baseURL: finalBaseURL,
    apiVersion: provider.settings?.apiVersion?.trim()
  })
  const baseDialect = resolveEndpointDialect(provider, endpointType)
  const dialect: Required<EndpointDialect> = {
    streamOptions: baseDialect.streamOptions,
    developerRole: baseDialect.developerRole ?? false,
    reasoningSummary: baseDialect.reasoningSummary ?? true
  }

  return {
    providerId: provider.id,
    modelId: model.id,
    wireModelId,
    endpointType,
    wireDialect: resolveEndpointWireDialect(endpointType),
    tokenDialect: resolveEndpointTokenDialect(endpointType),
    usesAnthropicMessages,
    adapterId,
    baseURL: finalBaseURL,
    endpointPath: routed.endpoint,
    providerOptionsKey,
    replayRouteId,
    ...(conversationHeader ? { conversationHeader } : {}),
    dialect,
    ...(intent.reasoningFormat ? { reasoningFormat: intent.reasoningFormat } : {}),
    ...(intent.serviceTierControl ? { serviceTierControl: intent.serviceTierControl } : {}),
    modalities: {
      input: model.inputModalities?.length ? model.inputModalities : [MODALITY.TEXT],
      output: model.outputModalities?.length ? model.outputModalities : [MODALITY.TEXT]
    }
  }
}
