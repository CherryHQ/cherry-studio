/**
 * Pure resolution helpers that merge sparse per-conversation `TopicSettings`
 * over assistant defaults (falling back to `DEFAULT_ASSISTANT_SETTINGS`).
 */

import type { GatedSampling } from '@main/ai/utils/modelParameters'
import { type Assistant, DEFAULT_ASSISTANT_SETTINGS } from '@shared/data/types/assistant'
import type { TopicSettings } from '@shared/data/types/topic'

export function resolveEffectiveTopicSampling(
  assistant: Assistant | undefined,
  topicSettings: TopicSettings | undefined
): GatedSampling | undefined {
  if (!assistant && topicSettings?.enableTemperature === undefined) return undefined
  const base = assistant?.settings ?? DEFAULT_ASSISTANT_SETTINGS
  return {
    enableTemperature: topicSettings?.enableTemperature ?? base.enableTemperature,
    temperature: topicSettings?.temperature ?? base.temperature,
    enableTopP: base.enableTopP,
    topP: base.topP
  }
}

export function resolveEffectiveSystemPrompt(
  assistant: Assistant | undefined,
  topicSettings: TopicSettings | undefined
): string | undefined {
  if (topicSettings?.prompt !== undefined) return topicSettings.prompt
  return assistant?.prompt
}
