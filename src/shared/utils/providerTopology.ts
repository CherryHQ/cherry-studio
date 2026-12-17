import { CHERRYAI_PROVIDER_ID } from '@shared/data/presets/cherryai'
import { resolveGatewayChatRoute } from '@shared/data/presets/gatewayChatRouting'
import { ENDPOINT_TYPE, type EndpointType, type Model, type ModelListingSource } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import {
  formatApiHost,
  formatOllamaApiHost,
  isBareVertexApiHost,
  isWithTrailingSharp,
  withoutTrailingSlash
} from '@shared/utils/api'
import { isVertexProvider, isGeminiProvider, isOllamaProvider } from '@shared/utils/provider'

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

/** Applies endpoint-/provider-specific formatting (API version, Ollama/Gemini paths). */
export function formatServingBaseUrl(baseURL: string, provider: Provider, endpointType?: EndpointType): string {
  if (!baseURL) return ''

  const appendApiVersion = !isWithTrailingSharp(baseURL)

  // The SDK derives bare Vertex hosts. Explicit overrides retain their host, port and path.
  if (isVertexProvider(provider)) {
    return isBareVertexApiHost(baseURL) ? '' : formatApiHost(baseURL, appendApiVersion)
  }

  // Endpoint-driven formatting
  if (endpointType === ENDPOINT_TYPE.OLLAMA_CHAT || endpointType === ENDPOINT_TYPE.OLLAMA_GENERATE) {
    return formatOllamaApiHost(baseURL)
  }
  if (endpointType === ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT) {
    return formatApiHost(baseURL, appendApiVersion, 'v1beta')
  }

  // Google serves OpenAI-compatible chat under a separate prefix from native Gemini.
  if (
    endpointType === ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS &&
    withoutTrailingSlash(baseURL.trim()) === 'https://generativelanguage.googleapis.com/v1beta'
  ) {
    return 'https://generativelanguage.googleapis.com/v1beta/openai'
  }

  // Provider-driven formatting (for providers without endpoint type info)
  if (isOllamaProvider(provider)) return formatOllamaApiHost(baseURL)
  if (isGeminiProvider(provider)) return formatApiHost(baseURL, appendApiVersion, 'v1beta')

  // Providers that don't append API version
  const noVersionProviders = ['copilot', CHERRYAI_PROVIDER_ID, 'perplexity', 'newapi', 'new-api', 'azure-openai']
  if (noVersionProviders.includes(provider.id) || noVersionProviders.includes(provider.presetProviderId ?? '')) {
    return formatApiHost(baseURL, false)
  }

  return formatApiHost(baseURL, appendApiVersion)
}

export function isModelRoutedToListingSource(
  provider: Provider | undefined,
  model: Model,
  source: ModelListingSource | null | undefined
): boolean {
  if (!provider || !source || provider.id !== source.providerId || model.providerId !== source.providerId) return false
  const listingUrl = withoutTrailingSlash(source.baseUrl.trim())
  if (!listingUrl) return false

  // A secondary route can still serve this model even when the default cannot.
  const endpoints = model.endpointTypes?.length
    ? model.endpointTypes
    : [resolveGatewayChatRoute(provider, model)?.endpointType ?? provider.defaultChatEndpoint ?? source.endpoint]
  return endpoints.every((endpoint) => {
    if (endpoint !== source.endpoint) return false
    const rawBaseUrl = provider.endpointConfigs?.[endpoint]?.baseUrl || resolveModelListingRoute(provider)?.baseUrl
    return withoutTrailingSlash(formatServingBaseUrl(rawBaseUrl ?? '', provider, endpoint)) === listingUrl
  })
}
