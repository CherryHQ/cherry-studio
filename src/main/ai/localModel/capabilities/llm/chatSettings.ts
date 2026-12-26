import { isEqual } from 'es-toolkit/compat'

import { application } from '@application'
import {
  DEFAULT_IDLE_UNLOAD_MINUTES,
  MIN_RECOMMENDED_AGENT_CONTEXT,
  type LocalChatSettings,
  localChatSettingsPatchSchema,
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

function fitsModel(settings: LocalChatSettings, contextWindow: number): boolean {
  return Math.max(settings.contextSize, settings.maxInputTokens, settings.maxOutputTokens) <= contextWindow
}

export function resolveLocalLlmModel(id: LocalModelBundleId) {
  return displayedChat(chatVersions(id))?.llmModel
}

export function getStoredChatSettings(id: LocalModelBundleId) {
  return localChatSettingsPatchSchema.safeParse(application.get('PreferenceService').get(key)?.[id]).data
}

export function getLocalChatSettings(id: LocalModelBundleId, versions = chatVersions(id)) {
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
      ? Math.min(model.contextWindow, Math.max(cloudContext, MIN_RECOMMENDED_AGENT_CONTEXT))
      : runtime.maxContextSize
  const { temperature, topK, topP } = runtime.sampling
  const defaults: LocalChatSettings = {
    memoryMode: 'balanced',
    idleUnloadMinutes: defaultIdleUnloadMinutes(),
    contextSize,
    maxInputTokens: 0,
    maxOutputTokens: 0,
    temperature,
    topK,
    topP
  }
  const stored = getStoredChatSettings(id)
  const merged = stored ? localChatSettingsSchema.safeParse({ ...defaults, ...stored }).data : undefined
  const settings = merged && fitsModel(merged, model.contextWindow) ? merged : defaults
  return { settings, defaults, maxContextSize: model.contextWindow, engine: selected.bundle.runtime.engine }
}

export async function setLocalChatSettings(id: LocalModelBundleId, patch: Partial<LocalChatSettings>): Promise<void> {
  const { defaults, maxContextSize, settings: current } = getLocalChatSettings(id)
  const settings = localChatSettingsSchema.parse({ ...current, ...patch })
  if (!fitsModel(settings, maxContextSize)) throw new RangeError('Token limit exceeds the native context window')
  const preferences = application.get('PreferenceService')
  const all = { ...preferences.get(key) }
  if (isEqual(settings, defaults)) {
    delete all[id]
  } else {
    // Persist only explicitly customized fields so unrelated edits keep inheriting global defaults.
    const nextStored: Partial<LocalChatSettings> = { ...getStoredChatSettings(id), ...patch }
    for (const field of Object.keys(nextStored) as (keyof LocalChatSettings)[]) {
      if (isEqual(nextStored[field], defaults[field])) delete nextStored[field]
    }
    if (Object.keys(nextStored).length === 0) delete all[id]
    else all[id] = nextStored as LocalChatSettings
  }
  await preferences.set(key, all)
}
