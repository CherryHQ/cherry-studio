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

  it.each([
    ['gpt-6.3-astra', 'model', 'gpt-6-3-astra'],
    ['gpt-6-3-astra', 'model', 'gpt-6-3-astra'],
    ['gpt-6.3-astral', 'provider', 'openai']
  ])('selects the correct icon for %s on a custom provider', (apiModelId, kind, key) => {
    const providerId = 'custom-openai'
    const model = { id: `${providerId}::${apiModelId}`, apiModelId, name: apiModelId, providerId }
    expect(getModelLogoRef(model)).toMatchObject({ kind, key })
  })

  it.each([
    ['openai/gpt-6.2-solar', 'provider', 'openai'],
    ['openai/gpt-6-2-solar', 'provider', 'openai'],
    ['gpt-6.2-solstice', 'provider', 'openai'],
    ['local/solar-pro', 'model', 'upstage'],
    ['upstage/solar-pro', 'model', 'upstage'],
    ['openai/gpt-6-2-sol', 'model', 'gpt-6-2-sol'],
    ['openai/gpt-5-6-sol', 'model', 'gpt-5-6-sol']
  ])('distinguishes Solar model brands for %s', (apiModelId, kind, key) => {
    const providerId = 'qa-custom'
    const model = { id: `${providerId}::${apiModelId}`, apiModelId, name: 'QA model', providerId }
    expect(getModelLogoRef(model)).toMatchObject({ kind, key })
  })

  it('shows the Cherry mark for Cherry Cloud Auto instead of a letter fallback', () => {
    expect(
      getModelLogoRef({
        id: 'cherryai-subscription::auto',
        name: 'Auto',
        providerId: 'cherryai-subscription'
      })
    ).toEqual(expect.objectContaining({ kind: 'provider', key: 'cherry' }))
  })

  it('keeps model artwork found by name when a Cloud model ID is opaque', () => {
    expect(
      getModelLogoRef({ id: 'cherryai-subscription::sku-42', name: 'AMD Qwen', providerId: 'cherryai-subscription' })
    ).toEqual(expect.objectContaining({ key: 'qwen' }))
  })
})
