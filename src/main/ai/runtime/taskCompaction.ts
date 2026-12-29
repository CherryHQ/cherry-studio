import { application } from '@application'
import { clampThresholdPercent } from '@shared/utils/contextSettings'

function clampCompactionPercent() {
  return clampThresholdPercent(
    application.get('PreferenceService').get('chat.context_settings.compress.threshold_percent')
  )
}

/**
 * The Context Management threshold for every agent session: pi-durable checks it before admitting a
 * submission and compacts at that point, Claude Code gets the same percent as
 * CLAUDE_AUTOCOMPACT_PCT_OVERRIDE. `undefined` keeps the runtime's native policy in charge when
 * context management or auto-compression is switched off.
 */
export function globalCompactionPercent() {
  const prefs = application.get('PreferenceService')
  if (!prefs.get('chat.context_settings.enabled') || !prefs.get('chat.context_settings.compress.enabled')) {
    return undefined
  }
  return clampCompactionPercent()
}
