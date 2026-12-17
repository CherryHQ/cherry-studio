import { useCache } from '@data/hooks/useCache'
import { usePreference } from '@data/hooks/usePreference'
import type { MiniApp, MiniAppRegion } from '@shared/data/types/miniApp'

export function resolveMiniAppForRegion(app: MiniApp, region: MiniAppRegion): MiniApp {
  if (app.kind !== 'site' || !app.presetMiniAppId) return app
  const url = app.regionalUrls?.[region]
  return url ? { ...app, url } : app
}

export function useMiniAppRegion() {
  const [miniAppRegionSetting] = usePreference('feature.mini_app.region')
  const [detectedRegion, setDetectedRegion] = useCache('mini_app.detected_region')

  const effectiveRegion: MiniAppRegion =
    miniAppRegionSetting === 'auto' ? (detectedRegion ?? 'CN') : miniAppRegionSetting === 'Global' ? 'Global' : 'CN'

  return { effectiveRegion, miniAppRegionSetting, detectedRegion, setDetectedRegion }
}
