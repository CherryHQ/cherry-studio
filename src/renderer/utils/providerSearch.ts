import { getProviderLabelKey } from '@renderer/i18n/label'
import i18n from '@renderer/i18n/resolver'
import { matchesSearchText } from '@renderer/utils/pinyin'
import { getProviderSearchAliases } from '@renderer/utils/providerAliases'
import type { Provider } from '@shared/data/types/provider'

/** Lowercase, NFKC, separator-free form used for the provider search fallback pass. */
export function normalizeProviderSearchText(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '')
}

export function splitProviderQuery(query: string): string[] {
  return query.toLowerCase().split(/\s+/).filter(Boolean)
}

export function matchesProviderKeywords(searchText: string, keywords: readonly string[]): boolean {
  if (keywords.length === 0) return true

  let normalizedSearchText: string | undefined
  let hasNonEmptyKeyword = false
  let hasSubstantiveKeyword = false
  // Punctuation-only tokens are separators inside a query, but never match on their own.
  const matches = keywords.every((keyword) => {
    if (keyword === '') return true
    hasNonEmptyKeyword = true
    const normalizedKeyword = normalizeProviderSearchText(keyword)
    if (!normalizedKeyword) return true
    hasSubstantiveKeyword = true
    if (matchesSearchText(searchText, keyword)) return true
    normalizedSearchText ??= normalizeProviderSearchText(searchText)
    return normalizedSearchText.includes(normalizedKeyword)
  })

  return matches && (!hasNonEmptyKeyword || hasSubstantiveKeyword)
}

/** Strict-match one provider haystack; `''` matches, whitespace/punctuation-only does not. */
export function matchesProviderSearchText(searchText: string, keyword: string): boolean {
  if (keyword === '') return true
  return matchesProviderKeywords(searchText, [keyword])
}

export function matchesProviderQuery(searchText: string, query: string): boolean {
  return matchesProviderKeywords(searchText, splitProviderQuery(query))
}

export function isCanonicalPresetProvider(provider: Provider): boolean {
  return provider.presetProviderId != null && provider.id === provider.presetProviderId
}

export function getProviderSearchString(provider: Provider): string {
  const aliases = getProviderSearchAliases(provider)
  if (isCanonicalPresetProvider(provider)) {
    const presetProviderId = provider.presetProviderId
    if (presetProviderId) {
      return [i18n.t(getProviderLabelKey(presetProviderId)), provider.id, provider.name, ...aliases]
        .filter(Boolean)
        .join(' ')
    }
  }

  return [provider.id, provider.name, ...aliases].filter(Boolean).join(' ')
}

export function matchKeywordsInProvider(keywords: string[], provider: Provider, extraSearchString?: string): boolean {
  if (keywords.length === 0) return true
  const base = getProviderSearchString(provider)
  const searchStr = (extraSearchString ? `${base} ${extraSearchString}` : base).toLowerCase()
  return matchesProviderKeywords(searchStr, keywords)
}

export function matchPresetInstanceSearch(search: string, source: Provider): boolean {
  return matchKeywordsInProvider(splitProviderQuery(search), source, source.name)
}
