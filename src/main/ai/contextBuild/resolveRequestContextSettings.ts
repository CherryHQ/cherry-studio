import { application } from '@application'
import {
  DEFAULT_CONTEXT_SETTINGS,
  type ContextSettingsOverride,
  type EffectiveContextSettings
} from '@shared/data/types/contextSettings'
import type { Model } from '@shared/data/types/model'
import { clampThresholdPercent, resolveEffectiveContextSettings } from '@shared/utils/contextSettings'

import type { ConversationRef } from '../types'
import { type CompressionModelDescriptor, resolveCompressionModel } from './resolveCompressionModel'

/** The global layer: the `chat.context_settings.*` preferences. Shared
 *  with the persist-time trimmer and Pi-Durable runtime so all lanes resolve identically. */
export function resolveGlobalContextSettings(): EffectiveContextSettings {
  const prefs = application.get('PreferenceService')
  return {
    enabled: prefs.get('chat.context_settings.enabled') ?? DEFAULT_CONTEXT_SETTINGS.enabled,
    truncateThreshold:
      prefs.get('chat.context_settings.truncate_threshold') ?? DEFAULT_CONTEXT_SETTINGS.truncateThreshold,
    maxMessages: prefs.get('chat.context_settings.max_messages') ?? DEFAULT_CONTEXT_SETTINGS.maxMessages,
    compress: {
      enabled: prefs.get('chat.context_settings.compress.enabled') ?? DEFAULT_CONTEXT_SETTINGS.compress.enabled,
      modelId: prefs.get('chat.context_settings.compress.model_id') ?? DEFAULT_CONTEXT_SETTINGS.compress.modelId,
      // The generated preference schema carries no min/max, so a hand-edited
      // config could park the trigger at 0 and compact on every step.
      thresholdPercent: clampThresholdPercent(prefs.get('chat.context_settings.compress.threshold_percent'))
    }
  }
}

/**
 * Resolve effective context settings + compression model for a request.
 * Shared by the agent-params pipeline (in-flight middleware) and dispatch-time
 * durable compaction (PersistentChatContextProvider). Two layers: the globals
 * below, overridden per assistant.
 */
export async function resolveRequestContextSettings(
  model: Model,
  conversation: ConversationRef,
  assistantOverride?: ContextSettingsOverride | null
): Promise<{ contextSettings: EffectiveContextSettings; compressionModel: CompressionModelDescriptor | null }> {
  const contextSettings = resolveEffectiveContextSettings(resolveGlobalContextSettings(), assistantOverride)

  let compressionModel: CompressionModelDescriptor | null = null
  if (contextSettings.enabled && contextSettings.compress.enabled) {
    // Explicit pick, else fall back to the current request model.
    //
    // Blank counts as "no pick", not as a pick of "". `??` alone would only
    // catch null/undefined, and the two layers can express emptiness
    // differently: the assistant override's schema is `z.string().min(1)` (so
    // clearing it yields null), but the GLOBAL preference is a plain
    // `string | null` — its schema is generated from classification.json and
    // cannot carry that refinement — so an empty string is representable there.
    // Left as-is it reached `resolveCompressionModel('')`, which returns null,
    // and compression silently switched off instead of using the current model.
    const compressId = contextSettings.compress.modelId?.trim() || model.id
    compressionModel = await resolveCompressionModel(compressId, conversation)
  }

  return { contextSettings, compressionModel }
}
