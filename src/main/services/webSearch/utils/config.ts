import { providerService } from '@main/data/services/ProviderService'
import type {
  PreferenceDefaultScopeType,
  PreferenceKeyType,
  WebSearchCapability,
  WebSearchProvider,
  WebSearchProviderOverrides
} from '@shared/data/preference/preferenceTypes'
import { PRESETS_WEB_SEARCH_PROVIDERS, WEB_SEARCH_PROVIDER_PRESET_MAP } from '@shared/data/presets/webSearchProviders'
import type { WebSearchExecutionConfig, WebSearchResolvedConfig } from '@shared/data/types/webSearch'
import { normalizeWebSearchCutoffLimit } from '@shared/data/types/webSearch'
import { resolveWebSearchProvider } from '@shared/utils/webSearch'

import { WebSearchConfigError } from '../WebSearchConfigError'

export interface WebSearchPreferenceReader {
  get<K extends PreferenceKeyType>(key: K): PreferenceDefaultScopeType[K] | Promise<PreferenceDefaultScopeType[K]>
}

// searchImages has no persisted default provider: there is no chat dispatch consumer for it
// yet, so callers must always pass an explicit provider id for that capability.
const DEFAULT_PROVIDER_KEY_BY_CAPABILITY = {
  searchKeywords: 'chat.web_search.default_search_keywords_provider',
  fetchUrls: 'chat.web_search.default_fetch_urls_provider'
} as const satisfies Partial<Record<WebSearchCapability, PreferenceKeyType>>

export async function getProviderOverrides(
  preferences: WebSearchPreferenceReader
): Promise<WebSearchProviderOverrides> {
  const providerOverrides = await preferences.get('chat.web_search.provider_overrides')
  return providerOverrides || {}
}

function readZhipuApiKeys(): string[] {
  return providerService.getApiKeysForRuntime('zhipu', { enabled: true }).map(({ key }) => key)
}

export function resolveProviders(providerOverrides: WebSearchProviderOverrides): WebSearchProvider[] {
  return PRESETS_WEB_SEARCH_PROVIDERS.map(({ id }) => resolveWebSearchProvider(id, providerOverrides, readZhipuApiKeys))
}

export async function getRuntimeConfig(preferences: WebSearchPreferenceReader): Promise<WebSearchExecutionConfig> {
  const [maxResults, excludeDomains, method, cutoffLimit] = await Promise.all([
    preferences.get('chat.web_search.max_results'),
    preferences.get('chat.web_search.exclude_domains'),
    preferences.get('chat.web_search.compression.method'),
    preferences.get('chat.web_search.compression.cutoff_limit')
  ])

  return {
    maxResults: Math.max(1, maxResults),
    excludeDomains,
    compression: {
      method,
      cutoffLimit: normalizeWebSearchCutoffLimit(cutoffLimit)
    }
  }
}

export async function getResolvedConfig(preferences: WebSearchPreferenceReader): Promise<WebSearchResolvedConfig> {
  const [providerOverrides, runtime] = await Promise.all([
    getProviderOverrides(preferences),
    getRuntimeConfig(preferences)
  ])

  return {
    providers: resolveProviders(providerOverrides),
    runtime,
    providerOverrides
  }
}

export async function getProviderById<TProviderId extends WebSearchProvider['id']>(
  providerId: TProviderId,
  preferences: WebSearchPreferenceReader
): Promise<WebSearchProvider & { id: TProviderId }> {
  const providerOverrides = await getProviderOverrides(preferences)
  if (!Object.hasOwn(WEB_SEARCH_PROVIDER_PRESET_MAP, providerId)) {
    throw new WebSearchConfigError('provider_unknown', `Unknown web search provider: ${providerId}`)
  }
  return resolveWebSearchProvider(providerId, providerOverrides, readZhipuApiKeys)
}

export async function getProviderForCapability(
  requestedProviderId: WebSearchProvider['id'] | undefined,
  capability: WebSearchCapability,
  preferences: WebSearchPreferenceReader
): Promise<WebSearchProvider> {
  const defaultProviderKey = capability === 'searchImages' ? undefined : DEFAULT_PROVIDER_KEY_BY_CAPABILITY[capability]
  const providerId = requestedProviderId ?? (defaultProviderKey ? await preferences.get(defaultProviderKey) : undefined)

  if (!providerId) {
    throw new WebSearchConfigError(
      'provider_not_configured',
      `Default web search provider is not configured for capability ${capability}`
    )
  }

  const provider = await getProviderById(providerId, preferences)

  if (!provider.capabilities.some((providerCapability) => providerCapability.feature === capability)) {
    throw new WebSearchConfigError(
      'capability_unsupported',
      `Web search provider ${providerId} does not support capability ${capability}`
    )
  }

  return provider
}

/**
 * Permanent configuration failures are typed at their owning boundary so callers never infer
 * retryability from error-message text.
 */
export function isPermanentWebSearchConfigError(error: unknown): error is WebSearchConfigError {
  return error instanceof WebSearchConfigError
}
