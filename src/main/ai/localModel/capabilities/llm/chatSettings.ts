import { isEqual } from 'es-toolkit/compat'

import { application } from '@application'
import {
  DEFAULT_IDLE_UNLOAD_MINUTES,
  type LocalChatSettings,
  localChatSettingsSchema
} from '@shared/data/presets/localLlm'
import type { LocalModelBundleId } from '@shared/data/presets/localModel'

import { getModelBundle, resolveLocalLlmModel } from '../../catalog/catalog'
import { localModelCloudCatalog } from '../../catalog/cloudCatalog'

const key = 'feature.local_model.chat_settings'
// Agent prompts plus tool definitions (~18k tokens) overflow smaller cloud defaults like 4096/8192.
const MIN_CLOUD_DEFAULT_CONTEXT_SIZE = 32_768

function fitsModel(settings: LocalChatSettings, contextWindow: number): boolean {
  return Math.max(settings.contextSize, settings.maxInputTokens, settings.maxOutputTokens) <= contextWindow
}

export function getLocalChatSettings(id: LocalModelBundleId) {
  const runtime = getModelBundle(id).runtime?.chat
  const model = resolveLocalLlmModel(id)
  if (!runtime || !model) throw new Error(`${id} is not a local chat model`)
  const cloudContext = localModelCloudCatalog.getCachedEntry(id)?.contextSize
  const contextSize =
    cloudContext !== undefined && cloudContext <= model.contextWindow
      ? Math.min(model.contextWindow, Math.max(cloudContext, MIN_CLOUD_DEFAULT_CONTEXT_SIZE))
      : runtime.maxContextSize
  const { temperature, topK, topP } = runtime.sampling
  const defaults = {
    idleUnloadMinutes: DEFAULT_IDLE_UNLOAD_MINUTES,
    contextSize,
    maxInputTokens: 0,
    maxOutputTokens: 0,
    temperature,
    topK,
    topP
  }
  const stored = localChatSettingsSchema.safeParse(application.get('PreferenceService').get(key)?.[id])
  const settings = stored.success && fitsModel(stored.data, model.contextWindow) ? stored.data : defaults
  return { settings, defaults, maxContextSize: model.contextWindow }
}

export async function setLocalChatSettings(id: LocalModelBundleId, patch: Partial<LocalChatSettings>): Promise<void> {
  const { defaults, maxContextSize, settings: current } = getLocalChatSettings(id)
  const settings = localChatSettingsSchema.parse({ ...current, ...patch })
  if (!fitsModel(settings, maxContextSize)) throw new RangeError('Token limit exceeds the native context window')
  const preferences = application.get('PreferenceService')
  const all = { ...preferences.get(key) }
  if (isEqual(settings, defaults)) delete all[id]
  else all[id] = settings
  await preferences.set(key, all)
}
