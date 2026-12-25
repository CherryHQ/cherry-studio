import { describe, expect, it } from 'vitest'

import { resolveHardInputCeiling, resolveInputRoom } from '../resolveInputRoom'

describe('resolveInputRoom', () => {
  // Most openai-compatible requests send no max_tokens at all, so subtracting
  // anything would shrink every budget for a reservation the provider never
  // makes — and would make compaction fire earlier than it does today.
  it('leaves the window untouched when the request declares no max_tokens', () => {
    expect(resolveInputRoom(204_800, undefined)).toBe(204_800)
  })

  it('subtracts a declared reservation', () => {
    expect(resolveInputRoom(200_000, 64_000)).toBe(136_000)
  })

  // 83 registry models declare maxOutputTokens >= contextWindow (minimax-m2 is
  // 205000/205000). Unfloored, every window-relative budget goes non-positive
  // and the consumer compacts or truncates on every single step — #18318.
  it.each([
    ['equal to the window', 205_000, 205_000],
    ['larger than the window', 100_000, 1_048_600]
  ])('floors instead of collapsing when the reservation is %s', (_label, window, reservation) => {
    const room = resolveInputRoom(window, reservation)

    expect(room).toBeGreaterThan(0)
  })

  it('never returns more room than the window', () => {
    expect(resolveInputRoom(8_000, 0)).toBeLessThanOrEqual(8_000)
  })
})

describe('resolveHardInputCeiling (#25897)', () => {
  // Emergency ceiling sits below the raw window to leave completion headroom
  // and absorb estimator error; a 21-token overshoot (72213 vs 72192) must
  // already exceed it.
  it('margins the input room for estimator error and completion headroom', () => {
    expect(resolveHardInputCeiling(72_192)).toBeLessThan(72_192)
    expect(resolveHardInputCeiling(72_192)).toBeGreaterThan(0)
  })

  it('catches a small-margin overshoot like 72213 vs 72192', () => {
    const ceiling = resolveHardInputCeiling(72_192)
    expect(72_213).toBeGreaterThan(ceiling)
  })

  it('never sits below the compaction trigger (respects a 100% threshold)', () => {
    const inputRoom = 10_000
    const trigger = inputRoom // thresholdPercent = 100
    expect(resolveHardInputCeiling(inputRoom, trigger)).toBe(trigger)
  })

  it('sits above the default trigger so normal compaction still runs first', () => {
    const inputRoom = 10_000
    const trigger = Math.floor(inputRoom * 0.8)
    const ceiling = resolveHardInputCeiling(inputRoom, trigger)
    expect(ceiling).toBeGreaterThanOrEqual(trigger)
    expect(ceiling).toBeLessThan(inputRoom)
  })
})
