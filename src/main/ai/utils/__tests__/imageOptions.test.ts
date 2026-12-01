import { describe, expect, it } from 'vitest'

import type { ParamValues } from '@cherrystudio/provider-registry'

import { splitParamValues } from '../imageOptions'

describe('splitParamValues', () => {
  it('routes binding-mapped keys to structured (numImages→n) and the rest to vendorBag', () => {
    expect(splitParamValues({ numImages: 2, size: '1024x1024', seed: 5, addWatermark: true })).toEqual({
      structured: { n: 2, size: '1024x1024', seed: 5 },
      vendorBag: { addWatermark: true }
    })
  })

  it('bags the vendor-body knobs (personGeneration/background/style/cfg) — only n/size/seed/aspectRatio are native', () => {
    expect(
      splitParamValues({ personGeneration: 'allow_adult', background: 'opaque', style: 'vivid', cfg: 7.5 })
    ).toEqual({
      structured: {},
      vendorBag: { personGeneration: 'allow_adult', background: 'opaque', style: 'vivid', cfg: 7.5 }
    })
  })

  it('preserves a canonical ratio independently of size and omits only explicit auto', () => {
    expect(splitParamValues({ aspectRatio: '10:16', size: '1024x1024' }).structured).toEqual({
      aspectRatio: '10:16',
      size: '1024x1024'
    })
    expect(splitParamValues({ aspectRatio: 'ASPECT_1_1' } as unknown as ParamValues).structured).toEqual({
      aspectRatio: '1:1'
    })
    expect(splitParamValues({ aspectRatio: 'auto' }).structured).not.toHaveProperty('aspectRatio')
    expect(splitParamValues({ size: '1536x1024' }).structured).not.toHaveProperty('aspectRatio')
  })

  it('normalizes pixel size separators to canonical WxH while preserving auto and resolution tiers', () => {
    for (const raw of ['1536×1024', '1536*1024', '1536X1024', ' 1536 × 1024 ']) {
      expect(splitParamValues({ size: raw }).structured.size).toBe('1536x1024')
    }
    expect(splitParamValues({ size: 'auto' }).structured.size).toBe('auto')
    expect(splitParamValues({ size: '2K' }).structured.size).toBe('2K')
  })
})
