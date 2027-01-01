import useSWR from 'swr'

import { ipcApi } from '@renderer/ipc'
import { PRESET_PLUGIN_MARKETPLACE_ITEMS } from '@shared/data/presets/pluginMarketplace'
import type { PluginMarketplaceItem } from '@shared/types/pluginMarketplace'

const OPTIONS = {
  keepPreviousData: true,
  revalidateOnFocus: false,
  revalidateOnReconnect: false,
  shouldRetryOnError: false
} as const
// The service caches its answers for the same time.
const FRESH_MS = 5 * 60_000

/**
 * Shows the last catalog at once and replaces it when the hosted one arrives. A failed request is
 * silent: the list stays usable and the next visit asks again. Undefined only while main answers.
 */
export function usePluginMarketplaceItems(): readonly PluginMarketplaceItem[] | undefined {
  const stored = useSWR(
    'plugin.marketplace.stored',
    () => ipcApi.request('plugin.marketplace.list', { refresh: false }),
    OPTIONS
  )
  const fresh = useSWR('plugin.marketplace.fresh', () => ipcApi.request('plugin.marketplace.list', { refresh: true }), {
    ...OPTIONS,
    dedupingInterval: FRESH_MS
  })
  return fresh.data ?? stored.data ?? (stored.error ? PRESET_PLUGIN_MARKETPLACE_ITEMS : undefined)
}
