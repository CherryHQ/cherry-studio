import { describe, expect, it } from 'vitest'

import {
  catchUpPolicyToFormState,
  DEFAULT_SCHEDULE,
  formStateToCatchUpPolicy,
  formStateToTrigger,
  scheduleInputsEqual,
  triggerToFormState
} from '../scheduleForm'

describe('scheduled task interval input', () => {
  it.each([90_000, 119_999])('keeps a saved %i ms interval distinct from a two-minute edit', (ms) => {
    const saved = { ...DEFAULT_SCHEDULE, ...triggerToFormState({ kind: 'interval', ms }) }
    expect(Math.round(Number(saved.value) * 60_000)).toBe(ms)

    const edited = { ...saved, value: '2' }
    expect(scheduleInputsEqual(saved, edited)).toBe(false)
    expect(formStateToTrigger(edited)).toEqual({ kind: 'interval', ms: 120_000 })
  })

  it('accepts the largest whole-minute interval that fits the trigger schema', () => {
    expect(formStateToTrigger({ ...DEFAULT_SCHEDULE, kind: 'interval', value: '150119987579' })).toEqual({
      kind: 'interval',
      ms: 9_007_199_254_740_000
    })
  })

  it.each(['150119987580', '0', '1.5'])('rejects an invalid interval of %s minutes before saving', (value) => {
    expect(formStateToTrigger({ ...DEFAULT_SCHEDULE, kind: 'interval', value })).toBeNull()
  })
})

describe('scheduled task catch-up input', () => {
  it('round-trips a saved after-startup delay', () => {
    const state = catchUpPolicyToFormState({ kind: 'after-startup', minutes: 8 })
    expect(state).toEqual({ enabled: true, delayMinutes: '8' })
    expect(formStateToCatchUpPolicy(state)).toEqual({ kind: 'after-startup', minutes: 8 })
  })

  it('saves skip-missed when the switch is off, whatever the delay field holds', () => {
    expect(formStateToCatchUpPolicy({ enabled: false, delayMinutes: '8' })).toEqual({ kind: 'skip-missed' })
  })

  it('saves a cleared delay as no delay rather than the 3-minute default', () => {
    expect(formStateToCatchUpPolicy({ enabled: true, delayMinutes: '' })).toEqual({ kind: 'after-startup', minutes: 0 })
  })
})
