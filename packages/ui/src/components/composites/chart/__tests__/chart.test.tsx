// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react'
import type * as EchartsCore from 'echarts/core'
import { init, use as registerEchartsModules } from 'echarts/core'
import { SVGRenderer } from 'echarts/renderers'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { Chart } from '../chart'

vi.mock('echarts/core', async (importOriginal) => {
  const echarts = await importOriginal<typeof EchartsCore>()
  return {
    ...echarts,
    init: vi.fn(() => echarts.init(null, undefined, { renderer: 'svg', ssr: true, width: 400, height: 320 }))
  }
})

registerEchartsModules([SVGRenderer])

beforeEach(() => {
  vi.mocked(init).mockClear()
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    }
  )
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const data = [
  { name: 'A', value: 3 },
  { name: 'B', value: 2 }
]
const frames = [
  { label: 'Jul 27', data },
  {
    label: 'Jul 28',
    data: [
      { name: 'A', value: 0 },
      { name: 'B', value: 0 }
    ]
  }
]

function getChart() {
  const chart = vi.mocked(init).mock.results[0]?.value
  if (!chart) throw new Error('Expected ECharts to be initialized')
  return chart
}

function dispatchAction(action: Parameters<EchartsCore.EChartsType['dispatchAction']>[0]) {
  act(() => {
    getChart().dispatchAction(action)
  })
}

function deselectAll() {
  act(() => {
    for (const { name } of data) {
      getChart().dispatchAction({ type: 'legendUnSelect', name })
    }
  })
}

describe('Chart pie empty state', () => {
  it('shows the default prompt after deselecting all categories and hides it when one is reselected', () => {
    render(<Chart type="pie" ariaLabel="Spending" data={data} />)
    expect(screen.queryByRole('status')).toBeNull()

    deselectAll()
    expect(screen.getByRole('status').textContent).toBe('No categories selected')

    dispatchAction({ type: 'legendSelect', name: 'A' })
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('uses emptyLabel for the prompt and clears it when new data replaces the legend', () => {
    const { rerender } = render(<Chart type="pie" ariaLabel="Spending" data={data} emptyLabel="Nothing to show" />)

    deselectAll()
    expect(screen.getByRole('status').textContent).toBe('Nothing to show')

    rerender(
      <Chart type="pie" ariaLabel="Spending" data={[...data, { name: 'C', value: 4 }]} emptyLabel="Nothing to show" />
    )
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('keeps the prompt across controlled timeline changes while every category is deselected (#27062)', () => {
    function DailyPie() {
      const [currentIndex, setCurrentIndex] = useState(0)
      const frame = frames[currentIndex]
      return (
        <Chart
          type="pie"
          ariaLabel={`Spending on ${frame.label}`}
          data={frame.data}
          timeline={{ currentIndex, frames }}
          onTimelineChange={setCurrentIndex}
        />
      )
    }

    render(<DailyPie />)
    expect(screen.getByRole('img', { name: 'Spending on Jul 27' })).toBeTruthy()
    deselectAll()
    expect(screen.getByRole('status')).toBeTruthy()

    dispatchAction({ type: 'timelineChange', currentIndex: 1 })
    expect(screen.getByRole('img', { name: 'Spending on Jul 28' })).toBeTruthy()
    expect(screen.getByRole('status')).toBeTruthy()

    dispatchAction({ type: 'timelineChange', currentIndex: 0 })
    expect(screen.getByRole('img', { name: 'Spending on Jul 27' })).toBeTruthy()
    expect(screen.getByRole('status')).toBeTruthy()

    dispatchAction({ type: 'legendSelect', name: 'A' })
    expect(screen.queryByRole('status')).toBeNull()

    deselectAll()
    expect(screen.getByRole('status')).toBeTruthy()
    dispatchAction({ type: 'timelineChange', currentIndex: 1 })
    expect(screen.getByRole('img', { name: 'Spending on Jul 28' })).toBeTruthy()
    expect(screen.getByRole('status')).toBeTruthy()
  })

  it('clears the prompt when the active timeline frame adds a default-selected category', () => {
    const { rerender } = render(
      <Chart type="pie" ariaLabel="Daily spending" data={data} timeline={{ currentIndex: 0, frames }} />
    )

    deselectAll()
    expect(screen.getByRole('status')).toBeTruthy()

    const nextData = [data[0], { name: 'C', value: 4 }]
    const nextFrames = [{ ...frames[0], data: nextData }, frames[1]]
    rerender(
      <Chart type="pie" ariaLabel="Daily spending" data={nextData} timeline={{ currentIndex: 0, frames: nextFrames }} />
    )
    expect(screen.queryByRole('status')).toBeNull()

    dispatchAction({ type: 'legendUnSelect', name: 'C' })
    expect(screen.getByRole('status')).toBeTruthy()
  })
})

describe('Chart pie keyboard legend controls', () => {
  const regions = [
    { name: 'East', value: 1 },
    { name: 'East', value: 2 },
    { name: '', value: 1 },
    { name: 'West', value: 3 }
  ]
  const pressed = (name: string) => screen.getByRole('button', { name }).getAttribute('aria-pressed')
  const legendSelected = () => getChart().getOption().legend as Array<{ selected?: Record<string, boolean> }>

  it('renders one focusable toggle per unique named category in a labeled group', () => {
    render(<Chart type="pie" ariaLabel="Regions" data={regions} />)
    const group = screen.getByRole('group', { name: 'Chart legend' })
    expect(Array.from(group.querySelectorAll('button')).map((button) => button.textContent)).toEqual(['East', 'West'])
    expect(pressed('East')).toBe('true')
    expect(pressed('West')).toBe('true')
  })

  it('uses the provided legendLabel for the toggle group', () => {
    render(<Chart type="pie" ariaLabel="Regions" data={regions} legendLabel="Category filters" />)
    expect(screen.getByRole('group', { name: 'Category filters' })).toBeTruthy()
  })

  it('toggles a category through the chart legend and mirrors the new state', () => {
    render(<Chart type="pie" ariaLabel="Regions" data={regions} />)
    act(() => screen.getByRole('button', { name: 'East' }).click())
    expect(legendSelected()[0].selected?.East).toBe(false)
    expect(pressed('East')).toBe('false')
  })

  it('mirrors selection changes made directly on the chart', () => {
    render(<Chart type="pie" ariaLabel="Regions" data={regions} />)
    dispatchAction({ type: 'legendUnSelect', name: 'West' })
    expect(pressed('West')).toBe('false')
    dispatchAction({ type: 'legendSelect', name: 'West' })
    expect(pressed('West')).toBe('true')
  })

  it('keeps a category deselected across timeline frames', () => {
    render(<Chart type="pie" ariaLabel="Spending" data={data} timeline={{ currentIndex: 0, frames }} />)
    act(() => screen.getByRole('button', { name: 'A' }).click())
    dispatchAction({ type: 'timelineChange', currentIndex: 1 })
    expect(pressed('A')).toBe('false')
    expect(pressed('B')).toBe('true')
  })

  it('lists the categories of the active timeline frame without a change callback', () => {
    const nextFrames = [
      frames[0],
      {
        label: 'Jul 28',
        data: [
          { name: 'A', value: 1 },
          { name: 'C', value: 2 }
        ]
      }
    ]
    render(<Chart type="pie" ariaLabel="Spending" data={data} timeline={{ currentIndex: 0, frames: nextFrames }} />)
    dispatchAction({ type: 'timelineChange', currentIndex: 1 })
    expect(screen.queryByRole('button', { name: 'B' })).toBeNull()
    expect(pressed('C')).toBe('true')
  })

  it('reselects a category when a rebuilt chart starts with every legend item selected', () => {
    const { rerender } = render(<Chart type="pie" ariaLabel="Regions" data={regions} />)
    act(() => screen.getByRole('button', { name: 'East' }).click())
    expect(pressed('East')).toBe('false')
    rerender(<Chart type="pie" ariaLabel="Regions" data={regions.map((datum) => ({ ...datum }))} />)
    expect(legendSelected()[0].selected?.East).toBeUndefined()
    expect(pressed('East')).toBe('true')
  })

  it('highlights the focused category on the chart and clears it on blur', () => {
    render(<Chart type="pie" ariaLabel="Regions" data={regions} />)
    const dispatch = vi.spyOn(getChart(), 'dispatchAction').mockImplementation(() => {})
    const east = screen.getByRole('button', { name: 'East' })
    act(() => east.focus())
    expect(dispatch).toHaveBeenCalledWith({ type: 'highlight', seriesIndex: 0, name: 'East' })
    expect(dispatch).toHaveBeenCalledWith({ type: 'legendScroll', scrollDataIndex: 0 })
    act(() => east.blur())
    expect(dispatch).toHaveBeenCalledWith({ type: 'downplay', seriesIndex: 0, name: 'East' })
  })
})
