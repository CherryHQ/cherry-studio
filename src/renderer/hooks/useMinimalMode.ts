import { createContext, type ReactNode, use } from 'react'

import { usePreference } from '@data/hooks/usePreference'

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
