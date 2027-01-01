import { useNavigate } from '@tanstack/react-router'
import { ArrowDownWideNarrow, ChevronDown, CircleArrowUp, Ellipsis, Loader2, Plus } from 'lucide-react'
import { type MouseEvent, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import useSWR from 'swr'

import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
  Tooltip
} from '@cherrystudio/ui'
import { ExtensionIcon } from '@renderer/components/extensions/ExtensionIcon'
import { useOptionalExtensionsContext } from '@renderer/components/extensions/ExtensionsContext'
import { ExtensionsScrollArea } from '@renderer/components/extensions/ExtensionsScrollArea'
import { OfficialPluginInstaller } from '@renderer/components/extensions/OfficialPluginInstaller'
import { useExitPresence } from '@renderer/hooks/useExitPresence'
import { useMcpServers } from '@renderer/hooks/useMcpServer'
import { useMcpServerActions } from '@renderer/hooks/useMcpServerActions'
import { ipcApi } from '@renderer/ipc'
import { openRoute, openSettingsTab } from '@renderer/services/mainWindowNavigation'
import { setPluginEnabled } from '@renderer/services/plugins/setPluginEnabled'
import { toast } from '@renderer/services/toast'
import type { McpServer } from '@shared/data/types/mcpServer'
import type { PluginCatalogItem } from '@shared/ipc/schemas/plugin'
import { PLUGIN_MARKETPLACE_CATEGORIES, type PluginMarketplaceCategory } from '@shared/types/pluginMarketplace'

import {
  MarketplaceCard,
  MarketplaceCardAction,
  MarketplaceCategoryFilter,
  MarketplaceEmpty,
  MarketplaceError,
  MarketplaceFilterBar,
  MarketplaceGrid
} from './MarketplaceComponents'
import { PLUGIN_CATEGORY_KEYS } from './marketplaceLabels'
import { MarketplacePluginDetails } from './MarketplacePluginDetails'
import {
  buildPluginMarketEntries,
  isPluginEntryEnabled,
  type PluginMarketEntry,
  type PluginSort,
  selectPluginEntries
} from './pluginCatalog'
import { PluginEntryDialog } from './PluginEntryDialog'
import { type PluginInstallChoice, usePluginInstaller } from './usePluginInstaller'
import { usePluginMarketplaceItems } from './usePluginMarketplaceItems'

function useOfficialReleases() {
  const { i18n } = useTranslation()
  const language = i18n.language.toLowerCase().startsWith('zh') ? 'zh' : 'en'
  const extensions = useOptionalExtensionsContext()
  // The catalog includes install and update actions, which depend on local package versions.
  const installed = extensions?.pluginsCatalog
    .filter((plugin) => !plugin.builtin)
    .map(({ id, version, official }) => [id, version, official?.digest, official?.pending?.version])
  return useSWR(
    extensions?.pluginsCatalogStatus !== 'loading' ? ['plugin.official.list', language, installed] : null,
    () => ipcApi.request('plugin.official.list', { language }),
    {
      dedupingInterval: 0,
      keepPreviousData: true,
      revalidateOnFocus: false,
      revalidateOnReconnect: false,
      shouldRetryOnError: false
    }
  )
}

function McpMenuItems({ server }: { server: McpServer }) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const { setActive, remove, busy } = useMcpServerActions(server)
  return (
    <>
      {server.isActive ? (
        <DropdownMenuItem onSelect={() => openRoute('/app/chat')}>
          {t('marketplace.plugin.use_in_chat')}
        </DropdownMenuItem>
      ) : null}
      <DropdownMenuItem disabled={busy} onSelect={() => void setActive(!server.isActive)}>
        {t(server.isActive ? 'marketplace.plugin.disable' : 'marketplace.plugin.enable')}
      </DropdownMenuItem>
      <DropdownMenuItem
        onSelect={() => void navigate({ to: '/app/marketplace/mcp/$serverId', params: { serverId: server.id } })}>
        {t('marketplace.configure')}
      </DropdownMenuItem>
      <DropdownMenuItem onSelect={() => void remove()}>{t('settings.plugins.uninstall')}</DropdownMenuItem>
    </>
  )
}

function PluginMenuItems({ plugin, name }: { plugin: PluginCatalogItem; name: string }) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const enabled = plugin.installState === 'installed-enabled'
  const toggle = () =>
    setPluginEnabled(plugin.id, !enabled).catch(() =>
      toast.error({ title: t('settings.plugins.toggleFailed', { name }) })
    )
  return (
    <>
      <DropdownMenuItem onSelect={() => void toggle()}>
        {t(enabled ? 'marketplace.plugin.disable' : 'marketplace.plugin.enable')}
      </DropdownMenuItem>
      <DropdownMenuItem
        onSelect={() => void navigate({ to: '/app/marketplace/plugins/$pluginId', params: { pluginId: plugin.id } })}>
        {t('marketplace.plugin.manage')}
      </DropdownMenuItem>
    </>
  )
}

const openAppUpdate = () => openSettingsTab('/settings/about')

function CallCount({ count }: { count: number }) {
  const { t, i18n } = useTranslation()
  return (
    <Tooltip content={t('marketplace.plugin.calls_hint')}>
      <span>{t('marketplace.plugin.calls', { count, formatted: count.toLocaleString(i18n.language) })}</span>
    </Tooltip>
  )
}

export function MarketplacePlugins({ query }: { query: string }) {
  const { t, i18n } = useTranslation()
  const extensions = useOptionalExtensionsContext()
  const servers = useMcpServers()
  const items = usePluginMarketplaceItems()
  const official = useOfficialReleases()
  const { install, installing } = usePluginInstaller()
  const [category, setCategory] = useState('')
  const [sort, setSort] = useState<PluginSort>('popular')
  const [opened, setOpened] = useState<{ readonly id: string } | null>(null)
  // Reopens the editions of an entry that is already installed.
  const [choosing, setChoosing] = useState(false)
  const [officialId, setOfficialId] = useState<string | null>(null)
  const [installingOfficial, setInstallingOfficial] = useState(false)
  const trigger = useRef<HTMLButtonElement | null>(null)

  const entries = useMemo(
    () =>
      buildPluginMarketEntries({
        items: items ?? [],
        releases: official.data ?? [],
        releasesSettled: Boolean(official.data || official.error),
        servers: servers.mcpServers,
        plugins: extensions?.pluginsCatalog ?? [],
        language: i18n.language,
        t
      }),
    [extensions?.pluginsCatalog, i18n.language, items, official.data, official.error, servers.mcpServers, t]
  )
  const visible = useMemo(
    () => selectPluginEntries(entries, { category, query, sort, language: i18n.language }),
    [category, entries, i18n.language, query, sort]
  )
  const hasCounts = entries.some(({ item }) => item.calls7d !== null)
  const sortLabels: Record<PluginSort, string> = {
    popular: t(hasCounts ? 'marketplace.sort.calls' : 'marketplace.sort.recommended'),
    name: t('common.name')
  }
  const current = (opened && entries.find(({ id }) => id === opened.id)) ?? null
  const detailPresence = useExitPresence(current)
  const officialTarget = officialId ? entries.find(({ id }) => id === officialId) : undefined

  const open = (entry: PluginMarketEntry, event: MouseEvent<HTMLButtonElement>) => {
    trigger.current = event.currentTarget
    setChoosing(false)
    setOpened({ id: entry.id })
  }
  const add = (entry: PluginMarketEntry, event: MouseEvent<HTMLButtonElement>) => {
    trigger.current = event.currentTarget
    const target = entry.item.install
    if (target.kind === 'official') setOfficialId(entry.id)
    else if (target.auth === 'oauth' || target.params.length > 0) open(entry, event)
    else void install(entry)
  }
  const confirmInstall = async (entry: PluginMarketEntry, choice: PluginInstallChoice) => {
    if (await install(entry, choice)) setOpened(null)
  }
  const refreshOfficial = () => {
    setOfficialId(null)
    setInstallingOfficial(false)
    void extensions?.refreshPluginsCatalog()
    void official.mutate().catch(() => {})
  }
  const categoryLabel = (id: string) => t(PLUGIN_CATEGORY_KEYS[id as PluginMarketplaceCategory])
  const subtitle = ({ item }: PluginMarketEntry) =>
    [
      item.category && categoryLabel(item.category),
      item.calls7d !== null &&
        `${t('marketplace.sort.calls')} ${t('marketplace.plugin.calls', {
          count: item.calls7d,
          formatted: item.calls7d.toLocaleString(i18n.language)
        })}`
    ]
      .filter(Boolean)
      .join(' · ')

  const renderAction = (entry: PluginMarketEntry) => {
    const { id, name, server, plugin, release, item } = entry
    if (server || plugin) {
      const variants = item.install.kind === 'builtin' ? (item.install.variants ?? []) : []
      return (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <MarketplaceCardAction aria-label={`${t('common.more')}: ${name}`}>
              <Ellipsis className="size-4" />
            </MarketplaceCardAction>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-36">
            {plugin && release?.incompatible ? (
              <DropdownMenuItem onSelect={openAppUpdate}>{t('marketplace.plugin.upgradeClient')}</DropdownMenuItem>
            ) : plugin && release?.base ? (
              <DropdownMenuItem disabled={official.isLoading} onSelect={() => setOfficialId(id)}>
                {t('settings.plugins.confirmUpdate')}
              </DropdownMenuItem>
            ) : null}
            {variants.length > 1 ? (
              <DropdownMenuItem
                onSelect={() => {
                  setChoosing(true)
                  setOpened({ id })
                }}>
                {t('marketplace.plugin.variant.switch')}
              </DropdownMenuItem>
            ) : null}
            {server ? (
              <McpMenuItems server={server} />
            ) : plugin ? (
              <PluginMenuItems plugin={plugin} name={name} />
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      )
    }
    if (release?.incompatible) {
      const label = t('marketplace.plugin.upgradeClient')
      return (
        <MarketplaceCardAction aria-label={`${label}: ${name}`} title={label} onClick={openAppUpdate}>
          <CircleArrowUp className="size-4" />
        </MarketplaceCardAction>
      )
    }
    const busy = installing.has(id)
    const label = t('settings.mcp.install')
    return (
      <MarketplaceCardAction
        aria-label={`${label}: ${name}`}
        title={label}
        aria-busy={busy}
        disabled={
          busy ||
          (item.install.kind === 'official'
            ? !release || official.isLoading
            : servers.isLoading || Boolean(servers.error))
        }
        onClick={(event) => add(entry, event)}>
        {busy ? <Loader2 className="size-4 animate-spin" /> : <Plus className="size-4" />}
      </MarketplaceCardAction>
    )
  }
  const renderEntry = (entry: PluginMarketEntry) => {
    const { id, name, summary, item, release, server, plugin } = entry
    const disabled = Boolean(server || plugin) && !isPluginEntryEnabled(entry)
    const status = disabled
      ? t('common.disabled')
      : release?.incompatible && !plugin && t('marketplace.plugin.requiresClientUpgrade')
    return (
      <MarketplaceCard
        name={name}
        description={summary}
        muted={disabled}
        meta={status || (item.calls7d !== null ? <CallCount count={item.calls7d} /> : undefined)}
        icon={
          <ExtensionIcon
            id={id}
            logoUrl={release?.logoDataUrl ?? plugin?.display.logoDataUrl ?? item.icon}
            dimmed={disabled}
          />
        }
        onOpen={(event) => open(entry, event)}
        action={renderAction(entry)}
      />
    )
  }

  const detail = detailPresence.value
  const manifest = detail?.release?.manifest

  return (
    <>
      <MarketplaceFilterBar>
        <MarketplaceCategoryFilter
          categories={[...PLUGIN_MARKETPLACE_CATEGORIES]}
          category={category}
          onCategoryChange={setCategory}
          categoryLabel={categoryLabel}
        />
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="sm"
              aria-label={`${t('selector.common.sort_label')}: ${sortLabels[sort]}`}
              className="shrink-0 gap-1.5 px-0 font-normal text-muted-foreground hover:bg-transparent hover:text-foreground">
              <ArrowDownWideNarrow className="size-3.5 sm:hidden" aria-hidden />
              <span className="max-sm:sr-only">{sortLabels[sort]}</span>
              <ChevronDown className="size-3.5" aria-hidden />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuRadioGroup value={sort} onValueChange={(value) => setSort(value as PluginSort)}>
              {(['popular', 'name'] as const).map((value) => (
                <DropdownMenuRadioItem key={value} value={value}>
                  {sortLabels[value]}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      </MarketplaceFilterBar>
      <ExtensionsScrollArea>
        {servers.error ? <MarketplaceError retry={() => servers.refetch().catch(() => {})} /> : null}
        {visible.length > 0 ? (
          <MarketplaceGrid items={visible} renderItem={renderEntry} />
        ) : items ? (
          <MarketplaceEmpty />
        ) : null}
        {official.error ? (
          <MarketplaceError
            message={t('extensions.install.official.unavailable')}
            retry={() => official.mutate().catch(() => {})}
          />
        ) : null}
      </ExtensionsScrollArea>
      <Dialog
        open={Boolean(current)}
        onOpenChange={(next) => {
          if (!next && !(current && installing.has(current.id))) {
            setOpened(null)
            trigger.current?.focus()
          }
        }}>
        {detail && manifest ? (
          <MarketplacePluginDetails
            manifest={manifest}
            icon={<ExtensionIcon id={detail.id} logoUrl={detail.release?.logoDataUrl} size="lg" />}
            source={t('extensions.install.official.title')}
            summary={detail.description}
            changelog={detail.release?.changelog}
            installedVersion={detail.release?.base?.version}
            incompatible={detail.release?.incompatible}>
            {detail.release?.incompatible ? (
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  setOpened(null)
                  openAppUpdate()
                }}>
                <CircleArrowUp className="size-3.5" />
                {t('marketplace.plugin.upgradeClient')}
              </Button>
            ) : !detail.plugin || detail.release?.base ? (
              <Button
                size="sm"
                onClick={() => {
                  setOpened(null)
                  setOfficialId(detail.id)
                }}>
                {t(detail.plugin ? 'settings.plugins.confirmUpdate' : 'settings.mcp.install')}
              </Button>
            ) : null}
          </MarketplacePluginDetails>
        ) : detail ? (
          <PluginEntryDialog
            key={detail.id}
            entry={detail}
            subtitle={subtitle(detail)}
            installing={installing.has(detail.id)}
            choosing={choosing}
            onInstall={(choice) => void confirmInstall(detail, choice)}
            onUse={() => openRoute('/app/chat')}
            onClose={() => setOpened(null)}
          />
        ) : null}
      </Dialog>
      <Dialog
        open={Boolean(officialTarget?.release)}
        onOpenChange={(next) => {
          if (!next && !installingOfficial) setOfficialId(null)
        }}>
        {officialTarget?.release ? (
          <DialogContent className="max-h-[80vh] overflow-y-auto" closeOnOverlayClick={!installingOfficial}>
            <DialogHeader>
              <DialogTitle>{t('extensions.install.official.title')}</DialogTitle>
              <DialogDescription>
                {t(
                  officialTarget.release.base
                    ? 'extensions.install.official.update.hint'
                    : 'extensions.install.official.hint'
                )}
              </DialogDescription>
            </DialogHeader>
            <OfficialPluginInstaller
              release={officialTarget.release}
              displayName={officialTarget.name}
              installing={installingOfficial}
              setInstalling={setInstallingOfficial}
              onCancel={() => setOfficialId(null)}
              onInstalled={refreshOfficial}
            />
          </DialogContent>
        ) : null}
      </Dialog>
    </>
  )
}
