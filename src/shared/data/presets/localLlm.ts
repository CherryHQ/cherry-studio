import * as z from 'zod'

import { createUniqueModelId, type UniqueModelId } from '@shared/data/types/model'

import type { LocalModelBundleId } from './localModel'

/**
 * Built-in provider for chat models that run on this machine (owned by the
 * `inference.llm` utility process). Separate from `local-embedding`, which serves only
 * the knowledge base. Its model rows exist for the model selector and are enabled only
 * while the model is installed; the files on disk stay the install state.
 */
export const LOCAL_LLM_PROVIDER_ID = 'local-llm' as const
export const LOCAL_LLM_PROVIDER_NAME = 'Local Models' as const
export const DEFAULT_IDLE_UNLOAD_MINUTES = 10

const chatSettingsFields = z.object({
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
  thinkingToggle?: boolean
}

export const LOCAL_LLM_MODELS = [
  {
    bundleId: 'qwen3.5-4b-q4_k_m',
    inputModalities: ['text', 'image', 'video'],
    name: 'Qwen3.5 4B',
    group: 'Qwen',
    contextWindow: 262_144,
    thinkingToggle: true
  },
  {
    bundleId: 'qwen3.5-9b-q4_k_m',
    inputModalities: ['text', 'image', 'video'],
    name: 'Qwen3.5 9B',
    group: 'Qwen',
    contextWindow: 262_144,
    thinkingToggle: true
  },
  {
    bundleId: 'qwen3.5-4b-q4_0',
    inputModalities: ['text', 'image', 'video'],
    name: 'Qwen3.5 4B Q4_0',
    group: 'Qwen',
    contextWindow: 262_144,
    thinkingToggle: true
  },
  {
    bundleId: 'qwen3.5-9b-q4_0',
    inputModalities: ['text', 'image', 'video'],
    name: 'Qwen3.5 9B Q4_0',
    group: 'Qwen',
    contextWindow: 262_144,
    thinkingToggle: true
  },
  {
    bundleId: 'qwen3.6-35b-a3b-iq4_xs',
    inputModalities: ['text', 'image', 'video'],
    name: 'Qwen3.6 35B A3B',
    group: 'Qwen',
    contextWindow: 262_144,
    thinkingToggle: true
  },
  // LiquidAI supports 32,768 tokens even though the GGUF header allows 128,000 positions.
  {
    bundleId: 'lfm2.5-1.2b-q4_k_m',
    inputModalities: ['text'],
    name: 'LFM2.5-1.2B-Instruct',
    group: 'LiquidAI',
    contextWindow: 32_768
  },
  {
    bundleId: 'gemma-4-e4b-it-q4_0',
    inputModalities: ['text', 'image', 'audio', 'video'],
    name: 'Gemma 4 E4B IT',
    group: 'Gemma',
    contextWindow: 131_072
  },
  {
    bundleId: 'gpt-oss-20b-mxfp4',
    inputModalities: ['text'],
    name: 'gpt-oss-20b',
    group: 'OpenAI',
    contextWindow: 131_072
  },
  {
    bundleId: 'qwen3.8-flash-next-iq4_nl',
    inputModalities: ['text', 'image', 'video'],
    name: 'Qwen3.8-Flash-Next',
    group: 'Qwen',
    contextWindow: 262_144
  }
] as const satisfies readonly LocalLlmModel[]

export function localLlmUniqueModelId(bundleId: LocalModelBundleId): UniqueModelId {
  return createUniqueModelId(LOCAL_LLM_PROVIDER_ID, bundleId)
}
