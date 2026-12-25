import { describe, expect, it } from 'vitest'

import { buildPieChart } from '../charts/build-pie-chart'
import type { ChartTheme } from '../use-chart-theme'

const theme: ChartTheme = {
  background: '#ffffff',
  border: '#dddddd',
  colors: ['#111111', '#222222'],
  foregroundTertiary: '#999999',
  muted: '#eeeeee',
  mutedForeground: '#666666',
  popover: '#ffffff',
  popoverForeground: '#000000'
}

const data = [
  { name: 'Food', value: 3 },
  { name: 'Travel', value: 2 }
]

describe('buildPieChart', () => {
  it('does not draw the placeholder gray ring when every legend category is deselected (#26926)', () => {
    const option = buildPieChart({ data }, false, theme)
    const series = option.series as Array<{ showEmptyCircle?: boolean }>
    expect(series[0]?.showEmptyCircle).toBe(false)
  })

  it('does not draw the placeholder gray ring for timeline pies either (#26926)', () => {
    const option = buildPieChart(
      {
        data,
        timeline: {
          currentIndex: 1,
          frames: [
            { label: '2024', data },
            { label: '2025', data }
          ]
        }
      },
      false,
      theme
    )
    const baseOption = option.baseOption as { series?: Array<{ showEmptyCircle?: boolean }> }
    expect(baseOption.series?.[0]?.showEmptyCircle).toBe(false)
  })
})
