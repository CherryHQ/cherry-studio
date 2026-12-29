import { type CanonicalToolCall, type ToolContentBlock, ToolEditEntrySchema } from '@cherrystudio/agent-runtime/tools'
import type { DiffFileChangeKind, DiffFileHunk } from '@cherrystudio/plugin-sdk/ui/agent'
import { getEditLineStats } from '@renderer/utils/diffStats'
import {
  type DeferredCanonicalEdit,
  type DeferredCanonicalEditPayload,
  type DeferredToolResultRef,
  isDeferredToolOutput
} from '@shared/ai/transport'
import { isPlainRecord } from '@shared/utils/type'

import { heavyEdits, statsLane } from './jobs'

interface ExtractedEditPayload {
  filePath: string
  changeKind: DiffFileChangeKind
  hunks: DiffFileHunk[]
  fullContent?: string
  partial?: boolean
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
      if (canonical.hunks?.length) {
        return [
          { filePath, changeKind: 'modified', hunks: canonical.hunks.map(toDiffHunk), fullContent: canonical.content }
        ]
      }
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
  resolveStats?: () => Promise<void>
  stats: ReturnType<typeof getEditLineStats>
  inOutput: boolean
  deferredEditRef?: DeferredToolResultRef
}

// Cards, turn footers and the review panel share the same immutable canonical tool.
const projections = new WeakMap<object, { name: string; replaceAll: boolean; edits: readonly ProjectedEdit[] }>()

function resolveDeferredEditFilePath(
  deferredEdit: DeferredCanonicalEdit,
  canonical: CanonicalToolCall | undefined
): string {
  if (deferredEdit.filePath?.trim()) return deferredEdit.filePath.trim()
  if (canonical && 'filePath' in canonical && typeof canonical.filePath === 'string' && canonical.filePath.trim()) {
    return canonical.filePath.trim()
  }
  return getCanonicalDiffBlocks(canonical)[0]?.path?.trim() ?? ''
}

export function projectFileEdits(
  canonical: CanonicalToolCall | undefined,
  name: string,
  input: unknown,
  deferredEdit?: DeferredCanonicalEdit
): readonly ProjectedEdit[] {
  const key = deferredEdit ?? canonical ?? (isPlainRecord(input) ? input : undefined)
  const cached = key && projections.get(key)
  const replaceAll = isPlainRecord(input) && input.replace_all === true
  if (cached && cached.name === name && cached.replaceAll === replaceAll) return cached.edits
  if (deferredEdit) {
    const filePath = resolveDeferredEditFilePath(deferredEdit, canonical)
    if (!filePath) return []
    const edits: ProjectedEdit[] = [
      {
        filePath,
        changeKind: deferredEdit.changeKind ?? 'modified',
        hunks: [],
        ...(deferredEdit.partial && { partial: true }),
        stats: deferredEdit.stats,
        inOutput: false,
        deferredEditRef: deferredEdit.$deferredToolResult
      }
    ]
    projections.set(deferredEdit, { name, replaceAll, edits })
    return edits
  }
  const recorded = canonical?.kind === 'edit' || canonical?.kind === 'multi_edit' ? canonical.editStats : undefined
  const edits: ProjectedEdit[] = extractEditPayloads(canonical, name, input).map((change, index) => {
    const deferred = !recorded && key && !change.partial && typeof Worker !== 'undefined' && heavyEdits(change.hunks)
    const edit: ProjectedEdit = {
      ...change,
      stats: recorded ?? (deferred ? null : getEditLineStats(change)),
      inOutput: recorded?.inOutput === true
    }
    if (deferred && key) {
      let pending: Promise<void> | undefined
      edit.resolveStats = () =>
        (pending ??= statsLane
          .run({ hunks: change.hunks })
          .catch(() => null)
          .then((stats) => {
            const current = projections.get(key)
            if (current?.edits[index] !== edit) return
            const next = current.edits.slice()
            next[index] = { ...edit, stats, resolveStats: undefined }
            current.edits = next
          }))
    }
    return edit
  })
  if (key && edits.length) projections.set(key, { name, replaceAll, edits })
  return edits
}

export async function loadDeferredCanonicalEdits(
  ref: DeferredToolResultRef
): Promise<DeferredCanonicalEditPayload | null> {
  const { toolResultService } = await import('@renderer/services/aiTransport')
  const result = await toolResultService.read(ref, { purpose: 'full', section: 'canonicalEdit' })
  if (result.status !== 'ready' || result.purpose !== 'full') return null
  if (
    !isPlainRecord(result.output) ||
    typeof result.output.filePath !== 'string' ||
    !Array.isArray(result.output.hunks)
  ) {
    return null
  }
  const hunks: DiffFileHunk[] = result.output.hunks.filter(isPlainRecord).map((hunk) =>
    toDiffHunk({
      oldString: typeof hunk.oldString === 'string' ? hunk.oldString : '',
      newString: typeof hunk.newString === 'string' ? hunk.newString : '',
      oldStartLine: typeof hunk.oldStartLine === 'number' ? hunk.oldStartLine : undefined,
      newStartLine: typeof hunk.newStartLine === 'number' ? hunk.newStartLine : undefined
    })
  )
  const changeKind: DiffFileChangeKind =
    result.output.changeKind === 'added' || result.output.changeKind === 'deleted'
      ? result.output.changeKind
      : 'modified'
  return {
    filePath: result.output.filePath,
    changeKind,
    hunks,
    ...(result.output.partial === true && { partial: true }),
    ...(typeof result.output.fullContent === 'string' && { fullContent: result.output.fullContent })
  }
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
