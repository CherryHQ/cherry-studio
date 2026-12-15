import { createCanvas } from '@napi-rs/canvas'
import { MockCacheUtils } from '@test-mocks/renderer/CacheService'
import { mockUseInfiniteQuery, mockUseQuery, MockUseDataApiUtils } from '@test-mocks/renderer/useDataApi'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { getInstanceByDom } from 'echarts/core'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import i18n from '@renderer/i18n/resolver'
import type { AiUsageRecordTimelineResponse } from '@shared/data/api/schemas/aiUsageRecords'

import { EMPTY_STATS_METRICS } from '../usageAnalytics'
import UsageSettings from '../UsageSettings'

const targetDate = new Date(2026, 0, 20)
const timeline: AiUsageRecordTimelineResponse = {
  buckets: [
    {
      ...EMPTY_STATS_METRICS,
      date: '2026-01-19',
      providerId: 'dashscope',
      modelId: 'dashscope::qwen',
      totalTokens: 320
    },
    {
      ...EMPTY_STATS_METRICS,
      date: '2026-01-20',
      providerId: 'openai',
      modelId: 'openai::gpt-4o-mini',
      totalTokens: 159
    }
  ],
  costTotals: [],
  dailyCosts: []
}

vi.unmock('@data/hooks/useCache')
vi.unmock('@cherrystudio/ui')

describe('UsageDistributionChart hover legend', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en-us')
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 0, 21))
    MockCacheUtils.resetMocks()
    MockUseDataApiUtils.resetMocks()
    const providers: [] = []
    const refetch = vi.fn().mockResolvedValue(undefined)
    const mutate = vi.fn().mockResolvedValue(undefined)
    mockUseQuery.mockImplementation((path) => ({
      data: path === '/ai-usage-records/timeline' ? timeline : path === '/providers' ? providers : undefined,
      isLoading: false,
      isRefreshing: false,
      refetch,
      mutate
    }))

    // Supply the layout and drawing surface that jsdom lacks.
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(900)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(320)
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
      return createCanvas(this.width, this.height).getContext('2d') as unknown as CanvasRenderingContext2D
    })
    vi.stubGlobal('matchMedia', () => ({
      matches: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn()
    }))
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  afterAll(() => vi.unstubAllGlobals())

  it('keeps Daily legend filtering across timeline dates without changing the request filter', async () => {
    MockCacheUtils.setInitialState({
      persist: [
        ['settings.usage.chart_type', 'pie'],
        ['settings.usage.group_by', 'model'],
        ['settings.usage.rollup', 'daily'],
        ['settings.usage.chart_metric', 'tokens']
      ]
    })
    render(<UsageSettings />)

    const plot = await screen.findByRole('img', { name: 'Pie' }, { timeout: 5000 })
    const legend = screen.getByRole('group', { name: 'Chart legend' })
    const chart = getInstanceByDom(plot)!
    const dayModel = within(legend).getByRole('button', { name: 'gpt-4o-mini' })
    const requestsQuery = () =>
      mockUseInfiniteQuery.mock.calls.findLast(([path]) => path === '/ai-usage-records')?.[1]?.query
    const unfilteredRequestsQuery = { ...requestsQuery() }

    fireEvent.click(dayModel)
    expect(dayModel).toHaveAttribute('aria-pressed', 'false')
    const plotLegend = () =>
      (chart.getOption().legend as Array<{ show: boolean; selected: Record<string, boolean> }>)[0]
    await waitFor(() => expect(plotLegend()).toMatchObject({ show: false, selected: { 'gpt-4o-mini': false } }))
    act(() => {
      chart.dispatchAction({ type: 'timelineChange', currentIndex: 0 })
    })
    expect(dayModel).toHaveAttribute('aria-pressed', 'false')
    expect(plotLegend().selected['gpt-4o-mini']).toBe(false)
    expect(requestsQuery()).toEqual(unfilteredRequestsQuery)

    fireEvent.click(dayModel)
    await waitFor(() => expect(plotLegend().selected['gpt-4o-mini']).toBe(true))
  })

  it.each([
    ['bar', 'Bar', 80],
    ['line', 'Line', 159]
  ] as const)('keeps the %s legend sorted through a stationary filter click and clear', async (chartType, label, y) => {
    MockCacheUtils.setInitialState({
      persist: [
        ['settings.usage.chart_type', chartType],
        ['settings.usage.group_by', 'model'],
        ['settings.usage.rollup', 'daily'],
        ['settings.usage.chart_metric', 'tokens']
      ]
    })
    render(<UsageSettings />)

    const plot = await screen.findByRole('img', { name: label }, { timeout: 5000 })
    // The container renders before the lazy chart's effects create its ECharts instance.
    const chart = await waitFor(
      () => {
        const instance = getInstanceByDom(plot)
        expect(instance).toBeDefined()
        return instance!
      },
      { timeout: 5000 }
    )
    chart.resize()
    const renderer = chart.getZr()
    renderer.flush()

    type LegendModel = { getData(): Array<{ get(key: 'name'): string }> }
    const chartWithModel = chart as unknown as { getModel(): { getComponent(type: 'legend'): LegendModel } }
    const legendOrder = () =>
      chartWithModel
        .getModel()
        .getComponent('legend')
        .getData()
        .map((item) => item.get('name'))
    const day = 'Jan 20, 2026'
    const [xPixel, yPixel] = chart.convertToPixel({ gridIndex: 0 }, [day, y])
    const point = { clientX: Math.round(xPixel), clientY: Math.round(yPixel) }
    const viewport = renderer.painter.getViewportRoot()
    const clickPoint = () => {
      fireEvent.mouseDown(viewport, point)
      fireEvent.mouseUp(viewport, point)
      // jsdom does not synthesize the click from the press and release.
      fireEvent.click(viewport, point)
    }
    const expectTooltip = () => {
      const tooltip = within(plot)
      expect(tooltip.getByText(day)).toBeVisible()
      expect(tooltip.getByText('gpt-4o-mini').parentElement).toHaveTextContent(/^gpt-4o-mini159$/)
      expect(tooltip.getByText('qwen').parentElement).toHaveTextContent(/^qwen0$/)
    }
    const requestsQuery = () =>
      mockUseInfiniteQuery.mock.calls.findLast(([path]) => path === '/ai-usage-records')?.[1]?.query
    const unfilteredRequestsQuery = { ...requestsQuery() }

    expect(legendOrder()).toEqual(['qwen', 'gpt-4o-mini'])
    fireEvent.mouseMove(viewport, point)
    expect(legendOrder()).toEqual(['gpt-4o-mini', 'qwen'])
    expectTooltip()

    clickPoint()
    expect(screen.getByRole('button', { name: 'Clear' })).toBeVisible()
    expect(requestsQuery()).toMatchObject({
      providerId: 'openai',
      modelId: 'openai::gpt-4o-mini',
      from: targetDate.getTime(),
      to: new Date(2026, 0, 20, 23, 59, 59, 999).getTime()
    })
    expect(legendOrder()).toEqual(['gpt-4o-mini', 'qwen'])
    expectTooltip()

    clickPoint()
    expect(screen.queryByRole('button', { name: 'Clear' })).not.toBeInTheDocument()
    expect(requestsQuery()).toEqual(unfilteredRequestsQuery)
    expect(legendOrder()).toEqual(['gpt-4o-mini', 'qwen'])
    expectTooltip()

    fireEvent.mouseOut(viewport, { relatedTarget: document.body })
    expect(legendOrder()).toEqual(['qwen', 'gpt-4o-mini'])
  })
})
