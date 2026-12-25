import type * as z from 'zod'

export interface EngineDefinition {
  distribution: z.ZodType
  archive: z.ZodType
  id: string
  version: string
  archiveUrl: (version: string, target: string) => string
  platforms: {
    preparer?: { url: string; sizeBytes: number; sha256: string }
    target: string
    sizeBytes: number
    sha256: string
  }[]
}
