import { describe, expect, it, vi } from 'vitest'

import { buildPieChart, wrapLegendLines } from '../charts/build-pie-chart'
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
  it('caps a legend name that out-renders two lines with an explicit ellipsis', () => {
    const longName = 'W'.repeat(190)
    const option = buildPieChart({ data: [{ name: longName, value: 1 }] }, false, theme)
    const legend = option.legend as {
      formatter?: (name: string) => string
      textStyle?: { height?: number }
    }
    // Wide glyphs render ~11.3px each at the 12px legend font, so the two
    // 240px lines (inside the 32px item height) hold 41 of them plus the
    // ellipsis; the block cannot grow over the pie.
    expect(legend.formatter?.(longName)).toBe(`${'W'.repeat(41)}…`)
    expect(legend.textStyle?.height).toBe(32)
  })

  it('caps a full-width CJK name that would otherwise wrap to three lines', () => {
    // 20 full-width glyphs fill a 240px line, so 41 of them need three
    // lines; a fixed 41-character cap still let them wrap onto a third line.
    const longName = '\u56fd'.repeat(41)
    const option = buildPieChart({ data: [{ name: longName, value: 1 }] }, false, theme)
    const legend = option.legend as { formatter?: (name: string) => string }
    expect(legend.formatter?.(longName)).toBe(`${'\u56fd'.repeat(39)}…`)
  })

  it('caps a slash-separated name that wraps at the slashes onto three lines', () => {
    // ECharts breaks words after '/', so this slash-separated model ID wraps
    // onto three 240px lines even though its total rendered width is below
    // two full lines.
    const name = 'MultimodalTransformation/MultimodalTransformation/MultimodalTransformation'
    expect(wrapLegendLines(name)).toHaveLength(3)
    const option = buildPieChart({ data: [{ name, value: 1 }] }, false, theme)
    const legend = option.legend as { formatter?: (name: string) => string }
    const formatted = legend.formatter?.(name) ?? ''
    expect(formatted).toBe('MultimodalTransformation/MultimodalTransformation/MultimodalTran\u2026')
    expect(wrapLegendLines(formatted).length).toBeLessThanOrEqual(2)
  })

  it('keeps a slash-separated name that fits two lines intact', () => {
    // ECharts breaks words after '/', so this name wraps onto two 240px
    // lines; cutting it would shorten a label that already fits.
    const name = Array(3).fill('E'.repeat(14)).join('/')
    expect(wrapLegendLines(name)).toHaveLength(2)
    const option = buildPieChart({ data: [{ name, value: 1 }] }, false, theme)
    const legend = option.legend as { formatter?: (name: string) => string }
    expect(legend.formatter?.(name)).toBe(name)
  })

  it('keeps names that fit within two lines intact instead of cutting by character count', () => {
    const option = buildPieChart({ data }, false, theme)
    const legend = option.legend as { formatter?: (name: string) => string }
    // Narrow glyphs: 50 of them render ~132px and fit a single line, but a
    // fixed character cap would have cut them.
    expect(legend.formatter?.('i'.repeat(50))).toBe('i'.repeat(50))
    // This 59-character mixed-case name renders within two lines.
    expect(legend.formatter?.(data[0].name)).toBe(data[0].name)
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

  it.each([
    ['Win32', 'Microsoft YaHei'],
    ['Linux x86_64', 'sans-serif']
  ])('resolves the legend font the way ECharts global default does on %s', async (platform, family) => {
    // echarts/lib/model/globalDefault.js: 'Microsoft YaHei' when
    // navigator.platform matches /^Win/, 'sans-serif' otherwise. The
    // measurement font is the full makeFont string, including the normal
    // style and weight, so it keys the same char-width cache as the renderer.
    vi.resetModules()
    vi.stubGlobal('navigator', { platform })
    const mod = await import('../charts/build-pie-chart')
    expect(mod.LEGEND_FONT_FAMILY).toBe(family)
    expect(mod.LEGEND_FONT).toBe(`normal normal 12px ${family}`)
    vi.unstubAllGlobals()
  })

  it('bounds the legend tooltip so a long hovered name wraps inside the panel', () => {
    const option = buildPieChart({ data: [{ name: 'W'.repeat(190), value: 1 }] }, false, theme)
    const legend = option.legend as { tooltip?: { show?: boolean; extraCssText?: string } }
    expect(legend.tooltip?.extraCssText).toContain('max-width')
    expect(legend.tooltip?.extraCssText).toContain('white-space: normal')
  })
})
