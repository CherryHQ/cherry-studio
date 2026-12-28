import type { RedactionCategory, RedactionLayer, RedactionSettings } from '@shared/data/types/redaction'

export interface DetectedSpan {
  start: number
  end: number
  value: string
  layer: RedactionLayer
  category: RedactionCategory
  confidence: number
  /** A field label or checksum resolves ambiguity with source code ranges and hashes. */
  formatVerified?: boolean
}

export interface DetectionContext {
  settings: RedactionSettings
  onIncomplete?: (reason: string) => void
  /** Monotonic deadline shared by all custom regexes in this batch. */
  regexDeadline?: number
}

export type RedactionDetector = (text: string, context: DetectionContext) => DetectedSpan[]
