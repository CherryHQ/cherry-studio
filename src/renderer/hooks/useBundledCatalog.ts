import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import useSWR, { unstable_serialize, useSWRConfig } from 'swr'

import { useCache } from '@data/hooks/useCache'
import { loggerService } from '@logger'

const logger = loggerService.withContext('useBundledCatalog')

type BundledCatalogLoader<TItem> = (resourcesPath: string, language: string) => Promise<TItem[]>

interface UseBundledCatalogOptions<TItem> {
  catalog: string
  enabled?: boolean
  keepSubscribed?: boolean
  load: BundledCatalogLoader<TItem>
}

const EMPTY_ITEMS: never[] = []

export function useBundledCatalog<TItem>({
  catalog,
  enabled = true,
  keepSubscribed = false,
  load
}: UseBundledCatalogOptions<TItem>) {
  const { i18n } = useTranslation()
  const language = i18n?.resolvedLanguage ?? i18n?.language ?? 'en-US'
  const [resourcesPath] = useCache('app.path.resources')
  const { cache } = useSWRConfig()
  const loadRef = useRef(load)
  loadRef.current = load

  useEffect(() => {
    if (enabled && !resourcesPath) {
      logger.warn('Bundled catalog resources path is not ready', { catalog })
    }
  }, [catalog, enabled, resourcesPath])

  const catalogKey = resourcesPath ? (['bundled-catalog', catalog, resourcesPath, language] as const) : null
  const serializedCatalogKey = catalogKey ? unstable_serialize(catalogKey) : null
  const [subscribedKey, setSubscribedKey] = useState<string | null>(() => (enabled ? serializedCatalogKey : null))
  // Opt-in consumers keep receiving in-flight results while disabled without starting a new key.
  const activeKey = enabled || (keepSubscribed && subscribedKey === serializedCatalogKey) ? serializedCatalogKey : null
  if (activeKey !== subscribedKey) {
    setSubscribedKey(activeKey)
  }

  const swrKey = activeKey ? catalogKey : null
  const {
    data,
    error,
    isLoading: swrIsLoading,
    mutate
  } = useSWR<TItem[], Error>(
    swrKey,
    async ([, nextCatalog, nextResourcesPath, nextLanguage]: readonly [string, string, string, string]) => {
      try {
        return await loadRef.current(nextResourcesPath, nextLanguage)
      } catch (err) {
        logger.error('Failed to load bundled catalog', { catalog: nextCatalog, error: err })
        throw err instanceof Error ? err : new Error(String(err))
      }
    },
    {
      revalidateIfStale: false,
      revalidateOnFocus: false,
      revalidateOnReconnect: false,
      shouldRetryOnError: false
    }
  )

  const retry = useCallback(() => {
    void mutate()
  }, [mutate])

  // A disabled mount can still reuse a catalog loaded by another subscriber.
  const cachedItems =
    !swrKey && serializedCatalogKey ? (cache.get(serializedCatalogKey)?.data as TItem[] | undefined) : undefined
  const resolvedItems = swrKey ? data : cachedItems

  return {
    error: error ?? null,
    retry,
    isLoading: (enabled && !resourcesPath) || swrIsLoading,
    isLoaded: resolvedItems !== undefined,
    items: resolvedItems ?? EMPTY_ITEMS
  }
}
