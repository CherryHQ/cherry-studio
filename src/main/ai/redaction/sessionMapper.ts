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

export interface RestoreTextResult {
  restoredText: string
  restoredCount: number
  restoredByPlaceholder: Record<string, number>
}

/**
 * Session-scoped bidirectional placeholder map.
 * Reusing the same placeholder within one session keeps multi-turn references
 * stable and preserves provider prompt caches without cross-session leakage.
 */
export class RedactionSessionMapper {
  private readonly originalToPlaceholder = new Map<string, string>()
  private readonly placeholderToOriginal = new Map<string, string>()
  private readonly categoryCounters = new Map<RedactionCategory, number>()

  getOrCreatePlaceholder(original: string, category: RedactionCategory, reserved?: ReadonlySet<string>): string {
    const existing = this.originalToPlaceholder.get(original)
    if (existing && !reserved?.has(existing)) return existing
    if (existing) this.placeholderToOriginal.delete(existing)

    let index = this.categoryCounters.get(category) ?? 0
    let placeholder: string
    do {
      placeholder = formatRedactionPlaceholder(category, ++index)
    } while (reserved?.has(placeholder))
    this.categoryCounters.set(category, index)
    this.originalToPlaceholder.set(original, placeholder)
    this.placeholderToOriginal.set(placeholder, original)
    return placeholder
  }

  resolveOriginal(placeholder: string): string | undefined {
    return this.placeholderToOriginal.get(placeholder)
  }

  get size(): number {
    return this.originalToPlaceholder.size
  }

  entries(): ReadonlyArray<[string, string]> {
    return [...this.placeholderToOriginal.entries()]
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
  } = {}
): RedactTextResult {
  if (!text) return { redactedText: text, hits: [] }

  const spans = detectSensitiveSpans(text, settings, options.extraDetectors, options.onIncomplete)
  if (spans.length === 0) return { redactedText: text, hits: [] }

  const reserved = options.reserved ?? new Set(text.match(REDACTION_PLACEHOLDER_RE))
  const hitMap = new Map<string, RedactionHitSummary>()
  let cursor = 0
  let output = ''

  for (const span of spans) {
    output += text.slice(cursor, span.start)
    const placeholder = mapper.getOrCreatePlaceholder(span.value, span.category, reserved)
    output += placeholder
    cursor = span.end

    const existing = hitMap.get(placeholder)
    if (existing) {
      existing.occurrences += 1
    } else {
      hitMap.set(placeholder, {
        valueHash: hashRedactionValue(span.value),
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

export function restoreTextWithSession(text: string, mapper: RedactionSessionMapper): RestoreTextResult {
  if (!text || mapper.size === 0 || !text.includes('[CS_')) {
    return { restoredText: text, restoredCount: 0, restoredByPlaceholder: {} }
  }

  const restoredByPlaceholder: Record<string, number> = {}
  let restoredCount = 0

  REDACTION_PLACEHOLDER_RE.lastIndex = 0
  const restoredText = text.replace(REDACTION_PLACEHOLDER_RE, (token) => {
    const original = mapper.resolveOriginal(token)
    if (original === undefined) return token
    restoredCount += 1
    restoredByPlaceholder[token] = (restoredByPlaceholder[token] ?? 0) + 1
    return original
  })

  return { restoredText, restoredCount, restoredByPlaceholder }
}
