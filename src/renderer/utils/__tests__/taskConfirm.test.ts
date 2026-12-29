import { describe, expect, it } from 'vitest'

import { shouldShowCallDetails } from '../taskConfirm'

describe('taskConfirm call-details visibility', () => {
  it('shows call details by default', () => {
    expect(shouldShowCallDetails(undefined)).toBe(true)
    expect(shouldShowCallDetails(false)).toBe(false)
  })
})
