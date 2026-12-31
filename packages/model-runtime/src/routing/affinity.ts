import type { AffinityMode, AffinityRecord, AffinityStore } from './types'

export const DEFAULT_CACHE_COLD_MS = 5 * 60_000
export const EXTENDED_CACHE_COLD_MS = 60 * 60_000
export const CACHE_WORTH_TOKENS = 1_024
const DEFAULT_MAX_AFFINITY_ENTRIES = 4_096

/** Resolves vendor-aware KV cache cold duration (Codex and DeepSeek hold prefix caches for ~1 hour). */
export function resolveVendorCacheColdMs(vendorHint: string | undefined): number {
  if (!vendorHint) return DEFAULT_CACHE_COLD_MS
  const lower = vendorHint.toLowerCase()
  if (lower.includes('codex') || lower.includes('deepseek')) return EXTENDED_CACHE_COLD_MS
  return DEFAULT_CACHE_COLD_MS
}

export function isAffinityWarm(
  record: AffinityRecord,
  options: { readonly nowMs: number; readonly mode?: AffinityMode; readonly withinTurn?: boolean }
): boolean {
  const mode = options.mode ?? record.mode
  if (mode === 'off') return false
  if (options.withinTurn) return true
  if (mode === 'session') return true
  if (mode === 'turn') return false

  // `auto` mode: stay with the seat while its prompt cache is warm and worth preserving.
  const cacheTokens = Math.max(record.cacheReadTokens ?? 0, record.cacheWriteTokens ?? 0)
  const coldMs = resolveVendorCacheColdMs(record.vendorHint)
  const ageMs = options.nowMs - record.updatedAtMs
  if (ageMs < 0 || ageMs > coldMs) return false
  return cacheTokens === 0 || cacheTokens >= CACHE_WORTH_TOKENS
}

export class InMemoryAffinityStore implements AffinityStore {
  private readonly records = new Map<string, AffinityRecord>()

  constructor(private readonly maxEntries = DEFAULT_MAX_AFFINITY_ENTRIES) {}

  get(conversationId: string): AffinityRecord | undefined {
    const existing = this.records.get(conversationId)
    if (!existing) return undefined
    this.records.delete(conversationId)
    this.records.set(conversationId, existing)
    return existing
  }

  set(conversationId: string, record: AffinityRecord): void {
    if (this.records.has(conversationId)) {
      this.records.delete(conversationId)
    } else if (this.records.size >= this.maxEntries) {
      const oldestKey = this.records.keys().next().value
      if (oldestKey !== undefined) this.records.delete(oldestKey)
    }
    this.records.set(conversationId, record)
  }

  delete(conversationId: string): void {
    this.records.delete(conversationId)
  }

  clear(): void {
    this.records.clear()
  }
}
