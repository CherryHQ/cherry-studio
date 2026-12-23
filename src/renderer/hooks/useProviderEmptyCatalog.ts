import { useCallback, useSyncExternalStore } from 'react'

import { cacheService } from '@data/CacheService'
import type { Provider } from '@shared/data/types/provider'

export type ProviderCatalogConfigSource = Pick<
  Provider,
  'authType' | 'defaultChatEndpoint' | 'endpointConfigs' | 'settings'
>

const keyFor = (providerId: string) => `provider-catalog-empty.${providerId}`
const latestRequestTokens = new Map<string, number>()

export function getProviderCatalogConfigSignature(provider?: Partial<ProviderCatalogConfigSource>): string {
  return JSON.stringify([
    provider?.authType ?? null,
    provider?.defaultChatEndpoint ?? null,
    provider?.endpointConfigs ?? null,
    provider?.settings?.extraHeaders ?? null
  ])
}

export function beginProviderCatalogSync(providerId: string): number {
  const next = (latestRequestTokens.get(providerId) ?? 0) + 1
  latestRequestTokens.set(providerId, next)
  return next
}

export function markEmptyProviderCatalog(providerId: string, signature: string, requestToken?: number): void {
  if (requestToken !== undefined && latestRequestTokens.get(providerId) !== requestToken) return
  cacheService.setCasual<string>(keyFor(providerId), signature)
}

export function clearEmptyProviderCatalog(providerId: string, requestToken?: number): void {
  if (requestToken === undefined) {
    // A credential change or deletion also invalidates requests still in flight.
    beginProviderCatalogSync(providerId)
  } else if (latestRequestTokens.get(providerId) !== requestToken) {
    return
  }
  cacheService.deleteCasual(keyFor(providerId))
}

export function useHasEmptySyncedCatalog(providerId: string, provider?: Partial<ProviderCatalogConfigSource>): boolean {
  const key = keyFor(providerId)
  const emptySignature = useSyncExternalStore(
    useCallback((listener) => cacheService.subscribe(key, listener), [key]),
    useCallback(() => cacheService.getCasual<string>(key), [key])
  )
  return emptySignature !== undefined && emptySignature === getProviderCatalogConfigSignature(provider)
}
