import { createContext, type ReactNode, use, useLayoutEffect, useState } from 'react'

import { usePreference } from '@data/hooks/usePreference'
import { parseAppRouteUrl } from '@renderer/utils/appRouteUrl'
import { isSettingsPath, type SettingsPath } from '@shared/data/types/settingsPath'

import { TabIdContext } from './tab'

export interface MinimalModeContextValue {
  renderSidebarHeader?: (onAddAgent?: () => void | Promise<void>) => ReactNode
  renderSidebarToggle?: (sidebarOpen: boolean, onSidebarToggle?: () => void) => ReactNode
  sidebarFooter?: ReactNode
  renderHomeToolbar?: (sidebarOpen: boolean, topBar: ReactNode) => ReactNode
  enabled: boolean
  homeTabId?: string
}

export const MinimalModeContext = createContext<MinimalModeContextValue | null>(null)

/** The main window and popup hosts outside its tab tree read the same preference. */
export function useMinimalModePreference() {
  const [mode] = usePreference('ui.mode')
  return mode === 'minimal'
}

/** Window chrome and settings are independent of which tab owns the conversation. */
export function useMinimalMode() {
  return use(MinimalModeContext)
}

/** Keep the home layout mounted behind features without applying it to other tabs. */
export function useMinimalHome() {
  const mode = useMinimalMode()
  if (!mode?.enabled || mode.homeTabId === undefined) return null
  return use(TabIdContext) === mode.homeTabId ? mode : null
}

export function useIsMinimalHome() {
  return useMinimalHome() !== null
}

/** Only return through settings levels actually visited during this visit. */
export function useMinimalSettingsParent(url?: string): SettingsPath | undefined {
  const path = isSettingsPath(url) ? parseAppRouteUrl(url)?.pathname.replace(/\/$/, '') : undefined
  const [visitedOverview, setVisitedOverview] = useState(false)
  const [allSettings, setAllSettings] = useState<SettingsPath>()
  useLayoutEffect(() => {
    if (!path || path === '/settings') {
      setVisitedOverview(!!path)
      setAllSettings(undefined)
    } else if (path === '/settings/search' && isSettingsPath(url)) {
      setAllSettings(url)
    }
  }, [path, url])

  if (!path || path === '/settings') return undefined
  if (path !== '/settings/search' && allSettings) return allSettings
  return visitedOverview ? '/settings' : undefined
}
