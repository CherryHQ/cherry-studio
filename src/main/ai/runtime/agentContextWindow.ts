/**
 * Runtime-neutral context-window fallback for agent runtimes, which
 * need a compaction boundary even when Cherry's model row declares none. Model
 * filtering no longer gates on the window, so this stays main-side.
 */

import type { Model } from '@shared/data/types/model'

/** Decimal 256K: a model whose real window is 256K never overflows this boundary. */
export const DEFAULT_AGENT_CONTEXT_WINDOW = 256_000

export function resolveAgentContextWindow(model: Model): number {
  return typeof model.contextWindow === 'number' && Number.isFinite(model.contextWindow) && model.contextWindow > 0
    ? model.contextWindow
    : DEFAULT_AGENT_CONTEXT_WINDOW
}

export function resolveAgentCompactionInputLimit(model: Model): number | undefined {
  const { maxInputTokens } = model
  if (typeof maxInputTokens !== 'number' || maxInputTokens < 1 || !Number.isFinite(maxInputTokens)) return undefined
  return maxInputTokens < resolveAgentContextWindow(model) ? Math.floor(maxInputTokens) : undefined
}
