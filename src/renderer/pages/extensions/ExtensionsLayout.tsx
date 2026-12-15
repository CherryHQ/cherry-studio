import { Outlet, useLocation, useNavigate } from '@tanstack/react-router'
import { Blocks, Compass, Rss, ScanSearch, Sparkles } from 'lucide-react'
import type { CSSProperties, MouseEvent } from 'react'
import { useTranslation } from 'react-i18next'

import { Badge, MenuDivider, MenuList, PageHeader, ScrollArea } from '@cherrystudio/ui'
import {
  ExtensionsProvider,
  type RecentExtensionItem,
  useExtensionsContext
} from '@renderer/components/extensions/ExtensionsContext'
import { McpLogo } from '@renderer/components/icons/SvgIcon'
import {
  settingsSubmenuDividerClassName,
  settingsSubmenuHeaderClassName,
  settingsSubmenuListClassName,
  settingsSubmenuSectionTitleClassName
} from '@renderer/components/settingsLayoutStyles'
import { SettingsSubmenuItem } from '@renderer/components/SettingsSubmenuItem'
import useMacTransparentWindow from '@renderer/hooks/useMacTransparentWindow'
import { SkillLauncherProvider } from '@renderer/hooks/useSkillLauncher'
import { openExternalWebsite } from '@renderer/services/website'
import { cn } from '@renderer/utils/style'

import { ExtensionsSettingsPopover } from './ExtensionsSettingsPopover'

function ExtensionsShell() {
  const { t } = useTranslation()
  const { pathname } = useLocation()
  const navigate = useNavigate()
  const isMacTransparentWindow = useMacTransparentWindow()
  const { counts, recentInstalls } = useExtensionsContext()

  const isDiscoverActive = pathname === '/app/marketplace' || pathname === '/app/marketplace/'
  const isPluginsActive = pathname.startsWith('/app/marketplace/plugins')
  const isSkillsActive = pathname.startsWith('/app/marketplace/skills')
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
      className={cn(
        'flex h-full min-h-0 flex-1 flex-row',
        isMacTransparentWindow ? 'bg-transparent' : 'bg-background'
      )}>
      <aside
        data-ui="extensions.navigation"
        aria-label={t('extensions.title')}
        className="flex min-h-0 w-(--settings-width) min-w-(--settings-width) flex-col border-r-[0.5px] border-border">
        <div className={cn(settingsSubmenuHeaderClassName, 'h-10 border-b-0')}>
          <PageHeader title={t('extensions.title')} className="my-0 w-full" action={<ExtensionsSettingsPopover />} />
        </div>
        <ScrollArea className="-mt-[3px] min-h-0 flex-1 select-none">
          <MenuList className={cn(settingsSubmenuListClassName, 'pt-[3px]')}>
            <SettingsSubmenuItem
              icon={<Compass />}
              label={t('extensions.nav.discover')}
              active={isDiscoverActive}
              onClick={() => void navigate({ to: '/app/marketplace' })}
            />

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
              icon={<Sparkles />}
              label={t('settings.skills.title')}
              suffix={countBadge(counts.skills)}
              active={isSkillsActive}
              onClick={() => void navigate({ to: '/app/marketplace/skills' })}
            />
            <SettingsSubmenuItem
              icon={<McpLogo width={16} height={16} className="text-foreground" />}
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
                    icon={<span className="size-1.5 rounded-full bg-primary/70" aria-hidden />}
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
