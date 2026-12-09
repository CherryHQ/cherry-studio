import { describe, expect, it } from 'vitest'

import { getModelLogoRef } from '../logo'

describe('getModelLogoRef', () => {
  it('resolves LFM2.5 models to the Liquid provider icon with or without a providerId', () => {
    expect(getModelLogoRef({ id: 'lfm2.5-1.2b-q4_k_m', name: 'LFM2.5-1.2B-Instruct' })).toEqual(
      expect.objectContaining({ kind: 'provider', key: 'liquid' })
    )
    expect(getModelLogoRef({ id: 'local-llm::lfm2.5-1.2b-q4_k_m', name: 'LFM2.5-1.2B-Instruct' }, 'local-llm')).toEqual(
      expect.objectContaining({ kind: 'provider', key: 'liquid' })
    )
  })

  it('returns undefined for an unknown model when no providerId is given', () => {
    expect(getModelLogoRef({ id: 'definitely-unknown-model', name: 'Unknown Model' })).toBeUndefined()
  })
})
