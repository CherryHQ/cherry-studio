import * as z from 'zod'

import { parseUnifiedDiffFiles } from '../diffFileTreeModel'
import type { ReviewTarget } from './surfaces'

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

export function quoteReview(target: ReviewTarget, model: unknown, intent: unknown) {
  const { file: index, start, end, side } = selection.parse(intent)
  const { headRefOid, baseRefOid, files } = comparison.parse(model)
  const selected = files[index]
  if (!selected || end < start || end - start >= 100) throw new Error('Invalid review range')
  const lines = selected.lines.filter((row) => {
    const n = row[side]
    return n !== undefined && n >= start && n <= end
  })
  if (lines.length !== end - start + 1 || lines.some((row, i) => row[side] !== start + i))
    throw new Error('Unavailable diff lines')
  const path = side === 'left' ? selected.previous : selected.path
  const ref = `${target.host}/${target.owner}/${target.repo}#${target.number}`
  const source = `${ref} ${baseRefOid}...${headRefOid} ${JSON.stringify(path)} ${side.toUpperCase()} L${start}–${end}`
  const preview = source + '\n' + lines.map((l) => l.text.slice(1)).join('\n')
  return { kind: 'quote' as const, preview }
}
