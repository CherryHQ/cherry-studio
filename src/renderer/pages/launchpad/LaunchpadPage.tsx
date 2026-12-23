import { arrayMove } from '@dnd-kit/helpers'
import { useNavigate } from '@tanstack/react-router'
import { ExternalLink } from 'lucide-react'
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { appLaunchpadPageSlot } from '@cherrystudio/plugin-sdk/ui'
import { Button, ScrollArea, Sortable, Tooltip } from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import agentsIcon from '@renderer/assets/images/apps/launchpad-agents.svg'
import apiGatewayIcon from '@renderer/assets/images/apps/launchpad-api-gateway.svg'
import archiveIcon from '@renderer/assets/images/apps/launchpad-archive.svg'
import assistantsIcon from '@renderer/assets/images/apps/launchpad-assistants.svg'
import codeToolsIcon from '@renderer/assets/images/apps/launchpad-code-tools.svg'
import filesIcon from '@renderer/assets/images/apps/launchpad-files.svg'
import knowledgeIcon from '@renderer/assets/images/apps/launchpad-knowledge.svg'
import marketplaceIcon from '@renderer/assets/images/apps/launchpad-marketplace.svg'
import miniAppIcon from '@renderer/assets/images/apps/launchpad-mini-app.svg'
import notesIcon from '@renderer/assets/images/apps/launchpad-notes.svg'
import paintingsIcon from '@renderer/assets/images/apps/launchpad-paintings.svg'
import phoneRemoteIcon from '@renderer/assets/images/apps/launchpad-phone-remote.svg'
import scheduledTasksIcon from '@renderer/assets/images/apps/launchpad-scheduled-tasks.svg'
import translateIcon from '@renderer/assets/images/apps/launchpad-translate.svg'
import { SidebarIcon } from '@renderer/components/app/sidebarIcons'
import { type SidebarActivationGateway, useSidebarActivationGateway } from '@renderer/components/app/sidebarShortcuts'
import { CommandContextMenu, type MenuAction } from '@renderer/components/command'
import SidebarShortcutIcon from '@renderer/components/icons/SidebarShortcutIcon'
import { OpenInNewWindowIcon } from '@renderer/components/icons/WindowIcons'
import App from '@renderer/components/MiniApp/MiniApp'
import { PluginIcon } from '@renderer/components/plugins/PluginIcon'
import { buildPluginPageUrl, encodePluginPageShortcutResourceId } from '@renderer/components/plugins/pluginPageRoute'
import { useLaunchpadAppOrder } from '@renderer/hooks/useLaunchpadAppOrder'
import { useMiniApps } from '@renderer/hooks/useMiniApps'
import { useSidebarShortcuts } from '@renderer/hooks/useSidebarShortcuts'
import { useWindowFrame } from '@renderer/hooks/useWindowFrame'
import { getSidebarIconLabelKey } from '@renderer/i18n/label'
import {
  translatePluginNamespaceKey,
  uiPluginRegistry,
  usePluginsI18nVersion,
  useUiPluginRegistrySnapshot
} from '@renderer/services/plugins/uiPluginRegistry'
import { toast } from '@renderer/services/toast'
import { parseAppRouteUrl } from '@renderer/utils/appRouteUrl'
import type { SidebarAppId } from '@renderer/utils/sidebar'
import { createSidebarShortcutTarget, getSidebarMenuPath, SIDEBAR_SHORTCUT_PROVIDER_IDS } from '@renderer/utils/sidebar'
import type { MiniApp as MiniAppType } from '@shared/data/types/miniApp'

// Sortable cell shells take focus, so their halo follows the tile radius.
const LAUNCHPAD_GRID_CLASS =
  'grid grid-cols-[repeat(auto-fill,minmax(max(92px,calc((100%_-_40px)/6)),1fr))] gap-2 px-2 [&_[aria-roledescription=draggable]]:rounded-2xl'
const LAUNCHPAD_ITEM_CLASS = 'mx-auto w-[92px]'
// The icon surface draws the tile's focus halo, like the mini app tiles' icon frames.
const APP_ICON_SURFACE_CLASS =
  'relative flex size-14 items-center justify-center overflow-hidden rounded-2xl bg-muted group-focus-visible:outline-3'
const APP_ICON_FRAME_CLASS =
  'relative flex size-full shrink-0 items-center justify-center overflow-hidden rounded-[inherit] [color-scheme:light] dark:[color-scheme:dark] select-none'
const APP_ICON_CLASS = 'size-full object-contain'
const SORTABLE_CONTENTS_STYLE = { display: 'contents' } as const

const APP_ICON_SOURCES: Record<SidebarAppId, string | undefined> = {
  assistants: assistantsIcon,
  agents: agentsIcon,
  personal_assistant: undefined,
  projects: undefined,
  scheduled_tasks: scheduledTasksIcon,
  paintings: paintingsIcon,
  marketplace: marketplaceIcon,
  translate: translateIcon,
  mini_app: miniAppIcon,
  knowledge: knowledgeIcon,
  files: filesIcon,
  code_tools: codeToolsIcon,
  notes: notesIcon,
  api_gateway: apiGatewayIcon,
  phone_remote: phoneRemoteIcon,
  archive: archiveIcon
}

function useLabelOverflow(text: string) {
  const [element, labelRef] = useState<HTMLSpanElement | null>(null)
  const [isOverflowing, setIsOverflowing] = useState(false)
  const remeasure = useCallback(() => {
    if (element) setIsOverflowing(element.scrollWidth > element.clientWidth + 1)
  }, [element])

  useLayoutEffect(() => {
    remeasure()
    if (!element || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(remeasure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [element, text, remeasure])

  return { labelRef, isOverflowing, remeasure }
}

function LaunchpadTile({
  resourceId,
  text,
  menuItems,
  icon,
  onClick,
  draggable,
  dragHandleRef,
  suppressTooltip
}: {
  resourceId: string
  text: string
  menuItems: MenuAction[]
  icon: ReactNode
  onClick: () => void
  draggable?: boolean
  dragHandleRef?: (element: Element | null) => void
  suppressTooltip?: boolean
}) {
  const { labelRef, isOverflowing, remeasure } = useLabelOverflow(text)
  const [contextMenuOpen, setContextMenuOpen] = useState(false)
  const [restoredTooltipOpen, setRestoredTooltipOpen] = useState(false)
  const buttonRef = useRef<HTMLButtonElement | null>(null)
  const wasSuppressedRef = useRef(Boolean(suppressTooltip))
  const lastInputPointerRef = useRef(false)
  const setButtonRef = useCallback(
    (button: HTMLButtonElement | null) => {
      buttonRef.current = button
      dragHandleRef?.(button)
    },
    [dragHandleRef]
  )
  const canShowTooltip = isOverflowing && !suppressTooltip && !contextMenuOpen

  // Dropping or canceling keeps focus on the handle, so Radix receives no new focus event.
  useEffect(() => {
    const wasSuppressed = wasSuppressedRef.current
    wasSuppressedRef.current = Boolean(suppressTooltip)
    if (!canShowTooltip) {
      setRestoredTooltipOpen(false)
    } else if (wasSuppressed && !lastInputPointerRef.current) {
      const button = buttonRef.current
      if (button && document.activeElement === button && button.matches(':focus-visible')) {
        setRestoredTooltipOpen(true)
      }
    }
  }, [canShowTooltip, suppressTooltip])

  // Activity can hide the page without blurring the handle.
  useEffect(() => {
    if (!restoredTooltipOpen) return
    return () => setRestoredTooltipOpen(false)
  }, [restoredTooltipOpen])

  // Toggling isDisabled would remount the button and interrupt focus, menus or dragging.
  return (
    <Tooltip
      content={text}
      placement="top"
      delay={300}
      fullWidthTrigger
      isOpen={canShowTooltip ? restoredTooltipOpen || undefined : false}
      onOpenChange={(open) => {
        if (!open) setRestoredTooltipOpen(false)
      }}>
      <CommandContextMenu
        location="resource.context"
        target={{ resourceId }}
        contributions={menuItems}
        onOpenChange={setContextMenuOpen}>
        <button
          ref={setButtonRef}
          type="button"
          data-dnd-row-control={draggable ? '' : undefined}
          onPointerEnter={remeasure}
          onPointerDown={() => {
            lastInputPointerRef.current = true
          }}
          onKeyDownCapture={(event) => {
            // The drag sensor stops Space before it can bubble to React.
            if (!suppressTooltip && event.code === 'Space') lastInputPointerRef.current = false
          }}
          onFocus={remeasure}
          onBlur={() => {
            lastInputPointerRef.current = false
            setRestoredTooltipOpen(false)
          }}
          onClick={onClick}
          className="group flex w-full min-w-0 cursor-pointer flex-col items-center gap-2 rounded-2xl px-1 py-2 text-center outline-none motion-safe:transition-transform motion-safe:duration-200 motion-safe:hover:scale-105 motion-safe:active:scale-95">
          <span className="relative flex size-14 items-center justify-center">
            <span className={APP_ICON_SURFACE_CLASS}>
              <span className={APP_ICON_FRAME_CLASS}>{icon}</span>
            </span>
          </span>
          <span ref={labelRef} className="w-full truncate text-[13px] leading-[18px] text-foreground">
            {text}
          </span>
        </button>
      </CommandContextMenu>
    </Tooltip>
  )
}

export default function LaunchpadPage() {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const { openWorkspace } = useSidebarActivationGateway()
  const canOpenTabs = useWindowFrame().mode === 'embedded'
  const [defaultPaintingProvider] = usePreference('feature.paintings.default_provider')
  const {
    pinned,
    openedKeepAliveMiniApps,
    currentMiniAppId,
    miniAppShow,
    updateAppStatus,
    hideMiniApp,
    removeCustomMiniApp,
    reorderMiniAppsByStatus
  } = useMiniApps()
  const { shortcuts, isPinned, setPinned } = useSidebarShortcuts()
  const { orderedAppIds, reorderApps } = useLaunchpadAppOrder()
  const uiPluginSnapshot = useUiPluginRegistrySnapshot(uiPluginRegistry)
  const pluginPageEntries = useMemo(() => {
    void uiPluginSnapshot.version
    return uiPluginRegistry.getExtensions(appLaunchpadPageSlot)
  }, [uiPluginSnapshot.version])
  const pluginPageIds = useMemo(() => pluginPageEntries.map((entry) => entry.pluginId), [pluginPageEntries])
  const pluginI18nVersion = usePluginsI18nVersion(pluginPageIds)
  const suppressClickUntilRef = useRef(0)
  const draggedItemIdRef = useRef<string | null>(null)

  const miniAppFavoriteIdSet = useMemo(
    () =>
      new Set(
        shortcuts.flatMap((shortcut) =>
          shortcut.target.locator.providerId === SIDEBAR_SHORTCUT_PROVIDER_IDS.MINI_APP
            ? [shortcut.target.locator.resourceId]
            : []
        )
      ),
    [shortcuts]
  )
  const openedMiniAppIdSet = useMemo(
    () => new Set(openedKeepAliveMiniApps.map((app) => app.appId)),
    [openedKeepAliveMiniApps]
  )
  const toggleMiniApp = useCallback(
    (appId: string) => {
      const app = pinned.find((item) => item.appId === appId)
      const fallbackLabel = app ? (app.nameKey ? t(app.nameKey) : app.name) : undefined
      setPinned(
        createSidebarShortcutTarget(SIDEBAR_SHORTCUT_PROVIDER_IDS.MINI_APP, appId),
        !miniAppFavoriteIdSet.has(appId),
        fallbackLabel
      )
    },
    [pinned, t, setPinned, miniAppFavoriteIdSet]
  )
  const handleSortableDragStart = useCallback((event: { activeId: string | number }) => {
    draggedItemIdRef.current = String(event.activeId)
    suppressClickUntilRef.current = Date.now() + 500
  }, [])

  // The pointer sensor fires a synthetic click on the dragged element after drop;
  // refresh the window on settle so the click is still suppressed after long drags.
  const handleSortableDragSettled = useCallback(() => {
    suppressClickUntilRef.current = Date.now() + 500
  }, [])

  // Only swallow the post-drag click on the item that was actually dragged.
  const shouldSuppressLaunchClick = useCallback(
    (id: string) => id === draggedItemIdRef.current && Date.now() < suppressClickUntilRef.current,
    []
  )

  const navigateToUrl = useCallback(
    (url: string) => {
      const parsedUrl = parseAppRouteUrl(url)
      if (!parsedUrl) return
      if (parsedUrl.search) {
        return navigate({
          to: parsedUrl.pathname,
          search: Object.fromEntries(parsedUrl.searchParams.entries())
        })
      }

      return navigate({ to: parsedUrl.pathname })
    },
    [navigate]
  )

  const openLaunchpadItem = (favorite: SidebarAppId) => {
    if (shouldSuppressLaunchClick(favorite)) return
    // Launchpad opens each app at its base entry (chat -> new conversation,
    // agents -> new session). Resuming the last-used instance is the sidebar's
    // job, not the launcher's.
    const path = getSidebarMenuPath(favorite, defaultPaintingProvider)
    if (!path) return
    void navigateToUrl(path)
  }

  const openMiniApp = useCallback(
    (appId: string) => {
      if (shouldSuppressLaunchClick(appId)) return

      void navigateToUrl(`/app/mini-app/${appId}`)
    },
    [navigateToUrl, shouldSuppressLaunchClick]
  )

  const pinToSidebar = useCallback(
    (favorite: SidebarAppId) => {
      const target = createSidebarShortcutTarget(SIDEBAR_SHORTCUT_PROVIDER_IDS.APP, favorite)
      setPinned(target, true, t(getSidebarIconLabelKey(favorite)))
    },
    [setPinned, t]
  )

  const unpinFromSidebar = useCallback(
    (favorite: SidebarAppId) => {
      const target = createSidebarShortcutTarget(SIDEBAR_SHORTCUT_PROVIDER_IDS.APP, favorite)
      setPinned(target, false)
    },
    [setPinned]
  )

  const getOpenMenuItems = useCallback(
    (destination: Parameters<SidebarActivationGateway['openWorkspace']>[0], id: string): MenuAction[] => [
      {
        type: 'command',
        id: `launchpad.open-in-new-tab.${id}`,
        label: t('common.open_in_new_tab'),
        icon: <ExternalLink size={14} />,
        enabled: canOpenTabs,
        run: () => openWorkspace(destination, 'new-tab')
      },
      {
        type: 'command',
        id: `launchpad.open-in-new-window.${id}`,
        label: t('tab.open_in_new_window'),
        icon: <OpenInNewWindowIcon size={14} />,
        run: () => openWorkspace(destination, 'new-window')
      }
    ],
    [canOpenTabs, openWorkspace, t]
  )

  const getAppContextMenuItems = useCallback(
    (favorite: SidebarAppId, url: string, title: string): MenuAction[] => {
      const target = createSidebarShortcutTarget(SIDEBAR_SHORTCUT_PROVIDER_IDS.APP, favorite)
      const pinned = isPinned(target)

      return [
        ...getOpenMenuItems({ url, title }, favorite),
        {
          type: 'command',
          id: `launchpad.${pinned ? 'unpin-from-sidebar' : 'pin-to-sidebar'}.${favorite}`,
          label: t(pinned ? 'launchpad.unpin_from_sidebar' : 'launchpad.pin_to_sidebar'),
          icon: <SidebarShortcutIcon size={14} pinned={pinned} />,
          run: () => (pinned ? unpinFromSidebar(favorite) : pinToSidebar(favorite))
        }
      ]
    },
    [getOpenMenuItems, isPinned, pinToSidebar, t, unpinFromSidebar]
  )

  const appMenuItems = useMemo(
    () =>
      orderedAppIds.flatMap((favorite) => {
        const url = getSidebarMenuPath(favorite, defaultPaintingProvider)
        if (!url) return []
        const title = t(favorite === 'api_gateway' ? 'launchpad.api_gateway' : getSidebarIconLabelKey(favorite))

        return [
          {
            id: favorite,
            iconSrc: APP_ICON_SOURCES[favorite],
            text: title,
            menuItems: getAppContextMenuItems(favorite, url, title)
          }
        ]
      }),
    [defaultPaintingProvider, getAppContextMenuItems, orderedAppIds, t]
  )

  // Mini app tiles are ordered by their global `orderKey` (shared with the mini
  // app settings page), independent of the sidebar favorites. Every pinned mini
  // app is drag-sortable in one grid; reordering persists purely to `orderKey`.
  const pluginPageItems = useMemo(() => {
    void pluginI18nVersion
    return pluginPageEntries.map((entry) => {
      const url = buildPluginPageUrl(entry.pluginId, entry.contribution.id)
      const resourceId = encodePluginPageShortcutResourceId(entry.pluginId, entry.contribution.id)
      const title = translatePluginNamespaceKey(entry.pluginId, entry.contribution.titleKey)
      const target = createSidebarShortcutTarget(SIDEBAR_SHORTCUT_PROVIDER_IDS.PLUGIN_PAGE, resourceId)
      const pinnedToSidebar = isPinned(target)

      return {
        id: `${entry.pluginId}:${entry.contribution.id}`,
        pluginId: entry.pluginId,
        pageId: entry.contribution.id,
        url,
        text: title,
        icon: entry.contribution.icon,
        svgIcon: entry.contribution.svgIcon,
        menuItems: [
          ...getOpenMenuItems(
            {
              url,
              title,
              matchesCurrent: (tabUrl) => parseAppRouteUrl(tabUrl)?.pathname === url,
              matchesTab: (tabUrl) => parseAppRouteUrl(tabUrl)?.pathname === url
            },
            `plugin.${entry.pluginId}.${entry.contribution.id}`
          ),
          {
            type: 'command' as const,
            id: `launchpad.${pinnedToSidebar ? 'unpin-from-sidebar' : 'pin-to-sidebar'}.plugin.${entry.pluginId}.${entry.contribution.id}`,
            label: t(pinnedToSidebar ? 'launchpad.unpin_from_sidebar' : 'launchpad.pin_to_sidebar'),
            icon: <SidebarShortcutIcon size={14} pinned={pinnedToSidebar} />,
            run: () => {
              const nextPinned = !pinnedToSidebar
              setPinned(target, nextPinned, nextPinned ? title : undefined)
            }
          }
        ] satisfies MenuAction[]
      }
    })
  }, [getOpenMenuItems, isPinned, pluginI18nVersion, pluginPageEntries, setPinned, t])

  const sortedMiniApps = useMemo(
    () => [...pinned].sort((a, b) => (a.orderKey < b.orderKey ? -1 : a.orderKey > b.orderKey ? 1 : 0)),
    [pinned]
  )

  // Hold the drop result in local optimistic state so the Sortable keeps the tile
  // at its dropped slot while the async order-key write settles. Without this the
  // tile snaps back to its old position for one render — before the reordered
  // `/mini-apps` cache lands — and then jumps forward, a visible flashback. The
  // resync preserves the reference only when the refreshed list contains the same
  // objects in the same order; a rename/logo refresh with the same ids still adopts
  // the fresh objects.
  const [orderedMiniApps, setOrderedMiniApps] = useState(sortedMiniApps)
  useEffect(() => {
    setOrderedMiniApps((prev) => (sameMiniAppItems(prev, sortedMiniApps) ? prev : sortedMiniApps))
  }, [sortedMiniApps])

  const launchpadMiniAppsVisible = orderedMiniApps.length > 0

  const handleAppsSortEnd = useCallback(
    ({ oldIndex, newIndex }: { oldIndex: number; newIndex: number }) => {
      const nextItems = arrayMove(appMenuItems, oldIndex, newIndex)
      reorderApps(nextItems.map((item) => item.id))
    },
    [appMenuItems, reorderApps]
  )

  const handleMiniAppsSortEnd = useCallback(
    ({ oldIndex, newIndex }: { oldIndex: number; newIndex: number }) => {
      const nextItems = arrayMove(orderedMiniApps, oldIndex, newIndex)
      setOrderedMiniApps(nextItems)
      reorderMiniAppsByStatus('pinned', nextItems).catch(() => {
        toast.error(t('miniApp.reorder_failed'))
      })
    },
    [orderedMiniApps, reorderMiniAppsByStatus, t]
  )

  const renderMiniAppItem = (app: MiniAppType) => (
    <div
      key={app.appId}
      className={`${LAUNCHPAD_ITEM_CLASS} flex justify-center rounded-lg px-0 py-2 motion-safe:transition-transform motion-safe:duration-200 motion-safe:hover:scale-105 motion-safe:active:scale-95`}>
      <App
        app={app}
        size={56}
        variant="launchpad"
        onOpen={openMiniApp}
        onUpdateStatus={updateAppStatus}
        onHide={hideMiniApp}
        onRemoveCustom={removeCustomMiniApp}
        onToggleSidebarFavorite={toggleMiniApp}
        openActions={getOpenMenuItems(
          {
            url: `/app/mini-app/${encodeURIComponent(app.appId)}`,
            title: app.nameKey ? t(app.nameKey) : app.name,
            icon: app.logoSrc ?? app.logo
          },
          `mini-app.${app.appId}`
        )}
        isPinned
        isSidebarFavorite={miniAppFavoriteIdSet.has(app.appId)}
        isOpened={openedMiniAppIdSet.has(app.appId)}
        isActive={miniAppShow && currentMiniAppId === app.appId}
      />
    </div>
  )

  const renderPluginPageItem = (item: (typeof pluginPageItems)[number]) => (
    <div key={item.id} className={LAUNCHPAD_ITEM_CLASS}>
      <LaunchpadTile
        resourceId={item.id}
        text={item.text}
        menuItems={item.menuItems}
        icon={<PluginIcon icon={item.icon} svgIcon={item.svgIcon} variant="tile" />}
        onClick={() => void navigateToUrl(item.url)}
      />
    </div>
  )

  return (
    <div className="flex h-full min-h-0 flex-col">
      <ScrollArea className="min-h-0 flex-1">
        <div className="mx-auto flex w-full max-w-180 flex-col gap-6 py-6 lg:py-9">
          <section className="flex flex-col gap-2">
            <h2 className="m-0 px-9 py-0 text-sm font-medium text-muted-foreground">{t('launchpad.apps')}</h2>
            <div className={LAUNCHPAD_GRID_CLASS}>
              <Sortable
                items={appMenuItems}
                dragHandle="button"
                itemKey="id"
                layout="grid"
                listStyle={SORTABLE_CONTENTS_STYLE}
                onDragStart={handleSortableDragStart}
                onDragEnd={handleSortableDragSettled}
                onDragCancel={handleSortableDragSettled}
                onSortEnd={handleAppsSortEnd}
                renderItem={(item, state) => (
                  <LaunchpadTile
                    resourceId={item.id}
                    text={item.text}
                    menuItems={item.menuItems}
                    icon={
                      item.iconSrc ? (
                        <img src={item.iconSrc} alt="" className={APP_ICON_CLASS} draggable={false} />
                      ) : (
                        <SidebarIcon icon={item.id} size={26} aria-hidden />
                      )
                    }
                    onClick={() => openLaunchpadItem(item.id)}
                    draggable
                    dragHandleRef={state.dragHandleProps?.ref}
                    suppressTooltip={state.dragging || state.overlay}
                  />
                )}
              />
            </div>
          </section>

          {pluginPageItems.length > 0 && (
            <section className="flex flex-col gap-2">
              <h2 className="m-0 px-9 py-0 text-sm font-medium text-muted-foreground">
                <Button
                  type="button"
                  variant="ghost"
                  className="inline min-h-0 rounded-sm p-0 align-baseline text-inherit [font:inherit] hover:bg-transparent hover:text-foreground focus-visible:bg-transparent focus-visible:text-foreground"
                  onClick={() => void navigateToUrl('/app/marketplace/plugins')}>
                  {t('settings.plugins.title')}
                </Button>
              </h2>
              <div className={LAUNCHPAD_GRID_CLASS}>{pluginPageItems.map((item) => renderPluginPageItem(item))}</div>
            </section>
          )}

          {launchpadMiniAppsVisible && (
            <section className="flex flex-col gap-2">
              <h2 className="m-0 px-9 py-0 text-sm font-medium text-muted-foreground">
                <Button
                  type="button"
                  variant="ghost"
                  className="inline min-h-0 rounded-sm p-0 align-baseline text-inherit [font:inherit] hover:bg-transparent hover:text-foreground focus-visible:bg-transparent focus-visible:text-foreground"
                  onClick={() => openLaunchpadItem('mini_app')}>
                  {t('launchpad.miniApps')}
                </Button>
              </h2>
              <div className={LAUNCHPAD_GRID_CLASS}>
                <Sortable
                  items={orderedMiniApps}
                  itemKey="appId"
                  layout="grid"
                  listStyle={SORTABLE_CONTENTS_STYLE}
                  onDragStart={handleSortableDragStart}
                  onDragEnd={handleSortableDragSettled}
                  onDragCancel={handleSortableDragSettled}
                  onSortEnd={handleMiniAppsSortEnd}
                  renderItem={(app) => renderMiniAppItem(app)}
                />
              </div>
            </section>
          )}
        </div>
      </ScrollArea>
    </div>
  )
}

/** Same pinned mini app objects in the same order. */
function sameMiniAppItems(a: MiniAppType[], b: MiniAppType[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}
