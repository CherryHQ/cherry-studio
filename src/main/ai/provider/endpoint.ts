/**
 * Endpoint + AI SDK provider id resolution. See
 * `docs/dev/references/ai/adapter-family.md` for design rationale.
 */

import { resolveAihubmixChatRoute } from '@shared/data/presets/gatewayChatRouting'
import type { Model } from '@shared/data/types/model'
import { ENDPOINT_TYPE, type EndpointType } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import { getRawModelId, isNonChatModel } from '@shared/utils/model'
import { isChatEndpointType, shouldUseRelayDefault } from '@shared/utils/provider'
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
 * Priority for chat models: `preferredEndpointType` → gateway-elected
 * endpoint (only on a gateway-materialized model) → supported provider
 * default (#19688) → gateway-aware relay/model routing (#25759) → `undefined`.
 * The gateway step resolves the wire endpoint from the model id for
 * multi-backend gateways (AiHubMix, …) whose models carry no explicit
 * `endpointTypes` (see `gatewayRouting`). `getBaseUrl` applies its own
 * fallback among `endpointConfigs`.
 *
 * - Supported default wins when the model declares it and the provider
 *   configures a base URL for it, regardless of `endpointTypes` order.
 * - Relay stations (user-manageable providers and the known single-host
 *   relay families) fall through to the configured default even when the
 *   model does not declare it, so one edited relay URL serves every model.
 *   Gateway-routed providers keep per-model routing: an explicit
 *   `model.endpointTypes[0]` wins over the gateway route, and the gateway
 *   route wins over the default fallback.
 * - Non-chat models never take a chat default; they keep
 *   `model.endpointTypes[0]`.
 *
 * `preferredEndpointType` serves callers that speak exactly one dialect — the
 * Claude Agent SDK speaks Anthropic Messages and nothing else, so it asks for
 * that rather than the in-app-chat default `endpointTypes[0]` expresses. It
 * wins only when the model declares that endpoint AND the provider configures
 * a base URL for it; otherwise the normal order applies and the caller sees
 * the declined preference in the returned `endpointType`. The base-URL
 * condition is not redundant: `getBaseUrl` cascades across `endpointConfigs`,
 * so an unconfigured preference would resolve to another endpoint's host
 * instead of failing.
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
  // Test fixtures pass minimal `{ id, endpointTypes } as never` rows without
  // `capabilities`; `isNonChatModel` reads `capabilities` and would throw.
  // Chat endpoints are never non-chat, so skip the capability read for them;
  // otherwise fall back to the endpoint-implied check when capabilities are absent.
  const firstEndpoint = model.endpointTypes?.[0]
  const capabilities = (model as { capabilities?: unknown }).capabilities
  const nonChat = Array.isArray(capabilities)
    ? isNonChatModel(model)
    : firstEndpoint !== undefined && !isChatEndpointType(firstEndpoint)

  const defaultEndpoint = provider.defaultChatEndpoint
  const defaultConfigured =
    defaultEndpoint !== undefined &&
    isChatEndpointType(defaultEndpoint) &&
    Boolean(provider.endpointConfigs?.[defaultEndpoint]?.baseUrl)

  // A carried election is only honored together with the collapse that
  // `materializeGatewayModel` performs alongside it: the elected endpoint
  // must be the model's declared (only) endpoint. A stray field on a
  // fresh/manual model can therefore never override the precedence below.
  const gatewayElected =
    model.gatewayElectedEndpointType && model.endpointTypes?.includes(model.gatewayElectedEndpointType)
      ? model.gatewayElectedEndpointType
      : undefined

  let endpointType: EndpointType | undefined
  if (preferred) {
    endpointType = preferred
  } else if (gatewayElected) {
    // A gateway-materialized model carries the endpoint the gateway already
    // elected for this request. Honoring it ahead of the supported-default
    // and relay steps keeps that election sticky through preference-less
    // re-resolution: collapsing `endpointTypes` alone is indistinguishable
    // from a genuine native-only relay model, so a retargeted duplicate
    // (e.g. Poe duplicated with a different relay URL written only into its
    // Responses default) would otherwise collapse a Pi-elected Anthropic
    // transport onto the customized default despite the relay guards.
    // Fresh DB/registry models never carry the field, so genuine relay
    // routing below is unaffected.
    endpointType = gatewayElected
  } else if (nonChat && firstEndpoint !== undefined) {
    endpointType = firstEndpoint
  } else if (defaultConfigured && defaultEndpoint !== undefined && model.endpointTypes?.includes(defaultEndpoint)) {
    // #19688: a configured default the model declares outranks declaration order.
    endpointType = defaultEndpoint
  } else if (gatewayRoute) {
    // Gateway-routed hosts (AiHubMix/DMXAPI) keep per-model routing: an
    // explicit model hint wins, otherwise the model-id route wins over the
    // default fallback. Relay override must not collapse these distinct
    // per-model protocols onto the default.
    if (model.endpointTypes?.[0]) {
      endpointType = model.endpointTypes[0]
    } else {
      endpointType = gatewayRoute.endpointType
    }
  } else if (shouldUseRelayDefault(provider, model.endpointTypes)) {
    // #25759: OpenAI-only relay stations serve every chat model through the edited
    // default URL, even when the model declares only a native protocol (Gemini /
    // Claude). See `shouldUseRelayDefault` for the shared condition (eligible
    // provider + OpenAI-only default + configured native model endpoint) that
    // keeps multi-protocol `newapi`/`cherryin` hosts on per-protocol routing.
    endpointType = provider.defaultChatEndpoint
  } else {
    endpointType = model.endpointTypes?.[0] ?? provider.defaultChatEndpoint
  }

  // Base equality-based namespace derivation: retain the gateway's options
  // namespace whenever the elected endpoint matches its route, including
  // preferred and explicit-model branches. Clearing it silently drops
  // reasoning options for native adapters (e.g. DMXAPI `openai` namespace).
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

/** A declared modality uses its own URL or the provider default, even if a different endpoint comes first. */
export function resolveModalityEndpoint(
  provider: Provider,
  model: Model,
  endpointType?: EndpointType
): ResolvedEndpoint {
  if (endpointType && model.endpointTypes?.includes(endpointType)) {
    return { endpointType, baseUrl: getBaseUrl(provider, endpointType) }
  }
  return resolveEffectiveEndpoint(provider, model)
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
