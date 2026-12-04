import * as z from 'zod'

export {
  MemoryScopeSchema,
  type MemoryScope,
  MemoryCandidateSchema,
  type MemoryCandidate,
  MemoryExtractionPreviewSchema,
  MemoryExtractionRangeSchema,
  type MemoryExtractionRange
} from '@cherrystudio/memory/types'

const dreamingReason = z.enum(['model', 'budget', 'migration', 'conflict', 'backup', 'output', 'unavailable'])

export const MemoryDreamingStatusSchema = z.object({
  status: z.enum(['idle', 'running', 'failed', 'cancelled']),
  reason: dreamingReason.optional(),
  lastRunAt: z.number().optional(),
  lastResult: z
    .object({
      outcome: z.enum(['completed', 'failed', 'cancelled']),
      finishedAt: z.number(),
      reason: dreamingReason.optional()
    })
    .optional()
})
