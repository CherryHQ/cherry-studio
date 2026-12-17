import { application } from '@application'
import { isManagedCherryProviderId } from '@shared/data/presets/cherryai'
import { isUniqueModelId, parseUniqueModelId, type UniqueModelId } from '@shared/data/types/model'
import type { CherryCloudDefaultModelAdoption } from '@shared/ipc/schemas/cherryCloud'

const DEFAULT_MODEL_KEYS = {
  chat: 'chat.default_model_id',
  quickAssistant: 'feature.quick_assistant.model_id',
  translate: 'feature.translate.model_id'
} as const

/**
 * Moves defaults still on a Cherry-provided model to the catalog default a new plan unlocks, and fills unset chat
 * and translate defaults. An unset quick assistant model already follows the chat default, so it stays unset;
 * Translate has no such fallback. Reports the defaults actually changed.
 */
export async function adoptCloudDefaultModel(defaultModelId: UniqueModelId): Promise<CherryCloudDefaultModelAdoption> {
  const preferences = application.get('PreferenceService')
  const updates: Record<string, UniqueModelId> = {}
  const changedKeys: CherryCloudDefaultModelAdoption = []
  for (const [alias, key] of Object.entries(DEFAULT_MODEL_KEYS)) {
    const value = preferences.get(key)
    const eligible =
      value === null
        ? alias !== 'quickAssistant'
        : value !== defaultModelId &&
          isUniqueModelId(value) &&
          isManagedCherryProviderId(parseUniqueModelId(value).providerId)
    if (eligible) {
      updates[key] = defaultModelId
      changedKeys.push(key)
    }
  }
  if (changedKeys.length === 0) return changedKeys
  // The reads above and setMultiple's cache update run in one synchronous turn, so a user choice saved
  // through IPC lands either before the check or after the write, never in between.
  await preferences.setMultiple(updates)
  return changedKeys
}
