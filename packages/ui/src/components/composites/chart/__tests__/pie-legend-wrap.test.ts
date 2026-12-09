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

describe('buildPieChart legend text wrapping', () => {
  it('wraps long category names instead of clipping them on legend pages (#26923, #26900)', () => {
    const option = buildPieChart({ data }, false, theme)
    const legend = option.legend as { textStyle?: { width?: number; overflow?: string } }
    expect(legend.textStyle?.width).toBe(240)
    expect(legend.textStyle?.overflow).toBe('break')
  })

  it('wraps long category names for timeline pies too (#26923, #26900)', () => {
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
    const baseOption = option.baseOption as { legend?: { textStyle?: { width?: number; overflow?: string } } }
    expect(baseOption.legend?.textStyle?.width).toBe(240)
    expect(baseOption.legend?.textStyle?.overflow).toBe('break')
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

describe('buildPieChart legend overlap guard (#27054)', () => {
  it('caps a wrapped legend name at two lines with an explicit ellipsis', () => {
    const longName = 'W'.repeat(190)
    const option = buildPieChart({ data: [{ name: longName, value: 1 }] }, false, theme)
    const legend = option.legend as {
      formatter?: (name: string) => string
      textStyle?: { height?: number }
    }
    const formatted = legend.formatter?.(longName)
    // ~22 worst-case glyphs fit a 240px line at the 12px legend font; two lines
    // stay inside the 32px item height, so the block cannot grow over the pie.
    expect(formatted).toBe(`${'W'.repeat(41)}…`)
    expect(legend.textStyle?.height).toBe(32)
  })

  it('leaves shorter names untouched and keeps a caller-provided formatter', () => {
    const option = buildPieChart({ data: [{ name: 'gpt-5.2', value: 1 }] }, false, theme)
    const legend = option.legend as { formatter?: (name: string) => string }
    expect(legend.formatter?.('gpt-5.2')).toBe('gpt-5.2')
    const custom = buildPieChart(
      { data: [{ name: 'x'.repeat(190), value: 1 }], option: { legend: { formatter: (name) => name.toUpperCase() } } },
      false,
      theme
    )
    const customLegend = custom.legend as { formatter?: (name: string) => string }
    expect(customLegend.formatter?.('abc')).toBe('ABC')
  })

  it('enables the legend tooltip so the full name is available on hover', () => {
    const option = buildPieChart({ data: [{ name: 'W'.repeat(190), value: 1 }] }, false, theme)
    const legend = option.legend as { tooltip?: { show?: boolean } }
    expect(legend.tooltip?.show).toBe(true)
  })
})
