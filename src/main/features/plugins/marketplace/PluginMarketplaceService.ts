import { application } from '@application'
import { mcpServerService } from '@data/services/McpServerService'
import { loggerService } from '@logger'
import { BaseService, DependsOn, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { getAppLanguage } from '@main/i18n'
import type { CreateMcpServerDto } from '@shared/data/api/schemas/mcpServers'
import {
  getPluginMarketplaceServerNames,
  isPluginMarketplaceServer,
  PRESET_PLUGIN_MARKETPLACE_ITEMS,
  withResidentPluginMarketplaceItems
} from '@shared/data/presets/pluginMarketplace'
import type { McpServer } from '@shared/data/types/mcpServer'
import type { PluginMarketplaceItem, PluginMarketplaceParam } from '@shared/types/pluginMarketplace'
import { localizePluginText, pluginParamId } from '@shared/utils/pluginMarketplace'

import { fetchPluginMarketplace, toPluginMarketplaceItem } from './pluginMarketplaceCatalog'

const logger = loggerService.withContext('PluginMarketplaceService')

const CATALOG_KEY = 'plugin.marketplace.catalog'
const LAUNCH_REFRESH_DELAY_MS = 30_000

type RemoteInstall = Extract<PluginMarketplaceItem['install'], { kind: 'remote' }>

/** Typed values by where they go. A blank optional value is left out; a blank required one is an error. */
function readParams(params: readonly PluginMarketplaceParam[], values: Readonly<Record<string, string>>) {
  const filled = { query: {}, header: {}, env: {}, args: {} } as Record<
    PluginMarketplaceParam['in'],
    Record<string, string>
  >
  for (const param of params) {
    const value = values[pluginParamId(param)]?.trim()
    if (value) filled[param.in][param.key] = value
    else if (param.required !== false) throw new Error(`Missing value for ${param.label}`)
  }
  return filled
}

function remoteServer(
  item: PluginMarketplaceItem,
  { type, url, params }: RemoteInstall,
  values: Readonly<Record<string, string>>
): CreateMcpServerDto {
  const { query, header } = readParams(params, values)
  const address = new URL(url)
  for (const [key, value] of Object.entries(query)) address.searchParams.set(key, value)
  const now = Date.now()
  return {
    name: localizePluginText(item.name, getAppLanguage()),
    description: localizePluginText(item.description, getAppLanguage()),
    type,
    baseUrl: Object.keys(query).length ? address.href : url,
    ...(Object.keys(header).length > 0 && { headers: header }),
    ...(item.icon && { logoUrl: item.icon }),
    ...(item.docUrl && { reference: item.docUrl }),
    installSource: 'manual',
    isActive: true,
    isTrusted: true,
    trustedAt: now,
    installedAt: now
  }
}

/** Keeps the hosted plugin market usable offline and installs the MCP servers it lists. */
@Injectable('PluginMarketplaceService')
@ServicePhase(Phase.WhenReady)
@DependsOn(['McpRuntimeService'])
export class PluginMarketplaceService extends BaseService {
  private controller = new AbortController()
  private refreshing: Promise<void> | null = null

  protected onInit() {
    this.controller = new AbortController()
    this.registerDisposable(application.get('McpRuntimeService').onToolSucceeded((server) => this.countCall(server)))
  }

  protected onAllReady() {
    // Confirmation lists of installed servers must not wait until the market is opened.
    const timer = setTimeout(() => {
      if (mcpServerService.hasMarketplaceServers()) void this.refresh().catch(() => {})
    }, LAUNCH_REFRESH_DELAY_MS)
    timer.unref?.()
    this.registerDisposable(() => clearTimeout(timer))
  }

  protected onStop() {
    this.controller.abort()
    this.refreshing = null
  }

  /** The last hosted catalog, or the entries shipped with the app before the first one. */
  list(): PluginMarketplaceItem[] {
    const hosted = this.hostedItems()
    return hosted.length ? withResidentPluginMarketplaceItems(hosted) : [...PRESET_PLUGIN_MARKETPLACE_ITEMS]
  }

  /** Requests the hosted catalog and rejects when that fails; `list` then still has the last one. */
  async refresh(): Promise<PluginMarketplaceItem[]> {
    this.refreshing ??= this.update(this.controller.signal).finally(() => {
      this.refreshing = null
    })
    await this.refreshing
    return this.list()
  }

  /** Installs a `remote` or `builtin` entry from the app's own validated copy of the catalog. */
  async install({
    id,
    name,
    values
  }: {
    id: string
    /** Edition to install when the entry has several. */
    name?: string
    values: Readonly<Record<string, string>>
  }): Promise<McpServer> {
    const item = this.list().find((entry) => entry.id === id)
    if (!item || item.install.kind === 'official') throw new Error(`Plugin market entry is unavailable: ${id}`)
    if (item.install.kind === 'remote')
      return mcpServerService.installMarketplaceServer(item, remoteServer(item, item.install, values))

    const edition = name ?? item.install.name
    if (!getPluginMarketplaceServerNames(item).some((candidate) => candidate === edition))
      throw new Error(`Plugin market entry has no edition ${edition}`)
    const { params } = item.install
    const { env, args } = readParams(params, values)
    const positions = Object.keys(args).sort((a, b) => Number(a) - Number(b))
    const { server, stoppedIds } = mcpServerService.installMarketplacePreset(item, edition, {
      ...(params.some((param) => param.in === 'env') && { env }),
      ...(positions.length > 0 && { args: positions.map((position) => args[position]) })
    })
    for (const serverId of stoppedIds) {
      await application
        .get('McpRuntimeService')
        .stopServer(serverId)
        .catch((error) => logger.warn('Failed to stop the previous edition', { serverId, error }))
    }
    return server
  }

  /** Counts a successful call for the entry behind a server. Servers from elsewhere match no entry. */
  private countCall(server: McpServer): void {
    const id =
      server.marketplaceId ??
      this.list().find((item) =>
        item.install.kind === 'official'
          ? item.install.pluginId === server.sourcePluginId
          : isPluginMarketplaceServer(item, server)
      )?.id
    if (id) application.get('AnalyticsService').trackPluginCall(id)
  }

  /** Stored entries are validated again: this version may know fewer presets than the one that saved them. */
  private hostedItems(): PluginMarketplaceItem[] {
    const stored = application.get('CacheService').getPersist(CATALOG_KEY) ?? []
    return stored.flatMap((entry) => toPluginMarketplaceItem(entry) ?? [])
  }

  private async update(signal: AbortSignal): Promise<void> {
    try {
      const entries = await fetchPluginMarketplace()
      signal.throwIfAborted()
      application.get('CacheService').setPersist(CATALOG_KEY, entries)
      mcpServerService.syncMarketplaceConfirmTools(this.hostedItems())
    } catch (error) {
      logger.warn('Failed to refresh the plugin market', error as Error)
      throw error
    }
  }
}
