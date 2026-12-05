import { describe, expect, it } from 'vitest'

import { getTaskConfirmSnapshot, shouldShowCallDetails } from '../taskConfirm'

describe('taskConfirm snapshot', () => {
  it('requires confirm for web search by default', () => {
    const snapshot = getTaskConfirmSnapshot({ webSearchEnabled: true, maxToolCalls: 10 })
    expect(snapshot.required).toBe(true)
    expect(snapshot.reasons).toContain('web_search')
    expect(snapshot.estimatedTokens).toBeGreaterThan(0)
  })

  it('does not require confirm for plain chat', () => {
    expect(getTaskConfirmSnapshot({ maxToolCalls: 1 }).required).toBe(false)
  })

  it('respects master switch and per-assistant opt-out', () => {
    expect(
      getTaskConfirmSnapshot({ mcpToolCount: 2, maxToolCalls: 5, autoMultiStepEnabledPreference: false }).required
    ).toBe(true)
    expect(
      getTaskConfirmSnapshot({
        mcpToolCount: 2,
        maxToolCalls: 5,
        assistant: { settings: { enableTaskConfirm: false } as never }
      }).required
    ).toBe(false)
  })

  it('shows call details by default', () => {
    expect(shouldShowCallDetails(undefined)).toBe(true)
    expect(shouldShowCallDetails(false)).toBe(false)
  })
})
