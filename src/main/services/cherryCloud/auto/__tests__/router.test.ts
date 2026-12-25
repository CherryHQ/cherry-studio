import { describe, expect, it } from 'vitest'

import { cherryCloudAutoRouter } from '../router'

describe('cherryCloudAutoRouter.matchesAddress', () => {
  it.each([
    'cherryai-subscription:auto',
    'cherryai-subscription:auto [1m]',
    'cherryai-subscription:auto@cherry',
    'cherryai-subscription:auto [1m]@cherry'
  ])('matches %s', (address) => {
    expect(cherryCloudAutoRouter.matchesAddress?.(address)).toBe(true)
  })

  it('does not match another model', () => {
    expect(cherryCloudAutoRouter.matchesAddress?.('cherryai-subscription:flash')).toBe(false)
  })
})
