// @vitest-environment node
import { init, use as registerEchartsModules } from 'echarts/core'
import { SVGRenderer } from 'echarts/renderers'
import { describe, expect, it, vi } from 'vitest'

import type { ChartTheme } from '../../use-chart-theme'
import { buildPieChart } from '../build-pie-chart'

registerEchartsModules([SVGRenderer])

const THEME: ChartTheme = {
  background: '#background',
  border: '#border',
  colors: ['#chart-1'],
  foregroundTertiary: '#foreground-tertiary',
  muted: '#muted',
  mutedForeground: '#muted-foreground',
  popover: '#popover',
  popoverForeground: '#popover-foreground'
}

const CATEGORY_DATA = [
  { name: 'Electronics', value: 45 },
  { name: 'Home', value: 30 },
  { name: 'Apparel', value: 25 }
]

function renderedSvgTexts(option: ReturnType<typeof buildPieChart>) {
  const chart = init(null, undefined, { renderer: 'svg', ssr: true, width: 320, height: 192 })
  try {
    chart.setOption(option)
    return Array.from(chart.renderToSVGString().matchAll(/<text\b[^>]*>(.*?)<\/text>/gs), (match) => match[1])
  } finally {
    chart.dispose()
  }
}

describe('buildPieChart', () => {
  it('reports a single legend selection for blank categories without stealing a real name', () => {
    const frames = [
      {
        label: 'Day 1',
        data: [
          { name: '', value: 10 },
          { name: '\n', value: 20 },
          { name: 'East', value: 30 }
        ]
      },
      {
        label: 'Day 2',
        data: [
          { name: 'Unnamed', value: 10 },
          { name: '  ', value: 20 }
        ]
      }
    ]
    const chart = init(null, undefined, { renderer: 'svg', ssr: true, width: 400, height: 320 })
    const onSelect = vi.fn()
    const visibleSectors = () =>
      chart
        .getZr()
        .storage.getDisplayList(true)
        .filter((element) => element.type === 'sector')
    try {
      chart.setOption(buildPieChart({ data: frames[0].data, timeline: { currentIndex: 0, frames } }, false, THEME))
      chart.on('legendselectchanged', onSelect)
      expect(visibleSectors()).toHaveLength(3)
      chart.dispatchAction({ type: 'legendToggleSelect', name: 'Unnamed (2)' })
      expect(onSelect).toHaveBeenLastCalledWith(
        expect.objectContaining({ selected: { 'Unnamed (2)': false, East: true } })
      )
      expect(visibleSectors()).toHaveLength(1)

      chart.dispatchAction({ type: 'timelineChange', currentIndex: 1 })
      expect(visibleSectors()).toHaveLength(1)
      chart.dispatchAction({ type: 'legendToggleSelect', name: 'Unnamed (2)' })
      expect(onSelect).toHaveBeenLastCalledWith(
        expect.objectContaining({ selected: { Unnamed: true, 'Unnamed (2)': true } })
      )
      expect(visibleSectors()).toHaveLength(2)
    } finally {
      chart.dispose()
    }
  })

  it('draws no usage sectors when switching the timeline to a day with zero usage', () => {
    const frames = [
      {
        label: 'Jul 27',
        data: [
          { name: 'Model A', value: 10 },
          { name: 'Model B', value: 20 }
        ]
      },
      {
        label: 'Jul 28',
        data: [
          { name: 'Model A', value: 0 },
          { name: 'Model B', value: 0 }
        ]
      },
      {
        label: 'Jul 29',
        data: [
          { name: 'Model A', value: 0 },
          { name: 'Model B', value: 20 }
        ]
      }
    ]
    const chart = init(null, undefined, { renderer: 'svg', ssr: true, width: 400, height: 320 })
    const visibleSectorCount = () =>
      chart
        .getZr()
        .storage.getDisplayList(true)
        .filter((element) => {
          if (element.type !== 'sector' || !('shape' in element)) return false
          const { startAngle, endAngle } = element.shape as { startAngle: number; endAngle: number }
          return Math.abs(endAngle - startAngle) > 0
        }).length

    try {
      chart.setOption(buildPieChart({ data: frames[0].data, timeline: { currentIndex: 0, frames } }, false, THEME))
      expect(visibleSectorCount()).toBe(2)

      chart.dispatchAction({ type: 'timelineChange', currentIndex: 1 })
      expect(visibleSectorCount()).toBe(0)

      chart.dispatchAction({ type: 'timelineChange', currentIndex: 2 })
      expect(visibleSectorCount()).toBe(1)
    } finally {
      chart.dispose()
    }
  })

  it('uses the native timeline to switch between period distributions', () => {
    const frames = [
      { label: 'Jul 27', data: [{ name: 'Model A', value: 10 }] },
      { label: 'Jul 28', data: [{ name: 'Model A', value: 20 }] }
    ]
    const option = buildPieChart(
      {
        data: frames[1].data,
        option: { legend: {} },
        timeline: { currentIndex: 1, frames }
      },
      false,
      THEME
    )

    expect(option).toMatchObject({
      baseOption: {
        timeline: {
          axisType: 'category',
          autoPlay: false,
          currentIndex: 1,
          data: ['Jul 27', 'Jul 28']
        },
        series: [{ id: 'distribution', type: 'pie', data: frames[1].data }]
      },
      options: [
        { series: [{ id: 'distribution', type: 'pie', data: frames[0].data }] },
        { series: [{ id: 'distribution', type: 'pie', data: frames[1].data }] }
      ]
    })
  })

  it('renders a themed category legend by default without option.legend', () => {
    const data = CATEGORY_DATA
    const option = buildPieChart({ data }, false, THEME)

    expect(renderedSvgTexts(option)).toEqual(['Electronics', 'Home', 'Apparel'])
    expect(option).not.toHaveProperty('baseOption')
    expect(option).toMatchObject({
      timeline: undefined,
      animation: false,
      color: THEME.colors,
      tooltip: { trigger: 'item', confine: true },
      legend: {
        type: 'scroll',
        left: 'center',
        bottom: 0,
        icon: 'circle',
        textStyle: { color: THEME.mutedForeground },
        pageIconColor: THEME.mutedForeground,
        pageIconInactiveColor: THEME.border,
        pageTextStyle: { color: THEME.foregroundTertiary }
      },
      series: [
        {
          id: 'distribution',
          type: 'pie',
          radius: ['38%', '64%'],
          center: ['50%', '43%'],
          label: { show: false },
          stillShowZeroSum: false
        }
      ]
    })

    const singleFrame = buildPieChart(
      { data, timeline: { currentIndex: 0, frames: [{ label: 'Jul 27', data }] } },
      false,
      THEME
    )
    expect(singleFrame).not.toHaveProperty('baseOption')
    expect(singleFrame).toMatchObject({
      timeline: undefined,
      legend: { bottom: 0 },
      series: [{ radius: ['38%', '64%'], center: ['50%', '43%'] }]
    })
  })

  it('forwards custom legend.formatter, tooltip.valueFormatter, and explicit empty legend options', () => {
    const data = CATEGORY_DATA
    const valueFormatter = (value: unknown) => `${value} units`
    const custom = buildPieChart(
      {
        data,
        option: { legend: { formatter: (name) => `Category: ${name}` }, tooltip: { valueFormatter } }
      },
      true,
      THEME
    )

    expect(renderedSvgTexts(custom)).toEqual(
      expect.arrayContaining(['Category: Electronics', 'Category: Home', 'Category: Apparel'])
    )
    const tooltip = custom.tooltip as { valueFormatter: typeof valueFormatter }
    expect(tooltip.valueFormatter).toBe(valueFormatter)
    expect(tooltip.valueFormatter(45)).toBe('45 units')
    expect(custom).toMatchObject({ animation: true, color: THEME.colors })

    const emptyLegend = buildPieChart({ data, option: { legend: {} } }, false, THEME)
    expect(renderedSvgTexts(emptyLegend)).toEqual(['Electronics', 'Home', 'Apparel'])
    expect(emptyLegend).toMatchObject({
      legend: { formatter: undefined, bottom: 0 },
      series: [{ radius: ['38%', '64%'], center: ['50%', '43%'] }]
    })

    const withTimeline = buildPieChart(
      {
        data,
        option: { legend: {} },
        timeline: {
          currentIndex: 0,
          frames: [
            { label: 'Jul 27', data },
            { label: 'Jul 28', data: [{ name: 'Electronics', value: 20 }] }
          ]
        }
      },
      false,
      THEME
    )
    expect(withTimeline.baseOption).toMatchObject({
      legend: { bottom: 46 },
      series: [{ radius: ['32%', '56%'], center: ['50%', '37%'] }]
    })
  })
})
