import type { CachePaintingGenerationState } from '@shared/data/cache/cacheValueTypes'

import type { PaintingData } from '../types/paintingData'

export type PaintingGenerationState = Pick<
  PaintingData,
  | 'generationStatus'
  | 'generationTaskId'
  | 'generationError'
  | 'generationProgress'
  | 'failedDownloads'
  | 'downloadSource'
>

/**
 * Project the painting-shaped `PaintingGenerationState` to the cache-shaped
 * `CachePaintingGenerationState`. Returns `null` for the absent / completed
 * state so the cache value `null` represents "no in-flight run".
 */
export function paintingGenerationStateToCache(state: PaintingGenerationState): CachePaintingGenerationState | null {
  if (!state.generationStatus) return null
  return {
    ...(state.failedDownloads?.length && {
      failedDownloads: state.failedDownloads,
      downloadSource: state.downloadSource
    }),
    status: state.generationStatus,
    taskId: state.generationTaskId ?? null,
    error: state.generationError ?? null,
    progress: state.generationProgress ?? null
  }
}

/** Inverse of `paintingGenerationStateToCache` for hydrating the painting view. */
export function cacheToPaintingGenerationState(cached: CachePaintingGenerationState | null): PaintingGenerationState {
  const failedDownloads = cached?.failedDownloads?.length ? cached.failedDownloads : null
  return {
    failedDownloads,
    downloadSource: failedDownloads ? (cached?.downloadSource ?? null) : null,
    generationStatus: cached?.status ?? null,
    generationTaskId: cached?.taskId ?? null,
    generationError: cached?.error ?? null,
    generationProgress: cached?.progress ?? null
  }
}
