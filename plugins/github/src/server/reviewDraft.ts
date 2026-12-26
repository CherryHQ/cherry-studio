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

export function reviewFiles(diff: string) {
  let remaining = 10000
  const files: z.infer<typeof file>[] = []
  for (const { path, prevPath, patch, hunks } of parseUnifiedDiffFiles(diff)) {
    if (!hunks.length) continue
    const lines: z.infer<typeof line>[] = []
    files.push({ path, previous: prevPath ?? path, lines })
    let hunk = 0
    let left = 0,
      right = 0,
      oldCount = 0,
      newCount = 0
    for (const text of patch.split('\n')) {
      if (remaining === 0) return { files, clipped: true }
      if (text.startsWith('@@ ')) {
        const range = hunks[hunk++]
        if (!range) break
        left = range.oldStart
        right = range.newStart
        oldCount = range.oldCount
        newCount = range.newCount
        lines.push({ text })
      } else if (text.startsWith('-') && oldCount > 0) {
        lines.push({ text, left: left++ })
        oldCount--
      } else if (text.startsWith('+') && newCount > 0) {
        lines.push({ text, right: right++ })
        newCount--
      } else if (text.startsWith(' ') && oldCount > 0 && newCount > 0) {
        lines.push({ text, left: left++, right: right++ })
        oldCount--
        newCount--
      } else continue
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
