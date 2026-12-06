// @vitest-environment node
import { init, use as registerEchartsModules } from 'echarts/core'
import { SVGRenderer } from 'echarts/renderers'
import { describe, expect, it } from 'vitest'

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

describe('buildPieChart', () => {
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
})
