/**
 * Runtime-neutral context-window fallback for agent runtimes, which
 * need a compaction boundary even when Cherry's model row declares none. Model
 * filtering no longer gates on the window, so this stays main-side.
 */

import { loggerService } from '@logger'
import type { Model } from '@shared/data/types/model'

const logger = loggerService.withContext('AgentContextWindow')

/** Decimal 256K: a model whose real window is 256K never overflows this boundary. */
export const DEFAULT_AGENT_CONTEXT_WINDOW = 256_000

/** The model's declared context window, or the default when it declares none. */
export function resolveAgentContextWindow(model: Model): number {
  const { contextWindow } = model
  if (typeof contextWindow === 'number' && Number.isFinite(contextWindow) && contextWindow > 0) return contextWindow

  logger.warn('Using fallback agent context window', {
    modelId: model.id,
    contextWindow: DEFAULT_AGENT_CONTEXT_WINDOW
  })
  return DEFAULT_AGENT_CONTEXT_WINDOW
}
