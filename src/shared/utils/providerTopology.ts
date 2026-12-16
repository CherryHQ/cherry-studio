import { resolveGatewayChatRoute } from '@shared/data/presets/gatewayChatRouting'
import { ENDPOINT_TYPE, type EndpointType, type Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import { formatApiHost } from '@shared/utils/api'

const PRIMARY_CHAT_ENDPOINT_PRIORITY: EndpointType[] = [
  ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
  ENDPOINT_TYPE.OPENAI_RESPONSES,
  ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
  ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT,
  ENDPOINT_TYPE.OLLAMA_CHAT
]

export interface ProviderHostTopology {
  primaryEndpoint: EndpointType
  primaryBaseUrl: string
  anthropicBaseUrl: string
  hasAnthropicEndpoint: boolean
}

function hasEndpointConfig(provider: Provider | undefined, endpoint: EndpointType) {
  return Object.prototype.hasOwnProperty.call(provider?.endpointConfigs ?? {}, endpoint)
}

function resolvePrimaryEndpoint(provider: Provider | undefined): EndpointType {
  if (provider?.defaultChatEndpoint) {
    return provider.defaultChatEndpoint
  }

  for (const endpoint of PRIMARY_CHAT_ENDPOINT_PRIORITY) {
    if (hasEndpointConfig(provider, endpoint)) {
      return endpoint
    }
  }

  // Providers without chat endpoints need their host stored on an endpoint they actually use.
  const declared = Object.keys(provider?.endpointConfigs ?? {}) as EndpointType[]
  if (declared.length > 0) {
    return declared[0]
  }

  return ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
}

export function getProviderHostTopology(provider: Provider | undefined): ProviderHostTopology {
  const primaryEndpoint = resolvePrimaryEndpoint(provider)
  const primaryBaseUrl = provider?.endpointConfigs?.[primaryEndpoint]?.baseUrl ?? ''
  const anthropicBaseUrl = provider?.endpointConfigs?.[ENDPOINT_TYPE.ANTHROPIC_MESSAGES]?.baseUrl ?? ''

  return {
    primaryEndpoint,
    primaryBaseUrl,
    anthropicBaseUrl,
    hasAnthropicEndpoint: hasEndpointConfig(provider, ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
  }
}

const ENDPOINT_FALLBACK_ORDER: readonly EndpointType[] = [
  ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
  ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
  ENDPOINT_TYPE.OPENAI_RESPONSES,
  ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT,
  ENDPOINT_TYPE.OLLAMA_CHAT
]

export function resolveModelListingRoute(provider: Provider | undefined) {
  const configs = provider?.endpointConfigs
  if (!configs) return null

  const preferred = provider.defaultChatEndpoint
  const endpoint =
    preferred && configs[preferred]?.baseUrl
      ? preferred
      : (ENDPOINT_FALLBACK_ORDER.find((key) => configs[key]?.baseUrl) ??
        (Object.keys(configs) as EndpointType[]).find((key) => configs[key]?.baseUrl))
  const baseUrl = endpoint && configs[endpoint]?.baseUrl
  return endpoint && baseUrl ? { providerId: provider.id, endpoint, baseUrl } : null
}

export function isModelRoutedToListingSource(
  provider: Provider | undefined,
  model: Model,
  source: ReturnType<typeof resolveModelListingRoute>
): boolean {
  if (!provider || !source || provider.id !== source.providerId || model.providerId !== source.providerId) return false
  const endpoint =
    model.endpointTypes?.[0] ??
    resolveGatewayChatRoute(provider, model)?.endpointType ??
    provider.defaultChatEndpoint ??
    source.endpoint
  if (endpoint !== source.endpoint) return false

  const baseUrl = provider.endpointConfigs?.[endpoint]?.baseUrl || resolveModelListingRoute(provider)?.baseUrl
  const version = endpoint === ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT ? 'v1beta' : 'v1'
  const listingUrl = formatApiHost(source.baseUrl)
  return !!listingUrl && formatApiHost(baseUrl, true, version) === listingUrl
}
