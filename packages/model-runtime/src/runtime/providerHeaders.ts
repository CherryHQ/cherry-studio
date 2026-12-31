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
  provider: Pick<RuntimeProvider, 'endpointConfigs' | 'defaultChatEndpoint'> &
    Partial<Pick<RuntimeProvider, 'id' | 'presetProviderId'>>,
  preferredEndpoint?: EndpointType | null
): string {
  const configs = provider.endpointConfigs
  if (!configs) return ''

  if (preferredEndpoint && configs[preferredEndpoint]?.baseUrl) {
    return configs[preferredEndpoint].baseUrl
  }

  // BigModel serves image generation on its OpenAI-compatible host even when chat uses Anthropic.
  if (
    preferredEndpoint === ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION &&
    provider.id !== undefined &&
    matchesPreset({ id: provider.id, presetProviderId: provider.presetProviderId }, SystemProviderIds.zhipu)
  ) {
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

  for (const config of Object.values(configs)) {
    if (config?.baseUrl) return config.baseUrl
  }
  return ''
}

export function getExtraHeaders(
  provider: Pick<RuntimeProvider, 'id' | 'presetProviderId' | 'settings'>,
  resolvedExtraHeaders?: Record<string, string>
): Record<string, string> {
  const headers = { ...(resolvedExtraHeaders ?? provider.settings?.extraHeaders) }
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
    readonly extraHeaders?: Record<string, string>
  } = {}
): Record<string, string> {
  const apiKey = options.apiKey
  return mergeHeaders(
    getProviderAppHeaders(provider, options.isCanonicalProvider, options.appHeaders),
    apiKey ? { Authorization: `Bearer ${apiKey}`, 'X-Api-Key': apiKey } : undefined,
    getExtraHeaders(provider, options.extraHeaders)
  )
}

export function buildHeadersWithoutCredentials(
  provider: HeaderProvider,
  options: {
    readonly isCanonicalProvider?: (id: string) => boolean
    readonly appHeaders?: Record<string, string>
    readonly extraHeaders?: Record<string, string>
  } = {}
): Record<string, string> {
  return mergeHeaders(
    getProviderAppHeaders(provider, options.isCanonicalProvider, options.appHeaders),
    getExtraHeaders(provider, options.extraHeaders)
  )
}

const SUPPORTED_ROUTED_ENDPOINTS = [
  'chat/completions',
  'responses',
  'messages',
  'generateContent',
  'streamGenerateContent',
  'images/generations',
  'images/edits',
  'predict'
] as const

const ENDPOINT_TYPE_ROUTED_SUFFIXES: Partial<Record<EndpointType, readonly string[]>> = {
  [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: ['chat/completions'],
  [ENDPOINT_TYPE.OPENAI_RESPONSES]: ['responses'],
  [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: ['messages'],
  [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]: ['images/generations', 'images/edits'],
  [ENDPOINT_TYPE.OPENAI_IMAGE_EDIT]: ['images/edits'],
  [ENDPOINT_TYPE.OPENAI_EMBEDDINGS]: ['embeddings']
}

const GOOGLE_MODEL_OPERATION_PATTERN = /\/models\/[^/]+:(streamGenerateContent|generateContent)$/

export function routeToEndpoint(apiHost: string, endpointType?: EndpointType): { baseURL: string; endpoint: string } {
  const trimmedHost = (apiHost || '').trim()
  if (!trimmedHost.endsWith('#')) {
    return { baseURL: trimmedHost.replace(/\/+$/, ''), endpoint: '' }
  }
  const host = trimmedHost.slice(0, -1).replace(/\/+$/, '')
  const schemeIndex = host.indexOf('://')
  const pathStart = schemeIndex >= 0 ? host.indexOf('/', schemeIndex + 3) : host.indexOf('/')
  if (pathStart < 0) {
    return { baseURL: host, endpoint: '' }
  }
  const originPrefix = host.slice(0, pathStart)
  const pathname = host.slice(pathStart)

  if (endpointType === ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT) {
    const googleMatch = GOOGLE_MODEL_OPERATION_PATTERN.exec(pathname)
    if (!googleMatch) {
      return { baseURL: host, endpoint: '' }
    }
    const basePath = pathname.slice(0, googleMatch.index).replace(/\/+$/, '')
    return { baseURL: `${originPrefix}${basePath}`, endpoint: googleMatch[1] }
  }

  const candidates = endpointType ? ENDPOINT_TYPE_ROUTED_SUFFIXES[endpointType] : SUPPORTED_ROUTED_ENDPOINTS
  if (!candidates?.length) {
    return { baseURL: host, endpoint: '' }
  }
  const endpointMatch = candidates.find((ep) => pathname.endsWith(`/${ep}`) || pathname.endsWith(`:${ep}`))
  if (!endpointMatch) {
    return { baseURL: host, endpoint: '' }
  }
  const basePath = pathname
    .slice(0, pathname.length - endpointMatch.length)
    .replace(/\/+$/, '')
    .replace(/:$/, '')
  return { baseURL: `${originPrefix}${basePath}`, endpoint: endpointMatch }
}
