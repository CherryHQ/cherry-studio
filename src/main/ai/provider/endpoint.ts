/**
 * Endpoint + AI SDK provider id resolution. See
 * `docs/dev/references/ai/adapter-family.md` for design rationale.
 */

import { resolveAihubmixChatRoute } from '@shared/data/presets/gatewayChatRouting'
import type { Model } from '@shared/data/types/model'
import { ENDPOINT_TYPE, type EndpointType } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import { resolveEffectiveEndpointType, type ResolveEndpointIntent } from '@shared/utils/endpointResolution'
import { getRawModelId } from '@shared/utils/model'
import { isNewApiProvider } from '@shared/utils/provider'
import { SystemProviderIds } from '@shared/utils/systemProviderId'

import { type AppProviderId, appProviderIds } from '../types'
import { getBaseUrl } from '../utils/provider'

export type { ResolveEndpointIntent }

export interface ResolvedEndpoint {
  /** `undefined` when neither model nor provider declares an endpoint. */
  endpointType: EndpointType | undefined
  /** Empty string when no config matched. */
  baseUrl: string
  /** Provider-options namespace selected by a multi-backend gateway route. */
  providerOptionsKey?: string
}

/**
 * The model id as it must appear on the wire.
 *
 * Gemini's `/models` listing names models `models/<id>`; the prefix is stripped at
 * ingestion today, but rows synced before that still carry it. Both forms build the
 * same request URL, so the difference is invisible — except that `@ai-sdk/google`
 * matches its feature allowlists (googleSearch, urlContext, code execution, …)
 * against the id EXACTLY, so a prefixed id silently drops those tools from the
 * request. Normalise once here rather than teaching every consumer about it.
 */
export function resolveWireModelId(model: Model, endpointType: EndpointType | undefined): string {
  const rawId = getRawModelId(model)
  return endpointType === ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT ? rawId.replace(/^models\//, '') : rawId
}

/** Image transports whose URL a New API preset may leave blank. */
const isImageEndpoint = (endpointType: EndpointType | undefined): boolean =>
  endpointType === ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION || endpointType === ENDPOINT_TYPE.OPENAI_IMAGE_EDIT

const isImageIntent = (intent: ResolveEndpointIntent): boolean => intent === 'image' || intent === 'image-edit'

/** Blank New API image URLs inherit the model's primary host, not a saved chat default on another server. */
function newApiImageHost(provider: Provider, model: Model, endpointType: EndpointType | undefined): string | undefined {
  if (!endpointType || !isImageEndpoint(endpointType) || !isNewApiProvider(provider)) return undefined
  if (provider.endpointConfigs?.[endpointType]?.baseUrl) return undefined
  const primaryEndpoint = model.endpointTypes?.[0]
  return primaryEndpoint ? provider.endpointConfigs?.[primaryEndpoint]?.baseUrl : undefined
}

export function resolveEffectiveEndpoint(
  provider: Provider,
  model: Model,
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
  // Blank New API image URLs inherit the model's primary host, not a saved
  // chat default on another server. Keep single-host relay presets working.
  const imageHost = isImageIntent(intent) ? newApiImageHost(provider, model, endpointType) : undefined
  return { endpointType, baseUrl: imageHost || getBaseUrl(provider, endpointType), providerOptionsKey }
}

/** The operation an explicit endpoint type stands for, so fallback resolution keeps it. */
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
  provider: Provider,
  model: Model,
  endpointType?: EndpointType
): ResolvedEndpoint {
  if (endpointType && model.endpointTypes?.includes(endpointType)) {
    return {
      endpointType,
      baseUrl: newApiImageHost(provider, model, endpointType) || getBaseUrl(provider, endpointType)
    }
  }
  // The dedicated endpoint is not declared. Keep the modality so the fallback cannot promote a
  // chat default to a vendor-native endpoint that does not serve this operation (a New API relay
  // serves /v1/embeddings, not the Gemini /v1beta/embeddings route).
  return resolveEffectiveEndpoint(provider, model, undefined, intentForEndpointType(endpointType))
}

/** Maps base id → variant id (`openai` + `openai-chat-completions` → `openai-chat`). No-op when no variant exists. */
export function resolveProviderVariant(
  baseProviderId: AppProviderId,
  endpointType: EndpointType | undefined
): AppProviderId {
  if (!endpointType) return baseProviderId

  if (endpointType === ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS || endpointType === ENDPOINT_TYPE.OLLAMA_CHAT) {
    const chatVariant = `${baseProviderId}-chat`
    if (chatVariant in appProviderIds) return appProviderIds[chatVariant]
  }

  if (endpointType === ENDPOINT_TYPE.OPENAI_RESPONSES) {
    const responsesVariant = `${baseProviderId}-responses`
    if (responsesVariant in appProviderIds) return appProviderIds[responsesVariant]
  }

  return baseProviderId
}

export function resolveAiSdkProviderId(provider: Provider, endpointType: EndpointType | undefined): AppProviderId {
  const adapterFamily = endpointType ? provider.endpointConfigs?.[endpointType]?.adapterFamily : undefined
  if (adapterFamily && Object.hasOwn(appProviderIds, adapterFamily)) {
    return resolveProviderVariant(appProviderIds[adapterFamily], endpointType)
  }
  if (endpointType === ENDPOINT_TYPE.OPENAI_RESPONSES) {
    return appProviderIds['open-responses']
  }
  return appProviderIds['openai-compatible']
}

/**
 * Maps the registered runtime provider id to the namespace its AI SDK model
 * reads from `providerOptions`.
 */
export function resolveProviderOptionsKey(
  providerId: AppProviderId,
  context?: {
    actualProviderId?: string
    endpointType?: EndpointType
    gatewayProviderOptionsKey?: string
  }
): string {
  if (context?.gatewayProviderOptionsKey) return context.gatewayProviderOptionsKey

  switch (providerId) {
    // open-responses included: `createOpenResponses({ name: 'openai' })` keeps
    // the wire namespace 'openai'.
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

/**
 * Single derivation of the providerOptions namespace for a resolved endpoint:
 * adapter id via {@link resolveAiSdkProviderId}, then its namespace via
 * {@link resolveProviderOptionsKey}. Gateway consumers must use this instead of
 * composing the two calls themselves so reasoning options and other
 * provider-option writers can never disagree on the namespace.
 */
export function resolveEndpointProviderOptionsKey(provider: Provider, resolvedEndpoint: ResolvedEndpoint): string {
  return resolveProviderOptionsKey(resolveAiSdkProviderId(provider, resolvedEndpoint.endpointType), {
    actualProviderId: provider.id,
    endpointType: resolvedEndpoint.endpointType,
    gatewayProviderOptionsKey: resolvedEndpoint.providerOptionsKey
  })
}
