import { Outlet, useLocation, useNavigate } from '@tanstack/react-router'
import { Bot, Puzzle, Rss, ScanSearch, ToolCase } from 'lucide-react'
import type { CSSProperties, MouseEvent } from 'react'
import { useTranslation } from 'react-i18next'

import { Badge, MenuDivider, MenuList, ScrollArea } from '@cherrystudio/ui'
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

import './extensions-layout.css'

const MARKETPLACE_ENTRIES = [
  { type: 'skill', label: 'marketplace.type.skill', icon: ToolCase },
  { type: 'mcp', label: 'marketplace.type.mcp', icon: McpLogo },
  { type: 'plugin', label: 'settings.plugins.title', icon: Puzzle },
  { type: 'agent', label: 'marketplace.type.agent', icon: Bot }
] as const

function ExtensionsShell() {
  const { t } = useTranslation()
  const { pathname, search } = useLocation()
  const navigate = useNavigate()
  const isMacTransparentWindow = useMacTransparentWindow()
  const { counts } = useExtensionsContext()

  const { agents } = useAgents({ includeDisabledLocal: true })
  const activeCatalog =
    pathname === EXTENSIONS_ROUTE_PREFIX || pathname === EXTENSIONS_ROUTE_PREFIX + '/'
      ? getMarketplaceResourceType(search)
      : undefined
  const isPluginsActive = pathname.startsWith('/app/marketplace/plugins')
  const isSkillsActive = pathname.startsWith('/app/marketplace/skills')
  const isMcpActive = pathname.startsWith('/app/marketplace/mcp')
  const isSourcesActive = pathname.startsWith('/app/marketplace/sources')
  const isScanActive = pathname.startsWith('/app/marketplace/scan')

  const openCatalog = (type: MarketplaceResourceType) => {
    if (activeCatalog === type) return
    void navigate({
      to: '/app/marketplace',
      search: type === 'mcp' ? { mcpView: 'curated' } : type === 'skill' ? {} : { type }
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
          <MenuList className={settingsSubmenuListClassName}>
            <MenuList role="group" aria-label={t('extensions.get_extensions')}>
              <div className={cn(settingsSubmenuSectionTitleClassName, 'flex items-center justify-between gap-2')}>
                <span>{t('extensions.get_extensions')}</span>
                <ExtensionsSettingsPopover />
              </div>
              {MARKETPLACE_ENTRIES.map(({ type, label, icon: Icon }) => (
                <SettingsSubmenuItem
                  key={type}
                  icon={<Icon className="text-muted-foreground" aria-hidden />}
                  label={t(label)}
                  active={activeCatalog === type}
                  aria-current={activeCatalog === type ? 'page' : undefined}
                  onClick={() => openCatalog(type)}
                />
              ))}
            </MenuList>

            <MenuDivider className={settingsSubmenuDividerClassName} />
            <MenuList role="group" aria-label={t('extensions.my_extensions')} className="pt-2">
              <div className={settingsSubmenuSectionTitleClassName}>{t('extensions.my_extensions')}</div>

              <SettingsSubmenuItem
                icon={<ToolCase />}
                label={t('settings.skills.title')}
                suffix={countBadge(counts.skills)}
                active={isSkillsActive}
                onClick={() => void navigate({ to: '/app/marketplace/skills' })}
              />
              <SettingsSubmenuItem
                icon={<McpLogo className="text-muted-foreground" aria-hidden />}
                label={t('settings.mcp.shortTitle')}
                suffix={countBadge(counts.mcp)}
                active={isMcpActive}
                onClick={() => void navigate({ to: '/app/marketplace/mcp' })}
              />
              <SettingsSubmenuItem
                icon={<Puzzle />}
                label={t('settings.plugins.title')}
                suffix={countBadge(counts.plugins)}
                active={isPluginsActive}
                onClick={() => void navigate({ to: '/app/marketplace/plugins' })}
              />
              <SettingsSubmenuItem
                icon={<Bot />}
                label={t('agent.sidebar_title')}
                suffix={countBadge(agents.length)}
                active={pathname.startsWith('/app/marketplace/agents')}
                onClick={() => void navigate({ to: '/app/marketplace/agents' })}
              />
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
        </ScrollArea>
      </aside>

      <div
        data-ui="extensions.content"
        className="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden dark:[--settings-group-background:color-mix(in_srgb,var(--foreground)_3.5%,transparent)]">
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
