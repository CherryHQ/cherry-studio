import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'

import { useTabs } from '@renderer/hooks/tab'
import { useMinimalModePreference } from '@renderer/hooks/useMinimalMode'
import { openSettingsTab } from '@renderer/services/mainWindowNavigation'
import { findMinimalFeatureTab, getMinimalFeatureKey } from '@renderer/utils/minimalNavigation'
import { isSettingsPath } from '@shared/data/types/settingsPath'

const HOME_URL = '/app/agents'

export function useMinimalNavigation() {
  const enabled = useMinimalModePreference()
  const { tabs, activeTabId, setActiveTab, openTab } = useTabs()
  const [rememberedHomeTabId, setHomeTabId] = useState<string>()
  const wasEnabled = useRef(false)

  // Search and notifications can activate a different session tab without going through openFeature.
  const homeTabId = useMemo(() => {
    if (!enabled && !rememberedHomeTabId) return undefined
    const isHomeTab = (id?: string) =>
      id && tabs.some((tab) => tab.id === id && tab.type === 'route' && getMinimalFeatureKey(tab.url) === HOME_URL)
    if (isHomeTab(activeTabId)) return activeTabId
    if (isHomeTab(rememberedHomeTabId)) return rememberedHomeTabId
    return findMinimalFeatureTab(tabs, HOME_URL)?.id
  }, [activeTabId, enabled, rememberedHomeTabId, tabs])
  const isHome = enabled && homeTabId !== undefined && homeTabId === activeTabId

  const returnHome = useCallback(() => {
    if (!homeTabId) openTab(HOME_URL)
    else if (activeTabId !== homeTabId) setActiveTab(homeTabId)
  }, [activeTabId, homeTabId, openTab, setActiveTab])

  useLayoutEffect(() => {
    if (enabled !== wasEnabled.current) {
      wasEnabled.current = enabled
      returnHome()
    }
    if (isHome) setHomeTabId(homeTabId)
    else if (!enabled) setHomeTabId(undefined)
  }, [enabled, homeTabId, isHome, returnHome])

  const openFeature = useCallback(
    (url: string) => {
      if (isSettingsPath(url)) {
        openSettingsTab(url)
        return
      }
      const key = getMinimalFeatureKey(url)
      if (key === HOME_URL) {
        returnHome()
        return
      }
      const existing = findMinimalFeatureTab(tabs, url)
      if (existing) setActiveTab(existing.id)
      else openTab(url)
    },
    [openTab, returnHome, setActiveTab, tabs]
  )

  return useMemo(
    () => ({ enabled, isHome, homeTabId, returnHome, openFeature }),
    [enabled, isHome, homeTabId, returnHome, openFeature]
  )
}
