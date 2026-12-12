import { arrayMove } from '@dnd-kit/helpers'
import { Menu, PackagePlus, Plus } from 'lucide-react'
import type { FC } from 'react'
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import BeatLoader from 'react-spinners/BeatLoader'

import {
  Button,
  EmptyState,
  ScrollArea,
  SearchInput,
  Sortable,
  type SortableAccessibility,
  type SortableItemId,
  Tooltip,
  useDropzone
} from '@cherrystudio/ui'
import { InstallConsentDialog } from '@renderer/components/MiniApp/InstallConsentDialog'
import App from '@renderer/components/MiniApp/MiniApp'
import { Navbar, NavbarCenter } from '@renderer/components/Navbar'
import { useTabs } from '@renderer/hooks/tab'
import { useExitPresence } from '@renderer/hooks/useExitPresence'
import { useMiniAppInstallPreview } from '@renderer/hooks/useMiniAppInstallPreview'
import { useMiniApps } from '@renderer/hooks/useMiniApps'
import { useSidebarShortcuts } from '@renderer/hooks/useSidebarShortcuts'
import { toast } from '@renderer/services/toast'
import { createSidebarShortcutTarget, SIDEBAR_SHORTCUT_PROVIDER_IDS } from '@renderer/utils/sidebar'
import { isDataApiError } from '@shared/data/api/errors'
import type { MiniApp } from '@shared/data/types/miniApp'

import InstallMiniAppPanel from './InstallMiniAppPanel'
import MiniAppDisplaySettings from './MiniAppSettings/MiniAppDisplaySettings'
import MiniAppListPair from './MiniAppSettings/MiniAppListPair'
import MiniAppSettingsPanel from './MiniAppSettings/MiniAppSettingsPanel'
import { useMiniAppVisibility } from './MiniAppSettings/useMiniAppVisibility'
import NewMiniAppPanel from './NewMiniAppPanel'
import { useBuiltinMiniApps } from './useBuiltinMiniApps'
import { useMiniAppPackageDrop } from './useMiniAppPackageDrop'

const MINI_APPS_LOADING_COLOR = 'var(--muted-foreground)'
const SORTABLE_CONTENTS_STYLE = { display: 'contents' } as const

const MiniAppsPage: FC = () => {
  const { t, i18n } = useTranslation()
  const [search, setSearch] = useState('')
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [newAppOpen, setNewAppOpen] = useState(false)
  // Non-null mounts the consent dialog for that builtin app; the toolbar has no install entry.
  const [install, setInstall] = useState<{ builtinAppId: string } | null>(null)
  const installPanel = useExitPresence(install)
  const [editingApp, setEditingApp] = useState<MiniApp | null>(null)
  const {
    allApps,
    miniApps,
    pinned,
    openedKeepAliveMiniApps,
    currentMiniAppId,
    miniAppShow,
    isLoading,
    error,
    updateAppStatus,
    hideMiniApp,
    removeCustomMiniApp,
    reorderMiniAppsByStatus
  } = useMiniApps()
  const [orderedApps, setOrderedApps] = useState(miniApps)
  const [isReordering, setIsReordering] = useState(false)
  useEffect(() => {
    setOrderedApps(miniApps)
  }, [miniApps])

  const { shortcuts, setPinned } = useSidebarShortcuts()
  const { openTab } = useTabs()
  const openTabRef = useRef(openTab)
  openTabRef.current = openTab
  const miniAppsRef = useRef(miniApps)
  miniAppsRef.current = miniApps
  const getAppDisplayName = useCallback(
    (appId: SortableItemId): string | undefined => {
      const app = miniAppsRef.current.find((candidate) => candidate.appId === appId)
      return app?.nameKey ? t(app.nameKey) : app?.name
    },
    [t]
  )
  const pinnedIds = useMemo(() => new Set(pinned.map((app) => app.appId)), [pinned])
  const openedIds = useMemo(() => new Set(openedKeepAliveMiniApps.map((app) => app.appId)), [openedKeepAliveMiniApps])
  const sidebarFavoriteIds = useMemo(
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
  const toggleMiniApp = useCallback(
    (appId: string) => {
      setPinned(
        createSidebarShortcutTarget(SIDEBAR_SHORTCUT_PROVIDER_IDS.MINI_APP, appId),
        !sidebarFavoriteIds.has(appId),
        getAppDisplayName(appId)
      )
    },
    [getAppDisplayName, setPinned, sidebarFavoriteIds]
  )
  const openMiniApp = useCallback((appId: string, displayName: string, icon?: string) => {
    openTabRef.current(`/app/mini-app/${appId}`, {
      title: displayName,
      icon
    })
  }, [])
  const editCustomApp = useCallback((appId: string) => {
    const app = miniAppsRef.current.find((candidate) => candidate.appId === appId)
    if (app) setEditingApp(app)
  }, [])
  const visibility = useMiniAppVisibility()
  const droppedInstall = useMiniAppInstallPreview(() => undefined)
  const droppedPreview = useExitPresence(droppedInstall.preview)
  const packageDropzone = useMiniAppPackageDrop(droppedInstall.settle)
  const hasOpenDialog =
    settingsOpen || newAppOpen || editingApp !== null || install !== null || droppedInstall.preview !== null
  const pageDropDisabled = hasOpenDialog || droppedInstall.busy
  // EVERY row, not `miniApps`: a disabled official app is still installed.
  const builtinApps = useBuiltinMiniApps(allApps, i18n.language)

  const isSearching = search.length > 0
  const dragDisabled = isSearching || isReordering
  const filteredApps = isSearching
    ? orderedApps.filter(
        (app) =>
          app.name.toLowerCase().includes(search.toLowerCase()) ||
          (app.nameKey && t(app.nameKey).toLowerCase().includes(search.toLowerCase())) ||
          app.url.includes(search.toLowerCase())
      )
    : orderedApps
  const filteredBuiltins = search
    ? builtinApps.filter((entry) => entry.name.toLowerCase().includes(search.toLowerCase()))
    : builtinApps

  const dragAccessibility = useMemo<SortableAccessibility>(
    () => ({
      screenReaderInstructions: { draggable: t('miniApp.drag.instructions') },
      announcements: {
        onDragStart: ({ activeId }) => {
          const name = getAppDisplayName(activeId)
          return name ? t('chat.input.toolbar.drag.picked_up', { name }) : undefined
        },
        onDragOver: ({ activeId, overId }) => {
          if (overId === null) return undefined
          const name = getAppDisplayName(activeId)
          const over = getAppDisplayName(overId)
          return name && over ? t('chat.input.toolbar.drag.over', { name, over }) : undefined
        },
        onDragEnd: ({ activeId }) => {
          const name = getAppDisplayName(activeId)
          return name ? t('chat.input.toolbar.drag.dropped', { name }) : undefined
        },
        onDragCancel: ({ activeId }) => {
          const name = getAppDisplayName(activeId)
          return name ? t('chat.input.toolbar.drag.cancelled', { name }) : undefined
        }
      }
    }),
    [getAppDisplayName, t]
  )
  const handleDisabledDragHandleKeyDownCapture = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget) return
    const key = event.key.toLowerCase()
    if (key === ' ' || key === 'spacebar' || key === 'space' || key === 'enter') event.preventDefault()
  }, [])

  const handleMiniAppsSortEnd = useCallback(
    ({ oldIndex, newIndex }: { oldIndex: number; newIndex: number }) => {
      if (dragDisabled || oldIndex === newIndex) return
      const nextApps = arrayMove(orderedApps, oldIndex, newIndex)
      setOrderedApps(nextApps)
      setIsReordering(true)
      reorderMiniAppsByStatus('visible', nextApps)
        .catch(() => {
          setOrderedApps(miniAppsRef.current)
          toast.error(t('miniApp.reorder_failed'))
        })
        .finally(() => {
          setIsReordering(false)
        })
    },
    [dragDisabled, orderedApps, reorderMiniAppsByStatus, t]
  )

  const handleContextMenu = (e: React.MouseEvent) => {
    e.preventDefault()
  }

  const closeCustomAppPanel = () => {
    setNewAppOpen(false)
    setEditingApp(null)
  }

  const openCreateAppPanel = () => {
    setEditingApp(null)
    setNewAppOpen(true)
  }

  const { getRootProps, isDragActive } = useDropzone({
    ...packageDropzone,
    disabled: pageDropDisabled
  })

  useEffect(() => {
    if (droppedInstall.error) {
      toast.error(t(droppedInstall.error.key, droppedInstall.error.params))
    }
  }, [droppedInstall.error, t])

  return (
    <div
      {...getRootProps()}
      data-ui="mini-apps.view"
      className="relative flex h-full min-h-0 flex-1 flex-col text-foreground"
      onContextMenu={handleContextMenu}>
      {isDragActive && !pageDropDisabled && (
        <div
          role="status"
          aria-live="polite"
          data-ui="mini-apps.drop-overlay"
          className="pointer-events-none absolute inset-3 z-50 flex items-center justify-center rounded-xl border-2 border-border-strong border-dashed bg-card">
          <div className="flex max-w-sm flex-col items-center gap-3 px-6 text-center">
            <span className="flex size-12 items-center justify-center rounded-full bg-accent">
              <PackagePlus className="size-6 text-muted-foreground" strokeWidth={1.5} />
            </span>
            <p className="font-medium text-foreground text-sm">{t('miniApp.install.drop_here')}</p>
            <p className="text-muted-foreground text-xs">{t('miniApp.install.pick_hint')}</p>
          </div>
        </div>
      )}
      <Navbar>
        <NavbarCenter className="border-r-0">{t('miniApp.title')}</NavbarCenter>
      </Navbar>

      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        {/* Top-right action buttons */}
        <div className="flex shrink-0 items-start justify-end p-3">
          <div className="flex items-center gap-1">
            <Tooltip content={t('miniApp.add.title')}>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={t('miniApp.add.title')}
                onClick={openCreateAppPanel}
                className="text-muted-foreground">
                <Plus size={14} />
              </Button>
            </Tooltip>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={t('settings.miniApps.display_title')}
              onClick={() => setSettingsOpen(true)}
              className="text-muted-foreground">
              <Menu size={14} />
            </Button>
          </div>
        </div>

        {/* Search */}
        <div className="-mt-2 px-8">
          <div className="mx-auto max-w-lg">
            <SearchInput
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onClear={() => setSearch('')}
              placeholder={t('common.search')}
              clearLabel={t('common.clear')}
            />
          </div>
        </div>

        {/* Body: loading / error / empty / grid */}
        <ScrollArea
          contentProps={{ className: 'px-8 pb-10' }}

          className="min-h-0 flex-1">
          <div className="mx-auto flex min-h-full w-full max-w-6xl flex-col">
            {isLoading ? (
              <div className="flex flex-1 items-center justify-center">
                <BeatLoader color={MINI_APPS_LOADING_COLOR} size={8} />
              </div>
            ) : error ? (
              <div className="flex flex-1 items-center justify-center text-muted-foreground text-xs">
                {isDataApiError(error) ? error.message : t('common.error')}
              </div>
            ) : filteredApps.length === 0 && filteredBuiltins.length === 0 ? (
              <div className="flex flex-1 items-center justify-center">
                <EmptyState title={search ? t('common.no_results') : t('miniApp.title')} />
              </div>
            ) : (
              <>
                {filteredApps.length > 0 && (
                  <div className="grid w-full grid-cols-[repeat(auto-fill,minmax(84px,92px))] justify-center gap-x-4 gap-y-8 px-2 pt-12 pb-8 sm:gap-x-5 md:gap-x-6">
                    <Sortable
                      key={i18n.resolvedLanguage ?? i18n.language}
                      items={filteredApps}
                      itemKey="appId"
                      layout="grid"
                      listStyle={SORTABLE_CONTENTS_STYLE}
                      dragHandle
                      accessibility={dragAccessibility}
                      onSortEnd={handleMiniAppsSortEnd}
                      renderItem={(app, { dragHandleProps }) => (
                        <div
                          ref={dragHandleProps?.ref}
                          role="group"
                          tabIndex={-1}
                          className="outline-none"
                          data-no-dnd={dragDisabled ? '' : undefined}
                          onKeyDownCapture={dragDisabled ? handleDisabledDragHandleKeyDownCapture : undefined}>
                          <App
                            app={app}
                            size={56}
                            variant="launchpad"
                            onOpen={openMiniApp}
                            onEditCustom={editCustomApp}
                            onUpdateStatus={updateAppStatus}
                            onHide={hideMiniApp}
                            onRemoveCustom={removeCustomMiniApp}
                            onToggleSidebarFavorite={toggleMiniApp}
                            isPinned={pinnedIds.has(app.appId)}
                            isSidebarFavorite={sidebarFavoriteIds.has(app.appId)}
                            isOpened={openedIds.has(app.appId)}
                            isActive={miniAppShow && currentMiniAppId === app.appId}
                          />
                        </div>
                      )}
                    />
                    <Button
                      type="button"
                      variant="ghost"
                      aria-label={t('miniApp.add.title')}
                      className="group h-auto min-h-[104px] w-[92px] flex-col justify-start gap-0 bg-transparent px-0 pt-1 text-muted-foreground shadow-none hover:bg-transparent hover:text-foreground focus-visible:bg-transparent"
                      onClick={openCreateAppPanel}>
                      <span className="mini-app-icon-frame relative flex size-14 items-center justify-center rounded-2xl border-border-subtle after:pointer-events-none after:absolute after:inset-0 after:rounded-[inherit] after:border after:border-inherit bg-background-subtle after:border-dashed transition-[border-color,background-color] duration-[160ms] ease-in-out group-hover:bg-accent group-focus-visible:border-ring group-focus-visible:bg-accent motion-reduce:transition-none">
                        <Plus className="size-6" strokeWidth={1.5} />
                      </span>
                      <span className="mt-2 min-h-9 w-full max-w-[92px] truncate text-center text-[13px] text-muted-foreground leading-[18px]">
                        {t('miniApp.add.title')}
                      </span>
                    </Button>
                  </div>
                )}
                {/* Shipped but not installed: a click opens consent, never a tab (no files on disk yet). */}
                {filteredBuiltins.length > 0 && (
                  <section className="flex flex-col gap-6 px-2 pt-8 pb-8">
                    <h2 className="text-center font-medium text-muted-foreground text-xs">
                      {t('miniApp.builtin.not_installed')}
                    </h2>
                    <div className="grid w-full grid-cols-[repeat(auto-fill,minmax(84px,92px))] justify-center gap-x-4 gap-y-8 sm:gap-x-5 md:gap-x-6">
                      {filteredBuiltins.map((entry) => (
                        <button
                          key={entry.appId}
                          type="button"
                          className="flex min-h-[104px] w-[92px] cursor-pointer flex-col items-center pt-1 outline-none hover:[&_.mini-app-icon-frame]:bg-accent focus-visible:[&_.mini-app-icon-frame]:border-ring focus-visible:[&_.mini-app-icon-frame]:bg-accent"
                          onClick={() => setInstall({ builtinAppId: entry.appId })}>
                          <span className="mini-app-icon-frame relative flex size-14 items-center justify-center overflow-hidden rounded-2xl border-border-subtle after:pointer-events-none after:absolute after:inset-0 after:rounded-[inherit] after:border after:border-inherit transition-[border-color,background-color] duration-[160ms] ease-in-out motion-reduce:transition-none">
                            <img src={entry.iconUrl} alt="" className="size-14 rounded-[inherit]" />
                          </span>
                          <span className="mt-2 min-h-9 w-full max-w-[92px] select-none truncate text-center text-[13px] text-muted-foreground leading-[18px]">
                            {entry.name}
                          </span>
                        </button>
                      ))}
                    </div>
                  </section>
                )}
              </>
            )}
          </div>
        </ScrollArea>

        <MiniAppSettingsPanel open={settingsOpen} onClose={() => setSettingsOpen(false)}>
          {/* Generous gap so the two groups read as distinct, not as one list. */}
          <div className="flex flex-col gap-8">
            <MiniAppListPair {...visibility} />
            <MiniAppDisplaySettings />
          </div>
        </MiniAppSettingsPanel>
        <NewMiniAppPanel open={newAppOpen || editingApp != null} app={editingApp} onClose={closeCustomAppPanel} />
        {installPanel.value && (
          <InstallMiniAppPanel
            open={install !== null}
            builtinAppId={installPanel.value.builtinAppId}
            onClose={() => setInstall(null)}
          />
        )}
        {droppedPreview.value && (
          <InstallConsentDialog
            key={
              droppedPreview.value.kind === 'upgrade'
                ? droppedPreview.value.update.updateToken
                : droppedPreview.value.installToken
            }
            open={droppedInstall.preview !== null}
            preview={droppedPreview.value}
            busy={droppedInstall.busy}
            onCancel={droppedInstall.cancelPreview}
            onConfirm={droppedInstall.confirm}
          />
        )}
      </div>
    </div>
  )
}

export default MiniAppsPage
