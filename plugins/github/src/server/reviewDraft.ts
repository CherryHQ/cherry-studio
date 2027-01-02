import * as z from 'zod'

import { quotePreview, reviewFiles, reviewRowLimit } from '../review'
import type { ExpectedGitHubRepo } from './rpcContract'

const line = z.object({ text: z.string(), left: z.int().positive().optional(), right: z.int().positive().optional() })
const file = z.object({ path: z.string(), previous: z.string(), lines: z.array(line) })
const comparison = z.object({
  baseRefOid: z.string().regex(/^[0-9a-f]{40}$/i),
  headRefOid: z.string().regex(/^[0-9a-f]{40}$/i),
  files: z.array(file)
})
const selection = z.strictObject({
  file: z.int().nonnegative(),
  side: z.enum(['left', 'right']),
  start: z.int().positive(),
  end: z.int().positive(),
  comment: z.string().max(4000).optional()
})

export { reviewFiles, reviewRowLimit }

export type ReviewRange = z.infer<typeof selection>
export type ReviewComparison = z.infer<typeof comparison>

export function quoteReview(target: ExpectedGitHubRepo & { number: number }, model: unknown, intent: unknown) {
  const preview = quotePreview(target, comparison.parse(model), selection.parse(intent))
  if (preview === undefined) throw new Error('Unavailable diff lines')
  return { kind: 'quote' as const, preview }
}
