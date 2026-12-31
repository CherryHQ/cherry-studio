export type RedactionModelDir = string

// Keep tokenizer work bounded by six 1,000-character input windows.
export const REDACTION_MAX_INPUT_CHARS = 6_000

export interface RedactionNerEntity {
  start: number
  end: number
  value: string
  label: string
  score: number
}

export interface RedactionDetectPayload {
  modelDir: RedactionModelDir
  texts: string[]
  budgetMs?: number
}

export interface RedactionDetectResult {
  entitiesByText: RedactionNerEntity[][]
  skippedIndices?: number[]
  timedOut?: boolean
}
