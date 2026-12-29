import { randomUUID } from 'node:crypto'

import type { CatalogDomain } from '@cherrystudio/remote-protocol/agent'

const DEFAULT_HISTORY_CAPACITY = 256
const MAX_CHANGED_SESSION_IDS = 256
const MAX_CACHED_ATTENTION_SUMMARIES = 256
const ALL_DOMAINS: readonly CatalogDomain[] = ['agents', 'sessions', 'attention']

export interface AttentionCountSummary {
  readonly pendingInteractionCount: number
  readonly activeExecutionCount: number
}

interface CatalogDeltaEntry {
  readonly revision: number
  readonly domains: readonly CatalogDomain[]
  readonly sessionIds: readonly string[]
}

export interface CatalogSnapshot {
  readonly catalogEpoch: string
  readonly catalogRevision: string
  readonly attentionRevision: string
}

export interface CatalogDiff extends CatalogSnapshot {
  readonly changed: boolean
  readonly domains: CatalogDomain[]
  readonly changedSessionIds?: string[]
  readonly truncated?: boolean
}

/**
 * Pure in-memory revision tracker with a bounded circular buffer for O(1) `agent.catalog.sync`.
 * Never reads SQLite or allocates session journals; overflows degrade gracefully to `truncated: true`.
 */
export class RemoteCatalogTracker {
  readonly epoch: string
  private readonly capacity: number
  private readonly ring: Array<CatalogDeltaEntry | undefined>
  private head = 0
  private size = 0
  private revision = 0
  private attentionRev = 0
  private readonly attentionSummaryCache = new Map<string, AttentionCountSummary>()

  constructor(options?: { capacity?: number; epoch?: string }) {
    this.capacity = Math.max(1, options?.capacity ?? DEFAULT_HISTORY_CAPACITY)
    this.epoch = options?.epoch ?? randomUUID()
    this.ring = new Array<CatalogDeltaEntry | undefined>(this.capacity)
  }

  snapshot(): CatalogSnapshot {
    return {
      catalogEpoch: this.epoch,
      catalogRevision: String(this.revision),
      attentionRevision: String(this.attentionRev)
    }
  }

  record(change: { domains: readonly CatalogDomain[]; sessionIds?: readonly string[] }): number {
    const domains = ALL_DOMAINS.filter((domain) => change.domains.includes(domain))
    if (domains.length === 0) return this.revision

    const sessionIds = change.sessionIds?.length ? [...new Set(change.sessionIds.filter(Boolean))] : []
    this.revision += 1
    if (domains.includes('attention')) {
      this.attentionRev += 1
      this.attentionSummaryCache.clear()
    }

    const entry: CatalogDeltaEntry = { revision: this.revision, domains, sessionIds }
    if (this.size < this.capacity) {
      this.ring[(this.head + this.size) % this.capacity] = entry
      this.size += 1
    } else {
      this.ring[this.head] = entry
      this.head = (this.head + 1) % this.capacity
    }
    return this.revision
  }

  getCachedAttentionSummary(agentId?: string): AttentionCountSummary | undefined {
    return this.attentionSummaryCache.get(agentId ?? '')
  }

  setCachedAttentionSummary(agentId: string | undefined, summary: AttentionCountSummary): void {
    const key = agentId ?? ''
    if (!this.attentionSummaryCache.has(key) && this.attentionSummaryCache.size >= MAX_CACHED_ATTENTION_SUMMARIES) {
      const oldest = this.attentionSummaryCache.keys().next().value
      if (oldest !== undefined) this.attentionSummaryCache.delete(oldest)
    }
    this.attentionSummaryCache.set(key, summary)
  }

  diff(sinceEpoch: string | undefined, sinceRevision: string | undefined): CatalogDiff {
    const base = this.snapshot()
    if (!sinceEpoch || sinceEpoch !== this.epoch || sinceRevision === undefined) {
      return { ...base, changed: true, domains: [...ALL_DOMAINS], truncated: true }
    }

    const since = Number(sinceRevision)
    if (!Number.isSafeInteger(since) || since < 0 || since > this.revision) {
      return { ...base, changed: true, domains: [...ALL_DOMAINS], truncated: true }
    }

    if (since === this.revision) {
      return { ...base, changed: false, domains: [] }
    }

    // The ring covers revisions (this.revision - this.size, this.revision].
    if (this.revision - since > this.size) {
      return { ...base, changed: true, domains: [...ALL_DOMAINS], truncated: true }
    }

    const domainSet = new Set<CatalogDomain>()
    const sessionIds = new Set<string>()
    let truncated = false
    const skip = this.size - (this.revision - since)
    for (let offset = skip; offset < this.size; offset++) {
      const entry = this.ring[(this.head + offset) % this.capacity]
      if (!entry || entry.revision <= since) continue
      for (const domain of entry.domains) domainSet.add(domain)
      if (!truncated) {
        for (const sessionId of entry.sessionIds) {
          sessionIds.add(sessionId)
          if (sessionIds.size > MAX_CHANGED_SESSION_IDS) {
            truncated = true
            break
          }
        }
      }
    }

    const domains = ALL_DOMAINS.filter((domain) => domainSet.has(domain))
    if (truncated) {
      return { ...base, changed: true, domains, truncated: true }
    }
    return {
      ...base,
      changed: true,
      domains,
      ...(sessionIds.size > 0 ? { changedSessionIds: [...sessionIds] } : {})
    }
  }
}
