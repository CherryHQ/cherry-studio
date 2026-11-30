import { describe, expect, it } from 'vitest'

import { DEFAULT_SCHEDULE, formStateToTrigger } from '../scheduleForm'

describe('scheduled task interval input', () => {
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
