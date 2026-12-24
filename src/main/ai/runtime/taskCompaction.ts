import { application } from '@application'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import { clampThresholdPercent } from '@shared/utils/contextSettings'

function clampCompactionPercent() {
  return clampThresholdPercent(
    application.get('PreferenceService').get('chat.context_settings.compress.threshold_percent')
  )
}

/**
 * The Context Management threshold for a session that is not a reused scheduled-task target.
 * pi-durable checks it before admitting a submission and compacts at that point; `undefined` keeps
 * the runtime's native policy in charge when context management or auto-compression is switched off.
 */
export function globalCompactionPercent() {
  const prefs = application.get('PreferenceService')
  if (!prefs.get('chat.context_settings.enabled') || !prefs.get('chat.context_settings.compress.enabled')) {
    return undefined
  }
  return clampCompactionPercent()
}

export function taskCompactionPercent(session: AgentSessionEntity & { isTaskReuseTarget?: boolean }) {
  if (!session.isTaskReuseTarget) return undefined
  return clampCompactionPercent()
}
