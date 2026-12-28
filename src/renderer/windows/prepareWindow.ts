import { preferenceService } from '@data/PreferenceService'
import { DataApiDevtools } from '@data/utils/dataApiDevtools'
import { registerCherryCloudModelPresentation } from '@renderer/components/cherryCloud/modelPresentation'
import { initI18n } from '@renderer/i18n/resolver'
import { appEditionService } from '@renderer/services/AppEditionService'
import { initSentry } from '@renderer/services/sentry'
import type { UnifiedPreferenceKeyType } from '@shared/data/preference/preferenceTypes'

interface PrepareWindowOptions {
  /** Preference keys the first frame reads — 'all' warms the entire cache. */
  preference: 'all' | UnifiedPreferenceKeyType[]
  /** Wait for main's edition before the first render. Other windows load it without waiting. */
  appEdition?: true
}

/**
 * Shared entry-point prologue: every window's `entryPoint.tsx` awaits this before
 * `createRoot().render()` so the first frame reads i18n and preferences from a warm
 * cache instead of falling back to defaults (the source of the theme flash, A2).
 *
 * Both preference paths are best-effort and never reject — a failed warm-up degrades
 * to defaults plus lazy per-key self-heal in `usePreference`.
 */
export async function prepareWindow(options: PrepareWindowOptions): Promise<void> {
  initSentry()
  registerCherryCloudModelPresentation()

  // Window-scoped dev bootstrap: expose the DataApi DevTools control surface
  // before the first render (and thus the first DataApi request) so payload
  // capture can be enabled before any event is recorded. No-op in production.
  DataApiDevtools.exposeControlSurface()

  const preferencesWarm =
    options.preference === 'all' ? preferenceService.preloadAll() : preferenceService.preload(options.preference)

  // Error surfaces in every window link to the edition's download page, so light windows load it too.
  const editionReady = appEditionService.initialize()

  await Promise.all([initI18n(), preferencesWarm, options.appEdition ? editionReady : undefined])
}
