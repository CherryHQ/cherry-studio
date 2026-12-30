import type { RedactionCategory } from '@shared/data/types/redaction'

import type { DetectedSpan } from '../types'

const CATEGORY_MIN_CONFIDENCE: Partial<Record<RedactionCategory, number>> = {
  person: 0.8,
  address: 0.8,
  url: 0.85,
  date: 0.85,
  custom: 0.85
}
const DEFAULT_MIN_CONFIDENCE = 0.72

const CODE_IDENTIFIER_RE =
  /^(?:[a-z]+(?:[A-Z][a-z0-9]*)+|[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]*)+|[a-z0-9]+_[a-z0-9_]+|[A-Z0-9]+_[A-Z0-9_]+)$/
const FILE_PATH_RE = /^(?:\.\.?\/|\/|[A-Za-z]:\\|(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+$)/
const PUBLIC_URL_RE = /^https?:\/\/[^@\s/]+(?:\/[^\s]*)?$/i
const CREDENTIALED_URL_RE = /^https?:\/\/[^:/@\s]+:[^@\s]+@/i
const PURE_ASCII_RE = /^[ -~]+$/
const SHORT_DIGITS_RE = /^\d{1,5}$/
const SEMVER_RE = /^v?\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/

function isInsideInlineCode(text: string, start: number, end: number): boolean {
  let backticksBefore = 0
  for (let i = 0; i < start; i += 1) {
    if (text[i] === '`') backticksBefore += 1
  }
  if (backticksBefore % 2 === 1) {
    return text.indexOf('`', end) !== -1
  }
  return false
}

/**
 * Suppresses common false positives from the L3 local NER model before spans enter
 * the shared layer-priority resolver.
 */
export function filterLocalModelSpans(text: string, spans: readonly DetectedSpan[]): DetectedSpan[] {
  if (spans.length === 0) return []

  return spans.filter((span) => {
    const trimmed = span.value.trim()
    if (trimmed.length < 2) return false

    const minConfidence = CATEGORY_MIN_CONFIDENCE[span.category] ?? DEFAULT_MIN_CONFIDENCE
    if (span.confidence < minConfidence) return false

    if (SEMVER_RE.test(trimmed) || (span.category !== 'token' && SHORT_DIGITS_RE.test(trimmed))) return false

    // Do not mask plain public documentation links; only keep URLs carrying inline credentials.
    if (span.category === 'url' && PUBLIC_URL_RE.test(trimmed) && !CREDENTIALED_URL_RE.test(trimmed)) {
      return false
    }

    if (span.category === 'person' || span.category === 'address' || span.category === 'account') {
      if (isInsideInlineCode(text, span.start, span.end)) return false
      if (CODE_IDENTIFIER_RE.test(trimmed)) return false
      if (FILE_PATH_RE.test(trimmed)) return false
      if (
        (span.category === 'person' || span.category === 'address') &&
        PURE_ASCII_RE.test(trimmed) &&
        trimmed.length < 3
      ) {
        return false
      }
    }

    return true
  })
}
