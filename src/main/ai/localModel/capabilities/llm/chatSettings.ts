import { isEqual } from 'es-toolkit/compat'

import { application } from '@application'
import { LOCAL_LLM_MODELS, type LocalChatSettings, localChatSettingsSchema } from '@shared/data/presets/localLlm'
import type { LocalModelBundleId } from '@shared/data/presets/localModel'

import { getModelBundle } from '../../catalog/catalog'

const key = 'feature.local_model.chat_settings'

export function getLocalChatSettings(id: LocalModelBundleId) {
  const runtime = getModelBundle(id).runtime?.chat
  const model = LOCAL_LLM_MODELS.find((entry) => entry.bundleId === id)
  if (!runtime || !model) throw new Error(`${id} is not a local chat model`)
  const { temperature, topK, topP } = runtime.sampling
  const defaults = { contextSize: runtime.maxContextSize, temperature, topK, topP }
  const stored = localChatSettingsSchema.safeParse(application.get('PreferenceService').get(key)?.[id])
  const settings = stored.success && stored.data.contextSize <= model.contextWindow ? stored.data : defaults
  return { settings, defaults, maxContextSize: model.contextWindow }
}

export async function setLocalChatSettings(id: LocalModelBundleId, settings: LocalChatSettings): Promise<void> {
  const { defaults, maxContextSize } = getLocalChatSettings(id)
  if (settings.contextSize > maxContextSize) throw new RangeError('Context size exceeds the local model limit')
  const preferences = application.get('PreferenceService')
  const all = { ...preferences.get(key) }
  if (isEqual(settings, defaults)) delete all[id]
  else all[id] = settings
  await preferences.set(key, all)
}
