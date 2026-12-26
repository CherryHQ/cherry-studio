import { describe, expect, it } from 'vitest'

import { getSafeLocalErrorMessage } from '../localError'

describe('getSafeLocalErrorMessage', () => {
  it('keeps a surrogate pair intact when the 500-unit truncation boundary splits it', () => {
    const message = `${'a'.repeat(499)}😀${'b'.repeat(10)}`

    expect(getSafeLocalErrorMessage(message)).toBe(`${'a'.repeat(499)}…`)
  })

  it('keeps a surrogate pair that ends exactly at the truncation boundary', () => {
    const message = `${'a'.repeat(498)}😀${'b'.repeat(10)}`

    expect(getSafeLocalErrorMessage(message)).toBe(`${'a'.repeat(498)}😀…`)
  })
})
