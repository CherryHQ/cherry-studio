import { Outlet, useLocation, useNavigate } from '@tanstack/react-router'
import { Search, Wrench } from 'lucide-react'
import type { CSSProperties, FC, MouseEvent } from 'react'
import { Fragment, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Badge, MenuDivider, MenuItem, MenuList, PageHeader, ScrollArea, Tooltip } from '@cherrystudio/ui'
import { BUILTIN_TOOLS_GROUP_KEY, settingsMenu } from '@renderer/components/settingsMenu'
import useMacTransparentWindow from '@renderer/hooks/useMacTransparentWindow'
import { useMinimalMode } from '@renderer/hooks/useMinimalMode'
import SettingsFocusScroll from '@renderer/pages/settings/settingsSearch/SettingsFocusScroll'
import SettingsFocusUrl from '@renderer/pages/settings/settingsSearch/SettingsFocusUrl'
import SettingsSearchBox from '@renderer/pages/settings/settingsSearch/SettingsSearchBox'
import { SettingsSearchDomIdsProvider } from '@renderer/pages/settings/settingsSearch/SettingsSearchDomIds'
import {
  settingsSubmenuDividerClassName,
  settingsSubmenuHeaderClassName,
  settingsSubmenuItemClassName,
  settingsSubmenuItemLabelClassName,
  settingsSubmenuListClassName,
  settingsSubmenuScrollClassName,
  settingsSubmenuSectionTitleClassName
} from '@renderer/pages/settings/settingsStyles'
import { openExternalWebsite } from '@renderer/services/website'
import { cn } from '@renderer/utils/style'
import { DEFAULT_SETTINGS_PATH } from '@shared/data/types/settingsPath'

import { MinimalSettingsHome } from './MinimalSettingsHome'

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
              <div className={settingsSubmenuHeaderClassName}>
                {searchOpen ? (
                  <div className="flex h-8 w-full items-center px-2.5">
                    <SettingsSearchBox onCollapse={() => setSearchOpen(false)} />
                  </div>
                ) : (
                  <PageHeader
                    title={t('title.settings')}
                    className="my-0 w-full"
                    action={
                      <button
                        type="button"
                        aria-label={t('settings.search.placeholder')}
                        onClick={() => setSearchOpen(true)}
                        className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent/40 hover:text-foreground">
                        <Search className="size-4" />
                      </button>
                    }
                  />
                )}
              </div>
              <ScrollArea className="min-h-0 flex-1 select-none">
                <MenuList className={settingsSubmenuListClassName}>
                  {settingsMenu.map((item, index) => {
                    if (item.groupKey === BUILTIN_TOOLS_GROUP_KEY) {
                      if (item !== builtinTools[0]) return null
                      return (
                        <MenuItem
                          key={item.route}
                          className={settingsSubmenuItemClassName}
                          labelClassName={settingsSubmenuItemLabelClassName}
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
                        <MenuItem
                          className={settingsSubmenuItemClassName}
                          labelClassName={settingsSubmenuItemLabelClassName}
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
              <nav
                aria-label={t(BUILTIN_TOOLS_GROUP_KEY)}
                className={cn('flex flex-col', settingsSubmenuScrollClassName)}>
                <div className={settingsSubmenuHeaderClassName}>
                  <PageHeader title={t(BUILTIN_TOOLS_GROUP_KEY)} className="my-0 w-full" />
                </div>
                <ScrollArea className="min-h-0 flex-1">
                  <MenuList className={settingsSubmenuListClassName}>
                    {builtinTools.map((tool) => (
                      <MenuItem
                        key={tool.route}
                        className={settingsSubmenuItemClassName}
                        labelClassName={settingsSubmenuItemLabelClassName}
                        icon={tool.icon}
                        label={t(tool.titleKey)}
                        active={isActive(tool.route)}
                        onClick={() => go(tool.route)}
                      />
                    ))}
                  </MenuList>
                </ScrollArea>
              </nav>
            )}
            <div
              ref={contentRef}
              data-ui="settings.content"
              className={cn(
                'flex min-h-0 min-w-0 flex-1 overflow-hidden text-foreground',
                minimal && '[--settings-content-max-width:calc(var(--container-5xl)_-_var(--spacing)_*_12)]'
              )}>
              {isOverview ? (
                <MinimalSettingsHome
                  onOpenAll={() => {
                    setAllSettings(true)
                    void go(DEFAULT_SETTINGS_PATH)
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
