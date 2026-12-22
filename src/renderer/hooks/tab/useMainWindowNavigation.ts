import { useCallback, useEffect, useRef } from 'react'

import { useWindowInitData } from '@renderer/hooks/useWindowInitData'
import i18n from '@renderer/i18n/resolver'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import { OPEN_MAIN_ROUTE_EVENT, type OpenMainRouteEvent } from '@renderer/services/mainWindowNavigation'
import { parseAppRouteUrl } from '@renderer/utils/appRouteUrl'
import {
  EXTENSIONS_ROUTE_PREFIX,
  isExtensionsPath,
  redirectLegacyExtensionsPath
} from '@renderer/utils/extensionsRoute'
import { getDefaultRouteTitle } from '@renderer/utils/routeTitle'
import { isSettingsPath, normalizeSettingsPath, type SettingsPath } from '@shared/data/types/settingsPath'
import type { MainWindowInitData } from '@shared/types/mainWindow'

import { useTabs } from './useTabs'

function redirectLegacyCodePath(path: string): string {
  return path.replace(/^\/app\/code(?=\?|$)/, '/settings/local-agents')
}

const SCHEDULED_TASKS_PATH = '/app/scheduled-tasks'

function parseScheduledTaskRoute(path: string) {
  const route = parseAppRouteUrl(path)
  if (!route) return null

  const legacy = route.pathname !== SCHEDULED_TASKS_PATH
  let taskId = route.searchParams.get('taskId')
  if (legacy) {
    const match = /^\/settings\/scheduled-tasks(?:\/([^/]*))?$/.exec(route.pathname)
    if (!match) return null
    try {
      taskId = match[1] ? decodeURIComponent(match[1]) : null
    } catch {
      return null
    }
  }

  const runId = route.searchParams.get('runId')
  return { legacy, taskId, runId: runId?.trim() ? runId : null }
}

function useOpenSettingsRoute() {
  const { tabs, openTab, setActiveTab, updateTab } = useTabs()
  const settingsTabIdRef = useRef<string | null>(null)
  const pendingSettingsPathRef = useRef<SettingsPath | null>(null)

  useEffect(() => {
    const settingsTab = tabs.find((tab) => tab.type === 'route' && isSettingsPath(tab.url))

    if (!settingsTab) {
      settingsTabIdRef.current = null
      return
    }

    settingsTabIdRef.current = settingsTab.id

    const pendingPath = pendingSettingsPathRef.current
    if (!pendingPath) {
      return
    }

    pendingSettingsPathRef.current = null
    updateTab(settingsTab.id, {
      url: pendingPath,
      title: i18n.t('settings.title'),
      lastAccessTime: Date.now()
    })
    setActiveTab(settingsTab.id)
  }, [tabs, setActiveTab, updateTab])

  return useCallback(
    (path: SettingsPath) => {
      const targetPath = normalizeSettingsPath(path)
      const title = i18n.t('settings.title')
      const settingsTab = tabs.find((tab) => tab.type === 'route' && isSettingsPath(tab.url))

      if (settingsTab) {
        updateTab(settingsTab.id, {
          url: targetPath,
          title,
          lastAccessTime: Date.now()
        })
        setActiveTab(settingsTab.id)
        return
      }

      if (settingsTabIdRef.current) {
        pendingSettingsPathRef.current = targetPath
        return
      }

      const settingsTabId = openTab(targetPath, { title })
      settingsTabIdRef.current = settingsTabId
    },
    [tabs, openTab, setActiveTab, updateTab]
  )
}

function useMainRouteEventBridge(handleRoute: (path: string) => void) {
  useEffect(() => {
    const handleOpenMainRoute = (event: Event) => {
      event.preventDefault()
      handleRoute((event as OpenMainRouteEvent).detail.path)
    }

    window.addEventListener(OPEN_MAIN_ROUTE_EVENT, handleOpenMainRoute)
    return () => {
      window.removeEventListener(OPEN_MAIN_ROUTE_EVENT, handleOpenMainRoute)
    }
  }, [handleRoute])
}

/**
 * Single consumption point for main-window init data + navigation events, mounted once in
 * MainWindowRuntime. Delivery legs:
 *
 * - `OPEN_MAIN_ROUTE_EVENT` DOM event — the in-window fast path used by
 *   `openRoute()` callers living in this window (preventDefault = handled ACK).
 * - `navigation.open_route_requested` IpcApi event — the running-window path
 *   for main-process/cross-window callers; ephemeral command, no request-id
 *   bookkeeping needed.
 * - Navigation init data — the cold-start path only (the window was created FOR
 *   this route); `requestId` dedupes replays of the same stored payload.
 * - `tab-attach` init data — the cold-start path for a detached tab being
 *   re-attached (openTabInMainWindow rebuilt the window around it); same
 *   request-id dedupe, delivered to `attachTab`.
 *
 * Settings, Notes, Extensions, legacy task details and bare Knowledge, Chat and Agents requests
 * reuse tabs. Other requests go through `openTab`'s exact-URL dedupe.
 */
const BARE_REUSED_ROUTES: ReadonlySet<string> = new Set(['/app/knowledge', '/app/chat', '/app/agents'])

export function useMainWindowNavigation() {
  const openSettingsRoute = useOpenSettingsRoute()
  const { attachTab, openTab, tabs, updateTab, setActiveTab, activeTabId, closeTabs } = useTabs()
  useEffect(() => {
    const legacyTabs = tabs.filter((tab) => tab.type === 'route' && redirectLegacyCodePath(tab.url) !== tab.url)
    if (!legacyTabs.length) return
    const activeLegacy = legacyTabs.find((tab) => tab.id === activeTabId)
    const settings = tabs.find((tab) => tab.type === 'route' && isSettingsPath(tab.url))
    if (!settings) {
      openSettingsRoute(normalizeSettingsPath(redirectLegacyCodePath((activeLegacy ?? legacyTabs[0]).url)))
      if (!activeLegacy) setActiveTab(activeTabId)
      return
    }
    if (activeLegacy) {
      updateTab(settings.id, {
        url: redirectLegacyCodePath(activeLegacy.url),
        title: i18n.t('settings.title'),
        icon: undefined
      })
    }
    closeTabs(
      legacyTabs.map((tab) => tab.id),
      activeLegacy ? settings.id : activeTabId
    )
  }, [tabs, activeTabId, openSettingsRoute, updateTab, closeTabs, setActiveTab])
  const pendingNotesTabIdRef = useRef<string | null>(null)
  const pendingExtensionsTabIdRef = useRef<string | null>(null)
  useEffect(() => {
    pendingNotesTabIdRef.current = null
    pendingExtensionsTabIdRef.current = null
  }, [tabs])
  useEffect(() => {
    const legacyExtTabs = tabs.filter(
      (tab) => tab.type === 'route' && redirectLegacyExtensionsPath(tab.url) !== tab.url
    )
    if (!legacyExtTabs.length) return
    const activeLegacy = legacyExtTabs.find((tab) => tab.id === activeTabId)
    const primaryLegacy = activeLegacy ?? legacyExtTabs[0]
    const nextUrl = redirectLegacyExtensionsPath(primaryLegacy.url)
    const existingExt = tabs.find((tab) => tab.type === 'route' && isExtensionsPath(tab.url))
    if (!existingExt) {
      updateTab(primaryLegacy.id, {
        url: nextUrl,
        title: getDefaultRouteTitle(nextUrl),
        icon: undefined
      })
      const extraIds = legacyExtTabs.filter((tab) => tab.id !== primaryLegacy.id).map((tab) => tab.id)
      if (extraIds.length > 0) {
        closeTabs(extraIds, activeLegacy ? primaryLegacy.id : activeTabId)
      }
      return
    }
    if (activeLegacy) {
      updateTab(existingExt.id, {
        url: nextUrl,
        title: getDefaultRouteTitle(nextUrl),
        icon: undefined
      })
    }
    closeTabs(
      legacyExtTabs.map((tab) => tab.id),
      activeLegacy ? existingExt.id : activeTabId
    )
  }, [tabs, activeTabId, updateTab, closeTabs])
  const initData = useWindowInitData<MainWindowInitData>()
  const handledNavigationRequestIdRef = useRef<number | null>(null)

  const handleRoute = useCallback(
    (requestedPath: string) => {
      const to = redirectLegacyExtensionsPath(redirectLegacyCodePath(requestedPath))
      // Notifications use the old detail route. Resolve it before Settings can claim an unrelated tab.
      const task = parseScheduledTaskRoute(to)
      if (task?.legacy && task.taskId) {
        let candidate: { id: string; legacy: boolean; matches: boolean } | undefined
        for (const tab of tabs) {
          if (tab.type !== 'route') continue
          const current = parseScheduledTaskRoute(tab.url)
          if (!current) continue
          const matches = current.taskId === task.taskId && current.runId === task.runId
          if (tab.isPinned) {
            if (matches) {
              setActiveTab(tab.id)
              return
            }
            continue
          }
          if (!candidate || tab.id === activeTabId) {
            candidate = { id: tab.id, legacy: current.legacy, matches }
          }
        }

        const search = new URLSearchParams({ taskId: task.taskId })
        if (task.runId) search.set('runId', task.runId)
        const url = `${SCHEDULED_TASKS_PATH}?${search}`
        if (!candidate) {
          openTab(url)
          return
        }
        if (candidate.legacy || !candidate.matches) {
          updateTab(candidate.id, {
            url,
            lastAccessTime: Date.now(),
            ...(candidate.legacy && { title: getDefaultRouteTitle(url), icon: undefined })
          })
        }
        setActiveTab(candidate.id)
        return
      }

      if (isSettingsPath(to)) {
        openSettingsRoute(to)
      } else if (isExtensionsPath(to)) {
        const extensionsTab = tabs.find((tab) => tab.type === 'route' && isExtensionsPath(tab.url))
        const extensionsTabId = extensionsTab?.id ?? pendingExtensionsTabIdRef.current
        if (extensionsTabId) {
          if (to !== EXTENSIONS_ROUTE_PREFIX) {
            updateTab(extensionsTabId, { url: to, lastAccessTime: Date.now() })
          }
          setActiveTab(extensionsTabId)
        } else {
          pendingExtensionsTabIdRef.current = openTab(to)
        }
      } else if (to.split('?')[0] === '/app/notes') {
        const notesTab = tabs.find((tab) => tab.type === 'route' && tab.url.split('?')[0] === '/app/notes')
        const notesTabId = notesTab?.id ?? pendingNotesTabIdRef.current
        if (notesTabId) {
          updateTab(notesTabId, { url: to })
          setActiveTab(notesTabId)
        } else {
          pendingNotesTabIdRef.current = openTab(to)
        }
      } else if (BARE_REUSED_ROUTES.has(to)) {
        // A bare request carries no entity to show. An open tab of that route always has a query appended
        // (the Knowledge page writes `?baseId=`), so exact-URL dedupe would open another tab. Activate the
        // open one and leave its URL alone: resetting it to the bare path would drop its selection.
        const openTabOfRoute =
          tabs.find((tab) => tab.id === activeTabId && tab.type === 'route' && tab.url.split('?')[0] === to) ??
          tabs.find((tab) => tab.type === 'route' && tab.url.split('?')[0] === to)
        if (openTabOfRoute) setActiveTab(openTabOfRoute.id)
        else openTab(to)
      } else {
        openTab(to)
      }
    },
    [openSettingsRoute, openTab, tabs, activeTabId, updateTab, setActiveTab]
  )

  useIpcOn('navigation.open_route_requested', ({ to }) => handleRoute(to))

  useEffect(() => {
    if (initData?.kind !== 'navigation') return
    if (handledNavigationRequestIdRef.current === initData.requestId) return

    handledNavigationRequestIdRef.current = initData.requestId
    handleRoute(initData.to)
    void ipcApi.request('navigation.ack_open_route', { requestId: initData.requestId })
  }, [initData, handleRoute])

  // Cold-start tab re-attach: the window was rebuilt around a detached tab. Same
  // ack/dedupe discipline as navigation init data — the payload must not replay on reload.
  useEffect(() => {
    if (initData?.kind !== 'tab-attach') return
    if (handledNavigationRequestIdRef.current === initData.requestId) return

    handledNavigationRequestIdRef.current = initData.requestId
    attachTab(initData.tab)
    void ipcApi.request('navigation.ack_open_route', { requestId: initData.requestId })
  }, [initData, attachTab])

  useMainRouteEventBridge(handleRoute)

  useEffect(() => {
    void ipcApi.request('navigation.protocol_dispatch_ready')
  }, [])
}
