import type { RedactionCategory, RedactionLayer, RedactionSettings } from '@shared/data/types/redaction'

export interface DetectedSpan {
  start: number
  end: number
  value: string
  layer: RedactionLayer
  category: RedactionCategory
  confidence: number
}

export interface DetectionContext {
  settings: RedactionSettings
  onIncomplete?: (reason: string) => void
}

export type RedactionDetector = (text: string, context: DetectionContext) => DetectedSpan[]
