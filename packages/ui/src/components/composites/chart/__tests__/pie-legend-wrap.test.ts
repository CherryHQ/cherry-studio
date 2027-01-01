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
  { name: 'International space station collaborative research funding', value: 980 },
  { name: 'Renewable energy infrastructure development program', value: 420 }
]

describe('buildPieChart legend text truncation', () => {
  it('truncates long category names to one line on legend pages (#26923, #26900, #27054)', () => {
    const option = buildPieChart({ data }, false, theme)
    const legend = option.legend as {
      textStyle?: { width?: number; overflow?: string }
      tooltip?: { show?: boolean; extraCssText?: string }
    }
    expect(legend.textStyle?.width).toBe(240)
    expect(legend.textStyle?.overflow).toBe('truncate')
    expect(legend.tooltip?.show).toBe(true)
    expect(legend.tooltip?.extraCssText).toContain('max-width: 360px')
  })

  it('truncates long category names for timeline pies too (#26923, #26900, #27054)', () => {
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
    const baseOption = option.baseOption as {
      legend?: {
        textStyle?: { width?: number; overflow?: string }
        tooltip?: { show?: boolean; extraCssText?: string }
      }
    }
    expect(baseOption.legend?.textStyle?.width).toBe(240)
    expect(baseOption.legend?.textStyle?.overflow).toBe('truncate')
    expect(baseOption.legend?.tooltip?.show).toBe(true)
    expect(baseOption.legend?.tooltip?.extraCssText).toContain('max-width: 360px')
  })
})

describe('buildPieChart legend pagination', () => {
  it('updates the legend page immediately while pie animation is enabled (#27055)', () => {
    const option = buildPieChart({ data }, true, theme)
    const legend = option.legend as { animationDurationUpdate?: number }

    expect(legend.animationDurationUpdate).toBe(0)
    expect(option.animation).toBe(true)
  })

  it('updates the timeline legend page immediately while pie animation is enabled (#27055)', () => {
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
      true,
      theme
    )
    const baseOption = option.baseOption as { animation?: boolean; legend?: { animationDurationUpdate?: number } }

    expect(baseOption.legend?.animationDurationUpdate).toBe(0)
    expect(baseOption.animation).toBe(true)
  })
})
