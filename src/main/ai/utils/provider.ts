import { providerRegistryService } from '@data/services/ProviderRegistryService'
import { providerService } from '@data/services/ProviderService'
import { TOKEN_DANCE_APP_URL } from '@main/ai/provider/constants'
import { defaultAppHeaders, mergeHeaders } from '@main/utils/http'
import { ENDPOINT_TYPE, endpointImpliedCapability, type EndpointType } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import { matchesPreset } from '@shared/utils/provider'
import { SystemProviderIds } from '@shared/utils/systemProviderId'
import { isHttpUrl } from '@shared/utils/url'

const ENDPOINT_FALLBACK_ORDER: readonly EndpointType[] = [
  ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
  ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
  ENDPOINT_TYPE.OPENAI_RESPONSES,
  ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT,
  ENDPOINT_TYPE.OLLAMA_CHAT
]

export const XIUAI_CHAT_ENDPOINTS: readonly EndpointType[] = [
  ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
  ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
  ENDPOINT_TYPE.OPENAI_RESPONSES,
  ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT
]

// A cleared default must not send the instance's credentials to an inherited host.
export function getXiuaiEndpointScope(provider: Provider) {
  if (!matchesPreset(provider, SystemProviderIds.xiuai)) return undefined
  const { defaultChatEndpoint, endpointConfigs } = provider
  const endpoint = defaultChatEndpoint ?? XIUAI_CHAT_ENDPOINTS.find((type) => endpointConfigs?.[type]?.baseUrl)
  const baseUrl = endpoint && endpointConfigs?.[endpoint]?.baseUrl
  if (!endpoint || !baseUrl || !isHttpUrl(baseUrl)) throw new Error('XiuAI requires an HTTP or HTTPS base URL')
  const origin = new URL(baseUrl).origin
  const accepts = (type: EndpointType) => {
    const url = endpointConfigs?.[type]?.baseUrl
    // Only media endpoints may inherit the default host without their own adapter.
    return url ? isHttpUrl(url) && new URL(url).origin === origin : !!endpointImpliedCapability(type)
  }
  if (!defaultChatEndpoint && XIUAI_CHAT_ENDPOINTS.some((type) => endpointConfigs?.[type]?.baseUrl && !accepts(type))) {
    throw new Error('XiuAI requires a default chat endpoint when hosts differ')
  }
  return { endpoint, baseUrl, accepts }
}

/**
 * Resolve base URL from provider endpoint configs.
 *
 * When `preferredEndpoint` is set (e.g. from `model.endpointTypes[0]` for relay providers),
 * its config wins over `defaultChatEndpoint` so per-model routing matches the actual request path.
 */
export function getBaseUrl(provider: Provider, preferredEndpoint?: EndpointType | null): string {
  const configs = provider.endpointConfigs
  if (!configs) return ''

  if (preferredEndpoint && configs[preferredEndpoint]?.baseUrl) {
    return configs[preferredEndpoint].baseUrl
  }

  // BigModel serves image generation on its OpenAI-compatible host even when chat uses Anthropic.
  if (preferredEndpoint === ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION && matchesPreset(provider, SystemProviderIds.zhipu)) {
    const imageHost = configs[ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]?.baseUrl
    if (imageHost) return imageHost
  }

  const ep = provider.defaultChatEndpoint
  if (ep && configs[ep]?.baseUrl) {
    return configs[ep].baseUrl
  }

  for (const candidate of ENDPOINT_FALLBACK_ORDER) {
    if (configs[candidate]?.baseUrl) return configs[candidate].baseUrl
  }

  // Last-resort: any remaining config with a baseUrl (audio / embeddings /
  // rerank / image / video endpoints).
  for (const config of Object.values(configs)) {
    if (config?.baseUrl) return config.baseUrl
  }
  return ''
}

export function getExtraHeaders(provider: Provider): Record<string, string> {
  const headers = { ...provider.settings?.extraHeaders }
  const isTokenDance = matchesPreset(provider, SystemProviderIds.tokendance)
  // AMD's hosted services (China region and global Token Lab) attribute Cherry traffic via X-Source.
  const isAmdSource =
    matchesPreset(provider, SystemProviderIds['radeon-cloud']) ||
    matchesPreset(provider, SystemProviderIds['amd-tokenlab'])
  const isPerplexity = matchesPreset(provider, SystemProviderIds.perplexity)
  const hasPerplexityIntegration = Object.keys(headers).some((name) => name.toLowerCase() === 'x-pplx-integration')

  for (const name of Object.keys(headers)) {
    const normalizedName = name.toLowerCase()
    if ((isTokenDance && normalizedName === 'x-app-url') || (isAmdSource && normalizedName === 'x-source')) {
      delete headers[name]
    }
  }
  return {
    ...(isPerplexity && !hasPerplexityIntegration ? { 'X-Pplx-Integration': 'cherry-studio' } : {}),
    ...headers,
    ...(isTokenDance ? { 'X-App-URL': TOKEN_DANCE_APP_URL } : {}),
    ...(isAmdSource ? { 'X-Source': 'cherry-studio' } : {})
  }
}

/**
 * Canonical bundled and managed providers retain Cherry's existing app
 * attribution. User-created providers can point at arbitrary hosts, where
 * these browser-style headers may be rejected as CSRF metadata. Keep explicit
 * user headers separate so a custom provider can still opt in through
 * `settings.extraHeaders`.
 */
export function getProviderAppHeaders(provider: Provider): Record<string, string> {
  if (!provider.presetProviderId) return {}

  const isCanonicalProvider =
    provider.id === provider.presetProviderId || providerRegistryService.isRegistryProvider(provider.id)
  return isCanonicalProvider ? defaultAppHeaders() : {}
}

export function defaultHeaders(provider: Provider): Record<string, string> {
  const apiKey = providerService.getRotatedApiKey(provider.id)
  return mergeHeaders(
    getProviderAppHeaders(provider),
    apiKey ? { Authorization: `Bearer ${apiKey}`, 'X-Api-Key': apiKey } : undefined,
    getExtraHeaders(provider)
  )
}

/**
 * App defaults plus the user's extra headers, never the stored API key: for a
 * provider that authenticates with nothing, where sending the key would hand a
 * credential to whatever host the base URL points at.
 */
export function headersWithoutCredentials(provider: Provider): Record<string, string> {
  return mergeHeaders(getProviderAppHeaders(provider), getExtraHeaders(provider))
}

export function routeToEndpoint(apiHost: string): { baseURL: string; endpoint: string } {
  const trimmedHost = (apiHost || '').trim()
  if (!trimmedHost.endsWith('#')) {
    return { baseURL: trimmedHost.replace(/\/+$/, ''), endpoint: '' }
  }
  const host = trimmedHost.slice(0, -1)
  const SUPPORTED_ENDPOINTS = [
    'chat/completions',
    'responses',
    'messages',
    'generateContent',
    'streamGenerateContent',
    'images/generations',
    'images/edits',
    'predict'
  ]
  const endpointMatch = SUPPORTED_ENDPOINTS.find((ep) => host.endsWith(ep))
  if (!endpointMatch) {
    return { baseURL: host.replace(/\/+$/, ''), endpoint: '' }
  }
  const baseSegment = host.slice(0, host.length - endpointMatch.length)
  const baseURL = baseSegment.replace(/\/+$/, '').replace(/:$/, '')
  return { baseURL, endpoint: endpointMatch }
}
