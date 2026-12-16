// @vitest-environment jsdom
import { act, cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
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

describe('Chart external pie legend', () => {
  it('keeps the full name keyboard-operable and preserves visibility by id across timeline updates', async () => {
    const user = userEvent.setup()
    const longName = 'W'.repeat(190)
    const entries = [
      { id: 'a', name: longName },
      { id: 'b', name: 'Other model' }
    ]
    const frames = [4, 8].map((value) => ({
      label: String(value),
      data: entries.map(({ name }, index) => ({ name, value: value + index }))
    }))
    const chart = (currentIndex: number) => (
      <Chart
        type="pie"
        ariaLabel="Usage pie"
        data={frames[currentIndex].data}
        timeline={{ currentIndex, frames }}
        externalLegend={{ label: 'Chart legend', entries }}
      />
    )
    const { rerender } = render(chart(0))
    const legend = screen.getByRole('group', { name: 'Chart legend' })
    const longButton = within(legend).getByRole('button', { name: longName })
    expect(longButton.textContent).toBe(longName)
    await user.tab()
    await user.tab()
    expect(document.activeElement).toBe(longButton)
    await user.keyboard('[Space]')
    expect(longButton.getAttribute('aria-pressed')).toBe('false')
    rerender(chart(1))
    expect(document.activeElement).toBe(longButton)
    expect(longButton.getAttribute('aria-pressed')).toBe('false')
    await user.click(within(legend).getByRole('button', { name: 'Other model' }))
    expect(screen.getByRole('status').textContent).toBe('No categories selected')
    await user.click(longButton)
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('restores the canvas legend when leaving the external timeline legend', async () => {
    const user = userEvent.setup()
    const externalLegend = { label: 'Chart legend', entries: data.map(({ name }) => ({ id: name, name })) }
    const chart = (external: boolean) => (
      <Chart
        type="pie"
        ariaLabel="Usage pie"
        data={data}
        timeline={{ currentIndex: 0, frames }}
        externalLegend={external ? externalLegend : undefined}
      />
    )
    const currentLegend = () => {
      const instance = vi.mocked(init).mock.results.at(-1)?.value
      if (!instance) throw new Error('Expected ECharts to be initialized')
      const legends = instance.getOption().legend as Array<{ show: boolean; selected: Record<string, boolean> }>
      const legend = legends[0]
      if (!legend) throw new Error('Expected a pie legend')
      return legend
    }
    const { rerender } = render(chart(false))
    expect(currentLegend().show).toBe(true)
    rerender(chart(true))
    await user.click(screen.getByRole('button', { name: 'A' }))
    expect(currentLegend()).toMatchObject({ show: false, selected: { A: false } })
    rerender(chart(false))
    expect(screen.queryByRole('group', { name: 'Chart legend' })).toBeNull()
    expect(currentLegend().show).toBe(true)
    expect(currentLegend().selected.A).not.toBe(false)
  })

  it('does not add DOM legend buttons to default pie charts', () => {
    render(<Chart type="pie" ariaLabel="Spending" data={data} />)
    expect(screen.queryByRole('button')).toBeNull()
  })
})
