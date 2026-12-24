import { MockCacheUtils } from '@test-mocks/renderer/CacheService'
import { fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Activity } from 'react'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'
import i18n from '@renderer/i18n/resolver'
import type { AiUsageRecordEntry } from '@shared/data/types/aiUsageRecord'

import { EMPTY_STATS_METRICS } from '../usageAnalytics'
import UsageSettings from '../UsageSettings'
import type * as UseUsageDataModule from '../useUsageData'
import { useUsageData, type useUsageEntriesData } from '../useUsageData'

const usageDataOverride = vi.hoisted(() => ({ current: {} as Record<string, unknown> }))
const useUsageEntriesDataMock = vi.hoisted(() =>
  vi.fn<typeof useUsageEntriesData>(() => ({
    entries: [],
    total: 0,
    isLoading: false,
    isRefreshing: false,
    error: undefined,
    hasNext: false,
    loadNext: vi.fn()
  }))
)

vi.unmock('@data/hooks/useCache')

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal<typeof CherryStudioUi>())

vi.mock('@renderer/hooks/useProvider', () => ({
  useProviders: () => ({ providers: [] })
}))

vi.mock('@cherrystudio/ui/chart', () => ({
  Chart: ({
    onDataPointClick
  }: {
    onDataPointClick?: (params: { seriesIndex?: number; dataIndex: number }) => void
  }) =>
    onDataPointClick ? (
      <button type="button" onClick={() => onDataPointClick({ seriesIndex: 0, dataIndex: 0 })}>
        MockChartPoint
      </button>
    ) : null
}))

vi.mock('../UsageEntriesTable', () => ({
  UsageEntriesTable: ({
    entries,
    activeFilterLabel,
    onClearFilter
  }: {
    entries: AiUsageRecordEntry[]
    activeFilterLabel?: string
    onClearFilter?: () => void
  }) => (
    <>
      {activeFilterLabel && (
        <div>
          <span>{activeFilterLabel}</span>
          <button type="button" onClick={onClearFilter}>
            ClearFilter
          </button>
        </div>
      )}
      {entries.map((entry) => (
        <div key={entry.id}>{entry.modelName ?? entry.id}</div>
      ))}
    </>
  )
}))

vi.mock('../useUsageData', async (importOriginal) => {
  const actual = await importOriginal<typeof UseUsageDataModule>()
  const totals = {
    costCurrency: null,
    totalCost: 0,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalTokens: 0,
    totalNoCacheTokens: 0,
    totalCacheReadTokens: 0,
    totalCacheWriteTokens: 0,
    recordCount: 0,
    requestCount: 0,
    turnCount: 0,
    estimatedRequestCount: 0,
    unpricedRequestCount: 0
  }

  return {
    ...actual,
    useUsageData: vi.fn(() => ({
      cacheRateGroups: [],
      cacheRatesLoading: false,
      cacheRatesError: undefined,
      costTotals: [],
      costCurrency: undefined,
      timelineBuckets: [],
      overviewBuckets: [],
      exploreBuckets: [],
      exploreTimelineRows: [],
      overviewTotals: totals,
      previousOverviewTotals: totals,
      exploreTotals: totals,
      exploreOther: totals,
      timelineLoading: false,
      overviewLoading: false,
      timelineError: undefined,
      overviewError: undefined,
      refetchOverview: vi.fn(),
      exploreStatsLoading: false,
      exploreTimelineLoading: false,
      ...usageDataOverride.current
    })),
    useUsageEntriesData: useUsageEntriesDataMock
  }
})

beforeAll(async () => {
  await i18n.changeLanguage('zh-cn')
  if (!HTMLElement.prototype.hasPointerCapture) HTMLElement.prototype.hasPointerCapture = () => false
  if (!HTMLElement.prototype.releasePointerCapture) HTMLElement.prototype.releasePointerCapture = () => {}
  if (!HTMLElement.prototype.setPointerCapture) HTMLElement.prototype.setPointerCapture = () => {}
  HTMLElement.prototype.scrollIntoView = () => {}
})

function TwoUsageTabs({ activeTab }: { activeTab: 'launchpad' | 'settings' }) {
  return (
    <>
      <section aria-label="Launchpad Usage">
        <Activity mode={activeTab === 'launchpad' ? 'visible' : 'hidden'}>
          <UsageSettings />
        </Activity>
      </section>
      <section aria-label="Settings Usage">
        <Activity mode={activeTab === 'settings' ? 'visible' : 'hidden'}>
          <UsageSettings />
        </Activity>
      </section>
    </>
  )
}

describe('UsageSettings', () => {
  beforeEach(() => {
    MockCacheUtils.resetMocks()
    usageDataOverride.current = {}
    useUsageEntriesDataMock.mockReset()
  })

  it('shows zero and unavailable recent rates with both averages, and hides the empty section', () => {
    const empty = render(<UsageSettings />)
    expect(screen.queryByText('近期缓存命中率')).not.toBeInTheDocument()
    empty.unmount()
    usageDataOverride.current = {
      cacheRateGroups: [
        {
          providerId: 'provider',
          providerName: 'Provider',
          modelId: 'model',
          modelName: 'Model',
          requestCount: 2,
          availableRequestCount: 1,
          zeroHitRequestCount: 1,
          averageHitRate: 0,
          averageHitRateExcludingZeroHit: null,
          requests: [
            {
              id: 'zero',
              createdAt: '2026-01-01T00:00:00Z',
              inputTokens: 10,
              noCacheTokens: null,
              cacheReadTokens: 0,
              cacheWriteTokens: null,
              hitRate: 0
            },
            {
              id: 'missing',
              createdAt: '2026-01-01T00:00:00Z',
              inputTokens: 10,
              noCacheTokens: null,
              cacheReadTokens: null,
              cacheWriteTokens: null,
              hitRate: null
            }
          ]
        }
      ]
    }
    render(<UsageSettings />)
    expect(screen.getByText('近期缓存命中率')).toBeInTheDocument()
    expect(screen.getAllByText('0%').length).toBeGreaterThan(0)
    expect(screen.getByText('—')).toBeInTheDocument()
    expect(screen.getByText(/平均值: 0%/)).toBeInTheDocument()
    expect(screen.getByText(/排除零命中的平均值: —/)).toBeInTheDocument()
  })

  it('includes the new day when the open page regains focus after midnight', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(new Date(2026, 0, 31, 23, 59))
      render(<UsageSettings />)
      vi.setSystemTime(new Date(2026, 1, 1, 0, 1))
      fireEvent.focus(window)

      expect(useUsageData).toHaveBeenLastCalledWith(
        expect.objectContaining({
          windowRange: {
            from: new Date(2026, 0, 3).getTime(),
            to: new Date(2026, 1, 1, 23, 59, 59, 999).getTime()
          },
          previousWindowRange: {
            from: new Date(2025, 11, 4).getTime(),
            to: new Date(2026, 0, 2, 23, 59, 59, 999).getTime()
          }
        })
      )
    } finally {
      vi.useRealTimers()
    }
  })

  it('discloses that totals may include local estimates even for an empty selection', () => {
    render(<UsageSettings />)

    expect(screen.getByText('总计可能包含本地成本估算；实际费用以服务商账单为准。')).toBeVisible()
  })

  it('restores the view selections after leaving and returning to the page', async () => {
    const user = userEvent.setup()
    const first = render(<UsageSettings />)

    await user.click(screen.getByRole('radio', { name: '最近 90 天' }))
    await user.click(screen.getByRole('combobox', { name: '分组' }))
    await user.click(await screen.findByRole('option', { name: '模型' }))
    await user.click(screen.getByRole('button', { name: '饼图' }))
    await user.click(screen.getByRole('radio', { name: '总计' }))
    await user.click(screen.getByRole('combobox', { name: 'Top' }))
    await user.click(await screen.findByRole('option', { name: '20' }))

    first.unmount()
    render(<UsageSettings />)

    expect(screen.getByRole('radio', { name: '最近 90 天' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByRole('combobox', { name: '分组' })).toHaveTextContent('模型')
    expect(screen.getByRole('button', { name: '饼图' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('radio', { name: '总计' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByRole('combobox', { name: 'Top' })).toHaveTextContent('20')
  })

  it('shows the full total including Other and preserves the trend chart when returning from Total', async () => {
    const user = userEvent.setup()
    usageDataOverride.current = {
      overviewTotals: { ...EMPTY_STATS_METRICS, totalTokens: 2400, requestCount: 12 },
      exploreTotals: { ...EMPTY_STATS_METRICS, totalTokens: 2400, requestCount: 12 },
      exploreBuckets: [
        {
          ...EMPTY_STATS_METRICS,
          groupBy: 'provider',
          providerId: 'openai',
          providerName: 'OpenAI',
          totalTokens: 1800,
          requestCount: 8
        }
      ],
      exploreOther: { ...EMPTY_STATS_METRICS, totalTokens: 600, requestCount: 4 }
    }
    render(<UsageSettings />)

    await user.click(screen.getByRole('button', { name: '折线图' }))
    await user.click(screen.getByRole('radio', { name: '总计' }))

    expect(screen.getByText('总计 · Token')).toBeInTheDocument()
    expect(screen.getByLabelText('总计 · Token')).toHaveTextContent('2400')
    expect(screen.getByRole('button', { name: '折线图' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '柱状图' })).toHaveAttribute('aria-pressed', 'true')

    await user.click(screen.getByRole('combobox', { name: '指标' }))
    await user.click(await screen.findByRole('option', { name: '请求数' }))
    expect(screen.getByText('总计 · 请求数')).toBeInTheDocument()
    expect(screen.getByLabelText('总计 · 请求数')).toHaveTextContent('12')

    await user.click(screen.getByRole('radio', { name: '按周' }))
    expect(screen.getByRole('button', { name: '折线图' })).toBeEnabled()
    expect(screen.getByRole('button', { name: '折线图' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('waits for aggregate data before showing a zero total', () => {
    MockCacheUtils.setInitialState({ persist: [['settings.usage.rollup', 'total']] })
    usageDataOverride.current = { exploreStatsLoading: true }
    const view = render(<UsageSettings />)
    expect(screen.queryByLabelText('总计 · Token')).not.toBeInTheDocument()

    usageDataOverride.current = { exploreStatsLoading: false }
    view.rerender(<UsageSettings />)
    expect(screen.getByLabelText('总计 · Token')).toHaveTextContent('0')
  })
  it('does not report a zero total when aggregate loading fails, and recovers to a real zero', () => {
    MockCacheUtils.setInitialState({ persist: [['settings.usage.rollup', 'total']] })
    usageDataOverride.current = { exploreStatsError: new Error('Stats unavailable') }
    const view = render(<UsageSettings />)

    expect(screen.queryByLabelText('总计 · Token')).not.toBeInTheDocument()
    expect(screen.getByRole('alert')).toBeInTheDocument()

    usageDataOverride.current = {}
    view.rerender(<UsageSettings />)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByLabelText('总计 · Token')).toHaveTextContent('0')
  })
  it('reports a failed trend query separately from a successful empty query', () => {
    MockCacheUtils.setInitialState({ persist: [['settings.usage.rollup', 'daily']] })
    usageDataOverride.current = { exploreTimelineError: new Error('Timeline unavailable') }
    const view = render(<UsageSettings />)
    const emptyLabel = i18n.t('settings.usage.explore.noBreakdown')

    expect(screen.getByRole('alert')).toHaveTextContent(i18n.t('common.error'))
    expect(screen.queryByText(emptyLabel)).not.toBeInTheDocument()

    usageDataOverride.current = {}
    view.rerender(<UsageSettings />)

    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByText(emptyLabel)).toBeInTheDocument()
  })

  it.each(['loading', 'error'])('does not show a numeric analysis summary while %s', (state) => {
    usageDataOverride.current = {
      overviewTotals: { ...EMPTY_STATS_METRICS, requestCount: 1 },
      exploreStatsLoading: state === 'loading',
      exploreStatsError: state === 'error' ? new Error('Unavailable') : undefined
    }
    render(<UsageSettings />)
    const header = screen.getByText('分析').parentElement!
    expect(header).not.toHaveTextContent('· 0')
  })

  it('uses the aggregate response currency for the Total amount and analysis summary', () => {
    MockCacheUtils.setInitialState({
      persist: [
        ['settings.usage.rollup', 'total'],
        ['settings.usage.chart_metric', 'cost']
      ]
    })
    usageDataOverride.current = {
      overviewTotals: { ...EMPTY_STATS_METRICS, requestCount: 1 },
      costCurrency: 'USD',
      exploreTotals: { ...EMPTY_STATS_METRICS, totalCost: 12, costCurrency: 'CNY' }
    }
    render(<UsageSettings />)
    expect(screen.getByLabelText('总计 · 成本')).toHaveTextContent('¥12.00')
    expect(screen.getByText('分析').parentElement!).toHaveTextContent('¥12.00')
  })

  it('shows usage analytics without the personal profile editor', () => {
    render(<UsageSettings />)
    expect(screen.getByRole('heading', { name: '概览' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '头像' })).not.toBeInTheDocument()
  })

  it('opens the Requests secondary page filtered by the clicked line chart point and returns cleanly', async () => {
    const user = userEvent.setup()
    const today = new Date()
    const yyyy = today.getFullYear()
    const mm = String(today.getMonth() + 1).padStart(2, '0')
    const dd = String(today.getDate()).padStart(2, '0')
    const todayKey = `${yyyy}-${mm}-${dd}`
    const startOf30d = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 29)
    const startKey = `${startOf30d.getFullYear()}-${String(startOf30d.getMonth() + 1).padStart(2, '0')}-${String(startOf30d.getDate()).padStart(2, '0')}`

    MockCacheUtils.setInitialState({
      persist: [
        ['settings.usage.chart_type', 'line'],
        ['settings.usage.group_by', 'model'],
        ['settings.usage.rollup', 'daily']
      ]
    })
    usageDataOverride.current = {
      overviewTotals: { ...EMPTY_STATS_METRICS, totalTokens: 100, requestCount: 1, recordCount: 1 },
      timelineBuckets: [
        {
          date: todayKey,
          costCurrency: null,
          totalTokens: 100,
          totalNoCacheTokens: 100,
          totalCacheReadTokens: 0,
          totalCacheWriteTokens: 0,
          totalCost: 0,
          recordCount: 1,
          requestCount: 1,
          turnCount: 0,
          estimatedRequestCount: 0,
          unpricedRequestCount: 1
        }
      ],
      exploreTimelineRows: [
        {
          date: startKey,
          providerId: 'openai',
          providerName: 'OpenAI',
          modelId: 'openai::gpt-4o',
          costCurrency: null,
          totalTokens: 100,
          totalNoCacheTokens: 100,
          totalCacheReadTokens: 0,
          totalCacheWriteTokens: 0,
          totalCost: 0,
          recordCount: 1,
          requestCount: 1,
          turnCount: 0,
          estimatedRequestCount: 0,
          unpricedRequestCount: 1
        }
      ]
    }

    render(<UsageSettings />)

    // Entries list is not mounted on the overview page
    expect(useUsageEntriesDataMock).not.toHaveBeenCalled()

    await user.click(await screen.findByRole('button', { name: 'MockChartPoint' }))

    expect(screen.getByRole('heading', { name: '请求' })).toBeVisible()
    expect(useUsageEntriesDataMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        windowRange: {
          from: new Date(startOf30d.getFullYear(), startOf30d.getMonth(), startOf30d.getDate(), 0, 0, 0, 0).getTime(),
          to: new Date(startOf30d.getFullYear(), startOf30d.getMonth(), startOf30d.getDate(), 23, 59, 59, 999).getTime()
        },
        groupFilter: { providerId: 'openai', modelId: 'openai::gpt-4o' }
      })
    )
    expect(screen.getByText(/gpt-4o/)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'ClearFilter' }))
    expect(screen.queryByRole('button', { name: 'ClearFilter' })).not.toBeInTheDocument()
    expect(useUsageEntriesDataMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        groupFilter: undefined
      })
    )

    await user.click(screen.getByRole('button', { name: '返回' }))
    expect(screen.getByRole('heading', { name: '概览' })).toBeVisible()
  })

  it('clears the Launchpad Requests drill-down when Settings changes the shared date window', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(new Date(2026, 3, 15, 12))
      const user = userEvent.setup()
      const startOf30d = new Date(2026, 2, 17).getTime()
      const endOf30d = new Date(2026, 3, 15, 23, 59, 59, 999).getTime()
      const entries = [
        ['old-drilldown', new Date(2026, 0, 16, 12).getTime(), 'openai', 'openai::gpt-4o'],
        ['before-30d', startOf30d - 1, 'anthropic', 'anthropic::claude-3'],
        ['at-30d-start', startOf30d, 'anthropic', 'anthropic::claude-3'],
        ['at-30d-end', endOf30d, 'openai', 'openai::gpt-4o'],
        ['after-30d', endOf30d + 1, 'openai', 'openai::gpt-4o']
      ] as const
      const records = entries.map(
        ([name, timestamp, providerId, modelId], index): AiUsageRecordEntry => ({
          id: `019c0800-0000-7000-8000-00000000000${index}`,
          requestId: name,
          recordKind: 'invocation',
          requestCount: 1,
          messageKind: null,
          messageId: null,
          providerId,
          providerName: null,
          sourceType: null,
          sourceId: null,
          sourceName: null,
          sourceIcon: null,
          modelId,
          modelName: name,
          modality: 'language',
          apiKeyId: null,
          apiKeyLabel: null,
          apiKeyMasked: null,
          apiKeyAttribution: 'unknown',
          authMethod: null,
          inputTokens: null,
          outputTokens: null,
          totalTokens: null,
          reasoningTokens: null,
          noCacheTokens: null,
          cacheReadTokens: null,
          cacheWriteTokens: null,
          imageCount: null,
          cost: null,
          costCurrency: null,
          costSource: null,
          costBreakdown: null,
          pricingSnapshot: null,
          timeFirstTokenMs: null,
          timeCompletionMs: null,
          timeThinkingMs: null,
          createdAt: new Date(timestamp).toISOString()
        })
      )
      useUsageEntriesDataMock.mockImplementation(({ windowRange, groupFilter }) => {
        const matchingEntries = records.filter((record) => {
          const timestamp = Date.parse(record.createdAt)
          return (
            timestamp >= windowRange.from &&
            timestamp <= windowRange.to &&
            (groupFilter?.providerId === undefined || record.providerId === groupFilter.providerId) &&
            (groupFilter?.modelId === undefined || record.modelId === groupFilter.modelId)
          )
        })
        return {
          entries: matchingEntries,
          total: matchingEntries.length,
          isLoading: false,
          isRefreshing: false,
          error: undefined,
          hasNext: false,
          loadNext: vi.fn()
        }
      })
      MockCacheUtils.setInitialState({
        persist: [
          ['settings.usage.chart_type', 'line'],
          ['settings.usage.group_by', 'model'],
          ['settings.usage.rollup', 'daily']
        ]
      })
      const metrics = { ...EMPTY_STATS_METRICS, totalTokens: 100, totalNoCacheTokens: 100, requestCount: 1 }
      usageDataOverride.current = {
        timelineBuckets: [{ ...metrics, date: '2026-04-15' }],
        exploreTimelineRows: [
          { ...metrics, date: '2026-01-16', providerId: 'openai', providerName: 'OpenAI', modelId: 'openai::gpt-4o' }
        ]
      }

      const { rerender } = render(<TwoUsageTabs activeTab="launchpad" />)
      const launchpad = within(screen.getByRole('region', { name: 'Launchpad Usage' }))
      const settings = within(screen.getByRole('region', { name: 'Settings Usage' }))

      await user.click(launchpad.getByRole('radio', { name: '最近 90 天' }))
      await user.click(launchpad.getByRole('button', { name: 'MockChartPoint' }))
      expect(launchpad.getByRole('button', { name: 'ClearFilter' })).toBeVisible()
      expect(launchpad.getByText('old-drilldown')).toBeVisible()
      expect(launchpad.queryByText('at-30d-start')).not.toBeInTheDocument()
      expect(launchpad.queryByText('at-30d-end')).not.toBeInTheDocument()

      rerender(<TwoUsageTabs activeTab="settings" />)
      rerender(<TwoUsageTabs activeTab="launchpad" />)
      expect(launchpad.getByRole('button', { name: 'ClearFilter' })).toBeVisible()
      expect(launchpad.getByText('old-drilldown')).toBeVisible()

      rerender(<TwoUsageTabs activeTab="settings" />)
      expect(settings.getByRole('radio', { name: '最近 90 天' })).toHaveAttribute('aria-checked', 'true')
      await user.click(settings.getByRole('radio', { name: '最近 30 天' }))
      rerender(<TwoUsageTabs activeTab="launchpad" />)

      expect(launchpad.getByText('at-30d-start')).toBeVisible()
      expect(launchpad.getByText('at-30d-end')).toBeVisible()
      expect(launchpad.queryByText('old-drilldown')).not.toBeInTheDocument()
      expect(launchpad.queryByText('before-30d')).not.toBeInTheDocument()
      expect(launchpad.queryByText('after-30d')).not.toBeInTheDocument()
      expect(launchpad.queryByRole('button', { name: 'ClearFilter' })).not.toBeInTheDocument()
      expect(launchpad.getByRole('radio', { name: '最近 30 天' })).toHaveAttribute('aria-checked', 'true')
      expect(launchpad.getByText(/^最近 30 天 · /)).toBeVisible()

      rerender(<TwoUsageTabs activeTab="settings" />)
      await user.click(settings.getByRole('radio', { name: '最近 90 天' }))
      rerender(<TwoUsageTabs activeTab="launchpad" />)

      expect(launchpad.queryByRole('button', { name: 'ClearFilter' })).not.toBeInTheDocument()
      expect(launchpad.getByText('old-drilldown')).toBeVisible()
      expect(launchpad.getByText('at-30d-end')).toBeVisible()
    } finally {
      vi.useRealTimers()
    }
  })

  it('defaults to model providers, opens the secondary page, switches to local agents with turns labels, and clears drill-down on scope change', async () => {
    const user = userEvent.setup()
    MockCacheUtils.setInitialState({
      persist: [
        ['settings.usage.chart_type', 'bar'],
        ['settings.usage.chart_metric', 'requests'],
        ['settings.usage.group_by', 'provider'],
        ['settings.usage.rollup', 'total']
      ]
    })
    const providerMetrics = {
      ...EMPTY_STATS_METRICS,
      totalTokens: 400,
      totalNoCacheTokens: 100,
      requestCount: 1,
      turnCount: 0,
      recordCount: 1
    }
    const localMetrics = {
      ...EMPTY_STATS_METRICS,
      totalTokens: 400,
      totalNoCacheTokens: 100,
      requestCount: 0,
      turnCount: 3,
      recordCount: 3
    }
    usageDataOverride.current = {
      overviewTotals: providerMetrics,
      timelineBuckets: [{ ...providerMetrics, date: '2026-06-10' }],
      exploreBuckets: [{ ...providerMetrics, groupBy: 'provider', providerId: 'openai', providerName: 'OpenAI' }],
      exploreTotals: providerMetrics
    }

    render(<UsageSettings />)

    // Default scope is 'provider' (Local Agents panel hidden)
    expect(screen.getByRole('radio', { name: '模型服务' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.queryByRole('radio', { name: '全部' })).not.toBeInTheDocument()
    expect(vi.mocked(useUsageData)).toHaveBeenLastCalledWith(expect.objectContaining({ scope: 'provider' }))
    expect(useUsageEntriesDataMock).not.toHaveBeenCalled()
    expect(screen.queryByRole('heading', { name: '本地智能体' })).not.toBeInTheDocument()

    // Clicking a chart point drills into the Requests secondary page
    await user.click(screen.getByRole('button', { name: 'MockChartPoint' }))
    expect(screen.getByRole('heading', { name: '请求' })).toBeVisible()
    expect(screen.getByText('OpenAI')).toBeVisible()
    expect(useUsageEntriesDataMock).toHaveBeenLastCalledWith(expect.objectContaining({ scope: 'provider' }))

    // Switching to local-agent scope clears drill-down, updates header to Reported turns, and forwards scope='local-agent'
    usageDataOverride.current = {
      overviewTotals: localMetrics,
      timelineBuckets: [{ ...localMetrics, date: '2026-06-10' }],
      exploreBuckets: [
        { ...localMetrics, groupBy: 'provider', providerId: 'local-agent:claude', providerName: 'Claude Code' }
      ],
      exploreTotals: localMetrics
    }
    await user.click(screen.getByRole('radio', { name: '本地智能体' }))
    expect(useUsageEntriesDataMock).toHaveBeenLastCalledWith(expect.objectContaining({ scope: 'local-agent' }))
    expect(screen.queryByRole('button', { name: 'ClearFilter' })).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { name: '已报告轮次' })).toBeVisible()

    // Returning to overview in local-agent scope shows Local Agents panel and uses '轮次' metric label
    await user.click(screen.getByRole('button', { name: '返回' }))
    expect(screen.getByRole('heading', { name: '概览' })).toBeVisible()
    expect(screen.getByRole('heading', { name: '本地智能体' })).toBeVisible()
    expect(screen.getByRole('combobox', { name: '指标' })).toHaveTextContent('轮次')
    expect(screen.getByRole('status', { name: /轮次/ })).toHaveTextContent('3')
    await user.click(screen.getByRole('button', { name: /已报告轮次/ }))
    expect(screen.getByRole('heading', { name: '已报告轮次' })).toBeVisible()
  })

  it('shows an error alert with retry and hides stale KPI cards and heatmap when overview query fails', async () => {
    const user = userEvent.setup()
    const refetchOverview = vi.fn()
    usageDataOverride.current = {
      overviewTotals: { ...EMPTY_STATS_METRICS },
      overviewError: new Error('Overview failed'),
      refetchOverview
    }

    render(<UsageSettings />)

    expect(screen.getByRole('alert')).toBeVisible()
    expect(screen.queryByText('每日活跃度')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '重试' }))
    expect(refetchOverview).toHaveBeenCalledTimes(1)
  })
})
