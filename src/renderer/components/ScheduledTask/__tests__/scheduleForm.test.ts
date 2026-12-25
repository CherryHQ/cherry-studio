import i18next from 'i18next'
import { describe, expect, it } from 'vitest'

import {
  DEFAULT_SCHEDULE,
  formStateToTrigger,
  getTriggerSummary,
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

it.each([
  ['zh-CN', '2026/12/19 18:25:28'],
  ['en-US', '12/19/2026, 6:25:28 PM']
])('summarizes a one-time schedule in the %s interface language', (language, expected) => {
  const at = new Date(2026, 11, 19, 18, 25, 28).getTime()
  expect(getTriggerSummary({ kind: 'once', at }, i18next.t, language)).toBe(expected)
})
