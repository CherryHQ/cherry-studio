import '@testing-library/jest-dom/vitest'
import { act, render, screen } from '@testing-library/react'
import type * as EchartsCore from 'echarts/core'
import { init, use as registerEChartsComponents } from 'echarts/core'
import { SVGRenderer } from 'echarts/renderers'
import { t } from 'i18next'
import { expect, it, vi } from 'vitest'

import type { AiUsageRecordTimelineBucket } from '@shared/data/api/schemas/aiUsageRecords'

import { EMPTY_STATS_METRICS } from '../usageAnalytics'
import { UsageDistributionChart } from '../UsageDistributionChart'

vi.mock('echarts/core', async (importOriginal) => {
  const echarts = await importOriginal<typeof EchartsCore>()
  return {
    ...echarts,
    init: vi.fn(() => echarts.init(null, undefined, { renderer: 'svg', ssr: true, width: 400, height: 320 }))
  }
})

registerEChartsComponents([SVGRenderer])

it('shows only the empty-date explanation when all legend categories are deselected on an empty date', async ({
  onTestFinished
}) => {
  const getContext = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
  onTestFinished(() => getContext.mockRestore())
  const rows: AiUsageRecordTimelineBucket[] = [
    {
      ...EMPTY_STATS_METRICS,
      date: '2026-03-02',
      providerId: 'provider-a',
      providerName: 'Provider A',
      costCurrency: null,
      totalTokens: 20
    }
  ]
  const formatter = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium' })
  render(
    <UsageDistributionChart
      range={{ from: new Date(2026, 2, 1).getTime(), to: new Date(2026, 2, 2, 23, 59, 59).getTime() }}
      timelineBuckets={rows}
      exploreTimelineRows={rows}
      exploreBuckets={[]}
      exploreOther={EMPTY_STATS_METRICS}
      exploreTotals={EMPTY_STATS_METRICS}
      exploreStatsLoading={false}
      exploreTimelineLoading={false}
      rollup="daily"
      chartMetric="tokens"
      chartType="pie"
      topCount={10}
      dateFormatter={formatter}
      monthFormatter={formatter}
      getBucketLabel={(bucket) => bucket.providerName ?? ''}
      onSelectPoint={() => {}}
    />
  )

  await screen.findByRole('img')
  const chart = vi.mocked(init).mock.results[0]?.value
  if (!chart) throw new Error('Expected ECharts to be initialized')
  act(() => {
    chart.dispatchAction({ type: 'legendUnSelect', name: 'Provider A' })
  })
  expect(screen.getByText('No categories selected')).toBeVisible()

  act(() => {
    chart.dispatchAction({ type: 'legendSelect', name: 'Provider A' })
    chart.dispatchAction({ type: 'timelineChange', currentIndex: 0 })
  })
  const emptyDateMessage = t('settings.usage.explore.noBreakdown')
  expect(screen.getByText(emptyDateMessage)).toBeVisible()
  act(() => {
    chart.dispatchAction({ type: 'legendUnSelect', name: 'Provider A' })
  })
  expect(screen.getByText(emptyDateMessage)).toBeVisible()
  expect(screen.queryByText('No categories selected')).not.toBeInTheDocument()
})
