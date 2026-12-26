import * as PierreDiffs from '@pierre/diffs'
import type { FileDiffMetadata } from '@pierre/diffs'

import type { DiffViewSource } from '@cherrystudio/protocol/ui/diff'

export type StyledDiffSource = DiffViewSource | { kind: 'file-diff'; fileDiff: FileDiffMetadata }

export interface BuiltDiffItem {
  fileDiff: FileDiffMetadata
  hasDeletionFileLines: boolean
  hasAdditionFileLines: boolean
}

function shiftHunkOffsets(parsed: FileDiffMetadata, oldOffset: number, newOffset: number): FileDiffMetadata {
  if (oldOffset <= 0 && newOffset <= 0) return parsed
  return {
    ...parsed,
    isPartial: true,
    hunks: parsed.hunks.map((hunk) => ({
      ...hunk,
      deletionStart: hunk.deletionCount > 0 ? hunk.deletionStart + oldOffset : hunk.deletionStart,
      additionStart: hunk.additionCount > 0 ? hunk.additionStart + newOffset : hunk.additionStart
    }))
  }
}

export function buildFileDiffItems(source: StyledDiffSource): BuiltDiffItem[] {
  if (source.kind === 'file-diff') {
    return [{ fileDiff: source.fileDiff, hasDeletionFileLines: true, hasAdditionFileLines: true }]
  }
  if (source.kind === 'contents') {
    if (source.oldContents === source.newContents) return []
    const oldName = source.previousPath ?? source.filePath
    const oldFile = source.oldContents === '' ? null : { name: oldName, contents: source.oldContents }
    const newFile = source.newContents === '' ? null : { name: source.filePath, contents: source.newContents }
    if (!oldFile && !newFile) return []
    return [
      {
        fileDiff: PierreDiffs.parseDiffFromFile(oldFile, newFile),
        hasDeletionFileLines: true,
        hasAdditionFileLines: true
      }
    ]
  }
  if (source.kind === 'hunks') {
    if (!source.hunks.length) return []
    const oldName = source.previousPath ?? source.filePath
    return source.hunks.map((hunk) => {
      const oldStartLine =
        typeof hunk.oldStartLine === 'number' && hunk.oldStartLine >= 1 ? hunk.oldStartLine : undefined
      const newStartLine =
        typeof hunk.newStartLine === 'number' && hunk.newStartLine >= 1 ? hunk.newStartLine : undefined
      const parsed = PierreDiffs.parseDiffFromFile(
        { name: oldName, contents: hunk.oldString ?? '' },
        { name: source.filePath, contents: hunk.newString ?? '' }
      )
      const oldOffset = oldStartLine !== undefined ? oldStartLine - 1 : 0
      const newOffset = newStartLine !== undefined ? newStartLine - 1 : 0
      return {
        fileDiff: shiftHunkOffsets(parsed, oldOffset, newOffset),
        hasDeletionFileLines: oldStartLine !== undefined,
        hasAdditionFileLines: newStartLine !== undefined
      }
    })
  }
  if (!source.patch.trim()) return []
  const parsedPatches = PierreDiffs.parsePatchFiles?.(source.patch) ?? []
  return parsedPatches.flatMap((patch) =>
    patch.files.map((fileDiff) => ({
      fileDiff,
      hasDeletionFileLines: true,
      hasAdditionFileLines: true
    }))
  )
}
