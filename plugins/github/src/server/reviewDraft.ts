import * as z from 'zod'

import { parseUnifiedDiffFiles } from '../diffFileTreeModel'
import { quotePreview } from '../review'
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
  end: z.int().positive()
})

export const reviewRowLimit = 10000

export function reviewFiles(diff: string, truncated = false) {
  // A byte-limited response can end halfway through a line. Never assign it a source position.
  const complete = truncated ? diff.slice(0, diff.lastIndexOf('\n') + 1) : diff
  let remaining = reviewRowLimit
  const files: z.infer<typeof file>[] = []
  for (const { path, prevPath, patch, hunks } of parseUnifiedDiffFiles(complete)) {
    const lines: z.infer<typeof line>[] = []
    let hunk = 0
    let left = 0,
      right = 0,
      oldCount = 0,
      newCount = 0
    for (const text of patch.split('\n')) {
      if (!text) continue
      let row: z.infer<typeof line>
      if (!hunks.length) {
        row = { text }
      } else if (text.startsWith('@@ ')) {
        const range = hunks[hunk++]
        if (!range) break
        left = range.oldStart
        right = range.newStart
        oldCount = range.oldCount
        newCount = range.newCount
        row = { text }
      } else if (text.startsWith('-') && oldCount > 0) {
        row = { text, left: left++ }
        oldCount--
      } else if (text.startsWith('+') && newCount > 0) {
        row = { text, right: right++ }
        newCount--
      } else if (text.startsWith(' ') && oldCount > 0 && newCount > 0) {
        row = { text, left: left++, right: right++ }
        oldCount--
        newCount--
      } else continue
      if (remaining === 0) return { files, clipped: true }
      if (!lines.length) files.push({ path, previous: prevPath ?? path, lines })
      lines.push(row)
      remaining--
    }
  }
  return { files, clipped: false }
}

export type ReviewRange = z.infer<typeof selection>
export type ReviewComparison = z.infer<typeof comparison>

export function quoteReview(target: ExpectedGitHubRepo & { number: number }, model: unknown, intent: unknown) {
  const preview = quotePreview(target, comparison.parse(model), selection.parse(intent))
  if (preview === undefined) throw new Error('Unavailable diff lines')
  return { kind: 'quote' as const, preview }
}
