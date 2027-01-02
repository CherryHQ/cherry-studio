import { getProviderLabelKey } from '@renderer/i18n/label'
import i18n from '@renderer/i18n/resolver'
import { matchesSearchText } from '@renderer/utils/pinyin'
import { ENDPOINT_TYPE, type EndpointType } from '@shared/data/types/model'
import type { EndpointConfig, Provider } from '@shared/data/types/provider'
import { isLoginBasedProvider } from '@shared/utils/provider'

export function isCanonicalPresetProvider(provider: Provider): boolean {
  return provider.presetProviderId != null && provider.id === provider.presetProviderId
}

/**
 * Canonical presets that can safely create an independent, URL-based instance
 * through the generic duplicate form. Login-only, global-token, local-server,
 * and cloud-account presets need their provider-specific setup instead.
 */
export function isProviderPresetInstanceSource(provider: Provider): boolean {
  if (!isCanonicalPresetProvider(provider) || isLoginBasedProvider(provider) || provider.id === 'copilot') {
    return false
  }

  if (provider.authType !== 'api-key' && provider.authType !== 'iam-azure') {
    return false
  }

  const endpoint = provider.defaultChatEndpoint
  if (endpoint != null) {
    return provider.endpointConfigs?.[endpoint] != null
  }

  return (
    provider.presetProviderId === 'new-api' && provider.endpointConfigs?.[ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS] != null
  )
}

export function getFancyProviderName(provider: Provider): string {
  if (isCanonicalPresetProvider(provider)) {
    const presetProviderId = provider.presetProviderId
    if (presetProviderId) {
      return i18n.t(getProviderLabelKey(presetProviderId))
    }
  }

  return provider.name
}

export function getProviderSearchString(provider: Provider): string {
  if (isCanonicalPresetProvider(provider)) {
    const presetProviderId = provider.presetProviderId
    if (presetProviderId) {
      return `${i18n.t(getProviderLabelKey(presetProviderId))} ${provider.id}`
    }
  }

  return `${provider.id} ${provider.name}`
}

export function matchKeywordsInProvider(keywords: string[], provider: Provider, extraSearchString?: string): boolean {
  if (keywords.length === 0) return true
  const base = getProviderSearchString(provider)
  const searchStr = (extraSearchString ? `${base} ${extraSearchString}` : base).toLowerCase()
  return keywords.every((kw) => matchesSearchText(searchStr, kw))
}

/**
 * Replace endpoint URL hostnames, preserving paths and endpoint metadata.
 * When supplied, sourceOrigin limits the replacement to URLs on that origin.
 */
export function replaceEndpointConfigDomain(
  endpointConfigs: Partial<Record<EndpointType, EndpointConfig>> | undefined,
  newDomain: string,
  sourceOrigin?: string
): Partial<Record<EndpointType, EndpointConfig>> {
  if (!endpointConfigs) return {}
  const result: Partial<Record<EndpointType, EndpointConfig>> = {}
  for (const [key, config] of Object.entries(endpointConfigs)) {
    if (!config) continue
    const ep = key as EndpointType
    const baseUrl = config.baseUrl
    if (!baseUrl) {
      result[ep] = config
      continue
    }
    try {
      const parsed = new URL(baseUrl)
      if (sourceOrigin !== undefined && parsed.origin !== sourceOrigin) {
        result[ep] = config
        continue
      }
      parsed.hostname = newDomain
      result[ep] = { ...config, baseUrl: parsed.toString().replace(/\/$/, '') }
    } catch {
      result[ep] = config
    }
  }
  return result
}
