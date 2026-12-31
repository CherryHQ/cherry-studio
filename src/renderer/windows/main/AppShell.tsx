import { ChevronLeft, ChevronRight } from 'lucide-react'
import type { ReactNode } from 'react'
import { useCallback, useEffect, useMemo, useRef } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { usePersistCache } from '@data/hooks/useCache'
import { usePreference } from '@data/hooks/usePreference'
import Sidebar from '@renderer/components/app/Sidebar'
import { isMarkdownFilePreview, useOpenFilePreviewTab } from '@renderer/components/FilePreview'
import {
  createRecentRouteEntryFromTab,
  recordGlobalSearchRecentEntry
} from '@renderer/components/GlobalSearch/globalSearchGroups'
import GlobalSearchPopup, { preloadGlobalSearchPanel } from '@renderer/components/GlobalSearch/GlobalSearchPopup'
import { AppShellTabBar } from '@renderer/components/layout/AppShellTabBar'
import { TabRouter } from '@renderer/components/layout/TabRouter'
import MiniAppTabsPool from '@renderer/components/MiniApp/MiniAppTabsPool'
import { NotificationCenterProvider } from '@renderer/components/NotificationCenter'
import { ResourceViewSourceProvider } from '@renderer/components/ResourceViewSourceProvider'
import { getSidebarLayout } from '@renderer/components/Sidebar'
import { useCommandHandler, useCommandRuntime } from '@renderer/hooks/command'
import { type Tab, useTabs } from '@renderer/hooks/tab'
import { useLeadingWindowControlsOverlay } from '@renderer/hooks/useLeadingWindowControlsOverlay'
import useMacTransparentWindow from '@renderer/hooks/useMacTransparentWindow'
import { useMinimalSettingsParent } from '@renderer/hooks/useMinimalMode'
import { useNativeFullscreen } from '@renderer/hooks/useNativeFullscreen'
import { useNumberShortcutHints } from '@renderer/hooks/useNumberShortcutHints'
import { ipcApi } from '@renderer/ipc'
import { openSettingsTab } from '@renderer/services/mainWindowNavigation'
import { TAB_NUMBER_COMMANDS } from '@renderer/utils/numberShortcuts'
import { isMac } from '@renderer/utils/platform'
import { getDefaultRouteTitle, isPageTitledRoute } from '@renderer/utils/routeTitle'
import { cn } from '@renderer/utils/style'
import { isSettingsPath } from '@shared/data/types/settingsPath'
import { AbsoluteFilePathSchema } from '@shared/types/file'
import { MIN_WINDOW_HEIGHT, SECOND_MIN_WINDOW_WIDTH } from '@shared/utils/window'

import { useWorkspaceNavigationHistory } from './useWorkspaceNavigationHistory'

// Routes whose pages stay usable below the global minimum window width.
const isCompactMinWidthRoute = (url?: string): boolean =>
  !!url && (url.startsWith('/app/chat') || url.startsWith('/app/agents') || url.startsWith('/app/scheduled-tasks'))

export const AppShell = (props: Parameters<typeof AppShellContent>[0]) => (
  <NotificationCenterProvider hasTabBar={!props.minimalMode}>
    <AppShellContent {...props} />
  </NotificationCenterProvider>
)

const AppShellContent = ({
  minimalMode,
  minimalToolbar
}: {
  minimalMode?: { isHome: boolean; returnHome: () => void; homeTabId?: string }
  minimalToolbar?: (detachTab: (id: string) => void, goBack: () => void) => ReactNode
}) => {
  const isMinimal = !!minimalMode
  const { t } = useTranslation()
  const [isTabStyleConnected] = usePreference('ui.tabs.connected')
  const isMacTransparentWindow = useMacTransparentWindow()
  const openFilePreviewTab = useOpenFilePreviewTab()

  useEffect(() => {
    const handleWindowDragOver = (event: DragEvent): void => {
      if (!event.defaultPrevented && event.dataTransfer?.types.includes('Files')) event.preventDefault()
    }
    const handleWindowDrop = (event: DragEvent): void => {
      const transfer = event.dataTransfer
      if (event.defaultPrevented || !transfer || transfer.files.length !== 1) return
      if (
        Array.from(transfer.items ?? []).some((item) => item.kind === 'file' && item.webkitGetAsEntry?.()?.isDirectory)
      )
        return
      const path = AbsoluteFilePathSchema.safeParse(window.api.file.getPathForFile(transfer.files[0]))
      if (!path.success || !isMarkdownFilePreview(path.data)) return
      event.preventDefault()
      openFilePreviewTab(path.data)
    }
    window.addEventListener('dragover', handleWindowDragOver)
    window.addEventListener('drop', handleWindowDrop)
    return () => {
      window.removeEventListener('dragover', handleWindowDragOver)
      window.removeEventListener('drop', handleWindowDrop)
    }
  }, [openFilePreviewTab])
  const tabsApi = useTabs()
  const {
    tabs,
    activeTabId,
    setActiveTab,
    closeTab,
    closeTabs,
    updateTab,
    reorderTabs,
    pinTab,
    unpinTab,
    detachTab,
    openTab
  } = tabsApi
  const activeTab = useMemo(() => tabs.find((tab) => tab.id === activeTabId), [activeTabId, tabs])
  const canCycleTabs = !isMinimal && tabs.length > 1 && !!activeTab
  const canCloseTab = !!activeTab
  const isSettingsTabActive = isSettingsPath(activeTab?.url)
  const hasSolidMinimalBackground = isMinimal && (minimalMode.isHome || isSettingsTabActive)
  const minimalPageBackground = minimalMode?.isHome
    ? 'bg-sidebar'
    : isSettingsTabActive
      ? 'bg-(--shell-background-solid)'
      : 'bg-background'
  const settingsParent = useMinimalSettingsParent(isMinimal ? activeTab?.url : undefined)
  const [sidebarWidth] = usePersistCache('ui.sidebar.width')
  const trackWorkspaceNavigation = !isMinimal && !isMac && !isSettingsTabActive
  const showWorkspaceNavigation =
    isTabStyleConnected && trackWorkspaceNavigation && getSidebarLayout(sidebarWidth) !== 'hidden'
  const { navigation: workspaceNavigation, replaceEntry } = useWorkspaceNavigationHistory({
    activeTab: trackWorkspaceNavigation ? activeTab : undefined,
    tabs,
    setActiveTab,
    updateTab
  })
  const previousWorkspaceTabRef = useRef<typeof activeTab>(undefined)
  if (activeTab && !isSettingsTabActive) {
    previousWorkspaceTabRef.current = activeTab
  } else if (isSettingsTabActive && !previousWorkspaceTabRef.current) {
    previousWorkspaceTabRef.current = tabs.reduce<Tab | undefined>((latest, tab) => {
      if (isSettingsPath(tab.url)) return latest
      return !latest || (tab.lastAccessTime ?? 0) > (latest.lastAccessTime ?? 0) ? tab : latest
    }, undefined)
  }
  const tabBarTabs = useMemo(
    () => (isSettingsTabActive && activeTab ? [activeTab] : tabs),
    [activeTab, isSettingsTabActive, tabs]
  )
  const isFullscreen = useNativeFullscreen()
  const hasLeadingWindowControls = useLeadingWindowControlsOverlay()
  const reserveLeadingWindowControls = !isFullscreen && (isMac || hasLeadingWindowControls)
  const reserveSidebarTitleBar = reserveLeadingWindowControls || (!isMac && isTabStyleConnected)
  const handleCloseTab = useCallback(
    (id: string) => {
      const tab = tabs.find((candidate) => candidate.id === id)
      if (isSettingsPath(tab?.url)) {
        const previous = previousWorkspaceTabRef.current
        if (previous?.id === id && !tab?.isPinned) {
          const { url, title, icon, iconFallback, metadata } = previous
          updateTab(id, { url, title, icon, iconFallback, metadata })
        } else {
          closeTabs([id], previous?.id)
        }
        return
      }
      closeTab(id)
    },
    [closeTab, closeTabs, tabs, updateTab]
  )

  const handleDetachTab = useCallback(
    (id: string) => {
      const tab = tabs.find((candidate) => candidate.id === id)
      const survivor = isSettingsPath(tab?.url) ? previousWorkspaceTabRef.current?.id : undefined
      detachTab(id, minimalMode?.homeTabId ?? survivor)
    },
    [detachTab, minimalMode?.homeTabId, tabs]
  )
  const handleMinimalBack = useCallback(() => {
    if (isSettingsTabActive) {
      if (settingsParent) {
        openSettingsTab(settingsParent)
        return
      }
      const previousTabId = previousWorkspaceTabRef.current?.id
      if (previousTabId && tabs.some((tab) => tab.id === previousTabId && !isSettingsPath(tab.url))) {
        setActiveTab(previousTabId)
        return
      }
    }
    minimalMode?.returnHome()
  }, [isSettingsTabActive, minimalMode, setActiveTab, settingsParent, tabs])

  const handleOpenGlobalSearch = useCallback(() => {
    if (isSettingsTabActive) return
    void GlobalSearchPopup.show()
  }, [isSettingsTabActive])

  // Pinned tabs join the same flat cycle, matching Chrome / VS Code Ctrl+Tab.
  const cycleTab = useCallback(
    (direction: 'next' | 'prev') => {
      if (tabs.length <= 1) return
      const currentIndex = tabs.findIndex((t) => t.id === activeTabId)
      if (currentIndex === -1) return

      const offset = direction === 'next' ? 1 : -1
      const nextIndex = (currentIndex + offset + tabs.length) % tabs.length
      setActiveTab(tabs[nextIndex].id)
    },
    [tabs, activeTabId, setActiveTab]
  )

  const handleCloseActiveTab = useCallback(() => {
    if (isMinimal) {
      if (!minimalMode?.isHome) handleMinimalBack()
      return
    }
    if (!activeTabId) return
    if (isMac && tabs.length === 1) {
      void ipcApi.request('window.close')
      return
    }
    handleCloseTab(activeTabId)
  }, [activeTabId, handleCloseTab, handleMinimalBack, isMinimal, minimalMode, tabs.length])

  const commandRuntime = useCommandRuntime()
  const tabCommandHints = useNumberShortcutHints(TAB_NUMBER_COMMANDS)
  const orderedTabs = useMemo(
    () => [...tabs.filter((tab) => tab.isPinned), ...tabs.filter((tab) => !tab.isPinned)],
    [tabs]
  )
  const tabShortcutHints = new Map(
    orderedTabs
      .slice(0, TAB_NUMBER_COMMANDS.length)
      .map((tab, index) => [tab.id, tabCommandHints.get(TAB_NUMBER_COMMANDS[index])])
  )
  useEffect(() => {
    if (isMinimal) return
    const disposers = TAB_NUMBER_COMMANDS.map((command, index) => {
      const tab = orderedTabs[index]
      return commandRuntime.registerHandler(
        command,
        () => {
          if (tab) setActiveTab(tab.id)
        },
        { enabled: !!tab, allowInKeyboardLayer: true }
      )
    })
    return () => disposers.forEach((dispose) => dispose())
  }, [commandRuntime, isMinimal, setActiveTab, orderedTabs])

  useCommandHandler('app.search', handleOpenGlobalSearch, { allowInKeyboardLayer: true })
  useCommandHandler('app.quick_switcher.open', handleOpenGlobalSearch, { allowInKeyboardLayer: true })
  useCommandHandler('tab.close', handleCloseActiveTab, { enabled: canCloseTab, allowInKeyboardLayer: true })
  useCommandHandler('tab.next', () => cycleTab('next'), { enabled: canCycleTabs, allowInKeyboardLayer: true })
  useCommandHandler('tab.prev', () => cycleTab('prev'), { enabled: canCycleTabs, allowInKeyboardLayer: true })

  useEffect(() => {
    if (isSettingsTabActive) {
      GlobalSearchPopup.hide()
    }
  }, [isSettingsTabActive])

  useEffect(() => {
    if (typeof window.requestIdleCallback === 'function') {
      const idleId = window.requestIdleCallback(() => preloadGlobalSearchPanel?.(), { timeout: 3000 })
      return () => window.cancelIdleCallback(idleId)
    }
    const timerId = window.setTimeout(() => preloadGlobalSearchPanel?.(), 2000)
    return () => window.clearTimeout(timerId)
  }, [])

  // The compact minimum tracks the active tab's route here, at window level.
  // It must not live in the pages themselves: they sit inside <Activity>, whose
  // hide/show re-runs mount effects, so a per-page []-dep effect re-issues this
  // IPC pair on every tab switch.
  const activeTabAllowsCompactWidth = isCompactMinWidthRoute(activeTab?.url)
  useEffect(() => {
    if (!activeTabAllowsCompactWidth) return
    void ipcApi.request('window.main.set_minimum_size', { width: SECOND_MIN_WINDOW_WIDTH, height: MIN_WINDOW_HEIGHT })
    return () => {
      void ipcApi.request('window.main.reset_minimum_size')
    }
  }, [activeTabAllowsCompactWidth])

  const recordRouteVisit = useCallback((tab: typeof activeTab, lastAccessTime = tab?.lastAccessTime) => {
    if (!tab) return

    const entry = createRecentRouteEntryFromTab(tab, lastAccessTime)
    if (!entry) return

    recordGlobalSearchRecentEntry(entry)
  }, [])

  useEffect(() => {
    recordRouteVisit(activeTab)
  }, [activeTab, recordRouteVisit])

  // Chat / agent tabs are page-titled (topic / session name + emoji), so navigation keeps them.
  const handleUrlChange = (tabId: string, url: string, replace?: true) => {
    const isPageTitled = isPageTitledRoute(url)
    const tab = tabs.find((candidate) => candidate.id === tabId)
    const patch = isPageTitled
      ? { url, lastAccessTime: Date.now() }
      : {
          url,
          title: getDefaultRouteTitle(url),
          icon: undefined,
          lastAccessTime: Date.now(),
          metadata: undefined
        }
    if (replace && trackWorkspaceNavigation && tab?.id === activeTabId) replaceEntry(tab, { ...tab, ...patch })
    updateTab(tabId, patch)

    if (tab) {
      recordRouteVisit({ ...tab, ...patch }, Date.now())
    }
  }

  const tabBar = (
    <AppShellTabBar
      tabs={tabBarTabs}
      shortcutHints={tabShortcutHints}
      activeTabId={activeTabId}
      isTabStyleConnected={isTabStyleConnected}
      isFullscreen={isFullscreen}
      isFocusedTab={isSettingsTabActive}
      hasWorkspaceNavigation={showWorkspaceNavigation}
      setActiveTab={setActiveTab}
      closeTab={handleCloseTab}
      closeTabs={closeTabs}
      reorderTabs={reorderTabs}
      pinTab={pinTab}
      unpinTab={unpinTab}
      detachTab={handleDetachTab}
      openTab={openTab}
    />
  )

  const contentArea = (
    <div
      className={cn(
        'flex min-h-0 min-w-0 flex-1 flex-col',
        !isMinimal && [
          'shell-content-area pr-(--shell-content-inset) pb-(--shell-content-inset)',
          isSettingsTabActive && 'pl-(--shell-content-inset)'
        ]
      )}>
      <main
        data-ui="app.content"
        className={cn(
          'relative min-h-0 flex-1 overflow-hidden',
          isMinimal ? minimalPageBackground : 'rounded-[12px] border-[0.5px] border-border bg-(--shell-content-surface)'
        )}>
        {/* Route Tabs: Only render non-dormant tabs */}
        <ResourceViewSourceProvider>
          {tabs
            .filter((t) => t.type === 'route' && !t.isDormant)
            .map((tab) => (
              <TabRouter
                key={tab.id}
                tab={tab}
                isActive={tab.id === activeTabId}
                preload={tab.id === minimalMode?.homeTabId}
                onUrlChange={(url, options) => handleUrlChange(tab.id, url, options?.replace)}
              />
            ))}
        </ResourceViewSourceProvider>

        {/* MiniApp keep-alive WebView pool — global, shared across modes */}
        <MiniAppTabsPool />
      </main>
    </div>
  )

  useEffect(() => {
    if (isSettingsTabActive) document.documentElement.style.setProperty('--notification-left', '6px')
  }, [isSettingsTabActive])

  const contentColumn = (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      {isMinimal ? minimalToolbar?.(handleDetachTab, handleMinimalBack) : tabBar}
      {contentArea}
    </div>
  )

  return (
    <div
      data-ui="app.shell"
      data-connected-tabs={(!isMinimal && isTabStyleConnected) || undefined}
      data-workspace-navigation={showWorkspaceNavigation || undefined}
      className={cn(
        'relative flex h-screen w-screen flex-row overflow-hidden text-foreground',
        showWorkspaceNavigation &&
          reserveLeadingWindowControls &&
          '[--workspace-navigation-offset:env(titlebar-area-x,0px)]',
        isMacTransparentWindow && !hasSolidMinimalBackground
          ? 'bg-transparent'
          : isMinimal
            ? 'bg-sidebar'
            : 'shell-navigation-surface'
      )}>
      {reserveLeadingWindowControls && (
        <div
          aria-hidden="true"
          data-testid="macos-traffic-light-drag-region"
          className="pointer-events-none absolute top-0 left-0 h-(--app-top-chrome-height) w-[env(titlebar-area-x)] [-webkit-app-region:drag]"
        />
      )}
      {showWorkspaceNavigation && (
        <div
          data-ui="app.workspace-navigation"
          className="shell-navigation absolute top-0 left-[var(--workspace-navigation-offset,0px)] z-20 flex h-(--app-top-chrome-height) w-(--workspace-navigation-width) items-center gap-1 px-2 [-webkit-app-region:no-drag]">
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={t('webview.navigation.back')}
            disabled={!workspaceNavigation.back}
            onClick={workspaceNavigation.back}
            className="shell-navigation-item rounded-full">
            <ChevronLeft className="size-4" strokeWidth={1.75} />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={t('webview.navigation.forward')}
            disabled={!workspaceNavigation.forward}
            onClick={workspaceNavigation.forward}
            className="shell-navigation-item rounded-full">
            <ChevronRight className="size-4" strokeWidth={1.75} />
          </Button>
        </div>
      )}
      {!isMinimal && !isSettingsTabActive && (
        <div className="flex h-full min-h-0 shrink-0 flex-col [&>#app-sidebar]:min-h-0 [&>#app-sidebar]:flex-1">
          {reserveSidebarTitleBar && (
            <div
              aria-hidden="true"
              data-testid={reserveLeadingWindowControls ? 'macos-traffic-light-spacer' : undefined}
              className={cn(
                'relative h-(--app-top-chrome-height) shrink-0',
                !showWorkspaceNavigation && '[-webkit-app-region:drag]'
              )}>
              {showWorkspaceNavigation && (
                <div className="absolute inset-y-0 right-0 left-(--workspace-navigation-end) [-webkit-app-region:drag]" />
              )}
            </div>
          )}
          <Sidebar isFullscreen={isFullscreen} alignContentWithTabs={!isMac && !reserveSidebarTitleBar} />
        </div>
      )}
      {contentColumn}
    </div>
  )
}
