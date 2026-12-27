import { maskValuePreview } from '@main/utils/redactionPreview'
import {
  formatRedactionPlaceholder,
  REDACTION_PLACEHOLDER_RE,
  type RedactionCategory,
  type RedactionLayer,
  type RedactionSettings
} from '@shared/data/types/redaction'

import { detectSensitiveSpans, hashRedactionValue } from './engine'
import type { RedactionDetector } from './types'

export interface RedactionHitSummary {
  valueHash: string
  original: string
  maskedPreview: string
  placeholder: string
  layer: RedactionLayer
  category: RedactionCategory
  occurrences: number
}

export interface RedactTextResult {
  redactedText: string
  hits: RedactionHitSummary[]
}

const MAX_SESSION_VALUES = 5000

/** Session state retains only recent fingerprints and token numbers. Each call owns its originals. */
export class RedactionSessionMapper {
  private readonly placeholders = new Map<string, string>()
  private readonly categoryCounters = new Map<RedactionCategory, number>()

  getOrCreatePlaceholder(
    valueHash: string,
    category: RedactionCategory,
    layer: RedactionLayer,
    reserved: ReadonlySet<string>
  ): string {
    // Different detection contexts need distinct audit rows and unambiguous restoration counts.
    const key = `${layer}:${category}:${valueHash}`
    let placeholder = this.placeholders.get(key)
    if (placeholder) this.placeholders.delete(key)
    if (!placeholder || reserved.has(placeholder)) {
      let index = this.categoryCounters.get(category) ?? 0
      do {
        placeholder = formatRedactionPlaceholder(category, ++index)
      } while (reserved.has(placeholder))
      this.categoryCounters.set(category, index)
    }

    if (this.placeholders.size >= MAX_SESSION_VALUES) {
      const oldest = this.placeholders.keys().next().value
      if (oldest !== undefined) this.placeholders.delete(oldest)
    }
    this.placeholders.set(key, placeholder)
    return placeholder
  }
}

interface RegistryEntry {
  mapper: RedactionSessionMapper
  lastAccessAt: number
}

/** Bounded LRU + TTL registry so session maps stay isolated and memory-safe. */
export class SessionMapperRegistry {
  private readonly sessions = new Map<string, RegistryEntry>()

  constructor(
    private readonly maxSessions = 200,
    private readonly ttlMs = 60 * 60 * 1000
  ) {}

  getOrCreate(sessionId: string, now = Date.now()): RedactionSessionMapper {
    this.evictExpired(now)

    const existing = this.sessions.get(sessionId)
    if (existing) {
      existing.lastAccessAt = now
      // Refresh insertion order for LRU eviction.
      this.sessions.delete(sessionId)
      this.sessions.set(sessionId, existing)
      return existing.mapper
    }

    if (this.sessions.size >= this.maxSessions) {
      const oldestKey = this.sessions.keys().next().value
      if (oldestKey !== undefined) this.sessions.delete(oldestKey)
    }

    const mapper = new RedactionSessionMapper()
    this.sessions.set(sessionId, { mapper, lastAccessAt: now })
    return mapper
  }

  clear(sessionId: string): void {
    this.sessions.delete(sessionId)
  }

  clearAll(): void {
    this.sessions.clear()
  }

  private evictExpired(now: number): void {
    for (const [key, entry] of this.sessions) {
      if (now - entry.lastAccessAt > this.ttlMs) {
        this.sessions.delete(key)
      }
    }
  }
}

export function redactTextWithSession(
  text: string,
  settings: RedactionSettings,
  mapper: RedactionSessionMapper,
  options: {
    extraDetectors?: readonly RedactionDetector[]
    reserved?: ReadonlySet<string>
    onIncomplete?: (reason: string) => void
    regexDeadline?: number
  } = {}
): RedactTextResult {
  if (!text) return { redactedText: text, hits: [] }

  const spans = detectSensitiveSpans(
    text,
    settings,
    options.extraDetectors,
    options.onIncomplete,
    options.regexDeadline
  )
  if (spans.length === 0) return { redactedText: text, hits: [] }

  const reserved = options.reserved ?? new Set(text.match(REDACTION_PLACEHOLDER_RE))
  const hitMap = new Map<string, RedactionHitSummary>()
  let cursor = 0
  let output = ''

  for (const span of spans) {
    output += text.slice(cursor, span.start)
    const valueHash = hashRedactionValue(span.value)
    const placeholder = mapper.getOrCreatePlaceholder(valueHash, span.category, span.layer, reserved)
    output += placeholder
    cursor = span.end

    const existing = hitMap.get(placeholder)
    if (existing) {
      existing.occurrences += 1
    } else {
      hitMap.set(placeholder, {
        valueHash,
        original: span.value,
        maskedPreview: maskValuePreview(span.value, span.category),
        placeholder,
        layer: span.layer,
        category: span.category,
        occurrences: 1
      })
    }
  }
  output += text.slice(cursor)

  return { redactedText: output, hits: [...hitMap.values()] }
}
