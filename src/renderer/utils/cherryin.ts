import type { Provider } from '@shared/data/types/provider'
import { getCherryInApiHost } from '@shared/utils/cherryin'
import { matchesPreset } from '@shared/utils/provider'

/**
 * Renderer-only CherryIN console URLs. The host contract itself (allowlist,
 * default, selected-host resolution) lives in `@shared/utils/cherryin`
 * because the main process consumes it too; these console-page builders are
 * only opened from renderer UI, so they stay with their consumers.
 */
export function getCherryInApiKeyUrl(apiHost: string): string {
  return `${apiHost}/console/token`
}

export function getCherryInTopupUrl(apiHost: string): string {
  return `${apiHost}/console/topup`
}

type CherryInConsoleProvider = Pick<Provider, 'id' | 'presetProviderId' | 'endpointConfigs'>

/**
 * Selected-host console links for generic provider UI (the registry ships
 * static `.ai` website URLs that ignore the host picked in settings).
 * Returns `undefined` for non-CherryIN providers so callers fall back to
 * the registry-provided website links.
 */
export function getCherryInApiKeyWebsite(provider: CherryInConsoleProvider | undefined | null): string | undefined {
  if (!provider || !matchesPreset(provider, 'cherryin')) return undefined
  return getCherryInApiKeyUrl(getCherryInApiHost(provider as unknown as Provider))
}

export function getCherryInTopupWebsite(provider: CherryInConsoleProvider | undefined | null): string | undefined {
  if (!provider || !matchesPreset(provider, 'cherryin')) return undefined
  return getCherryInTopupUrl(getCherryInApiHost(provider as unknown as Provider))
}
