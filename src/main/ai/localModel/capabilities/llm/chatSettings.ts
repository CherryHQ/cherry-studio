import { isEqual } from 'es-toolkit/compat'

import { application } from '@application'
import {
  DEFAULT_IDLE_UNLOAD_MINUTES,
  type LocalChatSettings,
  localChatSettingsSchema
} from '@shared/data/presets/localLlm'
import type { LocalModelBundleId } from '@shared/data/presets/localModel'

import { type ChatModelRecord, sameChatRelease } from '../../installation/modelBundles'
import { chatVersions, displayedChat } from '../../installation/modelResolution'

let recommendations: ReadonlyMap<string, { contextSize?: number }> = new Map()
export function setChatRecommendations(value: typeof recommendations) {
  recommendations = value
}

const key = 'feature.local_model.chat_settings'
const globalIdleKey = 'feature.local_model.idle_unload_minutes'
const MAX_IDLE_UNLOAD_MINUTES = Math.floor((2 ** 31 - 1) / 60_000)

function defaultIdleUnloadMinutes(): number {
  const value = application.get('PreferenceService').get(globalIdleKey)
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_IDLE_UNLOAD_MINUTES) {
    return value
  }
  return DEFAULT_IDLE_UNLOAD_MINUTES
}
// Agent prompts plus tool definitions (~18k tokens) overflow smaller cloud defaults like 4096/8192.
const MIN_CLOUD_DEFAULT_CONTEXT_SIZE = 32_768

function fitsModel(settings: LocalChatSettings, contextWindow: number): boolean {
  return Math.max(settings.contextSize, settings.maxInputTokens, settings.maxOutputTokens) <= contextWindow
}

export function resolveLocalLlmModel(id: LocalModelBundleId) {
  return displayedChat(chatVersions(id))?.llmModel
}

export function getLocalChatSettings(id: LocalModelBundleId) {
  const versions = chatVersions(id)
  const { available } = versions
  const selected = displayedChat(versions)
  if (!selected) throw new Error(`${id} is not a local chat model`)
  const cloudContext =
    available && sameChatRelease(selected.bundle, available.bundle)
      ? (recommendations.get(id)?.contextSize ?? available.bundle.release.contextSize)
      : undefined
  return resolveChatSettings(selected, cloudContext)
}

export function resolveChatSettings(selected: ChatModelRecord, cloudContext?: number) {
  const { id, llmModel: model } = selected
  const runtime = selected.bundle.runtime.config
  const contextSize =
    cloudContext !== undefined && cloudContext <= model.contextWindow
      ? Math.min(model.contextWindow, Math.max(cloudContext, MIN_CLOUD_DEFAULT_CONTEXT_SIZE))
      : runtime.maxContextSize
  const { temperature, topK, topP } = runtime.sampling
  const defaults = {
    idleUnloadMinutes: defaultIdleUnloadMinutes(),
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
