import { describe, expect, it } from 'vitest'

import { getModelLogoRef } from '../logo'

describe('getModelLogoRef', () => {
  it.each([
    ['gpt-6.3-astra', 'model', 'gpt-6-3-astra'],
    ['gpt-6-3-astra', 'model', 'gpt-6-3-astra'],
    ['gpt-6.3-astral', 'provider', 'openai']
  ])('selects the correct icon for %s on a custom provider', (apiModelId, kind, key) => {
    const providerId = 'custom-openai'
    const model = { id: `${providerId}::${apiModelId}`, apiModelId, name: apiModelId, providerId }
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
