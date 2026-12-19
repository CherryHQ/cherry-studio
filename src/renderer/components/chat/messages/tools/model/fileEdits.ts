import type { CanonicalToolCall, ToolContentBlock } from '@cherrystudio/agent-runtime/tools'
import type { DiffFileChangeKind, DiffFileHunk } from '@cherrystudio/plugin-sdk/ui/agent'
import { isPlainRecord } from '@shared/utils/type'

const MAX_LCS_MATCH_PAIRS = 500_000
const MAX_MYERS_EDIT_DISTANCE = 2_000
const MAX_MYERS_STEPS = 2_000_000

function splitNormalizedLines(text: string): string[] {
  if (!text) return []
  const normalized = text.replace(/\r\n/g, '\n')
  return normalized.endsWith('\n') ? normalized.slice(0, -1).split('\n') : normalized.split('\n')
}

function computeSparseLcsLength(indexed: readonly string[], scanned: readonly string[]): number | null {
  const positions = new Map<string, number[]>()
  for (let i = 0; i < indexed.length; i++) {
    const matches = positions.get(indexed[i])
    if (matches) matches.push(i)
    else positions.set(indexed[i], [i])
  }

  let matchPairs = 0
  for (const line of scanned) {
    matchPairs += positions.get(line)?.length ?? 0
    if (matchPairs > MAX_LCS_MATCH_PAIRS) return null
  }
  if (!matchPairs) return 0

  // Hunt–Szymanski: descending positions prevent one scanned line from extending a subsequence twice.
  const tails: number[] = []
  for (const line of scanned) {
    const matches = positions.get(line)
    if (!matches) continue
    for (let i = matches.length - 1; i >= 0; i--) {
      const position = matches[i]
      let low = 0
      let high = tails.length
      while (low < high) {
        const mid = Math.floor((low + high) / 2)
        if (tails[mid] < position) low = mid + 1
        else high = mid
      }
      tails[low] = position
    }
  }
  return tails.length
}

function computeMyersLcsLength(a: readonly string[], b: readonly string[]): number | null {
  const maxD = Math.min(a.length + b.length, MAX_MYERS_EDIT_DISTANCE)
  const offset = maxD + 1
  const furthest = new Int32Array(2 * maxD + 3)
  furthest.fill(-1)
  furthest[offset + 1] = 0
  let steps = 0
  for (let d = 0; d <= maxD; d++) {
    for (let k = -d; k <= d; k += 2) {
      if (++steps > MAX_MYERS_STEPS) return null
      const index = offset + k
      const insert = k === -d || (k !== d && furthest[index - 1] < furthest[index + 1])
      let x = insert ? furthest[index + 1] : furthest[index - 1] + 1
      let y = x - k
      while (x < a.length && y < b.length && a[x] === b[y]) {
        if (++steps > MAX_MYERS_STEPS) return null
        x++
        y++
      }
      furthest[index] = x
      if (x >= a.length && y >= b.length) return (a.length + b.length - d) / 2
    }
  }
  return null
}

function computeLcsLength(a: readonly string[], b: readonly string[]): number | null {
  if (!a.length || !b.length) return 0
  const sparse = a.length <= b.length ? computeSparseLcsLength(a, b) : computeSparseLcsLength(b, a)
  return sparse ?? computeMyersLcsLength(a, b)
}

export function computeHunkLineStats(
  oldString: string,
  newString: string
): { additions: number; deletions: number } | null {
  if (oldString === newString) return { additions: 0, deletions: 0 }
  const oldLines = splitNormalizedLines(oldString)
  const newLines = splitNormalizedLines(newString)
  if (oldLines.length === 0) return { additions: newLines.length, deletions: 0 }
  if (newLines.length === 0) return { additions: 0, deletions: oldLines.length }

  let prefix = 0
  const minLen = Math.min(oldLines.length, newLines.length)
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) {
    prefix++
  }

  let suffix = 0
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++
  }

  const oldSlice = oldLines.slice(prefix, oldLines.length - suffix)
  const newSlice = newLines.slice(prefix, newLines.length - suffix)
  if (!oldSlice.length && !newSlice.length) return { additions: 0, deletions: 0 }
  const lcs = computeLcsLength(oldSlice, newSlice)
  if (lcs === null) return null
  return {
    additions: newSlice.length - lcs,
    deletions: oldSlice.length - lcs
  }
}

interface ExtractedEditPayload {
  filePath: string
  changeKind: DiffFileChangeKind
  hunks: DiffFileHunk[]
  partial?: boolean
}

export function getEditLineStats(change: ExtractedEditPayload) {
  if (!change.hunks.length || change.partial) return null
  let additions = 0
  let deletions = 0
  for (const hunk of change.hunks) {
    const delta = computeHunkLineStats(hunk.oldString ?? '', hunk.newString ?? '')
    if (delta === null) return null
    additions += delta.additions
    deletions += delta.deletions
  }
  return { additions, deletions }
}

function toDiffHunk(hunk: {
  oldString?: string
  newString?: string
  oldStartLine?: number
  newStartLine?: number
}): DiffFileHunk {
  return {
    oldString: hunk.oldString ?? '',
    newString: hunk.newString ?? '',
    ...(hunk.oldStartLine !== undefined && hunk.oldStartLine >= 1 && { oldStartLine: hunk.oldStartLine }),
    ...(hunk.newStartLine !== undefined && hunk.newStartLine >= 1 && { newStartLine: hunk.newStartLine })
  }
}

export function getCanonicalDiffBlocks(
  canonical: CanonicalToolCall | undefined
): Extract<ToolContentBlock, { type: 'diff' }>[] {
  const target = canonical?.kind === 'custom' ? canonical.fallback : canonical
  if (target?.kind !== 'generic' || !Array.isArray(target.blocks)) return []
  return target.blocks.filter(
    (block): block is Extract<ToolContentBlock, { type: 'diff' }> =>
      block.type === 'diff' && Boolean(block.path?.trim())
  )
}

function collectLegacyEditsArray(edits: readonly unknown[], filePath: string): ExtractedEditPayload[] {
  const hunks: DiffFileHunk[] = []
  for (const item of edits) {
    if (!isPlainRecord(item)) continue
    const oldRaw = item.old_string ?? item.oldText
    const newRaw = item.new_string ?? item.newText
    if (oldRaw === undefined && newRaw === undefined) continue
    hunks.push(
      toDiffHunk({
        oldString: typeof oldRaw === 'string' ? oldRaw : undefined,
        newString: typeof newRaw === 'string' ? newRaw : ''
      })
    )
  }
  const partial = edits.some((item) => isPlainRecord(item) && item.replace_all === true)
  return hunks.length ? [{ filePath, changeKind: 'modified', hunks, partial }] : []
}

export function extractEditPayloads(
  canonical: CanonicalToolCall | undefined,
  name: string,
  input: unknown
): ExtractedEditPayload[] {
  if (canonical) {
    if (canonical.kind === 'edit') {
      const filePath = canonical.filePath?.trim()
      if (!filePath) return []
      const hunks: DiffFileHunk[] = canonical.hunks?.length
        ? canonical.hunks.map((h) =>
            toDiffHunk({
              oldString: h.oldString,
              newString: h.newString,
              oldStartLine: h.oldStartLine,
              newStartLine: h.newStartLine
            })
          )
        : canonical.oldString !== undefined || canonical.newString !== undefined
          ? [
              toDiffHunk({
                oldString: canonical.oldString,
                newString: canonical.newString,
                oldStartLine: canonical.oldStartLine,
                newStartLine: canonical.newStartLine
              })
            ]
          : []
      // A replacement template describes one match. Explicit hunks describe the actual edits.
      const partial =
        !canonical.hunks?.length && (canonical.replaceAll ?? (isPlainRecord(input) && input.replace_all === true))
      return hunks.length ? [{ filePath, changeKind: 'modified', hunks, partial }] : []
    }
    if (canonical.kind === 'multi_edit') {
      const filePath = canonical.filePath?.trim()
      if (!filePath) return []
      const hunks = canonical.edits.map((entry) =>
        toDiffHunk({
          oldString: entry.oldString,
          newString: entry.newString,
          oldStartLine: entry.oldStartLine,
          newStartLine: entry.newStartLine
        })
      )
      return hunks.length
        ? [{ filePath, changeKind: 'modified', hunks, partial: canonical.edits.some((entry) => entry.replaceAll) }]
        : []
    }
    if (canonical.kind === 'write') {
      const filePath = canonical.filePath?.trim()
      if (!filePath) return []
      if (!canonical.created || canonical.content === undefined)
        return [{ filePath, changeKind: 'modified', hunks: [] }]
      return [
        {
          filePath,
          changeKind: 'added',
          hunks: [{ oldString: '', newString: canonical.content, newStartLine: 1 }]
        }
      ]
    }
    const diffBlocks = getCanonicalDiffBlocks(canonical)
    if (diffBlocks.length === 0) return []
    const blocksByPath = new Map<string, Extract<ToolContentBlock, { type: 'diff' }>[]>()
    for (const block of diffBlocks) {
      const targetPath = block.path.trim()
      const group = blocksByPath.get(targetPath)
      if (group) group.push(block)
      else blocksByPath.set(targetPath, [block])
    }
    return [...blocksByPath.entries()].map(([filePath, blocks]) => {
      const hunks = blocks.map((block) =>
        toDiffHunk({
          oldString: block.oldText ?? undefined,
          newString: block.newText,
          oldStartLine: block.oldStartLine,
          newStartLine: block.newStartLine
        })
      )
      if (blocks.some((block) => block.changeKind === 'unknown')) {
        return { filePath, changeKind: 'modified' as const, hunks: [] }
      }
      const changeKind: DiffFileChangeKind = blocks.every((b) => b.changeKind === 'added')
        ? 'added'
        : blocks.every((b) => b.changeKind === 'deleted')
          ? 'deleted'
          : 'modified'
      return { filePath, changeKind, hunks }
    })
  }

  if (!isPlainRecord(input)) return []
  const lowerName = name.toLowerCase()
  const filePath =
    typeof input.file_path === 'string'
      ? input.file_path.trim()
      : typeof input.path === 'string'
        ? input.path.trim()
        : ''
  if (!filePath) return []

  if (lowerName === 'write') return [{ filePath, changeKind: 'modified', hunks: [] }]
  if (lowerName === 'edit') {
    if (Array.isArray(input.edits)) {
      return collectLegacyEditsArray(input.edits, filePath)
    }
    const oldRaw = input.old_string ?? input.oldText
    const newRaw = input.new_string ?? input.newText
    if (oldRaw === undefined && newRaw === undefined) return []
    return [
      {
        filePath,
        changeKind: 'modified',
        partial: input.replace_all === true,
        hunks: [
          toDiffHunk({
            oldString: typeof oldRaw === 'string' ? oldRaw : undefined,
            newString: typeof newRaw === 'string' ? newRaw : ''
          })
        ]
      }
    ]
  }
  if (lowerName === 'multiedit' || lowerName === 'multi_edit') {
    if (!Array.isArray(input.edits)) return []
    return collectLegacyEditsArray(input.edits, filePath)
  }
  return []
}
