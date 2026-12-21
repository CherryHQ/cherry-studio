import { describe, expect, it } from 'vitest'

import type { Trigger } from '@shared/data/api/schemas/jobs'

import {
  DEFAULT_SCHEDULE,
  formStateToTrigger,
  preserveCompatibleTriggerMetadata,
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

describe('multi-rule cron task', () => {
  const saved: Trigger = { kind: 'cron', exprs: ['0 9 * * *', '30 18 * * *'], timezone: 'Asia/Shanghai', limit: 5 }

  it('edits the first rule in the form', () => {
    expect(triggerToFormState(saved)).toEqual({ kind: 'daily', value: '09:00', weekday: '1' })
  })

  it('replaces only the first rule on a cron edit, keeping the others and the shared settings', () => {
    expect(preserveCompatibleTriggerMetadata(saved, { kind: 'cron', exprs: ['0 10 * * *'] })).toEqual({
      ...saved,
      exprs: ['0 10 * * *', '30 18 * * *']
    })
  })

  it('drops a later rule that the edited first rule now duplicates', () => {
    expect(preserveCompatibleTriggerMetadata(saved, { kind: 'cron', exprs: ['30 18 * * *'] })).toEqual({
      ...saved,
      exprs: ['30 18 * * *']
    })
  })

  it('replaces every rule when the schedule becomes an interval or a one-time run', () => {
    expect(preserveCompatibleTriggerMetadata(saved, { kind: 'interval', ms: 60_000 })).toEqual({
      kind: 'interval',
      ms: 60_000
    })
    expect(preserveCompatibleTriggerMetadata(saved, { kind: 'once', at: 1 })).toEqual({ kind: 'once', at: 1 })
  })
})
