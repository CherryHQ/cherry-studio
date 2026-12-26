import { useEffect } from 'react'

import { useCache } from '@data/hooks/useCache'
import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'
import type { MiniApp, MiniAppRegion } from '@shared/data/types/miniApp'
import { AsyncInitializer } from '@shared/utils/async'

export function resolveMiniAppForRegion(app: MiniApp, region: MiniAppRegion): MiniApp {
  if (app.kind !== 'site' || !app.presetMiniAppId) return app
  const url = app.regionalUrls?.[region]
  return url ? { ...app, url } : app
}

const loadUserRegion = async (): Promise<MiniAppRegion> => {
  try {
    const country = await ipcApi.request('system.get_ip_country')
    return country.toUpperCase() === 'CN' ? 'CN' : 'Global'
  } catch (err) {
    // Default to CN so mainland China users — the primary audience — never
    // silently lose access to region-restricted apps they expect.
    const error = err as Error
    loggerService.withContext('detectUserRegion').error('Region detection failed, falling back to CN', {
      error: error.message,
      stack: error.stack,
      fallback: 'CN'
    })
    return 'CN'
  }
}

let regionDetection = new AsyncInitializer(loadUserRegion)

/**
 * @only_for_testing - Reset module-level region detection state between tests
 */
export const __resetRegionDetectionForTesting = () => {
  regionDetection = new AsyncInitializer(loadUserRegion)
}

const detectUserRegion = async (): Promise<MiniAppRegion> => regionDetection.get()

export function useMiniAppRegion(queryEnabled = true) {
  const [miniAppRegionSetting] = usePreference('feature.mini_app.region')
  const [detectedRegion, setDetectedRegion] = useCache('mini_app.detected_region')

  // Auto-detect region once per session
  useEffect(() => {
    if (!queryEnabled || miniAppRegionSetting !== 'auto' || detectedRegion) return
    let cancelled = false
    detectUserRegion()
      .then((region) => {
        if (!cancelled) setDetectedRegion(region)
      })
      .catch((err) => {
        const error = err as Error
        loggerService.withContext('useMiniApps').error('Region detection failed in effect, falling back to CN', {
          error: error.message,
          stack: error.stack,
          fallback: 'CN'
        })
        if (!cancelled) setDetectedRegion('CN')
      })
    return () => {
      cancelled = true
    }
  }, [detectedRegion, miniAppRegionSetting, queryEnabled, setDetectedRegion])

  const effectiveRegion: MiniAppRegion =
    miniAppRegionSetting === 'auto' ? (detectedRegion ?? 'CN') : miniAppRegionSetting === 'Global' ? 'Global' : 'CN'

  const regionReady = miniAppRegionSetting !== 'auto' || !!detectedRegion

  return { regionReady, effectiveRegion, miniAppRegionSetting, detectedRegion, setDetectedRegion }
}
