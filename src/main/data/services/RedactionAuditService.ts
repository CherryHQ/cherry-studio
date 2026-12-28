import { and, desc, eq, gte, inArray, lt, sql } from 'drizzle-orm'

import { application } from '@application'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import {
  type InsertRedactionValueHitRow,
  redactionRequestAuditTable,
  type RedactionRequestAuditRow,
  redactionValueHitTable
} from '@data/db/schemas/redactionAudit'
import { loggerService } from '@logger'
import { decryptRedactionOriginal, encryptRedactionOriginal } from '@main/utils/redactionValueCrypto'
import type {
  RedactionAuditRecord,
  RedactionAuditStatus,
  RedactionCategory,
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

const logger = loggerService.withContext('RedactionAuditService')
const DAY_MS = 24 * 60 * 60 * 1000
let auditGeneration = 0

export interface RecordRedactionHitInput {
  valueHash: string
  original: string
  maskedPreview: string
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
  providerId: string
  providerName: string
  modelId: string
  status: RedactionAuditStatus
  degradedReason?: string | null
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

function toAuditRecord(row: RedactionRequestAuditRow): RedactionAuditRecord {
  return {
    id: row.id,
    requestId: row.requestId,
    sessionId: row.sessionId,
    sourceType: row.sourceType,
    sourceName: row.sourceName,
    providerId: row.providerId,
    providerName: row.providerName,
    modelId: row.modelId,
    status: row.status,
    degradedReason: row.degradedReason ?? null,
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

function resolveCutoff(days: RedactionRetentionDays, now = Date.now()): number {
  return now - days * DAY_MS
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
        maskedPreview: hit.maskedPreview,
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
          providerId: input.providerId,
          providerName: input.providerName,
          modelId: input.modelId,
          status: input.status,
          degradedReason: input.degradedReason ?? null,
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

      if (preparedHits.length > 0) {
        tx.insert(redactionValueHitTable)
          .values(preparedHits.map((hit) => ({ ...hit, requestAuditId: inserted.id })))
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

  getOverviewStats(days: RedactionRetentionDays = 30, now = Date.now()): RedactionOverviewStats {
    const cutoff = resolveCutoff(days, now)
    const db = application.get('DbService').getDb()

    const requests = db
      .select()
      .from(redactionRequestAuditTable)
      .where(gte(redactionRequestAuditTable.createdAt, cutoff))
      .all()

    const distinctHashes = db
      .select({ valueHash: redactionValueHitTable.valueHash })
      .from(redactionValueHitTable)
      .where(gte(redactionValueHitTable.createdAt, cutoff))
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

      const sourceKey = `${row.sourceType}:${row.sourceName}`
      const source = sourceMap.get(sourceKey) ?? {
        sourceType: row.sourceType,
        sourceName: row.sourceName,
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
      sourceMap.set(sourceKey, source)

      const flowKey = `${row.sourceName}=>${row.providerId}`
      const edge = flowMap.get(flowKey) ?? {
        sourceName: row.sourceName,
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
    const cutoff = resolveCutoff(days)
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200)
    const offset = Math.max(filter.offset ?? 0, 0)
    const conditions = [gte(redactionRequestAuditTable.createdAt, cutoff)]

    if (filter.sourceType) conditions.push(eq(redactionRequestAuditTable.sourceType, filter.sourceType))
    if (filter.providerId) conditions.push(eq(redactionRequestAuditTable.providerId, filter.providerId))
    if (filter.layer === 'secret') conditions.push(sql`${redactionRequestAuditTable.secretHits} > 0`)
    if (filter.layer === 'rule') conditions.push(sql`${redactionRequestAuditTable.ruleHits} > 0`)
    if (filter.layer === 'local_model') conditions.push(sql`${redactionRequestAuditTable.localModelHits} > 0`)

    const db = application.get('DbService').getDb()
    let rows = db
      .select()
      .from(redactionRequestAuditTable)
      .where(and(...conditions))
      .orderBy(desc(redactionRequestAuditTable.createdAt))
      .all()

    const needle = search?.trim().toLowerCase()
    if (needle) {
      const matchingRequestIds = new Set<string>()
      const hits = db
        .select({
          requestAuditId: redactionValueHitTable.requestAuditId,
          maskedPreview: redactionValueHitTable.maskedPreview,
          encryptedOriginal: redactionValueHitTable.encryptedOriginal
        })
        .from(redactionValueHitTable)
        .where(gte(redactionValueHitTable.createdAt, cutoff))
        .all()
      for (const hit of hits) {
        if (hit.maskedPreview.toLowerCase().includes(needle)) {
          matchingRequestIds.add(hit.requestAuditId)
          continue
        }
        const decrypted = decryptRedactionOriginal(hit.encryptedOriginal)
        if (decrypted?.toLowerCase().includes(needle)) {
          matchingRequestIds.add(hit.requestAuditId)
        }
      }
      rows = rows.filter(
        (row) =>
          matchingRequestIds.has(row.id) ||
          row.sourceName.toLowerCase().includes(needle) ||
          row.providerName.toLowerCase().includes(needle) ||
          row.modelId.toLowerCase().includes(needle)
      )
    }

    return rows.slice(offset, offset + limit).map(toAuditRecord)
  }

  getRequestDetail(id: string): { request: RedactionAuditRecord; hits: RedactionValueHitRecord[] } | null {
    const db = application.get('DbService').getDb()
    const row = db.select().from(redactionRequestAuditTable).where(eq(redactionRequestAuditTable.id, id)).get()
    if (!row) return null

    const hits = db
      .select()
      .from(redactionValueHitTable)
      .where(eq(redactionValueHitTable.requestAuditId, id))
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

    return { request: toAuditRecord(row), hits }
  }

  listDistinctValues(filter: RedactionQueryFilter = {}, search?: string): RedactionDistinctValueItem[] {
    const days = filter.days ?? 30
    const cutoff = resolveCutoff(days)
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200)
    const offset = Math.max(filter.offset ?? 0, 0)
    const db = application.get('DbService').getDb()

    const hitConditions = [gte(redactionValueHitTable.createdAt, cutoff)]
    if (filter.layer) hitConditions.push(eq(redactionValueHitTable.layer, filter.layer))

    const hits = db
      .select()
      .from(redactionValueHitTable)
      .where(and(...hitConditions))
      .orderBy(desc(redactionValueHitTable.createdAt))
      .all()

    if (hits.length === 0) return []

    const requestIds = [...new Set(hits.map((hit) => hit.requestAuditId))]
    const requests = db
      .select()
      .from(redactionRequestAuditTable)
      .where(inArray(redactionRequestAuditTable.id, requestIds))
      .all()
    const requestMap = new Map(requests.map((req) => [req.id, req]))

    const needle = search?.trim().toLowerCase()
    const groups = new Map<
      string,
      {
        item: RedactionDistinctValueItem
        requestIds: Set<string>
        sources: Set<string>
        providers: Set<string>
        matchedSearch: boolean
      }
    >()

    for (const hit of hits) {
      const req = requestMap.get(hit.requestAuditId)
      if (!req) continue
      if (filter.sourceType && req.sourceType !== filter.sourceType) continue
      if (filter.providerId && req.providerId !== filter.providerId) continue

      let group = groups.get(hit.valueHash)
      if (!group) {
        group = {
          item: {
            valueHash: hit.valueHash,
            maskedPreview: hit.maskedPreview,
            canReveal: hit.encryptedOriginal !== null,
            layer: hit.layer,
            category: hit.category,
            totalOccurrences: 0,
            restoredOccurrences: 0,
            requestCount: 0,
            lastSeenAt: hit.createdAt,
            sources: [],
            providers: []
          },
          requestIds: new Set<string>(),
          sources: new Set<string>(),
          providers: new Set<string>(),
          matchedSearch: !needle
        }
        groups.set(hit.valueHash, group)
      }

      group.item.totalOccurrences += hit.occurrences
      group.item.restoredOccurrences += hit.restoredOccurrences
      if (hit.encryptedOriginal !== null) group.item.canReveal = true
      if (hit.createdAt > group.item.lastSeenAt) group.item.lastSeenAt = hit.createdAt
      group.requestIds.add(hit.requestAuditId)
      group.sources.add(req.sourceName)
      group.providers.add(req.providerName)

      if (needle && !group.matchedSearch) {
        if (hit.maskedPreview.toLowerCase().includes(needle)) {
          group.matchedSearch = true
        } else {
          const decrypted = decryptRedactionOriginal(hit.encryptedOriginal)
          if (decrypted?.toLowerCase().includes(needle)) {
            group.matchedSearch = true
          }
        }
      }
    }

    return [...groups.values()]
      .filter((group) => group.matchedSearch)
      .map((group) => ({
        ...group.item,
        requestCount: group.requestIds.size,
        sources: [...group.sources],
        providers: [...group.providers]
      }))
      .sort((a, b) => b.totalOccurrences - a.totalOccurrences || b.lastSeenAt - a.lastSeenAt)
      .slice(offset, offset + limit)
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
          sql`${redactionValueHitTable.encryptedOriginal} IS NOT NULL`
        )
      )
      .orderBy(desc(redactionValueHitTable.createdAt))
      .get()
    return decryptRedactionOriginal(row?.encryptedOriginal)
  }

  cleanupExpired(retentionDays: RedactionRetentionDays, now = Date.now()): number {
    const cutoff = resolveCutoff(retentionDays, now)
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
