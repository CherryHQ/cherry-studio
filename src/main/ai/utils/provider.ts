import { isEqual } from 'es-toolkit/compat'

import { providerRegistryService } from '@data/services/ProviderRegistryService'
import { providerService } from '@data/services/ProviderService'
import { TOKEN_DANCE_APP_URL } from '@main/ai/provider/constants'
import { defaultAppHeaders, mergeHeaders } from '@main/utils/http'
import { ENDPOINT_TYPE, type EndpointType } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import { matchesPreset } from '@shared/utils/provider'
import { SystemProviderIds } from '@shared/utils/systemProviderId'
import { MASKED_VAULT_SECRET } from '@shared/utils/vault'
import { isVaultRef } from '@shared/utils/vault'

const ENDPOINT_FALLBACK_ORDER: readonly EndpointType[] = [
  ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
  ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
  ENDPOINT_TYPE.OPENAI_RESPONSES,
  ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT,
  ENDPOINT_TYPE.OLLAMA_CHAT
]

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

export function resolveProviderHeaders(provider: Provider): Record<string, string> {
  const headers = { ...provider.settings?.extraHeaders }
  if (Object.values(headers).some((value) => value.startsWith(MASKED_VAULT_SECRET) || isVaultRef(value))) {
    const projected = providerService.getByProviderId(provider.id)
    if (!isEqual(provider.endpointConfigs, projected.endpointConfigs)) {
      throw new Error('Stored provider headers cannot be used with a different endpoint')
    }
    const saved = providerService.getByProviderIdForRuntime(provider.id).settings.extraHeaders
    for (const [name, value] of Object.entries(headers)) {
      if (!value.startsWith(MASKED_VAULT_SECRET) && !isVaultRef(value)) continue
      if (isVaultRef(value) || projected.settings.extraHeaders?.[name] !== value || saved?.[name] === undefined) {
        throw new Error('Stored provider header is unavailable')
      }
      headers[name] = saved[name]
    }
  }
  return headers
}

export function getExtraHeaders(provider: Provider): Record<string, string> {
  const headers = resolveProviderHeaders(provider)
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
