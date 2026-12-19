import type { CanonicalToolCall, ToolContentBlock } from '@cherrystudio/agent-runtime/tools'
import type { DiffFileChangeKind, DiffFileHunk } from '@cherrystudio/plugin-sdk/ui/agent'
import { isPlainRecord } from '@shared/utils/type'

const MAX_LCS_CELLS = 2_000_000

function splitNormalizedLines(text: string): string[] {
  if (!text) return []
  const normalized = text.replace(/\r\n/g, '\n')
  return normalized.endsWith('\n') ? normalized.slice(0, -1).split('\n') : normalized.split('\n')
}

function countMultisetOverlap(oldSlice: readonly string[], newSlice: readonly string[]): number {
  const counts = new Map<string, number>()
  for (const line of oldSlice) {
    counts.set(line, (counts.get(line) ?? 0) + 1)
  }
  let matched = 0
  for (const line of newSlice) {
    const remaining = counts.get(line) ?? 0
    if (remaining > 0) {
      counts.set(line, remaining - 1)
      matched++
    }
  }
  return matched
}

function computeLcsLength(oldSlice: readonly string[], newSlice: readonly string[]): number {
  const m = oldSlice.length
  const n = newSlice.length
  if (m === 0 || n === 0) return 0
  if (m * n > MAX_LCS_CELLS) {
    return countMultisetOverlap(oldSlice, newSlice)
  }
  const prev = new Uint32Array(n + 1)
  const curr = new Uint32Array(n + 1)
  for (let i = 1; i <= m; i++) {
    const a = oldSlice[i - 1]
    for (let j = 1; j <= n; j++) {
      curr[j] = a === newSlice[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], curr[j - 1])
    }
    prev.set(curr)
    curr.fill(0)
  }
  return prev[n]
}

export function computeHunkLineStats(oldString: string, newString: string): { additions: number; deletions: number } {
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
  const lcs = computeLcsLength(oldSlice, newSlice)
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

function normalizePathKey(path: string): string {
  return path.trim().replace(/\\/g, '/')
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
    const genericTarget = canonical.kind === 'custom' ? canonical.fallback : canonical
    const explicitWrittenPaths =
      genericTarget.kind === 'generic' && Array.isArray(genericTarget.writtenPaths)
        ? new Set(genericTarget.writtenPaths.map(normalizePathKey).filter(Boolean))
        : null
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
      // Legacy patches list emptied files as writes. Without that list, deletion is ambiguous.
      const isLegacyDeleted =
        explicitWrittenPaths !== null &&
        !explicitWrittenPaths.has(normalizePathKey(filePath)) &&
        blocks.every((block) => block.changeKind === undefined) &&
        hunks.some((hunk) => (hunk.oldString ?? '').length > 0) &&
        hunks.every((hunk) => (hunk.newString ?? '').length === 0)
      const changeKind: DiffFileChangeKind = blocks.every((b) => b.changeKind === 'added')
        ? 'added'
        : blocks.every((b) => b.changeKind === 'deleted') || isLegacyDeleted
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
