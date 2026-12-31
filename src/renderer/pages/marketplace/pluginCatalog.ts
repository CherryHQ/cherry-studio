import type { TFunction } from 'i18next'

import { getBuiltInMcpServerDescriptionLabelKey } from '@renderer/i18n/label'
import { getPluginMarketplaceServerNames, isPluginMarketplaceServer } from '@shared/data/presets/pluginMarketplace'
import type { McpServer } from '@shared/data/types/mcpServer'
import type { OfficialPluginRelease, PluginCatalogItem } from '@shared/ipc/schemas/plugin'
import type { PluginMarketplaceItem } from '@shared/types/pluginMarketplace'
import { hasPluginText, localizePluginText } from '@shared/utils/pluginMarketplace'

export type PluginSort = 'popular' | 'name'

export interface PluginMarketEntry {
  readonly id: string
  readonly item: PluginMarketplaceItem
  readonly name: string
  /** One line for the list. */
  readonly summary: string
  /** Full text for the detail dialog. */
  readonly description: string
  /** Signed package behind an official plugin; absent until the signed catalog has loaded. */
  readonly release?: OfficialPluginRelease
  readonly server?: McpServer
  readonly plugin?: PluginCatalogItem
}

/**
 * Entries follow the call count and keep the catalog order while there are no
 * counts. Hand-pinned ones take their slot in the full list and lead a filtered one.
 */
export function orderPluginItems<T>(
  entries: readonly T[],
  itemOf: (entry: T) => PluginMarketplaceItem,
  filtered: boolean
): T[] {
  const ordered = entries
    .filter((entry) => itemOf(entry).pinnedRank === null)
    .sort((a, b) => (itemOf(b).calls7d ?? -1) - (itemOf(a).calls7d ?? -1))
  const pinned = entries
    .filter((entry) => itemOf(entry).pinnedRank !== null)
    .sort((a, b) => itemOf(a).pinnedRank! - itemOf(b).pinnedRank!)
  if (filtered) return [...pinned, ...ordered]
  let next = 0
  for (const entry of pinned) {
    const slot = Math.min(Math.max(itemOf(entry).pinnedRank! - 1, next), ordered.length)
    ordered.splice(slot, 0, entry)
    next = slot + 1
  }
  return ordered
}

function releaseItem(release: OfficialPluginRelease): PluginMarketplaceItem {
  const { pluginId, introduction, manifest } = release
  const name = manifest?.display.displayName?.trim() || introduction?.title.trim() || pluginId
  const summary = introduction?.summary ?? manifest?.display.shortDescription ?? ''
  return {
    id: pluginId,
    name: { zh: name, en: name },
    description: { zh: summary, en: manifest?.display.shortDescription || summary },
    icon: null,
    category: null,
    docUrl: null,
    install: { kind: 'official', pluginId },
    confirmTools: [],
    pinnedRank: null,
    calls7d: null
  }
}

/** Joins market items with what is installed and with the signed official catalog. */
export function buildPluginMarketEntries({
  items,
  releases,
  releasesSettled,
  servers,
  plugins,
  language,
  t
}: {
  items: readonly PluginMarketplaceItem[]
  releases: readonly OfficialPluginRelease[]
  /** False while the signed catalog is loading, so its entries hold their place. */
  releasesSettled: boolean
  servers: readonly McpServer[]
  plugins: readonly PluginCatalogItem[]
  language: string
  t: TFunction
}): PluginMarketEntry[] {
  const listed = new Set(items.flatMap(({ install }) => (install.kind === 'official' ? [install.pluginId] : [])))
  const all = [...items, ...releases.filter(({ pluginId }) => !listed.has(pluginId)).map(releaseItem)]
  return all.flatMap((item): PluginMarketEntry[] => {
    const name = localizePluginText(item.name, language)
    const text = localizePluginText(item.description, language)
    if (item.install.kind === 'official') {
      const { pluginId } = item.install
      const release = releases.find((candidate) => candidate.pluginId === pluginId)
      const plugin = plugins.find((candidate) => candidate.id === pluginId && candidate.installState !== 'uninstalled')
      if (!release && !plugin && releasesSettled) return []
      return [{ id: item.id, item, name, summary: text, description: text, release, plugin }]
    }
    const installed = servers.filter((candidate) => isPluginMarketplaceServer(item, candidate))
    const server = installed.find((candidate) => candidate.isActive) ?? installed[0]
    if (item.install.kind === 'remote') return [{ id: item.id, item, name, summary: text, description: text, server }]
    const description = t(getBuiltInMcpServerDescriptionLabelKey(item.install.name))
    return [{ id: item.id, item, name, summary: hasPluginText(language) ? text : description, description, server }]
  })
}

export function isPluginEntryEnabled({ server, plugin }: PluginMarketEntry): boolean {
  return server ? server.isActive : plugin?.installState === 'installed-enabled'
}

export function selectPluginEntries(
  entries: readonly PluginMarketEntry[],
  { category, query, sort, language }: { category: string; query: string; sort: PluginSort; language: string }
): PluginMarketEntry[] {
  const keyword = query.trim().toLocaleLowerCase()
  const matched = entries.filter(({ item, name, description, release }) => {
    if (category && item.category !== category) return false
    if (!keyword) return true
    const haystack = [
      item.id,
      name,
      item.name.zh,
      item.name.en,
      item.description.zh,
      item.description.en,
      description,
      ...getPluginMarketplaceServerNames(item),
      release?.manifest?.display.developerName,
      ...(release?.manifest?.display.keywords ?? [])
    ]
    return haystack.some((text) => text?.toLocaleLowerCase().includes(keyword))
  })
  if (sort === 'name') return matched.sort((a, b) => a.name.localeCompare(b.name, language))
  return orderPluginItems(matched, (entry) => entry.item, Boolean(category || keyword))
}
