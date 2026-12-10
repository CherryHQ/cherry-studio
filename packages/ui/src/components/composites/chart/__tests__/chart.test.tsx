// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { Chart, legendCategoryNames } from '../chart'

type LegendCallback = { onLegendAllDeselectedChange?: (allDeselected: boolean) => void }

// ECharts needs a canvas jsdom lacks; the option builder tests cover the option.
let echartsProps: LegendCallback | undefined
vi.mock('../runtime/echarts', () => ({
  Echarts: (props: LegendCallback) => {
    echartsProps = props
    return <div data-testid="echarts" />
  }
}))

// A stable object: the real hook memoizes its theme, and the Chart memoizes
// the built option on it.
const theme = {
  background: '#ffffff',
  border: '#dddddd',
  colors: ['#111111'],
  foregroundTertiary: '#999999',
  muted: '#eeeeee',
  mutedForeground: '#666666',
  popover: '#ffffff',
  popoverForeground: '#000000'
}
vi.mock('../use-chart-theme', () => ({
  useChartTheme: () => theme
}))

Object.defineProperty(window, 'matchMedia', {
  writable: true,
  value: vi.fn().mockImplementation((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn()
  }))
})

afterEach(cleanup)

const data = [
  { name: 'Food', value: 3 },
  { name: 'Travel', value: 2 },
  { name: 'Books', value: 1 }
]

function renderPie(props: { emptyLabel?: string } = {}) {
  return render(<Chart type="pie" ariaLabel="Spending" data={data} {...props} />)
}

describe('Chart pie empty state', () => {
  it('shows an empty-state prompt when every legend category is deselected (#26926)', () => {
    renderPie()
    expect(screen.queryByText('No categories selected')).toBeNull()
    act(() => echartsProps?.onLegendAllDeselectedChange?.(true))
    expect(screen.getByText('No categories selected')).toBeTruthy()
  })

  it('uses the provided emptyLabel for the empty state', () => {
    renderPie({ emptyLabel: 'Nothing to show' })
    act(() => echartsProps?.onLegendAllDeselectedChange?.(true))
    expect(screen.getByText('Nothing to show')).toBeTruthy()
  })

  it('hides the empty state again when a category is reselected', () => {
    renderPie()
    act(() => echartsProps?.onLegendAllDeselectedChange?.(true))
    act(() => echartsProps?.onLegendAllDeselectedChange?.(false))
    expect(screen.queryByText('No categories selected')).toBeNull()
  })

  it('clears the empty state when the chart is regenerated with new data', () => {
    const { rerender } = renderPie()
    act(() => echartsProps?.onLegendAllDeselectedChange?.(true))
    expect(screen.getByText('No categories selected')).toBeTruthy()
    rerender(<Chart type="pie" ariaLabel="Spending" data={[...data, { name: 'Other', value: 4 }]} />)
    expect(screen.queryByText('No categories selected')).toBeNull()
  })
})

describe('legendCategoryNames', () => {
  it('keeps one keyboard control per actionable legend name', () => {
    // Duplicate slices share one ECharts legend entry, so two buttons would
    // both toggle it and fight over one selection state (#26925).
    expect(
      legendCategoryNames([
        { name: 'East', value: 1 },
        { name: 'East', value: 2 },
        { name: 'West', value: 3 }
      ])
    ).toEqual(['East', 'West'])
  })

  it('omits unnamed slices, whose selection state cannot be tracked', () => {
    // ECharts omits the empty name from legend selection events, so a button
    // for it would announce the opposite of the live selection (#26925).
    expect(
      legendCategoryNames([
        { name: '', value: 1 },
        { name: 'West', value: 3 }
      ])
    ).toEqual(['West'])
  })
})

describe('Chart pie keyboard legend controls', () => {
  it('renders one button per unique named category', () => {
    render(
      <Chart
        type="pie"
        ariaLabel="Regions"
        data={[
          { name: 'East', value: 1 },
          { name: 'East', value: 2 },
          { name: '', value: 1 },
          { name: 'West', value: 3 }
        ]}
      />
    )
    const buttons = screen.getAllByRole('button')
    expect(buttons.map((b) => b.textContent)).toEqual(['East', 'West'])
    for (const button of buttons) expect(button.getAttribute('aria-pressed')).toBe('true')
  })
})
