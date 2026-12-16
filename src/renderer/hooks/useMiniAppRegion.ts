import { useCache } from '@data/hooks/useCache'
import { usePreference } from '@data/hooks/usePreference'
import { PRESETS_MINI_APPS } from '@shared/data/presets/miniApps'
import type { MiniApp, MiniAppRegion } from '@shared/data/types/miniApp'

const presetsById = new Map(PRESETS_MINI_APPS.map((preset) => [preset.id, preset]))

export function resolveMiniAppForRegion(app: MiniApp, region: MiniAppRegion): MiniApp {
  if (app.kind !== 'site' || !app.presetMiniAppId) return app
  const url = presetsById.get(app.presetMiniAppId)?.regionalUrls?.[region]
  return url ? { ...app, url } : app
}

export function useMiniAppRegion() {
  const [miniAppRegionSetting] = usePreference('feature.mini_app.region')
  const [detectedRegion, setDetectedRegion] = useCache('mini_app.detected_region')

  const effectiveRegion: MiniAppRegion =
    miniAppRegionSetting === 'auto' ? (detectedRegion ?? 'CN') : miniAppRegionSetting === 'Global' ? 'Global' : 'CN'

  return { effectiveRegion, miniAppRegionSetting, detectedRegion, setDetectedRegion }
}
