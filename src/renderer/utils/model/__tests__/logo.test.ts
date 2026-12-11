import { describe, expect, it } from 'vitest'

import { getModelLogoRef } from '../logo'

describe('getModelLogoRef', () => {
  it('shows the Cherry mark for Cherry Cloud Auto instead of a letter fallback', () => {
    expect(
      getModelLogoRef({
        id: 'cherryai-subscription::auto',
        name: 'Auto',
        providerId: 'cherryai-subscription'
      })
    ).toEqual(expect.objectContaining({ kind: 'provider', key: 'cherry' }))
  })
})
