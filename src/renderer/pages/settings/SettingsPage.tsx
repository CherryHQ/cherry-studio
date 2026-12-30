import { Outlet, useLocation, useNavigate } from '@tanstack/react-router'
import { PanelLeft, Search, Wrench } from 'lucide-react'
import type { CSSProperties, FC, MouseEvent } from 'react'
import { Fragment, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Badge, Button, MenuDivider, MenuList, PageHeader, ScrollArea, Tooltip } from '@cherrystudio/ui'
import { BUILTIN_TOOLS_GROUP_KEY, getSettingsSectionTitleKey, settingsMenu } from '@renderer/components/settingsMenu'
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
  const useTransparentBackground = isMacTransparentWindow && !minimal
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

  const toolbarRef = useRef<HTMLDivElement>(null)
  const toggleRef = useRef<HTMLButtonElement>(null)
  const navRef = useRef<HTMLDivElement>(null)
  const [compact, setCompact] = useState(false)
  const [navOpen, setNavOpen] = useState(false)

  useEffect(() => {
    const toolbar = toolbarRef.current
    if (!toolbar) {
      setNavOpen(false)
      return
    }
    // Follow the container query so only one search input owns the live query.
    const observer = new ResizeObserver(([entry]) => {
      const visible = entry.contentRect.width > 0
      setCompact(visible)
      if (!visible) setNavOpen(false)
    })
    observer.observe(toolbar)
    return () => observer.disconnect()
  }, [showNavigation])

  useEffect(() => {
    if (!navOpen) return
    navRef.current?.focus()
    const toggle = toggleRef.current
    return () => toggle?.focus()
  }, [navOpen])

  const isActive = (path: string) => pathname === path || pathname.startsWith(`${path}/`)
  const activeBuiltinTool = builtinTools.some((item) => isActive(item.route))
  const go = (path: string) => {
    setNavOpen(false)
    void navigate({ to: path })
  }
  const search = searchOpen ? (
    <div className="flex h-8 min-w-0 flex-1 items-center px-2.5">
      <SettingsSearchBox onCollapse={() => setSearchOpen(false)} />
    </div>
  ) : (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      aria-label={t('settings.search.placeholder')}
      onClick={() => setSearchOpen(true)}
      className={cn(workspaceToolClassName, 'size-7.5')}>
      <Search />
    </Button>
  )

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
        style={
          useTransparentBackground ? ({ '--settings-group-background': 'transparent' } as CSSProperties) : undefined
        }
        data-ui="settings.view"
        onClickCapture={openExternalLink}
        onAuxClickCapture={openExternalLink}
        className={cn(
          '@container/settings-view relative flex min-h-0 flex-1 flex-col dark:[--settings-group-background:color-mix(in_srgb,var(--foreground)_3.5%,transparent)]',
          minimal ? 'bg-(--shell-background-solid)' : useTransparentBackground ? 'bg-transparent' : 'bg-background'
        )}>
        {showNavigation && (
          <div
            ref={toolbarRef}
            inert={navOpen}
            className="flex h-(--navbar-height) shrink-0 items-center gap-2 border-b-[0.5px] border-border px-2.5 @[560px]/settings-view:hidden">
            <Button
              ref={toggleRef}
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-expanded={navOpen}
              aria-label={t('title.settings')}
              onClick={() => setNavOpen(!navOpen)}>
              <PanelLeft />
            </Button>
            {!searchOpen && (
              <span className="flex-1 truncate text-sm font-medium">
                {t(getSettingsSectionTitleKey(pathname) ?? 'title.settings')}
              </span>
            )}
            {compact && search}
          </div>
        )}
        <div className="flex min-h-0 flex-1 flex-row">
          {showNavigation && (
            <>
              {navOpen && (
                <div
                  aria-hidden="true"
                  className="absolute inset-0 z-20 bg-black/25 @[560px]/settings-view:hidden"
                  onClick={() => setNavOpen(false)}
                />
              )}
              <div
                ref={navRef}
                tabIndex={navOpen ? -1 : undefined}
                onKeyDown={(event) => {
                  if (navOpen && event.key === 'Escape') {
                    event.stopPropagation()
                    setNavOpen(false)
                  }
                }}
                data-ui="settings.navigation"
                className={cn(
                  'absolute inset-y-0 left-0 z-30 min-h-0 w-(--settings-width) max-w-[calc(100%-2.5rem)] flex-col border-r-[0.5px] border-border bg-popover shadow-lg',
                  '@[560px]/settings-view:static @[560px]/settings-view:z-auto @[560px]/settings-view:flex @[560px]/settings-view:max-w-none @[560px]/settings-view:min-w-(--settings-width) @[560px]/settings-view:bg-transparent @[560px]/settings-view:shadow-none',
                  navOpen ? 'flex' : 'hidden'
                )}>
                <div className="flex h-(--navbar-height) shrink-0 items-center">
                  {!compact && searchOpen ? (
                    search
                  ) : (
                    <PageHeader
                      title={t('title.settings')}
                      className={cn(workspacePaneHeaderClassName, 'w-full')}
                      action={!compact && search}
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
            </>
          )}
          <div inert={showNavigation && navOpen} className="flex h-full min-h-0 min-w-0 flex-1">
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
                    go('/settings/search')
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
