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

  it('hides the deselection prompt while loading a timeline and restores it when loading finishes', () => {
    const timeline = { currentIndex: 0, frames }
    const { rerender } = render(<Chart type="pie" ariaLabel="Daily spending" data={data} timeline={timeline} />)

    deselectAll()
    expect(screen.getByRole('status').textContent).toBe('No categories selected')

    rerender(<Chart type="pie" ariaLabel="Daily spending" data={data} timeline={timeline} loading />)
    expect(screen.getByRole('img', { name: 'Daily spending', busy: true })).toBeTruthy()
    expect(screen.queryByRole('status')).toBeNull()

    rerender(<Chart type="pie" ariaLabel="Daily spending" data={data} timeline={timeline} />)
    expect(screen.getByRole('status').textContent).toBe('No categories selected')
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
  it('renders one button per unique category, including the localized unnamed group', () => {
    render(
      <Chart
        type="pie"
        ariaLabel="Regions"
        unnamedCategoryLabel="Sans nom"
        data={[
          { name: 'East', value: 1 },
          { name: 'East', value: 2 },
          { name: '', value: 1 },
          { name: '\n', value: 2 },
          { name: '  ', value: 4 },
          { name: 'West', value: 3 }
        ]}
      />
    )
    const buttons = screen.getAllByRole('button')
    expect(buttons.map((b) => b.textContent)).toEqual(['East', 'Sans nom', 'West'])
    for (const button of buttons) expect(button.getAttribute('aria-pressed')).toBe('true')
  })
})
