export type RedactionModelDir = string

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
  maxWindows?: number
  minScore?: number
}

export interface RedactionDetectResult {
  entitiesByText: RedactionNerEntity[][]
}
