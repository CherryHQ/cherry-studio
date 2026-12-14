import { afterEach, describe, expect, it, vi } from 'vitest'

import { getLocaleFirstDayOfWeek } from '@renderer/utils/time'

import { buildHeatmapDays } from '../UsageHeatmap'

afterEach(() => {
  vi.useRealTimers()
})

describe('buildHeatmapDays', () => {
  // September 7 starts at 01:00 in America/Santiago.
  it('includes the last week and marks both selected dates', () => {
    const range = { from: new Date(2025, 8, 7).getTime(), to: new Date(2025, 8, 8, 23, 59, 59, 999).getTime() }
    const days = buildHeatmapDays([], range, 0)

    expect(days.filter((day) => !day.isOutsideRange).map((day) => day.key)).toEqual(['2025-09-07', '2025-09-08'])
    expect(days.slice(-7).map((day) => day.key)).toEqual([
      '2025-09-07',
      '2025-09-08',
      '2025-09-09',
      '2025-09-10',
      '2025-09-11',
      '2025-09-12',
      '2025-09-13'
    ])
  })

  it('keeps a one-year grid while marking only the selected range as active', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 6, 27, 12))

    const range = {
      from: new Date(2026, 5, 28).getTime(),
      to: new Date(2026, 6, 27, 23, 59, 59, 999).getTime()
    }
    const days = buildHeatmapDays([], range, getLocaleFirstDayOfWeek('en-US'))

    expect(days.filter((day) => !day.isOutsideRange)).toHaveLength(30)
    expect(days[0].date.getDay()).toBe(0)
    expect(days.at(-1)?.date.getDay()).toBe(6)

    const mondayFirstDays = buildHeatmapDays([], range, getLocaleFirstDayOfWeek('zh-CN'))
    expect(mondayFirstDays[0].date.getDay()).toBe(1)
    expect(mondayFirstDays.at(-1)?.date.getDay()).toBe(0)
  })
})
