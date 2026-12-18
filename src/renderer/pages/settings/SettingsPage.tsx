import { Outlet, useLocation, useNavigate } from '@tanstack/react-router'
import { Search, Wrench } from 'lucide-react'
import type { CSSProperties, FC, MouseEvent } from 'react'
import { Fragment, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Badge, Button, MenuDivider, MenuList, PageHeader, ScrollArea, Tooltip } from '@cherrystudio/ui'
import { BUILTIN_TOOLS_GROUP_KEY, settingsMenu } from '@renderer/components/settingsMenu'
import { workspacePaneHeaderClassName, workspaceToolClassName } from '@renderer/components/workspaceLayoutStyles'
import useMacTransparentWindow from '@renderer/hooks/useMacTransparentWindow'
import { useMinimalMode } from '@renderer/hooks/useMinimalMode'
import SettingsFocusScroll from '@renderer/pages/settings/settingsSearch/SettingsFocusScroll'
import SettingsFocusUrl from '@renderer/pages/settings/settingsSearch/SettingsFocusUrl'
import SettingsSearchBox from '@renderer/pages/settings/settingsSearch/SettingsSearchBox'
import { SettingsSearchDomIdsProvider } from '@renderer/pages/settings/settingsSearch/SettingsSearchDomIds'
import {
  settingsSubmenuDividerClassName,
  settingsSubmenuListClassName,
  settingsSubmenuSectionTitleClassName
} from '@renderer/pages/settings/settingsStyles'
import { openExternalWebsite } from '@renderer/services/website'
import { cn } from '@renderer/utils/style'

import { MinimalSettingsHome } from './MinimalSettingsHome'
import { SettingsSubmenu, SettingsSubmenuItem } from './SettingsSubmenu'

const builtinTools = settingsMenu.filter((item) => item.groupKey === BUILTIN_TOOLS_GROUP_KEY)

const SettingsPage: FC = () => {
  const location = useLocation()
  const navigate = useNavigate()
  const { pathname } = location
  const { t } = useTranslation()
  const isMacTransparentWindow = useMacTransparentWindow()
  const minimal = useMinimalMode()?.enabled === true
  const isOverview = minimal && (pathname === '/settings' || pathname === '/settings/')
  const [allSettings, setAllSettings] = useState(false)
  const showNavigation = !minimal || (!isOverview && (allSettings || pathname === '/settings/search'))
  // Anchor-lookup scope for SettingsFocusScroll (this tab's content column)
  const contentRef = useRef<HTMLDivElement>(null)
  // The full-width search field mounts only while a search session is active;
  // the quiet header icon opens it, leaving the search page collapses it back
  const [searchOpen, setSearchOpen] = useState(pathname === '/settings/search')
  useEffect(() => {
    setSearchOpen(pathname === '/settings/search')
  }, [pathname])
  useEffect(() => {
    if (isOverview) setAllSettings(false)
  }, [isOverview])

  const isActive = (path: string) => pathname === path || pathname.startsWith(`${path}/`)
  const activeBuiltinTool = builtinTools.some((item) => isActive(item.route))
  const go = (path: string) => navigate({ to: path })

  const openExternalLink = (event: MouseEvent<HTMLDivElement>) => {
    if (event.type === 'auxclick' && event.button !== 1) return
    const anchor = (event.target as Element).closest<HTMLAnchorElement>('a[href]')
    if (!anchor || !/^https?:\/\//i.test(anchor.getAttribute('href') ?? '')) return
    event.preventDefault()
    event.stopPropagation()
    void openExternalWebsite(anchor.href)
  }

  return (
    <SettingsSearchDomIdsProvider>
      <div
        style={isMacTransparentWindow ? ({ '--settings-group-background': 'transparent' } as CSSProperties) : undefined}
        data-ui="settings.view"
        onClickCapture={openExternalLink}
        onAuxClickCapture={openExternalLink}
        className={cn(
          'flex min-h-0 flex-1 flex-col dark:[--settings-group-background:color-mix(in_srgb,var(--foreground)_3.5%,transparent)]',
          isMacTransparentWindow ? 'bg-transparent' : 'bg-background'
        )}>
        <div className="flex min-h-0 flex-1 flex-row">
          {showNavigation && (
            <div
              data-ui="settings.navigation"
              className="flex min-h-0 w-(--settings-width) min-w-(--settings-width) flex-col border-r-[0.5px] border-border">
              <div className="flex h-(--navbar-height) shrink-0 items-center">
                {searchOpen ? (
                  <div className="flex h-8 w-full items-center px-2.5">
                    <SettingsSearchBox onCollapse={() => setSearchOpen(false)} />
                  </div>
                ) : (
                  <PageHeader
                    title={t('title.settings')}
                    className={cn(workspacePaneHeaderClassName, 'w-full')}
                    action={
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        aria-label={t('settings.search.placeholder')}
                        onClick={() => setSearchOpen(true)}
                        className={cn(workspaceToolClassName, 'size-7.5')}>
                        <Search />
                      </Button>
                    }
                  />
                )}
              </div>
              {/* The top padding keeps the first item's focus halo inside the scroll clip; the margin cancels it. */}
              <ScrollArea className="-mt-[3px] min-h-0 flex-1 select-none">
                <MenuList className={cn(settingsSubmenuListClassName, 'gap-0.5 pt-[3px]')}>
                  {settingsMenu.map((item, index) => {
                    if (item.groupKey === BUILTIN_TOOLS_GROUP_KEY) {
                      if (item !== builtinTools[0]) return null
                      return (
                        <SettingsSubmenuItem
                          key={item.route}
                          icon={<Wrench />}
                          label={t(BUILTIN_TOOLS_GROUP_KEY)}
                          active={activeBuiltinTool}
                          onClick={() => go(item.route)}
                        />
                      )
                    }
                    const startsNewGroup = index > 0 && item.groupKey !== settingsMenu[index - 1].groupKey
                    return (
                      <Fragment key={item.route}>
                        {startsNewGroup && (
                          <>
                            <MenuDivider className={settingsSubmenuDividerClassName} />
                            {item.groupKey && (
                              <div className={settingsSubmenuSectionTitleClassName}>{t(item.groupKey)}</div>
                            )}
                          </>
                        )}
                        <SettingsSubmenuItem
                          icon={item.icon}
                          label={t(item.titleKey)}
                          aria-label={item.badgeKey ? t(item.titleKey) : undefined}
                          suffix={
                            item.badgeKey ? (
                              <Tooltip
                                content={item.badgeTooltipKey ? t(item.badgeTooltipKey) : undefined}
                                delay={item.route === '/settings/local-agents' ? 800 : undefined}
                                asChild>
                                <Badge
                                  variant="secondary"
                                  className="px-1.5 py-0 text-xs font-normal text-muted-foreground">
                                  {t(item.badgeKey)}
                                </Badge>
                              </Tooltip>
                            ) : undefined
                          }
                          active={isActive(item.route)}
                          onClick={() => go(item.route)}
                        />
                      </Fragment>
                    )
                  })}
                </MenuList>
              </ScrollArea>
            </div>
          )}
          <div className="flex h-full min-h-0 min-w-0 flex-1">
            {showNavigation && activeBuiltinTool && (
              <SettingsSubmenu label={t(BUILTIN_TOOLS_GROUP_KEY)}>
                {builtinTools.map((tool) => (
                  <SettingsSubmenuItem
                    key={tool.route}
                    icon={tool.icon}
                    label={t(tool.titleKey)}
                    active={isActive(tool.route)}
                    onClick={() => go(tool.route)}
                  />
                ))}
              </SettingsSubmenu>
            )}
            <div
              ref={contentRef}
              data-ui="settings.content"
              className={cn(
                '@container/settings flex min-h-0 min-w-0 flex-1 overflow-hidden text-foreground',
                minimal && '[--settings-content-max-width:calc(var(--container-5xl)_-_var(--spacing)_*_12)]'
              )}>
              {isOverview ? (
                <MinimalSettingsHome
                  onOpenAll={() => {
                    setAllSettings(true)
                    void go('/settings/search')
                  }}
                />
              ) : (
                <Outlet />
              )}
              <SettingsFocusUrl />
              <SettingsFocusScroll scopeRef={contentRef} />
            </div>
          </div>
        </div>
      </div>
    </SettingsSearchDomIdsProvider>
  )
}

export default SettingsPage
