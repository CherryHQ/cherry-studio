import { REDACTION_PLACEHOLDER_RE, type RedactionWhitelistItem } from '@shared/data/types/redaction'

import type { DetectedSpan } from '../types'

const LINE_RANGE_RE = /^\d{1,7}-\d{1,7}$/
const HEX_HASH_RE = /^[0-9a-f]{7,64}$/i
const SEMVER_RE = /^v?\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/

function collectPlaceholderRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = []
  REDACTION_PLACEHOLDER_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = REDACTION_PLACEHOLDER_RE.exec(text)) !== null) {
    ranges.push([match.index, match.index + match[0].length])
  }
  return ranges
}

function conflictsWithPlaceholder(start: number, end: number, ranges: ReadonlyArray<[number, number]>): boolean {
  let covered = 0
  for (const [tokenStart, tokenEnd] of ranges) {
    if (tokenStart >= end) break
    if (tokenEnd <= start) continue
    if (tokenStart < start || tokenEnd > end) return true
    covered += tokenEnd - tokenStart
  }
  return covered === end - start
}

function isLineRangeInCode(text: string, span: DetectedSpan): boolean {
  if (LINE_RANGE_RE.test(span.value)) return true
  const before = text.slice(Math.max(0, span.start - 16), span.start)
  const after = text.slice(span.end, Math.min(text.length, span.end + 16))
  // Suppress numeric ranges like `L20238-20345`, `lines 20238-20345`, `:20238-20345`, or `20238-20345`.
  if (/(?:lines?\s*|L|:)\s*$/i.test(before) && /^-\d+/.test(after)) return true
  if (/\d+-$/.test(before) && (span.category === 'phone' || span.category === 'bank_card')) return true
  if (/^\d+$/.test(span.value) && /^-\d+$/.test(after.split(/\s/, 1)[0] ?? '') && span.category === 'phone') return true
  return false
}

export function filterFalsePositives(
  text: string,
  spans: readonly DetectedSpan[],
  whitelist: readonly RedactionWhitelistItem[]
): DetectedSpan[] {
  if (spans.length === 0) return []

  const whitelistSet = new Set(whitelist.map((item) => item.value.trim()).filter(Boolean))
  const placeholderRanges = collectPlaceholderRanges(text)

  return spans.filter((span) => {
    if (span.start < 0 || span.end <= span.start || span.end > text.length) return false

    // Preserve whole tokens and reject cuts through them, but still mask a larger secret containing a token.
    if (conflictsWithPlaceholder(span.start, span.end, placeholderRanges)) return false

    // Exact whitelist match suppresses false positives across all layers.
    if (whitelistSet.has(span.value.trim())) return false

    // Guard against common code-context false positives for non-secret detectors.
    if (span.layer !== 'secret') {
      if (isLineRangeInCode(text, span)) return false
      if (SEMVER_RE.test(span.value)) return false
      if ((span.category === 'account' || span.category === 'bank_card') && HEX_HASH_RE.test(span.value)) {
        // Pure decimal digits can still be valid Luhn bank cards; only suppress hashes with hex letters.
        if (/[a-f]/i.test(span.value)) return false
      }
    }

    return true
  })
}
