import { type CanonicalToolCall, type ToolContentBlock, ToolEditEntrySchema } from '@cherrystudio/agent-runtime/tools'
import type { DiffFileChangeKind, DiffFileHunk } from '@cherrystudio/plugin-sdk/ui/agent'
import { isDeferredToolOutput } from '@shared/ai/transport'
import { isPlainRecord } from '@shared/utils/type'

const MAX_LINE_COMPARISONS = 2_000_000

function splitNormalizedLines(text: string): string[] {
  if (!text) return []
  const normalized = text.replace(/\r\n/g, '\n')
  return normalized.endsWith('\n') ? normalized.slice(0, -1).split('\n') : normalized.split('\n')
}

function computeLcsLength(oldSlice: readonly string[], newSlice: readonly string[]): number | null {
  const m = oldSlice.length
  const n = newSlice.length
  if (m === 0 || n === 0) return 0
  // Myers frontier. Bound both the edit distance and comparisons on repetitive inputs.
  const limit = Math.min(m + n, 2048)
  if (Math.abs(m - n) > limit) return null
  const offset = limit + 1
  const frontier = new Int32Array(2 * limit + 3)
  let remaining = MAX_LINE_COMPARISONS
  for (let d = 0; d <= limit; d++) {
    for (let k = -d; k <= d; k += 2) {
      const i = offset + k
      let x = k === -d || (k !== d && frontier[i - 1] < frontier[i + 1]) ? frontier[i + 1] : frontier[i - 1] + 1
      let y = x - k
      while (x < m && y < n) {
        if (--remaining < 0) return null
        if (oldSlice[x] !== newSlice[y]) break
        x++
        y++
      }
      frontier[i] = x
      if (x >= m && y >= n) return (m + n - d) / 2
    }
  }
  return null
}

function computeHunkLineStats(oldString: string, newString: string) {
  if (oldString.length + newString.length > 512 * 1024) return null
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
  fullContent?: string
  partial?: boolean
}

function getEditLineStats(change: ExtractedEditPayload) {
  if (!change.hunks.length || change.partial) return null
  let additions = 0
  let deletions = 0
  for (const hunk of change.hunks) {
    const delta = computeHunkLineStats(hunk.oldString ?? '', hunk.newString ?? '')
    if (!delta) return null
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

function extractEditPayloads(
  canonical: CanonicalToolCall | undefined,
  name: string,
  input: unknown
): ExtractedEditPayload[] {
  if (canonical) {
    if ((canonical.kind === 'edit' || canonical.kind === 'multi_edit') && canonical.editStats?.inOutput) {
      const filePath = canonical.filePath?.trim()
      return filePath ? [{ filePath, changeKind: 'modified', hunks: [] }] : []
    }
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
        Boolean(canonical.partial) ||
        (!canonical.hunks?.length &&
          Boolean(canonical.replaceAll ?? (isPlainRecord(input) && input.replace_all === true)))
      return hunks.length || partial ? [{ filePath, changeKind: 'modified', hunks, partial }] : []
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
      const partial = Boolean(canonical.partial) || canonical.edits.some((entry) => entry.replaceAll)
      return hunks.length || partial ? [{ filePath, changeKind: 'modified', hunks, partial }] : []
    }
    if (canonical.kind === 'write') {
      const filePath = canonical.filePath?.trim()
      if (!filePath) return []
      if (!canonical.created || canonical.content === undefined)
        return [{ filePath, changeKind: 'modified', hunks: [], partial: true, fullContent: canonical.content }]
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

  if (lowerName === 'write')
    return [
      {
        filePath,
        changeKind: 'modified',
        hunks: [],
        partial: true,
        fullContent: typeof input.content === 'string' ? input.content : undefined
      }
    ]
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

type ProjectedEdit = ExtractedEditPayload & {
  stats: ReturnType<typeof getEditLineStats>
  inOutput: boolean
}

// Cards, turn footers and the review panel share the same immutable canonical tool.
const projections = new WeakMap<object, { name: string; replaceAll: boolean; edits: readonly ProjectedEdit[] }>()

export function projectFileEdits(
  canonical: CanonicalToolCall | undefined,
  name: string,
  input: unknown
): readonly ProjectedEdit[] {
  const key = canonical ?? (isPlainRecord(input) ? input : undefined)
  const cached = key && projections.get(key)
  const replaceAll = isPlainRecord(input) && input.replace_all === true
  if (cached && cached.name === name && cached.replaceAll === replaceAll) return cached.edits
  const recorded = canonical?.kind === 'edit' || canonical?.kind === 'multi_edit' ? canonical.editStats : undefined
  const edits = extractEditPayloads(canonical, name, input).map((change) => ({
    ...change,
    stats: recorded ?? getEditLineStats(change),
    inOutput: recorded?.inOutput === true
  }))
  if (key && edits.length) projections.set(key, { name, replaceAll, edits })
  return edits
}

const recordedHunks = ToolEditEntrySchema.array()
const decoded = new WeakMap<object, DiffFileHunk[]>()

export async function loadRecordedEdits(output: unknown): Promise<DiffFileHunk[]> {
  if (isDeferredToolOutput(output)) {
    const { toolResultService } = await import('@renderer/services/aiTransport')
    const result = await toolResultService.read(output.$deferredToolResult, { purpose: 'full' })
    if (result.status !== 'ready' || result.purpose !== 'full') return []
    output = result.output
  }
  if (!isPlainRecord(output)) return []
  const cached = decoded.get(output)
  if (cached) return cached
  const parsed = recordedHunks.safeParse(output.recordedEdits)
  if (!parsed.success) return []
  decoded.set(output, parsed.data)
  return parsed.data
}
