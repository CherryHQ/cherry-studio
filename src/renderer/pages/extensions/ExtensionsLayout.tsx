import { Outlet, useLocation, useNavigate, useSearch } from '@tanstack/react-router'
import { Blocks, Bot, Rss, ScanSearch, ToolCase } from 'lucide-react'
import type { CSSProperties, MouseEvent, ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Avatar,
  AvatarFallback,
  AvatarImage,
  Badge,
  MenuDivider,
  MenuList,
  PageHeader,
  ScrollArea
} from '@cherrystudio/ui'
import {
  ExtensionsProvider,
  type RecentExtensionItem,
  useExtensionsContext
} from '@renderer/components/extensions/ExtensionsContext'
import { McpLogo } from '@renderer/components/icons/SvgIcon'
import { getSkillSourceAvatarUrl } from '@renderer/components/resourceCatalog/catalog/MarketplaceSkillIcon'
import {
  settingsSubmenuDividerClassName,
  settingsSubmenuHeaderClassName,
  settingsSubmenuListClassName,
  settingsSubmenuSectionTitleClassName
} from '@renderer/components/settingsLayoutStyles'
import { SettingsSubmenuItem } from '@renderer/components/SettingsSubmenuItem'
import useMacTransparentWindow from '@renderer/hooks/useMacTransparentWindow'
import { SkillLauncherProvider } from '@renderer/hooks/useSkillLauncher'
import { useMarketplaceCounts } from '@renderer/pages/marketplace/useMarketplaceCounts'
import { openExternalWebsite } from '@renderer/services/website'
import type { MarketplaceResourceType, MarketplaceView } from '@renderer/types/marketplace'
import { cn } from '@renderer/utils/style'

import { ExtensionsSettingsPopover } from './ExtensionsSettingsPopover'

// McpLogo is not a lucide icon, so it does not pick up the muted icon color on its own.
const mcpIcon = <McpLogo width={16} height={16} className="text-muted-foreground" aria-hidden />

function RecentIcon({ item }: { item: RecentExtensionItem }) {
  if (item.kind === 'mcp') return mcpIcon
  if (item.kind === 'plugin') return <Blocks />
  const avatarUrl = getSkillSourceAvatarUrl(item.sourceUrl)
  if (!avatarUrl) return <ToolCase />
  return (
    <Avatar className="size-4 rounded-sm" aria-hidden="true">
      <AvatarImage src={avatarUrl} alt="" />
      <AvatarFallback className="rounded-[inherit] bg-transparent">
        <ToolCase />
      </AvatarFallback>
    </Avatar>
  )
}

const DISCOVER_TYPES = [
  { type: 'skill', label: 'settings.skills.title', icon: <ToolCase /> },
  { type: 'agent', label: 'extensions.nav.agents', icon: <Bot /> },
  { type: 'mcp', label: 'settings.mcp.shortTitle', icon: mcpIcon }
] as const satisfies readonly { type: MarketplaceResourceType; label: string; icon: ReactNode }[]

function ExtensionsShell() {
  const { t } = useTranslation()
  const { pathname } = useLocation()
  const navigate = useNavigate()
  const isMacTransparentWindow = useMacTransparentWindow()
  const { counts, recentInstalls } = useExtensionsContext()
  const discoverCounts = useMarketplaceCounts()
  const discoverSearch: { mcpView?: string; mcpProvider?: string; type?: MarketplaceView } = useSearch({
    strict: false
  })

  const isDiscoverActive = pathname === '/app/marketplace' || pathname === '/app/marketplace/'
  const discoverType: MarketplaceResourceType =
    discoverSearch.mcpView || discoverSearch.mcpProvider
      ? 'mcp'
      : discoverSearch.type && discoverSearch.type !== 'all'
        ? discoverSearch.type
        : 'skill'
  const isPluginsActive = pathname.startsWith('/app/marketplace/plugins')
  const isSkillsActive = pathname.startsWith('/app/marketplace/skills')
  const isAgentsActive = pathname.startsWith('/app/marketplace/agents')
  const isMcpActive = pathname.startsWith('/app/marketplace/mcp')
  const isSourcesActive = pathname.startsWith('/app/marketplace/sources')
  const isScanActive = pathname.startsWith('/app/marketplace/scan')

  const openExternalLink = (event: MouseEvent<HTMLDivElement>) => {
    if (event.type === 'auxclick' && event.button !== 1) return
    const anchor = (event.target as Element).closest<HTMLAnchorElement>('a[href]')
    if (!anchor || !/^https?:\/\//i.test(anchor.getAttribute('href') ?? '')) return
    event.preventDefault()
    event.stopPropagation()
    void openExternalWebsite(anchor.href)
  }

  const openRecent = (item: RecentExtensionItem) => {
    if (item.kind === 'plugin') {
      void navigate({ to: '/app/marketplace/plugins/$pluginId', params: { pluginId: item.entityId } })
      return
    }
    if (item.kind === 'skill') {
      void navigate({ to: '/app/marketplace/skills/$skillId', params: { skillId: item.entityId } })
      return
    }
    void navigate({ to: '/app/marketplace/mcp/$serverId', params: { serverId: item.entityId } })
  }

  const isRecentActive = (item: RecentExtensionItem) => {
    const encoded = encodeURIComponent(item.entityId)
    if (item.kind === 'plugin')
      return (
        pathname === `/app/marketplace/plugins/${encoded}` || pathname === `/app/marketplace/plugins/${item.entityId}`
      )
    if (item.kind === 'skill')
      return (
        pathname === `/app/marketplace/skills/${encoded}` || pathname === `/app/marketplace/skills/${item.entityId}`
      )
    return pathname === `/app/marketplace/mcp/${encoded}` || pathname === `/app/marketplace/mcp/${item.entityId}`
  }

  const countBadge = (count: number | null) =>
    count === null ? undefined : (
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
        <div className={cn(settingsSubmenuHeaderClassName, 'h-10 border-b-0')}>
          <PageHeader
            title={t('extensions.title')}
            className="my-0 w-full pl-4"
            action={<ExtensionsSettingsPopover />}
          />
        </div>
        <ScrollArea className="-mt-[3px] min-h-0 flex-1 select-none">
          <MenuList className={cn(settingsSubmenuListClassName, 'pt-[3px]')}>
            <div className={cn(settingsSubmenuSectionTitleClassName, 'first:pt-2')}>{t('extensions.nav.discover')}</div>
            {DISCOVER_TYPES.map(({ type, label, icon }) => (
              <SettingsSubmenuItem
                key={type}
                icon={icon}
                label={t(label)}
                suffix={countBadge(discoverCounts[type])}
                active={isDiscoverActive && discoverType === type}
                onClick={() => void navigate({ to: '/app/marketplace', search: { type } })}
              />
            ))}

            <MenuDivider className={settingsSubmenuDividerClassName} />
            <div className={settingsSubmenuSectionTitleClassName}>{t('extensions.my_extensions')}</div>

            <SettingsSubmenuItem
              icon={<Blocks />}
              label={t('settings.plugins.title')}
              suffix={countBadge(counts.plugins)}
              active={isPluginsActive}
              onClick={() => void navigate({ to: '/app/marketplace/plugins' })}
            />
            <SettingsSubmenuItem
              icon={<ToolCase />}
              label={t('settings.skills.title')}
              suffix={countBadge(counts.skills)}
              active={isSkillsActive}
              onClick={() => void navigate({ to: '/app/marketplace/skills' })}
            />
            <SettingsSubmenuItem
              icon={<Bot />}
              label={t('extensions.nav.agents')}
              suffix={countBadge(counts.agents)}
              active={isAgentsActive}
              onClick={() => void navigate({ to: '/app/marketplace/agents' })}
            />
            <SettingsSubmenuItem
              icon={mcpIcon}
              label={t('settings.mcp.shortTitle')}
              suffix={countBadge(counts.mcp)}
              active={isMcpActive}
              onClick={() => void navigate({ to: '/app/marketplace/mcp' })}
            />

            <MenuDivider className={settingsSubmenuDividerClassName} />
            <div className={settingsSubmenuSectionTitleClassName}>{t('extensions.sources_and_sync')}</div>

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

            {recentInstalls.length > 0 && (
              <>
                <MenuDivider className={settingsSubmenuDividerClassName} />
                <div className={settingsSubmenuSectionTitleClassName}>{t('extensions.recent_installs')}</div>
                {recentInstalls.map((item) => (
                  <SettingsSubmenuItem
                    key={item.id}
                    icon={<RecentIcon item={item} />}
                    label={item.name}
                    active={isRecentActive(item)}
                    onClick={() => openRecent(item)}
                  />
                ))}
              </>
            )}
          </MenuList>
        </ScrollArea>
      </aside>

      <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden dark:[--settings-group-background:color-mix(in_srgb,var(--foreground)_3.5%,transparent)]">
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
