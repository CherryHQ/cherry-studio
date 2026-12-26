import { describe, expect, it } from 'vitest'

import {
  clearPaintingParamsCache,
  recallPaintingParams,
  rememberPaintingParams,
  withRecalledPaintingParams
} from '../paintingParamsCache'
import type { PaintingData } from '../types/paintingData'

function makePainting(overrides: Partial<PaintingData> = {}): PaintingData {
  return {
    id: 'p1',
    providerId: 'openai',
    mode: 'generate',
    prompt: 'a cat',
    files: [],
    ...overrides
  }
}

describe('paintingParamsCache', () => {
  it('remembers and recalls params for a painting id', () => {
    clearPaintingParamsCache()
    rememberPaintingParams('p1', { params: { size: 'auto', quality: 'high' }, mode: 'generate' })
    expect(recallPaintingParams('p1')).toEqual({ params: { size: 'auto', quality: 'high' }, mode: 'generate' })
    expect(recallPaintingParams('unknown')).toBeUndefined()
    clearPaintingParamsCache()
  })

  it('withRecalledPaintingParams restores size/quality on a re-selected receipt without wiping files', () => {
    clearPaintingParamsCache()
    rememberPaintingParams('p1', {
      params: { size: 'auto', quality: 'high' },
      mode: 'generate',
      requestTimeoutMs: 60000
    })
    const receipt = makePainting({ id: 'p1', files: [{ id: 'out-1' }] as never, params: undefined })
    const restored = withRecalledPaintingParams(receipt)
    expect(restored.params).toEqual({ size: 'auto', quality: 'high' })
    expect(restored.requestTimeoutMs).toBe(60000)
    expect(restored.files).toEqual([{ id: 'out-1' }])
    // Existing explicit params win over the snapshot.
    const explicit = withRecalledPaintingParams(makePainting({ id: 'p1', params: { size: '1024x1024' } }))
    expect(explicit.params).toEqual({ size: '1024x1024' })
    clearPaintingParamsCache()
  })

  it('returns the painting untouched when nothing was remembered', () => {
    clearPaintingParamsCache()
    const painting = makePainting({ id: 'p-missing', params: { size: '1024x1024' } })
    expect(withRecalledPaintingParams(painting)).toBe(painting)
  })
})
