import { MockCacheUtils } from '@test-mocks/renderer/CacheService'
import { mockDataApiService, MockDataApiUtils } from '@test-mocks/renderer/DataApiService'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Activity } from 'react'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'
import ConfirmActionPopup from '@renderer/components/popups/ConfirmActionPopup'
import i18n from '@renderer/i18n/resolver'
import { popup } from '@renderer/services/popup'
import { toast } from '@renderer/services/toast'
import type { AiUsageRecordEntry } from '@shared/data/types/aiUsageRecord'

import { EMPTY_STATS_METRICS } from '../usageAnalytics'
import UsageSettings from '../UsageSettings'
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

vi.mock('../useUsageData', () => {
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
    estimatedRequestCount: 0,
    unpricedRequestCount: 0
  }

  return {
    useUsageData: vi.fn(() => ({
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

  it('offers recalculation without a statistics reset', () => {
    render(<UsageSettings />)
    expect(screen.getByRole('button', { name: '重新计算费用' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: /清空统计|重置统计|删除统计/ })).toBeNull()
  })

  describe('recalculate costs', () => {
    const path = '/ai-usage-records/cost-recalculation'
    const button = () => screen.getByRole('button', { name: '重新计算费用' })
    const show = vi.mocked(ConfirmActionPopup.show)
    beforeEach(() => {
      MockDataApiUtils.resetMocks()
      show.mockReset()
    })

    it('previews once while busy, blocks reentry until cancellation and never posts on cancel', async () => {
      const preview = Promise.withResolvers<{ affectedCount: number }>()
      const confirm = Promise.withResolvers<boolean>()
      mockDataApiService.get.mockReturnValueOnce(preview.promise)
      show.mockReturnValueOnce(confirm.promise)
      render(<UsageSettings />)
      expect(mockDataApiService.get).not.toHaveBeenCalledWith(path)
      fireEvent.click(button())
      expect(button()).toBeDisabled()
      fireEvent.click(button())
      expect(mockDataApiService.get).toHaveBeenCalledExactlyOnceWith(path)
      preview.resolve({ affectedCount: 2 })
      await waitFor(() => expect(show).toHaveBeenCalledOnce())
      expect(button()).toBeEnabled()
      expect(show.mock.calls[0][0].content).toContain('2 条历史用量记录')
      expect(show.mock.calls[0][0].content).toContain('全部历史用量记录')
      fireEvent.click(button())
      expect(mockDataApiService.get).toHaveBeenCalledOnce()
      confirm.resolve(false)
      await confirm.promise
      expect(mockDataApiService.post).not.toHaveBeenCalled()
    })

    it.each([1, 0])('reports the actual committed count of %i after a larger preview', async (affectedCount) => {
      mockDataApiService.get.mockResolvedValueOnce({ affectedCount: 3 })
      const post = Promise.withResolvers<{ affectedCount: number }>()
      mockDataApiService.post.mockReturnValueOnce(post.promise)
      render(<UsageSettings />)
      await userEvent.click(button())
      expect(mockDataApiService.post).not.toHaveBeenCalled()
      const action = show.mock.calls[0][0].action()
      expect(mockDataApiService.post).toHaveBeenCalledExactlyOnceWith(path, { waitForResult: true })
      expect(toast.success).not.toHaveBeenCalled()
      expect(toast.info).not.toHaveBeenCalled()
      post.resolve({ affectedCount })
      await action
      if (affectedCount) {
        expect(toast.success).toHaveBeenCalledExactlyOnceWith('已重新计算 1 条用量记录的费用。')
        expect(toast.info).not.toHaveBeenCalled()
      } else {
        expect(toast.info).toHaveBeenCalledExactlyOnceWith(i18n.t('settings.usage.recalculate.noChanges'))
        expect(toast.success).not.toHaveBeenCalled()
      }
    })

    it('recovers from preview failure and offers only information when nothing changes', async () => {
      mockDataApiService.get.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ affectedCount: 0 })
      render(<UsageSettings />)
      await userEvent.click(button())
      expect(toast.error).toHaveBeenCalledWith({ title: '检查用量记录失败', description: 'offline' })
      expect(button()).toBeEnabled()
      await userEvent.click(button())
      expect(popup.info).toHaveBeenCalledWith(
        expect.objectContaining({ content: i18n.t('settings.usage.recalculate.noChanges') })
      )
      expect(show).not.toHaveBeenCalled()
      expect(mockDataApiService.post).not.toHaveBeenCalled()
    })

    it('propagates a failed write to the confirmation popup for retry', async () => {
      mockDataApiService.get.mockResolvedValueOnce({ affectedCount: 1 })
      mockDataApiService.post.mockRejectedValueOnce(new Error('write failed'))
      render(<UsageSettings />)
      await userEvent.click(button())
      await expect(show.mock.calls[0][0].action()).rejects.toThrow('write failed')
      expect(toast.success).not.toHaveBeenCalled()
    })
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

  it('filters entries by the clicked line chart point and clears on repeat click or clear action', async () => {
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
      overviewTotals: { ...EMPTY_STATS_METRICS, totalTokens: 100, requestCount: 1 },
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
          estimatedRequestCount: 0,
          unpricedRequestCount: 1
        }
      ]
    }

    render(<UsageSettings />)

    await user.click(await screen.findByRole('button', { name: 'MockChartPoint' }))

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

    await user.click(screen.getByRole('button', { name: 'MockChartPoint' }))
    expect(screen.queryByRole('button', { name: 'ClearFilter' })).not.toBeInTheDocument()
    expect(useUsageEntriesDataMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        groupFilter: undefined
      })
    )

    await user.click(screen.getByRole('button', { name: 'MockChartPoint' }))
    expect(screen.getByRole('button', { name: 'ClearFilter' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'ClearFilter' }))
    expect(screen.queryByRole('button', { name: 'ClearFilter' })).not.toBeInTheDocument()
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
      expect(launchpad.getByText(/^最近 30 天 \/ /)).toBeVisible()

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
})
