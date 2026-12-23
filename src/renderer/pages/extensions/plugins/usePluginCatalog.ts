import type { TFunction } from 'i18next'
import { useCallback } from 'react'
import useSWR, { useSWRConfig } from 'swr'

import { ipcApi } from '@renderer/ipc'
import type { PluginCatalogItem } from '@shared/ipc/schemas/plugin'

export const PLUGIN_CATALOG_SWR_KEY = 'plugins:catalog'
export const EMPTY_PLUGIN_CATALOG: readonly PluginCatalogItem[] = []

const builtinNameKeys: Readonly<Record<string, string>> = {
  'builtin.app': 'settings.plugins.names.builtin.app',
  'builtin.browser': 'settings.plugins.names.builtin.browser',
  'builtin.code-mate': 'settings.plugins.names.builtin.code-mate',
  'builtin.computer-use': 'settings.plugins.names.builtin.computer-use',
  'builtin.extensions': 'settings.plugins.names.builtin.extensions',
  'builtin.files': 'settings.plugins.names.builtin.files',
  'builtin.gen-ui': 'settings.plugins.names.builtin.gen-ui',
  'builtin.image-generation': 'settings.plugins.names.builtin.image-generation',
  'builtin.knowledge': 'settings.plugins.names.builtin.knowledge',
  'builtin.schedules': 'settings.plugins.names.builtin.schedules',
  'builtin.web-search': 'settings.plugins.names.builtin.web-search',
  'builtin.workspace': 'settings.plugins.names.builtin.workspace'
}

export function getPluginDisplayName(item: PluginCatalogItem, t: TFunction): string {
  const defaultValue = item.display?.displayName ?? item.id
  const key = item.builtin && builtinNameKeys[item.id]
  return key ? t(key, { defaultValue }) : defaultValue
}

async function fetchPluginCatalog(): Promise<readonly PluginCatalogItem[]> {
  const list = await ipcApi.request('plugin.catalog')
  return Array.isArray(list) ? list : []
}

function upsertPluginItem(
  prev: readonly PluginCatalogItem[] | undefined,
  item: PluginCatalogItem
): readonly PluginCatalogItem[] {
  if (!prev) return [item]
  return prev.some((existing) => existing.id === item.id)
    ? prev.map((existing) => (existing.id === item.id ? item : existing))
    : [...prev, item]
}

function patchPluginItem(
  prev: readonly PluginCatalogItem[] | undefined,
  pluginId: string,
  patch: Partial<PluginCatalogItem>
): readonly PluginCatalogItem[] | undefined {
  return prev?.map((existing) => (existing.id === pluginId ? { ...existing, ...patch } : existing))
}

export function usePluginCatalog() {
  const { data, isLoading, mutate } = useSWR<readonly PluginCatalogItem[]>(PLUGIN_CATALOG_SWR_KEY, fetchPluginCatalog, {
    revalidateOnFocus: false,
    revalidateOnReconnect: false,
    shouldRetryOnError: false
  })

  const refresh = useCallback(() => mutate(), [mutate])

  const patchPlugin = useCallback(
    (pluginId: string, patch: Partial<PluginCatalogItem>) => {
      void mutate((prev) => patchPluginItem(prev, pluginId, patch), { revalidate: false })
    },
    [mutate]
  )

  const upsertPlugin = useCallback(
    (item: PluginCatalogItem) => {
      void mutate((prev) => upsertPluginItem(prev, item), { revalidate: false })
    },
    [mutate]
  )

  const removePlugin = useCallback(
    (pluginId: string) => {
      void mutate((prev) => (prev ? prev.filter((existing) => existing.id !== pluginId) : prev), {
        revalidate: false
      })
    },
    [mutate]
  )

  return {
    rawCatalog: data,
    catalog: data ?? EMPTY_PLUGIN_CATALOG,
    isLoading,
    refresh,
    patchPlugin,
    upsertPlugin,
    removePlugin
  }
}

export function usePluginCatalogCacheActions() {
  const { cache, mutate } = useSWRConfig()

  const getCachedPlugin = useCallback(
    (pluginId: string): PluginCatalogItem | null => {
      const cached = cache.get(PLUGIN_CATALOG_SWR_KEY)?.data as readonly PluginCatalogItem[] | undefined
      return cached?.find((item) => item.id === pluginId) ?? null
    },
    [cache]
  )

  const syncCachedPlugin = useCallback(
    (pluginId: string, item: PluginCatalogItem | null) => {
      void mutate<readonly PluginCatalogItem[]>(
        PLUGIN_CATALOG_SWR_KEY,
        (prev) => {
          if (!prev) return prev
          if (!item) return prev.filter((existing) => existing.id !== pluginId)
          return upsertPluginItem(prev, item)
        },
        { revalidate: false }
      )
    },
    [mutate]
  )

  const patchCachedPlugin = useCallback(
    (pluginId: string, patch: Partial<PluginCatalogItem>) => {
      void mutate<readonly PluginCatalogItem[]>(
        PLUGIN_CATALOG_SWR_KEY,
        (prev) => patchPluginItem(prev, pluginId, patch),
        { revalidate: false }
      )
    },
    [mutate]
  )

  return {
    getCachedPlugin,
    syncCachedPlugin,
    patchCachedPlugin
  }
}
