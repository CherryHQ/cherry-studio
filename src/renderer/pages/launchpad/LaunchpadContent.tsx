import { arrayMove } from '@dnd-kit/helpers'
import { ExternalLink } from 'lucide-react'
import {
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState
} from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  IndicatorLight,
  ScrollArea,
  SearchInput,
  Separator,
  Sortable,
  type SortableDragHandleProps,
  Tooltip
} from '@cherrystudio/ui'
import { type SidebarActivationGateway, useSidebarActivationGateway } from '@renderer/components/app/sidebarShortcuts'
import { CommandContextMenu, type MenuAction } from '@renderer/components/command'
import SidebarShortcutIcon from '@renderer/components/icons/SidebarShortcutIcon'
import { OpenInNewWindowIcon } from '@renderer/components/icons/WindowIcons'
import { LaunchpadAppIcon } from '@renderer/components/LaunchpadAppIcon'
import App from '@renderer/components/MiniApp/MiniApp'
import { PluginIcon } from '@renderer/components/plugins/PluginIcon'
import { buildPluginPageUrl, encodePluginPageShortcutResourceId } from '@renderer/components/plugins/pluginPageRoute'
import { useMiniApps } from '@renderer/hooks/useMiniApps'
import { useSidebarAvailable } from '@renderer/hooks/useSidebarAvailable'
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
import { matchesSearchText } from '@renderer/utils/pinyin'
import { appLaunchpadPageSlot } from '@renderer/utils/pluginUi'
import type { SidebarAppId } from '@renderer/utils/sidebar'
import { createSidebarShortcutTarget, SIDEBAR_SHORTCUT_PROVIDER_IDS } from '@renderer/utils/sidebar'
import { cn } from '@renderer/utils/style'
import type { MiniApp as MiniAppType } from '@shared/data/types/miniApp'

import { useLaunchpadCatalog } from './hooks/useLaunchpadCatalog'

const LAUNCHPAD_ITEM_CLASS = 'mx-auto w-[92px]'
const LAUNCHPAD_SECTION_GRID_CLASS =
  'grid grid-cols-[repeat(auto-fill,minmax(max(92px,calc((100%_-_40px)/6)),1fr))] gap-2 px-2 [&_[aria-roledescription=draggable]]:rounded-2xl'
const LAUNCHPAD_SECTION_HEADING_CLASS = 'm-0 px-9 py-0 text-sm font-medium text-muted-foreground'
const LAUNCHPAD_SECTION_SEPARATOR_CLASS = 'mx-9 bg-border-subtle data-[orientation=horizontal]:w-auto'
const LAUNCHPAD_SECTION_LINK_CLASS =
  'inline min-h-0 rounded-sm p-0 align-baseline text-inherit [font:inherit] hover:bg-transparent hover:text-foreground focus-visible:bg-transparent focus-visible:text-foreground'
const LAUNCHPAD_ROW_HEIGHT = 120
const LAUNCHPAD_PAGINATION_HEIGHT = 44
const POINTER_GESTURE_THRESHOLD = 48
const WHEEL_GESTURE_THRESHOLD = 20
const WHEEL_GESTURE_IDLE_MS = 140
const SORTABLE_CONTENTS_STYLE = { display: 'contents' } as const

function useLabelOverflow(text: string) {
  const [element, labelRef] = useState<HTMLSpanElement | null>(null)
  const [isOverflowing, setIsOverflowing] = useState(false)
  const remeasure = useCallback(() => {
    if (element) setIsOverflowing(element.scrollWidth > element.clientWidth + 1)
  }, [element])

  useEffect(() => {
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
  dragHandleRef?: SortableDragHandleProps['ref']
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
    <div className={LAUNCHPAD_ITEM_CLASS}>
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
            className="group flex w-full min-w-0 cursor-pointer flex-col items-center gap-2 rounded-2xl px-1 py-2 text-center outline-none motion-safe:transition-transform motion-safe:duration-200 motion-safe:hover:scale-105 motion-safe:focus-visible:scale-105 motion-safe:active:scale-95">
            <span className="relative flex size-14 items-center justify-center">{icon}</span>
            <span ref={labelRef} className="w-full truncate text-sm text-foreground">
              {text}
            </span>
          </button>
        </CommandContextMenu>
      </Tooltip>
    </div>
  )
}

/** The light that an open mini app has. */
function RunningLight({ useRunning }: { useRunning: () => boolean }) {
  if (!useRunning()) return null
  return (
    <span className="absolute -right-[3px] -bottom-[3px] rounded-full bg-background p-[3px] shadow-[0_0_0_1px_var(--border-subtle)]">
      <IndicatorLight color="var(--success)" size={6} />
    </span>
  )
}

export function LaunchpadContent({
  compact = false,
  onOpen,
  onDismiss
}: {
  compact?: boolean
  onOpen: (url: string) => void
  onDismiss?: () => void
}) {
  const itemClassName = LAUNCHPAD_ITEM_CLASS
  const searchRef = useRef<HTMLInputElement>(null)
  const isOverlay = !!onDismiss
  useEffect(() => {
    if (isOverlay) searchRef.current?.focus()
  }, [isOverlay])
  const [query, setQuery] = useState('')
  const [page, setPage] = useState(0)
  const updateQuery = (value: string) => {
    setQuery(value)
    setPage(0)
  }
  const [layout, setLayout] = useState({ columns: 7, rows: 3, pagedRows: 3 })
  const gridAreaRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const gridArea = gridAreaRef.current
    if (!gridArea) return
    const observer = new ResizeObserver(
      ([
        {
          contentRect: { width, height }
        }
      ]) => {
        const columns = Math.max(1, Math.min(7, Math.floor(width / 120)))
        const rows = Math.max(1, Math.floor(height / LAUNCHPAD_ROW_HEIGHT))
        const pagedRows = Math.max(1, Math.floor((height - LAUNCHPAD_PAGINATION_HEIGHT) / LAUNCHPAD_ROW_HEIGHT))
        setLayout((previous) =>
          previous.columns === columns && previous.rows === rows && previous.pagedRows === pagedRows
            ? previous
            : { columns, rows, pagedRows }
        )
      }
    )
    observer.observe(gridArea)
    return () => observer.disconnect()
  }, [])
  const sidebarAvailable = useSidebarAvailable()
  const { t } = useTranslation()
  const { openWorkspace } = useSidebarActivationGateway()
  const canOpenTabs = useWindowFrame().mode === 'embedded'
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
  const { apps, miniApps: sortedMiniApps, reorderApps } = useLaunchpadCatalog(pinned)
  const uiPluginSnapshot = useUiPluginRegistrySnapshot(uiPluginRegistry)
  const pluginPageEntries = useMemo(() => {
    uiPluginSnapshot.version
    return uiPluginRegistry.getExtensions(appLaunchpadPageSlot)
  }, [uiPluginSnapshot.version])
  const pluginPageIds = useMemo(() => pluginPageEntries.map((entry) => entry.pluginId), [pluginPageEntries])
  const pluginI18nVersion = usePluginsI18nVersion(pluginPageIds)
  const suppressClickUntilRef = useRef(0)
  const draggedItemIdRef = useRef<string | null>(null)
  const isSortingRef = useRef(false)
  const wheelGestureRef = useRef({ delta: 0, lastEventAt: 0, lastPageDirection: 0 })
  const gridDragRef = useRef<{ pointerId: number; x: number; y: number } | null>(null)
  const suppressGridClickRef = useRef(false)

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
    isSortingRef.current = true
    draggedItemIdRef.current = String(event.activeId)
    suppressClickUntilRef.current = Date.now() + 500
  }, [])

  // The pointer sensor fires a synthetic click on the dragged element after drop;
  // refresh the window on settle so the click is still suppressed after long drags.
  const handleSortableDragSettled = useCallback(() => {
    isSortingRef.current = false
    suppressClickUntilRef.current = Date.now() + 500
  }, [])

  // Only swallow the post-drag click on the item that was actually dragged.
  const shouldSuppressLaunchClick = useCallback(
    (id: string) => id === draggedItemIdRef.current && Date.now() < suppressClickUntilRef.current,
    []
  )

  const openMiniApp = useCallback(
    (appId: string) => {
      if (shouldSuppressLaunchClick(appId)) return

      onOpen(`/app/mini-app/${appId}`)
    },
    [onOpen, shouldSuppressLaunchClick]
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
    (destination: Parameters<SidebarActivationGateway['openWorkspace']>[0], id: string): MenuAction[] =>
      isOverlay
        ? []
        : [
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
    [canOpenTabs, isOverlay, openWorkspace, t]
  )

  const appMenuItems = useMemo(
    () =>
      apps
        .filter(({ id }) => !compact || (id !== 'assistants' && id !== 'agents'))
        .map((app) => {
          const pinned = isPinned(createSidebarShortcutTarget(SIDEBAR_SHORTCUT_PROVIDER_IDS.APP, app.id))
          const menuItems = getOpenMenuItems({ url: app.url, title: app.label }, app.id)
          if (sidebarAvailable) {
            menuItems.push({
              type: 'command',
              id: `launchpad.${pinned ? 'unpin-from-sidebar' : 'pin-to-sidebar'}.${app.id}`,
              label: t(pinned ? 'launchpad.unpin_from_sidebar' : 'launchpad.pin_to_sidebar'),
              icon: <SidebarShortcutIcon size={14} pinned={pinned} />,
              run: () => (pinned ? unpinFromSidebar(app.id) : pinToSidebar(app.id))
            })
          }
          return { ...app, menuItems }
        }),
    [apps, compact, getOpenMenuItems, isPinned, pinToSidebar, sidebarAvailable, t, unpinFromSidebar]
  )

  const pluginPageItems = useMemo(() => {
    pluginI18nVersion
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
        run: entry.contribution.run,
        useRunning: entry.contribution.useRunning,
        menuItems: [
          ...(entry.contribution.run
            ? []
            : getOpenMenuItems(
                {
                  url,
                  title,
                  matchesCurrent: (tabUrl) => parseAppRouteUrl(tabUrl)?.pathname === url,
                  matchesTab: (tabUrl) => parseAppRouteUrl(tabUrl)?.pathname === url
                },
                `plugin.${entry.pluginId}.${entry.contribution.id}`
              )),
          ...(sidebarAvailable
            ? [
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
              ]
            : [])
        ] satisfies MenuAction[]
      }
    })
  }, [getOpenMenuItems, isPinned, pluginI18nVersion, pluginPageEntries, setPinned, sidebarAvailable, t])

  // Keep the dropped order visible while the asynchronous order-key update settles.
  const [orderedMiniApps, setOrderedMiniApps] = useState(sortedMiniApps)
  useEffect(() => {
    setOrderedMiniApps((prev) => (sameMiniAppItems(prev, sortedMiniApps) ? prev : sortedMiniApps))
  }, [sortedMiniApps])

  const search = query.trim()
  const filteredApps = appMenuItems.filter((app) => matchesSearchText(app.label, search))
  const filteredMiniApps = orderedMiniApps.filter((app) =>
    matchesSearchText(app.nameKey ? t(app.nameKey) : app.name, search)
  )
  const filteredPlugins = pluginPageItems.filter((item) => matchesSearchText(item.text, search))
  // In the compact grid plugin pages belong with apps, and mini apps start on a fresh row.
  const appCount = filteredApps.length + filteredPlugins.length
  const miniAppStart = Math.ceil(appCount / layout.columns) * layout.columns
  const slotCount = miniAppStart + filteredMiniApps.length
  const needsPagination = compact && slotCount > layout.columns * layout.rows
  const pageSize = layout.columns * (needsPagination ? layout.pagedRows : layout.rows)
  const pageCount = Math.max(1, Math.ceil(slotCount / pageSize))
  const currentPage = Math.min(page, pageCount - 1)
  const turnPage = (direction: number) =>
    setPage((previousPage) => {
      const current = Math.min(previousPage, pageCount - 1)
      return Math.max(0, Math.min(current + direction, pageCount - 1))
    })

  const onPageWheel = useEffectEvent((event: WheelEvent) => {
    if (!needsPagination || isSortingRef.current || event.ctrlKey || event.defaultPrevented) return
    const delta = event.shiftKey ? event.deltaX || event.deltaY : event.deltaX
    if (!delta || (!event.shiftKey && Math.abs(delta) <= Math.abs(event.deltaY))) return
    event.preventDefault()

    const now = Date.now()
    if (now - wheelGestureRef.current.lastEventAt > WHEEL_GESTURE_IDLE_MS) {
      wheelGestureRef.current = { delta: 0, lastEventAt: now, lastPageDirection: 0 }
    }
    const gesture = wheelGestureRef.current
    gesture.lastEventAt = now
    if (Math.sign(delta) === gesture.lastPageDirection) {
      gesture.delta = 0
      return
    }

    const unit =
      event.deltaMode === WheelEvent.DOM_DELTA_LINE
        ? 16
        : event.deltaMode === WheelEvent.DOM_DELTA_PAGE
          ? gridAreaRef.current?.clientWidth || WHEEL_GESTURE_THRESHOLD
          : 1
    gesture.delta += delta * unit
    if (Math.abs(gesture.delta) < WHEEL_GESTURE_THRESHOLD) return
    gesture.lastPageDirection = Math.sign(gesture.delta)
    gesture.delta = 0
    turnPage(gesture.lastPageDirection)
  })

  useEffect(() => {
    const gridArea = gridAreaRef.current
    if (!gridArea) return
    gridArea.addEventListener('wheel', onPageWheel, { passive: false })
    return () => gridArea.removeEventListener('wheel', onPageWheel)
  }, [])

  const handleGridPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget || event.pointerType !== 'mouse' || event.button !== 0) return
    suppressGridClickRef.current = false
    if (!needsPagination) return
    gridDragRef.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY }
    event.currentTarget.setPointerCapture(event.pointerId)
    event.preventDefault()
  }

  const handleGridPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const start = gridDragRef.current
    if (!start || start.pointerId !== event.pointerId) return
    gridDragRef.current = null
    const dx = event.clientX - start.x
    const dy = event.clientY - start.y
    if (Math.max(Math.abs(dx), Math.abs(dy)) < POINTER_GESTURE_THRESHOLD) return
    suppressGridClickRef.current = true
    if (Math.abs(dx) > Math.abs(dy)) turnPage(-Math.sign(dx))
  }

  const start = currentPage * pageSize
  const pageItems = <T,>(items: T[], offset: number) =>
    items.slice(Math.max(0, start - offset), Math.max(0, start + pageSize - offset))
  const visibleApps = compact ? pageItems(filteredApps, 0) : filteredApps
  const visibleMiniApps = compact ? pageItems(filteredMiniApps, miniAppStart) : filteredMiniApps
  const visiblePlugins = pageItems(filteredPlugins, filteredApps.length)
  const showDivider = start < miniAppStart && visibleMiniApps.length > 0
  const rowsBeforeDivider = (miniAppStart - start) / layout.columns

  const handleAppsSortEnd = useCallback(
    ({ oldIndex, newIndex }: { oldIndex: number; newIndex: number }) => {
      const nextItems = arrayMove(
        appMenuItems,
        appMenuItems.findIndex((item) => item.id === visibleApps[oldIndex]?.id),
        appMenuItems.findIndex((item) => item.id === visibleApps[newIndex]?.id)
      )
      reorderApps(nextItems.map((item) => item.id))
    },
    [appMenuItems, reorderApps, visibleApps]
  )

  const handleMiniAppsSortEnd = useCallback(
    ({ oldIndex, newIndex }: { oldIndex: number; newIndex: number }) => {
      const nextItems = arrayMove(
        orderedMiniApps,
        orderedMiniApps.findIndex((item) => item.appId === visibleMiniApps[oldIndex]?.appId),
        orderedMiniApps.findIndex((item) => item.appId === visibleMiniApps[newIndex]?.appId)
      )
      setOrderedMiniApps(nextItems)
      reorderMiniAppsByStatus('pinned', nextItems).catch(() => {
        toast.error(t('miniApp.reorder_failed'))
      })
    },
    [orderedMiniApps, reorderMiniAppsByStatus, t, visibleMiniApps]
  )

  const renderAppMenuItem = (
    item: (typeof appMenuItems)[number],
    state?: { dragging: boolean; overlay: boolean; dragHandleProps?: SortableDragHandleProps }
  ) => (
    <LaunchpadTile
      key={item.id}
      resourceId={item.id}
      text={item.label}
      menuItems={item.menuItems}
      icon={<LaunchpadAppIcon src={item.iconSrc} size={56} className="relative overflow-hidden" />}
      onClick={() => {
        if (!shouldSuppressLaunchClick(item.id)) onOpen(item.url)
      }}
      draggable={!!state}
      dragHandleRef={state?.dragHandleProps?.ref}
      suppressTooltip={state?.dragging || state?.overlay}
    />
  )

  const renderMiniAppItem = (app: MiniAppType) => (
    <div
      key={app.appId}
      className={`${itemClassName} flex justify-center rounded-[8px] px-0 py-2 transition-transform duration-200 hover:scale-105 active:scale-95 motion-reduce:transition-none`}>
      <App
        app={app}
        size={56}
        variant="launchpad-overlay"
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
    <LaunchpadTile
      key={item.id}
      resourceId={item.id}
      text={item.text}
      menuItems={item.menuItems}
      onClick={() => {
        if (!item.run) return onOpen(item.url)
        onDismiss?.()
        item.run()
      }}
      icon={
        <>
          <span className="relative flex size-14 items-center justify-center overflow-hidden rounded-2xl bg-muted">
            <span className="flex size-full items-center justify-center overflow-hidden rounded-[inherit]">
              <PluginIcon icon={item.icon} svgIcon={item.svgIcon} variant="tile" />
            </span>
          </span>
          {item.useRunning && <RunningLight useRunning={item.useRunning} />}
        </>
      }
    />
  )

  const searchInput = (
    <SearchInput
      ref={searchRef}
      aria-label={t('common.search')}
      placeholder={t('common.search')}
      value={query}
      onChange={(event) => updateQuery(event.target.value)}
      onClear={() => {
        updateQuery('')
        searchRef.current?.focus()
      }}
      clearLabel={t('globalSearch.clear')}
      className={compact ? 'text-center focus-visible:text-left' : 'text-left'}
      containerClassName="rounded-full border-border/50 bg-background/35 backdrop-blur-sm"
    />
  )
  const appTiles = search ? (
    visibleApps.map((item) => renderAppMenuItem(item))
  ) : (
    <Sortable
      items={visibleApps}
      dragHandle="button"
      itemKey="id"
      layout="grid"
      listStyle={SORTABLE_CONTENTS_STYLE}
      onDragStart={handleSortableDragStart}
      onDragEnd={handleSortableDragSettled}
      onDragCancel={handleSortableDragSettled}
      onSortEnd={handleAppsSortEnd}
      renderItem={renderAppMenuItem}
    />
  )
  const miniAppTiles = search ? (
    visibleMiniApps.map(renderMiniAppItem)
  ) : (
    <Sortable
      items={visibleMiniApps}
      itemKey="appId"
      layout="grid"
      listStyle={SORTABLE_CONTENTS_STYLE}
      onDragStart={handleSortableDragStart}
      onDragEnd={handleSortableDragSettled}
      onDragCancel={handleSortableDragSettled}
      onSortEnd={handleMiniAppsSortEnd}
      renderItem={(item) => renderMiniAppItem(item)}
    />
  )

  if (!compact) {
    return (
      <ScrollArea className="min-h-0 flex-1">
        <div className="mx-auto flex w-full max-w-180 flex-col gap-6 py-6 lg:py-9">
          <div className="mx-auto w-full max-w-72">{searchInput}</div>
          <div className="flex flex-col gap-3">
            {filteredApps.length > 0 && (
              <section aria-label={t('launchpad.apps')} className="flex flex-col gap-2">
                <h2 className={LAUNCHPAD_SECTION_HEADING_CLASS}>{t('launchpad.apps')}</h2>
                <div className={LAUNCHPAD_SECTION_GRID_CLASS}>{appTiles}</div>
              </section>
            )}
            {filteredApps.length > 0 && filteredPlugins.length > 0 && (
              <Separator className={LAUNCHPAD_SECTION_SEPARATOR_CLASS} />
            )}
            {filteredPlugins.length > 0 && (
              <section aria-label={t('settings.plugins.title')} className="flex flex-col gap-2">
                <h2 className={LAUNCHPAD_SECTION_HEADING_CLASS}>
                  <Button
                    type="button"
                    variant="ghost"
                    className={LAUNCHPAD_SECTION_LINK_CLASS}
                    onClick={() => onOpen('/app/marketplace/plugins')}>
                    {t('settings.plugins.title')}
                  </Button>
                </h2>
                <div className={LAUNCHPAD_SECTION_GRID_CLASS}>{filteredPlugins.map(renderPluginPageItem)}</div>
              </section>
            )}
            {filteredMiniApps.length > 0 && (filteredApps.length > 0 || filteredPlugins.length > 0) && (
              <Separator className={LAUNCHPAD_SECTION_SEPARATOR_CLASS} />
            )}
            {filteredMiniApps.length > 0 && (
              <section aria-label={t('launchpad.miniApps')} className="flex flex-col gap-2">
                <h2 className={LAUNCHPAD_SECTION_HEADING_CLASS}>
                  <Button
                    type="button"
                    variant="ghost"
                    className={LAUNCHPAD_SECTION_LINK_CLASS}
                    onClick={() => onOpen('/app/mini-app')}>
                    {t('launchpad.miniApps')}
                  </Button>
                </h2>
                <div className={LAUNCHPAD_SECTION_GRID_CLASS}>{miniAppTiles}</div>
              </section>
            )}
            {filteredApps.length + filteredPlugins.length + filteredMiniApps.length === 0 && (
              <p role="status" className="self-center text-muted-foreground">
                {t('common.no_results')}
              </p>
            )}
          </div>
        </div>
      </ScrollArea>
    )
  }

  return (
    <div
      className="flex h-full min-h-0 flex-col items-center px-6 pt-12 pb-6 text-foreground sm:px-12"
      onClick={(event) => {
        if (event.target === event.currentTarget || event.target === gridAreaRef.current) onDismiss?.()
      }}>
      <div className="relative mb-8 w-full max-w-72 shrink-0">{searchInput}</div>
      <div ref={gridAreaRef} className="flex min-h-0 w-full flex-1 flex-col items-center">
        <ScrollArea
          className="w-full max-w-[900px] flex-1"
          viewportProps={{ className: 'flex flex-col' }}
          contentProps={{ className: 'flex flex-1 flex-col' }}>
          <div
            role="region"
            aria-label={t('launchpad.apps')}
            className="grid w-full flex-1 content-start justify-items-center gap-x-2"
            style={{
              gridTemplateColumns: `repeat(${layout.columns}, minmax(0, 1fr))`,
              gridTemplateRows: showDivider ? `repeat(${rowsBeforeDivider}, ${LAUNCHPAD_ROW_HEIGHT}px) 0px` : undefined,
              gridAutoRows: `${LAUNCHPAD_ROW_HEIGHT}px`
            }}
            onPointerDown={handleGridPointerDown}
            onPointerUp={handleGridPointerUp}
            onLostPointerCapture={(event) => {
              if (gridDragRef.current?.pointerId === event.pointerId) gridDragRef.current = null
            }}
            onClick={(event) => {
              if (event.target !== event.currentTarget) return
              if (!suppressGridClickRef.current) onDismiss?.()
              suppressGridClickRef.current = false
            }}>
            {slotCount === 0 ? (
              <p role="status" className="col-span-full self-center text-muted-foreground">
                {t('common.no_results')}
              </p>
            ) : null}
            {appTiles}
            {visiblePlugins.map(renderPluginPageItem)}
            {showDivider && (
              <Separator
                decorative={false}
                className="pointer-events-none col-span-full max-w-[calc(100%-4.5rem)] -translate-y-3"
              />
            )}
            {miniAppTiles}
          </div>
        </ScrollArea>
        {needsPagination && (
          <nav
            aria-label={t('title.launchpad')}
            className="flex shrink-0 items-center justify-center self-center pt-4"
            style={{ height: LAUNCHPAD_PAGINATION_HEIGHT }}>
            {Array.from({ length: pageCount }, (_, index) => (
              <Button
                key={index}
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={`${index + 1} / ${pageCount}`}
                aria-current={index === currentPage ? 'page' : undefined}
                onClick={() => setPage(index)}
                className="group w-6 rounded-full hover:bg-transparent focus-visible:bg-transparent">
                <span
                  className={cn(
                    'size-1.5 rounded-full group-focus-visible:scale-125 group-focus-visible:bg-primary',
                    index === currentPage
                      ? 'bg-foreground'
                      : 'bg-foreground/30 group-hover:scale-115 motion-safe:transition-transform'
                  )}
                />
              </Button>
            ))}
          </nav>
        )}
      </div>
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
