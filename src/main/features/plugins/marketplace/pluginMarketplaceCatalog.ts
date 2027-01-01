import * as ipaddr from 'ipaddr.js'

import { loggerService } from '@logger'
import { sanitizeRemoteUrl } from '@main/utils/remoteUrlSafety'
import {
  findPluginMarketplaceItemByServerName,
  PRESET_PLUGIN_MARKETPLACE_ITEMS
} from '@shared/data/presets/pluginMarketplace'
import {
  type HostedPluginMarketplaceItem,
  HostedPluginMarketplaceItemSchema,
  HostedPluginMarketplacePageSchema,
  type PluginMarketplaceInstall,
  type PluginMarketplaceItem,
  type PluginMarketplaceText
} from '@shared/types/pluginMarketplace'
import { CHERRY_SKILL_MARKETPLACE_URL } from '@shared/utils/cherrySkillMarketplace'

import { readMarketplace, readMarketplaceJson } from './marketplaceRequest'

const logger = loggerService.withContext('PluginMarketplaceCatalog')

const PAGE_SIZE = 100
const MAX_PAGES = 20
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9a-z-]+$/i
const LOCAL_NETWORK_NAME = /\.(?:local|internal|lan|home\.arpa)$/i

function isPublicHost(url: string): boolean {
  try {
    const hostname = new URL(sanitizeRemoteUrl(url)).hostname.replace(/\.$/, '')
    return hostname.includes('.') && !ipaddr.isValid(hostname) && !LOCAL_NETWORK_NAME.test(hostname)
  } catch {
    return false
  }
}

type HostedInstall = HostedPluginMarketplaceItem['install']

const toText = (
  { zh, en }: { zh: string; en?: string | null },
  fallback?: PluginMarketplaceText
): PluginMarketplaceText => ({ zh, en: en?.trim() || fallback?.en || null })

/** The app's own entry for something it already ships or knows. */
function findPreset(install: HostedInstall): PluginMarketplaceItem | undefined {
  if (install.kind === 'builtin') return findPluginMarketplaceItemByServerName(install.name)
  if (install.kind === 'remote') return undefined
  return PRESET_PLUGIN_MARKETPLACE_ITEMS.find(
    (item) => item.install.kind === 'official' && item.install.pluginId === install.pluginId
  )
}

function toInstall(install: HostedInstall, preset?: PluginMarketplaceInstall): PluginMarketplaceInstall | null {
  if (install.kind === 'official') return install
  if (install.kind === 'remote') {
    const usable =
      isPublicHost(install.url) && install.params.every((param) => param.in === 'query' || HEADER_NAME.test(param.key))
    return usable ? install : null
  }
  if (preset?.kind !== 'builtin') return null
  const editions = preset.variants ?? [preset]
  const known = editions.find(({ name }) => name === install.name)
  if (!known) return null
  const variants = install.variants.flatMap(({ name, label }) => {
    const edition = preset.variants?.find((candidate) => candidate.name === name)
    return edition ? [{ ...edition, label: toText(label) }] : []
  })
  return {
    kind: 'builtin',
    name: known.name,
    auth: install.auth,
    // The service never names environment variables or arguments; the app's own preset does.
    params: preset.params,
    ...(variants.some(({ name }) => name === known.name) && { variants })
  }
}

/** Turns a hosted entry into one this app can install, or null when it cannot. */
export function toPluginMarketplaceItem(entry: unknown): PluginMarketplaceItem | null {
  const parsed = HostedPluginMarketplaceItemSchema.safeParse(entry)
  if (!parsed.success) return null
  const { name, description } = parsed.data
  const preset = findPreset(parsed.data.install)
  const install = toInstall(parsed.data.install, preset?.install)
  if (!install) return null
  return {
    ...parsed.data,
    name: toText(name, preset?.name),
    description: toText(description, preset?.description),
    install
  }
}

/**
 * Reads the complete hosted catalog and drops entries this app cannot install. Rejects rather than
 * returning a partial or empty list, because the result replaces the one kept for offline use.
 */
export async function fetchPluginMarketplace(): Promise<HostedPluginMarketplaceItem[]> {
  const entries = new Map<string, HostedPluginMarketplaceItem>()
  let dropped = 0
  let offset = 0
  for (let page = 0; page < MAX_PAGES; page++) {
    const url = new URL('/api/plugins', CHERRY_SKILL_MARKETPLACE_URL)
    url.searchParams.set('sort', 'popular')
    url.searchParams.set('limit', String(PAGE_SIZE))
    url.searchParams.set('offset', String(offset))
    const { items, pagination } = await readMarketplace(url.href, async (response) =>
      HostedPluginMarketplacePageSchema.parse(await readMarketplaceJson(response))
    )
    for (const item of items) {
      const entry = HostedPluginMarketplaceItemSchema.safeParse(item)
      if (!entry.success || !toPluginMarketplaceItem(entry.data)) dropped++
      else if (!entries.has(entry.data.id)) entries.set(entry.data.id, entry.data)
    }
    if (!pagination.hasMore) {
      if (dropped) logger.warn('Dropped plugin market entries this version cannot install', { dropped })
      if (!entries.size) throw new Error('The plugin market returned no usable entries')
      return [...entries.values()]
    }
    if (!items.length) throw new Error('The plugin market returned an empty page before the end')
    offset += items.length
  }
  throw new Error('The plugin market returned too many pages')
}
