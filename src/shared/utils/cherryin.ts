import type { Provider } from '@shared/data/types/provider'

import { getProviderHostTopology } from './providerTopology'

/**
 * Single source of truth for CherryIN hosts. The settings dropdown, the
 * main-process OAuth allowlist, token refresh, balance/profile calls and
 * console links all derive from these lists so they cannot drift apart
 * (#26842).
 */

/** Host used when the provider stores no endpoint host (registry default). */
export const CHERRYIN_DEFAULT_HOST = 'https://open.cherryin.net'

/**
 * Every host the main process will talk to. `.cc` is legacy: it is no longer
 * offered in the UI, but configs stored with it must keep working.
 */
export const CHERRYIN_ALLOWED_HOSTS = [
  CHERRYIN_DEFAULT_HOST,
  'https://open.cherryin.ai',
  'https://open.cherryin.cc'
] as const

/** Hosts the settings dropdown offers. Must stay a subset of the allowlist. */
export const CHERRYIN_OFFERED_HOSTS = ['https://open.cherryin.net', 'https://open.cherryin.ai'] as const

export const CHERRYIN_ALLOWED_HOSTNAMES: readonly string[] = CHERRYIN_ALLOWED_HOSTS.map(
  (host) => new URL(host).hostname
)

export const CHERRYIN_OFFERED_HOSTNAMES: readonly string[] = CHERRYIN_OFFERED_HOSTS.map(
  (host) => new URL(host).hostname
)

export function isCherryInAllowedHost(host: string): boolean {
  return (CHERRYIN_ALLOWED_HOSTS as readonly string[]).includes(host)
}

/**
 * The host OAuth/balance/console calls must use for this provider: the stored
 * primary endpoint's hostname when it is an allowlisted CherryIN host,
 * otherwise the default. Matching is by hostname (not full origin) and accepts
 * either `http:` or `https:` because the settings dropdown replaces only the
 * hostname of the stored endpoint — a leftover port
 * (e.g. `https://open.cherryin.ai:8443/v1` after switching from a custom
 * gateway) or an `http://` scheme carried over from a custom gateway
 * (`http://open.cherryin.ai/v1`) must still resolve to the selected official
 * host the dropdown displays. The matched host is returned in its canonical
 * form (HTTPS, port-less), so a plain-HTTP stored endpoint is upgraded to the
 * official HTTPS host rather than silently resolving to the default.
 * Custom (e.g. enterprise) endpoint hosts are not OAuth servers, so they
 * fall back instead of being rejected downstream.
 */
export function getCherryInApiHost(provider: Provider | undefined | null): string {
  const primaryBaseUrl = getProviderHostTopology(provider ?? undefined).primaryBaseUrl
  if (primaryBaseUrl) {
    try {
      const url = new URL(primaryBaseUrl)
      if (url.protocol === 'https:' || url.protocol === 'http:') {
        const allowedIndex = CHERRYIN_ALLOWED_HOSTNAMES.indexOf(url.hostname)
        if (allowedIndex >= 0) return CHERRYIN_ALLOWED_HOSTS[allowedIndex]
      }
    } catch {
      // Unparseable stored URL — fall through to the default host.
    }
  }
  return CHERRYIN_DEFAULT_HOST
}
