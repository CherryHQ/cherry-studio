import type { ReactElement, ReactNode } from 'react'
import { useEffect, useMemo } from 'react'
import { SWRConfig, useSWRConfig } from 'swr'

import {
  BoundedSwrCache,
  type BoundedSwrCacheOptions,
  createBoundedSwrRetentionMiddleware,
  registerRootDataApiSwrTarget
} from '@data/BoundedSwrCache'

function RootSwrInvalidationBridge(): null {
  const { cache, mutate } = useSWRConfig()

  useEffect(() => {
    return registerRootDataApiSwrTarget({ cache, mutate })
  }, [cache, mutate])

  return null
}

export interface DataApiSwrProviderProps extends BoundedSwrCacheOptions {
  children: ReactNode
}

/**
 * Root SWR provider for renderer windows: backs SWR with a bounded LRU cache for
 * inactive entries and bridges non-React `invalidateDataApiCache` calls to it.
 */
export function DataApiSwrProvider({ children, maxInactiveEntries }: DataApiSwrProviderProps): ReactElement {
  const swrValue = useMemo(() => {
    const cache = new BoundedSwrCache({ maxInactiveEntries })
    return {
      provider: () => cache,
      use: [createBoundedSwrRetentionMiddleware(cache)]
    }
  }, [maxInactiveEntries])

  return (
    <SWRConfig value={swrValue}>
      <RootSwrInvalidationBridge />
      {children}
    </SWRConfig>
  )
}
