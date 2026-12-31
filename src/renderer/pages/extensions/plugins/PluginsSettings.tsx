import { useNavigate } from '@tanstack/react-router'
import { Ellipsis, FileJson, Filter } from 'lucide-react'
import { memo, type ReactNode, useCallback, useDeferredValue, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  EmptyState,
  ScrollArea,
  Sortable,
  Switch,
  useDndReorder
} from '@cherrystudio/ui'
import { ExtensionIcon } from '@renderer/components/extensions/ExtensionIcon'
import { ExtensionListRow } from '@renderer/components/extensions/ExtensionListRow'
import { ExtensionsAddMenu } from '@renderer/components/extensions/ExtensionsAddMenu'
import { useOptionalExtensionsContext } from '@renderer/components/extensions/ExtensionsContext'
import { ExtensionsPageHeader } from '@renderer/components/extensions/ExtensionsPageHeader'
import { ResourceCatalogSearchInput } from '@renderer/components/resourceCatalog/ResourceCatalogSearchInput'
import { SettingsContentBody } from '@renderer/components/SettingsPrimitives'
import { useMcpServers } from '@renderer/hooks/useMcpServer'
import { getBuiltInMcpServerDescriptionLabelKey } from '@renderer/i18n/label'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import { setPluginEnabled } from '@renderer/services/plugins/setPluginEnabled'
import {
  uiPluginRegistry,
  type UiPluginRegistry,
  usePluginsI18nVersion,
  useUiPluginRegistrySnapshot
} from '@renderer/services/plugins/uiPluginRegistry'
import { toast } from '@renderer/services/toast'
import { matchKeywordsInString } from '@renderer/utils/match'
import { isExportableMcpServer, serializeMcpServersForExport } from '@renderer/utils/mcpTransfer'
import { getPluginDisplayName, getPluginMcpDisplayName, getPluginSettingsIcon } from '@renderer/utils/pluginDisplay'
import { getPluginI18nNamespace, type PluginIconComponent, resolvePluginSvgIconSrc } from '@renderer/utils/pluginUi'
import { cn } from '@renderer/utils/style'
import { findPluginMarketplaceItemByServerName } from '@shared/data/presets/pluginMarketplace'
import type { McpServer } from '@shared/data/types/mcpServer'
import type { PluginCatalogItem } from '@shared/ipc/schemas/plugin'
import { isBrowserMcpServer } from '@shared/utils/mcp'
import { isTruePlugin } from '@shared/utils/pluginClassification'
import { hasPluginText, localizePluginText } from '@shared/utils/pluginMarketplace'

import { McpProtocolInstalls } from '../mcp/McpProtocolInstalls'
import McpServerCard from '../mcp/McpServerCard'
import { usePluginCatalog } from './usePluginCatalog'

type PluginFilter = 'all' | 'mcp' | 'enabled' | 'disabled' | 'stdio' | 'sse' | 'streamableHttp' | 'builtin'

const FILTERS: ReadonlyArray<{ value: PluginFilter; labelKey?: string; label?: string }> = [
  { value: 'all', labelKey: 'common.all' },
  { value: 'enabled', labelKey: 'common.enabled' },
  { value: 'disabled', labelKey: 'common.disabled' },
  { value: 'mcp', labelKey: 'marketplace.type.mcp' },
  { value: 'builtin', labelKey: 'settings.mcp.builtinServers' },
  { value: 'stdio', label: 'STDIO' },
  { value: 'sse', label: 'SSE' },
  { value: 'streamableHttp', labelKey: 'settings.mcp.types.streamableHttp' }
]

interface PreparedPlugin {
  readonly item: PluginCatalogItem
  readonly title: string
  readonly description?: string
  readonly icon?: PluginIconComponent
  readonly logoUrl?: string | null
  readonly configurable: boolean
  readonly haystack: string
}

interface PreparedServer {
  readonly server: McpServer
  readonly entryId?: string
  readonly title: string
  readonly description?: string
}

const PluginRow = memo(function PluginRow({
  plugin,
  pending,
  onOpen,
  onToggle
}: {
  plugin: PreparedPlugin
  pending: boolean
  onOpen: (pluginId: string) => void
  onToggle: (pluginId: string, title: string, enabled: boolean) => void
}) {
  const { t } = useTranslation()
  const { item, title } = plugin
  const enabled = item.installState === 'installed-enabled'
  const skillsCount = item.skills?.length ?? 0
  const mcpCount = item.mcpServers?.length ?? 0
  const facts = item.builtin
    ? []
    : [
        item.version && item.version !== '0.0.0' ? `v${item.version}` : null,
        skillsCount > 0 ? t('settings.plugins.skillsCountBadge', { count: skillsCount }) : null,
        mcpCount > 0 ? t('settings.plugins.mcpCountBadge', { count: mcpCount }) : null
      ].filter((fact) => fact !== null)
  return (
    <ExtensionListRow
      icon={<ExtensionIcon id={item.id} logoUrl={plugin.logoUrl} icon={plugin.icon} dimmed={!enabled} />}
      name={title}
      muted={!enabled}
      meta={
        facts.length > 0 || item.official?.pending ? (
          <span className="inline-flex flex-wrap items-center gap-x-2">
            {facts.map((fact) => (
              <span key={fact}>{fact}</span>
            ))}
            {item.official?.pending ? (
              <Badge variant="secondary">
                {t('extensions.install.official.update.pending', { version: item.official.pending.version })}
              </Badge>
            ) : null}
          </span>
        ) : undefined
      }
      description={plugin.description}
      onOpen={() => onOpen(item.id)}
      action={
        <>
          <Switch
            size="sm"
            aria-label={title}
            checked={enabled}
            disabled={pending}
            onCheckedChange={(next) => onToggle(item.id, title, next)}
          />
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon-sm"
                className="ml-2 size-8 rounded-full"
                aria-label={`${t('common.more')}: ${title}`}>
                <Ellipsis className="size-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-36">
              <DropdownMenuItem onSelect={() => onOpen(item.id)}>
                {t(plugin.configurable ? 'settings.plugins.configure' : 'settings.plugins.details')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </>
      }
    />
  )
})

function Section({ title, count, children }: { title: string; count: number; children: ReactNode }) {
  return (
    <section className="mb-8 last:mb-0">
      <h2 className="mb-1 flex items-baseline gap-2 text-sm text-muted-foreground">
        {title}
        <span className="text-xs tabular-nums">{count}</span>
      </h2>
      {children}
    </section>
  )
}

interface PluginsSettingsProps {
  readonly registry?: UiPluginRegistry
  /** `mcp` when opened from an address that predates the shared list. */
  readonly initialFilter?: PluginFilter
}

/** Everything installed that connects an agent to something else: MCP servers and plugins in one list. */
export function PluginsSettings({ registry = uiPluginRegistry, initialFilter = 'all' }: PluginsSettingsProps) {
  const { t, i18n } = useTranslation()
  const navigate = useNavigate()
  const extensionsCtx = useOptionalExtensionsContext()
  const uiSnapshot = useUiPluginRegistrySnapshot(registry)
  const { rawCatalog, catalog, isLoading, refresh, patchPlugin, upsertPlugin, removePlugin } = usePluginCatalog()
  const { mcpServers, isLoading: serversLoading, reorderMcpServers, refetch } = useMcpServers()
  const [pendingIds, setPendingIds] = useState<ReadonlySet<string>>(() => new Set())
  const [searchText, setSearchText] = useState('')
  const deferredSearchText = useDeferredValue(searchText)
  const [filter, setFilter] = useState<PluginFilter>(initialFilter)
  const [exporting, setExporting] = useState(false)
  const pendingCatalogReadsRef = useRef(new Map<string, symbol>())

  useIpcOn('plugin.state_changed', (summary) => {
    if (rawCatalog === undefined) {
      void refresh()
      return
    }
    if (summary.installState === 'uninstalled') {
      pendingCatalogReadsRef.current.delete(summary.id)
      removePlugin(summary.id)
      return
    }
    patchPlugin(summary.id, summary)
    const request = Symbol()
    pendingCatalogReadsRef.current.set(summary.id, request)
    void ipcApi
      .request('plugin.get', { pluginId: summary.id })
      .then((item) => {
        if (pendingCatalogReadsRef.current.get(summary.id) !== request) return
        if (!item) {
          void refresh()
          return
        }
        upsertPlugin(item)
      })
      .catch(() => {
        if (pendingCatalogReadsRef.current.get(summary.id) === request) void refresh()
      })
  })

  const togglePlugin = useCallback(
    async (pluginId: string, displayName: string, nextEnabled: boolean) => {
      setPendingIds((prev) => new Set(prev).add(pluginId))
      try {
        patchPlugin(pluginId, await setPluginEnabled(pluginId, nextEnabled, registry))
      } catch {
        toast.error({ title: t('settings.plugins.toggleFailed', { name: displayName }) })
      } finally {
        setPendingIds((prev) => {
          const next = new Set(prev)
          next.delete(pluginId)
          return next
        })
      }
    },
    [patchPlugin, registry, t]
  )
  const handleToggle = useCallback(
    (pluginId: string, title: string, enabled: boolean) => void togglePlugin(pluginId, title, enabled),
    [togglePlugin]
  )
  const openPlugin = useCallback(
    (pluginId: string) => void navigate({ to: '/app/marketplace/plugins/$pluginId', params: { pluginId } }),
    [navigate]
  )

  const truePlugins = useMemo(() => catalog.filter(isTruePlugin), [catalog])
  const pluginIds = useMemo(() => truePlugins.map((item) => item.id), [truePlugins])
  const localeVersion = usePluginsI18nVersion(pluginIds)

  const preparedPlugins = useMemo<readonly PreparedPlugin[]>(() => {
    localeVersion
    uiSnapshot.version
    return truePlugins.map((item) => {
      const settingsEntry = registry.getSettingsPage(item.id)
      const pluginNs = [getPluginI18nNamespace(item.id), 'translation']
      const displayName = getPluginDisplayName(item, t)
      const title = settingsEntry
        ? String(t(settingsEntry.contribution.titleKey, { ns: pluginNs, defaultValue: displayName }))
        : displayName
      const description = settingsEntry?.contribution.descriptionKey
        ? String(t(settingsEntry.contribution.descriptionKey, { ns: pluginNs, defaultValue: '' }))
        : (item.display?.shortDescription ?? item.display?.longDescription)
      const hasSettingsPage = Boolean(
        settingsEntry && ((settingsEntry.contribution.schema?.length ?? 0) > 0 || settingsEntry.contribution.component)
      )
      const { icon, svgIcon } = getPluginSettingsIcon(item, registry.getPluginIcon(item.id))
      return {
        item,
        title,
        description,
        icon,
        logoUrl: item.display?.logoDataUrl ?? (svgIcon ? resolvePluginSvgIconSrc(svgIcon) : null),
        configurable: hasSettingsPage || item.builtin,
        haystack:
          `${title} ${item.display?.displayName ?? ''} ${item.id} ${description ?? ''} ${item.display?.developerName ?? ''}`.toLowerCase()
      }
    })
  }, [registry, t, truePlugins, uiSnapshot.version, localeVersion])

  const pluginServerNames = useMemo(() => {
    const names = new Map<string, string>()
    for (const plugin of catalog) {
      if (!plugin.official) continue
      for (const server of plugin.mcpServers) {
        if (server.installedServerId) names.set(server.installedServerId, getPluginMcpDisplayName(plugin, server, t))
      }
    }
    return names
  }, [catalog, t])

  const keywords = useMemo(
    () => deferredSearchText.trim().toLowerCase().split(/\s+/).filter(Boolean),
    [deferredSearchText]
  )

  const { installedServers, pluginServers } = useMemo(() => {
    const installed: PreparedServer[] = []
    const managed: PreparedServer[] = []
    for (const server of mcpServers) {
      if (isBrowserMcpServer(server)) continue
      // A plugin's own row stands for its servers unless the user asks for servers.
      if (server.sourcePluginId && filter === 'all') continue
      if (filter === 'enabled' && !server.isActive) continue
      if (filter === 'disabled' && server.isActive) continue
      if ((filter === 'stdio' || filter === 'sse' || filter === 'streamableHttp') && server.type !== filter) continue
      if (filter === 'builtin' && server.installSource !== 'builtin') continue
      const entry = server.installSource === 'builtin' ? findPluginMarketplaceItemByServerName(server.name) : undefined
      const fullDescription = entry ? t(getBuiltInMcpServerDescriptionLabelKey(server.name)) : server.description
      const prepared: PreparedServer = {
        server,
        entryId: entry?.id,
        title:
          pluginServerNames.get(server.id) ?? (entry ? localizePluginText(entry.name, i18n.language) : server.name),
        description:
          entry && hasPluginText(i18n.language) ? localizePluginText(entry.description, i18n.language) : fullDescription
      }
      const haystack = `${prepared.title} ${server.name} ${prepared.description ?? ''} ${fullDescription ?? ''} ${server.tags?.join(' ') ?? ''} ${server.provider ?? ''}`
      if (keywords.length > 0 && !matchKeywordsInString(keywords, haystack)) continue
      if (server.sourcePluginId) managed.push(prepared)
      else installed.push(prepared)
    }
    return { installedServers: installed, pluginServers: managed }
  }, [filter, i18n.language, keywords, mcpServers, pluginServerNames, t])

  const { installedPlugins, builtinPlugins } = useMemo(() => {
    const showsPlugins = filter === 'all' || filter === 'enabled' || filter === 'disabled'
    const visible = showsPlugins
      ? preparedPlugins.filter(({ item, haystack }) => {
          if (filter !== 'all' && (item.installState === 'installed-enabled') !== (filter === 'enabled')) return false
          return keywords.every((keyword) => haystack.includes(keyword))
        })
      : []
    return {
      installedPlugins: visible.filter(({ item }) => !item.builtin),
      builtinPlugins: visible.filter(({ item }) => item.builtin)
    }
  }, [filter, keywords, preparedPlugins])

  const sortableServers = useMemo(() => installedServers.map(({ server }) => server), [installedServers])
  const preparedById = useMemo(
    () => new Map(installedServers.map((prepared) => [prepared.server.id, prepared])),
    [installedServers]
  )
  const { onSortEnd } = useDndReorder({
    originalList: mcpServers,
    filteredList: sortableServers,
    onUpdate: reorderMcpServers,
    itemKey: 'id'
  })

  const exportServers = async () => {
    if (exporting) return
    setExporting(true)
    try {
      const content = serializeMcpServersForExport(mcpServers)
      await window.api.file.save('mcp-servers.json', new TextEncoder().encode(content), {
        filters: [{ name: t('assistants.presets.import.file_filter'), extensions: ['json'] }]
      })
    } catch {
      toast.error(t('settings.mcp.exportFailed'))
    } finally {
      setExporting(false)
    }
  }

  const renderPlugin = (plugin: PreparedPlugin) => (
    <PluginRow
      key={plugin.item.id}
      plugin={plugin}
      pending={pendingIds.has(plugin.item.id)}
      onOpen={openPlugin}
      onToggle={handleToggle}
    />
  )
  const renderServer = ({ server, entryId, title, description }: PreparedServer) => (
    <McpServerCard key={server.id} server={server} entryId={entryId} displayName={title} description={description} />
  )
  const installedCount = installedServers.length + installedPlugins.length
  const empty = installedCount + pluginServers.length + builtinPlugins.length === 0
  const loading = (isLoading && rawCatalog === undefined) || serversLoading
  const nothingInstalled = truePlugins.length === 0 && mcpServers.length === 0
  const searchLabel = t('marketplace.search.plugin')

  return (
    <SettingsContentBody
      width="wide"
      className="min-h-0 flex-1 overflow-hidden"
      innerClassName="flex min-h-0 max-w-3xl flex-1 flex-col">
      <div className="mt-4 mb-6 shrink-0">
        <ExtensionsPageHeader title={t('settings.plugins.title')} description={t('settings.plugins.description')}>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={t('extensions.filter')}
                className={cn('size-8 rounded-full', filter === 'all' ? 'text-muted-foreground' : 'text-primary')}>
                <Filter className="size-4" aria-hidden />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-36">
              <DropdownMenuRadioGroup value={filter} onValueChange={(value) => setFilter(value as PluginFilter)}>
                {FILTERS.map(({ value, label, labelKey }) => (
                  <DropdownMenuRadioItem key={value} value={value}>
                    {label ?? t(labelKey!)}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
          <ResourceCatalogSearchInput
            value={searchText}
            onValueChange={setSearchText}
            placeholder={searchLabel}
            aria-label={searchLabel}
            className="w-50 min-w-0 [&_input]:h-8.5 [&_input]:rounded-full"
          />
          {extensionsCtx ? (
            <ExtensionsAddMenu context="plugins">
              <DropdownMenuSeparator />
              <DropdownMenuItem
                data-testid="extensions-export-mcp-json"
                disabled={exporting || !mcpServers.some(isExportableMcpServer)}
                onSelect={() => void exportServers()}>
                <FileJson className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                {t('settings.mcp.exportAsJson')}
              </DropdownMenuItem>
            </ExtensionsAddMenu>
          ) : null}
        </ExtensionsPageHeader>
      </div>

      {/* Negative margins with matching padding leave hover grounds and focus halos room inside the clip. */}
      <ScrollArea
        className="-mt-[3px] -mr-4 -ml-3 min-h-0 flex-1"
        contentProps={{ className: 'pt-[3px] pr-4 pb-6 pl-3' }}>
        {loading ? null : empty ? (
          <EmptyState
            compact
            title={nothingInstalled ? t('settings.plugins.emptyTitle') : undefined}
            description={nothingInstalled ? t('settings.plugins.emptyDescription') : t('common.no_results')}
            className="py-16"
          />
        ) : (
          <>
            {installedCount > 0 ? (
              <Section title={t('extensions.installed')} count={installedCount}>
                {installedServers.length > 0 ? (
                  <Sortable
                    items={sortableServers}
                    itemKey="id"
                    onSortEnd={onSortEnd}
                    layout="list"
                    horizontal={false}
                    listStyle={{ gap: 0 }}
                    // The row wrapper is the keyboard drag stop; the radius keeps its focus halo from being square.
                    itemStyle={{ transition: 'none', borderRadius: 'var(--radius-md)' }}
                    gap={0}
                    restrictions={{ scrollableAncestor: true }}
                    useDragOverlay
                    showGhost
                    renderItem={(server) => {
                      const prepared = preparedById.get(server.id)
                      return prepared ? renderServer(prepared) : null
                    }}
                  />
                ) : null}
                {installedPlugins.map(renderPlugin)}
              </Section>
            ) : null}
            {pluginServers.length > 0 ? (
              <Section title={t('extensions.from_plugins_section')} count={pluginServers.length}>
                {pluginServers.map(renderServer)}
              </Section>
            ) : null}
            {builtinPlugins.length > 0 ? (
              <Section title={t('settings.plugins.builtinBadge')} count={builtinPlugins.length}>
                {builtinPlugins.map(renderPlugin)}
              </Section>
            ) : null}
          </>
        )}
      </ScrollArea>

      <McpProtocolInstalls onInstalled={refetch} />
    </SettingsContentBody>
  )
}
