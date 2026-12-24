import { describe, expect, it } from 'vitest'

import type { AiUsageRecordStatsResponse } from '@shared/data/api/schemas/aiUsageRecords'

import {
  getGenerationTokensPerSecond,
  buildTotalChartSeries,
  EMPTY_STATS_METRICS,
  type UsageMetricKey
} from '../usageAnalytics'

it('prefers native TPS while keeping the elapsed-time fallback', () => {
  const entry = { outputTokens: 20, timeFirstTokenMs: 100, timeCompletionMs: 1100 }
  expect(getGenerationTokensPerSecond({ ...entry, decodeTps: 42.125 })).toBe(42.125)
  expect(getGenerationTokensPerSecond(entry)).toBe(20)
})

const stats: AiUsageRecordStatsResponse = {
  buckets: [
    {
      ...EMPTY_STATS_METRICS,
      groupBy: 'model',
      providerId: 'openai',
      providerName: 'OpenAI',
      modelId: 'gpt-4o',
      totalTokens: 1800,
      requestCount: 8,
      costCurrency: 'USD',
      totalCost: 0.12
    }
  ],
  totals: { ...EMPTY_STATS_METRICS, totalTokens: 2400, requestCount: 12, costCurrency: 'USD', totalCost: 0.18 },
  other: { ...EMPTY_STATS_METRICS, totalTokens: 600, requestCount: 4, costCurrency: 'USD', totalCost: 0.06 }
}

describe('buildTotalChartSeries', () => {
  it.each<[UsageMetricKey, number[]]>([
    ['tokens', [1800, 600]],
    ['requests', [8, 4]],
    ['cost', [0.12, 0.06]]
  ])('includes the server-ranked remainder for %s without requiring daily data', (metric, expected) => {
    const series = buildTotalChartSeries(stats, metric)
    expect(series.map((item) => item.total)).toEqual(expected)
    expect(series[0].identity).toMatchObject({ modelId: 'gpt-4o' })
    expect(series[1]).toEqual({ key: 'other', values: [expected[1]], total: expected[1] })
  })

  it('does not offer empty slices when the selected metric has no usage', () => {
    expect(
      buildTotalChartSeries(
        { buckets: stats.buckets.map((item) => ({ ...item, totalCost: 0 })), other: EMPTY_STATS_METRICS },
        'cost'
      )
    ).toEqual([])
  })
})
