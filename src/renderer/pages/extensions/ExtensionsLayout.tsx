import { Outlet, useLocation, useNavigate } from '@tanstack/react-router'
import { Bot, Puzzle, Rss, ScanSearch, ToolCase } from 'lucide-react'
import { type CSSProperties, type MouseEvent, useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'

import { Badge, MenuDivider, MenuList, ScrollArea, SegmentedControl } from '@cherrystudio/ui'
import { ExtensionsProvider, useExtensionsContext } from '@renderer/components/extensions/ExtensionsContext'
import { McpLogo } from '@renderer/components/icons/SvgIcon'
import {
  settingsSubmenuDividerClassName,
  settingsSubmenuListClassName,
  settingsSubmenuSectionTitleClassName
} from '@renderer/components/settingsLayoutStyles'
import { SettingsSubmenuItem } from '@renderer/components/SettingsSubmenuItem'
import { useAgents } from '@renderer/hooks/agent/useAgent'
import useMacTransparentWindow from '@renderer/hooks/useMacTransparentWindow'
import { SkillLauncherProvider } from '@renderer/hooks/useSkillLauncher'
import { openExternalWebsite } from '@renderer/services/website'
import type { MarketplaceResourceType } from '@renderer/types/marketplace'
import { EXTENSIONS_ROUTE_PREFIX, getMarketplaceResourceType } from '@renderer/utils/extensionsRoute'
import { cn } from '@renderer/utils/style'

import { ExtensionsSettingsPopover } from './ExtensionsSettingsPopover'
import { PluginTopicNavigation } from './plugins/PluginTopicNavigation'

import './extensions-layout.css'

const RESOURCE_ENTRIES = [
  { type: 'skill', label: 'settings.skills.title', icon: ToolCase, path: '/app/marketplace/skills' },
  { type: 'mcp', label: 'settings.mcp.shortTitle', icon: McpLogo, path: '/app/marketplace/mcp' },
  { type: 'plugin', label: 'settings.plugins.title', icon: Puzzle, path: '/app/marketplace/plugins' },
  { type: 'agent', label: 'agent.sidebar_title', icon: Bot, path: '/app/marketplace/agents' }
] as const

type ResourceEntry = (typeof RESOURCE_ENTRIES)[number]
type ResourceView = 'installed' | 'catalog'

function ExtensionsShell() {
  const { t } = useTranslation()
  const { pathname, search } = useLocation()
  const navigate = useNavigate()
  const isMacTransparentWindow = useMacTransparentWindow()
  const { counts } = useExtensionsContext()

  const { agents } = useAgents({ includeDisabledLocal: true })
  const installedCounts = { skill: counts.skills, mcp: counts.mcp, plugin: counts.plugins, agent: agents.length }
  const lastView = useRef<Partial<Record<MarketplaceResourceType, ResourceView>>>({})
  const pagePath = pathname.replace(/\/$/, '')
  const isCatalog = pagePath === EXTENSIONS_ROUTE_PREFIX
  const catalogType = isCatalog ? getMarketplaceResourceType(search) : undefined
  const activeEntry = RESOURCE_ENTRIES.find((entry) =>
    isCatalog ? entry.type === catalogType : pagePath === entry.path || pagePath.startsWith(entry.path + '/')
  )
  const activeType = activeEntry?.type
  const activeView: ResourceView = isCatalog ? 'catalog' : 'installed'
  const isResourceOverview = isCatalog || pagePath === activeEntry?.path
  const [, topicPluginId, topicId] = /^\/app\/marketplace\/plugins\/([^/]+)\/([^/]+)$/.exec(pathname) ?? []
  const isSourcesActive = pathname.startsWith('/app/marketplace/sources')
  const isScanActive = pathname.startsWith('/app/marketplace/scan')

  useEffect(() => {
    if (activeType) lastView.current[activeType] = activeView
  }, [activeType, activeView])

  const openResource = (entry: ResourceEntry, view: ResourceView) => {
    if (isResourceOverview && activeEntry === entry && activeView === view) return
    if (view === 'installed') {
      void navigate({ to: entry.path })
      return
    }
    const { type } = entry
    void navigate({
      to: '/app/marketplace',
      search: type === 'mcp' ? { mcpView: 'curated' } : { type }
    })
  }

  const openExternalLink = (event: MouseEvent<HTMLDivElement>) => {
    if (event.type === 'auxclick' && event.button !== 1) return
    const anchor = (event.target as Element).closest<HTMLAnchorElement>('a[href]')
    if (!anchor || !/^https?:\/\//i.test(anchor.getAttribute('href') ?? '')) return
    event.preventDefault()
    event.stopPropagation()
    void openExternalWebsite(anchor.href)
  }

  const countBadge = (count: number) => (
    <Badge
      variant="secondary"
      className="ml-auto shrink-0 border-0 bg-secondary px-1.5 py-0 text-xs font-normal text-muted-foreground tabular-nums">
      {count}
    </Badge>
  )

  const extensionMenu = (
    <MenuList className={settingsSubmenuListClassName}>
      <MenuList role="group" aria-label={t('extensions.title')}>
        <div className={cn(settingsSubmenuSectionTitleClassName, 'flex items-center justify-between gap-2')}>
          <span>{t('extensions.title')}</span>
          <ExtensionsSettingsPopover />
        </div>
        {RESOURCE_ENTRIES.map((entry) => {
          const { type, label, icon: Icon } = entry
          const active = activeEntry === entry
          const installedCount = installedCounts[type]
          return (
            <SettingsSubmenuItem
              key={type}
              icon={<Icon className="text-muted-foreground" aria-hidden />}
              label={t(label)}
              suffix={countBadge(installedCount)}
              active={active}
              aria-current={active ? 'page' : undefined}
              onClick={() => openResource(entry, lastView.current[type] ?? 'installed')}
            />
          )
        })}
      </MenuList>

      <MenuDivider className={settingsSubmenuDividerClassName} />
      <MenuList role="group" aria-label={t('extensions.sources_and_import')} className="pt-2">
        <div className={settingsSubmenuSectionTitleClassName}>{t('extensions.sources_and_import')}</div>
        <SettingsSubmenuItem
          icon={<Rss />}
          label={t('extensions.nav.sources')}
          active={isSourcesActive}
          onClick={() => void navigate({ to: '/app/marketplace/sources' })}
        />
        <SettingsSubmenuItem
          icon={<ScanSearch />}
          label={t('extensions.sources.scan_local_button')}
          active={isScanActive}
          onClick={() => void navigate({ to: '/app/marketplace/scan' })}
        />
      </MenuList>
    </MenuList>
  )

  return (
    <div
      style={isMacTransparentWindow ? ({ '--settings-group-background': 'transparent' } as CSSProperties) : undefined}
      data-ui="extensions.view"
      onClickCapture={openExternalLink}
      onAuxClickCapture={openExternalLink}
      className="flex h-full min-h-0 flex-1 flex-row">
      <aside
        data-ui="extensions.navigation"
        aria-label={t('extensions.title')}
        className="flex min-h-0 w-(--settings-width) min-w-(--settings-width) flex-col border-r-[0.5px] border-border">
        <ScrollArea className="min-h-0 flex-1 select-none">
          {topicPluginId ? (
            <PluginTopicNavigation
              key={topicPluginId}
              pluginId={topicPluginId}
              topicId={topicId}
              fallback={extensionMenu}
            />
          ) : (
            extensionMenu
          )}
        </ScrollArea>
      </aside>

      <div
        data-ui="extensions.content"
        className="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden dark:[--settings-group-background:color-mix(in_srgb,var(--foreground)_3.5%,transparent)]">
        {activeEntry && isResourceOverview && (
          <div className="-mb-2 flex shrink-0 justify-center px-4 pt-2">
            <SegmentedControl<ResourceView>
              aria-label={t(activeEntry.label)}
              value={activeView}
              size="sm"
              className="rounded-full [&_[data-slot=segmented-control-indicator]]:rounded-full [&_[role=radio]]:rounded-full"
              options={[
                {
                  value: 'installed',
                  label: t(activeType === 'agent' ? 'extensions.view.my_agents' : 'extensions.view.installed')
                },
                {
                  value: 'catalog',
                  label: t(activeType === 'agent' ? 'extensions.view.templates' : 'extensions.view.get_more')
                }
              ]}
              onValueChange={(view) => openResource(activeEntry, view)}
            />
          </div>
        )}
        <Outlet />
      </div>
    </div>
  )
}

export function ExtensionsLayout() {
  return (
    <SkillLauncherProvider>
      <ExtensionsProvider>
        <ExtensionsShell />
      </ExtensionsProvider>
    </SkillLauncherProvider>
  )
}
