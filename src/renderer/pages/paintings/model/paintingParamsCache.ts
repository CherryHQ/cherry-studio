import type { PaintingMode } from '@shared/data/types/painting'

import type { PaintingData } from './types/paintingData'

export interface RememberedPaintingParams {
  params?: PaintingData['params']
  mode?: PaintingMode
  requestTimeoutMs?: number
}

/**
 * In-memory snapshot of the last-sent generation settings per painting id.
 *
 * The persisted painting record is a frozen receipt (prompt + file ids) and
 * carries no `params`/`mode` — see `PaintingSchema` and `recordToPaintingData`.
 * Until that gains a migrated column (tracked under #22510 item 3), selecting a
 * painting from history rebuilds the draft with model defaults, wiping the
 * user's size/quality choice.
 *
 * This cache preserves the settings actually sent for paintings generated in
 * this session so re-selecting them restores size/quality instead of resetting.
 * It is deliberately session-scoped: cross-restart persistence still needs the
 * DB column + migration.
 */
const cache = new Map<string, RememberedPaintingParams>()

function cloneParams(params: PaintingData['params']): PaintingData['params'] {
  if (params == null) return params
  return { ...params }
}

export function rememberPaintingParams(id: string, snapshot: RememberedPaintingParams): void {
  cache.set(id, {
    params: cloneParams(snapshot.params),
    mode: snapshot.mode,
    requestTimeoutMs: snapshot.requestTimeoutMs
  })
}

export function recallPaintingParams(id: string): RememberedPaintingParams | undefined {
  const hit = cache.get(id)
  if (!hit) return undefined
  return {
    params: cloneParams(hit.params),
    mode: hit.mode,
    requestTimeoutMs: hit.requestTimeoutMs
  }
}

export function withRecalledPaintingParams<T extends PaintingData>(painting: T): T {
  const recalled = recallPaintingParams(painting.id)
  if (!recalled) return painting
  const hasOwnParams = painting.params != null && Object.keys(painting.params ?? {}).length > 0
  return {
    ...painting,
    params: hasOwnParams ? painting.params : recalled.params,
    mode: painting.mode && painting.mode !== 'generate' ? painting.mode : (recalled.mode ?? painting.mode),
    requestTimeoutMs: painting.requestTimeoutMs ?? recalled.requestTimeoutMs
  }
}

export function clearPaintingParamsCache(): void {
  cache.clear()
}
