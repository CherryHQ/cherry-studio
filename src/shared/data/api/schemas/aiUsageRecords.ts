/**
 * Read-only DataApi collection contracts for best-effort AI usage records.
 */

import * as z from 'zod'

import type {
  LocalAgentUsageQuery,
  LocalAgentUsageResponse,
  LocalAgentUsageSummaryQuery,
  LocalAgentUsageSummaryResponse
} from '@shared/ai/localAgentUsage'

import {
  type AiUsageRecordAttribution,
  AiUsageRecordAttributionSchema,
  AiUsageRecordAuthMethodSchema,
  type AiUsageRecordEntry,
  AiUsageRecordMessageKindSchema,
  AiUsageRecordSourceTypeSchema
} from '../../types/aiUsageRecord'
import { CURRENCY, type Currency, objectValues } from '../../types/model'
import type { CursorPaginationParams, CursorPaginationResponse } from '../types'

export const AI_USAGE_RECORD_DEFAULT_LIMIT = 50
export const AI_USAGE_RECORD_MAX_LIMIT = 200
export const AI_USAGE_RECORD_AGGREGATE_DEFAULT_LIMIT = 10
export const AI_USAGE_RECORD_AGGREGATE_MAX_LIMIT = 50
export const AI_USAGE_RECORD_MAX_RANGE_DAYS = 366

const CurrencySchema = z.enum(objectValues(CURRENCY))
const TimeRangeFields = {
  from: z.number().int().nonnegative(),
  to: z.number().int().nonnegative()
}

function validateTimeRange(value: { from: number; to: number }, ctx: z.RefinementCtx): void {
  if (value.to < value.from) {
    ctx.addIssue({ code: 'custom', path: ['to'], message: 'to must be greater than or equal to from' })
    return
  }

  const maxRangeMs = AI_USAGE_RECORD_MAX_RANGE_DAYS * 24 * 60 * 60 * 1000
  if (value.to - value.from > maxRangeMs) {
    ctx.addIssue({
      code: 'custom',
      path: ['to'],
      message: `time range must not exceed ${AI_USAGE_RECORD_MAX_RANGE_DAYS} days`
    })
  }
}

export const AiUsageRecordListSortBySchema = z.enum([
  'createdAt',
  'totalTokens',
  'cost',
  'timeFirstTokenMs',
  'tokensPerSecond'
])
export type AiUsageRecordListSortBy = z.infer<typeof AiUsageRecordListSortBySchema>
export const AiUsageRecordSortOrderSchema = z.enum(['asc', 'desc'])
export type AiUsageRecordSortOrder = z.infer<typeof AiUsageRecordSortOrderSchema>
export const AiUsageRecordScopeSchema = z.enum(['provider', 'local-agent'])
export type AiUsageRecordScope = z.infer<typeof AiUsageRecordScopeSchema>

export const AiUsageRecordListQuerySchema = z
  .strictObject({
    cursor: z.string().optional(),
    limit: z.int().positive().max(AI_USAGE_RECORD_MAX_LIMIT).default(AI_USAGE_RECORD_DEFAULT_LIMIT),
    sortBy: AiUsageRecordListSortBySchema.default('createdAt'),
    sortOrder: AiUsageRecordSortOrderSchema.default('desc'),
    scope: AiUsageRecordScopeSchema.default('provider'),
    from: z.number().int().nonnegative().optional(),
    to: z.number().int().nonnegative().optional(),
    messageKind: AiUsageRecordMessageKindSchema.optional(),
    messageId: z.string().min(1).optional(),
    providerId: z.string().nullable().optional(),
    modelId: z.string().nullable().optional(),
    sourceType: AiUsageRecordSourceTypeSchema.nullable().optional(),
    sourceId: z.string().nullable().optional(),
    apiKeyId: z.string().nullable().optional(),
    apiKeyAttribution: AiUsageRecordAttributionSchema.optional(),
    authMethod: AiUsageRecordAuthMethodSchema.nullable().optional(),
    /** Required when sorting monetary values so unlike currencies never compete. */
    costCurrency: CurrencySchema.optional()
  })
  .superRefine((value, ctx) => {
    if (value.sortBy === 'cost' && value.costCurrency === undefined) {
      ctx.addIssue({ code: 'custom', path: ['costCurrency'], message: 'costCurrency is required for cost sorting' })
    }
    if ((value.messageKind === undefined) !== (value.messageId === undefined)) {
      ctx.addIssue({
        code: 'custom',
        path: value.messageKind === undefined ? ['messageKind'] : ['messageId'],
        message: 'messageKind and messageId must be provided together'
      })
    }
  })
export type AiUsageRecordListQuery = z.infer<typeof AiUsageRecordListQuerySchema>
export type AiUsageRecordListQueryParams = z.input<typeof AiUsageRecordListQuerySchema> & CursorPaginationParams
export type AiUsageRecordGroupFilter = Pick<
  AiUsageRecordListQuery,
  'providerId' | 'modelId' | 'sourceType' | 'sourceId' | 'apiKeyId' | 'apiKeyAttribution' | 'authMethod'
>

export const AiUsageRecordGroupBySchema = z.enum(['provider', 'apiKey', 'model', 'source'])
export type AiUsageRecordGroupBy = z.infer<typeof AiUsageRecordGroupBySchema>
export const AiUsageRecordMetricSchema = z.enum(['tokens', 'requests', 'cost'])
export type AiUsageRecordMetric = z.infer<typeof AiUsageRecordMetricSchema>

const AggregateQueryFields = {
  metric: AiUsageRecordMetricSchema.default('tokens'),
  scope: AiUsageRecordScopeSchema.default('provider'),
  currency: CurrencySchema.optional(),
  limit: z.int().positive().max(AI_USAGE_RECORD_AGGREGATE_MAX_LIMIT).default(AI_USAGE_RECORD_AGGREGATE_DEFAULT_LIMIT),
  ...TimeRangeFields
}

function validateAggregateQuery(
  value: { metric: AiUsageRecordMetric; currency?: Currency; from: number; to: number },
  ctx: z.RefinementCtx
): void {
  validateTimeRange(value, ctx)
  if (value.metric === 'cost' && value.currency === undefined) {
    ctx.addIssue({ code: 'custom', path: ['currency'], message: 'currency is required for cost aggregation' })
  }
}

export const AiUsageRecordStatsQuerySchema = z
  .strictObject({
    groupBy: AiUsageRecordGroupBySchema,
    ...AggregateQueryFields
  })
  .superRefine(validateAggregateQuery)
export type AiUsageRecordStatsQuery = z.infer<typeof AiUsageRecordStatsQuerySchema>
export type AiUsageRecordStatsQueryParams = z.input<typeof AiUsageRecordStatsQuerySchema>

export const AiUsageRecordTimelineQuerySchema = z
  .strictObject({
    groupBy: AiUsageRecordGroupBySchema.optional(),
    ...AggregateQueryFields
  })
  .superRefine(validateAggregateQuery)
export type AiUsageRecordTimelineQuery = z.infer<typeof AiUsageRecordTimelineQuerySchema>
export type AiUsageRecordTimelineQueryParams = z.input<typeof AiUsageRecordTimelineQuerySchema>

export const AI_USAGE_CACHE_RATES_DEFAULT_LIMIT_PER_GROUP = 10
export const AI_USAGE_CACHE_RATES_MAX_LIMIT_PER_GROUP = 50
export const AI_USAGE_CACHE_RATES_DEFAULT_GROUP_LIMIT = 8
export const AI_USAGE_CACHE_RATES_MAX_GROUP_LIMIT = 20

export const AiUsageRecordCacheRatesQuerySchema = z.strictObject({
  limitPerGroup: z
    .int()
    .positive()
    .max(AI_USAGE_CACHE_RATES_MAX_LIMIT_PER_GROUP)
    .default(AI_USAGE_CACHE_RATES_DEFAULT_LIMIT_PER_GROUP),
  groupLimit: z
    .int()
    .positive()
    .max(AI_USAGE_CACHE_RATES_MAX_GROUP_LIMIT)
    .default(AI_USAGE_CACHE_RATES_DEFAULT_GROUP_LIMIT)
})
export type AiUsageRecordCacheRatesQuery = z.infer<typeof AiUsageRecordCacheRatesQuerySchema>
export interface AiUsageRecordCacheRateRequest {
  id: string
  createdAt: string
  inputTokens: number | null
  noCacheTokens: number | null
  cacheReadTokens: number | null
  cacheWriteTokens: number | null
  hitRate: number | null
}
export interface AiUsageRecordCacheRateGroup {
  providerId: string
  providerName: string | null
  modelId: string
  modelName: string | null
  requestCount: number
  availableRequestCount: number
  zeroHitRequestCount: number
  averageHitRate: number | null
  averageHitRateExcludingZeroHit: number | null
  requests: AiUsageRecordCacheRateRequest[]
}
export interface AiUsageRecordCacheRatesResponse {
  groups: AiUsageRecordCacheRateGroup[]
}

export interface AiUsageRecordListResponse extends CursorPaginationResponse<AiUsageRecordEntry> {
  total: number
}

export interface AiUsageRecordGroupIdentity {
  providerId?: string | null
  providerName?: string | null
  sourceType?: AiUsageRecordEntry['sourceType']
  sourceId?: string | null
  sourceName?: string | null
  sourceIcon?: string | null
  apiKeyId?: string | null
  apiKeyLabel?: string | null
  apiKeyMasked?: string | null
  apiKeyAttribution?: AiUsageRecordAttribution
  authMethod?: AiUsageRecordEntry['authMethod']
  modelId?: string | null
}

export type AiUsageRecordStatsGroupIdentity =
  | {
      groupBy: 'provider'
      providerId: string | null
      providerName: string | null
    }
  | {
      groupBy: 'apiKey'
      providerId: string | null
      providerName: string | null
      apiKeyId: string | null
      apiKeyLabel: string | null
      apiKeyMasked: string | null
      apiKeyAttribution: AiUsageRecordAttribution
      authMethod: AiUsageRecordEntry['authMethod']
    }
  | {
      groupBy: 'model'
      providerId: string | null
      providerName: string | null
      modelId: string | null
    }
  | {
      groupBy: 'source'
      sourceType: AiUsageRecordEntry['sourceType']
      sourceId: string | null
      sourceName: string | null
      sourceIcon: string | null
    }

export interface AiUsageRecordStatsMetrics {
  costCurrency: Currency | null
  totalCost: number
  totalInputTokens: number
  totalOutputTokens: number
  totalTokens: number
  totalNoCacheTokens: number
  totalCacheReadTokens: number
  totalCacheWriteTokens: number
  recordCount: number
  requestCount: number
  turnCount: number
  estimatedRequestCount: number
  unpricedRequestCount: number
}

export type AiUsageRecordStatsBucket = AiUsageRecordStatsGroupIdentity & AiUsageRecordStatsMetrics

export interface AiUsageRecordStatsResponse {
  /** Server-ranked top-N groups. */
  buckets: AiUsageRecordStatsBucket[]
  /** Full-range totals, independent of the top-N limit. */
  totals: AiUsageRecordStatsMetrics
  /** Full totals minus the returned top-N groups. */
  other: AiUsageRecordStatsMetrics
}

export interface AiUsageRecordTimelineBucket extends AiUsageRecordGroupIdentity {
  date: string
  costCurrency: Currency | null
  totalTokens: number
  totalNoCacheTokens: number
  totalCacheReadTokens: number
  totalCacheWriteTokens: number
  totalCost: number
  recordCount: number
  requestCount: number
  turnCount: number
  estimatedRequestCount: number
  unpricedRequestCount: number
  /** Aggregate of every group outside the server-ranked top-N. */
  isOther?: true
}

export interface AiUsageRecordCostTotal {
  currency: Currency
  total: number
}

export interface AiUsageRecordDailyCost extends AiUsageRecordCostTotal {
  date: string
}

export interface AiUsageRecordTimelineResponse {
  buckets: AiUsageRecordTimelineBucket[]
  costTotals: AiUsageRecordCostTotal[]
  /** Bounded by the validated day range and the closed currency enum. */
  dailyCosts: AiUsageRecordDailyCost[]
}

export type AiUsageRecordSchemas = {
  '/ai-usage-records/cache-rates': {
    GET: {
      query?: z.input<typeof AiUsageRecordCacheRatesQuerySchema>
      response: AiUsageRecordCacheRatesResponse
    }
  }
  '/ai-usage-records/local': {
    GET: {
      query: Partial<LocalAgentUsageQuery> & Pick<LocalAgentUsageQuery, 'from' | 'to'>
      response: LocalAgentUsageResponse
    }
  }
  '/ai-usage-records/local/summary': {
    GET: {
      query: LocalAgentUsageSummaryQuery
      response: LocalAgentUsageSummaryResponse
    }
  }
  '/ai-usage-records': {
    GET: {
      query?: AiUsageRecordListQueryParams
      response: AiUsageRecordListResponse
    }
  }
  '/ai-usage-records/stats': {
    GET: {
      query: AiUsageRecordStatsQueryParams
      response: AiUsageRecordStatsResponse
    }
  }
  '/ai-usage-records/timeline': {
    GET: {
      query: AiUsageRecordTimelineQueryParams
      response: AiUsageRecordTimelineResponse
    }
  }
}
