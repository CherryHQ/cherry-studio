// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { Chart } from '../chart'

type EchartsTestProps = {
  chartInstanceRef?: {
    current: { dispatchAction: (action: unknown) => void; getOption: () => unknown } | null
  }
  onLegendSelectionChange?: (selected: Record<string, boolean>) => void
}

// ECharts needs a canvas jsdom lacks; the option builder tests cover the option.
let echartsProps: EchartsTestProps | undefined
const dispatchAction = vi.fn()
// The selection map the mocked instance reports through getOption, mirroring
// what a real ECharts instance keeps (timeline frames) or clears (legend
// replacement) on its own.
const liveLegend: { selected: Record<string, boolean> } = { selected: {} }
vi.mock('../runtime/echarts', () => ({
  Echarts: (props: EchartsTestProps) => {
    echartsProps = props
    if (props.chartInstanceRef) {
      props.chartInstanceRef.current = {
        dispatchAction,
        getOption: () => ({ legend: [{ selected: liveLegend.selected }] })
      }
    }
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

afterEach(() => {
  cleanup()
  dispatchAction.mockClear()
  liveLegend.selected = {}
})

const data = [
  { name: 'Housing', value: 980 },
  { name: 'Food', value: 420 },
  { name: 'Transport', value: 260 }
]

describe('Chart pie legend keyboard operation (#26925)', () => {
  it('renders a focusable toggle button per category in a labeled group', () => {
    render(<Chart type="pie" ariaLabel="Spending" data={data} />)
    const group = screen.getByRole('group', { name: 'Chart legend' })
    expect(group).toBeTruthy()
    for (const { name } of data) {
      const button = screen.getByRole('button', { name })
      expect(button.getAttribute('aria-pressed')).toBe('true')
    }
  })

  it('uses the provided legendLabel for the toggle group', () => {
    render(<Chart type="pie" ariaLabel="Spending" data={data} legendLabel="Category filters" />)
    expect(screen.getByRole('group', { name: 'Category filters' })).toBeTruthy()
  })

  it('toggles the category through the ECharts legend action when the button is pressed', async () => {
    render(<Chart type="pie" ariaLabel="Spending" data={data} />)
    await userEvent.click(screen.getByRole('button', { name: 'Food' }))
    expect(dispatchAction).toHaveBeenCalledWith({ type: 'legendToggleSelect', name: 'Food' })
  })

  it('reflects legend selection changes from the chart in the pressed state', () => {
    render(<Chart type="pie" ariaLabel="Spending" data={data} />)
    act(() => echartsProps?.onLegendSelectionChange?.({ Housing: true, Food: false, Transport: true }))
    expect(screen.getByRole('button', { name: 'Food' }).getAttribute('aria-pressed')).toBe('false')
    expect(screen.getByRole('button', { name: 'Housing' }).getAttribute('aria-pressed')).toBe('true')
  })

  it('keeps a category deselected across timeline frames while new categories default to selected', () => {
    // ECharts keeps the legend's selection across a timeline frame switch, so
    // the buttons mirror it (#26925).
    const { rerender } = render(<Chart type="pie" ariaLabel="Spending" data={data} />)
    act(() => {
      liveLegend.selected = { Housing: true, Food: false, Transport: true }
      echartsProps?.onLegendSelectionChange?.(liveLegend.selected)
    })
    rerender(<Chart type="pie" ariaLabel="Spending" data={[...data, { name: 'Other', value: 90 }]} />)
    expect(screen.getByRole('button', { name: 'Food' }).getAttribute('aria-pressed')).toBe('false')
    expect(screen.getByRole('button', { name: 'Other' }).getAttribute('aria-pressed')).toBe('true')
  })

  it('reselects a category when the chart recreates its legend on an option rebuild', () => {
    // Replacing the legend clears the instance's selection map, so the
    // buttons must drop the stale deselection too (#26925).
    const { rerender } = render(<Chart type="pie" ariaLabel="Spending" data={data} />)
    act(() => {
      liveLegend.selected = { Housing: true, Food: false, Transport: true }
      echartsProps?.onLegendSelectionChange?.(liveLegend.selected)
    })
    expect(screen.getByRole('button', { name: 'Food' }).getAttribute('aria-pressed')).toBe('false')
    liveLegend.selected = {}
    rerender(<Chart type="pie" ariaLabel="Spending" data={data.map((datum) => ({ ...datum }))} />)
    expect(screen.getByRole('button', { name: 'Food' }).getAttribute('aria-pressed')).toBe('true')
  })
})
