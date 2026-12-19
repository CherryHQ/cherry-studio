import type {
  ChatAccountLinkRule,
  ChatProviderSnapshot,
  MatchedVoiceAccount,
  VoiceRegion,
  VoiceVendorDescriptor
} from '../contracts/vendors'
import { listVoiceVendors } from './vendors'

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])

function parseSafeBaseUrl(rawBaseUrl: string): URL | null {
  const trimmed = rawBaseUrl.trim()
  if (!trimmed) return null
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return null
  }
  const hostname = parsed.hostname.toLowerCase()
  if (parsed.protocol === 'https:') {
    return parsed
  }
  if (parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(hostname)) {
    return parsed
  }
  return null
}

function normalizeUrlString(url: URL): string {
  return url.toString().replace(/\/+$/, '')
}

function isLoopbackUrl(url: URL): boolean {
  return LOOPBACK_HOSTS.has(url.hostname.toLowerCase())
}

function matchesRule(provider: ChatProviderSnapshot, parsedUrl: URL | null, rule: ChatAccountLinkRule): boolean {
  const presetId = (provider.presetProviderId ?? provider.id).trim().toLowerCase()
  if (rule.presetProviderIds?.some((candidate) => candidate.toLowerCase() === presetId)) {
    return true
  }
  if (!parsedUrl || !rule.hosts?.length) {
    return false
  }
  const host = parsedUrl.hostname.toLowerCase()
  const hostMatched = rule.hosts.some((candidate) => candidate.toLowerCase() === host)
  if (!hostMatched) {
    return false
  }
  if (!rule.pathPrefixes?.length) {
    return true
  }
  return rule.pathPrefixes.some((prefix) => parsedUrl.pathname.startsWith(prefix))
}

function matchVendorRule(
  provider: ChatProviderSnapshot,
  parsedUrl: URL | null,
  vendor: VoiceVendorDescriptor
): ChatAccountLinkRule | null {
  for (const rule of vendor.chatAccountLinks) {
    if (matchesRule(provider, parsedUrl, rule)) {
      return rule
    }
  }
  return null
}

function resolveRegion(
  vendor: VoiceVendorDescriptor,
  rule: ChatAccountLinkRule,
  parsedUrl: URL | null
): VoiceRegion | undefined {
  if (rule.region) return rule.region
  if (!parsedUrl || !vendor.regionalBaseUrls) return undefined
  const host = parsedUrl.hostname.toLowerCase()
  for (const [region, regionalUrl] of Object.entries(vendor.regionalBaseUrls)) {
    try {
      if (regionalUrl && new URL(regionalUrl).hostname.toLowerCase() === host) {
        return region as VoiceRegion
      }
    } catch {
      // Ignore invalid regional URL entry.
    }
  }
  return undefined
}

/**
 * Matches configured chat providers to voice capabilities without duplicating API keys.
 */
export function matchChatProvidersToVoiceVendors(providers: readonly ChatProviderSnapshot[]): MatchedVoiceAccount[] {
  const vendors = listVoiceVendors()
  const matched: MatchedVoiceAccount[] = []
  const seen = new Set<string>()

  for (const provider of providers) {
    if (!provider.isEnabled) continue

    const rawBaseUrl = provider.baseUrl.trim()
    const parsedUrl = rawBaseUrl ? parseSafeBaseUrl(rawBaseUrl) : null
    if (rawBaseUrl && !parsedUrl) continue
    const hasLoopbackBase = parsedUrl !== null && isLoopbackUrl(parsedUrl)
    if (!provider.hasApiKey && !hasLoopbackBase) continue

    for (const vendor of vendors) {
      const rule = matchVendorRule(provider, parsedUrl, vendor)
      if (!rule) continue
      const region = resolveRegion(vendor, rule, parsedUrl)
      const effectiveUrl = parsedUrl
        ? normalizeUrlString(parsedUrl)
        : ((region && vendor.regionalBaseUrls?.[region]) ?? vendor.defaultBaseUrl)
      const dedupeKey = `${vendor.id}:${provider.id}`
      if (seen.has(dedupeKey)) continue
      seen.add(dedupeKey)

      matched.push({
        vendorId: vendor.id,
        source: 'chat-provider',
        providerId: provider.id,
        providerName: provider.name,
        baseUrl: effectiveUrl,
        ...(region ? { region } : {}),
        capabilities: vendor.capabilities
      })
    }
  }

  return matched
}
