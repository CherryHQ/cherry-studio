import { and, asc, between, countDistinct, desc, eq, gte, inArray, like, lt, type SQL, sql } from 'drizzle-orm'
import { chunk } from 'es-toolkit'

import { application } from '@application'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import { agentTable } from '@data/db/schemas/agent'
import { agentProviderBindingTable, agentProviderTable, localRuntimeTable } from '@data/db/schemas/agentProvider'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentAvatarFileRefTable } from '@data/db/schemas/fileRelations'
import {
  type InsertRedactionValueHitRow,
  redactionRequestAuditTable,
  type RedactionRequestAuditRow,
  redactionValueHitTable
} from '@data/db/schemas/redactionAudit'
import { loggerService } from '@logger'
import { extractAgentSessionId, isAgentSessionTopic } from '@shared/ai/agentSessionTopic'
import { usesLocalRuntimeDefaultAvatar } from '@shared/ai/localAgent'
import { getLocalAgentPreset } from '@shared/data/presets/localAgents'
import type { AgentType } from '@shared/data/types/agent'
import { DEFAULT_REDACTION_SETTINGS, RedactionDegradedReasonSchema } from '@shared/data/types/redaction'
import type {
  RedactionAuditRecord,
  RedactionAuditStatus,
  RedactionCategory,
  RedactionDegradedReason,
  RedactionDistinctValueItem,
  RedactionFlowEdge,
  RedactionLayer,
  RedactionOverviewStats,
  RedactionRequestSourceType,
  RedactionRetentionDays,
  RedactionSourceSummary,
  RedactionTimelineBucket,
  RedactionValueHitRecord
} from '@shared/data/types/redaction'
import { DEFAULT_CHERRY_IP_OUTFIT, deriveCherryIpAvatar, tagCherryIpAvatar } from '@shared/utils/cherryIpAvatar'

import { maskValuePreview } from './redactionPreview'
import { decryptRedactionOriginal, encryptRedactionOriginal } from './redactionValueCrypto'
import { keysetOrdering } from './utils/keysetCursor'

const logger = loggerService.withContext('RedactionAuditService')
const DAY_MS = 24 * 60 * 60 * 1000
let auditGeneration = 0

export interface RecordRedactionHitInput {
  valueHash: string
  original: string
  placeholder: string
  layer: RedactionLayer
  category: RedactionCategory
  occurrences: number
  restoredOccurrences: number
}

export interface RecordRedactionRequestInput {
  requestId: string
  sessionId: string
  sourceType: RedactionRequestSourceType
  sourceName: string
  sourceAgentId?: string | null
  providerId: string
  providerName: string
  modelId: string
  status: RedactionAuditStatus
  degradedReason?: RedactionDegradedReason | null
  restoredCount?: number
  unrestoredCount?: number
  hits: RecordRedactionHitInput[]
  createdAt?: number
}

export interface RedactionQueryFilter {
  days?: RedactionRetentionDays
  layer?: RedactionLayer
  sourceType?: RedactionRequestSourceType
  providerId?: string
  limit?: number
  offset?: number
}

const UNTOUCHED_DEFAULT_AGENT_AVATAR = tagCherryIpAvatar(DEFAULT_CHERRY_IP_OUTFIT)

export interface AgentSourceAttribution {
  agentId: string
  name: string
  agentType: string
  presetId?: string
  avatar?: string
}

function resolveAgentAvatar(agentId: string, configuration: unknown, avatarFileId?: string | null): string | undefined {
  if (avatarFileId) {
    try {
      const uploadedUrl = application.get('FileManager').getUrl(avatarFileId)
      if (uploadedUrl) return uploadedUrl
    } catch {
      // Fall back to stored emoji or derived avatar when FileManager is unavailable.
    }
  }
  const config = configuration && typeof configuration === 'object' ? (configuration as Record<string, unknown>) : null
  const stored = typeof config?.avatar === 'string' ? config.avatar.trim() : ''
  const isBuiltin = Boolean(config?.builtin_role)
  const untouched = !stored || stored === UNTOUCHED_DEFAULT_AGENT_AVATAR
  if (untouched && !isBuiltin) return deriveCherryIpAvatar(agentId)
  return stored || undefined
}

function normalizeAgentSessionId(sessionId: string): string {
  return isAgentSessionTopic(sessionId) ? extractAgentSessionId(sessionId) : sessionId
}

// Older audit rows can contain exception messages. Keep them out of all DataApi responses.
const storedReason = RedactionDegradedReasonSchema.nullable().catch('scan_failed')

function toAuditRecord(row: RedactionRequestAuditRow): RedactionAuditRecord {
  return {
    id: row.id,
    requestId: row.requestId,
    sessionId: row.sessionId,
    sourceType: row.sourceType,
    sourceName: row.sourceName,
    ...(row.sourceAgentId ? { sourceAgentId: row.sourceAgentId } : {}),
    providerId: row.providerId,
    providerName: row.providerName,
    modelId: row.modelId,
    status: row.status,
    degradedReason: storedReason.parse(row.degradedReason),
    redactedCount: row.redactedCount,
    distinctValueCount: row.distinctValueCount,
    restoredCount: row.restoredCount,
    unrestoredCount: row.unrestoredCount,
    secretHits: row.secretHits,
    ruleHits: row.ruleHits,
    localModelHits: row.localModelHits,
    createdAt: row.createdAt
  }
}

function resolveAgentSourceAttributionByAgentIds(
  agentIds: readonly (string | null | undefined)[]
): Map<string, AgentSourceAttribution> {
  const uniqueIds = [...new Set(agentIds.filter((id): id is string => typeof id === 'string' && id.length > 0))]
  const result = new Map<string, AgentSourceAttribution>()
  if (uniqueIds.length === 0) return result

  const db = application.get('DbService').getDb()
  for (const batch of chunk(uniqueIds, SEARCH_BATCH_SIZE)) {
    const rows = db
      .select({
        agentId: agentTable.id,
        name: agentTable.name,
        agentType: agentTable.type,
        configuration: agentTable.configuration,
        presetId: agentProviderTable.presetId,
        avatarFileId: agentAvatarFileRefTable.fileEntryId
      })
      .from(agentTable)
      .leftJoin(agentProviderBindingTable, eq(agentProviderBindingTable.agentId, agentTable.id))
      .leftJoin(localRuntimeTable, eq(localRuntimeTable.id, agentProviderBindingTable.runtimeId))
      .leftJoin(agentProviderTable, eq(agentProviderTable.id, localRuntimeTable.currentProviderId))
      .leftJoin(agentAvatarFileRefTable, eq(agentAvatarFileRefTable.sourceId, agentTable.id))
      .where(inArray(agentTable.id, batch))
      .all()

    for (const row of rows) {
      const config = row.configuration && typeof row.configuration === 'object' ? row.configuration : null
      result.set(row.agentId, {
        agentId: row.agentId,
        name: row.name,
        agentType: row.agentType,
        ...(row.presetId ? { presetId: row.presetId } : {}),
        ...(!usesLocalRuntimeDefaultAvatar({
          type: row.agentType as AgentType,
          avatarFileId: row.avatarFileId,
          configuration: config as { avatar?: string } | null
        })
          ? { avatar: resolveAgentAvatar(row.agentId, row.configuration, row.avatarFileId) }
          : {})
      })
    }
  }

  return result
}

function enrichAuditRecords(rows: readonly RedactionRequestAuditRow[]): RedactionAuditRecord[] {
  const agentIds = rows.filter((row) => row.sourceType === 'agent' && row.sourceAgentId).map((row) => row.sourceAgentId)
  const attributions = resolveAgentSourceAttributionByAgentIds(agentIds)
  return rows.map((row) => {
    const record = toAuditRecord(row)
    if (row.sourceType !== 'agent' || !row.sourceAgentId) return record
    const info = attributions.get(row.sourceAgentId)
    if (!info) return record
    const resolvedName = info.name.trim() || row.sourceName
    return {
      ...record,
      sourceName: resolvedName,
      sourceAgentId: info.agentId,
      sourceAgentType: info.agentType,
      ...(info.presetId ? { sourceAgentPresetId: info.presetId } : {}),
      ...(info.avatar ? { sourceAgentAvatar: info.avatar } : {})
    }
  })
}

function formatDayKey(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10)
}

function buildTimelineBuckets(days: RedactionRetentionDays, now: number): RedactionTimelineBucket[] {
  const buckets: RedactionTimelineBucket[] = []
  for (let i = days - 1; i >= 0; i--) {
    buckets.push({
      date: formatDayKey(now - i * DAY_MS),
      redactedCount: 0,
      checkedRequestCount: 0
    })
  }
  return buckets
}

function retentionCutoff(now = Date.now()): number {
  const settings = application.get('PreferenceService').get('feature.redaction.settings') ?? DEFAULT_REDACTION_SETTINGS
  return now - settings.retentionDays * DAY_MS
}

// The chart includes today and the preceding UTC dates. Retention remains a rolling time limit.
function windowStart(days: RedactionRetentionDays, now: number): number {
  return Math.max((Math.floor(now / DAY_MS) - days + 1) * DAY_MS, retentionCutoff(now))
}

const SEARCH_BATCH_SIZE = 256

// Search in display order. Only fetch ciphertext for eligible groups whose metadata did not match.
function searchAuditPage<T>(
  batches: Iterable<T[]>,
  options: {
    needle: string
    limit: number
    offset: number
    key: (row: T) => string
    column: 'requestAuditId' | 'valueHash'
    conditions: SQL[]
    matchesMetadata?: (row: T) => boolean
  }
): T[] {
  const { needle, limit, key, column, conditions, matchesMetadata } = options
  const db = application.get('DbService').getDb()
  const hit = redactionValueHitTable
  // Bind each batch as one parameter so SQLite can reuse the same statement for partial pages.
  const findHits = db
    .select({
      requestAuditId: hit.requestAuditId,
      valueHash: hit.valueHash,
      maskedPreview: hit.maskedPreview,
      encryptedOriginal: hit.encryptedOriginal
    })
    .from(hit)
    .where(and(...conditions, sql`${hit[column]} in (select value from json_each(${sql.placeholder('keys')}))`))
    .prepare()

  // Only reuse a successful decryption's match result within this search. Previews may differ by layer.
  const originalMatches = new Map<string, boolean>()
  function matchesOriginal({
    valueHash,
    encryptedOriginal
  }: Pick<InsertRedactionValueHitRow, 'valueHash' | 'encryptedOriginal'>) {
    if (!encryptedOriginal) return false
    const cached = originalMatches.get(valueHash)
    if (cached !== undefined) return cached
    const original = decryptRedactionOriginal(encryptedOriginal)
    if (original === null) return false
    const found = original.toLowerCase().includes(needle)
    originalMatches.set(valueHash, found)
    return found
  }

  const page: T[] = []
  let skip = options.offset
  for (const batch of batches) {
    const matched = new Set<string>()
    const pending: string[] = []
    for (const row of batch) {
      if (matchesMetadata?.(row)) matched.add(key(row))
      else pending.push(key(row))
    }
    const hits = pending.length ? findHits.all({ keys: JSON.stringify(pending) }) : []
    const byKey = Map.groupBy(hits, (row) => row[column])
    for (const row of batch) {
      const id = key(row)
      const values = byKey.get(id)
      if (
        !matched.has(id) &&
        !values?.some((value) => value.maskedPreview.toLowerCase().includes(needle)) &&
        !values?.some(matchesOriginal)
      )
        continue
      if (skip > 0) {
        skip--
        continue
      }
      page.push(row)
      if (page.length === limit) return page
    }
  }
  return page
}

export class RedactionAuditService {
  /** Persists one request audit summary and its hit rows atomically inside a single write tx. */
  recordRequestAudit(input: RecordRedactionRequestInput): RedactionAuditRecord {
    const createdAt = input.createdAt ?? Date.now()
    const secretHits = input.hits.filter((hit) => hit.layer === 'secret').reduce((sum, hit) => sum + hit.occurrences, 0)
    const ruleHits = input.hits.filter((hit) => hit.layer === 'rule').reduce((sum, hit) => sum + hit.occurrences, 0)
    const localModelHits = input.hits
      .filter((hit) => hit.layer === 'local_model')
      .reduce((sum, hit) => sum + hit.occurrences, 0)
    const redactedCount = secretHits + ruleHits + localModelHits
    const distinctValueCount = new Set(input.hits.map((hit) => hit.valueHash)).size
    const restoredCount = input.restoredCount ?? input.hits.reduce((sum, hit) => sum + hit.restoredOccurrences, 0)
    const unrestoredCount = input.unrestoredCount ?? Math.max(0, redactedCount - restoredCount)

    const preparedHits: Array<Omit<InsertRedactionValueHitRow, 'requestAuditId'>> = input.hits.map((hit) => {
      const { encryptedOriginal } = encryptRedactionOriginal(hit.original)
      return {
        valueHash: hit.valueHash,
        maskedPreview: maskValuePreview(hit.original, hit.category),
        encryptedOriginal,
        placeholder: hit.placeholder,
        layer: hit.layer,
        category: hit.category,
        occurrences: hit.occurrences,
        restoredOccurrences: hit.restoredOccurrences,
        createdAt
      }
    })

    const row = application.get('DbService').withWriteTx((tx) => {
      const [inserted] = tx
        .insert(redactionRequestAuditTable)
        .values({
          requestId: input.requestId,
          sessionId: input.sessionId,
          sourceType: input.sourceType,
          sourceName: input.sourceName,
          sourceAgentId: input.sourceAgentId ?? null,
          providerId: input.providerId,
          providerName: input.providerName,
          modelId: input.modelId,
          status: input.status,
          degradedReason: storedReason.parse(input.degradedReason ?? null),
          redactedCount,
          distinctValueCount,
          restoredCount,
          unrestoredCount,
          secretHits,
          ruleHits,
          localModelHits,
          createdAt
        })
        .returning()
        .all()

      // Keep each insert below even SQLite's legacy 999-variable limit, within the same transaction.
      for (const batch of chunk(preparedHits, 80)) {
        tx.insert(redactionValueHitTable)
          .values(batch.map((hit) => ({ ...hit, requestAuditId: inserted.id })))
          .run()
      }

      return inserted
    })

    this.notifyAuditChanged()
    return toAuditRecord(row)
  }

  /** Writes asynchronously unless the user clears the audit log first. Errors stay out of the AI pipeline. */
  enqueueRequestAudit(input: RecordRedactionRequestInput): void {
    const generation = auditGeneration
    setImmediate(() => {
      if (generation !== auditGeneration) return
      try {
        this.recordRequestAudit(input)
      } catch (err) {
        logger.warn('Failed to persist redaction audit record', {
          requestId: input.requestId,
          error: err instanceof Error ? err.message : String(err)
        })
      }
    })
  }

  resolveAgentSourceAttribution(sessionId: string): AgentSourceAttribution | null {
    try {
      if (!application.isReady()) return null
      const db = application.get('DbService').getDb()
      const row = db
        .select({ agentId: agentSessionTable.agentId })
        .from(agentSessionTable)
        .where(eq(agentSessionTable.id, normalizeAgentSessionId(sessionId)))
        .get()
      if (!row?.agentId) return null
      return resolveAgentSourceAttributionByAgentIds([row.agentId]).get(row.agentId) ?? null
    } catch {
      return null
    }
  }

  getOverviewStats(days: RedactionRetentionDays = 30, now = Date.now()): RedactionOverviewStats {
    const cutoff = windowStart(days, now)
    const db = application.get('DbService').getDb()

    const requests = db
      .select()
      .from(redactionRequestAuditTable)
      .where(between(redactionRequestAuditTable.createdAt, cutoff, now))
      .orderBy(desc(redactionRequestAuditTable.createdAt), desc(redactionRequestAuditTable.id))
      .all()

    const attributions = resolveAgentSourceAttributionByAgentIds(
      requests.filter((row) => row.sourceType === 'agent' && row.sourceAgentId).map((row) => row.sourceAgentId)
    )

    const distinctHashes = db
      .select({ valueHash: redactionValueHitTable.valueHash })
      .from(redactionValueHitTable)
      .where(between(redactionValueHitTable.createdAt, cutoff, now))
      .groupBy(redactionValueHitTable.valueHash)
      .all()

    const timeline = buildTimelineBuckets(days, now)
    const timelineMap = new Map(timeline.map((bucket) => [bucket.date, bucket]))
    const sourceMap = new Map<string, RedactionSourceSummary>()
    const flowMap = new Map<string, RedactionFlowEdge>()

    let redactedCount = 0
    let redactedRequestCount = 0
    let degradedRequestCount = 0
    let restoredCount = 0
    let unrestoredCount = 0
    let secretHits = 0
    let ruleHits = 0
    let localModelHits = 0

    for (const row of requests) {
      const info = row.sourceType === 'agent' && row.sourceAgentId ? attributions.get(row.sourceAgentId) : undefined
      const sourceName = info?.name.trim() || row.sourceName
      const sourceIdentity =
        row.sourceType === 'agent' && row.sourceAgentId
          ? `agent:${row.sourceAgentId}`
          : `${row.sourceType}:${sourceName}`

      redactedCount += row.redactedCount
      restoredCount += row.restoredCount
      unrestoredCount += row.unrestoredCount
      secretHits += row.secretHits
      ruleHits += row.ruleHits
      localModelHits += row.localModelHits
      if (row.redactedCount > 0) redactedRequestCount += 1
      if (row.status === 'degraded') degradedRequestCount += 1

      const bucket = timelineMap.get(formatDayKey(row.createdAt))
      if (bucket) {
        bucket.checkedRequestCount += 1
        bucket.redactedCount += row.redactedCount
      }

      const source = sourceMap.get(sourceIdentity) ?? {
        sourceType: row.sourceType,
        sourceName,
        checkedRequestCount: 0,
        redactedRequestCount: 0,
        redactedCount: 0,
        ruleOnlyCount: 0
      }
      source.checkedRequestCount += 1
      if (row.redactedCount > 0) source.redactedRequestCount += 1
      source.redactedCount += row.redactedCount
      if (row.ruleHits > 0 && row.secretHits === 0 && row.localModelHits === 0) {
        source.ruleOnlyCount += 1
      }
      sourceMap.set(sourceIdentity, source)

      const flowKey = `${sourceIdentity}=>${row.providerId}`
      const edge = flowMap.get(flowKey) ?? {
        sourceName,
        providerId: row.providerId,
        providerName: row.providerName,
        redactedCount: 0,
        requestCount: 0
      }
      edge.requestCount += 1
      edge.redactedCount += row.redactedCount
      flowMap.set(flowKey, edge)
    }

    return {
      days,
      redactedCount,
      distinctValueCount: distinctHashes.length,
      checkedRequestCount: requests.length,
      redactedRequestCount,
      degradedRequestCount,
      restoredCount,
      unrestoredCount,
      secretHits,
      ruleHits,
      localModelHits,
      timeline,
      sources: [...sourceMap.values()].sort((a, b) => b.redactedCount - a.redactedCount),
      flowEdges: [...flowMap.values()].sort((a, b) => b.redactedCount - a.redactedCount)
    }
  }

  // Only managed IPC supplies the separate search argument. DataApi list filters cannot trigger decryption.
  listRequests(filter: RedactionQueryFilter = {}, search?: string): RedactionAuditRecord[] {
    const days = filter.days ?? 30
    const now = Date.now()
    const cutoff = windowStart(days, now)
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200)
    const offset = Math.max(filter.offset ?? 0, 0)
    const request = redactionRequestAuditTable
    const conditions = [between(request.createdAt, cutoff, now)]

    if (filter.sourceType) conditions.push(eq(request.sourceType, filter.sourceType))
    if (filter.providerId) conditions.push(eq(request.providerId, filter.providerId))
    if (filter.layer === 'secret') conditions.push(sql`${request.secretHits} > 0`)
    if (filter.layer === 'rule') conditions.push(sql`${request.ruleHits} > 0`)
    if (filter.layer === 'local_model') conditions.push(sql`${request.localModelHits} > 0`)

    const db = application.get('DbService').getDb()
    const ordering = keysetOrdering(request.createdAt, request.id, { major: 'desc', tie: 'desc' })
    const requests = db
      .select()
      .from(request)
      .orderBy(...ordering.orderBy)
    const needle = search?.trim().toLowerCase()
    if (!needle)
      return enrichAuditRecords(
        requests
          .where(and(...conditions))
          .limit(limit)
          .offset(offset)
          .all()
      )

    // Scan only search and ordering fields, then read full records for the matching page.
    function* batches() {
      let after: SQL | undefined
      while (true) {
        const rows = db
          .select({
            id: request.id,
            createdAt: request.createdAt,
            sourceType: request.sourceType,
            sourceName: request.sourceName,
            sourceAgentId: request.sourceAgentId,
            providerName: request.providerName,
            modelId: request.modelId
          })
          .from(request)
          .where(and(...conditions, after))
          .orderBy(...ordering.orderBy)
          .limit(SEARCH_BATCH_SIZE)
          .all()
        if (!rows.length) return
        const attributions = resolveAgentSourceAttributionByAgentIds(
          rows.filter((row) => row.sourceType === 'agent' && row.sourceAgentId).map((row) => row.sourceAgentId)
        )
        yield rows.map((row) => {
          const info = row.sourceType === 'agent' && row.sourceAgentId ? attributions.get(row.sourceAgentId) : undefined
          const displaySourceName = info?.name.trim() || row.sourceName
          const presetName = info?.presetId ? getLocalAgentPreset(info.presetId)?.name : undefined
          return { ...row, displaySourceName, resolvedPresetName: presetName }
        })
        if (rows.length < SEARCH_BATCH_SIZE) return
        const last = rows[rows.length - 1]
        after = ordering.where({ key: last.createdAt, id: last.id })
      }
    }

    const page = searchAuditPage(batches(), {
      needle,
      limit,
      offset,
      key: (row) => row.id,
      column: 'requestAuditId',
      conditions: [between(redactionValueHitTable.createdAt, cutoff, now)],
      matchesMetadata: (row) =>
        [row.displaySourceName, row.resolvedPresetName, row.providerName, row.modelId].some((field) =>
          field?.toLowerCase().includes(needle)
        )
    })
    if (!page.length) return []
    const ids = page.map((row) => row.id)
    return enrichAuditRecords(requests.where(inArray(request.id, ids)).all())
  }

  getRequestDetail(id: string): { request: RedactionAuditRecord; hits: RedactionValueHitRecord[] } | null {
    const db = application.get('DbService').getDb()
    const cutoff = retentionCutoff()
    const row = db
      .select()
      .from(redactionRequestAuditTable)
      .where(and(eq(redactionRequestAuditTable.id, id), gte(redactionRequestAuditTable.createdAt, cutoff)))
      .get()
    if (!row) return null

    const hits = db
      .select()
      .from(redactionValueHitTable)
      .where(and(eq(redactionValueHitTable.requestAuditId, id), gte(redactionValueHitTable.createdAt, cutoff)))
      .orderBy(desc(redactionValueHitTable.createdAt))
      .all()
      .map(
        (hit): RedactionValueHitRecord => ({
          id: hit.id,
          requestAuditId: hit.requestAuditId,
          valueHash: hit.valueHash,
          maskedPreview: hit.maskedPreview,
          canReveal: hit.encryptedOriginal !== null,
          placeholder: hit.placeholder,
          layer: hit.layer,
          category: hit.category,
          occurrences: hit.occurrences,
          restoredOccurrences: hit.restoredOccurrences,
          createdAt: hit.createdAt
        })
      )

    return { request: enrichAuditRecords([row])[0], hits }
  }

  listDistinctValues(filter: RedactionQueryFilter = {}, search?: string): RedactionDistinctValueItem[] {
    const days = filter.days ?? 30
    const now = Date.now()
    const cutoff = windowStart(days, now)
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200)
    const offset = Math.max(filter.offset ?? 0, 0)
    const db = application.get('DbService').getDb()

    const hit = redactionValueHitTable
    const request = redactionRequestAuditTable
    const hitConditions = [between(hit.createdAt, cutoff, now)]
    if (filter.layer) hitConditions.push(eq(hit.layer, filter.layer))
    if (filter.sourceType || filter.providerId) {
      const requests = db
        .select({ id: request.id })
        .from(request)
        .where(
          and(
            filter.sourceType ? eq(request.sourceType, filter.sourceType) : undefined,
            filter.providerId ? eq(request.providerId, filter.providerId) : undefined
          )
        )
      hitConditions.push(inArray(hit.requestAuditId, requests))
    }

    const totalOccurrences = sql<number>`sum(${hit.occurrences})`
    const lastSeenAt = sql<number>`max(${hit.createdAt})`
    const groups = db
      .select({
        valueHash: hit.valueHash,
        totalOccurrences,
        restoredOccurrences: sql<number>`sum(${hit.restoredOccurrences})`,
        requestCount: countDistinct(hit.requestAuditId),
        lastSeenAt
      })
      .from(hit)
      .where(and(...hitConditions))
      .groupBy(hit.valueHash)
      .orderBy(desc(totalOccurrences), desc(lastSeenAt), asc(hit.valueHash))

    const needle = search?.trim().toLowerCase()
    const page = needle
      ? searchAuditPage(chunk(groups.all(), SEARCH_BATCH_SIZE), {
          needle,
          limit,
          offset,
          key: (row) => row.valueHash,
          column: 'valueHash',
          conditions: hitConditions
        })
      : groups.limit(limit).offset(offset).all()
    if (!page.length) return []

    // The latest matching hit supplies the preview and classification. Keep label order newest first.
    const details = db
      .select({
        valueHash: hit.valueHash,
        maskedPreview: hit.maskedPreview,
        canReveal: sql<boolean>`${hit.encryptedOriginal} is not null`.mapWith(Boolean),
        layer: hit.layer,
        category: hit.category,
        sourceType: request.sourceType,
        sourceName: request.sourceName,
        sourceAgentId: request.sourceAgentId,
        providerName: request.providerName
      })
      .from(hit)
      .innerJoin(request, eq(hit.requestAuditId, request.id))
      .where(
        and(
          ...hitConditions,
          inArray(
            hit.valueHash,
            page.map((group) => group.valueHash)
          )
        )
      )
      .orderBy(desc(hit.createdAt), desc(hit.id))
      .all()
    const attributions = resolveAgentSourceAttributionByAgentIds(
      details.filter((row) => row.sourceType === 'agent' && row.sourceAgentId).map((row) => row.sourceAgentId)
    )
    const byHash = Map.groupBy(details, (row) => row.valueHash)
    return page.map((group) => {
      const rows = byHash.get(group.valueHash)!
      const { maskedPreview, layer, category } = rows[0]
      return {
        ...group,
        maskedPreview,
        canReveal: rows.some((row) => row.canReveal),
        layer,
        category,
        sources: [
          ...new Set(
            rows.map((row) => {
              if (row.sourceType !== 'agent' || !row.sourceAgentId) return row.sourceName
              const info = attributions.get(row.sourceAgentId)
              return info?.name.trim() || row.sourceName
            })
          )
        ],
        providers: [...new Set(rows.map((row) => row.providerName))]
      }
    })
  }

  /** Explicitly decrypts the original value for a given hash (never called by default list queries). */
  revealOriginalByHash(valueHash: string): string | null {
    const db = application.get('DbService').getDb()
    const row = db
      .select({ encryptedOriginal: redactionValueHitTable.encryptedOriginal })
      .from(redactionValueHitTable)
      .where(
        and(
          eq(redactionValueHitTable.valueHash, valueHash),
          gte(redactionValueHitTable.createdAt, retentionCutoff()),
          sql`${redactionValueHitTable.encryptedOriginal} IS NOT NULL`
        )
      )
      .orderBy(desc(redactionValueHitTable.createdAt))
      .get()
    return decryptRedactionOriginal(row?.encryptedOriginal)
  }

  /** Older connection previews kept the username, host and query after masking just the password. */
  scrubConnectionPreviews(): void {
    const result = application
      .get('DbService')
      .getDb()
      .update(redactionValueHitTable)
      .set({ maskedPreview: '****' })
      .where(
        and(eq(redactionValueHitTable.category, 'connection_string'), like(redactionValueHitTable.maskedPreview, '%@%'))
      )
      .run()
    if (result.changes > 0) this.notifyAuditChanged()
  }

  cleanupExpired(retentionDays: RedactionRetentionDays, now = Date.now()): number {
    const cutoff = now - retentionDays * DAY_MS
    const deleted = application.get('DbService').withWriteTx((tx) => {
      const removedHits = tx.delete(redactionValueHitTable).where(lt(redactionValueHitTable.createdAt, cutoff)).run()
      const removedRequests = tx
        .delete(redactionRequestAuditTable)
        .where(lt(redactionRequestAuditTable.createdAt, cutoff))
        .run()
      return removedRequests.changes + removedHits.changes
    })
    if (deleted > 0) this.notifyAuditChanged()
    return deleted
  }

  clearAll(): number {
    const deleted = application.get('DbService').withWriteTx((tx) => {
      const removedHits = tx.delete(redactionValueHitTable).run()
      const removedRequests = tx.delete(redactionRequestAuditTable).run()
      return removedRequests.changes + removedHits.changes
    })
    // Invalidate pending writes only after commit, even if the database was already empty.
    auditGeneration++
    this.notifyAuditChanged()
    return deleted
  }

  private notifyAuditChanged(): void {
    try {
      notifyDataApiDataChange([
        { endpoint: '/redaction/overview' },
        { endpoint: '/redaction/requests', kind: 'membership' },
        { endpoint: '/redaction/values', kind: 'membership' }
      ])
    } catch {
      // DataApi notifications are best-effort outside active renderer windows.
    }
  }
}

export const redactionAuditService = new RedactionAuditService()
