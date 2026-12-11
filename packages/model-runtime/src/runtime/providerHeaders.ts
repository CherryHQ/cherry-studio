import { ENDPOINT_TYPE, type EndpointType } from '../types/model'
import type { RuntimeProvider } from '../types/provider'
import { matchesPreset } from '../types/providerPredicates'
import { SystemProviderIds } from '../types/systemProviderId'
import { TOKEN_DANCE_APP_URL } from '../wire/constants'
import { defaultAppHeaders, mergeHeaders } from '../wire/http'

const ENDPOINT_FALLBACK_ORDER: readonly EndpointType[] = [
  ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
  ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
  ENDPOINT_TYPE.OPENAI_RESPONSES,
  ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT,
  ENDPOINT_TYPE.OLLAMA_CHAT
]

type HeaderProvider = Pick<
  RuntimeProvider,
  'id' | 'presetProviderId' | 'endpointConfigs' | 'defaultChatEndpoint' | 'settings'
>

export function getBaseUrl(
  provider: Pick<RuntimeProvider, 'endpointConfigs' | 'defaultChatEndpoint'>,
  preferredEndpoint?: EndpointType | null
): string {
  const configs = provider.endpointConfigs
  if (!configs) return ''

  if (preferredEndpoint && configs[preferredEndpoint]?.baseUrl) {
    return configs[preferredEndpoint].baseUrl
  }

  const ep = provider.defaultChatEndpoint
  if (ep && configs[ep]?.baseUrl) {
    return configs[ep].baseUrl
  }

  for (const candidate of ENDPOINT_FALLBACK_ORDER) {
    if (configs[candidate]?.baseUrl) return configs[candidate].baseUrl
  }

  for (const config of Object.values(configs)) {
    if (config?.baseUrl) return config.baseUrl
  }
  return ''
}

export function getExtraHeaders(
  provider: Pick<RuntimeProvider, 'id' | 'presetProviderId' | 'settings'>
): Record<string, string> {
  const headers = { ...provider.settings?.extraHeaders }
  const isTokenDance = matchesPreset(provider, SystemProviderIds.tokendance)
  const isRadeonCloud = matchesPreset(provider, SystemProviderIds['radeon-cloud'])
  const isPerplexity = matchesPreset(provider, SystemProviderIds.perplexity)
  const hasPerplexityIntegration = Object.keys(headers).some((name) => name.toLowerCase() === 'x-pplx-integration')

  for (const name of Object.keys(headers)) {
    const normalizedName = name.toLowerCase()
    if ((isTokenDance && normalizedName === 'x-app-url') || (isRadeonCloud && normalizedName === 'x-source')) {
      delete headers[name]
    }
  }
  return {
    ...(isPerplexity && !hasPerplexityIntegration ? { 'X-Pplx-Integration': 'cherry-studio' } : {}),
    ...headers,
    ...(isTokenDance ? { 'X-App-URL': TOKEN_DANCE_APP_URL } : {}),
    ...(isRadeonCloud ? { 'X-Source': 'cherry-studio' } : {})
  }
}

export function getProviderAppHeaders(
  provider: Pick<RuntimeProvider, 'id' | 'presetProviderId'>,
  isCanonicalProviderFn?: (id: string) => boolean,
  appHeaders: Record<string, string> = defaultAppHeaders()
): Record<string, string> {
  if (!provider.presetProviderId) return {}

  const isCanonicalProvider =
    provider.id === provider.presetProviderId || (isCanonicalProviderFn?.(provider.id) ?? false)
  return isCanonicalProvider ? appHeaders : {}
}

export function buildDefaultHeaders(
  provider: HeaderProvider,
  options: {
    readonly apiKey?: string
    readonly isCanonicalProvider?: (id: string) => boolean
    readonly appHeaders?: Record<string, string>
  } = {}
): Record<string, string> {
  const apiKey = options.apiKey
  return mergeHeaders(
    getProviderAppHeaders(provider, options.isCanonicalProvider, options.appHeaders),
    apiKey ? { Authorization: `Bearer ${apiKey}`, 'X-Api-Key': apiKey } : undefined,
    getExtraHeaders(provider)
  )
}

export function buildHeadersWithoutCredentials(
  provider: HeaderProvider,
  options: {
    readonly isCanonicalProvider?: (id: string) => boolean
    readonly appHeaders?: Record<string, string>
  } = {}
): Record<string, string> {
  return mergeHeaders(
    getProviderAppHeaders(provider, options.isCanonicalProvider, options.appHeaders),
    getExtraHeaders(provider)
  )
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
