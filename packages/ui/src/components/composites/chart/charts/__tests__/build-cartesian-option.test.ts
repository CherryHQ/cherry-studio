// @vitest-environment node
import { type EChartsCoreOption, init, use as registerEchartsModules } from 'echarts/core'
import { SVGRenderer } from 'echarts/renderers'
import { describe, expect, it } from 'vitest'

import type { ChartTheme } from '../../use-chart-theme'
import { buildCartesianChart } from '../build-cartesian-chart'
import { buildCartesianOption } from '../build-cartesian-option'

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

const SERIES = [{ type: 'bar', data: [1] }] as NonNullable<EChartsCoreOption['series']>

describe('buildCartesianOption', () => {
  it('merges the supported tooltip, grid, and axis extensions into themed defaults', () => {
    const valueFormatter = (value: unknown) => String(value)
    const axisFormatter = (value: number) => String(value)

    const option = buildCartesianOption({
      animation: false,
      categories: ['Jan'],
      categoryBoundaryGap: true,
      horizontal: false,
      option: {
        tooltip: { valueFormatter },
        grid: { top: 8 },
        xAxis: { axisPointer: { type: 'shadow' } },
        yAxis: { minInterval: 1, axisLabel: { formatter: axisFormatter } }
      },
      series: SERIES,
      theme: THEME
    })

    expect(option).toMatchObject({
      grid: { top: 8 },
      tooltip: {
        trigger: 'axis',
        valueFormatter,
        backgroundColor: THEME.popover,
        borderColor: THEME.border
      },
      xAxis: {
        type: 'category',
        data: ['Jan'],
        axisPointer: { type: 'shadow', lineStyle: { color: THEME.mutedForeground } }
      },
      yAxis: {
        type: 'value',
        minInterval: 1,
        axisLabel: { color: THEME.foregroundTertiary, formatter: axisFormatter }
      }
    })
  })

  it('applies x-axis extensions to the value axis when the chart is horizontal', () => {
    const option = buildCartesianOption({
      animation: false,
      categories: ['Model'],
      categoryBoundaryGap: true,
      horizontal: true,
      option: {
        xAxis: { minInterval: 1 },
        yAxis: { axisLabel: { show: false } }
      },
      series: SERIES,
      theme: THEME
    })

    expect(option).toMatchObject({
      xAxis: { type: 'value', minInterval: 1 },
      yAxis: { type: 'category', data: ['Model'], axisLabel: { show: false } }
    })
  })

  it('uses a native scroll legend and reserves chart space for it', () => {
    const formatter = (name: string) => `${name} total`
    const option = buildCartesianOption({
      animation: false,
      categories: ['Jan'],
      categoryBoundaryGap: true,
      horizontal: false,
      option: { legend: { formatter } },
      series: SERIES,
      theme: THEME
    })

    expect(option).toMatchObject({
      legend: {
        formatter,
        textStyle: { color: THEME.mutedForeground },
        pageIconColor: THEME.mutedForeground,
        pageIconInactiveColor: THEME.border
      }
    })
  })

  it('opens a 90-day usage chart on exactly the most recent 30 days', () => {
    const categories = Array.from({ length: 90 }, (_, index) => `Day ${index + 1}`)
    const option = buildCartesianChart(
      {
        type: 'bar',
        categories,
        series: [{ name: 'Usage', values: categories.map(() => 1) }],
        visibleCategoryCount: 30
      },
      false,
      THEME
    )
    const chart = init(null, undefined, { renderer: 'svg', ssr: true, width: 800, height: 400 })

    try {
      chart.setOption(option)
      expect(chart.getOption()).toMatchObject({
        dataZoom: [
          { type: 'inside', startValue: 60, endValue: 89 },
          { type: 'slider', startValue: 60, endValue: 89 }
        ]
      })

      chart.dispatchAction({ type: 'dataZoom', dataZoomIndex: 1, start: 0, end: 25 })
      expect(chart.getOption()).toMatchObject({
        dataZoom: [{ startValue: 0 }, { startValue: 0 }]
      })
    } finally {
      chart.dispose()
    }
  })
})
