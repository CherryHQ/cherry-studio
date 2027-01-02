import { isDeepStrictEqual } from 'node:util'

import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  isNotNull,
  isNull,
  lt,
  lte,
  or,
  type SQL,
  sql,
  type SQLWrapper
} from 'drizzle-orm'
import type { AnySQLiteColumn } from 'drizzle-orm/sqlite-core'

import { application } from '@application'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { type AiUsageRecordRow, aiUsageRecordTable, type InsertAiUsageRecordRow } from '@data/db/schemas/aiUsageRecord'
import { messageTable } from '@data/db/schemas/message'
import type { DbOrTx } from '@data/db/types'
import { loggerService } from '@logger'
import { Emitter } from '@main/core/lifecycle'
import { AgentSessionCostSnapshotSchema } from '@shared/ai/agentSessionCost'
import { type AgentSessionStats, EMPTY_AGENT_SESSION_STATS } from '@shared/ai/agentSessionStats'
import {
  LocalAgentTurnUsageSchema,
  normalizeLocalAgentTurnUsage,
  type LocalAgentUsageAgentSummary,
  type LocalAgentUsageQuery,
  type LocalAgentUsageResponse,
  type LocalAgentUsageSummaryQuery,
  type LocalAgentUsageSummaryResponse
} from '@shared/ai/localAgentUsage'
import type {
  AiUsageRecordGroupBy,
  AiUsageRecordGroupIdentity,
  AiUsageRecordListQuery,
  AiUsageRecordListResponse,
  AiUsageRecordMetric,
  AiUsageRecordScope,
  AiUsageRecordStatsBucket,
  AiUsageRecordStatsGroupIdentity,
  AiUsageRecordStatsMetrics,
  AiUsageRecordStatsQuery,
  AiUsageRecordStatsResponse,
  AiUsageRecordTimelineBucket,
  AiUsageRecordTimelineQuery,
  AiUsageRecordTimelineResponse
} from '@shared/data/api/schemas/aiUsageRecords'
import type { DataApiDataChangeEffect } from '@shared/data/api/types'
import { getLocalAgentPreset } from '@shared/data/presets/localAgents'
import {
  type AiUsageCostBreakdown,
  type AiUsagePricingSnapshot,
  type AiUsageRecordAttribution,
  type AiUsageRecordAuthMethod,
  type AiUsageRecordCostSource,
  type AiUsageRecordEntry,
  type AiUsageRecordEntryKind,
  type AiUsageRecordMessageKind,
  type AiUsageRecordModality,
  type AiUsageRecordSourceType,
  getAiUsageRecordTotalTokens
} from '@shared/data/types/aiUsageRecord'
import type {
  MessageRuntimeSpan,
  MessageRuntimeStatsInput,
  MessageRuntimeTiming,
  MessageStats
} from '@shared/data/types/message'
import type { Currency } from '@shared/data/types/model'
import { settleCherryInPricingSnapshot } from '@shared/utils/providerBilling'
import { computeLanguageCost } from '@shared/utils/usagePricing'

import { asNumericKey, decodeListCursor, encodeCursor, keysetOrdering } from './utils/keysetCursor'
import { timestampToISO } from './utils/rowMappers'

/**
 * Non-secret receipt captured by the component that selected the serving
 * credential. The raw credential never crosses into usage persistence.
 */
export type AiUsageCredentialReceipt =
  | {
      attribution: 'explicit' | 'matched'
      id: string
      label?: string
      masked: string
    }
  | { attribution: 'auth'; method: AiUsageRecordAuthMethod }
  | { attribution: 'unknown' }

export interface SourceSnapshot {
  type: AiUsageRecordSourceType
  id: string
  name: string | null
  icon: string | null
}

export interface MessageRef {
  kind: AiUsageRecordMessageKind
  id: string
}

type MessageReadModelTarget = MessageRef & { containerId: string }

export interface AiUsageCaptureContext {
  providerId: string
  providerName: string | null
  modelId: string
  modelName: string | null
  pricingSnapshot: AiUsagePricingSnapshot | null
  trustProviderReportedCost: boolean
  reportedCostCurrency: Currency | null
  credentialReceipt: AiUsageCredentialReceipt
  source: SourceSnapshot | null
  messageRef: MessageRef | null
}

export interface RecordAiInvocationInput {
  requestId: string
  context: AiUsageCaptureContext
  modality: AiUsageRecordModality
  usage?: {
    inputTokens?: number
    outputTokens?: number
    totalTokens?: number
    reasoningTokens?: number
    noCacheTokens?: number
    cacheReadTokens?: number
    cacheWriteTokens?: number
    /** Duration-weighted writes for cost calculation only. */
    cacheWriteBillableTokens?: number
  }
  imageCount?: number
  localEstimate?: { amount: number; breakdown: AiUsageCostBreakdown } | null
  providerCost?: {
    amount: number
    currency: Currency
    breakdown?: AiUsageCostBreakdown
  }
  metrics?: {
    timeFirstTokenMs?: number
    timeCompletionMs?: number
    timeThinkingMs?: number
  }
  completedAt: number
}

export interface LegacyAggregateInput {
  requestId: string
  requestCount: number
  messageRef: MessageRef
  providerId?: string | null
  providerName?: string | null
  modelId?: string | null
  modelName?: string | null
  source?: SourceSnapshot | null
  usage: RecordAiInvocationInput['usage']
  cost?: {
    amount: number
    currency: Currency
    source: AiUsageRecordCostSource
    breakdown?: AiUsageCostBreakdown
    pricingSnapshot?: AiUsagePricingSnapshot
  }
  modality?: AiUsageRecordModality
  createdAt: number
}

export type MessageUsageProjection = Pick<
  MessageStats,
  | 'inputTokens'
  | 'outputTokens'
  | 'totalTokens'
  | 'inputTokenDetails'
  | 'outputTokenDetails'
  | 'requestCount'
  | 'estimatedRequestCount'
  | 'unpricedRequestCount'
  | 'costs'
  | 'providerPerformance'
>

const cursorLogger = loggerService.withContext('DataApi:AiUsageRecordCursor')

type AiUsageRecordListServiceQuery = Omit<AiUsageRecordListQuery, 'sortBy' | 'sortOrder' | 'scope'> &
  Partial<Pick<AiUsageRecordListQuery, 'sortBy' | 'sortOrder' | 'scope'>>
type AiUsageRecordStatsServiceQuery = Omit<AiUsageRecordStatsQuery, 'scope'> & { scope?: AiUsageRecordScope }
type AiUsageRecordTimelineServiceQuery = Omit<AiUsageRecordTimelineQuery, 'scope'> & { scope?: AiUsageRecordScope }

type AiUsageRecordListSortBy = NonNullable<AiUsageRecordListServiceQuery['sortBy']>
type AiUsageRecordListSortOrder = NonNullable<AiUsageRecordListServiceQuery['sortOrder']>

interface AiUsageRecordMetricCursor {
  value: number | null
  createdAt: number
  id: string
}

function getTokensPerSecond(row: AiUsageRecordReadModelRow): number | null {
  if (
    row.outputTokens === null ||
    row.outputTokens <= 0 ||
    row.timeCompletionMs === null ||
    row.timeCompletionMs <= 0
  ) {
    return null
  }

  const generationMs =
    row.timeFirstTokenMs !== null && row.timeFirstTokenMs < row.timeCompletionMs
      ? row.timeCompletionMs - row.timeFirstTokenMs
      : row.timeCompletionMs
  return row.outputTokens / (generationMs / 1000)
}

function getListSortValue(
  row: AiUsageRecordReadModelRow,
  sortBy: AiUsageRecordListSortBy,
  costCurrency?: Currency
): number | null {
  switch (sortBy) {
    case 'createdAt':
      return row.createdAt
    case 'totalTokens':
      return getAiUsageRecordTotalTokens(row)
    case 'cost':
      return costCurrency && row.costCurrency !== costCurrency ? null : row.cost
    case 'timeFirstTokenMs':
      return row.timeFirstTokenMs
    case 'tokensPerSecond':
      return getTokensPerSecond(row)
  }
}

function encodeMetricCursor(cursor: AiUsageRecordMetricCursor): string {
  return encodeURIComponent(JSON.stringify([cursor.value, cursor.createdAt, cursor.id]))
}

function decodeMetricCursor(raw: string | undefined): AiUsageRecordMetricCursor | null {
  if (!raw) return null

  try {
    const parsed: unknown = JSON.parse(decodeURIComponent(raw))
    if (!Array.isArray(parsed) || parsed.length !== 3) throw new Error('invalid tuple')

    const [value, createdAt, id] = parsed
    if (
      (value !== null && (typeof value !== 'number' || !Number.isFinite(value))) ||
      typeof createdAt !== 'number' ||
      !Number.isFinite(createdAt) ||
      typeof id !== 'string' ||
      id.length === 0
    ) {
      throw new Error('invalid boundary')
    }

    return { value, createdAt, id }
  } catch {
    cursorLogger.warn('decodeCursor: cursor unparseable, falling back to first page', {
      cursor: raw,
      context: 'ai-usage-record'
    })
    return null
  }
}

function metricCursorWhere(
  sortExpression: SQLWrapper,
  sortOrder: AiUsageRecordListSortOrder,
  cursor: AiUsageRecordMetricCursor,
  createdAtCol: SQLWrapper = aiUsageRecordTable.createdAt,
  idCol: SQLWrapper = aiUsageRecordTable.id
): SQL {
  const afterTie = or(
    lt(createdAtCol, cursor.createdAt),
    and(eq(createdAtCol, cursor.createdAt), gt(idCol, cursor.id))
  )!

  if (cursor.value === null) {
    return and(isNull(sortExpression), afterTie)!
  }

  const afterMetric = sortOrder === 'asc' ? gt(sortExpression, cursor.value) : lt(sortExpression, cursor.value)
  return or(
    isNull(sortExpression),
    and(isNotNull(sortExpression), or(afterMetric, and(eq(sortExpression, cursor.value), afterTie)))
  )!
}

type GroupDimension = AiUsageRecordGroupBy | undefined

const LOCAL_AGENT_PROVIDER_PREFIX = 'local-agent:'

function resolveLocalAgentProviderName(providerId: string | null, providerName: string | null): string | null {
  if (!providerId?.startsWith(LOCAL_AGENT_PROVIDER_PREFIX)) return providerName
  const presetId = providerId.slice(LOCAL_AGENT_PROVIDER_PREFIX.length)
  return getLocalAgentPreset(presetId)?.name ?? providerName
}

type AiUsageRecordReadModelRow = Omit<AiUsageRecordRow, 'recordKind'> & {
  recordKind: AiUsageRecordEntryKind
}

function rowToRecord(row: AiUsageRecordReadModelRow): AiUsageRecordEntry {
  return {
    id: row.id,
    requestId: row.requestId,
    recordKind: row.recordKind,
    requestCount: row.requestCount,
    messageKind: row.messageKind,
    messageId: row.messageId,
    providerId: row.providerId,
    providerName: resolveLocalAgentProviderName(row.providerId, row.providerName),
    sourceType: row.sourceType,
    sourceId: row.sourceId,
    sourceName: row.sourceName,
    sourceIcon: row.sourceIcon,
    modelId: row.modelId,
    modelName: row.modelName,
    modality: row.modality,
    apiKeyId: row.apiKeyId,
    apiKeyLabel: row.apiKeyLabel,
    apiKeyMasked: row.apiKeyMasked,
    apiKeyAttribution: row.apiKeyAttribution,
    authMethod: row.authMethod,
    inputTokens: row.inputTokens,
    outputTokens: row.outputTokens,
    totalTokens: row.totalTokens,
    reasoningTokens: row.reasoningTokens,
    noCacheTokens: row.noCacheTokens,
    cacheReadTokens: row.cacheReadTokens,
    cacheWriteTokens: row.cacheWriteTokens,
    imageCount: row.imageCount,
    cost: row.cost,
    costCurrency: row.costCurrency,
    costSource: row.costSource,
    costBreakdown: row.costBreakdown,
    pricingSnapshot: row.pricingSnapshot,
    timeFirstTokenMs: row.timeFirstTokenMs,
    timeCompletionMs: row.timeCompletionMs,
    timeThinkingMs: row.timeThinkingMs,
    createdAt: timestampToISO(row.createdAt)
  }
}

function groupIdentityColumns(groupBy: GroupDimension) {
  switch (groupBy) {
    case 'provider':
      return [aiUsageRecordTable.providerId]
    case 'apiKey':
      return [
        aiUsageRecordTable.providerId,
        aiUsageRecordTable.apiKeyId,
        aiUsageRecordTable.apiKeyAttribution,
        aiUsageRecordTable.authMethod
      ]
    case 'model':
      return [aiUsageRecordTable.providerId, aiUsageRecordTable.modelId]
    case 'source':
      return [aiUsageRecordTable.sourceType, aiUsageRecordTable.sourceId]
    default:
      return []
  }
}

function groupIdentitySelect(groupBy: GroupDimension) {
  const bySource = groupBy === 'source'
  const byProvider = groupBy !== undefined && !bySource
  const byApiKey = groupBy === 'apiKey'

  return {
    providerId: byProvider ? aiUsageRecordTable.providerId : sql<string | null>`NULL`,
    providerName: byProvider ? sql<string | null>`max(${aiUsageRecordTable.providerName})` : sql<string | null>`NULL`,
    sourceType: bySource ? aiUsageRecordTable.sourceType : sql<AiUsageRecordSourceType | null>`NULL`,
    sourceId: bySource ? aiUsageRecordTable.sourceId : sql<string | null>`NULL`,
    sourceName: bySource ? sql<string | null>`max(${aiUsageRecordTable.sourceName})` : sql<string | null>`NULL`,
    sourceIcon: bySource ? sql<string | null>`max(${aiUsageRecordTable.sourceIcon})` : sql<string | null>`NULL`,
    apiKeyId: byApiKey ? aiUsageRecordTable.apiKeyId : sql<string | null>`NULL`,
    modelId: groupBy === 'model' ? aiUsageRecordTable.modelId : sql<string | null>`NULL`,
    apiKeyLabel: byApiKey ? sql<string | null>`max(${aiUsageRecordTable.apiKeyLabel})` : sql<string | null>`NULL`,
    apiKeyMasked: byApiKey ? sql<string | null>`max(${aiUsageRecordTable.apiKeyMasked})` : sql<string | null>`NULL`,
    apiKeyAttribution: byApiKey ? aiUsageRecordTable.apiKeyAttribution : sql<string | null>`NULL`,
    authMethod: byApiKey ? aiUsageRecordTable.authMethod : sql<string | null>`NULL`
  }
}

type GroupIdentityRow = {
  [K in keyof ReturnType<typeof groupIdentitySelect>]: string | null
}

function toGroupIdentity(row: GroupIdentityRow, groupBy: GroupDimension): AiUsageRecordGroupIdentity {
  if (groupBy === undefined) {
    return {}
  }

  return {
    ...(groupBy === 'source'
      ? {
          sourceType: row.sourceType as AiUsageRecordSourceType | null,
          sourceId: row.sourceId,
          sourceName: row.sourceName,
          sourceIcon: row.sourceIcon
        }
      : {
          providerId: row.providerId,
          providerName: resolveLocalAgentProviderName(row.providerId, row.providerName)
        }),
    ...(groupBy === 'apiKey'
      ? {
          apiKeyId: row.apiKeyId,
          apiKeyLabel: row.apiKeyLabel,
          apiKeyMasked: row.apiKeyMasked,
          apiKeyAttribution: row.apiKeyAttribution as AiUsageRecordAttribution,
          authMethod: row.authMethod as AiUsageRecordEntry['authMethod']
        }
      : {}),
    ...(groupBy === 'model' ? { modelId: row.modelId } : {})
  }
}

function toStatsGroupIdentity(row: GroupIdentityRow, groupBy: AiUsageRecordGroupBy): AiUsageRecordStatsGroupIdentity {
  const providerName = resolveLocalAgentProviderName(row.providerId, row.providerName)
  switch (groupBy) {
    case 'provider':
      return {
        groupBy,
        providerId: row.providerId,
        providerName
      }
    case 'apiKey':
      return {
        groupBy,
        providerId: row.providerId,
        providerName,
        apiKeyId: row.apiKeyId,
        apiKeyLabel: row.apiKeyLabel,
        apiKeyMasked: row.apiKeyMasked,
        apiKeyAttribution: row.apiKeyAttribution as AiUsageRecordAttribution,
        authMethod: row.authMethod as AiUsageRecordEntry['authMethod']
      }
    case 'model':
      return {
        groupBy,
        providerId: row.providerId,
        providerName,
        modelId: row.modelId
      }
    case 'source':
      return {
        groupBy,
        sourceType: row.sourceType as AiUsageRecordSourceType | null,
        sourceId: row.sourceId,
        sourceName: row.sourceName,
        sourceIcon: row.sourceIcon
      }
  }
}

function rangeConditions(query: { from: number; to: number }): SQL[] {
  return [
    sql`(${aiUsageRecordTable.providerId} IS NULL OR ${aiUsageRecordTable.providerId} NOT LIKE 'local-agent:%')`,
    gte(aiUsageRecordTable.createdAt, query.from),
    lte(aiUsageRecordTable.createdAt, query.to)
  ]
}

function scopedCostSum(currency: Currency | undefined): SQL<number> {
  return currency
    ? sql<number>`coalesce(sum(CASE WHEN ${aiUsageRecordTable.costCurrency} = ${currency} THEN ${aiUsageRecordTable.cost} ELSE 0 END), 0)`
    : sql<number>`0`
}

function totalTokensValue(): SQL<number | null> {
  return sql<number | null>`CASE
    WHEN ${aiUsageRecordTable.totalTokens} IS NOT NULL THEN ${aiUsageRecordTable.totalTokens}
    WHEN ${aiUsageRecordTable.inputTokens} IS NOT NULL OR ${aiUsageRecordTable.outputTokens} IS NOT NULL
      THEN coalesce(${aiUsageRecordTable.inputTokens}, 0) + coalesce(${aiUsageRecordTable.outputTokens}, 0)
    ELSE NULL
  END`
}

function totalTokensSum(): SQL<number> {
  return sql<number>`coalesce(sum(${totalTokensValue()}), 0)`
}

function metricsSelect(currency: Currency | undefined) {
  return {
    totalCost: scopedCostSum(currency),
    totalInputTokens: sql<number>`coalesce(sum(${aiUsageRecordTable.inputTokens}), 0)`,
    totalOutputTokens: sql<number>`coalesce(sum(${aiUsageRecordTable.outputTokens}), 0)`,
    totalTokens: totalTokensSum(),
    totalNoCacheTokens: sql<number>`coalesce(sum(${aiUsageRecordTable.noCacheTokens}), 0)`,
    totalCacheReadTokens: sql<number>`coalesce(sum(${aiUsageRecordTable.cacheReadTokens}), 0)`,
    totalCacheWriteTokens: sql<number>`coalesce(sum(${aiUsageRecordTable.cacheWriteTokens}), 0)`,
    recordCount: sql<number>`count(*)`,
    requestCount: sql<number>`coalesce(sum(${aiUsageRecordTable.requestCount}), 0)`,
    turnCount: sql<number>`0`,
    estimatedRequestCount: sql<number>`coalesce(sum(
      CASE WHEN ${aiUsageRecordTable.recordKind} = 'legacy-aggregate'
        THEN ${aiUsageRecordTable.requestCount} ELSE 0 END
    ), 0)`,
    unpricedRequestCount: sql<number>`coalesce(sum(
      CASE WHEN ${aiUsageRecordTable.cost} IS NULL
        THEN ${aiUsageRecordTable.requestCount} ELSE 0 END
    ), 0)`
  }
}

type MetricsRow = {
  [K in keyof ReturnType<typeof metricsSelect>]: number
}

function toMetrics(row: MetricsRow, currency: Currency | undefined): AiUsageRecordStatsMetrics {
  return {
    costCurrency: currency ?? null,
    totalCost: row.totalCost,
    totalInputTokens: row.totalInputTokens,
    totalOutputTokens: row.totalOutputTokens,
    totalTokens: row.totalTokens,
    totalNoCacheTokens: row.totalNoCacheTokens,
    totalCacheReadTokens: row.totalCacheReadTokens,
    totalCacheWriteTokens: row.totalCacheWriteTokens,
    recordCount: row.recordCount,
    requestCount: row.requestCount,
    turnCount: row.turnCount,
    estimatedRequestCount: row.estimatedRequestCount,
    unpricedRequestCount: row.unpricedRequestCount
  }
}

function subtractMetrics(
  total: AiUsageRecordStatsMetrics,
  buckets: readonly AiUsageRecordStatsMetrics[]
): AiUsageRecordStatsMetrics {
  const sum = (read: (bucket: AiUsageRecordStatsMetrics) => number) =>
    buckets.reduce((value, bucket) => value + read(bucket), 0)
  return {
    costCurrency: total.costCurrency,
    totalCost: Math.max(0, total.totalCost - sum((bucket) => bucket.totalCost)),
    totalInputTokens: Math.max(0, total.totalInputTokens - sum((bucket) => bucket.totalInputTokens)),
    totalOutputTokens: Math.max(0, total.totalOutputTokens - sum((bucket) => bucket.totalOutputTokens)),
    totalTokens: Math.max(0, total.totalTokens - sum((bucket) => bucket.totalTokens)),
    totalNoCacheTokens: Math.max(0, total.totalNoCacheTokens - sum((bucket) => bucket.totalNoCacheTokens)),
    totalCacheReadTokens: Math.max(0, total.totalCacheReadTokens - sum((bucket) => bucket.totalCacheReadTokens)),
    totalCacheWriteTokens: Math.max(0, total.totalCacheWriteTokens - sum((bucket) => bucket.totalCacheWriteTokens)),
    recordCount: Math.max(0, total.recordCount - sum((bucket) => bucket.recordCount)),
    requestCount: Math.max(0, total.requestCount - sum((bucket) => bucket.requestCount)),
    turnCount: Math.max(0, total.turnCount - sum((bucket) => bucket.turnCount)),
    estimatedRequestCount: Math.max(0, total.estimatedRequestCount - sum((bucket) => bucket.estimatedRequestCount)),
    unpricedRequestCount: Math.max(0, total.unpricedRequestCount - sum((bucket) => bucket.unpricedRequestCount))
  }
}

function aggregateOrder(metric: AiUsageRecordMetric, currency: Currency | undefined): SQL<number> {
  switch (metric) {
    case 'requests':
      return sql<number>`coalesce(sum(${aiUsageRecordTable.requestCount}), 0)`
    case 'cost':
      return scopedCostSum(currency)
    case 'tokens':
      return totalTokensSum()
  }
}

/** Matches historical turns that already have a provider invocation linked to the same agent-session message. */
function hasProviderUsageForMessageSql(messageIdSql: SQL): SQL {
  return sql`EXISTS (
    SELECT 1 FROM ai_usage_record r
    WHERE r.message_kind = 'agent-session'
      AND r.message_id = ${messageIdSql}
      AND (r.provider_id IS NULL OR NOT (r.provider_id >= 'local-agent:' AND r.provider_id < 'local-agent;'))
  )`
}

// Reconciles historical ACP rows persisted before exclusive-input normalization (e.g. Antigravity).
function localTurnUsageExclusiveInputConditionSql(dataSql: SQL): SQL {
  const input = sql`COALESCE(CAST(json_extract(${dataSql}, '$.localTurnUsage.usage.inputTokens') AS INTEGER), 0)`
  const output = sql`COALESCE(CAST(json_extract(${dataSql}, '$.localTurnUsage.usage.outputTokens') AS INTEGER), 0)`
  const total = sql`COALESCE(CAST(json_extract(${dataSql}, '$.localTurnUsage.usage.totalTokens') AS INTEGER), 0)`
  const cached = sql`(
    COALESCE(CAST(json_extract(${dataSql}, '$.localTurnUsage.usage.cacheReadTokens') AS INTEGER), 0)
    + COALESCE(CAST(json_extract(${dataSql}, '$.localTurnUsage.usage.cacheWriteTokens') AS INTEGER), 0)
  )`
  const reasoning = sql`COALESCE(CAST(json_extract(${dataSql}, '$.localTurnUsage.usage.reasoningTokens') AS INTEGER), 0)`
  return sql`(
    ${cached} > 0
    AND (
      ${total} = ${input} + ${output} + ${cached}
      OR (${reasoning} > 0 AND ${total} = ${input} + ${output} + ${cached} + ${reasoning})
    )
    AND (
      NOT (
        ${total} = ${input} + ${output}
        OR (${reasoning} > 0 AND ${total} = ${input} + ${output} + ${reasoning})
      )
      OR ${input} < ${cached}
    )
  )`
}

function localTurnUsageInputTokensSql(dataSql: SQL, nullable: boolean): SQL {
  const rawInput = sql`CAST(json_extract(${dataSql}, '$.localTurnUsage.usage.inputTokens') AS INTEGER)`
  const input = sql`COALESCE(${rawInput}, 0)`
  const cached = sql`(
    COALESCE(CAST(json_extract(${dataSql}, '$.localTurnUsage.usage.cacheReadTokens') AS INTEGER), 0)
    + COALESCE(CAST(json_extract(${dataSql}, '$.localTurnUsage.usage.cacheWriteTokens') AS INTEGER), 0)
  )`
  if (nullable) {
    return sql`CASE
      WHEN json_extract(${dataSql}, '$.localTurnUsage.usage.inputTokens') IS NULL THEN NULL
      WHEN ${localTurnUsageExclusiveInputConditionSql(dataSql)} THEN ${input} + ${cached}
      ELSE ${rawInput}
    END`
  }
  return sql`CASE
    WHEN ${localTurnUsageExclusiveInputConditionSql(dataSql)} THEN ${input} + ${cached}
    ELSE ${input}
  END`
}

function localTurnUsageNoCacheTokensSql(dataSql: SQL, fallbackNull: boolean): SQL {
  const input = sql`COALESCE(CAST(json_extract(${dataSql}, '$.localTurnUsage.usage.inputTokens') AS INTEGER), 0)`
  const cacheRead = sql`COALESCE(CAST(json_extract(${dataSql}, '$.localTurnUsage.usage.cacheReadTokens') AS INTEGER), 0)`
  const cacheWrite = sql`COALESCE(CAST(json_extract(${dataSql}, '$.localTurnUsage.usage.cacheWriteTokens') AS INTEGER), 0)`
  const expr = sql`CASE
    WHEN ${localTurnUsageExclusiveInputConditionSql(dataSql)} THEN ${input}
    WHEN json_extract(${dataSql}, '$.localTurnUsage.usage.noCacheTokens') IS NOT NULL
      THEN CAST(json_extract(${dataSql}, '$.localTurnUsage.usage.noCacheTokens') AS INTEGER)
    WHEN json_extract(${dataSql}, '$.localTurnUsage.usage.cacheReadTokens') IS NOT NULL
      OR json_extract(${dataSql}, '$.localTurnUsage.usage.cacheWriteTokens') IS NOT NULL
      THEN MAX(0, ${input} - ${cacheRead} - ${cacheWrite})
    ELSE ${fallbackNull ? sql`NULL` : sql`0`}
  END`
  return fallbackNull ? expr : sql`COALESCE(${expr}, 0)`
}

/** Read bounded native observations without turning turn summaries into provider invocations. */
function listLocalAgentUsage(query: LocalAgentUsageQuery): LocalAgentUsageResponse {
  const db = application.get('DbService').getDb()
  const field = query.scope === 'turn' ? 'localTurnUsage' : 'localSessionCost'
  // Literal paths: SQLite matches the local-usage expression indexes only against constants, never bound params.
  const path = (suffix = '') => sql.raw(`'$.${field}${suffix}'`)
  const cursor = decodeListCursor(query.cursor, asNumericKey, 'local-agent-usage')
  const ordering = keysetOrdering(sql`reportedAt`, sql`scope || ':' || id`, { major: 'desc', tie: 'desc' })
  const filterConditions: SQL[] = []
  if (cursor) filterConditions.push(ordering.where(cursor))
  if (query.agentKey) filterConditions.push(sql`agentKey = ${query.agentKey}`)
  if (query.agentName) filterConditions.push(sql`agentName = ${query.agentName}`)
  const whereClause = filterConditions.length > 0 ? sql.join(filterConditions, sql` AND `) : sql`1 = 1`
  const rows = db.all<{
    id: string
    sessionId: string | null
    sessionName: string | null
    agentKey: string
    agentName: string | null
    model: string | null
    reportedAt: number
    payload: string
    hasProviderLink: number
    scope: 'turn' | 'legacy-turn' | 'session-cost'
  }>(sql`
    WITH native AS (
      SELECT m.id, m.session_id AS sessionId, s.name AS sessionName,
        COALESCE('agent:' || json_extract(m.message_snapshot, '$.id'), 'agent:' || s.agent_id, 'session:' || s.id) AS agentKey,
        COALESCE(a.name, json_extract(m.message_snapshot, '$.name'), ap.preset_id, json_extract(m.message_snapshot, '$.id'), s.agent_id) AS agentName,
        json_extract(m.data, ${path('.model')}) AS model,
        m.data ->> ${path('.reportedAt')} AS reportedAt,
        json_extract(m.data, ${path()}) AS payload,
        CASE WHEN ${query.scope} = 'turn' AND ${hasProviderUsageForMessageSql(sql`m.id`)} THEN 1 ELSE 0 END AS hasProviderLink,
        ${query.scope} AS scope,
        row_number() OVER (
          PARTITION BY COALESCE(json_extract(m.message_snapshot, '$.id'), s.agent_id, s.id), json_extract(m.data, ${path('.nativeSessionId')}),
            CASE WHEN ${query.scope} = 'turn' THEN m.id ELSE '' END
          ORDER BY m.data ->> ${path('.reportedAt')} DESC, m.id DESC
        ) AS rank
      FROM agent_session_message m
      JOIN agent_session s ON s.id = m.session_id
      LEFT JOIN agent a ON a.id = COALESCE(json_extract(m.message_snapshot, '$.id'), s.agent_id)
      LEFT JOIN agent_provider_binding apb ON apb.agent_id = COALESCE(json_extract(m.message_snapshot, '$.id'), s.agent_id)
      LEFT JOIN agent_provider ap ON ap.id = apb.provider_id
      WHERE m.data ->> ${path('.reportedAt')} BETWEEN ${query.from} AND ${query.to}
        AND (${query.scope} = 'session-cost' OR m.role = 'assistant')
        AND json_valid(m.data) AND json_type(m.data, ${path()}) = 'object'
    ), observations AS (
      SELECT id, sessionId, sessionName, agentKey, agentName, model, reportedAt, payload, hasProviderLink, scope FROM native WHERE rank = 1
      UNION ALL
      SELECT r.id, NULL, NULL,
        COALESCE('agent:' || r.source_id, 'legacy:' || r.provider_id || ':' || COALESCE(r.source_name, r.provider_name, 'unknown')),
        COALESCE(a.name, r.source_name, r.provider_name, r.provider_id),
        r.model_name, r.created_at,
        json_object('inputTokens', r.input_tokens, 'outputTokens', r.output_tokens, 'totalTokens', r.total_tokens),
        0,
        'legacy-turn'
      FROM ai_usage_record r
      LEFT JOIN agent a ON a.id = r.source_id
      WHERE ${query.scope} = 'turn'
        AND r.provider_id >= 'local-agent:' AND r.provider_id < 'local-agent;' AND r.created_at BETWEEN ${query.from} AND ${query.to}
    )
    SELECT * FROM observations
    WHERE ${whereClause}
    ORDER BY ${sql.join(ordering.orderBy, sql`, `)} LIMIT ${query.limit + 1}
  `)
  return {
    nextCursor:
      rows.length > query.limit
        ? encodeCursor(rows[query.limit - 1].reportedAt, `${rows[query.limit - 1].scope}:${rows[query.limit - 1].id}`)
        : undefined,
    items: rows.slice(0, query.limit).map(({ payload, agentKey: _, hasProviderLink, ...row }) => {
      const value: unknown = JSON.parse(payload)
      const summary = LocalAgentTurnUsageSchema.safeParse(value)
      const cost = AgentSessionCostSnapshotSchema.safeParse(value)
      if (row.scope === 'legacy-turn') {
        const legacy = value as Record<string, unknown>
        return {
          ...row,
          summary: null,
          cost: null,
          legacyTokens: typeof legacy.totalTokens === 'number' ? legacy.totalTokens : null
        }
      }
      const parsedSummary = summary.success ? normalizeLocalAgentTurnUsage(summary.data) : null
      const normalizedSummary =
        parsedSummary && hasProviderLink === 1 && parsedSummary.correlation !== 'gateway'
          ? { ...parsedSummary, correlation: 'gateway' as const }
          : parsedSummary
      return { ...row, summary: normalizedSummary, cost: cost.success ? cost.data.cost : null }
    })
  }
}

function getLocalAgentUsageSummary(query: LocalAgentUsageSummaryQuery): LocalAgentUsageSummaryResponse {
  const db = application.get('DbService').getDb()
  // Literal paths preserve SQLite expression-index matching on agent_session_message.
  const turnRows = db.all<{
    agentKey: string
    agentName: string | null
    presetId: string | null
    model: string | null
    correlation: string
    turnCount: number
    totalTokens: number
    inputTokens: number
    outputTokens: number
    noCacheTokens: number
    cacheReadTokens: number
    cacheWriteTokens: number
    lastReportedAt: number
  }>(sql`
    WITH raw_turns AS (
      SELECT
        COALESCE('agent:' || json_extract(m.message_snapshot, '$.id'), 'agent:' || s.agent_id, 'session:' || s.id) AS agentKey,
        COALESCE(a.name, json_extract(m.message_snapshot, '$.name'), ap.preset_id, json_extract(m.message_snapshot, '$.id'), s.agent_id) AS agentName,
        ap.preset_id AS presetId,
        json_extract(m.data, '$.localTurnUsage.model') AS model,
        CASE
          WHEN COALESCE(json_extract(m.data, '$.localTurnUsage.correlation'), 'unknown') = 'gateway'
            OR ${hasProviderUsageForMessageSql(sql`m.id`)}
          THEN 'gateway'
          ELSE 'unknown'
        END AS correlation,
        COALESCE(CAST(json_extract(m.data, '$.localTurnUsage.usage.totalTokens') AS INTEGER), 0) AS totalTokens,
        ${localTurnUsageInputTokensSql(sql`m.data`, false)} AS inputTokens,
        COALESCE(CAST(json_extract(m.data, '$.localTurnUsage.usage.outputTokens') AS INTEGER), 0) AS outputTokens,
        ${localTurnUsageNoCacheTokensSql(sql`m.data`, false)} AS noCacheTokens,
        COALESCE(CAST(json_extract(m.data, '$.localTurnUsage.usage.cacheReadTokens') AS INTEGER), 0) AS cacheReadTokens,
        COALESCE(CAST(json_extract(m.data, '$.localTurnUsage.usage.cacheWriteTokens') AS INTEGER), 0) AS cacheWriteTokens,
        CAST(m.data ->> '$.localTurnUsage.reportedAt' AS INTEGER) AS reportedAt
      FROM agent_session_message m
      JOIN agent_session s ON s.id = m.session_id
      LEFT JOIN agent a ON a.id = COALESCE(json_extract(m.message_snapshot, '$.id'), s.agent_id)
      LEFT JOIN agent_provider_binding apb ON apb.agent_id = COALESCE(json_extract(m.message_snapshot, '$.id'), s.agent_id)
      LEFT JOIN agent_provider ap ON ap.id = apb.provider_id
      WHERE m.data ->> '$.localTurnUsage.reportedAt' BETWEEN ${query.from} AND ${query.to}
        AND m.role = 'assistant'
        AND json_valid(m.data) AND json_type(m.data, '$.localTurnUsage') = 'object'
      UNION ALL
      SELECT
        COALESCE('agent:' || r.source_id, 'legacy:' || r.provider_id || ':' || COALESCE(r.source_name, r.provider_name, 'unknown')) AS agentKey,
        COALESCE(a.name, r.source_name, r.provider_name, r.provider_id) AS agentName,
        CASE WHEN r.provider_id LIKE 'local-agent:%' THEN substr(r.provider_id, 13) ELSE NULL END AS presetId,
        r.model_name AS model,
        'unknown' AS correlation,
        COALESCE(r.total_tokens, COALESCE(r.input_tokens, 0) + COALESCE(r.output_tokens, 0), 0) AS totalTokens,
        COALESCE(r.input_tokens, 0) AS inputTokens,
        COALESCE(r.output_tokens, 0) AS outputTokens,
        COALESCE(r.no_cache_tokens, 0) AS noCacheTokens,
        COALESCE(r.cache_read_tokens, 0) AS cacheReadTokens,
        COALESCE(r.cache_write_tokens, 0) AS cacheWriteTokens,
        r.created_at AS reportedAt
      FROM ai_usage_record r
      LEFT JOIN agent a ON a.id = r.source_id
      WHERE r.provider_id >= 'local-agent:' AND r.provider_id < 'local-agent;'
        AND r.created_at BETWEEN ${query.from} AND ${query.to}
    )
    SELECT
      agentKey,
      max(agentName) AS agentName,
      max(presetId) AS presetId,
      model,
      correlation,
      count(*) AS turnCount,
      sum(totalTokens) AS totalTokens,
      sum(inputTokens) AS inputTokens,
      sum(outputTokens) AS outputTokens,
      sum(noCacheTokens) AS noCacheTokens,
      sum(cacheReadTokens) AS cacheReadTokens,
      sum(cacheWriteTokens) AS cacheWriteTokens,
      max(reportedAt) AS lastReportedAt
    FROM raw_turns
    GROUP BY agentKey, model, correlation
  `)

  const costRows = db.all<{
    agentKey: string
    agentName: string | null
    presetId: string | null
    currency: string
    amount: number
    sessionCount: number
    lastReportedAt: number
  }>(sql`
    WITH latest_costs AS (
      SELECT
        COALESCE('agent:' || json_extract(m.message_snapshot, '$.id'), 'agent:' || s.agent_id, 'session:' || s.id) AS agentKey,
        COALESCE(a.name, json_extract(m.message_snapshot, '$.name'), ap.preset_id, json_extract(m.message_snapshot, '$.id'), s.agent_id) AS agentName,
        ap.preset_id AS presetId,
        json_extract(m.data, '$.localSessionCost.cost.currency') AS currency,
        CAST(json_extract(m.data, '$.localSessionCost.cost.amount') AS REAL) AS amount,
        CAST(m.data ->> '$.localSessionCost.reportedAt' AS INTEGER) AS reportedAt,
        row_number() OVER (
          PARTITION BY COALESCE(json_extract(m.message_snapshot, '$.id'), s.agent_id, s.id), json_extract(m.data, '$.localSessionCost.nativeSessionId')
          ORDER BY m.data ->> '$.localSessionCost.reportedAt' DESC, m.id DESC
        ) AS rank
      FROM agent_session_message m
      JOIN agent_session s ON s.id = m.session_id
      LEFT JOIN agent a ON a.id = COALESCE(json_extract(m.message_snapshot, '$.id'), s.agent_id)
      LEFT JOIN agent_provider_binding apb ON apb.agent_id = COALESCE(json_extract(m.message_snapshot, '$.id'), s.agent_id)
      LEFT JOIN agent_provider ap ON ap.id = apb.provider_id
      WHERE m.data ->> '$.localSessionCost.reportedAt' BETWEEN ${query.from} AND ${query.to}
        AND json_valid(m.data) AND json_type(m.data, '$.localSessionCost') = 'object'
    )
    SELECT
      agentKey,
      max(agentName) AS agentName,
      max(presetId) AS presetId,
      currency,
      sum(amount) AS amount,
      count(*) AS sessionCount,
      max(reportedAt) AS lastReportedAt
    FROM latest_costs
    WHERE rank = 1 AND currency IS NOT NULL AND amount IS NOT NULL
    GROUP BY agentKey, currency
  `)

  const byAgent = new Map<
    string,
    {
      agent: LocalAgentUsageAgentSummary
      models: Map<string, { turnCount: number; totalTokens: number }>
    }
  >()

  const getOrCreate = (agentKey: string, agentName: string | null, presetId: string | null, lastReportedAt: number) => {
    let bucket = byAgent.get(agentKey)
    if (!bucket) {
      const displayName = agentName ?? (presetId ? (getLocalAgentPreset(presetId)?.name ?? presetId) : agentKey)
      bucket = {
        agent: {
          agentKey,
          agentName: displayName,
          presetId,
          turnCount: 0,
          nativeTurnCount: 0,
          gatewayTurnCount: 0,
          totalTokens: 0,
          inputTokens: 0,
          outputTokens: 0,
          noCacheTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          models: [],
          sessionCosts: [],
          lastReportedAt
        },
        models: new Map()
      }
      byAgent.set(agentKey, bucket)
    } else {
      if (!bucket.agent.presetId && presetId) bucket.agent.presetId = presetId
      if (lastReportedAt > bucket.agent.lastReportedAt) {
        bucket.agent.lastReportedAt = lastReportedAt
        if (agentName) bucket.agent.agentName = agentName
      }
    }
    return bucket
  }

  for (const row of turnRows) {
    const bucket = getOrCreate(row.agentKey, row.agentName, row.presetId, row.lastReportedAt)
    bucket.agent.turnCount += row.turnCount
    if (row.correlation === 'gateway') bucket.agent.gatewayTurnCount += row.turnCount
    else bucket.agent.nativeTurnCount += row.turnCount
    bucket.agent.totalTokens += row.totalTokens
    bucket.agent.inputTokens += row.inputTokens
    bucket.agent.outputTokens += row.outputTokens
    bucket.agent.noCacheTokens += row.noCacheTokens
    bucket.agent.cacheReadTokens += row.cacheReadTokens
    bucket.agent.cacheWriteTokens += row.cacheWriteTokens

    if (row.model) {
      const existing = bucket.models.get(row.model)
      if (existing) {
        existing.turnCount += row.turnCount
        existing.totalTokens += row.totalTokens
      } else {
        bucket.models.set(row.model, { turnCount: row.turnCount, totalTokens: row.totalTokens })
      }
    }
  }

  for (const row of costRows) {
    const bucket = getOrCreate(row.agentKey, row.agentName, row.presetId, row.lastReportedAt)
    bucket.agent.sessionCosts.push({
      currency: row.currency,
      amount: row.amount,
      sessionCount: row.sessionCount
    })
  }

  const agents = Array.from(byAgent.values())
    .map(({ agent, models }) => ({
      ...agent,
      models: Array.from(models.entries())
        .map(([model, stats]) => ({ model, ...stats }))
        .sort((a, b) => b.totalTokens - a.totalTokens || b.turnCount - a.turnCount),
      sessionCosts: agent.sessionCosts.sort((a, b) => a.currency.localeCompare(b.currency))
    }))
    .sort((a, b) => b.totalTokens - a.totalTokens || b.lastReportedAt - a.lastReportedAt)

  const totals = agents.reduce(
    (acc, agent) => ({
      agentCount: acc.agentCount + 1,
      turnCount: acc.turnCount + agent.turnCount,
      totalTokens: acc.totalTokens + agent.totalTokens,
      inputTokens: acc.inputTokens + agent.inputTokens,
      outputTokens: acc.outputTokens + agent.outputTokens,
      noCacheTokens: acc.noCacheTokens + agent.noCacheTokens,
      cacheReadTokens: acc.cacheReadTokens + agent.cacheReadTokens,
      cacheWriteTokens: acc.cacheWriteTokens + agent.cacheWriteTokens
    }),
    {
      agentCount: 0,
      turnCount: 0,
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      noCacheTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0
    }
  )

  return { totals, agents }
}

function nullableIdentity(column: AnySQLiteColumn, value: string | null): SQL {
  return value === null ? isNull(column) : eq(column, value)
}

function nullableSqlIdentity(column: SQL, value: string | null): SQL {
  return value === null ? sql`${column} IS NULL` : sql`${column} = ${value}`
}

type UnifiedRawRow = {
  id: string
  request_id: string
  record_kind: AiUsageRecordEntryKind
  request_count: number
  turn_count: number
  message_kind: AiUsageRecordRow['messageKind']
  message_id: string | null
  provider_id: string | null
  provider_name: string | null
  model_id: string | null
  model_name: string | null
  source_type: AiUsageRecordRow['sourceType']
  source_id: string | null
  source_name: string | null
  source_icon: string | null
  modality: AiUsageRecordRow['modality']
  api_key_id: string | null
  api_key_label: string | null
  api_key_masked: string | null
  api_key_attribution: AiUsageRecordRow['apiKeyAttribution']
  auth_method: AiUsageRecordRow['authMethod']
  input_tokens: number | null
  output_tokens: number | null
  total_tokens: number | null
  reasoning_tokens: number | null
  no_cache_tokens: number | null
  cache_read_tokens: number | null
  cache_write_tokens: number | null
  image_count: number | null
  cost: number | null
  cost_currency: AiUsageRecordRow['costCurrency']
  cost_source: AiUsageRecordRow['costSource']
  cost_breakdown: string | AiUsageCostBreakdown | null
  pricing_snapshot: string | AiUsagePricingSnapshot | null
  time_first_token_ms: number | null
  time_completion_ms: number | null
  time_thinking_ms: number | null
  created_at: number
}

function parseJsonColumn<T>(value: string | T | null, column: string, rowId: string): T | null {
  if (value === null) return null
  if (typeof value !== 'string') return value
  try {
    return JSON.parse(value) as T
  } catch (error) {
    logger.warn('Failed to parse JSON column in ai_usage_record row', {
      rowId,
      column,
      error: error instanceof Error ? error.message : String(error)
    })
    return null
  }
}

function unifiedRawToRow(raw: UnifiedRawRow): AiUsageRecordReadModelRow {
  return {
    id: raw.id,
    requestId: raw.request_id,
    recordKind: raw.record_kind,
    requestCount: raw.request_count,
    messageKind: raw.message_kind,
    messageId: raw.message_id,
    providerId: raw.provider_id,
    providerName: raw.provider_name,
    modelId: raw.model_id,
    modelName: raw.model_name,
    sourceType: raw.source_type,
    sourceId: raw.source_id,
    sourceName: raw.source_name,
    sourceIcon: raw.source_icon,
    modality: raw.modality,
    apiKeyId: raw.api_key_id,
    apiKeyLabel: raw.api_key_label,
    apiKeyMasked: raw.api_key_masked,
    apiKeyAttribution: raw.api_key_attribution,
    authMethod: raw.auth_method,
    inputTokens: raw.input_tokens,
    outputTokens: raw.output_tokens,
    totalTokens: raw.total_tokens,
    reasoningTokens: raw.reasoning_tokens,
    noCacheTokens: raw.no_cache_tokens,
    cacheReadTokens: raw.cache_read_tokens,
    cacheWriteTokens: raw.cache_write_tokens,
    imageCount: raw.image_count,
    cost: raw.cost,
    costCurrency: raw.cost_currency,
    costSource: raw.cost_source,
    costBreakdown: parseJsonColumn<AiUsageCostBreakdown>(raw.cost_breakdown, 'cost_breakdown', raw.id),
    pricingSnapshot: parseJsonColumn<AiUsagePricingSnapshot>(raw.pricing_snapshot, 'pricing_snapshot', raw.id),
    timeFirstTokenMs: raw.time_first_token_ms,
    timeCompletionMs: raw.time_completion_ms,
    timeThinkingMs: raw.time_thinking_ms,
    createdAt: raw.created_at
  }
}

/**
 * Local-agent SQLite CTE combining legacy `local-agent:*` rows and deduplicated non-gateway turns.
 * Gateway-correlated turns are excluded because provider-scope records own that traffic.
 */
function buildLocalAgentUsageCte(range: { from?: number; to?: number }): SQL {
  const usageRecordRange: SQL[] = [sql`provider_id >= 'local-agent:' AND provider_id < 'local-agent;'`]
  if (range.from !== undefined) usageRecordRange.push(sql`created_at >= ${range.from}`)
  if (range.to !== undefined) usageRecordRange.push(sql`created_at <= ${range.to}`)
  const usageRecordWhere = sql.join(usageRecordRange, sql` AND `)

  // Literal JSON paths preserve SQLite matching against `agent_session_message_local_turn_usage_idx`.
  const nativeRange: SQL[] = [
    sql`m.role = 'assistant'`,
    sql`json_valid(m.data) AND json_type(m.data, '$.localTurnUsage') = 'object'`,
    sql`COALESCE(json_extract(m.data, '$.localTurnUsage.correlation'), 'unknown') != 'gateway'`,
    sql`NOT ${hasProviderUsageForMessageSql(sql`m.id`)}`
  ]
  if (range.from !== undefined && range.to !== undefined) {
    nativeRange.push(sql`m.data ->> '$.localTurnUsage.reportedAt' BETWEEN ${range.from} AND ${range.to}`)
  } else {
    if (range.from !== undefined) nativeRange.push(sql`m.data ->> '$.localTurnUsage.reportedAt' >= ${range.from}`)
    if (range.to !== undefined) nativeRange.push(sql`m.data ->> '$.localTurnUsage.reportedAt' <= ${range.to}`)
  }

  return sql`WITH unified_usage AS (
    SELECT
      id, request_id,
      'local-turn' AS record_kind,
      0 AS request_count,
      1 AS turn_count,
      message_kind, message_id,
      provider_id, provider_name, model_id, model_name,
      source_type, source_id, source_name, source_icon, modality,
      api_key_id, api_key_label, api_key_masked, api_key_attribution, auth_method,
      input_tokens, output_tokens, total_tokens, reasoning_tokens,
      no_cache_tokens, cache_read_tokens, cache_write_tokens, image_count,
      cost, cost_currency, cost_source, cost_breakdown, pricing_snapshot,
      time_first_token_ms, time_completion_ms, time_thinking_ms, created_at
    FROM ai_usage_record
    WHERE ${usageRecordWhere}
    UNION ALL
    SELECT
      m.id AS id,
      'local-turn:' || m.id AS request_id,
      'local-turn' AS record_kind,
      0 AS request_count,
      1 AS turn_count,
      'agent-session' AS message_kind,
      m.id AS message_id,
      'local-agent:' || COALESCE(ap.preset_id, json_extract(m.message_snapshot, '$.id'), s.agent_id, 'unknown') AS provider_id,
      COALESCE(ap.preset_id, json_extract(m.message_snapshot, '$.name'), a.name) AS provider_name,
      json_extract(m.data, '$.localTurnUsage.model') AS model_id,
      json_extract(m.data, '$.localTurnUsage.model') AS model_name,
      'agent' AS source_type,
      COALESCE(json_extract(m.message_snapshot, '$.id'), s.agent_id) AS source_id,
      COALESCE(json_extract(m.message_snapshot, '$.name'), a.name) AS source_name,
      json_extract(m.message_snapshot, '$.emoji') AS source_icon,
      'language' AS modality,
      NULL AS api_key_id,
      NULL AS api_key_label,
      NULL AS api_key_masked,
      'auth' AS api_key_attribution,
      'external-cli' AS auth_method,
      ${localTurnUsageInputTokensSql(sql`m.data`, true)} AS input_tokens,
      CAST(json_extract(m.data, '$.localTurnUsage.usage.outputTokens') AS INTEGER) AS output_tokens,
      CAST(json_extract(m.data, '$.localTurnUsage.usage.totalTokens') AS INTEGER) AS total_tokens,
      CAST(json_extract(m.data, '$.localTurnUsage.usage.reasoningTokens') AS INTEGER) AS reasoning_tokens,
      ${localTurnUsageNoCacheTokensSql(sql`m.data`, true)} AS no_cache_tokens,
      CAST(json_extract(m.data, '$.localTurnUsage.usage.cacheReadTokens') AS INTEGER) AS cache_read_tokens,
      CAST(json_extract(m.data, '$.localTurnUsage.usage.cacheWriteTokens') AS INTEGER) AS cache_write_tokens,
      NULL AS image_count,
      NULL AS cost,
      NULL AS cost_currency,
      NULL AS cost_source,
      NULL AS cost_breakdown,
      NULL AS pricing_snapshot,
      NULL AS time_first_token_ms,
      NULL AS time_completion_ms,
      NULL AS time_thinking_ms,
      CAST(m.data ->> '$.localTurnUsage.reportedAt' AS INTEGER) AS created_at
    FROM agent_session_message m
    JOIN agent_session s ON s.id = m.session_id
    LEFT JOIN agent a ON a.id = COALESCE(json_extract(m.message_snapshot, '$.id'), s.agent_id)
    LEFT JOIN agent_provider_binding apb ON apb.agent_id = COALESCE(json_extract(m.message_snapshot, '$.id'), s.agent_id)
    LEFT JOIN agent_provider ap ON ap.id = apb.provider_id
    WHERE ${sql.join(nativeRange, sql` AND `)}
  )`
}

function unifiedTotalTokensValue(): SQL {
  return sql`CASE
    WHEN total_tokens IS NOT NULL THEN total_tokens
    WHEN input_tokens IS NOT NULL OR output_tokens IS NOT NULL
      THEN coalesce(input_tokens, 0) + coalesce(output_tokens, 0)
    ELSE NULL
  END`
}

function unifiedScopedCostSum(currency: Currency | undefined): SQL {
  return currency ? sql`coalesce(sum(CASE WHEN cost_currency = ${currency} THEN cost ELSE 0 END), 0)` : sql`0`
}

function unifiedAggregateOrder(metric: AiUsageRecordMetric, currency: Currency | undefined): SQL {
  switch (metric) {
    case 'requests':
      return sql`coalesce(sum(request_count), 0) + coalesce(sum(turn_count), 0)`
    case 'cost':
      return unifiedScopedCostSum(currency)
    case 'tokens':
      return sql`coalesce(sum(${unifiedTotalTokensValue()}), 0)`
  }
}

function unifiedGroupColumnsSql(groupBy: GroupDimension): SQL[] {
  switch (groupBy) {
    case 'provider':
      return [sql`provider_id`]
    case 'apiKey':
      return [sql`provider_id`, sql`api_key_id`, sql`api_key_attribution`, sql`auth_method`]
    case 'model':
      return [sql`provider_id`, sql`model_id`]
    case 'source':
      return [sql`source_type`, sql`source_id`]
    default:
      return []
  }
}

function unifiedGroupSelectSql(groupBy: GroupDimension): SQL {
  const bySource = groupBy === 'source'
  const byProvider = groupBy !== undefined && !bySource
  const byApiKey = groupBy === 'apiKey'
  return sql`
    ${byProvider ? sql`provider_id` : sql`NULL`} AS providerId,
    ${byProvider ? sql`max(provider_name)` : sql`NULL`} AS providerName,
    ${bySource ? sql`source_type` : sql`NULL`} AS sourceType,
    ${bySource ? sql`source_id` : sql`NULL`} AS sourceId,
    ${bySource ? sql`max(source_name)` : sql`NULL`} AS sourceName,
    ${bySource ? sql`max(source_icon)` : sql`NULL`} AS sourceIcon,
    ${byApiKey ? sql`api_key_id` : sql`NULL`} AS apiKeyId,
    ${groupBy === 'model' ? sql`model_id` : sql`NULL`} AS modelId,
    ${byApiKey ? sql`max(api_key_label)` : sql`NULL`} AS apiKeyLabel,
    ${byApiKey ? sql`max(api_key_masked)` : sql`NULL`} AS apiKeyMasked,
    ${byApiKey ? sql`api_key_attribution` : sql`NULL`} AS apiKeyAttribution,
    ${byApiKey ? sql`auth_method` : sql`NULL`} AS authMethod
  `
}

function unifiedMetricsSelectSql(currency: Currency | undefined): SQL {
  return sql`
    ${unifiedScopedCostSum(currency)} AS totalCost,
    coalesce(sum(input_tokens), 0) AS totalInputTokens,
    coalesce(sum(output_tokens), 0) AS totalOutputTokens,
    coalesce(sum(${unifiedTotalTokensValue()}), 0) AS totalTokens,
    coalesce(sum(no_cache_tokens), 0) AS totalNoCacheTokens,
    coalesce(sum(cache_read_tokens), 0) AS totalCacheReadTokens,
    coalesce(sum(cache_write_tokens), 0) AS totalCacheWriteTokens,
    count(*) AS recordCount,
    coalesce(sum(request_count), 0) AS requestCount,
    coalesce(sum(turn_count), 0) AS turnCount,
    coalesce(sum(CASE WHEN record_kind = 'legacy-aggregate' THEN request_count ELSE 0 END), 0) AS estimatedRequestCount,
    coalesce(sum(CASE WHEN cost IS NULL THEN request_count ELSE 0 END), 0) AS unpricedRequestCount
  `
}

function unifiedTopGroupCondition(groupBy: AiUsageRecordGroupBy, buckets: AiUsageRecordStatsBucket[]): SQL | undefined {
  const conditions = buckets.flatMap((bucket): SQL[] => {
    if (bucket.groupBy !== groupBy) return []
    switch (bucket.groupBy) {
      case 'provider':
        return [nullableSqlIdentity(sql`provider_id`, bucket.providerId)]
      case 'model':
        return [
          sql`(${nullableSqlIdentity(sql`provider_id`, bucket.providerId)} AND ${nullableSqlIdentity(sql`model_id`, bucket.modelId)})`
        ]
      case 'source':
        return [
          sql`(${nullableSqlIdentity(sql`source_type`, bucket.sourceType)} AND ${nullableSqlIdentity(sql`source_id`, bucket.sourceId)})`
        ]
      case 'apiKey':
        return [
          sql`(${nullableSqlIdentity(sql`provider_id`, bucket.providerId)}
            AND ${nullableSqlIdentity(sql`api_key_id`, bucket.apiKeyId)}
            AND api_key_attribution = ${bucket.apiKeyAttribution}
            AND ${nullableSqlIdentity(sql`auth_method`, bucket.authMethod)})`
        ]
    }
  })
  return conditions.length > 0 ? sql`(${sql.join(conditions, sql` OR `)})` : undefined
}

function listLocalAgentAiUsageRecords(query: AiUsageRecordListServiceQuery): AiUsageRecordListResponse {
  const db = application.get('DbService').getDb()
  const { limit } = query
  const sortBy = query.sortBy ?? 'createdAt'
  const sortOrder = query.sortOrder ?? 'desc'
  const cte = buildLocalAgentUsageCte({ from: query.from, to: query.to })

  const filterConditions: SQL[] = []
  if (query.messageKind !== undefined && query.messageId !== undefined) {
    filterConditions.push(sql`message_kind = ${query.messageKind}`, sql`message_id = ${query.messageId}`)
  }
  if (query.providerId !== undefined) filterConditions.push(nullableSqlIdentity(sql`provider_id`, query.providerId))
  if (query.modelId !== undefined) filterConditions.push(nullableSqlIdentity(sql`model_id`, query.modelId))
  if (query.sourceType !== undefined) filterConditions.push(nullableSqlIdentity(sql`source_type`, query.sourceType))
  if (query.sourceId !== undefined) filterConditions.push(nullableSqlIdentity(sql`source_id`, query.sourceId))
  if (query.apiKeyId !== undefined) filterConditions.push(nullableSqlIdentity(sql`api_key_id`, query.apiKeyId))
  if (query.apiKeyAttribution !== undefined) {
    filterConditions.push(sql`api_key_attribution = ${query.apiKeyAttribution}`)
  }
  if (query.authMethod !== undefined) filterConditions.push(nullableSqlIdentity(sql`auth_method`, query.authMethod))

  const filterWhere = filterConditions.length > 0 ? sql.join(filterConditions, sql` AND `) : sql`1 = 1`
  const tokensPerSecond = sql`CASE
    WHEN output_tokens IS NULL OR output_tokens <= 0 OR time_completion_ms IS NULL OR time_completion_ms <= 0
    THEN NULL
    ELSE output_tokens / (
      (CASE
        WHEN time_first_token_ms IS NOT NULL AND time_first_token_ms < time_completion_ms
        THEN time_completion_ms - time_first_token_ms
        ELSE time_completion_ms
      END) / 1000.0
    )
  END`
  const totalTokens = unifiedTotalTokensValue()
  const scopedCost = query.costCurrency
    ? sql`CASE WHEN cost_currency = ${query.costCurrency} THEN cost ELSE NULL END`
    : sql`cost`
  const sortExpression =
    sortBy === 'totalTokens'
      ? totalTokens
      : sortBy === 'cost'
        ? scopedCost
        : sortBy === 'timeFirstTokenMs'
          ? sql`time_first_token_ms`
          : sortBy === 'tokensPerSecond'
            ? tokensPerSecond
            : sql`created_at`

  const sortsByCreatedAt = sortBy === 'createdAt'
  const createdAtCol = sql`created_at`
  const idCol = sql`id`
  const createdAtOrdering = keysetOrdering(createdAtCol, idCol, { major: sortOrder, tie: 'asc' })
  const orderTerms: SQL[] = sortsByCreatedAt
    ? createdAtOrdering.orderBy
    : [
        sql`${sortExpression} IS NULL`,
        sortOrder === 'asc' ? sql`${sortExpression} ASC` : sql`${sortExpression} DESC`,
        sql`created_at DESC`,
        sql`id ASC`
      ]

  const conditions = [...filterConditions]
  if (sortsByCreatedAt) {
    const cursor = decodeListCursor(query.cursor, asNumericKey, 'ai-usage-record')
    if (cursor) conditions.push(createdAtOrdering.where(cursor))
  } else {
    const cursor = decodeMetricCursor(query.cursor)
    if (cursor) conditions.push(metricCursorWhere(sortExpression, sortOrder, cursor, createdAtCol, idCol))
  }
  const where = conditions.length > 0 ? sql.join(conditions, sql` AND `) : sql`1 = 1`

  const rawRows = db.all<UnifiedRawRow>(sql`
    ${cte}
    SELECT * FROM unified_usage
    WHERE ${where}
    ORDER BY ${sql.join(orderTerms, sql`, `)}
    LIMIT ${limit + 1}
  `)
  const countRow = db.get<{ count: number }>(sql`
    ${cte}
    SELECT count(*) AS count FROM unified_usage
    WHERE ${filterWhere}
  `)
  const rows = rawRows.map(unifiedRawToRow)
  const pageRows = rows.slice(0, limit)
  const tail = pageRows.at(-1)

  return {
    items: pageRows.map(rowToRecord),
    total: countRow?.count ?? 0,
    nextCursor:
      rows.length > limit && tail
        ? sortsByCreatedAt
          ? encodeCursor(tail.createdAt, tail.id)
          : encodeMetricCursor({
              value: getListSortValue(tail, sortBy, query.costCurrency),
              createdAt: tail.createdAt,
              id: tail.id
            })
        : undefined
  }
}

function getTopLocalAgentStatsBuckets(query: AiUsageRecordStatsServiceQuery): AiUsageRecordStatsBucket[] {
  const db = application.get('DbService').getDb()
  const cte = buildLocalAgentUsageCte(query)
  const groupCols = unifiedGroupColumnsSql(query.groupBy)

  const rows = db.all<GroupIdentityRow & MetricsRow>(sql`
    ${cte}
    SELECT
      ${unifiedGroupSelectSql(query.groupBy)},
      ${unifiedMetricsSelectSql(query.currency)}
    FROM unified_usage
    GROUP BY ${sql.join(groupCols, sql`, `)}
    ORDER BY ${unifiedAggregateOrder(query.metric, query.currency)} DESC
    LIMIT ${query.limit}
  `)

  return rows.map((row) => ({
    ...toStatsGroupIdentity(row, query.groupBy),
    ...toMetrics(row, query.currency)
  }))
}

function getLocalAgentAiUsageRecordStats(query: AiUsageRecordStatsServiceQuery): AiUsageRecordStatsResponse {
  const db = application.get('DbService').getDb()
  const cte = buildLocalAgentUsageCte(query)
  const buckets = getTopLocalAgentStatsBuckets(query)
  const totalRow = db.get<MetricsRow>(sql`
    ${cte}
    SELECT ${unifiedMetricsSelectSql(query.currency)}
    FROM unified_usage
  `)
  const totals = toMetrics(totalRow, query.currency)

  return {
    buckets,
    totals,
    other: subtractMetrics(totals, buckets)
  }
}

function getLocalAgentAiUsageRecordTimeline(query: AiUsageRecordTimelineServiceQuery): AiUsageRecordTimelineResponse {
  const db = application.get('DbService').getDb()
  const cte = buildLocalAgentUsageCte(query)
  const dayBucket = sql`date(created_at / 1000, 'unixepoch', 'localtime')`

  const dailyByCurrencyRows = db.all<
    {
      date: string
      currency: Currency | null
      currencyCost: number
    } & Omit<MetricsRow, 'totalInputTokens' | 'totalOutputTokens'>
  >(sql`
    ${cte}
    SELECT
      ${dayBucket} AS date,
      cost_currency AS currency,
      coalesce(sum(cost), 0) AS currencyCost,
      ${unifiedScopedCostSum(query.currency)} AS totalCost,
      coalesce(sum(${unifiedTotalTokensValue()}), 0) AS totalTokens,
      coalesce(sum(no_cache_tokens), 0) AS totalNoCacheTokens,
      coalesce(sum(cache_read_tokens), 0) AS totalCacheReadTokens,
      coalesce(sum(cache_write_tokens), 0) AS totalCacheWriteTokens,
      count(*) AS recordCount,
      coalesce(sum(request_count), 0) AS requestCount,
      coalesce(sum(turn_count), 0) AS turnCount,
      coalesce(sum(CASE WHEN record_kind = 'legacy-aggregate' THEN request_count ELSE 0 END), 0) AS estimatedRequestCount,
      coalesce(sum(CASE WHEN cost IS NULL THEN request_count ELSE 0 END), 0) AS unpricedRequestCount
    FROM unified_usage
    GROUP BY ${dayBucket}, cost_currency
    ORDER BY ${dayBucket} ASC, cost_currency ASC
  `)

  const dailyCosts: AiUsageRecordTimelineResponse['dailyCosts'] = []
  const dailyTotalsByDate = new Map<
    string,
    {
      date: string
      totalCost: number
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
  >()
  for (const row of dailyByCurrencyRows) {
    if (row.currency !== null) {
      dailyCosts.push({ date: row.date, currency: row.currency, total: row.currencyCost })
    }
    const existing = dailyTotalsByDate.get(row.date)
    if (existing) {
      existing.totalCost += row.totalCost
      existing.totalTokens += row.totalTokens
      existing.totalNoCacheTokens += row.totalNoCacheTokens
      existing.totalCacheReadTokens += row.totalCacheReadTokens
      existing.totalCacheWriteTokens += row.totalCacheWriteTokens
      existing.recordCount += row.recordCount
      existing.requestCount += row.requestCount
      existing.turnCount += row.turnCount
      existing.estimatedRequestCount += row.estimatedRequestCount
      existing.unpricedRequestCount += row.unpricedRequestCount
    } else {
      dailyTotalsByDate.set(row.date, {
        date: row.date,
        totalCost: row.totalCost,
        totalTokens: row.totalTokens,
        totalNoCacheTokens: row.totalNoCacheTokens,
        totalCacheReadTokens: row.totalCacheReadTokens,
        totalCacheWriteTokens: row.totalCacheWriteTokens,
        recordCount: row.recordCount,
        requestCount: row.requestCount,
        turnCount: row.turnCount,
        estimatedRequestCount: row.estimatedRequestCount,
        unpricedRequestCount: row.unpricedRequestCount
      })
    }
  }
  const dailyTotals = Array.from(dailyTotalsByDate.values())
  const costTotals = Array.from(
    dailyCosts.reduce((totals, item) => {
      totals.set(item.currency, (totals.get(item.currency) ?? 0) + item.total)
      return totals
    }, new Map<Currency, number>()),
    ([currency, total]) => ({ currency, total })
  ).sort((a, b) => a.currency.localeCompare(b.currency))
  const ungrouped = dailyTotals.map(
    (row): AiUsageRecordTimelineBucket => ({
      date: row.date,
      ...toTimelineMetrics(row, query.currency)
    })
  )

  if (!query.groupBy || dailyTotals.length === 0) {
    return { buckets: ungrouped, costTotals, dailyCosts }
  }

  const topBuckets = getTopLocalAgentStatsBuckets({
    groupBy: query.groupBy,
    metric: query.metric,
    currency: query.currency,
    limit: query.limit,
    from: query.from,
    to: query.to,
    scope: 'local-agent'
  })
  const identityWhere = unifiedTopGroupCondition(query.groupBy, topBuckets)
  if (!identityWhere) {
    return { buckets: [], costTotals, dailyCosts }
  }

  const groupCols = unifiedGroupColumnsSql(query.groupBy)
  const selectedRows = db.all<
    { date: string } & GroupIdentityRow & Omit<MetricsRow, 'totalInputTokens' | 'totalOutputTokens'>
  >(sql`
    ${cte}
    SELECT
      ${dayBucket} AS date,
      ${unifiedGroupSelectSql(query.groupBy)},
      ${unifiedScopedCostSum(query.currency)} AS totalCost,
      coalesce(sum(${unifiedTotalTokensValue()}), 0) AS totalTokens,
      coalesce(sum(no_cache_tokens), 0) AS totalNoCacheTokens,
      coalesce(sum(cache_read_tokens), 0) AS totalCacheReadTokens,
      coalesce(sum(cache_write_tokens), 0) AS totalCacheWriteTokens,
      count(*) AS recordCount,
      coalesce(sum(request_count), 0) AS requestCount,
      coalesce(sum(turn_count), 0) AS turnCount,
      coalesce(sum(CASE WHEN record_kind = 'legacy-aggregate' THEN request_count ELSE 0 END), 0) AS estimatedRequestCount,
      coalesce(sum(CASE WHEN cost IS NULL THEN request_count ELSE 0 END), 0) AS unpricedRequestCount
    FROM unified_usage
    WHERE ${identityWhere}
    GROUP BY ${dayBucket}, ${sql.join(groupCols, sql`, `)}
    ORDER BY ${dayBucket} ASC
  `)

  const selected = selectedRows.map(
    (row): AiUsageRecordTimelineBucket => ({
      ...toGroupIdentity(row, query.groupBy),
      date: row.date,
      ...toTimelineMetrics(row, query.currency)
    })
  )
  const selectedByDate = new Map<string, AiUsageRecordTimelineBucket[]>()
  for (const bucket of selected) {
    const dateBuckets = selectedByDate.get(bucket.date) ?? []
    dateBuckets.push(bucket)
    selectedByDate.set(bucket.date, dateBuckets)
  }

  const other = ungrouped.flatMap((total): AiUsageRecordTimelineBucket[] => {
    const dateBuckets = selectedByDate.get(total.date) ?? []
    const sum = (read: (bucket: AiUsageRecordTimelineBucket) => number) =>
      dateBuckets.reduce((value, bucket) => value + read(bucket), 0)
    const recordCount = Math.max(0, total.recordCount - sum((bucket) => bucket.recordCount))
    if (recordCount === 0) return []

    return [
      {
        date: total.date,
        costCurrency: total.costCurrency,
        totalCost: Math.max(0, total.totalCost - sum((bucket) => bucket.totalCost)),
        totalTokens: Math.max(0, total.totalTokens - sum((bucket) => bucket.totalTokens)),
        totalNoCacheTokens: Math.max(0, total.totalNoCacheTokens - sum((bucket) => bucket.totalNoCacheTokens)),
        totalCacheReadTokens: Math.max(0, total.totalCacheReadTokens - sum((bucket) => bucket.totalCacheReadTokens)),
        totalCacheWriteTokens: Math.max(0, total.totalCacheWriteTokens - sum((bucket) => bucket.totalCacheWriteTokens)),
        recordCount,
        requestCount: Math.max(0, total.requestCount - sum((bucket) => bucket.requestCount)),
        turnCount: Math.max(0, total.turnCount - sum((bucket) => bucket.turnCount)),
        estimatedRequestCount: Math.max(0, total.estimatedRequestCount - sum((bucket) => bucket.estimatedRequestCount)),
        unpricedRequestCount: Math.max(0, total.unpricedRequestCount - sum((bucket) => bucket.unpricedRequestCount)),
        isOther: true
      }
    ]
  })

  return { buckets: [...selected, ...other], costTotals, dailyCosts }
}

function listAiUsageRecords(query: AiUsageRecordListServiceQuery): AiUsageRecordListResponse {
  const scope = query.scope ?? 'provider'
  if (scope === 'local-agent') return listLocalAgentAiUsageRecords(query)
  const db = application.get('DbService').getDb()
  const { limit } = query
  const sortBy = query.sortBy ?? 'createdAt'
  const sortOrder = query.sortOrder ?? 'desc'

  const filterConditions: SQL[] = [
    sql`(${aiUsageRecordTable.providerId} IS NULL OR ${aiUsageRecordTable.providerId} NOT LIKE 'local-agent:%')`
  ]
  if (query.from !== undefined) filterConditions.push(gte(aiUsageRecordTable.createdAt, query.from))
  if (query.to !== undefined) filterConditions.push(lte(aiUsageRecordTable.createdAt, query.to))
  if (query.messageKind !== undefined && query.messageId !== undefined) {
    filterConditions.push(
      eq(aiUsageRecordTable.messageKind, query.messageKind),
      eq(aiUsageRecordTable.messageId, query.messageId)
    )
  }
  if (query.providerId !== undefined) {
    filterConditions.push(nullableIdentity(aiUsageRecordTable.providerId, query.providerId))
  }
  if (query.modelId !== undefined) {
    filterConditions.push(nullableIdentity(aiUsageRecordTable.modelId, query.modelId))
  }
  if (query.sourceType !== undefined) {
    filterConditions.push(nullableIdentity(aiUsageRecordTable.sourceType, query.sourceType))
  }
  if (query.sourceId !== undefined) {
    filterConditions.push(nullableIdentity(aiUsageRecordTable.sourceId, query.sourceId))
  }
  if (query.apiKeyId !== undefined) {
    filterConditions.push(nullableIdentity(aiUsageRecordTable.apiKeyId, query.apiKeyId))
  }
  if (query.apiKeyAttribution !== undefined) {
    filterConditions.push(eq(aiUsageRecordTable.apiKeyAttribution, query.apiKeyAttribution))
  }
  if (query.authMethod !== undefined) {
    filterConditions.push(nullableIdentity(aiUsageRecordTable.authMethod, query.authMethod))
  }
  const filterWhere = filterConditions.length > 0 ? and(...filterConditions) : undefined
  const tokensPerSecond = sql<number>`CASE
    WHEN ${aiUsageRecordTable.outputTokens} IS NULL
      OR ${aiUsageRecordTable.outputTokens} <= 0
      OR ${aiUsageRecordTable.timeCompletionMs} IS NULL
      OR ${aiUsageRecordTable.timeCompletionMs} <= 0
    THEN NULL
    ELSE ${aiUsageRecordTable.outputTokens} / (
      (CASE
        WHEN ${aiUsageRecordTable.timeFirstTokenMs} IS NOT NULL
          AND ${aiUsageRecordTable.timeFirstTokenMs} < ${aiUsageRecordTable.timeCompletionMs}
        THEN ${aiUsageRecordTable.timeCompletionMs} - ${aiUsageRecordTable.timeFirstTokenMs}
        ELSE ${aiUsageRecordTable.timeCompletionMs}
      END) / 1000.0
    )
  END`
  const totalTokens = totalTokensValue()
  // Sort non-matching currencies and unpriced rows as NULL so they sort after the selected currency instead of disappearing.
  const scopedCost = query.costCurrency
    ? sql<
        number | null
      >`CASE WHEN ${aiUsageRecordTable.costCurrency} = ${query.costCurrency} THEN ${aiUsageRecordTable.cost} ELSE NULL END`
    : aiUsageRecordTable.cost
  const sortExpression =
    sortBy === 'totalTokens'
      ? totalTokens
      : sortBy === 'cost'
        ? scopedCost
        : sortBy === 'timeFirstTokenMs'
          ? aiUsageRecordTable.timeFirstTokenMs
          : sortBy === 'tokensPerSecond'
            ? tokensPerSecond
            : aiUsageRecordTable.createdAt
  const orderExpression = sortOrder === 'asc' ? asc(sortExpression) : desc(sortExpression)
  const sortsByCreatedAt = sortBy === 'createdAt'
  const createdAtOrdering = keysetOrdering(aiUsageRecordTable.createdAt, aiUsageRecordTable.id, {
    major: sortOrder,
    tie: 'asc'
  })
  const orderTerms: SQL[] = sortsByCreatedAt
    ? createdAtOrdering.orderBy
    : [sql`${sortExpression} IS NULL`, orderExpression, desc(aiUsageRecordTable.createdAt), asc(aiUsageRecordTable.id)]
  const conditions = [...filterConditions]
  if (sortsByCreatedAt) {
    const cursor = decodeListCursor(query.cursor, asNumericKey, 'ai-usage-record')
    if (cursor) conditions.push(createdAtOrdering.where(cursor))
  } else {
    const cursor = decodeMetricCursor(query.cursor)
    if (cursor) conditions.push(metricCursorWhere(sortExpression, sortOrder, cursor))
  }
  const where = conditions.length > 0 ? and(...conditions) : undefined

  const rows = db
    .select()
    .from(aiUsageRecordTable)
    .where(where)
    .orderBy(...orderTerms)
    .limit(limit + 1)
    .all()
  const count =
    db
      .select({ count: sql<number>`count(*)` })
      .from(aiUsageRecordTable)
      .where(filterWhere)
      .get()?.count ?? 0
  const pageRows = rows.slice(0, limit)
  const tail = pageRows.at(-1)

  return {
    items: pageRows.map(rowToRecord),
    total: count,
    nextCursor:
      rows.length > limit && tail
        ? sortsByCreatedAt
          ? encodeCursor(tail.createdAt, tail.id)
          : encodeMetricCursor({
              value: getListSortValue(tail, sortBy, query.costCurrency),
              createdAt: tail.createdAt,
              id: tail.id
            })
        : undefined
  }
}

function getTopStatsBuckets(query: AiUsageRecordStatsServiceQuery): AiUsageRecordStatsBucket[] {
  const db = application.get('DbService').getDb()
  const where = and(...rangeConditions(query))

  const rows = db
    .select({
      ...groupIdentitySelect(query.groupBy),
      ...metricsSelect(query.currency)
    })
    .from(aiUsageRecordTable)
    .where(where)
    .groupBy(...groupIdentityColumns(query.groupBy))
    .orderBy(desc(aggregateOrder(query.metric, query.currency)))
    .limit(query.limit)
    .all()

  return rows.map((row) => ({
    ...toStatsGroupIdentity(row, query.groupBy),
    ...toMetrics(row, query.currency)
  }))
}

function getAiUsageRecordStats(query: AiUsageRecordStatsServiceQuery): AiUsageRecordStatsResponse {
  const scope = query.scope ?? 'provider'
  if (scope === 'local-agent') return getLocalAgentAiUsageRecordStats(query)
  const db = application.get('DbService').getDb()
  const where = and(...rangeConditions(query))

  const buckets = getTopStatsBuckets(query)
  const [totalRow] = db.select(metricsSelect(query.currency)).from(aiUsageRecordTable).where(where).all()
  const totals = toMetrics(totalRow, query.currency)

  return {
    buckets,
    totals,
    other: subtractMetrics(totals, buckets)
  }
}

function topGroupCondition(groupBy: AiUsageRecordGroupBy, buckets: AiUsageRecordStatsBucket[]): SQL | undefined {
  const conditions = buckets.flatMap((bucket): SQL[] => {
    if (bucket.groupBy !== groupBy) return []

    switch (bucket.groupBy) {
      case 'provider':
        return [nullableIdentity(aiUsageRecordTable.providerId, bucket.providerId)]
      case 'model':
        return [
          and(
            nullableIdentity(aiUsageRecordTable.providerId, bucket.providerId),
            nullableIdentity(aiUsageRecordTable.modelId, bucket.modelId)
          )!
        ]
      case 'source':
        return [
          and(
            bucket.sourceType === null
              ? isNull(aiUsageRecordTable.sourceType)
              : eq(aiUsageRecordTable.sourceType, bucket.sourceType),
            nullableIdentity(aiUsageRecordTable.sourceId, bucket.sourceId)
          )!
        ]
      case 'apiKey':
        return [
          and(
            nullableIdentity(aiUsageRecordTable.providerId, bucket.providerId),
            nullableIdentity(aiUsageRecordTable.apiKeyId, bucket.apiKeyId),
            eq(aiUsageRecordTable.apiKeyAttribution, bucket.apiKeyAttribution),
            nullableIdentity(aiUsageRecordTable.authMethod, bucket.authMethod)
          )!
        ]
    }
  })

  return conditions.length > 0 ? or(...conditions) : undefined
}

function toTimelineMetrics(
  row: {
    totalCost: number
    totalTokens: number
    totalNoCacheTokens: number
    totalCacheReadTokens: number
    totalCacheWriteTokens: number
    recordCount: number
    requestCount: number
    turnCount: number
    estimatedRequestCount: number
    unpricedRequestCount: number
  },
  currency: Currency | undefined
) {
  return {
    costCurrency: currency ?? null,
    totalCost: row.totalCost,
    totalTokens: row.totalTokens,
    totalNoCacheTokens: row.totalNoCacheTokens,
    totalCacheReadTokens: row.totalCacheReadTokens,
    totalCacheWriteTokens: row.totalCacheWriteTokens,
    recordCount: row.recordCount,
    requestCount: row.requestCount,
    turnCount: row.turnCount,
    estimatedRequestCount: row.estimatedRequestCount,
    unpricedRequestCount: row.unpricedRequestCount
  }
}

function getAiUsageRecordTimeline(query: AiUsageRecordTimelineServiceQuery): AiUsageRecordTimelineResponse {
  const scope = query.scope ?? 'provider'
  if (scope === 'local-agent') return getLocalAgentAiUsageRecordTimeline(query)
  const db = application.get('DbService').getDb()
  const baseConditions = rangeConditions(query)
  const where = and(...baseConditions)
  const dayBucket = sql<string>`date(${aiUsageRecordTable.createdAt} / 1000, 'unixepoch', 'localtime')`
  const timelineMetrics = {
    totalCost: scopedCostSum(query.currency),
    totalTokens: totalTokensSum(),
    totalNoCacheTokens: sql<number>`coalesce(sum(${aiUsageRecordTable.noCacheTokens}), 0)`,
    totalCacheReadTokens: sql<number>`coalesce(sum(${aiUsageRecordTable.cacheReadTokens}), 0)`,
    totalCacheWriteTokens: sql<number>`coalesce(sum(${aiUsageRecordTable.cacheWriteTokens}), 0)`,
    recordCount: sql<number>`count(*)`,
    requestCount: sql<number>`coalesce(sum(${aiUsageRecordTable.requestCount}), 0)`,
    turnCount: sql<number>`0`,
    estimatedRequestCount: sql<number>`coalesce(sum(
      CASE WHEN ${aiUsageRecordTable.recordKind} = 'legacy-aggregate'
        THEN ${aiUsageRecordTable.requestCount} ELSE 0 END
    ), 0)`,
    unpricedRequestCount: sql<number>`coalesce(sum(
      CASE WHEN ${aiUsageRecordTable.cost} IS NULL
        THEN ${aiUsageRecordTable.requestCount} ELSE 0 END
    ), 0)`
  }

  const dailyByCurrencyRows = db
    .select({
      date: dayBucket,
      currency: aiUsageRecordTable.costCurrency,
      currencyCost: sql<number>`coalesce(sum(${aiUsageRecordTable.cost}), 0)`,
      ...timelineMetrics
    })
    .from(aiUsageRecordTable)
    .where(where)
    .groupBy(dayBucket, aiUsageRecordTable.costCurrency)
    .orderBy(asc(dayBucket), asc(aiUsageRecordTable.costCurrency))
    .all()

  const dailyCosts: AiUsageRecordTimelineResponse['dailyCosts'] = []
  const dailyTotalsByDate = new Map<
    string,
    {
      date: string
      totalCost: number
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
  >()
  for (const row of dailyByCurrencyRows) {
    if (row.currency !== null) {
      dailyCosts.push({ date: row.date, currency: row.currency, total: row.currencyCost })
    }
    const existing = dailyTotalsByDate.get(row.date)
    if (existing) {
      existing.totalCost += row.totalCost
      existing.totalTokens += row.totalTokens
      existing.totalNoCacheTokens += row.totalNoCacheTokens
      existing.totalCacheReadTokens += row.totalCacheReadTokens
      existing.totalCacheWriteTokens += row.totalCacheWriteTokens
      existing.recordCount += row.recordCount
      existing.requestCount += row.requestCount
      existing.turnCount += row.turnCount
      existing.estimatedRequestCount += row.estimatedRequestCount
      existing.unpricedRequestCount += row.unpricedRequestCount
    } else {
      dailyTotalsByDate.set(row.date, {
        date: row.date,
        totalCost: row.totalCost,
        totalTokens: row.totalTokens,
        totalNoCacheTokens: row.totalNoCacheTokens,
        totalCacheReadTokens: row.totalCacheReadTokens,
        totalCacheWriteTokens: row.totalCacheWriteTokens,
        recordCount: row.recordCount,
        requestCount: row.requestCount,
        turnCount: row.turnCount,
        estimatedRequestCount: row.estimatedRequestCount,
        unpricedRequestCount: row.unpricedRequestCount
      })
    }
  }
  const dailyTotals = Array.from(dailyTotalsByDate.values())
  const costTotals = Array.from(
    dailyCosts.reduce((totals, item) => {
      totals.set(item.currency, (totals.get(item.currency) ?? 0) + item.total)
      return totals
    }, new Map<Currency, number>()),
    ([currency, total]) => ({ currency, total })
  ).sort((a, b) => a.currency.localeCompare(b.currency))
  const ungrouped = dailyTotals.map(
    (row): AiUsageRecordTimelineBucket => ({
      date: row.date,
      ...toTimelineMetrics(row, query.currency)
    })
  )

  if (!query.groupBy || dailyTotals.length === 0) {
    return { buckets: ungrouped, costTotals, dailyCosts }
  }

  const topBuckets = getTopStatsBuckets({
    groupBy: query.groupBy,
    metric: query.metric,
    currency: query.currency,
    limit: query.limit,
    from: query.from,
    to: query.to
  })
  const identityWhere = topGroupCondition(query.groupBy, topBuckets)
  if (!identityWhere) {
    return { buckets: [], costTotals, dailyCosts }
  }

  const selectedRows = db
    .select({
      date: dayBucket,
      ...groupIdentitySelect(query.groupBy),
      ...timelineMetrics
    })
    .from(aiUsageRecordTable)
    .where(and(...baseConditions, identityWhere))
    .groupBy(dayBucket, ...groupIdentityColumns(query.groupBy))
    .orderBy(asc(dayBucket))
    .all()

  const selected = selectedRows.map(
    (row): AiUsageRecordTimelineBucket => ({
      ...toGroupIdentity(row, query.groupBy),
      date: row.date,
      ...toTimelineMetrics(row, query.currency)
    })
  )
  const selectedByDate = new Map<string, AiUsageRecordTimelineBucket[]>()
  for (const bucket of selected) {
    const dateBuckets = selectedByDate.get(bucket.date) ?? []
    dateBuckets.push(bucket)
    selectedByDate.set(bucket.date, dateBuckets)
  }

  const other = ungrouped.flatMap((total): AiUsageRecordTimelineBucket[] => {
    const dateBuckets = selectedByDate.get(total.date) ?? []
    const sum = (read: (bucket: AiUsageRecordTimelineBucket) => number) =>
      dateBuckets.reduce((value, bucket) => value + read(bucket), 0)
    const recordCount = Math.max(0, total.recordCount - sum((bucket) => bucket.recordCount))
    if (recordCount === 0) return []

    return [
      {
        date: total.date,
        costCurrency: total.costCurrency,
        totalCost: Math.max(0, total.totalCost - sum((bucket) => bucket.totalCost)),
        totalTokens: Math.max(0, total.totalTokens - sum((bucket) => bucket.totalTokens)),
        totalNoCacheTokens: Math.max(0, total.totalNoCacheTokens - sum((bucket) => bucket.totalNoCacheTokens)),
        totalCacheReadTokens: Math.max(0, total.totalCacheReadTokens - sum((bucket) => bucket.totalCacheReadTokens)),
        totalCacheWriteTokens: Math.max(0, total.totalCacheWriteTokens - sum((bucket) => bucket.totalCacheWriteTokens)),
        recordCount,
        requestCount: Math.max(0, total.requestCount - sum((bucket) => bucket.requestCount)),
        turnCount: Math.max(0, total.turnCount - sum((bucket) => bucket.turnCount)),
        estimatedRequestCount: Math.max(0, total.estimatedRequestCount - sum((bucket) => bucket.estimatedRequestCount)),
        unpricedRequestCount: Math.max(0, total.unpricedRequestCount - sum((bucket) => bucket.unpricedRequestCount)),
        isOther: true
      }
    ]
  })

  return { buckets: [...selected, ...other], costTotals, dailyCosts }
}

type MessageOwnedStats = Omit<MessageStats, keyof MessageUsageProjection>
type PersistedMessageStats = MessageStats & {
  cost?: unknown
  costCurrency?: unknown
  costSource?: unknown
  costBreakdown?: unknown
  pricingSnapshot?: unknown
}

const MESSAGE_USAGE_PROJECTION_KEY_BY_NAME = {
  inputTokens: 'inputTokens',
  outputTokens: 'outputTokens',
  totalTokens: 'totalTokens',
  inputTokenDetails: 'inputTokenDetails',
  outputTokenDetails: 'outputTokenDetails',
  requestCount: 'requestCount',
  estimatedRequestCount: 'estimatedRequestCount',
  unpricedRequestCount: 'unpricedRequestCount',
  costs: 'costs',
  providerPerformance: 'providerPerformance'
} satisfies { [Key in keyof Required<MessageUsageProjection>]: Key }

const MESSAGE_USAGE_PROJECTION_KEYS = Object.values(MESSAGE_USAGE_PROJECTION_KEY_BY_NAME)
const LEGACY_RECORD_OWNED_KEYS = ['cost', 'costCurrency', 'costSource', 'costBreakdown', 'pricingSnapshot'] as const

function mergeRuntimeSpan(existing: MessageRuntimeSpan, incoming: MessageRuntimeSpan): MessageRuntimeSpan {
  if (existing.kind !== incoming.kind) return existing

  const completedAt =
    existing.completedAt !== undefined && incoming.completedAt !== undefined
      ? Math.max(existing.completedAt, incoming.completedAt)
      : (incoming.completedAt ?? existing.completedAt)

  return {
    ...existing,
    ...incoming,
    startedAt: Math.min(existing.startedAt, incoming.startedAt),
    ...(completedAt !== undefined ? { completedAt } : {})
  }
}

function mergeMessageRuntimeTiming(
  existing: MessageRuntimeTiming | undefined,
  incoming: MessageRuntimeTiming | undefined
): MessageRuntimeTiming | undefined {
  if (!existing) return incoming
  if (!incoming) return existing

  const spans = new Map(existing.spans.map((span) => [span.id, span]))
  for (const span of incoming.spans) {
    const previous = spans.get(span.id)
    spans.set(span.id, previous ? mergeRuntimeSpan(previous, span) : span)
  }

  const completedAt =
    existing.completedAt !== undefined && incoming.completedAt !== undefined
      ? Math.max(existing.completedAt, incoming.completedAt)
      : (incoming.completedAt ?? existing.completedAt)

  return {
    startedAt: Math.min(existing.startedAt, incoming.startedAt),
    ...(completedAt !== undefined ? { completedAt } : {}),
    spans: [...spans.values()].sort(
      (left, right) => left.startedAt - right.startedAt || left.id.localeCompare(right.id)
    )
  }
}

export function mergeMessageRuntimeStats(
  existing: MessageStats | null | undefined,
  incoming: MessageRuntimeStatsInput | null | undefined
): MessageStats | undefined {
  const runtimeTiming = mergeMessageRuntimeTiming(existing?.runtimeTiming, incoming?.runtimeTiming)
  const merged: MessageStats = { ...existing }

  if (runtimeTiming) {
    merged.runtimeTiming = runtimeTiming
    // `runtimeTiming` is the sole timing source for new-format messages.
    delete merged.timeFirstTokenMs
    delete merged.timeCompletionMs
    delete merged.timeThinkingMs
  }
  if (incoming?.contextTokens !== undefined) {
    merged.contextTokens = incoming.contextTokens
  }

  return Object.keys(merged).length > 0 ? merged : undefined
}

export function mergeMessageUsageProjection(
  existing: MessageStats | null | undefined,
  projection: MessageUsageProjection
): MessageStats {
  const persisted: PersistedMessageStats = existing ?? {}
  const messageOwned: PersistedMessageStats = { ...persisted }

  for (const key of MESSAGE_USAGE_PROJECTION_KEYS) delete messageOwned[key]
  for (const key of LEGACY_RECORD_OWNED_KEYS) delete messageOwned[key]

  const normalizedMessageOwned: MessageOwnedStats = messageOwned.runtimeTiming
    ? {
        runtimeTiming: messageOwned.runtimeTiming,
        ...(messageOwned.contextTokens !== undefined ? { contextTokens: messageOwned.contextTokens } : {})
      }
    : messageOwned
  return { ...normalizedMessageOwned, ...projection }
}

function sumOptional(
  rows: readonly AiUsageRecordRow[],
  read: (row: AiUsageRecordRow) => number | null
): number | undefined {
  let sawValue = false
  let total = 0
  for (const row of rows) {
    const value = read(row)
    if (value === null) continue
    sawValue = true
    total += value
  }
  return sawValue ? total : undefined
}

function getMessageUsageProjectionTx(db: DbOrTx, ref: MessageRef): MessageUsageProjection {
  const rows = db
    .select()
    .from(aiUsageRecordTable)
    .where(and(eq(aiUsageRecordTable.messageKind, ref.kind), eq(aiUsageRecordTable.messageId, ref.id)))
    .all()

  const inputTokens = sumOptional(rows, (row) => row.inputTokens)
  const outputTokens = sumOptional(rows, (row) => row.outputTokens)
  const totalTokens = sumOptional(
    rows,
    (row) =>
      row.totalTokens ??
      (row.inputTokens !== null || row.outputTokens !== null ? (row.inputTokens ?? 0) + (row.outputTokens ?? 0) : null)
  )
  const noCacheTokens = sumOptional(rows, (row) => row.noCacheTokens)
  const cacheReadTokens = sumOptional(rows, (row) => row.cacheReadTokens)
  const cacheWriteTokens = sumOptional(rows, (row) => row.cacheWriteTokens)
  const reasoningTokens = sumOptional(rows, (row) => row.reasoningTokens)
  const textTokens = sumOptional(rows, (row) =>
    row.outputTokens !== null ? Math.max(0, row.outputTokens - (row.reasoningTokens ?? 0)) : null
  )
  let measuredOutputTokens = 0
  let generationDurationMs = 0
  let measuredInvocationCount = 0
  const costs = new Map<
    string,
    {
      currency: NonNullable<MessageStats['costs']>[number]['currency']
      amount: number
      providerReportedRequestCount: number
      computedRequestCount: number
    }
  >()

  for (const row of rows) {
    if (row.outputTokens !== null && row.timeCompletionMs !== null && row.timeCompletionMs > 0) {
      const duration =
        row.timeFirstTokenMs !== null && row.timeFirstTokenMs < row.timeCompletionMs
          ? row.timeCompletionMs - row.timeFirstTokenMs
          : row.timeCompletionMs
      if (duration > 0) {
        measuredOutputTokens += row.outputTokens
        generationDurationMs += duration
        measuredInvocationCount += 1
      }
    }

    if (row.cost === null || row.costCurrency === null || row.costSource === null) continue
    const bucket = costs.get(row.costCurrency) ?? {
      currency: row.costCurrency,
      amount: 0,
      providerReportedRequestCount: 0,
      computedRequestCount: 0
    }
    bucket.amount += row.cost
    if (row.costSource === 'provider') bucket.providerReportedRequestCount += row.requestCount
    else bucket.computedRequestCount += row.requestCount
    costs.set(row.costCurrency, bucket)
  }

  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(noCacheTokens !== undefined || cacheReadTokens !== undefined || cacheWriteTokens !== undefined
      ? {
          inputTokenDetails: {
            ...(noCacheTokens !== undefined ? { noCacheTokens } : {}),
            ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
            ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {})
          }
        }
      : {}),
    ...(textTokens !== undefined || reasoningTokens !== undefined
      ? {
          outputTokenDetails: {
            ...(textTokens !== undefined ? { textTokens } : {}),
            ...(reasoningTokens !== undefined ? { reasoningTokens } : {})
          }
        }
      : {}),
    requestCount: rows.reduce((sum, row) => sum + row.requestCount, 0),
    estimatedRequestCount: rows.reduce(
      (sum, row) => sum + (row.recordKind === 'legacy-aggregate' ? row.requestCount : 0),
      0
    ),
    unpricedRequestCount: rows.reduce((sum, row) => sum + (row.cost === null ? row.requestCount : 0), 0),
    costs: [...costs.values()].sort((left, right) => left.currency.localeCompare(right.currency)),
    ...(measuredInvocationCount > 0
      ? {
          providerPerformance: {
            measuredOutputTokens,
            generationDurationMs
          }
        }
      : {})
  }
}

function rebuildMessageUsageProjectionTx(
  db: DbOrTx,
  ref: MessageRef
): { changed: boolean; target: MessageReadModelTarget } | null {
  const projection = getMessageUsageProjectionTx(db, ref)
  if (ref.kind === 'chat') {
    const row = db
      .select({ stats: messageTable.stats, topicId: messageTable.topicId })
      .from(messageTable)
      .where(eq(messageTable.id, ref.id))
      .get()
    if (!row) return null
    const nextStats = mergeMessageUsageProjection(row.stats, projection)
    const changed = !isDeepStrictEqual(row.stats, nextStats)
    if (changed) db.update(messageTable).set({ stats: nextStats }).where(eq(messageTable.id, ref.id)).run()
    return { changed, target: { ...ref, containerId: row.topicId } }
  } else {
    const row = db
      .select({ stats: agentSessionMessageTable.stats, sessionId: agentSessionMessageTable.sessionId })
      .from(agentSessionMessageTable)
      .where(eq(agentSessionMessageTable.id, ref.id))
      .get()
    if (!row) return null
    const nextStats = mergeMessageUsageProjection(row.stats, projection)
    const changed = !isDeepStrictEqual(row.stats, nextStats)
    if (changed) {
      db.update(agentSessionMessageTable)
        .set({ stats: nextStats, updatedAt: agentSessionMessageTable.updatedAt })
        .where(eq(agentSessionMessageTable.id, ref.id))
        .run()
    }
    return { changed, target: { ...ref, containerId: row.sessionId } }
  }
}

const logger = loggerService.withContext('DataApi:AiUsageRecordService')

const AI_USAGE_RECORD_READ_MODEL_CHANGES = [
  { endpoint: '/ai-usage-records', kind: 'membership' },
  { endpoint: '/ai-usage-records/stats' },
  { endpoint: '/ai-usage-records/timeline' }
] satisfies DataApiDataChangeEffect[]

function optionalCount(value: number | undefined, field: string): number | null {
  if (value === undefined) return null
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${field} must be a nonnegative safe integer`)
  }
  return value
}

function requiredCount(value: number, field: string): number {
  const validated = optionalCount(value, field)
  if (validated === null) throw new Error(`${field} is required`)
  if (validated === 0) throw new Error(`${field} must be positive`)
  return validated
}

function requiredTimestamp(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${field} must be a nonnegative safe integer`)
  }
  return value
}

function requiredAmount(value: number, field: string): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`${field} must be a nonnegative finite number`)
  }
  return value
}

function validatedBreakdown(breakdown: AiUsageCostBreakdown | undefined, field: string): AiUsageCostBreakdown | null {
  if (!breakdown) return null
  for (const [bucket, value] of Object.entries(breakdown)) {
    requiredAmount(value, `${field}.${bucket}`)
  }
  return { ...breakdown }
}

function computedCost(
  input: RecordAiInvocationInput,
  pricing: AiUsagePricingSnapshot | null
): { amount: number; breakdown: AiUsageCostBreakdown } | undefined {
  if (!pricing) return undefined

  if (input.localEstimate !== undefined) return input.localEstimate ?? undefined
  if (input.modality === 'image') {
    if (!pricing.perImage || pricing.perImage.unit !== 'image' || input.imageCount === undefined) return undefined
    const amount = input.imageCount * pricing.perImage.price
    return { amount, breakdown: { image: amount } }
  }
  if (input.modality === 'rerank') return undefined

  const usage = input.usage
  if (!usage) return undefined
  const cacheWriteBillableTokens = pricing.billing?.source === 'cherryin' ? usage.cacheWriteBillableTokens : undefined
  if (
    pricing.billing?.source === 'cherryin' &&
    (usage.cacheWriteTokens ?? 0) > 0 &&
    cacheWriteBillableTokens === undefined
  ) {
    return undefined
  }
  const computed = computeLanguageCost(
    {
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      inputTokenDetails: {
        noCacheTokens: usage.noCacheTokens,
        cacheReadTokens: usage.cacheReadTokens,
        cacheWriteTokens: usage.cacheWriteTokens,
        cacheWriteBillableTokens
      }
    },
    pricing
  )
  return computed ? { amount: computed.cost, breakdown: computed.breakdown } : undefined
}

function completeProviderBreakdown(
  amount: number,
  breakdown: AiUsageCostBreakdown | undefined
): AiUsageCostBreakdown | null {
  if (!breakdown) return null
  const values = Object.values(breakdown)
  if (values.length === 0 || values.some((value) => !Number.isFinite(value) || value < 0)) return null
  const sum = values.reduce((total, value) => total + value, 0)
  return Math.abs(sum - amount) <= Math.max(1e-9, Math.abs(amount) * 1e-9) ? { ...breakdown } : null
}

function invocationToRow(input: RecordAiInvocationInput): InsertAiUsageRecordRow {
  const { context, usage, metrics } = input
  const completedAt = requiredTimestamp(input.completedAt, 'completedAt')
  const pricingSnapshot = settleCherryInPricingSnapshot(context.pricingSnapshot, context.modelId, completedAt)
  const providerCost =
    context.trustProviderReportedCost &&
    input.providerCost &&
    Number.isFinite(input.providerCost.amount) &&
    input.providerCost.amount >= 0
      ? input.providerCost
      : undefined
  const localCost = providerCost ? undefined : computedCost(input, pricingSnapshot)
  const cost = providerCost?.amount ?? localCost?.amount
  const credential = context.credentialReceipt

  return {
    requestId: input.requestId,
    recordKind: 'invocation',
    requestCount: 1,
    messageKind: context.messageRef?.kind ?? null,
    messageId: context.messageRef?.id ?? null,
    providerId: context.providerId,
    providerName: context.providerName,
    modelId: context.modelId,
    modelName: context.modelName,
    sourceType: context.source?.type ?? null,
    sourceId: context.source?.id ?? null,
    sourceName: context.source?.name ?? null,
    sourceIcon: context.source?.icon ?? null,
    modality: input.modality,
    apiKeyId: credential.attribution === 'explicit' || credential.attribution === 'matched' ? credential.id : null,
    apiKeyLabel:
      credential.attribution === 'explicit' || credential.attribution === 'matched' ? (credential.label ?? null) : null,
    apiKeyMasked:
      credential.attribution === 'explicit' || credential.attribution === 'matched' ? credential.masked : null,
    apiKeyAttribution: credential.attribution,
    authMethod: credential.attribution === 'auth' ? credential.method : null,
    inputTokens: optionalCount(usage?.inputTokens, 'inputTokens'),
    outputTokens: optionalCount(usage?.outputTokens, 'outputTokens'),
    totalTokens: optionalCount(usage?.totalTokens, 'totalTokens'),
    reasoningTokens: optionalCount(usage?.reasoningTokens, 'reasoningTokens'),
    noCacheTokens: optionalCount(usage?.noCacheTokens, 'noCacheTokens'),
    cacheReadTokens: optionalCount(usage?.cacheReadTokens, 'cacheReadTokens'),
    cacheWriteTokens: optionalCount(usage?.cacheWriteTokens, 'cacheWriteTokens'),
    imageCount: input.modality === 'image' ? optionalCount(input.imageCount ?? 0, 'imageCount') : null,
    cost: cost ?? null,
    costCurrency: providerCost?.currency ?? (localCost ? pricingSnapshot?.currency : null) ?? null,
    costSource: providerCost ? 'provider' : localCost ? 'computed' : null,
    costBreakdown: providerCost
      ? completeProviderBreakdown(providerCost.amount, providerCost.breakdown)
      : (localCost?.breakdown ?? null),
    pricingSnapshot,
    timeFirstTokenMs: optionalCount(metrics?.timeFirstTokenMs, 'timeFirstTokenMs'),
    timeCompletionMs: optionalCount(metrics?.timeCompletionMs, 'timeCompletionMs'),
    timeThinkingMs: optionalCount(metrics?.timeThinkingMs, 'timeThinkingMs'),
    createdAt: completedAt
  }
}

function legacyToRow(input: LegacyAggregateInput): InsertAiUsageRecordRow {
  const legacyCost = input.cost
    ? {
        amount: requiredAmount(input.cost.amount, 'cost.amount'),
        currency: input.cost.currency,
        source: input.cost.source,
        breakdown: validatedBreakdown(input.cost.breakdown, 'cost.breakdown'),
        // oxlint-disable-next-line no-restricted-globals -- Persist one invocation pricing snapshot independently of caller-owned pricing tiers.
        pricingSnapshot: input.cost.pricingSnapshot ? structuredClone(input.cost.pricingSnapshot) : null
      }
    : null

  return {
    requestId: input.requestId,
    recordKind: 'legacy-aggregate',
    requestCount: requiredCount(input.requestCount, 'requestCount'),
    messageKind: input.messageRef.kind,
    messageId: input.messageRef.id,
    providerId: input.providerId ?? null,
    providerName: input.providerName ?? null,
    modelId: input.modelId ?? null,
    modelName: input.modelName ?? null,
    sourceType: input.source?.type ?? null,
    sourceId: input.source?.id ?? null,
    sourceName: input.source?.name ?? null,
    sourceIcon: input.source?.icon ?? null,
    modality: input.modality ?? 'language',
    apiKeyId: null,
    apiKeyLabel: null,
    apiKeyMasked: null,
    apiKeyAttribution: 'unknown',
    authMethod: null,
    inputTokens: optionalCount(input.usage?.inputTokens, 'inputTokens'),
    outputTokens: optionalCount(input.usage?.outputTokens, 'outputTokens'),
    totalTokens: optionalCount(input.usage?.totalTokens, 'totalTokens'),
    reasoningTokens: optionalCount(input.usage?.reasoningTokens, 'reasoningTokens'),
    noCacheTokens: optionalCount(input.usage?.noCacheTokens, 'noCacheTokens'),
    cacheReadTokens: optionalCount(input.usage?.cacheReadTokens, 'cacheReadTokens'),
    cacheWriteTokens: optionalCount(input.usage?.cacheWriteTokens, 'cacheWriteTokens'),
    imageCount: input.modality === 'image' ? 0 : null,
    cost: legacyCost?.amount ?? null,
    costCurrency: legacyCost?.currency ?? null,
    costSource: legacyCost?.source ?? null,
    costBreakdown: legacyCost?.breakdown ?? null,
    pricingSnapshot: legacyCost?.pricingSnapshot ?? null,
    timeFirstTokenMs: null,
    timeCompletionMs: null,
    timeThinkingMs: null,
    createdAt: requiredTimestamp(input.createdAt, 'createdAt')
  }
}

function comparableRow(row: InsertAiUsageRecordRow): Omit<InsertAiUsageRecordRow, 'id'> {
  const comparable = { ...row }
  delete comparable.id
  return comparable
}

function insertRowsTx(
  db: DbOrTx,
  rows: readonly InsertAiUsageRecordRow[],
  warnOnConflict: boolean
): { inserted: number; affectedMessages: MessageReadModelTarget[] } {
  let inserted = 0
  const affectedMessages = new Map<string, MessageRef>()
  for (const row of rows) {
    if (row.messageKind && row.messageId) {
      const ref = { kind: row.messageKind, id: row.messageId }
      affectedMessages.set(`${ref.kind}:${ref.id}`, ref)
    }
    const result = db.insert(aiUsageRecordTable).values(row).onConflictDoNothing().run()
    if (result.changes === 0) {
      if (warnOnConflict) {
        const existing = db
          .select()
          .from(aiUsageRecordTable)
          .where(eq(aiUsageRecordTable.requestId, row.requestId))
          .get()
        if (existing && !isDeepStrictEqual(comparableRow(existing), comparableRow(row))) {
          logger.warn('duplicate requestId has a different immutable payload', { requestId: row.requestId })
        }
      }
      continue
    }
    inserted += 1
  }

  const affectedReadModels = [...affectedMessages.values()].flatMap((ref) => {
    const rebuilt = rebuildMessageUsageProjectionTx(db, ref)
    return rebuilt ? [rebuilt.target] : []
  })
  return { inserted, affectedMessages: affectedReadModels }
}

function messageReadModelEffects(refs: readonly MessageReadModelTarget[]): DataApiDataChangeEffect[] {
  const chatIds = refs.filter((ref) => ref.kind === 'chat').map((ref) => ref.id)
  const agentIds = refs.filter((ref) => ref.kind === 'agent-session').map((ref) => ref.id)
  const chatIdsByTopic = new Map<string, string[]>()
  const agentIdsBySession = new Map<string, string[]>()
  for (const ref of refs) {
    const idsByContainer = ref.kind === 'chat' ? chatIdsByTopic : agentIdsBySession
    const ids = idsByContainer.get(ref.containerId) ?? []
    ids.push(ref.id)
    idsByContainer.set(ref.containerId, ids)
  }
  return [
    ...[...chatIdsByTopic].map(
      ([topicId, entityIds]) =>
        ({
          endpoint: '/topics/:topicId/messages',
          kind: 'projection',
          routeParams: { topicId },
          entityIds
        }) as const
    ),
    ...(chatIds.length > 0 ? [{ endpoint: '/messages/:id', entityIds: chatIds } as const] : []),
    ...[...agentIdsBySession].map(
      ([sessionId, entityIds]) =>
        ({
          endpoint: '/agent-sessions/:sessionId/messages',
          kind: 'projection',
          routeParams: { sessionId },
          entityIds
        }) as const
    ),
    ...[...agentIdsBySession.keys()].map(
      (sessionId) =>
        ({
          endpoint: '/agent-sessions/:sessionId/stats',
          routeParams: { sessionId }
        }) as const
    ),
    ...(agentIds.length > 0
      ? [{ endpoint: '/agent-sessions/:sessionId/messages/:messageId', entityIds: agentIds } as const]
      : [])
  ]
}

export class AiUsageRecordService {
  readonly listLocalUsage = listLocalAgentUsage
  readonly localUsageSummary = getLocalAgentUsageSummary
  private readonly invocationsRecorded = new Emitter<void>()
  readonly onInvocationsRecorded = this.invocationsRecorded.event

  associateInvocation(requestId: string, messageId: string): void {
    try {
      const result = application.get('DbService').withWriteTx((tx) => {
        const row = tx.select().from(aiUsageRecordTable).where(eq(aiUsageRecordTable.requestId, requestId)).get()
        if (!row) return
        if (row.messageId) {
          if (row.messageKind !== 'agent-session' || row.messageId !== messageId)
            throw new Error('Provider invocation already belongs to another message')
          return
        }
        tx.update(aiUsageRecordTable)
          .set({ messageKind: 'agent-session', messageId })
          .where(eq(aiUsageRecordTable.id, row.id))
          .run()
        return { target: rebuildMessageUsageProjectionTx(tx, { kind: 'agent-session', id: messageId })?.target }
      })
      if (!result) return
      notifyDataApiDataChange([
        ...AI_USAGE_RECORD_READ_MODEL_CHANGES,
        ...messageReadModelEffects(result.target ? [result.target] : [])
      ])
    } catch (error) {
      logger.error('associateInvocation failed', error as Error, { requestId, messageId })
    }
  }

  recordInvocation(input: RecordAiInvocationInput): void {
    this.recordInvocations([input])
  }

  recordInvocations(inputs: readonly RecordAiInvocationInput[]): void {
    if (inputs.length === 0) return
    try {
      const result = application
        .get('DbService')
        .withWriteTx((tx) => insertRowsTx(tx, inputs.map(invocationToRow), true))
      if (result.inserted === 0) return
      notifyDataApiDataChange([
        ...AI_USAGE_RECORD_READ_MODEL_CHANGES,
        ...messageReadModelEffects(result.affectedMessages)
      ])
      this.invocationsRecorded.fire()
    } catch (err) {
      logger.error('recordInvocations failed', err as Error, { requestIds: inputs.map((input) => input.requestId) })
    }
  }

  getMessageUsageProjection(ref: MessageRef): MessageUsageProjection {
    return getMessageUsageProjectionTx(application.get('DbService').getDb(), ref)
  }

  refreshMessageProjection(ref: MessageRef, { publishDataChange = true } = {}): void {
    try {
      const rebuilt = application.get('DbService').withWriteTx((tx) => rebuildMessageUsageProjectionTx(tx, ref))
      if (publishDataChange && rebuilt?.changed) notifyDataApiDataChange(messageReadModelEffects([rebuilt.target]))
    } catch (err) {
      logger.error('refreshMessageProjection failed', err as Error, ref)
    }
  }

  recordLegacyAggregatesTx(db: DbOrTx, inputs: readonly LegacyAggregateInput[]): number {
    return insertRowsTx(db, inputs.map(legacyToRow), false).inserted
  }

  list(query: AiUsageRecordListServiceQuery): AiUsageRecordListResponse {
    return listAiUsageRecords(query)
  }

  stats(query: AiUsageRecordStatsServiceQuery): AiUsageRecordStatsResponse {
    return getAiUsageRecordStats(query)
  }

  /** Tokens used in `range`, optionally only those attributed to one Assistant / Agent / mini app. */
  totalTokens(range: { from: number; to: number }, source?: { type: AiUsageRecordSourceType; id: string }): number {
    const sourceConditions = source
      ? [eq(aiUsageRecordTable.sourceType, source.type), eq(aiUsageRecordTable.sourceId, source.id)]
      : []
    const [row] = application
      .get('DbService')
      .getDb()
      .select({ totalTokens: totalTokensSum() })
      .from(aiUsageRecordTable)
      .where(and(...sourceConditions, ...rangeConditions(range)))
      .all()
    return row.totalTokens
  }

  timeline(query: AiUsageRecordTimelineServiceQuery): AiUsageRecordTimelineResponse {
    return getAiUsageRecordTimeline(query)
  }

  getAgentSessionStats(sessionId: string): AgentSessionStats {
    const db = application.get('DbService').getDb()
    const providerRow = db.get<{
      invocation_count: number
      total_input_tokens: number
      total_output_tokens: number
      input_measurements: number
      output_measurements: number
      cache_read_measurements: number
      cache_write_measurements: number
      cache_read_tokens: number
      cache_write_tokens: number
      no_cache_tokens: number
      measured_output_tokens: number
      generation_duration_ms: number
      total_ttft_ms: number
      ttft_invocation_count: number
    }>(sql`
      SELECT
        COALESCE(SUM(r.request_count), 0) AS invocation_count,
        COALESCE(SUM(COALESCE(r.input_tokens, 0)), 0) AS total_input_tokens,
        COALESCE(SUM(COALESCE(r.output_tokens, 0)), 0) AS total_output_tokens,
        COALESCE(SUM(CASE WHEN r.input_tokens IS NOT NULL THEN r.request_count ELSE 0 END), 0) AS input_measurements,
        COALESCE(SUM(CASE WHEN r.output_tokens IS NOT NULL THEN r.request_count ELSE 0 END), 0) AS output_measurements,
        COALESCE(SUM(CASE WHEN r.cache_read_tokens IS NOT NULL THEN r.request_count ELSE 0 END), 0) AS cache_read_measurements,
        COALESCE(SUM(CASE WHEN r.cache_write_tokens IS NOT NULL THEN r.request_count ELSE 0 END), 0) AS cache_write_measurements,
        COALESCE(SUM(COALESCE(r.cache_read_tokens, 0)), 0) AS cache_read_tokens,
        COALESCE(SUM(COALESCE(r.cache_write_tokens, 0)), 0) AS cache_write_tokens,
        COALESCE(SUM(
          CASE
            WHEN r.no_cache_tokens IS NOT NULL THEN r.no_cache_tokens
            WHEN r.cache_read_tokens IS NOT NULL OR r.cache_write_tokens IS NOT NULL
              THEN MAX(
                0,
                COALESCE(r.input_tokens, 0)
                - COALESCE(r.cache_read_tokens, 0)
                - COALESCE(r.cache_write_tokens, 0)
              )
            ELSE 0
          END
        ), 0) AS no_cache_tokens,
        COALESCE(SUM(
          CASE
            WHEN r.output_tokens IS NOT NULL
              AND r.time_completion_ms IS NOT NULL
              AND r.time_completion_ms > 0
              AND (
                CASE
                  WHEN r.time_first_token_ms IS NOT NULL AND r.time_first_token_ms < r.time_completion_ms
                    THEN r.time_completion_ms - r.time_first_token_ms
                  ELSE r.time_completion_ms
                END
              ) > 0
              THEN r.output_tokens
            ELSE 0
          END
        ), 0) AS measured_output_tokens,
        COALESCE(SUM(
          CASE
            WHEN r.output_tokens IS NOT NULL
              AND r.time_completion_ms IS NOT NULL
              AND r.time_completion_ms > 0
              AND (
                CASE
                  WHEN r.time_first_token_ms IS NOT NULL AND r.time_first_token_ms < r.time_completion_ms
                    THEN r.time_completion_ms - r.time_first_token_ms
                  ELSE r.time_completion_ms
                END
              ) > 0
              THEN (
                CASE
                  WHEN r.time_first_token_ms IS NOT NULL AND r.time_first_token_ms < r.time_completion_ms
                    THEN r.time_completion_ms - r.time_first_token_ms
                  ELSE r.time_completion_ms
                END
              )
            ELSE 0
          END
        ), 0) AS generation_duration_ms,
        COALESCE(SUM(CASE WHEN r.time_first_token_ms IS NOT NULL THEN r.time_first_token_ms ELSE 0 END), 0) AS total_ttft_ms,
        COUNT(r.time_first_token_ms) AS ttft_invocation_count
      FROM agent_session_message m
      CROSS JOIN ai_usage_record r
      WHERE m.session_id = ${sessionId}
        AND r.message_kind = 'agent-session'
        AND r.message_id = m.id
    `)

    // CROSS JOIN locks agent_session_message as the outer loop so SQLite scans only this session
    // instead of every agent-session row in ai_usage_record when ANALYZE stats are absent.
    const latestTtftRow = db.get<{ latest_ttft_ms: number | null }>(sql`
      SELECT r.time_first_token_ms AS latest_ttft_ms
      FROM agent_session_message m
      CROSS JOIN ai_usage_record r
      WHERE m.session_id = ${sessionId}
        AND r.message_kind = 'agent-session'
        AND r.message_id = m.id
        AND r.time_first_token_ms IS NOT NULL
      ORDER BY r.created_at DESC, r.id DESC
      LIMIT 1
    `)

    const localRow = db.get<{
      turn_count: number
      total_input_tokens: number
      total_output_tokens: number
      input_measurements: number
      output_measurements: number
      cache_read_measurements: number
      cache_write_measurements: number
      cache_read_tokens: number
      cache_write_tokens: number
      no_cache_tokens: number
    }>(sql`
      SELECT
        COUNT(*) AS turn_count,
        COALESCE(SUM(${localTurnUsageInputTokensSql(sql`m.data`, false)}), 0) AS total_input_tokens,
        COALESCE(SUM(
          CASE WHEN json_extract(m.data, '$.localTurnUsage.usage.inputTokens') IS NOT NULL THEN 1 ELSE 0 END
        ), 0) AS input_measurements,
        COALESCE(SUM(
          CASE WHEN json_extract(m.data, '$.localTurnUsage.usage.outputTokens') IS NOT NULL THEN 1 ELSE 0 END
        ), 0) AS output_measurements,
        COALESCE(SUM(COALESCE(CAST(json_extract(m.data, '$.localTurnUsage.usage.outputTokens') AS INTEGER), 0)), 0) AS total_output_tokens,
        COALESCE(SUM(
          CASE WHEN json_extract(m.data, '$.localTurnUsage.usage.cacheReadTokens') IS NOT NULL THEN 1 ELSE 0 END
        ), 0) AS cache_read_measurements,
        COALESCE(SUM(
          CASE WHEN json_extract(m.data, '$.localTurnUsage.usage.cacheWriteTokens') IS NOT NULL THEN 1 ELSE 0 END
        ), 0) AS cache_write_measurements,
        COALESCE(SUM(COALESCE(CAST(json_extract(m.data, '$.localTurnUsage.usage.cacheReadTokens') AS INTEGER), 0)), 0) AS cache_read_tokens,
        COALESCE(SUM(COALESCE(CAST(json_extract(m.data, '$.localTurnUsage.usage.cacheWriteTokens') AS INTEGER), 0)), 0) AS cache_write_tokens,
        COALESCE(SUM(${localTurnUsageNoCacheTokensSql(sql`m.data`, false)}), 0) AS no_cache_tokens
      FROM agent_session_message m
      WHERE m.session_id = ${sessionId}
        AND json_valid(m.data)
        AND json_type(m.data, '$.localTurnUsage') = 'object'
        AND COALESCE(json_extract(m.data, '$.localTurnUsage.correlation'), 'unknown') != 'gateway'
        AND NOT EXISTS (
          SELECT 1
          FROM ai_usage_record r
          WHERE r.message_kind = 'agent-session'
            AND r.message_id = m.id
        )
    `)

    // Both counts are session-scoped: the message count pins the session index explicitly so the
    // planner cannot choose the status index and walk every session's successful messages, and the tool
    // count reads the persisted part rows the writer actually stores.
    const turnRow = db.get<{ turn_count: number }>(sql`
      SELECT COUNT(*) AS turn_count
      FROM agent_session_message m INDEXED BY agent_session_message_session_id_uniq
      WHERE m.session_id = ${sessionId}
        AND m.role = 'assistant'
        AND m.status = 'success'
    `)
    const toolStepRow = db.get<{ tool_step_count: number }>(sql`
      SELECT COUNT(*) AS tool_step_count
      FROM agent_session_message_part p
      JOIN agent_session_message m ON m.id = p.message_id
      WHERE p.session_id = ${sessionId}
        AND m.role = 'assistant'
        AND m.status = 'success'
        AND (p.type = 'dynamic-tool' OR p.type LIKE 'tool-%')
    `)

    // Coverage is decided per completed message rather than by comparing invocation and turn totals: a
    // forked or copied turn carries no usage of its own, and one turn can hold several invocations.
    const coverageRow = db.get<{ usage_message_count: number; covered_messages: number }>(sql`
      SELECT COUNT(*) AS usage_message_count, COALESCE(SUM(covered), 0) AS covered_messages
      FROM (
        SELECT
          CASE
            WHEN EXISTS (
              SELECT 1
              FROM ai_usage_record r
              WHERE r.message_kind = 'agent-session'
                AND r.message_id = m.id
            ) THEN
              CASE
                WHEN EXISTS (
                  SELECT 1
                  FROM ai_usage_record r
                  WHERE r.message_kind = 'agent-session'
                    AND r.message_id = m.id
                    AND (r.cache_read_tokens IS NULL OR r.cache_write_tokens IS NULL)
                ) THEN 0
                ELSE 1
              END
            WHEN json_valid(m.data)
              AND json_type(m.data, '$.localTurnUsage') = 'object'
              AND COALESCE(json_extract(m.data, '$.localTurnUsage.correlation'), 'unknown') != 'gateway'
              AND json_extract(m.data, '$.localTurnUsage.usage.cacheReadTokens') IS NOT NULL
              AND json_extract(m.data, '$.localTurnUsage.usage.cacheWriteTokens') IS NOT NULL THEN 1
            ELSE 0
          END AS covered
        FROM agent_session_message m INDEXED BY agent_session_message_session_id_uniq
        WHERE m.session_id = ${sessionId}
          AND m.role = 'assistant'
          -- A paused or cancelled turn whose usage records still feed the aggregates counts here too,
          -- otherwise a recorded-but-uncovered turn would leave the hit rate looking complete.
          AND (
            m.status = 'success'
            OR EXISTS (
              SELECT 1
              FROM ai_usage_record r
              WHERE r.message_kind = 'agent-session'
                AND r.message_id = m.id
            )
            -- A paused non-gateway local turn keeps its usage in the message itself, so the
            -- aggregate bills its tokens while no usage record exists for it: the same eligibility
            -- test the local aggregate uses has to admit it here.
            OR (
              json_valid(m.data)
              AND json_type(m.data, '$.localTurnUsage') = 'object'
              AND COALESCE(json_extract(m.data, '$.localTurnUsage.correlation'), 'unknown') != 'gateway'
            )
          )
      )
    `)

    const invocationCount = (providerRow?.invocation_count ?? 0) + (localRow?.turn_count ?? 0)
    const turnCount = turnRow?.turn_count ?? 0
    const toolStepCount = toolStepRow?.tool_step_count ?? 0
    if (invocationCount === 0 && turnCount === 0) return EMPTY_AGENT_SESSION_STATS

    const cacheReadTokens = (providerRow?.cache_read_tokens ?? 0) + (localRow?.cache_read_tokens ?? 0)
    const cacheWriteTokens = (providerRow?.cache_write_tokens ?? 0) + (localRow?.cache_write_tokens ?? 0)
    // A bucket nobody reported stays unavailable instead of reading as a measured zero.
    const cacheReadMeasurementCount =
      (providerRow?.cache_read_measurements ?? 0) + (localRow?.cache_read_measurements ?? 0)
    const cacheWriteMeasurementCount =
      (providerRow?.cache_write_measurements ?? 0) + (localRow?.cache_write_measurements ?? 0)
    const noCacheTokens = (providerRow?.no_cache_tokens ?? 0) + (localRow?.no_cache_tokens ?? 0)
    const observableCacheTokens = noCacheTokens + cacheReadTokens + cacheWriteTokens
    const cacheHitRate = observableCacheTokens > 0 ? cacheReadTokens / observableCacheTokens : null

    const measuredOutputTokens = providerRow?.measured_output_tokens ?? 0
    const generationDurationMs = providerRow?.generation_duration_ms ?? 0
    const tokensPerSecond =
      measuredOutputTokens > 0 && generationDurationMs > 0 ? measuredOutputTokens / (generationDurationMs / 1000) : null

    // A hit rate is only meaningful when every usage-bearing message reported both buckets, so a turn
    // copied in from a fork, or a paused turn whose usage still counts, keeps the rate suppressed.
    const usageMessageCount = coverageRow?.usage_message_count ?? 0
    const cacheCoveredMessageCount = Math.min(coverageRow?.covered_messages ?? 0, usageMessageCount)
    const cacheCoverageComplete = usageMessageCount > 0 && cacheCoveredMessageCount >= usageMessageCount
    // A missing measurement stays unavailable instead of becoming an observed zero, and the counts let
    // the reader tell a complete total from a partial one.
    const inputMeasurementCount = (providerRow?.input_measurements ?? 0) + (localRow?.input_measurements ?? 0)
    const outputMeasurementCount = (providerRow?.output_measurements ?? 0) + (localRow?.output_measurements ?? 0)
    const totalInputTokens =
      inputMeasurementCount > 0 ? (providerRow?.total_input_tokens ?? 0) + (localRow?.total_input_tokens ?? 0) : null
    const totalOutputTokens =
      outputMeasurementCount > 0 ? (providerRow?.total_output_tokens ?? 0) + (localRow?.total_output_tokens ?? 0) : null

    const ttftInvocationCount = providerRow?.ttft_invocation_count ?? 0
    const avgTimeFirstTokenMs =
      ttftInvocationCount > 0 ? Math.round((providerRow?.total_ttft_ms ?? 0) / ttftInvocationCount) : null
    const latestTimeFirstTokenMs = latestTtftRow?.latest_ttft_ms ?? null

    return {
      invocationCount,
      turnCount,
      toolStepCount,
      totalInputTokens,
      totalOutputTokens,
      inputMeasurementCount,
      outputMeasurementCount,
      usageMessageCount,
      cacheCoveredMessageCount,
      cacheReadMeasurementCount,
      cacheWriteMeasurementCount,
      cacheCoverageComplete,
      cacheHitRate,
      cacheReadTokens,
      cacheWriteTokens,
      noCacheTokens,
      tokensPerSecond,
      measuredOutputTokens,
      generationDurationMs,
      avgTimeFirstTokenMs,
      latestTimeFirstTokenMs,
      ttftInvocationCount
    }
  }
}

export const aiUsageRecordService = new AiUsageRecordService()
