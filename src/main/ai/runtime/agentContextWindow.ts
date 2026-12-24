/**
 * Runtime-neutral context-window fallback for agent runtimes, which
 * need a compaction boundary even when Cherry's model row declares none. Model
 * filtering no longer gates on the window, so this stays main-side.
 */

import { getLocalChatSettings } from '@main/ai/localModel'
import { LOCAL_LLM_PROVIDER_ID } from '@shared/data/presets/localLlm'
import type { Model } from '@shared/data/types/model'
import { getRawModelId } from '@shared/utils/model'

/** Decimal 256K: a model whose real window is 256K never overflows this boundary. */
export const DEFAULT_AGENT_CONTEXT_WINDOW = 256_000

/** Local agents must fit the allocated slot, even if the catalog advertises a much larger window. */
export function resolveAgentContextWindow(model: Model): number {
  if (model.providerId === LOCAL_LLM_PROVIDER_ID) {
    const { contextSize, maxInputTokens } = getLocalChatSettings(getRawModelId(model)).settings
    return maxInputTokens ? Math.min(contextSize, maxInputTokens) : contextSize
  }
  return typeof model.contextWindow === 'number' && Number.isFinite(model.contextWindow) && model.contextWindow > 0
    ? model.contextWindow
    : DEFAULT_AGENT_CONTEXT_WINDOW
}
