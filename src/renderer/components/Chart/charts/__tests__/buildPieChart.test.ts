import { createCanvas } from '@napi-rs/canvas'
import { type EChartsType, graphic, init, use as registerEchartsModules } from 'echarts/core'
import { CanvasRenderer, SVGRenderer } from 'echarts/renderers'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ChartTheme } from '../../useChartTheme'
import { buildPieChart } from '../buildPieChart'

registerEchartsModules([CanvasRenderer, SVGRenderer])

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

beforeAll(() => {
  const canvasContext = vi
    .spyOn(HTMLCanvasElement.prototype, 'getContext')
    .mockImplementation(function (this: HTMLCanvasElement) {
      return createCanvas(this.width || 800, this.height || 320).getContext('2d') as unknown as CanvasRenderingContext2D
    })
  return () => {
    canvasContext.mockRestore()
  }
})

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

const dominantGroup = { name: 'Model A', value: 100_000_001 }
const smallGroup = { name: 'Model B', value: 87 }
const zeroGroup = { name: 'Model C', value: 0 }
const skewedPair = [dominantGroup, smallGroup]
const leadingZero = [zeroGroup, ...skewedPair]
const skewedFrames = [
  { label: 'Jul 27', data: skewedPair },
  { label: 'Jul 28', data: skewedPair.map(({ name }) => ({ name, value: 0 })) }
]
const minSpan = (2 * Math.PI) / 180 - 1e-12

function getSectors(chart: EChartsType) {
  return chart
    .getZr()
    .storage.getDisplayList(true)
    .filter((element): element is graphic.Sector => element instanceof graphic.Sector)
}

function sectorSpan({ shape }: graphic.Sector) {
  return Math.abs(shape.endAngle - shape.startAngle)
}

function getVisibleSectors(chart: EChartsType) {
  return getSectors(chart).filter((sector) => Number.isFinite(sectorSpan(sector)) && sectorSpan(sector) > 0)
}

function expectSectorClick(chart: EChartsType, { shape }: graphic.Sector, dataIndex: number) {
  const { cx, cy, r, r0, startAngle, endAngle } = shape
  const radius = (r + r0) / 2
  const angle = (startAngle + endAngle) / 2
  const click = vi.fn()
  const zr = chart.getZr()
  const point = { zrX: cx + radius * Math.cos(angle), zrY: cy + radius * Math.sin(angle) }
  chart.on('click', click)

  zr.flush()
  for (const type of ['mousedown', 'mouseup', 'click'] as const) {
    zr.handler[type]({ ...point, type } as Parameters<typeof zr.handler.click>[0])
  }

  expect(click).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ...smallGroup, dataIndex }))
}

describe('buildPieChart on canvas', () => {
  let container: HTMLDivElement
  let chart: EChartsType

  beforeEach(() => {
    container = document.createElement('div')
    document.body.append(container)
    chart = init(container, undefined, { renderer: 'canvas', width: 800, height: 320 })
  })

  afterEach(() => {
    chart.dispose()
    container.remove()
  })

  it.each([
    { scenario: 'a skewed pair', data: skewedPair, dataIndex: 1 },
    { scenario: 'a skewed pair after a leading zero', data: leadingZero, dataIndex: 2 }
  ])('draws and hit-tests the small sector for $scenario on the daily timeline', ({ data, dataIndex }) => {
    const frames = [skewedFrames[1], { label: 'Jul 29', data }]
    chart.setOption(buildPieChart({ data: frames[0].data, timeline: { currentIndex: 1, frames } }, false, THEME))

    const sectors = getVisibleSectors(chart)
    expect(sectors).toHaveLength(2)
    const smallSector = sectors[1]
    expect(sectorSpan(smallSector)).toBeGreaterThanOrEqual(minSpan)
    expectSectorClick(chart, smallSector, dataIndex)
  })

  it('draws the small total sector and preserves its raw value', () => {
    chart.setOption(buildPieChart({ data: skewedPair }, false, THEME))

    const sectors = getVisibleSectors(chart)
    expect(sectors).toHaveLength(2)
    const smallSector = sectors[1]
    expect(sectorSpan(smallSector)).toBeGreaterThanOrEqual(minSpan)
    expectSectorClick(chart, smallSector, 1)
  })

  it('settles with no sectors when switching to a zero day during the entrance animation', async () => {
    const settings = { lazyUpdate: true, replaceMerge: ['series'] }
    const selectFrame = (currentIndex: number) =>
      chart.setOption(
        buildPieChart(
          { data: skewedFrames[currentIndex].data, timeline: { currentIndex, frames: skewedFrames } },
          true,
          THEME
        ),
        settings
      )

    selectFrame(0)
    await vi.waitFor(() => expect(getSectors(chart)).toHaveLength(2))
    await new Promise((resolve) => setTimeout(resolve, 180))
    expect(getSectors(chart).every((sector) => sector.animators.some((animator) => animator.getClip()))).toBe(true)

    chart.dispatchAction({ type: 'timelineChange', currentIndex: 1 })
    selectFrame(1)
    await new Promise((resolve) => setTimeout(resolve, 1100))

    expect(getVisibleSectors(chart)).toHaveLength(0)
  })

  it('draws only selected positive groups when the zero group remains selected', () => {
    const frames = [skewedFrames[1], { label: 'Jul 29', data: leadingZero }]
    chart.setOption(
      buildPieChart({ data: leadingZero, timeline: { currentIndex: 1, frames }, option: { legend: {} } }, false, THEME)
    )

    chart.dispatchAction({ type: 'legendUnSelect', name: dominantGroup.name })
    chart.dispatchAction({ type: 'legendUnSelect', name: smallGroup.name })
    expect(getVisibleSectors(chart)).toHaveLength(0)

    chart.dispatchAction({ type: 'legendSelect', name: smallGroup.name })
    const sectors = getVisibleSectors(chart)
    expect(sectors).toHaveLength(1)
    expectSectorClick(chart, sectors[0], 2)
  })
})
