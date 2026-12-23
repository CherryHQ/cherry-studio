import type { TFunction } from 'i18next'
import {
  Activity,
  Blocks,
  BookOpen,
  CalendarClock,
  CodeXml,
  Files,
  FolderOpen,
  GitBranch,
  Github,
  Globe,
  Image,
  LayoutTemplate,
  Monitor,
  PanelsTopLeft,
  type LucideIcon
} from 'lucide-react'
import { useCallback } from 'react'
import useSWR, { useSWRConfig } from 'swr'

import type { PluginIconDescriptor } from '@cherrystudio/plugin-sdk/ui'
import { ipcApi } from '@renderer/ipc'
import type { PluginCatalogItem } from '@shared/ipc/schemas/plugin'

export const PLUGIN_CATALOG_SWR_KEY = 'plugins:catalog'
export const EMPTY_PLUGIN_CATALOG: readonly PluginCatalogItem[] = []

const builtinPlugins: Readonly<Record<string, { nameKey: string; icon: LucideIcon }>> = {
  'builtin.app': { nameKey: 'settings.plugins.names.builtin.app', icon: Activity },
  'builtin.browser': { nameKey: 'settings.plugins.names.builtin.browser', icon: PanelsTopLeft },
  'builtin.code-mate': { nameKey: 'settings.plugins.names.builtin.code-mate', icon: CodeXml },
  'builtin.computer-use': { nameKey: 'settings.plugins.names.builtin.computer-use', icon: Monitor },
  'builtin.extensions': { nameKey: 'settings.plugins.names.builtin.extensions', icon: Blocks },
  'builtin.files': { nameKey: 'settings.plugins.names.builtin.files', icon: Files },
  'builtin.gen-ui': { nameKey: 'settings.plugins.names.builtin.gen-ui', icon: LayoutTemplate },
  'builtin.image-generation': { nameKey: 'settings.plugins.names.builtin.image-generation', icon: Image },
  'builtin.knowledge': { nameKey: 'settings.plugins.names.builtin.knowledge', icon: BookOpen },
  'builtin.schedules': { nameKey: 'settings.plugins.names.builtin.schedules', icon: CalendarClock },
  'builtin.web-search': { nameKey: 'settings.plugins.names.builtin.web-search', icon: Globe },
  'builtin.workspace': { nameKey: 'settings.plugins.names.builtin.workspace', icon: FolderOpen }
}

export function getPluginSettingsIcon(
  item: PluginCatalogItem | null,
  registered?: PluginIconDescriptor
): PluginIconDescriptor {
  if (!item?.builtin) return registered ?? {}
  if (item.id === 'builtin.vcs') return { icon: GitBranch }
  if (item.id === 'builtin.github') return { icon: Github }
  return registered ?? { icon: builtinPlugins[item.id]?.icon }
}

export function getPluginDisplayName(item: PluginCatalogItem, t: TFunction): string {
  const defaultValue = item.display?.displayName ?? item.id
  const key = item.builtin && builtinPlugins[item.id]?.nameKey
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
