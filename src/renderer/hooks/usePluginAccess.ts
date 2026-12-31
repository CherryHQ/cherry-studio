import useSWR, { useSWRConfig } from 'swr'

import { ipcApi, useIpcOn } from '@renderer/ipc'
import type { McpComponentAccess } from '@shared/data/types/mcpServer'

const PLUGIN_ACCESS_SWR_KEY_PREFIX = 'plugin.access.get:'

function pluginAccessSwrKey(pluginId: string): string {
  return `${PLUGIN_ACCESS_SWR_KEY_PREFIX}${pluginId}`
}

export function usePluginAccess(pluginId: string, enabled: boolean) {
  return useSWR<McpComponentAccess>(
    enabled ? pluginAccessSwrKey(pluginId) : null,
    () => ipcApi.request('plugin.access.get', { pluginId }),
    { revalidateOnFocus: false, shouldRetryOnError: false, dedupingInterval: 0 }
  )
}

export function usePluginAccessSync(): void {
  const { cache, mutate } = useSWRConfig()
  useIpcOn('plugin.access_changed', ({ pluginId }) => {
    // Shared tool changes can affect every plugin previously viewed in this window.
    const keys = pluginId
      ? [pluginAccessSwrKey(pluginId)]
      : [...cache.keys()].filter((key) => key.startsWith(PLUGIN_ACCESS_SWR_KEY_PREFIX))

    for (const key of keys) {
      if (cache.get(key) === undefined) continue
      const id = key.slice(PLUGIN_ACCESS_SWR_KEY_PREFIX.length)
      // An unmounted detail page has no revalidator, so populate its cache directly.
      void mutate(key, () => ipcApi.request('plugin.access.get', { pluginId: id }), {
        revalidate: false,
        throwOnError: false
      })
    }
  })
}
