import { createHash } from 'node:crypto'

import type { RedactionLayer, RedactionSettings } from '@shared/data/types/redaction'

import { detectRules } from './detectors/ruleDetector'
import { detectSecrets } from './detectors/secretDetector'
import { filterFalsePositives } from './filters/falsePositiveFilter'
import type { DetectedSpan, DetectionContext, RedactionDetector } from './types'

const LAYER_PRIORITY: Record<RedactionLayer, number> = {
  secret: 3,
  rule: 2,
  local_model: 1
}

/** Deterministic priority order: secret > rule > local_model, then longer span, then earlier offset. */
export function resolveOverlappingSpans(spans: readonly DetectedSpan[]): DetectedSpan[] {
  if (spans.length <= 1) return [...spans]

  const sorted = [...spans].sort((a, b) => {
    const priorityDiff = LAYER_PRIORITY[b.layer] - LAYER_PRIORITY[a.layer]
    if (priorityDiff !== 0) return priorityDiff
    const lengthDiff = b.end - b.start - (a.end - a.start)
    if (lengthDiff !== 0) return lengthDiff
    // A decoded IMEI also passes the generic bank card checksum at the same offsets.
    return a.start - b.start || Number(!!b.formatVerified) - Number(!!a.formatVerified)
  })

  const accepted: DetectedSpan[] = []
  for (const candidate of sorted) {
    const collides = accepted.some((existing) => candidate.start < existing.end && candidate.end > existing.start)
    if (!collides) accepted.push(candidate)
  }

  return accepted.sort((a, b) => a.start - b.start)
}

/** Runs enabled L1/L2 detectors (plus optional extra detectors such as Wave 3 L3 NER). */
export function detectSensitiveSpans(
  text: string,
  settings: RedactionSettings,
  extraDetectors: readonly RedactionDetector[] = [],
  onIncomplete?: DetectionContext['onIncomplete'],
  regexDeadline?: number
): DetectedSpan[] {
  if (!text) return []

  const context = { settings, onIncomplete, regexDeadline }
  const raw: DetectedSpan[] = []

  if (settings.layers.secrets) {
    raw.push(...detectSecrets(text, context))
  }
  if (settings.layers.rules) {
    raw.push(...detectRules(text, context))
  }
  for (const detector of extraDetectors) {
    raw.push(...detector(text, context))
  }

  const filtered = filterFalsePositives(text, raw, settings.whitelist)
  return resolveOverlappingSpans(filtered)
}

/** Deterministic SHA-256 fingerprint for deduplicating and aggregating redacted values. */
export function hashRedactionValue(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}
