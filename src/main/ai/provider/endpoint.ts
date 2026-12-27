/**
 * Endpoint + AI SDK provider id resolution. See
 * `docs/dev/references/ai/adapter-family.md` for design rationale.
 */

import { resolveAihubmixChatRoute } from '@shared/data/presets/gatewayChatRouting'
import type { Model } from '@shared/data/types/model'
import { ENDPOINT_TYPE, type EndpointType } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import { getRawModelId } from '@shared/utils/model'
import { SystemProviderIds } from '@shared/utils/systemProviderId'

import { type AppProviderId, appProviderIds } from '../types'
import { getBaseUrl } from '../utils/provider'
import { resolveGatewayRoute } from './gatewayRouting'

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

/**
 * Priority: `preferredEndpointType` → `model.endpointTypes[0]` → gateway per-model route →
 * `provider.defaultChatEndpoint` → `undefined`. The gateway step resolves the wire endpoint from the
 * model id for multi-backend gateways (AiHubMix, …) whose models carry no explicit `endpointTypes`
 * (see `gatewayRouting`). `getBaseUrl` applies its own fallback among `endpointConfigs`.
 *
 * `preferredEndpointType` serves callers that speak exactly one dialect — the Claude Agent SDK speaks
 * Anthropic Messages and nothing else, so it asks for that rather than the in-app-chat default
 * `endpointTypes[0]` expresses. It wins only when the model declares that endpoint AND the provider
 * configures a base URL for it; otherwise the normal order applies and the caller sees the declined
 * preference in the returned `endpointType`. The base-URL condition is not redundant: `getBaseUrl`
 * cascades across `endpointConfigs`, so an unconfigured preference would resolve to another
 * endpoint's host instead of failing.
 */
export function resolveEffectiveEndpoint(
  provider: Provider,
  model: Model,
  preferredEndpointType?: EndpointType
): ResolvedEndpoint {
  const gatewayRoute = resolveGatewayRoute(provider, model)
  const preferred =
    preferredEndpointType &&
    model.endpointTypes?.includes(preferredEndpointType) &&
    provider.endpointConfigs?.[preferredEndpointType]?.baseUrl
      ? preferredEndpointType
      : undefined
  const endpointType =
    preferred ?? model.endpointTypes?.[0] ?? gatewayRoute?.endpointType ?? provider.defaultChatEndpoint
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
  return { endpointType, baseUrl: getBaseUrl(provider, endpointType), providerOptionsKey }
}

export function resolveEmbeddingEndpoint(provider: Provider, model: Model): ResolvedEndpoint {
  const endpointType = ENDPOINT_TYPE.OPENAI_EMBEDDINGS
  if (model.endpointTypes?.includes(endpointType)) {
    return { endpointType, baseUrl: getBaseUrl(provider, endpointType) }
  }
  return resolveEffectiveEndpoint(provider, model)
}

export type ImageRequestOperation = 'generate' | 'edit'

function isOpenAiImageEndpoint(endpointType: EndpointType | undefined): boolean {
  return endpointType === ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION || endpointType === ENDPOINT_TYPE.OPENAI_IMAGE_EDIT
}

/**
 * Image generation and editing share one imported model, but the SDK keeps the
 * already-selected Base URL and only switches `/images/generations` vs
 * `/images/edits` from attached files. Pick the host from the actual operation:
 * the matching override, otherwise the documented chat Base URL fallback.
 *
 * Discovery still stores generation first so prompt-only requests keep the
 * generation host. Edit-only models that declare only `openai-image-edit` stay
 * on the edit route.
 */
export function resolveImageEndpoint(
  provider: Provider,
  model: Model,
  operation: ImageRequestOperation = 'generate'
): ResolvedEndpoint {
  const resolved = resolveEffectiveEndpoint(provider, model)
  if (!isOpenAiImageEndpoint(resolved.endpointType)) {
    return resolved
  }

  const editOnly =
    model.endpointTypes?.includes(ENDPOINT_TYPE.OPENAI_IMAGE_EDIT) === true &&
    model.endpointTypes?.includes(ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION) !== true
  const endpointType =
    operation === 'edit' || editOnly ? ENDPOINT_TYPE.OPENAI_IMAGE_EDIT : ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION
  return {
    endpointType,
    baseUrl: getBaseUrl(provider, endpointType),
    providerOptionsKey: resolved.providerOptionsKey
  }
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

function resolveEndpointAdapterFamily(provider: Provider, endpointType: EndpointType | undefined): string | undefined {
  if (!endpointType) return undefined
  const own = provider.endpointConfigs?.[endpointType]?.adapterFamily
  if (own) return own
  // Blank image-edit overrides still need the generation/relay adapter so New API
  // keeps its `/v1` prefix when an edit falls back to the chat host.
  if (endpointType === ENDPOINT_TYPE.OPENAI_IMAGE_EDIT) {
    return provider.endpointConfigs?.[ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]?.adapterFamily
  }
  return undefined
}

export function resolveAiSdkProviderId(provider: Provider, endpointType: EndpointType | undefined): AppProviderId {
  const adapterFamily = resolveEndpointAdapterFamily(provider, endpointType)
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
