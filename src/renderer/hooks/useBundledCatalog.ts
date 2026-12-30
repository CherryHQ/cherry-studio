import { useCallback, useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import useSWR, { unstable_serialize, useSWRConfig } from 'swr'

import { useCache } from '@data/hooks/useCache'
import { loggerService } from '@logger'

const logger = loggerService.withContext('useBundledCatalog')

type BundledCatalogLoader<TItem> = (resourcesPath: string, language: string) => Promise<TItem[]>

interface UseBundledCatalogOptions<TItem> {
  catalog: string
  enabled?: boolean
  load: BundledCatalogLoader<TItem>
}

const EMPTY_ITEMS: never[] = []

export function useBundledCatalog<TItem>({ catalog, enabled = true, load }: UseBundledCatalogOptions<TItem>) {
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
  const {
    data,
    error,
    isLoading: swrIsLoading,
    mutate
  } = useSWR<TItem[], Error>(
    enabled ? catalogKey : null,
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

  // Preserve already-cached items when a caller temporarily toggles enabled=false (e.g. tab switches).
  const cachedItems =
    !enabled && catalogKey ? (cache.get(unstable_serialize(catalogKey))?.data as TItem[] | undefined) : undefined
  const resolvedItems = enabled ? data : cachedItems

  return {
    error: error ?? null,
    retry,
    isLoading: (enabled && !resourcesPath) || swrIsLoading,
    isLoaded: resolvedItems !== undefined,
    items: resolvedItems ?? EMPTY_ITEMS
  }
}
