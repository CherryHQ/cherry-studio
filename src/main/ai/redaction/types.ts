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
}

export type RedactionDetector = (text: string, context: DetectionContext) => DetectedSpan[]
