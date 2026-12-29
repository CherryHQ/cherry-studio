import * as z from 'zod'

import type { LocalModelRelease } from '@cherrystudio/provider-registry'
import {
  createUniqueModelId,
  MODEL_CAPABILITY,
  type ModelCapability,
  type UniqueModelId
} from '@shared/data/types/model'

import type { LocalModelBundleId } from './localModel'

/**
 * Built-in provider for chat models that run on this machine (owned by the
 * `inference.llm` utility process). Separate from `local-embedding`, which serves only
 * the knowledge base. Model rows retain user preferences across reinstalls. Only runnable
 * installations appear in model queries.
 */
export const LOCAL_LLM_PROVIDER_ID = 'local-llm' as const
export const localLlmProgressKey = (sessionId: string) => `agent.session.local_model.${sessionId}` as const
export const LOCAL_LLM_PROVIDER_NAME = 'Local Models' as const
export const DEFAULT_IDLE_UNLOAD_MINUTES = 5
// A standard Agent prompt with tool definitions alone takes about 20K tokens.
export const MIN_RECOMMENDED_AGENT_CONTEXT = 32_768

export const localMemoryModeSchema = z.enum(['balanced', 'performance', 'cpu'])
export type LocalMemoryMode = z.infer<typeof localMemoryModeSchema>

const chatSettingsFields = z.object({
  memoryMode: localMemoryModeSchema.optional(),
  // Node timers accept a signed 32-bit delay in milliseconds.
  idleUnloadMinutes: z
    .int32()
    .min(0)
    .max(Math.floor((2 ** 31 - 1) / 60_000)),
  contextSize: z.int32().positive(),
  maxInputTokens: z.int32().nonnegative(),
  maxOutputTokens: z.int32().nonnegative(),
  temperature: z.number().nonnegative(),
  topK: z.int32().nonnegative(),
  topP: z.number().min(0).max(1)
})

export const localChatSettingsPatchSchema = chatSettingsFields.partial()
export const localChatSettingsSchema = chatSettingsFields.extend({
  idleUnloadMinutes: chatSettingsFields.shape.idleUnloadMinutes.default(DEFAULT_IDLE_UNLOAD_MINUTES),
  maxInputTokens: chatSettingsFields.shape.maxInputTokens.default(0),
  maxOutputTokens: chatSettingsFields.shape.maxOutputTokens.default(0)
})

export type LocalChatSettings = z.infer<typeof localChatSettingsSchema>

export interface LocalLlmModel {
  /** Also the row's `modelId`, so a request names the bundle that serves it. */
  bundleId: LocalModelBundleId
  name: string
  group: string
  contextWindow: number
  inputModalities: readonly ('text' | 'image' | 'audio' | 'video')[]
  functionCall?: boolean
  supportsToolChoice?: boolean
  supportsGenerationControls?: boolean
  thinkingToggle?: boolean
}

export function localLlmCapabilities(model: LocalLlmModel): ModelCapability[] {
  const capabilities: ModelCapability[] = []
  if (model.functionCall) capabilities.push(MODEL_CAPABILITY.FUNCTION_CALL)
  if (model.thinkingToggle) capabilities.push(MODEL_CAPABILITY.REASONING)
  if (model.inputModalities.includes('image')) capabilities.push(MODEL_CAPABILITY.IMAGE_RECOGNITION)
  if (model.inputModalities.includes('audio')) capabilities.push(MODEL_CAPABILITY.AUDIO_RECOGNITION)
  if (model.inputModalities.includes('video')) capabilities.push(MODEL_CAPABILITY.VIDEO_RECOGNITION)
  return capabilities
}

export function localLlmModelFromRelease(entry: LocalModelRelease): LocalLlmModel {
  const { id, name, group, contextWindow, inputModalities, thinkingToggle } = entry
  const label = typeof name === 'string' ? name : (name['en-US'] ?? name['zh-CN'] ?? Object.values(name)[0])
  return {
    bundleId: id,
    name: label?.trim() || id,
    group,
    contextWindow,
    inputModalities,
    functionCall: entry.functionCall ?? false,
    ...(thinkingToggle && { thinkingToggle })
  }
}

export function localLlmUniqueModelId(bundleId: LocalModelBundleId): UniqueModelId {
  return createUniqueModelId(LOCAL_LLM_PROVIDER_ID, bundleId)
}
